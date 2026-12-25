import {isDeepStrictEqual} from 'node:util';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {inspectManaged, intervalMs, managedRequest, ManagedError} from './managed-policy.mjs';
import {accountLiveAt, dataHoldText, managedDataIssue} from './directory-coverage.mjs';
import {adjustmentLimit, confirmedNoRecord, zeroSpendWithoutDetail} from './operations-evidence.mjs';
import {InfeasibleAdjustment, roomDetailIssue, roomPlan} from './room-plan.mjs';
import {recordStrategyLease} from './strategy-plan.mjs';
import {validatedCostBasis} from './cost-basis.mjs';
import {linkedRoom} from './room-modes.mjs';
import {isAccountList} from './server-config.mjs';

export const roomIdentity = room => JSON.stringify([room.roomId, room.anchorId, room.awemeId, room.startedAt, room.accountIds.toSorted()]);
const leaseActions = {claimManaged: 'startRoom', renewManaged: 'renewRoom', releaseManaged: 'stopRoom', reportRoomFault: 'stopRoom'};
const changed = () => new ManagedError(409, '本场在播状态、关联广告户或调控权限已变化，已停止托管。');

export class ExpiredEvidence extends ManagedError {
  constructor(message = '本轮分析依据已过期，未提交调控，下轮将按新数据重新判断。') {
    super(409, message);
  }
}

export class DataHold extends ExpiredEvidence {
  constructor(hold) {
    super(dataHoldText(hold));
    this.hold = hold;
  }
}

export function roomDataHold(view, room, job, at) {
  if (!job.identity || !job.grant.accountIds || !room || room.reportRegressed ||
      room.status !== 'LIVING' || room.endedAt !== null || !isAccountList(room.accountIds) ||
      !isDeepStrictEqual(room.accountIds.toSorted(), job.grant.accountIds.toSorted()) ||
      job.identity !== roomIdentity(room)) return null;
  const reason = managedDataIssue(view, room);
  return reason ? {reason, since: at} : null;
}

export async function roomLease(send, job, operation, signal) {
  const action = leaseActions[operation];
  const {lease, grant: {targetCostFen, targetOrders}} = job;
  const request = {action, ...lease};
  if (operation === 'reportRoomFault') request.modelFault = true;
  if (action === 'startRoom') {
    Object.assign(request, {targetCostFen, targetOrders});
    if (job.grant.growth) request.growth = structuredClone(job.grant.growth);
  }
  const result = await send({action: 'workspace', domain: 'safety', request}, signal);
  const data = result?.data;
  if (result?.ok !== true || data?.roomId !== lease.roomId || data.leaseId !== lease.leaseId ||
      !isDeepStrictEqual(data.accountIds, lease.accountIds) ||
      action !== 'stopRoom' && !recordStrategyLease(job, data, action === 'startRoom')) {
    throw new ManagedError(409, '中心未确认本场全部关联广告户的托管授权。');
  }
  if (action === 'renewRoom') job.renewalDataHold = data.dataHold;
  else if (action === 'startRoom' && data.dataHold !== undefined) throw changed();
  return data.leaseUntil;
}

export function managedRoom(view, grant, identity, at) {
  const {roomId, accountIds} = grant;
  if (view?.company !== 'orgbravo' || view.version !== '2.0' || view.demo || !isAccountList(view.controlAccountIds) ||
      !isAccountList(accountIds) || !accountIds.every(id => view.controlAccountIds.includes(id))) {
    throw new ManagedError(403, '当前设备缺少本场部分关联广告户的托管权限。');
  }
  if (!Array.isArray(view.rooms) || !Array.isArray(view.accounts)) throw changed();
  if (identity) {
    const matches = view.rooms.filter(row => row?.roomId === roomId);
    const hold = matches.length === 1 && roomDataHold(view, matches[0], {grant, identity}, at);
    if (hold && !(hold.reason === 'partial' && view.accounts.some(row =>
        accountIds.includes(row.accountId) && row.analysisCore))) throw new DataHold(hold);
  }
  const rooms = view.rooms.filter(row => row?.roomId === roomId);
  const [room] = rooms;
  const accounts = new Map(view.accounts.map(row => [row?.accountId, row]));
  if (rooms.length !== 1 || room.status !== 'LIVING' || room.endedAt !== null || room.partial !== false ||
      room.reportRegressed || !Number.isSafeInteger(room.startedAt) || room.startedAt <= 0 ||
      !Number.isSafeInteger(room.observedAt) || room.observedAt < room.startedAt || !Number.isSafeInteger(view.asOf) ||
      !Number.isSafeInteger(at) || view.asOf > at || room.observedAt > view.asOf || at - room.observedAt >= intervalMs ||
      accounts.size !== view.accounts.length || !linkedRoom(room, accounts) ||
      !isDeepStrictEqual(room.accountIds.toSorted(), accountIds.toSorted()) ||
      identity && identity !== roomIdentity(room)) throw changed();
  return room;
}

