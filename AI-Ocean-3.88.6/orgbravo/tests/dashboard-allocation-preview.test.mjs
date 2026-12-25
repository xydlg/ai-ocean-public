import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {buildAllocationPreview} from '../src/dashboard/allocation-preview.mjs';
import {createCompanyReportClients} from '../src/dashboard/classified-report-clients.mjs';
import {storedDirectoryScope,trackDirectoryContinuity} from '../src/dashboard/directory-continuity.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {deletePlan,savePlan} from '../src/dashboard/plans.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const company='orgbravo',accounts=['00011','00012','00013'],[A,B,C]=accounts;
const base=Date.parse('2026-12-07T17:00:00+08:00'),minute=60_000,day='2026-12-07',at=base+2*minute;
const project='90001',toB={fromAccountId:A,toAccountId:B,amountFen:3500};
const defaultMetrics={[A]:{spend:3900,paid:3},[B]:{spend:1800,paid:2},[C]:{spend:1000,paid:1}};
const grants=(accountId,maxFen)=>['increase','decrease'].map(direction=>({kind:'budget',edition:'standard',
  accountId,projectId:project,direction,minFen:100,maxFen,maxCount:2,cooldownSec:0,maxDeltaFen:5000,
  maxTotalDeltaFen:10000,automatic:false,expiresAt:at+minute}));

