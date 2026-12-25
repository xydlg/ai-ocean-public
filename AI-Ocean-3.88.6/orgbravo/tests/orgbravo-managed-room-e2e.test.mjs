import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer, request} from 'node:http';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {detailRows, recordDetail} from '../src/orgbravo/center-reports.mjs';
import {orderSamples, roomGroups, roomRows, saveOrders} from '../src/orgbravo/center-rooms.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {validatedCostBasis} from '../src/orgbravo/cost-basis.mjs';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {createOceanTransport} from '../src/orgbravo/ocean-transport.mjs';
import {roomPlan} from '../src/orgbravo/room-plan.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {createServerOrders} from '../src/orgbravo/server-orders.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const accountIds = ['999510000000000001', '999510000000000002'];
const otherId = '999510000000000003';
const all = [...accountIds, otherId];
const roomId = '999520000000000001', otherRoomId = '999520000000000002';
const day = '2026-12-15';
const openedAt = Date.parse(day + 'T11:30:00+08:00');
const targets = {targetCostFen: 3050, targetOrders: 75};
const start = {action: 'start', roomId, accountIds, model: 'local-test', ...targets};
const analysis = {action: 'start', roomId, accountIds, model: start.model, durationMinutes: null,
  goal: '目标实单成本 30.50 元/单，目标出单量 75 单。'};
const list = {action: 'list'}, stop = {action: 'stop', roomId};
const monitoring = {ok: true, rooms: []};
const stopReceipt = (roomId, runId) => ({roomId, runId, local: true, leaseReleased: true,
  pending: false, platformPaused: null});

function assertSelected(result, expected, source, selection = {roomId, accountIds}) {
  assert.equal(result.preferences.length, 1);
  const [{preferenceId, selectedAt}] = result.preferences;
  assert.match(preferenceId, /^[1-9]\d{0,31}$/u);
  assert.ok(Number.isSafeInteger(selectedAt) && selectedAt >= openedAt + 1_800_000);
  assert.deepEqual(result, {...expected, preferences: [{...selection, source, scope: 'room', preferenceId, selectedAt,
    mode: source === 'personal' ? 'analysis' : 'managed', startedAt: openedAt}]});
}

function seed(store, at) {
  store.directory(all.map((accountId, i) => ({accountId, name: '离线广告户' + i})), openedAt);
  for (const [i, account] of store.accounts().entries()) {
    const {data, accountId} = account;
    const host = accountId === otherId
      ? {roomId: otherRoomId, anchorId: '999530000000000002', awemeId: 'other_live', name: '另一主播'}
      : {roomId, anchorId: '999530000000000001', awemeId: 'main_live', name: '同场主播'};
    const {awemeId, name} = host;
    const reportedSpendFen = 2400 + i * 1200;
    data.cost = {day, at, checkedAt: at, value: reportedSpendFen};
    data.awemes = {day, at, rows: [{awemeId, name}]};
    data.rooms = {day, at, rows: roomRows([{...host, reportedSpendFen, startedAt: openedAt,
      status: 'LIVING', endedAt: null}], account, at)};
    const ad = {awemeId, enabled: true, shows: 300, clicks: 25, paid: 4, spendFen: reportedSpendFen / 2,
      bidFen: 2000, budgetFen: 80000, status: 'DELIVERY_OK'};
    const projectId = String(11000 + i);
    const detail = detailRows({partial: false,
      standard: [{...ad, id: projectId, projectId}],
      marketing: [{...ad, id: String(12000 + i), projectId: String(13000 + i), parentEnabled: true}],
      tasks: [{...ad, id: String(14000 + i), projectId, rate: 20}], materials: []}, accountId, at);
    data.detail = {day, at, partial: false, ...recordDetail(store, account, day, at, detail)};
    store.save(account, 0);
  }
  const groups = roomGroups(store.accounts(), at);
  const rows = groups.map(({query}) => ({...query, partial: false, count: 3, basis: {through: at, count: 3}}));
  saveOrders(store, groups, {asOf: at, rows, partial: false}, at, groups.map(group => orderSamples(group, at)));
}

