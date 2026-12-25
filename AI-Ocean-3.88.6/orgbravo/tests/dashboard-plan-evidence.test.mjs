import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openDashboard} from '../src/dashboard/store.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {enrichLivePlans} from '../src/dashboard/live-metrics.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {managedPrompt} from '../src/dashboard/managed-fusion.mjs';

const minute=60_000, base=Date.parse('2026-12-07T17:00:00+08:00'), company='orgbravo';
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const versions=['standard','marketing'];
const totals=spendFen=>({spendFen,impressions:123,clicks:45,conversions:6});
const lib=()=>import('../src/dashboard/plan-evidence.mjs');
function scene(t,start=base) {
  const dir=mkdtempSync(join(tmpdir(),'plan-evidence-'));
  const f={now:start,amounts:{},badVersion:null};
  const client={
    readReportRange(id,from,_to,{edition}) {
      if (f.badVersion===edition) throw Error('该版日报读取中断');
      return {days:[{date:from}],totals:totals(f.amounts[id]?.[edition]??0),
        dataTopic:edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA'};
    },
    readReportDetails({advertiserId,edition,level,page}) {
      const ad=level==='ad',idField=ad?(edition==='standard'?'cdp_project_id':'cdp_promotion_id'):'material_id';
      const detail=edition==='standard'?f.rows?.[advertiserId]:null;
      const all=ad?(detail??[{id:'0009',...totals(f.amounts[advertiserId]?.[edition]??0)}]):[{id:'0010',...totals(990000)}];
      return {page,pageSize:20,total:all.length,rows:all.slice((page-1)*20,page*20),sortField:idField,idField,
        dataTopic:edition==='standard'?(ad?'STD_BASIC_DATA':'STD_MATERIAL_DATA'):(ad?'BASIC_DATA':'MATERIAL_DATA')};
    }
  };
  function open() {
    f.store=openDashboard(dir,{company}); f.db=f.store.db;
    f.capture=planCapture(f.db,client,ids=>f.check?.(ids),()=>f.now,{readAdAvailability:({accountId})=>({
      source:'oceanengine-browser',accountId,statDate:day.format(f.now),status:'enabled',edition:'standard',id:'0009',readAt:f.now
    })});
  }
  open();
  f.add=(ids=['001'],options={})=>savePlan(f.db,{id:randomUUID(),accountIds:ids,anchor:'本场',douyinId:'测试',
    capturePolicy:'enabledAds',startsAt:new Date(start+30*minute).toISOString(),endsAt:new Date(start+150*minute).toISOString(),...options},f.now);
  f.tick=async when=>{f.now=when; await f.capture.tick();};
  f.read=async p=>(await lib()).buildPlanEvidence(f.db,p,f.now);
  f.reopen=async()=>{await f.capture.close();f.store.close();open();};
  f.member=(p,id,from,projectIds=[])=>{
    const sid=randomUUID();
    f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','auto',?)")
      .run(sid,JSON.stringify({company,accountId:id,planId:p.id,planAiMember:true,dualSource:true,projectIds,managedFrom:from}),from,from);
    return sid;
  };
  f.browser=(p,id,sid,at,overrides={})=>{
    const group={status:'ok',statDate:day.format(at),capturedAt:at,platformAt:at,spendFen:1234,paid:0,projects:[]};
    const point={company,accountId:id,sessionId:sid,planId:p.id,reportEdition:'both',metricsEdition:'standard',
      collectionStatus:'ok',statDate:day.format(at),platformAt:at,browserEditions:{standard:group,marketing:group},...overrides};
    const rid=randomUUID(),raw=JSON.stringify(point);
    f.db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'off')").run(rid,sid,at,raw,raw);
    return rid;
  };
  t.after(async()=>{await f.capture.close();f.store.close();rmSync(dir,{recursive:true,force:true});});
  return f;
}

