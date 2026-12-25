import assert from 'node:assert/strict';
import {createHmac, generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {callCenter, centerState} from '../src/orgbravo/client-center.mjs';
import {centerConnection} from '../src/orgbravo/client-config.mjs';
import {createDecisionLog} from '../src/orgbravo/decisions.mjs';
import {createBrowserQueue} from '../src/orgbravo/control-queue.mjs';
import {validatedCostBasis} from '../src/orgbravo/cost-basis.mjs';
import {createDeskOperations, withInspection} from '../src/orgbravo/desk-ops.mjs';
import {runInspectionPage} from '../src/orgbravo/desktop-inspection.mjs';
import {inspectManaged, managedRequest} from '../src/orgbravo/managed-policy.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';

const accountId = '9900000000000000001', roomId = '9900000000000000002', awemeId = 'isolated_42';
const smart = '9900000000000000003', parent = '9900000000000000004', unit = '9900000000000000005';
const task = '9900000000000000006';
const marketing = {roomId, accountId, edition: 'marketing', id: unit, enabled: true};
const standard = {roomId, accountId, edition: 'standard', id: smart, enabled: false};
const rate = {roomId, accountId, edition: 'task', id: task, rate: 25};
const toggle = {roomId, accountId, edition: 'task', id: task, enabled: true};
const prepare = target => ({action: 'prepare', target});
const confirm = (requestId, confirmParentId) => ({action: 'confirm', requestId, confirmParentId});
const history = {action: 'history', accountId};
const grant = {action: 'start', roomId, accountId, model: 'isolated', targetCostFen: 3500, targetOrders: 10,
  maxActions: 1, durationMinutes: 5, targets: [{edition: 'marketing', id: unit, enable: false, pause: true}]};
const rateGrant = {...grant, targets: [{edition: 'task', id: task, rateLimit: {from: 12, to: 15}}]};
const decreaseGrant = {...grant, targets: [{edition: 'task', id: task, rateLimit: {from: 12, to: 10}}]};
const pauseUnit = {...marketing, enabled: false};
const pauseGrant = {...grant, targets: [{edition: 'task', id: task, enable: false, pause: true}]};
const stop = {action: 'stop', roomId, accountId};
const idle = {browser: null, pending: 0, prepared: 0};
const inspection = {roomId, accountId, edition: 'standard', id: smart};
const taskInspection = {roomId, accountId, edition: 'task', id: task};

function initial(at) {
  const detail = {
    standard: [{id: smart, projectId: smart, enabled: true, awemeId, spendFen: 400, paid: 2, bidField: 'cpa_bid', bidFen: 1020,
      budgetMode: 'BUDGET_MODE_DAY', budgetFen: 150000}],
    marketing: [{id: unit, projectId: parent, enabled: false, parentEnabled: false, awemeId, spendFen: 200, paid: 1}],
    tasks: [{id: task, projectId: smart, enabled: false, settingType: 'RATIO', cpaBidRate: 12, deepBidRate: null,
      cpaRateOnly: true, rate: 12, bidFen: 1142, budgetMode: 'BUDGET_MODE_SET', budgetFen: 90000, spendFen: 100, paid: 1}],
    materials: [], partial: false,
  };
  const account = {accountId, awemes: [{awemeId}], detail, detailAt: at, stale: false, costFen: 600, costAt: at};
  const room = {roomId, awemeId, anchorId: '9900000000000000007', accountIds: [accountId], status: 'LIVING',
    endedAt: null, startedAt: at - 30_000, observedAt: at, ordersAt: at, orderCount: 2, sessionSpendFen: 600, partial: false};
  return {company: 'orgbravo', version: '2.0', asOf: at, accounts: [account], rooms: [room], watch: [accountId],
    health: {directoryReady: true, directoryAt: at, throttled: false, ordersEnabled: true}, controlAccountIds: [accountId]};
}

async function lab(t) {
  const directory = mkdtempSync(join(tmpdir(), 'td-desk-ops-'));
  const db = new DatabaseSync(join(directory, 'center.sqlite'));
  const platform = new DatabaseSync(join(directory, 'platform.sqlite'));
  const desks = [], bodies = [], prompts = [], scopes = [], gates = new Map(), drops = new Set(), edits = new Map();
  const errors = [], devices = new Map(), logs = new Set();
  let time = Date.UTC(2026, 5, 30, 17, 30), disconnected = false;
  const now = () => time;
  platform.exec('CREATE TABLE snapshot (value TEXT); CREATE TABLE writes (command TEXT); CREATE TABLE refresh (id TEXT)');
  platform.prepare('INSERT INTO snapshot VALUES (?)').run(JSON.stringify(initial(now())));
  const snapshot = () => JSON.parse(platform.prepare('SELECT value FROM snapshot').get().value);
  function change(edit) {
    const view = snapshot();
    edit(view, view.accounts[0]?.detail, view.rooms[0]);
    platform.prepare('UPDATE snapshot SET value=?').run(JSON.stringify(view));
  }
  const writes = () => platform.prepare('SELECT command FROM writes ORDER BY rowid').all().map(row => JSON.parse(row.command));
  const center = createOperations({db, now, snapshot,
    refresh: (device, ids, selected) => platform.prepare('INSERT INTO refresh VALUES(?)').run(selected[0]),
    controlIdsFor: device => ['desk', 'peer'].includes(device) ? snapshot().controlAccountIds : [],
    readDetail: async id => {
      assert.equal(id, accountId);
      await waitForRelease('detail');
      return snapshot().accounts[0].detail;
    },
    write: ({signal, ...command}) => {
      signal.throwIfAborted();
      const {accountId: id, projectId, edition, layer} = command;
      assert.equal(id, accountId);
      assert.ok(['task', 'marketing', 'standard'].includes(edition));
      assert.equal(['rate', 'enabled', 'budgetFen', 'bidFen'].filter(field => Object.hasOwn(command, field)).length, 1);
      change((_, detail) => {
        const row = detail[edition === 'task' ? 'tasks' : edition].find(item => item.id === command.id);
        assert.equal(row.projectId, projectId);
        if (Object.hasOwn(command, 'budgetFen')) {
          assert.equal(command.budgetMode, row.budgetMode);
          row.budgetFen = command.budgetFen;
        } else if (Object.hasOwn(command, 'bidFen')) {
          assert.equal(command.bidField, row.bidField);
          row.bidFen = command.bidFen;
        } else if (edition === 'marketing' && layer === 'project') row.parentEnabled = command.enabled;
        else if (Object.hasOwn(command, 'rate')) {
          assert.deepEqual(Object.keys(command).sort(), ['accountId', 'edition', 'id', 'layer', 'projectId', 'rate']);
          const project = detail.standard.find(item => item.id === projectId);
          row.cpaBidRate = row.rate = command.rate;
          row.bidFen = project.bidFen * (100 + command.rate) / 100;
          assert.ok(Number.isSafeInteger(row.bidFen));
        } else row.enabled = command.enabled;
      });
      platform.prepare('INSERT INTO writes VALUES(?)').run(JSON.stringify(command));
      if (disconnected) throw new Error('隔离写入连接中断');
      return {ok: true};
    }});

  function hold(action) {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    gates.set(action, {entered, resume});
    return {entered: entered.promise, resume: resume.resolve};
  }

  async function waitForRelease(action) {
    const gate = gates.get(action);
    if (!gate) return;
    gate.entered.resolve();
    await gate.resume.promise;
    if (gates.get(action) === gate) gates.delete(action);
  }

  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : null;
      const device = devices.get(req.headers.authorization);
      if (req.url.startsWith('/api/') && !device) return res.writeHead(401).end();
      let value, action;
      if (req.url === '/api/state') {
        action = 'state';
        scopes.push(req.headers['x-orgbravo-detail']);
        value = snapshot();
        if (req.headers['x-orgbravo-detail'] === 'summary') delete value.accounts[0].detail;
      } else if (req.url === '/api/control') {
        action = body.action;
        bodies.push(body);
        value = await center.dispatch(device, body);
      } else {
        assert.equal(req.url, '/analysis');
        assert.equal('authorization' in req.headers, false);
        action = 'analysis';
        prompts.push(body);
        const rows = JSON.parse(body.input).当日授权对象;
        const row = rows.find(item => item.允许暂停 || item.允许单次调幅);
        const decision = row ? {action: row.允许单次调幅 ? 'adjust' : 'pause', index: row.序号} : {action: 'hold'};
        value = {text: JSON.stringify(decision)};
      }
      await waitForRelease(action);
      if (drops.delete(action)) return res.destroy();
      if (edits.has(action)) {
        edits.get(action)(value);
        edits.delete(action);
      }
      res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(value));
    } catch (error) {
      if (!error.status) errors.push(error);
      res.writeHead(error.status ?? 500).end();
    }
  });

  t.after(async () => {
    for (const gate of gates.values()) gate.resume.resolve();
    for (const desk of desks) await desk.close();
    for (const log of logs) log.close();
    const done = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await done;
    await center.close();
    db.close();
    platform.close();
    rmSync(directory, {recursive: true, force: true});
    assert.deepEqual(errors, []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const connections = new Map(['desk', 'peer'].map(name => [name, centerConnection(origin, randomUUID())]));
  function connect(device, profileId, recordDecision) {
    const connection = connections.get(device);
    devices.set('Bearer ' + connection.token, device);
    const lifetime = new AbortController();
    const readState = (scope, signal) => centerState(connection, signal, scope);
    const send = (body, signal) => {
      assert.equal(Object.hasOwn(body, 'verifyGrowth'), false);
      if (body.target) assert.equal(Object.hasOwn(body.target, 'verifyGrowth'), false);
      return callCenter(connection, '/api/control', body, signal);
    };
    const service = createDeskOperations({now, profileId, lifetime: lifetime.signal, recordDecision, readState, send,
      chat: async ({signal, ...body}) => {
        const result = await fetch(origin + '/analysis', {method: 'POST', redirect: 'error', signal, body: JSON.stringify(body)});
        assert.equal(result.status, 200);
        return result.json();
      }});
    desks.push(service);
    return {service, lifetime, readState, sendToCenter: body => send(body, lifetime.signal),
      operation: body => service.operation(body, new AbortController().signal),
      inspection: body => service.inspection(body, new AbortController().signal),
      managed: body => service.managed(body, new AbortController().signal)};
  }
  function logged() {
    const connection = connections.get('desk');
    const scope = createHmac('sha256', connection.token)
      .update(JSON.stringify(['orgbravo', '2.0', 'decisions', connection.url.href])).digest('hex');
    const file = openPrivateDb(directory, 'decisions.sqlite');
    logs.add(file);
    const log = createDecisionLog({db: file, scope, now});
    const desk = connect('desk', null, log.record);
    return {...desk, decisions: async () => log.read(await centerState(connection, desk.lifetime.signal, 'summary'), roomId),
      denyWrites: () => file.exec('PRAGMA query_only = ON'),
      async close() {
        await desk.service.close();
        file.close();
        logs.delete(file);
      }};
  }
  return {change, now, open: () => connect('desk', null), peer: () => connect('peer', null),
    configured: () => connect('desk', '本机隔离档案'), logged, snapshot, writes, bodies, scopes, prompts, hold, drops, edits,
    delayTaskBid: () => platform.exec(`CREATE TRIGGER price_lag AFTER INSERT ON writes
      BEGIN UPDATE snapshot SET value=json_set(value, '$.accounts[0].detail.tasks[0].bidFen', 1142); END`),
    disconnect: () => { disconnected = true; }, advance: ms => { time += ms; }, actions: () => bodies.map(body => body.action)};
}

test('手工接口严格限定动作和目标字段，拒绝伪造托管来源、许可、重复目标值和非完整 ID', async t => {
  const env = await lab(t);
  const {operation, managed} = env.open();
  const bad = [null, [], {}, {...prepare(marketing), source: 'managed'}, {...prepare(marketing), requestId: '7'},
    {...prepare(marketing), verifyGrowth: true}, prepare({...marketing, verifyGrowth: true}),
    {...confirm('7', null), verifyGrowth: null},
    {action: 'permit', requestId: '2', observed: false}, {action: 'commit', requestId: '2', confirmParentId: null},
    {action: 'preview'}, {action: 'confirm', requestId: '5'}, confirm('01', null), confirm('6', 7),
    {action: 'cancel', requestId: '2', target: marketing}, {action: 'review', requestId: '1'.repeat(33)},
    {...history, source: 'manual'}, {action: 'history', accountId: 3},
    ...[{...marketing, enabled: 'true'}, {...marketing, enabled: null}, {...marketing, edition: 'other'},
      {...marketing, roomId: '0'}, {...marketing, accountId: 123}, {...marketing, id: '12 '},
      {...marketing, budgetFen: 100}, {...marketing, rate: 4}, {...rate, enabled: false}, {...rate, edition: 'standard'},
      {...rate, rate: '8'}, {...rate, rate: 4}, {...rate, rate: 51}, {...rate, rate: 5.1}, {...rate, pricingMode: 'percent'}].map(prepare)];
  for (const body of bad) await assert.rejects(operation(body), {status: 400});
  const leaseId = '87654321098765432109876543210987';
  for (const action of ['claimManaged', 'renewManaged', 'releaseManaged']) {
    const body = {action, accountId, roomId, leaseId};
    if (action === 'claimManaged') Object.assign(body, {maxActions: 1, durationMinutes: 5, targets: grant.targets});
    await assert.rejects(operation(body), {status: 400});
    await assert.rejects(managed(body), {status: 400});
  }
  for (const body of [prepare(marketing), confirm('7', parent), {action: 'review', requestId: '7'},
    {action: 'cancel', requestId: '7'}, history]) {
    await assert.rejects(operation({...body, leaseId}), {status: 400});
  }
  await assert.rejects(operation(prepare({...marketing, leaseId})), {status: 400});
  await assert.rejects(operation({...prepare(marketing), source: 'managed', leaseId}), {status: 400});
  for (const body of [grant, stop, {action: 'status'}]) await assert.rejects(managed({...body, leaseId}), {status: 400});
  await assert.rejects(managed({...grant, targets: [{...grant.targets[0], leaseId}]}), {status: 400});
  assert.deepEqual(await managed({action: 'status'}), {ok: true, sessions: []});
  await assert.rejects(managed({...grant, source: 'managed'}), {status: 400});
  await assert.rejects(managed({...grant, verifyGrowth: true}), {status: 400});
  await assert.rejects(managed({...grant, targets: [{...grant.targets[0], verifyGrowth: null}]}), {status: 400});
  await assert.rejects(managed({...grant, targets: [{...grant.targets[0], rate: 15}]}), {status: 400});
  assert.deepEqual(env.scopes, []);
  assert.deepEqual(env.actions(), []);
  assert.deepEqual(env.writes(), []);
});

test('标准版仅按本机确认的父项目提交一次，回执原值和原目标绑定，重复确认无效', async t => {
  const env = await lab(t);
  const {operation} = env.open();
  const ticket = await operation(prepare(marketing));
  const {requestId} = ticket;
  assert.match(requestId, /^[1-9][0-9]{0,31}$/u);
  assert.equal(ticket.state, 'prepared');
  assert.equal(ticket.route, 'api');
  assert.equal(ticket.previous, false);
  assert.equal(ticket.parentRequired, true);
  assert.equal(ticket.projectId, parent);
  assert.equal(ticket.expiresAt - ticket.createdAt, 90_000);
  assert.deepEqual(env.bodies, [{action: 'prepare', requestId, target: marketing, source: 'manual'}]);
  ticket.target.enabled = false;
  ticket.parentRequired = false;
  await assert.rejects(operation(confirm(requestId, null)), {status: 400});
  await assert.rejects(operation(confirm(requestId, unit)), {status: 400});
  await assert.rejects(operation(prepare(rate)), {status: 409});
  assert.deepEqual(env.scopes, [accountId, 'summary']);
  assert.deepEqual(env.writes(), []);
  const first = operation(confirm(requestId, parent));
  await assert.rejects(operation(confirm(requestId, parent)), {status: 409});
  const result = await first;
  assert.equal(result.state, 'verified');
  assert.deepEqual(result.target, marketing);
  assert.deepEqual(env.bodies[1], {action: 'commit', requestId, confirmParentId: parent});
  assert.deepEqual(env.scopes, [accountId, 'summary', accountId]);
  assert.deepEqual(env.writes(), ['promotion', 'project'].map(layer => ({
    accountId, id: unit, projectId: parent, edition: 'marketing', enabled: true, layer})));
  await assert.rejects(operation(confirm(requestId, parent)), {status: 409});
  const unchanged = await operation(prepare(marketing));
  assert.equal(unchanged.state, 'unchanged');
  assert.notEqual(unchanged.requestId, requestId);
  await assert.rejects(operation(confirm(unchanged.requestId, null)), {status: 409});
  assert.deepEqual((await operation(history)).rows, [unchanged, result]);
  assert.deepEqual(env.actions(), ['prepare', 'commit', 'prepare', 'history']);
});

test('定向溢价只修改已核实百分比模式的原任务，启停与比例分开确认', async t => {
  const env = await lab(t);
  const {operation} = env.open();
  env.change((_, detail) => { detail.tasks[0].settingType = 'BID'; });
  await assert.rejects(operation(prepare(rate)), {status: 409});
  env.change((_, detail) => { detail.tasks[0].settingType = 'RATIO'; });
  await assert.rejects(operation(prepare({...rate, rate: 17})), {status: 409});
  env.change((_, detail) => { detail.tasks[0].bidFen++; });
  await assert.rejects(operation(prepare(rate)), {status: 409});
  env.change((_, detail) => { detail.tasks[0].bidFen--; });
  assert.deepEqual(env.actions(), []);
  const original = env.snapshot().accounts[0].detail.tasks[0];
  const ticket = await operation(prepare(rate));
  assert.equal(ticket.previous, 12);
  assert.equal(ticket.parentRequired, false);
  await assert.rejects(operation(confirm(ticket.requestId, smart)), {status: 400});
  assert.equal((await operation(confirm(ticket.requestId, null))).state, 'verified');
  assert.deepEqual(env.snapshot().accounts[0].detail.tasks[0], {...original, cpaBidRate: 25, rate: 25, bidFen: 1275});
  const next = await operation(prepare(toggle));
  assert.equal(next.previous, false);
  assert.equal((await operation(confirm(next.requestId, null))).state, 'verified');
  assert.deepEqual(env.writes(), [{rate: 25}, {enabled: true}].map(change => ({
    accountId, id: task, projectId: smart, edition: 'task', layer: 'task', ...change})));
  assert.deepEqual(env.snapshot().accounts[0].detail.tasks[0], {...original, cpaBidRate: 25, rate: 25, bidFen: 1275, enabled: true});
  assert.equal(env.snapshot().accounts[0].detail.standard[0].bidFen, 1020);
});

test('同户预留与取消互斥，已取消、已过期和重启前的授权均无法确认', async t => {
  const env = await lab(t);
  const first = env.open();
  assert.deepEqual(first.service.stats(), idle);
  const gate = env.hold('prepare');
  const opening = first.operation(prepare(standard));
  await gate.entered;
  assert.deepEqual(first.service.stats(), idle);
  await assert.rejects(first.operation(prepare(toggle)), {status: 409});
  gate.resume();
  const ticket = await opening;
  assert.equal(ticket.route, 'api');
  assert.equal(ticket.projectId, smart);
  assert.equal(ticket.previous, true);
  assert.deepEqual(first.service.stats(), {...idle, prepared: 1});
  await first.service.close();
  const {operation, service} = env.open();
  assert.deepEqual(await operation(history), {ok: true, rows: [ticket]});
  assert.deepEqual(service.stats(), idle);
  assert.deepEqual(await operation({action: 'review', requestId: ticket.requestId}), ticket);
  await assert.rejects(operation(confirm(ticket.requestId, null)), {status: 409});
  const cancelled = await operation({action: 'cancel', requestId: ticket.requestId});
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.requestId, ticket.requestId);
  const {requestId} = await operation(prepare(toggle));
  assert.deepEqual(service.stats(), {...idle, prepared: 1});
  env.advance(90_000);
  assert.deepEqual(service.stats(), idle);
  await assert.rejects(operation(confirm(requestId, null)), {status: 409});
  assert.equal((await operation({action: 'review', requestId})).state, 'expired');
  assert.deepEqual(env.actions(), ['prepare', 'history', 'review', 'cancel', 'prepare', 'review']);
  assert.deepEqual(env.writes(), []);
});

test('确认期间取消原请求会终止本机核验，中心仅撤回未提交授权', async t => {
  const env = await lab(t);
  const {operation, service} = env.open();
  const {requestId} = await operation(prepare(toggle));
  const gate = env.hold('state');
  const confirming = assert.rejects(operation(confirm(requestId, null)), {status: 409});
  await gate.entered;
  assert.deepEqual(service.stats(), idle);
  const result = await operation({action: 'cancel', requestId});
  gate.resume();
  await confirming;
  assert.equal(result.state, 'cancelled');
  assert.deepEqual(service.stats(), idle);
  await assert.rejects(operation(confirm(requestId, null)), {status: 409});
  assert.deepEqual(env.actions(), ['prepare', 'cancel']);
  assert.deepEqual(env.writes(), []);
});

test('演示、控制权缺失和下播禁止预留，提交前核对原场次与授权', async t => {
  const env = await lab(t);
  const {operation} = env.open();
  env.change(view => { view.demo = true; });
  await assert.rejects(operation(prepare(standard)), {status: 403});
  env.change(view => { delete view.demo; view.controlAccountIds = []; });
  await assert.rejects(operation(prepare(standard)), {status: 403});
  env.change((view, _, room) => { view.controlAccountIds = [accountId]; room.status = 'END'; });
  await assert.rejects(operation(prepare(standard)), {status: 409});
  assert.deepEqual(env.actions(), []);
  env.change((view, _, room) => { room.status = 'LIVING'; });
  const old = await operation(prepare(standard));
  env.change((_, detail, room) => { room.startedAt++; });
  await assert.rejects(operation(confirm(old.requestId, null)), {status: 409});
  assert.equal((await operation(history)).rows[0].state, 'cancelled');
  const changed = await operation(prepare(standard));
  env.change((_, detail) => { detail.standard[0].enabled = false; });
  await assert.rejects(operation(confirm(changed.requestId, null)), {status: 409});
  const grant = await operation(prepare(marketing));
  env.change(view => { view.controlAccountIds = []; });
  await assert.rejects(operation(confirm(grant.requestId, parent)), {status: 403});
  await assert.rejects(operation(history), {status: 403});
  await assert.rejects(operation(confirm(grant.requestId, parent)), {status: 409});
  assert.deepEqual(env.actions(), ['prepare', 'cancel', 'history', 'prepare', 'cancel', 'prepare', 'cancel', 'history']);
  assert.deepEqual(env.writes(), []);
});

test('按场托管管理员不能新发或确认旧手工请求，保留托管、历史和原号复核', async t => {
  const env = await lab(t);
  const desk = env.open();
  const {operation, service} = desk;
  for (const target of [toggle, standard]) {
    env.change(view => { delete view.health.managedOnly; });
    const {requestId} = await operation(prepare(target));
    env.change(view => { view.health.managedOnly = true; });
    await assert.rejects(operation(confirm(requestId, null)), {status: 403});
    await assert.rejects(operation(confirm(requestId, null)), {status: 409});
    assert.deepEqual(service.stats(), idle);
    assert.equal((await operation({action: 'review', requestId})).state, 'cancelled');
  }
  for (const target of [standard, marketing, toggle, rate]) {
    await assert.rejects(operation(prepare(target)), {status: 403});
  }
  assert.deepEqual(env.actions(), ['prepare', 'cancel', 'review', 'prepare', 'cancel', 'review']);
  assert.deepEqual(env.writes(), []);
  runningUnit(env);
  await desk.managed(grant);
  assert.equal((await settled(env, desk)).actions, 1);
  assert.equal(env.writes().length, 1);
  const rows = (await operation(history)).rows;
  assert.deepEqual(rows.map(row => [row.source, row.state]),
    [['managed', 'verified'], ['manual', 'cancelled'], ['manual', 'cancelled']]);
});

test('智擎项目预留时已改为按场托管，确认前拒绝执行，不启动浏览器', {timeout: 5000}, async t => {
  const env = await lab(t);
  const {operation, service} = env.configured();
  emptyBrowser(t);
  const gate = env.hold('prepare');
  const prepared = operation(prepare(standard));
  await gate.entered;
  env.change(view => { view.health.managedOnly = true; });
  gate.resume();
  const {requestId} = await prepared;
  await assert.rejects(operation(confirm(requestId, null)), {status: 403});
  assert.deepEqual(env.scopes, [accountId, accountId]);
  assert.deepEqual(env.actions(), ['prepare', 'cancel']);
  assert.deepEqual(env.writes(), []);
  assert.deepEqual(service.stats(), idle);
});

test('中心独立核验期间撤权，新预留优先返回 403，恢复权限后原未决请求仍阻断新预留', {timeout: 5000}, async t => {
  const env = await lab(t);
  const {operation, service} = env.open();
  const {requestId} = await operation(prepare(toggle));
  const gate = env.hold('detail');
  const attempted = assert.rejects(operation(confirm(requestId, null)), {status: 403});
  await gate.entered;
  env.change(view => { view.controlAccountIds = []; });
  gate.resume();
  await attempted;
  assert.deepEqual(service.stats(), {...idle, pending: 1});
  await assert.rejects(operation(prepare(toggle)), {status: 403});
  await assert.rejects(operation({action: 'review', requestId}), {status: 403});
  assert.deepEqual(env.actions(), ['prepare', 'commit', 'review']);
  env.change(view => { view.controlAccountIds = [accountId]; });
  await assert.rejects(operation(prepare(toggle)), {status: 409, message: /未决回执/u});
  assert.equal((await operation({action: 'review', requestId})).state, 'cancelled');
  assert.deepEqual(service.stats(), idle);
  assert.deepEqual(env.actions(), ['prepare', 'commit', 'review', 'review']);
  assert.deepEqual(env.scopes, [accountId, accountId, 'summary', 'summary']);
  assert.deepEqual(env.writes(), []);
});

test('原请求已进入提交阶段时禁止取消或重发，连接丢失后仅按原请求复核', async t => {
  const env = await lab(t);
  const {operation} = env.open();
  const {requestId} = await operation(prepare(toggle));
  const gate = env.hold('commit');
  env.drops.add('commit');
  const pending = operation(confirm(requestId, null));
  await gate.entered;
  assert.equal((await operation(history)).rows[0].state, 'verified');
  await assert.rejects(operation({action: 'cancel', requestId}), {status: 409});
  await assert.rejects(operation(confirm(requestId, null)), {status: 409});
  gate.resume();
  const receipt = await pending;
  assert.equal(receipt.state, 'verified');
  assert.equal(receipt.requestId, requestId);
  assert.deepEqual(env.bodies.slice(1), [{action: 'commit', requestId, confirmParentId: null}, history, {action: 'review', requestId}]);
  assert.equal(env.writes().length, 1);
  await assert.rejects(operation(confirm(requestId, null)), {status: 409});
});

test('写入回包中断保留未决记录，关闭后重开只读复核，不继续连带开启父项目', async t => {
  const env = await lab(t);
  const first = env.open();
  const {requestId} = await first.operation(prepare(marketing));
  env.disconnect();
  const receipt = await first.operation(confirm(requestId, parent));
  assert.equal(receipt.state, 'pending');
  assert.deepEqual(first.service.stats(), {...idle, pending: 1});
  await assert.rejects(first.operation(confirm(requestId, parent)), {status: 409});
  await first.service.close();
  const {operation, service} = env.open();
  assert.deepEqual(service.stats(), idle);
  const saved = await operation(history);
  assert.deepEqual(saved.rows, [receipt]);
  assert.deepEqual(service.stats(), {...idle, pending: 1});
  await assert.rejects(operation(confirm(requestId, parent)), {status: 409});
  const result = await operation({action: 'review', requestId});
  assert.equal(result.state, 'partial');
  assert.deepEqual(service.stats(), idle);
  assert.equal(result.requestId, requestId);
  assert.deepEqual(env.actions(), ['prepare', 'commit', 'history', 'review']);
  assert.deepEqual(env.writes(), [{accountId, edition: 'marketing', projectId: parent, id: unit, layer: 'promotion', enabled: true}]);
  assert.equal(env.snapshot().accounts[0].detail.marketing[0].parentEnabled, false);
});

test('提交和复核响应均丢失时返回待核请求号，后续人工复核不重发', async t => {
  const env = await lab(t);
  const {operation} = env.open();
  const {requestId} = await operation(prepare(rate));
  env.drops.add('commit');
  env.drops.add('review');
  const receipt = await operation(confirm(requestId, null));
  assert.equal(receipt.state, 'pending');
  assert.equal(receipt.requestId, requestId);
  await assert.rejects(operation(confirm(requestId, null)), {status: 409});
  await assert.rejects(operation({action: 'cancel', requestId}), {status: 409});
  await assert.rejects(operation(prepare(toggle)), {status: 409});
  env.edits.set('review', row => { row.target.rate++; });
  await assert.rejects(operation({action: 'review', requestId}), {status: 502});
  await assert.rejects(operation(prepare(toggle)), {status: 409});
  const result = await operation({action: 'review', requestId});
  assert.equal(result.state, 'verified');
  assert.equal(result.previous, 12);
  assert.deepEqual(env.actions(), ['prepare', 'commit', 'review', 'review', 'review']);
  const next = await operation(prepare(toggle));
  assert.equal(next.state, 'prepared');
  assert.equal((await operation({action: 'cancel', requestId: next.requestId})).state, 'cancelled');
  assert.equal(env.writes().length, 1);
});

test('提交后网页连接中断，本机保留待核计数，原请求核实前禁止再提交', {timeout: 5000}, async t => {
  const env = await lab(t);
  const {service, operation} = env.open();
  const {requestId} = await operation(prepare(toggle));
  const caller = new AbortController();
  const gate = env.hold('commit');
  const interrupted = assert.rejects(service.operation(confirm(requestId, null), caller.signal), {name: 'AbortError'});
  await gate.entered;
  caller.abort();
  await interrupted;
  gate.resume();
  assert.deepEqual(service.stats(), {...idle, pending: 1});
  await assert.rejects(operation(prepare(rate)), {status: 409});
  assert.equal((await operation({action: 'review', requestId})).state, 'verified');
  assert.deepEqual(service.stats(), idle);
  assert.deepEqual(env.actions(), ['prepare', 'commit', 'review']);
  assert.equal(env.writes().length, 1);
});

test('不符的预留回执不授予确认权，跨户和重复历史记录被拒绝', async t => {
  const env = await lab(t);
  const {operation} = env.open();
  for (const change of [
    row => { row.source = 'managed'; },
    row => { row.target.id = smart; },
    row => { row.projectId = unit; },
    row => { row.route = 'browser'; },
    row => { row.expiresAt++; },
    row => { row.previous = true; },
    row => { row.requestId = '74'; },
  ]) {
    env.edits.set('prepare', change);
    await assert.rejects(operation(prepare(marketing)), {status: 502});
    const {requestId} = env.bodies.at(-1);
    await assert.rejects(operation(confirm(requestId, parent)), {status: 409});
    assert.equal((await operation({action: 'cancel', requestId})).state, 'cancelled');
  }
  env.edits.set('history', page => { page.rows[0].target.accountId = '3'; });
  await assert.rejects(operation(history), {status: 502});
  env.edits.set('history', page => { page.rows.push(page.rows[0]); });
  await assert.rejects(operation(history), {status: 502});
  assert.deepEqual(env.writes(), []);
});

test('中断确认或关闭本机服务后不补发，原预留只供查询与取消', async t => {
  const env = await lab(t);
  const {operation, service, lifetime} = env.open();
  const {requestId} = await operation(prepare(rate));
  const gate = env.hold('state');
  const confirming = assert.rejects(operation(confirm(requestId, null)), {status: 409});
  await gate.entered;
  lifetime.abort();
  await Promise.all([service.close(), service.close(), confirming]);
  gate.resume();
  await assert.rejects(operation(prepare(standard)), {status: 503});
  const next = env.open();
  assert.equal((await next.operation(history)).rows[0].state, 'prepared');
  await assert.rejects(next.operation(confirm(requestId, null)), {status: 409});
  assert.equal((await next.operation({action: 'cancel', requestId})).state, 'cancelled');
  assert.deepEqual(env.actions(), ['prepare', 'history', 'cancel']);
});

function runningUnit(env) {
  env.change((_, detail) => { Object.assign(detail.marketing[0], {enabled: true, parentEnabled: true}); });
}

function reportSession(view, at, spendFen, orderCount) {
  const [account] = view.accounts;
  const [room] = view.rooms;
  assert.deepEqual(room.accountIds, [account.accountId]);
  assert.equal(account.detail.standard[0].spendFen + account.detail.marketing[0].spendFen, spendFen);
  view.asOf = at;
  Object.assign(account, {costFen: spendFen, costAt: at, detailAt: at});
  Object.assign(room, {observedAt: at, ordersAt: at, sessionSpendFen: spendFen, orderCount,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    spendByAccount: [{accountId: account.accountId, at, fen: spendFen}],
    costBasis: {firstAt: at, through: at, spendFen, orderCount, unmatchedSpendFen: 0}});
  assert.deepEqual(validatedCostBasis(room, at), room.costBasis);
}

function runningTask(env) {
  env.change((view, detail) => {
    Object.assign(detail.tasks[0], {enabled: true, status: 'ADJUSTING', reasons: ['ENABLE'], budgetMode: 'BUDGET_MODE_SET'});
    reportSession(view, env.now(), 600, 2);
  });
}

function inspectIncrease(view, at, request) {
  const {action, model, targetCostFen, targetOrders} = request;
  const {growth} = managedRequest({action, model, roomId, accountIds: [accountId], targetCostFen, targetOrders,
    growth: {policyVersion: 'ab'.repeat(32), settingsVersion: 'cd'.repeat(32), mode: 'manual', allowEnable: false,
      allowRate: true, allowBid: false, expiresAt: at + 90_000, maxRoomSpendFen: 200000, maxAccountRiskFen: 180000,
      maxIncreaseFen: 100, maxRoomIncreaseFen: 1000, maxAccountIncreaseFen: 500}});
  return inspectManaged(view, {...request, durationMinutes: 2, roomLeaseId: '92301', growth}, at);
}

async function settled(env, desk) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const [session] = (await desk.managed({action: 'status'})).sessions;
    const actions = env.actions();
    if (session.state !== 'running' && actions.lastIndexOf('releaseManaged') > actions.lastIndexOf('claimManaged')) return session;
    await delay(10);
  }
  assert.fail('等待本机停止托管并释放中心授权超时');
}

