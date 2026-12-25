import test from 'node:test';
import assert from 'node:assert/strict';
import {validateDecision} from '../src/dashboard/observations.mjs';
import {allowAction} from '../src/dashboard/managed-policy.mjs';
const amount={kind:'budget',projectId:'90001',expectedFen:80000,targetFen:85000,effective:'now',reason:'日预算已接近上限',reviewWhen:'核对下个可比窗口'};
const round={projects:[{id:'90001'}],accountId:'001',company:'orgalpha'};
const decision=typedProposals=>validateDecision({summary:'本轮建议',decisions:[],typedProposals},round,[]);
test('模型的结构化金额保留安全整数分，原文字建议不产生动作；拒绝自由文本金额和伪造授权',()=>{
  assert.deepEqual(decision([amount]).typedProposals,[amount]);
  const legacy={kind:'budget',projectId:'90001',target:'900元',reason:'观察',reviewWhen:'下一轮'};
  const plain=validateDecision({summary:'建议',decisions:[],proposals:[legacy]},round,[]);
  assert.equal(plain.typedProposals,undefined);assert.deepEqual(plain.proposals,[legacy]);
  for(const field of [{targetFen:'85000'},{targetFen:5.2},{expectedFen:null},{projectId:90001},{projectId:'90003'},{grant:true},
    {accountId:'002'},{edition:'marketing'},{kind:'createPremium'},{materialId:'9'},{effective:'tomorrow'}])
    assert.throws(()=>decision([{...amount,...field}]));
});

test('场次预算对不同项目计上限，绝不按方向重复加总，不允许跨户借用、少配、模糊单位或重复授权',async()=>{
  const {normalizeExtraGrants,validateAllocation}=await import('../src/dashboard/managed-action-policy.mjs');
  const plan={accountIds:['001','002'],endsAt:'2026-12-07T06:00:00Z'};
  const g={kind:'budget',edition:'standard',accountId:'001',projectId:'90001',direction:'increase',automatic:false,
    minFen:1000,maxFen:60000,maxCount:2,cooldownSec:30,maxDeltaFen:5000,maxTotalDeltaFen:6000,expiresAt:Date.parse(plan.endsAt)};
  const b={...g,accountId:'002',maxFen:50000};
  const two=normalizeExtraGrants([g,{...g,direction:'decrease'},b],plan);
  const alloc={totalFen:110000,accounts:[{accountId:'001',limitFen:60000},{accountId:'002',limitFen:50000}]};
  assert.deepEqual(validateAllocation(alloc,two,plan),alloc);
  for(const bad of [undefined,{...alloc,totalFen:100000},{...alloc,accounts:[alloc.accounts[1]]},
    {...alloc,accounts:[{accountId:'001',limitFen:55000},{accountId:'002',limitFen:55000}]}])
    assert.throws(()=>validateAllocation(bad,two,plan));
  for(const patch of [g,{...g,kind:'bid',direction:'pause'},{...g,accountId:'003'},{...g,taskId:'42'},
    {...g,kind:'bid',maxFen:'60000'},{...g,direction:'decrease',maxFen:59999}])
    assert.throws(()=>{const grants=normalizeExtraGrants([g,patch],plan);validateAllocation(alloc,grants,plan)});
});

import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const at=Date.parse('2026-12-07T05:00:00Z');
const aid='001',pid='90001',otherPid='90002',sid='desk-'+randomUUID(),planId=randomUUID();
const conf={kind:'budget',edition:'standard',accountId:aid,projectId:pid,direction:'increase',automatic:false,expiresAt:at+100000,
  minFen:20000,maxFen:95000,maxDeltaFen:5000,maxTotalDeltaFen:10000,maxCount:2,cooldownSec:0};
