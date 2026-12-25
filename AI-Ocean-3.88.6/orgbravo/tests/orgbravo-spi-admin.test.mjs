import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, createHmac, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {readServerConfig} from '../src/orgbravo/server-config.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';

const cli = fileURLToPath(new URL('../scripts/orgbravo-spi.mjs', import.meta.url));
const rejectedApps = ['9000000000000199', String(BigInt(appId) + 1n)];
const callbackPath = '/bridge/public/spi/oceanengine/orgbravo/';
const service = 'status.stdproject.realtime';
const id = '9830000000000000123';
const account = '9810000000000000111';
const other = '9810000000000000112';
const outside = '9810000000000000113';
const project = '9820000000000000123';
const clock = Date.UTC(2026, 11, 12, 3, 30);
const randomSecret = () => randomBytes(16).toString('hex');
const taskRecord = ({id, service, secret, accountIds}) => ({id, service, secret, accountIds});
const put = (path, data) => writeFile(path, typeof data === 'string' ? data : JSON.stringify(data), {mode: 0o600});

async function privateJson(path) {
  const info = await stat(path);
  assert.equal(info.mode & 0o7777, 0o600);
  assert.equal(info.nlink, 1);
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error('私有输出文件无法解析');
  }
}

async function sandbox(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'orgbravo-spi-admin-')));
  const cleanup = [];
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  });
  const config = join(dir, 'center.json');
  const task = join(dir, 'task.json');
  const out = join(dir, 'new.json');
  const existing = {id: '9830000000000000122', service, accountIds: [other], secret: randomSecret()};
  const token = randomSecret();
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const base = {
    directory: join(dir, 'db'), port: 19223, devices: [{id: 'local', tokenHash, expiresAt: clock + 60_000,
      accountIds: [account], controlAccountIds: []}], collectionAccountIds: [account, other], spiTasks: [existing],
  };
  const entry = {appId, callbackPath, service, id, accountIds: [account], secret: randomSecret()};
  const hidden = [dir, token, tokenHash, existing.secret, entry.secret, id, account];
  async function run(args) {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null);
    assert.ok(!hidden.some(value => (stdout + stderr).includes(value)), '命令行输出包含私有字段');
    assert.ok(code === 0 ? !stderr && stdout.trim() : !stdout && /^[^\n]{1,120}\n$/u.test(stderr),
      '命令行输出须为单行脱敏消息');
    return {code, stdout, stderr};
  }
  async function success(...args) {
    const {code, stdout} = await run(args);
    assert.equal(code, 0, '离线命令应成功执行');
    return stdout;
  }
  async function reject(...args) {
    const {code, stderr} = await run(args);
    assert.equal(code, 1, '离线命令应拒绝无效输入');
    return stderr;
  }
  return {dir, config, task, out, existing, base, token, entry, hidden, run, success, reject, after: fn => cleanup.push(fn)};
}

