import {ambiguousCentYuan, dateValue, validReportId} from '../observation/api-daily.mjs';

export const oceanPaths = Object.freeze({
  identity: '2/user/info/',
  grants: 'oauth2/advertiser/get/',
  enterprise: 'v3.0/ebp/advertiser_all/list/',
  customer: 'v3.0/customer_center/account/list/',
  advertiser: '2/advertiser/info/',
  costs: 'v3.0/near_realtime_cost/get/',
  awemes: '2/tools/aweme_auth_list/',
  rooms: 'v3.0/report/live_room/analysis/get/',
  standard: 'v3.0/std_project/list/',
  marketing: 'v3.0/promotion/list/',
  parents: 'v3.0/project/list/',
  tools: 'v3.0/oc_project/std_project/tools/get/',
  audience: 'v3.0/oc_project/tools_audience/list/',
  report: 'v3.0/report/custom/get/',
  reportConfig: 'v3.0/report/custom/config/get/',
});

export const oceanLogPaths = Object.freeze({
  list: '2/tools/log_search/',
  detail: '2/tools/log_search/detail/get/',
});
export const isOceanLogPath = path => path === oceanLogPaths.list || path === oceanLogPaths.detail;
export const oceanReadPaths = Object.freeze([...Object.values(oceanPaths), ...Object.values(oceanLogPaths)]);

export class OceanAccessError extends Error {}
export class OceanGrantUnavailableError extends OceanAccessError {}
export class OceanAccountError extends Error {}
export class OceanAwemeChangeError extends Error {}
export class OceanDeadlineError extends Error {}
export class OceanPageTotalChange extends Error {}

export function checkReadLimit(signal) {
  if (!signal.aborted) return;
  if (signal.reason instanceof OceanAccessError) throw signal.reason;
  const error = new OceanDeadlineError('企业甲巨量引擎采集超时');
  if (signal.reason instanceof DOMException && signal.reason.name === 'AbortError') error.cancelled = true;
  throw error;
}

export function requireId(value) {
  if (!validReportId(value)) throw new TypeError('广告户号须为完整十进制字符串');
  return value;
}

const decimalId = value => Number.isSafeInteger(value) ? String(value) : value;

export function exactId(value) {
  const id = decimalId(value);
  if (!validReportId(id)) throw new Error('巨量引擎返回的对象 ID 无效');
  return id;
}

export function optionalId(value) {
  return value == null || value === '' || value === '0' || value === 0 || value === '-' ? null : exactId(value);
}

export function checkAccount(record, accountId) {
  const id = decimalId(record?.advertiser_id);
  if (id != null && (!validReportId(id) || id !== accountId)) throw new OceanAccountError('巨量引擎返回了范围外的广告户');
}

export function label(value) {
  return typeof value === 'string' && value.length <= 1024 && !/\p{C}/u.test(value)
    ? value.trim() || null : null;
}

export function handle(value) {
  return typeof value === 'string' && /^.{1,128}$/u.test(value) && !/[\s\p{C}]/u.test(value) ? value : null;
}

export function amountFen(value) {
  if (value == null || value === '' || value === '-') return null;
  if (typeof value !== 'string' && (typeof value !== 'number' || value >= ambiguousCentYuan)) {
    throw new Error('巨量引擎金额无法精确换算为分');
  }
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(String(Object.is(value, -0) ? 0 : value));
  if (!match) throw new Error('巨量引擎金额格式无效');
  const fraction = match[2] ?? '';
  const digits = (match[1] + fraction).replace(/^0+/u, '');
  if (!digits) return 0;
  const cents = digits.length - fraction.length + Number(match[3] ?? 0) + 2;
  if (cents < 1 || cents > 16 || /[1-9]/u.test(digits.slice(cents))) {
    throw new Error('巨量引擎金额无法精确换算为分');
  }
  return safeCount(Number(digits.slice(0, cents).padEnd(cents, '0')));
}

export function safeCount(value) {
  if (typeof value === 'string' && /^\d+(?:\.0+)?$/u.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('巨量引擎返回的计数超出有效范围');
  return value;
}

export function dayRange(day, daysBack) {
  const midnight = dateValue(day);
  const since = new Date(midnight - daysBack * 86_400_000).toISOString().slice(0, 10);
  return {start_time: since + ' 00:00:00', end_time: day + ' 23:59:59'};
}

export function idArray(ids) {
  return '[' + ids.join(',') + ']';
}

export async function readPages(get, path, params, {field, size, nested, maxPages, requireTotal, expectedPages, checkChange}, visit) {
  const rows = [];
  let previous;
  for (let page = 1; ; page++) {
    const paging = {page, page_size: size};
    const data = await get(path, {...params, ...(nested ? {page_info: paging} : paging)});
    if (params.advertiser_id) checkAccount(data, params.advertiser_id);
    const info = data?.page_info;
    const total = info?.total_number ?? null;
    const pages = info?.total_page;
    const list = data?.[field] ?? (total === 0 ? [] : null);
    const changed = previous && previous.total !== total;
    const inspect = changed && checkChange && page === 2 && pages === 2 && size === 100 &&
      previous.total >= 101 && previous.total <= 200 && total >= 101 && total <= 200;
    if (info?.page !== page || info.page_size !== size || !Number.isSafeInteger(pages) || pages < 0 ||
        pages > maxPages || page > Math.max(1, pages) || !Array.isArray(list) || list.length > size ||
        expectedPages !== undefined && pages !== expectedPages || previous && previous.pages !== pages || changed && !inspect) {
      throw new Error('巨量引擎分页信息不完整或发生变化');
    }
    if (total === null) {
      if (requireTotal || (pages === 0 ? list.length !== 0 :
        page < pages ? list.length !== size : list.length === 0)) {
        throw new Error('巨量引擎分页缺少有效总数或明细');
      }
    } else if (!Number.isSafeInteger(total) || total < 0 ||
      (total === 0 ? pages > 1 : pages !== Math.ceil(total / size)) ||
      list.length !== Math.min(size, total - (page - 1) * size)) {
      throw new Error('巨量引擎分页行数与总数不一致');
    }
    for (const row of list) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('巨量引擎返回了无效明细');
      if (params.advertiser_id) checkAccount(row, params.advertiser_id);
      if (!changed && (!visit || checkChange)) rows.push(row);
    }
    if (inspect) {
      checkChange(rows, list, total - previous.total);
      throw new OceanPageTotalChange('巨量引擎两页报表总数发生变化');
    }
    if (visit) for (const row of list) visit(row);
    previous = {pages, total};
    if (page >= pages) return rows;
  }
}
