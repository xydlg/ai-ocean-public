import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {planOpeningReadiness} from '../src/dashboard/plan-opening.mjs';
import {getPlan,savePlan,updatePlan} from '../src/dashboard/plans.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {createPanel} from '../src/dashboard/web/delivery-opening.mjs';

const company='orgbravo',a='301',b='302',projectId='00031';
const project={id:projectId,name:'离线智擎 <项目>',enabled:false};
const minute=60_000,at=Date.parse('2026-12-07T21:00:00+08:00');
const date=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const iso=time=>new Date(time).toISOString();
const totals={spendFen:5000,clicks:10,impressions:100,conversions:2};
const blocked=(view,code)=>view.blockers.some(blocker=>blocker.code===code);
const denied=(message,status)=>Object.assign(new Error(message),{status});

function fixture(t,{capturePolicy='enabledAds',now=at,startsAt=now+minute}={}) {
  const root=mkdtempSync(join(tmpdir(),'plan-opening-')),directory=join(root,'companies',company);
  const f={now,root,directory,probes:[],reports:[],revoked:new Set(),overrides:new Map()};
  const store=openDashboard(directory,{company}),db=store.db;
  const reportClient={
    async accountAccess(id) {return f.revoked.has(id)?'revoked':'authorized';},
    async readReportRange(id,startDate,endDate,{edition}) {
      f.reports.push(['daily',id,edition]);
      return {days:[{date:startDate,...totals}],totals};
    },
    async readReportDetails(query) {
      const {advertiserId,edition,level}=query;
      f.reports.push([level,advertiserId,edition]);
      const idField=level==='ad'?(edition==='standard'?'cdp_project_id':'cdp_promotion_id'):'material_id';
      const dataTopic=level==='ad'?(edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA'):
        (edition==='standard'?'STD_MATERIAL_DATA':'MATERIAL_DATA');
      const rows=level==='ad'?[{id:'9521',name:'当天已有历史消耗的广告',...totals}]:[];
      return {source:'oceanengine-api',...query,idField,dataTopic,pageSize:20,total:rows.length,rows};
    },
    async readAdSwitches(query) {
      const {advertiserId,edition,ids}=query;
      f.reports.push(['switch',advertiserId,edition]);
      return {source:'oceanengine-api',advertiserId,edition,idField:edition==='standard'?'cdp_project_id':'cdp_promotion_id',
        rows:ids.map(id=>({id,enabled:false}))};
    },
  };
  const checkAccounts=ids=>{
    if (ids.some(id=>f.revoked.has(id))) throw denied('模拟账户目录撤权',403);
  };
  f.receipt=(accountId,rows=accountId===a?[project]:[])=>({source:'oceanengine-browser',accountId,
    statDate:date.format(f.now),status:'disabled',complete:true,readAt:f.now,completedAt:f.now,
    managedCandidates:rows,managedReadAt:rows.length?f.now:null,cursors:{standard:null,marketing:null}});
  const capture=planCapture(db,reportClient,checkAccounts,()=>f.now,{
    readAdAvailability({accountId,cursors}) {
      f.probes.push(accountId);
      return f.overrides.get(accountId)?.(cursors)??f.receipt(accountId);
    },
  });
  const neverWrite=()=>assert.fail('首开就绪检查触碰了平台或账本写入');
  const engine=new Dashboard({db,platform:{setEnabled:neverWrite},ledger:{configure:neverWrite},reportClient,clock:()=>f.now,
    readSettings:()=>({model:'offline-fixture'}),checkAccounts,accountCaptureAllowed:(...args)=>capture.accountCaptureAllowed(...args),
    planCandidateReader:(...args)=>capture.managedCandidates(...args)});
  const plan=savePlan(db,{id:randomUUID(),anchor:'离线核验',douyinId:'fixture',accountIds:[a,b],
    startsAt:iso(startsAt),endsAt:iso(startsAt+10*minute),...(capturePolicy && {capturePolicy})},f.now);
  f.apply=(mode,grants,policyV1)=>{
    const context=engine.planAI.contexts([getPlan(db,plan.id)]).get(plan.id);
    return engine.planAI.apply(plan.id,{mode,expectedRevision:context.summary.revision,backgroundConsent:true,goal:'检查平台归因每单成本',
      ...(grants && {grants}),...(policyV1 && {policyV1})},new Map(plan.accountIds.map(id=>[id,capture.managedCandidates(plan.id,id)])));
  };
  f.read=query=>planOpeningReadiness(engine,plan.id,query);
  f.tick=async(time=f.now)=>{f.now=time;await capture.tick();};
  let closed;
  f.close=()=>closed??=Promise.all([capture.close(),engine.stopWorker()]).finally(()=>store.close());
  t.after(async()=>{try {await f.close();} finally {rmSync(root,{recursive:true,force:true});}});
  return Object.assign(f,{db,engine,capture,plan});
}

test('全关排期仅盘点，关闭、分析、托管的查询均不会登记或重放指令',async t=>{
  const f=fixture(t);
  assert.equal(f.read().inventoryStatus,'unknown');
  await f.tick();
  const initial=f.read();
  assert.deepEqual([initial.mode,initial.inventoryStatus,initial.trigger.status,initial.canSubmit],['observe','allOff','unselected',false]);
  assert.deepEqual(initial.accounts.map(row=>row.projectCount),[1,0]);
  assert.ok(initial.accounts.every(row=>row.projects===undefined && row.readAt===at && row.expiresAt===at+2*minute));
  assert.deepEqual(f.probes.sort(),[a,b]);
  assert.deepEqual(f.reports,[]);
  assert.equal(f.capture.accountCaptureAllowed(f.plan.id,a),false);

  const inputs={accountId:a,projectId,trigger:'scheduled'};
  const read=f.read(inputs);
  assert.deepEqual(read.target,{accountId:a,projectId,listed:true});
  assert.equal(read.trigger.status,'beforeSchedule');
  assert.equal(read.trigger.liveEvidence,null);
  assert.equal(blocked(read,'mode'),true);
  assert.equal(f.read({accountId:b,projectId}).target.listed,false);
  assert.equal(f.read({...inputs,projectId:'31'}).target.listed,false);
  f.apply('suggest');
  assert.equal(f.read(inputs).mode,'suggest');
  const grants=[{accountId:a,projectIds:[projectId],allowEnable:true,allowPause:false},
    {accountId:b,projectIds:[],allowEnable:false,allowPause:false}];
  const policy={allowFrom:'scheduledStart',objective:'controlAttributedCost',targetCostFen:6700,review:{windowSec:60,lagSec:0}};
  f.apply('auto',grants,policy);

  await f.tick(at+minute);
  const ready=f.read(inputs);
  assert.equal(ready.mode,'auto');
  assert.equal(ready.trigger.status,'scheduleReached');
  assert.equal(ready.trigger.liveEvidence,null);
  assert.equal(ready.canSubmit,false);
  assert.equal(blocked(ready,'mode'),false);
  assert.equal(blocked(ready,'enableGrant'),false);
  assert.deepEqual(ready.blockers.map(row=>row.code),['openingPermitUnavailable']);
  assert.equal(f.capture.accountCaptureAllowed(f.plan.id,a),false);
  const member=f.engine.planAI.contexts([f.plan]).get(f.plan.id).shows.get(a);
  assert.equal(f.engine.executionPermission({id:'original',sid:member.id,rev:member.revision,pid:projectId,
    source:'auto',desired:1,expected:0,round_id:null}).allowed,false);
  const changes=()=>f.db.prepare('SELECT total_changes() AS n').get().n;
  const before=changes();
  assert.deepEqual(await Promise.all(Array.from({length:6},async()=>f.read(inputs))),Array(6).fill(ready));
  assert.equal(changes(),before);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,0);

  f.db.prepare(`INSERT INTO operations(id,at,sid,rev,pid,expected,desired,source,status,note)
    VALUES('pending-original',?,?,?,?,0,1,'auto','uncertain','离线未决夹具')`).run(f.now,member.id,member.revision,projectId);
  assert.equal(blocked(f.read(inputs),'pending'),true);
  f.db.prepare("UPDATE operations SET status='skipped' WHERE id='pending-original'").run();
  f.apply('auto',grants,{...policy,lockedProjects:[{accountId:a,projectId}]});
  assert.equal(blocked(f.read(inputs),'locked'),true);
  assert.equal(blocked(f.read(inputs),'revocation'),true);

  const manual=f.read({...inputs,trigger:'operatorConfirmed'});
  assert.equal(manual.trigger.status,'operatorUnverified');
  assert.equal(manual.trigger.liveEvidence,null);
  assert.equal(blocked(manual,'trigger'),true);
  assert.equal(manual.canSubmit,false);
  f.apply('auto',grants,{allowFrom:'scheduledStart'});
  assert.equal(blocked(f.read(inputs),'costGoalMissing'),true);
  f.apply('observe');
  assert.equal(f.read(inputs).mode,'observe');
  assert.equal(f.read(inputs).canSubmit,false);
});

