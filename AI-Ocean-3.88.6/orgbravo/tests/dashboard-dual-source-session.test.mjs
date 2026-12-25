import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';
import {enrichLivePlans} from '../src/dashboard/live-metrics.mjs';
import {captureApiSample} from '../src/dashboard/api-sample.mjs';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {managedReportClient} from './helpers/managed-report-client.mjs';

const accountId='300000000000018',projectId='12345',day='2026-11-24';
const start=Date.parse(day+'T12:00:00+08:00');
const config={sampleSource:'browser',dualSource:true,intervalSec:10,accountId,timeZone:'Asia/Shanghai',
  anchor:'离线开播',goal:'核对两源证据',projectIds:[],allowEnable:false,allowPause:false,mode:'observe'};
const project={id:projectId,name:'项目',spend:3,impr:80,clicks:2,pay:0,switchOn:true,
  budget:'不限',bid:3,materialCount:0,materials:[]};

function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'dual-session-')),owned=openDashboard(directory,{company:'orgbravo'});
  const clock={now:start};
  const client=managedReportClient({accountId,projectId,clock:()=>clock.now});
  const read=t.mock.fn(async({browserEdition})=>{
    const elapsedMinutes=Math.floor((clock.now-start)/60_000);
    const updated=day.slice(5)+' '+new Date(clock.now+8*60*60_000).toISOString().slice(11,16)+'更新';
    return browserEdition==='legacy'
      ?{accountId,date:day,edition:'旧版',totalCount:0,units:[],summary:{spend:0,shows:0,clicks:0,paid:0}}
      :{accountId,day,updated,projects:[{...project,spend:project.spend+elapsedMinutes}]};
  });
  const analyze=t.mock.fn(async()=>({summary:'等待下一分钟复核',decisions:[
    {edition:'standard',projectId,action:'wait',reason:'证据仍不足'}]}));
  const write=t.mock.fn(()=>assert.fail('出现未授权操作'));
  const engine=new Dashboard({db:owned.db,clock:()=>clock.now,platform:{capture:read,setEnabled:write,verifyStopped:write},
    ledger:{configure:async()=>{},record:async(_s,packet)=>({accounts:[{status:packet.reports.length?'ok':'error'}],
      issues:packet.errors.map(r=>r.error),recentDecisionReady:packet.dashboardRevision!==undefined,
      recent:{spendYuan:1,orders:0}}),end:async()=>({outcome:'handed_off'})},ai:{analyze},reportClient:client});
  engine.setModel('offline');
  t.after(async()=>{await engine.stopWorker();owned.close();rmSync(directory,{force:true,recursive:true});assert.equal(write.mock.callCount(),0);});
  const signal=engine.shutdown.signal, browser=()=>engine.browserStep(signal), api=()=>engine.fusionApiStep(signal);
  const state=()=>engine.state(),model=()=>engine.analyzeStep(signal);
  async function open(extra={}) {engine.start({...config,...extra});await browser();}
  return {engine,open,clock,client,read,analyze,state,model,browser,api};
}

