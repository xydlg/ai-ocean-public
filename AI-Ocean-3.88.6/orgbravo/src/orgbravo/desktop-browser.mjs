import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {isAbsolute, join, resolve} from 'node:path';
import {clearTimeout, setTimeout} from 'node:timers';
import {createBrowserQueue} from './control-queue.mjs';
import {desktopRecovery} from './desktop-recovery.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {hasFields, isAccountId} from './server-config.mjs';

const worker = new URL('./desktop-browser-worker.mjs', import.meta.url).href;
const inspectionError = (status, message) => Object.assign(new Error(message), {status});
const busy = () => inspectionError(429, '本机浏览器正忙，请稍后重新核对。');
const inspectionFields = ['accountId', 'edition', 'id', 'projectId', 'day', 'signal', 'recheck'];
const pageFields = ['enabled', 'rate', 'parentBidFen', 'taskBidFen'];
const capacity = 2;
const locked = error => [5, 6].includes(error.errcode & 0xff);
const diagnostics = new Map([
  ['登录失效', '请在指定浏览器档案中重新登录巨量引擎，人工核对原专用工作区及原请求状态。'],
  ['账号不符', '页面账号与授权广告户不符。请核对原专用工作区，并在指定档案中切换到有权访问该户的账号。'],
  ['页面结构变化', '未识别项目列表或任务控件。请检查原专用工作区的页面是否加载完整，并核对平台页面版本。'],
  ['执行器待核', '原浏览器执行器可能仍在运行，已锁定该户。请等待退出，再核对原请求。'],
  ['工作区待核', '已锁定该户。请人工核对原浏览器档案、专用工作区及原请求状态，保留其他页面。'],
]);
const workerStages = [
  ...diagnostics.keys(),
  '加载执行器', '输入参数', '统计日期', '加载读取模块', '工作区目录', '工作区重名', '创建工作区', '新建标签',
  '写入创建记录', '读取创建记录', '创建记录不符', '打开专用标签', '工作区归属', '标签归属', '初始标签',
  '页面仍为空白', '页面地址', '项目列表地址', '任务抽屉地址', '打开项目列表', '首屏校验', '项目清单', '项目表格', '项目翻页', '项目核对',
  '任务抽屉', '任务清单', '任务设置', '任务核对', '最终归属', '读取回收记录', '回收归属', '关闭工作区',
  '回收后仍存在', '保留现场', '确认回收归属', '序列化回执',
];
const inspectionStages = new Set([...workerStages, '子进程退出', '回执未从行首开始', '缺少回执', '重复回执',
  '回执格式', '命令缺失', '子进程启动', '输出超限', '子进程输入', '核对超时', '队列与户锁',
  '出列复查', '临时工作区', '回执字段', '独立回收超时', '回收复查超时', '回收回执']);

class InspectionFailure extends Error {
  constructor(stage) {
    super('本机页面核对未完成。');
    this.stage = stage;
  }
}

class BrowserFailure extends Error {
  constructor(stage) {
    super(diagnostics.get(stage));
    this.status = 503;
    this.stage = stage;
  }
}

export function desktopBrowserDiagnostic(error) {
  if (!(error instanceof BrowserFailure || error instanceof InspectionFailure)) return null;
  const {stage} = error;
  return diagnostics.has(stage) ? {stage, message: diagnostics.get(stage)} : null;
}

function logInspection(error, stage) {
  const label = error instanceof InspectionFailure || error instanceof BrowserFailure ? error.stage : stage;
  process.stderr.write('企业乙只读核对失败 · ' + (inspectionStages.has(label) ? label : '未知阶段') + '\n');
}

function workerProgram(action, request, mark, api, tracking) {
  const arg = JSON.stringify;
  return '{let phase="加载执行器";const note=s=>{if(' + arg(workerStages) + '.includes(s))phase=s;};' +
    'try{const step=await import(' + arg(worker) + ');' +
    'const value=await step[' + arg(action) + '](' + api + ',' + arg(request) + ',note,' + arg(tracking) + ');' +
    'phase="序列化回执";console.log(' + arg(mark) + '+JSON.stringify(value));}' +
    'catch{console.log(' + arg(mark) + '+JSON.stringify({failure:phase}));}}';
}

