import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createCompanyReportClients} from '../src/dashboard/classified-report-clients.mjs';
import {trackDirectoryContinuity} from '../src/dashboard/directory-continuity.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {buildPlanEvidence} from '../src/dashboard/plan-evidence.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const company='orgbravo',accounts=['001','002'],[first,second]=accounts;
const base=Date.parse('2026-12-07T20:00:00+08:00'),minute=60_000,day='2026-12-07';
const editions=['standard','marketing'];
const topic={standard:'STD_BASIC_DATA',marketing:'BASIC_DATA'};
const adField={standard:'cdp_project_id',marketing:'cdp_promotion_id'};
const project={standard:'701',marketing:'801'};
const totals=spendFen=>({spendFen,impressions:10,clicks:1,conversions:0});

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'directory-capture-'));
  const f={now:base,listed:accounts,amounts:{[first]:100,[second]:1000},reportCalls:[]};
  const clock=()=>f.now,sid=new Map(accounts.map(accountId=>[accountId,randomUUID()]));
  const amount=(id,edition)=>totals(edition==='standard'?f.amounts[id]:0);
  const upstream={createCompanyReportClient(boundCompany) {return {
    async listReportAccounts({signal}) {
      signal.throwIfAborted();
      f.beforeDirectory?.();
      return {advertisers:boundCompany===company?f.listed.map(advertiserId=>({advertiserId})):[]};
    },
    async readReportRange(id,date,_end,{edition}) {
      f.reportCalls.push({id,edition,at:clock()});
      return {days:[{date}],dataTopic:topic[edition],totals:amount(id,edition)};
    },
    async readReportDetails({advertiserId,edition,level,page}) {
      const ad=level==='ad',idField=ad?adField[edition]:'material_id';
      const rows=ad?[{id:project[edition],...amount(advertiserId,edition)}]:[];
      return {page,pageSize:20,total:rows.length,rows,idField,sortField:idField,
        dataTopic:ad?topic[edition]:edition==='standard'?'STD_MATERIAL_DATA':'MATERIAL_DATA'};
    },
    async readAdSwitches({advertiserId,edition,ids}) {
      return {source:'oceanengine-api',advertiserId,edition,idField:adField[edition],rows:ids.map(id=>({id,enabled:true}))};
    },
  };}};
  let store,reports,unsubscribe;
  function open() {
    store=openDashboard(root,{company});f.db=store.db;
    reports=createCompanyReportClients(upstream,clock);
    unsubscribe=trackDirectoryContinuity(f.db,reports[company]);
    f.capture=planCapture(f.db,reports[company],async(ids,{signal})=>{
      if (!await reports[company].checkReadAccounts(ids,{signal})) throw Object.assign(Error('目录未列出本户'),{status:403});
      await f.afterCheck?.(ids[0]);
    },clock,{readAdAvailability:({accountId})=>({source:'oceanengine-browser',accountId,statDate:day,status:'enabled',
      edition:'standard',id:project.standard,readAt:clock()})});
  }
  async function close() {await f.capture.close();unsubscribe();reports.directory.close();store.close();}
  open();
  t.after(async()=>{await close();rmSync(root,{recursive:true,force:true});});
  f.reopen=async()=>{await close();open();};
  f.plan=savePlan(f.db,{id:randomUUID(),accountIds:accounts,anchor:'目录恢复夹具',douyinId:'offline',capturePolicy:'scheduled',
    startsAt:new Date(base).toISOString(),endsAt:new Date(base+20*minute).toISOString()},base-1000);
  for (const accountId of accounts) {
    const cfg={company,planId:f.plan.id,accountId,planAiMember:true,dualSource:true,projectIds:[]};
    f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','suggest',?)")
      .run(sid.get(accountId),JSON.stringify(cfg),base-1000,base);
  }
  f.directory=async visible=>{
    f.listed=visible?accounts:[first];
    assert.equal(await reports[company].checkReadAccounts([first]),true);
  };
  f.begin=(minutes,secondSpend)=>{f.now=base+minutes*minute;f.amounts[second]=secondSpend;};
  f.step=async(minutes,secondSpend)=>{
    f.begin(minutes,secondSpend);f.amounts[first]+=10;
    await f.capture.tick();
    const insert=f.db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'off')");
    for (const accountId of accounts) {
      const browserEditions=Object.fromEntries(editions.map(edition=>[edition,{status:'ok',statDate:day,capturedAt:clock(),platformAt:clock(),
        projectCount:1,projects:[{id:project[edition],...amount(accountId,edition),enabled:true,paid:1}]}]));
      const data=JSON.stringify({accountId,company,planId:f.plan.id,statDate:day,source:'oceanengine-browser',collectionStatus:'ok',browserEditions});
      insert.run(randomUUID(),sid.get(accountId),clock(),data,data);
    }
  };
  f.evidence=()=>buildPlanEvidence(f.db,f.plan,clock());
  f.member=()=>f.evidence().accounts.find(row=>row.accountId===second);
  f.latest=()=>f.capture.latestApi({company,planId:f.plan.id,accountId:second},clock(),{readOnly:true});
  f.receipt=()=>f.db.prepare(`SELECT r.sampled_at,r.evidence->>'$.standard.totals.spendFen' AS spend_fen
    FROM plan_api_rounds r JOIN plan_account_slots s USING(slot_id)
    WHERE s.plan_id=? AND s.account_id=?`).get(f.plan.id,second);
  f.checkpoint=()=>f.db.prepare(`SELECT baseline_at,baseline_fen,latest_at,latest_fen FROM plan_capture_day_metrics
    WHERE plan_id=? AND account_id=? AND edition='standard'`).get(f.plan.id,second);
  return f;
}

