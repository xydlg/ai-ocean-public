import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {serve} from '../src/dashboard/server.mjs';
import {managedReportClient} from './helpers/managed-report-client.mjs';
import {fixture as managedModeFixture} from './helpers/managed-ui-fixture.mjs';

const require=createRequire(import.meta.url);
let playwrightPath;
try {playwrightPath=require.resolve(process.env.PLAYWRIGHT_PATH || 'playwright');}
catch (error) {if (process.env.PLAYWRIGHT_PATH || error.code!=='MODULE_NOT_FOUND') throw error;}

// Keep real Chromium actionability and load checks even when the offline
// browser briefly competes for CPU time on the test host.
const browserTestOptions={skip:!playwrightPath && '设置 PLAYWRIGHT_PATH 可运行浏览器验收',timeout:60_000};
async function newBrowserPage(browser,options) {
  const page=await browser.newPage(options);
  page.setDefaultTimeout(12_000);
  page.setDefaultNavigationTimeout(20_000);
  return page;
}

test('放量经营指标只可新设平台归因付费成本，普通保存保留旧首单成本目标',browserTestOptions,async t=>{
  const f=await managedModeFixture(t);
  f.page.setDefaultTimeout(8000);
  const prior={allowFrom:'scheduledStart',objective:'controlFirstOrderCost',targetCostFen:1200};
  f.mode.policyV1=prior;
  await f.goto('live-plans/'+f.p.id);
  const dialog=f.page.getByRole('dialog'),managed=f.page.getByRole('button',{name:'托管',exact:true});
  const objective=dialog.getByLabel('经营指标');
  await managed.click();
  await dialog.getByText(/旧首单成本目标暂不可用/u).waitFor();
  assert.deepEqual(await objective.locator('option').evaluateAll(options=>options.map(option=>option.value)),['','controlAttributedCost']);
  assert.equal(await objective.isDisabled(),true);
  assert.equal(await dialog.getByLabel('启用本场额外约束').isDisabled(),true);
  const save=dialog.getByRole('button',{name:'保存授权设置'});
  await dialog.getByLabel(/^同意后台/u).check();
  await save.click();
  await dialog.waitFor({state:'hidden'});
  const preserved=f.writes.at(-1).data.policyV1;
  assert.equal(preserved.objective,prior.objective);
  assert.equal(preserved.targetCostFen,prior.targetCostFen);

  await managed.click();
  await dialog.getByLabel(/明确替换旧首单成本约束/u).check();
  await objective.selectOption({label:'平台归因付费成本'});
  const amount=dialog.locator('[name="targetCostFen"]');
  assert.equal(await amount.inputValue(),'');
  await amount.fill('25.50');
  await dialog.getByLabel(/^同意后台/u).check();
  await save.click();
  await dialog.waitFor({state:'hidden'});
  const updated=f.writes.at(-1).data.policyV1;
  assert.equal(updated.objective,'controlAttributedCost');
  assert.equal(updated.targetCostFen,2550);
  assert.equal(Object.hasOwn(updated,'targetNetPaymentFen'),false);
  assert.deepEqual(f.errors,[]);
});

test('预约关停处理中仍可关闭 AI，旧后端不显示开场核验入口',browserTestOptions,async t=>{
  const f=await managedModeFixture(t);
  f.p.managedDeliveryFull=true;
  Object.assign(f.p.aiMode,{mode:'observe',partial:true,canConfigure:false,scheduledClosing:true});
  Object.assign(f.mode,f.p.aiMode);
  await f.goto('live-plans/'+f.p.id);
  await f.page.getByText('预约关停处理中，可关闭 AI 停止后续点击',{exact:true}).waitFor();
  assert.equal(await f.page.getByRole('button',{name:'开场核验',exact:true}).count(),0);
  const modes=f.page.getByRole('group',{name:'本场 AI 模式'});
  assert.equal(await modes.getByRole('button',{name:'监控',exact:true}).isDisabled(),true);
  assert.equal(await modes.getByRole('button',{name:'托管',exact:true}).isDisabled(),true);
  const [closed]=await Promise.all([f.page.waitForResponse(res=>res.url().endsWith('/mode') && res.request().method()==='POST'),
    modes.getByRole('button',{name:'关闭',exact:true,pressed:false}).click()]);
  assert.equal(closed.status(),200);
  assert.deepEqual(f.writes.at(-1).data,{mode:'observe',expectedRevision:'rev-9'});
  assert.deepEqual(f.errors,[]);
});

const fixtureOrigin='http://127.0.0.1:44971';
function fixturePlan(company,number) {
  const id=company+number;
  return {company,id,anchor:id,douyinId:'测试',accountIds:['123'],startsAt:'2026-12-01T12:00:00Z',endsAt:'2026-12-01T14:00:00Z'};
}
async function planFixture(t,respond) {
  const browser=await require(playwrightPath).chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  t.after(()=>browser.close());
  const page=await newBrowserPage(browser, {viewport:{width:1440,height:900}});
  const files=new URL('../src/dashboard/web/',import.meta.url);
  const assets=new Set(['index.html','app.js','live-wall.mjs','style.css','live-wall.css','api-reports.mjs']);
  const requests=[],crashes=[];
  page.on('pageerror',e=>crashes.push(e.message));
  await page.route(fixtureOrigin+'/**',async route=>{
    const req=route.request(),url=new URL(req.url());
    const file=url.pathname.endsWith('/')?'index.html':url.pathname.slice(1);
    if (assets.has(file)) return route.fulfill({contentType:file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'text/javascript',body:await readFile(new URL(file,files))});
    requests.push(url.pathname+url.search);
    const owner=url.pathname.includes('orgbravo')?'orgbravo':'orgalpha';
    if (url.pathname.endsWith('/api/state')) return route.fulfill({json:{session:null,sessions:[],rounds:[],settings:{},connection:{connected:false},csrf:owner+'-token'}});
    return respond(route,url,owner);
  });
  return {page,requests,crashes};
}

