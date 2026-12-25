import assert from 'node:assert/strict';
import {execFile, spawn, spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import test, {after, before} from 'node:test';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual, promisify} from 'node:util';
import {releaseBuild, releaseVersion} from '../../../../src/orgbravo/version.mjs';
import {applicationDigest} from '../../../../scripts/orgbravo-upgrade.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const builder = join(root, 'scripts/orgbravo-mac-build.mjs');
const bridge = 'scripts/orgbravo-mac-session.mjs';
const application = '企业乙投放工作台 ' + releaseVersion + '.app';
const archive = 'Orgbravo-' + releaseVersion + '-macOS-arm64.zip';
const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'td-bundle-')));
const output = join(workspace, '构建 ' + releaseVersion);
const zip = join(output, archive);
const built = join(output, application);
const extracted = join(workspace, '解压 副本');
const app = join(extracted, application);
const contents = join(app, 'Contents');
const desktop = join(contents, 'Resources/Desktop');
const runtime = join(contents, 'Helpers/node');
const launcher = join(contents, 'MacOS/Orgbravo');
const release = join(workspace, 'release');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const environment = home => ({HOME: home, TMPDIR: workspace, CFFIXED_USER_HOME: home, CODEX_HOME: home,
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8'});
const options = (home, cwd) => ({cwd, env: environment(home), encoding: 'utf8', timeout: 40_000, killSignal: 'SIGKILL'});
const token = () => randomBytes(32).toString('base64url');
const settings = port => ({centerUrl: 'http://127.0.0.1:0', token: token(), port});
const write = (file, data) => writeFileSync(file, JSON.stringify(data), {mode: 0o600});

after(() => rmSync(workspace, {recursive: true, force: true}));

function tool(program, args) {
  const result = spawnSync(program, args, options(workspace, workspace));
  assert.equal(result.status, 0, program + ' 执行失败');
  return result;
}

before(async () => {
  const execute = promisify(execFile);
  const build = () => execute(process.execPath, [builder, '--out', output],
    {...options(workspace, workspace), timeout: 300_000});
  const results = await Promise.allSettled([build(), build()]);
  const successes = results.filter(row => row.status === 'fulfilled');
  assert.equal(successes.length, 1, results.map(row => row.reason?.stderr).join(''));
  const failure = results.find(row => row.status === 'rejected').reason;
  assert.equal(failure.code, 1);
  assert.match(failure.stderr, /输出路径已存在/u);
  assert.equal(successes[0].value.stderr, '');
  const bytes = readFileSync(zip);
  assert.equal(bytes.readUInt16LE(6) & 0x800, 0x800, 'ZIP 文件名须标记为 UTF-8');
  assert.equal(successes[0].value.stdout, application + '  SHA-256 ' + applicationDigest(built) +
    '\n' + archive + '  SHA-256 ' + hash(bytes) + '\n');
  assert.deepEqual(readdirSync(workspace), ['构建 ' + releaseVersion]);
  tool(process.execPath, [join(root, 'scripts/orgbravo-release-pack.mjs'), '--out', release]);
  tool('/usr/bin/ditto', ['-x', '-k', zip, extracted]);
});

function inventory(directory) {
  const files = new Map();
  for (const path of readdirSync(directory, {recursive: true}).sort()) {
    const file = join(directory, path);
    const stat = lstatSync(file);
    assert.equal(stat.uid, process.getuid(), path);
    if (stat.isDirectory()) {
      assert.equal(stat.mode & 0o7777, 0o700, path);
      assert.ok(readdirSync(file).length, path);
      continue;
    }
    assert.ok(stat.isFile() && stat.nlink === 1, path);
    const executable = path.endsWith('.command') || ['Contents/MacOS/Orgbravo', 'Contents/Helpers/node'].includes(path);
    assert.equal(stat.mode & 0o7777, executable ? 0o700 : 0o600, path);
    const bytes = readFileSync(file);
    const paths = [workspace, root, process.execPath, '/private/tmp/', '/var/folders/'];
    if (path !== 'Contents/Helpers/node') paths.push('/Users/');
    assert.ok(!paths.some(value => bytes.includes(value)), path + ' 含本机路径');
    files.set(path, hash(bytes));
  }
  return files;
}

test('并发构建仅发布一个完整目录，归档原样保留 Desktop 和桥接脚本', () => {
  assert.equal(lstatSync(output).mode & 0o7777, 0o700);
  assert.equal(lstatSync(zip).mode & 0o7777, 0o600);
  assert.deepEqual(readdirSync(output).sort(), [application, archive].sort());
  assert.deepEqual(readdirSync(extracted), [application]);
  const files = inventory(built);
  assert.deepEqual(inventory(app), files);
  const reference = inventory(join(release, 'Desktop'));
  reference.set(bridge, hash(readFileSync(join(root, bridge))));
  for (const [path, digest] of reference) {
    const target = 'Contents/Resources/Desktop/' + path;
    assert.equal(files.get(target), digest, path);
    files.delete(target);
  }
  assert.deepEqual([...files.keys()], ['Contents/Helpers/node', 'Contents/Info.plist', 'Contents/MacOS/Orgbravo',
    'Contents/Resources/LICENSE', 'Contents/Resources/Orgbravo.icns', 'Contents/_CodeSignature/CodeResources'].sort());
  assert.equal(files.get('Contents/Helpers/node'), hash(readFileSync(process.execPath)));
  assert.equal(files.get('Contents/Resources/LICENSE'), hash(readFileSync(join(dirname(process.execPath), '..', 'LICENSE'))));
  const entries = tool('/usr/bin/tar', ['-tf', zip]).stdout.trimEnd().split('\n');
  assert.equal(entries[0], application + '/');
  assert.ok(entries.every(path => path.startsWith(application + '/') && !/(?:^|\/)\.|\.sqlite|\.json$|\.pem$/u.test(path)));
  assert.equal(new Set(entries).size, readdirSync(app, {recursive: true}).length + 1);
});

test('应用为 macOS 14 arm64 本地签名包，内置 Node 保留官方签名，图标覆盖全部尺寸', () => {
  for (const path of [built, app]) {
    tool('/usr/bin/codesign', ['--verify', '--deep', '--strict', path]);
    const details = tool('/usr/bin/codesign', ['-dv', '--verbose=4', path]).stderr;
    assert.match(details, /^Signature=adhoc$/mu);
    assert.match(details, /^Identifier=invalid\.example\.ai-ocean\.orgbravo-v2-launcher$/mu);
  }
  const signature = tool('/usr/bin/codesign', ['-dv', '--verbose=4', runtime]).stderr;
  assert.match(signature, /^TeamIdentifier=HX7739G8FX$/mu);
  assert.match(signature, /^Authority=Developer ID Application: Node\.js Foundation \(HX7739G8FX\)$/mu);
  tool('/usr/bin/codesign', ['--verify', '--strict', runtime]);
  assert.equal(tool(runtime, ['--version']).stdout, 'v24.24.0\n');
  for (const file of [launcher, runtime]) assert.equal(tool('/usr/bin/lipo', ['-archs', file]).stdout.trim(), 'arm64');
  assert.match(tool('/usr/bin/otool', ['-l', launcher]).stdout, /^\s*minos 14\.0$/mu);
  const info = JSON.parse(tool('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(contents, 'Info.plist')]).stdout);
  assert.equal(info.CFBundleExecutable, 'Orgbravo');
  assert.equal(info.CFBundleDisplayName + '.app', application);
  assert.equal(info.CFBundleName, info.CFBundleDisplayName);
  assert.equal(info.CFBundleIdentifier, 'invalid.example.ai-ocean.orgbravo-v2-launcher');
  assert.equal(info.CFBundleShortVersionString, releaseVersion);
  assert.equal(info.CFBundleVersion, releaseBuild);
  assert.equal(info.OrgbravoProtocol, '2.0');
  assert.equal(info.LSMinimumSystemVersion, '14.0');
  assert.equal(info.LSUIElement, true);
  const icons = join(workspace, 'check.iconset');
  tool('/usr/bin/iconutil', ['-c', 'iconset', join(contents, 'Resources', info.CFBundleIconFile), '-o', icons]);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const bytes = readFileSync(join(icons, 'icon_' + size + 'x' + size + (scale === 2 ? '@2x' : '') + '.png'));
      assert.equal(bytes.readUInt32BE(16), size * scale);
      assert.equal(bytes.readUInt32BE(20), size * scale);
    }
  }
});

test('拒绝已有文件、目录、链接、相对路径及多余选项，拒绝替换过的 LICENSE 并清理失败输出', () => {
  const directory = mkdtempSync(join(workspace, 'rejected-'));
  const link = join(directory, 'link');
  const file = join(directory, 'existing');
  const target = join(directory, 'new');
  writeFileSync(file, '原有文件', {flag: 'wx', mode: 0o600});
  symlinkSync(file, link);
  const rejected = [[], ['--out'], ['--out', 'out'], ['--out', output], ['--out', file], ['--out', link],
    ['--out', join(directory, 'missing', 'out')], ['--out', target, '--out', target], ['--out', target, '--config', file],
    ...['relative', link, file, '/private/tmp'].map(cache => ['--out', target, '--module-cache', cache])];
  for (const args of rejected) {
    const result = spawnSync(process.execPath, [builder, ...args], options(directory, directory));
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readFileSync(file, 'utf8'), '原有文件');
  assert.deepEqual(readdirSync(directory).sort(), ['existing', 'link']);
  for (const [version, base] of [['2.2.2', '2.2.1'], ['2.3.1', '2.3.0'], ['2.4.1', '2.4.0'], ['2.5.1', '2.5.0'], ['2.6.2', '2.6.1'], ['2.7.1', '2.7.0']]) {
    const wrong = spawnSync(process.execPath, [builder, '--version', version, '--bridge-from', zip, '--out', target],
      options(directory, directory));
    assert.equal(wrong.status, 1);
    assert.ok(wrong.stderr.includes('原始 ' + base + ' Mac ZIP'));
    assert.equal(existsSync(target), false);
  }
  const bin = join(directory, 'bin');
  mkdirSync(bin, {mode: 0o700});
  const node = join(bin, 'node');
  copyFileSync(process.execPath, node);
  chmodSync(node, 0o700);
  writeFileSync(join(directory, 'LICENSE'), '合成文件', {mode: 0o600});
  const result = spawnSync(node, [builder, '--out', target], options(directory, directory));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /LICENSE/u);
  assert.ok(!existsSync(target));
});

function fixture() {
  const home = mkdtempSync(join(workspace, '隔离 主目录 '));
  const folder = join(home, '.local/share/ai-ocean-public/2.0');
  const file = join(folder, 'client.json');
  function configure(config) {
    mkdirSync(folder, {recursive: true, mode: 0o700});
    write(file, config);
  }
  function check(status, message) {
    const result = spawnSync(launcher, ['--check'], options(home, home));
    assert.equal(result.status, status);
    assert.ok(!result.stderr && result.stdout === message + '\n', '诊断应只输出指定的中文结果');
  }
  return {home, file, folder, configure, check};
}

test('真实 Swift 诊断在无配置时退出，遇到损坏、权限异常或软链接时保留原配置', () => {
  const {home, folder, file, configure, check} = fixture();
  check(0, '本机尚未配置企业乙设备。');
  assert.ok(!existsSync(folder));
  function reject() {
    const before = lstatSync(file, {bigint: true});
    check(1, '本机设备配置无效，请检查配置文件和目录权限。');
    assert.equal(lstatSync(file, {bigint: true}).ctimeNs, before.ctimeNs);
    assert.deepEqual(readdirSync(folder), ['client.json']);
  }
  configure({port: 0});
  reject();
  configure(settings(0));
  chmodSync(file, 0o644);
  reject();
  unlinkSync(file);
  const other = join(home, 'other');
  write(other, settings(0));
  symlinkSync(other, file);
  reject();
});

test('归档内置 Node 仅导入有效的合成设备文件，拒绝冲突时保留已导入的配置', () => {
  const {home, file, folder} = fixture();
  const source = join(mkdtempSync(join(workspace, '合成 文件 ')), 'client.json');
  const config = {centerUrl: 'https://center.example.invalid/orgbravo/v2/', token: token()};
  function run(status, message) {
    const result = spawnSync(runtime, [join(desktop, bridge), '--import', source], options(home, desktop));
    assert.equal(result.status, status);
    assert.ok(!result.stderr && result.stdout === JSON.stringify(message) + '\n', '导入应只返回规定的状态行');
  }
  write(source, {...config, port: 0});
  run(1, {state: 'error', reason: 'import'});
  write(source, {...config, centerUrl: 'https://alias.center.example.invalid/orgbravo/v2/'});
  run(1, {state: 'error', reason: 'import'});
  assert.ok(!existsSync(file));
  write(source, config);
  run(0, {state: 'imported'});
  const installed = lstatSync(file, {bigint: true});
  assert.equal(installed.mode & 0o7777n, 0o600n);
  write(source, {...config, token: token()});
  run(1, {state: 'error', reason: 'import'});
  assert.equal(lstatSync(file, {bigint: true}).ctimeNs, installed.ctimeNs);
  assert.deepEqual(readdirSync(folder), ['client.json']);
  assert.ok(isDeepStrictEqual(JSON.parse(readFileSync(file, 'utf8')), config));
});

async function bindAndClose(port) {
  const server = createServer();
  try {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}

test('诊断模式启动专属服务，退出前释放端口，数据目录错误时返回非零', async () => {
  const {folder, configure, check} = fixture();
  const port = await bindAndClose(0);
  configure(settings(port));
  check(0, '已启动并关闭本次创建的企业乙服务。');
  assert.equal(await bindAndClose(port), port);
  const data = join(folder, 'orgbravo-client');
  assert.equal(lstatSync(data).mode & 0o7777, 0o700);
  chmodSync(data, 0o755);
  check(1, '本机服务启动失败，请检查应用是否完整。');
});

test('后台诊断保持专属服务，主动退出返回零，子进程意外停止返回非零且释放监听端口', async t => {
  const {home, configure, check} = fixture();
  const port = await bindAndClose(0);
  configure(settings(port));
  for (const normal of [true, false]) {
    const child = spawn(launcher, ['--background', '--diagnose'], {...options(home, home), stdio: 'pipe'});
    const closed = once(child, 'close');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    });
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const lines = createInterface({input: child.stdout});
    const [first] = await once(lines, 'line', {signal: AbortSignal.timeout(15_000)});
    const match = /^后台服务已就绪 ([1-9]\d*) (http:\/\/127\.0\.0\.1:[1-9]\d{0,4})$/u.exec(first);
    assert.ok(match);
    assert.equal(match[2], 'http://127.0.0.1:' + port);
    check(0, '已核实本机已有的企业乙服务。');
    const response = await fetch(match[2], {redirect: 'error', signal: AbortSignal.timeout(5000)});
    assert.equal(response.status, 200);
    await response.text();
    const last = once(lines, 'line', {signal: AbortSignal.timeout(10_000)});
    assert.equal(child.exitCode, null);
    if (normal) assert.ok(child.kill('SIGTERM'));
    else assert.ok(process.kill(Number(match[1]), 'SIGTERM'));
    assert.deepEqual(await last, [normal ? '已启动并关闭本次创建的企业乙服务。' : '本机服务意外退出，请重新打开企业乙投放工作台。']);
    assert.deepEqual(await closed, [normal ? 0 : 1, null]);
    assert.equal(errors, '');
    assert.equal(await bindAndClose(port), port);
  }
});