async function runGrowth(env, desk, target, {before, after}) {
  const {edition, id} = target;
  const adjusting = Object.hasOwn(target, 'rate');
  const request = adjusting ? decreaseGrant : {...grant, targets: [{edition, id, enable: false, pause: true}]};
  if (adjusting || edition === 'task') runningTask(env);
  else env.change((view, detail) => {
    if (edition === 'standard') detail.standard[0].enabled = true;
    if (edition === 'marketing') Object.assign(detail.marketing[0], {enabled: true, parentEnabled: true, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 90000});
    reportSession(view, env.now(), 600, 2);
  });
  env.edits.set('analysis', result => {
    const [row] = JSON.parse(env.prompts[0].input).当日授权对象;
    assert.equal(adjusting ? row.允许单次调幅 : row.允许暂停, true);
    result.text = JSON.stringify({action: adjusting ? 'adjust' : 'pause', index: 1});
    // 回环服务先读取原快照或完成中心预留，再更新独立数据库，保留在途回包原值。
    if (before) env.edits.set('state', before);
    if (after) env.edits.set('prepare', after);
  });
  const start = await desk.managed(request);
  assert.equal(start.sessions[0].state, 'running');
  const result = await settled(env, desk);
  assert.equal(env.edits.size, 0);
  assert.equal(env.prompts.length, 1);
  return result;
}