test('统一入口保留排期草稿，往返报表查询不重新载入文档，离开的报表请求不能覆盖页面', browserTestOptions, async t=>{
  const delayed=Promise.withResolvers();
  t.after(delayed.resolve);
  const {page,requests,crashes}=await planFixture(t,async (route,url,owner)=>{
    if (url.pathname.endsWith('/api/plans')) {
      const more=url.searchParams.has('before');
      const plan=fixturePlan(owner,more?2:1);
      return route.fulfill({json:{plans:[plan],nextBefore:more?null:owner==='orgbravo'?51:151}});
    }
    if (url.pathname.endsWith('/accounts')) return route.fulfill({json:{advertisers:[{advertiserId:owner==='orgbravo'?'111':'222',name:owner}]}});
    if (url.pathname==='/api/reports/orgbravo/details') {
      await delayed.promise;
      return route.fulfill({status:502,json:{error:'旧请求的延迟响应'}}).catch(()=>{});
    }
    return route.fulfill({status:404,json:{error:'意外请求'}});
  });
  await page.goto(fixtureOrigin+'/');
  await page.getByRole('heading',{name:'投放总览'}).waitFor();
  assert.equal(await page.getByText('切换公司').count(),0);
  const stamp=await page.evaluate(()=>performance.timeOrigin);
  await page.getByRole('link',{name:'新建投放',exact:true}).click();
  const form=page.locator('#plan-form');
  await form.getByLabel('主播',{exact:true}).fill('未保存的草稿');
  await form.getByLabel('归属公司').selectOption('orgalpha');
  await page.getByRole('link',{name:'orgbravo1'}).waitFor();
  const replies=[];
  page.on('response',response=>{
    const url=new URL(response.url());
    if (url.pathname.endsWith('/api/plans')) replies.push({path:url.pathname+url.search,status:response.status()});
  });
  try {
    const paths=['/company/orgalpha/api/plans?before=151','/company/orgbravo/api/plans?before=51'];
    const [responses]=await Promise.all([
      Promise.all(paths.map(path=>page.waitForResponse(fixtureOrigin+path))),
      page.getByRole('button',{name:'继续读取场次'}).click(),
    ]);
    assert.deepEqual(responses.map(response=>response.status()),[200,200]);
    await page.getByRole('link',{name:'orgalpha2'}).waitFor();
  } catch (error) {
    const list=await page.evaluate(()=>document.querySelector('#plan-list')?.innerText);
    t.diagnostic(JSON.stringify({url:page.url(),requests,replies,list,crashes}));
    throw error;
  }
  const report=page.getByRole('link',{name:'报表查询',exact:true});
  await report.click();
  await page.getByLabel('授权广告账户').selectOption('111');
  await page.getByLabel('报表类型').selectOption('ad');
  await page.getByLabel('开始日期').fill('2026-12-01');
  await page.getByLabel('结束日期').fill('2026-12-02');
  const pending=page.waitForRequest(req=>new URL(req.url()).pathname==='/api/reports/orgbravo/details');
  await page.getByLabel(/自动刷新/u).check();
  await pending;
  await page.getByRole('link',{name:'返回上一页'}).click();
  delayed.resolve();
  assert.equal(await form.getByLabel('主播',{exact:true}).inputValue(),'未保存的草稿');
  assert.equal(await form.getByLabel('归属公司').inputValue(),'orgalpha');
  assert.equal(await page.evaluate(()=>performance.timeOrigin),stamp);
  assert.ok(await page.getByRole('link',{name:'orgalpha2'}).isVisible());
  await page.goBack();
  await page.locator('select[name="advertiserId"]:enabled').waitFor();
  assert.equal(await page.getByLabel('授权广告账户').inputValue(),'111');
  assert.equal(await page.getByLabel('报表类型').inputValue(),'ad');
  assert.equal(await page.getByLabel('结束日期').inputValue(),'2026-12-02');
  assert.equal(await page.getByLabel(/自动刷新/u).isChecked(),false);
  assert.equal(await page.locator('[data-report-result]').innerText(),'');
  assert.deepEqual(crashes,[]);
});

test('排期翻页遇到公司拒绝时立即撤下该公司，恢复后从该公司的首页重读', browserTestOptions, async t=>{
  const sibling=Promise.withResolvers();
  let denied=true;
  const {page,requests,crashes}=await planFixture(t,async (route,url,owner)=>{
    if (url.pathname==='/company/orgalpha/api/plans/orgalpha1') return route.fulfill({json:{plan:fixturePlan(owner,1)}});
    if (!url.pathname.endsWith('/api/plans')) return route.fulfill({status:404,json:{error:'意外请求'}});
    const more=url.searchParams.has('before');
    if (more && owner==='orgalpha' && denied) return route.fulfill({status:403,json:{error:'企业甲读取已撤销'}});
    if (more && owner==='orgbravo') await sibling.promise;
    const plan=fixturePlan(owner,more?2:1);
    return route.fulfill({json:{plans:[plan],nextBefore:more?null:owner==='orgbravo'?51:151}}).catch(()=>{});
  });
  const link=name=>page.getByRole('link',{name,exact:true});
  const more=page.getByRole('button',{name:'继续读取场次'});
  await page.goto(fixtureOrigin+'/#new-delivery');
  await link('orgalpha1').waitFor();
  const anchor=page.getByLabel('主播',{exact:true});
  await anchor.fill('原有新建草稿');
  await page.getByRole('row').filter({hasText:'orgalpha1'}).getByRole('button',{name:'编辑'}).click();
  await page.getByRole('button',{name:'取消编辑'}).waitFor();
  try {
    await more.click();
    await link('orgalpha1').waitFor({state:'detached'});
    assert.equal(await link('orgbravo1').isVisible(),true);
    assert.equal(await anchor.inputValue(),'原有新建草稿');
  } finally {sibling.resolve();}
  await link('orgbravo2').waitFor();
  denied=false;
  await more.click();
  await link('orgalpha1').waitFor();
  await more.click();
  await link('orgalpha2').waitFor();
  assert.equal(requests.filter(path=>path==='/company/orgalpha/api/plans').length,2);
  assert.equal(requests.filter(path=>path==='/company/orgbravo/api/plans?before=51').length,1);
  assert.equal(await page.locator('#plan-list tbody tr').count(),4);
  assert.deepEqual(crashes,[]);
});

test('桌面和手机通过统一导航访问报表与各业务页面，旧来源链接仍指向原公司和页面', {...browserTestOptions,timeout:90_000}, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-company-nav-'));
  let app,browser;
  t.after(async()=>{
    try {await browser?.close();} finally {
      try {await app?.close();} finally {await rm(directory,{recursive:true,force:true});}
    }
  });
  const forbidden=t.mock.fn(()=>{throw new Error('访问导航时发生未要求的报表读取');});
  app=await serve({directory,port:0,worker:false,includeHistory:false,reportClients:{orgbravo:{
    listReportAccounts:async()=>({advertisers:[{advertiserId:'111',name:'测试户'}]}),
    readReportRange:forbidden,readReportDetails:forbidden,
  }}});
  const companyUrl=app.url+'/company/orgbravo/';
  const {csrf}=await (await fetch(companyUrl+'api/state')).json();
  // Existing API-only sessions still render alongside the unified navigation.
  const opened=await fetch(companyUrl+'api/start',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
    body:JSON.stringify({sampleSource:'api',anchor:'导航验收',accountId:'111',goal:'观察',timeZone:'Asia/Shanghai',
      intervalSec:60,mode:'observe',projectIds:[],allowEnable:false,allowPause:false})});
  assert.equal(opened.status,200,await opened.text());
  browser=await require(playwrightPath).chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  const routes=[['overview','投放总览'],['new-delivery','新建投放'],['live-plans','直播投流台'],
    ['projects',/^(?:广告|项目)与素材$/u],['activity','判断与操作'],['history','场次历史'],['settings','连接与设置']];
  for (const [device,width] of [['桌面',1440],['手机',390]]) {
    await t.test(device,async()=>{
      const page=await newBrowserPage(browser, {viewport:{width,height:840}});
      try {
        const nav=page.locator('#navigation');
        const pages=[...routes,['api-reports','报表查询']];
        async function visit(route,name) {
          if (device==='手机' && !await nav.isVisible()) await page.getByRole('button',{name:'主导航菜单'}).click();
          assert.equal(await nav.getByRole('link').count(),pages.length);
          await nav.getByRole('link',{name,exact:true}).click();
          await page.getByRole('heading',{level:1,name,exact:true}).waitFor();
          assert.equal(new URL(page.url()).pathname,'/company/orgbravo/');
          assert.equal(new URL(page.url()).hash,'#'+route);
          assert.equal(await nav.locator('a[aria-current="page"]').getAttribute('href'),'#'+route);
        }
        for (const bookmark of ['?source=browser#overview','?source=api#overview','?source=api#api-reports']) {
          await page.goto(companyUrl+bookmark);
          await page.getByRole('heading',{name:bookmark.endsWith('overview')?'投放总览':'报表查询',exact:true}).waitFor();
          assert.equal(await page.getByRole('navigation',{name:'数据来源分类'}).count(),0);
          assert.equal(await page.getByRole('link',{name:'浏览器自动化',exact:true}).count(),0);
        }
        for (const [route,name] of pages) await visit(route,name);
        await page.goBack();
        await page.getByRole('heading',{name:'连接与设置',exact:true}).waitFor();
        await page.goForward();
        await page.getByRole('heading',{name:'报表查询',exact:true}).waitFor();
        await visit('history','场次历史');
        await page.reload();
        await page.getByRole('button',{name:'开始新场次'}).click();
        const dialog=page.getByRole('dialog');
        assert.equal(await dialog.getByLabel('采样来源').count(),0);
        await dialog.getByText(/API 每 60 秒读取两版报表/u).waitFor();
        await dialog.getByRole('button',{name:'关闭弹窗'}).click();
      } finally {await page.close();}
    });
  }
  assert.equal(forbidden.mock.callCount(),0);
});