async function fixture(t,{planPatch={},policyPatch={},metrics=defaultMetrics,shift=0,firstReportRound=0,beforePlan}={}) {
  const directory=mkdtempSync(join(tmpdir(),'allocation-preview-'));
  const {db,close}=openDashboard(join(directory,'companies',company),{company});
  let capture,released=false;
  async function release() {
    if (released) return;
    released=true;
    await capture?.close();close();
  }
  t.after(async()=>{await release();rmSync(directory,{recursive:true,force:true});});
  await beforePlan?.(db);
  const plan=savePlan(db,{id:randomUUID(),accountIds:accounts,anchor:'离线主播',douyinId:'offline',capturePolicy:'enabledAds',
    startsAt:new Date(base).toISOString(),endsAt:new Date(base+20*minute).toISOString(),...planPatch},base);
  const policy={sharePlanSummary:true,allowFrom:'confirmation',review:{windowSec:60,lagSec:60},
    objective:'controlAttributedCost',targetCostFen:1000,extraGrants:[...grants(A,21000),...grants(B,16000),...grants(C,12000)],
    budgetAllocation:{totalFen:150000,accounts:[{accountId:A,limitFen:35000},{accountId:B,limitFen:20000},{accountId:C,limitFen:14000}]},
    ...policyPatch};
  db.prepare('INSERT INTO live_plan_ai VALUES(?,1,?)').run(plan.id,'本场归因成本');
  db.prepare('INSERT INTO plan_policy_versions VALUES(?,1,?,?,?)').run(plan.id,base,JSON.stringify(policy),'test-policy');
  const byAccount=new Map();
  for (const accountId of accounts) {
    const sid=randomUUID();byAccount.set(accountId,{sid});
    const config={accountId,company,planId:plan.id,planAiMember:true,dualSource:true,projectIds:[],
      policyV1:policy,policyGeneration:1,policyConfirmedAt:base};
    db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','suggest',?)")
      .run(sid,JSON.stringify(config),base,base);
  }
  let now=base,round=0,reads=0;
  const totals=edition=>({spendFen:edition==='standard'?50000+round*6000:3000+round*800,
    impressions:2000,clicks:20,conversions:10});
  const reports={
    readReportRange(a,from,_to,{edition}) {
      assert.ok(accounts.includes(a));reads++;
      return {days:[{date:from}],totals:totals(edition),dataTopic:edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA'};
    },
    readReportDetails({advertiserId,edition,level,page}) {
      assert.ok(accounts.includes(advertiserId));reads++;
      const ad=level==='ad',standard=edition==='standard';
      const idField=ad?(standard?'cdp_project_id':'cdp_promotion_id'):'material_id';
      const rows=ad?[{id:project,...totals(edition)}]:[];
      return {page,pageSize:20,total:rows.length,rows,sortField:idField,idField,dataTopic:(standard?'STD_':'')+(ad?'BASIC_DATA':'MATERIAL_DATA')};
    },
  };
  capture=planCapture(db,reports,ids=>{assert.ok(ids.every(id=>accounts.includes(id)));},()=>now,{
    readAdAvailability:({accountId})=>({source:'oceanengine-browser',accountId,statDate:day,status:'enabled',edition:'standard',id:project,readAt:now}),
  });
  async function recordRound(index) {
    round=index;
    now=base+round*minute;
    if (round>=firstReportRound) await capture.tick();
    for (const [accountId,member] of byAccount) {
      const {spend,paid}=metrics[accountId],platformAt=now+(accountId===B?shift:0);
      const standard={status:'ok',statDate:day,platformAt,capturedAt:now,projectCount:1,projects:[
        {id:project,enabled:true,spendFen:10000+spend*round,paid:2+paid*round,materials:[],budget:'130.00元'}]};
      const id=randomUUID();member.lastRound=id;
      const sample={id,accountId,company,planId:plan.id,sessionId:member.sid,source:'oceanengine-browser',
        metricsEdition:'standard',statDate:day,collectionStatus:'ok',platformAt,refundAmountFen:43218901,
        browserEditions:{standard,marketing:{...standard,status:'empty',projectCount:0,projects:[]}}};
      const json=JSON.stringify(sample);
      db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'off')").run(id,member.sid,now,json,json);
    }
  }
  for (let index=0;index<3;index++) await recordRound(index);

  function hold(accountId,{limitFen,capFen,deltaFen=500,direction='increase',status='uncertain'}) {
    const {sid,lastRound}=byAccount.get(accountId),prop=randomUUID();
    db.prepare(`INSERT INTO managed_action_proposals(id,plan_id,sid,account_id,project_id,kind,direction,round_id,rev,at,expires_at,
      expected_revision,digest,action,evidence) VALUES(?,?,?,?,?,'budget',?,?,1,?,?,'fixture','fixture','{}','{}')`)
      .run(prop,plan.id,sid,accountId,project,direction,lastRound,at,at+minute);
    db.prepare(`INSERT INTO managed_actions(id,plan_id,sid,account_id,project_id,kind,direction,child_id,proposal_id,request_key,
      request_digest,source,at,updated_at,status,book,hold,delta_fen) VALUES(?,?,?,?,?,'budget',?,'',?,?,'fixture','confirmed',?,?,?,'{}',?,?)`)
      .run(randomUUID(),plan.id,sid,accountId,project,direction,prop,randomUUID(),at,at,status,
        JSON.stringify({accountId,limitFen,caps:{[project]:capFen}}),deltaFen);
  }
  return {directory,db,plan,release,hold,byAccount,recordRound,
    read:(intent,when=at,scope)=>buildAllocationPreview(db,plan,intent,when,scope),reads:()=>reads};
}

test('只按显式额度试算，候选使用成熟同窗归因成本，重复读保持固定分配和原始数据',async t=>{
  const f=await fixture(t),reads=f.reads(),changes=f.db.prepare('SELECT total_changes() AS n').get().n;
  f.db.exec('PRAGMA query_only=ON');
  const ready=f.read();
  assert.equal(ready.status,'ready');
  assert.deepEqual(ready.commonWindow,{from:base,to:base+minute,source:'oceanengine-browser',edition:'standard',scope:'selected-projects',lagSec:60});
  assert.equal(ready.expiresAt,at+minute);
  assert.equal(ready.accounts[0].occupiedProjectFen,21000,'同一项目的上下调授权只占一次上限');
  assert.equal(ready.accounts[0].observedSpendFen,13600,'实耗按整户本场已观测增量读取');
  assert.deepEqual(ready.budget,{authorizedFen:150000,configuredFen:69000,unallocatedFen:81000,reservedDeltaFen:0});
  const list=f.read({fromAccountId:A,amountFen:3500});
  assert.equal(list.status,'choose');assert.deepEqual(list.candidates,[B,C]);assert.equal(list.scenario,null);
  const result=f.read(toB);
  assert.equal(result.status,'simulated');assert.equal(result.simulation,true);
  assert.deepEqual(result.scenario,{...toB,accounts:[{accountId:A,beforeFen:35000,afterFen:31500},{accountId:B,beforeFen:20000,afterFen:23500}]});
  assert.deepEqual(result.accounts,ready.accounts);assert.deepEqual(f.read(toB),result);
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n,changes);
  assert.equal(f.reads(),reads);
  assert.doesNotMatch(JSON.stringify(result),/refund|43218901|离线主播/u);
});

