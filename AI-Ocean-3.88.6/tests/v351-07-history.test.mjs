import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {createLearning} from '../orgbravo/src/orgbravo/learning.mjs';
import {deriveCards, scoredCards} from '../orgbravo/src/orgbravo/learning-cards.mjs';
import {learningDirectory, learningFact, pointContext, windowSamples} from '../orgbravo/src/orgbravo/learning-evidence.mjs';
import {experimentRequests, experimentResult} from '../orgbravo/src/orgbravo/learning-experiment.mjs';
import {operatorEvidence} from '../orgbravo/src/orgbravo/learning-operator-windows.mjs';
import {operatorSamples} from '../orgbravo/src/orgbravo/learning-operators.mjs';
import {createLearningLookup, predictLearning} from '../orgbravo/src/orgbravo/learning-replay.mjs';
import {createLearningStore} from '../orgbravo/src/orgbravo/learning-store.mjs';

const minute = 60_000, day = minute * 1440, start = Date.UTC(2026, 10, 1);
const accountId = '87101', accountIds = [accountId], awemeId = '历史验证甲', scope = 'e'.repeat(64);
const goal = {targetCostFen: 1100, targetOrders: 10};
const labels = {...goal, product: '', promotion: false, manual: false, accountId: null, note: ''};
const observe = {action: 'observe', accountId: null, edition: 'room'};
const signal = new AbortController().signal;

function snapshot(asOf, rooms) {
  return {company: 'orgbravo', version: '2.0', asOf, rooms, controlAccountIds: accountIds,
    health: {ordersEnabled: true, directoryReady: true, directoryAt: asOf}, accounts: [{accountId, awemes: [{awemeId}]}]};
}

function reading(n, elapsed, sessionSpendFen, orderCount, end, at) {
  const startedAt = start + n * day;
  const time = at ?? startedAt + elapsed * minute, endedAt = end ? startedAt + end * minute : null;
  const through = endedAt ?? time;
  return {roomId: String(87000 + n), anchorId: '87102', awemeId, learningKey: 'b'.repeat(64), accountIds,
    startedAt, endedAt, observedAt: time, ordersAt: time, status: end ? 'END' : 'LIVING', partial: false,
    sessionSpendFen, orderCount, spendByAccount: [{accountId, at: time, fen: sessionSpendFen}],
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    costBasis: {firstAt: through, through, spendFen: sessionSpendFen, orderCount, unmatchedSpendFen: 0}};
}

function notebook(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createLearningStore({db, scope});
  let view, service;
  const history = () => ({points: store.list('point'), cards: store.list('card', {versions: true}),
    samples: store.list('sample', {versions: true})});
  function open() {
    service = createLearning({db, scope, now: () => view.asOf, demo: false});
  }
  function ingest(value) {
    view = value;
    service.observe(view);
  }
  const request = body => service.request(body, {view, signal});
  function saveFacts(rooms) {
    const facts = [];
    for (const room of rooms) {
      const at = room.observedAt;
      const directory = learningDirectory(snapshot(at, [room]), at);
      const fact = learningFact({room, previous: facts.at(-1), digest: store.digest, directory, at});
      assert.equal(fact?.complete, true);
      facts.push(fact);
      store.append('session', room.roomId, fact, at);
    }
    const {binding, roomId, evidenceAt: updatedAt} = facts[0];
    const annotation = {...labels, roomId, binding, updatedAt};
    store.append('annotation', roomId, annotation, updatedAt);
    return {facts, session: {...facts.at(-1), ...annotation}, at: facts.at(-1).evidenceAt};
  }
  function seed(n, preSpend, extraSpend, extraOrders) {
    return store.transaction(() => {
      const data = saveFacts([reading(n, 5, preSpend, 1), reading(n, 30, preSpend + extraSpend, 1 + extraOrders, 15)]);
      const {facts, session, at} = data;
      const point = {...pointContext({...facts[0], ...labels}, observe), band: 'within', at: facts[0].evidenceAt, id: randomUUID()};
      point.prediction = predictLearning({point, ...history()});
      store.append('point', point.id, point, point.at);
      const [actual] = windowSamples({...data, decisions: [], points: [point]});
      assert.equal(actual.confounded, false);
      store.append('sample', point.id, actual, at);
      deriveCards({store, session, samples: [actual], at});
      return {...data, point, actual};
    });
  }
  function seedOperator(n, preSpend) {
    return store.transaction(() => {
      const {facts, session, at} = saveFacts([reading(n, 5, preSpend, 1), reading(n, 15, preSpend, 2),
        reading(n, 17, 1100, 3), reading(n, 28, 6100, 5), reading(n, 55, 8500, 7, 40)]);
      const {roomId, binding, startedAt, endedAt, sessionSpendFen, orderCount} = session;
      const when = startedAt + 16 * minute;
      const event = {id: 'adjust-' + n, roomId, accountId, targetId: '87104', action: 'bid', source: 'platform',
        edition: 'marketing', at: when, until: when + 1000, previous: 38000, next: 36000};
      const evidence = {roomId, binding, asOf: at, receipt: [startedAt, endedAt, sessionSpendFen, orderCount, true, 0],
        ...operatorEvidence({session, facts, events: [event], complete: true, interference: [], at})};
      assert.equal(evidence.windows[0].status, 'ready');
      assert.equal(evidence.windows[0].before.spendFen, 0);
      assert.equal(evidence.windows[0].spendFen, preSpend);
      store.append('operator', roomId, evidence, at);
      const [sample] = operatorSamples({store, session, evidence, at});
      const actual = {...sample, band: 'within'};
      store.append('sample', actual.id, actual, at);
      deriveCards({store, session, samples: [actual], at, coverage: 'complete'});
      return {session, actual, evidence};
    });
  }
  function migrate(at) {
    if (!store.get('migration', 'executionWindows')) {
      store.transaction(() => store.append('migration', 'executionWindows', {at}, at));
    }
    open();
    ingest(snapshot(at, []));
  }
  open();
  return {store, history, saveFacts, seed, seedOperator, ingest, migrate, request, get service() {return service;}};
}

