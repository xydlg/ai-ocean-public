import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {constants, DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';

const day = '2026-12-24', start = Date.parse(day + 'T12:00:00+08:00');
const id = '388601', awemeId = 'live_a';
const directory = [{accountId: id, name: '主户'}, {accountId: '388602', name: '关联户'}];
const hosts = [{awemeId, name: '甲主播'}, {awemeId: 'live_b', name: '乙主播'}];
const room = (host, i) => ({...host, roomId: String(7001 + i), anchorId: String(8001 + i),
  startedAt: start - 5000, endedAt: null, status: 'LIVING', reportedSpendFen: 100});
const detail = (at, spendFen) => {
  const project = {awemeId, id: '101', projectId: '101', enabled: true, spendFen, shows: 25, clicks: 1, paid: 1};
  return {standard: [project], marketing: [], tasks: [], partial: false, issues: [], settingsAt: at, materialsAt: at,
    materials: Array.from({length: 1100}, (_, i) => ({...project, id: String(300000 + i), adId: '101', edition: 'standard'}))};
};
function folder(t) {
  const path = mkdtempSync(join(realpathSync(tmpdir()), 'ocean-hotdata-'));
  t.after(() => rmSync(path, {recursive: true, force: true}));
  return path;
}

for (const company of ['orgbravo', 'orgalpha']) {
  const module = name => new URL('../' + company + '/src/' + company + '/' + name + '.mjs', import.meta.url);
  const {createCenterStore, flags, restoreInlineDetailPeaks} = await import(module('center-store'));
  const {orderUpdates, updateAccount} = await import(module('center'));
  const {createOrderBinding, createSnapshotGroups, dueOrders, saveOrders} = await import(module('center-rooms'));

  function record(store, at, date, spend) {
    store.atomic(() => {
      const [account] = store.accounts();
      updateAccount(store, account, 'awemes', hosts, at, date);
      updateAccount(store, account, 'rooms', hosts.map(room), at, date, false);
      updateAccount(store, account, 'cost', spend, at, date);
      updateAccount(store, account, 'detail', detail(at, spend), at, date);
      store.save(account, flags.rooms | flags.cost | flags.detail | flags.awemes);
    });
  }

  test(company + ' 独占回滚日志中峰值独立保存，消耗更新不查大字段，下降保留实报，跨日及撤户清理', t => {
    using db = new DatabaseSync(join(folder(t), 'state.db'));
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
    const store = createCenterStore(db);
    store.directory(directory, start);
    record(store, start, day, 100);
    const amounts = () => db.prepare('SELECT * FROM td_center_detail_peaks WHERE accountId=?').get(id);
    const peaks = amounts();
    assert.equal(Object.keys(JSON.parse(peaks.amounts)).length, 1101);
    assert.ok(peaks.amounts.length > 32 * 1024);
    assert.ok(JSON.stringify(store.snapshotAccounts()[0].data).length < 4096);
    db.setAuthorizer((code, table) => table === 'td_center_detail_peaks' ? constants.SQLITE_DENY : constants.SQLITE_OK);
    try {
      store.atomic(() => {
        const data = store.data(id);
        updateAccount(store, {accountId: id, data}, 'cost', 125, start + 1, day);
        store.save({accountId: id, data, revision: 0}, flags.cost);
      });
      assert.equal(store.snapshotAccounts()[0].data.cost.value, 125);
    } finally {
      db.setAuthorizer(null);
    }
    record(store, start + 2, day, 80);
    assert.deepEqual(amounts(), peaks);
    assert.deepEqual(store.data(id).detailPeaks, {day, at: start + 2});
    const saved = store.detail(id);
    assert.partialDeepStrictEqual(saved.standard[0], {spendFen: 100, deductibleSpendFen: 80});
    assert.partialDeepStrictEqual(saved.materials.at(-1), {spendFen: 100, rawSpendFen: 80});
    const snapshot = store.snapshotAccounts();
    const points = () => db.prepare('SELECT * FROM td_center_point ORDER BY accountId,scope,day,at').all();
    const before = points();
    assert.throws(() => store.atomic(() => {
      record(store, start + 3, day, 200);
      assert.notDeepEqual(amounts(), peaks);
      throw new Error('撤销本轮');
    }), /撤销本轮/);
    assert.equal(store.snapshotAccounts(), snapshot);
    assert.deepEqual(amounts(), peaks);
    assert.deepEqual(store.detail(id), saved);
    assert.deepEqual(points(), before);
    record(store, start + 86_400_000, '2026-12-25', 0);
    assert.equal(amounts(), undefined);
    assert.equal(store.data(id).detailPeaks, undefined);
    record(store, start + 86_400_001, '2026-12-25', 7);
    assert.equal(store.detail(id).standard[0].spendFen, 7);
    store.revoke(id);
    assert.equal(amounts(), undefined);
    store.directory(directory, start + 86_400_002);
    assert.equal(store.detail(id), null);
    assert.equal(store.data(id).detailPeaks, undefined);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  });

  test(company + ' 旧账按写入迁移，进程中断完整回滚，回退与重升保留峰值且拒绝缺项', t => {
    const file = join(folder(t), 'upgrade.db');
    let original;
    {
      using db = new DatabaseSync(file);
      const store = createCenterStore(db);
      store.directory(directory, start);
      record(store, start, day, 500);
      assert.equal(restoreInlineDetailPeaks(db), 1);
      assert.equal(restoreInlineDetailPeaks(db), 0);
      original = store.data(id);
      assert.equal(Object.keys(original.detailPeaks.amounts).length, 1101);
    }
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import {DatabaseSync} from 'node:sqlite';
      import {createCenterStore} from ${JSON.stringify(module('center-store').href)};
      const db = new DatabaseSync(process.argv[1]);
      const store = createCenterStore(db);
      db.exec('BEGIN IMMEDIATE');
      store.save(store.accounts()[0], 0);
      if (db.prepare('SELECT count(*) n FROM td_center_detail_peaks').get().n === 1) process.exit(21);
    `, file], {timeout: 15000});
    assert.equal(child.status, 21, child.stderr.toString());
    using db = new DatabaseSync(file);
    const store = createCenterStore(db);
    assert.deepEqual(store.data(id), original);
    assert.equal(db.prepare('SELECT count(*) n FROM td_center_detail_peaks').get().n, 0);
    store.save(store.accounts()[0], 0);
    const {detailPeaks} = store.data(id);
    assert.deepEqual(detailPeaks, {day, at: start});
    assert.deepEqual(store.detailAmounts(id, detailPeaks), original.detailPeaks.amounts);
    db.exec('BEGIN; DELETE FROM td_center_detail_peaks');
    assert.throws(() => record(store, start + 1, day, 20), /峰值/);
    assert.throws(() => restoreInlineDetailPeaks(db), /峰值缺失/);
    db.exec('DROP TABLE td_center_detail_peaks');
    assert.throws(() => restoreInlineDetailPeaks(db), /峰值缺失/);
    db.exec('ROLLBACK');
    record(store, start + 2, day, 30);
    assert.equal(store.detail(id).standard[0].spendFen, 500);
    assert.equal(restoreInlineDetailPeaks(db), 1);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_center_detail_peaks'").get(), undefined);
    assert.deepEqual(store.data(id).detailPeaks, {...original.detailPeaks, at: start + 2});
  });

  test(company + ' 同毫秒补报保留峰值，时钟回拨不改峰值且预算证据失效', t => {
    using db = new DatabaseSync(join(folder(t), 'clock.db'));
    const store = createCenterStore(db);
    store.directory(directory, start);
    record(store, start + 2, day, 500);
    record(store, start + 2, day, 550);
    record(store, start + 2, day, 350);
    assert.partialDeepStrictEqual(store.detail(id).standard[0], {spendFen: 550, deductibleSpendFen: 350});
    const amounts = () => store.detailAmounts(id, store.data(id).detailPeaks);
    const original = amounts();
    assert.deepEqual(new Set(Object.values(original)), new Set([550]));
    record(store, start + 1, day, 800);
    assert.equal(store.data(id).detail.budgetCoverage, 'unknown');
    assert.equal(store.data(id).detail.budgetEvidence, undefined);
    assert.equal(store.data(id).detailPeaks.at, start + 2);
    assert.deepEqual(amounts(), original);
    record(store, start + 3, day, 480);
    assert.partialDeepStrictEqual(store.detail(id).materials.at(-1), {spendFen: 550, rawSpendFen: 480});
    assert.deepEqual(amounts(), original);
  });

  test(company + ' 外层事务捕获同日和跨日过期写入时，旧账户和峰值一起拒绝', t => {
    using db = new DatabaseSync(join(folder(t), 'stale.db'));
    const store = createCenterStore(db);
    store.directory(directory, start);
    record(store, start, day, 100);
    const [old] = store.accounts();
    old.data.detailPeaks.amounts = store.detailAmounts(id, old.data.detailPeaks);
    for (const [at, date] of [[start + 1, day], [start + 86_400_000, '2026-12-25']]) {
      record(store, at, date, 200);
      const current = store.data(id);
      store.atomic(() => {
        assert.throws(() => store.save(old, 0), {status: 409});
        assert.deepEqual(store.data(id), current);
        store.request(directory[1].accountId, flags.cost);
      });
      assert.deepEqual(store.snapshotAccounts()[0].data, current);
      assert.equal(store.snapshotAccounts()[1].pending, flags.cost);
      assert.deepEqual(new Set(Object.values(store.detailAmounts(id, current.detailPeaks))), new Set([200]));
    }
  });

  test(company + ' 批量更新复用未改账户，目录与关注变化、跨连接重写和版本溢出正确回读', t => {
    const path = join(folder(t), 'accounts.db');
    using db = new DatabaseSync(path);
    using peer = new DatabaseSync(path);
    const store = createCenterStore(db);
    const rows = Array.from({length: 320}, (_, i) => ({accountId: String(400000 + i), name: '账户' + i}));
    store.directory(rows, start);
    const prior = store.snapshotAccounts();
    store.atomic(() => {
      for (const {accountId} of rows.slice(100, 200)) store.request(accountId, flags.cost);
    });
    const current = store.snapshotAccounts();
    assert.equal(prior[0], current[0]);
    assert.deepEqual(current, store.accounts());
    store.replace('operator', new Set([rows[5].accountId]));
    store.request(rows[7].accountId, flags.awemes);
    assert.equal(store.snapshotAccounts()[5].watched, 1);
    peer.prepare('UPDATE td_center_account SET name=? WHERE accountId=?').run('同毫秒修订', rows[0].accountId);
    store.atomicSnapshot(accounts => assert.equal(accounts[0].name, '同毫秒修订'));
    store.atomic(() => {
      for (const {accountId} of rows) store.request(accountId, flags.detail);
    });
    assert.deepEqual(store.snapshotAccounts(), store.accounts());
    assert.equal(db.prepare('SELECT count(*) n FROM temp.td_center_stamp').get().n, 128);
    assert.equal(store.cacheStats().accountCacheBytes, db.prepare('SELECT sum(length(CAST(data AS BLOB))) n FROM td_center_account').get().n);
  });

  test(company + ' 同户多场的订单回包共用一个副本，改名保留新值，换户、换场与过期拒绝旧批次', () => {
    using db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    store.directory(directory, start);
    record(store, start, day, 100);
    const [, partner] = store.accounts();
    updateAccount(store, partner, 'awemes', [hosts[0]], start, day);
    updateAccount(store, partner, 'rooms', [room(hosts[0], 0)], start, day, false);
    store.save(partner, flags.awemes | flags.rooms);
    const groups = createSnapshotGroups(undefined, createOrderBinding({}));
    const sent = groups(store.snapshotAccounts(), start);
    const due = dueOrders(sent, start);
    assert.equal(due.length, 2);
    assert.deepEqual(due.map(row => row.entries.length), [2, 1]);
    const updated = orderUpdates(sent, groups(store.snapshotAccounts(), start + 1), due);
    assert.equal(updated[0].entries[0].account, updated[1].entries[0].account);
    assert.notEqual(updated[0].entries[0].account, sent[0].entries[0].account);
    assert.equal(orderUpdates(sent, groups(store.snapshotAccounts(), start + 300_000), due), null);
    store.directory([{...directory[0], name: '新名称'}, directory[1]], start + 2);
    store.atomicSnapshot(accounts => {
      const latest = orderUpdates(sent, groups(accounts, start + 2), due);
      assert.equal(latest[0].entries[0].account.name, '新名称');
      const rows = latest.map(({query}, i) => ({...query, partial: false, count: 10 + i}));
      saveOrders(store, latest, {rows, asOf: start + 2, partial: false}, start + 2);
    });
    assert.deepEqual(store.data(id).rooms.rows.map(row => row.orders.count), [10, 11]);
    assert.equal(store.data(partner.accountId).rooms.rows[0].orders.count, 10);
    assert.ok(sent.every(group => group.entries[0].room.orders == null));
    const [account] = store.accounts();
    account.data.rooms.rows[0].roomId = '9991';
    store.save(account, 0);
    assert.equal(orderUpdates(sent, groups(store.snapshotAccounts(), start + 3), due), null);
    store.revoke(id);
    store.directory(directory, start + 4);
    record(store, start + 4, day, 100);
    assert.equal(orderUpdates(sent, groups(store.snapshotAccounts(), start + 4), due), null);
  });

  test(company + ' 维护资源按管理员权限读取，缓存字节与数据库一致，回收观察器随维护任务关闭', async t => {
    const {createMaintenance} = await import(module('maintenance'));
    const {openPrivateDb} = await import(new URL('../' + company + '/src/runtime/private-db.mjs', import.meta.url));
    const path = folder(t);
    using db = openPrivateDb(path, company + '-v2.sqlite');
    const store = createCenterStore(db);
    store.directory([directory[0]], start);
    record(store, start, day, 100);
    store.snapshotAccounts();
    store.snapshotDetail(id);
    const maintenance = createMaintenance({db, directory: path, now: () => start,
      readResources: store.cacheStats, signal: new AbortController().signal});
    try {
      await maintenance.tick({accounts: store.accounts(), rooms: [],
        health: {directoryReady: true, directoryAt: start, directory: {accounts: 1}}});
      const list = admin => maintenance.dispatch({admin, deviceId: 'operator', allowedIds: [id], request: {action: 'list'}});
      const resources = list(true).resources;
      assert.equal(list(false).resources, undefined);
      assert.equal(resources.sampledAt, start);
      assert.equal(resources.accountCacheEntries, 1);
      assert.equal(resources.detailCacheBytes, db.prepare('SELECT length(CAST(detail AS BLOB)) n FROM td_center_detail').get().n);
      for (const key of ['memoryBytes', 'peakMemoryBytes', 'heapUsedBytes', 'heapTotalBytes', 'externalBytes', 'arrayBufferBytes']) {
        assert.ok(resources[key] > 0, key);
      }
      assert.ok(resources.gcPauseMs >= resources.gcPauseMaxMs && resources.gcCount >= 0);
    } finally {
      await maintenance.close();
    }
  });

  test(company + ' 限流队列按最早仍在等候的读取计时，取消后归零且不追加读取', async () => {
    const {createOceanThrottle} = await import(module('ocean-throttle'));
    const {oceanPaths: {rooms}} = await import(module('ocean-data'));
    const throttle = createOceanThrottle({concurrency: 1, pathIntervalMs: 1, waitMs: 5000, queueLimit: 8});
    const ready = Promise.withResolvers(), resume = Promise.withResolvers();
    const first = throttle.run(rooms, AbortSignal.timeout(5000), async start => {
      start();
      ready.resolve();
      await resume.promise;
      return readFile(module('ocean-data'));
    }, id);
    await ready.promise;
    const signal = new AbortController();
    const second = throttle.run(rooms, signal.signal, async start => {
      start();
      return readFile(module('ocean-data'));
    }, directory[1].accountId);
    try {
      await sleep(10);
      assert.ok(throttle.readStats().oldestQueuedMs > 0);
      signal.abort();
      await assert.rejects(second, {cancelled: true});
      assert.equal(throttle.readStats().oldestQueuedMs, 0);
    } finally {
      resume.resolve();
      assert.ok((await first).length);
    }
    assert.equal(throttle.readStats().paths[rooms].requests, 1);
  });
}
