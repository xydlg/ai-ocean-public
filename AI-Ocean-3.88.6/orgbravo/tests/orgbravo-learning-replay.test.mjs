import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {validatedCostBasis} from '../src/orgbravo/cost-basis.mjs';
import {pointContext, windowSamples} from '../src/orgbravo/learning-evidence.mjs';
import {createLearningLookup, predictLearning, replayLearning, usableLearningSample} from '../src/orgbravo/learning-replay.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';

const start = Date.UTC(2026, 10, 1);
const day = 86_400_000;
const tenMinutes = 600_000;
const measurement = {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'};
const condition = {binding: 'scope', accountId: null, edition: 'room', action: 'observe', stage: 'steady',
  band: 'within', product: '', promotion: false, targetCostFen: 500, targetOrders: 20};

function point(room, step = 1) {
  const startedAt = start + room * day, through = startedAt + step * tenMinutes;
  return {...condition, id: 'point-' + room + '-' + step, roomId: 'room-' + room, startedAt, through, at: through + 5000,
    spendFen: step * 1000, orders: step * 2};
}

function sample(input, changes = {}) {
  const endedAt = input.startedAt + 6 * tenMinutes;
  return {...input, endedAt, availableAt: endedAt + tenMinutes, mature: true, confounded: false,
    spendFen: 1000, orders: 2, durationMs: tenMinutes, ...changes};
}

function card(stance, changes = {}) {
  return {id: 'c-' + stance, version: 1, createdAt: start, updatedAt: start, origin: 'manual', mode: 'auto',
    sourceRoomId: null, text: '待验证的成本判断', stance, condition, ...changes};
}

test('只外推本场同一截止点的消耗与实单，未核算的新增量不进入预测', () => {
  const p = point(1);
  const accountId = '100000000000000001';
  const room = {roomId: '100000000000000002', anchorId: '100000000000000003', accountIds: [accountId],
    awemeId: 'aweme-test', startedAt: p.startedAt, endedAt: null, observedAt: p.at, status: 'LIVING', partial: false,
    spendByAccount: [{accountId, fen: 9200, at: p.through + 2000}], sessionSpendFen: 9200, orderCount: 21,
    ordersAt: p.through + 1000, costBasis: {firstAt: p.through, through: p.through,
      spendFen: 1000, orderCount: 2, unmatchedSpendFen: 8200}};
  const basis = validatedCostBasis(room, p.at);
  assert.ok(basis);
  const prediction = predictLearning({point: {...p, ...basis, orders: basis.orderCount, sessionSpendFen: room.sessionSpendFen},
    samples: [], cards: []});
  assert.deepEqual(prediction.baseline, {spendFen: 1000, orders: 2, risk: false, fallback: false});
  assert.deepEqual(prediction.similar, {...prediction.baseline, fallback: true});
  assert.deepEqual(prediction.knowledge, prediction.similar);
  assert.equal(prediction.cases, 0);
  assert.deepEqual(prediction.cards, []);
});

test('每个独立历史场仅贡献与当前开播时长最接近的一窗，十二分钟增量折为十分钟', () => {
  const p = point(4);
  const history = [sample(point(1), {spendFen: 2000}), sample(point(1, 2), {spendFen: 9000}),
    sample(point(2), {spendFen: 2400, orders: 6, durationMs: 720_000})];
  const prediction = predictLearning({point: p, samples: history, cards: [card('within')]});
  assert.equal(prediction.cases, 2);
  assert.deepEqual(prediction.similar, {spendFen: 5000 / 3, orders: 3, risk: true, fallback: false});
  assert.deepEqual(prediction.knowledge, {spendFen: 5000 / 3, orders: 4, risk: false, fallback: false});
  assert.deepEqual(prediction.cards, [{id: 'c-within', version: 1, without: {...prediction.similar, fallback: true}}]);
  assert.deepEqual(predictLearning({point: p, samples: [...history.toReversed(), ...history],
    cards: [card('within')]}), prediction);
  const many = Array.from({length: 10}, (_, index) => sample(point(index + 1), {spendFen: 1000 * (index + 1)}));
  const capped = predictLearning({point: point(11), samples: many, cards: []});
  assert.equal(capped.cases, 8);
  assert.equal(capped.similar.spendFen, (1000 + 6500 * 8) / 9);
});

test('调幅读点按原值和新值记录有符号百分点，回读不符、无回读或方向不明的窗口不能用于学习', () => {
  const {startedAt, through, at, id, roomId} = point(1);
  const task = {accountId: '19', edition: 'task', action: 'adjust'};
  const session = {...measurement, ...condition, roomId, startedAt, manual: false, paired: {through, spendFen: 1000, orderCount: 2},
    endedAt: startedAt + 5 * tenMinutes, sessionSpendFen: 5000, orderCount: 9, mature: true};
  const operation = {...task, previous: 33, next: 31};
  const p = {...pointContext(session, operation), id, at};
  assert.equal(p.rateDelta, -2);
  assert.equal(pointContext(session, {...operation, next: 38}).rateDelta, 5);
  for (const changes of [{next: 33}, {previous: null}, {next: 39}, {previous: 4, next: 6},
    {previous: 49, next: 51}, {previous: 2.5}, {next: '32'}, {next: undefined}, {edition: 'standard'}]) {
    assert.equal(pointContext(session, {...operation, ...changes}), null);
  }
  const facts = [{...measurement, binding: p.binding, evidenceAt: at, paired: session.paired},
    {...measurement, binding: p.binding, evidenceAt: through + tenMinutes, paired: {through: through + tenMinutes, spendFen: 2200, orderCount: 5}}];
  const verified = {...operation, pointId: id, phase: 'verified', kind: 'managed', at};
  const read = decisions => windowSamples({session, facts, points: [p], decisions, at: session.endedAt + 900_000})[0];
  assert.equal(usableLearningSample(read([verified])), true);
  for (const rows of [[], [{...verified, phase: 'hold'}], [{...verified, next: 35}], [{...verified, next: 32}],
    [{...verified, action: 'enable'}], [{...verified, previous: null}], [verified, verified]]) {
    assert.equal(read(rows).confounded, true);
  }
});

test('同场相同条件的调幅按方向和幅度分别缓存、冻结和对齐，旧记录不能混入', () => {
  const task = {accountId: '19', edition: 'task', action: 'adjust'};
  const current = {...point(8), ...task};
  const samples = [2, -2, 1, undefined].map((rateDelta, index) =>
    sample({...point(index + 1), ...task, rateDelta}, {spendFen: 1000 * (index + 1)}));
  const cards = samples.map((row, i) => card('within', {id: 'c' + i, condition: {...condition, ...task, rateDelta: row.rateDelta}}));
  const lookup = createLearningLookup({samples, cards});
  assert.equal(lookup(current), null);
  const predictions = [2, -2, 1].map(rateDelta => lookup({...current, rateDelta}).prediction);
  assert.deepEqual(predictions.map(row => row.cases), [1, 1, 1]);
  assert.deepEqual(predictions.map(row => row.similar.spendFen), [1000, 1500, 2000]);
  assert.deepEqual(predictions.map(row => row.cards.map(card => card.id)), [['c0'], ['c1'], ['c2']]);
  assert.equal(new Set(predictions.map(row => row.inputHash)).size, 3);
  const p = {...current, rateDelta: 2, prediction: predictions[0]};
  const actual = sample(p);
  const replay = (input, outcome) => replayLearning({points: [input], samples: [outcome], cards, at: actual.availableAt});
  assert.equal(replay(p, actual).count, 1);
  assert.equal(replay(p, {...actual, rateDelta: -2}).skipped, 1);
  assert.equal(replay({...p, rateDelta: -2}, {...actual, rateDelta: -2}).skipped, 1);
});

test('以开播时刻为界，隔离同场、未来修订、已暂停卡片和条件不匹配的样本', () => {
  const p = point(8);
  const prior = sample(point(1), {spendFen: 2200});
  const original = card('within');
  const expected = predictLearning({point: p, samples: [prior], cards: [original]});
  const revisions = [prior, {...prior, availableAt: p.startedAt, spendFen: 99999},
    {...prior, availableAt: p.at, orders: 1000}, sample(point(2), {roomId: p.roomId}),
    sample(point(3), {availableAt: p.startedAt + 1}), sample(point(8)), sample(point(9))];
  const different = {binding: 'other', accountId: 'another', edition: 'task', action: 'pause', stage: 'late',
    band: 'over', product: '特价款', promotion: true, targetCostFen: 350, targetOrders: 15};
  const mismatches = Object.entries(different).map(([name, value]) =>
    sample(point(4), {id: name, [name]: value, spendFen: 80_000}));
  const cards = [original, {...original, version: 2, mode: 'paused', updatedAt: p.startedAt},
    card('over', {id: 'current', origin: 'auto', sourceRoomId: p.roomId}),
    card('over', {id: 'later', updatedAt: p.startedAt + 1}), card('over', {id: 'another', condition: different}),
    card('over'), card('over', {version: 2, mode: 'paused', updatedAt: p.startedAt - 1})];
  assert.deepEqual(predictLearning({point: p, cards: cards.toReversed(), samples: [...revisions, ...mismatches]}), expected);
  const superseded = {...prior, availableAt: p.startedAt - 1, confounded: true};
  assert.equal(predictLearning({point: p, samples: [superseded, prior], cards}).cases, 0);
  assert.equal(predictLearning({point: p, samples: [prior, {...prior, orders: 500}], cards}).cases, 0);
});

test('候选卡只校准成本方向，最多调整一单，冲突时逐张移除并分别评估', () => {
  const p = point(1);
  const cards = [card('within'), card('over')];
  const prediction = predictLearning({point: p, samples: [], cards});
  assert.equal(prediction.knowledge.orders, 2);
  assert.equal(prediction.cards.find(row => row.id === 'c-within').without.orders, 1);
  assert.equal(prediction.cards.find(row => row.id === 'c-over').without.orders, 2);
  const actual = sample(p, {orders: 1});
  const report = replayLearning({points: [p], samples: [actual], cards, at: actual.availableAt});
  assert.equal(report.utilities.find(row => row.cardId === 'c-within').delta, -4 / 9);
  assert.equal(report.utilities.find(row => row.cardId === 'c-over').delta, 0);
  const extreme = predictLearning({point: {...p, spendFen: 1_000_000, orders: 0}, samples: [], cards: [card('within')]});
  assert.deepEqual(extreme.knowledge, {spendFen: 1_000_000, orders: 1, risk: true, fallback: false});
  const noSpend = predictLearning({point: {...p, spendFen: 0, orders: 0}, samples: [], cards: [card('over')]});
  assert.deepEqual(noSpend.knowledge, {spendFen: 0, orders: 0, risk: false, fallback: false});
});

test('冻结实时影子预测，经本机加密存取后使用原版本，晚到实单只修订标签', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createLearningStore({db, scope: '0'.repeat(64)});
  const p = point(1);
  const prediction = predictLearning({point: p, samples: [], cards: [card('over')]});
  store.transaction(() => store.append('point', p.id, {...p, prediction}, p.at));
  const points = store.list('point', {binding: p.binding});
  const first = sample(p, {orders: 1}), late = {...first, orders: 2, availableAt: first.availableAt + 5};
  const input = {points, samples: [late, first, first], cards: [card('over', {mode: 'archived', version: 2})]};
  const initial = replayLearning({...input, at: first.availableAt});
  assert.equal(initial.count, 1);
  assert.equal(initial.methods.baseline.riskErrors, 1);
  assert.equal(initial.methods.knowledge.loss, 0);
  assert.deepEqual(initial.comparisons.knowledgeVsSimilar, {improved: 1, tied: 0, worsened: 0, delta: 4 / 9});
  assert.deepEqual(initial.utilities, [{cardId: 'c-over', version: 1, roomId: p.roomId,
    availableAt: first.availableAt, delta: 4 / 9}]);
  const revised = replayLearning({...input, at: late.availableAt});
  assert.equal(revised.count, 1);
  assert.equal(revised.methods.knowledge.ordersMae, 1);
  assert.equal(revised.methods.knowledge.riskErrorRate, 1);
  assert.equal(revised.methods.baseline.loss, 0);
  assert.deepEqual(revised.comparisons.knowledgeVsBaseline, {improved: 0, tied: 0, worsened: 1, delta: -4 / 9});
  assert.deepEqual(revised.utilities, [{...initial.utilities[0], availableAt: late.availableAt, delta: -4 / 9}]);
  assert.deepEqual(store.get('point', p.id).prediction, prediction);
});

