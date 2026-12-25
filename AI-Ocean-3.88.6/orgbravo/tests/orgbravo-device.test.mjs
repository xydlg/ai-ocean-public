import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {readConfig, readPrivate, writeCandidate} from '../src/orgbravo/admin-files.mjs';
import {readServerConfig} from '../src/orgbravo/server-config.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';
import {releaseVersion} from '../src/orgbravo/version.mjs';

const script = name => fileURLToPath(new URL('../scripts/orgbravo-' + name + '.mjs', import.meta.url));
const [a, b, c] = demoAccounts.map(row => row.accountId);
const missing = '98100000000000001234567890123456';
const outside = '98100000000000001234567890123457';
const instant = Date.UTC(2026, 11, 12, 4);
const digest = value => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const put = (path, value) => writeFile(path, typeof value === 'string' ? value : JSON.stringify(value), {mode: 0o600});
const unchanged = (actual, expected) => assert.ok(isDeepStrictEqual(actual, expected), '私有记录与预期不一致');
const add = (config, path) => ['add', '--config', config, '--device-file', path];
const change = (action, config, id, file) => [action, '--config', config, '--id', id, '--expected-file', file];

async function readJson(path) {
  const info = await stat(path);
  assert.equal(info.mode & 0o7777, 0o600);
  assert.equal(info.nlink, 1);
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error('私有文件解析失败');
  }
}

async function sandbox(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-device-admin-')));
  const cleanup = [];
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  });
  const config = join(root, 'config.json');
  const file = join(root, 'device.json');
  const out = join(root, 'out.json');
  const expiresAt = Math.max(instant, Date.now()) + 3_600_000;
  const token = random();
  const owner = {id: 'desk-01', accountIds: [a, b], controlAccountIds: [a, b], tokenHash: digest(token), expiresAt};
  const reader = {id: 'desk-02', accountIds: [c], tokenHash: digest(random()), expiresAt};
  const device = {id: 'new-desk', accountIds: [a, b, missing], tokenHash: digest(random()), expiresAt};
  const task = {id: '9830000000000000123', service: 'status.stdproject.realtime',
    secret: randomBytes(16).toString('hex'), accountIds: [a]};
  const host = demoAccounts[0].host;
  const base = {
    directory: join(root, 'db'), port: 19230, devices: [owner, reader], collectionAccountIds: [a, b, c, missing],
    orderTokenFile: join(root, 'unused-order-file'), orderNames: {[host.awemeId]: host.name},
    orderAnchorIds: {[host.anchorId]: host.name}, anchorLabels: {[host.awemeId]: '合成主播'},
    spiTasks: [task], intervalMs: 3_600_000,
  };
  const original = JSON.stringify(base, null, 2);
  await put(config, original);
  await put(file, device);
  const hidden = [root, token, task.secret, task.id, device.tokenHash, owner.tokenHash, reader.tokenHash];
  async function run(entry, args) {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null);
    assert.ok(!hidden.some(value => (stdout + stderr).includes(value)), '命令输出包含私有资料');
    assert.ok(code === 0 ? !stderr && stdout.trim() : !stdout && /^[^\n]{1,150}\n$/u.test(stderr), '命令回执无效');
    return {code, stdout, stderr};
  }
  const cli = args => run(script('device'), args);
  async function success(...args) {
    const result = await cli(args);
    assert.equal(result.code, 0, '离线设备授权应成功');
    return result.stdout;
  }
  async function reject(...args) {
    const result = await cli(args);
    assert.equal(result.code, 1, '离线设备授权应拒绝此输入');
    return result.stderr;
  }
  return {root, config, file, out, base, owner, reader, token, device, original, hidden, run, cli, success, reject,
    after: close => cleanup.push(close)};
}

async function issue(lab) {
  const {device, root, hidden, run} = lab;
  const issued = join(root, 'issued');
  const result = await run(script('release'), [
    '--device', device.id, '--accounts', device.accountIds.join(','), '--expires', new Date(device.expiresAt).toISOString(),
    '--center', 'https://127.0.0.1/orgbravo/v2/', '--out', issued,
  ]);
  assert.equal(result.code, 0);
  const path = join(issued, 'device.json');
  const record = await readJson(path);
  const client = join(issued, 'client.json');
  const {token} = await readJson(client);
  hidden.push(token, record.tokenHash);
  assert.ok(![token, record.tokenHash].some(value => result.stdout.includes(value)));
  unchanged(record, {...device, tokenHash: digest(token)});
  return {path, record, token, client};
}