test('兼容手工场次仍启用双源，排期大屏省去再次开场，旧服务停止在提交之前', browserTestOptions, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-dual-entry-'));
  const owner='orgbravo',accountIds=['111','112'];
  const forbidden=t.mock.fn(()=>{throw new Error('页面导航、选择账户和填写表单不应触发采集或广告操作');});
  const client={listReportAccounts:async()=>({advertisers:accountIds.map(id=>({advertiserId:id,name:id}))}),
    readReportRange:forbidden,readReportDetails:forbidden};
  const app=await serve({directory,port:0,worker:false,includeHistory:false,reportClients:{[owner]:client},
    platform:{capture:forbidden,setEnabled:forbidden},ledger:{configure:async()=>{},knowledge:()=>null},
    ai:{status:async()=>({connected:true,sharing:true,pending:false}),cachedModels:()=>['mock-model'],
      models:async()=>['mock-model'],analyze:forbidden,close(){}}});
  let browser;
  t.after(async()=>{try {await browser?.close();} finally {await app.close();await rm(directory,{recursive:true,force:true});}});
  const base=app.url+'/company/'+owner+'/';
  const {csrf}=await (await fetch(base+'api/state')).json();
  async function post(path,data) {
    const response=await fetch(base+'api/'+path,{method:'POST',
      headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(data)});
    const result=await response.json();
    assert.equal(response.status,200,JSON.stringify(result));
    return result;
  }
  await post('settings',{model:'mock-model'});
  const {plan}=await post('plans',{id:crypto.randomUUID(),anchor:'排期主播',douyinId:'offline-test',accountIds,
    startsAt:new Date(Date.now()-60_000).toISOString(),endsAt:new Date(Date.now()+3_600_000).toISOString(),autoCollect:false});
  browser=await require(playwrightPath).chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  const page=await newBrowserPage(browser, {viewport:{width:1440,height:900}});
  let health={application:'AI-Ocean Dashboard'};
  const checks=[],starts=[];
  await page.route(app.url+'/api/health',route=>{
    checks.push(true);
    return route.fulfill({json:health});
  });
  await page.route(base+'api/start',route=>{
    starts.push(route.request().postDataJSON());
    if (starts.length===2) return route.continue();
    return route.fulfill({status:409,json:{error:'已记录测试指令'}});
  });
  const dialog=page.getByRole('dialog'),submit=dialog.getByRole('button',{name:'开始监控'});
  await page.goto(app.url+'/?source=api#history');
  await page.getByRole('button',{name:'开始新场次',exact:true}).first().click();
  assert.equal(await dialog.getByLabel('采样来源').count(),0);
  const companyField=dialog.getByLabel('账户归属'), accountField=dialog.getByLabel('投放账户 ID');
  const projectField=dialog.locator('[name=projectIds]');
  const grants=['allowEnable','allowPause','backgroundConsent','shareHistory','reviewConsent'].map(name=>dialog.locator(`[name=${name}]`));
  assert.equal(await companyField.inputValue(),'');
  await companyField.selectOption(owner);
  await dialog.getByLabel('主播名称').fill('直接开场');
  await dialog.getByLabel('经营目标',{exact:true}).fill('观察');
  const managedMode=dialog.getByRole('button',{name:'托管',exact:true});
  async function fillGrant() {
    await managedMode.click();
    await projectField.fill('271');
    for (const grant of grants) await grant.check();
  }
  async function assertGrantCleared() {
    assert.equal(await projectField.inputValue(),'');
    for (const grant of grants) assert.equal(await grant.isChecked(),false);
  }
  await fillGrant();
  await accountField.fill(accountIds[0]);
  await assertGrantCleared();
  await fillGrant();
  await accountField.fill(accountIds[1]);
  await assertGrantCleared();
  await fillGrant();
  await companyField.selectOption('orgalpha');
  await assertGrantCleared();
  await companyField.selectOption(owner);
  await accountField.fill(accountIds[0]);
  assert.equal(await dialog.getByLabel('主播名称').inputValue(),'直接开场');
  assert.equal(await dialog.getByLabel('经营目标',{exact:true}).inputValue(),'观察');
  await dialog.getByRole('button',{name:'关闭',exact:true}).click();
  await dialog.getByRole('button',{name:'关闭',exact:true,pressed:true}).waitFor();
  await dialog.getByRole('button',{name:'监控',exact:true,pressed:false}).waitFor();
  await dialog.getByRole('button',{name:'托管',exact:true,pressed:false}).waitFor();
  assert.equal(await dialog.getByRole('checkbox',{name:/^允许(?:暂停|开启)$/u,checked:true}).count(),0);
  await submit.click();
  await dialog.getByText(/尚未支持双源采集/u).waitFor();
  assert.equal(checks.length,1);assert.equal(starts.length,0);
  health={...health,dualSourceSessions:true};
  await submit.click();
  await dialog.getByText(/尚未支持本场 AI 模式切换/u).waitFor();
  assert.equal(checks.length,2);assert.equal(starts.length,0);
  health={...health,aiModeSwitching:true};
  await dialog.getByRole('button',{name:'托管',exact:true}).click();
  await dialog.getByRole('button',{name:'托管',exact:true,pressed:true}).waitFor();
  await dialog.getByLabel('授权操作的项目 ID').fill('271');
  await dialog.getByLabel('允许暂停').check();
  await dialog.locator('[name=backgroundConsent]').check();
  await submit.click();
  await dialog.getByText('已记录测试指令').waitFor();
  assert.deepEqual(starts[0].projectIds,['271']);
  assert.equal(starts[0].mode,'auto');assert.equal(starts[0].allowPause,true);
  assert.equal(starts[0].allowEnable,false);assert.equal(starts[0].backgroundConsent,true);
  assert.notEqual(starts[0].aiOff,true);
  await page.goto(base+'?source=api#api-reports');
  await page.getByLabel('授权广告账户').selectOption(accountIds[1]);
  await page.getByRole('button',{name:'进入 AI 投手'}).click();
  assert.equal(await dialog.getByLabel('投放账户 ID').inputValue(),accountIds[1]);
  assert.equal(new URL(page.url()).hash,'#activity');
  assert.equal(starts.length,1);
  await dialog.getByLabel('主播名称').fill('报表开场');
  await dialog.getByLabel('经营目标',{exact:true}).fill('观察');
  await submit.click();
  await dialog.waitFor({state:'hidden'});
  assert.equal(starts.length,2);assert.equal(checks.length,4);
  assert.ok(starts.every(payload=>payload.planId===undefined && payload.stopAtPlanEnd===undefined));
  for (const payload of starts) {
    assert.equal(payload.sampleSource,'browser');assert.equal(payload.dualSource,true);assert.equal(payload.intervalSec,10);
  }
  for (const payload of starts.slice(1)) {
    assert.equal(payload.mode,'observe');assert.equal(payload.aiOff,true);assert.deepEqual(payload.projectIds,[]);
    assert.equal(payload.allowEnable,false);assert.equal(payload.allowPause,false);assert.equal(payload.backgroundConsent,false);
  }
  const saved=await (await fetch(base+'api/state')).json();
  assert.equal(saved.session.dualSource,true);
  assert.equal(saved.session.aiOff,true);
  await page.getByText('API 报表',{exact:true}).waitFor();
  await page.getByText('浏览器实测',{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'开始新场次'}).count(),0);
  await page.goto(base+'?source=browser#live-plans/'+plan.id);
  await page.getByRole('heading',{name:plan.anchor,exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'开始本场监控'}).count(),0);
  assert.equal(forbidden.mock.callCount(),0);
});

