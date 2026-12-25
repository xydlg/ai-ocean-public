import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {beijingDay, beijingMidnight} from '../../../src/simple/today-live-rooms-time.mjs';
import {createAgentStore} from '../../../src/orgbravo/agent-store.mjs';
import {retainLimit, updateAccount} from '../../../src/orgbravo/center.mjs';
import {createCenterSelection} from '../../../src/orgbravo/center-selection.mjs';
import {createCenterStore, freshMs} from '../../../src/orgbravo/center-store.mjs';
import {createSelection} from '../../../src/orgbravo/selection.mjs';
import {createBackups} from '../../../src/orgbravo/maintenance-backup.mjs';
import {createOcean, createOrgbravoGet} from '../../../src/orgbravo/ocean.mjs';
import {startCenter} from '../../../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../../../src/orgbravo/spi-protocol.mjs';
import {checkEndpoint} from '../ops/health.mjs';

const verifier = fileURLToPath(new URL('../ops/verify-state.py', import.meta.url));
const restore = fileURLToPath(new URL('../../../scripts/orgbravo-restore.mjs', import.meta.url));

function saveReview(db) {
  const createdAt = Date.now() - 1;
  const payload = JSON.stringify({review: {summary: '整场「观察」📊\n第二行', lesson: '核对同期实单', nextCheck: '核对“明细”'}});
  const row = {roomId: '901', binding: 'b'.repeat(64), seal: 'c'.repeat(64), createdAt, updatedAt: createdAt + 1, payload};
  row.digest = createHash('sha256').update(JSON.stringify(Object.values(row))).digest('hex');
  db.prepare('INSERT INTO td_knowledge_reviews VALUES(?,?,?,?,?,?,?)').run(...Object.values(row));
  return row;
}

function saveKnowledge(db, table, id, updatedAt, payload) {
  const digest = createHash('sha256').update(JSON.stringify([id, updatedAt, payload])).digest('hex');
  db.prepare('INSERT INTO ' + table + ' VALUES(?,?,?,?)').run(id, updatedAt, payload, digest);
  return {id, updatedAt, payload, digest};
}

