import assert from 'node:assert/strict';
import test from 'node:test';
import {companyAccounts} from '../src/dashboard/company-accounts.mjs';
import {createCompanyReportClients} from '../src/dashboard/classified-report-clients.mjs';
import * as reportApi from '../src/dashboard/report-client.mjs';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {dashboardReports} from '../src/dashboard/report-routes.mjs';

const root='https://center.example.invalid/bridge/public/api/oceanengine';
const day='2026-12-04';
const tianId='90071992547409931234',dingId='90071992547409931235',objectId='90071992547409931236';

async function scopedFixture(t,reply,clock) {
  const dir=await mkdtemp(join(tmpdir(),'company-report-v2-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const configPath=join(dir,'report.env'),token='offline-company-token-'.repeat(3);
  await writeFile(configPath,`ORGALPHA_REPORT_BASE_URL=${root}/v2\nORGALPHA_REPORT_TOKEN=${token}\n`,{mode:0o600});
  const calls=[];
  async function fetchImpl(url,options) {
    const path=url.origin+url.pathname;
    calls.push(path);
    assert.equal(options.method,'GET');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,'Bearer '+token);
    const match=/^\/bridge\/public\/api\/oceanengine\/v2\/(orgalpha|orgbravo)\/(accounts|daily|details|ad-switches)$/u.exec(url.pathname);
    assert.ok(match);
    assert.equal(url.origin,'https://center.example.invalid');
    return reply(match[1],match[2],Object.fromEntries(url.searchParams));
  }
  const clients=createCompanyReportClients({
    ...reportApi,
    createCompanyReportClient:company=>reportApi.createCompanyReportClient(company,{configPath,fetchImpl}),
    listClassifiedReportAccounts(){assert.fail('正式企业客户端不能调用兼容目录');},
  },clock);
  t.after(()=>clients.directory.close());
  return {clients,calls};
}

test('两家公司的授权目录各自合并并发请求，较晚返回的结果只进入原公司缓存',async t=>{
  const orgalpha=Promise.withResolvers(),orgbravo=Promise.withResolvers(),calls=[];
  const directory=companyAccounts(Object.fromEntries(Object.entries({orgalpha,orgbravo}).map(([company,wait])=>
    [company,{listReportAccounts(){calls.push(company);return wait.promise;}}])));
  t.after(()=>directory.close());
  const d=directory.accounts('orgalpha'),d2=directory.accounts('orgalpha'),other=directory.accounts('orgbravo');
  const row=id=>({advertisers:[{advertiserId:id,name:'同名广告账户'}]});
  orgbravo.resolve(row('11'));
  assert.deepEqual(await other,row('11'));
  orgalpha.resolve(row('22'));
  assert.deepEqual(await Promise.all([d,d2]),[row('22'),row('22')]);
  assert.deepEqual(await directory.accounts('orgbravo'),row('11'));
  assert.deepEqual(calls,['orgalpha','orgbravo']);
});

test('公司接口未配置或读取失败时不从另一家公司返回数据，失败的请求可重试',async t=>{
  let reads=0;
  const directory=companyAccounts({orgalpha:{async listReportAccounts(){
    if (++reads===1) throw Object.assign(new Error('上游暂不可用'),{status:503});
    return {advertisers:[]};
  }}});
  t.after(()=>directory.close());
  assert.throws(()=>directory.accounts('orgbravo'),{status:503});
  await assert.rejects(directory.accounts('orgalpha'),{status:503});
  assert.deepEqual(await directory.accounts('orgalpha'),{advertisers:[]});
  assert.equal(reads,2);
});

test('按 API 返回的精确公司标识分组，隐藏未标识和重复归属的户号，展示名称不能更改归属',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'classified-report-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const configPath=join(dir,'report.env');
  await writeFile(configPath,`ORGALPHA_REPORT_BASE_URL=${root}/v2\n`+
    'ORGALPHA_REPORT_TOKEN='+('offline-only-'.repeat(4))+'\n',{mode:0o600});
  const source=[{advertiserId:'1',name:'企业甲品牌合作户',company:'orgbravo'},
    {advertiserId:'2',name:'无品牌',company:'orgalpha'},
    {advertiserId:'3',name:'企业甲',company:'unknown'},{advertiserId:'4',name:'企业乙'},
    {advertiserId:'5',name:'重叠',company:'orgbravo'},{advertiserId:'5',name:'重叠',company:'orgalpha'}];
  for (const [company,row] of [['orgbravo',source[0]],['orgalpha',source[1]]]) {
    const result=await reportApi.listClassifiedReportAccounts({configPath,company,fetchImpl:async url=>{
      assert.equal(url.href,`${root}/v2/${company}/accounts?includeCompany=1`);
      return Response.json({advertisers:source});
    }});
    assert.deepEqual(result.advertisers,[row]);
    assert.ok(result.unclassifiedAdvertiserIds.includes('5'));
  }
});

