import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {ControlCapacityError, ControlError} from './control-evidence.mjs';
import {normalizeGrowthApproval} from './growth-authorization.mjs';
import {chargeAt, countsAsSent, initializeReceiptState} from './receipt-state.mjs';
import {validatedCostBasis} from './cost-basis.mjs';
import {adjustmentLimit, checkedOperation, confirmedNoRecord, decisionEvidence, deductibleSpend, growthBudgetAvailable, isAdjustment, isAmountGrant, isRateGrant,
  managedContext, managedObject, managedOptions, managedReadings, operationPlan, platformAllows, roomBinding, withinAdjustment,
  zeroSpendWithoutDetail} from './operations-evidence.mjs';
import {growth} from './risk.mjs';
import {denied, pairAccess} from './safety-common.mjs';
import {hasFields, isAccountId} from './server-config.mjs';

const generation = randomUUID();
export const leaseMs = 90_000;
const claimDetailMs = 90_000;
const intervalMs = 120_000;
const actions = new Set(['claimManaged', 'renewManaged', 'releaseManaged']);
const scopeKeys = ['action', 'roomId', 'accountId', 'leaseId'];
const claimKeys = [...scopeKeys, 'durationMinutes', 'maxActions', 'targets'];
const invalid = () => new ControlError('请核对托管场次、广告户、授权编号、对象和允许方向。');
export const conflict = message => Object.assign(new ControlError(message), {status: 409});
const inactive = () => conflict('本次托管授权已失效或不属于当前设备。');

export function checkLeaseRequest(body) {
  const claim = body.action === 'claimManaged';
  if (!hasFields(body, claim ? claimKeys : scopeKeys, claim ? ['roomLeaseId', 'growthApproval'] : []) ||
      ![body.roomId, body.accountId, body.leaseId].every(isAccountId)) throw invalid();
  if (!claim) return;
  const {maxActions, durationMinutes, targets} = body;
  if (!Number.isInteger(maxActions) || maxActions < 1 || maxActions > 10 ||
      !Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 120 ||
      !Array.isArray(targets) || !targets.length || targets.length > 128) throw invalid();
  if (Object.hasOwn(body, 'roomLeaseId') && (!isAccountId(body.roomLeaseId) || body.roomLeaseId === body.leaseId ||
      maxActions !== 1 || durationMinutes !== 2 || targets.length !== 1 ||
      targets[0]?.enable && targets[0]?.pause)) throw invalid();
  if (Object.hasOwn(body, 'growthApproval')) {
    const limit = adjustmentLimit(targets[0]);
    if (!body.roomLeaseId || !limit || limit.to <= limit.from) throw invalid();
    normalizeGrowthApproval(body.growthApproval);
  }
  if (targets.length === 1 && maxActions === 1 && (isRateGrant(targets[0]) || isAmountGrant(targets[0]))) return;
  const ids = new Set();
  for (const item of targets) {
    if (!hasFields(item, ['edition', 'id', 'enable', 'pause'], []) || !isAccountId(item.id) ||
        !['standard', 'marketing', 'task'].includes(item.edition) || typeof item.enable !== 'boolean' ||
        typeof item.pause !== 'boolean' || !item.enable && !item.pause) throw invalid();
    const key = item.edition + '/' + item.id;
    if (ids.has(key)) throw invalid();
    ids.add(key);
  }
}

function scopeOf({anchorId, startedAt, awemeId}, orderBinding) {
  const scope = {anchorId, startedAt, awemeId};
  if (orderBinding !== undefined) scope.orderBinding = orderBinding;
  return scope;
}

const count = value => Number.isSafeInteger(value) && value >= 0;

