import {isDeepStrictEqual} from 'node:util';
import {clientError} from './client-analysis.mjs';
import {blindScores, summarizeBlind} from './experiment-blind.mjs';
import {createSimilarLookup} from './experiment-similar.mjs';
import {amountAction, changeValues, latestSamples, sampleKey} from './learning-policy.mjs';
import {comparableLearningResult, createLearningLookup, learningForecastError,
  maxLearningCases, replayLearning, scaledLearningWindow} from './learning-replay.mjs';
import {hasFields, parseServerJson} from './client-validation.mjs';

const methods = ['baseline', 'similar', 'knowledge'];
const actions = {observe: '观察', hold: '维持', pause: '暂停', enable: '开启', adjust: '调幅', budget: '调整预算', bid: '调整出价', create: '创建'};
const instructions = '仅预测按已选方案继续后，随后 10 分钟整场新增消耗和广告归因付费。不得提出操作建议或判断单个广告贡献。'
  + 'context 是本场截至同一核算时点的累计值，elapsedSeconds 是开播后经过的秒数，action 是已选方案。'
  + 'orders 专指同场广告归因付费次数，不代表成交笔数或付费人数。金额单位为分，targetCostFen 是目标广告归因付费成本，targetOrders 是整场目标广告归因付费次数。'
  + 'cases 为相似独立场次的后续增量，已折算为 10 分钟。cards 为同条件下已验证的成本判断。'
  + 'risk 为真表示超标或有消耗无广告归因付费，score 是百分制评分，support 和 against 分别为支持和反例场次数。'
  + '空数组表示未提供相应参考。只返回含 text 字符串的 JSON 对象，text 内只含非负整数 spendFen 和 orders，'
  + '分别表示整场新增消耗分和广告归因付费次数。格式示例为 ' + JSON.stringify({text: '{"spendFen":0,"orders":0}'});
const unsettled = () => clientError(409, '该预测点缺少同一核算窗口的成熟实测、没有新增消耗或存在同期干扰，无法盲测。');
const changed = () => clientError(409, '无法按原版本和可见时间还原预测依据，已停止盲测。');
const incomplete = () => clientError(409, '该预测点缺少同一核算窗口的成熟实测或存在同期干扰，无法盲测。');
const tiers = 'cases 只含有新增消耗的独立场次，不能据此推断零消耗发生率。零消耗、有消耗但 orders 为零时均不计算单位成本。'
  + 'tier 描述案例与本场的匹配程度。exact 为条件相同，ratio 为同阶段同目标且调整方向相同、幅度相近，'
  + 'stage 还允许相邻阶段且开播后经过时间相差不超过 10 分钟。所有案例均须与本场两项目标一致。'
  + '案例中的 elapsedSeconds、目标和调整幅度均取自当时记录。';
const invalidReply = () => clientError(502, '模型未返回完整的消耗与广告归因付费整数预测，本轮不计入盲测。');

function comparableBlindResult(point, actual) {
  return comparableLearningResult(point, actual, {includeZeroSpend: true}) &&
    ![point, actual].some(row => row.conflict || row.manual || row.invalidCostBand || row.withdrawn);
}