test('共享授权 API 的两家公司只发现一次目录，直接读报表与刷新后的在途响应都校验归属',async t=>{
  let at=0,owner='orgbravo',reads=0,writes=0;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const clients=createCompanyReportClients({
    async listClassifiedReportAccounts(){reads++;return {advertisers:[{advertiserId:'9',name:'相同名称',company:owner}]};},
    async readReportRange(id,from,to,options){
      assert.equal(options?.company,undefined);
      assert.equal(options?.tenant,undefined);
      writes++;entered.resolve();await release.promise;return {};
    },
    async readReportDetails(){assert.fail('禁止越公司派发明细');},
  },()=>at);
  const directory=companyAccounts(clients);
  t.after(()=>directory.close());
  const [ding,tian]=await Promise.all([directory.accounts('orgalpha'),directory.accounts('orgbravo')]);
  assert.deepEqual(ding.advertisers,[]);
  assert.deepEqual(tian.advertisers,[{advertiserId:'9',name:'相同名称'}]);
  assert.equal(reads,1);
  await assert.rejects(clients.orgalpha.readReportDetails({advertiserId:'9'}),{status:403});
  const pending=clients.orgbravo.readReportRange('9','2026-12-03','2026-12-03',{company:'orgalpha',tenant:'orgalpha'});
  await Promise.race([entered.promise,pending.then(()=>assert.fail('日报请求未派发'))]);
  owner='orgalpha';
  at+=31_000;
  release.resolve();
  await assert.rejects(pending,{status:403});
  assert.equal(writes,1);
  assert.equal(reads,2);
  assert.deepEqual((await clients.orgbravo.listReportAccounts()).advertisers,[]);
});

test('报表路由从同一版目录校验归属，拒绝冲突、撤回以及查目录时已断开的请求',async t=>{
  let at=0,reads=0,owner='orgbravo',loadGate,readGate;
  const clients=createCompanyReportClients({
    async listClassifiedReportAccounts(){
      await loadGate?.promise;
      return {advertisers:[{advertiserId:'1',company:owner},{advertiserId:'2',company:'orgbravo'},
        {advertiserId:'2',company:'orgalpha'},{advertiserId:'3',company:owner}],unclassifiedAdvertiserIds:['3']};
    },
    async readReportRange(id){reads++;await readGate?.promise;return id;},
  },()=>at);
  const reports=dashboardReports(clients);
  t.after(()=>reports.close());
  const read=(company,id,response=new EventEmitter())=>reports.read({method:'GET'},response,
    new URL('http://localhost/api/reports/'+company+'/daily?advertiserId='+id+'&startDate=2026-12-01&endDate=2026-12-01'));
  for (const id of ['2','3','4']) await assert.rejects(read('orgbravo',id),{status:403});
  assert.equal(await read('orgbravo','1'),'1');
  readGate=Promise.withResolvers();
  const pending=read('orgbravo','1');
  await new Promise(resolve=>setImmediate(resolve));
  owner='orgalpha';at+=30_000;readGate.resolve();
  await assert.rejects(pending,{status:403});
  assert.equal(await read('orgalpha','1'),'1');
  at+=30_000;loadGate=Promise.withResolvers();
  const response=new EventEmitter(),closed=read('orgalpha','1',response);
  response.emit('close');loadGate.resolve();
  await assert.rejects(closed,{name:'AbortError'});
  assert.equal(reads,3);
});

test('分享和提交同一缓存周期内逐次整批读最新归属，一户撤权、归属冲突或未分类即阻断',async t=>{
  let reads=0,revoked=[],advertisers=[{advertiserId:'11',company:'orgbravo'},{advertiserId:'22',company:'orgbravo'}];
  const clients=createCompanyReportClients({async listClassifiedReportAccounts({signal}){
    signal.throwIfAborted();reads++;return {advertisers:[...advertisers],unclassifiedAdvertiserIds:revoked};
  }},()=>10);
  t.after(()=>clients.directory.close());
  const scope=()=>clients.orgbravo.knownSharedAccountScope?.(['11','22']);
  assert.equal(scope(),null);
  assert.equal((await clients.orgbravo.listReportAccounts()).advertisers.length,2);
  assert.deepEqual(scope(),{blocked:false,restoredAt:new Map()});
  const check=(ids=['11','22'],opts)=>clients.orgbravo.checkSharedAccounts(ids,opts);
  assert.equal(await check(),true);
  revoked=['22'];assert.equal(await check(),false);
  assert.deepEqual(scope(),{blocked:true,restoredAt:null});
  revoked=[];advertisers.push({advertiserId:'22',company:'orgalpha'});assert.equal(await check(),false);
  advertisers=[{advertiserId:'11',company:'orgalpha'}];assert.equal(await check(['11']),false);
  const calls=reads;assert.equal(calls,5);
  for(const invalid of [[],['11','11'],['other']])assert.equal(await check(invalid),false);
  await assert.rejects(()=>check(['11'],{signal:AbortSignal.abort()}));
  assert.equal(reads,calls);
  advertisers=[{advertiserId:'11',company:'orgbravo'},{advertiserId:'22',company:'orgbravo'}];
  assert.equal(await check(),true);
  assert.deepEqual(scope(),{blocked:false,restoredAt:new Map([['11',10],['22',10]])});
});