test('转出保留原未决户级额度，接收方的在途上调继续预占；没有拆用整场未分配额度',async t=>{
  const f=await fixture(t);
  f.hold(A,{limitFen:32000,capFen:30000,direction:'decrease'});
  f.hold(B,{limitFen:20000,capFen:16000,deltaFen:900});
  const fail=f.read(toB);
  assert.equal(fail.status,'blocked');assert.equal(fail.blockers[0].code,'donorFloor');
  assert.deepEqual(fail.accounts.map(a=>[a.occupiedProjectFen,a.heldAllocationFen,a.pendingIncreaseFen,a.transferableFen]),
    [[30000,32000,0,3000],[16000,20000,900,0],[12000,0,0,2000]]);
  assert.equal(fail.budget.unallocatedFen,81000);assert.equal(fail.budget.reservedDeltaFen,900);
  const pending=f.read({...toB,amountFen:3000});
  assert.equal(pending.blockers[0].code,'receiverPending');assert.deepEqual(pending.candidates,[C]);
  const exact=f.read({...toB,toAccountId:C,amountFen:3000});
  assert.equal(exact.status,'simulated');assert.equal(exact.scenario.accounts[0].afterFen,32000);
  f.db.prepare("UPDATE managed_actions SET status='verified' WHERE account_id=?").run(A);
  assert.equal(f.read({...toB,toAccountId:C}).scenario.accounts[0].afterFen,31500);
});

test('已确认的回传延迟、共同平台时间及归因次数是独立条件，成本排序按分子分母精确比较',async t=>{
  const unknown=await fixture(t,{policyPatch:{review:{windowSec:60,lagSec:null}}});
  assert.equal(unknown.read(toB).blockers[0].code,'maturity');
  const shifted=await fixture(t,{shift:-1000});
  assert.equal(shifted.read(toB).blockers[0].code,'evidence');
  const exact=await fixture(t,{metrics:{[A]:{spend:10,paid:3},[B]:{spend:10,paid:4},[C]:{spend:1,paid:0}},
    policyPatch:{targetCostFen:3}});
  const result=exact.read(toB);
  assert.deepEqual(result.accounts.map(a=>a.window.costFen),[3,3,null]);
  assert.equal(result.status,'simulated');assert.deepEqual(result.candidates,[B]);
  assert.equal(exact.read({...toB,toAccountId:C}).blockers[0].code,'receiverCost');
  assert.equal(exact.read({...toB,fromAccountId:C,amountFen:1000}).blockers[0].code,'donorCost');
  const above=await fixture(t,{policyPatch:{targetCostFen:850}});
  assert.equal(above.read(toB).blockers[0].code,'receiverTarget');
  const alert=await fixture(t,{policyPatch:{spendAlertFen:40000}});
  assert.equal(alert.read(toB).blockers[0].code,'spendAlert');
});

