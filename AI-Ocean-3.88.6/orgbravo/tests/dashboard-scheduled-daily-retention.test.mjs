import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {closeSync,mkdtempSync,openSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {enrichLivePlans} from '../src/dashboard/live-metrics.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {planDaily} from '../src/dashboard/plan-daily.mjs';
import {getPlan,savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {attachLivePlanRows,liveRateTrend,liveTodayReport,liveTodaySpend,renderLiveWall} from '../src/dashboard/web/live-wall.mjs';

const minute=60_000;
const topics={marketing:'BASIC_DATA',standard:'STD_BASIC_DATA'};
const metrics=(spendFen,impressions,clicks,conversions)=>({spendFen,impressions,clicks,conversions});
const zero=metrics(0,0,0,0), unknown=metrics(null,null,null,null);
const failed=()=>{throw new Error('模拟报表服务暂不可用');};
const visibleText=html=>html.replace(/<[^>]*>/gu,' ').replace(/\s+/gu,' ');
const localTime=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});

function daily(date,edition,totals) {
  return {dataTopic:topics[edition],days:totals?[{date,...totals}]:[],totals:totals ?? zero};
}
function emptyPage({level,edition}) {
  const idField=level==='material'?'material_id':edition==='marketing'?'cdp_promotion_id':'cdp_project_id';
  return {rows:[],total:0,page:1,pageSize:20,dataTopic:level==='ad'?topics[edition]:'MATERIAL_DATA',idField,sortField:idField};
}
function revoked() {
  throw Object.assign(new Error('目录已确认此户不在授权内'),{status:403,code:'ACCOUNT_NOT_AUTHORIZED'});
}

function fixture(t,now=Date.parse('2026-12-04T02:00:00Z'),seed) {
  const directory=mkdtempSync(join(tmpdir(),'scheduled-daily-retention-'));
  const f={now,check:()=>{},daily:(_id,date,edition)=>daily(date,edition,zero),detail:emptyPage};
  t.mock.method(Date,'now',()=>f.now);
  seed?.(directory);
  const client={
    readReportRange:(id,date,_end,{edition})=>f.daily(id,date,edition),
    readReportDetails:query=>f.detail(query),
  };
  function open() {
    f.store=openDashboard(directory,{company:'orgbravo'});
    f.capture=planCapture(f.store.db,client,ids=>f.check(ids),()=>f.now);
  }
  open();
  f.reopen=async()=>{await f.capture.close();f.store.close();open();};
  f.add=(accountIds=['101'],end=f.now+6*60*minute)=>savePlan(f.store.db,{id:randomUUID(),anchor:'测试主播',douyinId:'host',
    accountIds,startsAt:new Date(f.now-5*minute).toISOString(),endsAt:new Date(end).toISOString()});
  f.view=(plan,dailyFeed)=>{
    const measured=enrichLivePlans(f.store.db,[getPlan(f.store.db,plan.id)],f.now,{detail:true});
    return attachLivePlanRows(f.capture.enrich(dailyFeed?dailyFeed.enrich(measured):measured,f.now)[0]);
  };
  f.next=async plan=>{
    const {nextAt}=f.view(plan).scheduledCapture.accounts[0];
    assert.ok(Number.isSafeInteger(nextAt) && nextAt>f.now,'排期应有下一次读取预约');
    f.now=nextAt;
    await f.capture.tick();
    return f.view(plan);
  };
  t.after(async()=>{await f.capture.close();f.store.close();rmSync(directory,{recursive:true,force:true});});
  return f;
}