function refreshGrowth(env, spendFen, orderCount) {
  env.advance(1000);
  env.change((view, detail) => {
    detail.standard[0].spendFen = spendFen - detail.marketing[0].spendFen;
    reportSession(view, env.now(), spendFen, orderCount);
  });
}

async function stoppedGrowth(env, desk, target, reserved, result) {
  assert.deepEqual(env.writes(), []);
  assert.deepEqual(desk.service.stats(), idle);
  assert.equal(result.state, 'error');
  assert.equal(result.actions, 1);
  assert.deepEqual(env.scopes, Array(reserved ? 5 : 4).fill(accountId));
  assert.deepEqual(env.actions(), reserved ? ['claimManaged', 'prepare', 'cancel', 'releaseManaged'] : ['claimManaged', 'releaseManaged']);
  const {leaseId} = env.bodies[0];
  assert.deepEqual(env.bodies.at(-1), {action: 'releaseManaged', roomId, accountId, leaseId});
  const {rows} = await desk.operation(history);
  if (!reserved) return assert.deepEqual(rows, []);
  const {requestId} = env.bodies[1];
  assert.deepEqual(env.bodies[1], {action: 'prepare', target, source: 'managed', leaseId, requestId});
  assert.deepEqual(env.bodies[2], {action: 'cancel', requestId});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'cancelled');
  assert.equal(rows[0].requestId, requestId);
  assert.deepEqual(rows[0].target, target);
  assert.equal(rows[0].source, 'managed');
  await assert.rejects(desk.operation(confirm(requestId, null)), {status: 409});
}

