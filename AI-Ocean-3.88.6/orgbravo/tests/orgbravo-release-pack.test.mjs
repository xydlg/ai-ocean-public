import assert from 'node:assert/strict';
import {execFile, spawn, spawnSync} from 'node:child_process';
import {createHash, createHmac, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {access, copyFile, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {createRequire} from 'node:module';
import {createServer as createUnixServer} from 'node:net';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isDeepStrictEqual, promisify} from 'node:util';
import {releaseBuild, releaseVersion} from '../src/orgbravo/version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = 'scripts/orgbravo-release-pack.mjs';
const helper = 'scripts/orgbravo-release-files.mjs';
const queryEntry = 'scripts/orgbravo-query.mjs';
const upgradeEntry = 'scripts/orgbravo-upgrade.mjs';
const decisionsEntry = 'src/orgbravo/decisions.mjs';
const addressEntry = 'src/orgbravo/desktop-address.mjs';
const inspectionEntry = 'src/orgbravo/desktop-inspection.mjs';
const inspectionFiles = [
  addressEntry,
  inspectionEntry,
  'support/oceanengine-ad-monitor-egolite-02e/scripts/premium-action-page.mjs',
  'support/oceanengine-ad-monitor-egolite-02e/scripts/premium-form-page.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/inventory-project-list.mjs',
  'support/oceanengine-ad-monitor-egolite/scripts/target-task-drawer.mjs',
];
const importEntry = 'scripts/orgbravo-import.mjs';
const importCommand = '导入企业乙设备.command';
const desktopCommands = ['打开投放看板.command', importCommand];
const validation = 'src/orgbravo/client-validation.mjs';
const serviceSample = 'deploy/orgbravo-v2/ai-ocean-orgbravo-v2.service.d/10-orgbravo.conf.example';
const moduleAt = (path, file) => import(pathToFileURL(join(path, file)));

async function localWriter(server, now) {
  const {createLoopbackWriter} = await moduleAt(server, 'src/orgbravo/writer.mjs');
  const {orgbravoAppId: appId} = await moduleAt(server, 'src/orgbravo/spi-protocol.mjs');
  return createLoopbackWriter({appId, socketPath: join(server, 'test.sock'), port: 1, now});
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const modules = (folder, names) => names.split(' ').map(name => 'src/' + folder + '/' + name + '.mjs');
const archiveModule = 'src/orgbravo/archive.mjs';
const awemeWatch = 'src/orgbravo/aweme-watch.mjs';
const centerTime = 'src/orgbravo/center-time.mjs';
const costBasisModule = 'src/orgbravo/cost-basis.mjs';
const archiveAssets = ['src/orgbravo/web/archive.css', 'src/orgbravo/web/archive.js'];
const learningAssets = ['learning.css', 'learning.js', 'experiment-view.js'];
const learningWebFiles = learningAssets.map(file => 'src/orgbravo/web/' + file);
const sharedLearning = modules('orgbravo',
  'experience-reader expert-scope learning-operator-windows learning-patterns learning-policy operator-reader operator-sequence-reader');
const centerKnowledge = modules('orgbravo',
  'experience-actions experience-catalog experience-library experience-patterns experience-review experience-validation expert-catalog ' +
  'knowledge-access knowledge-activity knowledge-center knowledge-directory knowledge-mirror knowledge-recheck knowledge-rooms ' +
  'operator-barriers operator-catalog operator-closing operator-episodes operator-lessons operator-ownership ' +
  'operator-results operator-sequences operator-strategies');
const learningModules = modules('orgbravo',
  'expert-audit expert-call expert-reference expert-use ' +
  'knowledge-backup knowledge-sync learning learning-cards learning-decisions learning-evaluation ' +
  'learning-evidence learning-experiment learning-lifecycle learning-model learning-operators learning-replay learning-review ' +
  'learning-session-cache learning-store ' +
  'operator-model operator-scene');
const learningFiles = [...learningModules, ...learningWebFiles];
const mainAssets = ['style.css', 'app.js', 'insights.js', 'insights.css', 'desk.js', 'desk.css', 'archive.js', 'archive.css',
  'directory-coverage.mjs', 'strategy.css', 'strategy.js'];
const workspaceAssets = ['workspace', 'inbox', 'maintenance', 'preferences', 'roster', 'safety', 'selection', 'team']
  .flatMap(name => [name + '.css', name + '.js']);
const retiredAssets = ['simulation.css', 'simulation.js'];
const retiredFiles = [...modules('orgbravo', 'simulation simulation-policy simulation-store'),
  ...retiredAssets.map(file => 'src/orgbravo/web/' + file)];
const creationAssets = ['creation.css', 'creation.js'];
const desktopWorkspace = [upgradeEntry,
  'scripts/orgbravo-mcp.mjs',
  'skills/orgbravo-experience/SKILL.md',
  'src/orgbravo/agent-query.mjs',
  'src/orgbravo/agent-stdio.mjs',
  ...modules('orgbravo', 'client-workspace desktop-recovery preferences room-managed room-plan'),
  ...modules('orgbravo', 'creation-client creation-client-policy creation-client-store'),
  ...[...workspaceAssets, ...creationAssets].map(file => 'src/orgbravo/web/' + file)];
const creationCenter = [
  ...modules('orgbravo', 'creation-center creation-center-store creation-driver creation-driver-standard creation-driver-config creation-driver-marketing'),
  ...modules('simple', 'closed-ad-book closed-ad-platform learned-ad-templates marketing-batch-preview marketing-source-preview standard-ad-driver standard-ad-driver-worker'),
  ...modules('marketing', 'identifiers'),
];
const scopedHashes = new Map([
  ['src/observation/company-classification.mjs', '549f81f1dcde8a91bcd5140f50e65f1aa81f9a850c51ecfc8c3946ab71fc0460'],
  ['src/simple/closed-ad-book.mjs', '04afd02dc4584a6b3bd8a1e83b226e7e21d7ea71fb58b3d4f5d4fd38a57d97aa'],
  ['src/simple/closed-ad-platform.mjs', '399d51589d4630aa12263303deb05676052fe42c7559880c452ef0a28e5f73f3'],
]);
const decisionHashes = new Map([
  ['src/orgbravo/decision-capture.mjs', 'e22834306dfdd11a7ac0f02c2d435884208473f94690a6c4b1faf091effa23e7'],
  ['src/orgbravo/decision-control.mjs', '4b3b122db9baf45390f534fd4c057c895a6191e64f0eb7ca4bd66d788887ecb9'],
  ['src/orgbravo/decision-effects.mjs', '16dd1eba518b4fbff7909e2413754bf3f56ccf0a4aba5bd249f43d98ac55579b'],
  ['src/orgbravo/decision-evidence.mjs', '12c3701a8a9f8d4223652ecb906e4f25e4cde6d4792e4c5d9b7fd3ccb11c6617'],
  ['src/orgbravo/decision-grade.mjs', '642b8c9f3a80cf3be0c9deac61e25dddd4cb635f4523eade53d08ba7c8add8e8'],
  ['src/orgbravo/decision-journal.mjs', 'a04e5129694052547718cdaa56a0b19a8d7e91d43706ff1754022a705bd719b8'],
  ['src/orgbravo/decision-local.mjs', 'cf23c2a34803a962e6e81faac84264b24dd4adcc6d488147d928647cef5ee400'],
  ['src/orgbravo/decision-patterns.mjs', '8f1b3ae679e189764ffcf2a3f752c309d37aa358e3481ed32e4024171ae9f7e6'],
  ['src/orgbravo/decision-phases.mjs', '46e62bd7121513ebf29c23867d3f30f1459cf59f0be566ed016a41be2717e8e2'],
  ['src/orgbravo/decision-steps.mjs', '071f846bbc49e303903a4982ed4def7f0933af7cab3d53330c7f048579fef3d0'],
  ['src/orgbravo/decision-summary.mjs', '2a8437ce701f1d7231f71d505b58ec13e22c209aacd349a7ccd02caf2711158d'],
]);
const centerWorkspace = modules('orgbravo',
  'recovery risk no-order-risk roster roster-store safety safety-common safety-objects safety-room safety-stop safety-store selection settlement team team-policy workspace');
const growthShared = modules('orgbravo', 'growth-authorization growth-risk receipt-state strategy-signals strategy-windows control-capacity request-trace');
const learningShared = modules('orgbravo', 'center-order-delay experiment-stats experiment-stats-interval');
const center = [
  ...growthShared, ...learningShared,
  ...modules('orgbravo', 'center-ad-samples center-coverage cold-trial cold-trial-policy experiment-center growth-checks safety-execution safety-guard'),
  'src/orgbravo/agent-center.mjs',
  'src/orgbravo/agent-event.mjs',
  'src/orgbravo/agent-insights.mjs',
  'src/orgbravo/agent-outcome.mjs',
  'src/orgbravo/agent-store.mjs',
  ...modules('distribution', 'orders'),
  ...modules('observation', 'api-accounts api-daily company-classification'),
  ...modules('runtime', 'private-db transaction'),
  ...modules('simple', 'anchor-orders-source today-live-rooms-time'),
  archiveModule,
  ...modules('orgbravo', 'business-directory center-version decision-context decision-holds discovery project-policy project-reads project-runtime selection-control'),
  ...decisionHashes.keys(),
  ...modules('orgbravo', 'center center-activity center-activity-store center-capacity center-reports center-rooms center-selection center-store control control-evidence control-store'),
  costBasisModule,
  'src/orgbravo/directory-coverage.mjs',
  ...centerKnowledge,
  ...sharedLearning,
  ...modules('orgbravo', 'ocean ocean-candidates ocean-data ocean-detail-cache ocean-detail ocean-live ocean-logs ocean-throttle ocean-transport'),
  ...modules('orgbravo', 'managed-amounts managed-experience managed-limits managed-observation managed-settings operations operations-evidence operations-leases operations-observation operations-receipts'),
  ...centerWorkspace,
  ...modules('orgbravo', 'server server-config server-orders spi spi-protocol spi-store timeline version'),
];
const deviceEntry = 'scripts/orgbravo-device.mjs';
const restoreEntry = 'scripts/orgbravo-restore.mjs';
const stateVerifier = 'deploy/orgbravo-v2/ops/verify-state.py';
const admin = [deviceEntry, restoreEntry, 'scripts/orgbravo-spi.mjs',
  ...modules('orgbravo', 'admin-files device-admin maintenance maintenance-backup spi-admin')];
const deploy = [
  'deploy/orgbravo-v2/ai-ocean-orgbravo-v2.service',
  serviceSample,
  'deploy/orgbravo-v2/config.json.example',
  'deploy/orgbravo-v2/nginx-location.conf.example',
  stateVerifier,
  ...admin,
  ...creationCenter,
  'src/orgbravo/ocean-core.mjs',
  'src/orgbravo/operations-gateway.mjs',
  'src/orgbravo/writer.mjs',
];
const demoSource = '体验企业乙2.0.command';
const demoCommand = `体验企业乙${releaseVersion}.command`;
const clientFiles = [
  ...modules('orgbravo', 'experiment-blind experiment-similar learning-funnel learning-target learning-target-window'),
  'src/orgbravo/web/strategy.css', 'src/orgbravo/web/strategy.js',
  'src/orgbravo/agent-client.mjs',
  'src/orgbravo/agent-desktop.mjs',
  'src/orgbravo/agent-outbox.mjs',
  ...modules('dashboard', 'chatgpt chatgpt-protocol'),
  awemeWatch,
  centerTime,
  ...modules('orgbravo', 'advice client client-analysis client-analysis-detail client-center client-config room-modes update-idle'),
  'src/orgbravo/web/app.js',
  ...archiveAssets,
  'src/orgbravo/web/desk.css',
  'src/orgbravo/web/desk.js',
  'src/orgbravo/web/index.html',
  'src/orgbravo/web/insights.css',
  'src/orgbravo/web/insights.js',
  ...learningFiles,
  'src/orgbravo/web/style.css',
];
const demo = [...clientFiles, demoCommand, 'scripts/orgbravo-demo-data.mjs', 'scripts/orgbravo-demo.mjs'];
const desktop = [
  ...growthShared, ...learningShared, ...modules('orgbravo', 'strategy-choices strategy-plan'),
  ...clientFiles, ...sharedLearning, ...desktopWorkspace, ...inspectionFiles,
  importEntry, queryEntry, 'scripts/orgbravo-release-launch.mjs', 'scripts/orgbravo-restore-knowledge.mjs',
  validation, decisionsEntry, costBasisModule,
  ...modules('dashboard', 'dashboard-owner'),
  ...modules('observation', 'api-daily'),
  ...modules('runtime', 'private-db transaction local-channel'),
  ...modules('simple', 'today-live-rooms-time'),
  ...modules('orgbravo', 'agent-event directory-coverage version control-evidence control-queue desk-ops ' +
    'desktop-browser desktop-browser-worker managed managed-limits managed-observation managed-policy operations-evidence personal'),
  ...['project-readback', 'report-file', 'workspace-name', 'workspace-retirement', 'workspace-store',
    'zhiqing-controls', 'zhiqing-ego', 'zhiqing-tables'].map(name => 'support/oceanengine-ad-monitor-egolite/scripts/' + name + '.mjs'),
];

async function workspace(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'td-pack-')));
  const cleanup = [() => rm(path, {recursive: true, force: true})];
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) {
      try { await close(); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, '未能清理打包测试资源');
  });
  return {path, cleanup};
}

function runOptions(cwd) {
  return {cwd, env: {HOME: cwd, CODEX_HOME: cwd, TMPDIR: cwd}, encoding: 'utf8', timeout: 10_000};
}

function run(cwd, args) {
  return spawnSync(process.execPath, args, runOptions(cwd));
}

