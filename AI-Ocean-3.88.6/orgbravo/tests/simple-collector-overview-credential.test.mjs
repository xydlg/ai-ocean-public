import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod, mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {maxRequestBytes} from '../src/simple/collector-protocol.mjs';
import {serveCollector} from '../src/simple/collector-server.mjs';

const entry = fileURLToPath(new URL('../src/simple/collector-server.mjs', import.meta.url));
const overview = '/v1/company-today-live-overview';
const bindings = '/v1/bindings';
const overviewClient = '00000000-0000-4000-8000-000000004321';
const bridgeKey = 'a5'.repeat(32);
const overviewKey = 'b6'.repeat(32);
const nowAt = Date.parse('2026-12-10T12:00:00+08:00');
const account = {company: 'orgalpha', accountId: '1000000000000000001'};
const another = {company: 'orgalpha', accountId: '1000000000000000002'};
const room = {roomId: '2000000000000000001', anchorId: '3000000000000000001', handle: 'offline_fixture',
  state: 'LIVING', startedAt: nowAt - 60_000, endedAt: null};
const input = {company: account.company, accounts: [account]};

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'simple-overview-credential-'));
  const directory = join(root, 'state'), keyFile = join(root, 'bridge.key'), overviewKeyFile = join(root, 'overview.key');
  const owner = randomUUID();
  let server, reports = 0;
  t.after(async () => {
    try { await server?.close(); }
    finally { await rm(root, {recursive: true, force: true}); }
  });
  await Promise.all([writeFile(keyFile, bridgeKey + '\n', {mode: 0o600}),
    writeFile(overviewKeyFile, overviewKey + '\n', {mode: 0o400})]);

  function snapshot(scope, observedAt, rooms = []) {
    return {version: 1, company: scope.company, accountId: scope.accountId, observedAt, status: 'ok',
      identities: rooms.map(({handle, anchorId}) => ({handle, anchorId})), rooms};
  }

  return {root, directory, keyFile, overviewKeyFile, owner, reports: () => reports,
    async start({clock = () => nowAt, listAccounts = () => ({accounts: [account]}), background = true, ...options} = {}) {
      server = await serveCollector({directory, keyFile, overviewKeyFile, port: 0, clock,
        sources: {listAccounts, checkAccess: async () => true, async captureApi() { reports++; throw new Error('fixture'); }},
        readTodayLiveRooms: async scope => ({snapshot: snapshot(scope, clock(), [room]), names: []}),
        readLiveRooms: async scope => snapshot(scope, clock()), readAwemeDirectory: async () => ({identities: []}),
        todayLiveRoomsOptions: {background}, ...options});
      assert.equal(new URL(server.url).hostname, '127.0.0.1');
    },
    stop() { return server.close(); },
    call({path = overview, method = 'POST', clientId = overviewClient, token = overviewKey, headers, body = input,
      raw = JSON.stringify(body)} = {}) {
      // Keep the literal request target, including any query or encoded alias.
      const {hostname, port} = new URL(server.url);
      const writes = method !== 'GET' && method !== 'HEAD';
      return new Promise((resolve, reject) => {
        const req = request({hostname, port, path, method, signal: AbortSignal.timeout(3000), headers: {
          Authorization: 'Bearer ' + token, 'X-Collector-Client': clientId, 'Content-Type': 'application/json',
          ...(writes && {'Content-Length': Buffer.byteLength(raw)}), ...headers,
        }}, async res => {
          try {
            let response = '';
            for await (const chunk of res.setEncoding('utf8')) response += chunk;
            resolve({status: res.statusCode, body: response ? JSON.parse(response) : undefined});
          } catch (error) { reject(error); }
        });
        req.on('error', reject);
        req.end(writes ? raw : undefined);
      });
    },
  };
}