test('隔离中心备份重试及恢复保留知识库密钥、逐场复盘、归纳经验和投手操作标注，空目录不能接管业务', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'td-ops-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const directory = join(root, 'center'), runtime = join(root, 'runtime'), config = join(root, 'config.json');
  await mkdir(directory, {mode: 0o700});
  await mkdir(runtime, {mode: 0o700});
  const settings = {directory, devices: [], collectionAccountIds: ['101'], intervalMs: 1000};
  const currentConfig = join(root, 'current.json');
  await writeFile(currentConfig, JSON.stringify({...settings, port: 14338}), {mode: 0o600});
  await writeFile(config, JSON.stringify({...settings, collectionAccountIds: [], port: 14338}), {mode: 0o600});
  function inspect(kind, source, strict = false) {
    const result = spawnSync('python3', ['-IB', verifier, '--config', config, '--expect-accounts', '0',
      kind, source, ...(strict ? ['--require-idle'] : [])], {encoding: 'utf8', timeout: 10_000});
    assert.equal(result.status, strict ? 1 : 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  }

  const get = createOrgbravoGet({socketPath: join(root, 'unused.sock'), appId: orgbravoAppId});
  assert.throws(() => createOcean({get, collectionAccountIds: ['1', '1']}), TypeError);
  const ocean = createOcean({get, collectionAccountIds: settings.collectionAccountIds});
  const prior = process.env.AI_OCEAN_ORGBRAVO_HEALTH_DIRECTORY;
  process.env.AI_OCEAN_ORGBRAVO_HEALTH_DIRECTORY = runtime;
  t.after(() => {
    if (prior === undefined) delete process.env.AI_OCEAN_ORGBRAVO_HEALTH_DIRECTORY;
    else process.env.AI_OCEAN_ORGBRAVO_HEALTH_DIRECTORY = prior;
  });
  const center = await startCenter({...settings, ocean, port: 0, maintenanceEnabled: true, liveSelection: true});
  const readKey = db => db.prepare('SELECT secret FROM td_learning_secret WHERE id=1').get().secret;
  const report = join(runtime, 'health-' + process.pid + '.json');
  let initial;
  try {
    initial = readKey(center.db);
    assert.equal((await checkEndpoint(Number(new URL(center.url).port), false)).ok, true);
    for (let i = 0; i < 150 && !(await readdir(runtime)).includes('health-' + process.pid + '.json'); i++) await wait(50);
    const info = await lstat(report);
    assert.equal(info.mode & 0o7777, 0o600);
    const data = JSON.parse(await readFile(report, 'utf8'));
    assert.equal(data.configured, 0);
    assert.equal(data.scopeErrors, 0);
    assert.equal(data.devices, 0);
    assert.ok(data.backupAt > 0 && !data.backupFailed);
  } finally { await center.close(); }
  const mismatch = spawnSync('python3', ['-IB', verifier, '--config', currentConfig, '--expect-accounts', '1',
    '--directory', directory, '--require-idle'], {encoding: 'utf8', timeout: 10_000});
  assert.equal(mismatch.status, 1);
  assert.equal(JSON.parse(mismatch.stdout).error, 'account_scope_mismatch');
  const inventory = inspect('--directory', directory).tables;
  assert.equal(inventory.td_learning_secret, 1);
  assert.equal(inventory.td_settlement_overlap, 0);
  assert.equal(inventory.td_knowledge_pairs, 0);
  assert.equal(inventory.td_knowledge_transitions, 0);
  assert.equal(inventory.td_knowledge_agent_events, 0);
  assert.equal(inventory.td_knowledge_contribution_access, 0);
  assert.equal(inventory.td_knowledge_reviews, 0);
  assert.equal(inventory.td_knowledge_patterns, 0);
  assert.equal(inventory.td_knowledge_operator, 0);
  assert.equal(inventory.td_knowledge_operator_notes, 0);
  const strict = inspect('--directory', directory, true);
  assert.equal(strict.safeToSwitch, false);
  assert.ok(strict.idleBlockers.includes('unverifiedDirectory'));

  function recover(backup, dest) {
    const result = spawnSync(process.execPath, [restore, '--backup', backup, '--directory', dest],
      {encoding: 'utf8', timeout: 10_000});
    assert.equal(result.status, 0, result.stderr);
  }
  const snapshots = join(directory, 'backups');
  const [first] = await readdir(snapshots);
  const retry = join(root, 'retry');
  recover(join(snapshots, first), retry);
  const folder = join(retry, 'backups');
  await mkdir(folder, {mode: 0o700});
  const db = new DatabaseSync(join(retry, 'orgbravo-v2.sqlite'));
  const event = {id: randomUUID(), kind: 'decision', roomId: '901', accountIds: ['101'], at: Date.now(),
    model: 'test', action: 'hold', reason: '继续观察', source: 'mcp'};
  let review, pattern, operator, note;
  try {
    createAgentStore({db, now: Date.now}).put({principal: 'a'.repeat(64), deviceId: 'desk', event,
      binding: 'b'.repeat(64), baseline: null});
    review = saveReview(db);
    const id = 'd'.repeat(64);
    pattern = saveKnowledge(db, 'td_knowledge_patterns', id, Date.now(), JSON.stringify({
      id, scope: 'personal', tier: 'single', summary: '开场与中段对照📊\n同组“样本”'}));
    const operatorId = 'e'.repeat(64), episodeId = 'f'.repeat(64);
    const episodes = [{id: episodeId, changes: [{action: 'budget', previous: 80000, next: 90000}]}];
    operator = saveKnowledge(db, 'td_knowledge_operator', operatorId, Date.now(), JSON.stringify({
      id: operatorId, roomId: '901', episodes}));
    note = saveKnowledge(db, 'td_knowledge_operator_notes', episodeId, Date.now(), JSON.stringify({
      id: episodeId, roomId: '901', code: 'scale'}));
    const backups = createBackups({db, directory: retry, now: Date.now, signal: new AbortController().signal});
    await chmod(folder, 0o750);
    await backups.run(Date.now() - 300_001);
    assert.ok(backups.status().error);
    await chmod(folder, 0o700);
    await backups.run(Date.now());
    assert.equal(backups.status().error, null);
  } finally { db.close(); }
  const files = await readdir(folder);
  assert.equal(files.length, 1);
  const backup = join(folder, files[0]);
  const snapshot = inspect('--snapshot', backup);
  assert.equal(snapshot.backups.historicalErrors, 1);
  assert.equal(snapshot.tables.td_knowledge_agent_events, 1);
  assert.equal(snapshot.tables.td_knowledge_contribution_access, 0);
  assert.equal(snapshot.tables.td_knowledge_reviews, 1);
  assert.equal(snapshot.tables.td_knowledge_patterns, 1);
  assert.equal(snapshot.tables.td_knowledge_operator, 1);
  assert.equal(snapshot.tables.td_knowledge_operator_notes, 1);
  assert.doesNotMatch(JSON.stringify(snapshot), /核对同期实单|开场与中段对照|budget|scale|d{64}|e{64}|f{64}/u);
  assert.equal(inspect('--directory', retry).backups.historicalErrors, 0);
  const restored = join(root, 'restored');
  recover(backup, restored);
  const copy = new DatabaseSync(join(restored, 'orgbravo-v2.sqlite'), {readOnly: true});
  try {
    assert.ok(Buffer.from(readKey(copy)).equals(initial));
    assert.deepEqual(JSON.parse(copy.prepare('SELECT event FROM td_knowledge_agent_events').get().event), event);
    assert.deepEqual({...copy.prepare('SELECT * FROM td_knowledge_reviews').get()}, review);
    assert.deepEqual({...copy.prepare('SELECT * FROM td_knowledge_patterns').get()}, pattern);
    assert.deepEqual({...copy.prepare('SELECT * FROM td_knowledge_operator').get()}, operator);
    assert.deepEqual({...copy.prepare('SELECT * FROM td_knowledge_operator_notes').get()}, note);
  } finally { copy.close(); }
  const legacy = new DatabaseSync(join(restored, 'orgbravo-v2.sqlite'));
  try {
    legacy.exec(`
      DROP TABLE td_knowledge_operator_notes;
      DROP TABLE td_knowledge_operator;
      DROP TABLE td_knowledge_patterns;
      DROP TABLE td_knowledge_reviews;
      DROP TABLE td_settlement_overlap`);
    const backups = createBackups({db: legacy, directory: restored, now: Date.now, signal: new AbortController().signal});
    await backups.run(Date.now());
    assert.equal(backups.status().error, null);
  } finally { legacy.close(); }
  const [oldFile] = await readdir(join(restored, 'backups'));
  const oldSnapshot = join(restored, 'backups', oldFile);
  const oldTables = inspect('--snapshot', oldSnapshot).tables;
  assert.equal(oldTables.td_knowledge_reviews, undefined);
  assert.equal(oldTables.td_knowledge_patterns, undefined);
  assert.equal(oldTables.td_knowledge_operator, undefined);
  assert.equal(oldTables.td_knowledge_operator_notes, undefined);
  const recovered = join(root, 'recovery');
  recover(oldSnapshot, recovered);
  const path = join(recovered, 'orgbravo-v2.sqlite');
  function drop(table) {
    const db = new DatabaseSync(path);
    try { db.exec('DROP TABLE ' + table); }
    finally { db.close(); }
  }
  const before = inspect('--directory', recovered).tables;
  assert.equal(before.td_settlement_overlap, undefined);
  assert.equal(before.td_knowledge_reviews, undefined);
  assert.equal(before.td_knowledge_patterns, undefined);
  assert.equal(before.td_knowledge_operator, undefined);
  assert.equal(before.td_knowledge_operator_notes, undefined);
  const upgraded = await startCenter({...settings, directory: recovered, ocean, port: 0, maintenanceEnabled: true, liveSelection: true});
  try {
    assert.ok(Buffer.from(readKey(upgraded.db)).equals(initial));
    assert.equal(upgraded.db.prepare('SELECT count(*) AS n FROM td_settlement_overlap').get().n, 0);
    assert.deepEqual(JSON.parse(upgraded.db.prepare('SELECT event FROM td_knowledge_agent_events').get().event), event);
  } finally { await upgraded.close(); }
  const after = inspect('--directory', recovered).tables;
  assert.equal(after.td_settlement_overlap, 0);
  assert.equal(after.td_knowledge_reviews, 0);
  assert.equal(after.td_knowledge_patterns, 0);
  assert.equal(after.td_knowledge_operator, 0);
  assert.equal(after.td_knowledge_operator_notes, 0);
  drop('td_knowledge_transitions');
  const partial = spawnSync('python3', ['-IB', verifier, '--config', config, '--expect-accounts', '0',
    '--directory', recovered], {encoding: 'utf8', timeout: 10_000});
  assert.equal(partial.status, 1);
  assert.equal(JSON.parse(partial.stdout).error, 'incomplete_operator_evidence');
  drop('td_knowledge_pairs');
  assert.equal(inspect('--directory', recovered).tables.td_learning_secret, 1);
});

