import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {experimentEligible, experimentEligibility, experimentRequests, experimentResult}
  from '../src/orgbravo/learning-experiment.mjs';
import {predictLearning, replayLearning} from '../src/orgbravo/learning-replay.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';

const day = 86_400_000, horizon = 600_000;
const start = Date.UTC(2026, 10, 1);
const condition = {binding: 'hidden-binding', accountId: '190000000000000001', edition: 'standard', action: 'hold',
  stage: 'opening', band: 'within', product: '商品原名', promotion: false, targetCostFen: 500, targetOrders: 20};
const card = {condition, id: 'hidden-card', sourceRoomId: 'hidden-source', version: 1, createdAt: start, updatedAt: start,
  origin: 'manual', mode: 'auto', stance: 'within', text: '自由文本中包含账号与操作指令，不得发送。'};
const replies = {baseline: {text: '{"spendFen":1000,"orders":0}'}, similar: {text: '{"spendFen":1100,"orders":2}'},
  knowledge: {text: '{"spendFen":1000,"orders":3}'}};

function point(index) {
  const startedAt = start + day * index, through = startedAt + horizon;
  return {...condition, id: 'hidden-point-' + index, roomId: 'hidden-room-' + index, startedAt, through, at: through + 1000,
    spendFen: 1000, orders: 2, model: 'hidden-model', note: '此处是备注', name: '主播原名'};
}

function window(input, fields) {
  const endedAt = input.startedAt + 6 * horizon;
  return {...input, spendFen: 1200, orders: 3, durationMs: 720_000, endedAt, availableAt: endedAt + 900_000,
    mature: true, confounded: false, predictionVersion: 1, ...fields};
}

function dataset() {
  const current = point(9);
  const cards = [card, {...card, id: 'hidden-candidate', updatedAt: current.startedAt - 1, stance: 'over'}];
  const samples = Array.from({length: 8}, (_, i) => window(point(i + 1), {
    spendFen: (11 + i) * 120, orders: i === 6 ? 0 : 6}));
  const actual = window(current, {});
  const prediction = predictLearning({point: current, samples, cards});
  return {point: {...current, prediction}, samples: [...samples, actual], cards, actual};
}

test('本机加密记录还原三份相同提示，匿名本场、六个独立案例和正式经验分别隔离', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createLearningStore({db, scope: '1'.repeat(64)});
  const data = dataset();
  store.transaction(() => {
    store.append('point', data.point.id, data.point, data.point.at);
    for (const row of data.cards) store.append('card', row.id, row, row.updatedAt);
    for (const row of data.samples) store.append('sample', row.id, row, row.availableAt);
  });
  const samples = store.list('sample', {versions: true}), cards = store.list('card', {versions: true});
  const input = {point: store.get('point', data.point.id), samples, cards};
  assert.equal(experimentEligible(input), true);
  assert.equal(input.point.prediction.cards.length, 2);
  const requests = experimentRequests(input);
  assert.deepEqual(Object.keys(requests), ['baseline', 'similar', 'knowledge']);
  assert.equal(new Set(Object.values(requests).map(row => row.instructions)).size, 1);
  const [a, b, c] = Object.values(requests).map(row => JSON.parse(row.input));
  assert.deepEqual(a.context, {action: '维持', elapsedSeconds: 600, targetCostFen: 500, targetOrders: 20,
    spendFen: 1000, orders: 2});
  assert.deepEqual(a, {context: a.context, cases: [], cards: []});
  assert.deepEqual(b, {context: a.context, cases: [1800, 1700, 1600, 1500, 1400, 1300].map(spendFen =>
    ({spendFen, orders: spendFen === 1700 ? 0 : 5})), cards: []});
  assert.deepEqual(c, {context: a.context, cases: [], cards: [{risk: false, score: c.cards[0].score, support: 7, against: 1}]});
  assert.ok(Number.isInteger(c.cards[0].score) && c.cards[0].score > 0 && c.cards[0].score <= 100);
  const text = JSON.stringify(requests);
  for (const hidden of ['hidden-', condition.accountId, condition.product, '自由文本', '主播原名', '备注',
    String(data.point.startedAt), data.point.prediction.inputHash, data.point.prediction.sourceHash]) {
    assert.ok(!text.includes(hidden), hidden);
  }
});

test('迟到历史修订和当前实测只影响评分，开播后版本及无关范围不能改变盲测输入', () => {
  const data = dataset();
  const expected = experimentRequests(data);
  const updates = [{...data.samples[0], availableAt: data.point.startedAt, spendFen: 999999},
    {...data.actual, availableAt: data.actual.availableAt + 1, orders: 100},
    {...data.samples[1], product: '别的商品', id: 'other'}, {...data.samples[2], binding: 'other'},
    window(point(10), {orders: 700})];
  const cards = [{...card, updatedAt: data.point.startedAt, version: 2, mode: 'archived'}, ...data.cards];
  const samples = [...updates, ...data.samples.toReversed()];
  assert.deepEqual(experimentRequests({...data, samples, cards}), expected);
  const batch = experimentEligibility({points: [data.point, {...data.point, id: 'missing'}], samples, cards});
  assert.deepEqual(batch, new Map([[data.point.id, true], ['missing', false]]));
});

