import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {CreateIntents,initCreateIntents} from '../src/dashboard/create-intent.mjs';
import {matchCreatedPremium} from '../src/dashboard/create-premium-model.mjs';

const plan={id:'plan-A',company:'orgbravo',accountIds:['0011']},accountId='0011',projectId='0022',at=1_797_000_000_000;
const params={name:'北区测试',regions:[],genders:['女'],ages:[],bidMode:'percent',rate:'5',budgetMode:'limited',
  budgetFen:10000,parentBidFen:2000,parentBudgetFen:50000};
const fields=o=>Object.entries(o).map(([key,value])=>({key,field:key,value}));
const premium=()=>({source:{accountId,projectId,version:'zhiqing',level:'premium',formMode:'edit'},fields:fields(params),
  coverage:{fields:'complete',titles:'not_applicable',videos:'not_applicable'}});
const list=ids=>({accountId,projectId,ids,complete:true,readAt:at});
function legacyPage(level,pid,mode,account=accountId) {
  return {key:level,source:{version:'legacy',level,accountId:account,visibleAccountId:account,accountIdVerified:true,
    projectId:pid,formMode:mode,...(level==='ad'?{parentProjectIdVerified:true,visibleParentProjectId:pid}:{}),
    ...(mode==='edit' && level==='project'?{url:'https://ad.oceanengine.com/superior/create-project?is_update=1&aadvid='+account+'&project_id='+pid}:{})},
    fields:fields(level==='project'?{budget:'500'}:{adName:'子单元'}),coverage:{fields:'complete',titles:'not_applicable',videos:'not_applicable'}};
}
const learnLegacy=service=>service.learn(plan.id,{accountId,name:'旧版多层模板',captures:[legacyPage('project','11','edit'),legacyPage('ad','11','edit')]});
function fixture(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE delivery_plans(id TEXT PRIMARY KEY);INSERT INTO delivery_plans VALUES('plan-A');");
  initCreateIntents(db);initCreateIntents(db);
  let revision='r1',reads=0,allowed=true;
  const engine={db,clock:()=>at,checkAccounts:async ids=>{assert.deepEqual(ids,[accountId]);if(!allowed)throw Error('账户已撤权');},
    planAI:{need:id=>{assert.equal(id,plan.id);return plan;},contexts:()=>new Map([[plan.id,{summary:{revision},shows:new Map()}]])},
    platform:{captureInventory:async scope=>{
      reads++;assert.equal(scope.accountId,accountId);
      return {source:'oceanengine-browser',edition:'zhiqing',accountId,statDate:scope.statDate,readAt:at,startedAt:at,projectComplete:true,evidence:{taskParentConflicts:[]},
        projects:[{id:projectId,page:2,targetTaskComplete:true,targetTaskEvidence:{total:1,complete:true},targetTasks:[{id:'0900',projectId}]}]};
    }}};
  const service=new CreateIntents(engine);
  return {db,service,engine,readCount:()=>reads,revision:value=>{revision=value;},revoke:()=>{allowed=false;}};
}
const learn=(s,source=premium())=>s.learn(plan.id,{accountId,name:'模板 A',captures:[source]});

test('模板版本不可变，精确覆盖可比对，缺项保留，未知值不会变成零',async t=>{
  const {service}=fixture(t),one=await learn(service),same=await learn(service);
  assert.equal(same.templateDigest,one.templateDigest);assert.equal(one.version,1);
  const edit=premium();edit.fields.find(f=>f.key==='rate').value='6';
  const two=await learn(service,edit);assert.equal(two.version,2);assert.notEqual(two.templateDigest,one.templateDigest);
  const report=await service.diff(plan.id,{templateDigest:one.templateDigest,captures:[edit],overrides:{premium:{rate:'6'}},contentOnly:true});
  assert.equal(report.status,'matched');assert.equal(report.replicationVerified,false);
  const partial=premium();partial.fields.find(f=>f.key==='genders').state='unknown';
  const third=await learn(service,partial);assert(third.missing.length>0);
  await assert.rejects(()=>service.preview(plan.id,{intentKey:'no-evidence',accountId,projectId,templateDigest:third.templateDigest}));
  await assert.rejects(()=>service.learn(plan.id,{accountId,name:'错户',captures:[{...premium(),source:{...premium().source,accountId:'55'}}]}));
  assert.equal(service.templates(plan.id).templates.length,3);
});

