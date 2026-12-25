import {traceHeaders} from './request-trace.mjs';
import {validOrderView} from './client-order.mjs';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { beijingDay, beijingMidnight } from '../simple/today-live-rooms-time.mjs';
import { centerRequestBase } from './client-config.mjs';
import {controlCapacityMessage} from './control-capacity.mjs';
import { clientError } from './client-analysis.mjs';
import { handle } from './client-validation.mjs';
import { hasFields, isAccountId, isAccountList, isRecord, parseServerJson } from './client-validation.mjs';

const centerErrors = new Map([
  [400, '中心拒绝了请求参数'],
  [401, '中心设备授权无效，请核对设备配置'],
  [403, '所选广告户或操作超出中心授权范围'],
  [404, '中心未找到请求的资源'],
  [405, '中心不支持该请求方式'],
  [408, '中心等待请求超时，请核对原请求结果'],
  [409, '中心状态已变化，请刷新后重试'],
  [413, '中心请求内容超过大小上限'],
  [415, '中心要求使用 UTF-8 JSON 提交请求'],
  [422, '中心无法处理当前请求'],
  [423, '该资源正在使用，请稍后重试'],
  [429, '中心请求频率过高，请稍后重试'],
  [503, '中心暂不可用，请稍后重试'],
  [504, '中心请求超时，请稍后重试'],
]);

const invalid = () => clientError(502, '中心返回的数据格式不符合 2.0 接口');
const exhausted = () => clientError(413, '本轮广告明细读取量达到上限');
const oversized = () => clientError(502, '中心回包超过 16 MiB');
const endpoints = new Set(['/api/state', '/api/watch', '/api/refresh', '/api/control']);
const interruptions = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE']);
const controlTimeouts = new Map([['commit', 100_000], ['review', 30_000],
  ['creation.create', 100_000], ['creation.review', 90_000]]);
const workspaceTimeouts = new Map([['safety.inspect', 40_000], ['safety.resolve', 40_000], ['roster.sync', 90_000]]);
const refreshAgeMs = 80_000;
const managedAgeMs = 120_000;
const refreshWaitMs = 25_000;
const dayMs = 86_400_000;
const archiveLimit = 512;
const archiveFields = ['roomId', 'awemeId', 'anchorName', 'accountIds', 'startedAt', 'endedAt', 'observedAt',
  'ordersAt', 'sessionSpendFen', 'orderCount'];
const archiveUnavailable = () => clientError(503, '场次复盘数据未通过核验，请稍后重试');
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
const count = value => Number.isSafeInteger(value) && value >= 0;

async function workspaceFailure(response, token) {
  const status = response.statusCode;
  const message = status === 403 ? '当前设备没有此工作区操作的权限' : centerErrors.get(status);
  const fallback = clientError(status, message);
  if (status >= 500 || response.headersDistinct['content-type']?.length !== 1 ||
      response.headers['content-encoding'] !== undefined || Number(response.headers['content-length']) > 1024) return fallback;
  const parts = [];
  let size = 0;
  for await (const part of response) {
    size += part.length;
    if (size > 1024) return fallback;
    parts.push(part);
  }
  let body;
  try { body = parseServerJson(Buffer.concat(parts, size)); }
  catch { return fallback; }
  if (!hasFields(body, ['error'], []) || typeof body.error !== 'string' || body.error.includes(token)
      || !/^[\p{Script=Han}，。！？、：；（）“”\d ]{1,128}$/u.test(body.error)
      || !/\p{Script=Han}/u.test(body.error) || /\d{6}/u.test(body.error)) return fallback;
  return clientError(status, body.error);
}

export function centerRequestUrl(connection, path) {
  if (!connection) throw clientError(503, '请先配置企业甲中心地址和设备令牌，再重启看板');
  if (!endpoints.has(path)) throw clientError(404, '中心接口不存在');
  return new URL(path.slice(1), centerRequestBase(connection));
}

export function callCenter(connection, path, body, caller, detailScope, budget, timing) {
  return requestCenter(connection, path, body, caller, {detailScope, budget, timing});
}

