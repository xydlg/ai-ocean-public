import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {ledger} from '../src/dashboard/ledger.mjs';
import {validatePolicy} from '../src/dashboard/managed-policy.mjs';
import {setEnabled} from '../src/dashboard/platform.mjs';
import {deletePlan,getPlan,savePlan,updatePlan} from '../src/dashboard/plans.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const accounts=['111100001','111100002'];
const projects=[['701','702'],['801']];
const [first,second]=accounts;
const [p1,p2]=projects[0];
const envKey='AI_OCEAN_PLAN_SHUTDOWN';
const company='orgalpha';
const handedOff={outcome:'handed_off',platformStopVerified:false};

function environment(t,values) {
  for (const [name,value] of Object.entries(values)) {
    const old=process.env[name];
    if (value==null) delete process.env[name];else process.env[name]=value;
    t.after(()=>{if (old===undefined) delete process.env[name];else process.env[name]=old;});
  }
}

function seed(db,id,now,end,{startsAt=now-60000,capturePolicy,policy,policyConfirmedAt=now}={}) {
  const plan=savePlan(db,{id,anchor:'预约关停离线夹具',douyinId:'offline',accountIds:accounts,
    startsAt:new Date(startsAt).toISOString(),endsAt:new Date(end).toISOString(),capturePolicy},now-60000);
  let snapshot={};
  if (policy) {
    const policyV1=validatePolicy(policy,plan),encoded=JSON.stringify(policyV1),policyGeneration=1;
    db.prepare('INSERT INTO live_plan_ai(plan_id,generation,goal) VALUES(?,?,?)').run(id,policyGeneration,'本场关停核对');
    db.prepare('INSERT INTO plan_policy_versions(plan_id,generation,confirmed_at,policy,digest) VALUES(?,?,?,?,?)')
      .run(id,policyGeneration,policyConfirmedAt,encoded,createHash('sha256').update(encoded).digest('hex'));
    snapshot={policyV1,policyGeneration,policyConfirmedAt};
  }
  const add=db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at,applied) VALUES(?,?,?,'running','auto',?,1)");
  for (const [index,accountId] of accounts.entries()) {
    add.run('s'+index,JSON.stringify({planId:id,accountId,planAiMember:true,stopAtPlanEnd:true,sampleSource:'browser',
      anchor:'预约关停离线夹具',goal:'本场关停核对',dualSource:true,intervalSec:10,timeZone:'Asia/Shanghai',
      projectIds:projects[index],allowPause:true,allowEnable:false,...snapshot}),now-5000,now+30000);
  }
}

function fixture(t,{released=true,startsIn,policy,confirmedIn=0}={}) {
  const root=mkdtempSync(join(tmpdir(),'scheduled-close-')),id=randomUUID(),at=Date.now(),end=at+300_000,time={now:at};
  environment(t,{[envKey]:released?'1':null});
  const inventories=new Map(accounts.map((id,i)=>[id,{accountId:id,revision:7,projectLimitsFen:Object.fromEntries(projects[i].map(p=>[p,{}]))}]));
  const calls=[];
  const checkAccounts=async(ids,{fresh})=>{assert.equal(fresh,true);calls.push([...ids]);};
  const fakeLedger={async inventory(s){return inventories.get(s.accountId);},async revokeManaged(scope){
    return {revokedThrough:scope.revision};
  }};
  let store,engine;
  const reopen=()=>{
    store?.close();store=openDashboard(root,{company});
    engine=new Dashboard({db:store.db,ledger:fakeLedger,platform:{},clock:()=>time.now,checkAccounts});
  };
  reopen();seed(store.db,id,at,end,{...(startsIn!==undefined && {startsAt:at+startsIn,capturePolicy:'scheduled'}),
    policy,policyConfirmedAt:at+confirmedIn});
  t.after(async()=>{await engine.stopWorker();store.close();rmSync(root,{recursive:true,force:true});});
  const form=async()=>{
    const view=await engine.shutdownPlans.preview(id);
    return {requestKey:randomUUID(),expectedRevision:view.revision,digest:view.digest,runAt:at+1000,expiresAt:at+61000,keepReview:false,
      members:[{accountId:first,intent:'close',projectIds:[p1,p2]},{accountId:second,intent:'handoff',projectIds:[]}]};
  };
  const due=cmd=>{time.now=cmd.runAt;return engine.shutdownPlans.scheduled.tick();};
  const counts=()=>['scheduled_plan_shutdowns','plan_shutdowns','operations'].map(table=>store.db.prepare('SELECT count(*) AS n FROM '+table).get().n);
  return {root,id,at,end,time,calls,inventories,reopen,form,due,counts,get db(){return store.db;},get engine(){return engine;},
    get stop(){return engine.shutdownPlans;},get scheduled(){return engine.shutdownPlans.scheduled;}};
}