const allocation={totalFen:100000,accounts:[{accountId:aid,limitFen:100000}]};
const costPolicy={allowFrom:'confirmation',objective:'controlAttributedCost',targetCostFen:200,review:{windowSec:60,lagSec:0}};
async function fixture(t) {
  const {ManagedActions,initManagedActions}=await import('../src/dashboard/managed-actions.mjs');
  const {Dashboard}=await import('../src/dashboard/engine.mjs');
  const dir=mkdtempSync(join(tmpdir(),'action-store-')),file=join(dir,'db');
  const db=new DatabaseSync(file);
  const s={id:sid,accountId:aid,planId,revision:1,policyGeneration:1,planAiMember:true,mode:'auto',timeZone:'Asia/Shanghai',
    status:'running',sampleSource:'browser',dualSource:true,projectIds:[],observedProjectIds:[pid,otherPid],
    policyV1:{...costPolicy,extraGrants:[conf],budgetAllocation:allocation}};
  const plan={id:planId,company:'orgalpha',accountIds:[aid,'002'],startsAt:new Date(at-120000).toISOString(),endsAt:new Date(at+110000).toISOString()};
  const mk=(id,when,fen)=>({id,at:when,accountId:aid,planId,company:'orgalpha',reportEdition:'both',metricsEdition:'standard',
    statDate:'2026-12-07',platformAt:when,evidenceRoundId:id,collectionStatus:'ok',
    browserEditions:{standard:{status:'ok',capturedAt:when,platformAt:when,statDate:'2026-12-07'}},
    projects:[{id:pid,enabled:true,budget:String(fen/100)+' 元',spendFen:100,paid:0,materialCount:1,
      materials:[{id:'730',name:'视频',enabled:true}]}]});
  const previous=mk('round-A',at-60000,80000),current=mk('round-B',at,80000);
  db.exec(`CREATE TABLE delivery_plans(id TEXT PRIMARY KEY);
    CREATE TABLE shows(id TEXT PRIMARY KEY,config TEXT,status TEXT,revision INTEGER,blocked TEXT);
    CREATE TABLE samples(id TEXT PRIMARY KEY,sid TEXT,rev INTEGER,at INTEGER,packet TEXT,data TEXT,summary TEXT);
    CREATE TABLE operations(id TEXT PRIMARY KEY,sid TEXT,pid TEXT,status TEXT);
    CREATE TABLE plan_frame_uses(round_id TEXT PRIMARY KEY);
    CREATE TABLE workspace_owner(id INTEGER PRIMARY KEY,company TEXT);
    INSERT INTO workspace_owner VALUES(1,'orgalpha');`);
  db.prepare('INSERT INTO delivery_plans VALUES(?)').run(planId);
  db.prepare('INSERT INTO shows VALUES(?,?,?,?,NULL)').run(sid,JSON.stringify(s),s.status,1);
  for (const row of [current,previous]) db.prepare('INSERT INTO samples VALUES(?,?,?,?,NULL,?,?)')
    .run(row.id,sid,1,row.at,JSON.stringify(row),JSON.stringify(row));
  initManagedActions(db);
  const state={verified:true,now:at,version:'plan-version-1',clicks:0,reads:0,authorized:true,
    windows:[{from:at-60_000,to:at,spendFen:120,paid:1}]};
  const book=[];
  const engine={db,clock:()=>state.now,need:id=>{assert.equal(id,sid);return s;},captureAllowed:()=>true,
    shutdown:new AbortController(),planAI:{need:id=>{assert.equal(id,planId);return plan;},
      policyMatches:()=>true,contexts:()=>new Map([[planId,{summary:{revision:state.version}}]])},
    autoReportAccess:Dashboard.prototype.autoReportAccess,writerAccountAccess:Dashboard.prototype.writerAccountAccess,
    fusion:{canAct:()=>state.verified,rejectGrant:()=>{},recheckRoundAccess:async()=>true,pair:()=>({basis:current,previous}),claims:{get:()=>({api_at:at})}},
    managedPolicyPermission:(s,{projectId,increase},now)=>allowAction(s.policyV1,{
      complete:state.verified,fresh:state.verified,asOf:at,expiresAt:at+50000,observedSpendFen:120,
    },{kind:increase?'enable':'pause',projectId,accountId:s.accountId,confirmedAt:at-60000,
      startsAt:Date.parse(plan.startsAt),endsAt:Date.parse(plan.endsAt),windows:state.windows},now),
    checkAccounts:async ids=>{assert.deepEqual(ids,[aid]);if(!state.authorized) throw Error('户号撤权');},
    ledger:{configure:async()=>{},authorizeManaged:async r=>book.push(r),cancelManaged:async()=>{}},
    platform:{
      draftManagedAction:async r=>{assert.equal('onBrowserCommit' in r,false);assert.equal(r.action.expectedFen,80000);return {status:'draft',submitted:false,preview:{targetFen:r.action.targetFen}};},
      executeManagedAction:async r=>{
        if(r.reconcileOnly){state.reads++;return {status:'verified',clicked:null,observed:85000,note:'原键回读'};}
        if (!r.checkAllowed()) return {status:'skipped',clicked:false};
        const ack=r.onBrowserCommit(Date.now()+100,100);state.clicks++;ack(true);
        if(state.lost) throw Error('回读中断');
        return {status:'verified',clicked:true,observed:85000,note:'独立刷新回读'};
      },
    }};
  const a=new ManagedActions(engine),sibling=new DatabaseSync(file);
  t.after(()=>{sibling.close();db.close();rmSync(dir,{recursive:true,force:true});});
  const b=new ManagedActions({...engine,db:sibling});
  function record(p=amount){a.recordDecision(s,current,{typedProposals:[p]});return a.list(planId).proposals[0].proposalId;}
  const body=id=>{const v=a.preview(planId,id);return {requestKey:'test-'+randomUUID(),expectedRevision:v.expectedRevision,digest:v.digest};};
  return {a,b,engine,state,book,db,file,s,current,previous,plan,record,body,signal:engine.shutdown.signal};
}
test('默认关闭逐笔和自动提交，运营可单独试填；浏览器草稿不登记调控收据',async t=>{
  const f=await fixture(t),p=f.record(),data=f.body(p);
  assert.equal(f.a.workerStep(f.signal),false,'空队列不能令启动采样多等待一个微任务');
  assert.equal(f.a.preview(planId,p).permission.allowed,false);
  assert.throws(()=>f.a.confirm(planId,p,data));assert.equal(f.a.list(planId).actions.length,0);
  assert.equal((await f.a.draft(planId,p,{digest:data.digest,expectedRevision:data.expectedRevision})).submitted,false);
  assert.deepEqual(f.book,[]);assert.equal(f.state.clicks,0);
});

