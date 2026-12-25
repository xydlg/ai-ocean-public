import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {attachLivePlanRows,enrichLivePlans} from '../src/dashboard/live-metrics.mjs';
import {planCapture} from '../src/dashboard/plan-capture.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {liveAccountRows,livePlanRows,liveTodaySpend,renderLiveWall} from '../src/dashboard/web/live-wall.mjs';

const fields={marketing:['BASIC_DATA','cdp_promotion_id'],standard:['STD_BASIC_DATA','cdp_project_id']};
function report(edition,total,changes={}) {
  const [dataTopic,idField]=fields[edition];
  return {status:total?'ok':'empty',adCount:total,materialCount:300,apiReports:{
    ad:{dataTopic,idField,total,sampledRows:total,complete:true,...changes},
    material:{dataTopic:'MATERIAL_DATA',idField:'material_id',total:300,sampledRows:100,complete:false},
  },totals:{spendFen:100_000,conversions:71}};
}
function point(spendFen,orders,rateFrom=3000,sampledAt=6000) {
  return {spendFen,orders,spendRateFenPerMinute:spendFen===null?null:spendFen/2,rateFrom,sampledAt};
}
function plan(accounts,captures) {
  return {id:'plan',anchor:'主播',startsAt:'2026-12-01T00:00:00Z',endsAt:'2026-12-01T01:00:00Z',status:'live',
    accounts,accountIds:accounts.map(a=>a.accountId),scheduledCapture:{enabled:true,accounts:captures}};
}

const midnight=Date.parse('2026-12-03T16:00:00Z'); // Beijing, December 4
const asOf=midnight+300_000;
const dayGroup=spendFen=>({status:'ok',totals:{spendFen}});
function dayReport(accountId,marketing,standard,readAt=midnight) {
  return {accountId,statDate:'2026-12-04',readAt,status:'ok',reportEdition:'both',editionReports:{
    marketing:dayGroup(marketing),standard:dayGroup(standard),
  }};
}
function dayPlan(accountIds,accounts) {
  return {id:'local',accountIds,status:'live',startsAt:new Date(midnight-60_000).toISOString(),
    endsAt:new Date(asOf+60_000).toISOString(),scheduledCapture:{accounts}};
}

test('今日整户消耗使用北京时间自然日、按户号和版别去重，保留已测零与部分未知',()=>{
  const a=dayReport('001',100,0),b=dayReport('2',200,30),foreign=dayReport('1',5000,5000);
  const p=dayPlan(['001','2','001'],[a,b,foreign]);
  p.aggregationRows={total:{spendFen:8888},marketing:{spendFen:4444},standard:{spendFen:4444}};
  assert.deepEqual(liveTodaySpend(p,asOf),{total:330,marketing:300,standard:30});
  a.editionReports.marketing={status:'partial',totals:{spendFen:100},errors:{material:'素材页超时'}};
  b.editionReports.standard.totals.spendFen=0;
  assert.deepEqual(liveTodaySpend(p,asOf),{total:300,marketing:300,standard:0});
  for (const group of [{...dayGroup(0),errors:{daily:'日报失败'}},{...dayGroup(0),status:'empty'},
    {...dayGroup(0),dailyDataTopic:'BASIC_DATA'},dayGroup(-1),dayGroup('0'),dayGroup(0.5),undefined]) {
    b.editionReports.standard=group;
    assert.deepEqual(liveTodaySpend(p,asOf),{total:null,marketing:300,standard:null});
  }
  b.editionReports.standard=dayGroup(0);
  a.editionReports.marketing=dayGroup(Number.MAX_SAFE_INTEGER);
  assert.deepEqual(liveTodaySpend(p,asOf),{total:null,marketing:null,standard:0});
});

