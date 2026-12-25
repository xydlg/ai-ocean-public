import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openDashboard} from '../src/dashboard/store.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {deletePlan,getPlan,listPlans,savePlan,updatePlan} from '../src/dashboard/plans.mjs';
import {serve} from '../src/dashboard/server.mjs';

const minute=60_000;
const totals={spendFen:101,impressions:35,clicks:2,conversions:0};
const emptyPage={page:1,pageSize:20,total:0,rows:[],dataTopic:'MATERIAL_DATA',idField:'material_id',sortField:'material_id'};
function input(accountIds,start,end) {
  return {id:randomUUID(),anchor:'主播',douyinId:'host',accountIds,
    startsAt:new Date(start).toISOString(),endsAt:new Date(end).toISOString()};
}
function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'plan-capture-'));
  const f={now:Date.parse('2026-12-01T03:00:00Z'),calls:[],check:()=>{},daily:()=>({days:[],totals}),detail:()=>emptyPage};
  const client={
    readReportRange(id,from,to,options) {
      f.calls.push([id,options.edition,'daily']);
      return f.daily(id,from,to,options);
    },
    readReportDetails(q,options) {f.calls.push([q.advertiserId,q.edition,q.level]);return f.detail(q,options);},
  };
  function open() {
    f.store=openDashboard(directory,{company:'orgbravo'}); f.db=f.store.db;
    f.s=planCapture(f.db,client,ids=>f.check(ids),()=>f.now);
  }
  open();
  f.reopen=async()=>{await f.s.close();f.store.close();open();};
  f.add=(ids,start=f.now,end=f.now+60*minute)=>savePlan(f.db,input(ids,start,end));
  f.view=p=>f.s.enrich([{...getPlan(f.db,p.id),wall:{samples:[],actions:[]}}])[0];
  t.after(async()=>{await f.s.close();f.store.close();rmSync(directory,{recursive:true,force:true});});
  return f;
}

test('排期和账户各自建立双版基线，相同读数产生实测零；重启保留基线与实际速率窗口',async t=>{
  const f=fixture(t), at=f.now, a=f.add(['11','22']), b=f.add(['11'],at+minute);
  const spend={standard:800,marketing:300};
  f.daily=(id,date,_to,{edition})=>({days:[{date}],totals:{...totals,spendFen:spend[edition]*Number(id),conversions:99}});
  const metric=(plan,i,edition)=>f.view(plan).scheduledCapture.accounts[i].editionMetrics[edition];
  await f.s.tick();
  assert.deepEqual(metric(a,0,'standard'),{spendFen:null,orders:null,sampledAt:at,measuredFrom:at,
    spendRateFenPerMinute:null,rateFrom:null});
  f.now+=minute;spend.marketing+=2;await f.s.tick();await f.s.tick();
  assert.deepEqual(metric(a,0,'standard'),{spendFen:0,orders:null,sampledAt:f.now,measuredFrom:at,
    spendRateFenPerMinute:0,rateFrom:at});
  assert.equal(metric(a,0,'marketing').spendFen,22);
  assert.equal(metric(a,1,'marketing').spendFen,44);
  assert.equal(metric(b,0,'marketing').spendFen,null);assert.equal(metric(b,0,'marketing').measuredFrom,f.now);
  await f.reopen();f.now+=2*minute;spend.marketing+=6;await f.s.tick();
  assert.deepEqual(metric(a,0,'marketing'),{spendFen:88,orders:null,sampledAt:f.now,measuredFrom:at,
    spendRateFenPerMinute:33,rateFrom:at+minute});
  assert.equal(metric(b,0,'marketing').spendFen,66);
});

