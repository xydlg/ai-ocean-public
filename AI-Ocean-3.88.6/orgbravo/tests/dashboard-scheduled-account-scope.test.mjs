import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {discoverAdvertisers} from '../src/observation/api-accounts.mjs';
import {advertiserInfoPath,classifyAdvertisers} from '../src/observation/company-classification.mjs';
import {createCompanyReportClients} from '../src/dashboard/classified-report-clients.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {getPlan,savePlan} from '../src/dashboard/plans.mjs';
import {createCompanyReportClient,readReportDetails,readReportRange} from '../src/dashboard/report-client.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {liveTodayReport} from '../src/dashboard/web/live-wall.mjs';

const minute=60_000,target='101',peer='202';
const dd='示例甲企业有限公司',td='示例乙企业有限公司';
const base='https://center.example.invalid/bridge/public/api/oceanengine/v2';
const source='oceanengine-api',blank={spendFen:null,impressions:null,clicks:null,conversions:null};

function fixture(t,{legacy}={}) {
  const directory=mkdtempSync(join(tmpdir(),'scheduled-account-scope-')),configPath=join(directory,'report.env');
  writeFileSync(configPath,'ORGALPHA_REPORT_BASE_URL='+base+'\nORGALPHA_REPORT_TOKEN='+'offline-scope-only-'.repeat(3)+'\n',{mode:0o600});
  const f={now:Date.parse('2026-12-04T02:00:00Z'),ids:[target,peer],owners:{[target]:[td],[peer]:[dd]},
    amount:803,reportCalls:[],catalogCalls:0};
  t.mock.method(Date,'now',()=>f.now);
  t.mock.method(globalThis,'fetch',()=>assert.fail('测试只使用注入的报表传输'));
  const platform={get:async(path,params)=>{
    if (path==='oauth2/advertiser/get/') return {list:f.ids.map(account_id=>({account_id,account_type:'ADVERTISER',
      account_name:'同名广告户',is_valid:true}))};
    assert.equal(path,advertiserInfoPath);
    return params.advertiser_ids.flatMap(id=>(f.owners[id] ?? []).map(company=>({id,company})));
  }};
  async function classified() {
    f.catalogCalls++;
    return (await classifyAdvertisers(platform,await discoverAdvertisers(platform))).advertisers;
  }
  async function fetchImpl(url,{method}) {
    assert.equal(method,'GET');
    assert.ok(url.href.startsWith(base+'/'));
    const [tenant,resource]=url.pathname.split('/').slice(-2),params=Object.fromEntries(url.searchParams);
    if (resource==='accounts') {
      const advertisers=(await classified()).filter(row=>row.company===tenant);
      return Response.json({advertisers:params.includeCompany==='1'?advertisers:
        advertisers.map(({advertiserId,name})=>({advertiserId,name}))});
    }
    assert.equal(tenant,'orgbravo');
    assert.ok(['daily','details'].includes(resource));
    f.reportCalls.push({resource,...params});
    const {advertiserId,edition,startDate,endDate,level}=params,smart=edition==='standard';
    const dataTopic=smart?'STD_BASIC_DATA':'BASIC_DATA';
    const totals={spendFen:f.amount,impressions:15,clicks:3,conversions:0};
    if (resource==='daily') return Response.json({source,advertiserId,edition,startDate,endDate,dataTopic,
      days:[{date:startDate,...totals}],totals});
    const idField=level==='material'?'material_id':smart?'cdp_project_id':'cdp_promotion_id';
    return Response.json({source,advertiserId,startDate,endDate,level,page:Number(params.page),pageSize:20,total:0,rows:[],
      dataTopic:level==='ad'?dataTopic:smart?'STD_MATERIAL_DATA':'MATERIAL_DATA',idField,idLabel:'对象 ID',sortField:idField});
  }
  const options=request=>({...request,configPath,fetchImpl});
  const clients=createCompanyReportClients(legacy==='http'?{
    createCompanyReportClient:company=>createCompanyReportClient(company,options()),
  } : {
    async listClassifiedReportAccounts() {
      // An injected old directory can explicitly report authorized records whose company is unresolved.
      const rows=await classified(),advertisers=rows.filter(row=>row.company);
      return legacy==='classified'?{advertisers}:{advertisers,
        unclassifiedAdvertiserIds:rows.filter(row=>!row.company).map(row=>row.advertiserId)};
    },
    readReportRange:(id,from,to,request)=>readReportRange(id,from,to,options(request)),
    readReportDetails:(query,request)=>readReportDetails(query,options(request)),
  },()=>f.now);
  const company='orgbravo',client=clients[company];
  f.directory=clients.directory;
  f.clients=clients;
  // The dashboard checks the company's visible list before dispatch. An absent
  // row in that projection alone cannot distinguish ambiguity from revocation.
  async function checkAccounts(ids) {
    const allowed=new Set((await f.directory.accounts(company)).advertisers.map(row=>row.advertiserId));
    if (ids.some(id=>!allowed.has(id))) throw Object.assign(new Error('当前公司目录未列出该户'),{status:403});
  }
  const scoped=legacy==='company'?{
    listReportAccounts:async()=>({advertisers:(await client.listReportAccounts()).advertisers}),
    readReportRange:client.readReportRange,readReportDetails:client.readReportDetails,
  }:client;
  function open() {
    f.store=openDashboard(directory,{company});
    f.capture=planCapture(f.store.db,scoped,checkAccounts,()=>f.now);
  }
  open();
  f.reopen=async()=>{await f.capture.close();f.store.close();open();};
  f.add=(end=f.now+60*minute)=>savePlan(f.store.db,{id:randomUUID(),anchor:'测试主播',douyinId:'host',accountIds:[target],
    startsAt:new Date(f.now-minute).toISOString(),endsAt:new Date(end).toISOString()});
  f.view=plan=>f.capture.enrich([getPlan(f.store.db,plan.id)],f.now)[0];
  f.advance=async minutes=>{f.now+=minutes*minute;await f.capture.tick();};
  t.after(async()=>{await f.capture.close();f.directory.close();f.store.close();rmSync(directory,{recursive:true,force:true});});
  return f;
}

