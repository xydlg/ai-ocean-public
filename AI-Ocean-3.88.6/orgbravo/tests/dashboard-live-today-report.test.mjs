import assert from 'node:assert/strict';
import test from 'node:test';
import {attachLivePlanRows,liveTodayReport,liveTodaySpend} from '../src/dashboard/web/live-wall.mjs';

const midnight=Date.parse('2026-12-03T16:00:00Z'),day='2026-12-04',now=midnight+360_000;
const values=(spendFen,impressions,clicks,conversions)=>({spendFen,impressions,clicks,conversions});
const blank=()=>values(null,null,null,null);
const emptyReport=()=>({total:blank(),marketing:blank(),standard:blank()});
const keys=Object.keys(blank());
function group(edition,totals,extra={}) {
  return {status:'ok',dailyDataTopic:edition==='marketing'?'BASIC_DATA':'STD_BASIC_DATA',totals,...extra};
}
function reading(accountId,marketing,standard,readAt=midnight) {
  return {accountId,readAt,statDate:day,status:'ok',reportEdition:'both',editionReports:{
    marketing:group('marketing',marketing),standard:group('standard',standard)}};
}
function plan(ids,scheduled=[]) {
  return {id:'local-plan',accountIds:ids,status:'live',startsAt:new Date(midnight-2000).toISOString(),
    endsAt:new Date(now+2000).toISOString(),scheduledCapture:{accounts:scheduled}};
}

test('今日账户日报按户和版别去重，合计四项独立指标，明细和场次增量不加入日报',()=>{
  const a=reading('001',values(10,20,30,3),values(2,4,6,0));
  const b=reading('2',values(1,3,5,0),values(8,4,2,1));
  const p=plan(['001','2','001'],[a,b,a,reading('1',values(99,99,99,9),values(99,99,99,9))]);
  p.accounts=[{accountId:'001',apiReading:a},{accountId:'2'}];
  p.aggregationRows={total:{spendFen:9999,orders:1000}};
  p.editionMetrics={marketing:{spendFen:10000,orders:300}};
  a.editionReports.marketing={...a.editionReports.marketing,status:'partial',errors:{ad:'广告页读取失败'}};
  assert.deepEqual(liveTodayReport(p,now),{
    marketing:values(11,23,35,3),standard:values(10,8,8,1),total:values(21,31,43,4)});
  assert.deepEqual(liveTodaySpend(p,now),{marketing:11,standard:10,total:21});
});

test('同户同版采信最新合格日报整组，缺失、负数和无效类型不从旧日报逐列回填',()=>{
  const a=reading('1',values(10,20,30,2),values(3,5,7,1));
  const b=reading('2',values(1,2,3,1),values(2,4,6,0));
  const p=plan(['1','2'],[a,b]);
  const newer=reading('1',values(4,5,6,0),values(999,999,999,999),midnight+60_000);
  // The failed daily in the other edition leaves its older eligible group in use.
  newer.editionReports.standard.errors={daily:'日报查询失败'};
  p.accounts=[{accountId:'1',apiReading:newer},{accountId:'2'}];
  for (const [i,key] of keys.entries()) {
    newer.editionReports.marketing.totals=values(4,5,6,0);
    newer.editionReports.marketing.totals[key]=[null,-1,'7',0.5][i];
    const m=values(5,7,9,1),s=values(5,9,13,1),total=values(10,16,22,2);
    m[key]=total[key]=null;
    assert.deepEqual(liveTodayReport(p,now),{marketing:m,standard:s,total},key);
  }
  newer.editionReports.marketing.totals=values(0,0,0,0);
  assert.deepEqual(liveTodayReport(p,now).marketing,values(1,2,3,1));
});

test('真实零保留，跨户或跨版相加超出安全整数时只使对应字段未知',()=>{
  const max=Number.MAX_SAFE_INTEGER;
  const a=reading('1',values(max,0,max,0),values(0,0,1,0));
  const b=reading('2',values(1,0,0,0),values(0,0,0,0));
  assert.deepEqual(liveTodayReport(plan(['1','2'],[a,b]),now),{
    marketing:values(null,0,max,0),standard:values(0,0,1,0),total:values(null,0,null,0)});
});

test('历史单版扁平日报和手动 BASIC_DATA 日报归标准版，按来源的户号、主题和时点验证',()=>{
  const p=plan(['01']);
  p.apiReading={accountId:'01',planId:p.id,readAt:midnight,statDate:day,status:'ok',reportEdition:'standard',
    legacyDailyDataTopic:'BASIC_DATA',...values(12,38,8,2)};
  assert.deepEqual(liveTodayReport(p,now),{marketing:values(12,38,8,2),standard:blank(),total:blank()});
  p.daily={accountId:'01',planId:p.id,readAt:midnight+10,date:day,status:'paused',totals:values(8,20,0,null)};
  assert.deepEqual(liveTodayReport(p,now).marketing,values(8,20,0,null));
  p.daily.accountId='1';
  assert.deepEqual(liveTodayReport(p,now).marketing,values(12,38,8,2));
  p.apiReading.dataTopic='STD_BASIC_DATA';
  assert.deepEqual(liveTodayReport(p,now),emptyReport());
});

