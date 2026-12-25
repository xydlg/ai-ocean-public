import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDashboard,show} from '../src/dashboard/store.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {ManagedFusion,managedPrompt} from '../src/dashboard/managed-fusion.mjs';
import {conversation} from '../src/dashboard/conversation.mjs';
import {buildPlanInsights,planInsightPermission} from '../src/dashboard/plan-insights.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {createCompanyReportClients} from '../src/dashboard/classified-report-clients.mjs';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {trackDirectoryContinuity} from '../src/dashboard/directory-continuity.mjs';

const at=Date.parse('2026-12-07T17:05:00+08:00'),day='2026-12-07',minute=60_000;
const ids=['00111222333','99000888000'],foreignProject='77888777666';
function fixture(t,{share=true,config={}}={}) {
  const dir=mkdtempSync(join(tmpdir(),'plan-insights-'));
  let store=openDashboard(dir,{company:'orgbravo'});
  const {db}=store;
  const reopen=()=>{store.close();store=openDashboard(dir,{company:'orgbravo'});};
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const plan=savePlan(db,{id:randomUUID(),accountIds:ids,anchor:'仅本机主播',douyinId:'仅本机抖音号',
    capturePolicy:'enabledAds',startsAt:new Date(at-minute).toISOString(),endsAt:new Date(at+60*minute).toISOString()},at-2*minute);
  const policy={sharePlanSummary:share,allowFrom:'confirmation',review:{windowSec:60,lagSec:0},...config};
  db.prepare('INSERT INTO live_plan_ai(plan_id,generation,goal) VALUES(?,1,?)').run(plan.id,'归因成本');
  db.prepare('INSERT INTO plan_policy_versions VALUES(?,1,?,?,?)').run(plan.id,at-2*minute,JSON.stringify(policy),'digest-1');
  const get=sid=>show(store.db.prepare('SELECT * FROM shows WHERE id=?').get(sid));
  const members=ids.map((id,i)=>{
    const sid=randomUUID(),cfg={accountId:id,company:'orgbravo',planId:plan.id,planAiMember:true,dualSource:true,projectIds:[],
      goal:'归因成本',policyV1:policy,policyGeneration:1,policyConfirmedAt:at-2*minute};
    db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','suggest',?)")
      .run(sid,JSON.stringify(cfg),at-2*minute,at);
    const group={status:'ok',statDate:day,platformAt:at,capturedAt:at,projectCount:1,projects:[
      {id:i?foreignProject:'007',materials:[],funnel:{'进房率':.5},spendFen:i?95178:123,paid:2}]};
    const current={id:randomUUID(),at,statDate:day,accountId:id,company:'orgbravo',source:'oceanengine-browser',planId:plan.id,
      collectionStatus:'ok',browserCollectionStatus:'ok',metricsEdition:'standard',reportEdition:'both',projects:[],
      browserEditions:{standard:group,marketing:group}};
    db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'pending')")
      .run(current.id,sid,at,JSON.stringify(current),JSON.stringify(current));
    return {s:get(sid),current};
  });
  const fusion=new ManagedFusion(db,{clock:()=>at});
  for (const {s} of members) fusion.grant(s);
  const frame={source:'oceanengine-api',collectionStatus:'ok',planId:plan.id,statDate:day,reportEdition:'both',sampledAt:at,completedAt:at,
    accountId:ids[0],company:'orgbravo',editionReports:Object.fromEntries(['standard','marketing'].map(edition=>
      [edition,{edition,status:'ok',totals:{spendFen:50,impressions:10,clicks:2,conversions:1},apiReports:{}}]))};
  const client={accountAccess:async()=> 'authorized'};
  return {get db(){return store.db;},reopen,plan,policy,get,members,fusion,frame,client,signal:new AbortController().signal};
}