test('公司客户端走真实企业 HTTPS 契约，调用方传入的公司和查询附加字段不能换路由',async t=>{
  let wrongTenant=false;
  const tian={advertiserId:tianId,name:'企业甲同名户'};
  const ding={advertiserId:dingId,name:'企业乙同名户'};
  const query={advertiserId:tianId,startDate:day,endDate:day,edition:'standard'};
  const totals={spendFen:0,impressions:0,clicks:0,conversions:0};
  const scope={source:'oceanengine-api',advertiserId:tianId};
  const daily={...scope,...query,dataTopic:'STD_BASIC_DATA',days:[{date:day,...totals}],totals};
  const detail={...scope,startDate:day,endDate:day,level:'ad',page:2,pageSize:20,total:21,
    dataTopic:'STD_BASIC_DATA',idField:'cdp_project_id',idLabel:'项目',sortField:'stat_cost',
    rows:[{id:objectId,name:null,...totals}]};
  const switches={...scope,edition:'standard',idField:'cdp_project_id',rows:[{id:objectId,enabled:true}]};
  const {clients,calls}=await scopedFixture(t,(company,resource,params)=>{
    if (resource==='accounts') {
      assert.deepEqual(params,{});
      return Response.json({company,advertisers:[company==='orgbravo'?tian:ding]});
    }
    assert.equal(company,'orgbravo');
    if (resource==='daily') {
      assert.deepEqual(params,query);
      return Response.json({...daily,...(wrongTenant && {tenant:'orgalpha'})});
    }
    if (resource==='details') {
      assert.deepEqual(params,{...query,level:'ad',page:'2'});
      return Response.json(detail);
    }
    assert.deepEqual(params,{advertiserId:tianId,edition:'standard',ids:objectId});
    return Response.json(switches);
  });
  const tianClient=clients.orgbravo;
  const forged={company:'orgalpha',fetchImpl:()=>assert.fail('调用参数不能覆盖企业传输')};
  assert.deepEqual(await clients.directory.accounts('orgalpha'),{advertisers:[ding]});
  assert.deepEqual(await tianClient.listReportAccounts(forged),{advertisers:[tian]});
  await assert.rejects(tianClient.readReportRange(dingId,day,day,{...forged,edition:'standard'}),{status:403});
  assert.deepEqual(await tianClient.readReportRange(tianId,day,day,{...forged,edition:'standard'}),daily);
  assert.deepEqual(await tianClient.readReportDetails({...query,level:'ad',page:2,company:'orgalpha'},forged),detail);
  assert.deepEqual(await tianClient.readAdSwitches({advertiserId:tianId,edition:'standard',ids:[objectId],company:'orgalpha'},forged),switches);
  wrongTenant=true;
  await assert.rejects(tianClient.readReportRange(tianId,day,day,{edition:'standard'}),{status:502});
  assert.equal(await tianClient.checkSharedAccounts([tianId],forged),true);
  assert.equal(await tianClient.checkSharedAccounts([tianId,dingId],forged),false);
  assert.deepEqual(calls.map(url=>url.slice(root.length)),['/v2/orgalpha/accounts','/v2/orgbravo/accounts',
    '/v2/orgbravo/daily','/v2/orgbravo/details','/v2/orgbravo/ad-switches','/v2/orgbravo/daily',
    '/v2/orgbravo/accounts','/v2/orgbravo/accounts']);
});

test('企业目录独立过期，失效和伪造范围拒绝派发且不清除另一家缓存',async t=>{
  let at=0,dingStatus=200,tianMode='normal';
  const {clients,calls}=await scopedFixture(t,(company,resource)=>{
    assert.equal(resource,'accounts');
    if (company==='orgalpha') {
      if (dingStatus!==200) return Response.json({}, {status:dingStatus,headers:{'Retry-After':'7'}});
      return Response.json({advertisers:[{advertiserId:dingId,name:null,company}]});
    }
    const advertiser={advertiserId:tianId,name:null,company};
    if (tianMode==='wrong-root') return Response.json({company:'orgalpha',advertisers:[advertiser]});
    if (tianMode==='wrong-row') return Response.json({company,advertisers:[{...advertiser,company:'orgalpha'}]});
    if (tianMode==='duplicate') return Response.json({company,advertisers:[advertiser,advertiser]});
    return Response.json({company,advertisers:tianMode==='empty'?[]:[advertiser]});
  },()=>at);
  await clients.orgalpha.listReportAccounts();
  at=10_000;
  await Promise.all([clients.orgbravo.listReportAccounts(),clients.orgbravo.listReportAccounts()]);
  assert.equal(calls.length,2);
  dingStatus=429;
  at=30_001;
  await assert.rejects(clients.orgalpha.accountAccess(dingId),{status:429,retryAfter:7});
  assert.equal(await clients.orgbravo.accountAccess(tianId),'authorized');
  assert.equal(calls.length,3);
  tianMode='empty';
  assert.equal(await clients.orgbravo.checkSharedAccounts([tianId]),false);
  assert.equal(calls.length,4);
  at=40_001;
  assert.equal(await clients.orgbravo.accountAccess(tianId),'unverified');
  await assert.rejects(clients.orgbravo.readReportRange(tianId,day,day),{status:403,code:'ACCOUNT_SCOPE_UNVERIFIED'});
  assert.equal(calls.length,5);
  for (const mode of ['wrong-root','wrong-row','duplicate']) {
    tianMode=mode;
    await assert.rejects(clients.orgbravo.checkSharedAccounts([tianId]),{status:502,fatalAuth:true});
  }
  dingStatus=200;
  assert.equal(await clients.orgalpha.accountAccess(dingId),'authorized');
  assert.equal(calls.filter(url=>url.endsWith('/orgalpha/accounts')).length,3);
  assert.equal(calls.filter(url=>url.endsWith('/orgbravo/accounts')).length,6);
});