for (const [phase, reserved] of [['预留前', false], ['预留后', true]]) {
  test(`标准版托管暂停${phase}核算均价高于目标一分，本机停止且不提交`, {timeout: 6000}, async t => {
    const env = await lab(t);
    const desk = env.open();
    const over = () => refreshGrowth(env, (grant.targetCostFen + 1) * 2, 2);
    const result = await runGrowth(env, desk, pauseUnit, reserved ? {after: over} : {before: over});
    const {costBasis} = env.snapshot().rooms[0];
    assert.equal(costBasis.spendFen / costBasis.orderCount - grant.targetCostFen, 1);
    await stoppedGrowth(env, desk, pauseUnit, reserved, result);
  });

  test(`智擎托管暂停${phase}实单达到目标，不创建浏览器队列或申请许可`, {timeout: 6000}, async t => {
    const env = await lab(t);
    emptyBrowser(t);
    const desk = env.open(), target = standard;
    const reached = () => refreshGrowth(env, 600, grant.targetOrders);
    const result = await runGrowth(env, desk, target, reserved ? {after: reached} : {before: reached});
    await stoppedGrowth(env, desk, target, reserved, result);
    assert.match(result.message, /本场实单已达到目标订单量/u);
  });

  test(`单次下调${phase}核算数值变化，仍低于目标也不得沿用模型判断`, {timeout: 6000}, async t => {
    const env = await lab(t);
    const desk = env.open(), target = {...rate, rate: 10};
    const changed = () => refreshGrowth(env, 602, 2);
    const result = await runGrowth(env, desk, target, reserved ? {after: changed} : {before: changed});
    await stoppedGrowth(env, desk, target, reserved, result);
    assert.match(result.message, /本场核算、实单、广告指标或设置已变化/u);
  });

  test(`单次下调${phase}核算均价高于目标一分，保留原成本限制和决策依据`, {timeout: 6000}, async t => {
    const env = await lab(t);
    const desk = env.logged(), target = {...rate, rate: 10};
    const over = () => refreshGrowth(env, (rateGrant.targetCostFen + 1) * 2, 2);
    const result = await runGrowth(env, desk, target, reserved ? {after: over} : {before: over});
    await stoppedGrowth(env, desk, target, reserved, result);
    assert.match(result.message, /本场核算、实单、广告指标或设置已变化/u);
    assert.throws(() => inspectIncrease(env.snapshot(), env.now(), rateGrant), {status: 409, message: /核算成本和最新实单成本均不超过目标/u});
    const {records} = await desk.decisions();
    assert.deepEqual(records.map(row => [row.phase, row.action, row.previous, row.next, row.sessionSpendFen, row.orderCount, row.requestId]), [
      ['unconfirmed', 'adjust', 12, 10, 600, 2, null], ['decided', 'adjust', 12, 10, 600, 2, null],
    ]);
  });

  test(`定向任务托管暂停${phase}父项目预算改变，余额充足也须撤销原判断`, {timeout: 6000}, async t => {
    const env = await lab(t);
    const desk = env.open();
    const changeBudget = () => env.change((_, detail) => { detail.standard[0].budgetFen--; });
    const result = await runGrowth(env, desk, {...toggle, enabled: false}, reserved ? {after: changeBudget} : {before: changeBudget});
    await stoppedGrowth(env, desk, {...toggle, enabled: false}, reserved, result);
    assert.match(result.message, /^广告开关、预算、出价或投放设置已变化，请重新核实托管。/u);
  });

  test(`标准版托管暂停${phase}新增同场已授权零消耗户，原场次绑定失效`, {timeout: 6000}, async t => {
    const env = await lab(t);
    const desk = env.open();
    const bind = () => env.change((view, detail, room) => {
      const linked = '9900000000000000008';
      view.controlAccountIds.push(linked);
      view.accounts.push({accountId: linked, awemes: [{awemeId}], stale: false, costFen: 0, costAt: env.now()});
      room.accountIds.push(linked);
      room.spendByAccount.push({accountId: linked, fen: 0, at: env.now()});
      assert.deepEqual(validatedCostBasis(room, env.now()), room.costBasis);
    });
    const result = await runGrowth(env, desk, pauseUnit, reserved ? {after: bind} : {before: bind});
    await stoppedGrowth(env, desk, pauseUnit, reserved, result);
  });
}

test('托管暂停预留后采样时间比预留前回退一秒，即使仍在当日有效期内也撤回', {timeout: 6000}, async t => {
  const env = await lab(t);
  const desk = env.open();
  let original;
  const result = await runGrowth(env, desk, pauseUnit, {
    before() {
      original = env.snapshot();
      refreshGrowth(env, 600, 2);
    },
    after() {
      assert.equal(env.snapshot().asOf - original.asOf, 1000);
      env.change(view => Object.assign(view, original));
    },
  });
  await stoppedGrowth(env, desk, pauseUnit, true, result);
});

test('托管暂停两次核实仅采样时间递增，原租约按原目标提交一次且不增加读取', {timeout: 6000}, async t => {
  const env = await lab(t);
  const desk = env.logged();
  const refresh = () => refreshGrowth(env, 600, 2);
  const result = await runGrowth(env, desk, pauseUnit, {before: refresh, after: refresh});
  assert.equal(result.state, 'stopped');
  assert.equal(result.actions, 1);
  assert.deepEqual(env.scopes, Array(5).fill(accountId));
  const [{leaseId}, {requestId}] = env.bodies;
  assert.deepEqual(env.bodies, [
    {action: 'claimManaged', roomId, accountId, leaseId, maxActions: 1, durationMinutes: 5,
      targets: [{edition: 'marketing', id: unit, enable: false, pause: true}]},
    {action: 'prepare', source: 'managed', target: pauseUnit, leaseId, requestId},
    {action: 'commit', requestId, confirmParentId: null},
    {action: 'releaseManaged', roomId, accountId, leaseId},
  ]);
  assert.deepEqual(env.writes(), [{accountId, edition: 'marketing', projectId: parent, id: unit, layer: 'promotion', enabled: false}]);
  const {records} = await desk.decisions();
  assert.deepEqual(records.map(row => [row.phase, row.action, row.requestId]), [
    ['unconfirmed', 'pause', requestId], ['decided', 'pause', null],
  ]);
  const [receipt] = (await desk.operation(history)).rows;
  assert.equal(receipt.state, 'verified');
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.attribution, 'unknown');
  assert.match(receipt.message, /未证实由原请求执行/u);
  assert.deepEqual(receipt.target, pauseUnit);
  assert.deepEqual(desk.service.stats(), idle);
  const data = JSON.stringify([records, receipt, result, env.prompts]);
  assert.doesNotMatch(data, /verifyGrowth|leaseId|leaseUntil/u);
  assert.ok(!data.includes(leaseId));
});

test('托管预留使用中心核准的同一租约，网页回执和模型输入均不含租约编号', {timeout: 6000}, async t => {
  const env = await lab(t);
  const desk = env.open();
  const {managed, operation} = desk;
  const {targets: [target]} = grant;
  await assert.rejects(managed({...grant, targets: [{...target, pause: false, enable: true}]}), {status: 409});
  assert.deepEqual(env.bodies, []);
  assert.deepEqual(env.prompts, []);
  runningUnit(env);
  const gate = env.hold('analysis');
  const start = await managed(grant);
  assert.equal(start.sessions[0].state, 'running');
  await gate.entered;
  assert.deepEqual(env.actions(), ['claimManaged']);
  const {leaseId} = env.bodies[0];
  assert.ok(typeof leaseId === 'string' && /^[1-9][0-9]{0,31}$/u.test(leaseId));
  await assert.rejects(managed(grant), {status: 409});
  assert.deepEqual(env.writes(), []);
  env.advance(30_000);
  gate.resume();
  const session = await settled(env, desk);
  assert.equal(session.state, 'stopped');
  assert.equal(session.actions, 1);
  env.edits.set('history', page => { Object.assign(page.rows[0], {leaseId, leaseUntil: session.expiresAt}); });
  const [receipt] = (await operation(history)).rows;
  assert.equal(receipt.source, 'managed');
  assert.equal(receipt.state, 'verified');
  assert.equal(receipt.parentRequired, false);
  const {requestId} = receipt;
  await assert.rejects(operation(confirm(requestId, null)), {status: 409});
  assert.deepEqual(env.bodies, [
    {action: 'claimManaged', roomId, accountId, leaseId, maxActions: 1, durationMinutes: 5, targets: grant.targets},
    {action: 'renewManaged', roomId, accountId, leaseId},
    {action: 'prepare', requestId, target: {...marketing, enabled: false}, source: 'managed', leaseId},
    {action: 'commit', requestId, confirmParentId: null},
    {action: 'releaseManaged', roomId, accountId, leaseId}, history,
  ]);
  assert.deepEqual(env.writes(), [{accountId, edition: 'marketing', projectId: parent, id: unit, layer: 'promotion', enabled: false}]);
  assert.equal(env.prompts.length, 1);
  assert.deepEqual(Object.keys(env.prompts[0]).sort(), ['input', 'instructions', 'model']);
  for (const id of [accountId, roomId, awemeId, parent, unit, requestId, leaseId]) assert.ok(!JSON.stringify(env.prompts).includes(id));
  const visible = JSON.stringify([start, session, receipt]);
  assert.ok(!visible.includes(leaseId));
  assert.doesNotMatch(visible, /leaseId|leaseUntil/u);
});

test('单次调幅拒绝混合启停、多任务、多次、越界授权与网页传入的租约', async t => {
  const env = await lab(t);
  const {managed, operation} = env.open();
  const [row] = rateGrant.targets;
  const leaseId = '81234567890123456789012345678901';
  for (const request of [
    {...rateGrant, leaseId}, {...rateGrant, maxActions: 2}, {...rateGrant, targets: [row, ...grant.targets]},
    {...rateGrant, targets: [row, {...row, id: '21'}]}, {...rateGrant, targets: [{...row, enable: false, pause: true}]},
    {...rateGrant, targets: [{...row, edition: 'standard'}]}, {...rateGrant, targets: [{...row, leaseId}]},
    ...[{from: 12, to: 12}, {from: 12, to: 18}, {from: 12, to: 6}, {from: 4, to: 6}, {from: 48, to: 51},
      {from: '12', to: 15}, {from: 12, to: 13.5}, {from: 12, to: 15, leaseId}].map(rateLimit => ({
      ...rateGrant, targets: [{...row, rateLimit}]})),
  ]) await assert.rejects(managed(request), {status: 400});
  for (const request of [
    {...prepare(rate), source: 'managed', leaseId}, {...prepare(rate), rateLimit: row.rateLimit},
    prepare({...rate, rateLimit: row.rateLimit}), prepare({...toggle, rateLimit: row.rateLimit}),
    prepare({...rate, leaseId}), {action: 'claimManaged', accountId, roomId, leaseId, targets: [row], maxActions: 1, durationMinutes: 5},
  ]) await assert.rejects(operation(request), {status: 400});
  assert.deepEqual(env.scopes, []);
  assert.deepEqual(env.actions(), []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.writes(), []);
});

test('单次上调只有本场合计和日报时中心拒绝授权，不分析、不预留、不写入', async t => {
  const env = await lab(t);
  runningTask(env);
  env.change((_, detail, room) => {
    delete room.spendByAccount;
    delete room.costBasis;
  });
  const desk = env.open();
  const lease = {roomId, accountId, leaseId: '81234567890123456789012345678901'};
  const {targets, maxActions, durationMinutes} = rateGrant;
  await assert.rejects(desk.sendToCenter({action: 'claimManaged', ...lease, targets, maxActions, durationMinutes}), {status: 409});
  await assert.rejects(desk.sendToCenter({action: 'releaseManaged', ...lease}), {status: 409});
  assert.deepEqual(env.actions(), ['claimManaged', 'releaseManaged']);
  assert.equal(env.bodies[0].leaseId, env.bodies[1].leaseId);
  assert.deepEqual(env.scopes, []);
  assert.deepEqual(await desk.managed({action: 'status'}), {ok: true, sessions: []});
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.writes(), []);
  assert.deepEqual(await desk.operation(history), {ok: true, rows: []});
});

test('单次上调缺少核算字段时，无论是否有分户实报，本机均在申请租约前拒绝', async t => {
  const env = await lab(t);
  runningTask(env);
  const desk = env.open();
  env.change((_, detail, room) => { delete room.costBasis; });
  for (const withReports of [true, false]) {
    if (!withReports) env.change((_, detail, room) => { delete room.spendByAccount; });
    const [room] = env.snapshot().rooms;
    assert.equal(Object.hasOwn(room, 'costBasis'), false);
    assert.equal(Object.hasOwn(room, 'spendByAccount'), withReports);
    await assert.rejects(desk.managed(rateGrant), {status: 409, message: /整场放量授权/u});
    const view = await desk.readState(accountId, desk.lifetime.signal);
    assert.throws(() => inspectIncrease(view, env.now(), rateGrant), {status: 409, message: /按同一时段核算/u});
    assert.deepEqual(await desk.managed({action: 'status'}), {ok: true, sessions: []});
  }
  assert.deepEqual(env.scopes, [accountId, accountId]);
  assert.deepEqual(env.actions(), []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.writes(), []);
  assert.deepEqual(await desk.operation(history), {ok: true, rows: []});
});

