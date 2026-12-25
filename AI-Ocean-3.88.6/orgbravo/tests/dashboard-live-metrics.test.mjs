import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openDashboard,openPrivateDb} from '../src/dashboard/store.mjs';
import {deletePlan,getPlan,savePlan} from '../src/dashboard/plans.mjs';
import {enrichLivePlans,attachLivePlanRows} from '../src/dashboard/live-metrics.mjs';
import {liveManualRateFallback,manualApiRates} from '../src/dashboard/web/live-wall.mjs';
import {saveUnitCounts} from '../src/dashboard/live-units.mjs';

const epoch = Date.parse('2026-12-01T20:00:00Z');
const stamp = minutes => epoch + 60_000 * minutes;
const iso = minutes => new Date(stamp(minutes)).toISOString();

function fixture(t,company) {
  const directory = mkdtempSync(join(tmpdir(),'live-metrics-'));
  const store = openDashboard(directory,{company});
  const db = store.db;
  t.after(() => {store.close(); rmSync(directory,{recursive:true,force:true});});
  const plan = (extra={}) => savePlan(db,{id:randomUUID(),accountIds:['001'],anchor:'主播甲',douyinId:'anchor_01',
    startsAt:iso(0),endsAt:iso(60),...extra});
  function monitor(created, config) {
    const id = randomUUID();
    db.prepare("INSERT INTO shows (id,config,created,status,mode,next_at) VALUES (?,?,?,'stopped','observe',?)")
      .run(id,JSON.stringify({anchor:'主播甲',accountId:'001',...config}),stamp(created),stamp(created));
    return id;
  }
  function point(id, minute, extra={}, packet=null) {
    const summary = JSON.stringify({platformAt:stamp(minute),statDate:'2026-12-01',collectionStatus:'ok',
      deltaSpendFen:null,deltaPaid:null,spendFen:9000,paid:70,...extra});
    db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,packet,analysis) VALUES(?,?,?,1,'{}',?,?,'off')")
      .run(randomUUID(),id,stamp(minute),summary,packet);
  }
  const live = (p,minutes=10,options) => enrichLivePlans(db,[p],stamp(minutes),options)[0];
  return {db,directory,plan,monitor,point,live};
}

test('旧场次的无效时区仅影响该户日值，其他排期数据仍可读取',t=>{
  const f=fixture(t), p=f.plan();
  const id=f.monitor(0,{planId:p.id,timeZone:'Bad/Zone'});
  f.point(id,1,{impressions:300,clicks:12,projectCount:1});
  const view=f.live(p);
  assert.equal(view.id,p.id);
  assert.equal(view.accounts[0].projectDaily,null);
  assert.equal(view.accounts[0].accountId,'001');
});

test('同一排期的 API 账户累计和浏览器已测增量分别保留',t=>{
  const f=fixture(t), p=f.plan();
  const browser=f.monitor(0,{planId:p.id});
  f.point(browser,1,{collectionStatus:'baseline',spendFen:100});
  f.point(browser,2,{spendFen:190,deltaSpendFen:90,deltaPaid:2,recentSpendFen:90});
  const api=f.monitor(3,{planId:p.id,sampleSource:'api'});
  f.point(api,4,{source:'oceanengine-api',platformAt:null,sampledAt:stamp(4)-1000,statDate:'2026-12-02',reportEdition:'standard',
    spendFen:15000,paid:null,impressions:200,clicks:50,conversions:12,apiReports:{ad:{total:4},material:{total:122}}});
  const view=f.live(p);
  assert.equal(view.spendFen,90);
  assert.equal(view.orders,2);
  assert.deepEqual(view.apiReading,view.accounts[0].apiReading);
  assert.deepEqual(view.apiReading,{readAt:stamp(4)-1000,statDate:'2026-12-02',reportEdition:'standard',status:'ok',
    spendFen:15000,impressions:200,clicks:50,conversions:12,adCount:4,materialCount:122});
});

function apiPair(edition='standard') {
  const round=(minute,fen)=>({source:'oceanengine-api',statDate:'2026-12-02',reportEdition:edition,
    sampledAt:stamp(minute)-2000,at:stamp(minute),collectionStatus:'partial',editionReports:{
      standard:{status:'partial',dailyDataTopic:'STD_BASIC_DATA',totals:{spendFen:fen},apiReports:{},errors:{material:'素材读取失败'}},
      ...(edition==='both' && {marketing:{status:'ok',dailyDataTopic:'BASIC_DATA',totals:{spendFen:500},apiReports:{},errors:{}}})
    }});
  return [round(4,250),round(3,250)];
}

