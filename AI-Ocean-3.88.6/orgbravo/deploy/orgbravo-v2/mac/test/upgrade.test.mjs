import assert from 'node:assert/strict';
import {execFile, spawn, spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {appendFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {createInterface} from 'node:readline';
import test, {after, before} from 'node:test';
import {promisify} from 'node:util';
import {applicationDigest, checkUpgrade, developerRequirement} from '../../../../scripts/orgbravo-upgrade.mjs';

const root = join(import.meta.dirname, '../../../..');
const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'td-updates-')));
const moduleCache = mkdtempSync(join(workspace, 'swift-modules-'));
const builder = join(root, 'scripts/orgbravo-mac-build.mjs');
const updater = join(root, 'scripts/orgbravo-upgrade.mjs');
const options = home => ({cwd: home, timeout: 120_000, encoding: 'utf8', env: {HOME: home, TMPDIR: workspace,
  CFFIXED_USER_HOME: home, CODEX_HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8'}});
const runtime = app => join(app, 'Contents/Helpers/node');
const script = (app, name) => join(app, 'Contents/Resources/Desktop/scripts/orgbravo-' + name + '.mjs');
let old, next, patch, patch2, patch3, patch4, patch5, patch6, patch7, patch8, patch9, patch10, patch11, patch12, patch13, previous, latest, online;

let last21, first22, patch22;

async function build(version) {
  const out = join(workspace, version);
  const {stdout, stderr} = await promisify(execFile)(process.execPath,
    [builder, '--out', out, '--version', version, '--module-cache', moduleCache],
    {...options(workspace), timeout: 300_000});
  assert.equal(stderr, '');
  const display = version === '2.0.2' ? version : version.slice(0, 3);
  const name = '企业乙投放工作台 ' + display + '.app';
  const candidate = join(out, name);
  const sha256 = applicationDigest(candidate);
  assert.equal(stdout.split('\n')[0], name + '  SHA-256 ' + sha256);
  const extracted = mkdtempSync(join(workspace, 'extracted-'));
  const zip = join(out, 'Orgbravo-' + version + '-macOS-arm64.zip');
  assert.equal(spawnSync('/usr/bin/ditto', ['-x', '-k', zip, extracted], options(workspace)).status, 0);
  const unpacked = join(extracted, name);
  assert.equal(applicationDigest(unpacked), sha256);
  const info = spawnSync(runtime(unpacked), [script(unpacked, 'release-launch'), '--version'], options(workspace));
  assert.equal(info.status, 0, info.stderr);
  assert.deepEqual(JSON.parse(info.stdout), {version: display, build: version, protocol: '2.0'});
  return {candidate: unpacked, sha256};
}

before(async () => {
  old = await build('2.0.2');
  next = await build('2.1.0');
  patch = await build('2.1.1');
  patch2 = await build('2.1.2');
  patch3 = await build('2.1.3');
  patch4 = await build('2.1.4');
  patch5 = await build('2.1.5');
  patch6 = await build('2.1.6');
  patch7 = await build('2.1.7');
  patch8 = await build('2.1.8');
  patch9 = await build('2.1.9');
  patch10 = await build('2.1.10');
  patch11 = await build('2.1.11');
  patch12 = await build('2.1.12');
  patch13 = await build('2.1.13');
  previous = await build('2.1.14');
  latest = await build('2.1.15');
  online = await build('2.1.16');
  last21 = await build('2.1.32');
  first22 = await build('2.2.0');
  patch22 = await build('2.2.1');
});
after(() => rmSync(workspace, {recursive: true, force: true}));

function fixture(initial = old) {
  const home = mkdtempSync(join(workspace, '工作目录 '));
  const current = join(home, '企业乙工作台.app');
  cpSync(initial.candidate, current, {recursive: true});
  const folder = join(home, '.local/share/ai-ocean-public/2.0');
  mkdirSync(folder, {recursive: true, mode: 0o700});
  const file = join(folder, 'client.json');
  const config = {centerUrl: 'http://127.0.0.1:0', token: randomBytes(32).toString('base64url'), port: 0};
  function configure(value) { writeFileSync(file, JSON.stringify(value), {mode: 0o600}); }
  configure(config);
  function session(args, status) {
    const result = spawnSync(runtime(current), [script(current, 'mac-session'), ...args], options(home));
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  }
  return {home, current, file, config, configure, session};
}

test('拒绝未核实来源、相同版本、降级、链接、篡改内容和协议不兼容的真实应用', () => {
  const {home, current} = fixture();
  const required = '-R=' + developerRequirement('ABCD123456');
  const formal = spawnSync('/usr/bin/codesign', ['--verify', '--strict', required, next.candidate], options(home));
  assert.notEqual(formal.status, 0);
  assert.match(formal.stderr, /requirement/u);
  for (const sha256 of [undefined, '0'.repeat(64), old.sha256]) {
    assert.throws(() => checkUpgrade({current, candidate: next.candidate, sha256}), /签名/u);
  }
  for (const app of [current, next.candidate]) assert.throws(() => checkUpgrade({current: app, ...old}), /更新/u);
  const link = join(home, 'link.app');
  symlinkSync(next.candidate, link);
  assert.throws(() => checkUpgrade({current, ...next, candidate: link}), /结构/u);
  const candidate = join(home, 'modified.app');
  cpSync(next.candidate, candidate, {recursive: true});
  appendFileSync(script(candidate, 'mac-session'), '\n');
  assert.throws(() => checkUpgrade({current, candidate, sha256: applicationDigest(candidate)}), /签名/u);
  const plist = join(candidate, 'Contents/Info.plist');
  writeFileSync(plist, readFileSync(plist, 'utf8').replace('OrgbravoProtocol</key><string>2.0', 'OrgbravoProtocol</key><string>3.0'));
  assert.equal(spawnSync('/usr/bin/codesign', ['--sign', '-', '--force', '--timestamp=none', candidate], options(home)).status, 0);
  assert.throws(() => checkUpgrade({current, candidate, sha256: applicationDigest(candidate)}), /协议/u);
  assert.equal(applicationDigest(current), old.sha256);
});

test('安装子进程独占更新锁，强杀后可重试升级和回退，保留旧版目录锁和异常条目', async t => {
  const {home, current, file} = fixture();
  const before = readFileSync(file);
  const digest = createHash('sha256').update(basename(current)).digest('hex').slice(0, 20);
  const lock = join(home, '.orgbravo-' + digest + '.lock');
  const install = [updater, '--install', '--current', current, '--candidate', next.candidate, '--sha256', next.sha256];
  const rollback = [updater, '--rollback', '--current', current];
  function blocked() {
    const prior = lstatSync(lock, {bigint: true});
    const result = spawnSync(process.execPath, rollback, {...options(home), timeout: 5000, killSignal: 'SIGKILL'});
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /正在更新/u);
    assert.equal(lstatSync(lock, {bigint: true}).ino, prior.ino);
  }
  const child = spawn(process.execPath, install, {...options(home), timeout: 30_000, killSignal: 'SIGKILL'});
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  await t.waitFor(() => assert.ok(existsSync(lock)), {interval: 5, timeout: 10_000});
  assert.ok(child.kill('SIGSTOP'));
  assert.ok(lstatSync(lock).isFile());
  assert.equal(lstatSync(lock).mode & 0o7777, 0o600);
  assert.throws(() => mkdirSync(lock), {code: 'EEXIST'});
  blocked();
  assert.ok(child.kill('SIGKILL'));
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  assert.ok(existsSync(lock));
  assert.equal(applicationDigest(current), old.sha256);
  for (const [args, expected] of [[install, next.sha256], [rollback, old.sha256]]) {
    const result = spawnSync(process.execPath, args, options(home));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(applicationDigest(current), expected);
    assert.equal(existsSync(lock), false);
  }
  for (const create of [() => symlinkSync(file, lock), () => linkSync(file, lock),
    () => writeFileSync(lock, '保留', {mode: 0o600})]) {
    create();
    blocked();
    unlinkSync(lock);
  }
  mkdirSync(lock, {mode: 0o700});
  blocked();
  assert.deepEqual(readdirSync(lock), []);
  assert.deepEqual(readFileSync(file), before);
});

test('从菜单桥接脚本核验、升级及回退，保留设备文件，拒绝重复回退', () => {
  const {home, current, file, session} = fixture();
  function checkBackground() {
    const result = spawnSync(join(current, 'Contents/MacOS/Orgbravo'), ['--background', '--check'], options(home));
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '已启动并关闭本次创建的企业乙服务。\n');
    assert.equal(result.stderr, '');
  }
  const before = readFileSync(file);
  const selected = [next.candidate, next.sha256];
  assert.deepEqual(session(['--check-update', ...selected], 0), {state: 'available', build: '2.1.0', sha256: next.sha256});
  assert.equal(applicationDigest(current), old.sha256);
  assert.deepEqual(session(['--install', ...selected], 0), {state: 'updated', build: '2.1.0'});
  assert.equal(applicationDigest(current), next.sha256);
  checkBackground();
  assert.deepEqual(session(['--rollback'], 0), {state: 'updated', build: '2.0.2'});
  assert.equal(applicationDigest(current), old.sha256);
  checkBackground();
  assert.deepEqual(session(['--rollback'], 1), {state: 'error', reason: 'upgrade'});
  assert.deepEqual(readdirSync(home).sort(), ['.local', '企业乙工作台.app']);
  assert.deepEqual(readFileSync(file), before);
});

function checkPatch(initial, update, from, to) {
  const {current, file, session} = fixture(initial);
  const before = readFileSync(file);
  const selected = [update.candidate, update.sha256];
  assert.deepEqual(checkUpgrade({current, ...update}),
    {current: from, available: to, protocol: '2.0', sha256: update.sha256});
  assert.deepEqual(session(['--check-update', ...selected], 0), {state: 'available', build: to, sha256: update.sha256});
  assert.deepEqual(session(['--install', ...selected], 0), {state: 'updated', build: to});
  assert.equal(applicationDigest(current), update.sha256);
  assert.deepEqual(readFileSync(file), before);
  assert.throws(() => checkUpgrade({current, ...initial}), /更新/u);
  assert.deepEqual(session(['--rollback'], 0), {state: 'updated', build: from});
  assert.equal(applicationDigest(current), initial.sha256);
  assert.deepEqual(readFileSync(file), before);
}

test('2.1.0 升至同名应用 2.1.1，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(next, patch, '2.1.0', '2.1.1'));
test('2.1.1 升至同名应用 2.1.2，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(patch, patch2, '2.1.1', '2.1.2'));
test('2.1.2 升至同名应用 2.1.3，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(patch2, patch3, '2.1.2', '2.1.3'));
test('2.1.3 升至同名应用 2.1.4，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(patch3, patch4, '2.1.3', '2.1.4'));
test('2.1.4 升至同名应用 2.1.5，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(patch4, patch5, '2.1.4', '2.1.5'));
test('2.1.5 升至同名应用 2.1.6，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(patch5, patch6, '2.1.5', '2.1.6'));
test('2.1.6 升至同名应用 2.1.7，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(patch6, patch7, '2.1.6', '2.1.7'));
test('2.1.7 升至同名应用 2.1.8，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(patch7, patch8, '2.1.7', '2.1.8'));
test('2.1.8 升至同名应用 2.1.9，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(patch8, patch9, '2.1.8', '2.1.9'));
test('2.1.9 升至同名应用 2.1.10，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(patch9, patch10, '2.1.9', '2.1.10'));
test('2.1.10 升至同名应用 2.1.11，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(patch10, patch11, '2.1.10', '2.1.11'));
test('2.1.11 升至同名应用 2.1.12，原配置不变，禁止降级安装并可按原摘要回退',
  () => checkPatch(patch11, patch12, '2.1.11', '2.1.12'));
test('2.1.12 升至同名应用 2.1.13，配置不变，拒绝降级并可按摘要回退',
  () => checkPatch(patch12, patch13, '2.1.12', '2.1.13'));
test('2.1.13 升至同名应用 2.1.14，配置不变，拒绝降级并可按摘要回退',
  () => checkPatch(patch13, previous, '2.1.13', '2.1.14'));
test('2.1.14 升至同名应用 2.1.15，配置不变，拒绝降级并可按摘要回退',
  () => checkPatch(previous, latest, '2.1.14', '2.1.15'));

test('2.1.15 升至支持自动更新的 2.1.16，可回退并保留配置',
  () => checkPatch(latest, online, '2.1.15', '2.1.16'));

test('2.1.32 本地升级到 2.2.0，保留 2.0 配置，禁止降级安装并按摘要回退',
  () => checkPatch(last21, first22, '2.1.32', '2.2.0'));

test('2.2.0 升至同名应用 2.2.1，保留 2.0 配置，禁止降级安装并按摘要回退',
  () => checkPatch(first22, patch22, '2.2.0', '2.2.1'));

test('旧版 2.0.0 允许缺少协议字段，拒绝不兼容协议，升级后可回退到原签名应用', () => {
  const {home, current, file} = fixture();
  const before = readFileSync(file);
  const plist = join(current, 'Contents/Info.plist');
  const legacy = readFileSync(plist, 'utf8').replaceAll('2.0.2', '2.0')
    .replace('CFBundleVersion</key><string>2.0<', 'CFBundleVersion</key><string>2.0.0<');
  function sign(protocol) {
    writeFileSync(plist, legacy.replace('<key>OrgbravoProtocol</key><string>2.0</string>', protocol));
    assert.equal(spawnSync('/usr/bin/codesign', ['--sign', '-', '--force', '--timestamp=none', current], options(home)).status, 0);
  }
  sign('<key>OrgbravoProtocol</key><string>3.0</string>');
  assert.throws(() => checkUpgrade({current, ...next}), /协议/u);
  sign('');
  const digest = applicationDigest(current);
  assert.deepEqual(checkUpgrade({current, ...next}), {current: '2.0.0', available: '2.1.0', protocol: '2.0', sha256: next.sha256});
  const install = spawnSync(process.execPath, [updater, '--install', '--current', current, '--candidate', next.candidate,
    '--sha256', next.sha256], options(home));
  assert.equal(install.status, 0, install.stderr);
  assert.deepEqual(JSON.parse(install.stdout), {build: '2.1.0', previous: '2.0.0'});
  const rollback = spawnSync(process.execPath, [updater, '--rollback', '--current', current], options(home));
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.deepEqual(JSON.parse(rollback.stdout), {build: '2.0.0'});
  assert.equal(applicationDigest(current), digest);
  assert.deepEqual(readFileSync(file), before);
});

test('无效配置导致新版启动失败时自动恢复原应用，清理暂存目录', () => {
  const {home, current, file} = fixture();
  writeFileSync(file, '{');
  const result = spawnSync(process.execPath, [updater, '--install', '--current', current, '--candidate', next.candidate,
    '--sha256', next.sha256], options(home));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /启动检查失败，已恢复原应用/u);
  assert.equal(applicationDigest(current), old.sha256);
  assert.equal(readFileSync(file, 'utf8'), '{');
  assert.deepEqual(readdirSync(home).sort(), ['.local', '企业乙工作台.app']);
});

test('回退时发现副本已被替换，保留当前应用', () => {
  const {current, home, session} = fixture();
  assert.deepEqual(session(['--install', next.candidate, next.sha256], 0), {state: 'updated', build: '2.1.0'});
  const backup = readdirSync(home).find(name => name.endsWith('.previous'));
  const saved = join(home, backup, 'previous.app');
  appendFileSync(script(saved, 'mac-session'), '\n');
  assert.equal(spawnSync('/usr/bin/codesign', ['--sign', '-', '--force', '--timestamp=none', saved], options(home)).status, 0);
  assert.deepEqual(session(['--rollback'], 1), {state: 'error', reason: 'upgrade'});
  assert.equal(applicationDigest(current), next.sha256);
});

async function startListener(t, home, app) {
  const child = spawn(runtime(app), [script(app, 'mac-session')], {...options(home), stdio: 'pipe'});
  const closed = once(child, 'close');
  async function stop() {
    if (!child.stdin.writableEnded) child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  }
  t.after(stop);
  const lines = createInterface({input: child.stdout});
  const [line] = await once(lines, 'line', {signal: AbortSignal.timeout(10_000)});
  const {state, url} = JSON.parse(line);
  assert.equal(state, 'owner');
  return {url, stop};
}

async function checkListener(t, installed, candidate, expected) {
  const {home, current, file, config, configure} = fixture(installed);
  const {url, stop} = await startListener(t, home, current);
  configure({...config, port: Number(new URL(url).port)});
  const before = readFileSync(file);
  const response = spawnSync(runtime(candidate), [script(candidate, 'mac-session')], options(home));
  assert.equal(response.status, 1);
  assert.deepEqual(JSON.parse(response.stdout), {state: 'error', reason: 'version'});
  const launch = spawnSync(runtime(candidate), [script(candidate, 'release-launch'), '--config', file], options(home));
  assert.equal(launch.status, 1);
  assert.equal(launch.stdout, '');
  assert.ok(launch.stderr.includes(expected + ' 正在运行'), launch.stderr);
  assert.equal((await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(5000)})).status, 200);
  await stop();
  const replacement = await startListener(t, home, candidate);
  assert.equal(replacement.url, url);
  assert.equal((await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(5000)})).status, 200);
  assert.deepEqual(readFileSync(file), before);
}

test('两版使用相同设备和端口时拒绝打开旧监听器，原服务保持可用', t => checkListener(t, old, next.candidate, '2.0.2'));
test('2.1.1 识别同设备端口的 2.1.0，保留旧服务且拒绝混用', t => checkListener(t, next, patch.candidate, '2.1.0'));
test('2.1.2 识别同设备端口的 2.1.1，旧版退出后沿用原配置接管', t => checkListener(t, patch, patch2.candidate, '2.1.1'));
test('2.1.3 识别同设备端口的 2.1.2，旧版退出后沿用原配置接管', t => checkListener(t, patch2, patch3.candidate, '2.1.2'));
test('2.1.4 识别同设备端口的 2.1.3，旧版退出后沿用原配置接管', t => checkListener(t, patch3, patch4.candidate, '2.1.3'));
test('2.1.5 识别同设备端口的 2.1.4，旧版退出后沿用原配置接管', t => checkListener(t, patch4, patch5.candidate, '2.1.4'));
test('2.1.6 识别同设备端口的 2.1.5，旧版退出后沿用原配置接管', t => checkListener(t, patch5, patch6.candidate, '2.1.5'));
test('2.1.7 识别同设备端口的 2.1.6，旧版退出后沿用原配置接管', t => checkListener(t, patch6, patch7.candidate, '2.1.6'));
test('2.1.8 识别同设备端口的 2.1.7，旧版退出后沿用原配置接管', t => checkListener(t, patch7, patch8.candidate, '2.1.7'));
test('2.1.9 识别同设备端口的 2.1.8，旧版退出后沿用原配置接管', t => checkListener(t, patch8, patch9.candidate, '2.1.8'));
test('2.1.10 识别同设备端口的 2.1.9，旧版退出后沿用原配置接管', t => checkListener(t, patch9, patch10.candidate, '2.1.9'));
test('2.1.11 识别同设备端口的 2.1.10，旧版退出后沿用原配置接管', t => checkListener(t, patch10, patch11.candidate, '2.1.10'));
test('2.1.12 识别同设备端口的 2.1.11，旧版退出后沿用原配置接管', t => checkListener(t, patch11, patch12.candidate, '2.1.11'));
test('2.1.13 识别同设备端口的 2.1.12，旧版退出后沿用原配置接管', t => checkListener(t, patch12, patch13.candidate, '2.1.12'));
test('2.1.14 识别同设备端口的 2.1.13，旧版退出后沿用原配置接管', t => checkListener(t, patch13, previous.candidate, '2.1.13'));
test('2.1.15 识别同设备端口的 2.1.14，旧版退出后沿用原配置接管', t => checkListener(t, previous, latest.candidate, '2.1.14'));
test('2.1.16 识别同设备端口的 2.1.15，旧版退出后沿用原配置接管', t => checkListener(t, latest, online.candidate, '2.1.15'));
test('2.2.0 识别同设备端口的 2.1.32，旧版退出后沿用原配置接管', t => checkListener(t, last21, first22.candidate, '2.1.32'));
test('2.2.1 识别同设备端口的 2.2.0，旧版退出后沿用原配置接管', t => checkListener(t, first22, patch22.candidate, '2.2.0'));
