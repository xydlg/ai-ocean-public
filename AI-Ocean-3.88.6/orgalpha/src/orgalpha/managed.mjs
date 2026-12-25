import {setTimeout as delay} from 'node:timers/promises';
import {createHash, randomBytes} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {accountLiveAt, controlSampleTimes, dataHoldText, evidenceNotice, samplingNotice, validDataHold} from './directory-coverage.mjs';
import {linkedRoom} from './room-modes.mjs';
import {controlCapacityMessage} from './control-capacity.mjs';
import {hasFields, isAccountId, isAccountList} from './client-validation.mjs';
import {adManagementBasis, invalidManagedDetail, validAdRoom} from './ad-management.mjs';
import {reportHold, reportHoldText, validReportHold} from './report-hold.mjs';
import {ReportHold} from './room-managed.mjs';
import {knowledgeRole} from './experience-reader.mjs';
import {expertReference, managedExpertKey, managedCheck, expertDecision} from './expert-reference.mjs';
import {expertFeedbackComplete, expertFeedbackConflict, expertResult} from './expert-use.mjs';
import {createExpertCall} from './expert-call.mjs';
import {inspectManaged, intervalMs, managedDecision, ManagedError, managedInstructions, managedRequest} from './managed-policy.mjs';
import {adjustmentLimit, confirmedNoRecord, decisionEvidence, managedObject, managedPolicyFor, managedReadings, readEvidence, roomBinding} from './operations-evidence.mjs';
import {managedAllowed} from './managed-limits.mjs';
import {reviewObservation} from './managed-observation.mjs';
import {InvalidRoomReply, roomDetailIssue} from './room-plan.mjs';
import {assertRoomCurrent, DataHold, roomDataHold, ExpiredEvidence, inspectRoom, managedRoom, modelReserveMs, refreshUnavailable,
  roomIdentity, roomJudgment, roomLease, selectedOperation} from './room-managed.mjs';
import {strategyApproval, strategyRecord} from './strategy-plan.mjs';

const renewMs = 30_000;
const renewalDelays = [1_000, 2_000, 4_000, 8_000];
const maxLeaseMs = 90_000;
const releaseTimeoutMs = 15_000;
const refreshAgeMs = 80_000;
const refreshTimeoutMs = 25_000;
const directoryMs = 300_000;
const leaseFields = ['ok', 'roomId', 'accountId', 'leaseId', 'leaseUntil'];
const reviewMs = 600_000;
const decisionGapMs = 300_000;
const holdReviewMs = 5 * 60_000;
const unchangedMessage = '已复核本场数据和广告状态，读数未变化，维持当前投放，跳过本轮模型分析。';
const unchangedRoom = Symbol();
const maxModels = 2;
const maxQueued = 32;
const waiting = new Set();
let activeModels = 0;
const owners = new Set();
const lastAction = new Map();
let managers = 0;
const scopeIds = grant => grant.accountIds ?? [grant.accountId];
const sessionKey = grant => grant.accountId ?? 'room/' + grant.roomId;
const sessionRoom = ({anchorId, awemeId, startedAt, accountIds}) => ({anchorId, awemeId, startedAt, accountIds: accountIds.toSorted()});
function statusOf({grant: {roomId, accountId, accountIds, maxActions, growth, growthTrial}, runId, state, actions, expiresAt,
  leaseUntil, nextAt, message, strategy, decisionStatus, holdReview, awaitingReceipt, dataHold}) {
  const waiting = !!dataHold && state === 'running';
  if (waiting) message = dataHoldText(dataHold) + (awaitingReceipt ? '上次请求仍在核实中。' : '');
  if (state === 'running' && holdReview?.warning && !awaitingReceipt && decisionStatus.phase !== 'submitting') {
    message = holdReview.warning + message;
  }
  if (accountIds) return {roomId, accountIds: [...accountIds], runId, state, actions, ...(waiting && {waiting}),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null, leaseUntil: state === 'running' ? leaseUntil : null,
    nextAt: nextAt >= expiresAt ? null : nextAt, message,
    decisionStatus: {...decisionStatus},
    ...(growth && {growth: structuredClone(growth)}), ...(growthTrial && {growthTrial: {...growthTrial}}),
    ...(strategy && {strategy: structuredClone(strategy)})};
  return {roomId, accountId, state, actions, maxActions, expiresAt, nextAt: nextAt < expiresAt ? nextAt : null, message};
}
export const requestNumber = () => (BigInt('0x' + randomBytes(13).toString('hex')) + 1n).toString();

function reviewHolds({grant, holdReview: prior}, baseline) {
  const {basis} = baseline;
  const {spendFen, count, through} = basis;
  const conversion = '归因付费';
  const {targetCostFen, targetOrders, growth} = grant;
  const current = {through, spendFen, count, from: through, initialFen: spendFen, intervals: 0};
  if (!prior || prior.count !== count || spendFen < prior.spendFen || through < prior.through) return current;
  const reason = spendFen >= targetCostFen * targetOrders ? '已达到目标总消耗' : !count ? '本场尚无' + conversion :
    BigInt(spendFen) > BigInt(targetCostFen) * BigInt(count) ? '本场' + conversion + '成本超过目标' : null;
  if (reason && prior.warning) current.warning = prior.warning;
  if (prior.interrupted || through === prior.through || through - prior.through > 2 * intervalMs ||
      spendFen === prior.spendFen) return current;
  current.from = prior.from;
  current.initialFen = prior.initialFen;
  current.intervals = prior.intervals + 1;
  const delta = spendFen - current.initialFen;
  const span = through - current.from;
  const risk = reason && current.intervals >= 3 && span >= holdReviewMs && delta >= targetCostFen;
  const summary = '本场连续 ' + current.intervals + ' 个核算区间消耗增加，未新增' + conversion;
  current.feedback = summary + '，共新增消耗 ' + delta + ' 分，已计入本场消耗。' +
    (risk ? reason + '。请优先核对已授权的减量操作，考虑回传延迟，不得将整场变化归因于单个广告。' : '');
  if (risk) {
    const status = growth?.mode === 'shadow' ? '影子模式仅观察，未提交调控。' : '已限制放量，未自动暂停广告。';
    current.warning = '请人工复核。' + summary + '，共新增消耗 ' + (delta / 100).toFixed(2) + ' 元，' +
      reason + '。' + status + '广告仍可能继续消耗。';
  }
  return current;
}

function expertAllowed(grant, ticket, view, room, at) {
  if (!room || ticket?.control === true || ticket?.canReferencePatterns?.() !== true ||
      !knowledgeRole(view)?.local || !isAccountList(view.controlAccountIds) || !isAccountList(room.accountIds) ||
      !room.accountIds.length || !room.accountIds.every(id => view.controlAccountIds.includes(id)) ||
      grant.roomId !== room.roomId || room.endedAt !== null || room.incomplete ||
      !Number.isSafeInteger(view.asOf) || at < view.asOf || at - view.asOf >= intervalMs ||
      !Number.isSafeInteger(view.health.directoryAt) || view.health.directoryAt > view.asOf ||
      at - view.health.directoryAt >= directoryMs || !Number.isSafeInteger(room.observedAt) ||
      room.observedAt > view.asOf || at - room.observedAt >= intervalMs) return false;
  if (grant.accountIds ? !isDeepStrictEqual(grant.accountIds.toSorted(), room.accountIds.toSorted()) :
      !room.accountIds.includes(grant.accountId)) return false;
  return grant.history === true && (room.accountIds.length === 1 || grant.crossAccount === true) &&
    ticket.matchesManagedGrant?.(grant, room) === true && !!adManagementBasis(view, room, at);
}

function waitForModel(job) {
  if (waiting.size >= maxQueued) throw new ManagedError(429, '本机托管分析队列已满，已停止本场托管。');
  job.roomSummary = null;
  job.decisionStatus.phase = 'queued';
  job.message = '本场分析正在排队，轮到本场时将重新核实投放数据。';
  job.nextAt = null;
  job.queueUntil = job.autonomous ? Math.min(job.expiresAt, job.decisionStatus.deadlineAt, job.roomWait?.deadline ?? Infinity) :
    job.at + intervalMs;
  const signal = job.roundSignal ?? job.controller.signal;
  return new Promise((resolve, reject) => {
    function cancel() {
      waiting.delete(enter);
      reject(signal.reason);
    }
    function enter() {
      waiting.delete(enter);
      signal.removeEventListener('abort', cancel);
      resolve();
    }
    waiting.add(enter);
    signal.addEventListener('abort', cancel, {once: true});
  });
}

function newJob(grant, at) {
  const {roomId, accountId, accountIds, growth} = grant;
  const autonomous = !!accountIds && growth?.autonomous === true;
  if (autonomous && (growth.expiresAt <= at || growth.expiresAt - at > 12 * 3_600_000 ||
      beijingDay(at) !== beijingDay(growth.expiresAt - 1))) {
    throw new ManagedError(409, '本场自主托管授权已到期、超过 12 小时或跨越北京时间当日。');
  }
  const leaseId = requestNumber();
  const lease = accountIds ? {roomId, accountIds, leaseId} : {roomId, accountId, leaseId};
  const expiresAt = autonomous ? growth.expiresAt : accountIds ? Infinity : at + grant.durationMinutes * 60_000;
  return {grant: accountIds ? {...grant, leaseId} : grant, runId: accountIds ? requestNumber() : null,
    lease, requested: false, leaseUntil: null, renewAt: null, queueUntil: Infinity, modelUntil: Infinity, at,
    controller: new AbortController(), state: 'running', admitted: false, stops: 0,
    actions: 0, receipts: new Set(), autonomous, expiresAt, nextAt: at, message: '正在核实托管授权。'};
}

function reserve(grant, at) {
  const ids = new Set(scopeIds(grant));
  for (const {grant: active} of owners) {
    if (active.roomId === grant.roomId || scopeIds(active).some(id => ids.has(id))) {
      throw new ManagedError(409, '本机正在处理该广告户或直播场次的托管，请先停止原授权。');
    }
  }
  const job = newJob(grant, at);
  owners.add(job);
  return job;
}

function leaseResult(result, job, action, at) {
  const {lease} = job;
  const claim = action === 'claimManaged';
  if (!hasFields(result, leaseFields, claim ? ['decisionRequired'] : []) ||
      Object.hasOwn(result, 'decisionRequired') && result.decisionRequired !== true ||
      result.ok !== true || result.roomId !== lease.roomId ||
      result.accountId !== lease.accountId || result.leaseId !== lease.leaseId) {
    throw new ManagedError(409, '中心托管授权回执与本场请求不一致。');
  }
  if (claim) job.decisionRequired = result.decisionRequired === true;
  return checkedExpiry(result.leaseUntil, job, action, at);
}

function checkedExpiry(until, job, action, at) {
  if (action === 'releaseManaged') {
    if (until !== null) throw new ManagedError(409, '中心尚未确认释放本场托管授权。');
    return;
  }
  if (!Number.isSafeInteger(until) || until <= at || until > at + maxLeaseMs || until > job.centerLimit ||
      job.leaseUntil !== null && until < job.leaseUntil) {
    throw new ManagedError(409, '中心托管授权已失效或有效期异常。');
  }
  return Math.min(job.expiresAt, until);
}

export async function renewManagedLease({now, send}, job) {
  const {lease, leaseUntil, controller: {signal}} = job;
  const action = 'renewManaged';
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const sentAt = now();
    if (!Number.isSafeInteger(sentAt) || sentAt < job.at || sentAt >= leaseUntil) {
      throw new ManagedError(409, '中心托管授权已失效或有效期异常。');
    }
    try {
      const result = job.grant.accountIds ? await roomLease(send, job, action, signal) : await send({action, ...lease}, signal);
      return {sentAt, result};
    } catch (error) {
      const wait = renewalDelays[attempt];
      if (error?.status !== 503 || !wait || now() + wait >= leaseUntil) throw error;
      await delay(wait, undefined, {signal});
    }
  }
}

