import {isDeepStrictEqual} from 'node:util';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {clientError} from './client-analysis.mjs';
import {linkedAccount} from './client-analysis-detail.mjs';
import {adLearningBasis, learningAnalysis, sameAdReading} from './ad-learning.mjs';
import {validOrderView} from './client-order.mjs';
import {livePauses} from './learning-operator-windows.mjs';
import {amountAction, validChange, validGoal} from './learning-policy.mjs';
import {goalSnapshot} from './learning-target.mjs';
import {windowExclusion} from './learning-target-window.mjs';
import {handle, isAccountId, isAccountList, isFingerprint} from './client-validation.mjs';

const minute = 60_000;
const dayMs = 1_440 * minute;
const archiveDays = 30;
const horizon = 10 * minute;
const tolerance = 2 * minute;
const maturityDelay = 15 * minute;
const count = value => Number.isSafeInteger(value) && value >= 0;
const time = (value, at) => count(value) && value > 0 && value <= at;
const fresh = (value, at) => time(value, at) && at - value < 5 * minute;
const sameIds = (left, right) => isAccountList(left) && isAccountList(right)
  && isDeepStrictEqual([...left].sort(), [...right].sort());
const sameAnchor = (a, b) => a.awemeId === b.awemeId && (!a.anchorId || !b.anchorId || a.anchorId === b.anchorId);
const sameRoom = (a, b) => sameAnchor(a, b) && a.startedAt === b.startedAt && sameIds(a.accountIds, b.accountIds);
const label = room => room.publicLabel !== undefined ? room.publicLabel : room.anchorName ?? null;
const active = room => ['LIVING', 'PAUSE', 'END'].includes(room?.status);

export function archiveSnapshot(archive, directory, at) {
  const {day, asOf, truncated, rows} = archive;
  const start = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(day) ? beijingMidnight(day) : NaN;
  if (archive.company !== undefined && archive.company !== 'orgalpha' || !fresh(asOf, at) || !Number.isSafeInteger(start) || day !== beijingDay(start) ||
      day < beijingDay(at - (archiveDays - 1) * dayMs) || day > beijingDay(asOf) ||
      typeof truncated !== 'boolean' || archive.ok === false || archive.complete === false || archive.partial || archive.incomplete ||
      !Array.isArray(rows) || rows.length > 512) return null;
  const present = new Set(), selected = [], excluded = [];
  for (const room of rows) {
    if (!directory.permits(room) || present.has(room.roomId) ||
        room.status !== undefined && room.status !== 'END' || !time(room.endedAt, asOf) ||
        room.endedAt <= room.startedAt || beijingDay(room.endedAt) !== day ||
        !time(room.observedAt, asOf) || room.observedAt < room.endedAt || !validOrderView(room, asOf, true)) return null;
    present.add(room.roomId);
    if (room.orderAnalysis.source !== 'ad' || room.orderAnalysis.scope !== 'room') {
      excluded.push(room);
      continue;
    }
    if (!adLearningBasis(room, asOf, true)) return null;
    selected.push(room);
  }
  const slot = String(Math.floor(start / dayMs) % archiveDays);
  return {day, asOf, present, selected, excluded, slot, complete: !truncated && day < beijingDay(asOf)};
}

export function replacesArchive(previous, room) {
  return previous?.status === 'END' && previous.endedAt === room.endedAt &&
    sameRoom(previous, room) && previous.observedAt <= room.observedAt;
}

export function coverageLost(previous, room, directory) {
  return previous?.status === 'LIVING' && active(room) && (room.company === undefined || room.company === 'orgalpha') &&
    time(room.observedAt, directory.asOf) && room.observedAt > previous.observedAt &&
    sameRoom(previous, room) && !directory.permits(room);
}

export function confirmsArchive(previous, room) {
  return replacesArchive(previous, room) && previous.complete && sameAdReading(previous.orderAnalysis, room.orderAnalysis);
}

export {validGoal};