test('手动 API 排期使用相邻同版账户日报，实测零速率可显示，单版缺失不计合计',t=>{
  const f=fixture(t),p=f.plan({autoCollect:false}),api=f.monitor(1,{planId:p.id,sampleSource:'api'});
  const [latest,prior]=apiPair();
  for (const point of [prior,latest]) f.point(api,(point.at-epoch)/60_000,point);
  const live=attachLivePlanRows(f.live(p)),rows=live.aggregationRows;
  assert.equal(rows.standard.spendRateFenPerMinute,0);
  assert.equal(rows.standard.rateFrom,prior.sampledAt);
  assert.equal(rows.standard.sampledAt,latest.sampledAt);
  assert.equal(rows.standard.spendFen,null);
  assert.equal(rows.marketing.spendRateFenPerMinute,null);
  assert.equal(rows.total.spendRateFenPerMinute,null);
  assert.match(rows.total.rateReason,/缺少标准版/);
  assert.equal(live.accounts[0].aggregationRows.standard.spendRateFenPerMinute,0);
  const later=apiPair('both')[0];
  later.at=stamp(5);later.sampledAt=stamp(5)-2000;
  f.point(api,5,later); // A version change invalidates this pair.
  assert.equal(attachLivePlanRows(f.live(p)).aggregationRows.standard.spendRateFenPerMinute,null);
  const next=structuredClone(later);next.at=stamp(6);next.sampledAt=stamp(6)-2000;next.editionReports.marketing.totals.spendFen+=90;
  f.point(api,6,next);
  assert.equal(attachLivePlanRows(f.live(p)).aggregationRows.total.spendRateFenPerMinute,90);
});

test('手动日报拒绝错户、跨场、主题不符、回撤、失败或跨自然日的窗口，也不跳过失败轮次',()=>{
  const scope={start:stamp(0),end:stamp(120),sessionId:'session',accountId:'001',planId:'plan',company:'orgalpha'};
  for (const modify of [
    r=>{r.accountId='002';},r=>{r.editionReports.standard.advertiserId='002';},r=>{r.company='orgbravo';},
    r=>{r.sid='another';},r=>{r.planId='other';},r=>{r.reportEdition='marketing';},r=>{r.statDate='2026-12-01';},
    r=>{r.error='失效';},r=>{r.collectionStatus='forbidden';},r=>{r.editionReports.marketing={status:'forbidden'};},
    r=>{r.editionReports.standard.errors.daily='';},
    r=>{r.editionReports.standard.dailyDataTopic='BASIC_DATA';},r=>{r.editionReports.standard.totals.spendFen=249;},
    r=>{r.sampledAt=stamp(3)-2000;},r=>{r.source='oceanengine-browser';},r=>{r.at=stamp(121);}
  ]) {
    const [latest,prior]=apiPair();modify(latest);
    assert.deepEqual(manualApiRates([latest,prior,apiPair()[1]],scope),{});
  }
});

test('旧后台速率兜底只用同公司当前快照中明确归属这场这户的有效手动日报，不替换其他来源',t=>{
  const f=fixture(t),p=f.plan({autoCollect:false}),company='orgalpha',sessionId=f.monitor(1,{planId:p.id,sampleSource:'api'});
  const rounds=apiPair(),[latest,prior]=rounds;latest.editionReports.standard.totals.spendFen+=375;
  const state={session:{id:sessionId,planId:p.id,accountId:'001',sampleSource:'api',createdAt:stamp(1)},rounds};
  f.point(sessionId,3,prior);f.point(sessionId,4,latest);
  const full=f.live(p);
  delete full.apiReading.manualRates;delete full.accounts[0].apiReading.manualRates;
  const old={...attachLivePlanRows(full),company};
  old.accounts[0].aggregationRows.standard.unitLabel='本户盘点';
  const fixed=liveManualRateFallback(old,state,company);
  assert.equal(fixed.aggregationRows.standard.spendRateFenPerMinute,375);
  assert.equal(fixed.accounts[0].aggregationRows.standard.spendRateFenPerMinute,375);
  assert.equal(fixed.accounts[0].aggregationRows.standard.unitLabel,'本户盘点');
  assert.equal(fixed.aggregationRows.total.spendRateFenPerMinute,null);
  assert.equal(old.aggregationRows.standard.spendRateFenPerMinute,null);
  assert.equal(liveManualRateFallback(fixed,state,company),fixed);
  const {accounts,...list}=old;
  assert.equal(liveManualRateFallback(list,state,company).aggregationRows.standard.spendRateFenPerMinute,375);
  assert.equal(liveManualRateFallback(old,state,'orgbravo'),old);
  for (const conflict of [{planId:undefined},{planId:'bad'},{accountId:'002'},{blocked:'授权被撤回'},{sampleSource:'browser'}]) {
    assert.equal(liveManualRateFallback(old,{...state,session:{...state.session,...conflict}},company),old);
  }
  for (const conflict of [{accountIds:['001','002']},{autoCollect:true},{scheduledCapture:{enabled:true}},{apiReading:{...list.apiReading,readAt:stamp(3)}}]) {
    const other={...list,...conflict};assert.equal(liveManualRateFallback(other,state,company),other);
  }
});