function pack(directory, out, source) {
  const result = run(directory, [join(source, entry), '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout;
}

async function inventory(directory) {
  const entries = new Map();
  async function visit(relative) {
    const path = join(directory, relative);
    const stat = await lstat(path);
    assert.equal(stat.uid, process.getuid(), relative);
    if (stat.isDirectory()) {
      assert.equal(stat.mode & 0o7777, 0o700, relative);
      const names = await readdir(path);
      assert.ok(names.length, relative);
      for (const name of names.sort()) await visit(join(relative, name));
      return;
    }
    assert.ok(stat.isFile(), relative);
    assert.equal(stat.nlink, 1, relative);
    assert.equal(stat.mode & 0o7777, relative.endsWith('.command') ? 0o700 : 0o600, relative);
    entries.set(relative, digest(await readFile(path)));
  }
  await visit('');
  return entries;
}

test('通用打包只接受新目录，拒绝签发参数、重复选项、链接和已有文件', async t => {
  const {path} = await workspace(t);
  const script = join(root, entry);
  const help = run(path, [script, '--help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes(`生成企业乙 ${releaseVersion} 的 Center、Desktop、Demo`));
  for (const value of ['--out', 'Center', 'Desktop', 'Demo', '巨量官方 API', '开关、预算和出价']) assert.ok(help.stdout.includes(value));
  const existing = join(path, 'existing');
  const output = join(path, 'out');
  await writeFile(existing, '保留', {mode: 0o600, flag: 'wx'});
  for (const args of [[], ['--out'], ['--out', ' '], ['--out', 'out\nx'], ['--out', 'out', '--help'],
    ['--out', 'out', '--device', 'synthetic'], ['--out', 'out', '--out', 'other'], ['--out', 'missing/out'],
    ['--out', path], ['--out', existing]]) {
    const result = run(path, [script, ...args]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.deepEqual(await readdir(path), ['existing']);
  }
  await symlink(existing, output);
  assert.equal(run(path, [script, '--out', output]).status, 1);
  assert.ok((await lstat(output)).isSymbolicLink());
  assert.equal(await readFile(existing, 'utf8'), '保留');
});

test('两个进程并发打包到同一路径时只有一个进程写入，结果与单独打包逐文件一致', async t => {
  const {path} = await workspace(t);
  const execute = promisify(execFile);
  const attempt = () => execute(process.execPath, [join(root, entry), '--out', 'out'], runOptions(path));
  const results = await Promise.allSettled([attempt(), attempt()]);
  assert.deepEqual(results.map(row => row.status).sort(), ['fulfilled', 'rejected']);
  const failure = results.find(row => row.status === 'rejected').reason;
  assert.equal(failure.code, 1);
  assert.match(failure.stderr, /输出路径已存在/u);
  const expected = pack(path, 'reference', root);
  assert.equal(results.find(row => row.status === 'fulfilled').value.stdout, expected);
  assert.deepEqual(await inventory(join(path, 'out')), await inventory(join(path, 'reference')));
});

test('离线全量入口按文件发现 Python 和 Node 用例，混合目录两类都运行', () => {
  const options = runOptions(root);
  options.env.PATH = process.env.PATH;
  const result = spawnSync('python3', ['-ISB', '-c', `
from pathlib import Path
from runpy import run_path
root = Path.cwd()
plans = run_path("scripts/test-offline.py")["plans"]
commands = [args for _, args in plans(root, "all", [], 1)]
python = [Path(args[-3]) for args in commands if args[0] == "python3"]
node = [Path(arg) for args in commands if args[0] == "node" for arg in args if arg.endswith(".test.mjs")]
for suite in python:
    assert any(p.is_file() for p in suite.rglob("test_*.py")), suite
for group in ("skills", "support"):
    for tests in Path(group).glob("*/tests"):
        if any(p.is_file() for p in tests.rglob("test_*.py")):
            assert python.count(tests) == 1, tests
        for path in tests.glob("*.test.mjs"):
            assert node.count(path) == 1, path
`], options);
  assert.equal(result.status, 0, result.stderr);
});

test('离线沙箱只复制指定命令、网关生成器、备份校验器和中心服务样例，拒绝父目录链接和样例文件链接', async t => {
  const {path} = await workspace(t);
  const script = 'scripts/test-offline.py';
  const source = join(path, 'checkout');
  await mkdir(join(source, 'scripts'), {recursive: true});
  await copyFile(join(root, script), join(source, script));
  const example = join(source, serviceSample);
  await mkdir(dirname(example), {recursive: true});
  await mkdir(dirname(join(source, stateVerifier)), {recursive: true});
  for (const file of deploy.filter(name => name.startsWith('deploy/'))) {
    await writeFile(join(source, file), '合成样例', {flag: 'wx'});
  }
  const gateway = 'deploy/orgbravo-v2/ops/render-gateway.py';
  await copyFile(join(root, gateway), join(source, gateway));
  await writeFile(join(source, dirname(gateway), 'other.py'), '仅供隔离测试', {flag: 'wx'});
  const other = join(dirname(example), '10-orgbravo.conf');
  await writeFile(other, '仅供隔离测试', {flag: 'wx'});
  await writeFile(join(source, '历史副本.command'), '仅供隔离测试', {flag: 'wx', mode: 0o700});
  const copy = destination => {
    const options = runOptions(source);
    options.env.PATH = process.env.PATH;
    return spawnSync('python3', ['-ISB', '-c', `
from pathlib import Path
from runpy import run_path
from sys import argv
job = run_path(argv[1])
for tree in job['SOURCE_TREES']:
    Path(tree).mkdir(parents=True, exist_ok=True)
for file in (*job['ENTRY_POINTS'], 'install.py'):
    Path(file).touch(mode=0o700)
job['copy_sources'](Path(argv[2]))
`, script, join(path, destination)], options);
  };
  const result = copy('valid');
  assert.equal(result.status, 0, result.stderr);
  const entries = (await readdir(join(path, 'valid'))).filter(name => name.endsWith('.command'));
  assert.deepEqual(entries.sort(), ['打开投放看板.command', '体验企业乙2.0.command', '导入企业乙设备.command'].sort());
  assert.equal((await lstat(join(path, 'valid', '导入企业乙设备.command'))).mode & 0o7777, 0o700);
  const copied = join(path, 'valid', serviceSample);
  assert.deepEqual(await readdir(dirname(copied)), ['10-orgbravo.conf.example']);
  assert.equal(await readFile(copied, 'utf8'), '合成样例');
  assert.deepEqual((await readdir(join(path, 'valid', dirname(gateway)))).sort(), ['render-gateway.py', 'verify-state.py']);
  assert.equal(await readFile(join(path, 'valid', stateVerifier), 'utf8'), '合成样例');
  assert.deepEqual(await readFile(join(path, 'valid', gateway)), await readFile(join(root, gateway)));
  const otherDirectory = join(path, 'outside');
  await rename(dirname(example), otherDirectory);
  await symlink(otherDirectory, dirname(example));
  const linkedDirectory = copy('directory');
  assert.equal(linkedDirectory.status, 1);
  assert.match(linkedDirectory.stderr, /企业乙部署样例目录必须是普通目录/u);
  await assert.rejects(access(join(path, 'directory', serviceSample)), {code: 'ENOENT'});
  await unlink(dirname(example));
  await rename(otherDirectory, dirname(example));
  for (const createLink of [symlink, link]) {
    await unlink(example);
    await createLink(other, example);
    const refused = copy(createLink.name);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /企业乙部署样例必须是普通文件/u);
    await assert.rejects(access(join(path, createLink.name, serviceSample)), {code: 'ENOENT'});
  }
});

test('网关验收工具只对指定测试可见，拒绝相对路径、链接、非执行文件和脚本', async t => {
  const {path} = await workspace(t);
  if (process.env.OCEANENGINE_TEST_PROJECT_DIR) assert.equal(process.env.NGINX_BIN, undefined);
  const options = runOptions(path);
  options.env.PATH = process.env.PATH;
  const script = join(root, 'scripts/test-offline.py');
  const reject = (candidate, reason) => {
    const result = spawnSync('python3', ['-ISB', '-c', `
from pathlib import Path
from runpy import run_path
from sys import argv
run_path(argv[1])['stage_nginx'](argv[2], Path.cwd(), [], {})
`, script, candidate], options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
  };
  const executable = join(path, 'nginx');
  const folder = join(path, 'other');
  const alias = join(folder, 'nginx');
  await mkdir(folder);
  await writeFile(executable, '合成文件', {mode: 0o600, flag: 'wx'});
  reject(executable, /NGINX_BIN 须指向/u);
  await unlink(executable);
  await writeFile(executable, '#!/bin/sh\nexit 1\n', {mode: 0o700, flag: 'wx'});
  reject('nginx', /NGINX_BIN 须指向/u);
  reject(executable, /macOS 二进制文件/u);
  await symlink(executable, alias);
  reject(alias, /NGINX_BIN 须指向/u);
  await unlink(alias);
  await link(executable, alias);
  reject(alias, /文件类型、权限、所有者或大小无效/u);
  await assert.rejects(access(join(path, 'bin')), {code: 'ENOENT'});
});

async function checkIssuedDevice(path, serverRoot, issued) {
  const config = join(path, 'config.json');
  const contents = JSON.stringify({directory: join(path, 'data'), port: 32123, devices: [],
    collectionAccountIds: ['999000000000000001']});
  await writeFile(config, contents, {flag: 'wx', mode: 0o600});
  const args = [deviceEntry, 'check', 'add', '--config', config, '--device-file'];
  const check = run(serverRoot, [...args, join(issued, 'device.json')]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /^新增只读设备，校验通过，变更后共 1 台设备。\n$/u);
  const rejected = run(serverRoot, [...args, join(issued, 'client.json')]);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  assert.equal(rejected.stderr, '新增设备只接受签发的只读设备记录。\n');
  assert.ok(await readFile(config, 'utf8') === contents);
}

async function checkProjectAddress(base) {
  const {projectListAddress, matchesDatedProjectList} = await moduleAt(base, addressEntry);
  const {beijingDay} = await moduleAt(base, 'src/simple/today-live-rooms-time.mjs');
  const {matchesProjectList} = await moduleAt(base, 'support/oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs');
  const boundary = Date.parse('2026-12-11T10:00:00-06:00');
  assert.equal(beijingDay(boundary - 1), '2026-12-11');
  assert.equal(beijingDay(boundary), '2026-12-12');
  const accountId = '99910200000000000123456789012345';
  const now = Date.now();
  const day = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10);
  const yesterday = beijingDay(now - 86_400_000);
  assert.equal(beijingDay(now), day);
  const address = projectListAddress(accountId, day);
  const date = '%2522' + day + '%2522';
  assert.equal(address, 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=' + accountId +
    '&filter=%7B%7D&st=' + date + '&et=' + date);
  const params = new URL(address).searchParams;
  for (const key of ['st', 'et']) assert.deepEqual(params.getAll(key), ['%22' + day + '%22']);
  assert.equal(matchesProjectList(address, accountId, true, day), true);
  assert.equal(matchesProjectList(address, accountId, true, yesterday), false);
  assert.equal(matchesDatedProjectList(address, accountId, day), true);
  for (const wrong of [address.split('&st=')[0], address.split('&et=')[0], address.replaceAll(day, yesterday),
    address.replaceAll('%2522', '%22'), address.replace(accountId, '1'), address + '&st=' + date]) {
    assert.equal(matchesDatedProjectList(wrong, accountId, day), false);
  }
  for (const args of [[accountId, yesterday], [accountId + '1', day], [Number(accountId), day],
    [accountId, day, 'https://example.invalid/']]) assert.throws(() => projectListAddress(...args), TypeError);
}

async function checkDeviceImport(path, desktop, issued) {
  const source = join(issued, 'client.json');
  const original = await readFile(source);
  const {token, centerUrl} = JSON.parse(original);
  const other = join(path, 'client.json');
  const otherToken = randomBytes(32).toString('base64url');
  await writeFile(other, JSON.stringify({centerUrl, token: otherToken}), {flag: 'wx', mode: 0o600});
  const launcher = await readFile(join(desktop, importCommand), 'utf8');
  assert.ok(launcher.includes(importEntry) && launcher.includes('--config'));
  for (const base of [desktop, join(issued, 'client')]) {
    const home = await mkdtemp(join(path, '临时用户 '));
    const install = (file, status) => {
      const result = run(home, [join(base, importEntry), '--config', file]);
      const output = result.stdout + result.stderr;
      assert.ok(!output.includes(token) && !output.includes(otherToken));
      assert.equal(result.status, status);
      if (!status) {
        assert.equal(result.stderr, '');
        assert.match(result.stdout, /打开投放看板\.command/u);
      }
    };
    install(source, 0);
    const directory = join(home, '.local/share/ai-ocean-public/2.0');
    assert.equal((await lstat(directory)).mode & 0o7777, 0o700);
    assert.deepEqual(await readdir(directory), ['client.json']);
    const destination = join(directory, 'client.json');
    const info = await lstat(destination);
    assert.ok(info.isFile() && info.nlink === 1 && info.uid === process.getuid());
    assert.equal(info.mode & 0o7777, 0o600);
    install(source, 0);
    install(other, 1);
    const after = await lstat(destination);
    assert.equal(after.ino, info.ino);
    assert.equal(after.ctimeMs, info.ctimeMs);
    assert.deepEqual(await readdir(directory), ['client.json']);
    const stored = JSON.parse(await readFile(destination, 'utf8'));
    assert.deepEqual(Object.keys(stored).sort(), ['centerUrl', 'token']);
    assert.ok(stored.centerUrl === centerUrl && stored.token === token);
  }
  assert.ok(original.equals(await readFile(source)));
}

const elapsedSince = start => start === undefined ? 0 : Math.floor(performance.now() - start);

async function checkCostBasis(output, issued) {
  const center = join(output, 'Center');
  const desktop = join(output, 'Desktop');
  const demo = join(output, 'Demo');
  const {startOrgbravoDemo} = await moduleAt(demo, 'scripts/orgbravo-demo.mjs');
  const now = Date.parse('2026-12-10T12:00:00+08:00');
  let started;
  const service = await startOrgbravoDemo({now: () => now + elapsedSince(started)});
  started = performance.now();
  try {
    const state = await api(service.url, '/api/state', null, 200);
    const room = state.rooms.find(row => row.status === 'LIVING');
    assert.equal(room.spendByAccount.length, 2);
    const expected = {firstAt: now, through: now, spendFen: 106_022, orderCount: 29, unmatchedSpendFen: 0};
    assert.deepEqual(room.costBasis, expected);
    for (const base of [center, desktop, demo, join(issued, 'client')]) {
      const {validatedCostBasis, comparableCostBasis} = await moduleAt(base, costBasisModule);
      if (base !== center) {
        const analysis = await moduleAt(base, 'src/orgbravo/client-analysis.mjs');
        assert.equal(analysis.validatedCostBasis, comparableCostBasis);
      }
      const covered = {...room, spendScope: 'selectedAccounts', orderScope: 'anchorRoom', spendCoverage: 'confirmed'};
      assert.deepEqual(comparableCostBasis(covered, now), expected);
      for (const change of [{spendCoverage: 'incomplete'}, {spendCoverage: 'unknown'}, {pendingInterference: true},
        {orderScope: 'ad'}, {overlap: true}]) assert.equal(comparableCostBasis({...covered, ...change}, now), null);
      assert.deepEqual(validatedCostBasis(room, now), expected);
      assert.equal(validatedCostBasis({...room, costBasis: null}, now), null);
      assert.equal(validatedCostBasis({...room, spendByAccount: room.spendByAccount.slice(1)}, now), null);
    }
  } finally {
    await service.close();
  }
}

test('三个目录按独立文件清单生成，签发和通用桌面代码一致，重复打包摘要一致', async t => {
  const {path} = await workspace(t);
  const output = join(path, `企业乙 ${releaseVersion}`);
  const first = pack(path, `企业乙 ${releaseVersion}`, root);
  assert.deepEqual((await readdir(output)).sort(), ['Center', 'Demo', 'Desktop']);
  for (const [folder, script] of [['Center', 'src/orgbravo/server.mjs'], ['Demo', 'src/orgbravo/server.mjs'],
    ['Desktop', 'scripts/orgbravo-release-launch.mjs']]) {
    const version = run(join(output, folder), [script, '--version']);
    assert.equal(version.status, 0, version.stderr);
    assert.deepEqual(JSON.parse(version.stdout), {version: releaseVersion, build: releaseBuild, protocol: '2.0'});
  }
  assert.equal(run(join(output, 'Center'), ['src/orgbravo/server.mjs', '--version', '--config']).status, 1);
  assert.equal((await lstat(output)).mode & 0o7777, 0o700);
  const issued = join(path, 'signed');
  const result = run(path, [join(root, 'scripts/orgbravo-release.mjs'), '--device', 'test-device', '--accounts', '999000000000000001',
    '--center', 'https://center.example.invalid/orgbravo/v2/', '--expires', new Date(Date.now() + 3_600_000).toISOString(), '--out', issued]);
  assert.equal(result.status, 0);
  await checkIssuedDevice(path, join(output, 'Center'), issued);
  await checkDeviceImport(path, join(output, 'Desktop'), issued);
  await checkCostBasis(output, issued);
  for (const base of [join(output, 'Desktop'), join(issued, 'client')]) {
    await checkProjectAddress(base);
    const {createDeskOperations} = await moduleAt(base, 'src/orgbravo/desk-ops.mjs');
    assert.equal(typeof createDeskOperations, 'function');
  }
  const signed = await inventory(join(issued, 'client'));
  assert.deepEqual([...signed.keys()].sort(), desktop.toSorted());
  assert.ok(signed.has(importEntry));
  for (const file of desktopCommands) assert.equal(signed.has(file), false, file);
  assert.ok(signed.has(queryEntry));
  assert.ok(signed.has(decisionsEntry));
  for (const file of desktopWorkspace) assert.ok(signed.has(file), file);
  for (const file of retiredFiles) assert.equal(signed.has(file), false, file);
  assert.ok(signed.has(costBasisModule));
  assert.equal(signed.has(archiveModule), false);
  for (const file of [awemeWatch, centerTime, ...archiveAssets, ...sharedLearning, ...learningFiles]) assert.ok(signed.has(file), file);
  for (const file of centerKnowledge) assert.equal(signed.has(file), false, file);
  for (const base of [join(output, 'Desktop'), join(output, 'Demo'), join(issued, 'client')]) {
    for (const file of [awemeWatch, ...sharedLearning, ...learningModules]) await moduleAt(base, file);
  }
  for (const base of [join(output, 'Center'), join(output, 'Demo')]) {
    for (const file of [...sharedLearning, ...centerKnowledge]) await moduleAt(base, file);
  }
  for (const file of inspectionFiles) assert.ok(signed.has(file), file);
  for (const file of admin) assert.equal(signed.has(file), false, file);
  const expected = {Center: [...center, ...deploy], Desktop: [...desktop, ...desktopCommands], Demo: [...center, ...demo]};
  const source = join(path, 'checkout');
  const paths = new Set([entry, helper]);
  for (const [name, files] of Object.entries(expected)) {
    const actual = await inventory(join(output, name));
    assert.ok(actual.has(costBasisModule), name);
    for (const file of sharedLearning) assert.ok(actual.has(file), name + ' ' + file);
    assert.equal(actual.has(archiveModule), name === 'Center' || name === 'Demo', archiveModule);
    for (const file of [awemeWatch, centerTime, ...archiveAssets, ...learningFiles]) {
      assert.equal(actual.has(file), name === 'Desktop' || name === 'Demo', file);
    }
    for (const file of [importEntry, ...desktopCommands]) assert.equal(actual.has(file), name === 'Desktop', file);
    assert.equal(actual.has(queryEntry), name === 'Desktop');
    assert.equal(actual.has(decisionsEntry), name === 'Desktop');
    for (const file of desktopWorkspace) assert.equal(actual.has(file), name === 'Desktop', file);
    for (const file of creationCenter) assert.equal(actual.has(file), name === 'Center', file);
    for (const file of [...centerWorkspace, ...centerKnowledge]) assert.equal(actual.has(file), name === 'Center' || name === 'Demo', file);
    for (const file of inspectionFiles) assert.equal(actual.has(file), name === 'Desktop', file);
    for (const file of admin) assert.equal(actual.has(file), name === 'Center', file);
    assert.equal(actual.has(stateVerifier), name === 'Center');
    assert.equal(actual.has('src/orgbravo/ocean-core.mjs'), name === 'Center');
    assert.equal(actual.has('src/orgbravo/operations-gateway.mjs'), name === 'Center');
    assert.equal(actual.has('src/orgbravo/project-reads.mjs'), name !== 'Desktop');
    assert.equal(actual.has('src/orgbravo/discovery.mjs'), name !== 'Desktop');
    assert.equal(actual.has('src/orgbravo/writer.mjs'), name === 'Center');
    assert.equal(actual.has('scripts/orgbravo-mac-session.mjs'), false);
    assert.equal(actual.has(demoCommand), name === 'Demo');
    assert.equal(actual.has(demoSource), false);
    assert.deepEqual([...actual.keys()].sort(), files.sort());
    const manifest = [];
    for (const file of files) {
      const input = file === demoCommand ? demoSource : file;
      if (input !== validation) paths.add(input);
      const hash = name === 'Desktop' && !desktopCommands.includes(file) ? signed.get(file) :
        scopedHashes.get(file) ?? decisionHashes.get(file) ?? digest(await readFile(join(root, input)));
      assert.equal(actual.get(file), hash, file);
      manifest.push(file + '\0' + hash + '\n');
    }
    assert.ok(first.includes(name + '  ' + files.length + ' 个文件  SHA-256 ' + digest(manifest.join(''))));
  }
  for (const relative of paths) {
    const target = join(source, relative);
    await mkdir(dirname(target), {recursive: true});
    await copyFile(join(root, relative), target);
  }
  for (const extra of [demoCommand, ...retiredFiles, '.env', 'client.json', 'device.json', 'id.pem', 'deploy/orgbravo-v2/config.json',
    'src/orgbravo/creation.json', 'src/orgbravo/creation.sqlite', 'src/simple/closed-ad-platform.json',
    'src/simple/closed-ad-relay.mjs', 'src/dashboard/company-accounts.mjs', 'src/orgbravo/creation-driver.local.mjs',
    'scripts/orgbravo-mac-session.mjs', 'scripts/orgbravo-restore.local.mjs', 'scripts/orgbravo-upgrade.dev.mjs',
    'src/orgbravo/roster-private.mjs', 'src/orgbravo/team.json', 'src/orgbravo/maintenance.local.mjs',
    'src/orgbravo/orgbravo-v2.sqlite', 'src/orgbravo/simulation.sqlite', 'src/orgbravo/web/workspace.dev.js',
    'src/orgbravo/web/roster.csv', 'src/orgbravo/web/profile.json', 'src/orgbravo/web/private.png',
    'deploy/orgbravo-v2/device.json', 'deploy/orgbravo-v2/signing.key', 'scripts/orgbravo-device.backup.mjs',
    'src/orgbravo/inspection.mjs', 'support/oceanengine-ad-monitor-egolite/scripts/funnel-columns.mjs',
    'src/orgbravo/archive.sqlite', 'src/orgbravo/web/archive.backup.js',
    'src/orgbravo/learning.sqlite', 'src/orgbravo/learning.sqlite-wal', 'src/orgbravo/learning-private.mjs',
    'src/orgbravo/expert-audit.json', 'src/orgbravo/expert-catalog.json',
    'src/orgbravo/knowledge-backup.sqlite', 'src/orgbravo/knowledge-mirror.sqlite',
    'src/orgbravo/web/learning.backup.js', 'src/orgbravo/web/learning.dev.css',
    'deploy/orgbravo-v2/ai-ocean-orgbravo-v2.service.d/10-orgbravo.conf', 'deploy/orgbravo-v2/orders.token',
    'src/orgbravo/server.backup.mjs', 'src/orgbravo/web/session.sqlite', 'src/orgbravo/old.js', 'src/orgbravo/.DS_Store']) {
    await writeFile(join(source, extra), '隔离的附加内容', {flag: 'wx', mode: 0o600});
  }
  const next = join(path, 'second');
  assert.equal(pack(path, next, source), first);
  const files = await inventory(output);
  assert.deepEqual(await inventory(next), files);
  assert.equal(run(path, [join(source, entry), '--out', output]).status, 1);
  assert.deepEqual(await inventory(output), files);

  const outside = join(source, 'id.pem');
  const rejected = join(path, 'rejected');
  const overrides = dirname(join(source, serviceSample));
  const alternate = join(path, 'alternate');
  await rename(overrides, alternate);
  await symlink(alternate, overrides);
  const throughLink = run(path, [join(source, entry), '--out', rejected]);
  assert.equal(throughLink.status, 1);
  assert.ok(throughLink.stderr.includes(serviceSample));
  await assert.rejects(access(rejected), {code: 'ENOENT'});
  await unlink(overrides);
  await rename(alternate, overrides);
  for (const [relative, createLink] of [['src/orgbravo/writer.mjs', link], ['src/orgbravo/desktop-browser-worker.mjs', symlink],
    [restoreEntry, symlink], [upgradeEntry, link], ['src/orgbravo/maintenance-backup.mjs', link],
    ['src/orgbravo/desktop-recovery.mjs', symlink], ['src/orgbravo/safety-objects.mjs', link],
    ['src/orgbravo/settlement.mjs', symlink], ['src/orgbravo/safety-stop.mjs', link], ['src/orgbravo/team-policy.mjs', symlink],
    ['src/orgbravo/client-workspace.mjs', link], ['src/orgbravo/managed.mjs', symlink],
    ['src/orgbravo/room-managed.mjs', link], ['src/orgbravo/room-plan.mjs', symlink],
    ['src/orgbravo/safety-room.mjs', symlink],
    ['src/orgbravo/project-reads.mjs', link], ['src/orgbravo/operations-gateway.mjs', symlink],
    ['src/orgbravo/version.mjs', symlink], ['src/orgbravo/version.mjs', link],
    ['src/orgbravo/creation-center.mjs', link], ['src/orgbravo/creation-driver.mjs', symlink],
    ['src/orgbravo/selection.mjs', link], ['src/orgbravo/center-selection.mjs', symlink],
    [awemeWatch, symlink], ['src/orgbravo/advice.mjs', symlink], ['src/orgbravo/room-modes.mjs', link],
    ...[...learningModules, ...centerKnowledge, ...sharedLearning].map((file, index) => [file, index % 2 ? link : symlink]),
    ['src/orgbravo/web/learning.css', symlink], ['src/orgbravo/web/learning.js', link],
    ['src/orgbravo/web/creation.css', symlink], ['src/simple/closed-ad-platform.mjs', link],
    ['src/orgbravo/web/workspace.css', link], ['src/orgbravo/web/maintenance.js', symlink],
    ['src/orgbravo/operations-leases.mjs', symlink], ['src/orgbravo/personal.mjs', link], ['src/orgbravo/timeline.mjs', symlink],
    [serviceSample, link], [queryEntry, link], [decisionsEntry, symlink], [costBasisModule, link],
    [importEntry, symlink], [importCommand, link], [addressEntry, link],
    [archiveModule, symlink], [centerTime, symlink], ['src/orgbravo/web/archive.css', link], ['src/orgbravo/web/archive.js', symlink],
    [inspectionEntry, symlink], ['support/oceanengine-ad-monitor-egolite-02e/scripts/premium-action-page.mjs', link],
    [deviceEntry, symlink], ['src/orgbravo/device-admin.mjs', link], ['src/orgbravo/admin-files.mjs', symlink],
    ['scripts/orgbravo-spi.mjs', symlink], ['src/orgbravo/spi-admin.mjs', link],
    ['scripts/orgbravo-demo-data.mjs', link], ['src/orgbravo/spi-protocol.mjs', symlink], ['体验企业乙2.0.command', symlink]]) {
    const target = join(source, relative);
    await unlink(target);
    await createLink(outside, target);
    const failure = run(path, [join(source, entry), '--out', rejected]);
    assert.equal(failure.status, 1);
    assert.ok(failure.stderr.includes(relative), relative);
    assert.ok(!failure.stderr.includes('隔离的附加内容'));
    await assert.rejects(access(rejected), {code: 'ENOENT'});
    await unlink(target);
    await copyFile(join(root, relative), target);
  }
  const sample = join(source, 'deploy/orgbravo-v2/config.json.example');
  const bytes = await readFile(sample);
  const template = JSON.parse(bytes);
  for (const value of [{devices: [{id: '专用设备'}]}, {spiTasks: [{id: '专用消息任务'}]}, {token: '专用令牌'},
    {collectionAccountIds: ['123']},
    {creationGrants: [{deviceId: '专用设备'}]}, {adminManagedGrants: [{deviceId: '专用设备'}]},
    {adminDeviceIds: ['专用设备']}, {stopLossAccountIds: ['999000000000000001']}, {orderTokenFile: '/专用目录/orders.token'}]) {
    await writeFile(sample, JSON.stringify({...template, ...value}));
    const failure = run(path, [join(source, entry), '--out', rejected]);
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /部署样例/u);
    assert.ok(!failure.stderr.includes('专用'));
    await assert.rejects(access(rejected), {code: 'ENOENT'});
  }
  await writeFile(sample, bytes);
  const service = join(source, 'deploy/orgbravo-v2/ai-ocean-orgbravo-v2.service');
  const unit = await readFile(service, 'utf8');
  assert.match(unit, /^After=.* oe-control-orgbravo\.service$/mu);
  assert.match(unit, /^InaccessiblePaths=.* -\/run\/oe-delivery-orgbravo\.sock /mu);
  assert.match(unit, /^InaccessiblePaths=.* -\/run\/oe-delivery-orgalpha\.sock$/mu);
  await writeFile(service, unit.replace('InaccessiblePaths=', 'InaccessiblePaths=-/run/orgalpha-extra.sock '));
  const unexpected = run(path, [join(source, entry), '--out', rejected]);
  assert.equal(unexpected.status, 1);
  assert.match(unexpected.stderr, /其他企业标识.*ai-ocean-orgbravo-v2\.service/u);
  await assert.rejects(access(rejected), {code: 'ENOENT'});
  await writeFile(service, unit);
  for (const file of [...scopedHashes.keys(), 'src/simple/standard-ad-driver-worker.mjs']) {
    const target = join(source, file);
    const pristine = await readFile(target);
    await writeFile(target, Buffer.concat([pristine, Buffer.from('\n')]));
    const failure = run(path, [join(source, entry), '--out', rejected]);
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /共用源文件已变化/u);
    assert.ok(failure.stderr.includes(file));
    await assert.rejects(access(rejected), {code: 'ENOENT'});
    await writeFile(target, pristine);
  }
  const workspaceModule = join(source, 'src/orgbravo/client-workspace.mjs');
  const original = await readFile(workspaceModule);
  const secret = randomBytes(32).toString('base64url');
  for (const [extra, reason] of [
    ["import './roster-private.mjs';", /清单外/u],
    ["export const load = () => import('./roster-private.mjs');", /清单外/u],
    ["export const load = () => require('./roster-private.mjs');", /清单外/u],
    ["export const token = '" + secret + "';", /凭据/u],
    ["export const accountId = '999102000000000001';", /长编号/u],
    ["export const company = 'orgalpha';", /其他企业/u],
    ['-----BEGIN PRIVATE KEY-----\n' + secret, /凭据/u],
    ['SQLite format 3\0' + secret, /二进制/u],
  ]) {
    await writeFile(workspaceModule, Buffer.concat([original, Buffer.from('\n' + extra)]));
    const failure = run(path, [join(source, entry), '--out', rejected]);
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, reason);
    assert.match(failure.stderr, /client-workspace\.mjs/u);
    assert.ok(!(failure.stdout + failure.stderr).includes(secret));
    await assert.rejects(access(rejected), {code: 'ENOENT'});
  }
  await writeFile(workspaceModule, original);
  const page = join(source, 'src/orgbravo/web/app.js');
  for (const length of [0, 2 * 1024 * 1024 + 1]) {
    await writeFile(page, Buffer.alloc(length, 'a'));
    const failure = run(path, [join(source, entry), '--out', rejected]);
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /app\.js/u);
    await assert.rejects(access(rejected), {code: 'ENOENT'});
  }
});