test('归因成本在提案、确认、派发和最终交付均生效，成本待核仍可试填金额',async t=>{
  release(t,'budget.increase','budget.increase');
  for (const phase of ['proposal','dispatch','commit']) await t.test(phase,async t=>{
    const f=await fixture(t);
    f.s.policyV1={...f.s.policyV1,extraGrants:[{...conf,automatic:true}]};
    const loseEvidence=()=>{f.state.windows[0]={...f.state.windows[0],paid:0};};
    if (phase==='proposal') loseEvidence();
    const p=f.record(),preview=f.a.preview(planId,p);
    if (phase==='proposal') {
      assert.equal(preview.permission.code,'costUnknown');
      assert.match(preview.permission.reason,/尚无可比成本/u);
      assert.ok(preview.permission.resumeWhen);
      assert.equal(f.a.list(planId).actions.length,0);
      const body=f.body(p);
      assert.throws(()=>f.a.confirm(planId,p,body),/尚无可比成本/u);
      assert.equal((await f.a.draft(planId,p,{digest:body.digest,expectedRevision:body.expectedRevision})).submitted,false);
      assert.equal(f.a.workerStep(f.signal),false);
    } else {
      const [op]=f.a.list(planId).actions;
      assert.equal(op.status,'queued');
      if (phase==='dispatch') loseEvidence();
      else f.engine.platform.executeManagedAction=async r=>{
        assert.equal(r.checkAllowed(),true);
        loseEvidence();
        assert.equal(r.checkAllowed(),false);
        assert.throws(()=>r.onBrowserCommit(Date.now()+100,100),/尚无可比成本/u);
        return {status:'skipped',clicked:false};
      };
      await f.a.workerStep(f.signal);
      assert.equal(f.a.detail(planId,op.requestKey).status,'skipped');
      assert.equal(f.db.prepare('SELECT dispatched_at FROM managed_actions WHERE id=?').get(op.id).dispatched_at,null);
    }
    assert.equal(f.book.length,phase==='commit'?1:0);
    assert.equal(f.state.clicks,0);
  });
});
test('同户双连接只预占一次；异键、原有开关队列及预占额度转借均拦截，同键同内容在撤权后返回原结果',async t=>{
  const prev=process.env.AI_OCEAN_MANAGED_CONFIRM;process.env.AI_OCEAN_MANAGED_CONFIRM='budget.increase';
  t.after(()=>{if(prev===undefined)delete process.env.AI_OCEAN_MANAGED_CONFIRM;else process.env.AI_OCEAN_MANAGED_CONFIRM=prev;});
  const f=await fixture(t),p=f.record(),data=f.body(p);
  f.db.prepare('INSERT INTO operations VALUES(?,?,?,?)').run('older',sid,otherPid,'uncertain');
  assert.throws(()=>f.b.confirm(planId,p,data));f.db.exec("UPDATE operations SET status='skipped'");
  assert.equal(f.a.confirm(planId,p,data).status,'queued');
  assert.equal(f.b.confirm(planId,p,data).requestKey,data.requestKey);
  assert.throws(()=>f.b.confirm(planId,p,{...data,requestKey:'another'}),{status:409});
  assert.throws(()=>f.a.confirm(planId,p,{...data,digest:'1'.repeat(64)}),{status:409});
  assert.equal(f.a.accountConflict(aid,otherPid),true);
  const reassigned={extraGrants:[{...conf,accountId:'002'}],budgetAllocation:{totalFen:100000,accounts:[{accountId:'002',limitFen:100000}]}};
  assert.throws(()=>f.a.assertPolicyChange(planId,f.s.policyV1,reassigned),{status:409});
  assert.doesNotThrow(()=>f.a.assertPolicyChange(planId,f.s.policyV1,null));
  f.s.revision++;f.state.version='new-version';
  f.a.invalidate();
  const old=f.b.confirm(planId,p,data);
  assert.equal(old.requestKey,data.requestKey);assert.ok(['skipped','cancelled'].includes(old.status));
  assert.equal(f.b.list(planId).actions.length,1);assert.equal(f.book.length,0);
});
test('丢失回读保留同键和预占，复核只读并保留原点击证据；双同户 worker 不会产生第二次点击',async t=>{
  const prev=process.env.AI_OCEAN_MANAGED_CONFIRM;process.env.AI_OCEAN_MANAGED_CONFIRM='budget.increase';
  t.after(()=>{if(prev===undefined)delete process.env.AI_OCEAN_MANAGED_CONFIRM;else process.env.AI_OCEAN_MANAGED_CONFIRM=prev;});
  const f=await fixture(t),p=f.record(),data=f.body(p);
  f.a.confirm(planId,p,data);f.state.lost=true;
  await Promise.all([f.a.workerStep(f.signal),f.b.workerStep(f.signal)]);
  assert.equal(f.a.detail(planId,data.requestKey).status,'uncertain');assert.equal(f.state.clicks,1);
  f.s.mode='observe';f.s.revision++;f.state.version='revoked';
  f.b.reconcile(planId,data.requestKey);
  await f.b.workerStep(f.signal);
  const final=f.a.detail(planId,data.requestKey);
  assert.equal(final.status,'verified');assert.equal(final.clicked,true);
  assert.equal(f.state.reads,1);assert.equal(f.state.clicks,1);assert.equal(f.book.length,1);
});