test('零清单观察场次的浏览器在途时，API 仍按同户每 60 秒读取，两版空数据和数值均可上屏',async t=>{
  const f=fixture(t);
  assert.throws(()=>f.engine.start({...config,sampleSource:'api',intervalSec:60}),/双源/);
  assert.throws(()=>f.engine.start({...config,dualSource:'true'}),/标记/);
  assert.throws(()=>f.engine.start({...config,intervalSec:1}),/10 秒/);
  assert.throws(()=>f.engine.start({...config,mode:'auto',backgroundConsent:true,allowPause:true}),/指定项目/);
  await f.open();
  const wait=Promise.withResolvers();
  f.read.mock.mockImplementationOnce(async()=>{await wait.promise;return {accountId,day,projects:[]};});
  const pending=f.browser();
  try {
    assert.equal(f.state().dualSourceStatus.browser.status,'reading');
    await f.api();
    assert.equal(f.client.calls.length,6);
    const observed=f.state().dualSourceStatus.api;
    assert.equal(observed.status,'ok');
    assert.equal(observed.editionReports.standard.totals.spendFen,4500);
    assert.equal(observed.editionReports.marketing.totals.conversions,27);
    assert.ok(!JSON.stringify(observed).includes(projectId));
    f.clock.now=start+59_999;await f.api();
    assert.equal(f.client.calls.length,6);
    f.clock.now+=1;await f.api();
    assert.equal(f.client.calls.length,12);
  } finally {wait.resolve();await pending;}
  assert.equal(f.state().dualSourceStatus.browser.status,'empty');
  const {totals}=f.state().dualSourceStatus.browser.editionReports.standard;
  assert.equal(totals.projectCount,0);assert.equal(totals.spendFen,null);
  assert.equal(f.state().session.nextAt,start+70_000);
  assert.throws(()=>f.engine.sampleNow(f.state().session.id),/10 秒/);
  f.clock.now+=9_999;await f.browser();
  assert.equal(f.read.mock.callCount(),2);
  f.clock.now+=1;await f.browser();await f.model();
  assert.equal(f.read.mock.callCount(),4);
  assert.equal(f.state().dualSourceStatus.browser.status,'ok');
  assert.equal(f.analyze.mock.callCount(),0);
  assert.deepEqual(f.state().actions,[]);
});

test('无清单建议在 API 挂起时浏览器独立刷新，只在双源汇合后每分钟送一次并限制为只读判断',async t=>{
  const f=fixture(t);await f.open({mode:'suggest',backgroundConsent:true});
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),original=f.client.readReportRange;
  f.client.readReportRange=async(...args)=>{entered.resolve();await release.promise;return original(...args);};
  const inFlight=f.api();await entered.promise;
  await f.browser();await f.model();
  assert.equal(f.analyze.mock.callCount(),0);
  assert.equal(f.state().dualSourceStatus.api.status,'reading');
  f.clock.now+=10_000;await f.browser();await f.model();
  assert.equal(f.state().rounds.length,2);assert.equal(f.analyze.mock.callCount(),0);
  release.resolve();await inFlight;await f.model();
  assert.equal(f.analyze.mock.callCount(),1);
  const {input,instructions}=f.analyze.mock.calls[0].arguments[0],evidence=JSON.parse(input).fusion;
  assert.match(instructions,/action 仅限 hold、wait/u);
  assert.equal(evidence.browser.browserEditions.standard.projects[0].id,projectId);
  assert.equal(evidence.api.editionReports.marketing.totals.conversions,27);
  assert.equal(f.state().rounds[0].analysisStatus,'done',f.state().rounds[0].analysisText);
  f.clock.now+=10_000;await f.browser();await f.api();await f.model();
  assert.equal(f.analyze.mock.callCount(),1);
  f.clock.now=start+60_000;await f.browser();await f.api();await f.model();
  assert.equal(f.analyze.mock.callCount(),2);
  assert.deepEqual(f.state().actions,[]);
});

test('API 权限撤销或部分版别读取失败时保留浏览器观测，中止未领取的模型分析',async t=>{
  const f=fixture(t);await f.open({mode:'suggest',backgroundConsent:true});
  const original=f.client.readReportRange;
  f.client.readReportRange=(...args)=>args[3].edition==='standard'?Promise.reject(new Error('智擎日报暂缺')):original(...args);
  await f.api();await f.browser();await f.model();
  assert.equal(f.state().dualSourceStatus.api.status,'partial');
  assert.equal(f.state().dualSourceStatus.api.editionReports.standard.status,'partial');
  assert.equal(f.state().dualSourceStatus.browser.status,'ok');
  assert.equal(f.analyze.mock.callCount(),0);
  f.clock.now+=60_000;
  f.client.accountAccess=async()=>'revoked';await f.api();await f.browser();await f.model();
  assert.equal(f.state().dualSourceStatus.api.status,'error');
  assert.deepEqual(f.state().dualSourceStatus.api.editionReports,{});
  assert.equal(f.analyze.mock.callCount(),0);
});

