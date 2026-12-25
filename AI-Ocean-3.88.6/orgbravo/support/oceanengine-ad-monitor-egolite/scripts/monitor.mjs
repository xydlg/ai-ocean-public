import { execFile, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { openAccountSpace, prepareWorkspaceDirectory } from './workspace-store.mjs';
import { anchorWorkspaceName } from './workspace-name.mjs';

const worker = new URL('./ego-step.mjs', import.meta.url).href;
const idleLimitMs = 120_000;
const runFile = promisify(execFile);
const profilesScript = fileURLToPath(new URL('./accounts.py', import.meta.url));
const { default_version: defaultVersion } = JSON.parse(await readFile(new URL('../defaults.json', import.meta.url), 'utf8'));

async function configuredName(accountId, versionLabel) {
  if (process.env.AI_OCEAN_STANDALONE === '1') return anchorWorkspaceName(accountId, versionLabel ?? defaultVersion);
  const { stdout } = await runFile('python3', [profilesScript, 'list', '--account-id', accountId], { timeout: 5000 });
  const profiles = JSON.parse(stdout).accounts.filter(profile => !versionLabel || profile.version === versionLabel);
  if (profiles.length === 1) return anchorWorkspaceName(profiles[0].anchor, profiles[0].version);
}

function problem(code, message) {
  return Object.assign(new Error(message), { code });
}

async function runBrowser(source, activityFile, signal) {
  const local = process.env.AI_OCEAN_STANDALONE === '1'
    ? (await import('../../../src/runtime/local-channel.mjs')).localWorker() : null;
  signal?.throwIfAborted();
  return new Promise((resolveRun, reject) => {
    const ownProcessGroup = process.platform !== 'win32';
    const child = spawn(local ? process.execPath : 'ego-browser', local?.args ?? ['nodejs'], { env:local?.env, windowsHide:true, detached: ownProcessGroup, stdio: ['pipe', 'pipe', 'pipe'] });
    const started = Date.now();
    let failure, killTimer, checking = false, closed = false, logs = '';
    function stopChild(how) {
      if (closed || !child.pid) return;
      try {
        if (ownProcessGroup) process.kill(-child.pid, how);
        else child.kill(how);
      } catch (error) { if (error.code !== 'ESRCH') child.kill(how); }
    }
    function stop(reason) {
      if (closed || failure) return;
      failure = reason;
      stopChild('SIGTERM');
      killTimer = setTimeout(() => stopChild('SIGKILL'), 1500);
      killTimer.unref();
    }
    const abort = () => stop(signal.reason instanceof Error ? signal.reason : problem('ABORT_ERR', '本轮取数已停止。'));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const watchdog = setInterval(async () => {
      if (checking || closed || failure) return;
      checking = true;
      try {
        const heartbeat = await stat(activityFile).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (Date.now() - (heartbeat?.mtimeMs ?? started) > idleLimitMs) {
          stop(problem('EGO_IDLE_TIMEOUT', 'ego lite 已连续两分钟没有返回已核对的页面，请检查当前工作区后重试。'));
        }
      } catch (error) { stop(error); }
      finally { checking = false; }
    }, 5000);
    watchdog.unref();
    const remember = part => { logs = (logs + part).slice(-4096); };
    child.stdout.setEncoding('utf8').on('data', remember);
    child.stderr.setEncoding('utf8').on('data', remember);
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(error); });
    child.once('error', error => {
      failure ??= error.code === 'ENOENT' ? problem('EGO_CLI_MISSING', '本机未找到 ego-browser 命令。') : error;
    });
    child.once('close', (code, exitSignal) => {
      closed = true;
      clearInterval(watchdog);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else resolveRun({ code, exitSignal, logs });
    });
    child.stdin.end(source);
  });
}