async function center(lab, path) {
  const now = () => instant;
  const settings = await readServerConfig(path);
  const sources = await startDemoSources({now, openedAt: instant - 60_000});
  lab.after(() => sources.close());
  const write = createLoopbackWriter({appId: orgbravoAppId, socketPath: join(lab.root, 'unused.sock'),
    port: Number(new URL(sources.url).port), now});
  const server = await startCenter({...settings, ocean: sources.ocean, orders: sources.orders, port: 0, now, write});
  lab.after(() => server.close());
  await server.center.tick();
  async function api(route, token, body, status) {
    const response = await fetch(server.url + route, {
      method: body ? 'POST' : 'GET', headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
      body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(3_000),
    });
    const raw = await response.text();
    assert.equal(response.status, status);
    assert.ok(!lab.hidden.some(value => raw.includes(value)), '中心响应泄露私有资料');
    return JSON.parse(raw);
  }
  const state = (token, status) => api('/api/state', token, null, status);
  const control = (token, body, status) => api('/api/control', token, body, status);
  const publish = async candidate => {
    const config = await readServerConfig(candidate);
    server.replaceDevices(config.devices);
  };
  return {server, api, state, control, publish};
}

test('签发工具生成只读设备，中心实际加载候选配置，逐项调控、清空、撤销，保留其他设备及租约', async t => {
  const lab = await sandbox(t);
  const {root, config, file, base, token, original, hidden, success, reject, run} = lab;
  const issued = await issue(lab);
  const {record, token: viewer} = issued;
  const added = join(root, 'added.json');
  const scope = join(root, 'scope.json');
  const replaced = join(root, 'replaced.json');
  const cleared = join(root, 'cleared.json');
  const revoked = join(root, 'revoked.json');
  const preview = await success('check', ...add(config, issued.path));
  assert.ok(preview.includes('校验通过') && preview.includes('共 3 台设备'));
  await reject(...add(config, issued.client), '--out', added);
  await chmod(issued.path, 0o400);
  await chmod(config, 0o400);
  await success(...add(config, issued.path), '--out', added);
  unchanged(await readJson(added), {...base, devices: [...base.devices, record]});
  const incomplete = await center(lab, added);
  const unavailable = await incomplete.state(viewer, 200);
  assert.equal(unavailable.health.directoryReady, false);
  assert.deepEqual(unavailable.accounts, []);
  assert.deepEqual(unavailable.controlAccountIds, []);
  await incomplete.server.close();
  const verified = join(root, 'verified.json');
  await put(verified, {...await readJson(added), collectionAccountIds: [a, b, c]});
  const {server, api, state, control, publish} = await center(lab, verified);
  const first = await state(viewer, 200);
  assert.deepEqual(first.accounts.map(row => row.accountId), [a, b]);
  assert.deepEqual(first.controlAccountIds, []);
  assert.equal(first.health.spi.configuredTasks, 1);
  const history = id => ({action: 'history', accountId: id});
  await control(viewer, history(a), 403);
  await api('/api/device', viewer, {action: 'control', id: record.id, accounts: [a]}, 404);
  await api('/api/watch', token, {accountIds: [a]}, 200);
  await server.center.tick();
  const view = await state(token, 200);
  assert.deepEqual(view.controlAccountIds, [a, b]);
  const project = view.accounts.find(row => row.accountId === a).detail.standard.find(row => row.awemeId === demoAccounts[0].host.awemeId);
  const lease = {roomId: demoAccounts[0].host.roomId, accountId: a, leaseId: '9840000000000000123'};
  const claim = await control(token, {action: 'claimManaged', ...lease, durationMinutes: 2, maxActions: 1,
    targets: [{edition: 'standard', id: project.id, enable: false, pause: true}]}, 200);
  assert.ok(claim.leaseUntil > instant);
  const readLease = () => server.db.prepare('SELECT * FROM td_managed_lease WHERE leaseId=?').get(lease.leaseId);
  const originalLease = readLease();
  assert.equal(originalLease.leaseUntil, claim.leaseUntil);

  const grant = [...change('control', added, record.id, issued.path), '--accounts', [a, missing].join(',')];
  const before = await readdir(root);
  await success('check', ...grant);
  assert.deepEqual(await readdir(root), before);
  await success(...grant, '--out', scope);
  const withScope = {...record, controlAccountIds: [a, missing]};
  unchanged(await readJson(scope), {...base, devices: [...base.devices, withScope]});
  assert.deepEqual((await state(viewer, 200)).controlAccountIds, []);
  await publish(scope);
  assert.deepEqual((await state(viewer, 200)).controlAccountIds, [a]);
  assert.deepEqual((await control(viewer, history(a), 200)).rows, []);
  await control(viewer, history(b), 403);
  await control(viewer, history(missing), 403);
  await reject(...change('revoke', scope, record.id, issued.path), '--out', revoked);
  await put(file, withScope);
  await success(...change('control', scope, record.id, file), '--accounts', b, '--out', replaced);
  const withB = {...record, controlAccountIds: [b]};
  unchanged(await readJson(replaced), {...base, devices: [...base.devices, withB]});
  await publish(replaced);
  assert.deepEqual((await state(viewer, 200)).controlAccountIds, [b]);
  await control(viewer, history(a), 403);
  await control(viewer, history(b), 200);
  await put(file, withB);
  await success(...change('control', replaced, record.id, file), '--clear', '--out', cleared);
  const readOnly = {...record, controlAccountIds: []};
  unchanged(await readJson(cleared), {...base, devices: [...base.devices, readOnly]});
  await publish(cleared);
  assert.deepEqual((await state(viewer, 200)).controlAccountIds, []);
  await control(viewer, history(b), 403);
  await put(file, readOnly);
  await success(...change('revoke', cleared, record.id, file), '--out', revoked);
  unchanged(await readJson(revoked), base);
  await publish(revoked);
  await state(viewer, 401);
  await control(viewer, history(b), 401);
  assert.deepEqual((await state(token, 200)).controlAccountIds, [a, b]);
  unchanged(readLease(), originalLease);
  assert.equal((await control(token, {action: 'releaseManaged', ...lease}, 200)).leaseUntil, null);
  const spi = await run(script('spi'), ['check', '--config', revoked]);
  assert.equal(spi.code, 0);
  assert.ok(spi.stdout.includes('共 1 项订阅') && !hidden.some(value => spi.stdout.includes(value)));
  unchanged(await readFile(config, 'utf8'), original);
});