export function inspectionReply(output, mark, code) {
  if (code !== 0) throw new InspectionFailure('子进程退出');
  const rows = output.flatMap(text => text.split(/\r?\n/u)).filter(row => row.startsWith(mark));
  if (!rows.length) throw new InspectionFailure(output.some(text => text.includes(mark)) ? '回执未从行首开始' : '缺少回执');
  if (rows.length !== 1) throw new InspectionFailure('重复回执');
  let value;
  try { value = JSON.parse(rows[0].slice(mark.length)); }
  catch { throw new InspectionFailure('回执格式'); }
  if (hasFields(value, ['failure'], [])) {
    throw new InspectionFailure(workerStages.includes(value.failure) ? value.failure : '未知阶段');
  }
  return value;
}

function reserveWorkspace(directory, acquire) {
  for (let index = 0; index < capacity; index++) {
    try { return acquire(join(directory, index + '.lock'), '本机浏览器并发锁文件无效。'); }
    catch (error) {
      if (!locked(error) || index === capacity - 1) throw error;
    }
  }
}

async function openBrowser({accountId, signal}) {
  const {prepareWorkspaceDirectory} = await import('../../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs');
  const {acquireSqliteOwner} = await import('../dashboard/dashboard-owner.mjs');
  const {privateDirectory} = await import('../runtime/private-db.mjs');
  const directory = await prepareWorkspaceDirectory();
  if (!privateDirectory(directory)) throw new Error('本机智擎工作区目录无效。');
  const slots = join(directory, '..', 'orgbravo-browser');
  privateDirectory(slots, {create: true});
  const lock = join(directory, createHash('sha256').update(accountId).digest('hex') + '.lock');
  signal.throwIfAborted();
  let release, unlock, free;
  function close() {
    try { free?.(); } finally {
      try { unlock?.(); } finally { release?.(); }
    }
  }
  try {
    release = acquireSqliteOwner(lock, '本机智擎户锁文件无效。');
    unlock = acquireSqliteOwner(join(directory, 'orgbravo-inspection.lock'), '本机核对锁文件无效。');
    free = reserveWorkspace(slots, acquireSqliteOwner);
    return {close, slots};
  } catch (error) {
    close();
    if (locked(error)) throw busy();
    throw error;
  }
}

function invoke(action, request, signal, recordChild) {
  signal.throwIfAborted();
  const mark = 'TD_' + randomUUID() + ' ';
  const api = action === 'confirmRetired' ? '{listTaskSpaces}' : '{listTaskSpaces,taskSpace}';
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER', 'LOGNAME', 'CODEX_HOME']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const child = spawn('ego-browser', ['nodejs'], {detached: true, env, stdio: ['pipe', 'pipe', 'pipe']});
  return new Promise((resolve, reject) => {
    const streams = [child.stdout, child.stderr];
    const output = ['', ''];
    let failure, bytes = 0;
    const stop = error => {
      if (failure) return;
      failure = error;
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (cause) { if (cause.code !== 'ESRCH') child.kill('SIGKILL'); }
    };
    let terminate;
    const abort = () => {
      if (action !== 'inspect' || !child.pid) return stop(signal.reason);
      // 先让执行器保存归属凭据并关掉只读表单，超时再由父进程按凭据收尾。
      try { writeFileSync(request.path + '.stop', '', {flag: 'wx', mode: 0o600}); }
      catch { return stop(signal.reason); }
      terminate = setTimeout(() => stop(signal.reason), 1200);
    };
    signal.addEventListener('abort', abort, {once: true});
    child.on('error', error => {
      failure ??= new InspectionFailure(error.code === 'ENOENT' ? '命令缺失' : '子进程启动');
    });
    for (const [index, stream] of streams.entries()) {
      stream.setEncoding('utf8').on('data', chunk => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 256 * 1024) stop(new InspectionFailure('输出超限'));
        else output[index] += chunk;
      });
    }
    child.once('close', code => {
      clearTimeout(terminate);
      signal.removeEventListener('abort', abort);
      if (signal.aborted) return reject(signal.reason);
      if (failure) return reject(failure);
      try { resolve(inspectionReply(output, mark, code)); }
      catch (error) { reject(error); }
    });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') stop(new InspectionFailure('子进程输入'));
    });
    if (!child.pid) return child.stdin.end();
    try {
      const tracking = recordChild?.(child.pid) ?? null;
      child.stdin.end(workerProgram(action, request, mark, api, tracking));
    } catch {
      stop(new BrowserFailure('工作区待核'));
      child.stdin.end();
    }
    if (signal.aborted) abort();
  });
}