test('排期到期、旧托管和分析模式均不自动生成关停授权，原即时确认仍可用',async t=>{
  const f=fixture(t,{released:false}),cmd=await f.form();
  assert.equal((await f.stop.preview(f.id)).scheduling.available,false);
  await assert.rejects(f.scheduled.submit(f.id,cmd),{status:409});
  process.env[envKey]='1';
  f.db.prepare("UPDATE shows SET mode='suggest'").run();
  const confirmed=await f.form();
  assert.equal((await f.stop.preview(f.id)).scheduling.available,false);
  await assert.rejects(f.scheduled.submit(f.id,confirmed),{status:409});
  f.time.now=f.end;
  await f.scheduled.tick();
  assert.deepEqual(f.counts(),[0,0,0]);
  f.time.now=f.at;
  await assert.rejects(f.stop.submit(f.id,confirmed),{status:400});
  const {runAt,...immediate}=confirmed;
  assert.equal((await f.stop.submit(f.id,immediate)).status,'processing');
  assert.equal(f.engine.need('s0').mode,'observe');
});

test('并发确认及重启到点只消费一次授权，并冻结逐户全部原项目与稳定指令键',async t=>{
  const f=fixture(t),cmd=await f.form();
  assert.equal((await f.stop.preview(f.id)).scheduling.available,true);
  await assert.rejects(f.scheduled.submit(f.id,{...cmd,company:'orgbravo'}),{status:403});
  await assert.rejects(f.scheduled.submit(f.id,{...cmd,members:[{...cmd.members[0],projectIds:[p1]},cmd.members[1]]}),{status:409});
  await assert.rejects(f.scheduled.submit(f.id,{...cmd,runAt:cmd.expiresAt}),{status:400});
  await assert.rejects(f.scheduled.submit(f.id,{...cmd,expiresAt:f.end+1}),{status:409});
  const [receipt,duplicate]=await Promise.all([f.scheduled.submit(f.id,cmd),f.scheduled.submit(f.id,{...cmd,members:[...cmd.members].reverse()})]);
  assert.deepEqual(duplicate,receipt);
  assert.equal(receipt.status,'scheduled');assert.equal(receipt.batch,null);
  assert.deepEqual(f.counts(),[1,0,0]);assert.equal(f.engine.need('s0').status,'running');
  await assert.rejects(f.scheduled.submit(f.id,{...cmd,runAt:cmd.runAt+1}),{status:409});
  await assert.rejects(f.scheduled.submit(f.id,{...cmd,requestKey:randomUUID()}),{status:409});
  const {runAt,...immediate}=cmd;
  await assert.rejects(f.stop.submit(f.id,immediate),{status:409});
  f.time.now=runAt-1;await f.scheduled.tick();assert.deepEqual(f.counts(),[1,0,0]);
  f.reopen();f.calls.length=0;
  assert.deepEqual(await f.scheduled.submit(f.id,cmd),receipt);
  assert.equal(f.calls.length,0,'原键回执无需重新访问目录');
  await Promise.all([f.due(cmd),f.scheduled.tick()]);
  const activated=f.scheduled.detail(f.id,cmd.requestKey);
  assert.equal(activated.status,'launched');assert.equal(activated.batch.requestKey,cmd.requestKey);
  assert.equal(activated.batch.verifiedStopped,false);assert.equal(activated.batch.status,'processing');
  assert.equal(f.scheduled.active(f.id),true);
  assert.ok(f.calls.length>0 && f.calls.every(ids=>ids.length===1 && ids[0]===first));
  assert.deepEqual(f.counts(),[1,1,0]);
  assert.equal(f.engine.need('s0').mode,'auto');assert.equal(f.engine.need('s1').status,'ending');
  assert.equal(f.stop.closeGrant(f.engine.need('s1')),null);
  const s=f.engine.need('s0');await f.stop.beforeWorker(s,f.engine.shutdown.signal);
  assert.equal(f.engine.executionPermission({sid:s.id,rev:s.revision,pid:p1,desired:0,source:'close'}).allowed,true);
  assert.equal(f.engine.executionPermission({sid:s.id,rev:s.revision,pid:projects[1][0],desired:0,source:'close'}).allowed,false);
  f.engine.queueClosing(s);const ops=()=>f.db.prepare('SELECT id,pid,status FROM operations ORDER BY pid').all();
  const original=ops();assert.deepEqual(original.map(o=>o.pid),[p1,p2]);
  f.reopen();await f.scheduled.tick();f.engine.queueClosing(f.engine.need('s0'));
  assert.deepEqual(ops(),original);assert.deepEqual(f.counts(),[1,1,2]);
});