test('会中三态按当前版本确认，托管弹窗授权本户项目，关闭后仍能查看问答记录', browserTestOptions, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-ai-mode-ui-'));
  const accountId='111',projectId='271',projectName='本户智擎项目';
  const firstRead=Promise.withResolvers();
  const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
  const client={...managedReportClient({accountId,projectId}),
    listReportAccounts:async()=>({advertisers:[{advertiserId:accountId,name:'测试账户'}]})};
  const setEnabled=t.mock.fn(()=>assert.fail('此流程中不应提交广告开关'));
  const app=await serve({directory,port:0,includeHistory:false,reportClients:{orgbravo:client},
    platform:{setEnabled,async capture({browserEdition}) {
      await firstRead.promise;
      const date=day.format(Date.now());
      return browserEdition==='legacy' ? {accountId,date,edition:'旧版',totalCount:0,units:[],summary:{spend:0,shows:0,clicks:0,paid:0}}
        :{accountId,day:date,projects:[{id:projectId,name:projectName,switchOn:true,spend:3,impr:80,clicks:2,pay:0,materialCount:0,materials:[]}]};
    }},ledger:{configure:async()=>{},record:async()=>({accounts:[{status:'ok'}]})},
    ai:{status:async()=>({connected:true,sharing:true,pending:false}),cachedModels:()=>['mock-model'],
      models:async()=>['mock-model'],analyze:async()=>({summary:'继续观察',decisions:[]}),close(){}}});
  let browser;
  t.after(async()=>{
    firstRead.resolve();
    try {await browser?.close();} finally {await app.close();await rm(directory,{recursive:true,force:true});}
  });
  const base=app.url+'/company/orgbravo/';
  const state=async()=>(await fetch(base+'api/state')).json();
  const {csrf}=await state();
  async function post(path,data) {
    const response=await fetch(base+'api/'+path,{method:'POST',
      headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(data)});
    assert.equal(response.status,200);
    return response.json();
  }
  await post('settings',{model:'mock-model'});
  const {sessionId}=await post('start',{accountId,anchor:'三态测试主播',goal:'继续采集',timeZone:'Asia/Shanghai',
    sampleSource:'browser',dualSource:true,intervalSec:10,mode:'observe',aiOff:true,projectIds:[],allowEnable:false,allowPause:false});
  browser=await require(playwrightPath).chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  const page=await newBrowserPage(browser, {viewport:{width:1440,height:900}});
  const changes=[];
  let rejectMonitor=false,legacyHealth=false;
  await page.route(app.url+'/api/health',route=>legacyHealth?route.fulfill({json:{dualSourceSessions:true}}):route.continue());
  await page.route(base+'api/mode',route=>{
    const data=route.request().postDataJSON();
    changes.push(data);
    if (data.mode==='suggest' && rejectMonitor) return route.fulfill({status:409,json:{error:'模拟场次版本冲突'}});
    return route.continue();
  });
  await page.goto(base+'#activity');
  const dialog=page.getByRole('dialog');
  const modes=dialog.getByRole('group',{name:'本场 AI 模式'});
  const mode=(name,pressed)=>modes.getByRole('button',{name,exact:true,pressed});
  const openControls=()=>page.getByRole('button',{name:'场次控制',exact:true}).click();
  await openControls();
  await mode('关闭',true).waitFor();
  await mode('托管',false).click();
  await dialog.getByText('等待本户智擎项目采样',{exact:true}).waitFor();
  assert.equal(await dialog.getByRole('button',{name:'确认托管'}).count(),0);
  assert.deepEqual(changes,[]);
  await dialog.getByRole('button',{name:'关闭弹窗'}).click();
  const ready=page.waitForResponse(async response=>response.url().split('?')[0]===base+'api/state' && response.ok() &&
    (await response.json()).managedCandidates?.some(item=>item.id===projectId));
  firstRead.resolve();
  await ready;
  await page.reload();

  const initial=(await state()).session;
  await openControls();
  await mode('托管',false).click();
  const project=dialog.getByRole('checkbox',{name:projectName+' · '+projectId});
  const pause=dialog.getByRole('checkbox',{name:'允许暂停',exact:true});
  const enable=dialog.getByRole('checkbox',{name:'允许开启',exact:true});
  assert.equal(await project.isChecked(),false);
  assert.equal(await pause.isChecked(),false);
  assert.equal(await enable.isChecked(),false);
  const consent=dialog.getByRole('checkbox',{name:/^同意后台/u});
  await consent.check();
  await dialog.getByRole('button',{name:'确认托管'}).click();
  await dialog.getByText(/请选择至少一个已核实项目/u).waitFor();
  assert.deepEqual(changes,[]);
  await project.check();await pause.check();
  await dialog.getByRole('button',{name:'确认托管'}).click();
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(changes[0],{sessionId,expectedRevision:initial.revision,mode:'auto',projectIds:[projectId],
    allowEnable:false,allowPause:true,backgroundConsent:true,shareHistory:false,reviewConsent:false});
  const managed=(await state()).session;

  legacyHealth=true;
  await openControls();
  const oldBackendError=dialog.getByRole('alert').filter({hasText:/尚未支持本场 AI 模式切换/u});
  await dialog.getByRole('button',{name:'关闭',exact:true}).click();
  await oldBackendError.waitFor();
  await dialog.getByRole('button',{name:'托管',exact:true,pressed:true}).click();
  await dialog.getByRole('button',{name:'保存授权设置',exact:true}).click();
  await oldBackendError.waitFor();
  assert.equal(changes.length,1);
  assert.equal((await state()).session.revision,managed.revision);
  await dialog.getByRole('button',{name:'关闭弹窗'}).click();
  legacyHealth=false;

  async function confirmMonitor() {
    await openControls();
    await mode('监控',false).click();
    await consent.check();
    await dialog.getByRole('button',{name:'确认监控'}).click();
  }
  await confirmMonitor();
  await dialog.waitFor({state:'hidden'});
  assert.equal(changes[1].expectedRevision,managed.revision);
  assert.equal(changes[1].backgroundConsent,true);
  assert.equal(Object.hasOwn(changes[1],'projectIds'),false);
  const monitored=(await state()).session;
  await openControls();
  await mode('关闭',false).click();
  await mode('关闭',true).waitFor();
  await dialog.getByRole('button',{name:'关闭弹窗'}).click();
  assert.deepEqual(changes[2],{sessionId,expectedRevision:monitored.revision,mode:'observe',aiOff:true});
  await page.getByRole('button',{name:'查看本场问答记录'}).click();
  await dialog.getByText('本场 AI 已关闭',{exact:true}).waitFor();
  assert.equal(await dialog.getByRole('button',{name:'发送给投手'}).count(),0);
  assert.equal(await dialog.getByRole('textbox').count(),0);
  const closed=await state();
  assert.equal(closed.session.status,'running');
  assert.equal(closed.session.aiOff,true);
  assert.deepEqual(closed.actions,[]);
  assert.equal(setEnabled.mock.callCount(),0);

  await dialog.getByRole('button',{name:'关闭弹窗'}).click();
  rejectMonitor=true;
  await confirmMonitor();
  await dialog.waitFor({state:'hidden'});
  await openControls();
  await mode('关闭',true).waitFor();
  const afterConflict=(await state()).session;
  assert.equal(afterConflict.mode,closed.session.mode);
  assert.equal(afterConflict.revision,closed.session.revision);
  assert.deepEqual(afterConflict.projectIds,closed.session.projectIds);
  await page.getByText('模拟场次版本冲突',{exact:true}).waitFor();
});