function interruptedState(response) {
  const {headers, headersDistinct} = response;
  if (response.complete || response.statusCode !== 200 || headersDistinct['content-type']?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/iu.test(headers['content-type']) ||
      headers['content-encoding'] !== undefined || headers['content-range'] !== undefined) return false;
  return headers['transfer-encoding'] === undefined
    ? headersDistinct['content-length']?.length === 1 && /^[1-9][0-9]*$/u.test(headers['content-length'])
    : headers['content-length'] === undefined && headers['transfer-encoding'].toLowerCase() === 'chunked';
}

async function requestCenter(connection, path, body, caller, {detailScope, budget, timing, readMode, activityRoom}) {
  const url = centerRequestUrl(connection, path);
  const secure = url.protocol === 'https:';
  const request = secure ? requestHttps : requestHttp;
  const workspace = path === '/api/control' && body?.action === 'workspace';
  const operation = body?.action === 'creation' ? 'creation.' + body.operation : body?.action;
  const controlTimeout = workspace ? workspaceTimeouts.get(body.domain + '.' + body.request.action)
    : path === '/api/control' && controlTimeouts.get(operation);
  const duration = controlTimeout || 15_000;
  const deadline = performance.now() + duration;
  const timeout = AbortSignal.timeout(duration);
  const signal = AbortSignal.any([caller, timeout]);
  signal.throwIfAborted();
  const payload = body === undefined ? null : JSON.stringify(body);
  const method = payload === null ? 'GET' : 'POST';
  const headers = { ...traceHeaders(), Accept: 'application/json', Authorization: `Bearer ${connection.token}` };
  const archive = path === '/api/state' && detailScope?.startsWith('archive.');
  if (workspace && body.domain === 'selection' && body.request.action === 'catalog') {
    headers['X-Orgalpha-Room-Capacity'] = '1';
  }
  if (path === '/api/state' && !(archive && activityRoom)) headers['X-Orgalpha-Learning'] = '1';
  if (activityRoom) headers['X-Orgalpha-Activity'] = activityRoom;
  const waitDirectory = readMode === 'desktop' || readMode === 'learning';
  if (path === '/api/state' && waitDirectory && !archive) headers['X-Orgalpha-Wait-Directory'] = '1';
  if (path === '/api/state' && detailScope !== undefined) headers['X-Orgalpha-Detail'] = detailScope;
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
    if (workspace && headers['Content-Length'] > 64 * 1024) throw clientError(413, '工作区请求超过 64 KiB');
  }
  const retry = secure && method === 'GET' && path === '/api/state' && (waitDirectory || readMode === 'query') &&
    (detailScope === undefined || detailScope === 'summary' || isAccountId(detailScope));
  let remaining = 16 * 1024 * 1024;
  async function transfer(allowRetry) {
    signal.throwIfAborted();
    if (budget && budget.remaining <= 0) throw exhausted();
    if (remaining <= 0) throw oversized();
    const sent = connection.clock?.mark();
    let outgoing, response, received, timer, transportError, stalled = false;
    function recoverable() {
      if (!allowRetry || signal.aborted || deadline - performance.now() < 1_000 || outgoing?.socket?.authorizationError) return false;
      if (!response) return !outgoing?.socket?.bytesRead;
      return interruptedState(response) && connection.clock?.validSample(sent, received, response.headersDistinct['x-orgalpha-time']);
    }
    function interrupt() {
      if (!recoverable()) return;
      stalled = true;
      outgoing.destroy();
    }
    try {
      response = await new Promise((resolve, reject) => {
        outgoing = request(url, { method, headers, agent: false, signal, ...(secure && { rejectUnauthorized: true }) }, resolve);
        outgoing.on('error', error => {
          transportError = error;
          reject(error);
        });
        outgoing.end(payload);
        if (allowRetry) timer = setTimeout(interrupt, 11_000).unref();
      });
      clearTimeout(timer);
      received = connection.clock?.mark();
      const status = response.statusCode;
      const contentType = response.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
      if (allowRetry && readMode === 'learning' && status === 503 && contentType === 'application/json' &&
          !signal.aborted && deadline - performance.now() >= 1500) {
        response.destroy();
        await delay(250, undefined, {signal});
        return null;
      }
      const limitRefusal = path === '/api/control' && status === 422 &&
        (operation === 'claimManaged' || operation === 'renewManaged' || operation === 'prepare');
      if ((workspace || limitRefusal) && centerErrors.has(status) && contentType === 'application/json') {
        const error = await workspaceFailure(response, connection.token);
        if (operation === 'prepare' && body.source !== 'managed' && error.message !== controlCapacityMessage) {
          throw clientError(status, centerErrors.get(status));
        }
        throw error;
      }
      if (status !== 200 || contentType !== 'application/json') {
        throw centerErrors.has(status) ? clientError(status, centerErrors.get(status)) : invalid();
      }
      if (workspace && (response.headersDistinct['content-type'].length !== 1 || response.headers['content-encoding'])) throw invalid();
      const length = Number(response.headers['content-length']);
      if (budget && length > budget.remaining) throw exhausted();
      if (length > remaining) throw oversized();
      if (allowRetry) timer = setTimeout(interrupt, 4_000).unref();
      const parts = [];
      let size = 0;
      for await (const part of response) {
        if (part.length) timer?.refresh();
        size += part.length;
        if (budget) {
          budget.remaining -= part.length;
          if (budget.remaining < 0) throw exhausted();
        }
        remaining -= part.length;
        if (remaining < 0) throw oversized();
        parts.push(part);
      }
      return {bytes: Buffer.concat(parts, size), sent, received, time: response.headersDistinct['x-orgalpha-time']};
    } catch (error) {
      const again = !error.status && (stalled || interruptions.has((transportError ?? error).code) && recoverable());
      response?.destroy();
      outgoing?.destroy();
      if (!again) throw error;
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const {bytes, sent, received, time} = await transfer(retry) ?? await transfer(false);
    let result;
    try {
      const strict = path === '/api/control' || archive;
      result = strict ? parseServerJson(bytes) : JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    }
    catch { throw invalid(); }
    if (!isRecord(result)) throw invalid();
    if (workspace && (!hasFields(result, ['ok', 'data'], []) || result.ok !== true || !isRecord(result.data))) {
      throw clientError(502, '中心返回的工作区数据格式无效');
    }
    signal.throwIfAborted();
    if (connection.clock) {
      if (path === '/api/state' ? result.company !== 'orgalpha' || result.version !== '2.0' : result.ok !== true) throw invalid();
      connection.clock.accept(sent, received, time);
      if (timing) timing.clockReady = time !== undefined;
    }
    return result;
  } catch (error) {
    caller.throwIfAborted();
    if (operation === 'creation.create' && (!error.status || error.status >= 500 || error.status === 408)) {
      throw clientError(error.status || (timeout.aborted ? 504 : 502), '中心未能确认创建结果，请按原请求复核，勿重复提交');
    }
    if (error.status) throw error;
    if (timeout.aborted) throw clientError(504, '中心请求超时，请稍后重试');
    throw Object.assign(clientError(502, '无法连接企业甲中心，请检查网络和中心地址'), {disconnected: true});
  }
}

