import {isUtf8} from 'node:buffer';
import {constants} from 'node:fs';
import {lstat, mkdir, open, realpath, rmdir, unlink} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const directoryMode = 0o700;
const fileMode = 0o600;
const maxSourceBytes = 2 * 1024 * 1024;
const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u;
const credential = /\b(?:access_?token|refresh_?token|token(?:Hash)?|client_?secret|password|api_?key|authorization)["']?\s*[:=]\s*["'][^"'\r\n]{8,}["']/iu;
const localModule = /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*|\bnew URL\(\s*)["'](\.{1,2}\/[^"'\s]+\.m?js)["']/gu;

export const clientSources = [
  'src/runtime/transaction.mjs',
  'src/orgbravo/center-order-delay.mjs',
  'src/orgbravo/experiment-blind.mjs',
  'src/orgbravo/experiment-similar.mjs',
  'src/orgbravo/experiment-stats-interval.mjs',
  'src/orgbravo/experiment-stats.mjs',
  'src/orgbravo/learning-funnel.mjs',
  'src/orgbravo/learning-target-window.mjs',
  'src/orgbravo/learning-target.mjs',
  'src/orgbravo/web/experiment-view.js',
  'src/orgbravo/web/strategy.css',
  'src/orgbravo/web/strategy.js',
  'src/orgbravo/agent-client.mjs',
  'src/orgbravo/agent-desktop.mjs',
  'src/orgbravo/agent-event.mjs',
  'src/orgbravo/agent-outbox.mjs',
  'src/dashboard/chatgpt-protocol.mjs',
  'src/dashboard/chatgpt.mjs',
  'src/runtime/private-db.mjs',
  'src/simple/today-live-rooms-time.mjs',
  'src/orgbravo/advice.mjs',
  'src/orgbravo/aweme-watch.mjs',
  'src/orgbravo/center-time.mjs',
  'src/orgbravo/client-analysis-detail.mjs',
  'src/orgbravo/client-analysis.mjs',
  'src/orgbravo/client-center.mjs',
  'src/orgbravo/client-config.mjs',
  'src/orgbravo/client.mjs',
  'src/orgbravo/cost-basis.mjs',
  'src/orgbravo/directory-coverage.mjs',
  'src/orgbravo/experience-reader.mjs',
  'src/orgbravo/expert-audit.mjs',
  'src/orgbravo/expert-call.mjs',
  'src/orgbravo/expert-reference.mjs',
  'src/orgbravo/expert-scope.mjs',
  'src/orgbravo/expert-use.mjs',
  'src/orgbravo/knowledge-backup.mjs',
  'src/orgbravo/knowledge-sync.mjs',
  'src/orgbravo/learning-cards.mjs',
  'src/orgbravo/learning-decisions.mjs',
  'src/orgbravo/learning-evaluation.mjs',
  'src/orgbravo/learning-evidence.mjs',
  'src/orgbravo/learning-experiment.mjs',
  'src/orgbravo/learning-lifecycle.mjs',
  'src/orgbravo/learning-model.mjs',
  'src/orgbravo/learning-operator-windows.mjs',
  'src/orgbravo/learning-operators.mjs',
  'src/orgbravo/learning-patterns.mjs',
  'src/orgbravo/learning-policy.mjs',
  'src/orgbravo/learning-replay.mjs',
  'src/orgbravo/learning-review.mjs',
  'src/orgbravo/learning-session-cache.mjs',
  'src/orgbravo/learning-store.mjs',
  'src/orgbravo/learning.mjs',
  'src/orgbravo/operator-model.mjs',
  'src/orgbravo/operator-scene.mjs',
  'src/orgbravo/operator-reader.mjs',
  'src/orgbravo/operator-sequence-reader.mjs',
  'src/orgbravo/room-modes.mjs',
  'src/orgbravo/update-idle.mjs',
  'src/orgbravo/request-trace.mjs',
  'src/orgbravo/version.mjs',
  'src/orgbravo/web/app.js',
  'src/orgbravo/web/archive.css',
  'src/orgbravo/web/archive.js',
  'src/orgbravo/web/desk.css',
  'src/orgbravo/web/desk.js',
  'src/orgbravo/web/index.html',
  'src/orgbravo/web/insights.css',
  'src/orgbravo/web/insights.js',
  'src/orgbravo/web/learning.css',
  'src/orgbravo/web/learning.js',
  'src/orgbravo/web/style.css',
];

const desktopSources = [
  ...clientSources,
  'scripts/orgbravo-mcp.mjs',
  'skills/orgbravo-experience/SKILL.md',
  'src/orgbravo/growth-authorization.mjs',
  'src/orgbravo/growth-risk.mjs',
  'src/orgbravo/receipt-state.mjs',
  'src/orgbravo/strategy-choices.mjs',
  'src/orgbravo/strategy-plan.mjs',
  'src/orgbravo/strategy-signals.mjs',
  'src/orgbravo/strategy-windows.mjs',
  'src/orgbravo/agent-query.mjs',
  'src/orgbravo/agent-stdio.mjs',
  'scripts/orgbravo-import.mjs',
  'scripts/orgbravo-query.mjs',
  'scripts/orgbravo-restore-knowledge.mjs',
  'scripts/orgbravo-release-launch.mjs',
  'scripts/orgbravo-upgrade.mjs',
  'src/orgbravo/client-workspace.mjs',
  'src/orgbravo/control-capacity.mjs',
  'src/orgbravo/control-evidence.mjs',
  'src/orgbravo/control-queue.mjs',
  'src/orgbravo/creation-client-policy.mjs',
  'src/orgbravo/creation-client-store.mjs',
  'src/orgbravo/creation-client.mjs',
  'src/orgbravo/decisions.mjs',
  'src/orgbravo/desk-ops.mjs',
  'src/orgbravo/desktop-address.mjs',
  'src/orgbravo/desktop-browser-worker.mjs',
  'src/orgbravo/desktop-browser.mjs',
  'src/orgbravo/desktop-inspection.mjs',
  'src/orgbravo/desktop-recovery.mjs',
  'src/orgbravo/managed-policy.mjs',
  'src/orgbravo/managed.mjs',
  'src/orgbravo/managed-limits.mjs',
  'src/orgbravo/managed-observation.mjs',
  'src/orgbravo/operations-evidence.mjs',
  'src/orgbravo/personal.mjs',
  'src/orgbravo/preferences.mjs',
  'src/orgbravo/room-managed.mjs',
  'src/orgbravo/room-plan.mjs',
  'src/orgbravo/web/creation.css',
  'src/orgbravo/web/creation.js',
  'src/orgbravo/web/inbox.css',
  'src/orgbravo/web/inbox.js',
  'src/orgbravo/web/maintenance.css',
  'src/orgbravo/web/maintenance.js',
  'src/orgbravo/web/preferences.css',
  'src/orgbravo/web/preferences.js',
  'src/orgbravo/web/roster.css',
  'src/orgbravo/web/roster.js',
  'src/orgbravo/web/safety.css',
  'src/orgbravo/web/safety.js',
  'src/orgbravo/web/selection.css',
  'src/orgbravo/web/selection.js',
  'src/orgbravo/web/team.css',
  'src/orgbravo/web/team.js',
  'src/orgbravo/web/workspace.css',
  'src/orgbravo/web/workspace.js',
  'src/runtime/local-channel.mjs',
  'src/dashboard/dashboard-owner.mjs',
  'src/observation/api-daily.mjs',
  'support/oceanengine-ad-monitor-egolite-02e/scripts/premium-action-page.mjs',
  'support/oceanengine-ad-monitor-egolite-02e/scripts/premium-form-page.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/inventory-project-list.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/project-readback.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/report-file.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/target-task-drawer.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/workspace-name.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/workspace-retirement.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/zhiqing-ego.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/zhiqing-tables.mjs',
];

const validationSources = [
  'src/orgbravo/server-config.mjs',
  'src/orgbravo/ocean-data.mjs',
  'src/orgbravo/spi-protocol.mjs',
  'src/observation/api-daily.mjs',
];

function checkScope(path, text) {
  const type = path.endsWith('.example') ? '部署样例' : '分发源文件';
  let source = path === 'deploy/orgbravo-v2/ai-ocean-orgbravo-v2.service'
    ? text.replace(/^(InaccessiblePaths=.*) -\/run\/oe-delivery-orgalpha\.sock$/mu, '$1') : text;
  if (/企业甲|orgalpha/iu.test(source)) throw new Error(type + '包含其他企业标识，请检查 ' + path);
  if (path === 'src/orgbravo/spi-protocol.mjs') {
    const declaration = /^export const orgbravoAppId = '9000000000000102';$/mu;
    if (!declaration.test(source)) throw new Error(type + '中的企业乙应用编号未经核实，请检查 ' + path);
    source = source.replace(declaration, '');
  }
  for (const [id] of source.matchAll(/\b[1-9]\d{14,31}\b/gu)) {
    if (id === '9007199254740991' || id === '9223372036854775807') continue;
    if (path === 'scripts/orgbravo-demo-data.mjs' && /^99910[1-4]0{11}[1-3]$/u.test(id)) continue;
    throw new Error(type + '含未核实的长编号，请检查 ' + path);
  }
}

export async function readReleaseVersion() {
  const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  const bytes = await readSource(root, 'src/orgbravo/version.mjs');
  const build = /^export const releaseBuild = '(\d+\.\d+)\.\d+';$/mu.exec(bytes.toString());
  if (!build) throw new Error('src/orgbravo/version.mjs 客户端构建号无效');
  return build[1];
}

export async function readSources(additional, prepare) {
  const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  const paths = new Set([...validationSources, ...desktopSources, ...additional]);
  const sources = new Map();
  for (const path of paths) {
    const bytes = await readSource(root, path);
    const text = bytes.toString();
    if (!isUtf8(bytes) || bytes.includes(0) || privateKey.test(text) || credential.test(text)) {
      throw new Error('分发源文件含二进制内容或疑似凭据，请检查 ' + path);
    }
    sources.set(path, bytes);
  }
  prepare?.(sources);
  for (const [path, bytes] of sources) {
    const text = bytes.toString();
    checkScope(path, text);
    if (!path.startsWith('src/orgbravo/') && !path.startsWith('scripts/orgbravo-')) continue;
    for (const [, specifier] of text.matchAll(localModule)) {
      if (!paths.has(join(dirname(path), specifier))) throw new Error('分发源文件引用了清单外的模块，请检查 ' + path);
    }
  }
  return sources;
}

// 仅提取共用的纯校验函数，避免将企业配置、回调协议和平台接口复制到桌面端。
async function clientValidation() {
  const {maxAccounts, isRecord, isAccountId, isAccountList, isFingerprint, hasFields, parseServerJson} = await import('../src/orgbravo/server-config.mjs');
  const {handle, label} = await import('../src/orgbravo/ocean-data.mjs');
  const validators = {isRecord, isAccountId, isAccountList, isFingerprint, hasFields, parseServerJson, handle, label};
  const lines = ['export const maxAccounts = ' + maxAccounts + ';'];
  for (const [name, fn] of Object.entries(validators)) {
    lines.push('export const ' + name + ' = ' + Function.prototype.toString.call(fn) + ';');
  }
  return Buffer.from(lines.join('\n') + '\n');
}

export async function desktopFiles(sources) {
  const files = desktopSources.map(path => {
    const bytes = sources.get(path);
    const local = path.startsWith('src/orgbravo/') || path === 'scripts/orgbravo-import.mjs';
    if (!local || !path.endsWith('.mjs')) return [path, bytes];
    const source = bytes.toString().replaceAll(/from '(\.\/|\.\.\/src\/orgbravo\/)(?:server-config|ocean-data)\.mjs'/gu,
      "from '$1client-validation.mjs'");
    return [path, Buffer.from(source)];
  });
  files.push(['src/orgbravo/client-validation.mjs', await clientValidation()]);
  return files;
}

async function readSource(root, relative) {
  const filename = join(root, relative);
  let file;
  try {
    if (await realpath(filename) !== filename) throw new Error();
    const expected = await lstat(filename);
    if (!expected.isFile() || expected.nlink !== 1) throw new Error();
    file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await file.stat();
    if (!before.isFile() || before.dev !== expected.dev || before.ino !== expected.ino || before.nlink !== 1 ||
        before.size === 0 || before.size > maxSourceBytes) throw new Error();
    const buffer = Buffer.alloc(before.size + 1);
    const {bytesRead} = await file.read(buffer, 0, buffer.length, 0);
    const after = await file.stat();
    if (bytesRead !== before.size || after.ctimeMs !== before.ctimeMs || after.size !== before.size) throw new Error();
    return buffer.subarray(0, bytesRead);
  } catch {
    throw new Error(`无法读取分发源文件 ${relative}。请检查文件、符号链接和大小。`);
  } finally {
    await file?.close();
  }
}

function packageDirectories(files) {
  const directories = new Set();
  for (const [filename] of files) {
    for (let parent = dirname(filename); parent !== '.'; parent = dirname(parent)) directories.add(parent);
  }
  return [...directories].sort();
}

export async function writeRelease(path, files) {
  const output = resolve(path);
  let directory;
  try {
    directory = join(await realpath(dirname(output)), basename(output));
    await mkdir(directory, {mode: directoryMode});
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('输出路径已存在，请指定新目录。', {cause: error});
    throw new Error('无法新建输出目录，请检查父目录和写入权限。', {cause: error});
  }
  const cleanup = [() => rmdir(directory)];
  try {
    for (const relative of packageDirectories(files)) {
      const subdirectory = join(directory, relative);
      await mkdir(subdirectory, {mode: directoryMode});
      cleanup.push(() => rmdir(subdirectory));
    }
    for (const [relative, contents] of files) {
      const filename = join(directory, relative);
      const file = await open(filename, 'wx', relative.endsWith('.command') ? directoryMode : fileMode);
      cleanup.push(() => unlink(filename));
      try {
        await file.writeFile(contents);
      } finally {
        await file.close();
      }
    }
  } catch {
    let cleaned = true;
    for (const remove of cleanup.reverse()) {
      try { await remove(); }
      catch { cleaned = false; }
    }
    throw new Error(cleaned ? '写入分发文件失败，本次输出已清理。' : '写入分发文件失败，输出目录有文件未能清理。');
  }
}

