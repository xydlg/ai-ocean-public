import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {listReportAccounts,listReportAccountsWithAuthorizations,readReportDetails,readReportRange,readAdSwitches,
  validateReportRange} from '../src/dashboard/report-client.mjs';

const base='https://center.example.invalid/bridge/public/api/oceanengine/v2';
const company='orgalpha',companyBase=base+'/'+company;
const token='offline-test-report-token-'.repeat(2);
const account='90071992547409931234';
const start='2024-01-01', end='2024-12-31';
const day={spendFen:29,impressions:16,clicks:3,conversions:1};
const zero={spendFen:0,impressions:0,clicks:0,conversions:0};
const report={source:'oceanengine-api',advertiserId:account,startDate:start,endDate:end,
  days:[{date:end,...day},{date:start,...zero}],totals:day};

test('无企业参数的 SDK 只在查到唯一开户企业后读取该企业的日报、明细和开关',async t=>{
  const configPath=await config(t),calls=[];
  const date='2024-01-05',detail={advertiserId:account,startDate:date,endDate:date,level:'ad',page:1,edition:'standard'};
  const objectId='90071992547409931235',switchQuery={advertiserId:account,edition:'standard',ids:[objectId]};
  const scopes={orgalpha:[],orgbravo:[{advertiserId:account,name:'完整账户',company:'orgbravo'}]};
  const payloads={daily:report,details:{...detail,source:'oceanengine-api',dataTopic:'STD_BASIC_DATA',
    idField:'cdp_project_id',idLabel:'项目',sortField:'cdp_project_id',pageSize:20,total:0,rows:[]},
  'ad-switches':{source:'oceanengine-api',advertiserId:account,edition:'standard',idField:'cdp_project_id',rows:[{id:objectId,enabled:true}]}};
  const options={configPath,fetchImpl:url=>{
    assert.ok(url.href.startsWith(base+'/'));
    const [tenant,resource]=url.pathname.split('/').slice(-2);
    calls.push(`${tenant}/${resource}`);
    if (resource==='accounts') {
      assert.equal(url.search,'?includeCompany=1');
      return Response.json({advertisers:scopes[tenant]});
    }
    assert.equal(tenant,'orgbravo');
    assert.equal(url.searchParams.get('advertiserId'),account);
    return Response.json(payloads[resource]);
  }};
  assert.deepEqual(await listReportAccounts(options),{advertisers:[{advertiserId:account,name:'完整账户'}]});
  assert.deepEqual(calls.splice(0).sort(),['orgalpha/accounts','orgbravo/accounts']);
  const reads={daily:()=>readReportRange(account,start,end,options),details:()=>readReportDetails(detail,options),
    'ad-switches':()=>readAdSwitches(switchQuery,options)};
  for (const [resource,read] of Object.entries(reads)) {
    assert.equal((await read()).advertiserId,account);
    assert.deepEqual(calls.splice(0).sort(),['orgalpha/accounts','orgbravo/accounts',`orgbravo/${resource}`].sort());
  }
  for (const company of ['orgalpha','orgbravo',null]) {
    scopes.orgalpha=[{advertiserId:account,name:null,company}];
    for (const read of Object.values(reads)) {
      await assert.rejects(read,{status:403});
      assert.deepEqual(calls.splice(0).sort(),['orgalpha/accounts','orgbravo/accounts']);
    }
  }
  scopes.orgalpha=[];
  scopes.orgbravo.push(scopes.orgbravo[0]);
  await assert.rejects(reads.daily,{status:403});
  assert.deepEqual(calls.splice(0).sort(),['orgalpha/accounts','orgbravo/accounts']);
});

