import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {
  chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {createCenterStore, flags} from '../src/orgbravo/center-store.mjs';
import {backupKnowledge} from '../src/orgbravo/knowledge-backup.mjs';
import {createKnowledgeMirror} from '../src/orgbravo/knowledge-mirror.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';
import {createMaintenance} from '../src/orgbravo/maintenance.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {createOrgbravoReadThrottle} from '../src/orgbravo/ocean-transport.mjs';
import {createRecovery} from '../src/orgbravo/recovery.mjs';
import {safetyStore} from '../src/orgbravo/safety-store.mjs';
import {createTeam} from '../src/orgbravo/team.mjs';

const cli = fileURLToPath(new URL('../scripts/orgbravo-restore.mjs', import.meta.url));
const ids = ['900000000000000011', '900000000000000022', '900000000000000033'];
const start = Date.parse('2026-11-01T09:00:00+08:00');
const hour = 3_600_000;
const listing = {action: 'list'};
const admin = {admin: true, deviceId: 'admin-test', allowedIds: ids};
const member = {admin: false, deviceId: 'reader-test', allowedIds: [ids[0]]};
const codes = result => result.alerts.map(row => row.code).sort();
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const run = (source, directory) => spawnSync(process.execPath, [cli, '--backup', source, '--directory', directory],
  {encoding: 'utf8', timeout: 10_000});

function fixture(t, readStats) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'td-maintenance-')));
  const directory = join(root, 'center');
  const folder = join(directory, 'backups');
  mkdirSync(directory, {mode: 0o700});
  const db = openPrivateDb(directory, 'orgbravo-v2.sqlite');
  db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
  const store = createCenterStore(db);
  const clock = {at: start};
  const now = () => clock.at;
  const lifetime = new AbortController();
  const open = () => createMaintenance({db, now, directory, signal: lifetime.signal, readStats});
  const maintenance = open();
  t.after(async () => {
    try { await maintenance.close(); }
    finally { db.close(); rmSync(root, {recursive: true, force: true}); }
  });
  const accounts = ids.map((accountId, index) => ({accountId, name: '合成账户' + index, costAt: null, stale: true}));
  store.directory(accounts, now());
  const context = {accounts, rooms: [], health: {directoryReady: true, ordersEnabled: true, directory: {accounts: ids.length}}};
  const list = () => maintenance.dispatch({...admin, request: listing});
  const tick = () => maintenance.tick(context);
  const files = () => readdirSync(folder).sort().map(name => join(folder, name));
  return {root, directory, folder, db, store, clock, now, lifetime, open, maintenance, context, list, tick, files};
}

test('维护页仅对管理员提供中心接口统计，冷却期间本地拦截不重复计入平台请求', async t => {
  const throttle = createOrgbravoReadThrottle();
  const {tick, maintenance, list} = fixture(t, throttle.readStats);
  await tick();
  const path = oceanPaths.standard;
  const at = Date.now();
  throttle.coolDown(30_000, path, ids[0], 'readPath', 40100);
  assert.throws(() => throttle.check(path, ids[1]), {code: 429});
  throttle.check(oceanPaths.rooms, ids[1]);
  const {oceanReads} = list();
  const row = oceanReads.paths[path];
  assert.equal(row.limited, 1);
  assert.equal(row.requests, 0);
  assert.equal(row.cooldownRejected, 1);
  assert.equal(row.lastCode, 40100);
  assert.ok(row.retryAt >= at + 29_000);
  assert.equal(oceanReads.paths[oceanPaths.rooms].limited, 0);
  assert.ok(ids.every(id => !JSON.stringify(oceanReads).includes(id)));
  assert.equal(Object.hasOwn(maintenance.dispatch({...member, request: listing}), 'oceanReads'), false);
});

