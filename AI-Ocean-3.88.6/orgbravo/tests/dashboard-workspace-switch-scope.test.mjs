import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

test('公司目录在执行前失效：新指令已跳过，曾进入平台的原键回读保持待核',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-scope-switch-'));
  const company='orgbravo',accountId='00010001',now=Date.now(),operations=['12341','12342'];
  const fail=t.mock.fn(()=>{throw new Error('不得调用模拟平台、账本或模型');});
  const platform={capture:fail,captureInventory:fail,setEnabled:fail,verifyStopped:fail};
  const ai={status:async()=>({connected:false}),analyze:fail,close(){}};
  const ledger={record:fail,configure:fail,end:fail};
  let app;
  t.after(async()=>{try {await app?.close();} finally {await rm(directory,{recursive:true,force:true});}});
  const seed=openDashboard(join(directory,'companies',company),{company});
  const plan=savePlan(seed.db,{id:randomUUID(),anchor:'回读验收',douyinId:'offline',accountIds:[accountId],autoCollect:false,
    startsAt:new Date(now-60_000).toISOString(),endsAt:new Date(now+300_000).toISOString()});
  const desk=new Dashboard({db:seed.db,ai,ledger,platform});
  const {sessionId}=desk.start({planId:plan.id,mode:'observe',anchor:plan.anchor,goal:'复核指令收据',accountId,
    timeZone:'Asia/Shanghai',intervalSec:60,projectIds:operations,allowEnable:false,allowPause:true});
  const [fresh,replay]=operations.map(projectId=>desk.manual({sessionId,projectId,enabled:false,expected:true,key:randomUUID()}).id);
  const db=seed.db;
  // The first command is still queued. The other was in flight at the crash.
  db.prepare("UPDATE operations SET status='running' WHERE id=?").run(replay);
  db.prepare('UPDATE shows SET applied=revision,next_at=? WHERE id=?').run(now+200_000,sessionId);
  await desk.stopWorker();
  seed.close();
  const accounts=t.mock.fn(async()=>{throw Object.assign(new Error('目录离线'),{status:503});});
  app=await serve({directory,port:0,worker:true,includeHistory:false,platform,ai,ledger,
    reportClients:{directory:{accounts,close(){}}}});
  const url=app.url+'/company/'+company+'/api/live-plans/'+plan.id;
  const signal=AbortSignal.timeout(6500);
  let view;
  do {
    const res=await fetch(url,{signal});
    assert.equal(res.status,200);
    const {plan}=await res.json();
    view=new Map(plan.wall.activity.filter(item=>item.kind==='operation').map(item=>[item.id,item]));
    if (view.get(fresh)?.status==='skipped' && view.get(replay)?.events.some(e=>e.phase==='recheck')) break;
    await delay(25,undefined,{signal});
  } while (!signal.aborted);
  assert.equal(view.get(fresh).status,'skipped');
  assert.match(view.get(fresh).note,/未发给浏览器/u);
  assert.equal(view.get(replay).status,'uncertain');
  assert.match(view.get(replay).note,/回读仍待核实/u);
  assert.ok(accounts.mock.callCount()>=2);
  assert.equal(fail.mock.callCount(),0);
});
