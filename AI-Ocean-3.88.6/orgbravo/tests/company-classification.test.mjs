import assert from 'node:assert/strict';
import test from 'node:test';
import {advertiserInfoPath,classifyAdvertisers} from '../src/observation/company-classification.mjs';
import {createOceanEngineClient} from '../src/observation/oceanengine-api.mjs';

const directory=ids=>({advertisers:ids.map(advertiserId=>({advertiserId,name:'企业乙企业甲渠道名称'})),authorizations:[]});
const batch=records=>({get:async(path,params)=>{
  assert.equal(path,advertiserInfoPath);
  assert.deepEqual(params.fields,['id','company']);
  return records;
}});

test('仅使用完整法定主体，按户号匹配乱序回包；主体矛盾的账户保持无归属',async()=>{
  const dd='示例甲企业有限公司',td='示例乙企业有限公司';
  const result=await classifyAdvertisers(batch([
    {id:'102',company:td},{id:'103',company:dd},{id:'104',company:dd+'分公司'},
    {id:'100',company:dd},{id:'105',company:' '+td},{id:'103',company:td},
    {id:'103',company:dd},{id:'101',company:td},
  ]),directory(['100','101','102','103','104','105']));
  assert.deepEqual(result.advertisers.map(x=>x.company),['orgalpha','orgbravo','orgbravo',null,null,null]);
});

test('未返回、未确认或模糊的主体均无归属，营销名称或上游额外字段不能代替开户主体',async()=>{
  const ids=['100','101','102','103','104'];
  const report=await classifyAdvertisers(batch([
    {id:'100',name:'企业甲',company:'其他公司'}, {id:'101',company:''},
    {id:'102',company:'企业甲'}, {id:'103',company:42},
  ]),directory(ids));
  assert.deepEqual(report.advertisers.map(a=>a.company),ids.map(()=>null));
  assert.equal(report.advertisers[1].name,'企业乙企业甲渠道名称');
});

test('跨户、范围外、无法精确核对的 ID 或损坏回包拒绝返回结果',async()=>{
  for (const records of [null,{},[{}],[{id:'999'}],[{id:100}]]) {
    await assert.rejects(classifyAdvertisers(batch(records),directory(['100'])),/开户主体/);
  }
});

test('开户主体请求分批、串行，保留授权清单顺序与字符串 ID',async()=>{
  const ids=Array.from({length:237},(_,i)=>String(99001234567890123000n+BigInt(i)));
  const calls=[];
  const result=await classifyAdvertisers({get:async(path,params)=>{
    assert.equal(path,advertiserInfoPath);
    assert.deepEqual(params.fields,['id','company']);
    assert.ok(params.advertiser_ids.length>0 && params.advertiser_ids.length<=100);
    calls.push(params.advertiser_ids);
    return [...params.advertiser_ids].reverse().map(id=>({id,company:'尚未分类'}));
  }},directory(ids));
  assert.deepEqual(calls.flat(),ids);
  assert.deepEqual(result.advertisers.map(a=>a.advertiserId),ids);
  assert.deepEqual(calls.map(ids=>ids.length),[100,100,37]);
  assert.deepEqual(await classifyAdvertisers({get(){throw Error('空目录无需查主体');}},directory([])),directory([]));
});

test('只读开户资料按完整 ID 调用固定 GET，凭据仅在鉴权头中',async()=>{
  const id='99001234567890123456';
  const client=createOceanEngineClient({accessToken:'offline',fetchImpl:async(url,opts)=>{
    assert.equal(url.origin+url.pathname,'https://api.oceanengine.com/open_api/2/advertiser/info/');
    assert.deepEqual(JSON.parse(url.searchParams.get('advertiser_ids')),[id]);
    assert.deepEqual(JSON.parse(url.searchParams.get('fields')),['id','company']);
    assert.equal(opts.method,'GET'); assert.equal(opts.headers['Access-Token'],'offline');
    assert.equal(url.searchParams.has('access_token'),false);
    return new Response('{"code":0,"data":[{"id":'+id+',"company":"未匹配"}]}');
  }});
  const report=await classifyAdvertisers(client,directory([id]));
  assert.equal(report.advertisers[0].company,null);
  assert.equal(report.advertisers[0].advertiserId,id);
});