test('空闲、限流、持续失败、同场多户异常、范围过滤和告警恢复均按中心快照处理', async t => {
  const {tick, clock, context, maintenance, list, db, open} = fixture(t);
  const dispatch = (identity, request) => maintenance.dispatch({...identity, request});
  assert.throws(list, {status: 503});
  await tick();
  clock.at += hour;
  await tick();
  assert.deepEqual(codes(list()), []);
  assert.ok(list().resources.memoryBytes > 0 && list().resources.diskFreeBytes > 0);
  assert.deepEqual(dispatch(member, listing), {asOf: clock.at, alerts: []});
  assert.throws(() => dispatch({...member, allowedIds: []}, listing), {status: 403});
  assert.throws(() => dispatch({...member, allowedIds: ['1234']}, listing), {status: 403});
  assert.throws(() => dispatch({...member, admin: true}, listing), {status: 403});
  assert.throws(() => dispatch(member, {...listing, admin: true}), {status: 400});
  assert.throws(() => dispatch(admin, {action: 'restore'}), {status: 400});
  context.health.collection = {costs: {throttled: 1}};
  context.health.directory.retrying = 1;
  context.rooms = [
    {status: 'LIVING', accountIds: [ids[2], ids[0]], orderCount: null, ordersAt: null},
    {status: 'END', accountIds: [ids[1]], orderCount: null, ordersAt: null},
  ];
  await tick();
  assert.deepEqual(codes(list()), ['rate_limited']);
  context.accounts[2].costQueriedAt = clock.at + 300_000;
  clock.at += 300_000;
  await tick();
  const current = list();
  assert.deepEqual(codes(current), ['api_failures', 'collection_stalled', 'order_abnormal', 'rate_limited']);
  const visible = dispatch(member, listing);
  assert.deepEqual(codes(visible), ['collection_stalled']);
  assert.deepEqual(visible.alerts[0].accountIds, [ids[0]]);
  for (const privateValue of [ids[1], ids[2], 'backup', 'resources', '合成账户']) {
    assert.ok(!JSON.stringify(visible).includes(privateValue));
  }
  const request = {action: 'ack', id: visible.alerts[0].id};
  assert.throws(() => dispatch(member, request), {status: 403});
  assert.throws(() => dispatch(admin, {...request, deviceId: 'fake'}), {status: 400});
  dispatch(admin, request);
  const acknowledgedAt = clock.at;
  clock.at += 1;
  dispatch({...admin, deviceId: 'second'}, request);
  assert.equal(dispatch(member, listing).alerts[0].acknowledged, true);
  await maintenance.close();
  const restarted = open();
  try {
    await restarted.tick(context);
    const read = () => restarted.dispatch({...admin, request: listing});
    assert.deepEqual(codes(read()), codes(current));
    assert.equal(read().alerts.find(row => row.id === request.id).acknowledged, true);
    await restarted.tick({health: {directoryReady: false, collectorError: '合成故障'}, accounts: [], rooms: []});
    assert.throws(read, {status: 503});
    await restarted.tick(context);
    assert.equal(read().alerts.find(row => row.id === request.id).acknowledged, true);
    assert.equal(db.prepare('SELECT resolvedAt FROM td_maintenance_alert WHERE id=?').get(request.id).resolvedAt, null);
    context.health.directory.retrying = 0;
    context.health.collection = {};
    context.accounts[0].costAt = clock.at;
    context.rooms[0].orderCount = 0;
    context.rooms[0].ordersAt = clock.at;
    await restarted.tick(context);
    assert.deepEqual(codes(read()), []);
    assert.throws(() => restarted.dispatch({...admin, request}), {status: 409});
    const row = db.prepare('SELECT * FROM td_maintenance_alert WHERE id=?').get(request.id);
    assert.equal(row.acknowledgedBy, admin.deviceId);
    assert.equal(row.acknowledgedAt, acknowledgedAt);
    assert.equal(row.resolvedAt, clock.at);
    context.health.directoryReady = false;
    context.health.collectorError = '合成异常内容';
    await restarted.tick(context);
    clock.at += 300_000;
    await restarted.tick(context);
    assert.throws(read, {status: 503});
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM td_maintenance_alert WHERE resolvedAt IS NULL').get().n, 2);
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM td_maintenance_alert').all()).includes('合成异常内容'));
  } finally {
    await restarted.close();
  }
});