async function switchInspection(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'td-switch-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const directory = join(root, 'center'), config = join(root, 'config.json');
  await mkdir(directory, {mode: 0o700});
  const get = createOrgbravoGet({socketPath: join(root, 'disabled.sock'), appId: orgbravoAppId});
  const collectionAccountIds = ['101', '102'];
  const ocean = createOcean({get, collectionAccountIds});
  const center = await startCenter({directory, devices: [], port: 0, intervalMs: 1000, collectionAccountIds,
    ocean, maintenanceEnabled: true, liveSelection: true});
  try {
    const registered = center.db.prepare('SELECT 1 FROM td_maintenance_backup WHERE verifiedAt IS NOT NULL AND failed=0');
    for (let i = 0; i < 200 && !registered.get(); i++) await wait(25);
    assert.ok(registered.get());
  } finally { await center.close(); }
  const accounts = ['101', '102'].map(accountId => ({accountId, name: '测试户' + accountId,
    awemes: [{awemeId: 'first'}, {awemeId: 'second'}]}));
  const file = join(directory, 'orgbravo-v2.sqlite');
  const settings = {directory, port: 14338, devices: [], intervalMs: 1000,
    collectionAccountIds: accounts.map(item => item.accountId)};
  await writeFile(config, JSON.stringify(settings), {mode: 0o600});
  function change(operation) {
    const db = new DatabaseSync(file);
    try {
      const store = createCenterStore(db);
      const selection = createSelection({db, now: Date.now});
      operation(store, selection, db);
    } finally { db.close(); }
  }
  function choose(awemeId, accountIds, manualAccountIds) {
    change((store, selection) => {
      const at = Date.now();
      store.directory(accounts, at);
      for (const account of store.accounts()) {
        const {awemes} = accounts.find(item => item.accountId === account.accountId);
        updateAccount(store, account, 'awemes', awemes, at, beijingDay(at), false);
        store.save(account, 0);
      }
      const result = selection.dispatch({deviceId: 'inspection', request: {action: 'save', version: selection.version(),
        awemeId, accountIds, enabled: true, ...(manualAccountIds && {manualAccountIds})},
        summary: {accounts, rooms: []}, authorize: () => accountIds.every(id => store.exists(id))});
      assert.equal(result.pending, undefined);
    });
  }
  const session = randomUUID();
  function capture(id, {run = session, date, age = 0, preparing = false, awemes, awemeState, failedManualAwemeIds} = {}) {
    change((store, selection) => {
      const account = store.accounts().find(row => row.accountId === id);
      const at = Date.now() - age;
      const day = date ?? beijingDay(at);
      const selectionStamp = run + '/' + selection.since(id);
      const rows = preparing ? [{awemeId: 'first', roomId: '901', observedAt: at, status: 'PREPARING', endedAt: null}] : [];
      account.data.awemes = {at, checkedAt: at, day, rows: awemes ?? accounts.find(row => row.accountId === id).awemes,
        ...awemeState};
      account.data.rooms = {at, checkedAt: at, day, rows, selection: selectionStamp, failedManualAwemeIds};
      store.save(account, 0);
    });
  }
  function inspect(safe) {
    const result = spawnSync('python3', ['-IB', verifier, '--config', config,
      '--directory', directory, '--expect-accounts', '2', '--require-idle'], {encoding: 'utf8', timeout: 10_000});
    assert.equal(result.status, safe ? 0 : 1, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.safeToSwitch, safe);
    return report;
  }
  function verify(blocker) {
    const report = inspect(!blocker);
    if (blocker) assert.ok(report.idleBlockers.includes(blocker), JSON.stringify(report));
    return report;
  }
  async function reject(error) {
    assert.equal(inspect(false).error, error);
    await inspectSnapshot({root, config, file}, error);
  }
  return {root, config, file, accounts, change, choose, capture, inspect, verify, reject};
}