test('完整授权中的户主体缺失或冲突时只隐藏，两家公司均不读它，主体核实后原排期恢复',async t=>{
  const f=fixture(t),plan=f.add();
  await f.capture.tick();
  assert.equal(liveTodayReport(f.view(plan)).total.spendFen,1606);
  const before=f.reportCalls.length;
  assert.equal(before,6);
  for (const records of [[],[td,dd]]) {
    f.owners[target]=records;
    await f.advance(8);
    const view=f.view(plan),[job]=view.scheduledCapture.accounts;
    for (const company of ['orgbravo','orgalpha']) {
      assert.ok(!(await f.directory.accounts(company)).advertisers.some(row=>row.advertiserId===target));
      await assert.rejects(f.clients[company].readReportRange(target,'2026-12-04','2026-12-04',{edition:'marketing'}));
    }
    assert.equal(job.authorizationStatus,'unverified');assert.ok(job.nextAt>f.now);
    assert.deepEqual(liveTodayReport(view).total,blank);assert.equal(f.reportCalls.length,before);
    await f.reopen();assert.deepEqual(liveTodayReport(f.view(plan)).total,blank);
  }
  f.owners[target]=[td];f.amount=941;
  await f.advance(8);
  const view=f.view(plan),[job]=view.scheduledCapture.accounts;
  assert.equal(job.status,'ok');assert.equal(liveTodayReport(view).total.spendFen,1882);
  assert.equal(job.latestDaily.marketing.readAt,f.now);
  assert.equal(job.editionMetrics.marketing.spendRateFenPerMinute,null);
  assert.equal(f.reportCalls.length,before+6);
  assert.ok(f.reportCalls.every(row=>row.advertiserId===target));
  assert.ok(f.catalogCalls>=4);
});

for (const change of ['明确变更开户主体','从完整授权清单移除']) test(change+'后终止原公司采样并保留已结束排期原始记录',async t=>{
  const f=fixture(t),ended=f.add(f.now+2*minute),active=f.add();
  await f.capture.tick();await f.advance(1);
  const archived=()=>f.store.db.prepare('SELECT summary,evidence,status FROM plan_capture_jobs WHERE plan_id=?').get(ended.id);
  const before=archived(),calls=f.reportCalls.length;
  assert.equal(before.status,'ok');assert.ok(before.summary && before.evidence);
  if (change==='明确变更开户主体') f.owners[target]=[dd];
  else f.ids=[peer];
  await f.advance(8);await f.reopen();
  for (const plan of [active,ended]) {
    const view=f.view(plan),[job]=view.scheduledCapture.accounts;
    assert.equal(job.authorizationStatus,'revoked');assert.equal(job.nextAt,null);
    assert.deepEqual(liveTodayReport(view).total,blank);
  }
  assert.equal(f.reportCalls.length,calls);
  const newOwner=await f.directory.accounts('orgalpha');
  assert.equal(newOwner.advertisers.some(row=>row.advertiserId===target),change==='明确变更开户主体');
  assert.deepEqual(archived(),before);
  await f.advance(8);assert.equal(f.reportCalls.length,calls);
});

for (const [legacy,label] of [['company','公司客户端只返回可见户'],['classified','旧归类适配器缺少未分类户清单'],
  ['http','企业 v2 目录只返回公司可见列表']]) test(label+'时缺户保持待核实并能恢复',async t=>{
  const f=fixture(t,{legacy}),plan=f.add();
  await f.capture.tick();
  const calls=f.reportCalls.length;
  assert.equal(calls,6);
  f.ids=[peer];await f.advance(8);
  const view=f.view(plan),[job]=view.scheduledCapture.accounts;
  assert.equal(job.authorizationStatus,'unverified');assert.ok(job.nextAt>f.now);
  assert.deepEqual(liveTodayReport(view).total,blank);assert.equal(f.reportCalls.length,calls);
  f.ids=[target,peer];f.amount=1000;await f.advance(8);
  assert.equal(liveTodayReport(f.view(plan)).total.spendFen,2000);
});