test('两版同读的投流台保留分版日报、数量和素材失败的原因',t=>{
  const f=fixture(t), p=f.plan(), api=f.monitor(1,{planId:p.id,sampleSource:'api'});
  const totals={spendFen:20,impressions:3,clicks:1,conversions:0};
  f.point(api,3,{source:'oceanengine-api',reportEdition:'both',collectionStatus:'partial',spendFen:null,
    editionReports:{standard:{status:'partial',totals,apiReports:{ad:{total:1}},errors:{material:'请求超时'}},
      marketing:{status:'empty',totals:null,apiReports:{ad:{total:0},material:{total:0}},errors:{}}}});
  const {apiReading}=f.live(p);
  assert.equal(apiReading.spendFen,null);
  assert.deepEqual(apiReading.editionReports,{
    standard:{status:'partial',totals,adCount:1,materialCount:null,errors:{material:'请求超时'}},
    marketing:{status:'empty',totals:null,adCount:0,materialCount:0,errors:{}},
  });
});

test('多户合计使用排期内监控增量、订单加权成本和可比速率；缺定向盘点时单元数留空', t => {
  const f = fixture(t), p = f.plan({accountIds:['001','002']});
  const a = f.monitor(0,{planId:p.id}), b = f.monitor(0,{accountId:'002'});
  f.point(a,0,{collectionStatus:'baseline',spendFen:50_000});
  f.point(a,5,{spendFen:51_000,deltaSpendFen:1000,deltaPaid:2,recentSpendFen:1000});
  f.point(b,1,{collectionStatus:'baseline',spendFen:40_000});
  f.point(b,4,{spendFen:40_300,deltaSpendFen:300,deltaPaid:0,recentSpendFen:300});
  f.point(a,6,{deltaSpendFen:80_000,deltaPaid:40},'{"reports":[]}');
  f.point(a,80,{deltaSpendFen:70_000,deltaPaid:30});
  const partial = f.live(p);
  assert.equal(partial.unitCount,null);
  saveUnitCounts(f.db,p.id,{accountId:'001',edition:'zhiqing',projectCount:2,premiumMaterialCount:3});
  saveUnitCounts(f.db,p.id,{accountId:'002',edition:'legacy',unitCount:3});
  assert.equal(f.live(p).unitCount,null);
  saveUnitCounts(f.db,p.id,{accountId:'002',edition:'zhiqing',projectCount:0,premiumMaterialCount:0});
  saveUnitCounts(f.db,p.id,{accountId:'001',edition:'legacy',unitCount:0});
  const result = f.live(p);
  assert.deepEqual([result.accountCount,result.unitCount,result.spendFen,result.orders,result.costPerOrderFen,
    result.spendRateFenPerMinute],[2,null,1300,2,650,300]);
  assert.equal(result.accounts[0].inventories.zhiqing.premiumMaterialCount,3);
  assert.equal(result.accounts[1].costPerOrderFen,null);
  assert.equal(result.accounts[1].sampledAt,stamp(4));
  assert.equal(f.live(p,-1).status,'upcoming');
  assert.equal(f.live(p,0).status,'live');
  assert.equal(f.live(p,60).status,'ended');
  assert.equal(f.live(p,81).spendFen,1300);
});

