import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchDailyReport } from '../src/observation/api-daily.mjs';

const scope = { advertiserId: '9876543210123456789', startDate: '2026-11-27', endDate: '2026-11-29' };
const emptyMetrics = { stat_cost: '0.00', show_cnt: '0', click_cnt: '0', convert_cnt: '0' };
const reported = [
  { stat_cost: '57.97', show_cnt: '310', click_cnt: '38', convert_cnt: '0' },
  { stat_cost: '16.76', show_cnt: '111', click_cnt: '10', convert_cnt: '0' },
];
const reportedTotal = { stat_cost: '74.73', show_cnt: '421', click_cnt: '48', convert_cnt: '0' };
const row = (date, metrics = {}) => ({
  dimensions: { stat_time_day: date },
  metrics: { stat_cost: '0.29', show_cnt: '19', click_cnt: 2, convert_cnt: '0', ...metrics },
});
const page = (rows, info = {}, total_metrics = emptyMetrics) => ({ rows, total_metrics, page_info: {
  page: 1, page_size: 20, total_number: rows.length, total_page: rows.length ? 1 : 0, ...info,
} });
const client = (...pages) => ({ get: async (_path, params) => {
  assert.ok(pages[params.page - 1], '发起了计划外查询');
  return pages[params.page - 1];
} });

test('请求完整户号的日粒度 BASIC_DATA，逐页精确汇总，不填补缺日', async () => {
  const requests = [];
  const result = await fetchDailyReport({ get: async (path, params) => {
    requests.push({ path, params });
    const item = params.page === 1 ? row('2026-11-29 00:00:00', reported[0]) : row('2026-11-27', reported[1]);
    return page([item], { page: params.page, page_size: 1, total_number: 2, total_page: 2 }, reportedTotal);
  } }, scope);
  assert.deepEqual(requests, [1, 2].map(page => ({
    path: 'v3.0/report/custom/get/',
    params: { advertiser_id: scope.advertiserId, data_topic: 'BASIC_DATA', dimensions: ['stat_time_day'],
      metrics: ['stat_cost', 'show_cnt', 'click_cnt', 'convert_cnt'], filters: [],
      start_time: '2026-11-27 00:00:00', end_time: '2026-11-29 23:59:59',
      order_by: [{ field: 'stat_cost', type: 'DESC' }], page_size: 20, page },
  })));
  assert.deepEqual(result, { source: 'oceanengine-api', ...scope, days: [
    { date: '2026-11-27', spendFen: 1676, impressions: 111, clicks: 10, conversions: 0 },
    { date: '2026-11-29', spendFen: 5797, impressions: 310, clicks: 38, conversions: 0 },
  ], totals: { spendFen: 7473, impressions: 421, clicks: 48, conversions: 0 } });
});

test('平台返回空报表时保留无日期，计数为零的实测行仍保留', async () => {
  for (const rows of [[], null, undefined]) {
    const response = page([]);
    if (rows === undefined) delete response.rows;
    else response.rows = rows;
    const report = await fetchDailyReport(client(response), scope);
    assert.deepEqual(report.days, []);
    assert.deepEqual(report.totals, { spendFen: 0, impressions: 0, clicks: 0, conversions: 0 });
  }
  const zero = row('2026-11-27', emptyMetrics);
  const report = await fetchDailyReport(client(page([zero])), scope);
  assert.deepEqual(report.days, [{ date: '2026-11-27', ...report.totals }]);
  const converted = row('2026-11-28', { stat_cost: '0.29', convert_cnt: '2', pay_cnt: '0' });
  const active = await fetchDailyReport(client(page([converted], {}, converted.metrics)), scope);
  assert.deepEqual(active.totals, { spendFen: 29, impressions: 19, clicks: 2, conversions: 2 });
});

