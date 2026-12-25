import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {deriveCards, scoredCards} from '../src/orgbravo/learning-cards.mjs';
import {pointContext} from '../src/orgbravo/learning-evidence.mjs';
import {cardLifecycle, roomContributions} from '../src/orgbravo/learning-lifecycle.mjs';
import {rankCards, scoreCard} from '../src/orgbravo/learning-policy.mjs';
import {predictLearning, replayLearning} from '../src/orgbravo/learning-replay.mjs';
import {reviewProposal} from '../src/orgbravo/learning-review.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';

const start = Date.UTC(2026, 8, 1), day = 86_400_000, minute = 60_000;
const condition = {binding: '独立组甲', accountId: '101', edition: 'standard', action: 'pause',
  stage: 'steady', band: 'within', product: '组合甲', promotion: false, targetCostFen: 1000, targetOrders: 10};
const card = {id: '经验甲', version: 1, createdAt: start, updatedAt: start, origin: 'manual', mode: 'auto',
  sourceRoomId: '701', text: '暂停投放后整场仍有超标风险。', stance: 'over', condition};

function point(n) {
  const startedAt = start + day * n, through = startedAt + 40 * minute;
  return {...condition, orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    startedAt, through, at: through, roomId: String(701 + n), id: '读点' + n,
    spendFen: 8000, orders: 8};
}

function sample(n, changes) {
  const row = point(n), endedAt = row.startedAt + 80 * minute;
  return {...row, endedAt, availableAt: endedAt + 15 * minute, mature: true, confounded: false, durationMs: 10 * minute,
    spendFen: 1500, orders: 1, ...changes};
}

function load(t, cards, points, samples) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createLearningStore({db, scope: randomBytes(32).toString('hex')});
  store.transaction(() => {
    for (const row of cards) store.append('card', row.id, row, row.updatedAt);
    for (const row of points) store.append('point', row.id, row, row.at);
    for (const row of samples) store.append('sample', row.id, row, row.availableAt);
  });
  return {cards: store.list('card', {versions: true}), samples: store.list('sample', {versions: true}),
    points: store.list('point')};
}

function history(data, at, options) {
  const {utilities} = replayLearning({...data, at});
  return cardLifecycle({...data, at, utilities, id: card.id, ...options});
}

test('复盘选中较早证据时保留关联，平票与多数票分别说明所选窗口及全场方向', t => {
  const first = sample(1);
  const endedAt = first.startedAt + 110 * minute, at = endedAt + 15 * minute;
  const samples = Array.from({length: 6}, (_, i) => {
    const through = first.through + i * 10 * minute;
    return sample(1, {id: '事件' + i, endedAt, availableAt: at, at: through, through, orders: i % 2 ? 2 : 1});
  });
  const session = {...first, endedAt, identified: true, accountIds: [first.accountId], sessionSpendFen: 20000, orderCount: 20};
  function verify(rows, role, selected, windowRole) {
    const data = load(t, [card], [], rows);
    const selectedId = rows[selected].id;
    const {contributions} = roomContributions({...data, session, at, utilities: [], selectedId});
    const [item] = contributions;
    assert.equal(item.role, role);
    assert.equal(item.windowCount, rows.length);
    assert.equal(item.evidence.length, 4);
    assert.deepEqual(new Set(item.evidence.map(row => row.support)), new Set([true, false]));
    const review = {proposal: '核对前段结果', proposalPosition: selected};
    assert.deepEqual(reviewProposal({session, samples: rows}, review, contributions),
      {links: [{id: card.id, version: 1, role, windowRole}]});
  }
  verify(samples, 'against', 0, 'support');
  verify(samples.map((row, index) => index === 1 ? row : {...row, orders: 1}), 'support', 1, 'against');
  verify(samples.map((row, index) => index === 1 ? row : {...row, orders: 1}), 'support', 0, 'support');
});

