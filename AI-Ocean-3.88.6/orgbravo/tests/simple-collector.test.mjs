import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, mkdir, rm, stat, writeFile} from 'node:fs/promises';
import {createServer as createHttpServer} from 'node:http';
import {createConnection, createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {createAnchorLedger} from '../src/simple/anchor-ledger.mjs';
import {createDataSources} from '../src/simple/data.mjs';
import {createCollectorBridge, maxBindings} from '../src/simple/collector-bridge.mjs';
import {serveCollector} from '../src/simple/collector-server.mjs';
import {openCollectorStore} from '../src/simple/collector-store.mjs';

const key = 'ba'.repeat(32);
const owner = randomUUID();
const account = {company: 'orgalpha', accountId: '123456789123456789'};
const second = {company: 'orgalpha', accountId: '223456789123456789'};
const third = {company: 'orgbravo', accountId: '323456789123456789'};
const beforeMidnight = Date.parse('2026-12-07T23:58:00+08:00');
const afterMidnight = Date.parse('2026-12-08T00:03:00+08:00');
const macClock = () => afterMidnight + 3_600_000;

async function waitFor(read, description) {
  const start = performance.now();
  while (performance.now() - start < 4000) {
    const result = read();
    if (result) return result;
    await sleep(5);
  }
  assert.fail('等待超时 ' + description);
}

async function frame(scope, at, spendFen) {
  const totals = {spendFen, impressions: 8, clicks: 2, conversions: 0};
  const item = {id: '923456789123456789', name: '夹具广告与素材', ...totals};
  const clients = {[scope.company]: {
    checkSharedAccounts: async ids => ids.length === 1 && ids[0] === scope.accountId,
    readReportRange: async (accountId, date) => ({advertiserId: accountId, startDate: date, endDate: date,
      days: [{date, ...totals}], totals}),
    readReportDetails: async ({level, page, edition}) => ({level, page, pageSize: 20, total: 1, rows: [item],
      idField: 'id', sortField: 'id', idLabel: 'ID', dataTopic: edition === 'marketing' ? 'BASIC_DATA' : 'STD_BASIC_DATA'}),
  }};
  const platform = {capture() { assert.fail('只读采集器不可调用浏览器'); }};
  const sources = createDataSources({clients, platform, clock: () => at});
  try { return await sources.captureApi(scope); } finally { sources.close(); }
}

function manualSource() {
  const calls = [];
  const source = {
    calls,
    access: () => true,
    async checkAccess(scope) { return source.access(scope); },
    captureApi({company, accountId, signal}) {
      const gate = Promise.withResolvers();
      const cancel = () => gate.reject(signal.reason);
      const call = {company, accountId, signal, finish: async (at, spend) => gate.resolve(await frame({company, accountId}, at, spend)), fail: gate.reject};
      calls.push(call);
      signal.addEventListener('abort', cancel, {once: true});
      if (signal.aborted) cancel();
      return gate.promise.finally(() => signal.removeEventListener('abort', cancel));
    },
    next(index) { return waitFor(() => calls[index], `第 ${index + 1} 轮采样`); },
  };
  return source;
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'simple-collector-'));
  const directory = join(root, 'remote');
  const local = join(root, 'mac');
  const keyFile = join(root, 'bridge.key');
  const cleanup = [];
  t.after(async () => {
    try { while (cleanup.length) await cleanup.pop()(); }
    finally { await rm(root, {recursive: true, force: true}); }
  });
  await mkdir(local, {mode: 0o700});
  await writeFile(keyFile, key + '\n', {mode: 0o600});
  return {
    directory, local, keyFile,
    cleanup(fn) { cleanup.push(fn); },
    async server(sources, options = {}) {
      const result = await serveCollector({directory, keyFile, sources, port: 0, intervalMs: 15, ...options});
      cleanup.push(result.close);
      return result;
    },
    bridge(endpoint, onFrame, options = {}) {
      const result = createCollectorBridge({onFrame, endpoint, keyFile, directory: local, pollMs: 15, clock: macClock, ...options});
      cleanup.push(result.close);
      return result;
    },
  };
}

function reading(bridge) { return bridge.state().accounts[0]; }

