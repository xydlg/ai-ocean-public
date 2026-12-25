import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {createServer, request as forwardRequest} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';
import {startCreationCenter} from './orgbravo-creation-center-fixture.test.mjs';

const [first, second, third] = demoAccounts;
const {accountId, host: {roomId}} = first;
const accountIds = [accountId, second.accountId];
const all = [...accountIds, third.accountId];
const model = 'local-test';
const analysis = {action: 'start', roomId, accountIds, model, goal: '关注本场消耗', durationMinutes: 1};
const untilEnd = {...analysis, durationMinutes: null};
const managed = {action: 'start', roomId, accountId, model, targetCostFen: 10_000, targetOrders: 100,
  maxActions: 1, durationMinutes: 5, targets: [{edition: 'standard', id: '999105000000000001', enable: false, pause: true}]};
const creation = {action: 'start', roomId, accountId, edition: 'standard', requestId: '701', confirm: true};
const list = {action: 'list'}, stop = {action: 'stop', roomId};
const empty = {ok: true, rooms: []};

function analysisPreference(result, {roomId, accountIds}) {
  const {preferenceId, startedAt, selectedAt} = result.preferences.find(row => row.roomId === roomId);
  assert.match(preferenceId, /^[1-9]\d{0,31}$/u);
  assert.ok(Number.isSafeInteger(startedAt) && startedAt > 0 && Number.isSafeInteger(selectedAt) && selectedAt >= startedAt);
  return {roomId, accountIds, preferenceId, startedAt, selectedAt, mode: 'analysis', source: 'personal', scope: 'room'};
}

async function relay(centerUrl) {
  const host = '127.0.0.1';
  const port = Number(new URL(centerUrl).port);
  const sockets = new Set();
  let barrier, requests = 0;
  const server = createServer((req, res) => {
    requests++;
    const {socket} = req;
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    function forward() {
      if (socket.destroyed) return;
      const upstream = forwardRequest({host, port, method: req.method, path: req.url, headers: req.headers, agent: false}, reply => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.on('error', () => socket.destroy());
        reply.pipe(res);
      });
      upstream.on('error', () => socket.destroy());
      socket.once('close', () => upstream.destroy());
      req.pipe(upstream);
    }
    const key = typeof barrier?.at === 'string' && req.url === '/api/state' ? req.headers['x-orgbravo-detail'] : requests;
    if (barrier?.at !== key) return forward();
    const current = barrier;
    barrier = null;
    current.reached.resolve();
    current.wait.promise.then(resume => resume ? forward() : socket.destroy());
  });
  server.listen(0, host);
  await once(server, 'listening');
  function block(scopeOrOffset) {
    assert.ok(!barrier);
    const wait = Promise.withResolvers(), reached = Promise.withResolvers();
    const at = typeof scopeOrOffset === 'string' ? scopeOrOffset : requests + scopeOrOffset;
    barrier = {at, wait, reached};
    return {reached: reached.promise, resume: () => wait.resolve(true), drop: () => wait.resolve(false)};
  }
  async function close() {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
  return {url: 'http://' + host + ':' + server.address().port, block, close, count: () => requests};
}