test('旧快照有分户实报但缺少核算字段时，启停授权保留暂停方向，模型要求开启也不预留', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningTask(env);
  env.change((_, detail, room) => {
    delete room.costBasis;
    Object.assign(detail.marketing[0], {parentEnabled: true, budgetFen: 90000});
  });
  const desk = env.open();
  const targets = [{edition: 'marketing', id: unit, enable: true, pause: false}, ...pauseGrant.targets];
  env.edits.set('analysis', row => { row.text = JSON.stringify({action: 'enable', index: 1}); });
  const start = await desk.managed({...grant, targets});
  assert.equal(start.sessions[0].state, 'running');
  const session = await settled(env, desk);
  assert.equal(session.state, 'error');
  assert.equal(session.actions, 0);
  assert.match(session.message, /模型返回的判断不符合本场托管授权/u);
  assert.deepEqual(env.actions(), ['claimManaged', 'releaseManaged']);
  assert.deepEqual(env.bodies[0].targets, pauseGrant.targets);
  assert.equal(env.bodies[0].leaseId, env.bodies[1].leaseId);
  assert.equal(env.prompts.length, 1);
  assert.deepEqual(JSON.parse(env.prompts[0].input).当日授权对象, [
    {序号: 1, 类型: '定向溢价任务', 已开启: true, 父项目开启: true, 当日消耗分: 100, 当日平台归因付费数: 1, 允许开启: false, 允许暂停: true},
  ]);
  assert.deepEqual(inspectManaged(env.snapshot(), {...grant, targets}, env.now()).objects[0], {
    序号: 1, 类型: '标准版单元', 已开启: false, 父项目开启: true, 当日消耗分: 200, 当日平台归因付费数: 1, 允许开启: false, 允许暂停: false});
  assert.deepEqual(env.writes(), []);
  assert.deepEqual(await desk.operation(history), {ok: true, rows: []});
});

test('单次上调缺少分户实报、明确没有配对核算或实报与核算不符时，本机拒绝申请', async t => {
  const env = await lab(t);
  runningTask(env);
  const original = env.snapshot();
  const desk = env.open();
  for (const edit of [
    room => { delete room.spendByAccount; },
    room => { room.spendByAccount[0].accountId = '43'; },
    room => { room.spendByAccount[0].fen--; },
    room => { room.costBasis = null; },
    room => { room.costBasis.orderCount--; },
    room => { room.costBasis.through++; },
    room => { room.costBasis.unmatchedSpendFen++; },
  ]) {
    env.change((view, detail, room) => edit(room));
    await assert.rejects(desk.managed(rateGrant), {status: 409, message: /整场放量授权/u}, String(edit));
    assert.throws(() => inspectIncrease(env.snapshot(), env.now(), rateGrant), {status: 409}, String(edit));
    env.change(view => Object.assign(view, original));
  }
  assert.deepEqual(await desk.managed({action: 'status'}), {ok: true, sessions: []});
  assert.deepEqual(env.actions(), []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.writes(), []);
});

test('调幅托管在申请租约前核对原值、整分出价、开关、当日指标、实单成本和预算', async t => {
  const env = await lab(t);
  const {managed} = env.open();
  await assert.rejects(managed(rateGrant), {status: 409});
  assert.throws(() => inspectIncrease(env.snapshot(), env.now(), rateGrant), {status: 409});
  runningTask(env);
  const original = env.snapshot();
  const [row] = rateGrant.targets;
  assert.equal(inspectIncrease(original, env.now(), rateGrant).objects[0].调幅方向, '上调');
  for (const rateLimit of [{from: 13, to: 15}, {from: 12, to: 17}]) {
    const request = {...rateGrant, targets: [{...row, rateLimit}]};
    await assert.rejects(managed(request), {status: 409});
    assert.throws(() => inspectIncrease(original, env.now(), request), {status: 409});
  }
  await assert.rejects(managed({...rateGrant, targetCostFen: 299}), {status: 409});
  assert.throws(() => inspectIncrease(original, env.now(), {...rateGrant, targetCostFen: 299}), {status: 409});
  for (const edit of [
    (_, detail) => { detail.standard[0].enabled = false; },
    (_, detail) => { detail.tasks[0].bidFen++; },
    (_, detail) => { detail.tasks[0].paid = null; },
    (_, detail) => { detail.tasks[0].budgetFen = detail.tasks[0].spendFen; },
    (_, detail) => { detail.standard[0].budgetFen = detail.standard[0].spendFen; },
    view => reportSession(view, env.now(), 600, 0),
    (view, detail) => {
      for (const row of [detail.standard[0], detail.marketing[0], detail.tasks[0]]) {
        row.spendFen = row.paid = 0;
      }
      reportSession(view, env.now(), 0, 0);
    },
    (_, detail, room) => {
      room.ordersAt--;
      room.costBasis.firstAt = room.costBasis.through = room.ordersAt;
      assert.deepEqual(validatedCostBasis(room, env.now()), room.costBasis);
    },
  ]) {
    env.change(edit);
    await assert.rejects(managed(rateGrant), {status: 409});
    assert.throws(() => inspectIncrease(env.snapshot(), env.now(), rateGrant), {status: 409}, String(edit));
    env.change(view => Object.assign(view, original));
  }
  assert.deepEqual(env.actions(), []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.writes(), []);
});

for (const [field, limit, from, to] of [['budgetFen', 'budgetLimit', 150000, 149000], ['bidFen', 'bidLimit', 1020, 990]]) {
  for (const conflict of [false, true]) {
    test('智擎单次下调 ' + field + (conflict ? ' 预留后实单目标已达则撤回' : ' 只提交同一授权的金额并独立回读'), async t => {
      const env = await lab(t);
      const desk = env.open();
      env.change((view, detail) => {
        Object.assign(detail.standard[0], {budgetMode: 'BUDGET_MODE_DAY', bidField: 'cpa_bid'});
        reportSession(view, env.now(), 600, 2);
      });
      await assert.rejects(desk.managed({...grant, targets: [{edition: 'standard', id: smart,
        [limit]: {from, to: from + (from - to)}}]}), {status: 409, message: /整场放量授权/u});
      assert.deepEqual(env.actions(), []);
      env.edits.set('analysis', result => {
        const [item] = JSON.parse(env.prompts[0].input).当日授权对象;
        assert.equal(item.允许单次调整金额, true);
        assert.equal(item.原值分, from);
        assert.equal(item.目标值分, to);
        result.text = JSON.stringify({action: 'adjust', index: 1});
        if (conflict) env.edits.set('prepare', () => refreshGrowth(env, 600, grant.targetOrders));
      });
      await desk.managed({...grant, targets: [{edition: 'standard', id: smart, [limit]: {from, to}}]});
      const result = await settled(env, desk);
      assert.equal(result.actions, 1, result.message);
      assert.equal(result.state, conflict ? 'error' : 'stopped', result.message);
      assert.deepEqual(env.actions(), ['claimManaged', 'prepare', conflict ? 'cancel' : 'commit', 'releaseManaged']);
      assert.equal(env.bodies[0].leaseId, env.bodies[1].leaseId);
      assert.equal(env.writes().length, conflict ? 0 : 1);
      assert.equal(env.snapshot().accounts[0].detail.standard[0][field], conflict ? from : to);
      const [ticket] = (await desk.operation(history)).rows;
      assert.equal(ticket.route, 'api');
      assert.equal(ticket.previous, from);
      assert.equal(ticket.state, conflict ? 'cancelled' : 'verified');
      assert.deepEqual(ticket.target, {...inspection, [field]: to});
      assert.deepEqual(desk.service.stats(), idle);
    });
  }
}

test('单次调幅仅采用投手的原比例与目标比例，履行同一租约并独立核对计算出价', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningTask(env);
  const desk = env.open(), original = env.snapshot().accounts[0].detail;
  const gate = env.hold('analysis');
  const request = structuredClone(decreaseGrant);
  const start = await desk.managed(request);
  await gate.entered;
  request.targets[0].rateLimit.to = 15;
  const {leaseId} = env.bodies[0];
  assert.deepEqual(env.actions(), ['claimManaged']);
  assert.deepEqual(env.writes(), []);
  const target = {...rate, rate: 10};
  try {
    await assert.rejects(desk.operation({...prepare(target), source: 'managed', leaseId}), {status: 400});
    await assert.rejects(desk.operation(prepare(target)), {status: 409});
    await assert.rejects(desk.operation(prepare({...toggle, enabled: false})), {status: 409});
  } finally {
    gate.resume();
  }
  const result = await settled(env, desk);
  assert.equal(result.state, 'stopped');
  assert.equal(result.actions, 1);
  assert.deepEqual(env.writes(), [{accountId, edition: 'task', id: task, projectId: smart, layer: 'task', rate: 10}]);
  const [ticket] = (await desk.operation(history)).rows;
  assert.equal(ticket.state, 'verified');
  assert.equal(ticket.source, 'managed');
  assert.equal(ticket.previous, 12);
  assert.equal(ticket.parentRequired, false);
  assert.deepEqual(ticket.target, target);
  const {requestId} = ticket;
  assert.deepEqual(env.bodies[0], {action: 'claimManaged', accountId, roomId, leaseId,
    targets: decreaseGrant.targets, durationMinutes: 5, maxActions: 1});
  assert.deepEqual(env.bodies.slice(1, 3), [
    {...prepare(target), source: 'manual', requestId: env.bodies[1].requestId},
    {...prepare({...toggle, enabled: false}), source: 'manual', requestId: env.bodies[2].requestId},
  ]);
  assert.equal(new Set(env.bodies.slice(1, 4).map(row => row.requestId)).size, 3);
  assert.deepEqual(env.bodies.slice(3), [
    {action: 'prepare', requestId, target, source: 'managed', leaseId},
    {action: 'commit', requestId, confirmParentId: null},
    {action: 'releaseManaged', roomId, accountId, leaseId}, history,
  ]);
  assert.equal(env.prompts.length, 1);
  const input = JSON.parse(env.prompts[0].input);
  assert.equal(input.最早采样时间毫秒, env.now());
  assert.equal(input.核算截止时间毫秒, env.now());
  assert.equal(input.核算消耗分, 600);
  assert.equal(input.核算实单数, 2);
  assert.equal(input.核算实单成本分, 300);
  assert.equal(input.核算后新增消耗分, 0);
  assert.deepEqual(input.当日授权对象, [{
    序号: 1, 类型: '定向溢价任务', 已开启: true, 父项目开启: true, 当日消耗分: 100, 当日平台归因付费数: 1,
    允许单次调幅: true, 调幅方向: '下调',
  }]);
  for (const id of [accountId, roomId, task, smart, leaseId, requestId]) assert.ok(!JSON.stringify(env.prompts).includes(id));
  assert.ok(!JSON.stringify([start, result, ticket]).includes(leaseId));
  assert.deepEqual(env.snapshot().accounts[0].detail, {...original, tasks: [
    {...original.tasks[0], cpaBidRate: 10, rate: 10, bidFen: 1122},
  ]});
  await assert.rejects(desk.operation(confirm(requestId, null)), {status: 409});
  for (const edit of [
    row => { row.previous = 10; }, row => { row.previous = 16; },
    row => { row.target.enabled = true; }, row => { row.parentRequired = true; },
  ]) {
    env.edits.set('history', page => edit(page.rows[0]));
    await assert.rejects(desk.operation(history), {status: 502});
  }
  assert.equal(env.writes().length, 1);
});