test('添加主播前从 Mac 过桥读取两个企业的抖音号目录，授权遍历不认领实例、不启动报表采集', async t => {
  const env = await setup(t), source = manualSource();
  const accounts = [account, third];
  source.listAccounts = async () => ({accounts, errors: {}});
  const queries = [];
  const server = await env.server(source, {clock: macClock, awemeDirectoryOptions: {minIntervalMs: 1},
    readAwemeDirectory: async ({company, accountId}) => {
      queries.push(accountId);
      return {company, accountId, version: 1, observedAt: macClock(), status: 'ok',
        identities: [{handle: '直播_001', nickname: company === 'orgalpha' ? '主播甲' : null}]};
    }});
  const bridge = env.bridge(server.url, () => assert.fail('目录查询不可产生报表'));
  const signal = AbortSignal.timeout(10_000);
  let result;
  do {
    result = await bridge.awemeDirectory(accounts, signal);
    if (result.pending) await sleep(15);
  } while (result.pending);
  assert.equal(result.failed, 0);
  assert.deepEqual(result.rows.map(a => a.accountId).sort(), accounts.map(a => a.accountId).sort());
  assert.ok(result.rows.every(r => r.identities[0].handle === '直播_001'));
  assert.deepEqual([...queries].sort(), accounts.map(a => a.accountId).sort());
  const bindings = await api(server);
  assert.deepEqual(bindings.data.accounts, []);
  assert.equal(bindings.data.claimed, false);
  assert.equal(source.calls.length, 0);
});

async function directoryTransport(t, statusForAttempt) {
  const env = await setup(t);
  const attempts = [];
  const resultFor = accounts => ({
    rows: accounts.map(scope => ({...scope, observedAt: macClock(), identities: [{handle: 'host001', nickname: null}]})),
    pending: 0, failed: 0, total: accounts.length,
  });
  const server = createHttpServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.once('end', () => {
      const {socket, method, url} = req;
      attempts.push({socket, method, url, body});
      const status = statusForAttempt(attempts.length);
      if (!status) { socket.resetAndDestroy(); return; }
      res.writeHead(status, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(status === 200 ? resultFor(JSON.parse(body).accounts) : {error: '夹具拒绝目录凭据'}));
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  env.cleanup(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const bridge = env.bridge(`http://127.0.0.1:${server.address().port}`, () => assert.fail('目录查询不可产生报表'));
  return {bridge, attempts, result: resultFor([account])};
}

test('抖音号目录在空闲复用连接被重置后，换新连接重试同一批', async t => {
  const {bridge, attempts, result} = await directoryTransport(t, attempt => attempt === 2 ? 0 : 200);
  const signal = AbortSignal.timeout(5000);
  assert.deepEqual(await bridge.awemeDirectory([account], signal), result);
  await sleep(20);
  assert.deepEqual(await bridge.awemeDirectory([account], signal), result);
  assert.equal(attempts.length, 3);
  assert.equal(attempts[1].socket, attempts[0].socket);
  assert.notEqual(attempts[2].socket, attempts[1].socket);
  for (const {method, url, body} of attempts) {
    assert.equal(method, 'POST');
    assert.equal(url, '/v1/aweme-directory');
    assert.deepEqual(JSON.parse(body), {accounts: [account]});
  }
});

test('手动目录的分页、拆包和 SSH 连接重试沿用同一个刷新标识', async t => {
  const {bridge, attempts} = await directoryTransport(t, attempt => attempt === 1 ? 413 : attempt === 2 ? 0 : 200);
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(bridge.awemeDirectory([account], signal, 'invalid'), {status: 400});
  assert.deepEqual(attempts, []);
  const accounts = Array.from({length: 129}, (_, i) => ({
    company: i % 2 ? 'orgbravo' : 'orgalpha', accountId: (BigInt(account.accountId) + BigInt(i)).toString(),
  }));
  const refreshId = randomUUID();
  const {rows, pending, failed, total} = await bridge.awemeDirectory(accounts, signal, refreshId);
  assert.deepEqual(rows.map(({company, accountId}) => ({company, accountId})), accounts);
  assert.deepEqual({pending, failed, total}, {pending: 0, failed: 0, total: 129});
  assert.deepEqual(attempts.map(({body}) => JSON.parse(body)), [
    accounts.slice(0, 128), accounts.slice(0, 64), accounts.slice(0, 64), accounts.slice(64, 128), accounts.slice(128),
  ].map(batch => ({accounts: batch, refreshId})));
});

test('抖音号目录连续连接重置时只重试一次', async t => {
  const {bridge, attempts} = await directoryTransport(t, () => 0);
  await assert.rejects(bridge.awemeDirectory([account], AbortSignal.timeout(5000)), {status: 503});
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].body, attempts[1].body);
});

test('抖音号目录明确拒绝凭据时不重试', async t => {
  const {bridge, attempts} = await directoryTransport(t, () => 403);
  await assert.rejects(bridge.awemeDirectory([account], AbortSignal.timeout(5000)), {status: 403});
  assert.equal(attempts.length, 1);
});

test('抖音号目录在等候重试时取消，不发第二次请求', async t => {
  const {bridge, attempts} = await directoryTransport(t, () => 0);
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(5000)]);
  let settled = false;
  const outcome = bridge.awemeDirectory([account], signal).then(() => null, error => error)
    .finally(() => { settled = true; });
  await waitFor(() => attempts.length === 1, '首次目录连接重置');
  await sleep(25);
  assert.equal(settled, false);
  cancel.abort();
  const error = await Promise.race([outcome, sleep(600, null, {ref: false})]);
  assert.equal(error?.status, 503);
  assert.equal(attempts.length, 1);
});