function continuityFixture(t,{analyze}={}) {
  const oppositeAccount='009988776655';
  const advertisers={orgbravo:ids,orgalpha:[oppositeAccount]};
  let engine,reports,unsubscribe,now=at;
  const close=async()=>{unsubscribe?.();reports?.directory.close();await engine?.stopWorker();};
  t.after(close);
  const f=fixture(t),switchCalls=[];
  for (const [edition,group] of Object.entries(f.frame.editionReports)) {
    const standard=edition==='standard';
    group.dailyDataTopic=standard?'STD_BASIC_DATA':'BASIC_DATA';
    group.apiReports={ad:{dataTopic:group.dailyDataTopic,idField:standard?'cdp_project_id':'cdp_promotion_id',rows:[]},
      material:{dataTopic:standard?'STD_MATERIAL_DATA':'MATERIAL_DATA',rows:[]}};
  }
  f.db.prepare("UPDATE samples SET model='offline'").run();
  const start=()=>{
    reports=createCompanyReportClients({createCompanyReportClient(company) {return {async listReportAccounts({signal}) {
      signal.throwIfAborted();
      return {advertisers:advertisers[company].map(advertiserId=>({advertiserId}))};
    }};}},()=>now);
    engine=new Dashboard({db:f.db,clock:()=>now,reportClient:reports.orgbravo,
      accountCaptureAllowed:()=>true,accountReadAllowed:()=>true,readSettings:()=>({model:'offline',reasoningEffort:''}),
      latestApi:scope=>scope.accountId===ids[0] && scope.planId===f.plan.id?f.frame:null,ai:{analyze},ledger:{},
      platform:{async setEnabled(request) {
        assert.equal(request.reconcileOnly,true);
        switchCalls.push(request.key);
        return {status:'verified',observed:false};
      }}});
    unsubscribe=trackDirectoryContinuity(f.db,reports.orgbravo);
  };
  start();
  return {f,switchCalls,get engine(){return engine;},get client(){return reports.orgbravo;},
    async observe(otherPresent) {
      advertisers.orgbravo=otherPresent?ids:ids.slice(0,1);
      assert.equal(await reports.orgbravo.checkReadAccounts([ids[0]],{signal:engine.shutdown.signal}),true);
    },
    async observeOpposite(conflicting) {
      advertisers.orgalpha=conflicting?[oppositeAccount,ids[1]]:[oppositeAccount];
      assert.equal(await reports.orgalpha.checkReadAccounts([oppositeAccount],{signal:engine.shutdown.signal}),true);
    },
    advance(value) {now=value;},
    async restart() {await close();f.reopen();start();}};
}