test('同场零消耗窗口保留单量误差，不能改变有效窗口对经验的效用评分', () => {
  const cards = [card('over')];
  const history = [sample(point(1))];
  const points = [point(2), point(2, 2)].map(p => ({...p, prediction: predictLearning({point: p, samples: history, cards})}));
  const spent = sample(points[0], {orders: 1});
  const noSpend = sample(points[1], {spendFen: 0, orders: 4, availableAt: spent.availableAt + 1});
  const replay = samples => replayLearning({points, cards, samples: [...history, ...samples], at: noSpend.availableAt});
  const mixed = replay([spent, noSpend]);
  assert.equal(mixed.count, 2);
  assert.equal(mixed.methods.baseline.ordersMae, 1.5);
  assert.equal(mixed.covered.count, 1);
  assert.deepEqual(mixed.utilities, replay([spent]).utilities);
  assert.deepEqual(replay([noSpend]).utilities, []);
});

test('成本等于目标时，非整分钟外推和归一化不产生虚假超标', () => {
  const p = point(1);
  const through = p.startedAt + 67_000;
  const predict = spendFen => predictLearning({point: {...p, through, at: through + 1000, spendFen},
    samples: [], cards: []});
  assert.equal(predict(1000).baseline.risk, false);
  assert.equal(predict(1000).similar.risk, false);
  assert.equal(predict(1001).baseline.risk, true);
  assert.equal(predict(999).baseline.risk, false);
});

