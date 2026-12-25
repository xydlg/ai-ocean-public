import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createChatGPT } from '../src/dashboard/chatgpt.mjs';
import { shareScope } from '../src/dashboard/chatgpt-protocol.mjs';
import { serve } from '../src/dashboard/server.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {createCompanyReportClients} from '../src/dashboard/classified-report-clients.mjs';
import {openSharedSettings} from '../src/dashboard/shared-settings.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {managedReportClient} from './helpers/managed-report-client.mjs';
import { openDashboard } from '../src/dashboard/store.mjs';

const aiSecret = 'fixture-private-bearer-never-send-to-web';

async function sharedSettings(app) {
  const res=await fetch(app.url+'/api/settings');
  const body=await res.text();
  assert.equal(res.status,200,body);
  assert.ok(!body.includes(aiSecret));
  return JSON.parse(body);
}
function postShared(app,path,csrf,input={}) {
  return fetch(app.url+'/api/'+path,{method:'POST',
    headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(input)});
}

async function fixture(t,{platform,ledger={},reportClient,reportClients,worker=false}={}) {
  const directory = await mkdtemp(join(tmpdir(), 'ocean-dashboard-http-'));
  const ai = {
    token: aiSecret,
    connected: false,
    sharing: false,
    begins: 0,
    publicState() {
      return { connected: this.connected, sharing: this.sharing, pending: false,
        ...(this.connected ? {account:'test@example.invalid'} : {}) };
    },
    async status() { return this.publicState(); },
    async begin() {
      this.begins++;
      return { url: 'https://auth.openai.com/api/accounts/authorize?state=fixture' };
    },
    async models() {
      if (!this.connected || !this.sharing) throw new Error('尚未授权使用订阅');
      return ['test-model'];
    },
    modelEfforts() { return this.connected && this.sharing ? {'test-model':['low','max']} : {}; },
    async disconnect() { this.connected = false; this.sharing = false; return this.publicState(); },
    async analyze() { assert.fail('HTTP 测试不运行推理'); },
    close() {}
  };
  const directoryFor=ids=>({async listReportAccounts(){
    return {advertisers:ids.map(id=>({advertiserId:id,name:'测试账户'+id}))};
  }});
  const clients=reportClients ?? (reportClient ? {orgalpha:reportClient} : {
    orgalpha:directoryFor([start.accountId,'90000001235','123']),orgbravo:directoryFor(['90000001236']),
  });
  const app = await serve({ directory, port:0, ai, platform, ledger, reportClients:clients, worker, includeHistory:false });
  t.after(async () => {
    try { await app.close(); }
    finally { await rm(directory, {recursive:true, force:true}); }
  });
  const request = async (path, options={}) => {
    const business=path.startsWith('/api/') && !path.startsWith('/api/reports/') && path!=='/api/health';
    const res = await fetch(app.url + (business?'/company/orgalpha':'') + path, options);
    const body = await res.text();
    assert.ok(!body.includes(aiSecret), 'HTTP 响应不得包含提供方私有凭证');
    return {res, body};
  };
  async function state() {
    const {res,body}=await request('/api/state');
    assert.equal(res.status,200);
    return JSON.parse(body);
  }
  const csrf=reportClient || reportClients ? '' : (await state()).csrf;
  function post(path, input, headers={}) {
    return request(path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf,...headers},
      body: JSON.stringify(input)});
  }
  return {app,ai,request,state,post,csrf,directory};
}

const start = { mode:'observe',anchor:'测试主播',goal:'观察本场新增付费',accountId:'90000001234',intervalSec:300,
  timeZone:'Asia/Taipei',projectIds:[],allowPause:false,allowEnable:false };

test('启动器使用本机健康接口确认双源开场和三态切换，无须读取广告账户或登录模型',async t=>{
  let reads=0;
  const f=await fixture(t,{reportClients:{orgalpha:{
    async listReportAccounts(){reads++;throw new Error('不可用的模拟账户目录');}
  }}});
  const {res,body}=await f.request('/api/health');
  assert.equal(res.status,200);
  assert.equal(res.headers.get('cache-control'),'no-store');
  const health=JSON.parse(body);
  assert.equal(health.application,'AI-Ocean Dashboard');
  assert.equal(health.dualSourceSessions,true);
  assert.equal(health.aiModeSwitching,true);
  assert.equal(health.managedDeliveryM1,true);
  assert.equal(health.managedDeliveryFull,true);
  assert.equal(reads,0);
  assert.equal(f.ai.begins,0);
});

const reports='/api/reports/orgalpha';
const reportId='90071992547409931234';
const advertiserList={advertisers:[{advertiserId:reportId,name:'测试报表户'}]};
const range={advertiserId:reportId,startDate:'2026-11-29',endDate:'2026-12-01'};
const dailyPath=reports+'/daily?'+new URLSearchParams(range);

test('公司由报表路径指定，列表、日报和明细都绑定该公司的客户端及授权目录',async t=>{
  const ids={orgalpha:reportId,orgbravo:'90071992547409931235'};
  const reads=[];
  const clients=Object.fromEntries(Object.entries(ids).map(([company,id])=>[company,{
    async listReportAccounts(){return {advertisers:[{advertiserId:id,name:'同名账户'}]};},
    async readReportRange(advertiserId){reads.push([company,advertiserId,'daily']);return {advertiserId};},
    async readReportDetails({advertiserId}){reads.push([company,advertiserId,'details']);return {advertiserId};},
  }]));
  const f=await fixture(t,{reportClients:clients});
  for (const path of ['/api/reports/accounts','/api/reports/other/accounts','/api/reports/daily?'+new URLSearchParams(range)]) {
    assert.equal((await f.request(path)).res.status,404);
  }
  for (const [company,id] of Object.entries(ids)) {
    const prefix='/api/reports/'+company;
    const foreignId=Object.values(ids).find(value=>value!==id);
    const list=await f.request(prefix+'/accounts');
    assert.equal(list.res.status,200);
    assert.deepEqual(JSON.parse(list.body).advertisers,[{advertiserId:id,name:'同名账户'}]);
    for (const type of ['daily','details']) {
      const url=prefix+'/'+type+'?'+new URLSearchParams({...range,advertiserId:id,...(type==='details'&&{level:'ad',page:1})});
      assert.equal((await f.request(url.replace(id,foreignId))).res.status,403);
      assert.equal((await f.request(url)).res.status,200);
    }
  }
  assert.deepEqual(reads,[['orgalpha',ids.orgalpha,'daily'],['orgalpha',ids.orgalpha,'details'],
    ['orgbravo',ids.orgbravo,'daily'],['orgbravo',ids.orgbravo,'details']]);
});

test('某公司未配置时目录和查询均返回不可用，另一家公司接口不被调用',async t=>{
  let calls=0;
  const f=await fixture(t,{reportClients:{orgalpha:{
    async listReportAccounts(){calls++;return advertiserList;},
    async readReportRange(){calls++;},async readReportDetails(){calls++;},
  }}});
  const prefix='/api/reports/orgbravo';
  for (const path of [prefix+'/accounts',prefix+'/daily?'+new URLSearchParams(range),
    prefix+'/details?'+new URLSearchParams({...range,level:'material',page:1})]) {
    assert.equal((await f.request(path)).res.status,503);
  }
  assert.equal(calls,0);
});

test('日报直查先核对授权账户，保留自然日和平台转化，查询不会创建监控或广告操作',async t=>{
  const totals={spendFen:53,impressions:12,clicks:4,conversions:2};
  const report={source:'oceanengine-api',...range,days:[{date:range.endDate,...totals}],totals};
  const calls=[];
  const f=await fixture(t,{reportClient:{
    async listReportAccounts() { calls.push('accounts'); return advertiserList; },
    async readReportRange(id,from,to) { calls.push([id,from,to]); return report; },
  }});
  assert.deepEqual(calls,[]);
  const allowed=await f.request(dailyPath);
  assert.equal(allowed.res.status,200);
  assert.deepEqual(JSON.parse(allowed.body),report);
  const denied=await f.request(dailyPath.replace(reportId,'90071992547409931235'));
  assert.equal(denied.res.status,403);
  assert.deepEqual(calls,['accounts',[reportId,range.startDate,range.endDate]]);
  const {sessions,actions,rounds}=await f.state();
  assert.deepEqual({sessions,actions,rounds},{sessions:[],actions:[],rounds:[]});
});

test('公司看板将两版日报的选择分别传给同户客户端',async t=>{
  const f=await fixture(t,{reportClient:{
    listReportAccounts:async()=>advertiserList,
    readReportRange:async(id,from,to,{edition,signal})=>{
      assert.ok(signal instanceof AbortSignal);
      return {advertiserId:id,edition};
    },
  }});
  const versions=['standard','marketing'];
  const results=await Promise.all(versions.map(edition=>f.request(dailyPath+'&edition='+edition)));
  results.forEach(({res,body},i)=>{
    assert.equal(res.status,200);
    assert.deepEqual(JSON.parse(body),{advertiserId:reportId,edition:versions[i]});
  });
});

