import {businessResult, measureRead} from '../outbound.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
import {platformBusinessRetrySeconds, platformRetrySeconds} from '../ai/report-service.mjs';
import {dateValue} from '../ai/api-daily.mjs';
import {accountId, fields, requireMaterial} from './policy.mjs';
import {videoSignature} from './video-signature.mjs';

const ACCOUNT = '2/advertiser/info/';
const VIDEO = '2/file/video/get/';
const CONFIG = 'v3.0/report/custom/config/get/';
const REPORT = 'v3.0/report/custom/get/';
const PROJECT = 'v3.0/project/list/';
const AUDIT = 'v3.0/promotion/list/';
const AWEME = '2/tools/aweme_auth_list/';
const LIVE = 'v3.0/report/live_room/analysis/get/';
const page = ['page', 'page_size'];
const times = ['start_time', 'end_time'];
const specifications = new Map([
  [ACCOUNT, ['advertiser_ids', 'fields']],
  [VIDEO, ['advertiser_id', 'filtering', ...page]],
  [CONFIG, ['advertiser_id', 'data_topics']],
  [REPORT, ['advertiser_id', 'data_topic', 'dimensions', 'metrics', 'filters', 'order_by', ...times, ...page]],
  [PROJECT, ['advertiser_id', 'filtering', 'fields', ...page]],
  [AUDIT, ['advertiser_id', 'filtering', 'fields', 'cursor', 'count']],
  [AWEME, ['advertiser_id', ...page]],
  [LIVE, ['advertiser_id', 'filtering', 'fields', ...times, ...page]],
]);
const maxResponse = 4 * 1024 * 1024;
const hourFields = ['stat_time_hour', 'stat_hour', 'hour'];
const impressionFields = ['show_cnt', 'show', 'show_count'];
const clickFields = ['click_cnt', 'click_count'];
const hourExtras = [impressionFields, clickFields];
const dayExtras = [...hourExtras, ['play_count', 'play_cnt'], ['convert_count', 'convert_cnt']];
const baseMetrics = ['stat_cost', 'game_pay_count'];
const bidFields = ['bid', 'cpa_bid', 'deep_cpabid'];
const auditFields = ['promotion_id', 'promotion_materials'];
const promotionFields = ['promotion_id', 'project_id', 'materials_type', 'promotion_materials', ...bidFields, 'status'];
const liveFields = ['std_ad_cost_amount_td', 'std_app_game_pay_cnt_td'];
const liveDay = ['cdp_promotion_id', 'cdp_promotion_live_type', 'external_action'];
const liveDimensions = [liveDay, ['stat_time_hour'], [...liveDay, 'stat_time_hour']];
const input = condition => requireMaterial(condition, 400);
const output = condition => requireMaterial(condition, 502);
const exact = (values, expected) => Array.isArray(values) && values.length === expected.length &&
  expected.every((value, index) => values[index] === value);

function range(params, maxDays, withTime) {
  const {start_time: start, end_time: end} = params;
  input(typeof start === 'string' && typeof end === 'string');
  const first = start.slice(0, 10), last = end.slice(0, 10);
  input(start === first + (withTime ? ' 00:00:00' : '') && end === last + (withTime ? ' 23:59:59' : ''));
  let span;
  try { span = dateValue(last) - dateValue(first); } catch { input(false); }
  input(span >= 0 && span < maxDays * 86_400_000);
}

function singleAweme(ids) {
  return Array.isArray(ids) && ids.length === 1 && typeof ids[0] === 'string' && /^\d{1,32}$/u.test(ids[0]);
}

function report(params) {
  const {dimensions, metrics, filters, order_by: order} = params;
  input(Array.isArray(dimensions) && Array.isArray(order) && order.length === 1 &&
    fields(order[0], ['field', 'type']) && order[0].field === dimensions[0] && order[0].type === 'ASC');
  if (params.data_topic === 'BASIC_DATA') {
    input(liveDimensions.some(group => exact(dimensions, group)) && exact(metrics, baseMetrics));
    input(Array.isArray(filters) && filters.length === 1 && fields(filters[0], ['field', 'type', 'operator', 'values']));
    const filter = filters[0];
    input(filter.field === 'aweme_id' && singleAweme(filter.values) &&
      (filter.type === 2 && filter.operator === 7 || filter.type === 'STRING' && filter.operator === 'IN'));
    range(params, 1, false);
    return;
  }
  input(params.data_topic === 'MATERIAL_DATA' && exact(filters, []) && dimensions.length === 2);
  const [time, material] = dimensions;
  range(params, 7, params.start_time?.length === 19);
  const daily = time === 'stat_time_day';
  input(daily ? material === 'video_material_id' :
    hourFields.includes(time) && ['material_id', 'video_material_id'].includes(material));
  input(Array.isArray(metrics) && exact(metrics.slice(0, 2), baseMetrics));
  // The Java workers select at most one available alias per optional metric, in order.
  let next = baseMetrics.length;
  for (const aliases of daily ? dayExtras : hourExtras) if (aliases.includes(metrics[next])) next++;
  input(next === metrics.length);
}

