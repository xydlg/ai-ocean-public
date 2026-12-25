import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash, generateKeyPairSync, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {demoAccounts, startDemoSources} from '../../../../scripts/orgbravo-demo-data.mjs';
import {menuStatus} from '../../../../scripts/orgbravo-mac-session.mjs';
import {startCenter} from '../../../../src/orgbravo/server.mjs';
import {releaseBuild} from '../../../../src/orgbravo/version.mjs';

const script = join(import.meta.dirname, '../../../../scripts/orgbravo-mac-session.mjs');
const clear = {issue: 'ok', pending: 0, unread: 0, risks: 0};
const reads = ['overview.read', 'maintenance.list', 'safety.list'];

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function close(server) {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

test('菜单仅向指定回环端口同源读取工作区，拒绝重定向、替代主机、路径和附带参数', async t => {
  const attempts = [];
  const server = createServer((req, res) => {
    const {origin, host, authorization, cookie, 'x-orgbravo': protocol} = req.headers;
    attempts.push([req.method, req.url, origin, host, authorization, cookie, protocol]);
    res.writeHead(307, {Location: '/redirect'}).end();
  });
  const url = await listen(server);
  t.after(() => close(server));
  const issue = {...clear, issue: 'center'};
  for (const value of [url + '/', url + '?next=1', url + '#', url.replace('127.0.0.1', 'localhost'),
    url.replace('127.0.0.1', '127.1'), url.replace('127.0.0.1', 'user@127.0.0.1'), 'http://127.0.0.1:65536', url]) {
    assert.deepEqual(await menuStatus(value, AbortSignal.timeout(3000)), issue);
  }
  assert.deepEqual(attempts, [['POST', '/api/workspace', url, new URL(url).host, undefined, undefined, '2.0']]);
});

async function gateway(target) {
  let gate, offline = false;
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const {domain, action, request} = JSON.parse(body);
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/control');
    assert.equal(action, 'workspace');
    assert.deepEqual(request, {action: domain === 'overview' ? 'read' : 'list'});
    requests.push(domain + '.' + request.action);
    if (offline) return res.destroy();
    if (gate) {
      gate.arrived.resolve();
      await gate.resume.promise;
      if (res.destroyed) return;
    }
    const result = await fetch(target + req.url, {method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: {'Content-Type': 'application/json', Authorization: req.headers.authorization}});
    const headers = {'Content-Type': result.headers.get('content-type')};
    if (result.headers.has('x-orgbravo-time')) headers['X-Orgbravo-Time'] = result.headers.get('x-orgbravo-time');
    res.writeHead(result.status, headers).end(Buffer.from(await result.arrayBuffer()));
  });
  const release = () => { gate?.resume.resolve(); gate = null; };
  return {url: await listen(server), take: () => requests.splice(0), disconnect: value => { offline = value; },
    hold() {
      gate = {arrived: Promise.withResolvers(), resume: Promise.withResolvers()};
      return gate.arrived.promise;
    },
    release, close() { release(); return close(server); }};
}

function launch(home, args, entry = script) {
  const child = spawn(process.execPath, [entry, ...args], {cwd: home, stdio: 'pipe', timeout: 20_000,
    env: {HOME: home, TMPDIR: home, CFFIXED_USER_HOME: home, CODEX_HOME: home}});
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const lines = createInterface({input: child.stdout});
  const results = [];
  lines.on('line', line => results.push(line));
  async function next() {
    const [line] = await once(lines, 'line', {signal: AbortSignal.timeout(5000)});
    return JSON.parse(line);
  }
  return {next, ask: () => child.stdin.write('?'), async poll(commands = '?') { child.stdin.write(commands); return next(); },
    async stop(expected = []) {
      child.stdin.end();
      assert.deepEqual(await closed, [0, null]);
      const entries = stderr ? stderr.trimEnd().split('\n').map(line => JSON.parse(line)) : [];
      assert.deepEqual(entries.map(row => [row.status, row.errorKind]), expected);
      assert.equal(new Set(entries.map(row => row.traceId)).size, expected.length);
      for (const {traceId, elapsedMs, status, errorKind, ...fields} of entries) {
        assert.match(traceId, /^[a-f0-9]{32}$/u);
        assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0);
        assert.deepEqual(fields, {stage: 'client', tenant: 'orgbravo', build: releaseBuild,
          route: '/api/workspace', outbound: false});
      }
      return results.length;
    }};
}

