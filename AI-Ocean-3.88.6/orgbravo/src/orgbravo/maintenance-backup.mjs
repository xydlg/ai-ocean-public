import {createHash, randomUUID} from 'node:crypto';
import {
  closeSync, constants, createReadStream, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync,
  unlinkSync,
} from 'node:fs';
import {statfs} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {backup, DatabaseSync} from 'node:sqlite';
import {parentPort, workerData, Worker} from 'node:worker_threads';
import {isPrivateFile} from '../runtime/private-db.mjs';
import {transaction} from '../runtime/transaction.mjs';
import {isPrivatePath} from './server-config.mjs';

const interval = 6 * 3_600_000;
const retryMinutes = [5, 5, 10, 20, 40, 60];
const retention = 8;
const MiB = 1024 ** 2;
const applicationId = Buffer.from('orgbravo').readInt32BE();
const failure = '中心备份或校验失败，请检查私有目录和可用空间。';
const stages = {
  directory: '备份目录检查失败，请核对目录权限',
  inspect: '已有备份复核失败，请核对副本及其权限',
  space: '备份空间预检失败，请核对磁盘余量和预留配置',
  copy: '备份写入失败，请核对存储状态',
  verify: '备份完整性校验失败，请核对数据库状态',
  publish: '备份发布或登记失败，请核对存储状态',
  rotate: '旧备份轮转失败，请核对文件权限',
  retry: '上次备份维护失败，正在等待重试',
};
const nameOf = (at, digest) => `orgbravo-${at}-${digest}.sqlite`;
const timestamp = at => Number.isSafeInteger(at) && at > 0 && at <= 8_640_000_000_000_000;

export function privateFolder(path) {
  if (!isPrivatePath(path)) throw new Error('请使用规范的绝对路径。');
  const expected = process.platform === 'darwin' && /^\/(tmp|var)\//u.test(path) ? '/private' + path : path;
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o700 ||
      realpathSync(path) !== expected) throw new Error('目录须为当前用户独占的 0700 目录，路径不得含符号链接。');
  return expected;
}

export function privateFile(path) {
  const info = lstatSync(path);
  if (!isPrivateFile(path, info) || (info.mode & 0o7777) !== 0o600 ||
      ['-journal', '-shm', '-wal'].some(suffix => lstatSync(path + suffix, {throwIfNoEntry: false}))) {
    throw new Error('快照须为独立的 0600 普通文件。');
  }
  return info;
}