test('零消耗零单起步后有消耗的实测可留候选，补单翻转时保留原预测和旧卡，待核条件不投票或引用', async t => {
  const f = notebook(t), {store} = f;
  function observe(room) {
    f.ingest(snapshot(room.observedAt, [room]));
    if (!room.endedAt) assert.equal(f.service.inheritGoal(room, goal), true);
  }
  observe(reading(0, 5, 0, 0));
  const [point] = store.list('point');
  assert.deepEqual([point.band, point.spendFen, point.orders], ['unknown', 0, 0]);
  observe(reading(0, 15, 1600, 0, 15));
  assert.deepEqual(store.list('card'), []);
  observe(reading(0, 30, 1600, 0, 15));
  const [original] = store.list('card');
  assert.ok(original);
  assert.deepEqual([original.condition.band, original.stance], ['unknown', 'over']);
  assert.match(original.text, /累计.*待核.*没有实单/u);
  observe(reading(0, 37, 1600, 2, 15));
  assert.deepEqual(store.get('point', point.id), point);
  assert.deepEqual(store.list('card', {id: original.id, versions: true})[1], original);
  assert.deepEqual(store.list('sample', {id: point.id, versions: true}).map(row => [row.band, row.orders, row.mature]),
    [['unknown', 2, true], ['unknown', 0, true], ['unknown', 0, false]]);
  for (let n = 1; n <= 4; n++) {
    observe(reading(n, 5, 0, 0));
    observe(reading(n, 30, 1600, 2, 15));
  }
  const {cards} = await f.request({action: 'overview'});
  assert.equal(cards.length, 2);
  const prior = cards.find(row => row.id === original.id), current = cards.find(row => row.stance === 'within');
  assert.deepEqual([prior.status, prior.sourceInvalid, prior.eligible], ['paused', true, false]);
  assert.deepEqual([current.status, current.condition.band, current.support, current.eligible], ['candidate', 'unknown', 0, false]);
  assert.doesNotMatch(current.text, /没有实单|undefined/u);
  assert.ok(store.list('point').every(row => row.prediction.cards.length === 0));
  const {contributions} = await f.request({action: 'detail', roomId: point.roomId});
  const source = contributions.find(row => row.id === current.id);
  assert.deepEqual(source.evidence.map(row => [row.id, row.spendFen, row.orders]), [[point.id, 1600, 2]]);
});

test('零消耗已有实单和后续没有新增消耗的窗口都不能生成待核候选', async t => {
  const f = notebook(t);
  for (const [n, beforeOrders, spend, orders] of [[0, 1, 1600, 3], [1, 0, 0, 2], [2, 1, 1600, 1]]) {
    const live = reading(n, 5, 0, beforeOrders);
    f.ingest(snapshot(live.observedAt, [live]));
    assert.ok(f.service.inheritGoal(live, goal));
    const end = reading(n, 30, spend, orders, 15);
    f.ingest(snapshot(end.observedAt, [end]));
    const [sample] = f.store.list('sample', {roomId: live.roomId});
    assert.deepEqual([sample.band, sample.spendFen, sample.orders], ['unknown', spend, orders - beforeOrders]);
    assert.deepEqual((await f.request({action: 'overview'})).cards, []);
  }
});