function evidence({samples, cards, historyPoints}, layered) {
  const actuals = latestSamples(samples, Number.MAX_SAFE_INTEGER, null);
  const comparable = layered ? comparableBlindResult : comparableLearningResult;
  const lookup = createLearningLookup({samples, cards});
  const similar = layered && createSimilarLookup({samples});
  const utilities = new Map();
  const verified = new WeakMap();
  function priorResults(point) {
    if (!historyPoints?.length) return [];
    const {binding, roomId, startedAt} = point;
    const key = JSON.stringify([binding, roomId, startedAt]);
    if (!utilities.has(key)) {
      const points = historyPoints.filter(row => row?.prediction && row.binding === binding &&
        row.roomId !== roomId && row.at < startedAt);
      utilities.set(key, replayLearning({points, samples, cards, at: startedAt - 1}).utilities);
    }
    return utilities.get(key);
  }
  return point => {
    const actual = point && actuals.get(sampleKey(point));
    if (!comparable(point, actual)) throw layered ? incomplete() : unsettled();
    const candidate = lookup(point);
    if (!candidate || !isDeepStrictEqual(candidate.prediction, point.prediction)) throw changed();
    const source = layered ? similar(point) : candidate;
    const cases = layered ? source.cases : source.cases.slice(0, 6);
    if (!layered && !cases.length) throw clientError(409, '开播前没有可用的同条件独立案例，无法进行三组盲测。');
    if (layered && (!cases.length || !candidate.prediction.cards.length)) return {cases, tiers: source.tiers, cards: []};
    const {verifiedCards} = candidate;
    if (!verified.has(verifiedCards)) verified.set(verifiedCards, verifiedCards(priorResults(point)));
    const eligible = verified.get(verifiedCards);
    if (!layered && !eligible.length) throw clientError(409, '开播前没有通过独立验证且可正式引用的经验，无法进行三组盲测。');
    return {cases, tiers: source.tiers, cards: eligible};
  };
}

function eligibility({points, samples, cards, historyPoints}, layered) {
  const check = evidence({samples, cards, historyPoints}, layered);
  const result = new Map();
  for (const point of points) {
    try {
      const history = check(point);
      result.set(point.id, layered ? {cases: history.cases.length, cards: history.cards.length} : true);
    } catch (error) {
      if (error.status !== 409) throw error;
      result.set(point?.id, layered ? null : false);
    }
  }
  return result;
}

export function experimentEligibility({points, samples, cards, historyPoints = points}) {
  return eligibility({points, samples, cards, historyPoints}, false);
}

export function blindEligibility({points, samples, cards, historyPoints = points}) {
  return eligibility({points, samples, cards, historyPoints}, true);
}

export function experimentEligible({point, samples, cards, points, historyPoints = points}) {
  return experimentEligibility({points: [point], samples, cards, historyPoints}).get(point?.id);
}

export function experimentRequests({point, samples, cards, points, historyPoints = points}) {
  return requests(point, evidence({samples, cards, historyPoints}, false)(point), false);
}

export function blindRequests({point, samples, cards, points, historyPoints = points}) {
  return requests(point, evidence({samples, cards, historyPoints}, true)(point), true);
}

function requests(point, history, layered) {
  const context = {action: actions[point.action], ...changeValues(point),
    elapsedSeconds: (point.through - point.startedAt) / 1000,
    targetCostFen: point.targetCostFen, targetOrders: point.targetOrders, spendFen: point.spendFen, orders: point.orders};
  const cases = history.cases.map((sample, i) => {
    const {spendFen, orders} = scaledLearningWindow(sample);
    if (!layered) return {spendFen, orders};
    return {tier: history.tiers[i], stage: sample.stage, elapsedSeconds: (sample.through - sample.startedAt) / 1000,
      targetCostFen: sample.targetCostFen, targetOrders: sample.targetOrders, ...changeValues(sample), spendFen, orders};
  });
  const verified = history.cards.map(({stance, score, support, against}) =>
    ({risk: stance === 'over', score, support, against}));
  const change = point.action === 'adjust' ? 'rateDelta 是已选调幅方案的变化量，单位为百分点，正数上调，负数下调。' :
    amountAction(point.action) ? 'previousFen 和 nextFen 是调整前后金额，单位为分。' : '';
  const prompt = change + (layered ? tiers : '') + instructions;
  const request = (cases, cards) => ({instructions: prompt, input: JSON.stringify({source: 'ad', scope: 'room', context, cases, cards})});
  if (!layered) return {baseline: request([], []), similar: request(cases, []), knowledge: request([], verified)};
  const groups = {realtime: request([], [])};
  if (cases.length) groups.similar = request(cases, []);
  if (verified.length) groups.knowledge = request(cases, verified);
  return groups;
}