test('逐场回算与每个截止时刻的原评分和留出效用一致，订正不泄漏到先前记录，多页顺序稳定', t => {
  const points = [], samples = [], cards = [card];
  for (let n = 1; n <= 43; n++) {
    const input = point(n);
    points.push({...input, prediction: predictLearning({point: input, samples, cards})});
    samples.push(sample(n, {orders: n % 4 === 0 ? 2 : 1}));
  }
  const first = samples[1], at = start + 48 * day;
  samples.push({...first, availableAt: at - 2 * day, orders: 3},
    {...first, availableAt: at - day, orders: 0, confounded: true},
    {...first, availableAt: at, orders: 1}, {...first, availableAt: at + 1, spendFen: 100});
  const data = load(t, cards, points, samples);
  const initial = history(data, at);
  const events = initial.lifecycle.events.slice();
  assert.equal(initial.lifecycle.total, 47);
  assert.equal(initial.lifecycle.nextOffset, 20);
  for (const offset of [20, 40]) {
    const page = history(data, at, {offset}).lifecycle;
    assert.equal(page.nextOffset, offset === 40 ? null : 40);
    events.push(...page.events);
  }
  assert.equal(events.length, 47);
  assert.equal(events.at(-1).kind, 'source');
  assert.equal(events.at(-1).evidence.length, 0);
  assert.deepEqual(events.slice(0, 3).map(row => row.kind), ['restored', 'withdrawn', 'revised']);
  assert.equal(events[0].after.score, initial.versions[0].score);
  assert.ok(initial.versions[0].scoreBreakdown.adjustment > 0);
  const summary = ({score, status, support, against, independent, reason}) =>
    ({score, status, support, against, independent, reason});
  for (const event of events.slice(0, -1)) {
    for (const field of ['before', 'after']) {
      const cutoff = field === 'before' ? event.at - 1 : event.at;
      const visible = data.samples.filter(row => row.availableAt <= cutoff);
      const {utilities} = replayLearning({...data, samples: visible, at: cutoff});
      assert.deepEqual(event[field], summary(scoreCard({card, samples: visible, at: event.at, utilities})));
    }
    assert.ok(event.evidence.every(row => row.availableAt <= event.at));
  }
  assert.deepEqual(history(data, at - 1).lifecycle.events, events.slice(1, 21));
  assert.deepEqual(history(data, at, {offset: 47}).lifecycle.events, []);
  const {utilities} = replayLearning({...data, at});
  for (const sample of samples.slice(0, 43)) {
    const {contributions: [entry]} = roomContributions({...data, at, utilities, session: {...sample, identified: true}});
    const event = events.find(row => row.roomId === sample.roomId);
    assert.deepEqual(entry.change, {kind: event.kind, at: event.at, before: event.before.score, after: event.after.score,
      delta: event.delta, simultaneous: false});
  }
});

test('多场同时补录时详情只比较本场独立影响，和评分时间线一致，来源场不计分', t => {
  const at = start + 8 * day;
  const samples = [sample(0), sample(1), sample(2), sample(3, {availableAt: at}), sample(4, {availableAt: at, orders: 2})];
  const data = load(t, [card], [], samples);
  const events = history(data, at).lifecycle.events;
  const entry = row => roomContributions({...data, at, utilities: [], session: {...row, identified: true}}).contributions[0];
  assert.equal(entry(samples[0]).change, undefined);
  for (const row of samples.slice(3)) {
    const event = events.find(item => item.roomId === row.roomId);
    assert.equal(event.before.independent, 2);
    assert.equal(event.after.independent, 3);
    const item = entry(row);
    assert.deepEqual(item.change, {kind: 'validated', at, before: event.before.score, after: event.after.score,
      delta: event.delta, simultaneous: true});
    assert.equal(item.score, history(data, at).versions[0].score);
  }
  assert.ok(entry(samples[3]).change.delta > 0);
  assert.ok(entry(samples[4]).change.delta < 0);
});