test('旧单户扁平 API 和手动日报仅归标准版；同版按最后合格的读取时间选值',()=>{
  const scheduled=dayReport('001',90,61);
  const p=dayPlan(['001'],[scheduled]);
  p.apiReading={reportEdition:'standard',statDate:'2026-12-04',readAt:midnight+1000,status:'ok',spendFen:70};
  p.daily={accountId:'001',date:'2026-12-04',readAt:midnight+2000,status:'paused',totals:{spendFen:50}};
  assert.deepEqual(liveTodaySpend(p,asOf),{total:111,marketing:50,standard:61});
  p.daily.status='error';
  assert.deepEqual(liveTodaySpend(p,asOf),{total:131,marketing:70,standard:61});
  p.apiReading.accountId='1';
  assert.deepEqual(liveTodaySpend(p,asOf),{total:151,marketing:90,standard:61});
  delete p.apiReading.accountId;
  p.daily.status='ok';p.daily.accountId='2';
  p.scheduledCapture.accounts=[];
  assert.deepEqual(liveTodaySpend(p,asOf),{total:null,marketing:70,standard:null});
  p.accountIds.push('2');
  assert.deepEqual(liveTodaySpend(p,asOf),{total:null,marketing:null,standard:null});
});

test('关联账户、读取时间、统计日、排期和权限分别核实，无整户日报时保留未知',()=>{
  const blank={total:null,marketing:null,standard:null};
  const valid=dayReport('1',20,30);
  const p=dayPlan(['1'],[]);
  p.projectDaily={spendFen:2000,platformAt:asOf};
  p.spendFen=440;
  p.accounts=[{accountId:'1',browserEditionMetrics:{marketing:{spendFen:112}},
    browserReading:{editions:{standard:dayGroup(330)}}}];
  for (const reading of [dayReport('2',20,30),{...valid,planId:'another'},
    {...valid,statDate:'2026-12-03'},{...valid,readAt:midnight-1},{...valid,readAt:null},
    {...valid,readAt:asOf+1},{...valid,status:'error'},{...valid,status:'pending'},
    {...valid,editionReports:{},editionMetrics:{marketing:{spendFen:50}}}]) {
    p.scheduledCapture.accounts=[reading];
    assert.deepEqual(liveTodaySpend(p,asOf),blank);
  }
  p.scheduledCapture.accounts=[valid];
  assert.deepEqual(liveTodaySpend(p,asOf+86_400_000),blank);
  p.status='upcoming';
  assert.deepEqual(liveTodaySpend(p,asOf),blank);
  p.status='live';
  p.apiReading={...valid,readAt:midnight+1000};
  p.scheduledCapture.accounts=[{...valid,editionReports:{...valid.editionReports,standard:{status:'forbidden'}}}];
  assert.deepEqual(liveTodaySpend(p,asOf),{total:null,marketing:20,standard:null});
  p.scheduledCapture.accounts[0].editionReports.standard.accountId='2';
  assert.deepEqual(liveTodaySpend(p,asOf),{total:50,marketing:20,standard:30});
  p.scheduledCapture.accounts=[{accountId:'1',status:'forbidden'}];
  assert.deepEqual(liveTodaySpend(p,asOf),blank);
  p.scheduledCapture.accounts=[];
  p.startsAt=new Date(asOf+10).toISOString();
  assert.deepEqual(liveTodaySpend(p,asOf),blank);
});

test('多户列表裁去账户后仍可合并本户 API 日报与排期日报，旧列表只计算已有来源',t=>{
  t.mock.method(Date,'now',()=>asOf);
  const a=dayReport('1',120,80),b=dayReport('2',40,60);
  const p=dayPlan(['1','2'],[a,b]);
  const second=dayReport('2',0,65,midnight+1000);
  p.accounts=[{accountId:'1'},{accountId:'2',apiReading:second}];
  const {accounts,...list}=attachLivePlanRows(p);
  assert.deepEqual(liveTodaySpend(p,asOf),{total:265,marketing:120,standard:145});
  assert.deepEqual(liveTodaySpend(list,asOf),liveTodaySpend(p,asOf));
  delete list.todaySpendSnapshot;
  assert.deepEqual(liveTodaySpend(list,asOf),{total:300,marketing:160,standard:140});
  second.status='partial';second.editionReports.standard.errors={daily:'日报失败'};
  assert.deepEqual(liveTodaySpend(p,asOf),{total:260,marketing:120,standard:140});
});