test('上调被拒，暂停授权维持后手动停止，重新授权下调只按新租约写入一次，开关与预算不变', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningTask(env);
  const desk = env.logged(), original = env.snapshot().accounts[0].detail;
  const targets = [{edition: 'task', id: task, rateLimit: {from: 12, to: 10}}];
  env.edits.set('analysis', row => { row.text = JSON.stringify({action: 'hold'}); });
  await assert.rejects(desk.managed(rateGrant), {status: 409, message: /整场放量授权/u});
  assert.deepEqual(env.actions(), []);
  await desk.managed(pauseGrant);
  await assert.rejects(desk.managed({...grant, targets}), {status: 409});
  const deadline = Date.now() + 3000;
  let session;
  do {
    await delay(10);
    [session] = (await desk.managed({action: 'status'})).sessions;
  } while (!session.message.includes('维持') && session.state === 'running' && Date.now() < deadline);
  assert.equal(session.state, 'running');
  assert.equal(session.actions, 0);
  await desk.managed(stop);
  assert.deepEqual((await desk.decisions()).records, [{at: env.snapshot().asOf, accountId, action: 'hold', phase: 'hold',
    edition: null, id: null, previous: null, next: null, requestId: null, orderCount: 2, sessionSpendFen: 600,
    targetOrders: grant.targetOrders, targetCostFen: grant.targetCostFen}]);
  assert.deepEqual(env.actions(), ['claimManaged', 'releaseManaged']);
  assert.deepEqual(env.writes(), []);
  await desk.managed({...grant, targets});
  const result = await settled(env, desk);
  assert.equal(result.state, 'stopped');
  assert.equal(result.actions, 1);
  assert.deepEqual(env.actions(), ['claimManaged', 'releaseManaged', 'claimManaged', 'prepare', 'commit', 'releaseManaged']);
  const [previous, released, claim, request] = env.bodies;
  assert.equal(previous.leaseId, released.leaseId);
  assert.notEqual(previous.leaseId, claim.leaseId);
  assert.deepEqual(claim.targets, targets);
  assert.equal(request.leaseId, claim.leaseId);
  assert.deepEqual(request.target, {...rate, rate: 10});
  const [first, second] = env.prompts.map(row => JSON.parse(row.input).当日授权对象[0]);
  assert.deepEqual([first.允许暂停, first.允许开启, second.调幅方向], [true, false, '下调']);
  assert.deepEqual(env.writes(), [{accountId, edition: 'task', id: task, projectId: smart, layer: 'task', rate: 10}]);
  assert.deepEqual(env.snapshot().accounts[0].detail, {...original, tasks: [
    {...original.tasks[0], cpaBidRate: 10, rate: 10, bidFen: 1122},
  ]});
});

test('启停托管拒绝调幅，调幅托管拒绝启停、模型指定数字或更换对象', {timeout: 8000}, async t => {
  for (const [request, decision] of [
    [pauseGrant, {action: 'adjust', index: 1}], [decreaseGrant, {action: 'pause', index: 1}],
    [decreaseGrant, {action: 'adjust', index: 1, rate: 10}], [decreaseGrant, {action: 'adjust', index: 2}],
  ]) {
    const env = await lab(t);
    runningTask(env);
    env.edits.set('analysis', value => { value.text = JSON.stringify(decision); });
    const desk = env.open();
    await desk.managed(request);
    const result = await settled(env, desk);
    assert.equal(result.state, 'error');
    assert.equal(result.actions, 0);
    assert.deepEqual(env.actions(), ['claimManaged', 'releaseManaged']);
    assert.deepEqual(env.writes(), []);
    await desk.service.close();
  }
});

test('调幅预留后项目基价变化，即使新旧价格都符合比例也不得提交', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningTask(env);
  const desk = env.open();
  const gate = env.hold('prepare');
  await desk.managed(decreaseGrant);
  await gate.entered;
  env.change((_, detail) => {
    detail.standard[0].bidFen = 1000;
    detail.tasks[0].bidFen = 1120;
  });
  gate.resume();
  const result = await settled(env, desk);
  assert.equal(result.state, 'error');
  assert.deepEqual(env.actions(), ['claimManaged', 'prepare', 'cancel', 'releaseManaged']);
  assert.deepEqual(env.writes(), []);
  assert.equal((await desk.operation(history)).rows[0].state, 'cancelled');
});

test('下调预留期间本场消耗超过实单成本目标，取消原请求并释放托管授权', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningTask(env);
  const desk = env.open();
  const gate = env.hold('prepare');
  await desk.managed(decreaseGrant);
  await gate.entered;
  env.advance(1000);
  env.change((view, detail, room) => {
    detail.standard[0].spendFen = 6801;
    reportSession(view, env.now(), 7001, 2);
    assert.equal(room.costBasis.spendFen - decreaseGrant.targetCostFen * room.costBasis.orderCount, 1);
  });
  gate.resume();
  const result = await settled(env, desk);
  assert.equal(result.state, 'error');
  assert.match(result.message, /本场核算、实单、广告指标或设置已变化/u);
  assert.throws(() => inspectIncrease(env.snapshot(), env.now(), rateGrant), {status: 409, message: /核算成本和最新实单成本均不超过目标/u});
  assert.deepEqual(env.actions(), ['claimManaged', 'prepare', 'cancel', 'releaseManaged']);
  assert.deepEqual(env.writes(), []);
  assert.equal((await desk.operation(history)).rows[0].state, 'cancelled');
});

test('调幅后任务价格未同步时保持待核，按原请求核实项目基价和目标任务出价', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningTask(env);
  env.delayTaskBid();
  const desk = env.open();
  await desk.managed(decreaseGrant);
  const result = await settled(env, desk);
  assert.equal(result.state, 'error');
  assert.equal(result.actions, 1);
  assert.deepEqual(desk.service.stats(), {...idle, pending: 1});
  const [ticket] = (await desk.operation(history)).rows;
  assert.equal(ticket.state, 'pending');
  assert.equal(ticket.previous, 12);
  assert.equal(ticket.target.rate, 10);
  const review = {action: 'review', requestId: ticket.requestId};
  assert.equal((await desk.operation(review)).state, 'pending');
  env.change((_, detail) => {
    detail.standard[0].bidFen = 1000;
    detail.tasks[0].bidFen = 1100;
  });
  assert.equal((await desk.operation(review)).state, 'pending');
  env.change((_, detail) => {
    detail.standard[0].bidFen = 1020;
    detail.tasks[0].bidFen = 1122;
  });
  assert.equal((await desk.operation(review)).state, 'verified');
  assert.deepEqual(desk.service.stats(), idle);
  assert.deepEqual(env.writes(), [{accountId, edition: 'task', id: task, projectId: smart, layer: 'task', rate: 10}]);
  assert.equal(env.actions().filter(action => action === 'commit').length, 1);
});

test('调幅预留前保存决策，回读核实目标值且原请求归因待核，重开本机数据库只可查询原记录', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningTask(env);
  const desk = env.logged();
  const gate = env.hold('prepare');
  const at = env.snapshot().asOf;
  const decided = {at, accountId, action: 'adjust', edition: 'task', id: task, previous: 12, next: 10, orderCount: 2,
    sessionSpendFen: 600, targetOrders: grant.targetOrders, targetCostFen: grant.targetCostFen, phase: 'decided', requestId: null};
  await desk.managed(decreaseGrant);
  await gate.entered;
  try {
    assert.deepEqual(await desk.decisions(), {ok: true, roomId, records: [decided]});
    assert.deepEqual(env.writes(), []);
    env.advance(1);
  } finally {
    gate.resume();
  }
  const result = await settled(env, desk);
  assert.equal(result.state, 'stopped');
  const {requestId} = env.bodies[1];
  const {rows} = await desk.operation(history);
  assert.equal(rows.length, 1);
  const [receipt] = rows;
  assert.equal(receipt.state, 'verified');
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.attribution, 'unknown');
  assert.match(receipt.message, /未证实由原请求执行/u);
  assert.deepEqual(receipt.target, {...rate, rate: 10});
  const decisions = {ok: true, roomId, records: [{...decided, at: at + 1, phase: 'unconfirmed', requestId}, decided]};
  assert.deepEqual(await desk.decisions(), decisions);
  await desk.close();
  const reopened = env.logged();
  assert.deepEqual(await reopened.decisions(), decisions);
  assert.deepEqual(await reopened.managed({action: 'status'}), {ok: true, sessions: []});
  await assert.rejects(reopened.operation(confirm(requestId, null)), {status: 409});
  assert.deepEqual(env.actions(), ['claimManaged', 'prepare', 'commit', 'releaseManaged', 'history']);
  assert.equal(env.writes().length, 1);
});

test('本机决策数据库只读时停止托管，不申请预留或提交，释放原租约', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningTask(env);
  const desk = env.logged();
  desk.denyWrites();
  await desk.managed(decreaseGrant);
  const result = await settled(env, desk);
  assert.equal(result.state, 'error');
  assert.equal(result.actions, 0);
  assert.match(result.message, /决策记录保存失败/u);
  assert.deepEqual(env.actions(), ['claimManaged', 'releaseManaged']);
  assert.deepEqual(env.writes(), []);
  assert.deepEqual(desk.service.stats(), idle);
});

test('启停提交回执未决时本机保留原请求记录，禁止重发或登记为已核实', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningUnit(env);
  const desk = env.logged();
  env.disconnect();
  await desk.managed(grant);
  assert.equal((await settled(env, desk)).state, 'error');
  const {requestId} = env.bodies[1];
  const decided = {at: env.snapshot().asOf, accountId, action: 'pause', edition: 'marketing', id: unit, previous: true, next: false,
    orderCount: 2, sessionSpendFen: 600, targetOrders: grant.targetOrders, targetCostFen: grant.targetCostFen,
    phase: 'decided', requestId: null};
  assert.deepEqual(await desk.decisions(), {ok: true, roomId, records: [{...decided, phase: 'unconfirmed', requestId}, decided]});
  await assert.rejects(desk.operation(confirm(requestId, null)), {status: 409});
  assert.deepEqual(env.actions(), ['claimManaged', 'prepare', 'commit', 'releaseManaged']);
  assert.equal(env.writes().length, 1);
  assert.deepEqual(desk.service.stats(), {...idle, pending: 1});
});

test('调幅回包丢失且复核时撤权，未决请求阻止重发，恢复权限后仅按原号核实', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningTask(env);
  const desk = env.logged();
  const gate = env.hold('commit');
  env.drops.add('commit');
  await desk.managed(decreaseGrant);
  await gate.entered;
  env.change(view => { view.controlAccountIds = []; });
  gate.resume();
  const result = await settled(env, desk);
  assert.equal(result.state, 'error');
  assert.deepEqual(desk.service.stats(), {...idle, pending: 1});
  await assert.rejects(desk.decisions(), {status: 403});
  await assert.rejects(desk.operation(prepare(toggle)), {status: 403});
  env.change(view => { view.controlAccountIds = [accountId]; });
  const {records} = await desk.decisions();
  assert.deepEqual(records.map(row => [row.phase, row.requestId]), [['unconfirmed', null], ['decided', null]]);
  const {requestId} = env.bodies[1];
  await assert.rejects(desk.operation(confirm(requestId, null)), {status: 409});
  await assert.rejects(desk.operation(prepare(toggle)), {status: 409});
  const verified = await desk.operation({action: 'review', requestId});
  assert.equal(verified.state, 'verified');
  assert.deepEqual(verified.target, {...rate, rate: 10});
  assert.deepEqual(desk.service.stats(), idle);
  assert.deepEqual(env.actions(), ['claimManaged', 'prepare', 'commit', 'review', 'releaseManaged', 'review']);
  assert.equal(env.writes().length, 1);
});

test('两台设备共用中心，人工预留与托管互斥，停止托管后另一设备可重新申请', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningUnit(env);
  const desk = env.open(), peer = env.peer();
  const original = await peer.operation(prepare(toggle));
  await assert.rejects(desk.managed(grant), {status: 409});
  assert.deepEqual(env.prompts, []);
  assert.equal((await peer.operation({action: 'cancel', requestId: original.requestId})).state, 'cancelled');
  const gate = env.hold('analysis');
  const start = await desk.managed(grant);
  assert.equal(start.sessions[0].state, 'running');
  await gate.entered;
  try {
    await assert.rejects(peer.operation(prepare(rate)), {status: 409});
    await assert.rejects(desk.operation(prepare(toggle)), {status: 409});
    assert.equal((await peer.operation(history)).rows[0].state, 'cancelled');
    const stopped = await desk.managed(stop);
    assert.equal(stopped.sessions[0].state, 'stopped');
    assert.equal(stopped.sessions[0].actions, 0);
  } finally {
    gate.resume();
  }
  const available = await peer.operation(prepare(rate));
  assert.equal(available.state, 'prepared');
  await peer.operation({action: 'cancel', requestId: available.requestId});
  assert.deepEqual(env.writes(), []);
  assert.equal(env.bodies.filter(body => body.source === 'managed').length, 0);
});

test('模型响应到达前租约超期，本机不重新申请，不自动提交', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningUnit(env);
  const desk = env.open();
  const gate = env.hold('analysis');
  await desk.managed(grant);
  await gate.entered;
  env.advance(90_001);
  gate.resume();
  const session = await settled(env, desk);
  assert.equal(session.state, 'error');
  assert.equal(session.actions, 0);
  assert.equal(env.actions().filter(action => action === 'claimManaged').length, 1);
  assert.equal(env.actions().some(action => ['permit', 'commit'].includes(action)), false);
  assert.deepEqual(env.writes(), []);
});

