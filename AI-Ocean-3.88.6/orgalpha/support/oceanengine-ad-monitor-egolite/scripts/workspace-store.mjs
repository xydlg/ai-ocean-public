import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishPrivateFile } from './report-file.mjs';
import { matchesAccount } from './zhiqing-controls.mjs';

const lockScript = fileURLToPath(new URL('./workspace-lock.py', import.meta.url));
const standalone = () => process.env.AI_OCEAN_STANDALONE === '1';

function problem(code, message) {
  return Object.assign(new Error(message), { code });
}

export async function writeWorkspaceRecord(path, record, check = () => {}) {
  if (standalone()) {
    const {privateDirectory, isPrivateFile} = await import('../../../src/runtime/private-db.mjs');
    if (!privateDirectory(dirname(path))) throw problem('EGO_SPACE_STATE_INVALID', '找不到已核实权限的浏览器工作区目录。');
    const existing = lstatSync(path, {throwIfNoEntry: false});
    if (existing && !isPrivateFile(path, existing)) {
      throw problem('EGO_SPACE_STATE_INVALID', '浏览器工作区记录必须是当前用户独占的普通文件。');
    }
  }
  await publishPrivateFile(path, JSON.stringify(record) + '\n', () => check());
}

function checkedRecord(value, accountId) {
  function invalid() {
    throw problem('EGO_SPACE_STATE_INVALID', '本机保存的 ego lite 工作区记录无效，请检查后再取数。');
  }
  if (!value || Array.isArray(value) || typeof value !== 'object'
      || (value.spaceId !== null && !(Number.isSafeInteger(value.spaceId) && value.spaceId > 0))
      || typeof value.spaceName !== 'string' || !value.spaceName.trim()
      || typeof value.retained !== 'boolean') invalid();
  const record = { spaceId: value.spaceId, spaceName: value.spaceName, retained: value.retained };
  if (value.preferredName != null) {
    if (typeof value.preferredName !== 'string' || !value.preferredName.trim() || /[\u0000-\u001f\u007f]/u.test(value.preferredName)) invalid();
    record.preferredName = value.preferredName;
  }
  if (value.creating === true) {
    if (record.spaceId !== null || !record.preferredName) invalid();
    record.creating = true;
  }
  if (value.previousUrl != null) {
    if (!matchesAccount(value.previousUrl, accountId)) invalid();
    const url = new URL(value.previousUrl);
    if (!/^\/ad\/web\/std\/manage\/?$/u.test(url.pathname) || url.hash
        || [...url.searchParams.keys()].some(key => key !== 'aadvid' && key !== 'filter')
        || url.searchParams.getAll('filter').length > 1) invalid();
    record.previousUrl = url.href;
  }
  return Object.freeze(record);
}