test('同户上午三千、本场新增两千，开播前取基线；接管后首笔单独起算且重启保持',async t=>{
  const f=scene(t),p=f.add();
  f.amounts['001']={standard:300000,marketing:0};await f.tick(base);
  let e=await f.read(p);
  assert.equal(e.todaySpendFen,300000);assert.equal(e.observedSpendFen,null);assert.equal(e.complete,false);
  f.amounts['001'].standard=400000;await f.tick(base+minute);
  const takeover=f.now+1000,sid=f.member(p,'001',takeover);
  f.amounts['001'].standard=450000;await f.tick(base+2*minute);
  e=await f.read(p);assert.equal(e.managedSpendFen,null);
  await f.reopen();
  f.amounts['001'].standard=500000;await f.tick(base+3*minute);
  const rid=f.browser(p,'001',sid,f.now);
  e=await f.read(p);
  assert.deepEqual([e.todaySpendFen,e.observedSpendFen,e.managedSpendFen],[500000,200000,50000]);
  assert.deepEqual([e.from,e.managedFrom,e.managedBaselineFrom],[base,takeover,base+2*minute]);
  assert.equal(e.complete,true);assert.equal(e.fresh,true);assert.equal(e.expiresAt,f.now+minute);
  const s=e.accounts[0].versions.standard;
  assert.equal(s.source,'oceanengine-api');assert.equal(s.platformAt,null);assert.equal(s.receivedAt,f.now);
  assert.equal(s.comparable,true);assert.equal(e.accounts[0].browser.roundId,rid);
  assert.equal(e.versions.marketing.todaySpendFen,0);assert.equal(e.versions.marketing.observedSpendFen,0);
  assert.equal(s.scope.level,'account');assert.ok(s.refs.length>0);
  f.now+=minute;assert.equal((await f.read(p)).fresh,false);
  f.db.prepare("UPDATE shows SET mode='observe' WHERE id=?").run(sid);
  f.amounts['001'].standard=600000;await f.tick(f.now);
  assert.equal((await f.read(p)).managedSpendFen,50000);
  f.db.prepare("UPDATE shows SET mode='auto',config=json_set(config,'$.managedFrom',?) WHERE id=?").run(f.now+100,sid);
  assert.equal((await f.read(p)).managedSpendFen,null);
});

test('北京时间跨日分段，账户日报计数回退不能成为可放量的新观测，未计入反弹',async t=>{
  const start=Date.parse('2026-12-07T23:58:00+08:00');
  const f=scene(t,start),p=f.add();f.amounts['001']={standard:100,marketing:0};
  await f.tick(start);f.amounts['001'].standard=130;await f.tick(start+minute);
  f.amounts['001'].standard=4000;await f.tick(start+2*minute);
  let e=await f.read(p);
  assert.deepEqual([e.todaySpendFen,e.observedSpendFen],[4000,30]);
  assert.equal(e.complete,false);
  f.amounts['001'].standard=4050;await f.tick(start+3*minute);
  assert.equal((await f.read(p)).observedSpendFen,80);
  f.amounts['001'].standard=4030;await f.tick(start+4*minute);
  e=await f.read(p);assert.equal(e.observedSpendFen,80);assert.equal(e.complete,false);
  assert.match(e.gaps.join(' '),/回退|不可比/);
  f.amounts['001'].standard=4055;await f.tick(start+5*minute);
  assert.equal((await f.read(p)).observedSpendFen,85);
});

test('分户分版缺口、错户、撤权都不能用跨户数字补齐，压缩列表与详情保持同一金额',async t=>{
  const f=scene(t),p=f.add(['001','1']);
  f.amounts={'001':{standard:1500,marketing:50},'1':{standard:800,marketing:0}};
  await f.tick(base);
  f.amounts['001'].standard=1600;f.amounts['1'].standard=820;
  await f.tick(base+minute);
  let e=await f.read(p);assert.equal(e.todaySpendFen,2470);assert.equal(e.observedSpendFen,120);
  const {attachPlanEvidence}=await lib();
  const [list]=attachPlanEvidence(f.db,[p],f.now,{detail:false}),[detail]=attachPlanEvidence(f.db,[p],f.now,{detail:true});
  assert.deepEqual(list.evidence.accounts,[]);assert.equal(detail.evidence.accounts.length,2);
  assert.deepEqual([list.evidence.observedSpendFen,list.evidence.versions.standard.todaySpendFen],[120,2420]);
  f.db.prepare("UPDATE plan_capture_jobs SET summary=json_set(summary,'$.accountId','1') WHERE account_id='001'").run();
  e=await f.read(p);assert.equal(e.accounts[0].todaySpendFen,null);assert.equal(e.complete,false);
  assert.equal(e.observedSpendFen,20);assert.match(e.gaps.join(' '),/001/);
  f.badVersion='marketing';await f.tick(base+2*minute);
  e=await f.read(p);assert.equal(e.complete,false);assert.match(e.gaps.join(' '),/标准版/);
  f.db.prepare("INSERT INTO plan_capture_revocations(account_id,generation,revoked_at) VALUES('1',1,?)").run(f.now);
  e=await f.read(p);assert.equal(e.accounts[1].todaySpendFen,null);assert.equal(e.accounts[1].observedSpendFen,null);
  assert.equal(e.accounts[1].versions.standard.refs.length,0);
  assert.equal((await f.read({...p,company:'orgalpha'})).todaySpendFen,null);
});