test('同场多个待核前态只按各自冻结点提取来源，零消耗有单窗口不混入候选或来源明细', async t => {
  const f = notebook(t), {store} = f;
  const {session, points} = store.transaction(() => {
    const data = f.saveFacts([reading(0, 5, 0, 0), reading(0, 6, 0, 1), reading(0, 15, 1600, 2),
      reading(0, 31, 3200, 2, 16)]);
    const points = data.facts.slice(0, 2).map(row => {
      const point = {...pointContext({...row, ...labels}, observe), id: randomUUID(), at: row.evidenceAt};
      return store.append('point', point.id, point, point.at);
    });
    const samples = windowSamples({...data, points, decisions: []});
    assert.deepEqual(samples.map(row => [row.band, row.confounded, row.spendFen, row.orders]),
      [['unknown', false, 1600, 2], ['unknown', false, 3200, 1]]);
    for (const row of samples) store.append('sample', row.id, row, data.at);
    deriveCards({store, session: data.session, samples, at: data.at});
    return {session: data.session, points};
  });
  f.migrate(start + day);
  const {cards} = await f.request({action: 'overview'});
  assert.deepEqual(cards.map(row => [row.stance, row.eligible]), [['within', false]]);
  const {contributions} = await f.request({action: 'detail', roomId: session.roomId});
  assert.deepEqual(contributions[0].evidence.map(row => row.id), [points[0].id]);
});

test('旧库零消耗有单的来源按冻结点撤回，原始预测和后来的盲测依据不变，重算与重启不重复写入', async t => {
  const f = notebook(t), {store} = f;
  const old = f.seed(0, 0, 5000, 2);
  const original = store.list('card')[0];
  let latest;
  for (let n = 1; n <= 4; n++) latest = f.seed(n, 1000, 5000, 2);
  const {point, actual, session} = latest;
  const requests = experimentRequests({...f.history(), point});
  const replies = Object.fromEntries(Object.keys(requests).map(key =>
    [key, {text: JSON.stringify({spendFen: 5000, orders: 2})}]));
  const result = {...experimentResult({point, actual, replies}), model: '离线对照', at: actual.availableAt};
  const experiment = {roomId: session.roomId, binding: session.binding, pointId: point.id,
    availableAt: actual.availableAt, result, replies};
  store.transaction(() => store.append('experiment', point.id, experiment, result.at));
  const at = start + 5 * day;
  const noAccess = snapshot(at, []);
  noAccess.health.ordersEnabled = false;
  f.ingest(noAccess);
  assert.deepEqual(store.get('sample', old.point.id), old.actual);
  f.migrate(at);
  const overview = await f.request({action: 'overview'});
  assert.deepEqual(overview.cards.map(row => [row.id, row.status, row.sourceInvalid]), [[original.id, 'paused', true]]);
  assert.equal(overview.health.orders, 15);
  assert.deepEqual([overview.replay.count, overview.replay.skipped], [4, 1]);
  const [current, first] = store.list('sample', {id: old.point.id, versions: true});
  assert.deepEqual([current.band, current.confounded, current.spendFen, current.orders], ['unknown', true, 5000, 2]);
  assert.deepEqual(first, old.actual);
  assert.deepEqual(store.get('point', old.point.id), old.point);
  assert.deepEqual(store.list('card', {id: original.id, versions: true})[1], original);
  assert.deepEqual(store.get('experiment', point.id), experiment);
  assert.deepEqual(experimentRequests({...f.history(), point}), requests);
  const detail = await f.request({action: 'detail', roomId: session.roomId});
  assert.deepEqual(detail.points[0].experiment, result);
  assert.deepEqual(detail.points[0].prediction, point.prediction);
  const before = store.sequence();
  f.migrate(at);
  assert.equal(store.sequence(), before);
  const {session: source} = await f.request({action: 'detail', roomId: old.session.roomId});
  await f.request({action: 'annotate', roomId: source.roomId, roomToken: source.roomToken,
    ...goal, manual: false, product: '', promotion: false, note: '复核后补记', updatedAt: source.updatedAt});
  assert.deepEqual(store.get('sample', old.point.id), current);
  assert.equal(store.list('sample', {id: old.point.id, versions: true}).length, 2);
  const room = reading(6, 5, 1000, 1);
  f.ingest(snapshot(room.observedAt, [room]));
  assert.equal(f.service.inheritGoal(room, goal), true);
  const next = store.list('point', {roomId: room.roomId})[0];
  assert.equal(next.prediction.cases, 4);
  assert.deepEqual(next.prediction.cards, []);
});