test('2.8 兼容包保留更新模块，使用外部 Node 启动菜单时拒绝安装', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'td-old-menu-')));
  t.after(() => rm(home, {recursive: true, force: true}));
  const out = join(home, 'release');
  const scripts = join(import.meta.dirname, '../../../../scripts');
  await promisify(execFile)(process.execPath, [join(scripts, 'orgbravo-mac-build.mjs'),
    '--out', out, '--version', '2.8'], {cwd: home, timeout: 300_000});
  const packaged = join(out, '企业乙投放工作台 2.8.app/Contents/Resources/Desktop/scripts');
  for (const type of ['mac-session', 'online', 'update-package', 'update-key']) {
    const name = 'orgbravo-' + type + '.mjs';
    assert.deepEqual(await readFile(join(packaged, name)), await readFile(join(scripts, name)));
  }
  // 公开版不内置更新公钥。仅为本轮临时构建启用更新分支。
  const key = generateKeyPairSync('ed25519').publicKey.export({format: 'der', type: 'spki'}).toString('base64');
  await writeFile(join(packaged, 'orgbravo-update-key.mjs'), `export const updatePublicKey = '${key}';\n`);
  const folder = join(home, '.local/share/ai-ocean-public/2.0');
  await mkdir(folder, {recursive: true, mode: 0o700});
  await writeFile(join(folder, 'client.json'), JSON.stringify({
    centerUrl: 'http://127.0.0.1:0', token: randomUUID(), port: 0,
  }), {mode: 0o600});
  const owner = launch(home, ['--menu'], join(packaged, 'orgbravo-mac-session.mjs'));
  try {
    assert.equal((await owner.next()).state, 'owner');
    for (const command of ['+', '!', 'I']) {
      assert.deepEqual(await owner.poll(command), {update: 'checking'});
      assert.deepEqual(await owner.next(), {update: 'error'});
    }
  } finally { assert.equal(await owner.stop(), 7); }
});