test('同户同日先后两场分别建基线，窗口重叠标明归属不明且不重复汇总日报',async t=>{
  const f=scene(t),p=f.add(['001'],{startsAt:new Date(base).toISOString(),endsAt:new Date(base+2*minute).toISOString()});
  f.amounts['001']={standard:300000,marketing:0};await f.tick(base);
  f.amounts['001'].standard=320000;await f.tick(base+minute);
  f.now=base+3*minute;
  const p2=f.add();f.amounts['001'].standard=400000;await f.tick(f.now);
  f.amounts['001'].standard=500000;await f.tick(base+4*minute);
  let e=await f.read(p2);
  assert.equal(e.observedSpendFen,100000);assert.equal(e.complete,true);
  f.add();f.amounts['001'].standard+=10;await f.tick(base+5*minute);
  e=await f.read(p2);
  assert.equal(e.observedSpendFen,100010);assert.equal(e.todaySpendFen,500010);
  assert.equal(e.complete,false);assert.match(e.gaps.join(' '),/重叠|归属/);
});

test('本场有两个托管户，第二户浏览器断开会拦住整场，资料和读数不串入第一户模型',async t=>{
  const f=scene(t),p=f.add(['001','998877']);
  f.amounts={'001':{standard:100,marketing:5},'998877':{standard:987654,marketing:6}};
  const sidA=f.member(p,'001',base),sidB=f.member(p,'998877',base);
  await f.tick(base);f.browser(p,'001',sidA,base);f.browser(p,'998877',sidB,base);
  f.amounts['001'].standard=150;await f.tick(base+minute);f.browser(p,'001',sidA,f.now);
  let e=await f.read(p);
  assert.equal(e.fresh,false);assert.match(e.gaps.join(' '),/998877.*浏览器/);
  f.browser(p,'998877',sidB,f.now);e=await f.read(p);assert.equal(e.complete,true);assert.equal(e.fresh,true);
  const frame=f.capture.latestApi({company,planId:p.id,accountId:'001'},f.now,{withObservation:true});
  const group={capturedAt:f.now,projects:[]};
  const cur={id:'round-a',at:f.now,statDate:day.format(f.now),projects:[],browserEditions:{standard:group,marketing:group}};
  const prompt=managedPrompt({id:sidA,planId:p.id,accountId:'001',managedFrom:base,projectIds:[]},cur,null,[],[],frame,null,f.now);
  const m=JSON.parse(prompt).fusion.accountMetrics;
  assert.deepEqual([m.todaySpendFen,m.observedSpendFen,m.managedSpendFen],[155,50,50]);
  assert.equal(m.platformAt,null);assert.doesNotMatch(prompt,/998877|987654/);
});

test('只有历史浏览器监控时保留真实观测起点、零归因和空成本，不推整户今日累计',async t=>{
  const f=scene(t),p=f.add(['001'],{capturePolicy:undefined,autoCollect:false,startsAt:new Date(base).toISOString()});
  const sid=randomUUID();
  f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'stopped','observe',?)")
    .run(sid,JSON.stringify({planId:p.id,anchor:p.anchor,company,accountId:'001',timeZone:'Asia/Shanghai'}),base,base);
  const roundIds=[];
  for (const [i,status] of ['baseline','ok'].entries()) {
    const at=base+i*minute,raw=JSON.stringify({accountId:'001',platformAt:at,statDate:day.format(at),collectionStatus:status,
      spendFen:10000+i*250,deltaSpendFen:i?250:null,paid:0,deltaPaid:i?0:null});
    const roundId=randomUUID();roundIds.push(roundId);
    f.db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'off')").run(roundId,sid,at,raw,raw);
  }
  f.now+=minute;
  const raw=await f.read(p),enriched=await f.read(enrichLivePlans(f.db,[p],f.now)[0]);
  for (const e of [raw,enriched]) {
    assert.equal(e.todaySpendFen,null);assert.equal(e.observedSpendFen,250);
    const v=e.accounts[0].versions.standard;
    assert.equal(v.from,base);assert.equal(v.scope.level,'selected-projects');assert.equal(v.orders,0);
    assert.equal(v.costPerOrderFen,null);assert.equal(e.complete,false);assert.equal(e.managedSpendFen,null);
    assert.deepEqual(v.refs,roundIds.map(id=>'round:'+id));assert.equal(v.receivedAt,base+minute);
  }
});

