import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const companies = ['orgbravo', 'orgalpha'];
const at = Date.parse('2026-12-12T12:00:00+08:00');
const now = () => at;
const load = (company, name) => import(`../${company}/src/${company}/${name}.mjs`);
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');

function restore(company, source, target) {
  const cli = join(import.meta.dirname, '..', company, 'scripts', company + '-restore.mjs');
  const result = spawnSync(process.execPath, [cli, '--backup', source, '--directory', target],
    {encoding: 'utf8', timeout: 10_000});
  assert.ifError(result.error);
  return result.status;
}

async function fixture(t, company) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'arch-recovery-'));
  const {openPrivateDb} = await load(company, '../runtime/private-db');
  const db = openPrivateDb(root, company + '-v2.sqlite');
  t.after(() => { db.close(); rmSync(root, {recursive: true, force: true}); });
  const {createCenterStore} = await load(company, 'center-store');
  const {createBackups} = await load(company, 'maintenance-backup');
  const store = createCenterStore(db);
  const options = {db, directory: root, now, signal: AbortSignal.timeout(15_000)};
  const backups = createBackups(options);
  async function snapshot() {
    await Promise.all([backups.run(at), backups.run(at)]);
    assert.deepEqual(backups.status(), {at, verifiedAt: at, count: 1, error: null});
    const folder = join(root, 'backups');
    const files = readdirSync(folder);
    assert.equal(files.length, 1);
    const source = join(folder, files[0]);
    assert.equal(files[0], `${company}-${at}-${digest(source)}.sqlite`);
    return source;
  }
  return {db, root, store, options, snapshot};
}

function variant(root, source, company, change) {
  const path = join(root, 'copy.sqlite');
  copyFileSync(source, path);
  const copy = new DatabaseSync(path);
  try { change(copy); } finally { copy.close(); }
  const target = join(root, `${company}-${at}-${digest(path)}.sqlite`);
  renameSync(path, target);
  return target;
}

const spiStore = company => import(`../profiles/production/${company}/src/${company}/spi-store.mjs`);