test('整场归因成本可作限制，预算候选仍需本项目达标且冻结共享旧摘要不能放量',async t=>{
  const grant={kind:'budget',direction:'increase',edition:'standard',accountId:ids[0],projectId:'007',automatic:false,
    minFen:1000,maxFen:10000,maxDeltaFen:1000,maxTotalDeltaFen:5000,maxCount:2,cooldownSec:60,expiresAt:at+minute};
  const f=fixture(t,{config:{objective:'controlAttributedCost',targetCostFen:200,extraGrants:[grant],
    budgetAllocation:{totalFen:10000,accounts:[{accountId:ids[0],limitFen:10000}]}}});
  f.db.exec("UPDATE shows SET mode='auto'");
  let clock=at-minute;
  const metrics=(account,edition)=>({spendFen:edition==='marketing'?100:(account===ids[0]?5000:100)+(clock===at?(account===ids[0]?500:100):0),
    impressions:100,clicks:10,conversions:999});
  const capture=planCapture(f.db,{
    async readReportRange(account,from,_to,{edition}) {
      return {days:[{date:from}],totals:metrics(account,edition),dataTopic:edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA'};
    },
    async readReportDetails({advertiserId,edition,level,page}) {
      const ad=level==='ad',idField=ad?(edition==='standard'?'cdp_project_id':'cdp_promotion_id'):'material_id';
      const rows=[{id:advertiserId===ids[0]?'007':foreignProject,...metrics(advertiserId,edition)}];
      return {page,pageSize:20,total:rows.length,rows,sortField:idField,idField,
        dataTopic:edition==='standard'?(ad?'STD_BASIC_DATA':'STD_MATERIAL_DATA'):(ad?'BASIC_DATA':'MATERIAL_DATA')};
    },
  },()=>{},()=>clock,{readAdAvailability:({accountId})=>({
    source:'oceanengine-browser',accountId,statDate:day,status:'enabled',edition:'standard',id:accountId===ids[0]?'007':foreignProject,readAt:clock,
  })});
  t.after(()=>capture.close());
  await capture.tick();clock=at;await capture.tick();
  const insert=f.db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'off')");
  const update=f.db.prepare('UPDATE samples SET data=?,summary=? WHERE id=?');
  function write(index,when,paid,{emptyStandard=false}={}) {
    const {s,current}=f.members[index],accountId=s.accountId;
    const id=when===at?current.id:'prior-'+index,projectId=index?foreignProject:'007';
    const group=(edition,spendFen,n)=>({status:'ok',statDate:day,capturedAt:when,platformAt:when,projectCount:1,spendFen,paid:n,
      projects:[{id:projectId,edition,enabled:true,materials:[],budget:'50.00元',spendFen,paid:n}]});
    const stdSpend=(index?100:5000)+(when===at?(index?100:500):0);
    const standard=emptyStandard?{...group('standard',null,null),status:'empty',projectCount:0,projects:[]}:
      group('standard',stdSpend,paid);
    const marketing=group('marketing',when===at?200:100,when===at?20:0);
    const data=JSON.stringify({...current,id,at:when,recentReady:true,platformAt:when,browserEditions:{standard,marketing}});
    if (when===at) update.run(data,data,id);
    else insert.run(id,s.id,when,data,data);
  }
  ids.forEach((_,i)=>write(i,at-minute,0));
  write(0,at,1);write(1,at,9);
  const mixed=buildPlanInsights(f.db,f.plan,at);
  assert.equal(mixed.commonWindow?.edition,'standard');
  assert.equal(mixed.attributedCostFen,60);
  assert.equal(mixed.budget.availableFen,1000);
  assert.equal(mixed.budget.bottleneck,false);
  assert.equal(mixed.disposition,'maintain');

  write(0,at,0,{emptyStandard:true});write(1,at,0,{emptyStandard:true});
  const marketing=buildPlanInsights(f.db,f.plan,at);
  assert.equal(marketing.commonWindow.edition,'marketing');
  assert.equal(marketing.attributedCostFen,5);
  assert.equal(marketing.attributedCostMeetsTarget,null);
  assert.equal(marketing.disposition,'investigate');

  write(0,at,5);write(1,at,9);
  const allGood=buildPlanInsights(f.db,f.plan,at);
  assert.equal(allGood.disposition,'expand');
  assert.equal(allGood.attributedCostMeetsTarget,true);
  const {current}=f.members[0],s=f.get(f.members[0].s.id);
  const shared=f.fusion.currentPlanSummary(s,current,f.frame,await f.fusion.preparePlanSummary(s,f.client,f.signal));
  assert.ok(shared && f.fusion.claim(s,current,f.frame,shared));
  assert.equal(planInsightPermission(f.db,s,current.id,true,at),true);
  const use=f.db.prepare('SELECT frame_id FROM plan_frame_uses WHERE round_id=?').get(current.id);
  f.db.prepare(`INSERT INTO plan_frames(id,plan_id,generation,minute,digest,at,scope_hash,refs,gaps,summary)
    SELECT 'legacy-frame',plan_id,generation,minute,'legacy',at,scope_hash,refs,gaps,
      json_remove(json_set(summary,'$.version',1),'$.attributedCostMeetsTarget') FROM plan_frames WHERE id=?`).run(use.frame_id);
  f.db.prepare("INSERT INTO plan_frame_uses(round_id,sid,frame_id) VALUES('prior-0',?,'legacy-frame')").run(s.id);
  assert.equal(planInsightPermission(f.db,s,'prior-0',true,at),false);
  assert.equal(planInsightPermission(f.db,s,'prior-0',false,at),true);
});