test('仅靠默认排期，两版分别保留真实返回时刻，一版日报失败仍显示 33 元、400 展示、40 点击',async t=>{
  const f=fixture(t),plan=f.add();
  const marketing=metrics(1000,100,10,2),standard=metrics(2000,200,20,3),updated=metrics(2300,300,30,4);
  const readAt={};
  f.daily=async(_id,date,edition)=>{
    if (edition==='marketing') await setImmediate();
    f.now+=1000;
    readAt[edition]=f.now;
    return daily(date,edition,edition==='marketing'?marketing:standard);
  };
  let checks=0;
  f.check=()=>{if (++checks===2) f.now+=900;};
  await f.capture.tick();
  const [first]=f.view(plan).scheduledCapture.accounts;
  assert.ok(readAt.marketing!==readAt.standard && Math.max(...Object.values(readAt))<f.now);
  for (const edition of Object.keys(topics)) {
    assert.equal(first.latestDaily?.[edition]?.readAt,readAt[edition],edition);
    assert.equal(first.latestDaily[edition].statDate,'2026-12-04');
  }

  f.daily=(_id,date,edition)=>edition==='marketing'?failed():daily(date,edition,updated);
  const detail=await f.next(plan),[job]=detail.scheduledCapture.accounts;
  assert.equal(detail.daily,undefined);assert.equal(detail.apiReading,undefined);
  assert.equal(job.status,'partial');assert.ok(job.editionReports.marketing.errors.daily);
  assert.equal(job.editionReports.marketing.totals,null);
  assert.equal(job.latestDaily.marketing.readAt,readAt.marketing);
  assert.equal(job.latestDaily.standard.readAt,f.now);
  assert.ok(job.attemptedAt>job.latestDaily.marketing.readAt);
  assert.equal(job.editionMetrics.marketing.spendRateFenPerMinute,null);
  const report={marketing,standard:updated,total:metrics(3300,400,40,6)};
  const {accounts,...compact}=detail;
  for (const view of [detail,compact]) {
    assert.deepEqual(liveTodayReport(view),report);
    assert.deepEqual(liveTodaySpend(view),{total:3300,marketing:1000,standard:2300});
  }
  const html=renderLiveWall(detail);
  for (const [label,value] of [['今日账户消耗','¥33.00'],['展示','400'],['点击','40']]) {
    assert.ok(html.includes('<dt>'+label+'</dt><dd>'+value+'</dd>'),label);
  }
  const visible=visibleText(html);
  assert.match(visible,/本轮[^。]{0,20}(?:失败|部分读取)/u);
  assert.match(visible,/标准版.{0,60}日报|日报.{0,60}标准版/u);
  assert.ok(visible.includes(localTime.format(readAt.marketing)),'显示沿用的标准版日报读取时间');
});

test('手动账户日报更新为 15 元后，排期失败的说明使用当前数值对应的时间',async t=>{
  const f=fixture(t),plan=f.add(),oldAt=f.now;
  f.daily=(_id,date,edition)=>daily(date,edition,edition==='marketing'?metrics(1100,110,11,1):zero);
  await f.capture.tick();
  f.now+=23_000;
  const manualAt=f.now,manual=planDaily(f.store.db,async()=>metrics(1500,150,15,2),()=>f.now);
  try {
    manual.toggle(plan.id,true);await manual.tick();
    f.daily=(_id,date,edition)=>edition==='marketing'?failed():daily(date,edition,zero);
    await f.next(plan);
    const view=f.view(plan,manual),[job]=view.scheduledCapture.accounts;
    assert.equal(job.latestDaily.marketing.readAt,oldAt);
    assert.equal(view.daily.readAt,manualAt);
    assert.deepEqual(liveTodayReport(view).total,metrics(1500,150,15,2));
    const visible=visibleText(renderLiveWall(view));
    assert.match(visible,/¥15\.00/u);assert.match(visible,/本轮[^。]{0,20}(?:失败|部分读取)/u);
    assert.ok(!visible.includes(localTime.format(oldAt)),'不要把旧排期日报的时间标给手动更新的 15 元');
    if (visible.includes('沿用')) assert.ok(visible.includes(localTime.format(manualAt)));
  } finally {await manual.close();}
});