test('拒绝损失精度的户号和无效日期，查询前校验', async () => {
  let calls = 0;
  for (const invalid of [{ advertiserId: 98765 }, { advertiserId: '12a' }, { startDate: '2026-11-02T00:00:00Z' },
    { startDate: '2026-02-29' }, { startDate: '2026-11-30' }]) {
    await assert.rejects(fetchDailyReport({ get() { calls++; } }, { ...scope, ...invalid }));
  }
  assert.equal(calls, 0);
});

test('分页不完整、日期重复或超出条件均不返回部分合计', async () => {
  const first = row('2026-11-27');
  const two = { total_number: 2, total_page: 2, page_size: 1 };
  for (const responses of [
    [{}], [{ rows: [] }], [{ page_info: {} }], [page([first], { total_number: 2 })],
    [{ ...page([]), rows: '' }], [page([], { total_page: 1 })], [page([], {}, reportedTotal)],
    [{ ...page([first]), rows: null }], [page([first], {}, {})],
    [page([first], { total_page: 4 })], [page([first], { page: 2 })],
    [page([first], two), page([first], { ...two, page: 2 })],
    [page([first], two), page([row('2026-11-28')], { ...two, page: 2, total_number: 3, total_page: 3 })],
    [page([first], two), page([row('2026-11-28')], { ...two, page: 2 }, reportedTotal)],
    [page([row('2026-10-31')])], [page([row('2026-11-27 99:77:33')])], [page([{}])],
  ]) await assert.rejects(fetchDailyReport(client(...responses), scope));
});

test('缺指标、负数、不足一分、非整数计数及汇总溢出均报错', async () => {
  for (const metrics of [{ stat_cost: null }, { stat_cost: '0.001' }, { stat_cost: '-2' },
    { show_cnt: '' }, { click_cnt: -1 }, { convert_cnt: '1.5' }, { show_cnt: '9007199254740992' }]) {
    await assert.rejects(fetchDailyReport(client(page([row('2026-11-27', metrics)])), scope), /须为/u);
  }
  await assert.rejects(fetchDailyReport(client(page([
    row('2026-11-27', { stat_cost: '90071992547409.91' }), row('2026-11-28'),
  ])), scope), /汇总/u);
});

test('平台汇总须与四项逐日合计一致，缺行不能算成功', async () => {
  const rows = [row('2026-11-29', reported[0]), row('2026-11-27', reported[1])];
  for (const field of Object.keys(reportedTotal)) {
    await assert.rejects(fetchDailyReport(client(page(rows, {}, { ...reportedTotal, [field]: '1' })), scope), /total_metrics/u);
  }
  const result = await fetchDailyReport(client(page(rows, {}, reportedTotal)), scope);
  assert.deepEqual(result.totals, { spendFen: 7473, impressions: 421, clicks: 48, conversions: 0 });
});

test('按指定投放版本获取同户同日的主题；无版本兼容旧营销日报',async()=>{
  const requested=[];
  const upstream={get:async(_path,params)=>{
    requested.push(params.data_topic);
    const spend=params.data_topic==='STD_BASIC_DATA'?'10.00':'7.00';
    const metrics={...emptyMetrics,stat_cost:spend};
    return page([row('2026-11-29',metrics)],{},metrics);
  }};
  for (const [edition,dataTopic,spend] of [['standard','STD_BASIC_DATA',1000],['marketing','BASIC_DATA',700]]) {
    const report=await fetchDailyReport(upstream,{...scope,edition});
    assert.equal(report.edition,edition);
    assert.equal(report.dataTopic,dataTopic);
    assert.equal(report.totals.spendFen,spend);
  }
  const legacy=await fetchDailyReport(upstream,scope);
  assert.equal(legacy.dataTopic,undefined);
  assert.equal(legacy.edition,undefined);
  assert.equal(legacy.totals.spendFen,700);
  for (const edition of [null,'','auto','toString',{}]) await assert.rejects(fetchDailyReport(upstream,{...scope,edition}),/版本/u);
  assert.deepEqual(requested,['STD_BASIC_DATA','BASIC_DATA','BASIC_DATA']);
});