test('只读新增拒绝控制字段、越界、过期、重复身份、损坏资料与未指定采集范围的中心', async t => {
  const {root, config, file, out, base, owner, device, hidden, reject, success} = await sandbox(t);
  const args = [...add(config, file), '--out', out];
  const extra = random();
  hidden.push(extra, owner.tokenHash.toUpperCase());
  const records = [
    {id: owner.id}, {tokenHash: owner.tokenHash}, {tokenHash: owner.tokenHash.toUpperCase()},
    {tokenHash: '0'.repeat(63)}, {tokenHash: undefined}, {id: 'desk/01'}, {id: ''}, {id: 12},
    {expiresAt: undefined}, {expiresAt: Date.now() - 1}, {expiresAt: String(device.expiresAt)},
    {expiresAt: Number.MAX_SAFE_INTEGER}, {accountIds: []}, {accountIds: [a, a]}, {accountIds: [a, outside]},
    {accountIds: [Number(a)]}, {accountIds: ['007']}, {accountIds: ['9'.repeat(33)]}, {accountIds: ['*']},
    {controlAccountIds: []}, {controlAccountIds: [a]}, {controlAccountIds: null}, {token: extra}, {company: 'orgbravo'},
  ];
  for (const patch of records) {
    await put(file, {...device, ...patch});
    await reject(...args);
  }
  await put(file, JSON.stringify(device).replace('"id":', '"i\\u0064":"shadow","id":'));
  await reject(...args);
  await put(file, JSON.stringify(device).slice(0, -2));
  await reject(...args);
  await writeFile(file, Buffer.from([0xff, 0xfe]));
  await reject(...args);
  await put(file, device);
  for (const patch of [
    {collectionAccountIds: undefined}, {collectionAccountIds: []}, {collectionAccountIds: [a, b, a]},
    {collectionAccountIds: [a, b]}, {devices: [owner, owner]}, {devices: [{...owner, controlAccountIds: [c]}]},
    {spiTasks: [{...base.spiTasks[0], accountIds: []}]}, {port: 0}, {unexpected: true},
  ]) {
    await put(config, {...base, ...patch});
    await reject(...args);
  }
  await put(config, JSON.stringify(base).replace('"devices":', '"devices":[],"devices":'));
  await reject(...args);
  assert.deepEqual((await readdir(root)).sort(), ['config.json', 'device.json']);
  const minimal = {directory: base.directory, port: base.port, devices: [], collectionAccountIds: [a, b, missing]};
  await put(config, minimal);
  await success(...args);
  unchanged(await readJson(out), {...minimal, devices: [device]});
});

