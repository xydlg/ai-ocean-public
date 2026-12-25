import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {browserSkip, dashboardBrowserFixture} from './helpers/dashboard-browser-fixture.mjs';

test('只读总览无查询动作，项目与素材按公司、户号和北京时间打开报表', {
  skip:browserSkip,timeout:60_000,
},async t=>{
  const accounts={orgbravo:'90071992547409921',orgalpha:'90071992547409922'};
  const reportDay='2024-03-01';
  const totals={spendFen:1234,impressions:80,clicks:16,conversions:2};
  const reportClients=Object.fromEntries(Object.entries(accounts).map(([company,advertiserId])=>[company,{
    listReportAccounts:async()=>({advertisers:[{advertiserId,name:null}]}),
    readReportRange:async(advertiserId,startDate,endDate)=>({
      source:'oceanengine-api',advertiserId,startDate,endDate,days:[{date:startDate,...totals}],totals,
    }),
    readReportDetails:async({advertiserId,startDate,endDate,level,page,edition})=>({
      source:'oceanengine-api',advertiserId,startDate,endDate,level,page,pageSize:20,total:level==='material' && edition==='marketing'?0:1,
      dataTopic:(edition==='standard'?'STD_':'')+(level==='ad'?'BASIC_DATA':'MATERIAL_DATA'),
      idField:level+'_id',idLabel:level==='ad'?'广告ID':'素材ID',sortField:'stat_cost',
      rows:level==='material' && edition==='marketing'?[]:[{id:'111',name:level+'-'+advertiserId,...totals}],
    }),
  }]));
  const external=t.mock.fn(()=>{throw new Error('场次查询意外调用了浏览器投放执行器');});
  const fixture=await dashboardBrowserFixture(t,'ocean-context-report-');
  const app=await fixture.start({reportClients,
    platform:{capture:external,setEnabled:external,verifyStopped:external}});
  for (const [company,accountId] of Object.entries(accounts)) {
    const companyUrl=app.url+'/company/'+company;
    const {csrf}=await (await fetch(companyUrl+'/api/state')).json();
    const response=await fetch(companyUrl+'/api/start',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
      body:JSON.stringify({anchor:'观察场次',goal:'跟踪消耗',accountId,mode:'observe',sampleSource:company==='orgbravo'?'browser':'api',
        timeZone:'Asia/Shanghai',intervalSec:60,projectIds:[],allowEnable:false,allowPause:false})});
    assert.equal(response.status,200,await response.text());
  }

  const page=await fixture.openPage({viewport:{width:1400,height:920},timezoneId:'America/Los_Angeles'});
  page.setDefaultTimeout(15_000);
  await page.clock.setFixedTime(new Date('2024-03-01T00:30:00+08:00'));
  const reports=[],writes=[];
  page.on('request',request=>{
    const url=new URL(request.url());
    if (url.origin!==app.url) return;
    if (url.pathname.startsWith('/api/reports/')) reports.push({path:url.pathname,...Object.fromEntries(url.searchParams)});
    if (request.method()!=='GET') writes.push([request.method(),url.pathname]);
  });
  const dialog=page.getByRole('dialog');
  const openReport=page.getByRole('button',{name:'API 取数',exact:true});
  const idleReport=dialog.locator('[data-report-result][aria-busy="false"]');
  const workspace=page.getByLabel('查看场次');
  const selectedWorkspace=company=>workspace.locator('option:checked').filter({hasText:accounts[company]});
  async function closeReport() {
    await idleReport.waitFor({state:'attached'});
    await dialog.getByRole('button',{name:'关闭弹窗'}).click();
    await dialog.waitFor({state:'hidden'});
    await page.locator('#dialog-body [data-context-report]').waitFor({state:'detached'});
  }
  async function openSessionReport(company) {
    await page.goto(app.url+'/company/'+company+'/#overview',{waitUntil:'domcontentloaded'});
    await page.getByRole('heading',{name:'投放总览'}).waitFor();
    assert.equal(await openReport.count(),0);
    await page.locator('#navigation a[href="#projects"]').click();
    await openReport.click();
    await dialog.waitFor();
    for (const key of ['standard','marketing']) await dialog.locator('[data-edition="'+key+'"]').getByText('ad-'+accounts[company],{exact:false}).waitFor();
    await dialog.getByLabel('报表类型').selectOption('daily');
    await dialog.getByRole('button',{name:'查询报表'}).click();
    for (const key of ['standard','marketing']) await dialog.locator('[data-edition="'+key+'"]').getByRole('table',{name:'逐日账户指标'}).waitFor();
    assert.match(await dialog.locator('[data-report-result]').innerText(),new RegExp(accounts[company]));
    assert.equal(await dialog.locator('[name="startDate"]').inputValue(),reportDay);
    assert.equal(await dialog.locator('[name="endDate"]').inputValue(),reportDay);
  }
  await openSessionReport('orgbravo');
  assert.equal(await dialog.getByLabel('投放版本').count(),0);
  for (const level of ['ad','material']) {
    await dialog.getByLabel('报表类型').selectOption(level);
    await dialog.getByRole('button',{name:'查询报表'}).click();
    for (const edition of ['standard','marketing']) {
      const expect=level==='material' && edition==='marketing'?'平台未返回所选日期的素材明细':level+'-'+accounts.orgbravo;
      await dialog.locator('[data-edition="'+edition+'"]').getByText(expect,{exact:false}).waitFor();
    }
  }
  await closeReport();
  await openSessionReport('orgalpha');
  assert.equal((await dialog.innerText()).includes(accounts.orgbravo),false);
  await closeReport();

  await selectedWorkspace('orgalpha').waitFor({state:'attached'});
  // Deliver a real state refresh between the press and release while the
  // operator reopens the report on the same screen.
  const stateUrl=app.url+'/company/orgalpha/api/state';
  const refresh=Promise.withResolvers();
  t.after(()=>refresh.resolve());
  await page.route(stateUrl,async route=>{
    const response=await route.fetch();
    const state=await response.json();
    await refresh.promise;
    await route.fulfill({response,json:{...state,session:{...state.session,anchor:'最新场次'}}});
  },{times:1});
  await Promise.all([
    page.waitForRequest(stateUrl),
    page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange'))),
  ]);
  await openReport.scrollIntoViewIfNeeded();
  const box=await openReport.boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  await page.mouse.down();
  try {
    refresh.resolve();
    await page.locator('#page .heading').getByText(/最新场次/u).waitFor();
  } finally {
    await page.mouse.up();
  }
  try {
    await dialog.waitFor();
    for (const key of ['standard','marketing']) await dialog.locator('[data-edition="'+key+'"]').getByText('ad-'+accounts.orgalpha,{exact:false}).waitFor();
  } catch (error) {
    t.diagnostic(JSON.stringify({url:page.url(),open:await dialog.isVisible(),reports,
      view:await page.locator('[data-context-report]').allTextContents()}));
    throw error;
  }
  assert.equal(await dialog.count(),1);
  assert.equal(await dialog.getByLabel('场次投放户').inputValue(),accounts.orgalpha);
  const daily=company=>({path:'/api/reports/'+company+'/daily',advertiserId:accounts[company],startDate:reportDay,endDate:reportDay});
  const details=(company,level)=>({...daily(company),path:'/api/reports/'+company+'/details',page:'1',level});
  const queries=[details('orgbravo','ad'),daily('orgbravo'),details('orgbravo','ad'),details('orgbravo','material'),
    details('orgalpha','ad'),daily('orgalpha'),details('orgalpha','ad')];
  assert.deepEqual(reports,queries.flatMap(query=>['standard','marketing'].map(edition=>({...query,edition}))));
  await idleReport.waitFor({state:'attached'});
  await page.route('**/api/reports/orgalpha/details?*',route=>route.fulfill({
    status:403,json:{error:'当前公司没有该广告户的报表权限'},
  }));
  const [denied]=await Promise.all([
    page.waitForResponse(response=>{
      const url=new URL(response.url());
      return url.origin===app.url && url.pathname==='/api/reports/orgalpha/details' &&
        url.searchParams.get('advertiserId')===accounts.orgalpha && url.searchParams.get('level')==='ad';
    }),
    dialog.getByRole('button',{name:'查询报表'}).click(),
  ]);
  assert.equal(denied.status(),403);
  await dialog.locator('[data-report-status]').filter({hasText:'当前公司没有该广告户的报表权限'}).waitFor();
  assert.equal(await dialog.locator('[data-edition]').count(),0);

  await closeReport();
  await selectedWorkspace('orgalpha').waitFor({state:'attached'});
  const prior=reports.length;
  await openReport.scrollIntoViewIfNeeded();
  const oldReport=await openReport.elementHandle();
  const oldBox=await oldReport.boundingBox();
  assert.ok(oldBox);
  const orgbravo=workspace.locator('option').filter({hasText:accounts.orgbravo});
  await page.mouse.move(oldBox.x+oldBox.width/2,oldBox.y+oldBox.height/2);
  await page.mouse.down();
  try {
    await workspace.selectOption(await orgbravo.getAttribute('value'));
    await page.waitForURL(url=>url.pathname==='/company/orgbravo/' && url.hash==='#projects');
    await selectedWorkspace('orgbravo').waitFor({state:'attached'});
    await openReport.waitFor();
  } finally {
    await page.mouse.up();
  }
  assert.equal(await oldReport.evaluate(button=>button.isConnected),false);
  assert.equal(await dialog.count(),0);
  assert.deepEqual(reports.slice(prior),[]);
  await openReport.press('Enter');
  await dialog.waitFor();
  assert.equal(await dialog.getByLabel('场次投放户').inputValue(),accounts.orgbravo);
  for (const key of ['standard','marketing']) await dialog.locator('[data-edition="'+key+'"]').getByText('ad-'+accounts.orgbravo,{exact:false}).waitFor();
  assert.deepEqual(reports.slice(prior),['standard','marketing'].map(edition=>({...details('orgbravo','ad'),edition})));
  assert.deepEqual(writes,[]);
  assert.equal(external.mock.callCount(),0);
});