test('排期只读总览与全户 AI 模式使用同一公司和排期，托管可补授权', browserTestOptions, async t=>{
  const browser=await require(playwrightPath).chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  t.after(()=>browser.close());
  const page=await newBrowserPage(browser, {viewport:{width:1440,height:900}});
  const origin='http://127.0.0.1:44972',files=new URL('../src/dashboard/web/',import.meta.url);
  const assets=new Set(['index.html','app.js','live-wall.mjs','style.css','live-wall.css','api-reports.mjs']);
  const id='00000000-0000-4000-8000-000000007006',accountIds=['90101','90102'],at=Date.now()-1_000;
  const plan={id,anchor:'全户三态主播',douyinId:'全户三态',status:'upcoming',accountIds,capturePolicy:'enabledAds',captureStartsAt:at-60_000,
    startsAt:new Date(at+600_000).toISOString(),endsAt:new Date(at+3_600_000).toISOString(),wall:{},
    scheduledCapture:{enabled:true,accounts:[{accountId:accountIds[0],status:'ok',adAvailability:{status:'enabled',readAt:at}},
      {accountId:accountIds[1],status:'pending',adAvailability:{status:'unknown',readAt:null}}]},
    todaySpendSnapshot:{asOf:at,statDate:new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(at),
      report:{standard:{spendFen:1200,impressions:11,clicks:3},marketing:{spendFen:800,impressions:9,clicks:2}}}};
  let details={planId:id,mode:'observe',revision:'plan-revision:1',canConfigure:true,goal:'降低本场成本',accounts:[
    {accountId:accountIds[0],supportsManaged:true,managedCandidates:[{id:'271',name:'本户甲项目'}],automaticProjectIds:[]},
    {accountId:accountIds[1],supportsManaged:true,managedCandidates:[],automaticProjectIds:[]},
  ]};
  const writes=[],errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route(origin+'/**',async route=>{
    const req=route.request(),{pathname}=new URL(req.url());
    const asset=pathname.endsWith('/')?'index.html':pathname.slice(1);
    if (assets.has(asset)) return route.fulfill({contentType:asset.endsWith('.html')?'text/html':asset.endsWith('.css')?'text/css':'text/javascript',body:await readFile(new URL(asset,files))});
    const owner=pathname.includes('orgbravo')?'orgbravo':'orgalpha';
    if (pathname.endsWith('/api/state')) return route.fulfill({json:{session:null,sessions:[],rounds:[],connection:{connected:true,sharing:true},settings:{model:'test'},csrf:owner+'-token'}});
    const {mode,revision,canConfigure,partial}=details;
    const summary=owner==='orgbravo'?{...plan,aiMode:{mode,revision,canConfigure,partial}}:{...plan,anchor:'旧后台排期'};
    if (pathname.endsWith('/api/live-plans')) return route.fulfill({json:{plans:[summary],nextBefore:null}});
    if (pathname.endsWith('/api/live-plans/'+id)) return route.fulfill({json:{plan:summary}});
    if (pathname.endsWith('/api/live-plans/'+id+'/mode') && owner==='orgbravo') {
      if (req.method()==='GET') return route.fulfill({json:details});
      const data=req.postDataJSON();
      writes.push({owner,csrf:req.headers()['x-csrf-token'],data});
      if (data.expectedRevision!==revision) return route.fulfill({status:409,json:{error:'授权已变化'}});
      details={...details,mode:data.mode,revision:'plan-revision:'+(writes.length+1),partial:false,
        accounts:details.accounts.map(account=>{
          const grant=data.grants?.find(item=>item.accountId===account.accountId);
          return grant?{...account,automaticProjectIds:grant.projectIds,allowEnable:grant.allowEnable,allowPause:grant.allowPause}:account;
        })};
      return route.fulfill({json:details});
    }
    return route.fulfill({status:404,json:{error:'意外请求'}});
  });
  await page.goto(origin+'/company/orgbravo/#overview');
  await page.getByRole('heading',{name:plan.anchor}).waitFor();
  await page.getByText('¥20.00',{exact:true}).waitFor();
  assert.equal(await page.locator('#page button').count(),0);
  assert.equal(await page.getByText(/AI 关闭/u).count(),1);
  await page.getByRole('link',{name:'直播投流台',exact:true}).click();
  const table=page.getByRole('table',{name:'直播投流台分版指标'});
  const modes=table.getByRole('group',{name:'本场 AI 模式'});
  await modes.getByRole('button',{name:'关闭',pressed:true}).waitFor();
  assert.equal(await modes.count(),1);
  await table.getByText('当前后台未提供排期 AI 模式。',{exact:true}).waitFor();
  const dialog=page.getByRole('dialog');
  await modes.getByRole('button',{name:'托管'}).click();
  assert.equal(await dialog.getByLabel('本场经营目标',{exact:true}).inputValue(),'降低本场成本');
  assert.equal(await dialog.getByLabel('主播名称').count(),0);
  const [a,b]=accountIds.map(accountId=>dialog.getByRole('group',{name:'户号 '+accountId}));
  await b.getByText(/暂无已核实的智擎项目/u).waitFor();
  await dialog.getByRole('checkbox',{name:/^同意后台/u}).check();
  await dialog.getByRole('button',{name:'确认托管'}).click();
  await dialog.getByText(/托管需至少为一个投放户/u).waitFor();
  assert.deepEqual(writes,[]);
  await a.getByRole('checkbox',{name:'本户甲项目 · 271'}).check();
  await a.getByRole('checkbox',{name:'允许暂停'}).check();
  await dialog.getByRole('button',{name:'确认托管'}).click();
  await modes.getByRole('button',{name:'托管',pressed:true}).waitFor();
  assert.deepEqual(writes[0],{owner:'orgbravo',csrf:'orgbravo-token',data:{mode:'auto',expectedRevision:'plan-revision:1',
    goal:'降低本场成本',backgroundConsent:true,shareHistory:false,reviewConsent:false,grants:[
      {accountId:accountIds[0],projectIds:['271'],allowEnable:false,allowPause:true},
      {accountId:accountIds[1],projectIds:[],allowEnable:false,allowPause:false},
    ]}});
  await table.getByRole('link',{name:plan.anchor+'的大屏详情'}).click();
  const wallModes=page.getByRole('group',{name:'本场 AI 模式'});
  await wallModes.getByRole('button',{name:'托管',pressed:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'开始本场监控'}).count(),0);
  details.accounts[1].managedCandidates=[{id:'272',name:'本户乙项目'}];
  await wallModes.getByRole('button',{name:'托管',pressed:true}).click();
  assert.equal(await a.getByRole('checkbox',{name:'本户甲项目 · 271'}).isChecked(),true);
  const next=b.getByRole('checkbox',{name:'本户乙项目 · 272'});
  assert.equal(await next.isChecked(),false);
  await next.check();
  await b.getByRole('checkbox',{name:'允许开启'}).check();
  await dialog.getByRole('checkbox',{name:/^同意后台/u}).check();
  await dialog.getByRole('button',{name:'保存授权设置'}).click();
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(writes[1].data.grants[1],{accountId:accountIds[1],projectIds:['272'],allowEnable:true,allowPause:false});
  const readMonitor=page.waitForRequest(req=>req.method()==='GET' && new URL(req.url()).searchParams.get('mode')==='suggest');
  await wallModes.getByRole('button',{name:'监控',pressed:false}).click();
  assert.equal(new URL((await readMonitor).url()).pathname,'/company/orgbravo/api/live-plans/'+id+'/mode');
  await dialog.getByRole('button',{name:'关闭弹窗'}).click();
  await wallModes.getByRole('button',{name:'关闭',pressed:false}).click();
  await wallModes.getByRole('button',{name:'关闭',pressed:true}).waitFor();
  assert.deepEqual(writes[2].data,{mode:'observe',expectedRevision:'plan-revision:3'});
  details={...details,partial:true,canConfigure:false,revision:'legacy-partial-revision'};
  await page.getByRole('button',{name:'刷新数据'}).click();
  await page.getByText('本场 AI 状态或预约须逐户核对。',{exact:true}).waitFor();
  assert.equal(await wallModes.getByRole('button',{name:'托管'}).isDisabled(),true);
  await wallModes.getByRole('button',{name:'关闭',pressed:false}).click();
  await wallModes.getByRole('button',{name:'关闭',pressed:true}).waitFor();
  assert.deepEqual(writes[3].data,{mode:'observe',expectedRevision:'legacy-partial-revision'});
  assert.deepEqual(errors,[]);
});

