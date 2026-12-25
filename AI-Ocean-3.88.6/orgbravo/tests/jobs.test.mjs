import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { jobsSchema, enqueueJob, enqueueSystemJob, claimJob, finishJob, failJob,
  releaseBusyClaim, releaseStartWaiters, waitForSessionStart } from '../src/runtime/jobs.mjs';

function queue(t) {
  const temp = mkdtempSync(join(tmpdir(), 'ad-jobs-'));
  const connections = new Set();
  const open = () => {
    const db = new DatabaseSync(join(temp,'queue.db'));
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000;');
    connections.add(db);
    return db;
  };
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(temp, { recursive:true, force:true });
  });
  const db = open();
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE sessions(id TEXT PRIMARY KEY);
    INSERT INTO sessions VALUES ('s1'),('s2');` + jobsSchema);
  return { db, open, path:join(temp,'queue.db') };
}

const task = { sessionId:'s1',key:'observed-01',kind:'observe',payload:{actor:'A', ids:['001','002']},runAtMs:10 };
const claim = (db, workerId, nowMs) => claimJob(db, { workerId,nowMs,leaseMs:10 });

test('同场相同内容只入队一次，冲突拒绝，场次隔离保留', t => {
  const { db, open } = queue(t), other = open();
  const first = enqueueJob(db,task);
  assert.equal(first.created,true);
  assert.deepEqual(enqueueJob(other,{ ...task,payload:{ids:['001','002'],actor:'A'} }),{...first,created:false});
  for (const change of [{payload:{ids:['002','001'],actor:'A'}},{kind:'create'},{runAtMs:11},{maxAttempts:9}]) {
    assert.throws(() => enqueueJob(db,{...task,...change}), /任务键/);
  }
  assert.throws(() => enqueueJob(db,{...task,payload:{ids:[undefined]}}), /JSON/);
  assert.throws(() => enqueueJob(db,{...task,sessionId:'missing'}), /FOREIGN KEY/);
  assert.notEqual(enqueueJob(other,{...task,sessionId:'s2'}).id, first.id);
  assert.equal(claim(db,'A',9),null);
  const taken = claim(db,'A',10);
  assert.deepEqual(taken.payload, task.payload);
  assert.throws(() => finishJob(other,{...taken,sessionId:'s2',nowMs:11}), {code:'LEASE_LOST'});
  assert.equal(finishJob(db,{...taken,nowMs:11}), true);
  assert.equal(claim(other,'B',11).sessionId,'s2');
});

test('进程重启后接手到期任务，过期持有者的本地副作用随完成失败一起回滚', t => {
  const { db, open } = queue(t);
  enqueueJob(db,task);
  db.exec('CREATE TABLE observed(unit TEXT PRIMARY KEY)');
  const a = claim(db,'A',10);
  db.close();
  const recovered = open(), previous = open();
  assert.equal(claim(recovered,'B',19),null);
  assert.throws(() => finishJob(previous,{...a,nowMs:20}), {code:'LEASE_LOST'});
  const b = claim(recovered,'B',20);
  assert.equal(b.attempt,2);
  assert.equal(a.id,b.id);
  assert.notEqual(a.leaseToken,b.leaseToken);
  previous.exec("BEGIN IMMEDIATE; INSERT INTO observed VALUES('stale')");
  assert.throws(() => finishJob(previous,{...a,nowMs:21}), {code:'LEASE_LOST'});
  previous.exec('ROLLBACK');
  recovered.exec("BEGIN IMMEDIATE; INSERT INTO observed VALUES('verified')");
  finishJob(recovered,{...b,nowMs:21});
  recovered.exec('COMMIT');
  assert.deepEqual(recovered.prepare('SELECT unit FROM observed').all().map(r=>r.unit),['verified']);
  assert.equal(claim(previous,'A',31),null);
  assert.equal(enqueueJob(previous,task).created,false);
});

test('显式失败按退避重新领取，最后一次异常退出会转为死信', t => {
  const { db } = queue(t);
  const {id} = enqueueJob(db, task);
  const a = claim(db,'a',10);
  assert.equal(failJob(db,{...a,nowMs:11,backoffMs:5,error:'源暂不可用'}),'queued');
  assert.equal(claim(db,'b',15),null);
  const b = claim(db,'b',16);
  assert.equal(failJob(db,{...b,nowMs:17,backoffMs:5,error:'再次超时'}),'queued');
  assert.equal(claim(db,'b',26),null);
  const c = claim(db,'c',27);
  assert.equal(c.attempt,3);
  assert.equal(claim(db,'d',37),null);
  const dead = db.prepare('SELECT state, attempt FROM jobs WHERE id=?').get(id);
  assert.equal(dead.state, 'dead');
  assert.equal(dead.attempt, 3);
  assert.throws(() => failJob(db,{...c,nowMs:38,error:'旧持有者'}), {code:'LEASE_LOST'});
  enqueueJob(db,{...task,key:'new',maxAttempts:1});
  const final = claim(db,'b',38);
  assert.equal(failJob(db,{...final,nowMs:39,error:'无法继续'}),'dead');
});

test('就绪任务及最后一次过期回收按到期索引查找', t => {
  const {db} = queue(t);
  for (const [predicate,name] of [
    ["state IN ('queued','running') AND attempt<max_attempts",'jobs_due'],
    ["state='running' AND attempt=max_attempts",'jobs_exhausted'],
    ["(kind='session.close')=1 AND state IN ('queued','running') AND attempt<max_attempts",'jobs_due_by_class'],
    ["(kind='session.close')=0 AND state IN ('queued','running') AND attempt<max_attempts",'jobs_due_by_class'],
  ]) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM jobs WHERE ${predicate}
      AND available_at_ms<=? ORDER BY available_at_ms,id LIMIT 1`).all(1);
    assert.ok(plan.some(r=>r.detail.includes('SEARCH') && r.detail.includes(name)),JSON.stringify(plan));
    assert.ok(plan.every(r=>!r.detail.includes('TEMP B-TREE')));
  }
  const waiting = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM jobs WHERE session_id=? AND state='waiting_start'").all('s1');
  assert.ok(waiting.some(r=>r.detail.includes('SEARCH') && r.detail.includes('jobs_waiting_start')));
});