test('直播通道在日报尚未返回时只回放到已授权绑定，重复轮询去重，撤权清除回执', async t => {
  const env = await setup(t), source = manualSource();
  let now = afterMidnight;
  const reads = [], received = [];
  const server = await env.server(source, {clock: () => now, readLiveRooms: async ({company, accountId}) => {
    reads.push(accountId);
    return {version: 1, company, accountId, observedAt: now, status: 'ok',
      identities: [{handle: 'host001', anchorId: null}], rooms: []};
  }});
  const bridge = env.bridge(server.url, () => assert.fail('未产生任何日报帧'), {
    checkAccess: () => true, clock: () => now, onLiveRooms: (binding, value) => received.push([binding, value]),
  });
  bridge.setAccounts([account]);
  await waitFor(() => received[0]?.[1], '从独立直播通道取得授权候选');
  assert.deepEqual(received[0][1].identities, [{handle: 'host001', anchorId: null}]);
  assert.equal(received[0][0].accountId, account.accountId);
  await sleep(80);
  assert.equal(received.length, 1);
  const wrongOwner = await api(server, {method: 'POST', path: '/v1/live-rooms', client: randomUUID(),
    data: {bindingId: received[0][0].bindingId, storeId: randomUUID()}});
  assert.equal(wrongOwner.status, 423);
  source.access = () => false;
  now += 100;
  await waitFor(() => received.some(([, value]) => value === null), '撤权清除先前直播回执');
  assert.deepEqual([...new Set(reads)], [account.accountId]);
});
function acknowledged(bridge, sequence) {
  return waitFor(() => reading(bridge)?.deliveredThrough === sequence && reading(bridge), `Mac 游标 ${sequence}`);
}

async function forward(env, target, listen = 0) {
  const connections = new Set();
  const port = Number(new URL(target).port);
  const proxy = createServer(local => {
    const remote = createConnection({host: '127.0.0.1', port});
    for (const [connection, peer] of [[local, remote], [remote, local]]) {
      connections.add(connection);
      connection.once('error', () => peer.destroy());
      connection.once('close', () => { connections.delete(connection); peer.destroy(); });
    }
    local.pipe(remote).pipe(local);
  });
  await new Promise((resolve, reject) => proxy.once('error', reject).listen(listen, '127.0.0.1', resolve));
  let closing;
  function close() {
    for (const connection of connections) connection.destroy();
    return closing ??= new Promise(resolve => proxy.close(resolve));
  }
  env.cleanup(close);
  return {url: 'http://127.0.0.1:' + proxy.address().port, port: proxy.address().port, close};
}

async function api(server, {method = 'GET', path = '/v1/bindings', data, token = key, client = owner, origin} = {}) {
  const response = await fetch(server.url + path, {method, redirect: 'error', headers: {
    Authorization: 'Bearer ' + token, 'X-Collector-Client': client, ...(origin && {Origin: origin}),
    ...(data && {'Content-Type': 'application/json'}),
  }, body: data && JSON.stringify(data), signal: AbortSignal.timeout(2000)});
  return {status: response.status, data: await response.json()};
}