test('分享只附于原户本分钟请求，冻结最小引用、缺户及结论；撤回他户目录或排期分享时旧结果停止使用',async t=>{
  const f=fixture(t),{s,current}=f.members[0],{fusion,frame,client,signal}=f;
  const shared=fusion.currentPlanSummary(s,current,frame,await fusion.preparePlanSummary(s,client,signal));
  assert.ok(shared);
  const sent=JSON.parse(managedPrompt(s,current,null,[],[],frame,null,at,shared));
  const payload=JSON.stringify(sent.fusion.planSummary);
  assert.ok(payload && Buffer.byteLength(payload)<=8192);
  for(const key of [ids[0],ids[1],foreignProject,f.plan.id,'仅本机','day-metric:',current.id]) assert.ok(!payload.includes(key),key);
  assert.ok(sent.fusion.planSummary.missingAccounts.length);
  assert.equal(fusion.currentPlanSummary(s,current,{...frame,planId:'wrong'},shared),null);
  assert.equal(fusion.claim(s,current,frame,shared),true);
  assert.equal(fusion.claim(s,current,frame,shared),false);
  const use=f.db.prepare('SELECT * FROM plan_frame_uses WHERE round_id=?').get(current.id);
  assert.equal(use.sid,s.id);
  const first=f.db.prepare('SELECT refs,gaps,summary FROM plan_frames WHERE id=?').get(use.frame_id);
  assert.ok(JSON.parse(first.gaps).length>0);
  assert.equal(planInsightPermission(f.db,s,current.id,true,at),false);
  assert.equal(planInsightPermission(f.db,s,current.id,false,at),true);
  assert.equal(planInsightPermission(f.db,f.members[1].s,current.id,false,at),false);
  assert.throws(()=>f.db.prepare("UPDATE plan_frames SET refs='[]' WHERE id=?").run(use.frame_id),/已冻结/);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM managed_model_minutes').get().n,1);
  assert.equal(await fusion.recheckPlanSummary(s,shared,{accountAccess:async id=>id===ids[1]?'unverified':'authorized'},signal),false);
  f.db.prepare("UPDATE live_plan_ai SET generation=generation+1 WHERE plan_id=?").run(f.plan.id);
  assert.equal(fusion.planSummaryCurrent(s,shared),false);
  assert.deepEqual(f.db.prepare('SELECT refs,gaps,summary FROM plan_frames WHERE id=?').get(use.frame_id),first);
});

test('未同意、错主体、他户权限未知、预检后有撤权记录时继续原单户请求，不能发送陈旧或伪造摘要',async t=>{
  const off=fixture(t,{share:false});
  let probes=0;
  assert.equal(await off.fusion.preparePlanSummary(off.members[0].s,{accountAccess(){probes++;}},off.signal),null);
  assert.equal(probes,0);
  const f=fixture(t),{s,current}=f.members[0],{fusion,frame,signal}=f;
  const prepare=client=>fusion.preparePlanSummary(s,client,signal);
  assert.equal(await prepare({accountAccess:async id=>id===ids[1]?'revoked':'authorized'}),null);
  assert.equal(await prepare({company:'orgalpha',accountAccess:async()=> 'authorized'}),null);
  assert.equal(await fusion.preparePlanSummary({...s,company:'orgalpha'},f.client,signal),null);
  const candidate=await prepare(f.client);
  assert.ok(candidate);
  f.db.prepare('INSERT INTO plan_capture_revocations VALUES(?,1,?)').run(ids[1],at);
  assert.equal(fusion.currentPlanSummary(s,current,frame,candidate),null);
  const fake={summary:{asOf:at,secrets:ids[1]}};
  assert.equal(JSON.parse(managedPrompt(s,current,null,[],[],frame,null,at,fake)).fusion.planSummary,undefined);
});