test('同版日报失败、空报、读数回退和恢复不伪造速率；明细部分失败可使用实得日报',async t=>{
  const f=fixture(t), at=f.now, plan=f.add(['11'],at,at+600*minute);
  let spend=100;
  f.daily=(_id,date,_to,{edition})=>{
    if (edition==='marketing') return {days:[{date}],totals};
    if (spend==='failed') throw new Error('该版日报不可用');
    return {days:spend===null?[]:[{date}],totals:{...totals,spendFen:spend}};
  };
  f.detail=({edition,level})=>{
    if (edition==='standard' && level==='material') throw new Error('部分明细不可用');
    return emptyPage;
  };
  async function next(value) {
    spend=value;
    const account=f.view(plan).scheduledCapture.accounts[0];
    f.now=account.nextAt;await f.s.tick();
    return f.view(plan).scheduledCapture.accounts[0].editionMetrics.standard;
  }
  await f.s.tick();
  const good=await next(140);
  assert.equal(good.spendFen,40);assert.equal(good.spendRateFenPerMinute,40*minute/(f.now-at));
  for (const value of ['failed',null,120]) {
    const missed=await next(value);
    assert.equal(missed.spendFen,40);assert.equal(missed.sampledAt,good.sampledAt);
    assert.equal(missed.rateFrom,null);assert.equal(missed.spendRateFenPerMinute,null);
    assert.equal(f.view(plan).scheduledCapture.accounts[0].editionMetrics.marketing.spendRateFenPerMinute,0);
  }
  const back=await next(145);
  assert.equal(back.spendFen,45);assert.equal(back.spendRateFenPerMinute,null);
  const last=await next(160);
  assert.equal(last.spendFen,60);assert.equal(last.rateFrom,back.sampledAt);
  assert.equal(last.spendRateFenPerMinute,15*minute/(last.sampledAt-back.sampledAt));
  f.check=()=>{throw Object.assign(new Error('失权'),{status:403});};
  const denied=await next(180);
  assert(Object.values(denied).every(v=>v===null));
});

test('北京时间跨日仅累加各日亲测的差额，新日首点及跨日空白不产生速率',async t=>{
  const f=fixture(t);f.now=Date.parse('2026-12-01T15:58:00Z');
  const plan=f.add(['11']), at=f.now;
  let spend=100;
  f.daily=(_id,date)=>({days:[{date}],totals:{...totals,spendFen:spend}});
  const view=()=>f.view(plan).scheduledCapture.accounts[0].editionMetrics.standard;
  await f.s.tick();
  f.now+=minute;spend=130;await f.s.tick();assert.equal(view().spendFen,30);
  f.now+=minute;spend=4000;await f.s.tick();
  assert.deepEqual(view(),{spendFen:30,orders:null,sampledAt:f.now,measuredFrom:at,spendRateFenPerMinute:null,rateFrom:null});
  await f.reopen();
  f.now+=minute;spend=4035;await f.s.tick();
  assert.equal(view().spendFen,65);assert.equal(view().spendRateFenPerMinute,35);
  const days=f.db.prepare("SELECT stat_date,baseline_fen,latest_fen FROM plan_capture_day_metrics WHERE edition='standard' ORDER BY stat_date").all();
  assert.deepEqual(days.map(Object.values),[['2026-12-01',100,130],['2026-12-02',4000,4035]]);
});

test('旧库升级保留原始证据，只把本排期、本户、同日同版的有效最后一轮作为新版基线',async t=>{
  const f=fixture(t), at=f.now;
  const oldDay=at-24*60*minute;
  const plans=Array.from({length:7},(_,i)=>f.add([String(i+11)],i===6?oldDay:at-minute,at+10*minute));
  const oldReports={standard:{status:'ok',totals:{...totals,spendFen:500},errors:{},dailyDataTopic:'STD_BASIC_DATA'},
    marketing:{status:'partial',totals:null,errors:{daily:'日报未取得'}}};
  const snapshots=plans.map((_plan,i)=>{
    const report={status:'partial',readAt:at-minute,statDate:'2026-12-01',editionReports:oldReports};
    if (i===1) {report.readAt=at-minute-1;}
    if (i===2) {report.statDate='2026-11-30';}
    if (i===3) {report.accountId='different';}
    if (i===4) {report.editionReports={...oldReports,standard:{...oldReports.standard,dailyDataTopic:'BASIC_DATA'}};}
    if (i===5) {report.readAt=at+minute;}
    if (i===6) {report.readAt=oldDay;report.statDate='2026-11-30';}
    return JSON.stringify(report);
  });
  const evidence='{"standard":{"apiReports":{"ad":{"rows":[{"id":"991"}]}}}}';
  await f.s.close();
  f.db.exec('DROP TABLE plan_capture_day_metrics; DROP TABLE plan_capture_upgrade_baselines');
  for (const [i,plan] of plans.entries()) f.db.prepare("UPDATE plan_capture_jobs SET attempted_at=?,next_at=?,status='partial',summary=?,evidence=? WHERE plan_id=?")
    .run(i===6?oldDay:at-minute,at,snapshots[i],evidence,plan.id);
  await f.reopen();
  const saved=f.db.prepare('SELECT summary,evidence FROM plan_capture_jobs WHERE plan_id=?').get(plans[0].id);
  assert.deepEqual({...saved},{summary:snapshots[0],evidence});
  assert.equal(f.view(plans[0]).scheduledCapture.accounts[0].editionMetrics.standard.spendFen,null);
  f.daily=(_id,date)=>({days:[{date}],totals:{...totals,spendFen:545}});
  await f.s.tick();
  for (const [i,plan] of plans.entries()) {
    const {standard,marketing}=f.view(plan).scheduledCapture.accounts[0].editionMetrics;
    assert.equal(standard.spendFen,i===0?45:null);
    assert.equal(standard.measuredFrom,i===0?at-minute:at);
    assert.equal(standard.spendRateFenPerMinute,i===0?45:null);
    assert.equal(marketing.spendFen,null);assert.equal(marketing.measuredFrom,at);
  }
  const old=f.db.prepare('SELECT summary,evidence FROM plan_capture_upgrade_baselines WHERE plan_id=?').get(plans[0].id);
  assert.deepEqual({...old},{...saved});
});

