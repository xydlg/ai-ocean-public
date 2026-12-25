import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {activityWindows} from '../src/dashboard/activity-windows.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {transaction} from '../src/runtime/store.mjs';

// One archived two-hour show per day, with the same 50 accounts and expired
// monitoring and recovery windows. Measure the company scheduler's idle poll.
const days=365, accounts=Array.from({length:50},(_,i)=>String(10000+i));
const dayMs=86_400_000, at=Date.parse('2026-12-05T12:00:00+08:00');
const warmup=5, samples=31;
async function measure(work) {
  const times=[];
  for (let i=0;i<warmup+samples;i++) {
    const start=performance.now();
    await work();
    if (i>=warmup) times.push(performance.now()-start);
  }
  times.sort((a,b)=>a-b);
  return {p50Ms:times[Math.ceil(samples*0.5)-1],p95Ms:times[Math.ceil(samples*0.95)-1]};
}

const dir=mkdtempSync(join(tmpdir(),'ocean-dashboard-bench-'));
let store, scheduler;
try {
  store=openDashboard(dir,{company:'orgalpha'});
  const {db}=store;
  transaction(db,()=>{
    const insert=db.prepare('INSERT INTO delivery_plans(id,config) VALUES (?,?)');
    for (let i=0;i<days;i++) {
      const id='00000000-0000-4000-8000-'+String(i).padStart(12,'0');
      const start=at-(days-i)*dayMs;
      insert.run(id,JSON.stringify({id,anchor:'基准',douyinId:'合成',accountIds:accounts,
        startsAt:new Date(start).toISOString(),endsAt:new Date(start+7_200_000).toISOString()}));
    }
    db.exec(`INSERT INTO plan_capture_jobs(plan_id,account_id,ends_at)
      SELECT plan_id,account_id,ends_at FROM plan_account_slots;
      INSERT INTO plan_ad_activity(slot_id,auth_generation,round_at,read_at,phase,observation,watch_until,recovery_until)
      SELECT slot_id,0,ends_at,ends_at,'scheduled','{}',ends_at+180000,ends_at+7200000 FROM plan_account_slots`);
  });
  const archivedSlots=db.prepare('SELECT count(*) AS n FROM plan_ad_activity').get().n;
  assert.equal(archivedSlots,days*accounts.length);
  const windows=activityWindows(db);
  let externalCalls=0;
  const unexpectedRead=()=>{externalCalls++;throw new Error('空闲基准意外发起采集');};
  scheduler=planCapture(db,{readAdSwitches:unexpectedRead},unexpectedRead,()=>at);
  const idleProbe=await measure(()=>assert.equal(windows.dueProbe(at),undefined));
  const idleApiTick=await measure(()=>scheduler.tick());
  assert.equal(externalCalls,0);
  console.log(JSON.stringify({node:process.version,sqlite:db.prepare('SELECT sqlite_version() AS v').get().v,
    days,accounts:accounts.length,archivedSlots,warmup,samples,idleProbe,idleApiTick,externalCalls},null,2));
} finally {
  try {await scheduler?.close(); store?.close();}
  finally {rmSync(dir,{recursive:true,force:true});}
}