function attachLearningKeys(rows, keys, error) {
  if (keys !== undefined && (!Array.isArray(keys) || keys.length !== rows.length)) throw error();
  for (const [index, row] of rows.entries()) {
    if (!isRecord(row) || Object.hasOwn(row, 'learningKey')) throw error();
    if (keys === undefined) continue;
    const value = keys[index];
    if (value !== null && (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value))) throw error();
    Object.defineProperty(row, 'learningKey', {value});
  }
  return rows;
}

const logStatuses = new Set(['loading', 'ok', 'partial', 'denied', 'error', 'limited', 'unavailable']);
const logText = (value, limit) => typeof value === 'string' && value.length <= limit;

export function checkedPlatformActivity(data, state, roomId, at) {
  const [room, duplicate] = state.rooms.filter(row => row.roomId === roomId);
  if (!room || duplicate || state.demo || !state.health.directoryReady || state.health.collectorError) return;
  return checkedRoomActivity(data, room, new Set(state.accounts.map(row => row.accountId)), at);
}

function checkedRoomActivity(data, room, visible, at) {
  if (!hasFields(data, ['roomId', 'startedAt', 'accounts', 'records'], []) || data.roomId !== room.roomId ||
      !timestamp(data.startedAt) || data.startedAt !== room.startedAt || !isAccountList(room.accountIds) ||
      !Array.isArray(data.accounts) || data.accounts.length !== room.accountIds.length || !Array.isArray(data.records)) return;
  const allowed = new Set(room.accountIds);
  const through = new Map();
  for (const item of data.accounts) {
    if (!hasFields(item, ['accountId', 'status', 'through'], []) || !allowed.delete(item.accountId) ||
        !visible.has(item.accountId) || !logStatuses.has(item.status)) return;
    if (item.through === null) {
      if (item.status === 'ok') return;
      continue;
    }
    if (!timestamp(item.through) || item.through < data.startedAt || item.through > at ||
        room.endedAt !== null && item.through >= room.endedAt || ['loading', 'denied', 'unavailable'].includes(item.status)) return;
    through.set(item.accountId, item.through);
  }
  const ids = new Set();
  for (const row of data.records) {
    if (!hasFields(row, ['id', 'accountId', 'at', 'operator', 'title', 'objectId', 'objectType', 'objectName',
      'changes', 'source', 'scope'], []) || !logText(row.id, 96) || !/^ocean-[a-f0-9]{64}-\d+$/u.test(row.id) ||
        ids.has(row.id) || !through.has(row.accountId) || !timestamp(row.at) ||
        row.at < data.startedAt || row.at > through.get(row.accountId) || !logText(row.operator, 256) ||
        !logText(row.title, 1024) || row.objectId !== null && !isAccountId(row.objectId) ||
        !logText(row.objectType, 128) || !logText(row.objectName, 1024) ||
        !Array.isArray(row.changes) || row.changes.length > 128 || row.changes.some(text => !logText(text, row.changes.length <= 64 ? 16_384 : 8192)) ||
        !['operator', 'automatic', 'unknown'].includes(row.source) || !['room', 'account'].includes(row.scope)) return;
    ids.add(row.id);
  }
  return data;
}