async function cleanupStep(action, request, timeoutMs, expected, signal, recordChild) {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    if (await invoke(action, request, AbortSignal.any([signal, timeout]), recordChild) !== expected) {
      throw new InspectionFailure('回收回执');
    }
  } catch (error) {
    if (!timeout.aborted) throw error;
    throw new InspectionFailure(action === 'retire' ? '独立回收超时' : '回收复查超时');
  }
}

function pendingWorkspace(journal) {
  let pending;
  try { pending = journal.current(); }
  catch { throw new BrowserFailure('工作区待核'); }
  if (pending?.running) throw new BrowserFailure('执行器待核');
  return pending;
}

async function closeWorkspace(journal, pending, accountId, signal, recovery) {
  const {record, proof} = pending;
  const {day, inspection, task} = record;
  const {profileId, spaceName} = proof;
  const identity = {profileId, spaceName, proof, inspection};
  let failure;
  if (!record.closing) {
    const request = {...identity, accountId, path: journal.path, day, edition: task ? 'task' : 'standard', ...task};
    const timeoutMs = inspection ? 8000 : 12_000;
    const deadline = Date.now() + timeoutMs;
    try {
      await cleanupStep('retire', request, timeoutMs, 'finished', signal,
        pid => ({record: journal.closing(pid, pending), parentPid: process.pid, deadline}));
    } catch (error) { failure = error; }
  }
  // finish 所在命令退出后目录才更新。关闭回执不明时仅复查原编号和名称。
  try {
    await cleanupStep('confirmRetired', identity, 6000, true, signal, null);
    journal.clear(pending);
  } catch {
    signal.throwIfAborted();
    throw new BrowserFailure(desktopBrowserDiagnostic(failure)?.stage ?? '工作区待核');
  }
  if (failure && !recovery) throw failure;
}

async function prepareJournal(options, signal) {
  signal.throwIfAborted();
  if (!options.profileId) throw new Error('未找到 ego-browser 的指定档案，请先配置本机浏览器档案。');
  let journal;
  try { journal = desktopRecovery({...options, create: true}); }
  catch { throw new BrowserFailure('工作区待核'); }
  const pending = pendingWorkspace(journal);
  if (!pending) return journal;
  await closeWorkspace(journal, pending, options.accountId, signal, true);
  signal.throwIfAborted();
  return journal;
}

async function withWorkspace(scope, profileId, journal, signal, cleanupSignal) {
  const workspace = {profileId, accountId: scope.accountId, path: journal.path,
    spaceName: '企业乙只读核对 · ' + randomUUID()};
  let result, failure;
  try {
    result = await invoke('inspect', {...scope, ...workspace}, signal, pid => {
      journal.start(pid, workspace, scope);
      return journal.binding;
    });
  } catch (error) { failure = error; }
  try {
    const pending = pendingWorkspace(journal);
    if (!pending && !failure || pending && pending.proof.spaceName !== workspace.spaceName) throw new BrowserFailure('工作区待核');
    if (pending) await closeWorkspace(journal, pending, scope.accountId, cleanupSignal, false);
  } catch (error) {
    if (!desktopBrowserDiagnostic(failure)) throw error;
  }
  if (failure) throw failure;
  return result;
}

async function verifyAccess(recheck, signal) {
  signal.throwIfAborted();
  const {promise, reject} = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, {once: true});
  try {
    const verified = await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return recheck(signal);
    }), promise]);
    signal.throwIfAborted();
    if (verified !== undefined) throw inspectionError(403, '核对权限未确认。');
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function pageReading(value, edition) {
  const positive = n => n === null || Number.isSafeInteger(n) && n > 0;
  if (!hasFields(value, pageFields, []) || value.enabled !== null && typeof value.enabled !== 'boolean' ||
      value.rate !== null && !(Number.isFinite(value.rate) && Math.abs(value.rate) <= Number.MAX_SAFE_INTEGER) ||
      !positive(value.parentBidFen) || !positive(value.taskBidFen) ||
      edition === 'standard' && [value.rate, value.parentBidFen, value.taskBidFen].some(n => n !== null)) {
    throw inspectionError(502, '未能核实本机页面读数。');
  }
  return value;
}