test('停场忽略已领取后迟回的模型结果，旧浏览器与 API-only 的采集模式保持兼容',async t=>{
  const f=fixture(t);await f.open({mode:'suggest',backgroundConsent:true});
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  f.analyze.mock.mockImplementationOnce(async()=>{entered.resolve();await release.promise;return {summary:'迟回',decisions:[]};});
  await f.browser();await f.api();
  const pending=f.model();
  const analysing=await Promise.race([entered.promise.then(()=>true),pending.then(()=>false)]);
  assert.ok(analysing,f.state().rounds[0].analysisText);
  f.engine.stop({sessionId:f.state().session.id,closeProjects:false});
  release.resolve();await pending;
  assert.deepEqual(f.state().decisions,[]);assert.deepEqual(f.state().actions,[]);
  await f.browser();await f.browser();
  const standard={...config};delete standard.dualSource;
  f.clock.now+=1;f.engine.start({...standard,intervalSec:24});await f.browser();await f.browser();await f.api();
  assert.equal(f.state().session.nextAt,f.clock.now+24_000);
  assert.equal(f.state().dualSourceStatus,undefined);assert.equal(f.client.calls.length,6);
  f.engine.stop({sessionId:f.state().session.id,closeProjects:false});await f.browser();await f.browser();
  assert.throws(()=>f.engine.start({...standard,sampleSource:'api',intervalSec:59}),/60/);
  f.clock.now+=1;
  const {sessionId}=f.engine.start({...standard,sampleSource:'api',intervalSec:90});await f.browser();await f.api();
  assert.equal(f.engine.state(sessionId).session.nextAt,f.clock.now+90_000);
  assert.equal(f.client.calls.length,12);assert.equal(f.engine.state(sessionId).dualSourceStatus,undefined);
});


test('关联排期的限时双源观察在截止时立即停止两路派发，迟到读取不能出现在新授权状态',async t=>{
  const f=fixture(t);
  const {id:planId}=savePlan(f.engine.db,{id:randomUUID(),anchor:config.anchor,douyinId:'offline',accountIds:[accountId],
    startsAt:new Date(start-60_000).toISOString(),endsAt:new Date(start+70_000).toISOString(),autoCollect:false});
  await f.open({planId,stopAtPlanEnd:true});await f.browser();await f.api();
  const {session}=f.state();
  assert.equal(f.state().dualSourceStatus.browser.status,'ok');
  f.clock.now+=60_000;
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),read=f.client.readReportRange;
  f.client.readReportRange=async(...args)=>{entered.resolve();await release.promise;return read(...args);};
  const pending=f.api();await entered.promise;
  f.clock.now+=10_000;
  await f.browser();release.resolve();await pending;
  assert.equal(f.state().session.id,session.id);assert.equal(f.state().session.status,'ending');
  assert.equal(f.state().dualSourceStatus.api.status,'waiting');assert.deepEqual(f.state().dualSourceStatus.api.editionReports,{});
  assert.equal(f.state().dualSourceStatus.browser.status,'waiting');
  const calls=f.client.calls.length;await f.api();await f.browser();
  assert.equal(f.client.calls.length,calls);assert.equal(f.read.mock.callCount(),2);
});

test('观察切换至建议只采用新授权之后的观测，单版浏览器失败时 API 继续更新而模型等待',async t=>{
  const f=fixture(t);await f.open();await f.browser();await f.api();
  const sid=f.state().session.id;
  f.clock.now+=1;
  f.engine.mode({sessionId:sid,mode:'suggest',backgroundConsent:true});
  let status=f.state().dualSourceStatus;
  assert.equal(status.api.status,'waiting');assert.equal(status.browser.status,'waiting');
  f.clock.now+=60_000;
  await f.browser(); // 更新本地账本授权版本。
  f.read.mock.mockImplementationOnce(async()=>{throw new Error('智擎当前页读取失败');});
  await f.browser();await f.api();await f.model();status=f.state().dualSourceStatus;
  assert.equal(status.api.status,'ok');assert.equal(status.browser.status,'partial');
  assert.equal(status.browser.editionReports.standard.totals,null);
  assert.equal(status.browser.editionReports.marketing.totals.projectCount,0);
  assert.equal(f.analyze.mock.callCount(),0);assert.deepEqual(f.state().actions,[]);
});

