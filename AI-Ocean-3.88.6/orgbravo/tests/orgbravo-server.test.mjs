import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, createHmac} from 'node:crypto';
import {EventEmitter, once} from 'node:events';
import {chmod, mkdtemp, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {startCenter} from '../src/orgbravo/server.mjs';
import {isAccountList, isCollectionAccountList, maxAccounts, maxCollectionAccounts,
  readServerConfig} from '../src/orgbravo/server-config.mjs';
import {createServerOrders} from '../src/orgbravo/server-orders.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const accountA = '970000000000000001';
const accountB = '970000000000000002';
const outside = '970000000000000003';
const unverified = '970000000000000004';
const roomId = '980000000000000001';
const projectId = '990000000000000001';
const instant = Date.parse('2026-12-12T12:00:00+08:00');
const digest = value => createHash('sha256').update(value).digest('hex');
const cli = fileURLToPath(new URL('../src/orgbravo/server.mjs', import.meta.url));
const spiPath = '/bridge/public/spi/oceanengine/orgbravo/';

function device(id, token, accountIds, expiresAt) {
  return {id, tokenHash: digest(token), accountIds, ...(expiresAt === undefined ? {} : {expiresAt})};
}

async function temp(t) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-server-test-'));
  const cleanup = [];
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });
  return {directory, after: close => cleanup.push(close)};
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function oceanFixture(t, directoryRows) {
  const {directory, after} = await temp(t);
  const calls = [], dispatched = [];
  const started = new EventEmitter();
  const delays = new Map();
  const holds = new Map();
  const detail = {standard: [], marketing: [], tasks: [], materials: [], partial: false};
  let failDirectory = false, extraCost = false;
  let clock = instant;
  let spendFen = 701;
  const bound = new Set([accountA]);
  const rooms = [{roomId, anchorId: '980000000000000002', awemeId: 'test_anchor', name: '合成主播',
    status: 'LIVING', startedAt: instant - 10_000, endedAt: null}];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const args = JSON.parse(Buffer.concat(chunks).toString());
    const kind = req.url.slice(1);
    const call = {kind, args, at: performance.now(), index: Number(req.headers['x-read-index'])};
    calls.push(call);
    if (holds.has(kind)) await holds.get(kind).promise;
    const waitMs = delays.get(kind)?.shift();
    if (waitMs) await delay(waitMs);
    call.sentAt = performance.now();
    if (kind === 'directory' && failDirectory) {
      res.writeHead(503).end();
      return;
    }
    const sources = {
      directory: () => directoryRows ?? [{accountId: accountA, name: '合成账户甲'}, {accountId: accountB, name: '合成账户乙'},
        {accountId: outside, name: '范围外账户'}],
      costs: () => directoryRows ? args[0].map(accountId => ({accountId, spendFen: 0})) :
        [{accountId: accountA, spendFen}, {accountId: accountB, spendFen: 40}, {accountId: outside, spendFen: 9000}]
          .filter(row => args[0].includes(row.accountId) || extraCost && row.accountId === outside),
      awemes: () => bound.has(args[0]) ? [{awemeId: 'test_anchor', name: '合成主播'}] : [],
      rooms: () => bound.has(args[0]) ? rooms : [],
      detail: () => detail,
      controlDetail: () => detail,
      orders: () => ({asOf: clock, partial: false,
        rows: args[0].map(query => ({...query, count: query.name === '合成业务名' ? 2 : null, partial: false}))}),
    };
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(sources[kind]()));
  });
  const url = await listen(server);
  after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  async function sendRead(kind, args, index) {
    const response = await fetch(`${url}/${kind}`, {method: 'POST', body: JSON.stringify(args),
      headers: {'Content-Type': 'application/json', 'X-Read-Index': String(index)}, signal: AbortSignal.timeout(2_000)});
    if (!response.ok) throw new Error('合成数据源暂不可用');
    return response.json();
  }
  function read(kind, ...args) {
    const index = dispatched.length;
    const body = kind === 'detail' ? args.slice(0, 2) : kind === 'controlDetail' ? args.slice(0, 3) : args;
    const task = {index, kind, args, at: performance.now(), done: sendRead(kind, body, index)};
    dispatched.push(task);
    started.emit(kind, task);
    return task.done;
  }
  const ocean = Object.fromEntries(['directory', 'costs', 'awemes', 'rooms', 'detail']
    .map(kind => [kind, (...args) => read(kind, ...args)]));

  return {directory, after, ocean, orders: queries => read('orders', queries), calls, dispatched, started, now: () => clock,
    detail, controlDetail: (...args) => read('controlDetail', ...args),
    hold(kind) {
      const gate = Promise.withResolvers();
      holds.set(kind, gate);
      const release = () => {
        if (holds.get(kind) === gate) holds.delete(kind);
        gate.resolve();
      };
      after(release);
      return release;
    },
    slow(kind, ...durations) { delays.set(kind, durations); },
    advance(ms) { clock += ms; },
    fail() { failDirectory = true; }, recover() { failDirectory = false; },
    includeOutsideCost(value) { extraCost = value; },
    shareRoom() { bound.add(accountB); },
    openRoom(id, startedAt) { Object.assign(rooms[0], {roomId: id, startedAt, reportedSpendFen: 300}); },
    spend(value) { spendFen = value; }};
}

async function api(url, path, token, body, extra = {}) {
  const headers = {...extra.headers};
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] ??= 'application/json';
  return fetch(url + path, {headers, method: body === undefined ? 'GET' : 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(2_000)});
}

async function checkStatus(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  if (status >= 400) assert.match(body.error, /[\p{Script=Han}]/u);
  return body;
}

async function eventually(read, timeout = 3_000) {
  const until = Date.now() + timeout;
  for (;;) {
    const result = await read();
    if (result) return result;
    assert.ok(Date.now() < until, '等待本地集成条件超时');
    await delay(10);
  }
}

function sendRaw(url, path, {method = 'POST', headers, chunks = []}) {
  return new Promise((resolve, reject) => {
    const req = request(url + path, {method, headers, signal: AbortSignal.timeout(2_000)}, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
      res.on('error', reject);
    });
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

async function waitForFirstCollection(app, token) {
  await eventually(async () => {
    const state = await checkStatus(await api(app.url, '/api/state', token), 200);
    return state.accounts[0]?.detailAt === instant && state.rooms[0]?.observedAt === instant;
  });
}

async function closeDuringCollection(app, fixture) {
  const tasks = fixture.dispatched.slice();
  const closingAt = performance.now();
  await app.close();
  const closedAt = performance.now();
  assert.equal(fixture.dispatched.length, tasks.length);
  fixture.advance(120_000);
  await Promise.all(tasks.map(task => task.done));
  assert.equal(fixture.dispatched.length, tasks.length);
  const received = [...fixture.calls].sort((a, b) => a.index - b.index);
  assert.deepEqual(received.map(call => [call.index, call.kind]), tasks.map(task => [task.index, task.kind]));
  for (const call of received) {
    assert.ok(tasks[call.index].at <= closingAt && tasks[call.index].at <= call.at && call.at <= call.sentAt);
  }
  return {closingAt, closedAt, received};
}

test('采集从本轮启动计时，慢轮结束后继续处理刷新，随后按新的启动时刻计时', async t => {
  const accountIds = [accountA, accountB, '970000000000000005', '970000000000000006'];
  const fixture = await oceanFixture(t, accountIds.map(accountId => ({accountId, name: '合成账户' + accountId})));
  const token = 'synthetic-cadence';
  const intervalMs = 400;
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now, intervalMs,
    collectionAccountIds: accountIds,
    devices: [device('cadence', token, accountIds)]});
  fixture.after(app.close);
  await waitForFirstCollection(app, token);
  const before = fixture.calls.length;
  const costs = () => fixture.calls.slice(before).filter(call => call.kind === 'costs');
  fixture.slow('costs', 250, 670, 80);
  for (let index = 0; index < 4; index++) {
    const request = {accountIds: [accountIds[index]]};
    await checkStatus(await api(app.url, '/api/refresh', token, request), 200);
    await checkStatus(await api(app.url, '/api/refresh', token, request), 200);
    await eventually(() => costs()[index]);
  }
  const [first, second, third, fourth] = costs();
  assert.deepEqual(costs().map(call => call.args[0]), accountIds.map(id => [id]));
  const gap = third.at - second.sentAt;
  t.diagnostic('采集间隔毫秒 ' + [second.at - first.at, third.at - second.at, fourth.at - third.at].map(Math.round)
    + '，慢轮完成后等待毫秒 ' + Math.round(gap));
  assert.ok(second.at - first.at >= intervalMs - 50 && second.at - first.at < intervalMs + 180);
  assert.ok(gap >= 0 && gap < 200);
  assert.ok(fourth.at - third.at >= intervalMs - 50 && fourth.at - third.at < intervalMs + 180);
  assert.equal(fixture.calls.filter(call => call.kind === 'directory').length, 1);
});