function release(t,setting,automatic=''){
  for (const [name,value] of Object.entries({AI_OCEAN_MANAGED_CONFIRM:setting,AI_OCEAN_MANAGED_AUTO:automatic})) {
    const old=process.env[name];process.env[name]=value;t.after(()=>{if(old===undefined)delete process.env[name];else process.env[name]=old;});
  }
}
test('预览末条视频可进入逐笔风险确认，普通确认与自动阻断，精确风险摘要也不能绕过其他条件',async t=>{
  release(t,'materialSwitch.pause','materialSwitch.pause');const f=await fixture(t);
  f.s.policyV1={extraGrants:[{kind:'materialSwitch',accountId:aid,projectId:pid,edition:'standard',direction:'pause',materialId:'730',
    expiresAt:at+60000,maxCount:2,cooldownSec:0,automatic:true}]};
  for (const r of [f.previous,f.current]) {
    const platformTime=r===f.current?'12-07 13:00更新':'12-07 12:59更新';
    r.browserEditions.standard.platformTime=platformTime;
    r.projects[0].controlMaterials=[{accountId:aid,projectId:pid,materialId:'730',name:'视频',enabled:true,status:'投放中',
      enabledCount:1,day:r.statDate,platformTime}];
    f.db.prepare('UPDATE samples SET data=?,summary=? WHERE id=?').run(JSON.stringify(r),JSON.stringify(r),r.id);
  }
  const id=f.record({kind:'materialSwitch',materialId:'730',projectId:pid,expectedEnabled:true,targetEnabled:false,
    reason:'暂停前确认对本项目的影响',reviewWhen:'下一有效窗口'});
  const preview=f.a.preview(planId,id),data=f.body(id);
  assert.equal(preview.requiresLastMaterialConfirmation,true);assert.equal(preview.permission.allowed,true);
  assert.equal(f.a.list(planId).actions.length,0);
  assert.throws(()=>f.a.confirm(planId,id,data),{status:409});
  assert.throws(()=>f.a.confirm(planId,id,{...data,lastMaterialDigest:'0'.repeat(64)}),{status:409});
  f.state.verified=false;assert.equal(f.a.preview(planId,id).permission.allowed,false);
  assert.throws(()=>f.a.confirm(planId,id,{...data,lastMaterialDigest:preview.digest}),{status:409});
  f.state.verified=true;assert.equal(f.a.confirm(planId,id,{...data,lastMaterialDigest:preview.digest}).status,'queued');
  assert.equal(JSON.parse(f.db.prepare('SELECT book FROM managed_actions').get().book).lastMaterialDigest,preview.digest);
  const unknown=await fixture(t),base=f.s.policyV1.extraGrants[0];unknown.s.policyV1={extraGrants:[{...base,automatic:false}]};
  const other=unknown.record({kind:'materialSwitch',materialId:'730',projectId:pid,expectedEnabled:true,targetEnabled:false,
    reason:'本轮只见业绩行，待核可投数',reviewWhen:'读取抽屉'}),undecided=unknown.body(other);
  assert.equal(unknown.a.preview(planId,other).requiresLastMaterialConfirmation,false);
  assert.throws(()=>unknown.a.confirm(planId,other,{...undecided,lastMaterialDigest:undecided.digest}),{status:409});
});
test('服务端冻结的创建清单、摘要与原键完整进入账本，超范围或账本摘要漂移拒绝',async t=>{
  release(t,'createPremium.create','createPremium.create');const f=await fixture(t);
  const {digestOf}=await import('../src/dashboard/create-premium-model.mjs');
  const params={name:'本场人群',regions:['北京'],genders:[],ages:[],bidMode:'percent',rate:'5',budgetMode:'limited',
    parentBidFen:2000,parentBudgetFen:80000,budgetFen:20000};
  const g={kind:'createPremium',accountId:aid,projectId:pid,edition:'standard',direction:'create',templateDigest:'e'.repeat(64),
    expiresAt:at+60000,maxCount:2,cooldownSec:0,automatic:false};
  f.s.policyV1={...costPolicy,extraGrants:[g]};
  const before={accountId:aid,projectId:pid,ids:['8'],readAt:at,complete:true};
  const raw={kind:g.kind,intentId:randomUUID(),company:'orgalpha',planId,edition:'standard',accountId:aid,projectId:pid,templateDigest:g.templateDigest,
    templateVersion:3,params,paramsDigest:digestOf(params),before,authorityInherited:false,checklist:['逐笔核对'],overrides:{},
    direction:'create',reason:'明确单个创建意图',reviewWhen:'核对唯一新增 ID'};
  assert.throws(()=>f.a.recordCreation(f.s,f.current,{...raw,paramsDigest:'0'.repeat(64)}));
  assert.throws(()=>f.a.recordCreation(f.s,f.current,{...raw,company:'orgbravo'}));
  const id=f.a.recordCreation(f.s,f.current,raw),d=f.body(id);f.a.confirm(planId,id,d);
  f.engine.platform.executeManagedAction=async r=>{
    assert.deepEqual(r.action.before,before);assert.deepEqual(r.bookReq.before,before);
    const ack=r.onBrowserCommit(Date.now()+100,100);ack(true);return {status:'verified',observed:'9',clicked:true,createdId:'9'};
  };
  await f.a.workerStep(f.signal);
  assert.equal(f.a.detail(planId,d.requestKey).createdId,'9');assert.deepEqual(f.book[0].before,before);
  const {normalizeExtraGrants}=await import('../src/dashboard/managed-action-policy.mjs');
  assert.throws(()=>normalizeExtraGrants([{...g,automatic:true}],f.plan));
});
test('回读中断后显式未点击跟随原键，避免平台原值被标为未决或归功于本次点击',async t=>{
  release(t,'budget.increase');const f=await fixture(t),p=f.record(),d=f.body(p);f.a.confirm(planId,p,d);
  f.engine.platform.executeManagedAction=async r=>{
    if (r.reconcileOnly) return r.knownClicked===false?{status:'skipped',clicked:false,observed:80000}:{status:'uncertain'};
    const ack=r.onBrowserCommit(Date.now()+100,100);ack(false);throw Error('读取中断');
  };
  await f.a.workerStep(f.signal);f.b.reconcile(planId,d.requestKey);await f.b.workerStep(f.signal);
  const row=f.a.detail(planId,d.requestKey);assert.equal(row.status,'skipped');assert.equal(row.clicked,false);assert.equal(row.observed,80000);
});
test('已保存的本户实测不能借另一户同号项目授权，也不能在公司、原值或时效变化后确认',async t=>{
  release(t,'budget.increase');const f=await fixture(t),id=f.record(),data=f.body(id);
  f.s.policyV1={extraGrants:[{...conf,accountId:'002'}],budgetAllocation:{...allocation,accounts:[{accountId:'002',limitFen:100000}]}};
  assert.throws(()=>f.a.confirm(planId,id,data),{status:409});
  f.s.policyV1={...costPolicy,extraGrants:[conf],budgetAllocation:allocation};f.current.projects[0].budget='799 元';
  assert.throws(()=>f.a.confirm(planId,id,data),{status:409});f.current.projects[0].budget='800 元';
  f.plan.company='orgbravo';assert.throws(()=>f.a.confirm(planId,id,data),{status:409});
  f.plan.company='orgalpha';f.state.now+=60000;assert.throws(()=>f.a.confirm(planId,id,data),{status:409});
  assert.deepEqual(f.a.list(planId).actions,[]);
});
test('原始智擎项目分页和独立素材补证保存到明细，补证不冒充业绩素材，不随常规模型输入外发',async()=>{
  const {summarize,roundEvidence}=await import('../src/dashboard/observations.mjs');
  const at=Date.parse('2026-12-07T05:00:00Z'),updated='12-07 13:00更新';
  const m={accountId:aid,projectId:pid,materialId:'730',name:'未入选视频',enabled:false,status:'暂停',
    stopReason:'人工手动暂停',enabledCount:1,day:'2026-12-07',platformTime:updated,forbidden:'不传'};
  const raw={accountId:aid,day:'2026-12-07',updated,pageUpdates:[{page:1,updated},{page:2,updated}],projects:[{id:pid,name:'测试项目',projectPage:2,budget:800,spend:11,
    impr:10,clicks:1,pay:0,switchOn:true,materialCount:1,materials:[],controlMaterials:[m]}]};
  const terms={optimizationGoal:'本户平台付费',pricingBasis:'按转化出价',stepFen:5};
  raw.projects[0].bidTerms=terms;
  const full=summarize(raw,{accountId:aid,timeZone:'Asia/Shanghai'},at);
  assert.equal(full.projects[0].projectPage,2);assert.equal(full.projects[0].controlMaterials[0].materialId,'730');
  assert.equal(full.projects[0].controlMaterials[0].forbidden,undefined);
  assert.deepEqual(full.projects[0].materials,[]);assert.ok(!JSON.stringify(roundEvidence(full)).includes('730'));
  assert.deepEqual(full.projects[0].bidTerms,terms);
  raw.projects[0].bidTerms={...terms,stepFen:'5'};
  assert.equal(summarize(raw,{accountId:aid,timeZone:'Asia/Shanghai'},at).projects[0].bidTerms,undefined);
});