test('业务键跨双击、重启和版本更新保留同一次意图，变更目标或伪造提交清单遭拒',async t=>{
  const f=fixture(t),{templateDigest}=await learn(f.service);
  const request={intentKey:'intent-1',accountId,projectId,templateDigest};
  const [a,b]=await Promise.all([f.service.preview(plan.id,request),f.service.preview(plan.id,request)]);
  assert.equal(a.intentId,b.intentId);assert.deepEqual(a.before.ids,['0900']);assert.equal(a.authorityInherited,false);
  assert.equal(a.params.rate,'5');assert.equal(a.expectedRevision,'r1');assert.match(a.digest,/^[0-9a-f]{64}$/);
  f.revision('r2');f.revoke();const reads=f.readCount();
  const reboot=new CreateIntents(f.engine);
  assert.equal((await reboot.preview(plan.id,request)).intentId,a.intentId);assert.equal(f.readCount(),reads);
  assert.equal(reboot.list(plan.id).intents.length,1);
  await assert.rejects(()=>reboot.preview(plan.id,{...request,overrides:{premium:{rate:'7'}}}),e=>e.status===409);
  await assert.rejects(()=>reboot.preview(plan.id,{...request,before:list([])}),e=>e.status===400);
  await assert.rejects(async()=>reboot.confirm(plan.id,a.intentId,{requestKey:'op1',digest:a.digest,expectedRevision:a.expectedRevision}));
  assert.equal((await reboot.revoke(plan.id,a.intentId,{})).status,'cancelled');
});

test('创建前清单到期后原意图可查但不可确认，同业务键重放不会刷新证据',async t=>{
  const f=fixture(t),{templateDigest}=await learn(f.service);
  const request={intentKey:'expiring-intent',accountId,projectId,templateDigest};
  const intent=await f.service.preview(plan.id,request);
  f.engine.clock=()=>at+59_999;
  assert.equal(f.service.detail(plan.id,intent.intentId).status,'preview');
  f.engine.clock=()=>at+60_000;
  const resumed=new CreateIntents(f.engine),original=await resumed.preview(plan.id,request);
  assert.equal(original.status,'expired');assert.equal(original.inventoryExpiresAt,at+60_000);
  assert.equal(original.intentId,intent.intentId);assert.equal(original.digest,intent.digest);assert.equal(f.readCount(),1);
  assert.equal(resumed.list(plan.id).intents[0].status,'expired');
  assert.throws(()=>resumed.confirm(plan.id,intent.intentId,{requestKey:'expired-confirm',digest:intent.digest,
    expectedRevision:intent.expectedRevision}),{status:409,message:/创建前清单已过期/});
  assert.equal(f.db.prepare('SELECT request_key FROM create_intents WHERE id=?').get(intent.intentId).request_key,null);
});

test('任务恢复要求完整同户同父清单，保留全部旧 ID，唯一新增须回读全部设置、开关与状态',()=>{
  const before=list(['0900']);
  const action={accountId,projectId,params,before};
  const detail={accountId,projectId,id:'0901',params,enabled:false,status:'未生效',taskBidFen:2100};
  const after={...list(['0900','0901']),readAt:at+1};
  const good=matchCreatedPremium(action,after,detail);
  assert.equal(good.verified,true);assert.equal(good.createdId,'0901');assert.equal(good.enabled,false);
  for(const [snapshot,record] of [
    [{...after,accountId:'11'},detail],[{...after,projectId:'22'},detail],[{...after,complete:false},detail],
    [{...after,ids:['0901']},detail],[{...after,ids:['0900','0901','0902']},detail],
    [{...after,ids:['0900']},detail],[after,{...detail,id:'0900'}],[after,{...detail,params:{...params,ages:['18-23']}}],
    [after,{...detail,enabled:null}],[after,{...detail,status:'未知'}],[after,{...detail,status:'—'}],
    [after,{...detail,taskBidFen:null}],[{...after,readAt:at-1},detail],
  ]) assert.equal(matchCreatedPremium(action,snapshot,record).verified,false);
  assert.equal(matchCreatedPremium({...action,duplicateDetected:true,duplicateId:'0900'},after,detail).verified,false);
});

