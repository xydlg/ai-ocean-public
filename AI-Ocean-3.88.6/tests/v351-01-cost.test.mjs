import assert from 'node:assert/strict';
import test from 'node:test';
import {verifiedJudgment} from '../orgbravo/src/orgbravo/advice.mjs';
import {agentInsights} from '../orgbravo/src/orgbravo/agent-insights.mjs';
import {agentBaseline, agentOutcome} from '../orgbravo/src/orgbravo/agent-outcome.mjs';
import {analysisInstructions, buildAnalysis} from '../orgbravo/src/orgbravo/client-analysis.mjs';
import {costBand, costPerOrderFen} from '../orgbravo/src/orgbravo/cost-basis.mjs';
import {canForecast, pointContext} from '../orgbravo/src/orgbravo/learning-evidence.mjs';
import {comparisonRequest, operatorReference} from '../orgbravo/src/orgbravo/learning-model.mjs';
import {rankCards, sampleStance, scoreCard, validLearningPoint} from '../orgbravo/src/orgbravo/learning-policy.mjs';
import {predictLearning} from '../orgbravo/src/orgbravo/learning-replay.mjs';
import {costDetails, needsReview, roomCostReadings} from '../orgbravo/src/orgbravo/web/insights.js';

const minute = 60_000, day = 1440 * minute, at = Date.UTC(2026, 11, 18, 3);
const roomId = '361', accountId = '101', accountIds = [accountId], awemeId = 'local351';
const event = {roomId, targetCostFen: 500, targetOrders: 10};
const operation = {action: 'pause', accountId, edition: 'standard'};
const startedAt = at - 10 * minute;

function reading(spendFen, orderCount, time) {
  return {roomId, startedAt, accountIds, awemeId, anchorId: '302', status: 'LIVING', endedAt: null,
    observedAt: time, ordersAt: time, sessionSpendFen: spendFen, orderCount, partial: false,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    spendByAccount: [{accountId, fen: spendFen, at: time}],
    costBasis: {firstAt: time, through: time, spendFen, orderCount, unmatchedSpendFen: 0}};
}

function pointFor(room) {
  const session = {...room, ...event, binding: 'local-binding', product: '', promotion: false,
    complete: true, identified: true, paired: room.costBasis};
  assert.equal(canForecast(session, at), true);
  const point = {...pointContext(session, operation), id: 'new-point', at};
  assert.equal(validLearningPoint(point), true);
  return point;
}

test('旧协议缺少范围、少户或核算未知时，同期消耗和订单不能成为可引用的预测依据', () => {
  const {orderScope, spendScope, spendCoverage, ...legacy} = reading(500, 1, at);
  for (const room of [legacy, ...['unknown', 'incomplete'].map(value => ({...legacy, orderScope, spendScope, spendCoverage: value}))]) {
    const session = {...room, ...event, binding: 'old-binding', product: '', promotion: false,
      complete: true, identified: true, paired: room.costBasis};
    assert.equal(canForecast(session, at), false);
    assert.equal(pointContext(session, operation), null);
    assert.deepEqual([session.orderCount, session.sessionSpendFen], [1, 500]);
  }
});

for (const [spendFen, orders, band, cost, stance] of [
  [0, 0, 'unknown', null, null], [0, 1, 'unknown', null, null], [0, 10, 'unknown', null, null],
  [1, 0, 'zero', null, 'over'], [1000, 2, 'within', 500, 'within'],
  [1001, 2, 'over', 501, 'over'], [2001, 4, 'over', 500, 'over'],
]) {
  test('企业乙同期 ' + spendFen + ' 分 ' + orders + ' 单，预测点、成本展示与后续十分钟窗口均为 ' + band, () => {
    const room = reading(spendFen, orders, at);
    assert.equal(costBand(spendFen, orders, event.targetCostFen), band);
    assert.equal(costPerOrderFen(spendFen, orders), cost);
    const point = pointFor(room);
    assert.equal(point.band, band);
    const prediction = predictLearning({point, samples: [], cards: []});
    assert.equal(prediction.baseline.orders, orders);
    assert.equal(prediction.baseline.spendFen, spendFen);
    assert.equal(sampleStance({...point, mature: true, confounded: false}), stance);
    const baseline = agentBaseline(room, event, at);
    assert.equal(baseline.band, band);
    const end = at + 10 * minute;
    assert.deepEqual(agentOutcome({...event, baseline, receivedAt: at}, reading(2 * spendFen, 2 * orders, end), end),
      {status: band, through: end, spendFen, orders, costPerOrderFen: cost});
    const state = {company: 'orgbravo', version: '2.0', rooms: [room], asOf: at,
      accounts: [{accountId, awemes: [{awemeId}], costAt: at, costFen: spendFen}],
      health: {directoryReady: true, directoryAt: at, ordersEnabled: true}};
    const {costs} = roomCostReadings(state);
    const result = costs.get(roomId);
    assert.equal(result.orderCount, orders);
    assert.equal(result.average, cost === null ? null : '¥' + (cost / 100).toFixed(2));
    assert.equal(needsReview(room, costs), spendFen === 0);
    const analysis = buildAnalysis(state, {roomId, accountIds, goal: '目标实单成本 5.00 元/单，目标出单量 10 单。'}, at);
    assert.deepEqual(analysis.sample.paired, [spendFen, orders, 0]);
    if (!spendFen) {
      assert.match(analysisInstructions, /消耗为零.*成本待核.*放量/u);
      assert.match(analysis.warnings.join('。'), /消耗为零.*成本待核.*禁止放量/u);
      assert.doesNotMatch(analysis.progress, /实单成本/u);
      assert.equal(analysis.costCheck, '');
      assert.match(costDetails(result), /实单成本待核/u);
      assert.match(verifiedJudgment('成本达标，建议放量。', analysis.input), /本机核对.*成本待核.*禁止放量/u);
      assert.equal(analysis.wording('核算消耗为零，不建议放量。'), '核算消耗为零，不建议放量。');
      for (const text of ['实单成本 0 元', '实单成本已达标', '建议小幅放量']) assert.equal(analysis.wording(text), null);
    } else if (!orders) {
      assert.match(analysis.costCheck, /至少还需 1 单/u);
    } else {
      assert.match(analysis.progress, /实单成本约/u);
    }
  });
}

