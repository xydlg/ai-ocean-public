import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, createHmac, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {writeFileSync} from 'node:fs';
import {chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {adviceStorage} from '../src/orgbravo/advice.mjs';
import {readClientConfig} from '../src/orgbravo/client-config.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const cli = join(import.meta.dirname, '../scripts/orgbravo-import.mjs');
const bridge = join(import.meta.dirname, '../scripts/orgbravo-mac-session.mjs');
const issue = () => randomBytes(32).toString('base64url');
const production = 'https://center.example.invalid/orgbravo/v2/';
const execute = promisify(execFile);
const write = (path, value) => writeFile(path, JSON.stringify(value), {mode: 0o600});

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'td-renew-')));
  const target = join(home, '.local/share/ai-ocean-public/2.0/client.json');
  const source = join(home, 'client.json');
  const old = issue(), token = issue();
  const sources = await startDemoSources({now: Date.now, openedAt: Date.now() - 60_000, standalone: true});
  let service;
  const records = [];
  const gateway = createServer((req, res) => {
    records.push([req.method, req.url, req.headers['x-orgbravo-detail']]);
    const upstream = request(service.url + req.url, {method: req.method, headers: req.headers}, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  t.after(async () => {
    gateway.closeAllConnections();
    await new Promise(resolve => gateway.close(resolve));
    await service?.close();
    await sources.close();
    await rm(home, {recursive: true, force: true});
  });
  const device = {id: 'renew', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: [demoAccounts[0].accountId], controlAccountIds: []};
  service = await startCenter({directory: join(home, 'center'), devices: [device], ocean: sources.ocean,
    collectionAccountIds: device.accountIds,
    orders: sources.orders, now: Date.now, intervalMs: 60_000});
  await service.center.tick();
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const centerUrl = 'http://127.0.0.1:' + gateway.address().port;
  const issued = {centerUrl, token};
  const previous = {centerUrl, token: old, port: 0, profileId: '合成档案', gptSource: 'orgbravo'};
  await mkdir(dirname(target), {recursive: true, mode: 0o700});
  await write(target, previous);
  await write(source, issued);
  const env = {HOME: home, CODEX_HOME: home, TMPDIR: home};
  async function run(entry, args, status) {
    const result = await execute(process.execPath, [entry, ...args], {cwd: home, env, timeout: 15_000})
      .then(output => ({...output, code: 0}), error => error);
    if (status !== null) assert.equal(result.code, status, result.stderr);
    for (const hidden of [home, old, token, centerUrl, production, previous.profileId]) {
      assert.ok(!(result.stdout + result.stderr).includes(hidden));
    }
    if (status === null) return result.code;
    if (entry === bridge) {
      assert.equal(result.stderr, '');
      return JSON.parse(result.stdout);
    }
    assert.equal(status ? result.stdout : result.stderr, '');
    return status ? result.stderr : result.stdout;
  }
  const mac = (args, status) => run(bridge, args, status);
  const command = (args, status) => run(cli, args, status);
  const preview = async () => {
    const result = await mac(['--renew', source], 0);
    assert.match(result.challenge, /^[a-f0-9]{64}$/u);
    assert.equal(result.state, 'confirm');
    return result;
  };
  const confirm = challenge => ['--renew', source, '--confirm', challenge];
  return {source, target, issued, previous, mac, command, records, preview, confirm, gateway, db: service.db};
}

test('显式换证只读中心摘要，保留端口、浏览器档案、登录来源和原目录', async t => {
  const {source, target, issued, previous, mac, command, records, preview, confirm, db} = await fixture(t);
  const before = await lstat(target);
  const result = await preview();
  assert.equal(result.action, 'renew');
  assert.ok((await command(['--renew', source], 0)).endsWith(result.challenge + '\n'));
  assert.deepEqual(records, []);
  assert.deepEqual(await mac(confirm(result.challenge), 0), {state: 'imported'});
  assert.deepEqual(records, [['GET', '/api/state', 'summary']]);
  assert.deepEqual(JSON.parse(await readFile(target)), {...previous, ...issued});
  const after = await lstat(target);
  assert.notEqual(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o600);
  assert.equal(after.nlink, 1);
  assert.deepEqual(JSON.parse(await readFile(source)), issued);
  assert.deepEqual(await readdir(dirname(target)), ['client.json']);
  assert.deepEqual(await mac(['--renew', source], 0), {state: 'imported'});
  assert.equal((await lstat(target)).ino, after.ino);
  assert.equal(records.length, 1);
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
});

test('拒绝无效授权、错误确认码和中途变化的文件，保持原配置不变', async t => {
  const {source, target, issued, previous, command, records, preview, confirm, gateway} = await fixture(t);
  const before = await lstat(target, {bigint: true});
  const first = await preview();
  await command(confirm('0'.repeat(64)), 1);
  await write(source, {...issued, token: issue()});
  await command(confirm(first.challenge), 1);
  assert.deepEqual(records, []);
  assert.match(await command(confirm((await preview()).challenge), 1), /中心拒绝/u);
  assert.deepEqual(records, [['GET', '/api/state', 'summary']]);
  assert.equal((await lstat(target, {bigint: true})).ctimeNs, before.ctimeNs);
  await write(source, issued);
  const changed = {...previous, profileId: '新档案'};
  gateway.once('request', () => writeFileSync(target, JSON.stringify(changed)));
  await command(confirm((await preview()).challenge), 1);
  assert.deepEqual(JSON.parse(await readFile(target)), changed);
  assert.deepEqual(await readdir(dirname(target)), ['client.json']);
});

test('损坏的私有配置可确认修复，拒绝不安全文件、跨中心换证和签发文件夹带本机选项', async t => {
  const {source, target, issued, previous, mac, command, records, preview, confirm} = await fixture(t);
  await write(target, {...previous, token: null, port: -1});
  const repair = await preview();
  assert.equal(repair.action, 'repair');
  assert.match(await command(confirm(repair.challenge), 0), /只读验证通过/u);
  assert.deepEqual(JSON.parse(await readFile(target)), {...issued, profileId: previous.profileId, gptSource: 'orgbravo'});
  await write(source, {...issued, profileId: '其他档案'});
  await command(['--renew', source], 1);
  await write(source, {centerUrl: 'https://other.example.invalid/orgbravo/v2/', token: issue()});
  await command(['--renew', source], 1);
  await writeFile(target, '{');
  await command(['--renew', source], 1);
  await write(source, {centerUrl: production, token: issue()});
  assert.equal((await preview()).action, 'repair');
  await chmod(target, 0o644);
  await command(['--renew', source], 1);
  await unlink(target);
  for (const create of [link, symlink]) {
    await create(source, target);
    assert.deepEqual(await mac(['--renew', source], 1), {state: 'error', reason: 'renew'});
    await unlink(target);
  }
  assert.equal(records.length, 1);
});

test('其他中心不能用生产签发文件换证，即使原令牌相同或损坏也保留旧设备记录', async t => {
  const {target, source, previous, command, records} = await fixture(t);
  const old = {...previous, centerUrl: 'https://previous.example.invalid/orgbravo/v2/'};
  for (const config of [old, {...old, token: null}, previous]) {
    await write(target, config);
    const before = await readFile(target);
    for (const token of [old.token, issue()]) {
      await write(source, {centerUrl: production, token});
      assert.match(await command(['--renew', source], 1), /中心地址与本机记录不同/u);
      assert.deepEqual(await readFile(target), before);
    }
  }
  assert.deepEqual(records, []);
});

test('生产设备重复换证保留本机加密绑定，拒绝外部传入绑定或同令牌覆盖损坏的绑定', async t => {
  const {target, source, previous, command, records, preview} = await fixture(t);
  const issued = {centerUrl: production, token: previous.token};
  const vault = adviceStorage(createHmac('sha256', issued.token).update('orgbravo/storage-binding/v1').digest());
  const keys = Object.fromEntries(['personal', 'learning', 'decisions', 'preferences', 'aweme-watch', 'creation']
    .map(purpose => [purpose, randomBytes(32).toString('hex')]));
  const storageBinding = vault.seal(production, 1, keys).toString('base64url');
  await write(target, {...previous, ...issued, storageBinding});
  await write(source, issued);
  const before = await readFile(target);
  assert.match(await command(['--renew', source], 0), /已存在相同/u);
  await write(source, {...issued, storageBinding});
  await command(['--renew', source], 1);
  await write(source, {...issued, token: issue()});
  assert.equal((await preview()).action, 'renew');
  assert.deepEqual(await readFile(target), before);
  await write(target, {...issued, storageBinding: storageBinding.slice(1)});
  const damaged = await readFile(target);
  await write(source, issued);
  assert.match(await command(['--renew', source], 1), /数据绑定校验失败/u);
  assert.deepEqual(await readFile(target), damaged);
  assert.deepEqual(records, []);
});

test('换成不同令牌后不保留旧令牌的数据绑定，回环中心变更端口时拒绝换证', async t => {
  const {target, source, previous, issued, command, preview, confirm, records} = await fixture(t);
  const other = new URL(issued.centerUrl);
  other.port = other.port === '1' ? '2' : '1';
  await write(source, {...issued, centerUrl: other.origin});
  await command(['--renew', source], 1);
  await write(source, issued);
  await write(target, {...previous, storageBinding: 'invalid'});
  const repair = await preview();
  assert.equal(repair.action, 'repair');
  await command(confirm(repair.challenge), 0);
  assert.deepEqual(JSON.parse(await readFile(target)), {...previous, ...issued});
  assert.deepEqual(records, [['GET', '/api/state', 'summary']]);
});

test('并发换证只有一次提交，绑定、解绑与个人登录选择只改本机选项', async t => {
  const {target, previous, mac, command, preview, confirm} = await fixture(t);
  const args = confirm((await preview()).challenge);
  const results = await Promise.all([command(args, null), command(args, null)]);
  assert.deepEqual(results.sort(), [0, 1]);
  const installed = readClientConfig(target);
  assert.notEqual(installed.token, previous.token);
  assert.deepEqual(await mac(['--bind-profile', '档案 2'], 0), {state: 'imported'});
  assert.equal(readClientConfig(target).profileId, '档案 2');
  for (const value of ['', 'a\nb', ' 档案', 'x'.repeat(181)]) await command(['--bind-profile', value], 1);
  assert.equal(readClientConfig(target).profileId, '档案 2');
  assert.match(await command(['--personal-gpt'], 0), /连接 GPT/u);
  assert.equal(readClientConfig(target).gptSource, 'local');
  await command(['--unbind-profile'], 0);
  assert.deepEqual(readClientConfig(target), {...installed, profileId: null, gptSource: 'local'});
  assert.deepEqual(await readdir(dirname(target)), ['client.json']);
});
