import {candidateWindow} from './candidate.mjs';
import {channel} from 'node:diagnostics_channel';
import {setTimeout as sleep} from 'node:timers/promises';

export function projectReadQuotas(tenant, paths) {
  const quotas = {[paths.grants]: {qps: 3}, [paths.standard]: {qpm: 80}};
  if (tenant === 'orgalpha') quotas[paths.report] = {qps: 3};
  return quotas;
}

// 仅错开正式项目网关的目录与智擎列表读取。令牌、队列和退避仍由各自的网关独立核验。
export function projectReadDelay(tenant, op, paths, at) {
  if (op.type !== 'read') return 0;
  const half = op.path === 'directory' && op.ids.length ? 250 : op.path === paths.standard ? 536 : 0;
  if (!half) return 0;
  const offset = (at + (tenant === 'orgbravo' ? half : 0)) % (2 * half);
  return offset < half ? 0 : 2 * half - offset;
}

export async function staggerRead(tenant, op, paths, signal) {
  const delay = projectReadDelay(tenant, op, paths, Date.now());
  if (delay) await sleep(delay, undefined, {signal});
  signal.throwIfAborted();
}

const dimensionsAllowed = new Set(['developer_qpm', 'developer_qps', 'app_qps', 'app_qpm', 'ip_qps', 'ip_qpm',
  'advertiser_qps', 'advertiser_qpm', 'api_qps', 'api_qpm', 'system_qps', 'system_qpm']);

export function quotaHints(headers, at) {
  const raw = headers['x-ratelimit-dimension'];
  const dimension = typeof raw === 'string' ? raw.trim().toLowerCase() : null;
  const seconds = key => {
    const value = headers[key];
    if (typeof value !== 'string') return null;
    if (/^\d{1,6}(?:\.\d{1,3})?$/u.test(value)) return Number(value);
    if (key !== 'retry-after' || !/^[a-z]{3,9}, /iu.test(value)) return null;
    const delay = Date.parse(value) - at;
    return Number.isFinite(delay) ? Math.max(0, delay / 1000) : null;
  };
  const delays = ['retry-after', 'x-ratelimit-retryin'].map(seconds).filter(Number.isFinite);
  return {dimension: dimensionsAllowed.has(dimension) ? dimension : dimension ? 'other' : null,
    retrySec: delays.length ? Math.max(...delays) : null};
}

export function observeReadQuotas(server, paths, readStats) {
  const events = channel('http.client.response.finish');
  const tracked = [paths.grants, paths.standard, paths.report];
  const last = new Map();
  function observe({request, response}) {
    if (request?.method !== 'GET' || request.host !== 'api.oceanengine.com' ||
        typeof request.path !== 'string' || !response?.headers) return;
    const path = tracked.find(name => request.path.startsWith('/open_api/' + name + '?'));
    if (!path) return;
    const at = Date.now();
    const hints = quotaHints(response.headers, at);
    const key = path + (hints.retrySec > 0 ? '/retry' : hints.dimension ? '/' + hints.dimension : '/sample');
    const interval = !key.endsWith('/sample') ? 30_000 : path === paths.report ? 60_000 : Infinity;
    if (last.has(key) && at - last.get(key) < interval) return;
    last.set(key, at);
    if (path === paths.report) {
      const {requests, requestsLastMinute, limited, baseIntervalMs} = readStats().paths[path];
      Object.assign(hints, {requests, requestsLastMinute, limited, baseIntervalMs});
    }
    console.info('巨量接口频控响应头', JSON.stringify({path, ...hints}));
  }
  events.subscribe(observe);
  server.once('close', () => events.unsubscribe(observe));
}

const metrics = ['stat_cost', 'show_cnt', 'click_cnt', 'convert_cnt', 'game_pay_count'];
const dimensions = ['stat_time_day', 'cdp_project_id', 'cdp_promotion_id', 'project_id', 'promotion_id',
  'audience_adjustment_id', 'material_id'];
const dayMs = 86_400_000;

function check(value) {
  if (!value) throw Object.assign(new Error('调控读取参数无效'), {status: 400, kind: 'authorization'});
}

function timestamp(value, dateOnly) {
  check(typeof value === 'string' && (dateOnly ? /^\d{4}-\d{2}-\d{2}$/u :
    /^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/u).test(value));
  const utc = dateOnly ? value + 'T00:00:00' : value.replace(' ', 'T');
  const time = Date.parse(utc + 'Z');
  check(Number.isSafeInteger(time) && new Date(time).toISOString().slice(0, 19) === utc);
  return time;
}

function fields(values, allowed) {
  return Array.isArray(values) && values.length > 0 && values.length <= allowed.length &&
    new Set(values).size === values.length && values.every(field => allowed.includes(field));
}

function only(object, field) {
  return object && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).length === 1 && Object.hasOwn(object, field);
}

export function validateReadFields(p, log, path, params, roomBatchSize) {
  const dateOnly = path === p.costs;
  if (dateOnly || [p.rooms, p.report, log.list].includes(path)) {
    const from = timestamp(dateOnly ? params.start_date : params.start_time, dateOnly);
    const to = timestamp(dateOnly ? params.end_date : params.end_time, dateOnly);
    check(to >= from && Math.floor(to / dayMs) - Math.floor(from / dayMs) < 366 &&
      (path !== log.list || to - from <= 7 * dayMs));
  }
  if (path === log.detail) check(typeof params.second_log_id === 'string' && /^[1-9]\d{0,19}$/u.test(params.second_log_id));
  if (path === p.awemes) {
    const values = params.filtering?.auth_status;
    check(only(params.filtering, 'auth_status') && Array.isArray(values) &&
      values.length === 1 && values[0] === 'AUTHRIZED');
  }
  if (path === p.rooms) {
    const ids = params.filtering?.aweme_ids;
    check(only(params.filtering, 'aweme_ids') && Array.isArray(ids) && ids.length > 0 && ids.length <= roomBatchSize &&
      new Set(ids).size === ids.length && ids.every(id => typeof id === 'string' && /^[^\s\p{C}]{1,128}$/u.test(id)));
  }
  if (path === p.report) {
    const {order_by: orders} = params;
    check(fields(params.dimensions, dimensions) && fields(params.metrics, metrics) &&
      Array.isArray(orders) && orders.length >= 1 && orders.length <= 2 && orders.every(order =>
        order && typeof order === 'object' && Object.keys(order).length === 2 &&
        Object.hasOwn(order, 'field') && Object.hasOwn(order, 'type') && ['ASC', 'DESC'].includes(order.type) &&
        (params.dimensions.includes(order.field) || params.metrics.includes(order.field))));
  }
}

export function controlCandidateWindow() {
  const run = candidateWindow();
  let queue = Promise.resolve();
  let depth = 0;
  return async function submit(operation, signal) {
    if (depth >= 12) throw Object.assign(new Error('旁路请求排队已满'), {status: 503, kind: 'unavailable'});
    signal.throwIfAborted();
    depth++;
    const current = queue.then(() => run(operation, signal));
    queue = current.catch(() => {});
    try { return await current; } finally { depth--; }
  };
}