test('撤销和调控逐字段匹配完整旧记录，拒绝跨设备、旧摘要、列表错序及缺失名单', async t => {
  const {root, config, file, out, base, reader, owner, hidden, reject, success} = await sandbox(t);
  const remove = [...change('revoke', config, owner.id, file), '--out', out];
  const control = [...change('control', config, owner.id, file), '--accounts', b, '--out', out];
  const changed = digest(random());
  hidden.push(changed);
  for (const record of [
    reader, {...owner, id: reader.id}, {...owner, tokenHash: changed}, {...owner, expiresAt: owner.expiresAt + 1},
    {...owner, accountIds: [b, a]}, {...owner, accountIds: [a]}, {...owner, controlAccountIds: undefined},
    {...owner, controlAccountIds: []}, {...owner, controlAccountIds: [a]}, {...owner, controlAccountIds: [b, a]},
    {...owner, extra: true}, [owner], {devices: [owner]}, base,
  ]) {
    await put(file, record);
    await reject(...remove);
    await reject(...control);
  }
  await put(file, {...reader, controlAccountIds: []});
  await reject(...change('revoke', config, reader.id, file), '--out', out);
  await put(file, owner);
  await reject(...change('revoke', config, 'unknown', file), '--out', out);
  await reject(...change('control', config, reader.id, file), '--clear', '--out', out);
  const altered = {...base, devices: [{...owner, tokenHash: changed}, reader]};
  await put(config, altered);
  await reject(...remove);
  await reject(...control);
  await put(config, {...base, collectionAccountIds: undefined});
  await reject(...remove);
  await reject(...control);
  const expired = {...owner, expiresAt: Date.now() - 100};
  await put(config, {...base, devices: [expired, reader]});
  await put(file, expired);
  await reject(...control);
  await reject(...change('control', config, owner.id, file), '--clear', '--out', out);
  assert.deepEqual((await readdir(root)).sort(), ['config.json', 'device.json']);
  await success(...remove);
  unchanged(await readJson(out), {...base, devices: [reader]});
  await reject(...change('revoke', out, owner.id, file), '--out', join(root, 'second.json'));
});