test('报表服务不可用时，两个公司的设置深链仍可直接保存并读取同一模型', browserTestOptions, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-shared-settings-ui-'));
  let app,browser;
  t.after(async()=>{
    try {await browser?.close();} finally {
      try {await app?.close();} finally {await rm(directory,{recursive:true,force:true});}
    }
  });
  const unavailable=t.mock.fn(async()=>{throw new Error('报表服务不可用');});
  const client={listReportAccounts:unavailable};
  const ai={
    async status(){return {connected:true,sharing:true,pending:false,account:'operator@example.invalid'};},
    cachedModels(){return ['analysis-model'];},
    modelEfforts(){return {'analysis-model':['high']};},
    async models(){return ['analysis-model'];},
    close(){},
  };
  app=await serve({directory,port:0,worker:false,ai,reportClients:{orgbravo:client,orgalpha:client}});
  browser=await require(playwrightPath).chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  const page=await newBrowserPage(browser);
  const model=page.getByRole('combobox',{name:'分析模型'});
  const effort=page.getByRole('combobox',{name:'推理强度'});
  async function openSettings(path) {
    await page.goto(app.url+path);
    await page.getByRole('heading',{level:1,name:'连接与设置'}).waitFor();
    assert.equal(await page.getByRole('combobox',{name:/归属/u}).count(),0);
  }
  await openSettings('/company/orgbravo/?source=api#settings');
  await model.selectOption('analysis-model');
  await effort.selectOption('high');
  const [saved]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname==='/api/settings' && r.request().method()==='POST'),
    page.getByRole('button',{name:'保存设置'}).click(),
  ]);
  assert.equal(saved.status(),200);
  await openSettings('/company/orgalpha/?source=browser#settings');
  assert.equal(await model.inputValue(),'analysis-model');
  assert.equal(await effort.inputValue(),'high');
  assert.equal(unavailable.mock.callCount(),0);
});