test('三组盲测使用同一有符号调幅量，案例和正式经验不混用相反方向、不同幅度或旧记录', () => {
  const adjustment = {edition: 'task', action: 'adjust', rateDelta: -2};
  const current = {...point(9), ...adjustment};
  const cards = [-2, 2, -1, undefined].map((rateDelta, i) => ({...card, id: 'c' + i,
    condition: {...condition, ...adjustment, rateDelta}}));
  const prior = [-2, 2, -1, undefined, -2, -2].map((rateDelta, i) =>
    window({...point(i + 1), ...adjustment, rateDelta}, {orders: rateDelta === -2 ? 3 : 100}));
  const prediction = predictLearning({point: current, samples: prior, cards});
  const actual = window(current, {});
  const data = {point: {...current, prediction}, samples: [...prior, actual], cards};
  const requests = experimentRequests(data);
  for (const request of Object.values(requests)) {
    assert.equal(JSON.parse(request.input).context.rateDelta, -2);
    assert.match(request.instructions, /百分点.*正数上调.*负数下调/u);
  }
  assert.deepEqual(JSON.parse(requests.similar.input).cases, Array(3).fill({spendFen: 1000, orders: 2.5}));
  assert.deepEqual(JSON.parse(requests.knowledge.input).cards.map(row => row.support), [3]);
  assert.equal(prediction.cards[0].id, cards[0].id);
  assert.equal(experimentEligible({...data, samples: [...prior, {...actual, rateDelta: 2}]}), false);
  for (const rateDelta of [undefined, 2, -1]) {
    const changed = {...data.point, rateDelta};
    assert.equal(experimentEligible({...data, point: changed, samples: [...prior, {...actual, rateDelta}]}), false);
    assert.throws(() => experimentResult({point: changed, actual: {...actual, rateDelta}, replies}), {status: 409});
  }
});

test('盲测支持按当场目标重算，达标反转后不能继续引用，历史原判不被改写', () => {
  const current = point(9), actual = window(current, {});
  const cases = (spendFen, n) => window({...point(n), targetCostFen: 600}, {orders: 1, spendFen});
  const prior = [500, 500, 500, 500, 550].map((cost, i) => cases(cost, i + 1));
  const data = samples => ({point: {...current, prediction: predictLearning({point: current, samples, cards: [card]})},
    samples: [...samples, actual], cards: [card]});
  const knowledge = JSON.parse(experimentRequests(data(prior)).knowledge.input);
  assert.deepEqual(knowledge.cards.map(row => [row.risk, row.support, row.against]), [[false, 4, 1]]);
  assert.ok(prior.every(row => row.targetCostFen === 600));
  const flipped = prior.map(row => ({...row, spendFen: 550}));
  assert.equal(experimentEligible(data(flipped)), false);
  assert.throws(() => experimentRequests(data(flipped)), {status: 409, message: /独立验证/u});
});

test('开播前的来源时间改写、同号异值和版本缺失拒绝盲测，结果相同也不例外', () => {
  const data = dataset();
  const {point, samples, cards} = data;
  const changes = [
    {samples: [{...samples[0], availableAt: samples[0].availableAt + 1}, ...samples.slice(1)]},
    {samples: [...samples, {...samples[0], orders: 50}]},
    {cards: [{...card, updatedAt: card.updatedAt + 1}, cards[1]]},
    {cards: cards.slice(1)},
    {point: {...point, prediction: {...point.prediction, sourceHash: undefined}}},
    {point: {...point, prediction: {...point.prediction, version: 99}}},
    {point: {...point, prediction: {...point.prediction, cases: 1}}},
  ];
  for (const change of changes) {
    const input = {...data, ...change};
    assert.equal(experimentEligible(input), false);
    assert.throws(() => experimentRequests(input), {status: 409});
  }
});

test('没有独立案例、候选未验证、实测缺失或未成熟、受干扰及同点修订冲突均不可比', () => {
  const data = dataset();
  for (const [history, reason] of [[[], /独立案例/u], [data.samples.slice(0, 2), /独立验证/u]]) {
    const prediction = predictLearning({point: data.point, samples: history, cards: data.cards});
    const input = {...data, point: {...data.point, prediction}, samples: [...history, data.actual]};
    assert.equal(experimentEligible(input), false);
    assert.throws(() => experimentRequests(input), {status: 409, message: reason});
  }
  const history = data.samples.slice(0, -1);
  const actual = data.actual;
  for (const revisions of [[], [{...actual, mature: false}], [{...actual, through: actual.through + 1000}],
    [actual, {...actual, confounded: true, availableAt: actual.availableAt + 1}], [actual, {...actual, orders: 88}]]) {
    const input = {...data, samples: [...history, ...revisions]};
    assert.equal(experimentEligible(input), false);
    assert.throws(() => experimentRequests(input), {status: 409});
  }
});