test('未来新版排期按已存策略确定预约下界，预约登记可先于计划开播',async t=>{
  await t.test('默认从排期开播生效，到点再次拒绝旧版本留下的过早记录',async sub=>{
    const f=fixture(sub,{startsIn:30_000,policy:{}}),earliestAt=f.at+30_000;
    const view=await f.stop.preview(f.id),early=await f.form();
    assert.equal(view.scheduling.available,true);assert.equal(view.scheduling.earliestAt,earliestAt);
    await assert.rejects(f.scheduled.submit(f.id,{...early,runAt:earliestAt-1}),/早于本场关停授权起点/u);
    assert.deepEqual(f.counts(),[0,0,0]);
    await f.scheduled.submit(f.id,{...early,runAt:earliestAt});
    f.db.prepare(`UPDATE scheduled_plan_shutdowns SET run_at=?,next_at=?,payload=json_set(payload,'$.runAt',?) WHERE request_key=?`)
      .run(early.runAt,early.runAt,early.runAt,early.requestKey);
    await f.due(early);
    const historical=f.scheduled.detail(f.id,early.requestKey);
    assert.equal(historical.status,'invalidated');assert.match(historical.reason,/早于本场关停授权起点/u);
    assert.equal(historical.batch,null);

    const valid={...early,runAt:earliestAt,requestKey:randomUUID()};
    assert.equal((await f.scheduled.submit(f.id,valid)).status,'scheduled');
    f.time.now=earliestAt-1;await f.scheduled.tick();
    assert.deepEqual(f.counts(),[2,0,0]);
    await f.due(valid);
    const receipt=f.scheduled.detail(f.id,valid.requestKey);
    assert.equal(receipt.status,'launched');assert.equal(receipt.batch.at,earliestAt);
    const s=f.engine.need('s0');await f.stop.beforeWorker(s,f.engine.shutdown.signal);
    const op={sid:s.id,rev:s.revision,pid:p1,desired:0,source:'close'};
    assert.equal(f.engine.executionPermission(op).allowed,true);
    // A batch already activated by an older version can also carry an early runAt.
    f.db.prepare("UPDATE plan_shutdowns SET at=?,payload=json_set(payload,'$.runAt',?) WHERE id=?")
      .run(early.runAt,early.runAt,receipt.batch.id);
    assert.equal(f.scheduled.active(f.id),false);
    assert.match(f.engine.executionPermission(op).reason,/预约有效窗口/u);
    assert.equal(f.engine.executionPermission(op).allowed,false);
    assert.equal(f.stop.readOnly(s),true);
    assert.deepEqual(f.counts(),[2,1,0]);
  });

  await t.test('显式从策略确认生效，已确认时可在排期开始前执行',async sub=>{
    const f=fixture(sub,{startsIn:30_000,policy:{allowFrom:'confirmation'}}),cmd=await f.form();
    const view=await f.stop.preview(f.id);
    assert.equal(view.scheduling.earliestAt,f.at);
    assert.ok(cmd.runAt<Date.parse(getPlan(f.db,f.id).startsAt));
    await f.scheduled.submit(f.id,cmd);await f.due(cmd);
    const s=f.engine.need('s0');await f.stop.beforeWorker(s,f.engine.shutdown.signal);
    assert.equal(f.scheduled.detail(f.id,cmd.requestKey).status,'launched');
    assert.equal(f.engine.executionPermission({sid:s.id,rev:s.revision,pid:p1,desired:0,source:'close'}).allowed,true);
  });

  await t.test('确认早于本场托管窗口时仍受保存时刻约束',async sub=>{
    const f=fixture(sub,{startsIn:30_000,policy:{allowFrom:'confirmation'},confirmedIn:-120_000});
    const plan=getPlan(f.db,f.id),view=await f.stop.preview(f.id);
    assert.equal(view.scheduling.earliestAt,plan.captureFrom);
    assert.ok(view.scheduling.earliestAt<Date.parse(plan.startsAt));
  });

  await t.test('回拨后仍须达到原策略确认时刻，精确到毫秒',async sub=>{
    const f=fixture(sub,{startsIn:30_000,policy:{allowFrom:'confirmation'}});
    f.time.now=f.at-1000;
    const form=await f.form();
    await assert.rejects(f.scheduled.submit(f.id,{...form,runAt:f.at-1}),/早于本场关停授权起点/u);
    const atConfirmation={...form,runAt:f.at};
    assert.equal((await f.scheduled.submit(f.id,atConfirmation)).status,'scheduled');
    await f.due(atConfirmation);
    assert.equal(f.scheduled.detail(f.id,form.requestKey).status,'launched');
  });

  await t.test('未保存策略的旧托管预约按排期开播起算，即时关停延续原许可',async sub=>{
    const f=fixture(sub,{startsIn:30_000}),cmd=await f.form();
    const view=await f.stop.preview(f.id);
    assert.equal(view.scheduling.earliestAt,f.at+30_000);
    await assert.rejects(f.scheduled.submit(f.id,cmd),/早于本场关停授权起点/u);
    const {runAt,...immediate}=cmd,batch=await f.stop.submit(f.id,immediate);
    assert.equal(batch.status,'processing');
    const s=f.engine.need('s0');await f.stop.beforeWorker(s,f.engine.shutdown.signal);
    assert.equal(f.engine.executionPermission({sid:s.id,rev:s.revision,pid:p1,desired:0,source:'close'}).allowed,true);
  });
});