test('最新日报本轮未收完时不能在过去时点看到未来金额，分版显式错来源的累计和基线同时停用',async t=>{
  const f=scene(t),p=f.add();f.amounts['001']={standard:100,marketing:5};
  await f.tick(base);f.amounts['001'].standard=250;await f.tick(base+minute);
  f.db.prepare('UPDATE plan_api_rounds SET received_at=sampled_at+5000').run();
  const before=await f.read(p);
  assert.equal(before.complete,false);assert.equal(before.todaySpendFen,null);assert.equal(before.observedSpendFen,null);
  f.now+=5010;
  f.db.prepare("UPDATE plan_capture_jobs SET summary=json_set(summary,'$.editionReports.standard.accountId','1')").run();
  const v=(await f.read(p)).accounts[0].versions.standard;
  assert.equal(v.todaySpendFen,null);assert.equal(v.observedSpendFen,null);assert.equal(v.complete,false);
});

test('另有消耗项目时只标记整户归属待核，不把项目和素材行加回日报；不跨来源计算每单成本',async t=>{
  const f=scene(t),p=f.add();const sid=f.member(p,'001',base,['0009']);
  f.rows={'001':[{id:'0009',...totals(800)},{id:'0999',...totals(100)}]};
  f.amounts['001']={standard:1000,marketing:0};await f.tick(base);
  f.rows['001'][1].spendFen=120;
  f.amounts['001'].standard=1100;await f.tick(base+minute);
  f.browser(p,'001',sid,f.now);
  const e=await f.read(p),v=e.accounts[0].versions.standard;
  assert.equal(e.todaySpendFen,1100);assert.equal(e.observedSpendFen,100);
  assert.equal(v.scope.level,'account');assert.equal(v.orders,null);assert.equal(v.costPerOrderFen,null);
  assert.equal(e.complete,false);assert.match(e.gaps.join(' '),/其他.*项目|归属/);
});

test('大页可保留缺口总数，不传所有分户缺口或逐户浏览器证据',async t=>{
  const f=scene(t),p=f.add(Array.from({length:80},(_,i)=>String(i+1)));
  const {attachPlanEvidence}=await lib();
  const [list]=attachPlanEvidence(f.db,[p],f.now);
  const e=list.evidence;
  assert.equal(e.accountCount,80);assert.equal(e.complete,false);assert.equal(e.coveredAccounts,0);
  assert.ok(e.gapCount>e.gaps.length);
  assert.ok(Buffer.byteLength(JSON.stringify(e))<11000);
  assert.equal(e.todaySpendFen,null);
});

test('目录授权中断后隐藏原金额，恢复两轮仍标明本场较早支出无法核对',async t=>{
  const f=scene(t),p=f.add(); f.amounts['001']={standard:100,marketing:0};await f.tick(base);
  f.amounts['001'].standard=23579;await f.tick(base+minute);
  assert.equal((await f.read(p)).observedSpendFen,23479);
  f.check=()=>{throw Object.assign(Error('目录暂不可用'),{status:503});};await f.tick(base+2*minute);
  let e=await f.read(p);
  assert.equal(e.complete,false);assert.equal(e.observedSpendFen,null);
  assert.doesNotMatch(JSON.stringify(e),/23579|23479/);
  f.check=undefined;f.amounts['001'].standard=27000;await f.tick(base+4*minute);
  f.amounts['001'].standard=27025;await f.tick(base+5*minute);
  e=await f.read(p);
  assert.equal(e.observedSpendFen,25);assert.equal(e.fresh,true);assert.equal(e.complete,false);
  assert.match(e.gaps.join(' '),/授权.*中断|授权恢复/);assert.doesNotMatch(JSON.stringify(e),/23579|23479/);
});

test('广告分页超过采样上限或返回重复 ID 时不以完整归属放量',async t=>{
  const f=scene(t),p=f.add();
  await f.tick(base);await f.tick(base+minute);
  assert.equal((await f.read(p)).complete,true);
  for (const [i,ids] of [[0,Array.from({length:120},(_,j)=>String(j+1000))],[1,['1000','1000']]]) {
    f.rows={'001':ids.map(id=>({id,...totals(0)}))};await f.tick(base+(i+2)*minute);
    const e=await f.read(p);
    assert.equal(e.accounts[0].versions.standard.scope.adReportComplete,false);
    assert.equal(e.complete,false);assert.match(e.gaps.join(' '),/广告.*覆盖|明细.*完整/);
  }
});

