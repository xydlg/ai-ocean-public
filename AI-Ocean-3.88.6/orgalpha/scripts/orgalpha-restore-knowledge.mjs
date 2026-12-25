import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdtempSync,
  openSync, realpathSync, rmdirSync, unlinkSync,
} from 'node:fs';
import {isAbsolute, join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isPrivateFile, privateDirectory} from '../src/runtime/private-db.mjs';
import {centerConnection, deviceScope, readClientConfig} from '../src/orgalpha/client-config.mjs';
import {callCenter, centerState} from '../src/orgalpha/client-center.mjs';
import {createCenterClock} from '../src/orgalpha/center-time.mjs';
import {restoreKnowledge} from '../src/orgalpha/knowledge-backup.mjs';
import {knowledgeRole} from '../src/orgalpha/knowledge-sync.mjs';

const invalid = () => new Error('知识库恢复检查未通过。');
const info = path => lstatSync(path, {throwIfNoEntry: false, bigint: true});
const same = (a, b) => a && b && a.ino === b.ino && a.dev === b.dev;

function flush(directory) {
  const fd = openSync(directory, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

export async function restoreCopy({parent, scope, send, signal, lastComplete = false, legacyDirectory = false}) {
  signal.throwIfAborted();
  if (typeof lastComplete !== 'boolean' || typeof legacyDirectory !== 'boolean') throw invalid();
  lastComplete ||= legacyDirectory;
  if (process.platform === 'win32' || !isAbsolute(parent) || resolve(parent) !== parent || !privateDirectory(parent)) {
    throw invalid();
  }
  const root = realpathSync(parent);
  if (!privateDirectory(root)) throw invalid();
  const directory = mkdtempSync(join(root, 'orgalpha-recovery-'));
  const created = info(directory);
  const staging = join(directory, '.pending');
  const target = join(directory, lastComplete ? 'learning-archive.sqlite' : 'learning.sqlite');
  const guarded = () => same(created, info(directory)) && privateDirectory(directory) && realpathSync(directory) === directory;
  let fd, file, db;
  try {
    if (!guarded()) throw invalid();
    fd = openSync(staging, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    file = fstatSync(fd, {bigint: true});
    db = new DatabaseSync(staging);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
    const result = await restoreKnowledge({db, scope, send, signal, lastComplete, legacyDirectory});
    signal.throwIfAborted();
    if (lastComplete !== (result.readOnly === true) || !result.rows || result.pending ||
        db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get() ||
        db.prepare('SELECT count(*) AS n FROM learning_log').get().n !== result.rows) throw invalid();
    db.close();
    db = null;
    if (lastComplete) fchmodSync(fd, 0o400);
    fsyncSync(fd);
    if (!guarded() || !same(file, info(staging)) || !isPrivateFile(staging, lstatSync(staging))) throw invalid();
    linkSync(staging, target);
    unlinkSync(staging);
    flush(directory);
    flush(root);
    if (!guarded() || !same(file, info(target)) || !isPrivateFile(target, lstatSync(target))) throw invalid();
    return {...result, ...(legacyDirectory && {legacyDirectory}), path: target};
  } catch (error) {
    db?.close();
    if (guarded()) {
      for (const path of [staging, target]) if (same(file, info(path))) unlinkSync(path);
      rmdirSync(directory);
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function recover(args, signal) {
  const legacyDirectory = args.length === 5 && args[4] === '--legacy-directory';
  const lastComplete = legacyDirectory || args.length === 5 && args[4] === '--last-complete';
  if ((!lastComplete && args.length !== 4) || args[0] !== '--config' || args[2] !== '--directory' || !isAbsolute(args[1])) {
    throw invalid();
  }
  const config = readClientConfig(args[1]);
  const connection = centerConnection(config.centerUrl, config.token, config.storageBinding);
  if (!connection) throw invalid();
  connection.clock = createCenterClock({localNow: Date.now, monotonicNow: () => performance.now()});
  const check = async () => {
    const current = readClientConfig(args[1]);
    if (current.centerUrl !== config.centerUrl || current.token !== config.token || current.storageBinding !== config.storageBinding) throw invalid();
    const role = knowledgeRole(await centerState(connection, signal, 'summary', undefined, 'query'));
    if (!role?.admin) throw invalid();
    return role.revision;
  };
  const revision = await check();
  const send = async request => {
    if (!['mirrorStatus', 'mirrorRead'].includes(request.action)) throw invalid();
    const response = await callCenter(connection, '/api/control', {action: 'workspace', domain: 'knowledge', request}, signal);
    if (request.action === 'mirrorStatus' && await check() !== revision) throw invalid();
    return response.data;
  };
  return restoreCopy({parent: args[3], scope: deviceScope(connection, 'learning'), send, signal, lastComplete, legacyDirectory});
}

if (import.meta.main) {
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(900_000)]);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const copy = await recover(process.argv.slice(2), signal);
    if (copy.legacyDirectory) console.error('仅供查阅。副本只含旧版目录，不含当前学习记录。');
    else if (copy.readOnly) console.error('仅供查阅。副本截至最近已确认完整的版本，不可接管备份。');
    console.log(JSON.stringify(copy));
  } catch (error) {
    if (signal.aborted) console.error('恢复已取消或超时。');
    else if (error.code === 'MIRROR_INCOMPLETE') console.error('未找到符合要求的完整备份，请先在原设备完成备份。');
    else if (error.status === 409) console.error('中心备份版本变化，请等待备份结束后重试。');
    else console.error('请核对原管理员配置、中心备份和私有输出目录。用法为 node scripts/orgalpha-restore-knowledge.mjs --config /绝对路径/client.json --directory /绝对路径/私有目录 [--last-complete | --legacy-directory]');
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