test('本场补授权重验采样时效、项目、方向及版本，成功后同一请求可重试',async t=>{
  const f=fixture(t),manualOnly='900002';
  await f.open({aiOff:true,projectIds:[manualOnly]});
  const closed=f.state().session;
  const grant={sessionId:closed.id,expectedRevision:closed.revision,mode:'auto',backgroundConsent:true,
    projectIds:[projectId],allowEnable:false,allowPause:true};
  assert.equal(closed.aiOff,true);
  assert.deepEqual(f.state().managedCandidates,[]);
  assert.throws(()=>f.engine.mode(grant),/浏览器采样/u);
  assert.deepEqual(f.state().session,closed);

  await f.browser();await f.api();
  assert.deepEqual(f.state().managedCandidates,[{id:projectId,name:project.name}]);
  for (const [patch,error] of [[{projectIds:['900001']},/智擎项目/u],
    [{projectIds:[projectId,projectId]},/互不重复/u],[{allowPause:false},/允许的开关方向/u],
    [{allowPause:'true'},/允许的启停方向/u],[{expectedRevision:closed.revision+1},/刷新/u]]) {
    const before=f.state().session;
    assert.throws(()=>f.engine.mode({...grant,...patch}),error,JSON.stringify(patch));
    assert.deepEqual(f.state().session,before);
  }

  f.clock.now+=6*60_000+1;await f.api();
  assert.deepEqual(f.state().managedCandidates,[]);
  const before=f.state().session;
  assert.throws(()=>f.engine.mode(grant),/浏览器采样/u);
  assert.deepEqual(f.state().session,before);
  await f.browser();
  assert.deepEqual(f.state().managedCandidates,[{id:projectId,name:project.name}]);

  f.engine.mode(grant);
  const managed=f.state().session;
  assert.equal(managed.mode,'auto');
  assert.notEqual(managed.aiOff,true);
  assert.deepEqual(managed.projectIds,[manualOnly,projectId]);
  assert.deepEqual(managed.automaticProjectIds,[projectId]);
  assert.equal(managed.allowEnable,false);assert.equal(managed.allowPause,true);
  assert.ok(managed.revision>closed.revision);
  f.engine.mode(grant);
  assert.deepEqual(f.state().session,managed);
  assert.throws(()=>f.engine.mode({sessionId:closed.id,expectedRevision:closed.revision,mode:'suggest',backgroundConsent:true}),/刷新/u);
  assert.deepEqual(f.state().session,managed);

  f.engine.mode({sessionId:closed.id,expectedRevision:managed.revision,mode:'suggest',backgroundConsent:true});
  const monitored=f.state();
  assert.deepEqual(monitored.managedCandidates,[]);
  const restore={sessionId:closed.id,expectedRevision:monitored.session.revision,mode:'auto',backgroundConsent:true};
  assert.throws(()=>f.engine.mode({...restore,projectIds:[projectId],allowEnable:true,allowPause:true}),/已有完整.*授权/u);
  assert.deepEqual(f.state().session,monitored.session);
  f.engine.mode(restore);
  const restored=f.state().session;
  assert.equal(restored.mode,'auto');
  assert.deepEqual(restored.projectIds,managed.projectIds);
  assert.deepEqual(restored.automaticProjectIds,managed.automaticProjectIds);
  assert.equal(restored.allowEnable,false);assert.equal(restored.allowPause,true);
  assert.deepEqual(f.state().actions,[]);
});