test('只在排期保存之前花过钱的其他项目不影响本场新的可比增量',async t=>{
  const f=scene(t),p=f.add();const sid=f.member(p,'001',base,['0009']);
  f.amounts['001']={standard:1000,marketing:0};
  f.rows={'001':[{id:'0009',...totals(800)},{id:'0999',...totals(200)}]};
  await f.tick(base);f.rows['001'][0].spendFen=950;f.amounts['001'].standard=1150;
  await f.tick(base+minute);f.browser(p,'001',sid,f.now);
  const e=await f.read(p);assert.equal(e.observedSpendFen,150);assert.equal(e.complete,true);
});

test('23:59 接管后与次日首点无法作差，00:01 才有该次接管的首个金额',async t=>{
  const start=Date.parse('2026-12-07T23:57:00+08:00'),f=scene(t,start),p=f.add();
  f.amounts['001']={standard:1000,marketing:0};await f.tick(start);
  f.amounts['001'].standard=1200;await f.tick(start+minute);
  f.member(p,'001',start+2*minute);
  f.amounts['001'].standard=1330;await f.tick(start+2*minute);
  assert.equal((await f.read(p)).managedSpendFen,null);
  f.amounts['001'].standard=500;await f.tick(start+3*minute);
  assert.equal((await f.read(p)).managedSpendFen,null);
  f.amounts['001'].standard=550;await f.tick(start+4*minute);
  assert.equal((await f.read(p)).managedSpendFen,50);
});

test('模型保留本户归属缺口、完整引用时点和空值，明确错户资料在构建提示时即被拒绝',async t=>{
  const f=scene(t),p=f.add();f.member(p,'001',base,['0009']);
  f.amounts['001']={standard:100,marketing:0};f.rows={'001':[{id:'0009',...totals(90)},{id:'0999',...totals(10)}]};
  await f.tick(base);f.rows['001'][1].spendFen=30;f.amounts['001'].standard=120;await f.tick(base+minute);
  const {db}=f,sid=db.prepare('SELECT id FROM shows').get().id,rid=f.browser(p,'001',sid,f.now);
  const e=await f.read(p),g={capturedAt:f.now,projects:[]};
  const current={id:rid,accountId:'001',company,planId:p.id,at:f.now,projects:[],browserEditions:{standard:g,marketing:g}};
  const session={id:sid,accountId:'001',planId:p.id,managedFrom:base,projectIds:['0009']};
  const frame=f.capture.latestApi({company,planId:p.id,accountId:'001'},f.now,{withObservation:true});
  const prompt=(cur,api)=>managedPrompt(session,cur,null,[],[],api,null,f.now);
  const m=JSON.parse(prompt(current,frame)).fusion.accountMetrics;
  assert.equal(e.accounts[0].complete,false);assert.equal(m.complete,false);
  assert.match(m.versions.standard.gaps.join(' '),/归属/);
  assert.equal(m.versions.standard.observedSpendFen,20);assert.equal(m.versions.standard.receivedAt,f.now);
  assert.throws(()=>prompt(current,{...frame,accountId:'另一个户'}),/户|归属/);
  assert.throws(()=>prompt({...current,accountId:'另一个户'},frame),/户|归属/);
});

test('只有手动 API 时保留实际日报读取时刻、样本入库时刻与引用，不从单一日报倒推本场',async t=>{
  const f=scene(t),p=f.add(['001'],{capturePolicy:undefined,autoCollect:false,startsAt:new Date(base).toISOString()});
  const sid=randomUUID(),rid=randomUUID(),received=base+minute,readAt=received-500;
  f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'stopped','observe',?)")
    .run(sid,JSON.stringify({planId:p.id,anchor:p.anchor,accountId:'001',company,sampleSource:'api'}),base,base);
  const raw=JSON.stringify({accountId:'001',company,source:'oceanengine-api',reportEdition:'both',statDate:day.format(received),sampledAt:received-1000,
    collectionStatus:'ok',editionReports:{standard:{status:'ok',totals:totals(1000),dailyReadAt:readAt,dailyDataTopic:'STD_BASIC_DATA'},
      marketing:{status:'ok',totals:totals(600),dailyReadAt:readAt,dailyDataTopic:'BASIC_DATA'}}});
  f.db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'off')").run(rid,sid,received,raw,raw);
  f.now=received;
  const e=await f.read(p),v=e.accounts[0].versions.standard;
  assert.equal(e.todaySpendFen,1600);assert.equal(e.observedSpendFen,null);assert.equal(e.complete,false);
  assert.equal(v.todayAt,readAt);assert.equal(v.receivedAt,received);assert.equal(v.platformAt,null);
  assert.ok(v.refs.includes('round:'+rid));
});

