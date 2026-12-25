import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDemo } from '../scripts/demo.mjs';
import { listOpenShadowPlans } from '../src/delivery/shadow.mjs';
import { enqueueJob } from '../src/runtime/jobs.mjs';
import { createSession, openStore, recordObservation } from '../src/runtime/store.mjs';
import { requestClose, runNext, work } from '../src/runtime/worker.mjs';

const now = Date.parse('2026-01-09T04:01:05Z');
const firstAccount = { accountId:'101', edition:'zhiqing' };
const secondAccount = { accountId:'102', edition:'zhiqing' };
const session = {
  id:'test-session', roomId:'test-room', anchor:'测试主播', timeZone:'Asia/Taipei',
  mode:'shadow', startedAtMs:now-65_000, budgetLimitFen:100_000, accounts:[firstAccount,secondAccount],
};
const sessionId = session.id;
const worker = { workerId:'test-worker', clock:()=>now };

function tempPath(t) {
  const dir = mkdtempSync(join(tmpdir(),'ad-foundation-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return join(dir,'test.sqlite');
}

function observation(account, spend) {
  return { sessionId,...account, sampleKey:'shared-sample', observedAt:new Date(now).toISOString(),
    raw:{ accountId:account.accountId, day:'2026-01-09', updated:'01-09 12:01更新', projects:[
      { id:'501', name:'本地样本', switchOn:true, spend, impr:200, clicks:10, pay:0, materialCount:0, materials:[] },
    ] },
  };
}

function enqueue(db,key,kind,payload = {}) {
  return enqueueJob(db,{sessionId,key,kind,payload,runAtMs:now});
}

test('整场回放在恢复后暂停指定模拟计划，支付去重且点击与付款对应不同话术',()=>{
  const result = runDemo();
  assert.equal(result.mode,'shadow');
  assert.deepEqual(result.first,['baseline']);
  assert.equal(result.recovered.filter(x=>x==='pause').length,1);
  assert.equal(result.orders.coverage,'recorded_events');
  assert.equal(result.orders.eventCount,2);
  assert.equal(result.orders.paidOrders,1);
  assert.deepEqual(result.click,{status:'matched',words:['今天讲两个用途']});
  assert.deepEqual(result.payment,{status:'matched',words:['现在演示第二个用途']});
  assert.deepEqual(result.openBeforeClose,['secondary']);
  assert.equal(result.openAfterClose,0);
  assert.equal(result.status,'closed');
});

test('拒绝已有其他业务表的库，保留应用标识、表和原数据',t=>{
  const path = tempPath(t);
  const foreign = new DatabaseSync(path);
  try {
    foreign.exec("CREATE TABLE orders(reference TEXT); INSERT INTO orders VALUES ('untouched')");
  } finally { foreign.close(); }
  assert.throws(()=>openStore(path),/数据库|新库/);
  const read = new DatabaseSync(path,{readOnly:true});
  try {
    assert.equal(read.prepare('PRAGMA application_id').get().application_id,0);
    assert.equal(read.prepare('SELECT reference FROM orders').get().reference,'untouched');
    assert.equal(read.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='sessions'").get().n,0);
  } finally { read.close(); }
});

test('报表连接只读，路径错误不会生成空库',t=>{
  const path = tempPath(t);
  assert.throws(()=>openStore(path,{readOnly:true}));
  assert.equal(existsSync(path),false);
  const setup = openStore(path);
  try {
    createSession(setup,session);
  } finally { setup.close(); }
  const reader = openStore(path,{readOnly:true});
  try {
    assert.equal(reader.prepare('SELECT mode FROM sessions WHERE id=?').get(sessionId).mode,'shadow');
    assert.throws(()=>reader.prepare("UPDATE sessions SET status='closed' WHERE id=?").run(sessionId),/readonly/i);
  } finally { reader.close(); }
});

test('同一场次与采样键可安全重放，内容冲突拒绝，同键同广告 ID 在不同户独立保存',()=>{
  const db = openStore(':memory:');
  const ingest = sample=>recordObservation(db,sample,{clock:()=>now});
  try {
    assert.equal(createSession(db,session).created,true);
    assert.equal(createSession(db,{...session,accounts:[secondAccount,firstAccount]}).created,false);
    assert.throws(()=>createSession(db,{...session,roomId:'another-room'}),/冲突/);
    assert.equal(ingest(observation(firstAccount,1)).created,true);
    assert.equal(ingest(observation(firstAccount,1)).created,false);
    assert.throws(()=>ingest(observation(firstAccount,3)),/冲突/);
    assert.ok(ingest(observation(secondAccount,2)).created);
    assert.throws(()=>ingest(observation({...firstAccount,accountId:'999'},3)),/本场/);
    assert.throws(()=>ingest({...observation(firstAccount,1),accountId:secondAccount.accountId}));
    const rows = db.prepare('SELECT account_id,spend_fen FROM observation_entities ORDER BY account_id').all();
    assert.deepEqual(rows.map(r=>[r.account_id,r.spend_fen]),[['101',100],['102',200]]);
  } finally { db.close(); }
});

test('请求收场后启动和评估任务被取代，51 个打开的模拟计划分批关闭，重启继续',t=>{
  const path = tempPath(t);
  let db = openStore(path);
  try {
    createSession(db,session);
    enqueue(db,'start','session.start');
    assert.equal(runNext(db,worker).state,'done');
    const template = {id:'template',revision:1,name:'本地测试模板'};
    for (let index=0; index<51; index++) {
      const payload = { ...firstAccount, planKey:'plan-'+index, template, budgetFen:1000, bidFen:200 };
      if (index===0) payload.policy = {refEntityId:'501',policyVersion:'v1',stopLossFen:100,maxAgeMs:180000};
      enqueue(db,'launch-'+index,'delivery.launch',payload);
      assert.equal(runNext(db,worker).outcome,'simulated');
    }
    assert.equal(listOpenShadowPlans(db,{sessionId,limit:100}).length,51);
    enqueue(db,'pending-start','session.start');
    recordObservation(db,observation(firstAccount,1),{clock:()=>now});
    const state = ()=>db.prepare('SELECT status FROM sessions WHERE id=?').get(sessionId).status;
    assert.throws(()=>requestClose(db,{sessionId,key:'close',requestedAtMs:now+1},worker),/时间/);
    assert.equal(state(),'running');
    const close = {sessionId,key:'close',requestedAtMs:now};
    assert.equal(requestClose(db,close,worker).created,true);
    assert.equal(requestClose(db,close,worker).created,false);
    assert.equal(state(),'closing');
    assert.equal(runNext(db,worker).state,'done');
    assert.equal(state(),'closing');
    assert.equal(listOpenShadowPlans(db,{sessionId,limit:100}).length,1);
    db.close();
    db = openStore(path);
    const resumed = runNext(db,{...worker,workerId:'replacement'});
    assert.equal(resumed.kind,'session.close');
    assert.equal(resumed.state,'done');
    assert.equal(state(),'closed');
    assert.equal(listOpenShadowPlans(db,{sessionId}).length,0);
    for (const kind of ['session.start','policy.evaluate']) {
      const superseded = runNext(db,worker);
      assert.equal(superseded.kind,kind);
      assert.equal(superseded.state,'done');
      assert.equal(superseded.outcome,'superseded');
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM policy_decisions').get().n,0);
    assert.equal(runNext(db,worker),null);
  } finally { db.close(); }
});

async function consumeWithCli(path) {
  const cli = fileURLToPath(new URL('../src/cli.mjs',import.meta.url));
  const child = spawn(process.execPath,[cli,'work',path],{stdio:['ignore','pipe','pipe']});
  const exited = once(child,'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data',chunk=>{stderr+=chunk;});
  const lines = createInterface({input:child.stdout});
  const timeout = setTimeout(()=>child.kill('SIGKILL'),8000);
  try {
    for await (const line of lines) {
      const result = JSON.parse(line);
      child.kill('SIGTERM');
      assert.deepEqual(await exited,[0,null],stderr);
      return result;
    }
    assert.fail('工作进程未返回任务结果 '+stderr);
  } finally {
    clearTimeout(timeout);
    lines.close();
    if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
    await exited;
  }
}

test('独立 CLI 工作进程消费持久任务，正常响应 SIGTERM，重启拾取停机期间到达的任务',async t=>{
  const path = tempPath(t);
  const db = openStore(path);
  try {
    createSession(db,session);
    const start = enqueueJob(db,{sessionId,key:'start',kind:'session.start',payload:{},runAtMs:Date.now()});
    const first = await consumeWithCli(path);
    assert.equal(first.id,start.id);
    assert.equal(first.state,'done');
    const close = requestClose(db,{sessionId,key:'close',requestedAtMs:Date.now()});
    const second = await consumeWithCli(path);
    assert.equal(second.id,close.id);
    assert.equal(second.state,'done');
    assert.equal(db.prepare('SELECT status FROM sessions WHERE id=?').get(sessionId).status,'closed');
    const attempts = db.prepare('SELECT attempt FROM jobs ORDER BY id').all();
    assert.deepEqual(attempts.map(j=>j.attempt),[1,1]);
  } finally { db.close(); }
});

test('已有 v2 库以写连接补充队列索引，保留任务与只读兼容', t => {
  const path = tempPath(t);
  let db = openStore(path);
  createSession(db,session);
  const first = enqueue(db,'start','session.start');
  db.exec('DROP INDEX jobs_due_by_class');
  db.close();
  db = openStore(path,{readOnly:true});
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='jobs_due_by_class'").get().n,0);
  } finally { db.close(); }
  db = openStore(path);
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='jobs_due_by_class'").get().n,1);
    assert.equal(runNext(db,worker).id,first.id);
  } finally { db.close(); }
});

test('工作进程跨写锁退避、释放后只执行一次，停止时恢复原连接超时', async t => {
  const path = tempPath(t);
  const writer = openStore(path);
  t.after(()=>writer.close());
  createSession(writer,session);
  const queued = enqueue(writer,'start','session.start');
  writer.exec('BEGIN IMMEDIATE');
  const reader = openStore(path);
  t.after(()=>reader.close());
  const controller = new AbortController();
  const probeTimeout = setTimeout(()=>controller.abort(),4000);
  let sawBusy = false;
  let finished;
  try {
    await work(reader,{
      signal:controller.signal,
      onResult(row) {
        if (row.state === 'database_busy') {
          sawBusy = true;
          writer.exec('ROLLBACK');
        } else {
          finished = row;
          controller.abort();
        }
      },
    });
  } finally {
    clearTimeout(probeTimeout);
    if (writer.isTransaction) writer.exec('ROLLBACK');
  }
  assert.equal(sawBusy,true);
  assert.equal(finished?.id,queued.id);
  assert.equal(finished?.state,'done');
  assert.equal(writer.prepare('SELECT attempt FROM jobs WHERE id=?').get(queued.id).attempt,1);
  assert.equal(reader.prepare('PRAGMA busy_timeout').get().timeout,5000);
});

test('写锁未释放仍能响应停止，永久 SQL 错误可见', async t => {
  const path = tempPath(t);
  const writer = openStore(path);
  const worker = openStore(path);
  t.after(()=>{worker.close();writer.close();});
  writer.exec('BEGIN IMMEDIATE');
  const controller = new AbortController();
  const before = Date.now();
  const timer = setTimeout(()=>controller.abort(),50);
  try {
    await work(worker,{signal:controller.signal});
    assert.ok(Date.now()-before < 2000,'退出不应等待默认的五秒锁超时');
  } finally {
    clearTimeout(timer);
    writer.exec('ROLLBACK');
  }
  writer.exec('DROP TABLE jobs');
  await assert.rejects(work(worker,{signal:new AbortController().signal}),/no such table/);
});