async function api(url, path, input, status) {
  const post = input === null ? {} : {
    method: 'POST', headers: {Origin: url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json'}, body: JSON.stringify(input),
  };
  const response = await fetch(url + path, {...post, redirect: 'error', signal: AbortSignal.timeout(5000)});
  const body = await response.json();
  assert.equal(response.status, status, path + ' ' + (body.error ?? ''));
  return body;
}

async function launchDesktop(path, cleanup, desktopRoot, centerUrl, token, profileId) {
  const config = join(path, 'client.json');
  const settings = {centerUrl, token, port: 0};
  if (profileId !== null) settings.profileId = profileId;
  await writeFile(config, JSON.stringify(settings), {flag: 'wx', mode: 0o600});
  const env = {...runOptions(path).env, AI_OCEAN_PUBLIC_20_CONFIG: config};
  const child = spawn(process.execPath, ['src/orgbravo/client.mjs'], {cwd: desktopRoot, env, stdio: ['ignore', 'pipe', 'pipe']});
  const ended = once(child, 'close');
  const lines = createInterface({input: child.stdout});
  let output = '';
  child.stderr.on('data', data => { output += data; });
  lines.on('line', line => { output += line; });
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    assert.deepEqual(await ended, [0, null]);
    assert.ok(!output.includes(token));
    if (profileId !== null) assert.ok(!output.includes(profileId));
  });
  const [line] = await Promise.race([
    once(lines, 'line', {signal: AbortSignal.timeout(5000)}),
    ended.then(() => { throw new Error('正式版客户端启动失败'); }),
  ]);
  const url = new RegExp(String.raw`^企业乙投放看板 ${RegExp.escape(releaseVersion)} (http://127\.0\.0\.1:\d+)$`, 'u').exec(line)?.[1];
  assert.ok(url);
  return url;
}

async function centerControl(url, token, input, status) {
  const req = request(url + '/api/control', {
    method: 'POST', agent: false, signal: AbortSignal.timeout(5000),
    headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
  });
  const reply = once(req, 'response');
  req.end(JSON.stringify(input));
  const [response] = await reply;
  let raw = '';
  for await (const chunk of response) raw += chunk;
  assert.ok(!raw.includes(token));
  assert.equal(response.statusCode, status, input.action);
  return JSON.parse(raw);
}

async function listen(server, cleanup, ...address) {
  server.listen(...address);
  await once(server, 'listening');
  cleanup.push(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
}

test('分发启动器仅复用同一设备和相同本机选项，其他服务只收到一次性身份校验', {timeout: 20_000}, async t => {
  const {path, cleanup} = await workspace(t);
  pack(path, 'out', root);
  const desktop = join(path, 'out', 'Desktop');
  const launch = join(desktop, 'scripts/orgbravo-release-launch.mjs');
  const {startClient} = await moduleAt(desktop, 'src/orgbravo/client.mjs');
  const probes = [];
  const other = createServer((req, res) => {
    probes.push({method: req.method, path: req.url, headers: req.headers});
    res.writeHead(200).end();
  });
  await listen(other, cleanup, 0, '127.0.0.1');
  const center = 'http://127.0.0.1:' + other.address().port;
  const config = {token: randomBytes(32).toString('base64url'), centerUrl: center + '/orgbravo/v2/',
    gptSource: 'orgbravo', profileId: '隔离测试编号'};
  const client = await startClient({...config, directory: join(path, 'orgbravo-client'), port: 0});
  cleanup.push(() => client.close());
  const settings = {...config, port: Number(new URL(client.url).port)};
  const filename = join(path, 'client.json');
  const execute = promisify(execFile);
  async function repeat(file, options, expected) {
    await writeFile(file, JSON.stringify(options), {mode: 0o600});
    const result = await execute(process.execPath, [launch, '--config', file], runOptions(path))
      .then(output => ({...output, code: 0}), error => error);
    const output = result.stdout + result.stderr;
    assert.ok(![config.token, options.token, config.profileId].some(value => output.includes(value)));
    assert.equal(result.code, expected);
    if (expected === 0) {
      assert.equal(result.stdout, `企业乙投放看板 ${releaseVersion} ${client.url}\n`);
      assert.equal(result.stderr, '');
      return;
    }
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `${releaseVersion} 本机端口已被占用，未能核实同一配置的企业乙服务\n`);
  }
  await repeat(filename, settings, 0);
  for (const change of [{token: randomBytes(32).toString('base64url')}, {centerUrl: center},
    {gptSource: 'local'}, {profileId: '另一个隔离编号'}, {profileId: null}]) {
    await repeat(filename, {...settings, ...change}, 1);
  }
  const separate = join(path, '独立配置');
  await mkdir(separate, {mode: 0o700});
  await repeat(join(separate, 'client.json'), settings, 1);
  assert.equal(probes.length, 0);
  for (let i = 0; i < 2; i++) await repeat(filename, {...settings, port: other.address().port}, 1);
  assert.equal(probes.length, 2);
  for (const {method, path, headers} of probes) {
    assert.equal(method, 'HEAD');
    assert.equal(path, '/api/local/identity');
    assert.deepEqual(Object.keys(headers).sort(), ['connection', 'host', 'x-orgbravo-challenge']);
    assert.match(headers['x-orgbravo-challenge'], /^[0-9a-f]{64}$/u);
  }
  assert.notEqual(probes[0].headers['x-orgbravo-challenge'], probes[1].headers['x-orgbravo-challenge']);
  await repeat(filename, settings, 0);
  const page = await fetch(client.url, {redirect: 'error', signal: AbortSignal.timeout(5000)});
  assert.equal(page.status, 200);
  assert.ok(!(await page.text()).includes(config.token));
});