test('旧库无冻结预测时，跨日补单仅修订实测，按开播前可见证据回算后总览、详情和版本得分一致', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const scope = randomBytes(32).toString('hex');
  const store = createLearningStore({db, scope});
  let view;
  const service = createLearning({db, scope, now: () => view.asOf, demo: false});
  const request = body => service.request(body, {view, signal: AbortSignal.timeout(3000)});
  const {accountId, targetCostFen, targetOrders} = condition;
  const awemeId = '离线验证甲', accountIds = [accountId];
  function observe(n, elapsed, spend, orders) {
    const {roomId, startedAt} = point(n), at = startedAt + elapsed;
    const endedAt = elapsed === 5 * minute ? null : startedAt + 15 * minute;
    const through = endedAt ?? at, sessionSpendFen = 760 + spend, orderCount = 1 + orders;
    const room = {roomId, accountIds, anchorId: '901', awemeId, startedAt, endedAt, status: endedAt ? 'END' : 'LIVING',
      observedAt: at, ordersAt: at, sessionSpendFen, orderCount, partial: false, spendByAccount: [{accountId, at, fen: sessionSpendFen}],
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      costBasis: {firstAt: through, through, orderCount, spendFen: sessionSpendFen, unmatchedSpendFen: 0}};
    view = {company: 'orgbravo', version: '2.0', asOf: at, rooms: [room], controlAccountIds: accountIds,
      health: {directoryReady: true, ordersEnabled: true}, accounts: [{accountId, awemes: [{awemeId}]}]};
    service.observe(view);
    if (endedAt) return;
    service.saveGoal(roomId, {targetCostFen, targetOrders});
    const session = {...store.get('session', roomId), ...store.get('annotation', roomId)};
    const input = pointContext(session, {accountId: null, edition: 'room', action: 'observe'});
    const legacy = {...input, id: point(n).id, at};
    store.transaction(() => store.append('point', legacy.id, legacy, at));
  }
  for (const [n, spend, orders] of [[1, 1600, 2], [2, 3000, 1], [3, 1500, 2]]) {
    observe(n, 5 * minute, 0, 0);
    observe(n, 30 * minute, spend, orders);
  }
  const {cards: [original]} = await request({action: 'overview'});
  const forecast = () => predictLearning({point: store.get('point', point(3).id),
    samples: store.list('sample', {versions: true}), cards: store.list('card', {versions: true})});
  const before = forecast();
  assert.deepEqual([before.cases, before.similar.risk, before.knowledge.risk], [2, true, false]);
  observe(2, 4 * day + 30 * minute, 3000, 3);
  assert.deepEqual(forecast(), before);
  const {cards: [current]} = await request({action: 'overview'});
  const {versions: [version], lifecycle: {events}} = await request({action: 'versions', id: original.id});
  const {contributions: [third]} = await request({action: 'detail', roomId: point(3).roomId});
  assert.deepEqual([events[0].kind, events[0].roomId, events[1].after.score], ['revised', point(2).roomId, original.score]);
  assert.deepEqual([current.support, current.against, current.utilitySamples, current.axes.utility], [2, 0, 2, 58]);
  assert.deepEqual([current.score, version.score, third.score, events[0].after.score], [73, 73, 73, 73]);
  assert.deepEqual(current.scoreBreakdown, version.scoreBreakdown);
  assert.ok(current.scoreBreakdown.adjustment > 0);
});

test('混合新旧记录只复用本次回算的预测，保留原冻结判断并可回看事后撤回的验证', t => {
  const points = [1, 2, 3, 4, 5].map(point);
  const samples = [1, 2, 3, 4, 5].map(n => sample(n));
  const at = start + 6 * day;
  points[2].prediction = predictLearning({point: points[2], samples: [], cards: []});
  samples.push({...samples[1], availableAt: at, confounded: true});
  const data = load(t, [card], points, samples);
  const restored = new Map();
  const report = replayLearning({...data, at, restored});
  const expected = data.points.map(row => row.prediction ? row : {...row, prediction: predictLearning({...data, point: row})});
  assert.deepEqual(report, replayLearning({...data, points: expected, at}));
  assert.equal(restored.size, 3);
  for (const row of data.points) {
    if (row.id === points[1].id || row.id === points[2].id) {
      assert.equal(restored.has(row), false);
    } else {
      assert.equal(row.prediction, undefined);
      assert.deepEqual(restored.get(row), expected.find(point => point.id === row.id).prediction);
    }
  }
  const input = {...data, at, id: card.id, utilities: report.utilities};
  const result = cardLifecycle({...input, restored});
  assert.deepEqual(result, cardLifecycle({...input, points: expected}));
  assert.deepEqual(result.lifecycle.events.filter(event => event.roomId === points[1].roomId).map(event => event.kind),
    ['withdrawn', 'validated']);
});