test('控制名单必须明确且同时位于两个授权范围，命令拒绝混用、重复、空值或额外参数', async t => {
  const {config, file, out, owner, base, success, reject} = await sandbox(t);
  const args = change('control', config, owner.id, file);
  const remove = change('revoke', config, owner.id, file);
  const target = ['--out', out];
  await put(file, owner);
  const help = await success('--help');
  assert.equal(help.split('\n', 1)[0], `企业乙 ${releaseVersion} 中心管理员离线设备授权`);
  for (const text of ['add', 'revoke', 'control', '--expected-file', '--device-file', '--accounts', '--clear', 'check']) {
    assert.ok(help.includes(text));
  }
  for (const accounts of [
    '*', 'all', '0', '0' + a, '1e2', '', ' ', a + ',', ',' + a, a + ', ' + b, a + ',' + a, a + '，' + b,
    c, missing, outside, a + ',' + outside, a + '\n', a + '\u0001', '9'.repeat(33),
  ]) await reject(...args, '--accounts', accounts, ...target);
  for (const invalid of [
    [], ['--help', 'control'], ['check'], ['check', ...args, '--clear', ...target],
    ['constructor', '--config', config, ...target], ['add', '--config', config, ...target],
    [...add(config, file), '--accounts', a, ...target], [...add(config, file), '--id', owner.id, ...target],
    [...args, ...target], [...args, '--clear'], [...args, '--clear', '--accounts', b, ...target],
    [...args, '--clear=false', ...target], [...args, '--clear', '--clear', ...target],
    [...args, '--clear', ...target, '--'], [...args, '--accounts', a, '--accounts', b, ...target],
    ['control', '--id', owner.id, '--expected-file', file, '--clear', ...target],
    ['control', '--config', config, '--id', owner.id, '--accounts', a, ...target],
    ['revoke', '--config', config, '--expected-file', file, ...target],
    ['revoke', '--config', config, '--id', owner.id, ...target],
    [...remove, '--id', owner.id, ...target], [...remove, '--device-file', file, ...target],
    [...remove, '--expected-file', file, ...target], [...remove, '--config', config, ...target],
    [...remove, '--token', ...target], [...remove, '--clear', ...target], [...remove, ...target, ...target],
    [...remove, '--out', ''], [...remove, ...target, 'extra'], [...remove, ...target, '--help'],
  ]) await reject(...invalid);
  await put(config, {...base, collectionAccountIds: [a, c]});
  await reject(...args, '--accounts', b, ...target);
  await success(...args, '--accounts', a, ...target);
  const candidate = await readJson(out);
  unchanged(candidate.devices[0], {...owner, controlAccountIds: [a]});
  assert.deepEqual(candidate.collectionAccountIds, [a, c]);
});

test('仅接收私有普通文件，拒绝符号链接、硬链接、宽权限、已有文件及保留路径', async t => {
  const {root, config, file, out, base, original, device, owner, reject} = await sandbox(t);
  const args = [...add(config, file), '--out', out];
  const expected = join(root, 'expected.json');
  await put(expected, owner);
  const revoke = [...change('revoke', config, owner.id, expected), '--out', out];
  const alias = join(root, 'alias');
  const shared = join(root, 'shared');
  await mkdir(shared, {mode: 0o700});
  await symlink(root, alias);
  for (const path of [file, config, expected]) {
    const command = path === expected ? revoke : args;
    await chmod(path, 0o640);
    await reject(...command);
    await chmod(path, 0o600);
    const linkPath = join(root, 'unsafe');
    await link(path, linkPath);
    await reject(...command);
    await unlink(linkPath);
    await symlink(path, linkPath);
    const replacement = value => command.map(arg => arg === path ? value : arg);
    await reject(...replacement(linkPath));
    await unlink(linkPath);
    await reject(...replacement(path.replace(root, alias)));
    await reject(...replacement(path.slice(root.length + 1)));
    await reject(...replacement(shared));
    const copy = join(shared, 'unsafe.json');
    await put(copy, await readFile(path, 'utf8'));
    await chmod(shared, 0o755);
    await reject(...replacement(copy));
    await chmod(shared, 0o700);
    await unlink(copy);
  }
  await symlink(config, out);
  await reject(...args);
  await unlink(out);
  await chmod(shared, 0o755);
  await mkdir(base.directory, {mode: 0o700});
  for (const target of [config, file, base.orderTokenFile, join(base.directory, 'orgbravo-v2.sqlite'),
    join(base.directory, 'orgbravo-v2.sqlite-wal'), join(shared, 'out.json'), join(alias, 'out.json'), 'out.json']) {
    await reject(...add(config, file), '--out', target);
  }
  await put(file, JSON.stringify(device) + ' '.repeat(128 * 1024));
  await reject(...args);
  await put(file, device);
  await put(config, original + ' '.repeat(512 * 1024));
  await reject(...args);
  await put(config, original);
  unchanged(await readFile(config, 'utf8'), original);
  unchanged(await readJson(file), device);
  assert.deepEqual(await readdir(shared), []);
  assert.deepEqual(await readdir(base.directory), []);
  assert.deepEqual((await readdir(root)).sort(), ['alias', 'config.json', 'db', 'device.json', 'expected.json', 'shared']);
});