test('各户优先人工盘点，精确主题与 ID 维度的报表补充基数，普通素材和旧任务不补溢价',()=>{
  const p=plan([{accountId:'a',inventories:{legacy:{unitCount:1},zhiqing:{projectCount:2,premiumMaterialCount:3}}},
    {accountId:'b',inventory:{edition:'zhiqing',projectCount:4,premiumCount:80,unitCount:84}}],[
    {accountId:'a',editionReports:{marketing:report('marketing',10),standard:report('standard',12)}},
    {accountId:'b',editionReports:{marketing:report('marketing',2),standard:report('standard',19)}},
  ]);
  const summary=livePlanRows(p);
  assert.equal(summary.marketing.unitCount,3);
  assert.equal(summary.standard.unitCount,null);
  assert.equal(summary.standard.unitLabel,'已知 6，定向溢价任务待核');
  assert.equal(summary.total.unitLabel,'已知 9，定向溢价任务待核');
  assert.deepEqual([summary.marketing.accountCount,summary.standard.accountCount,summary.total.accountCount],[2,2,2]);
  assert.equal(liveAccountRows(p,'a').standard.unitCount,null);
  assert.equal(liveAccountRows(p,'a').standard.unitBreakdown.premiumMaterialCount,3);
  assert.equal(liveAccountRows(p,'b').standard.unitLabel,'已知 4，定向溢价任务待核');
});

test('旧列表缺少 accounts，依据报告保留真实单元数、项目数和待核提示',()=>{
  const old={accountIds:['1'],unitCount:299,scheduledCapture:{accounts:[{accountId:'1',status:'ok',
    editionReports:{marketing:report('marketing',0),standard:report('standard',2)}}]}};
  let row=livePlanRows(old);
  assert.equal(row.marketing.unitCount,0);
  assert.equal(row.standard.unitLabel,'已知 2，项目、定向溢价任务待核');
  assert.equal(row.total.unitLabel,row.standard.unitLabel);
  assert.equal(row.total.unitCount,null);
  assert.equal(row.total.spendFen,null);
  assert.equal(row.total.orders,null);
  const groups=old.scheduledCapture.accounts[0].editionReports;
  groups.standard=report('standard',7,{idField:'ad_id',idLabel:'项目ID'});
  groups.marketing=report('marketing',9,{dataTopic:'STD_BASIC_DATA'});
  row=livePlanRows(old);
  assert.equal(row.standard.unitLabel,'待盘点');
  assert.equal(row.marketing.unitCount,null);
  assert.equal(row.total.unitCount,null);
  old.unitInventoryVersion=2;
  old.unitCount=6;
  assert.equal(livePlanRows(old).total.unitCount,null);
});

test('完整广告报表的零仅代表该日上报数；人工全量确认无项目才可推出零个定向任务',()=>{
  const account={accountId:'a',projectDaily:{projectCount:0}},capture={accountId:'a',editionReports:{
    marketing:report('marketing',0),standard:report('standard',0),
  }};
  const p=plan([account],[capture]);
  const exact=livePlanRows(p);
  assert.deepEqual([exact.standard.unitCount,exact.total.unitCount],[null,null]);
  assert.equal(exact.standard.unitEvidence.projectCount.known,0);
  assert.equal(exact.standard.unitSource,'完整广告报表');
  for (const unverified of [report('standard',0,{complete:false}),report('standard',0,{idField:'ad_id'}),
    report('standard',0,{dataTopic:'BASIC_DATA'}),report('standard',2,{sampledRows:0}),
    {...report('standard',0),errors:{ad:'翻页失败'}},{...report('standard',0),status:'error'},null]) {
    capture.editionReports.standard=unverified;
    assert.deepEqual([livePlanRows(p).standard.unitCount,livePlanRows(p).standard.unitLabel],[null,'待盘点']);
  }
  capture.editionReports.standard=report('standard',7);
  account.inventory={edition:'zhiqing',projectCount:0,premiumCount:44,unitCount:44};
  const manual=livePlanRows(p);
  assert.deepEqual([manual.standard.unitCount,manual.standard.unitSource,manual.total.unitCount],[0,'人工盘点',0]);
});