test('Ubuntu 按持久绑定在 Mac 退出后继续采样，重启后回放旧日乱序帧并重试未确认的记录', {timeout: 15_000}, async t => {
  const env = await setup(t);
  let ledgerAt = beforeMidnight - 120_000;
  const ledger = createAnchorLedger({directory: env.local, clock: () => ledgerAt});
  env.cleanup(ledger.close);
  const anchor = ledger.save({name: '跨日回放夹具', accounts: [account]});
  const opened = ledger.start({id: anchor.id, revision: anchor.revision});
  const sessionId = opened.activeSession.id;
  ledgerAt = beforeMidnight - 20_000;
  const source = manualSource();
  const server = await env.server(source);
  const initialFrames = [];
  const initial = env.bridge(server.url, async value => {
    if (!ledger.record(value)) throw new Error('夹具的首帧须落账');
    initialFrames.push(value);
  });
  assert.equal(initial.setAccounts([account]), true);
  await (await source.next(0)).finish(beforeMidnight - 60_000, 0);
  await acknowledged(initial, 1);
  const first = initialFrames[0];
  assert.match(first.captureContinuityId, /^[0-9a-f-]{36}$/u);
  assert.equal(first.editionReports.standard.totals.spendFen, 0);
  assert.equal(first.editionReports.marketing.apiReports.ad.rows[0].id, '923456789123456789');
  assert.equal(first.accountId, account.accountId);
  await initial.close();
  ledgerAt = beforeMidnight + 40_000;
  ledger.end({id: anchor.id, revision: opened.revision, sessionId});
  assert.equal(ledger.getSession({id: anchor.id, sessionId}).metrics.sessionSpendFen, null);
  ledgerAt = macClock();
  await (await source.next(1)).finish(afterMidnight, 501);
  await (await source.next(2)).finish(beforeMidnight, 290);
  await source.next(3);
  await server.close();
  assert.equal((await stat(join(env.directory, 'collector.sqlite3'))).mode & 0o777, 0o600);

  const restartedSource = manualSource();
  const restartedServer = await env.server(restartedSource);
  const deliveries = [];
  const written = new Map();
  const recovered = env.bridge(restartedServer.url, async value => {
    deliveries.push(value);
    const identity = JSON.stringify(value.collector);
    const seen = written.has(identity);
    assert.equal(ledger.record(value), !seen);
    written.set(identity, value);
    if (value.collector.sequence === 2 && !seen) throw new Error('夹具模拟账本写入后、游标确认前断线');
  });
  assert.equal(recovered.state().status, 'idle');
  const resumedCapture = await restartedSource.next(0);
  assert.equal(resumedCapture.accountId, account.accountId);
  assert.equal(deliveries.length, 0);
  recovered.setAccounts([account]);
  await acknowledged(recovered, 3);
  assert.deepEqual(deliveries.map(value => value.collector.sequence), [2, 2, 3]);
  assert.deepEqual([...written.values()].map(value => [value.statDate, value.sampledAt]), [
    ['2026-12-08', afterMidnight], ['2026-12-07', beforeMidnight],
  ]);
  for (const value of deliveries) {
    assert.equal(value.captureContinuityId, first.captureContinuityId, 'Mac 休眠和重送不影响上游成功采样的连续性');
    assert.equal(value.collector.storeId, first.collector.storeId);
    assert.equal(value.collector.bindingId, first.collector.bindingId);
  }
  assert.equal(ledger.getSession({id: anchor.id, sessionId}).metrics.sessionSpendFen, 580);
  assert.equal(ledger.get(anchor.id).metrics.todaySpendFen, 1002);
  await recovered.close();
  const final = env.bridge(restartedServer.url, async value => deliveries.push(value));
  final.setAccounts([account]);
  await acknowledged(final, 3);
  await resumedCapture.finish(afterMidnight + 60_000, 600);
  await acknowledged(final, 4);
  assert.deepEqual(deliveries.map(value => value.collector.sequence), [2, 2, 3, 4]);
  assert.notEqual(deliveries.at(-1).captureContinuityId, first.captureContinuityId, 'Ubuntu 重启后的第一帧有新标识');
});

