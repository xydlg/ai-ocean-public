import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {changeFields, conditionKey, latestSamples, learningHorizonMs as horizonMs, matchCondition, rankCards, sampleKey, sampleStance,
  separateWindows, usableLearningSample as usable, validLearningPoint as validPoint, validationAt} from './learning-policy.mjs';

const version = 1;
const maxCases = 8;
const maxCards = 4;
const methods = ['baseline', 'similar', 'knowledge'];
const comparisons = {
  similarVsBaseline: ['similar', 'baseline'],
  knowledgeVsBaseline: ['knowledge', 'baseline'],
  knowledgeVsSimilar: ['knowledge', 'similar'],
};
const conditionFields = Object.freeze(['binding', 'accountId', 'edition', 'action', 'stage', 'band', 'product',
  'promotion', 'targetCostFen', 'targetOrders', ...changeFields]);
export {conditionFields as learningConditionFields, frozen as frozenLearningPrediction, horizonMs as learningHorizonMs,
  maxCases as maxLearningCases, usable as usableLearningSample};
const pointFields = [...conditionFields, 'id', 'roomId', 'startedAt', 'at', 'through',
  'goalSource', 'goalVersion', 'goalAt', 'spendCoverage', 'orderScope', 'spendScope'];
const number = value => Number.isSafeInteger(value) && value >= 0;
const named = value => typeof value === 'string' && value.length > 0;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const average = (total, size) => size ? total / size : null;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// 非调幅场景保留原字段序列，使既有冻结预测仍可按原记录核验。
const values = (row, fields) => fields.map(key => row[key]).filter(value => value !== undefined);
const inputHash = point => digest([...values(point, pointFields), point.spendFen, point.orders]);

export function createLearningHistory(samples, groupKey) {
  const batches = Map.groupBy(samples.filter(row => number(row?.availableAt)), row => row.availableAt);
  const times = [...batches.keys()].sort((a, b) => a - b);
  const active = new Map(), groups = new Map();
  let cursor = 0;
  return point => {
    const cutoff = learningHistoryCutoff(point);
    if (cursor && times[cursor - 1] > cutoff) {
      active.clear();
      groups.clear();
      cursor = 0;
    }
    while (cursor < times.length && times[cursor] <= cutoff) {
      const at = times[cursor++];
      for (const [id, row] of latestSamples(batches.get(at), at, null)) {
        active.get(id)?.delete(id);
        active.delete(id);
        if (!usable(row) || !sampleStance(row)) continue;
        const key = groupKey(row);
        if (!groups.has(key)) groups.set(key, new Map());
        const group = groups.get(key);
        group.set(id, row);
        active.set(id, group);
      }
    }
    const rows = groups.get(groupKey(point));
    return rows ? rows.values().filter(row => row.availableAt < point.startedAt && row.roomId !== point.roomId) : [];
  };
}

function priorCards(point, cards, cutoff) {
  const {binding, roomId, startedAt} = point;
  const versions = new Map();
  for (const card of cards) {
    if (card?.condition?.binding !== binding || !number(card.createdAt) || !number(card.updatedAt)
        || card.createdAt > card.updatedAt || card.updatedAt > cutoff || !number(card.version)) continue;
    const previous = versions.get(card.id);
    if (!previous || previous.version < card.version) versions.set(card.id, card);
    else if (previous.version === card.version && !isDeepStrictEqual(previous, card)) {
      versions.set(card.id, {version: card.version, conflict: true});
    }
  }
  return [...versions.values()].filter(card => !card.conflict && card.sourceRoomId !== roomId && card.updatedAt < startedAt);
}