test('预览拒绝清单里与公司、户号、父项目或本次取数时间相矛盾的证据',async t=>{
  const {service,engine}=fixture(t),{templateDigest}=await learn(service),get=engine.platform.captureInventory;
  for(const tamper of [r=>{r.company='another';},r=>{r.startedAt=at-1;},r=>{r.projects[0].advertiserId='0012';},
    r=>{r.projects[0].targetTasks[0].projectId='0023';},r=>{r.projects[0].targetTasks[0].accountId='0012';}]){
    engine.platform.captureInventory=async scope=>{const raw=await get(scope);tamper(raw);return raw;};
    await assert.rejects(()=>service.preview(plan.id,{accountId,projectId,templateDigest,intentKey:'scope-check'}),e=>e.status===409);
  }
  assert.equal(service.list(plan.id).intents.length,0);
});

test('冻结展示信息不会进入严格提案；创建确认在共享队列真实入队并与账本目标、原键和结果一致',async t=>{
  const {ManagedActions,initManagedActions}=await import('../src/dashboard/managed-actions.mjs');
  const {ManagedFusion}=await import('../src/dashboard/managed-fusion.mjs');
  const {initPlanInsights}=await import('../src/dashboard/plan-insights.mjs');
  const {service,engine,db}=fixture(t),{templateDigest}=await learn(service);
  db.exec(`CREATE TABLE shows(id TEXT PRIMARY KEY,config TEXT,status TEXT,revision INTEGER);
    CREATE TABLE samples(id TEXT PRIMARY KEY,sid TEXT,rev INTEGER,at INTEGER,packet TEXT,data TEXT,summary TEXT,analysis TEXT);
    CREATE TABLE managed_model_minutes(sid TEXT,minute INTEGER,rev INTEGER,round_id TEXT PRIMARY KEY,api_at INTEGER,api_plan TEXT,api_digest TEXT);
    CREATE TABLE operations(id TEXT PRIMARY KEY,sid TEXT,pid TEXT,status TEXT);`);
  const gr={kind:'createPremium',edition:'standard',accountId,projectId,direction:'create',automatic:false,templateDigest,
    expiresAt:at+55000,maxCount:1,cooldownSec:0};
  const s={id:'session-A',accountId,planId:plan.id,revision:2,policyGeneration:1,planAiMember:true,mode:'auto',status:'running',
    createdAt:at-120000,observedProjectIds:[projectId],projectIds:[],policyV1:{extraGrants:[gr]}};
  db.prepare('INSERT INTO shows VALUES(?,?,?,?)').run(s.id,JSON.stringify(s),s.status,s.revision);
  const row={id:'round-b',company:plan.company,at:at-10000,platformAt:at-10000,accountId,planId:plan.id,statDate:'2026-12-11',
    recentReady:true,evidenceRoundId:'round-b',browserEvidenceDigest:'same',browserEvidenceSince:s.createdAt,projects:[{id:projectId,enabled:true,spendFen:100,paid:0}]};
  const later={...row,id:'walls-only',at},prior={...row,id:'round-a',at:at-70000,platformAt:at-70000,evidenceRoundId:'round-a'};
  for (const r of [prior,row,later]) db.prepare('INSERT INTO samples VALUES(?,?,?,?,NULL,?,?,?)')
    .run(r.id,s.id,s.revision,r.at,JSON.stringify(r),JSON.stringify(r),r===row?'done':'off');
  const reports={standard:{apiReports:{ad:{rows:[{id:projectId}]}}}};
  db.prepare('INSERT INTO managed_model_minutes VALUES(?,?,?,?,?,?,?)').run(s.id,Math.floor(row.at/60000),s.revision,row.id,row.at,plan.id,
    createHash('sha256').update(JSON.stringify(reports)).digest('hex'));
  initPlanInsights(db);
  const fusion=Object.assign(Object.create(ManagedFusion.prototype),{db,clock:()=>at,claims:db.prepare('SELECT * FROM managed_model_minutes WHERE round_id=?'),
    newest:db.prepare('SELECT * FROM samples WHERE sid=? ORDER BY at DESC,rowid DESC LIMIT 1'),usablePrevious:()=>true,
    sources:()=>({since:s.createdAt,frame:{sampledAt:row.at,planId:plan.id,editionReports:reports}})});
  assert.equal(fusion.canAct(s,{round_id:row.id,pid:projectId,expected:1}),true);
  assert.equal(fusion.canAct(s,{round_id:later.id,pid:projectId,expected:1}),false);
  const scoped={...plan,startsAt:new Date(at-120000).toISOString(),endsAt:new Date(at+60000).toISOString()};
  engine.planAI.need=()=>scoped;engine.planAI.contexts=()=>new Map([[plan.id,{summary:{revision:'r2'},shows:new Map([[accountId,s]])}]]);
  Object.assign(engine,{need:()=>s,latestPair:()=>[later,row],captureAllowed:()=>true,managedPolicyPermission:()=>({allowed:true}),
    fusion,
    ledger:{authorizeManaged:()=>assert.fail('入队不得派发到账本')}});
  engine.platform.executeManagedAction=()=>assert.fail('入队不得打开平台');
  engine.planAI.policyMatches=()=>true;initManagedActions(db);
  engine.managedActions=new ManagedActions(engine);
  const old=process.env.AI_OCEAN_MANAGED_CONFIRM;process.env.AI_OCEAN_MANAGED_CONFIRM='createPremium.create';
  t.after(()=>{if(old===undefined)delete process.env.AI_OCEAN_MANAGED_CONFIRM;else process.env.AI_OCEAN_MANAGED_CONFIRM=old;});
  const intent=await service.preview(plan.id,{intentKey:'business-A',accountId,projectId,templateDigest});
  const body={expectedRevision:intent.expectedRevision,digest:intent.digest,requestKey:'operator-A'};
  const mutate=db.prepare('UPDATE samples SET data=? WHERE id=?');
  mutate.run(JSON.stringify({...later,browserEvidenceDigest:'different'}),later.id);
  assert.throws(()=>service.confirm(plan.id,intent.intentId,body));
  assert.equal(db.prepare('SELECT count(*) n FROM managed_actions').get().n,0);
  mutate.run(JSON.stringify(later),later.id);
  const confirmed=await service.confirm(plan.id,intent.intentId,body);assert.equal(confirmed.status,'queued');assert.equal(confirmed.action.kind,'createPremium');
  const actual=db.prepare('SELECT a.book,p.action FROM managed_actions a JOIN managed_action_proposals p ON p.id=a.proposal_id').get();
  assert.deepEqual(JSON.parse(actual.action).params,params);assert.equal(JSON.parse(actual.book).target,intent.paramsDigest);
  assert.equal(JSON.parse(actual.book).roundId,row.id);assert.ok(JSON.parse(actual.book).expiresAt<=row.at+60000);
  assert.equal(JSON.parse(actual.book).intentId,intent.intentId);assert.deepEqual(JSON.parse(actual.action).before.ids,['0900']);
  engine.clock=()=>at+60_000;
  assert.equal((await new CreateIntents(engine).confirm(plan.id,intent.intentId,body)).action.id,confirmed.action.id);
  assert.throws(()=>service.confirm(plan.id,intent.intentId,{...body,requestKey:'other-key'}));
  const cancelled=service.revoke(plan.id,intent.intentId,{});assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.authorityInherited,false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM managed_actions').get().n,1);
});