test('工作台关闭期间中断分析并释放原租约，不向中心申请执行', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningUnit(env);
  const desk = env.open(), peer = env.peer();
  const gate = env.hold('analysis');
  await desk.managed(grant);
  await gate.entered;
  try {
    await desk.service.close();
  } finally {
    gate.resume();
  }
  assert.deepEqual(env.actions(), ['claimManaged', 'releaseManaged']);
  assert.ok(env.bodies[0].leaseId === env.bodies[1].leaseId);
  const ticket = await peer.operation(prepare(toggle));
  assert.equal(ticket.state, 'prepared');
  await peer.operation({action: 'cancel', requestId: ticket.requestId});
  assert.deepEqual(env.writes(), []);
});

test('托管回执未决时释放租约并保留户锁，原设备按请求号复核，不再提交', {timeout: 6000}, async t => {
  const env = await lab(t);
  runningUnit(env);
  env.disconnect();
  const desk = env.open(), peer = env.peer();
  await desk.managed(grant);
  const session = await settled(env, desk);
  assert.equal(session.state, 'error');
  assert.equal(session.actions, 1);
  assert.deepEqual(desk.service.stats(), {...idle, pending: 1});
  assert.deepEqual(peer.service.stats(), idle);
  assert.deepEqual(env.actions(), ['claimManaged', 'prepare', 'commit', 'releaseManaged']);
  const {requestId, leaseId} = env.bodies[1];
  assert.ok(leaseId === env.bodies[0].leaseId && leaseId === env.bodies[3].leaseId);
  await assert.rejects(peer.operation(prepare(toggle)), {status: 409});
  assert.deepEqual((await peer.operation(history)).rows, []);
  const [unresolved] = (await desk.operation(history)).rows;
  assert.equal(unresolved.state, 'pending');
  assert.equal(unresolved.requestId, requestId);
  env.edits.set('review', row => { row.leaseId = leaseId; });
  const verified = await desk.operation({action: 'review', requestId});
  assert.equal(verified.state, 'verified');
  assert.equal(verified.source, 'managed');
  assert.deepEqual(desk.service.stats(), idle);
  assert.ok(!JSON.stringify([session, unresolved, verified]).includes(leaseId));
  assert.equal(env.actions().filter(action => action === 'commit').length, 1);
  assert.equal(env.writes().length, 1);
});

test('提交已送达但本机等待超时，只按原号回读一次，禁止再次确认', {timeout: 5000}, async t => {
  const env = await lab(t);
  const {operation} = env.open();
  const {requestId} = await operation(prepare(toggle));
  env.advance(89_500);
  const gate = env.hold('commit');
  const pending = operation(confirm(requestId, null));
  try {
    await gate.entered;
    const receipt = await pending;
    assert.equal(receipt.state, 'verified');
    assert.equal(receipt.requestId, requestId);
  } finally {
    gate.resume();
  }
  await assert.rejects(operation(confirm(requestId, null)), {status: 409});
  assert.deepEqual(env.actions(), ['prepare', 'commit', 'review']);
  assert.equal(env.writes().length, 1);
});

function emptyBrowser(t) {
  const directory = mkdtempSync(join(tmpdir(), 'td-desk-empty-'));
  const saved = {PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME};
  process.env.CODEX_HOME = directory;
  process.env.PATH = directory;
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(directory, {recursive: true, force: true});
  });
}

test('本机未安装浏览器时智擎启停、预算和出价逐笔向中心确认，配置档案后也不启动浏览器', async t => {
  const env = await lab(t);
  emptyBrowser(t);
  env.change((_, detail) => Object.assign(detail.standard[0], {budgetMode: 'BUDGET_MODE_DAY', bidField: 'cpa_bid'}));
  const desk = env.open();
  for (const [field, previous, next] of [['enabled', true, false], ['budgetFen', 150000, 140000], ['bidFen', 1020, 1050]]) {
    const target = {...inspection, [field]: next};
    const ticket = await desk.operation(prepare(target));
    assert.equal(ticket.route, 'api');
    assert.equal(ticket.previous, previous);
    assert.deepEqual(desk.service.stats(), {...idle, prepared: 1});
    const result = await desk.operation(confirm(ticket.requestId, null));
    assert.equal(result.state, 'verified');
    assert.deepEqual(result.target, target);
    assert.deepEqual(desk.service.stats(), idle);
    await assert.rejects(desk.operation(confirm(ticket.requestId, null)), {status: 409});
  }
  const configured = env.configured();
  const {requestId} = await configured.operation(prepare({...standard, enabled: true}));
  assert.equal((await configured.operation(confirm(requestId, null))).state, 'verified');
  assert.deepEqual(configured.service.stats(), idle);
  assert.deepEqual(env.actions(), Array(4).fill(['prepare', 'commit']).flat());
  assert.deepEqual(env.writes(), [{enabled: false}, {budgetFen: 140000, budgetMode: 'BUDGET_MODE_DAY'},
    {bidFen: 1050, bidField: 'cpa_bid'}, {enabled: true}].map(change =>
    ({accountId, edition: 'standard', projectId: smart, id: smart, layer: 'project', ...change})));
});

test('旧浏览器项目回执仅供查询，不接受旧中心返回的浏览器预留', async t => {
  const env = await lab(t);
  const desk = env.open();
  env.edits.set('prepare', row => { row.route = 'browser'; });
  await assert.rejects(desk.operation(prepare(standard)), {status: 502});
  env.edits.set('history', result => { result.rows[0].route = 'browser'; });
  const [old] = (await desk.operation(history)).rows;
  assert.equal(old.route, 'browser');
  await assert.rejects(desk.operation(confirm(old.requestId, null)), {status: 409});
  env.edits.set('review', row => { row.route = 'browser'; row.state = 'pending'; });
  assert.equal((await desk.operation({action: 'review', requestId: old.requestId})).state, 'pending');
  assert.deepEqual(desk.service.stats(), {...idle, pending: 1});
  assert.deepEqual(env.actions(), ['prepare', 'history', 'review']);
  assert.deepEqual(env.writes(), []);
});

function noInspectionWrites(env) {
  assert.deepEqual(env.actions(), []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.writes(), []);
}

test('核对仅接受完整场次、户号和唯一项目或任务编号，拒绝缺少档案或由网页指定浏览器操作', async t => {
  const env = await lab(t);
  emptyBrowser(t);
  const unconfigured = env.open();
  await assert.rejects(unconfigured.inspection(inspection), {status: 403});
  const desk = env.configured();
  for (const body of [null, [], {}, {roomId, accountId, id: smart}, {...inspection, accountId: 1},
    {...inspection, roomId: '0'}, {...taskInspection, id: '1'.repeat(33)}, {...inspection, edition: 'marketing'},
    ...['url', 'script', 'selectedTab', 'click', 'enabled', 'rate', 'action', 'name', 'profileId', 'projectId',
      'requestId', 'leaseId', 'permit', 'permitUntil', 'signal', 'recheck'].map(key => ({...inspection, [key]: '1'}))]) {
    await assert.rejects(desk.inspection(body), {status: 400});
  }
  await assert.rejects(desk.operation({action: 'inspection', ...inspection}), {status: 400});
  await assert.rejects(desk.managed({action: 'inspection', ...inspection}), {status: 400});
  assert.deepEqual(desk.service.stats(), idle);
  assert.deepEqual(env.scopes, []);
  noInspectionWrites(env);
});

test('只读核对在启动浏览器之前拒绝越权、限流、缺失绑定、跨场、旧数据及重复对象', async t => {
  const env = await lab(t);
  emptyBrowser(t);
  const desk = env.configured();
  env.change(view => { view.controlAccountIds = []; });
  const original = env.snapshot();
  for (const [status, edit] of [
    [403, view => { view.demo = true; }],
    [403, view => { view.accounts = []; }],
    [403, view => { view.accounts[0].awemes = []; }],
    [403, view => { view.accounts[0].awemes.push({awemeId}); }],
    [403, view => { view.accounts[0].company = 'unknown'; }],
    [403, view => { view.rooms.push({...view.rooms[0], roomId: '43'}); }],
    [403, (_, detail, room) => { room.accountIds.push('43'); }],
    [403, (_, detail, room) => { room.awemeId = 'other'; }],
    [403, (_, detail) => { detail.standard[0].awemeId = null; }],
    [403, (_, detail) => { detail.standard[0].projectId = parent; }],
    [403, (_, detail) => { detail.tasks[0].accountId = '43'; }],
    [403, (_, detail) => { detail.tasks[0].awemeId = 'other'; }],
    [403, (_, detail) => { detail.tasks[0].projectId = parent; }],
    [403, (_, detail) => { detail.tasks.push({...detail.tasks[0]}); }],
    [403, (_, detail) => { detail.standard.push({...detail.standard[0]}); }],
    [409, view => { view.health.directoryReady = false; }],
    [409, view => { view.health.directoryAt -= 300_000; }],
    [409, view => { view.health.detailTruncated = true; }],
    [409, view => { view.accounts[0].detailAt -= 120_000; }],
    [409, view => { view.accounts[0].stale = true; }],
    [409, (_, detail, room) => { room.status = 'END'; }],
    [409, (_, detail, room) => { room.observedAt++; }],
    [409, (_, detail, room) => { room.partial = true; }],
    [409, (_, detail) => { detail.partial = true; }],
    [429, view => { view.health.throttled = true; }],
    [429, view => { view.health.collection = {details: {throttled: 1}}; }],
  ]) {
    env.change(edit);
    await assert.rejects(desk.inspection(taskInspection), {status}, String(edit));
    env.change(view => {
      delete view.demo;
      Object.assign(view, original);
    });
    assert.deepEqual(env.snapshot(), original);
  }
  assert.deepEqual(desk.service.stats(), idle);
  assert.ok(env.scopes.every(scope => scope === accountId));
  noInspectionWrites(env);
});

test('无调控权仍可进入只读队列，出列后重新验证授权，本机无执行程序时只读失败且不重试', async t => {
  const env = await lab(t);
  emptyBrowser(t);
  const desk = env.configured();
  env.change((view, detail) => {
    view.controlAccountIds = [];
    detail.tasks[0].enabled = detail.tasks[0].bidFen = null;
  });
  const gate = env.hold('state');
  const first = assert.rejects(desk.inspection(taskInspection), {status: 403});
  await gate.entered;
  env.change(view => { view.accounts[0].awemes = []; });
  gate.resume();
  await first;
  assert.deepEqual(env.scopes, [accountId, accountId]);
  assert.equal(desk.service.stats().browser.failed, 1);
  env.change(view => { view.accounts[0].awemes = [{awemeId}]; });
  for (const body of [inspection, taskInspection]) {
    await assert.rejects(desk.inspection(body), error => {
      assert.equal(error.status, 503);
      assert.doesNotMatch(error.message, /本机隔离档案|ego-browser|ENOENT|9900000|\.mjs/u);
      return true;
    });
  }
  assert.deepEqual(env.scopes, Array(6).fill(accountId));
  assert.equal(desk.service.stats().browser.failed, 3);
  assert.equal(desk.service.stats().browser.running, 0);
  noInspectionWrites(env);
});

test('只读核对同机并发直接拒绝，断开、超时和关闭均中止在途读取', {timeout: 6000}, async t => {
  const env = await lab(t);
  emptyBrowser(t);
  const desk = env.configured(), peer = env.configured();
  const gate = env.hold('state');
  const caller = new AbortController();
  const pending = assert.rejects(desk.service.inspection(inspection, caller.signal), {name: 'AbortError'});
  await gate.entered;
  await assert.rejects(desk.inspection(taskInspection), {status: 429});
  await assert.rejects(peer.inspection(inspection), {status: 429});
  caller.abort();
  await pending;
  gate.resume();
  const expired = env.hold('state');
  const second = assert.rejects(desk.inspection(taskInspection), {status: 504});
  await expired.entered;
  env.advance(60_000);
  expired.resume();
  await second;
  const last = env.hold('state');
  const closing = assert.rejects(desk.inspection(inspection), {name: 'AbortError'});
  await last.entered;
  await desk.service.close();
  last.resume();
  await closing;
  await assert.rejects(desk.inspection(inspection), {status: 503});
  assert.deepEqual(env.scopes, Array(3).fill(accountId));
  assert.deepEqual(desk.service.stats(), idle);
  noInspectionWrites(env);
});

