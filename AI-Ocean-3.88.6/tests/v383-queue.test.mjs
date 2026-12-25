import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-18', start = Date.parse(day + 'T12:00:00+08:00');
const desk = 'desk';

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {createCenter, collectionTiming, retainLimit, schedule, updateAccount} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {createCenterSelection} = await load('center-selection');
  const {createSelection} = await load('selection');
  const {createOperations} = await load('operations');
  const {createLoopbackWriter} = await load('writer');
  const appId = (await load('spi-protocol'))[tenant + 'AppId'];
  const {oceanPaths: paths} = await load('ocean-data');
  const throttle = (await load('ocean-transport'))['create' + (tenant === 'orgbravo' ? 'Orgbravo' : 'Orgalpha') + 'ReadThrottle'];
  const {startDemoSources, demoAccounts, demoAnchorLabels} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
  const ids = demoAccounts.map(row => row.accountId), [a, b, c] = ids;
  const {host} = demoAccounts[0], {awemeId, roomId} = host;
  const full = flags.rooms | flags.cost | flags.detail;

  async function open(t) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db), requests = [];
    let at = start, during;
    const now = () => at;
    const demo = await startDemoSources({now, openedAt: start - 600_000, standalone: true, observe(path, params) {
      requests.push({path, params});
      if (during?.path !== path) return;
      const {run} = during;
      during = undefined;
      run();
    }});
    assert.equal(new URL(demo.url).hostname, '127.0.0.1');
    const selection = createSelection({db, now, changed: () => center.selectionChanged()});
    const managed = time => operations.managedAccounts(desk, time);
    const center = createCenter({db, now, selection, ocean: demo.ocean, managedAccounts: managed, roundBudgetMs: 5_000,
      ...(tenant === 'orgbravo' ? {orders: demo.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
    const operations = createOperations({db, now, snapshot: center.snapshot, refresh: center.refresh,
      controlIdsFor: () => [...selection.controlPairs().keys()], readDetail: demo.ocean.detail,
      write: createLoopbackWriter({appId, now, port: Number(new URL(demo.url).port), socketPath: join(tmpdir(), randomUUID())})});
    t.after(async () => {
      await operations.close();
      await center.close();
      await demo.close();
      db.close();
    });
    const view = () => center.snapshot(desk, ids);
    const select = accountIds => selection.dispatch({deviceId: desk, center, summary: view(),
      authorize: () => center.health().directoryReady,
      request: {action: 'save', awemeId, version: selection.version(), enabled: !!accountIds.length, accountIds}});
    await center.tick();
    center.requestAwemeRefresh([a, b]);
    await center.tick();
    select([a]);
    await center.tick();
    assert.equal(view().accounts[0].stale, false);
    assert.equal(view().accounts[0].detailAt, at);
    requests.length = 0;
    const claim = () => operations.dispatch(desk, {action: 'claimManaged', roomId, accountId: a, leaseId: '38301',
      durationMinutes: 5, maxActions: 1, targets: [{edition: 'marketing', id: view().accounts[0].detail.marketing[0].id,
        enable: false, pause: true}]});
    const release = () => operations.dispatch(desk, {action: 'releaseManaged', roomId, accountId: a, leaseId: '38301'});
    const row = () => store.accounts().find(row => row.accountId === a);
    const queue = () => center.refresh(desk, ids, [a, a], {coalesce: true});
    const count = path => requests.filter(row => row.path === path).length;
    return {center, store, select, managed, view, now, row, queue, claim, release, count, requests,
      advance: ms => { at += ms; }, on: (path, run) => { during = {path, run}; }};
  }

  test(tenant + ' 重复申请合并同户同场待办，日报和场次已回、明细在途时不重置已完成项', async t => {
    const f = await open(t);
    f.advance(1000);
    f.queue();
    const {revision, pending} = f.row();
    assert.equal(pending, full);
    for (let i = 0; i < 50; i++) f.center.refresh('other', [a], [a], {coalesce: true});
    assert.equal(f.row().revision, revision);
    assert.throws(() => f.center.refresh('other', [b], [a], {coalesce: true}), {status: 403});
    assert.equal(f.requests.length, 0);
    let remaining;
    f.on(paths.standard, () => {
      remaining = f.row().pending;
      for (let i = 0; i < 50; i++) f.queue();
    });
    await f.center.tick();
    assert.equal(remaining, flags.detail);
    assert.equal(f.row().pending, 0);
    assert.equal(f.row().revision, revision);
    assert.equal(f.view().accounts[0].stale, false);
    await f.center.tick();
    for (const path of [paths.rooms, paths.costs, paths.standard, paths.marketing, paths.parents]) assert.equal(f.count(path), 1);
    assert.equal(f.count(paths.report), 5);
    f.queue();
    assert.equal(f.row().revision, revision + 1);
    assert.equal(f.row().pending, full);
  });

  test(tenant + ' 例行目录重核不拆散同一刷新，租约在场次回执前释放则停止强制重读', async t => {
    const f = await open(t);
    await f.claim();
    let release;
    f.advance(60_000);
    f.on(paths.rooms, () => { release = f.release(); });
    await f.center.tick();
    assert.equal((await release).leaseUntil, null);
    assert.equal(f.count(paths.marketing), 0);
    assert.equal(f.view().accounts[0].detailAt, start);
    f.advance(60_000);
    f.queue();
    const {revision} = f.row();
    f.on(paths.standard, f.queue);
    await f.center.tick();
    assert.equal(f.row().revision, revision);
    assert.equal(f.row().pending, 0);
    assert.equal(f.view().accounts[0].detailAt, f.now());
  });

  test(tenant + ' 写后独立刷新、失效通知和改选均保留新版本，旧明细不覆盖已核实写后刷新', async t => {
    const f = await open(t);
    f.advance(1000);
    f.queue();
    const {revision, data} = f.row();
    f.on(paths.standard, () => {
      for (let i = 0; i < 2; i++) f.center.refresh(desk, ids, [a], {coalesce: true, verifiedManaged: true});
    });
    await f.center.tick();
    assert.equal(f.row().revision, revision + 2);
    assert.equal(f.row().pending, flags.detail | flags.verifiedDetail);
    assert.equal(f.row().data.detail.at, data.detail.at);
    await f.center.tick();
    assert.equal(f.row().pending, 0);
    assert.equal(f.row().data.detail.at, f.now());
    assert.equal(f.count(paths.report), 10);
    for (let i = 0; i < 2; i++) f.center.refresh(desk, ids, [a]);
    f.center.invalidate({accountId: a});
    assert.equal(f.row().revision, revision + 5);
    await f.center.tick();
    f.queue();
    const issued = f.row().revision;
    f.on(paths.standard, () => {
      f.select([b]);
      f.select([a, b]);
      f.queue();
    });
    await f.center.tick();
    assert.equal(f.row().revision, issued + 1);
    assert.equal(f.view().accounts[0].detail, null);
    await f.center.tick();
    assert.equal(f.row().pending, 0);
    assert.equal(f.view().accounts[0].stale, false);
    assert.ok(f.requests.every(row => row.params.advertiser_id !== c));
  });

  test(tenant + ' 托管按原到期轮次重读设置，保留素材真实时间，采集负载取值彼此隔离', async t => {
    const f = await open(t);
    await f.claim();
    f.advance(59_999);
    await f.center.tick();
    assert.equal(f.count(paths.report), 0);
    let busy;
    f.on(paths.standard, () => {
      busy = f.center.managedLoad().busy;
      f.advance(40);
    });
    f.advance(1);
    await f.center.tick();
    const first = f.view().accounts[0];
    assert.equal(first.detailAt, start + 60_000);
    assert.equal(first.materialsAt, start);
    assert.equal(first.stale, false);
    const planKey = Symbol.for('ai-ocean.readPlan');
    const plan = f.center.managedLoad([a]).readPlans.get(a);
    assert.equal(plan.projects, 1);
    assert.deepEqual(first[planKey], plan);
    assert.ok(!JSON.stringify(first).includes('readPlan'));
    assert.equal(f.requests.filter(({path, params}) => path === paths.report && params.advertiser_id === a).length, 3);
    for (const path of [paths.standard, paths.marketing, paths.parents, paths.tools, paths.audience]) {
      assert.equal(f.requests.filter(row => row.path === path && row.params.advertiser_id === a).length, 1, path);
    }
    const load = f.center.managedLoad();
    assert.deepEqual(load.active, new Set([a]));
    assert.ok(busy > 0 && busy <= load.detailConcurrency);
    assert.equal(load.busy, 0);
    assert.equal(load.detailConcurrency, 2);
    assert.equal(load.detailBudgetMs, 24_000);
    assert.ok(load.samples.some(sample => sample.at === f.now() && sample.day === day && sample.duration === 40));
    load.active.clear();
    load.samples[0].duration = -1;
    assert.deepEqual(f.center.managedLoad().active, new Set([a]));
    assert.ok(f.center.managedLoad().samples.every(sample => sample.duration > 0));
    f.queue();
    await f.center.tick();
    assert.equal(f.view().accounts[0].materialsAt, f.now());
  });

  test(tenant + ' 同场多号联动计入拟托管负载，尚未发起接管时不改变采集范围', async t => {
    const f = await open(t);
    f.select([a, b]);
    await f.center.tick();
    const before = f.store.accounts(), count = f.requests.length;
    const load = f.center.managedLoad([b, b]);
    assert.deepEqual(load.active, new Set());
    assert.deepEqual(load.projected, new Set([a, b]));
    assert.deepEqual(load.projectCounts, new Map([[a, 1], [b, 1]]));
    const [first, second] = f.view().accounts;
    assert.equal(load.readPlans.size, 2);
    for (const account of [first, second]) {
      const plan = load.readPlans.get(account.accountId);
      assert.deepEqual(plan, account[Symbol.for('ai-ocean.readPlan')]);
      assert.equal(plan.projects, 1);
      assert.equal(plan.audience, 1);
      assert.equal(plan.materials, 2);
    }
    load.readPlans.get(b).projects = 100;
    assert.equal(f.center.managedLoad([b]).readPlans.get(b).projects, 1);
    load.projectCounts.clear();
    assert.equal(f.center.managedLoad([b]).projectCounts.size, 2);
    assert.deepEqual(f.center.managedLoad(new Set([a])).projected, new Set([a]));
    assert.deepEqual(f.center.managedLoad().projected, new Set());
    assert.deepEqual(f.store.accounts(), before);
    assert.equal(f.requests.length, count);
  });

  test(tenant + ' 明细依实际耗时、已占名额和路径排队提前排序，保护已过期户且保留普通户轮次', async t => {
    const f = await open(t);
    await f.claim();
    f.advance(78_000);
    const at = f.now(), db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = createCenterStore(db);
    const rows = [a, b].map(accountId => ({accountId, name: null, awemes: [{awemeId}]}));
    store.directory(rows, at);
    const selection = createSelection({db, now: f.now});
    for (const row of store.accounts()) {
      updateAccount(store, row, 'awemes', [{awemeId}], at, day, false);
      store.save(row, flags.awemes);
    }
    selection.dispatch({deviceId: desk, summary: {accounts: rows, rooms: []}, authorize: () => [a, b].every(store.exists),
      request: {action: 'save', version: 0, awemeId, enabled: true, accountIds: [a, b]}});
    const scope = createCenterSelection(selection, retainLimit);
    for (const row of scope.accounts(store.accounts(), at)) {
      const previous = row.data.rooms;
      updateAccount(store, row, 'rooms', [{awemeId, roomId, anchorId: host.anchorId,
        status: 'LIVING', endedAt: null, startedAt: start - 600_000, reportedSpendFen: 100}], at, day, false);
      scope.updated(row, previous, at, day);
      updateAccount(store, row, 'cost', 100, at, day);
      const stamp = row.accountId === a ? at - 61_000 : at - 76_000;
      updateAccount(store, row, 'detail', {standard: [], marketing: [], materials: [], tasks: [], partial: false,
        issues: [], settingsAt: row.accountId === a ? start : stamp, materialsAt: stamp}, stamp, day);
      store.save(row, full);
    }
    const pace = throttle(), narrow = throttle({[paths.report]: {qpm: 16}});
    const jobs = () => ({cost: 0, rooms: 0, detail: 0, awemes: 0, hotDetails: 0, hotRooms: 0, detailAdvances: 0});
    function pick(transport, duration, counts, remaining) {
      const history = {cost: [], rooms: [], awemes: [], detail: Array.from({length: 4}, () => ({at, day, duration}))};
      const timing = collectionTiming(history, at, day, at + remaining, 4_000, transport.readStats().paths);
      const next = schedule(scope.accounts(store.accounts(), at), new Map(), at, day, null, timing,
        store.readLimits(), store.detailLimits(), new Map(), f.managed, scope);
      return next(at, counts, new Set())?.batch[0].accountId;
    }
    assert.equal(pick(pace, 4_000, jobs(), 60_000), b);
    assert.equal(pick(narrow, 4_000, jobs(), 60_000), a);
    assert.equal(pick(narrow, 4_000, {...jobs(), detail: 1}, 60_000), undefined);
    assert.equal(pick(pace, 21_000, {...jobs(), detail: 1}, 60_000), a);
    assert.equal(pick(pace, 21_000, {...jobs(), detail: 2}, 60_000), undefined);
    assert.equal(pick(pace, 21_000, jobs(), 21_999), undefined);
    const row = store.accounts()[0], stamp = at - 128_000;
    updateAccount(store, row, 'detail', {standard: [], marketing: [], materials: [], tasks: [], partial: false,
      issues: [], settingsAt: stamp, materialsAt: stamp}, at - 61_000, day);
    store.save(row, flags.detail);
    const counts = jobs();
    assert.deepEqual(Array.from({length: 5}, () => pick(pace, 4_000, counts, 60_000)), [a, a, b, a, b]);
    store.request(b, flags.detail);
    assert.equal(pick(narrow, 4_000, jobs(), 60_000), b);
  });
}