test('桥接保留临时授权故障期间的快照，确认撤权后报告缺口并拒收旧授权的在途采样', {timeout: 15_000}, async t => {
  const env = await setup(t);
  const source = manualSource();
  const server = await env.server(source);
  const collected = [];
  let macAllowed = false;
  const bridge = env.bridge(server.url, async value => collected.push(value), {checkAccess: async () => macAllowed});
  bridge.setAccounts([account]);
  await (await source.next(0)).finish(afterMidnight, 450);
  await waitFor(() => reading(bridge)?.access === 'revoked' && reading(bridge), 'Mac 复核拒绝帧');
  assert.equal(reading(bridge).deliveredThrough, 0);
  assert.equal(collected.length, 0);

  source.access = () => { throw Object.assign(new Error('夹具目录临时不可用'), {status: 503, fatalAuth: true}); };
  await waitFor(() => reading(bridge)?.access === 'unverified', '远端授权暂时不可核实');
  assert.equal(reading(bridge).revokedThrough, 0);
  assert.equal(reading(bridge).gap, null);
  source.access = () => true;
  macAllowed = true;
  await acknowledged(bridge, 1);
  assert.equal(collected[0].collector.sequence, 1);

  macAllowed = false;
  await (await source.next(1)).finish(afterMidnight + 20_000, 500);
  const stale = await source.next(2);
  source.access = () => false;
  await waitFor(() => reading(bridge)?.gap?.reason === 'authorization', '确认撤权后的缺口');
  assert.deepEqual(reading(bridge).gap, {reason: 'authorization', fromSequence: 2, throughSequence: 2});
  assert.equal(reading(bridge).access, 'revoked');
  await stale.finish(afterMidnight + 40_000, 520);
  const restored = await source.next(3);
  assert.equal(reading(bridge).latestSequence, 2);
  source.access = () => true;
  macAllowed = true;
  await restored.finish(afterMidnight + 60_000, 530);
  await acknowledged(bridge, 3);
  assert.deepEqual(collected.map(value => value.editionReports.standard.totals.spendFen), [450, 530]);
  assert.notEqual(collected[0].captureContinuityId, collected[1].captureContinuityId);
  assert.equal(reading(bridge).gap.reason, 'authorization');
});

test('回放区分过期和仍可用记录，持久在线期间的缺口和游标', {timeout: 15_000}, async t => {
  const env = await setup(t);
  const source = manualSource();
  let jump = 0;
  const server = await env.server(source, {clock: () => Date.now() + jump, retentionMs: 30_000});
  const initial = env.bridge(server.url, async () => {});
  initial.setAccounts([account]);
  await (await source.next(0)).finish(afterMidnight, 10);
  await acknowledged(initial, 1);
  await initial.close();
  await (await source.next(1)).finish(afterMidnight + 10_000, 20);
  const current = await source.next(2);
  jump += 31_000;
  await current.finish(afterMidnight + 20_000, 30);
  await source.next(3);
  const recovered = [];
  const bridge = env.bridge(server.url, async value => recovered.push(value));
  bridge.setAccounts([account]);
  await acknowledged(bridge, 3);
  assert.deepEqual(recovered.map(value => value.collector.sequence), [3]);
  const gap = {reason: 'retention', fromSequence: 2, throughSequence: 2};
  assert.deepEqual(reading(bridge).gap, gap);
  await bridge.close();

  const restarted = env.bridge(server.url, async () => assert.fail('已确认序号不重复交付'));
  restarted.setAccounts([account]);
  await acknowledged(restarted, 3);
  assert.deepEqual(reading(restarted).gap, gap);
});

test('采集库时钟回拨后只裁剪连续过期前缀，重启继续按原序号回放', async t => {
  const env = await setup(t);
  await mkdir(env.directory, {mode: 0o700});
  const open = () => openCollectorStore(env.directory, {retentionMs: 60_000, maxBytes: 1024 * 1024});
  const offset = afterMidnight + 60_000;
  let store = open();
  env.cleanup(() => store.close());
  store.replace(owner, {storeId: store.storeId, revision: 0, accounts: [account, second]});
  const [primary, other] = store.list();
  const sequences = binding => store.page(binding.bindingId, 0).map(row => row.sequence);
  const pruned = binding => store.get(binding.bindingId).prunedThrough;
  for (const at of [-10_000, 30_000, 0, 45_000]) {
    store.save(primary, await frame(account, offset + at, 10), offset + at);
  }
  store.save(other, await frame(second, offset, 10), offset);

  store.expire(offset + 60_000);
  assert.deepEqual(sequences(primary), [2, 3, 4]);
  assert.equal(pruned(primary), 1);
  assert.deepEqual(sequences(other), []);
  assert.equal(pruned(other), 1);
  store.close();
  store = open();
  store.expire(offset + 89_999);
  assert.deepEqual(sequences(primary), [2, 3, 4]);
  assert.equal(pruned(primary), 1);
  store.expire(offset + 90_000);
  assert.deepEqual(sequences(primary), [4]);
  assert.equal(pruned(primary), 3);
  store.expire(offset + 105_000);
  assert.deepEqual(sequences(primary), []);
  assert.equal(pruned(primary), 4);
});