test('模型已返回后目录单独撤销来源，派发或最终许可按冻结轮重查所有户；恢复目录和重启都不能重放',async t=>{
  const f=fixture(t),{s,current}=f.members[0],{fusion,frame,signal}=f;
  let bVisible=true,probes=0;
  const live={async checkSharedAccounts(accounts,{signal}) {
    assert.ok(signal && !signal.aborted);assert.deepEqual(accounts,ids);probes++;return bVisible;
  },accountAccess:async()=> 'authorized'}; // Cached member A still looks authorized.
  const shared=fusion.currentPlanSummary(s,current,frame,await fusion.preparePlanSummary(s,live,signal));
  assert.ok(shared && fusion.claim(s,current,frame,shared));
  assert.equal(await fusion.recheckPlanSummary(s,shared,live,signal),true);
  const preparedBeforeRevocation=await fusion.preparePlanSummary(s,live,signal);
  f.db.prepare("UPDATE samples SET result='{}',analysis='done' WHERE id=?").run(current.id);
  assert.equal(await fusion.recheckRoundAccess(s,current.id,live,signal),true);
  const before=probes;
  bVisible=false;
  assert.equal(await fusion.recheckRoundAccess(s,current.id,live,signal),false);
  assert.equal(probes,before+1);
  assert.equal(planInsightPermission(f.db,s,current.id,false,at),false);
  assert.equal(fusion.planSummaryCurrent(s,shared),false);
  assert.equal(f.db.prepare('SELECT invalidated_at FROM plan_frame_uses WHERE round_id=?').get(current.id).invalidated_at,at);
  bVisible=true;
  const restarted=new ManagedFusion(f.db,{clock:()=>at});
  assert.equal(fusion.currentPlanSummary(s,current,frame,preparedBeforeRevocation),null);
  assert.equal(await restarted.recheckRoundAccess(s,current.id,live,signal),false);
  assert.equal(await fusion.recheckPlanSummary(s,shared,live,signal),false);
  assert.equal(await restarted.recheckRoundAccess(f.members[1].s,f.members[1].current.id,live,signal),true);
  assert.equal(probes,before+1);
});

test('共享轮的目录复核抛错或查询期间授权版本改变也撤回旧轮，错户调用不能毁掉他户引用',async t=>{
  for(const fault of ['throws','revision']) {
    const f=fixture(t),{s,current}=f.members[0],{fusion,frame,signal}=f;
    const shared=fusion.currentPlanSummary(s,current,frame,await fusion.preparePlanSummary(s,f.client,signal));
    assert.ok(shared && fusion.claim(s,current,frame,shared));
    assert.equal(await fusion.recheckRoundAccess(f.members[1].s,current.id,f.client,signal),false);
    assert.equal(await fusion.recheckRoundAccess(s,current.id,f.client,signal),true);
    const client={async accountAccess(id) {
      if (id===ids[1]) {
        if(fault==='throws') throw Error('offline directory');
        f.db.prepare('UPDATE shows SET revision=revision+1 WHERE id=?').run(f.members[1].s.id);
      }
      return 'authorized';
    }};
    assert.equal(await fusion.recheckRoundAccess(s,current.id,client,signal),false);
    assert.equal(f.db.prepare('SELECT invalidated_at FROM plan_frame_uses WHERE round_id=?').get(current.id).invalidated_at,at);
  }
});

test('普通单户查目录发现他户缺失再重列，即使在同一毫秒也撤回旧预检',async t=>{
  const live=continuityFixture(t),{f,engine,client}=live,{s,current}=f.members[0],signal=engine.shutdown.signal;
  const assemble=proof=>engine.fusion.currentPlanSummary(s,current,f.frame,proof);
  const epoch=()=>f.db.prepare('SELECT epoch FROM plan_sharing_epochs WHERE plan_id=?').get(f.plan.id)?.epoch??0;
  const proof=await engine.fusion.preparePlanSummary(s,client,signal);
  const initial=epoch();
  await live.observe(true);
  assert.equal(epoch(),initial);
  const frame=assemble(proof);
  assert.ok(frame);
  assert.ok(JSON.parse(managedPrompt(s,current,null,[],[],f.frame,null,at,frame)).fusion.planSummary);
  await live.observe(false);
  const cut=epoch();assert.ok(cut>initial);
  await live.observe(false);assert.equal(epoch(),cut);
  await live.observe(true);
  assert.equal(assemble(proof),null);
  assert.equal(JSON.parse(managedPrompt(s,current,null,[],[],f.frame,null,at,frame)).fusion.planSummary,undefined);
  const refreshed=await engine.fusion.preparePlanSummary(s,client,signal);
  assert.ok(refreshed);assert.equal(assemble(refreshed),null);
});

