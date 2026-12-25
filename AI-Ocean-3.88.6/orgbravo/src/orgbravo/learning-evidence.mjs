import {isDeepStrictEqual} from 'node:util';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {clientError} from './client-analysis.mjs';
import {linkedAccount} from './client-analysis-detail.mjs';
import {costBand, validatedCostBasis} from './cost-basis.mjs';
import {livePauses} from './learning-operator-windows.mjs';
import {handle} from './ocean-data.mjs';
import {amountAction, comparableMeasurement, validChange, validGoal} from './learning-policy.mjs';
import {goalSnapshot} from './learning-target.mjs';
import {windowExclusion} from './learning-target-window.mjs';
import {isAccountId, isAccountList, isFingerprint} from './server-config.mjs';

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
const sameIdentity = (a, b) => a.learningKey === b.learningKey && (a.learningKey || label(a) === label(b));
const active = room => ['LIVING', 'PAUSE', 'END'].includes(room?.status);

function measurement({spendCoverage, orderScope, spendScope}) {
  if (spendCoverage === undefined && orderScope === undefined && spendScope === undefined) return {};
  if (!['confirmed', 'incomplete', 'unknown'].includes(spendCoverage) ||
      orderScope !== 'anchorRoom' || spendScope !== 'selectedAccounts') return null;
  return {spendCoverage, orderScope, spendScope};
}

export function archiveSnapshot(archive, directory, at) {
  const {day, asOf, truncated, rows} = archive;
  const start = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(day) ? beijingMidnight(day) : NaN;
  if (!fresh(asOf, at) || !Number.isSafeInteger(start) || day !== beijingDay(start) ||
      day < beijingDay(at - (archiveDays - 1) * dayMs) || day > beijingDay(asOf) ||
      typeof truncated !== 'boolean' || archive.ok === false || archive.complete === false || archive.partial || archive.incomplete ||
      !Array.isArray(rows) || rows.length > 512) return null;
  const present = new Set();
  for (const room of rows) {
    if (!directory.permits(room) || present.has(room.roomId) || room.partial || room.incomplete || !measurement(room) ||
        room.status !== undefined && room.status !== 'END' ||
        room.learningKey != null && !isFingerprint(room.learningKey) ||
        !time(room.endedAt, asOf) || room.endedAt <= room.startedAt || beijingDay(room.endedAt) !== day ||
        !time(room.observedAt, asOf) || room.observedAt < room.endedAt ||
        !time(room.ordersAt, asOf) || room.ordersAt < room.endedAt ||
        !count(room.orderCount) || !count(room.sessionSpendFen)) return null;
    present.add(room.roomId);
  }
  const slot = String(Math.floor(start / dayMs) % archiveDays);
  return {day, asOf, present, slot, complete: !truncated && day < beijingDay(asOf)};
}

function sameClosingSpend(previous, room) {
  return previous?.status === 'END' && previous.complete && previous.roomId === room.roomId &&
    previous.endedAt === room.endedAt && previous.paired?.through === room.endedAt &&
    previous.paired.spendFen === room.sessionSpendFen && previous.paired.unmatchedSpendFen === 0 &&
    sameRoom(previous, room) && sameIdentity(previous, room) && previous.observedAt <= room.observedAt &&
    previous.ordersAt <= room.ordersAt && previous.sessionSpendFen === room.sessionSpendFen;
}

export function confirmsArchive(previous, room) {
  return sameClosingSpend(previous, room) && previous.orderCount === room.orderCount &&
    (room.spendCoverage === undefined || previous.spendCoverage === room.spendCoverage);
}

export {validGoal};

export function learningDirectory(view, at) {
  const {health, asOf, accounts, rooms, controlAccountIds} = view;
  if (view.company !== 'orgbravo' || view.version !== '2.0' || !fresh(asOf, at) || health?.directoryReady !== true ||
      health.directoryAt !== undefined && (!fresh(health.directoryAt, at) || health.directoryAt > asOf) ||
      !Array.isArray(rooms) || !Array.isArray(accounts) || !isAccountList(accounts.map(row => row?.accountId)) ||
      !isAccountList(controlAccountIds)) throw clientError(409, '授权目录尚未就绪或已过期，请刷新后再查看知识库。');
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
    if (!item || !isAccountId(item.roomId) || !time(item.startedAt, asOf) || !handle(item.awemeId) ||
        !isAccountList(item.accountIds) || !item.accountIds.length ||
        item.accountIds.some(id => !linkedAccount(byId.get(id), item.awemeId)) ||
        item.company !== undefined && item.company !== 'orgbravo') return false;
    if (identities.get(item.awemeId) === null || item.anchorId && (
      identities.has(item.awemeId) && identities.get(item.awemeId) !== item.anchorId ||
      anchors.has(item.anchorId) && anchors.get(item.anchorId) !== item.awemeId)) return false;
    if (!live.has(item.roomId)) return true;
    const current = live.get(item.roomId);
    return !!current && isAccountId(current.anchorId) && active(current) && sameRoom(item, current) && sameIdentity(item, current);
  }
  function paired(room) {
    if (health.ordersEnabled !== true || health.collectorError || !measurement(room) || room.observedAt > asOf || room.ordersAt > asOf ||
        rooms.some(other => other !== room && active(other) && (other.awemeId === room.awemeId ||
          other.anchorId === room.anchorId) && (other.endedAt ?? Infinity) > room.startedAt &&
          other.startedAt < (room.endedAt ?? Infinity))) return null;
    return validatedCostBasis(room, at);
  }
  const logAdmin = health.knowledge?.admin === true && health.knowledge.local === true && !health.collectorError;
  return {asOf, controls, live, permits, paired, logAdmin, orders: health.ordersEnabled === true};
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