test('桥接在隧道中断后自行接续，远端容量裁剪会回传未确认的序号缺口', {timeout: 15_000}, async t => {
  const env = await setup(t);
  const source = manualSource();
  const oneFrame = Buffer.byteLength(JSON.stringify(await frame(account, afterMidnight, 11)));
  const maxBytes = oneFrame + 64;
  const server = await env.server(source, {maxBytes});
  const tunnel = await forward(env, server.url);
  const delivered = [];
  const gaps = [];
  const bridge = env.bridge(tunnel.url, async value => delivered.push(value.collector.sequence),
    {onApiGap: scope => gaps.push(scope)});
  bridge.setAccounts([account]);
  await (await source.next(0)).finish(afterMidnight, 11);
  await acknowledged(bridge, 1);
  await tunnel.close();
  await waitFor(() => bridge.state().status === 'error', '隧道断开回执');

  await (await source.next(1)).finish(afterMidnight + 10_000, 22);
  await (await source.next(2)).finish(afterMidnight + 20_000, 33);
  await source.next(3);
  await forward(env, server.url, tunnel.port);
  await acknowledged(bridge, 3);
  assert.deepEqual(reading(bridge).gap, {reason: 'retention', fromSequence: 2, throughSequence: 2});
  assert.deepEqual(delivered, [1, 3]);
  assert.deepEqual(gaps, [], '隧道断开和容量裁剪不能伪装成服务器取数失败');
  assert.equal(bridge.state().status, 'ready');
});

test('绑定协调限制并发且公平排队，解绑中止在途任务并拒绝旧绑定和旧发布版本', {timeout: 15_000}, async t => {
  const env = await setup(t);
  const source = manualSource();
  const server = await env.server(source, {maxConcurrent: 2, intervalMs: 10});
  assert.equal((await api(server, {token: 'wrong'})).status, 403);
  assert.equal((await api(server, {origin: server.url})).status, 403);
  const initial = (await api(server)).data;
  assert.equal(initial.claimed, false);
  const noBindings = (await api(server, {method: 'PUT', data: {...initial, accounts: []}})).data;
  assert.equal(noBindings.claimed, false);
  assert.equal(noBindings.revision, initial.revision);
  assert.equal((await api(server, {method: 'PUT', data: {...initial, accounts: [{...account, accountId: 100}]}})).status, 400);
  const published = await api(server, {method: 'PUT', data: {...initial, accounts: [account, second, third]}});
  assert.equal(published.status, 200);
  assert.equal(published.data.claimed, true);
  const old = published.data.accounts[0].bindingId;
  const one = await source.next(0);
  const two = await source.next(1);
  assert.deepEqual([one.accountId, two.accountId], [account.accountId, second.accountId]);
  await sleep(40);
  assert.equal(source.calls.length, 2);
  await one.finish(afterMidnight, 100);
  assert.equal((await source.next(2)).accountId, third.accountId);
  await two.finish(afterMidnight, 120);
  const again = await source.next(3);
  assert.equal(again.accountId, account.accountId);
  assert.equal((await api(server, {method: 'PUT', data: {...initial, accounts: []}})).status, 409);
  const removed = await api(server, {method: 'PUT', data: {...published.data, accounts: [second, third]}});
  assert.equal(removed.status, 200);
  await waitFor(() => again.signal.aborted, '旧绑定停止采样');
  const rebound = await api(server, {method: 'PUT', data: {...removed.data, accounts: [account, second, third]}});
  assert.equal(rebound.status, 200);
  const newBinding = rebound.data.accounts.find(value => value.accountId === account.accountId);
  assert.notEqual(newBinding.bindingId, old);
  assert.equal(newBinding.latestSequence, 0);
  const oldReplay = await api(server, {method: 'POST', path: '/v1/replay', data: {storeId: initial.storeId, bindingId: old, after: 0}});
  assert.equal(oldReplay.status, 409);
});