test('采样收据写入失败会同时回滚双版增量，重启重试不重计中断轮次',async t=>{
  const f=fixture(t), at=f.now, plan=f.add(['11']);
  let spend=200;
  f.daily=(_id,date)=>({days:[{date}],totals:{...totals,spendFen:spend}});
  await f.s.tick();
  f.db.exec("CREATE TEMP TRIGGER full_disk BEFORE INSERT ON plan_capture_events BEGIN SELECT RAISE(ABORT,'模拟持久化失败'); END");
  f.now+=minute;spend=400;
  await assert.rejects(f.s.tick(),/模拟持久化失败/u);
  const checkpoint=f.db.prepare('SELECT latest_at,latest_fen FROM plan_capture_day_metrics');
  assert.deepEqual(checkpoint.all().map(Object.values),[[at,200],[at,200]]);
  await f.reopen();f.now+=minute;spend=240;await f.s.tick();
  const {editionMetrics}=f.view(plan).scheduledCapture.accounts[0];
  for (const row of Object.values(editionMetrics)) {
    assert.deepEqual(row,{spendFen:40,orders:null,measuredFrom:at,sampledAt:f.now,rateFrom:null,spendRateFenPerMinute:null});
  }
  assert.equal(f.view(plan).wall.samples.length,2);
});

test('到点读取两版和所有账户；重叠排期共用一轮，并发和重启遵守预约，手工场次保持运行',async t=>{
  const f=fixture(t), start=f.now+minute;
  const a=f.add(['22','11'],start), b=f.add(['22','33'],start);
  f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES('manual','{}',1,'running','observe',?)").run(start);
  await f.s.tick();
  assert.equal(f.calls.length,0);
  assert.deepEqual(f.view(a).scheduledCapture.accounts.map(r=>[r.accountId,r.status,r.readAt,r.nextAt]),
    [['22','pending',null,start],['11','pending',null,start]]);
  f.now=start;
  f.daily=(id,date,_to,{edition})=>edition==='standard'?{days:[{date}],totals,dataTopic:'STD_BASIC_DATA'}:{days:[],totals};
  const one=f.s.tick();assert.equal(f.s.tick(),one);
  await one;
  assert.equal(f.calls.length,18);
  assert.equal(new Set(f.calls.map(a=>a.join('/'))).size,18);
  for (const plan of [a,b]) {
    const {scheduledCapture,wall}=f.view(plan);
    assert.deepEqual(scheduledCapture.accounts.map(r=>r.accountId),plan.accountIds);
    assert.equal(wall.samples.length,2);
    for (const r of scheduledCapture.accounts) {
      assert.equal(r.readAt,start);assert.equal(r.nextAt,start+minute);assert.equal(r.status,'ok');
      assert.deepEqual(r.editionReports.standard.totals,totals);
      assert.equal(r.editionReports.marketing.status,'empty');
      assert.equal(r.editionReports.marketing.totals,null);
      assert.equal(r.editionReports.marketing.materialCount,0);
    }
  }
  const overlapping=f.add(['22'],start+1);
  f.now++;await f.reopen();await f.s.tick();
  assert.equal(f.calls.length,18);assert.equal(f.view(overlapping).scheduledCapture.accounts[0].nextAt,start+minute);
  f.now=start+minute;await f.s.tick();assert.equal(f.calls.length,36);
  assert.equal(f.view(overlapping).wall.samples[0].at,f.now);
  assert.deepEqual({...f.db.prepare('SELECT id,status,mode FROM shows').get()},{id:'manual',status:'running',mode:'observe'});
  for (const table of ['operations','samples','ai_reviews','conversation']) assert.equal(f.db.prepare('SELECT count(*) n FROM '+table).get().n,0);
});