export function validateQuery(body) {
  input(fields(body, ['route', 'params']));
  const {route, params} = body;
  const keys = specifications.get(route);
  input(keys && fields(params, keys));
  const query = {...params};
  let account;
  if (route === ACCOUNT) {
    input(Array.isArray(params.advertiser_ids) && params.advertiser_ids.length === 1 &&
      (exact(params.fields, ['id', 'name', 'note']) || exact(params.fields, ['id', 'name', 'note', 'status'])));
    account = accountId(params.advertiser_ids[0]);
    query.advertiser_ids = [JSON.rawJSON(account)];
  } else {
    account = accountId(params.advertiser_id);
    query.advertiser_id = account;
  }
  if (keys.includes('page')) {
    const live = route === LIVE || route === AWEME || route === REPORT && params.data_topic === 'BASIC_DATA';
    const maxPage = route === PROJECT ? 10_000 : live ? 1000 : 100;
    input(Number.isSafeInteger(params.page) && params.page >= 1 && params.page <= maxPage && params.page_size === 100);
  }
  const {filtering} = params;
  if (route === VIDEO) {
    input(fields(filtering, times));
    range(filtering, 8, false);
  } else if (route === CONFIG) {
    input(exact(params.data_topics, ['MATERIAL_DATA']) || exact(params.data_topics, ['BASIC_DATA']));
  } else if (route === REPORT) {
    report(params);
  } else if (route === PROJECT) {
    input(fields(filtering, ['status']) && filtering.status === 'PROJECT_STATUS_ALL' &&
      exact(params.fields, ['project_id', 'delivery_setting']));
  } else if (route === AUDIT) {
    input(fields(filtering, ['status_first']) && filtering.status_first === 'PROMOTION_STATUS_ALL' &&
      (exact(params.fields, auditFields) || exact(params.fields, promotionFields)) && params.count === 20);
    const cursor = Number.isSafeInteger(params.cursor) ? String(params.cursor) : params.cursor;
    input(typeof cursor === 'string' && /^(?:0|[1-9]\d{0,18})$/u.test(cursor) && BigInt(cursor) <= 9223372036854775807n);
    query.cursor = cursor;
  } else if (route === LIVE) {
    const required = ['aweme_ids', 'first_flow_category'];
    input((fields(filtering, required) || fields(filtering, [...required, 'room_ids'])) &&
      filtering.first_flow_category === 'AD' && singleAweme(filtering.aweme_ids) && exact(params.fields, liveFields));
    if (Object.hasOwn(filtering, 'room_ids')) {
      input(Array.isArray(filtering.room_ids) && filtering.room_ids.length === 1);
      const [raw] = filtering.room_ids;
      const id = Number.isSafeInteger(raw) ? String(raw) : raw;
      input(typeof id === 'string' && /^[1-9]\d{0,31}$/u.test(id));
      query.filtering = {...filtering, room_ids: [JSON.rawJSON(id)]};
    }
    range(params, 8, true);
  }
  const encoded = new URLSearchParams(keys.map(key => [key, typeof query[key] === 'string' ? query[key] : JSON.stringify(query[key])]));
  return {account, route, params, path: '/open_api/' + route + '?' + encoded};
}

function scalar(value) {
  output(value === null || typeof value !== 'object' || JSON.isRawJSON(value));
  return value;
}

function pick(record, names, nested = {}) {
  output(record && typeof record === 'object' && !Array.isArray(record) && !JSON.isRawJSON(record));
  const result = {};
  for (const name of names) if (Object.hasOwn(record, name)) result[name] = scalar(record[name]);
  for (const [name, project] of Object.entries(nested)) {
    if (Object.hasOwn(record, name)) result[name] = record[name] === null ? null : project(record[name]);
  }
  return result;
}