test('模型请求在途时单户查目录发现他户缺失再重列，本轮跨户答复不可入库',async t=>{
  const entered=Promise.withResolvers(),respond=Promise.withResolvers();
  const live=continuityFixture(t,{async analyze({input}){entered.resolve(JSON.parse(input));return respond.promise;}});
  const {f,engine}=live,{s,current}=f.members[0];
  const run=engine.runAnalysis(engine.shutdown.signal,s,new AbortController());
  const row=()=>f.db.prepare('SELECT analysis,note,result FROM samples WHERE id=?').get(current.id);
  try {
    const input=await Promise.race([entered.promise,run.then(()=>null)]);
    assert.ok(input?.fusion.planSummary,JSON.stringify(row()));
    await live.observe(false);await live.observe(true);
  } finally {respond.resolve({summary:'本场样本待核',decisions:[]});await run;}
  assert.equal(row().analysis,'skipped');assert.match(row().note,/摘要.*授权/u);assert.equal(row().result,null);
  assert.equal(planInsightPermission(f.db,s,current.id,false,at),false);
});

test('重开工作区与报告客户端后，曾缺户的冻结轮不能提交，旧在途原键仍可只读复核',async t=>{
  const scenarios=['持续完整','缺户后重列','缺户后重启才重列','重启后的首份目录缺户'];
  for (const scenario of scenarios) await t.test(scenario,async sub=>{
    const live=continuityFixture(sub),{f}=live,{s,current}=f.members[0];
    const {engine,client}=live,signal=engine.shutdown.signal;
    const proof=await engine.fusion.preparePlanSummary(s,client,signal);
    const shared=engine.fusion.currentPlanSummary(s,current,f.frame,proof);
    assert.ok(shared && engine.fusion.claim(s,current,f.frame,shared));
    f.db.prepare("UPDATE samples SET result='{}',analysis='done' WHERE id=?").run(current.id);
    assert.equal(await engine.autoReportAccess(s,current.id,signal),true);
    if (['缺户后重列','缺户后重启才重列'].includes(scenario)) await live.observe(false);
    if (scenario==='缺户后重列') await live.observe(true);
    const operationKey=randomUUID();
    f.db.prepare(`INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,round_id,status,note)
      VALUES(?,?,?,?,?,1,0,'auto',?,'running','原在途指令')`).run(operationKey,s.id,at,s.revision,'007',current.id);
    await live.restart();
    if (scenario==='重启后的首份目录缺户') await live.observe(false);
    await live.observe(true);
    const restarted=live.engine,member=restarted.need(s.id),signalAfter=restarted.shutdown.signal;
    const op=()=>f.db.prepare('SELECT * FROM operations WHERE id=?').get(operationKey);
    assert.equal(op().status,'uncertain');
    await restarted.execute(op(),signalAfter);
    assert.deepEqual(live.switchCalls,[operationKey]);assert.equal(op().status,'verified');
    assert.equal(planInsightPermission(f.db,member,current.id,false,at),scenario==='持续完整');
    assert.equal(await restarted.autoReportAccess(member,current.id,signalAfter),scenario==='持续完整');
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_frame_uses WHERE round_id=?').get(current.id).n,1);
  });
});

