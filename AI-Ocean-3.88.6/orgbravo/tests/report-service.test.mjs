import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createReportHandler, validTokenFileMode } from '../src/observation/report-service.mjs';

const token = 'project-token-for-offline-tests-only';
const auth = { Authorization: 'Bearer ' + token };
const daily = '/v1/daily?advertiserId=9001234567890123456&startDate=2024-01-01&endDate=2024-12-31';
const details = '/v1/details?advertiserId=9001234567890123456&startDate=2024-01-01&endDate=2024-01-07&level=ad&page=1';
const entry = fileURLToPath(new URL('../src/observation/report-service.mjs', import.meta.url));
const emptyReport = {
  page_info: { page: 1, page_size: 20, total_number: 0, total_page: 0 },
  total_metrics: { stat_cost: 0, show_cnt: 0, click_cnt: 0, convert_cnt: 0 },
};

test('只为 systemd 凭据目录的 root:root bearer 接受 0440', () => {
  const dir = '/run/credentials/report.service';
  const bearer = join(dir, 'bearer');
  const metadata = { mode: 0o100440, uid: 0, gid: 0 };
  assert.equal(validTokenFileMode(metadata, bearer, dir), true);
  for (const mode of [0o400, 0o600]) {
    assert.equal(validTokenFileMode({ mode, uid: 123, gid: 456 }, '/private/token', undefined), true);
  }
  for (const [stat, path, directory] of [
    [{ ...metadata, uid: 1000 }, bearer, dir], [{ ...metadata, gid: 1000 }, bearer, dir],
    [{ ...metadata, mode: 0o460 }, bearer, dir], [{ ...metadata, mode: 0o444 }, bearer, dir],
    [{ ...metadata, mode: 0o4440 }, bearer, dir], [metadata, join(dir, 'different'), dir],
    [metadata, '/other/bearer', dir], [metadata, bearer, undefined], [metadata, bearer, 'relative'],
  ]) assert.equal(validTokenFileMode(stat, path, directory), false);
});

