import assert from 'node:assert/strict';
import {channel} from 'node:diagnostics_channel';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {serve} from '../src/dashboard/server.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const advertisers={orgalpha:'9100000000000000001',orgbravo:'9100000000000000002'};
const projectId='7200000000000000001';
const config=company=>({accountId:advertisers[company],anchor:'离线主播',goal:'核实场次交接',mode:'observe',
  sampleSource:'browser',timeZone:'Asia/Taipei',intervalSec:300,allowEnable:false,allowPause:true,projectIds:[projectId]});
const companyApi=company=>'/company/'+company+'/api/';
const oldId=company=>'legacy:ledger-'+company;
const sessionPath=id=>'state?'+new URLSearchParams({sessionId:id});
const roundPath=id=>'round?'+new URLSearchParams({sessionId:id,id:'round-1'});
const conversationPath=id=>'conversation?'+new URLSearchParams({sessionId:id});

function seedMonitorLedger(directory) {
  const path=join(directory,'oceanengine-ad-monitor-public','0.2e');
  mkdirSync(path,{recursive:true,mode:0o700});
  const db=new DatabaseSync(join(path,'sessions.sqlite3'));
  try {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,anchor TEXT,accounts TEXT);
      CREATE TABLE rounds(session_id TEXT,round_id TEXT,result TEXT);`);
    const add=db.prepare('INSERT INTO sessions VALUES(?,?,?)');
    const round=db.prepare('INSERT INTO rounds VALUES(?,?,?)');
    for (const [name,ids] of [['orgalpha',[advertisers.orgalpha]],['orgbravo',[advertisers.orgbravo]],
      ['mixed',Object.values(advertisers)],['unknown',['9100000000000000003']]]) {
      const id='ledger-'+name;
      add.run(id,'私有历史-'+name,JSON.stringify(ids));
      round.run(id,'round-1',JSON.stringify({dayTotals:{spendYuan:1},accounts:ids.map(accountId=>({accountId}))}));
    }
  } finally {db.close();}
}

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'ocean-session-directory-'));
  const directory=join(root,'dashboard');
  const isolatedCodex=join(root,'test-codex');
  const env={CODEX_HOME:isolatedCodex,OCEANENGINE_KNOWLEDGE_DB:join(root,'knowledge.sqlite3')};
  const original=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  let app;
  t.after(async()=>{
    try {await app?.close();} finally {
      for (const [key,value] of Object.entries(original)) {
        if (value===undefined) delete process.env[key]; else process.env[key]=value;
      }
      rmSync(root,{recursive:true,force:true});
    }
  });
  Object.assign(process.env,env);
  seedMonitorLedger(isolatedCodex);

  const offline=new Set(),calls=[];
  const allowed={orgalpha:[advertisers.orgalpha],orgbravo:[advertisers.orgbravo]};
  const unexpected=method=>async()=>{
    calls.push(method);
    throw new Error('意外的离线调用 '+method);
  };
  const reportClient={readReportRange:unexpected('daily'),readReportDetails:unexpected('details')};
  const reportClients={orgalpha:reportClient,orgbravo:reportClient,directory:{
    async accounts(company) {
      if (offline.has(company)) throw Object.assign(new Error('模拟开户目录服务中断'),{status:503});
      return {advertisers:allowed[company].map(advertiserId=>({advertiserId,name:'测试户'}))};
    },
    close(){}
  }};
  const ledger={
    configure:unexpected('configure'),closing:unexpected('closing'),proof:unexpected('proof'),record:unexpected('record'),
    async end(session,verified) {
      calls.push(['end',session.id,verified]);
      return {outcome:'handed_off'};
    },
  };
  const platform={capture:unexpected('capture'),setEnabled:unexpected('switch'),verifyStopped:unexpected('verify')};
  const ai={status:async()=>({connected:true,sharing:true,pending:false}),cachedModels:async()=>['fixture-model'],
    analyze:unexpected('analyze'),close(){}};
  async function open(worker=false) {
    app=await serve({port:0,directory,worker,includeHistory:true,reportClients,platform,ledger,ai});
  }
  async function request(path,status=200,payload,csrf) {
    const options=payload===undefined ? undefined : {method:'POST',
      headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(payload)};
    const response=await fetch(app.url+path,options);
    const value=await response.json();
    assert.equal(response.status,status,path+' '+JSON.stringify(value));
    return value;
  }
  return {directory,calls,offline,allowed,ai,platform,open,request,get url(){return app.url;}};
}

function seedEvidence(db,sid) {
  db.prepare(`INSERT INTO samples(id,sid,at,rev,data,summary,analysis)
    VALUES('round-1',?,1,1,?,'{}','off')`).run(sid,JSON.stringify({projects:[{id:projectId,name:'本地已存项目'}]}));
  db.prepare(`INSERT INTO conversation(sid,id,at,model,question,answer,status,round_id)
    VALUES(?,'turn-1',1,'fixture-model','本场进度？','上轮已入账','done','round-1')`).run(sid);
}

async function checkSavedEvidence(f,sid) {
  const owner=companyApi('orgalpha'),other=companyApi('orgbravo');
  assert.equal((await f.request(owner+roundPath(sid))).projects[0].name,'本地已存项目');
  assert.equal((await f.request(owner+conversationPath(sid))).turns[0].answer,'上轮已入账');
  for (const path of [roundPath(sid),conversationPath(sid)]) {
    const result=await f.request(other+path,404);
    assert.doesNotMatch(JSON.stringify(result),/本地已存项目|上轮已入账/);
  }
}

test('单公司目录中断时局部隐藏旧账本，本地场次可查看、交接并撤权，两家公司各用自己的令牌',async t=>{
  const f=fixture(t);
  await f.open();
  const dd=companyApi('orgalpha'),td=companyApi('orgbravo');
  const shared=await f.request('/api/settings');
  await f.request('/api/settings',200,{model:'fixture-model'},shared.csrf);
  const d=(await f.request(dd+'state')).csrf,other=(await f.request(td+'state')).csrf;
  assert.notEqual(d,other);
  const {sessionId:sid}=await f.request(dd+'start',200,{...config('orgalpha'),mode:'suggest',
    reviewConsent:true,backgroundConsent:true},d);
  const {sessionId:tid}=await f.request(td+'start',200,{...config('orgbravo'),sampleSource:'api',
    projectIds:[],allowPause:false},other);
  const db=new DatabaseSync(join(f.directory,'companies','orgalpha','dashboard.sqlite3'));
  try {seedEvidence(db,sid);} finally {db.close();}
  assert.equal((await f.request(dd+sessionPath(oldId('orgalpha')))).rounds[0].id,'round-1');
  assert.equal((await f.request(dd+roundPath(oldId('orgalpha')))).id,'round-1');

  f.offline.add('orgalpha');
  for (const path of ['state',sessionPath(sid)]) {
    const view=await f.request(dd+path);
    assert.equal(view.session.id,sid);
    assert.equal(view.csrf,d);
    assert.deepEqual(view.sessions.map(s=>s.id),[sid]);
    assert.match(view.historyUnavailable,/历史|目录|归属/);
    assert.doesNotMatch(JSON.stringify(view),/私有历史-/);
  }
  const healthy=await f.request(td+'state');
  assert.deepEqual(new Set(healthy.sessions.map(s=>s.id)),new Set([tid,oldId('orgbravo')]));
  assert.ok(!healthy.historyUnavailable);
  await checkSavedEvidence(f,sid);
  await f.request(td+sessionPath(sid),404);
  await f.request(dd+'stop',403,{sessionId:sid,closeProjects:false},other);
  await f.request(td+'stop',404,{sessionId:sid,closeProjects:false},other);
  await f.request(dd+'stop',403,{company:'orgbravo',sessionId:sid,closeProjects:false},d);
  for (const path of [sessionPath(oldId('orgalpha')),roundPath(oldId('orgalpha'))]) {
    const denied=await f.request(dd+path,503);
    assert.doesNotMatch(JSON.stringify(denied),/私有历史-|round-1/);
  }
  const dates='advertiserId='+advertisers.orgalpha+'&startDate=2026-10-01&endDate=2026-10-01';
  await f.request('/api/reports/orgalpha/daily?'+dates,503);
  await f.request('/api/reports/orgalpha/details?'+dates+'&level=ad&page=1',503);
  await f.request(dd+'start',503,config('orgalpha'),d);
  await f.request(dd+'switch',503,{sessionId:sid,projectId,expected:true,enabled:false,key:'directory-offline'},d);
  await f.request(dd+'stop',503,{sessionId:sid,closeProjects:true},d);
  const running=await f.request(dd+sessionPath(sid));
  assert.equal(running.session.status,'running');
  assert.equal(running.aiReview.status,'armed');
  assert.deepEqual(running.actions,[]);
  await f.request(dd+'review/cancel',200,{sessionId:sid},d);
  assert.equal((await f.request(dd+sessionPath(sid))).aiReview.status,'cancelled');
  await f.request(dd+'mode',200,{sessionId:sid,mode:'observe'},d);
  assert.equal((await f.request(dd+sessionPath(sid))).session.mode,'observe');
  await f.request(dd+'mode',503,{sessionId:sid,mode:'suggest',backgroundConsent:true,reviewConsent:true},d);
  assert.equal((await f.request(dd+sessionPath(sid))).aiReview.status,'cancelled');
  for (let i=0;i<2;i++) await f.request(dd+'stop',200,{sessionId:sid,closeProjects:false},d);
  assert.equal((await f.request(dd+sessionPath(sid))).session.status,'ending');
  assert.equal((await f.request(td+sessionPath(tid))).session.status,'running');
  assert.deepEqual(f.calls,[]);

  f.offline.clear();
  const recovered=await f.request(dd+'state');
  assert.ok(!recovered.historyUnavailable);
  assert.deepEqual(new Set(recovered.sessions.map(s=>s.id)),new Set([sid,oldId('orgalpha')]));
  assert.equal((await f.request(dd+sessionPath(oldId('orgalpha')))).session.anchor,'私有历史-orgalpha');
  assert.equal((await f.request(dd+roundPath(oldId('orgalpha')))).id,'round-1');
  for (const outside of ['orgbravo','mixed','unknown']) {
    await f.request(dd+sessionPath(oldId(outside)),404);
    await f.request(dd+roundPath(oldId(outside)),404);
  }
  f.allowed.orgalpha=[];
  assert.deepEqual((await f.request(dd+'state')).sessions.map(s=>s.id),[sid]);
  await f.request(dd+sessionPath(oldId('orgalpha')),404);
  await f.request(dd+roundPath(oldId('orgalpha')),404);
  await f.request('/api/reports/orgalpha/daily?'+dates,403);
  await f.request(dd+'start',403,config('orgalpha'),d);
});

function putShow(db,id,config,status,mode='observe') {
  db.prepare('INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,1,?,?,0)')
    .run(id,JSON.stringify(config),status,mode);
}

function putActivePlanMember(db,id) {
  const local=config('orgalpha'),now=Date.now(),planId='11111111-1111-4111-8111-111111111111';
  savePlan(db,{id:planId,anchor:local.anchor,douyinId:'local',accountIds:[local.accountId],
    startsAt:new Date(now-60_000).toISOString(),endsAt:new Date(now+60_000).toISOString(),autoCollect:false});
  db.exec('UPDATE settings SET shared_connection=1');
  putShow(db,id,{...local,planAiMember:true,planId},'running');
}

test('另一家公司同时有 API 和浏览器场次时，独立浏览器开场仍须等待交接',async t=>{
  const f=fixture(t),td=companyApi('orgbravo');
  const seed=openDashboard(join(f.directory,'companies','orgalpha'),{company:'orgalpha'});
  try {
    putShow(seed.db,'a-api',{...config('orgalpha'),sampleSource:'api',reportEdition:'both',projectIds:[]},'running');
    putActivePlanMember(seed.db,'z-browser');
  } finally {seed.close();}
  await f.open();
  const {csrf}=await f.request(td+'state?tokenOnly=1');
  const denied=await f.request(td+'start',409,config('orgbravo'),csrf);
  assert.match(denied.error,/另一个工作区/);
  assert.deepEqual(f.calls,[]);
});

async function waitForHandoff(db,sid) {
  const status=db.prepare('SELECT status FROM shows WHERE id=?');
  const deadline=Date.now()+5000;
  while (status.get(sid).status!=='stopped' && Date.now()<deadline) await delay(25);
  assert.equal(status.get(sid).status,'stopped','后台应独立完成本地交接');
}

test('首次迁移等候两家公司目录时只执行本地交接，恢复后空公司库仅导入已核实的本公司历史',async t=>{
  const f=fixture(t),dd=companyApi('orgalpha'),td=companyApi('orgbravo');
  const source=openDashboard(f.directory);
  try {
    putShow(source.db,'pre-split-dd',config('orgalpha'),'stopped');
    putShow(source.db,'pre-split-td',config('orgbravo'),'stopped');
    putShow(source.db,'pre-split-unowned',{...config('orgalpha'),accountId:'9100000000000000003'},'stopped');
  } finally {source.close();}
  const localDir=join(f.directory,'companies','orgalpha');
  const local=openDashboard(localDir,{company:'orgalpha'});
  const sid='desk-00000000-0000-4000-8000-000000000001';
  try {
    local.db.exec('UPDATE settings SET shared_connection=1');
    putShow(local.db,sid,config('orgalpha'),'running','suggest');
    seedEvidence(local.db,sid);
    local.db.prepare("INSERT INTO ai_reviews(sid,model,status) VALUES(?,'fixture-model','armed')").run(sid);
    putShow(local.db,'previous',config('orgalpha'),'stopped');
    local.db.exec("INSERT INTO ai_reviews(sid,model,status) VALUES('previous','fixture-model','pending')");
  } finally {local.close();}
  f.offline.add('orgalpha');
  f.offline.add('orgbravo');
  await f.open(true);
  const saved=new DatabaseSync(join(localDir,'dashboard.sqlite3'),{readOnly:true});
  t.after(()=>saved.close());
  const first=await f.request(dd+sessionPath(sid));
  const csrf=first.csrf;
  assert.equal(first.session.id,sid);
  assert.ok(first.historyUnavailable);
  assert.deepEqual(new Set(first.sessions.map(s=>s.id)),new Set([sid,'previous']));
  assert.equal(first.aiReview.status,'armed');
  await checkSavedEvidence(f,sid);
  await f.request(dd+'mode',200,{sessionId:sid,mode:'observe'},csrf);
  assert.equal((await f.request(dd+sessionPath(sid))).aiReview.status,'cancelled');

  // A working directory for this one company is insufficient for the first import.
  f.offline.delete('orgalpha');
  await f.request(dd+'switch',503,{sessionId:sid,projectId,expected:true,enabled:false,key:'directory-pending'},csrf);
  f.offline.add('orgalpha');
  await f.request(dd+'stop',200,{sessionId:sid,closeProjects:false},csrf);
  await waitForHandoff(saved,sid);
  assert.deepEqual(f.calls,[['end',sid,false]]);
  assert.equal(saved.prepare("SELECT status FROM ai_reviews WHERE sid='previous'").get().status,'pending',
    '等待归属迁移期间，本地交接不能启动其他队列');
  assert.equal(saved.prepare("SELECT 1 FROM sqlite_schema WHERE name='company_history_import'").get(),undefined);
  assert.equal(saved.prepare("SELECT 1 FROM shows WHERE id LIKE 'pre-split-%'").get(),undefined);

  f.offline.clear();
  const migrated=await f.request(td+'state');
  assert.deepEqual(new Set(migrated.sessions.map(s=>s.id)),new Set(['pre-split-td',oldId('orgbravo')]));
  assert.ok(!migrated.historyUnavailable);
  assert.equal((await f.request(td+sessionPath('pre-split-td'))).session.accountId,advertisers.orgbravo);
  const existing=await f.request(dd+sessionPath(sid));
  assert.equal(existing.session.status,'stopped');
  assert.equal(saved.prepare("SELECT 1 FROM shows WHERE id LIKE 'pre-split-%'").get(),undefined);
});

test('首次迁移期间重启，已登记的停止会继续完成，因本地账本阻塞的停止可由人工恢复',async t=>{
  const f=fixture(t);
  openDashboard(f.directory).close();
  const root=join(f.directory,'companies');
  const browserId='desk-00000000-0000-4000-8000-000000000002';
  const apiId='desk-00000000-0000-4000-8000-000000000003';
  const browser=openDashboard(join(root,'orgalpha'),{company:'orgalpha'});
  try {
    putActivePlanMember(browser.db,'a-running');
    putShow(browser.db,browserId,config('orgalpha'),'ending');
    browser.db.prepare('UPDATE shows SET blocked=? WHERE id=?').run('本地账本正被占用',browserId);
  } finally {browser.close();}
  const localApi=openDashboard(join(root,'orgbravo'),{company:'orgbravo'});
  try {
    putShow(localApi.db,apiId,{...config('orgbravo'),sampleSource:'api',reportEdition:'both',
      projectIds:[],allowPause:false},'ending');
  } finally {localApi.close();}
  for (const company of ['orgalpha','orgbravo']) f.offline.add(company);
  await f.open(true);
  const db=new DatabaseSync(join(root,'orgbravo','dashboard.sqlite3'),{readOnly:true});
  try {await waitForHandoff(db,apiId);} finally {db.close();}
  assert.deepEqual(f.calls,[]);

  const dd=companyApi('orgalpha');
  const current=await f.request(dd+sessionPath(browserId));
  assert.equal(current.session.blocked,'本地账本正被占用');
  await f.request(dd+'resume',200,{sessionId:browserId},current.csrf);
  const resumed=new DatabaseSync(join(root,'orgalpha','dashboard.sqlite3'),{readOnly:true});
  try {await waitForHandoff(resumed,browserId);} finally {resumed.close();}
  assert.deepEqual(f.calls,[['end',browserId,false]]);
});

function observePosts(t,url) {
  const responses=new Map(),host=new URL(url).host;
  const starts=channel('http.server.request.start');
  const observe=({request,response})=>{
    if (request.method==='POST' && request.headers.host===host) responses.set(request.url,response);
  };
  starts.subscribe(observe);
  t.after(()=>starts.unsubscribe(observe));
  return responses;
}

function within(promise) {
  return Promise.race([promise,delay(5000,null,{ref:false}).then(()=>assert.fail('本地测试请求未在期限内完成'))]);
}

test('单笔开关已领取最终许可，目录中断时停止先撤权再等许可交付，后续回读可独立完成',async t=>{
  const f=fixture(t),dd=companyApi('orgalpha');
  const sid='desk-00000000-0000-4000-8000-000000000004';
  const local=openDashboard(join(f.directory,'companies','orgalpha'),{company:'orgalpha'});
  try {
    putShow(local.db,sid,config('orgalpha'),'running');
    local.db.prepare('UPDATE shows SET applied=revision,next_at=? WHERE id=?').run(Date.now()+300_000,sid);
  } finally {local.close();}
  const committed=Promise.withResolvers(),revoked=Promise.withResolvers(),readback=Promise.withResolvers();
  let delivered,readbackFinished=false;
  f.platform.setEnabled=async request=>{
    delivered=request.onBrowserCommit(Date.now()+8000);
    request.permissionSignal.addEventListener('abort',()=>revoked.resolve(),{once:true});
    committed.resolve(request);
    await readback.promise;
    readbackFinished=true;
    return {status:'skipped',note:'模拟平台未执行点击'};
  };
  await f.open(true);
  const responses=observePosts(t,f.url);
  try {
    const {csrf}=await f.request(dd+sessionPath(sid));
    await f.request(dd+'switch',200,{sessionId:sid,projectId,expected:true,enabled:false,key:'permit-handback'},csrf);
    const operation=await within(committed.promise);
    const shared=await f.request('/api/settings');
    // A manual switch retains its authorization when the model changes.
    await within(f.request('/api/settings',200,{model:'fixture-model'},shared.csrf));
    assert.equal(operation.permissionSignal.aborted,false);

    f.offline.add('orgalpha');
    const stop=f.request(dd+'stop',200,{sessionId:sid,closeProjects:false},csrf);
    await within(Promise.race([revoked.promise,stop.then(()=>assert.fail('停止回执先于权限撤销'))]));
    const state=await f.request(dd+sessionPath(sid));
    assert.equal(state.session.status,'ending');
    assert.ok(state.historyUnavailable);
    assert.equal(operation.checkAllowed(),false);
    assert.equal(responses.get(dd+'stop').headersSent,false);
    delivered();
    delivered=undefined;
    assert.deepEqual(await within(stop),{ok:true});
    assert.equal(readbackFinished,false);
  } finally {
    delivered?.();
    readback.resolve();
  }
});

test('模式撤权仅等待本公司失效许可，共享模型和断开连接在两家公司的授权更新后再返回',async t=>{
  const f=fixture(t),dd=companyApi('orgalpha'),td=companyApi('orgbravo');
  let connected=true;
  f.ai.modelEfforts=()=>({'fixture-model':['high']});
  f.ai.status=async()=>({connected,sharing:connected,pending:false});
  f.ai.disconnect=async()=>{connected=false;return f.ai.status();};
  await f.open();
  const responses=observePosts(t,f.url);
  const shared=(await f.request('/api/settings')).csrf;
  await f.request('/api/settings',200,{model:'fixture-model'},shared);
  const d=(await f.request(dd+'state')).csrf,other=(await f.request(td+'state')).csrf;
  const input=owner=>({...config(owner),sampleSource:'api',mode:'suggest',backgroundConsent:true,reviewConsent:true,
    allowPause:false,projectIds:[]});
  const {sessionId:sid}=await f.request(dd+'start',200,input('orgalpha'),d);
  const {sessionId:tid}=await f.request(td+'start',200,input('orgbravo'),other);

  const gates=new Map();
  function hold(company) {
    const gate={entered:Promise.withResolvers(),release:Promise.withResolvers(),observed:false};
    gates.set(company,gate);
    return gate;
  }
  function release(company) {
    gates.get(company).release.resolve();
    gates.delete(company);
  }
  t.mock.method(Dashboard.prototype,'waitForRevokedSubmission',function(){
    const {company}=this.db.prepare('SELECT company FROM workspace_owner WHERE id=1').get();
    const gate=gates.get(company);
    if (!gate) return Promise.resolve();
    gate.observed=true;
    gate.entered.resolve();
    return gate.release.promise;
  });
  try {
    const ding=hold('orgalpha'),tian=hold('orgbravo');
    const settings=f.request('/api/settings',200,{model:'fixture-model',reasoningEffort:'high'},shared);
    await within(ding.entered.promise);
    for (const [prefix,id] of [[dd,sid],[td,tid]]) {
      const state=await f.request(prefix+sessionPath(id));
      assert.equal(state.settings.reasoningEffort,'high');
      assert.equal(state.session.revision,2);
    }
    assert.equal(responses.get('/api/settings').headersSent,false);
    release('orgalpha');
    await within(tian.entered.promise);
    await f.request('/api/settings');
    assert.equal(responses.get('/api/settings').headersSent,false);
    release('orgbravo');
    await within(settings);

    f.offline.add('orgalpha');
    const local=hold('orgalpha');
    const remote=hold('orgbravo');
    const mode=f.request(dd+'mode',200,{sessionId:sid,mode:'observe'},d);
    await within(local.entered.promise);
    const changed=await f.request(dd+sessionPath(sid));
    assert.equal(changed.session.mode,'observe');
    assert.equal(changed.aiReview.status,'cancelled');
    assert.equal((await f.request(td+sessionPath(tid))).session.mode,'suggest');
    assert.equal(responses.get(dd+'mode').headersSent,false);
    release('orgalpha');
    await within(mode);
    await within(f.request(dd+'review/cancel',200,{sessionId:sid},d));
    assert.equal(remote.observed,false);

    const disconnect=f.request('/api/disconnect',200,{},shared);
    await within(remote.entered.promise);
    const paused=await f.request(td+sessionPath(tid));
    assert.equal(paused.connection.connected,false);
    assert.equal(paused.session.mode,'observe');
    assert.equal(paused.aiReview.status,'cancelled');
    assert.equal(responses.get('/api/disconnect').headersSent,false);
    release('orgbravo');
    assert.equal((await within(disconnect)).connected,false);
    const failedConnection=hold('orgalpha');
    f.ai.begin=async()=>{throw Object.assign(new Error('模拟登录请求冲突'),{status:409});};
    const reconnect=f.request('/api/connect',409,{},shared);
    await within(failedConnection.entered.promise);
    assert.equal(responses.get('/api/connect').headersSent,false);
    release('orgalpha');
    assert.equal((await within(reconnect)).error,'模拟登录请求冲突');
    assert.deepEqual(f.calls,[]);
  } finally {
    for (const gate of gates.values()) gate.release.resolve();
  }
});