function decisionSnapshot(state) {
  const view = structuredClone(state);
  // 明细必须冻结，非枚举的场次凭据仍须用于提交复核。
  for (const [i, room] of state.rooms.entries()) {
    if (Object.hasOwn(room, 'learningKey')) Object.defineProperty(view.rooms[i], 'learningKey', {
      value: room.learningKey, enumerable: false,
    });
    const binding = Symbol.for('orgbravo.orderBinding');
    if (Object.hasOwn(room, binding)) Object.defineProperty(view.rooms[i], binding, {value: room[binding]});
  }
  return view;
}

async function readDetails(readState, grant, identity, signal, now, evidence) {
  const read = async scope => {
    const view = await readState(scope, signal, undefined, 'desktop');
    signal.throwIfAborted();
    checkSnapshot(view, grant, identity, now(), evidence);
    return view;
  };
  let view = await read(undefined);
  if (!view.health.detailTruncated) return view;

  const loaded = new Map();
  for (const id of grant.accountIds) {
    view = await read(id);
    const row = view.accounts.find(row => row.accountId === id);
    if (view.health.detailTruncated || !row) throw new ManagedError(409, '本场广告明细未能完整读取。');
    loaded.set(id, row);
  }
  const accounts = view.accounts.map(row => {
    const full = loaded.get(row.accountId);
    if (!full) return row;
    if (['detailAt', 'metricsAt', 'materialsAt', 'costAt', 'costFen', 'costQueriedAt', 'stale', 'detailPartial']
      .some(key => row[key] !== full[key]) || !isDeepStrictEqual(row.detailIssues, full.detailIssues)) throw changed();
    return {...row, detail: full.detail, detailOmitted: full.detailOmitted, detailPartial: full.detailPartial,
      budgetCoverage: full.budgetCoverage, managedObservations: full.managedObservations};
  });
  return {...view, accounts};
}

const reasons = {
  marketingOwner: '标准版单元归属待核', standardOwner: '智擎项目归属待核', tasksOwner: '定向溢价任务归属待核',
  partial: '广告明细不完整', materials: '素材明细不完整，仅支持只读分析',
  cost: '当日消耗待核', detail: '广告明细缺失或已过期', live: '在播证据待更新',
  collecting: '采集尚未完成', readOnly: '本场各户均为只读', expiring: '本场数据即将过期', expired: '本场快照已过期',
};
const initialCheckMs = 5_000;
export const modelReserveMs = 20_000;
const collectionMs = 60_000;
const maximumWaitMs = 3 * collectionMs;
const regressed = () => new ManagedError(409, '整场或分户读数回退，或同一时点的消耗不一致，已停止托管。');

function accountReadiness(row, fen, {room, evidence, asOf, at, fresh, allowOmitted}) {
  const {accountId, costAt, costFen, detailAt, detail} = row;
  const prior = evidence?.dailyReports.get(accountId);
  const dailyAt = costAt ?? row.costQueriedAt;
  const previousAt = prior?.costAt ?? prior?.costQueriedAt;
  if (prior && (dailyAt != null && (dailyAt < previousAt || dailyAt === previousAt && costFen !== prior.costFen) ||
      costFen != null && costFen < prior.costFen || detailAt != null && detailAt < prior.detailAt)) {
    throw regressed();
  }
  const issue = roomDetailIssue(row);
  if (issue) return {code: issue};
  const liveAt = accountLiveAt(room, accountId);
  if (!fresh(liveAt) || liveAt > room.observedAt) return {code: 'live'};
  if (detailAt != null && (!Number.isSafeInteger(detailAt) || detailAt <= 0 || detailAt > asOf) ||
      row.metricsAt != null && (!Number.isSafeInteger(row.metricsAt) || row.metricsAt < detailAt || row.metricsAt > asOf)) {
    throw new ManagedError(409, '广告设置或指标采集时间异常，已停止本场托管。');
  }
  if (!evidence?.spentAccounts.has(accountId)) {
    if (confirmedNoRecord(row, fen, room, asOf, at)) {
      return {readOnly: true, oldest: Math.min(liveAt, row.costQueriedAt, fresh(detailAt) ? detailAt : Infinity)};
    }
    if (zeroSpendWithoutDetail(row, fen) && fresh(costAt)) return {readOnly: true, oldest: Math.min(liveAt, costAt)};
  }
  if (!fresh(costAt) || !Number.isSafeInteger(costFen) || costFen < 0) return {code: 'cost'};
  if (!fresh(detailAt)) return {code: 'detail'};
  if (row.stale !== false || (row.detailOmitted ? !allowOmitted || detail != null : !detail)) return {code: 'collecting'};
  return {oldest: Math.min(liveAt, costAt, detailAt)};
}

