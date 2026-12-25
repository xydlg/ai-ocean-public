import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createCompanyReportClients} from '../src/dashboard/classified-report-clients.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

test('关闭模式可读取开场缺口，跨户试算隐藏未分享数据，预约新关停仍需独立确认',async t=>{
  const root=await mkdtemp(join(tmpdir(),'ai-ocean-lifecycle-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const planId=randomUUID(),now=Date.now();
  const store=openDashboard(join(root,'companies','orgalpha'),{company:'orgalpha'});
  try {
    savePlan(store.db,{id:planId,anchor:'离线主播',douyinId:'模拟直播间',company:'orgalpha',
      accountIds:['101','202'],capturePolicy:'scheduled',
      startsAt:new Date(now-60_000).toISOString(),endsAt:new Date(now+600_000).toISOString()},now);
  } finally {store.close();}
  const app=await serve({directory:root,port:0,worker:false,includeHistory:false,platform:{},ledger:{},
    reportClients:{},ai:{status:async()=>({connected:false}),close(){}}});
  t.after(()=>app.close());
  const health=await (await fetch(app.url+'/api/health')).json();
  assert.equal(health.attributedCostGate,true);
  assert.equal(health.sharedEvidenceDeadline,true);
  const api=app.url+'/company/orgalpha/api';
  const path=api+'/live-plans/'+planId;
  const {csrf}=await (await fetch(api+'/state?tokenOnly=1')).json();
  const post=(route,body,token=csrf)=>fetch(path+route,{method:'POST',headers:{
    'Content-Type':'application/json','X-CSRF-Token':token},body:JSON.stringify(body)});
  const opened=await fetch(path+'/opening?accountId=101&projectId=123&trigger=scheduled');
  assert.equal(opened.status,200);
  const readiness=await opened.json();
  assert.equal(readiness.planId,planId);
  assert.equal(readiness.mode,'observe');
  assert.equal(readiness.canSubmit,false);
  assert.equal(readiness.inventoryStatus,'unknown');
  assert.equal((await fetch(path+'/opening?accountId=404')).status,403);
  assert.equal((await fetch(path+'/opening?accountId=101&accountId=202')).status,400);
  assert.equal((await fetch(path.replace('/orgalpha/','/orgbravo/')+'/opening')).status,404);
  assert.equal((await post('/insights/allocation-preview',{fromAccountId:'101',amountFen:10},'wrong')).status,403);
  const simulated=await post('/insights/allocation-preview',{fromAccountId:'101',toAccountId:'202',amountFen:10});
  assert.equal(simulated.status,200);
  const allocation=await simulated.json();
  assert.equal(allocation.simulation,true);
  assert.equal(allocation.status,'blocked');
  assert.deepEqual(allocation.accounts,[]);
  assert.equal((await post('/close-schedule',{},'wrong')).status,403);
  const preview=await (await fetch(path+'/close-preview')).json();
  assert.equal(preview.scheduling.available,false);
  assert.equal(preview.scheduling.latest,null);
  assert.equal((await fetch(path+'/close-schedules/no-such-key')).status,404);
});

test('重新启动后台，写授权须等已知双主体冲突解除，期间可继续读取本户目录',async t=>{
  const root=await mkdtemp(join(tmpdir(),'ai-ocean-directory-restart-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const id=randomUUID(),now=Date.now(),account='101',company='orgalpha';
  const store=openDashboard(join(root,'companies',company),{company});
  try {
    savePlan(store.db,{id,anchor:'离线主播',douyinId:'demo',accountIds:[account],capturePolicy:'scheduled',
      startsAt:new Date(now-60_000).toISOString(),endsAt:new Date(now+600_000).toISOString()},now);
    store.db.prepare('INSERT INTO plan_directory_conflicts(account_id) VALUES(?)').run(account);
  } finally {store.close();}
  const clients=createCompanyReportClients({createCompanyReportClient(scope) {return {
    async listReportAccounts() {return {advertisers:scope===company?[{advertiserId:account,name:'模拟户'}]:[]};},
  };}});
  const app=await serve({directory:root,port:0,worker:false,includeHistory:false,platform:{},ledger:{},
    reportClients:clients,ai:{status:async()=>({connected:false}),close(){}}});
  t.after(()=>app.close());
  const api=app.url+'/company/'+company+'/api',path=api+'/live-plans/'+id+'/mode';
  const {csrf}=await (await fetch(api+'/state?tokenOnly=1')).json();
  const {revision}=await (await fetch(path)).json();
  const grant=()=>fetch(path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
    body:JSON.stringify({mode:'suggest',backgroundConsent:true,goal:'核对平台归因成本',expectedRevision:revision})});
  assert.equal(await clients[company].checkReadAccounts([account]),true);
  const waiting=await grant();
  assert.equal(waiting.status,403);assert.match((await waiting.json()).error,/归属冲突/u);
  await clients.orgbravo.listReportAccounts();
  const cleared=await grant();
  assert.equal(cleared.status,409);assert.match((await cleared.json()).error,/连接 ChatGPT/u);
});
