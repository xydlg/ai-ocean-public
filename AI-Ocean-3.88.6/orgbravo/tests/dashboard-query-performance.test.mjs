import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {listPlans,savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const minute=60_000, at=Date.parse('2026-12-05T00:00:00+08:00');
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'overview-window-'));
  const store=openDashboard(dir,{company:'orgalpha'}), {db}=store;
  t.after(()=>{try {store.close();} finally {rmSync(dir,{recursive:true,force:true});}});
  function add(account,start,end,options={}) {
    return savePlan(db,{id:randomUUID(),anchor:'测试主播',douyinId:'合成排期',accountIds:[account],
      startsAt:new Date(start).toISOString(),endsAt:new Date(end).toISOString(),...options},at-10*minute);
  }
  const ids=now=>listPlans(db,null,{overviewAt:now}).plans.map(plan=>plan.id);
  return {db,add,ids};
}

test('北京午夜令昨日开关回执失效，同户新排期立即终止上一场的推测延播优先级',t=>{
  const {db,add,ids}=fixture(t);
  const ended=add('1',at-5*minute,at-minute);
  const near=add('2',at+2*minute,at+10*minute);
  const far=add('3',at+3*minute,at+12*minute,{capturePolicy:'enabledAds'});
  db.prepare(`INSERT INTO plan_ad_checks(slot_id,auth_generation,checked_at,observation)
    SELECT slot_id,0,?,'{"status":"enabled"}' FROM plan_account_slots WHERE plan_id=?`).run(at-1,far.id);
  db.prepare(`INSERT INTO plan_ad_activity(slot_id,auth_generation,round_at,read_at,phase,observation,watch_until,
    recovery_until,live_from,live_until) SELECT slot_id,0,?,?,'extended','{}',0,0,?,? FROM plan_account_slots WHERE plan_id=?`)
    .run(at-1000,at-1000,at-1000,at+minute,ended.id);
  assert.deepEqual(ids(at-1),[ended.id,far.id,near.id]);
  assert.deepEqual(ids(at),[ended.id,near.id,far.id]);
  const next=add('1',at+minute,at+10*minute);
  assert.deepEqual(ids(at),[next.id,near.id,far.id]);
});

test('总览超过一页按开场顺序截断，同时开场时按创建顺序截断',t=>{
  const {add,ids}=fixture(t);
  const active=[];
  for (let i=0;i<51;i++) active.push(add(String(i+1),at-(51-i)*minute,at+(51-i)*minute).id);
  assert.deepEqual(ids(at),active.slice(0,50));
  assert.deepEqual(ids(at-60*minute),active.slice(0,50));
  const tied=[];
  for (let i=0;i<51;i++) tied.push(add(String(999-i),at+90*minute,at+100*minute).id);
  assert.deepEqual(ids(at+60*minute),tied.slice(0,50));
});

test('旧库重开后按实际时区排序，已删除或无有效户的行不占名额，手动排期保留',t=>{
  const dir=mkdtempSync(join(tmpdir(),'overview-upgrade-'));
  let store=openDashboard(dir);
  t.after(()=>{try {store.close();} finally {rmSync(dir,{recursive:true,force:true});}});
  store.db.exec('DROP INDEX delivery_plans_start_ms; DROP INDEX delivery_plans_end_ms');
  const insert=store.db.prepare('INSERT INTO delivery_plans(id,config) VALUES(?,?)');
  function legacy(startsAt,endsAt,extra={}) {
    const id=randomUUID();
    insert.run(id,JSON.stringify({id,startsAt,endsAt,accountIds:['1','2'],autoCollect:false,...extra}));
    return id;
  }
  const live=legacy('2026-12-04T23:30:00+08:00','2026-12-05T00:30:00+08:00');
  const near=legacy('2026-12-05T01:00:00+08:00','2026-12-05T02:00:00+08:00');
  const far=legacy('2026-12-04T18:30:00Z','2026-12-04T19:30:00Z');
  // A saved opt-out wins over an old scheduler job and its recent receipt.
  store.db.prepare(`INSERT INTO plan_capture_jobs(plan_id,account_id,next_at,ends_at)
    SELECT plan_id,account_id,?,ends_at FROM plan_account_slots WHERE plan_id=?`).run(at,far);
  store.db.prepare(`INSERT INTO plan_ad_checks(slot_id,auth_generation,checked_at,observation)
    SELECT slot_id,0,?,'{"status":"enabled"}' FROM plan_account_slots WHERE plan_id=?`).run(at,far);
  legacy('now','2026-12-04T19:30:00Z');
  legacy('2026-12-05T00:15:00+08:00','2026-12-05T02:00:00+08:00',{accountIds:[]});
  legacy('2026-12-05T00:15:00+08:00','2026-12-05T02:00:00+08:00',{deletedAt:at-1});
  store.close();store=openDashboard(dir);
  const result=listPlans(store.db,null,{overviewAt:at});
  assert.deepEqual(result.plans.map(p=>p.id),[live,near,far]);
  assert.ok(result.plans.every(p=>p.autoCollect===false));
});