test('部分失败保留已读页；目录确认撤权后隔离旧值并保留原始证据，重启后不再读取',async t=>{
  const f=fixture(t), plan=f.add(['11','22']);
  f.detail=({advertiserId,edition,level,page})=>{
    if (advertiserId==='22') return emptyPage;
    if (edition==='marketing' && level==='material') throw new Error('无素材维度');
    if (level==='ad' && page===2) throw new Error('翻页失败');
    if (level==='ad') return {...emptyPage,pageSize:1,total:2,rows:[{id:'10',name:'测试广告',...totals}]};
    return emptyPage;
  };
  await f.s.tick();
  const [a,b]=f.view(plan).scheduledCapture.accounts;
  assert.equal(a.status,'partial');assert.equal(b.status,'empty');
  const group=a.editionReports.marketing;
  assert.deepEqual(group.errors,{ad:'翻页失败',material:'无素材维度'});
  assert.equal(group.adCount,2);assert.equal(group.materialCount,null);
  assert.equal(group.apiReports.ad.complete,false);assert.equal(group.apiReports.ad.sampledRows,1);
  assert.equal(group.apiReports.ad.rows,undefined);
  const priorEvidence=f.db.prepare("SELECT evidence FROM plan_capture_jobs WHERE account_id='11'").get().evidence;
  assert.equal(JSON.parse(priorEvidence).marketing.apiReports.ad.rows[0].id,'10');
  f.now=a.nextAt;
  f.daily=(id,_from,_to,{edition})=>{
    if (id==='11' && edition==='marketing') throw Object.assign(new Error('目录已确认撤权'),{status:403,code:'ACCOUNT_NOT_AUTHORIZED'});
    return {days:[],totals};
  };
  await f.s.tick();await f.reopen();
  const lost=f.view(plan).scheduledCapture.accounts[0];
  assert.equal(lost.status,'forbidden');assert.equal(lost.nextAt,null);assert.equal(lost.readAt,null);
  assert.deepEqual(lost.editionReports,{});
  assert.equal(f.db.prepare("SELECT evidence FROM plan_capture_jobs WHERE account_id='11'").get().evidence,priorEvidence);
  const before=f.calls.length;f.now+=5*minute;await f.s.tick();
  assert(f.calls.slice(before).every(([id])=>id==='22'));
});

test('同一公司收到 Retry-After 后停止排队中的页及其他户，重启遵守服务器窗口',async t=>{
  const f=fixture(t), plan=f.add(['11','22']), at=f.now;
  f.daily=()=>{throw Object.assign(new Error('服务限频'),{status:429,retryAfter:320});};
  await f.s.tick();
  const firstCount=f.calls.length;
  assert(firstCount>=1 && firstCount<=2);
  assert.equal(f.view(plan).scheduledCapture.accounts[0].status,'error');
  assert.deepEqual(f.view(plan).scheduledCapture.accounts.map(r=>r.nextAt),[at+320_000,at+320_000]);
  f.daily=()=>({days:[],totals});
  await f.reopen();f.now+=319_999;await f.s.tick();assert.equal(f.calls.length,firstCount);
  f.now++;await f.s.tick();assert.equal(f.calls.length,firstCount+12);
  assert(f.view(plan).scheduledCapture.accounts.every(r=>r.status==='empty'));
});

test('结束时只向仍在排期内的订户保存；关闭中断后不重复读；错过窗口可辨认',async t=>{
  const f=fixture(t), at=f.now;
  const expired=f.add(['11'],at,at+1000), long=f.add(['11']);
  const pending=Promise.withResolvers(), entered=Promise.withResolvers();
  f.daily=async()=>{entered.resolve();await pending.promise;return {days:[],totals};};
  const first=f.s.tick();await entered.promise;
  f.now=at+1000;pending.resolve();await first;
  assert.equal(f.view(expired).scheduledCapture.accounts[0].readAt,null);
  assert.deepEqual(f.view(expired).wall.samples,[]);
  assert.equal(f.view(long).scheduledCapture.accounts[0].readAt,at);
  const missed=f.add(['33'],at,at+1);
  assert.equal(f.view(missed).scheduledCapture.accounts[0].status,'missed');
  const started=Promise.withResolvers();
  f.daily=(_id,_from,_to,{signal})=>new Promise((resolve,reject)=>{
    started.resolve();
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  });
  f.now+=minute;
  const second=f.s.tick();await started.promise;await f.reopen();await second;
  const count=f.calls.length;
  await f.s.tick();assert.equal(f.calls.length,count);
  assert.equal(f.view(long).scheduledCapture.accounts[0].status,'error');
  assert.equal(f.view(long).wall.samples.length,1);
  f.now+=minute;f.daily=()=>({days:[],totals});await f.s.tick();
  assert.equal(f.calls.length,count+6);assert.equal(f.view(long).wall.samples.length,2);
});