test('系统任务的幂等键与外部输入隔离，挂起也必须持有当前有效租约', t => {
  const {db,open}=queue(t);
  const system=enqueueSystemJob(db,task);
  const external=enqueueJob(db,{...task,namespace:'system',kind:'external-request'});
  assert.notEqual(system.id,external.id);
  assert.equal(enqueueJob(db,{...task,kind:'external-request'}).created,false);
  assert.equal(enqueueSystemJob(db,task).created,false);
  const holder=claim(db,'worker',10);
  assert.throws(()=>waitForSessionStart(db,{...holder,nowMs:20}),{code:'LEASE_LOST'});
  waitForSessionStart(db,{...holder,nowMs:19});
  assert.throws(()=>finishJob(db,{...holder,nowMs:19}),{code:'LEASE_LOST'});
  const resumed=open();
  assert.equal(releaseStartWaiters(resumed,'s2'),0);
  assert.equal(releaseStartWaiters(resumed,'s1'),1);
  const next=claim(resumed,'replacement',20);
  assert.equal(next.id,system.id);
  assert.equal(next.attempt,1);
  assert.notEqual(next.leaseToken,holder.leaseToken);
});

test('独立 worker 并发竞争同一数据库，每个任务只被一个持有者领取', async t => {
  const {db, path} = queue(t);
  db.exec('BEGIN IMMEDIATE');
  for (let i=0; i<100; i++) enqueueJob(db,{...task,key:String(i)});
  db.exec('COMMIT');
  const moduleUrl = new URL('../src/runtime/jobs.mjs', import.meta.url).href;
  const program = `
    import {workerData, parentPort} from 'node:worker_threads';
    import {DatabaseSync} from 'node:sqlite';
    import {claimJob, finishJob} from ${JSON.stringify(moduleUrl)};
    const db=new DatabaseSync(workerData.path);
    db.exec('PRAGMA busy_timeout=3000');
    const barrier=new Int32Array(workerData.barrier);
    if (Atomics.add(barrier,0,1)===0) Atomics.wait(barrier,0,1,1000);
    else Atomics.notify(barrier,0);
    const ids=[];
    let job;
    while ((job=claimJob(db,{workerId:workerData.name, nowMs:10, leaseMs:100}))) {
      finishJob(db,{...job,nowMs:11});
      ids.push(job.id);
    }
    db.close();
    parentPort.postMessage(ids);
  `;
  const barrier = new SharedArrayBuffer(4);
  const run = name => new Promise((resolve,reject) => {
    const worker = new Worker(new URL('data:text/javascript,'+encodeURIComponent(program)),{workerData:{name,path,barrier}});
    worker.once('message',resolve);
    worker.once('error',reject);
  });
  const completed = (await Promise.all([run('A'),run('B')])).flat();
  assert.equal(completed.length,100);
  assert.equal(new Set(completed).size,100);
});

test('到期收场优先，连续关停期间普通任务仍按到期先后推进', t => {
  const {db} = queue(t);
  const normal = enqueueJob(db,task);
  const later = enqueueJob(db,{...task,key:'next',runAtMs:12});
  for (let i=0;i<20;i++) {
    enqueueSystemJob(db,{...task,key:'close-'+i,kind:'session.close',payload:{},runAtMs:20});
  }
  const take = nowMs => {
    const job = claim(db,'worker',nowMs);
    finishJob(db,{...job,nowMs});
    return job;
  };
  assert.equal(take(10).id,normal.id);
  const first = take(20);
  assert.equal(first.key,'close-0');
  const batch = Array.from({length:8},()=>take(20));
  assert.equal(batch.at(-1).id,later.id);
  assert.ok(batch.slice(0,-1).every(job=>job.kind==='session.close'));
  assert.equal(take(20).key,'close-8');
});

test('锁争用后归还领取不消耗尝试，旧租约无法修改新持有者', t => {
  const {db} = queue(t);
  enqueueJob(db,{...task,maxAttempts:2});
  const before = claim(db,'first',10);
  releaseBusyClaim(db,before);
  const again = claim(db,'replacement',11);
  assert.equal(again.attempt,1);
  releaseBusyClaim(db,before);
  assert.equal(claim(db,'other',12),null);
  finishJob(db,{...again,nowMs:12});
});
