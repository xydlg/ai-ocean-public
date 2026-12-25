import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createServerOrders} from '../orgbravo/src/orgbravo/server-orders.mjs';

const day = '2026-12-23', at = Date.parse(day + 'T10:00:00+08:00'), deviceId = 'local-38813';
const history = {awemes: [], rooms: [], cost: [], detail: []};
const jobs = () => ({awemes: 0, rooms: 0, cost: 0, detail: 0, hotRooms: 0, hotDetails: 0, detailAdvances: 0});

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {createCenter, updateAccount, retainLimit, collectionTiming, schedule} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {createCenterSelection} = await load('center-selection');
  const {createCenterClock} = await load('center-time');
  const {roomGroups, orderSamples, saveOrders} = await load('center-rooms');
  const {createSelection} = await load('selection');
  const {createSafety} = await load('safety');
  const {scopeOf, initialPolicy} = await load('team-policy');
  const {createOcean} = await load('ocean');
  const {createCoreRead} = await load('ocean-transport');
  const {ControlError, planFor} = await load('control-evidence');
  const {assertRoomCurrent, roomIdentity} = await load('room-managed');

  async function open(t, inputs) {
    const db = new DatabaseSync(':memory:'), store = createCenterStore(db);
    let time = at - 300_000;
    const now = () => time;
    const accounts = inputs.map((_, i) => ({accountId: String(3881300 + i), name: null,
      awemes: [{awemeId: 'host_38813_' + i, name: '测试主播' + i}]}));
    const ids = accounts.map(row => row.accountId);
    const orderNames = Object.fromEntries(accounts.map(({awemes: [host]}) => [host.awemeId, host.name]));
    store.directory(accounts, now());
    const orders = company === 'orgbravo' && createServerOrders({now, tokenFile: join(tmpdir(), randomUUID())});
    const ocean = createOcean({get: createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
    const center = createCenter({db, now, ocean, orderNames, orders: orders ? orders.read : null, adScope: 'account'});
    const limit = {deviceId, principal: deviceId, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
    const access = scopeOf(limit, initialPolicy(limit, false), new Map());
    const safety = createSafety({db, now, snapshot: center.snapshot, readDetail: store.detail,
      scopeFor: id => id === deviceId && {...access, operatorId: id}});
    t.after(async () => {
      await safety.close();
      await center.close();
      if (orders) await orders.close();
      const writes = db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n;
      db.close();
      assert.equal(writes, 0);
      assert.ok(Object.values(ocean.readStats().paths).every(path => path.requests === 0));
    });
    async function verifyDirectory() {
      for (const [i, row] of store.accounts().entries()) {
        updateAccount(store, row, 'awemes', accounts[i].awemes, now(), day);
        updateAccount(store, row, 'rooms', [], now(), day, false);
        updateAccount(store, row, 'cost', 0, now(), day);
        store.save(row, 0);
      }
      await center.tick();
      assert.equal(center.health().directoryAt, now());
    }
    await verifyDirectory();
    const selection = createSelection({db, now});
    for (const {accountId, awemes: [{awemeId}]} of accounts) {
      selection.dispatch({deviceId, summary: center.snapshot(deviceId, ids), authorize: () => store.exists(accountId),
        request: {action: 'save', version: selection.version(), enabled: true, awemeId, accountIds: [accountId]}});
    }
    time = at - 150_000;
    await verifyDirectory();
    const scope = createCenterSelection(selection, retainLimit);
    const selected = stamp => scope.accounts(store.accounts(), stamp);
    const rooms = accounts.map(({awemes: [{awemeId}]}, i) => ({roomId: String(3881310 + i),
      anchorId: String(3881320 + i), awemeId, startedAt: at - 600_000, status: 'LIVING', endedAt: null}));
    const targets = ids.map((accountId, i) => ({accountId, roomId: rooms[i].roomId,
      id: String(3881330 + i), edition: 'standard', enabled: false}));

    function observe(i, stamp, spendFen, room, costFen) {
      const row = selected(stamp)[i], previous = row.data.rooms;
      updateAccount(store, row, 'rooms', [{...room, reportedSpendFen: spendFen, reportedPaid: spendFen ? 10 : 0}],
        stamp, day, false);
      scope.updated(row, previous, stamp, day);
      if (costFen !== undefined) updateAccount(store, row, 'cost', costFen, stamp, day);
      store.save(row, flags.rooms | (costFen === undefined ? 0 : flags.cost));
    }
    function record(i, stamp, spendFen, settingsAt, materialsAt) {
      const row = selected(stamp)[i], {id} = targets[i];
      const project = {id, projectId: id, awemeId: rooms[i].awemeId, enabled: true, spendFen, shows: 1000, clicks: 50,
        paid: spendFen ? 10 : 0, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidField: 'cpa_bid', bidFen: 500};
      updateAccount(store, row, 'detail', {standard: [project], marketing: [], tasks: [], materials: [],
        partial: false, issues: [], settingsAt, materialsAt}, stamp, day);
      store.save(row, flags.detail);
    }
    time = at;
    for (const [i, input] of inputs.entries()) {
      const {age, settings = age, materials = age, initial = 4000, current = initial, daily = initial} = input;
      observe(i, at - age, initial, rooms[i], daily);
      record(i, at - age, initial, at - settings, at - materials);
      observe(i, at, current, rooms[i], daily + current - initial);
    }
    if (orders) {
      const groups = roomGroups(store.accounts(), at, orderNames);
      const rows = groups.map(({query}) => ({...query, count: 10, partial: false, basis: {through: at, count: 10}}));
      assert.ok(saveOrders(store, groups, {rows, asOf: at, refreshAt: at + 80_000, partial: false},
        at, groups.map(group => orderSamples(group, at))));
    }
    const lease = {roomId: rooms[0].roomId, accountIds: [ids[0]], leaseId: '3881340'};
    const manage = action => safety.dispatch(deviceId, {action, ...lease,
      ...(action === 'startRoom' && {targetCostFen: 1000, targetOrders: 100})});
    const view = () => ({...center.snapshot(deviceId, ids), controlAccountIds: access.controlAccountIds});
    function round(busy = new Map()) {
      const timing = collectionTiming(history, time, day, time + 50_000, 3000, ocean.readStats().paths);
      const pick = schedule(selected(time), busy, time, day, null, timing, store.readLimits(), store.detailLimits(),
        new Map(), safety.roomAccounts, scope, safety.monitoredAccounts);
      const active = jobs();
      return () => {
        const task = pick(time, active, new Set());
        if (!task) return;
        for (const row of task.batch) row.started |= flags[task.kind];
        return [task.kind, ...task.batch.map(row => row.accountId)];
      };
    }
    return {store, ids, rooms, targets, lease, manage, safety, observe, record, view, round, set: value => { time = value; }};
  }

  test(company + ' 同户同抖音号换场，旧场明细与租约不能用于新场，先核日报再采设置', async t => {
    const f = await open(t, [{age: 10_000}]);
    const [id] = f.ids, [target] = f.targets;
    await f.manage('startRoom');
    const identity = roomIdentity(f.view().rooms[0]);
    assertRoomCurrent(f.view(), f.lease, identity, at);
    assert.equal(planFor(f.view(), target, at).evidenceUntil, at + 110_000);
    const room = {...f.rooms[0], roomId: '3881399', startedAt: at + 1};
    const current = {...target, roomId: room.roomId};
    f.set(at + 2);
    f.observe(0, at + 2, 100, room);
    assert.equal(f.view().accounts[0].detailAt, null);
    assert.equal(f.view().accounts[0].costAt, null);
    assert.throws(() => planFor(f.view(), current, at + 2), ControlError);
    assert.deepEqual(f.round()(), ['cost', id]);
    const row = f.store.accounts()[0];
    updateAccount(f.store, row, 'cost', 4100, at + 2, day);
    f.store.save(row, flags.cost);
    assert.deepEqual(f.round()(), ['detail', id]);
    f.record(0, at + 2, 4100, at, at + 2);
    assert.throws(() => planFor(f.view(), current, at + 2), ControlError);
    f.set(at + 3);
    f.record(0, at + 3, 4100, at + 3, at + 3);
    assert.equal(planFor(f.view(), current, at + 3).identity.startedAt, room.startedAt);
    assert.throws(() => assertRoomCurrent(f.view(), f.lease, identity, at + 3), {status: 409});
    await assert.rejects(f.manage('renewRoom'), {status: 409});
  });

  for (const daily of [0, 5000]) test(company + ' 日消耗 ' + daily + ' 分时本场从零转活，只补采一次且不延长旧设置', async t => {
    const f = await open(t, [{age: 20_000, settings: 120_000, initial: 0, current: 200, daily}]);
    const [id] = f.ids, [target] = f.targets;
    const before = f.store.accounts();
    assert.equal(f.store.data(id).detail.spendStarted, true);
    assert.equal(f.view().accounts[0].detailAt, at - 120_000);
    assert.throws(() => planFor(f.view(), target, at), ControlError);
    assert.equal(f.round(new Map([[id, flags.detail]]))(), undefined);
    f.store.deferRead('detail', {checkedAt: at, retryAt: at + 1000, failures: 1});
    assert.equal(f.round()(), undefined);
    f.set(at + 1000);
    const next = f.round();
    assert.deepEqual(next(), ['detail', id]);
    assert.equal(next(), undefined);
    assert.deepEqual(f.store.accounts(), before);
    f.record(0, at + 1000, daily + 200, at + 1000, at + 1000);
    assert.equal(f.round()(), undefined);
    assert.equal(planFor(f.view(), target, at + 1000).evidenceUntil, at + 120_000);
  });

  test(company + ' 时钟回拨时先复核在播，未来采集时间不得参与调控，单调时钟仍按原截止时间失效', async t => {
    const f = await open(t, [{age: 10_000, settings: 119_999}]);
    const [target] = f.targets, view = f.view();
    const before = f.store.accounts();
    let wall = at, tick = 0;
    const clock = createCenterClock({localNow: () => wall, monotonicNow: () => tick});
    assert.equal(planFor(view, target, clock.now()).evidenceUntil, at + 1);
    wall -= 20_000;
    tick++;
    f.set(wall);
    assert.equal(f.view().accounts[0].stale, true);
    assert.throws(() => planFor(view, target, wall), ControlError);
    assert.throws(() => planFor(f.view(), target, wall), ControlError);
    assert.deepEqual(f.round()(), ['rooms', target.accountId]);
    assert.equal(clock.now(), at + 1);
    assert.throws(() => planFor(view, target, clock.now()), ControlError);
    assert.deepEqual(f.store.accounts(), before);
  });

  test(company + ' 托管与普通户混排，最新指标与素材不能延长设置，调度不改变租约和证据', async t => {
    const f = await open(t, [{age: 5_000, settings: 119_999}, {age: 60_000, settings: 120_000}, {age: 59_999}]);
    const [managed, ordinary] = f.ids;
    await f.manage('startRoom');
    const identity = roomIdentity(f.view().rooms.find(row => row.roomId === f.lease.roomId));
    const before = f.store.accounts();
    const next = f.round();
    assert.deepEqual(next(), ['detail', managed]);
    assert.deepEqual(next(), ['detail', ordinary]);
    assert.equal(next(), undefined);
    assert.deepEqual(f.store.accounts(), before);
    assert.deepEqual(f.safety.roomAccounts(at), new Set([managed]));
    assert.deepEqual(f.safety.roomAccounts(at + 90_000), new Set());
    const view = f.view();
    assertRoomCurrent(view, f.lease, identity, at);
    assert.equal(planFor(view, f.targets[0], at).evidenceUntil, at + 1);
    assert.throws(() => planFor(view, f.targets[1], at), ControlError);
    f.set(at + 1);
    assert.throws(() => assertRoomCurrent(f.view(), f.lease, identity, at + 1), {status: 409});
    assert.throws(() => planFor(f.view(), f.targets[0], at + 1), ControlError);
  });

  test(company + ' 混合队列出队前解除托管，未到普通轮询时间的户不再提前读取', async t => {
    const f = await open(t, [{age: 20_000, settings: 61_000}, {age: 60_000}]);
    await f.manage('startRoom');
    const [managed, ordinary] = f.ids;
    const queued = f.round();
    const eligible = f.round();
    assert.deepEqual([eligible(), eligible()].sort(), [['detail', managed], ['detail', ordinary]]);
    assert.equal(eligible(), undefined);
    await f.manage('stopRoom');
    assert.deepEqual(queued(), ['detail', ordinary]);
    assert.equal(queued(), undefined);
    assert.equal(f.store.data(managed).detail.settingsAt, at - 61_000);
  });

  test(company + ' 素材满五分钟后中心快照失效，补采返回未来设置时间仍须拒绝，完整重读后恢复', async t => {
    const f = await open(t, [{age: 60_000, materials: 299_999}]);
    await f.manage('startRoom');
    const identity = roomIdentity(f.view().rooms[0]);
    const check = stamp => assertRoomCurrent(f.view(), f.lease, identity, stamp);
    check(at);
    assert.deepEqual(f.round()(), ['detail', f.ids[0]]);
    f.set(at + 1);
    const expired = f.view().accounts[0];
    assert.equal(expired.materialsAt, at - 299_999);
    assert.equal(expired.stale, true);
    assert.throws(() => check(at + 1), {status: 409});
    assert.throws(() => planFor(f.view(), f.targets[0], at + 1), ControlError);
    f.record(0, at + 1, 4000, at + 2, at + 1);
    const invalid = f.view().accounts[0];
    assert.equal(invalid.detailAt, null);
    assert.equal(invalid.metricsAt, at + 1);
    assert.equal(invalid.detailPartial, true);
    assert.ok(invalid.detailIssues.includes('invalidTime'));
    assert.throws(() => check(at + 1), {status: 409});
    assert.throws(() => planFor(f.view(), f.targets[0], at + 1), ControlError);
    f.set(at + 2);
    assert.throws(() => check(at + 2), {status: 409});
    f.record(0, at + 2, 4000, at + 2, at + 2);
    check(at + 2);
    assert.equal(planFor(f.view(), f.targets[0], at + 2).evidenceUntil, at + 120_000);
  });
}
