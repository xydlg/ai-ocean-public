import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createServerOrders} from '../orgbravo/src/orgbravo/server-orders.mjs';

const day = '2026-12-23', at = Date.parse(day + 'T10:00:00+08:00'), deviceId = 'capacity-38815';
const history = {awemes: [], cost: [], rooms: [], detail: []};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {createCenter, collectionTiming, retainLimit, schedule, updateAccount} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {createCenterSelection} = await load('center-selection');
  const {managedCapacity} = await load('center-capacity');
  const {roomGroups, orderSamples, saveOrders} = await load('center-rooms');
  const {createSelection} = await load('selection');
  const {createSafety} = await load('safety');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createMaintenance} = await load('maintenance');
  const {createOcean} = await load('ocean');
  const {oceanPaths} = await load('ocean-data');
  const {readLimit} = await load('ocean-throttle');
  const transport = await load('ocean-transport');
  const createThrottle = transport.createOrgbravoReadThrottle ?? transport.createOrgalphaReadThrottle;
  const appId = (await load('spi-protocol'))[company + 'AppId'];

  async function prepare(t, ages) {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'capacity-38815-')));
    const db = new DatabaseSync(':memory:'), store = createCenterStore(db);
    let time = at - 180_000;
    const now = () => time;
    const rows = ages.map((_, i) => ({accountId: String(3881500 + i), name: null,
      awemes: [{awemeId: 'local_38815_' + i, name: '本地主播' + i}]}));
    const ids = rows.map(row => row.accountId);
    const orderNames = Object.fromEntries(rows.map(({awemes: [host]}) => [host.awemeId, host.name]));
    store.directory(rows, time);
    for (const [i, row] of store.accounts().entries()) {
      updateAccount(store, row, 'awemes', rows[i].awemes, time, day);
      updateAccount(store, row, 'rooms', [], time, day, false);
      updateAccount(store, row, 'cost', 0, time, day);
      store.save(row, 0);
    }
    const throttle = createThrottle({[oceanPaths.report]: {qpm: 32}});
    const get = transport.createOceanTransport({throttle, appId, socketPath: '', root: 'http://127.0.0.1:1/open_api/',
      apiTimeoutMs: 1000, grantTimeoutMs: 1000, maxResponseBytes: 1024});
    const ocean = createOcean({get, readAccounts: async () => store.snapshotAccounts()});
    const orders = company === 'orgbravo' && createServerOrders({now, tokenFile: join(directory, 'unused')});
    const center = createCenter({db, now, ocean, orderNames, orders: orders ? orders.read : null, adScope: 'account',
      managedAccounts: stamp => safety.roomAccounts(stamp), monitoredAccounts: stamp => safety.monitoredAccounts(stamp)});
    const limit = {deviceId, principal: deviceId, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
    const rights = scopeOf(limit, initialPolicy(limit, false), new Map());
    const safety = createSafety({db, now, snapshot: center.snapshot, readDetail: store.detail,
      scopeFor: id => id === deviceId && {...rights, operatorId: id}});
    const maintenance = createMaintenance({db, directory, now, signal: t.signal, readStats: ocean.readStats});
    t.after(async () => {
      await maintenance.close();
      await safety.close();
      await center.close();
      if (orders) await orders.close();
      const writes = db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n;
      db.close();
      await rm(directory, {recursive: true, force: true});
      assert.equal(writes, 0);
      for (const entry of Object.values(ocean.readStats().paths)) assert.equal(entry.requests, 0);
    });
    await center.tick();
    const selection = createSelection({db, now});
    for (const {accountId, awemes: [{awemeId}]} of rows) {
      selection.dispatch({deviceId, summary: center.snapshot(deviceId, ids), authorize: () => store.exists(accountId),
        request: {action: 'save', version: selection.version(), enabled: true, awemeId, accountIds: [accountId]}});
    }
    time = at;
    const scope = createCenterSelection(selection, retainLimit);
    const roomId = i => String(3881600 + i);
    for (const [i, row] of scope.accounts(store.accounts(), at).entries()) {
      const {awemeId} = rows[i].awemes[0], stamp = at - ages[i];
      const room = {roomId: roomId(i), anchorId: String(3881700 + i), awemeId, status: 'LIVING',
        startedAt: at - 600_000, endedAt: null, reportedSpendFen: 4000, reportedPaid: 10};
      function observe(when) {
        const prior = row.data.rooms;
        updateAccount(store, row, 'rooms', [room], when, day, false);
        scope.updated(row, prior, when, day);
        updateAccount(store, row, 'cost', 4000, when, day);
      }
      observe(stamp);
      const id = String(3881800 + i);
      const project = {id, projectId: id, awemeId, enabled: true, spendFen: 4000, shows: 5000, clicks: 100, paid: 10,
        budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidField: 'cpa_bid', bidFen: 500};
      updateAccount(store, row, 'detail', {standard: [project], marketing: [], tasks: [], materials: [], partial: false,
        issues: [], settingsAt: stamp, materialsAt: stamp}, stamp, day);
      observe(at);
      store.save(row, flags.rooms | flags.cost | flags.detail);
    }
    if (orders) {
      const groups = roomGroups(store.accounts(), at, orderNames);
      const rows = groups.map(({query}) => ({...query, count: 10, partial: false, basis: {through: at, count: 10}}));
      assert.ok(saveOrders(store, groups, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at,
        groups.map(item => orderSamples(item, at))));
    }
    const lease = i => ({roomId: roomId(i), accountIds: [ids[i]], leaseId: String(3881900 + i)});
    const start = i => safety.dispatch(deviceId, {action: 'startRoom', ...lease(i), targetCostFen: 1000, targetOrders: 100});
    const stop = i => safety.dispatch(deviceId, {action: 'stopRoom', ...lease(i)});
    const admission = ids => managedCapacity(center.managedLoad(ids), ocean.readStats(), now(), ids);
    const snapshot = () => center.snapshot(deviceId, ids, 'summary');
    async function maintain() {
      await maintenance.tick(snapshot());
      return maintenance.dispatch({admin: true, deviceId, allowedIds: ids, request: {action: 'list'}});
    }
    return {center, store, ids, scope, safety, throttle, start, stop, admission, snapshot, maintain,
      moveTo: stamp => { time = stamp; }};
  }

  test(company + ' 单槽报表配额下恰可新增三户，满额后不重复占位，释放一户只恢复一个名额', async t => {
    const {ids, center, start, stop, admission, maintain, moveTo} = await prepare(t, [100_000, 99_000, 98_000, 97_000]);
    const managed = ids.slice(0, 3);
    assert.deepEqual(admission(managed), {requested: 3, accepted: true, available: 3});
    assert.deepEqual(admission(ids), {requested: 4, accepted: false, available: 3});
    for (let i = 0; i < managed.length; i++) {
      assert.equal(admission([ids[i]]).available, 3 - i);
      assert.ok((await start(i)).leaseUntil > at);
    }
    assert.deepEqual(center.managedLoad().active, new Set(managed));
    assert.deepEqual(admission(managed), {requested: 0, accepted: true});
    assert.deepEqual(admission(ids), {requested: 1, accepted: false, available: 0});
    const status = await maintain();
    assert.equal(status.oceanReads.paths[oceanPaths.report].intervalMs, 2728);
    assert.equal(status.alerts.some(row => row.code === 'rate_limited'), false);
    assert.equal((await stop(1)).leaseUntil, null);
    assert.deepEqual(admission(ids), {requested: 2, accepted: false, available: 1});
    assert.deepEqual(admission([ids[3]]), {requested: 1, accepted: true, available: 1});
    const {leaseUntil} = await start(3);
    assert.deepEqual(center.managedLoad().active, new Set([ids[0], ids[2], ids[3]]));
    moveTo(leaseUntil - 1);
    assert.equal(admission([ids[1]]).available, 0);
    moveTo(leaseUntil);
    assert.equal(center.managedLoad().active.size, 0);
    assert.deepEqual(admission(ids), {requested: 4, accepted: false, available: 3});
  });

  test(company + ' 满载时连续托管明细最多提前两次，普通在播户保留跨轮机会，不扩大采集槽', async t => {
    const {ids, scope, store, start, admission, safety, throttle} = await prepare(t, [111_000, 100_000, 98_000, 96_000, 108_000]);
    for (const i of [1, 2, 3]) await start(i);
    assert.equal(admission([ids[0]]).accepted, false);
    const timing = collectionTiming(history, at, day, at + 50_000, 3000, throttle.readStats().paths);
    assert.equal(timing.detailSlots, 1);
    const before = store.accounts(), managed = safety.roomAccounts(at);
    const jobs = {cost: 0, rooms: 0, awemes: 0, detail: 0, hotDetails: 0, hotRooms: 0, detailAdvances: 0};
    function pick(queued) {
      const rows = scope.accounts(store.accounts(), at).filter(row => queued.has(row.accountId));
      const next = schedule(rows, new Map(), at, day, null, timing, store.readLimits(),
        store.detailLimits(), new Map(), safety.roomAccounts, scope, safety.monitoredAccounts);
      const task = next(at, jobs, new Set());
      assert.equal(task.kind, 'detail');
      assert.equal(next(at, {...jobs, detail: 1}, new Set()), undefined);
      return task.batch[0].accountId;
    }
    const queued = new Set(ids);
    const picks = Array.from({length: 12}, () => pick(queued));
    assert.ok(picks.slice(0, 2).every(id => managed.has(id)));
    for (let i = 0; i + 3 <= picks.length; i++) assert.ok(picks.slice(i, i + 3).includes(ids[0]), JSON.stringify(picks));
    const served = [];
    for (let turn = 0; turn < 6 && queued.size > managed.size; turn++) {
      const id = pick(queued);
      if (managed.has(id)) continue;
      served.push(id);
      queued.delete(id);
    }
    assert.deepEqual(served, [ids[0], ids[4]]);
    assert.deepEqual(store.accounts(), before);
  });

  test(company + ' 报表路径限流暂停新增，冷却结束后按退避间隔重算容量，再次限流继续降速', async t => {
    const {ids, center, throttle} = await prepare(t, [100_000, 99_000, 98_000]);
    const path = oceanPaths.report, [first, second] = ids;
    const evaluate = () => {
      const stats = throttle.readStats();
      return managedCapacity(center.managedLoad(ids), stats, stats.at, ids);
    };
    const block = readLimit(path, first, 40100, {'retry-after': '0.3'});
    assert.equal(evaluate().available, 3);
    for (const [factor, available] of [[2, 1], [4, 0]]) {
      throttle.coolDown(block.retryAfterMs, path, first, block.cooldownScope, block.code);
      assert.throws(() => throttle.check(path, second), {kind: 'cooldown', cooldownScope: 'report'});
      throttle.check(oceanPaths.rooms, first);
      assert.deepEqual(evaluate(), {requested: 3, accepted: false, available: 0});
      await delay(block.retryAfterMs + 10);
      throttle.check(path, second);
      const rate = throttle.readStats().paths[path];
      assert.equal(rate.retryAt, null);
      assert.equal(rate.intervalMs, factor * rate.baseIntervalMs);
      assert.deepEqual(evaluate(), {requested: 3, accepted: false, available});
    }
  });

  test(company + ' 限流自动退避，维护可见且不续期旧设置，退避截止前反复轮询不重试', async t => {
    const {ids: [id], start, center, store, throttle, snapshot, maintain, moveTo} = await prepare(t, [100_000]);
    await start(0);
    const original = store.data(id).detail;
    assert.equal(snapshot().accounts[0].detailAt, at - 100_000);
    const path = oceanPaths.report;
    const limit = readLimit(path, id, 429, {'retry-after': '20'});
    throttle.coolDown(limit.retryAfterMs, path, id, limit.cooldownScope, limit.code);
    await center.tick();
    const wait = store.throttle();
    assert.equal(wait.failures, 1);
    assert.equal(wait.retryAt, at + 30_000);
    assert.equal(snapshot().health.throttled, true);
    const status = await maintain();
    assert.ok(status.alerts.some(row => row.code === 'rate_limited'));
    const report = status.oceanReads.paths[path];
    assert.equal(report.intervalMs, 2 * report.baseIntervalMs);
    assert.ok(report.cooldownRejected > 0);
    assert.equal(snapshot().accounts[0].stale, true);
    assert.equal(snapshot().accounts[0].detailAt, null);
    moveTo(wait.retryAt - 1);
    for (let i = 0; i < 5; i++) await center.tick();
    assert.deepEqual(store.throttle(), wait);
    assert.equal(throttle.readStats().paths[path].cooldownRejected, report.cooldownRejected);
    const {at: metricsAt, settingsAt, materialsAt} = store.data(id).detail;
    assert.deepEqual([metricsAt, settingsAt, materialsAt], [original.at, original.settingsAt, original.materialsAt]);
    moveTo(wait.retryAt);
    await center.tick();
    assert.equal(store.throttle().failures, 2);
    assert.equal(store.throttle().retryAt, wait.retryAt + 60_000);
  });
}