test('多户同轮各缺一版日报时，以各自最近一次完整读数合计',async t=>{
  const f=fixture(t),plan=f.add(['101','202']),firstAt=f.now;
  const first={'101':{marketing:4,standard:5},'202':{marketing:6,standard:7}};
  const second={'101':{marketing:null,standard:8},'202':{marketing:9,standard:null}};
  const values=n=>metrics(n*100,n*10,n,0);
  let amounts=first;
  f.daily=(id,date,edition)=>{
    const n=amounts[id][edition];
    return n===null?failed():daily(date,edition,values(n));
  };
  await f.capture.tick();
  amounts=second;
  const view=await f.next(plan);
  assert.deepEqual(liveTodayReport(view),{marketing:values(13),standard:values(15),total:values(28)});
  for (const job of view.scheduledCapture.accounts) for (const edition of Object.keys(topics)) {
    const n=second[job.accountId][edition],saved=job.latestDaily[edition];
    assert.equal(saved.readAt,n===null?firstAt:f.now);
    assert.deepEqual(saved.totals,values(n ?? first[job.accountId][edition]));
  }
});

test('连续整轮失败和重启保留各版最后一次日报，恢复后的第二次有效采样才有速率',async t=>{
  const f=fixture(t),plan=f.add();
  let amount=100;
  f.daily=(_id,date,edition)=>daily(date,edition,metrics(amount,12,3,0));
  await f.capture.tick();
  amount=200;
  const good=await f.next(plan),saved=good.scheduledCapture.accounts[0].latestDaily;
  assert.equal(good.aggregationRows.total.spendRateFenPerMinute,200);
  const healthy=f.daily;
  f.daily=failed;f.detail=failed;
  for (let round=0;round<2;round++) {
    const view=await f.next(plan),[job]=view.scheduledCapture.accounts;
    assert.equal(job.status,'error');assert.equal(view.aggregationRows.total.spendRateFenPerMinute,null);
    assert.deepEqual(job.latestDaily,saved);
    assert.deepEqual(liveTodayReport(view).total,metrics(400,24,6,0));
    await f.reopen();
    assert.deepEqual(liveTodayReport(f.view(plan)).total,metrics(400,24,6,0));
  }
  f.daily=healthy;f.detail=emptyPage;amount=240;
  const recovered=await f.next(plan);
  assert.equal(recovered.aggregationRows.total.spendRateFenPerMinute,null);
  assert.deepEqual(liveTodayReport(recovered).total,metrics(480,24,6,0));
  amount=250;
  const adjacent=await f.next(plan);
  assert.equal(adjacent.aggregationRows.total.spendRateFenPerMinute,20);
});

test('空表与四项实测零分开，明确空表替代同版旧记录后，普通失败和重启仍显示未知',async t=>{
  const f=fixture(t),plan=f.add();
  let value=null;
  f.daily=(_id,date,edition)=>daily(date,edition,edition==='standard'?zero:value);
  const emptyMarketing={marketing:unknown,standard:zero,total:unknown};
  await f.capture.tick();
  assert.deepEqual(liveTodayReport(f.view(plan)),emptyMarketing);
  value=metrics(1100,70,8,1);
  assert.deepEqual(liveTodayReport(await f.next(plan)),{marketing:value,standard:zero,total:value});
  value=null;
  assert.deepEqual(liveTodayReport(await f.next(plan)),emptyMarketing);
  f.daily=failed;f.detail=failed;
  assert.deepEqual(liveTodayReport(await f.next(plan)),emptyMarketing);
  await f.reopen();
  assert.deepEqual(liveTodayReport(f.view(plan)),emptyMarketing);
});