function sources(point, prior, allHistory, batch) {
  const relevant = prior.filter(card => card.mode === 'auto' && matchCondition(card.condition, point));
  const history = [], evidence = [];
  for (const row of allHistory) {
    if (matchCondition(point, row)) history.push(row);
    else if (!relevant.some(card => row.roomId !== card.sourceRoomId && row.startedAt > validationAt(card) &&
        !!row.operator === !!card.operator && matchCondition(card.condition, row))) continue;
    evidence.push(row);
  }
  function fingerprint(row) {
    if (!batch) return inputHash(row);
    const {hashes} = batch;
    if (!hashes.has(row)) hashes.set(row, inputHash(row));
    return hashes.get(row);
  }
  const sourceHash = digest([
    evidence.map(row => JSON.stringify([fingerprint(row), row.availableAt, row.endedAt, row.durationMs,
      ...(row.operator ? ['operator'] : []),
      ...(relevant.length && row.targetCostFen !== point.targetCostFen ? [point.targetCostFen] : [])])).sort(),
    relevant.map(row => JSON.stringify([row.id, row.version, row.createdAt, row.updatedAt, row.sourceRoomId, row.stance,
      row.origin, row.text, ...values(row.condition, conditionFields),
      ...(row.operator ? ['operator'] : []),
      ...(row.validationStart ? ['validation', row.validationStart.at, row.validationStart.version] : []),
      ...(row.condition.weekGroup || row.condition.openingPeriod ? [row.condition.weekGroup, row.condition.openingPeriod] : [])])).sort(),
  ]);
  const ranking = {cards: relevant, samples: allHistory, context: point, at: point.startedAt, replayVotes: batch?.votes,
    utilities: [], limit: maxCards};
  const cards = relevant.length ? rankCards({...ranking, shadow: true}) : [];
  return {sourceHash, history, cards, verifiedCards: utilities => rankCards({...ranking, utilities})};
}

export function comparableCases(point, history) {
  const elapsed = point.through - point.startedAt;
  const distance = row => Math.abs(row.through - row.startedAt - elapsed);
  const nearest = new Map();
  for (const row of history) {
    const prior = nearest.get(row.roomId);
    if (!prior || distance(row) < distance(prior)
        || distance(row) === distance(prior) && row.id < prior.id) nearest.set(row.roomId, row);
  }
  return [...nearest.values()].sort((a, b) => b.startedAt - a.startedAt || compare(a.roomId, b.roomId)).slice(0, maxCases);
}

function scaled(row, durationMs) {
  return {spendFen: row.spendFen * horizonMs / durationMs, orders: row.orders * horizonMs / durationMs};
}

function exceeds(spendFen, orders, target) {
  const gap = spendFen - target * orders;
  if (number(spendFen) && number(orders)) return gap > 0;
  return gap > 16 * Number.EPSILON * spendFen;
}

function forecast(spendFen, orders, target, fallback) {
  return {spendFen, orders, risk: exceeds(spendFen, orders, target), fallback};
}

function calibrated(base, cards, target) {
  if (!cards.length) return {...base, fallback: true};
  const votes = cards.reduce((total, card) => total + (card.stance === 'over' ? 1 : -1), 0);
  let {spendFen, orders} = base;
  if (votes && spendFen > 0 && (votes > 0) !== base.risk) {
    const floor = Math.floor(spendFen / target);
    const boundary = floor + Number(exceeds(spendFen, floor, target));
    orders = votes > 0 ? Math.max(boundary - 1, orders - 1) : Math.min(boundary, orders + 1);
  }
  return forecast(spendFen, orders, target, false);
}

function predict(point, cases, {cards, sourceHash}) {
  const {targetCostFen: target} = point;
  const pace = scaled(point, point.through - point.startedAt);
  const baseline = forecast(pace.spendFen, pace.orders, target, false);
  let {spendFen, orders} = pace;
  for (const row of cases) {
    const window = scaled(row, row.durationMs);
    spendFen += window.spendFen;
    orders += window.orders;
  }
  const size = cases.length + 1;
  const similar = forecast(spendFen / size, orders / size, target, !cases.length);
  const knowledge = calibrated(similar, cards, target);
  return {version, horizonMs, inputHash: inputHash(point), sourceHash, baseline, similar, knowledge, cases: cases.length,
    cards: cards.map(({id, version}) => ({id, version,
      without: calibrated(similar, cards.filter(row => row.id !== id), target)}))};
}

function learningHistoryCutoff(point) {
  // 新预测仅用复核时仍有效的开播前证据，旧盲测保留原来的开播截止。
  return point.prediction?.recheckedAt === point.at ? point.at : point.startedAt - 1;
}