async function localPlatform({path, cleanup, serverRoot, sources, accountId, unitId, taskId, verifiedBudgets}) {
  const {createLoopbackWriter} = await moduleAt(serverRoot, 'src/orgbravo/writer.mjs');
  const {createOcean} = await moduleAt(serverRoot, 'src/orgbravo/ocean.mjs');
  const {createOceanTransport} = await moduleAt(serverRoot, 'src/orgbravo/ocean-transport.mjs');
  const {oceanPaths} = await moduleAt(serverRoot, 'src/orgbravo/ocean-data.mjs');
  const {orgbravoAppId: appId} = await moduleAt(serverRoot, 'src/orgbravo/spi-protocol.mjs');
  const token = randomBytes(32).toString('base64url');
  const events = [], failures = [];
  const db = new DatabaseSync(join(path, 'platform.sqlite'));
  cleanup.push(() => {
    db.close();
    assert.deepEqual(failures, []);
  });
  db.exec('CREATE TABLE promotion(id TEXT PRIMARY KEY, enabled INTEGER NOT NULL) STRICT');
  db.prepare('INSERT INTO promotion VALUES (?,1)').run(unitId);
  const current = db.prepare('SELECT enabled FROM promotion WHERE id=?');
  const update = db.prepare('UPDATE promotion SET enabled=? WHERE id=? AND enabled<>?');
  db.exec('CREATE TABLE task(id TEXT PRIMARY KEY, rate INTEGER NOT NULL CHECK(rate BETWEEN 5 AND 50)) STRICT');
  db.prepare('INSERT INTO task VALUES (?,25)').run(taskId);
  const rate = db.prepare('SELECT rate FROM task WHERE id=?');
  const adjust = db.prepare('UPDATE task SET rate=? WHERE id=? AND rate<>?');
  const socketPath = join(path, 'grant.sock');
  const broker = createUnixServer(socket => {
    socket.on('error', error => failures.push(error));
    socket.end(JSON.stringify({app_id: appId, access_token: token, access_token_expires_at: Date.now() + 600_000}));
  });
  await listen(broker, cleanup, socketPath);

  async function collect(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    assert.ok(url.pathname.startsWith('/open_api/'));
    const route = url.pathname.slice('/open_api/'.length);
    assert.ok(Object.values(oceanPaths).includes(route));
    const params = Object.fromEntries(url.searchParams);
    assert.ok((route === oceanPaths.grants ? params.access_token : req.headers['access-token']) === token);
    delete params.access_token;
    for (const key of ['page', 'page_size', 'page_info', 'dimensions', 'filtering']) {
      if (key in params && !(key === 'filtering' && route === oceanPaths.audience)) params[key] = JSON.parse(params[key]);
    }
    const endpoint = new URL(sources.url);
    endpoint.pathname = '/' + route;
    endpoint.searchParams.set('params', JSON.stringify(params));
    const response = await fetch(endpoint, {signal: AbortSignal.timeout(3000), redirect: 'error'});
    assert.equal(response.status, 200);
    const data = await response.json();
    if (verifiedBudgets && route === oceanPaths.standard && params.advertiser_id === accountId) {
      for (const row of data.list) row.budget_mode = 'BUDGET_MODE_DAY';
    }
    if (route === oceanPaths.marketing && params.advertiser_id === accountId) {
      assert.deepEqual(data.list.map(row => row.promotion_id), [unitId]);
      data.list[0].opt_status = current.get(unitId).enabled ? 'ENABLE' : 'DISABLE';
      events.push('读取');
    }
    if (route === oceanPaths.audience && params.advertiser_id === accountId) {
      for (const row of data.list) {
        assert.equal(row.schedule_id, taskId);
        if (verifiedBudgets) row.budget_mode = 'BUDGET_MODE_SET';
        const increment = rate.get(taskId).rate;
        const bidFen = 3800 * (100 + increment) / 100;
        row.delivery_setting.setting_type = 'RATIO';
        row.delivery_setting.cpa_bid_rate = increment + '%';
        row.delivery_setting.cpa_bid = (bidFen / 100).toFixed(2);
      }
    }
    res.end(JSON.stringify({code: 0, data}));
  }

  async function write(req, res) {
    assert.equal(req.method, 'POST');
    assert.ok(req.headers['access-token'] === token);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw, (_, value, context) => typeof value === 'number' ? BigInt(context.source) : value);
    if (req.url === '/open_api/v3.0/oc_project/tools_audience/update/') {
      const value = Number(body.delivery_setting.cpa_bid_rate);
      assert.deepEqual(body, {advertiser_id: BigInt(accountId), schedule_id: BigInt(taskId),
        delivery_setting: {cpa_bid_rate: BigInt(value)}});
      assert.equal(adjust.run(value, taskId, value).changes, 1);
      events.push(value);
      return res.end(JSON.stringify({code: 0, request_id: 'local-ratio', data: {}}));
    }
    assert.equal(req.url, '/open_api/v3.0/promotion/status/update/');
    const status = body.data[0].opt_status;
    assert.ok(['ENABLE', 'DISABLE'].includes(status));
    assert.deepEqual(body, {advertiser_id: BigInt(accountId), data: [{promotion_id: BigInt(unitId), opt_status: status}]});
    const enabled = Number(status === 'ENABLE');
    assert.equal(update.run(enabled, unitId, enabled).changes, 1);
    events.push(status);
    if (enabled) return res.destroy();
    res.end(JSON.stringify({code: 0, request_id: 'local', data: {promotion_ids: [JSON.rawJSON(unitId)]}}));
  }

  const platform = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const handler = req.method === 'GET' ? collect : write;
    handler(req, res).catch(error => {
      failures.push(error);
      res.writeHead(422).end();
    });
  });
  await listen(platform, cleanup, 0, '127.0.0.1');
  const {port} = platform.address();
  const get = createOceanTransport({appId, socketPath, root: 'http://127.0.0.1:' + port + '/open_api/',
    apiTimeoutMs: 5000, grantTimeoutMs: 2000, maxResponseBytes: 1_048_576, onIssue: null, throttle: null});
  return {
    ocean: createOcean({get}), write: createLoopbackWriter({appId, socketPath, port, now: Date.now}),
    events, enabled: () => Boolean(current.get(unitId).enabled),
  };
}

test('独立中心与桌面包使用本机 HTTP 和 SQLite，按合成设备权限预演、预留、取消和撤权', async t => {
  const {path, cleanup} = await workspace(t);
  const output = join(path, 'package');
  pack(path, output, root);
  const serverRoot = join(output, 'Center');
  const desktopRoot = join(output, 'Desktop');
  const example = JSON.parse(await readFile(join(serverRoot, 'deploy/orgbravo-v2/config.json.example'), 'utf8'));
  assert.deepEqual(example.devices, []);
  assert.deepEqual(example.spiTasks, []);
  const directory = join(path, 'center');
  const config = join(path, 'config.json');
  await mkdir(directory, {mode: 0o700});
  await writeFile(config, JSON.stringify({...example, directory}), {flag: 'wx', mode: 0o600});
  const missingScope = run(serverRoot, ['src/orgbravo/server.mjs', '--check-config', config]);
  assert.equal(missingScope.status, 1);
  assert.match(missingScope.stderr, /未配置明确的项目采集名单/u);
  const {demoAccounts, startDemoSources} = await moduleAt(join(output, 'Demo'), 'scripts/orgbravo-demo-data.mjs');
  const {accountId, host} = demoAccounts[0];
  await writeFile(config, JSON.stringify({...example, directory, collectionAccountIds: [accountId]}));
  const check = run(serverRoot, ['src/orgbravo/server.mjs', '--check-config', config]);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stdout, '企业乙中心配置校验通过\n');
  const subscriptions = run(serverRoot, ['scripts/orgbravo-spi.mjs', 'check', '--config', config]);
  assert.equal(subscriptions.status, 0, subscriptions.stderr);
  assert.match(subscriptions.stdout, /校验通过，待追加 0 项，共 0 项订阅/u);
  const {startCenter} = await moduleAt(serverRoot, 'src/orgbravo/server.mjs');
  const {normalizeDevices} = await moduleAt(serverRoot, 'src/orgbravo/server-config.mjs');
  const {createOrgbravoWriter} = await moduleAt(serverRoot, 'src/orgbravo/writer.mjs');
  assert.equal(typeof createOrgbravoWriter, 'function');
  const {startClient} = await moduleAt(desktopRoot, 'src/orgbravo/client.mjs');
  const checks = await moduleAt(desktopRoot, validation);
  assert.deepEqual(Object.keys(checks), ['handle', 'hasFields', 'isAccountId', 'isAccountList', 'isFingerprint', 'isRecord', 'label', 'maxAccounts', 'parseServerJson']);
  assert.equal(checks.label(' 审核模板 '), '审核模板');
  assert.equal(checks.label('审核\n模板'), null);
  assert.ok(checks.isFingerprint('a0'.repeat(32)));
  assert.ok(!checks.isFingerprint('a0'.repeat(31)));
  assert.ok(!checks.isFingerprint('A0'.repeat(32)));
  assert.ok(!checks.isFingerprint(['a0'.repeat(32)]));
  assert.ok(checks.isAccountList(['999102000000000001', '999102000000000002']));
  assert.ok(!checks.isAccountList(['999102000000000001', '999102000000000001']));
  assert.ok(!checks.isAccountId('0') && !checks.isAccountId('1'.repeat(33)) && !checks.isAccountId(1));
  assert.throws(() => checks.parseServerJson(Buffer.from('{"id":"1","id":"2"}')), /重复/u);
  const {analysisDisclosure} = await moduleAt(desktopRoot, 'src/orgbravo/client-analysis.mjs');
  const {createDesktopBrowser} = await moduleAt(desktopRoot, 'src/orgbravo/desktop-browser.mjs');
  const queue = createDesktopBrowser({now: Date.now, profileId: null});
  cleanup.push(() => queue.close());
  await assert.rejects(queue.inspect({}), {status: 403});
  assert.deepEqual(queue.stats(), {running: 0, queued: 0, capacity: 1, oldestWaitMs: 0, completed: 0,
    failed: 0, p95WaitMs: 0, p95RunMs: 0});
  const {execute, inspect, retire} = await moduleAt(desktopRoot, 'src/orgbravo/desktop-browser-worker.mjs');
  const {runInspectionPage} = await moduleAt(desktopRoot, inspectionEntry);
  const {desktopRecovery} = await moduleAt(desktopRoot, 'src/orgbravo/desktop-recovery.mjs');
  assert.equal(execute, undefined);
  assert.equal(queue.run, undefined);
  for (const source of ['src/dashboard/platform-page.mjs', 'src/orgbravo/desktop-browser-permit.mjs']) {
    await assert.rejects(access(join(desktopRoot, source)), {code: 'ENOENT'});
  }
  const {acquireSqliteOwner} = await moduleAt(desktopRoot, 'src/dashboard/dashboard-owner.mjs');
  for (const fn of [inspect, retire, runInspectionPage, desktopRecovery, acquireSqliteOwner]) {
    assert.equal(typeof fn, 'function');
  }
  const now = () => Date.parse('2026-12-10T12:00:00+08:00');
  const token = randomBytes(32).toString('base64url');
  const device = {id: 'td-pack', tokenHash: digest(token), accountIds: [accountId]};
  assert.deepEqual(normalizeDevices([device], false).byId.get(device.id).controlAccountIds, []);
  assert.throws(() => normalizeDevices([{...device, controlAccountIds: [demoAccounts[1].accountId]}], false), /子集/u);
  const sources = await startDemoSources({now, openedAt: now() - 600_000});
  cleanup.push(() => sources.close());
  const server = await startCenter({directory, devices: [device], ocean: sources.ocean, orders: sources.orders,
    collectionAccountIds: [accountId],
    write: await localWriter(serverRoot, now), now, intervalMs: 60_000});
  cleanup.push(() => server.close());
  await server.center.tick();
  const client = await startClient({directory: join(path, 'desktop'), port: 0, now, token, centerUrl: server.url});
  cleanup.push(() => client.close());
  const {url} = client;
  for (const file of ['index.html', ...mainAssets, ...workspaceAssets, ...creationAssets, ...learningAssets]) {
    const response = await fetch(url + '/' + file, {signal: AbortSignal.timeout(5000)});
    assert.equal(response.status, 200, file);
    const type = file.endsWith('js') ? 'javascript' : file.split('.').at(-1);
    assert.equal(response.headers.get('content-type'), 'text/' + type + '; charset=utf-8', file);
    const original = await readFile(join(desktopRoot, 'src/orgbravo', file === 'directory-coverage.mjs' ? '' : 'web', file), 'utf8');
    const expected = file === 'index.html' ? original.replace('<button id="analyze"',
      `<p id="analysis-disclosure" class="form-message">${analysisDisclosure}</p>\n            <button id="analyze" aria-describedby="analysis-disclosure"`)
      : original;
    assert.equal(digest(await response.bytes()), digest(expected), file);
  }
  await api(url, '/api/watch', {accountIds: [accountId]}, 200);
  await server.center.tick();
  const view = await api(url, '/api/state', null, 200);
  assert.equal(view.company, 'orgbravo');
  assert.deepEqual(await api(url, '/api/modes', {action: 'list'}, 200), {ok: true, rooms: []});
  for (const edition of ['standard', 'marketing']) {
    const scope = {roomId: host.roomId, accountId, edition};
    const template = {templateId: 'td-readonly', fingerprint: digest('td-readonly')};
    const create = {action: 'creation', operation: 'create', ...scope, ...template, requestId: '883'};
    for (const command of [{action: 'creation', operation: 'list', ...scope}, create]) {
      assert.deepEqual(await centerControl(server.url, token, command, 403), {error: '请求超出企业乙设备授权范围'});
    }
    const list = () => api(url, '/api/creation', {action: 'list', ...scope}, 200);
    const readonly = {ok: true, ...scope, templates: [], rows: [], message: '中心未开放本场本户的模板新建或尚未升级，当前只读。'};
    assert.deepEqual(await list(), readonly);
    const draft = {action: 'preview', ...scope, ...template, model: 'td-local', targetCostFen: 8000, targetOrders: 10};
    assert.deepEqual(await api(url, '/api/creation', draft, 403), {error: '所选企业乙广告户未获授权，仅可查看已开放的数据。'});
    await api(url, '/api/creation', {action: 'start', ...scope, requestId: create.requestId, confirm: true}, 409);
    assert.deepEqual(await api(url, '/api/control', create, 403), {error: '当前仅开放调控预演'});
    assert.deepEqual(await list(), readonly);
  }
  assert.equal(Object.hasOwn(view, 'archive'), false);
  const day = '2026-12-09';
  assert.deepEqual(await api(url, '/api/archive', {day}, 200),
    {ok: true, day, asOf: now(), truncated: false, rows: []});
  assert.deepEqual(view.health.desktop, {browser: null, pending: 0, prepared: 0});
  assert.equal(view.health.timelineError, undefined);
  assert.deepEqual(view.controlAccountIds, []);
  assert.deepEqual(view.accounts.map(row => row.accountId), [accountId]);
  const read = (domain, request, status) => api(url, '/api/workspace', {domain, request}, status);
  const overview = await read('overview', {action: 'read'}, 200);
  assert.deepEqual(overview, {ok: true, data: {release: '2.1', admin: false, asOf: now(), operator: {
    deviceId: device.id, name: device.id, status: 'active', expiresAt: null, expiring: false,
    viewIds: [accountId], controlIds: [], managedIds: [], requiresPolicy: false,
  }}});
  for (const domain of ['team', 'roster', 'selection', 'preferences']) await read(domain, {action: 'list'}, 403);
  for (const file of retiredAssets) await api(url, '/' + file, null, 404);
  assert.deepEqual(await read('simulation', {action: 'history', roomId: host.roomId}, 400),
    {error: '请核对工作区、操作类型和请求参数'});
  await assert.rejects(access(join(path, 'desktop', 'simulation.sqlite')), {code: 'ENOENT'});
  const ad = view.accounts[0].detail.standard.find(row => row.awemeId === host.awemeId);
  assert.equal(ad.enabled, true);
  const target = {roomId: host.roomId, accountId, edition: 'standard', id: ad.id, enabled: false};
  const preview = await api(url, '/api/control', {action: 'preview', ...target}, 200);
  assert.equal(preview.executable, false);
  assert.equal(preview.route, 'api');
  await api(url, '/api/operation', {action: 'prepare', target}, 403);
  assert.deepEqual(await api(url, '/api/managed', {action: 'status'}, 200), {ok: true, sessions: []});
  server.replaceDevices([{...device, controlAccountIds: [accountId]}]);
  assert.deepEqual((await api(url, '/api/state', null, 200)).controlAccountIds, [accountId]);
  const inspection = {roomId: host.roomId, accountId, edition: 'standard', id: ad.id};
  await api(url, '/api/inspection', inspection, 403);
  assert.deepEqual((await api(url, '/api/state', null, 200)).health.desktop, {browser: null, pending: 0, prepared: 0});
  const profileId = '企业乙离线核对专用编号';
  const local = await startClient({directory: join(path, 'inspection'), port: 0, now, token, centerUrl: server.url, profileId});
  cleanup.push(() => local.close());
  const ready = {browser: null, pending: 0, prepared: 0, inspection: true};
  const initial = await api(local.url, '/api/state', null, 200);
  assert.deepEqual(initial.health.desktop, ready);
  assert.ok(!JSON.stringify(initial).includes(profileId));
  await api(local.url, '/api/inspection', null, 405);
  for (const headers of [{Origin: url, 'X-Orgbravo': '2.0'}, {Origin: local.url}]) {
    const denied = await fetch(local.url + '/api/inspection', {method: 'POST', redirect: 'error',
      headers: {...headers, 'Content-Type': 'application/json'}, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({...inspection, roomId: '999104000000009999'})});
    assert.equal(denied.status, 403);
    assert.match((await denied.json()).error, /仅允许 2.0 本机页面提交请求/u);
  }
  for (const invalid of [{url: local.url}, {script: '读取'}, {tabId: '1'}, {requestId: '123'}, {enabled: false},
    {profileId}, {edition: 'marketing'}, {id: '合成项目名称'}]) {
    await api(local.url, '/api/inspection', {...inspection, ...invalid}, 400);
  }
  await api(local.url, '/api/inspection', {...inspection, roomId: '999104000000009999'}, 403);
  assert.deepEqual((await api(local.url, '/api/state', null, 200)).health.desktop, ready);
  await api(url, '/api/control', {action: 'prepare', target}, 403);
  const ticket = await api(url, '/api/operation', {action: 'prepare', target}, 200);
  assert.equal(ticket.state, 'prepared');
  assert.equal(ticket.route, 'api');
  assert.match(ticket.requestId, /^[1-9][0-9]{0,31}$/u);
  assert.deepEqual(ticket.target, target);
  assert.equal(ticket.previous, true);
  assert.equal(ticket.parentRequired, false);
  assert.deepEqual((await api(url, '/api/state', null, 200)).health.desktop, {browser: null, pending: 0, prepared: 1});
  const cancelled = await api(url, '/api/operation', {action: 'cancel', requestId: ticket.requestId}, 200);
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual((await api(url, '/api/state', null, 200)).health.desktop, {browser: null, pending: 0, prepared: 0});
  const history = await api(url, '/api/operation', {action: 'history', accountId}, 200);
  assert.deepEqual(history.rows, [cancelled]);
  server.replaceDevices([device]);
  assert.deepEqual((await api(url, '/api/state', null, 200)).controlAccountIds, []);
  await api(url, '/api/operation', {action: 'history', accountId}, 403);
  assert.equal((await lstat(join(directory, 'orgbravo-v2.sqlite'))).mode & 0o7777, 0o600);
});