test('排期归属保留晚保存和历史提前采集的边界，截止时刻与相邻排期不重叠',async t=>{
  const f=scene(t),iso=at=>new Date(at).toISOString();
  const p=f.add(['001','002','003'],{capturePolicy:undefined,autoCollect:false,startsAt:iso(base),endsAt:iso(base+3*minute)});
  // A saved capture window can begin later than a nominal start, even for
  // an as-of read. Do not treat that entire nominal period as overlapping.
  f.now=base+minute;
  f.add(['001'],{startsAt:iso(base),endsAt:iso(base+4*minute)});
  const early=f.add(['002'],{capturePolicy:undefined,startsAt:iso(base+8*minute),endsAt:iso(base+20*minute)});
  f.db.prepare(`INSERT INTO plan_ad_activity(slot_id,auth_generation,round_at,read_at,phase,observation,
    watch_until,recovery_until,first_capture,last_capture) SELECT slot_id,0,?,?,'early','{}',0,0,?,?
    FROM plan_account_slots WHERE plan_id=?`).run(base,base,base,base,early.id);
  f.now=base+3*minute;
  f.add(['003'],{startsAt:iso(base+5*minute),endsAt:iso(base+10*minute)});
  const overlap=e=>e.accounts.map(a=>a.versions.standard.gapCodes.includes('overlap'));
  f.now=base;
  assert.deepEqual(overlap(await f.read(p)),[false,true,false]);
  f.now+=minute;
  assert.deepEqual(overlap(await f.read(p)),[true,true,false]);
  f.now=base+4*minute;
  assert.deepEqual(overlap(await f.read(p)),[true,true,false]);
});

test('上一场已过预定结束，但同户延长采集实际进入本场；不匹配户和已在保存前结束的延播不干扰',async t=>{
  const f=scene(t),iso=at=>new Date(at).toISOString();
  const p=f.add(['001','002'],{startsAt:iso(base+3*86400000),endsAt:iso(base+3*86400000+minute)});
  const old=f.add(['001','002','010'],{capturePolicy:undefined,startsAt:iso(base-12*minute),endsAt:iso(base-minute)});
  f.amounts={'001':{standard:100,marketing:0},'002':{standard:50,marketing:0}};
  await f.tick(base);f.amounts['001'].standard+=25;await f.tick(base+minute);
  assert.equal((await f.read(p)).complete,true);
  const record=f.db.prepare(`INSERT INTO plan_ad_activity(slot_id,auth_generation,round_at,read_at,phase,observation,
    watch_until,recovery_until,first_capture,last_capture) SELECT slot_id,0,?,?,'extended','{}',0,0,?,?
    FROM plan_account_slots WHERE plan_id=? AND account_id=?
    ON CONFLICT(slot_id) DO UPDATE SET first_capture=excluded.first_capture,last_capture=excluded.last_capture`);
  for (const [id,last] of [['001',base],['002',base-1],['010',base+minute]]) record.run(last,last,base-minute,last,old.id,id);
  const e=await f.read(p);
  assert.equal(e.observedSpendFen,25);assert.equal(e.complete,false);
  assert.deepEqual(e.accounts.map(a=>a.versions.standard.gapCodes.includes('overlap')),[true,false]);
});

const insightLib=()=>import('../src/dashboard/plan-insights.mjs');
function insightBrowser(f,p,account,sid,k,{shift=0,rate=.4,omit=false,materialCost,projectSpend,paid}={}) {
  const at=base+k*minute,stamp=at+shift;
  const materials=[{id:'706',spendFen:materialCost??100*k,paid:k,impressions:100*k,clicks:10*k},
    {id:'707',spendFen:100*k,paid:k,impressions:200*k,clicks:10*k}];
  const proj={id:'0009',enabled:true,spendFen:projectSpend??1000*k,paid:paid??k*2,budget:'50.00',bid:'1.00',
    impressions:500*k,clicks:50*k,materialCount:2,materials:omit?[materials[1]]:materials,
    funnel:{'进房率':rate,'进入直播间人数':100*k,'直播间曝光人数':1000*k}};
  const group={status:'ok',statDate:day.format(at),capturedAt:at,platformAt:stamp,projectCount:1,
    spendFen:proj.spendFen,paid:proj.paid,projects:[proj]};
  return f.browser(p,account,sid,at,{source:'oceanengine-browser',browserCollectionStatus:'ok',recentReady:true,
    browserEditions:{standard:group,marketing:{...group,status:'empty',projectCount:0,projects:[],paid:null,spendFen:null}}});
}
function insightPolicy(f,p,policy) {
  f.db.prepare('INSERT INTO live_plan_ai(plan_id,generation,goal) VALUES(?,1,?)').run(p.id,'归因成本');
  f.db.prepare('INSERT INTO plan_policy_versions VALUES(?,1,?,?,?)').run(p.id,base,JSON.stringify(policy),'local-test');
}

