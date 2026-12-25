import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createServerOrders} from '../orgbravo/src/orgbravo/server-orders.mjs';

const day = '2026-12-23', at = Date.parse(day + 'T10:00:00+08:00'), deviceId = 'shared-38815';
const history = {awemes: [], cost: [], rooms: [], detail: []};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {createCenter, collectionTiming, retainLimit, schedule, updateAccount} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {createCenterSelection} = await load('center-selection');
  const {roomGroups, orderSamples, saveOrders} = await load('center-rooms');
  const {createSelection} = await load('selection');
  const {createSafety} = await load('safety');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createOcean} = await load('ocean');
  const transport = await load('ocean-transport');

  async function prepare(t, {single = false, separate = false, crossRoom = false, firstProbe = false, age = 60_000,
    settings = age, pages = [10, 6], spend = [4000, 0], incomplete = false} = {}) {
    const db = new DatabaseSync(':memory:'), store = createCenterStore(db);
    let time = at - 299_000;
    const now = () => time;
    const hosts = Array.from({length: 18}, (_, i) => ({awemeId: 'local15_' + i, name: '本地核验' + i}));
    const active = single ? 1 : 2;
    const rows = Array.from({length: active + 4}, (_, i) => ({accountId: String(3881510 + i), name: null,
      awemes: i === 0 ? hosts.slice(0, 14) : i < active ? [hosts[0]] : [hosts[14 + i - active]]}));
    const ids = rows.map(row => row.accountId);
    const orderNames = Object.fromEntries(hosts.map(host => [host.awemeId, host.name]));
    store.directory(rows, time);
    for (const [i, row] of store.accounts().entries()) {
      updateAccount(store, row, 'awemes', rows[i].awemes, time, day);
      updateAccount(store, row, 'rooms', [], time, day, false);
      updateAccount(store, row, 'cost', 0, time, day);
      store.save(row, 0);
    }
    const get = transport.createCoreRead({});
    const ocean = createOcean({get, readAccounts: async () => store.snapshotAccounts()});
    const orders = company === 'orgbravo' && createServerOrders({now, tokenFile: join(tmpdir(), randomUUID())});
    const center = createCenter({db, now, ocean, orderNames, orders: orders ? orders.read : null, adScope: 'account',
      managedAccounts: stamp => safety.roomAccounts(stamp), monitoredAccounts: stamp => safety.monitoredAccounts(stamp)});
    const limit = {deviceId, principal: deviceId, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
    const rights = scopeOf(limit, initialPolicy(limit, false), new Map());
    const safety = createSafety({db, now, snapshot: center.snapshot, readDetail: store.detail,
      scopeFor: id => id === deviceId && {...rights, operatorId: id}});
    t.after(async () => {
      await safety.close();
      await center.close();
      if (orders) await orders.close();
      const writes = db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n;
      db.close();
      assert.equal(writes, 0);
      for (const entry of Object.values(ocean.readStats().paths)) assert.equal(entry.requests, 0);
    });
    await center.tick();
    const selection = createSelection({db, now});
    const summary = center.snapshot(deviceId, ids);
    for (const {awemeId} of hosts) {
      const accountIds = rows.filter(row => row.awemes.some(link => link.awemeId === awemeId)).map(row => row.accountId);
      selection.dispatch({deviceId, summary, authorize: () => accountIds.every(id => store.exists(id)),
        request: {action: 'save', version: selection.version(), enabled: true, awemeId, accountIds}});
    }
    time = at;
    const scope = createCenterSelection(selection, retainLimit);
    const roomId = '3881610';
    for (const [i, row] of scope.accounts(store.accounts(), at).entries()) {
      assert.equal(row.selectedAwemes.size, i === 0 ? 14 : 1);
      if (firstProbe && i === 1) continue;
      function observe(rooms, stamp) {
        const prior = row.data.rooms;
        updateAccount(store, row, 'rooms', rooms, stamp, day, false);
        scope.updated(row, prior, stamp, day);
      }
      if (i >= active) {
        observe([], at);
        store.save(row, flags.rooms);
        continue;
      }
      const other = separate && i === 0, {awemeId} = hosts[other ? 1 : 0];
      const spendFen = spend[i], paid = spendFen ? 10 : 0, stamp = at - age;
      const room = {roomId: other ? '3881611' : roomId, anchorId: other ? '3881711' : '3881710', awemeId,
        status: 'LIVING', startedAt: at - 600_000, endedAt: null, reportedSpendFen: spendFen, reportedPaid: paid};
      const rooms = crossRoom && i === 0 ? [room, {...room, roomId: '3881612', anchorId: '3881712',
        awemeId: hosts[1].awemeId, reportedSpendFen: 0, reportedPaid: 0}] : [room];
      observe(rooms, stamp);
      updateAccount(store, row, 'cost', spendFen, stamp, day);
      const id = String(3881810 + i);
      const project = {id, projectId: id, awemeId, enabled: true, spendFen, shows: 5000, clicks: 100, paid,
        budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidField: 'cpa_bid', bidFen: 500};
      const issues = incomplete && i === 1 ? ['standardList'] : [];
      updateAccount(store, row, 'detail', {standard: [project], marketing: [], tasks: [], materials: [],
        partial: issues.length > 0, issues, settingReads: {pages: pages[i], promotions: 1},
        settingsAt: at - settings, materialsAt: stamp}, stamp, day);
      observe(rooms, at);
      updateAccount(store, row, 'cost', spendFen, at, day);
      store.save(row, flags.rooms | flags.cost | flags.detail);
    }
    const accounts = scope.accounts(store.accounts(), at);
    assert.deepEqual(accounts.map(row => row.liveAwemes.size),
      [crossRoom ? 2 : 1, ...(!single ? [Number(!firstProbe)] : []), 0, 0, 0, 0]);
    if (!single) {
      assert.ok(accounts[0].selectedAwemes.has(hosts[0].awemeId));
      assert.equal(accounts[0].liveAwemes.intersection(accounts[1].liveAwemes).size, Number(!separate && !firstProbe));
    }
    const accountIds = ids.slice(0, active);
    function recordOrders() {
      if (orders) {
        const groups = roomGroups(store.accounts(), at, orderNames);
        const rows = groups.map(({query}) => ({...query, count: 10, partial: false, basis: {through: at, count: 10}}));
        assert.ok(saveOrders(store, groups, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at,
          groups.map(item => orderSamples(item, at))));
      }
    }
    async function monitor() {
      recordOrders();
      await safety.dispatch(deviceId, {action: 'configure', roomId, accountId: ids[0],
        roomLimitFen: 100_000, accountLimitFen: 100_000, maxCostFen: 3000, noOrderMinutes: 20, durationMinutes: 30});
      assert.deepEqual(safety.monitoredAccounts(at), new Set([ids[0]]));
    }
    async function manage() {
      recordOrders();
      await safety.dispatch(deviceId, {action: 'startRoom', roomId, accountIds, leaseId: '3881910',
        targetCostFen: 1000, targetOrders: 100});
      assert.deepEqual(safety.roomAccounts(at), new Set(accountIds));
    }
    function round(elapsed) {
      time = at + elapsed;
      const timing = collectionTiming(history, time, day, time + 50_000, 3000, ocean.readStats().paths);
      const before = store.accounts(), accounts = scope.accounts(store.accounts(), time);
      const next = schedule(accounts, new Map(), time, day, null, timing, store.readLimits(), store.detailLimits(),
        new Map(), safety.roomAccounts, scope, safety.monitoredAccounts);
      const jobs = {cost: 0, rooms: 0, awemes: 0, detail: 0, hotDetails: 0, hotRooms: 0, detailAdvances: 0};
      const result = {rooms: [], detail: [], cost: []};
      for (;;) {
        const task = next(time, jobs, new Set());
        if (!task) break;
        for (const row of task.batch) {
          assert.equal(row.started & flags[task.kind], 0);
          row.started |= flags[task.kind];
          row.busy |= flags[task.kind];
          result[task.kind].push(ids.indexOf(row.accountId));
        }
      }
      assert.deepEqual(store.accounts(), before);
      const aligned = accounts.flatMap((row, i) => row.aligned ? [i] : []);
      return {...result, aligned};
    }
    return {round, manage, monitor, ids, store};
  }

  const interval = company === 'orgbravo' ? 32_000 : 48_000;

  test(company + ' 两户分别选中 14 个和 1 个抖音号，同号在播时按实际批数延长场次轮询', async t => {
    const {round, store, ids} = await prepare(t);
    assert.deepEqual(ids.slice(0, 2).map(id => store.data(id).detail.settingReads.pages), [10, 6]);
    assert.equal(store.data(ids[1]).detail.noSpend, true);
    const before = round(20_000);
    assert.deepEqual(before.aligned, [0, 1]);
    assert.deepEqual(before.rooms, []);
    assert.deepEqual(before.detail, []);
    const last = round(interval - 1);
    assert.deepEqual(last.rooms, []);
    assert.deepEqual(last.cost, [0, 1]);
    assert.deepEqual(round(interval).rooms, [0, 1]);
    assert.deepEqual(round(60_000).rooms.filter(i => i >= 2), [5]);
  });

  test(company + ' 同组有消耗和零消耗户按 96 秒复读，效果单独更新不能延长设置', async t => {
    for (const [age, settings] of [[95_999, 95_999], [96_000, 96_000], [5000, 96_000]]) {
      const {round, ids, store} = await prepare(t, {age, settings});
      const result = round(0);
      assert.deepEqual(result.aligned, [0, 1]);
      assert.deepEqual(result.detail, settings === 96_000 ? [0, 1] : []);
      for (const id of ids.slice(0, 2)) {
        const detail = store.data(id).detail;
        assert.equal(detail.at, at - age);
        assert.equal(detail.settingsAt, at - settings);
        assert.equal(detail.materialsAt, at - age);
      }
    }
  });

  test(company + ' 在播回执满 20 秒时设置恰好到期，按新轮询间隔核实后仍可读取两户明细', async t => {
    const {round, store, ids} = await prepare(t, {age: 10_000, settings: 76_000});
    assert.deepEqual(round(19_999).detail, []);
    const result = round(20_000);
    assert.deepEqual(result.rooms, []);
    assert.deepEqual(result.detail, [0, 1]);
    for (const id of ids.slice(0, 2)) {
      assert.equal(store.data(id).rooms.at, at);
      assert.equal(store.data(id).detail.settingsAt, at - 76_000);
    }
  });

  test(company + ' 仅选中同号但实际在播号不重叠，或者只有单户在播，均保持 20 秒复查', async t => {
    for (const options of [{separate: true}, {single: true}]) {
      const {round} = await prepare(t, options);
      assert.deepEqual(round(19_999).rooms, []);
      const due = round(20_000);
      assert.deepEqual(due.rooms, options.single ? [0] : [0, 1]);
      assert.deepEqual(due.aligned, []);
    }
  });

  test(company + ' 同户跨两场并与第二户共播，按户去重，剩余读取不足时不抵扣', async t => {
    const {round, ids, store} = await prepare(t, {crossRoom: true});
    assert.deepEqual(round(20_000).aligned, [0, 1]);
    assert.deepEqual(round(interval - 1).rooms, []);
    assert.deepEqual(round(interval).rooms.toSorted(), [0, 1]);
    store.replace(deviceId, new Set([ids[1]]));
    assert.deepEqual(round(20_000).aligned, []);
    const overflow = await prepare(t, {crossRoom: true, pages: [company === 'orgbravo' ? 20 : 12, 6]});
    assert.deepEqual(overflow.round(20_000).aligned, []);
    assert.deepEqual(overflow.round(20_000).rooms.toSorted(), [0, 1]);
  });

  test(company + ' 同轮两个明细任务错峰，不推迟场次读取', async () => {
    using db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const source = createOcean({get: transport.createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
    const timing = collectionTiming(history, at, day, at + 50_000, 3000, source.readStats().paths);
    assert.ok(timing.canStart('detail', at, 0));
    timing.started('detail', at);
    assert.equal(timing.canStart('detail', at + 1199, 1), false);
    assert.equal(timing.canStart('rooms', at, 0), true);
    assert.equal(timing.canStart('detail', at + 1200, 1), true);
    for (const path of Object.values(source.readStats().paths)) assert.equal(path.requests, 0);
  });

  test(company + ' 跨轮明细仍按上轮启动时刻错峰，时间回拨不冻结场次采集', () => {
    using db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const source = createOcean({get: transport.createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
    const round = time => collectionTiming(history, time, day, time + 50_000, 3000, source.readStats().paths, at);
    assert.equal(round(at + 1000).canStart('rooms', at + 1000, 0), true);
    assert.equal(round(at + 1199).canStart('detail', at + 1199, 0), false);
    assert.equal(round(at + 1200).canStart('detail', at + 1200, 0), true);
    assert.equal(round(at - 1).canStart('detail', at - 1, 0), true);
    for (const path of Object.values(source.readStats().paths)) assert.equal(path.requests, 0);
  });

  test(company + ' 整场真实托管租约保留 20 秒在播复查及一分钟明细周期', async t => {
    const {round, manage} = await prepare(t);
    await manage();
    assert.deepEqual(round(0).detail, [0, 1]);
    assert.deepEqual(round(19_999).rooms, []);
    const due = round(20_000);
    assert.deepEqual(due.aligned, []);
    assert.deepEqual(due.rooms, [0, 1]);
  });

  test(company + ' 同组有独立监控、已关注或清单不完整的户，不能借用该组的场次额度', async t => {
    for (const mode of ['monitor', 'watch', 'incomplete']) {
      const {round, monitor, ids, store} = await prepare(t, {incomplete: mode === 'incomplete'});
      if (mode === 'monitor') await monitor();
      if (mode === 'watch') store.replace(deviceId, new Set([ids[0]]));
      const result = round(20_000);
      assert.deepEqual(result.rooms.toSorted(), [0, 1], mode);
      assert.deepEqual(result.aligned, [], mode);
    }
  });

  test(company + ' 主投清单多一页跨过 32 秒或 48 秒可承受的上限，按临界值选择轮询间隔', async t => {
    const [short, long] = company === 'orgbravo' ? [11, 19] : [6, 11];
    for (const [pages, ms] of [[short, 32_000], [short + 1, 48_000], [long, 48_000], [long + 1, 20_000]]) {
      const {round} = await prepare(t, {pages: [pages, 6]});
      assert.deepEqual(round(ms - 1).rooms, [], String(pages));
      const due = round(ms);
      assert.deepEqual(due.rooms, [0, 1], String(pages));
      assert.deepEqual(due.aligned, ms === 20_000 ? [] : [0, 1]);
    }
  });

  test(company + ' 首次发现关联户立即扩查，已有同组收到手动复查也不等待轮询', async t => {
    const first = await prepare(t, {firstProbe: true});
    assert.deepEqual(first.round(0).rooms, [1]);
    const {round, ids, store} = await prepare(t);
    assert.deepEqual(round(0).rooms, []);
    store.request(ids[1], flags.rooms);
    assert.deepEqual(round(1).rooms, [1]);
    assert.deepEqual(round(20_000).rooms.toSorted(), [0, 1]);
  });

  test(company + ' 读取额度充足或延长至 48 秒也不足时，不延长同组轮询', async t => {
    for (const [pages, expected] of [[[3, 3], [0, 1]], [[40, 30], []]]) {
      const {round} = await prepare(t, {pages, spend: [4000, 1000]});
      const due = round(20_000);
      assert.deepEqual(due.aligned, expected);
      assert.deepEqual(due.rooms, [0, 1]);
    }
  });
}
