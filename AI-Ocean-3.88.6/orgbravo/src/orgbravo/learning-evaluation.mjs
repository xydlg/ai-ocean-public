import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {experimentKey, experimentStats, settledExperimentSession} from './experiment-stats.mjs';
import {adoptedExperience, amountAction, latestSamples, sampleKey, sampleStance, separateWindows, validGoal} from './learning-policy.mjs';
import {comparableLearningResult, learningForecastError, learningHorizonMs} from './learning-replay.mjs';
import {observedForecasts, visibleDecisions} from './learning-review.mjs';
import {experimentResult} from './learning-experiment.mjs';

import {comparableScope} from './directory-coverage.mjs';
const risk = (spend, orders, cost) => BigInt(spend) > BigInt(orders) * BigInt(cost);
const mean = rows => rows.length ? rows.reduce((a, b) => a + b, 0) / rows.length : null;
const methods = ['baseline', 'similar', 'knowledge'];

export function experienceGroup({roomId, startedAt}) {
  const unit = ['orgbravo', 'experience', roomId, startedAt];
  return createHash('sha256').update(JSON.stringify(unit)).digest()[0] < 128 ? 'control' : 'assisted';
}

function direction({action, previous, next}) {
  if (action === 'enable' || action === 'create') return 1;
  if (action === 'pause') return -1;
  if ((amountAction(action) || action === 'adjust') && [previous, next].every(Number.isSafeInteger)) {
    return Math.sign(next - previous);
  }
  return 0;
}

function correctedByOperator(rows) {
  const latest = new Map();
  for (const row of rows.toSorted((a, b) => a.sentAt - b.sentAt)) {
    if (!row.targetId || !row.accountId || !row.edition || !direction(row) ||
        !Number.isSafeInteger(row.sentAt) || !Number.isSafeInteger(row.receivedAt) || row.receivedAt < row.sentAt) continue;
    const key = JSON.stringify([row.accountId, row.edition, row.targetId]);
    const previous = latest.get(key);
    latest.set(key, row);
    if (row.kind !== 'manual' || previous?.kind !== 'managed' || previous.receivedAt > row.sentAt ||
        row.sentAt - previous.receivedAt > learningHorizonMs || direction(previous) === direction(row)) continue;
    if (row.action === previous.action || ['enable', 'pause'].includes(row.action)) return true;
  }
  return false;
}

function increaseResult({row, session, goal, point, sample}) {
  if (!session || session.manual || row.referencesHidden || !validGoal(goal) ||
      !comparableLearningResult(point, sample) || sample.conflict || sample.withdrawn || sample.manual ||
      sample.invalidCostBand || session.endedAt !== sample.endedAt || sample.startedAt !== session.startedAt ||
      sample.spendFen > session.sessionSpendFen || sample.orders > session.orderCount) return null;
  if (sample.targetCostFen !== goal.targetCostFen || sample.targetOrders !== goal.targetOrders ||
      sample.accountId !== row.accountId || sample.action !== row.action || sample.edition !== row.edition ||
      amountAction(row.action) && (row.previous !== sample.previousFen || row.next !== sample.nextFen) ||
      row.action === 'adjust' && row.next - row.previous !== sample.rateDelta) return null;
  if (!Number.isSafeInteger(row.sentAt) || row.sentAt < point.through ||
      !Number.isSafeInteger(row.receivedAt) || row.receivedAt < row.sentAt ||
      row.receivedAt >= point.through + sample.durationMs) return null;
  return sampleStance(sample);
}

function experienceQuality(entries, actions, forecasts, mature, points, samples) {
  const errors = [], changes = [];
  let forecastCount = 0, manualCorrections = 0, increases = 0, ineffective = 0, insufficient = 0;
  for (const {roomId, goal} of entries) {
    const session = mature.get(roomId);
    const records = forecasts.get(roomId) ?? [];
    const windows = separateWindows(records.filter(row => row.estimate).map(({sample, row, estimate, original}) => {
      const error = learningForecastError(estimate, sample);
      const delta = original && adoptedExperience(row) ? learningForecastError(original, sample).loss - error.loss : null;
      return {...sample, ordersError: error.ordersError, spendErrorFen: error.spendErrorFen, delta};
    }));
    if (windows.length) {
      forecastCount += windows.length;
      errors.push({orders: mean(windows.map(x => x.ordersError)), spend: mean(windows.map(x => x.spendErrorFen))});
      const changed = windows.map(x => x.delta).filter(Number.isFinite);
      if (changed.length) changes.push(mean(changed));
    }
    const verified = (actions.get(roomId) ?? []).filter(row => row.phase === 'verified' && !row.notSubmitted &&
      !row.sourceUnknown && ['manual', 'managed'].includes(row.kind));
    if (correctedByOperator(verified)) manualCorrections++;
    for (const row of verified) {
      if (row.kind !== 'managed' || direction(row) !== 1) continue;
      increases++;
      const key = sampleKey({binding: row.binding, roomId, id: row.pointId});
      const result = increaseResult({row, session, goal, point: points.get(key), sample: samples.get(key)});
      if (result === null) insufficient++;
      else if (result === 'over') ineffective++;
    }
  }
  return {forecastCount, forecastRooms: errors.length, ordersMae: mean(errors.map(x => x.orders)),
    spendMaeFen: mean(errors.map(x => x.spend)), manualCorrections, increases, ineffective, insufficient,
    adoptionRooms: changes.length, improved: changes.filter(x => x > 1e-12).length, worse: changes.filter(x => x < -1e-12).length,
    adoptionDelta: mean(changes)};
}