test('同场多窗口与重复提交只计一次场次胜负，比较平均值对独立场等权', () => {
  const cards = [card('over')];
  const points = [point(1), point(1, 2), point(2)].map(p => ({...p,
    prediction: predictLearning({point: p, samples: [], cards})}));
  const samples = [sample(points[0], {orders: 1}), sample(points[1]), sample(points[2])];
  samples[1].availableAt++;
  const input = {points, samples, cards, at: samples[2].availableAt};
  const report = replayLearning(input);
  assert.deepEqual(replayLearning({...input, points: [...points.toReversed(), ...points], samples: samples.toReversed()}), report);
  assert.equal(report.rooms, 2);
  assert.equal(report.count, 3);
  assert.deepEqual(report.comparisons.knowledgeVsBaseline, {improved: 0, worsened: 1, tied: 1, delta: -2 / 9});
  assert.equal(report.methods.knowledge.ordersMae, 2 / 3);
  assert.equal(report.methods.knowledge.riskErrors, 2);
  assert.deepEqual(report.utilities.map(row => [row.roomId, row.availableAt, row.delta]),
    [[points[0].roomId, samples[1].availableAt, 0], [points[2].roomId, samples[2].availableAt, -4 / 9]]);
});

test('同场密集预测保留逐点误差，重叠窗口不改变同一版本的留出效用', () => {
  const cards = [card('over')];
  const near = point(1, 1.1);
  const points = [point(1), point(1, 2), {...near, orders: 2, spendFen: 1000}].map(p => ({...p,
    prediction: predictLearning({point: p, samples: [], cards})}));
  const samples = [sample(points[0], {orders: 1}), sample(points[1]), sample(points[2], {orders: 1})];
  const report = n => replayLearning({points: points.slice(0, n), samples: samples.slice(0, n),
    cards, at: samples[2].availableAt});
  assert.equal(report(3).count, 3);
  assert.deepEqual(report(3).utilities, report(2).utilities);
});

