import assert from 'node:assert/strict';
import test from 'node:test';
import {browserSkip, dashboardBrowserFixture} from './helpers/dashboard-browser-fixture.mjs';

test('兼容已有 API 场次，后台轮次、投手问答、收场复盘共享已授权户的真实采样路径', {
  skip:browserSkip,timeout:35_000,
},async t=>{
  const accountId='90071992547409941',adId='90071992547409942',materialId='90071992547409943';
  const account={spendFen:10525,impressions:801,clicks:31,conversions:5};
  const labels={ad:'验收广告 A',material:'验收素材 B'};
  const objects={ad:{id:adId,name:labels.ad,spendFen:6025,impressions:400,clicks:18,conversions:3},
    material:{id:materialId,name:labels.material,spendFen:3010,impressions:200,clicks:10,conversions:1}};
  const report={
    listReportAccounts:async()=>({advertisers:[{advertiserId:accountId,name:'验收户'}]}),
    readReportRange:t.mock.fn(async(advertiserId,startDate,endDate,{edition})=>({
      source:'oceanengine-api',advertiserId,startDate,endDate,edition,dataTopic:edition==='standard'?'STD_BASIC_DATA':'BASIC_DATA',days:[{date:startDate,...account}],totals:account,
    })),
    readReportDetails:t.mock.fn(async({advertiserId,startDate,endDate,level,page,edition})=>({
      source:'oceanengine-api',advertiserId,startDate,endDate,level,page,pageSize:20,total:1,
      dataTopic:(edition==='standard'?'STD_':'')+(level==='ad'?'BASIC_DATA':'MATERIAL_DATA'),idField:level+'_id',sortField:'stat_cost',
      idLabel:level==='ad'?'广告ID':'素材ID',rows:[objects[level]],
    })),
  };
  const analysisText='本轮广告报表有三次平台转化，建议复核。';
  const answer='本次素材报表录得一次平台转化。',reviewText='本场账户日报共五次平台转化。';
  const ai={
    status:async()=>({connected:true,sharing:true,pending:false}),
    cachedModels:async()=>['workflow-model'],models:async()=>['workflow-model'],
    modelEfforts:()=>({'workflow-model':['low']}),close(){},
    analyze:t.mock.fn(async({input})=>{
      const data=JSON.parse(input);
      if (data.question) return {answer};
      if (data.current) return {summary:analysisText,decisions:[{edition:'marketing',projectId:adId,action:'pause',reason:'待投手核对'}]};
      return {summary:reviewText,gaps:[],nextPlan:[],findings:[{text:reviewText,
        evidenceIds:[data.evidence.find(row=>row.evidenceId.startsWith('round:')).evidenceId]}]};
    }),
  };
  const external=t.mock.fn(()=>{throw new Error('误调用了广告执行器、外部账本或另一家公司');});
  const fixture=await dashboardBrowserFixture(t,'ocean-workflow-');
  const app=await fixture.start({worker:true,ai,
    reportClients:{orgalpha:report,orgbravo:{listReportAccounts:external,readReportRange:external,readReportDetails:external}},
    ledger:{configure:external,record:external,closing:external,end:external,proof:external,knowledge:external},
    platform:{capture:external,verifyStopped:external,setEnabled:external}});
  const companyUrl=app.url+'/company/orgalpha';
  const {csrf}=await (await fetch(companyUrl+'/api/state')).json();
  const settings=await fetch(companyUrl+'/api/settings',{method:'POST',
    headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
    body:JSON.stringify({model:'workflow-model',reasoningEffort:'low'})});
  assert.equal(settings.status,200,await settings.text());

  const page=await fixture.openPage({viewport:{width:1440,height:960}});
  page.setDefaultTimeout(9000);
  // This is an existing API-only client. The current UI starts dual-source sessions.
  const start=await fetch(companyUrl+'/api/start',{method:'POST',
    headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
    body:JSON.stringify({anchor:'流程验收',accountId,goal:'比较广告与素材平台转化',sampleSource:'api',
      timeZone:'Asia/Shanghai',intervalSec:180,mode:'suggest',backgroundConsent:true,reviewConsent:true,
      projectIds:[],allowEnable:false,allowPause:false})});
  assert.equal(start.status,200,await start.text());
  await page.goto(companyUrl+'/?source=api#projects');
  const dialog=page.getByRole('dialog');
  await page.getByText(labels.ad,{exact:false}).first().waitFor();
  await page.getByText(labels.material,{exact:false}).first().waitFor();
  await page.getByRole('link',{name:'判断与操作'}).click();
  await page.getByText(analysisText,{exact:true}).waitFor();
  const state=await (await fetch(companyUrl+'/api/state')).json();
  assert.equal(state.session.sampleSource,'api');assert.equal(state.session.reportEdition,'both');
  assert.notEqual(state.session.aiOff,true);
  assert.deepEqual(state.actions,[]);
  const round=state.rounds[0];
  assert.equal(round.collectionStatus,'ok');assert.equal(round.paid,null);
  const day=round.statDate;
  assert.deepEqual(report.readReportRange.mock.calls[0].arguments.slice(0,3),[accountId,day,day]);
  for (const edition of ['standard','marketing']) {
    assert.deepEqual(report.readReportDetails.mock.calls.map(c=>c.arguments[0]).filter(q=>q.edition===edition),
      ['ad','material'].map(level=>({advertiserId:accountId,startDate:day,endDate:day,edition,level,page:1})));
  }
  const analysis=JSON.parse(ai.analyze.mock.calls[0].arguments[0].input).current;
  assert.equal(analysis.source,'oceanengine-api');assert.equal(analysis.conversions,null);
  assert.deepEqual(Object.keys(analysis.editionReports),['standard','marketing']);
  const scoped=analysis.editionReports.marketing;
  assert.equal(scoped.dailyDataTopic,'BASIC_DATA');
  assert.deepEqual(scoped.totals,account);
  for (const level of ['ad','material']) {
    const {name,...metrics}=objects[level];
    assert.deepEqual(scoped.apiReports[level].rows,[metrics]);assert.equal(scoped.apiReports[level].complete,true);
  }
  await page.getByRole('button',{name:'与本场 AI 投手对话'}).click();
  await dialog.getByRole('textbox').fill('素材报表有几次转化？');
  await dialog.getByRole('button',{name:'发送给投手'}).click();
  await dialog.getByText(answer,{exact:true}).waitFor();
  const {facts}=JSON.parse(ai.analyze.mock.calls[1].arguments[0].input);
  assert.equal(facts.sampleSource,'api');assert.equal(facts.hasComparableWindow,false);
  assert.equal(facts.latestDecision.roundId,round.id);
  assert.deepEqual(facts.rounds[0].data,analysis);
  await dialog.getByRole('button',{name:'关闭弹窗'}).click();

  await page.getByRole('button',{name:'场次控制',exact:true}).first().click();
  await dialog.getByRole('button',{name:'结束监控',exact:true}).click();
  await dialog.getByRole('button',{name:'结束监控',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  await page.getByRole('link',{name:'判断与操作'}).click();
  await page.getByText(reviewText,{exact:true}).first().waitFor();
  const closed=await (await fetch(companyUrl+'/api/state')).json();
  assert.equal(closed.session.status,'stopped');assert.equal(closed.aiReview.status,'done');
  assert.notEqual(closed.session.aiOff,true);
  assert.deepEqual(closed.actions,[]);assert.equal(external.mock.callCount(),0);
  assert.equal(ai.analyze.mock.callCount(),3);
  for (const {arguments:[request]} of ai.analyze.mock.calls) {
    assert.equal(request.model,'workflow-model');assert.equal(request.reasoningEffort,'low');
  }
  const review=JSON.parse(ai.analyze.mock.calls[2].arguments[0].input);
  const evidence=review.evidence.find(row=>row.evidenceId==='round:'+round.id);
  assert.match(review.coverage,/API/u);assert.equal(evidence.day,day);
  for (const edition of ['standard','marketing']) assert.deepEqual(evidence.editionReports[edition].totals,account);
  assert.equal(evidence.conversions,null);
  assert.equal(evidence.editionReports.marketing.dailyDataTopic,'BASIC_DATA');
  assert.equal(evidence.editionReports.marketing.apiReports.ad.total,1);
  assert.equal(evidence.editionReports.standard.apiReports.material.total,1);
});