export function managedEvidenceUntil(view, plan, at, evidenceUntil, wholeRoom) {
  const {target, growthAuthorization, identity} = plan;
  const room = view.rooms.find(row => row.roomId === target.roomId);
  const {directoryAt} = view.health;
  if (!count(evidenceUntil) || !count(directoryAt) || !count(view.asOf) || directoryAt > view.asOf ||
      !count(at) || at < view.asOf) throw inactive();
  let until = Math.min(evidenceUntil, directoryAt + 300_000);
  const start = Math.max(identity.startedAt, beijingMidnight(beijingDay(at)));
  const priorTimes = plan.growth?.times;
  function include(sample, previous) {
    if (!count(sample) || sample < start || sample > view.asOf ||
        previous !== undefined && (!count(previous) || sample < previous)) throw inactive();
    until = Math.min(until, sample + intervalMs);
  }
  include(room.observedAt);
  if (room.ordersAt != null || plan.decision) include(room.ordersAt);
  if (room.costBasis || plan.decision) {
    include(room.costBasis?.firstAt);
    include(room.costBasis?.through);
  }
  const reports = new Map();
  for (const report of room.spendByAccount ?? []) {
    include(report.at, priorTimes?.['report' + report.accountId]);
    if (wholeRoom && (reports.has(report.accountId) || !count(report.fen))) throw inactive();
    reports.set(report.accountId, report.fen);
  }
  const linked = new Set(room.accountIds);
  if (wholeRoom) {
    if (linked.size !== room.accountIds.length || linked.size !== reports.size || !linked.has(target.accountId) ||
        new Set(view.accounts.map(row => row.accountId)).size !== view.accounts.length) throw inactive();
    const missing = new Set(linked);
    const live = room.liveByAccount === undefined ? room.spendByAccount : room.liveByAccount;
    if (!Array.isArray(live)) throw inactive();
    for (const report of live) {
      if (!missing.delete(report.accountId) || !reports.has(report.accountId) || report.at > room.observedAt) throw inactive();
      include(report.at, priorTimes?.['live' + report.accountId]);
    }
    if (missing.size) throw inactive();
  }
  for (const row of view.accounts) {
    if (!linked.delete(row.accountId)) continue;
    const own = row.accountId === target.accountId;
    if (wholeRoom && (row.detailPartial || row.analysisCore || row.detailIssues?.length || row.detail?.partial ||
        row.detail?.truncated || row.detail?.issues?.length || row.metricsAt != null &&
        (!count(row.metricsAt) || row.metricsAt > view.asOf || row.metricsAt < row.detailAt))) throw inactive();
    if (!own && !growthAuthorization && row.costFen == null) {
      if (!plan.growth && !wholeRoom) continue;
      const prior = priorTimes?.['query' + row.accountId];
      if (!confirmedNoRecord(row, reports.get(row.accountId), room, view.asOf, at) ||
          plan.growth && !count(prior)) throw inactive();
      include(row.costQueriedAt, prior);
      continue;
    }
    include(row.costAt, priorTimes?.['cost' + row.accountId]);
    if (wholeRoom && !count(row.costFen)) throw inactive();
    if (own || growthAuthorization || (wholeRoom || row.awemes.length > 1) &&
        !zeroSpendWithoutDetail(row, reports.get(row.accountId))) {
      if (wholeRoom && row.stale !== false) throw inactive();
      include(row.detailAt, own ? priorTimes?.detailAt : priorTimes?.['detail' + row.accountId]);
      if (row.metricsAt != null) include(row.metricsAt, priorTimes?.['metrics' + row.accountId]);
    }
  }
  if (at >= until || (wholeRoom || plan.growth) && linked.size) throw inactive();
  return until;
}

function decisionState(view, plan, at, prior) {
  const {target, identity, decision, leaseId} = plan;
  const room = view.rooms.find(item => item.roomId === target.roomId);
  const account = view.accounts.find(item => item.accountId === target.accountId);
  const object = managedObject(account.detail, identity);
  const readings = managedReadings(object);
  const {fingerprint} = decisionEvidence(managedContext(view, room), readings, target, leaseId, decision?.deadlineAt);
  const times = {directoryAt: view.health.directoryAt, detailAt: account.detailAt, roomAt: room.observedAt,
    ordersAt: room.ordersAt, through: room.costBasis?.through, firstAt: room.costBasis?.firstAt};
  if (prior && (prior.fingerprint !== fingerprint || Object.entries(prior.times).some(([key, time]) =>
      time != null && (!count(times[key]) || times[key] < time)))) throw inactive();
  if (decision) {
    const {deadlineAt} = decision;
    if (at >= deadlineAt || deadlineAt - at > intervalMs || decision.fingerprint !== fingerprint) throw inactive();
    const {actions = [], options} = managedOptions(object, true);
    if (isAdjustment(target) ? !options : !actions.includes(target.enabled ? 'enable' : 'pause')) throw inactive();
    const basis = validatedCostBasis(room, at);
    if (!basis || at - basis.firstAt >= intervalMs || at - room.ordersAt >= intervalMs ||
        view.health.ordersEnabled !== true || view.health.throttled || view.health.collectorError) throw inactive();
  }
  return {fingerprint, settings: readings.settings, times};
}

function checkSettings(detail, plan) {
  const current = managedReadings(managedObject(detail, plan.identity));
  if (current.settings !== plan.managedBasis.settings) throw inactive();
}