test('盘点范围核对公司、户号、来源、版本、时间和授权边界；重试期间保留最近有效读数的真实时间',()=>{
  const id='011',p=dayPlan([id],[]);p.company='orgbravo';
  const saved={source:'oceanengine-browser',edition:'zhiqing',company:p.company,planId:p.id,accountId:id,
    readAt:midnight+1000,statDate:'2026-12-04',complete:true,projectComplete:true,targetTaskComplete:true,
    projectCount:2,targetTaskCount:3,status:'error'};
  const job={accountId:id,status:'ok',browserInventory:saved};
  p.scheduledCapture.accounts=[job];
  const row=()=>attachLivePlanRows(p,{now:asOf}).aggregationRows.standard;
  assert.equal(row().unitCount,5);
  assert.equal(row().unitSource,'上次有效浏览器盘点');
  assert.equal(row().unitEvidence.targetTaskCount.to,saved.readAt);
  job.browserInventory={...saved,complete:false,targetTaskComplete:false};
  const partial=row();
  assert.deepEqual([partial.unitCount,partial.unitBreakdown.projectCount,partial.unitBreakdown.targetTaskCount,
    partial.unitEvidence.targetTaskCount.known],[null,2,null,3]);
  for (const change of [{company:'orgalpha'},{accountId:'11'},{planId:'another'},{edition:'legacy'},
    {source:'oceanengine-api'},{status:'forbidden'},{readAt:asOf+1},{statDate:'2026-12-03'},
    {readAt:midnight-2*60_000,statDate:'2026-12-03'}]) {
    job.browserInventory={...saved,...change};
    assert.equal(row().unitCount,null,JSON.stringify(change));
  }
  job.browserInventory=saved;
  job.authorizationAfter=saved.readAt;
  assert.equal(row().unitCount,null);
});

test('旧版列表的项目加素材汇总可保留原来的消耗，缺少定向勘验时不会继续沿用旧总数',()=>{
  const p=plan([{accountId:'a',inventories:{zhiqing:{projectCount:2,premiumMaterialCount:4}}}],[]);
  p.unitInventoryVersion=2;
  p.aggregationRows={total:{spendFen:11,unitCount:6},standard:{unitCount:6},marketing:{}};
  const rows=livePlanRows(p);
  assert.equal(rows.total.spendFen,11);
  assert.deepEqual([rows.total.unitCount,rows.standard.unitCount],[null,null]);
  assert.equal(rows.standard.unitBreakdown.premiumMaterialCount,4);
});

test('翻页缺损只标已读的下限，错版、错误维度、失权或纯素材报告不能产生单元数',()=>{
  const account={accountId:'a'}, captured={accountId:'a',status:'partial',
    editionReports:{marketing:report('marketing',101,{sampledRows:100,complete:false}),
      standard:report('standard',4,{idField:'cdp_promotion_id'})}};
  const p=plan([account],[captured]);
  assert.deepEqual([livePlanRows(p).marketing.unitCount,livePlanRows(p).marketing.unitLabel],[null,'已知 100，标准版单元待核']);
  assert.equal(livePlanRows(p).standard.unitCount,null);
  captured.editionReports.marketing.status='error';
  assert.equal(livePlanRows(p).marketing.unitLabel,'待盘点');
  captured.status='forbidden';
  account.apiReading={editionReports:{standard:report('standard',2)}};
  assert.equal(livePlanRows(p).standard.unitLabel,'待盘点');
  assert.equal(livePlanRows(p).standard.statusKey,'forbidden');
  delete captured.editionReports.marketing.apiReports.ad;
  assert.equal(livePlanRows(p).marketing.unitCount,null);
});