async function request(origin, path, body, status) {
  const response = await fetch(origin + '/api/' + path, {method: 'POST', redirect: 'error',
    headers: {'Content-Type': 'application/json', 'X-Orgbravo': '2.0', Origin: origin},
    body: JSON.stringify(body), signal: AbortSignal.timeout(6_000)});
  const result = await response.json();
  assert.equal(response.status, status, path + ' ' + body.action + ' ' + (result.error ?? ''));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  if (status !== 200) assert.deepEqual(Object.keys(result), ['error']);
  return result;
}

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-room-modes-')));
  const token = randomUUID();
  const identity = {id: 'test-room-modes', tokenHash: createHash('sha256').update(token).digest('hex')};
  const devices = [{...identity, accountIds: all, controlAccountIds: accountIds}];
  const start = Date.parse('2026-12-13T12:00:00+08:00');
  const began = Date.now();
  let offset = 0;
  const now = () => start + offset + (Date.now() - began);
  let sources, center, link;
  const clients = [];
  t.after(async () => {
    try {
      for (const client of clients) await client.close();
      await link?.close();
      await center?.close();
      await sources?.close();
    } finally {
      await rm(root, {recursive: true, force: true, maxRetries: 3});
    }
  });
  sources = await startDemoSources({now, openedAt: start - 30 * 60_000, standalone: true});
  const write = createLoopbackWriter({appId: orgbravoAppId, socketPath: join(root, 'unused.sock'),
    port: Number(new URL(sources.url).port), now});
  center = await startCenter({directory: join(root, 'center'), devices, write, collectionAccountIds: all,
    ocean: sources.ocean, orders: sources.orders, now, intervalMs: 3_600_000,
    orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  await center.center.tick();
  link = await relay(center.url);
  async function local(name, demo) {
    const client = await startClient({directory: join(root, name), port: 0, token, centerUrl: link.url, now, demo});
    clients.push(client);
    return client;
  }
  const {url} = await local('work', false);
  async function post(path, body, status, origin = url) {
    const result = await request(origin, path, body, status);
    assert.ok(!JSON.stringify(result).includes(token));
    return result;
  }
  await post('watch', {accountIds: all}, 200);
  await center.center.tick();
  const store = createCenterStore(center.db);
  const account = store.accounts().find(row => row.accountId === accountId);
  const additional = account.data.rooms.rows.find(row => row.status === 'PAUSE');
  additional.status = 'LIVING';
  store.save(account, 0);
  const other = {...analysis, roomId: additional.roomId, accountIds: [accountId]};
  function endOther() {
    const current = store.accounts().find(row => row.accountId === accountId);
    const room = current.data.rooms.rows.find(row => row.roomId === other.roomId);
    Object.assign(room, {status: 'END', endedAt: room.observedAt});
    store.save(current, 0);
  }
  async function busyAnalysis() {
    const pause = link.block(1);
    const running = post('analyze', {roomId, accountIds, model, goal: '核对消耗'}, 401);
    await pause.reached;
    return async () => {
      pause.resume();
      await running;
    };
  }
  return {url, center, identity, devices, post, link, busyAnalysis, local, other, endOther, advance: ms => { offset += ms; }};
}

test('场次模式只接受同源精确请求，演示和未授权场次均不能操作', {timeout: 12_000}, async t => {
  const {url, local, post, link} = await setup(t);
  const state = await fetch(url + '/api/state');
  assert.equal(state.headers.get('X-Orgbravo-Modes'), '1');
  await state.json();
  for (const [ext, type] of [['js', 'text/javascript'], ['css', 'text/css']]) {
    const response = await fetch(url + '/creation.' + ext);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type').split(';')[0], type);
    assert.ok((await response.text()).length);
  }
  assert.equal((await fetch(url + '/api/modes')).status, 405);
  assert.equal((await fetch(url + '/api/modes', {method: 'POST', body: JSON.stringify(stop)})).status, 403);
  const before = link.count();
  assert.deepEqual(await post('modes', list, 200), empty);
  for (const body of [{...list, roomId}, {...stop, accountId}, {...stop, roomId: 12}, {...stop, roomId: '00'}, analysis,
    {...stop, runId: 1}, {...stop, runId: null}, {...stop, runId: '01'}, {...stop, runId: '1'.repeat(33)}]) {
    await post('modes', body, 400);
  }
  for (const durationMinutes of [undefined, '', '999', 0, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
    await post('personal', {...analysis, durationMinutes}, 400);
  }
  assert.equal(link.count(), before);
  await post('modes', {...stop, roomId: '9999999999999999999'}, 403);
  const demo = await local('demo', true);
  const result = await fetch(demo.url + '/api/state');
  assert.equal(result.headers.get('X-Orgbravo-Modes'), null);
  assert.equal((await result.json()).demo, true);
  const initial = link.count();
  for (const ext of ['js', 'css']) assert.equal((await fetch(demo.url + '/creation.' + ext)).status, 404);
  for (const [path, body] of [['modes', list], ['modes', stop], ['creation', creation], ['personal', analysis], ['managed', managed]]) {
    await post(path, body, 403, demo.url);
  }
  assert.equal(link.count(), initial);
});

test('多标签分析、原托管和新建托管按场次互斥，批量状态仅核实一次中心概要，分场停止且兼容旧入口', {timeout: 12_000}, async t => {
  const {post, link, busyAnalysis, other} = await setup(t);
  const finish = await busyAnalysis();
  try {
    const current = await post('personal', untilEnd, 200);
    assert.equal(current.monitor.state, 'running');
    assert.equal(current.monitor.expiresAt, null);
    const next = await post('personal', {...other, durationMinutes: 999}, 200);
    assert.ok(Number.isSafeInteger(next.monitor.expiresAt));
    const before = link.count();
    const data = await post('modes', list, 200);
    assert.equal(link.count(), before + 1);
    const expected = (row, reply) => ({roomId: row.roomId, accountIds: row.accountIds, mode: 'analysis',
      source: 'personal', expiresAt: reply.monitor.expiresAt});
    const preferences = [analysisPreference(data, analysis), analysisPreference(data, other)];
    assert.deepEqual(data, {ok: true, rooms: [expected(analysis, current), expected(other, next)], preferences});
    const counts = link.count();
    await Promise.all([post('personal', analysis, 409), post('managed', managed, 409), post('creation', creation, 409)]);
    await post('modes', {...stop, runId: '101'}, 409);
    assert.equal(link.count(), counts);
    assert.deepEqual(await post('modes', list, 200), data);
    const remaining = {ok: true, rooms: [expected(other, next)], preferences: [preferences[1]]};
    assert.deepEqual(await post('modes', stop, 200), remaining);
    assert.deepEqual(await post('modes', stop, 200), remaining);
    assert.equal((await post('personal', {action: 'get', roomId}, 200)).monitor.state, 'stopped');
    assert.equal((await post('personal', {...stop, roomId: other.roomId}, 200)).monitor.state, 'stopped');
    assert.deepEqual(await post('modes', list, 200), empty);
  } finally { await finish(); }
});

test('核实授权期间停止会撤销在途申请，停止期间不允许其他标签越过，其他房间不受影响', {timeout: 12_000}, async t => {
  const {post, link, other} = await setup(t);
  const pause = link.block(1);
  const starting = post('personal', analysis, 409);
  await pause.reached;
  await post('managed', managed, 409);
  await post('creation', creation, 409);
  await post('personal', {...stop, unexpected: true}, 400);
  await post('personal', analysis, 409);
  const stopping = link.block(1);
  const stopped = post('modes', stop, 200);
  await stopping.reached;
  await post('personal', analysis, 409);
  await post('creation', creation, 409);
  await post('managed', managed, 409);
  await post('personal', {action: 'get', roomId: other.roomId}, 200);
  pause.resume();
  stopping.resume();
  assert.deepEqual(await stopped, empty);
  assert.match((await starting).error, /取消/u);
  assert.deepEqual(await post('modes', list, 200), empty);
});

test('整场托管尚在核实时，旧编号或仅有房间号的停止请求不能取消本次启动', {timeout: 12_000}, async t => {
  const {post, link} = await setup(t);
  const pause = link.block(1);
  const starting = post('managed', {action: 'start', roomId, accountIds, model, targetCostFen: 10_000, targetOrders: 100}, 200);
  await pause.reached;
  try {
    const count = link.count();
    for (const input of [stop, {...stop, runId: '101'}]) {
      assert.match((await post('modes', input, 409)).error, /正在切换模式/u);
    }
    assert.equal(link.count(), count);
  } finally { pause.resume(); }
  const {sessions} = await starting;
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].state, 'running');
  assert.ok(sessions[0].runId);
});