function growthEvidence(view, identity, at, prior, roomLeaseId) {
  const {accountId, roomId, awemeId, anchorId, startedAt} = identity;
  const room = view.rooms.find(row => row.roomId === roomId);
  const basis = validatedCostBasis(room, at);
  const {directoryAt, directoryReady, ordersEnabled, throttled, collectorError} = view.health;
  const day = beijingDay(at);
  const timely = value => count(value) && value >= startedAt && value <= view.asOf &&
    at - value < intervalMs && beijingDay(value) === day;
  if (!basis || !basis.spendFen || basis.orderCount < 1 || basis.unmatchedSpendFen !== 0 || !timely(basis.firstAt) ||
      !timely(basis.through) || !timely(room.ordersAt) || !timely(room.observedAt) ||
      directoryReady !== true || ordersEnabled !== true || throttled || collectorError ||
      !count(directoryAt) || directoryAt > view.asOf || at - directoryAt >= 300_000 ||
      view.rooms.some(other => other !== room && other.status !== 'PREPARING' &&
        (other.awemeId === awemeId || other.anchorId === anchorId) &&
        (other.endedAt == null || other.endedAt > startedAt))) throw inactive();

  const accounts = new Map(view.accounts.map(row => [row.accountId, row]));
  if (accounts.size !== view.accounts.length) throw inactive();
  const account = accounts.get(accountId);
  const objects = managedObject(account.detail, identity);
  const {row: ad} = objects;
  if (!timely(account.detailAt) || !count(ad.paid) || !growthBudgetAvailable(objects)) throw inactive();
  const times = {directoryAt, roomAt: room.observedAt, detailAt: account.detailAt, ordersAt: room.ordersAt,
    firstAt: basis.firstAt, through: basis.through};
  if (roomLeaseId && room.liveByAccount !== undefined) {
    if (!Array.isArray(room.liveByAccount)) throw inactive();
    for (const report of room.liveByAccount) {
      if (!timely(report?.at) || report.at > room.observedAt) throw inactive();
      times['live' + report.accountId] = report.at;
    }
  }
  const counters = {sessionSpendFen: room.sessionSpendFen, orderCount: room.orderCount,
    pairedOrders: basis.orderCount, spendFen: ad.spendFen, paid: ad.paid};
  for (const report of room.spendByAccount) {
    const key = report.accountId;
    const row = accounts.get(key);
    const links = row?.awemes?.filter(link => link.awemeId === awemeId);
    if (!timely(report.at) || links?.length !== 1 || [row, links[0]].some(item =>
      item.company !== undefined && item.company !== 'orgbravo' ||
      item.accountId !== undefined && item.accountId !== key)) throw inactive();
    times['report' + key] = report.at;
    counters['report' + key] = report.fen;
    if (key !== accountId && confirmedNoRecord(row, report.fen, room, view.asOf, at)) {
      times['query' + key] = row.costQueriedAt;
      continue;
    }
    if (!count(row.costFen) || !timely(row.costAt)) throw inactive();
    counters['cost' + key] = row.costFen;
    times['cost' + key] = row.costAt;
    if (roomLeaseId && key !== accountId && zeroSpendWithoutDetail(row, report.fen)) continue;
    if (row.stale !== false || (roomLeaseId || row.awemes.length > 1) && !timely(row.detailAt)) throw inactive();
    if (row.awemes.length > 1 || roomLeaseId && key !== accountId) times['detail' + key] = row.detailAt;
    if (roomLeaseId && row.metricsAt != null) {
      if (!timely(row.metricsAt) || row.metricsAt < row.detailAt) throw inactive();
      times['metrics' + key] = row.metricsAt;
    }
  }
  counters.deductibleSpendFen = deductibleSpend(ad);
  if (objects.parent) counters.parentDeductibleSpendFen = deductibleSpend(objects.parent);
  const linked = [...room.accountIds].sort();
  if (prior && (prior.values.day !== day || !isDeepStrictEqual(prior.values.linked, linked) ||
      Object.entries(prior.times).some(([key, value]) => !count(times[key]) || times[key] < value) ||
      Object.entries(prior.values.counters).some(([key, value]) => !count(counters[key]) || counters[key] < value))) {
    throw inactive();
  }
  return {times, values: {day, linked, counters, ...managedReadings(objects)}};
}