test('旧版已建父项目在原意图下保留，重启只继续子草稿，不能改父 ID 或把草稿当已建',async t=>{
  const {service,engine}=fixture(t);
  const {templateDigest}=await learnLegacy(service);
  const op={templateDigest,legacyIntentKey:'legacy-order',targetParentId:'22'};
  await assert.rejects(()=>service.diff(plan.id,{...op,captures:[legacyPage('project','22','create')]}),{status:409});
  await assert.rejects(()=>service.diff(plan.id,{...op,captures:[legacyPage('ad','22','create')]}),{status:409});
  const first=await service.diff(plan.id,{...op,captures:[legacyPage('project','22','edit')]});
  assert.equal(first.legacyRecovery.parentProjectId,'22');assert.equal(first.legacyRecovery.parentCreationAllowed,false);
  assert.equal(first.replicationVerified,false);
  assert.deepEqual(first.layers.map(l=>[l.key,l.presence]),[['ad','missing']]);
  const again=new CreateIntents(engine);
  const next=await again.diff(plan.id,{templateDigest,legacyIntentKey:'legacy-order',captures:[legacyPage('ad','22','create')]});
  assert.equal(next.legacyRecovery.next,'childDraftOnly');assert.equal(next.legacyRecovery.platformWrite,false);
  assert.equal(next.status,'matched');assert.equal(next.replicationVerified,true);
  assert.deepEqual(next.layers.map(l=>l.key),['ad']);
  assert.equal(next.parentLinks[0].scope,'unit_under_existing_project');assert.equal(next.parentLinks[0].existingParentStatus,'matched');
  const contentOnly=await again.diff(plan.id,{...op,contentOnly:true,captures:[legacyPage('ad','22','edit')]});
  assert.equal(contentOnly.status,'matched');assert.equal(contentOnly.replicationVerified,false);
  await assert.rejects(()=>again.diff(plan.id,{...op,targetParentId:'23',captures:[legacyPage('project','23','edit')]}),{status:409});
  await assert.rejects(()=>again.diff(plan.id,{...op,captures:[legacyPage('ad','23','create')]}),{status:409});
  const mismatch=await again.diff(plan.id,{templateDigest,captures:[legacyPage('project','22','create'),legacyPage('ad','23','create')]});
  assert.equal(mismatch.parentLinks[0].status,'different');assert.equal(mismatch.replicationVerified,false);
});