for (const support of [true, false]) {
  test('旧前态污染' + (support ? '支持票后回退' : '反例后恢复') + '，后续零消耗有单仍保留增量，正常样本不改写', async t => {
    const f = notebook(t), {store} = f;
    const normal = f.seed(0, 1000, 5000, 2);
    for (let n = 1; n <= (support ? 2 : 3); n++) f.seed(n, 1000, 5000, 2);
    const unchanged = f.seed(4, 1000, 0, 2);
    const bad = f.seed(5, 0, support ? 5000 : 1500, 2);
    if (!support) f.seed(6, 0, 1500, 2);
    const at = start + 7 * day;
    const card = store.list('card').find(row => row.sourceRoomId === normal.session.roomId);
    const before = scoredCards({cards: [card], samples: store.list('sample'), utilities: [], at})[0];
    assert.equal(before.eligible, support);
    f.migrate(at);
    const current = (await f.request({action: 'overview'})).cards.find(row => row.id === card.id);
    assert.deepEqual([current.version, current.support, current.against, current.eligible], [1, support ? 2 : 3, 0, !support]);
    assert.deepEqual(store.get('card', card.id), card);
    assert.deepEqual(store.list('sample', {id: unchanged.point.id, versions: true}), [unchanged.actual]);
    assert.deepEqual(store.list('sample', {id: normal.point.id, versions: true}), [normal.actual]);
    assert.equal(store.get('sample', bad.point.id).confounded, true);
  });
}

test('投手证据按操作前累计值复核，操作前分段零消耗并不表示累计零消耗', async t => {
  const f = notebook(t), {store} = f;
  const bad = f.seedOperator(0, 0), valid = f.seedOperator(1, 1000);
  const [card] = store.list('card');
  assert.equal(card.operator, true);
  f.migrate(start + 2 * day);
  const {cards} = await f.request({action: 'overview'});
  assert.deepEqual(cards.map(row => [row.id, row.mode, row.sourceInvalid]), [[card.id, 'paused', true]]);
  assert.deepEqual(store.list('sample', {id: valid.actual.id, versions: true}), [valid.actual]);
  const [current, old] = store.list('sample', {id: bad.actual.id, versions: true});
  assert.deepEqual([current.band, current.confounded], ['unknown', true]);
  assert.deepEqual(old, bad.actual);
  assert.deepEqual(store.get('operator', bad.session.roomId), bad.evidence);
});

test('同一来源场兼有错误前态与正常前态时，只撤回错误窗口，保留其余来源和独立支持', async t => {
  const f = notebook(t), {store} = f;
  const {session, points, samples} = store.transaction(() => {
    const data = f.saveFacts([reading(0, 5, 0, 1), reading(0, 15, 1500, 3), reading(0, 40, 3000, 5, 25)]);
    const points = data.facts.slice(0, 2).map(row => {
      const point = {...pointContext({...row, ...labels}, observe), band: 'within', id: randomUUID(), at: row.evidenceAt};
      point.prediction = predictLearning({point, samples: [], cards: []});
      return store.append('point', point.id, point, point.at);
    });
    const samples = windowSamples({...data, points, decisions: []});
    for (const row of samples) store.append('sample', row.id, row, data.at);
    deriveCards({store, session: data.session, samples, at: data.at});
    return {session: data.session, points, samples};
  });
  const [card] = store.list('card');
  assert.match(card.text, /2 个互不重叠的窗口/u);
  for (let i = 1; i <= 3; i++) f.seed(i, 1000, 1500, 2);
  f.migrate(start + 4 * day);
  const [current] = (await f.request({action: 'overview'})).cards;
  assert.deepEqual([current.id, current.version, current.eligible, current.support], [card.id, 2, true, 3]);
  assert.doesNotMatch(current.text, /2 个互不重叠的窗口/u);
  const {contributions} = await f.request({action: 'detail', roomId: session.roomId});
  assert.deepEqual(contributions[0].evidence.map(row => row.id), [points[1].id]);
  assert.deepEqual(store.list('sample', {id: points[1].id, versions: true}), [samples[1]]);
  assert.equal(store.get('sample', points[0].id).confounded, true);
});