test('普通定时排期继续取数，广告消耗不能替代开播信号或首开许可',async t=>{
  const f=fixture(t,{capturePolicy:'scheduled'});
  await f.tick();
  assert.equal(f.read().inventoryStatus,'allOff');
  assert.deepEqual(f.reports,[]);
  await f.tick(at+minute);
  assert.ok(f.reports.some(row=>row[0]==='daily'));
  const r=f.read({accountId:a,projectId,trigger:'scheduled'});
  assert.equal(r.inventoryStatus,'allOff');
  assert.equal(r.trigger.status,'scheduleReached');
  assert.equal(r.trigger.liveEvidence,null);
  assert.equal(r.canSubmit,false);
  assert.equal(f.capture.accountCaptureAllowed(f.plan.id,a),false);
  assert.equal(blocked(r,'openingPermitUnavailable'),true);
});

test('一户失读或仅续完尾页时保留其他户的结果，直到另起一轮拿到完整清单',async t=>{
  const f=fixture(t);
  await f.tick();
  const cursor={accountId:b,edition:'standard',statDate:date.format(at),at:at+minute,page:2,
    total:40,size:20,sortKey:'s'.repeat(43),previousIdsKey:'r'.repeat(43)};
  f.overrides.set(b,()=>({...f.receipt(b),status:'unknown',complete:false,cursors:{standard:cursor,marketing:null}}));
  await f.tick(at+minute);
  let r=f.read({accountId:b,projectId});
  assert.equal(r.inventoryStatus,'unknown');
  assert.equal(r.accounts[0].status,'disabled');
  assert.equal(r.accounts[1].status,'unknown');
  assert.equal(r.accounts[1].projectCount,null);
  assert.equal(r.target.listed,null);
  assert.ok(f.reports.some(row=>row[0]==='ad' && row[1]===b),'有历史消耗且 API 读回关闭也不能证明全关');

  f.overrides.set(b,cursors=>{
    assert.equal(cursors.standard.page,2);
    return f.receipt(b);
  });
  await f.tick(at+2*minute);
  assert.equal(f.read().inventoryStatus,'unknown');
  f.overrides.delete(b);
  await f.tick(at+3*minute);
  assert.equal(f.read().inventoryStatus,'allOff');

  f.overrides.set(b,()=>{throw Error('模拟一版不可读');});
  await f.tick(at+4*minute);
  assert.equal(f.read().inventoryStatus,'unknown');
  assert.equal(f.read().accounts[0].status,'disabled');
  f.overrides.set(b,()=>({...f.receipt(b),status:'enabled',complete:false,edition:'marketing',id:'982'}));
  await f.tick(at+5*minute);
  r=f.read({accountId:a,projectId,trigger:'operatorConfirmed'});
  assert.equal(r.inventoryStatus,'hasEnabled');
  assert.deepEqual(r.accounts[0].projects,[{id:projectId,name:project.name}]);
  assert.equal(r.trigger.liveEvidence,null);
  assert.equal(r.canSubmit,false);
});