test('北京时间零点后旧日报退出合计，跨日失败后的新日读数从新基线开始',async t=>{
  const before=Date.parse('2026-12-04T15:59:00Z'),f=fixture(t,before),plan=f.add();
  const values=metrics(1500,100,10,2);
  f.daily=(_id,date,edition)=>daily(date,edition,values);
  await f.capture.tick();
  const yesterday=f.view(plan);
  assert.deepEqual(liveTodayReport(yesterday).total,metrics(3000,200,20,4));
  f.now=before+minute;
  assert.deepEqual(liveTodayReport(yesterday).total,unknown);
  f.daily=failed;f.detail=failed;await f.capture.tick();
  await f.reopen();
  assert.deepEqual(liveTodayReport(f.view(plan)).total,unknown);
  f.detail=emptyPage;
  f.daily=(_id,date,edition)=>daily(date,edition,zero);
  const fresh=await f.next(plan);
  assert.deepEqual(liveTodayReport(fresh).total,zero);
  assert.equal(fresh.aggregationRows.total.spendRateFenPerMinute,null);
  for (const edition of Object.keys(topics)) assert.equal(fresh.scheduledCapture.accounts[0].latestDaily[edition].statDate,'2026-12-05');
});

test('旧版排期升级后的普通错误只沿用原时刻的完整日报，残缺版本不能触发合计',async t=>{
  const f=fixture(t),plan=f.add(),at=f.now-minute,complete=metrics(1300,35,4,1);
  const summary={status:'ok',accountId:'101',readAt:at,statDate:'2026-12-04',editionReports:{
    standard:{status:'ok',dailyDataTopic:topics.standard,totals:complete,errors:{},apiReports:{}},
    marketing:{status:'ok',dailyDataTopic:topics.marketing,totals:{spendFen:9876,impressions:9},errors:{},apiReports:{}},
  }};
  f.store.db.prepare("UPDATE plan_capture_jobs SET status='ok',attempted_at=?,summary=?,evidence=? WHERE plan_id=?")
    .run(at,JSON.stringify(summary),JSON.stringify(summary.editionReports),plan.id);
  await f.reopen();
  f.daily=failed;f.detail=failed;await f.capture.tick();
  const view=f.view(plan),[job]=view.scheduledCapture.accounts;
  assert.equal(job.status,'error');assert.equal(job.latestDaily?.standard?.readAt,at);
  assert.deepEqual(liveTodayReport(view),{standard:complete,marketing:unknown,total:unknown});
});

test('目录确认撤权后隔离当前和已结束排期，原始归档可审计，重新授权的新排期只使用新读数',async t=>{
  const f=fixture(t),ended=f.add(['101'],f.now+2*minute),active=f.add(['101']),other=f.add(['202']);
  f.daily=(id,date,edition)=>daily(date,edition,metrics(Number(id),20,4,0));
  await f.capture.tick();
  await f.next(active);
  const db=f.store.db;
  // A pre-upgrade job can also have a copy of its original summary and raw detail evidence.
  db.prepare(`INSERT INTO plan_capture_upgrade_baselines(plan_id,account_id,summary,evidence)
    SELECT plan_id,account_id,summary,evidence FROM plan_capture_jobs WHERE account_id=?
    ON CONFLICT DO NOTHING`).run('101');
  const archive=(database,plan)=>database.prepare('SELECT summary,evidence FROM plan_capture_upgrade_baselines WHERE plan_id=?').get(plan.id);
  const raw=(database,plan)=>database.prepare('SELECT evidence FROM plan_capture_jobs WHERE plan_id=?').get(plan.id).evidence;
  const endedRaw=raw(db,ended),audit=new Map([ended,active].map(plan=>[plan.id,archive(db,plan)]));
  assert.ok(endedRaw && [...audit.values()].every(row=>row.summary && row.evidence));
  assert.ok(db.prepare("SELECT latest_fen FROM plan_capture_day_metrics WHERE account_id='101'").get());
  f.check=([id])=>{if (id==='101') revoked();};
  await f.next(active);
  await f.reopen();
  for (const plan of [active,ended]) {
    const view=f.view(plan),[job]=view.scheduledCapture.accounts;
    assert.equal(job.status,'forbidden');assert.equal(job.nextAt,null);
    assert.deepEqual(Object.keys(job.latestDaily ?? {}),[]);
    assert.deepEqual(liveTodayReport(view).total,unknown);
    assert.deepEqual(Object.keys(job.editionReports),[]);
    assert.equal(job.editionMetrics.standard.spendRateFenPerMinute,null);
    assert.deepEqual(archive(f.store.db,plan),audit.get(plan.id));
  }
  assert.equal(raw(f.store.db,ended),endedRaw);
  assert.deepEqual(liveTodayReport(f.view(other)).total,metrics(404,40,8,0));

  f.check=()=>{};
  const fresh=f.add(['101']);
  f.daily=failed;f.detail=failed;f.now+=minute;await f.capture.tick();
  assert.deepEqual(liveTodayReport(f.view(fresh)).total,unknown);
  f.daily=(_id,date,edition)=>daily(date,edition,metrics(19,8,1,0));f.detail=emptyPage;
  const recovered=await f.next(fresh);
  assert.deepEqual(liveTodayReport(recovered).total,metrics(38,16,2,0));
  assert.equal(recovered.aggregationRows.total.spendRateFenPerMinute,null);
  assert.deepEqual(liveTodayReport(f.view(ended)).total,unknown);
});