test('旧监控按唯一排期归属，忽略同户其他监控、未采集户和重叠排期，显式关联按编号区分', t => {
  const f = fixture(t), p = f.plan(), original = f.monitor(1,{});
  f.point(original,1,{collectionStatus:'baseline',spendFen:0});
  f.point(original,2,{spendFen:690,deltaSpendFen:690,deltaPaid:1,recentSpendFen:690});
  const wrong = f.monitor(4,{anchor:'主播乙'});
  f.point(wrong,4,{collectionStatus:'baseline'});
  f.point(wrong,5,{deltaSpendFen:9999,deltaPaid:90});
  assert.equal(f.live(p).spendFen,690);
  const overlap = f.plan({anchor:'主播乙',startsAt:iso(3),accountIds:['001','002']});
  assert.equal(f.live(p).spendFen,null);
  const only = f.monitor(7,{planId:p.id});
  f.point(only,7,{collectionStatus:'baseline',spendFen:100});
  f.point(only,8,{deltaSpendFen:200,deltaPaid:0,recentSpendFen:200,spendFen:300});
  assert.equal(f.live(p).spendFen,200);
  assert.equal(f.live(p).orders,0);
  assert.equal(f.live(p).costPerOrderFen,null);
  assert.equal(f.live(overlap).spendFen,null);
  assert.equal(f.live(overlap).accounts[0].spendFen,null);
  deletePlan(f.db,overlap.id,{revision:overlap.revision});
  assert.equal(f.live(p).spendFen,890);
});

test('平台时间滞后的首轮跨过开播边界时，从场内首个观测点起算，跨日断点和无效窗口留空', t => {
  const f = fixture(t), p = f.plan(), mon = f.monitor(0,{planId:p.id});
  f.point(mon,0,{platformAt:stamp(-2),collectionStatus:'baseline'});
  f.point(mon,1,{deltaSpendFen:3500,deltaPaid:7,spendFen:10_500});
  assert.equal(f.live(p,1).spendFen,null);
  f.point(mon,3,{deltaSpendFen:4100,deltaPaid:9,spendFen:11_100,recentSpendFen:600});
  const observed = f.live(p,3);
  assert.deepEqual([observed.spendFen,observed.orders,observed.spendRateFenPerMinute],[600,2,300]);
  f.point(mon,4,{platformAt:stamp(3),collectionStatus:'unchanged',deltaSpendFen:4100,deltaPaid:9,spendFen:11_100});
  assert.equal(f.live(p,4).spendRateFenPerMinute,null);
  f.point(mon,5,{collectionStatus:'discontinuity'});
  assert.equal(f.live(p,5).spendFen,null);
  f.point(mon,6,{statDate:'2026-12-02',deltaSpendFen:null,deltaPaid:null,spendFen:80});
  assert.equal(f.live(p,6).orders,null);
  f.point(mon,7,{error:'采集失败',spendFen:50_000,deltaSpendFen:45_000});
  assert.equal(f.live(p).spendFen,null);
});

test('旧排期按真实时刻判定同户重叠，旁户和刚好接场不影响归属', t => {
  const f=fixture(t), p=f.plan(), monitor=f.monitor(1,{});
  f.point(monitor,1,{collectionStatus:'baseline'});
  f.point(monitor,2,{deltaSpendFen:200,deltaPaid:1});
  const saveOld=(accountIds,startsAt,endsAt)=>{
    const id=randomUUID();
    f.db.prepare('INSERT INTO delivery_plans(id,config) VALUES(?,?)')
      .run(id,JSON.stringify({id,anchor:'另一个主播',accountIds,startsAt,endsAt}));
    return id;
  };
  saveOld(['002'],'2026-12-02T04:05:00+08:00','2026-12-02T04:45:00+08:00');
  saveOld(['001'],'2026-12-02T05:00:00+08:00','2026-12-02T06:00:00+08:00');
  assert.equal(f.live(p).spendFen,200);
  saveOld(['001'],'2026-12-02T04:05:00+08:00','2026-12-02T04:45:00+08:00');
  assert.equal(f.live(p).spendFen,null);
});