async function lockLegacyAccount(path) {
  // SQLite holds the lock in the helper. If this Node process exits, stdin
  // immediately reaches EOF and the operating system releases the file lock.
  const child = spawn('python3', [lockScript, path], { stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostic = '', acknowledgement = '', notifyReady, rejectReady;
  const ready = new Promise((res, rej) => { notifyReady = res; rejectReady = rej; });
  const closed = new Promise(resolveClose => child.once('close', resolveClose));
  child.stderr.setEncoding('utf8').on('data', part => { diagnostic = (diagnostic + part).slice(-1500); });
  child.stdout.setEncoding('utf8').on('data', part => {
    acknowledgement += part;
    if (acknowledgement.startsWith('locked\n') || acknowledgement.startsWith('locked\r\n')) notifyReady();
  });
  child.once('error', rejectReady);
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') rejectReady(error); });
  closed.then(code => {
    if (code === 75) rejectReady(problem('EGO_ACCOUNT_BUSY', '这个户号已有一轮取数正在进行。'));
    else rejectReady(problem('EGO_SPACE_LOCK_FAILED', diagnostic.trim() || '未能取得这个户号的工作区锁。'));
  });
  try {
    await ready;
  } catch (error) {
    child.stdin.end();
    throw error;
  }
  return {
    check() {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw problem('EGO_SPACE_LOCK_LOST', '工作区锁已释放，请重新开始本轮取数。');
      }
    },
    async release() {
      child.stdin.end();
      await closed;
    },
  };
}

async function lockAccount(path) {
  if (!standalone()) return lockLegacyAccount(path);
  const {acquireSqliteOwner} = await import('../../../src/dashboard/dashboard-owner.mjs');
  let release;
  try {
    release = acquireSqliteOwner(path, '浏览器工作区锁必须是当前用户独占的普通文件。');
  } catch (error) {
    if ([5, 6].includes(error.errcode & 0xff)) {
      throw problem('EGO_ACCOUNT_BUSY', '这个户号已有一轮取数正在进行。');
    }
    throw new Error('未能取得这个户号的工作区锁。', {cause: error});
  }
  return {
    check() {
      if (!release) throw problem('EGO_SPACE_LOCK_LOST', '工作区锁已释放，请重新开始本轮取数。');
    },
    async release() {
      release?.();
      release = null;
    },
  };
}

export async function prepareWorkspaceDirectory() {
  if (standalone() && !process.env.CODEX_HOME) throw new Error('缺少独立软件的工作区目录。');
  const config = process.env.CODEX_HOME || join(homedir(), '.codex');
  const directory = resolve(config, 'oceanengine-ad-monitor-public', 'ego-spaces');
  if (standalone()) {
    const {privateDirectory} = await import('../../../src/runtime/private-db.mjs');
    privateDirectory(directory, {create: true});
  } else {
    await mkdir(directory, {recursive: true, mode: 0o700});
  }
  return directory;
}

// Returns an exclusive lease for this account across separate Node processes.
export async function openAccountSpace(accountId) {
  if (typeof accountId !== 'string' || !accountId || /\D/u.test(accountId)) throw new TypeError('户号必须是数字字符串。');
  const directory = await prepareWorkspaceDirectory();
  const key = createHash('sha256').update(accountId).digest('hex');
  const lock = await lockAccount(join(directory, key + '.lock'));
  const path = join(directory, key + '.json');
  let record = null;
  try {
    if (standalone()) {
      const {isPrivateFile} = await import('../../../src/runtime/private-db.mjs');
      if (!isPrivateFile(path, lstatSync(path))) {
        throw problem('EGO_SPACE_STATE_INVALID', '浏览器工作区记录必须是当前用户独占的普通文件。');
      }
    }
    const text = await readFile(path, 'utf8');
    try { record = checkedRecord(JSON.parse(text), accountId); }
    catch (error) {
      if (error.code === 'EGO_SPACE_STATE_INVALID') throw error;
      throw problem('EGO_SPACE_STATE_INVALID', '本机的 ego lite 工作区记录无法解析，请检查后再取数。');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      await lock.release();
      throw error;
    }
  }
  let pending = Promise.resolve(), finishing = null;
  return {
    get record() { return record; },
    creationPath: join(directory, key + '.creating.json'),
    async reserveName(name) {
      // 首次创建时两个户号可能同时选择同名主播。占用同名锁的一方用主名称，另一方用带户号的名称。
      const nameKey = createHash('sha256').update(name).digest('hex');
      try { return await lockAccount(join(directory, 'name-' + nameKey + '.lock')); }
      catch (error) {
        if (error.code === 'EGO_ACCOUNT_BUSY') return null;
        throw error;
      }
    },
    async save(value) {
      if (finishing) throw problem('EGO_SPACE_LOCK_LOST', '工作区记录已结束写入。');
      const next = checkedRecord(value, accountId);
      const write = pending.then(async () => {
        lock.check();
        await writeWorkspaceRecord(path, next, lock.check);
        record = next;
      });
      pending = write.catch(() => {});
      return write;
    },
    release() {
      finishing ??= pending.then(() => lock.release());
      return finishing;
    },
  };
}