test('正式发行包按设备和户号限定管理员托管，未授权管理员只读，撤权后原租约失效', async t => {
  const {path, cleanup} = await workspace(t);
  const output = join(path, 'package');
  pack(path, output, root);
  const serverRoot = join(output, 'Center');
  const {startCenter} = await moduleAt(serverRoot, 'src/orgbravo/server.mjs');
  const {readServerConfig} = await moduleAt(serverRoot, 'src/orgbravo/server-config.mjs');
  const {startClient} = await moduleAt(join(output, 'Desktop'), 'src/orgbravo/client.mjs');
  const {demoAccounts, startDemoSources} = await moduleAt(join(output, 'Demo'), 'scripts/orgbravo-demo-data.mjs');
  const {accountId, host: {roomId, awemeId, name}} = demoAccounts[1];
  const other = demoAccounts[2].accountId;
  const accountIds = [accountId, other];
  const at = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 4 * 3_600_000;
  const now = () => at;
  const sources = await startDemoSources({now, openedAt: at - 600_000, standalone: true});
  cleanup.push(() => sources.close());
  const unitId = '999107000000000002', taskId = '999109000000000002';
  const platform = await localPlatform({path, cleanup, serverRoot, sources, accountId, unitId, taskId, verifiedBudgets: false});
  const adminDeviceIds = ['td-managed', 'td-viewer'];
  const tokens = adminDeviceIds.map(() => randomBytes(32).toString('base64url'));
  const devices = adminDeviceIds.map((id, i) => ({id, tokenHash: digest(tokens[i]), accountIds,
    controlAccountIds: [], expiresAt: at + 2 * 86_400_000}));
  const deviceId = devices[0].id;
  const devicePrincipal = digest(deviceId + ':' + devices[0].tokenHash);
  const directory = join(path, 'center');
  const file = join(path, 'config.json');
  await mkdir(directory, {mode: 0o700});
  await writeFile(file, JSON.stringify({directory, port: 4338, intervalMs: 3_600_000, adminDeviceIds, devices,
    collectionAccountIds: accountIds, orderNames: {[awemeId]: name},
    adminManagedGrants: [{deviceId, devicePrincipal, accountIds: [accountId]}]}), {mode: 0o600, flag: 'wx'});
  const check = run(serverRoot, ['src/orgbravo/server.mjs', '--check-config', file]);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stdout, '企业乙中心配置校验通过\n');
  const config = await readServerConfig(file);
  assert.deepEqual(config.devices, devices);
  const server = await startCenter({...config, port: 0, now, ocean: platform.ocean, orders: sources.orders,
    write: platform.write, requireManagedPolicy: true});
  cleanup.push(() => server.close());
  await server.center.tick();
  const control = (i, body, status) => centerControl(server.url, tokens[i], body, status);
  const scope = {accountId, roomId, leaseId: '999110000000000002'};
  const claim = {action: 'claimManaged', ...scope, durationMinutes: 5, maxActions: 1,
    targets: [{edition: 'marketing', id: unitId, enable: false, pause: true}]};
  const target = {accountId, roomId, edition: 'marketing', id: unitId, enabled: false};
  const manual = {action: 'prepare', source: 'manual', requestId: '999111000000000002', target};
  const configure = {action: 'configure', accountId, roomId, roomLimitFen: 500_000, accountLimitFen: 400_000,
    maxCostFen: 100_000, noOrderMinutes: 10, durationMinutes: 30};
  const clients = [];
  for (const [index, token] of tokens.entries()) {
    const client = await startClient({directory: join(path, devices[index].id), port: 0, now, token, centerUrl: server.url});
    cleanup.push(() => client.close());
    const {url} = client;
    const workspace = (domain, request, status) => api(url, '/api/workspace', {domain, request}, status);
    const state = () => api(url, '/api/state', null, 200);
    clients.push({workspace, state});
    await api(url, '/api/watch', {accountIds}, 200);
    await server.center.tick();
    const view = await state();
    const managedOnly = index === 0 ? true : undefined;
    const expected = managedOnly ? [accountId] : [];
    assert.equal(view.company, 'orgbravo');
    assert.deepEqual(view.accounts.map(row => row.accountId).sort(), accountIds);
    assert.deepEqual(view.controlAccountIds, expected);
    assert.equal(view.health.managedOnly, managedOnly);
    assert.equal(view.health.safetyEnabled, true);
    const {data: own} = await workspace('overview', {action: 'read'}, 200);
    assert.equal(own.admin, true);
    assert.deepEqual(own.operator.controlIds, expected);
    assert.deepEqual(own.operator.managedIds, expected);
    assert.equal(own.operator.requiresPolicy, true);
    const {data: team} = await workspace('team', {action: 'list'}, 200);
    const self = team.operators.find(row => row.deviceId === devices[index].id);
    assert.equal(self.managedOnly, managedOnly);
    assert.deepEqual(self.maxControlIds, expected);
    assert.deepEqual(team.leases, []);
    const {data: safety} = await workspace('safety', {action: 'list'}, 200);
    assert.equal(safety.permissions.managedOnly, managedOnly);
    assert.deepEqual(safety.permissions.controlAccountIds, expected);
    assert.deepEqual(safety.permissions.managedAccountIds, expected);
    assert.deepEqual(safety.permissions.stopLossAccountIds, []);
    assert.equal(safety.permissions.requiresPolicy, true);
    const response = JSON.stringify({view, own, team, safety});
    for (const secret of [...tokens, ...devices.map(row => row.tokenHash), devicePrincipal]) assert.ok(!response.includes(secret));
    assert.doesNotMatch(response, /adminManagedGrants|devicePrincipal|企业甲|orgalpha/iu);
    assert.deepEqual(await api(url, '/api/managed', {action: 'status'}, 200), {ok: true, sessions: []});
    await api(url, '/api/operation', {action: 'prepare', target}, 403);
    await control(index, manual, 403);
    await control(index, {action: 'creation', operation: 'create', accountId, roomId, edition: 'marketing',
      requestId: '883', templateId: 'td-scope', fingerprint: digest('td-scope')}, 403);
  }
  const [managed, viewer] = clients;
  await viewer.workspace('safety', configure, 403);
  await control(1, claim, 403);
  await managed.workspace('safety', {...configure, accountId: other}, 403);
  await control(0, {...claim, accountId: other}, 403);
  await control(0, {...claim, targets: [{...claim.targets[0], enable: true}]}, 409);
  await managed.workspace('safety', configure, 200);
  await managed.workspace('safety', {action: 'grant', ...target, projectId: '999106000000000002',
    budgetFen: 150_000, limitFen: 100_000, durationMinutes: 5}, 403);
  const prepare = {...manual, source: 'managed', requestId: '999111000000000003', leaseId: scope.leaseId};
  await control(0, prepare, 409);
  assert.deepEqual(await control(0, claim, 200), {ok: true, ...scope, leaseUntil: at + 90_000});
  await control(0, {...prepare, target: {...target, enabled: true}}, 409);
  const receipt = await control(0, prepare, 200);
  assert.equal(receipt.state, 'prepared');
  assert.equal(receipt.source, 'managed');
  assert.deepEqual(receipt.target, target);
  server.replaceDevices(devices, platform.write, {adminDeviceIds, adminManagedGrants: [], stopLossAccountIds: []});
  const revoked = await managed.state();
  assert.deepEqual(revoked.controlAccountIds, []);
  assert.equal(revoked.health.managedOnly, undefined);
  await control(0, {action: 'renewManaged', ...scope}, 403);
  await control(0, {action: 'commit', requestId: prepare.requestId, confirmParentId: null}, 403);
  const {data: team} = await managed.workspace('team', {action: 'list'}, 200);
  assert.deepEqual(team.leases, []);
  assert.ok(platform.events.length > 0 && platform.events.every(event => event === '读取'));
  assert.equal(platform.enabled(), true);
});

test('独立中心包对已审核的回环模板只创建一次，已关闭的新项目可按原请求复查', async t => {
  const {path} = await workspace(t);
  pack(path, 'out', root);
  const {installCreationFixture} = await import('./orgbravo-creation-driver-fixture.test.mjs');
  const center = join(path, 'out', 'Center');
  const {createCreationCenter} = await moduleAt(center, 'src/orgbravo/creation-center.mjs');
  assert.equal(typeof createCreationCenter, 'function');
  const {createCreationDriver} = await moduleAt(center, 'src/orgbravo/creation-driver.mjs');
  const directory = join(path, 'creation');
  const scope = {accountId: '999102000000000001', awemeId: 'demo_chunhe', edition: 'standard'};
  const driver = createCreationDriver({directory, now: Date.now});
  assert.deepEqual(await driver.list(scope), []);
  const {template, rows, state, db} = await installCreationFixture(t, {directory, ...scope});
  assert.deepEqual(await driver.list(scope), [template]);
  const request = {...scope, ...template, anchorId: '999103000000000001', roomId: '999104000000000001', requestId: '883'};
  db.exec('CREATE TABLE permits(requestId TEXT PRIMARY KEY) STRICT');
  const grant = db.prepare('INSERT OR IGNORE INTO permits VALUES (?)');
  const beforeSubmit = ({requestId, layer, parentId}) => requestId === request.requestId && layer === 'project' &&
    parentId === null && grant.run(requestId).changes === 1;
  const created = await driver.execute({...request, beforeSubmit});
  assert.equal(created.state, 'verified');
  assert.equal(created.enabled, false);
  assert.equal(created.projectId, rows()[0].id);
  const reopened = createCreationDriver({directory, now: Date.now});
  assert.deepEqual(await reopened.execute({...request, beforeSubmit}), created);
  const verified = await reopened.review(request);
  assert.equal(verified.state, 'verified');
  assert.equal(verified.projectId, created.projectId);
  assert.equal(rows().length, 1);
  assert.equal(state.calls.filter(name => name === 'createLayer').length, 1);
});

for (const verifiedBudgets of [true, false]) test(verifiedBudgets
  ? '独立中心包拒绝以日报差分和实单代替分户实报申请托管上调，下调授权仍可取消'
  : '独立中心包遇到父项目预算模式缺失和任务预算模式不符时拒绝上下调授权', async t => {
  const {path, cleanup} = await workspace(t);
  const output = join(path, 'package');
  pack(path, output, root);
  const serverRoot = join(output, 'Center');
  const {startCenter} = await moduleAt(serverRoot, 'src/orgbravo/server.mjs');
  const {startClient} = await moduleAt(join(output, 'Desktop'), 'src/orgbravo/client.mjs');
  const {demoAccounts, startDemoSources} = await moduleAt(join(output, 'Demo'), 'scripts/orgbravo-demo-data.mjs');
  const {accountId, host: {roomId, awemeId, name}} = demoAccounts[0];
  const unitId = '999107000000000001', taskId = '999109000000000001';
  const openedAt = Date.parse('2026-12-12T12:00:00+08:00');
  let at = openedAt;
  const now = () => at;
  const sources = await startDemoSources({now, openedAt});
  cleanup.push(() => sources.close());
  const platform = await localPlatform({path, cleanup, serverRoot, sources, accountId, unitId, taskId, verifiedBudgets});
  const token = randomBytes(32).toString('base64url');
  const device = {id: 'td-cost', tokenHash: digest(token), accountIds: [accountId], controlAccountIds: [accountId]};
  const server = await startCenter({directory: join(path, 'center'), devices: [device], ocean: platform.ocean,
    collectionAccountIds: [accountId],
    write: platform.write, orders: sources.orders, orderNames: {[awemeId]: name}, now, intervalMs: 3_600_000});
  cleanup.push(() => server.close());
  await server.center.tick();
  server.center.watch(device.id, device.accountIds, device.accountIds);
  await server.center.tick();
  at += 60_000;
  server.center.refresh(device.id, device.accountIds, device.accountIds);
  await server.center.tick();
  const client = await startClient({directory: join(path, 'desktop'), port: 0, now, token, centerUrl: server.url});
  cleanup.push(() => client.close());
  const state = await api(client.url, '/api/state', null, 200);
  const room = state.rooms.find(row => row.roomId === roomId);
  assert.deepEqual(state.controlAccountIds, [accountId]);
  assert.equal(room.partial, false);
  assert.equal(room.sessionSpendFen, 664);
  assert.equal(room.orderCount, 1);
  assert.equal(room.ordersAt, now());
  assert.deepEqual(room.spendByAccount, []);
  assert.equal(room.costBasis, null);
  const control = (input, status) => centerControl(server.url, token, input, status);
  const scope = {accountId, roomId, leaseId: '999110000000000001'};
  const claim = to => ({action: 'claimManaged', ...scope, durationMinutes: 5, maxActions: 1,
    targets: [{edition: 'task', id: taskId, rateLimit: {from: 25, to}}]});
  await control(claim(30), 409);
  await control({action: 'prepare', source: 'managed', requestId: '999111000000000001', leaseId: scope.leaseId,
    target: {accountId, roomId, edition: 'task', id: taskId, rate: 30}}, 409);
  assert.deepEqual(await control({action: 'history', accountId}, 200), {ok: true, rows: []});
  const down = {...scope, leaseId: '999110000000000002'};
  if (verifiedBudgets) {
    assert.deepEqual(await control({...claim(20), ...down}, 200), {ok: true, ...down, leaseUntil: now() + 90_000});
    assert.deepEqual(await control({action: 'releaseManaged', ...down}, 200), {ok: true, ...down, leaseUntil: null});
  } else {
    await control({...claim(20), ...down}, 409);
    await control({action: 'releaseManaged', ...down}, 409);
  }
  assert.ok(platform.events.every(event => event === '读取'));
});