async function relay(centerUrl) {
  const host = '127.0.0.1', port = Number(new URL(centerUrl).port);
  let gate;
  const server = createServer((req, res) => {
    const forward = request({host, port, path: req.url, method: req.method, headers: req.headers, agent: false}, async reply => {
      reply.on('error', () => res.destroy());
      if (gate && req.url === '/api/state' && !req.headers['x-orgbravo-detail']) {
        gate.reached.resolve();
        await gate.wait.promise;
        if (res.destroyed) return;
      }
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    forward.on('error', () => res.destroy());
    res.once('close', () => forward.destroy());
    req.pipe(forward);
  });
  server.listen(0, host);
  await once(server, 'listening');
  return {
    url: 'http://' + host + ':' + server.address().port,
    pauseDetails() {
      gate = {reached: Promise.withResolvers(), wait: Promise.withResolvers()};
      return gate.reached.promise;
    },
    async close() {
      gate?.wait.resolve();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-room-')));
  const token = randomUUID();
  const device = {id: 'room-e2e', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: all, controlAccountIds: all};
  const began = Date.now();
  const now = () => openedAt + 1_800_000 + Date.now() - began;
  const transport = {appId: orgbravoAppId, socketPath: join(root, 'offline.sock')};
  const get = createOceanTransport({...transport, root: 'http://127.0.0.1:1/open_api/',
    apiTimeoutMs: 1000, grantTimeoutMs: 1000, maxResponseBytes: 1024 * 1024});
  const write = createLoopbackWriter({...transport, port: 1, now});
  const orders = createServerOrders({tokenFile: join(root, 'orders.token'), now, fetchImpl: fetch});
  const directory = Promise.withResolvers();
  const ocean = {...createOcean({get, collectionAccountIds: all}),
    directory: () => directory.promise.then(store => store.accounts())};
  let center, client, link;
  t.after(async () => {
    try {
      await client?.close();
      await link?.close();
      await center?.close();
      await orders.close();
    } finally {
      await rm(root, {recursive: true, force: true, maxRetries: 3});
    }
  });
  center = await startCenter({directory: join(root, 'center'), devices: [device], collectionAccountIds: all,
    now, ocean, orders: orders.read, write, intervalMs: 3_600_000});
  const store = createCenterStore(center.db);
  directory.resolve(store);
  seed(store, now());
  await center.center.tick();
  link = await relay(center.url);
  client = await startClient({directory: join(root, 'client'), port: 0, now, centerUrl: link.url, token});
  async function post(path, body, status) {
    const response = await fetch(client.url + '/api/' + path, {method: 'POST', redirect: 'error',
      headers: {'Content-Type': 'application/json', 'X-Orgbravo': '2.0', Origin: client.url},
      signal: AbortSignal.timeout(6000), body: JSON.stringify(body)});
    const result = await response.json();
    assert.equal(response.status, status, path + ' ' + body.action + ' ' + JSON.stringify(result));
    return result;
  }
  async function state() {
    const response = await fetch(client.url + '/api/state');
    assert.equal(response.status, 200);
    return response.json();
  }
  const leases = () => center.db.prepare('SELECT * FROM td_safety_room_lease').all();
  const audit = action => center.db.prepare('SELECT accountId FROM td_safety_event WHERE action=? ORDER BY accountId')
    .all(action).map(row => row.accountId);
  const status = async () => (await post('managed', {action: 'status'}, 200)).sessions;
  const restrict = controlAccountIds => center.replaceDevices([{...device, controlAccountIds}]);
  return {post, state, center, store, now, link, leases, audit, status, restrict};
}

test('同场两户的消耗和实单合并核算，分析触发后如实报告本机未登录', {timeout: 12000}, async t => {
  const {post, state, now} = await setup(t);
  const view = await state();
  const {rooms, accounts} = view;
  const room = rooms.find(row => row.roomId === roomId);
  assert.deepEqual(room.accountIds, accountIds);
  assert.deepEqual(validatedCostBasis(room, now()), {firstAt: room.observedAt, through: room.observedAt,
    spendFen: 6000, orderCount: 3, unmatchedSpendFen: 0});
  for (const id of accountIds) {
    const account = accounts.find(row => row.accountId === id);
    assert.equal(account.stale, false);
    for (const kind of ['standard', 'marketing', 'tasks']) assert.equal(account.detail[kind].length, 1);
  }
  const plan = JSON.parse(roomPlan(view, start, now(), []).input);
  assert.deepEqual(plan.广告户.map(row => row.本场消耗分), [2400, 3600]);
  for (const account of plan.广告户) {
    assert.deepEqual(account.当日广告.map(row => row.类型).sort(), ['智擎项目', '标准版单元', '定向溢价任务'].sort());
  }
  const {monitor} = await post('personal', analysis, 200);
  assert.equal(monitor.expiresAt, null);
  let current = monitor;
  while (current.state === 'running') {
    await delay(20, undefined, {signal: t.signal});
    current = (await post('personal', {action: 'get', roomId}, 200)).monitor;
  }
  assert.equal(current.state, 'error');
  assert.match(current.message, /ChatGPT|登录/u);
  assertSelected(await post('modes', list, 200), monitoring, 'personal');
});

test('整场托管拒绝缺户、跨场混户及无效目标，中心不留下部分授权', {timeout: 12000}, async t => {
  const {post, status, leases, audit} = await setup(t);
  for (const accountIds of [[all[0]], all, [all[0], otherId]]) {
    await post('managed', {...start, accountIds}, 409);
  }
  for (const change of [{targetCostFen: 0}, {targetOrders: 2.5}, {accountIds: [all[0], all[0]]}]) {
    await post('managed', {...start, ...change}, 400);
  }
  const {data} = await post('workspace', {domain: 'safety', request: list}, 200);
  assert.deepEqual(data.audit, []);
  assert.deepEqual(await status(), []);
  assert.deepEqual(leases(), []);
  assert.deepEqual(audit('startRoom'), []);
  assert.deepEqual(await post('modes', list, 200), monitoring);
});

async function running(t) {
  const context = await setup(t);
  const {link, post, status, leases, audit} = context;
  const detail = link.pauseDetails();
  const result = await post('managed', start, 200);
  assert.equal(result.ok, true);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].state, 'running');
  await detail;
  const [session] = await status();
  assert.equal(session.roomId, roomId);
  assert.deepEqual(session.accountIds, accountIds);
  assert.equal(session.expiresAt, null);
  assert.equal(session.actions, 0);
  assert.equal(session.state, 'running');
  assert.equal(leases().length, 1);
  const [lease] = leases();
  const {runId} = session;
  assert.match(runId, /^[1-9]\d{0,31}$/u);
  assert.equal(result.sessions[0].runId, runId);
  assert.notEqual(runId, lease.leaseId);
  assert.ok(!JSON.stringify(result).includes(lease.leaseId));
  assert.equal(lease.roomId, roomId);
  assert.equal(lease.targetCostFen, targets.targetCostFen);
  assert.equal(lease.targetOrders, targets.targetOrders);
  assert.deepEqual(JSON.parse(lease.sample).identity.ids, accountIds);
  assert.deepEqual(audit('startRoom'), accountIds);
  assertSelected(await post('modes', list, 200), {ok: true,
    rooms: [{roomId, accountIds, mode: 'managed', source: 'managed', expiresAt: null, runId}]}, 'managed');
  return {...context, runId};
}

test('两项目标启动整场托管，切回监控一次释放全部关联户，旧标签页不能停止新一轮托管', {timeout: 12000}, async t => {
  const {post, status, leases, audit, runId} = await running(t);
  await post('personal', analysis, 409);
  await post('managed', start, 409);
  assert.deepEqual(await post('modes', {...stop, runId}, 200), {...monitoring, stopped: stopReceipt(roomId, runId)});
  assert.deepEqual(leases(), []);
  assert.deepEqual(audit('stopRoom'), accountIds);
  const [stopped] = await status();
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.runId, runId);
  const next = await post('managed', {...start, targetCostFen: 4080, targetOrders: 120}, 200);
  assert.equal(next.sessions.length, 1);
  assert.equal(next.sessions[0].state, 'running');
  const nextId = next.sessions[0].runId;
  assert.notEqual(nextId, runId);
  const current = leases();
  assert.deepEqual(current.map(row => [row.targetCostFen, row.targetOrders]), [[4080, 120]]);
  for (const input of [stop, {...stop, runId}, {...stop, runId: current[0].leaseId}]) {
    assert.match((await post('modes', input, 409)).error, /刷新.*核实/u);
  }
  assert.deepEqual((await status()).map(row => [row.runId, row.state]), [[nextId, 'running']]);
  assert.deepEqual(leases(), current);
  assert.deepEqual(audit('stopRoom'), accountIds);
  assert.deepEqual(await post('modes', {...stop, runId: nextId}, 200), {...monitoring, stopped: stopReceipt(roomId, nextId)});
  assert.deepEqual(leases(), []);
  assert.deepEqual(audit('stopRoom'), [...accountIds, ...accountIds].sort());
});

test('托管期间下播，模式和整场授权自动清理，不能以旧场次再启动', {timeout: 12000}, async t => {
  const {post, store, now, leases, audit, status} = await running(t);
  const endedAt = now();
  for (const account of store.accounts()) {
    if (!accountIds.includes(account.accountId)) continue;
    const {rooms} = account.data;
    rooms.rows = roomRows([{...rooms.rows[0], status: 'END', endedAt}], account, endedAt);
    rooms.at = endedAt;
    store.save(account, 0);
  }
  assertSelected(await post('modes', list, 200), monitoring, 'managed');
  while (leases().length) await delay(20, undefined, {signal: t.signal});
  assert.deepEqual(audit('stopRoom'), accountIds);
  assert.equal((await status())[0].state, 'error');
  assertSelected(await post('modes', stop, 200), monitoring, 'managed');
  assert.match((await post('managed', start, 409)).error, /在播|下播/u);
  assert.deepEqual(audit('startRoom'), accountIds);
});

test('首轮托管未连接模型时整场退出，无调控回执和残留授权', {timeout: 12000}, async t => {
  const {post, leases, audit, status, center} = await setup(t);
  const result = await post('managed', start, 200);
  assert.equal(result.sessions[0].state, 'running');
  let [current] = await status();
  while (current.state === 'running' || leases().length) {
    await delay(20, undefined, {signal: t.signal});
    [current] = await status();
  }
  assert.equal(current.state, 'error');
  assert.match(current.message, /连接|登录|ChatGPT/u);
  assert.equal(current.actions, 0);
  assert.deepEqual(audit('startRoom'), accountIds);
  assert.deepEqual(audit('modelFault'), accountIds);
  assert.deepEqual(audit('stopRoom'), accountIds);
  assertSelected(await post('modes', list, 200), monitoring, 'managed');
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
});

test('两场同时托管，停止一场只释放该场关联户', {timeout: 12000}, async t => {
  const {post, leases, audit, runId} = await running(t);
  const other = {roomId: otherRoomId, accountIds: [otherId]};
  const {sessions} = await post('managed', {...start, ...other}, 200);
  assert.equal(sessions.length, 2);
  assert.ok(sessions.every(row => row.state === 'running' && row.expiresAt === null));
  assert.deepEqual(audit('startRoom'), all);
  const otherRunId = sessions.find(row => row.roomId === otherRoomId).runId;
  assert.notEqual(otherRunId, runId);
  await post('modes', {...stop, roomId: otherRoomId, runId}, 409);
  assert.deepEqual(audit('stopRoom'), []);
  assertSelected(await post('modes', {...stop, runId}, 200), {ok: true,
    rooms: [{...other, mode: 'managed', source: 'managed', expiresAt: null, runId: otherRunId}],
    stopped: stopReceipt(roomId, runId)}, 'managed', other);
  assert.deepEqual(leases().map(row => row.roomId), [otherRoomId]);
  assert.deepEqual(audit('stopRoom'), accountIds);
  assert.deepEqual(await post('modes', {...stop, roomId: otherRoomId, runId: otherRunId}, 200),
    {...monitoring, stopped: stopReceipt(otherRoomId, otherRunId)});
  assert.deepEqual(audit('stopRoom'), all);
  assert.deepEqual(leases(), []);
});

test('撤销一个关联户的调控权限后整场退出，剩余户不能单独续托', {timeout: 12000}, async t => {
  const {post, leases, audit, status, restrict} = await running(t);
  restrict([accountIds[0], otherId]);
  assert.deepEqual(await post('modes', list, 200), monitoring);
  while (leases().length) await delay(20, undefined, {signal: t.signal});
  assert.deepEqual(audit('stopRoom'), accountIds);
  assert.deepEqual(await status(), []);
  assert.deepEqual(await post('modes', stop, 200), monitoring);
  await post('managed', start, 403);
  await post('managed', {...start, accountIds: [accountIds[0]]}, 409);
  assert.deepEqual(audit('startRoom'), accountIds);
  assert.deepEqual(leases(), []);
});

test('首次接管发现某户广告明细过期，自动刷新该户后继续本场，不要求重新确认', {timeout: 20000}, async t => {
  const {post, store, state, link, status, leases, audit} = await setup(t);
  const id = accountIds[1];
  const account = store.accounts().find(row => row.accountId === id);
  const initial = account.data.detail.at;
  account.data.detail.at -= 150_000;
  store.save(account, 0);
  const current = () => store.accounts().find(row => row.accountId === id);
  assert.equal((await state()).accounts.find(row => row.accountId === id).detailAt, initial - 150_000);
  const {sessions: [{runId}]} = await post('managed', start, 200);
  while (!current().pending) {
    assert.equal((await status())[0].state, 'running');
    await delay(30, undefined, {signal: t.signal});
  }
  assert.deepEqual(store.accounts().filter(row => row.pending).map(row => row.accountId), [id]);
  const detail = link.pauseDetails();
  const refreshed = current();
  refreshed.data.detail.at = initial;
  store.save(refreshed, refreshed.pending);
  await detail;
  assert.equal((await status())[0].state, 'running');
  assert.equal(leases().length, 1);
  assert.deepEqual(audit('startRoom'), accountIds);
  assert.deepEqual(await post('modes', {...stop, runId}, 200), {...monitoring, stopped: stopReceipt(roomId, runId)});
  assert.deepEqual(leases(), []);
});
