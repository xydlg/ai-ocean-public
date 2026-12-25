import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const minute = 60_000, day = 1_440 * minute, start = Date.UTC(2026, 9, 1);
const goal = {targetCostFen: 700, targetOrders: 20, product: '不外发的商品名', promotion: false};
const observe = {action: 'observe', edition: 'room', accountId: null};
const binding = '不外发的账户范围';
const card = {id: '不外发的经验', version: 1, sourceRoomId: '不外发的来源场', createdAt: start, updatedAt: start,
  condition: {...goal, ...observe, binding, stage: 'opening', band: 'within'},
  origin: 'manual', stance: 'within', mode: 'auto', text: '不外发的经验正文'};
const estimate = (spendFen, orders) => ({text: JSON.stringify({spendFen, orders})});
const forecasts = {realtime: estimate(1000, 2), similar: estimate(0, 1), knowledge: estimate(700, 0)};
const entries = [[2400, 6, 12], [1200, 2, 10], [1800, 4, 10], [700, 0, 10], [0, 1, 10]];

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/learning-' + name + '.mjs');
  const {blindEligibility, blindRequests, blindResult, readBlindExperiment, blindExperimentSummary,
    experimentRequests, experimentEligible} = await load('experiment');
  const {pointContext, windowSamples} = await load('evidence');
  const {predictLearning} = await load('replay');
  const {createLearningStore} = await load('store');

  function ledger(windows, cards) {
    const points = [], samples = [];
    for (const [i, [spend, orders, duration, operation = observe, elapsed = 10]] of windows.entries()) {
      const startedAt = start + (i + 1) * day;
      const roomId = '不外发的场次' + i, through = startedAt + elapsed * minute;
      const endedAt = through + duration * minute, at = endedAt + 15 * minute;
      const live = {...(company === 'orgbravo' && {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'}),
        ...goal, binding, roomId, startedAt, status: 'LIVING', mature: false, manual: false,
        evidenceAt: through, paired: {through, spendFen: 1000, orderCount: 2, unmatchedSpendFen: 0}};
      const point = {...pointContext(live, operation), id: '不外发的预测点' + i, at: through};
      point.prediction = predictLearning({point, samples, cards});
      const session = {...live, status: 'END', mature: true, endedAt, evidenceAt: at, orderCount: orders + 2,
        sessionSpendFen: spend + 1000, paired: {through: endedAt, spendFen: spend + 1000, orderCount: orders + 2}};
      const decisions = operation.action === 'observe' ? [] : [{...operation, pointId: point.id,
        kind: 'managed', phase: 'verified', at: through, sentAt: through, receivedAt: through}];
      const [actual] = windowSamples({session, facts: [live, session], points: [point], decisions, at});
      assert.equal(actual.confounded, false);
      points.push(point);
      samples.push(actual);
    }
    return {points, samples, cards, point: points.at(-1), actual: samples.at(-1)};
  }

  function record(data, model, predictions) {
    const {point, actual} = data;
    const requests = blindRequests(data);
    const replies = Object.fromEntries(Object.keys(requests).map(key => [key, predictions[key]]));
    const result = {...blindResult({point, actual, requests, replies}), model, at: actual.availableAt + 1000};
    return {pointId: point.id, binding: point.binding, roomId: point.roomId, availableAt: actual.availableAt,
      replies, result};
  }

  test(company + ' 四组逐层盲测固定同一时点与匿名输入，开播后订正、同场结果和不同账户不能补入参考', () => {
    const data = ledger(entries.slice(0, 4), [card]);
    const {point, samples, points, actual} = data;
    assert.deepEqual([...blindEligibility(data).values()], [
      {cases: 0, cards: 0}, {cases: 1, cards: 0}, {cases: 2, cards: 0}, {cases: 3, cards: 1}]);
    const groups = points.map(point => Object.keys(blindRequests({...data, point})));
    assert.deepEqual(groups, [['realtime'], ['realtime', 'similar'], ['realtime', 'similar'],
      ['realtime', 'similar', 'knowledge']]);
    const requests = blindRequests(data);
    assert.equal(new Set(Object.values(requests).map(row => row.instructions)).size, 1);
    const [current, similar, knowledge] = Object.values(requests).map(row => JSON.parse(row.input));
    assert.deepEqual(current.context, {action: '观察', elapsedSeconds: 600, targetCostFen: 700, targetOrders: 20,
      spendFen: 1000, orders: 2});
    assert.deepEqual([current.cases, current.cards, similar.cards], [[], [], []]);
    assert.deepEqual(similar.cases.map(row => [row.tier, row.spendFen, row.orders]),
      [['exact', 1800, 4], ['exact', 1200, 2], ['exact', 2000, 5]]);
    assert.deepEqual(knowledge, {...similar, cards: [{risk: false, support: 3, against: 0, score: knowledge.cards[0].score}]});
    assert.deepEqual(JSON.parse(experimentRequests(data).knowledge.input).cases, []);
    if (company === 'orgalpha') {
      assert.deepEqual([current.source, current.scope], ['ad', 'room']);
      assert.doesNotMatch(requests.knowledge.instructions, /实单/u);
    }
    const text = JSON.stringify(requests);
    for (const key of ['不外发', String(point.startedAt), point.prediction.inputHash, point.prediction.sourceHash]) {
      assert.equal(text.includes(key), false);
    }
    const cut = point.startedAt;
    const later = {...data, samples: [...samples, {...samples[0], availableAt: cut, orders: 888},
      {...samples[1], id: '同场', roomId: point.roomId, orders: 888},
      {...samples[1], id: '他户', binding: '他户', orders: 888},
      {...actual, availableAt: actual.availableAt + 1, orders: 888}].reverse(),
    cards: [...data.cards, {...card, version: 2, updatedAt: cut, mode: 'paused'}]};
    assert.deepEqual(blindRequests(later), requests);
    const wrong = {...data, samples: [{...samples[0], availableAt: samples[0].availableAt + 1}, ...samples.slice(1)]};
    assert.throws(() => blindRequests(wrong), {status: 409});
    assert.equal(blindEligibility(wrong).get(point.id), null);
    const many = ledger(Array(10).fill(entries[1]), [card]);
    assert.equal(JSON.parse(blindRequests(many).knowledge.input).cases.length, 8);
    assert.equal(JSON.parse(experimentRequests(many).similar.input).cases.length, 6);
  });

  test(company + ' 放宽比例和阶段只增加相似组案例，同向同幅之外的历史不会变成正式经验', () => {
    const budget = (previous, next) => ({action: 'budget', edition: 'standard', accountId: '不外发的户号', previous, next});
    const data = ledger([
      [1500, 4, 10, budget(2000, 2400), 28],
      [1400, 3, 10, budget(1000, 1200), 32],
      [1600, 5, 10, budget(1000, 800), 28],
      [1000, 2, 10, budget(1000, 1200), 28],
    ], []);
    assert.equal(data.point.prediction.cases, 0);
    assert.equal(experimentEligible(data), false);
    const requests = blindRequests(data);
    assert.deepEqual(Object.keys(requests), ['realtime', 'similar']);
    const input = JSON.parse(requests.similar.input);
    assert.deepEqual(input.cases.map(row => [row.tier, row.previousFen, row.nextFen, row.elapsedSeconds]),
      [['ratio', 2000, 2400, 1680], ['stage', 1000, 1200, 1920]]);
    assert.deepEqual(input.cards, []);
    assert.equal(JSON.stringify(requests).includes('不外发'), false);
    const result = record(data, '同一模型', forecasts).result;
    assert.equal(result.knowledge, null);
    assert.equal(result.baseline.spendFen, 1000 * 10 / 28);
  });

  test(company + ' 零消耗、正消耗零单、超目标、未超目标各自计分，冷启动只运行统计和实时组', () => {
    const data = ledger([[0, 1, 10]], []);
    const {point, actual} = data;
    const requests = blindRequests(data);
    assert.equal(experimentEligible(data), false);
    const result = record(data, '模型', {realtime: estimate(0, 1)}).result;
    assert.deepEqual(result.actual, {spendFen: 0, orders: 1, zeroSpend: true, zeroOrders: false, costFen: null, risk: null});
    assert.equal(result.realtime.loss, 0);
    assert.equal(result.realtime.categoryError, 0);
    assert.equal(result.baseline.categoryError, 1);
    assert.equal(result.baseline.costErrorFen, null);
    assert.deepEqual([result.similar, result.knowledge], [null, null]);
    for (const [expected, [spendFen, orders]] of [[0, 1], [800, 0], [900, 1], [700, 1]].entries()) {
      for (const [i, realtime] of [estimate(0, 1), estimate(800, 0), estimate(900, 1), estimate(700, 1)].entries()) {
        const score = blindResult({point, actual: {...actual, spendFen, orders}, requests, replies: {realtime}}).realtime;
        assert.equal(score.categoryError, Number(expected !== i));
        assert.ok(score.loss >= 0 && score.loss <= 1);
        assert.equal(score.costErrorFen === null, expected < 2 || i < 2);
      }
    }
    const zero = record(data, '模型', {realtime: estimate(700, 1)}).result.realtime;
    assert.equal(zero.loss, 2 / 3);
    for (const change of [{manual: true}, {withdrawn: true}, {mature: false}, {confounded: true}, {operator: true},
      {through: actual.through + 1}, {targetCostFen: 701}, {predictionVersion: 2}]) {
      assert.throws(() => blindRequests({...data, samples: [{...actual, ...change}]}), {status: 409});
    }
    for (const replies of [forecasts, {}, {realtime: {text: '{"spendFen":0,"orders":1,"orders":1}'}},
      {realtime: estimate(1, -1)}, {realtime: estimate(0, 1.5)}]) {
      assert.throws(() => blindResult({point, actual, requests, replies}), {status: 502});
    }
  });

  test(company + ' 同模型同场配对，独立核对原窗总成本、十分钟误差及两类零值风险', () => {
    const data = ledger(entries, [card]);
    const experiments = data.points.map((point, i) =>
      record({...data, point, actual: data.samples[i]}, '模型甲', forecasts));
    const another = record(data, '模型乙', forecasts);
    const [a, b] = blindExperimentSummary({...data, experiments: [...experiments, ...experiments, another]});
    assert.deepEqual([a.model, a.rooms, a.count, b.model, b.rooms, b.count], ['模型甲', 5, 5, '模型乙', 1, 1]);
    assert.deepEqual(Object.values(a.methods).map(row => row.count), [5, 5, 4, 2]);
    assert.deepEqual(Object.values(a.comparisons).map(row => row.count), [5, 4, 2, 2]);
    const {baseline, realtime, similar, knowledge} = a.methods;
    assert.deepEqual(realtime.positive, {count: 3, spendFen: 5400, orders: 12, costFen: 450, predictedCostFen: 500,
      comparable: 3, costMaeFen: 250 / 3});
    assert.equal(a.scores.realtime, baseline.loss);
    assert.equal(a.comparisons.realtimeVsBaseline.delta, 0);
    assert.deepEqual(similar.zeroSpend, {count: 1, hits: 1, misses: 0, falseAlarms: 3});
    assert.equal(similar.positive.comparable, 0);
    assert.equal(similar.positive.costMaeFen, null);
    assert.deepEqual(knowledge.zeroSpend, {count: 1, hits: 0, misses: 1, falseAlarms: 0});
    assert.deepEqual(knowledge.zeroOrders, {count: 1, hits: 1, misses: 0, falseAlarms: 1});
    assert.equal(knowledge.positive.costFen, null);
    assert.equal(knowledge.positive.predictedCostFen, null);
    const pair = a.comparisons.knowledgeVsSimilar;
    assert.deepEqual([pair.improved, pair.worse, pair.tied, pair.delta], [1, 1, 0, 0]);
    const [cold] = blindExperimentSummary({...data, experiments: [experiments[0]]});
    assert.equal(cold.comparisons.knowledgeVsSimilar.delta, null);
    assert.equal(cold.scores.knowledge, null);
  });

  test(company + ' 只选不重叠窗口并按场等权，模型内同点同刻有冲突时剔除该点', () => {
    const points = [], samples = [];
    for (const [index, elapsed] of [[0, 10], [0, 15], [0, 20], [1, 10]]) {
      const roomId = '场' + index, startedAt = start + index * day, through = startedAt + elapsed * minute;
      const endedAt = startedAt + 30 * minute, at = endedAt + 15 * minute;
      const fact = {...(company === 'orgbravo' && {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'}),
        roomId, binding, startedAt, ...goal};
      const readings = [10, 15, 20, 25, 30].map(n => ({...fact, evidenceAt: startedAt + n * minute,
        paired: {through: startedAt + n * minute, spendFen: n * 100, orderCount: n / 5}}));
      const point = {...pointContext(readings.find(row => row.paired.through === through), observe),
        id: roomId + '-' + elapsed, at: through};
      point.prediction = predictLearning({point, samples, cards: []});
      const session = {...fact, endedAt, mature: true, sessionSpendFen: 3000, orderCount: 6};
      const [sample] = windowSamples({session, facts: readings, at, points: [point], decisions: []});
      points.push(point);
      samples.push(sample);
    }
    const data = {points, samples, cards: []};
    const records = points.map((point, i) => record({...data, point, actual: samples[i]}, '同一模型',
      i === 0 || i === 2 ? {realtime: estimate(0, 0)} : forecasts));
    const summarize = experiments => blindExperimentSummary({...data, experiments})[0];
    const summary = summarize(records);
    assert.equal(summary.rooms, 2);
    assert.equal(summary.count, 3);
    assert.equal(summary.methods.realtime.loss, 0.5);
    assert.deepEqual(summary.comparisons.realtimeVsBaseline,
      {rooms: 2, count: 3, delta: -0.5, improved: 0, worse: 1, tied: 1});
    assert.deepEqual(summarize([...records, records[1]].reverse()), summary);
    const conflict = record({...data, point: points[3], actual: samples[3]}, '同一模型',
      {...forecasts, realtime: estimate(0, 0)});
    assert.equal(summarize([...records, conflict]).rooms, 1);
    assert.deepEqual(summarize([conflict, ...records]), summarize([...records, conflict]));
    const latest = {...conflict, result: {...conflict.result, at: conflict.result.at + 1}};
    assert.equal(summarize([...records, conflict, latest]).methods.realtime.loss, 1);
    assert.equal(summarize([latest, conflict, ...records]).methods.realtime.loss, 1);
  });

  test(company + ' 本机加密盲测保留原答复，按实测最新修订重算，撤回、冲突及倒序读取均不沿用旧分', t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = createLearningStore({db, scope: '7'.repeat(64)});
    const data = ledger(entries.slice(0, 4), [card]);
    const {point, actual} = data, experiment = record(data, '同一模型', forecasts);
    const revision = {...actual, spendFen: 0, orders: 1, availableSequence: 1};
    store.transaction(() => {
      store.append('point', point.id, point, point.at);
      store.append('sample', point.id, actual, actual.availableAt);
      store.append('experimentV2', point.id, experiment, experiment.result.at);
      store.append('sample', point.id, revision, revision.availableAt);
    });
    const row = store.get('experimentV2', point.id);
    const summary = samples => blindExperimentSummary({points: store.list('point'), experiments: store.list('experimentV2'), samples});
    const samples = store.list('sample', {versions: true});
    assert.deepEqual(summary(samples), summary(samples.toReversed()));
    assert.equal(summary([actual])[0].scores.knowledge, 0);
    assert.equal(summary(samples)[0].scores.knowledge, 1);
    const updated = readBlindExperiment(row, point, revision);
    assert.equal(updated.rescored, true);
    assert.equal(updated.knowledge.spendFen, experiment.result.knowledge.spendFen);
    assert.equal(updated.knowledge.costFen, null);
    assert.equal(updated.knowledge.loss, 1);
    assert.equal(updated.similar.loss, 0);
    assert.equal(readBlindExperiment(row, point, actual), row.result);
    assert.equal(readBlindExperiment({...row, availableSequence: 1}, point, actual), null);
    assert.equal(readBlindExperiment({...row, availableSequence: -1}, point, actual), null);
    assert.equal(readBlindExperiment({...row, pointId: '其他点'}, point, actual), null);
    assert.equal(readBlindExperiment({...row, replies: null}, point, revision), null);
    assert.equal(readBlindExperiment({...row, replies: {realtime: estimate(0, 1)}}, point, revision), null);
    assert.deepEqual(summary([...samples, {...revision, confounded: true, availableAt: revision.availableAt + 1}]), []);
    assert.deepEqual(summary([...samples, {...revision, orders: 8}]), []);
    assert.deepEqual(store.get('experimentV2', point.id), experiment);
  });
}
