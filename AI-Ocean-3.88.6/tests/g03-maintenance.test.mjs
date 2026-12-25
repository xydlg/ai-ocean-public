import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statfsSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';

const minute = 60_000, interval = 360 * minute, MiB = 1024 ** 2;
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const accountId = '321';

async function center(t, tenant) {
  const {openPrivateDb} = await import(`../${tenant}/src/runtime/private-db.mjs`);
  const {createCenterStore} = await import(`../${tenant}/src/${tenant}/center-store.mjs`);
  const {createMaintenance} = await import(`../${tenant}/src/${tenant}/maintenance.mjs`);
  const {checkDatabase} = await import(`../${tenant}/src/${tenant}/maintenance-backup.mjs`);
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'g03-' + tenant + '-'));
  const directory = join(root, 'center'), folder = join(directory, 'backups');
  mkdirSync(directory, {mode: 0o700});
  let at = Date.parse('2026-12-12T09:00:00+08:00'), db, store, maintenance, reportDirectory;
  const now = () => at;
  const read = (admin = true) => maintenance.dispatch({admin, deviceId: 'admin', allowedIds: [accountId],
    request: {action: 'list'}});
  const stop = async () => {
    await maintenance?.close();
    db?.close();
  };
  t.after(async () => {
    await stop();
    rmSync(root, {recursive: true, force: true});
  });
  async function restart(reserves = {}) {
    await stop();
    db = openPrivateDb(directory, tenant + '-v2.sqlite');
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
    store = createCenterStore(db);
    const prior = new Map();
    try {
      for (const [name, value] of Object.entries(reserves)) {
        const key = 'AI_OCEAN_' + tenant.toUpperCase() + '_' + name;
        prior.set(key, process.env[key]);
        process.env[key] = String(value);
      }
      reportDirectory = mkdtempSync(join(root, 'health-'));
      maintenance = createMaintenance({db, directory, now, signal: new AbortController().signal,
        reportDirectory, healthIdentities: () => ({configured: store.accounts().length})});
    } finally {
      for (const [key, value] of prior) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
  await restart();
  const {bsize, bavail} = statfsSync(directory);
  return {root, now, restart, read, checkDatabase, get db() { return db; }, folder,
    overCapacity: bsize * bavail + 4096 * MiB,
    files: () => readdirSync(folder).sort().map(name => join(folder, name)),
    health: () => JSON.parse(readFileSync(join(reportDirectory, 'health-' + process.pid + '.json'))),
    async tick(delta) {
      at += delta;
      store.directory([{accountId, name: '集成验证'}], at);
      const accounts = store.accounts();
      await maintenance.tick({accounts, rooms: [], health: {directoryReady: store.verifiedAt() === at,
        directoryAt: store.verifiedAt(), directory: {accounts: accounts.length}}});
      return read();
    }};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 同盘另一中心预留触发提前告警，单次备份仍可完成，数据库增长与日志占用计入预算', async t => {
    const app = await center(t, tenant);
    await app.restart({PEER_BACKUP_BYTES: app.overCapacity});
    const initial = await app.tick(0);
    assert.deepEqual(initial.alerts.map(row => row.code), ['disk_low']);
    assert.equal(initial.backup.count, 1);
    assert.equal(initial.backup.error, null);
    assert.equal(initial.resources.peerBackupBytes, app.overCapacity);
    assert.ok(initial.resources.diskWarningBytes > initial.resources.diskFreeBytes);
    assert.ok(initial.resources.backupRequiredBytes < initial.resources.diskFreeBytes);
    assert.deepEqual(app.health().alerts, ['disk_low']);
    assert.equal(app.health().diskWarningBytes, initial.resources.diskWarningBytes);
    assert.deepEqual(app.read(false), {asOf: app.now(), alerts: []});
    await app.restart();
    app.db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE facts(value BLOB); ' +
      'INSERT INTO facts VALUES(zeroblob(8388608))');
    const {resources, alerts} = await app.tick(minute);
    assert.deepEqual(alerts, []);
    const pages = app.db.prepare('PRAGMA page_count').get().page_count;
    const bytes = app.db.prepare('PRAGMA page_size').get().page_size * pages;
    assert.equal(resources.backupBytes, bytes);
    assert.equal(resources.peerBackupBytes, bytes);
    assert.ok(resources.growthBytes >= 8 * MiB);
    assert.ok(resources.logBytes >= 8 * MiB);
    assert.ok(resources.backupRequiredBytes >= bytes + 64 * MiB + resources.growthBytes);
    assert.ok(resources.diskWarningBytes >= Math.max(512 * MiB, resources.backupRequiredBytes * 2));
  });

  test(tenant + ' 空间预检只阻止新副本，重启保留退避，恢复后清除告警和失败记录', async t => {
    const app = await center(t, tenant);
    const good = await app.tick(0);
    const [file] = app.files(), original = digest(file);
    const settings = {BACKUP_RESERVE_BYTES: app.overCapacity};
    await app.restart(settings);
    let result = await app.tick(interval);
    const incident = result.alerts.find(row => row.code === 'backup_failed');
    assert.ok(incident);
    assert.match(incident.message, /空间预检/u);
    for (const delay of [5, 5, 10, 20, 40, 60, 60]) {
      assert.equal(result.backup.stage, 'space');
      assert.equal(result.backup.retryAt, app.now() + delay * minute);
      assert.equal(result.backup.at, good.backup.at);
      assert.equal(result.backup.count, 1);
      assert.equal(app.health().backupStage, 'space');
      assert.equal(app.health().backupRetryAt, result.backup.retryAt);
      assert.ok(!JSON.stringify([result, app.health()]).includes(app.root));
      assert.deepEqual(app.files(), [file]);
      assert.equal(digest(file), original);
      assert.equal(result.alerts.find(row => row.code === 'backup_failed').id, incident.id);
      assert.ok(result.alerts.some(row => row.code === 'disk_low'));
      await app.restart(settings);
      const waiting = await app.tick(delay * minute - 1);
      assert.equal(waiting.backup.retryAt, result.backup.retryAt);
      assert.equal(waiting.backup.count, 1);
      result = await app.tick(1);
    }
    assert.ok(app.db.prepare('SELECT COUNT(*) AS n FROM td_maintenance_backup WHERE failed=1').get().n <= 6);
    await app.restart();
    const recovered = await app.tick(result.backup.retryAt - app.now());
    assert.deepEqual(recovered.alerts, []);
    assert.equal(recovered.backup.count, 2);
    assert.equal(recovered.backup.error, null);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM td_maintenance_backup WHERE failed=1').get().n, 0);
    assert.equal(digest(file), original);
    app.files().forEach(app.checkDatabase);
  });

  test(tenant + ' 外键损坏只在完整性校验阶段失败，不发布半成品，不影响上一份有效副本', async t => {
    const app = await center(t, tenant);
    const {backup} = await app.tick(0);
    const [file] = app.files(), original = digest(file);
    app.db.exec('PRAGMA foreign_keys=OFF; CREATE TABLE parent(id INTEGER PRIMARY KEY); ' +
      'CREATE TABLE child(parentId INTEGER REFERENCES parent); INSERT INTO child VALUES(1); PRAGMA foreign_keys=ON');
    const failed = await app.tick(interval);
    assert.equal(failed.backup.at, backup.at);
    assert.equal(failed.backup.stage, 'verify');
    assert.match(failed.alerts[0].message, /完整性校验/u);
    assert.deepEqual(app.files(), [file]);
    assert.equal(digest(file), original);
    app.db.exec('INSERT INTO parent VALUES(1)');
    const restored = await app.tick(5 * minute);
    assert.equal(restored.backup.count, 2);
    assert.deepEqual(restored.alerts, []);
    app.files().forEach(app.checkDatabase);
  });

  test(tenant + ' 已损坏快照不占八份有效配额，轮转受阻只重试清理，不重复生成快照', async t => {
    const app = await center(t, tenant);
    for (let i = 0; i < 8; i++) await app.tick(i ? interval : 0);
    const files = app.files(), first = files[0];
    const bytes = readFileSync(files[7]);
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(files[7], bytes);
    const damaged = await app.tick(minute);
    assert.equal(damaged.backup.count, 7);
    assert.equal(damaged.backup.stage, 'inspect');
    const repaired = await app.tick(5 * minute);
    assert.equal(repaired.backup.count, 8);
    assert.ok(existsSync(first));
    const saving = app.tick(interval);
    const signal = AbortSignal.timeout(5000);
    while (!readdirSync(app.folder).some(name => name.startsWith('.snapshot-'))) await setImmediate(undefined, {signal});
    chmodSync(first, 0o640);
    const blocked = await saving;
    assert.equal(blocked.backup.stage, 'rotate');
    assert.equal(blocked.backup.count, 9);
    assert.equal(blocked.backup.at, app.now());
    assert.ok(existsSync(first));
    chmodSync(first, 0o600);
    await app.restart();
    const finished = await app.tick(5 * minute);
    assert.equal(finished.backup.count, 8);
    assert.equal(finished.backup.at, blocked.backup.at);
    assert.equal(finished.backup.error, null);
    assert.deepEqual(finished.alerts, []);
    assert.equal(existsSync(first), false);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM td_maintenance_backup WHERE failed=1').get().n, 0);
  });
}

test('同盘两中心并行备份独立核算对方的容量预留，快照保持企业隔离', async t => {
  const [first, second] = await Promise.all(['orgbravo', 'orgalpha'].map(tenant => center(t, tenant)));
  await Promise.all([first.restart({PEER_BACKUP_BYTES: 128 * MiB}), second.restart({PEER_BACKUP_BYTES: 768 * MiB})]);
  const [a, b] = await Promise.all([first.tick(0), second.tick(0)]);
  assert.equal(a.resources.peerBackupBytes, 128 * MiB);
  assert.equal(b.resources.peerBackupBytes, 768 * MiB);
  assert.equal(a.resources.diskWarningBytes, 512 * MiB);
  assert.ok(b.resources.diskWarningBytes > 768 * MiB + b.resources.backupRequiredBytes);
  assert.equal(a.backup.error, null);
  assert.equal(b.backup.error, null);
  const [aFile] = first.files(), [bFile] = second.files();
  first.checkDatabase(aFile);
  second.checkDatabase(bFile);
  assert.throws(() => first.checkDatabase(bFile), /企业归属/u);
  assert.throws(() => second.checkDatabase(aFile), /企业归属/u);
});
