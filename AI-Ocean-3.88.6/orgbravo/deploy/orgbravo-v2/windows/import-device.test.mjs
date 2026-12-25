import assert from 'node:assert/strict';
import {createHash, createHmac, randomBytes} from 'node:crypto';
import {existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test, {after} from 'node:test';
import {pathToFileURL} from 'node:url';
import {demoAccounts, startDemoSources} from '../../../scripts/orgbravo-demo-data.mjs';
import {desktopFiles, readSources, writeRelease} from '../../../scripts/orgbravo-release-files.mjs';
import {startCenter} from '../../../src/orgbravo/server.mjs';
import {adaptBrowser} from './browser-compat.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'td-win-import-')));
after(() => rmSync(root, {recursive: true, force: true}));
const desktop = join(root, 'Desktop');
const files = await desktopFiles(await readSources([]));
files.push(['src/personal/storage.mjs', readFileSync(new URL('../../../src/personal/storage.mjs', import.meta.url))]);
files.push(['scripts/orgbravo-win-import.mjs', readFileSync(join(import.meta.dirname, 'import-device.mjs'))]);
files.push(['scripts/orgbravo-windows.mjs', readFileSync(join(import.meta.dirname, 'launcher.mjs'))]);
await writeRelease(desktop, files);
await adaptBrowser(desktop);
const load = file => import(pathToFileURL(join(desktop, file)));
const {deviceCommand} = await load('scripts/orgbravo-win-import.mjs');
const {launch} = await load('scripts/orgbravo-windows.mjs');
const {adviceStorage} = await load('src/orgbravo/advice.mjs');
const {readClientConfig, productionCenter, centerConnection, deviceScope} = await load('src/orgbravo/client-config.mjs');
const {privateDirectory, openPrivateDb} = await load('src/runtime/private-db.mjs');
const {createLearningStore} = await load('src/orgbravo/learning-store.mjs');

function fixture(t) {
  const home = mkdtempSync(join(root, '投手 甲 '));
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previous = process.env[key];
  process.env[key] = home;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  assert.equal(homedir(), home);
  const source = join(home, '设备配置 (1).json');
  const issued = {centerUrl: productionCenter, token: randomBytes(32).toString('base64url')};
  writeFileSync(source, JSON.stringify(issued), {mode: 0o600});
  const target = join(home, '.local/share/ai-ocean-public/2.0/client.json');
  return {home, source, issued, target, install: () => deviceCommand(['--config', source])};
}

test('已有通用目录时从中文路径首次导入，保留原件，个人 GPT 和设备专属知识库可用', async t => {
  const {home, source, issued, target, install} = fixture(t);
  mkdirSync(join(home, '.local/share'), {recursive: true, mode: 0o755});
  assert.equal((await install()).state, 'imported');
  assert.equal(readFileSync(source, 'utf8'), JSON.stringify(issued));
  const config = readClientConfig();
  assert.deepEqual(config, {...issued, directory: join(dirname(target), 'orgbravo-client'), port: 4328,
    profileId: null, gptSource: 'local'});
  assert.equal(JSON.parse(readFileSync(target)).gptSource, 'local');
  const prior = lstatSync(target, {bigint: true});
  assert.equal((await install()).state, 'unchanged');
  assert.equal(lstatSync(target, {bigint: true}).ino, prior.ino);
  assert.deepEqual(readdirSync(dirname(target)), ['client.json']);

  privateDirectory(config.directory, {create: true});
  const db = openPrivateDb(config.directory, 'learning.sqlite');
  try {
    const store = token => createLearningStore({db, scope: deviceScope(centerConnection(config.centerUrl, token), 'learning')});
    const first = store(config.token);
    const row = demoAccounts[0];
    first.transaction(() => first.append('account', row.accountId, row, Date.now()));
    assert.deepEqual(store(readClientConfig().token).get('account', row.accountId), row);
    assert.equal(store(randomBytes(32).toString('base64url')).get('account', row.accountId), null);
  } finally { db.close(); }
});

test('切换个人 GPT 仅修改登录来源，重复导入和其他授权均不覆盖本机配置', async t => {
  const {issued, source, target, install} = fixture(t);
  await install();
  const original = {...issued, port: 4678, profileId: '投手甲', gptSource: 'orgbravo'};
  writeFileSync(target, JSON.stringify(original));
  assert.equal((await install()).state, 'unchanged');
  writeFileSync(source, JSON.stringify({...issued, token: randomBytes(32).toString('base64url')}));
  await assert.rejects(install, /保留原配置/u);
  assert.equal(readFileSync(target, 'utf8'), JSON.stringify(original));
  assert.equal((await deviceCommand(['--personal-gpt'])).state, 'configured');
  assert.deepEqual(JSON.parse(readFileSync(target)), {...original, gptSource: 'local'});
  assert.equal(readClientConfig().gptSource, 'local');
  assert.deepEqual(readdirSync(dirname(target)), ['client.json']);
  writeFileSync(target, '{');
  await assert.rejects(install);
  await assert.rejects(deviceCommand(['--personal-gpt']));
  assert.equal(readFileSync(target, 'utf8'), '{');
});

test('拒绝错误中心、无效签发格式、夹带本机设置、多重链接与非绝对路径', async t => {
  const {home, issued, source, target, install} = fixture(t);
  await assert.rejects(deviceCommand(['--personal-gpt']), /先导入/u);
  await assert.rejects(deviceCommand(['--config', 'client.json']));
  for (const value of [
    {...issued, centerUrl: 'https://example.invalid/'}, {...issued, token: 'bad'}, {...issued, gptSource: 'orgbravo'},
    {...issued, port: 4328}, {...issued, profileId: '其他'}, {...issued, storageBinding: '其他'},
    JSON.stringify(issued).replace('{', '{"token":"bad",'), ' '.repeat(16385) + JSON.stringify(issued)
  ]) {
    writeFileSync(source, typeof value === 'string' ? value : JSON.stringify(value));
    await assert.rejects(install, error => !error.message.includes(issued.token) && /原始/u.test(error.message));
  }
  writeFileSync(source, JSON.stringify(issued));
  linkSync(source, join(home, '副本.json'));
  await assert.rejects(install, /原始/u);
  assert.equal(existsSync(target), false);
});

test('档案绑定独立于签发配置，兼容旧版个人设置，重绑和解绑可重复执行', async t => {
  const {issued, source, target, install} = fixture(t);
  const profileId = '投手 甲 (企业乙)';
  const bind = () => deviceCommand(['--bind-profile', profileId]);
  const unbind = () => deviceCommand(['--unbind-profile']);
  await assert.rejects(bind, /先导入/u);
  await assert.rejects(unbind, /先导入/u);
  assert.equal(existsSync(dirname(target)), false);
  await install();
  const vault = adviceStorage(createHmac('sha256', issued.token).update('orgbravo/storage-binding/v1').digest());
  const keys = Object.fromEntries(['personal', 'learning', 'decisions', 'preferences', 'aweme-watch', 'creation']
    .map(purpose => [purpose, randomBytes(32).toString('hex')]));
  const storageBinding = vault.seal(productionCenter, 1, keys).toString('base64url');
  const previous = {...issued, port: 4612, gptSource: 'orgbravo', storageBinding};
  writeFileSync(target, JSON.stringify(previous));
  assert.equal((await bind()).state, 'configured');
  assert.deepEqual(JSON.parse(readFileSync(target)), {...previous, profileId});
  const bound = lstatSync(target, {bigint: true});
  await bind();
  assert.equal((await install()).state, 'unchanged');
  assert.equal(lstatSync(target, {bigint: true}).ino, bound.ino);
  assert.equal(readClientConfig().profileId, profileId);
  await deviceCommand(['--bind-profile', '乙'.repeat(180)]);
  assert.equal(readClientConfig().profileId, '乙'.repeat(180));
  assert.equal((await unbind()).state, 'configured');
  const cleared = lstatSync(target, {bigint: true});
  await unbind();
  assert.equal(lstatSync(target, {bigint: true}).ino, cleared.ino);
  assert.deepEqual(JSON.parse(readFileSync(target)), previous);
  assert.equal(readClientConfig().profileId, null);
  assert.equal(readFileSync(source, 'utf8'), JSON.stringify(issued));
  assert.deepEqual(readdirSync(dirname(target)), ['client.json']);
});

test('错误档案编号、额外参数、损坏或多重链接的本机配置均拒绝且不改原件', async t => {
  const {home, target, issued, install} = fixture(t);
  await install();
  const initial = readFileSync(target, 'utf8');
  const invalid = ['', null, undefined, 1, ' 档案', '档案 ', '档\u0000案', '档\n案', '档\u2028案', '档\u200b案', '甲'.repeat(181)];
  for (const value of invalid) {
    await assert.rejects(deviceCommand(['--bind-profile', value]), /档案/u);
  }
  for (const args of [['--bind-profile'], ['--unbind-profile', '甲'], ['--bind-profile', '甲', '乙']]) {
    await assert.rejects(deviceCommand(args));
  }
  assert.equal(readFileSync(target, 'utf8'), initial);
  writeFileSync(target, '{');
  await assert.rejects(deviceCommand(['--bind-profile', '甲']));
  assert.equal(readFileSync(target, 'utf8'), '{');
  writeFileSync(target, initial);
  linkSync(target, join(home, '链接.json'));
  await assert.rejects(deviceCommand(['--bind-profile', '甲']), error => !error.message.includes(issued.token));
  assert.equal(readFileSync(target, 'utf8'), initial);
});

test('检查占用期间本机已更新设备授权，旧的档案设置不能覆盖新设备', async t => {
  const {target, issued, install} = fixture(t);
  await install();
  const pending = deviceCommand(['--bind-profile', '投手 甲']);
  const renewed = JSON.stringify({...issued, token: randomBytes(32).toString('base64url'), port: 4512});
  writeFileSync(target, renewed);
  await assert.rejects(pending, /配置文件已变化/u);
  assert.equal(readFileSync(target, 'utf8'), renewed);
  assert.deepEqual(readdirSync(dirname(target)), ['client.json']);
});

test('导入后重启读取本机绑定，占用时禁止更改，解绑重启后关闭只读核对', async t => {
  const {home, source, target, issued, install} = fixture(t);
  const old = {PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME};
  process.env.PATH = home;
  process.env.CODEX_HOME = join(home, '核对工作区');
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await install();
  const {accountId, host} = demoAccounts[0];
  const services = await startDemoSources({now: Date.now, openedAt: Date.now() - 600_000, standalone: true});
  t.after(services.close);
  const devices = [{id: 'win-inspection', tokenHash: createHash('sha256').update(issued.token).digest('hex'), accountIds: [accountId]}];
  const center = await startCenter({directory: join(home, '企业乙中心'), devices, ocean: services.ocean, orders: services.orders,
    collectionAccountIds: [accountId], intervalMs: 60_000});
  t.after(center.close);
  await center.center.tick();
  const profileId = '企业乙核对档案 甲';
  await deviceCommand(['--bind-profile', profileId]);
  const configured = readClientConfig();
  assert.equal(configured.profileId, profileId);
  const client = await launch({...configured, centerUrl: center.url, port: 0});
  t.after(client.close);
  const local = {...JSON.parse(readFileSync(target)), centerUrl: center.url, port: Number(new URL(client.url).port)};
  writeFileSync(target, JSON.stringify(local));
  await assert.rejects(deviceCommand(['--unbind-profile']), /退出/u);
  await assert.rejects(deviceCommand(['--bind-profile', '档案乙']), /退出/u);
  assert.equal(readFileSync(target, 'utf8'), JSON.stringify(local));
  async function request(origin, path, body, status) {
    const response = await fetch(origin + path, {method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: {origin, connection: 'close', 'x-orgbravo': '2.0', 'content-type': 'application/json'}, body: JSON.stringify(body)});
    const value = await response.json();
    assert.equal(response.status, status, value.error);
    assert.ok(!JSON.stringify(value).includes(profileId));
    return value;
  }
  const diagnostics = {domain: 'local', request: {action: 'check'}};
  const before = await request(client.url, '/api/workspace', diagnostics, 200);
  assert.equal(before.data.profileConfigured, true);
  assert.equal(before.data.browserAvailable, false);
  const state = await request(client.url, '/api/state', undefined, 200);
  assert.equal(state.health.desktop.inspection, true);
  const project = state.accounts[0].detail.standard.find(row => row.awemeId === host.awemeId);
  const targetAd = {roomId: host.roomId, accountId, edition: 'standard', id: project.id};
  assert.match((await request(client.url, '/api/inspection', targetAd, 503)).error, /ego-browser\.exe/u);
  await client.close();
  await deviceCommand(['--unbind-profile']);
  const reopened = await launch(readClientConfig());
  t.after(reopened.close);
  assert.equal((await request(reopened.url, '/api/workspace', diagnostics, 200)).data.profileConfigured, false);
  assert.equal((await request(reopened.url, '/api/state', undefined, 200)).health.desktop.inspection, undefined);
  assert.match((await request(reopened.url, '/api/inspection', targetAd, 403)).error, /先配置本机浏览器档案/u);
  assert.equal(readFileSync(source, 'utf8'), JSON.stringify(issued));
});