test('拒绝场外账户、同一户、非整数分、额外字段或错公司，关闭与撤权只返回通用阻断',async t=>{
  const f=await fixture(t);
  let checks=0;
  const knownConflict=()=>{checks++;return true;};
  for (const bad of [{...toB,fromAccountId:'555'}, {...toB,toAccountId:A}, {...toB,toAccountId:null},
    {...toB,amountFen:'3500'}, {...toB,amountFen:0}, {...toB,amountFen:1.2}, {...toB,amountFen:Number.MAX_SAFE_INTEGER+1},
    {...toB,scenarioOwned:true},null]) assert.throws(()=>buildAllocationPreview(f.db,f.plan,bad,at,knownConflict),{status:400});
  assert.throws(()=>buildAllocationPreview(f.db,{...f.plan,company:'orgalpha'},toB,at,knownConflict),{status:404});
  assert.equal(checks,0);

  const blocked=(v,code)=>{
    assert.equal(v.status,'blocked');assert.equal(v.blockers[0].code,code);
    assert.deepEqual(v.accounts,[]);assert.deepEqual(v.candidates,[]);
    for (const key of ['budget','scenario','commonWindow']) assert.equal(v[key],null);
  };
  const sid=f.byAccount.get(B).sid;
  f.db.prepare("UPDATE shows SET config=json_set(config,'$.policyV1.sharePlanSummary',json('false')) WHERE id=?").run(sid);
  blocked(f.read(toB),'sharing');
  f.db.prepare("UPDATE shows SET mode='observe',config=json_set(config,'$.policyV1.sharePlanSummary',json('true')) WHERE id=?").run(sid);
  blocked(f.read(toB),'sharing');
  f.db.prepare("UPDATE shows SET mode='suggest' WHERE id=?").run(sid);
  blocked(f.read(toB,at+minute),'sharing');
  blocked(f.read(toB,Date.parse(f.plan.endsAt)),'inactive');
  f.db.prepare('INSERT INTO plan_capture_revocations(account_id,generation,revoked_at) VALUES(?,1,?)').run(B,at);
  blocked(f.read(toB),'sharing');
});

async function previewThroughHttp(f,check,directoryHints={}) {
  f.db.exec('UPDATE settings SET shared_connection=1');
  await f.release();
  const calls=[];
  const operation=name=>()=>{calls.push(name);throw Error('试算只读取已保存的证据');};
  const reports={listReportAccounts:operation('目录'),accountAccess:operation('单户归属'),checkSharedAccounts:operation('共享目录'),
    readReportRange:operation('日报'),readReportDetails:operation('广告')};
  const currentReports={...reports,...directoryHints};
  const ai={publicState:()=>({connected:false,sharing:false,pending:false}),analyze:operation('模型'),close(){}};
  const app=await serve({directory:f.directory,port:0,worker:false,includeHistory:false,ai,
    platform:{capture:operation('平台读取'),setEnabled:operation('平台写入'),executeManagedAction:operation('预算写入')},
    ledger:{authorizeManaged:operation('账本许可')},reportClients:{[company]:currentReports,orgalpha:reports}});
  let observer;
  try {
    observer=new DatabaseSync(join(f.directory,'companies',company,'dashboard.sqlite3'),{readOnly:true});
    const api=app.url+'/company/'+company+'/api',path=api+'/live-plans/'+f.plan.id+'/insights/allocation-preview';
    const state=await fetch(api+'/state?tokenOnly=1');
    assert.equal(state.status,200);
    const {csrf}=await state.json(),before=observer.prepare('PRAGMA data_version').get().data_version;
    await check(async intent=>{
      const res=await fetch(path,intent===undefined?undefined:{method:'POST',
        headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(intent)});
      const result=await res.json();
      assert.equal(res.status,200,JSON.stringify(result));
      return result;
    });
    assert.equal(observer.prepare('PRAGMA data_version').get().data_version,before);
    assert.deepEqual(calls,[]);
  } finally {observer?.close();await app.close();}
}

test('当前公司 HTTP 入口可得到实际试算结果，不触发目录、平台、模型或账本',async t=>{
  const f=await fixture(t);
  t.mock.method(Date,'now',()=>at);
  const expectedRead=f.read(),expectedResult=f.read(toB);
  await previewThroughHttp(f,async read=>{
    assert.deepEqual(await read(),expectedRead);
    const result=await read(toB);
    assert.deepEqual(result,expectedResult);
    assert.equal(result.status,'simulated');
  });
});