test('管理员独立生成私有资料，校验模式只读，候选配置中只追加指定订阅', async t => {
  const {dir, config, task, out, existing, base, hidden, success, reject} = await sandbox(t);
  const second = join(dir, 'second.json');
  const generate = ['generate', '--service', service, '--out', task];
  const log = await success(...generate);
  const draft = await privateJson(task);
  assert.ok(/^[A-Za-z0-9]{32}$/u.test(draft.secret));
  assert.ok(!log.includes(draft.secret));
  assert.ok(isDeepStrictEqual(draft, {appId, callbackPath, service, secret: draft.secret, id: null, accountIds: []}));
  hidden.push(draft.secret);
  await reject(...generate);
  assert.ok(isDeepStrictEqual(await privateJson(task), draft));
  const nextService = 'report.promotion.activeprogram';
  const nextLog = await success('generate', '--service', nextService, '--out', second);
  const next = await privateJson(second);
  assert.ok(/^[A-Za-z0-9]{32}$/u.test(next.secret) && next.secret !== draft.secret && !nextLog.includes(next.secret));
  const source = {...base, orderTokenFile: join(dir, 'absent'), orderNames: {synthetic: '合成主播'},
    orderAnchorIds: {'9870000000000000001': '合成主播'}, anchorLabels: {synthetic: '合成展示名'}};
  const original = JSON.stringify(source, null, 2);
  await put(config, original);
  await chmod(config, 0o400);
  const inputs = ['--config', config, '--task', task, '--task', second];
  await reject('check', ...inputs);
  const firstTask = {...draft, id, accountIds: [account]};
  const nextTask = {...next, id: '9'.repeat(32), accountIds: [account, other], secret: randomBytes(3).toString('hex')};
  hidden.push(nextTask.secret);
  await put(task, firstTask);
  await put(second, nextTask);
  await chmod(second, 0o400);
  const before = await readdir(dir);
  assert.ok((await success('check', ...inputs)).includes('待追加 2 项，共 3 项'));
  assert.deepEqual(await readdir(dir), before);
  await success('append', ...inputs, '--out', out);
  const result = await privateJson(out);
  assert.ok(isDeepStrictEqual(result, {...source, spiTasks: [existing, taskRecord(firstTask), taskRecord(nextTask)]}));
  assert.equal((await readServerConfig(out)).spiTasks.length, 3);
  assert.ok((await success('check', '--config', out)).includes('待追加 0 项，共 3 项'));
  for (const conflict of [config, task, second, out, source.orderTokenFile]) {
    await reject('append', ...inputs, '--out', conflict);
  }
  assert.ok(await readFile(config, 'utf8') === original);
  assert.ok(isDeepStrictEqual(await privateJson(task), firstTask));
  assert.ok(isDeepStrictEqual(await privateJson(out), result));
  assert.deepEqual((await readdir(dir)).sort(), ['center.json', 'new.json', 'second.json', 'task.json']);
});

test('应用、回调、服务、验证密钥、ID 和采集范围严格校验，拒绝任何重复订阅', async t => {
  const {dir, config, task, out, existing, entry, base, hidden, reject, success} = await sandbox(t);
  const append = ['append', '--config', config, '--task', task, '--out', out];
  await put(config, base);
  const bad = [
    {appId: Number(appId)}, ...rejectedApps.map(appId => ({appId})), {callbackPath: callbackPath.slice(0, -1)},
    {callbackPath: callbackPath + '?event=verify_webhook'}, {callbackPath: 'https://invalid.example' + callbackPath},
    {service: 'status.unknown.realtime'}, {service: service + ' '}, {id: Number(id)}, {id: '0'}, {id: '01'},
    {id: '9'.repeat(33)}, {id: '1e10'}, {id: existing.id}, {secret: existing.secret}, {secret: 'abcd1'},
    {secret: 'x'.repeat(33)}, {secret: '含汉字123456'}, {secret: 'secret-1'}, {secret: 123456}, {secret: null},
    {accountIds: []}, {accountIds: [account, account]}, {accountIds: [Number(account)]}, {accountIds: [account, outside]},
    {accountIds: [account, other]}, {accountIds: ['0' + account]}, {accountIds: [account + ' ']}, {extra: 'unexpected'},
  ];
  for (const patch of bad) {
    if (typeof patch.secret === 'string') hidden.push(patch.secret);
    await put(task, {...entry, ...patch});
    await reject(...append);
  }
  await put(task, JSON.stringify(entry).replace('"id":', '"i\\u0064":"1","id":'));
  await reject(...append);
  await put(task, JSON.stringify(entry).slice(0, -2));
  await reject(...append);
  await put(task, entry);
  await reject(...append, '--task', task);
  const second = join(dir, 'repeated.json');
  for (const patch of [{id}, {secret: entry.secret}, {service}]) {
    await put(second, {...entry, id: '9830000000000000124', secret: randomSecret(), service: 'status.project.realtime', ...patch});
    await reject(...append, '--task', second);
  }
  for (const patch of [
    {collectionAccountIds: undefined}, {collectionAccountIds: []}, {collectionAccountIds: [account]},
    {collectionAccountIds: [other]}, {collectionAccountIds: [account, account, other]},
    {spiTasks: [{...existing, secret: 'unusable-key'}]}, {devices: [{...base.devices[0], controlAccountIds: [other]}]},
    {extra: true}, {port: 0},
  ]) {
    await put(config, {...base, ...patch});
    await reject(...append);
  }
  await put(config, JSON.stringify(base).replace('"port":', '"port":8000,"port":'));
  await reject(...append);
  await put(config, {...base, spiTasks: undefined});
  await success('check', '--config', config, '--task', task);
  assert.deepEqual((await readdir(dir)).sort(), ['center.json', 'repeated.json', 'task.json']);
  await success(...append);
  assert.ok(isDeepStrictEqual(await privateJson(out), {...base, spiTasks: [taskRecord(entry)]}));
});