test('默认一秒轮次在慢明细尚未返回时处理其他刷新，关闭后不再启动', async t => {
  const fixture = await oceanFixture(t);
  const token = 'synthetic-slow-detail';
  fixture.slow('detail', 1_550);
  fixture.slow('rooms', 0, 1_200);
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now,
    collectionAccountIds: [accountA],
    devices: [device('slow', token, [accountA])]});
  fixture.after(app.close);
  const detail = await eventually(() => fixture.calls.find(call => call.kind === 'detail'));
  const refreshRoom = once(fixture.started, 'rooms', {signal: AbortSignal.timeout(3_000)});
  await checkStatus(await api(app.url, '/api/refresh', token, {accountIds: [accountA]}), 200);
  const [room] = await refreshRoom;
  const [first, next] = fixture.dispatched.filter(task => task.kind === 'costs');
  const elapsed = next.at - first.at;
  t.diagnostic('明细在途时两轮消耗查询间隔毫秒 ' + Math.round(elapsed));
  assert.ok(elapsed >= 900 && elapsed < 1_450);
  assert.equal(detail.sentAt, undefined);
  assert.equal(fixture.calls.filter(call => call.kind === 'detail').length, 1);
  assert.equal(fixture.dispatched.length, 7);
  assert.equal(fixture.calls.length, 6);
  const {closingAt, closedAt, received} = await closeDuringCollection(app, fixture);
  const receivedGap = received[next.index].at - received[first.index].at;
  assert.ok(receivedGap >= 900 && receivedGap < 1_450);
  const last = received[room.index];
  assert.ok(room.at <= closingAt && closingAt <= last.at);
  assert.ok(detail.sentAt >= closingAt);
  assert.ok(last.sentAt >= next.at + 1_000);
  assert.equal(received.filter(call => call.kind === 'detail').length, 1);
  t.diagnostic('关闭前启动 7 次、收到 6 次，全部完成 7 次。第二次房间查询从派发到接收耗时毫秒 '
    + (last.at - room.at).toFixed(2) + '，接收与关闭完成的时间差毫秒 ' + (last.at - closedAt).toFixed(2));
});

test('20 毫秒采集空闲时没有额外请求，目录写入连续失败仍受间隔限制，恢复后清除故障', async t => {
  const fixture = await oceanFixture(t);
  const token = 'synthetic-failure';
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now, intervalMs: 20,
    collectionAccountIds: [accountA],
    devices: [device('failure', token, [accountA])]});
  fixture.after(app.close);
  const read = () => api(app.url, '/api/state', token).then(response => checkStatus(response, 200));
  await waitForFirstCollection(app, token);
  const before = fixture.calls.length;
  await delay(120);
  assert.equal(fixture.calls.length, before);
  app.db.exec(`CREATE TEMP TRIGGER reject_directory BEFORE INSERT ON td_center_directory
    BEGIN SELECT RAISE(ABORT, 'synthetic-private-error'); END`);
  const attempts = () => fixture.calls.slice(before).filter(call => call.kind === 'directory');
  for (const elapsed of [61_000, 5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000]) {
    const started = once(fixture.started, 'directory', {signal: AbortSignal.timeout(3_000)});
    fixture.advance(elapsed);
    await started;
    await assert.rejects(app.center.tick(), /synthetic-private-error/u);
  }
  const failures = attempts();
  assert.equal(failures.length, 8);
  assert.ok(failures.at(-1).at - failures[0].at >= (failures.length - 1) * 20 - 10);
  const state = await read();
  assert.equal(state.health.collectorError, '采集任务执行失败');
  assert.doesNotMatch(JSON.stringify(state), /synthetic-private-error/u);
  app.db.exec('DROP TRIGGER reject_directory');
  fixture.advance(300_000);
  await eventually(async () => {
    const {health} = await read();
    return health.directoryAt === fixture.now() && !health.collectorError;
  });
  await closeDuringCollection(app, fixture);
});

test('一小时间隔启动时只采集一轮，业务时间跳变不触发补采，关闭时取消长定时器', async t => {
  const fixture = await oceanFixture(t);
  const token = 'synthetic-hourly';
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now,
    collectionAccountIds: [accountA],
    intervalMs: 3_600_000, devices: [device('hourly', token, [accountA])]});
  fixture.after(app.close);
  await waitForFirstCollection(app, token);
  const before = fixture.calls.length;
  fixture.advance(7_200_000);
  await delay(100);
  assert.equal(fixture.calls.length, before);
  await app.close();
});

test('设备请求、订阅、预演和持久化数据按企业乙授权范围处理', async t => {
  const fixture = await oceanFixture(t);
  const tokenA = 'synthetic-device-a';
  const tokenB = 'synthetic-device-b';
  const devices = [device('a', tokenA, [accountA]), device('b', tokenB, [accountB])];
  const options = {directory: fixture.directory, ocean: fixture.ocean, devices, now: fixture.now, intervalMs: 20,
    collectionAccountIds: [accountA, accountB],
    orders: fixture.orders, orderNames: {test_anchor: '合成业务名'}};
  const start = () => startCenter(options);
  const app = await start();
  fixture.after(() => app.close());
  await eventually(() => fixture.calls.some(call => call.kind === 'costs'));
  const stateA = await eventually(async () => {
    const state = await checkStatus(await api(app.url, '/api/state', tokenA), 200);
    return state.accounts[0]?.costFen === 701 && state.rooms[0]?.orderCount === 2 && state;
  });
  const stateB = await checkStatus(await api(app.url, '/api/state', tokenB), 200);
  assert.equal(stateA.company, 'orgbravo');
  assert.equal(stateA.version, '2.0');
  assert.deepEqual(stateA.controlAccountIds, []);
  assert.deepEqual(stateB.controlAccountIds, []);
  assert.deepEqual(stateA.accounts.map(row => row.accountId), [accountA]);
  assert.deepEqual(stateB.accounts.map(row => row.accountId), [accountB]);
  assert.deepEqual(stateB.rooms, []);
  assert.equal(stateA.rooms[0].name, '合成主播');
  assert.ok(!Object.hasOwn(stateA.rooms[0], 'anchorName'));
  assert.ok(!Object.hasOwn(stateA.accounts[0].awemes[0], 'anchorName'));
  assert.ok(!JSON.stringify(stateA).includes('合成业务名'));
  assert.ok(fixture.calls.filter(call => call.kind === 'orders')
    .every(call => call.args[0].every(row => row.name === '合成业务名')));
  assert.equal(stateA.health.spi.configuredTasks, 0);
  const persisted = app.db.prepare('SELECT accountId FROM td_center_account ORDER BY accountId').all();
  assert.deepEqual(persisted.map(row => row.accountId), [accountA, accountB]);
  assert.ok(fixture.calls.filter(call => call.kind === 'costs').every(call => !call.args[0].includes(outside)));
  assert.equal((await stat(join(fixture.directory, 'orgbravo-v2.sqlite'))).mode & 0o777, 0o600);
  await assert.rejects(start(), {code: 'ERR_SQLITE_ERROR'});

  await checkStatus(await api(app.url, '/api/state'), 401);
  await checkStatus(await api(app.url, '/api/state', 'synthetic-unknown'), 401);
  await checkStatus(await api(app.url, '/api/state', tokenA, undefined, {headers: {'X-Device-ID': 'b'}}), 403);
  await checkStatus(await api(app.url, '/api/state?company=other', tokenA), 404);
  await checkStatus(await api(app.url, '/api/watch', tokenA), 405);
  for (const body of [{accountIds: [accountA], deviceId: 'b'}, {accountIds: [Number(accountA)]},
    {accountIds: [accountA, accountA]}, {accountIds: [accountA], company: 'orgbravo'}]) {
    await checkStatus(await api(app.url, '/api/watch', tokenA, body), 400);
  }
  await checkStatus(await api(app.url, '/api/watch', tokenA, `{"accountIds":["${outside}"],"accountIds":["${accountA}"]}`), 400);
  await checkStatus(await api(app.url, '/api/watch', tokenA, {accountIds: [accountB]}), 403);
  await checkStatus(await api(app.url, '/api/refresh', tokenA, {accountIds: [outside]}), 403);
  await checkStatus(await api(app.url, '/api/refresh', tokenA, {}, {headers: {'Content-Type': 'text/plain'}}), 415);
  await checkStatus(await api(app.url, '/api/refresh', tokenA, ' '.repeat(70_000)), 413);
  assert.equal(await sendRaw(app.url, '/api/refresh', {
    headers: {Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked'},
    chunks: [' '.repeat(35_000), ' '.repeat(35_000)],
  }), 413);
  assert.equal(await sendRaw(app.url, '/api/watch', {
    headers: {Authorization: [`Bearer ${tokenA}`, `Bearer ${tokenB}`], 'Content-Type': 'application/json'},
    chunks: [JSON.stringify({accountIds: [accountA]})],
  }), 401);

  assert.deepEqual(await checkStatus(await api(app.url, '/api/watch', tokenA, {accountIds: [accountA]}), 200), {ok: true});
  assert.deepEqual((await checkStatus(await api(app.url, '/api/state', tokenA), 200)).watch, [accountA]);
  assert.deepEqual((await checkStatus(await api(app.url, '/api/state', tokenB), 200)).watch, []);
  assert.deepEqual(await checkStatus(await api(app.url, '/api/refresh', tokenA, {accountIds: [accountA]}), 200), {ok: true});
  const preview = {action: 'preview', roomId, accountId: accountA, edition: 'standard', id: projectId, enabled: true};
  const plan = await checkStatus(await api(app.url, '/api/control', tokenA, preview), 200);
  assert.equal(plan.executable, false);
  await checkStatus(await api(app.url, '/api/control', tokenA, {...preview, action: 'commit'}), 403);
  await checkStatus(await api(app.url, '/api/control', tokenB, preview), 403);
  await checkStatus(await api(app.url, '/api/control', tokenA, {...preview, deviceId: 'b'}), 400);

  await app.close();
  const restarted = await start();
  fixture.after(() => restarted.close());
  const restored = await eventually(async () => {
    const state = await checkStatus(await api(restarted.url, '/api/state', tokenA), 200);
    return state.asOf !== null && state;
  });
  assert.deepEqual(restored.watch, [accountA]);
  restarted.replaceDevices([devices[1]]);
  await checkStatus(await api(restarted.url, '/api/state', tokenA), 401);
  assert.deepEqual((await checkStatus(await api(restarted.url, '/api/state', tokenB), 200)).accounts.map(row => row.accountId),
    [accountB]);
});

test('成本接口多返回范围外账户时拒绝整批金额，重试后仅展示请求户', async t => {
  const fixture = await oceanFixture(t);
  fixture.includeOutsideCost(true);
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now,
    intervalMs: 3_600_000, collectionAccountIds: [accountA]});
  fixture.after(app.close);
  const costs = () => app.center.snapshot('verification', [accountA, outside]).accounts.map(row => [row.accountId, row.costFen]);
  await app.center.tick();
  assert.deepEqual(costs(), [[accountA, null]]);
  fixture.includeOutsideCost(false);
  fixture.advance(5_000);
  await app.center.tick();
  assert.deepEqual(costs(), [[accountA, 701]]);
  assert.deepEqual(fixture.calls.filter(call => call.kind === 'costs').map(call => call.args[0]), [[accountA], [accountA]]);
});