function adjustmentEvidence(view, {identity, before}, at, prior, roomLeaseId, project, confirmRoomSpend) {
  const account = view.accounts.find(row => row.accountId === identity.accountId);
  const {row: ad, parent} = managedObject(account.detail, identity);
  const {budgetFen, budgetMode, parentBudgetFen} = before;
  const deductibleSpendFen = deductibleSpend(ad), parentDeductibleSpendFen = deductibleSpend(parent);
  if (deductibleSpendFen === null || !count(ad.paid) || parent && parentDeductibleSpendFen === null ||
      budgetMode !== 'BUDGET_MODE_INFINITE' && !count(budgetFen) ||
      budgetFen !== null && (!count(budgetFen) || ad.spendFen >= budgetFen) ||
      identity.budgetFen !== undefined && ad.spendFen >= identity.budgetFen ||
      parent && parentBudgetFen !== null && (!count(parentBudgetFen) || parent.spendFen >= parentBudgetFen)) {
    throw conflict('调控对象或父项目的日指标、预算不满足单次调整条件。');
  }
  if ((roomLeaseId || project) && !platformAllows(account.detail, identity, before)) {
    throw conflict('目标数值超出托管当前可执行范围。');
  }
  const room = view.rooms.find(row => row.roomId === identity.roomId);
  const {startedAt, ordersAt, orderCount, sessionSpendFen, accountIds} = room;
  const day = beijingDay(at);
  const timely = value => count(value) && value >= startedAt && value <= at &&
    at - value < intervalMs && beijingDay(value) === day;
  if (view.health?.directoryReady !== true || view.health.ordersEnabled !== true || view.health.throttled || room.partial !== false ||
      !count(sessionSpendFen) || !count(orderCount) || !timely(ordersAt)) throw inactive();
  const linked = [...accountIds].sort();
  const readings = {sessionSpendFen, orderCount, ordersAt, roomAt: room.observedAt, detailAt: account.detailAt,
    spendFen: ad.spendFen, paid: ad.paid, parentSpendFen: parent?.spendFen ?? null,
    deductibleSpendFen, parentDeductibleSpendFen};
  if (prior && (prior.day !== day || !isDeepStrictEqual(prior.linked, linked) ||
      Object.entries(readings).some(([key, value]) => value < prior[key]))) throw inactive();
  const spendAt = Math.max(...accountIds.map(id => {
    const report = room.spendByAccount?.find(row => row.accountId === id);
    const row = view.accounts.find(item => item.accountId === id);
    const observed = report?.at ?? (row.awemes.length > 1 ? row.detailAt : row.costAt);
    if (!timely(observed)) throw inactive();
    return observed;
  }));
  const spendSince = prior?.sessionSpendFen === sessionSpendFen ? prior.spendSince :
    !prior && roomLeaseId && confirmRoomSpend ? confirmRoomSpend(view, at) : spendAt;
  const raising = identity.rate > before.rate || identity.budgetFen > before.budgetFen || identity.bidFen > before.bidFen;
  if (raising && (!sessionSpendFen || !orderCount || ordersAt < spendSince)) {
    throw conflict('上调须有正消耗和覆盖当前消耗的有效实单。');
  }
  const growth = raising ? growthEvidence(view, identity, at, prior?.growth, roomLeaseId) : null;
  return {day, linked, ...readings, spendSince, growth};
}

function verifyTargets(view, {roomId, accountId, targets, roomLeaseId, growthApproval}, at, project, confirmRoomSpend) {
  let scope;
  const verified = targets.map(entry => {
    const {id, edition, enable, pause, stats} = entry;
    const limit = adjustmentLimit(entry);
    const target = {accountId, roomId, edition, id, ...(limit ? {[limit.field]: limit.to} : {enabled: enable})};
    const {identity, before, orderBinding} = operationPlan(view, target, 'managed', at);
    if (enable && edition === 'standard' && before.related.some(([, on]) => on)) {
      throw conflict('托管禁止连带开启项目下的其他任务。');
    }
    scope ??= scopeOf(identity, orderBinding);
    if (limit) {
      if (before[limit.field] !== limit.from) throw inactive();
      return {...entry, projectId: identity.projectId, before,
        stats: adjustmentEvidence(view, {identity, before}, at, stats, roomLeaseId, project, confirmRoomSpend)};
    }
    return {id, edition, enable, pause, projectId: identity.projectId, ...(roomLeaseId && enable && {before})};
  });
  return {...scope, ...(roomLeaseId && {roomLeaseId}), ...(growthApproval && {growthApproval}), targets: verified};
}

const singleRequest = `json_extract(plan,'$.source')='managed' AND (
  json_extract(plan,'$.target.rate') IS NOT NULL OR json_extract(plan,'$.target.budgetFen') IS NOT NULL OR
  json_extract(plan,'$.target.bidFen') IS NOT NULL)`;

export function initializeLeases(db) {
  initializeReceiptState(db);
  db.exec(`CREATE TABLE IF NOT EXISTS td_managed_lease (
    leaseId TEXT PRIMARY KEY, generation TEXT NOT NULL, owner TEXT NOT NULL, deviceId TEXT NOT NULL,
    roomId TEXT NOT NULL, accountId TEXT NOT NULL, scope TEXT NOT NULL, maxActions INTEGER NOT NULL,
    renewedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, leaseUntil INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS td_managed_approval ON td_managed_lease(json_extract(scope,'$.growthApproval.proposalId'))
    WHERE json_extract(scope,'$.growthApproval.proposalId') IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS td_managed_account ON td_managed_lease(accountId) WHERE leaseUntil IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS td_managed_room ON td_managed_lease(roomId) WHERE leaseUntil IS NOT NULL;
  CREATE INDEX IF NOT EXISTS td_managed_expiry ON td_managed_lease(leaseUntil) WHERE leaseUntil IS NOT NULL;
  CREATE INDEX IF NOT EXISTS td_control_managed_sent ON td_control_receipt(sentAt)
    WHERE sentAt IS NOT NULL AND json_extract(plan,'$.source')='managed';
  CREATE INDEX IF NOT EXISTS td_control_managed_lease ON td_control_receipt(json_extract(plan,'$.leaseId'))
    WHERE sentAt IS NOT NULL AND json_extract(plan,'$.source')='managed';
  CREATE UNIQUE INDEX IF NOT EXISTS td_control_adjustment_request ON td_control_receipt(json_extract(plan,'$.leaseId'))
    WHERE ${singleRequest};`);
}