test('独占主库在线备份期间保持整笔写入，重复触发与重启限频，八份轮换不清理其他文件', async t => {
  const {db, tick, clock, list, files, folder, open, context} = fixture(t);
  db.exec(`CREATE TABLE payload (n INTEGER PRIMARY KEY, value BLOB);
    INSERT INTO payload VALUES(1,zeroblob(8388608)),(2,zeroblob(64))`);
  const tasks = Array.from({length: 10}, tick);
  let writes = 0;
  const signal = AbortSignal.timeout(8000);
  while (!existsSync(folder) || !files().some(file => file.endsWith('.sqlite'))) {
    await setImmediate(undefined, {signal});
    if (writes < 3 && existsSync(folder) && files().length) {
      db.exec('BEGIN; UPDATE payload SET n=n+2; COMMIT');
      writes++;
    }
    if (list().backup.error) assert.fail(list().backup.error);
  }
  await Promise.all(tasks);
  assert.ok(writes > 0);
  assert.equal(list().backup.count, 1);
  assert.equal(lstatSync(folder).mode & 0o7777, 0o700);
  assert.equal(files().length, 1);
  const [first] = files();
  assert.equal(lstatSync(first).mode & 0o7777, 0o600);
  assert.ok(first.endsWith('-' + hash(first) + '.sqlite'));
  const copy = new DatabaseSync(first, {readOnly: true});
  try {
    const rows = copy.prepare('SELECT n FROM payload ORDER BY n').all();
    assert.equal(rows[1].n - rows[0].n, 1);
    assert.equal(rows[0].n % 2, 1);
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { copy.close(); }
  db.exec('DROP TABLE payload; VACUUM');
  writeFileSync(join(folder, 'keep.sqlite'), '其他文件', {mode: 0o600});
  const next = open();
  const read = () => next.dispatch({...admin, request: listing});
  try {
    clock.at += 6 * hour - 1;
    await next.tick(context);
    assert.equal(files().length, 2);
    for (let n = 1; n <= 9; n++) {
      clock.at = start + n * 6 * hour;
      await next.tick(context);
    }
    assert.equal(read().backup.count, 8);
    assert.equal(read().backup.verifiedAt, clock.at);
    assert.equal(read().backup.error, null);
    assert.equal(files().length, 9);
    assert.equal(existsSync(first), false);
    assert.equal(readFileSync(join(folder, 'keep.sqlite'), 'utf8'), '其他文件');
  } finally { await next.close(); }
});

test('跨北京零点的在线快照按拷贝完成时间登记，副本只含此前的原始登记，时钟回拨后限频重试', async t => {
  const {db, tick, clock, list, files, folder} = fixture(t);
  const ledger = 'SELECT * FROM td_maintenance_backup ORDER BY at';
  await tick();
  const previous = db.prepare(ledger).all();
  const midnight = Date.parse('2026-11-02T00:00:00+08:00');
  clock.at = midnight - 1;
  const saving = tick();
  clock.at = midnight;
  await saving;
  const [first, latest] = files();
  assert.equal(latest, join(folder, 'orgbravo-' + midnight + '-' + hash(latest) + '.sqlite'));
  assert.equal(list().backup.at, midnight);
  const registrations = db.prepare(ledger).all();
  assert.deepEqual(registrations.slice(0, 1), previous);
  assert.equal(registrations[1].at, midnight);
  assert.equal(registrations[1].digest, hash(latest));
  assert.ok(registrations[1].verifiedAt >= midnight);
  const copy = new DatabaseSync(latest, {readOnly: true});
  try { assert.deepEqual(copy.prepare(ledger).all(), previous); }
  finally { copy.close(); }

  const due = midnight + 6 * hour;
  clock.at = due;
  const rollback = tick();
  clock.at--;
  await rollback;
  clock.at = due + 299_999;
  await tick();
  assert.ok(list().backup.error);
  assert.deepEqual(files(), [first, latest]);
  assert.deepEqual(db.prepare(ledger).all().slice(0, 2), registrations);
  clock.at++;
  await tick();
  assert.equal(list().backup.error, null);
  assert.equal(list().backup.at, clock.at);
  assert.equal(files().length, 3);
});

test('备份子目录符号链接和宽权限触发持久告警，恢复权限后限频重试并清除告警', async t => {
  const {folder, root, clock, list, tick, maintenance} = fixture(t);
  const outside = join(root, 'outside');
  mkdirSync(outside, {mode: 0o700});
  symlinkSync(outside, folder);
  await tick();
  assert.deepEqual(readdirSync(outside), []);
  const incident = list().alerts.find(row => row.code === 'backup_failed');
  assert.ok(incident);
  assert.ok(list().backup.error && !list().backup.error.includes(root));
  assert.deepEqual(maintenance.dispatch({...member, request: listing}).alerts, []);
  unlinkSync(folder);
  mkdirSync(folder, {mode: 0o700});
  chmodSync(folder, 0o755);
  clock.at += 300_000;
  await tick();
  assert.equal(list().alerts[0].id, incident.id);
  chmodSync(folder, 0o700);
  clock.at += 299_999;
  await tick();
  assert.deepEqual(readdirSync(folder), []);
  clock.at++;
  await tick();
  assert.deepEqual(codes(list()), []);
  assert.equal(list().backup.error, null);
  assert.equal(list().backup.count, 1);
});

test('在线备份中止后可等待关闭，主库仍由中心持有且没有半成品', {timeout: 5000}, async t => {
  const {db, tick, folder, files, lifetime, maintenance, list} = fixture(t);
  db.exec('CREATE TABLE content(v BLOB); INSERT INTO content VALUES(zeroblob(16777216))');
  const pending = tick();
  const signal = AbortSignal.timeout(4000);
  while (!existsSync(folder) || !files().length) await setImmediate(undefined, {signal});
  lifetime.abort();
  await Promise.all([maintenance.close(), pending, maintenance.close()]);
  assert.deepEqual(files(), []);
  assert.throws(list, {status: 503});
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  assert.equal(db.prepare('SELECT length(v) AS n FROM content').get().n, 16777216);
});

test('命令行从中心在线快照恢复，重新打开验证托管、投手授权、停止许可和未决回执', async t => {
  const {db, now, store, root, files, tick, directory} = fixture(t);
  const {store: controls} = safetyStore({db, now});
  createRecovery({db});
  createTeam({db, now});
  store.replace('demo', new Set([ids[0]]));
  store.request(ids[0], flags.watch | flags.rooms);
  const originalPolicy = {deviceId: 'operator', principal: 'synthetic', name: '测试投手', suspended: false,
    expiresAt: null, viewIds: ids, controlIds: ids, managedIds: ids, bindings: []};
  db.prepare("INSERT INTO td_team_operator VALUES('operator',?,1)").run(JSON.stringify(originalPolicy));
  db.prepare("INSERT INTO td_team_audit VALUES(1,?,'admin','save','operator',NULL,'[]')").run(now());
  for (const [n, accountId] of ids.entries()) {
    const key = String(n + 1);
    const plan = {source: 'manual', identity: {accountId}};
    controls.reserve(key, 'operator', 'operations:test', plan, now(), now() + hour);
    if (n) assert.ok(controls.claim(key, 'operations:test', now()));
  }
  assert.ok(controls.send('3', 'operations:test', 0, now(), now() + 60_000));
  db.prepare("INSERT INTO td_safety_review VALUES('3','review','operator',?,'{}','verified',1,?)").run(now(), now());
  db.prepare("INSERT INTO td_managed_lease VALUES('l','g','o','operator','r',?,'{}',2,?,?,?)")
    .run(ids[0], now(), now() + hour, now() + 90_000);
  db.prepare("INSERT INTO td_safety_policy VALUES(?,'r','operator',?,?,'{}','{}')").run(ids[0], now(), now() + hour);
  db.prepare("INSERT INTO td_safety_grant VALUES('a','operator',?,'r',?,?,'{}','{}','armed',NULL)")
    .run(ids[0], now(), now() + hour);
  db.prepare("INSERT INTO td_safety_grant VALUES('b','operator',?,'r',?,?,'{}','{}','checking','3')")
    .run(ids[2], now(), now() + hour);
  await tick();
  const [source] = files(), before = hash(source);
  const target = join(root, 'drill');
  const result = run(source, target);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /停用托管 1 条，暂停投手策略 1 条，保留未决回执 1 条/u);
  assert.equal(lstatSync(target).mode & 0o7777, 0o700);
  assert.deepEqual(readdirSync(target), ['orgbravo-v2.sqlite']);
  assert.equal(lstatSync(join(target, 'orgbravo-v2.sqlite')).mode & 0o7777, 0o600);
  const copy = openPrivateDb(target, 'orgbravo-v2.sqlite');
  try {
    const first = sql => copy.prepare(sql).get();
    assert.equal(first('PRAGMA integrity_check').integrity_check, 'ok');
    assert.equal(first('SELECT COUNT(*) AS n FROM td_center_account').n, ids.length);
    assert.equal(first('SELECT COUNT(*) AS n FROM td_center_watch').n, 0);
    assert.equal(first('SELECT sum(pending) AS flags FROM td_center_account').flags, flags.rooms);
    assert.equal(first('SELECT leaseUntil FROM td_managed_lease').leaseUntil, null);
    assert.equal(first('SELECT expiresAt FROM td_safety_policy').expiresAt, 0);
    assert.equal(first('SELECT COUNT(*) AS n FROM td_safety_review').n, 0);
    assert.equal(first("SELECT status FROM td_safety_grant WHERE grantId='a'").status, 'revoked');
    assert.equal(first("SELECT status FROM td_safety_grant WHERE grantId='b'").status, 'pending');
    assert.equal(first("SELECT COUNT(*) AS n FROM td_control_receipt WHERE state='revoked'").n, 2);
    const pending = first("SELECT * FROM td_control_receipt WHERE state='pending'");
    assert.ok(pending.revokedAt > 0);
    assert.deepEqual({...pending, revokedAt: null}, {...controls.get('3')});
    assert.equal(first('SELECT digest FROM td_maintenance_restore').digest, before);
    assert.equal(first('SELECT COUNT(*) AS n FROM td_maintenance_backup').n, 0);
    const policy = JSON.parse(first('SELECT policy FROM td_team_operator').policy);
    assert.deepEqual(policy, {...originalPolicy, suspended: true, viewIds: [], controlIds: [], managedIds: []});
    assert.equal(first('SELECT action FROM td_team_audit ORDER BY version DESC').action, 'restore');
    assert.equal(run(source, target).status, 1);
    assert.equal(run(source, directory).status, 1);
    assert.equal(first('PRAGMA integrity_check').integrity_check, 'ok');
  } finally { copy.close(); }
  assert.equal(hash(source), before);
  assert.equal(controls.get('1').state, 'granted');
  assert.equal(controls.get('3').revokedAt, null);
  assert.equal(db.prepare('SELECT leaseUntil FROM td_managed_lease').get().leaseUntil, now() + 90_000);
});