test('明确的项目名单缺一户时不发布部分目录，也不发起账户采集', async t => {
  const fixture = await oceanFixture(t);
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now,
    intervalMs: 3_600_000, collectionAccountIds: [accountA, unverified]});
  fixture.after(app.close);
  await app.center.tick();
  assert.equal(app.center.health().directoryReady, false);
  assert.deepEqual(app.center.snapshot('verification', [accountA]).accounts, []);
  assert.deepEqual(fixture.calls.map(call => call.kind), ['directory']);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM td_center_account').get().n, 0);
});

test('独立采集白名单在设备到期和撤权后持续工作，设备可见范围取交集', async t => {
  const fixture = await oceanFixture(t);
  const token = 'synthetic-expiring-device';
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now, intervalMs: 20,
    collectionAccountIds: [accountA]});
  fixture.after(() => app.close());
  await eventually(() => app.center.snapshot('verification', [accountA]).accounts[0]?.costFen === 701);
  app.replaceDevices([device('expiry', token, [accountA, accountB, unverified], instant + 100)]);
  await eventually(async () => (await checkStatus(await api(app.url, '/api/state', token), 200)).accounts.length > 0);
  await checkStatus(await api(app.url, '/api/watch', token, {accountIds: [accountB]}), 403);
  await checkStatus(await api(app.url, '/api/watch', token, {accountIds: [unverified]}), 403);
  fixture.advance(120_000);
  await checkStatus(await api(app.url, '/api/state', token), 401);
  app.replaceDevices([]);
  fixture.spend(815);
  const firstCount = fixture.calls.filter(call => call.kind === 'costs').length;
  fixture.advance(120_000);
  await eventually(() => fixture.calls.filter(call => call.kind === 'costs').length > firstCount);
  await eventually(() => app.center.snapshot('verification', [accountA]).accounts[0]?.costFen === 815);
  assert.deepEqual(app.db.prepare('SELECT accountId FROM td_center_account').all().map(row => row.accountId), [accountA]);
  assert.ok(fixture.calls.filter(call => call.kind === 'costs').every(call => call.args[0].join() === accountA));
  const recoveryToken = 'synthetic-new-scope';
  app.replaceDevices([device('recovery', recoveryToken, [accountA, accountB, outside])]);
  const after = await checkStatus(await api(app.url, '/api/state', recoveryToken), 200);
  assert.deepEqual(after.accounts.map(row => row.accountId), [accountA]);
  assert.equal(after.accounts[0].costFen, 815);
});

function collectionIds(n) {
  return Array.from({length: n}, (_, i) => String(98000000000000000000n + BigInt(i)));
}

for (const count of [2000, 4096]) {
  test('中心显式采集 ' + count + ' 户，仍按单设备授权裁剪状态、关注及刷新范围', async t => {
    const ids = collectionIds(count);
    const directory = ids.map(accountId => ({accountId, company: 'orgbravo'}));
    if (count < maxCollectionAccounts) directory.push({accountId: outside, company: 'orgbravo'});
    const f = await oceanFixture(t, directory);
    const first = 'synthetic-first', last = 'synthetic-last';
    const devices = [device('first', first, ids.slice(0, 1024), instant + 60_000),
      device('last', last, [ids.at(-1), outside], instant + 60_000)];
    const path = join(f.directory, 'private.json');
    const config = {directory: join(f.directory, 'db'), port: 12001, intervalMs: 3_600_000, devices,
      collectionAccountIds: ids};
    await writeFile(path, JSON.stringify(config), {mode: 0o600});
    const settings = await readServerConfig(path);
    assert.deepEqual(settings.collectionAccountIds, ids);
    const app = await startCenter({...settings, port: 0, ocean: f.ocean, now: f.now});
    f.after(app.close);
    const batches = () => f.calls.filter(call => call.kind === 'costs').map(call => call.args[0]);
    await app.center.tick();
    for (let i = 0; i < 5 && batches().flat().length < count; i++) await app.center.tick();
    assert.ok(batches().every(batch => batch.length > 0 && batch.length <= 100));
    assert.deepEqual(batches().flat().sort(), ids);
    const accounts = app.db.prepare('SELECT accountId FROM td_center_account ORDER BY accountId').all();
    assert.deepEqual(accounts.map(row => row.accountId), ids);
    const state = token => api(app.url, '/api/state', token, undefined, {headers: {'X-Orgbravo-Detail': 'summary'}});
    const firstView = await checkStatus(await state(first), 200);
    assert.deepEqual(firstView.accounts.map(row => row.accountId), devices[0].accountIds);
    assert.equal(firstView.health.directory.accounts, 1024);
    assert.deepEqual(firstView.controlAccountIds, []);
    const lastView = await checkStatus(await state(last), 200);
    assert.deepEqual(lastView.accounts.map(row => row.accountId), [ids.at(-1)]);
    assert.equal(lastView.health.directory.accounts, 1);
    await checkStatus(await api(app.url, '/api/watch', last, {accountIds: [outside]}), 403);
    await checkStatus(await api(app.url, '/api/refresh', first, {accountIds: [ids.at(-1)]}), 403);
    await checkStatus(await api(app.url, '/api/watch', first, {accountIds: ids.slice(0, 1025)}), 400);
    await checkStatus(await api(app.url, '/api/watch', first, {accountIds: devices[0].accountIds}), 200);
    assert.deepEqual((await checkStatus(await state(last), 200)).watch, []);
  });
}

