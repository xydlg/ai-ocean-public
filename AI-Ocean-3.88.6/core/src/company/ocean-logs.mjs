import {createHash} from 'node:crypto';
import {deserialize, serialize} from 'node:v8';
import {checkAccount, checkReadLimit, oceanLogPaths, optionalId} from './ocean-data.mjs';
import {isOceanReadDenied, isTransientOceanRead} from './ocean-transport.mjs';

const pageSize = 20;
const identities = new WeakMap();

export function operationLogIdentity(row) {
  return identities.get(row);
}
const windowLimit = 2000;
const maxRequests = 4;
const retryMs = 10_000;
const maxBytes = 4 * 1024 * 1024;
const beijing = at => new Date(at + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

export function retainLogCursors(ids, previous) {
  const retained = new Map();
  for (const [accountId, cursors] of previous ?? []) {
    if (ids.has(accountId)) retained.set(accountId, cursors);
  }
  return retained;
}

export function createLogDetailCache({maxBytes, ttlMs}) {
  const accounts = new Map();
  const rows = new Map();
  let bytes = 0;

  function remove(key) {
    bytes -= rows.get(key)?.bytes ?? 0;
    rows.delete(key);
  }

  function expire() {
    const at = performance.now();
    for (const [key, item] of rows) {
      if (bytes <= maxBytes && item.until > at) break;
      remove(key);
    }
  }

  function retain(ids) {
    for (const id of accounts.keys()) if (!ids.has(id)) accounts.delete(id);
    for (const [key, item] of rows) if (!accounts.has(item.accountId)) remove(key);
    expire();
  }

  function open(accountId) {
    if (accounts.has(accountId)) return accounts.get(accountId);
    const access = {
      get({secondId, signature}) {
        if (!signature || accounts.get(accountId) !== access) return;
        expire();
        const key = accountId + '/' + secondId;
        const item = rows.get(key);
        if (item?.signature === signature) return deserialize(item.buffer);
        if (item) remove(key);
      },
      keep({secondId, signature}, row) {
        if (!signature || accounts.get(accountId) !== access) return;
        const key = accountId + '/' + secondId;
        const buffer = serialize(row);
        const length = buffer.byteLength + key.length + signature.length + 192;
        remove(key);
        if (length > maxBytes) return;
        rows.set(key, {accountId, signature, buffer, bytes: length, until: performance.now() + ttlMs});
        bytes += length;
        expire();
      },
      deny() {
        if (accounts.get(accountId) !== access) return;
        accounts.delete(accountId);
        for (const [key, item] of rows) if (item.accountId === accountId) remove(key);
      },
    };
    accounts.set(accountId, access);
    return access;
  }

  return {open, retain};
}

export function operationLogWindow(from, through) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(through) || from < 0 || through < from ||
      through - from > 7 * 86_400_000 || through > Date.parse('9999-12-31T23:59:59.999+08:00')) {
    throw new TypeError('操作日志须指定七天以内的有效起止时间');
  }
  return {from: Math.ceil(from / 1000) * 1000, through: Math.floor(through / 1000) * 1000, page: 1};
}

function detailId(log) {
  return optionalId(log.second_log_id) ?? optionalId(log.search_log_id);
}

function signSummaries(entries, logs) {
  for (const [index, item] of entries.entries()) {
    if (item.secondId) item.signature = createHash('sha256').update(JSON.stringify(logs[index])).digest('hex');
  }
}

function logRow(log, accountId, window) {
  checkAccount(log, accountId);
  const time = log?.create_time;
  if (typeof time !== 'string' || time.length !== 19) throw new Error('操作日志时间格式无效');
  const at = Date.parse(time.replace(' ', 'T') + '+08:00');
  if (!Number.isSafeInteger(at) || at < window.from || at > window.through || time !== beijing(at)) {
    throw new Error('操作日志时间无效或超出查询时段');
  }
  const changes = log.content_log ?? [];
  if (!Array.isArray(changes) || changes.some(value => typeof value !== 'string')) {
    throw new Error('操作日志变更明细无效');
  }
  let partial = changes.length > 128;
  function text(value, max) {
    if (value == null) return '';
    if (typeof value !== 'string') throw new Error('操作日志字段无效');
    partial ||= value.length > max;
    return value.slice(0, max).toWellFormed().replace(/\p{C}/gu, ' ').trim();
  }
  const row = {at, operator: text(log.operator, 256), title: text(log.content_title, 1024),
    objectId: optionalId(log.object_id), objectType: text(log.object_type, 128), objectName: text(log.object_name, 1024),
    changes: changes.slice(0, 128).map(value => text(value, changes.length <= 64 ? 16_384 : 8192))};
  return {row, partial};
}

export function operationLogPage(data, accountId, window) {
  checkAccount(data, accountId);
  const {from, through, page} = window;
  const {page: current, page_size: size, total_number: total, total_page: pages} = data?.page_info ?? {};
  if (current !== page || size !== pageSize || !Number.isSafeInteger(total) || total < 0 ||
      !Number.isSafeInteger(pages) || pages < 0 || page > 1 && total !== window.total) {
    throw new Error('操作日志分页信息无效或发生变化');
  }
  // 达到查询上限时平台分页总数可能失真。丢弃探测页，按整秒拆成互不重叠的闭区间。
  const saturated = total >= windowLimit || pages > windowLimit / pageSize;
  if (saturated && page === 1 && from < through) {
    const middle = Math.floor((from + through) / 2000) * 1000;
    return {next: [{from, through: middle, page: 1}, {from: middle + 1000, through, page: 1}],
      entries: [], partial: false};
  }
  const {logs} = data;
  const last = saturated ? windowLimit / pageSize : pages;
  if (!Array.isArray(logs) || logs.length > size || page > Math.max(1, last) ||
      !saturated && (pages !== Math.ceil(total / size) || logs.length !== Math.min(size, total - (page - 1) * size))) {
    throw new Error('操作日志分页行数与总数不一致');
  }
  const next = page < last && logs.length === size ? [{from, through, page: page + 1, total}] : [];
  const entries = [];
  let partial = saturated;
  for (const log of logs) {
    try {
      const entry = logRow(log, accountId, window);
      const item = {row: entry.row, secondId: null};
      entries.push(item);
      item.secondId = detailId(log);
      partial ||= entry.partial;
    } catch {
      partial = true;
    }
  }
  return {next, entries, partial};
}