test('真实核算窗口先等待下播回传，统一评估，决策失败或同期干预时跳过', () => {
  const {startedAt, through, at, id, roomId} = point(1);
  const session = {...measurement, ...condition, roomId, startedAt, manual: false,
    paired: {through, spendFen: 1000, orderCount: 2}, endedAt: startedAt + 5 * tenMinutes,
    sessionSpendFen: 5000, orderCount: 9, mature: true};
  const p = {...pointContext(session, condition), at, id};
  const facts = [{...measurement, binding: p.binding, evidenceAt: at, paired: session.paired},
    {...measurement, binding: p.binding, evidenceAt: through + 720_000, paired: {through: through + 720_000, spendFen: 2200, orderCount: 5}}];
  const points = [p];
  const availableAt = session.endedAt + 900_000;
  const [live] = windowSamples({session: {...session, endedAt: null, mature: false}, facts, points, decisions: [],
    at: through + 730_000});
  const [settled] = windowSamples({session, facts, points, decisions: [], at: availableAt});
  const report = (samples, at) => replayLearning({points, samples, cards: [], at});
  assert.equal(usableLearningSample(live), false);
  assert.equal(usableLearningSample(settled), true);
  const waiting = report([live, settled], availableAt - 1);
  assert.equal(waiting.count, 0);
  assert.equal(waiting.pending, 1);
  assert.equal(waiting.methods.baseline.loss, null);
  const evaluated = report([live, settled], availableAt);
  assert.equal(evaluated.count, 1);
  assert.equal(evaluated.methods.baseline.spendMaeFen, 0);
  assert.equal(evaluated.methods.baseline.ordersMae, 0.5);
  for (const decision of [{pointId: id, phase: 'failed', kind: 'managed', action: 'pause', at},
    {pointId: 'other', phase: 'verified', kind: 'managed', action: 'enable', at: at + 1}]) {
    const invalidated = windowSamples({session, facts, points, decisions: [decision], at: availableAt + 1});
    const skipped = report([settled, ...invalidated], availableAt + 1);
    assert.equal(skipped.count, 0);
    assert.equal(skipped.skipped, 1);
    assert.deepEqual(skipped.utilities, []);
  }
});

