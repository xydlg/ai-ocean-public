import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {createHash, generateKeyPairSync, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {chmod, copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {get} from 'node:https';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, isAbsolute, join, relative} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {demoAccounts, startDemoSources} from '../../../../scripts/orgbravo-demo-data.mjs';
import {readSources, writeRelease} from '../../../../scripts/orgbravo-release-files.mjs';
import {channelFor} from '../../../../scripts/orgbravo-update-package.mjs';
import {applicationDigest, inspect} from '../../../../scripts/orgbravo-upgrade.mjs';
import {startCenter} from '../../../../src/orgbravo/server.mjs';
import {tlsIdentity} from '../../../../tests/orgbravo-test-tls.mjs';

const run = promisify(execFile);
const root = join(import.meta.dirname, '../../../..');
const bridge = 'scripts/orgbravo-mac-session.mjs';
const notes = '改进企业乙工作台的更新体验';
const publicKeyFile = 'scripts/orgbravo-update-key.mjs';
const save = (path, value) => writeFile(path, value, {flag: 'wx', mode: 0o600});

async function testCopy(input, app, work, version, options) {
  assert.ok(isAbsolute(input), '请指定已构建应用的绝对路径');
  await cp(input, app, {recursive: true, force: false, errorOnExist: true});
  const {build, sha256} = inspect(app);
  assert.equal(build, version);
  if (version === '2.1.32') {
    assert.equal(sha256, 'b63a2663d4a7c9f4b881912ac49a0626c368c98a7185f30c2240a9d39e8ad0c1',
      '请使用已发布的 2.1.32 原包');
  }
  if (version === '2.2.1') {
    assert.equal(sha256, '71ac06b1be7139e0f838cf0debf28f51c3e3d58c66e7b4dd96844e7e633fcec5',
      '请使用已发布的 2.2.1 原包');
  }
  if (version === '2.3.0') {
    assert.equal(sha256, '41a8f7e54919b6fb58e25c04f303ae67dc30890836614542912299d9b92bfc65',
      '请使用已发布的 2.3.0 原包');
  }
  if (version === '2.4.0') {
    assert.equal(sha256, 'de7b1eb28a007936eaa5d8a9ba0663ead363da76ae2acddf90bb02b61bfc273f',
      '请使用已发布的 2.4.0 原包');
  }
  if (version === '2.5.0') {
    assert.equal(sha256, 'a264344c69f5298782ad8036d7de0e168c27bd871b31d91392a2a0c2b6f17437',
      '请使用已发布的 2.5.0 原包');
  }
  if (version === '2.6.1') {
    assert.equal(sha256, 'fadddccd04c9d77d9f5e6b21e6d4a712d25c7155f1d40281d77707ec75a639eb',
      '请使用已发布的 2.6.1 原包');
  }
  await copyFile(join(work, 'source', publicKeyFile), join(app, 'Contents/Resources/Desktop', publicKeyFile));
  await run('/usr/bin/codesign', ['--sign', '-', '--force', '--timestamp=none', app], options);
}

async function packages(work, options, versions, channels, prebuilt) {
  const source = join(work, 'source'), key = join(work, 'signing.key');
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  await save(key, privateKey.export({format: 'pem', type: 'pkcs8'}));
  const pinned = publicKey.export({format: 'der', type: 'spki'}).toString('base64');
  const files = await readSources(['deploy/orgbravo-v2/mac/main.swift', 'deploy/orgbravo-v2/mac/Icon.swift',
    bridge, 'scripts/orgbravo-online.mjs', 'scripts/orgbravo-update-package.mjs', publicKeyFile,
    '打开投放看板.command', '导入企业乙设备.command']);
  files.set(publicKeyFile, `export const updatePublicKey = '${pinned}';\n`);
  for (const tool of ['mac-build', 'sign-update', 'release-files']) {
    const file = 'scripts/orgbravo-' + tool + '.mjs';
    files.set(file, await readFile(join(root, file)));
  }
  await writeRelease(source, files);
  const published = join(work, 'www/orgbravo/mac');
  await mkdir(published, {recursive: true, mode: 0o700});
  const moduleCache = await mkdtemp(join(work, 'swift-modules-'));
  for (const version of versions) {
    const out = join(work, version);
    if (prebuilt?.[version]) {
      const name = '企业乙投放工作台 ' + version.slice(0, 3) + '.app';
      await mkdir(out, {mode: 0o700});
      await testCopy(prebuilt[version], join(out, name), work, version, options);
      await run('/usr/bin/tar', ['--format=zip', '--options', 'zip:hdrcharset=UTF-8', '--no-mac-metadata', '--no-acls',
        '--no-xattrs', '--uid', '0', '--gid', '0', '-cf', 'Orgbravo-' + version + '-macOS-arm64.zip', name],
      {...options, cwd: out});
    } else {
      const original = {'2.2.2': '2.2.1', '2.3.1': '2.3.0', '2.4.1': '2.4.0', '2.5.1': '2.5.0', '2.6.2': '2.6.1'}[version];
      const base = original ? ['--bridge-from', join(dirname(prebuilt[original]), 'Orgbravo-' + original + '-macOS-arm64.zip')] : [];
      await run(process.execPath, [join(source, 'scripts/orgbravo-mac-build.mjs'), '--out', out, '--version', version,
        '--module-cache', moduleCache, ...base], {...options, timeout: 300_000});
    }
    await run(process.execPath, [join(source, 'scripts/orgbravo-sign-update.mjs'), '--directory', out,
      '--key', key, '--notes', notes], options);
  }
  const manifests = {};
  for (const [name, version] of Object.entries(channels)) {
    const zip = 'Orgbravo-' + version + '-macOS-arm64.zip';
    await copyFile(join(work, version, zip), join(published, zip));
    await copyFile(join(work, version, 'latest.json'), join(published, name));
    const manifest = JSON.parse(await readFile(join(published, name), 'utf8'));
    assert.equal(manifest.build, version);
    assert.equal(manifest.target, 'orgbravo-' + version.slice(0, 3) + '-macOS-arm64');
    manifests[version] = manifest;
  }
  return manifests;
}

async function gateway(t, cleanup, work, upstream, options) {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise(resolve => server.close(resolve));
  const {key, cert} = tlsIdentity();
  await save(join(work, 'test.key'), key);
  await save(join(work, 'test.crt'), cert);
  const location = async file => (await readFile(join(import.meta.dirname, file), 'utf8'))
    .replaceAll('127.0.0.1:4338', new URL(upstream).host);
  const updates = (await location('../updates.nginx')).replace('center.example.invalid', '127.0.0.1')
    .replaceAll('access_log off;', 'access_log updates.log paths;')
    .replace('/var/lib/orgbravo-mac-updates', 'www');
  await save(join(work, 'nginx.conf'), `
daemon off;
master_process off;
pid nginx.pid;
error_log stderr crit;
events { worker_connections 64; }
http {
  log_format paths '$uri';
  access_log off;
  server {
    listen 127.0.0.1:${port} ssl;
    server_name 127.0.0.1;
    ssl_certificate test.crt;
    ssl_certificate_key test.key;
    ${await location('../../nginx-location.conf.example')}
    ${updates}
  }
}`);
  const args = ['-p', work + '/', '-e', 'stderr', '-c', 'nginx.conf'];
  await run(process.env.NGINX_BIN, [...args, '-t'], options);
  const child = spawn(process.env.NGINX_BIN, args, {...options, timeout: 0, stdio: 'ignore'});
  await once(child, 'spawn');
  const closed = once(child, 'close');
  cleanup.defer(async () => {
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { assert.deepEqual(await closed, [0, null]); }
    finally { clearTimeout(timer); }
  });
  await t.waitFor(async () => assert.equal((await readFile(join(work, 'nginx.pid'), 'utf8')).trim(), String(child.pid)),
    {timeout: 5000});
  const url = 'https://127.0.0.1:' + port;
  for (const name of ['latest.json', 'latest-2.2.json', 'latest-2.3.json', 'latest-2.4.json', 'latest-2.5.json', 'latest-2.6.json', 'latest-2.7.json', 'latest-2.8.json',
    'Orgbravo-2.3.1-macOS-arm64.zip', 'Orgbravo-2.4.0-macOS-arm64.zip', 'Orgbravo-2.4.1-macOS-arm64.zip',
    'Orgbravo-2.5.0-macOS-arm64.zip', 'Orgbravo-2.5.1-macOS-arm64.zip', 'Orgbravo-2.6.0-macOS-arm64.zip',
    'Orgbravo-2.6.1-macOS-arm64.zip', 'Orgbravo-2.6.2-macOS-arm64.zip', 'Orgbravo-2.7.0-macOS-arm64.zip', 'Orgbravo-2.7.1-macOS-arm64.zip', 'Orgbravo-2.8.0-macOS-arm64.zip']) {
    const [response] = await once(get(url + '/orgbravo/mac/' + name,
      {ca: cert, signal: AbortSignal.timeout(5000), agent: false}), 'response');
    response.resume();
    assert.equal(response.statusCode, 401);
  }
  for (const name of ['latest-2.9.json', 'Orgbravo-2.3.00-macOS-arm64.zip', 'Orgbravo-2.4.00-macOS-arm64.zip',
    'Orgbravo-2.5.00-macOS-arm64.zip', 'Orgbravo-2.6.00-macOS-arm64.zip', 'Orgbravo-2.7.00-macOS-arm64.zip', 'Orgbravo-2.8.00-macOS-arm64.zip', 'Orgbravo-2.9.0-macOS-arm64.zip']) {
    const [response] = await once(get(url + '/orgbravo/mac/' + name,
      {ca: cert, signal: AbortSignal.timeout(5000), agent: false}), 'response');
    response.resume();
    assert.equal(response.statusCode, 404);
  }
  return url + '/orgbravo/v2/';
}

async function device(t, cleanup, work, options) {
  const token = randomUUID();
  const {accountId, host} = demoAccounts[2];
  const devices = [{id: 'online', tokenHash: createHash('sha256').update(token).digest('hex'), accountIds: [accountId]}];
  const sources = await startDemoSources({now: Date.now, openedAt: Date.now() - 600_000, standalone: true});
  cleanup.defer(() => sources.close());
  const center = await startCenter({directory: join(work, 'center'), devices, collectionAccountIds: [accountId], now: Date.now, intervalMs: 3_600_000,
    ocean: sources.ocean, orders: sources.orders, orderNames: {[host.awemeId]: host.name}});
  cleanup.defer(() => center.close());
  await center.center.tick();
  const centerUrl = await gateway(t, cleanup, work, center.url, options);
  const folder = join(options.cwd, '.local/share/ai-ocean-public/2.0');
  await mkdir(folder, {recursive: true, mode: 0o700});
  const file = join(folder, 'client.json');
  await save(file, JSON.stringify({centerUrl, token, port: 0}));
  return file;
}

async function fixture(t, {initial, channels, prebuilt}) {
  assert.ok(isAbsolute(process.env.NGINX_BIN ?? ''), '请用 NGINX_BIN 指定带 SSL 和 auth_request 模块的 nginx 绝对路径');
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const work = await realpath(await mkdtemp(join(tmpdir(), 'td-online-')));
  cleanup.defer(() => rm(work, {recursive: true, force: true}));
  const home = await mkdtemp(join(work, 'home-'));
  const options = {cwd: home, timeout: 120_000, env: {HOME: home, TMPDIR: work, CFFIXED_USER_HOME: home,
    CODEX_HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8', OPENSSL_CONF: '/dev/null'}};
  const versions = Object.values(channels);
  if (!prebuilt?.[initial]) versions.unshift(initial);
  const manifests = await packages(work, options, versions, channels, prebuilt);
  const config = await device(t, cleanup, work, options);
  const original = await readFile(config, 'utf8');
  const applications = join(home, 'Applications');
  await mkdir(applications, {mode: 0o700});
  const {application} = channelFor(initial);
  const app = join(applications, application);
  if (prebuilt?.[initial]) {
    await testCopy(prebuilt[initial], app, work, initial, options);
  } else {
    await rename(join(work, initial, application), app);
  }
  const before = applicationDigest(app);
  const node = join(app, 'Contents/Helpers/node');
  const desktop = join(app, 'Contents/Resources/Desktop');
  const entry = join(desktop, bridge);

  async function menu(version, command, build, check) {
    const child = spawn(node, [entry, '--menu'], {...options, killSignal: 'SIGKILL'});
    const closed = once(child, 'close');
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    async function next() {
      const {done, value} = await lines.next();
      assert.ok(!done, '菜单进程提前退出 ' + stderr);
      return JSON.parse(value);
    }
    try {
      const {state, url} = await next();
      assert.equal(state, 'owner');
      child.stdin.write(command);
      const module = pathToFileURL(join(desktop, 'src/orgbravo/client-config.mjs'));
      const {inspectClient, readClientConfig} = await import(module + '?' + version);
      const identity = await inspectClient({...readClientConfig(config), port: Number(new URL(url).port)});
      assert.deepEqual(identity, {build: version, url});
      async function expect(update) {
        assert.deepEqual(await next(), {update: 'checking'});
        assert.deepEqual(await next(), update === 'error' ? {update} : {update, build, notes});
      }
      await check(expect, child.stdin, url);
    } finally {
      child.stdin.end();
      assert.deepEqual(await closed, [0, null], stderr);
      assert.equal(stderr, '');
    }
  }

  async function replace(args, expected) {
    const {stdout, stderr} = await run(node, [entry, ...args], options);
    assert.equal(stderr, '');
    assert.deepEqual(JSON.parse(stdout), {state: 'updated', build: expected});
    assert.equal(await readFile(config, 'utf8'), original);
  }
  return {work, options, applications, app, before, manifests, menu, replace};
}

test('真实签名应用通过 HTTPS 自动下载、空闲安装，回退后跳过同一构建', async t => {
  const previous = '2.1.16', build = '2.1.17';
  const {work, options, applications, app, before, manifests, menu, replace} =
    await fixture(t, {initial: previous, channels: {'latest.json': build}});
  const manifest = manifests[build];
  const log = join(work, 'updates.log');
  const probes = await readFile(log, 'utf8');
  async function downloads() {
    const requests = await readFile(log, 'utf8');
    assert.ok(requests.startsWith(probes));
    return requests.slice(probes.length).split('\n').filter(path => path.endsWith('.zip'));
  }
  await menu(previous, '+', build, async (expect, input, url) => {
    await expect('error');
    assert.equal((await fetch(url)).status, 200);
  });
  options.env.NODE_EXTRA_CA_CERTS = join(work, 'test.crt');
  const expected = ['/orgbravo/mac/Orgbravo-2.1.17-macOS-arm64.zip'];
  await chmod(applications, 0o775);
  await menu(previous, '+', build, async (expect, input, url) => {
    await expect('location');
    input.write('I');
    await expect('location');
    assert.deepEqual(await downloads(), []);
    assert.equal((await fetch(url + '/api/state')).status, 200);
    await chmod(applications, 0o700);
    input.write('!');
    await expect('install');
    assert.deepEqual(await downloads(), expected);
    input.write('C');
    await t.waitFor(async () => assert.equal((await fetch(url + '/api/state')).status, 200));
  });
  await menu(previous, '-', build, async (expect, input, url) => {
    await expect('ready');
    assert.deepEqual(await downloads(), expected);
    assert.equal(applicationDigest(app), before);
    assert.equal((await fetch(url + '/api/state')).status, 200);
    input.write('+');
    await expect('install');
    assert.equal((await fetch(url + '/api/state')).status, 503);
    input.write('C');
    await t.waitFor(async () => assert.equal((await fetch(url + '/api/state')).status, 200));
    input.write('I');
    await expect('install');
  });
  await replace(['--install-online', build], build);
  assert.equal(applicationDigest(app), manifest.sha256);
  await menu(build, '+', build, expect => expect('current'));
  await replace(['--rollback'], previous);
  assert.equal(applicationDigest(app), before);
  await menu(previous, '+', build, expect => expect('skipped'));
  await writeFile(join(work, 'www/orgbravo/mac/latest.json'), JSON.stringify({...manifest, notes: '未经签名的说明'}));
  await menu(previous, '+', build, expect => expect('error'));
  assert.equal(applicationDigest(app), before);
});

async function verifyTransition({work, options, app, manifests, menu, replace}, initial, transition, latest, paths) {
  options.env.NODE_EXTRA_CA_CERTS = join(work, 'test.crt');
  const requests = async () => (await readFile(join(work, 'updates.log'), 'utf8')).split('\n')
    .filter(path => path.startsWith('/orgbravo/mac/'));
  const start = (await requests()).length;
  for (const [from, to] of [[initial, transition], [transition, latest]]) {
    await menu(from, '+', to, expect => expect('install'));
    await replace(['--install-online', to], to);
    assert.equal(applicationDigest(app), manifests[to].sha256);
  }
  await menu(latest, '+', latest, expect => expect('current'));
  await replace(['--rollback'], transition);
  assert.equal(applicationDigest(app), manifests[transition].sha256);
  await menu(transition, '+', latest, expect => expect('skipped'));
  assert.deepEqual((await requests()).slice(start), paths.map(name => '/orgbravo/mac/' + name));
  const target = join(work, 'www/orgbravo/mac', channelFor(latest).manifest);
  await copyFile(join(work, transition, 'latest.json'), target);
  await menu(transition, '+', latest, expect => expect('error'));
  assert.equal(applicationDigest(app), manifests[transition].sha256);
}

test('已发布的 2.1.32 经 2.1.33 自动升级至 2.2.1，回退后保留过渡版并跳过相同更新', async t => {
  const legacyApp = process.env.ORGBRAVO_MAC_LEGACY_APP;
  assert.ok(isAbsolute(legacyApp ?? ''), '请用 ORGBRAVO_MAC_LEGACY_APP 指定已发布的 2.1.32 应用绝对路径');
  const initial = '2.1.32', transition = '2.1.33', latest = '2.2.1';
  const channels = {'latest.json': transition, 'latest-2.2.json': latest};
  const prebuilt = {[initial]: legacyApp, [transition]: process.env.ORGBRAVO_MAC_BRIDGE_APP,
    [latest]: process.env.ORGBRAVO_MAC_LATEST_APP};
  const env = await fixture(t, {initial, channels, prebuilt});
  await verifyTransition(env, initial, transition, latest, [
    'latest.json', 'Orgbravo-2.1.33-macOS-arm64.zip',
    'latest-2.2.json', 'Orgbravo-2.2.1-macOS-arm64.zip', 'latest-2.2.json', 'latest-2.2.json',
  ]);
});

async function verifyBridge(t, initial, transition, latest, prebuilt, paths) {
  const legacy = prebuilt[initial];
  const channels = {[paths[0]]: transition, [paths[2]]: latest};
  const env = await fixture(t, {initial, channels, prebuilt});
  const {work, options, app, before, manifests} = env;
  const desktop = 'Contents/Resources/Desktop';
  const interim = join(work, transition, channelFor(transition).application, desktop);
  const original = join(legacy, desktop);
  const updates = new Set([bridge, publicKeyFile, 'scripts/orgbravo-online.mjs', 'scripts/orgbravo-update-package.mjs',
    'scripts/orgbravo-upgrade.mjs']);
  const inventory = async folder => (await readdir(folder, {recursive: true, withFileTypes: true}))
    .filter(entry => entry.isFile()).map(entry => relative(folder, join(entry.parentPath, entry.name))).sort();
  const files = await inventory(original);
  assert.deepEqual(await inventory(interim), files);
  for (const file of files) {
    if (!updates.has(file)) assert.deepEqual(await readFile(join(interim, file)), await readFile(join(original, file)), file);
  }
  const candidate = join(work, latest, channelFor(latest).application);
  const updater = join(candidate, desktop, 'scripts/orgbravo-upgrade.mjs');
  const args = ['--current', app, '--candidate', candidate, '--sha256', manifests[latest].sha256];
  const offline = async (action, list) => JSON.parse((await run(process.execPath, [updater, action, ...list], options)).stdout);
  assert.deepEqual(await offline('--check', args),
    {current: initial, available: latest, protocol: '2.0', sha256: manifests[latest].sha256});
  assert.deepEqual(await offline('--install', args), {build: latest, previous: initial});
  assert.equal(applicationDigest(app), manifests[latest].sha256);
  assert.deepEqual(await offline('--rollback', ['--current', app]), {build: initial});
  assert.equal(applicationDigest(app), before);
  await verifyTransition(env, initial, transition, latest, paths);
}

test('已发布的 2.2.1 可用新版脚本直接升级，在线经 2.2.2 升至 2.3.0，逐步验证签名、回退和跳过', async t => {
  const legacy = process.env.ORGBRAVO_MAC_LATEST_APP;
  assert.ok(isAbsolute(legacy ?? ''), '请用 ORGBRAVO_MAC_LATEST_APP 指定已发布的 2.2.1 应用绝对路径，同目录须有原始 ZIP');
  const prebuilt = {'2.2.1': legacy, '2.2.2': process.env.ORGBRAVO_MAC_222_APP, '2.3.0': process.env.ORGBRAVO_MAC_230_APP};
  await verifyBridge(t, '2.2.1', '2.2.2', '2.3.0', prebuilt, [
    'latest-2.2.json', 'Orgbravo-2.2.2-macOS-arm64.zip',
    'latest-2.3.json', 'Orgbravo-2.3.0-macOS-arm64.zip', 'latest-2.3.json', 'latest-2.3.json',
  ]);
});

test('已发布的 2.3.0 可用新版脚本直接升级，在线经 2.3.1 升至 2.4.0，逐步验证签名、回退和跳过', async t => {
  const legacy = process.env.ORGBRAVO_MAC_230_APP;
  assert.ok(isAbsolute(legacy ?? ''), '请用 ORGBRAVO_MAC_230_APP 指定已发布的 2.3.0 应用绝对路径，同目录须有原始 ZIP');
  const prebuilt = {'2.3.0': legacy, '2.3.1': process.env.ORGBRAVO_MAC_231_APP, '2.4.0': process.env.ORGBRAVO_MAC_240_APP};
  await verifyBridge(t, '2.3.0', '2.3.1', '2.4.0', prebuilt, [
    'latest-2.3.json', 'Orgbravo-2.3.1-macOS-arm64.zip',
    'latest-2.4.json', 'Orgbravo-2.4.0-macOS-arm64.zip', 'latest-2.4.json', 'latest-2.4.json',
  ]);
});

test('已发布的 2.4.0 可用新版脚本直接升级，在线经 2.4.1 升至 2.5.0，逐步验证签名、回退和跳过', async t => {
  const legacy = process.env.ORGBRAVO_MAC_240_APP;
  assert.ok(isAbsolute(legacy ?? ''), '请用 ORGBRAVO_MAC_240_APP 指定已发布的 2.4.0 应用绝对路径，同目录须有原始 ZIP');
  const prebuilt = {'2.4.0': legacy, '2.4.1': process.env.ORGBRAVO_MAC_241_APP, '2.5.0': process.env.ORGBRAVO_MAC_250_APP};
  await verifyBridge(t, '2.4.0', '2.4.1', '2.5.0', prebuilt, [
    'latest-2.4.json', 'Orgbravo-2.4.1-macOS-arm64.zip',
    'latest-2.5.json', 'Orgbravo-2.5.0-macOS-arm64.zip', 'latest-2.5.json', 'latest-2.5.json',
  ]);
});

test('已发布的 2.5.0 可用新版脚本直接升级，在线经 2.5.1 升至 2.6.0，逐步验证签名、回退和跳过', async t => {
  const legacy = process.env.ORGBRAVO_MAC_250_APP;
  assert.ok(isAbsolute(legacy ?? ''), '请用 ORGBRAVO_MAC_250_APP 指定已发布的 2.5.0 应用绝对路径，同目录须有原始 ZIP');
  const prebuilt = {'2.5.0': legacy, '2.5.1': process.env.ORGBRAVO_MAC_251_APP, '2.6.0': process.env.ORGBRAVO_MAC_260_APP};
  await verifyBridge(t, '2.5.0', '2.5.1', '2.6.0', prebuilt, [
    'latest-2.5.json', 'Orgbravo-2.5.1-macOS-arm64.zip',
    'latest-2.6.json', 'Orgbravo-2.6.0-macOS-arm64.zip', 'latest-2.6.json', 'latest-2.6.json',
  ]);
});

test('已发布的 2.6.1 可用新版脚本直接升级，在线经 2.6.2 升至 2.7.0，逐步验证签名、回退和跳过', async t => {
  const legacy = process.env.ORGBRAVO_MAC_261_APP;
  assert.ok(isAbsolute(legacy ?? ''), '请用 ORGBRAVO_MAC_261_APP 指定已发布的 2.6.1 应用绝对路径，同目录须有原始 ZIP');
  const prebuilt = {'2.6.1': legacy, '2.6.2': process.env.ORGBRAVO_MAC_262_APP, '2.7.0': process.env.ORGBRAVO_MAC_270_APP};
  await verifyBridge(t, '2.6.1', '2.6.2', '2.7.0', prebuilt, [
    'latest-2.6.json', 'Orgbravo-2.6.2-macOS-arm64.zip',
    'latest-2.7.json', 'Orgbravo-2.7.0-macOS-arm64.zip', 'latest-2.7.json', 'latest-2.7.json',
  ]);
});

test('已发布的 2.7.0 可用新版脚本直接升级，在线经 2.7.1 升至 2.8.0，逐步验证签名、回退和跳过', async t => {
  const legacy = process.env.ORGBRAVO_MAC_270_APP;
  assert.ok(isAbsolute(legacy ?? ''), '请用 ORGBRAVO_MAC_270_APP 指定已发布的 2.7.0 应用绝对路径，同目录须有原始 ZIP');
  const prebuilt = {'2.7.0': legacy, '2.7.1': process.env.ORGBRAVO_MAC_271_APP, '2.8.0': process.env.ORGBRAVO_MAC_280_APP};
  await verifyBridge(t, '2.7.0', '2.7.1', '2.8.0', prebuilt, [
    'latest-2.7.json', 'Orgbravo-2.7.1-macOS-arm64.zip',
    'latest-2.8.json', 'Orgbravo-2.8.0-macOS-arm64.zip', 'latest-2.8.json', 'latest-2.8.json',
  ]);
});