export function learningDirectory(view, at) {
  const {health, asOf, accounts, rooms, controlAccountIds} = view;
  if (view.company !== 'orgalpha' || view.version !== '2.0' || !fresh(asOf, at) || health?.directoryReady !== true ||
      health.directoryAt !== undefined && (!fresh(health.directoryAt, at) || health.directoryAt > asOf) ||
      !Array.isArray(rooms) || !Array.isArray(accounts) || !isAccountList(accounts.map(row => row?.accountId)) ||
      !isAccountList(controlAccountIds) || controlAccountIds.some(id => !accounts.some(row => row.accountId === id))) throw clientError(409, '授权目录尚未就绪或已过期，请刷新后再查看知识库。');
  const byId = new Map(accounts.map(row => [row.accountId, row]));
  const controls = new Set(controlAccountIds);
  const live = new Map(), identities = new Map(), anchors = new Map();
  function unique(map, key, value) {
    map.set(key, map.has(key) && map.get(key) !== value ? null : value);
  }
  for (const room of rooms) {
    if (!isAccountId(room?.roomId)) continue;
    unique(live, room.roomId, room);
    if (!active(room) || !handle(room.awemeId) || !isAccountId(room.anchorId)) continue;
    unique(identities, room.awemeId, room.anchorId);
    unique(anchors, room.anchorId, room.awemeId);
  }
  function permits(item) {
    if (!item || item.learningKey != null && !isFingerprint(item.learningKey) ||
        item.anchorId != null && !isAccountId(item.anchorId) || !isAccountId(item.roomId) ||
        !time(item.startedAt, asOf) || !handle(item.awemeId) ||
        !isAccountList(item.accountIds) || !item.accountIds.length ||
        item.accountIds.some(id => !linkedAccount(byId.get(id), item.awemeId)) ||
        item.company !== undefined && item.company !== 'orgalpha') return false;
    if (identities.get(item.awemeId) === null || item.anchorId && (
      identities.has(item.awemeId) && identities.get(item.awemeId) !== item.anchorId ||
      anchors.has(item.anchorId) && anchors.get(item.anchorId) !== item.awemeId)) return false;
    if (!live.has(item.roomId)) return true;
    const current = live.get(item.roomId);
    return !!current && isAccountId(current.anchorId) && active(current) && sameRoom(item, current) &&
      !!paired(current) && (!item.learningKey || item.learningKey === current.learningKey) &&
      (item.sourceMetric !== 'ad' || sameAdReading(item.orderAnalysis, current.orderAnalysis));
  }
  function paired(room) {
    if (health.ordersEnabled !== false || health.collectorError || room.observedAt > asOf ||
        rooms.some(other => other !== room && other?.roomId !== room.roomId && active(other) &&
          (other.awemeId === room.awemeId || other.anchorId === room.anchorId) &&
          (other.endedAt ?? Infinity) > room.startedAt && other.startedAt < (room.endedAt ?? Infinity))) return null;
    return adLearningBasis(room, at);
  }
  const logAdmin = health.knowledge?.admin === true && health.knowledge.local === true && !health.collectorError;
  return {asOf, controls, live, permits, paired, logAdmin, revision: health.knowledge?.revision,
    orders: health.ordersEnabled === false && !health.collectorError};
}

function correction(previous, current) {
  if (!previous) return false;
  const before = previous.paired, after = current.paired;
  if (before && after && (after.through === before.through &&
      (before.spendFen !== after.spendFen || before.orderCount !== after.orderCount) ||
      after.spendFen < before.spendFen || after.orderCount < before.orderCount)) return true;
  if (previous.status === 'END' && previous.endedAt !== current.endedAt) return true;
  return ['sessionSpendFen', 'orderCount'].some(key => count(previous[key]) && count(current[key]) &&
    (previous[key] > current[key] || previous.status === 'END' && previous[key] !== current[key]));
}