test('只有本户状态确定的智擎项目可出现在补授权清单',async t=>{
  const f=fixture(t);await f.open({aiOff:true});
  const legacyOnly='20123',unknown='20124';
  const metrics={spend:3,shows:80,clicks:2,paid:0};
  f.read.mock.mockImplementation(async({browserEdition})=>browserEdition==='legacy'
    ?{accountId,date:day,edition:'旧版',totalCount:1,summary:metrics,units:[{...metrics,id:legacyOnly,projectId:'701',
      name:'标准版单元',enabled:true,material:{kind:'empty',totalCount:0,rows:[]}}]}
    :{accountId,day,projects:[project,{...project,id:unknown,name:'开关未知',switchOn:null}]});
  await f.browser();await f.api();
  const observed=f.state();
  assert.equal(observed.rounds[0].browserEditions.marketing.projects[0].id,legacyOnly);
  assert.equal(observed.rounds[0].browserEditions.standard.projects.find(row=>row.id===unknown).enabled,null);
  assert.deepEqual(observed.managedCandidates,[{id:projectId,name:project.name}]);
  const {id:sessionId,revision:expectedRevision}=observed.session;
  for (const id of [legacyOnly,unknown]) assert.throws(()=>f.engine.mode({sessionId,expectedRevision,mode:'auto',
    backgroundConsent:true,projectIds:[id],allowEnable:false,allowPause:true}),/智擎项目/u);

  f.clock.now+=10_000;
  f.read.mock.mockImplementationOnce(async()=>({accountId,day,edition:'旧版',projects:[project]}));
  await f.browser();
  const mismatched=f.state();
  assert.match(mismatched.rounds[0].browserEditions.standard.error,/不同的投放版别/u);
  assert.equal(mismatched.rounds[0].browserEditions.marketing.status,'ok');
  assert.deepEqual(mismatched.managedCandidates,[]);
  assert.throws(()=>f.engine.mode({sessionId,expectedRevision,mode:'auto',backgroundConsent:true,
    projectIds:[projectId],allowEnable:false,allowPause:true}),/智擎项目/u);

  f.clock.now+=6*60_000+1;
  f.read.mock.mockImplementationOnce(async()=>({accountId:'900009',day,projects:[project]}));
  await f.browser();await f.api();
  assert.equal(f.state().dualSourceStatus.browser.editionReports.standard.status,'error');
  assert.deepEqual(f.state().managedCandidates,[]);
  assert.equal(f.state().session.aiOff,true);
});

test('标准版读取失败时可以授权本场已核实的智擎项目，双版采样未齐时模型等待',async t=>{
  const f=fixture(t);await f.open({aiOff:true});
  f.read.mock.mockImplementation(async({browserEdition})=>{
    if (browserEdition==='legacy') throw new Error('标准版读取失败');
    return {accountId,day,edition:'standard',projects:[project]};
  });
  await f.browser();
  const observed=f.state();
  assert.equal(observed.dualSourceStatus.browser.status,'partial');
  assert.equal(observed.rounds[0].browserEditions.standard.ledgerStatus,'ok');
  assert.deepEqual(observed.managedCandidates,[{id:projectId,name:project.name}]);
  const {id:sessionId,revision:expectedRevision}=observed.session;
  f.engine.mode({sessionId,expectedRevision,mode:'auto',backgroundConsent:true,
    projectIds:[projectId],allowEnable:false,allowPause:true});
  await f.browser();
  f.clock.now+=60_000;await f.browser();await f.api();await f.model();
  assert.equal(f.state().session.mode,'auto');
  assert.equal(f.state().dualSourceStatus.api.status,'ok');
  assert.equal(f.analyze.mock.callCount(),0);
  assert.deepEqual(f.state().actions,[]);
});

test('候选证据在取得事务写锁时过期，补授权拒绝提交',async t=>{
  const f=fixture(t);await f.open({aiOff:true});await f.browser();await f.api();
  f.clock.now+=6*60_000;
  const before=f.state();
  assert.deepEqual(before.managedCandidates,[{id:projectId,name:project.name}]);
  const exec=f.engine.db.exec;
  t.mock.method(f.engine.db,'exec',function(sql) {
    const result=exec.call(this,sql);
    if (sql==='BEGIN IMMEDIATE') f.clock.now+=1;
    return result;
  });
  const {id:sessionId,revision:expectedRevision}=before.session;
  assert.throws(()=>f.engine.mode({sessionId,expectedRevision,mode:'auto',backgroundConsent:true,
    projectIds:[projectId],allowEnable:false,allowPause:true}),/浏览器采样/u);
  const after=f.state();
  assert.deepEqual(after.session,before.session);
  assert.deepEqual(after.managedCandidates,[]);
  assert.deepEqual(after.actions,[]);
});