test('连续等价盘点允许同一提案使用原截止，途中配置变化、断链、伪造引用或回退都拒绝',async()=>{
  const {sameEvidence}=await import('../src/dashboard/managed-action-evidence.mjs');
  const task={accountId:aid,projectId:pid,taskId:'82',kind:'premiumRate',observed:'5',status:'已开启',enabled:true,rate:'5',
    parentBidFen:2000,taskBidFen:2100,audience:{regions:['北京']},continuityFrom:100};
  const refs=(...times)=>times.map(t=>({source:'oceanengine-browser',accountId:aid,projectId:pid,taskId:'82',startedAt:t-2,readAt:t}));
  const original={apiAt:500,expiresAt:565,assetEvidence:{...task,refs:refs(400,450)}};
  const fresh=(over={})=>({...original,assetEvidence:{...task,refs:refs(480,490),...over}});
  assert.equal(sameEvidence(original,fresh()),true);
  for(const patch of [{rate:'7'},{continuityFrom:460},{refs:refs(280,300)},{accountId:'002'},{taskBidFen:2200},{enabled:false}])
    assert.equal(sameEvidence(original,fresh(patch)),false);
  const inv={complete:true,accountId:aid,projectId:pid,startedAt:400,readAt:450,continuityFrom:200,tasks:[{taskId:'82',enabled:true}]};
  const bid={apiAt:500,expiresAt:565,premiumImpact:inv};
  assert.equal(sameEvidence(bid,{...bid,expiresAt:580,premiumImpact:{...inv,readAt:480,startedAt:465}}),true);
  assert.equal(sameEvidence(bid,{...bid,premiumImpact:{...inv,readAt:480,startedAt:465,continuityFrom:455}}),false);
  const tasks=[{taskId:'82',enabled:true},{taskId:'84',enabled:false}];
  const sorted={...bid,bidEffects:tasks,premiumImpact:{...inv,tasks}};
  assert.equal(sameEvidence(sorted,{...bid,bidEffects:tasks.toReversed(),premiumImpact:{...inv,tasks:tasks.toReversed(),readAt:480,startedAt:465}}),true);
  assert.equal(sameEvidence(original,fresh({projectPage:3,taskPage:2})),true);
});
test('注销服务故障时仍等到已交付浏览器许可结束，保留注销重试',async t=>{
  release(t,'budget.increase');const f=await fixture(t),p=f.record(),d=f.body(p);f.a.confirm(planId,p,d);
  const ready=Promise.withResolvers(),releaseRead=Promise.withResolvers();
  f.engine.platform.executeManagedAction=async r=>{r.onBrowserCommit(Date.now()+240,240);ready.resolve();await releaseRead.promise;
    return {status:'uncertain',clicked:null,note:'原键待核'};};
  const work=f.a.workerStep(f.signal);await ready.promise;
  f.a.cancel(planId,d.requestKey);f.engine.ledger.cancelManaged=async()=>{throw Error('账本暂不可达');};
  const start=performance.now();
  try{await assert.rejects(f.b.waitForRevokedSubmission());assert.ok(performance.now()-start>=170);}
  finally{releaseRead.resolve();await work;}
  let cleared=false;f.engine.ledger.cancelManaged=async()=>{cleared=true;};await f.b.waitForRevokedSubmission();assert.equal(cleared,true);
});

test('撤回额外权限仍冻结整户原分配，未结案的上限差额不能显示为可转借',async t=>{
  release(t,'budget.increase');const f=await fixture(t),id=f.record(),d=f.body(id);f.a.confirm(planId,id,d);
  const {budgetAvailability}=await import('../src/dashboard/managed-action-store.mjs');
  const withdrawn={extraGrants:[],budgetAllocation:{totalFen:100000,accounts:[]}};
  const v=budgetAvailability(f.db,planId,withdrawn);
  assert.equal(v.allocatedFen,95000);assert.equal(v.reservedDeltaFen,5000);assert.equal(v.unallocatedFen,0);
  f.a.cancel(planId,d.requestKey);
  assert.equal(budgetAvailability(f.db,planId,withdrawn).unallocatedFen,100000);
});
test('批次只读复核调度绝不领取本户 queued 新提交，操作员仍可在正常 worker 显式执行',async t=>{
  release(t,'budget.increase');const f=await fixture(t),id=f.record(),d=f.body(id);f.a.confirm(planId,id,d);
  assert.equal(await f.a.workerStep(f.signal,{accountId:aid,reconcileOnly:true}),false);
  assert.equal(f.a.detail(planId,d.requestKey).status,'queued');assert.equal(f.state.clicks,0);
  await f.b.workerStep(f.signal);assert.equal(f.state.clicks,1);
});
test('自动入队必须同时具备指定方向的放行和该户自动授权；准备后撤权不能交付浏览器',async t=>{
  release(t,'budget.increase','budget.increase');const f=await fixture(t);f.s.policyV1={...f.s.policyV1,extraGrants:[{...conf,automatic:true}]};
  f.record();const [row]=f.a.list(planId).actions;assert.equal(row.source,'auto');assert.equal(row.status,'queued');
  f.engine.platform.executeManagedAction=async r=>{
    f.s.revision++;f.state.version='revoked';f.b.invalidate();
    assert.equal(r.checkAllowed(),false);assert.throws(()=>r.onBrowserCommit(Date.now()+100,100),{status:409});
    return {status:'skipped',clicked:false,note:'许可已失效'};
  };
  await f.a.workerStep(f.signal);assert.equal(f.a.detail(planId,row.requestKey).status,'skipped');assert.equal(f.state.clicks,0);
});

