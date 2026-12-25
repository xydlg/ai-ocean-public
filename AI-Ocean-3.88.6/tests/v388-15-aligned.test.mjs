import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createServerOrders} from '../orgbravo/src/orgbravo/server-orders.mjs';

const day = '2026-12-23', at = Date.parse(day + 'T10:00:00+08:00'), deviceId = 'aligned-38815';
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
  const {oceanPaths} = await load('ocean-data');
  const transport = await load('ocean-transport');
  const createThrottle = transport.createOrgbravoReadThrottle ?? transport.createOrgalphaReadThrottle;

  async function prepare(t, inputs) {
    const db = new DatabaseSync(':memory:'), store = createCenterStore(db);
    let time = at - 299_000;
    const now = () => time;
    const rows = inputs.map(({host}, i) => ({accountId: String(3881500 + i), name: null,
      awemes: [{awemeId: 'local_38815_' + (host ?? i), name: '本地主播' + (host ?? i)}]}));
    const ids = rows.map(row => row.accountId);
    const orderNames = Object.fromEntries(rows.map(({awemes: [host]}) => [host.awemeId, host.name]));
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
    for (const [awemeId, group] of Map.groupBy(rows, row => row.awemes[0].awemeId)) {
      const accountIds = group.map(row => row.accountId);
      selection.dispatch({deviceId, summary: center.snapshot(deviceId, ids), authorize: () => accountIds.every(id => store.exists(id)),
        request: {action: 'save', version: selection.version(), enabled: true, awemeId, accountIds}});
    }
    time = at;
    const scope = createCenterSelection(selection, retainLimit);
    const roomId = i => String(3881600 + i);
    for (const [i, row] of scope.accounts(store.accounts(), at).entries()) {
      const {pages, age = 60_000, settings = age, materials = age, idle, spendFen = 4000, issues = [], promotions = 1,
        roomAge = 0} = inputs[i];
      const {awemeId} = rows[i].awemes[0], stamp = at - age;
      if (idle !== undefined) {
        const prior = row.data.rooms;
        updateAccount(store, row, 'rooms', [], at - idle, day, false);
        scope.updated(row, prior, at - idle, day);
        store.save(row, flags.rooms);
        continue;
      }
      const paid = spendFen ? 10 : 0;
      const room = {roomId: roomId(i), anchorId: String(3881700 + i), awemeId, status: 'LIVING',
        startedAt: at - 600_000, endedAt: null, reportedSpendFen: spendFen, reportedPaid: paid};
      function observe(when) {
        const prior = row.data.rooms;
        updateAccount(store, row, 'rooms', [room], when, day, false);
        scope.updated(row, prior, when, day);
        updateAccount(store, row, 'cost', spendFen, when, day);
      }
      observe(stamp);
      const id = String(3881800 + i);
      const project = {id, projectId: id, awemeId, enabled: true, spendFen, shows: 5000, clicks: 100, paid,
        budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidField: 'cpa_bid', bidFen: 500};
      updateAccount(store, row, 'detail', {standard: [project], marketing: [], tasks: [], materials: [], partial: !!issues.length,
        issues, settingsAt: at - settings, materialsAt: at - materials, settingReads: pages == null ? undefined : {pages, promotions}},
        stamp, day);
      observe(at - roomAge);
      store.save(row, flags.rooms | flags.cost | flags.detail);
    }
    if (orders && inputs.some(item => item.manage)) {
      const groups = roomGroups(store.accounts(), at, orderNames);
      const rows = groups.map(({query}) => ({...query, count: 10, partial: false, basis: {through: at, count: 10}}));
      assert.ok(saveOrders(store, groups, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at,
        groups.map(item => orderSamples(item, at))));
    }
    const lease = i => ({roomId: roomId(i), accountIds: [ids[i]], leaseId: String(3881900 + i)});
    const start = i => safety.dispatch(deviceId, {action: 'startRoom', ...lease(i), targetCostFen: 1000, targetOrders: 100});
    const stop = i => safety.dispatch(deviceId, {action: 'stopRoom', ...lease(i)});
    for (const [i, input] of inputs.entries()) if (input.manage) await start(i);
    function round({remaining = 50_000, qpm, busy = new Map(), detail = 0} = {}) {
      const pace = createThrottle(qpm ? {[oceanPaths.report]: {qpm}} : undefined);
      const timing = collectionTiming(history, at, day, at + remaining, 3000, pace.readStats().paths);
      const before = store.accounts(), accounts = scope.accounts(store.accounts(), at);
      const next = schedule(accounts, busy, at, day, null, timing, store.readLimits(), store.detailLimits(),
        new Map(), safety.roomAccounts, scope, safety.monitoredAccounts);
      const jobs = {cost: 0, rooms: 0, awemes: 0, detail, hotDetails: 0, hotRooms: 0, detailAdvances: 0};
      const tasks = [];
      for (;;) {
        const task = next(at, jobs, new Set());
        if (!task) break;
        const [row] = task.batch;
        assert.equal(row.started & flags[task.kind], 0);
        row.started |= flags[task.kind];
        row.busy |= flags[task.kind];
        tasks.push([task.kind, ids.indexOf(row.accountId)]);
      }
      assert.deepEqual(store.accounts(), before);
      return {tasks, aligned: accounts.flatMap((row, i) => row.aligned ? [i] : [])};
    }
    return {round, stop, store, ids, safety, scope};
  }

  test(company + ' 三页在播明细按较早的设置或指标计满 96 秒，提前一毫秒不读', async t => {
    const {round, store, ids} = await prepare(t, [
      {pages: 3, age: 95_999}, {pages: 3, age: 96_000}, {pages: 3, age: 5000, settings: 96_000},
    ]);
    const prior = store.data(ids[2]).detail;
    assert.deepEqual(prior.settingReads, {pages: 3, promotions: 1});
    assert.equal(prior.settingsAt, at - 96_000);
    assert.equal(prior.at, at - 5000);
    assert.deepEqual(round(), {aligned: [0, 1, 2], tasks: [['detail', 1], ['detail', 2]]});
    assert.deepEqual(store.data(ids[2]).detail, prior);
  });

  test(company + ' 切回低频后仅在下轮来不及且素材已满四分钟时补查，提前一毫秒不读', async t => {
    const {round} = await prepare(t, [
      {age: 60_000, materials: 239_999, spendFen: 0},
      {age: 60_000, materials: 240_000, spendFen: 0},
      {age: 20_000, materials: 240_000},
      {age: 20_000, materials: 260_000},
    ]);
    assert.deepEqual(round(), {aligned: [], tasks: [['detail', 3], ['detail', 1]]});
  });

  test(company + ' 页数未知、不足三页、超出可用额度或清单缺失时仍按原轮次调度', async t => {
    const {round} = await prepare(t, [{}, {pages: 2}, {pages: 4}, {pages: 3, issues: ['standardList']}]);
    assert.deepEqual(round(), {aligned: [], tasks: [0, 1, 2, 3].map(i => ['detail', i])});
  });

  test(company + ' 仅归属冲突时计入原已重读的推广页，叠加其它缺口不能抵扣', async t => {
    const {round, store, ids} = await prepare(t, [
      {pages: 5, issues: ['marketingOwner']}, {pages: 6, issues: ['marketingOwner']},
      {pages: 5, issues: ['marketingOwner', 'tasksList']},
    ]);
    assert.deepEqual(round(), {aligned: [0], tasks: [['detail', 1], ['detail', 2]]});
    assert.equal(store.data(ids[0]).detail.partial, true);
    assert.deepEqual(store.data(ids[0]).detail.issues, ['marketingOwner']);
  });

  test(company + ' 三页归属冲突户节省的读取仅够一户五页清单，不重复分配', async t => {
    const {round} = await prepare(t, [{pages: 3, issues: ['marketingOwner']}, {pages: 5}, {pages: 5}]);
    assert.deepEqual(round(), {aligned: [0, 1], tasks: [['detail', 2]]});
  });

  test(company + ' 只延后实际用于抵扣的空闲户，105 秒到点复查，未使用的户仍按一分钟', async t => {
    for (const idle of [104_999, 105_000]) {
      const {round} = await prepare(t, [{pages: 4}, {idle}, {idle: 60_000}]);
      const tasks = idle === 105_000 ? [['rooms', 1], ['rooms', 2]] : [['rooms', 2]];
      assert.deepEqual(round(), {aligned: [0], tasks});
    }
  });

  test(company + ' 已关注或主动复查的空闲户不参与抵扣，普通在播户恢复原周期', async t => {
    const {round, store, ids} = await prepare(t, [{pages: 4}, {idle: 60_000}]);
    assert.deepEqual(round(), {aligned: [0], tasks: []});
    store.replace(deviceId, new Set([ids[1]]));
    assert.deepEqual(round(), {aligned: [], tasks: [['detail', 0], ['rooms', 1]]});
    store.replace(deviceId, new Set());
    assert.deepEqual(round(), {aligned: [0], tasks: []});
    store.request(ids[1], flags.rooms);
    assert.deepEqual(round(), {aligned: [], tasks: [['rooms', 1], ['detail', 0]]});
  });

  test(company + ' 同一抖音号的两个空闲户仍按组复查，不能重复提供空闲额度', async t => {
    const {round} = await prepare(t, [{pages: 4}, {idle: 60_000}, {idle: 61_000, host: 1}]);
    assert.deepEqual(round(), {aligned: [], tasks: [['detail', 0], ['rooms', 2]]});
  });

  test(company + ' 主动补采不能被普通周期延后，已在途时也不能重复调度', async t => {
    const {round, store, ids} = await prepare(t, [{pages: 3, age: 10_000}]);
    assert.deepEqual(round(), {aligned: [0], tasks: []});
    store.request(ids[0], flags.detail);
    assert.deepEqual(round(), {aligned: [], tasks: [['detail', 0]]});
    assert.deepEqual(round({busy: new Map([[ids[0], flags.detail]])}), {aligned: [], tasks: []});
  });

  test(company + ' 同场指标更新保留原实测页数，遗失在播场次后撤销明细且不计作空闲', async t => {
    const {round, scope, store, ids} = await prepare(t, [{pages: 3, age: 96_000, roomAge: 10_000}, {pages: 4}]);
    const [row] = scope.accounts(store.accounts(), at);
    const detail = store.detail(ids[0]);
    updateAccount(store, row, 'detail', detail, at, day);
    store.save(row, flags.detail);
    assert.deepEqual(store.data(ids[0]).detail.settingReads, {pages: 3, promotions: 1});
    assert.equal(store.data(ids[0]).detail.settingsAt, at - 96_000);
    assert.deepEqual(round(), {aligned: [0], tasks: [['detail', 1], ['detail', 0]]});
    const previous = row.data.rooms;
    updateAccount(store, row, 'rooms', [], at, day, false);
    scope.updated(row, previous, at, day);
    store.save(row, flags.rooms);
    assert.equal(row.rechecking.size, 1);
    assert.equal(store.data(ids[0]).detail.settingReads, undefined);
    assert.deepEqual(round(), {aligned: [], tasks: [['detail', 1]]});
  });

  test(company + ' 空闲额度不足时优先有效消耗与低页数，零消耗三页需六户余量', async t => {
    const idle = Array.from({length: 6}, () => ({idle: 10_000}));
    const paid = await prepare(t, [{pages: 5}, {pages: 4}, {pages: 3, spendFen: 0}, idle[0]]);
    assert.deepEqual(paid.round(), {aligned: [1], tasks: [['detail', 0]]});
    for (const count of [5, 6]) {
      const f = await prepare(t, [{pages: 3, spendFen: 0, age: 96_000}, ...idle.slice(0, count)]);
      assert.deepEqual(f.round(), count === 6 ? {aligned: [0], tasks: [['detail', 0]]} : {aligned: [], tasks: []});
    }
  });

  test(company + ' 托管户保留原一分钟周期和优先权，释放后按普通在播周期核算', async t => {
    const {round, stop, safety, ids} = await prepare(t, [
      {pages: 3, age: 96_000}, {pages: 3, age: 90_000, manage: true}, {pages: 3, manage: true},
    ]);
    assert.deepEqual(safety.roomAccounts(at), new Set(ids.slice(1)));
    const result = round();
    assert.deepEqual(result.aligned, [0]);
    assert.deepEqual(result.tasks[0], ['detail', 1]);
    assert.ok(result.tasks.some(([kind, i]) => kind === 'detail' && i === 2));
    await stop(1);
    await stop(2);
    assert.deepEqual(round(), {aligned: [0, 1, 2], tasks: [['detail', 0]]});
  });

  test(company + ' 单槽占满、目录即将轮换、在途和路径退避均不能抢读，过期场次先核实', async t => {
    const {round, store, ids} = await prepare(t, [{pages: 3, age: 96_000}]);
    assert.deepEqual(round({qpm: 32}).tasks, [['detail', 0]]);
    assert.deepEqual(round({qpm: 32, detail: 1}).tasks, []);
    assert.deepEqual(round({remaining: 5999}).tasks, []);
    assert.deepEqual(round({busy: new Map([[ids[0], flags.rooms]])}).tasks, []);
    store.deferRead('detail', {checkedAt: at, failures: 1, retryAt: at + 1});
    assert.deepEqual(round().tasks, []);
    const due = await prepare(t, [{pages: 3, age: 96_000, roomAge: 20_000}]);
    assert.deepEqual(due.round().tasks, [['rooms', 0]]);
  });
}