function rows(project) {
  return values => {
    output(Array.isArray(values));
    return values.map(project);
  };
}

function checkId(row, key, expected) {
  if (!Object.hasOwn(row, key)) return;
  const id = row[key];
  output((JSON.isRawJSON(id) ? id.rawJSON : id) === expected);
}

function projectData(data, {route, account, params}, uploadQuery) {
  const pagination = {page_info: info => pick(info, ['page', 'page_size', 'total_page', 'total_number'])};
  const scopedRows = project => rows(row => {
    checkId(row, 'advertiser_id', account);
    return project(row);
  });
  if (route === ACCOUNT) {
    const accounts = scopedRows(row => {
      checkId(row, 'id', account);
      output(Object.hasOwn(row, 'id') || Object.hasOwn(row, 'advertiser_id'));
      return pick(row, ['advertiser_id', 'id', 'name', 'note', 'remark', 'status']);
    });
    return Array.isArray(data) ? accounts(data) : pick(data, [], {advertiser_list: accounts, list: accounts});
  }
  checkId(data, 'advertiser_id', account);
  if (route === VIDEO) {
    const ids = new Set();
    if (uploadQuery) {
      const records = data.video_list ?? data.list;
      const pages = data.page_info;
      const integer = value => JSON.isRawJSON(value) && /^(0|[1-9]\d{0,6})$/u.test(value.rawJSON)
        ? Number(value.rawJSON) : null;
      const total = integer(pages?.total_page);
      output(Array.isArray(records) && records.length <= 100 &&
        (data.video_list === undefined || data.list === undefined) && total !== null && total <= 100 &&
        (total === 0 ? params.page === 1 && !records.length : params.page <= total && (total === 1 || records.length > 0)) &&
        (pages.page == null || integer(pages.page) === params.page) &&
        (pages.page_size == null || integer(pages.page_size) === 100));
      if (pages.total_number != null) {
        const count = integer(pages.total_number);
        output(count !== null && (Math.ceil(count / 100) === total || !count && total === 1) &&
          records.length === Math.min(100, count - (params.page - 1) * 100));
      }
    }
    const videos = scopedRows(row => {
      const signature = videoSignature(row);
      if (uploadQuery) {
        const id = JSON.isRawJSON(row.material_id) ? row.material_id.rawJSON : row.material_id;
        output(signature && typeof id === 'string' && /^[1-9]\d{0,19}$/u.test(id) && !ids.has(id));
        ids.add(id);
        // 正式 Java 在摘要不匹配时会按同名文件认领。查重只交付可核实的摘要。
        return {material_id: row.material_id, video_signature: signature};
      }
      const result = pick(row, ['material_id', 'video_signature', 'video_siganture', 'md5',
        'filename', 'file_name', 'material_name']);
      if (signature) result.video_signature = signature;
      return result;
    });
    return pick(data, [], {...pagination, video_list: videos, list: videos});
  }
  if (route === CONFIG) {
    const [topic] = params.data_topics;
    const exclusions = {exclusion_dims: rows(scalar), exclusion_metrics: rows(scalar)};
    const metadata = rows(item => topic === 'BASIC_DATA' && item.field === 'aweme_id'
      ? pick(item, ['field', 'filter_able'], {...exclusions, filter_config: value => pick(value, ['type', 'operator'])})
      : pick(item, ['field'], exclusions));
    return pick(data, [], {list: scopedRows(item => {
      output(item.data_topic === topic);
      return pick(item, ['data_topic'], {dimensions: metadata, metrics: metadata});
    })});
  }
  if (route === REPORT) {
    const aweme = params.filters[0]?.values[0];
    return pick(data, [], {...pagination, rows: scopedRows(row => {
      if (aweme) checkId(row, 'aweme_id', aweme);
      return pick(row, [], {
        dimensions: values => {
          checkId(values, 'advertiser_id', account);
          if (aweme) checkId(values, 'aweme_id', aweme);
          return pick(values, params.dimensions);
        },
        metrics: values => pick(values, params.metrics),
      });
    })});
  }
  if (route === PROJECT) {
    return pick(data, [], {...pagination, list: scopedRows(row => pick(row, ['project_id'], {
      delivery_setting: value => pick(value, ['budget_optimize_switch', 'bid_type', ...bidFields]),
    }))});
  }
  if (route === AUDIT) {
    const names = params.fields.filter(field => field !== 'promotion_materials');
    return pick(data, [], {
      list: scopedRows(row => pick(row, names, {
        promotion_materials: value => pick(value, [], {
          video_material_list: scopedRows(video => pick(video, ['material_id', 'material_status'])),
        }),
      })),
      cursor_info: info => pick(info, ['has_more', 'cursor']),
    });
  }
  if (route === AWEME) return pick(data, [], {...pagination, list: scopedRows(row => pick(row, ['aweme_id']))});
  output(route === LIVE);
  return pick(data, [], {...pagination, list: scopedRows(row => {
    const {aweme_ids, room_ids} = params.filtering;
    checkId(row, 'aweme_id', aweme_ids[0]);
    if (room_ids) checkId(row, 'room_id', String(room_ids[0]));
    return pick(row, ['aweme_id', 'anchor_id', 'room_id', 'room_status', 'room_create_time', 'room_finish_time', 'room_title'],
      {fields: values => pick(values, liveFields)});
  })});
}