async function invoke(request, signal, missingSpace) {
  const root = process.env.AI_OCEAN_STANDALONE === '1' ? await prepareWorkspaceDirectory() : tmpdir();
  const directory = await mkdtemp(join(root, 'oceanengine-ego-'));
  const activity = join(directory, 'activity');
  try {
    const source = 'const { executeStep } = await import(' + JSON.stringify(worker) + ');\n'
      + 'await executeStep({ taskSpace, listTaskSpaces, claimTaskSpace, takeOverTaskSpace },'
      + JSON.stringify({ ...request, directory, missingSpace }) + ');\n';
    const { code, exitSignal, logs } = await runBrowser(source, activity, signal);
    if (logs.includes('[ego-browser:notice]')) {
      process.stderr.write('ego lite 提示有可用更新。\n');
    }
    let packet;
    try { packet = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      const lastLine = logs.trim().split('\n').at(-1)?.slice(0, 250);
      throw problem('EGO_NO_RESULT', 'ego lite 未返回完整结果。' + (lastLine ? ' ' + lastLine : ''));
    }
    if (!packet.ok) {
      throw Object.assign(problem(packet.code, packet.error), {
        spaceId: packet.spaceId, spaceName: packet.spaceName, pageLabel: packet.pageLabel,
        acquired: packet.acquired === true, verifiedPage: packet.verifiedPage === true,
      });
    }
    if (code !== 0 || !Number.isSafeInteger(packet.spaceId) || (request.action === 'read' && !Array.isArray(packet.report?.projects))) {
      throw problem('EGO_INCOMPLETE_RESULT', 'ego lite 未正常完成本轮操作。退出状态 ' + String(code ?? exitSignal));
    }
    return packet;
  } catch (error) {
    if (error.acquired == null) {
      const contents = await readFile(activity, 'utf8').catch(() => null);
      if (contents) {
        try {
          const receipt = JSON.parse(contents);
          if (Number.isSafeInteger(receipt.spaceId) && typeof receipt.spaceName === 'string') {
            Object.assign(error, { spaceId: receipt.spaceId, spaceName: receipt.spaceName, acquired: true,
              verifiedPage: receipt.verifiedPage === true });
          }
        } catch { /* 写入收据前退出，保留上一次核实的绑定。 */ }
      }
    }
    error.spaceId ??= request.spaceId;
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// 可从一次采集的数据重新生成报表，无需再次打开投放账户。
export async function writeReportFiles(report, options) {
  const started = performance.now();
  const { writeReport } = await import('./report.mjs');
  const view = await writeReport(report, options);
  const files = { ...view, htmlMs: performance.now() - started };
  if (!options.imageDirectory) return files;
  const imageStarted = performance.now();
  try {
    if (!isAbsolute(options.imageDirectory)) throw new Error('备用图目录须为绝对路径');
    const png = join(options.imageDirectory, basename(view.path, '.html') + '.png');
    const { writeReportImage } = await import('./report-image.mjs');
    const image = await writeReportImage(view.path, png, options.imageOptions);
    files.imagePath = image.path;
  } catch (error) {
    files.imageError = error.message;
  }
  files.imageMs = performance.now() - imageStarted;
  return files;
}

// 单次命令和循环使用同一份本机绑定。工作区在每次成功交回后保留账号标签页。
export function createMonitorSession({ spaceId, resumeControl = false, scheduledRead = false, workspaceReceiptPath } = {}) {
  if (spaceId != null && !(Number.isSafeInteger(spaceId) && spaceId > 0)) throw new TypeError('工作区 ID 须为正整数。');
  if (resumeControl && !spaceId) throw new TypeError('恢复用户交回的工作区时需要指定工作区 ID。');
  let explicitId = spaceId, resume = resumeControl, lastId = spaceId;
  let active, busy = false, closed = false;

  async function remember(context, retained) {
    // 显式复核新编号期间，保留原绑定，直到原实体标签与户号也已核实。
    if (!context.spaceName || context.rebindFrom != null || context.confirmCreation) return;
    await context.lease.save({
      spaceName: context.spaceName, spaceId: context.spaceId, preferredName: context.preferredName, retained, previousUrl: context.previousUrl,
      creating: context.creating && context.spaceId == null,
    });
  }

  async function open(accountId, selectedName, versionLabel, recoverMissingSpace) {
    const lease = await openAccountSpace(accountId);
    try {
      const saved = lease.record;
      const rebindFrom = explicitId && saved?.spaceId && saved.spaceId !== explicitId ? saved.spaceId : undefined;
      const confirmCreation = Boolean(explicitId && saved?.creating && saved.spaceId === null);
      if (rebindFrom && !saved.retained) throw problem('EGO_SPACE_MISMATCH', '只有上轮已保留的工作区才能按新编号复核。');
      const oldSuffix = ' · ' + (versionLabel ?? defaultVersion);
      const storedName = saved?.preferredName;
      const migratedName = !saved?.creating && storedName?.endsWith(oldSuffix)
        ? anchorWorkspaceName(storedName.slice(0, -oldSuffix.length), versionLabel ?? defaultVersion) : storedName;
      const preferredName = selectedName ?? migratedName ?? await configuredName(accountId, versionLabel);
      if (!preferredName && !saved?.spaceName && !explicitId) {
        throw problem('EGO_SELECTION_REQUIRED', '请先选定本户的主播和投放版本，或通过 --anchor 传入主播名称。');
      }
      if (saved?.creating && preferredName !== saved.preferredName) {
        throw problem('EGO_SPACE_REBIND_REQUIRED', '上次建立本户空间时中断，请先核对原主播和投放版本的空间。');
      }
      const context = {
        accountId, lease, preferredName, rebindFrom, confirmCreation, spaceId: explicitId ?? saved?.spaceId ?? null,
        priorPreferredName: storedName,
        creating: saved?.creating === true,
        registered: saved?.spaceId != null && (explicitId == null || saved.spaceId === explicitId),
        spaceName: explicitId && !saved?.spaceId && !confirmCreation ? undefined : saved?.spaceName ?? preferredName,
        pageLabel: undefined, retained: saved?.retained === true, previousUrl: saved?.previousUrl,
        recoverMissing: (!scheduledRead || recoverMissingSpace === true) && !explicitId && saved?.spaceId != null,
        resumeControl: resume, mayFinish: false,
      };
      explicitId = undefined;
      resume = false;
      if (!saved) await remember(context, false);
      return context;
    } catch (error) {
      await lease.release();
      throw error;
    }
  }

  function request(context, action, options) {
    return {
      action, scheduledRead, accountId: context.accountId, spaceId: context.spaceId, spaceName: context.spaceName,
      preferredName: context.preferredName, registered: context.registered, recoverMissing: !scheduledRead && context.recoverMissing, rebindFrom: context.rebindFrom,
      priorPreferredName: context.priorPreferredName,
      creationPath: context.lease.creationPath,
      ...(scheduledRead && workspaceReceiptPath && { workspaceReceiptPath }),
      hadAccountPage: Boolean(context.previousUrl), confirmCreation: context.confirmCreation,
      pageLabel: context.pageLabel, retained: context.retained, resumeControl: context.resumeControl, readOptions: options,
    };
  }

  async function release(context) {
    if (active === context) active = undefined;
    await context.lease.release();
  }

  async function keepPage(context, signal) {
    try {
      if (!context.mayFinish) throw new Error('工作区尚无可保留的成功轮次。');
      const finished = await invoke(request(context, 'finish'), signal);
      context.spaceName = finished.spaceName ?? context.spaceName;
      await remember(context, true);
      return { spaceId: context.spaceId, retained: true };
    } finally {
      await release(context);
    }
  }

  async function capture(context, options, signal) {
    // 只有上轮已确认保留的标签可以用 claim 接回。进程异常退出时按未知控制权恢复。
    if (context.retained) await remember(context, false);
    let missingSpace;
    for (;;) {
      let reservation;
      try {
        const step = request(context, 'read', options);
        if (context.spaceId == null && context.preferredName) {
          reservation = await context.lease.reserveName(context.preferredName);
          signal?.throwIfAborted();
          step.qualifyName = reservation === null;
          step.interrupted = context.creating;
          if (!missingSpace) {
            context.creating = true;
            await remember(context, false);
          }
        }
        return await invoke(step, signal, missingSpace);
      } catch (error) {
        // 手动重建成功前保留原编号，自动轮询仍可识别这是一条已登记的空间。
        if (missingSpace && !error.verifiedPage) throw error;
        if (error.code === 'EGO_SPACE_GONE' && context.recoverMissing &&
            (!scheduledRead || (error.acquired === false && error.spaceId === context.spaceId))) {
          // 用户已关闭该工作区。已确认消失的存档只重建一次。
          if (!context.preferredName) {
            await remember(context, context.retained);
            throw problem('EGO_SELECTION_REQUIRED', '原空间已关闭，请先选定本户的主播和投放版本，或通过 --anchor 传入主播名称。');
          }
          if (scheduledRead) {
            if (context.retained) await remember(context, true);
            missingSpace = {id: context.spaceId, name: context.spaceName};
          }
          context.recoverMissing = false;
          context.spaceId = null;
          context.spaceName = context.preferredName;
          context.registered = false;
          context.pageLabel = undefined;
          context.retained = false;
          if (!missingSpace) await remember(context, false);
          continue;
        }
        if (context.creating && !context.spaceId && error.code !== 'EGO_SPACE_REBIND_REQUIRED'
            && (error.acquired === false || error.code === 'EGO_CLI_MISSING' || error.code === 'EGO_SPACE_NAME_CONFLICT')) {
          context.creating = false;
          await remember(context, false);
        } else if (context.retained && (error.code === 'EGO_CLI_MISSING' || error.acquired === false)) {
          // 尚未接管浏览器，保留上轮已交还的原绑定供重试。
          await remember(context, true);
        } else if (error.acquired === true && error.code !== 'EGO_SPACE_NAME_CONFLICT'
            && Number.isSafeInteger(error.spaceId) && (!context.spaceId || error.spaceId === context.spaceId)) {
          // 已有名字变化时先验证原户标签，避免把一次失败的改名核对写成已确认。
          if (!context.spaceId || error.verifiedPage) context.spaceName = error.spaceName ?? context.spaceName;
          if (error.verifiedPage) {
            context.rebindFrom = undefined;
            context.confirmCreation = false;
          }
          context.spaceId = error.spaceId;
          lastId = context.spaceId;
          await remember(context, false);
          if (error.verifiedPage) await rm(context.lease.creationPath, {force:true});
        }
        throw error;
      } finally { await reservation?.release(); }
    }
  }

  return {
    get spaceId() { return active?.spaceId ?? lastId; },
    async readRound({ accountId, anchor, versionLabel, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
      previousUrl, funnel = false, fullData = false, positiveSpendOnly = false, includePayments = true,
      includeMaterialPayments = includePayments, allowApproximateMaterials = false, recoverMissingSpace = false, output, signal } = {}) {
      if (closed || busy) throw new Error(closed ? '本次采集会话已结束。' : '本次采集会话正在取数。');
      if (typeof accountId !== 'string' || !/^\d+$/u.test(accountId)) throw new TypeError('请提供只含数字的完整投放户号。');
      new Intl.DateTimeFormat('zh-CN', { timeZone });
      if (output && !isAbsolute(output.directory ?? '')) throw new TypeError('报表目录须为绝对路径。');
      signal?.throwIfAborted();
      busy = true;
      try {
        if (active && active.accountId !== accountId) await keepPage(active, signal);
        const selectedVersion = versionLabel ?? output?.versionLabel;
        const selectedName = anchorWorkspaceName(anchor ?? output?.anchor, selectedVersion ?? defaultVersion);
        active ??= await open(accountId, selectedName, selectedVersion, recoverMissingSpace);
        const context = active;
        if (selectedName) context.preferredName = selectedName;
        context.mayFinish = false;
        const packet = await capture(context, { accountId, timeZone, previousUrl: previousUrl ?? context.previousUrl, funnel,
          ...(includePayments === false && {includePayments:false}),
          ...(includeMaterialPayments !== includePayments && {includeMaterialPayments}),
          ...(allowApproximateMaterials === true && {allowApproximateMaterials:true}),
          ...(fullData && {fullData:true}), ...(positiveSpendOnly === true && {positiveSpendOnly:true}) }, signal);
        context.spaceId = packet.spaceId;
        context.creating = false;
        context.rebindFrom = undefined;
        context.confirmCreation = false;
        lastId = context.spaceId;
        context.spaceName = packet.spaceName ?? context.spaceName;
        context.registered = true;
        context.pageLabel = packet.pageLabel;
        context.retained = false;
        context.resumeControl = false;
        context.recoverMissing = false;
        const report = packet.report;
        context.previousUrl = report.projectUrl;
        await remember(context, false);
        await rm(context.lease.creationPath, {force:true});
        context.mayFinish = true;
        report.workspace = { spaceId: context.spaceId, spaceName: context.spaceName, pageLabel: context.pageLabel,
          spaceUse: packet.spaceUse, tabReused: packet.tabReuse };
        if (packet.requestedName) report.workspace.requestedName = packet.requestedName;
        if (output) {
          try { report.presentation = await writeReportFiles(report, { ...output, anchor: anchor ?? output.anchor, versionLabel: selectedVersion }); }
          catch (error) { report.presentation = { error: error.message }; }
        }
        return report;
      } catch (error) {
        if (active) await release(active);
        throw error;
      } finally { busy = false; }
    },
    // A periodic reader releases its own account lease between samples. Keeping
    // the verified page in place lets an operator explicitly take it at any time.
    async releaseScheduled() {
      if (!scheduledRead || busy) throw new Error('当前读取器无法释放定时采样锁。');
      if (active) await release(active);
      closed = true;
    },
    async finish({ signal } = {}) {
      if (closed) return;
      if (busy) throw new Error('需要等当前轮次结束后再保留标签页。');
      if (!active) throw new Error('本次采集尚无可保留的成功轮次。');
      busy = true;
      try {
        const kept = await keepPage(active, signal);
        closed = true;
        return kept;
      } finally { busy = false; }
    },
  };
}

export async function readReportRound({ spaceId, resumeControl, ...options }) {
  const session = createMonitorSession({ spaceId, resumeControl });
  const report = await session.readRound(options);
  try { await session.finish({ signal: options.signal }); }
  catch (error) { error.report = report; throw error; }
  return report;
}

const usage = 'node scripts/monitor.mjs --account-id ID [--time-zone Zone] [--previous-url URL] [--space-id ID [--resume-control]] [--anchor NAME --version-label 智擎版] [--funnel] [--directory ABS [--image-directory ABS] [--playwright-path ABS]]';
function isMain() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  if (!process.argv[1] || process.argv[1] === '-') return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isMain()) {
  const controller = new AbortController();
  const cancel = () => controller.abort(problem('ABORT_ERR', '本轮取数已停止。'));
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const { values } = parseArgs({ options: {
      'account-id': { type: 'string' }, 'time-zone': { type: 'string' }, 'previous-url': { type: 'string' },
      directory: { type: 'string' }, anchor: { type: 'string' }, 'version-label': { type: 'string' }, funnel: { type: 'boolean' },
      'image-directory': { type: 'string' }, 'playwright-path': { type: 'string' },
      'space-id': { type: 'string' }, 'resume-control': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) console.log(usage);
    else {
      if (values['image-directory'] && !values.directory) throw new TypeError('生成备用图需要同时提供报表目录。');
      const output = values.directory ? {
        directory: values.directory, anchor: values.anchor, versionLabel: values['version-label'] ?? defaultVersion,
        imageDirectory: values['image-directory'], imageOptions: { playwrightPath: values['playwright-path'] },
      } : undefined;
      const report = await readReportRound({
        accountId: values['account-id'], anchor: values.anchor, versionLabel: values['version-label'], previousUrl: values['previous-url'], timeZone: values['time-zone'], funnel: values.funnel, output,
        spaceId: values['space-id'] == null ? undefined : Number(values['space-id']), resumeControl: values['resume-control'], signal: controller.signal,
      });
      console.log(JSON.stringify(report));
    }
  } catch (error) {
    if (error.report) console.log(JSON.stringify(error.report));
    console.error(JSON.stringify({ error: error.message, code: error.code || 'MONITOR_ERROR', spaceId: error.spaceId }));
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}