test('排期换算 UTC 后只接受 SQLite 可保存的年份，两端的最后一毫秒仍有准确的槽位和任务',t=>{
  const {db}=fixture(t);
  const input=(startsAt,endsAt)=>({id:randomUUID(),anchor:'测试主播',douyinId:'合成排期',accountIds:['1'],startsAt,endsAt});
  for (const plan of [input('0000-01-01T00:59:59.999+01:00','0000-01-01T01:00:00+01:00'),
    input('9999-12-31T21:59:59.999-02:00','9999-12-31T22:00:00-02:00'),
    input('9999-12-31T22:00:00-02:00','9999-12-31T23:00:00-02:00')]) {
    assert.throws(()=>savePlan(db,plan),/UTC.*0000.*9999/);
  }
  for (const table of ['delivery_plans','plan_account_slots','plan_capture_jobs']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM '+table).get().n,0);
  }
  for (const plan of [input('0000-01-01T08:00:00+08:00','0000-01-01T08:00:00.001+08:00'),
    input('9999-12-31T18:59:59.998-05:00','9999-12-31T18:59:59.999-05:00')]) {
    savePlan(db,plan);
    const rows=db.prepare(`SELECT s.starts_at,s.ends_at,j.next_at,j.ends_at AS job_end
      FROM plan_account_slots s JOIN plan_capture_jobs j USING(plan_id,account_id) WHERE plan_id=?`).all(plan.id);
    const start=Date.parse(plan.startsAt),end=Date.parse(plan.endsAt);
    assert.deepEqual(rows.map(row=>({...row})),[{starts_at:start,ends_at:end,next_at:start,job_end:end}]);
  }
});

test('总览合并宽偏移旧排期时保留真实开场与结束边界，并在同刻跨来源按创建序取前 50',t=>{
  const {db,add,ids}=fixture(t);
  const insert=db.prepare('INSERT INTO delivery_plans(id,config) VALUES(?,?)');
  function legacy(start,end,offset,extra={}) {
    const time=value=>new Date(value+offset*3600000).toISOString().slice(0,-1)+(offset>0?'+':'-')+Math.abs(offset)+':00';
    const id=randomUUID();
    insert.run(id,JSON.stringify({id,anchor:'旧主播',accountIds:['01'],startsAt:time(start),endsAt:time(end),...extra}));
    return id;
  }
  const ended=legacy(at-2*minute,at,15);
  const live=legacy(at-minute,at+minute,-15);
  const near=add('10',at+minute,at+3*minute).id;
  legacy(at-5*minute,at+minute,15,{deletedAt:at-1});
  legacy(at-5*minute,at+minute,15,{accountIds:[]});
  const future=[];
  for (let i=0;i<85;i++) future.push(i%3===0?add('11',at+2*minute,at+4*minute).id:
    legacy(at+2*minute,at+4*minute,i%2?15:-15));
  assert.deepEqual(ids(at-1),[ended,live,near,...future].slice(0,50));
  assert.deepEqual(ids(at),[live,near,...future].slice(0,50));
  assert.deepEqual(ids(at+minute),[near,...future].slice(0,50));
  assert.deepEqual(ids(at+2*minute),[near,...future].slice(0,50));
  assert.deepEqual(ids(at+4*minute),[]);
});
