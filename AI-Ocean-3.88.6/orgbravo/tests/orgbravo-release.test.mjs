import assert from 'node:assert/strict';
import {execFile, spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {access, copyFile, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {createServer} from 'node:https';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {tlsIdentity} from './orgbravo-test-tls.mjs';
import {releaseBuild, releaseVersion} from '../src/orgbravo/version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const releaseEntry = 'scripts/orgbravo-release.mjs';
const importEntry = 'scripts/orgbravo-import.mjs';
const queryEntry = 'scripts/orgbravo-query.mjs';
const restoreKnowledgeEntry = 'scripts/orgbravo-restore-knowledge.mjs';
const upgradeEntry = 'scripts/orgbravo-upgrade.mjs';
const launchEntry = 'scripts/orgbravo-release-launch.mjs';
const validationModule = 'src/orgbravo/client-validation.mjs';
const signingSources = [
  'scripts/orgbravo-release-files.mjs',
  'src/orgbravo/server-config.mjs',
  'src/orgbravo/ocean-data.mjs',
  'src/orgbravo/spi-protocol.mjs',
];
const allowedFiles = [
  importEntry,
  'scripts/orgbravo-mcp.mjs',
  queryEntry,
  launchEntry,
  restoreKnowledgeEntry,
  upgradeEntry,
  'skills/orgbravo-experience/SKILL.md',
  'src/dashboard/chatgpt-protocol.mjs',
  'src/dashboard/chatgpt.mjs',
  'src/dashboard/dashboard-owner.mjs',
  'src/observation/api-daily.mjs',
  'src/orgbravo/advice.mjs',
  'src/orgbravo/agent-client.mjs',
  'src/orgbravo/agent-desktop.mjs',
  'src/orgbravo/agent-event.mjs',
  'src/orgbravo/agent-outbox.mjs',
  'src/orgbravo/agent-query.mjs',
  'src/orgbravo/agent-stdio.mjs',
  'src/orgbravo/aweme-watch.mjs',
  'src/orgbravo/center-order-delay.mjs',
  'src/orgbravo/center-time.mjs',
  'src/orgbravo/client-analysis-detail.mjs',
  'src/orgbravo/client-analysis.mjs',
  'src/orgbravo/client-center.mjs',
  'src/orgbravo/client-config.mjs',
  validationModule,
  'src/orgbravo/client-workspace.mjs',
  'src/orgbravo/client.mjs',
  'src/orgbravo/control-capacity.mjs',
  'src/orgbravo/control-evidence.mjs',
  'src/orgbravo/control-queue.mjs',
  'src/orgbravo/cost-basis.mjs',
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
  'src/orgbravo/directory-coverage.mjs',
  'src/orgbravo/experience-reader.mjs',
  'src/orgbravo/experiment-blind.mjs',
  'src/orgbravo/experiment-similar.mjs',
  'src/orgbravo/experiment-stats-interval.mjs',
  'src/orgbravo/experiment-stats.mjs',
  'src/orgbravo/expert-audit.mjs',
  'src/orgbravo/expert-call.mjs',
  'src/orgbravo/expert-reference.mjs',
  'src/orgbravo/expert-scope.mjs',
  'src/orgbravo/expert-use.mjs',
  'src/orgbravo/growth-authorization.mjs',
  'src/orgbravo/growth-risk.mjs',
  'src/orgbravo/knowledge-backup.mjs',
  'src/orgbravo/knowledge-sync.mjs',
  'src/orgbravo/learning-cards.mjs',
  'src/orgbravo/learning-decisions.mjs',
  'src/orgbravo/learning-evaluation.mjs',
  'src/orgbravo/learning-evidence.mjs',
  'src/orgbravo/learning-experiment.mjs',
  'src/orgbravo/learning-funnel.mjs',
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
  'src/orgbravo/learning-target-window.mjs',
  'src/orgbravo/learning-target.mjs',
  'src/orgbravo/learning.mjs',
  'src/orgbravo/managed-limits.mjs',
  'src/orgbravo/managed-observation.mjs',
  'src/orgbravo/managed-policy.mjs',
  'src/orgbravo/managed.mjs',
  'src/orgbravo/operations-evidence.mjs',
  'src/orgbravo/operator-model.mjs',
  'src/orgbravo/operator-reader.mjs',
  'src/orgbravo/operator-scene.mjs',
  'src/orgbravo/operator-sequence-reader.mjs',
  'src/orgbravo/personal.mjs',
  'src/orgbravo/preferences.mjs',
  'src/orgbravo/receipt-state.mjs',
  'src/orgbravo/request-trace.mjs',
  'src/orgbravo/room-managed.mjs',
  'src/orgbravo/room-modes.mjs',
  'src/orgbravo/room-plan.mjs',
  'src/orgbravo/strategy-choices.mjs',
  'src/orgbravo/strategy-plan.mjs',
  'src/orgbravo/strategy-signals.mjs',
  'src/orgbravo/strategy-windows.mjs',
  'src/orgbravo/update-idle.mjs',
  'src/orgbravo/version.mjs',
  'src/orgbravo/web/app.js',
  'src/orgbravo/web/archive.css',
  'src/orgbravo/web/archive.js',
  'src/orgbravo/web/creation.css',
  'src/orgbravo/web/creation.js',
  'src/orgbravo/web/desk.css',
  'src/orgbravo/web/desk.js',
  'src/orgbravo/web/experiment-view.js',
  'src/orgbravo/web/inbox.css',
  'src/orgbravo/web/inbox.js',
  'src/orgbravo/web/index.html',
  'src/orgbravo/web/insights.css',
  'src/orgbravo/web/insights.js',
  'src/orgbravo/web/learning.css',
  'src/orgbravo/web/learning.js',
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
  'src/orgbravo/web/strategy.css',
  'src/orgbravo/web/strategy.js',
  'src/orgbravo/web/style.css',
  'src/orgbravo/web/team.css',
  'src/orgbravo/web/team.js',
  'src/orgbravo/web/workspace.css',
  'src/orgbravo/web/workspace.js',
  'src/runtime/local-channel.mjs',
  'src/runtime/private-db.mjs',
  'src/runtime/transaction.mjs',
  'src/simple/today-live-rooms-time.mjs',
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
const prefix = '/orgbravo/v2';
const primary = 'https://center.example.invalid';
const accountIds = [demoAccounts[0].accountId, demoAccounts[1].accountId];
const otherAccount = demoAccounts[2].accountId;
const expires = new Date(Date.now() + 3_600_000).toISOString().replace('Z', '+00:00');
const sampleOptions = {device: 'release-e2e.1', accounts: accountIds.join(','), expires,
  center: `${primary}${prefix}/`};

function node(args, cwd) {
  return spawnSync(process.execPath, args, {cwd, env: {HOME: cwd, CODEX_HOME: cwd, TMPDIR: cwd}, encoding: 'utf8', timeout: 5000});
}

function release(cwd, entry, options, extra = []) {
  const args = Object.entries({...sampleOptions, ...options}).flatMap(([key, value]) => [`--${key}`, value]);
  return node([entry, ...args, ...extra], cwd);
}

async function workspace(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'orgbravo-release-test-')));
  const cleanup = [() => rm(directory, {recursive: true, force: true})];
  t.after(async () => {
    const errors = [];
    for (const dispose of cleanup.reverse()) {
      try { await dispose(); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, '测试资源清理失败');
  });
  return {directory, cleanup};
}

async function privateFiles(root, relative = '') {
  const path = join(root, relative);
  const stat = await lstat(path);
  assert.equal(stat.uid, process.getuid());
  if (!stat.isDirectory()) {
    assert.ok(stat.isFile());
    assert.equal(stat.mode & 0o7777, 0o600);
    assert.equal(stat.nlink, 1);
    return [relative];
  }
  assert.equal(stat.mode & 0o7777, 0o700);
  const names = await readdir(path);
  return (await Promise.all(names.map(name => privateFiles(root, join(relative, name))))).flat();
}

test('帮助说明和非法签发参数', async t => {
  const {directory} = await workspace(t);
  const entry = join(root, releaseEntry);
  const help = node([entry, '--help'], directory);
  assert.equal(help.status, 0);
  assert.equal(help.stdout.split('\n', 1)[0], `企业乙 ${releaseVersion} 离线分发（兼容 2.0）`);
  for (const flag of ['--device', '--accounts', '--expires', '--center', '--out', '--config']) {
    assert.ok(help.stdout.includes(flag), `帮助缺少 ${flag}`);
  }
  assert.ok(help.stdout.includes(sampleOptions.center));
  const cases = [
    ['设备编号不能作为路径', {device: '../设备'}],
    ['广告户 ID 不能重复', {accounts: `${accountIds[0]},${accountIds[0]}`}],
    ['广告户 ID 不能写成指数', {accounts: '1e18'}],
    ['广告户 ID 不能有前导零', {accounts: `0${accountIds[0]}`}],
    ['广告户 ID 必须完整', {accounts: `${accountIds[0]},`}],
    ['过期时间必须在将来', {expires: '2000-01-01T01:02:03Z'}],
    ['过期时间须带时区', {expires: expires.slice(0, -6)}],
    ['过期日期必须存在', {expires: '2099-02-29T12:00:00Z'}],
    ['签发地址须使用 HTTPS', {center: `http://127.0.0.1${prefix}/`}],
    ['签发地址须为指定生产中心', {center: `https://example.invalid${prefix}/`}],
    ['签发地址须包含服务路径', {center: primary + '/'}],
    ['签发地址须保留路径末尾斜线', {center: primary + prefix}],
    ['签发地址不得通过路径折叠', {center: `${primary}/other/..${prefix}/`}],
    ['签发地址不得包含用户信息', {center: sampleOptions.center.replace('https://', 'https://synthetic@')}],
    ['签发地址不得包含查询参数', {center: sampleOptions.center + '?'}],
    ['签发地址不得带端口', {center: `${primary}:8443${prefix}/`}],
    ['签发地址须与生产配置完全一致', {center: `${primary}:443${prefix}/`}],
    ['签发地址不得借用生产域名作前缀', {center: `${primary}.example.invalid${prefix}/`}],
    ['回环签发须使用有效端口', {center: `https://127.0.0.1:0${prefix}/`}],
    ['回环签发须使用规范地址', {center: `https://127.1${prefix}/`}],
    ['回环签发须使用固定路径', {center: `https://127.0.0.1/other/..${prefix}/`}],
  ];
  const out = join(directory, 'release');
  for (const [label, invalid] of cases) {
    const result = release(directory, entry, {out, ...invalid});
    assert.equal(result.status, 1, label);
    assert.equal(result.stdout, '', label);
    if (invalid.center) assert.match(result.stderr, /--center/u, label);
    await assert.rejects(access(out), {code: 'ENOENT'});
  }
  const duplicate = release(directory, entry, {out}, ['--device', 'second-device']);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /一次/u);
  await assert.rejects(access(out), {code: 'ENOENT'});
  for (const flag of ['--control-account-ids', '--controlAccountIds', '--admin-managed-grants', '--adminManagedGrants']) {
    const escalation = release(directory, entry, {out}, [flag, accountIds[0]]);
    assert.equal(escalation.status, 1);
    assert.equal(escalation.stdout, '');
    await assert.rejects(access(out), {code: 'ENOENT'});
  }
});

