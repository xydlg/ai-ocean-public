import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createServerOrders} from '../orgbravo/src/orgbravo/server-orders.mjs';

const day = '2026-12-23', at = Date.parse(day + 'T10:00:00+08:00'), deviceId = 'detail-387';
const history = {awemes: [], cost: [], rooms: [], detail: []};
const flights = () => ({cost: 0, rooms: 0, awemes: 0, detail: 0, hotDetails: 0, hotRooms: 0, detailAdvances: 0});

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenter, collectionTiming, retainLimit, schedule, updateAccount} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {createCenterSelection} = await load('center-selection');
  const {createSelection} = await load('selection');
  const {roomGroups, saveOrders, orderSamples} = await load('center-rooms');
  const {createOcean} = await load('ocean');
  const {oceanPaths} = await load('ocean-data');
  const transport = await load('ocean-transport');
  const throttle = transport.createOrgbravoReadThrottle ?? transport.createOrgalphaReadThrottle;
  const {createSafety} = await load('safety');
  const {scopeOf, initialPolicy} = await load('team-policy');

  async function prepare(t, inputs) {
    const db = new DatabaseSync(':memory:'), store = createCenterStore(db);
    let time = at - 299_999;
    const now = () => time;
    const rows = inputs.map((_, i) => ({accountId: String(3870700 + i), name: null,
      awemes: [{awemeId: 'host387_' + i, name: '本地核验' + i}]}));
    const ids = rows.map(row => row.accountId);
    const orderNames = Object.fromEntries(rows.map(({awemes: [host]}) => [host.awemeId, host.name]));
    store.directory(rows, time);
    for (const [i, row] of store.accounts().entries()) {
      updateAccount(store, row, 'awemes', rows[i].awemes, time, day);
      updateAccount(store, row, 'rooms', [], time, day, false);
      updateAccount(store, row, 'cost', 0, time, day);
      store.save(row, 0);
    }
    const orders = company === 'orgbravo' && createServerOrders({now, tokenFile: join(tmpdir(), randomUUID())});
    const ocean = createOcean({get: transport.createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
    const center = createCenter({db, ocean, now, orders: orders ? orders.read : null, orderNames, adScope: 'account'});
    const limit = {deviceId, principal: deviceId, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
    const access = scopeOf(limit, initialPolicy(limit, false), new Map());
    const safety = createSafety({db, now, snapshot: center.snapshot, readDetail: store.detail,
      scopeFor: id => id === deviceId && {...access, operatorId: id}});
    t.after(async () => {
      await safety.close();
      await center.close();
      if (orders) await orders.close();
      assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
      db.close();
      assert.ok(Object.values(ocean.readStats().paths).every(path => path.requests === 0));
    });
    await center.tick();
    const selection = createSelection({db, now});
    for (const {accountId, awemes: [{awemeId}]} of rows) {
      selection.dispatch({deviceId, summary: {accounts: rows, rooms: []}, authorize: () => store.exists(accountId),
        request: {action: 'save', version: selection.version(), enabled: true, awemeId, accountIds: [accountId]}});
    }
    const scope = createCenterSelection(selection, retainLimit);
    time = at;
    for (const [i, row] of scope.accounts(store.accounts(), at).entries()) {
      const {settings, metrics = settings, materials = metrics, spend = 4000, activate} = inputs[i];
      const {awemeId} = rows[i].awemes[0], id = String(3870800 + i);
      const room = {roomId: id, anchorId: String(3870900 + i), awemeId, status: 'LIVING', endedAt: null, startedAt: at - 600_000};
      function observe(stamp, fen) {
        const prior = row.data.rooms;
        updateAccount(store, row, 'rooms', [{...room, reportedSpendFen: fen, reportedPaid: fen ? 10 : 0}], stamp, day, false);
        scope.updated(row, prior, stamp, day);
        updateAccount(store, row, 'cost', fen, stamp, day);
      }
      const spendFen = activate ? 0 : spend;
      observe(at - metrics, spendFen);
      const project = {id, projectId: id, awemeId, enabled: true, spendFen, shows: 5000, clicks: 100, paid: spendFen ? 10 : 0,
        budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidField: 'cpa_bid', bidFen: 500};
      updateAccount(store, row, 'detail', {standard: [project], marketing: [], tasks: [], materials: [], partial: false,
        issues: [], settingsAt: at - settings, materialsAt: at - materials}, at - metrics, day);
      observe(at, spend);
      store.save(row, flags.rooms | flags.cost | flags.detail);
    }
    if (orders) {
      const group = roomGroups(store.accounts(), at, orderNames);
      const rows = group.map(({query}) => ({...query, count: 10, partial: false, basis: {through: at, count: 10}}));
      assert.ok(saveOrders(store, group, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at,
        group.map(item => orderSamples(item, at))));
    }
    for (const [i, input] of inputs.entries()) {
      const roomId = String(3870800 + i), accountId = ids[i];
      if (input.monitor) await safety.dispatch(deviceId, {action: 'configure', roomId, accountId,
        roomLimitFen: 100_000, accountLimitFen: 100_000, maxCostFen: 3000, noOrderMinutes: 20, durationMinutes: 30});
      if (input.manage) await safety.dispatch(deviceId, {action: 'startRoom', roomId, accountIds: [accountId],
        leaseId: String(3871000 + i), targetCostFen: 1000, targetOrders: 100});
    }
    assert.deepEqual(safety.roomAccounts(at), new Set(ids.filter((_, i) => inputs[i].manage)));
    assert.deepEqual(safety.monitoredAccounts(at), new Set(ids.filter((_, i) => inputs[i].monitor)));
    const pace = throttle();
    function round({busy = new Map(), remaining = 50_000, paths = pace.readStats().paths} = {}) {
      const timing = collectionTiming(history, at, day, at + remaining, 3_000, paths);
      const next = schedule(scope.accounts(store.accounts(), at), busy, at, day, null, timing, store.readLimits(),
        store.detailLimits(), new Map(), safety.roomAccounts, scope, safety.monitoredAccounts);
      return (jobs = flights()) => next(at, jobs, new Set());
    }
    const release = i => safety.dispatch(deviceId, {action: 'stopRoom', roomId: String(3870800 + i),
      accountIds: [ids[i]], leaseId: String(3871000 + i)});
    return {ids, store, round, release};
  }

  test(company + ' 有余量时先读已消耗的托管户，独立监控和零消耗托管保留名额', async t => {
    const {ids, round, store} = await prepare(t, [
      {settings: 100_000, manage: true, spend: 0}, {settings: 98_000, monitor: true},
      {settings: 95_000, manage: true}, {settings: 85_000, manage: true},
    ]);
    const before = store.accounts(), next = round(), jobs = flights(), picked = [];
    for (let i = 0; i < ids.length; i++) {
      const task = next(jobs);
      assert.equal(task.kind, 'detail');
      picked.push(task.batch[0].accountId);
      task.batch[0].started |= flags.detail;
    }
    assert.deepEqual(picked, [ids[2], ids[3], ids[1], ids[0]]);
    assert.equal(next(jobs), undefined);
    assert.deepEqual(store.accounts(), before);
  });

  test(company + ' 设置与效果时间分开，素材剩余四秒先于设置剩余六秒，退避与在途户不重复', async t => {
    const {ids, round, store} = await prepare(t, [
      {settings: 114_000, manage: true}, {settings: 85_000, metrics: 64_000, materials: 296_000, manage: true},
    ]);
    assert.equal(round()().batch[0].accountId, ids[1]);
    assert.equal(round({busy: new Map([[ids[1], flags.rooms]])})().batch[0].accountId, ids[0]);
    assert.equal(round()({...flights(), detail: 2}), undefined);
    assert.equal(round({remaining: 5_999})(), undefined);
    store.deferRead('detail', {checkedAt: at, retryAt: at + 3_000, failures: 1});
    assert.equal(round()(), undefined);
  });

  test(company + ' 普通在播户的设置将满五分钟，不能用较新的指标时间把它排到托管户之后', async t => {
    const {ids, round} = await prepare(t, [
      {settings: 105_000, manage: true}, {settings: 298_000, metrics: 61_000},
    ]);
    assert.equal(round()().batch[0].accountId, ids[1]);
  });

  test(company + ' 同一批候选按报表配额估算可完成时间，原有两次提前和跨轮公平名额仍生效', async t => {
    const {ids: [ordinary, managed], round, release} = await prepare(t, [
      {settings: 76_000}, {settings: 78_000, metrics: 61_000, manage: true},
    ]);
    const paths = throttle({[oceanPaths.report]: {qpm: 16}}).readStats().paths;
    assert.equal(round()().batch[0].accountId, ordinary);
    const jobs = flights();
    assert.deepEqual(Array.from({length: 5}, () => round({paths})(jobs).batch[0].accountId),
      [managed, managed, ordinary, managed, ordinary]);
    assert.equal(round({paths})({...flights(), detail: 1}), undefined);
    const pending = round({paths});
    await release(1);
    assert.equal(pending().batch[0].accountId, ordinary);
  });

  test(company + ' 监控与托管设置同时到期先读托管，临界场次仍须先复核在播', async t => {
    const {ids, round, store} = await prepare(t, [
      {settings: 118_000, monitor: true}, {settings: 118_000, metrics: 62_000, manage: true},
    ]);
    assert.equal(round()().batch[0].accountId, ids[1]);
    store.request(ids[1], flags.rooms);
    const task = round()();
    assert.equal(task.kind, 'rooms');
    assert.equal(task.batch[0].accountId, ids[1]);
  });

  test(company + ' 托管户本场零消耗转正沿用已有补采，未满一分钟的其他户不提前', async t => {
    const {ids, round, store} = await prepare(t, [
      {settings: 87_000, manage: true}, {settings: 20_000, manage: true, activate: true},
      {settings: 59_999, manage: true}, {settings: 239_999, spend: 0},
    ]);
    assert.equal(store.data(ids[1]).detail.spendStarted, true);
    const next = round(), jobs = flights();
    for (const id of [ids[1], ids[0]]) {
      const task = next(jobs);
      assert.equal(task.batch[0].accountId, id);
      task.batch[0].started |= flags.detail;
    }
    assert.equal(next(jobs), undefined);
  });

  test(company + ' 报表路径尚需等待时，目录轮换前按实际剩余时间保留明细窗口', async () => {
    const path = oceanPaths.report, pace = throttle({[path]: {qpm: 16}});
    await pace.run(path, AbortSignal.timeout(2_000), async mark => {
      mark();
      return readFile(import.meta.filename);
    }, '3870700');
    const {paths} = pace.readStats(), left = paths[path].nextStartMs;
    assert.ok(left > 1_000);
    const reserve = collectionTiming(history, at, day, at + 50_000, 3_000, paths).reserveMs;
    const timing = collectionTiming(history, at, day, at + left + reserve - 1, 3_000, paths);
    assert.equal(timing.detailSlots, 1);
    assert.equal(timing.canStart('detail', at + left - 100, 0), false);
    assert.equal(timing.canStart('rooms', at, 0), true);
    const fits = collectionTiming(history, at, day, at + left + reserve, 3_000, paths);
    assert.equal(fits.canStart('detail', at + left - 100, 0), true);
  });
}