test('远端的部分 API 回执保留报表原因，之后采样失败仍会自动重试并恢复', {timeout: 15_000}, async t => {
  const env = await setup(t);
  const source = manualSource();
  const read = source.captureApi;
  let first = true;
  source.captureApi = async target => {
    const result = await read(target);
    if (first) {
      first = false;
      result.collectionStatus = 'partial';
      const group = result.editionReports.standard;
      group.status = 'partial';
      group.errors.material = '素材明细请求超时';
      delete group.apiReports.material;
    }
    return result;
  };
  const server = await env.server(source);
  const delivered = [];
  const gaps = [];
  const bridge = env.bridge(server.url, value => delivered.push(value),
    {onApiGap: (scope, at) => gaps.push([scope, at])});
  bridge.setAccounts([account]);
  await (await source.next(0)).finish(afterMidnight, 100);
  await acknowledged(bridge, 1);
  assert.equal(delivered[0].editionReports.standard.errors.material, '素材明细请求超时');
  assert.equal(delivered[0].editionReports.standard.totals.spendFen, 100);
  assert.deepEqual(gaps, [], '日报成功时素材报表失败不影响停耗证据');
  (await source.next(1)).fail(new Error('连接断开'));
  await waitFor(() => /等待重试/.test(reading(bridge)?.error), '远端失败已传到 Mac');
  assert.equal(reading(bridge).deliveredThrough, 1);
  await (await source.next(2)).finish(afterMidnight + 120_000, 180);
  await acknowledged(bridge, 2);
  assert.equal(reading(bridge).error, null);
  assert.equal(delivered[1].collectionStatus, 'ok');
  assert.notEqual(delivered[1].captureContinuityId, delivered[0].captureContinuityId, '离线回放也能识别无帧失败');
  assert.deepEqual(gaps, [[account, macClock()]], '缺帧的远端 API 失败只通知账本一次');
});

test('远端立即交付有效部分回执，取两版各项最长 Retry-After 后再自动采集该户', {timeout: 15_000}, async t => {
  const env = await setup(t);
  const source = manualSource(), capture = source.captureApi;
  const started = [];
  let limitedAt;
  source.captureApi = async target => {
    started.push(Date.now());
    const result = await capture(target);
    if (started.length === 1) {
      limitedAt = Date.now();
      result.collectionStatus = 'partial';
      result.editionReports.standard.errors.material = '巨量报表请求过于频繁，请在 1 秒后重试';
      result.editionReports.marketing.errors.ad = '巨量报表请求过于频繁，请在 2 秒后重试';
    }
    return result;
  };
  const server = await env.server(source, {intervalMs: 15});
  const delivered = [];
  const bridge = env.bridge(server.url, value => delivered.push(value));
  bridge.setAccounts([account]);
  await (await source.next(0)).finish(afterMidnight, 100);
  await acknowledged(bridge, 1);
  assert.equal(delivered[0].editionReports.standard.totals.spendFen, 100);
  assert.match(delivered[0].editionReports.marketing.errors.ad, /2 秒/u);
  const next = await source.next(1);
  assert.ok(started[1] >= limitedAt + 2000, '不得按 15ms 常规轮询或较短的 1 秒限流提前取数');
  await next.finish(afterMidnight + 3000, 101);
  await acknowledged(bridge, 2);
  assert.equal(delivered[1].collectionStatus, 'ok');
});

test('单份 API 快照超过 4 MiB 时给出入库失败原因，下一轮可恢复', {timeout: 15_000}, async t => {
  const env = await setup(t);
  const source = manualSource(), capture = source.captureApi;
  let rounds = 0;
  source.captureApi = async target => {
    const round = ++rounds;
    const result = await capture(target);
    if (round === 2) {
      result.editionReports.marketing.apiReports.material.rows[0].name = 'x'.repeat(4 * 1024 * 1024);
    }
    return result;
  };
  const server = await env.server(source), delivered = [], gaps = [];
  const bridge = env.bridge(server.url, value => delivered.push(value), {
    onApiGap: (scope, at) => gaps.push([scope, at]),
  });
  bridge.setAccounts([account]);
  await (await source.next(0)).finish(afterMidnight, 100);
  await acknowledged(bridge, 1);
  await (await source.next(1)).finish(afterMidnight + 3000, 101);
  await waitFor(() => reading(bridge)?.error?.includes('4 MiB'), '快照大小上限传到 Mac');
  assert.match(reading(bridge).error, /未入库/u);
  assert.equal(reading(bridge).latestSequence, 1);
  assert.deepEqual(gaps, [[account, macClock()]]);
  await (await source.next(2)).finish(afterMidnight + 6000, 102);
  await acknowledged(bridge, 2);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].editionReports.standard.totals.spendFen, 102);
  assert.notEqual(delivered[1].captureContinuityId, delivered[0].captureContinuityId);
  assert.equal(reading(bridge).error, null);
});