test('两家公司已分别列出同户才阻断分享和提交，故障保留冲突，目录成功缺户后恢复',async t=>{
  let at=0,dingHasShared=true,dingUnavailable=true;
  const row=advertiserId=>({advertiserId,name:null});
  const {clients,calls}=await scopedFixture(t,(company,resource)=>{
    if (resource==='daily') {
      assert.equal(company,'orgbravo');
      return Response.json({source:'oceanengine-api',advertiserId:tianId,startDate:day,endDate:day,days:[],
        totals:{spendFen:0,impressions:0,clicks:0,conversions:0}});
    }
    assert.equal(resource,'accounts');
    if (company==='orgbravo') return Response.json({company,advertisers:[row(tianId),row(objectId)]});
    if (dingUnavailable) return Response.json({}, {status:429,headers:{'Retry-After':'7'}});
    return Response.json({company,advertisers:[row(dingId),...(dingHasShared?[row(tianId)]:[])]});
  },()=>at);
  const checkTian=(ids=[tianId])=>clients.orgbravo.checkSharedAccounts(ids);
  const dingReads=()=>calls.filter(url=>url.endsWith('/orgalpha/accounts')).length;
  assert.equal(await checkTian(),true);
  assert.equal(await clients.orgbravo.checkReadAccounts([tianId]),true);
  assert.equal(clients.orgbravo.hasKnownAccountConflict([tianId]),false);
  assert.equal(dingReads(),0);
  dingUnavailable=false;
  assert.deepEqual((await clients.orgalpha.listReportAccounts()).advertisers,[row(dingId),row(tianId)]);
  const beforePreview=calls.length;
  assert.equal(clients.orgbravo.hasKnownAccountConflict([objectId]),false);
  assert.equal(clients.orgbravo.hasKnownAccountConflict([objectId,tianId]),true);
  assert.equal(clients.orgalpha.hasKnownAccountConflict([tianId]),true);
  assert.equal(calls.length,beforePreview);
  assert.equal(await checkTian([objectId,tianId]),false);
  assert.equal(await clients.orgbravo.checkReadAccounts([objectId,tianId]),true);
  assert.equal(await checkTian([objectId]),true);
  assert.equal(dingReads(),1);
  assert.equal(await clients.orgalpha.checkSharedAccounts([tianId]),false);
  assert.equal(await clients.orgalpha.checkReadAccounts([tianId]),true);
  assert.equal(await clients.orgalpha.checkSharedAccounts([dingId]),true);
  assert.equal(await clients.orgalpha.accountAccess(tianId),'authorized');
  assert.equal((await clients.orgbravo.readReportRange(tianId,day,day)).advertiserId,tianId);

  at=31_000;
  dingUnavailable=true;
  await assert.rejects(clients.orgalpha.listReportAccounts(),{status:429,retryAfter:7});
  await assert.rejects(clients.orgalpha.checkSharedAccounts([tianId]),{status:429,fatalAuth:true,retryAfter:7});
  const duringFailure=dingReads();
  assert.equal(clients.orgbravo.hasKnownAccountConflict([tianId]),true);
  assert.equal(await checkTian(),false);
  assert.equal(await clients.orgbravo.checkReadAccounts([tianId]),true);
  assert.equal(dingReads(),duringFailure);

  dingUnavailable=false;
  dingHasShared=false;
  assert.deepEqual((await clients.orgalpha.listReportAccounts()).advertisers,[row(dingId)]);
  assert.equal(clients.orgbravo.hasKnownAccountConflict([tianId]),false);
  assert.equal(await clients.orgalpha.accountAccess(tianId),'unverified');
  assert.equal(await clients.orgalpha.checkReadAccounts([tianId]),false);
  assert.equal(await checkTian([objectId,tianId]),true);
});

test('双主体归属观察区分只核实一侧、冲突及解除，回放和取消都不发目录请求',async t=>{
  let at=10,shared=true,unavailable=false;
  const row=advertiserId=>({advertiserId,name:null});
  const {clients,calls}=await scopedFixture(t,(company,resource)=>{
    assert.equal(resource,'accounts');
    if (company==='orgbravo') return Response.json({company,advertisers:[row(tianId),row(objectId)]});
    if (unavailable) return Response.json({},{status:429});
    return Response.json({company,advertisers:[row(dingId),...(shared?[row(tianId)]:[])]});
  },()=>at);
  const watched=[tianId,objectId,dingId],a=[],b=[],local=[];
  const observe=list=>(conflictFor,observedAt)=>list.push([observedAt,...watched.map(conflictFor)]);
  const stop=clients.orgbravo.observeSharedConflicts?.(observe(a));
  clients.orgalpha.observeSharedConflicts?.(observe(b));
  clients.orgbravo.observeDirectory((hasAccount,observedAt)=>local.push([observedAt,...watched.map(hasAccount)]));
  assert.deepEqual(calls,[]);
  await clients.orgbravo.listReportAccounts();
  assert.deepEqual(a,[[10,null,null,false]]);
  assert.deepEqual(b,a);
  assert.deepEqual(local,[[10,true,true,false]]);
  assert.ok(calls.every(url=>url.endsWith('/orgbravo/accounts')));

  at=11;
  await clients.orgalpha.listReportAccounts();
  assert.deepEqual(a.at(-1),[11,true,false,false]);
  assert.deepEqual(b,a);
  assert.equal(local.length,1);
  const replay=[],beforeReplay=calls.length;
  const stopReplay=clients.orgbravo.observeSharedConflicts(observe(replay));
  assert.deepEqual(replay,[[11,true,false,false]]);
  assert.equal(calls.length,beforeReplay);
  stopReplay();stop();

  at=12;unavailable=true;
  await assert.rejects(clients.orgalpha.checkReadAccounts([dingId]),{status:429});
  assert.equal(b.length,2);
  at=13;unavailable=false;shared=false;
  assert.equal(await clients.orgalpha.checkReadAccounts([dingId]),true);
  assert.deepEqual(b.at(-1),[13,false,false,false]);
  assert.equal(a.length,2);
  assert.equal(replay.length,1);
  assert.equal(local.length,1);
});