test('原只读回执、名单变更、撤权、跨北京时间自然日及过期不会继承为新鲜清单',async t=>{
  const midnight=Date.parse('2026-12-08T00:00:00+08:00'),f=fixture(t,{now:midnight-30_000,startsAt:midnight});
  await f.tick();
  assert.equal(f.read({accountId:a}).accounts[0].expiresAt,midnight);
  f.now=midnight;
  assert.equal(f.read().inventoryStatus,'unknown');
  await f.tick(midnight+30_000);
  assert.equal(f.read().inventoryStatus,'allOff');
  f.db.prepare("UPDATE plan_ad_checks SET observation=json_remove(observation,'$.closedInventory') WHERE observation->>'$.accountId'=?").run(a);
  assert.equal(f.read({accountId:a}).accounts[0].projects,undefined);
  assert.equal(f.read().inventoryStatus,'unknown');
  assert.equal(f.capture.enrich([f.plan])[0].scheduledCapture.accounts[0].adAvailability.status,'disabled');

  await f.tick(midnight+90_000);
  assert.equal(f.read().inventoryStatus,'allOff');
  f.revoked.add(a);
  await f.tick(midnight+150_000);
  const revoked=f.read({accountId:a,projectId});
  assert.equal(revoked.accounts[0].readAt,null);
  assert.match(revoked.accounts[0].reason,/撤回/u);
  assert.equal(revoked.target.listed,null);
  f.now+=2*minute;
  assert.equal(f.read().accounts[1].status,'unknown');

  updatePlan(f.db,f.plan.id,{...f.plan,accountIds:[b]},f.now);
  assert.throws(()=>f.read({accountId:a}),{status:403});
  assert.deepEqual(f.read().accounts.map(row=>row.accountId),[b]);
  f.now=Date.parse(f.plan.endsAt);
  assert.equal(f.read({trigger:'scheduled'}).trigger.status,'outsideWindow');
});