test('旧协议同序号恢复后再报新缺口，旧回放只按明确水位跳过序号', async t => {
  const env = await setup(t);
  const storeId = randomUUID(), bindingId = randomUUID();
  const binding = {...account, bindingId, access: 'authorized', latestSequence: 0,
    prunedThrough: 0, revokedThrough: 0, lastSampleAt: null, error: null};
  const value = await frame(account, afterMidnight, 100);
  const sizeMessage = '本轮 API 快照超过采集库存储上限 512 字节，未入库，等待重试';
  let claimed = false, statusRequests = 0;
  const server = createHttpServer((req, res) => {
    req.resume();
    if (req.method === 'PUT') claimed = true;
    if (req.method === 'GET') statusRequests++;
    const reply = req.url === '/v1/replay'
      ? {storeId, binding, frames: [{sequence: 2, frame: value}]}
      : {storeId, claimed, revision: Number(claimed), accounts: claimed ? [binding] : []};
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  env.cleanup(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  const gaps = [], delivered = [];
  let now = macClock();
  const bridge = env.bridge('http://127.0.0.1:' + server.address().port, result => delivered.push(result.collector.sequence), {
    clock: () => now, onApiGap: (scope, at) => gaps.push([scope, at]),
  });
  bridge.setAccounts([account]);
  await waitFor(() => reading(bridge)?.bindingId === bindingId, '旧版绑定准备就绪');
  binding.error = sizeMessage;
  await waitFor(() => reading(bridge)?.error === sizeMessage, '首个大小限制缺口');
  const polls = statusRequests;
  await waitFor(() => statusRequests >= polls + 2, '重复状态轮询');
  assert.deepEqual(gaps, [[account, now]]);
  binding.error = null;
  await waitFor(() => reading(bridge)?.error === null, '同一序号恢复');
  const first = now++;
  binding.error = '本轮 API 采样失败，等待重试';
  await waitFor(() => reading(bridge)?.error === binding.error, '同一序号的新缺口');
  assert.deepEqual(gaps, [[account, first], [account, now]]);

  Object.assign(binding, {latestSequence: 2, lastSampleAt: value.sampledAt, error: null});
  await waitFor(() => reading(bridge)?.error?.includes('游标未继续推进'), '未声明的缺号拒绝回放');
  assert.equal(reading(bridge).deliveredThrough, 0);
  assert.deepEqual(delivered, []);
  binding.prunedThrough = 1;
  await acknowledged(bridge, 2);
  assert.deepEqual(delivered, [2]);
  assert.deepEqual(reading(bridge).gap, {reason: 'retention', fromSequence: 1, throughSequence: 1});
});

test('空 Mac 不认领实例，其他 Mac 无法抹去绑定，支持 1,024 户并对超限清单报告错误', {timeout: 15_000}, async t => {
  const env = await setup(t);
  const source = manualSource();
  const server = await env.server(source, {maxConcurrent: 1});
  const first = env.bridge(server.url, async () => assert.fail('测试不生产帧'));
  first.setAccounts([]);
  await waitFor(() => first.state().status === 'ready', '空桥接初始化');
  assert.equal((await api(server)).data.claimed, false);
  await first.close();

  const initial = (await api(server)).data;
  const accounts = Array.from({length: maxBindings}, (_, i) => ({company: 'orgalpha', accountId: '1' + String(i + 1).padStart(63, '0')}));
  assert.equal(new Set(accounts.map(a => a.accountId)).size, maxBindings);
  const published = await api(server, {method: 'PUT', data: {...initial, accounts}});
  assert.equal(published.status, 200);
  assert.equal(published.data.accounts.length, maxBindings);
  const foreign = env.bridge(server.url, async () => assert.fail('其他 Mac 不得收到帧'));
  foreign.setAccounts([]);
  await waitFor(() => foreign.state().status === 'error', '其他 Mac 无法清除绑定');
  assert.match(foreign.state().error, /另一台 Mac/u);
  assert.equal(foreign.setAccounts([...accounts, third]), false);
  assert.match(foreign.state().error, /超过 1024 户/u);
  assert.equal((await api(server, {client: randomUUID()})).status, 423);
  assert.equal((await api(server)).data.accounts.length, maxBindings);
});