export function operationExclusion(db) {
  const occupied = db.prepare(`SELECT 1 FROM td_managed_lease WHERE leaseUntil IS NOT NULL
    AND (accountId=? OR roomId=?)`);
  const reserved = db.prepare(`SELECT 1 FROM td_control_receipt WHERE state IN ('granted','checking','pending')
    AND (accountId=? OR json_extract(plan,'$.identity.roomId')=?) AND requestId<>?`);
  const recent = db.prepare(`SELECT 1 FROM td_control_receipt WHERE ${countsAsSent}
    AND json_extract(plan,'$.source')='managed' AND ${chargeAt}>? AND
    (accountId=? OR json_extract(plan,'$.identity.roomId')=?) AND requestId<>?`);
  function free({accountId, roomId}, except) {
    if (occupied.get(accountId, roomId) || reserved.get(accountId, roomId, except ?? '')) {
      throw conflict('本场或本户已有托管授权、待确认操作或未决回执。');
    }
  }
  function checkInterval({accountId, roomId}, at, except) {
    if (recent.get(at - intervalMs, accountId, roomId, except ?? '')) {
      throw conflict('两次托管调控至少间隔 120 秒。');
    }
  }
  return {free, checkInterval};
}

export function createLeaseRetirement({db, store, interrupt}) {
  const stop = db.prepare('UPDATE td_managed_lease SET leaseUntil=NULL WHERE leaseId=? AND leaseUntil IS NOT NULL');
  return (row, at) => transaction(db, () => {
    if (!stop.run(row.leaseId).changes) return;
    store.expire(at);
    const active = store.active(row.accountId);
    if (active?.owner !== row.owner || JSON.parse(active.plan).leaseId !== row.leaseId) return;
    store.revoke(at, row.deviceId, active.requestId);
    interrupt(active.requestId);
  });
}

