import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as drain} from 'node:timers/promises';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const accountId = '3851001', accountIds = [accountId], roomId = '3851002', anchorId = '3851003', id = '3851004';
const device = 'local', awemeId = 'local_host', scope = 'c'.repeat(64);
const origin = Date.parse('2026-12-22T12:00:00+08:00'), goal = {targetCostFen: 2000, targetOrders: 30};

function history(store, windowSamples, stance, action) {
  const current = store.get('session', roomId), cardId = randomUUID();
  const condition = {binding: current.binding, accountId, action, edition: 'standard', stage: 'opening',
    band: 'within', ...goal, product: '', promotion: false};
  store.transaction(() => {
    for (let day = 5; day > 0; day--) {
      const prior = String(Number(roomId) + day * 100);
      const startedAt = current.startedAt - day * 86_400_000;
      const through = startedAt + 600_000, endedAt = through + 600_000, at = endedAt + 900_000;
      const point = {...condition, roomId: prior, id: randomUUID(), startedAt, through, at: through, spendFen: 1800, orders: 2,
        ...(current.spendScope && {spendScope: current.spendScope, orderScope: current.orderScope, spendCoverage: current.spendCoverage})};
      const live = {...current, ...goal, roomId: prior, startedAt, firstSeenAt: through, evidenceAt: through,
        observedAt: through, ordersAt: through, sessionSpendFen: point.spendFen, orderCount: point.orders,
        paired: {firstAt: through, through, spendFen: point.spendFen, orderCount: point.orders, unmatchedSpendFen: 0}};
      const spendFen = point.spendFen + (stance === 'over' ? 5000 : 1000);
      const session = {...live, status: 'END', endedAt, observedAt: at, ordersAt: at, evidenceAt: at, mature: true,
        sessionSpendFen: spendFen, orderCount: 3,
        paired: {firstAt: endedAt, through: endedAt, spendFen, orderCount: 3, unmatchedSpendFen: 0}};
      store.append('session', prior, session, at);
      if (day === 5) {
        store.append('card', cardId, {id: cardId, version: 1, origin: 'manual', mode: 'auto', sourceRoomId: prior,
          createdAt: at, updatedAt: at, text: '核对调控后新增消耗', condition, stance, anchorId, awemeId, accountIds}, at);
        continue;
      }
      const [sample] = windowSamples({session, facts: [live, session], points: [point], decisions: [], at});
      assert.ok(sample.mature && !sample.confounded);
      store.append('sample', sample.id, sample, at);
    }
  });
  return cardId;
}