test('排期增量分版求和，按真实付费次数加权，速率要求各户各版窗口相交',()=>{
  const p=plan([{accountId:'a',...point(99999,200)},{accountId:'b',...point(99999,100)}],[
    {accountId:'a',status:'ok',editionMetrics:{marketing:point(10,0),standard:point(500,3)}},
    {accountId:'b',status:'ok',editionMetrics:{marketing:point(90,2),standard:point(300,1)}},
  ]);
  let {total,marketing,standard}=livePlanRows(p);
  assert.deepEqual([marketing.spendFen,marketing.orders,marketing.costPerOrderFen],[100,2,50]);
  assert.deepEqual([standard.spendFen,standard.orders,standard.costPerOrderFen],[800,4,200]);
  assert.deepEqual([total.spendFen,total.orders,total.costPerOrderFen,total.spendRateFenPerMinute],[900,6,150,450]);
  p.accounts[0].orders=null;
  p.scheduledCapture.accounts[0].editionMetrics.standard=point(500,null,6100,7000);
  ({total,standard}=livePlanRows(p));
  assert.equal(standard.orders,null);
  assert.equal(total.orders,null);
  assert.equal(total.costPerOrderFen,null);
  assert.equal(total.spendRateFenPerMinute,null);
  assert.equal(total.spendFen,900);
});

test('同户同版选择可比的一组消耗与付费，版本分别注明来源并保留同源窗口',()=>{
  const browser=(spend,orders)=>({...point(spend,orders,4100,6000),measuredFrom:1100});
  const api=(spend,orders)=>({...point(spend,orders,4200,6200),measuredFrom:1200});
  const account={accountId:'a',...browser(60,3),browserEditionMetrics:{marketing:browser(120,4)}};
  const scheduled={accountId:'a',editionMetrics:{marketing:api(210,null),standard:api(310,null)}};
  const p=plan([account],[scheduled]);
  const metrics=row=>[row.spendFen,row.orders,row.costPerOrderFen,row.metricSource,row.measuredFrom,row.rateFrom,row.sampledAt];
  let rows=livePlanRows(p);
  assert.deepEqual(metrics(rows.marketing),[120,4,30,'browser',1100,4100,6000]);
  assert.deepEqual(metrics(rows.standard),[60,3,20,'browser',1100,4100,6000]);
  assert.deepEqual(metrics(rows.total),[180,7,26,'browser',1100,4100,6000]);
  assert.equal(rows.marketing.sourceText,'浏览器入选对象');
  scheduled.editionMetrics.standard=api(310,2);
  rows=livePlanRows(p);
  assert.deepEqual(metrics(rows.standard),[310,2,155,'api',1200,4200,6200]);
  assert.deepEqual(metrics(rows.total),[430,6,72,'mixed',null,4200,6000]);
  assert.equal(rows.total.sourceText,'分户分版选用 API 或浏览器');
  account.browserEditionMetrics.marketing=browser(null,8);
  rows=livePlanRows(p);
  assert.deepEqual(metrics(rows.marketing),[210,null,null,'api',1200,4200,6200]);
  assert.equal(rows.total.orders,null);
  account.browserEditionMetrics.marketing=browser(0,0);
  assert.deepEqual(metrics(livePlanRows(p).marketing),[0,0,null,'browser',1100,4100,6000]);
});

test('基线日累计与平台转化不能产生增量；浏览器明确归因的智擎增量仅使用一次，已测零可见',()=>{
  const p=plan([{accountId:'a',...point(0,0)}],[{accountId:'a',status:'partial',
    editionReports:{marketing:report('marketing',2),standard:report('standard',1)},
    editionMetrics:{marketing:point(200,null),standard:point(null,null)}}]);
  const {total,marketing,standard}=livePlanRows(p);
  assert.equal(marketing.orders,null);
  assert.equal(standard.spendFen,0);
  assert.equal(standard.orders,0);
  assert.equal(standard.costPerOrderFen,null);
  assert.equal(total.spendFen,200);
  assert.equal(total.orders,null);
  delete p.scheduledCapture.accounts[0].editionMetrics;
  assert.equal(livePlanRows(p).total.spendFen,null);
  delete p.scheduledCapture;
  assert.deepEqual([livePlanRows(p).total.spendFen,livePlanRows(p).total.orders],[0,0]);
  // Recorded marketing evidence can become unusable after a break. Keep its
  // coverage visible even when the latest browser round has no edition group.
  p.accounts[0].browserEditionMetrics={marketing:{spendFen:null,orders:null,sampledAt:null}};
  assert.deepEqual([livePlanRows(p).marketing.accountCount,livePlanRows(p).total.spendFen],[1,null]);
});