test('历史排期返回所在库公司且重试不启用，显式关闭保持幂等，公司冲突被拒绝',async t=>{
  const f=fixture(t), raw=input(['11'],f.now,f.now+minute);
  f.db.prepare('INSERT INTO delivery_plans(id,config) VALUES(?,?)').run(raw.id,JSON.stringify({...raw,company:'orgalpha'}));
  assert.deepEqual(getPlan(f.db,raw.id),{...raw,revision:1,company:'orgbravo',autoCollect:false});
  assert.equal(savePlan(f.db,raw).autoCollect,false);
  const edited=updatePlan(f.db,raw.id,{...raw,revision:1,douyinId:'new',accountIds:['22']});
  assert.equal(edited.autoCollect,false);assert.equal(edited.revision,2);
  assert.equal(listPlans(f.db,null).plans[0].company,'orgbravo');
  assert.throws(()=>savePlan(f.db,{...raw,autoCollect:true}),{status:409});
  const opted=savePlan(f.db,{...raw,id:randomUUID(),autoCollect:false});
  assert.equal(savePlan(f.db,opted).autoCollect,false);
  assert.throws(()=>savePlan(f.db,{...raw,company:'orgalpha'}),{status:403});
  await f.s.tick();
  assert.deepEqual(f.view(raw).scheduledCapture,{enabled:false,intervalSec:60,accounts:[]});assert.equal(f.calls.length,0);
});

test('最后一轮跨过结束时间保留先前真实读数；同场历史窗口最多 60 轮',async t=>{
  const f=fixture(t), at=f.now, plan=f.add(['11'],at,at+65*minute+1000);
  f.daily=(_id,date)=>({days:[{date}],totals});
  for (let n=0;n<65;n++) {f.now=at+n*minute;await f.s.tick();}
  f.now+=minute;
  f.detail=()=>{f.now=at+66*minute;return emptyPage;};
  await f.s.tick();
  const {wall,scheduledCapture}=f.view(plan);
  assert.equal(wall.samples.length,60);
  assert.deepEqual(wall.samples.map(s=>s.at),Array.from({length:60},(_,i)=>at+(64-i)*minute));
  const [last]=scheduledCapture.accounts;
  assert.equal(last.readAt,at+64*minute);assert.equal(last.attemptedAt,at+65*minute);assert.equal(last.nextAt,null);
  assert.deepEqual(last.editionReports.marketing.totals,totals);
});

test('两公司服务无页面启动即恢复采集，归属变化的户不发送报表请求，列表和详情使用所在库', {timeout:4500}, async t=>{
  const directory=mkdtempSync(join(tmpdir(),'company-scheduled-http-'));
  const companies=['orgalpha','orgbravo'], id=randomUUID(), now=Date.now();
  const completed=Promise.withResolvers(), calls=[],unexpected=[];
  const unused=()=>{unexpected.push('extra');throw new Error('越过只读报表边界');};
  const clients={};
  for (const [index,company] of companies.entries()) {
    const store=openDashboard(join(directory,'companies',company),{company});
    const allowed=String(101+index), ids=index?[allowed]:[allowed,'999'];
    try {savePlan(store.db,{...input(ids,now-1000,now+60_000),id});} finally {store.close();}
    clients[company]={
      listReportAccounts:async()=>({advertisers:[{advertiserId:allowed,name:null}]}),
      readReportRange:async(accountId,date,_to,{edition})=>{
        calls.push([company,accountId,edition,'daily']);
        return {days:[{date}],totals:{...totals,spendFen:index}};
      },
      readReportDetails:async({advertiserId,edition,level})=>{
        calls.push([company,advertiserId,edition,level]);
        if (calls.length===12) completed.resolve();
        return emptyPage;
      },
    };
  }
  const app=await serve({directory,port:0,worker:true,includeHistory:false,reportClients:clients,
    platform:{capture:unused,setEnabled:unused,verifyStopped:unused},ledger:{configure:unused,record:unused},
    ai:{analyze:unused,close(){}}});
  t.after(async()=>{await app.close();rmSync(directory,{recursive:true,force:true});});
  await completed.promise;
  for (const [i,company] of companies.entries()) {
    const url=app.url+'/company/'+company+'/api/live-plans';
    const {plans}=await (await fetch(url)).json();
    const {plan}=await (await fetch(url+'/'+id)).json();
    assert.equal(plan.company,company);assert.equal(plans[0].company,company);
    assert.deepEqual(plans[0].scheduledCapture,plan.scheduledCapture);
    const [r,lost]=plan.scheduledCapture.accounts;
    assert.equal(r.accountId,String(101+i));assert.equal(r.status,'ok');
    assert.equal(r.editionReports.standard.totals.spendFen,i);
    assert.deepEqual(r.editionMetrics.standard,{spendFen:null,orders:null,rateFrom:null,spendRateFenPerMinute:null,
      measuredFrom:r.readAt,sampledAt:r.readAt});
    if (!i) assert.equal(lost.status,'forbidden');
    assert(plan.wall.samples.some(s=>s.scheduled && s.at===r.readAt));
    assert.equal(plans[0].wall,undefined);
  }
  assert.equal(calls.length,12);assert(calls.every(call=>call[1]!=='999'));
  assert.deepEqual(unexpected,[]);
});