test('共享来源另一户的目录授权须在派发及最终许可前核实，撤销本地尚未落库也不点；原键只读不再依赖来源户',async t=>{
  release(t,'budget.increase');
  for(const stage of ['dispatch','commit','replay']) {
    const f=await fixture(t),proposal=f.record(),d=f.body(proposal);f.a.confirm(planId,proposal,d);
    f.db.prepare('INSERT INTO plan_frame_uses VALUES(?)').run(f.current.id);
    const checks=[];let access=stage!=='dispatch',pages=0;
    f.engine.fusion.recheckRoundAccess=async(s,roundId,_client,signal)=>{
      assert.equal(s.id,sid);assert.equal(roundId,f.current.id);signal.throwIfAborted();checks.push(access);return access;
    };
    f.engine.platform.executeManagedAction=async r=>{
      pages++;
      if(r.reconcileOnly) {assert.equal(await r.checkReportAccess(r.signal),true);return {status:'verified',clicked:true,observed:85000};}
      if(stage==='commit') access=false;
      try{await r.checkReportAccess(r.signal);}catch{return {status:'skipped',clicked:false};}
      const ack=r.onBrowserCommit(Date.now()+100,100);f.state.clicks++;ack(true);throw Error('等待原键回读');
    };
    await f.a.workerStep(f.signal);
    if(stage==='dispatch') {assert.equal(pages,0);assert.equal(f.book.length,0);}
    if(stage==='commit') assert.deepEqual(checks,[true,false]);
    if(stage==='replay') {
      assert.equal(f.a.detail(planId,d.requestKey).status,'uncertain');access=false;
      f.a.reconcile(planId,d.requestKey);await f.a.workerStep(f.signal);assert.equal(f.a.detail(planId,d.requestKey).status,'verified');
      assert.deepEqual(checks,[true,true]);assert.equal(f.state.clicks,1);
    } else {assert.equal(f.a.detail(planId,d.requestKey).status,'skipped');assert.equal(f.state.clicks,0);}
  }
});
test('仅已交付且平台明确次日的预算在原派发日的下个北京午夜按原键只读一次，跨日撤授权仍不能再提交',async t=>{
  release(t,'budget.increase');const f=await fixture(t),id=f.record(),d=f.body(id),midnight=Date.parse('2026-12-08T00:00:00+08:00');
  f.a.confirm(planId,id,d);let reads=0;
  f.engine.platform.executeManagedAction=async r=>{
    if(r.reconcileOnly) {reads++;assert.equal(r.knownClicked,true);return {status:'uncertain',clicked:true,recheckAt:midnight,note:'过日仍待人工'};}
    const ack=r.onBrowserCommit(Date.now()+90,90);ack(true);return {status:'uncertain',clicked:true,recheckAt:midnight,note:'平台明确显示次日生效'};
  };
  await f.a.workerStep(f.signal);assert.equal(f.b.detail(planId,d.requestKey).recheckAt,midnight);
  f.s.revision++;f.s.mode='observe';f.state.version='revoked';f.a.invalidate();
  f.state.now=midnight-1;assert.equal(await f.b.workerStep(f.signal,{accountId:aid,reconcileOnly:true}),false);
  f.state.now=midnight;assert.equal(await f.b.workerStep(f.signal,{accountId:'002',reconcileOnly:true}),false);
  assert.equal(await f.b.workerStep(f.signal,{accountId:aid,reconcileOnly:true}),true);
  assert.equal(f.a.detail(planId,d.requestKey).recheckAt,null);assert.equal(await f.a.workerStep(f.signal),false);
  assert.equal(reads,1);assert.equal(f.book.length,1);assert.equal(f.b.accountConflict(aid),true);
});
test('次日回查不能采用任意时间，未交付、已结案和非预算不能由结果安排浏览器重读',async t=>{
  release(t,'budget.increase');const f=await fixture(t),id=f.record(),d=f.body(id);f.a.confirm(planId,id,d);
  f.engine.platform.executeManagedAction=async r=>{const ack=r.onBrowserCommit(Date.now()+90,90);ack(true);return {status:'uncertain',recheckAt:at+1000};};
  await f.a.workerStep(f.signal);assert.equal(f.b.detail(planId,d.requestKey).recheckAt,null);
  f.state.now+=1001;assert.equal(await f.b.workerStep(f.signal),false);
});

test('已派发创建只在原清单判重且独立全读无新增时可结案，明确未点也须已核实无新增',async t=>{
  release(t,'createPremium.create');const {digestOf}=await import('../src/dashboard/create-premium-model.mjs');
  for(const [clicked,result,expected] of [
    [true,{duplicateId:'8',duplicateDetected:true,absenceVerified:true},'skipped'],
    [true,{duplicateId:'8',duplicateDetected:true},'uncertain'],
    [true,{duplicateId:'80',duplicateDetected:true,absenceVerified:true},'uncertain'],
    [null,{duplicateId:'8',duplicateDetected:true,absenceVerified:true},'skipped'],
    [false,{},'uncertain'],[false,{absenceVerified:true},'skipped'],
  ]){
    const f=await fixture(t),templateDigest='e'.repeat(64),params={name:'本场人群',regions:['北京'],genders:[],ages:[],
      bidMode:'percent',rate:'5',budgetMode:'limited',parentBidFen:2000,parentBudgetFen:80000,budgetFen:20000};
    f.s.policyV1={...costPolicy,extraGrants:[{kind:'createPremium',accountId:aid,projectId:pid,edition:'standard',direction:'create',templateDigest,
      expiresAt:at+60000,maxCount:1,cooldownSec:0,automatic:false}]};
    const before={accountId:aid,projectId:pid,ids:['8'],readAt:at,complete:true},p=f.a.recordCreation(f.s,f.current,{
      kind:'createPremium',intentId:randomUUID(),company:'orgalpha',planId,edition:'standard',accountId:aid,projectId:pid,templateDigest,
      direction:'create',reason:'确认创建',reviewWhen:'核对唯一新增',params,paramsDigest:digestOf(params),before});
    const d=f.body(p);f.a.confirm(planId,p,d);
    f.engine.platform.executeManagedAction=async r=>{
      if(r.reconcileOnly) return {status:'skipped',clicked,observed:null,...result};
      const ack=r.onBrowserCommit(Date.now()+20,20);if (clicked!==null) ack(clicked);
      throw Error('首次回读失联');
    };
    await f.a.workerStep(f.signal);f.a.reconcile(planId,d.requestKey);
    if(clicked===null) await new Promise(resolve=>setTimeout(resolve,25));
    await f.b.workerStep(f.signal);
    const got=f.a.detail(planId,d.requestKey);assert.equal(got.status,expected);assert.equal(got.clicked,clicked);
    assert.equal(got.createdId,undefined);assert.equal(f.a.accountConflict(aid),expected==='uncertain');
  }
});
test('公司同步登记点击与桥的返回必须一致，矛盾不结案也不释放预占',async t=>{
  release(t,'budget.increase');const f=await fixture(t),p=f.record(),d=f.body(p);f.a.confirm(planId,p,d);
  f.engine.platform.executeManagedAction=async r=>{
    const ack=r.onBrowserCommit(Date.now()+100,100);ack(true);
    return {status:'skipped',clicked:false,observed:80000};
  };
  await f.a.workerStep(f.signal);
  const op=f.a.detail(planId,d.requestKey);
  assert.equal(op.status,'uncertain');assert.equal(op.clicked,true);assert.equal(f.b.accountConflict(aid),true);
});

