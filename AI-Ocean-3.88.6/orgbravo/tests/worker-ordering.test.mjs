import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { applyShadowAction, listOpenShadowPlans } from '../src/delivery/shadow.mjs';
import { enqueueJob } from '../src/runtime/jobs.mjs';
import { createSession, openStore } from '../src/runtime/store.mjs';
import { requestClose, runNext, work } from '../src/runtime/worker.mjs';

const account={accountId:'101',edition:'legacy'};
const settings={...account,template:{id:'t',revision:1,name:'模拟模板'},bidFen:10,budgetFen:100};
const sessionId='sim';
const at=nowMs=>({workerId:'local-worker',clock:()=>nowMs});

function seed(t,path=':memory:') {
  const db=openStore(path);
  t.after(()=>db.close());
  createSession(db,{id:sessionId,roomId:'room',anchor:'主播',timeZone:'Asia/Taipei',
    mode:'shadow',startedAtMs:0,budgetLimitFen:20000,accounts:[account]});
  return db;
}

test('启动前已到期的计划持久等待，避免空转和重试，开播后按原排期执行',t=>{
  const db=seed(t);
  function launch(key,runAtMs) {
    return enqueueJob(db,{sessionId,kind:'delivery.launch',key,payload:{...settings,planKey:key},runAtMs,maxAttempts:1});
  }
  const early=launch('early',100);
  launch('future',500);
  assert.equal(runNext(db,at(100)).state,'waiting_start');
  assert.equal(runNext(db,at(499)),null);
  const waiting=db.prepare('SELECT state,attempt,scheduled_at_ms,available_at_ms FROM jobs WHERE id=?').get(early.id);
  assert.deepEqual({...waiting},{state:'waiting_start',attempt:0,scheduled_at_ms:100,available_at_ms:100});
  assert.equal(listOpenShadowPlans(db,{sessionId}).length,0);
  enqueueJob(db,{sessionId,kind:'session.start',key:'go',payload:{},runAtMs:400});
  assert.equal(runNext(db,at(400)).kind,'session.start');
  const activated=runNext(db,at(400));
  assert.deepEqual([activated.id,activated.state,activated.outcome],[early.id,'done','simulated']);
  assert.equal(runNext(db,at(499)),null);
  assert.equal(runNext(db,at(500)).outcome,'simulated');
  assert.equal(listOpenShadowPlans(db,{sessionId}).length,2);
});

test('准备期收场终止等待；迟到的开播和未来建投任务不能恢复投放',t=>{
  const db=seed(t);
  const early=enqueueJob(db,{sessionId,key:'early',kind:'delivery.launch',payload:{...settings,planKey:'p'},runAtMs:0});
  assert.equal(runNext(db,at(0)).state,'waiting_start');
  requestClose(db,{sessionId,key:'close',requestedAtMs:5},at(5));
  const waiting=db.prepare('SELECT state,attempt FROM jobs WHERE id=?').get(early.id);
  assert.deepEqual({...waiting},{state:'superseded',attempt:0});
  enqueueJob(db,{sessionId,key:'go',kind:'session.start',payload:{},runAtMs:10});
  enqueueJob(db,{sessionId,key:'future',kind:'delivery.launch',payload:{...settings,planKey:'later'},runAtMs:20});
  assert.equal(runNext(db,at(5)).kind,'session.close');
  assert.equal(runNext(db,at(10)).outcome,'superseded');
  assert.equal(runNext(db,at(20)).outcome,'superseded');
  assert.equal(runNext(db,at(21)),null);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM shadow_plans').get().count,0);
});

test('收场外部键 close-1 与首个任务 51 个模拟计划的内部续作分开重放',t=>{
  const db=seed(t);
  db.exec("UPDATE sessions SET status='running' WHERE id='sim'");
  for (let i=0;i<51;i++) {
    const planKey='p'+i;
    applyShadowAction(db,{sessionId,...settings,action:'create',planKey,key:'make-'+i},{nowMs:1});
    applyShadowAction(db,{sessionId,...account,action:'set_enabled',expected:false,value:true,
      planKey,key:'on-'+i},{nowMs:1});
  }
  assert.equal(listOpenShadowPlans(db,{sessionId,limit:100}).length,51);
  const close={sessionId,key:'close-1',requestedAtMs:100};
  const job=requestClose(db,close,at(100));
  assert.deepEqual(job,{id:1,created:true});
  assert.equal(runNext(db,at(100)).state,'done');
  assert.equal(listOpenShadowPlans(db,{sessionId}).length,1);
  assert.equal(requestClose(db,close,at(100)).created,false);
  assert.equal(runNext(db,at(100)).state,'done');
  assert.equal(listOpenShadowPlans(db,{sessionId}).length,0);
  assert.equal(db.prepare('SELECT status FROM sessions').get().status,'closed');
  const continuations=db.prepare('SELECT namespace,state FROM jobs WHERE job_key=? ORDER BY id').all('close-1');
  assert.deepEqual(continuations.map(x=>[x.namespace,x.state]),[['external','done'],['system','done']]);
  assert.equal(runNext(db,at(101)),null);
});