test('跨主体冲突由普通目录读取发现和解除，旧预检与原轮失效，新轮可继续使用本户证据',async t=>{
  for (const restart of [false,true]) await t.test(restart?'未解除冲突跨重启保留':'同一进程不复核旧轮',async sub=>{
    const live=continuityFixture(sub),{f}=live,{s,current}=f.members[0];
    const original=live.engine,signal=original.shutdown.signal;
    const proof=await original.fusion.preparePlanSummary(s,live.client,signal);
    const shared=original.fusion.currentPlanSummary(s,current,f.frame,proof);
    assert.ok(shared && original.fusion.claim(s,current,f.frame,shared));
    assert.equal(await original.autoReportAccess(s,current.id,signal),true);
    const use=()=>f.db.prepare('SELECT frame_id FROM plan_frame_uses WHERE round_id=?').get(current.id);
    const frozen=use();

    await live.observeOpposite(true);
    assert.equal(live.client.hasKnownAccountConflict(ids),true);
    if (restart) {
      await live.restart();
      await live.observe(true);
      const active=live.engine,member=active.need(s.id);
      assert.equal(await active.fusion.preparePlanSummary(member,live.client,active.shutdown.signal),null,
        '重启后本公司目录仍列户，未核实对侧已清理时不能建立新共享预检');
    }
    // Do not recheck the frozen round while the conflicting entry is present.
    await live.observeOpposite(false);
    assert.equal(live.client.hasKnownAccountConflict(ids),false);
    const active=live.engine,member=active.need(s.id),activeSignal=active.shutdown.signal;
    assert.deepEqual({
      restoredProof:!restart && active.fusion.currentPlanSummary(member,current,f.frame,proof)!==null,
      originalPermission:planInsightPermission(f.db,member,current.id,false,at),
      originalDispatch:await active.autoReportAccess(member,current.id,activeSignal),
    },{restoredProof:false,originalPermission:false,originalDispatch:false});
    assert.deepEqual(use(),frozen);

    const nextAt=at+minute;
    live.advance(nextAt);
    const insert=f.db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,?,?,'pending')");
    const [next]=f.members.map(({s,current})=>{
      const groups=Object.fromEntries(Object.entries(current.browserEditions).map(([edition,group])=>[edition,{
        ...group,platformAt:nextAt,capturedAt:nextAt,
        projects:group.projects.map(p=>({...p,spendFen:p.spendFen+100,paid:p.paid+1})),
      }]));
      const sample={...current,id:randomUUID(),at:nextAt,browserEditions:groups};
      const body=JSON.stringify(sample);
      insert.run(sample.id,s.id,nextAt,body,body);
      return sample;
    });
    const api={...f.frame,sampledAt:nextAt,completedAt:nextAt};
    const prepared=await active.fusion.preparePlanSummary(member,live.client,activeSignal);
    const latest=active.fusion.currentPlanSummary(member,next,api,prepared);
    assert.ok(latest && active.fusion.claim(member,next,api,latest));
    const input=JSON.parse(managedPrompt(member,next,current,[],[],api,null,nextAt,latest));
    assert.deepEqual(input.fusion.planSummary.accounts.map(a=>[a.from,a.to,a.spendFen,a.attributedPaid]),
      [[at,nextAt,100,1],[at,nextAt,100,1]]);
    assert.equal(await active.autoReportAccess(member,next.id,activeSignal),true);
  });
});

test('单户问答不重发曾使用跨户摘要的模型原文，历史账务字段和净退款自由文本均留在本机',async t=>{
  const f=fixture(t),{s,current}=f.members[0],{fusion,frame,signal}=f;
  const shared=fusion.currentPlanSummary(s,current,frame,await fusion.preparePlanSummary(s,f.client,signal));
  assert.ok(shared && fusion.claim(s,current,frame,shared));
  f.db.prepare("UPDATE samples SET result=?,analysis='done' WHERE id=?")
    .run(JSON.stringify({summary:'其他投放户合计有 774921 分',decisions:[]}),current.id);
  const knowledge={review:{refundAmountFen:778890,coverageNotes:['历史退款额 789990 分']},references:[]};
  let input;
  const chat=conversation({db:f.db,engine:{need:()=>s,model:()=>'offline',reasoningEffort:()=>'',reviews:{knowledge:()=>knowledge,state:()=>null}},
    checkModel:async()=>{},ai:{status:async()=>({connected:true,sharing:true}),analyze:async req=>{input=req.input;return {answer:'依据本户最新采样。'};}}});
  await chat.ask({sessionId:s.id,key:'ask-scoped',question:'本户有哪些读数？',consent:true});
  assert.ok(!input.includes(ids[1]) && !/774921|退款|refund|778890|789990/i.test(input));
  assert.equal(JSON.parse(input).facts.rounds[0].roundId,current.id);
});