test('任一户失去日报权限时擦除相应版别四项合计，其他版可独立使用',()=>{
  const a=reading('1',values(10,11,12,3),values(1,2,3,0));
  const b=reading('2',values(5,6,7,2),values(4,5,6,1));
  const p=plan(['1','2'],[a,b]);
  const revoked=reading('1',values(9,9,9,9),values(7,7,7,7),midnight+50);
  revoked.editionReports.marketing={status:'forbidden'};
  p.accounts=[{accountId:'1',apiReading:revoked},{accountId:'2',apiReading:b}];
  assert.deepEqual(liveTodayReport(p,now),{marketing:blank(),standard:values(11,12,13,8),total:blank()});
  revoked.status='forbidden';
  assert.deepEqual(liveTodayReport(p,now),emptyReport());
});

test('按北京时间跨日，忽略户号、排期、读取时间及日报主题不符的数据',()=>{
  const n=values(2,3,4,1);
  for (const changes of [{accountId:'2'},{planId:'other'},{readAt:midnight-1},{statDate:'2026-12-03'},
    {readAt:now+1},{status:'error'}]) {
    assert.deepEqual(liveTodayReport(plan(['1'],[{...reading('1',n,n),...changes}]),now),emptyReport());
  }
  const valid=reading('1',n,n),p=plan(['1'],[valid]);
  p.company='orgalpha';valid.company='orgbravo';
  assert.deepEqual(liveTodayReport(p,now),emptyReport());
  valid.company='orgalpha';
  valid.editionReports.marketing.dailyDataTopic='STD_BASIC_DATA';
  assert.deepEqual(liveTodayReport(p,now),{marketing:blank(),standard:n,total:blank()});
  assert.deepEqual(liveTodayReport(p,now+86_400_000),emptyReport());
  p.status='upcoming';
  assert.deepEqual(liveTodayReport(p,now),emptyReport());
});

test('裁去账户后的列表保留四字段快照和旧花费投影，旧快照只恢复有凭据的花费',t=>{
  t.mock.method(Date,'now',()=>now);
  const a=reading('1',values(10,30,14,3),values(2,3,5,1));
  const b=reading('2',values(5,7,9,2),values(3,4,6,1));
  const p=plan(['1','2'],[a,b]);
  p.accounts=[{accountId:'1',apiReading:reading('1',values(4,0,3,0),values(1,1,2,1),midnight+20)},{accountId:'2'}];
  const {accounts,...compact}=attachLivePlanRows(p);
  const report={marketing:values(9,7,12,2),standard:values(4,5,8,2),total:values(13,12,20,4)};
  assert.deepEqual(compact.todaySpendSnapshot.report,report);
  assert.deepEqual(compact.todaySpendSnapshot.amounts,{marketing:9,standard:4,total:13});
  assert.deepEqual(liveTodayReport(compact,now),report);
  const revoked={...compact,scheduledCapture:{accounts:[{accountId:'2',status:'forbidden'}]}};
  assert.deepEqual(liveTodayReport(revoked,now),emptyReport());
  const legacy={...compact,scheduledCapture:undefined,todaySpendSnapshot:{statDate:day,asOf:now,
    amounts:{marketing:0,standard:null,total:null}}};
  assert.deepEqual(liveTodayReport(legacy,now),{marketing:values(0,null,null,null),standard:blank(),total:blank()});
  assert.deepEqual(liveTodayReport(legacy,now+86_400_000),emptyReport());
});

test('压缩快照只在原公司、排期、账户集合和当日生效；新失权优先于快照',t=>{
  t.mock.method(Date,'now',()=>now);
  const n=values(1,2,3,4),a=reading('1',n,n),b=reading('2',n,n);
  const p={...plan(['1','2']),company:'orgbravo',accounts:[{accountId:'1',apiReading:a},{accountId:'2',apiReading:b}]};
  const {accounts,...list}=attachLivePlanRows(p);
  const expected=values(2,4,6,8);
  assert.deepEqual(liveTodayReport({...list,accountIds:['2','1']},now).standard,expected);
  for (const changes of [{company:'orgalpha'},{id:'other'},{accountIds:['1','3']}]) {
    assert.deepEqual(liveTodayReport({...list,...changes},now),emptyReport());
  }
  assert.deepEqual(liveTodayReport(list,now-1),emptyReport());
  list.scheduledCapture.accounts=[{...a,editionReports:{standard:{status:'forbidden'}}}];
  assert.deepEqual(liveTodayReport(list,now),{total:blank(),marketing:expected,standard:blank()});
  list.scheduledCapture.accounts=[{accountId:'2',status:'forbidden'}];
  assert.deepEqual(liveTodayReport(list,now),emptyReport());
});

test('出现晚于快照的新读数，整版缺少可重新计算的其他户时保留未知',t=>{
  t.mock.method(Date,'now',()=>now);
  const n=values(1,2,3,4),a=reading('1',n,n),b=reading('2',n,n);
  const p=plan(['1','2'],[b]);
  p.accounts=[{accountId:'1',apiReading:a},{accountId:'2'}];
  const {accounts,...list}=attachLivePlanRows(p);
  list.scheduledCapture.accounts=[reading('1',values(10,20,30,40),n,now+1),b];
  assert.deepEqual(liveTodayReport(list,now+1),emptyReport());
  list.scheduledCapture.accounts[1]={...b,readAt:now+1};
  assert.deepEqual(liveTodayReport(list,now+1),{
    marketing:values(11,22,33,44),standard:values(2,4,6,8),total:values(13,26,39,52)});
});