test('报表 GET 同源和参数检查覆盖两个入口，拒绝重复字段或非查询方法',async t=>{
  const calls=[];
  const f=await fixture(t,{reportClient:{
    async listReportAccounts() { calls.push('accounts'); return advertiserList; },
    async readReportRange() { calls.push('daily'); return {}; },
  }});
  for (const path of [reports+'/accounts',dailyPath]) {
    assert.equal((await f.request(path,{headers:{Origin:'https://example.invalid'}})).res.status,403);
    assert.equal((await f.request(path,{headers:{'Sec-Fetch-Site':'cross-site'}})).res.status,403);
    assert.equal((await f.post(path,{})).res.status,405);
  }
  for (const path of [reports+'/accounts?extra=1',reports+'/daily?advertiserId='+reportId,
    dailyPath+'&edition=both',dailyPath+'&edition=marketing&edition=marketing',
    dailyPath+'&startDate='+range.startDate,dailyPath+'&extra=1',dailyPath.replace(reportId,'01'),
    dailyPath.replace(range.endDate,'2026-11-31'),dailyPath.replace(range.endDate,'2027-12-31')]) {
    assert.equal((await f.request(path)).res.status,400,path);
  }
  assert.deepEqual(calls,[]);
});

test('多个标签同时获取报表账户时共用在途请求，随后读取命中缓存',async t=>{
  const entered=Promise.withResolvers(), release=Promise.withResolvers(), secondReached=Promise.withResolvers();
  let calls=0;
  const f=await fixture(t,{reportClient:{
    async listReportAccounts() {
      calls++;
      entered.resolve();
      await release.promise;
      return advertiserList;
    },
    async readReportRange() { assert.fail('列账户不应查询日报'); },
  }});
  const path=reports+'/accounts';
  const requests=channel('http.server.request.start');
  const observe=({request})=>{
    if (request.headers.host===new URL(f.app.url).host && request.headers['x-test-tab']==='reports-second') {
      secondReached.resolve();
    }
  };
  requests.subscribe(observe);
  try {
    const first=f.request(path);
    await Promise.race([entered.promise,first.then(({res})=>assert.fail('上游调用前返回了 HTTP '+res.status))]);
    const second=f.request(path,{headers:{'X-Test-Tab':'reports-second'}});
    await secondReached.promise;
    await nextTurn();
    release.resolve();
    for (const answer of await Promise.all([first,second,f.request(path)])) {
      assert.equal(answer.res.status,200);
      assert.deepEqual(JSON.parse(answer.body).advertisers,advertiserList.advertisers);
    }
    assert.equal(calls,1);
  } finally {
    release.resolve();
    requests.unsubscribe(observe);
  }
});

test('报表身份失效仍向看板标记授权错误，便于清除同户旧结果',async t=>{
  const f=await fixture(t,{reportClient:{listReportAccounts:async()=>advertiserList,
    readReportRange:async()=>{throw Object.assign(new Error('报表身份失效'),{status:503,fatalAuth:true});}}});
  const {res,body}=await f.request(dailyPath+'&edition=standard');
  assert.equal(res.status,503);
  assert.deepEqual(JSON.parse(body),{error:'报表身份失效',fatalAuth:true});
});

test('报表上游限流时对调用方返回 429 和服务端提供的重试秒数',async t=>{
  const limited=()=>{ throw Object.assign(new Error('企业甲报表限流'),{status:429,retryAfter:47}); };
  for (const path of [reports+'/accounts',dailyPath]) {
    const f=await fixture(t,{reportClient:{
      listReportAccounts:path===dailyPath ? async()=>advertiserList : limited,
      readReportRange:limited,
    }});
    const {res}=await f.request(path);
    assert.equal(res.status,429);
    assert.equal(res.headers.get('retry-after'),'47');
  }
});

test('广告与素材明细限定账户、范围、层级和页码，共用日报并发额度',async t=>{
  const path=reports+'/details?'+new URLSearchParams({...range,level:'ad',page:1});
  const calls=[];
  const firstEntered=Promise.withResolvers(), secondEntered=Promise.withResolvers(), release=Promise.withResolvers();
  const f=await fixture(t,{reportClient:{
    async listReportAccounts() { return advertiserList; },
    async readReportDetails(params,{signal}) {
      assert.ok(signal instanceof AbortSignal);
      calls.push(params);
      (calls.length===1?firstEntered:secondEntered).resolve();
      await release.promise;
      const ad=params.level==='ad', idField=ad?'ad_id':'material_id';
      return {...params,source:'oceanengine-api',pageSize:20,total:ad?0:21,
        rows:ad?[]:[{id:'73',name:null,spendFen:3,impressions:6,clicks:1,conversions:0}],
        dataTopic:ad?'BASIC_DATA':'MATERIAL_DATA',idField,idLabel:ad?'广告ID':'素材ID',sortField:idField};
    },
    async readReportRange() { assert.fail('并发查询满额时不可访问上游'); },
  }});
  assert.equal((await f.post(path,{})).res.status,405);
  assert.equal((await f.request(path,{headers:{Origin:'https://example.invalid'}})).res.status,403);
  for (const invalid of [path+'&page=1',path+'&edition=other',path+'&edition=marketing&edition=standard',
    path.replace('&page=1',''),path.replace('page=1','page=01'),
    path.replace('page=1','page=1001'),path.replace('level=ad','level=unit'),
    path.replace(range.startDate,'2026-11-24')]) {
    assert.equal((await f.request(invalid)).res.status,400,invalid);
  }
  assert.equal((await f.request(path.replace(reportId,'90071992547409931235'))).res.status,403);
  assert.deepEqual(calls,[]);
  const first=f.request(path);
  try {
    await Promise.race([firstEntered.promise,first.then(({res})=>assert.fail('明细上游调用前返回了 HTTP '+res.status))]);
    const second=f.request(path.replace('level=ad&page=1','level=material&page=2&edition=marketing'));
    await Promise.race([secondEntered.promise,second.then(({res})=>assert.fail('素材上游调用前返回了 HTTP '+res.status))]);
    const limited=await f.request(dailyPath);
    assert.equal(limited.res.status,429);
    assert.ok(Number(limited.res.headers.get('Retry-After'))>0);
    release.resolve();
    for (const [answer,level] of [[await first,'ad'],[await second,'material']]) {
      assert.equal(answer.res.status,200);
      assert.equal(JSON.parse(answer.body).level,level);
    }
  } finally { release.resolve(); }
  assert.deepEqual(calls,[{...range,level:'ad',page:1},{...range,level:'material',page:2,edition:'marketing'}]);
  const {sessions,actions}=await f.state();
  assert.deepEqual({sessions,actions},{sessions:[],actions:[]});
});

test('保存的直播排期可在投流台回看，逐户盘点更新总数，详情和列表一致', async t=>{
  const f=await fixture(t);
  const plan={id:randomUUID(),anchor:start.anchor,douyinId:'test_host',accountIds:[start.accountId,'90000001235'],
    startsAt:new Date(Date.now()-60_000).toISOString(),endsAt:new Date(Date.now()+60_000).toISOString()};
  assert.equal((await f.post('/api/plans',plan)).res.status,200);
  const list='/api/live-plans', url=list+'/'+plan.id, units=url+'/units';
  assert.equal((await f.request(url,{headers:{Origin:'https://example.invalid'}})).res.status,403);
  assert.equal((await f.request(list+'?before=-1')).res.status,400);
  assert.equal((await f.request(list+'/'+randomUUID())).res.status,404);
  const read=async path=>JSON.parse((await f.request(path)).body);
  const saved=(await read(url)).plan;
  assert.equal(saved.status,'live');
  assert.equal(saved.unitCount,null);
  assert.equal(saved.spendFen,null);
  assert.equal(saved.accounts.length,2);
  const zhiqing={accountId:start.accountId,edition:'zhiqing',projectCount:2,premiumMaterialCount:3};
  assert.equal((await f.post(units,zhiqing,{'X-CSRF-Token':''})).res.status,403);
  assert.equal((await f.post(units,zhiqing)).res.status,200);
  assert.equal((await f.post(units,{...zhiqing,premiumMaterialCount:0})).res.status,409);
  assert.equal((await read(url)).plan.unitCount,null);
  assert.equal((await f.post(units,{accountId:plan.accountIds[1],edition:'legacy',unitCount:4})).res.status,200);
  assert.equal((await f.post('/api/start',{...start,planId:plan.id,accountId:plan.accountIds[1],
    projectIds:['1234'],allowPause:true})).res.status,400);
  assert.equal((await read(url)).plan.unitCount,null);
  assert.equal((await f.post(units,{accountId:plan.accountIds[1],edition:'zhiqing',projectCount:0,premiumMaterialCount:0})).res.status,200);
  assert.equal((await f.post(units,{accountId:start.accountId,edition:'legacy',unitCount:0})).res.status,200);
  const detail=(await read(url)).plan;
  const {accounts,wall,...summary}=detail;
  assert.deepEqual(wall,{samples:[],actions:[],activity:[]});
  assert.equal(detail.unitCount,null);
  assert.deepEqual(['total','marketing','standard'].map(key=>detail.aggregationRows[key].unitCount),[null,4,null]);
  assert.deepEqual(detail.aggregationRows.standard.unitBreakdown,{projectCount:2,targetTaskCount:null,premiumMaterialCount:3});
  assert.equal(detail.aggregationRows.total.accountCount,2);
  assert.deepEqual(accounts.map(account=>account.aggregationRows.total.unitCount),[null,4]);
  assert.deepEqual(summary.evidence.accounts.map(r=>r.accountId),plan.accountIds);
  const listed=(await read(list)).plans;assert.equal(listed.length,1);assert.deepEqual(listed[0].evidence.accounts,[]);
  // Only per-account details and long gap lists are omitted from the list response.
  const compact=structuredClone(summary);compact.evidence.accounts=[];
  for (const group of [compact.evidence,...Object.values(compact.evidence.versions)]) if (group.gapCount>8) {
    assert.equal(group.gapCount,group.gaps.length);group.gaps=[...group.gaps.slice(0,8),`另有 ${group.gapCount-8} 项缺口，请查看分户详情`];
  }
  assert.deepEqual(listed,[compact]);
  assert.equal((await f.state()).sessions.length,0);
  assert.equal((await f.post('/api/start',{...start,planId:plan.id,anchor:'其他主播'})).res.status,400);
  assert.equal((await f.post('/api/start',{...start,planId:plan.id,accountId:'123'})).res.status,400);
  assert.equal((await f.post('/api/start',{...start,planId:plan.id})).res.status,200);
  assert.equal((await f.state()).session.planId,plan.id);
});