test('仅正消耗的独立样本支持达标，待核成本与伪装达标的零消耗均不可正式引用', () => {
  const context = pointFor(reading(500, 1, at));
  const card = {id: 'test-card', version: 1, origin: 'auto', mode: 'auto', stance: 'within',
    condition: context, createdAt: at - 12 * day, updatedAt: at - 11 * day};
  const samples = Array.from({length: 6}, (_, i) => {
    const from = startedAt - (i + 1) * day;
    return {...context, id: 'prior-' + i, roomId: String(801 + i), startedAt: from, through: from + 10 * minute,
      at: from + 10 * minute, durationMs: 10 * minute, endedAt: from + 30 * minute, availableAt: from + 60 * minute,
      mature: true, confounded: false};
  });
  const cards = rankCards({cards: [card], samples, context, at});
  assert.equal(cards.length, 1);
  assert.equal(cards[0].support, 6);
  assert.equal(scoreCard({card, samples: samples.map(row => ({...row, spendFen: 0})), context, at}).support, 0);
  const request = {action: operation.action, cards, context, forecast: null};
  assert.match(comparisonRequest(request).instructions, /消耗为零.*待核/u);
  const reference = {...cards[0], targetCostFen: event.targetCostFen};
  assert.match(operatorReference(reference), /6 场支持/u);
  for (const orders of [0, 1]) {
    const pending = pointFor(reading(0, orders, at));
    const unknown = {...card, condition: pending};
    const history = samples.map(row => ({...row, band: 'unknown'}));
    assert.equal(scoreCard({card: unknown, samples: history, at}).eligible, false);
    assert.equal(operatorReference({...reference, condition: pending}), '');
    assert.deepEqual(predictLearning({point: pending, samples: history, cards: [unknown]}).cards, []);
    for (const current of [pending, {...pending, band: 'within'}, {...pending, band: 'zero'}]) {
      assert.deepEqual(rankCards({cards: [card, unknown], samples, context: current, at}), []);
      assert.throws(() => comparisonRequest({...request, context: current}));
    }
  }
});

test('中心保留零消耗判断的原始条数，零消耗基线和后续零消耗都不支持成本达标经验', () => {
  const decisions = Array.from({length: 6}, (_, i) => {
    const time = at - (i + 1) * day;
    return {...event, id: 'agent-' + i, roomId: String(500 + i), kind: 'decision', action: 'hold',
      binding: 'local-binding', accountIds, model: 'offline', at: time, receivedAt: time + 1,
      baseline: {stage: 'opening', band: 'within', spendFen: 500, orders: 1, through: time},
      outcome: {status: 'within', through: time + 10 * minute, spendFen: 500, orders: 1, costPerOrderFen: 500}};
  });
  assert.equal(agentInsights(decisions, at).cards.length, 1);
  const unknown = decisions.map(row => ({...row, baseline: {...row.baseline, spendFen: 0}}));
  assert.deepEqual(agentInsights(unknown, at).cards, []);
  const invalid = decisions.map(row => ({...row, outcome: {...row.outcome, spendFen: 0}}));
  const {models, cards} = agentInsights(invalid, at);
  assert.deepEqual(cards, []);
  assert.equal(models[0].decisions, 6);
  assert.equal(models[0].within, 0);
  assert.equal(models[0].evaluated, 0);
});