test('关闭中止在途监控模型并保留双源持续实采',async t=>{
  const f=fixture(t);await f.open({mode:'suggest',backgroundConsent:true});
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  f.analyze.mock.mockImplementationOnce(async({signal})=>{
    entered.resolve(signal);
    await release.promise;
    return {summary:'关闭后才返回',decisions:[]};
  });
  await f.browser();await f.api();
  const pending=f.model();
  try {
    const signal=await Promise.race([entered.promise,pending.then(()=>null)]);
    assert.ok(signal,f.state().rounds[0].analysisText);
    const {id:sessionId,revision:expectedRevision}=f.state().session;
    f.engine.mode({sessionId,expectedRevision,mode:'observe',aiOff:true});
    assert.equal(signal.aborted,true);
    assert.equal(f.state().session.aiOff,true);
    assert.equal(f.state().session.status,'running');
  } finally {release.resolve();await pending;}

  f.clock.now+=60_000;
  await f.browser();await f.browser();await f.api();await f.model();
  const closed=f.state();
  assert.equal(closed.rounds[0].at,f.clock.now);
  assert.equal(closed.rounds[0].analysisStatus,'off');
  assert.equal(closed.dualSourceStatus.browser.sampledAt,f.clock.now);
  assert.equal(closed.dualSourceStatus.api.sampledAt,f.clock.now);
  assert.deepEqual(f.read.mock.calls.map(call=>call.arguments[0].browserEdition),['zhiqing','legacy','zhiqing','legacy']);
  assert.equal(f.client.calls.length,12);
  assert.equal(f.analyze.mock.callCount(),1);
  assert.deepEqual(closed.decisions,[]);assert.deepEqual(closed.actions,[]);
});

test('切为关闭时保留在途两路读数，旧版本项目证据不能用于补授权',async t=>{
  const f=fixture(t);await f.open({mode:'suggest',backgroundConsent:true});
  await f.browser();await f.api();
  f.clock.now+=60_000;
  const browserStarted=Promise.withResolvers(),apiStarted=Promise.withResolvers(),release=Promise.withResolvers();
  f.read.mock.mockImplementationOnce(async({signal})=>{
    browserStarted.resolve(signal);
    await release.promise;
    signal.throwIfAborted();
    return {accountId,day,projects:[project]};
  });
  const report=f.client.readReportRange;
  f.client.readReportRange=async(...args)=>{
    apiStarted.resolve(args[3].signal);
    await release.promise;
    return report(...args);
  };
  const browser=f.browser(),api=f.api();
  try {
    const [browserSignal,apiSignal]=await Promise.all([
      Promise.race([browserStarted.promise,browser.then(()=>null)]),
      Promise.race([apiStarted.promise,api.then(()=>null)]),
    ]);
    assert.ok(browserSignal&&apiSignal,'关闭前两路应已发起读取');
    assert.deepEqual(f.state().managedCandidates,[{id:projectId,name:project.name}]);
    const {id:sessionId,revision:expectedRevision}=f.state().session;
    f.engine.mode({sessionId,expectedRevision,mode:'observe',aiOff:true});
    assert.deepEqual(f.state().managedCandidates,[]);
    assert.equal(browserSignal.aborted,false);
    assert.equal(apiSignal.aborted,false);
  } finally {release.resolve();await Promise.all([browser,api]);}

  await f.model();
  const closed=f.state();
  assert.equal(closed.session.aiOff,true);
  assert.equal(closed.dualSourceStatus.browser.status,'ok');
  assert.equal(closed.dualSourceStatus.api.status,'ok');
  assert.equal(closed.dualSourceStatus.browser.sampledAt,f.clock.now);
  assert.equal(closed.dualSourceStatus.api.sampledAt,f.clock.now);
  assert.equal(closed.rounds[0].analysisStatus,'off');
  assert.equal(f.analyze.mock.callCount(),0);
  f.clock.now+=10_000;await f.browser();await f.browser();
  assert.deepEqual(f.state().managedCandidates,[{id:projectId,name:project.name}]);
});