test('未知历史采集策略和重叠排期只返回可证明的范围',async t=>{
  const legacy=fixture(t,{capturePolicy:null});
  assert.equal(legacy.read().inventoryStatus,'unknown');
  assert.match(legacy.read().accounts[0].reason,/没有两版全状态/u);
  const f=fixture(t,{capturePolicy:'scheduled'});
  await f.tick();
  assert.equal(f.read().inventoryStatus,'allOff');
  savePlan(f.db,{id:randomUUID(),anchor:'同户另一排期',douyinId:'fixture',accountIds:[a],capturePolicy:'scheduled',
    startsAt:f.plan.startsAt,endsAt:f.plan.endsAt},f.now);
  const r=f.read({accountId:a});
  assert.equal(r.accounts[0].status,'unknown');
  assert.match(r.accounts[0].reason,/盘点归属待核/u);
  assert.equal(r.accounts[0].projects,undefined);
  assert.equal(r.accounts[1].status,'disabled');
});

test('接真实本机路由，同公司 GET 可复查，伪造首开 POST 和跨公司参数不产生写入',async t=>{
  const f=fixture(t,{capturePolicy:'scheduled'});
  await f.tick();
  await f.close();
  t.mock.method(Date,'now',()=>f.now);
  const writes=[],outbound=[];
  const neverWrite=()=>{writes.push('write');assert.fail('首开核验触碰了平台或账本');};
  const neverRead=()=>{outbound.push('read');assert.fail('开场核验应读取本地既有证据');};
  const app=await serve({port:0,directory:f.root,worker:false,includeHistory:false,
    ai:{publicState:()=>({connected:false}),analyze:neverWrite,close(){}},ledger:{configure:neverWrite},
    reportClients:{[company]:{listReportAccounts:neverRead}},platform:{readAdAvailability:neverRead,setEnabled:neverWrite}});
  const path='/company/'+company+'/api/live-plans/'+f.plan.id+'/opening';
  const request=(suffix='',options)=>fetch(app.url+path+suffix,{redirect:'error',...options});
  try {
    const r=await request();
    assert.equal(r.status,200);
    const initial=await r.json();
    assert.deepEqual([initial.mode,initial.canSubmit,initial.trigger.status,initial.inventoryStatus],['observe',false,'unselected','allOff']);
    assert.ok(initial.accounts.every(row=>row.projects===undefined));
    const detail=await fetch(app.url+path.slice(0,-'/opening'.length));
    assert.equal(detail.status,200);
    assert.equal((await detail.json()).plan.openingReadiness,true);
    const query='?accountId='+a+'&projectId='+projectId+'&trigger=operatorConfirmed';
    const selected=await (await request(query)).json();
    assert.equal(selected.target.listed,true);
    assert.equal(selected.trigger.liveEvidence,null);
    assert.equal(selected.canSubmit,false);
    assert.deepEqual(await (await request(query)).json(),selected);

    for (const [suffix,status] of [['?company=orgalpha',400],['?accountId=987',403],['?trigger=spend',400],
      ['?accountId='+a+'&accountId='+a,400],['?projectId='+projectId,400],['?mode=auto',400]]) {
      assert.equal((await request(suffix)).status,status,suffix);
    }
    assert.equal((await fetch(app.url+path.replace('/orgbravo/','/orgalpha/'))).status,404);
    const csrf=await (await fetch(app.url+'/company/'+company+'/api/state?tokenOnly=1')).json();
    const forged={method:'POST',headers:{'X-CSRF-Token':csrf.csrf,'Content-Type':'application/json'},
      body:JSON.stringify({accountId:a,projectId,trigger:'operatorConfirmed',requestKey:randomUUID(),mode:'auto'})};
    assert.equal((await request('',forged)).status,404);
    assert.equal((await request('/confirm',forged)).status,404);
    const asset=await fetch(app.url+'/delivery-opening.mjs');
    assert.equal(asset.status,200);
    assert.match(await asset.text(),/export function createPanel/u);
    const db=new DatabaseSync(join(f.directory,'dashboard.sqlite3'),{readOnly:true});
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM shows').get().n,0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM browser_submissions').get().n,0);
    } finally {db.close();}
    assert.deepEqual(writes,[]);
    assert.deepEqual(outbound,[]);
  } finally {await app.close();}
});