test('一场等待核实托管授权时，另一场下播会立即停止分析', {timeout: 12_000}, async t => {
  const {post, link, other, endOther, busyAnalysis} = await setup(t);
  const finish = await busyAnalysis();
  try {
    await post('personal', {...other, durationMinutes: null}, 200);
    const hold = link.block(1);
    const starting = post('managed', managed, 409);
    await hold.reached;
    endOther();
    try {
      const ended = await post('modes', list, 200);
      assert.deepEqual(ended, {...empty, preferences: [analysisPreference(ended, other)]});
    } finally {
      await post('modes', stop, 200);
      hold.resume();
      await starting;
    }
    const {monitor} = await post('personal', {action: 'get', roomId: other.roomId}, 200);
    assert.equal(monitor.state, 'stopped');
    assert.match(monitor.message, /下播/u);
    assert.equal(monitor.expiresAt, null);
    assert.equal(monitor.nextAt, null);
  } finally { await finish(); }
});

test('工作台读取状态发现下播后立即停止分析，无需再次查询中心', {timeout: 12_000}, async t => {
  const {url, post, link, other, endOther, busyAnalysis} = await setup(t);
  const finish = await busyAnalysis();
  try {
    await post('personal', {...other, durationMinutes: null}, 200);
    endOther();
    const state = await fetch(url + '/api/state', {headers: {'X-Orgbravo-Detail': 'summary'}});
    assert.equal(state.status, 200);
    assert.equal((await state.json()).rooms.find(row => row.roomId === other.roomId).status, 'END');
    const before = link.count();
    const ended = await post('modes', list, 200);
    assert.deepEqual(ended, {...empty, preferences: [analysisPreference(ended, other)]});
    assert.equal(link.count(), before);
    const {monitor} = await post('personal', {action: 'get', roomId: other.roomId}, 200);
    assert.equal(monitor.state, 'stopped');
    assert.match(monitor.message, /下播/u);
    assert.equal(monitor.nextAt, null);
  } finally { await finish(); }
});