function unreserve(job) {
  if (job.state !== 'running' && !job.work && !job.renewal && !job.releasing) owners.delete(job);
}

function compareEvidence(previous, current) {
  if (current.asOf < previous.asOf || current.directoryAt < previous.directoryAt) {
    throw new ManagedError(409, '本场快照或授权目录的采集时间回退，请先核实数据。');
  }
  if (previous.identity !== current.identity || current.rows.some((row, index) => {
    const prior = previous.rows[index];
    return prior.enabled !== row.enabled || prior.parentEnabled !== row.parentEnabled ||
      !isDeepStrictEqual(prior.pricing, row.pricing);
  })) throw new ManagedError(409, '场次、绑定关系、广告开关、预算、出价或调幅设置已变化，请重新授权。');
  if (['paidAt', 'spendAt', 'detailAt', 'observedAt', 'paidCount', 'sessionSpendFen'].some(key => current[key] < previous[key]) ||
      current.rows.some((row, index) => {
        const prior = previous.rows[index];
        return row.spendFen < prior.spendFen || row.paid < prior.paid || row.pricing && row.parentSpendFen < prior.parentSpendFen;
      })) {
    throw new ManagedError(409, '本场读数或采集时间回退，请先核实数据。');
  }
}

function checkRoomProgress(previous, current) {
  if (!previous) return;
  const regressed = (before, after, fields) => fields.some(key => after[key] < before[key]);
  const conflict = () => new ManagedError(409, '整场核算、分户消耗或采集时间回退，或同一时点的读数不一致。');
  const [start, end, spend, count] = ['firstAt', 'through', 'spendFen', 'count'];
  const before = previous.basis, after = current.basis;
  if (regressed(previous, current, ['asOf', 'directoryAt', 'observedAt']) ||
      regressed(before, after, [start, end, spend, count]) ||
      after[end] === before[end] && (after[spend] !== before[spend] || after[count] !== before[count])) throw conflict();
  for (const [id, prior] of previous.reports) {
    const row = current.reports.get(id);
    const daily = current.dailyReports.get(id), old = previous.dailyReports.get(id);
    if (!row || !daily || regressed(prior, row, ['at', 'fen']) || row.at === prior.at && row.fen !== prior.fen ||
        daily.costAt != null && daily.costAt < old.costAt ||
        daily.detailAt != null && daily.detailAt < old.detailAt) throw conflict();
  }
}

function compareRound(previous, current) {
  compareEvidence(previous.baseline, current.baseline);
  if (previous.baseline.rows.some((row, index) => row.growth.settings !== current.baseline.rows[index].growth.settings)) {
    throw new ManagedError(409, '广告开关、预算、出价或投放设置已变化，请重新核实托管。');
  }
  if (!isDeepStrictEqual(previous.groups, current.groups)) throw new ManagedError(409, '同一父项目下的对象或开关已变化。');
}

function evidenceDeadline({room, baseline}, accountId) {
  const {asOf, detailAt, directoryAt, dailyReports, reports, basis} = baseline;
  const times = controlSampleTimes(room, {accountId, detailAt}, asOf, asOf, beijingDay);
  if (!times) throw claimConflict();
  let until = Math.min(times.expiresAt, (directoryAt ?? asOf) + directoryMs);
  until = Math.min(until, basis.firstAt + intervalMs);
  for (const report of reports?.values() ?? []) until = Math.min(until, report.at + intervalMs);
  let increaseUntil = until;
  for (const row of dailyReports.values()) {
    if (row.costAt !== null) until = Math.min(until, row.costAt + intervalMs);
    else increaseUntil = Math.min(increaseUntil, (row.costQueriedAt ?? 0) + intervalMs);
    if (row.detailAt !== null) until = Math.min(until, row.detailAt + intervalMs);
  }
  return {until, increaseUntil: Math.min(until, increaseUntil)};
}

function increases(entry, enabled) {
  const limit = adjustmentLimit(entry);
  return limit ? limit.to > limit.from : enabled;
}

const claimConflict = () => new ManagedError(409, '本场身份、授权或广告设置已变化，或采集读数异常，请重新核实托管。');
const metric = value => Number.isSafeInteger(value) && value >= 0;

function claimTarget(account, room, entry, policy) {
  const {accountId, detail} = account;
  const limit = adjustmentLimit(entry);
  const setting = limit ? {[limit.field]: limit.to} : {enabled: entry.enable};
  const target = {accountId, awemeId: room.awemeId, edition: entry.edition, id: entry.id, ...setting};
  let original;
  try { original = readEvidence(detail, target); }
  catch { throw claimConflict(); }
  if (limit && (original[limit.field] !== limit.from || !original.enabled || original.parentEnabled === false) ||
      entry.enable && (original.parentEnabled === false || entry.edition === 'standard' && original.related.some(([, on]) => on)) ||
      policy && !managedAllowed(policy, target, original, policy.remaining)) throw claimConflict();
  const {settings, ad, parent} = managedReadings(managedObject(detail, target));
  if (!metric(ad.spendFen) || !metric(ad.paid)) throw claimConflict();
  return {settings, original, metrics: [...Object.values(ad), ...Object.values(parent ?? {})]};
}

// 只保留等待期间用于比对的原值。取得新回执后仍须独立执行完整的托管检查。
function claimSample(view, grant, at, previous, recovering) {
  const {accountId, roomId, targetCostFen, targetOrders} = grant;
  if (view.company !== 'orgalpha' || view.version !== '2.0' || view.demo || !isAccountList(view.controlAccountIds) ||
      !view.controlAccountIds.includes(accountId)) throw new ManagedError(403, '本户调控权限已失效。');
  const {health, asOf} = view;
  const {directoryAt} = health;
  const accounts = new Map(view.accounts.map(row => [row.accountId, row]));
  const [room, duplicate] = view.rooms.filter(row => row.roomId === roomId);
  if (!room || duplicate || accounts.size !== view.accounts.length || !linkedRoom(room, accounts) ||
      !room.accountIds.includes(accountId) || room.status !== 'LIVING' || room.endedAt !== null ||
      room.demo || room.reportRegressed || room.conflict || room.incomplete || room.overlap || room.mixed ||
      !metric(room.startedAt) || !room.startedAt || roomBinding(room) === null ||
      room.accountId !== undefined && room.accountId !== accountId ||
      health.directoryReady !== true || health.throttled || health.collectorError || health.detailTruncated ||
      !metric(directoryAt) || !directoryAt || directoryAt > asOf || at - directoryAt >= directoryMs ||
      !metric(asOf) || asOf > at || view.rooms.some(other => other !== room && other.status !== 'PREPARING' &&
        (other.awemeId === room.awemeId || other.anchorId === room.anchorId) && (other.endedAt == null || other.endedAt > room.startedAt))) {
    throw claimConflict();
  }
  const day = beijingDay(at), points = new Map();
  let ready = true;
  function observe(key, time, values) {
    if (!metric(time) || time < room.startedAt || time > asOf || beijingDay(time) !== day) throw claimConflict();
    const prior = previous?.points.get(key);
    if (prior && (time < prior.time || time === prior.time && !isDeepStrictEqual(values, prior.values) ||
        prior.values.some((value, i) => value != null && (!metric(values[i]) || values[i] < value)))) throw claimConflict();
    points.set(key, {time, values});
    if (at - time >= intervalMs) ready = false;
  }
  const account = accounts.get(accountId);
  const {detailAt, detail, costAt, costFen} = account;
  const missing = detailAt === null && detail === null;
  const liveAt = missing ? accountLiveAt(room, accountId) : controlSampleTimes(room, account, asOf, at, beijingDay)?.liveAt;
  if (liveAt > room.observedAt || account.detailOmitted || roomDetailIssue(account) ||
      typeof account.stale !== 'boolean' || !missing && detail?.partial !== false ||
      recovering && !Array.isArray(room.liveByAccount)) throw claimConflict();
  observe('live', liveAt, []);
  observe('room', room.observedAt, []);
  if (health.ordersEnabled !== false || !validAdRoom(room, room.observedAt)) throw claimConflict();
  const {count, spendFen: spend, through} = room.orderAnalysis;
  observe('through', through, [spend, count]);
  if (!grant.roomLeaseId && (spend >= targetCostFen * targetOrders || count >= targetOrders)) throw claimConflict();
  const growthOnly = grant.targets.every(entry => !entry.pause && increases(entry, entry.enable));
  for (const row of room.spendByAccount ?? []) observe('report/' + row.accountId, row.at, [row.fen]);
  for (const id of room.accountIds) {
    const row = accounts.get(id);
    if (row.costAt === null && row.costFen === null) {
      if (id !== accountId && growthOnly) {
        if (!confirmedNoRecord(row, points.get('report/' + id)?.values[0], room, asOf, at)) throw claimConflict();
        observe('cost/' + id, row.costQueriedAt, []);
      }
      continue;
    }
    if (!metric(row.costFen)) throw claimConflict();
    observe('cost/' + id, row.costAt, [row.costFen]);
  }
  const policy = managedPolicyFor(view, room, accountId);
  const targets = missing ? null : grant.targets.map(entry => claimTarget(account, room, entry, policy));
  if (targets) {
    const metricsAt = account.metricsAt ?? detailAt;
    if (metricsAt < detailAt) throw claimConflict();
    observe('detail', detailAt, []);
    observe('metrics', metricsAt, targets.flatMap(row => row.metrics));
  }
  const controls = room.accountIds.filter(id => view.controlAccountIds.includes(id)).sort();
  const identity = [day, roomIdentity(room), roomBinding(room), room.anchorName, room.learningKey, controls,
    room.liveByAccount !== undefined, health.safetyEnabled, health.managedOnly, health.knowledge?.revision,
    policy?.policyVersion, policy?.settingsVersion,
    structuredClone(policy?.actions), structuredClone(policy?.remaining)];
  const settings = targets?.map(({settings, original}) => [settings, original]);
  if (previous && (asOf < previous.asOf || directoryAt < previous.directoryAt || spend < previous.spend ||
      !isDeepStrictEqual(identity, previous.identity) || previous.settings && !isDeepStrictEqual(settings, previous.settings) ||
      [...previous.points.keys()].some(key => !points.has(key)))) throw claimConflict();
  return {identity, points, asOf, directoryAt, spend, settings, detailAt,
    ready: ready && !missing && costAt !== null && costFen !== null && !account.stale && at - detailAt < refreshAgeMs};
}

export function reviewManagedDecision(result, grant, previous, current) {
  compareRound(previous, current);
  const decision = managedDecision(result, grant, previous, current);
  const before = previous.baseline, after = current.baseline;
  if (!decision) return {decision, outdated: false};
  if (isDeepStrictEqual(previous.totals, current.totals)) {
    compareDecision(previous, current, grant, decision);
    return {decision, outdated: false};
  }
  const conflict = () => new ManagedError(409, '分析期间本场累计或核算读数发生变化，已停止托管，请重新核实。');
  if (!before.basis || !after.basis || !(after.asOf > before.asOf) || after.directoryAt < before.directoryAt ||
      after.paidCount !== before.paidCount && after.paidAt <= before.paidAt) throw conflict();
  const paired = ['spendFen', 'count'].some(key => before.basis[key] !== after.basis[key]);
  if (paired && after.basis.through <= before.basis.through) throw conflict();
  for (const [id, prior] of before.reports) {
    const latest = after.reports.get(id);
    if (!latest || latest.fen !== prior.fen && latest.at <= prior.at) throw conflict();
  }
  return {decision: null, outdated: true};
}