test('正式版独立进程使用中心托管授权、单次确认和独立回读，回执中断后只按原请求复核', {timeout: 30_000}, async t => {
  const {path, cleanup} = await workspace(t);
  const output = join(path, 'package');
  pack(path, output, root);
  const serverRoot = join(output, 'Center');
  const {startCenter} = await moduleAt(serverRoot, 'src/orgbravo/server.mjs');
  const {demoAccounts, startDemoSources} = await moduleAt(join(output, 'Demo'), 'scripts/orgbravo-demo-data.mjs');
  const {accountId, host: {roomId, awemeId, name}} = demoAccounts[0];
  const unitId = '999107000000000001', projectId = '999106000000000001', taskId = '999109000000000001';
  const sources = await startDemoSources({now: Date.now, openedAt: Date.now() - 60_000});
  cleanup.push(() => sources.close());
  const platform = await localPlatform({path, cleanup, serverRoot, sources, accountId, unitId, taskId, verifiedBudgets: true});
  const tokens = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
  const devices = tokens.map((token, index) => ({
    id: 'td-pack-' + index, tokenHash: digest(token), accountIds: [accountId], controlAccountIds: [accountId],
  }));
  const server = await startCenter({directory: join(path, 'center'), devices, ocean: platform.ocean, write: platform.write,
    collectionAccountIds: [accountId],
    orders: sources.orders, orderNames: {[awemeId]: name}, now: Date.now, intervalMs: 3_600_000});
  cleanup.push(() => server.close());
  await server.center.tick();
  const url = await launchDesktop(path, cleanup, join(output, 'Desktop'), server.url, tokens[0], null);
  const state = () => api(url, '/api/state', null, 200);
  const operation = (input, status) => api(url, '/api/operation', input, status);
  const control = (index, input, status) => centerControl(server.url, tokens[index], input, status);
  await api(url, '/api/watch', {accountIds: [accountId]}, 200);
  await server.center.tick();
  const view = await state();
  assert.deepEqual(view.controlAccountIds, [accountId]);
  assert.deepEqual(view.health.desktop, {browser: null, pending: 0, prepared: 0});
  assert.ok(!view.demo && !tokens.some(token => JSON.stringify(view).includes(token)));
  const query = await promisify(execFile)(process.execPath, [join(output, 'Desktop', queryEntry), '--config',
    join(path, 'client.json'), '--account', accountId, '--room', roomId, '--json'], runOptions(path));
  assert.equal(query.stderr, '');
  assert.ok(!tokens.some(token => query.stdout.includes(token)));
  const report = JSON.parse(query.stdout);
  assert.equal(report.company, 'orgbravo');
  assert.deepEqual(report.accounts.map(row => row.accountId), [accountId]);
  assert.deepEqual(report.rooms.map(row => row.roomId), [roomId]);
  assert.deepEqual(report.accounts[0].detail.marketing.map(row => row.id), [unitId]);
  assert.deepEqual(report.accounts[0].detail.tasks.map(row => row.id), [taskId]);
  assert.equal(report.accounts[0].costFen, view.accounts[0].costFen);
  assert.equal(report.asOf, view.asOf);
  assert.ok(!Object.hasOwn(report, 'controlAccountIds'));
  const goal = {targetCostFen: 14750, targetOrders: 35};
  const personal = {ok: true, roomId, goal: null, monitor: null, records: []};
  const readGoal = {action: 'get', roomId};
  assert.deepEqual(await api(url, '/api/personal', readGoal, 200), personal);
  assert.deepEqual(await api(url, '/api/personal', {action: 'save', roomId, ...goal}, 200), {...personal, goal});
  assert.deepEqual(await api(url, '/api/personal', readGoal, 200), {...personal, goal});
  await api(url, '/api/personal', {...readGoal, roomId: '999104000000000099'}, 403);
  assert.equal((await lstat(join(path, 'orgbravo-client', 'personal.sqlite'))).mode & 0o7777, 0o600);
  assert.deepEqual(await api(url, '/api/managed', {action: 'status'}, 200), {ok: true, sessions: []});
  const target = {accountId, roomId, edition: 'marketing', id: unitId, enabled: false};
  const prepare = {action: 'prepare', target};
  const scope = {roomId, accountId, leaseId: '999110000000000001'};
  const claim = {action: 'claimManaged', ...scope, durationMinutes: 5, maxActions: 1,
    targets: [{edition: 'marketing', id: unitId, enable: false, pause: true}]};
  await api(url, '/api/control', claim, 403);
  await operation(claim, 400);
  const {leaseUntil, ...lease} = await control(1, claim, 200);
  assert.deepEqual(lease, {ok: true, ...scope});
  assert.ok(leaseUntil > Date.now() && leaseUntil <= Date.now() + 90_000);
  await control(0, {...claim, leaseId: '999110000000000002'}, 409);
  await control(0, {action: 'releaseManaged', ...scope}, 409);
  await operation(prepare, 409);
  const renewed = await control(1, {action: 'renewManaged', ...scope}, 200);
  assert.ok(renewed.leaseUntil >= leaseUntil && renewed.leaseUntil <= Date.now() + 90_000);
  const managed = {...prepare, requestId: '999111000000000001', source: 'managed', leaseId: scope.leaseId};
  await control(1, {...managed, target: {...target, enabled: true}}, 409);
  assert.equal((await control(1, managed, 200)).state, 'prepared');
  assert.deepEqual(await control(1, {action: 'releaseManaged', ...scope}, 200), {...lease, leaseUntil: null});
  assert.equal((await control(1, {action: 'review', requestId: managed.requestId}, 200)).state, 'cancelled');
  assert.deepEqual((await operation({action: 'history', accountId}, 200)).rows, []);
  assert.ok(platform.events.every(event => event === '读取'));

  const confirmed = [];
  for (const enabled of [false, true]) {
    const original = platform.enabled();
    const next = {...target, enabled};
    const receipt = await operation({action: 'prepare', target: next}, 200);
    const {requestId} = receipt;
    assert.match(requestId, /^[1-9][0-9]{0,31}$/u);
    assert.equal(receipt.state, 'prepared');
    assert.equal(receipt.route, 'api');
    assert.equal(receipt.projectId, projectId);
    assert.equal(receipt.parentRequired, false);
    assert.equal(receipt.previous, original);
    assert.deepEqual(receipt.target, next);
    assert.deepEqual((await state()).health.desktop, {browser: null, pending: 0, prepared: 1});
    const confirm = {action: 'confirm', requestId, confirmParentId: null};
    await operation({...confirm, confirmParentId: projectId}, 400);
    await api(url, '/api/control', {...confirm, action: 'commit'}, 403);
    assert.equal(platform.enabled(), original);
    const from = platform.events.length;
    const result = await operation(confirm, 200);
    assert.equal(result.state, enabled ? 'pending' : 'verified');
    assert.equal(result.requestId, requestId);
    assert.deepEqual(result.target, next);
    const submitted = (await state()).health.desktop;
    const submittedAt = submitted.submissions[0].at;
    assert.ok(Number.isSafeInteger(submittedAt) && submittedAt > 0);
    const entry = {requestId, accountId, roomId, edition: 'marketing', id: unitId, at: submittedAt};
    assert.deepEqual(submitted, {browser: null, pending: Number(enabled), prepared: 0,
      submissions: [{...entry, state: result.state}]});
    if (enabled) await operation({action: 'acknowledge', requestId, state: 'verified'}, 409);
    assert.equal(platform.enabled(), enabled);
    const events = platform.events.slice(from);
    assert.deepEqual(events.slice(0, enabled ? 2 : 3), enabled ? ['读取', 'ENABLE'] : ['读取', 'DISABLE', '读取']);
    await operation(confirm, 409);
    if (enabled) await operation(prepare, 409);
    const reviewed = await operation({action: 'review', requestId}, 200);
    assert.equal(reviewed.state, 'verified');
    assert.equal(reviewed.requestId, requestId);
    assert.deepEqual(reviewed.target, next);
    assert.ok(reviewed.observedAt >= reviewed.sentAt && reviewed.sentAt >= receipt.createdAt);
    confirmed.push(reviewed);
    await server.center.tick();
    const current = await state();
    assert.deepEqual(current.health.desktop, {browser: null, pending: 0, prepared: 0,
      submissions: [{...entry, state: 'verified'}]});
    assert.deepEqual(await operation({action: 'acknowledge', requestId, state: 'verified'}, 200), {ok: true, requestId});
    assert.deepEqual((await state()).health.desktop, {browser: null, pending: 0, prepared: 0});
    assert.equal(current.accounts[0].detail.marketing.find(row => row.id === unitId).enabled, enabled);
  }
  assert.notEqual(confirmed[0].requestId, confirmed[1].requestId);
  assert.deepEqual((await operation({action: 'history', accountId}, 200)).rows, confirmed.reverse());
  assert.deepEqual(platform.events.filter(event => event !== '读取'), ['DISABLE', 'ENABLE']);
  assert.equal(platform.enabled(), true);
  const task = {accountId, roomId, edition: 'task', id: taskId};
  const detail = async () => (await state()).accounts[0].detail;
  const before = await detail();
  const initial = before.tasks.find(row => row.id === taskId);
  const parent = before.standard.find(row => row.id === initial.projectId);
  assert.equal(initial.settingType, 'RATIO');
  assert.equal(initial.rate, 25);
  assert.equal(initial.bidFen, 4750);
  assert.equal(parent.bidFen, 3800);
  assert.equal(initial.budgetMode, 'BUDGET_MODE_SET');
  assert.equal(parent.budgetMode, 'BUDGET_MODE_DAY');
  for (const change of [{rate: 30, enabled: false}, {rate: 30, budgetFen: 1000}, {rate: 30.5}]) {
    await operation({action: 'prepare', target: {...task, ...change}}, 400);
  }
  for (const [previous, rate, bidFen] of [[25, 30, 4940], [30, 25, 4750]]) {
    const receipt = await operation({action: 'prepare', target: {...task, rate}}, 200);
    assert.equal(receipt.state, 'prepared');
    assert.equal(receipt.previous, previous);
    assert.equal(receipt.parentRequired, false);
    assert.deepEqual(receipt.target, {...task, rate});
    const result = await operation({action: 'confirm', requestId: receipt.requestId, confirmParentId: null}, 200);
    assert.equal(result.state, 'verified');
    assert.deepEqual(result.target, {...task, rate});
    await server.center.tick();
    const after = await detail();
    assert.deepEqual(after.standard.find(row => row.id === initial.projectId), parent);
    assert.deepEqual(after.tasks.find(row => row.id === taskId), {...initial, rate, cpaBidRate: rate, bidFen});
  }
  assert.deepEqual(platform.events.filter(event => event !== '读取'), ['DISABLE', 'ENABLE', 30, 25]);
});

test('正式桌面包重启后只读本设备本场的决策，不恢复托管、不跨设备分发、不改写旧模拟库', async t => {
  const {path, cleanup} = await workspace(t);
  pack(path, 'out', root);
  const desktop = join(path, 'out', 'Desktop');
  const {startClient} = await moduleAt(desktop, 'src/orgbravo/client.mjs');
  const {createDecisionLog} = await moduleAt(desktop, decisionsEntry);
  const {openPrivateDb} = await moduleAt(desktop, 'src/runtime/private-db.mjs');
  const {startCenter} = await moduleAt(join(path, 'out', 'Center'), 'src/orgbravo/server.mjs');
  const {demoAccounts, startDemoSources} = await moduleAt(join(path, 'out', 'Demo'), 'scripts/orgbravo-demo-data.mjs');
  const {accountId, host: {roomId, awemeId, name}} = demoAccounts[0];
  const ids = demoAccounts.map(row => row.accountId);
  const tokens = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
  const devices = tokens.map((token, index) => ({
    id: 'decision-' + index, tokenHash: digest(token), accountIds: ids, controlAccountIds: ids,
  }));
  const openedAt = Date.parse('2026-12-12T12:00:00+08:00');
  let started;
  let epoch = openedAt;
  const now = () => epoch + elapsedSince(started);
  const sources = await startDemoSources({now, openedAt});
  cleanup.push(() => sources.close());
  const center = await startCenter({directory: join(path, 'center'), devices, ocean: sources.ocean, orders: sources.orders,
    collectionAccountIds: ids,
    orderNames: {[awemeId]: name}, now, intervalMs: 60_000});
  cleanup.push(() => center.close());
  await center.center.tick();
  epoch += 120_000;
  center.center.refresh(devices[0].id, ids, ids);
  await center.center.tick();
  started = performance.now();
  const directory = join(path, 'local');
  const database = join(directory, 'decisions.sqlite');
  await mkdir(directory, {mode: 0o700});
  const retired = join(directory, 'simulation.sqlite');
  const legacy = openPrivateDb(directory, 'simulation.sqlite');
  try {
    legacy.exec(`CREATE TABLE simulation_records(recordId TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
      INSERT INTO simulation_records VALUES('1', '{}')`);
  } finally { legacy.close(); }
  const savedBytes = await readFile(retired);
  const before = await lstat(retired);
  const open = async token => {
    const client = await startClient({directory, token, centerUrl: center.url, port: 0, now});
    cleanup.push(() => client.close());
    return client;
  };
  const empty = {ok: true, roomId, records: []};
  const original = await open(tokens[0]);
  const snapshot = await api(original.url, '/api/state', null, 200);
  const room = snapshot.rooms.find(row => row.roomId === roomId);
  assert.deepEqual(room.accountIds.toSorted(), ids.slice(0, 2));
  assert.equal(room.partial, false);
  assert.deepEqual(snapshot.controlAccountIds.toSorted(), ids);
  await api(original.url, '/api/decisions', {roomId, accountId}, 400);
  assert.deepEqual(await api(original.url, '/api/decisions', {roomId}, 200), empty);
  await assert.rejects(access(database), {code: 'ENOENT'});
  const item = {accountId, action: 'hold', edition: null, id: null, previous: null, next: null,
    orderCount: room.orderCount, sessionSpendFen: room.sessionSpendFen, targetOrders: 30, targetCostFen: 5000,
    phase: 'hold', requestId: null};
  const scope = createHmac('sha256', tokens[0])
    .update(JSON.stringify(['orgbravo', '2.0', 'decisions', new URL(center.url).href])).digest('hex');
  const db = openPrivateDb(directory, 'decisions.sqlite');
  const at = now();
  try { createDecisionLog({db, scope, now: () => at}).record({room, ...item}); }
  finally { db.close(); }
  const saved = {...empty, records: [{at, ...item}]};
  assert.deepEqual(await api(original.url, '/api/decisions', {roomId}, 200), saved);
  await original.close();
  const restarted = await open(tokens[0]);
  await api(restarted.url, '/api/workspace', {domain: 'simulation', request: {action: 'get', roomId}}, 400);
  assert.deepEqual(await api(restarted.url, '/api/decisions', {roomId}, 200), saved);
  assert.deepEqual(await api(restarted.url, '/api/managed', {action: 'status'}, 200), {ok: true, sessions: []});
  center.replaceDevices([{...devices[0], controlAccountIds: []}, devices[1]]);
  await api(restarted.url, '/api/decisions', {roomId}, 403);
  await restarted.close();
  const other = await open(tokens[1]);
  assert.deepEqual(await api(other.url, '/api/decisions', {roomId}, 200), empty);
  await other.close();
  const bytes = await readFile(database);
  assert.ok(tokens.every(token => !bytes.includes(token)));
  assert.equal((await lstat(database)).mode & 0o7777, 0o600);
  const after = await lstat(retired);
  assert.equal(after.ino, before.ino);
  assert.equal(after.ctimeMs, before.ctimeMs);
  assert.deepEqual(await readFile(retired), savedBytes);
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('simulation.sqlite')), ['simulation.sqlite']);
});

