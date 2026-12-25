import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateShadow, platformTime, policiesForAccount, registerPolicy } from '../src/delivery/evaluate.mjs';
import { applyShadowAction, listShadowPlans } from '../src/delivery/shadow.mjs';
import { createSession, openStore, recordObservation } from '../src/runtime/store.mjs';

const scope = {sessionId:'s',accountId:'123',edition:'legacy'};
const policy = {...scope,planKey:'simulated',refEntityId:'72',policyVersion:'v1',stopLossFen:1000,maxAgeMs:180000};
const tenOClock = Date.parse('2026-11-29T02:00:00Z');
const minute = 60000;
const tick = n => tenOClock+n*minute+3000;

test('平台分钟跨时区分别解析，夏令时重复或缺失的分钟为未知，历史秒偏移正常换算',()=>{
  function stamp(timeZone,statDate,minute,observed) {
    const tag=statDate.slice(5)+' '+minute+'更新';
    const at=Date.parse(observed);
    return platformTime({timeZone,statDate,platformUpdatedAt:tag,platformUpdates:[tag]},at,at);
  }
  assert.equal(stamp('America/New_York','2026-11-01','01:30','2026-11-01T06:45:00Z'),null);
  assert.equal(stamp('America/New_York','2026-03-08','02:30','2026-03-08T07:45:00Z'),null);
  assert.equal(stamp('Asia/Shanghai','2026-11-01','01:30','2026-10-31T18:00:00Z'),Date.parse('2026-10-31T17:30:00Z'));
  assert.equal(stamp('Africa/Monrovia','1971-06-01','12:00','1971-06-01T13:00:00Z'),Date.parse('1971-06-01T12:44:30Z'));
});

function setup(t, account=scope, startedAtMs=tenOClock-1000) {
  const db=openStore(':memory:');
  t.after(()=>db.close());
  createSession(db,{id:'s',roomId:'room',anchor:'anchor',timeZone:'Asia/Taipei',mode:'shadow',
    startedAtMs,budgetLimitFen:30000,accounts:[{accountId:account.accountId,edition:account.edition}]});
  const made=applyShadowAction(db,{...account,planKey:policy.planKey,key:'create',action:'create',
    template:{id:'template',revision:1,name:'本地模板'},budgetFen:2000,bidFen:100},{nowMs:startedAtMs});
  assert.equal(made.outcome,'simulated');
  return db;
}

function start(db, account=scope, nowMs=db.prepare('SELECT started_at_ms FROM sessions').get().started_at_ms) {
  db.exec("UPDATE sessions SET status='running' WHERE id='s'");
  assert.equal(applyShadowAction(db,{...account,planKey:policy.planKey,key:'start',action:'set_enabled',
    expected:false,value:true},{nowMs}).outcome,'simulated');
  registerPolicy(db,{...policy,...account});
}

function ingest(db,sampleKey,n,spendFen,paid,overrides={}) {
  const metrics={spend:spendFen/100,paid,shows:5,clicks:2};
  const row={id:'72',projectId:'9',name:'参考广告',enabled:false,...metrics,
    material:{kind:'live',totalCount:null,rows:[]}};
  const time=new Date(tick(n)+8*60*minute).toISOString();
  const tag=time.slice(5,10)+' '+time.slice(11,16)+'更新';
  const raw={edition:'旧版',accountId:scope.accountId,date:time.slice(0,10),updated:tag,units:[row],totalCount:1,
    summary:metrics,accountSpend:metrics.spend,...overrides};
  return recordObservation(db,{...scope,sampleKey,observedAt:new Date(tick(n)).toISOString(),raw},{clock:()=>tick(n)});
}

function assess(db,sampleKey,n,key=sampleKey) {
  return evaluateShadow(db,{...policy,sampleKey,key},tick(n));
}

test('绑定在采样前登记，同账户同计划自动排入一份评估，明确映射及策略参数固定',t=>{
  const db=setup(t);
  assert.equal(registerPolicy(db,policy).created,true);
  assert.equal(registerPolicy(db,policy).created,false);
  assert.deepEqual(policiesForAccount(db,scope).map(p=>({...p})),[policy]);
  for (const change of [{refEntityId:'73'},{policyVersion:'v2'},{stopLossFen:2000},{maxAgeMs:100000}]) {
    assert.throws(()=>registerPolicy(db,{...policy,...change}),/绑定不同/);
  }
  assert.throws(()=>registerPolicy(db,{...policy,accountId:'456'}),/有归属/);
  assert.throws(()=>assess(db,'first',0),/有效影子场次/);
  start(db);
  assert.equal(ingest(db,'first',0,1000,3).created,true);
  assert.equal(ingest(db,'first',0,1000,3).created,false);
  assert.equal(db.prepare("SELECT count(*) AS n FROM jobs WHERE kind='policy.evaluate'").get().n,1);
  assert.equal(assess(db,'first',0).outcome,'baseline');
});

