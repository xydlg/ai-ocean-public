import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {deviceCommand, verifyDevice} from '../scripts/orgalpha-import.mjs';
import {startPreferences} from '../scripts/orgalpha-preferences.mjs';
import {startClient} from '../src/orgalpha/client.mjs';
import {centerRequestUrl} from '../src/orgalpha/client-center.mjs';
import {centerConnection, centerRequestBase, clientBuild, clientProtocol, clientRoot, defaultPort, deviceScope,
  orgalphaSessionDirectory, inspectClient, productionCenter, readClientConfig} from '../src/orgalpha/client-config.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';
import {releaseBuild, releaseVersion} from '../src/orgalpha/version.mjs';
import {testOutput} from './test-output.mjs';

const project = resolve(import.meta.dirname, '..');
const results = join(testOutput, 'release/client');
const run = promisify(execFile);
const newToken = () => randomBytes(32).toString('base64url');
const write = (file, value) => writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), {mode: 0o600});
const digest = value => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  mkdirSync(results, {recursive: true, mode: 0o700});
  const home = realpathSync(mkdtempSync(join(results, '设备测试 ')));
  const original = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = original;
    rmSync(home, {recursive: true});
  });
  assert.equal(homedir(), home);
  const file = join(home, '设备配置 (1).json');
  const target = join(home, '.local/share/ai-ocean-public/orgalpha/2.0/client.json');
  const legacy = join(home, '.local/share/ai-ocean-public/2.0/client.json');
  const env = {HOME: home, TMPDIR: home, PATH: process.env.PATH, AI_OCEAN_PUBLIC_20_CONFIG: legacy};
  const issued = {centerUrl: productionCenter, token: newToken()};
  write(file, issued);
  return {home, file, target, legacy, issued, env};
}

async function localCenter(home) {
  const source = await startDemoSources({now: Date.now, openedAt: Date.now() - 1_800_000, standalone: true});
  const accountIds = demoAccounts.map(row => row.accountId);
  const token = newToken();
  const devices = [{id: 'qa09', tokenHash: digest(token), accountIds}];
  let center;
  async function close() {
    try { await center?.close(); }
    finally { await source.close(); }
  }
  try {
    center = await startCenter({directory: join(home, 'center'), host: '127.0.0.1', port: 0, devices,
      ocean: source.ocean, orders: source.orders, anchorLabels: demoAnchorLabels, orderNames: demoAnchorLabels,
      collectionAccountIds: accountIds, intervalMs: 3_600_000});
    await center.center.tick();
    return {issued: {centerUrl: center.url, token}, close};
  } catch (error) {
    await close();
    throw error;
  }
}

test('仅接受固定企业甲生产地址和规范的回环测试地址，请求时再次校验地址', () => {
  assert.equal(clientBuild, releaseBuild);
  assert.equal(clientProtocol, '2.0');
  assert.equal(defaultPort, 4329);
  assert.equal(productionCenter, 'https://center.example.invalid/orgalpha/v2/');
  const token = newToken();
  const connection = centerConnection(productionCenter, token);
  assert.equal(centerRequestUrl(connection, '/api/state').href, productionCenter + 'api/state');
  assert.equal(centerRequestBase(connection), productionCenter);
  const origin = new URL(productionCenter).origin;
  for (const address of [origin, origin + '/', origin + '/orgbravo/v2/', origin + '/orgalpha/v2', productionCenter + '?',
    productionCenter + '#', productionCenter + '../v2/', productionCenter.replace('https:', 'http:'),
    productionCenter.replace('.invalid', '.invalid.invalid'), productionCenter.replace('.invalid', '.invalid:443'),
    productionCenter.replace('//', '//user@'), 'http://127.1:4001', 'http://127.0.0.1:4338',
    'http://127.0.0.1:4328', 'http://127.0.0.1:4567/orgbravo/v2/', 'https://example.invalid/orgalpha/v2/']) {
    assert.throws(() => centerConnection(address, token));
    assert.throws(() => centerRequestBase({url: address, token}));
  }
  assert.throws(() => centerConnection(productionCenter, token, 'legacy'));
  assert.throws(() => centerConnection(productionCenter, 'invalid'));
  for (const address of ['http://127.0.0.1:12345', 'http://[::1]:12345', 'https://127.0.0.1:12345/orgalpha/v2/']) {
    const local = centerConnection(address, token);
    assert.equal(local.loopback, true);
    assert.notEqual(deviceScope(local, 'learning'), deviceScope(connection, 'learning'));
  }
  assert.notEqual(deviceScope(connection, 'learning'), deviceScope(centerConnection(productionCenter, newToken()), 'learning'));
  assert.notEqual(deviceScope(connection, 'personal'), deviceScope(connection, 'learning'));
  connection.url.pathname = '/orgbravo/v2/';
  assert.throws(() => centerRequestUrl(connection, '/api/state'));
});