test('托管已取得授权但尚在复读时可以停整场，精确释放中心授权且未提交平台操作', {timeout: 12_000}, async t => {
  const {post, link, center} = await setup(t);
  const pause = link.block(3);
  const starting = post('managed', managed, 409);
  await pause.reached;
  const lease = center.db.prepare('SELECT leaseId,leaseUntil FROM td_managed_lease WHERE roomId=? AND accountId=?');
  const before = lease.get(roomId, accountId);
  assert.ok(before?.leaseUntil > 0);
  await post('personal', analysis, 409);
  await post('creation', creation, 409);
  const stopped = await post('modes', stop, 200);
  pause.resume();
  await starting;
  assert.deepEqual(stopped, empty);
  assert.deepEqual({...lease.get(roomId, accountId)}, {leaseId: before.leaseId, leaseUntil: null});
  assert.equal(center.db.prepare('SELECT COUNT(*) AS entries FROM td_control_receipt').get().entries, 0);
  assert.deepEqual(await post('managed', {action: 'status'}, 200), {ok: true, sessions: []});
});

test('撤权后不披露隐藏房间，恢复权限后不会自动重启，断开中心仍能停止本机任务', {timeout: 12_000}, async t => {
  const {post, link, busyAnalysis, center, identity, devices} = await setup(t);
  const finish = await busyAnalysis();
  try {
    await post('personal', analysis, 200);
    center.replaceDevices([{...identity, accountIds: [third.accountId]}]);
    assert.deepEqual(await post('modes', list, 200), empty);
    await post('modes', stop, 403);
    center.replaceDevices(devices);
    const {monitor} = await post('personal', {action: 'get', roomId}, 200);
    assert.equal(monitor.state, 'error');
    assert.match(monitor.message, /授权/u);
    assert.equal(monitor.nextAt, null);
  } finally { await finish(); }
  const again = await busyAnalysis();
  await post('personal', analysis, 200);
  await again();
  const before = link.count();
  await center.close();
  assert.match((await post('modes', stop, 502)).error, /本机已停止/u);
  assert.deepEqual(await post('modes', list, 200), empty);
  assert.equal(link.count(), before + 1);
});

