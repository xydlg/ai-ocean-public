import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createCompanyReportClients} from '../src/dashboard/classified-report-clients.mjs';
import {readAdSwitches} from '../src/dashboard/report-client.mjs';
import {fetchAdSwitches} from '../src/observation/ad-switches.mjs';
import {createOceanEngineClient} from '../src/observation/oceanengine-api.mjs';
import {createReportHandler} from '../src/observation/report-service.mjs';

const base='https://center.example.invalid/bridge/public/api/oceanengine/v2';
const token='local-offline-switch-read-test-token';
const advertiserId='9007199254740993007';
const ids=Array.from({length:100},(_,i)=>String(9007199254740993100n+BigInt(i)));
const page=(list,pageSize)=>({list,page_info:{page:1,page_size:pageSize,total_number:list.length,total_page:list.length?1:0}});
const response=(edition,rows)=>({source:'oceanengine-api',advertiserId,edition,
  idField:edition==='standard'?'cdp_project_id':'cdp_promotion_id',rows});

async function config(t) {
  const dir=await mkdtemp(join(tmpdir(),'offline-switch-api-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const configPath=join(dir,'report.env');
  await writeFile(configPath,'ORGALPHA_REPORT_BASE_URL='+base+'\nORGALPHA_REPORT_TOKEN='+token+'\n',{mode:0o600});
  return configPath;
}

async function serve(t,getClient) {
  const server=createServer(createReportHandler({clientToken:token,getClient,log:()=>{}}));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>{ server.close(resolve);server.closeAllConnections(); }));
  return 'http://127.0.0.1:'+server.address().port;
}

test('两版管理 GET 与报表客户端联通，100 个长 ID 保持精确，单元每批最多20个',async t=>{
  const calls=[];
  const origin=await serve(t,()=>createOceanEngineClient({accessToken:'offline-only',fetchImpl:async(url,req)=>{
    assert.equal(req.method,'GET');
    assert.equal(url.origin,'https://api.oceanengine.com');
    assert.equal(req.headers['Access-Token'],'offline-only');
    assert.equal(url.searchParams.get('advertiser_id'),advertiserId);
    assert.equal(url.searchParams.get('page'),'1');
    const standard=url.pathname==='/open_api/v3.0/std_project/list/';
    if (!standard) assert.equal(url.pathname,'/open_api/v3.0/promotion/list/');
    const pageSize=standard?100:20;
    assert.equal(url.searchParams.get('page_size'),String(pageSize));
    const idField=standard?'project_id':'promotion_id';
    const fields=url.searchParams.get('fields');
    if (standard) assert.equal(fields,null);
    else assert.deepEqual(JSON.parse(fields),['advertiser_id',idField,'opt_status']);
    const batch=ids.slice(standard?0:(calls.length-1)*20,standard?100:calls.length*20);
    assert.equal(url.searchParams.get('filtering'),'{"'+(standard?'project_ids':'ids')+'":['+batch.join(',')+']}');
    calls.push([standard?'standard':'marketing',batch.length]);
    const records=batch.map(id=>({advertiser_id:advertiserId,[idField]:id,opt_status:standard?'ENABLE':'DISABLE',
      status_first:'DELIVERING',private_note:'omitted'}));
    const raw=JSON.stringify({code:0,data:page(records,pageSize)}).replace(/"(advertiser_id|promotion_id|project_id)":"(\d+)"/gu,'"$1":$2');
    return new Response(raw);
  }}));
  const configPath=await config(t);
  const fetchImpl=(url,req)=>{
    assert.equal(url.origin+url.pathname,base+'/orgalpha/ad-switches');
    return fetch(origin+'/v1/ad-switches'+url.search,req);
  };
  for (const edition of ['standard','marketing']) {
    const result=await readAdSwitches({advertiserId,edition,ids},{configPath,company:'orgalpha',fetchImpl});
    assert.deepEqual(result,response(edition,ids.map(id=>({id,enabled:edition==='standard'}))));
  }
  assert.deepEqual(calls,[['standard',100],...Array.from({length:5},()=>['marketing',20])]);
});