for (const company of companies) {
  const other = companies.find(name => name !== company);
  const {createSpiStore} = await spiStore(company);

  test(company + ' 正式快照改企业前缀后拒绝恢复，原件可在同一目标重试且保留归档和未决锁', async t => {
    const {root, db, store, snapshot} = await fixture(t, company);
    createSpiStore(db);
    const {createSessionArchive} = await load(company, 'archive');
    const {createRoster} = await load(company, 'roster');
    const {safetyStore} = await load(company, 'safety-store');
    const {createRecovery} = await load(company, 'recovery');
    const {createSelection} = await load(company, 'selection');
    const accountIds = ['711', '712'], awemeId = 'archive_host', endedAt = at - 60_000;
    const accounts = accountIds.map(accountId => ({accountId, name: company, awemes: [{awemeId}]}));
    const room = {roomId: '811', anchorId: '812', awemeId, accountIds, status: 'END', partial: false,
      startedAt: endedAt - 600_000, endedAt, observedAt: at, ordersAt: at, sessionSpendFen: 1200, orderCount: 3,
      spendByAccount: accountIds.map(accountId => ({accountId, at, fen: 600})),
      costBasis: {firstAt: endedAt, through: endedAt, spendFen: 1200, orderCount: 3, unmatchedSpendFen: 0}};
    const full = {company, version: '2.0', asOf: at, rooms: [room], accounts, health: {ordersEnabled: true,
      directoryReady: true, directoryAt: at, directory: {accounts: 2, awemes: 2, rooms: 2}}};
    store.directory(accounts, at);
    store.replace('desk', new Set(accountIds));
    for (const account of store.accounts()) {
      account.data.awemes = {at, rows: [{awemeId}]};
      store.save(account, 0);
    }
    const selection = createSelection({db, now});
    selection.dispatch({deviceId: 'desk', summary: full, authorize: () => accountIds.every(store.exists),
      request: {action: 'save', version: 0, enabled: true, accountIds, awemeId}});
    function openArchive(db) {
      const {orderBinding} = createRoster({db, now, orderNames: {[awemeId]: '合成主播'}});
      return createSessionArchive({db, now, orderBinding});
    }
    const archive = openArchive(db);
    archive.record(full);
    archive.record(full);
    const query = {day: '2026-12-12', full, allowedIds: accountIds};
    const expected = archive.read(query);
    assert.equal(expected.rows.length, 1);
    const {store: receipts} = safetyStore({db, now});
    createRecovery({db});
    const owner = 'operations:desk';
    for (const accountId of accountIds) {
      const plan = {source: 'manual', identity: {company, accountId, roomId: room.roomId}};
      receipts.reserve(accountId, 'desk', owner, plan, at, at + 90_000);
    }
    assert.ok(receipts.claim('711', owner, at));
    assert.ok(receipts.send('711', owner, 0, at, at + 60_000));
    db.prepare("INSERT INTO td_safety_review VALUES('711','review','desk',?,'{}','verified',1,?)").run(at, at);
    db.prepare("INSERT INTO td_managed_lease VALUES('1','g','o','desk','811','711','{}',2,?,?,?)")
      .run(at, at + 90_000, at + 60_000);

    const source = await snapshot(), hash = digest(source), target = join(root, 'restore');
    const renamed = join(root, basename(source).replace(company, other));
    copyFileSync(source, renamed);
    assert.equal(restore(other, renamed, target), 1);
    assert.equal(existsSync(target), false);
    assert.equal(restore(company, source, target), 0);
    const path = join(target, company + '-v2.sqlite');
    const restored = new DatabaseSync(path);
    try {
      const first = sql => restored.prepare(sql).get();
      assert.equal(first('PRAGMA integrity_check').integrity_check, 'ok');
      assert.equal(first('PRAGMA foreign_key_check'), undefined);
      for (const table of ['td_session_archive', 'td_settlement', 'td_center_account']) {
        const sql = 'SELECT * FROM ' + table;
        assert.deepEqual(restored.prepare(sql).all(), db.prepare(sql).all());
      }
      for (const table of ['td_center_directory', 'td_center_watch', 'td_safety_review', 'td_maintenance_backup']) {
        assert.equal(first('SELECT count(*) AS n FROM ' + table).n, 0);
      }
      assert.equal(first('SELECT leaseUntil FROM td_managed_lease').leaseUntil, null);
      assert.equal(first('SELECT enabled FROM td_selection').enabled, 0);
      assert.equal(first('SELECT digest FROM td_maintenance_restore').digest, hash);
      const copy = safetyStore({db: restored, now}).store;
      const pending = copy.active('711');
      assert.ok(pending.revokedAt > 0);
      assert.deepEqual({...pending, revokedAt: null}, {...receipts.get('711')});
      assert.equal(copy.get('712').state, 'revoked');
      assert.throws(() => copy.reserve('new', 'desk', owner, JSON.parse(pending.plan), at, at + 90_000), /未决回执/u);
      const reopened = openArchive(restored);
      assert.deepEqual(reopened.read(query), expected);
      assert.deepEqual(reopened.read({...query, allowedIds: ['711']}).rows, []);
    } finally { restored.close(); }
    const before = digest(path);
    assert.equal(restore(company, source, target), 1);
    assert.equal(digest(path), before);
    assert.equal(digest(source), hash);
    assert.equal(digest(renamed), hash);
    assert.equal(receipts.get('712').state, 'granted');
    assert.equal(selection.pairs().size, 2);
  });

  test(company + ' 旧快照按正式中心两张企业表识别，拒绝跨企、混企、残缺及无归属快照', async t => {
    const {root, db, snapshot} = await fixture(t, company);
    createSpiStore(db);
    const source = await snapshot(), target = join(root, 'retry');
    const legacy = variant(root, source, company, copy => copy.exec('PRAGMA application_id=0'));
    const renamed = join(root, basename(legacy).replace(company, other));
    copyFileSync(legacy, renamed);
    const mixed = variant(root, source, company, (await spiStore(other)).createSpiStore);
    const conflict = variant(root, source, company, copy => copy.exec('PRAGMA application_id=42'));
    const partial = variant(root, legacy, company, copy => copy.exec(`DROP TABLE ${company}_spi_nonces`));
    const unknown = variant(root, partial, company, copy => copy.exec(`DROP TABLE ${company}_spi_inbox`));
    for (const file of [renamed, mixed, conflict, partial, unknown]) {
      assert.equal(restore(file === renamed ? other : company, file, target), 1);
      assert.equal(existsSync(target), false);
    }
    assert.equal(restore(company, legacy, target), 0);
  });

  for (const formal of [true, false]) test(company + ' 升级后复核旧登记，' +
    (formal ? '正式旧快照沿用原周期' : '无标记独立快照保留原件并立即补备份'), async t => {
    const {root, db, options, snapshot} = await fixture(t, company);
    if (formal) createSpiStore(db);
    const source = await snapshot();
    const copy = new DatabaseSync(source);
    try { copy.exec('PRAGMA application_id=0'); } finally { copy.close(); }
    const hash = digest(source), folder = join(root, 'backups');
    const legacy = join(folder, company + '-' + at + '-' + hash + '.sqlite');
    renameSync(source, legacy);
    const {dev, ino, mtimeMs, ctimeMs, size} = statSync(legacy);
    db.prepare('UPDATE td_maintenance_backup SET digest=?, stamp=? WHERE at=?')
      .run(hash, [dev, ino, mtimeMs, ctimeMs, size].join('/'), at);
    const {createBackups} = await load(company, 'maintenance-backup');
    const current = at + 1000;
    for (const time of [current, current + 1000]) {
      const manager = createBackups({...options, now: () => time});
      await manager.run(time);
      const expected = formal ? at : current;
      assert.deepEqual(manager.status(), {at: expected, verifiedAt: expected, count: 1, error: null});
    }
    assert.equal(digest(legacy), hash);
    assert.equal(readdirSync(folder).length, formal ? 1 : 2);
    const valid = db.prepare('SELECT at,digest FROM td_maintenance_backup WHERE verifiedAt IS NOT NULL').get();
    assert.equal(restore(company, join(folder, company + '-' + valid.at + '-' + valid.digest + '.sqlite'),
      join(root, 'upgrade')), 0);
  });

  test(company + ' 未启用订阅的独立快照也能校验企业，拒绝错误企业接管原备份登记', async t => {
    const {root, db, options, snapshot} = await fixture(t, company);
    const source = await snapshot();
    const {checkDatabase, createBackups} = await load(other, 'maintenance-backup');
    assert.equal(db.prepare('PRAGMA application_id').get().application_id, 0);
    assert.throws(() => checkDatabase(source), /企业归属/u);
    const target = join(root, 'restore');
    assert.equal(restore(company, source, target), 0);
    createSpiStore(db);
    const ledger = db.prepare('SELECT * FROM td_maintenance_backup');
    const before = ledger.all();
    assert.throws(() => createBackups(options), /企业归属/u);
    assert.deepEqual(ledger.all(), before);
  });
}
