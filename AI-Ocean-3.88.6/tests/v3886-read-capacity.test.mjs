import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';

const a = '3886201', b = '3886202';
const day = '2026-12-24', at = Date.parse(day + 'T14:30:00+08:00');
const loadFor = (size, active) => ({active: new Set(active), samples: [], busy: 0, detailConcurrency: 2,
  detailBudgetMs: 24_000, verificationMs: 0, projectCounts: new Map([[a, 1], [b, size]])});

for (const company of ['orgbravo', 'orgalpha']) {
  const file = name => new URL('../' + company + '/src/' + company + '/' + name + '.mjs', import.meta.url);
  const {managedCapacity, detailReadSchedule} = await import(file('center-capacity'));
  const {roomBatches, roomCapacity, roomCapacityText, samplingNotice, evidenceNotice} = await import(file('directory-coverage'));
  const {collectionTiming, createCenter, updateAccount, schedule, retainLimit, readFailure} = await import(file('center'));
  const {createCenterStore, flags} = await import(file('center-store'));
  const {createCenterSelection} = await import(file('center-selection'));
  const {createSelection} = await import(file('selection'));
  const {createOcean} = await import(file('ocean'));
  const {oceanPaths: paths} = await import(file('ocean-data'));
  const {readLimit, createOceanThrottle} = await import(file('ocean-throttle'));
  const transport = await import(file('ocean-transport'));
  const throttle = transport.createOrgbravoReadThrottle ?? transport.createOrgalphaReadThrottle;
  const batchSize = company === 'orgbravo' ? 4 : 10;

  test(company + ' 单户限流只影响原户，退选不消除冷却，其他在播户仍按本户页数准入', async () => {
    for (const [path, quota, size] of [[paths.audience, undefined, 60], [paths.report, {accountQpm: 16}, 1]]) {
      const gate = throttle(quota && {[path]: quota});
      const capacity = (ids, active) => {
        const stats = gate.readStats();
        return managedCapacity(loadFor(size, active), stats, stats.at, ids);
      };
      const prior = capacity([b]);
      assert.ok(prior.accepted);
      assert.equal(prior.available, path === paths.report ? 4 : 3);
      const limit = readLimit(path, a, 40130, {'retry-after': '0.25'});
      gate.coolDown(limit.retryAfterMs, path, a, limit.cooldownScope, limit.code);
      assert.throws(() => gate.check(path, a), {kind: 'cooldown'});
      gate.check(path, b);
      assert.deepEqual(capacity([b]), prior);
      assert.ok(capacity([b], [a]).accepted);
      assert.equal(capacity([a]).accepted, false);
      const snapshot = gate.readStats();
      assert.equal(snapshot.paths[path].pathRetryAt, null);
      assert.equal(snapshot.paths[path].account(b).retryAt, null);
      assert.ok(snapshot.paths[path].account(a).retryAt > snapshot.at);
      assert.ok(!JSON.stringify(snapshot).includes(a));
      await sleep(270);
      gate.check(path, a);
      assert.ok(gate.intervalMs(path, a) > gate.intervalMs(path, b));
      assert.deepEqual(capacity([b]), prior);
      assert.ok(snapshot.paths[path].account(a).retryAt > snapshot.at);
      assert.equal(gate.readStats().paths[path].account(a).retryAt, null);
      assert.equal(gate.readStats().paths[path].requests, 0);
    }
  });

  test(company + ' 路径 40100 和全局 429 保持原作用域，未使用的任务路径不阻塞无项目户', () => {
    for (const code of [40100, 429]) {
      const gate = throttle(), path = paths.audience;
      const limit = readLimit(path, a, code, {'retry-after': '30'});
      gate.coolDown(limit.retryAfterMs, path, a, limit.cooldownScope, code);
      const stats = gate.readStats();
      assert.throws(() => gate.check(path, b), {kind: 'cooldown'});
      assert.equal(managedCapacity(loadFor(1), stats, stats.at, [b]).accepted, false);
      assert.equal(managedCapacity(loadFor(0), stats, stats.at, [b]).accepted, code === 40100);
      assert.deepEqual(managedCapacity(loadFor(1, [a]), stats, stats.at, [a]), {requested: 0, accepted: true});
      if (code === 429) assert.throws(() => gate.check(paths.rooms, b), {kind: 'cooldown'});
      else gate.check(paths.rooms, b);
    }
  });

  test(company + ' 原户成功八次后恢复原速率，绝不扩大其他户的速率', async () => {
    const path = paths.audience;
    const gate = createOceanThrottle({concurrency: 2, pathIntervalMs: 2, waitMs: 1000, queueLimit: 8});
    gate.coolDown(10, path, a, 'readAccount', 40130);
    await sleep(20);
    assert.equal(gate.intervalMs(path, a), 4);
    for (let i = 0; i < 8; i++) {
      assert.equal(gate.intervalMs(path, b), 2);
      const bytes = await gate.run(path, AbortSignal.timeout(5000), async start => {
        start();
        return readFile(file('ocean-data'));
      }, a);
      assert.ok(bytes.length);
    }
    assert.equal(gate.intervalMs(path, a), 2);
    assert.equal(gate.readStats().paths[path].recovering, false);
  });

  test(company + ' 托管强制重读按三份核心报表、定向任务与两份素材的依赖核算', () => {
    const stats = throttle().readStats();
    for (const [size, expected] of [[96, 22_850], [97, 23_070], [99, 23_510], [100, 23_730]]) {
      const load = loadFor(size);
      const value = detailReadSchedule(load, stats, at, b);
      assert.equal(value.fullMs, expected);
      assert.equal(value.coreMs, expected - 650);
      assert.ok(value.coreFits);
      assert.equal(value.fullFits, expected < 23_000);
      const decision = managedCapacity(load, stats, at, [b]);
      assert.equal(decision.accepted, value.fullFits);
      assert.equal(decision.notice, value.fullFits ? undefined : evidenceNotice);
    }
    const load = loadFor(96);
    for (const extra of [{basic: 3}, {tasks: 2}, {materials: 3}, {audience: 97}]) {
      load.readPlans = new Map([[b, extra]]);
      assert.equal(managedCapacity(load, stats, at, [b]).accepted, false);
    }
    const narrow = throttle({[paths.report]: {accountQpm: 16}}).readStats();
    assert.equal(detailReadSchedule(loadFor(60), narrow, at, b).fullMs, 29_345);
    assert.equal(managedCapacity(loadFor(60), narrow, at, [b]).accepted, false);
    const fresh = loadFor(96), cold = {...fresh, awemePages: new Map([[b, 2]])};
    assert.equal(detailReadSchedule(cold, stats, at, b).fullMs, 22_850 + stats.paths[paths.awemes].baseAccountIntervalMs);
    assert.ok(managedCapacity(fresh, stats, at, [b]).accepted);
    assert.equal(managedCapacity(cold, stats, at, [b]).accepted, false);
    assert.equal(stats.paths[paths.report].requests, 0);
  });

  test(company + ' 分页、近期超时、订单占用、退避、时效退化均计入新增托管容量', () => {
    for (const path of [paths.marketing, paths.tools]) {
      const stats = throttle({[path]: {accountQpm: 4}}).readStats();
      for (const size of [20, 21]) {
        const load = loadFor(size);
        if (path === paths.marketing) load.readPlans = new Map([[b, {marketing: Math.ceil(size / 20)}]]);
        assert.equal(managedCapacity(load, stats, at, [b]).accepted, size === 20);
      }
    }
    const stats = throttle().readStats(), load = loadFor(60);
    const evaluate = changes => managedCapacity({...load, ...changes}, stats, at, [b]);
    const timeout = {at, day, duration: 14_000, timeout: true, accountId: b};
    assert.ok(evaluate({}).accepted);
    assert.equal(evaluate({samples: [timeout]}).accepted, false);
    assert.equal(evaluate({samples: [{...timeout, duration: 23_000, timeout: false}]}).accepted, false);
    assert.equal(evaluate({samples: [{...timeout, accountId: a}]}).accepted, true);
    assert.equal(evaluate({orders: [{at, day, duration: 30_000}], verificationMs: 16_000}).accepted, false);
    assert.equal(evaluate({retryAt: at + 1}).accepted, false);
    assert.equal(evaluate({coverage: {degraded: true}}).accepted, false);
    assert.equal(evaluate({unverified: true}).accepted, false);
    assert.ok(managedCapacity({...load, samples: [timeout]}, stats, at + 300_000, [b]).accepted);
  });

  test(company + ' 选户预计首轮覆盖按实际批量、另批手选、逐号回退及滚动复核分开计数', () => {
    const rate = throttle().readStats().paths[paths.rooms];
    const timing = {batchSize, intervalMs: rate.intervalMs, accountIntervalMs: rate.baseAccountIntervalMs,
      durationMs: 0, nextStartMs: 0, samples: 4, accounts: []};
    const accounts = Array.from({length: 1024}, (_, i) => String(3886400 + i));
    for (const [n, overdue] of [[546, 0], [547, 1], [1024, 478]]) {
      const selection = [{enabled: true, accountIds: accounts.slice(0, n)}];
      const result = roomCapacity(selection, timing);
      assert.equal(result.requests, n);
      assert.equal(result.estimatedMs, (n - 1) * 220);
      assert.equal(result.overdue, overdue);
      assert.equal(result.degraded, overdue > 0);
      assert.ok(roomCapacityText(selection, timing).includes(overdue + ' 户达到或超过 120 秒'));
    }
    const first = Array.from({length: batchSize}, () => ({enabled: true, accountIds: [a]}));
    assert.deepEqual(roomBatches(4, 0, 4), {batches: 1, fallback: 5});
    assert.deepEqual(roomBatches(5, 0, 4), {batches: 2, fallback: 6});
    assert.equal(roomCapacity(first, timing).requests, 1);
    const manual = {enabled: true, accountIds: [a, b], manualAccountIds: [a]};
    const mixed = roomCapacity([...first, manual, {...manual, enabled: false}], timing);
    assert.equal(mixed.requests, 3);
    assert.equal(mixed.fallbackMs, (batchSize + 2) * 220);
    assert.ok(roomCapacityText(first, {...timing, samples: 3}).includes('采样不足'));
    const active = [{accountId: a, kind: 'managed', pages: 1, nextStartMs: 0, intervalMs: 220}];
    const recurring = roomCapacity([{enabled: true, accountIds: [a, ...accounts.slice(0, 542)]}], {...timing, accounts: active});
    assert.equal(recurring.overdue, 0);
    assert.equal(recurring.overloaded, true);
  });

  test(company + ' 连续四次优先场次后，在已有到期任务中轮到等待满两分钟的最老户，仍遵守本户退避', () => {
    using db = new DatabaseSync(':memory:');
    const store = createCenterStore(db), start = at - 180_000;
    const rows = [a, b, '3886203'].map(accountId => ({accountId, name: null, awemes: [{awemeId: 'local_' + accountId}]}));
    store.directory(rows, start);
    const selection = createSelection({db, now: store.verifiedAt});
    const scope = createCenterSelection(selection, retainLimit);
    for (const [i, row] of store.accounts().entries()) {
      updateAccount(store, row, 'awemes', rows[i].awemes, start, day);
      store.save(row, flags.awemes);
      selection.dispatch({deviceId: 'desk', summary: {accounts: rows, rooms: []}, authorize: () => store.exists(row.accountId),
        request: {action: 'save', version: selection.version(), awemeId: rows[i].awemes[0].awemeId, enabled: true,
          accountIds: [row.accountId]}});
    }
    const pace = throttle();
    for (const [i, row] of scope.accounts(store.accounts(), at).entries()) {
      const previous = row.data.rooms, observedAt = at - [15_000, 125_000, 121_000][i];
      updateAccount(store, row, 'rooms', [], observedAt, day, false);
      scope.updated(row, previous, observedAt, day);
      store.save(row, flags.rooms);
    }
    store.request(a, flags.rooms);
    function next(hotRooms) {
      const timing = collectionTiming({rooms: [], cost: [], awemes: [], detail: []}, at, day, at + 60_000, 0, pace.readStats().paths);
      const pick = schedule(scope.accounts(store.accounts(), at), new Map(), at, day, null, timing, store.readLimits(),
        store.detailLimits(), new Map(), undefined, scope);
      const task = pick(at, {cost: 0, rooms: 0, detail: 0, awemes: 0, hotDetails: 0, hotRooms, detailAdvances: 0}, new Set());
      assert.equal(task.kind, 'rooms');
      assert.equal(task.batch.length, 1);
      return task.batch[0].accountId;
    }
    assert.equal(next(3), a);
    assert.equal(next(4), b);
    for (const row of store.accounts().slice(1)) {
      Object.assign(row.data.rooms, {failures: 1, retryAt: at + 5_000, limited: true});
      store.save(row, 0);
    }
    assert.equal(next(4), a);
    assert.equal(pace.readStats().paths[paths.rooms].requests, 0);
  });

  test(company + ' 真实选户采样不足时禁止新增，换进程须重核页数，退选重选须保留本户冷却', async t => {
    const db = new DatabaseSync(':memory:'), store = createCenterStore(db);
    const ids = [a, b], awemeId = 'local_3886';
    const rows = ids.map(accountId => ({accountId, name: null, awemes: [{awemeId}]}));
    store.directory(rows, at);
    const now = () => at;
    const selection = createSelection({db, now});
    const ocean = createOcean({get: transport.createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
    const center = createCenter({db, now, ocean, selection, adScope: 'account'});
    t.after(async () => { await center.close(); db.close(); });
    await center.tick();
    for (const row of store.accounts()) {
      updateAccount(store, row, 'awemes', [{awemeId}], at, day, false);
      store.save(row, flags.awemes);
    }
    const save = enabled => selection.dispatch({deviceId: 'desk', summary: {accounts: rows, rooms: []},
      authorize: () => ids.every(store.exists), request: {action: 'save', version: selection.version(), awemeId, enabled, accountIds: ids}});
    save(true);
    const scope = createCenterSelection(selection, retainLimit);
    const row = scope.accounts(store.accounts(), at).find(row => row.accountId === b);
    const previous = row.data.rooms;
    updateAccount(store, row, 'rooms', [{roomId: '3886209', anchorId: '3886210', awemeId, status: 'LIVING',
      startedAt: at - 20_000, endedAt: null, reportedSpendFen: 0, reportedPaid: 0}], at, day, false);
    scope.updated(row, previous, at, day);
    updateAccount(store, row, 'cost', 0, at, day);
    const plan = {standard: 9, marketing: 40, parents: 1, projects: 1, tools: 1, audience: 1, maxAudience: 1};
    updateAccount(store, row, 'detail', {standard: [], marketing: [], tasks: [], materials: [],
      settingsAt: at, materialsAt: at, partial: false, issues: [], readPlan: plan}, at, day);
    store.save(row, flags.rooms | flags.detail | flags.cost);
    assert.deepEqual(store.data(b).detail.readPlan, plan);
    const snapshot = center.snapshot('desk', ids);
    assert.deepEqual(scope.accounts(store.accounts(), at).find(row => row.accountId === b).data.detail.readPlan, plan);
    const unverified = snapshot.accounts.find(row => row.accountId === b);
    assert.equal(unverified.detailAt, null);
    assert.equal(unverified[Symbol.for('ai-ocean.readPlan')], undefined);
    assert.ok(!JSON.stringify(snapshot).includes('readPlan'));
    const timing = center.roomTiming(new Set(ids), ocean.readStats(), at);
    assert.equal(timing.batchSize, batchSize);
    assert.equal(timing.accounts.length, 2);
    assert.equal(timing.samples, 0);
    const load = center.managedLoad(ids);
    assert.equal(load.unverified, true);
    assert.ok(!load.readPlans.has(b));
    assert.ok(load.coverage.degraded);
    const decision = managedCapacity(load, ocean.readStats(), at, ids);
    assert.equal(decision.accepted, false);
    assert.equal(decision.notice, samplingNotice);
    save(false);
    assert.equal(center.roomTiming(new Set(ids), ocean.readStats(), at).accounts.length, 0);
    save(true);
    const first = store.accounts().find(row => row.accountId === a);
    const limit = readLimit(paths.rooms, a, 40130, {'retry-after': '45'});
    first.data.rooms = {...readFailure(first.data.rooms, at, limit), limited: true};
    store.save(first, 0);
    save(false);
    save(true);
    const projected = center.roomTiming(new Set(ids), ocean.readStats(), at).accounts;
    assert.equal(projected.find(row => row.accountId === a).nextStartMs, 45_000);
    assert.equal(projected.find(row => row.accountId === b).nextStartMs, 0);
    assert.ok(Object.values(ocean.readStats().paths).every(path => path.requests === 0));
  });
}