async function serve(t, getClient, options = {}) {
  const server = createServer(createReportHandler({ clientToken: token, getClient, ...options }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return (path, init = {}) => fetch('http://127.0.0.1:' + server.address().port + path, { headers: auth, ...init });
}

test('项目令牌读取账户和 366 天日报，成功请求各自取一次当前凭证', async t => {
  const paths = [];
  let clients = 0;
  const call = await serve(t, () => {
    clients++;
    return { get: async path => {
      paths.push(path);
      return path.startsWith('oauth2/') ? { list: [
        { account_type: 'ADVERTISER', account_id: '9123456789012345678', account_name: '示例', is_valid: true },
      ] } : emptyReport;
    } };
  });
  const accounts = await call('/v1/accounts');
  assert.equal(accounts.status, 200);
  assert.match(accounts.headers.get('cache-control'), /no-store/);
  assert.equal((await accounts.json()).advertisers[0].advertiserId, '9123456789012345678');
  const report = await call(daily);
  assert.equal(report.status, 200);
  assert.deepEqual((await report.json()).totals, { spendFen: 0, impressions: 0, clicks: 0, conversions: 0 });
  const limited = await call('/v1/accounts');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.deepEqual(paths, ['oauth2/advertiser/get/', 'v3.0/report/custom/get/']);
  assert.equal(clients, 2);
});

test('可选的开户主体分类复用原账户授权和限流，仅新增归属代码', async t=>{
  const id='9123456789012345678';
  const calls=[];
  const call=await serve(t,()=>({get:async(path,params)=>{
    calls.push(path);
    if (path==='oauth2/advertiser/get/') return {list:[
      {account_type:'ADVERTISER',account_id:id,account_name:'企业乙营销渠道',is_valid:true},
    ]};
    assert.deepEqual(params,{advertiser_ids:[id],fields:['id','company']});
    return [{id,company:'示例甲企业有限公司'}];
  }}));
  const response=await call('/v1/accounts?includeCompany=1');
  assert.equal(response.status,200);
  const entry=(await response.json()).advertisers[0];
  assert.equal(entry.company,'orgalpha');
  assert.equal(entry.name,'企业乙营销渠道');
  assert.ok(Array.isArray(entry.authorizations));
  assert.deepEqual(calls,['oauth2/advertiser/get/','2/advertiser/info/']);
  assert.equal((await call('/v1/accounts')).status,429);
});

test('认证、路由、方法和参数错误在任何上游操作前拒绝', async t => {
  let calls = 0;
  const call = await serve(t, () => { calls++; });
  for (const [path, init, status] of [
    [daily, { headers: {} }, 401], [daily, { headers: { Authorization: 'Bearer wrong' } }, 401],
    ['/v1/accounts?access_token=' + token, { headers: {} }, 401],
    ['/v1/accounts', { method: 'POST' }, 405], ['/v1/private', {}, 404],
    ['/v1/accounts?x=1', {}, 400], ['/v1/daily', {}, 400],
    ['/v1/accounts?includeCompany=0',{},400], ['/v1/accounts?includeCompany=1&includeCompany=1',{},400],
    ['/v1/accounts?includeCompany=1&x=1',{},400],
    [daily.replace('2024-01-01', '2023-12-31'), {}, 400], [daily.replace('2024-01-01', '2024-02-30'), {}, 400],
    [daily.replace('2024-12-31', '2023-01-01'), {}, 400], [daily.replace('9001234567890123456', '01'), {}, 400],
    [daily + '&advertiserId=2', {}, 400], [daily + '&other=1', {}, 400],
    [details, { headers: {} }, 401], [details, { method:'POST' }, 405],
    [details.replace('2024-01-07','2024-01-08'), {}, 400],
    [details.replace('level=ad','level=campaign'), {}, 400], [details+'&level=material',{},400],
    [details+'&edition=other',{},400], [details+'&edition=standard&edition=marketing',{},400],
    [details+'&page=2',{},400], [details.replace('&page=1',''),{},400],
    [details.replace('page=1','page=01'),{},400], [details.replace('page=1','page=1001'),{},400],
  ]) {
    const result = await call(path, init);
    assert.equal(result.status, status, path);
    assert.match(result.headers.get('cache-control'), /no-store/);
    const body = await result.json();
    assert.deepEqual(Object.keys(body), ['error']);
    assert.ok(!body.error.includes(token));
  }
  assert.equal(calls, 0);
});

test('明细接口仅返回请求页和真实报告层级，未开放所需字段的广告户收到 422', async t=>{
  const fields=['stat_cost','show_cnt','click_cnt','convert_cnt'];
  const metadata={data_topic:'STD_BASIC_DATA',dimensions:[{field:'example_ad_id',name:'广告ID',sort_able:true}],
    metrics:fields.map(field=>({field}))};
  const objectId='90071992547409931234';
  const calls=[];
  const call=await serve(t,()=>({get:async(path,params)=>{
    calls.push(path);
    if (path!=='v3.0/report/custom/get/') return {list:[metadata]};
    if (params.page===2) return {page_info:{page:2,page_size:20,total_page:1,total_number:1},rows:[]};
    assert.equal(params.page,1);
    return {page_info:{page:1,page_size:20,total_page:1,total_number:1},
      rows:[{dimensions:{example_ad_id:objectId},metrics:{stat_cost:'0.23',show_cnt:8,click_cnt:2,convert_cnt:1}}]};
  }}));
  const res=await call(details);
  assert.equal(res.status,200);
  const data=await res.json();
  assert.equal(data.source,'oceanengine-api');
  assert.equal(data.level,'ad');
  assert.equal(data.dataTopic,metadata.data_topic);
  assert.equal(data.idField,'example_ad_id');
  assert.equal(data.idLabel,'广告ID');
  assert.equal(data.sortField,'example_ad_id');
  assert.deepEqual(data.rows,[{id:objectId,name:null,spendFen:23,impressions:8,clicks:2,conversions:1}]);
  const unsupported=await call(details.replace('level=ad','level=material'));
  assert.equal(unsupported.status,422);
  assert.match((await unsupported.json()).error,/维度/u);
  assert.equal(calls.filter(path=>path==='v3.0/report/custom/get/').length,1);
  assert.equal((await call(details.replace('page=1','page=2'))).status,400);
  assert.equal((await call(details+'&edition=marketing')).status,422);
  const standard=await call(details+'&edition=standard');
  assert.equal(standard.status,200);
  assert.equal((await standard.json()).dataTopic,'STD_BASIC_DATA');
});

test('并发限流释放配额，区分本地凭证和平台故障，屏蔽原始错误', async t => {
  let entered, release;
  const ready = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const call = await serve(t, () => {
    if (++calls === 2) throw new Error('private-file-' + token);
    return { get: async () => {
      if (calls === 1) { entered(); await gate; return emptyReport; }
      throw new Error('provider-url-' + token);
    } };
  }, { maxConcurrent: 1 });
  const first = call(daily);
  await ready;
  try {
    assert.equal((await call(daily)).status, 429);
  } finally {
    release();
  }
  assert.equal((await first).status, 200);
  for (const status of [503, 502]) {
    const result = await call(daily);
    assert.equal(result.status, status);
    assert.ok(!(await result.text()).includes(token));
  }
});

test('账户树跨多个分支仍受总请求数限制，超限不返回半份账户', async t => {
  let pages = 0;
  const call = await serve(t, () => ({ get: async path => {
    pages++;
    if (path.startsWith('oauth2/')) return { list: [{
      account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', account_id: '15', is_valid: true,
    }] };
    return { accounts: [], cursor: 'page-' + pages };
  } }));
  const result = await call('/v1/accounts');
  assert.equal(result.status, 503);
  assert.equal(pages, 200);
  assert.deepEqual(Object.keys(await result.json()), ['error']);
});

test('生产入口拒绝公开权限的令牌文件，通过回环 HTTP 读取轮换后的授权', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'report-service-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bearerFile = join(dir, 'bearer');
  const grantFile = join(dir, 'grant.json');
  const offline = join(dir, 'mock-provider.mjs');
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const env = { ...process.env, OE_REPORT_PORT: String(port), OE_REPORT_CLIENT_TOKEN_FILE: bearerFile, OE_GRANT_FILE: grantFile };
  delete env.OE_ACCESS_TOKEN;
  await writeFile(bearerFile, token + '\n', { mode: 0o600 });
  await chmod(bearerFile, 0o644);
  assert.throws(() => execFileSync(process.execPath, [entry], { env, stdio: 'pipe' }),
    error => error.status === 1 && !(error.stderr.toString()).includes(token));
  await chmod(bearerFile, 0o400);
  await writeFile(grantFile, JSON.stringify({ app_id: '9000000000000101', access_token: 'offline-current' }), { mode: 0o600 });
  await writeFile(offline, `globalThis.fetch = async (_url, req) => {
    if (req.headers['Access-Token'] !== 'offline-current') return new Response(null, { status: 403 });
    return Response.json({ code: 0, data: ${JSON.stringify(emptyReport)} });
  };`);
  const child = spawn(process.execPath, ['--import', offline, entry], { env, stdio: 'ignore' });
  const stopped = once(child, 'exit');
  t.after(async () => { child.kill(); await stopped; });
  const address = 'http://127.0.0.1:' + port + daily;
  let first;
  for (let attempt = 0; attempt < 60; attempt++) {
    try { first = await fetch(address, { headers: auth }); break; } catch { await delay(25); }
  }
  assert.equal(first?.status, 200);
  await writeFile(grantFile, JSON.stringify({ app_id: '9000000000000101', access_token: 'offline-revoked' }));
  assert.equal((await fetch(address, { headers: auth })).status, 502);
});

test('分类目录缓存只供已获准的请求，命中计入总配额，满120秒后不再提供旧结果',async t=>{
  let now=10,reads=0,broken=false;
  const diagnostics=[];
  const call=await serve(t,()=>({get:async(path,params)=>{
    reads++;
    if (path==='oauth2/advertiser/get/') return {list:[
      {account_type:'ADVERTISER',account_id:'98',account_name:'示例',is_valid:true},
    ]};
    if (broken) throw Error('API 业务错误（code=40100）');
    return [{id:params.advertiser_ids[0],company:'示例乙企业有限公司'}];
  }}),{clock:()=>now,log:line=>diagnostics.push(line)});
  const url='/v1/accounts?includeCompany=1';
  const first=await (await call(url)).json();
  assert.equal(first.advertisers[0].company,'orgbravo');
  assert.equal((await call(url,{headers:{Authorization:'Bearer invalid'}})).status,401);
  assert.equal((await call(url+'&extra=1')).status,400);
  for(let index=1;index<60;index++) assert.equal((await call(url)).status,200);
  assert.equal((await call(url)).status,429);
  assert.equal(reads,2);
  now+=119_999;
  assert.deepEqual(await (await call(url)).json(),first);
  assert.equal(reads,2);
  now+=1;
  broken=true;
  const failed=await call(url);
  assert.equal(failed.status,502);
  assert.deepEqual(await failed.json(),{error:'上游数据读取失败'});
  assert.deepEqual(diagnostics,['report_upstream_failure endpoint=2/advertiser/info/ business=40100']);
  assert.equal((await call(url)).status,429);
  now+=30_000;
  broken=false;
  assert.equal((await call(url)).status,200);
  assert.equal(reads,6);
});

test('并发扫描仍受限，固定的上游路径及状态码之外不记录请求、异常或私有信息',async t=>{
  let now=0,exc,release,enter;
  const started=new Promise(resolve=>{enter=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  const diagnostics=[];
  const call=await serve(t,()=>({get:async()=>{
    if (exc) throw exc;
    enter();await gate;
    return {list:[]};
  }}),{clock:()=>now,log:line=>diagnostics.push(line)});
  const url='/v1/accounts?includeCompany=1';
  const first=call(url);
  await started;
  try { assert.equal((await call(url)).status,429); }
  finally {release();}
  assert.equal((await first).status,200);
  assert.equal((await call('/v1/accounts')).status,429);
  now+=120_000;
  for (const [error,kind] of [
    [Error('API HTTP 错误（429）'),'http=429'],
    [Error('https://api.oceanengine.com/path?access_token='+token),'class=request_or_response'],
    [Error('API 业务错误（code=40000）\n'+token),'class=request_or_response'],
  ]) {
    exc=error;
    const res=await call(url);
    assert.equal(res.status,502);
    assert.deepEqual(await res.json(),{error:'上游数据读取失败'});
    assert.equal(diagnostics.at(-1),'report_upstream_failure endpoint=oauth2/advertiser/get/ '+kind);
    now+=30_000;
  }
});

test('工作台目录命中开发者秒级频控后仅重取失败的原页，整次扫描最多追加一次请求',async t=>{
  const path='v3.0/customer_center/account/list/';
  const empty={page_info:{page:1,page_size:100,total_page:0,total_number:0}};
  for (const secondFails of [false,true]) {
    const requests=[];
    const call=await serve(t,()=>({get:async(endpoint,params)=>{
      if (endpoint==='oauth2/advertiser/get/') return {list:['10','20'].map(account_id=>
        ({account_id,account_type:'CUSTOMER_ADMIN',is_valid:true}))};
      assert.equal(endpoint,path);
      requests.push({id:params.account_id,page:params.page,at:performance.now()});
      if (requests.length===1 || (secondFails && params.account_id==='20')) throw Error('API 业务错误（code=40110）');
      return empty;
    }}),{log:()=>{}});
    const res=await call('/v1/accounts?includeCompany=1');
    assert.equal(res.status,secondFails?502:200);
    if (secondFails) assert.deepEqual(await res.json(),{error:'上游数据读取失败'});
    else assert.deepEqual((await res.json()).advertisers,[]);
    assert.deepEqual(requests.map(({id,page})=>[id,page]),[['10',1],['10',1],['20',1]]);
    assert.ok(requests[1].at-requests[0].at>=1000);
  }
});

test('平台其他码、其他接口及剩余时限不足的目录不进行重试',async t=>{
  const path='v3.0/customer_center/account/list/';
  for (const [endpoint,code,late,status] of [
    [path,40100,false,502],['oauth2/advertiser/get/',40110,false,502],[path,40110,true,503],
  ]) {
    let now=0,failures=0;
    const call=await serve(t,()=>({get:async api=>{
      if (api===endpoint) {
        failures++;
        if (late) now=56_000;
        throw Error('API 业务错误（code='+code+'）');
      }
      return {list:[{account_id:'10',account_type:'CUSTOMER_ADMIN',is_valid:true}]};
    }}),{log:()=>{},clock:()=>now});
    assert.equal((await call('/v1/accounts')).status,status);
    assert.equal(failures,1);
  }
});

test('日报 HTTP 接口按显式版本转发且回显主题，拒绝无效和重复版本',async t=>{
  const topics=[];
  const call=await serve(t,()=>({get:async(_path,params)=>{
    topics.push(params.data_topic);
    return emptyReport;
  }}));
  for (const [edition,dataTopic] of [['standard','STD_BASIC_DATA'],['marketing','BASIC_DATA']]) {
    const res=await call(daily+'&edition='+edition);
    assert.equal(res.status,200);
    const report=await res.json();
    assert.equal(report.edition,edition);
    assert.equal(report.dataTopic,dataTopic);
  }
  for (const extra of ['&edition=none','&edition=standard&edition=marketing','&edition=&unknown=1']) {
    assert.equal((await call(daily+extra)).status,400);
  }
  assert.deepEqual(topics,['STD_BASIC_DATA','BASIC_DATA']);
});

test('素材配置总频控只退避一次；已验证的字段按户、版本缓存两分钟，每次仍查询实时明细',async t=>{
  let now=0,configs=0,reads=0,blocked=true;
  const metadata={dimensions:[{field:'material_id',name:'素材ID',sort_able:true}],
    metrics:['stat_cost','show_cnt','click_cnt','convert_cnt'].map(field=>({field}))};
  const call=await serve(t,()=>({get:async(path,params)=>{
    if (path==='v3.0/report/custom/config/get/') {
      configs++;
      if (blocked) {blocked=false;throw Error('API 业务错误（code=40100）');}
      return {list:params.data_topics.map(data_topic=>({...metadata,data_topic}))};
    }
    reads++;
    return {page_info:{page:1,page_size:20,total_page:0,total_number:0}};
  }}),{clock:()=>now,log:()=>{}});
  const url=details.replace('level=ad','level=material')+'&edition=standard';
  assert.equal((await call(url)).status,200);
  assert.equal(configs,2);
  assert.equal((await call(url)).status,200);
  assert.equal(configs,2);
  assert.equal((await call(url.replace('standard','marketing'))).status,200);
  assert.equal((await call(url.replace('9001234567890123456','123'))).status,200);
  assert.equal(configs,4);
  now=120_000;
  assert.equal((await call(url)).status,200);
  assert.equal(configs,5);
  assert.equal(reads,5);
});