test('公司工作台隔离排期、场次与写入令牌，未选公司和跨公司直达不返回业务数据',async t=>{
  const f=await fixture(t);
  const td='/company/orgbravo/api';
  const tdState=JSON.parse((await f.request(td+'/state')).body);
  assert.notEqual(tdState.csrf,f.csrf);
  assert.equal((await fetch(f.app.url+'/api/state')).status,404);
  assert.equal((await fetch(f.app.url+'/api/plans')).status,404);
  const other='90000001236';
  const plan={id:randomUUID(),anchor:start.anchor,douyinId:'test_host',accountIds:[start.accountId],
    startsAt:new Date(Date.now()-60_000).toISOString(),endsAt:new Date(Date.now()+60_000).toISOString()};
  const tdHeaders={'X-CSRF-Token':tdState.csrf};
  assert.equal((await f.post('/api/plans',{...plan,company:'orgbravo'})).res.status,403);
  assert.equal((await f.post(td+'/plans',{...plan,company:'orgalpha',accountIds:[other]},tdHeaders)).res.status,403);
  assert.equal((await f.post(td+'/plans',{...plan,accountIds:[other]})).res.status,403);
  assert.equal((await f.post('/api/plans',{...plan,accountIds:[start.accountId,other]})).res.status,403);
  assert.equal((await f.post(td+'/start',start,tdHeaders)).res.status,403);
  assert.equal((await f.post('/api/start',{...start,accountId:'11111111'})).res.status,403);
  const saved=await f.post('/api/plans',{...plan,company:'orgalpha'});
  assert.equal(saved.res.status,200);
  assert.equal(JSON.parse(saved.body).plan.company,'orgalpha');
  const created=await f.post('/api/start',{...start,planId:plan.id});
  assert.equal(created.res.status,200);
  const {sessionId}=JSON.parse(created.body);
  assert.deepEqual(JSON.parse((await f.request(td+'/live-plans')).body).plans,[]);
  assert.deepEqual(JSON.parse((await f.request(td+'/state')).body).sessions,[]);
  for (const path of [td+'/live-plans/'+plan.id,td+'/state?sessionId='+sessionId]) {
    assert.ok([403,404].includes((await f.request(path)).res.status),path);
  }
  assert.ok([403,404].includes((await f.post(td+'/stop',{sessionId},tdHeaders)).res.status));
  assert.equal((await f.state()).session.status,'running');
});

test('大屏 HTTP 详情按公司和排期只返回一笔已登记的原键指令',async t=>{
  const unexpected=t.mock.fn(()=>assert.fail('登记及读取日志时调用了平台或账本'));
  const f=await fixture(t,{worker:false,
    platform:{capture:unexpected,captureInventory:unexpected,setEnabled:unexpected,verifyStopped:unexpected},
    ledger:{configure:unexpected,record:unexpected,end:unexpected}});
  f.ai.connected=true;
  f.ai.sharing=true;
  const analyze=t.mock.method(f.ai,'analyze');
  const td='/company/orgbravo/api';
  const tdToken=JSON.parse((await f.request(td+'/state')).body).csrf;
  const now=Date.now();
  const plan={id:randomUUID(),anchor:start.anchor,douyinId:'http-test',accountIds:[start.accountId],autoCollect:false,
    startsAt:new Date(now-60_000).toISOString(),endsAt:new Date(now+600_000).toISOString()};
  const overlapping={...plan,id:randomUUID()};
  for (const item of [plan,overlapping]) assert.equal((await f.post('/api/plans',item)).res.status,200);
  assert.equal((await f.post(td+'/plans',{...plan,accountIds:['90000001236']},{'X-CSRF-Token':tdToken})).res.status,200);
  const session=await f.post('/api/start',{...start,planId:plan.id,projectIds:['0512'],allowPause:true});
  assert.equal(session.res.status,200,session.body);
  const {sessionId}=JSON.parse(session.body);
  const command={sessionId,projectId:'0512',expected:true,enabled:false,key:'http-retry-once'};
  const id='manual-'+command.key;
  for (let attempt=0;attempt<2;attempt++) {
    const registered=await f.post('/api/switch',command);
    assert.equal(registered.res.status,200,registered.body);
    assert.equal(JSON.parse(registered.body).id,id);
  }
  async function readWall(companyPath,planId) {
    const detail=await f.request(companyPath+'/live-plans/'+planId);
    assert.equal(detail.res.status,200,detail.body);
    return JSON.parse(detail.body).plan.wall;
  }
  const wall=await readWall('/api',plan.id);
  assert.deepEqual(wall.actions.map(row=>row.id),[id]);
  assert.deepEqual(wall.samples,[]);
  assert.equal(wall.activity.length,1);
  const [op]=wall.activity;
  assert.equal(op.kind,'operation');
  assert.equal(op.id,id);
  assert.equal(op.sessionId,sessionId);
  assert.equal(op.accountId,start.accountId);
  assert.equal(op.projectId,command.projectId);
  assert.equal(op.source,'manual');
  assert.equal(op.status,'queued');
  assert.equal(op.reason,'看板单笔开关指令');
  assert.deepEqual([op.expected,op.desired,op.observed,op.browserClick,op.readbackObserved],[true,false,null,null,null]);
  assert.deepEqual(op.events.map(e=>[e.phase,e.status,e.at]),[['queued','queued',op.at]]);
  for (const other of [await readWall('/api',overlapping.id),await readWall(td,plan.id)]) {
    assert.deepEqual(other,{actions:[],samples:[],activity:[]});
  }
  assert.equal(analyze.mock.callCount(),0);
  assert.equal(unexpected.mock.callCount(),0);
});

test('本机首页、设置入口及空库状态可用，静态资源与私有存储按路由分离',async t=>{
  const f=await fixture(t);
  const {res,body}=await f.request('/');
  assert.equal(res.status,200);
  assert.match(res.headers.get('content-type'),/^text\/html/);
  assert.equal(res.headers.get('cache-control'),'no-store');
  assert.match(body,/href="#settings"/);
  for (const [path,type] of [['/app.js','javascript'],['/style.css','css'],['/live-wall.mjs','javascript'],
    ['/api-reports.mjs','javascript'],['/live-wall.css','css']]) {
    const asset=await f.request(path);
    assert.equal(asset.res.status,200);
    assert.ok(asset.res.headers.get('content-type').includes(type));
    assert.ok(asset.body.length>100);
  }
  const state=await f.state();
  assert.deepEqual(state.sessions,[]);
  assert.deepEqual(state.actions,[]);
  assert.deepEqual(state.rounds,[]);
  assert.equal(state.session,null);
  assert.deepEqual(state.settings,{model:'',reasoningEffort:''});
  assert.deepEqual(state.connection,{connected:false,sharing:false,pending:false});
  assert.match(state.csrf,/^[A-Za-z0-9_-]{32,}$/);
  assert.ok(!body.includes(state.csrf));
  for (const path of ['/chatgpt/session.sqlite','/dashboard.sqlite3','/api/token']) {
    assert.equal((await f.request(path)).res.status,404);
  }
});

test('下线的演示模块和媒体均不可由看板读取',async t=>{
  const {app}=await fixture(t);
  for (const path of ['/wall-demo.mjs','/media/dashboard-demo.jpg','/media/dashboard-demo.mp4']) {
    assert.equal((await fetch(app.url+path,{headers:{Range:'bytes=0-15'}})).status,404);
  }
});

test('同源保护覆盖状态读取与表单写入，无有效许可的请求不会创建场次或打开登录',async t=>{
  const f=await fixture(t);
  for (const headers of [{'X-CSRF-Token':''},{'X-CSRF-Token':'incorrect'},{Origin:'https://example.invalid'},
    {'Sec-Fetch-Site':'cross-site'}]) {
    const out=await f.post('/api/connect',{},headers);
    assert.equal(out.res.status,403);
    assert.ok(!out.body.includes(f.csrf));
  }
  for (const headers of [{Origin:'https://example.invalid'},{'Sec-Fetch-Site':'cross-site'}]) {
    const out=await f.request('/api/state',{headers});
    assert.equal(out.res.status,403);
    assert.ok(!out.body.includes(f.csrf));
  }
  // node:http preserves the explicit Host header, independent of Fetch implementation differences.
  const invalidHost=await new Promise((resolve,reject)=>{
    get(f.app.url+'/api/state',{headers:{Host:'wrong.example.invalid'}},res=>{
      res.resume(); res.on('end',()=>resolve(res.statusCode));
    }).on('error',reject);
  });
  assert.equal(invalidHost,403);
  assert.equal(f.ai.begins,0);
  assert.equal((await f.post('/api/start',start,{'Content-Type':'text/plain'})).res.status,415);
  assert.equal((await f.state()).sessions.length,0);
});