export function experienceStats({assignments, sessions, decisions, points, samples, at}) {
  const eligible = assignments.filter(row => (row.assignedAt ?? row.startedAt ?? 0) <= at);
  if (!eligible.length) return [];
  const groups = Map.groupBy(eligible, experimentKey);
  const byRoom = rows => Map.groupBy(rows, row => row.roomId);
  const [roomIndex, decisionsIndex, pointsIndex, samplesIndex] = [sessions, decisions, points, samples].map(byRoom);
  return [...groups.values()].flatMap(rows => {
    const roomIds = [...new Set(rows.map(row => row.roomId))];
    const select = index => roomIds.flatMap(id => index.get(id) ?? []);
    return experienceBatch({assignments: rows, sessions: select(roomIndex), decisions: select(decisionsIndex),
      points: select(pointsIndex), samples: select(samplesIndex), at});
  });
}

function experienceBatch({assignments, sessions, decisions, points, samples, at}) {
  const cutoff = assignments[0].cutoffAt;
  const closed = Number.isSafeInteger(cutoff) && at >= cutoff;
  if (closed) at = cutoff - 1;
  if (!assignments.length) return [];
  sessions = sessions.filter(row => row.evidenceAt <= at && row.observedAt <= at && !(row.ordersAt > at));
  const rooms = new Map(sessions.map(row => [row.roomId, row]));
  const entries = assignments.map(row => {
    const {roomId, binding, accountId, goal, group, goalSource, policyVersion, batchId, cutoffAt, scopeVersion} = row;
    const room = rooms.get(roomId);
    const startedAt = row.startedAt ?? room?.startedAt;
    const id = JSON.stringify([roomId, startedAt]);
    const lost = !room || room.binding !== binding || room.startedAt !== startedAt ||
      !room.mature && at - (room.endedAt ?? room.observedAt) >= 30 * 86_400_000;
    const stratum = [binding, accountId, goalSource, goal?.targetCostFen, goal?.targetOrders, goal?.product, goal?.promotion];
    return {id, roomId, startedAt, assignedAt: row.assignedAt ?? startedAt, binding, goal, group, clusterId: id,
      stratum, lost, experiment: 'experience', phase: 'ab', policyVersion, batchId, cutoffAt, scopeVersion, closed,
      legacy: row.legacy === true};
  });
  const enrolled = new Map(entries.map(row => [row.roomId, row]));
  const asOf = decisions.map(row => {
    if (!(row.recordedAt > at || row.receivedAt > at) || !Number.isSafeInteger(row.sentAt) || row.sentAt > at ||
        row.sentAt < row.at || !['managed', 'manual'].includes(row.kind)) return row;
    const {roomId, binding, kind, sentAt, initialAction, decidedAt} = row;
    return {roomId, binding, kind, at: row.at, sentAt, initialAction, decidedAt, phase: 'unconfirmed'};
  });
  const visible = visibleDecisions(asOf, at).filter(row => {
    const trial = enrolled.get(row.roomId), session = rooms.get(row.roomId);
    return trial && trial.binding === row.binding && row.at >= trial.assignedAt &&
      (!session?.endedAt || row.at <= session.endedAt && !(row.sentAt > session.endedAt)) &&
      !(row.receivedAt > at || row.sentAt > at);
  });
  const actions = Map.groupBy(visible, row => row.roomId);
  const reports = experimentStats({assignments: entries, sessions, actions, minimumEffect: 1});
  const mature = sessions.filter(row => {
    const trial = enrolled.get(row.roomId);
    return trial && !trial.lost && row.mature && settledExperimentSession(row);
  });
  const manual = new Set(visible.filter(row => row.kind === 'manual' && ['verified', 'unconfirmed', 'decided'].includes(row.phase))
    .map(row => row.roomId));
  const forecasts = Map.groupBy(observedForecasts({decisions: visible, points, samples, mature, manual, at}), row => row.session.roomId);
  const outcomes = latestSamples(samples, at, null);
  const index = new Map(points.map(row => [sampleKey(row), row]));
  const ready = new Map(mature.filter(row => !manual.has(row.roomId)).map(row => [row.roomId, row]));
  const groups = Map.groupBy(entries, row => row.group);
  for (const [group, arm] of [['control', reports[0].control], ['assisted', reports[0].treatment]]) {
    arm.quality = experienceQuality(groups.get(group) ?? [], actions, forecasts, ready, index, outcomes);
  }
  return reports;
}