test('标签时间、同一核算点、预测版本及完整性逐项核实，拒绝用新版本补写失效预测', () => {
  const p = point(1);
  const actual = sample(p);
  const prediction = predictLearning({point: p, samples: [], cards: [card('over')]});
  const run = (overrides, sampleOverrides) => replayLearning({points: [{...p, prediction, ...overrides}],
    samples: [{...actual, ...sampleOverrides}], cards: [card('within')], at: actual.availableAt});
  for (const change of [{durationMs: tenMinutes - 1}, {durationMs: 720_001}, {endedAt: p.through + tenMinutes - 1},
    {endedAt: actual.availableAt + 1}, {through: p.through - 1}, {at: p.at + 1}, {targetOrders: 21},
    {spendFen: null}, {orders: -1}, {confounded: null}, {predictionVersion: 2}]) {
    const report = run({}, change);
    assert.equal(report.skipped, 1, JSON.stringify(change));
    assert.equal(report.count, 0);
    assert.deepEqual(report.utilities, []);
  }
  for (const change of [{spendFen: 999}, {prediction: {...prediction, version: 2}},
    {prediction: {...prediction, cards: [{id: 'c', version: 1}]}}]) {
    assert.equal(run(change, {}).skipped, 1);
  }
  assert.equal(predictLearning({point: {...p, targetCostFen: 0}, samples: [], cards: []}).baseline, null);
  assert.equal(run({}, {spendFen: 0, orders: 0}).count, 1);
  assert.equal(run({}, {spendFen: 1000, orders: 0}).methods.baseline.riskErrors, 1);
});