test('投手实测可供相似动作参考，来源场不计票、无对照不估算效用，未达三场支持不引用', t => {
  const automatic = {...card, operator: true, origin: 'auto'};
  const samples = [0, 1, 2, 3].map(n => sample(n, {operator: true, operatorId: '操作' + n,
    operatorAt: point(n).through - minute, operatorSource: 'manual', orders: 0}));
  automatic.updatedAt = automatic.createdAt = samples[0].availableAt;
  const data = load(t, [automatic], [], samples);
  const first = history(data, samples[2].availableAt);
  assert.deepEqual([first.versions[0].eligible, first.versions[0].independent], [false, 2]);
  const at = samples[3].availableAt;
  const {versions: [result], lifecycle} = history(data, at);
  assert.deepEqual([result.eligible, result.support, result.utilitySamples, result.axes.utility, result.scoreBreakdown.adjustment],
    [true, 3, 0, null, 0]);
  assert.deepEqual(lifecycle.events.map(row => row.evidence[0].operatorId), ['操作3', '操作2', '操作1', '操作0']);
  assert.equal(lifecycle.events.at(-1).evidence[0].support, null);
  assert.equal(predictLearning({...data, point: point(4)}).cases, 4);
  const unrelated = {...point(4), action: 'enable'};
  assert.equal(predictLearning({...data, point: unrelated}).cases, 0);
  assert.deepEqual(rankCards({...data, context: unrelated, at: unrelated.at}), []);
  assert.equal(replayLearning({...data, points: data.samples, at}).count, 0);
  const {contributions} = roomContributions({...data, session: {...samples[3], identified: true}, at, utilities: []});
  assert.equal(contributions[0].evidence[0].operatorSource, 'manual');
  assert.equal(contributions[0].score, result.score);
  assert.equal(contributions[0].operator, true);
});

test('同条件的投手与普通预测分开验证，检索只计一次同向判断，反向冲突仍阻断正式引用', t => {
  const operator = {...card, id: '投手观察', operator: true, origin: 'auto'};
  const normal = [1, 2, 3, 4].map(n => sample(n, {}));
  const actions = [5, 6, 7].map(n => sample(n, {operator: true, operatorId: '操作' + n,
    operatorAt: point(n).through - minute, operatorSource: 'manual'}));
  const {cards, samples} = load(t, [operator, card], [], [...normal, ...actions]);
  const context = point(8), at = context.at;
  assert.equal(scoreCard({card: operator, samples: normal, at}).independent, 0);
  assert.equal(scoreCard({card, samples: actions, at}).independent, 0);
  const rows = scoredCards({cards, samples, at, utilities: []});
  assert.deepEqual(rows.map(row => [row.id, row.independent, row.duplicates]),
    [[card.id, 4, []], [operator.id, 3, []]]);
  for (const ordered of [cards, cards.toReversed()]) {
    const contributionCounts = new Map();
    const another = {...normal[0], operator: true, operatorSource: 'platform', operatorId: '另一动作', id: '另一读点',
      through: normal[0].through + 20 * minute, at: normal[0].at + 20 * minute, operatorAt: normal[0].at + 19 * minute};
    scoredCards({cards: ordered, samples: [...samples, another], at, utilities: [], contributionCounts});
    assert.deepEqual(contributionCounts.get(card.sourceRoomId), {id: operator.id, source: 2, support: 0, against: 0});
    assert.deepEqual(contributionCounts.get(another.roomId), {id: operator.id, source: 0, support: 2, against: 0});
  }
  assert.equal(rankCards({cards, samples, at, context}).length, 1);
  assert.deepEqual(rankCards({cards, samples, at, context, operatorOnly: true}).map(row => row.id), [operator.id]);
  assert.deepEqual(rankCards({cards, samples: normal, at, context, operatorOnly: true}), []);
  const contrary = [{...card, stance: 'within'}, operator];
  const opposedSamples = [...normal.map(row => ({...row, orders: 2})), ...actions];
  for (const operatorOnly of [true, false]) {
    assert.deepEqual(rankCards({cards: contrary, samples: opposedSamples, at, context, operatorOnly}), []);
  }
  const {contributions} = roomContributions({session: {...normal[0], identified: true}, samples, cards, at, utilities: []});
  assert.deepEqual(contributions.map(row => [row.id, row.operator]), [[card.id, false]]);
});