export function experimentEstimate(reply) {
  if (!hasFields(reply, ['text'], []) || typeof reply.text !== 'string' || reply.text.length > 512) throw invalidReply();
  let row;
  try { row = parseServerJson(Buffer.from(reply.text)); }
  catch { throw invalidReply(); }
  if (!hasFields(row, ['spendFen', 'orders'], []) ||
      ![row.spendFen, row.orders].every(value => Number.isSafeInteger(value) && value >= 0)) throw invalidReply();
  return row;
}

export function experimentResult({point, actual, replies}) {
  if (!comparableLearningResult(point, actual)) throw unsettled();
  if (!point.prediction.sourceHash || !point.prediction.cases || !point.prediction.cards.length) throw changed();
  if (!hasFields(replies, methods, [])) throw invalidReply();
  return Object.fromEntries(methods.map(method => {
    const {spendFen, orders, risk, spendErrorFen, ordersError, loss} = learningForecastError(experimentEstimate(replies[method]), actual);
    return [method, {spendFen, orders, risk, spendErrorFen, ordersError, loss}];
  }));
}

function scoreBlind({point, actual, replies, cases, cards}) {
  if (!comparableBlindResult(point, actual)) throw incomplete();
  if (!point.prediction.sourceHash || !Number.isSafeInteger(cases) || cases < 0 || cases > maxLearningCases ||
      !Number.isSafeInteger(cards) || cards < 0 || cards > 4 || cards && (!cases || !point.prediction.cards.length)) throw changed();
  const groups = ['realtime'];
  if (cases) groups.push('similar');
  if (cards) groups.push('knowledge');
  if (!hasFields(replies, groups, [])) throw invalidReply();
  const estimates = {baseline: point.prediction.baseline};
  for (const name of groups) estimates[name] = experimentEstimate(replies[name]);
  return {version: 2, cases, cards, ...blindScores(actual, estimates)};
}

export function blindResult({point, actual, replies, requests}) {
  if (!requests?.realtime) throw changed();
  const cases = requests.similar ? JSON.parse(requests.similar.input).cases.length : 0;
  const cards = requests.knowledge ? JSON.parse(requests.knowledge.input).cards.length : 0;
  return scoreBlind({point, actual, replies, cases, cards});
}

export function readBlindExperiment(row, point, actual) {
  const result = row?.result;
  if (result?.version !== 2 || !point || !actual || point.binding !== row.binding || point.roomId !== row.roomId ||
      point.id !== row.pointId || !Number.isSafeInteger(row.availableAt) || row.availableAt <= point.at ||
      !Number.isSafeInteger(result.at) || result.at < row.availableAt || row.availableAt > actual.availableAt ||
      typeof result.model !== 'string' || !result.model || !row.replies ||
      [row, actual].some(({availableSequence: seq}) => seq !== undefined && (!Number.isSafeInteger(seq) || seq < 0))) return null;
  const sameTime = row.availableAt === actual.availableAt;
  const revision = (actual.availableSequence ?? 0) - (row.availableSequence ?? 0);
  if (sameTime && revision < 0) return null;
  const {cases, cards, model, at} = result;
  let scores;
  try {
    scores = scoreBlind({point, actual, replies: row.replies, cases, cards});
  } catch (error) {
    if (error.status === 409 || error.status === 502) return null;
    throw error;
  }
  for (const name of ['baseline', ...Object.keys(row.replies)]) {
    if (scores[name].spendFen !== result[name]?.spendFen || scores[name].orders !== result[name]?.orders) return null;
  }
  const updated = {...scores, model, at};
  if (sameTime && !revision && isDeepStrictEqual(result, updated)) return result;
  return {...updated, rescored: true};
}

export function blindExperimentSummary(data) {
  return summarizeBlind(data, readBlindExperiment);
}