test('已配置场次按公司回填并原位保存，取消或校验失败保留原记录', browserTestOptions, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-plan-edit-ui-'));
  const accounts={orgbravo:['90071992547409990'],orgalpha:['90071992547409991','90071992547409992']};
  const reportClients=Object.fromEntries(Object.entries(accounts).map(([company,ids])=>[company,{
    listReportAccounts:async()=>({advertisers:ids.map(advertiserId=>({advertiserId,name:company}))}),
  }]));
  const app=await serve({directory,port:0,worker:false,includeHistory:false,reportClients});
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true});});
  const id=crypto.randomUUID();
  const original={};
  const plansUrl=company=>app.url+'/company/'+company+'/api/plans';
  async function plans(company) {
    const response=await fetch(plansUrl(company));
    assert.equal(response.status,200);
    return (await response.json()).plans;
  }
  for (const [company,accountIds] of Object.entries(accounts)) {
    const {csrf}=await (await fetch(app.url+'/company/'+company+'/api/state')).json();
    const response=await fetch(plansUrl(company),{method:'POST',
      headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
      body:JSON.stringify({id,company,accountIds,anchor:company+' 主播',douyinId:'host_001',
        startsAt:'2030-01-10T23:30:42.750+08:00',endsAt:'2030-01-12T01:00:00+08:00',autoCollect:false})});
    assert.equal(response.status,200);
    original[company]=(await response.json()).plan;
  }
  const browser=await require(playwrightPath).chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  t.after(()=>browser.close());
  const page=await newBrowserPage(browser, {timezoneId:'Asia/Taipei',viewport:{width:1440,height:900}});
  await page.goto(app.url+'/#new-delivery');
  const form=page.locator('#plan-form');
  const anchor=form.getByLabel('主播',{exact:true});
  const editSubmit=form.getByRole('button',{name:'保存修改'});
  const createSubmit=form.getByRole('button',{name:'保存场次'});
  const companyField=form.getByLabel('归属公司');
  await anchor.fill('下一场草稿');
  await companyField.selectOption('orgbravo');
  await form.getByLabel('投放户 1 ID').fill(accounts.orgbravo[0]);
  async function verifyDraft() {
    await createSubmit.waitFor();
    assert.equal(await anchor.inputValue(),'下一场草稿');
    assert.equal(await companyField.inputValue(),'orgbravo');
    assert.ok(await companyField.isEnabled());
    assert.equal(await form.getByLabel('投放户 1 ID').inputValue(),accounts.orgbravo[0]);
    assert.equal(await form.getByLabel('投放户 2 ID').count(),0);
  }
  const editOriginal=page.getByRole('row').filter({hasText:'orgalpha 主播'}).getByRole('button',{name:/编辑/u});
  await editOriginal.click();
  await editSubmit.waitFor();
  assert.equal(await companyField.inputValue(),'orgalpha');
  assert.ok(await companyField.isDisabled());
  assert.equal(await anchor.inputValue(),'orgalpha 主播');
  assert.equal(await form.getByLabel('抖音号').inputValue(),'host_001');
  assert.equal(await form.getByLabel('直播日期').inputValue(),'2030-01-10');
  assert.equal((await form.getByLabel('开播时刻').inputValue()).slice(0,5),'23:30');
  assert.equal(await form.getByLabel('指定结束日期').isChecked(),true);
  assert.equal(await form.getByLabel('结束日期',{exact:true}).inputValue(),'2030-01-12');
  assert.equal(await form.getByLabel('结束时刻').inputValue(),'01:00');
  assert.equal(await form.getByLabel('投放户 1 ID').inputValue(),accounts.orgalpha[0]);
  assert.equal(await form.getByLabel('投放户 2 ID').inputValue(),accounts.orgalpha[1]);
  await anchor.fill('取消的修改');
  await form.getByRole('button',{name:'取消编辑'}).click();
  await verifyDraft();
  assert.deepEqual(await plans('orgalpha'),[original.orgalpha]);
  await editOriginal.click();
  await editSubmit.waitFor();
  assert.equal(await anchor.inputValue(),'orgalpha 主播');
  await anchor.fill('改期后主播');
  await form.getByLabel('抖音号').fill('host_002');
  await form.getByLabel('指定结束日期').uncheck();
  await form.getByLabel('结束时刻').fill('02:00');
  await form.getByRole('button',{name:'移除投放户 1'}).click();
  const remaining=form.getByLabel('投放户 1 ID');
  await remaining.fill(accounts.orgbravo[0]);
  await editSubmit.click();
  await form.locator('.dialog-error:visible').waitFor();
  assert.deepEqual(await plans('orgalpha'),[original.orgalpha]);
  assert.equal(await anchor.inputValue(),'改期后主播');
  await remaining.fill(accounts.orgalpha[1]);
  await editSubmit.click();
  await verifyDraft();
  await page.getByRole('link',{name:'改期后主播',exact:true}).waitFor();
  assert.equal(await editOriginal.count(),0);
  await page.reload();
  await page.getByRole('row').filter({hasText:'改期后主播'}).getByRole('button',{name:/编辑/u}).click();
  await editSubmit.waitFor();
  assert.equal(await anchor.inputValue(),'改期后主播');
  const records=await plans('orgalpha');
  assert.equal(records.length,1);
  const [edited]=records;
  assert.equal(edited.id,id);
  assert.equal(edited.anchor,'改期后主播');
  assert.equal(edited.douyinId,'host_002');
  assert.deepEqual(edited.accountIds,[accounts.orgalpha[1]]);
  assert.equal(edited.startsAt,original.orgalpha.startsAt);
  assert.equal(edited.endsAt,'2030-01-10T18:00:00.000Z');
  assert.equal(edited.autoCollect,false);
  assert.deepEqual(await plans('orgbravo'),[original.orgbravo]);
});