export function retrySeconds(headers, code, route) {
  const base = route === REPORT && code === 40110 ? 10 :
    code === 429 ? platformRetrySeconds : platformBusinessRetrySeconds(code);
  if (!base || !headers) return base;
  const seconds = value => /^\d{1,6}(?:\.\d{1,9})?$/u.test(value) ? Math.ceil(Number(value)) : 0;
  const retry = headers.get('retry-after');
  const date = retry?.includes(',') && new Date(retry).toUTCString() === retry
    ? Math.ceil((Date.parse(retry) - Date.now()) / 1000) : 0;
  const delay = Math.max(date, seconds(retry), seconds(headers.get('x-ratelimit-retryin')));
  if (delay > 0) return Math.max(base, delay);
  return headers.get('x-ratelimit-dimension')?.trim().toLowerCase() === 'developer_qpm' ? 300 : base;
}

export function projectResponse(raw, query, uploadQuery = false, headers) {
  try {
    output(typeof raw === 'string' && Buffer.byteLength(raw) <= maxResponse);
    const body = JSON.parse(raw, (_key, value, context) => typeof value === 'number' ? JSON.rawJSON(context.source) : value);
    output(JSON.isRawJSON(body.code) && /^-?(0|[1-9]\d{0,9})$/u.test(body.code.rawJSON));
    const code = Number(body.code.rawJSON);
    output(code >= -2147483648 && code <= 2147483647);
    const data = code === 0 ? projectData(body.data, query, uploadQuery) : null;
    const json = JSON.stringify({code, data});
    output(Buffer.byteLength(json) <= maxResponse);
    const retryAfter = retrySeconds(headers, code, query?.route);
    businessResult(code, retryAfter);
    return {json, retryAfter};
  } catch {
    throw Object.assign(new Error('素材库上游响应无效'), {status: 502});
  }
}

export async function readPlatformResponse(response) {
  try {
    if (response.status === 429) {
      const retryAfter = retrySeconds(response.headers, 429);
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error('素材库上游限流'), {status: 429, retryAfter});
    }
    if (response.status !== 200 || Number(response.headers.get('content-length')) > maxResponse) {
      await response.body?.cancel();
      requireMaterial(false, [401, 403].includes(response.status) ? response.status : 502);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      output(size <= maxResponse);
      chunks.push(chunk);
    }
    return new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks, size));
  } catch (error) {
    if ([401, 403, 429].includes(error?.status)) throw error;
    throw Object.assign(new Error('素材库上游读取失败'), {status: 502});
  }
}

const defaultPeak = {durationMs: 30_000, intervalMs: 700};
const reportScope = {route: REPORT};
const queueBudgetMs = 11_500;
export const materialReportRate = Object.freeze({
  intervalMs: 350, peak: Object.freeze({durationMs: 36_000, intervalMs: 1000}),
});

export function reportInterval(at, intervalMs, peak = defaultPeak) {
  return at % 180_000 < peak.durationMs ? Math.max(peak.intervalMs, intervalMs) : intervalMs;
}

function cooling(retryAfter, reportOnly) {
  return Object.assign(new Error('素材读取正在退避'), {status: 429, cooling: true, reportOnly, retryAfter});
}