test('任一本场户发生已知公司归属冲突时 GET 和 POST 隐藏分户数据，冲突解除后恢复试算',async t=>{
  const f=await fixture(t);
  t.mock.method(Date,'now',()=>at);
  const intents=[undefined,{fromAccountId:A,amountFen:3500},toB],expected=intents.map(intent=>f.read(intent));
  let conflict=null,checks=0;
  await previewThroughHttp(f,async read=>{
    const assertAvailable=async()=>{
      for (const [i,intent] of intents.entries()) assert.deepEqual(await read(intent),expected[i]);
    };
    await assertAvailable();
    conflict=C;
    for (const intent of intents) {
      const result=await read(intent);
      assert.equal(result.status,'blocked');
      assert.deepEqual(result.blockers.map(x=>x.code),['sharing']);
      assert.deepEqual(result.accounts,[]);
      assert.deepEqual(result.candidates,[]);
      for (const key of ['budget','scenario','commonWindow','targetCostFen','expiresAt']) assert.equal(result[key],null);
      assert.doesNotMatch(JSON.stringify({...result,planId:undefined}),new RegExp(accounts.join('|'),'u'));
    }
    conflict=null;
    await assertAvailable();
  },{hasKnownAccountConflict:ids=>{
    checks++;
    assert.deepEqual(ids,accounts,'指名试算仍核对本场完整的分享集合');
    return ids.includes(conflict);
  }});
  assert.equal(checks,3*intents.length);
});

test('本公司最新目录缺户或恢复时间晚于本场分户证据时，试算继续隐藏分户数据',async t=>{
  const f=await fixture(t);
  t.mock.method(Date,'now',()=>at);
  let directoryAt=base,own=[...accounts],other=[C];
  const lookups=[];
  const clients=createCompanyReportClients({createCompanyReportClient(company){
    return {async listReportAccounts(){
      lookups.push(company);
      return {advertisers:(company==='orgbravo'?own:other).map(advertiserId=>({advertiserId,name:null}))};
    }};
  }},()=>directoryAt);
  t.after(()=>clients.directory.close());
  const client=clients.orgbravo;
  const intents=[undefined,{fromAccountId:A,amountFen:3500},toB];
  await previewThroughHttp(f,async read=>{
    const blocked=async()=>{
      const before=lookups.length;
      for (const intent of intents) {
        const result=await read(intent);
        assert.equal(result.status,'blocked');
        assert.deepEqual(result.blockers.map(x=>x.code),['sharing']);
        assert.deepEqual(result.accounts,[]);
        assert.deepEqual(result.candidates,[]);
        for (const key of ['budget','scenario','commonWindow','targetCostFen','expiresAt']) assert.equal(result[key],null);
      }
      assert.equal(lookups.length,before);
    };
    assert.equal((await read(toB)).status,'simulated','进程尚无目录信息时沿用有效本场采集授权');
    assert.equal(await client.checkReadAccounts(accounts),true);
    assert.equal(await clients.orgalpha.checkReadAccounts([C]),true);
    await blocked();
    other=[];directoryAt+=1;
    assert.equal(await clients.orgalpha.checkReadAccounts([C]),false);
    assert.equal((await read(toB)).status,'simulated','只有对侧退出时本公司的授权连续');
    other=[C];directoryAt+=1;
    assert.equal(await clients.orgalpha.checkReadAccounts([C]),true);
    own=[A,B];directoryAt=base+minute+1;
    assert.equal(await client.checkReadAccounts(accounts),false);
    assert.equal(client.hasKnownAccountConflict(accounts),false);
    await blocked();
    other=[];directoryAt+=1;
    assert.equal(await clients.orgalpha.checkReadAccounts([C]),false);
    own=[...accounts];directoryAt+=1;
    assert.equal(await client.checkReadAccounts(accounts),true);
    assert.equal(client.hasKnownAccountConflict(accounts),false);
    await blocked();
  },{hasKnownAccountConflict:client.hasKnownAccountConflict,knownSharedAccountScope:client.knownSharedAccountScope});
});

