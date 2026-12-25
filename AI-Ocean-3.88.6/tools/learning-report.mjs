import {isDeepStrictEqual} from 'node:util';
import {beijingDay, beijingMidnight} from '../core/src/simple/today-live-rooms-time.mjs';
import {learningFunnel, withdrawalInfo} from '../core/src/company/learning-funnel.mjs';

const time = (value, at) => Number.isSafeInteger(value) && value > 0 && value <= at;
const scope = rows => ({count: rows.length, rooms: new Set(rows.map(row => row.roomId)).size});
const bands = () => ({unknown: 0, zero: 0, within: 0, over: 0});

function dates(times) {
  const days = [...new Set(times.map(beijingDay))].sort();
  return {first: days[0] ?? null, last: days.at(-1) ?? null, days: days.length};
}

function roomsAt({log, company, settledExperimentSession, range: {start, at}}) {
  const latest = new Map(), facts = new Map(), tags = new Map(), manual = new Map(), withdrawn = new Map();
  const checks = [], confirmations = new Map();
  const kinds = ['session', 'annotation', 'manual', 'withdrawal', 'archiveDay', 'confirmed'];
  for (const {kind, value: row, seq, recordedAt} of log(kinds)) {
    const {roomId} = row;
    if (kind === 'session') {
      if (!time(row.startedAt, at) || !time(row.evidenceAt, at) ||
          [row.endedAt, row.ordersAt, row.observedAt, row.paired?.through].some(t => t != null && !time(t, at))) continue;
      latest.set(roomId, row);
      if (row.startedAt < start) continue;
      if (!facts.has(roomId)) facts.set(roomId, []);
      facts.get(roomId).push({row, recordedAt, seq});
    }
    if (kind === 'annotation' && time(row.updatedAt, at)) tags.set(roomId, row);
    if (kind === 'manual') manual.set(roomId, row);
    if (kind === 'withdrawal' && time(row.asOf, at)) {
      withdrawn.set(roomId, {current: row, previous: withdrawn.get(roomId)?.current});
    }
    if (kind === 'confirmed' && time(row.asOf, at) &&
        [row.ordersAt, row.observedAt].every(t => t == null || time(t, row.asOf))) confirmations.set(roomId, row);
    if (kind === 'archiveDay' && time(row.asOf, at)) {
      const day = beijingMidnight(row.day);
      if (time(day, at) && day >= start && day <= row.asOf && beijingDay(day) === row.day) checks.push(day);
    }
  }
  const rooms = new Map(), removed = new Map(), confirmed = [];
  for (const [roomId, room] of latest) {
    if (!roomId || room.startedAt < start || !room.binding || !room.identified || room.demo ||
        room.company !== undefined && room.company !== company) continue;
    if (company === 'orgbravo' && room.sourceMetric === 'ad') continue;
    if (company === 'orgalpha' && (room.company !== company || room.sourceMetric !== 'ad' || room.scope !== 'room')) continue;
    const {binding} = room;
    const withdrawal = withdrawn.get(roomId)?.current;
    if (withdrawal?.active) {
      if (withdrawal.binding === binding) removed.set(roomId, {room, withdrawal,
        confirmation: confirmations.get(roomId), previous: withdrawn.get(roomId).previous, ids: new Set()});
      continue;
    }
    const tag = tags.get(roomId), mark = manual.get(roomId);
    const goal = tag?.binding === binding ? tag : room.goalAtObservation;
    const invalid = company === 'orgbravo' && room.mature && !settledExperimentSession(room);
    rooms.set(roomId, {...room, ...(invalid && {complete: false, mature: false}), targetCostFen: goal?.targetCostFen, targetOrders: goal?.targetOrders,
      product: goal?.product ?? '', promotion: goal?.promotion ?? false,
      manual: !!(goal?.manual || mark?.binding === binding && mark.active)});
    if (confirmations.get(roomId)?.binding === binding && room.endedAt) confirmed.push(room.endedAt);
  }
  return {rooms, removed, facts, archiveDays: dates(checks), confirmedEndDays: dates(confirmed)};
}