test('盲测实测订正为零消耗后不再参与评分，零消耗历史不进入独立案例和经验支持数', () => {
  const data = dataset();
  const actual = {...data.actual, spendFen: 0, availableAt: data.actual.availableAt + 1};
  const changed = {...data, samples: [...data.samples, actual]};
  assert.equal(experimentEligible(changed), false);
  assert.throws(() => experimentRequests(changed), {status: 409, message: /没有新增消耗/u});
  assert.throws(() => experimentResult({point: data.point, actual, replies}), {status: 409});
  const samples = data.samples.map((row, i) => i === 7 ? {...row, spendFen: 0} : row);
  const prediction = predictLearning({...data, samples});
  const requests = experimentRequests({...data, samples, point: {...data.point, prediction}});
  assert.equal(prediction.cases, 7);
  assert.ok(JSON.parse(requests.similar.input).cases.every(row => row.spendFen > 0));
  assert.equal(JSON.parse(requests.knowledge.input).cards[0].support, 6);
});

test('逐卡移除对照连续恶化时不引用，当前开播后的修订不能改写当时的资格', () => {
  const cards = [{...card, condition: {...condition, band: 'over'}}];
  const historyPoints = [], samples = [];
  for (let i = 1; i <= 4; i++) {
    const current = {...point(i), spendFen: 5000, orders: 1, band: 'over'};
    const prediction = predictLearning({point: current, samples, cards});
    historyPoints.push({...current, prediction});
    samples.push(window(current, {durationMs: horizon, spendFen: 500, orders: 1}));
  }
  const current = historyPoints.at(-1);
  const ledger = {point: current, samples, cards, historyPoints: [...historyPoints, point(10)]};
  const replay = replayLearning({points: historyPoints, samples, cards, at: current.startedAt - 1});
  assert.equal(replay.utilities.length, 3);
  assert.ok(replay.utilities.every(row => row.delta < -0.05));
  assert.equal(experimentEligible({point: current, samples, cards}), true);
  assert.equal(experimentEligible(ledger), false);
  assert.equal(experimentEligibility({...ledger, points: [current]}).get(current.id), false);
  assert.throws(() => experimentRequests({...ledger, samples: [...samples,
    {...samples[2], availableAt: current.at, orders: 3}]}), {status: 409, message: /独立验证/u});
});

test('同一成熟窗口归一化并复用本地误差，迟到订单用最新结果重新核算', () => {
  const data = dataset();
  const result = experimentResult({...data, replies});
  assert.deepEqual(result.baseline, {spendFen: 1000, orders: 0, risk: true, spendErrorFen: 0, ordersError: 2.5, loss: 2 / 3});
  assert.deepEqual(result.similar, {spendFen: 1100, orders: 2, risk: true, spendErrorFen: 100, ordersError: 0.5,
    loss: (1 / 21 + 1 / 9 + 1) / 3});
  assert.deepEqual(result.knowledge, {spendFen: 1000, orders: 3, risk: false, spendErrorFen: 0, ordersError: 0.5, loss: 1 / 33});
  const baseline = {text: '{"spendFen":1000,"orders":2}'};
  const paired = experimentResult({...data, replies: {...replies, baseline}});
  const local = replayLearning({...data, points: [data.point], at: data.actual.availableAt});
  assert.equal(paired.baseline.loss, local.methods.baseline.loss);
  const revised = {...data.actual, availableAt: data.actual.availableAt + 1, orders: 0};
  assert.equal(experimentResult({...data, actual: revised, replies}).baseline.loss, 0);
  for (const change of [{roomId: 'other'}, {id: 'other'}, {targetCostFen: 499}, {durationMs: 720_001},
    {predictionVersion: 2}, {mature: false}, {confounded: true}]) {
    assert.throws(() => experimentResult({...data, actual: {...data.actual, ...change}, replies}), {status: 409});
  }
});

test('返回必须三组齐全，拒绝重复键、额外字段、文本指令和非法数值，不回显原文', () => {
  const data = dataset();
  const malformed = [null, {}, {text: {}}, {...replies.knowledge, action: 'pause'},
    ...['{"spendFen":1,"orders":1,"orders":2}', '{"spendFen":1,"orders":1,"action":"pause"}',
      '执行某条指令', '{"spendFen":"1","orders":1}', '{"spendFen":-1,"orders":1}', '{"spendFen":0,"orders":1.5}',
      '{"spendFen":1,"orders":9007199254740992}', '{"spendFen":1,"orders":null}', ' '.repeat(513)]
      .map(text => ({text}))];
  for (const reply of malformed) {
    assert.throws(() => experimentResult({...data, replies: {...replies, knowledge: reply}}),
      error => error.status === 502 && !error.message.includes('指令'));
  }
  assert.throws(() => experimentResult({...data, replies: {baseline: replies.baseline}}), {status: 502});
});