test('整场同窗贡献和成本来自相同实测对象；两户同步恶化只列共同待查因素，警戒线和预算额度分列',async t=>{
  const f=scene(t),p=f.add(['551','663']), a=f.member(p,'551',base), b=f.member(p,'663',base);
  insightPolicy(f,p,{allowFrom:'confirmation',objective:'controlAttributedCost',targetCostFen:2200,spendAlertFen:10000,review:{windowSec:60,lagSec:0}});
  for(let k=0;k<3;k++){
    f.amounts={'551':{standard:k*200,marketing:0},'663':{standard:k*100,marketing:0}};
    await f.tick(base+k*minute);
    insightBrowser(f,p,'551',a,k,{projectSpend:[2000,2100,2400][k],paid:k,rate:[.6,.5,.3][k]});
    insightBrowser(f,p,'663',b,k,{projectSpend:[900,1000,1200][k],paid:k,rate:[.6,.4,.2][k]});
  }
  const {buildPlanInsights}=await insightLib(),v=buildPlanInsights(f.db,p,f.now);
  assert.equal(v.asOf,base+2*minute);assert.equal(v.remainingSec,148*60);
  assert.deepEqual([v.commonWindow.from,v.commonWindow.to],[base+minute,base+2*minute]);
  assert.deepEqual(v.accounts.map(x=>[x.accountId,x.window.spendFen,x.window.paid,x.window.costFen,x.contributionBps]),
    [['551',300,1,300,6000],['663',200,1,200,4000]]);
  assert.ok(v.diagnostics.some(d=>d.kind==='common' && /待查|核对/.test(d.reason) && d.reason.includes('进房率')));
  assert.equal(v.risk.remainingAlertFen,9400);assert.equal(v.budget.availableFen,null);
  assert.deepEqual(v.risk.rateWindow,{from:base+minute,to:base+2*minute,spendFen:300});
  assert.equal(v.risk.projectedExhaustionAt,base+2*minute+1_880_000);
  assert.equal(v.merchantOrders,null);
  assert.ok(v.refs.some(x=>x.startsWith('round:')));
  assert.throws(()=>buildPlanInsights(f.db,{...p,company:'orgalpha'},f.now));
});

test('浏览器时窗只有部分重叠时不估算区间消耗；单素材异常须同父同素材和可比对照，入选缺席不当零',async t=>{
  const f=scene(t),p=f.add(['551','663']), a=f.member(p,'551',base), b=f.member(p,'663',base);
  insightPolicy(f,p,{allowFrom:'confirmation',review:{lagSec:0,windowSec:60}});
  for(let k=0;k<3;k++){
    f.amounts={'551':{standard:k*200},'663':{standard:k*100}};
    await f.tick(base+k*minute);
    insightBrowser(f,p,'551',a,k,{materialCost:[0,100,450][k]});
    insightBrowser(f,p,'663',b,k,{shift:-15_000});
  }
  const {buildPlanInsights}=await insightLib(),before=buildPlanInsights(f.db,p,f.now);
  assert.equal(before.commonWindow,null);assert.equal(before.accounts[0].contributionBps,null);
  assert.ok(before.accounts[0].window?.from===base+minute);
  assert.ok(before.diagnostics.some(d=>d.kind==='material' && d.accountId==='551' && d.projectId==='0009' && d.materialId==='706' && d.refs.length>=3));
  assert.equal(before.diagnostics.some(d=>d.kind==='common'),false);
  f.db.prepare(`UPDATE samples SET data=json_set(data,'$.browserEditions.standard.projects[0].materials[#]',json(?))
    WHERE sid=? AND at=?`).run(JSON.stringify({id:'708',spendFen:300,paid:1}),a,f.now);
  assert.equal(buildPlanInsights(f.db,p,f.now).diagnostics.some(d=>d.kind==='material' && d.accountId==='551'),false,
    '新增素材没有同窗对照时不能声称该父项目仅一条素材异常');
  await f.tick(base+3*minute);insightBrowser(f,p,'551',a,3,{omit:true});insightBrowser(f,p,'663',b,3,{shift:-15_000});
  const after=buildPlanInsights(f.db,p,f.now);
  assert.equal(after.diagnostics.some(d=>d.kind==='material' && d.materialId==='706'),false);
  assert.equal(after.accounts[0].window.costFen,500);
});