test('连接与模型设置、首次场次、历史列表及退出后的观测状态保持一致',async t=>{
  const f=await fixture(t);
  assert.equal((await f.post('/api/start',{...start,mode:'suggest',backgroundConsent:true})).res.status,409);
  const connected=await f.post('/api/connect',{},{Origin:f.app.url});
  assert.equal(connected.res.status,200);
  assert.equal(new URL(JSON.parse(connected.body).url).hostname,'auth.openai.com');
  assert.equal(f.ai.begins,1);
  f.ai.connected=true;
  assert.equal((await f.post('/api/start',{...start,mode:'suggest',backgroundConsent:true})).res.status,409);
  f.ai.sharing=true;
  assert.deepEqual(JSON.parse((await f.post('/api/models',{})).body),{models:['test-model'],modelEfforts:{'test-model':['low','max']}});
  assert.equal((await f.post('/api/settings',{model:'other-model'})).res.status,400);
  assert.equal((await f.post('/api/settings',{model:'test-model'})).res.status,200);
  assert.equal((await f.post('/api/start',{...start,mode:'suggest',backgroundConsent:false})).res.status,400);
  const opened=await f.post('/api/start',{...start,mode:'suggest',backgroundConsent:true});
  assert.equal(opened.res.status,200);
  const {sessionId}=JSON.parse(opened.body);
  assert.match(sessionId,/^desk-/);
  const data=await f.state();
  assert.equal(data.session.id,sessionId);
  assert.equal(data.session.mode,'suggest');
  assert.equal(data.session.accountId,start.accountId);
  assert.equal(data.settings.model,'test-model');
  assert.deepEqual(data.models,['test-model']);
  assert.deepEqual(data.connection,{connected:true,sharing:true,pending:false,account:'test@example.invalid'});
  assert.deepEqual(data.sessions.map(s=>s.id),[sessionId]);
  assert.equal((await f.request('/api/state?sessionId=legacy%3Aunavailable')).res.status,404);
  assert.equal((await f.request('/api/round?sessionId=legacy%3Aunavailable&id=sample')).res.status,404);
  assert.equal((await f.post('/api/disconnect',{})).res.status,200);
  const after=await f.state();
  assert.equal(after.session.mode,'observe');
  assert.equal(after.connection.connected,false);
  assert.deepEqual(after.models,[]);
  assert.equal(after.actions.length,0);
});

test('本机设置和两公司旧入口共用连接与模型，各自校验写入令牌，断开后两边的场次都恢复只读',{timeout:8000},async t=>{
  const readOrgalpha=Promise.withResolvers(),readOrgbravo=Promise.withResolvers();
  const client=(id,read)=>({
    async listReportAccounts(){return {advertisers:[{advertiserId:id,name:'测试户'}]};},
    async readReportRange(){return {days:[]};},
    async readReportDetails(){read.resolve();return {page:1,pageSize:100,total:0,rows:[]};},
  });
  const f=await fixture(t,{worker:true,reportClients:{
    orgalpha:client(start.accountId,readOrgalpha),orgbravo:client('90000001236',readOrgbravo),
  }});
  const td='/company/orgbravo/api';
  const tdState=async()=>JSON.parse((await f.request(td+'/state')).body);
  const shared=await sharedSettings(f.app);
  const ddHeaders={'X-CSRF-Token':(await f.state()).csrf};
  const tdHeaders={'X-CSRF-Token':(await tdState()).csrf};
  assert.equal(new Set([shared.csrf,tdHeaders['X-CSRF-Token'],ddHeaders['X-CSRF-Token']]).size,3);
  assert.deepEqual(shared.settings,{model:'',reasoningEffort:''});
  assert.equal(Object.hasOwn(shared,'sessions'),false);
  assert.equal((await postShared(f.app,'connect',ddHeaders['X-CSRF-Token'])).status,403);
  assert.equal((await f.post(td+'/connect',{}, {'X-CSRF-Token':shared.csrf})).res.status,403);
  assert.equal(f.ai.begins,0);
  assert.equal((await postShared(f.app,'connect',shared.csrf)).status,200);
  assert.equal(f.ai.begins,1);
  f.ai.connected=f.ai.sharing=true;
  const catalog=await postShared(f.app,'models',shared.csrf);
  assert.equal(catalog.status,200);
  assert.deepEqual(await catalog.json(),{models:['test-model'],modelEfforts:{'test-model':['low','max']}});
  const setting={model:'test-model',reasoningEffort:'low'};
  assert.equal((await postShared(f.app,'settings',shared.csrf,setting)).status,200);
  assert.deepEqual((await tdState()).settings,setting);
  const higher={...setting,reasoningEffort:'max'};
  assert.equal((await f.post(td+'/settings',higher,tdHeaders)).res.status,200);
  for (const state of [await sharedSettings(f.app),await f.state()]) {
    assert.deepEqual(state.settings,higher);
    assert.deepEqual(state.connection,f.ai.publicState());
    assert.deepEqual(state.models,['test-model']);
  }
  const session={...start,sampleSource:'api',mode:'suggest',backgroundConsent:true,reviewConsent:true};
  assert.equal((await f.post('/api/start',session,ddHeaders)).res.status,200);
  assert.equal((await f.post(td+'/start',{...session,accountId:'90000001236'},tdHeaders)).res.status,200);
  await Promise.all([readOrgalpha.promise,readOrgbravo.promise]);
  for (const state of await Promise.all([f.state(),tdState()])) {
    assert.deepEqual(state.rounds.map(({model,reasoningEffort})=>({model,reasoningEffort})),[higher]);
  }
  assert.equal((await f.post(td+'/disconnect',{},tdHeaders)).res.status,200);
  for (const state of [await f.state(),await tdState()]) {
    assert.equal(state.session.mode,'observe');
    assert.equal(state.aiReview.status,'cancelled');
    assert.equal(state.connection.connected,false);
    assert.deepEqual(state.models,[]);
  }
  assert.equal((await sharedSettings(f.app)).connection.connected,false);
});

test('升级沿用已连接的旧工作区和它的模型，断开后重启保持退出',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-shared-settings-'));
  const localFetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(url,options)=>{
    assert.equal(new URL(url).hostname,'127.0.0.1','旧连接与模型应从本机恢复');
    return localFetch(url,options);
  });
  let app;
  t.after(async()=>{
    try {await app?.close();} finally {await rm(directory,{recursive:true,force:true});}
  });
  const owner=join(directory,'companies','orgbravo');
  const oldSetting={model:'saved-model',reasoningEffort:'high'};
  const changed={model:'next-model',reasoningEffort:'low'};
  for (const [company,model,effort] of [['orgalpha','other-model','low'],['orgbravo',oldSetting.model,oldSetting.reasoningEffort]]) {
    const old=openDashboard(join(directory,'companies',company),{company});
    try {old.db.prepare('UPDATE settings SET model=?,reasoning_effort=? WHERE id=1').run(model,effort);}
    finally {old.close();}
  }
  createChatGPT({directory:owner}).close();
  const credentials=new DatabaseSync(join(owner,'chatgpt','session.sqlite'));
  try {
    const now=Date.now();
    const session={access:aiSecret,scopes:[shareScope],expires:now+3_600_000,
      catalog:{at:now,slugs:[oldSetting.model,changed.model],efforts:{[oldSetting.model]:['high'],[changed.model]:['low']}}};
    credentials.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)')
      .run('fixture-client','fixture-subject','operator@example.invalid',JSON.stringify(session));
    credentials.prepare('UPDATE local_host SET selected=? WHERE id=1').run('fixture-client');
  } finally {credentials.close();}
  const options={directory,port:0,worker:false,includeHistory:false,reportClients:{}};
  app=await serve(options);
  const migrated=await sharedSettings(app);
  assert.deepEqual(migrated.settings,oldSetting);
  assert.equal(migrated.connection.account,'operator@example.invalid');
  assert.equal(migrated.connection.sharing,true);
  assert.deepEqual(migrated.models,[oldSetting.model,changed.model]);
  assert.equal((await postShared(app,'settings',migrated.csrf,changed)).status,200);
  assert.equal((await postShared(app,'disconnect',migrated.csrf)).status,200);
  await app.close();
  app=await serve(options);
  const reopened=await sharedSettings(app);
  assert.equal(reopened.connection.connected,false);
  assert.deepEqual(reopened.settings,changed);
});

test('两公司标签同时加载模型目录，共享一次提供方请求并收到相同目录', async t => {
  const f=await fixture(t);
  f.ai.connected=true;
  f.ai.sharing=true;
  const td='/company/orgbravo/api';
  const {csrf}=JSON.parse((await f.request(td+'/state')).body);
  const entered=Promise.withResolvers(), release=Promise.withResolvers(), received=Promise.withResolvers();
  let calls=0;
  f.ai.models=async () => {
    calls++;
    entered.resolve();
    await release.promise;
    return ['shared-test-model'];
  };
  // Wait for the second HTTP body to be consumed on this test server while
  // the first upstream call is still unresolved. No timing guess is needed.
  const requests=channel('http.server.request.start');
  const observe=({request}) => {
    if (request.headers.host===new URL(f.app.url).host && request.headers['x-test-tab']==='second') {
      request.once('end',received.resolve);
    }
  };
  requests.subscribe(observe);
  try {
    const first=f.post('/api/models',{});
    await entered.promise;
    const second=f.post(td+'/models',{}, {'X-CSRF-Token':csrf,'X-Test-Tab':'second'});
    await received.promise;
    await nextTurn();
    release.resolve();
    const answers=await Promise.all([first,second]);
    assert.equal(calls,1);
    for (const answer of answers) {
      assert.equal(answer.res.status,200);
      assert.deepEqual(JSON.parse(answer.body),{models:['shared-test-model'],modelEfforts:{}});
    }
    assert.deepEqual((await f.state()).models,['shared-test-model']);
  } finally {
    release.resolve();
    requests.unsubscribe(observe);
  }
});

