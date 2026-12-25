import assert from 'node:assert/strict';
import test from 'node:test';
import {browserSkip, dashboardBrowserFixture} from './helpers/dashboard-browser-fixture.mjs';

test('报表逐日及明细按同窗平台转化计价，日期缺口和零分母留空',{
  skip:browserSkip,timeout:30_000,
},async t=>{
  const accountId='90071992547409931', promotionId='90071992547409933';
  const metrics=(spendFen,conversions)=>({spendFen,conversions,impressions:24,clicks:9,paid:11});
  const day=(date,spendFen,conversions)=>({date:'2024-03-0'+date,...metrics(spendFen,conversions)});
  const daily={
    marketing:[day(1,1001,2),day(2,300,3),day(3,200,0)],
    standard:[day(1,300,3),day(2,0,4),day(3,100,0)],
  };
  const detailRows=[
    {id:promotionId,name:'可计算单元',...metrics(1001,2)},
    {id:'90071992547409934',name:'零转化单元',...metrics(100,0)},
    {id:'90071992547409935',name:'缺消耗单元',...metrics(undefined,12)},
    {id:'90071992547409936',name:'缺转化单元',...metrics(100,undefined)},
    {id:'90071992547409937',name:'保留整分单元',...metrics(Number.MAX_SAFE_INTEGER,1)},
  ];
  const reportClients={orgbravo:{
    listReportAccounts:async()=>({advertisers:[{advertiserId:accountId,name:'报表账户'}]}),
    readReportRange:async(advertiserId,startDate,endDate,{edition})=>{
      const days=daily[edition].filter(row=>row.date>=startDate && row.date<=endDate);
      const totals=Object.fromEntries(['spendFen','conversions','impressions','clicks'].map(key=>
        [key,days.reduce((sum,row)=>sum+row[key],0)]));
      return {source:'oceanengine-api',advertiserId,startDate,endDate,edition,
        dataTopic:edition==='marketing'?'BASIC_DATA':'STD_BASIC_DATA',days,totals};
    },
    readReportDetails:async({advertiserId,startDate,endDate,edition,level,page,promotionId:parentId})=>{
      const scope={source:'oceanengine-api',advertiserId,startDate,endDate,level,page,pageSize:20,sortField:'stat_cost'};
      if (parentId) return {...scope,dataTopic:'MATERIAL_DATA',idField:'material_id',idLabel:'素材 ID',
        promotionId:parentId,parentField:'cdp_promotion_id',total:1,
        rows:[{id:'1',name:'本单元素材',promotionId:parentId,...metrics(1234,4)}]};
      const marketing=edition==='marketing';
      const rows=marketing?detailRows:[{id:'1',name:'智擎项目',...metrics(200,4)}];
      return {...scope,rows,total:rows.length,idField:marketing?'cdp_promotion_id':'cdp_project_id',
        idLabel:marketing?'单元 ID':'项目 ID',dataTopic:marketing?'BASIC_DATA':'STD_BASIC_DATA'};
    },
  }};
  const fixture=await dashboardBrowserFixture(t,'ocean-conversion-cost-');
  const app=await fixture.start({reportClients});
  const page=await fixture.openPage({viewport:{width:1360,height:840}});
  page.setDefaultTimeout(5000);
  const calls=[];
  page.on('request',req=>{
    const url=new URL(req.url());
    if (url.origin===app.url && url.pathname.startsWith('/api/reports/')) {
      calls.push({method:req.method(),...Object.fromEntries(url.searchParams)});
    }
  });
  await page.goto(app.url+'/company/orgbravo/#api-reports');
  const panel=edition=>page.locator(`[data-edition="${edition}"]`);
  const query=()=>page.getByRole('button',{name:'查询报表'}).click();
  const dailyTable=edition=>panel(edition).getByRole('table',{name:'逐日账户指标'});
  const costCell=(table,rowStart)=>table.getByRole('row',{name:new RegExp('^'+rowStart,'u')}).getByRole('cell').last();
  const periodCost=edition=>panel(edition).locator('.overview-metric').filter({hasText:'平台每转化成本'}).locator('strong');
  await page.getByLabel('开始日期').fill('2024-03-01');
  await page.getByLabel('结束日期').fill('2024-03-03');
  await query();
  assert.equal(await dailyTable('marketing').getByRole('columnheader',{name:'平台每转化成本'}).getAttribute('title'),
    '同一报表范围的消耗 ÷ 平台转化数（convert_cnt）');
  assert.equal(await costCell(dailyTable('marketing'),'2024-03-01').innerText(),'¥5.01');
  assert.equal(await costCell(dailyTable('marketing'),'2024-03-03').innerText(),'暂无');
  assert.equal(await costCell(dailyTable('standard'),'2024-03-02').innerText(),'¥0.00');
  assert.equal(await periodCost('marketing').innerText(),'¥3.00');
  assert.equal(await periodCost('standard').innerText(),'¥0.57');

  await page.getByLabel('结束日期').fill('2024-03-04');
  await query();
  assert.equal(await periodCost('marketing').innerText(),'暂无');
  assert.equal(await periodCost('standard').innerText(),'暂无');
  assert.equal(await costCell(dailyTable('marketing'),'2024-03-04').innerText(),'暂无');
  assert.equal(await costCell(dailyTable('marketing'),'2024-03-01').innerText(),'¥5.01');

  await page.getByLabel('开始日期').fill('2024-03-03');
  await page.getByLabel('结束日期').fill('2024-03-03');
  await query();
  assert.equal(await periodCost('marketing').innerText(),'暂无');

  await page.getByLabel('报表类型').selectOption('ad');
  await query();
  const ads=panel('marketing').getByRole('table',{name:'广告明细'});
  assert.equal(await costCell(ads,'可计算单元').innerText(),'¥5.01');
  for (const name of ['零转化单元','缺消耗单元','缺转化单元']) {
    assert.equal(await costCell(ads,name).innerText(),'暂无');
  }
  assert.equal(await costCell(ads,'保留整分单元').innerText(),'¥90,071,992,547,409.91');
  assert.equal(await costCell(panel('standard').getByRole('table',{name:'投放项目明细'}),'智擎项目').innerText(),'¥0.50');

  await ads.getByRole('row',{name:/^可计算单元/u}).getByRole('button',{name:'查看单元素材'}).click();
  assert.equal(await costCell(panel('marketing').getByRole('table',{name:'素材明细'}),'本单元素材').innerText(),'¥3.09');
  assert.equal(await panel('standard').count(),0);
  assert.deepEqual(calls.at(-1),{method:'GET',advertiserId:accountId,startDate:'2024-03-03',endDate:'2024-03-03',
    edition:'marketing',level:'material',page:'1',promotionId});
  assert.ok(calls.every(call=>call.method==='GET'));
});