test('拒绝宽权限、链接、超限输入和非预期参数，并发创建同名文件只允许一次成功', async t => {
  const {dir, config, task, out, entry, base, run, reject} = await sandbox(t);
  await put(config, base);
  await put(task, entry);
  const append = ['append', '--config', config, '--task', task, '--out', out];
  const generate = ['generate', '--service', service, '--out', out];
  for (const args of [
    ['generate', '--service', 'other', '--out', out], [...generate, '--secret'], [...generate, '--out', config],
    ['generate', '--service', service, '--out', 'relative.json'], ['check', '--config', config, '--out', out],
    ['append', '--config', config, '--out', out], [...append, '--config', config], [...append, '--secret'],
    [...append, 'extra'], ['check', '--config', 'center.json'], ['check', '--config', config, '--task', 'task.json'],
  ]) await reject(...args);
  for (const path of [config, task]) {
    await chmod(path, 0o640);
    await reject(...append);
    await chmod(path, 0o600);
    const hardLink = join(dir, 'hard-link');
    await link(path, hardLink);
    await reject(...append);
    await unlink(hardLink);
    const symbolic = join(dir, 'symbolic');
    await symlink(path, symbolic);
    await reject(...append.map(arg => arg === path ? symbolic : arg));
    await unlink(symbolic);
  }
  const alias = join(dir, 'alias');
  await symlink(dir, alias);
  await reject(...append.map(arg => arg === task ? join(alias, 'task.json') : arg));
  await reject(...append.map(arg => arg === out ? join(alias, 'new.json') : arg));
  await symlink(config, out);
  await reject(...append);
  await unlink(out);
  const shared = join(dir, 'shared');
  await mkdir(shared);
  await chmod(shared, 0o755);
  await reject(...generate.map(arg => arg === out ? join(shared, 'new.json') : arg));
  assert.deepEqual(await readdir(shared), []);
  await put(task, JSON.stringify(entry) + ' '.repeat(64 * 1024));
  await reject(...append);
  await put(task, entry);
  await put(config, JSON.stringify(base) + ' '.repeat(512 * 1024));
  await reject(...append);
  await put(config, base);
  const files = await readdir(dir);
  const responses = await Promise.all([run(append), run(append), run(append)]);
  assert.deepEqual(responses.map(r => r.code).sort(), [0, 1, 1]);
  assert.deepEqual((await readdir(dir)).sort(), [...files, 'new.json'].sort());
  assert.ok(isDeepStrictEqual(await privateJson(out), {...base, spiTasks: [...base.spiTasks, taskRecord(entry)]}));
  assert.ok(isDeepStrictEqual(await privateJson(config), base));
  assert.ok(isDeepStrictEqual(await privateJson(task), entry));
});