function independentRooms(rows) {
  const rooms = new Map();
  for (const [id, group] of Map.groupBy(rows, row => row.roomId)) {
    if (id && group.every(row => isDeepStrictEqual(row, group[0]))) rooms.set(id, group[0]);
  }
  return rooms;
}

function settled(point, row) {
  return row?.roomId === point.roomId && row.binding === point.binding && row.status === 'END' && row.mature && !row.manual &&
    row.product === point.product && row.promotion === point.promotion &&
    row.endedAt === point.endedAt && point.endedAt <= point.ordersAt && point.ordersAt <= point.at &&
    row.ordersAt > point.ordersAt && row.ordersAt <= row.evidenceAt && row.evidenceAt > point.at &&
    row.paired?.through === point.endedAt && row.paired.spendFen === point.spendFen &&
    row.paired.orderCount === row.orderCount && row.orderCount >= point.orders;
}

export function forecastDelay({session, points, previous, at}) {
  const {roomId, paired, binding, ordersAt, startedAt, endedAt, targetCostFen, targetOrders, product, promotion} = session;
  if (!session.identified || session.status !== 'END' || !session.complete || session.mature || !validGoal(session) ||
      session.manual || !risk(paired.spendFen, paired.orderCount, targetCostFen)) return null;
  const {spendFen, orderCount: orders} = paired;
  const missing = Math.ceil(spendFen / targetCostFen) - orders;
  const accountId = session.accountId ?? null;
  const cases = [];
  const prior = points.filter(row => row.binding === binding && row.roomId !== roomId && row.at < startedAt);
  for (const point of independentRooms(prior).values()) {
    if (point.accountId !== accountId || !validGoal(point) ||
        point.product !== product || point.promotion !== promotion || (point.orders === 0) !== (orders === 0) ||
        Math.min(3, point.missing) !== Math.min(3, missing) ||
        Math.abs(point.targetCostFen - targetCostFen) > Math.floor(targetCostFen / 5) ||
        Math.abs(point.targetOrders - targetOrders) > Math.floor(targetOrders / 5)) continue;
    const row = previous(point.roomId);
    if (!settled(point, row) || row.evidenceAt >= startedAt) continue;
    cases.push({endedAt: row.endedAt, extra: row.orderCount - point.orders,
      recovered: !risk(point.spendFen, row.orderCount, point.targetCostFen)});
  }
  const recent = cases.sort((a, b) => b.endedAt - a.endedAt).slice(0, 8);
  const recovered = recent.filter(row => row.recovered).length;
  const probability = (recovered + 1) / (recent.length + 2);
  const similar = recent.length > 0 && mean(recent.map(row => row.extra)) >= missing;
  const knowledge = recent.length >= 3 && probability >= 0.7 && recent.slice(0, 2).some(row => row.recovered);
  return {roomId, binding, accountId, product, promotion, targetCostFen, targetOrders, at, endedAt, ordersAt,
    spendFen, orders, missing, cases: recent.length, recovered, probability, baseline: false, similar, knowledge};
}

export function delayReplay(points, sessions) {
  const rows = independentRooms(sessions);
  const scores = Object.fromEntries(methods.map(name => [name, {falseAlarms: 0, misses: 0}]));
  let count = 0, resolved = 0, pending = 0, insufficient = 0;
  for (const point of independentRooms(points).values()) {
    const room = rows.get(point.roomId);
    if (!room?.mature) { pending++; continue; }
    if (!settled(point, room)) continue;
    if (!Number.isSafeInteger(point.cases) || point.cases < 3) { insufficient++; continue; }
    count++;
    const recovered = !risk(point.spendFen, room.orderCount, point.targetCostFen);
    resolved += Number(recovered);
    for (const method of methods) {
      scores[method].falseAlarms += Number(recovered && !point[method]);
      scores[method].misses += Number(!recovered && point[method]);
    }
  }
  return {count, resolved, pending, insufficient, scores};
}