test('取消删除保留编辑内容，确认删除只移除所选公司的场次并恢复新建草稿', browserTestOptions, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-plan-delete-ui-'));
  let app,browser;
  t.after(async()=>{
    try {await browser?.close();} finally {
      try {await app?.close();} finally {await rm(directory,{recursive:true,force:true});}
    }
  });
  const accounts={orgbravo:'90071992547409990',orgalpha:'90071992547409991'};
  const clients=Object.fromEntries(Object.entries(accounts).map(([owner,advertiserId])=>[owner,{
    listReportAccounts:async()=>({advertisers:[{advertiserId,name:owner}]}),
  }]));
  app=await serve({port:0,directory,worker:false,includeHistory:false,reportClients:clients});
  const id=crypto.randomUUID();
  const originals={};
  const api=owner=>app.url+'/company/'+owner+'/api/';
  async function readPlans(owner) {
    const response=await fetch(api(owner)+'plans');
    assert.equal(response.status,200);
    return (await response.json()).plans;
  }
  for (const [company,accountId] of Object.entries(accounts)) {
    const {csrf}=await (await fetch(api(company)+'state')).json();
    const response=await fetch(api(company)+'plans',{method:'POST',
      headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
      body:JSON.stringify({id,company,anchor:company+' 主播',douyinId:'host',accountIds:[accountId],
        startsAt:'2030-02-01T22:30:00+08:00',endsAt:'2030-02-02T01:15:00+08:00',autoCollect:false})});
    assert.equal(response.status,200);
    originals[company]=(await response.json()).plan;
  }
  browser=await require(playwrightPath).chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  const page=await newBrowserPage(browser, {timezoneId:'Asia/Taipei',viewport:{width:1440,height:900}});
  await page.goto(app.url+'/#new-delivery');
  const form=page.locator('#plan-form');
  const anchor=form.getByLabel('主播',{exact:true});
  const companyField=form.getByLabel('归属公司');
  await anchor.fill('下周新场草稿');
  await companyField.selectOption('orgbravo');
  const selected=page.getByRole('row').filter({hasText:'orgalpha 主播'});
  const other=page.getByRole('row').filter({hasText:'orgbravo 主播'});
  const remove=selected.getByRole('button',{name:'删除',exact:true});
  const dialog=page.getByRole('dialog');
  await selected.getByRole('button',{name:'编辑',exact:true}).click();
  await form.getByRole('button',{name:'保存修改'}).waitFor();
  await anchor.fill('编辑中的主播');
  await remove.click();
  await dialog.waitFor();
  const prompt=await dialog.innerText();
  for (const detail of ['企业甲','orgalpha 主播','22:30','01:15']) assert.ok(prompt.includes(detail),detail);
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(await readPlans('orgalpha'),[originals.orgalpha]);
  assert.equal(await anchor.inputValue(),'编辑中的主播');
  await remove.click();
  await dialog.getByRole('button',{name:'确认删除',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  await selected.waitFor({state:'detached'});
  assert.ok(await other.isVisible());
  await form.getByRole('button',{name:'保存场次'}).waitFor();
  assert.equal(await anchor.inputValue(),'下周新场草稿');
  assert.equal(await companyField.inputValue(),'orgbravo');
  assert.ok(await companyField.isEnabled());
  await page.reload();
  await other.waitFor();
  assert.equal(await selected.count(),0);
  assert.deepEqual(await readPlans('orgalpha'),[]);
  assert.deepEqual(await readPlans('orgbravo'),[originals.orgbravo]);
});

test('统一入口按公司保存排期，同编号的两公司详情、场次历史和独立开户流程均绑定所选对象', browserTestOptions, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-plan-company-'));
  const ids={orgbravo:'90071992547409991',orgalpha:'90071992547409992'};
  const unexpected=t.mock.fn(()=>{throw new Error('测试期间不应读取投放报表');});
  const clients=Object.fromEntries(Object.entries(ids).map(([owner,id])=>[owner,{
    listReportAccounts:async()=>({advertisers:[{advertiserId:id,name:owner}]}),
    readReportRange:unexpected,readReportDetails:unexpected,
  }]));
  const app=await serve({directory,port:0,worker:false,includeHistory:false,reportClients:clients});
  let browser;
  t.after(async()=>{
    try {await browser?.close();} finally {
      try {await app.close();} finally {await rm(directory,{recursive:true,force:true});}
    }
  });
  browser=await require(playwrightPath).chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  const page=await newBrowserPage(browser, {viewport:{width:1440,height:900}});
  async function post(owner,path,body) {
    const base=app.url+'/company/'+owner+'/api/';
    const {csrf}=await (await fetch(base+'state')).json();
    const result=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(body)});
    assert.equal(result.status,200,await result.text());
  }
  const detailRequests=[];
  page.on('request',req=>{
    const url=new URL(req.url());
    if (/\/api\/live-plans\/[^/]+$/u.test(url.pathname)) detailRequests.push(url.pathname);
  });
  await page.goto(app.url+'/#new-delivery');
  const form=page.locator('#plan-form');
  const tops=await form.locator('input[name=anchor],input[name=douyinId],select[name=company],input[name=planDay],input[name=startClock],input[name=endClock],input[name=accountId]').evaluateAll(fields=>fields.map(f=>f.getBoundingClientRect().top));
  assert.ok(Math.max(...tops)-Math.min(...tops)<10,'桌面首行主要输入应对齐');
  await page.setViewportSize({width:390,height:840});
  assert.ok(await form.evaluate(f=>[...f.querySelectorAll('input:not(:disabled),select,button')].filter(el=>el.offsetWidth).every(el=>el.getBoundingClientRect().right<=innerWidth)));
  await page.setViewportSize({width:1440,height:900});
  await form.getByLabel('主播',{exact:true}).fill('企业乙排期');
  await form.getByLabel('抖音号').fill('td-plan');
  await form.getByLabel('归属公司').selectOption('orgbravo');
  await form.getByLabel('直播日期').fill('2026-12-01');
  await form.getByLabel('开播时刻').fill('23:30');
  await form.getByLabel('结束时刻').fill('01:00');
  await form.getByLabel('投放户 1 ID').fill(ids.orgalpha);
  await form.getByRole('button',{name:'保存场次'}).click();
  await form.locator('.dialog-error:visible').waitFor();
  assert.equal((await (await fetch(app.url+'/company/orgbravo/api/plans')).json()).plans.length,0);
  await form.getByLabel('投放户 1 ID').fill(ids.orgbravo);
  const saved=page.waitForResponse(r=>r.request().method()==='POST' && r.url()===app.url+'/company/orgbravo/api/plans');
  await form.getByRole('button',{name:'保存场次'}).click();
  const saveResponse=await saved;
  assert.equal(saveResponse.request().postDataJSON().capturePolicy,'scheduled');
  const {plan}=await saveResponse.json();
  assert.deepEqual(plan.accountIds,[ids.orgbravo]);
  assert.equal(plan.autoCollect,true);
  assert.equal(plan.capturePolicy,'scheduled');
  assert.equal(Date.parse(plan.endsAt)-Date.parse(plan.startsAt),90*60_000);
  await page.goto(app.url+'/#live-plans/'+plan.id);
  await page.getByRole('heading',{name:'企业乙排期',exact:true}).waitFor();
  assert.equal(new URL(page.url()).pathname,'/company/orgbravo/');
  await post('orgalpha','plans',{...plan,company:'orgalpha',anchor:'企业甲排期',accountIds:[ids.orgalpha],capturePolicy:'enabledAds'});
  const legacy=await (await fetch(app.url+'/company/orgalpha/api/plans/'+plan.id)).json();
  assert.equal(legacy.plan.capturePolicy,'enabledAds');
  await page.goto(app.url+'/#live-plans/'+plan.id);
  await page.locator('.live-feedback').getByRole('link',{name:'企业甲',exact:true}).waitFor();
  assert.equal(await page.locator('.live-feedback a').count(),2);
  await page.goto(app.url+'/#live-plans');
  for (const [owner,name] of [['orgbravo','企业乙排期'],['orgalpha','企业甲排期']]) {
    await page.getByRole('link',{name:name+'的大屏详情'}).click();
    await page.getByRole('heading',{name,exact:true}).waitFor();
    assert.equal(new URL(page.url()).pathname,'/company/'+owner+'/');
    assert.equal(detailRequests.at(-1),'/company/'+owner+'/api/live-plans/'+plan.id);
    const wallUrl=app.url+'/company/'+owner+'/?source=api#live-plans/'+plan.id;
    await page.goto(wallUrl+'/accounts');
    await page.waitForURL(wallUrl);
    await page.getByRole('heading',{name,exact:true}).waitFor();
    await page.reload();
    await page.getByRole('heading',{name,exact:true}).waitFor();
    assert.equal(detailRequests.at(-1),'/company/'+owner+'/api/live-plans/'+plan.id);
    await page.getByRole('link',{name:'直播投流台',exact:true}).last().click();
  }
  await page.goto(app.url+'/#api-reports');
  await page.getByLabel('授权广告账户').selectOption(ids.orgbravo);
  await page.getByRole('button',{name:'进入 AI 投手'}).click();
  const dialog=page.getByRole('dialog');
  assert.equal(await dialog.getByLabel('投放账户 ID').inputValue(),ids.orgbravo);
  assert.equal(await dialog.getByLabel('账户归属').inputValue(),'orgbravo');
  await dialog.getByLabel('主播名称').fill('企业乙历史');
  await dialog.getByLabel('经营目标',{exact:true}).fill('观察');
  await dialog.getByRole('button',{name:'开始监控'}).click();
  await dialog.waitFor({state:'hidden'});
  await post('orgalpha','start',{anchor:'企业甲历史',accountId:ids.orgalpha,goal:'观察',sampleSource:'api',
    mode:'observe',projectIds:[],allowEnable:false,allowPause:false,intervalSec:60,timeZone:'Asia/Shanghai'});
  await page.goto(app.url+'/#history');
  for (const [owner,name] of [['orgbravo','企业乙历史'],['orgalpha','企业甲历史']]) {
    await page.getByRole('row').filter({hasText:name}).getByRole('button',{name:'查看场次'}).click();
    await page.getByRole('heading',{level:1,name:'投放总览'}).waitFor();
    await page.locator('.heading p').filter({hasText:ids[owner]}).waitFor();
    const url=new URL(page.url());
    assert.equal(url.pathname,'/company/'+owner+'/');
    assert.ok(url.searchParams.get('sessionId'));
    await page.getByRole('link',{name:'场次历史',exact:true}).click();
  }
  assert.equal(unexpected.mock.callCount(),0);
});