test('一次目录 503 后以新请求核实归属，继续使用排期原始基线',async t=>{
  const f=fixture(t);
  await f.step(0,1000);
  let failed=false;
  f.beforeDirectory=()=>{
    if (!failed) {
      failed=true;
      throw Object.assign(new Error('模拟目录服务暂不可用'),{status:503});
    }
  };
  await f.step(1,1300);
  assert.equal(failed,true);
  const jobs=f.capture.enrich([f.plan],f.now)[0].scheduledCapture.accounts;
  assert.deepEqual(jobs.map(row=>row.status),['ok','ok']);
  assert.equal(f.checkpoint().baseline_at,base);
  assert.equal(f.member().observedSpendFen,300);
});

for (const [label,error,readsPerJob,otherCooldown] of [
  ['目录持续超时',{status:504},2],['鉴权失败',{status:503,fatalAuth:true},1],['目录限流',{status:429,retryAfter:60},1],
  ['另一户已进入公司限流窗口',{status:503},1,true],
]) test(label+'时限制复核次数并隐藏旧日报',async t=>{
  const f=fixture(t);
  await f.step(0,1000);
  const reports=f.reportCalls.length;
  let calls=0;
  f.beforeDirectory=()=>{
    calls++;
    if (otherCooldown) f.db.prepare("INSERT OR REPLACE INTO plan_capture_limits(scope,next_at) VALUES('*',?)").run(f.now+minute);
    throw Object.assign(new Error(label),error);
  };
  f.begin(1,1300);await f.capture.tick();
  const jobs=f.capture.enrich([f.plan],f.now)[0].scheduledCapture.accounts;
  const attempted=jobs.filter(row=>row.attemptedAt===f.now);
  assert.equal(attempted.length,otherCooldown?1:jobs.length);
  assert.equal(calls,readsPerJob*attempted.length);
  assert.equal(f.reportCalls.length,reports);
  for (const row of attempted) {
    assert.equal(row.authorizationStatus,'unverified');
    assert.equal(row.readAt,null);
    assert.deepEqual(row.latestDaily,{});
  }
});