function compareDecision(previous, current, grant, {offset, target}) {
  const before = previous.baseline, after = current.baseline;
  if (before.context !== after.context || !isDeepStrictEqual(before.rows[offset], after.rows[offset])) {
    throw new ManagedError(409, '本场核算、归因付费、广告指标或设置已变化，请重新核实托管。');
  }
  const increasing = increases(grant.targets[offset], target.enabled);
  for (const [id, prior] of before.dailyReports) {
    const latest = after.dailyReports.get(id);
    if (!latest || latest.costFen !== prior.costFen || increasing && prior.costAt === null &&
        (!metric(prior.costQueriedAt) || !metric(latest.costQueriedAt) || latest.costQueriedAt < prior.costQueriedAt) ||
        ['costAt', 'detailAt'].some(key =>
      prior[key] === null ? latest[key] !== null : latest[key] === null || latest[key] < prior[key])) {
      throw new ManagedError(409, '本场关联广告户的日报消耗已变化或采集时间异常，请重新核实托管。');
    }
  }
}

function decisionEvent(grant, latest, decision) {
  const {accountId, targetOrders, targetCostFen} = grant;
  const {room, baseline: {rows}} = latest;
  const {count: paidCount, spendFen: sessionSpendFen} = room.orderAnalysis;
  const audit = {room, accountId, paidCount, sessionSpendFen, targetOrders, targetCostFen};
  if (!decision) return {...audit, action: 'hold', edition: null, id: null, previous: null, next: null};
  const {offset, target} = decision;
  const {edition, id} = target;
  const limit = adjustmentLimit(grant.targets[offset]);
  if (limit) {
    const action = {rate: 'adjust', budgetFen: 'budget', bidFen: 'bid'}[limit.field];
    return {...audit, action, edition, id, previous: rows[offset].pricing[limit.field], next: target[limit.field]};
  }
  return {...audit, action: target.enabled ? 'enable' : 'pause', edition, id, previous: rows[offset].enabled, next: target.enabled};
}

function receiptNumber(receipt, target, projectId, job) {
  const previous = adjustmentLimit(job.grant.targets[0])?.from ?? !target.enabled;
  if (receipt?.ok !== true || !isAccountId(receipt.requestId) || receipt.parentRequired !== false ||
      receipt.route !== 'api' || receipt.projectId !== projectId ||
      !isDeepStrictEqual(receipt.target, target) || receipt.previous !== previous ||
      job.learning?.requestId && receipt.requestId !== job.learning.requestId ||
      receipt.source !== undefined && receipt.source !== 'managed' || job.receipts.has(receipt.requestId) ||
      !Number.isSafeInteger(receipt.expiresAt)) return null;
  if (receipt.notSubmitted === true && receipt.sentAt === null &&
      ['failed', 'cancelled'].includes(receipt.state)) return receipt.requestId;
  const {createdAt, sentAt, observedAt, expiresAt} = receipt;
  if (receipt.notSubmitted === true || !Number.isSafeInteger(createdAt) || createdAt <= 0 ||
      !Number.isSafeInteger(sentAt) || createdAt > sentAt || sentAt > job.at ||
      sentAt >= Math.min(expiresAt, job.nextAt, (job.parent ?? job).readyUntil) || receipt.state === 'verified' &&
      (!Number.isSafeInteger(observedAt) || observedAt < sentAt || observedAt > job.at)) return null;
  return receipt.requestId;
}

export function managedLimitMessage(message) {
  if ([controlCapacityMessage, samplingNotice, evidenceNotice].includes(message)) return message;
  const capacity = typeof message === 'string' &&
    /^本场含关联户需新增采集([1-9]\d{0,3})户，当前预计可新增(0|[1-9]\d{0,3})户，请减少接管户数或稍后重试。$/u.exec(message);
  if (capacity && Number(capacity[1]) <= 4096 && Number(capacity[2]) < Number(capacity[1])) return message;
  return '托管动作或金额超过当前项目限额，本次未提交。';
}

function failure(error, message) {
  if (error?.status === 422) return new ManagedError(422, managedLimitMessage(error.message));
  if (error instanceof ManagedError) return error;
  if ([401, 403].includes(error?.status)) return new ManagedError(error.status, '连接或调控权限已变化，请重新核实授权。');
  if (error?.status === 409) return new ManagedError(409, '本户或本场已有操作，或中心托管授权已变化。');
  if (error?.status === 429) return new ManagedError(429, '已触发服务额度或频率限制，请核对后重新授权。');
  return new ManagedError(502, message);
}