test('本机采纳总览与整场对照使用相同的可见记录，撤销操作日志权限后同步排除投手引用', async t => {
  const f = notebook(t), {store} = f;
  f.seedOperator(0, 1000);
  const [operator] = store.list('card');
  const {session, point} = f.seed(1, 1000, 5000, 2);
  const {binding, roomId, evidenceAt} = session;
  const reference = {id: operator.id, version: operator.version, text: operator.text, reviewed: true, used: true};
  store.transaction(() => {
    store.append('trial', roomId, {roomId, binding, group: 'assisted', accountId: null, goal: labels}, evidenceAt);
    for (const id of ['分析一', '分析二']) store.append('decision', id, {id, roomId, binding, kind: 'analysis',
      at: point.at, action: 'observe', accountId: null, phase: 'observed', offered: [], adopted: [],
      operatorReference: reference}, point.at);
  });
  const at = start + 2 * day;
  f.migrate(at);
  const stats = async () => {
    const {health, trial} = await f.request({action: 'overview'});
    return [health.offered, health.adopted, trial.assisted.rooms, trial.assisted.adoptedRooms];
  };
  assert.deepEqual(await stats(), [2, 2, 1, 1]);
  f.ingest({...snapshot(at + minute, []), controlAccountIds: []});
  assert.deepEqual(await stats(), [0, 0, 1, 0]);
  assert.equal(store.list('decision').filter(row => row.operatorReference.used).length, 2);
});

test('迁移前已经开播时，新预测排除撤下的样本和旧卡，原始记录仍可回看', async t => {
  const f = notebook(t), {store} = f;
  const bad = f.seed(0, 0, 5000, 2);
  const live = reading(1, 5, 1000, 1);
  f.migrate(live.observedAt);
  f.ingest(snapshot(live.observedAt, [live]));
  assert.ok(f.service.inheritGoal(live, goal));
  const [point] = store.list('point', {roomId: live.roomId});
  assert.deepEqual([point.prediction.cases, point.prediction.cards], [0, []]);
  assert.deepEqual(store.get('point', bad.point.id), bad.point);
});

test('同场再次预测时重查有效卡，人工暂停不沿用缓存，不改写先前预测', async t => {
  const f = notebook(t), {store} = f;
  f.seed(0, 1000, 5000, 2);
  const [card] = store.list('card');
  const live = reading(1, 5, 1000, 1);
  f.ingest(snapshot(live.observedAt, [live]));
  assert.ok(f.service.inheritGoal(live, goal));
  const [first] = store.list('point', {roomId: live.roomId});
  assert.deepEqual(first.prediction.cards.map(row => row.id), [card.id]);
  await f.request({action: 'pause', id: card.id, version: card.version});
  const later = reading(1, 15, 2000, 2);
  f.ingest(snapshot(later.observedAt, [later]));
  const [second, saved] = store.list('point', {roomId: live.roomId});
  assert.deepEqual(saved, first);
  assert.deepEqual([second.prediction.cases, second.prediction.cards], [1, []]);
});

test('同一截止暂停历史卡后重新分析，不能把新决定登记在仍引用旧卡的预测点上', async t => {
  const f = notebook(t), {store} = f;
  f.seed(0, 1000, 5000, 2);
  const [card] = store.list('card');
  const room = reading(1, 5, 1000, 1);
  f.ingest(snapshot(room.observedAt, [room]));
  assert.ok(f.service.inheritGoal(room, goal));
  const [original] = store.list('point', {roomId: room.roomId});
  assert.equal(original.prediction.cards[0].id, card.id);
  await f.request({action: 'pause', id: card.id, version: card.version});
  const ticket = f.service.begin({kind: 'analysis', room, accountId: null, edition: 'room', paired: true, input: '{}', ...goal});
  await ticket.compare({action: 'observe', edition: 'room', signal});
  ticket.record({action: 'observe', phase: 'observed', reason: '本场观察'});
  const [decision] = store.list('decision');
  assert.notEqual(decision.pointId, original.id);
  assert.deepEqual(store.get('point', decision.pointId).prediction.cards, []);
  assert.deepEqual(store.get('point', original.id), original);
});

