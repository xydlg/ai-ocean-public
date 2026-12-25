import {randomUUID} from 'node:crypto';
import {closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, rmdirSync, unlinkSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {transaction} from '../src/runtime/transaction.mjs';
import {retireUnusedSteps} from '../src/orgbravo/receipt-state.mjs';
import {flags} from '../src/orgbravo/center-store.mjs';
import {checkDatabase, checksum, privateFile, privateFolder, publish} from '../src/orgbravo/maintenance-backup.mjs';
import {suspendSelection} from '../src/orgbravo/selection.mjs';
import {isPrivatePath} from '../src/orgbravo/server-config.mjs';

function suspendTeam(db, at) {
  const version = db.prepare('SELECT COALESCE(max(version),0)+1 AS n FROM td_team_audit').get().n;
  const update = db.prepare('UPDATE td_team_operator SET policy=?,version=? WHERE deviceId=?');
  const changes = [];
  for (const {deviceId, policy} of db.prepare('SELECT deviceId,policy FROM td_team_operator').all()) {
    const before = JSON.parse(policy);
    if (before.deviceId !== deviceId) throw new Error('投手策略无效。');
    const after = {...before, suspended: true, viewIds: [], controlIds: [], managedIds: [], bindings: []};
    update.run(JSON.stringify(after), version, deviceId);
    changes.push({before, after});
  }
  db.prepare(`INSERT INTO td_team_audit(version,at,actorId,action,deviceId,toDeviceId,changes)
    VALUES(?,?,'orgbravo-restore','restore','*',NULL,?)`).run(version, at, JSON.stringify(changes));
  return changes.length;
}

function deactivate(db, backupAt, digest, at) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  if (!tables.has('td_center_account') || db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger'").get()) {
    throw new Error('中心库结构无效。');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS td_maintenance_restore (
    at INTEGER PRIMARY KEY, backupAt INTEGER NOT NULL, digest TEXT NOT NULL,
    leases INTEGER NOT NULL, pending INTEGER NOT NULL, suspended INTEGER NOT NULL
  ) STRICT;
  DELETE FROM td_maintenance_backup;
  DELETE FROM td_center_directory;
  DELETE FROM td_center_watch;
  UPDATE td_center_account SET pending=pending & ~${flags.watch} WHERE pending & ${flags.watch}`);
  let leases = 0, pending = 0;
  if (tables.has('td_managed_lease')) {
    leases = db.prepare('UPDATE td_managed_lease SET leaseUntil=NULL WHERE leaseUntil IS NOT NULL').run().changes;
  }
  if (tables.has('td_control_receipt')) {
    const outstanding = db.prepare("SELECT count(*) AS n FROM td_control_receipt WHERE state='pending'");
    pending = outstanding.get().n;
    db.prepare(`UPDATE td_control_receipt SET revokedAt=COALESCE(revokedAt,?),
      state=CASE WHEN state='pending' THEN state ELSE 'revoked' END
      WHERE state IN ('granted','checking','pending')`).run(at);
    if (tables.has('td_control_step')) retireUnusedSteps(db);
    if (pending !== outstanding.get().n) throw new Error('未决回执核对失败。');
  }
  if (tables.has('td_cold_trial')) {
    db.exec(`UPDATE td_cold_trial SET state='manual',reason='备份恢复已终止试投授权，请人工核实平台实际状态。'
      WHERE state IN ('opening','running','stopping','pending')`);
  }
  if (tables.has('td_safety_grant')) {
    db.exec(`UPDATE td_safety_grant SET status=CASE WHEN requestId IN
      (SELECT requestId FROM td_control_receipt WHERE state='pending') THEN 'pending' ELSE 'revoked' END
      WHERE status IN ('armed','checking')`);
  }
  if (tables.has('td_safety_policy')) db.exec('UPDATE td_safety_policy SET expiresAt=0');
  if (tables.has('td_safety_review')) db.exec('DELETE FROM td_safety_review');
  if (tables.has('td_safety_flight')) db.exec('DELETE FROM td_safety_flight');
  if (tables.has('td_safety_watch')) db.exec('DELETE FROM td_safety_watch');
  const disabled = suspendSelection(db, at);
  const suspended = tables.has('td_team_operator') ? suspendTeam(db, at) : 0;
  db.prepare('INSERT INTO td_maintenance_restore VALUES(?,?,?,?,?,?)').run(at, backupAt, digest, leases, pending, suspended);
  return {backupAt, leases, pending, suspended, disabled};
}

const info = path => lstatSync(path, {bigint: true, throwIfNoEntry: false});
const sameNode = (a, b) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;
// 建立和移除硬链接会改变 ctime，但不会改变文件内容或 mtime。
const sameFile = (a, b) => sameNode(a, b) && a.mtimeNs === b.mtimeNs && a.size === b.size &&
  a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink;

async function restore(source, directory) {
  if (!isPrivatePath(source) || !isPrivatePath(directory)) throw new Error('路径无效。');
  const match = /^orgbravo-(\d{1,16})-([a-f0-9]{64})\.sqlite$/u.exec(basename(source));
  if (!match || Number(match[1]) > 8_640_000_000_000_000) throw new Error('备份名称无效。');
  privateFolder(dirname(source));
  privateFile(source);
  const parent = privateFolder(dirname(directory));
  const target = join(parent, basename(directory));
  const path = join(target, '.restore-' + randomUUID());
  const destination = join(target, 'orgbravo-v2.sqlite');
  mkdirSync(target, {mode: 0o700});
  const created = info(target);
  let staged, verified, guard;
  function checkTarget() {
    privateFolder(target);
    if (!sameNode(created, info(target))) throw new Error('恢复目录已被替换。');
  }
  function checkStaged() {
    checkTarget();
    const current = info(path);
    if (!sameFile(staged, current) || staged.ctimeNs !== current.ctimeNs) throw new Error('恢复副本已变化。');
  }
  try {
    const fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); }
    finally { closeSync(fd); }
    checkTarget();
    copyFileSync(source, path, constants.COPYFILE_EXCL);
    checkTarget();
    staged = info(path);
    privateFile(path);
    if (await checksum(path, AbortSignal.timeout(120_000)) !== match[2]) throw new Error('备份摘要校验失败。');
    checkStaged();
    checkDatabase(path);
    checkStaged();
    const db = new DatabaseSync(path);
    let result;
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
      result = transaction(db, () => deactivate(db, Number(match[1]), match[2], Date.now()));
    } finally {
      db.close();
      const updated = info(path);
      if (sameNode(staged, updated)) staged = updated;
    }
    checkStaged();
    checkDatabase(path);
    // 从发布到目录同步或回收结束，阻止中心提前取得同一数据库的独占锁。
    guard = new DatabaseSync(path, {readOnly: true});
    guard.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN; PRAGMA schema_version');
    checkStaged();
    verified = staged;
    publish(path, destination);
    checkTarget();
    if (!sameFile(verified, info(destination))) throw new Error('恢复目标已变化。');
    return result;
  } catch (cause) {
    checkTarget();
    if (info(path)) {
      privateFile(path);
      checkStaged();
      unlinkSync(path);
    } else if (verified && info(destination)) {
      privateFile(destination);
      if (!sameFile(verified, info(destination))) throw cause;
      unlinkSync(destination);
    }
    checkTarget();
    rmdirSync(target);
    throw cause;
  } finally {
    guard?.close();
  }
}

const [input, source, output, directory] = process.argv.slice(2);
if (process.argv.length !== 6 || input !== '--backup' || output !== '--directory') {
  console.error('用法为 node scripts/orgbravo-restore.mjs --backup /绝对路径/备份.sqlite --directory /绝对路径/新目录');
  process.exitCode = 1;
} else {
  try {
    const {backupAt, pending, leases, suspended, disabled} = await restore(source, directory);
    const selection = disabled ? `已关闭 ${disabled} 个抖音号的采集，保留已选广告户。请核对采集范围后再启用。` : '';
    console.log(`中心库恢复并校验通过，备份时间 ${new Date(backupAt).toISOString()}，停用托管 ${leases} 条，暂停投手策略 ${suspended} 条，保留未决回执 ${pending} 条。` +
      selection + '请按当前授权重新核对设备和备份后的未决请求。');
  } catch {
    console.error('恢复失败，请检查私有路径、快照完整性和中心库结构。目标须为私有目录下的新目录。');
    process.exitCode = 1;
  }
}