test('无冻结记录的历史盲测逐场滚动，第二场开播后才可见的结果最早进入第三场', () => {
  const points = [point(1), point(2), point(3)];
  const samples = [sample(points[0], {spendFen: 2000, orders: 4, availableAt: points[1].startedAt + 1}),
    sample(points[1], {spendFen: 3000, orders: 6}), sample(points[2], {spendFen: 2000, orders: 4})];
  const input = {points, samples, cards: [], at: samples[2].availableAt};
  const report = replayLearning({...input, points: points.toReversed(), samples: samples.toReversed()});
  assert.deepEqual(replayLearning(input), report);
  assert.equal(report.count, 3);
  assert.equal(report.methods.similar.fallbacks, 2);
  assert.equal(report.methods.similar.spendMaeFen, 1000);
  assert.equal(report.methods.similar.ordersMae, 2);
  assert.equal(report.comparisons.similarVsBaseline.improved, 1);
  assert.equal(report.comparisons.similarVsBaseline.tied, 2);
  assert.equal(report.covered.rooms, 0);
  assert.equal(report.covered.comparisons.knowledgeVsBaseline.delta, null);
  const influenced = replayLearning({...input, cards: [card('over')]});
  assert.equal(influenced.covered.rooms, 1);
  assert.equal(influenced.covered.count, 1);
  assert.equal(influenced.covered.comparisons.similarVsBaseline.improved, 1);
  assert.equal(influenced.covered.comparisons.similarVsBaseline.tied, 0);
  assert.equal(replayLearning({...input, at: points[1].startedAt}).pending, 1);
});

test('批量回放在乱序、有效期、目标、窗口与证据归属变化时逐点等同于当时独立查询', () => {
  const first = sample(point(1), {spendFen: 980});
  const moved = {...first, availableAt: point(5).startedAt, product: '另一商品'};
  const revived = {...first, availableAt: point(7).startedAt, spendFen: 1190};
  const conflict = {...first, availableAt: point(9).startedAt};
  const shifted = point(2);
  const overlap = sample({...shifted, id: '重复窗口', through: shifted.through + 1, at: shifted.at + 1}, {orders: 0});
  const samples = [first, moved, revived, conflict, {...conflict, orders: 0}, {...first, binding: '其他主播'},
    sample(shifted), overlap, sample(point(2, 2), {spendFen: 980}), sample(point(3), {durationMs: 720_000}),
    sample(point(4), {durationMs: 720_001}), sample(point(5)), sample(point(6)), sample(point(7)),
    {...first, availableAt: point(11).startedAt, confounded: true}];
  const cards = [card('within'), card('within', {version: 2, updatedAt: point(12).startedAt, mode: 'paused'})];
  const data = {samples: samples.toReversed(), cards};
  const lookup = createLearningLookup({...data, indexed: true});
  const check = current => {
    const expected = createLearningLookup(data)(current);
    const actual = lookup(current);
    assert.deepEqual(actual.prediction, expected.prediction);
    assert.deepEqual(actual.cases, expected.cases);
    assert.deepEqual(actual.verifiedCards([]), expected.verifiedCards([]));
    return actual;
  };
  assert.equal(check(point(5)).cases.length, 3);
  assert.equal(check(point(6)).cases.some(row => row.roomId === first.roomId), false);
  assert.deepEqual(check({...point(6), product: moved.product}).cases, [moved]);
  assert.deepEqual(check({...point(6), binding: '其他主播'}).cases, [{...first, binding: '其他主播'}]);
  assert.ok(check(point(8)).cases.includes(revived));
  assert.ok(check({...point(8), targetCostFen: 600}).cases.includes(revived));
  assert.equal(check(point(10)).cases.some(row => row.roomId === first.roomId), false);
  assert.equal(check(point(12)).prediction.cards[0].version, 1);
  assert.deepEqual(check(point(13)).prediction.cards, []);
  assert.deepEqual(check(point(2)).cases, [first]);
  check(point(8));
});

test('同一预测点或同一版卡片出现相互矛盾的记录时不按传入顺序裁决', () => {
  const p = point(1);
  const points = [p, {...p, orders: 1}];
  const samples = [sample(p)];
  const cards = [card('over'), card('over', {mode: 'paused'})];
  const report = replayLearning({points, samples, cards, at: samples[0].availableAt});
  assert.equal(report.skipped, 1);
  assert.equal(report.count, 0);
  assert.deepEqual(replayLearning({points: points.toReversed(), samples, cards, at: samples[0].availableAt}), report);
  const prediction = predictLearning({point: p, samples, cards});
  assert.equal(prediction.cards.length, 0);
  assert.deepEqual(predictLearning({point: p, samples, cards: cards.toReversed()}), prediction);
  assert.equal(predictLearning({point: p, samples, cards: [...cards, card('over', {version: 2})]}).cards.length, 1);
});