test('共享诊断只复用同一配置的真实服务，退出后保留本机 HTTP 和 SQLite，关闭后可重新绑定', async t => {
  const {home, folder, configure, check} = fixture();
  const config = settings(0);
  configure(config);
  const child = spawn(runtime, [join(desktop, bridge)], {...options(home, desktop), stdio: 'pipe'});
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
  });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const lines = createInterface({input: child.stdout});
  const line = await Promise.race([once(lines, 'line').then(([text]) => text), closed.then(() => '')]);
  const url = /^\{"state":"owner","url":"(http:\/\/127\.0\.0\.1:[1-9]\d{0,4})"\}$/u.exec(line)?.[1];
  assert.ok(url, '专属服务须返回本机回环地址');
  const port = Number(new URL(url).port);
  configure({...config, port});
  check(0, '已核实本机已有的企业乙服务。');
  configure(settings(port));
  check(1, '本机端口已被占用，请检查端口设置。');
  configure({...config, port});
  check(0, '已核实本机已有的企业乙服务。');
  const page = await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(5000)});
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('<title>企业乙 ' + releaseVersion + ' 投放工作台</title>'));
  assert.ok(html.includes('<span class="brand-name">企业乙 <span>' + releaseVersion + '</span></span>'));
  for (const file of ['learning.css', 'learning.js']) {
    const asset = await fetch(url + '/' + file, {redirect: 'error', signal: AbortSignal.timeout(5000)});
    assert.equal(asset.status, 200, file);
    assert.equal(hash(await asset.bytes()), hash(readFileSync(join(root, 'src/orgbravo/web', file))), file);
  }
  const response = await fetch(url + '/api/personal', {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: {Origin: url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'stop', roomId: '999000000000000001'})});
  assert.equal(response.status, 200);
  assert.equal((await response.json()).roomId, '999000000000000001');
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert.ok(!stderr);
  assert.equal(await bindAndClose(port), port);
  const db = new DatabaseSync(join(folder, 'orgbravo-client/personal.sqlite'), {readOnly: true});
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM personal_goals').get().count, 0);
  } finally { db.close(); }
  tool('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
});