for (const [reason,stage,flags] of [
  ['共享凭据返回 401','daily',{status:401}],['报表返回未分类的 403','daily',{status:403}],
  ['服务端凭据失效','daily',{status:503,fatalAuth:true}],['目录暂不可用','check',{status:503}],
]) test(reason+'，暂时隐藏日报，重启后可重新核实并显示新读数',async t=>{
  const f=fixture(t),plan=f.add();
  const old=metrics(2077,93,10,4);
  f.daily=(_id,date,edition)=>daily(date,edition,old);
  await f.capture.tick();
  const previous=f.view(plan).scheduledCapture.accounts[0];
  f[stage]=()=>{throw Object.assign(new Error(reason),flags);};
  await f.next(plan);
  await f.reopen();
  const view=f.view(plan),[job]=view.scheduledCapture.accounts;
  assert.ok(Number.isSafeInteger(job.nextAt),'临时鉴权错误仍可重试');
  const note=visibleText(renderLiveWall(view,{now:f.now}));
  assert.match(note,/报表授权待复核 · 下次复核/u);
  assert.ok(note.includes(localTime.format(job.nextAt)));
  assert.deepEqual(Object.keys(job.latestDaily ?? {}),[]);
  assert.deepEqual(liveTodayReport(view).total,unknown);
  assert.deepEqual(liveTodayReport({...view,apiReading:previous}).marketing,unknown);
  f.check=()=>{};f.daily=(_id,date,edition)=>daily(date,edition,metrics(2110,101,13,7));
  const recovered=await f.next(plan);
  assert.equal(recovered.scheduledCapture.accounts[0].status,'ok');
  assert.deepEqual(liveTodayReport(recovered).total,metrics(4220,202,26,14));
});

test('关闭时已发出的请求返回明确的账户撤权，重启后继续隔离上一轮日报',async t=>{
  const f=fixture(t),plan=f.add();
  f.daily=(_id,date,edition)=>daily(date,edition,metrics(1101,70,8,0));
  await f.capture.tick();
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  f.daily=async(_id,date,edition)=>{
    if (edition==='marketing') {entered.resolve();await release.promise;revoked();}
    return daily(date,edition,zero);
  };
  f.now+=minute;
  const reading=f.capture.tick();await entered.promise;
  const closing=f.capture.close();release.resolve();
  await Promise.all([reading,closing]);await f.reopen();
  const view=f.view(plan),[job]=view.scheduledCapture.accounts;
  assert.equal(job.status,'forbidden');assert.equal(job.nextAt,null);
  assert.doesNotMatch(visibleText(renderLiveWall(view,{now:f.now})),/下次复核/u);
  assert.deepEqual(liveTodayReport(view).total,unknown);
});

test('大屏在权限待核期间关闭，恢复后也只画重新核实后的可比窗口',async t=>{
  const f=fixture(t),plan=f.add();
  await f.capture.tick();
  const good=await f.next(plan);
  assert.equal(liveRateTrend(good).length,1);
  f.check=failed;
  await f.next(plan);
  f.check=()=>{};
  assert.deepEqual(liveRateTrend(await f.next(plan)),[]);
  const next=await f.next(plan);
  assert.deepEqual(liveRateTrend(next),[{at:f.now,spendRateFenPerMinute:0}]);
});

