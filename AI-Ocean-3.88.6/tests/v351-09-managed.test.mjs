import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const day = '2026-12-18', origin = Date.parse(day + 'T12:00:00+08:00'), minute = 60_000;
const deviceId = 'local', roomId = '45901', accountId = '67902', awemeId = 'local_09', ids = [accountId];
const grant = {action: 'start', roomId, accountIds: ids, model: 'local-sqlite', targetCostFen: 2000, targetOrders: 30};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = file => import(`../${company}/src/${company}/${file}.mjs`);
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {roomGroups, visibleRooms, saveOrders, orderSamples, hasAwemes} = await load('center-rooms');
  const coverage = company === 'orgbravo' ? await load('center-coverage') : null;
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createSafety} = await load('safety');
  const {createManaged} = await load('managed');
  const {createLearning} = await load('learning');
  const {roomPlan} = await load('room-plan');
  const ordersEnabled = company === 'orgbravo';

  function workspace(t, sample) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const names = {[awemeId]: '本场主播'};
    const limit = {deviceId, principal: deviceId, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
    const policy = initialPolicy(limit, false);
    const scopeFor = id => id === deviceId && {...scopeOf(limit, policy, new Map()), operatorId: id};
    let at = origin;
    const now = () => at;
    const groups = () => roomGroups(store.accounts(), at, names);
    const learning = createLearning({db, now, scope: '4'.repeat(64), demo: false});
    const health = {directoryReady: true, ordersEnabled, safetyEnabled: true,
      knowledge: {admin: true, local: true, read: true, revision: '2'.repeat(64)}};
    const state = {spendFen: 1800, count: 2, budgetFen: 50000, bidFen: 1200, enabled: true};
    function collect(elapsed, change) {
      at = origin + elapsed * minute;
      const {spendFen, count, budgetFen, bidFen, enabled} = Object.assign(state, change);
      store.directory([{accountId, name: '本地户'}], at);
      const [account] = store.accounts();
      updateAccount(store, account, 'awemes', [{awemeId, name: names[awemeId]}], at, day);
      updateAccount(store, account, 'cost', spendFen, at, day);
      updateAccount(store, account, 'rooms', [{roomId, awemeId, anchorId: '83901', startedAt: origin - 30 * minute,
        status: 'LIVING', endedAt: null, reportedSpendFen: spendFen, reportedPaid: count}], at, day, false);
      const ad = {id: '71090', projectId: '71090', awemeId, enabled, budgetMode: 'BUDGET_MODE_DAY',
        budgetFen, bidFen, bidField: 'cpa_bid', spendFen, paid: 2, shows: 200, clicks: 30};
      updateAccount(store, account, 'detail', {standard: [ad], tasks: [], marketing: [], materials: [], partial: false}, at, day);
      store.save(account, 0);
      if (ordersEnabled) {
        const batch = groups();
        const rows = batch.map(({query}) => ({...query, count, partial: false, basis: {through: at, count}}));
        saveOrders(store, batch, {rows, asOf: at, partial: false}, at, batch.map(group => orderSamples(group, at)));
      }
    }
    function snapshot(id, allowed) {
      const {accountIds, controlAccountIds} = scopeFor(id);
      const visible = new Set(allowed.filter(key => accountIds.includes(key)));
      const rooms = visibleRooms(store, groups(), visible, names, at, ordersEnabled,
        coverage?.createSpendCoverage(store.accounts(), at, hasAwemes));
      if (!ordersEnabled) for (const room of rooms) {
        room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', ordersEnabled, adScope: 'account',
          targetCostFen: grant.targetCostFen, targetCount: grant.targetOrders}, at);
        delete room.adSamples;
      }
      const accounts = store.accounts().filter(row => visible.has(row.accountId)).map(({accountId, data}) => ({
        accountId, awemes: data.awemes.rows, detail: store.detail(accountId), detailAt: data.detail.at,
        costAt: data.cost.at, costFen: data.cost.value, stale: !data.detail.at, detailPartial: false, detailOmitted: false,
      }));
      return {company, version: '2.0', asOf: at, controlAccountIds, rooms, accounts,
        health: {...health, directoryAt: store.verifiedAt()}};
    }
    const view = () => snapshot(deviceId, ids);
    for (let n = -25; n <= 0; n++) {
      collect(n, sample?.(n));
      learning.observe(view());
    }
    const safety = createSafety({db, now, snapshot, readDetail: store.detail, scopeFor});
    db.exec('CREATE TABLE decisions(at INTEGER, input TEXT, instructions TEXT) STRICT');
    const evaluate = db.prepare(`INSERT INTO decisions VALUES(?,?,?)
      RETURNING CASE WHEN json_extract(input,'$.本场消耗分') >
        coalesce(json_extract(input,'$.目标实单成本分'), json_extract(input,'$.目标付费成本分')) *
        coalesce(json_extract(input,'$.本场实单数'), json_extract(input,'$.本场归因付费次数'))
        AND json_extract(input,'$.广告户[0].当日广告[0].已开启')
        THEN json_object('action','pause','index',1) ELSE json_object('action','hold') END AS text`);
    const renewals = [], inspections = [];
    const manager = createManaged({now, lifetime: t.signal, learning,
      readState(scope, signal) {
        signal.throwIfAborted();
        const current = view();
        learning.observe(current);
        if (scope === undefined) inspections.push(at);
        return current;
      },
      refreshRoom: keys => keys.forEach(key => store.request(key, flags.detail)),
      async send({request}, signal) {
        signal.throwIfAborted();
        const data = await safety.dispatch(deviceId, request);
        if (request.action === 'renewRoom') renewals.push(at);
        return {ok: true, data};
      },
      async chat({input, instructions, beforeSend, signal}) {
        await beforeSend(signal);
        signal.throwIfAborted();
        return {...evaluate.get(at, input, instructions)};
      },
    });
    t.after(async () => {
      await manager.close();
      await safety.close();
      db.close();
    });
    const calls = () => db.prepare('SELECT * FROM decisions ORDER BY rowid').all();
    const status = async () => (await manager.dispatch({action: 'status'}, t.signal)).sessions[0];
    async function until(condition) {
      for (;;) {
        const session = await status();
        if (condition(session)) return session;
        assert.equal(session.state, 'running', session.message);
        await delay(10, undefined, {signal: t.signal});
      }
    }
    const ready = () => until(row => row.nextAt > at && /维持|跳过/u.test(row.message));
    async function advance(n, change) {
      collect(n, change);
      await until(() => renewals.at(-1) === at);
      if (n % 2 === 0) return ready();
    }
    async function start() {
      await manager.dispatch(grant, t.signal);
      return ready();
    }
    return {calls, renewals, inspections, start, advance, db, collect, manager, health, view, now, store, until, safety};
  }

  test(company + ' 同一场次连续刷新十分钟，逐轮核验和续租，仅首轮与到期调用', {timeout: 20000}, async t => {
    const f = workspace(t);
    await f.start();
    for (let n = 1; n <= 10; n++) await f.advance(n);
    const minutes = times => times.map(at => (at - origin) / minute);
    const calls = minutes(f.calls().map(row => row.at));
    t.diagnostic(`完整核验 ${f.inspections.length} 轮，续租 ${f.renewals.length} 次，本地决策调用 ${calls.length} 次，分钟 ${calls.join('、')}`);
    assert.deepEqual(minutes(f.inspections), [0, 2, 4, 6, 8, 10]);
    assert.deepEqual(minutes(f.renewals), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(calls, [0, 10]);
    for (const {at, input, instructions} of f.calls()) {
      const data = JSON.parse(input);
      assert.equal(data.本场最近核算时段.length, 2);
      assert.deepEqual(data.本场同截止增量窗口.map(row => row.窗口分钟), [5, 10, 20]);
      assert.ok(data.本场同截止增量窗口.every(row => row.截止毫秒 === at));
      assert.match(instructions, /仅辅助判断整场趋势/u);
    }
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  });

  test(company + ' 有效增量、广告配置和权限版本变化唤醒，撤销中心租约后停止', {timeout: 22000}, async t => {
    const f = workspace(t);
    await f.start();
    const changes = new Map([[4, {budgetFen: 51000}], [8, {enabled: false}], [10, {spendFen: 1801}], [12, {count: 3}]]);
    for (let n = 1; n <= 12; n++) {
      if (n === 6) f.health.knowledge.revision = '6'.repeat(64);
      const row = await f.advance(n, changes.get(n));
      if (row) assert.equal(row.nextAt, f.now() + 2 * minute);
      if (n === 2) {
        assert.match(row.message, /跳过/u);
        await delay(1050, undefined, {signal: t.signal});
        assert.equal(f.inspections.length, 2);
      }
    }
    assert.deepEqual(f.calls().map(row => (row.at - origin) / minute), [0, 4, 6, 8, 10, 12]);
    const {leaseId} = f.db.prepare('SELECT leaseId FROM td_safety_room_lease').get();
    await f.safety.dispatch(deviceId, {action: 'stopRoom', roomId, accountIds: ids, leaseId});
    f.collect(13);
    await f.until(row => row.state === 'error');
    assert.equal(f.calls().length, 6);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  });

  test(company + ' 总量不变时增量移出窗口也唤醒，场次、户日报和广告同步回退仍按峰值续租', {timeout: 12000}, async t => {
    const f = workspace(t, n => ({spendFen: n < -4 ? 1500 : 1800}));
    await f.start();
    for (let n = 1; n <= 6; n++) await f.advance(n);
    assert.deepEqual(f.calls().map(({at, input}) => {
      const data = JSON.parse(input);
      return [(at - origin) / minute, data.本场消耗分, ...data.本场同截止增量窗口.map(row => row.新增消耗分)];
    }), [[0, 1800, 300, 300, 300], [2, 1800, 0, 300, 300], [6, 1800, 0, 0, 300]]);
    await f.advance(7, {spendFen: 1700});
    const {rooms: [room], accounts: [account]} = f.view();
    assert.equal(room.sessionSpendFen, 1800);
    assert.equal(room.reportRegressed, undefined);
    assert.equal(room.reportHold, undefined);
    assert.equal(account.costFen, 1800);
    assert.equal(account.detail.standard[0].spendFen, 1800);
    assert.equal(f.db.prepare('SELECT renewedAt FROM td_safety_room_lease').get().renewedAt, f.now());
    assert.equal(f.calls().length, 3);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  });

  test(company + ' 已读明细失效须刷新，补齐后重新分析，不能沿用缺读前的维持', {timeout: 8000}, async t => {
    const f = workspace(t);
    await f.start();
    await f.advance(1);
    f.collect(2);
    const [account] = f.store.accounts();
    f.store.clearDetail(accountId);
    account.data.detail = {};
    f.store.save(account, flags.detail);
    const pending = await f.until(row => row.nextAt === f.now() + 5000);
    assert.match(pending.message, /刷新/u);
    assert.equal(f.calls().length, 1);
    f.collect(2.1);
    await f.until(row => row.nextAt > f.now() && row.message.includes('维持'));
    assert.equal(f.calls().length, 2);
    assert.equal(f.inspections.length, 3);
  });

  test(company + ' 同值换广告、模板变更、目标变更和证据变化均可区分，单纯刷新时间不触发', t => {
    const f = workspace(t);
    const card = {accountId, edition: 'marketing', templateId: 'local_09', fingerprint: 'ab'.repeat(32), awemeId,
      budgetFen: 20000, bidFen: 1200, expiresAt: origin + 60000};
    const plan = (state, request, templates) => roomPlan(state, request, f.now(), templates).readings;
    const original = plan(f.view(), grant, [card]);
    f.collect(0.5);
    assert.equal(plan(f.view(), grant, [card]), original);
    assert.notEqual(plan(f.view(), {...grant, targetOrders: 31}, [card]), original);
    assert.notEqual(plan(f.view(), {...grant, targetCostFen: 2001}, [card]), original);
    assert.notEqual(plan(f.view(), grant, [{...card, fingerprint: 'cd'.repeat(32)}]), original);
    assert.notEqual(plan(f.view(), grant, []), original);
    for (const patch of [{id: '71099', projectId: '71099'}, {bidFen: 1201}, {budgetFen: 48000},
      {enabled: false}, {paid: 3}, {clicks: 31}, {spendFen: 1801}, {status: 'TERMINAL'}, {bidField: 'bid'}]) {
      const current = f.view();
      Object.assign(current.accounts[0].detail.standard[0], patch);
      assert.notEqual(plan(current, grant, [card]), original, JSON.stringify(patch));
    }
    f.health.managedOnly = true;
    assert.notEqual(plan(f.view(), grant, [card]), original);
    const current = f.view();
    current.controlAccountIds = [];
    assert.throws(() => plan(current, grant, [card]), {status: 403});
  });
}