test('恢复拒绝父目录穿透、符号链接、硬链接、过宽权限、附属日志和快照损坏，失败不发布数据库', async t => {
  const {tick, files, root, directory, folder} = fixture(t);
  await tick();
  const [source] = files();
  const target = join(root, 'drill');
  function rejected(input, output) {
    const result = run(input, output);
    assert.equal(result.status, 1, result.stdout);
    assert.ok(!result.stderr.includes(root));
    assert.equal(existsSync(target), false);
  }
  rejected(source, directory + '/../drill');
  rejected(folder + '/../backups/' + source.split('/').at(-1), target);
  const alias = join(root, 'alias');
  symlinkSync(root, alias);
  rejected(source, join(alias, 'drill'));
  rejected(source.replace(root, alias), target);
  const other = join(root, 'linked');
  linkSync(source, other);
  rejected(source, target);
  unlinkSync(other);
  chmodSync(source, 0o644);
  rejected(source, target);
  chmodSync(source, 0o600);
  writeFileSync(source + '-wal', '附属文件', {mode: 0o600});
  rejected(source, target);
  unlinkSync(source + '-wal');
  writeFileSync(source, '损坏的数据库');
  rejected(source, target);
  const corrupt = join(folder, 'orgbravo-' + start + '-' + hash(source) + '.sqlite');
  writeFileSync(corrupt, readFileSync(source), {mode: 0o600});
  rejected(corrupt, target);
});