test('两家目录重复户号、授权来源缺失或数量不符时，SDK 拒绝合并',async t=>{
  const configPath=await config(t);
  const source={accountId:account,accountType:'ADVERTISER'};
  const verified={advertisers:[{advertiserId:account,name:null,company,authorizations:[source]}],
    authorizations:[{...source,isValid:true,status:'direct',advertiserCount:1}]};
  for (const [orgalpha,orgbravo] of [[verified,{...verified,advertisers:[{...verified.advertisers[0],company:'orgbravo'}]}],
    [{...verified,authorizations:[]},null],
    [{...verified,authorizations:[{...verified.authorizations[0],advertiserCount:2}]},null]]) {
    const fetchImpl=url=>Response.json(url.pathname.endsWith('/orgalpha/accounts')?orgalpha:
      orgbravo??{advertisers:[],authorizations:[]});
    await assert.rejects(listReportAccountsWithAuthorizations({configPath,fetchImpl}),{status:503});
  }
});

test('无公司读取在归属核实后由该公司复核权限，撤权或取消时不会向其他公司重试',async t=>{
  const configPath=await config(t);
  const controller=new AbortController(),calls=[];
  const fetchImpl=(url,{signal})=>{
    const [tenant,resource]=url.pathname.split('/').slice(-2);
    calls.push(`${tenant}/${resource}`);
    if (resource==='accounts') return Response.json({advertisers:tenant==='orgalpha'?
      [{advertiserId:account,name:null,company:'orgalpha'}]:[]});
    if (tenant!=='orgalpha') assert.fail('不能向另一家重试');
    if (signal.aborted) signal.throwIfAborted();
    return new Response('private revoked error',{status:403});
  };
  await assert.rejects(readReportRange(account,start,end,{configPath,fetchImpl}),error=>error.fatalAuth===true &&
    !error.message.includes('private revoked error'));
  assert.deepEqual(calls.splice(0).sort(),['orgalpha/accounts','orgalpha/daily','orgbravo/accounts']);
  await assert.rejects(readReportRange(account,start,end,{configPath,signal:controller.signal,fetchImpl:(url,req)=>{
    controller.abort(new Error(token));
    return fetchImpl(url,req);
  }}),error=>error.name==='AbortError' && !error.message.includes(token));
  assert.ok(calls.length && calls.every(path=>path.endsWith('/accounts')));
});