export function createManaged({now, readState, perform, chat, lifetime, send, recordDecision, preflight, refreshRoom, learning, creationService, registerAdjustment}) {
  if (typeof send !== 'function') throw new ManagedError(503, '本机缺少中心托管授权服务。');
  const sessions = new Map();
  const retired = new Map();
  const unconfirmed = new Map();
  managers++;
  let closing;

  function beginLearning(job, before) {
    if (!learning) return;
    const {accountId, model, targetCostFen, targetOrders, targets} = job.grant;
    const edition = targets.every(row => row.edition === targets[0].edition) ? targets[0].edition : 'mixed';
    const ticket = learning.begin({kind: 'managed', room: {...before.room, learningKey: before.room.learningKey}, accountId, model,
      targetCostFen, targetOrders, history: job.grant.history === true, crossAccount: job.grant.crossAccount === true,
      edition, input: before.input});
    if (ticket) job.learning = {ticket, edition, requestId: null, index: null};
  }

  function beginExpertCall(job) {
    const {roomId, history} = job.grant;
    job.expertCall = createExpertCall({kind: 'managed', roomId, history, ticket: job.learning?.ticket, clock: now});
    return job.expertCall;
  }

  function finishExpertCall(job, phase, receipt) {
    const owner = job.parent ?? job;
    if (!owner.expertCall || phase === 'decided') return;
    const requestId = job.learning?.requestId ?? receipt?.requestId;
    owner.expertCall.finish(phase, undefined, {action: job.learning?.event?.action, outcome: phase, requestId});
    owner.expertCall = null;
  }

  function remember(job, phase, reason, receipt) {
    if (phase === 'verified' && receipt && receipt.attribution !== 'official' && job.learning?.event?.action !== 'create') {
      phase = 'unconfirmed';
      reason = '已核实目标值，尚无原请求生效的独立凭据，不计入托管效果。';
    }
    finishExpertCall(job, phase, receipt);
    if (!job.learning) return;
    const {ticket, event, index, edition, requestId, reference, expert, modelSent} = job.learning;
    const {growthTrial} = (job.parent ?? job).grant;
    if (phase !== 'decided') job.learning = null;
    ticket.record({action: event?.action ?? 'hold', edition: event?.edition ?? edition, index,
      id: event?.id ?? null, previous: event?.previous ?? null, next: event?.next ?? null, phase, requestId, reason,
      patternCount: reference?.count, operatorLessons: reference?.operatorLessons,
      expert: !!expert, modelSent: modelSent === true, growthTrial, attribution: receipt?.attribution, targetVerified: receipt?.state === 'verified',
      ...strategyRecord(job.learningStrategy), ...(receipt?.notSubmitted && {notSubmitted: true, state: receipt.state}),
      sentAt: receipt?.sentAt, observedAt: receipt?.observedAt});
  }

  function record(job, event, phase, requestId) {
    (job.parent ?? job).expertCall?.propose(event.action);
    if (recordDecision === undefined) return;
    try {
      const saved = recordDecision(structuredClone({...event, phase, requestId}));
      if (typeof saved?.then === 'function') {
        Promise.resolve(saved).catch(() => {});
        throw new Error();
      }
      if (saved === false) throw new Error();
    } catch {
      const message = phase === 'decided' || phase === 'hold'
        ? '本机托管决策记录保存失败，本轮未提交调控，已停止托管。'
        : '本机托管结果记录保存失败，已停止托管，请先按原请求核实调控回执，避免重复提交。';
      if (job.state !== 'running') job.message = message;
      throw new ManagedError(503, message);
    }
  }

  async function releaseLease(job) {
    let reported = false;
    if (job.modelFault && (job.grant.accountIds || job.safetyEnabled)) {
      try {
        const signal = AbortSignal.timeout(5_000);
        if (job.grant.accountIds) {
          checkedExpiry(await roomLease(send, job, 'reportRoomFault', signal), job, 'releaseManaged', now());
          return;
        }
        const request = {action: 'modelFault', ...job.lease};
        const reply = await send({action: 'workspace', domain: 'safety', request}, signal);
        reported = reply?.ok === true;
      } catch {
        job.message += '中心未确认模型故障告警，请人工核查。';
      }
    }
    try {
      const action = 'releaseManaged';
      const signal = AbortSignal.timeout(releaseTimeoutMs);
      if (job.grant.accountIds) checkedExpiry(await roomLease(send, job, action, signal), job, action, now());
      else leaseResult(await send({action, ...job.lease}, signal), job, action, now());
    } catch {
      if (!job.parent && !reported && (job.leaseUntil === null || now() < job.leaseUntil)) {
        if (job.leaseUntil !== null || job.stops) unconfirmed.set(job.grant.roomId, now() + maxLeaseMs);
        job.message += '中心未确认释放，原授权将在 90 秒内失效。';
      }
    }
  }

  function finish(job, state, message) {
    if (job.state !== 'running') return job.releasing;
    if (job.approval) resolveApproval(job, false);
    job.state = state;
    if (job.decisionStatus && job.decisionStatus.phase !== 'timeout') job.decisionStatus.phase = 'ended';
    job.message = message;
    if (job.awaitingReceipt) job.message += '请先按原请求复核调控回执。';
    job.nextAt = null;
    job.evidence = null;
    clearTimeout(job.expiry);
    clearTimeout(job.leaseExpiry);
    job.controller.abort();
    if (job.requested) {
      job.releasing = releaseLease(job).finally(() => {
        job.releasing = null;
        unreserve(job);
      });
    }
    unreserve(job);
    return job.releasing;
  }

  function checkTime(job, at) {
    if (job.approval && at >= job.strategy.expiresAt) resolveApproval(job, false);
    if (at >= job.expiresAt) finish(job, 'stopped', '本场托管授权已到期。');
    if (!Number.isSafeInteger(at) || at < job.at) finish(job, 'error', '本机时间异常，请重新核实托管授权。');
    if (job.reportHold && at >= job.reportHold.until) finish(job, 'error', reportHoldText(job.reportHold, true));
    if (job.leaseUntil !== null && at >= job.leaseUntil) finish(job, 'error', '中心托管授权已过期，请重新授权。');
    if (job.state === 'running' && !job.dataHold && at >= job.decisionStatus?.deadlineAt) {
      job.decisionStatus.phase = 'timeout';
      finish(job, 'error', '连续 5 分钟未取得有效决策，已停止托管。请核实本场数据和分析状态后重新授权。');
    }
    if (at >= job.queueUntil) finish(job, 'error', '本场分析排队超时，已停止托管。');
    if (at >= job.modelUntil && job.state === 'running') {
      if (job.awaitingModel) job.modelFault = true;
      finish(job, 'error', '分析已超过本轮有效期，请重新确认托管。');
    }
    if (job.analysis && job.state === 'running' && at >= job.readyUntil) job.analysis.abort(new ExpiredEvidence());
    job.at = at;
  }

  function ensureCurrent(job, at) {
    if (job.parent) ensureCurrent(job.parent, at);
    checkTime(job, at);
    if (job.state !== 'running') throw new ManagedError(409, job.message);
  }

  function acceptedDecision(job, kind) {
    const {decisionStatus, at} = job;
    job.holdReview = kind === 'verified' ? null : reviewHolds(job, job.evidence);
    delete decisionStatus.resumedAt;
    delete decisionStatus.observedAt;
    delete decisionStatus.observationUntil;
    decisionStatus.phase = 'decided';
    decisionStatus.lastDecision = kind;
    decisionStatus.lastDecisionAt = at;
    decisionStatus.deadlineAt = at + decisionGapMs;
  }

  async function requestLease(job, action, signal) {
    const claiming = action === 'claimManaged';
    const whole = !!job.grant.accountIds;
    let sentAt, result;
    if (claiming) {
      const command = {action, ...job.lease};
      const {durationMinutes, maxActions, targets} = job.grant;
      if (!whole) Object.assign(command, {durationMinutes, maxActions, targets: structuredClone(targets)});
      if (job.grant.roomLeaseId) command.roomLeaseId = job.grant.roomLeaseId;
      if (job.grant.growthApproval) command.growthApproval = job.grant.growthApproval;
      job.requested = true;
      sentAt = now();
      result = whole ? await roomLease(send, job, action, signal) : await send(command, signal);
    } else {
      ({sentAt, result} = await renewManagedLease({now, send}, job));
    }
    signal.throwIfAborted();
    ensureCurrent(job, now());
    if (claiming) job.centerLimit = whole ? Infinity : job.at + job.grant.durationMinutes * 60_000;
    job.leaseUntil = whole ? checkedExpiry(result, job, action, job.at) : leaseResult(result, job, action, job.at);
    if (!claiming && whole && job.renewalHold !== undefined) {
      if (!validReportHold(job.renewalHold, job.at) || result > job.renewalHold.until) {
        throw new ManagedError(409, '中心返回的累计消耗回退信息或等待期限异常，已停止托管。');
      }
      pauseReport(job, job.renewalHold);
      signal.throwIfAborted();
    } else if (job.reportHold && sentAt >= job.reportHold.observedAt && !job.work) {
      job.recoveryHold = job.reportHold;
      job.reportHold = null;
      job.message = '中心已确认累计消耗恢复，正在重新核验本场数据。';
      job.nextAt = job.at;
    }
    job.renewAt = sentAt + renewMs;
    if (!claiming && whole && job.renewalDataHold !== undefined) {
      if (job.renewalHold !== undefined || !validDataHold(job.renewalDataHold, job.at)) {
        throw new ManagedError(409, '中心返回的数据等待状态异常，已停止托管。');
      }
      pauseData(job, job.renewalDataHold);
    } else if (job.dataHold && sentAt >= job.dataHold.detectedAt && !job.work && !job.reportHold) {
      job.dataHold = null;
      job.decisionStatus.resumedAt = job.at;
      job.decisionStatus.deadlineAt = job.at + decisionGapMs;
      job.decisionStatus.phase = 'checking';
      job.message = '中心已确认数据恢复，正在重新核验本场数据和授权。';
      job.nextAt = Math.max(job.at, (job.lastAnalysisAt ?? -Infinity) + intervalMs);
    }
    clearTimeout(job.leaseExpiry);
    job.leaseExpiry = setTimeout(() => checkTime(job, job.leaseUntil), job.leaseUntil - job.at);
    job.leaseExpiry.unref();
  }

  function renew(job) {
    if (job.awaitingReceipt && job.grant.targets && adjustmentLimit(job.grant.targets[0])) return;
    if (!job.renewal && job.at >= job.renewAt) {
      job.renewal = requestLease(job, 'renewManaged', job.controller.signal).catch(error => {
        finish(job, 'error', failure(error, '中心托管授权续期失败，已停止托管。').message);
      }).finally(() => {
        job.renewal = null;
        unreserve(job);
      });
    }
    return job.renewal;
  }

  async function readAccount(job, signal) {
    signal.throwIfAborted();
    const view = await readState(job.grant.accountId, signal);
    signal.throwIfAborted();
    ensureCurrent(job, now());
    return view;
  }

  function inspectState(job, view, prior) {
    const parent = job.parent;
    if (parent) {
      checkRound(job);
      assertRoomCurrent(view, parent.grant, parent.identity, parent.at, parent.evidence);
    }
    const checked = inspectManaged(view, job.grant, job.at, prior);
    checked.view = view;
    if (job.parent && !job.requested) checkExpert(job, view);
    if (view.health.safetyEnabled === true) job.safetyEnabled = true;
    return checked;
  }

  async function inspect(job, signal, prior) {
    return inspectState(job, await readAccount(job, signal), prior);
  }

  async function inspectForClaim(job, signal) {
    const view = await readAccount(job, signal);
    const {grant, at: startedAt} = job;
    const account = view.accounts?.find(row => row.accountId === grant.accountId);
    const room = view.rooms?.find(row => row.roomId === grant.roomId);
    const {detailAt, costAt} = account ?? {};
    const expired = stamp => Number.isSafeInteger(stamp) && startedAt - stamp >= intervalMs;
    const recovering = !job.parent && account && room && isAccountList(room.accountIds) && (detailAt === null || costAt === null ||
      expired(detailAt) || expired(costAt) || expired(accountLiveAt(room, grant.accountId)));
    const initial = recovering ? null : inspectState(job, view, job.evidence);
    if (initial && startedAt - detailAt < refreshAgeMs) return initial;
    let sample = claimSample(view, grant, startedAt, null, recovering);
    if (typeof preflight !== 'function') {
      throw new ManagedError(503, '本户广告明细需要刷新，本机缺少申请前刷新服务。');
    }
    const deadline = AbortSignal.timeout(refreshTimeoutMs);
    const waiting = AbortSignal.any([signal, deadline]);
    function probe(state, at) {
      waiting.throwIfAborted();
      ensureCurrent(job, at);
      if (job.parent) {
        checkRound(job);
        managedRoom(state, job.parent.grant, job.parent.identity, job.at);
      }
      if (at - startedAt >= refreshTimeoutMs) throw new ManagedError(504, '本户广告明细刷新超时，已停止托管申请。');
      sample = claimSample(state, grant, at, sample, recovering);
      return sample.ready && (detailAt === null || sample.detailAt > detailAt || startedAt - detailAt < refreshAgeMs);
    }
    try {
      const refreshed = await preflight(grant.accountId, detailAt, waiting, probe);
      waiting.throwIfAborted();
      if (refreshed !== true) throw claimConflict();
      const current = await readAccount(job, waiting);
      if (!probe(current, job.at)) throw claimConflict();
      if (detailAt === null) throw new ManagedError(409, '本户明细已补齐，请先核对广告对象和原设置，再重新授权。');
      const updated = inspectState(job, current, initial?.baseline);
      if (initial) compareRound(initial, updated);
      updated.claimSample = sample;
      return updated;
    } catch (error) {
      if (signal.aborted) throw new ManagedError(409, '本次托管申请已中止。');
      if (job.parent && !job.requested && (refreshUnavailable(error) || deadline.aborted && error === deadline.reason)) {
        checkRound(job);
        return null;
      }
      if (deadline.aborted || error?.status === 504) throw new ManagedError(504, '本户广告明细刷新超时，已停止托管申请。');
      if (error instanceof ManagedError) throw error;
      if (error?.status === 409) throw new ManagedError(409, '刷新时授权目录或本户广告明细已失效，已停止托管申请。');
      throw failure(error, '本户广告明细刷新失败，已停止托管申请。');
    }
  }

  function singleExpertKey(job, before) {
    const {grant, at} = job;
    const {room, view} = before;
    if (!view.health.expert || !expertAllowed(grant, job.learning?.ticket, view, room, at)) return null;
    const key = managedExpertKey(view, room, at, grant.crossAccount === true);
    return key && JSON.stringify([key, job.learning.ticket.roomEvidence]);
  }

  function waitForObservation(job, snapshot) {
    const {at, grant, decisionStatus} = job;
    const {verified, pending, until} = reviewObservation(snapshot, grant, at, intervalMs);
    job.lastReadings = null;
    job.nextAt = at + (until > at ? Math.min(intervalMs, until - at) : intervalMs);
    decisionStatus.phase = verified ? 'observing' : 'waiting';
    if (verified) {
      decisionStatus.observedAt = at;
      decisionStatus.observationUntil = until;
      decisionStatus.deadlineAt = at + decisionGapMs;
      job.holdReview = reviewHolds(job, job.evidence);
    }
    job.message = pending ? '调控回执待核实，请按原请求复核。' : verified ?
      '调控后正在观察，已复核本场核算和广告状态，观察结束后重新判断。' :
      '调控后正在观察，等待广告明细和本场核算覆盖截止时间。';
    remember(job, 'skipped', job.message);
  }

  function skipRepeated(job, before) {
    if (before.waiting) {
      if (!(job.at < evidenceDeadline(before, job.grant.accountId).until)) throw new ExpiredEvidence();
      job.evidence = before.baseline;
      beginLearning(job, before);
      waitForObservation(job, before);
      return true;
    }
    if (job.lastReadings !== before.readings || job.at - job.lastAnalysisAt >= reviewMs) return false;
    beginLearning(job, before);
    if (job.lastExpertKey !== singleExpertKey(job, before) ||
        job.lastExpert && !job.learning?.ticket.matchesExpert?.(job.lastExpert, before.view, job.grant.crossAccount === true)) {
      job.learning = null;
      return false;
    }
    job.evidence = before.baseline;
    job.nextAt = job.at + intervalMs;
    if (!(job.at < evidenceDeadline(before, job.grant.accountId).until)) throw new ExpiredEvidence();
    acceptedDecision(job, 'unchanged');
    job.message = unchangedMessage;
    beginExpertCall(job).unchanged();
    remember(job, 'skipped', '本场数据和广告状态未变化，等待新读数。');
    return true;
  }

  function checkRound(job) {
    ensureCurrent(job, now());
    (job.parent ?? job).roundSignal?.throwIfAborted();
    if (job.at >= job.nextAt) throw new ManagedError(409, '分析已超过本轮有效期，请重新确认托管。');
    if (job.at >= (job.parent ?? job).readyUntil) throw new ExpiredEvidence();
  }

  function checkModelStart(job) {
    checkRound(job);
    if (job.grant.accountIds && Math.min(job.readyUntil, job.modelUntil, job.decisionStatus.deadlineAt) - job.at <= modelReserveMs) {
      throw new ExpiredEvidence('本轮剩余时间不足，未提交调控，下轮将按新数据重新判断。');
    }
  }

  async function withModel(job, analyze) {
    const queued = activeModels >= maxModels;
    if (queued && job.autonomous && waiting.size >= maxQueued) {
      job.roomSummary = null;
      job.lastReadings = null;
      job.decisionStatus.phase = 'queued';
      job.message = '本机分析队列已满，等待空位后重新核实本场数据。';
      job.nextAt = job.at + renewMs;
      return null;
    }
    if (queued) await waitForModel(job);
    else activeModels++;
    try {
      ensureCurrent(job, now());
      job.queueUntil = Infinity;
      job.modelUntil = job.at + intervalMs;
      if (queued) await renew(job);
      job.roundSignal?.throwIfAborted();
      return await analyze(queued);
    } finally {
      job.analysis = null;
      job.modelUntil = Infinity;
      const next = waiting.values().next().value;
      if (next) next();
      else activeModels--;
    }
  }

  async function requestModel(request) {
    const {signal} = request;
    signal.throwIfAborted();
    const {promise, reject} = Promise.withResolvers();
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, {once: true});
    try {
      return await Promise.race([chat(request), promise]);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async function confirmRound(job) {
    checkRound(job);
    const renewal = renew(job);
    if (!renewal) return false;
    await renewal;
    checkRound(job);
    return true;
  }

  async function reviewBeforeSubmit(job, result, before) {
    const owner = job.parent ?? job;
    await confirmRound(owner);
    let prior = before;
    for (;;) {
      const latest = await inspect(job, job.controller.signal, prior.baseline);
      if (prior !== before) compareRound(prior, latest);
      const review = reviewManagedDecision(result, job.grant, before, latest);
      if (!await confirmRound(owner)) return {...review, latest};
      prior = latest;
    }
  }

  function checkExpert(job, view) {
    const {expert, ticket} = job.learning ?? job.parent?.learning ?? {};
    if (!expert) return;
    const owner = job.parent ?? job;
    const room = view.rooms.find(row => row.roomId === owner.grant.roomId);
    if (!ticket.matchesExpert(expert, view, owner.grant.crossAccount === true) || !expertAllowed(owner.grant, ticket, view, room, now()) ||
        roomIdentity(room) !== owner.identity) {
      owner.expertCall?.changed();
      throw new ManagedError(409, '专家经验版本、本场核算或历史辅助授权已变化，本轮未提交。');
    }
    ticket.checkReferences();
  }

  function checkReferences(job, view) {
    job.learning?.reference?.check(view);
    checkExpert(job, view);
  }

  async function verifyReferences(job, signal) {
    const state = await readState('summary', signal, undefined, 'desktop');
    signal.throwIfAborted();
    checkRound(job);
    if (job.grant.accountIds) assertRoomCurrent(state, job.grant, job.identity, job.at, job.evidence);
    checkReferences(job, state);
  }

  async function primaryAnalysis(job, snapshot, rules, signal) {
    const {grant} = job;
    const {view, room} = snapshot;
    const ticket = job.learning?.ticket;
    const audit = beginExpertCall(job);
    const input = ticket?.managedInput ?? snapshot.input;
    const instructions = ticket ? ticket.instructions(rules) : snapshot.directInstructions ?? rules;
    const reference = grant.history === true && (room.accountIds.length === 1 || grant.crossAccount === true) &&
      ticket?.canReferencePatterns?.() &&
      await learning.managedReferences?.({ticket, view, room, grant, input, instructions, signal});
    signal.throwIfAborted();
    let raw, denied = false;
    const request = {model: grant.model, instructions, input, signal};
    if (reference) {
      ticket.checkReferences();
      const {count, operatorLessons, check} = reference;
      job.learning.reference = {count, operatorLessons, check};
      request.instructions = reference.instructions;
      request.input = reference.input;
    }
    request.beforeSend = async active => {
      try {
        active.throwIfAborted();
        await confirmRound(job);
        if (reference) await verifyReferences(job, active);
        else checkExpert(job, view);
        active.throwIfAborted();
        if (job.awaitingModel) {
          checkModelStart(job);
          audit.request();
          if (job.learning) job.learning.modelSent = true;
        }
      } catch (error) { denied = true; audit.denied(); throw error; }
    };
    checkRound(job);
    const feedback = reviewHolds(job, snapshot.baseline)?.feedback;
    if (feedback && request.instructions.length + feedback.length < 16384) request.instructions += '\n' + feedback;
    request.instructions = managedCheck(request.input, request.instructions);
    const crossAccount = grant.crossAccount === true;
    const readOnly = grant.accountIds?.filter(id => snapshot.baseline.dailyReports.get(id)?.costQueriedAt != null &&
      !snapshot.baseline.spentAccounts.has(id) && snapshot.baseline.reports.get(id)?.fen === 0);
    const candidate = view.health.expert && expertAllowed(grant, ticket, view, room, job.at) &&
      expertReference({view, room, input: request.input, instructions: request.instructions, kind: 'managed', now: job.at,
        crossAccount, audit, readOnly: readOnly?.length ? readOnly : undefined});
    const expert = candidate && ticket.matchesExpert?.(candidate, view, crossAccount) ? candidate : null;
    if (expert) job.learning.expert = expert;
    if (grant.accountIds) {
      const {投手经验, 经验归纳, 开场参考} = reference ? JSON.parse(reference.input) : {};
      const readings = createHash('sha256').update(JSON.stringify([
        snapshot.readings, ticket?.roomEvidence, 投手经验, 经验归纳, 开场参考,
        expert && [expert.version, expert.access, expert.stage, expert.condition, expert.plan, expert.items.map(({token, ...item}) => item)]])).digest('hex');
      if (job.lastReadings === readings && job.at - job.lastAnalysisAt < reviewMs) {
        await request.beforeSend(signal);
        checkRound(job);
        const reviewAt = job.lastAnalysisAt + reviewMs;
        if (job.at < reviewAt) {
          acceptedDecision(job, 'unchanged');
          job.nextAt = Math.min(job.modelUntil, reviewAt);
          job.message = grant.growth?.mode === 'shadow' ?
            '已复核本场数据和广告状态，读数未变化，沿用影子判断，跳过模型分析，未提交调控。' : unchangedMessage;
          audit.unchanged();
          finishExpertCall(job, 'skipped');
          if (grant.growth) remember(job, 'skipped', job.message);
          else job.learning = null;
          return unchangedRoom;
        }
      }
      job.lastReadings = null;
      job.lastAnalysisAt = job.modelUntil - intervalMs;
      snapshot.readings = readings;
    }
    if (!grant.accountIds) {
      job.lastExpert = expert && {...expert, instructions: undefined, input: undefined};
      if (!expert && job.lastExpertKey) job.lastExpertKey = undefined;
    }
    audit.select(view, candidate, expert);
    if (expert) {
      ticket.checkReferences();
      request.input = expert.input;
      request.instructions = expert.instructions;
    }
    checkModelStart(job);
    job.awaitingModel = true;
    try {
      raw = await requestModel(request);
      audit.returned(raw);
      signal.throwIfAborted();
    } catch (error) {
      if (!denied && !job.controller.signal.aborted && !(error instanceof ExpiredEvidence)) job.modelFault = true;
      throw error;
    } finally {
      job.awaitingModel = false;
    }
    checkRound(job);
    const {reply, usage} = expertResult(raw, expert);
    audit.feedback(usage);
    if (expert && !expertFeedbackComplete(usage, expert)) {
      job.learning.restrictGrowth = true;
      job.learning.expertConflict = expertFeedbackConflict(usage, expert);
    }
    checkRound(job);
    if (reference) await verifyReferences(job, signal);
    else checkExpert(job, view);
    return reply;
  }

  function applyExpertDecision(job, growth, priorHold) {
    const {expert, event, restrictGrowth} = job.learning ?? {};
    const result = expertDecision(expert?.plan, event?.action, !!growth, !!priorHold, !!restrictGrowth, job.learning?.expertConflict);
    if (result.impact) job.expertCall?.impact(result.impact);
    return result.hold;
  }

  function expertNotice(context) {
    if (context?.restrictGrowth) return '专家经验回执缺失或存在冲突，本轮禁止放量。';
    if (context?.expert?.plan?.restrict) return '本场连续增量触发经验风险复核，本轮禁止放量，请核对回传和对象消耗。';
    return '';
  }

  async function compareHistory(job, before, result, analysis, restricted) {
    const {grant, learning: context} = job;
    const {event, index} = context;
    const ask = ({instructions, input, signal, requireCurrent}) =>
      requestModel({model: grant.model, instructions, input, signal, beforeSend: async active => {
        checkRound(job);
        const current = await inspect(job, active, before.baseline);
        checkReferences(job, current.view);
        compareRound(before, current);
        managedDecision(result, grant, before, current);
        await confirmRound(job);
        requireCurrent();
      }});
    const use = await context.ticket.compare({action: event.action, index, previous: event.previous, next: event.next,
      edition: event.edition ?? context.edition, ask, signal: analysis, restricted});
    analysis.throwIfAborted();
    return use.hold;
  }

  async function analyze(job, checked, queued) {
    const {grant, controller: {signal}} = job;
    ensureCurrent(job, now());
    let before = checked;
    if (queued) {
      before = await inspect(job, signal, checked.baseline);
      compareRound(checked, before);
      ensureCurrent(job, now());
      if (skipRepeated(job, before)) return null;
    }
    job.message = '正在分析本场消耗和归因付费。';
    job.nextAt = job.modelUntil;
    const {until, increaseUntil} = evidenceDeadline(before, grant.accountId);
    job.readyUntil = until;
    job.lastReadings = null;
    job.lastAnalysisAt = job.at;
    const analysis = AbortSignal.any([signal, AbortSignal.timeout(job.nextAt - job.at)]);
    beginLearning(job, before);
    const ticket = job.learning?.ticket;
    job.lastExpertKey = singleExpertKey(job, before);
    const raw = await primaryAnalysis(job, before, managedInstructions(grant), analysis);
    let result, decision;
    try {
      result = ticket && hasFields(raw, ['text', 'assessment'], []) ? {text: raw.text} : raw;
      decision = managedDecision(result, grant, before, before);
      if (ticket) {
        const event = decisionEvent(grant, before, decision);
        ticket.primary(raw, event);
        job.learning.event = event;
        job.learning.index = decision ? decision.offset + 1 : null;
      }
    } catch (error) {
      if (!signal.aborted) job.modelFault = true;
      throw error;
    }
    const growth = decision && increases(grant.targets[decision.offset], decision.target.enabled);
    const restricted = !!(growth && job.learning?.restrictGrowth);
    if (growth && !restricted) {
      job.readyUntil = increaseUntil;
      checkRound(job);
    }
    const previousHold = ticket && await compareHistory(job, before, result, analysis, restricted);
    const hold = applyExpertDecision(job, growth, previousHold);
    if (!restricted && !hold) return {result, before, hold: false};
    job.readyUntil = until;
    return {result: {text: '{"action":"hold"}'}, before, hold: true};
  }

  async function startRoom(job, signal) {
    const view = await readState('summary', signal, undefined, 'desktop');
    signal.throwIfAborted();
    if (job.autonomous) ensureCurrent(job, now());
    const room = managedRoom(view, job.grant, undefined, now());
    await requestLease(job, 'claimManaged', signal);
    job.roomSummary = view;
    return {room};
  }

  async function applySelection(job, selection, choice) {
    const {exact, result} = selection;
    let {before} = selection;
    const {signal} = job.controller;
    const skip = message => {
      if (job.learningStrategy) job.learningStrategy.state = 'skipped';
      job.decisionStatus.phase = 'waiting';
      job.message = message;
      remember(job, 'skipped', job.message);
    };
    const changed = '分析期间本场读数已更新，本轮未提交，下轮按新数据判断。';
    const action = newJob(exact, now());
    action.parent = job;
    action.nextAt = job.nextAt;
    const cancel = () => action.controller.abort();
    signal.addEventListener('abort', cancel, {once: true});
    let clear;
    try {
      if (action.at - before.baseline.detailAt >= refreshAgeMs) {
        job.message = '正在刷新所选广告户的明细并复核本场读数。';
        action.evidence = before.baseline;
        const refreshed = await inspectForClaim(action, action.controller.signal);
        if (!refreshed) return skip('所选广告户的明细刷新未获确认，本轮未提交，下轮重新核验。');
        await confirmRound(job);
        if (reviewManagedDecision(result, exact, before, refreshed).outdated) return skip(changed);
        before = refreshed;
      }
      if (adjustmentLimit(exact.targets[0])) clear = registerAdjustment(exact);
      checkRound(job);
      await requestLease(action, 'claimManaged', action.controller.signal);
      const {decision, outdated, latest} = await reviewBeforeSubmit(action, result, before);
      checkRound(job);
      if (outdated) return skip(changed);
      checkReferences(job, latest.view);
      job.learning?.ticket.checkComparison();
      if (!isDeepStrictEqual(decision?.target, choice.target)) throw new ManagedError(409, '本轮广告选择与执行对象不一致。');
      action.evidence = latest.baseline;
      action.learning = job.learning;
      action.learningStrategy = job.learningStrategy;
      job.learning = null;
      job.awaitingReceipt = true;
      job.decisionStatus.phase = 'submitting';
      job.message = '正在核实本场广告调控结果。';
      await submit(action, decisionEvent(exact, latest, decision), decision, before, latest);
      job.actions++;
      job.message = '本轮调控已核实，继续托管整个直播间。';
    } finally {
      job.awaitingReceipt = false;
      signal.removeEventListener('abort', cancel);
      await finish(action, 'stopped', '本次调控已结束。');
      clear?.();
    }
  }

  async function analyzeRoom(job) {
    const {grant, roundSignal: signal} = job;
    job.learningStrategy = null;
    ensureCurrent(job, now());
    job.decisionStatus.phase = 'checking';
    job.message = '正在核对本场全部关联户及广告。';
    const snapshot = await inspectRoom({readState, refreshRoom, creationService, now}, job);
    ensureCurrent(job, now());
    job.roundSignal.throwIfAborted();
    if (!snapshot) {
      job.lastReadings = null;
      job.decisionStatus.phase = job.roomWait?.phase ?? 'waiting';
      job.message = job.roomWait?.message ?? '正在刷新本场关联户的广告明细，数据齐备后自动继续托管。';
      job.nextAt = job.roomWait?.nextAt ?? job.at + 5_000;
      return null;
    }
    if (job.recoveryHold) {
      verifyRecovery(snapshot.room, job.recoveryHold);
      job.recoveryHold = null;
    }
    checkRoomProgress(job.evidence, snapshot.baseline);
    job.evidence = snapshot.baseline;
    job.readyUntil = Math.min(snapshot.readyUntil, job.expiresAt);
    const {model, targetCostFen, targetOrders} = grant;
    const {room, input, instructions} = snapshot;
    const ticket = learning?.begin({kind: 'managed', room, accountId: null, model,
      targetCostFen, targetOrders, history: grant.history === true, crossAccount: grant.crossAccount === true,
      edition: 'mixed', input});
    if (ticket) job.learning = {ticket, edition: 'mixed', index: null, requestId: null};
    if (snapshot.waiting) {
      if (job.at >= job.readyUntil) throw new ExpiredEvidence();
      waitForObservation(job, snapshot);
      return null;
    }
    job.message = '正在分析本场消耗、归因付费和各户广告。';
    job.decisionStatus.phase = 'analyzing';
    job.nextAt = job.modelUntil;
    if (job.autonomous) job.analysis = new AbortController();
    const analysis = AbortSignal.any([signal, AbortSignal.timeout(job.nextAt - job.at), ...(job.analysis ? [job.analysis.signal] : [])]);
    const raw = await primaryAnalysis(job, snapshot, instructions, analysis);
    if (raw === unchangedRoom) return null;
    checkRound(job);
    const reply = !snapshot.judge && ticket && hasFields(raw, ['text', 'assessment'], []) ? {text: raw.text} : raw;
    const {choice, skipped, strategy} = roomJudgment(snapshot, reply);
    if (skipped) {
      job.decisionStatus.phase = 'waiting';
      job.message = skipped;
      remember(job, 'skipped', skipped);
      return null;
    }
    const selection = choice?.target ? selectedOperation(grant, snapshot, choice) : null;
    if (strategy) {
      Object.assign(strategy, {proposalId: requestNumber(), createdAt: job.at,
        expiresAt: Math.min(job.nextAt, job.readyUntil, job.decisionStatus.deadlineAt,
          grant.growth.expiresAt, grant.growth.plannedEndAt ?? Infinity)});
      job.learningStrategy = strategy;
    }
    if (!ticket) return {choice, snapshot, selection, strategy};
    const event = selection ? decisionEvent(selection.exact, selection.before, {offset: 0, target: choice.target}) :
      {action: choice?.action ?? 'hold', accountId: choice?.template?.accountId ?? null,
        edition: choice?.template?.edition ?? 'mixed', previous: null, next: choice ? false : null};
    ticket.primary(raw, {...event, ...strategyRecord(strategy)});
    const index = choice?.index ?? null;
    Object.assign(job.learning, {event, edition: event.edition, index});
    const ask = ({instructions, input, signal, requireCurrent}) =>
      requestModel({model, instructions, input, signal, beforeSend: async active => {
        const view = await readState('summary', active, undefined, 'desktop');
        assertRoomCurrent(view, grant, job.identity, now(), job.evidence);
        checkReferences(job, view);
        await confirmRound(job);
        requireCurrent();
        checkModelStart(job);
      }});
    const growth = !!(choice?.template || selection && increases(selection.exact.targets[0], choice.target.enabled));
    const restricted = !!(growth && job.learning.restrictGrowth);
    const comparison = await ticket.compare({...event, index, ask, signal: analysis, restricted});
    const hold = applyExpertDecision(job, growth, comparison.hold);
    analysis.throwIfAborted();
    ticket.checkComparison();
    if (hold && strategy && strategy.mode !== 'shadow') strategy.state = 'hold';
    return {choice: hold ? null : choice, snapshot, selection, strategy};
  }

  function resolveApproval(job, approved) {
    const pending = job.approval;
    job.approval = null;
    job.strategy.state = approved ? 'approved' : 'expired';
    job.decisionStatus.phase = approved ? 'checking' : 'waiting';
    job.message = approved ? '已收到人工确认，正在重读本场投放和额度。' : '本轮建议已失效，未提交调控。';
    pending.resolve(approved);
  }

  function approve({roomId, runId, proposalId}) {
    const job = sessions.get('room/' + roomId);
    if (job) ensureCurrent(job, now());
    if (!job?.approval || job.dataHold || job.runId !== runId || job.strategy.proposalId !== proposalId || job.strategy.state !== 'pending' ||
        job.strategy.createdAt > job.at || job.at >= job.strategy.expiresAt || job.awaitingReceipt) {
      throw new ManagedError(409, '本轮建议已失效、已确认或与当前授权不符，请刷新后核对。');
    }
    job.strategy.approvedAt = job.at;
    resolveApproval(job, true);
  }

  async function reviewStrategy(job, judgment) {
    const {strategy, snapshot, choice, selection} = judgment;
    if (strategy.state === 'pending') {
      job.decisionStatus.phase = 'approval';
      job.message = '等待人工确认本轮建议，逾期将按新数据重新判断。';
      job.nextAt = strategy.expiresAt;
      job.approval = Promise.withResolvers();
      if (!await job.approval.promise) {
        job.lastReadings = null;
        if (job.state === 'running') job.nextAt = job.lastAnalysisAt + intervalMs;
        remember(job, 'skipped', '本轮建议未获人工确认，未提交调控。');
        return false;
      }
      selection.exact.growthApproval = strategyApproval(strategy, strategy.approvedAt);
    }
    const latest = await inspectRoom({readState, refreshRoom, creationService, now}, job);
    ensureCurrent(job, now());
    job.roundSignal.throwIfAborted();
    if (latest) checkRoomProgress(snapshot.baseline, latest.baseline);
    if (!latest || latest.waiting || job.at >= Math.min(job.nextAt, job.readyUntil) || latest.strategyEvidence !== snapshot.strategyEvidence) {
      strategy.state = job.at >= Math.min(job.nextAt, job.readyUntil) ? 'expired' : 'skipped';
      job.lastReadings = null;
      job.decisionStatus.phase = job.roomWait?.phase ?? 'waiting';
      job.message = job.roomWait?.message ?? '本场读数、候选或额度已变化，或建议已过期。本轮未提交，将重新判断。';
      job.nextAt = Math.max(job.lastAnalysisAt + intervalMs, job.roomWait?.nextAt ?? job.at + (latest ? intervalMs : 5_000));
      remember(job, 'skipped', job.message);
      return false;
    }
    checkReferences(job, latest.view);
    job.learning?.ticket.checkComparison();
    const current = selectedOperation(job.grant, latest, choice);
    if (!isDeepStrictEqual(current.exact.targets, selection.exact.targets)) throw new ManagedError(409, '本次授权对象或金额已变化。');
    selection.before = current.before;
    return true;
  }

  async function roomRound(job) {
    const {grant, controller: {signal}} = job;
    const judgment = await withModel(job, () => analyzeRoom(job));
    if (!judgment) return;
    const {choice, snapshot, selection, strategy} = judgment;
    await confirmRound(job);
    if (job.learning?.reference || choice && strategy?.state !== 'shadow') await verifyReferences(job, signal);
    checkRound(job);
    if (strategy) job.strategy = strategy;
    if (!choice || strategy?.state === 'shadow') {
      const {room} = snapshot;
      const event = decisionEvent({...grant, accountId: null}, {room, baseline: room}, null);
      record(job, event, 'hold', null);
      if (job.learning) Object.assign(job.learning, {event, index: null});
      job.message = strategy?.state === 'shadow' ? '影子模式已记录本轮判断，未提交调控。' : '本轮维持整个直播间的当前投放。';
      job.message += expertNotice(job.learning);
      const restricted = job.learning?.restrictGrowth;
      remember(job, 'hold', job.message);
      job.lastReadings = restricted ? null : snapshot.readings;
      acceptedDecision(job, strategy?.state === 'shadow' ? 'shadow' : 'hold');
      return;
    }
    const id = choice.template?.accountId ?? choice.target.accountId;
    const last = lastAction.get(id);
    if (last !== undefined && job.at - last < intervalMs) {
      if (strategy) strategy.state = 'skipped';
      job.decisionStatus.phase = 'observing';
      job.message = '该户刚完成调控，下轮再核对投放效果。';
      remember(job, 'skipped', job.message);
      return;
    }
    if (selection) {
      job.decisionStatus.phase = 'checking';
      if (strategy && !await reviewStrategy(job, judgment)) return;
      const previous = job.actions;
      await applySelection(job, selection, choice);
      if (strategy) strategy.state = job.actions > previous ? 'verified' : 'skipped';
    }
    else {
      job.awaitingReceipt = true;
      job.decisionStatus.phase = 'submitting';
      job.message = '正在核实本场新建的广告。';
      job.expertCall?.propose('create');
      try {
        const row = await snapshot.creation.createForRoom(grant, choice.template, signal, view => {
          checkRound(job);
          assertRoomCurrent(view, job.grant, job.identity, job.at, job.evidence);
          checkReferences(job, view);
          job.learning?.ticket.checkComparison();
        });
        ensureCurrent(job, now());
        job.actions++;
        job.message = '已按授权模板新建关闭状态的广告，继续托管整个直播间。';
        if (job.learning) {
          job.learning.requestId = row.requestId;
          job.learning.event.id = row.edition === 'marketing' ? row.promotionId : row.projectId;
        }
        remember(job, 'verified', job.message, row);
        acceptedDecision(job, 'verified');
      } catch (error) {
        const row = error.receipt;
        if (row && job.learning) job.learning.requestId = row.requestId;
        if (row?.state === 'pending') {
          const message = '本次新建广告回执待核实，请在新建记录中按原请求复核。';
          remember(job, 'unconfirmed', message, row);
          throw new ManagedError(409, message);
        }
        remember(job, 'failed', '本轮未能新建广告。', row);
        throw error;
      } finally {
        job.awaitingReceipt = false;
        lastAction.set(id, now());
      }
    }
    ensureCurrent(job, now());
    job.nextAt = job.at + intervalMs;
  }

  async function round(job, initial) {
    if (job.grant.accountIds) return roomRound(job);
    const {grant, controller: {signal}} = job;
    ensureCurrent(job, now());
    const checked = initial ?? await inspect(job, signal, job.evidence);
    if (job.evidence) compareEvidence(job.evidence, checked.baseline);
    ensureCurrent(job, now());
    if (skipRepeated(job, checked)) return;
    const judgment = await withModel(job, queued => analyze(job, checked, queued));
    if (!judgment) return;
    const {result, before, hold} = judgment;
    const {decision, outdated, latest} = await reviewBeforeSubmit(job, result, before);
    checkRound(job);
    job.evidence = latest.baseline;
    if (outdated) {
      job.lastReadings = null;
      job.message = '分析期间本场消耗或归因付费已更新，本轮未提交，下轮将按新数据重新判断。';
      remember(job, 'skipped', job.message);
      return;
    }
    checkReferences(job, latest.view);
    job.learning?.ticket.checkComparison();
    const restricted = job.learning?.restrictGrowth;
    const notice = expertNotice(job.learning);
    const event = decisionEvent(grant, latest, hold ? null : decision);
    if (!decision || hold) {
      record(job, event, 'hold', null);
      if (job.learning) {
        job.learning.event = event;
        job.learning.index = null;
        const reason = job.learning.reference || job.learning.expert ? '已向初判提供匿名风险提示，本轮维持当前投放。' : '独立判断维持当前投放。';
        remember(job, 'hold', notice ? notice + '维持当前投放。' :
          hold ? '历史辅助复核后维持当前投放。' : reason);
      } else finishExpertCall(job, 'hold');
      job.message = '本轮维持当前投放。' + notice;
      job.lastReadings = restricted ? null : before.readings;
      acceptedDecision(job, 'hold');
      return;
    }
    await submit(job, event, decision, before, latest);
  }

  function submissionReview(job, before, latest, decision) {
    const {grant, lease, nextAt} = job;
    const {offset, target} = decision;
    const owner = job.parent ?? job;
    const deadlineAt = Math.min(nextAt, owner.readyUntil, owner.decisionStatus.deadlineAt);
    const action = adjustmentLimit(grant.targets[offset]) ? 'adjust' : target.enabled ? 'enable' : 'pause';
    const result = {text: JSON.stringify({action, index: offset + 1})};
    const proof = job.decisionRequired && decisionEvidence(before.baseline.context, before.baseline.rows[offset].growth,
      target, lease.leaseId, deadlineAt);
    let previous = latest;
    let checks = 0;
    function verify(state, at) {
      owner.roundSignal?.throwIfAborted();
      const prior = previous;
      previous = null;
      if (!prior || checks >= 2 || !job.awaitingReceipt || job.evidence !== prior.baseline || job.lease !== lease ||
          sessions.get(sessionKey(owner.grant)) !== owner || target.roomId !== lease.roomId ||
          target.accountId !== lease.accountId || job.nextAt !== nextAt || owner.nextAt !== nextAt) {
        throw new ManagedError(409, '本次操作与原托管授权不一致，请重新核实。');
      }
      ensureCurrent(job, at);
      if (at >= deadlineAt) throw new ManagedError(409, '分析已超过本轮有效期，请重新确认托管。');
      if (job.parent) assertRoomCurrent(state, owner.grant, owner.identity, at, owner.evidence);
      const current = inspectManaged(state, grant, at, prior.baseline);
      checkExpert(job, state);
      compareRound(prior, current);
      compareDecision(before, current, grant, decision);
      compareDecision(prior, current, grant, decision);
      if (!isDeepStrictEqual(managedDecision(result, grant, before, current), decision)) {
        throw new ManagedError(409, '本场已不满足原授权的调控条件，请重新核实。');
      }
      previous = current;
      job.evidence = current.baseline;
      checks++;
      return proof || undefined;
    }
    return {verify, deadlineAt, complete: () => checks === 2 && previous !== null};
  }

  async function submit(job, event, decision, before, latest) {
    const {grant, controller: {signal}} = job;
    const {offset, target} = decision;
    const {projectId} = before.baseline.rows[offset];
    const review = submissionReview(job, before, latest, decision);
    const adjustment = {adjust: '调幅', budget: '预算调整', bid: '出价调整'}[event.action];
    job.message = '正在核实本次' + (adjustment ?? '启停操作') + '。';
    record(job, event, 'decided', null);
    if (job.learning) {
      job.learning.requestId = requestNumber();
      remember(job, 'decided', '本轮判断已通过核验，等待调控回执。');
    }
    let requestId = null;
    let receipt, notSubmitted = false;
    try {
      checkRound(job);
      job.actions++;
      job.awaitingReceipt = true;
      receipt = await perform({...target}, signal, job.lease.leaseId, review.verify, job.learning?.requestId, review.deadlineAt);
      ensureCurrent(job, now());
      requestId = receiptNumber(receipt, target, projectId, job);
      if (requestId && receipt.notSubmitted === true && receipt.sentAt === null && ['failed', 'cancelled'].includes(receipt.state)) {
        throw Object.assign(new ManagedError(409, '本次操作已核实未发送。'), {notSubmitted: true});
      }
      if (requestId === null || receipt.state !== 'verified' || !review.complete()) {
        throw new ManagedError(409, '本次操作未取得一致的核实回执，已停止托管。');
      }
      job.receipts.add(requestId);
    } catch (error) {
      if (error instanceof ReportHold) {
        notSubmitted = true;
        if (job.awaitingReceipt) job.actions--;
        remember(job, 'skipped', error.message);
        throw error;
      }
      if (error?.notSubmitted === true) {
        if (job.learningStrategy) job.learningStrategy.state = 'skipped';
        notSubmitted = true;
        job.awaitingReceipt = false;
        job.actions--;
        const reason = receipt?.message?.endsWith(controlCapacityMessage) ? controlCapacityMessage :
          error.status === 422 ? managedLimitMessage(error.message)
          : '调控预备或提交前核验未通过，本次未提交。';
        remember(job, 'skipped', reason, receipt);
        throw new ManagedError(error.status, reason);
      }
      if (job.learningStrategy) job.learningStrategy.state = 'failed';
      if (!job.awaitingReceipt || requestId && ['failed', 'cancelled', 'expired', 'unchanged'].includes(receipt.state)) {
        remember(job, 'failed', '本次调控未执行或未生效。', receipt);
      } else remember(job, 'unconfirmed', '本次调控结果待按原请求核实。', requestId ? receipt : null);
      record(job, event, 'unconfirmed', requestId);
      const issue = failure(error, '调控结果待核实，已停止托管。');
      throw new ManagedError(issue.status, issue.message + '请先按原请求复核调控回执。');
    } finally {
      job.awaitingReceipt = false;
      if (!notSubmitted) lastAction.set(grant.accountId, Math.max(job.at, now()));
    }
    if (job.learningStrategy) job.learningStrategy.state = 'verified';
    remember(job, 'verified', '已独立回读并核实调控目标值。', receipt);
    record(job, event, receipt.attribution === 'official' ? 'verified' : 'unconfirmed', requestId);
    ensureCurrent(job, now());
    acceptedDecision(job.parent ?? job, 'verified');
    job.nextAt = job.at + intervalMs;
    if (adjustment) {
      const result = event.action === 'adjust' ? '目标增幅和计算出价' : adjustment;
      finish(job, 'stopped', '已核实授权的' + result + '，本次托管已结束。');
      return;
    }
    const {rows} = job.evidence;
    rows[offset].enabled = target.enabled;
    if (target.edition === 'standard') {
      rows.forEach((row, index) => {
        if (row.projectId === projectId && grant.targets[index].edition === 'task') row.parentEnabled = target.enabled;
      });
    }
    if (job.actions >= grant.maxActions) {
      finish(job, 'stopped', '操作已核实，已达到本场授权次数上限。');
      return;
    }
    job.message = target.enabled ? '已核实对象开启。' : '已核实对象暂停。';
  }

  function release(job) {
    job.work = null;
    unreserve(job);
  }

  function pauseData(job, hold) {
    if (job.state !== 'running') return;
    job.dataHold = {reason: hold.reason, since: job.dataHold?.since ?? hold.since, detectedAt: now()};
    if (job.approval) resolveApproval(job, false);
    if (job.learningStrategy && ['approved', 'pending'].includes(job.learningStrategy.state)) job.learningStrategy.state = 'expired';
    job.roomSummary = null;
    job.roomWait = null;
    job.lastReadings = null;
    job.queueUntil = Infinity;
    job.modelUntil = Infinity;
    const status = job.decisionStatus;
    delete status.observedAt;
    delete status.observationUntil;
    status.deadlineAt = (status.resumedAt ?? status.lastDecisionAt ?? status.startedAt) + decisionGapMs;
    job.decisionStatus.phase = 'waiting';
    job.message = dataHoldText(job.dataHold);
    job.nextAt = job.renewAt;
    job.roundController?.abort(new DataHold(hold));
  }

  function pauseReport(job, hold) {
    const prior = job.reportHold;
    const basis = job.evidence?.basis;
    if (basis && (hold.since <= basis.through || hold.previousFen < basis.spendFen) ||
        prior && (hold.since !== prior.since || hold.observedAt >= prior.observedAt && hold.previousFen < prior.previousFen ||
          hold.observedAt === prior.observedAt && !isDeepStrictEqual(hold, prior))) {
      finish(job, 'error', '累计消耗回退的基准或等待期限不一致，已停止托管。');
      return;
    }
    if (job.approval) resolveApproval(job, false);
    if (!prior || hold.observedAt >= prior.observedAt) job.reportHold = {...hold};
    if (job.learningStrategy && ['approved', 'pending'].includes(job.learningStrategy.state)) job.learningStrategy.state = 'expired';
    job.roomSummary = null;
    job.lastReadings = null;
    job.queueUntil = Infinity;
    job.modelUntil = Infinity;
    job.decisionStatus.phase = 'waiting';
    job.message = reportHoldText(job.reportHold);
    job.nextAt = Math.min(job.reportHold.until, now() + 5_000);
    job.roundController?.abort(new ReportHold(job.reportHold));
  }

  function verifyRecovery(room, {observedAt, previousFen}) {
    if (room.observedAt <= observedAt || room.orderAnalysis.spendFen < previousFen) {
      throw new ManagedError(409, '累计消耗回退后未取得一致的新读数，已停止托管。');
    }
  }

  async function recheckReport(job) {
    const {signal} = job.controller;
    let view = await readState('summary', signal, undefined, 'desktop');
    if (!view.demo && view.health.directoryReady && !view.controlAccountIds.length) {
      view = await readState(job.grant.accountIds[0], signal, undefined, 'desktop');
    }
    signal.throwIfAborted();
    ensureCurrent(job, now());
    const room = managedRoom(view, job.grant, job.identity, job.at);
    verifyRecovery(room, job.reportHold);
    job.renewAt = job.at;
  }

  function launch(job, initial) {
    const previousReview = job.holdReview;
    if (job.grant.accountIds && !job.reportHold) {
      job.roundController = new AbortController();
      job.roundSignal = AbortSignal.any([job.controller.signal, job.roundController.signal]);
    }
    const work = job.reportHold ? recheckReport(job) : round(job, initial);
    job.work = work.catch(error => {
      if (error instanceof DataHold && job.state === 'running' && !job.awaitingReceipt) {
        pauseData(job, error.hold);
        remember(job, 'skipped', job.message);
        return;
      }
      if (error instanceof ReportHold && job.state === 'running') {
        pauseReport(job, error.hold);
        remember(job, 'skipped', job.message);
        return;
      }
      if (error instanceof ExpiredEvidence && job.state === 'running' && !job.awaitingReceipt) {
        if (job.learningStrategy) job.learningStrategy.state = 'expired';
        job.lastReadings = null;
        job.decisionStatus.phase = 'waiting';
        job.nextAt = Math.max(job.nextAt, (job.lastAnalysisAt ?? job.at) + intervalMs);
        job.message = error.message;
        remember(job, 'skipped', job.message);
        return;
      }
      if (job.learningStrategy && ['approved', 'pending'].includes(job.learningStrategy.state)) job.learningStrategy.state = 'failed';
      if (error instanceof InvalidRoomReply && !job.controller.signal.aborted) job.modelFault = true;
      if (!job.modelFault) job.expertCall?.block();
      remember(job, 'failed', job.modelFault ? '模型分析或判断未通过核验。' : '本轮分析已中止或提交前核验未通过。');
      finish(job, 'error', failure(error, '本场分析或数据核实失败，已停止托管。').message);
    }).finally(() => {
      job.roundController = null;
      job.roundSignal = null;
      if (job.dataHold && job.state === 'running') pauseData(job, job.dataHold);
      if (job.reportHold && job.state === 'running') {
        job.nextAt = Math.min(job.reportHold.until, now() + 5_000);
        job.lastReadings = null;
      }
      if (previousReview && previousReview === job.holdReview) previousReview.interrupted = true;
      release(job);
    });
  }

  function tick() {
    for (const job of sessions.values()) {
      if (job.state !== 'running') continue;
      checkTime(job, now());
      if (job.state !== 'running' || !job.admitted || renew(job)) continue;
      if (!job.work && !job.dataHold && job.at >= job.nextAt) launch(job, null);
    }
  }

  const timer = setInterval(tick, 500);
  timer.unref();

  async function start(grant, caller) {
    const key = sessionKey(grant);
    const previous = sessions.get(key);
    if (previous?.releasing) {
      const stops = previous.stops;
      await previous.releasing;
      if (closing || lifetime.aborted || stops !== previous.stops) throw new ManagedError(409, '本次托管申请已停止。');
    }
    caller.throwIfAborted();
    const at = now();
    const prior = lastAction.get(grant.accountId);
    if (prior !== undefined && at - prior < intervalMs) throw new ManagedError(409, '同一广告户两次操作须至少间隔 120 秒。');
    const job = reserve(grant, at);
    retired.delete(grant.roomId);
    const signal = AbortSignal.any([job.controller.signal, caller]);
    sessions.set(key, job);
    if (Number.isFinite(job.expiresAt)) {
      job.expiry = setTimeout(() => finish(job, 'stopped', '本场托管授权已到期。'), job.expiresAt - at);
      job.expiry.unref();
    }
    job.work = grant.accountIds ? startRoom(job, signal) : inspectForClaim(job, signal).then(async initial => {
      signal.throwIfAborted();
      ensureCurrent(job, now());
      await requestLease(job, 'claimManaged', signal);
      const confirmed = await inspect(job, signal, initial.baseline);
      compareRound(initial, confirmed);
      if (initial.claimSample) claimSample(confirmed.view, grant, job.at, initial.claimSample, false);
      return confirmed;
    });
    try {
      const initial = await job.work;
      signal.throwIfAborted();
      ensureCurrent(job, now());
      job.admitted = true;
      job.decisionStatus = {startedAt: job.at, lastDecisionAt: null, lastDecision: null,
        deadlineAt: job.at + decisionGapMs, phase: 'checking'};
      job.identity = roomIdentity(initial.room);
      job.visibleRoom = sessionRoom(initial.room);
      launch(job, initial);
    } catch (error) {
      const problem = job.state === 'running' ? failure(error, '核实本场托管授权失败。') : new ManagedError(409, job.message);
      await finish(job, 'error', problem.message);
      release(job);
      if (sessions.get(key) === job) sessions.delete(key);
      throw problem;
    }
  }

  function status(internal) {
    const rows = [];
    for (const job of sessions.values()) {
      if (job.hidden || !internal && job.masked) continue;
      if (job.state === 'running') checkTime(job, now());
      if (job.reportHold && job.state === 'running') {
        rows.push({...statusOf(job), reportHold: {...job.reportHold}, message: reportHoldText(job.reportHold)});
        continue;
      }
      if (job.admitted) rows.push(statusOf(job));
    }
    return {ok: true, sessions: rows};
  }

  function roomSelection(roomId, accountId) {
    const job = sessions.get(sessionKey({roomId, accountId}));
    return job?.admitted && job.grant.roomId === roomId ? structuredClone(job.visibleRoom) : null;
  }

  function restrictSessions(scope) {
    for (const [key, job] of sessions) {
      if (!job.admitted || job.hidden) continue;
      const {roomId} = job.grant;
      const room = scope?.visible.get(roomId);
      const ids = scopeIds(job.grant);
      const sameRoom = !!room && isDeepStrictEqual(job.visibleRoom, sessionRoom(room));
      job.masked = !sameRoom || ids.some(id => !scope.managed.has(id) || !room.accountIds.includes(id));
      if (!job.masked) continue;
      if (scope && ids.every(id => (scope.authorized ?? scope.managed).has(id)) && (!room || sameRoom)) continue;
      job.hidden = true;
      const pending = !!job.awaitingReceipt;
      const releasing = finish(job, 'error', '本场在播状态、关联广告户或控制权限已变化，已停止托管。');
      Promise.allSettled([job.work, job.renewal, releasing]).then(() => {
        if (sessions.get(key) !== job) return;
        sessions.delete(key);
        if (retired.size >= 256) retired.delete(retired.keys().next().value);
        retired.set(roomId, {runId: job.runId, accountId: job.grant.accountId, pending});
      });
    }
  }

  function stoppedRun(roomId, runId) {
    const job = sessions.get('room/' + roomId);
    if (job) return job.runId === runId && job.state !== 'running' && {pending: !!(job.stopPending || job.awaitingReceipt)};
    const stopped = retired.get(roomId);
    return stopped?.runId === runId && {pending: stopped.pending};
  }

  function visibleSessions(scope, stopped) {
    restrictSessions(scope);
    const result = status();
    if (!stopped) return result;
    const row = result.sessions.find(item => item.accountId === stopped.accountId && item.roomId === stopped.roomId);
    if (!row || row.state === 'running') return result;
    const job = sessions.get(stopped.accountId);
    const lease = releasePending(stopped.roomId) ? '中心租约释放待核实。' :
      job.leaseUntil <= now() ? '中心租约已失效。' : '中心租约已释放。';
    const pending = job.stopPending || job.awaitingReceipt;
    row.message = '本机托管已停止。' + lease + (pending ? '已提交的请求请按原请求号复核。' : '停止时未发现正在等待回执的托管请求。');
    return result;
  }

  function activeRoomBasis(job, state, room) {
    const at = now();
    if (job.grant.accountIds && room?.reportRegressed === true) {
      const hold = reportHold(state, room, job.identity, at);
      if (hold && !isDeepStrictEqual(room.accountIds.toSorted(), job.grant.accountIds.toSorted())) return false;
      if (!hold) {
        finish(job, 'error', job.reportHold && at >= job.reportHold.until ? reportHoldText(job.reportHold, true) :
          '本场报表读数回退或核验失败，已停止托管。');
        return false;
      }
      pauseReport(job, hold);
      return true;
    }
    if (adManagementBasis(state, room, at)) {
      if (invalidManagedDetail(state, room)) return false;
      if (job.reportHold && room.observedAt > job.reportHold.observedAt) job.renewAt = at;
      return job.identity === roomIdentity(room);
    }
    if (!job.autonomous || job.awaitingReceipt || !room || !state?.rooms?.includes(room)) return false;
    try {
      assertRoomCurrent(state, job.grant, job.identity, at, job.evidence);
    } catch (error) {
      return error instanceof ExpiredEvidence;
    }
    return false;
  }

  function activeRooms(scope) {
    if (scope) {
      if (scope.managed) restrictSessions(scope);
      for (const job of sessions.values()) {
        if (job.state !== 'running' || !job.admitted) continue;
        if (job.masked && scopeIds(job.grant).some(id => !scope.managed?.has(id))) continue;
        const room = scope.visible.get(job.grant.roomId);
        if (room && scope.state && scopeIds(job.grant).every(id => scope.controls.has(id))) {
          const hold = roomDataHold(scope.state, room, job, now());
          if (hold) {
            pauseData(job, hold);
            continue;
          }
        }
        if (scopeIds(job.grant).some(id => !scope.controls.has(id)) || !activeRoomBasis(job, scope.state, room)) {
          finish(job, 'error', '本场在播状态、关联广告户或控制权限已变化，已停止托管。');
        }
      }
    }
    return status(!scope).sessions.filter(row => row.state === 'running');
  }

  function releasePending(roomId) {
    const at = now();
    for (const [id, until] of unconfirmed) if (at >= until) unconfirmed.delete(id);
    if (unconfirmed.has(roomId)) return true;
    for (const job of sessions.values()) {
      if (job.grant.roomId === roomId && job.releasing) return true;
    }
    return false;
  }

  async function stopRoom(roomId) {
    const jobs = [...sessions.values()].filter(job => job.grant.roomId === roomId);
    const pending = jobs.some(job => job.awaitingReceipt) || retired.get(roomId)?.pending === true;
    await Promise.allSettled(jobs.flatMap(job => {
      job.stopPending ||= !!job.awaitingReceipt;
      job.stops++;
      return [finish(job, 'stopped', '已停止后续托管操作。'), job.work, job.renewal];
    }));
    if (jobs.some(job => job.state === 'running') || releasePending(roomId)) {
      throw new ManagedError(409, '本机已停止后续托管，中心尚未确认释放本场授权，请稍后核实原请求。');
    }
    return {pending};
  }

  async function dispatch(body, signal) {
    if (closing || lifetime.aborted) throw new ManagedError(503, '本机托管服务已关闭。');
    signal.throwIfAborted();
    const input = managedRequest(body);
    if (input.targets?.some(entry => increases(entry, entry.enable))) {
      input.targets = input.targets.filter(entry => entry.pause).map(entry => ({...entry, enable: false}));
      if (!input.targets.length) throw new ManagedError(409, '单户托管仅支持暂停或下调，请先核实整场放量授权与额度。');
    }
    if (input.action === 'start') await start(input, signal);
    if (input.action === 'approve') approve(input);
    if (input.action === 'stop') {
      const job = sessions.get(input.accountId);
      if (!job && retired.get(input.roomId)?.accountId === input.accountId) return status();
      if (job?.grant.roomId !== input.roomId) throw new ManagedError(404, '本机没有该直播场次和广告户的托管记录。');
      job.stopPending ||= !!job.awaitingReceipt;
      job.stops++;
      await finish(job, 'stopped', '已停止后续托管操作。');
    }
    return status();
  }

  function close() {
    if (closing) return closing;
    clearInterval(timer);
    lifetime.removeEventListener('abort', close);
    const jobs = [...sessions.values()];
    closing = Promise.resolve().then(() => Promise.allSettled(jobs.flatMap(job => [job.work, job.renewal, job.releasing]))).then(() => {
      sessions.clear();
      retired.clear();
      unconfirmed.clear();
      if (--managers === 0) lastAction.clear();
    });
    for (const job of jobs) finish(job, 'stopped', '本机托管服务已关闭。');
    return closing;
  }

  if (lifetime.aborted) close();
  else lifetime.addEventListener('abort', close, {once: true});
  function hasSessions() {
    for (const job of sessions.values()) if (job.admitted && !job.hidden) return true;
    return false;
  }

  return {dispatch, activeRooms, roomSelection, restrictSessions, visibleSessions, hasSessions, stoppedRun, releasePending, stopRoom, close};
}