test('候选配置超过中心文件上限时，校验和追加均拒绝且不留下临时文件', async t => {
  const {dir, config, task, out, base, entry, reject} = await sandbox(t);
  const accounts = Array.from({length: 1024}, (_, index) => String(10980000000000000000n + BigInt(index)));
  const devices = Array.from({length: 21}, (_, index) => ({
    id: 'reader-' + index, tokenHash: randomBytes(32).toString('hex'), accountIds: accounts, expiresAt: clock,
  }));
  const source = {...base, devices, spiTasks: [], collectionAccountIds: accounts};
  const subscription = {...entry, accountIds: accounts};
  assert.ok(Buffer.byteLength(JSON.stringify(source)) < 512 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify({...source, spiTasks: [taskRecord(subscription)]})) > 512 * 1024);
  await put(config, source);
  await put(task, subscription);
  assert.equal((await readServerConfig(config)).devices.length, devices.length);
  const inputs = ['--config', config, '--task', task];
  for (const error of [await reject('check', ...inputs), await reject('append', ...inputs, '--out', out)]) {
    assert.ok(error.includes('512 KiB'));
  }
  assert.deepEqual((await readdir(dir)).sort(), ['center.json', 'task.json']);
});

test('管理员工具仅进入中心包，离线打包后可独立校验，私有资料不随包分发', async t => {
  const {dir, config, task, out, base, entry, existing, hidden} = await sandbox(t);
  await put(config, base);
  await put(task, entry);
  const pack = fileURLToPath(new URL('../scripts/orgbravo-release-pack.mjs', import.meta.url));
  const run = args => spawnSync(process.execPath, args, {cwd: dir, encoding: 'utf8', timeout: 10_000});
  const release = run([pack, '--out', out]);
  assert.equal(release.status, 0);
  const tool = 'scripts/orgbravo-spi.mjs';
  for (const name of ['Center', 'Desktop', 'Demo']) {
    const root = join(out, name);
    const paths = await readdir(root, {recursive: true, withFileTypes: true});
    const files = paths.filter(path => path.isFile()).map(path => join(path.parentPath, path.name));
    for (const file of [tool, 'src/orgbravo/spi-admin.mjs']) {
      assert.equal(files.includes(join(root, file)), name === 'Center');
    }
    for (const path of files) {
      const bytes = await readFile(path);
      assert.ok(!bytes.includes(entry.secret) && !bytes.includes(existing.secret));
    }
  }
  const check = run([join(out, 'Center', tool), 'check', '--config', config, '--task', task]);
  assert.equal(check.status, 0);
  assert.ok(!hidden.some(value => (release.stdout + release.stderr + check.stdout + check.stderr).includes(value)));
  assert.ok(check.stdout.includes('待追加 1 项，共 2 项'));
});