async function config(t) {
  const dir=await mkdtemp(join(tmpdir(),'report-client-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const configPath=join(dir,'report.env');
  await writeFile(configPath,'ORGALPHA_REPORT_BASE_URL='+base+'\nORGALPHA_REPORT_TOKEN='+token+'\n',{mode:0o600});
  return configPath;
}

test('读取授权账户时仅对固定 HTTPS 服务发起 GET，并且仅交付账户 ID 和名称',async t=>{
  const configPath=await config(t);
  const advertisers=[{advertiserId:account,name:'已授权投放户'},{advertiserId:'19',name:null}];
  const fetchImpl=async(url,req)=>{
    assert.equal(url.href,companyBase+'/accounts');
    assert.equal(req.method,'GET');
    assert.equal(req.redirect,'error');
    assert.equal(req.headers.Authorization,'Bearer '+token);
    return Response.json({advertisers:advertisers.map(row=>({...row,authorizations:[{internal:true}]})),
      authorizations:[{internal:true}]});
  };
  assert.deepEqual(await listReportAccounts({configPath,company,fetchImpl}),{advertisers});
  assert.deepEqual(await listReportAccounts({configPath,company,fetchImpl:()=>Response.json({advertisers:[]})}),{advertisers:[]});
  for (const rows of [null,[{advertiserId:Number(account),name:null}],[...advertisers,...advertisers],
    [{advertiserId:'1',name:{}}],[null]]) {
    await assert.rejects(listReportAccounts({configPath,company,fetchImpl:()=>Response.json({advertisers:rows})}),{status:502});
  }
});

test('366 天查询核对户号、实际返回日及合计，只展示平台返回的日期和指标',async t=>{
  const configPath=await config(t);
  assert.equal(validateReportRange(account,start,end),366);
  assert.throws(()=>validateReportRange('1'.repeat(21),start,end),{status:400});
  const fetchImpl=async(url,req)=>{
    assert.equal(url.origin+url.pathname,companyBase+'/daily');
    assert.equal(req.method,'GET');
    assert.deepEqual(Object.fromEntries(url.searchParams),{advertiserId:account,startDate:start,endDate:end});
    return Response.json({...report,other:true,days:report.days.map(row=>({...row,other:true}))});
  };
  assert.deepEqual(await readReportRange(account,start,end,{configPath,company,fetchImpl}),{...report,days:[...report.days].reverse()});
  for (const data of [{...report,days:[...report.days,report.days[0]]},{...report,totals:zero},
    {...report,days:[{date:'2024-02-30',...day}]},{...report,days:[{date:'2025-01-01',...day}]},
    {...report,days:[{date:start,...day,clicks:Number.MAX_SAFE_INTEGER},{date:end,...day}]}]) {
    await assert.rejects(readReportRange(account,start,end,{configPath,company,fetchImpl:()=>Response.json(data)}),{status:502});
  }
  let calls=0;
  for (const [a,b] of [[start,'2025-01-01'],[end,start],[start,'2024-02-30']]) {
    await assert.rejects(readReportRange(account,a,b,{configPath,company,fetchImpl:()=>{calls++;}}),{status:400});
  }
  assert.equal(calls,0);
});

test('显式日报必须回传相同版本及主题，旧服务无版本的结果不能进入新版账户指标',async t=>{
  const configPath=await config(t);
  for (const [edition,dataTopic] of [['standard','STD_BASIC_DATA'],['marketing','BASIC_DATA']]) {
    const read=data=>readReportRange(account,start,end,{configPath,company,edition,fetchImpl:url=>{
      assert.equal(url.searchParams.get('edition'),edition);
      return Response.json({...report,...data});
    }});
    const result=await read({edition,dataTopic});
    assert.deepEqual([result.edition,result.dataTopic,result.totals],[edition,dataTopic,day]);
    for (const bad of [{},{edition},{dataTopic},{edition:'both',dataTopic},{edition,dataTopic:'MATERIAL_DATA'}]) {
      await assert.rejects(read(bad),{status:502});
    }
  }
  await assert.rejects(readReportRange(account,start,end,{edition:'both',fetchImpl:()=>assert.fail()}),{status:400});
});

test('报表限流保留重试秒数，失败信息不暴露服务响应或网络异常',async t=>{
  const configPath=await config(t);
  for (const [http,status] of [[401,503],[429,429],[502,502],[503,503]]) {
    const fetchImpl=()=>new Response(token,{status:http,headers:{'Retry-After':'33'}});
    await assert.rejects(listReportAccounts({configPath,company,fetchImpl}),e=>
      e.status===status && !e.message.includes(token) && (http!==401 || e.fatalAuth===true) && (http!==429 || e.retryAfter===33));
  }
  await assert.rejects(listReportAccounts({configPath,company,fetchImpl:()=>{throw new Error(token);}}),
    e=>e.status===502 && !e.cause && !e.message.includes(token));
});

test('明细单页核对来源、对象层级、账户、日期、页码和指标，仅转交报表字段',async t=>{
  const configPath=await config(t);
  const range={advertiserId:account,startDate:'2024-01-01',endDate:'2024-01-07',level:'material',page:2};
  const row={id:'90071992547409931678',name:null,...day};
  const page={...range,source:'oceanengine-api',dataTopic:'MATERIAL_DATA',idField:'material_id',idLabel:'素材ID',sortField:'stat_cost',
    pageSize:20,total:21,rows:[row]};
  const read=fetchImpl=>readReportDetails(range,{configPath,company,fetchImpl});
  assert.deepEqual(await read((url,req)=>{
    assert.equal(url.origin+url.pathname,companyBase+'/details');
    assert.deepEqual(Object.fromEntries(url.searchParams),{...range,page:'2'});
    assert.equal(req.method,'GET');
    assert.equal(req.redirect,'error');
    return Response.json({...page,raw:'private',rows:[{...row,private:true}]});
  }),page);
  for (const bad of [{source:'demo'},{advertiserId:'99'},{endDate:'2024-01-05'},{level:'ad'},
    {page:1},{pageSize:10},{total:24},{idField:null},{idLabel:null},{sortField:'other'},{dataTopic:'BASIC_DATA'},
    {dataTopic:null},{rows:[{...row,id:123}]},{total:20,rows:[]},
    {rows:[{...row,clicks:null}]},{rows:[row,row],total:22}]) {
    await assert.rejects(read(()=>Response.json({...page,...bad})),{status:502});
  }
  await assert.rejects(read(()=>new Response(token,{status:404})),e=>e.status===503 && /404/u.test(e.message) && !e.message.includes(token));
  await assert.rejects(read(()=>new Response(token,{status:422})),e=>e.status===422 && /维度/u.test(e.message) && !e.message.includes(token));
  const oversized='x'.repeat(128*1024+1);
  await assert.rejects(read(()=>new Response(oversized)),{status:502});
});

test('单元素材的整页与每行都须证实同一单元，旧服务忽略过滤或错误空页时拒绝交付',async t=>{
  const configPath=await config(t);
  const query={advertiserId:account,startDate:start,endDate:start,level:'material',edition:'marketing',page:1,promotionId:'90071992547409933'};
  const row={id:'987',name:null,...day,promotionId:query.promotionId};
  const response={...query,source:'oceanengine-api',dataTopic:'MATERIAL_DATA',idField:'material_id',idLabel:'素材ID',
    parentField:'cdp_promotion_id',sortField:'stat_cost',pageSize:20,total:1,rows:[row]};
  const read=patch=>readReportDetails(query,{configPath,company,fetchImpl:url=>{
    assert.equal(url.searchParams.get('promotionId'),query.promotionId);
    return Response.json({...response,...patch});
  }});
  assert.deepEqual((await read({})).rows,[row]);
  assert.deepEqual((await read({total:0,rows:[]})).rows,[]);
  for (const patch of [{promotionId:undefined,total:0,rows:[]},{parentField:undefined},{dataTopic:'STD_MATERIAL_DATA'},
    {idField:'creative_id'},{promotionId:'800'},{rows:[{...row,promotionId:undefined}]},{rows:[{...row,promotionId:'800'}]}]) {
    await assert.rejects(read(patch),{status:502});
  }
});

test('同一广告户并行读取两种版本时各自校验返回主题，五参数请求兼容任一版本',async t=>{
  const configPath=await config(t);
  const query={advertiserId:account,startDate:'2024-01-05',endDate:'2024-01-05',level:'ad',page:1};
  const page={...query,source:'oceanengine-api',pageSize:20,total:0,rows:[]};
  const standard={...page,dataTopic:'STD_BASIC_DATA',idField:'project_id',idLabel:'项目ID',sortField:'stat_cost'};
  const marketing={...page,dataTopic:'BASIC_DATA',idField:'promotion_id',idLabel:'单元ID',sortField:'promotion_id'};
  const waiting=Promise.withResolvers(), release=Promise.withResolvers();
  const fetchImpl=async url=>{
    const edition=url.searchParams.get('edition');
    if (edition==='standard') {
      waiting.resolve();
      await release.promise;
      return Response.json(standard);
    }
    assert.equal(edition,'marketing');
    return Response.json(marketing);
  };
  const first=readReportDetails({...query,edition:'standard'},{configPath,company,fetchImpl});
  try {
    await Promise.race([waiting.promise,first.then(()=>assert.fail('标准版请求未到达上游'))]);
    assert.deepEqual(await readReportDetails({...query,edition:'marketing'},{configPath,company,fetchImpl}),marketing);
  } finally { release.resolve(); }
  assert.deepEqual(await first,standard);
  for (const [edition,wrong] of [['marketing',standard],['standard',marketing]]) {
    await assert.rejects(readReportDetails({...query,edition},{configPath,company,fetchImpl:()=>Response.json(wrong)}),{status:502});
    assert.deepEqual(await readReportDetails(query,{configPath,company,fetchImpl:url=>{
      assert.equal(url.searchParams.has('edition'),false);
      return Response.json(wrong);
    }}),wrong);
  }
});