test('大量注销失败会退避轮转，后台不占采样，严格撤权处理跨页并显式报告剩余',async t=>{
  release(t,'budget.increase');const f=await fixture(t),p=f.record(),d=f.body(p);f.a.confirm(planId,p,d);
  const orig=f.db.prepare('SELECT * FROM managed_actions').get(),prop=f.db.prepare('SELECT * FROM managed_action_proposals').get();
  const put=(tab,obj)=>{const keys=Object.keys(obj);f.db.prepare('INSERT INTO '+tab+'('+keys.join(',')+') VALUES ('+keys.map(()=>'?').join(',')+')').run(...Object.values(obj));};
  f.db.prepare("UPDATE managed_actions SET status='cancelled',revoked=1,cancel_book=1").run();
  for(let i=1;i<=36;i++){
    const id='copy-'+i;put('managed_action_proposals',{...prop,id:'prop-'+id});
    put('managed_actions',{...orig,id,proposal_id:'prop-'+id,request_key:id,at:at+i,book:JSON.stringify({...JSON.parse(orig.book),key:id}),
      status:'cancelled',revoked:1,cancel_book:1});
  }
  let failing=true;const calls=new Map(),hold=Promise.withResolvers(),entered=Promise.withResolvers();
  f.engine.ledger.cancelManaged=async req=>{
    calls.set(req.key,(calls.get(req.key)??0)+1);entered.resolve();await hold.promise;
    if(failing && req.key!=='copy-36')throw Error('账本暂不可用');
  };
  const polling=f.a.workerStep(f.signal);await entered.promise;
  try {assert.equal(await Promise.race([polling,new Promise(r=>setTimeout(()=>r('blocked'),60))]),false);}
  finally{hold.resolve();await polling;}
  for(let i=0;i<3;i++){await new Promise(resolve=>setImmediate(resolve));f.a.workerStep(f.signal);}
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.get('copy-36'),1,'前面的故障不应饿死后页注销');
  await assert.doesNotReject(f.b.waitForRevokedSubmission('002'));
  await assert.rejects(f.a.waitForRevokedSubmission(),/待核|待注销|未注销/u);
  assert.ok(calls.has('copy-36'));assert.equal(f.db.prepare('SELECT count(*) AS n FROM managed_actions WHERE cancel_book=1').get().n,36);
  await f.a.workerStep(f.signal);const after=[...calls.values()].reduce((a,b)=>a+b,0);
  await f.a.workerStep(f.signal);assert.equal([...calls.values()].reduce((a,b)=>a+b,0),after);
  failing=false;await f.a.waitForRevokedSubmission(aid);assert.equal(f.db.prepare('SELECT count(*) AS n FROM managed_actions WHERE cancel_book=1').get().n,0);
});

test('每次准备和最终许可都独立核对目录，包含本户的整组共享一次查全，不共享只查本户',async t=>{
  const f=await fixture(t);let permitted=true;
  const seen=[];f.engine.checkAccounts=async(ids,options)=>{
    seen.push([...ids]);assert.equal(options.fresh,true);if(!permitted)throw Error('目录已撤权');
  };
  f.engine.reportClient={checkSharedAccounts:async(ids,{signal})=>{signal.throwIfAborted();seen.push([...ids]);return permitted;}};
  f.engine.fusion.recheckRoundAccess=async(_s,round,client,signal)=>{
    assert.equal(round,f.current.id);return client.checkSharedAccounts([aid,'002'],{signal});
  };
  await f.a.access(f.s,f.signal,f.current.id);f.db.prepare('INSERT INTO plan_frame_uses VALUES(?)').run(f.current.id);
  await f.a.access(f.s,f.signal,f.current.id);permitted=false;
  await assert.rejects(f.a.access(f.s,f.signal,f.current.id));
  assert.deepEqual(seen,[[aid],[aid,'002'],[aid,'002']]);
});

test('两个独立 Node 进程同时确认同一原键，实际 SQLite 只登记一次并保留整户额度',async t=>{
  const {spawn}=await import('node:child_process');release(t,'budget.increase');
  const f=await fixture(t),proposal=f.record(),data=f.body(proposal);
  const script=`import {DatabaseSync} from 'node:sqlite';
    import {ManagedActions} from ${JSON.stringify(new URL('../src/dashboard/managed-actions.mjs',import.meta.url).href)};
    const {file,plan,s,at,proposal,data,version,previous,current}=JSON.parse(process.env.ACTION_FIXTURE);
    const db=new DatabaseSync(file);db.exec('PRAGMA busy_timeout=3000');
    const a=new ManagedActions({db,clock:()=>at,need:()=>s,captureAllowed:()=>true,shutdown:new AbortController(),
      planAI:{need:()=>plan,policyMatches:()=>true,contexts:()=>new Map([[plan.id,{summary:{revision:version}}]])},
      fusion:{canAct:()=>true,pair:()=>({basis:current,previous}),claims:{get:()=>({api_at:at})}},
      managedPolicyPermission:()=>({allowed:true,expiresAt:at+50000}),platform:{executeManagedAction(){}},ledger:{authorizeManaged(){}}});
    process.once('message',()=>{try{const r=a.confirm(plan.id,proposal,data);process.send({result:r.id});}
      catch(e){process.send({error:e.message});}finally{db.close();process.disconnect();}});process.send('ready');`;
  const input=JSON.stringify({file:f.file,plan:f.plan,s:f.s,at,proposal,data,version:f.state.version,previous:f.previous,current:f.current});
  const kids=Array.from({length:2},()=>{
    const ready=Promise.withResolvers(),done=Promise.withResolvers();
    const child=spawn(process.execPath,['--input-type=module','--eval',script],{stdio:['ignore','ignore','pipe','ipc'],
      env:{...process.env,ACTION_FIXTURE:input}});
    let err='';child.stderr.on('data',chunk=>{err=(err+chunk).slice(-2000);});
    child.on('message',r=>{if(r==='ready')ready.resolve();else done.resolve(r);});
    child.on('exit',code=>{if(code!==0){const e=Error('离线确认子进程异常 '+code+' '+err);ready.reject(e);done.reject(e);}});
    t.after(()=>{if(child.exitCode===null && child.connected) child.kill();});
    return {child,ready:ready.promise,done:done.promise};
  });
  await Promise.all(kids.map(k=>k.ready));for(const k of kids)k.child.send('confirm');
  const result=await Promise.all(kids.map(k=>k.done));
  assert.ok(result.every(r=>r.result),JSON.stringify(result));assert.equal(result[0].result,result[1].result);
  assert.equal(f.a.list(planId).actions.length,1);assert.equal(f.b.accountConflict(aid),true);
  assert.equal(JSON.parse(f.db.prepare('SELECT hold FROM managed_actions').get().hold).limitFen,100000);
});

test('未确认点击且浏览器交付窗口尚未结束不可提前释放，窗口后按原键结案并清理旧交付时间',async t=>{
  release(t,'budget.increase');const f=await fixture(t),p=f.record(),d=f.body(p);f.a.confirm(planId,p,d);
  f.engine.platform.executeManagedAction=async r=>{
    if(!r.reconcileOnly)r.onBrowserCommit(Date.now()+120,120);
    return {status:'verified',observed:85000,clicked:null};
  };
  await f.a.workerStep(f.signal);assert.equal(f.a.detail(planId,d.requestKey).status,'uncertain');
  f.b.reconcile(planId,d.requestKey);assert.equal(await f.b.workerStep(f.signal),false);
  await new Promise(resolve=>setTimeout(resolve,125));
  await f.b.workerStep(f.signal);const op=f.a.detail(planId,d.requestKey);assert.equal(op.status,'verified');assert.equal(op.clicked,null);
  assert.equal(f.db.prepare('SELECT delivery_us FROM managed_actions WHERE id=?').get(op.id).delivery_us,null);
});