async function verifyAutomaticRevocation(t,mode) {
  const f=fixture(t);await f.open({aiOff:true});await f.browser();await f.api();
  const {id:sessionId,revision:expectedRevision}=f.state().session;
  f.engine.mode({sessionId,expectedRevision,mode:'auto',backgroundConsent:true,
    projectIds:[projectId],allowEnable:false,allowPause:true});
  f.analyze.mock.mockImplementation(async()=>({summary:'建议暂停',decisions:[
    {edition:'standard',projectId,action:'pause',reason:'消耗增长未产生付费'}]}));
  await f.browser();
  f.clock.now=start+60_000;await f.browser();await f.api();await f.model();
  f.clock.now=start+120_000;await f.browser();await f.api();await f.model();
  const [queued]=f.state().actions;
  assert.equal(queued?.status,'queued',f.state().rounds[0].analysisText);
  assert.equal(queued.source,'auto');assert.equal(queued.projectId,projectId);assert.equal(queued.desired,false);

  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const submit=t.mock.fn();
  f.engine.platform.setEnabled=async request=>{
    entered.resolve(request);
    await release.promise;
    if (request.permissionSignal.aborted || !request.checkAllowed()) return {status:'skipped'};
    submit(request);
    return {status:'verified',observed:request.enabled};
  };
  const pending=f.browser();
  try {
    const request=await Promise.race([entered.promise,pending.then(()=>null)]);
    assert.ok(request,'自动开关应到达模拟浏览器，等待正式提交');
    assert.equal(request.checkAllowed(),true);
    f.engine.mode({sessionId,expectedRevision:f.state().session.revision,mode,
      ...(mode==='observe'?{aiOff:true}:{backgroundConsent:true})});
    assert.equal(f.state().session.mode,mode);
    assert.equal(request.permissionSignal.aborted,true);
    assert.equal(request.checkAllowed(),false);
  } finally {release.resolve();await pending;}

  const previousAnalysisCount=f.analyze.mock.callCount();
  f.clock.now=start+180_000;await f.browser();await f.browser();await f.api();await f.model();
  const state=f.state();
  if (mode==='suggest') {
    assert.equal(state.rounds[0].analysisStatus,'done',state.rounds[0].analysisText);
    assert.equal(state.decisions[0].roundId,state.rounds[0].id);
    assert.equal(f.analyze.mock.callCount(),previousAnalysisCount+1);
  } else {
    assert.equal(state.session.aiOff,true);
    assert.equal(state.rounds[0].analysisStatus,'off');
    assert.equal(f.analyze.mock.callCount(),previousAnalysisCount);
  }
  assert.deepEqual(state.actions.map(({id,status})=>({id,status})),[{id:queued.id,status:'skipped'}]);
  assert.equal(submit.mock.callCount(),0);
}

test('补授权托管可排队暂停，切为监控或关闭会撤回尚未提交的自动开关',async t=>{
  await t.test('切为监控后继续判断',t=>verifyAutomaticRevocation(t,'suggest'));
  await t.test('切为关闭后继续采集',t=>verifyAutomaticRevocation(t,'observe'));
});


test('同户排期重叠时直接开场共享同一次 API 读取，零清单建议仍只能分析自己场次的双源证据',async t=>{
  const f=fixture(t);
  const scheduled=planCapture(f.engine.db,f.client,async ids=>assert.deepEqual(ids,[accountId]),()=>f.clock.now);
  try {
    f.engine.fusion.latestApi=scheduled.latestApi;
    for (const anchor of ['主播甲','主播乙']) savePlan(f.engine.db,{id:randomUUID(),anchor,douyinId:'offline',
      accountIds:[accountId],startsAt:new Date(start-60_000).toISOString(),endsAt:new Date(start+180_000).toISOString()});
    await f.open({mode:'suggest',backgroundConsent:true});
    await Promise.all([f.api(),scheduled.tick(),f.browser()]);
    const status=f.state().dualSourceStatus;
    assert.equal(f.client.calls.length,6);assert.equal(status.api.status,'ok');await f.model();
    assert.equal(f.analyze.mock.callCount(),1,f.state().rounds[0].analysisText);
    const {fusion}=JSON.parse(f.analyze.mock.calls[0].arguments[0].input);
    assert.equal(fusion.planId,null);assert.equal(fusion.api.planId,null);
    assert.deepEqual(f.state().actions,[]);
  } finally {await scheduled.close();}
});