test('独立演示包按北京下播日仅返回已核算的合成整场，常规状态不含复盘记录', async t => {
  const {path, cleanup} = await workspace(t);
  pack(path, 'out', root);
  const base = join(path, 'out', 'Demo');
  const {startOrgbravoDemo} = await moduleAt(base, 'scripts/orgbravo-demo.mjs');
  const {demoAccounts} = await moduleAt(base, 'scripts/orgbravo-demo-data.mjs');
  const {accountId, host: {roomId, awemeId}} = demoAccounts[2];
  const day = '2026-12-10';
  const asOf = Date.parse(day + 'T12:00:00+08:00');
  const demo = await startOrgbravoDemo({now: () => asOf});
  cleanup.push(() => demo.close());
  const state = await api(demo.url, '/api/state', null, 200);
  assert.equal(Object.hasOwn(state, 'archive'), false);
  const {observedAt, ordersAt} = state.rooms.find(room => room.roomId === roomId && room.status === 'END');
  const endedAt = asOf - 44 * 60_000;
  assert.deepEqual(await api(demo.url, '/api/archive', {day}, 200), {ok: true, day, asOf, truncated: false, rows: [{
    roomId, awemeId, anchorName: '演示主播·云帆', accountIds: [accountId], startedAt: endedAt - 3_600_000,
    endedAt, observedAt, ordersAt, sessionSpendFen: 15_810, orderCount: 21,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
  }]});
  const prior = '2026-12-09';
  assert.deepEqual(await api(demo.url, '/api/archive', {day: prior}, 200),
    {ok: true, day: prior, asOf, truncated: false, rows: []});
});

test('演示包只用合成数据，拒绝正式操作、托管和模型登录，关闭时清理数据', async t => {
  const {path, cleanup} = await workspace(t);
  pack(path, 'out', root);
  const {startOrgbravoDemo} = await moduleAt(join(path, 'out', 'Demo'), 'scripts/orgbravo-demo.mjs');
  const demo = await startOrgbravoDemo();
  cleanup.push(() => demo.close());
  const state = await api(demo.url, '/api/state', null, 200);
  assert.equal(state.company, 'orgbravo');
  for (const file of [...archiveAssets, ...learningWebFiles]) {
    const response = await fetch(demo.url + '/' + basename(file), {signal: AbortSignal.timeout(5000)});
    assert.equal(response.status, 200, file);
    assert.equal(digest(await response.bytes()), digest(await readFile(join(path, 'out', 'Demo', file))), file);
  }
  await api(demo.url, '/api/learning', {action: 'overview'}, 200);
  for (const file of ['selection.css', 'selection.js', 'preferences.css', 'preferences.js', 'preferences.mjs', basename(awemeWatch),
    'learning.mjs', 'learning-store.mjs', 'learning.sqlite', 'operator-model.mjs',
    ...sharedLearning.map(file => basename(file)), 'knowledge-backup.mjs', 'knowledge-sync.mjs',
    ...centerKnowledge.map(file => basename(file)), ...retiredAssets]) {
    const response = await fetch(demo.url + '/' + file, {signal: AbortSignal.timeout(5000)});
    assert.equal(response.status, 404, file);
    await response.body.cancel();
  }
  assert.equal(state.demo, true);
  assert.equal(state.health.managedOnly, undefined);
  assert.equal(state.health.safetyEnabled, undefined);
  assert.equal(state.health.desktop, undefined);
  assert.equal(state.health.timelineError, undefined);
  const trend = state.rooms.find(room => room.status === 'LIVING').trend;
  assert.ok(trend.length >= 2 && trend[0].at < trend.at(-1).at);
  assert.ok(trend.every(row => Number.isSafeInteger(row.at) && typeof row.partial === 'boolean'));
  assert.equal(state.accounts.length, 3);
  assert.deepEqual(state.controlAccountIds, []);
  await api(demo.url, '/api/operation', {action: 'history', accountId: state.accounts[0].accountId}, 403);
  await api(demo.url, '/api/managed', {action: 'status'}, 403);
  await api(demo.url, '/api/modes', {action: 'list'}, 403);
  await api(demo.url, '/api/creation', {action: 'start', roomId: state.rooms[0].roomId}, 403);
  await api(demo.url, '/api/personal', {action: 'get', roomId: state.rooms[0].roomId}, 403);
  await api(demo.url, '/api/decisions', {roomId: state.rooms[0].roomId}, 403);
  await api(demo.url, '/api/inspection', {roomId: state.rooms[0].roomId, accountId: state.accounts[0].accountId,
    edition: 'standard', id: '999105000000000001'}, 403);
  await api(demo.url, '/api/gpt/login', {}, 403);
  await api(demo.url, '/api/gpt/logout', {}, 403);
  await api(demo.url, '/api/analyze', {}, 403);
  assert.deepEqual(await api(demo.url, '/api/gpt', null, 200), {connected: false, models: [], demo: true});
  for (const [domain, request] of [['overview', {action: 'read'}], ['local', {action: 'check'}],
    ['simulation', {action: 'history', roomId: state.rooms[0].roomId}], ['safety', {action: 'list'}],
    ['selection', {action: 'list'}], ['preferences', {action: 'list'}]]) {
    await api(demo.url, '/api/workspace', {domain, request}, 403);
  }
  assert.deepEqual(await readdir(join(demo.directory, 'client')), []);
  await demo.close();
  await assert.rejects(access(demo.directory), {code: 'ENOENT'});
});

const chromiumOptions = {
  skip: !process.env.PLAYWRIGHT_PATH && '设置 PLAYWRIGHT_PATH 运行 Chromium 验收',
  timeout: 45_000,
};

const workspaceReads = [
  {domain: 'overview', request: {action: 'read'}},
  {domain: 'maintenance', request: {action: 'list'}},
  {domain: 'safety', request: {action: 'list'}},
];

async function openPage(url, cleanup, allowed) {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/u);
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const browser = await chromium.launch({channel: 'chrome', args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  cleanup.push(() => browser.close());
  const context = await browser.newContext({serviceWorkers: 'block'});
  const issues = [], operations = [], assets = new Set();
  const singleReads = new Map([['/api/decisions', 'roomId'], ['/api/archive', 'day']]);
  const desktop = allowed.has('/api/workspace');
  const files = desktop ? [...mainAssets, ...workspaceAssets, ...creationAssets] : mainAssets;
  if (desktop) allowed.set('/api/modes', [{action: 'list'}]);
  const reads = new Set(['/', '/api/state', '/api/gpt', ...files.map(file => '/' + file)]);
  await context.route('**/*', route => {
    const req = route.request();
    const {origin, pathname} = new URL(req.url());
    const headers = req.headers();
    const permitted = origin === url && req.url() === url + pathname && !headers.authorization && !headers.cookie;
    if (permitted && req.method() === 'GET' && reads.has(pathname)) return route.continue();
    if (permitted && req.method() === 'POST' && headers.origin === url && headers['x-orgbravo'] === '2.0' &&
        headers['content-type'] === 'application/json' && allowed.has(pathname)) {
      const input = req.postDataJSON();
      const action = ['/api/workspace', '/api/modes', '/api/learning'].includes(pathname)
        ? input : input[singleReads.get(pathname) ?? 'action'];
      if (allowed.get(pathname).some(value => isDeepStrictEqual(value, action))) {
        if (pathname === '/api/operation') operations.push(input);
        if (singleReads.has(pathname) || pathname === '/api/learning') allowed.delete(pathname);
        return route.continue();
      }
    }
    issues.push('页面请求超出本次验收范围 ' + req.method() + ' ' + pathname);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => issues.push(error.name));
  page.on('response', response => {
    if (response.status() >= 400) issues.push(response.status());
    else assets.add(new URL(response.url()).pathname);
  });
  await page.goto(url);
  await page.locator('#live-overview').getByRole('heading', {name: '直播总览', exact: true}).waitFor();
  assert.equal(await page.title(), `企业乙 ${releaseVersion} 投放工作台`);
  assert.deepEqual(issues, []);
  assert.equal(await page.locator('[data-page="simulation"]').count(), 0);
  assert.doesNotMatch(await page.content(), /模拟托管/u);
  for (const file of mainAssets) assert.ok(assets.has('/' + file), file);
  if (desktop) {
    await page.locator('#workspace-nav').waitFor();
    for (const file of ['/workspace.css', '/workspace.js']) assert.ok(assets.has(file), file);
  }
  async function checkLearning() {
    for (const file of learningAssets) {
      assert.ok(!assets.has('/' + file), file);
      reads.add('/' + file);
    }
    const dialog = page.locator('#learning-dialog[open]');
    const read = async (button, action) => {
      allowed.set('/api/learning', [{action}]);
      const [response] = await Promise.all([page.waitForResponse(url + '/api/learning'), button.click()]);
      assert.deepEqual(response.request().postDataJSON(), {action});
      assert.equal(response.status(), 200);
      await dialog.locator('#learning-content[data-ready="true"][aria-busy="false"]').waitFor();
      return response.json();
    };
    const open = page.locator('#open-learning');
    if (desktop) {
      const local = await read(open, 'overview');
      assert.equal(local.demo, false);
      assert.equal(await dialog.locator('#learning-mode').textContent(), '本机');
      const central = await read(dialog.getByRole('button', {name: '中心只读', exact: true}), 'central');
      assert.equal(central.admin, true);
      assert.equal(await dialog.locator('#learning-mode').textContent(), '中心只读');
      const restored = await read(dialog.getByRole('button', {name: '本机', exact: true}), 'overview');
      assert.equal(restored.demo, false);
    } else {
      const local = await read(open, 'overview');
      assert.equal(local.demo, true);
      assert.equal(await dialog.getByRole('tab', {name: /中心知识库|查看权限/u}).count(), 0);
    }
    for (const file of learningAssets) assert.ok(assets.has('/' + file), file);
    await page.locator('#learning-close').click();
    await page.locator('#learning-dialog').waitFor({state: 'hidden'});
    assert.deepEqual(issues, []);
  }
  return {page, issues, operations, assets, checkLearning};
}

async function directoryFixture(path, packaged, {accountId, name}) {
  const directory = join(path, 'directory');
  await mkdir(directory, {mode: 0o700});
  const generatedAt = Date.now(), expiresAt = generatedAt + 1_200_000;
  const outside = Array.from({length: 50}, (_, i) => ({accountId: String(631000 + i), name: '项目外演练户' + i}));
  const accounts = [...outside, {accountId, name}].map(row => ({...row, previousName: null,
    changedAt: null, verifiedAt: null, failed: false, awemes: []}));
  await writeFile(join(directory, 'catalog.json'), JSON.stringify({tenant: 'orgbravo', generatedAt, expiresAt, accounts}),
    {mode: 0o600, flag: 'wx'});
  const center = join(path, 'directory-center');
  await cp(packaged, center, {recursive: true});
  const file = 'src/orgbravo/discovery.mjs';
  const code = await readFile(join(packaged, file), 'utf8');
  const installed = "'/var/lib/ai-ocean-discovery-orgbravo'";
  assert.equal(code.split(installed).length, 2);
  const local = code.replace(installed, JSON.stringify(directory));
  await writeFile(join(center, file), local);
  const expected = await inventory(packaged);
  expected.set(file, digest(local));
  assert.deepEqual(await inventory(center), expected);
  return {center, directory, generatedAt, expiresAt, accounts, reader: randomBytes(32).toString('base64url')};
}

async function launchWatch(t, profileId, admin, prepareDirectory) {
  const {path, cleanup} = await workspace(t);
  pack(path, 'out', root);
  const {demoAccounts, startDemoSources} = await moduleAt(join(path, 'out', 'Demo'), 'scripts/orgbravo-demo-data.mjs');
  const packaged = join(path, 'out', 'Center');
  const fixture = await prepareDirectory?.(path, packaged, demoAccounts[0]);
  const centerRoot = fixture?.center ?? packaged;
  const {startCenter} = await moduleAt(centerRoot, 'src/orgbravo/server.mjs');
  const {accountId, host: {roomId, awemeId, name}} = demoAccounts[0];
  const token = randomBytes(32).toString('base64url');
  const device = {id: 'td-ui', tokenHash: digest(token), accountIds: [accountId], controlAccountIds: admin ? [] : [accountId]};
  const devices = [device];
  if (fixture) devices.push({id: 'td-reader', tokenHash: digest(fixture.reader), accountIds: [accountId]});
  const sources = await startDemoSources({now: Date.now, openedAt: Date.now() - 120_000, standalone: true});
  cleanup.push(() => sources.close());
  const server = await startCenter({directory: join(path, 'center'), devices, ocean: sources.ocean,
    collectionAccountIds: [accountId], detailDirectory: fixture?.directory ?? join(path, 'directory'),
    orders: sources.orders, orderNames: {[awemeId]: name}, write: await localWriter(centerRoot, Date.now),
    now: Date.now, intervalMs: 60_000,
    maintenanceEnabled: true, liveSelection: admin, adminDeviceIds: admin ? [device.id] : []});
  cleanup.push(() => server.close());
  await server.center.tick();
  const url = await launchDesktop(path, cleanup, join(path, 'out', 'Desktop'), server.url, token, profileId);
  if (admin) {
    const selection = request => api(url, '/api/workspace', {domain: 'selection', request}, 200);
    const entry = {awemeId, enabled: true, accountIds: [accountId]};
    assert.deepEqual(await selection({action: 'list'}), {ok: true, data: {version: 0, entries: []}});
    assert.deepEqual((await api(url, '/api/state', null, 200)).rooms, []);
    await selection({action: 'refresh', accountIds: entry.accountIds});
    await server.center.tick();
    assert.equal((await selection({action: 'status'})).data.refresh.succeeded, 1);
    const saved = await selection({action: 'save', version: 0, ...entry});
    assert.deepEqual(saved, {ok: true, data: {version: 1, entries: [entry]}});
    await server.center.tick();
  }
  await api(url, '/api/watch', {accountIds: [accountId]}, 200);
  await server.center.tick();
  const state = await api(url, '/api/state', null, 200);
  assert.equal(state.rooms.find(room => room.roomId === roomId).partial, false);
  return {url, path, cleanup, accountId, roomId, awemeId, token, fixture, server};
}

test('中心包独立校验 SQLite 快照，恢复命令拒绝摘要不符的副本并清除原授权状态', async t => {
  const {url, path, token} = await launchWatch(t, null, true);
  const serverRoot = join(path, 'out', 'Center');
  const request = {domain: 'maintenance', request: {action: 'list'}};
  const deadline = AbortSignal.timeout(5000);
  let backup;
  do {
    const {data} = await api(url, '/api/workspace', request, 200);
    backup = data.backup;
    assert.equal(backup.error, null);
    if (backup.count === 0) await delay(50, undefined, {signal: deadline});
  } while (!backup.count);
  assert.equal(backup.count, 1);
  assert.ok(backup.verifiedAt >= backup.at);
  const folder = join(path, 'center', 'backups');
  const names = await readdir(folder);
  assert.equal(names.length, 1);
  const source = join(folder, names[0]);
  const hash = digest(await readFile(source));
  assert.equal(names[0], 'orgbravo-' + backup.at + '-' + hash + '.sqlite');
  const target = join(path, 'restored');
  const restore = file => run(serverRoot, [restoreEntry, '--backup', file, '--directory', target]);
  const wrong = join(folder, names[0].replace(hash, digest('无效副本')));
  await copyFile(source, wrong);
  const rejected = restore(wrong);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /恢复失败/u);
  await assert.rejects(access(target), {code: 'ENOENT'});
  const result = restore(source);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(token));
  const recovered = join(target, 'orgbravo-v2.sqlite');
  assert.equal((await lstat(recovered)).mode & 0o7777, 0o600);
  const db = new DatabaseSync(recovered, {readOnly: true});
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const record = db.prepare('SELECT backupAt, digest FROM td_maintenance_restore').get();
    assert.equal(record.backupAt, backup.at);
    assert.equal(record.digest, hash);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_center_watch').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_center_directory').get().n, 0);
  } finally {
    db.close();
  }
  assert.equal(restore(source).status, 1);
  assert.equal(digest(await readFile(source)), hash);
});