test('本机设置断开授权后，旧公司入口迟到的模型目录请求返回 409，无法写回旧账户的缓存', async t => {
  const f=await fixture(t);
  const shared=await sharedSettings(f.app);
  f.ai.connected=true;
  f.ai.sharing=true;
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  f.ai.models=async () => {
    entered.resolve();
    await release.promise;
    return ['old-account-model'];
  };
  const pending=f.post('/api/models',{});
  try {
    await entered.promise;
    assert.equal((await postShared(f.app,'disconnect',shared.csrf)).status,200);
    assert.deepEqual((await f.state()).models,[]);
  } finally { release.resolve(); }
  const stale=await pending;
  assert.equal(stale.res.status,409);
  assert.ok(!stale.body.includes('old-account-model'));
  const final=await f.state();
  assert.equal(final.connection.connected,false);
  assert.deepEqual(final.models,[]);
});

test('场次问答有单独同意、按场上下文和去重，答复中的操作字段没有执行入口', async t=>{
  const f=await fixture(t,{ledger:{knowledge:()=>({references:[{sessionId:'private-prior-session'}],review:null})}});
  f.ai.connected=f.ai.sharing=true;
  const setting={model:'test-model',reasoningEffort:'max'};
  assert.equal((await f.post('/api/settings',setting)).res.status,200);
  assert.deepEqual((await f.state()).settings,setting);
  for (const invalid of ['ultra',null,{}]) {
    assert.equal((await f.post('/api/settings',{...setting,reasoningEffort:invalid})).res.status,400);
  }
  await f.post('/api/settings',{model:'test-model'});
  assert.deepEqual((await f.state()).settings,setting);
  const {sessionId}=JSON.parse((await f.post('/api/start',start)).body);
  const data={sessionId,key:randomUUID(),question:'这场应该调预算吗？',consent:true};
  const path='/api/conversation', history=path+'?'+new URLSearchParams({sessionId});
  let calls=0;
  f.ai.analyze=async ({model,reasoningEffort,input,instructions})=>{
    calls++;
    assert.equal(model,'test-model');
    assert.equal(reasoningEffort,'max');
    assert.match(instructions,/咨询意见/);
    const {facts,history}=JSON.parse(input);
    assert.equal(facts.goal,start.goal);
    assert.deepEqual(facts.references,[]);
    assert.equal(history.length,calls-1);
    assert.ok(!input.includes('private-prior-session'));
    return {answer:'目前只有开户信息。建议等到有可比采样再决定。',action:'enable'};
  };
  assert.equal((await f.post(path,data,{'X-CSRF-Token':''})).res.status,403);
  assert.equal((await f.post(path,{...data,consent:false})).res.status,400);
  assert.equal((await f.post(path,{...data,sessionId:'unknown'})).res.status,400);
  assert.equal(calls,0);
  const first=await f.post(path,data);
  assert.equal(first.res.status,200);
  const turn=JSON.parse(first.body);
  assert.equal(turn.status,'done');
  assert.equal(turn.reasoningEffort,'max');
  assert.equal(turn.roundId,null);
  assert.deepEqual(JSON.parse((await f.post(path,data)).body),turn);
  assert.equal((await f.post(path,{...data,question:'change'})).res.status,409);
  assert.equal((await f.post(path,{...data,key:randomUUID(),question:'下次应看哪些数据？'})).res.status,200);
  assert.equal(calls,2);
  assert.equal(JSON.parse((await f.request(history)).body).turns.length,2);
  const state=await f.state();
  assert.equal(state.session.mode,'observe');
  assert.notEqual(state.session.aiOff,true);
  assert.deepEqual(state.actions,[]);
  assert.deepEqual(state.decisions,[]);
});

test('显式关闭可无模型开场，版本过期或缺少模型时保留关闭状态', async t=>{
  const f=await fixture(t);
  const opened=await f.post('/api/start',{...start,aiOff:true});
  assert.equal(opened.res.status,200,opened.body);
  const {sessionId}=JSON.parse(opened.body);
  const closed=await f.state();
  assert.equal(closed.session.id,sessionId);
  assert.equal(closed.session.status,'running');
  assert.equal(closed.session.mode,'observe');
  assert.equal(closed.session.aiOff,true);
  assert.deepEqual(closed.managedCandidates,[]);
  assert.equal(f.ai.begins,0);

  const setMode=(mode,expectedRevision,changes={})=>f.post('/api/mode',{
    sessionId,mode,expectedRevision,...changes,
  });
  for (const badRevision of [undefined,String(closed.session.revision)]) {
    const malformed=await setMode('observe',badRevision,{aiOff:true});
    assert.equal(malformed.res.status,400,malformed.body);
  }
  const unauthorized=await setMode('suggest',closed.session.revision,{backgroundConsent:true});
  assert.equal(unauthorized.res.status,409,unauthorized.body);
  assert.deepEqual((await f.state()).session,closed.session);

  f.ai.connected=f.ai.sharing=true;
  assert.equal((await f.post('/api/settings',{model:'test-model'})).res.status,200);
  const contradictory=await setMode('suggest',closed.session.revision,{backgroundConsent:true,aiOff:true});
  assert.equal(contradictory.res.status,400,contradictory.body);
  const monitor=await setMode('suggest',closed.session.revision,{backgroundConsent:true});
  assert.equal(monitor.res.status,200,monitor.body);
  const monitoring=(await f.state()).session;
  assert.equal(monitoring.mode,'suggest');
  assert.notEqual(monitoring.aiOff,true);
  assert.ok(monitoring.revision>closed.session.revision);
  const contradictoryReplay=await setMode('suggest',closed.session.revision,{backgroundConsent:true,aiOff:true});
  assert.equal(contradictoryReplay.res.status,400,contradictoryReplay.body);

  const switchedOff=await setMode('observe',monitoring.revision,{aiOff:true});
  assert.equal(switchedOff.res.status,200,switchedOff.body);
  const latest=(await f.state()).session;
  assert.equal(latest.status,'running');
  assert.equal(latest.mode,'observe');
  assert.equal(latest.aiOff,true);
  assert.ok(latest.revision>monitoring.revision);

  const duplicate=await setMode('observe',monitoring.revision,{aiOff:true});
  assert.equal(duplicate.res.status,200,duplicate.body);
  const malformedReplay=await setMode('observe',monitoring.revision,{aiOff:'true'});
  assert.equal(malformedReplay.res.status,400,malformedReplay.body);
  const stale=await setMode('suggest',monitoring.revision,{backgroundConsent:true,reviewConsent:true});
  assert.equal(stale.res.status,409,stale.body);
  assert.equal(typeof JSON.parse(stale.body).error,'string');
  const state=await f.state();
  assert.deepEqual(state.session,latest);
  assert.notEqual(state.aiReview?.status,'armed');
  assert.deepEqual(state.actions,[]);
});

test('重放已生效的旧关闭请求不会撤回后来按当前版本发起的监控', {timeout:10_000},async t=>{
  const f=await fixture(t);
  f.ai.connected=f.ai.sharing=true;
  assert.equal((await f.post('/api/settings',{model:'test-model'})).res.status,200);
  const opened=await f.post('/api/start',{...start,mode:'suggest',backgroundConsent:true});
  assert.equal(opened.res.status,200,opened.body);
  const {id:sessionId,revision}=(await f.state()).session;
  const off={sessionId,mode:'observe',aiOff:true,expectedRevision:revision};
  const closed=await f.post('/api/mode',off);
  assert.equal(closed.res.status,200,closed.body);
  const current=(await f.state()).session;
  assert.equal(current.aiOff,true);

  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  t.signal.addEventListener('abort',()=>release.resolve(),{once:true});
  t.mock.method(f.ai,'status',async function(){
    entered.resolve();
    await release.promise;
    return this.publicState();
  });
  const pending=f.post('/api/mode',{
    sessionId,mode:'suggest',backgroundConsent:true,expectedRevision:current.revision,
  });
  try {
    await Promise.race([
      entered.promise,
      pending.then(({res,body})=>assert.fail('开启监控应等待模型校验，收到 '+res.status+' '+body)),
    ]);
    const replay=await f.post('/api/mode',off);
    assert.equal(replay.res.status,200,replay.body);
  } finally { release.resolve(); }
  const monitor=await pending;
  assert.equal(monitor.res.status,200,monitor.body);
  const state=await f.state();
  assert.equal(state.session.mode,'suggest');
  assert.notEqual(state.session.aiOff,true);
  assert.equal(state.session.revision,current.revision+1);
});

