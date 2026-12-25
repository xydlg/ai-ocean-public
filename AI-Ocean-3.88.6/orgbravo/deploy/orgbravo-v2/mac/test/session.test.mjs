import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmod, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile} from 'node:fs/promises';
import {createConnection, createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import test, {after, before} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {releaseBuild, releaseVersion} from '../../../../src/orgbravo/version.mjs';
import {specification} from '../../../../scripts/orgbravo-mac-build.mjs';
import {buildPattern, channelFor} from '../../../../scripts/orgbravo-update-package.mjs';
import {nodeHash, verifyNodeHash} from '../../../../scripts/orgbravo-upgrade.mjs';

const project = fileURLToPath(new URL('../../../../', import.meta.url));
const workspace = await realpath(await mkdtemp(join(tmpdir(), 'td-mac-session-')));
const release = join(workspace, '分发 2.0');
const desktop = join(release, 'Desktop');
const script = 'scripts/orgbravo-mac-session.mjs';
const environment = home => ({HOME: home, CODEX_HOME: home, TMPDIR: workspace});
const token = () => randomBytes(32).toString('base64url');
const issued = () => ({centerUrl: 'https://center.example.invalid/orgbravo/v2/', token: token()});
const local = () => ({centerUrl: 'http://127.0.0.1:0', token: token(), port: 0});
const write = (file, config) => writeFile(file, JSON.stringify(config), {mode: 0o600});
const error = reason => ({state: 'error', reason});

async function installBridge(directory) {
  await writeFile(join(directory, script), await readFile(join(project, script)), {mode: 0o600, flag: 'wx'});
}

before(async () => {
  const result = spawnSync(process.execPath, [join(project, 'scripts/orgbravo-release-pack.mjs'), '--out', release],
    {cwd: workspace, env: environment(workspace), timeout: 10_000, stdio: 'ignore'});
  assert.equal(result.status, 0, '生成隔离分发包失败');
  await installBridge(desktop);
});

after(() => rm(workspace, {recursive: true, force: true}));

function session(t, cwd, home, args) {
  const child = spawn(process.execPath, [join(cwd, script), ...args], {
    cwd, env: environment(home), stdio: 'pipe', timeout: 15_000, killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  const lines = createInterface({input: child.stdout});
  const first = Promise.race([once(lines, 'line').then(([line]) => line), closed.then(() => '')]);
  async function verify(expected) {
    const [code, signal] = await closed;
    assert.equal(signal, null);
    assert.ok(!stderr, '标准错误流应为空');
    assert.ok(stdout === JSON.stringify(expected) + '\n', '标准输出须为唯一的预期握手行');
    assert.equal(code, expected.state === 'error' ? 1 : 0);
  }
  return {first, child, verify};
}

function ownerAddress(line) {
  const url = /^\{"state":"owner","url":"(http:\/\/127\.0\.0\.1:[1-9]\d{0,4})"\}$/u.exec(line)?.[1];
  assert.ok(url, '专属实例应返回本机回环地址');
  return url;
}

async function fixture(t) {
  const home = await mkdtemp(join(workspace, '独立 主目录 '));
  const file = join(home, '.local', 'share', 'ai-ocean-public', '2.0', 'client.json');
  async function configure(config) {
    await mkdir(dirname(file), {recursive: true, mode: 0o700});
    await write(file, config);
  }
  const check = (expected, ...args) => session(t, desktop, home, args).verify(expected);
  async function owner() {
    const {first, child, verify} = session(t, desktop, home, []);
    const url = ownerAddress(await first);
    const port = Number(new URL(url).port);
    async function stop(trigger) {
      if (trigger === 'EOF') child.stdin.end();
      else assert.ok(child.kill(trigger));
      await verify({state: 'owner', url});
      const server = createServer();
      try {
        server.listen(port, '127.0.0.1');
        await once(server, 'listening');
      } finally {
        if (server.listening) await new Promise(resolve => server.close(resolve));
      }
    }
    return {url, port, stop};
  }
  return {home, file, configure, check, owner};
}

async function center(t) {
  const {startCenter} = await import(pathToFileURL(join(release, 'Center/src/orgbravo/server.mjs')));
  const {demoAccounts, startDemoSources} = await import(pathToFileURL(join(release, 'Demo/scripts/orgbravo-demo-data.mjs')));
  const sources = await startDemoSources({now: Date.now, openedAt: Date.now() - 120_000, standalone: true});
  let service;
  t.after(async () => {
    try { await service?.close(); }
    finally { await sources.close(); }
  });
  const {accountId, host: {roomId, awemeId, name}} = demoAccounts[0];
  const key = token();
  const device = {id: 'mac-session', tokenHash: createHash('sha256').update(key).digest('hex'),
    accountIds: [accountId], controlAccountIds: []};
  service = await startCenter({directory: join(workspace, '中心'), devices: [device], collectionAccountIds: device.accountIds, ocean: sources.ocean,
    orders: sources.orders, orderNames: {[awemeId]: name}, now: Date.now, intervalMs: 60_000});
  await service.center.tick();
  assert.equal(service.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  return {config: {centerUrl: service.url, token: key, port: 0}, accountId, roomId};
}

test('首次启动不创建文件，导入原始私有文件，重复导入保留原文件，冲突时拒绝覆盖', async t => {
  const {home, file, check} = await fixture(t);
  const source = join(await mkdtemp(join(workspace, '签发 文件 ')), 'client.json');
  const config = issued();
  await write(source, config);
  await chmod(source, 0o400);
  await check({state: 'import'});
  assert.deepEqual(await readdir(home), []);
  await check({state: 'imported'}, '--import', source);
  const installed = await lstat(file, {bigint: true});
  assert.equal(installed.mode & 0o7777n, 0o600n);
  assert.equal(installed.nlink, 1n);
  assert.equal((await lstat(dirname(file))).mode & 0o7777, 0o700);
  assert.ok(isDeepStrictEqual(JSON.parse(await readFile(file, 'utf8')), config));
  assert.ok(isDeepStrictEqual(JSON.parse(await readFile(source, 'utf8')), config));
  await check({state: 'imported'}, '--import', source);
  const second = join(await mkdtemp(join(workspace, '另一签发 ')), 'client.json');
  await write(second, issued());
  await check(error('import'), '--import', second);
  assert.equal((await lstat(file, {bigint: true})).ctimeNs, installed.ctimeNs);
  assert.deepEqual(await readdir(dirname(file)), ['client.json']);
});

test('导入只接受单个绝对路径，拒绝权限异常、额外选项与格式错误的设备文件', async t => {
  const {home, check} = await fixture(t);
  const source = join(await mkdtemp(join(workspace, '签发 ')), 'client.json');
  await write(source, issued());
  for (const args of [[], ['client.json'], [source, source]]) await check(error('import'), '--import', ...args);
  await chmod(source, 0o644);
  await check(error('import'), '--import', source);
  await chmod(source, 0o600);
  await write(source, {...issued(), port: 0});
  await check(error('import'), '--import', source);
  await write(source, {...issued(), centerUrl: 'https://alias.center.example.invalid/orgbravo/v2/'});
  await check(error('import'), '--import', source);
  await write(source, local());
  await check(error('import'), '--import', source);
  assert.deepEqual(await readdir(home), []);
});

test('已有配置损坏、权限错误、硬链接、悬空链接及上级目录链接均拒绝启动和覆盖', async t => {
  const {file, configure, check} = await fixture(t);
  const source = join(await mkdtemp(join(workspace, '来源 ')), 'client.json');
  await write(source, issued());
  async function reject() {
    const before = await lstat(file, {bigint: true});
    await check(error('config'));
    await check(error('import'), '--import', source);
    assert.equal((await lstat(file, {bigint: true})).ctimeNs, before.ctimeNs);
  }
  await configure({...local(), port: 65536});
  await reject();
  await writeFile(file, '{');
  await reject();
  await configure(local());
  for (const mode of [0o644, 0o700]) {
    await chmod(file, mode);
    await reject();
  }
  await chmod(file, 0o600);
  await link(file, join(dirname(file), '备份'));
  await reject();
  await unlink(file);
  await symlink(join(dirname(file), '不存在'), file);
  await reject();
  const other = await fixture(t);
  await symlink(dirname(file), join(other.home, '.local'));
  await other.check(error('config'));
  await other.check(error('import'), '--import', source);
});

test('数据目录异常仅报告启动错误', async t => {
  const {file, configure, check} = await fixture(t);
  await configure(local());
  await writeFile(join(dirname(file), 'orgbravo-client'), '', {mode: 0o600});
  await check(error('startup'));
});

test('分发依赖缺失时隐藏异常和路径，启动与导入均只返回对应错误', async t => {
  const {home, configure} = await fixture(t);
  await configure(local());
  const incomplete = await mkdtemp(join(workspace, '不完整副本 '));
  await mkdir(join(incomplete, 'scripts'), {mode: 0o700});
  await installBridge(incomplete);
  await session(t, incomplete, home, []).verify(error('startup'));
  await session(t, incomplete, home, ['--import', join(home, 'client.json')]).verify(error('import'));
});

test('握手前关闭标准输入仍只应答一次并退出', async t => {
  const {home, configure} = await fixture(t);
  await configure(local());
  const {child, first, verify} = session(t, desktop, home, []);
  child.stdin.end();
  await verify({state: 'owner', url: ownerAddress(await first)});
});

test('2.x 更新包匹配渠道，3.x 使用手动升级，Desktop 识别过渡构建，退出后沿用原 2.0 配置接管端口', async t => {
  const {home, file, configure, check, owner} = await fixture(t);
  const {inspectClient, readClientConfig} = await import(pathToFileURL(join(desktop, 'src/orgbravo/client-config.mjs')));
  const config = local();
  await configure(config);
  const settings = readClientConfig(file);
  const args = ['--out', home];
  assert.deepEqual(specification(args), specification([...args, '--version', releaseVersion]));
  assert.equal(specification(args).plist, specification([...args, '--version', releaseBuild]).plist);
  assert.equal(specification(args).manual, true);
  assert.equal(specification([...args, '--version', '2.8']).plist, specification([...args, '--version', '2.8.0']).plist);
  for (const invalid of ['2.2.00', '2.2.01', '2.2.10000', '2.3.00', '2.3.01', '2.3.10000',
    '2.4.00', '2.4.01', '2.4.10000', '2.5.00', '2.5.01', '2.5.10000', '2.6.00', '2.6.01', '2.6.10000',
    '2.7.00', '2.7.01', '2.7.10000', '2.8.00', '2.8.01', '2.8.10000', '2.9.0']) {
    assert.throws(() => channelFor(invalid), /更新清单/u);
    assert.throws(() => specification([...args, '--version', invalid]), /--version/u);
    assert.throws(() => verifyNodeHash(invalid, nodeHash), /兼容/u);
  }
  const previous = {'2.2.2': '2.2.1', '2.3.1': '2.3.0', '2.4.1': '2.4.0', '2.5.1': '2.5.0', '2.6.2': '2.6.1', '2.7.1': '2.7.0'};
  for (const [bridge, base] of Object.entries(previous)) {
    assert.throws(() => specification([...args, '--version', bridge]), /--bridge-from/u);
    assert.throws(() => specification([...args, '--version', bridge, '--bridge-from', 'base.zip']), /--bridge-from/u);
    assert.throws(() => specification([...args, '--version', base, '--bridge-from', home]), /--bridge-from/u);
  }
  assert.throws(() => specification([...args, '--version', '2.6.0', '--bridge-from', home]), /--bridge-from/u);
  assert.throws(() => specification([...args, '--version', '2.8.0', '--bridge-from', home]), /--bridge-from/u);
  for (const [version, display, build] of [
    ['2.0.2', '2.0.2', '2.0.2'], ['2.1.0', '2.1', '2.1.0'], ['2.1', '2.1', '2.1.32'],
    ['2.1.33', '2.1', '2.1.33'], ['2.2.0', '2.2', '2.2.0'], ['2.2', '2.2', '2.2.1'],
    ['2.2.2', '2.2', '2.2.2'], ['2.3', '2.3', '2.3.0'], ['2.3.1', '2.3', '2.3.1'], ['2.4', '2.4', '2.4.0'],
    ['2.4.1', '2.4', '2.4.1'], ['2.5', '2.5', '2.5.0'], ['2.5.1', '2.5', '2.5.1'], ['2.6.0', '2.6', '2.6.0'],
    ['2.6', '2.6', '2.6.1'], ['2.6.2', '2.6', '2.6.2'], ['2.7', '2.7', '2.7.0'], ['2.7.1', '2.7', '2.7.1'], ['2.8', '2.8', '2.8.0'],
    ['3.1', '3.1', '3.1.0'], ['3.2', '3.2', '3.2.0'], ['3.3', '3.3', '3.3.1'],
    [releaseVersion, releaseVersion, releaseBuild],
  ]) {
    const bridge = previous[version] ? ['--bridge-from', join(home, 'Orgbravo-' + previous[version] + '-macOS-arm64.zip')] : [];
    const {application, archive, plist} = specification([...args, '--version', version, ...bridge]);
    assert.equal(application, '企业乙投放工作台 ' + display + '.app');
    assert.equal(archive, 'Orgbravo-' + version + '-macOS-arm64.zip');
    assert.equal(buildPattern.test(build), ['2.1', '2.2', '2.3', '2.4', '2.5', '2.6', '2.7', '2.8'].includes(display));
    if (display === '2.0.2' || display.startsWith('3.')) assert.throws(() => channelFor(build), /更新清单/u);
    else assert.deepEqual(channelFor(build), {application, target: 'orgbravo-' + display + '-macOS-arm64',
      manifest: display === '2.1' ? 'latest.json' : 'latest-' + display + '.json'});
    verifyNodeHash(build, nodeHash);
    const contents = join(home, version, application, 'Contents');
    const packaged = join(contents, 'Resources/Desktop');
    await cp(desktop, packaged, {recursive: true});
    await writeFile(join(contents, 'Info.plist'), plist);
    const {startClient} = await import(pathToFileURL(join(packaged, 'src/orgbravo/client.mjs')));
    const running = await startClient(settings);
    const port = Number(new URL(running.url).port);
    const shared = build === releaseBuild;
    const installed = {...config, port};
    try {
      await configure(installed);
      assert.deepEqual(await inspectClient(readClientConfig(file)), {build, url: shared ? running.url : null});
      await check(shared ? {state: 'shared', url: running.url} : error('version'));
    } finally { await running.close(); }
    const current = await owner();
    assert.equal(current.port, port);
    await current.stop('EOF');
    assert.equal(await readFile(file, 'utf8'), JSON.stringify(installed));
  }
});

test('真实本机中心和 SQLite 读写，按配置核实同端口服务，共享进程退出保留专属实例', async t => {
  const {config, accountId, roomId} = await center(t);
  const {file, configure, check, owner} = await fixture(t);
  await configure({...config, port: Number(new URL(config.centerUrl).port)});
  await check(error('occupied'));
  await configure(config);
  const {url, port, stop} = await owner();
  const same = {...config, port};
  await configure(same);
  await check({state: 'shared', url});
  for (const different of [{token: token()}, {centerUrl: config.centerUrl + '/orgbravo/v2/'}, {profileId: '合成档案'}]) {
    await configure({...same, ...different});
    await check(error('occupied'));
  }
  const other = await fixture(t);
  await other.configure(same);
  await other.check(error('occupied'));
  await configure(same);
  await check({state: 'shared', url});
  const response = await fetch(url + '/api/state', {redirect: 'error', signal: AbortSignal.timeout(5000)});
  assert.equal(response.status, 200);
  const state = await response.json();
  assert.equal(state.company, 'orgbravo');
  assert.deepEqual(state.accounts.map(row => row.accountId), [accountId]);
  const personal = await fetch(url + '/api/personal', {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: {Origin: url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'get', roomId})});
  assert.equal(personal.status, 200);
  assert.equal((await personal.json()).roomId, roomId);
  await stop('EOF');
  const db = new DatabaseSync(join(dirname(file), 'orgbravo-client', 'personal.sqlite'), {readOnly: true});
  try { assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok'); }
  finally { db.close(); }
});

for (const trigger of ['EOF', 'SIGTERM', 'SIGHUP', 'SIGINT']) {
  test('专属实例收到 ' + trigger + ' 后关闭现有连接并释放端口', async t => {
    const {file, configure, owner} = await fixture(t);
    await configure(local());
    await chmod(file, 0o400);
    const {port, stop} = await owner();
    const socket = createConnection(port, '127.0.0.1');
    t.after(() => socket.destroy());
    await once(socket, 'connect');
    const closed = once(socket, 'close', {signal: AbortSignal.timeout(5000)});
    socket.resume();
    await stop(trigger);
    await closed;
  });
}