test('旧库高时差的本场和竞争排期均按 UTC 毫秒归属，历史原值保留',t=>{
  const f=fixture(t), monitor=f.monitor(1,{});
  f.point(monitor,1,{collectionStatus:'baseline'});f.point(monitor,2,{deltaSpendFen:200,deltaPaid:1});
  function raw(start,end,accountIds=['001'],extra={}) {
    const id=randomUUID();
    f.db.prepare('INSERT INTO delivery_plans(id,config) VALUES(?,?)').run(id,JSON.stringify({id,anchor:'主播甲',
      startsAt:start,endsAt:end,accountIds,...extra}));
    return getPlan(f.db,id);
  }
  const view=p=>f.live(p).spendFen;
  // Both high shifts describe Dec 1 20:00–21:00 UTC. SQLite's inline zone parser ends at ±14:59.
  const p=raw('2026-12-02T11:00:00+15:00','2026-12-02T12:00:00+15:00');
  assert.equal(view(p),200);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_account_slots WHERE plan_id=?').get(p.id).n,0);
  raw('2026-12-01T05:10:00-15:00','2026-12-01T05:30:00-15:00',['002']);
  raw('2026-12-01T06:00:00-15:00','2026-12-01T06:30:00-15:00');
  raw('2026-02-30T05:00:00-15:00','2026-12-01T05:30:00-15:00');
  raw('now','2026-12-01T05:30:00-15:00');
  raw({toString:null},'2026-12-01T05:30:00-15:00');
  assert.equal(view(p),200);
  const ordinary=raw('2026-12-02T04:05:00+08:00','2026-12-02T04:45:00+08:00');
  assert.equal(view(p),null);assert.equal(view(ordinary),null);
  deletePlan(f.db,ordinary.id,{revision:1});assert.equal(view(p),200);
  const conflict=raw('2026-12-01T05:15:00-15:00','2026-12-01T20:45:00Z');
  assert.equal(view(p),null);assert.equal(view(conflict),null);
  deletePlan(f.db,conflict.id,{revision:1});assert.equal(view(p),200);
  const mixed=raw('2026-12-01T20:15:00Z','2026-12-01T05:45:00-15:00');
  assert.equal(view(p),null);
  deletePlan(f.db,mixed.id,{revision:1});assert.equal(view(p),200);
  assert.equal(getPlan(f.db,p.id).startsAt,'2026-12-02T11:00:00+15:00');
  const linked=f.monitor(1,{planId:p.id});f.point(linked,1,{collectionStatus:'baseline'});f.point(linked,2,{deltaSpendFen:700,deltaPaid:1});
  raw('2026-12-02T11:05:00+15:00','2026-12-02T11:45:00+15:00');
  assert.equal(view(p),700);
});

test('排期终点的浏览器采样归入后续时段，上一场的累计、速率和详情共享同一终点',t=>{
  const f=fixture(t),p=f.plan(),sid=f.monitor(1,{planId:p.id});
  f.point(sid,1,{collectionStatus:'baseline'});
  f.point(sid,59,{spendFen:100,deltaSpendFen:100,deltaPaid:1,recentSpendFen:100});
  f.point(sid,60,{spendFen:1000,deltaSpendFen:1000,deltaPaid:2,recentSpendFen:900});
  for (const at of [60,61]) {
    const view=f.live(p,at,{detail:true});
    assert.deepEqual([view.spendFen,view.orders,view.accounts[0].sampledAt],[100,1,stamp(59)]);
  }
});

test('多户缺测或速率区间不重叠，保留分户数值和实测速率零值', t => {
  const f = fixture(t), p = f.plan({accountIds:['001','002']});
  const a = f.monitor(0,{planId:p.id});
  f.point(a,0,{collectionStatus:'baseline',spendFen:0});
  f.point(a,1,{spendFen:0,recentSpendFen:0,deltaSpendFen:0,deltaPaid:0});
  assert.equal(f.live(p).spendFen,null);
  assert.equal(f.live(p).accounts[0].spendRateFenPerMinute,0);
  const b = f.monitor(6,{accountId:'002',planId:p.id});
  f.point(b,6,{collectionStatus:'baseline',spendFen:300});
  f.point(b,7,{spendFen:400,recentSpendFen:100,deltaSpendFen:100,deltaPaid:1});
  assert.deepEqual([f.live(p).spendFen,f.live(p).spendRateFenPerMinute],[100,null]);
});

test('同户分段重新监控只累计各段已测增量，重叠的观测窗口拒绝叠加', t => {
  const f = fixture(t), p = f.plan();
  const a = f.monitor(0,{planId:p.id});
  f.point(a,0,{collectionStatus:'baseline',spendFen:200});
  f.point(a,1,{spendFen:400,deltaSpendFen:200,deltaPaid:2,recentSpendFen:200});
  const b = f.monitor(5,{planId:p.id});
  f.point(b,5,{collectionStatus:'baseline',spendFen:600});
  f.point(b,6,{spendFen:1000,deltaSpendFen:400,deltaPaid:1,recentSpendFen:400});
  const summary = f.live(p);
  assert.deepEqual([summary.spendFen,summary.orders,summary.spendRateFenPerMinute],[600,3,400]);
  f.point(a,5.5,{spendFen:640,deltaSpendFen:440,deltaPaid:2,recentSpendFen:240});
  assert.equal(f.live(p).spendFen,null);
});