export function learningFact({room, previous, directory, digest, at, archive = false}) {
  if (!directory.orders || !directory.permits(room) || !active(room) || room.observedAt > directory.asOf) return null;
  const paired = archive ? adLearningBasis(room, directory.asOf, true) : directory.paired(room);
  if (!paired) return null;
  const {roomId, awemeId, startedAt, endedAt, observedAt, status} = room;
  const live = directory.live.get(roomId);
  if (archive && live && (live.status !== 'END' || !sameAdReading(live.orderAnalysis, room.orderAnalysis))) return null;
  const {orderCount, spendFen: sessionSpendFen} = paired;
  const accountIds = [...room.accountIds].sort();
  const anchorId = room.anchorId ?? previous?.anchorId ?? live?.anchorId ?? null;
  if (previous && (previous.evidenceAt > at || previous.observedAt > observedAt ||
      previous.status === 'END' && status !== 'END' || previous.paired.through > paired.through ||
      previous.observedAt === observedAt && !sameAdReading(previous.orderAnalysis, room.orderAnalysis))) return null;
  if (previous && !sameRoom(previous, room)) {
    if (!archive || archive.truncated !== false || observedAt <= previous.observedAt ||
        !sameAnchor(previous, room) || previous.startedAt !== startedAt || previous.endedAt !== endedAt ||
        previous.accountIds.length >= accountIds.length || previous.accountIds.some(id => !accountIds.includes(id))) return null;
    previous = null;
  }
  const orderAnalysis = learningAnalysis(room.orderAnalysis);
  const {targetCostFen, targetCount} = orderAnalysis;
  const sameGoal = previous?.orderAnalysis.targetCostFen === targetCostFen && previous?.orderAnalysis.targetCount === targetCount;
  const learningKey = archive && room.learningKey === undefined ?
    live?.learningKey ?? (sameGoal ? previous.learningKey : null) : room.learningKey ?? null;
  const identified = isAccountId(anchorId) || isFingerprint(learningKey);
  const binding = digest('ad-room', learningKey ?? anchorId, awemeId, accountIds, targetCostFen, targetCount, identified ? null : roomId);
  const mature = status === 'END' && observedAt >= endedAt + maturityDelay;
  const fact = {company: 'orgalpha', sourceMetric: 'ad', scope: 'room', orderAnalysis, roomId, binding, anchorId, awemeId,
    accountIds, learningKey, startedAt, endedAt, status, observedAt, ordersAt: observedAt, identified, publicLabel: label(room),
    anchorName: String(room.anchorName ?? room.name ?? previous?.anchorName ?? awemeId).slice(0, 120),
    evidenceAt: at, firstSeenAt: previous?.binding === binding ? previous.firstSeenAt : at, orderCount, sessionSpendFen, paired, complete: true, mature,
    source: archive ? 'archive' : 'state'};
  const previousGoalVersion = previous?.goalAtObservation?.goalVersion ?? previous?.previousGoalVersion;
  if (previousGoalVersion && previous.startedAt === startedAt) fact.previousGoalVersion = previousGoalVersion;
  const revised = correction(previous, fact) || !previous?.corrected &&
    (room.corrected === true || !!archive && room.orderAnalysis.reason.startsWith('下播后订正'));
  fact.revision = (previous?.revision ?? 0) + Number(revised);
  fact.corrected = fact.revision > 0;
  fact.revisedAt = revised ? at : previous?.revisedAt ?? null;
  if (previous && !revised && previous.binding === binding && previous.status === status && previous.endedAt === endedAt &&
      sameAdReading(previous.orderAnalysis, orderAnalysis) && previous.mature === mature && previous.anchorName === fact.anchorName &&
      (status === 'END' && mature || previous.observedAt === observedAt || at - previous.evidenceAt < minute)) return null;
  return fact;
}

function adjustment({previous, next}) {
  if (![previous, next].every(value => Number.isSafeInteger(value) && value >= 5 && value <= 50)) return null;
  return next - previous;
}

export function pointContext(session, operation, at) {
  const {action, accountId, edition} = operation;
  const {binding, roomId, startedAt, product, promotion, targetCostFen, targetOrders, paired} = session;
  if (!paired || !validGoal(session)) return null;
  const {through, spendFen, orderCount: orders} = paired;
  const goal = goalSnapshot(session, at ?? operation.at ?? through);
  if (session.goalVersion !== undefined && !goal.goalVersion) return null;
  const elapsed = through - startedAt;
  const stage = elapsed < 30 * minute ? 'opening' : elapsed < 120 * minute ? 'steady' : 'late';
  const band = !spendFen ? 'unknown' : !orders ? 'zero' :
    BigInt(spendFen) <= BigInt(targetCostFen) * BigInt(orders) ? 'within' : 'over';
  const point = {binding, roomId, startedAt, accountId, edition, action, stage, band, product, promotion,
    targetCostFen, targetOrders, ...goal, through, spendFen, orders};
  if (action === 'adjust') point.rateDelta = adjustment(operation);
  if (amountAction(action)) Object.assign(point, {previousFen: operation.previous, nextFen: operation.next});
  return validChange(point) ? point : null;
}

export function canForecast(session, at) {
  const basis = session.paired;
  return session.status === 'LIVING' && !session.corrected && session.complete && validGoal(session) && session.identified && session.anchorId !== null &&
    basis?.through > session.startedAt && at >= basis.through && at - basis.through <= tolerance &&
    basis.unmatchedSpendFen === 0 && basis.orderCount === session.orderCount;
}