test('两版报表独立展示与分页，场次显示筛选不改变双版查询，旧轮次保留原始口径', {
  skip:browserSkip,timeout:30_000,
},async t=>{
  const fixture=await dashboardBrowserFixture(t,'ocean-editions-ui-');
  const accountId='90071992547409931',sessionId='desk-'+randomUUID();
  const totals={spendFen:3101,impressions:201,clicks:22,conversions:3};
  const session={id:sessionId,anchor:'双版直播间',goal:'核对报表',accountId,timeZone:'Asia/Shanghai',
    mode:'suggest',sampleSource:'api',reportEdition:'both',status:'running',intervalSec:180,projectIds:[]};
  const row=(edition,level,id)=>({id:String(id),name:edition+'-'+level+'-'+id,...totals});
  function report(edition,level,page,all=21) {
    const length=Math.min(20,all-(page-1)*20);
    return {dataTopic:(edition==='standard'?'STD_':'')+(level==='ad'?'BASIC_DATA':'MATERIAL_DATA'),
      idField:level+'_id',idLabel:level+' ID',sortField:'stat_cost',page,pageSize:20,total:all,
      rows:Array.from({length},(_,i)=>row(edition,level,(page-1)*20+i+1))};
  }
  const views={standard:{status:'ok',totals,errors:{},apiReports:{ad:report('standard','ad',1,1),material:report('standard','material',1,1)}},
    marketing:{status:'partial',totals:{...totals,spendFen:5202},errors:{material:'素材读取失败'},apiReports:{ad:report('marketing','ad',1,1)}}};
  const round={id:'round-both',at:Date.now(),sampledAt:Date.now(),source:'oceanengine-api',statDate:'2026-12-03',
    reportEdition:'both',collectionStatus:'partial',projects:[],editionReports:views};
  const legacy={id:'old-round',at:round.at-60_000,source:'oceanengine-api',statDate:round.statDate,
    reportEdition:'standard',collectionStatus:'ok',projects:[],...totals,apiReports:{ad:report('old','ad',1,1),material:report('old','material',1,1)}};
  const app=await fixture.start({reportClients:{}});
  const page=await fixture.openPage({viewport:{width:1380,height:900}});
  const requests=[],writes=[];
  await page.route('**/api/**',async route=>{
    const req=route.request(),url=new URL(req.url()),query=Object.fromEntries(url.searchParams);
    const reply=value=>route.fulfill({json:value});
    const path=url.pathname;
    if (req.method()!=='GET') writes.push([req.method(),path]);
    if (path==='/api/reports/orgbravo/accounts') return reply({advertisers:[{advertiserId:accountId,name:'授权账户'}]});
    if (path.startsWith('/api/reports/orgbravo/')) {
      requests.push(query);
      if (path.endsWith('/daily')) {
        if (query.edition==='marketing') return route.fulfill({status:502,json:{error:'测试版别暂不可用'}});
        return reply({...query,days:[{date:query.startDate,...totals}],totals});
      }
      return reply({...query,...report(query.edition,query.level,Number(query.page))});
    }
    if (path==='/company/orgbravo/api/state') return reply({sessions:[session],session,
      rounds:[round,legacy],decisions:[],actions:[],connection:{connected:true,sharing:true},
      settings:{model:'test'},models:['test'],modelEfforts:{test:['low']},csrf:'test'});
    if (path==='/company/orgbravo/api/round' && query.id===legacy.id) return reply(legacy);
    return route.fulfill({status:404,json:{error:'未预期的接口'}});
  });
  await page.goto(app.url+'/company/orgbravo/#api-reports');
  const edition=page.getByRole('combobox',{name:'投放版本',exact:true});
  assert.equal(await edition.count(),0);
  await page.getByRole('button',{name:'查询报表'}).click();
  const panel=key=>page.locator('[data-edition="'+key+'"]');
  await panel('standard').getByRole('table',{name:'逐日账户指标'}).waitFor();
  await panel('marketing').getByText(/测试版别暂不可用/u).waitFor();
  assert.equal(await panel('standard').getByRole('heading',{name:'智擎版',exact:true}).count(),1);
  assert.equal(await panel('marketing').getByRole('heading',{name:'标准版',exact:true}).count(),1);
  assert.deepEqual(requests.map(q=>q.edition),['standard','marketing']);
  await page.getByLabel('报表类型').selectOption('ad');
  await page.getByRole('button',{name:'查询报表'}).click();
  await panel('marketing').getByText('marketing-ad-1',{exact:false}).first().waitFor();
  await panel('standard').getByRole('button',{name:'下一页'}).click();
  await panel('standard').getByText('standard-ad-21',{exact:false}).waitFor();
  assert.equal(await panel('marketing').getByText('第 1 页',{exact:false}).isVisible(),true);
  assert.deepEqual(requests.slice(2).map(({edition,page})=>[edition,page]),[['standard','1'],['marketing','1'],['standard','2']]);
  await page.getByRole('button',{name:'进入 AI 投手'}).click();
  const dialog=page.getByRole('dialog');
  // The account already has an API-only session created by an older client.
  // Entering it from reports must preserve the saved rounds and open no new session.
  await page.waitForURL(url=>url.hash==='#activity' && url.searchParams.get('sessionId')===sessionId);
  assert.equal(await dialog.isVisible(),false);
  assert.equal(await page.locator('[data-ui="session-report"]').count(),0);
  await page.locator('#navigation a[href="#projects"]').click();
  await page.getByText('standard-ad-1',{exact:false}).first().waitFor();
  await page.getByText('marketing-ad-1',{exact:false}).first().waitFor();
  await page.getByText('素材读取失败',{exact:true}).waitFor();
  await page.getByLabel('显示版本').selectOption('marketing');
  assert.equal(await page.getByText('standard-ad-1',{exact:false}).count(),0);
  assert.equal(await page.getByText('marketing-ad-1',{exact:false}).isVisible(),true);
  await page.locator('[data-ui="session-report"]').click();
  await dialog.locator('[data-edition="standard"]').getByText('standard-ad-1',{exact:false}).first().waitFor();
  const before=requests.length;
  await dialog.getByLabel('报表类型').selectOption('daily');
  await dialog.getByRole('button',{name:'查询报表'}).click();
  await dialog.getByRole('table',{name:'逐日账户指标'}).waitFor();
  await dialog.getByText(/测试版别暂不可用/u).waitFor();
  assert.deepEqual(requests.slice(before).map(q=>q.edition),['standard','marketing']);
  await dialog.getByRole('button',{name:'关闭弹窗'}).click();
  await page.getByRole('link',{name:'判断与操作',exact:true}).click();
  await page.getByRole('button',{name:'场次控制',exact:true}).first().click();
  assert.equal(await dialog.getByLabel('后台采样版本').count(),0);
  await dialog.getByRole('button',{name:'关闭弹窗'}).click();
  await page.locator('#navigation a[href="#projects"]').click();
  await page.getByLabel('显示版本').selectOption('both');
  await page.getByLabel('采样轮次').selectOption(legacy.id);
  await page.getByText('old-ad-1',{exact:false}).waitFor();
  await page.getByRole('heading',{name:'标准版 · 历史账户日报'}).waitFor();
  assert.equal(await page.getByText('marketing-ad-1',{exact:false}).count(),0);
  assert.deepEqual(writes,[]);
});