test('仅采集名单允许四千零九十六户，拒绝超限、重复、空洞和无效编号，配置字节及设备上限不变', async t => {
  const f = await oceanFixture(t);
  const path = join(f.directory, 'private.json');
  const ids = collectionIds(4097);
  const grant = device('scope', 'synthetic-scope', ids.slice(0, 1024), instant + 60_000);
  const base = {directory: join(f.directory, 'db'), port: 12001, devices: [grant], collectionAccountIds: grant.accountIds};
  async function reject(patch, fileError, startError) {
    const config = {...base, ...patch};
    await writeFile(path, JSON.stringify(config), {mode: 0o600});
    await assert.rejects(readServerConfig(path), fileError);
    await assert.rejects(startCenter({...config, port: 0, ocean: f.ocean, now: f.now}), startError);
  }
  assert.equal(maxAccounts, 1024);
  assert.equal(maxCollectionAccounts, 4096);
  assert.equal(isAccountList(ids.slice(0, 1025)), false);
  assert.equal(isCollectionAccountList(['1', '9'.repeat(32)]), true);
  const hole = ids.slice(0, 4096);
  delete hole[2048];
  for (const collectionAccountIds of [ids, hole, null, {}, [null], [1], ['0'], ['01'], ['-1'], ['1.0'], [' 1'],
    ['9'.repeat(33)], [...ids.slice(0, 4095), ids[0]]]) {
    assert.equal(isCollectionAccountList(collectionAccountIds), false);
    await reject({collectionAccountIds}, /配置字段无效/u, /启动参数无效/u);
  }
  const tooMany = ids.slice(0, 1025);
  await reject({devices: [{...grant, accountIds: tooMany}]}, /设备授权配置无效/u, /设备授权配置无效/u);
  await reject({devices: [{...grant, controlAccountIds: tooMany}]},
    /设备调控户须为已授权广告户的子集/u, /设备调控户须为已授权广告户的子集/u);
  const task = {id: '700001', service: 'settings.stdproject.realtime', secret: 'synthetic-spi', accountIds: tooMany};
  await reject({spiTasks: [task]}, /消息任务授权配置无效/u, /消息任务授权配置无效/u);
  const config = JSON.stringify({...base, collectionAccountIds: ids.slice(0, 4096)});
  const exact = config + ' '.repeat(512 * 1024 - Buffer.byteLength(config));
  await writeFile(path, exact, {mode: 0o600});
  assert.equal((await readServerConfig(path)).collectionAccountIds.length, 4096);
  await writeFile(path, exact + ' ', {mode: 0o600});
  await assert.rejects(readServerConfig(path), /配置文件无法读取/u);
  assert.deepEqual(f.calls, []);
});

test('主播展示名仅按设备可见的抖音号补充，显示名称与订单查询姓名独立', async t => {
  const fixture = await oceanFixture(t);
  const token = 'synthetic-visible', hidden = 'synthetic-hidden';
  const devices = [device('visible', token, [accountA]), device('hidden', hidden, [accountB])];
  const anchorLabels = {test_anchor: '一组主播', not_visible: '未授权展示名'};
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now, devices,
    collectionAccountIds: [accountA, accountB],
    orders: fixture.orders, orderNames: {test_anchor: '合成业务名'}, anchorLabels, intervalMs: 60_000});
  fixture.after(app.close);
  anchorLabels.test_anchor = '外部变更';
  await app.center.tick();
  for (const headers of [{}, {'X-Orgbravo-Detail': 'summary'}, {'X-Orgbravo-Detail': accountA}]) {
    const view = await checkStatus(await api(app.url, '/api/state', token, undefined, {headers}), 200);
    assert.equal(view.rooms[0].anchorName, '一组主播');
    assert.equal(view.rooms[0].name, '合成主播');
    assert.equal(view.rooms[0].orderCount, 2);
    assert.equal(view.accounts[0].awemes[0].anchorName, '一组主播');
    assert.equal(view.accounts[0].awemes[0].name, '合成主播');
    assert.doesNotMatch(JSON.stringify(view), /外部变更|未授权展示名|合成业务名|anchorLabels|orderNames/u);
  }
  const limited = await checkStatus(await api(app.url, '/api/state', hidden), 200);
  assert.doesNotMatch(JSON.stringify(limited), /一组主播|未授权展示名|合成业务名|test_anchor/u);
  const queries = fixture.calls.filter(row => row.kind === 'orders').flatMap(row => row.args[0]);
  assert.deepEqual(queries.map(query => query.name), ['合成业务名']);
});

test('业务名单为空时展示名和平台昵称均不用于订单查询', async t => {
  const fixture = await oceanFixture(t);
  const token = 'synthetic-no-mapping';
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now,
    collectionAccountIds: [accountA],
    devices: [device('unmapped', token, [accountA])], orders: fixture.orders, orderNames: {},
    anchorLabels: {test_anchor: '一组主播'}, intervalMs: 60_000});
  fixture.after(app.close);
  await app.center.tick();
  const state = await checkStatus(await api(app.url, '/api/state', token), 200);
  assert.equal(state.health.ordersEnabled, true);
  assert.equal(state.rooms[0].name, '合成主播');
  assert.equal(state.rooms[0].anchorName, '一组主播');
  assert.equal(state.rooms[0].orderCount, null);
  assert.equal(state.rooms[0].ordersAt, null);
  assert.deepEqual(fixture.calls.filter(row => row.kind === 'orders'), []);
});

test('场次趋势按全采集范围记录，授权户不全或被撤销时隐藏，重启后复用原采样', async t => {
  const fixture = await oceanFixture(t);
  fixture.shareRoom();
  const ids = [accountA, accountB], token = 'synthetic-full', limited = 'synthetic-partial';
  const full = device('full', token, ids), single = device('single', limited, [accountA]);
  const options = {directory: fixture.directory, ocean: fixture.ocean, now: fixture.now, collectionAccountIds: ids,
    devices: [full, single], orders: fixture.orders, orderNames: {test_anchor: '合成业务名'}, intervalMs: 60_000};
  const app = await startCenter(options);
  fixture.after(app.close);
  await app.center.tick();
  for (let minute = 1; minute <= 12; minute++) {
    fixture.advance(60_000);
    fixture.spend(701 + 100 * minute);
    await app.center.tick();
  }
  const marker = fixture.calls.length;
  const view = await checkStatus(await api(app.url, '/api/state', token, undefined,
    {headers: {'X-Orgbravo-Detail': 'summary'}}), 200);
  assert.equal(view.health.timelineError, undefined);
  assert.deepEqual(view.rooms[0].accountIds, ids);
  const {trend} = view.rooms[0];
  assert.ok(Array.isArray(trend) && trend.length >= 3);
  assert.deepEqual(trend.map(row => row.at), [...new Set(trend.map(row => row.at))].sort((a, b) => a - b));
  for (const point of trend) {
    assert.deepEqual(Object.keys(point).sort(), ['at', 'orderCount', 'partial', 'sessionSpendFen']);
    assert.equal(point.orderCount, 2);
    assert.equal(typeof point.partial, 'boolean');
  }
  assert.equal(trend.at(-1).sessionSpendFen, 1200);
  assert.equal(trend.at(-1).at, fixture.now());
  assert.equal(app.center.snapshot(full.id, ids).rooms[0].trend, undefined);
  const partial = await checkStatus(await api(app.url, '/api/state', limited), 200);
  assert.deepEqual(partial.rooms[0].accountIds, [accountA]);
  assert.equal(partial.rooms[0].trend, undefined);
  app.replaceDevices([{...full, accountIds: [accountB]}, single]);
  assert.equal((await checkStatus(await api(app.url, '/api/state', token), 200)).rooms[0].trend, undefined);
  assert.equal(fixture.calls.length, marker);
  await app.close();
  const restored = await startCenter(options);
  fixture.after(restored.close);
  await restored.center.tick();
  const after = await checkStatus(await api(restored.url, '/api/state', token), 200);
  assert.deepEqual(after.rooms[0].trend, trend);
});

test('SQLite 趋势记录失败时保留实时快照，恢复写入后继续采样', async t => {
  const fixture = await oceanFixture(t);
  const token = 'synthetic-timeline';
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now, intervalMs: 60_000,
    collectionAccountIds: [accountA],
    devices: [device('trend', token, [accountA])]});
  fixture.after(app.close);
  await app.center.tick();
  app.db.exec(`CREATE TEMP TRIGGER reject_trend BEFORE INSERT ON td_timeline
    BEGIN SELECT RAISE(ABORT, 'synthetic-private-error'); END`);
  fixture.advance(60_000);
  fixture.spend(980);
  await app.center.tick();
  const failed = await checkStatus(await api(app.url, '/api/state', token), 200);
  assert.equal(failed.health.timelineError, '场次趋势暂不可用');
  assert.equal(failed.health.collectorError, undefined);
  assert.equal(failed.rooms[0].trend, undefined);
  assert.equal(failed.accounts[0].costFen, 980);
  assert.doesNotMatch(JSON.stringify(failed), /synthetic-private-error/u);
  app.db.exec('DROP TRIGGER reject_trend');
  fixture.advance(60_000);
  await app.center.tick();
  const recovered = await checkStatus(await api(app.url, '/api/state', token), 200);
  assert.equal(recovered.health.timelineError, undefined);
  assert.equal(recovered.rooms[0].trend.at(-1).at, fixture.now());
});

