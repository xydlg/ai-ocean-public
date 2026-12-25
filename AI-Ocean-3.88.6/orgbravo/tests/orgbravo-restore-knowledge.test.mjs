import assert from 'node:assert/strict';
import {createHmac, randomBytes} from 'node:crypto';
import {chmod, lstat, mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {restoreCopy} from '../scripts/orgbravo-restore-knowledge.mjs';
import {centerConnection, deviceScope} from '../src/orgbravo/client-config.mjs';
import {backupKnowledge} from '../src/orgbravo/knowledge-backup.mjs';
import {createKnowledgeMirror} from '../src/orgbravo/knowledge-mirror.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';

const key = () => randomBytes(32).toString('hex');

async function setup(t) {
  const parent = await mkdtemp(join(tmpdir(), 'td-restore-test-'));
  const src = new DatabaseSync(join(parent, 'primary.sqlite'));
  const center = new DatabaseSync(join(parent, 'center.sqlite'));
  t.after(async () => {
    src.close();
    center.close();
    await rm(parent, {recursive: true, force: true});
  });
  const token = key();
  const origin = 'https://center.example.invalid/orgbravo/v2/';
  const scope = deviceScope(centerConnection(origin, token), 'learning');
  assert.equal(scope, createHmac('sha256', token).update(JSON.stringify(['orgbravo', '2.0', 'learning', origin])).digest('hex'));
  const book = createLearningStore({db: src, scope});
  const mirror = createKnowledgeMirror({db: center, now: Date.now});
  const grant = {administrator: true, principal: key()};
  const send = mirror.bind(null, grant);
  const signal = AbortSignal.timeout(30_000);
  return {parent, src, book, center, scope, backup: () => backupKnowledge({db: src, scope, send, signal}),
    read: {parent, scope, send, signal}};
}

const persisted = db => db.prepare('SELECT * FROM learning_log ORDER BY seq').all();
const snapshots = parent => readdir(parent).then(names => names.filter(n => n.startsWith('orgbravo-recovery-')));

test('原设备镜像恢复至独立目录，前后两个版本和运行中的知识库互不覆盖', async t => {
  const {src, book, center, read, backup} = await setup(t);
  const subject = 'room1';
  book.transaction(() => {
    book.append('annotation', subject, {note: '已核对原始窗口'}, 20);
    book.checkpoint('directory', 'current', {asOf: 20}, 20);
  });
  await backup();
  const original = persisted(src);
  const first = await restoreCopy(read);
  book.transaction(() => book.checkpoint('directory', 'current', {asOf: 30}, 30));
  const head = await backup();
  const state = () => center.prepare('SELECT version, hash, rows FROM td_knowledge_mirror ORDER BY version').all();
  const mirror = state();
  const second = await restoreCopy(read);
  assert.equal(second.version, head.version);
  assert.equal(second.rows, head.rows);
  assert.deepEqual(state(), mirror);
  assert.notEqual(dirname(first.path), dirname(second.path));
  for (const [file, expected] of [[first.path, original], [second.path, persisted(src)]]) {
    assert.deepEqual(await readdir(dirname(file)), ['learning.sqlite']);
    assert.equal((await lstat(dirname(file))).mode & 0o777, 0o700);
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    const db = new DatabaseSync(file, {readOnly: true});
    try { assert.deepEqual(persisted(db), expected); }
    finally { db.close(); }
  }
});

test('空镜像、设备不一致、同步中断与输出目录过宽时，不发布恢复文件', async t => {
  const {read, parent, book, backup, src} = await setup(t);
  await assert.rejects(restoreCopy(read));
  book.transaction(() => {
    for (let i = 0; i < 2049; i++) book.append('annotation', String(i), {note: '当场记录'}, i + 1);
  });
  const original = persisted(src);
  assert.equal((await backup()).pending, true);
  await assert.rejects(restoreCopy(read), {status: 409});
  while ((await backup()).pending) read.signal.throwIfAborted();
  await assert.rejects(restoreCopy({...read, scope: key()}), {status: 503});
  await assert.rejects(restoreCopy({...read, signal: AbortSignal.abort()}), {name: 'AbortError'});
  await chmod(parent, 0o750);
  try { await assert.rejects(restoreCopy(read)); }
  finally { await chmod(parent, 0o700); }
  assert.deepEqual(await snapshots(parent), []);
  assert.deepEqual(persisted(src), original);
});

test('显式导出最近完整版本只发布独立只读文件，不把未传完的变更合入旧记录', async t => {
  const {src, book, backup, read, parent} = await setup(t);
  const archive = () => restoreCopy({...read, lastComplete: true});
  await assert.rejects(archive(), {status: 409, code: 'MIRROR_INCOMPLETE'});
  book.transaction(() => book.checkpoint('directory', 'current', {asOf: 10}, 10));
  const original = persisted(src);
  const good = await backup();
  book.transaction(() => {
    book.checkpoint('directory', 'current', {asOf: 20}, 20);
    for (let i = 0; i < 2049; i++) book.append('annotation', String(i), {note: '当场记录'}, i + 20);
  });
  const interrupted = await backup();
  assert.equal(interrupted.pending, true);
  await assert.rejects(restoreCopy(read), {status: 409, code: 'MIRROR_INCOMPLETE'});
  const copy = await archive();
  assert.equal(copy.version, good.version);
  assert.equal(copy.rows, good.rows);
  assert.equal(copy.headVersion, interrupted.version);
  assert.ok(copy.headVersion > copy.version);
  assert.equal(copy.updatedAt, null);
  assert.equal(copy.readOnly, true);
  assert.deepEqual(await readdir(dirname(copy.path)), ['learning-archive.sqlite']);
  assert.equal((await lstat(copy.path)).mode & 0o777, 0o400);
  const db = new DatabaseSync(copy.path, {readOnly: true});
  try { assert.deepEqual(persisted(db), original); }
  finally { db.close(); }
  assert.equal((await snapshots(parent)).length, 1);
  while ((await backup()).pending) read.signal.throwIfAborted();
  const latest = await restoreCopy(read);
  assert.equal(latest.rows, persisted(src).length);
  assert.equal((await lstat(latest.path)).mode & 0o777, 0o600);
});