test('冲突落盘失败只挡本公司共享和写入，恢复时先保存故障期间实际观察到的冲突',async t=>{
  let at=10,unwritable=false,dingMembers=[dingId];
  const row=advertiserId=>({advertiserId,name:null});
  const {clients,calls}=await scopedFixture(t,(company,resource)=>{
    if (resource==='accounts') return Response.json({company,advertisers:(company==='orgbravo'?[tianId,objectId]:dingMembers).map(row)});
    assert.equal(company,'orgbravo');assert.equal(resource,'daily');
    return Response.json({source:'oceanengine-api',advertiserId:tianId,startDate:day,endDate:day,days:[],
      totals:{spendFen:0,impressions:0,clicks:0,conversions:0}});
  },()=>at);
  const client=clients.orgbravo,applied=[];
  client.observeSharedConflicts?.((conflictFor,time)=>{
    if (unwritable) throw new Error('模拟冲突落盘失败');
    applied.push([time,conflictFor(tianId),conflictFor(objectId)]);
  });
  await client.listReportAccounts();
  await clients.orgalpha.listReportAccounts();
  at=11;unwritable=true;dingMembers=[dingId,tianId];
  assert.equal(await clients.orgalpha.checkReadAccounts([dingId]),true);
  assert.equal(await client.accountAccess(tianId),'authorized');
  assert.equal((await client.readReportRange(tianId,day,day)).advertiserId,tianId);
  at=12;dingMembers=[dingId,objectId];
  assert.equal(await clients.orgalpha.checkReadAccounts([dingId]),true);
  at=13;dingMembers=[dingId];
  assert.equal(await clients.orgalpha.checkSharedAccounts([dingId]),true);
  assert.equal(client.hasKnownAccountConflict([tianId,objectId]),false);
  assert.equal(client.knownSharedAccountScope([tianId,objectId]).blocked,true);
  await assert.rejects(client.checkSharedAccounts([tianId]),{status:503,fatalAuth:true});
  assert.equal(await client.checkReadAccounts([objectId]),true);

  const dingReads=calls.filter(url=>url.endsWith('/orgalpha/accounts')).length;
  unwritable=false;at=14;
  assert.equal(await client.checkSharedAccounts([tianId,objectId]),true);
  assert.equal(client.knownSharedAccountScope([tianId,objectId]).blocked,false);
  assert.deepEqual(applied.slice(0,3),[[10,null,null],[10,false,false],[11,true,false]]);
  assert.ok(applied.slice(3,-1).some(([, ,conflict])=>conflict===true));
  assert.deepEqual(applied.at(-1),[14,false,false]);
  assert.equal(calls.filter(url=>url.endsWith('/orgalpha/accounts')).length,dingReads);
});

test('待存冲突超过单份目录容量时先撤销本地共享再应用最新目录',async t=>{
  let at=10,unwritable=false;
  const member={orgbravo:tianId,orgalpha:null};
  const {clients}=await scopedFixture(t,(company,resource)=>{
    assert.equal(resource,'accounts');
    return Response.json({company,advertisers:member[company]?[{advertiserId:member[company],name:null}]:[]});
  },()=>at);
  const client=clients.orgbravo,applied=[];
  client.observeSharedConflicts((conflictFor,observedAt)=>{
    if (unwritable) throw new Error('模拟冲突落盘失败');
    applied.push([observedAt,...[tianId,dingId,objectId,'91'].map(conflictFor)]);
  });
  assert.equal(await client.checkReadAccounts([tianId]),true);
  unwritable=true;
  for (const id of [tianId,dingId,objectId]) {
    at++;
    member.orgbravo=id;assert.equal(await client.checkReadAccounts([id]),true);
    member.orgalpha=id;assert.equal(await clients.orgalpha.checkReadAccounts([id]),true);
  }
  member.orgalpha=null;
  assert.equal(await clients.orgalpha.checkReadAccounts([objectId]),false);
  assert.equal(client.knownSharedAccountScope([objectId]).blocked,true);
  unwritable=false;at++;
  assert.equal(await client.checkSharedAccounts([objectId]),true);
  assert.equal(client.hasKnownAccountConflict([objectId]),false);
  assert.deepEqual(applied.at(-2).slice(1),[true,true,true,true]);
  assert.deepEqual(applied.at(-1),[at,false,false,false,false]);
});

test('同公司的旧目录迟回不能清除或重建已重新核实的同时归属',async t=>{
  for (const currentIncludes of [true,false]) await t.test(currentIncludes?'保留较新的冲突':'保留较新的无重叠结果',async t=>{
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    const shared={advertiserId:tianId,name:null};
    let dingReads=0;
    const {clients}=await scopedFixture(t,async(company,resource)=>{
      assert.equal(resource,'accounts');
      if (company==='orgbravo') return Response.json({company,advertisers:[shared]});
      if (++dingReads===1) {
        entered.resolve();
        await release.promise;
        return Response.json({company,advertisers:currentIncludes?[]:[shared]});
      }
      return Response.json({company,advertisers:currentIncludes?[shared]:[]});
    },()=>0);
    const notifications=[];
    clients.orgalpha.observeDirectory?.((hasAccount,at)=>notifications.push([hasAccount(tianId),at]));
    const checkTian=()=>clients.orgbravo.checkSharedAccounts([tianId]);
    const checkDing=()=>clients.orgalpha.checkSharedAccounts([tianId]);
    if (currentIncludes) assert.equal(await checkTian(),true);
    const older=currentIncludes?clients.orgalpha.listReportAccounts():checkDing();
    try {
      await Promise.race([entered.promise,older.then(()=>assert.fail('旧目录应在途'))]);
      assert.equal(await clients.orgalpha.checkReadAccounts([tianId]),currentIncludes);
      assert.deepEqual(notifications,[[currentIncludes,0]]);
      if (currentIncludes) assert.equal(await checkTian(),false);
    } finally {
      release.resolve();
      assert.deepEqual(await older,currentIncludes?{advertisers:[shared]}:false);
    }
    assert.equal(await checkTian(),!currentIncludes);
    assert.deepEqual(notifications,[[currentIncludes,0]]);
    assert.equal(dingReads,2);
  });
});