test('关闭 AI 取消在途提问、拦截新提问，并保留以前的答复供回查', {timeout:10_000},async t=>{
  const f=await fixture(t);
  f.ai.connected=f.ai.sharing=true;
  assert.equal((await f.post('/api/settings',{model:'test-model'})).res.status,200);
  const opened=await f.post('/api/start',{...start,mode:'suggest',backgroundConsent:true,reviewConsent:true});
  assert.equal(opened.res.status,200,opened.body);
  const {sessionId}=JSON.parse(opened.body);
  assert.equal((await f.state()).aiReview.status,'armed');
  const ask=question=>f.post('/api/conversation',{sessionId,key:randomUUID(),question,consent:true});
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  t.signal.addEventListener('abort',()=>release.resolve(),{once:true});
  const analyze=t.mock.method(f.ai,'analyze',async ({input,signal})=>{
    if (JSON.parse(input).question==='本场效果如何？') {
      entered.resolve(signal);
      await release.promise;
      return {answer:'过期答复不得入库'};
    }
    return {answer:'已送达的答复'};
  });
  const first=await ask('如何开始观察？');
  assert.equal(first.res.status,200,first.body);
  const oldTurn=JSON.parse(first.body);
  const pending=ask('本场效果如何？');
  try {
    const signal=await Promise.race([
      entered.promise,
      pending.then(({res,body})=>assert.fail('提问应等待模型，收到 '+res.status+' '+body)),
    ]);
    const {revision}=(await f.state()).session;
    const wrongVersion=await f.post('/api/mode',{sessionId,mode:'observe',aiOff:true,expectedRevision:revision+1});
    assert.equal(wrongVersion.res.status,409,wrongVersion.body);
    assert.equal(signal.aborted,false);
    const closed=await f.post('/api/mode',{sessionId,mode:'observe',aiOff:true,expectedRevision:revision});
    assert.equal(closed.res.status,200,closed.body);
    assert.equal(signal.aborted,true);
    const denied=await ask('关闭后还能提问吗？');
    assert.equal(denied.res.status,409,denied.body);
    assert.match(JSON.parse(denied.body).error,/关闭/u);
  } finally { release.resolve(); }
  const late=await pending;
  assert.equal(late.res.status,409,late.body);
  const after=await ask('迟到答复返回后还能提问吗？');
  assert.equal(after.res.status,409,after.body);
  assert.match(JSON.parse(after.body).error,/关闭/u);
  assert.equal(analyze.mock.callCount(),2);
  const state=await f.state();
  assert.equal(state.connection.connected,true);
  assert.equal(state.aiReview.status,'cancelled');
  const history=await f.request('/api/conversation?'+new URLSearchParams({sessionId}));
  assert.equal(history.res.status,200,history.body);
  const turns=JSON.parse(history.body).turns;
  assert.equal(turns.length,2);
  assert.deepEqual(turns[0],oldTurn);
  assert.equal(turns[1].status,'failed');
  assert.equal(turns[1].answer,null);
});

test('额度断开时取消在途问答，阻止重复推理和迟到答复入库', async t=>{
  const f=await fixture(t);
  f.ai.connected=f.ai.sharing=true;
  await f.post('/api/settings',{model:'test-model'});
  const {sessionId}=JSON.parse((await f.post('/api/start',start)).body);
  const data={sessionId,key:randomUUID(),question:'本场效果如何？',consent:true};
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  f.ai.analyze=async ()=>{ entered.resolve(); await release.promise; return {answer:'已过期'}; };
  const pending=f.post('/api/conversation',data);
  try {
    await entered.promise;
    assert.equal((await f.post('/api/conversation',data)).res.status,409);
    assert.equal((await f.post('/api/conversation',{...data,key:randomUUID()})).res.status,409);
    await f.post('/api/disconnect',{});
  } finally { release.resolve(); }
  assert.notEqual((await pending).res.status,200);
  const {body}=await f.request('/api/conversation?'+new URLSearchParams({sessionId}));
  const [turn]=JSON.parse(body).turns;
  assert.equal(turn.status,'failed');
  assert.equal(turn.answer,null);
});

test('当前连接须包含已选模型；历史摘要要同时获场次授权与本次发送同意，收场授权可单独撤回',async t=>{
  const ref={sessionId:'live-prior',revision:1,lessons:[],coverageNotes:[]};
  const f=await fixture(t,{ledger:{knowledge:()=>({status:'ready',references:[ref],review:null})}});
  f.ai.connected=f.ai.sharing=true;
  await f.post('/api/settings',{model:'test-model'});
  await f.post('/api/disconnect',{});
  f.ai.connected=f.ai.sharing=true;
  f.ai.models=async()=>['next-model'];
  const cfg={...start,mode:'suggest',backgroundConsent:true,shareHistory:true,reviewConsent:true};
  assert.equal((await f.post('/api/start',cfg)).res.status,409);
  await f.post('/api/settings',{model:'next-model'});
  const {sessionId}=JSON.parse((await f.post('/api/start',cfg)).body);
  assert.equal((await f.state()).aiReview.status,'armed');
  const references=[];
  f.ai.analyze=async ({input})=>{
    const {facts}=JSON.parse(input);
    references.push(facts.references);
    return {answer:'参考证据已核对'};
  };
  const ask=includeHistory=>f.post('/api/conversation',{sessionId,key:randomUUID(),question:'有哪些开场参考？',consent:true,includeHistory});
  assert.equal((await ask(false)).res.status,200);
  assert.equal((await ask(true)).res.status,200);
  assert.equal((await f.post('/api/review/cancel',{sessionId},{'X-CSRF-Token':''})).res.status,403);
  assert.equal((await f.post('/api/review/cancel',{sessionId})).res.status,200);
  assert.equal((await f.state()).aiReview.status,'cancelled');
  assert.equal((await f.post('/api/mode',{sessionId,mode:'observe'})).res.status,200);
  assert.equal((await ask(true)).res.status,200);
  assert.deepEqual(references,[[],[ref],[]]);
});

test('直播投流台开播前整场授权，两户一次生效，关闭可撤回等待模型校验的旧请求', {timeout:10_000},async t=>{
  const accountIds=[start.accountId,'90000001235'];
  const f=await fixture(t,{reportClients:{orgalpha:{
    listReportAccounts:async()=>({advertisers:accountIds.map(advertiserId=>({advertiserId,name:advertiserId}))}),
    readReportRange:async()=>assert.fail('HTTP 配置测试不取远程数据'),readReportDetails:async()=>assert.fail('HTTP 配置测试不取远程数据'),
  }},platform:{}});
  const csrf=(await f.state()).csrf;
  const post=(path,data)=>f.post(path,data,{'X-CSRF-Token':csrf});
  const plan={id:randomUUID(),anchor:start.anchor,douyinId:'test',accountIds,capturePolicy:'enabledAds',
    startsAt:new Date(Date.now()+60_000).toISOString(),endsAt:new Date(Date.now()+180_000).toISOString()};
  assert.equal((await post('/api/plans',plan)).res.status,200);
  const path='/api/live-plans/'+plan.id+'/mode';
  const read=async path=>{const {body,res}=await f.request(path);assert.equal(res.status,200,body);return JSON.parse(body);};
  const initial=await read(path);
  assert.equal(initial.canConfigure,true);assert.equal(initial.mode,'observe');
  assert.deepEqual(initial.accounts.map(row=>row.accountId),accountIds);
  assert.equal((await read('/api/live-plans?overview=1')).plans[0].aiMode.mode,'observe');
  const enable={mode:'suggest',goal:'减少无效消耗',backgroundConsent:true,expectedRevision:initial.revision};
  assert.equal((await post(path,enable)).res.status,409);
  f.ai.connected=f.ai.sharing=true;
  assert.equal((await post('/api/settings',{model:'test-model'})).res.status,200);
  assert.equal((await f.post(path,enable)).res.status,403);
  const opened=await post(path,enable);
  assert.equal(opened.res.status,200,opened.body);
  const active=JSON.parse(opened.body);
  const {sessions}=await f.state();
  assert.equal(sessions.length,2);assert.ok(sessions.every(s=>s.planAiMember && s.mode==='suggest'));
  assert.equal((await post('/api/mode',{mode:'observe',sessionId:sessions[0].id})).res.status,409);
  assert.equal((await post('/api/stop',{closeProjects:false,sessionId:sessions[0].id})).res.status,409);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  f.ai.status=async()=>{entered.resolve();await release.promise;return f.ai.publicState();};
  const pending=post(path,{...enable,expectedRevision:active.revision,shareHistory:true});
  let off;
  try {
    await Promise.race([entered.promise,pending.then(({body})=>assert.fail(body))]);
    off=await post(path,{mode:'observe',expectedRevision:active.revision});
    assert.equal(off.res.status,200,off.body);
  } finally {release.resolve();}
  assert.equal((await pending).res.status,409);
  assert.equal((await read(path)).mode,'observe');
  assert.ok((await f.state()).sessions.every(s=>s.mode==='observe' && s.aiOff && s.status==='ending'));
  assert.equal((await read('/api/health')).livePlanAiModes,true);
});

