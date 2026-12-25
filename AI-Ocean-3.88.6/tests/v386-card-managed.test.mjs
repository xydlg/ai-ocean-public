import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, day = 1440 * minute, start = Date.UTC(2026, 11, 10, 3);
const ids = ['3862101', '3862102'], anchorId = '3862103', awemeId = 'local_cards';
const scope = 'a'.repeat(64), goal = {targetCostFen: 1200, targetOrders: 24};

for (const [company, name] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  const td = company === 'orgbravo';
  const load = part => import(`../${company}/src/${company}/${part}.mjs`);
  const {createLearning} = await load('learning');
  const {createLearningStore} = await load('learning-store');
  const {inspectManaged, managedRequest} = await load('managed-policy');
  const {roomPlan} = await load('room-plan');

  function snapshot(n, elapsed, orders, {end, targets, controls, accountIds = ids} = {}) {
    const roomId = String(3862200 + n), startedAt = start + n * day;
    const asOf = startedAt + elapsed * minute, endedAt = end ? startedAt + end * minute : null;
    const through = endedAt ?? asOf, spendFen = orders * 800;
    const spendByAccount = accountIds.map(accountId => ({accountId, at: asOf, fen: td ? spendFen / accountIds.length : spendFen}));
    const room = {company, roomId, anchorId, awemeId, accountIds, startedAt, endedAt, observedAt: asOf,
      status: end ? 'END' : 'LIVING', spendByAccount};
    Object.defineProperty(room, 'learningKey', {value: 'b'.repeat(64)});
    if (td) {
      Object.assign(room, {partial: false, ordersAt: asOf, orderCount: orders, sessionSpendFen: spendFen,
        orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        costBasis: {firstAt: through, through, spendFen, orderCount: orders, unmatchedSpendFen: 0}});
    } else {
      Object.assign(room, {adEligible: true, partial: true, dataIssue: 'binding',
        adSamples: spendByAccount.map(row => ({...row, paid: orders}))});
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'auto', ordersEnabled: false, adScope: 'room', ...targets}, asOf);
      room.adAttribution = room.orderAnalysis.adAttribution;
      delete room.adSamples;
    }
    const accounts = spendByAccount.map(({accountId, fen}, i) => {
      const id = String(3862300 + i);
      const project = {id, projectId: id, awemeId, enabled: true, spendFen: fen, paid: orders, shows: 100, clicks: 20,
        budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidField: 'cpa_bid', bidFen: 1200};
      return {accountId, awemes: [{awemeId}], stale: false, detailAt: asOf, costAt: asOf, costFen: fen,
        detailPartial: false, detailOmitted: false,
        detail: {standard: [project], marketing: [], tasks: [], materials: [], partial: false}};
    });
    return {company, version: '2.0', asOf, rooms: [room], accounts, controlAccountIds: controls ?? accountIds,
      health: {directoryAt: asOf, directoryReady: true, ordersEnabled: td, safetyEnabled: true,
        knowledge: {local: true, admin: true, read: true, revision: 'c'.repeat(64)}}};
  }

  function notebook(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = createLearningStore({db, scope});
    let view, service, at;
    function restart() {
      service = createLearning({db, scope, demo: false, now: () => at});
      if (view) service.observe(view);
    }
    function read(...args) {
      view = snapshot(...args);
      at = view.asOf + 1000;
      service.observe(view);
      return view.rooms[0];
    }
    function grant(accountId) {
      const [room] = view.rooms, whole = accountId === null;
      const selection = whole ? {accountIds: room.accountIds} : {accountId, durationMinutes: 30, maxActions: 1,
        targets: [{edition: 'standard', id: '3862300', enable: false, pause: true}]};
      const request = managedRequest({action: 'start', roomId: room.roomId, model: 'offline', ...goal, ...selection});
      const {input} = whole ? roomPlan(view, request, at, []) : inspectManaged(view, request, at);
      return {kind: 'managed', room, accountId, model: request.model, ...goal, edition: whole ? 'mixed' : 'standard',
        ...(!td && {history: false, crossAccount: false}), input};
    }
    restart();
    const request = body => service.request(body, {view, signal: t.signal});
    return {store, restart, read, grant, begin: data => service.begin(data), request,
      overview: () => request({action: 'overview'}), detail: roomId => request({action: 'detail', roomId})};
  }

  for (const accountId of [ids[0], null]) {
    const mode = accountId ? '单户' : '整场';
    test(name + mode + '托管登记目标时冻结观察预测，不改旧读数，重启和重复登记不重复计票', async t => {
      const f = notebook(t);
      for (let n = 0; n <= 3; n++) {
        const room = f.read(n, 5, 1);
        const {roomId, observedAt} = room;
        const initial = f.store.get('session', roomId);
        const grant = f.grant(accountId);
        const known = {...goal, accountId, goalSource: 'managed', goalAt: observedAt + 1000, goalVersion: 1};
        assert.ok(f.begin(grant));
        assert.partialDeepStrictEqual(f.store.get('annotation', roomId), known);
        assert.deepEqual(f.store.get('session', roomId), initial);
        if (!td) assert.partialDeepStrictEqual(room.orderAnalysis, {source: 'ad', scope: 'room', targetCostFen: null, targetCount: null});
        f.restart();
        assert.ok(f.begin(grant));
        const {points, decisions, events} = await f.detail(roomId);
        assert.deepEqual(decisions, []);
        assert.equal(events[0].goal, null);
        assert.equal(points.length, 1);
        assert.partialDeepStrictEqual(points[0], {...known, action: 'observe', at: known.goalAt, through: observedAt, actual: null});
        f.read(n, 15, 4);
        assert.deepEqual(f.store.get('session', roomId).goalAtObservation, known);
        f.read(n, 20, 5, {end: 20});
        assert.equal(f.store.get('sample', points[0].id).mature, false);
        f.read(n, 35, 5, {end: 20});
        const {cards, warning} = await f.overview();
        assert.equal(warning, null);
        assert.equal(cards.length, 1);
        assert.partialDeepStrictEqual(cards[0], {condition: {...goal, action: 'observe', accountId},
          origin: 'auto', independent: n, support: n, eligible: n === 3});
        const sample = f.store.get('sample', points[0].id);
        assert.partialDeepStrictEqual(sample, {...known, durationMs: 10 * minute, spendFen: 2400, orders: 3,
          confounded: false, mature: true});
        assert.deepEqual(f.store.get('point', points[0].id).prediction, points[0].prediction);
      }
    });

    test(name + mode + '托管拒绝撤权、过期或下播后的旧请求，未留目标的历史场次保持原状', async t => {
      const f = notebook(t);
      const {roomId} = f.read(0, 5, 1);
      const grant = f.grant(accountId);
      assert.equal(f.begin({...grant, targetCostFen: undefined, targetOrders: undefined}), undefined);
      assert.equal(f.begin({...grant, targetOrders: undefined}), undefined);
      assert.equal(f.begin({...grant, roomId: '3862201'}), undefined);
      if (!accountId) assert.equal(f.begin({...grant, accountIds: [ids[0]]}), undefined);
      f.read(0, 5, 1, {controls: accountId ? [ids[1]] : [ids[0]]});
      assert.equal(f.begin(grant), undefined);
      f.read(0, 15, 4);
      assert.equal(f.begin(grant), undefined);
      const closed = f.read(0, 35, 5, {end: 20});
      assert.equal(f.begin({...grant, room: closed}), undefined);
      assert.equal(f.store.get('annotation', roomId), null);
      assert.equal((await f.detail(roomId)).session.learningStatus.goalFacts, 0);
      assert.deepEqual(f.store.list('point'), []);
      assert.deepEqual(f.store.list('card'), []);
    });

    test(name + mode + '托管的同一时段留有观察和维持判断，按一个独立窗口统计，撤权后隐藏托管证据', async t => {
      const f = notebook(t), accountIds = [ids[0]];
      const {roomId} = f.read(0, 5, 1, {accountIds});
      const grant = f.grant(accountId);
      for (let i = 0; i < 2; i++) f.begin(grant).record({phase: 'hold', action: 'hold', reason: '本轮维持'});
      f.read(0, 30, 4, {end: 15, accountIds});
      const {cards, funnel} = await f.overview();
      assert.deepEqual(cards.map(row => row.condition.action).sort(), ['hold', 'observe']);
      assert.equal(funnel.stages.find(row => row.code === 'independent').points, 1);
      assert.ok(cards.every(card => !card.eligible && card.independent === 0));
      f.read(0, 30, 4, {end: 15, accountIds, controls: []});
      const hidden = await f.detail(roomId);
      assert.equal(hidden.session.targetCostFen, null);
      assert.ok(hidden.events.every(row => !row.goal));
      assert.deepEqual(hidden.points, []);
      assert.deepEqual(hidden.decisions, []);
      assert.deepEqual((await f.overview()).cards, []);
      for (const {id, version} of cards) {
        await assert.rejects(f.request({action: 'versions', id}), {status: 403});
        await assert.rejects(f.request({action: 'pause', id, version}), {status: 409});
      }
      f.read(0, 30, 4, {end: 15, accountIds});
      assert.deepEqual((await f.overview()).cards, cards);
    });

    test(name + mode + '窗口终点已撤权，恢复后不得为缺少冻结目标的终点补配对', async t => {
      const f = notebook(t);
      const {roomId} = f.read(0, 5, 1);
      assert.ok(f.begin(f.grant(accountId)));
      f.read(0, 15, 4, {controls: [ids[1]]});
      assert.equal(f.store.get('session', roomId).goalAtObservation, undefined);
      f.read(0, 18, 5);
      f.read(0, 35, 6, {end: 20});
      const point = (await f.detail(roomId)).points.find(row => row.through === start + 5 * minute);
      assert.equal(point.actual.confounded, true);
      assert.deepEqual((await f.overview()).cards, []);
    });
  }

  test(name + '单户改整场再切回单户，目标数值相同仍按当次授权范围留存', t => {
    const f = notebook(t);
    for (const [i, accountId] of [ids[0], null, ids[0]].entries()) {
      const {roomId, observedAt} = f.read(0, 5 + i * 10, 1 + i * 3);
      assert.ok(f.begin(f.grant(accountId)));
      assert.partialDeepStrictEqual(f.store.get('annotation', roomId), {...goal, accountId, goalVersion: i + 1,
        goalAt: observedAt + 1000, goalSource: 'managed'});
      f.read(0, 6 + i * 10, 2 + i * 3);
      assert.partialDeepStrictEqual(f.store.get('session', roomId).goalAtObservation, {accountId, goalVersion: i + 1});
    }
  });

  test(name + '观察窗口内目标来源户变更，即使目标数值相同也不计入验证', async t => {
    const f = notebook(t);
    const {roomId} = f.read(0, 5, 1);
    assert.ok(f.begin(f.grant(ids[0])));
    f.read(0, 8, 2);
    assert.ok(f.begin(f.grant(null)));
    f.read(0, 30, 4, {end: 15});
    const {points: [point]} = await f.detail(roomId);
    assert.equal(point.actual.confounded, true);
    assert.match(point.actual.reason, /目标/u);
    assert.deepEqual((await f.overview()).cards, []);
  });

  if (!td) test('企业甲归因目标缺一项或冲突时不接受托管替代，两个目标都有时沿用归因证据', t => {
    for (const targets of [{targetCostFen: 1200}, {targetCount: 24}, {targetCostFen: 1201, targetCount: 24},
      {targetCostFen: 1200, targetCount: 24}]) {
      const f = notebook(t);
      const {roomId} = f.read(0, 5, 1, {targets});
      const exact = targets.targetCostFen === goal.targetCostFen && targets.targetCount === goal.targetOrders;
      assert.equal(!!f.begin(f.grant(null)), exact);
      assert.equal(f.store.get('annotation', roomId), null);
      assert.ok(f.store.list('point').every(row => row.goalSource === 'ad'));
    }
  });
}
