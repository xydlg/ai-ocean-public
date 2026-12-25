import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {managedReportClient} from './helpers/managed-report-client.mjs';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {captureInventory} from '../src/dashboard/platform.mjs';
import {serve} from '../src/dashboard/server.mjs';

const require=createRequire(import.meta.url);
let playwright;
try { playwright=require(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code!=='MODULE_NOT_FOUND') throw error; }

test('生产盘点回执经排期入库，两个 HTTP 入口和两个实际页面均显示两项目加三定向任务为五', {
  skip:!playwright && '设置 PLAYWRIGHT_PATH 可验证两个本地页面',timeout:35_000,
},async t=>{
  const accountId='10000101', id=randomUUID(), company='orgbravo';
  const at=Date.parse('2026-12-04T11:50:00Z'), statDate='2026-12-04';
  let now=at;
  t.mock.method(Date,'now',()=>now);
  const directory=await mkdtemp(join(tmpdir(),'oe-inventory-flow-'));
  const previous=process.env.CODEX_HOME;
  process.env.CODEX_HOME=join(directory,'codex');
  t.after(async()=>{
    if (previous===undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME=previous;
    await rm(directory,{recursive:true,force:true});
  });
  const proof=total=>({total,pageSize:20,pagesRead:1,complete:true,issue:null});
  const tasks=[['9001','9002'],['9010']];
  const projects=tasks.map((ids,index)=>{
    const projectId=String(20+index);
    return {id:projectId,page:1,name:'离线项目 '+projectId,targetTaskEvidence:proof(ids.length),
      targetTasks:ids.map(taskId=>({id:taskId,projectId,page:1,name:'离线任务 '+taskId,
        status:taskId==='9002'?'未生效':'进行中',enabled:taskId!=='9002'}))};
  });
  const forbidden=()=>assert.fail('只读盘点流程调用了非授权能力');
  const platform={capture:forbidden,setEnabled:forbidden,verifyStopped:forbidden,
    captureInventory:request=>captureInventory(request,async scope=>{
      assert.equal(scope.accountId,accountId);
      assert.equal(scope.statDate,statDate);
      if (now>at) throw Object.assign(new Error('模拟的私有登录响应'),{code:'EGO_INVENTORY_LOGIN'});
      return {accountId,statDate,startedAt:at,readAt:at,projectEvidence:proof(2),projects};
    })};
  const totals={spendFen:0,conversions:0,impressions:0,clicks:0};
  const client={
    listReportAccounts:async()=>({advertisers:[{advertiserId:accountId}]}),
    accountAccess:async id=>id===accountId?'authorized':'revoked',
    readReportRange:async(_id,from,_to,{edition})=>({days:[{date:from,...totals}],totals,
      dataTopic:edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA'}),
    readReportDetails:async({edition,level,page})=>{
      const report=level==='ad'?'BASIC_DATA':'MATERIAL_DATA';
      const idField=level==='material'?'material_id':edition==='standard'?'cdp_project_id':'cdp_promotion_id';
      return {rows:[],total:0,page,pageSize:20,idField,sortField:idField,dataTopic:(edition==='standard'?'STD_':'')+report};
    },
    readAdSwitches:async({advertiserId,edition})=>({source:'oceanengine-api',advertiserId,edition,rows:[],
      idField:edition==='standard'?'cdp_project_id':'cdp_promotion_id'}),
  };
  const app=await serve({directory,port:0,worker:true,includeHistory:false,platform,ledger:{},ai:{
    status:async()=>({connected:false,sharing:false}),analyze:forbidden,close(){}},
    reportClients:{orgbravo:client,orgalpha:{listReportAccounts:async()=>({advertisers:[]})}}});
  let browser;
  try {
    const api=app.url+'/company/'+company+'/api/';
    const get=async path=>{
      const response=await fetch(api+path,{headers:{Connection:'close'}});
      assert.equal(response.status,200);
      return response.json();
    };
    const {csrf}=await get('settings');
    async function post(path,data) {
      const response=await fetch(api+path,{method:'POST',headers:{Connection:'close','Content-Type':'application/json','X-CSRF-Token':csrf},
        body:JSON.stringify(data)});
      assert.equal(response.status,200,await response.text());
    }
    await post('plans',{id,company,anchor:'盘点联调',douyinId:'test-room',accountIds:[accountId],
      startsAt:new Date(at-60_000).toISOString(),endsAt:new Date(at+600_000).toISOString()});
    await post('live-plans/'+id+'/units',{accountId,edition:'zhiqing',projectCount:2,premiumMaterialCount:4});
    const until=performance.now()+8000;
    let detail;
    do {
      detail=(await get('live-plans/'+id)).plan;
      if (detail.scheduledCapture.accounts[0]?.browserInventory?.readAt===at) break;
      await delay(30);
    } while (performance.now()<until);
    const [listed]=(await get('live-plans')).plans;
    for (const plan of [listed,detail]) {
      const receipt=plan.scheduledCapture.accounts[0].browserInventory;
      assert.deepEqual([receipt.source,receipt.projectComplete,receipt.targetTaskComplete,receipt.statDate,receipt.readAt],
        ['oceanengine-browser',true,true,statDate,at]);
      const {unitCount,unitBreakdown}=plan.aggregationRows.standard;
      assert.deepEqual([unitCount,unitBreakdown.projectCount,unitBreakdown.targetTaskCount,unitBreakdown.premiumMaterialCount],[5,2,3,4]);
    }
    browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});
    const context=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Asia/Shanghai',serviceWorkers:'block'});
    // Only the transient dashboard may serve this page. Both views consume its
    // real HTTP responses and assets, including the stored scheduler receipt.
    const unexpected=[];
    await context.route('**/*',route=>{
      const url=new URL(route.request().url());
      if (url.origin===app.url && route.request().method()==='GET') return route.continue();
      unexpected.push(url.origin+url.pathname);
      return route.abort();
    });
    const page=await context.newPage();
    page.setDefaultTimeout(5500);
    await page.clock.setFixedTime(new Date(at));
    await page.goto(app.url+'/company/'+company+'/?source=browser#live-plans');
    const list=page.getByRole('table',{name:'直播投流台分版指标'});
    const cell=list.getByRole('row').filter({has:page.getByRole('rowheader',{name:/^智擎版/u})}).locator('.live-inventory');
    assert.equal(await cell.evaluate(el=>el.firstChild.textContent.trim()),'5');
    await cell.getByText('盘点明细',{exact:true}).click();
    const listText=await cell.innerText();
    await list.getByRole('link',{name:'盘点联调的大屏详情'}).click();
    const wallText=await page.locator('.lw-inventory').innerText();
    assert.match(wallText,/智擎版\s*[：:]?\s*5(?:\D|$)/u);
    for (const text of [listText,wallText]) {
      assert.match(text,/项目\s*2\b/u);
      assert.match(text,/定向溢价任务\s*3\b/u);
      assert.match(text,/溢价素材\s*4（单列）/u);
    }
    now+=10_001;
    const wait=performance.now()+8000;
    let latest;
    do {
      latest=(await get('live-plans/'+id)).plan;
      if (latest.scheduledCapture.accounts[0].browserInventory?.errorCode==='loginRequired') break;
      await delay(40);
    } while (performance.now()<wait);
    const receipt=latest.scheduledCapture.accounts[0].browserInventory;
    assert.equal(receipt.errorCode,'loginRequired');
    assert.equal(receipt.readAt,at);
    assert.doesNotMatch(JSON.stringify(receipt),/私有登录响应/u);
    await page.reload();
    await page.locator('.lw-inventory').getByText(/在 Ego Lite 重新登录/u).waitFor();
    await page.goto(app.url+'/company/'+company+'/?source=browser#live-plans');
    await cell.getByText(/在 Ego Lite 重新登录/u).waitFor();
    assert.deepEqual(unexpected,[]);
  } finally {
    try {await browser?.close();} finally {await app.close();}
  }
});

test('真实投流台从保存未来双户排期到首次托管、刷新和全场关闭，SQLite 保留授权与采集', {
  skip:(!playwright || !process.env.OCEANENGINE_TEST_PROJECT_DIR) && '使用仓库离线测试器及 PLAYWRIGHT_PATH 运行真实浏览器和独立账本',
  timeout:45_000,
},async t=>{
  const [a,b]=['17001','17002'],pid='271',anchor='未来双户联调';
  const at=Date.parse('2026-12-04T02:00:00Z'),day='2026-12-04';
  t.mock.method(Date,'now',()=>at);
  const directory=await mkdtemp(join(tmpdir(),'oe-plan-flow-'));
  const calls=[],errors=[],project={id:pid,name:'待授权甲项目',enabled:true};
  const platform={
    async readAdAvailability({accountId}) {
      assert.ok([a,b].includes(accountId));calls.push(['check',accountId]);
      return {source:'oceanengine-browser',accountId,readAt:at,statDate:day,complete:true,
        ...(accountId===a?{status:'enabled',edition:'standard',id:pid}:{status:'disabled'}),
        managedReadAt:at,managedCandidates:accountId===a?[project]:[]};
    },
    async capture({accountId,browserEdition}) {
      calls.push(['capture',accountId]);assert.equal(accountId,a);
      if (browserEdition==='legacy') return {accountId,date:day,edition:'旧版',totalCount:0,units:[]};
      return {accountId,day,updated:'12-04 10:00更新',projects:[{id:pid,name:project.name,switchOn:true,
        spend:4,impr:19,clicks:2,pay:0,budget:'不限',bid:1,materialCount:0,materials:[]}]};
    },
    async setEnabled(...args) {calls.push(['execute',...args]);throw Error('此流程只授权，模型未要求启停');},
    async verifyStopped(...args) {calls.push(['close',...args]);throw Error('关闭本场 AI 不应关停广告');},
  };
  const report=managedReportClient({accountId:a,projectId:pid,clock:()=>at});
  const client={...report,listReportAccounts:async()=>({advertisers:[a,b].map(advertiserId=>({advertiserId,name:advertiserId}))}),
    accountAccess:async id=>[a,b].includes(id)?'authorized':'revoked',
    readAdSwitches:async({advertiserId,edition,ids})=>({source:'oceanengine-api',advertiserId,edition,
      idField:edition==='standard'?'cdp_project_id':'cdp_promotion_id',rows:ids.map(id=>({id,enabled:true}))})};
  const ai={status:async()=>({connected:true,sharing:true,pending:false}),models:async()=>['offline-model'],
    analyze:async()=>({summary:'继续观察',decisions:[]}),close:async()=>{}};
  const app=await serve({directory,port:0,worker:true,includeHistory:false,platform,ai,reportClients:{
    orgbravo:client,orgalpha:{listReportAccounts:async()=>({advertisers:[]})}}});
  let browser,reader;
  try {
    const base=app.url+'/company/orgbravo/',get=async path=>{
      const response=await fetch(base+'api/'+path);assert.equal(response.status,200);return response.json();
    };
    const {csrf}=await get('state');
    const saved=await fetch(base+'api/settings',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf},
      body:JSON.stringify({model:'offline-model'})});
    assert.equal(saved.status,200,await saved.text());
    browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});
    const context=await browser.newContext({timezoneId:'Asia/Shanghai',viewport:{width:1440,height:900},serviceWorkers:'block'});
    await context.route('**/*',route=>{
      if (new URL(route.request().url()).origin===app.url) return route.continue();
      errors.push(route.request().url());return route.abort();
    });
    const page=await context.newPage();page.setDefaultTimeout(8000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.clock.setFixedTime(new Date(at));
    await page.goto(base+'#new-delivery');
    const form=page.locator('#plan-form');
    await form.getByLabel('主播',{exact:true}).fill(anchor);
    await form.getByLabel('抖音号',{exact:true}).fill('room-future');
    await form.locator('[name=company]').selectOption('orgbravo');
    await form.locator('[name=planDay]').fill('2026-12-05');
    await form.locator('[name=startClock]').fill('09:00');
    await form.locator('[name=endClock]').fill('11:00');
    await form.locator('[name=accountId]').fill(a);
    await form.getByRole('button',{name:/添加投放户/u}).click();
    await form.locator('[name=accountId]').last().fill(b);
    const saveResponse=page.waitForResponse(r=>r.url()===base+'api/plans' && r.request().method()==='POST');
    await form.getByRole('button',{name:'保存场次'}).click();
    const response=await saveResponse;assert.equal(response.status(),200);
    const {plan}=await response.json();assert.equal(plan.capturePolicy,'scheduled');assert.deepEqual(plan.accountIds,[a,b]);
    const path='live-plans/'+plan.id,until=performance.now()+8000;
    while (performance.now()<until && (await get(path+'/mode')).accounts[0].managedCandidates.length===0) await delay(40);
    const initial=await get(path+'/mode');assert.equal(initial.mode,'observe');assert.equal(initial.canConfigure,true);
    assert.deepEqual(initial.accounts.map(row=>row.managedCandidates.map(item=>item.id)),[[pid],[]]);
    assert.deepEqual((await get('state')).sessions,[]);
    await page.getByRole('link',{name:'投放总览',exact:true}).click();
    await page.getByText(anchor,{exact:true}).waitFor();
    assert.equal(await page.locator('#page button').count(),0);
    await page.getByRole('link',{name:'直播投流台',exact:true}).click();
    const modes=page.getByRole('group',{name:'本场 AI 模式'}),dialog=page.getByRole('dialog');
    await modes.getByRole('button',{name:'关闭',pressed:true}).waitFor();
    await modes.getByRole('button',{name:'监控',pressed:false}).waitFor();
    await modes.getByRole('button',{name:'托管',pressed:false}).click();
    await dialog.getByLabel('本场经营目标',{exact:true}).fill('观察分户成本');
    const grant=dialog.getByRole('group',{name:'户号 '+a});
    await grant.getByRole('checkbox',{name:project.name+' · '+pid}).check();
    await grant.getByRole('checkbox',{name:'允许暂停'}).check();
    await dialog.getByRole('group',{name:'户号 '+b}).getByText(/暂无已核实的智擎项目/u).waitFor();
    await dialog.getByRole('checkbox',{name:/^同意后台/u}).check();
    await dialog.getByRole('button',{name:'确认托管'}).click();
    await modes.getByRole('button',{name:'托管',pressed:true}).waitFor();
    await page.reload();await modes.getByRole('button',{name:'托管',pressed:true}).waitFor();
    const active=await get(path+'/mode');
    assert.equal(active.mode,'auto');
    assert.deepEqual(active.accounts.map(x=>[x.accountId,x.automaticProjectIds,x.allowEnable,x.allowPause]),
      [[a,[pid],false,true],[b,[],false,false]]);
    const [closed]=await Promise.all([
      page.waitForResponse(r=>r.url()===base+'api/'+path+'/mode' && r.request().method()==='POST'),
      modes.getByRole('button',{name:'关闭',pressed:false}).click(),
    ]);
    const closedMode=await closed.json();
    assert.equal(closed.status(),200,JSON.stringify(closedMode));
    await modes.getByRole('button',{name:'关闭',pressed:true}).waitFor();
    assert.equal((await get(path+'/mode')).mode,'observe');
    reader=new DatabaseSync(join(directory,'companies','orgbravo','dashboard.sqlite3'),{readOnly:true});
    const members=reader.prepare("SELECT mode,status,json_extract(config,'$.aiOff') AS off FROM shows WHERE json_extract(config,'$.planId')=?").all(plan.id);
    assert.equal(members.length,2);
    assert.ok(members.every(row=>row.mode==='observe' && row.off===1 && ['ending','stopped'].includes(row.status)));
    assert.equal(reader.prepare('SELECT count(*) AS n FROM plan_capture_jobs WHERE plan_id=? AND next_at IS NOT NULL').get(plan.id).n,2);
    assert.equal(reader.prepare('SELECT count(*) AS n FROM operations').get().n,0);
    assert.equal(calls.filter(([type])=>type==='execute' || type==='close').length,0);
    assert.ok([a,b].every(id=>calls.some(([type,account])=>type==='check' && account===id)));
    assert.deepEqual(errors,[]);
  } finally {
    reader?.close();
    try {await browser?.close();} finally {await app.close();await rm(directory,{force:true,recursive:true});}
  }
});