for (const company of ['orgbravo', 'orgalpha']) for (const legacy of [true, false]) {
  const root = legacy ? '../../AI-Ocean-3.88.5' : '..';
  const action = legacy ? 'enable' : 'pause';
  const load = name => import(`${root}/${company}/src/${company}/${name}.mjs`);
  const td = company === 'orgbravo';
  const {createDeskOperations} = await load('desk-ops');
  const {createLearning} = await load('learning');
  const {createLearningStore} = await load('learning-store');
  const {windowSamples} = await load('learning-evidence');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createLoopbackWriter} = await load('writer');
  const spi = await load('spi-protocol');

  function snapshotAt(at) {
    const spendFen = at === origin ? 1800 : 5000;
    const room = {company, roomId, anchorId, awemeId, accountIds, learningKey: 'a'.repeat(64), partial: !td,
      startedAt: origin - 600_000, endedAt: null, status: 'LIVING', observedAt: at, anchorName: '本地主播',
      spendByAccount: [{accountId, at, fen: spendFen}]};
    if (td) Object.assign(room, {ordersAt: at, orderCount: 2, sessionSpendFen: spendFen,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      costBasis: {firstAt: at, through: at, spendFen, orderCount: 2, unmatchedSpendFen: 0}});
    else {
      room.adEligible = true;
      room.adSamples = [{accountId, at, fen: spendFen, paid: 2}];
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false,
        targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
      delete room.adSamples;
    }
    const ad = {id, projectId: id, awemeId, enabled: false, spendFen: 0, paid: 0, shows: 0, clicks: 0,
      budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50000, bidFen: 1200, bidField: 'cpa_bid'};
    const active = {...ad, id: '3851005', projectId: '3851005', enabled: true, spendFen, paid: 2, shows: 200, clicks: 30};
    const accounts = [{accountId, awemes: [{awemeId, name: room.anchorName}], detailAt: at, costAt: at,
      costFen: spendFen, stale: false, detailPartial: false, detailOmitted: false,
      detail: {standard: [ad, active], marketing: [], tasks: [], materials: [], partial: false}}];
    return {company, asOf: at, version: '2.0', rooms: [room], accounts, controlAccountIds: accountIds,
      health: {directoryReady: true, directoryAt: at, ordersEnabled: td, safetyEnabled: true, knowledgeAccountIds: accountIds,
        knowledge: {admin: true, local: true, read: true, revision: 'f'.repeat(64)}}};
  }

  for (const stance of ['over', 'within']) {
    const scenario = legacy ? (stance === 'over' ? '旧版否决开启后继续托管并保留初判' : '旧版保留开启建议时仍须核实放量权限') :
      (stance === 'over' ? '禁止旧开启授权，超标历史不介入暂停，按最新数据重判' : '禁止旧开启授权，达标历史不介入暂停，按最新数据重判');
    test(company + ' 单户历史复核期间成本超标，' + scenario, async t => {
      const db = new DatabaseSync(':memory:');
      let at = origin;
      const now = () => at, snapshot = () => snapshotAt(at);
      const learning = createLearning({db, scope, now, demo: false});
      const store = createLearningStore({db, scope});
      const limit = {deviceId: device, principal: device, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
      const rights = scopeOf(limit, initialPolicy(limit, false), new Map());
      const scopeFor = key => key === device && {...rights, operatorId: device};
      const readDetail = () => snapshot().accounts[0].detail;
      const safety = createSafety({db, now, snapshot, readDetail, scopeFor});
      const write = createLoopbackWriter({appId: spi[company + 'AppId'], now, port: 1, socketPath: '/dev/null/unused.sock'});
      const ops = createOperations({db, now, snapshot, readDetail, safety, write, refresh: readDetail,
        controlIdsFor: () => rights.controlAccountIds});
      const calls = [], commands = [];
      const evaluate = db.prepare(`SELECT CASE WHEN json_extract(?1,'$.task')='comparison'
        THEN json_object('hold',json(CASE WHEN json_extract(?1,'$.cards[0].stance')='over'
          AND json_extract(?1,'$.cards[0].support')>=4 THEN 'true' ELSE 'false' END),
          'cards',json_array(json_object('index',json_extract(?1,'$.cards[0].index'),'use',json('true'),'reason','support')),
          'forecast',json_object('hold',NULL,'chosen',NULL,'review','next'))
        WHEN json_extract(?1,'$.当日授权对象[0].允许开启') THEN json_object('action','enable','index',1)
        WHEN json_extract(?1,'$.当日授权对象[0].允许暂停') THEN json_object('action','pause','index',1)
        ELSE json_object('action','hold') END AS text`);
      const desk = createDeskOperations({now, learning, readState: snapshot, lifetime: t.signal,
        async send(body, signal) {
          signal.throwIfAborted();
          commands.push(body.action);
          assert.ok(['claimManaged', 'releaseManaged', 'renewManaged'].includes(body.action));
          return ops.dispatch(device, body);
        },
        async chat({input, beforeSend, signal}) {
          await beforeSend(signal);
          const request = JSON.parse(input);
          calls.push(request);
          const answer = evaluate.get({'?1': input});
          if (!legacy || request.task === 'comparison') at += 1000;
          return {...answer};
        }});
      try {
        const view = snapshot(), options = {view, signal: t.signal};
        learning.observe(view);
        const {settings: [{roomToken, updatedAt}]} = await learning.request({action: 'overview'}, options);
        const cardId = history(store, windowSamples, stance, action);
        await learning.request({action: 'settings', roomId, roomToken, updatedAt, history: true, trial: false}, options);
        const request = {action: 'start', roomId, accountId, model: 'local-sqlite', ...goal, ...(!td && {history: true}),
          targets: [{edition: 'standard', id, enable: true, pause: false}], durationMinutes: 10, maxActions: 1};
        if (!legacy) {
          await assert.rejects(desk.managed(request, t.signal), {status: 409, message: /单户托管仅支持暂停或下调/u});
          assert.deepEqual(commands, []);
          assert.deepEqual(calls, []);
          request.targets = [{edition: 'standard', id: '3851005', enable: false, pause: true}];
        }
        await desk.managed(request, t.signal);
        await drain();
        const {sessions: [row]} = await desk.managed({action: 'status'}, t.signal);
        const [decision] = store.list('decision', {roomId});
        assert.equal(row.actions, 0);
        assert.equal(db.prepare('SELECT count(*) n FROM td_control_receipt').get().n, 0);
        if (!legacy) {
          assert.equal(calls.length, 1);
          assert.partialDeepStrictEqual(calls[0].当日授权对象[0], {允许开启: false, 允许暂停: true});
          assert.equal(row.state, 'running', row.message);
          assert.deepEqual(commands, ['claimManaged']);
          assert.match(row.message, /已更新，本轮未提交/u);
          assert.equal(row.nextAt, origin + 120_000);
          assert.partialDeepStrictEqual(decision, {initialAction: 'pause', phase: 'skipped', requestId: null});
          assert.match(decision.comparison, /暂停和下调不等待历史复核/u);
          return;
        }
        assert.equal(calls.length, 2, row.message + ' ' + decision?.comparison);
        assert.partialDeepStrictEqual(calls[1], {task: 'comparison', cards: [{stance, support: 4}]});
        if (stance === 'within') {
          assert.equal(row.state, 'error');
          assert.match(row.message, /不符合本场托管授权/);
          assert.deepEqual(commands, ['claimManaged', 'releaseManaged']);
          return;
        }
        assert.equal(row.state, 'running', row.message);
        assert.deepEqual(commands, ['claimManaged']);
        assert.match(row.message, /维持/);
        assert.partialDeepStrictEqual(decision, {initialAction: action, action: 'hold', phase: 'hold',
          forecastSource: 'comparison', requestId: null, targetId: null, adopted: [cardId]});
        assert.match(decision.reason, /历史辅助复核后维持/);
      } finally {
        await desk.close();
        await ops.close();
        await safety.close();
        db.close();
      }
    });
  }
}