function ledger({log, company, policy, range: {at}}, rooms, removed) {
  const points = new Map(), versions = new Map(), decisions = new Map(), experiments = [], experimentsV2 = [];
  const pointSequence = new WeakMap();
  let late = 0, invalid = 0;
  for (const {kind, value: row, seq, recordedAt} of log(['point', 'sample', 'decision', 'experiment', 'experimentV2'])) {
    const entry = removed.get(row.roomId);
    const room = rooms.get(row.roomId) ?? entry?.room;
    if (!room || row.binding !== room.binding || row.company !== undefined && row.company !== company ||
        row.startedAt !== undefined && row.startedAt !== room.startedAt ||
        row.accountId != null && !room.accountIds.includes(row.accountId)) continue;
    if (entry) {
      if (kind === 'point' && !row.operator && time(row.at, at) && row.at <= recordedAt &&
          recordedAt < row.through + policy.learningHorizonMs && policy.validLearningPoint(row)) entry.ids.add(row.id);
      continue;
    }
    if (kind === 'experiment' || kind === 'experimentV2') {
      const target = kind === 'experiment' ? experiments : experimentsV2;
      if (time(row.result?.at, at) && time(row.availableAt, row.result.at)) target.push(row);
      continue;
    }
    if (!time(row.at, at)) continue;
    if (kind === 'decision') {
      if ([row.recordedAt, row.decidedAt, row.judgedAt, row.receivedAt].some(t => t != null && !time(t, at))) continue;
      const first = decisions.get(row.id)?.first ?? {recordedAt, pointId: row.pointId, action: row.action, forecast: row.forecast};
      decisions.set(row.id, {first, current: row});
      continue;
    }
    if (row.operator) continue;
    const key = policy.sampleKey(row);
    if (kind === 'point') {
      if (!policy.validLearningPoint(row) || row.at > recordedAt) { invalid++; continue; }
      if (recordedAt >= row.through + policy.learningHorizonMs) { late++; continue; }
      const prior = points.get(key);
      if (!prior) {
        points.set(key, row);
        pointSequence.set(row, seq);
      } else if (!isDeepStrictEqual(prior, row)) points.set(key, {...prior, conflict: true});
      continue;
    }
    if (!time(row.availableAt, at)) continue;
    const version = JSON.stringify([key, row.availableAt]);
    const prior = versions.get(version);
    if (!prior || (row.availableSequence ?? 0) > (prior.availableSequence ?? 0)) versions.set(version, row);
    else if ((row.availableSequence ?? 0) === (prior.availableSequence ?? 0) && !isDeepStrictEqual(row, prior)) {
      versions.set(version, {...prior, conflict: true});
    }
  }
  const samples = [];
  for (const sample of policy.latestSamples([...versions.values()], at, null).values()) {
    const room = rooms.get(sample.roomId);
    const inconsistent = sample.mature && (!room.mature || !room.complete || room.status !== 'END' ||
      company === 'orgbravo' && !policy.comparableMeasurement(sample) || room.endedAt !== sample.endedAt || sample.spendFen > room.sessionSpendFen || sample.orders > room.orderCount);
    samples.push(inconsistent || sample.conflict || room.manual ? {...sample, confounded: true} : sample);
  }
  const selected = [];
  for (const {first, current} of decisions.values()) {
    const point = points.get(policy.sampleKey({...current, id: current.pointId}));
    if (current.kind === 'manual' || point && first.pointId === point.id && first.action === point.action &&
        first.recordedAt >= point.at && first.recordedAt < point.through + policy.learningHorizonMs &&
        isDeepStrictEqual(first.forecast, current.forecast)) selected.push(current);
  }
  const unique = [...points.values()].filter(row => !row.conflict);
  const activities = [...decisions.values()].map(entry => entry.current);
  return {points: unique, pointSequence, samples, decisions: selected.reverse(), activities, experiments, experimentsV2,
    late, invalid, conflicts: points.size - unique.length};
}