test('校验后原配置或授权记录被原地修改或替换时拒绝写入，并发发布仅一份成功', async t => {
  const {root, config, file, out, original, base, device, cli} = await sandbox(t);
  const concurrent = join(root, 'alternate.json');
  for (const path of [config, file]) {
    for (const replace of [false, true]) {
      const inputs = new Map();
      const source = await readConfig(config, inputs);
      const record = await readPrivate(file, 128 * 1024, inputs);
      const contents = await readFile(path, 'utf8');
      if (replace) {
        await put(concurrent, contents);
        await rename(concurrent, path);
      } else {
        await put(path, contents + '\n');
      }
      await assert.rejects(writeCandidate({...source, devices: [...source.devices, record]}, out, inputs, null),
        /输入文件已变化/u);
      assert.deepEqual((await readdir(root)).sort(), ['config.json', 'device.json']);
      await put(path, contents);
    }
  }
  const results = await Promise.all(Array.from({length: 4}, () => cli([...add(config, file), '--out', out])));
  assert.deepEqual(results.map(row => row.code).sort(), [0, 1, 1, 1]);
  assert.ok(results.filter(row => row.code).every(row => row.stderr.includes('输出路径已存在')));
  unchanged(await readJson(out), {...base, devices: [...base.devices, device]});
  unchanged(await readFile(config, 'utf8'), original);
  unchanged(await readJson(file), device);
  assert.deepEqual((await readdir(root)).sort(), ['config.json', 'device.json', 'out.json']);
});

test('达到中心设备数量或候选文件字节上限时，预览和写入同时拒绝', async t => {
  const {config, file, out, base, device, reject} = await sandbox(t);
  const devices = Array.from({length: 1024}, (_, i) => ({...device, id: 'viewer-' + i, tokenHash: digest(random())}));
  await put(config, {...base, devices});
  assert.equal((await readServerConfig(config)).devices.length, 1024);
  await reject('check', ...add(config, file));
  await reject(...add(config, file), '--out', out);
  const accounts = devices.map((_, i) => String(10980000000000000000n + BigInt(i)));
  const large = {...base, collectionAccountIds: accounts, devices: devices.slice(0, 21).map(row => ({...row, accountIds: accounts})),
    spiTasks: []};
  const extra = {...device, accountIds: accounts};
  assert.ok(Buffer.byteLength(JSON.stringify(large)) < 512 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify({...large, devices: [...large.devices, extra]})) > 512 * 1024);
  await put(config, large);
  await put(file, extra);
  assert.equal((await readServerConfig(config)).devices.length, 21);
  assert.ok((await reject('check', ...add(config, file))).includes('512 KiB'));
  assert.ok((await reject(...add(config, file), '--out', out)).includes('512 KiB'));
  await assert.rejects(stat(out), {code: 'ENOENT'});
});

test('设备授权工具和私有读写模块仅进入中心包，包内命令可独立生成候选配置', async t => {
  const {root, config, file, out, run, base, device} = await sandbox(t);
  const bundle = join(root, 'bundle');
  const packed = await run(script('release-pack'), ['--out', bundle]);
  assert.equal(packed.code, 0);
  const cli = 'scripts/orgbravo-device.mjs';
  for (const path of [cli, 'src/orgbravo/device-admin.mjs', 'src/orgbravo/admin-files.mjs']) {
    assert.ok((await stat(join(bundle, 'Center', path))).isFile());
    for (const name of ['Desktop', 'Demo']) await assert.rejects(stat(join(bundle, name, path)), {code: 'ENOENT'});
  }
  const applied = await run(join(bundle, 'Center', cli), [...add(config, file), '--out', out]);
  assert.equal(applied.code, 0);
  unchanged(await readJson(out), {...base, devices: [...base.devices, device]});
});
