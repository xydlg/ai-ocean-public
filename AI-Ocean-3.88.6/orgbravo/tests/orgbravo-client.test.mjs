import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { startClient } from '../src/orgbravo/client.mjs';
import { callCenter, centerRequestUrl, preflightManaged } from '../src/orgbravo/client-center.mjs';
import { adviceStorage } from '../src/orgbravo/advice.mjs';
import { centerConnection, centerRequestBase, deviceScope, existingClient, inspectClient, migrateStorage, productionCenter, readClientConfig } from '../src/orgbravo/client-config.mjs';
import { releaseBuild, releaseVersion } from '../src/orgbravo/version.mjs';

const epoch = Date.UTC(2026, 11, 11, 3);
const accountId = '1900000000000000001';
const otherId = '1900000000000000010';
const roomId = '2000000000000000001';
const projectId = '2900000000000000001';
const token = () => `isolated-${randomUUID()}`;
const json = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

async function testDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-client-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function serve(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

const client = async (t, directory, config) => {
  const local = await startClient({ directory, port: 0, now: () => epoch, ...config });
  t.after(local.close);
  return local;
};

const post = (url, path, body, headers) => fetch(url + path, {
  method: 'POST', body: JSON.stringify(body),
  headers: { Origin: url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0', ...headers },
});

const state = id => ({
  company: 'orgbravo', version: '2.0', asOf: epoch,
  accounts: [{ accountId: id, name: '合成广告户', awemes: [], costFen: 1800, costAt: epoch, detailAt: null, detail: null, stale: false }],
  rooms: [{ roomId, anchorId: null, awemeId: null, name: null, status: 'LIVING', startedAt: epoch - 60_000,
    endedAt: null, accountIds: [id], observedAt: epoch, orderCount: 2, ordersAt: epoch, sessionSpendFen: 1200, partial: false }],
  watch: [], controlAccountIds: [], health: {},
});

const localState = id => ({ ...state(id), monitoredAwemes: [], watchAwemeIds: [], watchRevision: 0,
  health: { desktop: { browser: null, pending: 0, prepared: 0 } } });

async function rawStatus(url, path, headers) {
  return new Promise((resolve, reject) => {
    const outgoing = request(new URL(url), { path, headers }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    outgoing.on('error', reject);
    outgoing.end();
  });
}

async function fixture(t) {
  const credentials = new Map([[token(), accountId], [token(), otherId]]);
  const records = [];
  const subscriptions = new Map();
  const views = new Map([...credentials.values()].map(id => [id, state(id)]));
  const centerUrl = await serve(t, async (req, res) => {
    const bearer = req.headers.authorization?.slice('Bearer '.length);
    const id = credentials.get(bearer);
    if (!id) return json(res, 401, { error: `合成上游错误 ${bearer}` });
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : null;
    const detailScope = req.headers['x-orgbravo-detail'];
    records.push({ id, path: req.url, body, detailScope });
    const route = req.url.replace(/^\/orgbravo\/v2/u, '');
    if (req.method === 'GET' && route === '/api/state') {
      if (detailScope && detailScope !== 'summary' && detailScope !== id) return json(res, 403, { error: '范围外广告户' });
      const view = views.get(id);
      const accounts = detailScope === 'summary' ? view.accounts.map(row => ({ ...row, detail: null,
        detailPartial: row.detail?.partial === true, detailOmitted: row.detail != null })) : view.accounts;
      return json(res, 200, { ...view, accounts, watch: subscriptions.get(id) ?? [], internalField: bearer });
    }
    if (req.method === 'POST' && route === '/api/control') {
      if (body.accountId !== id) return json(res, 403, { error: '范围外广告户' });
      const executable = body.id === '1';
      return json(res, 200, { ok: true, executable, route: 'api', message: '本户有未决回执，尚未执行。' });
    }
    if (req.method === 'POST' && (route === '/api/watch' || route === '/api/refresh')) {
      if (route === '/api/watch') subscriptions.set(id, body.accountIds);
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: '接口不存在' });
  });
  return { centerUrl, credentials, records, views };
}

test('中心前缀保留，设备订阅隔离，304 户与 1024 户请求保留完整 ID', async t => {
  const directory = await testDirectory(t);
  const { centerUrl, credentials, records } = await fixture(t);
  const [first, second] = credentials.keys();
  const primary = await client(t, join(directory, 'first'), { centerUrl: centerUrl + '/orgbravo/v2/', token: first });
  const secondary = await client(t, join(directory, 'second'), { centerUrl, token: second });
  const ids = Array.from({ length: 1024 }, (_, i) => `18${String(i).padStart(30, '0')}`);
  const initial = await fetch(primary.url + '/api/state');
  assert.equal(initial.status, 200);
  const content = await initial.text();
  assert.equal(content.includes(first), false);
  assert.deepEqual(JSON.parse(content), localState(accountId));
  assert.deepEqual(await (await post(primary.url, '/api/watch', { accountIds: ids.slice(0, 304) })).json(), { ok: true });
  assert.deepEqual(await (await post(primary.url, '/api/refresh', { accountIds: ids })).json(), { ok: true });
  assert.deepEqual((await (await fetch(primary.url + '/api/state')).json()).watch, ids.slice(0, 304));
  assert.deepEqual(await (await fetch(secondary.url + '/api/state')).json(), localState(otherId));
  assert.deepEqual(records.map(({ path }) => path), ['/orgbravo/v2/api/state', '/orgbravo/v2/api/watch', '/orgbravo/v2/api/refresh', '/orgbravo/v2/api/state', '/api/state']);
  assert.deepEqual(records[2].body.accountIds, ids);
  assert.equal((await post(primary.url, '/api/watch', { accountIds: [Number(accountId)] })).status, 400);
  assert.equal((await post(primary.url, '/api/watch', { accountIds: [...ids, accountId] })).status, 400);
  assert.equal(records.length, 5);
});

test('快照透传概要与精确户号，拒绝无效范围和越权户号', async t => {
  const directory = await testDirectory(t);
  const { centerUrl, credentials, records, views } = await fixture(t);
  const credential = [...credentials.keys()][0];
  Object.assign(views.get(accountId).accounts[0], { detail: { partial: true, standard: [] }, detailAt: epoch });
  const { url } = await client(t, directory, { centerUrl: centerUrl + '/orgbravo/v2/', token: credential });
  const check = scope => fetch(url + '/api/state', { headers: { 'X-Orgbravo-Detail': scope } });
  const plain = await (await fetch(url + '/api/state')).json();
  assert.deepEqual(plain.accounts[0].detail, { partial: true, standard: [] });
  const summary = await (await check('summary')).json();
  assert.equal(summary.accounts[0].detail, null);
  assert.equal(summary.accounts[0].detailPartial, true);
  assert.equal(summary.accounts[0].detailOmitted, true);
  assert.equal(summary.accounts[0].detailAt, epoch);
  assert.equal(summary.accounts[0].stale, false);
  assert.deepEqual(await (await check(accountId)).json(), plain);
  assert.equal((await check(otherId)).status, 403);
  assert.equal((await check('summary,' + accountId)).status, 400);
  assert.equal((await check('0' + accountId)).status, 400);
  assert.equal(await rawStatus(url, '/api/state', { 'X-Orgbravo-Detail': ['summary', accountId] }), 400);
  assert.deepEqual(records.map(record => record.detailScope), [undefined, 'summary', accountId, otherId]);
  assert.ok(records.every(record => record.path === '/orgbravo/v2/api/state'));
});

test('控制范围逐次读取，旧设备默认只读，越权或重复的完整户号拒绝透传', async t => {
  const directory = await testDirectory(t);
  const { centerUrl, credentials, views } = await fixture(t);
  const { url } = await client(t, directory, { centerUrl, token: [...credentials.keys()][0] });
  const view = views.get(accountId);
  const read = () => fetch(url + '/api/state', { headers: { 'X-Orgbravo-Detail': 'summary' } });
  delete view.controlAccountIds;
  view.health = { upstream: { available: true }, desktop: { unknown: true } };
  assert.deepEqual((await (await read()).json()).health,
    { upstream: { available: true }, desktop: { browser: null, pending: 0, prepared: 0 } });
  assert.deepEqual((await (await read()).json()).controlAccountIds, []);
  view.controlAccountIds = [accountId];
  assert.deepEqual((await (await read()).json()).controlAccountIds, [accountId]);
  view.demo = true;
  const demonstration = await (await read()).json();
  assert.equal(demonstration.demo, true);
  assert.deepEqual(demonstration.health, { upstream: { available: true } });
  assert.deepEqual(demonstration.controlAccountIds, []);
  assert.equal((await post(url, '/api/decisions', { roomId })).status, 403);
  await assert.rejects(stat(join(directory, 'decisions.sqlite')), { code: 'ENOENT' });
  assert.equal((await post(url, '/api/analyze', { roomId, accountIds: [accountId], model: 'synthetic' })).status, 403);
  await assert.rejects(stat(join(directory, 'chatgpt')), { code: 'ENOENT' });
  delete view.demo;
  view.controlAccountIds = [];
  assert.deepEqual((await (await read()).json()).controlAccountIds, []);
  for (const bad of [[Number(accountId)], [otherId], [accountId, accountId], null, 'all']) {
    view.controlAccountIds = bad;
    assert.equal((await read()).status, 502);
  }
});

function managedView(at, detailAt, stale) {
  const snapshot = state(accountId);
  const awemeId = 'test-anchor';
  const standard = [{ id: projectId, projectId, awemeId, enabled: true, spendFen: 1200, paid: 2 }];
  Object.assign(snapshot, { asOf: at, controlAccountIds: [accountId],
    health: { directoryReady: true, directoryAt: at, ordersEnabled: true, throttled: false, detailTruncated: false } });
  Object.assign(snapshot.accounts[0], { costAt: at, detailAt, stale, awemes: [{ awemeId }],
    detail: { partial: false, standard, marketing: [], tasks: [], materials: [] }, detailPartial: false, detailOmitted: false });
  Object.assign(snapshot.rooms[0], { anchorId: '12345', awemeId, startedAt: epoch - 600_000, ordersAt: at, observedAt: at });
  return snapshot;
}

test('托管申请前仅对同日满 80 秒且未满 120 秒的有效明细发起刷新', async t => {
  const { centerUrl, credentials, records, views } = await fixture(t);
  const connection = centerConnection(centerUrl, [...credentials.keys()][0]);
  const signal = AbortSignal.timeout(8000);
  const run = (id, previous, at) => preflightManaged(connection, id, previous, () => at, signal);
  for (const age of [0, 79_999]) assert.equal(await run(accountId, epoch - age, epoch), false);
  for (const previous of [epoch - 120_000, epoch + 1, epoch - 90_000.5, String(epoch), 0, null]) {
    await assert.rejects(run(accountId, previous, epoch), { status: 409 });
  }
  const midnight = Date.UTC(2026, 11, 11, 16);
  await assert.rejects(run(accountId, midnight - 1, midnight), { status: 409 });
  await assert.rejects(run(accountId, midnight - 80_000, midnight), { status: 409 });
  for (const id of [Number(accountId), '0' + accountId, accountId + ',' + otherId]) {
    await assert.rejects(run(id, epoch - 85_000, epoch), { status: 400 });
  }
  await assert.rejects(preflightManaged(connection, accountId, epoch - 85_000, () => epoch, AbortSignal.abort()),
    { name: 'AbortError' });
  assert.deepEqual(records, []);
  views.set(accountId, managedView(epoch, epoch - 79_999, false));
  assert.equal(await run(accountId, epoch - 80_000, epoch), true);
  assert.equal(await run(accountId, epoch - 119_999, epoch), true);
  assert.deepEqual(records, Array(2).fill([
    { id: accountId, path: '/api/refresh', body: { accountIds: [accountId] }, detailScope: undefined },
    { id: accountId, path: '/api/state', body: null, detailScope: accountId },
  ]).flat());
});

test('托管刷新只发一次，等候原明细越过 120 秒、采集未结束及仍满 80 秒的不同阶段', { timeout: 12_000 }, async t => {
  const credential = token();
  const previous = epoch - 115_227;
  const polls = [];
  let at = epoch;
  let posted;
  const address = await serve(t, async (req, res) => {
    assert.ok(req.headers.authorization === 'Bearer ' + credential);
    if (req.method === 'POST') {
      assert.equal(req.url, '/orgbravo/v2/api/refresh');
      assert.equal(req.headers['x-orgbravo-detail'], undefined);
      assert.equal(posted, undefined);
      let payload = '';
      for await (const part of req) payload += part;
      assert.deepEqual(JSON.parse(payload), { accountIds: [accountId] });
      posted = performance.now();
      return json(res, 200, { ok: true });
    }
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/orgbravo/v2/api/state');
    assert.equal(req.headers['x-orgbravo-detail'], accountId);
    polls.push(performance.now());
    at = epoch + 4825;
    const times = [previous, at - 80_000, at - 500, at - 500];
    const row = managedView(at, times[polls.length - 1], polls.length === 1 || polls.length === 3);
    return json(res, 200, row);
  });
  const connection = centerConnection(address + '/orgbravo/v2/', credential);
  assert.equal(await preflightManaged(connection, accountId, previous, () => at, AbortSignal.timeout(11_000)), true);
  assert.equal(at - previous, 120_052);
  assert.equal(polls.length, 4);
  for (let index = 0; index < polls.length; index++) {
    assert.ok(polls[index] - (polls[index - 1] ?? posted) >= 990 + index * 500);
  }
});

test('托管等待时撤权、目录过期、健康异常或明细不完整均立即停止，不再刷新或申请控制', { timeout: 8000 }, async t => {
  const cases = [
    [403, view => { view.demo = true; }],
    [403, view => { view.controlAccountIds = []; }],
    [502, view => { view.accounts.push(view.accounts[0]); }],
    [502, view => { view.accounts[0].accountId = otherId; }],
    [409, view => { view.health.directoryReady = false; }],
    [409, view => { view.health.directoryAt -= 300_000; }],
    [409, view => { view.health.ordersEnabled = false; }],
    [409, view => { view.health.throttled = true; }],
    [409, view => { view.health.collectorError = '合成错误'; }],
    [409, view => { view.health.detailTruncated = true; }],
    [409, view => { view.asOf++; }],
    [409, view => { view.accounts[0].detailAt++; }],
    [409, view => { view.accounts[0].detailAt = epoch - 90_001; }],
    [409, view => { view.accounts[0].detailPartial = true; }],
    [409, view => { view.accounts[0].detailOmitted = true; }],
    [409, view => { view.accounts[0].detail.partial = true; }],
    [409, view => { view.accounts[0].detail.accountId = otherId; }],
    [409, view => { delete view.accounts[0].detail.tasks; }],
    [409, view => { delete view.accounts[0].detail.materials; }],
  ];
  await Promise.all(cases.map(async ([status, change]) => {
    const { centerUrl, credentials, records, views } = await fixture(t);
    const connection = centerConnection(centerUrl, [...credentials.keys()][0]);
    const view = managedView(epoch, epoch, false);
    change(view);
    views.set(accountId, view);
    const result = preflightManaged(connection, accountId, epoch - 90_000, () => epoch, AbortSignal.timeout(6000));
    await assert.rejects(result, { status });
    assert.deepEqual(records.map(row => [row.path, row.detailScope]), [['/api/refresh', undefined], ['/api/state', accountId]]);
  }));
});

test('托管刷新请求被拒或断开、时间回退、跨日和到期时不再读取和重发', async t => {
  const midnight = Date.UTC(2026, 11, 11, 16);
  let at, status, after;
  const paths = [];
  const address = await serve(t, (req, res) => {
    paths.push(req.url);
    req.resume();
    at = after;
    if (status === null) return res.destroy();
    return json(res, status, { ok: status === 200 });
  });
  const connection = centerConnection(address, token());
  for (const [response, changedAt, expected] of [
    [403, epoch, 403], [429, epoch, 429], [null, epoch, 502], [200, epoch - 1, 409],
    [200, midnight, 409], [200, epoch + 25_000, 504],
  ]) {
    at = changedAt === midnight ? midnight - 1 : epoch;
    status = response;
    after = changedAt;
    await assert.rejects(preflightManaged(connection, accountId, at - 85_000, () => at, AbortSignal.timeout(3000)),
      { status: expected });
    assert.deepEqual(paths.splice(0), ['/api/refresh']);
  }
});

test('桌面托管按中心校时触发刷新，独立复核时已撤权不申请租约，停止及断开均取消在途请求', { timeout: 10_000 }, async t => {
  const origin = performance.now();
  const time = () => epoch + Math.floor(performance.now() - origin);
  const paths = [];
  let mode, reads, arrived, closed;
  const credential = token();
  const centerUrl = await serve(t, async (req, res) => {
    assert.ok(req.headers.authorization === 'Bearer ' + credential);
    paths.push([req.method, req.url, req.headers['x-orgbravo-detail']]);
    const at = time();
    res.setHeader('X-Orgbravo-Time', String(at));
    if (req.url === '/api/state') {
      reads++;
      if (mode === 'stop' && reads === 2) {
        res.once('close', closed.resolve);
        return arrived.resolve();
      }
      const view = managedView(at, reads === 1 ? at - 80_000 : at, false);
      if (reads === 3) view.controlAccountIds = [];
      return json(res, 200, view);
    }
    if (req.url !== '/api/refresh') return json(res, 403, {});
    let payload = '';
    for await (const part of req) payload += part;
    assert.deepEqual(JSON.parse(payload), { accountIds: [accountId] });
    if (mode === 'disconnect') {
      res.once('close', closed.resolve);
      return arrived.resolve();
    }
    return json(res, 200, { ok: true });
  });
  const { url } = await client(t, await testDirectory(t), { centerUrl, token: credential, now: () => time() - 1986 });
  const start = { action: 'start', accountId, roomId, model: 'synthetic-model', targetCostFen: 2000, targetOrders: 50,
    durationMinutes: 5, maxActions: 1, targets: [{ edition: 'standard', id: projectId, enable: false, pause: true }] };
  const manage = body => post(url, '/api/managed', body);
  const read = ['GET', '/api/state', accountId];
  const refresh = ['POST', '/api/refresh', undefined];
  for (mode of ['revoked', 'stop', 'disconnect']) {
    reads = 0;
    arrived = Promise.withResolvers();
    closed = Promise.withResolvers();
    const controller = new AbortController();
    const response = fetch(url + '/api/managed', { method: 'POST', body: JSON.stringify(start), signal: controller.signal,
      headers: { Origin: url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0' } });
    if (mode === 'revoked') {
      assert.equal((await response).status, 403);
      assert.deepEqual(paths.splice(0), [read, refresh, read, read]);
      continue;
    }
    await arrived.promise;
    if (mode === 'stop') {
      assert.equal((await manage({ action: 'stop', roomId, accountId })).status, 200);
      assert.equal((await response).status, 409);
      assert.deepEqual(paths.splice(0), [read, refresh, read]);
    } else {
      controller.abort();
      await assert.rejects(response, { name: 'AbortError' });
      assert.deepEqual(paths.splice(0), [read, refresh]);
    }
    await closed.promise;
    assert.deepEqual(await (await manage({ action: 'status' })).json(), { ok: true, sessions: [] });
  }
  assert.deepEqual(paths, []);
});

test('中心提交、许可和复核服从调用方中止信号，已失效的授权不发请求，连接中断不重试', { timeout: 5_000 }, async t => {
  const requests = [];
  const handles = new Map();
  const centerUrl = await serve(t, async (req, res) => {
    assert.equal(req.url, '/api/control');
    assert.equal(req.method, 'POST');
    let data = '';
    for await (const part of req) data += part;
    const body = JSON.parse(data);
    requests.push(body);
    const active = handles.get(body.action);
    if (!active || requests.filter(item => item.action === body.action).length > 1) return res.destroy();
    res.once('close', active.closed.resolve);
    active.arrived.resolve();
  });
  const connection = centerConnection(centerUrl, token());
  const commands = [
    { action: 'commit', requestId: '1', confirmParentId: null },
    { action: 'permit', requestId: '2', observed: true },
    { action: 'review', requestId: '1' },
  ];
  for (const body of commands) {
    const controller = new AbortController();
    const send = () => callCenter(connection, '/api/control', body, controller.signal);
    const active = { arrived: Promise.withResolvers(), closed: Promise.withResolvers() };
    handles.set(body.action, active);
    const response = send();
    await active.arrived.promise;
    controller.abort();
    await assert.rejects(response, { name: 'AbortError' });
    await active.closed.promise;
    await assert.rejects(send(), { name: 'AbortError' });
  }
  const lost = { action: 'commit', requestId: '3', confirmParentId: null };
  await assert.rejects(callCenter(connection, '/api/control', lost, AbortSignal.timeout(2000)), { status: 502 });
  assert.deepEqual(requests, [...commands, lost]);
});

test('本机操作、托管和个人接口只接受同源 JSON，拒绝重复字段、浏览器指定的中心动作和附加权限', async t => {
  const directory = await testDirectory(t);
  const { centerUrl, credentials, records } = await fixture(t);
  const { url } = await client(t, directory, { centerUrl, token: [...credentials.keys()][0] });
  for (const path of ['/api/operation', '/api/managed', '/api/personal', '/api/decisions']) {
    assert.equal((await fetch(url + path)).status, 405);
    assert.equal((await post(url, path, {}, { Origin: centerUrl })).status, 403);
    assert.equal((await post(url, path, {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await post(url, path, {}, { 'X-Orgbravo': '1.01' })).status, 403);
    assert.equal((await post(url, path, {}, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await post(url, path + '?action=commit', {})).status, 400);
    assert.equal((await fetch(url + path, { method: 'POST', headers: {
      Origin: url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0',
    }, body: '{"action":"permit","\\u0061ction":"status"}' })).status, 400);
    assert.equal((await post(url, path, { action: 'commit', requestId: '1', confirmParentId: null })).status, 400);
    assert.equal((await post(url, path, { action: 'permit', requestId: '1', observed: true })).status, 400);
    for (const action of ['claimManaged', 'renewManaged', 'releaseManaged']) {
      const body = { action, accountId, roomId, leaseId: '1' };
      if (action === 'claimManaged') Object.assign(body, { maxActions: 1, durationMinutes: 10,
        targets: [{ edition: 'standard', id: projectId, enable: false, pause: true }] });
      assert.equal((await post(url, path, body)).status, 400);
      assert.equal((await post(url, '/api/control', body)).status, 403);
    }
  }
  assert.equal((await post(url, '/api/operation', { action: 'history', accountId, source: 'manual' })).status, 400);
  assert.equal((await post(url, '/api/managed', { action: 'status', controlAccountIds: [accountId] })).status, 400);
  assert.equal((await post(url, '/api/personal', { action: 'get', roomId, controlAccountIds: [accountId] })).status, 400);
  for (const data of [{}, { roomId: Number(roomId) }, { roomId: '0' + roomId }, { roomId: '1'.repeat(33) },
    { roomId, accountId }, { action: 'get', roomId }, { roomId, records: [] }, { roomId, scope: 'owner' }]) {
    assert.equal((await post(url, '/api/decisions', data)).status, 400);
  }
  assert.deepEqual(await (await post(url, '/api/managed', { action: 'status' })).json(), { ok: true, sessions: [] });
  await assert.rejects(stat(join(directory, 'decisions.sqlite')), { code: 'ENOENT' });
  assert.deepEqual(records, []);
});

test('查看托管决策只按需读取一次概要，未产生决策时不创建本机记录库', async t => {
  const directory = await testDirectory(t);
  const { centerUrl, credentials, views, records } = await fixture(t);
  const state = views.get(accountId);
  state.health.directoryReady = true;
  state.controlAccountIds = [accountId];
  Object.assign(state.rooms[0], { anchorId: '2000000000000000002', awemeId: 'synthetic-host' });
  state.accounts[0].awemes = [{ awemeId: 'synthetic-host' }];
  const { url } = await client(t, directory, { centerUrl, token: [...credentials.keys()][0] });
  const get = id => post(url, '/api/decisions', { roomId: id });
  assert.deepEqual(await (await get(roomId)).json(), { ok: true, roomId, records: [] });
  assert.equal((await get(otherId)).status, 403);
  state.rooms[0].partial = true;
  assert.equal((await get(roomId)).status, 403);
  state.rooms[0].partial = false;
  state.accounts[0].awemes = [];
  assert.equal((await get(roomId)).status, 403);
  state.accounts[0].awemes = [{ awemeId: 'synthetic-host' }];
  state.health.directoryAt = epoch - 300_000;
  assert.equal((await get(roomId)).status, 409);
  state.health.directoryAt = epoch;
  state.controlAccountIds = [];
  assert.equal((await get(roomId)).status, 403);
  assert.deepEqual(records, Array(6).fill({ id: accountId, path: '/api/state', detailScope: 'summary', body: null }));
  for (const file of ['decisions.sqlite', 'personal.sqlite', 'analysis.sqlite', 'chatgpt']) {
    await assert.rejects(stat(join(directory, file)), { code: 'ENOENT' });
  }
});

test('生产请求及更新只走指定中心，拒绝其他域名、端口和根路径，回环测试独立', () => {
  const credential = token();
  const target = 'https://center.example.invalid/orgbravo/v2/';
  assert.equal(productionCenter, target);
  for (const configured of [target, target.slice(0, -1), target.replace('.invalid/', '.INVALID:443/'), 'http://127.0.0.1:4338/orgbravo/v2/']) {
    const connection = centerConnection(configured, credential);
    const base = connection.loopback ? configured : target;
    connection.requestBase = 'https://other.invalid/';
    for (const endpoint of ['api/state', 'api/watch', 'api/refresh', 'api/control']) {
      assert.equal(centerRequestUrl({...connection}, '/' + endpoint).href, base + endpoint);
    }
    assert.equal(new URL('/orgbravo/mac/latest.json', centerRequestBase(connection)).origin, new URL(base).origin);
    assert.throws(() => centerRequestUrl(connection, '/api/state?extra=1'), {status: 404});
    assert.equal(connection.token, credential);
  }
  for (const configured of ['https://other.invalid/orgbravo/v2/', 'https://other.invalid/',
    'https://center.example.invalid/', target.replace('.invalid/', '.invalid:8443/'),
    target.replace('.invalid/', '.invalid.example.invalid/'), target.replace('center', 'test.center')]) {
    const config = {centerUrl: configured, token: credential};
    assert.equal(migrateStorage(config), config);
    const connection = centerConnection(configured, credential);
    assert.throws(() => centerRequestBase(connection), /未绑定/u);
    assert.throws(() => centerRequestUrl({...connection}, '/api/state'), /未绑定/u);
  }
});

test('迁移后六类本地数据仍用原设备身份，绑定不能跨中心、令牌或实例复用', async t => {
  const path = join(await testDirectory(t), 'client.json');
  const issue = () => randomBytes(32).toString('base64url');
  const credential = issue();
  const source = centerConnection('https://enrollment.invalid/orgbravo/v2/', credential);
  const purposes = ['personal', 'learning', 'decisions', 'preferences', 'aweme-watch', 'creation'];
  const keys = Object.fromEntries(purposes.map(purpose => [purpose, deviceScope(source, purpose)]));
  const storage = adviceStorage(createHmac('sha256', credential).update('orgbravo/storage-binding/v1').digest());
  const storageBinding = storage.seal(productionCenter, 1, keys).toString('base64url');
  const original = JSON.stringify({centerUrl: productionCenter, token: credential, storageBinding, port: 0, profileId: '合成档案'}, null, 2);
  await writeFile(path, original, {mode: 0o600});
  const config = readClientConfig(path);
  assert.equal(migrateStorage(config), config);
  const migrated = centerConnection(config.centerUrl, config.token, config.storageBinding);
  const fresh = centerConnection(productionCenter, credential);
  for (const purpose of purposes) {
    assert.equal(deviceScope(migrated, purpose), keys[purpose]);
    assert.notEqual(deviceScope(fresh, purpose), keys[purpose]);
  }
  assert.throws(() => centerConnection(productionCenter, issue(), storageBinding), /绑定校验/u);
  assert.throws(() => centerConnection(source.url.href, credential, storageBinding), /绑定校验/u);
  assert.throws(() => centerConnection(productionCenter, credential, storageBinding.slice(1)), /绑定校验/u);
  const local = await client(t, config.directory, config);
  const running = {...config, port: Number(new URL(local.url).port)};
  assert.deepEqual(await inspectClient(running), {build: releaseBuild, url: local.url});
  for (const change of [{storageBinding: undefined}, {token: issue()}, {centerUrl: source.url.href, storageBinding: undefined}]) {
    assert.equal(await inspectClient({...running, ...change}), null);
  }
  await local.close();
  assert.equal(await readFile(path, 'utf8'), original);
});

test('同一数据目录按中心地址分隔个人目标，切换回原中心后重新核对可见范围', async t => {
  const directory = await testDirectory(t);
  const { centerUrl, credentials, views, records } = await fixture(t);
  const credential = [...credentials.keys()][0];
  const view = views.get(accountId);
  const awemeId = 'isolated-host';
  view.health.directoryReady = true;
  Object.assign(view.rooms[0], { anchorId: '2000000000000000002', awemeId });
  view.accounts[0].awemes = [{ awemeId }];
  const get = local => post(local.url, '/api/personal', { action: 'get', roomId });
  const original = await client(t, directory, { centerUrl, token: credential });
  const goal = { targetCostFen: 2010, targetOrders: 25 };
  const saved = await post(original.url, '/api/personal', { action: 'save', roomId, ...goal });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).goal, goal);
  await original.close();
  const other = await client(t, directory, { centerUrl: centerUrl + '/orgbravo/v2/', token: credential });
  assert.deepEqual(await (await get(other)).json(), { ok: true, roomId, goal: null, records: [], monitor: null });
  await other.close();
  const restarted = await client(t, directory, { centerUrl, token: credential });
  assert.deepEqual((await (await get(restarted)).json()).goal, goal);
  view.rooms = [];
  assert.equal((await get(restarted)).status, 403);
  assert.deepEqual(records.map(row => row.path), ['/api/state', '/orgbravo/v2/api/state', '/api/state', '/api/state']);
  assert.ok(records.every(row => row.detailScope === 'summary' && row.body === null));
});

test('本机入口防跨站、DNS 重绑定、路径穿越和超量请求', async t => {
  const directory = await testDirectory(t);
  const { centerUrl, credentials, records } = await fixture(t);
  const { url } = await client(t, directory, { centerUrl, token: [...credentials.keys()][0] });
  assert.equal((await fetch(url + '/api/state', { headers: { Origin: 'https://external.invalid' } })).status, 403);
  assert.equal((await fetch(url + '/api/state', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await post(url, '/api/watch', { accountIds: [] }, { Origin: 'null' })).status, 403);
  assert.equal((await post(url, '/api/watch', { accountIds: [] }, { 'X-Orgbravo': '1.01' })).status, 403);
  assert.equal((await post(url, '/api/watch', { accountIds: [] }, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(url, '/api/watch', { oversized: 'x'.repeat(65_537) })).status, 413);
  assert.equal(await rawStatus(url, '/api/state', { Host: `rebind.invalid:${new URL(url).port}` }), 403);
  assert.equal(await rawStatus(url, '/%2e%2e/client.mjs'), 404);
  assert.equal(await rawStatus(url, '/app.js/../client.mjs'), 404);
  const api = await fetch(url + '/api/state');
  assert.equal(api.headers.has('access-control-allow-origin'), false);
  assert.equal(api.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(api.headers.get('cache-control'), 'no-store');
  assert.match(api.headers.get('content-security-policy'), /frame-ancestors 'none'/u);
  assert.equal(records.length, 1);
  for (const [asset, type] of [['/', 'text/html'], ['/app.js', 'text/javascript'], ['/style.css', 'text/css'],
    ['/archive.js', 'text/javascript'], ['/archive.css', 'text/css'],
    ['/strategy.js', 'text/javascript'], ['/strategy.css', 'text/css'],
    ['/directory-coverage.mjs', 'text/javascript'],
    ['/desk.js', 'text/javascript'], ['/desk.css', 'text/css'],
    ['/insights.js', 'text/javascript'], ['/insights.css', 'text/css']]) {
    const response = await fetch(url + asset);
    assert.equal(response.status, 200, asset);
    assert.equal(response.headers.get('content-type').startsWith(type), true);
    await response.arrayBuffer();
  }
  const page = await (await fetch(url)).text();
  assert.match(page, /<p id="analysis-disclosure" class="form-message">[^<]*OpenAI/u);
  assert.match(page, /当日的项目、单元、溢价任务和素材指标与设置/u);
  assert.match(page, /id="analyze" aria-describedby="analysis-disclosure"/u);
});

test('调控仅透传预演，保留未决原因，拒绝提交和可执行响应', async t => {
  const directory = await testDirectory(t);
  const { centerUrl, credentials, records } = await fixture(t);
  const { url } = await client(t, directory, { centerUrl, token: [...credentials.keys()][0] });
  const body = { action: 'preview', roomId, accountId, edition: 'standard', id: projectId, enabled: true };
  assert.deepEqual(await (await post(url, '/api/control', body)).json(),
    { ok: true, route: 'api', executable: false, message: '本户有未决回执，尚未执行。' });
  for (const edition of ['marketing', 'task']) {
    const result = await (await post(url, '/api/control', { ...body, edition })).json();
    assert.equal(result.route, 'api');
    assert.equal(result.executable, false);
  }
  assert.equal((await post(url, '/api/control', { ...body, accountId: otherId })).status, 403);
  assert.equal((await post(url, '/api/control', { ...body, action: 'execute' })).status, 403);
  assert.equal((await post(url, '/api/control', { ...body, execute: true })).status, 400);
  assert.equal((await post(url, '/api/control', { ...body, id: '1' })).status, 502);
  assert.deepEqual(records.map(({ body: upstream }) => upstream), [body,
    { ...body, edition: 'marketing' }, { ...body, edition: 'task' }, { ...body, accountId: otherId }, { ...body, id: '1' }]);
});

test('中心重定向和错误回包不暴露设备令牌', async t => {
  const directory = await testDirectory(t);
  const records = [];
  const credential = token();
  const centerUrl = await serve(t, (req, res) => {
    records.push(req.url);
    if (req.url === '/api/state') return res.writeHead(302, { Location: '/unexpected' }).end();
    return json(res, 401, { error: `带敏感内容的合成错误 ${credential}` });
  });
  const { url } = await client(t, directory, { centerUrl, token: credential });
  assert.equal((await fetch(url + '/api/state')).status, 502);
  const response = await post(url, '/api/watch', { accountIds: [] });
  assert.equal(response.status, 401);
  assert.equal((await response.text()).includes(credential), false);
  assert.deepEqual(records, ['/api/state', '/api/watch']);
});

test('无配置时显示当前版本引导，GPT 使用独立 SQLite 并核验回环登录回调', async t => {
  const directory = await testDirectory(t);
  const { url } = await client(t, directory, {});
  const setup = await (await fetch(url)).text();
  for (const copy of [`首次连接 · 企业乙 ${releaseVersion} 投放工作台`, '~/.local/share/ai-ocean-public/2.0/client.json',
    '等待设备配置', '领取本机专用', 'AI_OCEAN_PUBLIC_20_CONFIG', 'chmod 600', '重启看板',
    '无需提供巨量引擎或订单服务密钥', '登录个人 ChatGPT', 'OpenAI 会收到']) assert.ok(setup.includes(copy));
  assert.match(setup, /<link rel="stylesheet" href="\/style.css">/u);
  assert.match(setup, /<main class="workspace">/u);
  assert.doesNotMatch(setup, /<form|<script|"token"/u);
  assert.equal((await fetch(url + '/api/state')).status, 503);
  assert.equal((await post(url, '/api/operation', { action: 'history', accountId })).status, 503);
  assert.equal((await post(url, '/api/managed', { action: 'status' })).status, 503);
  assert.equal((await post(url, '/api/personal', { action: 'get', roomId })).status, 503);
  assert.equal((await post(url, '/api/decisions', { roomId })).status, 503);
  await assert.rejects(stat(join(directory, 'personal.sqlite')), { code: 'ENOENT' });
  await assert.rejects(stat(join(directory, 'decisions.sqlite')), { code: 'ENOENT' });
  assert.deepEqual(await (await fetch(url + '/api/gpt')).json(), { connected: false, models: [] });
  assert.equal((await stat(join(directory, 'chatgpt', 'session.sqlite'))).mode & 0o777, 0o600);
  const login = await (await post(url, '/api/gpt/login', {})).json();
  const auth = new URL(login.url);
  assert.equal(auth.origin, 'https://auth.openai.com');
  assert.equal(auth.searchParams.get('agent_name_hint'), 'AI-Ocean 2.0 企业乙');
  assert.equal(auth.searchParams.has('login_hint'), false);
  assert.equal((await post(url, '/api/gpt/login', {})).status, 409);
  const callback = new URL(auth.searchParams.get('redirect_uri'));
  assert.equal(callback.hostname, '127.0.0.1');
  assert.equal(callback.pathname, '/auth/callback');
  callback.search = new URLSearchParams({ state: 'wrong', error: 'access_denied' });
  const invalid = await fetch(callback);
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /回调无效/u);
  callback.searchParams.set('state', auth.searchParams.get('state'));
  assert.match(await (await fetch(callback)).text(), /登录或授权已取消/u);
  assert.deepEqual(await (await post(url, '/api/gpt/logout', {})).json(), { ok: true });
  assert.deepEqual(await (await fetch(url + '/api/gpt')).json(), { connected: false, models: [] });
});

test('演示模式限回环和临时目录，屏蔽全部 GPT 请求且仍可预演', async t => {
  const directory = await testDirectory(t);
  const { centerUrl, credentials, records, views } = await fixture(t);
  const credential = [...credentials.keys()][0];
  views.get(accountId).controlAccountIds = [accountId];
  await assert.rejects(startClient({ directory, port: 0, centerUrl: 'https://remote.invalid', token: credential, demo: true }), /仅可连接回环中心/u);
  await assert.rejects(startClient({ directory: '/', port: 0, centerUrl, token: credential, demo: true }), /须使用临时目录/u);
  const { url } = await client(t, join(directory, 'demo'), { centerUrl, token: credential, demo: true });
  assert.deepEqual(await (await fetch(url + '/api/state')).json(), {
    ...state(accountId), demo: true, monitoredAwemes: [], watchAwemeIds: [], watchRevision: 0,
  });
  assert.deepEqual(await (await fetch(url + '/api/gpt')).json(), { connected: false, models: [], demo: true });
  for (const path of ['/api/gpt/login', '/api/gpt/logout', '/api/analyze', '/api/operation', '/api/managed', '/api/personal', '/api/decisions']) {
    assert.equal((await post(url, path, {})).status, 403);
  }
  assert.equal((await post(url, '/api/control', { action: 'preview', roomId, accountId, edition: 'task', id: projectId, enabled: false })).status, 200);
  await assert.rejects(stat(join(directory, 'demo', 'chatgpt')), { code: 'ENOENT' });
  await assert.rejects(stat(join(directory, 'demo', 'personal.sqlite')), { code: 'ENOENT' });
  await assert.rejects(stat(join(directory, 'demo', 'decisions.sqlite')), { code: 'ENOENT' });
  assert.deepEqual(records.map(({ path }) => path), ['/api/state', '/api/control']);
});

test('配置拒绝非专属文件和中心地址绕过，CLI 通过显式临时配置启动', async t => {
  const directory = await testDirectory(t);
  const { centerUrl, credentials } = await fixture(t);
  const credential = [...credentials.keys()][0];
  for (const invalid of [centerUrl + '/other', centerUrl + '/orgbravo/x/../v2/', centerUrl + '/orgbravo/v2/?', centerUrl + '/#',
    centerUrl.replace('://', '://user:password@'), 'http://localhost', 'http://127.0.0.1.external.invalid', 'file:///tmp/']) {
    assert.throws(() => centerConnection(invalid, credential), /中心地址/u);
  }
  assert.equal(centerConnection('https://remote.invalid/orgbravo/v2', credential).url.pathname, '/orgbravo/v2/');
  const configPath = join(directory, 'test-client.json');
  const linkPath = join(directory, 'linked.json');
  await writeFile(configPath, JSON.stringify({ centerUrl, token: credential, port: 0, demo: true }), { mode: 0o600 });
  await symlink(configPath, linkPath);
  assert.throws(() => readClientConfig(linkPath), /无法打开/u);
  await chmod(configPath, 0o644);
  assert.throws(() => readClientConfig(configPath), /当前用户独占/u);
  await chmod(configPath, 0o600);
  const script = fileURLToPath(new URL('../src/orgbravo/client.mjs', import.meta.url));
  const child = spawn(process.execPath, [script], { env: { HOME: directory, TMPDIR: directory, AI_OCEAN_PUBLIC_20_CONFIG: configPath }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await exited; });
  const announced = new Promise(resolve => {
    let output = '';
    child.stdout.on('data', part => {
      output += part;
      if (output.includes('\n')) resolve(output.match(new RegExp(String.raw`^企业乙投放看板 ${RegExp.escape(releaseVersion)} (http://127\.0\.0\.1:\d+)\n$`, 'u'))?.[1]);
    });
  });
  const url = await Promise.race([announced, exited.then(() => null)]);
  assert.ok(url);
  const data = await (await fetch(url + '/api/state')).json();
  assert.deepEqual(data, localState(accountId));
  assert.equal((await stat(join(directory, 'orgbravo-client'))).mode & 0o777, 0o700);
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
});

test('共享登录和浏览器配置仅接受本机配置文件中的有效选项', async t => {
  const directory = await testDirectory(t);
  const path = join(directory, 'client.json');
  const base = { centerUrl: 'https://synthetic.invalid/', token: token() };
  const save = options => writeFile(path, JSON.stringify({ ...base, ...options }), { mode: 0o600 });
  await save({});
  assert.equal(readClientConfig(path).gptSource, 'local');
  assert.equal(readClientConfig(path).profileId, null);
  await save({ gptSource: 'orgbravo', profileId: '合成浏览器编号', controlAccountIds: [accountId] });
  const options = readClientConfig(path);
  assert.equal(options.gptSource, 'orgbravo');
  assert.equal(options.profileId, '合成浏览器编号');
  assert.equal('controlAccountIds' in options, false);
  for (const gptSource of [null, 1, true, '../orgbravo', 'shared']) {
    await save({ gptSource });
    assert.throws(() => readClientConfig(path), /登录来源/u);
  }
  for (const profileId of ['', ' profile', 'a\nb', 'x'.repeat(181), 42, {}]) {
    await save({ profileId });
    assert.throws(() => readClientConfig(path), /配置编号/u);
  }
  await writeFile(path, JSON.stringify(base).replace(/\}$/u, ',"gptSource":"local","gptSource":"orgbravo"}'));
  assert.throws(() => readClientConfig(path), /JSON/u);
});

async function launchAgain(directory, config, flags) {
  const filename = join(directory, 'client.json');
  await writeFile(filename, JSON.stringify(config), { mode: 0o600 });
  const script = fileURLToPath(new URL('../src/orgbravo/client.mjs', import.meta.url));
  const args = ['--permission', '--allow-fs-read=*', '--allow-fs-write=' + directory, script, ...flags];
  const env = { HOME: directory, TMPDIR: directory, AI_OCEAN_PUBLIC_20_CONFIG: filename };
  const result = await promisify(execFile)(process.execPath, args, { env, timeout: 5000 })
    .then(output => ({ ...output, code: 0 }), error => error);
  assert.equal((result.stdout + result.stderr).includes(config.token), false);
  return result;
}

test('仅 --open 能复用同版同配置的回环服务，保留常驻进程并隔离演示', { timeout: 20_000 }, async t => {
  const directory = await testDirectory(t);
  const { centerUrl, credentials, records } = await fixture(t);
  const tokenValue = [...credentials.keys()][0];
  const settings = { centerUrl, token: tokenValue, profileId: 'synthetic-profile' };
  const data = join(directory, 'orgbravo-client');
  const local = await client(t, data, settings);
  const config = { ...settings, port: Number(new URL(local.url).port) };
  for (const headers of [{}, { 'X-Orgbravo-Challenge': 'invalid' }, { Origin: local.url, 'X-Orgbravo-Challenge': 'a'.repeat(64) }]) {
    const probe = await fetch(local.url + '/api/local/identity', { method: 'HEAD', headers });
    assert.equal(probe.status, 403);
    assert.equal(probe.headers.has('x-orgbravo-proof'), false);
  }
  const running = await launchAgain(directory, config, ['--open']);
  assert.equal(running.code, 0, running.stderr);
  assert.equal(running.stdout, `企业乙投放看板 ${releaseVersion} ${local.url}\n`);
  if (process.platform === 'darwin') assert.match(running.stderr, /无法启动默认浏览器/u);
  const ordinary = await launchAgain(directory, config, []);
  assert.equal(ordinary.code, 1);
  assert.match(ordinary.stderr, /端口已被占用/u);
  await assert.rejects(startClient({ directory: data, ...config }), error => error.cause?.code === 'EADDRINUSE');
  for (const changes of [{ token: token() }, { centerUrl: centerUrl + '/orgbravo/v2/' }, { profileId: null }, { gptSource: 'orgbravo' }]) {
    const denied = await launchAgain(directory, { ...config, ...changes }, ['--open']);
    assert.equal(denied.code, 1);
    assert.match(denied.stderr, /未能核实/u);
    assert.doesNotMatch(denied.stderr, /默认浏览器/u);
    assert.equal(denied.stdout, '');
  }
  const demo = await client(t, data, { ...settings, demo: true });
  const refused = await launchAgain(directory, { ...config, port: Number(new URL(demo.url).port) }, ['--open']);
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout, '');
  assert.equal(records.length, 0);
  const expected = localState(accountId);
  expected.health.desktop.inspection = true;
  assert.deepEqual(await (await fetch(local.url + '/api/state')).json(), expected);
});

test('陌生端口仅收到一次性随机数，伪造签名、重定向与调用超时均拒绝打开', { timeout: 15_000 }, async t => {
  const directory = await testDirectory(t);
  const probes = [];
  const server = await serve(t, (req, res) => {
    probes.push({ method: req.method, path: req.url, headers: req.headers });
    if (probes.length === 1) return res.writeHead(200, { 'X-Orgbravo-Proof': '1'.repeat(64) }).end();
    if (probes.length === 2) return res.writeHead(302, { Location: '/other' }).end();
  });
  const config = { centerUrl: 'https://synthetic.invalid/orgbravo/v2/', token: token(),
    port: Number(new URL(server).port), profileId: 'synthetic-profile' };
  const missing = join(directory, 'uninitialized');
  assert.equal(await existingClient({ ...config, directory: missing }), null);
  assert.equal(await existingClient({ ...config, directory, profileId: '无效\n编号' }), null);
  assert.equal(await existingClient({ ...config, directory, token: '' }), null);
  assert.equal(await existingClient({ ...config, directory, port: -1 }), null);
  await assert.rejects(stat(missing), { code: 'ENOENT' });
  assert.deepEqual(probes, []);
  for (let round = 0; round < 3; round++) {
    const result = await launchAgain(directory, config, ['--open']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /未能核实/u);
    assert.doesNotMatch(result.stderr, /默认浏览器/u);
    assert.equal(result.stdout, '');
  }
  assert.equal(probes.length, 3);
  assert.equal(new Set(probes.map(row => row.headers['x-orgbravo-challenge'])).size, 3);
  for (const row of probes) {
    assert.equal(row.method, 'HEAD');
    assert.equal(row.path, '/api/local/identity');
    assert.equal(row.headers.host, new URL(server).host);
    assert.match(row.headers['x-orgbravo-challenge'], /^[0-9a-f]{64}$/u);
    assert.deepEqual(Object.keys(row.headers).sort(), ['connection', 'host', 'x-orgbravo-challenge']);
  }
  for (const value of [config.centerUrl, config.token, config.profileId]) assert.equal(JSON.stringify(probes).includes(value), false);
});