async function readReady(env) {
  const deadline = performance.now() + 3000;
  do {
    const response = await env.call();
    assert.equal(response.status, 200);
    if (response.body.accounts[0].status === 'ready') return response.body;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail('离线总览采集未就绪');
}

test('专用凭据可跨本地绑定归属只读总览，持续遵守广告户授权', async t => {
  const env = await setup(t);
  let authorized = true;
  await env.start({knownAwemeAccess: () => authorized});
  const bridge = {token: bridgeKey, clientId: env.owner}, state = {path: bindings, method: 'GET'};
  const initial = await env.call({...state, ...bridge});
  assert.equal(initial.status, 200);
  assert.equal(initial.body.claimed, false);
  const ready = await readReady(env);
  assert.deepEqual(ready.sources.map(row => row.roomId), [room.roomId]);
  assert.deepEqual(await env.call({...state, ...bridge}), initial);
  assert.equal(env.reports(), 0);

  const denied = await env.call({body: {...input, accounts: [account, another], priorityAccountIds: [account.accountId]}});
  assert.deepEqual(denied.body.accounts.map(row => row.status), ['ready', 'denied']);
  assert.deepEqual(denied.body.sources.map(row => row.roomId), [room.roomId]);
  const claimed = await env.call({path: bindings, method: 'PUT', ...bridge, body: {...initial.body, accounts: [account]}});
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.claimed, true);
  assert.deepEqual(await env.call(), await env.call(bridge));
  for (const path of [overview, '/v1/replay']) {
    assert.equal((await env.call({path, token: bridgeKey})).status, 423);
  }

  authorized = false;
  const revoked = await env.call();
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.accounts[0].status, 'unverified');
  assert.deepEqual(revoked.body.sources, []);
  const after = await env.call({...state, ...bridge});
  assert.equal(after.body.revision, claimed.body.revision);
  assert.equal(after.body.accounts[0].bindingId, claimed.body.accounts[0].bindingId);
});

test('专用凭据拒绝非原始总览 POST 及不合规的传输、参数和请求体', async t => {
  const env = await setup(t);
  await env.start();
  for (const [method, path] of [
    ['GET', bindings], ['PUT', bindings], ['POST', '/v1/replay'], ['POST', '/v1/live-rooms'],
    ['POST', '/v1/aweme-directory'], ['POST', '/v1/today-live-rooms'], ['POST', '/v1/company-today-live-rooms'],
    ['GET', overview], ['HEAD', overview], ['OPTIONS', overview], ['PUT', overview], ['POST', overview + '?'],
    ['POST', overview + '?company=orgalpha'], ['POST', overview + '/'], ['POST', '/v1/%63ompany-today-live-overview'],
    ['POST', 'http://127.0.0.1:4319' + overview],
  ]) {
    assert.equal((await env.call({method, path})).status, 403, `${method} ${path}`);
  }
  for (const [options, status] of [
    [{headers: {Host: 'localhost:4319'}}, 403], [{headers: {Origin: 'null'}}, 403],
    [{clientId: env.owner}, 403], [{clientId: 'invalid'}, 403], [{token: 'invalid'}, 403],
    [{headers: {'Content-Type': 'text/plain'}}, 415], [{raw: '{'}, 400], [{body: []}, 400],
    [{body: {accounts: [account]}}, 400], [{body: {...input, extra: true}}, 400],
    [{body: {...input, company: 'orgbravo'}}, 400], [{body: {...input, accounts: [account, account]}}, 400],
    [{body: {...input, priorityAccountIds: [another.accountId]}}, 400],
    [{body: {...input, accounts: [{...account, accountId: 123}]}}, 400],
    [{body: {...input, extra: 'x'.repeat(maxRequestBytes)}}, 413],
  ]) {
    const result = await env.call(options);
    assert.equal(result.status, status, JSON.stringify(result.body));
    assert.deepEqual(Object.keys(result.body), ['error']);
  }
  assert.equal((await env.call({headers: {Host: '127.0.0.1:4319'}})).status, 200);
  assert.equal((await env.call({method: 'GET', token: bridgeKey, clientId: env.owner})).status, 404);
});

test('桥接总览等待授权时被其他客户端认领，回包前再次检查归属', async t => {
  const env = await setup(t);
  let now = nowAt, deferred = false;
  const lookupStarted = Promise.withResolvers(), allowLookup = Promise.withResolvers();
  t.after(() => allowLookup.resolve());
  await env.start({clock: () => now, todayLiveRoomsOptions: {background: true, authorizationTtlMs: 60_000,
    authorizationWaitMs: 1200}, async listAccounts() {
    if (deferred) { lookupStarted.resolve(); await allowLookup.promise; }
    return {accounts: [account]};
  }});
  await readReady(env);
  const otherBridge = {clientId: randomUUID(), token: bridgeKey};
  const initial = await env.call({...otherBridge, path: bindings, method: 'GET'});
  deferred = true;
  now += 60_001;
  const stale = env.call({clientId: env.owner, token: bridgeKey});
  try {
    await Promise.race([lookupStarted.promise, stale.then(() => assert.fail('桥接请求未等待授权刷新'))]);
    const claim = await env.call({...otherBridge, path: bindings, method: 'PUT', body: {...initial.body, accounts: [account]}});
    assert.equal(claim.status, 200);
    assert.equal(claim.body.claimed, true);
  } finally {
    allowLookup.resolve();
  }
  assert.equal((await stale).status, 423);
  assert.equal((await env.call()).status, 200);
  assert.equal((await env.call(otherBridge)).status, 200);
});