test('同一企业同时发起的新鲜复核共用待发送的目录请求，并独立取消和校验户号',async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),calls=[];
  const clients=createCompanyReportClients({createCompanyReportClient:company=>({
    async listReportAccounts({signal}) {
      calls.push({company,signal});
      if (company==='orgbravo') {
        entered.resolve();
        await release.promise;
      }
      signal.throwIfAborted();
      return {advertisers:[{advertiserId:company==='orgbravo'?tianId:dingId}]};
    },
  })});
  t.after(()=>clients.directory.close());
  const cancelled=new AbortController();
  const abandoned=assert.rejects(clients.orgbravo.checkSharedAccounts([tianId],{signal:cancelled.signal}),{name:'AbortError'});
  const members=Promise.all(Array.from({length:24},()=>clients.orgbravo.checkSharedAccounts([tianId])));
  const missing=clients.orgbravo.checkSharedAccounts([objectId]);
  const other=clients.orgalpha.checkSharedAccounts([dingId]);
  try {
    await entered.promise;
    cancelled.abort();
    await abandoned;
    assert.equal(await other,true);
    assert.deepEqual(calls.map(({company})=>company),['orgbravo','orgalpha']);
    assert.equal(calls[0].signal.aborted,false);
  } finally {release.resolve();}
  assert.deepEqual(await members,Array(24).fill(true));
  assert.equal(await missing,false);
});

test('上游已发出后到达的复核重新读取目录，后来的撤权阻止较早响应恢复权限',async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let reads=0;
  const clients=createCompanyReportClients({createCompanyReportClient:()=>({
    async listReportAccounts() {
      if (++reads>1) return {advertisers:[]};
      entered.resolve();
      await release.promise;
      return {advertisers:[{advertiserId:tianId}]};
    },
  })});
  t.after(()=>clients.directory.close());
  const check=()=>clients.orgbravo.checkSharedAccounts([tianId]);
  const older=check();
  await entered.promise;
  const fresh=check();
  try {
    await Promise.resolve();
    assert.equal(reads,2);
    assert.equal(await fresh,false);
  } finally {release.resolve();}
  assert.equal(await older,false);
  assert.deepEqual(clients.orgbravo.knownSharedAccountScope([tianId]),{blocked:true,restoredAt:null});
});

test('新鲜复核全部在发送前取消时不读取目录，下一次复核仍可正常派发',async t=>{
  let reads=0;
  const clients=createCompanyReportClients({createCompanyReportClient:()=>({
    async listReportAccounts() {
      reads++;
      return {advertisers:[{advertiserId:tianId}]};
    },
  })});
  t.after(()=>clients.directory.close());
  const signals=[new AbortController(),new AbortController()];
  const pending=signals.map(({signal})=>
    assert.rejects(clients.orgbravo.checkSharedAccounts([tianId],{signal}),{name:'AbortError'}));
  for (const controller of signals) controller.abort();
  await Promise.all(pending);
  assert.equal(reads,0);
  assert.equal(clients.orgbravo.knownSharedAccountScope([tianId]),null);
  assert.equal(await clients.orgbravo.checkSharedAccounts([tianId]),true);
  assert.equal(reads,1);
});