function readiness(view, room, evidence, at, allowOmitted, reserveMs) {
  const {asOf, health} = view;
  if (!Number.isSafeInteger(asOf) || asOf > at || health?.directoryReady !== true ||
      !Number.isSafeInteger(health.directoryAt) || health.directoryAt <= 0 || health.directoryAt > asOf ||
      at - health.directoryAt >= 300_000 || health.throttled || health.collectorError) {
    throw new ManagedError(409, '中心授权目录、采集状态或时间异常，已停止本场托管。');
  }
  if (evidence && (asOf < evidence.asOf || health.directoryAt < evidence.directoryAt ||
      room.observedAt < evidence.observedAt)) throw regressed();
  const day = beijingDay(at);
  const fresh = time => Number.isSafeInteger(time) && time >= room.startedAt && time <= asOf &&
    at - time < intervalMs && beijingDay(time) === day;
  let readyUntil = Math.min(health.directoryAt + 300_000, beijingMidnight(day) + 86_400_000, room.observedAt + intervalMs);
  const basis = validatedCostBasis(room, at);
  if (health.ordersEnabled !== true || room.ordersPartial || !basis || !fresh(basis.firstAt) || !fresh(room.ordersAt)) {
    throw new ManagedError(409, '本场实单或同期消耗核算缺失、已过期或不一致，已停止托管。');
  }
  readyUntil = Math.min(readyUntil, basis.firstAt + intervalMs, room.ordersAt + intervalMs);
  const accounts = new Map(view.accounts.map(row => [row.accountId, row]));
  const context = {room, evidence, asOf, at, fresh, allowOmitted};
  const pending = [];
  let readOnly = 0;
  for (const {accountId, fen, at: reportAt} of room.spendByAccount) {
    const row = accounts.get(accountId);
    if (!row || !fresh(reportAt)) throw changed();
    const prior = evidence?.reports.get(accountId);
    if (prior && (reportAt < prior.at || fen < prior.fen || reportAt === prior.at && fen !== prior.fen)) throw regressed();
    const status = accountReadiness(row, fen, context);
    if (status.code) {
      pending.push({accountId, code: status.code});
      continue;
    }
    if (status.readOnly) readOnly++;
    readyUntil = Math.min(readyUntil, reportAt + intervalMs, status.oldest + intervalMs);
  }
  if (readOnly === room.accountIds.length) pending.push({code: 'readOnly'});
  if (!pending.length && readyUntil - at <= reserveMs) pending.push({code: 'expiring'});
  return {readyUntil, pending};
}

function checkSnapshot(view, grant, identity, at, evidence, allowOmitted, reserveMs) {
  const asOf = view?.asOf;
  const inTransit = grant.growth?.autonomous === true && identity && Number.isSafeInteger(at) &&
    Number.isSafeInteger(asOf) && asOf > 0 && asOf < at && at < grant.growth.expiresAt &&
    at - view.health?.directoryAt < 300_000 && !view.health?.detailTruncated && beijingDay(asOf) === beijingDay(at);
  let checked;
  try {
    const room = managedRoom(view, grant, identity, at);
    if (allowOmitted === undefined) return;
    checked = {room, ...readiness(view, room, evidence, at, allowOmitted, reserveMs)};
  } catch (error) {
    if (error instanceof DataHold) throw error;
    if (!inTransit || !(error instanceof ManagedError) || error.status !== 409) throw error;
    // 仅识别采集时完整、传输后过期的快照，旧读数绝不能返回给分析或执行。
    const room = managedRoom(view, grant, identity, asOf);
    if (readiness(view, room, evidence, asOf, allowOmitted ?? true, 0).pending.length) throw error;
    throw new ExpiredEvidence();
  }
  if (inTransit && checked.pending.length && checked.pending.every(({code}) => ['detail', 'cost', 'live'].includes(code)) &&
      !readiness(view, checked.room, evidence, asOf, allowOmitted, 0).pending.length) throw new ExpiredEvidence();
  return checked;
}

export function assertRoomCurrent(view, grant, identity, at, evidence) {
  const {pending} = checkSnapshot(view, grant, identity, at, evidence, true, 0);
  if (pending.length || view.health.detailTruncated) {
    throw new ManagedError(409, '本场关联户的在播、消耗或明细证据已失效，本轮未提交。');
  }
}

export const refreshUnavailable = error => [408, 429, 503, 504].includes(error?.status) ||
  error?.status === 502 && error.disconnected === true;

