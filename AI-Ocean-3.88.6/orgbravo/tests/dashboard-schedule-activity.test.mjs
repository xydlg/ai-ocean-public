import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openDashboard} from '../src/dashboard/store.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {deletePlan,getPlan,savePlan,updatePlan} from '../src/dashboard/plans.mjs';

const minute=60_000,day=1440*minute,slot=Date.parse('2026-12-04T20:00:00+08:00');
const beijing=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const iso=t=>new Date(t).toISOString();
function fixture(t,start=slot) {
  const directory=mkdtempSync(join(tmpdir(),'schedule-ad-activity-'));
  const f={now:start,spend:600,enabled:true,calls:[],inventory:[],check:async()=>{}};
  const totals=()=>({spendFen:10_000,impressions:203,clicks:5,conversions:1});
  const client={
    readReportRange(id,date,_end,{edition}) {
      f.calls.push({id,edition,level:'daily'});
      if (f.failReports) throw new Error('临时报表故障');
      return {days:[{date}],totals:totals(),dataTopic:edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA'};
    },
    readReportDetails({advertiserId:id,edition,level,page}) {
      f.calls.push({id,edition,level,page});
      if (f.failReports) throw new Error('临时报表故障');
      const idField=level==='material'?'material_id':edition==='standard'?'cdp_project_id':'cdp_promotion_id';
      const rows=level==='ad' && edition==='standard'?[{id:'701',...totals(),spendFen:f.spend}]:[];
      const dataTopic=level==='material'?(edition==='standard'?'STD_MATERIAL_DATA':'MATERIAL_DATA'):
        edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA';
      const report={idField,sortField:idField,dataTopic,page,pageSize:20,total:rows.length,rows};
      if (level==='ad' && edition==='standard') f.editAd?.(report);
      return report;
    },
    async readAdSwitches({advertiserId:id,edition,ids},{signal}) {
      f.calls.push({id,edition,level:'switch'});
      await f.onSwitch?.(signal);
      return {source:'oceanengine-api',advertiserId:id,edition,idField:edition==='standard'?'cdp_project_id':'cdp_promotion_id',
        rows:ids.map(id=>({id,enabled:f.enabled}))};
    },
  };
  function open() {
    f.store=openDashboard(directory,{company:'orgbravo'});
    f.db=f.store.db;
    f.scheduler=planCapture(f.db,client,ids=>f.check(ids),()=>f.now,{async captureInventory({accountId,signal}) {
      f.inventory.push({accountId,at:f.now});signal.throwIfAborted();
      return {accountId,statDate:beijing.format(f.now),readAt:f.now,source:'oceanengine-browser',edition:'zhiqing',
        projectCount:2,targetTaskCount:3,projectComplete:true,targetTaskComplete:true,complete:true};
    }});
  }
  open();
  const close=async()=>{await f.scheduler.close();f.store.close();};
  t.after(async()=>{try {await close();} finally {rmSync(directory,{recursive:true,force:true});}});
  f.reopen=async()=>{await close();open();};
  f.add=(from,end,accountIds=['10001'],autoCollect=true)=>savePlan(f.db,{id:randomUUID(),anchor:'测试',douyinId:'本地',
    startsAt:iso(from),endsAt:iso(end),accountIds,autoCollect});
  f.view=plan=>f.scheduler.enrich([{...getPlan(f.db,plan.id),status:f.now<Date.parse(plan.startsAt)?'upcoming':
    f.now<Date.parse(plan.endsAt)?'live':'ended',wall:{samples:[],actions:[]}}])[0];
  f.cycle=async(now,spend=f.spend)=>{f.now=now;f.spend=spend;f.calls=[];await f.scheduler.tick();return f.calls;};
  return f;
}

test('唯一排期提前实测即接入完整双源，按户分钟去重，重启保留基线，延播持续到实测安静',async t=>{
  const first=slot-54*minute, f=fixture(t,first),p=f.add(slot,slot+2*minute);
  const scope={company:'orgbravo',planId:p.id,accountId:p.accountIds[0]};
  const read=()=>f.scheduler.latestApi(scope);
  let calls=await f.cycle(first);
  assert.deepEqual(calls.map(c=>c.level).sort(),['ad','ad','switch']);
  assert.equal(f.view(p).adActivity.status,'unknown');
  assert.equal(read(),null);
  await f.scheduler.tickBrowser();assert.equal(f.inventory.length,0);
  await f.reopen();
  calls=await f.cycle(first+minute,650);
  assert.deepEqual(calls.map(c=>c.level).sort(),['ad','ad','daily','daily','material','material','switch']);
  let view=f.view(p);
  assert.equal(view.status,'live');assert.equal(view.adActivity.evidence[0].deltaSpendFen,50);
  assert.equal(view.captureStartsAt,f.now);assert.equal(view.startsAt,p.startsAt);
  assert.equal(view.scheduledCapture.accounts[0].editionReports.standard.totals.spendFen,10_000);
  assert.equal(read().sampledAt,f.now);
  assert.equal(read().editionReports.standard.apiReports.ad.rows[0].spendFen,650);
  assert.equal(f.scheduler.latestApi({...scope,company:'orgalpha'}),null);
  assert.equal(f.scheduler.latestApi({...scope,accountId:'888'}),null);
  await f.scheduler.tick();assert.equal(f.calls.length,7);
  await f.scheduler.tickBrowser();
  assert.equal(f.view(p).scheduledCapture.accounts[0].browserInventory.unitCount,5);
  assert.equal(f.inventory.length,1);
  const edited=updatePlan(f.db,p.id,{...getPlan(f.db,p.id),accountIds:['10001','990']});
  assert.equal(edited.accountIds.length,2,'增删其他户不应使本户已有的提前开播采样失效');
  await f.cycle(slot,660);assert.equal(f.view(p).status,'live');
  await f.cycle(slot+minute,680);await f.reopen();
  for (let i=2;i<=9;i++) {
    await f.cycle(slot+i*minute,680+i*25);
    view=f.view(p);assert.equal(view.status,'live');assert.equal(view.adActivity.status,'active');
    assert.equal(view.adActivity.readAt,f.now);
    assert.ok(view.captureEndsAt>f.now);assert.ok(view.wall.samples.some(row=>row.at===f.now));
    assert.equal(read().sampledAt,f.now);
  }
  await f.scheduler.tickBrowser();assert.equal(f.inventory.at(-1).at,f.now);
  await f.cycle(slot+10*minute);
  view=f.view(p);assert.equal(view.status,'ended');assert.equal(view.adActivity.status,'inactive');assert.equal(read(),null);
  await f.cycle(slot+20*minute,2000);assert.deepEqual(f.calls,[]);
  assert.equal(f.db.prepare('SELECT count(*) n FROM operations').get().n,0);
});

test('远期、并列和显式停采排期不触发提前探测；小时时段能跨北京时间零点探测',async t=>{
  const f=fixture(t);
  f.add(slot+7*day,slot+7*day+90*minute,['80']);
  f.add(slot+31*day,slot+31*day+4*minute,['81']);
  f.add(slot+30*minute,slot+60*minute,['82'],false);
  f.add(slot+30*minute,slot+60*minute,['83']);
  f.add(slot+40*minute,slot+80*minute,['83']);
  f.add(slot+20*minute,slot+30*minute,['85'],false);
  f.add(slot+25*minute,slot+40*minute,['85']);
  const midnight=Date.parse('2026-12-05T00:20:00+08:00');
  const early=f.add(midnight,midnight+2*60*minute,['84']);
  await f.cycle(slot);assert.deepEqual(f.calls,[]);
  await f.scheduler.tickBrowser();assert.deepEqual(f.inventory,[]);
  await f.cycle(midnight-60*minute);assert.ok(f.calls.length);assert.ok(f.calls.every(c=>c.id==='84'));
  await f.cycle(midnight-59*minute,700);assert.equal(f.view(early).status,'live');
});

test('同户交接空档的持续消耗不冒认上场或下一场，计划内照常读取，另一户独立判定',async t=>{
  const f=fixture(t),a=f.add(slot,slot+2*minute),b=f.add(slot+7*minute,slot+11*minute);
  const peer=f.add(slot+8*minute,slot+11*minute,['10002']);
  await f.cycle(slot);
  await f.cycle(slot+minute,640);
  assert.equal(f.view(a).adActivity.status,'active');
  assert.equal(f.view(peer).adActivity.status,'active');
  for (let i=2;i<=4;i++) {
    await f.cycle(slot+i*minute,640+i*12);
    assert.equal(f.view(a).adActivity.status,'unknown');
    assert.equal(f.view(a).status,'ended');assert.equal(f.view(b).status,'upcoming');
    assert.equal(f.view(b).adActivity.evidence.length,0);
    assert.ok(!f.calls.some(c=>c.id==='10001' && c.level==='daily'));
  }
  await f.cycle(slot+5*minute); // First quiet gap read releases ownership of the previous ad.
  await f.cycle(slot+6*minute,800); // The next plan needs its own baseline.
  assert.equal(f.view(b).adActivity.status,'unknown');
  await f.cycle(slot+7*minute,900);
  assert.equal(f.view(b).adActivity.status,'active');
  assert.ok(f.view(b).adActivity.evidence.every(row=>row.fromAt>=slot+6*minute));
  assert.equal(f.view(a).status,'ended');
});

test('提前探测的广告页或原始行显式标注为另一户，不能借当前户开关和整户日报认领活动',async t=>{
  for (const alter of [report=>{report.advertiserId='999';},report=>{report.rows[0].accountId='999';}]) {
    const f=fixture(t),p=f.add(slot+60*minute,slot+90*minute);
    await f.cycle(slot);
    f.editAd=alter;
    await f.cycle(slot+minute,100_000);
    const view=f.view(p);
    assert.equal(view.status,'upcoming');assert.equal(view.adActivity.status,'unknown');
    assert.deepEqual(view.adActivity.evidence,[]);assert.ok(!f.calls.some(c=>c.level==='daily'));
  }
});

test('跨自然日先重建广告基线；同场延播跨日后只计新日实测差额',async t=>{
  const midnight=Date.parse('2026-12-05T00:00:00+08:00'), f=fixture(t,midnight-2*minute);
  const p=f.add(midnight-2*minute,midnight);
  await f.cycle(midnight-2*minute);
  await f.cycle(midnight-minute,700);
  await f.cycle(midnight,900);
  assert.equal(f.view(p).adActivity.status,'unknown');
  assert.equal(f.view(p).status,'ended');
  await f.cycle(midnight+minute,920);
  const view=f.view(p);assert.equal(view.status,'live');assert.equal(view.adActivity.evidence[0].deltaSpendFen,20);
  assert.equal(view.adActivity.evidence[0].fromAt,midnight);
});

test('在已实测活动后停机或遇限流，恢复先探广告重建基线；超过有界期限不会复活历史场',async t=>{
  const f=fixture(t),p=f.add(slot,slot+3*minute);
  await f.cycle(slot);await f.cycle(slot+minute,650);await f.cycle(slot+2*minute,700);
  assert.equal(f.view(p).adActivity.status,'active');
  await f.reopen(); // A short service outage missed the scheduled end and the normal freshness window.
  let calls=await f.cycle(slot+6*minute,4000);
  assert.ok(calls.some(c=>c.level==='ad'));assert.ok(!calls.some(c=>c.level==='daily'));
  assert.equal(f.view(p).status,'ended');assert.equal(f.view(p).adActivity.status,'unknown');
  await f.scheduler.tickBrowser();assert.deepEqual(f.inventory,[]);
  await f.cycle(slot+7*minute,4020);assert.equal(f.view(p).status,'live');
  assert.equal(f.view(p).adActivity.evidence[0].fromAt,slot+6*minute);
  f.onSwitch=()=>{throw Object.assign(new Error('公司限频'),{status:429,retryAfter:240});};
  calls=await f.cycle(slot+8*minute,4050);assert.ok(calls.some(c=>c.level==='switch'));
  await f.reopen();f.onSwitch=null;
  assert.deepEqual(await f.cycle(slot+11*minute,9000),[]);
  await f.cycle(slot+12*minute,10_000);assert.equal(f.view(p).status,'ended');
  await f.cycle(slot+13*minute,10_010);assert.equal(f.view(p).status,'live');
  await f.reopen();
  assert.deepEqual(await f.cycle(slot+74*minute,50_000),[]); // Last verified read + 1h minimum for a 3-minute slot.
  assert.equal(f.view(p).status,'ended');
});

test('可比分钟中途有另一场使用同户时重建基线，即使两次读取都落在同一排期',async t=>{
  const f=fixture(t),p=f.add(slot,slot+10*minute);
  await f.cycle(slot);
  f.add(slot+10_000,slot+50_000);
  await f.cycle(slot+minute,1200);
  assert.equal(f.view(p).adActivity.status,'unknown');
  await f.cycle(slot+2*minute,1260);
  assert.equal(f.view(p).adActivity.evidence[0].deltaSpendFen,60);
});

test('延播查户暂时失败后隔离旧广告证据，恢复两轮只在原期限内确认延播',async t=>{
  const f=fixture(t),p=f.add(slot,slot+2*minute);
  await f.cycle(slot);await f.cycle(slot+minute,630);await f.cycle(slot+2*minute,680);
  assert.equal(f.view(p).status,'live');
  f.check=()=>{throw Object.assign(new Error('模拟目录故障'),{status:503});};
  await f.cycle(slot+3*minute,730);
  assert.equal(f.view(p).scheduledCapture.accounts[0].authorizationStatus,'unverified');
  f.check=async()=>{};await f.reopen();
  await f.cycle(slot+5*minute,2000);
  assert.equal(f.view(p).status,'ended');assert.equal(f.view(p).adActivity.status,'unknown');
  await f.cycle(slot+6*minute,2020);
  assert.equal(f.view(p).adActivity.evidence[0].deltaSpendFen,20);assert.equal(f.view(p).status,'live');
});

test('托管读取只返回当前绑定的新鲜原始 API 快照，读取中或短时故障保留原读数，换主播后失效',async t=>{
  const f=fixture(t),p=f.add(slot,slot+9*minute),scope={company:'orgbravo',planId:p.id,accountId:'10001'};
  await f.cycle(slot);
  const previous=f.scheduler.latestApi(scope);
  assert.equal(previous.sampledAt,slot);assert.equal(previous.completedAt,slot);
  const started=Promise.withResolvers(),released=Promise.withResolvers();
  f.check=async()=>{started.resolve();await released.promise;};
  f.failReports=true;
  const reading=f.cycle(slot+minute);await started.promise;
  assert.deepEqual(f.scheduler.latestApi(scope),previous);
  released.resolve();await reading;
  assert.equal(f.view(p).scheduledCapture.accounts[0].status,'error');
  assert.deepEqual(f.scheduler.latestApi(scope),previous);
  await f.reopen();assert.deepEqual(f.scheduler.latestApi(scope),previous);
  f.now=slot+2*minute;assert.equal(f.scheduler.latestApi(scope),null);
  f.now=slot+minute;
  updatePlan(f.db,p.id,{...getPlan(f.db,p.id),anchor:'新主播'});
  assert.equal(f.scheduler.latestApi(scope),null);
});

test('提前探测中编辑、删除或撤权时丢弃失效归属，权限恢复须新建可比基线',async t=>{
  const f=fixture(t),p=f.add(slot+50*minute,slot+70*minute);
  await f.cycle(slot);
  const began=Promise.withResolvers(),release=Promise.withResolvers();
  f.onSwitch=async()=>{began.resolve();await release.promise;};
  const inFlight=f.cycle(slot+minute,700);await began.promise;
  const conflict=f.add(slot+55*minute,slot+80*minute);
  release.resolve();await inFlight;
  assert.equal(f.view(p).status,'upcoming');assert.equal(f.view(conflict).adActivity.evidence.length,0);
  deletePlan(f.db,conflict.id,{revision:conflict.revision});
  f.onSwitch=null;
  f.check=async()=>{throw Object.assign(new Error('暂时无法确认账户归属'),{status:503});};
  await f.cycle(slot+2*minute,750);
  assert.equal(f.view(p).scheduledCapture.accounts[0].authorizationStatus,'unverified');
  f.check=async()=>{};
  await f.cycle(slot+4*minute,850);
  assert.equal(f.view(p).adActivity.status,'unknown');
  await f.cycle(slot+5*minute,900);
  assert.equal(f.view(p).status,'live');
  f.check=async()=>{throw Object.assign(new Error('目录确认已撤销'),{status:403,code:'ACCOUNT_NOT_AUTHORIZED'});};
  await f.cycle(slot+6*minute);
  await f.reopen();f.check=async()=>{};
  assert.equal(f.view(p).scheduledCapture.accounts[0].authorizationStatus,'revoked');
  assert.equal(f.view(p).adActivity.evidence.length,0);
  await f.cycle(slot+7*minute,1500);assert.deepEqual(f.calls,[]);
  deletePlan(f.db,p.id,{revision:p.revision});
  await f.cycle(slot+8*minute,1700);assert.deepEqual(f.calls,[]);
});