test('开场核验能区分仍可派发的预约、独立关停和普通关闭',async t=>{
  const f=fixture(t);
  let scheduled=true,closing=true,html;
  t.mock.method(f.engine.shutdownPlans.scheduled,'active',id=>id===f.plan.id && scheduled);
  t.mock.method(f.engine.shutdownPlans,'active',id=>id===f.plan.id && closing);
  const panel=createPanel({plan:f.plan,request:async()=>f.read(),show(value){html=value;}});
  await panel('open');
  assert.equal(f.read().scheduledClosing,true);
  assert.equal(f.read().modePartial,true);
  assert.equal(blocked(f.read(),'handoff'),true);
  assert.match(html,/预约关停处理中/u);
  assert.doesNotMatch(html,/关闭模式仅取数和展示/u);
  scheduled=false;
  await panel('open');
  assert.equal(blocked(f.read(),'handoff'),true);
  assert.doesNotMatch(html,/预约关停处理中|关闭模式仅取数和展示/u);
  closing=false;
  await panel('open');
  assert.equal(blocked(f.read(),'handoff'),false);
  assert.match(html,/关闭模式仅取数和展示/u);
});

test('开场核验面板按户读取，转义项目名并拒收不属于当前排期的回执',async t=>{
  const f=fixture(t);
  await f.tick();
  const calls=[];
  let html,wrongCompany=false;
  const panel=createPanel({plan:f.plan,show(value){html=value;},async request(path,payload){
    assert.equal(payload,undefined);
    const url=new URL(path,'http://localhost');
    assert.equal(url.pathname,'/opening');
    calls.push(path);
    const result=f.read(Object.fromEntries(url.searchParams));
    return wrongCompany?{...result,company:'orgalpha'}:result;
  }});
  await panel('open');
  assert.deepEqual(calls,['opening']);
  assert.match(html,/已核实本场全部绑定户的两版广告均关闭/u);
  assert.match(html,/未选择/u);
  assert.doesNotMatch(html,/离线智擎/u);
  await panel('account',{dataset:{account:a}});
  assert.equal(calls.at(-1),'opening?accountId='+a);
  assert.match(html,/离线智擎 &lt;项目&gt;/u);
  assert.doesNotMatch(html,/离线智擎 <项目>|按清单开启|提交首开/u);
  t.mock.method(globalThis,'FormData',function(form){return form;});
  await panel('read',new Map([['projectId',projectId],['trigger','operatorConfirmed']]));
  assert.equal(calls.at(-1),'opening?accountId='+a+'&projectId='+projectId+'&trigger=operatorConfirmed');
  assert.match(html,/缺少可核实的本场开播信号/u);
  await assert.rejects(panel('read',new Map([['projectId','987']])));
  await assert.rejects(panel('account',{dataset:{account:'987'}}));
  wrongCompany=true;
  await assert.rejects(panel('open'));
});