export function readExperiment(row, point, actual) {
  if (!point || !row || point.binding !== row.binding || point.roomId !== row.roomId || point.id !== row.pointId ||
      !comparableLearningResult(point, actual) || row.availableAt > actual.availableAt) return null;
  const sameTime = row.availableAt === actual.availableAt;
  if (sameTime && !actual.availableSequence) return row.result;
  if (!row.replies) return null;
  const scores = experimentResult({point, actual, replies: row.replies});
  if (sameTime && methods.every(name => isDeepStrictEqual(scores[name], row.result[name]))) return row.result;
  return {...row.result, ...scores, rescored: true};
}

export function blindSummary({experiments, points, samples}) {
  const byPoint = new Map(points.map(row => [sampleKey(row), row]));
  const actual = latestSamples(samples, Number.MAX_SAFE_INTEGER, null);
  const groups = new Map();
  for (const row of experiments) {
    const {model} = row.result;
    const key = sampleKey({binding: row.binding, roomId: row.roomId, id: row.pointId});
    const result = readExperiment(row, byPoint.get(key), actual.get(key));
    if (!result) continue;
    if (!groups.has(model)) groups.set(model, new Map());
    const group = groups.get(model);
    const prior = group.get(key);
    if (!prior || result.at > prior.at) group.set(key, {roomId: row.roomId, ...result});
  }
  return [...groups].map(([model, values]) => {
    const rooms = Map.groupBy(values.values(), row => row.roomId);
    const outcomes = [...rooms.values()].map(rows => Object.fromEntries(methods.map(name =>
      [name, mean(rows.map(row => row[name].loss))])));
    const scores = Object.fromEntries(methods.map(name => [name, mean(outcomes.map(row => row[name]))]));
    return {model, rooms: rooms.size, count: values.size, scores,
      improved: outcomes.filter(row => row.baseline > row.knowledge + 1e-12).length,
      worse: outcomes.filter(row => row.baseline + 1e-12 < row.knowledge).length};
  });
}

function arm() {
  return {rooms: 0, spendFen: 0, orders: 0, zeroOrderRooms: 0, manualRooms: 0, goalMet: 0, adoptedRooms: 0};
}

export function trialSummary(sessions, actions) {
  const trial = {control: arm(), assisted: arm()};
  const strata = new Map();
  const groups = new Map();
  for (const row of independentRooms(sessions).values()) {
    if (!comparableScope(row)) continue;
    if (!row.trial || !row.mature || !validGoal(row.trialGoal)) continue;
    const batch = JSON.stringify([row.trialBatch, row.trialPolicy, row.trialScope]);
    groups.set(batch, Math.max(groups.get(batch) ?? 0, row.startedAt ?? 0));
    const group = trial[row.trial];
    const {spendFen, orderCount} = row.paired;
    const {targetCostFen, targetOrders, product, promotion} = row.trialGoal;
    group.rooms++;
    group.spendFen += spendFen;
    group.orders += orderCount;
    group.zeroOrderRooms += Number(!orderCount);
    group.manualRooms += Number(row.manual);
    group.goalMet += Number(spendFen > 0 && orderCount >= targetOrders && !risk(spendFen, orderCount, targetCostFen));
    group.adoptedRooms += Number(!!actions.get(row.roomId)?.some(adoptedExperience));
    const key = JSON.stringify([row.trialBatch, row.trialPolicy, row.trialScope, row.binding, row.trialAccountId,
      row.trialGoalSource, targetCostFen, targetOrders, product, promotion]);
    if (!strata.has(key)) strata.set(key, {batch, assisted: [], control: []});
    strata.get(key)[row.trial].push({spendFen, orders: orderCount, manual: Number(row.manual)});
  }
  if (groups.size > 1) {
    for (const arm of Object.values(trial)) {
      for (const field of ['spendFen', 'orders', 'goalMet']) arm[field] = null;
    }
  }
  const paired = [...strata.values()].filter(row => row.assisted.length && row.control.length);
  const latest = paired.toSorted((a, b) => groups.get(b.batch) - groups.get(a.batch))[0]?.batch;
  const matched = paired.filter(row => row.batch === latest);
  const difference = field => mean(matched.map(({assisted, control}) =>
    mean(assisted.map(row => row[field])) - mean(control.map(row => row[field]))));
  const [batchId, policyVersion, scopeVersion] = latest ? JSON.parse(latest) : [];
  const trialComparison = {...(groups.size > 1 && {batchId, policyVersion, scopeVersion}),
    strata: matched.length, control: matched.reduce((n, row) => n + row.control.length, 0),
    assisted: matched.reduce((n, row) => n + row.assisted.length, 0), orders: difference('orders'),
    spendFen: difference('spendFen'), manual: difference('manual')};
  return {trial, trialComparison};
}