test('启动、缩户和到期时清除失效订阅，保留其他设备的订阅', async t => {
  const fixture = await oceanFixture(t);
  const shrink = device('shrink', 'synthetic-shrink', [accountA, accountB]);
  const expire = device('expire', 'synthetic-expire', [accountB], instant + 100);
  const retained = device('retained', 'synthetic-retained', [accountB]);
  const options = {directory: fixture.directory, ocean: fixture.ocean, now: fixture.now, intervalMs: 60_000,
    collectionAccountIds: [accountA, accountB]};
  const app = await startCenter({...options, devices: [shrink, expire, retained]});
  fixture.after(() => app.close());
  await app.center.tick();
  await checkStatus(await api(app.url, '/api/watch', 'synthetic-shrink', {accountIds: [accountA, accountB]}), 200);
  await checkStatus(await api(app.url, '/api/watch', 'synthetic-expire', {accountIds: [accountB]}), 200);
  await checkStatus(await api(app.url, '/api/watch', 'synthetic-retained', {accountIds: [accountB]}), 200);
  const watches = (service, grant) => service.db.prepare('SELECT accountId FROM td_center_watch WHERE device=? ORDER BY accountId')
    .all(digest(grant.id)).map(row => row.accountId);
  assert.deepEqual(watches(app, shrink), [accountA, accountB]);
  app.replaceDevices([{...shrink, accountIds: [accountA]}, expire, retained]);
  assert.deepEqual(watches(app, shrink), [accountA]);
  assert.deepEqual(watches(app, expire), [accountB]);

  fixture.advance(100);
  await app.center.tick();
  assert.deepEqual(watches(app, expire), []);
  assert.deepEqual(watches(app, retained), [accountB]);
  await checkStatus(await api(app.url, '/api/state', 'synthetic-expire'), 401);

  await app.close();
  const restarted = await startCenter({...options, devices: [retained]});
  fixture.after(() => restarted.close());
  await restarted.center.tick();
  assert.deepEqual(watches(restarted, shrink), []);
  assert.deepEqual(watches(restarted, retained), [accountB]);
  await checkStatus(await api(restarted.url, '/api/state', 'synthetic-shrink'), 401);
});

test('请求头可返回概要或单户明细，拒绝范围外、重复和无效值', async t => {
  const fixture = await oceanFixture(t);
  const token = 'synthetic-detail-viewer';
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now, intervalMs: 60_000,
    collectionAccountIds: [accountA, accountB],
    devices: [device('detail-view', token, [accountA, accountB]), device('limited-view', 'synthetic-limited', [accountA])]});
  fixture.after(() => app.close());
  await app.center.tick();
  await checkStatus(await api(app.url, '/api/watch', token, {accountIds: [accountA, accountB]}), 200);
  await app.center.tick();
  const fromScope = (value, requestedToken = token) => api(app.url, '/api/state', requestedToken, undefined,
    {headers: {'X-Orgbravo-Detail': value}});
  const marker = fixture.calls.length;
  const full = await checkStatus(await api(app.url, '/api/state', token), 200);
  const summary = await checkStatus(await fromScope('summary'), 200);
  const single = await checkStatus(await fromScope(accountA), 200);
  assert.deepEqual(full.accounts.map(row => row.accountId), [accountA, accountB]);
  for (const [index, row] of full.accounts.entries()) {
    assert.ok(row.detail);
    const overview = summary.accounts[index];
    assert.equal(overview.detail, null);
    assert.equal(overview.detailAt, row.detailAt);
    assert.equal(overview.stale, row.stale);
    assert.equal(overview.detailPartial, false);
    assert.equal(overview.detailOmitted, true);
  }
  assert.deepEqual(single.accounts[0].detail, full.accounts[0].detail);
  assert.equal(single.accounts[1].detail, null);
  assert.equal(single.accounts[1].detailOmitted, true);
  await checkStatus(await fromScope(accountB, 'synthetic-limited'), 403);
  await checkStatus(await fromScope(unverified), 403);
  for (const invalidScope of ['', 'SUMMARY', 'summary, ' + accountA, 'ad-' + accountA, '0' + accountA]) {
    await checkStatus(await fromScope(invalidScope), 400);
  }
  assert.equal(await sendRaw(app.url, '/api/state', {method: 'GET',
    headers: {Authorization: `Bearer ${token}`, 'X-Orgbravo-Detail': ['summary', accountA]}}), 400);
  assert.equal(fixture.calls.length, marker);
});

async function materialFixture(t, shared) {
  const fixture = await oceanFixture(t);
  fixture.detail.partial = true;
  const accounts = [[accountA, 'synthetic-recheck-a']];
  if (shared) {
    fixture.shareRoom();
    accounts.push([accountB, 'synthetic-recheck-b']);
  }
  const devices = accounts.map(([id, token]) => device('recheck-' + id, token, [id],
    shared && id === accountA ? instant + 5_000 : undefined));
  const app = await startCenter({directory: fixture.directory, ocean: fixture.ocean, now: fixture.now,
    collectionAccountIds: accounts.map(([id]) => id),
    intervalMs: 3_600_000, devices});
  fixture.after(app.close);
  await app.center.tick();
  const initial = fixture.dispatched.filter(task => task.kind === 'detail');
  assert.equal(initial.length, accounts.length);
  for (const [id, token] of accounts) {
    assert.deepEqual(initial.find(task => task.args[0] === id).args, [id, '2026-12-12']);
    const state = await checkStatus(await api(app.url, '/api/state', token), 200);
    assert.equal(state.accounts[0].detailPartial, true);
    assert.equal(state.rooms[0].roomId, roomId);
    assert.deepEqual(state.controlAccountIds, []);
  }
  async function refresh() {
    fixture.advance(1_000);
    for (const [id, token] of accounts) {
      await checkStatus(await api(app.url, '/api/refresh', token, {accountIds: [id]}), 200);
    }
    const mark = fixture.calls.length;
    const release = fixture.hold('detail');
    const tick = app.center.tick();
    const received = () => fixture.calls.slice(mark).filter(call => call.kind === 'detail');
    await eventually(() => received().length === accounts.length);
    const claims = accounts.map(([id]) => {
      const call = received().find(row => row.args[0] === id);
      assert.deepEqual(call.args, [id, '2026-12-12']);
      const {args} = fixture.dispatched[call.index];
      assert.equal(args.length, 3);
      assert.equal(typeof args[2], 'function');
      return args[2];
    });
    return {claims, release, tick};
  }
  return {fixture, app, devices, refresh, token: accounts[0][1]};
}

test('素材复查仅限本户明细读取期间，同场一户授权到期后另一户仍可同步领取一次', async t => {
  const {app, fixture, refresh, token} = await materialFixture(t, true);
  await checkStatus(await api(app.url, '/api/refresh', token, {accountIds: [accountA], claimMaterialRecheck: true}), 400);
  const {claims: [first, second], release, tick} = await refresh();
  assert.notEqual(first, second);
  fixture.advance(4_000);
  assert.equal(first(), false);
  assert.equal(second(), true);
  assert.equal(second(), false);
  release();
  await tick;
  await checkStatus(await api(app.url, '/api/state', token), 401);
});

test('素材复查在明细已返回、设备撤权后恢复及中心关闭时均失效', async t => {
  const {app, devices, refresh, token} = await materialFixture(t, false);
  const completed = await refresh();
  completed.release();
  await completed.tick;
  assert.equal(completed.claims[0](), false);
  const revoked = await refresh();
  app.replaceDevices([]);
  await checkStatus(await api(app.url, '/api/state', token), 401);
  app.replaceDevices(devices);
  assert.equal(revoked.claims[0](), false);
  revoked.release();
  await revoked.tick;
  const closing = await refresh();
  const stopped = app.close();
  assert.equal(closing.claims[0](), false);
  closing.release();
  await Promise.all([closing.tick, stopped]);
});

test('素材复查在目录重查期间拒绝跨轮仍在途的旧明细回调', async t => {
  const {fixture, app, refresh} = await materialFixture(t, false);
  const {claims: [claim], release, tick} = await refresh();
  await tick;
  fixture.advance(61_000);
  const resume = fixture.hold('directory');
  const mark = fixture.calls.length;
  const checking = app.center.tick();
  await eventually(() => fixture.calls.slice(mark).some(call => call.kind === 'directory'));
  assert.equal(fixture.calls.findLast(call => call.kind === 'detail').sentAt, undefined);
  assert.equal(claim(), false);
  release();
  resume();
  await checking;
});