export function createLearningLookup({samples, cards, indexed = false}) {
  let scope, prior, batch, rows;
  const byCondition = new Map();
  return point => {
    if (!validPoint(point)) return null;
    const cutoff = learningHistoryCutoff(point);
    const rechecked = cutoff === point.at;
    const key = JSON.stringify([point.binding, point.roomId, point.startedAt, cutoff]);
    if (scope !== key) {
      scope = key;
      prior = priorCards(point, cards, cutoff);
      if (indexed && !rechecked) batch ??= {history: createLearningHistory(samples, conditionKey), hashes: new WeakMap(), votes: new Map()};
      else rows = Map.groupBy(latestSamples(samples, cutoff, point.binding).values().filter(row =>
        row.roomId !== point.roomId && row.availableAt < point.startedAt && usable(row) && sampleStance(row)), conditionKey);
      byCondition.clear();
    }
    const condition = JSON.stringify(conditionFields.map(field => point[field]));
    if (!byCondition.has(condition)) {
      const index = rechecked ? null : batch;
      const visible = index ? [...index.history(point)] : rows.get(conditionKey(point)) ?? [];
      byCondition.set(condition, sources(point, prior, visible, index));
    }
    const candidates = byCondition.get(condition);
    const cases = comparableCases(point, candidates.history);
    const prediction = predict(point, cases, candidates);
    if (rechecked) prediction.recheckedAt = point.at;
    return {prediction, cases, verifiedCards: candidates.verifiedCards};
  };
}

export function predictLearning({point, samples, cards}) {
  return createLearningLookup({samples, cards})(point)?.prediction ??
    {version, horizonMs, baseline: null, similar: null, knowledge: null, cases: 0, cards: []};
}

function frozen(point, prediction) {
  const valid = value => Number.isFinite(value?.spendFen) && value.spendFen >= 0
    && Number.isFinite(value.orders) && value.orders >= 0 && typeof value.fallback === 'boolean'
    && value.risk === exceeds(value.spendFen, value.orders, point.targetCostFen);
  return prediction?.version === version && prediction.horizonMs === horizonMs && prediction.inputHash === inputHash(point)
    && methods.every(name => valid(prediction[name])) && Array.isArray(prediction.cards)
    && prediction.cards.length <= maxCards && new Set(prediction.cards.map(row => row?.id)).size === prediction.cards.length
    && prediction.cards.every(row => named(row?.id) && number(row.version) && row.version > 0 && valid(row.without));
}

function error(value, actual) {
  const spendFen = Math.abs(value.spendFen - actual.spendFen);
  const orders = Math.abs(value.orders - actual.orders);
  const risk = Number(value.risk !== actual.risk);
  const loss = (spendFen / (value.spendFen + actual.spendFen || 1)
    + orders / (value.orders + actual.orders || 1) + risk) / 3;
  return {spendFen, orders, risk, loss};
}

export function comparableLearningResult(point, actual, {includeZeroSpend = false} = {}) {
  return !point?.operator && !actual?.operator && validPoint(point) && frozen(point, point.prediction) && usable(actual)
    && (sampleStance(actual) !== null || includeZeroSpend === true && actual.spendFen === 0)
    && (actual.predictionVersion == null || actual.predictionVersion === version)
    && pointFields.every(field => point[field] === actual[field]);
}

export function scaledLearningWindow(sample) {
  return {...scaled(sample, sample.durationMs), risk: sample.spendFen > sample.targetCostFen * sample.orders};
}

export function learningForecastError({spendFen, orders}, sample) {
  const risk = exceeds(spendFen, orders, sample.targetCostFen);
  const result = error({spendFen, orders, risk}, scaledLearningWindow(sample));
  return {spendFen, orders, risk, spendErrorFen: result.spendFen, ordersError: result.orders,
    riskError: result.risk, loss: result.loss};
}

function summarize(total, count) {
  return {spendMaeFen: average(total.spendFen, count), ordersMae: average(total.orders, count),
    riskErrors: total.risk, riskErrorRate: average(total.risk, count), loss: average(total.loss, count),
    fallbacks: total.fallbacks};
}

function paired(rooms, [method, reference]) {
  let improved = 0, worsened = 0, tied = 0, total = 0;
  for (const room of rooms.values()) {
    const delta = (room[reference] - room[method]) / room.count;
    total += delta;
    if (delta > 1e-12) improved++;
    else if (delta < -1e-12) worsened++;
    else tied++;
  }
  return {improved, worsened, tied, delta: average(total, rooms.size)};
}