test('执行前再次核对排期、清单、授权、目录，并将软删除后的原预约留档',async t=>{
  const cases=[
    ['关闭 AI',f=>f.engine.planAI.apply(f.id,{expectedRevision:f.engine.planAI.detail(getPlan(f.db,f.id)).revision,mode:'observe'})],
    ['切分析',f=>f.db.prepare("UPDATE shows SET mode='suggest',revision=revision+1").run()],
    ['编辑排期',f=>{const p=getPlan(f.db,f.id);updatePlan(f.db,f.id,{...p,accountIds:[...p.accountIds].reverse()},f.time.now);}],
    ['账本清单变更',f=>{f.inventories.get(first).revision++;}],
    ['户归属失效',f=>{f.engine.checkAccounts=async()=>false;}],
    ['服务关闭',f=>{delete process.env[envKey];}],
    ['结束托管并删除',async f=>{
      f.engine.planAI.release(f.id);
      await f.engine.waitForRevokedSubmission();
      for (const sid of ['s0','s1']) f.engine.recordEnd(f.engine.need(sid),handedOff);
      deletePlan(f.db,f.id,{revision:getPlan(f.db,f.id).revision});
    }],
  ];
  for (const [name,change] of cases) await t.test(name,async sub=>{
    const f=fixture(sub),cmd=await f.form();await f.scheduled.submit(f.id,cmd);
    await change(f);await f.due(cmd);
    const result=f.scheduled.detail(f.id,cmd.requestKey);
    assert.equal(result.status,'invalidated');assert.equal(result.batch,null);
    assert.deepEqual(f.counts(),[1,0,0]);
    f.reopen();process.env[envKey]='1';await f.scheduled.tick();
    assert.deepEqual(f.scheduled.detail(f.id,cmd.requestKey),result);
  });
});

test('预约未到点时关闭 AI 或软删除，原键立即可查询失效且查询只读',async t=>{
  const f=fixture(t),cmd=await f.form();await f.scheduled.submit(f.id,cmd);
  f.time.now+=100;
  const expectedRevision=f.engine.planAI.detail(getPlan(f.db,f.id)).revision;
  f.engine.planAI.apply(f.id,{expectedRevision,mode:'observe'});
  const writes=()=>f.db.prepare('SELECT total_changes() AS n').get().n,lookups=f.calls.length;
  let changes=writes();
  const withdrawn=f.scheduled.detail(f.id,cmd.requestKey);
  assert.equal(withdrawn.status,'invalidated');assert.equal(withdrawn.batch,null);
  assert.deepEqual((await f.stop.preview(f.id)).scheduling.latest,{requestKey:cmd.requestKey,status:'invalidated'});
  assert.equal(writes(),changes);assert.equal(f.calls.length,lookups);

  await f.engine.waitForRevokedSubmission();
  for (const sid of ['s0','s1']) f.engine.recordEnd(f.engine.need(sid),handedOff);
  deletePlan(f.db,f.id,{revision:getPlan(f.db,f.id).revision});
  f.reopen();changes=writes();
  const removed=f.scheduled.detail(f.id,cmd.requestKey);
  assert.equal(removed.status,'invalidated');assert.equal(removed.requestKey,cmd.requestKey);
  assert.deepEqual(removed.members,cmd.members);assert.equal(removed.batch,null);
  assert.equal(writes(),changes);assert.equal(f.calls.length,lookups);
  assert.equal((await f.scheduled.revoke(f.id,cmd.requestKey,{})).status,'invalidated');
  await f.due(cmd);assert.deepEqual(f.counts(),[1,0,0]);
  assert.equal(f.calls.length,lookups);
});