test('已停止的单轮导入只提供项目日值，新监控从自己的基线起算，其他失败段仍留空', t => {
  const f=fixture(t), p=f.plan();
  const first=f.monitor(0,{planId:p.id,snapshotDigest:'a'.repeat(64)});
  const day={impressions:100,clicks:2,projectCount:1};
  f.point(first,0,{...day,collectionStatus:'baseline',spendFen:1000,paid:1});
  const snapshot=f.live(p);
  assert.deepEqual([snapshot.spendFen,snapshot.orders,snapshot.measuredFrom],[null,null,null]);
  assert.equal(snapshot.projectDaily.paid,1);
  const next=f.monitor(2,{planId:p.id});
  f.point(next,2,{...day,collectionStatus:'baseline',spendFen:2000,paid:3});
  f.point(next,4,{...day,spendFen:2100,paid:3,deltaSpendFen:100,deltaPaid:0,recentSpendFen:100});
  const current=f.live(p);
  assert.deepEqual([current.spendFen,current.orders,current.measuredFrom,current.projectDaily.spendFen],
    [100,0,stamp(2),2100]);
  assert.equal(current.accounts[0].measuredFrom,stamp(2));
  f.point(first,1,{error:'采集失败'});
  assert.equal(f.live(p).spendFen,null);
  assert.equal(f.live(p).measuredFrom,null);
});

test('项目日值允许计数回拨，跳过失败、越界与待入账轮次，不沿用昨日或混算不同账户', t => {
  const f=fixture(t),p=f.plan({accountIds:['001','002'],endsAt:iso(1500)});
  const a=f.monitor(1,{planId:p.id,timeZone:'Asia/Taipei'});
  const data={statDate:'2026-12-02',impressions:9,clicks:0,paid:0,projectCount:1};
  f.point(a,1,{...data,collectionStatus:'baseline',spendFen:700});
  f.point(a,2,{...data,collectionStatus:'discontinuity',spendFen:300});
  f.point(a,3,{...data,error:'失败'});
  f.point(a,4,{...data,platformAt:stamp(-1)});
  f.point(a,5,data,'{}');
  const current=f.live(p);
  assert.equal(current.projectDaily,undefined);
  assert.equal(current.accounts[1].projectDaily,null);
  assert.deepEqual(current.accounts[0].projectDaily,
    {...data,spendFen:300,platformAt:stamp(2),collectionStatus:'discontinuity'});
  assert.equal(current.accounts[0].spendFen,null);
  assert.equal(f.live(p,1441).accounts[0].projectDaily,null);
});

test('两版同户盘点，历史任务和普通素材不可计数，跨版本总和溢出留空',t=>{
  const f=fixture(t), p=f.plan(), api=f.monitor(1,{planId:p.id,sampleSource:'api'});
  f.point(api,1,{reportEdition:'standard',apiReports:{material:{total:300},ad:{total:12}}});
  assert.equal(f.live(p).unitCount,null);
  f.db.prepare('INSERT INTO plan_unit_counts VALUES(?,?,?,?,?,?)').run(p.id,'001','zhiqing',2,11,1);
  saveUnitCounts(f.db,p.id,{accountId:'001',edition:'legacy',unitCount:2});
  const old=f.live(p);
  assert.equal(old.accounts[0].inventories.zhiqing.historicalTargetTaskCount,11);
  assert.equal(old.unitCount,null);
  saveUnitCounts(f.db,p.id,{accountId:'001',edition:'zhiqing',projectCount:2,premiumMaterialCount:4,revision:1});
  assert.equal(f.live(p).unitCount,null);
  assert.equal(f.live(p).accounts[0].inventories.zhiqing.premiumMaterialCount,4);
  saveUnitCounts(f.db,p.id,{accountId:'001',edition:'legacy',unitCount:Number.MAX_SAFE_INTEGER,revision:1});
  assert.equal(f.live(p).unitCount,null);
});