function changedDecision(item) {
  return !['hold', 'observe'].includes(item.action) && ['decided', 'unconfirmed', 'verified'].includes(item.phase);
}

function intersects(item, start, end) {
  const earliest = item.sentAt ?? item.decidedAt ?? item.at;
  const latest = item.receivedAt ?? (item.phase === 'verified' ? item.recordedAt ?? earliest : Infinity);
  return earliest < end && latest >= start;
}

function confirmedAdjustment(point, decisions) {
  if (!validChange(point)) return false;
  if (point.action !== 'adjust' && !amountAction(point.action)) return true;
  const [decision] = decisions;
  if (decisions.length !== 1 || decision.phase !== 'verified' || decision.action !== point.action ||
      decision.edition !== point.edition || decision.accountId !== point.accountId) return false;
  return point.action === 'adjust' ? adjustment(decision) === point.rateDelta :
    decision.previous === point.previousFen && decision.next === point.nextFen;
}

export function sameLearningContext(tag, context) {
  return !!tag && tag.binding === context.binding && !tag.manual && validGoal(tag) &&
    ['targetCostFen', 'targetOrders', 'product', 'promotion'].every(key => tag[key] === context[key]);
}

export function windowEvidence(session, facts, at) {
  const selected = facts.filter(row => row.binding === session.binding && row.evidenceAt <= at &&
    (row.roomId === undefined || row.roomId === session.roomId) &&
    (row.startedAt === undefined || row.startedAt === session.startedAt)).sort((a, b) => a.evidenceAt - b.evidenceAt);
  const pauses = livePauses(selected, session.endedAt ?? at + 1);
  const readings = new Map();
  for (const row of selected) {
    if (!row.paired) continue;
    const prior = readings.get(row.paired.through);
    if (!prior || prior.evidenceAt < row.evidenceAt) readings.set(row.paired.through, row);
  }
  const interrupted = (through, to) => {
    const start = readings.get(through)?.paired.firstAt ?? through;
    return pauses.some(row => row.at < to && row.until > start);
  };
  return {selected, readings, interrupted};
}

export function windowSamples({session, facts, points, decisions, at, annotations = []}) {
  const {selected, readings, interrupted} = windowEvidence(session, facts, at);
  const times = [...readings.keys()].sort((a, b) => a - b);
  const actions = decisions.filter(changedDecision);
  const result = [];
  for (const {prediction, ...point} of points) {
    const {id, through, binding} = point;
    const from = readings.get(through);
    const to = times.find(time => time >= through + horizon && time <= through + horizon + tolerance);
    if (!to || session.endedAt && to > session.endedAt || binding !== session.binding) continue;
    const end = readings.get(to);
    const spendFen = end.paired.spendFen - point.spendFen, orders = end.paired.orderCount - point.orders;
    const own = decisions.filter(item => item.pointId === id && item.kind !== 'analysis');
    const valid = confirmedAdjustment(point, own) && own.every(item => item.phase === 'hold' || item.phase === 'verified' &&
      intersects(item, through, to) && (item.sentAt ?? item.decidedAt ?? item.at) <= through + tolerance);
    const affected = actions.some(item => item.pointId !== id && intersects(item, through, to));
    const paused = interrupted(through, to);
    const correctionUnknown = selected.some(row => row.revisedAt > point.at && row.revisedAt <= at &&
      row.revisedAt === row.evidenceAt && (!row.paired || row.paired.through !== to && row.paired.through >= through));
    const changedContext = point.product !== (session.product ?? '') || point.promotion !== (session.promotion ?? false) ||
      point.targetCostFen !== session.targetCostFen || point.targetOrders !== session.targetOrders ||
      annotations.some(tag => tag.binding === binding && tag.updatedAt > point.at && tag.updatedAt <= to &&
        !sameLearningContext(tag, point));
    const reason = windowExclusion({session, point, from, end, valid, affected, paused, corrected: session.corrected || correctionUnknown,
      changedContext, coverageGap: false, spendFen, orders});
    result.push({...point, spendFen: count(spendFen) ? spendFen : null, orders: count(orders) ? orders : null,
      availableAt: at, endedAt: session.endedAt, mature: session.mature, durationMs: to - through,
      confounded: !!reason, ...(reason && {reason}), predictionVersion: prediction?.version ?? null});
  }
  return result;
}