test('重新列入本公司目录后，试算只使用恢复后的消耗基线和成熟共同窗口',async t=>{
  const scope=()=>({blocked:false,restoredAt:new Map([[C,base+1]])});
  const before=await fixture(t);
  await before.recordRound(3);
  const next=at+minute;
  assert.equal(before.read(toB,next).commonWindow.from,base+minute);
  assert.deepEqual(before.read(toB,next,scope).accounts,[],'共同窗口已刷新，实耗仍使用恢复前的基线');

  const after=await fixture(t,{firstReportRound:1});
  assert.equal(after.read(toB).commonWindow.from,base);
  assert.deepEqual(after.read(toB,at,scope).accounts,[],'日报基线已刷新，共同归因窗口仍跨恢复时间');
  await after.recordRound(3);
  const recovered=after.read(toB,next,scope);
  assert.equal(recovered.status,'simulated');
  assert.equal(recovered.commonWindow.from,base+minute);
  assert.equal(recovered.accounts.find(account=>account.accountId===C).observedSpendFen,13600);
});

test('同户重叠绑定另一场时不得拿本场共同窗口试算，解除重叠后原场恢复',async t=>{
  const f=await fixture(t),ready=f.read(toB);
  assert.equal(ready.status,'simulated');
  const overlapping=savePlan(f.db,{...f.plan,id:randomUUID(),anchor:'另一个主播',accountIds:[C]},base+minute);
  const blocked=f.read(toB);
  assert.equal(blocked.blockers[0].code,'evidence');
  assert.equal(blocked.commonWindow,null);
  assert.equal(blocked.scenario,null);
  assert.equal(blocked.accounts.find(account=>account.accountId===C).observedSpendFen,null);
  deletePlan(f.db,overlapping.id,{revision:overlapping.revision});
  assert.deepEqual(f.read(toB),ready);
});

test('试算冷启动沿用本场持久的缺户和恢复记录，下一场可使用自己的新证据',async t=>{
  t.mock.method(Date,'now',()=>at);
  async function observe(db,changes) {
    let observedAt,ids,reads=0;
    const clients=createCompanyReportClients({createCompanyReportClient(target){
      return {async listReportAccounts(){
        assert.equal(target,company);
        reads++;
        return {advertisers:ids.map(advertiserId=>({advertiserId,name:null}))};
      }};
    }},()=>observedAt);
    const client=clients[company],stop=trackDirectoryContinuity(db,client);
    try {
      for (const [time,list] of changes) {
        observedAt=time;ids=list;
        assert.equal(await client.checkReadAccounts([A]),true);
      }
      assert.equal(reads,changes.length);
    } finally {stop();clients.directory.close();}
  }

  for (const restored of [false,true]) {
    const f=await fixture(t);
    assert.equal(f.read(toB).status,'simulated');
    const after=base+minute+2;
    await observe(f.db,[[base+minute+1,[A,B]],...(restored?[[after,accounts]]:[])]);
    // The fixture already accepted a sample at "at" before the directory clock moved back.
    assert.deepEqual(storedDirectoryScope(f.db,f.plan.id),restored?{blocked:false,restoredAt:new Map([[C,at]])}:
      {blocked:true,restoredAt:null});
    await previewThroughHttp(f,async read=>{
      for (const intent of [undefined,{fromAccountId:A,amountFen:3500},toB]) {
        const result=await read(intent);
        assert.deepEqual(result.blockers.map(x=>x.code),['sharing']);
        assert.deepEqual(result.accounts,[]);
        assert.deepEqual(result.candidates,[]);
        for (const key of ['budget','scenario','commonWindow','targetCostFen','expiresAt']) assert.equal(result[key],null);
      }
    });
  }

  const next=await fixture(t,{beforePlan:async db=>{
    const before=base-minute*3;
    const previous=savePlan(db,{id:randomUUID(),accountIds:[C],anchor:'上一场主播',douyinId:'prior',capturePolicy:'enabledAds',
      startsAt:new Date(before).toISOString(),endsAt:new Date(base).toISOString()},before);
    db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','suggest',?)")
      .run(randomUUID(),JSON.stringify({accountId:C,company,planId:previous.id,planAiMember:true}),before,before);
    await observe(db,[[base-2,[A,B]],[base-1,accounts]]);
    assert.deepEqual(storedDirectoryScope(db,previous.id),{blocked:false,restoredAt:new Map([[C,base-1]])});
  }});
  await previewThroughHttp(next,async read=>{
    assert.equal((await read()).status,'ready');
    assert.equal((await read(toB)).status,'simulated');
  });
});

