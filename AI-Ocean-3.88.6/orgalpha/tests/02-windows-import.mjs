import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {demoAccounts} from '../scripts/orgalpha-demo-data.mjs';
import {load, root} from './02-windows-fixture.mjs';

const {deviceCommand} = await load('scripts/orgalpha-win-import.mjs');
const {readClientConfig, productionCenter, centerConnection, deviceScope} = await load('src/orgalpha/client-config.mjs');
const {privateDirectory, openPrivateDb} = await load('src/runtime/private-db.mjs');
const {createLearningStore} = await load('src/orgalpha/learning-store.mjs');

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
  const target = join(home, '.local/share/ai-ocean-public/orgalpha/2.0/client.json');
  return {home, source, issued, target, install: () => deviceCommand(['--config', source])};
}

test('已有通用目录时从中文路径首次导入，保留原件，个人 GPT 和设备专属知识库可用', async t => {
  const {home, source, issued, target, install} = fixture(t);
  mkdirSync(join(home, '.local/share'), {recursive: true, mode: 0o755});
  assert.equal((await install()).state, 'imported');
  assert.equal(readFileSync(source, 'utf8'), JSON.stringify(issued));
  const config = readClientConfig();
  assert.deepEqual(config, {...issued, directory: join(dirname(target), 'orgalpha-client'), port: 4329,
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
  const original = {...issued, port: 4678, profileId: '投手甲', gptSource: 'orgalpha'};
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
    {...issued, centerUrl: productionCenter.replace('orgalpha', 'orgbravo')}, {...issued, centerUrl: 'http://127.0.0.1:4329'},
    {...issued, centerUrl: 'https://example.invalid/'}, {...issued, token: 'bad'}, {...issued, gptSource: 'orgalpha'},
    {...issued, port: 4329}, {...issued, profileId: '其他'}, {...issued, storageBinding: '其他'},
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

test('Windows 独立档案设置、企业目录和设备占用核验', async t => {
  const {home, target, issued, install} = fixture(t);
  const legacy = join(home, '.local/share/ai-ocean-public/2.0/client.json');
  mkdirSync(dirname(legacy), {recursive: true, mode: 0o700});
  const sentinel = JSON.stringify({...issued, centerUrl: productionCenter.replace('orgalpha', 'orgbravo')});
  writeFileSync(legacy, sentinel, {mode: 0o600});
  assert.equal(readClientConfig().token, undefined);
  assert.throws(() => readClientConfig(legacy));
  await install();
  await deviceCommand(['--bind-profile', '企业甲独立档案']);
  assert.equal(readClientConfig().profileId, '企业甲独立档案');
  await assert.rejects(deviceCommand(['--bind-profile', ' 档案']), /档案/u);
  await deviceCommand(['--unbind-profile']);
  assert.equal(readClientConfig().profileId, null);
  for (const port of [4328, 4338]) {
    writeFileSync(target, JSON.stringify({...issued, port}));
    assert.throws(() => readClientConfig(), /端口/u);
  }
  const {startClient} = await load('src/orgalpha/client.mjs');
  const {launch} = await load('scripts/orgalpha-windows.mjs');
  const local = await startClient({directory: join(home, '回环'), port: 0});
  t.after(local.close);
  const endpoint = {...issued, centerUrl: local.url, port: 0};
  writeFileSync(target, JSON.stringify(endpoint));
  const app = await launch(readClientConfig());
  t.after(app.close);
  writeFileSync(target, JSON.stringify({...endpoint, port: Number(new URL(app.url).port)}));
  assert.deepEqual(await launch(readClientConfig()), {url: app.url});
  await assert.rejects(launch({...readClientConfig(), token: randomBytes(32).toString('base64url')}), /端口已占用/u);
  await assert.rejects(deviceCommand(['--bind-profile', '另一档案']), /退出/u);
  assert.equal(readFileSync(legacy, 'utf8'), sentinel);
});