function chronological(points, at) {
  const unique = new Map();
  for (const point of points) {
    if (!number(point?.at) || point.at > at) continue;
    const key = sampleKey(point);
    const prior = unique.get(key);
    if (!prior) unique.set(key, point);
    else if (!isDeepStrictEqual(prior, point)) unique.set(key, {...prior, conflict: true});
  }
  return [...unique.entries()].sort(([left, a], [right, b]) =>
    a.startedAt - b.startedAt || a.at - b.at || compare(left, right));
}

function accumulate(rooms, key, losses) {
  const room = rooms.get(key) ?? {count: 0, baseline: 0, similar: 0, knowledge: 0};
  room.count++;
  for (const name of methods) room[name] += losses[name];
  rooms.set(key, room);
}

function comparisonsFor(rooms) {
  return Object.fromEntries(Object.entries(comparisons).map(([name, pair]) => [name, paired(rooms, pair)]));
}

function roomUtility({windows, ...vote}) {
  const independent = separateWindows(windows);
  let availableAt = 0, sum = 0;
  for (const row of independent) {
    availableAt = Math.max(availableAt, row.availableAt);
    sum += row.delta;
  }
  return {...vote, availableAt, delta: sum / independent.length};
}

export function replayLearning({points, samples, cards, at, restored}) {
  const visible = latestSamples(samples, at, null);
  const restore = createLearningLookup({samples, cards, indexed: true});
  const totals = Object.fromEntries(methods.map(method => [method, {spendFen: 0, orders: 0, risk: 0, loss: 0, fallbacks: 0}]));
  const rooms = new Map(), covered = new Map(), utilities = new Map();
  let count = 0, pending = 0, skipped = 0, coveredCount = 0;
  for (const [key, point] of chronological(points, at)) {
    const sample = visible.get(key);
    if (point.operator || sample?.operator || point.conflict || !validPoint(point) || sample?.conflict || sample?.confounded === true
        || sample && pointFields.some(field => point[field] !== sample[field])) {
      skipped++;
      continue;
    }
    if (!sample || sample.mature === false) {
      pending++;
      continue;
    }
    if (!usable(sample) || sample.predictionVersion != null && sample.predictionVersion !== version) {
      skipped++;
      continue;
    }
    const prediction = point.prediction === undefined ? restore(point)?.prediction : point.prediction;
    if (point.prediction === undefined && prediction) restored?.set(point, prediction);
    if (!frozen(point, prediction)) {
      skipped++;
      continue;
    }
    const actual = scaledLearningWindow(sample);
    const roomKey = JSON.stringify([point.binding, point.roomId]);
    const losses = {};
    for (const method of methods) {
      const result = error(prediction[method], actual);
      for (const field of ['spendFen', 'orders', 'risk', 'loss']) totals[method][field] += result[field];
      totals[method].fallbacks += Number(prediction[method].fallback);
      losses[method] = result.loss;
    }
    count++;
    accumulate(rooms, roomKey, losses);
    if (!sampleStance(sample)) continue;
    if (prediction.cases && prediction.cards.length && !prediction.similar.fallback && !prediction.knowledge.fallback) {
      coveredCount++;
      accumulate(covered, roomKey, losses);
    }
    for (const card of prediction.cards) {
      const id = JSON.stringify([roomKey, card.id, card.version]);
      const vote = utilities.get(id) ?? {cardId: card.id, version: card.version, roomId: point.roomId, windows: []};
      const {through, durationMs, availableAt, at} = sample;
      vote.windows.push({id: sample.id, through, durationMs, availableAt, at, delta: error(card.without, actual).loss - losses.knowledge});
      utilities.set(id, vote);
    }
  }
  return {version, horizonMs, rooms: rooms.size, count, pending, skipped,
    methods: Object.fromEntries(methods.map(name => [name, summarize(totals[name], count)])),
    comparisons: comparisonsFor(rooms),
    covered: {rooms: covered.size, count: coveredCount, comparisons: comparisonsFor(covered)},
    utilities: [...utilities.values()].map(roomUtility)};
}