test('缺少明确的归因成本目标时 GET、候选查询和指名试算都阻断，历史商户目标仍保留限制',async t=>{
  t.mock.method(Date,'now',()=>at);
  const missing=await fixture(t,{policyPatch:{targetCostFen:undefined}});
  const blocked=(result,code)=>{
    assert.equal(result.status,'blocked');
    assert.equal(result.blockers[0].code,code);
    assert.equal(result.targetCostFen,null);
    assert.deepEqual(result.candidates,[]);
    assert.equal(result.scenario,null);
    assert.equal(result.accounts[1].window.paid,2,'只读归因付费继续可查');
  };
  await previewThroughHttp(missing,async read=>{
    for (const intent of [undefined,{fromAccountId:A,amountFen:3500},toB]) blocked(await read(intent),'costGoalMissing');
  });
  for (const policyPatch of [{objective:'controlAttributedCost',targetCostFen:0},
    {objective:'controlFirstOrderCost',targetCostFen:undefined},
    {objective:'netPayment',targetCostFen:undefined,targetNetPaymentFen:3000}]) {
    const f=await fixture(t,{policyPatch}),code=policyPatch.targetCostFen===0?'costGoalMissing':'costBasis';
    blocked(f.read(),code);
    blocked(f.read(toB),code);
  }
});

test('零消耗窗口有迟到归因付费时，GET 和 POST 保留原始读数并排除供受资格',async t=>{
  t.mock.method(Date,'now',()=>at);
  const f=await fixture(t,{metrics:{...defaultMetrics,[B]:{spend:0,paid:5},[C]:{spend:1300,paid:1}}});
  await previewThroughHttp(f,async read=>{
    for (const [intent,code] of [[undefined,'noPair'],[{fromAccountId:A,amountFen:3500},'noReceiver'],
      [toB,'receiverCost'],[{...toB,fromAccountId:B,toAccountId:A,amountFen:1000},'donorCost']]) {
      const result=await read(intent);
      assert.equal(result.status,'blocked');
      assert.equal(result.blockers[0].code,code);
      assert.deepEqual(result.candidates,[]);
      assert.equal(result.scenario,null);
      const {spendFen,paid,costFen}=result.accounts[1].window;
      assert.deepEqual({spendFen,paid,costFen},{spendFen:0,paid:5,costFen:null});
    }
  });
});

test('保存即采集的两种排期从 captureFrom 生效，排期开始策略仍需等到 startsAt',async t=>{
  const startsAt=at+30_000;
  for (const capturePolicy of ['enabledAds','scheduled']) {
    const planPatch={capturePolicy,startsAt:new Date(startsAt).toISOString()};
    const confirmed=await fixture(t,{planPatch});
    assert.equal(confirmed.read(toB,base-1).blockers[0].code,'inactive');
    assert.equal(confirmed.read().status,'ready');
    assert.equal(confirmed.read(toB).status,'simulated');
    const scheduled=await fixture(t,{planPatch,policyPatch:{allowFrom:'scheduledStart'}});
    assert.equal(scheduled.read().blockers[0].code,'beforeStart');
    assert.equal(scheduled.read(toB).blockers[0].code,'beforeStart');
    assert.equal(scheduled.read(toB,startsAt).status,'simulated');
  }
});