test('浏览器按墙钟与单调时长中较短的一项同时缩短截止，两项配对才登记；越界或失配不能领取许可',async t=>{
  release(t,'budget.increase');const f=await fixture(t),p=f.record(),d=f.body(p);f.a.confirm(planId,p,d);
  const {remainingGrant}=await import('../src/dashboard/platform-managed-scope.mjs');
  f.engine.platform.executeManagedAction=async r=>{
    const original=Date.now,wall=original();Date.now=()=>wall;
    try{
      for(const [deadline,life] of [[wall,99],[wall+100,99],[wall+8500,1],[wall+100,8500],[wall+100,0]])
        assert.throws(()=>r.onBrowserCommit(deadline,life),{status:409});
      const grant=remainingGrant(wall+100,wall,performance.now()-0.5);
      assert.ok(grant.validForMs<100);assert.equal(grant.expiresAt,wall+grant.validForMs);
      const ack=r.onBrowserCommit(grant.expiresAt,grant.validForMs);ack(true);return {status:'verified',clicked:true,observed:85000};
    }finally{Date.now=original;}
  };
  await f.a.workerStep(f.signal);assert.equal(f.a.detail(planId,d.requestKey).status,'verified');
});
async function autoReadFixture(t) {
  release(t,'budget.increase','budget.increase');
  const f=await fixture(t);
  f.s.policyV1.extraGrants=[{...conf,automatic:true}];
  f.record();
  const [op]=f.a.list(planId).actions;
  assert.equal(op.source,'auto');f.state.lost=true;
  await f.a.workerStep(f.signal);
  assert.equal(f.a.detail(planId,op.requestKey).status,'uncertain');
  return {...f,key:op.requestKey};
}

test('自动动作点击后断线，第二连接按期仅核原键，成功后释放本户',async t=>{
  const f=await autoReadFixture(t);
  assert.equal(f.b.workerStep(f.signal),false);
  const due=f.a.detail(planId,f.key).recheckAt;assert.ok(due>f.state.now);
  f.state.now=due;
  const jobs=await Promise.all([f.b.workerStep(f.signal),f.a.workerStep(f.signal)]);
  assert.deepEqual(jobs.sort(),[false,true]);assert.equal(f.state.reads,1);
  assert.equal(f.a.detail(planId,f.key).status,'verified');
  assert.equal(f.a.detail(planId,f.key).recheckAt,null);assert.equal(f.a.accountConflict(aid),false);
  assert.equal(f.state.clicks,1);assert.equal(f.book.length,1);
});

test('自动动作只读退避次数有限，连续无结果仍预占，运营可按原键继续核实',async t=>{
  const f=await autoReadFixture(t),reads=[],first=f.a.detail(planId,f.key);
  f.b.engine.platform.executeManagedAction=async r=>{
    assert.equal(r.reconcileOnly,true);assert.equal(r.key,first.id);assert.equal(r.checkAllowed(),false);
    assert.throws(()=>r.onBrowserCommit(Date.now()+100,100));
    reads.push(r.key);return {status:'uncertain',clicked:true,note:'平台仍未回读'};
  };
  for(const delay of [5000,15000,45000]){
    const now=f.state.now,due=f.a.detail(planId,f.key).recheckAt;
    assert.equal(due,now+delay);f.state.now=due-1;assert.equal(f.b.workerStep(f.signal),false);
    f.state.now=due;f.a.invalidate();assert.equal(await f.b.workerStep(f.signal),true);
  }
  assert.equal(f.a.detail(planId,f.key).recheckAt,null);assert.equal(f.a.accountConflict(aid),true);
  f.state.now+=120000;assert.equal(f.b.workerStep(f.signal),false);
  assert.equal(reads.length,3);assert.equal(f.book.length,1);assert.equal(f.state.clicks,1);
  f.b.reconcile(planId,f.key);await f.b.workerStep(f.signal);
  assert.equal(reads.length,4);assert.equal(f.a.detail(planId,f.key).recheckAt,null);
});

test('自动复核每次重查本户读取权限，另一连接在目录查询期间撤回可阻止进入页面',async t=>{
  const f=await autoReadFixture(t);
  f.state.authorized=false;f.state.now=f.a.detail(planId,f.key).recheckAt;
  assert.equal(await f.b.workerStep(f.signal),true);assert.equal(f.state.reads,0);
  const due=f.a.detail(planId,f.key).recheckAt;assert.ok(due>f.state.now);f.state.now=due;
  const entered=Promise.withResolvers(),leave=Promise.withResolvers();
  f.b.engine.checkAccounts=async ids=>{assert.deepEqual(ids,[aid]);entered.resolve();await leave.promise;};
  const running=f.b.workerStep(f.signal);await entered.promise;
  try{f.a.cancel(planId,f.key);}finally{leave.resolve();await running;}
  await f.a.waitForRevokedSubmission(aid);
  assert.equal(f.state.reads,0);assert.equal(f.state.clicks,1);assert.equal(f.book.length,1);
  assert.equal(f.a.detail(planId,f.key).recheckAt,null);assert.equal(f.a.accountConflict(aid),true);
});

test('交接或越过排期后停止自动回读，明确次日生效仍沿用午夜单次核实',async t=>{
  for(const boundary of ['cancel','ended','midnight']){
    const f=await autoReadFixture(t),due=f.a.detail(planId,f.key).recheckAt;
    assert.ok(due>f.state.now);f.state.now=boundary==='ended'?Date.parse(f.plan.endsAt):due;
    if(boundary==='cancel') { f.a.cancel(planId,f.key);await f.a.waitForRevokedSubmission(aid); }
    const midnight=Date.parse('2026-12-08T00:00:00+08:00');
    f.b.engine.platform.executeManagedAction=async r=>{
      assert.equal(r.reconcileOnly,true);f.state.reads++;return {status:'uncertain',clicked:true,recheckAt:midnight};
    };
    await f.b.workerStep(f.signal);
    if(boundary==='midnight'){
      assert.equal(f.a.detail(planId,f.key).recheckAt,midnight);f.state.now=midnight;
      assert.equal(await f.b.workerStep(f.signal),true);assert.equal(f.state.reads,2);
    }else assert.equal(f.state.reads,0);
    assert.equal(f.a.detail(planId,f.key).recheckAt,null);assert.equal(f.a.accountConflict(aid),true);
  }
});