test('某户目录缺失或模型断开时，整场纯降级完全在本机撤销自动权限，新增分享和复盘仍须外部核实',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-local-downgrade-')),company='orgbravo',a='1201',b='1202';
  const companyDirectory=join(directory,'companies',company),seed=openDashboard(companyDirectory,{company});
  const {db}=seed,now=Date.now(),goal='观察每户成本';
  const plan=savePlan(db,{id:randomUUID(),anchor:'故障降级联调',douyinId:'live',accountIds:[a,b],
    startsAt:new Date(now-10_000).toISOString(),endsAt:new Date(now+3600_000).toISOString()});
  const children=new Map();
  for (const accountId of plan.accountIds) {
    const id='desk-'+randomUUID(),config={accountId,anchor:plan.anchor,goal,planAiMember:true,planId:plan.id,
      dualSource:true,stopAtPlanEnd:true,sampleSource:'browser',browserEdition:'both',timeZone:'Asia/Shanghai',
      projectIds:['71','72','73'],allowPause:true,allowEnable:false,intervalSec:10,shareHistory:accountId===a};
    db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at,blocked) VALUES(?,?,?,'running','auto',?,?)")
      .run(id,JSON.stringify(config),now,now,accountId===b?'本户账户目录故障':null);
    if (accountId===a) db.prepare("INSERT INTO ai_reviews(sid,model,status) VALUES(?,'原收场模型','armed')").run(id);
    for (const [kind,status,pid] of [['auto','queued','71'],['auto','running','72'],['manual','queued','73']]) {
      const key=id+'-'+kind+'-'+status;
      db.prepare('INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note) VALUES(?,?,?,1,?,0,?,?,?)')
        .run(key,id,now,pid,kind,status,'已登记');
    }
    children.set(accountId,id);
  }
  db.prepare('UPDATE settings SET shared_connection=1,model=? WHERE id=1').run('原托管模型');
  seed.close();
  const seen={directory:0,model:0},allowed=[a];
  const clients={directory:{accounts:async owner=>{
    seen.directory++;return {advertisers:owner===company?allowed.map(advertiserId=>({advertiserId})):[]};
  },close(){}}};
  const ai={cachedModels:async()=>[],status:async()=>{seen.model++;return {connected:false,sharing:false};},close(){}};
  let app,readDb;
  t.after(async()=>{readDb?.close();try {await app?.close();} finally {await rm(directory,{recursive:true,force:true});}});
  // The account directory/model can be offline while the local authorization ledger acknowledges this cutoff.
  const cutoffs=new Map(),ledger={async revokeManaged({id,revision}){
    assert.ok([...children.values()].includes(id));cutoffs.set(id,Math.max(cutoffs.get(id)??0,revision));
    return {revokedThrough:cutoffs.get(id)};
  }};
  const startService=()=>serve({directory,port:0,worker:false,includeHistory:false,reportClients:clients,platform:{},ledger,ai});
  app=await startService();
  const url=()=>app.url+'/company/'+company+'/api/',path='live-plans/'+plan.id+'/mode';
  const get=async endpoint=>{
    const response=await fetch(url()+endpoint);assert.equal(response.status,200);return response.json();
  };
  let token=(await get('state?tokenOnly=1')).csrf;
  const post=async data=>fetch(url()+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':token},body:JSON.stringify(data)});
  const active=await get(path+'?mode=suggest'),base={mode:'suggest',expectedRevision:active.revision,backgroundConsent:true,goal};
  assert.equal(active.mode,'auto');assert.equal(active.shareHistory,false);assert.equal(active.reviewConsent,false);
  assert.deepEqual(seen,{directory:0,model:0});
  for (const expansion of [{shareHistory:true},{reviewConsent:true},{goal:'新的经营目标'}]) {
    assert.equal((await post({...base,...expansion})).status,403);
    assert.equal((await get(path+'?mode=suggest')).revision,active.revision);
  }
  allowed.push(b);
  assert.equal((await post({...base,reviewConsent:true})).status,409);
  assert.ok(seen.model>0);
  // Also simulate a pre-split DB awaiting remote membership verification. The
  // owned local plan and its withdrawal routes must work before that import.
  await app.close();app=null;
  openDashboard(directory).close();
  app=await startService();allowed.pop();
  Object.assign(seen,{directory:0,model:0});
  token=(await get('state?tokenOnly=1')).csrf;
  assert.equal((await get('live-plans?overview=1')).plans[0].aiMode.mode,'auto');
  assert.equal((await get('live-plans/'+plan.id)).plan.aiMode.mode,'auto');
  assert.equal((await get(path+'?mode=suggest')).revision,active.revision);
  assert.equal((await fetch(app.url+'/company/orgalpha/api/'+path+'?mode=suggest')).status,404);
  assert.equal((await post({...base,expectedRevision:'stale'})).status,409);
  const change=await post(base);assert.equal(change.status,200,await change.clone().text());
  const reduced=await change.json();assert.equal(reduced.mode,'suggest');
  assert.equal(cutoffs.size,children.size);
  assert.deepEqual(seen,{directory:0,model:0});
  readDb=new DatabaseSync(join(companyDirectory,'dashboard.sqlite3'),{readOnly:true});
  for (const sid of children.values()) {
    const s=readDb.prepare('SELECT mode,revision,config FROM shows WHERE id=?').get(sid);
    assert.equal(s.mode,'suggest');assert.equal(s.revision,2);assert.equal(JSON.parse(s.config).manualRevision,1);
    const status=key=>readDb.prepare('SELECT status FROM operations WHERE id=?').get(sid+key).status;
    assert.equal(status('-auto-queued'),'skipped');assert.equal(status('-auto-running'),'uncertain');assert.equal(status('-manual-queued'),'queued');
    assert.equal(readDb.prepare("SELECT count(*) AS n FROM operation_events WHERE operation_id=? AND phase='result' AND status='skipped'").get(sid+'-auto-queued').n,1);
    assert.equal(readDb.prepare("SELECT count(*) n FROM operations o JOIN shows s ON s.id=o.sid WHERE s.id=? AND s.mode='auto' AND s.revision=o.rev").get(sid).n,0);
  }
  assert.equal((await post({expectedRevision:reduced.revision,mode:'observe'})).status,200);
  assert.equal((await get(path+'?mode=suggest')).mode,'observe');
  assert.deepEqual(seen,{directory:0,model:0});
});

test('公司服务实际发送给模型的本户增量来自已保存的两轮 API 基线', {timeout:7000},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'m1-model-input-')),id=randomUUID(),accountId='90000001234',projectId='711';
  const begin=Date.parse('2026-12-07T02:00:00Z'),iso=ms=>new Date(ms).toISOString();let now=begin;
  t.mock.method(Date,'now',()=>now);
  const sent=Promise.withResolvers(),report=managedReportClient({accountId,projectId,clock:()=>now});
  const client={...report,async listReportAccounts(){return {advertisers:[{advertiserId:accountId}]};},
    async readReportRange(...args){const r=await report.readReportRange(...args);r.days[0].spendFen=r.totals.spendFen=args[3].edition==='standard'?(now===begin?300000:500000):0;return r;}};
  const platform={async readAdAvailability(){return {source:'oceanengine-browser',accountId,statDate:'2026-12-07',readAt:now,status:'enabled',edition:'standard',id:projectId};},
    async capture({browserEdition}){const day='2026-12-07',updated='12-07 10:01更新';return browserEdition==='legacy'
      ?{accountId,edition:'旧版',date:day,updated,totalCount:0,units:[],summary:{spend:0,shows:0,clicks:0,paid:0}}
      :{accountId,day,updated,pageUpdates:[{page:1,updated}],projects:[{id:projectId,name:'模拟',switchOn:true,spend:150,impr:12,clicks:2,pay:0,materials:[],materialCount:0}]};}};
  const ai={cachedModels:async()=>['offline'],status:async()=>({connected:true,sharing:true,pending:false}),async analyze({input}){
    sent.resolve(JSON.parse(input));return {summary:'继续观察本户',decisions:[]};},close(){}};
  const owned=openDashboard(join(directory,'companies','orgalpha'),{company:'orgalpha'}),prefs=openSharedSettings(directory);
  const capture=planCapture(owned.db,client,async ids=>assert.deepEqual(ids,[accountId]),()=>now,{readAdAvailability:platform.readAdAvailability});
  try {
    prefs.save('offline','');owned.db.exec('UPDATE settings SET shared_connection=1');
    savePlan(owned.db,{id,accountIds:[accountId],anchor:'集成验证',douyinId:'fixture',startsAt:iso(begin),endsAt:iso(begin+600000),capturePolicy:'enabledAds'},begin);
    await capture.tick();now+=60000;await capture.tick();
  } finally {await capture.close();owned.close();prefs.close();}
  const app=await serve({directory,port:0,worker:true,includeHistory:false,reportClients:{orgalpha:client},platform,ledger:{configure:async()=>{},record:async()=>({accounts:[{status:'ok'}]})},ai});
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true});});
  const api=app.url+'/company/orgalpha/api/',path=api+'live-plans/'+id+'/mode';
  const {csrf}=await (await fetch(api+'state?tokenOnly=1')).json(),{revision}=await (await fetch(path+'?mode=suggest')).json();
  const res=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify({mode:'suggest',
    expectedRevision:revision,backgroundConsent:true,goal:'核对本场增量'})});assert.equal(res.status,200,await res.text());
  let timer;const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('公司服务未发送本轮模型输入')),4400);});
  try {const {fusion}=await Promise.race([sent.promise,timeout]);assert.equal(fusion.accountId,accountId);
    assert.deepEqual([fusion.accountMetrics.todaySpendFen,fusion.accountMetrics.observedSpendFen,fusion.accountMetrics.from],[500000,200000,begin]);}
  finally {clearTimeout(timer);}
});

test('公司托管详情只读本排期，忽略不了多余参数，跨公司令牌不能启动操作',async t=>{
  const f=await fixture(t);
  const id=randomUUID(), saved=await f.post('/api/plans',{id,anchor:'新能力离线测试',douyinId:'studio',
    accountIds:[start.accountId],startsAt:'2026-12-01T09:00:00Z',endsAt:'2026-12-01T10:00:00Z',autoCollect:false});
  assert.equal(saved.res.status,200,saved.body);
  const base='/api/live-plans/'+id+'/';
  for (const path of ['insights','actions','close-preview','templates','create-intents','business','business/history']) {
    const {res,body}=await f.request(base+path);
    assert.equal(res.status,200,body);
    assert.ok(JSON.parse(body));
    assert.equal((await fetch(f.app.url+'/company/orgbravo'+base+path)).status,404);
    assert.equal((await f.request(base+path+'?accountId=outside&accountId=another')).res.status,400);
  }
  const foreign=await (await fetch(f.app.url+'/company/orgbravo/api/state?tokenOnly=1')).json();
  for (const path of ['close','actions/test-key/confirm']) {
    assert.equal((await f.post(base+path,{}, {'X-CSRF-Token':foreign.csrf})).res.status,403);
    assert.equal((await f.post(base+path,{company:'orgbravo'})).res.status,403);
  }
  assert.equal((await f.request(base+'insights',{headers:{Origin:'https://other.invalid'}})).res.status,403);
  assert.equal((await f.request('/api/live-plans/incorrect-id/actions')).res.status,400);
  assert.equal((await f.request(base+'actions/%2F')).res.status,400);
});