test('发布快照时目录同步失败会回收新链接，目标同名冲突时保留已有文件', async t => {
  const {tick, files, root, folder} = fixture(t);
  await tick();
  const [source] = files();
  const staged = join(folder, '.snapshot-test'), target = join(folder, 'orgbravo-' + (start + 1) + '-' + hash(source) + '.sqlite');
  const module = new URL('../src/orgbravo/maintenance-backup.mjs', import.meta.url).href;
  function attempt() {
    copyFileSync(source, staged);
    return spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--allow-fs-write=' + root,
      '--input-type=module', '-e', `import {publish} from ${JSON.stringify(module)}; publish(process.argv[1], process.argv[2])`,
      staged, target], {encoding: 'utf8', timeout: 5_000});
  }
  const denied = attempt();
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /ERR_ACCESS_DENIED.*fsync/u);
  assert.deepEqual(files(), [source]);
  writeFileSync(target, '其他文件', {flag: 'wx', mode: 0o600});
  const conflict = attempt();
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /EEXIST/u);
  assert.equal(readFileSync(target, 'utf8'), '其他文件');
  assert.equal(hash(staged), hash(source));
});

test('权限模式拒绝同步目录时恢复失败，不遗留目标库且允许用原快照重试', async t => {
  const {tick, files, root} = fixture(t);
  await tick();
  const [source] = files(), before = hash(source), target = join(root, 'drill');
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--allow-fs-write=' + root,
    cli, '--backup', source, '--directory', target], {encoding: 'utf8', timeout: 10_000});
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /恢复失败/u);
  assert.equal(existsSync(target), false);
  assert.equal(hash(source), before);
  assert.equal(run(source, target).status, 0);
});