test('评估任务不能隐式登记策略；开场所在的不完整分钟不能作为首次基线',t=>{
  const db=setup(t,scope,tenOClock+1000);
  db.exec("UPDATE sessions SET status='running' WHERE id='s'");
  assert.throws(()=>assess(db,'guess',0),/先.*登记策略/);
  assert.deepEqual(policiesForAccount(db,scope),[]);
  start(db);
  ingest(db,'partial',0,100,0);
  assert.equal(assess(db,'partial',0).reason,'platform_time');
  ingest(db,'first-full',1,5000,0);
  assert.equal(assess(db,'first-full',1).outcome,'baseline');
  ingest(db,'clock-ahead',2,9000,0,{updated:'11-29 10:03更新'});
  assert.equal(assess(db,'clock-ahead',2).reason,'platform_time');
  assert.equal(listShadowPlans(db,scope)[0].enabled,true);
});

test('累计多个独立更新，零新增平台付费达到显式限额则本地暂停，同样本和动作均可重放',t=>{
  const db=setup(t);start(db);
  ingest(db,'a',0,10000,7);
  assert.equal(assess(db,'a',0).baselineKey,'a');
  ingest(db,'b',1,10600,7);
  assert.equal(assess(db,'b',1).outcome,'hold');
  ingest(db,'c',2,11000,7);
  const result=assess(db,'c',2);
  assert.deepEqual([result.outcome,result.reason,result.deltaSpendFen,result.deltaPaidCount,result.baselineKey],
    ['pause','zero_new_platform_paid',1000,0,'a']);
  assert.equal(listShadowPlans(db,scope)[0].enabled,false);
  const receipt=db.prepare('SELECT recorded_at_ms FROM shadow_receipts WHERE action_key=?').get(result.actionKey);
  assert.equal(receipt.recorded_at_ms,tick(2));
  assert.deepEqual(assess(db,'c',3,'new-key'),{...result,replayed:true});
  assert.throws(()=>assess(db,'b',3,'new-key'),/其他证据/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM shadow_receipts WHERE action_key LIKE 'policy-pause-%'").get().n,1);
});

test('开场后才启用的模拟计划从启用后的独立平台分钟建立基线',t=>{
  const db=setup(t);
  ingest(db,'before-launch',0,100,0);
  start(db,scope,tenOClock+minute);
  assert.equal(assess(db,'before-launch',1).reason,'before_activation_update');
  ingest(db,'launch-minute',1,4000,0);
  assert.equal(assess(db,'launch-minute',1).reason,'before_activation_update');
  ingest(db,'first-after',2,6000,0);
  const baseline=assess(db,'first-after',2);
  assert.deepEqual([baseline.outcome,baseline.activationGeneration,baseline.enabledAtMs],
    ['baseline',1,tenOClock+minute]);
  assert.equal(listShadowPlans(db,scope)[0].enabled,true);
});

test('两次启用之间没有采样仍分开累计，多次开关同毫秒且旧收据重放不会改变代数',t=>{
  const db=setup(t);start(db);
  ingest(db,'first-generation',0,100,0);
  const old=assess(db,'first-generation',0);
  ingest(db,'partial-loss',1,900,0);
  assert.equal(assess(db,'partial-loss',1).outcome,'hold');
  const when=tick(1)+1;
  const toggle=(key,expected,value)=>applyShadowAction(db,{...scope,planKey:policy.planKey,
    key,action:'set_enabled',expected,value},{nowMs:when});
  toggle('off',true,false);toggle('on',false,true);
  toggle('off-again',true,false);toggle('on-again',false,true);
  assert.equal(toggle('on',false,true).replayed,true);
  assert.equal(toggle('unchanged',true,true).outcome,'unchanged');
  assert.equal(toggle('conflict',false,true).outcome,'conflict');
  assert.deepEqual(assess(db,'first-generation',2,'old-evidence'),{...old,replayed:true});
  ingest(db,'restarted',2,3500,0);
  const baseline=assess(db,'restarted',2);
  assert.deepEqual([baseline.outcome,baseline.activationGeneration,baseline.enabledAtMs,baseline.deltaSpendFen],
    ['baseline',3,when,null]);
  ingest(db,'new-partial',3,4400,0);
  assert.equal(assess(db,'new-partial',3).deltaSpendFen,900);
  assert.equal(listShadowPlans(db,scope)[0].enabled,true);
  ingest(db,'new-limit',4,4500,0);
  assert.equal(assess(db,'new-limit',4).outcome,'pause');
});

test('新增平台付费会重新累计；相同更新时间冲突及计数器回退后重建基线',t=>{
  const db=setup(t);start(db);
  ingest(db,'a',0,500,1);assess(db,'a',0);
  ingest(db,'b',1,1800,2);
  assert.equal(assess(db,'b',1).reason,'new_platform_paid');
  ingest(db,'dup',1,1800,2);
  assert.equal(assess(db,'dup',1).reason,'same_update');
  ingest(db,'conflict',1,3000,2);
  assert.equal(assess(db,'conflict',1).reason,'conflicting_update');
  ingest(db,'new',2,6000,2);
  assert.equal(assess(db,'new',2).outcome,'baseline');
  ingest(db,'reset',3,500,1);
  assert.equal(assess(db,'reset',3).reason,'reset_baseline');
  ingest(db,'limit',4,1499,1);
  assert.equal(assess(db,'limit',4).deltaSpendFen,999);
  assert.equal(listShadowPlans(db,scope)[0].enabled,true);
});

test('过期、缺失目标、对账失败、时间漂移和漏读较长时段均不能触发暂停',t=>{
  const db=setup(t);start(db);
  ingest(db,'a',0,500,1);
  assert.equal(assess(db,'a',4).reason,'sample_age');
  ingest(db,'b',4,1500,1);assert.equal(assess(db,'b',4).outcome,'baseline');
  ingest(db,'gap',8,5200,1);assert.equal(assess(db,'gap',8).reason,'reset_baseline');
  ingest(db,'mismatch',9,7000,1,{summary:{spend:72,paid:1,clicks:2,shows:5}});
  assert.equal(assess(db,'mismatch',9).reason,'list_integrity');
  ingest(db,'mixed-clock',10,8500,1,{listUpdates:['11-29 10:09更新','11-29 10:10更新']});
  assert.equal(assess(db,'mixed-clock',10).reason,'platform_time');
  ingest(db,'missing',11,0,0,{units:[],totalCount:0,summary:{spend:0,paid:0,clicks:0,shows:0}});
  assert.equal(assess(db,'missing',11).reason,'missing_entity_metrics');
  ingest(db,'next',12,18500,1);assert.equal(assess(db,'next',12).outcome,'baseline');
  assert.equal(listShadowPlans(db,scope)[0].enabled,true);
});

test('智擎版使用指定项目指标，允许无列表汇总；跨统计日的旧分钟标签不能用来暂停',t=>{
  const account={...scope,edition:'zhiqing'};
  const db=setup(t,account);start(db,account);
  const c={...policy,...account};
  const dayEnd=Date.parse('2026-11-29T15:59:00Z');
  function observe(key,spend,observed,tag) {
    const raw={accountId:account.accountId,day:'2026-11-29',updated:tag,projects:[
      {id:c.refEntityId,name:'参考项目',spend,impr:10,clicks:3,pay:0,materialCount:0,materials:[]},
    ]};
    recordObservation(db,{...account,raw,sampleKey:key,observedAt:new Date(observed).toISOString()},
      {clock:()=>observed});
    return evaluateShadow(db,{...c,sampleKey:key,key},observed);
  }
  assert.equal(observe('a',10,dayEnd-minute,'11-29 23:58更新').outcome,'baseline');
  assert.equal(observe('b',30,dayEnd+minute,'11-29 23:59更新').reason,'platform_time');
  assert.equal(listShadowPlans(db,account)[0].enabled,true);
});

test('策略效果、收据和决定同事务回滚，外部事务捕获异常也可重跑',t=>{
  const db=setup(t);start(db);
  ingest(db,'a',0,100,0);assess(db,'a',0);
  ingest(db,'b',1,2000,0);
  db.exec("CREATE TRIGGER deny_policy BEFORE INSERT ON policy_decisions BEGIN SELECT RAISE(ABORT,'blocked'); END;");
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>assess(db,'b',1),/blocked/);
  assert.equal(listShadowPlans(db,scope)[0].enabled,true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM shadow_receipts WHERE action_key LIKE 'policy-pause-%'").get().n,0);
  db.exec('DROP TRIGGER deny_policy');
  assert.equal(assess(db,'b',1).outcome,'pause');
  db.exec('ROLLBACK');
  assert.equal(listShadowPlans(db,scope)[0].enabled,true);
  db.exec('DROP TRIGGER deny_policy');
  assert.equal(assess(db,'b',1).outcome,'pause');
});