function checkCompany(db, {allowUnmarked}) {
  const {application_id: id} = db.prepare('PRAGMA application_id').get();
  // 旧版正式中心没有 application_id，两个企业专属的订阅表必须同时存在。
  const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
    AND (lower(name) GLOB '*_spi_inbox' OR lower(name) GLOB '*_spi_nonces') ORDER BY name LIMIT 3`).all();
  const ownTables = tables.length === 2 && tables[0].name === 'orgbravo_spi_inbox' &&
    tables[1].name === 'orgbravo_spi_nonces';
  if (id !== 0 && id !== applicationId || tables.length && !ownTables || !allowUnmarked && !id && !ownTables) {
    throw new Error('中心库企业归属校验失败。');
  }
  return id !== 0 || ownTables;
}

function readSnapshot(path, read) {
  privateFile(path);
  const copy = new DatabaseSync(path, {readOnly: true});
  try {
    copy.exec('PRAGMA trusted_schema=OFF');
    return read(copy);
  } finally {
    copy.close();
  }
}

export function checkDatabase(path) {
  readSnapshot(path, copy => {
    checkCompany(copy, {allowUnmarked: false});
    if (copy.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok' ||
        copy.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' ||
        copy.prepare('PRAGMA foreign_key_check').get() ||
        !copy.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='td_maintenance_backup'").get()) {
      throw new Error('中心备份完整性校验失败。');
    }
  });
}

export async function checksum(path, signal) {
  const hash = createHash('sha256');
  const stream = createReadStream(path, {signal, flags: constants.O_RDONLY | constants.O_NOFOLLOW});
  for await (const bytes of stream) hash.update(bytes);
  return hash.digest('hex');
}

if (workerData?.orgbravoVerify) {
  const path = workerData.orgbravoVerify;
  privateFolder(dirname(path));
  privateFile(path);
  const staged = new DatabaseSync(path);
  try {
    staged.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE');
    if (!staged.prepare('PRAGMA application_id').get().application_id) staged.exec(`PRAGMA application_id=${applicationId}`);
  } finally { staged.close(); }
  checkDatabase(path);
  parentPort.postMessage(await checksum(path, AbortSignal.timeout(120_000)));
}

async function verify(path, signal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL(import.meta.url), {workerData: {orgbravoVerify: path}, execArgv: []});
  const {promise, resolve, reject} = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, {once: true});
  worker.once('message', resolve);
  worker.once('error', reject);
  worker.once('exit', () => reject(new Error(failure)));
  try {
    return await promise;
  } finally {
    signal.removeEventListener('abort', abort);
    await worker.terminate();
  }
}

function discard(path) {
  for (const suffix of ['-wal', '-shm', '-journal', '']) {
    const file = path + suffix;
    const info = lstatSync(file, {throwIfNoEntry: false});
    if (info && isPrivateFile(file, info)) unlinkSync(file);
  }
}

export function publish(path, target) {
  const directory = privateFolder(dirname(path));
  if (dirname(target) !== directory) throw new Error(failure);
  privateFile(path);
  const guard = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let linked;
  try {
    const staged = fstatSync(guard, {bigint: true});
    linkSync(path, target);
    linked = staged;
    unlinkSync(path);
    const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); }
    finally { closeSync(fd); }
    if (!sameCopy(staged, target, 1n)) throw new Error(failure);
    return fingerprint(target);
  } catch (error) {
    if (linked) {
      privateFolder(directory);
      if (sameCopy(linked, target, 1n) || sameCopy(linked, path, 2n) && sameCopy(linked, target, 2n)) {
        unlinkSync(target);
      }
    }
    throw error;
  } finally { closeSync(guard); }
}

function sameCopy(staged, target, links) {
  const file = lstatSync(target, {bigint: true, throwIfNoEntry: false});
  return file && file.dev === staged.dev && file.ino === staged.ino && file.mtimeNs === staged.mtimeNs &&
    file.size === staged.size && file.uid === staged.uid && file.mode === staged.mode && file.nlink === links;
}

function fingerprint(path) {
  const {dev, ino, mtimeMs, ctimeMs, size} = privateFile(path);
  return [dev, ino, mtimeMs, ctimeMs, size].join('/');
}

function backupDirectory(db, directory) {
  const parent = privateFolder(directory);
  const source = db.location();
  if (source && (dirname(source) !== parent || !isPrivateFile(source, lstatSync(source)))) throw new Error(failure);
  const folder = join(parent, 'backups');
  if (!lstatSync(folder, {throwIfNoEntry: false})) mkdirSync(folder, {mode: 0o700});
  return privateFolder(folder);
}

function bytesSetting(value, fallback) {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d{0,15}$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(failure);
  return Number(value);
}

function snapshotBytes(row) {
  const size = Number(row?.stamp?.split('/')[4]);
  return Number.isSafeInteger(size) && size > 0 ? size : null;
}

function journalBytes(source) {
  if (!source) return 0;
  let bytes = 0;
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const info = lstatSync(source + suffix, {throwIfNoEntry: false});
    if (info?.isFile()) bytes += info.size;
  }
  return bytes;
}

function missingKnowledgeState(db, copy) {
  const tables = source => new Set(source.prepare(`SELECT name FROM sqlite_schema
    WHERE type='table' AND (name='td_learning_secret' OR name GLOB 'td_knowledge_*')`).all().map(row => row.name));
  const current = tables(db);
  if (!current.size) return false;
  if (!current.isSubsetOf(tables(copy))) return true;
  if (!current.has('td_learning_secret')) return false;
  const {secret} = db.prepare('SELECT secret FROM td_learning_secret WHERE id=1').get();
  return !copy.prepare('SELECT 1 FROM td_learning_secret WHERE id=1 AND secret=?').get(secret);
}

export function createBackups({db, directory, now, signal,
  peerBackupBytes = process.env.AI_OCEAN_ORGBRAVO_PEER_BACKUP_BYTES,
  reserveBytes = process.env.AI_OCEAN_ORGBRAVO_BACKUP_RESERVE_BYTES}) {
  checkCompany(db, {allowUnmarked: true});
  db.exec(`CREATE TABLE IF NOT EXISTS td_maintenance_backup (
    at INTEGER PRIMARY KEY, verifiedAt INTEGER, digest TEXT, stamp TEXT, failed INTEGER NOT NULL
  ) STRICT`);
  const latest = db.prepare('SELECT * FROM td_maintenance_backup ORDER BY at DESC LIMIT 1');
  const valid = db.prepare('SELECT * FROM td_maintenance_backup WHERE verifiedAt IS NOT NULL ORDER BY at DESC');
  const record = db.prepare('INSERT INTO td_maintenance_backup VALUES(?,?,?,?,?)');
  const expire = db.prepare('DELETE FROM td_maintenance_backup WHERE at=?');
  const forgetErrors = db.prepare('DELETE FROM td_maintenance_backup WHERE digest IS NULL');
  const clearRotation = db.prepare('UPDATE td_maintenance_backup SET failed=0 WHERE failed=1 AND digest IS NOT NULL');
  const attempts = db.prepare('SELECT count(*) AS n FROM td_maintenance_backup WHERE failed=1');
  const limitErrors = db.prepare(`DELETE FROM td_maintenance_backup WHERE at IN (
    SELECT at FROM td_maintenance_backup WHERE digest IS NULL ORDER BY at DESC LIMIT -1 OFFSET ?)`);
  const damaged = db.prepare('UPDATE td_maintenance_backup SET verifiedAt=NULL, stamp=? WHERE at=?');
  const refresh = db.prepare('UPDATE td_maintenance_backup SET stamp=? WHERE at=?');
  const files = db.prepare('SELECT * FROM td_maintenance_backup WHERE digest IS NOT NULL ORDER BY at DESC');

  let inspectedAt, pending, incident;

  async function space() {
    const root = privateFolder(directory);
    const folder = join(root, 'backups');
    const info = lstatSync(folder, {throwIfNoEntry: false});
    const volume = info?.isDirectory() && info.dev !== lstatSync(root).dev ? privateFolder(folder) : root;
    const {bavail, bsize} = await statfs(volume);
    const backupBytes = db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size;
    const [recent, prior] = valid.all();
    const previousBytes = snapshotBytes(recent) ?? backupBytes;
    const growthBytes = Math.max(Math.ceil(backupBytes / 10), backupBytes - previousBytes,
      previousBytes - (snapshotBytes(prior) ?? previousBytes));
    const logBytes = journalBytes(db.location());
    const reserve = Math.max(64 * MiB, logBytes, bytesSetting(reserveBytes, 0));
    const backupRequiredBytes = backupBytes + growthBytes + reserve;
    const peer = bytesSetting(peerBackupBytes, backupBytes);
    const diskWarningBytes = Math.max(512 * MiB, backupRequiredBytes + peer + Math.max(growthBytes, Math.ceil(peer / 10)) + reserve);
    if (!Number.isSafeInteger(diskWarningBytes)) throw new Error(failure);
    return {diskFreeBytes: bavail * bsize, backupBytes, peerBackupBytes: peer, growthBytes, logBytes,
      backupRequiredBytes, diskWarningBytes};
  }

  function retryAt(last) {
    const count = attempts.get().n;
    return last.at + retryMinutes[Math.min(count, retryMinutes.length) - 1] * 60_000;
  }

  function status() {
    const rows = valid.all();
    const result = {at: rows[0]?.at ?? null, verifiedAt: rows[0]?.verifiedAt ?? null, count: rows.length, error: null};
    const last = latest.get();
    if (!last?.failed) return result;
    const stage = incident?.at === last.at ? incident.stage : last.digest ? 'rotate' : 'retry';
    const next = retryAt(last);
    return {...result, stage, retryAt: next, error: stages[stage] + '，重试间隔 ' + (next - last.at) / 60_000 + ' 分钟。'};
  }

  function filePath(folder, row) {
    if (!/^[a-f0-9]{64}$/u.test(row.digest)) throw new Error(failure);
    return join(folder, nameOf(row.at, row.digest));
  }

  async function inspect(folder, verifyLatest, deadline) {
    const rows = valid.all();
    let failed = false, replace = false;
    for (const row of rows) {
      const path = filePath(folder, row);
      if (!lstatSync(path, {throwIfNoEntry: false})) {
        expire.run(row.at);
        failed = true;
        continue;
      }
      const stamp = fingerprint(path);
      if (stamp !== row.stamp || verifyLatest && row === rows[0]) {
        const digest = await checksum(path, deadline);
        privateFolder(folder);
        if (stamp !== fingerprint(path)) throw new Error(failure);
        if (digest !== row.digest) {
          damaged.run(stamp, row.at);
          failed = true;
          continue;
        }
        if (stamp !== row.stamp) refresh.run(stamp, row.at);
      }
      if (verifyLatest) readSnapshot(path, copy => {
        if (!checkCompany(copy, {allowUnmarked: true})) {
          damaged.run(stamp, row.at);
          if (row === rows[0]) replace = true;
        } else if (row === rows[0] && missingKnowledgeState(db, copy)) replace = true;
      });
    }
    if (failed) throw new Error(failure);
    return replace;
  }

  function register(previous, path, {at, digest, verifiedAt}) {
    const target = join(dirname(path), nameOf(at, digest));
    let stamp;
    try {
      return transaction(db, () => {
        const current = latest.get();
        if (current?.at !== previous?.at || current?.digest !== previous?.digest) return;
        stamp = publish(path, target);
        forgetErrors.run();
        clearRotation.run();
        record.run(at, verifiedAt, digest, stamp, 0);
        return at;
      });
    } catch (error) {
      if (stamp && fingerprint(target) === stamp) unlinkSync(target);
      throw error;
    }
  }

  function rotate(folder) {
    const keep = new Set(valid.all().slice(0, retention).map(row => row.at));
    for (const row of files.all().slice(retention)) {
      if (keep.has(row.at)) continue;
      const path = filePath(folder, row);
      if (lstatSync(path, {throwIfNoEntry: false})) {
        if (fingerprint(path) !== row.stamp) throw new Error(failure);
        unlinkSync(path);
      }
      expire.run(row.at);
    }
  }

  async function maintain(at) {
    if (db.isTransaction || signal.aborted || !timestamp(at)) return;
    const last = latest.get();
    if (last && (at <= last.at || at < last.verifiedAt)) return;
    const due = !last || (last.failed ? at >= retryAt(last) : !last.verifiedAt || at - last.at >= interval);
    if (!due && (last.failed || inspectedAt !== undefined && at >= inspectedAt && at - inspectedAt < 60_000)) return;
    const verifyLatest = inspectedAt === undefined || due;
    inspectedAt = at;
    let savedAt, stage = 'directory';
    try {
      const folder = backupDirectory(db, directory);
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      stage = 'inspect';
      const replace = await inspect(folder, verifyLatest, deadline);
      if (!due && !replace) return;
      deadline.throwIfAborted();
      const newest = last?.failed && valid.get();
      if (newest?.failed && !replace && at - newest.at < interval) {
        stage = 'rotate';
        rotate(folder);
        transaction(db, () => { forgetErrors.run(); clearRotation.run(); });
        return;
      }
      stage = 'space';
      const {diskFreeBytes, backupRequiredBytes} = await space();
      if (diskFreeBytes < backupRequiredBytes || db.isTransaction) throw new Error(failure);
      deadline.throwIfAborted();
      stage = 'copy';
      privateFolder(folder);
      const path = join(folder, '.snapshot-' + randomUUID());
      closeSync(openSync(path, 'wx', 0o600));
      try {
        privateFile(path);
        await backup(db, path, {rate: 128, progress: () => deadline.throwIfAborted()});
        const copiedAt = now();
        if (!timestamp(copiedAt) || copiedAt < at) throw new Error(failure);
        stage = 'verify';
        const digest = await verify(path, deadline);
        deadline.throwIfAborted();
        stage = 'publish';
        const verifiedAt = now();
        if (!timestamp(verifiedAt) || verifiedAt < copiedAt || db.isTransaction) throw new Error(failure);
        savedAt = register(last, path, {at: copiedAt, digest, verifiedAt});
      } finally {
        privateFolder(folder);
        discard(path);
      }
      if (savedAt === undefined) return;
      stage = 'rotate';
      rotate(folder);
    } catch {
      if (signal.aborted || db.isTransaction) return;
      incident = {at: savedAt ?? at, stage};
      transaction(db, () => {
        if (savedAt !== undefined) {
          db.prepare('UPDATE td_maintenance_backup SET failed=1 WHERE at=?').run(savedAt);
          return;
        }
        if (latest.get()?.at >= at) return;
        record.run(at, null, null, null, 1);
        limitErrors.run(retryMinutes.length);
      });
    }
  }

  function run(at) {
    pending ??= maintain(at).finally(() => { pending = null; });
    return pending;
  }

  return {run, status, space};
}