test('手工关联排期且单独授权建议，排期结束后观察继续读取本户 API，AI 到期不再派发',async t=>{
  const f=fixture(t);
  const scheduled=planCapture(f.engine.db,f.client,async ids=>assert.deepEqual(ids,[accountId]),()=>f.clock.now);
  try {
    f.engine.fusion.latestApi=scheduled.latestApi;
    const {id:planId}=savePlan(f.engine.db,{id:randomUUID(),anchor:config.anchor,douyinId:'offline',accountIds:[accountId],
      startsAt:new Date(start-60_000).toISOString(),endsAt:new Date(start+60_000).toISOString()});
    await f.open({planId,mode:'suggest',backgroundConsent:true});
    await scheduled.tick();await f.api();await f.browser();await f.model();
    assert.equal(f.client.calls.length,6);assert.equal(f.analyze.mock.callCount(),1);
    f.clock.now+=60_000;
    await f.browser();assert.equal(f.state().session.mode,'observe');
    await scheduled.tick();await f.api();await f.browser();await f.browser();await f.model();
    assert.equal(f.client.calls.length,12);
    assert.equal(f.state().dualSourceStatus.api.sampledAt,start+60_000);
    assert.equal(f.analyze.mock.callCount(),1);assert.deepEqual(f.state().actions,[]);
  } finally {await scheduled.close();}
});

test('同一托管场已授权 A 仅暂停，零授权 B 的有效双源报告仍保存模型建议，关闭保留回查',async t=>{
  const f=fixture(t),{engine}=f,{db}=engine,ai=engine.planAI,signal=engine.shutdown.signal;
  const a='300000000000019',b=accountId;
  const plan=savePlan(db,{id:randomUUID(),anchor:config.anchor,douyinId:'测试',accountIds:[a,b],capturePolicy:'enabledAds',
    startsAt:new Date(start+60_000).toISOString(),endsAt:new Date(start+600_000).toISOString()},start);
  // B has a current enabled ad but no permission to change it. A is awaiting its next positive check.
  engine.accountCaptureAllowed=(id,account)=>id===plan.id && account===b;
  engine.planCandidateReader=(id,account)=>id===plan.id && account===a?[{id:'991',name:'A 的项目',enabled:false}]:[];
  const report=await captureApiSample(f.client,{accountId:b,reportEdition:'both'},start,signal,{clock:()=>start});
  engine.fusion.latestApi=scope=>scope.planId===plan.id && scope.accountId===b?
    {...report,company:plan.company,planId:plan.id,accountId:b,completedAt:start}:null;
  const grants=[{accountId:a,projectIds:['991'],allowPause:true,allowEnable:false},
    {accountId:b,projectIds:[],allowPause:false,allowEnable:false}];
  const context=ai.contexts([plan]).get(plan.id);
  const verified=await ai.candidates(plan,context,new Map(grants.map(g=>[g.accountId,g])));
  const opened=ai.apply(plan.id,{mode:'auto',backgroundConsent:true,goal:config.goal,grants,expectedRevision:context.summary.revision},verified);
  assert.equal(opened.mode,'auto');
  for (let i=0;i<6;i++) await f.browser();
  await f.model();await f.model();
  const members=ai.contexts([plan]).get(plan.id).shows,sid=members.get(b).id;
  const view=engine.state(sid);
  assert.equal(view.rounds[0].analysisStatus,'done',view.rounds[0].analysisText);
  assert.equal(view.decisions[0].decisions[0].action,'wait');
  const wall=enrichLivePlans(db,[plan],f.clock.now,{detail:true})[0];
  assert.equal(wall.status,'upcoming');
  assert.ok(wall.wall.activity.some(item=>item.accountId===b && item.action==='wait'));
  assert.equal(f.analyze.mock.callCount(),1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  ai.apply(plan.id,{mode:'observe',expectedRevision:ai.detail(plan).revision});
  for (let i=0;i<4;i++) {await f.browser();await f.model();}
  assert.equal(f.analyze.mock.callCount(),1);
  for (const s of members.values()) assert.equal(engine.need(s.id).status,'stopped');
  assert.deepEqual(engine.state(sid).decisions,view.decisions);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
});