test('恢复时另一进程抢先创建目标库或替换目标目录，保留接管者的文件', async t => {
  const {db, tick, files, root} = fixture(t);
  db.exec('CREATE TABLE content(v BLOB); INSERT INTO content VALUES(zeroblob(4194304))');
  await tick();
  const [source] = files(), before = hash(source);
  for (const replace of [false, true]) {
    const target = join(root, replace ? 'replaced' : 'claimed');
    const child = spawn(process.execPath, [cli, '--backup', source, '--directory', target], {timeout: 10_000});
    const done = once(child, 'close');
    try {
      const signal = AbortSignal.timeout(5000);
      let entry;
      while (!entry) {
        await setImmediate(undefined, {signal});
        assert.equal(child.exitCode, null);
        if (existsSync(target)) entry = readdirSync(target).find(name => name.startsWith('.restore-'));
      }
      if (replace) {
        renameSync(target, join(root, 'prior'));
        mkdirSync(target, {mode: 0o700});
      }
      const name = replace ? entry : 'orgbravo-v2.sqlite';
      const claimed = join(target, name);
      writeFileSync(claimed, '另一进程持有', {flag: 'wx', mode: 0o600});
      assert.equal((await done)[0], 1);
      assert.equal(readFileSync(claimed, 'utf8'), '另一进程持有');
      assert.deepEqual(readdirSync(target), [name]);
      assert.equal(hash(source), before);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await done;
    }
  }
});