async function expectedFile(relative) {
  if (relative === validationModule) {
    const {isRecord, isAccountId, isAccountList, isFingerprint, hasFields, parseServerJson, maxAccounts} = await import('../src/orgbravo/server-config.mjs');
    const {handle, label} = await import('../src/orgbravo/ocean-data.mjs');
    return Buffer.from(`export const maxAccounts = ${maxAccounts};
export const isRecord = ${isRecord};
export const isAccountId = ${isAccountId};
export const isAccountList = ${isAccountList};
export const isFingerprint = ${isFingerprint};
export const hasFields = ${hasFields};
export const parseServerJson = ${parseServerJson};
export const handle = ${handle};
export const label = ${label};
`);
  }
  const bytes = await readFile(join(root, relative));
  if (relative === importEntry) {
    return Buffer.from(bytes.toString().replace("from '../src/orgbravo/server-config.mjs'",
      "from '../src/orgbravo/client-validation.mjs'"));
  }
  if (!relative.startsWith('src/orgbravo/') || !relative.endsWith('.mjs')) return bytes;
  return Buffer.from(bytes.toString().replaceAll("from './server-config.mjs'", "from './client-validation.mjs'")
    .replaceAll("from './ocean-data.mjs'", "from './client-validation.mjs'"));
}

test('签发和通用打包的帮助入口在读取构建号前拒绝版本模块链接', async t => {
  const {directory} = await workspace(t);
  const entries = [releaseEntry, 'scripts/orgbravo-release-pack.mjs'];
  await mkdir(join(directory, 'scripts'));
  await mkdir(join(directory, 'src/orgbravo'), {recursive: true});
  for (const entry of [...entries, 'scripts/orgbravo-release-files.mjs']) {
    await copyFile(join(root, entry), join(directory, entry));
  }
  const outside = join(directory, 'outside.mjs');
  await writeFile(outside, "export const releaseBuild = '9.9.9';\nexport const releaseVersion = '9.9';\n", {flag: 'wx'});
  const version = join(directory, 'src/orgbravo/version.mjs');
  for (const createLink of [symlink, link]) {
    await createLink(outside, version);
    for (const entry of entries) {
      const result = node([entry, '--help'], directory);
      assert.equal(result.status, 1, entry);
      assert.equal(result.stdout, '', entry);
      assert.match(result.stderr, /无法读取分发源文件 src\/orgbravo\/version\.mjs/u);
    }
    await unlink(version);
  }
});

