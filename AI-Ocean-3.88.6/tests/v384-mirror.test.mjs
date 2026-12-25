import {oldDirectory} from './v384-mirror-fixture.mjs';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {lstat, mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {restoreCopy} from '../orgalpha/scripts/orgalpha-restore-knowledge.mjs';
import {backupKnowledge, restoreKnowledge} from '../orgalpha/src/orgalpha/knowledge-backup.mjs';
import {createKnowledgeMirror} from '../orgalpha/src/orgalpha/knowledge-mirror.mjs';
import {createLearningStore} from '../orgalpha/src/orgalpha/learning-store.mjs';
import {createKnowledgeMirror as createOrgbravoMirror} from '../orgbravo/src/orgbravo/knowledge-mirror.mjs';

const key = () => randomBytes(32).toString('hex');
const primary = {action: 'mirrorStatus'};
const current = {...primary, branch: 'ad-room'};
const incomplete = {status: 409, code: 'MIRROR_INCOMPLETE'};

async function setup(t, {versions = 33, complete = true, kind = 'directory'} = {}) {
  const parent = await mkdtemp(join(tmpdir(), 'v384-mirror-'));
  const open = name => {
    const db = new DatabaseSync(join(parent, name + '.sqlite'));
    t.after(() => { if (db.isOpen) db.close(); });
    return db;
  };
  t.after(() => rm(parent, {recursive: true, force: true, maxRetries: 4}));
  const db = open('source'), center = open('center');
  const grant = {administrator: true, principal: key()};
  const mirror = createKnowledgeMirror({db: center, now: Date.now});
  const send = mirror.bind(null, grant);
  const options = {db, send, signal: AbortSignal.timeout(60_000), scope: key()};
  const {owner, packet} = await oldDirectory(options, versions, complete, kind);
  const store = createLearningStore(options);
  const archived = () => center.prepare('SELECT * FROM td_knowledge_mirror WHERE principal=? ORDER BY version').all(grant.principal);
  return {options, send, db, center, grant, mirror, owner, packet, store, open, parent, archived};
}

function compare(db, copy, owner) {
  for (const table of ['learning_log', 'learning_latest']) {
    assert.deepEqual(copy.prepare('SELECT * FROM ' + table + ' ORDER BY seq').all(),
      db.prepare('SELECT * FROM ' + table + ' WHERE owner=? ORDER BY seq').all(owner));
  }
  assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(copy.prepare('PRAGMA foreign_key_check').get(), undefined);
}

test('企业甲旧目录原样保留，新链恢复最高序号与索引，旧链只能只读导出，异主体及企业乙均不能选择该链', async t => {
  const {options, send, db, center, grant, mirror, owner, packet, store, parent, archived} = await setup(t);
  const old = send(primary), before = archived();
  const oldCursor = db.prepare('SELECT * FROM learning_backup WHERE owner=?').get(owner);
  const foreign = createLearningStore({db, scope: key()});
  store.transaction(() => {
    store.checkpoint('directory', 'current', {asOf: 103}, 103);
    for (let i = 1; i < 30; i++) store.append('sample', String(i), {text: '一条样本', i}, 200 + i);
    foreign.append('sample', 'foreign', {text: '另一身份'}, 500);
  });
  const result = await backupKnowledge(options);
  assert.equal(result.rows, 30);
  const selected = send(current);
  assert.deepEqual({...selected.legacy, upload: null}, old);
  assert.deepEqual(send(primary), old);
  assert.deepEqual(await backupKnowledge(options), result);
  assert.equal(center.prepare('SELECT count(DISTINCT principal) AS n FROM td_knowledge_mirror').get().n, 2);
  assert.throws(() => send(packet), {status: 409});
  assert.throws(() => send({...current, principal: grant.principal}), {status: 400});
  assert.throws(() => send({...current, branch: key()}), {status: 400});
  const read = {action: 'mirrorRead', version: 1, offset: 0, branch: 'ad-room', legacy: selected.legacy};
  const different = {...grant, principal: key()};
  assert.equal(mirror(different, current).version, 0);
  assert.throws(() => mirror(different, read), {status: 409});
  assert.throws(() => mirror({...grant, administrator: false}, read), {status: 403});
  assert.throws(() => send({...read, principal: grant.principal}), {status: 400});
  assert.throws(() => send({...read, legacy: {...selected.legacy, hash: key()}}), {status: 409});
  assert.throws(() => createOrgbravoMirror({db: center, now: Date.now})(grant, current), {status: 400});
  const restored = await restoreCopy({...options, parent});
  using copy = new DatabaseSync(restored.path);
  compare(db, copy, store.digest('owner'));
  assert.deepEqual(await backupKnowledge({...options, db: copy}), result);
  const original = await restoreCopy({...options, parent, legacyDirectory: true});
  assert.equal(original.version, 33);
  assert.equal(original.readOnly, true);
  assert.equal((await lstat(original.path)).mode & 0o777, 0o400);
  using history = new DatabaseSync(original.path, {readOnly: true});
  compare(db, history, owner);
  await assert.rejects(backupKnowledge({...options, db: history}), {status: 409});
  store.transaction(() => store.checkpoint('directory', 'current', {asOf: 1000}, 1000));
  const next = await backupKnowledge(options);
  assert.equal(next.rows, 30);
  assert.equal(next.version, result.version + 1);
  assert.deepEqual(archived(), before);
  assert.deepEqual(db.prepare('SELECT * FROM learning_backup WHERE owner=?').get(owner), oldCursor);
});

test('企业甲首批分片中断重启，未完成时拒绝恢复，按偏移续传并补齐改写的检查点', async t => {
  const {options, send, db, center, grant, store, open, parent} = await setup(t, {versions: 2});
  store.transaction(() => store.checkpoint('input', 'one', {text: 'Z'.repeat(57_000)}, 500));
  const stop = new AbortController();
  await assert.rejects(backupKnowledge({...options, signal: stop.signal,
    onProgress: event => { if (event.advanced) stop.abort(); }}), {name: 'AbortError'});
  const partial = send(current);
  assert.equal(partial.version, 0);
  assert.equal(partial.upload.offset, 45 * 1024);
  assert.ok(db.prepare('SELECT pending FROM learning_backup WHERE owner=?').get(store.digest('owner')).pending);
  await assert.rejects(restoreCopy({...options, parent}), incomplete);
  await assert.rejects(restoreCopy({...options, parent, lastComplete: true}), incomplete);
  assert.deepEqual((await readdir(parent)).filter(name => name.includes('recovery')), []);
  center.prepare('UPDATE td_knowledge_mirror SET updatedAt=1 WHERE principal<>?').run(grant.principal);
  await assert.rejects(backupKnowledge({...options, db: open('empty')}), {status: 409});
  assert.deepEqual(send(current), partial);
  center.close();
  db.close();
  const reopened = open('source'), remote = open('center');
  const resumed = {...options, db: reopened, send: createKnowledgeMirror({db: remote, now: Date.now}).bind(null, grant)};
  const next = createLearningStore(resumed);
  next.transaction(() => next.checkpoint('input', 'one', {text: '修订'}, 501));
  let packets = 0;
  const result = await backupKnowledge({...resumed, onProgress: event => { if (event.advanced) packets++; }});
  assert.equal(packets, 2);
  assert.equal(result.version, 2);
  assert.equal(result.rows, 1);
  assert.equal(result.pending, false);
  const copy = open('copy');
  assert.deepEqual(await restoreKnowledge({...resumed, db: copy}), result);
  compare(reopened, copy, next.digest('owner'));
});

test('企业甲回补在分片间限速，丢失整批回执后只发后续记录，中间版本不可恢复', async t => {
  const {options, send, db, store, open} = await setup(t);
  store.transaction(() => {
    for (let i = 1; i <= 257; i++) store.append('sample', String(i), {i}, i);
  });
  const stop = new AbortController(), times = [];
  function tick(event) { if (event.advanced) times.push(performance.now()); }
  await assert.rejects(backupKnowledge({...options, signal: stop.signal, onProgress(event) {
    tick(event);
    if (times.length === 1) stop.abort();
  }}), {name: 'AbortError'});
  assert.equal(send(current).rows, 128);
  assert.equal(send(current).upload, null);
  const copy = open('copy');
  await assert.rejects(restoreKnowledge({...options, db: copy}), incomplete);
  await assert.rejects(restoreKnowledge({...options, db: copy, lastComplete: true}), incomplete);
  const result = await backupKnowledge({...options, onProgress: tick});
  assert.equal(result.version, 3);
  assert.equal(result.rows, 257);
  assert.equal(times.length, 3);
  assert.ok(times[1] - times[0] >= 1100 && times[2] - times[1] >= 1100);
  assert.deepEqual(await restoreKnowledge({...options, db: copy}), result);
  compare(db, copy, store.digest('owner'));
});

for (const [label, settings, mutate, expected] of [
  ['旧链末批未确认完整', {complete: false}, null, incomplete],
  ['旧域单行并非目录', {kind: 'sample'}, null, {code: 'MIRROR_INTEGRITY'}],
  ['本机旧头摘要不符', {}, ({db, owner}) => db.prepare('UPDATE learning_backup SET hash=? WHERE owner=?').run(key(), owner), {status: 409}],
  ['旧域还有待发订正', {}, ({db, owner}) => db.prepare('INSERT INTO learning_backup_changes VALUES(?,1)').run(owner), {status: 409}],
  ['本机旧密文损坏', {}, ({db}) => db.exec('UPDATE learning_log SET payload=zeroblob(32) WHERE seq=1; DELETE FROM learning_backup_changes'), {code: 'MIRROR_INTEGRITY'}],
  ['中心旧链中段损坏', {}, ({center}) => center.exec('UPDATE td_knowledge_mirror SET data=zeroblob(size) WHERE version=5'), {status: 409}],
  ['本机当前游标已指向另一个头', {}, ({db, store}) => db.prepare('UPDATE learning_backup SET version=1,hash=? WHERE owner=?').run(key(), store.digest('owner')), {status: 409}],
]) {
  test('企业甲拒绝迁移并保留原状，' + label, async t => {
    const context = await setup(t, settings);
    const {options, db, store, send, archived} = context;
    store.transaction(() => store.append('sample', 'one', {text: '待发'}, 51));
    if (mutate) mutate(context);
    const previous = archived();
    await assert.rejects(backupKnowledge(options), expected);
    assert.equal(send(current).legacy, null);
    assert.deepEqual(previous, archived());
    assert.equal(db.prepare('SELECT count(*) AS n FROM learning_log').get().n, 2);
    assert.equal(store.get('sample', 'one').text, '待发');
  });
}

test('企业甲首次写入前中断，待发密文只可续传到已校验旧头的分支', async t => {
  const {options, db, center, grant, send, store} = await setup(t);
  const owner = store.digest('owner');
  store.transaction(() => store.append('sample', 'first', {value: '新数据'}, 80));
  center.exec('PRAGMA query_only=ON');
  await assert.rejects(backupKnowledge(options), {code: 'ERR_SQLITE_ERROR'});
  center.exec('PRAGMA query_only=OFF');
  const pending = db.prepare('SELECT * FROM learning_backup WHERE owner=?').get(owner);
  assert.equal(pending.version, 0);
  assert.ok(pending.pending);
  assert.equal(send(current).legacy, null);
  using blank = new DatabaseSync(':memory:');
  const alternate = createKnowledgeMirror({db: blank, now: Date.now}).bind(null, grant);
  await assert.rejects(backupKnowledge({...options, send: alternate}), {status: 409});
  assert.equal(alternate(primary).version, 0);
  const result = await backupKnowledge(options);
  assert.equal(result.version, 1);
  assert.deepEqual(center.prepare('SELECT data FROM td_knowledge_mirror WHERE principal<>?').get(grant.principal).data, pending.pending);
  assert.equal(db.prepare('SELECT pending FROM learning_backup WHERE owner=?').get(owner).pending, null);
});

test('企业甲拒绝把普通空中心暂存的第一批改投旧目录分支', async t => {
  const {options, db, store, grant, send} = await setup(t);
  using blank = new DatabaseSync(':memory:');
  const alternate = createKnowledgeMirror({db: blank, now: Date.now}).bind(null, grant);
  blank.exec('PRAGMA query_only=ON');
  store.transaction(() => store.append('sample', 'first', {value: 1}, 50));
  await assert.rejects(backupKnowledge({...options, send: alternate}), {code: 'ERR_SQLITE_ERROR'});
  const owner = store.digest('owner');
  const read = () => db.prepare('SELECT * FROM learning_backup WHERE owner=?').get(owner);
  const pending = read();
  assert.ok(pending.pending);
  await assert.rejects(backupKnowledge(options), {status: 409});
  assert.deepEqual(read(), pending);
  assert.equal(send(current).legacy, null);
});