test('公司 HTTP 可从本地表单学习版本并原样比对，商户出单保持未知，不接受订单同步接口',async t=>{
  const f=await fixture(t);
  const id=randomUUID(),accountId=start.accountId,projectId='101';
  const saved=await f.post('/api/plans',{id,anchor:'离线模板',douyinId:'studio',accountIds:[accountId],
    startsAt:'2026-12-01T09:00:00Z',endsAt:'2026-12-01T10:00:00Z',autoCollect:false});
  assert.equal(saved.res.status,200,saved.body);
  const p='/api/live-plans/'+id+'/',params={name:'甲组',regions:['上海'],genders:[],ages:[],bidMode:'percent',
    rate:'5',budgetMode:'limited',budgetFen:10000,parentBidFen:2000,parentBudgetFen:50000};
  const captures=[{source:{accountId,projectId,version:'zhiqing',level:'premium',formMode:'edit'},
    fields:Object.entries(params).map(([key,value])=>({key,field:key,value})),
    coverage:{fields:'complete',titles:'not_applicable',videos:'not_applicable'}}];
  const learned=await f.post(p+'templates/learn',{name:'模板一',accountId,captures});
  assert.equal(learned.res.status,200,learned.body);
  const {templateDigest,version}=JSON.parse(learned.body);assert.match(templateDigest,/^[a-f0-9]{64}$/u);assert.equal(version,1);
  const diff=await f.post(p+'templates/diff',{templateDigest,captures});
  assert.equal(diff.res.status,200,diff.body);assert.equal(JSON.parse(diff.body).templateDigest,templateDigest);
  const listing=await f.request(p+'templates?limit=1');
  assert.deepEqual(JSON.parse(listing.body).templates.map(t=>t.templateDigest),[templateDigest]);
  const another=await f.post(p+'templates/learn',{accountId:'90000001236',name:'跨户',captures});
  assert.equal(another.res.status,403,another.body);
  const business=await f.request(p+'business?basis=merchantOrders');
  assert.equal(business.res.status,200,business.body);assert.equal(JSON.parse(business.body).merchantOrders,null);
  assert.equal((await f.post(p+'business/sync',{url:'https://merchant.invalid'})).res.status,404);
  assert.equal((await f.request(p+'business/replay?asOf=tomorrow')).res.status,400);
  const body={requestKey:'archive-a'};
  const archived=await f.post(p+'business/archive',body);
  assert.equal(archived.res.status,200,archived.body);
  assert.deepEqual(JSON.parse((await f.post(p+'business/archive',body)).body),JSON.parse(archived.body));
});

test('共享设置撤权即使一家公司账本失败也等另一家公司已交给浏览器的许可到期',async t=>{
  const f=await fixture(t,{ledger:{revokeManaged:async()=>{throw new Error('公司 A 合成账本离线');}}});
  const [left,right]=['orgalpha','orgbravo'].map(c=>new DatabaseSync(join(f.directory,'companies',c,'dashboard.sqlite3')));
  try {
    for(const [db,aid] of [[left,'51'],[right,'52']]) db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,0,'stopped','observe',0)")
      .run('sid-'+aid,JSON.stringify({accountId:aid,projectIds:['1'],sampleSource:'browser'}));
    left.prepare("INSERT INTO managed_ledger_revocations(sid,revision) VALUES('sid-51',1)").run();
    right.prepare("INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note) VALUES('recover','sid-52',1,1,'1',0,'auto','uncertain','')").run();
    const until=Number(process.hrtime.bigint()/1000n)+380000;
    right.prepare("INSERT INTO browser_submissions(operation_id,expires_us) VALUES('recover',?)").run(until);
    const shared=await sharedSettings(f.app);
    const res=await postShared(f.app,'disconnect',shared.csrf);
    assert.ok(!res.ok,'账本失败须明确反馈');
    assert.ok(Number(process.hrtime.bigint()/1000n)>=until,'失败响应先于另一家公司已交付许可的到期时间');
  } finally {right.close();left.close();}
});

test('重启时有失联的交接账本，两家公司仍能立即只读查看，原批次保持进行中',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-pending-handoff-')),id=randomUUID();
  const c=openDashboard(join(directory,'companies','orgalpha'),{company:'orgalpha'});
  try {
    savePlan(c.db,{id,accountIds:['71'],anchor:'重启交接',douyinId:'fixture',startsAt:'2026-12-01T09:00:00Z',endsAt:'2026-12-01T10:00:00Z',autoCollect:false});
    c.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES('old-member',?,1,'ending','observe',0)")
      .run(JSON.stringify({planId:id,accountId:'71',planAiMember:true,projectIds:['81'],sampleSource:'browser'}));
    c.db.prepare("INSERT INTO plan_closes(id,plan_id,request_key,expected_revision,generation,at,keep_review) VALUES('handoff',?,'orig','v',1,1,0)").run(id);
    c.db.prepare("INSERT INTO plan_close_members VALUES('handoff','71','old-member',?)")
      .run(JSON.stringify({accountId:'71',sid:'old-member',pending:[],gaps:[]}));
    c.db.prepare("INSERT INTO managed_ledger_revocations(sid,revision) VALUES('old-member',1)").run();
  } finally {c.close();}
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),ai={async status(){return {connected:false};},close(){}};
  let app;
  t.after(async()=>{release.resolve();try {await app?.close();} finally {await rm(directory,{recursive:true,force:true});}});
  const starting=serve({port:0,directory,worker:false,includeHistory:false,reportClients:{},platform:{},ai,
    ledger:{async revokeManaged(){entered.resolve();await release.promise;throw new Error('合成账本故障');}}});
  const guard=setTimeout(()=>release.resolve(),1000);
  try {
    app=await starting;
    for (const company of ['orgalpha','orgbravo']) {
      const r=await fetch(app.url+'/company/'+company+'/api/state?tokenOnly=1');assert.equal(r.status,200);
    }
    const r=await fetch(app.url+'/company/orgalpha/api/live-plans/'+id+'/handoff');assert.equal(r.status,200);
    assert.equal((await r.json()).latest.status,'releasing');
  } finally {clearTimeout(guard);release.resolve();}
});

for (const source of ['manual','close']) test('缓存尚未到期时 '+source+' 派发及最终许可各核一次真实分类目录，转户后零点击',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-final-owner-')),company='orgbravo',aid='1101',sid='desk-'+randomUUID();
  const owned=openDashboard(join(directory,'companies',company),{company});
  try {
    owned.db.prepare("INSERT INTO shows(id,config,created,status,mode,revision,applied,next_at) VALUES(?,?,1,?,'observe',1,1,?)")
      .run(sid,JSON.stringify({accountId:aid,projectIds:['22'],sampleSource:'browser',anchor:'最终核户',
        intervalSec:60,timeZone:'Asia/Shanghai'}),source==='close'?'closing':'running',Date.now()+3600_000);
    owned.db.prepare("INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,status,note) VALUES('orig',?,1,1,'22',1,0,?,'queued','')")
      .run(sid,source);
  } finally {owned.close();}
  let reads=0,owner=company,clicks=0;
  const viewed=Promise.withResolvers(),clients=createCompanyReportClients({async listClassifiedReportAccounts(){
    reads++;return {advertisers:[{advertiserId:aid,company:owner}],unclassifiedAdvertiserIds:[]};
  }},()=>1000);
  await clients.directory.accounts(company);assert.equal(reads,1);
  const platform={async setEnabled(req){
    // Model the boundary after the page is ready but before any irreversible click.
    const atDispatch=reads;
    owner='orgalpha';
    const allowed=await req.checkReportAccess(req.signal);
    if(allowed)clicks++;
    viewed.resolve({atDispatch,allowed,reads});
    return {status:'skipped',note:'按最新公司目录阻断'};
  }};
  const ai={async status(){return {connected:false};},close(){}},ledger={closing:async()=>({revision:1})};
  let app;
  t.after(async()=>{try{await app?.close();}finally{await rm(directory,{recursive:true,force:true});}});
  app=await serve({directory,port:0,worker:true,includeHistory:false,platform,reportClients:clients,ai,ledger});
  let timer;
  try {
    const seen=await Promise.race([viewed.promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('未到达页面的最终核户阶段')),2500);})]);
    assert.deepEqual(seen,{atDispatch:2,allowed:false,reads:3});assert.equal(clicks,0);
  } finally {clearTimeout(timer);}
});

test('外部提供的公司独立目录在新授权前也重新读取，不从刚展示的名单恢复权限',async t=>{
  let permitted=true,reads=0;
  const accountId='12001',id=randomUUID(),client={async listReportAccounts(){
    reads++;return {advertisers:permitted?[{advertiserId:accountId}]:[]};
  }};
  const f=await fixture(t,{reportClient:client}),csrf=JSON.parse((await f.request('/api/state?tokenOnly=1')).body).csrf;
  const options={'X-CSRF-Token':csrf},now=Date.now();
  const p=await f.post('/api/plans',{id,accountIds:[accountId],startsAt:new Date(now-1000).toISOString(),
    endsAt:new Date(now+3600_000).toISOString(),anchor:'当前授权',douyinId:'test'},options);
  assert.equal(p.res.status,200,p.body);
  const path='/api/live-plans/'+id+'/mode',form=JSON.parse((await f.request(path+'?mode=suggest')).body),baseline=reads;
  permitted=false;
  const r=await f.post(path,{mode:'suggest',expectedRevision:form.revision,backgroundConsent:true,goal:'观察新增付费'},options);
  assert.equal(r.res.status,403,r.body);assert.equal(reads,baseline+1);
});
