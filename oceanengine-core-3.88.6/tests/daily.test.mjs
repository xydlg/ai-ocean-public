import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dateValue, fetchDailyReport, parseDailyQuery, readMetrics, summarizeDailyPages, validateReportRange,
} from '../api/ai/api-daily.mjs';

const query = { advertiserId: '9876543210123456789', startDate: '2026-12-31', endDate: '2027-01-01' };
const zero = { stat_cost: '0.00', show_cnt: 0, click_cnt: 0, convert_cnt: 0 };
const measured = { stat_cost: '10.09', show_cnt: '21', click_cnt: '3', convert_cnt: '2', pay_cnt: 1 };
const totals = { spendFen: 1009, impressions: 21, clicks: 3, conversions: 2 };
const row = (date, metrics) => ({ dimensions: { stat_time_day: date }, metrics });
const empty = { page_info: { page: 1, page_size: 20, total_page: 0, total_number: 0 }, total_metrics: zero };
const single = {
  page_info: { ...empty.page_info, total_page: 1, total_number: 1 },
  rows: [row(query.endDate, measured)], total_metrics: measured,
};

test('两版分别保留平台转化数和实际返回日期，省略版本时保留原结构', async () => {
  for (const [edition, dataTopic] of [['marketing', 'BASIC_DATA'], ['standard', 'STD_BASIC_DATA'], [undefined, undefined]]) {
    const input = new URLSearchParams(query);
    if (edition) input.set('edition', edition);
    const report = await summarizeDailyPages(parseDailyQuery(input), [single]);
    assert.deepEqual(report, {
      source: 'oceanengine-api', ...query, ...(edition && { edition, dataTopic }),
      days: [{ date: query.endDate, ...totals }], totals,
    });
  }
});

test('空报表须有明确零汇总，实测为零的日期保留', async () => {
  const zeros = { spendFen: 0, impressions: 0, clicks: 0, conversions: 0 };
  for (const page of [empty, { ...empty, rows: null }, { ...empty, rows: [] }]) {
    const report = await summarizeDailyPages(query, [page]);
    assert.deepEqual(report.days, []);
    assert.deepEqual(report.totals, zeros);
  }
  const page = { ...single, rows: [row(query.startDate, zero)], total_metrics: zero };
  assert.deepEqual((await summarizeDailyPages(query, [page])).days, [{ date: query.startDate, ...zeros }]);
  for (const total_metrics of [undefined, null, {}, { ...zero, show_cnt: null }, measured]) {
    await assert.rejects(summarizeDailyPages(query, [{ ...empty, total_metrics }]));
  }
  await assert.rejects(summarizeDailyPages(query, [{ ...single, rows: null }]), /行数组/u);
});

test('按自然日校验跨年、闰年、夏令时切换日和查询上限', () => {
  const days = (start, end) => validateReportRange(query.advertiserId, start, end, 'standard');
  assert.equal(days(query.startDate, query.endDate), 2);
  assert.equal(days('2024-01-01', '2024-12-31'), 366);
  assert.equal(days('2026-03-08', '2026-03-09'), 2);
  assert.equal(days('2026-11-01', '2026-11-02'), 2);
  for (const day of ['0000-01-01', '2026-02-29', '2024-04-31', '2026-11-01T00:00:00Z', new Date(0)]) {
    assert.throws(() => dateValue(day), TypeError);
  }
  assert.throws(() => days('2024-01-01', '2025-01-01'), { status: 400 });
  assert.throws(() => days(query.endDate, query.startDate), { status: 400 });
});

test('日报户号、日期和版本参数不允许重复或歧义', () => {
  for (const input of [{ advertiserId: '0' }, { advertiserId: '01' }, { advertiserId: '1'.repeat(21) },
    { edition: 'toString' }, { edition: '' }, { unexpected: '1' }]) {
    assert.throws(() => parseDailyQuery(new URLSearchParams({ ...query, ...input })), { status: 400 });
  }
  const params = new URLSearchParams({ ...query, edition: 'marketing' });
  params.append('edition', 'standard');
  assert.throws(() => parseDailyQuery(params), { status: 400 });
});

test('直接取数也先校验户号、区间和版本', async () => {
  for (const invalid of [{ advertiserId: '0' }, { advertiserId: '012' }, { advertiserId: 1 },
    { startDate: '2025-12-31' }, { startDate: new Date(0) }, { edition: null }]) {
    await assert.rejects(fetchDailyReport(undefined, { ...query, ...invalid }), { status: 400 });
  }
});

test('跨日查询拒绝越界日期、非零点时间和带时区的日期维度', async () => {
  for (const day of ['2026-12-30', '2027-01-02', '2026-12-31 23:59:59', '2027-01-01T00:00:00Z']) {
    await assert.rejects(summarizeDailyPages(query, [{ ...single, rows: [row(day, measured)] }]), /日期|stat_time_day/u);
  }
});

test('金额原文精确到分，计数不能缺失、带小数或溢出', () => {
  const fen = stat_cost => readMetrics({ ...zero, stat_cost }).spendFen;
  assert.equal(fen('90071992547409.91'), Number.MAX_SAFE_INTEGER);
  assert.equal(fen('1.2e-1'), 12);
  assert.equal(fen('0.2900'), 29);
  for (const value of [null, '', -1, '1e-3', '0.010000000000000001', '90071992547409.92', 2 ** 46]) {
    assert.throws(() => fen(value), TypeError);
  }
  for (const value of [undefined, null, false, '', -1, '0.1', '9007199254740992']) {
    assert.throws(() => readMetrics({ ...zero, convert_cnt: value }), TypeError);
  }
});

const first = {
  page_info: { page: 1, page_size: 1, total_number: 2, total_page: 2 },
  rows: [row(query.endDate + ' 00:00:00', measured)], total_metrics: measured,
};
const last = {
  page_info: { ...first.page_info, page: 2 },
  rows: [row(query.startDate + 'T00:00:00', zero)], total_metrics: measured,
};

test('跨页按日期排序，缺页、多页、重复日期、分页变化和汇总变化均失败', async () => {
  const report = await summarizeDailyPages(query, [first, last]);
  assert.deepEqual(report.days.map(day => day.date), [query.startDate, query.endDate]);
  assert.deepEqual(report.totals, totals);
  for (const pages of [
    [], [first], [last], [first, first], [first, last, last], [first, { ...last, rows: [] }],
    [first, { ...last, rows: first.rows }], [first, { ...last, total_metrics: zero }],
    [{ ...empty, page_info: { ...empty.page_info, total_page: 1 } }],
  ]) await assert.rejects(summarizeDailyPages(query, pages));
  const changed = { ...last, page_info: { ...last.page_info, total_page: 3, total_number: 3 } };
  await assert.rejects(summarizeDailyPages({ ...query, endDate: '2027-01-02' }, [first, changed]), /翻页期间/u);
});

test('逐日四项合计均须与完整汇总一致，拒绝合计溢出', async () => {
  for (const field of Object.keys(zero)) {
    for (const value of [undefined, 0]) {
      const total_metrics = { ...measured, [field]: value };
      await assert.rejects(summarizeDailyPages(query, [{ ...single, total_metrics }]), /须为|total_metrics/u);
    }
  }
  const rows = [row(query.startDate, { ...zero, stat_cost: '90071992547409.91' })];
  await assert.rejects(summarizeDailyPages(query, [first, { ...last, rows }]), /汇总/u);
});