test('未配凭据沿用桥接读法，关闭后台后专用凭据无法访问', async t => {
  const omitted = await setup(t);
  await omitted.start({overviewKeyFile: undefined});
  const bridge = {clientId: omitted.owner, token: bridgeKey};
  assert.equal((await omitted.call(bridge)).status, 200);
  assert.equal((await omitted.call()).status, 403);
  const state = (await omitted.call({path: bindings, method: 'GET', ...bridge})).body;
  const claimed = await omitted.call({path: bindings, method: 'PUT', ...bridge, body: {...state, accounts: [account]}});
  assert.equal(claimed.status, 200);
  await omitted.stop();
  await omitted.start();
  assert.equal((await omitted.call()).status, 200);
  const reopened = (await omitted.call({path: bindings, method: 'GET', ...bridge})).body;
  assert.equal(reopened.revision, claimed.body.revision);
  assert.equal(reopened.accounts[0].bindingId, claimed.body.accounts[0].bindingId);

  const disabled = await setup(t);
  await disabled.start({background: false});
  const disabledBridge = {clientId: disabled.owner, token: bridgeKey};
  assert.equal((await disabled.call()).status, 403);
  assert.equal((await disabled.call(disabledBridge)).status, 404);
  assert.equal((await disabled.call({path: bindings, method: 'GET', ...disabledBridge})).status, 200);
});

test('启动拒绝复用桥接密钥、不安全文件和其他监听端口，并从新环境变量读取凭据', async t => {
  const env = await setup(t);
  const duplicate = join(env.root, 'duplicate.key'), loose = join(env.root, 'loose.key');
  const linked = join(env.root, 'linked.key'), invalid = join(env.root, 'invalid.key');
  await Promise.all([writeFile(duplicate, bridgeKey, {mode: 0o400}), writeFile(loose, overviewKey, {mode: 0o640}),
    writeFile(invalid, overviewKey.toUpperCase(), {mode: 0o400}), symlink(env.overviewKeyFile, linked),
    mkdir(join(env.root, 'not-a-file'), {mode: 0o700})]);
  await chmod(loose, 0o640);
  for (const overviewKeyFile of [loose, linked, invalid, join(env.root, 'not-a-file'), 'overview.key']) {
    await assert.rejects(env.start({overviewKeyFile}), /采集器密钥文件须为/);
  }
  await assert.rejects(env.start({overviewKeyFile: duplicate}), /须与采集器桥接密钥不同/);
  // Even a broken startup must not try to bind an actual deployment port.
  const offline = 'data:text/javascript,' + encodeURIComponent(`import {Server} from 'node:net';
    Server.prototype.listen = () => { throw new Error('fixture must not open a listening socket'); };`);
  function launch(key, port) {
    return promisify(execFile)(process.execPath, ['--import', offline, entry], {timeout: 3000, env: {
      AI_OCEAN_COLLECTOR_DIR: env.directory, AI_OCEAN_COLLECTOR_KEY_FILE: env.keyFile,
      AI_OCEAN_COLLECTOR_REPORT_FILE: join(env.root, 'unused.env'), AI_OCEAN_COLLECTOR_LIVE_ROOMS: '0',
      AI_OCEAN_OVERVIEW_KEY_FILE: key, AI_OCEAN_COLLECTOR_PORT: port,
    }});
  }
  await assert.rejects(launch(duplicate, '4319'), error => error.code === 1 && /须与采集器桥接密钥不同/.test(error.stderr));
  await assert.rejects(launch(env.overviewKeyFile, '4321'), error => error.code === 1 && /端口 4319/.test(error.stderr));
  await env.start();
});