test('缺少拒绝原因的历史 forbidden 保留审计原文，重新核实归属前不回填旧数',async t=>{
  const now=Date.parse('2026-12-04T02:00:00Z'),readAt=now-2*minute;
  const active={id:randomUUID(),anchor:'旧直播',douyinId:'host',accountIds:['101'],
    startsAt:new Date(readAt-minute).toISOString(),endsAt:new Date(now+60*minute).toISOString()};
  const archived={...active,id:randomUUID(),endsAt:new Date(now-minute).toISOString()};
  const totals=metrics(1187,43,6,1),groups=Object.fromEntries(Object.entries(topics).map(([edition,topic])=>[
    edition,{status:'ok',totals,dailyDataTopic:topic,apiReports:{},errors:{}},
  ]));
  const summary=JSON.stringify({accountId:'101',statDate:'2026-12-04',status:'ok',readAt,editionReports:groups});
  const evidence=JSON.stringify({...groups,rawAudit:'归档时的原始数据'});
  const f=fixture(t,now,directory=>{
    // Start from the actual legacy job columns, before authorization evidence was classified.
    const path=join(directory,'dashboard.sqlite3');closeSync(openSync(path,'wx',0o600));
    const db=new DatabaseSync(path);
    try {
      db.exec(`CREATE TABLE delivery_plans(sequence INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE,config TEXT NOT NULL);
        CREATE TABLE plan_capture_jobs(plan_id TEXT NOT NULL REFERENCES delivery_plans(id),account_id TEXT NOT NULL,
          next_at INTEGER,ends_at INTEGER NOT NULL,attempted_at INTEGER,failures INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending',summary TEXT,evidence TEXT,PRIMARY KEY(plan_id,account_id)) STRICT;
        CREATE TABLE plan_capture_upgrade_baselines(plan_id TEXT NOT NULL,account_id TEXT NOT NULL,summary TEXT NOT NULL,evidence TEXT,
          FOREIGN KEY(plan_id,account_id) REFERENCES plan_capture_jobs(plan_id,account_id),PRIMARY KEY(plan_id,account_id)) STRICT`);
      for (const plan of [active,archived]) {
        db.prepare('INSERT INTO delivery_plans(id,config) VALUES(?,?)').run(plan.id,JSON.stringify(plan));
        const denied=plan===active;
        db.prepare(`INSERT INTO plan_capture_jobs(plan_id,account_id,ends_at,attempted_at,status,summary,evidence)
          VALUES(?,'101',?,?,?,?,?)`).run(plan.id,Date.parse(plan.endsAt),denied?now-minute:readAt,
          denied?'forbidden':'ok',denied?null:summary,denied?null:evidence);
        db.prepare("INSERT INTO plan_capture_upgrade_baselines VALUES(?,'101',?,?)").run(plan.id,summary,evidence);
      }
    } finally {db.close();}
  });
  const view=f.view(active),[pending]=view.scheduledCapture.accounts;
  assert.deepEqual(liveTodayReport(view).total,unknown);
  assert.ok(Number.isSafeInteger(pending.nextAt),'旧拒绝原因待重新核实');
  f.now=Math.max(f.now,pending.nextAt);
  f.daily=(_id,date,edition)=>daily(date,edition,metrics(23,15,4,0));
  await f.capture.tick();await f.reopen();
  assert.deepEqual(liveTodayReport(f.view(active)).total,metrics(46,30,8,0));
  assert.equal(f.store.db.prepare('SELECT evidence FROM plan_capture_jobs WHERE plan_id=?').get(archived.id).evidence,evidence);
  for (const plan of [active,archived]) {
    const row=f.store.db.prepare('SELECT summary,evidence FROM plan_capture_upgrade_baselines WHERE plan_id=?').get(plan.id);
    assert.deepEqual({...row},{summary,evidence});
  }
});