for (const independent of [false, true]) {
  test(`调控核对使用${independent ? '独立回读' : '双参明细回退'}时不获素材复查能力`, async t => {
    const fixture = await oceanFixture(t);
    fixture.detail.standard.push({id: projectId, projectId, awemeId: 'test_anchor', enabled: true, bidFen: 37_500});
    const token = 'synthetic-read-check';
    const ocean = independent ? {...fixture.ocean, controlDetail: fixture.controlDetail} : fixture.ocean;
    const app = await startCenter({directory: fixture.directory, now: fixture.now, ocean, intervalMs: 3_600_000,
      collectionAccountIds: [accountA],
      write: createLoopbackWriter({appId: orgbravoAppId, socketPath: join(fixture.directory, 'test.sock'), port: 1, now: fixture.now}),
      devices: [{...device('check', token, [accountA]), controlAccountIds: [accountA]}]});
    fixture.after(app.close);
    await app.center.tick();
    const control = async body => checkStatus(await api(app.url, '/api/control', token, body), 200);
    const target = {accountId: accountA, roomId, edition: 'standard', id: projectId, enabled: false};
    const requestId = '19';
    const ready = await control({action: 'prepare', source: 'manual', requestId, target});
    assert.equal(ready.state, 'prepared');
    fixture.detail.standard[0].enabled = false;
    const mark = fixture.dispatched.length;
    const rejected = await control({action: 'commit', requestId, confirmParentId: null});
    assert.equal(rejected.state, 'failed');
    assert.equal(Object.hasOwn(rejected, 'permitUntil'), false);
    assert.equal(fixture.dispatched.length, mark + 1);
    const {kind, args} = fixture.dispatched[mark];
    assert.equal(kind, independent ? 'controlDetail' : 'detail');
    assert.deepEqual(args.slice(0, 2), [accountA, '2026-12-12']);
    assert.equal(args.length, independent ? 4 : 2);
    if (independent) {
      assert.equal(args[2].accountId, accountA);
      assert.equal(args[2].id, projectId);
      assert.ok(args[3] instanceof AbortSignal);
    }
  });
}

test('签名回调留在 SQLite，冷启动目录失败时重试，账户核验后完成', async t => {
  const fixture = await oceanFixture(t);
  fixture.fail();
  const spiTask = {id: '700001', service: 'settings.stdproject.realtime', secret: 'synthetic-spi-key', accountIds: [accountA]};
  const token = 'synthetic-spi-viewer';
  const options = {directory: fixture.directory, ocean: fixture.ocean, now: fixture.now, intervalMs: 20,
    collectionAccountIds: [accountA], devices: [device('observer', token, [accountA])], spiTasks: [spiTask]};
  const app = await startCenter(options);
  fixture.after(() => app.close());
  const challenge = await fetch(app.url + spiPath + '?event=verify_webhook&challenge=9970001');
  assert.equal(challenge.status, 200);
  assert.equal((await challenge.json()).challenge, 9970001);
  await checkStatus(await api(app.url, spiPath + '?event=verify_webhook&challenge=1&extra=1'), 400);
  const body = JSON.stringify({subscribe_task_id: spiTask.id, service_label: spiTask.service, message_id: 'synthetic-callback',
    app_id: orgbravoAppId, timestamp: String(instant), publish_time: String(instant), nonce: '60001',
    data: {account_type: 'ADVERTISER', account_id: accountA, content: {project_ids: [projectId]}}});
  const signed = createHmac('sha256', spiTask.secret).update(body).digest('hex');
  const response = await api(app.url, spiPath, undefined, body, {headers: {'X-Open-Signature': signed}});
  assert.equal(response.status, 200);
  const row = service => service.db.prepare('SELECT attempts, completed_at FROM orgbravo_spi_inbox WHERE subscribe_id = ?')
    .get(spiTask.id);
  const waiting = await eventually(() => row(app)?.attempts > 0 && row(app));
  assert.equal(waiting.completed_at, null);
  await app.close();

  fixture.advance(120_000);
  const restarted = await startCenter(options);
  fixture.after(() => restarted.close());
  const retried = await eventually(() => row(restarted).attempts > waiting.attempts && row(restarted));
  assert.equal(retried.completed_at, null);
  const health = (await checkStatus(await api(restarted.url, '/api/state', token), 200)).health.spi;
  assert.equal(health.retrying, 1);
  fixture.recover();
  const completed = await eventually(() => {
    const saved = row(restarted);
    if (saved.completed_at !== null) return saved;
    fixture.advance(6_000);
    return null;
  });
  assert.ok(completed.attempts >= 1);
  assert.equal((await checkStatus(await api(restarted.url, '/api/state', token), 200)).health.spi.pending, 0);
});

async function cliRun(...args) {
  const child = spawn(process.execPath, [cli, ...args], {env: {NODE_NO_WARNINGS: '1'}});
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const closed = once(child, 'close');
  return {child, closed, output: () => output};
}

test('生产 CLI 校验私有配置，通过信号重载或撤销授权并正常退出', async t => {
  const {directory, after} = await temp(t);
  const probe = createServer();
  const url = await listen(probe);
  const {port} = new URL(url);
  await new Promise(resolve => probe.close(resolve));
  const configPath = join(directory, 'fixture.json');
  const token = 'synthetic-cli-old';
  const changed = 'synthetic-cli-new';
  const grant = device('cli', token, [], Date.now() + 60_000);
  const example = JSON.parse(await readFile(new URL('../deploy/orgbravo-v2/config.json.example', import.meta.url)));
  const base = {...example, directory: join(directory, 'center'), port: Number(port), devices: [grant],
    collectionAccountIds: [accountA], orderNames: undefined, anchorLabels: {synthetic_anchor: '合成展示名'}};
  const update = config => writeFile(configPath, JSON.stringify(config), {mode: 0o600});
  await update(base);
  const verified = await cliRun('--check-config', configPath);
  assert.deepEqual(await verified.closed, [0, null]);
  assert.match(verified.output(), /配置校验通过/u);

  for (const collectionAccountIds of [undefined, [], [Number(accountA)]]) {
    await update({...base, collectionAccountIds});
    assert.deepEqual(await (await cliRun('--check-config', configPath)).closed, [1, null]);
  }
  for (const anchorLabels of [null, [], {'合 成': '主播'}, {synthetic_anchor: '名称\n'}]) {
    await update({...base, anchorLabels});
    await assert.rejects(readServerConfig(configPath), /映射配置无效/u);
  }
  await update({...base, orderNames: {synthetic_anchor: '合成业务主播'}});
  assert.deepEqual(await (await cliRun('--check-config', configPath)).closed, [0, null]);
  await update({...base, devices: [device('cli', token, [])]});
  assert.deepEqual(await (await cliRun('--check-config', configPath)).closed, [1, null]);
  const controller = {...device('cli', changed, [accountA], Date.now() + 60_000), controlAccountIds: [accountA]};
  for (const controlAccountIds of [null, [Number(accountA)], [accountA, accountA], [outside], ['0' + accountA]]) {
    await update({...base, devices: [{...controller, controlAccountIds}]});
    assert.deepEqual(await (await cliRun('--check-config', configPath)).closed, [1, null]);
  }
  await update({...base, devices: [controller]});
  assert.deepEqual(await (await cliRun('--check-config', configPath)).closed, [0, null]);
  await update({...base, host: '0.0.0.0'});
  assert.deepEqual(await (await cliRun('--check-config', configPath)).closed, [1, null]);
  const orderTokenFile = join(directory, 'orders.token');
  await writeFile(orderTokenFile, 'synthetic-private-order-credential', {mode: 0o600});
  await chmod(orderTokenFile, 0o644);
  assert.equal((await stat(orderTokenFile)).mode & 0o7777, 0o644);
  await update({...base, orderTokenFile});
  assert.deepEqual(await (await cliRun('--check-config', configPath)).closed, [1, null]);
  await chmod(orderTokenFile, 0o400);
  assert.deepEqual(await (await cliRun('--check-config', configPath)).closed, [0, null]);
  await update(base);
  const linked = join(directory, 'symlink.json');
  await symlink(configPath, linked);
  assert.deepEqual(await (await cliRun('--check-config', linked)).closed, [1, null]);
  await chmod(configPath, 0o644);
  assert.deepEqual(await (await cliRun('--check-config', configPath)).closed, [1, null]);
  await chmod(configPath, 0o600);

  const service = await cliRun('--config', configPath);
  after(async () => {
    if (service.child.exitCode === null && service.child.signalCode === null) service.child.kill('SIGTERM');
    await service.closed;
  });
  await eventually(() => service.output().includes('企业乙中心已启动'));
  await checkStatus(await api(url, '/api/state', token), 200);
  await update({...base, devices: [controller]});
  service.child.kill('SIGHUP');
  await eventually(() => service.output().includes('设备授权已重载'));
  await checkStatus(await api(url, '/api/state', token), 401);
  assert.deepEqual((await checkStatus(await api(url, '/api/state', changed), 200)).controlAccountIds, []);
  await checkStatus(await api(url, '/api/control', changed, {action: 'history', accountId: accountA}), 403);
  await update({...base, devices: [{...controller, controlAccountIds: []}]});
  service.child.kill('SIGHUP');
  await eventually(() => service.output().split('设备授权已重载').length === 3);
  await checkStatus(await api(url, '/api/state', changed), 200);
  await update({...base, devices: [controller], anchorLabels: {synthetic_anchor: '另一个展示名'}});
  service.child.kill('SIGHUP');
  const reloadFailure = '企业乙配置重载失败，保留最近有效配置。项目版本改变时须排空后重启';
  await eventually(() => service.output().includes(reloadFailure));
  await checkStatus(await api(url, '/api/state', token), 401);
  assert.deepEqual((await checkStatus(await api(url, '/api/state', changed), 200)).controlAccountIds, []);
  await checkStatus(await api(url, '/api/control', changed, {action: 'history', accountId: accountA}), 403);
  await update({...base, devices: [controller]});
  service.child.kill('SIGHUP');
  await eventually(() => service.output().split('设备授权已重载').length === 4);
  await checkStatus(await api(url, '/api/state', changed), 200);
  await update({...base, unexpected: true});
  service.child.kill('SIGHUP');
  await eventually(() => service.output().split(reloadFailure).length === 3);
  await checkStatus(await api(url, '/api/state', token), 401);
  await checkStatus(await api(url, '/api/state', changed), 200);
  await update({...base, devices: []});
  service.child.kill('SIGHUP');
  await eventually(() => service.output().split('设备授权已重载').length === 5);
  await checkStatus(await api(url, '/api/state', changed), 401);
  service.child.kill('SIGTERM');
  assert.deepEqual(await service.closed, [0, null]);
  assert.ok(!service.output().includes(token) && !service.output().includes(changed));
  assert.doesNotMatch(service.output(), /合成展示名|另一个展示名/u);
});