function canExpand(room, previous, archive, versions) {
  if (room.roomId !== previous.roomId || !sameAnchor(room, previous) || room.startedAt !== previous.startedAt ||
      previous.status === 'END' && room.endedAt !== previous.endedAt ||
      !isAccountList(previous.accountIds) || !previous.accountIds.length || previous.accountIds.length >= room.accountIds.length) return false;
  const ids = new Set(room.accountIds);
  if (!previous.accountIds.every(id => ids.has(id))) return false;
  if (archive) return archive.truncated === false && !!room.learningKey &&
    room.observedAt > previous.observedAt && room.ordersAt > previous.ordersAt;
  const pending = row => row.source === 'state' && !row.complete && row.ordersAt === null && row.orderCount === null &&
    row.anchorId === room.anchorId && (sameIdentity(row, room) ||
      !row.learningKey && room.learningKey && label(row) === label(room));
  return room.learningKey !== null && pending(previous) && versions?.().every(pending);
}

export function learningFact({room, previous, directory, digest, at, archive = false, versions}) {
  if (!directory.permits(room) || !active(room) || !archive && !isAccountId(room.anchorId) ||
      !time(room.observedAt, at) || room.observedAt < room.startedAt || room.observedAt > directory.asOf ||
      room.status === 'END' && (!time(room.endedAt, room.observedAt) || room.endedAt <= room.startedAt) ||
      room.status !== 'END' && room.endedAt !== null) return null;
  if (previous && (previous.evidenceAt > at ||
      previous.observedAt > room.observedAt || previous.status === 'END' && room.status !== 'END' ||
      count(room.ordersAt) && room.ordersAt < previous.ordersAt)) return null;
  const {roomId, awemeId, startedAt, endedAt, observedAt, status} = room;
  const scope = measurement(room);
  if (!scope) return null;
  const accountIds = [...room.accountIds].sort();
  const {learningKey} = room;
  if (learningKey != null && !isFingerprint(learningKey)) return null;
  const ordersAt = directory.orders && time(room.ordersAt, directory.asOf) && room.ordersAt >= startedAt ? room.ordersAt : null;
  const orderCount = ordersAt && count(room.orderCount) ? room.orderCount : null;
  const sessionSpendFen = count(room.sessionSpendFen) ? room.sessionSpendFen : null;
  const paired = archive && ordersAt >= endedAt && count(orderCount) && count(sessionSpendFen)
    ? {firstAt: endedAt, through: endedAt, spendFen: sessionSpendFen, orderCount, unmatchedSpendFen: 0}
    : directory.paired(room);
  if (previous && !sameRoom(room, previous)) {
    if (!paired || !canExpand(room, previous, archive, versions)) return null;
    if (!room.anchorId && previous.anchorId && !directory.permits({...room, learningKey, anchorId: previous.anchorId})) return null;
    previous = null;
  }
  const anchorId = room.anchorId ?? previous?.anchorId ?? directory.live.get(roomId)?.anchorId ?? null;
  const publicLabel = label(room);
  const identified = !!learningKey || learningKey === undefined && !!anchorId;
  const binding = learningKey ? digest('order', learningKey, awemeId, accountIds)
    : digest('anchor', anchorId, awemeId, accountIds, publicLabel, identified);
  if (previous?.status === 'END' && previous.complete && !paired &&
      (room.reportRegressed && !previous.mature || room.partial && room.costBasis == null) &&
      scope.spendCoverage === 'confirmed' && previous.orderCount === orderCount &&
      comparableMeasurement(previous) && sameClosingSpend(previous, room)) return null;
  if (previous && (observedAt === previous.observedAt && count(previous.sessionSpendFen) &&
      count(sessionSpendFen) && sessionSpendFen !== previous.sessionSpendFen ||
      ordersAt === previous.ordersAt && count(previous.orderCount) && count(orderCount) &&
      orderCount !== previous.orderCount)) return null;
  if (previous?.paired && paired && paired.through < previous.paired.through) return null;
  const complete = !!paired;
  if (previous?.spendCoverage && !scope.spendCoverage) {
    const sameSpend = archive && previous.binding === binding && previous.spendCoverage === 'confirmed' &&
      comparableMeasurement(previous) && sameClosingSpend(previous, room);
    Object.assign(scope, {spendCoverage: sameSpend ? 'confirmed' : 'unknown',
      orderScope: previous.orderScope, spendScope: previous.spendScope});
  }
  if (!scope.spendCoverage) Object.assign(scope, {spendCoverage: 'unknown', orderScope: 'anchorRoom', spendScope: 'selectedAccounts'});
  if (scope.spendCoverage === 'confirmed' && !comparableMeasurement({...room, ...scope})) scope.spendCoverage = 'incomplete';
  const mature = status === 'END' && complete && ordersAt >= endedAt + maturityDelay && identified && comparableMeasurement(scope);
  const fact = {roomId, binding, anchorId, awemeId, accountIds, startedAt, endedAt, status, observedAt, ordersAt,
    identified, publicLabel, ...scope, ...(learningKey !== undefined && {learningKey}),
    anchorName: String(room.anchorName ?? room.name ?? previous?.anchorName ?? awemeId).slice(0, 120),
    evidenceAt: at, firstSeenAt: previous?.firstSeenAt ?? at, orderCount, sessionSpendFen, paired, complete, mature,
    ...(room.ordersPartial === true && {ordersPartial: true}),
    source: archive ? 'archive' : 'state'};
  const revised = correction(previous, fact);
  fact.revision = (previous?.revision ?? 0) + Number(revised);
  fact.corrected = fact.revision > 0;
  fact.revisedAt = revised ? at : previous?.revisedAt ?? null;
  if (previous && previous.binding === binding && previous.status === status && previous.endedAt === endedAt &&
      previous.sessionSpendFen === sessionSpendFen && previous.orderCount === orderCount && previous.ordersPartial === fact.ordersPartial &&
      previous.mature === mature && previous.spendCoverage === fact.spendCoverage &&
      previous.anchorName === fact.anchorName && isDeepStrictEqual(previous.paired, paired) &&
      (status === 'END' && mature || previous.observedAt === observedAt && previous.ordersAt === ordersAt ||
        at - previous.evidenceAt < minute)) return null;
  return fact;
}