test('固定白名单拒绝分发软链接和硬链接，且保护已有输出', async t => {
  const {directory} = await workspace(t);
  const source = join(directory, 'source');
  const sentinel = '隔离测试文件';
  const outside = join(directory, 'outside');
  await writeFile(outside, sentinel, {mode: 0o600, flag: 'wx'});
  for (const relative of [releaseEntry, ...signingSources, ...allowedFiles.filter(name => name !== validationModule)]) {
    const destination = join(source, relative);
    await mkdir(dirname(destination), {recursive: true});
    await copyFile(join(root, relative), destination);
  }
  const webFile = 'src/orgbravo/web/index.html';
  const configModule = 'src/orgbravo/server-config.mjs';
  const out = join(directory, 'package');
  for (const [relative, createLink] of [[webFile, symlink], [webFile, link], [configModule, symlink], [queryEntry, symlink],
    ['src/orgbravo/client-config.mjs', symlink], ['src/orgbravo/client-config.mjs', link],
    ['src/orgbravo/control-capacity.mjs', symlink], ['src/orgbravo/control-capacity.mjs', link],
    ['src/orgbravo/request-trace.mjs', symlink], ['src/orgbravo/request-trace.mjs', link],
    ['src/orgbravo/version.mjs', symlink], ['src/orgbravo/version.mjs', link],
    [restoreKnowledgeEntry, symlink], [restoreKnowledgeEntry, link], [upgradeEntry, link],
    ['src/orgbravo/client-workspace.mjs', symlink], ['src/orgbravo/managed-policy.mjs', link],
    ['src/orgbravo/creation-client.mjs', symlink], ['src/orgbravo/creation-client-policy.mjs', link],
    ['src/orgbravo/creation-client-store.mjs', symlink], ['src/orgbravo/web/creation.js', link],
    ['src/orgbravo/knowledge-backup.mjs', link], ['src/orgbravo/knowledge-sync.mjs', symlink],
    ['src/orgbravo/expert-audit.mjs', symlink], ['src/orgbravo/expert-reference.mjs', link],
    ['src/orgbravo/expert-call.mjs', symlink], ['src/orgbravo/expert-call.mjs', link],
    ['src/orgbravo/expert-scope.mjs', symlink], ['src/orgbravo/expert-use.mjs', symlink], ['src/orgbravo/learning-session-cache.mjs', link],
    ['src/orgbravo/learning-patterns.mjs', link], ['src/orgbravo/operator-sequence-reader.mjs', symlink],
    ['src/orgbravo/operator-scene.mjs', link],
    ['src/orgbravo/learning.mjs', symlink], ['src/orgbravo/learning-store.mjs', link],
    ['src/orgbravo/web/strategy.js', symlink], ['src/orgbravo/web/strategy.css', link],
    ['src/orgbravo/web/experiment-view.js', link], ['src/orgbravo/growth-risk.mjs', symlink],
    ['src/orgbravo/web/learning.js', symlink], ['src/orgbravo/web/learning.css', link],
    ['src/orgbravo/web/selection.js', symlink], ['src/orgbravo/web/selection.css', link],
    ['src/orgbravo/aweme-watch.mjs', link],
    ['src/orgbravo/web/workspace.js', symlink], ['src/orgbravo/web/workspace.css', link],
    ['src/orgbravo/center-time.mjs', link], ['src/orgbravo/web/archive.css', symlink], ['src/orgbravo/web/archive.js', link],
    [importEntry, link], ['src/orgbravo/cost-basis.mjs', symlink], ['src/orgbravo/desktop-address.mjs', symlink],
    ['src/orgbravo/desktop-inspection.mjs', link], ['support/oceanengine-ad-monitor-egolite/scripts/target-task-drawer.mjs', symlink]]) {
    const linked = join(source, relative);
    await unlink(linked);
    await createLink(outside, linked);
    const rejected = release(directory, join(source, releaseEntry), {out});
    assert.equal(rejected.status, 1);
    assert.ok(rejected.stderr.includes(relative), relative);
    assert.ok(!rejected.stderr.includes(sentinel));
    await assert.rejects(access(out), {code: 'ENOENT'});
    await unlink(linked);
    await copyFile(join(root, relative), linked);
  }

  const excluded = ['src/orgbravo/client-extra.mjs', 'src/orgbravo/client.json', 'src/orgbravo/decisions.sqlite',
    'scripts/orgbravo-mac-session.mjs', 'scripts/orgbravo-restore.mjs', 'src/orgbravo/simulation.sqlite',
    'src/orgbravo/simulation.mjs', 'src/orgbravo/simulation-policy.mjs', 'src/orgbravo/simulation-store.mjs',
    'src/orgbravo/web/simulation.js', 'src/orgbravo/web/simulation.css',
    'src/orgbravo/simulation-backup.mjs', 'src/orgbravo/client-workspace-private.mjs', 'src/orgbravo/web/roster.json',
    'src/orgbravo/archive.mjs', 'src/orgbravo/archive.sqlite', 'src/orgbravo/creation.json', 'src/orgbravo/creation.sqlite',
    'src/orgbravo/creation-driver.mjs', 'src/orgbravo/creation-center.mjs',
    'src/orgbravo/expert-catalog.mjs', 'src/orgbravo/expert-audit.json', 'src/orgbravo/expert-catalog.json',
    'src/orgbravo/knowledge-access.mjs', 'src/orgbravo/knowledge-activity.mjs', 'src/orgbravo/knowledge-center.mjs',
    'src/orgbravo/knowledge-mirror.mjs', 'src/orgbravo/knowledge-rooms.mjs',
    'src/orgbravo/learning.sqlite', 'src/orgbravo/learning-private.mjs', 'src/orgbravo/web/learning.backup.js',
    'src/orgbravo/selection.mjs', 'src/orgbravo/center-selection.mjs',
    'src/orgbravo/web/runtime.sqlite', 'src/orgbravo/.env'];
  for (const relative of excluded) await writeFile(join(source, relative), sentinel, {mode: 0o600, flag: 'wx'});
  const existing = join(directory, 'existing');
  await mkdir(existing, {mode: 0o700});
  await symlink(existing, out);
  assert.equal(release(directory, join(source, releaseEntry), {out}).status, 1);
  assert.ok((await lstat(out)).isSymbolicLink());
  assert.deepEqual(await readdir(existing), []);
  await unlink(out);

  assert.equal(release(directory, join(source, releaseEntry), {out}).status, 0);
  const files = await privateFiles(join(out, 'client'));
  assert.deepEqual(files.sort(), allowedFiles);
  for (const relative of files) {
    const expected = await expectedFile(relative);
    assert.ok((await readFile(join(out, 'client', relative))).equals(expected), relative);
  }
  const clientBefore = await readFile(join(out, 'client.json'));
  const deviceBefore = await readFile(join(out, 'device.json'));
  assert.equal(release(directory, join(source, releaseEntry), {out, device: 'second-device'}).status, 1);
  assert.ok((await readFile(join(out, 'client.json'))).equals(clientBefore), '客户端配置被覆盖');
  assert.ok((await readFile(join(out, 'device.json'))).equals(deviceBefore), '中心授权记录被覆盖');
  const second = join(directory, 'second');
  assert.equal(release(directory, join(source, releaseEntry), {out: second}).status, 0);
  const secondConfig = JSON.parse(await readFile(join(second, 'client.json'), 'utf8'));
  assert.equal(secondConfig.centerUrl, sampleOptions.center);
  assert.ok(secondConfig.token !== JSON.parse(clientBefore).token, '独立签发复用了令牌');
  const attempt = release(directory, join(source, releaseEntry), {out: join(directory, 'blocked')},
    ['--control-accounts', accountIds[0]]);
  assert.equal(attempt.status, 1);
  await assert.rejects(access(join(directory, 'blocked')), {code: 'ENOENT'});
  assert.equal(await readFile(outside, 'utf8'), sentinel);
});

