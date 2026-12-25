import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

const day = '2026-12-14', base = Date.parse(day + 'T12:00:00+08:00');
const awemeId = 'collector', ids = ['11001', '11002', '11003'];
const room = {roomId: '21001', anchorId: '31001', awemeId, endedAt: null, startedAt: base - 60_000, status: 'LIVING'};
const samples = () => ({rooms: [], cost: [], awemes: [], detail: []});

for (const [company, name] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  const module = file => new URL('../' + company + '/src/' + company + '/' + file + '.mjs', import.meta.url);
  const {collectionTiming, readFailure, schedule, retainLimit, updateAccount} = await import(module('center'));
  const {createCenterStore, flags} = await import(module('center-store'));
  const {createSelection} = await import(module('selection'));
  const {createCenterSelection} = await import(module('center-selection'));
  const {oceanPaths: paths, OceanDeadlineError, checkReadLimit} = await import(module('ocean-data'));
  const {createOceanThrottle, readLimit} = await import(module('ocean-throttle'));
  const transport = await import(module('ocean-transport'));
  const {createOcean, isDirectoryChange} = await import(module('ocean'));
  const throttle = transport.createOrgbravoReadThrottle ?? transport.createOrgalphaReadThrottle;

  function setup(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = createCenterStore(db);
    const rows = ids.map(accountId => ({accountId, name: null, awemes: [{awemeId}]}));
    store.directory(rows, base);
    const selection = createSelection({db, now: store.verifiedAt});
    const scope = createCenterSelection(selection, retainLimit);
    for (const row of store.accounts()) {
      updateAccount(store, row, 'awemes', [{awemeId}], base, day, false);
      store.save(row, flags.awemes);
    }
    selection.dispatch({deviceId: 'desk', summary: {accounts: rows, rooms: []},
      authorize: () => ids.every(store.exists),
      request: {action: 'save', version: selection.version(), awemeId, enabled: true, accountIds: ids}});
    const jobs = {cost: 0, rooms: 0, detail: 0, awemes: 0, hotDetails: 0, hotRooms: 0, detailAdvances: 0};
    function observe(at) {
      for (const row of scope.accounts(store.accounts(), at)) {
        const previous = row.data.rooms;
        updateAccount(store, row, 'rooms', [{...room, reportedSpendFen: row.accountId === ids[2] ? 0 : 10}], at, day, false);
        scope.updated(row, previous, at, day);
        updateAccount(store, row, 'cost', row.accountId === ids[2] ? 0 : 10, at, day);
        store.save(row, flags.rooms | flags.cost);
      }
    }
    function pick(at, pace, history) {
      const timing = collectionTiming(history, at, day, store.verifiedAt() + 60_000, 0, pace.readStats().paths);
      const next = schedule(scope.accounts(store.accounts(), at), new Map(), at, day, null, timing, store.readLimits(),
        store.detailLimits(), new Map(), undefined, scope);
      return next(at, jobs, new Set());
    }
    return {store, rows, observe, pick, jobs};
  }

  test(name + ' 实际轮换时旧请求仍被中断，已撤户不能复用旧目录，新请求可继续', async t => {
    const {store, rows} = setup(t);
    const get = transport.createCoreRead({});
    const ocean = createOcean({get, readAccounts: async () => store.snapshotAccounts()});
    await ocean.directory();
    const pending = ocean.rooms(ids[0], [], day);
    store.directory(rows.slice(1), base + 60_000);
    const renewed = ocean.directory();
    await assert.rejects(pending, error => isDirectoryChange(ocean, error));
    assert.deepEqual((await renewed).map(row => row.accountId), ids.slice(1));
    await assert.rejects(ocean.rooms(ids[0], [], day), /授权/);
    assert.deepEqual(await ocean.rooms(ids[1], [], day), []);
    assert.equal(ocean.readStats().paths[paths.rooms].requests, 0);
  });

  test(name + ' 目录切换前按路径留足时间，保留主动刷新，下一轮只补留在目录中的户', t => {
    const {store, observe, pick, rows} = setup(t), pace = throttle(), history = samples();
    observe(base + 40_000);
    for (const id of ids) store.request(id, flags.detail);
    assert.equal(pick(base + 52_000, pace, history).kind, 'detail');
    assert.equal(pick(base + 57_000, pace, history), undefined);
    store.request(ids[2], flags.rooms);
    assert.equal(pick(base + 57_000, pace, history).kind, 'rooms');
    assert.equal(pick(base + 59_999, pace, history), undefined);
    assert.ok(store.accounts().every(row => row.pending & flags.detail));
    store.directory(rows.slice(1), base + 60_000);
    const task = pick(base + 60_000, pace, history);
    assert.equal(task.kind, 'rooms');
    assert.equal(task.batch[0].accountId, ids[2]);
    observe(base + 60_000);
    assert.equal(pick(base + 60_001, pace, history).batch[0].accountId, ids[1]);
    assert.equal(store.exists(ids[0]), false);
  });

  test(name + ' 报表分钟配额限制双户并发，单户配额独立，两种配置均保留原间隔', t => {
    const {observe, jobs, pick} = setup(t);
    const shared = throttle({[paths.report]: {qpm: 16}}), account = throttle({[paths.report]: {accountQpm: 16}});
    observe(base);
    assert.equal(shared.intervalMs(paths.report), 5455);
    assert.equal(account.intervalMs(paths.report, ids[0]), 5455);
    assert.equal(pick(base, shared, samples()).kind, 'detail');
    jobs.detail = 1;
    assert.equal(pick(base, shared, samples()), undefined);
    assert.equal(pick(base, account, samples()).kind, 'detail');
    jobs.detail = 0;
    observe(base + 39_000);
    assert.equal(pick(base + 39_000, shared, samples()), undefined);
    assert.equal(pick(base + 39_000, throttle(), samples()).kind, 'detail');
  });

  test(name + ' 同户反复要求刷新时，跨轮仍给最久未查的零消耗户留出名额', t => {
    const {store, observe, pick} = setup(t), pace = throttle();
    observe(base);
    const completed = (row, at) => {
      updateAccount(store, row, 'detail', {standard: [], marketing: [], tasks: [], materials: [], partial: false,
        settingsAt: at, materialsAt: at, issues: []}, at, day);
      store.save(row, flags.detail);
    };
    completed(store.accounts()[1], base);
    const times = [];
    for (let i = 0; i < 5; i++) {
      store.request(ids[0], flags.detail);
      const task = pick(base + i, pace, samples());
      assert.equal(task.kind, 'detail');
      const [row] = task.batch;
      times.push(row.accountId);
      completed(row, base + i);
    }
    assert.deepEqual(times, [ids[0], ids[0], ids[0], ids[0], ids[2]]);
    assert.ok(store.accounts()[0].pending & flags.detail);
  });

  test(name + ' 慢明细只延后本类，样本过期后恢复，真实排队和主动取消分别计数', async () => {
    const pace = throttle(), history = samples();
    history.detail = Array.from({length: 4}, (_, i) => ({day, at: base + i, duration: 12_000}));
    const timing = at => collectionTiming(history, at, day, at + 10_000, 0, pace.readStats().paths);
    assert.equal(timing(base + 4000).canStart('detail', base + 4000, 0), false);
    assert.equal(timing(base + 4000).canStart('rooms', base + 4000, 0), true);
    assert.equal(timing(base + 310_000).canStart('detail', base + 310_000, 0), true);
    const path = paths.rooms;
    const queue = createOceanThrottle({concurrency: 2, pathIntervalMs: 2000, waitMs: 60, queueLimit: 4});
    const read = signal => queue.run(path, signal, async start => {
      start();
      return readFile(module('ocean-live'), {signal});
    }, ids[0]);
    assert.ok((await read(AbortSignal.timeout(2000))).length > 0);
    const cancel = new AbortController();
    const waiting = read(cancel.signal);
    cancel.abort();
    await assert.rejects(waiting, error => error instanceof OceanDeadlineError && error.cancelled);
    const expired = await read(AbortSignal.timeout(1000)).catch(error => error);
    assert.ok(expired instanceof OceanDeadlineError && expired.retryAfterMs > 0);
    const stats = queue.readStats().paths[path];
    assert.equal(stats.requests, 1);
    assert.equal(stats.queueTimeouts, 1);
    assert.equal(stats.cancelled, 1);
    assert.equal(stats.limited, 0);
    const first = readFailure({}, base, expired);
    assert.equal(first.retryAt, base + 20_000);
    assert.equal(readFailure(first, first.retryAt, expired).retryAt, first.retryAt + 40_000);
    assert.equal(readFailure({}, base, readLimit(path, ids[0], 40130, '90')).retryAt, base + 90_000);
    const deadline = AbortSignal.timeout(20);
    await assert.rejects(pace.run(path, deadline, async mark => {
      mark();
      await delay(40);
      checkReadLimit(deadline);
    }, ids[0]), OceanDeadlineError);
    assert.equal(pace.readStats().paths[path].requestTimeouts, 1);
  });
}