function adjustment({previous, next}) {
  if (![previous, next].every(value => Number.isSafeInteger(value) && value >= 5 && value <= 50)) return null;
  return next - previous;
}

export function pointContext(session, operation, at) {
  const {action, accountId, edition} = operation;
  const {binding, roomId, startedAt, product, promotion, targetCostFen, targetOrders, paired} = session;
  if (!paired || !validGoal(session) || !comparableMeasurement(session)) return null;
  const {through, spendFen, orderCount: orders} = paired;
  const goal = goalSnapshot(session, at ?? operation.at ?? through);
  if (session.goalVersion !== undefined && !goal.goalVersion) return null;
  const elapsed = through - startedAt;
  const stage = elapsed < 30 * minute ? 'opening' : elapsed < 120 * minute ? 'steady' : 'late';
  const band = costBand(spendFen, orders, targetCostFen);
  const point = {binding, roomId, startedAt, accountId, edition, action, stage, band, product, promotion,
    targetCostFen, targetOrders, ...goal, ...measurement(session), through, spendFen, orders};
  if (action === 'adjust') point.rateDelta = adjustment(operation);
  if (amountAction(action)) Object.assign(point, {previousFen: operation.previous, nextFen: operation.next});
  return validChange(point) ? point : null;
}

export function canForecast(session, at) {
  const basis = session.paired;
  return session.status === 'LIVING' && session.complete && comparableMeasurement(session) && validGoal(session) && session.identified && session.anchorId !== null &&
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
    if (!prior || prior.evidenceAt <= row.evidenceAt) readings.set(row.paired.through, row);
  }
  const interrupted = (through, to) => {
    const start = readings.get(through)?.paired.firstAt ?? through;
    return pauses.some(row => row.at < to && row.until > start);
  };
  return {selected, readings, interrupted};
}

export function canSourceCard(sample) {
  return comparableMeasurement(sample) && (sample.band !== 'unknown' || sample.emptyBaseline === true);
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
      annotations.some(tag => tag.binding === binding && tag.updatedAt > point.at && tag.updatedAt <= to &&
        !sameLearningContext(tag, point));
    const coverageGap = !comparableMeasurement(session) || !comparableMeasurement(point) || selected.some(row => {
      const cutoff = row.paired?.through ?? row.observedAt;
      if (cutoff < through || cutoff > to) return false;
      const latest = readings.get(cutoff);
      return !comparableMeasurement(latest?.evidenceAt >= row.evidenceAt ? latest : row);
    });
    const reason = windowExclusion({session, point, from, end, valid, affected, paused, corrected: correctionUnknown,
      changedContext, coverageGap, spendFen, orders});
    const emptyBaseline = point.band === 'unknown' && point.spendFen === 0 && point.orders === 0;
    result.push({...point, ...(emptyBaseline && {emptyBaseline}),
      spendFen: count(spendFen) ? spendFen : null, orders: count(orders) ? orders : null,
      availableAt: at, endedAt: session.endedAt, mature: session.mature, durationMs: to - through,
      confounded: !!reason, ...(reason && {reason}), predictionVersion: prediction?.version ?? null});
  }
  return result;
}