test('订单主播编号只接受已登记的完整业务姓名，编号与姓名唯一且仅供中心订单查询', async t => {
  const {directory, after} = await temp(t);
  const probe = createServer();
  const url = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const file = join(directory, 'private.json');
  const orderTokenFile = join(directory, 'orders.token');
  const token = 'synthetic-order-device';
  const credential = 'synthetic-local-order-token';
  const id = '98765432101234567890123456789012';
  const orderNames = {synthetic_a: '合成甲', synthetic_b: '合明甲'};
  const orderAnchorIds = {[id]: orderNames.synthetic_a, 7: orderNames.synthetic_b};
  const base = {port: Number(new URL(url).port), directory: join(directory, 'center'), collectionAccountIds: [accountA],
    devices: [device('observer', token, [], Date.now() + 60_000)], orderTokenFile, orderNames, orderAnchorIds};
  const save = patch => writeFile(file, JSON.stringify({...base, ...patch}), {mode: 0o600});
  const privateValues = [token, credential, id, ...Object.values(orderNames), orderTokenFile, 'orderAnchorIds'];
  const ensurePrivate = data => assert.ok(privateValues.every(value => !data.includes(value)));
  await writeFile(orderTokenFile, credential, {mode: 0o400});
  for (const patch of [
    {orderTokenFile: undefined}, {orderNames: undefined}, {orderAnchorIds: []}, {orderAnchorIds: null},
    {orderAnchorIds: {1: '未登记'}}, {orderAnchorIds: {[id]: 7}},
    {orderAnchorIds: {[id]: orderNames.synthetic_a, 7: orderNames.synthetic_a}},
    ...['', '0', '07', '+7', '7.1', '1e2', id + '1', '__proto__'].map(key =>
      ({orderAnchorIds: {[key]: orderNames.synthetic_a}})),
    ...['合*甲', '合＊甲', '合●甲', '合…甲', '合\u200b甲', ' 合成甲', '合成甲\n', '甲'.repeat(121)].map(name =>
      ({orderNames: {synthetic_a: name}, orderAnchorIds: {[id]: name}})),
  ]) {
    await save(patch);
    await assert.rejects(readServerConfig(file), /订单主播/u);
  }
  await save({orderTokenFile: undefined});
  const invalid = await cliRun('--check-config', file);
  assert.deepEqual(await invalid.closed, [1, null]);
  ensurePrivate(invalid.output());
  await save({});
  assert.deepEqual((await readServerConfig(file)).orderAnchorIds, orderAnchorIds);
  const verified = await cliRun('--check-config', file);
  assert.deepEqual(await verified.closed, [0, null]);
  ensurePrivate(verified.output());
  const service = await cliRun('--config', file);
  after(async () => {
    if (service.child.exitCode === null && service.child.signalCode === null) service.child.kill('SIGTERM');
    await service.closed;
  });
  await eventually(() => service.output().includes('企业乙中心已启动'));
  const state = await checkStatus(await api(url, '/api/state', token), 200);
  assert.equal(state.health.ordersEnabled, true);
  ensurePrivate(JSON.stringify(state));
  await save({orderAnchorIds: {[id]: orderNames.synthetic_b, 7: orderNames.synthetic_a}});
  service.child.kill('SIGHUP');
  await eventually(() => service.output().includes('企业乙配置重载失败，保留最近有效配置。项目版本改变时须排空后重启'));
  const retained = await checkStatus(await api(url, '/api/state', token), 200);
  assert.equal(retained.health.ordersEnabled, true);
  ensurePrivate(JSON.stringify(retained));
  await save({devices: []});
  service.child.kill('SIGHUP');
  await eventually(() => service.output().includes('企业乙设备授权已重载'));
  await checkStatus(await api(url, '/api/state', token), 401);
  service.child.kill('SIGTERM');
  assert.deepEqual(await service.closed, [0, null]);
  ensurePrivate(service.output());
});