test('查询模式时中心明确撤销设备授权会立即停止各场分析，恢复后不自行重启', {timeout: 12_000}, async t => {
  const {post, busyAnalysis, other, center, devices, link} = await setup(t);
  const finish = await busyAnalysis();
  try {
    await post('personal', untilEnd, 200);
    await post('personal', other, 200);
    assert.equal((await post('modes', list, 200)).rooms.length, 2);
    center.replaceDevices([]);
    try {
      await post('modes', list, 401);
    } finally {
      center.replaceDevices(devices);
    }
    const before = link.count();
    assert.deepEqual(await post('modes', list, 200), empty);
    assert.equal(link.count(), before);
    for (const id of [roomId, other.roomId]) {
      const {monitor} = await post('personal', {action: 'get', roomId: id}, 200);
      assert.equal(monitor.state, 'error');
      assert.match(monitor.message, /授权/u);
      assert.equal(monitor.nextAt, null);
    }
  } finally { await finish(); }
});

test('中心未确认释放时重复停止仍提示待核实，同场不可越过保护期重新启动', {timeout: 12_000}, async t => {
  const {post, link, center, advance} = await setup(t);
  const hold = link.block(3);
  const starting = post('managed', managed, 409);
  await hold.reached;
  const release = link.block(1);
  const stopping = post('modes', stop, 409);
  await release.reached;
  release.drop();
  assert.match((await stopping).error, /未确认释放/u);
  hold.resume();
  await starting;
  const count = link.count();
  assert.match((await post('modes', stop, 409)).error, /未确认释放/u);
  await post('personal', analysis, 409);
  await post('creation', creation, 409);
  assert.equal(link.count(), count);
  assert.equal(center.db.prepare('SELECT COUNT(*) AS n FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().n, 1);
  assert.equal(center.db.prepare('SELECT COUNT(*) AS n FROM td_control_receipt').get().n, 0);
  advance(91_000);
  assert.deepEqual(await post('modes', stop, 200), empty);
});

test('提交切回监控后即使原标签断开，本机也会等到中心释放原授权并阻断并发启动', {timeout: 12_000}, async t => {
  const {post, url, link, center} = await setup(t);
  const hold = link.block(3);
  const starting = post('managed', managed, 409);
  await hold.reached;
  const release = link.block(1);
  const caller = new AbortController();
  const stopped = fetch(url + '/api/modes', {method: 'POST', signal: caller.signal, body: JSON.stringify(stop),
    headers: {Origin: url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0'}});
  await release.reached;
  caller.abort();
  await assert.rejects(stopped, {name: 'AbortError'});
  await post('personal', analysis, 409);
  await post('creation', creation, 409);
  release.resume();
  hold.resume();
  await starting;
  assert.equal(center.db.prepare('SELECT leaseUntil FROM td_managed_lease WHERE roomId=?').get(roomId).leaseUntil, null);
  assert.equal(center.db.prepare('SELECT COUNT(*) AS n FROM td_control_receipt').get().n, 0);
  assert.deepEqual(await post('modes', list, 200), empty);
});

test('分析到期立即从活动列表中移除，无需先轮询个人详情', {timeout: 12_000}, async t => {
  const {post, busyAnalysis, advance, link} = await setup(t);
  const finish = await busyAnalysis();
  let preference;
  try {
    await post('personal', analysis, 200);
    const running = await post('modes', list, 200);
    assert.equal(running.rooms.length, 1);
    preference = analysisPreference(running, analysis);
    await post('modes', {action: 'forget', roomId, preferenceId: preference.preferenceId}, 409);
  } finally { await finish(); }
  advance(60_001);
  const before = link.count();
  assert.deepEqual(await post('modes', list, 200), {...empty, preferences: [preference]});
  assert.equal(link.count(), before);
  assert.equal((await post('personal', {action: 'get', roomId}, 200)).monitor.state, 'stopped');
  assert.deepEqual(await post('modes', {action: 'forget', roomId, preferenceId: preference.preferenceId}, 200), empty);
  assert.deepEqual(await post('modes', list, 200), empty);
});

test('单次创建进入本机场次托管，停止立即阻断交给模型和平台，原请求回读及重启后均已停止', {timeout: 15_000}, async t => {
  const center = await startCreationCenter(t, {realTime: true});
  const {roomId, accountId, grant: {edition, templateId, fingerprint}, now, token} = center;
  const link = await relay(center.url);
  const directory = await mkdtemp(join(tmpdir(), 'td-modes-creation-'));
  const config = {directory, port: 0, centerUrl: link.url, token, now};
  let client;
  t.after(async () => {
    await client?.close();
    await link.close();
    await rm(directory, {recursive: true, force: true});
  });
  client = await startClient(config);
  const post = (path, body, status) => request(client.url, path, body, status);
  const scope = {roomId, accountId, edition};
  async function authorize() {
    const {preview} = await post('creation', {action: 'preview', ...scope, templateId, fingerprint, model,
      targetCostFen: 10_000, targetOrders: 100}, 200);
    return {action: 'start', ...scope, requestId: preview.requestId, confirm: true};
  }
  const first = await authorize();
  const check = link.block('summary');
  const starting = post('creation', first, 409);
  await check.reached;
  await post('creation', first, 409);
  await post('personal', {...analysis, roomId, accountIds: [accountId]}, 409);
  await post('managed', {...managed, roomId, accountId}, 409);
  assert.deepEqual(await post('modes', {action: 'stop', roomId}, 200), empty);
  check.resume();
  assert.match((await starting).error, /取消/u);
  await post('creation', first, 409);
  assert.deepEqual((await post('creation', {action: 'list', ...scope}, 200)).rows, []);
  assert.deepEqual(center.rows(), []);
  const {sessions: [previous]} = await post('managed', {action: 'start', roomId, accountIds: [accountId], model,
    targetCostFen: 10_000, targetOrders: 100}, 200);
  const release = {action: 'stop', roomId, runId: previous.runId};
  const released = await post('modes', release, 200);
  const start = await authorize();
  assert.deepEqual(await post('modes', release, 200), released);
  const {requestId} = start;
  const pause = link.block(accountId);
  const started = await post('creation', start, 200);
  assert.equal(started.state, 'running');
  await pause.reached;
  const {rooms} = await post('modes', list, 200);
  assert.deepEqual(rooms, [{roomId, mode: 'managed', source: 'creation', accountIds: [accountId], expiresAt: started.createdAt + 120_000}]);
  await post('modes', release, 409);
  await post('personal', {...analysis, roomId, accountIds: [accountId]}, 409);
  await post('managed', {...managed, roomId, accountId}, 409);
  await post('creation', start, 409);
  assert.deepEqual(await post('modes', {action: 'stop', roomId}, 200), empty);
  pause.resume();
  const status = {action: 'status', ...scope, requestId};
  assert.equal((await post('creation', status, 200)).state, 'stopped');
  await client.close();
  client = await startClient(config);
  assert.equal((await post('creation', status, 200)).state, 'stopped');
  assert.deepEqual(await post('modes', list, 200), empty);
  assert.deepEqual(center.rows(), []);
});