test('目录观察发现缺户并恢复，实采两轮重建分户基线且保留整场历史缺口',async t=>{
  const f=fixture(t);
  await f.step(0,1000);await f.step(1,5600);
  assert.equal(f.member().observedSpendFen,4600);
  assert.equal(f.evidence().complete,true);
  assert.equal(f.latest()?.sampledAt,base+minute);

  f.now+=1000;await f.directory(false);
  assert.equal(f.member().observedSpendFen,null);
  assert.equal(f.latest(),null);
  f.now+=1000;await f.directory(true);
  assert.equal(f.latest(),null);
  await f.step(2,8000);
  assert.equal(f.member().observedSpendFen,null);
  assert.equal(f.checkpoint().baseline_at,base+2*minute);
  assert.equal(f.checkpoint().baseline_fen,8000);
  await f.reopen();
  await f.step(3,8025);
  const evidence=f.evidence(),member=f.member();
  assert.equal(member.observedSpendFen,25);
  assert.equal(member.from,base+2*minute);assert.equal(member.fresh,true);
  assert.equal(evidence.accounts.find(row=>row.accountId===first).observedSpendFen,30);
  assert.equal(evidence.complete,false);
  assert.ok(member.versions.standard.gapCodes.includes('interrupted'));
  const calls=f.reportCalls.length,receipt=f.receipt(),checkpoint=f.checkpoint();
  await f.capture.tick();
  assert.equal(f.reportCalls.length,calls);assert.deepEqual(f.receipt(),receipt);assert.deepEqual(f.checkpoint(),checkpoint);
});

test('冻结轮最后归属核对时缺户再重列，即使时钟回拨也丢弃原在途报表',async t=>{
  const f=fixture(t);await f.step(0,1000);await f.step(1,1200);
  const original=f.receipt(),prior=f.checkpoint(),entered=Promise.withResolvers(),release=Promise.withResolvers();
  let checks=0;
  f.afterCheck=async accountId=>{if (accountId===second && ++checks===2) {entered.resolve();await release.promise;}};
  f.begin(2,9500);
  const processing=f.capture.tick();
  try {
    assert.equal(await Promise.race([entered.promise.then(()=>true),processing.then(()=>false)]),true);
    f.now-=1000;
    await f.directory(false);await f.directory(true);
    f.now+=1000;
  } finally {release.resolve();await processing;f.afterCheck=null;}
  assert.deepEqual(f.receipt(),original);
  assert.deepEqual(f.checkpoint(),prior);
  assert.equal(f.latest(),null);
  await f.step(3,12500);await f.step(4,12531);
  assert.equal(f.member().observedSpendFen,31);assert.equal(f.member().from,base+3*minute);
  assert.equal(f.evidence().complete,false);
});

test('到点时既有缺户标记仍允许归属复核，恢复后只取晚于恢复时刻的报表',async t=>{
  const f=fixture(t);await f.step(0,1000);await f.step(1,1200);
  f.now+=1000;await f.directory(false);
  f.listed=accounts;
  await f.step(2,2000);
  assert.ok(!f.reportCalls.some(call=>call.id===second && call.at===base+2*minute));
  assert.equal(f.latest(),null);
  await f.step(3,2100);await f.step(4,2125);
  assert.equal(f.member().observedSpendFen,25);assert.equal(f.member().from,base+3*minute);
});

test('已保存报表后时钟回拨并发生目录断档，时钟恢复也不能再读取旧报表',async t=>{
  const f=fixture(t);await f.step(0,1000);await f.step(1,1200);
  assert.equal(f.latest()?.sampledAt,base+minute);
  f.now-=1000;
  await f.directory(false);await f.directory(true);
  f.now+=1000;
  assert.equal(f.latest(),null);
  assert.equal(f.receipt().spend_fen,1200);
  await f.step(2,2500);await f.step(3,2525);
  assert.equal(f.member().observedSpendFen,25);assert.equal(f.member().from,base+2*minute);
});