test('正式命令导入后保留独立目录和本机设置，不覆盖其他身份，不读取共用目录', async t => {
  const {home, file, issued, target, legacy, env} = fixture(t);
  mkdirSync(dirname(legacy), {recursive: true, mode: 0o700});
  write(legacy, {...issued, centerUrl: 'https://center.example.invalid/orgbravo/v2/'});
  const before = digest(readFileSync(legacy));
  assert.equal(clientRoot(), dirname(target));
  assert.equal(readClientConfig().token, undefined);
  assert.throws(() => readClientConfig(legacy));
  const command = join(project, '导入企业甲设备.command');
  assert.match((await run(command, [file], {env})).stdout, /已导入企业甲设备/u);
  assert.equal(lstatSync(target).mode & 0o777, 0o600);
  assert.equal(lstatSync(dirname(target)).mode & 0o777, 0o700);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(target))).sort(), ['centerUrl', 'token']);
  assert.ok(readClientConfig().token === issued.token);
  assert.equal(readClientConfig().directory, join(dirname(target), 'orgalpha-client'));
  assert.equal(readClientConfig().port, 4329);
  assert.equal(readClientConfig().gptSource, 'local');
  assert.equal(readClientConfig().profileId, null);
  await deviceCommand(['--bind-profile', '企业甲专用档案']);
  await deviceCommand(['--personal-gpt']);
  const installed = digest(readFileSync(target));
  assert.match((await run(command, [file], {env})).stdout, /已存在相同/u);
  assert.equal(readClientConfig().profileId, '企业甲专用档案');
  await assert.rejects(deviceCommand(['--bind-profile', ' 档案']), /档案编号无效/u);
  write(file, {...issued, token: newToken()});
  await assert.rejects(deviceCommand(['--config', file]), /保留原配置/u);
  assert.equal(digest(readFileSync(target)), installed);
  assert.equal(digest(readFileSync(legacy)), before);
  await deviceCommand(['--unbind-profile']);
  assert.equal(readClientConfig().profileId, null);
  assert.equal(orgalphaSessionDirectory(), null);
  assert.equal(existsSync(join(home, '.local/share/ai-ocean-public/dashboard')), false);
  const version = await run(process.execPath, [join(project, 'scripts/orgalpha-release-launch.mjs'), '--version'], {env});
  assert.deepEqual(JSON.parse(version.stdout), {version: releaseVersion, build: releaseBuild, protocol: '2.0'});
});

test('拒绝错误企业、夹带配置、字段重复、异常权限或链接，保留已安装文件', async t => {
  const {home, file, issued, target} = fixture(t);
  for (const invalid of [
    {...issued, centerUrl: 'https://center.example.invalid/orgbravo/v2/'},
    {...issued, centerUrl: 'http://127.0.0.1:4951'}, {...issued, centerUrl: 'https://example.invalid/'},
    {...issued, port: 4329}, {...issued, token: 'wrong'}, {...issued, gptSource: 'orgalpha'}, {...issued, profileId: '其他'},
    {...issued, storageBinding: 'other'}, {...issued, company: 'orgalpha'}, ' '.repeat(16385) + JSON.stringify(issued),
    JSON.stringify(issued).replace('{', '{"token":"wrong",'),
  ]) {
    write(file, invalid);
    await assert.rejects(deviceCommand(['--config', file]), error => !error.message.includes(issued.token));
    assert.equal(existsSync(target), false);
  }
  write(file, issued);
  chmodSync(file, 0o644);
  await assert.rejects(deviceCommand(['--config', file]));
  assert.throws(() => readClientConfig(file));
  chmodSync(file, 0o400);
  await deviceCommand(['--config', file]);
  for (const invalid of [{port: 4328}, {gptSource: 'other'}, {profileId: '\n'}, {storageBinding: 'legacy'}, {extra: true}]) {
    write(target, {...issued, ...invalid});
    assert.throws(() => readClientConfig());
  }
  write(target, {...issued, centerUrl: 'http://127.0.0.1:48901', port: 48901});
  assert.throws(() => readClientConfig(), /相同的端口/u);
  write(target, {...issued, centerUrl: 'https://center.example.invalid/orgbravo/v2/'});
  const initial = digest(readFileSync(target));
  await assert.rejects(deviceCommand(['--renew', file]), /中心地址与本机记录不同/u);
  assert.equal(digest(readFileSync(target)), initial);
  const link = join(home, '链接.json');
  symlinkSync(file, link);
  assert.throws(() => readClientConfig(link));
  await assert.rejects(deviceCommand(['--config', link]));
  linkSync(file, join(home, '副本.json'));
  assert.throws(() => readClientConfig(file));
  await assert.rejects(deviceCommand(['--config', file]));
});