test('两个同窗平台快照即可提示共同漏斗变化，底层区间去重人数始终未知，一级经营读数保留来源',async t=>{
  const f=scene(t),p=f.add(['551','663']),a=f.member(p,'551',base),b=f.member(p,'663',base);
  for (let k=0;k<2;k++) {
    await f.tick(base+k*minute);
    insightBrowser(f,p,'551',a,k,{rate:k?.3:.5});insightBrowser(f,p,'663',b,k,{rate:k?.35:.45});
  }
  const {buildPlanInsights}=await insightLib(),v=buildPlanInsights(f.db,p,f.now);
  const d=v.diagnostics.find(d=>d.kind==='common');
  assert.ok(d?.rates.includes('进房率'));
  const trace=v.accounts[0].funnel;
  assert.equal(trace.basis,'sameDayCumulative');assert.equal(trace.intervalPeople,null);
  assert.deepEqual(trace.projects[0].current,{'进房率':.3,'直播间曝光人数':1000,'进入直播间人数':100});
  assert.equal(trace.projects[0].previous['进房率'],.5);
  assert.equal(v.accounts[0].versions.standard.source,'oceanengine-api');
});

test('成本达标且同项目日预算确有余量才建议核对放量；已观测实耗触线收紧，归因订单不冒充商户',async t=>{
  const f=scene(t),p=f.add(['551']),sid=f.member(p,'551',base,['0009']);
  const policy={allowFrom:'confirmation',objective:'controlAttributedCost',targetCostFen:5000,review:{windowSec:60,lagSec:0},
    extraGrants:[{kind:'budget',direction:'increase',edition:'standard',accountId:'551',projectId:'0009',minFen:1000,maxFen:10000,
      maxDeltaFen:1000,maxTotalDeltaFen:5000,maxCount:2,cooldownSec:60,expiresAt:base+60*minute,automatic:false}],
    budgetAllocation:{totalFen:20000,accounts:[{accountId:'551',limitFen:11000}]}};
  insightPolicy(f,p,policy);
  const {initManagedActions}=await import('../src/dashboard/managed-action-store.mjs');initManagedActions(f.db);
  f.db.prepare("UPDATE shows SET config=json_set(config,'$.policyGeneration',1,'$.policyV1',json(?),'$.policyConfirmedAt',?) WHERE id=?")
    .run(JSON.stringify(policy),base,sid);
  for (let k=0;k<2;k++) {
    f.amounts['551']={standard:5000+k*1000,marketing:0};f.rows={'551':[{id:'0009',...totals(5000+k*1000)}]};
    await f.tick(base+k*minute);insightBrowser(f,p,'551',sid,k,{projectSpend:5000+1000*k,paid:k});
    f.db.prepare(`UPDATE samples SET data=json_set(data,'$.browserEditions.standard.projects[0].budget','50.00元') WHERE sid=? AND at=?`).run(sid,f.now);
  }
  const {buildPlanInsights}=await insightLib(),v=buildPlanInsights(f.db,p,f.now);
  assert.deepEqual([v.disposition,v.budget.authorizedFen,v.budget.availableFen,v.platformAttributedPaid,v.merchantOrders],['expand',20000,1000,1,null]);
  const locked={...policy,lockedProjects:[{accountId:'551',projectId:'0009'}]};
  f.db.prepare('INSERT INTO plan_policy_versions VALUES(?,2,?,?,?)').run(p.id,base,JSON.stringify(locked),'locked');
  f.db.prepare("UPDATE shows SET config=json_set(config,'$.policyGeneration',2,'$.policyV1',json(?)) WHERE id=?").run(JSON.stringify(locked),sid);
  const held=buildPlanInsights(f.db,p,f.now);assert.equal(held.budget.availableFen,0);assert.notEqual(held.disposition,'expand');
  const blocked={...policy,spendAlertFen:900};
  f.db.prepare('INSERT INTO plan_policy_versions VALUES(?,3,?,?,?)').run(p.id,f.now,JSON.stringify(blocked),'third');
  const b=buildPlanInsights(f.db,p,f.now);assert.equal(b.disposition,'limit');assert.equal(b.risk.remainingAlertFen,0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
});