function forward(req, res, center) {
  if (!center || !req.url.startsWith(`${prefix}/api/`)) {
    res.writeHead(404).end();
    return;
  }
  const upstream = request(center.url, {method: req.method, path: req.url.slice(prefix.length), headers: req.headers}, reply => {
    res.writeHead(reply.statusCode, reply.headers);
    reply.pipe(res);
  });
  upstream.on('error', () => res.destroy());
  req.pipe(upstream);
}

test('独立分发包通过本机 HTTPS 前缀使用签发权限及 SQLite', {timeout: 20_000}, async t => {
  const {directory, cleanup} = await workspace(t);
  const identity = tlsIdentity();
  const certificatePath = join(directory, 'ca.pem');
  await writeFile(certificatePath, identity.cert, {mode: 0o600, flag: 'wx'});
  let center;
  const gateway = createServer(identity, (req, res) => forward(req, res, center));
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  cleanup.push(() => new Promise(done => {
    gateway.close(done);
    gateway.closeAllConnections();
  }));

  const out = join(directory, '分发包 和配置');
  const centerUrl = `https://127.0.0.1:${gateway.address().port}${prefix}/`;
  const issued = release(directory, join(root, releaseEntry), {out, center: centerUrl});
  assert.equal(issued.status, 0, '无法签发设备配置');
  assert.deepEqual((await readdir(out)).sort(), ['client', 'client.json', 'device.json']);
  assert.equal((await lstat(out)).mode & 0o7777, 0o700);
  for (const filename of ['client.json', 'device.json']) {
    assert.deepEqual(await privateFiles(out, filename), [filename]);
  }
  const clientConfig = JSON.parse(await readFile(join(out, 'client.json'), 'utf8'));
  const deviceRecord = await readFile(join(out, 'device.json'), 'utf8');
  const device = JSON.parse(deviceRecord);
  assert.deepEqual(Object.keys(clientConfig).sort(), ['centerUrl', 'token']);
  assert.deepEqual(Object.keys(device).sort(), ['accountIds', 'expiresAt', 'id', 'tokenHash']);
  assert.deepEqual(device.accountIds, accountIds);
  assert.equal(device.id, sampleOptions.device);
  assert.equal(device.expiresAt, Date.parse(expires));
  assert.equal(clientConfig.centerUrl, centerUrl);
  assert.ok(/^[A-Za-z0-9_-]{43}$/u.test(clientConfig.token));
  assert.ok(createHash('sha256').update(clientConfig.token).digest('hex') === device.tokenHash, '令牌摘要错误');
  assert.ok(![issued.stdout, issued.stderr, deviceRecord].some(text => text.includes(clientConfig.token)), '签发过程泄露明文令牌');
  const home = await mkdtemp(join(directory, '导入回环配置 '));
  const rejected = node([join(out, 'client', importEntry), '--config', join(out, 'client.json')], home);
  assert.equal(rejected.status, 1);
  assert.ok(![rejected.stdout, rejected.stderr].some(text => text.includes(clientConfig.token)));
  await assert.rejects(access(join(home, '.local/share/ai-ocean-public/2.0/client.json')), {code: 'ENOENT'});
  for (const relative of allowedFiles) {
    const bytes = await readFile(join(out, 'client', relative));
    assert.ok(!bytes.includes(clientConfig.token), '通用文件携带设备令牌');
    assert.ok(!bytes.includes('adminManagedGrants'), relative + ' 包含中心管理员托管配置');
  }

  const leadMs = 1_250;
  let at = null;
  const now = () => at ?? Date.now() + leadMs;
  const sources = await startDemoSources({now, openedAt: now() - 600_000});
  cleanup.push(() => sources.close());
  center = await startCenter({directory: join(directory, 'center'), port: 0, host: '127.0.0.1',
    devices: [device], ocean: sources.ocean, orders: sources.orders, spiTasks: [], now, intervalMs: 60_000,
    collectionAccountIds: demoAccounts.map(account => account.accountId)});
  cleanup.push(() => center.close());
  await center.center.tick();

  const installation = join(directory, '独立 客户端');
  await mkdir(installation, {mode: 0o700});
  const packagePath = join(installation, 'client');
  await cp(join(out, 'client'), packagePath, {recursive: true, errorOnExist: true, force: false});
  const launch = join(packagePath, launchEntry);
  const versionInfo = node([launch, '--version'], installation);
  assert.equal(versionInfo.status, 0, versionInfo.stderr);
  assert.deepEqual(JSON.parse(versionInfo.stdout), {version: releaseVersion, build: releaseBuild, protocol: '2.0'});
  const mcpVersion = node([join(packagePath, 'scripts/orgbravo-mcp.mjs'), '--version'], installation);
  assert.equal(mcpVersion.status, 0, mcpVersion.stderr);
  assert.equal(mcpVersion.stdout, `${releaseBuild}\n`);
  const upgrade = node([join(packagePath, upgradeEntry), '--help'], installation);
  assert.equal(upgrade.status, 0, upgrade.stderr);
  for (const option of ['--check', '--install', '--rollback']) assert.ok(upgrade.stdout.includes(option), option);
  const config = join(installation, 'client.json');
  assert.equal(node([launch, '--config', config], installation).status, 1);
  assert.deepEqual(await readdir(installation), ['client']);
  await writeFile(config, JSON.stringify({...clientConfig, port: 0}), {mode: 0o600, flag: 'wx'});
  const env = {HOME: installation, CODEX_HOME: installation, TMPDIR: installation, NODE_EXTRA_CA_CERTS: certificatePath};
  const requests = [];
  const record = req => requests.push([req.method, req.url, req.headers['x-orgbravo-detail']]);
  gateway.on('request', record);
  const summary = await promisify(execFile)(process.execPath, [join(packagePath, queryEntry), '--config', config, '--json'],
    {cwd: installation, env, timeout: 5000});
  gateway.off('request', record);
  assert.equal(summary.stderr, '');
  assert.ok(!summary.stdout.includes(clientConfig.token));
  assert.deepEqual(requests, [['GET', prefix + '/api/state', 'summary']]);
  const overview = JSON.parse(summary.stdout);
  assert.deepEqual(overview.accounts.map(row => row.accountId).sort(), accountIds);
  assert.ok(overview.accounts.every(row => !Object.hasOwn(row, 'detail')));
  assert.deepEqual((await readdir(installation)).sort(), ['client', 'client.json']);
  const child = spawn(process.execPath, [launch, '--config', config], {
    cwd: installation, env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
  const ended = once(child, 'close');
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const [code, signal] = await ended;
    assert.equal(signal, null);
    assert.equal(code, 0);
  };
  cleanup.push(close);
  const lines = createInterface({input: child.stdout});
  const [startup] = await Promise.race([
    once(lines, 'line', {signal: AbortSignal.timeout(5000)}),
    ended.then(() => { throw new Error('已分发客户端提前退出\n' + stderr.replaceAll(clientConfig.token, '[已隐藏]')); }),
  ]);
  const url = new RegExp(String.raw`^企业乙投放看板 ${RegExp.escape(releaseVersion)} (http://127\.0\.0\.1:\d+)$`, 'u').exec(startup)?.[1];
  assert.ok(url, '客户端未报告本机监听地址');
  await writeFile(config, JSON.stringify({...clientConfig, port: Number(new URL(url).port)}), {mode: 0o600});
  const repeated = node([launch, '--config', config], installation);
  assert.ok(!(repeated.stdout + repeated.stderr).includes(clientConfig.token));
  assert.equal(repeated.status, 0);
  assert.equal(repeated.stdout, startup + '\n');
  assert.equal(repeated.stderr, '');
  assert.equal(child.exitCode, null);
  const read = (path, options) => fetch(new URL(path, url), {signal: AbortSignal.timeout(5000), ...options});
  const assets = allowedFiles.filter(file => file.startsWith('src/orgbravo/web/')).map(file => file.slice('src/orgbravo/web'.length));
  for (const asset of ['/', ...assets]) {
    const response = await read(asset);
    assert.equal(response.status, 200, asset);
    const body = await response.text();
    assert.ok(body.length > 0 && !body.includes(clientConfig.token), asset);
    if (asset.endsWith('.css') || asset.endsWith('.js')) {
      assert.equal(body, await readFile(join(packagePath, 'src/orgbravo/web', asset), 'utf8'), asset);
    }
  }
  for (const file of ['learning.mjs', 'learning-store.mjs', 'learning.sqlite', 'learning-patterns.mjs',
    'knowledge-sync.mjs', 'knowledge-backup.mjs']) {
    const response = await read('/' + file);
    assert.equal(response.status, 404, file);
    await response.body.cancel();
  }
  const day = beijingDay(now() - 86_400_000);
  const submit = (path, body) => read(path, {method: 'POST', headers: {
    Origin: url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0',
  }, body: JSON.stringify(body)});
  requests.length = 0;
  gateway.on('request', record);
  const invalid = await submit('/api/archive', {day, accountIds});
  assert.equal(invalid.status, 400);
  await invalid.json();
  assert.deepEqual(requests, []);
  const requestedAt = now();
  const review = await submit('/api/archive', {day});
  assert.equal(review.status, 200);
  const result = await review.json();
  assert.ok(Number.isSafeInteger(result.asOf) && result.asOf >= requestedAt && result.asOf <= now());
  assert.deepEqual(result, {ok: true, day, asOf: result.asOf, truncated: false, rows: []});
  const state = await read('/api/state');
  gateway.off('request', record);
  assert.deepEqual(requests, [['GET', prefix + '/api/state', 'archive.' + day], ['GET', prefix + '/api/state', undefined]]);
  assert.equal(state.status, 200);
  for (const response of [review, state]) {
    assert.equal(response.headers.has('x-orgbravo-time'), false);
    const lead = Number(response.headers.get('x-orgbravo-clock-lead-ms'));
    assert.ok(Number.isSafeInteger(lead) && lead >= leadMs && lead <= 5_000);
  }
  const rawState = await state.text();
  assert.ok(!rawState.includes(clientConfig.token), '本机接口泄露设备令牌');
  const snapshot = JSON.parse(rawState);
  assert.equal(Object.hasOwn(snapshot, 'archive'), false);
  const {company, version, accounts, controlAccountIds, health} = snapshot;
  assert.deepEqual(controlAccountIds, []);
  assert.deepEqual(health.desktop, {browser: null, pending: 0, prepared: 0});
  assert.equal(company, 'orgbravo');
  assert.equal(version, '2.0');
  assert.deepEqual(accounts.map(account => account.accountId).sort(), accountIds);
  requests.length = 0;
  gateway.on('request', record);
  const overviewRead = {domain: 'overview', request: {action: 'read'}};
  const invalidScope = await submit('/api/workspace', {...overviewRead, accountIds: [otherAccount]});
  assert.equal(invalidScope.status, 400);
  await invalidScope.json();
  const retired = await submit('/api/workspace', {domain: 'simulation', request: {action: 'recap'}});
  assert.equal(retired.status, 400);
  assert.deepEqual(await retired.json(), {error: '请核对工作区、操作类型和请求参数'});
  assert.deepEqual(requests, []);
  const overviewResponse = await submit('/api/workspace', overviewRead);
  gateway.off('request', record);
  assert.equal(overviewResponse.status, 200);
  assert.deepEqual(requests, [['POST', prefix + '/api/control', undefined]]);
  const workspaceText = await overviewResponse.text();
  assert.ok(!workspaceText.includes(clientConfig.token) && !workspaceText.includes(device.tokenHash));
  const {ok, data} = JSON.parse(workspaceText);
  assert.equal(ok, true);
  assert.equal(data.release, '2.1');
  assert.equal(data.admin, false);
  assert.equal(data.operator.deviceId, device.id);
  assert.deepEqual(data.operator.viewIds, accountIds);
  assert.deepEqual(data.operator.controlIds, []);
  assert.deepEqual(data.operator.managedIds, []);
  const gpt = await read('/api/gpt');
  assert.equal(gpt.status, 200);
  assert.deepEqual(await gpt.json(), {connected: false, models: []});
  assert.equal((await lstat(join(installation, 'orgbravo-client', 'chatgpt', 'session.sqlite'))).mode & 0o7777, 0o600);

  const denied = await submit('/api/watch', {accountIds: [otherAccount]});
  assert.equal(denied.status, 403);
  await denied.json();
  const watch = await submit('/api/watch', {accountIds: [accountIds[0]]});
  assert.equal(watch.status, 200);
  assert.deepEqual(await watch.json(), {ok: true});
  const current = await read('/api/state');
  assert.deepEqual((await current.json()).watch, [accountIds[0]]);
  const refresh = await submit('/api/refresh', {accountIds});
  assert.equal(refresh.status, 200);
  assert.deepEqual(await refresh.json(), {ok: true});

  at = device.expiresAt;
  const expired = await read('/api/state');
  assert.equal(expired.status, 401);
  await expired.json();
  const expiredArchive = await submit('/api/archive', {day});
  assert.equal(expiredArchive.status, 401);
  await expiredArchive.json();
  await close();
  await assert.rejects(access(join(installation, 'orgbravo-client', 'simulation.sqlite')), {code: 'ENOENT'});
});