async function waitForRoom(job, pending, health, refreshRoom, now) {
  const at = now(), previous = job.roomWait;
  const since = previous?.since ?? at;
  const owner = pending.find(item => item.code.endsWith('Owner'));
  const code = owner?.code ?? pending[0].code;
  const ownerSince = owner && (previous?.ownerId === owner.accountId ? previous.ownerSince : at);
  const deadline = Math.min(since + maximumWaitMs, owner ? ownerSince + 2 * collectionMs : Infinity);
  const ids = pending.filter(item => item.code === code && item.accountId).map(item => item.accountId);
  const label = ids.length ? '广告户 ' + ids[0] + (ids.length > 1 ? ' 等 ' + ids.length + ' 户' : ' ') + '的' : '';
  const reason = label + reasons[code];
  if (at >= deadline) throw new ManagedError(409, reason + '，等待超时，已停止本场托管。请核实后重新授权。');
  const interval = owner || code === 'readOnly' ? collectionMs / 2 :
    Math.min(collectionMs / 2, previous ? previous.interval * 2 : initialCheckMs);
  const message = reason + '，等待后台刷新，全部关联户通过核验后再判断。';
  const phase = code === 'readOnly' || code === 'materials' ? 'readOnly' : 'waiting';
  job.roomWait = {since, ownerId: owner?.accountId, ownerSince, deadline, interval, code, phase, message, nextAt: Math.min(deadline, at + interval)};
  if (!previous && !job.evidence && code === 'detail' && ids.length === pending.length && refreshRoom &&
      !health.directory?.pending && !health.directory?.retrying && !health.degraded) {
    const {signal} = job.controller;
    try {
      await refreshRoom(ids, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!refreshUnavailable(error)) throw error;
      job.roomWait.message = reason + '，本次补采未获确认，等待后台更新后重新核验。';
      job.roomWait.nextAt = Math.min(deadline, now() + interval);
    }
    signal.throwIfAborted();
  }
  return null;
}

export async function inspectRoom({readState, refreshRoom, creationService, now}, job) {
  const {grant, identity} = job;
  const signal = job.roundSignal ?? job.controller.signal;
  signal.throwIfAborted();
  // 先给在途采集一次更新机会，错峰采集时按剩余有效时间复查。审批后不再为模型预留时间。
  const reserveMs = job.learningStrategy ? 0 : job.roomWait ? modelReserveMs : 2 * modelReserveMs;
  let view, checked;
  try {
    if (job.roomSummary || job.roomWait) {
      const summary = job.roomSummary ?? await readState('summary', signal, undefined, 'desktop');
      job.roomSummary = null;
      signal.throwIfAborted();
      const {pending} = checkSnapshot(summary, grant, identity, now(), job.evidence, true, reserveMs);
      if (pending.length) return waitForRoom(job, pending, summary.health, refreshRoom, now);
    }
    view = decisionSnapshot(await readDetails(readState, grant, identity, signal, now, job.evidence));
    checked = checkSnapshot(view, grant, identity, now(), job.evidence, false, reserveMs);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DataHold) throw error;
    if (!(error instanceof ExpiredEvidence) || grant.growth?.autonomous !== true || job.awaitingReceipt) throw error;
    signal.throwIfAborted();
    return waitForRoom(job, [{code: 'expired'}], null, null, now);
  }
  const {room, pending, readyUntil} = checked;
  if (pending.length) return waitForRoom(job, pending, view.health, refreshRoom, now);
  const creation = !grant.growth && !view.health.managedOnly && creationService ? await creationService(signal) : null;
  const templates = creation ? await creation.roomTemplates(grant, view, signal) : [];
  signal.throwIfAborted();
  const at = now();
  if (readyUntil - at <= reserveMs) return waitForRoom(job, [{code: 'expiring'}], view.health, refreshRoom, now);
  job.roomWait = null;
  return {view, room, at, creation, readyUntil, ...roomPlan(view, grant, at, templates, job.strategyHistory)};
}

export function roomJudgment(snapshot, reply) {
  try {
    if (snapshot.judge) return snapshot.judge(reply);
    return {choice: snapshot.decide(reply)};
  } catch (error) {
    if (!(error instanceof InfeasibleAdjustment)) throw error;
    return {skipped: error.message};
  }
}

export function selectedOperation(grant, snapshot, choice) {
  const {roomId, model, targetCostFen, targetOrders, leaseId} = grant;
  const {entry, target} = choice;
  if (!grant.accountIds.includes(target.accountId) || target.roomId !== roomId) throw changed();
  const exact = managedRequest({action: 'start', roomId, model, targetCostFen, targetOrders,
    accountId: target.accountId, targets: [entry], maxActions: 1, durationMinutes: 2});
  exact.roomLeaseId = leaseId;
  if (grant.growth) exact.growth = grant.growth;
  const before = inspectManaged(snapshot.view, exact, snapshot.at);
  const action = adjustmentLimit(entry) ? 'adjust' : choice.action;
  const result = {text: JSON.stringify({action, index: 1})};
  return {exact, before, result};
}