export function createDesktopBrowser({now, profileId, dataDirectory = null}) {
  if (typeof now !== 'function' || dataDirectory !== null && (typeof dataDirectory !== 'string' || !isAbsolute(dataDirectory)) ||
      profileId !== null && (typeof profileId !== 'string' ||
      profileId.length < 1 || profileId.length > 180 || profileId.trim() !== profileId || /[\p{C}\p{Zl}\p{Zp}]/u.test(profileId))) {
    throw new TypeError('本机智擎浏览器配置无效。');
  }
  const queue = createBrowserQueue({openBrowser});

  async function inspect(input) {
    if (!profileId) throw inspectionError(403, '请先指定本机浏览器配置。');
    const {accountId, edition, id, projectId, day, signal, recheck} = input ?? {};
    if (!hasFields(input, inspectionFields, []) || ![accountId, id, projectId].every(isAccountId) ||
        !['standard', 'task'].includes(edition) || (edition === 'standard') !== (id === projectId) ||
        day !== beijingDay(now()) || !(signal instanceof AbortSignal) || typeof recheck !== 'function') {
      throw inspectionError(400, '请核对当天的完整户号、智擎项目和任务。');
    }
    const timeout = AbortSignal.timeout(60_000);
    // 预留中断收尾、独立回收和目录复查时间，已结束的读取不再受读取时限影响。
    const reading = AbortSignal.timeout(44_000);
    const scope = {accountId, edition, id, projectId, day};
    const task = {accountId, kind: 'inspect', signal: AbortSignal.any([signal, timeout])};
    let stage = '队列与户锁';
    try {
      return await queue.submit(task, async ({slots}, active) => {
        const readSignal = AbortSignal.any([active, reading]);
        stage = '出列复查';
        await verifyAccess(recheck, readSignal);
        stage = '统计日期';
        if (day !== beijingDay(now())) throw inspectionError(409, '统计日已变化。');
        stage = '临时工作区';
        const journal = await prepareJournal({dataDirectory, slots, profileId, accountId}, readSignal);
        if (day !== beijingDay(now())) throw inspectionError(409, '统计日已变化。');
        const value = await withWorkspace(scope, profileId, journal, readSignal, active);
        active.throwIfAborted();
        stage = '统计日期';
        if (day !== beijingDay(now())) throw inspectionError(409, '统计日已变化。');
        stage = '回执字段';
        return pageReading(value, edition);
      });
    } catch (error) {
      if (timeout.aborted || error === reading.reason && reading.aborted ||
          signal.reason?.name === 'TimeoutError' || error?.status === 504) {
        logInspection(error, '核对超时');
        throw inspectionError(504, '本机页面核对超时。');
      }
      if (signal.aborted) throw inspectionError(409, '本机页面核对已取消。');
      if (error?.status === 429) throw busy();
      logInspection(error, stage);
      if (desktopBrowserDiagnostic(error)) throw new BrowserFailure(error.stage);
      if ([401, 403].includes(error?.status)) throw inspectionError(403, '当前广告户的核对权限已变化。');
      if (error?.status === 409) throw inspectionError(409, '场次或广告信息已变化，请刷新后重新核对。');
      if (error?.status === 502) throw inspectionError(502, '未能核实本机页面读数。');
      throw inspectionError(503, '本机页面核对未完成，请检查浏览器登录或工作区状态。');
    }
  }

  async function diagnose({accountId, signal, recheck}) {
    if (!profileId || !isAccountId(accountId) || !(signal instanceof AbortSignal) || typeof recheck !== 'function') {
      throw inspectionError(403, '请先核实本机档案和广告户权限。');
    }
    await verifyAccess(recheck, signal);
    signal.throwIfAborted();
    const slots = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'oceanengine-ad-monitor-public', 'orgbravo-browser');
    try {
      const journal = desktopRecovery({dataDirectory, slots, profileId, accountId, create: false});
      if (!journal || !pendingWorkspace(journal)) return null;
    } catch (error) {
      if (error instanceof BrowserFailure) return desktopBrowserDiagnostic(error);
    }
    return {stage: '工作区待核', message: diagnostics.get('工作区待核')};
  }

  return {inspect, diagnose, stats: queue.stats, close: queue.close};
}