test('旧预约未到点时修订排期，新确认可释放唯一预约槽且旧键保持冻结',async t=>{
  const f=fixture(t),cmd=await f.form();await f.scheduled.submit(f.id,cmd);
  f.time.now+=100;
  const plan=getPlan(f.db,f.id);
  updatePlan(f.db,f.id,{...plan,accountIds:[...plan.accountIds].reverse()},f.time.now);
  const lookups=f.calls.length,view=await f.stop.preview(f.id);
  assert.equal(view.scheduling.available,true);
  const old=await f.scheduled.submit(f.id,cmd);
  assert.equal(old.status,'invalidated');assert.equal(f.calls.length,lookups);
  const next={...await f.form(),runAt:cmd.runAt+1000};
  const storedStatus=key=>f.db.prepare('SELECT status FROM scheduled_plan_shutdowns WHERE request_key=?').get(key)?.status;
  f.db.exec("CREATE TRIGGER fail_new_schedule BEFORE INSERT ON scheduled_plan_shutdowns BEGIN SELECT RAISE(ABORT,'离线模拟预约写入失败'); END");
  await assert.rejects(f.scheduled.submit(f.id,next),/离线模拟预约写入失败/u);
  assert.equal(storedStatus(cmd.requestKey),'scheduled');assert.equal(storedStatus(next.requestKey),undefined);
  f.db.exec('DROP TRIGGER fail_new_schedule');
  const [fresh,replayed]=await Promise.all([f.scheduled.submit(f.id,next),f.scheduled.submit(f.id,next)]);
  assert.deepEqual(replayed,fresh);assert.equal(fresh.status,'scheduled');
  assert.deepEqual(f.scheduled.detail(f.id,cmd.requestKey).members,old.members);
  assert.equal(storedStatus(cmd.requestKey),'invalidated');
  const confirmedLookups=f.calls.length;
  await f.due(cmd);assert.deepEqual(f.counts(),[2,0,0]);assert.equal(f.calls.length,confirmedLookups);
  await f.due(next);assert.equal(f.scheduled.detail(f.id,next.requestKey).status,'launched');
  assert.deepEqual(f.counts(),[2,1,0]);
});

test('临时目录错误的重试最多到硬截止，重启遇到截止无额外归属读取',async t=>{
  const f=fixture(t),form=await f.form(),cmd={...form,expiresAt:form.runAt+1000};
  await f.scheduled.submit(f.id,cmd);
  f.engine.checkAccounts=async()=>{throw Object.assign(new Error('离线模拟短暂目录故障'),{status:503});};
  await f.due(cmd);
  const retry=f.scheduled.detail(f.id,cmd.requestKey);
  assert.equal(retry.status,'scheduled');assert.equal(retry.retryAt,cmd.expiresAt);
  f.reopen();f.calls.length=0;f.time.now=cmd.expiresAt-1;
  await f.scheduled.tick();assert.deepEqual(f.scheduled.detail(f.id,cmd.requestKey),retry);
  f.time.now=cmd.expiresAt;
  const writes=()=>f.db.prepare('SELECT total_changes() AS n').get().n,changes=writes();
  const expired=f.scheduled.detail(f.id,cmd.requestKey);
  assert.equal(expired.status,'expired');assert.equal(expired.retryAt,null);assert.equal(expired.batch,null);
  assert.equal(writes(),changes);
  await f.scheduled.tick();assert.deepEqual(f.scheduled.detail(f.id,cmd.requestKey),expired);
  assert.equal(f.calls.length,0);assert.deepEqual(f.counts(),[1,0,0]);
});

test('核对时钟回拨后保留原预约，不会在冻结的执行时刻前重试',async t=>{
  const f=fixture(t),cmd={...await f.form(),runAt:f.at+20_000};
  await f.scheduled.submit(f.id,cmd);
  f.engine.checkAccounts=async()=>{f.time.now=f.at;throw new Error('离线模拟目录故障和时钟回拨');};
  await f.due(cmd);
  const nextAt=()=>f.db.prepare('SELECT next_at FROM scheduled_plan_shutdowns WHERE request_key=?').get(cmd.requestKey).next_at;
  assert.equal(nextAt(),cmd.runAt);
  // An earlier build could already have persisted a retry before the frozen run time.
  f.db.prepare('UPDATE scheduled_plan_shutdowns SET next_at=? WHERE request_key=?').run(f.at+10_000,cmd.requestKey);
  f.reopen();f.calls.length=0;f.time.now=cmd.runAt-1;
  await f.scheduled.tick();
  const retry=f.scheduled.detail(f.id,cmd.requestKey);
  assert.equal(retry.status,'scheduled');assert.equal(retry.retryAt,cmd.runAt);assert.equal(f.calls.length,0);
  await f.due(cmd);assert.equal(f.scheduled.detail(f.id,cmd.requestKey).status,'launched');
});

