import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, epoch = Date.UTC(2026, 10, 10), day = 1440 * minute;
const roomId = '780521', accountId = '780511', awemeId = '历史验证', accountIds = [accountId];
const scope = '1'.repeat(64), learningKey = 'a'.repeat(64);
const goal = {targetCostFen: 1000, targetOrders: 4};
const signal = new AbortController().signal;

function snapshot(company, n, elapsed, spend, count) {
  const startedAt = epoch + n * day, at = startedAt + elapsed * minute;
  const endedAt = elapsed >= 15 ? startedAt + 15 * minute : null;
  const through = endedAt ?? at;
  const room = {company, roomId: String(Number(roomId) + n), anchorId: '780531', awemeId, accountIds, learningKey,
    startedAt, endedAt, status: endedAt ? 'END' : 'LIVING', observedAt: at};
  if (company === 'orgbravo') {
    Object.assign(room, {partial: false, sessionSpendFen: spend, orderCount: count, ordersAt: at,
      spendByAccount: [{accountId, at, fen: spend}],
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      costBasis: {firstAt: through, through, spendFen: spend, orderCount: count, unmatchedSpendFen: 0}});
  } else {
    Object.assign(room, {adEligible: true, dataIssue: 'binding', partial: true, orderCount: 999,
      sessionSpendFen: 99999, ordersAt: at, adSamples: [{accountId, at, paid: count, fen: spend}]});
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', ordersEnabled: false, adScope: 'account',
      targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
  }
  return {company, version: '2.0', asOf: at, controlAccountIds: accountIds, rooms: [room],
    accounts: [{company, accountId, awemes: [{awemeId}]}],
    health: {ordersEnabled: company === 'orgbravo', directoryReady: true, directoryAt: at,
      knowledge: {local: true, admin: true, read: true, revision: '2'.repeat(64)}}};
}