export function operationLogDetail(data, accountId, entry) {
  checkAccount(data, accountId);
  const {row, secondId} = entry;
  const log = data?.log;
  if (!Array.isArray(log?.content_log)) throw new Error('大日志详情缺失');
  const id = detailId(log);
  if (id && id !== secondId) throw new Error('大日志详情编号不符');
  const {row: detail, partial} = logRow(log, accountId, {from: row.at, through: row.at});
  if (detail.objectId && row.objectId && detail.objectId !== row.objectId ||
      detail.operator && row.operator && detail.operator !== row.operator) throw new Error('大日志详情与列表不符');
  return {partial, row: {...detail, operator: detail.operator || row.operator, title: detail.title || row.title,
    objectId: detail.objectId ?? row.objectId, objectType: detail.objectType || row.objectType,
    objectName: detail.objectName || row.objectName}};
}

function startRead(accountId, window, cursors, next) {
  if (next == null) {
    const pending = window.from <= window.through ? [window] : [];
    return {accountId, window, pending, entries: [], partial: false, skipDetails: false};
  }
  const prior = cursors.get(next);
  if (!prior || prior.accountId !== accountId || prior.window.from !== window.from || prior.window.through !== window.through) {
    throw new TypeError('操作日志续读须使用原广告户、连续授权和原查询时段');
  }
  return {...prior, pending: prior.pending.slice(), entries: prior.entries.slice()};
}

export function* operationLogBatch(accountId, window, {deadline, cutoff, cursors, next, logDetails}) {
  const state = startRead(accountId, window, cursors, next);
  const details = logDetails?.open(accountId);
  const {pending, entries} = state;
  const rows = [];
  let requests = 0, bytes = 0;

  function pause(retry) {
    const cursor = Object.freeze({});
    cursors.set(cursor, state);
    return {rows, partial: true, next: cursor, ...retry};
  }

  function interrupted(error) {
    if (isOceanReadDenied(error)) details?.deny();
    checkReadLimit(deadline);
    if (error.kind === 'directoryChange') throw error;
    const limited = error.statusCode === 429;
    if (!limited && !isTransientOceanRead(error)) return;
    if (requests === 1 && !rows.length) throw error;
    return pause({limited, retryAfterMs: error.retryAfterMs ?? retryMs});
  }

  while (pending.length || entries.length) {
    checkReadLimit(deadline);
    if (cutoff.aborted) return pause(requests || rows.length ? undefined : {limited: false, retryAfterMs: retryMs});
    if (!entries.length) {
      if (requests >= maxRequests) break;
      requests++;
      const current = pending.at(-1);
      const params = {advertiser_id: accountId, start_time: beijing(current.from), end_time: beijing(current.through),
        page: current.page, page_size: pageSize};
      let page;
      try {
        const data = yield {path: oceanLogPaths.list, params};
        page = operationLogPage(data, accountId, current);
        if (details && !page.partial) signSummaries(page.entries, data.logs);
      } catch (error) {
        const retry = interrupted(error);
        if (retry) return retry;
        if (isOceanReadDenied(error)) throw error;
        if (!next && requests === 1) throw error;
        return {rows, partial: true};
      }
      state.partial ||= page.partial;
      pending.pop();
      pending.push(...page.next);
      entries.push(...page.entries.reverse());
      continue;
    }
    const entry = entries.at(-1);
    const needsDetail = entry.secondId && !state.skipDetails;
    const cached = needsDetail && details?.get(entry);
    let row = cached || entry.row;
    let resolved = !!cached;
    if (needsDetail && !cached) {
      if (requests >= maxRequests) break;
      requests++;
      let data;
      try {
        data = yield {path: oceanLogPaths.detail, params: {advertiser_id: accountId, second_log_id: entry.secondId}};
        const detail = operationLogDetail(data, accountId, entry);
        row = detail.row;
        resolved = !detail.partial;
        state.partial ||= detail.partial;
        if (!detail.partial) details?.keep(entry, row);
      } catch (error) {
        const retry = interrupted(error);
        if (retry) return retry;
        state.skipDetails = !data;
        state.partial = true;
      }
    }
    if (entry.secondId) identities.set(row, {id: entry.secondId, resolved});
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > maxBytes) {
      entries[entries.length - 1] = {row, secondId: null};
      break;
    }
    rows.push(row);
    entries.pop();
  }
  return pending.length || entries.length ? pause() : {rows, partial: state.partial};
}

export async function readOperationLogs(get, accountId, window, options) {
  const batch = operationLogBatch(accountId, window, options);
  let step = batch.next();
  while (!step.done) {
    const {path, params} = step.value;
    let data;
    try {
      data = await get(path, params, options.cutoff);
    } catch (error) {
      step = batch.throw(error);
      continue;
    }
    step = batch.next(data);
  }
  return step.value;
}