test('详情读已入账的本场轮次及操作回执，列表省略时间线，跨账户、跨场与排期外均隔离',t=>{
  const f=fixture(t), p=f.plan(), other=f.plan({anchor:'乙'}), run=f.monitor(0,{planId:p.id});
  const op=(sid,minute,source,status,observed=null)=>f.db.prepare(`INSERT INTO operations
    (id,sid,at,rev,pid,expected,desired,source,status,note,observed)
    VALUES(?,?,?,1,'501',1,0,?,?,'核对回读',?)`).run(randomUUID(),sid,stamp(minute),source,status,observed);
  f.point(run,1,{collectionStatus:'baseline'});
  f.point(run,2,{error:'本场采样失败'});
  f.point(run,3,{},'{}');
  f.point(run,60,{});
  op(run,4,'manual','uncertain');
  op(run,5,'auto','verified',0);
  for (const sid of [f.monitor(2,{planId:other.id}),f.monitor(2,{planId:p.id,accountId:'002'}),f.monitor(1,{})]) {
    f.point(sid,2,{});
    op(sid,3,'manual','verified',1);
  }
  op(run,60,'close','skipped');
  assert.equal(f.live(p,61).wall,undefined);
  const {samples,actions}=f.live(p,61,{detail:true}).wall;
  assert.deepEqual(samples.map(r=>[r.at,r.accountId,r.status]),[[stamp(2),'001','error'],[stamp(1),'001','baseline']]);
  assert.deepEqual(actions.map(r=>[r.at,r.accountId,r.source,r.status,r.observed]),[
    [stamp(5),'001','auto','verified',false],[stamp(4),'001','manual','uncertain',null],
  ]);
});

test('大屏按多次监控合并最新60条，未开场无操作和轮次',t=>{
  const f=fixture(t), p=f.plan(), first=f.monitor(0,{planId:p.id}), second=f.monitor(0,{planId:p.id,sampleSource:'api'});
  for (let i=0;i<120;i++) f.point(i%2===0?first:second,i/10,{});
  const {samples}=f.live(p,13,{detail:true}).wall;
  assert.equal(samples.length,60);
  assert.deepEqual(samples.map(s=>s.at),Array.from({length:60},(_,i)=>stamp((119-i)/10)));
  assert.deepEqual(f.live(p,-1,{detail:true}).wall,{samples:[],actions:[],activity:[]});
});

test('浏览器两版入选项目与单元的指标保留零值和失败，不进入投放单元盘点',t=>{
  const f=fixture(t), p=f.plan(), run=f.monitor(0,{planId:p.id});
  const browserEditions={standard:{status:'error',error:'读取失败',spendFen:null},
    marketing:{status:'ok',platformAt:stamp(2),statDate:'2026-12-01',spendFen:900,clicks:0,impressions:111,paid:0,
      projectCount:5,projects:[{id:'300',materialCount:55}]}};
  f.point(run,2,{source:'oceanengine-browser',collectionStatus:'partial',browserEditions});
  const view=f.live(p,3,{detail:true});
  const {browserReading}=view.accounts[0];
  assert.equal(browserReading.readAt,stamp(2));
  assert.equal(browserReading.editions.marketing.spendFen,900);
  assert.equal(browserReading.editions.marketing.paid,0);
  assert.equal(browserReading.editions.standard.status,'error');
  assert.equal(browserReading.editions.standard.spendFen,null);
  assert.equal(browserReading.editions.marketing.projects,undefined);
  assert.equal(view.unitCount,null);
});