test('WAL 主库持续写入，快照可独立恢复且原库日志设置不变', async t => {
  const {db, tick, list, files, root, clock} = fixture(t);
  assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal');
  await tick();
  db.exec('CREATE TABLE extra(n INTEGER); INSERT INTO extra VALUES(17)');
  clock.at += 6 * hour;
  await tick();
  assert.equal(list().backup.error, null);
  assert.equal(files().length, 2);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  const target = join(root, 'drill');
  assert.equal(run(files()[1], target).status, 0);
  const copy = openPrivateDb(target, 'orgbravo-v2.sqlite');
  try {
    assert.equal(copy.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    assert.equal(copy.prepare('SELECT n FROM extra').get().n, 17);
  } finally { copy.close(); }
});

test('最近成功快照丢失、同等长度内容损坏均告警，下一次备份成功后恢复并只计入有效文件', async t => {
  const {clock, list, tick, files, maintenance, open, context, root} = fixture(t);
  await tick();
  clock.at += 6 * hour;
  await tick();
  assert.equal(list().backup.count, 2);
  unlinkSync(files()[1]);
  clock.at += 60_000;
  await tick();
  const lost = list();
  assert.deepEqual(codes(lost), ['backup_failed']);
  assert.equal(lost.backup.at, start);
  assert.equal(lost.backup.count, 1);
  clock.at += 300_000;
  await tick();
  assert.deepEqual(codes(list()), []);
  assert.equal(list().backup.count, 2);
  const latest = files()[1], bytes = readFileSync(latest);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(latest, bytes);
  await maintenance.close();
  const fresh = open();
  const read = () => fresh.dispatch({...admin, request: listing});
  try {
    clock.at += 60_000;
    await fresh.tick(context);
    assert.deepEqual(codes(read()), ['backup_failed']);
    assert.notEqual(read().alerts[0].id, lost.alerts[0].id);
    assert.equal(read().backup.count, 1);
    assert.equal(read().backup.verifiedAt, start);
    clock.at += 300_000;
    await fresh.tick(context);
    assert.deepEqual(codes(read()), []);
    assert.equal(read().backup.verifiedAt, clock.at);
    assert.equal(read().backup.count, 2);
    assert.equal(run(latest, join(root, 'damaged')).status, 1);
  } finally { await fresh.close(); }
});

test('巨量接口访问凭据只按被动读数告警，区分无读数、临期、过期与续期，仅管理员可读取', async t => {
  const {tick, list, clock, context, maintenance, db} = fixture(t);
  const memberView = () => maintenance.dispatch({...member, request: listing});
  for (const expiry of [undefined, null, 0, '123', Number.NaN, Number.MAX_SAFE_INTEGER]) {
    context.oceanExpiresAt = expiry;
    await tick();
    assert.equal(list().oceanExpiresAt, null);
    assert.deepEqual(codes(list()), []);
  }
  const expiry = clock.at + hour + 1;
  context.oceanExpiresAt = expiry;
  await tick();
  assert.equal(list().oceanExpiresAt, expiry);
  assert.deepEqual(codes(list()), []);
  clock.at++;
  await tick();
  const [warning] = list().alerts;
  assert.equal(warning.code, 'ocean_expiring');
  assert.equal(warning.level, 'warning');
  assert.match(warning.message, /巨量引擎接口访问凭据.*到期/u);
  assert.deepEqual(memberView(), {asOf: clock.at, alerts: []});
  maintenance.dispatch({...admin, request: {action: 'ack', id: warning.id}});
  clock.at += hour;
  await tick();
  const [critical] = list().alerts;
  assert.equal(critical.code, 'ocean_expired');
  assert.equal(critical.level, 'critical');
  assert.notEqual(critical.id, warning.id);
  assert.equal(critical.acknowledged, false);
  assert.match(critical.message, /巨量引擎接口访问凭据已到期/u);
  assert.deepEqual(memberView(), {asOf: clock.at, alerts: []});
  clock.at += 1;
  context.oceanExpiresAt = clock.at + 24 * hour;
  await tick();
  assert.deepEqual(codes(list()), []);
  assert.equal(list().oceanExpiresAt, context.oceanExpiresAt);
  assert.equal(db.prepare("SELECT count(*) AS n FROM td_maintenance_alert WHERE code LIKE 'ocean_%' AND resolvedAt IS NOT NULL").get().n, 2);
});

test('旧快照缺少知识库绑定密钥时升级即备份，重启保留原有周期', async t => {
  const {tick, db, clock, context, open, maintenance, files} = fixture(t);
  await tick();
  await maintenance.close();
  assert.equal(files().length, 1);
  db.exec(`CREATE TABLE td_learning_secret (
    id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL CHECK(length(secret)=32)
  ) STRICT;
  INSERT INTO td_learning_secret VALUES(1,randomblob(32))`);
  for (let run = 0; run < 2; run++) {
    const next = open();
    try {
      if (!run) {
        clock.at--;
        await next.tick(context);
        clock.at++;
        await next.tick(context);
        assert.equal(files().length, 1);
      }
      clock.at += 1000;
      await next.tick(context);
    } finally { await next.close(); }
    assert.equal(files().length, 2);
    const copy = new DatabaseSync(files().at(-1), {readOnly: true});
    const key = source => source.prepare('SELECT secret FROM td_learning_secret WHERE id=1').get().secret;
    try { assert.deepEqual(key(copy), key(db)); }
    finally { copy.close(); }
  }
});

test('绑定密钥相同但旧快照不含知识库镜像时，首次启动补齐密文，重启不重复备份', async t => {
  const {tick, db, clock, now, context, open, maintenance, files} = fixture(t);
  db.exec(`CREATE TABLE td_learning_secret (
    id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL CHECK(length(secret)=32)
  ) STRICT;
  INSERT INTO td_learning_secret VALUES(1,randomblob(32))`);
  await tick();
  await maintenance.close();
  assert.equal(files().length, 1);
  const source = new DatabaseSync(':memory:');
  const scope = createHash('sha256').update('本机业务记录').digest('hex');
  try {
    const book = createLearningStore({db: source, scope});
    book.transaction(() => book.append('annotation', 'room', {note: '下播已核实'}, now()));
    const send = createKnowledgeMirror({db, now}).bind(null, {administrator: true, principal: scope});
    const state = await backupKnowledge({db: source, scope, send, signal: AbortSignal.timeout(10_000)});
    assert.equal(state.rows, 1);
    assert.equal(state.pending, false);
  } finally { source.close(); }
  for (let restart = 0; restart < 2; restart++) {
    clock.at += 1000;
    const next = open();
    try { await next.tick(context); }
    finally { await next.close(); }
    assert.equal(files().length, 2);
    const copy = new DatabaseSync(files().at(-1), {readOnly: true});
    const mirror = database => database.prepare('SELECT * FROM td_knowledge_mirror').all();
    try { assert.deepEqual(mirror(copy), mirror(db)); }
    finally { copy.close(); }
  }
});