test('手动更新版菜单不响应在线安装命令，仍串行读取中心，合并重复轮询，恢复后清空汇总，撤权、共享与退出时停止读取', {timeout: 25_000}, async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'td-menu-')));
  const folder = join(home, '.local/share/ai-ocean-public/2.0');
  const services = [], clients = new Set();
  t.after(async () => {
    try {
      for (const client of clients) await client.stop();
      for (const service of services.reverse()) await service.close();
    } finally { await rm(home, {recursive: true, force: true}); }
  });
  const sources = await startDemoSources({now: Date.now, openedAt: Date.now() - 120_000, standalone: true});
  services.push(sources);
  const token = randomUUID();
  const device = {id: 'synthetic-owner', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: demoAccounts.map(row => row.accountId)};
  const adminDeviceIds = [device.id];
  let expiry = Date.now() + 86_400_000;
  const center = await startCenter({directory: join(home, 'center'), now: Date.now, intervalMs: 3_600_000,
    ocean: sources.ocean, orders: sources.orders, devices: [device], collectionAccountIds: device.accountIds, adminDeviceIds, maintenanceEnabled: true,
    readOceanExpiry: () => expiry});
  services.push(center);
  await center.center.tick();
  const proxy = await gateway(center.url);
  services.push(proxy);
  await mkdir(folder, {recursive: true, mode: 0o700});
  const configure = port => writeFile(join(folder, 'client.json'), JSON.stringify({centerUrl: proxy.url, token, port}),
    {mode: 0o600});
  function start(args) {
    const client = launch(home, args);
    clients.add(client);
    return client;
  }
  async function stop(client, count, traces) {
    clients.delete(client);
    assert.equal(await client.stop(traces), count);
  }
  await configure(0);
  const plain = start([]);
  assert.equal((await plain.next()).state, 'owner');
  plain.ask();
  await stop(plain, 1);
  const owner = start(['--menu']);
  const {state, url} = await owner.next();
  assert.equal(state, 'owner');
  await configure(Number(new URL(url).port));
  const shared = start(['--menu']);
  assert.deepEqual(await shared.next(), {state: 'shared', url});
  await stop(shared, 1);
  for (const command of ['+', '!', 'I']) {
    assert.deepEqual(await owner.poll(command + '?'), clear);
    assert.deepEqual(proxy.take(), reads);
  }
  assert.deepEqual(proxy.take(), []);

  const {accountId, host: {roomId}} = demoAccounts[0];
  const {db} = center;
  const at = Date.now(), id = randomUUID();
  db.prepare('UPDATE td_maintenance_alert SET acknowledgedAt=?').run(at);
  db.prepare("INSERT INTO td_maintenance_alert(id,code,scope,at,lastAt) VALUES(?,'rate_limited','[]',?,?)").run(id, at, at);
  const plan = {identity: {accountId, roomId}, before: {}, target: {edition: 'standard'}, source: 'admin', layers: [{}]};
  db.prepare("INSERT INTO td_control_receipt(requestId,deviceId,accountId,owner,plan,createdAt,expiresAt,state,step,sentAt,reviewAfter) " +
    "VALUES('999000000000000112',?,?,'operations:synthetic',?,?,?,'pending',1,?,?)")
    .run(device.id, accountId, JSON.stringify(plan), at, at + 60_000, at, at + 30_000);
  const arrived = proxy.hold();
  const first = owner.poll('?');
  await arrived;
  owner.ask();
  await delay(25);
  assert.deepEqual(proxy.take(), ['overview.read']);
  proxy.release();
  assert.deepEqual(await first, {...clear, pending: 1, unread: 1});
  assert.deepEqual(proxy.take(), reads.slice(1));
  assert.equal(db.prepare('SELECT acknowledgedAt FROM td_maintenance_alert WHERE id=?').get(id).acknowledgedAt, null);
  db.prepare('UPDATE td_maintenance_alert SET acknowledgedAt=? WHERE id=?').run(at, id);
  db.exec("UPDATE td_control_receipt SET state='verified' WHERE owner='operations:synthetic'");
  assert.deepEqual(await owner.poll(), clear);
  assert.deepEqual(proxy.take(), reads);

  proxy.disconnect(true);
  assert.deepEqual(await owner.poll(), {...clear, issue: 'center'});
  proxy.disconnect(false);
  center.replaceDevices([device], null, {adminDeviceIds: [], stopLossAccountIds: []});
  assert.deepEqual(await owner.poll(), clear);
  center.replaceDevices([], null, {adminDeviceIds: [], stopLossAccountIds: []});
  assert.deepEqual(await owner.poll(), {...clear, issue: 'credential'});
  assert.deepEqual(proxy.take(), ['overview.read', 'overview.read', 'overview.read']);
  center.replaceDevices([device], null, {adminDeviceIds, stopLossAccountIds: []});
  assert.deepEqual(await owner.poll(), clear);
  assert.deepEqual(proxy.take(), reads);
  expiry = Date.now() - 1000;
  await center.center.tick();
  db.prepare('UPDATE td_maintenance_alert SET acknowledgedAt=?').run(Date.now());
  assert.deepEqual(await owner.poll(), {...clear, issue: 'credential'});
  assert.deepEqual(proxy.take(), reads);
  expiry = Date.now() + 86_400_000;
  await center.center.tick();
  assert.deepEqual(await owner.poll(), clear);
  assert.deepEqual(proxy.take(), reads);
  const pending = proxy.hold();
  owner.ask();
  await pending;
  await stop(owner, 12, [[502, 'service'], [401, 'rejected'], [499, 'disconnected']]);
  proxy.release();
  assert.deepEqual(proxy.take(), ['overview.read']);
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
});