function pointBands({pointContext}, points) {
  const zero = points.filter(row => row.spendFen === 0);
  const stored = bands(), current = bands();
  for (const point of zero) {
    const paired = {through: point.through, spendFen: 0, orderCount: point.orders};
    const band = pointContext({...point, paired}, {action: 'observe', accountId: null, edition: 'room'}, point.at)?.band ?? 'unknown';
    stored[point.band]++;
    current[band]++;
  }
  return {...scope(zero), withOrders: zero.filter(row => row.orders > 0).length, stored, current};
}

function recentConditions({policy, recentPairedWindows, range: {recentStart}}, {points, pointSequence}, facts) {
  const recent = points.filter(row => row.startedAt >= recentStart);
  const depth = [0, 0, 0], lastWindow = bands(), groups = new Map();
  for (const point of recent) {
    const key = JSON.stringify([policy.conditionKey(point), point.targetCostFen, point.targetOrders]);
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(point.roomId);
    const before = pointSequence.get(point);
    const history = facts.get(point.roomId).filter(({row, recordedAt, seq}) => seq < before && recordedAt <= point.at &&
      row.evidenceAt <= point.at && row.binding === point.binding && row.startedAt === point.startedAt)
      .slice(-256).map(item => item.row);
    const live = history.at(-1);
    const basis = live?.paired;
    const windows = basis?.through === point.through && basis.spendFen === point.spendFen && basis.orderCount === point.orders ?
      recentPairedWindows(live, history, point.at) : [];
    depth[windows.length]++;
    if (!windows.length) continue;
    const {spendFen, orders} = windows[0];
    const state = !spendFen ? 'unknown' : !orders ? 'zero' :
      BigInt(spendFen) <= BigInt(orders) * BigInt(point.targetCostFen) ? 'within' : 'over';
    lastWindow[state]++;
  }
  return {from: beijingDay(recentStart), ...scope(recent), exactConditions: groups.size,
    inThreeOrMoreRooms: [...groups.values()].filter(group => group.size >= 3).length,
    noPriorWindow: depth[0], onePriorWindow: depth[1], twoPriorWindows: depth[2], lastWindow};
}

function chosenForecast({learningHealth, range: {at}}, rooms, {points, samples, decisions}) {
  const byPoint = Map.groupBy(points, row => row.roomId), actuals = Map.groupBy(samples, row => row.roomId);
  let count = 0, evaluated = 0, spend = 0, orders = 0;
  for (const [id, rows] of Map.groupBy(decisions, row => row.roomId)) {
    const stats = learningHealth({sessions: [rooms.get(id)], decisions: rows, points: byPoint.get(id) ?? [],
      samples: actuals.get(id) ?? [], cards: [], at});
    if (!stats.forecastCount) continue;
    evaluated++;
    count += stats.forecastCount;
    spend += stats.spendMaeFen * stats.forecastCount;
    orders += stats.ordersMae * stats.forecastCount;
  }
  return {hasSamples: !!count, count, rooms: evaluated, spendMaeFen: count ? spend / count : null, ordersMae: count ? orders / count : null};
}

