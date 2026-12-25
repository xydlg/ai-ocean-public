import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

const day = '2026-12-22', start = Date.parse(day + 'T10:00:00+08:00'), deviceId = 'scheduler';
for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import(`../${tenant}/scripts/${tenant}-demo-data.mjs`);
  const {createCenter, updateAccount, retainLimit, collectionTiming, schedule} = await load('center');
  const {createCenterSelection} = await load('center-selection');
  const {createCenterStore, flags} = await load('center-store');
  const {createSafety} = await load('safety');
  const {createSelection} = await load('selection');
  const {scopeOf, initialPolicy} = await load('team-policy');
  const {oceanPaths: paths} = await load('ocean-data');
  const transport = await load('ocean-transport');
  const throttle = transport.createOrgbravoReadThrottle ?? transport.createOrgalphaReadThrottle;
  const ids = demoAccounts.slice(0, 2).map(({accountId}) => accountId);
  const [a, b] = ids, {awemeId, roomId} = demoAccounts[0].host;

  async function open(t, active, monitored) {
    let at = start, during;
    const now = () => at, requests = [];
    const source = await startDemoSources({now, openedAt: start - 600_000, standalone: true, observe(path, params) {
      requests.push({path, params});
      if (path !== during?.path) return;
      const event = during;
      during = undefined;
      event.run();
    }});
    assert.equal(new URL(source.url).hostname, '127.0.0.1');
    const db = new DatabaseSync(':memory:'), store = createCenterStore(db);
    const selection = createSelection({db, now, changed: () => center.selectionChanged()});
    const center = createCenter({db, now, selection, ocean: source.ocean, roundBudgetMs: 5_000,
      managedAccounts: time => safety.roomAccounts(time), monitoredAccounts: time => safety.monitoredAccounts(time),
      ...(tenant === 'orgbravo' ? {orders: source.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
    const limit = {deviceId, principal: deviceId, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
    const access = scopeOf(limit, initialPolicy(limit, false), new Map());
    const safety = createSafety({db, now, snapshot: center.snapshot, readDetail: store.detail,
      monitoringSnapshot: (id, allowed) => center.snapshot(id, allowed, 'summary', {monitoringBatch: true}),
      scopeFor: id => id === deviceId && {...access, operatorId: id}});
    t.after(async () => {
      await safety.close();
      await center.close();
      await source.close();
      const writes = db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n;
      db.close();
      assert.equal(writes, 0);
    });
    const view = () => center.snapshot(deviceId, ids);
    await center.tick();
    center.requestAwemeRefresh(active);
    await center.tick();
    selection.dispatch({deviceId, center, summary: view(), authorize: () => center.health().directoryReady,
      request: {action: 'save', awemeId, version: selection.version(), enabled: true, accountIds: active}});
    await center.tick();
    for (const accountId of monitored) {
      await safety.dispatch(deviceId, {action: 'configure', accountId, roomId, roomLimitFen: 1_000_000,
        accountLimitFen: 1_000_000, maxCostFen: 100_000, noOrderMinutes: 20, durationMinutes: 30});
    }
    assert.deepEqual(safety.monitoredAccounts(at), new Set(monitored));
    requests.length = 0;
    return {center, store, selection, safety, now, view, move: ms => { at += ms; },
      queue: () => center.refresh(deviceId, ids, [a], {coalesce: true}),
      row: () => store.accounts().find(row => row.accountId === a),
      on: (path, run) => { during = {path, run}; },
      count: path => requests.filter(row => row.path === path).length};
  }

  test(tenant + ' 监控户在例行重读设置期间收到相同补采，沿用本次设置并强刷两版素材', async t => {
    const f = await open(t, [a], [a]);
    const {revision} = f.row();
    f.move(60_000);
    f.on(paths.standard, () => {
      for (let i = 0; i < 50; i++) f.queue();
    });
    await f.center.tick();
    const account = f.view().accounts[0];
    assert.equal(f.row().revision, revision + 1);
    assert.equal(f.row().pending, 0);
    assert.equal(account.detailAt, f.now());
    assert.equal(account.materialsAt, f.now());
    assert.equal(account.stale, false);
    await f.center.tick();
    for (const path of [paths.standard, paths.marketing, paths.parents, paths.tools, paths.audience]) {
      assert.equal(f.count(path), 1, path);
    }
    assert.equal(f.count(paths.report), 5);
    f.queue();
    assert.equal(f.row().pending, flags.verifiedDetail);
    await f.center.tick();
    assert.equal(f.count(paths.report), 10);
  });

  test(tenant + ' 补采并入在途读取后又出现独立写后刷新，原回执不能覆盖新请求', async t => {
    const f = await open(t, [a], [a]);
    const {revision} = f.row();
    f.move(60_000);
    f.on(paths.standard, () => {
      f.queue();
      f.center.refresh(deviceId, ids, [a], {verifiedManaged: true});
    });
    await f.center.tick();
    assert.equal(f.row().revision, revision + 2);
    assert.equal(f.row().pending, flags.verifiedDetail);
    assert.equal(f.row().data.detail.at, start);
    await f.center.tick();
    assert.equal(f.row().pending, 0);
    assert.equal(f.row().data.detail.at, f.now());
    assert.equal(f.row().data.detail.materialsAt, f.now());
  });

  test(tenant + ' 采集途中重载设备授权，失效的合并请求不额外强刷素材', async t => {
    const f = await open(t, [a], [a]);
    f.move(60_000);
    f.on(paths.standard, () => {
      f.queue();
      f.center.replaceGrants([{id: deviceId, accountIds: [a]}]);
    });
    await f.center.tick();
    const end = performance.now() + 5000;
    while (f.center.managedLoad().busy && performance.now() < end) await delay(1);
    assert.equal(f.center.managedLoad().busy, 0);
    assert.equal(f.row().pending, flags.verifiedDetail);
    assert.equal(f.row().data.detail.at, start);
    assert.equal(f.count(paths.report), 3);
    await f.center.tick();
    assert.equal(f.row().pending, 0);
    assert.equal(f.count(paths.report), 8);
    assert.equal(f.row().data.detail.materialsAt, f.now());
  });

  test(tenant + ' 整场托管补采仅合并正在强刷的明细，场次和日报仍分别核实', async t => {
    const f = await open(t, [a], []);
    await f.safety.dispatch(deviceId, {action: 'startRoom', roomId, accountIds: [a], leaseId: '384001',
      targetCostFen: 10_000, targetOrders: 100});
    f.move(60_000);
    assert.deepEqual(f.safety.roomAccounts(f.now()), new Set([a]));
    f.on(paths.standard, f.queue);
    await f.center.tick();
    assert.equal(f.row().pending, flags.cost | flags.rooms);
    const account = f.view().accounts[0];
    assert.equal(account.stale, tenant === 'orgbravo');
    assert.equal(account.costAt, f.now());
    assert.equal(account.detailAt, f.now());
    assert.equal(f.row().data.detail.materialsAt, f.now());
    f.queue();
    await f.center.tick();
    assert.equal(f.row().pending, 0);
    assert.equal(f.view().accounts[0].stale, false);
    assert.equal(f.count(paths.report), 5);
    assert.equal(f.count(paths.rooms), 2);
    assert.equal(f.count(paths.costs), 2);
  });

  test(tenant + ' 同一普通补采排队超过一分钟，刚完成场次和日报时不重新排队', async t => {
    const f = await open(t, [a], []);
    f.queue();
    const {revision} = f.row();
    f.move(61_000);
    f.on(paths.standard, f.queue);
    await f.center.tick();
    assert.equal(f.row().revision, revision);
    assert.equal(f.row().pending, 0);
    await f.center.tick();
    assert.equal(f.count(paths.rooms), 1);
    assert.equal(f.count(paths.costs), 1);
    assert.equal(f.count(paths.report), 5);
  });

  for (const [path, kind] of [[paths.rooms, '场次'], [paths.costs, '日报']]) {
    test(tenant + ' 监控户在' + kind + '读取中收到相同补采，后续只需一轮强刷', async t => {
      const f = await open(t, [a], [a]);
      const {revision} = f.row();
      f.move(60_000);
      f.on(path, () => {
        for (let i = 0; i < 50; i++) f.queue();
      });
      await f.center.tick();
      assert.equal(f.row().revision, revision + 1);
      assert.equal(f.row().pending, 0);
      const account = f.view().accounts[0];
      assert.equal(account.stale, false);
      assert.equal(account.detailAt, f.now());
      assert.equal(account.materialsAt, f.now());
      await f.center.tick();
      for (const key of [paths.rooms, paths.costs, paths.standard, paths.marketing, paths.parents, paths.tools, paths.audience]) {
        assert.equal(f.count(key), 1, key);
      }
      assert.equal(f.count(paths.report), 5);
    });

    test(tenant + ' 整场托管在' + kind + '读取中收到补采，未核实的场次仍先复查', async t => {
      const f = await open(t, [a], []);
      await f.safety.dispatch(deviceId, {action: 'startRoom', roomId, accountIds: [a], leaseId: '384001',
        targetCostFen: 10_000, targetOrders: 100});
      f.move(60_000);
      f.on(path, f.queue);
      await f.center.tick();
      if (path === paths.costs) {
        assert.equal(f.row().pending, flags.rooms | flags.detail);
        assert.equal(f.count(paths.report), 0);
        const account = f.view().accounts[0];
        assert.equal(account.stale, tenant === 'orgbravo');
        assert.equal(account.costAt, f.now());
        assert.equal(account.detailAt, start);
      }
      await f.center.tick();
      assert.equal(f.row().pending, 0);
      assert.equal(f.view().accounts[0].stale, false);
      assert.equal(f.count(paths.rooms), path === paths.rooms ? 1 : 2);
      assert.equal(f.count(paths.costs), 1);
      assert.equal(f.count(paths.standard), 1);
      assert.equal(f.count(paths.report), 5);
    });

    test(tenant + ' ' + kind + '在途补采遇到写后刷新，后者仍独立生效', async t => {
      const f = await open(t, [a], [a]);
      const {revision} = f.row();
      f.move(60_000);
      f.on(path, () => {
        f.queue();
        f.center.refresh(deviceId, ids, [a], {verifiedManaged: true});
      });
      await f.center.tick();
      assert.equal(f.row().revision, revision + 2);
      assert.equal(f.row().pending, flags.verifiedDetail);
      assert.equal(f.row().data.detail.at, start);
      await f.center.tick();
      assert.equal(f.row().pending, 0);
      assert.equal(f.row().data.detail.materialsAt, f.now());
      assert.equal(f.count(paths.report), 8);
    });
  }

  function competition(f, inputs) {
    const {store, selection, now, safety} = f;
    f.move(130_000);
    const at = now(), scope = createCenterSelection(selection, retainLimit);
    for (const [i, row] of scope.accounts(store.accounts(), at).filter(row => row.selectedAwemes.size).entries()) {
      const {settingsAge, metricsAge, roomAge, pending} = inputs[i];
      const previous = row.data.rooms;
      const room = demoAccounts[i].host;
      updateAccount(store, row, 'rooms', [{...room, status: 'LIVING', startedAt: start - 600_000,
        endedAt: null, reportedSpendFen: 100}], at - roomAge, day, false);
      scope.updated(row, previous, at - roomAge, day);
      updateAccount(store, row, 'cost', 100, at, day);
      updateAccount(store, row, 'detail', {...store.detail(row.accountId), settingsAt: at - settingsAge,
        materialsAt: at - metricsAge}, at - metricsAge, day);
      store.save(row, 0);
      if (pending) store.request(row.accountId, pending);
    }
    const jobs = {cost: 0, rooms: 0, detail: 0, awemes: 0, hotDetails: 0, hotRooms: 0, detailAdvances: 0};
    const history = {cost: [], rooms: [], awemes: [], detail: []};
    const timing = collectionTiming(history, at, day, at + 50_000, 3_000, throttle().readStats().paths);
    function pick() {
      const rows = scope.accounts(store.accounts(), at);
      const next = schedule(rows, new Map(), at, day, null, timing, store.readLimits(), store.detailLimits(),
        new Map(), safety.monitoredAccounts, scope);
      const task = next(at, jobs, new Set());
      return task && [task.kind, task.batch[0].accountId];
    }
    return {jobs, pick};
  }

  test(tenant + ' 两个监控户同时申请补采，先处理设置最早到期的户，指标时间不能代替设置时间', async t => {
    const f = await open(t, ids, ids);
    const q = competition(f, [
      {settingsAge: 89_000, metricsAge: 89_000, roomAge: 0, pending: flags.verifiedDetail},
      {settingsAge: 119_000, metricsAge: 10_000, roomAge: 0, pending: flags.verifiedDetail},
    ]);
    assert.deepEqual(q.pick(), ['detail', b]);
    q.jobs.detail = 2;
    assert.equal(q.pick(), undefined);
  });

  test(tenant + ' 设置即将过期的托管户先复核在播，再补明细，不能跳过探测直接采明细', async t => {
    const f = await open(t, ids, ids);
    const q = competition(f, [
      {settingsAge: 61_000, metricsAge: 61_000, roomAge: 30_000},
      {settingsAge: 116_000, metricsAge: 62_000, roomAge: 22_000},
    ]);
    assert.deepEqual(q.pick(), ['rooms', b]);
  });

  test(tenant + ' 先保住仍有效的临界设置，已过期户仍可恢复，路径退避期间都不发起', async t => {
    const f = await open(t, ids, ids);
    const q = competition(f, [
      {settingsAge: 121_000, metricsAge: 121_000, roomAge: 0, pending: flags.verifiedDetail},
      {settingsAge: 119_000, metricsAge: 60_000, roomAge: 0, pending: flags.verifiedDetail},
    ]);
    assert.deepEqual(q.pick(), ['detail', b]);
    assert.deepEqual(q.pick(), ['detail', b]);
    assert.deepEqual(q.pick(), ['detail', a]);
    f.store.deferRead('detail', {checkedAt: f.now(), retryAt: f.now() + 1, failures: 1});
    assert.equal(q.pick(), undefined);
  });

  test(tenant + ' 普通户连续要求复查场次，托管明细仍有机会完成，普通户也保留轮次', async t => {
    const f = await open(t, ids, [a]);
    const q = competition(f, [
      {settingsAge: 119_000, metricsAge: 60_000, roomAge: 0},
      {settingsAge: 20_000, metricsAge: 20_000, roomAge: 0, pending: flags.rooms},
    ]);
    const order = Array.from({length: 6}, q.pick);
    assert.ok(order.slice(0, 2).some(([kind, id]) => kind === 'detail' && id === a), JSON.stringify(order));
    for (let i = 0; i <= 3; i++) assert.ok(order.slice(i, i + 3).some(([kind, id]) => kind === 'rooms' && id === b));
  });
}