test('同刻多场独立比较，相互矛盾的订正撤回原场，旧证据无窗口起止时不虚构时间', t => {
  const a = sample(1), b = sample(2);
  a.availableAt = b.availableAt;
  delete a.durationMs;
  delete a.through;
  const at = b.availableAt + day;
  const observations = [a, b, {...b, availableAt: at, orders: 3}, {...b, availableAt: at, orders: 0}];
  const data = load(t, [card], [], observations);
  const {versions, lifecycle: {events}} = history(data, at);
  assert.equal(versions[0].independent, 1);
  assert.equal(events[0].kind, 'withdrawn');
  assert.deepEqual([events[0].before.independent, events[0].after.independent], [2, 1]);
  for (const event of events.slice(1, 3)) {
    assert.equal(event.before.independent, 0);
    assert.equal(event.after.independent, 1);
    assert.match(event.reason, /同时入库/);
  }
  const [old] = events.find(row => row.roomId === a.roomId).evidence;
  assert.deepEqual([old.through, old.durationMs], [null, null]);
  assert.deepEqual(history({...data, samples: observations}, at).lifecycle.events, events);
  const unidentified = roomContributions({session: {identified: false}, at});
  assert.deepEqual(unidentified.contributions, []);
  assert.match(unidentified.contributionReason, /身份未核实/);
});

test('投手假设仍有效时，单场反例只迭代原卡，连续三场失准暂停后才建立相反候选', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createLearningStore({db, scope: randomBytes(32).toString('hex')});
  function close(n, orders, changes) {
    const row = sample(n, {operator: true, operatorId: '动作' + n, operatorSource: 'manual',
      operatorAt: point(n).through - minute, orders, ...changes});
    const {binding, roomId, availableAt: at, startedAt, endedAt} = row;
    const session = {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      ...condition, roomId, startedAt, endedAt, identified: true, manual: true, accountIds: ['101'],
      status: 'END', complete: true, mature: true, observedAt: at, ordersAt: at, sessionSpendFen: 10_000, orderCount: 8,
      paired: {firstAt: endedAt, through: endedAt, unmatchedSpendFen: 0, spendFen: 10_000, orderCount: 8}};
    const validationSamples = () => store.list('sample', {binding, versions: true});
    store.transaction(() => {
      store.append('sample', row.id, row, at);
      deriveCards({store, session, samples: [row], at, includeOperators: true, validationSamples});
    });
    const contributionCounts = new Map();
    const cards = scoredCards({cards: store.list('card'), samples: validationSamples(), utilities: [], at, contributionCounts});
    return {cards, counts: contributionCounts.get(roomId)};
  }
  const {cards: [{id}]} = close(1, 2);
  close(2, 2);
  close(3, 2);
  assert.equal(close(4, 2).cards[0].eligible, true);
  for (const n of [5, 6]) {
    const {cards, counts} = close(n, 0);
    assert.deepEqual(counts, {source: 0, support: 0, against: 1, id});
    assert.deepEqual(cards.map(row => [row.id, row.against, row.status]), [[id, n - 4, n === 5 ? 'active' : 'watch']]);
  }
  const {cards: changed} = close(7, 0);
  assert.deepEqual(changed.map(row => [row.stance, row.status, row.independent]),
    [['over', 'candidate', 0], ['within', 'paused', 6]]);
  assert.equal(close(8, 0).cards.length, 2);
  assert.equal(close(9, 0, {action: 'enable'}).cards.length, 3);
});