test('模型只接收允许的分版业务字段，伪装成漏斗或报表扩展的资料及他户小计均不外发',t=>{
  const f=fixture(t,{share:false}),{s,current}=f.members[0],g=f.frame.editionReports.standard;
  g.spilled='foreign-secret-marker';g.totals.sibling='foreign-budget-marker';
  current.browserEditions.standard.projects[0].funnel.extra='foreign-funnel-marker';
  g.apiReports={ad:{idField:'cdp_project_id',idLabel:'项目ID',rows:[]},material:{idField:'material_id',idLabel:'foreign-label-marker',rows:[]}};
  f.frame.accountObservation={planId:f.plan.id,company:'orgbravo',accountId:s.accountId,at,versions:{
    standard:{accountId:ids[1],observedSpendFen:81235791,comparable:true,fresh:true,complete:true}}};
  const data=managedPrompt(s,current,null,[],[],f.frame,null,at);
  assert.equal(JSON.parse(data).fusion.api.editionReports.standard.apiReports.ad.idLabel,'项目ID');
  assert.equal(JSON.parse(data).fusion.accountMetrics.versions.standard.observedSpendFen,null);
  assert.doesNotMatch(data,/foreign-(?:secret|budget|funnel|label)-marker/);
  g.totals.accountId=ids[1];
  assert.throws(()=>managedPrompt(s,current,null,[],[],f.frame,null,at),/户|归属/);
});

test('问答保留本户结构化依据，旧判断、旧问答和曾带开场历史的答复即使只含无标签数字也不再外发',async t=>{
  const f=fixture(t,{share:false}),{s,current}=f.members[0];
  f.db.prepare("UPDATE samples SET result=?,analysis='done' WHERE id=?").run(JSON.stringify({
    summary:'不明指标 791351',decisions:[{edition:'standard',projectId:'007',action:'hold',reason:'实测 791352'}]}),current.id);
  f.db.prepare("INSERT INTO conversation(sid,id,at,model,question,answer,status) VALUES(?,'old-turn',?,'old','请解释 791353','当时 791354','done')").run(s.id,at);
  const sent=[],engine={need:()=>({...s,shareHistory:true}),model:()=>'offline',reasoningEffort:()=>'',reviews:{
    knowledge:()=>({review:{summary:{observationCount:2,coverageNotes:['791355']}},references:[{sessionId:'prior-791356'}]}),
    state:()=>({result:{summary:'791357'}})}};
  const chat=conversation({db:f.db,engine,checkModel:async()=>{},ai:{status:async()=>({connected:true,sharing:true}),
    analyze:async req=>{sent.push(req.input);return {answer:sent.length===1?'来自历史的值 791358':'参考当前平台读数。'};}}});
  const ask=(key,includeHistory)=>chat.ask({sessionId:s.id,key,question:'本户当前依据是什么？',consent:true,includeHistory});
  await ask('ask-history-first',true);await ask('ask-current-next',false);await ask('ask-current-last',false);
  assert.match(sent[0],/prior-791356/);
  assert.doesNotMatch(sent[0],/79135[1-57]/);
  assert.doesNotMatch(sent[1],/79135\d/);assert.equal(JSON.parse(sent[1]).history.length,0);
  assert.deepEqual(JSON.parse(sent[1]).facts.latestDecision.decisions,[{projectId:'007',edition:'standard',action:'hold'}]);
  assert.equal(JSON.parse(sent[2]).history.length,1);
  assert.equal(f.db.prepare("SELECT answer FROM conversation WHERE sid=? AND id='old-turn'").get(s.id).answer,'当时 791354');
});