test('开播后迁移只排除当时已撤销的旧票，仍满足三场支持的预测可以按原依据盲测', async t => {
  const f = notebook(t), {store} = f;
  for (let i = 0; i < 4; i++) f.seed(i, 1000, 5000, 2);
  f.seed(4, 0, 5000, 2);
  const live = reading(5, 5, 1000, 1);
  f.migrate(live.observedAt);
  f.ingest(snapshot(live.observedAt, [live]));
  assert.ok(f.service.inheritGoal(live, goal));
  const [point] = store.list('point', {roomId: live.roomId});
  assert.equal(point.prediction.cases, 4);
  const final = reading(5, 30, 6000, 3, 15);
  f.ingest(snapshot(final.observedAt, [final]));
  const details = await f.request({action: 'detail', roomId: live.roomId});
  assert.equal(details.points[0].experimentEligible, true);
  const before = experimentRequests({...f.history(), point});
  assert.equal(JSON.parse(before.knowledge.input).cards[0].support, 3);
  assert.equal(JSON.parse(before.similar.input).cases.length, 4);
  const [card] = store.list('card');
  await f.request({action: 'pause', id: card.id, version: card.version});
  assert.deepEqual(experimentRequests({...f.history(), point}), before);
  assert.deepEqual(createLearningLookup({...f.history(), indexed: true})(point).prediction, point.prediction);
});

test('已在旧库补单的同向卡无须重访来源场，升级时只订正自动正文', async t => {
  const f = notebook(t), {store} = f;
  const data = f.seed(0, 1000, 5000, 0);
  const [original] = store.list('card');
  for (let n = 1; n <= 3; n++) f.seed(n, 1000, 5000, 2);
  const at = start + 4 * day, room = reading(0, 35, 6000, 3, 15, at);
  const directory = learningDirectory(snapshot(at, [room]), at);
  const fact = learningFact({room, previous: data.facts.at(-1), digest: store.digest, directory, at});
  const session = {...fact, ...labels};
  const [updated] = windowSamples({session, facts: [...data.facts, fact], points: [data.point], decisions: [], at});
  store.transaction(() => {
    store.append('session', room.roomId, fact, at);
    store.append('sample', updated.id, updated, at);
  });
  assert.match(original.text, /没有实单/u);
  f.migrate(at + minute);
  const {cards: [card]} = await f.request({action: 'overview'});
  assert.deepEqual([card.id, card.stance, card.version, card.support, card.eligible], [original.id, 'over', 2, 3, true]);
  assert.doesNotMatch(card.text, /没有实单/u);
  assert.deepEqual(store.list('card', {versions: true})[1], original);
  assert.deepEqual(store.list('sample', {id: updated.id, versions: true}), [updated, data.actual]);
});

test('下播后同一截止从五十元零单补为两单，自动卡与复盘同步订正，旧文案可追溯', async t => {
  const f = notebook(t), {store} = f;
  const live = reading(0, 5, 1000, 1);
  f.ingest(snapshot(live.observedAt, [live]));
  assert.ok(f.service.inheritGoal(live, goal));
  const end = reading(0, 30, 6000, 1, 15);
  f.ingest(snapshot(end.observedAt, [end]));
  const [original] = store.list('card');
  assert.match(original.text, /没有实单/u);
  for (let n = 1; n <= 3; n++) {
    const room = reading(n, 5, 1000, 1);
    f.ingest(snapshot(room.observedAt, [room]));
    assert.ok(f.service.inheritGoal(room, goal));
    const final = reading(n, 30, 6000, 3, 15);
    f.ingest(snapshot(final.observedAt, [final]));
  }
  const correction = reading(0, 35, 6000, 3, 15, start + 4 * day);
  f.ingest(snapshot(correction.observedAt, [correction]));
  const {cards: [card]} = await f.request({action: 'overview'});
  assert.deepEqual([card.version, card.support, card.eligible, card.stance], [2, 3, true, 'over']);
  assert.doesNotMatch(card.text, /没有实单/u);
  const detail = await f.request({action: 'detail', roomId: end.roomId});
  assert.doesNotMatch(detail.session.takeaway, /没有实单/u);
  assert.match(detail.session.review.incorrect, /新增消耗 50.00 元、实单 2 单，成本超标/u);
  assert.equal(detail.contributions[0].evidence[0].orders, 2);
  const {versions} = await f.request({action: 'versions', id: card.id});
  assert.deepEqual(versions.map(row => row.text), [card.text, original.text]);
  f.migrate(correction.observedAt);
  assert.deepEqual((await f.request({action: 'overview'})).cards, [card]);
});
