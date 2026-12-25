import {isDeepStrictEqual} from 'node:util';
import {latestSamples, learningHorizonMs, sampleKey, separateWindows} from './learning-policy.mjs';
import {learningForecastError, scaledLearningWindow} from './learning-replay.mjs';

const methods = ['baseline', 'realtime', 'similar', 'knowledge'];
const pairs = {
  realtimeVsBaseline: ['realtime', 'baseline'],
  similarVsRealtime: ['similar', 'realtime'],
  knowledgeVsSimilar: ['knowledge', 'similar'],
  knowledgeVsRealtime: ['knowledge', 'realtime'],
};
const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const cost = (spendFen, orders) => spendFen > 0 && orders > 0 ? spendFen / orders : null;

function outcome({spendFen, orders, risk}) {
  return {spendFen, orders, costFen: cost(spendFen, orders), risk: spendFen > 0 ? risk : null,
    zeroSpend: spendFen === 0, zeroOrders: spendFen > 0 && orders === 0};
}

export function blindScores(sample, estimates) {
  const actual = outcome(scaledLearningWindow(sample));
  const result = {actual};
  for (const name of methods) {
    if (!estimates[name]) {
      result[name] = null;
      continue;
    }
    const error = learningForecastError(estimates[name], sample);
    const predicted = outcome(error);
    const categoryError = Number(actual.risk !== predicted.risk || actual.zeroOrders !== predicted.zeroOrders);
    const costErrorFen = predicted.costFen !== null && actual.costFen !== null
      ? Math.abs(predicted.costFen - actual.costFen) : null;
    result[name] = {...predicted, spendErrorFen: error.spendErrorFen, ordersError: error.ordersError,
      costErrorFen, categoryError, loss: error.loss + (categoryError - error.riskError) / 3};
  }
  return result;
}

function zeroOutcomes(rows, name, field) {
  let count = 0, hits = 0, falseAlarms = 0;
  for (const {result} of rows) {
    if (result.actual[field]) {
      count++;
      hits += Number(result[name][field]);
    } else falseAlarms += Number(result[name][field]);
  }
  return {count, hits, misses: count - hits, falseAlarms};
}

function positiveCosts(rows, name, costMaeFen) {
  let count = 0, comparable = 0, spendFen = 0, orders = 0, predictedSpend = 0, predictedOrders = 0;
  for (const sample of rows) {
    if (sample.result.actual.costFen === null) continue;
    const predicted = sample.result[name];
    const duration = sample.durationMs / learningHorizonMs;
    count++;
    spendFen += sample.spendFen;
    orders += sample.orders;
    predictedSpend += predicted.spendFen * duration;
    predictedOrders += predicted.orders * duration;
    if (predicted.costErrorFen !== null) comparable++;
  }
  return {count, spendFen, orders, costFen: cost(spendFen, orders), predictedCostFen: cost(predictedSpend, predictedOrders),
    comparable, costMaeFen};
}

function methodSummary(rooms, name) {
  const byRoom = rooms.map(group => group.filter(row => row.result[name])).filter(group => group.length);
  const rows = byRoom.flat();
  const metric = key => mean(byRoom.map(group =>
    mean(group.map(row => row.result[name][key]).filter(Number.isFinite))).filter(Number.isFinite));
  return {rooms: byRoom.length, count: rows.length, loss: metric('loss'), spendMaeFen: metric('spendErrorFen'),
    ordersMae: metric('ordersError'), categoryErrorRate: metric('categoryError'),
    positive: positiveCosts(rows, name, metric('costErrorFen')),
    zeroSpend: zeroOutcomes(rows, name, 'zeroSpend'), zeroOrders: zeroOutcomes(rows, name, 'zeroOrders')};
}

function paired(rooms, [method, reference]) {
  const deltas = [];
  let count = 0, improved = 0, worse = 0;
  for (const group of rooms) {
    const rows = group.filter(row => row.result[method] && row.result[reference]);
    if (!rows.length) continue;
    const delta = mean(rows.map(({result}) => result[reference].loss - result[method].loss));
    deltas.push(delta);
    count += rows.length;
    if (delta > 1e-12) improved++;
    else if (delta < -1e-12) worse++;
  }
  return {rooms: deltas.length, count, delta: mean(deltas), improved, worse, tied: deltas.length - improved - worse};
}

function modelSummary(model, windows) {
  const groups = Map.groupBy(windows, row => JSON.stringify([row.binding, row.roomId]));
  const rooms = [...groups.values()].map(separateWindows);
  const results = Object.fromEntries(methods.map(name => [name, methodSummary(rooms, name)]));
  const scores = Object.fromEntries(methods.map(name => [name, results[name].loss]));
  const comparisons = Object.fromEntries(Object.entries(pairs).map(([key, pair]) => [key, paired(rooms, pair)]));
  const {improved, worse} = comparisons.knowledgeVsRealtime;
  return {version: 2, model, rooms: rooms.length, count: results.baseline.count, scores,
    methods: results, comparisons, improved, worse};
}

export function summarizeBlind({experiments, points, samples}, read) {
  const byPoint = new Map();
  for (const point of points) {
    const key = sampleKey(point);
    if (!byPoint.has(key)) byPoint.set(key, point);
    else if (!isDeepStrictEqual(byPoint.get(key), point)) byPoint.set(key, null);
  }
  const actuals = latestSamples(samples, Number.MAX_SAFE_INTEGER, null);
  const models = new Map();
  for (const row of experiments) {
    const key = sampleKey({binding: row.binding, roomId: row.roomId, id: row.pointId});
    const sample = actuals.get(key);
    const result = read(row, byPoint.get(key), sample);
    if (!result) continue;
    if (!models.has(result.model)) models.set(result.model, new Map());
    const windows = models.get(result.model);
    const prior = windows.get(key);
    if (!prior || result.at > prior.result.at) windows.set(key, {...sample, result});
    else if (result.at === prior.result.at && !isDeepStrictEqual(result, prior.result)) prior.conflict = true;
  }
  const summaries = [];
  for (const [model, windows] of models) {
    const eligible = [...windows.values()].filter(row => !row.conflict);
    if (eligible.length) summaries.push(modelSummary(model, eligible));
  }
  return summaries;
}