test('全局报表按账户归属查询两版，冲突户禁用，刷新目录后保留可核实的一方', {
  skip:browserSkip,timeout:25_000,
},async t=>{
  const fixture=await dashboardBrowserFixture(t,'ocean-global-reports-');
  const accounts={orgalpha:'101',orgbravo:'202'},conflict='303',calls=[];
  const totals={spendFen:200,impressions:12,clicks:2,conversions:0};
  const reportClients=Object.fromEntries(Object.entries(accounts).map(([company,id])=>[company,{
    listReportAccounts:async()=>({advertisers:[id,conflict].map(advertiserId=>({advertiserId,name:'同名账户'}))}),
    readReportRange:async(advertiserId,startDate,endDate,{edition})=>{
      calls.push([company,advertiserId,edition]);
      assert.equal(advertiserId,id);
      return {advertiserId,startDate,endDate,days:[{date:startDate,...totals}],totals};
    },
  }]));
  const app=await fixture.start({reportClients});
  const page=await fixture.openPage();
  page.setDefaultTimeout(6_000);
  await page.goto(app.url+'/#api-reports');
  const form=page.locator('#report-query'),select=form.getByLabel('授权广告账户');
  await select.locator('option[value="303"]').waitFor({state:'attached'});
  assert.equal(await select.locator('option[value="303"]:disabled').count(),1);
  const run=async(company,id)=>{
    await select.selectOption(id);
    assert.equal(await select.locator('option:checked').getAttribute('data-company'),company);
    const index=calls.length;
    await form.getByRole('button',{name:'查询报表'}).click();
    for (const edition of ['standard','marketing']) await page.locator('[data-edition="'+edition+'"]').getByRole('table',{name:'逐日账户指标'}).waitFor();
    assert.deepEqual(calls.slice(index).sort(),[[company,id,'marketing'],[company,id,'standard']]);
  };
  for (const [company,id] of Object.entries(accounts)) await run(company,id);
  const materialReads=[];
  await page.route('**/api/reports/*/details?*',route=>{
    const query=Object.fromEntries(new URL(route.request().url()).searchParams);
    if (query.level==='ad') {
      const marketing=query.edition==='marketing';
      return route.fulfill({json:{...query,page:1,pageSize:20,total:1,dataTopic:marketing?'BASIC_DATA':'STD_BASIC_DATA',
        idField:marketing?'cdp_promotion_id':'cdp_project_id',idLabel:marketing?'单元ID':'项目ID',sortField:'stat_cost',
        rows:[{id:'111',name:'相同编号',...totals}]}});
    }
    materialReads.push(query);
    return route.fulfill({json:{...query,page:1,pageSize:20,total:1,
      dataTopic:'MATERIAL_DATA',idField:'material_id',idLabel:'素材ID',sortField:'stat_cost',parentField:'cdp_promotion_id',
      rows:[{id:'918',name:'同一视频',promotionId:query.promotionId==='111'?'111':'错户',...totals}]}});
  });
  await form.getByLabel('报表类型').selectOption('ad');
  await form.getByRole('button',{name:'查询报表'}).click();
  const drill=page.getByRole('button',{name:'查看单元素材'});
  await drill.waitFor();
  assert.equal(await page.locator('[data-edition="standard"]').getByRole('button',{name:'查看单元素材'}).count(),0);
  await drill.click();
  const parent=form.getByLabel('标准版单元 ID');
  assert.equal(await parent.inputValue(),'111');
  await page.locator('[data-edition="marketing"]').getByText('同一视频',{exact:false}).waitFor();
  assert.equal(await page.locator('[data-edition="standard"]').count(),0);
  await parent.fill('222');
  await form.getByRole('button',{name:'查询报表'}).click();
  await page.getByText(/无法核实素材的单元归属/u).waitFor();
  assert.equal(await page.getByText('同一视频',{exact:false}).count(),0);
  assert.deepEqual(materialReads.map(q=>[q.advertiserId,q.edition,q.level,q.promotionId]),
    [[accounts.orgbravo,'marketing','material','111'],[accounts.orgbravo,'marketing','material','222']]);
  await select.selectOption(accounts.orgalpha);
  assert.equal(await parent.inputValue(),'');
  await select.selectOption(accounts.orgbravo);
  await form.getByLabel('报表类型').selectOption('ad');
  await form.getByLabel('开始日期').fill('2026-11-01');
  await form.getByLabel('结束日期').fill('2026-11-04');
  await page.evaluate(()=>{location.hash='new-delivery';});
  await form.waitFor({state:'detached'});
  await page.evaluate(()=>{location.hash='api-reports';});
  await select.locator('option[value="202"]:checked').waitFor({state:'attached'});
  assert.equal(await form.getByLabel('报表类型').inputValue(),'ad');
  assert.equal(await form.getByLabel('开始日期').inputValue(),'2026-11-01');
  assert.equal(await form.getByLabel('结束日期').inputValue(),'2026-11-04');
  assert.equal(await form.getByLabel('每 60 秒自动刷新').isChecked(),false);
  await form.getByLabel('报表类型').selectOption('daily');
  await page.route('**/api/reports/orgalpha/accounts',route=>route.fulfill({status:503,json:{error:'目录暂时不可用'}}));
  await form.getByRole('button',{name:'刷新账户列表'}).click();
  await form.locator('[data-account-status]').getByText(/企业甲账户目录读取失败.*目录暂时不可用/u).waitFor();
  assert.equal(await select.locator('option[value="101"]').count(),0);
  assert.equal(await select.locator('option[value="303"]:disabled').count(),1);
  assert.equal(await page.locator('[data-report-result]').innerText(),'');
  await run('orgbravo',accounts.orgbravo);
  await page.route('**/api/reports/orgbravo/accounts',route=>route.fulfill({status:503,json:{error:'目录暂时不可用'}}));
  await form.getByRole('button',{name:'刷新账户列表'}).click();
  await form.locator('[data-account-status]').getByText(/企业乙账户目录读取失败/u).waitFor();
  assert.equal(await form.getByRole('button',{name:'查询报表'}).isDisabled(),true);
});