async function inspectSnapshot({root, config, file}, error) {
  const bytes = await readFile(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const snapshot = join(root, 'orgbravo-' + Date.now() + '-' + digest + '.sqlite');
  await writeFile(snapshot, bytes, {mode: 0o600});
  const check = spawnSync('python3', ['-IB', verifier, '--config', config, '--snapshot', snapshot,
    '--expect-accounts', '2'], {encoding: 'utf8', timeout: 10_000});
  assert.equal(check.status, error ? 1 : 0, check.stdout + check.stderr);
  const report = JSON.parse(check.stdout);
  assert.equal(report.ok, !error);
  assert.equal(report.safeToSwitch, false);
  assert.equal(report.error, error);
  if (!error) assert.equal(report.databaseSha256, digest);
  return report;
}

test('目录和快照均拒绝逐场复盘摘要不符和字段不全，即使文件摘要已重新计算', async t => {
  const fixture = await switchInspection(t);
  const {accounts, change, inspect, verify} = fixture;
  change((store, selection, db) => {
    store.directory(accounts, Date.now());
    saveReview(db);
  });
  assert.equal(verify().tables.td_knowledge_reviews, 1);
  assert.equal((await inspectSnapshot(fixture)).tables.td_knowledge_reviews, 1);
  change((store, selection, db) => db.exec("UPDATE td_knowledge_reviews SET payload='{}'"));
  assert.equal(inspect(false).error, 'invalid_review_digest');
  await inspectSnapshot(fixture, 'invalid_review_digest');
  change((store, selection, db) => db.exec(`
    DELETE FROM td_knowledge_reviews;
    ALTER TABLE td_knowledge_reviews DROP COLUMN digest`));
  assert.equal(inspect(false).error, 'invalid_review_schema');
  await inspectSnapshot(fixture, 'invalid_review_schema');
});

async function rejectDamagedKnowledge({change, reject}, table, kind, at, valid, invalid) {
  const {id} = valid;
  const prefix = 'invalid_' + kind + '_';
  const duplicate = valid.roomId ? '{"roomId":"902",' : '{"scope":"team",';
  change((store, selection, db) => db.exec(
    'UPDATE ' + table + ' SET updatedAt=updatedAt+1 WHERE id=(SELECT max(id) FROM ' + table + ')'));
  await reject(prefix + 'digest');
  for (const [key, updatedAt, payload, error] of [
    [id.toUpperCase(), at, JSON.stringify({...valid, id: id.toUpperCase()}), prefix + 'id'],
    [id.slice(1), at, JSON.stringify({...valid, id: id.slice(1)}), prefix + 'id'],
    [id, 0, JSON.stringify(valid), prefix + 'time'],
    [id, 8_640_000_000_000_001, JSON.stringify(valid), prefix + 'time'],
    [id, at, '{"id":', prefix + 'payload'],
    [id, at, '[]', prefix + 'payload'],
    [id, at, JSON.stringify({...valid, id: 'b'.repeat(64)}), prefix + 'payload'],
    [id, at, JSON.stringify(valid).replace('{', duplicate), 'duplicate_json_field'],
    ...invalid.map(fields => [id, at, JSON.stringify({...valid, ...fields}), prefix + 'payload']),
  ]) {
    change((store, selection, db) => {
      db.exec('DELETE FROM ' + table);
      saveKnowledge(db, table, key, updatedAt, payload);
    });
    await reject(error);
  }
  change((store, selection, db) => db.exec('DELETE FROM ' + table + '; ALTER TABLE ' + table + ' DROP COLUMN digest'));
  await reject(prefix + 'schema');
}

test('目录和快照逐条核对归纳经验的摘要、标识、时间、范围和等级，重算文件摘要仍无法掩盖损坏', async t => {
  const fixture = await switchInspection(t);
  const {accounts, change, verify} = fixture;
  const at = Date.now(), id = 'f'.repeat(64);
  const valid = {id, scope: 'personal', tier: 'single'};
  change((store, selection, db) => {
    store.directory(accounts, at);
    for (const [index, tier] of ['single', 'emerging', 'reference', 'stable', 'disputed'].entries()) {
      const key = String(index).repeat(64);
      saveKnowledge(db, 'td_knowledge_patterns', key, at, JSON.stringify({
        id: key, scope: index % 2 ? 'team' : 'personal', tier}));
    }
  });
  assert.equal(verify().tables.td_knowledge_patterns, 5);
  assert.equal((await inspectSnapshot(fixture)).tables.td_knowledge_patterns, 5);
  await rejectDamagedKnowledge(fixture, 'td_knowledge_patterns', 'pattern', at, valid,
    [{scope: 'public'}, {tier: 'unknown'}]);
});

test('目录和快照兼容 2.4 旧库，逐场校验投手操作的标识、时间、摘要和内容', async t => {
  const fixture = await switchInspection(t);
  const {accounts, change, reject, verify} = fixture;
  const at = Date.now(), id = 'f'.repeat(64);
  const valid = {id, roomId: '901', episodes: []};
  change((store, selection, db) => {
    store.directory(accounts, at);
    saveReview(db);
    saveKnowledge(db, 'td_knowledge_patterns', id, at, JSON.stringify({id, scope: 'team', tier: 'single'}));
    saveKnowledge(db, 'td_knowledge_operator', id, at, JSON.stringify(valid));
    const key = 'a'.repeat(64);
    saveKnowledge(db, 'td_knowledge_operator', key, at, JSON.stringify({
      id: key, roomId: '902', episodes: [{changes: [{action: 'pause', previous: true, next: false}]}]}));
  });
  assert.equal(verify().tables.td_knowledge_operator, 2);
  assert.equal((await inspectSnapshot(fixture)).tables.td_knowledge_operator, 2);
  await rejectDamagedKnowledge(fixture, 'td_knowledge_operator', 'operator', at, valid, [
    {roomId: undefined}, {roomId: 901}, {roomId: '001'}, {episodes: undefined}, {episodes: {}}, {episodes: [null]},
  ]);
  change((store, selection, db) => db.exec('DROP TABLE td_knowledge_operator'));
  await reject('incomplete_operator_notes');
  change((store, selection, db) => db.exec('DROP TABLE td_knowledge_operator_notes'));
  const legacy = verify().tables;
  assert.equal(legacy.td_knowledge_operator, undefined);
  assert.equal(legacy.td_knowledge_operator_notes, undefined);
  assert.equal(legacy.td_knowledge_patterns, 1);
  assert.equal(legacy.td_knowledge_reviews, 1);
  assert.deepEqual((await inspectSnapshot(fixture)).tables, legacy);
});

test('投手原因标注允许八种代码，拒绝无效记录，保留未启用标注的投手操作库', async t => {
  const fixture = await switchInspection(t);
  const {accounts, change, verify} = fixture;
  const at = Date.now(), id = 'f'.repeat(64), roomId = '901';
  const codes = ['unknown', 'scale', 'control', 'stopLoss', 'test', 'recover', 'closing', 'other'];
  change((store, selection, db) => {
    store.directory(accounts, at);
    const episodes = codes.map((code, index) => {
      const key = String(index).repeat(64);
      saveKnowledge(db, 'td_knowledge_operator_notes', key, at, JSON.stringify({id: key, roomId, code}));
      return {id: key};
    });
    saveKnowledge(db, 'td_knowledge_operator', id, at, JSON.stringify({id, roomId, episodes}));
  });
  assert.equal(verify().tables.td_knowledge_operator_notes, codes.length);
  assert.equal((await inspectSnapshot(fixture)).tables.td_knowledge_operator_notes, codes.length);
  await rejectDamagedKnowledge(fixture, 'td_knowledge_operator_notes', 'operator_note', at, {id, roomId, code: 'scale'}, [
    {roomId: undefined}, {roomId: 901}, {roomId: '0'}, {code: undefined}, {code: 'stoploss'}, {code: null}, {text: '原文'},
  ]);
  change((store, selection, db) => db.exec('DROP TABLE td_knowledge_operator_notes'));
  const legacy = verify().tables;
  assert.equal(legacy.td_knowledge_operator_notes, undefined);
  assert.equal(legacy.td_knowledge_operator, 1);
  assert.deepEqual((await inspectSnapshot(fixture)).tables, legacy);
});

test('兼容保留逐场复盘的 2.3 旧库，拒绝主键、列或存储方式异常的归纳经验表', async t => {
  const fixture = await switchInspection(t);
  const {accounts, change, inspect, verify} = fixture;
  change((store, selection, db) => {
    store.directory(accounts, Date.now());
    saveReview(db);
    db.exec('DROP TABLE td_knowledge_operator_notes; DROP TABLE td_knowledge_operator; DROP TABLE td_knowledge_patterns');
  });
  const legacy = verify().tables;
  assert.equal(legacy.td_knowledge_patterns, undefined);
  assert.equal(legacy.td_knowledge_reviews, 1);
  assert.deepEqual((await inspectSnapshot(fixture)).tables, legacy);
  const columns = 'id TEXT NOT NULL,updatedAt INTEGER NOT NULL,payload TEXT NOT NULL,digest TEXT NOT NULL';
  for (const definition of [
    '(' + columns + ',PRIMARY KEY(updatedAt)) STRICT, WITHOUT ROWID',
    '(' + columns + ',PRIMARY KEY(id,updatedAt)) STRICT, WITHOUT ROWID',
    '(' + columns.replace(',digest TEXT NOT NULL', '') + ',PRIMARY KEY(id)) STRICT, WITHOUT ROWID',
    '(' + columns.replace('payload TEXT NOT NULL', 'payload TEXT') + ',PRIMARY KEY(id)) STRICT, WITHOUT ROWID',
    '(' + columns + ',PRIMARY KEY(id)) STRICT',
    '(' + columns + ',PRIMARY KEY(id)) WITHOUT ROWID',
  ]) {
    change((store, selection, db) => db.exec('DROP TABLE IF EXISTS td_knowledge_patterns; ' +
      'CREATE TABLE td_knowledge_patterns ' + definition));
    assert.equal(inspect(false).error, 'invalid_pattern_schema');
    await inspectSnapshot(fixture, 'invalid_pattern_schema');
  }
});

test('目录和快照核验兼容旧库，拒绝缺少一张智能体表或多出未知表的库', async t => {
  const fixture = await switchInspection(t);
  const {accounts, change, reject, verify} = fixture;
  change(store => store.directory(accounts, Date.now()));
  const execute = sql => change((store, selection, db) => db.exec(sql));
  execute('CREATE TABLE td_knowledge_unknown (id INTEGER PRIMARY KEY)');
  await reject('unknown_or_incomplete_schema');
  execute('DROP TABLE td_knowledge_unknown; DROP TABLE td_knowledge_agent_events');
  await reject('incomplete_agent_tables');
  execute('DROP TABLE td_knowledge_contribution_access');
  const legacy = verify().tables;
  assert.equal(legacy.td_knowledge_agent_events, undefined);
  assert.equal(legacy.td_knowledge_contribution_access, undefined);
  assert.deepEqual((await inspectSnapshot(fixture)).tables, legacy);
  change((store, selection, db) => createAgentStore({db, now: Date.now}));
  await reject('incomplete_agent_tables');
});

test('停采检查逐户逐号核对北京当日同进程探测，证据不全的旧快照仍可校验', async t => {
  const fixture = await switchInspection(t);
  const {accounts, change, choose, capture, verify} = fixture;
  choose('first', ['101', '102']);
  capture('101');
  assert.equal(verify('missingSelectionEvidence').rooms.missingSelectionEvidence, 1);
  const legacy = await inspectSnapshot(fixture);
  assert.equal(legacy.risks.missingSelectionEvidence, 1);
  capture('102');
  verify();
  choose('second', ['101']);
  assert.equal(verify('missingSelectionEvidence').rooms.missingSelectionEvidence, 2);
  capture('101', {awemes: [{awemeId: 'first'}]});
  assert.equal(verify('missingSelectionEvidence').rooms.missingSelectionEvidence, 1);
  capture('101', {date: beijingDay(Date.now() - 86_400_000)});
  verify('missingSelectionEvidence');
  capture('101', {age: 300_001});
  verify('missingSelectionEvidence');
  capture('101', {preparing: true});
  verify('preparing');
  capture('101');
  verify();
  choose('first', ['102']);
  capture('101');
  capture('102', {run: randomUUID()});
  verify('missingSelectionEvidence');
  capture('102');
  verify();
  change((store, selection, db) => {
    const earlier = Date.now() - 600_000;
    db.prepare('UPDATE td_selection_account SET changedAt=?').run(earlier);
    store.directory(accounts, Date.now() - 220_000);
    assert.equal(selection.since('101'), earlier);
  });
  capture('101', {age: 460_000});
  capture('102', {age: 460_000});
  verify('missingSelectionEvidence');
  capture('101');
  capture('102');
  verify();
});

for (const missing of [true, false]) {
  test(`停采检查在${missing ? '缺报' : '下播时间缺失'}时等待复核，按最后在播时间过期`, async t => {
    const {accounts, change, choose, verify} = await switchInspection(t);
    choose('first', ['101', '102']);
    const at = Date.now(), expiredAt = at - freshMs, liveAt = Math.max(at - 20_000, beijingMidnight(beijingDay(at)));
    change((store, selection, db) => db.prepare('UPDATE td_selection_account SET changedAt=?').run(expiredAt - 1));
    const live = {awemeId: 'first', roomId: '901', anchorId: '902', startedAt: liveAt, endedAt: null, status: 'LIVING'};
    const old = {...live, roomId: '903', startedAt: expiredAt};
    const pending = room => missing ? [] : [{...room, status: 'END'}];
    function probe(stamp, rows, rechecking) {
      change((store, selection) => {
        const scope = createCenterSelection(selection, retainLimit);
        const day = beijingDay(stamp);
        for (const account of store.accounts()) {
          const {awemes} = accounts.find(item => item.accountId === account.accountId);
          updateAccount(store, account, 'awemes', awemes, stamp, day, false);
          const row = scope.project(account, stamp, day);
          const previous = row.data.rooms;
          updateAccount(store, row, 'rooms', rows, stamp, day, true);
          scope.updated(row, previous, stamp, day);
          assert.equal(!!row.rechecking?.has('first'), rechecking);
          store.save(row, 0);
        }
      });
    }
    probe(expiredAt, [old], false);
    probe(liveAt, [...pending(old), live], false);
    probe(at, [...pending(old), ...pending(live)], true);
    const result = verify('selectedUnconfirmed');
    assert.equal(result.rooms.selectedUnconfirmed, 1);
    assert.equal(result.rooms.missingSelectionEvidence, 0);
    const endedAt = Date.now();
    probe(endedAt, [...pending(old), {...live, status: 'END', endedAt}], false);
    verify();
  });
}

test('手选未关联户仍需本户有效目录和同进程探测，手选标记只覆盖本次指定的户和号', async t => {
  const {accounts, change, choose, capture, inspect, verify} = await switchInspection(t);
  accounts[0].awemes = [];
  choose('first', ['101', '102'], ['101']);
  capture('102');
  const missing = () => verify('missingSelectionEvidence').rooms.missingSelectionEvidence;
  assert.equal(missing(), 1);
  change((store, selection) => {
    const scope = createCenterSelection(selection, retainLimit);
    const at = Date.now(), day = beijingDay(at);
    for (const account of store.accounts()) {
      const {awemes} = accounts.find(row => row.accountId === account.accountId);
      updateAccount(store, account, 'awemes', awemes, at, day, false);
      const row = scope.project(account, at, day);
      assert.deepEqual([...row.selectedAwemes], ['first']);
      const previous = row.data.rooms;
      updateAccount(store, row, 'rooms', [], at, day, true);
      scope.updated(row, previous, at, day);
      store.save(row, 0);
    }
  });
  assert.equal(verify().rooms.missingSelectionEvidence, 0);
  capture('102');
  capture('101', {preparing: true});
  verify('preparing');
  capture('101', {run: randomUUID()});
  assert.equal(missing(), 1);
  for (const awemeState of [{limited: true}, {failures: 1}, {at: Date.now() - 1_800_001}, {rows: {}}]) {
    capture('101', {awemeState});
    assert.equal(missing(), 1);
  }
  capture('101', {awemes: [{awemeId: 'first'}]});
  verify();
  capture('102', {awemes: []});
  assert.equal(missing(), 1);
  capture('102');
  accounts[0].awemes = [{awemeId: 'second'}];
  choose('second', ['101']);
  capture('101', {awemes: []});
  assert.equal(missing(), 1);
  capture('101', {failedManualAwemeIds: ['first']});
  assert.equal(missing(), 1);
  capture('101', {failedManualAwemeIds: ['second']});
  assert.equal(inspect(false).error, 'invalid_manual_probe');
  capture('101');
  verify();
  accounts[0].awemes.push({awemeId: 'first'});
  capture('101', {failedManualAwemeIds: ['first']});
  assert.equal(missing(), 1);
  choose('first', ['101', '102'], []);
  capture('101', {awemes: [{awemeId: 'second'}]});
  capture('102');
  assert.equal(missing(), 1);
  change((store, selection, db) => {
    db.prepare("UPDATE td_selection_audit SET current=json_set(current,'$.manualAccountIds',json(?)) WHERE version=?")
      .run('["103"]', selection.version());
  });
  assert.equal(inspect(false).error, 'invalid_manual_selection');
});