async function source(after) {
  const reads = [];
  const responses = {
    directory: [{accountId: account, name: '合成账户甲'}, {accountId: other, name: '合成账户乙'}],
    costs: [account, other].map(accountId => ({accountId, spendFen: 0})),
    awemes: [], rooms: [], detail: {standard: [], marketing: [], tasks: [], materials: [], partial: false},
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const kind = url.pathname.slice(1);
    if (!Object.hasOwn(responses, kind)) return res.writeHead(404).end();
    reads.push({kind, id: url.searchParams.get('id')});
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(responses[kind]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const ocean = Object.fromEntries(Object.keys(responses).map(kind => [kind, async accountId => {
    const query = typeof accountId === 'string' ? '?id=' + accountId : '';
    const response = await fetch(origin + '/' + kind + query, {signal: AbortSignal.timeout(2000)});
    if (!response.ok) throw new Error('本地数据源请求失败');
    return response.json();
  }]));
  return {ocean, reads};
}

async function until(read) {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    if (await read()) return;
    await wait(10);
  }
  assert.fail('本地回调服务处理超时');
}

test('中心读取 CLI 候选配置，HTTP 验证回调和签名，SQLite 隔离跨户、重放、冲突与撤权', async t => {
  const {config, task, out, base, existing, token, hidden, after, success} = await sandbox(t);
  await put(config, {...base, intervalMs: 25});
  await success('generate', '--service', service, '--out', task);
  const entry = {...await privateJson(task), id, accountIds: [account]};
  hidden.push(entry.secret);
  await put(task, entry);
  await success('append', '--config', config, '--task', task, '--out', out);
  const candidate = await readServerConfig(out);
  const {ocean, reads} = await source(after);
  const start = async settings => {
    const app = await startCenter({...settings, port: 0, ocean, now: () => clock});
    after(() => app.close());
    return app;
  };
  const app = await start(candidate);
  const endpoint = app.url + entry.callbackPath;
  const challenge = '9876543210123456789';
  const check = await fetch(endpoint + '?event=verify_webhook&challenge=' + challenge);
  assert.equal(check.status, 200);
  assert.ok(await check.text() === '{"BaseResp":{"StatusCode":200,"StatusMessage":"ok"},"challenge":' + challenge + '}');
  const status = async center => {
    const response = await fetch(center.url + '/api/state', {headers: {Authorization: 'Bearer ' + token}});
    assert.equal(response.status, 200);
    const raw = await response.text();
    assert.ok(![entry.secret, existing.secret, token, task, out, id, existing.id, service].some(value => raw.includes(value)));
    return JSON.parse(raw);
  };
  await until(async () => (await status(app)).accounts.length === 1);
  assert.equal((await status(app)).health.spi.configuredTasks, 2);
  const event = {
    app_id: appId, subscribe_task_id: id, service_label: service, message_id: '合成状态变更',
    timestamp: clock, publish_time: clock - 1_000, nonce: '9210000000000000000',
    data: {account_id: account, account_type: 'ADVERTISER', event: 'PROJECT_STATUS_CHANGE',
      content: {project_ids: [project], status_first: 'PROJECT_STATUS_ENABLE', status_second: []}},
  };
  async function post(center, data, secret, expected) {
    const body = JSON.stringify(data, null, 2) + '\n';
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    const response = await fetch(center.url + entry.callbackPath, {
      method: 'POST', body, headers: {'Content-Type': 'application/json', 'X-Open-Signature': signature},
      signal: AbortSignal.timeout(2_000),
    });
    assert.equal(response.status, expected);
    const raw = await response.text();
    assert.ok(![entry.secret, existing.secret, signature, id, account, other].some(value => raw.includes(value)));
    assert.equal(JSON.parse(raw).BaseResp.StatusCode, expected);
  }
  const inbox = center => center.db.prepare('SELECT * FROM orgbravo_spi_inbox').all();
  await post(app, event, existing.secret, 401);
  await post(app, {...event, data: {...event.data, account_id: other}}, entry.secret, 403);
  for (const app_id of rejectedApps) await post(app, {...event, app_id}, entry.secret, 403);
  await post(app, {...event, timestamp: clock - 300_001}, entry.secret, 400);
  assert.equal(inbox(app).length, 0);
  await post(app, event, entry.secret, 200);
  await post(app, event, entry.secret, 200);
  await post(app, {...event, message_id: '相同随机数'}, entry.secret, 409);
  await post(app, {...event, nonce: '10', publish_time: clock}, entry.secret, 409);
  await until(() => inbox(app)[0].completed_at === clock);
  const rows = inbox(app);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'standard');
  assert.equal(rows[0].account_id, account);
  assert.equal(rows[0].subscribe_id, id);
  assert.ok(!JSON.stringify(rows).includes(entry.secret));
  await until(() => reads.some(read => read.kind === 'detail' && read.id === account));
  assert.ok(!reads.some(read => read.kind === 'detail' && read.id === other));
  assert.equal((await status(app)).health.spi.pending, 0);
  await app.close();
  const reopened = await start(candidate);
  await post(reopened, event, entry.secret, 200);
  assert.equal(inbox(reopened).length, 1);
  await reopened.close();
  const revoked = await start(await readServerConfig(config));
  assert.equal((await status(revoked)).health.spi.configuredTasks, 1);
  await post(revoked, {...event, message_id: '已撤销', nonce: '12'}, entry.secret, 401);
  assert.equal(inbox(revoked).length, 1);
});