export function createReadCooldown() {
  const deadlines = new Map();
  function limited({route, account}, code, retryAfter) {
    const base = retrySeconds(null, code, route);
    if (!base) return;
    const seconds = Number.isSafeInteger(retryAfter) && Number.isSafeInteger(retryAfter * 1000)
      ? Math.max(base, retryAfter) : base;
    const key = code === 40130 && account ? route + account : route;
    const now = performance.now();
    for (const [key, until] of deadlines) if (until <= now) deadlines.delete(key);
    deadlines.set(key, Math.max(deadlines.get(key) ?? 0, now + seconds * 1000));
  }
  function check({route, account}) {
    const until = Math.max(deadlines.get(route) ?? 0, account ? deadlines.get(route + account) ?? 0 : 0);
    const remaining = until - performance.now();
    if (remaining > 0) throw cooling(Math.ceil(remaining / 1000), route === REPORT);
  }
  return {limited, check};
}

// 只串行到请求发出。排队时不持有授权，接收响应时不阻挡下一个请求。
export function createReportPacer(intervalMs, peak = defaultPeak, cooldown = createReadCooldown()) {
  let tail = Promise.resolve();
  let last = -Infinity;
  async function schedule(signal, launch) {
    // Java 请求上限 40 秒，其中上游读取最多 25 秒，预留授权核验及返回时间。
    const deadline = performance.now() + queueBudgetMs;
    function checkBudget() {
      signal.throwIfAborted();
      cooldown.check(reportScope);
      if (performance.now() >= deadline) throw cooling(1, true);
    }
    checkBudget();
    const previous = tail;
    const slot = Promise.withResolvers();
    tail = previous.then(() => slot.promise);
    const interrupted = Promise.withResolvers();
    const cancel = () => interrupted.reject(signal.reason);
    signal.addEventListener('abort', cancel, {once: true});
    const timeout = setTimeout(() => interrupted.reject(cooling(1, true)), queueBudgetMs);
    try {
      await Promise.race([previous, interrupted.promise]);
      for (;;) {
        checkBudget();
        const next = last + reportInterval(Date.now(), intervalMs, peak);
        const wait = Math.min(next, deadline) - performance.now();
        if (wait <= 0) break;
        await sleep(Math.ceil(wait), undefined, {signal});
      }
      checkBudget();
      const request = await launch(() => {
        checkBudget();
        const remaining = last + reportInterval(Date.now(), intervalMs, peak) - performance.now();
        if (remaining > 0) throw cooling(Math.ceil(remaining / 1000), true);
      });
      last = performance.now();
      return request;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      slot.resolve();
    }
  }
  return Object.assign(schedule, {limited: (code, retryAfter) => cooldown.limited(reportScope, code, retryAfter)});
}

export async function readMaterialResponse(response, query, uploadQuery, cooldown) {
  let raw;
  try { raw = await readPlatformResponse(response); }
  catch (error) {
    if (error.status === 429) cooldown?.limited(query, 429, error.retryAfter);
    throw error;
  }
  const result = projectResponse(raw, query, uploadQuery, response.headers);
  if (result.retryAfter) cooldown?.limited(query, JSON.parse(result.json).code, result.retryAfter);
  return result;
}

export function readMaterial(body, options) {
  return measureRead(() => collectMaterial(body, options));
}

async function collectMaterial(body, {authorizeRead, getToken, signal, scheduleReport, cooldown, uploadQuery = false, fetchImpl = fetch}) {
  const query = validateQuery(body);
  const unavailable = () => Object.assign(new Error('素材库上游请求失败'), {status: 502});
  async function launch(checkCooldown) {
    await authorizeRead(query.account);
    cooldown?.check(query);
    const token = await getToken();
    signal.throwIfAborted();
    checkCooldown?.();
    cooldown?.check(query);
    try {
      const incoming = fetchImpl('https://api.oceanengine.com' + query.path, {
        method: 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
        headers: {'Access-Token': token, Accept: 'application/json'},
      });
      return {incoming, token, query};
    } catch {
      throw unavailable();
    }
  }
  const {incoming, token} = query.route === REPORT ? await scheduleReport(signal, launch) : await launch();
  let response;
  try { response = await incoming; } catch { throw unavailable(); }
  const result = await readMaterialResponse(response, query, uploadQuery, cooldown);
  requireMaterial(token === await getToken(), 503);
  await authorizeRead(query.account);
  return result;
}