test('漏行及未知枚举保留未知，只采纳本户目标对象的明确开关',async()=>{
  const query={advertiserId,edition:'marketing',ids:ids.slice(0,6)};
  const row=(index,opt_status)=>({advertiser_id:advertiserId,promotion_id:ids[index],opt_status,status:'OK'});
  const records=[row(0,'ENABLE'),row(1,'DISABLE'),row(2,'DISABLE_BY_QUOTA'),row(3,'FROZEN'),row(4,undefined)];
  const run=data=>fetchAdSwitches({get:async()=>data},query);
  assert.deepEqual(await run(page(records,20)),response('marketing',[
    {id:ids[0],enabled:true},{id:ids[1],enabled:false},{id:ids[2],enabled:false},
  ]));
  const valid=page([records[0]],20);
  for (const data of [page([row(6,'ENABLE')],20),page([records[0],records[0]],20),
    page([{...records[0],advertiser_id:'7'}],20),page([{...records[0],advertiser_id:null}],20),
    page([{...records[0],promotion_id:Number(ids[0])}],20),page([{...records[0],promotion_id:undefined,project_id:ids[0]}],20),
    {...valid,list:[]},{...valid,page_info:{...valid.page_info,page:2}},
    {...valid,page_info:{...valid.page_info,total_page:2}},page(records,100),{}]) {
    await assert.rejects(run(data));
  }
  assert.deepEqual(await run(page([],20)),response('marketing',[]));
  assert.deepEqual((await fetchAdSwitches({get:async()=>page([{advertiser_id:advertiserId,project_id:ids[0],
    opt_status:'DISABLE_BY_QUOTA'}],100)},{...query,edition:'standard'})).rows,[]);
});

test('开关 HTTP 拒绝方法和越界参数，对平台限流给出重试时间',async t=>{
  let reads=0,fail='API HTTP 错误（429）';
  const origin=await serve(t,()=>{reads++;return {get:async()=>{throw Error(fail);}};});
  const qs='?advertiserId=7&edition=standard&ids=1';
  const route=origin+'/v1/ad-switches',headers={Authorization:'Bearer '+token};
  assert.equal((await fetch(route+qs)).status,401);
  assert.equal((await fetch(route+qs,{headers,method:'POST'})).status,405);
  for (const query of ['',qs+'&ids=2',qs+'&write=1',qs.replace('standard','both'),qs.replace('=7','=01'),
    qs+',1',qs+',0',qs+',1e5',qs+',',qs.replace('ids=1','ids='+Array.from({length:101},(_,i)=>i+1).join(',')),
    qs+'2'.repeat(2700)]) {
    assert.equal((await fetch(route+query,{headers})).status,400);
  }
  assert.equal(reads,0);
  for (const message of ['API HTTP 错误（429）','API 业务错误（code=40100）','API 业务错误（code=40110）']) {
    fail=message;
    const res=await fetch(route+qs,{headers});
    assert.equal(res.status,429);
    assert.equal(res.headers.get('retry-after'),'60');
  }
  fail='offline-platform-secret';
  const res=await fetch(route+qs,{headers});
  assert.equal(res.status,502);
  assert.ok(!(await res.text()).includes(fail));
});

test('消费端核对范围与布尔类型，旧服务缺能力、限流及凭据故障可区分',async t=>{
  const configPath=await config(t);
  const query={advertiserId,edition:'standard',ids:ids.slice(0,2)};
  const row={id:ids[0],enabled:false};
  const result=response('standard',[row]);
  const read=fetchImpl=>readAdSwitches(query,{configPath,company:'orgalpha',fetchImpl});
  assert.deepEqual(await read(()=>Response.json({...result,other:true,rows:[{...row,other:true}]})),result);
  for (const bad of [{source:'demo'},{advertiserId:'7'},{edition:'marketing'},{idField:'cdp_promotion_id'},
    {rows:[row,row]},{rows:[{id:ids[2],enabled:true}]},{rows:[{...row,enabled:'false'}]},{rows:[]}]) {
    if (bad.rows?.length===0) assert.deepEqual((await read(()=>Response.json({...result,...bad}))).rows,[]);
    else await assert.rejects(read(()=>Response.json({...result,...bad})),{status:502});
  }
  for (const http of [401,403,404,422,429]) {
    const request=read(()=>new Response('excluded response detail',{status:http,headers:{'retry-after':'44'}}));
    await assert.rejects(request,error=>error.status===([401,403].includes(http)?503:http) &&
      (!([401,403].includes(http)) || error.fatalAuth===true) && (http!==429 || error.retryAfter===44) &&
      !error.message.includes('excluded'));
  }
});

test('跨公司和读取途中撤权都不能交付任何广告开关',async t=>{
  let now=0,owner='orgbravo',reads=0;
  const started=Promise.withResolvers(),finish=Promise.withResolvers();
  const clients=createCompanyReportClients({
    listClassifiedReportAccounts:async()=>({advertisers:[{advertiserId,company:owner}],unclassifiedAdvertiserIds:[]}),
    async readAdSwitches(){reads++;started.resolve();await finish.promise;return response('standard',[{id:ids[0],enabled:true}]);},
  },()=>now);
  t.after(()=>clients.directory.close());
  const query={advertiserId,edition:'standard',ids:[ids[0]]};
  await assert.rejects(clients.orgalpha.readAdSwitches(query),{status:403});
  assert.equal(reads,0);
  const pending=clients.orgbravo.readAdSwitches(query);
  await started.promise;
  now=31_000;owner='orgalpha';finish.resolve();
  await assert.rejects(pending,{status:403,code:'ACCOUNT_NOT_AUTHORIZED'});
  assert.equal(reads,1);
});