test('纯人工交接与预约关停不能共用原键，换键后交接仍可重放',async t=>{
  const f=fixture(t),cmd=await f.form();await f.scheduled.submit(f.id,cmd);
  const at=f.time.now,handoff={requestKey:cmd.requestKey,expectedRevision:cmd.expectedRevision,keepReview:true};
  const closes=()=>f.db.prepare('SELECT count(*) AS n FROM plan_closes').get().n;
  await assert.rejects(f.stop.handoffs.handoff(f.id,handoff),{status:409});
  assert.equal(closes(),0);assert.equal(f.engine.need('s0').mode,'auto');
  await f.scheduled.revoke(f.id,cmd.requestKey,{});
  await assert.rejects(f.stop.handoffs.handoff(f.id,handoff),{status:409});
  const separate={...handoff,requestKey:randomUUID()};
  const result=await f.stop.handoffs.handoff(f.id,separate);
  assert.equal(result.close.at,at);assert.equal(result.close.requestKey,separate.requestKey);
  assert.deepEqual((await f.stop.handoffs.handoff(f.id,separate)).close,result.close);
  assert.equal(closes(),1);assert.equal(f.scheduled.detail(f.id,cmd.requestKey).status,'revoked');
});

test('到点目录检查中可以撤回原键，到点后过期也不会补执行',async t=>{
  const f=fixture(t),cmd=await f.form();await f.scheduled.submit(f.id,cmd);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  f.engine.checkAccounts=async()=>{entered.resolve();await release.promise;};
  const inFlight=f.due(cmd);
  try {
    await Promise.race([inFlight,entered.promise]);
    const withdrawn=await f.scheduled.revoke(f.id,cmd.requestKey,{});
    assert.equal(withdrawn.status,'revoked');assert.equal(withdrawn.batch,null);
    assert.deepEqual(await f.scheduled.revoke(f.id,cmd.requestKey,{}),withdrawn);
  } finally {release.resolve();await inFlight;}
  assert.deepEqual(f.counts(),[1,0,0]);
  f.reopen();const next={...await f.form(),runAt:f.time.now+1,expiresAt:f.end};await f.scheduled.submit(f.id,next);
  f.time.now=f.end;await f.scheduled.tick();
  assert.equal(f.scheduled.detail(f.id,next.requestKey).status,'expired');
  assert.deepEqual(f.counts(),[2,0,0]);
});

test('核对暂缺或写入后户失败时不转换任何权限，同键从 SQLite 重试',async t=>{
  const f=fixture(t),cmd=await f.form();await f.scheduled.submit(f.id,cmd);
  const frozen=f.inventories.get(first);f.inventories.delete(first);await f.due(cmd);
  const waiting=f.scheduled.detail(f.id,cmd.requestKey);
  assert.equal(waiting.status,'scheduled');assert.ok(waiting.retryAt>cmd.runAt);assert.equal(waiting.batch,null);
  assert.deepEqual(f.counts(),[1,0,0]);
  f.reopen();f.inventories.set(first,frozen);f.time.now=waiting.retryAt;
  f.db.exec(`CREATE TRIGGER fail_later_close BEFORE INSERT ON plan_shutdown_members WHEN NEW.account_id='${second}'
    BEGIN SELECT RAISE(ABORT,'离线模拟后户写入失败'); END`);
  await f.scheduled.tick();
  const retry=f.scheduled.detail(f.id,cmd.requestKey);
  assert.equal(retry.status,'scheduled');assert.ok(retry.retryAt>waiting.retryAt);
  assert.deepEqual(f.counts(),[1,0,0]);
  assert.deepEqual(['s0','s1'].map(id=>[f.engine.need(id).status,f.engine.need(id).revision]),[['running',1],['running',1]]);
  f.db.exec('DROP TRIGGER fail_later_close');f.time.now=retry.retryAt;
  await f.scheduled.tick();assert.equal(f.scheduled.detail(f.id,cmd.requestKey).status,'launched');
  assert.deepEqual(f.counts(),[1,1,0]);
  const revoked=await f.scheduled.revoke(f.id,cmd.requestKey,{});
  assert.equal(revoked.batch.verifiedStopped,false);assert.equal(revoked.batch.members[0].revocation,'revoked');
  assert.equal(f.scheduled.active(f.id),false);
  assert.equal(f.engine.need('s0').status,'ending');
});