test('汇总行在服务端压缩列表、大屏和分户入口共用，混合状态和部分户缺测保持可查',()=>{
  const p=plan([{accountId:'a'},{accountId:'b'}],[
    {accountId:'a',status:'ok',editionMetrics:{standard:point(500,2),marketing:point(0,0)}},
    {accountId:'b',status:'error'},
  ]);
  const attached=attachLivePlanRows(p), {accounts,...list}=attached;
  assert.deepEqual(livePlanRows(list),livePlanRows(p));
  assert.deepEqual(accounts[0].aggregationRows,liveAccountRows(p,'a'));
  assert.equal(list.aggregationRows.standard.spendFen,null);
  assert.equal(list.aggregationRows.marketing.statusKey,'partial');
  assert.match(list.aggregationRows.standard.statusText,/读取失败 1 户/u);
  const html=renderLiveWall(attached);
  assert.doesNotMatch(html,/合计、标准版与智擎版指标|可比窗口新增消耗/u);
});

test('旧服务大屏沿用已核实的当日合计，独立处理各项缺数、实测零和小额速率',()=>{
  const reading=dayReport('1',10000,50000);
  Object.assign(reading.editionReports.marketing.totals,{impressions:90,clicks:0,conversions:4});
  Object.assign(reading.editionReports.standard.totals,{impressions:110,clicks:18,conversions:1});
  reading.editionMetrics={
    marketing:{...point(0,0),spendRateFenPerMinute:0},
    standard:{...point(300,2),spendRateFenPerMinute:0.1},
  };
  const p=dayPlan(['1'],[reading]);
  p.accounts=[{accountId:'1',spendFen:49,orders:1}];
  function values() {
    const html=renderLiveWall(p,{now:asOf});
    const kpis=html.match(/<dl class="lw-kpis"[^>]*>([\s\S]*?)<\/dl>/u)?.[1] ?? '';
    return [...kpis.matchAll(/<dd[^>]*>([^<]+)<\/dd>/gu)].map(match=>match[1]);
  }
  assert.deepEqual(values(),['¥600.00','—','—','200','18','&lt;0.01']);
  reading.editionReports.standard.totals.clicks=null;
  reading.editionMetrics.standard.spendRateFenPerMinute=null;
  assert.deepEqual(values(),['¥600.00','—','—','200','—','—']);
  reading.editionReports.standard.totals.clicks=0;
  reading.editionMetrics.standard.spendRateFenPerMinute=0;
  assert.deepEqual(values(),['¥600.00','—','—','200','0','0.00']);
});

test('起算时间沿账户、版本聚合，起点不同返回范围，缺基线不宣称共同起点',()=>{
  const p=plan([{accountId:'a'},{accountId:'b'}],[]);
  const mid=(amount,from)=>({...point(amount,0,5000,6000),measuredFrom:from});
  p.scheduledCapture.accounts=[
    {accountId:'a',editionMetrics:{marketing:mid(4,1000),standard:mid(5,1000)}},
    {accountId:'b',editionMetrics:{marketing:mid(6,2000),standard:mid(7,1000)}},
  ];
  let rows=livePlanRows(p);
  assert.equal(rows.standard.measuredFrom,1000);
  assert.deepEqual([rows.marketing.measuredFrom,rows.marketing.measuredFromMin,rows.marketing.measuredFromMax],[null,1000,2000]);
  assert.deepEqual([rows.total.measuredFrom,rows.total.measuredFromMin,rows.total.measuredFromMax],[null,1000,2000]);
  assert.match(rows.total.periodText,/分别起算/u);
  assert.equal(liveAccountRows(p,'a').total.measuredFrom,1000);
  delete p.scheduledCapture.accounts[1].editionMetrics.standard.measuredFrom;
  rows=livePlanRows(p);
  assert.deepEqual([rows.total.measuredFrom,rows.total.measuredFromMin,rows.total.measuredFromMax,rows.total.periodText],[null,null,null,null]);
});