test('两个主播使用相同脱敏姓名时，按相邻长编号归属本场订单，中心只返回本房汇总', async t => {
  const fixture = await oceanFixture(t);
  const configPath = join(fixture.directory, 'private.json');
  const orderTokenFile = join(fixture.directory, 'orders.token');
  const token = 'synthetic-room-device';
  const first = '8900000000000000001', other = '8900000000000000002', next = '8900000000000000003';
  const orderNames = {test_anchor: '合成甲', synthetic_other: '合明甲'};
  const config = {directory: join(fixture.directory, 'db'), port: 12001, orderTokenFile, orderNames,
    orderAnchorIds: {[first]: orderNames.test_anchor, [other]: orderNames.synthetic_other},
    anchorLabels: {test_anchor: '甲组展示名', synthetic_other: '乙组展示名'},
    collectionAccountIds: [accountA], devices: [device('order-room', token, [accountA], instant + 60_000)]};
  await writeFile(orderTokenFile, 'synthetic-crm-credential', {mode: 0o400});
  const items = [[first, '合*甲'], [other, '合*甲'], [first, orderNames.test_anchor]].map(([id, anchorName], index) => ({
    id: 'sample-' + index, source_system: 'orgbravo_crm', product_sn: 'SN00000001-001', business_status: 0,
    external_user_id: 'synthetic-user', order_no: 'synthetic-order-' + index, order_time: new Date(instant - 2000).toISOString(),
    received_at: new Date(instant - 1000).toISOString(), order_detail: {operation: {anchorId: JSON.rawJSON(id), anchorName}},
  }));
  const requests = [];
  let unavailable = false;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(raw);
    if (unavailable) return res.writeHead(403).end();
    const {page, page_size} = JSON.parse(raw);
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({success: true,
      data: {page, page_size, total: items.length, has_more: false, items}}));
  });
  const origin = await listen(server);
  fixture.after(() => new Promise(resolve => server.close(resolve)));
  let orders, app;
  async function close() {
    try { await app?.close(); } finally { await orders?.close(); }
  }
  fixture.after(close);
  async function open(patch) {
    await close();
    await writeFile(configPath, JSON.stringify({...config, ...patch}), {mode: 0o600});
    const settings = await readServerConfig(configPath);
    const {orderAnchorIds, anchorLabels} = settings;
    orders = createServerOrders({tokenFile: settings.orderTokenFile, now: fixture.now, orderAnchorIds,
      fetchImpl: (endpoint, options) => fetch(origin + new URL(endpoint).pathname, options)});
    app = await startCenter({directory: settings.directory, devices: settings.devices, now: fixture.now,
      collectionAccountIds: settings.collectionAccountIds,
      intervalMs: 60_000, ocean: fixture.ocean, orderNames: settings.orderNames, orderAnchorIds, anchorLabels,
      orders: orders.read, nextOrderScanAt: orders.nextScanAt});
    await app.center.tick();
    const view = await checkStatus(await api(app.url, '/api/state', token), 200);
    const exposed = JSON.stringify([view, requests]);
    for (const value of [first, other, next, ...Object.values(orderNames), config.anchorLabels.synthetic_other,
      'orderAnchorIds', 'orderBinding', 'orderNames', 'synthetic-crm-credential', 'synthetic-user']) {
      assert.ok(!exposed.includes(value));
    }
    assert.ok(!/[a-f0-9]{64}/u.test(exposed));
    return view;
  }
  const view = await open({});
  assert.equal(view.rooms[0].orderCount, 2);
  assert.equal(view.rooms[0].ordersAt, instant);
  assert.equal(view.rooms[0].anchorName, config.anchorLabels.test_anchor);
  assert.deepEqual(view.rooms[0].trend.map(row => row.orderCount), [2]);
  assert.ok(requests.length > 0);
  const initialRequests = requests.length;
  fixture.advance(1_000);
  const same = await open({orderAnchorIds: {[next]: orderNames.synthetic_other, [first]: orderNames.test_anchor},
    anchorLabels: {test_anchor: '公开名称变更'}});
  assert.equal(same.rooms[0].anchorName, '公开名称变更');
  assert.equal(same.rooms[0].ordersAt, instant);
  assert.deepEqual(same.rooms[0].trend, view.rooms[0].trend);
  assert.equal(requests.length, initialRequests);

  const original = items.slice();
  items.splice(0, items.length, {...original[0], order_detail: {operation: {anchorId: JSON.rawJSON(next), anchorName: '合*甲'}}});
  fixture.advance(1_000);
  const changed = await open({orderAnchorIds: {[next]: orderNames.test_anchor, [other]: orderNames.synthetic_other}});
  assert.ok(requests.length > initialRequests);
  assert.equal(changed.rooms[0].orderCount, 1);
  assert.equal(changed.rooms[0].ordersAt, fixture.now());
  assert.deepEqual(changed.rooms[0].trend.map(row => row.orderCount), [1]);

  fixture.advance(1_000);
  const missing = await open({orderAnchorIds: {[other]: orderNames.synthetic_other}});
  assert.equal(missing.rooms[0].orderCount, null);
  assert.equal(missing.rooms[0].partial, true);
  assert.deepEqual(missing.rooms[0].trend.map(row => row.orderCount), [null]);
  const empty = await open({orderAnchorIds: {}});
  assert.equal(empty.rooms[0].orderCount, null);
  assert.deepEqual(empty.rooms[0].trend, missing.rooms[0].trend);

  items.splice(0, items.length, ...original);
  fixture.advance(1_000);
  const byName = await open({orderAnchorIds: undefined});
  assert.equal(byName.rooms[0].orderCount, 1);
  assert.equal(byName.rooms[0].ordersAt, fixture.now());
  assert.deepEqual(byName.rooms[0].trend.map(row => row.orderCount), [1]);
  fixture.advance(1_000);
  const restored = await open({});
  assert.equal(restored.rooms[0].orderCount, 2);
  assert.equal(restored.rooms[0].ordersAt, fixture.now());
  assert.deepEqual(restored.rooms[0].trend, view.rooms[0].trend);
  assert.equal(app.db.prepare('SELECT count(DISTINCT scope) AS n FROM td_timeline').get().n, 4);

  unavailable = true;
  fixture.advance(1_000);
  const denied = await open({orderAnchorIds: {[other]: orderNames.test_anchor}});
  assert.equal(denied.rooms[0].orderCount, null);
  assert.equal(denied.rooms[0].ordersAt, null);
  assert.deepEqual(denied.rooms[0].trend.map(row => row.orderCount), [null]);
});

test('切场立即展示新房间，等待自动扫描期间实单未知，第九轮到窗口边界再读取', async t => {
  const fixture = await oceanFixture(t);
  const tokenFile = join(fixture.directory, 'orders.token');
  await writeFile(tokenFile, 'synthetic-scan-credential', {mode: 0o400});
  const token = 'synthetic-scan-viewer';
  const crmId = '8900000000000000004', name = '合成业务名';
  const orderAnchorIds = {[crmId]: name};
  const scans = [], items = [];
  function payment(id, at) {
    items.unshift({id, source_system: 'orgbravo_crm', product_sn: 'SN00000001-001', business_status: 0,
      external_user_id: 'synthetic-buyer', order_no: 'synthetic-sale-' + id, order_time: new Date(at).toISOString(),
      received_at: new Date(at + 1).toISOString(), order_detail: {operation: {anchorId: crmId, anchorName: '合*名'}}});
  }
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const {page, page_size, received_from, received_to} = JSON.parse(Buffer.concat(chunks));
    const from = Date.parse(received_from), to = Date.parse(received_to);
    scans.push(to - instant);
    const rows = items.filter(item => from <= Date.parse(item.received_at) && Date.parse(item.received_at) < to);
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({success: true,
      data: {page, page_size, total: rows.length, has_more: false, items: rows}}));
  });
  const origin = await listen(server);
  fixture.after(() => new Promise(resolve => server.close(resolve)));
  const orders = createServerOrders({tokenFile, now: fixture.now, orderAnchorIds,
    fetchImpl: (endpoint, options) => fetch(origin + new URL(endpoint).pathname, options)});
  fixture.after(orders.close);
  assert.equal(typeof orders.nextScanAt, 'function');
  fixture.openRoom(roomId, instant - 10_000);
  payment('1', instant - 3_000);
  payment('2', instant - 2_000);
  const options = {directory: join(fixture.directory, 'center'), devices: [device('operator', token, [accountA])],
    collectionAccountIds: [accountA],
    intervalMs: 3_600_000, now: fixture.now, ocean: fixture.ocean, orderNames: {test_anchor: name}, orderAnchorIds,
    orders: orders.read, nextOrderScanAt: orders.nextScanAt};
  await assert.rejects(startCenter({...options, nextOrderScanAt: true}), /启动参数无效/u);
  const app = await startCenter(options);
  fixture.after(app.close);
  let current = roomId;
  async function collect(elapsed, switchRoom, count, asOf) {
    fixture.advance(instant + elapsed - fixture.now());
    if (switchRoom) {
      current = String(BigInt(roomId) + BigInt(elapsed));
      fixture.openRoom(current, fixture.now() - 800);
      payment(String(elapsed), fixture.now() - 500);
      await checkStatus(await api(app.url, '/api/refresh', token, {accountIds: [accountA]}), 200);
    }
    await app.center.tick();
    const state = await checkStatus(await api(app.url, '/api/state', token), 200);
    assert.equal(state.health.throttled, false);
    assert.equal(state.health.directory.retrying, 0);
    assert.equal(state.rooms.length, 1);
    const [room] = state.rooms;
    assert.equal(room.roomId, current);
    assert.equal(room.orderCount, count);
    assert.equal(room.ordersAt, asOf === null ? null : instant + asOf);
    assert.equal(room.partial, count === null);
    const saved = app.db.prepare('SELECT data FROM td_center_account WHERE accountId=?').get(accountA);
    const order = JSON.parse(saved.data).rooms.rows[0].orders;
    if (count === null) assert.equal(order, null);
    else assert.equal(order.failures, 0);
    const json = JSON.stringify(state);
    assert.ok(![crmId, name, 'nextOrderScanAt', 'nextScanAt', 'synthetic-scan-credential'].some(value => json.includes(value)));
  }
  await collect(0, false, 2, 0);
  await collect(20_000, true, null, null);
  await collect(39_999, false, null, null);
  assert.deepEqual(scans, [0]);
  await collect(40_000, false, 1, 40_000);
  await collect(41_000, true, null, null);
  await collect(119_999, false, null, null);
  assert.deepEqual(scans, [0, 40_000]);
  for (const time of [120_000, 200_000, 280_000, 360_000, 440_000, 520_000]) {
    await collect(time, false, 1, time);
  }
  await collect(580_000, true, null, null);
  await assert.rejects(orders.read([{name, from: instant + 579_200, to: null}]), {status: 429});
  await collect(599_999, false, null, null);
  const firstWindow = [0, 40_000, 120_000, 200_000, 280_000, 360_000, 440_000, 520_000];
  assert.deepEqual(scans, firstWindow);
  await collect(600_000, false, 1, 600_000);
  assert.deepEqual(scans, [...firstWindow, 600_000]);
});