test('Python 一次性提交许可就绪时关闭 AI，部分点击保留原键且重启后只回读',async t=>{
  const f=fixture(t);
  environment(t,{CODEX_HOME:join(f.root,'book-home'),OCEANENGINE_KNOWLEDGE_DB:join(f.root,'offline-knowledge.sqlite3')});
  const hardware=new Map([[p1,true],[p2,true]]),clicks=[],submitted=[];
  let afterReservation,breakReadback=true;
  function attach() {
    const book=ledger.forDashboard(f.db.location());f.engine.ledger=book;
    f.engine.platform={async setEnabled(request) {
      assert.equal(request.accountId,first);assert.equal(request.enabled,false);
      submitted.push(request);
      return setEnabled(request,{book:{...book,async reserveManaged(...args){
        const reserved=await book.reserveManaged(...args);if (reserved.proceed) await afterReservation?.(request);return reserved;
      }},useAccount:async(_scope,run)=>run(async(action,{projectId})=>{
        assert.equal(action,'read');
        if (breakReadback && clicks.some(c=>c.projectId===projectId)) throw new Error('离线模拟提交后页面断开');
        return {observed:hardware.get(projectId),disabled:false};
      },async({projectId},commit)=>{
        let clicked=false;
        await commit(()=>{clicks.push({key:request.key,projectId});hardware.set(projectId,false);clicked=true;},request.permissionSignal);
        return {clicked};
      })});
    }};
  }
  attach();for (const sid of ['s0','s1']) await f.engine.ledger.configure(f.engine.need(sid),f.engine.shutdown.signal);
  const cmd=await f.form();await f.scheduled.submit(f.id,cmd);await f.due(cmd);
  const step=()=>f.engine.browserStep(f.engine.shutdown.signal,f.engine.row('s0'));
  const op=pid=>f.db.prepare("SELECT * FROM operations WHERE sid='s0' AND pid=?").get(pid);
  await f.stop.beforeWorker(f.engine.need('s0'),f.engine.shutdown.signal);
  f.engine.queueClosing(f.engine.need('s0'));
  await step();await step();
  const unknown=op(p1);assert.equal(unknown.status,'uncertain');assert.equal(op(p2).status,'queued');
  assert.deepEqual(clicks,[{key:unknown.id,projectId:p1}]);
  assert.equal(f.scheduled.detail(f.id,cmd.requestKey).batch.verifiedStopped,false);
  breakReadback=false;f.reopen();attach();
  await f.stop.recheck(f.id,cmd.requestKey,{accountId:first,operationKey:unknown.id,queue:'switch'});
  await step();assert.equal(op(p1).status,'verified');assert.equal(op(p1).id,unknown.id);
  const verdict=()=>f.engine.executionPermission(op(p2)).allowed;
  assert.equal(verdict(),true);
  afterReservation=request=>{
    assert.equal(request.projectId,p2);
    const expectedRevision=f.engine.planAI.detail(getPlan(f.db,f.id)).revision;
    f.engine.planAI.apply(f.id,{expectedRevision,mode:'observe'});
    assert.equal(verdict(),false);
  };
  await step();assert.deepEqual(clicks,[{key:unknown.id,projectId:p1}]);
  const stopped=op(p2);assert.equal(stopped.status,'skipped');
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM operation_events WHERE operation_id=? AND phase='dispatched'").get(stopped.id).n,0);
  const response=f.scheduled.detail(f.id,cmd.requestKey);
  assert.equal(response.batch.verifiedStopped,false);
  const secondRequest=submitted.find(r=>r.key===stopped.id);
  const receipt=await f.engine.ledger.inspectManaged(ledger.closeRequest(secondRequest,true));
  assert.equal(receipt.dispatchedAt,null);assert.equal(receipt.status,'skipped');
});