test('双版自动刷新遵守 Retry-After 并从 502 恢复，报表撤权清空两版并丢弃晚到应答', {
  skip:browserSkip,timeout:25_000,
},async t=>{
  const late=Promise.withResolvers();
  const fixture=await dashboardBrowserFixture(t,'ocean-report-retry-',{beforeCleanup:()=>late.resolve()});
  const app=await fixture.start({reportClients:{}});
  const page=await fixture.openPage(undefined,{});
  await page.clock.install({time:new Date('2026-12-03T08:00:00Z')});
  await page.clock.pauseAt(new Date('2026-12-03T08:01:00Z'));
  const attempts={standard:0,marketing:0};
  await page.route('**/api/reports/orgalpha/accounts',route=>route.fulfill({json:{advertisers:[{advertiserId:'111',name:'验收户'}]}}));
  await page.route('**/api/reports/orgalpha/daily?*',async route=>{
    const query=Object.fromEntries(new URL(route.request().url()).searchParams);
    const edition=query.edition,n=++attempts[edition];
    if (edition==='standard' && n===2) return route.fulfill({status:429,headers:{'Retry-After':'180'},json:{error:'频控'}});
    if (edition==='marketing' && n===3) return route.fulfill({status:502,json:{error:'临时上游故障'}});
    if (n===5 && edition==='standard') return route.fulfill({status:503,json:{error:'读取凭据已撤回',fatalAuth:true}});
    if (n===5 && edition==='marketing') await late.promise;
    const totals={spendFen:100*n,impressions:10,clicks:1,conversions:n};
    await route.fulfill({json:{...query,days:[{date:query.startDate,...totals}],totals}}).catch(error=>{
      if (n!==5) throw error;
    });
  });
  await page.goto(app.url+'/company/orgalpha/#api-reports');
  const auto=page.getByRole('checkbox',{name:'每 60 秒自动刷新'});
  const status=page.locator('[data-report-status]');
  const output=page.locator('[data-report-result]');
  const result=edition=>output.locator('[data-edition="'+edition+'"] [data-edition-result]');
  await auto.check();
  await status.getByText(/自动刷新中/u).waitFor();
  const first=await result('standard').innerText();
  await page.clock.fastForward(60_000);
  await status.getByText(/自动重试/u).waitFor();
  assert.equal(await auto.isChecked(),true);
  assert.equal(await result('standard').innerText(),first,'保留成功数据及其原始读取时间');
  assert.match(await result('marketing').innerText(),/¥2\.00/u);
  await page.clock.fastForward(179_999);
  assert.deepEqual(attempts,{standard:2,marketing:2});
  await page.clock.fastForward(1);
  await output.getByText(/临时上游故障/u).waitFor();
  assert.match(await result('standard').innerText(),/¥3\.00/u);
  assert.match(await result('marketing').innerText(),/¥2\.00/u);
  assert.equal(await auto.isChecked(),true);
  await page.clock.fastForward(119_999);
  assert.deepEqual(attempts,{standard:3,marketing:3});
  await page.clock.fastForward(1);
  await status.getByText(/自动刷新中/u).waitFor();
  assert.match(await result('marketing').innerText(),/¥4\.00/u);
  await page.clock.fastForward(60_000);
  await status.getByText(/读取凭据已撤回/u).waitFor();
  assert.equal(await auto.isChecked(),false);
  assert.equal(await output.innerText(),'');
  late.resolve();
  await page.clock.fastForward(10*60_000);
  assert.deepEqual(attempts,{standard:5,marketing:5});
  assert.equal(await output.innerText(),'');
});
