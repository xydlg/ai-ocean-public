const reportPath = 'v3.0/report/custom/get/';
const pageSize = 20;
export const basicReportTopics = Object.freeze({standard:'STD_BASIC_DATA',marketing:'BASIC_DATA'});
export const validReportId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/u.test(value);

export function dateValue(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)) {
    throw new TypeError('报表日期须为 YYYY-MM-DD');
  }
  const time = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) {
    throw new TypeError('报表日期无效');
  }
  return time;
}

const badQuery = message => Object.assign(new Error(message), {status:400});

export function validateReportRange(advertiserId,startDate,endDate,edition) {
  if (edition !== undefined && (typeof edition !== 'string' || !Object.hasOwn(basicReportTopics,edition))) {
    throw badQuery('日报版本须选智擎版或标准版');
  }
  if (!validReportId(advertiserId)) throw badQuery('账户日报需要完整数字户号和有效日期');
  let days;
  try { days = (dateValue(endDate) - dateValue(startDate)) / 86_400_000 + 1; }
  catch { throw badQuery('账户日报需要完整数字户号和有效日期'); }
  if (days < 1 || days > 366) throw badQuery('日报查询区间须为连续的 1 至 366 天');
  return days;
}

export function parseDailyQuery(query) {
  const keys = ['advertiserId','startDate','endDate'];
  if (query.has('edition')) keys.push('edition');
  if (query.size !== keys.length || !keys.every(key => query.has(key))) {
    throw badQuery('请核对日报参数，户号、日期和可选版本各传一次');
  }
  const params = Object.fromEntries(query);
  validateReportRange(params.advertiserId,params.startDate,params.endDate,params.edition);
  return params;
}

function nonnegativeInteger(value, field) {
  if (typeof value === 'string' && /^\d+(?:\.0+)?$/u.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(field + ' 须为非负安全整数');
  return value;
}

// At 2^46 yuan the spacing of binary64 numbers exceeds one cent.
export const ambiguousCentYuan = 2 ** 46;

function spendFen(value) {
  if (typeof value === 'number' && value >= ambiguousCentYuan) {
    throw new TypeError('stat_cost 数字无法区分相邻分值，请保留上游十进制金额原文');
  }
  const decimal = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  const amount = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(decimal);
  if (!amount) throw new TypeError('stat_cost 须为精确到分的非负金额');
  const fraction = amount[2] ?? '';
  const digits = (amount[1] + fraction).replace(/^0+/u, '');
  if (!digits) return 0;
  const centDigits = digits.length - fraction.length + Number(amount[3] ?? 0) + 2;
  if (centDigits < 1 || /[1-9]/u.test(digits.slice(centDigits))) throw new TypeError('stat_cost 须为精确到分的非负金额');
  if (centDigits > 16) throw new TypeError('stat_cost（分）须为非负安全整数');
  return nonnegativeInteger(Number(digits.slice(0, centDigits).padEnd(centDigits, '0')), 'stat_cost（分）');
}

export function readMetrics(metrics) {
  return {
    spendFen: spendFen(metrics?.stat_cost),
    impressions: nonnegativeInteger(metrics?.show_cnt, 'show_cnt'),
    clicks: nonnegativeInteger(metrics?.click_cnt, 'click_cnt'),
    conversions: nonnegativeInteger(metrics?.convert_cnt, 'convert_cnt'),
  };
}

function readDay(row, startDate, endDate) {
  const statTime = row?.dimensions?.stat_time_day;
  const match = typeof statTime === 'string' && /^(\d{4}-\d{2}-\d{2})(?:[ T]00:00:00)?$/u.exec(statTime);
  if (!match) throw new TypeError('报表行缺少有效的 stat_time_day');
  const date = match[1];
  dateValue(date);
  if (date < startDate || date > endDate) throw new Error('报表日期超出请求范围');
  return { date, ...readMetrics(row.metrics) };
}

async function* dailyPages(client, { advertiserId, startDate, endDate, edition }) {
  const params = {
    advertiser_id: advertiserId,
    data_topic: basicReportTopics[edition ?? 'marketing'],
    dimensions: ['stat_time_day'],
    metrics: ['stat_cost', 'show_cnt', 'click_cnt', 'convert_cnt'],
    filters: [],
    start_time: startDate + ' 00:00:00',
    end_time: endDate + ' 23:59:59',
    order_by: [{ field: 'stat_cost', type: 'DESC' }],
    page_size: pageSize,
  };
  for (let page = 1; ; page++) {
    const data = await client.get(reportPath, { ...params, page });
    yield data;
    if (page >= data.page_info.total_page) return;
  }
}

export async function summarizeDailyPages({ advertiserId, startDate, endDate, edition }, responses) {
  const rangeDays = validateReportRange(advertiserId, startDate, endDate, edition);
  const totals = { spendFen: 0, impressions: 0, clicks: 0, conversions: 0 };
  const days = new Map();
  let firstPage;
  let page = 0;
  for await (const data of responses) {
    page++;
    const info = data?.page_info;
    if (!info) throw new Error('报表缺少分页信息');
    const current = nonnegativeInteger(info.page, 'page');
    const size = nonnegativeInteger(info.page_size, 'page_size');
    const count = nonnegativeInteger(info.total_number, 'total_number');
    const pages = nonnegativeInteger(info.total_page, 'total_page');
    const platformTotals = readMetrics(data.total_metrics);
    // 零行的探针只记录了总数和零汇总。仅在这些证据齐全时兼容省略的 rows。
    const empty = count === 0 && pages === 0 && Object.values(platformTotals).every(value => value === 0);
    const rows = data.rows == null && empty ? [] : data.rows;
    if (!Array.isArray(rows)) throw new Error('报表缺少行数组');
    if (current !== page || page > Math.max(1, pages) || size < 1 || count > rangeDays ||
        (count === 0 ? !empty : pages !== Math.ceil(count / size)) ||
        rows.length !== Math.min(size, count - (page - 1) * size)) {
      throw new Error('报表分页、范围或行数不一致');
    }
    if (firstPage && (size !== firstPage.size || count !== firstPage.count || pages !== firstPage.pages ||
        Object.keys(totals).some(field => platformTotals[field] !== firstPage.platformTotals[field]))) {
      throw new Error('翻页期间报表汇总或分页信息变化');
    }
    firstPage ??= { size, count, pages, platformTotals };
    for (const row of rows) {
      const day = readDay(row, startDate, endDate);
      if (days.has(day.date)) throw new Error('报表日期重复，无法完整汇总');
      days.set(day.date, day);
      for (const field of Object.keys(totals)) {
        totals[field] = nonnegativeInteger(totals[field] + day[field], field + ' 汇总');
      }
    }
  }
  if (!firstPage || page !== Math.max(1, firstPage.pages)) throw new Error('报表分页不完整');
  if (Object.keys(totals).some(field => totals[field] !== firstPage.platformTotals[field])) {
    throw new Error('逐日合计与平台 total_metrics 不符');
  }
  return { source: 'oceanengine-api', advertiserId, startDate, endDate,
    ...(edition !== undefined && { edition, dataTopic: basicReportTopics[edition] }),
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)), totals };
}

export async function fetchDailyReport(client, { advertiserId, startDate, endDate, edition }) {
  const query = { advertiserId, startDate, endDate, edition };
  return summarizeDailyPages(query, dailyPages(client, query));
}
