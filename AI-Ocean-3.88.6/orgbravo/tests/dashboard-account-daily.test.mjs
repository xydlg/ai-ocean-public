import assert from 'node:assert/strict';
import test from 'node:test';
import {chmod, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fetchDaily} from '../src/dashboard/account-daily.mjs';

const base = 'https://center.example.invalid/bridge/public/api/oceanengine/v2';
const token = 'offline-test-token-'.repeat(3);
const account = '90071992547409931234', date = '2026-12-02';
const values = {spendFen:29,impressions:127,clicks:6,conversions:2};
const zero = {spendFen:0,impressions:0,clicks:0,conversions:0};
const data = {source:'oceanengine-api',advertiserId:account,startDate:date,endDate:date,
  days:[{date,...values}],totals:values};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'daily-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const configPath = join(dir,'report.env');
  const config = 'ORGALPHA_REPORT_BASE_URL='+base+'/\r\nORGALPHA_REPORT_TOKEN='+token+'\r\n';
  await writeFile(configPath,config,{mode:0o600});
  const read = (fetchImpl, signal) => fetchDaily(account,date,{configPath,company:'orgalpha',fetchImpl,signal});
  return {configPath,config,read};
}

test('账户日报只读取指定账户与日期，分和转化数保留原口径，空报表与零值分开', async t => {
  const {read} = await fixture(t);
  assert.deepEqual(await read(async(url,req)=>{
    assert.equal(url.origin+url.pathname,base+'/orgalpha/daily');
    assert.deepEqual([...url.searchParams],[['advertiserId',account],['startDate',date],['endDate',date]]);
    assert.equal(req.headers.Authorization,'Bearer '+token);
    assert.equal(req.redirect,'error');
    assert(req.signal instanceof AbortSignal);
    return Response.json(data);
  }),values);
  assert.equal(await read(()=>Response.json({...data,days:[],totals:zero})),null);
  assert.deepEqual(await read(()=>Response.json({...data,days:[{date,...zero}],totals:zero})),zero);
});

test('不向非指定服务、错误户号或无效日期发起请求，私有配置不可重复或指向链接', async t => {
  const {configPath,config,read} = await fixture(t);
  let calls = 0;
  const fetchImpl = () => { calls++; return Response.json(data); };
  for (const [id,day] of [[Number(account),date],['01',date],['1'.repeat(21),date],[account,'2026-02-29']]) {
    await assert.rejects(fetchDaily(id,day,{configPath,company:'orgalpha',fetchImpl}),/户号/u);
  }
  for (const bad of [config.replace(base,'https://example.org'),config.replace(base,base+'/other'),
    config+config,config.replace(token,'short')]) {
    await writeFile(configPath,bad);
    await assert.rejects(read(fetchImpl),/配置/u);
  }
  await writeFile(configPath,config);
  await symlink(configPath,configPath+'.link');
  await assert.rejects(fetchDaily(account,date,{configPath:configPath+'.link',company:'orgalpha',fetchImpl}),/配置/u);
  await chmod(configPath,0o644);
  await assert.rejects(read(fetchImpl),/配置/u);
  assert.equal(calls,0);
});

test('拒绝串户、错日、缺指标、重复行及汇总冲突', async t => {
  const {read} = await fixture(t);
  for (const patch of [{advertiserId:'9'},{source:'demo'},{startDate:'2026-12-01'},{endDate:'2026-12-03'},
    {days:[{date:'2026-12-01',...values}]},{days:[]},{days:[...data.days,...data.days]}, {totals:zero},
    ...[undefined,'2',null,-1,2.5,2**53].map(conversions=>({
      days:[{date,...values,conversions}],totals:{...values,conversions},
    }))]) {
    await assert.rejects(read(()=>Response.json({...data,...patch})),/核对/u);
  }
});

test('限制响应体积并对 HTTP 错误、异常内容与取消原因脱敏', async t => {
  const {read} = await fixture(t);
  for (const fetchImpl of [
    ()=>{throw new Error(token)},
    ()=>new Response(token,{status:429}),
    ()=>new Response(token),
    ()=>Response.json({...data,extra:'x'.repeat(20000)}),
    ()=>Response.json(data,{headers:{'Content-Length':'1000000'}}),
  ]) {
    await assert.rejects(read(fetchImpl),error=>!error.message.includes(token) && !error.cause);
  }
  const controller = new AbortController();
  await assert.rejects(read((url,req)=>{
    controller.abort(new Error(token));
    req.signal.throwIfAborted();
  },controller.signal),{name:'AbortError',message:'账户日报请求已取消'});
});