export function createLeases({db, store, now, access, snapshot, interrupt, isExecuting, write, safety, allowsPair, amounts}) {
  const permitted = pairAccess(allowsPair);
  initializeLeases(db);
  const {free, checkInterval} = operationExclusion(db);
  const byId = db.prepare('SELECT * FROM td_managed_lease WHERE leaseId=?');
  const byAccount = db.prepare('SELECT * FROM td_managed_lease WHERE accountId=? AND leaseUntil IS NOT NULL');
  const obsolete = db.prepare(`SELECT * FROM td_managed_lease WHERE leaseUntil IS NOT NULL
    AND (generation<>? OR leaseUntil<=? OR renewedAt>?)`);
  const insert = db.prepare(`INSERT INTO td_managed_lease
    (leaseId,generation,owner,deviceId,roomId,accountId,scope,maxActions,renewedAt,expiresAt,leaseUntil)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  const renew = db.prepare('UPDATE td_managed_lease SET renewedAt=?,leaseUntil=? WHERE leaseId=? AND leaseUntil>?');
  const record = db.prepare('UPDATE td_managed_lease SET scope=? WHERE leaseId=? AND scope=? AND leaseUntil>?');
  const retire = createLeaseRetirement({db, store, interrupt});
  const owned = db.prepare(`SELECT * FROM td_managed_lease WHERE leaseUntil IS NOT NULL AND owner=?`);
  const currentAccounts = db.prepare(`SELECT accountId,json_extract(scope,'$.awemeId') AS awemeId FROM td_managed_lease
    WHERE generation=? AND owner=? AND deviceId=? AND renewedAt<=? AND leaseUntil>? AND expiresAt>?
    AND leaseUntil<=expiresAt AND leaseUntil-renewedAt<=?`);
  const usedApproval = db.prepare(`SELECT leaseId FROM td_managed_lease WHERE json_extract(scope,'$.growthApproval.proposalId')=?`);
  const used = db.prepare(`SELECT count(*) AS n FROM td_control_receipt
    WHERE ${countsAsSent} AND json_extract(plan,'$.source')='managed' AND json_extract(plan,'$.leaseId')=?`);
  const adjustmentRequest = db.prepare(`SELECT requestId,state,revokedAt,expiresAt FROM td_control_receipt
    WHERE json_extract(plan,'$.leaseId')=? AND ${singleRequest}`);

  function expire(at) {
    for (const row of obsolete.all(generation, at, at)) retire(row, at);
  }

  function managedAccounts(deviceId, at) {
    return currentAccounts.all(generation, store.owner, deviceId, at, at, at, leaseMs)
      .filter(({accountId, awemeId}) => permitted(accountId, awemeId)).map(({accountId}) => ({accountId}));
  }

  function waitingLease(deviceId, accountId, body, at) {
    if (body !== null) {
      if (body.action !== 'renewManaged' && body.action !== 'releaseManaged') return null;
      checkLeaseRequest(body);
    }
    const row = byAccount.get(accountId);
    if (!row || row.generation !== generation || row.owner !== store.owner || row.deviceId !== deviceId ||
        row.renewedAt > at || row.leaseUntil <= at || row.expiresAt <= at || row.leaseUntil > row.expiresAt ||
        row.leaseUntil - row.renewedAt > leaseMs ||
        body && (body.accountId !== accountId || body.roomId !== row.roomId || body.leaseId !== row.leaseId)) return null;
    if (body?.action !== 'releaseManaged' && !permitted(accountId, JSON.parse(row.scope).awemeId)) return null;
    return {leaseId: row.leaseId, until: row.leaseUntil};
  }

  function revoke(deviceId, accountId) {
    const row = byAccount.get(accountId);
    if (row?.owner === store.owner && row.deviceId === deviceId) retire(row, now());
  }

  function checkRoom(deviceId, accountId) {
    const row = byAccount.get(accountId);
    if (!row) return;
    const owner = safety ? row.deviceId : deviceId;
    const view = snapshot(owner, safety?.accountIds(owner) ?? [accountId], 'summary');
    const rooms = view.rooms.filter(room => room.roomId === row.roomId);
    const [room] = rooms;
    const prior = JSON.parse(row.scope);
    if (rooms.length !== 1 || room.status !== 'LIVING' || room.endedAt !== null || !permitted(accountId, room.awemeId) ||
        !room.accountIds.includes(accountId) ||
        !isDeepStrictEqual(scopeOf(room, roomBinding(room)), scopeOf(prior, prior.orderBinding))) {
      retire(row, now());
    }
  }

  function lookup(deviceId, {leaseId, accountId, roomId}, at) {
    const row = byId.get(leaseId);
    if (!row || row.owner !== store.owner || row.deviceId !== deviceId || row.accountId !== accountId ||
        row.roomId !== roomId || row.leaseUntil === null) throw inactive();
    if (row.renewedAt > at || row.leaseUntil <= at) {
      retire(row, at);
      throw inactive();
    }
    return row;
  }

  function recordStats(row, scope, at) {
    const value = JSON.stringify(scope);
    if (value !== row.scope && !record.run(value, row.leaseId, row.scope, at).changes) throw inactive();
  }

  function authorizedScope(row) {
    const scope = JSON.parse(row.scope);
    if (!permitted(row.accountId, scope.awemeId)) {
      retire(row, now());
      denied();
    }
    return scope;
  }

  function growthPermit(row, scope) {
    const grant = scope.targets.find(growth);
    if (!grant) return;
    if (!scope.roomLeaseId || scope.targets.length !== 1 || !safety?.growthAuthorization) {
      throw conflict('自动开启或上调须先取得整场放量授权并核实剩余额度。');
    }
    const limit = adjustmentLimit(grant);
    const {roomId, accountId, leaseId, deviceId} = row;
    const {roomLeaseId, growthApproval: approval} = scope;
    const {edition, id, before} = grant;
    const target = {roomId, accountId, edition, id, ...(limit ? {[limit.field]: limit.to} : {enabled: true})};
    const permit = safety.growthAuthorization(deviceId, {roomLeaseId, leaseId, target, before, approval});
    if (permit?.growthAuthorization?.leaseId !== roomLeaseId || permit.growthRisk?.allowed !== true) throw inactive();
    return permit;
  }

  function checkMetrics({row, scope, grant}, view, plan, at, prior) {
    const {until, ...permit} = growthPermit(row, scope) ?? {};
    if (!adjustmentLimit(grant)) {
      return plan.layers.length ? {...permit, growth: growthEvidence(view, plan.identity, at, prior, scope.roomLeaseId)} : {};
    }
    grant.stats = adjustmentEvidence(view, plan, at, grant.stats, scope.roomLeaseId, !!amounts);
    recordStats(row, scope, at);
    const {sessionSpendFen, orderCount, growth} = grant.stats;
    return {...permit, rateMetrics: {sessionSpendFen, orderCount}, growth};
  }

  function checkTargets({roomId, accountId}, targets, at, except) {
    if (!amounts) return;
    for (const entry of targets) {
      const {edition, id, before, enable, pause} = entry;
      const target = {accountId, roomId, edition, id};
      const limit = adjustmentLimit(entry);
      if (limit) amounts.check({...target, [limit.field]: limit.to}, before, at, except, 'managed');
      if (enable) amounts.check({...target, enabled: true}, before, at, except, 'managed');
      if (pause) amounts.check({...target, enabled: false}, before, at, except, 'managed');
    }
  }

  function verify(deviceId, request, prior, ids, confirmRoomSpend) {
    const {accountId} = request;
    try {
      const view = snapshot(deviceId, adjustmentLimit(request.targets[0]) ? ids : safety?.accountIds(deviceId) ?? [accountId], accountId);
      const verifiedAt = now();
      const scope = verifyTargets(view, request, verifiedAt, !!amounts, confirmRoomSpend);
      if (!permitted(accountId, scope.awemeId)) denied();
      if (!prior) {
        const {detailAt} = view.accounts.find(row => row.accountId === accountId);
        return {scope, detailAt, verifiedAt};
      }
      const previous = JSON.parse(prior.scope);
      const {stats} = scope.targets[0];
      if (stats) previous.targets[0].stats = stats;
      if (!isDeepStrictEqual(scope, previous)) throw inactive();
      if (stats) recordStats(prior, scope, now());
    } catch (error) {
      if (prior) retire(prior, now());
      if (error?.status === 403 || error instanceof ControlCapacityError) throw error;
      throw conflict('在播场次、对象归属或允许方向已变化，请重新核实托管范围。');
    }
  }

  function dispatch(deviceId, body) {
    checkLeaseRequest(body);
    if (body.roomLeaseId && !safety) throw inactive();
    const {action, leaseId, roomId, accountId, durationMinutes, maxActions} = body;
    const answer = leaseUntil => ({ok: true, accountId, roomId, leaseId, leaseUntil});
    const ids = access(deviceId, accountId);
    safety?.permission(deviceId, accountId, 'managed');
    const confirmRoomSpend = action !== 'releaseManaged' && safety?.checkLease(deviceId, body);
    if (action === 'claimManaged') {
      if (!write) throw conflict('该版本的调控接口未启用。');
      const requestedAt = now();
      const expiresAt = Math.min(requestedAt + durationMinutes * 60_000, body.growthApproval?.expiresAt ?? Infinity);
      const {scope, detailAt, verifiedAt} = verify(deviceId, body, null, ids, confirmRoomSpend);
      const encoded = JSON.stringify(scope);
      checkRoom(deviceId, accountId);
      return transaction(db, () => {
        free(body);
        if (byId.get(leaseId) || body.growthApproval && usedApproval.get(body.growthApproval.proposalId)) throw inactive();
        const at = now();
        if (![requestedAt, verifiedAt, detailAt, at, expiresAt].every(count) ||
            requestedAt > verifiedAt || verifiedAt > at || detailAt > at || at - detailAt >= claimDetailMs ||
            at > 8_640_000_000_000_000 || expiresAt > 8_640_000_000_000_000 ||
            beijingDay(at) !== beijingDay(detailAt)) {
          throw conflict('首次托管授权须核对本户当天的完整明细，明细距当前时间须小于 90 秒，请刷新后重新申请。');
        }
        const permit = growthPermit({...body, deviceId}, scope);
        const until = Math.min(at + leaseMs, expiresAt, permit?.until ?? Infinity);
        if (until <= at) throw inactive();
        checkTargets(body, scope.targets, at);
        insert.run(leaseId, generation, store.owner, deviceId, roomId, accountId, encoded,
          maxActions, at, expiresAt, until);
        safety?.claimed(deviceId, body);
        return answer(until);
      });
    }
    const row = lookup(deviceId, body, now());
    if (action === 'releaseManaged') {
      retire(row, now());
      return answer(null);
    }
    const scope = authorizedScope(row);
    const {targets, roomLeaseId, growthApproval} = scope;
    const attempt = adjustmentLimit(targets[0]) && adjustmentRequest.get(leaseId);
    // 旧客户端在提交期间仍发心跳。仅确认原有效期，避免中断正在等待的独立回读。
    if (attempt?.state === 'pending' && attempt.revokedAt === null && attempt.expiresAt > now() &&
        isExecuting(attempt.requestId)) return answer(row.leaseUntil);
    if (attempt && !['granted', 'checking'].includes(attempt.state)) {
      retire(row, now());
      throw inactive();
    }
    let permit;
    try {
      checkTargets(body, targets, now(), attempt?.requestId);
      permit = growthPermit(row, scope);
    } catch (error) {
      retire(row, now());
      throw error;
    }
    verify(deviceId, {...body, targets, roomLeaseId, growthApproval}, row, ids);
    const at = now();
    const until = Math.min(at + leaseMs, row.expiresAt, permit?.until ?? Infinity);
    if (at < row.renewedAt || until <= at || !renew.run(at, until, leaseId, at).changes) throw inactive();
    return answer(until);
  }

  function authorize(deviceId, leaseId, target, at) {
    const {accountId, roomId, edition, id, enabled} = target;
    const row = lookup(deviceId, {leaseId, roomId, accountId}, at);
    const scope = authorizedScope(row);
    const grant = scope.targets.find(item => item.id === id && item.edition === edition);
    const limit = adjustmentLimit(grant);
    const allowed = limit ? target[limit.field] === limit.to :
      typeof enabled === 'boolean' && (enabled ? grant?.enable : grant?.pause) === true;
    if (!allowed) throw conflict('调控对象、方向或指定目标值超出本场托管授权。');
    if (used.get(leaseId).n >= row.maxActions) throw conflict('本次托管已达到授权次数上限。');
    checkInterval(target, at);
    return {row, scope, grant};
  }

  function checkedPlan(deviceId, plan, at) {
    const {row, scope, grant} = authorize(deviceId, plan.leaseId, plan.target, at);
    const limit = adjustmentLimit(grant);
    if (!isDeepStrictEqual(scopeOf(plan.identity, plan.orderBinding), scopeOf(scope, scope.orderBinding)) ||
        grant.projectId !== plan.identity.projectId ||
        limit && (row.maxActions !== 1 || scope.targets.length !== 1 ||
          limit.from !== plan.before[limit.field] || !isDeepStrictEqual(grant.before, plan.before))) {
      retire(row, at);
      throw inactive();
    }
    return {row, scope, grant};
  }

  function check(deviceId, plan, at) {
    if (plan.source === 'manual') return;
    return checkedPlan(deviceId, plan, at).row.leaseUntil;
  }

  function operationView(deviceId, target, source, ids) {
    const grouped = source === 'managed' && (isAdjustment(target) || target.enabled);
    const allowed = grouped ? ids : safety?.accountIds(deviceId) ?? [target.accountId];
    return snapshot(deviceId, allowed, target.accountId);
  }

  function guard(deviceId, plan, evidenceUntil) {
    if (plan.source === 'managed') return managedGuard(deviceId, plan, evidenceUntil).until;
    const deadline = safety?.guard(deviceId, plan);
    if (plan.source !== 'manual') return deadline;
    if (!Number.isSafeInteger(evidenceUntil) || now() >= evidenceUntil) {
      throw conflict('本户直播间或广告开关证据已过期，请先刷新。');
    }
    return Math.min(evidenceUntil, deadline ?? Infinity);
  }

  function managedGuard(deviceId, plan, evidenceUntil) {
    const {target, source, leaseId, decision} = plan;
    const view = operationView(deviceId, target, source, access(deviceId, target.accountId));
    const at = now();
    const checked = checkedOperation(view, target, source, at);
    const current = {...checked.plan, leaseId, decision};
    if (!isDeepStrictEqual(current.identity, plan.identity) || !isDeepStrictEqual(current.before, plan.before) ||
        current.orderBinding !== plan.orderBinding || !plan.managedBasis) throw inactive();
    decisionState(view, current, at, plan.managedBasis);
    const {row, scope, grant} = checkedPlan(deviceId, current, at);
    const freshUntil = managedEvidenceUntil(view, plan, at, Math.min(evidenceUntil, checked.evidenceUntil), !!scope.roomLeaseId);
    const permit = growthPermit(row, scope);
    if (permit) {
      if (!plan.growth) throw inactive();
      const latest = growthEvidence(view, current.identity, at, grant.stats?.growth ?? plan.growth, scope.roomLeaseId);
      if (!isDeepStrictEqual(latest.values, plan.growth.values)) throw inactive();
    }
    for (const field of ['growthAuthorization', 'growthRisk', 'growthIncreaseFen', 'growthTrial', 'growthApproval']) {
      if (!isDeepStrictEqual(permit?.[field], plan[field])) throw inactive();
    }
    const until = Math.min(freshUntil, row.leaseUntil, row.expiresAt, permit?.until ?? Infinity, decision?.deadlineAt ?? Infinity,
      safety?.guard(deviceId, current) ?? Infinity);
    if (!count(until) || now() >= until) throw inactive();
    return {until, evidenceUntil: freshUntil};
  }

  function reserve(deviceId, key, plan, at, until, evidenceUntil) {
    transaction(db, () => {
      const deadline = guard(deviceId, plan, evidenceUntil);
      if (plan.source === 'manual') free(plan.target);
      if (plan.source === 'managed' && isAdjustment(plan.target) && adjustmentRequest.get(plan.leaseId)) {
        throw conflict('该单次调整授权已有请求，请按原请求复核。');
      }
      amounts?.checkPlan(plan, at);
      store.reserve(key, deviceId, store.owner, plan, at, plan.source === 'managed' ? Math.min(until, deadline) : until);
    });
  }

  function stopLease(plan) {
    if (plan.source !== 'managed') return;
    const row = byId.get(plan.leaseId);
    if (row?.leaseUntil != null && row.owner === store.owner) retire(row, now());
  }

  function stopRate(plan) {
    if (isAdjustment(plan.target)) stopLease(plan);
  }

  function close() {
    for (const row of owned.all(store.owner)) retire(row, now());
  }

  expire(now());
  return {handles: action => actions.has(action), dispatch, expire, free, reserve, authorize, check, checkRoom, checkMetrics,
    managedAccounts, waitingLease, operationView, decisionState, guard, managedGuard, checkSettings, revoke, stopRate, stopLease, close};
}