test('显式错归属不能作为本户基线、日报、相邻速率或 API 阅读；未标归属的旧采样仍可用',t=>{
  const f=fixture(t,'orgalpha'), p=f.plan(), run=f.monitor(0,{planId:p.id});
  const daily={impressions:100,clicks:2,projectCount:1};
  f.point(run,0,{...daily,accountId:'002',collectionStatus:'baseline',spendFen:5000});
  f.point(run,1,{...daily,spendFen:100,deltaSpendFen:50,deltaPaid:2});
  f.point(run,2,{...daily,spendFen:170,deltaSpendFen:120,deltaPaid:3,recentSpendFen:70});
  const valid=f.live(p);
  assert.deepEqual([valid.spendFen,valid.orders,valid.measuredFrom,valid.projectDaily.spendFen],[70,1,stamp(1),170]);
  for (const conflict of [{sid:'另一监控'},{planId:'另一排期'},{company:'orgbravo'},
    {browserEditions:{standard:{advertiserId:'002'}}}]) {
    f.point(run,3,{...daily,...conflict,deltaSpendFen:999,spendFen:999});
    const latest=f.live(p);
    assert.deepEqual([latest.spendFen,latest.projectDaily.spendFen,latest.spendRateFenPerMinute],[null,170,null]);
    assert.equal(latest.accounts[0].browserReading,undefined);
  }
  f.point(run,4,{...daily,spendFen:250,deltaSpendFen:200,deltaPaid:4,recentSpendFen:80});
  assert.equal(f.live(p).spendRateFenPerMinute,null);
  for (const config of [{planId:p.id},{}]) {
    const foreign=f.monitor(5,{...config,company:'orgbravo'});
    f.point(foreign,6,{...daily,collectionStatus:'baseline',spendFen:9999});
  }
  const api=f.monitor(0,{planId:p.id,sampleSource:'api'});
  f.point(api,1,{...apiPair()[1],editionReports:{standard:{company:'orgbravo'}}});
  const view=f.live(p);
  assert.deepEqual([view.apiReading,view.accounts[0].apiReading,view.projectDaily.spendFen,view.spendFen],
    [undefined,undefined,250,150]);
});

test('短监控可见另一连接新入账或同刻补录的样本，保持半开场次、待入账隔离与相邻顺序',t=>{
  const f=fixture(t),p=f.plan(),sid=f.monitor(0,{planId:p.id});
  f.point(sid,0,{collectionStatus:'baseline',spendFen:100});
  f.point(sid,2,{spendFen:200,deltaSpendFen:100,deltaPaid:1,recentSpendFen:100});
  assert.equal(f.live(p).spendFen,100);
  const writer=openPrivateDb(f.directory,'dashboard.sqlite3');
  try {
    const write=writer.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,?,1,'{}',?,'off')");
    for (const [at,delta] of [[2,125],[60,9999]]) write.run(randomUUID(),sid,stamp(at),JSON.stringify({
      platformAt:stamp(at),statDate:'2026-12-01',collectionStatus:'ok',spendFen:100+delta,deltaSpendFen:delta,deltaPaid:1,
      recentSpendFen:25}));
    f.point(sid,4,{error:'待入账'},'{}');
    const live=f.live(p,61);
    assert.deepEqual([live.spendFen,live.orders,live.accounts[0].sampledAt,live.spendRateFenPerMinute],[125,1,stamp(2),null]);
    assert.deepEqual(enrichLivePlans(f.db,[],stamp(2)),[]);
  } finally {writer.close();}
});

test('迟到的监控和中间无数据的监控都不能重复累加早先监控覆盖的时段',t=>{
  const f=fixture(t),p=f.plan();
  const first=f.monitor(0,{planId:p.id}),middle=f.monitor(1,{planId:p.id}),last=f.monitor(2,{planId:p.id});
  for (const [id,from,to] of [[first,0,6],[last,3,4]]) {
    f.point(id,from,{collectionStatus:'baseline'});
    f.point(id,to,{spendFen:9010,deltaSpendFen:10,deltaPaid:1});
  }
  assert.equal(f.live(p).spendFen,null);
  f.point(middle,7,{collectionStatus:'baseline'});
  f.point(middle,8,{spendFen:9020,deltaSpendFen:20,deltaPaid:2});
  assert.equal(f.live(p).spendFen,null);
});

test('监控创建次序与平台窗口倒序时，实际接场的两段可合计；当前监控速率仍取最后创建者',t=>{
  const f=fixture(t),p=f.plan(),first=f.monitor(0,{planId:p.id}),second=f.monitor(1,{planId:p.id});
  const segment=(sid,from,to,delta)=>{
    f.point(sid,from,{collectionStatus:'baseline',spendFen:100});
    f.point(sid,to,{spendFen:100+delta,deltaSpendFen:delta,deltaPaid:1,recentSpendFen:delta});
  };
  segment(first,4,8,200);
  segment(second,2,4,60);
  let view=f.live(p);
  assert.deepEqual([view.spendFen,view.orders,view.measuredFrom,view.accounts[0].sampledAt,view.spendRateFenPerMinute],
    [260,2,stamp(2),stamp(4),30]);
  f.point(second,5,{spendFen:200,deltaSpendFen:100,deltaPaid:1,recentSpendFen:40});
  view=f.live(p);
  assert.deepEqual([view.spendFen,view.orders,view.spendRateFenPerMinute],[null,null,40]);
});