test('通过排期表单接口保存未来场次，客户端离开后定时触发，服务重启保留结果并遵守预约', {timeout:12_000}, async t=>{
  const directory=mkdtempSync(join(tmpdir(),'scheduled-timer-http-'));
  const entered=Promise.withResolvers(), calls=[];
  const client={
    listReportAccounts:async()=>({advertisers:[{advertiserId:'123',name:null}]}),
    async readReportRange(id,_from,_to,{edition}) {calls.push([id,edition,Date.now()]);return {days:[],totals};},
    async readReportDetails(q) {
      calls.push([q.advertiserId,q.edition,Date.now()]);
      if (calls.length===6) entered.resolve();
      return emptyPage;
    },
  };
  const options={port:0,directory,worker:true,includeHistory:false,reportClients:{orgalpha:client},
    platform:{},ledger:{},ai:{status:async()=>({connected:false,sharing:false}),close(){}}};
  let app=await serve(options);
  t.after(async()=>{try {await app?.close();} finally {rmSync(directory,{recursive:true,force:true});}});
  const base=app.url+'/company/orgalpha/api';
  const {csrf}=await (await fetch(base+'/state')).json();
  const start=Date.now()+250, plan=input(['123'],start,start+minute);
  const saved=await fetch(base+'/plans',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf,Connection:'close'},
    body:JSON.stringify(plan)});
  assert.equal(saved.status,200);assert.equal((await saved.json()).plan.autoCollect,true);
  await entered.promise;
  assert(calls.every(([, ,at])=>at>=start));
  // The sixth adapter call happens before both editions and the final account
  // recheck finish. Wait for the actual commit, without a dashboard HTTP poll.
  const probe=new DatabaseSync(join(directory,'companies','orgalpha','dashboard.sqlite3'),{readOnly:true});
  try {
    const persisted=probe.prepare("SELECT status FROM plan_capture_events WHERE plan_id=? AND account_id='123'");
    const signal=AbortSignal.timeout(3000);
    let receipt;
    while (!(receipt=persisted.get(plan.id))) await delay(10,undefined,{signal});
    assert.equal(receipt.status,'empty');
  } finally {probe.close();}
  await app.close();app=await serve(options);
  const {plan:result}=await (await fetch(app.url+'/company/orgalpha/api/live-plans/'+plan.id)).json();
  assert.equal(result.wall.samples.length,1);assert.equal(result.scheduledCapture.accounts[0].status,'empty');
  assert.equal(calls.length,6);
});