async function notebook(t, company) {
  const path = '../' + company + '/src/' + company + '/';
  const {createLearning} = await import(path + 'learning.mjs');
  const {createLearningStore} = await import(path + 'learning-store.mjs');
  const {ticket} = await import(path + 'operations-receipts.mjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createLearningStore({db, scope});
  let service, view;
  function open() {
    service = createLearning({db, scope, demo: false, now: () => view.asOf});
    if (view) service.observe(view);
  }
  open();
  function observe(n, elapsed, spend, count) {
    view = snapshot(company, n, elapsed, spend, count);
    service.observe(view);
    return view.rooms[0];
  }
  async function pause(room, index) {
    const edition = 'marketing', id = String(780541 + index), requestId = String(780551 + index);
    const action = service.begin({kind: 'managed', room, accountId, edition, input: '{}', ...goal});
    const event = {action: 'pause', index, edition, id, requestId, previous: true, next: false};
    assert.deepEqual(await action.compare({...event, signal}), {hold: false});
    action.record({...event, phase: 'decided', reason: '核对请求'});
    const target = {roomId: room.roomId, accountId, edition, id, enabled: false};
    const plan = JSON.stringify({target, before: {enabled: true}, route: 'api', source: 'managed'});
    return receivedAt => service.receipt(ticket({plan, requestId, state: 'verified', attribution: 'official', createdAt: room.observedAt,
      sentAt: room.observedAt, observedAt: receivedAt}));
  }
  const request = body => service.request(body, {view, signal});
  return {store, open, observe, pause, request, get service() {return service;}};
}

for (const company of ['orgbravo', 'orgalpha']) {
  for (const scenario of ['单次核实', '两笔同向操作', '窗口结束后才回读']) {
    test(company + ' 预测窗口按实际执行记录核验 · ' + scenario, async t => {
      const f = await notebook(t, company);
      const room = f.observe(0, 5, 1000, 1);
      const confirm = await f.pause(room, 1);
      if (scenario !== '窗口结束后才回读') confirm(room.observedAt);
      if (scenario === '两笔同向操作') (await f.pause(room, 2))(room.observedAt);
      f.observe(0, 30, 3400, 4);
      if (scenario === '窗口结束后才回读') confirm(room.startedAt + 16 * minute);
      f.open();
      const {points, decisions} = await f.request({action: 'detail', roomId});
      const changes = points.filter(row => row.action === 'pause');
      assert.equal(changes.length, 1);
      assert.equal(decisions.length, scenario === '两笔同向操作' ? 2 : 1);
      assert.ok(decisions.every(item => item.phase === 'verified' && item.pointId === changes[0].id));
      const clean = scenario === '单次核实';
      assert.equal(changes[0].actual.confounded, !clean);
      const {cards, replay} = await f.request({action: 'overview'});
      assert.equal(cards.filter(row => row.condition.action === 'pause').length, Number(clean));
      assert.equal(replay.count, Number(clean));
    });
  }

  test(company + ' 日志再次核验后重开服务，旧回包不能恢复已失效的窗口', async t => {
    const f = await notebook(t, company);
    const live = f.observe(0, 5, 1000, 1);
    if (company === 'orgbravo') f.service.inheritGoal(live, goal);
    const room = f.observe(0, 30, 3400, 4);
    const {startedAt, endedAt, observedAt} = room;
    const entry = {roomId, accountIds, learningKey, startedAt, endedAt, sessionSpendFen: 3400, orderCount: 4,
      ...(company === 'orgalpha' && {orderAnalysis: room.orderAnalysis}), windows: [], interference: []};
    const accept = (asOf, complete) => f.service.operators.accept([roomId], {asOf, rooms: [{...entry, complete}]});
    assert.ok(accept(observedAt, false));
    const before = f.store.sequence();
    f.observe(0, 32, 3400, 4);
    assert.ok(accept(observedAt + 2 * minute, false));
    assert.equal(f.store.sequence(), before);
    f.open();
    assert.ok(accept(observedAt + minute, true));
    assert.equal(f.store.get('operator', roomId).complete, false);
    assert.equal((await f.request({action: 'overview'})).replay.count, 0);
    f.observe(0, 33, 3400, 4);
    assert.ok(accept(observedAt + 3 * minute, true));
    assert.equal((await f.request({action: 'overview'})).replay.count, 1);
  });

  test(company + ' 旧库重新核对同一预测点的操作，保留原始预测与历史版本', async t => {
    const f = await notebook(t, company);
    const room = f.observe(0, 5, 1000, 1);
    (await f.pause(room, 1))(room.observedAt);
    (await f.pause(room, 2))(room.observedAt);
    const {observedAt} = f.observe(0, 30, 3400, 4);
    const {deriveCards} = await import('../' + company + '/src/' + company + '/learning-cards.mjs');
    const {store} = f;
    const point = store.list('point').find(row => row.action === 'pause');
    const legacy = {...store.get('sample', point.id), confounded: false};
    const session = {...store.get('session', roomId), ...goal, product: '', promotion: false, manual: false};
    store.transaction(() => {
      store.append('migration', 'livePauses', {at: observedAt}, observedAt);
      store.append('sample', point.id, legacy, observedAt);
      deriveCards({store, session, samples: [legacy], at: observedAt});
    });
    const [source] = store.list('card');
    assert.equal(source.mode, 'auto');
    f.observe(0, 31, 3400, 4);
    f.open();
    const {cards, replay} = await f.request({action: 'overview'});
    assert.equal(replay.count, 0);
    assert.deepEqual(cards.map(row => [row.id, row.status, row.version, row.sourceInvalid]), [[source.id, 'paused', 2, true]]);
    assert.deepEqual(store.get('point', point.id), point);
    assert.equal(store.get('sample', point.id).confounded, true);
    assert.deepEqual(store.list('sample', {id: point.id, versions: true})[1], legacy);
    const seq = store.sequence();
    f.open();
    assert.equal(store.sequence(), seq);
    const next = f.observe(1, 5, 1000, 1);
    await f.pause(next, 3);
    assert.equal(store.list('point', {roomId: next.roomId}).find(row => row.action === 'pause').prediction.cases, 0);
  });

  test(company + ' 从无历史到三场独立支持，再遇零转化反例，复验保留首次预测', async t => {
    const f = await notebook(t, company);
    let cold, source;
    for (let n = 0; n < 6; n++) {
      const room = f.observe(n, 5, 1000, 1);
      if (company === 'orgbravo') assert.ok(f.service.inheritGoal(room, goal));
      const [point] = f.store.list('point', {roomId: room.roomId});
      assert.equal(point.prediction.cases, n);
      if (!n) {
        cold = point.prediction;
        assert.deepEqual(cold.cards, []);
        assert.equal(cold.similar.fallback, true);
        assert.equal(cold.knowledge.fallback, true);
      }
      f.observe(n, 30, 3400, n < 4 ? 4 : 1);
      const {cards, replay, warning} = await f.request({action: 'replay'});
      assert.equal(warning, null);
      assert.equal(replay.count, n + 1);
      assert.equal(replay.rooms, n + 1);
      source ??= cards[0].id;
      const card = cards.find(row => row.id === source);
      assert.deepEqual([card.support, card.against, card.eligible], [Math.min(n, 3), Math.max(0, n - 3), n === 3 || n === 4]);
      if (n === 5) assert.equal(card.status, 'watch');
    }
    f.open();
    const saved = await f.request({action: 'detail', roomId});
    assert.deepEqual(saved.points[0].prediction, cold);
    assert.equal(saved.session.orderCount, 4);
    assert.equal(saved.points[0].actual.orders, 3);
    assert.equal(saved.points[0].actual.spendFen, 2400);
  });

  test(company + ' 整场零消耗有转化只统计数量，复盘、分段和分组对照不判断成本达标', async t => {
    const f = await notebook(t, company);
    const {trialSummary} = await import('../' + company + '/src/' + company + '/learning-evaluation.mjs');
    const live = f.observe(0, 5, 0, 1);
    if (company === 'orgbravo') assert.ok(f.service.inheritGoal(live, goal));
    f.observe(0, 30, 0, 4);
    const {sessions: [session], patterns: [stats], cards} = await f.request({action: 'overview'});
    assert.equal(session.orderCount, 4);
    assert.deepEqual(cards, []);
    assert.equal(stats.costFen, null);
    assert.equal(stats.stages[0].costFen, null);
    assert.match(session.review.confounders, /消耗为零/u);
    assert.doesNotMatch(session.review.correct, /成本约|未超过目标/u);
    const row = {...session, trial: 'assisted', trialGoal: {...goal, product: '', promotion: false}};
    const score = item => trialSummary([item], new Map()).trial.assisted;
    assert.equal(score(row).orders, 4);
    assert.equal(score(row).goalMet, 0);
    assert.equal(score({...row, paired: {...row.paired, spendFen: 1000}}).goalMet, 1);
  });
}