export async function centerState(connection, signal, detailScope, budget, readMode, activityRoom) {
  if (activityRoom !== undefined && (readMode !== 'desktop' || !isAccountId(activityRoom))) throw invalid();
  const { company, version, asOf, accounts, rooms, watch, health, learningKeys, controlAccountIds = [], demo = false,
    platformActivity, monitoredAwemeIds } =
    await requestCenter(connection, '/api/state', undefined, signal, {detailScope, budget, readMode, activityRoom});
  if (company !== 'orgalpha' || version !== '2.0' || (asOf !== null && !Number.isSafeInteger(asOf))
      || !Array.isArray(accounts) || !Array.isArray(rooms) || !Array.isArray(watch) || !isRecord(health)
      || !isAccountList(controlAccountIds) || typeof demo !== 'boolean') throw invalid();
  const visible = new Set(accounts.map(account => account?.accountId));
  if (rooms.some(room => !validOrderView(room,asOf) || room.accountIds.some(id => !visible.has(id)))) throw invalid();
  if (controlAccountIds.some(id => !visible.has(id)) || controlAccountIds.length && visible.size !== accounts.length) throw invalid();
  if (health.managedAccountIds !== undefined && (!isAccountList(health.managedAccountIds) ||
      !new Set(health.managedAccountIds).isSubsetOf(new Set(controlAccountIds)))) throw invalid();
  if (health.managedAuthorizations !== undefined && (!isAccountList(health.managedAuthorizations) ||
      health.managedAuthorizations.some(id => !visible.has(id)) ||
      !new Set(health.managedAccountIds).isSubsetOf(new Set(health.managedAuthorizations)))) throw invalid();
  if (monitoredAwemeIds !== undefined && (!Array.isArray(monitoredAwemeIds) || !monitoredAwemeIds.every(handle) ||
      new Set(monitoredAwemeIds).size !== monitoredAwemeIds.length)) throw invalid();
  delete health.desktop;
  attachLearningKeys(rooms, learningKeys, invalid);
  const state = { company, version, asOf, accounts, rooms, watch, health, controlAccountIds: demo ? [] : controlAccountIds,
    ...(monitoredAwemeIds && { monitoredAwemeIds }), ...(demo && { demo }) };
  if (activityRoom && platformActivity) {
    const platform = checkedPlatformActivity(platformActivity, state, activityRoom, connection.clock?.now() ?? Date.now());
    Object.defineProperty(state, 'platformActivity', {value: platform});
  }
  return state;
}