async function checkDirectory({url, path, cleanup, server, fixture}) {
  const profile = join(path, 'reader');
  await mkdir(profile, {mode: 0o700});
  const reader = await launchDesktop(profile, cleanup, join(path, 'out', 'Desktop'), server.url, fixture.reader, null);
  const pages = [];
  for (const page of [1, 2]) {
    const request = {action: 'discover', page};
    if (page === 2) request.version = pages[0].reply.data.version;
    const input = {domain: 'selection', request};
    const reply = await api(url, '/api/workspace', input, 200);
    const {data} = reply;
    assert.equal(reply.ok, true);
    assert.equal(data.tenant, 'orgbravo');
    assert.equal(data.page, page);
    assert.equal(data.total, 51);
    assert.equal(data.generatedAt, fixture.generatedAt);
    assert.equal(data.expiresAt, fixture.expiresAt);
    assert.match(data.version, /^[0-9a-f]{64}$/u);
    if (page === 2) assert.equal(data.version, request.version);
    assert.deepEqual(data.accounts.map(row => [row.accountId, row.name, row.inProject]),
      fixture.accounts.slice((page - 1) * 50, page * 50).map(row => [row.accountId, row.name, page === 2]));
    const denied = await api(reader, '/api/workspace', input, 403);
    const direct = await centerControl(server.url, fixture.reader, {action: 'workspace', ...input}, 403);
    for (const reply of [denied, direct]) {
      assert.deepEqual(Object.keys(reply), ['error']);
      assert.match(reply.error, /\p{Script=Han}/u);
      assert.doesNotMatch(reply.error, /\d{6}|sqlite|stack|localhost|127\.0\.0\.1/iu);
    }
    pages.push({input, reply});
  }
  return pages;
}

test('Chromium 独立桌面包按需加载工作台各页，只发出指定的本机只读请求', chromiumOptions, async t => {
  const lab = await launchWatch(t, null, true, directoryFixture);
  const {url, cleanup, token, awemeId, accountId, fixture, server} = lab;
  const pages = await checkDirectory(lab);
  const reads = [...workspaceReads, {domain: 'team', request: {action: 'list'}}, {domain: 'roster', request: {action: 'list'}},
    {domain: 'local', request: {action: 'check'}}];
  const allowed = new Map([['/api/workspace', reads], ['/api/managed', ['status']]]);
  const {page, issues, operations, assets, checkLearning} = await openPage(url, cleanup, allowed);
  const directoryReads = [];
  page.on('response', response => {
    if (response.url() !== url + '/api/workspace') return;
    const input = response.request().postDataJSON();
    if (['preferences', 'selection'].includes(input.domain)) directoryReads.push({input, response});
  });
  const root = page.locator('#workspace-content');
  const open = name => page.locator('#workspace-nav [data-page="' + name + '"]').click();
  const subpage = name => page.locator('#workspace-subnav [data-page="' + name + '"]');
  await page.locator('#workspace-identity').filter({hasText: '管理员'}).waitFor();
  await checkLearning();
  await open('management');
  for (const name of ['roster', 'team']) {
    if (name === 'team') await subpage(name).click();
    assert.equal(await subpage(name).getAttribute('aria-current'), 'page');
    await root.getByText(/^版本 \d+ · 北京时间/u).waitFor();
    assert.ok(assets.has('/' + name + '.js'), name);
  }
  await subpage('maintenance').click();
  await root.getByText('投手与设备授权', {exact: true}).waitFor();
  assert.equal(await root.locator('.mt-status').textContent(), '');
  await subpage('audit').click();
  await root.getByRole('heading', {name: '订单绑定操作记录', exact: true}).waitFor();
  await root.getByText(/^版本 \d+ · 北京时间/u).waitFor();
  for (const file of ['/preferences.css', '/preferences.js']) assert.ok(!assets.has(file), file);
  const expected = [{domain: 'preferences', request: {action: 'list'}}, ...pages.map(row => row.input)];
  reads.push(...expected);
  await open('preferences');
  await root.getByRole('heading', {name: '主播配置', level: 2, exact: true}).waitFor();
  const directory = root.locator('.pref-discovery');
  await directory.locator('summary').filter({hasText: '企业广告户 51 户'}).waitFor();
  assert.match(await directory.innerText(), /待纳入 50/u);
  assert.deepEqual(directoryReads.map(row => row.input), expected);
  for (const [index, {reply}] of pages.entries()) {
    const {response} = directoryReads[index + 1];
    assert.equal(response.status(), 200);
    assert.deepEqual(await response.json(), reply);
  }
  const search = root.locator('.pref-controls input');
  await search.fill(fixture.accounts[0].accountId);
  await directory.getByText('项目外 · 待纳入', {exact: true}).waitFor();
  assert.equal(await directory.getByRole('button').count(), 0);
  await search.fill(accountId);
  await directory.getByText('项目内 · 广告户已授权', {exact: true}).waitFor();
  assert.ok(await directory.getByRole('button', {name: '核验广告户 ' + accountId, exact: true}).isEnabled());
  await search.clear();
  const selected = root.locator('tr[data-aweme-id="' + awemeId + '"]');
  await selected.getByText(awemeId, {exact: true}).waitFor();
  assert.equal(await selected.locator('.pref-related').innerText(), '1');
  await selected.getByRole('button', {name: '户设置', exact: true}).waitFor();
  await selected.getByRole('button', {name: accountId}).waitFor();
  assert.equal(await selected.locator('.pref-monitor').innerText(), '已启用');
  assert.doesNotMatch(await root.innerText(), /暂无已配置的主播|尚未初始化|[¥￥]|主户/u);
  for (const file of ['/selection.css', '/selection.js']) assert.ok(!assets.has(file), file);
  const catalog = {domain: 'selection', request: {action: 'catalog'}};
  reads.push(catalog);
  await root.getByRole('button', {name: '核验关联户', exact: true}).click();
  await root.locator('.td-selection .selection-version').filter({hasText: /^版本 1$/u}).waitFor();
  assert.equal(await page.locator('#workspace-nav [aria-current="page"]').innerText(), '主播配置');
  for (const file of ['/inbox.css', '/inbox.js']) assert.ok(!assets.has(file), file);
  await open('duty');
  await root.locator('.wb-inbox[aria-busy="false"]').waitFor();
  assert.equal(await root.locator('.wb-inbox-status').textContent(), '');
  await subpage('safety').click();
  await root.getByText(/^数据时间 .*北京时间/u).waitFor();
  await subpage('settlement').click();
  await root.getByRole('heading', {name: '场次核算', exact: true}).waitFor();
  await root.getByText(/^版本 \d+ · 北京时间/u).waitFor();
  await subpage('diagnostics').click();
  await root.getByText('投手与设备授权', {exact: true}).waitFor();
  assert.equal(await root.locator('.mt-status').textContent(), '');
  for (const file of workspaceAssets) assert.ok(assets.has('/' + file), file);
  assert.ok(!(await page.content()).includes(token));
  assert.ok(!(await page.content()).includes(fixture.reader));
  assert.deepEqual(directoryReads.map(row => row.input), [...expected, catalog]);
  assert.deepEqual(await api(url, '/api/workspace', {domain: 'selection', request: {action: 'list'}}, 200),
    {ok: true, data: {version: 1, entries: [{awemeId, enabled: true, accountIds: [accountId]}]}});
  assert.equal(server.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  assert.deepEqual(operations, []);
  assert.deepEqual(issues, []);
});

test('Chromium 从独立正式版核对智擎项目，取消后未启动浏览器执行器', chromiumOptions, async t => {
  const {url, cleanup, accountId, roomId, token} = await launchWatch(t, null, false);
  const allowed = new Map([['/api/operation', ['prepare', 'cancel']], ['/api/personal', ['get']], ['/api/managed', ['status']]]);
  allowed.set('/api/workspace', workspaceReads);
  const {page, issues, operations} = await openPage(url, cleanup, allowed);
  await page.locator('#workspace-identity').filter({hasText: /^td-ui · 可申请托管$/u}).waitFor();
  await page.locator('#open-health').click();
  await page.locator('#health-queue').getByText('待核实', {exact: true}).waitFor();
  assert.deepEqual(await page.locator('#health-queue dt').allTextContents(), ['待确认', '待核实']);
  assert.deepEqual(await page.locator('#health-queue dd').allTextContents(), ['0', '0']);
  assert.deepEqual((await api(url, '/api/state', null, 200)).health.desktop, {browser: null, pending: 0, prepared: 0});
  await page.locator('#health-dialog').getByRole('button', {name: '关闭'}).click();
  const day = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  allowed.set('/api/archive', [day]);
  const [archive] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/archive'),
    page.locator('#open-archive').click(),
  ]);
  assert.equal(archive.status(), 200);
  assert.deepEqual(archive.request().postDataJSON(), {day});
  assert.equal(await page.locator('#archive-day option').count(), 30);
  await page.locator('#archive-status').filter({hasText: /当日暂无可见的已核实下播场次/u}).waitFor();
  await page.locator('#archive-close').click();
  await page.locator('#room-grid').getByRole('button', {name: /演示主播·春禾/u}).click();
  const personal = page.getByRole('button', {name: '个人目标与只读分析'});
  const [response] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/personal'),
    personal.click(),
  ]);
  assert.equal(response.status(), 200);
  assert.deepEqual(await response.json(), {ok: true, roomId, goal: null, monitor: null, records: []});
  const panel = page.locator('#insight-personal[aria-busy="false"]');
  await panel.getByRole('button', {name: '开始只读分析'}).waitFor();
  assert.equal(await panel.locator('.insight-analysis input, .insight-analysis select').count(), 0);
  await personal.click();
  await page.locator('#desk-room [data-room-mode="analysis"]').click();
  const goals = page.locator('#room-goal-dialog[open]');
  await goals.getByText('请先在工作台连接 GPT。', {exact: true}).waitFor();
  assert.ok((await goals.locator('#room-goal-context').innerText()).includes(roomId));
  assert.equal(await goals.locator('input, select, textarea').count(), 2);
  assert.ok(await goals.getByRole('button', {name: '确定'}).isDisabled());
  await goals.getByRole('button', {name: '取消'}).click();
  await goals.waitFor({state: 'hidden'});
  const decisions = page.getByRole('button', {name: '托管决策记录', exact: true});
  assert.equal(await decisions.getAttribute('aria-expanded'), 'false');
  allowed.set('/api/decisions', [roomId]);
  const [history] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/decisions'),
    decisions.click(),
  ]);
  assert.equal(history.status(), 200);
  assert.deepEqual(history.request().postDataJSON(), {roomId});
  assert.deepEqual(await history.json(), {ok: true, roomId, records: []});
  await page.locator('#insight-decisions').getByText(/暂无该场次的托管决策记录/u).waitFor();
  await decisions.click();
  assert.equal(await decisions.getAttribute('aria-expanded'), 'false');
  await page.getByRole('tab', {name: '智擎项目'}).click();
  const id = '999105000000000001';
  const row = page.locator('#detail-data').getByRole('row').filter({hasText: id});
  await row.waitFor();
  assert.equal(await row.getByRole('button', {name: /页面核对/u}).count(), 0);
  await row.getByRole('button', {name: /正式启停/u}).click();
  const dialog = page.locator('#operation-dialog');
  const prepare = dialog.getByRole('button', {name: '核对调控'});
  assert.ok(await prepare.isDisabled());
  await dialog.getByRole('radio', {name: '暂停'}).check();
  await prepare.click();
  await dialog.getByText('待确认', {exact: true}).waitFor();
  assert.deepEqual(operations, [{action: 'prepare', target: {accountId, roomId, id, edition: 'standard', enabled: false}}]);
  assert.ok(await dialog.getByRole('button', {name: '确认执行'}).isDisabled());
  assert.ok(!await dialog.locator('#confirm-impact').isChecked());
  assert.deepEqual((await api(url, '/api/state', null, 200)).health.desktop, {browser: null, pending: 0, prepared: 1});
  await dialog.getByRole('button', {name: '取消授权'}).click();
  await dialog.getByText('已取消', {exact: true}).waitFor();
  await dialog.getByRole('button', {name: '关闭', exact: true}).click();
  assert.deepEqual(operations.map(row => row.action), ['prepare', 'cancel']);
  assert.match(operations[1].requestId, /^[1-9][0-9]{0,31}$/u);
  const records = await api(url, '/api/operation', {action: 'history', accountId}, 200);
  assert.deepEqual(records.rows.map(row => [row.requestId, row.state]), [[operations[1].requestId, 'cancelled']]);
  assert.deepEqual((await api(url, '/api/state', null, 200)).health.desktop, {browser: null, pending: 0, prepared: 0});
  assert.ok(!(await page.content()).includes(token));
  assert.deepEqual(issues, []);
});

test('Chromium 已配置档案的正式桌面包只在确认前展示核对对象，关闭时未发起页面读取', chromiumOptions, async t => {
  const profileId = '企业乙合成页面核对编号';
  const {url, cleanup, accountId, roomId, token} = await launchWatch(t, profileId, false);
  const project = '999105000000000001', task = '999109000000000001';
  const inspection = await openPage(url, cleanup, new Map([['/api/managed', ['status']], ['/api/workspace', workspaceReads]]));
  const view = inspection.page;
  await view.locator('#workspace-identity').filter({hasText: /^td-ui · 可申请托管$/u}).waitFor();
  await view.locator('#room-grid').getByRole('button', {name: /演示主播·春禾/u}).click();
  const prompt = view.locator('#inspection-dialog');
  assert.equal(await view.getByRole('tab', {name: '定向溢价'}).count(), 0);
  await view.getByRole('tab', {name: '智擎项目'}).click();
  for (const id of [project, task]) {
    await view.locator('#detail-data').getByRole('row').filter({hasText: id}).getByRole('button', {name: /页面核对/u}).click();
    await prompt.getByText('单次只读', {exact: true}).waitFor();
    const context = await prompt.locator('#inspection-context').innerText();
    for (const identity of [accountId, roomId, project, id, 'demo_chunhe']) assert.ok(context.includes(identity), identity);
    assert.equal(context.includes(task), id === task);
    assert.ok(await prompt.getByRole('button', {name: '确认使用本机浏览器核对'}).isEnabled());
    await prompt.getByRole('button', {name: '关闭'}).click();
    await prompt.waitFor({state: 'hidden'});
    await prompt.locator('#inspection-context > *').first().waitFor({state: 'detached'});
  }
  await view.getByRole('tab', {name: '标准版单元'}).click();
  await view.locator('#detail-data').getByRole('row').filter({hasText: '999107000000000001'}).waitFor();
  assert.equal(await view.getByRole('button', {name: /页面核对/u}).count(), 0);
  const health = (await api(url, '/api/state', null, 200)).health;
  assert.deepEqual(health.desktop, {browser: null, pending: 0, prepared: 0, inspection: true});
  const html = await view.content();
  assert.ok(!html.includes(token) && !html.includes(profileId));
  assert.deepEqual(inspection.issues, []);
  assert.deepEqual(inspection.operations, []);
});

test('Chromium 独立加载演示包，明细仅提供预演且所有请求限定在本机演示地址', chromiumOptions, async t => {
  const {path, cleanup} = await workspace(t);
  pack(path, 'out', root);
  const {startOrgbravoDemo} = await moduleAt(join(path, 'out', 'Demo'), 'scripts/orgbravo-demo.mjs');
  const demo = await startOrgbravoDemo();
  cleanup.push(() => demo.close());
  const {page, issues, checkLearning} = await openPage(demo.url, cleanup, new Map());
  await page.getByText('离线演示 · 合成数据', {exact: true}).waitFor();
  await checkLearning();
  assert.deepEqual(await readdir(join(demo.directory, 'client')), []);
  assert.ok(await page.locator('#workspace-nav').isHidden());
  await page.locator('#room-grid').getByRole('button', {name: /演示主播·春禾/u}).click();
  const trend = page.locator('#room-insights').getByRole('slider');
  await trend.waitFor();
  assert.ok(Number(await trend.getAttribute('aria-valuemax')) >= 2);
  await trend.press('Home');
  assert.equal(await trend.getAttribute('aria-valuenow'), '1');
  await trend.press('ArrowRight');
  assert.equal(await trend.getAttribute('aria-valuenow'), '2');
  assert.equal(await page.getByRole('button', {name: '个人目标与只读分析'}).count(), 0);
  assert.equal(await page.getByRole('button', {name: '托管决策记录'}).count(), 0);
  for (const mode of ['analysis', 'managed']) {
    assert.ok(await page.locator('#desk-room [data-room-mode="' + mode + '"]').isDisabled());
  }
  assert.equal(await page.locator('#managed-fields, #analysis-accounts, #gpt-model, #goal, [data-room-create]').count(), 0);
  await page.getByRole('tab', {name: '智擎项目'}).click();
  await page.getByRole('row').filter({hasText: '演示智擎项目·直播推广'}).getByRole('button', {name: /预演/u}).first().waitFor();
  assert.equal(await page.getByRole('button', {name: /页面核对/u}).count(), 0);
  assert.ok(await page.locator('#control-tools').isHidden());
  assert.ok(await page.locator('#gpt-connect').isDisabled());
  assert.deepEqual(issues, []);
});