test('另一连接在领取与执行间竞争写锁，关停 worker 并重开后首次任务不会成为死信',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'local-worker-race-'));
  const path=join(directory,'jobs.sqlite'),db=seed(t,path),other=openStore(path);
  t.after(()=>{other.close();rmSync(directory,{recursive:true,force:true});});
  other.exec('PRAGMA busy_timeout=0');
  const job=enqueueJob(db,{sessionId,kind:'session.start',key:'one-attempt',payload:{},runAtMs:0,maxAttempts:1});
  let attemptsToLock=0;
  const competing={
    get isTransaction(){return db.isTransaction;},
    exec(sql){return db.exec(sql);},
    prepare(sql){
      const query=db.prepare(sql);
      if (!sql.includes('RETURNING id, session_id')) return query;
      return {get(...params){
        const row=query.get(...params);
        if (row) {
          attemptsToLock++;
          try {other.exec('BEGIN IMMEDIATE');}
          catch (error) {assert.equal(error.errcode & 255,5);}
        }
        return row;
      }};
    },
  };
  const stop=new AbortController();
  await work(competing,{signal:AbortSignal.any([stop.signal,AbortSignal.timeout(3_000)]),onResult(){
    if (other.isTransaction) other.exec('ROLLBACK');
    stop.abort();
  }});
  assert.equal(attemptsToLock,1);
  const restarted=openStore(path);
  try {
    runNext(restarted,at(Date.now()+60_000));
    const row=restarted.prepare('SELECT state,attempt FROM jobs WHERE id=?').get(job.id);
    assert.deepEqual({...row},{state:'done',attempt:1});
    assert.equal(restarted.prepare('SELECT status FROM sessions WHERE id=?').get(sessionId).status,'running');
  } finally {restarted.close();}
});

test('另一个连接完成首次建库时，两次启动都识别为同一个本地库',t=>{
  const directory=mkdtempSync(join(tmpdir(),'local-store-race-')),path=join(directory,'store.sqlite');
  let first,second,interleaved=false;
  t.after(()=>{first?.close();second?.close();rmSync(directory,{recursive:true,force:true});});
  const prepare=DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,'prepare',function(sql){
    const statement=prepare.call(this,sql);
    if (interleaved || (sql!=='PRAGMA application_id' && !sql.includes('FROM pragma_application_id'))) return statement;
    return {get(...params){
      const row=statement.get(...params);
      if ((row.app??row.application_id)===0) {
        interleaved=true;
        second=openStore(path);
        createSession(second,{id:sessionId,roomId:'room',anchor:'主播',timeZone:'UTC',mode:'readonly',startedAtMs:0,accounts:[account]});
      }
      return row;
    }};
  });
  first=openStore(path);
  assert.equal(interleaved,true);
  assert.equal(first.prepare('PRAGMA user_version').get().user_version,2);
  assert.equal(first.prepare('SELECT count(*) AS n FROM sessions WHERE id=?').get(sessionId).n,1);
});

test('未标记的外部库仍拒绝打开，名称以 sqlite 开头的业务表也会保留',t=>{
  const directory=mkdtempSync(join(tmpdir(),'foreign-store-')),path=join(directory,'foreign.sqlite');
  const foreign=new DatabaseSync(path);
  t.after(()=>{foreign.close();rmSync(directory,{recursive:true,force:true});});
  foreign.exec("CREATE TABLE sqliteBooks (name TEXT); INSERT INTO sqliteBooks VALUES ('外部记录');");
  assert.throws(()=>{openStore(path).close();},/请选择本项目兼容版本的数据库或新库/);
  assert.equal(foreign.prepare('PRAGMA application_id').get().application_id,0);
  assert.equal(foreign.prepare('PRAGMA user_version').get().user_version,0);
  assert.equal(foreign.prepare('SELECT name FROM sqliteBooks').get().name,'外部记录');
});