export async function centerAccountAction(connection, path, accountIds, signal) {
  const result = await callCenter(connection, path, { accountIds }, signal);
  if (result.ok !== true) throw invalid();
  return { ok: true };
}

const refreshConflict = () => clientError(409, '托管申请前的授权目录或广告明细已失效，请重新核实');
const refreshTimeout = () => clientError(504, '等待本户广告明细刷新超时，已停止本次托管申请');

function refreshedAccount(state, accountId, prior, at) {
  const { health, asOf, accounts, controlAccountIds, demo } = state;
  if (demo || !controlAccountIds.includes(accountId)) throw clientError(403, '本户调控权限已失效');
  const { directoryAt } = health;
  if (health.directoryReady !== true || health.ordersEnabled !== false || !state.rooms.some(room => room.status === 'LIVING' &&
      room.accountIds.includes(accountId) && room.orderAnalysis?.source === 'ad' && room.orderAnalysis.scope === 'room') || health.throttled || health.collectorError
      || health.detailTruncated || !timestamp(asOf) || asOf < prior.asOf || asOf > at || at - asOf >= managedAgeMs
      || !timestamp(directoryAt) || directoryAt < prior.directoryAt || directoryAt > asOf || at - directoryAt >= 300_000) {
    throw refreshConflict();
  }
  const matches = accounts.filter(row => row?.accountId === accountId);
  if (matches.length !== 1) throw refreshConflict();
  const [account] = matches;
  const { detailAt, detail, stale } = account;
  if (!timestamp(detailAt) || detailAt < prior.detailAt || detailAt > asOf || typeof stale !== 'boolean'
      || account.detailOmitted || account.detailPartial || detail?.partial !== false
      || !['standard', 'marketing', 'tasks', 'materials'].every(key => Array.isArray(detail[key]))
      || [account, detail].some(row => row.company !== undefined && row.company !== 'orgalpha'
        || row.accountId !== undefined && row.accountId !== accountId)) throw refreshConflict();
  return { asOf, directoryAt, detailAt, stale };
}

export async function preflightManaged(connection, accountId, previousDetailAt, now, signal, probe) {
  signal.throwIfAborted();
  if (!isAccountId(accountId)) throw clientError(400, '请指定完整的广告户号');
  const startedAt = now();
  const guarded = typeof probe === 'function';
  const missing = guarded && previousDetailAt === null;
  if (!timestamp(startedAt) || !missing && (!timestamp(previousDetailAt) || previousDetailAt > startedAt
      || !guarded && startedAt - previousDetailAt >= managedAgeMs || beijingDay(previousDetailAt) !== beijingDay(startedAt))) {
    throw refreshConflict();
  }
  if (!guarded && startedAt - previousDetailAt < refreshAgeMs) return false;

  const deadline = performance.now() + refreshWaitMs;
  const timeout = AbortSignal.timeout(refreshWaitMs);
  const active = AbortSignal.any([signal, timeout]);
  let last = startedAt;
  function checkTime() {
    active.throwIfAborted();
    const at = now();
    if (!timestamp(at) || at < last || beijingDay(at) !== beijingDay(startedAt)) throw refreshConflict();
    if (at - startedAt >= refreshWaitMs || performance.now() >= deadline) throw refreshTimeout();
    last = at;
    return at;
  }

  try {
    await centerAccountAction(connection, '/api/refresh', [accountId], active);
    checkTime();
    let prior = { asOf: previousDetailAt, directoryAt: 0, detailAt: previousDetailAt };
    for (let attempt = 0; attempt < 9; attempt++) {
      const wait = Math.min(1000 + attempt * 500, 3500);
      await delay(wait + Math.floor(Math.random() * 250), undefined, { signal: active });
      checkTime();
      const state = await centerState(connection, active, accountId);
      const at = checkTime();
      if (guarded && probe(state, at) !== true) continue;
      prior = refreshedAccount(state, accountId, prior, at);
      if (!prior.stale && at - prior.detailAt < refreshAgeMs &&
          (prior.detailAt > previousDetailAt || guarded && startedAt - previousDetailAt < refreshAgeMs)) return true;
    }
    throw refreshTimeout();
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) throw refreshTimeout();
    throw error;
  }
}