test('企业目录观察按公司同步通知，忽略失败和中断，可回放当前目录并取消订阅',async t=>{
  let at=100,hasOverlap=true,dingFailure=false,orgbravoGate;
  const {clients,calls}=await scopedFixture(t,async(company,resource)=>{
    assert.equal(resource,'accounts');
    if (company==='orgalpha' && dingFailure) return Response.json({},{status:429});
    if (company==='orgbravo' && orgbravoGate) {
      orgbravoGate.entered.resolve();
      await orgbravoGate.release.promise;
    }
    const ids=company==='orgbravo'?[tianId]:hasOverlap?[dingId,tianId]:[dingId];
    return Response.json({company,advertisers:ids.map(advertiserId=>({advertiserId,name:null}))});
  },()=>at);
  const observations={orgbravo:[],orgalpha:[]};
  const observe=company=>(hasAccount,observedAt)=>observations[company].push([observedAt,hasAccount(tianId),hasAccount(dingId)]);
  clients.orgbravo.observeDirectory?.(observe('orgbravo'));
  const stopDing=clients.orgalpha.observeDirectory?.(observe('orgalpha'));
  assert.deepEqual(observations,{orgbravo:[],orgalpha:[]});
  assert.deepEqual(calls,[]);
  await clients.orgbravo.listReportAccounts();
  assert.deepEqual(observations,{orgbravo:[[100,true,false]],orgalpha:[]});
  at=110;
  assert.equal(await clients.orgalpha.checkSharedAccounts([tianId]),false);
  assert.deepEqual(observations,{orgbravo:[[100,true,false]],orgalpha:[[110,true,true]]});
  let lastObservation;
  at=120;
  const stopTian=clients.orgbravo.observeDirectory((hasAccount,observedAt)=>{lastObservation={hasAccount,observedAt};});
  assert.equal(lastObservation.observedAt,100);
  assert.equal(lastObservation.hasAccount(tianId),true);
  assert.equal(lastObservation.hasAccount(dingId),false);
  await clients.orgbravo.listReportAccounts();
  assert.deepEqual(observations.orgbravo,[[100,true,false]]);

  dingFailure=true;
  await assert.rejects(clients.orgalpha.checkReadAccounts([dingId]),{status:429});
  assert.deepEqual(observations.orgalpha,[[110,true,true]]);
  orgbravoGate={entered:Promise.withResolvers(),release:Promise.withResolvers()};
  const abort=new AbortController();
  const pending=clients.orgbravo.checkReadAccounts([tianId],{signal:abort.signal});
  try {
    await Promise.race([orgbravoGate.entered.promise,pending.then(()=>assert.fail('目录请求未派发'))]);
    abort.abort();
  } finally {orgbravoGate.release.resolve();}
  await assert.rejects(pending,{name:'AbortError'});
  assert.deepEqual(observations.orgbravo,[[100,true,false]]);

  at=130;dingFailure=false;hasOverlap=false;
  assert.equal(await clients.orgalpha.checkReadAccounts([dingId]),true);
  assert.deepEqual(observations.orgalpha,[[110,true,true],[130,false,true]]);
  stopDing();stopTian();
  assert.equal(await clients.orgalpha.checkReadAccounts([dingId]),true);
  assert.equal(await clients.orgbravo.checkReadAccounts([tianId]),true);
  assert.deepEqual(observations.orgalpha,[[110,true,true],[130,false,true]]);
  assert.deepEqual(observations.orgbravo,[[100,true,false],[130,true,false]]);
  assert.equal(lastObservation.observedAt,100);
  assert.equal(calls.filter(url=>url.endsWith('/orgbravo/accounts')).length,3);
  assert.equal(calls.filter(url=>url.endsWith('/orgalpha/accounts')).length,4);
});

test('旧版分类目录只获取一次，分别通知两家公司已唯一核实的户号',async t=>{
  const known=[tianId,dingId,objectId,'91'];
  const rows=[{advertiserId:tianId,company:'orgbravo'},{advertiserId:dingId,company:'orgalpha'},
    {advertiserId:objectId,company:'orgbravo'},{advertiserId:objectId,company:'orgalpha'},{advertiserId:'91',company:'orgalpha'}];
  let reads=0;
  const clients=createCompanyReportClients({async listClassifiedReportAccounts(){
    reads++;
    return {advertisers:rows,unclassifiedAdvertiserIds:['91']};
  }},()=>12);
  t.after(()=>clients.directory.close());
  assert.equal(clients.orgbravo.observeSharedConflicts,undefined);
  const observations=[];
  const listener=company=>(hasAccount,observedAt)=>observations.push([company,known.filter(hasAccount),observedAt]);
  clients.orgalpha.observeDirectory?.(listener('orgalpha'));
  clients.orgbravo.observeDirectory?.(listener('orgbravo'));
  assert.equal(reads,0);
  await clients.orgbravo.listReportAccounts();
  await clients.orgalpha.listReportAccounts();
  assert.equal(reads,1);
  assert.deepEqual(observations,[['orgalpha',[dingId],12],['orgbravo',[tianId],12]]);
});

test('落盘失败的缺户观察须先重试，较新的目录恢复不能跳过它',async t=>{
  let at=10,included=true,reject='none';
  const {clients,calls}=await scopedFixture(t,(company,resource)=>{
    assert.equal(company,'orgbravo');
    assert.equal(resource,'accounts');
    return Response.json({company,advertisers:included?[{advertiserId:tianId,name:null}]:[]});
  },()=>at);
  const client=clients.orgbravo,attempted=[],applied=[];
  const stop=client.observeDirectory((hasAccount,observedAt)=>{
    const present=hasAccount(tianId);
    attempted.push([observedAt,present]);
    if (reject===(present?'present':'missing')) throw new Error('模拟持久化失败');
    applied.push([observedAt,present]);
  });
  await client.listReportAccounts();
  at=11;included=false;reject='missing';
  await assert.rejects(client.checkReadAccounts([tianId]),{status:503});
  await assert.rejects(client.listReportAccounts(),{status:503});
  assert.equal(client.knownSharedAccountScope([tianId]).blocked,true);
  at=12;included=true;
  await assert.rejects(client.checkReadAccounts([tianId]),{status:503});
  assert.deepEqual(attempted,[[10,true],[11,false],[11,false]]);

  at=13;reject='present';
  await assert.rejects(client.checkReadAccounts([tianId]),{status:503});
  assert.deepEqual(applied,[[10,true],[11,false]]);
  assert.equal(client.knownSharedAccountScope([tianId]).blocked,true);
  await assert.rejects(client.accountAccess(tianId),{status:503});

  at=14;reject='none';
  assert.equal(await client.checkReadAccounts([tianId]),true);
  assert.deepEqual(applied,[[10,true],[11,false],[13,true],[14,true]]);
  assert.deepEqual(client.knownSharedAccountScope([tianId]),{blocked:false,restoredAt:new Map([[tianId,13]])});
  at=15;reject='missing';included=false;
  await assert.rejects(client.checkReadAccounts([tianId]),{status:503});
  stop();
  at=16;included=true;
  assert.equal(await client.checkReadAccounts([tianId]),true);
  assert.deepEqual(applied,[[10,true],[11,false],[13,true],[14,true]]);
  assert.equal(calls.length,7);
});