test('HTTP 正常入口保留公司与 CSRF 边界，由服务 worker 到期登记原批次',async t=>{
  environment(t,{[envKey]:'1'});
  const root=mkdtempSync(join(tmpdir(),'scheduled-close-http-')),id=randomUUID(),at=Date.now(),end=at+120_000;
  const store=openDashboard(join(root,'companies',company),{company});
  try {
    seed(store.db,id,at,end);
    store.db.prepare('UPDATE settings SET shared_connection=1 WHERE id=1').run();
  } finally {store.close();}
  let app;
  t.after(async()=>{try {await app?.close();} finally {rmSync(root,{recursive:true,force:true});}});
  const accountReads=[];
  app=await serve({directory:root,port:0,includeHistory:false,worker:true,ai:{async status(){return {connected:false};},close(){}},
    reportClients:{[company]:{async listReportAccounts(){accountReads.push(true);return {advertisers:accounts.map(advertiserId=>({advertiserId}))};}}},
    ledger:{async inventory(s){return {accountId:s.accountId,revision:7,projectLimitsFen:Object.fromEntries(projects[accounts.indexOf(s.accountId)].map(pid=>[pid,{}]))};},
      async revokeManaged(scope){return {revokedThrough:scope.revision};},async closing(){return {revision:7};},
      async end(){return handedOff;}},platform:{async setEnabled(){return {status:'skipped',note:'离线夹具未提交'};},
      async verifyStopped(){throw new Error('离线夹具暂缺全部回读');}}});
  const call=async(path,{body,csrf,workspace=company}={})=>{
    const options=body===undefined?{}:{method:'POST',headers:{'content-type':'application/json',...(csrf && {'x-csrf-token':csrf})},body:JSON.stringify(body)};
    const res=await fetch(app.url+'/company/'+workspace+'/api/'+path,options);return {status:res.status,body:await res.json()};
  };
  const route='live-plans/'+id+'/',csrf=(await call('state?tokenOnly=1')).body.csrf;
  const preview=await call(route+'close-preview');assert.equal(preview.status,200);assert.equal(preview.body.scheduling.available,true);
  const requestKey=randomUUID(),runAt=Date.now()+2800,receiptPath=route+'close-schedules/'+requestKey;
  const body={requestKey,runAt,expiresAt:runAt+60_000,expectedRevision:preview.body.revision,digest:preview.body.digest,keepReview:false,
    members:[{accountId:first,intent:'close',projectIds:[p1,p2]},{accountId:second,intent:'handoff',projectIds:[]}]};
  assert.equal((await call(route+'close-schedule',{body})).status,403);
  assert.equal((await call(route+'close-schedule',{body:{...body,company:'orgbravo'},csrf})).status,403);
  const accepted=await call(route+'close-schedule',{body,csrf});
  assert.equal(accepted.status,200);assert.equal(accepted.body.status,'scheduled');assert.equal(accepted.body.batch,null);
  assert.equal((await call(receiptPath,{workspace:'orgbravo'})).status,404);
  assert.equal((await call(receiptPath+'?company=orgbravo')).status,400);
  let result;
  while (Date.now()<runAt+5000) {
    result=await call(receiptPath);
    if (result.body.status==='launched') break;
    await wait(100);
  }
  assert.equal(result?.body.status,'launched',JSON.stringify(result));
  assert.equal(result.body.batch.requestKey,requestKey);assert.equal(result.body.batch.verifiedStopped,false);
  assert.ok(accountReads.length>=2,'确认与到点均应实查目录');
  const live=await call('live-plans/'+id);
  const expectedRevision=live.body.plan.aiMode.revision;
  const list=await call('live-plans'),mode=await call(route+'mode'),analysis=await call(route+'mode?mode=suggest');
  for (const state of [live.body.plan.aiMode,list.body.plans.find(p=>p.id===id).aiMode,mode.body,analysis.body]) {
    assert.equal(state.scheduledClosing,true);assert.equal(state.partial,true);assert.equal(state.canConfigure,false);
    assert.equal(state.revision,expectedRevision);
  }
  const opening=await call(route+'opening');
  assert.equal(opening.status,200);assert.equal(opening.body.scheduledClosing,true);assert.equal(opening.body.modePartial,true);
  assert.ok(opening.body.blockers.some(blocker=>blocker.code==='handoff'));
  assert.ok(opening.body.blockers.every(blocker=>!blocker.reason.includes('关闭模式仅取数')));
  const denied=await call(route+'mode',{body:{mode:'suggest',expectedRevision,backgroundConsent:true},csrf});
  assert.equal(denied.status,409);assert.match(denied.body.error,/预约关停处理中/u);
  const off=await call(route+'mode',{body:{mode:'observe',expectedRevision},csrf});
  assert.equal(off.status,200,JSON.stringify(off));
  assert.notEqual((await call(route+'mode')).body.scheduledClosing,true);
  assert.notEqual((await call('live-plans/'+id)).body.plan.aiMode.scheduledClosing,true);
  const openingAfter=await call(route+'opening');assert.equal(openingAfter.status,200);
  assert.notEqual(openingAfter.body.scheduledClosing,true);
  assert.equal((await call(receiptPath+'/revoke',{body:{accountId:first},csrf})).status,400);
  assert.equal((await call(receiptPath+'/revoke',{body:{}})).status,403);
  const revoked=await call(receiptPath+'/revoke',{body:{},csrf});
  assert.equal(revoked.status,200);assert.equal(revoked.body.batch.members.find(m=>m.accountId===first).revocation,'revoked');
});