test('旧版父配置匹配后保留成功检查点，子草稿差异、竞争父 ID 或同排期别户不能改写',async t=>{
  const {db,service,engine}=fixture(t),otherAccount='0012';
  const scope={...plan,accountIds:[accountId,otherAccount]};
  engine.planAI.need=()=>scope;
  engine.checkAccounts=async ids=>assert(ids.every(a=>scope.accountIds.includes(a)));
  const {templateDigest}=await learnLegacy(service),overrides={project:{budget:'600'},ad:{adName:'目标子单元'}};
  const op={templateDigest,legacyIntentKey:'competing-order',overrides};
  const submit=parentId=>{
    const parent=legacyPage('project',parentId,'edit');parent.fields=fields({budget:'600'});
    return new CreateIntents(engine).diff(plan.id,{...op,targetParentId:parentId,captures:[parent,legacyPage('ad',parentId,'create')]});
  };
  const results=await Promise.allSettled([submit('22'),submit('23')]);
  assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected']);
  const [winner]=results.filter(r=>r.status==='fulfilled'),[loser]=results.filter(r=>r.status==='rejected');
  assert.equal(loser.reason.status,409);
  const {value:report}=winner,parentId=report.legacyRecovery.parentProjectId;
  assert.equal(report.status,'differences');assert.equal(report.replicationVerified,false);
  assert.deepEqual(report.layers.map(l=>l.key),['ad']);assert.equal(report.parentLinks[0].existingParentStatus,'matched');
  assert.deepEqual(db.prepare('SELECT account_id,parent_id FROM create_legacy_parents').all().map(r=>[r.account_id,r.parent_id]),[[accountId,parentId]]);
  const corrected=legacyPage('ad',parentId,'create');corrected.fields=fields({adName:'目标子单元'});
  const reboot=new CreateIntents(engine);
  assert.equal((await reboot.diff(plan.id,{...op,captures:[corrected]})).replicationVerified,true);
  await assert.rejects(()=>reboot.diff(plan.id,{...op,overrides:{},captures:[corrected]}),{status:409});
  await assert.rejects(()=>reboot.diff(plan.id,{...op,captures:[legacyPage('ad',parentId,'create',otherAccount)]}),{status:409});
  await assert.rejects(()=>reboot.diff(plan.id,{...op,captures:[legacyPage('ad',parentId,'create','0099')]}),{status:403});
  engine.checkAccounts=async()=>{scope.accountIds=[accountId];};
  await assert.rejects(()=>reboot.diff(plan.id,{templateDigest,legacyIntentKey:'removed-account',targetParentId:'44',
    captures:[legacyPage('project','44','edit',otherAccount)]}),{status:403});
  assert.equal(db.prepare('SELECT count(*) AS n FROM create_legacy_parents').get().n,1);
});