test('同户待确认、确认中及待核期间不启动只读核对，不领取额外许可', {timeout: 6000}, async t => {
  const env = await lab(t);
  emptyBrowser(t);
  const desk = env.configured();
  const {requestId} = await desk.operation(prepare(toggle));
  await assert.rejects(desk.inspection(inspection), {status: 409});
  const gate = env.hold('detail');
  env.disconnect();
  const result = desk.operation(confirm(requestId, null));
  await gate.entered;
  await assert.rejects(desk.inspection(taskInspection), {status: 409});
  gate.resume();
  assert.equal((await result).state, 'pending');
  await assert.rejects(desk.inspection(inspection), {status: 409});
  assert.deepEqual(desk.service.stats(), {...idle, pending: 1});
  assert.deepEqual(env.scopes, [accountId, accountId]);
  assert.deepEqual(env.actions(), ['prepare', 'commit']);
  assert.equal(env.writes().length, 1);
  assert.deepEqual(env.prompts, []);
});

function tlsIdentity() {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const der = (tag, ...fields) => {
    const value = Buffer.concat(fields), n = value.length;
    const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
    return Buffer.concat([Buffer.from([tag, ...size]), value]);
  };
  const seq = (...fields) => der(0x30, ...fields);
  const time = offset => der(0x18, Buffer.from(new Date(Date.now() + offset).toISOString().slice(0, 19).replace(/[-T:]/gu, '') + 'Z'));
  const name = seq(der(0x31, seq(der(6, Buffer.from('550403', 'hex')), der(12, Buffer.from('127.0.0.1')))));
  const algorithm = seq(der(6, Buffer.from('2a8648ce3d040302', 'hex')));
  const data = seq(der(2, Buffer.from([1])), algorithm, name, seq(time(-60_000), time(3_600_000)), name,
    publicKey.export({format: 'der', type: 'spki'}));
  const cert = seq(data, algorithm, der(3, Buffer.from([0]), sign('sha256', data, privateKey)));
  return {cert: '-----BEGIN CERTIFICATE-----\n' + cert.toString('base64').match(/.{1,64}/gu).join('\n') +
    '\n-----END CERTIFICATE-----\n', key: privateKey.export({type: 'pkcs8', format: 'pem'})};
}

function inspectionPage(startDay, endDay) {
  const dates = `<input readonly placeholder="请选择开始日期" value="${startDay}">
    <input readonly placeholder="请选择结束日期" value="${endDay}">`;
  const pager = `<div class="ovui-pagination"><span class="ovui-page-total">共 1 条记录</span>
    <span class="ovui-page-select"><input readonly value="10 条/页"></span>
    <ul class="ovui-page-turner"><li class="ovui-page-turner__item--active">1</li>
      <li class="ovui-page-turner__item--disabled"><span class="ovui-page-turner__next-icon">下一页</span></li></ul></div>`;
  const form = `<form class="oriented-control">
    <span>项目ID：${smart}</span><span>任务ID：${task}</span>
    <div><h3>任务名称</h3><textarea>只读核对任务</textarea></div>
    <div><h3>调控出价</h3><div role="radiogroup">
      <span class="ovui-radio-item ovui-radio-item--checked">按百分比</span><span class="ovui-radio-item">按绝对值</span></div>
      <div class="control-table">
        <div class="table-header"><div>当前项目设置</div><div>调控修改规则</div><div>调控任务设置</div></div>
        <div class="table-row"><div class="table-col">出价：20.00元</div>
          <div class="table-col">增幅<div class="oc-row-input-number"><input type="text" value="20.00">%</div></div>
          <div class="table-col">24.00 元</div></div></div></div>
    <button type="button" id="dismiss">取消</button><button type="submit">确定</button>
    </form>`;
  const drawer = `<aside class="ovui-drawer" role="dialog">
    <button id="close" data-auto-id="drawer-close-btn">关闭</button>
    <span class="tag-text-info__text">项目ID：${smart}</span>
    <div class="ovui-tabs__tab--active"><span data-e2e="project_detail_tab_control">调控</span></div>
    <div class="tab-content"><div role="radiogroup"><span class="ovui-radio-item ovui-radio-item--checked">定向溢价</span></div>
      <div class="adjustTask">${dates}<input placeholder="输入任务名称或ID"><input readonly aria-label="任务状态" value="全部">
        <table><thead><tr><th>开关</th><th>任务名称</th><th>任务ID</th><th>任务状态</th><th>操作</th></tr></thead>
          <tbody><tr><td class="td-switch"><div data-auto-id="oc-switch"><button class="ovui-switch" data-e2e="switch">
            <span class="ovui-switch__thumb--to-unchecked">关闭</span></button></div></td>
            <td>只读核对任务</td><td>${task}</td><td>未生效</td>
            <td><button id="settings" class="oc-promotion-operation-action-item">编辑</button></td></tr></tbody></table>
        ${pager}</div></div></aside>`;
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>隔离核对</title>
    <header class="navigator-ocean-navigator-user-account-info-description-default">ID：${accountId}</header>
    <div class="oc-promotion-tool-bar">${dates}</div>
    <section class="common-table-root">
      <input placeholder="输入项目ID或名称后回车搜索"><div class="oc-row-cascader"><input readonly value="不限"></div>
      <div data-e2e="project_more_filter__promotionMoreFilter"><button>更多筛选</button></div>
      <div class="ovui-table__head-wrapper"><table><thead><tr>
        <th class="ovui-th">项目名称</th><th class="ovui-th">开关</th></tr></thead></table></div>
      <div class="ovui-table__body-wrapper"><table><tbody><tr>
        <td><div class="oc-promotion-product-adinfo-id-wrap">ID：${smart}</div>
          <span class="oc-promotion-product-adinfo-more-info-text" id="details">素材</span>
          <div class="setting-item"><span>出价</span><span>20.00 元</span></div></td>
        <td class="td-switch"><div data-auto-id="oc-switch">
          <button class="ovui-switch ovui-switch--checked" data-e2e="switch">开启</button></div></td>
      </tr></tbody></table></div>${pager}
    </section>
    <script>
      window.actions = [];
      window.taskDates = null;
      for (const name of ['input', 'change', 'submit']) document.addEventListener(name, event => {
        event.preventDefault();
        window.actions.push(name);
      }, true);
      document.addEventListener('click', event => {
        window.actions.push(event.target.id);
        if (event.target.id === 'details') {
          history.replaceState({}, '', '/ad/web/std/manage/std-drawer/adjust/${smart}/2/tasks' + location.search);
          document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(drawer)});
        }
        if (event.target.id === 'settings') document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(form)});
        if (event.target.id === 'dismiss') document.querySelector('form').remove();
        if (event.target.id === 'close') {
          window.taskDates = [...document.querySelectorAll('.adjustTask input[placeholder$="日期"]')].map(input => input.value);
          document.querySelector('aside').remove();
          history.replaceState({}, '', '/ad/web/std/manage' + location.search);
        }
      });
    </script></html>`;
}

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
test('隔离 Chrome 与中心三次独立读取比对项目和任务，权限、场次或原值变化即丢弃页面结果', {
  timeout: 60_000, skip: !offline && '请使用启用 Playwright 的离线测试环境',
}, async t => {
  const env = await lab(t);
  const {readState} = env.configured();
  env.advance(Date.now() - env.now());
  const view = initial(env.now());
  view.controlAccountIds = [];
  const detail = view.accounts[0].detail;
  detail.standard[0].bidFen = 2000;
  Object.assign(detail.tasks[0], {bidFen: 2400, rate: 20, cpaBidRate: 20});
  const day = new Date(env.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  assert.equal(beijingDay(env.now()), day);
  const paths = [], errors = [];
  const encodedDay = '%2522' + day + '%2522';
  const path = '/ad/web/std/manage?aadvid=' + accountId + '&filter=%7B%7D&st=' + encodedDay + '&et=' + encodedDay;
  const server = createSecureServer(tlsIdentity(), (req, res) => {
    try {
      assert.equal(req.socket.remoteAddress, '127.0.0.1');
      assert.equal(req.headers.host, 'ad.oceanengine.com');
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.method, 'GET');
      if (req.url === '/favicon.ico') return res.writeHead(204).end();
      paths.push(req.url);
      assert.equal(req.url, path);
      const params = new URL(req.url, 'https://ad.oceanengine.com').searchParams;
      const dates = ['st', 'et'].map(key => {
        assert.deepEqual(params.getAll(key), ['%22' + day + '%22']);
        return JSON.parse(decodeURIComponent(params.get(key)));
      });
      assert.deepEqual(dates, [day, day]);
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; form-action 'none'"}).end(inspectionPage(...dates));
    } catch (error) {
      errors.push(error);
      res.writeHead(403).end();
    }
  });
  let browser, queue;
  t.after(async () => {
    try {
      await queue?.close();
      await browser?.close();
    } finally {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    assert.deepEqual(errors, []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-quic', '--no-proxy-server',
    '--host-resolver-rules=MAP ad.oceanengine.com 127.0.0.1:' + server.address().port + ', MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  queue = createBrowserQueue({openBrowser: () => browser.newContext({ignoreHTTPSErrors: true, serviceWorkers: 'block'})});
  async function compare(body, before, after) {
    env.change(current => Object.assign(current, view));
    if (before) env.change(before);
    const count = env.scopes.length;
    const signal = AbortSignal.timeout(12_000);
    return withInspection({body, profileId: '本机隔离档案', now: env.now, readState, signal}, request => {
      assert.deepEqual(Object.keys(request).sort(), ['accountId', 'day', 'edition', 'id', 'projectId', 'recheck', 'signal']);
      assert.equal(request.projectId, smart);
      assert.equal(request.day, day);
      assert.equal(env.scopes.length, count + 1);
      return queue.submit({accountId: request.accountId, kind: 'inspect', signal: request.signal}, async (context, active) => {
        await request.recheck(active);
        assert.equal(env.scopes.length, count + 2);
        await context.route('**/*', route => {
          if (new URL(route.request().url()).origin === 'https://ad.oceanengine.com') return route.continue();
          errors.push(new Error('隔离页面请求了范围外的地址'));
          return route.abort();
        });
        const page = await context.newPage();
        page.on('pageerror', error => errors.push(error));
        const {accountId, edition, id, projectId, day} = request;
        const observed = await runInspectionPage(page, {accountId, edition, id, projectId, day});
        assert.equal(page.url(), 'https://ad.oceanengine.com' + path);
        assert.deepEqual(await page.locator('.oc-promotion-tool-bar input[placeholder$="日期"]')
          .evaluateAll(inputs => inputs.map(input => input.value)), [day, day]);
        assert.deepEqual(await page.evaluate(() => globalThis.taskDates), edition === 'task' ? [day, day] : null);
        assert.deepEqual(await page.evaluate(() => globalThis.actions),
          body.edition === 'standard' ? [] : ['details', 'settings', 'dismiss', 'close']);
        if (after) env.change(after);
        return observed;
      });
    });
  }
  const project = {enabled: true, rate: null, parentBidFen: null, taskBidFen: null};
  const taskValues = {enabled: false, rate: 20, parentBidFen: 2000, taskBidFen: 2400};
  const base = {ok: true, projectId: smart, checkedAt: env.now()};
  assert.deepEqual(await compare(inspection, null, null), {...base, ...inspection, api: project, page: project, comparison: 'match'});
  assert.deepEqual(await compare(taskInspection, null, null), {
    ...base, ...taskInspection, api: taskValues, page: taskValues, comparison: 'match',
  });
  const missing = (_, detail) => { detail.tasks[0].enabled = detail.tasks[0].bidFen = null; };
  assert.deepEqual(await compare(taskInspection, missing, null), {...base, ...taskInspection,
    api: {...taskValues, enabled: null, taskBidFen: null}, page: taskValues, comparison: 'partial'});
  assert.deepEqual(await compare(taskInspection, (state, detail) => {
    missing(state, detail);
    detail.standard[0].bidFen++;
  }, null), {...base, ...taskInspection, api: {...taskValues, enabled: null, parentBidFen: 2001, taskBidFen: null},
    page: taskValues, comparison: 'different'});
  for (const [status, after] of [
    [403, state => { state.accounts[0].awemes = []; }],
    [409, (_, detail, room) => { room.startedAt--; }],
    [409, (_, detail) => { detail.standard[0].enabled = false; }],
    [409, (state, detail, room) => {
      room.accountIds.push('43');
      state.accounts.push({accountId: '43', awemes: [{awemeId}]});
    }],
    [429, state => { state.health.throttled = true; }],
    [504, () => env.advance(60_000)],
  ]) await assert.rejects(compare(inspection, null, after), {status}, String(after));
  assert.deepEqual(paths, Array(10).fill(path));
  assert.deepEqual(env.scopes, Array(30).fill(accountId));
  assert.equal(browser.contexts().length, 0);
  noInspectionWrites(env);
});