test('待落盘期间较新的目录已应答时，较早在途的重列不能恢复授权',async t=>{
  let at=10,included=true,persistenceDown=false,hold=false;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const {clients}=await scopedFixture(t,async(company,resource)=>{
    assert.equal(company,'orgbravo');assert.equal(resource,'accounts');
    const advertisers=included?[{advertiserId:tianId,name:null}]:[];
    if (hold) {hold=false;entered.resolve();await release.promise;}
    return Response.json({company,advertisers});
  },()=>at);
  const client=clients.orgbravo,applied=[];
  client.observeDirectory((hasAccount,observedAt)=>{
    if (persistenceDown) throw new Error('模拟持久化失败');
    applied.push([observedAt,hasAccount(tianId)]);
  });
  await client.listReportAccounts();
  included=false;persistenceDown=true;at=11;
  await assert.rejects(client.checkReadAccounts([tianId]),{status:503});
  included=true;hold=true;at=12;
  const older=client.checkReadAccounts([tianId]);
  try {
    await Promise.race([entered.promise,older.then(()=>assert.fail('原目录应在途'))]);
    included=false;at=13;
    await assert.rejects(client.checkReadAccounts([tianId]),{status:503});
    persistenceDown=false;
  } finally {release.resolve();}
  await assert.rejects(older,{status:503});
  assert.deepEqual(applied,[[10,true]]);
  assert.equal(client.knownSharedAccountScope([tianId]).blocked,true);
  included=true;at=14;
  assert.equal(await client.checkReadAccounts([tianId]),true);
  assert.deepEqual(applied,[[10,true],[11,false],[14,true]]);
});

test('企业日报在途时目录过期，最新目录缺户则拒绝交付该结果',async t=>{
  let at=0;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const {clients,calls}=await scopedFixture(t,async(company,resource)=>{
    assert.equal(company,'orgbravo');
    if (resource==='accounts') return Response.json({advertisers:at===0?[{advertiserId:tianId,name:null}]:[]});
    assert.equal(resource,'daily');
    entered.resolve();
    await release.promise;
    return Response.json({source:'oceanengine-api',advertiserId:tianId,startDate:day,endDate:day,days:[],
      totals:{spendFen:0,impressions:0,clicks:0,conversions:0}});
  },()=>at);
  const reading=clients.orgbravo.readReportRange(tianId,day,day);
  try {
    await Promise.race([entered.promise,reading.then(()=>assert.fail('日报请求未派发'))]);
    at=30_001;
  } finally {release.resolve();}
  await assert.rejects(reading,{status:403,code:'ACCOUNT_SCOPE_UNVERIFIED'});
  assert.deepEqual(calls.map(url=>url.slice(root.length)),['/v2/orgbravo/accounts','/v2/orgbravo/daily','/v2/orgbravo/accounts']);
});

test('本公司最新核实缺户立即覆盖未过期的目录和在途日报权限',async t=>{
  for (const restore of [false,true]) await t.test(restore?'在途期间恢复仍拒绝原日报':'缺户立即拒绝在途及下次读取',async t=>{
    let included=true;
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    const row={advertiserId:tianId,name:null};
    const {clients,calls}=await scopedFixture(t,async(company,resource)=>{
      assert.equal(company,'orgbravo');
      if (resource==='accounts') return Response.json({company,advertisers:included?[row]:[]});
      assert.equal(resource,'daily');
      entered.resolve();
      await release.promise;
      return Response.json({source:'oceanengine-api',advertiserId:tianId,startDate:day,endDate:day,days:[],
        totals:{spendFen:0,impressions:0,clicks:0,conversions:0}});
    },()=>1000);
    const client=clients.orgbravo;
    assert.deepEqual(await client.listReportAccounts(),{advertisers:[row]});
    const reading=client.readReportRange(tianId,day,day);
    try {
      await Promise.race([entered.promise,reading.then(()=>assert.fail('日报请求未派发'))]);
      included=false;
      assert.equal(await client.checkReadAccounts([tianId]),false);
      if (restore) {
        included=true;
        assert.equal(await client.checkReadAccounts([tianId]),true);
      }
    } finally {release.resolve();}
    await assert.rejects(reading,{status:403,code:'ACCOUNT_SCOPE_UNVERIFIED'});
    assert.equal(await client.accountAccess(tianId),restore?'authorized':'unverified');
    assert.equal(await clients.directory.hasAccount('orgbravo',tianId),restore);
    assert.deepEqual(await client.listReportAccounts(),{advertisers:restore?[row]:[]});
    if (restore) assert.equal((await client.readReportRange(tianId,day,day)).advertiserId,tianId);
    else await assert.rejects(client.readReportRange(tianId,day,day),{status:403,code:'ACCOUNT_SCOPE_UNVERIFIED'});
    assert.deepEqual(calls.map(url=>url.slice(root.length)),['/v2/orgbravo/accounts','/v2/orgbravo/daily','/v2/orgbravo/accounts',
      ...(restore?['/v2/orgbravo/accounts','/v2/orgbravo/daily']:[])]);
  });
});
