import {openPrivateDb} from '../runtime/private-db.mjs';
import {callCenter, centerState} from './client-center.mjs';
import {clientProtocol, deviceScope, localClientPort} from './client-config.mjs';
import {directoryComplete} from './directory-coverage.mjs';
import {isAccountId, isAccountList} from './client-validation.mjs';

const safetyList = {domain: 'safety', request: {action: 'list'}};
const fresh = (value, at) => Number.isSafeInteger(value) && value > 0 && value <= at && at - value < 300_000;
const empty = rows => Array.isArray(rows) && rows.length === 0;

export function desktopIdle(stats) {
  const browser = stats?.browser;
  return stats?.pending === 0 && stats.prepared === 0 &&
    (browser === null || browser?.running === 0 && browser.queued === 0);
}

function existingRequest(directory, file, sql, parameter) {
  const db = openPrivateDb(directory, file, {readOnly: true});
  if (!db) return false;
  try { return !!db.prepare(sql).get(parameter); }
  finally { db.close(); }
}

export function localRecordsIdle(directory, connection, at) {
  return !existingRequest(directory, 'analysis.sqlite',
    'SELECT 1 FROM analysis_requests WHERE active=1 AND expires_at>? LIMIT 1', at) &&
    !hasUnfinishedCreation(directory, connection);
}

export function hasUnfinishedCreation(directory, connection) {
  return existingRequest(directory, 'creation.sqlite',
    "SELECT 1 FROM creation_request WHERE scope=? AND state NOT IN ('hold','failed','stopped','verified','projectOnly') LIMIT 1",
    deviceScope(connection, 'creation'));
}

function status(state, safety, at, automatic, desktop) {
  const {health, accounts, rooms, asOf} = state;
  const directory = health.directory;
  const ids = accounts.map(row => row.accountId);
  const visible = new Set(ids);
  const authorized = safety.permissions.accountIds;
  const controls = safety.permissions.controlAccountIds;
  const roomIds = new Set(rooms.map(room => room.roomId));
  const emptySelection = health.selectedAccountCount === 0 && directory?.required === 0 && empty(state.monitoredAwemeIds);
  const live = rooms.some(room => ['LIVING', 'PAUSE', 'PREPARING'].includes(room.status)) ||
    accounts.some(row => row.collectionStatus === 'live');
  const unknown = state.company !== 'orgalpha' || state.version !== clientProtocol || !!state.demo ||
    health.directoryReady !== true || health.throttled !== false || !!health.collectorError || !!health.degraded ||
    !fresh(asOf, at) || !fresh(health.directoryAt, at) || health.directoryAt > asOf || !fresh(safety.asOf, at) ||
    !ids.length && !emptySelection || !isAccountList(ids) || !isAccountList(authorized) || ids.length !== authorized.length ||
    !authorized.every(id => visible.has(id)) || !isAccountList(controls) || !isAccountList(state.controlAccountIds) ||
    controls.length !== state.controlAccountIds.length || !controls.every(id => state.controlAccountIds.includes(id)) ||
    roomIds.size !== rooms.length || !directoryComplete(directory, ids.length) ||
    directory.pending !== 0 || directory.retrying !== 0 ||
    directory.required !== undefined && accounts.filter(row => row.collectionStatus === 'waiting').length > directory.required ||
    accounts.some(row => row.collectionStatus !== undefined && !['excluded', 'waiting', 'live'].includes(row.collectionStatus)) ||
    rooms.some(room => !isAccountId(room.roomId) || !isAccountList(room.accountIds) || !room.accountIds.length ||
      room.accountIds.some(id => !visible.has(id)) || !['LIVING', 'PAUSE', 'PREPARING', 'END'].includes(room.status) ||
      room.status === 'END' && (!Number.isSafeInteger(room.startedAt) || room.startedAt <= 0 ||
        !Number.isSafeInteger(room.endedAt) || room.endedAt <= room.startedAt || room.endedAt > asOf));
  const operations = !desktopIdle(desktop) || !empty(safety.pending) ||
    safety.trials !== undefined && (!Array.isArray(safety.trials) ||
      safety.trials.some(row => !['stopped', 'failed', 'manual'].includes(row?.state))) ||
    safety.alerts.some(row => row.code === 'pending' || ['pending', 'checking'].includes(row.detail)) ||
    safety.grants.some(row => !['revoked', 'verified', 'skipped', 'expired'].includes(row.status)) ||
    safety.policies.some(row => row.status !== 'blocked' && !(row.status === 'active' && row.expiresAt <= at));
  return {idle: !live && !unknown && !automatic && !operations, live, automatic, operations, unknown};
}

export async function centerIdle(connection, signal, now, desktop) {
  const timing = {};
  const safety = await callCenter(connection, '/api/control', {action: 'workspace', ...safetyList}, signal,
    undefined, undefined, timing);
  if (!timing.clockReady) return false;
  const state = await centerState(connection, signal, 'summary');
  return status(state, safety.data, now(), false, desktop).idle;
}

// 旧版只能查询已公开的状态，无法冻结任务入口或确认所有在途请求均已结束。
export async function legacyClientStatus(url, now = Date.now) {
  try {
    if (!localClientPort(url)) throw new Error();
    const signal = AbortSignal.timeout(20_000);
    async function request(path, body) {
      const options = body ? {method: 'POST', body: JSON.stringify(body),
        headers: {Origin: url, 'Content-Type': 'application/json', 'X-Orgalpha': clientProtocol}} :
        {headers: {'X-Orgalpha-Detail': 'summary'}};
      const response = await fetch(url + path, {...options, signal, redirect: 'error'});
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (body && result.ok !== true) throw new Error();
      return {result, lead: Number(response.headers.get('X-Orgalpha-Clock-Lead-Ms') ?? NaN)};
    }
    const modes = await request('/api/modes', {action: 'list'});
    const safety = await request('/api/workspace', safetyList);
    const {result, lead} = await request('/api/state');
    if (!Number.isSafeInteger(lead) || lead < 0 || lead > 5000) throw new Error();
    return status(result, safety.result.data, now() + lead, !empty(modes.result.rooms), result.health.desktop);
  } catch {
    return {idle: false, live: false, automatic: false, operations: false, unknown: true};
  }
}

export async function legacyClientIdle(url) {
  return (await legacyClientStatus(url)).idle;
}