test('服务关闭先取消在途报表，再关闭归属目录，中断不会写成一次失败采样', {timeout:4000},async t=>{
  const directory=mkdtempSync(join(tmpdir(),'scheduled-shutdown-http-'));
  const path=join(directory,'companies','orgalpha'), seed=openDashboard(path,{company:'orgalpha'});
  const now=Date.now(), plan=input(['123'],now-1000,now+minute);
  try {savePlan(seed.db,plan);} finally {seed.close();}
  const entered=Promise.withResolvers(), signals=[];
  let cancelledBeforeDirectory;
  const accounts={accounts:async()=>({advertisers:[{advertiserId:'123'}]}),
    close(){cancelledBeforeDirectory=signals.length>0 && signals.every(signal=>signal.aborted);}};
  const client={
    readReportRange:async(_id,_start,_end,{signal})=>{
      signals.push(signal);entered.resolve();
      await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    },
    readReportDetails:async()=>assert.fail('关闭后不可继续读明细'),
  };
  const app=await serve({port:0,directory,worker:true,includeHistory:false,reportClients:{directory:accounts,orgalpha:client},
    platform:{},ledger:{},ai:{close(){}}});
  t.after(async()=>{await app.close();rmSync(directory,{recursive:true,force:true});});
  await entered.promise;
  const closing=app.close();assert.equal(closing,app.close());await closing;
  assert.equal(cancelledBeforeDirectory,true);
  const probe=new DatabaseSync(join(path,'dashboard.sqlite3'),{readOnly:true});
  try {
    assert.equal(probe.prepare('SELECT count(*) n FROM plan_capture_events').get().n,0);
    const row=probe.prepare('SELECT attempted_at,next_at,summary FROM plan_capture_jobs WHERE plan_id=?').get(plan.id);
    assert.ok(row.attempted_at>0 && row.next_at>row.attempted_at);assert.equal(row.summary,null);
  } finally {probe.close();}
});


test('编辑重排未开场任务，保留已读证据及失权状态；移除户不再采样或出现在大屏',async t=>{
  const f=fixture(t),at=f.now,plan=f.add(['11','22','33'],at+minute,at+4*minute);
  const edit=(previous,patch)=>updatePlan(f.db,plan.id,{...previous,...patch});
  const nowPlan=edit(plan,{startsAt:new Date(at).toISOString(),endsAt:new Date(at+3*minute).toISOString()});
  f.check=([id])=>{if (id==='33') throw Object.assign(new Error('失权'),{status:403});};
  f.daily=(_id,date)=>({days:[{date}],totals});
  await f.s.tick();
  const old=f.view(plan).scheduledCapture.accounts;
  assert.deepEqual(old.map(r=>[r.accountId,r.status]),[['11','ok'],['22','ok'],['33','forbidden']]);
  const follow=edit(nowPlan,{accountIds:['22','33','44']});
  const view=f.view(plan);
  assert.deepEqual(view.scheduledCapture.accounts.map(r=>r.accountId),follow.accountIds);
  assert.deepEqual(view.scheduledCapture.accounts.slice(0,2),old.slice(1));
  assert.ok(view.wall.samples.every(r=>r.accountId!=='11'));
  const stored=f.db.prepare('SELECT * FROM plan_capture_events WHERE plan_id=? AND account_id=?');
  assert.equal(stored.all(plan.id,'11').length,1);
  assert.throws(()=>edit(follow,{startsAt:new Date(at+1).toISOString()}),/已有采样记录/u);
  assert.deepEqual(getPlan(f.db,plan.id),follow);
  f.calls=[];f.now+=minute;await f.s.tick();
  assert.deepEqual([...new Set(f.calls.map(([id])=>id))].sort(),['22','44']);
  assert.equal(stored.all(plan.id,'11').length,1);
  assert.equal(f.view(plan).scheduledCapture.accounts[0].editionMetrics.standard.measuredFrom,at);
  const sequence=f.db.prepare('SELECT sequence FROM delivery_plans WHERE id=?').get(plan.id).sequence;
  assert.equal(sequence,1);
});

test('采样回写前保持目标范围，关联手动监控和单户日报的原授权不被编辑延展',async t=>{
  const f=fixture(t),at=f.now,plan=f.add(['11','22']);
  const edit=patch=>updatePlan(f.db,plan.id,{...getPlan(f.db,plan.id),...patch});
  const deferred=Promise.withResolvers(),entered=Promise.withResolvers();
  f.check=async([id])=>{if (id==='11') {entered.resolve();await deferred.promise;}};
  const recording=f.s.tick();
  await entered.promise;
  try {
    assert.throws(()=>edit({accountIds:['22']}),/正在采样/u);
    edit({douyinId:'corrected'});
  } finally {deferred.resolve();await recording;}
  assert.deepEqual(f.view(plan).scheduledCapture.accounts.map(r=>r.status),['empty','empty']);
  f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES('manual',?,?,'running','auto',?)")
    .run(JSON.stringify({accountId:'11',planId:plan.id}),at,at);
  const longer={endsAt:new Date(Date.parse(plan.endsAt)+minute).toISOString()};
  for (const patch of [{accountIds:['22']},{anchor:'other'},longer]) assert.throws(()=>edit(patch),/先结束本场关联/u);
  edit({accountIds:['11','33'],douyinId:'fixed'});
  f.db.exec("UPDATE shows SET status='stopped' WHERE id='manual'");
  edit({accountIds:['11']});
  f.db.prepare("INSERT INTO plan_daily(plan_id,enabled,next_at,failures,snapshot) VALUES(?,1,?,0,?)")
    .run(plan.id,at,JSON.stringify({accountId:'11'}));
  assert.throws(()=>edit(longer),/先暂停/u);
  assert.throws(()=>edit({accountIds:['22']}),/先暂停/u);
  assert.equal(edit({anchor:'corrected'}).anchor,'corrected');
});