function archiveDay(day, at) {
  if (typeof day !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(day)) return false;
  const start = beijingMidnight(day);
  return Number.isSafeInteger(start) && beijingDay(start) === day
    && day <= beijingDay(at) && day >= beijingDay(at - 29 * dayMs);
}

function archiveRows({ rows, truncated, day, asOf }, token) {
  if (!Array.isArray(rows) || rows.length > archiveLimit || typeof truncated !== 'boolean'
      || truncated && rows.length !== archiveLimit) throw archiveUnavailable();
  const ids = new Set();
  let previousEnd = asOf;
  for (const row of rows) {
    if (!hasFields(row, archiveFields, ['orderAnalysis']) ||
        row.orderAnalysis !== undefined && !validOrderView(row, asOf, true)) throw archiveUnavailable();
    const { roomId, awemeId, anchorName, accountIds, startedAt, endedAt, observedAt, ordersAt } = row;
    if (!isAccountId(roomId) || ids.has(roomId) || !handle(awemeId) || !isAccountList(accountIds) || !accountIds.length
        || anchorName !== null && (typeof anchorName !== 'string' || !anchorName || anchorName.length > 120
          || anchorName.trim() !== anchorName || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(anchorName))
        || [awemeId, anchorName].some(value => value && (value === token || value.includes('Bearer ' + token)))
        || ![startedAt, endedAt, observedAt].every(timestamp) || startedAt >= endedAt
        || endedAt > previousEnd || beijingDay(endedAt) !== day || observedAt < endedAt || observedAt > asOf
        || (ordersAt === null ? !row.orderAnalysis : !timestamp(ordersAt) || ordersAt < endedAt || ordersAt > asOf) ||
        !(count(row.sessionSpendFen) || row.orderAnalysis && row.sessionSpendFen === null) ||
        !(count(row.orderCount) || row.orderAnalysis && row.orderCount === null)) {
      throw archiveUnavailable();
    }
    ids.add(roomId);
    previousEnd = endedAt;
  }
  return rows;
}

export async function centerArchive(connection, day, signal, now, activityRoom) {
  const requestedAt = now();
  if (!timestamp(requestedAt)) throw archiveUnavailable();
  if (!archiveDay(day, requestedAt)) throw clientError(400, '请选择含今天在内最近 30 天的北京时间日期');
  if (activityRoom !== undefined && !isAccountId(activityRoom)) throw clientError(400, '请指定完整的复盘场次号');
  let result;
  try {
    result = await requestCenter(connection, '/api/state', undefined, signal, {detailScope: 'archive.' + day, activityRoom});
  } catch (error) {
    signal.throwIfAborted();
    if ([400, 404, 502].includes(error.status)) throw archiveUnavailable();
    throw error;
  }
  const fields = ['company', 'version', 'archive'];
  if (activityRoom) fields.push('platformActivity');
  if (!hasFields(result, fields, []) || result.company !== 'orgalpha' || result.version !== '2.0'
      || !hasFields(result.archive, ['day', 'asOf', 'truncated', 'rows'], activityRoom ? [] : ['learningKeys'])
      || result.archive.day !== day) {
    throw archiveUnavailable();
  }
  const { asOf, truncated } = result.archive;
  const receivedAt = now();
  if (!timestamp(receivedAt) || receivedAt < requestedAt || !timestamp(asOf) || asOf > receivedAt
      || receivedAt - asOf >= 300_000 || !archiveDay(day, asOf) || !archiveDay(day, receivedAt)) {
    throw clientError(409, '复盘日期或中心核验时间已变化，请刷新后重试');
  }
  const rows = archiveRows(result.archive, connection.token);
  if (activityRoom) {
    const row = rows.find(item => item.roomId === activityRoom);
    const platformActivity = row && checkedRoomActivity(result.platformActivity, row, new Set(row.accountIds), asOf);
    if (!platformActivity) throw archiveUnavailable();
    return { ok: true, day, asOf, row, platformActivity };
  }
  return { ok: true, day, asOf, truncated, rows: attachLearningKeys(rows, result.archive.learningKeys, archiveUnavailable) };
}