test('旧多户列表的浏览器合计按智擎旧口径回看，不能向任一投放户拆分',()=>{
  const p={accountIds:['1','2'],...point(1300,3),measuredFrom:1000};
  const rows=livePlanRows(p);
  assert.equal(rows.total.spendFen,1300);
  assert.equal(rows.standard.orders,3);
  assert.equal(rows.standard.measuredFrom,1000);
  assert.equal(rows.marketing.orders,null);
  assert.equal(liveAccountRows(p,'1').total.spendFen,null);
});

test('新库通过排期采样、SQLite 基线和最终汇总产生三行，首轮日报不冒充本场增量',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'dashboard-row-metrics-'));
  const store=openDashboard(directory,{company:'orgbravo'}), db=store.db;
  const start=Date.parse('2026-12-03T08:00:00Z');
  let now=start;
  const plan=savePlan(db,{id:randomUUID(),anchor:'分版主播',douyinId:'test',accountIds:['123'],
    startsAt:new Date(start).toISOString(),endsAt:new Date(start+3600000).toISOString()});
  const client={
    readReportRange(_id,date,_end,{edition}) {
      const spendFen=100000+(now===start?0:edition==='standard'?250:100);
      return {days:[{date}],totals:{spendFen,impressions:300,clicks:3,conversions:9}};
    },
    readReportDetails({edition,level}) {
      const [topic,adField]=fields[edition], ids=edition==='standard'?['1','2']:['1'];
      const idField=level==='ad'?adField:'material_id';
      return {rows:ids.map(id=>({id,spendFen:10})),total:ids.length,page:1,pageSize:20,
        dataTopic:level==='ad'?topic:edition==='standard'?'STD_MATERIAL_DATA':'MATERIAL_DATA',idField,sortField:idField};
    },
  };
  const capture=planCapture(db,client,async()=>{},()=>now);
  t.after(async()=>{await capture.close();store.close();rmSync(directory,{recursive:true,force:true});});
  const view=()=>attachLivePlanRows(capture.enrich(enrichLivePlans(db,[plan],now,{detail:true}),now)[0],{now});
  await capture.tick();
  assert.equal(view().aggregationRows.total.spendFen,null);
  assert.deepEqual(liveTodaySpend(view(),now),{total:200000,marketing:100000,standard:100000});
  now+=60000;
  await capture.tick();
  const detail=view(), {accounts,...list}=detail;
  assert.deepEqual(livePlanRows(list),accounts[0].aggregationRows);
  const {total,standard,marketing}=livePlanRows(list);
  assert.deepEqual([total.spendFen,total.orders,total.spendRateFenPerMinute,total.measuredFrom],[350,null,350,start]);
  assert.deepEqual([marketing.spendFen,marketing.unitCount],[100,1]);
  assert.deepEqual([standard.spendFen,standard.unitCount,standard.unitLabel],[250,null,'已知 2，项目、定向溢价任务待核']);

  const sid=randomUUID();
  db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'stopped','observe',?)")
    .run(sid,JSON.stringify({planId:plan.id,accountId:'123',sampleSource:'browser',timeZone:'Asia/Shanghai'}),start,now);
  const insert=db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,packet,analysis) VALUES(?,?,?,1,?,?,NULL,'off')");
  for (const [at,spendFen,paid] of [[start,121,2],[now,166,4]]) {
    const marketing={status:'ok',listReconciliation:'matched',statDate:'2026-12-03',platformAt:at,projectCount:1,spendFen,paid};
    const projects=[{entityType:'unit',id:'321',projectId:'42',spendFen,paid}];
    insert.run(randomUUID(),sid,at,JSON.stringify({browserEditions:{marketing:{...marketing,projects}}}),
      JSON.stringify({source:'oceanengine-browser',browserEditions:{marketing}}));
  }
  const combined=view();
  assert.deepEqual(liveTodaySpend(combined,now),{total:200350,marketing:100100,standard:100250});
  assert.equal(combined.accounts[0].browserEditionMetrics.marketing.orders,2);
  assert.deepEqual([combined.aggregationRows.marketing.spendFen,combined.aggregationRows.marketing.orders,
    combined.aggregationRows.marketing.metricSource],[45,2,'browser']);
  assert.deepEqual([combined.aggregationRows.total.spendFen,combined.aggregationRows.total.orders,
    combined.aggregationRows.total.metricSource],[295,null,'mixed']);
});