test('删除排期只取消目标任务，已存样本及其他订阅者的在途采样可以保留',async t=>{
  const f=fixture(t),a=f.add(['11','22']),b=f.add(['11']);
  await f.s.tick();
  f.now+=minute;
  const entered=Promise.withResolvers(),held=Promise.withResolvers();
  const signals=[];
  f.daily=(_id,_from,_to,{signal})=>{
    entered.resolve();signals.push(signal);
    return held.promise;
  };
  const pending=f.s.tick();await entered.promise;
  try {
    deletePlan(f.db,a.id,{revision:a.revision});f.s.cancelUnusedRead();
    assert.ok(signals.every(s=>!s.aborted));
  } finally {held.resolve({days:[],totals});await pending;}
  const events=f.db.prepare('SELECT count(*) AS n FROM plan_capture_events WHERE plan_id=?');
  assert.equal(events.get(a.id).n,2);assert.equal(events.get(b.id).n,2);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_capture_jobs WHERE plan_id=? AND next_at IS NOT NULL').get(a.id).n,0);
  await f.reopen();f.now+=minute;
  const alone=Promise.withResolvers(),release=Promise.withResolvers();
  let signal;
  f.daily=(_id,_from,_to,options)=>{signal=options.signal;alone.resolve();return release.promise;};
  const last=f.s.tick();await alone.promise;
  const count=f.calls.length;
  try {
    deletePlan(f.db,b.id,{revision:b.revision});f.s.cancelUnusedRead();
    assert.ok(signal.aborted);
  } finally {release.resolve({days:[],totals});await last;}
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_capture_events WHERE plan_id=?').get(b.id).n,2);
  f.now+=2*minute;await f.s.tick();assert.equal(f.calls.length,count);
});

test('运行、交接、收场中的关联监控阻止删除，结束后保留该监控历史',t=>{
  const f=fixture(t),plan=f.add(['11']);
  f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES('linked',?,?,'running','observe',?)")
    .run(JSON.stringify({planId:plan.id,accountId:'11'}),f.now,f.now);
  for (const status of ['running','ending','closing']) {
    f.db.prepare("UPDATE shows SET status=? WHERE id='linked'").run(status);
    assert.throws(()=>deletePlan(f.db,plan.id,{revision:1}),/先结束本场关联的监控/u);
    assert.deepEqual(getPlan(f.db,plan.id),plan);
  }
  f.db.exec("UPDATE shows SET status='closed' WHERE id='linked'");
  deletePlan(f.db,plan.id,{revision:1});
  assert.equal(getPlan(f.db,plan.id),null);
  assert.equal(f.db.prepare("SELECT status FROM shows WHERE id='linked'").get().status,'closed');
});

test('删去共享采样的长排期时，刚结束的短排期完成收尾并保留前一次读数',async t=>{
  const f=fixture(t),at=f.now,short=f.add(['11'],at,at+2*minute),long=f.add(['11']);
  await f.s.tick();
  const previous=f.view(short).scheduledCapture.accounts[0];
  f.now+=minute;
  const entered=Promise.withResolvers(),held=Promise.withResolvers();
  f.daily=()=>{entered.resolve();return held.promise;};
  const batch=f.s.tick();await entered.promise;
  try {
    f.now+=minute;
    deletePlan(f.db,long.id,{revision:1});f.s.cancelUnusedRead();
  } finally {held.resolve({days:[],totals});await batch;}
  const row=f.db.prepare('SELECT next_at,status,summary FROM plan_capture_jobs WHERE plan_id=?').get(short.id);
  assert.equal(row.next_at,null);
  assert.equal(row.status,previous.status);
  assert.equal(JSON.parse(row.summary).readAt,previous.readAt);
  assert.equal(f.view(short).wall.samples.length,1);
});