test('真实回环中心和 SQLite 验证设备与本机身份，拒绝混用档案及运行中换证', async t => {
  const {home, target, file, env} = fixture(t);
  const center = await localCenter(home);
  const {issued} = center;
  let client, preferences;
  try {
    assert.deepEqual(await verifyDevice(issued), {accounts: demoAccounts.length});
    await assert.rejects(verifyDevice({...issued, token: newToken()}), /拒绝/u);
    mkdirSync(dirname(target), {recursive: true, mode: 0o700});
    write(target, {...issued, port: 0, profileId: '独立档案'});
    client = await startClient(readClientConfig());
    const port = Number(new URL(client.url).port);
    write(target, {...issued, port, profileId: '独立档案'});
    const config = readClientConfig();
    assert.deepEqual(await inspectClient(config), {url: client.url, build: releaseBuild});
    for (const change of [{token: newToken()}, {profileId: '另一个档案'}, {directory: home}, {gptSource: 'orgalpha'}]) {
      assert.equal(await inspectClient({...config, ...change}), null);
    }
    const page = await fetch(client.url);
    const html = await page.text();
    assert.ok(html.includes(`<title>企业甲投放工作台 · ${releaseVersion}</title>`));
    assert.ok(html.includes(`企业甲 <span>${releaseVersion}</span>`));
    const state = await fetch(client.url + '/api/state', {headers: {'x-orgalpha-detail': 'summary'}});
    assert.equal(state.status, 200);
    assert.equal((await state.json()).company, 'orgalpha');
    const duplicate = await run(join(project, '打开投放看板.command'), ['--no-open'], {env, timeout: 10_000});
    assert.ok(duplicate.stdout.includes(client.url));
    assert.equal(duplicate.stdout.includes(issued.token), false);
    write(target, {...issued, port, profileId: '另一个档案'});
    await assert.rejects(run(join(project, '打开投放看板.command'), ['--no-open'], {env, timeout: 10_000}),
      error => error.code === 1 && /未能核实/u.test(error.stderr) && !error.stderr.includes(issued.token));
    write(target, {...issued, port, profileId: '独立档案'});
    assert.equal((await inspectClient(config)).url, client.url);
    await assert.rejects(deviceCommand(['--bind-profile', '新档案']), /退出/u);
    write(file, {...issued, token: newToken()});
    const preview = await deviceCommand(['--renew', file]);
    assert.equal(preview.state, 'confirm');
    await assert.rejects(deviceCommand(['--renew', file, '--confirm', preview.challenge]), /退出/u);
    preferences = await startPreferences(config, 0);
    const content = await (await fetch(preferences.origin)).text();
    assert.ok(content.includes(client.url));
    assert.ok(content.includes(`企业甲 <span>${releaseVersion}</span>`));
    assert.equal(content.includes(issued.token), false);
    const blocked = await fetch(preferences.origin + '/api/workspace', {method: 'POST', headers: {
      'content-type': 'application/json', origin: preferences.origin, 'x-orgalpha': '2.0'},
      body: JSON.stringify({domain: 'operations', request: {action: 'list'}})});
    assert.equal(blocked.status, 403);
    await client.close();
    const before = digest(readFileSync(target));
    await assert.rejects(deviceCommand(['--renew', file, '--confirm', preview.challenge]), /拒绝/u);
    assert.equal(digest(readFileSync(target)), before);
    write(target, {...issued, token: newToken(), profileId: '已失效档案', gptSource: 'orgalpha', port});
    write(file, issued);
    const renewal = await deviceCommand(['--renew', file]);
    assert.equal(renewal.action, 'renew');
    await assert.rejects(deviceCommand(['--renew', file, '--confirm', preview.challenge]), /变化/u);
    assert.equal((await deviceCommand(['--renew', file, '--confirm', renewal.challenge])).state, 'renewed');
    assert.equal(readClientConfig().profileId, null);
    assert.equal(readClientConfig().gptSource, 'local');
    assert.ok(readClientConfig().token === issued.token);
  } finally {
    preferences?.server.closeAllConnections();
    if (preferences) await new Promise(done => preferences.server.close(done));
    await client?.close();
    await center.close();
  }
});

test('设备目录存在跨目录符号链接时拒绝读取和导入，原目录不受影响', async t => {
  const {file, target, legacy, issued} = fixture(t);
  mkdirSync(dirname(legacy), {recursive: true, mode: 0o700});
  write(legacy, issued);
  const before = digest(readFileSync(legacy));
  mkdirSync(dirname(dirname(target)), {mode: 0o700});
  symlinkSync(dirname(legacy), dirname(target));
  assert.throws(() => readClientConfig(), /路径或权限/u);
  await assert.rejects(deviceCommand(['--config', file]), /目录/u);
  assert.equal(digest(readFileSync(legacy)), before);
});