function reportReplay({replay, policy, range: {at}}, points, samples) {
  // 仅评价当时已冻结的三组预测，缺失预测不交给回放器补算。
  const frozen = points.filter(row => row.prediction != null);
  const run = rows => replay.replayLearning({points: rows, samples, cards: [], at});
  const {count, rooms, methods, comparisons, covered, pending, skipped} = run(frozen);
  const actual = policy.latestSamples(samples, at, null);
  const positive = frozen.filter(point => replay.comparableLearningResult(point, actual.get(policy.sampleKey(point))));
  const allThree = positive.filter(({prediction: p}) => p.cases && p.cards.length && !p.similar.fallback && !p.knowledge.fallback);
  const independent = [...Map.groupBy(positive, row => row.roomId).values()].reduce((sum, group) =>
    sum + policy.separateWindows(group.map(point => actual.get(policy.sampleKey(point)))).length, 0);
  const positiveMethods = positive.length === count ? methods : run(positive).methods;
  return {hasSamples: count > 0, count, rooms, pending, skipped, missingPrediction: points.length - frozen.length,
    methods, comparisons, zeroSpendOutcomes: count - positive.length,
    positiveSpend: {...scope(positive), nonOverlappingWindows: independent, methods: positiveMethods},
    covered: {...covered, hasSamples: covered.count > 0, methods: run(allThree).methods}};
}

export function learningReport(options) {
  const {company, range: {start, at}, policy, blindSummary, blindExperimentSummary} = options;
  const {rooms, removed, facts, archiveDays, confirmedEndDays} = roomsAt(options);
  const data = ledger(options, rooms, removed);
  const {points, samples, experiments, invalid, late, conflicts} = data;
  const sessions = [...rooms.values()];
  const replay = reportReplay(options, points, samples);
  const blind = blindSummary({experiments, points, samples}).map(({rooms, count, scores, improved, worse}) =>
    ({rooms, count, scores, improved, worse}));
  const blindV2 = blindExperimentSummary({experiments: data.experimentsV2, points, samples})
    .map(({version, rooms, count, scores, methods, comparisons, improved, worse}) =>
      ({version, rooms, count, scores, methods, comparisons, improved, worse}));
  const chosen = chosenForecast(options, rooms, data);
  const withdrawn = [...removed.values()].map(({room, withdrawal, ids, confirmation, previous}) =>
    withdrawalInfo(room, withdrawal, ids.size, confirmation, previous, company === 'orgbravo'));
  const recorded = new Map([...facts].map(([id, rows]) => [id, rows.map(item => item.row)]));
  const {funnel: {stages, losses, decisions}} = learningFunnel({sessions, withdrawn, facts: recorded, points, samples,
    decisions: data.activities, policy, replay: options.replay, at});
  const withdrawals = [...Map.groupBy(withdrawn, row => row.code).entries()].map(([code, rows]) =>
    ({code, reason: rows[0].reason, rooms: rows.length, roomsWithPoints: rows.filter(row => row.points > 0).length,
      sources: Object.fromEntries([...Map.groupBy(rows, row => row.source)].map(([source, group]) => [source, group.length])),
      points: rows.reduce((sum, row) => sum + row.points, 0)}));
  return {ok: true, hasSamples: replay.hasSamples || chosen.hasSamples || blind.length > 0 || blindV2.length > 0,
    metric: company === 'orgbravo' ? '实单数' : '广告归因付费次数',
    horizonMinutes: policy.learningHorizonMs / 60_000,
    range: {timeZone: 'Asia/Shanghai', from: start ? beijingDay(start) : null, to: beijingDay(at), asOf: new Date(at).toISOString(),
      opened: dates(sessions.map(row => row.startedAt)), ended: dates(sessions.flatMap(row => row.endedAt ? [row.endedAt] : [])),
      predictions: dates(points.map(row => row.at)), outcomesAvailable: dates(samples.map(row => row.availableAt)),
      archiveDays, confirmedEndDays},
    rooms: sessions.length, matureRooms: sessions.filter(row => row.mature).length,
    funnel: {stages, losses, decisions, withdrawals},
    points: {...scope(points), invalid, late, conflicts, zeroSpendBefore: pointBands(options, points)},
    recent: recentConditions(options, data, facts), replay, chosenForecast: chosen,
    recordedBlind: {hasSamples: blind.length > 0, models: blind},
    recordedBlindV2: {hasSamples: blindV2.length > 0, models: blindV2}};
}
