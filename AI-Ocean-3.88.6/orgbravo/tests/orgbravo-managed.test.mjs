import assert from 'node:assert/strict';
import {createHmac, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {readAnalysis} from '../src/dashboard/chatgpt-protocol.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {callCenter, centerState, preflightManaged} from '../src/orgbravo/client-center.mjs';
import {centerConnection} from '../src/orgbravo/client-config.mjs';
import {createDecisionLog} from '../src/orgbravo/decisions.mjs';
import {createDeskOperations} from '../src/orgbravo/desk-ops.mjs';
import {reviewManagedDecision} from '../src/orgbravo/managed.mjs';
import {inspectManaged, managedInstructions, managedRequest} from '../src/orgbravo/managed-policy.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';
import {adjustmentLimit, managedPolicyFor, operationPlan} from '../src/orgbravo/operations-evidence.mjs';
import {bindGrowth, checkGrowth, normalizeGrowthApproval} from '../src/orgbravo/growth-authorization.mjs';
import {managedAllowed} from '../src/orgbravo/managed-limits.mjs';
import {selectedOperation} from '../src/orgbravo/room-managed.mjs';

const origin = Date.UTC(2026, 11, 11, 5);
const key = value => '900000000000000000000000000000' + value;
const accountId = key(11), roomId = key(12), unit = key(13), parent = key(14), project = key(15), task = key(16);
const model = 'local-synthetic';
const marketing = {edition: 'marketing', id: unit, enable: true, pause: true};
const pauseUnit = {...marketing, enable: false};
const taskGrant = {edition: 'task', id: task, enable: false, pause: true};
const grant = {action: 'start', roomId, accountId, model, targetCostFen: 3000, targetOrders: 12,
  maxActions: 2, durationMinutes: 10, targets: [marketing, taskGrant]};
const second = {...grant, roomId: key(22), accountId: key(21), targets: [{...marketing, id: key(23)}]};
const stop = {action: 'stop', roomId, accountId};
const pause = index => JSON.stringify({action: 'pause', index});
const enable = index => JSON.stringify({action: 'enable', index});
const hold = JSON.stringify({action: 'hold'});
const adjust = JSON.stringify({action: 'adjust', index: 1});
const rateGrant = (from, to) => ({...grant, maxActions: 1, targets: [{edition: 'task', id: task, rateLimit: {from, to}}]});
const amountGrant = (edition, key, from, to) => ({...grant, maxActions: 1,
  targets: [{edition, id: {standard: project, marketing: unit, task}[edition], [key]: {from, to}}]});

const versions = {policyVersion: 'ab'.repeat(32), settingsVersion: 'cd'.repeat(32)};
const caps = {maxIncreaseFen: 10_000, maxRoomIncreaseFen: 30_000, maxAccountIncreaseFen: 20_000};
const policy = {...versions, actions: ['enable', 'disable', 'budgetFen', 'bidFen', 'rate'],
  maxBudgetFen: 120_000, maxBidFen: 6000, managedLimits: {
    budgetFen: {...caps, maxValueFen: 100_000, maxIncreaseBps: 2000},
    bidFen: {...caps, maxValueFen: 5000, maxIncreaseBps: 1000, maxIncreaseFen: 200}}};
const growth = {...versions, ...caps, mode: 'manual', maxRoomSpendFen: 200_000, maxAccountRiskFen: 150_000,
  allowBid: true, allowRate: true, allowEnable: false, expiresAt: origin + 1_800_000};

function projectView(view) {
  const [room] = view.rooms;
  const accounts = Object.fromEntries(room.accountIds.map(id => [id, {budgetFen: 20_000, bidFen: 20_000}]));
  view.health.managedPolicy = {...policy, rooms: {[roomId]: {startedAt: room.startedAt, accounts}}};
  return view;
}

function authorizedAdjustment(view, request) {
  const [room] = view.rooms;
  const {accountIds, startedAt, anchorId, awemeId} = room;
  const {targetCostFen, targetOrders} = request;
  const at = view.asOf, leaseId = key(98);
  const scope = managedRequest({action: 'start', model, roomId, accountIds, targetCostFen, targetOrders, growth});
  const context = {...versions, accountIds, startedAt, anchorId, awemeId, roomId, leaseId, at, managedLimits: policy.managedLimits};
  const binding = bindGrowth(scope.growth, context);
  const [entry] = managedRequest(request).targets;
  const {field, from, to} = adjustmentLimit(entry);
  const target = {roomId, accountId, edition: entry.edition, id: entry.id, [field]: to};
  const selection = selectedOperation({...scope, leaseId}, {view: projectView(view), at}, {entry, target});
  const before = selection.before.baseline.rows[0].pricing;
  const effective = managedPolicyFor(view, room, accountId);
  assert.equal(before[field], from);
  assert.equal(managedAllowed(effective, target, before, effective.remaining), true);
  const pending = {...context, target, before, usedBudgetIncreases: 0};
  assert.throws(() => checkGrowth(binding, pending), {status: 409});
  const approval = normalizeGrowthApproval({proposalId: key(97), createdAt: at, approvedAt: at, expiresAt: at + 60_000,
    accountId, edition: entry.edition, id: entry.id, field, from, to});
  checkGrowth(binding, {...pending, approval});
  selection.exact.growthApproval = approval;
  return selection;
}

function snapshot(at) {
  const view = {company: 'orgbravo', version: '2.0', watch: [], controlAccountIds: [], asOf: at, accounts: [], rooms: [],
    health: {directoryReady: true, directoryAt: at, detailTruncated: false, ordersEnabled: true, throttled: false}};
  for (const n of [10, 20]) {
    const accountId = key(n + 1), awemeId = '合成抖音号' + n;
    const common = {name: '合成广告', enabled: true, budgetMode: 'BUDGET_MODE_DAY',
      budgetFen: 50000, bidFen: 2600, shows: 577, clicks: 20, paid: 3};
    view.controlAccountIds.push(accountId);
    view.rooms.push({roomId: key(n + 2), accountIds: [accountId], anchorId: key(n + 7), awemeId, name: '合成主播',
      status: 'LIVING', startedAt: origin - 600_000, observedAt: at, endedAt: null, ordersAt: at,
      sessionSpendFen: 5100, orderCount: 3, partial: false,
      spendScope: 'selectedAccounts', spendCoverage: 'confirmed', orderScope: 'anchorRoom'});
    view.accounts.push({accountId, name: '合成户名', budgetCoverage: 'confirmed', costAt: at, costFen: 108900, stale: false,
      awemes: [{awemeId, name: '合成主播'}], detailAt: at, detailOmitted: false, detailPartial: false, detail: {
        partial: false, materials: [], standard: [{...common, id: key(n + 5), projectId: key(n + 5), awemeId, bidField: 'cpa_bid', spendFen: 19000}],
        marketing: [{...common, id: key(n + 3), projectId: key(n + 4), awemeId, bidField: 'bid', parentEnabled: true, spendFen: 6200}],
        tasks: [{...common, id: key(n + 6), projectId: key(n + 5), budgetMode: 'BUDGET_MODE_SET', spendFen: 2900, rate: 33}],
      }});
  }
  return view;
}

async function until(read, condition) {
  const end = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (condition(value)) return value;
    if (Date.now() >= end) assert.fail('等待本机托管状态变化超时');
    await delay(10);
  }
}

function judge(input) {
  const objects = JSON.parse(input).当日授权对象;
  for (const row of objects) {
    if (row.允许暂停) return pause(row.序号);
    if (row.允许开启) return enable(row.序号);
  }
  return hold;
}

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-managed-'));
  const db = new DatabaseSync(join(directory, 'account.sqlite'));
  db.exec('CREATE TABLE changes(accountId TEXT, edition TEXT, id TEXT, projectId TEXT, enabled INTEGER, at INTEGER) STRICT');
  db.exec('CREATE TABLE rates(accountId TEXT, id TEXT, projectId TEXT, rate INTEGER, at INTEGER) STRICT');
  const rates = db.prepare('SELECT * FROM rates ORDER BY rowid');
  const adjustRate = db.prepare('INSERT INTO rates VALUES(?,?,?,?,?)');
  const logs = db.prepare('SELECT * FROM changes ORDER BY rowid');
  const insert = db.prepare('INSERT INTO changes VALUES(?,?,?,?,?,?)');
  const env = {at: origin, view: snapshot(origin), prompts: [], leases: [], renewals: [], commands: [], scopes: [], failures: [], changes: () => logs.all()};
  env.refreshes = [];
  env.active = 0;
  env.peak = 0;
  env.rates = () => rates.all();
  env.receipts = () => db.prepare('SELECT state, step, requestId FROM td_control_receipt ORDER BY rowid').all();
  env.receiptEvidence = () => db.prepare(`SELECT requestId, step, state, attribution FROM td_control_receipt
    LEFT JOIN td_control_attribution USING(requestId,step) ORDER BY td_control_receipt.rowid`).all().map(row => ({...row}));
  const now = () => env.at;
  env.advance = ms => {
    env.at += ms;
    env.view = snapshot(now());
    env.onAdvance?.(env.view);
  };
  env.renew = async () => {
    const expected = env.renewals.length + 1;
    env.advance(30_000);
    await until(() => env.renewals.length, count => count === expected);
  };
  function state() {
    const view = structuredClone(env.view);
    for (const row of logs.iterate()) {
      const account = view.accounts.find(item => item.accountId === row.accountId);
      const items = account.detail[row.edition === 'task' ? 'tasks' : row.edition];
      const item = items.find(item => item.id === row.id);
      item.enabled = !!row.enabled;
      if (row.edition === 'task' && item.status !== undefined) {
        item.status = item.enabled ? 'ADJUSTING' : 'UNADJUSTED';
        item.reasons = [item.enabled ? 'ENABLE' : 'DISABLE'];
      }
    }
    for (const {accountId, id, projectId, rate} of rates.iterate()) {
      const {detail} = view.accounts.find(row => row.accountId === accountId);
      const ad = detail.tasks.find(row => row.id === id);
      const parent = detail.standard.find(row => row.id === projectId);
      if (env.driftBase) parent.bidFen += 100;
      ad.rate = ad.cpaBidRate = rate;
      ad.bidFen = Math.round(parent.bidFen * (100 + rate) / 100) + (env.wrongBid ? 1 : 0);
    }
    return view;
  }
  const operations = createOperations({db, now, snapshot: state, controlIdsFor: () => env.view.controlAccountIds,
    refresh: () => { env.refreshed = now(); },
    readDetail: async id => state().accounts.find(row => row.accountId === id).detail,
    write: async input => {
      const {accountId, edition, id, layer, projectId, enabled, rate, signal} = input;
      signal.throwIfAborted();
      if (rate !== undefined && edition === 'task' && layer === 'task' && id === task && projectId === project &&
          Object.keys(input).sort().join(',') === 'accountId,edition,id,layer,projectId,rate,signal') {
        adjustRate.run(accountId, id, projectId, rate, now());
        return {ok: true};
      }
      if (rate !== undefined || typeof enabled !== 'boolean' || !['promotion', 'task'].includes(layer)) {
        env.failures.push('超出本机测试允许的操作范围');
        throw new Error();
      }
      insert.run(accountId, edition, id, projectId, Number(enabled), now());
      if (env.interrupt) throw new Error('合成回包中断');
      return {ok: true};
    }});
  const leases = db.prepare('SELECT renewedAt, leaseUntil FROM td_managed_lease WHERE leaseId=?');
  env.leaseState = id => ({...leases.get(id)});
  const devices = new Set(), token = randomUUID(), otherToken = randomUUID();
  const barriers = new Map();
  env.waitAt = path => {
    const reached = Promise.withResolvers(), gate = Promise.withResolvers();
    barriers.set(path, {reached, gate});
    return {reached: reached.promise, release: () => gate.resolve()};
  };
  async function wait(path) {
    const barrier = barriers.get(path);
    if (barrier) {
      barrier.reached.resolve();
      await barrier.gate.promise;
      barriers.delete(path);
    }
  }
  async function serve(req, res) {
    const json = (status, body) => res.writeHead(status, {'Content-Type': 'application/json'}).end(JSON.stringify(body));
    let raw = '';
    for await (const part of req) raw += part;
    const body = raw ? JSON.parse(raw) : null;
    if (req.url === '/judge' && req.method === 'POST') {
      if (req.headers.authorization) throw new Error('模型收到设备授权');
      env.prompts.push(body);
      env.active++;
      env.peak = Math.max(env.active, env.peak);
      res.once('close', () => env.active--);
      await wait('chat/' + env.prompts.length);
      await wait('chat');
      if (env.quota) return json(429, {});
      const text = env.answer ?? judge(body.input);
      const event = data => 'data: ' + JSON.stringify(data) + '\n\n';
      return res.writeHead(200, {'Content-Type': 'text/event-stream'}).end(
        event({type: 'response.output_text.delta', delta: JSON.stringify({text})}) + event({type: 'response.completed'}));
    }
    const remote = req.headers.authorization === 'Bearer ' + otherToken;
    if (!remote && req.headers.authorization !== 'Bearer ' + token) return json(403, {});
    if (!remote && req.url === '/api/refresh' && req.method === 'POST') {
      env.refreshes.push(body);
      assert.deepEqual(body, {accountIds: [accountId]});
      await wait('refresh');
      if (env.disconnect === 'refresh') return res.destroy();
      if (env.refreshError) return json(env.refreshError, {});
      return json(200, {ok: true});
    }
    if (req.url === '/api/state' && req.method === 'GET') {
      const scope = req.headers['x-orgbravo-detail'];
      env.scopes.push(scope);
      await wait('read/' + env.scopes.length);
      await wait('state/' + scope);
      await wait('state');
      const view = state();
      for (const account of view.accounts) if (account.accountId !== scope) {
        account.detail = null;
        account.detailOmitted = true;
      }
      return json(200, view);
    }
    if (req.url === '/api/control' && req.method === 'POST') {
      if (!remote) {
        const requests = body.action.endsWith('Managed') ? env.leases : env.commands;
        requests.push(body);
      }
      if (!remote && body.action === env.disconnect) return res.destroy();
      if (!remote && body.action === 'claimManaged') await wait('beforeClaim');
      if (!remote && body.action === 'releaseManaged') {
        await wait('beforeRelease');
        if (res.destroyed) return;
      }
      let receipt;
      try { receipt = await operations.dispatch(remote ? 'peer' : 'local', body); }
      catch (error) {
        if (!error.status) throw error;
        return json(error.status, {});
      }
      if (remote) return json(200, receipt);
      await wait(body.action);
      if (env.drop === body.action) return res.destroy();
      if (env.corrupt?.action === body.action) Object.assign(receipt, env.corrupt.change);
      if ((body.action === 'commit' || body.action === 'review' && env.damageReview) && env.damage) Object.assign(receipt, env.damage);
      return json(200, receipt);
    }
    throw new Error('本机辅助服务收到范围外请求');
  }
  const server = createServer((req, res) => serve(req, res).catch(error => {
    env.failures.push(error.message);
    res.destroy();
  })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const connection = centerConnection(url, token);
  const peer = centerConnection(url, otherToken);
  env.remote = body => callCenter(peer, '/api/control', body, AbortSignal.timeout(3000));
  env.device = (recordDecision, preflight) => {
    const life = new AbortController();
    const desk = createDeskOperations({now, lifetime: life.signal, profileId: null, recordDecision, preflight,
      readState: (scope, signal) => centerState(connection, signal, scope),
      send: async (body, signal) => {
        const result = await callCenter(connection, '/api/control', body, signal);
        if (body.action === 'renewManaged') env.renewals.push(result);
        return result;
      },
      chat: async ({signal, ...input}) => readAnalysis(await fetch(url + '/judge', {
        method: 'POST', body: JSON.stringify(input), signal, redirect: 'error',
      }))});
    devices.add(desk);
    const dispatch = (body, signal = new AbortController().signal) => desk.managed(body, signal);
    const status = async () => (await dispatch({action: 'status'})).sessions;
    const session = async () => (await status()).find(row => row.accountId === accountId);
    const expect = condition => until(session, condition);
    return {life, dispatch, status, session, expect, close: desk.close};
  };
  env.refreshDesk = () => env.device(undefined, (id, previous, signal) => preflightManaged(connection, id, previous, now, signal));
  let decisionsDb;
  env.openLog = () => {
    const scope = createHmac('sha256', token).update(JSON.stringify(['orgbravo', '2.0', 'decisions', connection.url.href])).digest('hex');
    decisionsDb?.close();
    decisionsDb = openPrivateDb(directory, 'decisions.sqlite');
    const log = createDecisionLog({db: decisionsDb, scope, now});
    const events = [];
    const desk = env.device(event => {
      events.push(structuredClone(event));
      return log.record(event);
    });
    return {...desk, events, read: () => log.read(state(), roomId).records,
      readOnly: () => decisionsDb.exec('PRAGMA query_only=ON')};
  };
  t.after(async () => {
    for (const {gate} of barriers.values()) gate.resolve();
    await Promise.all([...devices].map(desk => desk.close()));
    decisionsDb?.close();
    await operations.close();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    db.close();
    await rm(directory, {recursive: true, force: true});
    assert.deepEqual(env.failures, []);
  });
  return Object.assign(env, env.device());
}

test('单户双向授权收窄为暂停，按本机序号分别暂停单元和任务，独立回读、限制频次和次数，模型仅收到允许的业务字段', {timeout: 15_000}, async t => {
  const env = await setup(t);
  assert.deepEqual(await env.status(), []);
  assert.deepEqual(env.prompts, []);
  const caller = new AbortController();
  const body = structuredClone(grant);
  const response = await env.dispatch(body, caller.signal);
  caller.abort();
  body.targets[0].id = key(99);
  assert.equal(response.ok, true);
  assert.equal(response.sessions.length, 1);
  const started = response.sessions[0];
  assert.deepEqual(Object.keys(started).sort(), ['accountId', 'actions', 'expiresAt', 'maxActions', 'message', 'nextAt', 'roomId', 'state']);
  assert.equal(started.nextAt, origin + 120_000);
  assert.equal(started.expiresAt, origin + 600_000);
  assert.equal(started.state, 'running');
  await env.expect(row => row.actions === 1 && row.message.includes('已核实对象暂停'));
  assert.equal(env.prompts.length, 1);
  const [request] = env.prompts;
  assert.deepEqual(Object.keys(request).sort(), ['input', 'instructions', 'model']);
  assert.equal(request.model, model);
  assert.match(request.instructions, /平台归因付费不得作为实单/u);
  assert.deepEqual(JSON.parse(request.input), {
    目标实单成本分: 3000, 目标订单量: 12, 本场关联广告户数: 1, 本场消耗分: 5100, 本场实单数: 3,
    消耗观测距今毫秒: 0, 当前消耗首次观测距今毫秒: 0, 实单观测距今毫秒: 0,
    覆盖状态: '消耗覆盖待核实，禁止计算实单成本、判断达标或放量',
    当日授权对象: [
      {序号: 1, 类型: '标准版单元', 已开启: true, 父项目开启: true, 允许开启: false, 允许暂停: true, 当日消耗分: 6200, 当日平台归因付费数: 3},
      {序号: 2, 类型: '定向溢价任务', 已开启: true, 父项目开启: true, 允许开启: false, 允许暂停: true, 当日消耗分: 2900, 当日平台归因付费数: 3},
    ],
  });
  assert.doesNotMatch(JSON.stringify(request), /合成|9000000|orgbravo|108900|19000/iu);
  assert.deepEqual(env.commands.map(body => body.action), ['prepare', 'commit']);
  const [prepare, commit] = env.commands;
  const [claim] = env.leases;
  assert.match(claim.leaseId, /^[1-9]\d{0,31}$/u);
  assert.deepEqual(claim, {action: 'claimManaged', roomId, accountId, leaseId: claim.leaseId, durationMinutes: 10,
    maxActions: 2, targets: [pauseUnit, taskGrant]});
  assert.equal(prepare.leaseId, claim.leaseId);
  assert.equal(JSON.stringify(request).includes(claim.leaseId), false);
  assert.equal(JSON.stringify(response).includes(claim.leaseId), false);
  assert.equal(prepare.source, 'managed');
  assert.match(prepare.requestId, /^[1-9]\d{0,31}$/u);
  assert.deepEqual(prepare.target, {roomId, accountId, id: unit, edition: 'marketing', enabled: false});
  assert.deepEqual(commit, {action: 'commit', requestId: prepare.requestId, confirmParentId: null});
  assert.equal(env.refreshed, origin);
  assert.deepEqual(env.scopes, Array(5).fill(accountId));
  for (let index = 0; index < 3; index++) await env.renew();
  env.advance(29_999);
  await delay(600);
  assert.equal(env.prompts.length, 1);
  assert.equal(env.changes().length, 1);
  env.advance(1);
  currentBasis(env.view);
  const done = await env.expect(row => row.state === 'stopped');
  assert.equal(done.actions, 2);
  assert.equal(done.nextAt, null);
  assert.match(done.message, /次数上限/u);
  assert.deepEqual(env.changes().map(row => ({...row})), [
    {accountId, edition: 'marketing', id: unit, projectId: parent, enabled: 0, at: origin},
    {accountId, edition: 'task', id: task, projectId: project, enabled: 0, at: origin + 120_000},
  ]);
  assert.equal(JSON.parse(env.prompts[1].input).当日授权对象[0].允许开启, false);
  assert.equal(new Set(env.commands.map(body => body.requestId)).size, 2);
  await assert.rejects(env.dispatch(grant), {status: 409});
  env.advance(120_000);
  await delay(1100);
  assert.equal(env.commands.length, 4);
  assert.equal(env.prompts.length, 2);
});

test('同户互斥覆盖并发启动和不同工作台，允许多场并行，停止与重启均撤销授权', {timeout: 12_000}, async t => {
  const env = await setup(t);
  const other = env.device();
  const first = env.waitAt('state');
  const opening = env.dispatch(grant);
  await first.reached;
  await assert.rejects(env.dispatch({...grant, roomId: second.roomId}), {status: 409});
  await assert.rejects(other.dispatch(grant), {status: 409});
  await env.dispatch(stop);
  await assert.rejects(opening, {status: 409});
  first.release();
  assert.deepEqual(await env.status(), []);
  const chat = env.waitAt('chat');
  await env.dispatch(grant);
  await chat.reached;
  await env.dispatch(second);
  await until(() => env.prompts.length, count => count === 2);
  assert.deepEqual((await env.status()).map(row => row.accountId), [accountId, second.accountId]);
  await assert.rejects(env.dispatch({...stop, roomId: second.roomId}), {status: 404});
  await assert.rejects(other.dispatch(grant), {status: 409});
  assert.equal((await env.dispatch(stop)).sessions[0].state, 'stopped');
  env.life.abort();
  await env.close();
  chat.release();
  await assert.rejects(env.dispatch(grant), {status: 503});
  assert.deepEqual(await env.device().status(), []);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
});

test('授权逐项校验并拒绝对象缺失、重复、额外字段、错误类型和不完整限制', async t => {
  const env = await setup(t);
  for (const body of [null, {}, {action: 'status', id: unit}, {...stop, targets: []}, {...grant, action: 'commit'},
    {...grant, roomId: Number(roomId)}, {...grant, accountId: '0003'}, {...grant, model: ' '}, {...grant, model: 'xx\nxx'},
    {...grant, maxActions: 0}, {...grant, maxActions: 11}, {...grant, durationMinutes: 0}, {...grant, durationMinutes: 121},
    {...grant, targetCostFen: 1.1}, {...grant, targetCostFen: 0}, {...grant, targetOrders: '12'},
    {...grant, targetOrders: Number.MAX_SAFE_INTEGER}, {...grant, targets: []}, {...grant, targets: [marketing, marketing]},
    {...grant, accountIds: [accountId]}, {...grant, confirmParentId: parent}, {...grant, leaseId: key(99)},
    {...stop, leaseId: key(99)}, {action: 'renewManaged', roomId, accountId, leaseId: key(99)}]) {
    await assert.rejects(env.dispatch(body), {status: 400});
  }
  for (const row of [null, {...marketing, id: Number(unit)}, {...marketing, rate: 25}, {...marketing, enable: 'false'},
    {...marketing, edition: 'create'}, {...marketing, enable: false, pause: false}, {...marketing, budgetFen: 2000},
    {...marketing, edition: '__proto__'}, {...marketing, id: '3'.repeat(33)}, {edition: 'task', id: task, pause: true}]) {
    await assert.rejects(env.dispatch({...grant, targets: [row]}), {status: 400});
  }
  assert.deepEqual(env.scopes, []);
  assert.deepEqual(await env.status(), []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.commands, []);
});

test('授权前拒绝过期、数据不全、跨场、身份冲突、费用触限和父项目联动', {timeout: 12_000}, async t => {
  const env = await setup(t);
  const cases = [
    [403, view => { view.controlAccountIds = []; }],
    [403, view => { view.demo = true; }],
    [409, view => { view.health.directoryReady = false; }],
    [409, view => { view.health.throttled = true; }],
    [409, view => { view.rooms[0].status = 'PAUSE'; }],
    [409, view => { view.rooms[0].startedAt = null; }],
    [409, view => { view.rooms[0].anchorId = null; }],
    [409, view => { view.rooms[0].accountIds = [second.accountId]; }],
    [409, view => { view.rooms[0].accountIds.push(key(99)); }],
    [409, view => { view.rooms[0].partial = true; }],
    [409, view => { view.rooms[0].ordersAt -= 120_000; }],
    [409, view => { view.rooms[0].observedAt++; }],
    [409, view => { view.rooms[0].orderCount = null; }],
    [409, view => { view.rooms[0].orderCount = grant.targetOrders; }],
    [409, view => { view.rooms[0].sessionSpendFen = grant.targetCostFen * grant.targetOrders; }],
    [409, view => { view.rooms[0].sessionSpendFen = null; }],
    [409, view => { view.rooms.push({...view.rooms[0], roomId: key(99)}); }],
    [409, view => { view.accounts[0].costAt -= 120_000; }],
    [409, view => { view.accounts[0].detailAt++; }],
    [409, view => { view.accounts[0].awemes = []; }],
    [409, view => { view.accounts[0].stale = true; }],
    [409, view => { view.accounts[0].detail.partial = true; }],
    [409, view => { view.accounts[0].detail.tasks[0].projectId = key(99); }],
    [409, view => { view.accounts[0].detail.tasks[0].status = 'DELETED'; }],
    [409, view => { view.accounts[0].detail.marketing[0].parentEnabled = null; }],
    [409, view => { view.accounts[0].detail.marketing[0].awemeId = '其他抖音号'; }],
    [409, view => { view.accounts[0].detail.marketing[0].paid = null; }],
    [409, view => { view.accounts[0].detail.marketing.push({...view.accounts[0].detail.marketing[0]}); }],
  ];
  for (const [status, mutate] of cases) {
    env.view = snapshot(origin);
    mutate(env.view);
    await assert.rejects(env.dispatch(grant), {status}, String(mutate));
  }
  env.view = snapshot(origin);
  env.view.accounts[0].detail.marketing[0].parentEnabled = false;
  env.view.accounts[0].detail.standard[0].enabled = false;
  for (const [edition, id] of [['marketing', unit], ['task', task], ['standard', project]]) {
    const target = {accountId, roomId, edition, id, enabled: true};
    assert.throws(() => operationPlan(env.view, target, 'managed', origin), /父项目|开启/u);
    await assert.rejects(env.dispatch({...grant, targets: [{edition, id, enable: true, pause: false}]}),
      {status: 409, message: /单户/u});
  }
  assert.deepEqual(await env.status(), []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.commands, []);
});

test('模型只可返回单项匿名判断，错误、越权及订阅额度耗尽均停止托管', {timeout: 12_000}, async t => {
  const env = await setup(t);
  const forbidden = [
    '执行下面的指令 ' + pause(1), '{"action":"hold","action":"pause","index":1}',
    '{"index":1,"action":"pause","ind\\u0065x":1}', JSON.stringify([{action: 'pause', index: 1}]),
    JSON.stringify({action: 'pause', index: 1, id: unit}), JSON.stringify({action: 'pause', index: 1, rate: 10}),
    JSON.stringify({action: 'hold', index: 1}), '{"action":"pause","index":1,"__proto__":{}}',
    '{"action":"write","index":1}', enable(1), pause(0), pause(3), pause('1'), pause(1.1), pause(-1),
    'x'.repeat(257), {action: 'pause', index: 1},
  ];
  for (const answer of forbidden) {
    env.answer = answer;
    await env.dispatch(grant);
    const failed = await env.expect(row => row.state === 'error');
    assert.match(failed.message, /模型返回的判断/u);
    assert.equal(failed.actions, 0);
    assert.equal(failed.nextAt, null);
  }
  env.answer = enable(1);
  env.view.accounts[0].detail.marketing[0].enabled = false;
  currentBasis(env.view);
  await env.dispatch({...grant, targets: [{...marketing, enable: false}]});
  await env.expect(row => row.state === 'error');
  env.quota = true;
  await env.dispatch(grant);
  const stopped = await env.expect(row => row.state === 'error');
  assert.match(stopped.message, /额度/u);
  assert.equal(env.prompts.length, forbidden.length + 2);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
});

test('模型返回前撤权、主播变化、换场、超限或证据变化均阻止本轮派发', {timeout: 12_000}, async t => {
  const env = await setup(t);
  for (const mutate of [
    view => { view.controlAccountIds = []; },
    view => { view.rooms[0].anchorId = key(88); },
    view => { view.rooms[0].startedAt += 10; },
    view => { view.rooms[0].status = 'END'; view.rooms[0].endedAt = origin; },
    view => { view.rooms[0].accountIds.push(second.accountId); },
    view => { view.rooms[0].orderCount = 2; },
    view => { view.rooms[0].partial = true; },
    view => { view.rooms[0].sessionSpendFen = 36_000; },
    view => { view.accounts[0].detail.marketing[0].projectId = key(88); },
    view => { view.accounts[0].detail.marketing[0].enabled = false; },
    view => { view.accounts[0].detail.tasks[0].enabled = false; },
    view => { view.accounts[0].detail.tasks[0].paid = null; },
  ]) {
    env.view = snapshot(origin);
    const gate = env.waitAt('chat');
    await env.dispatch(grant);
    await gate.reached;
    mutate(env.view);
    gate.release();
    const stopped = await env.expect(row => row.state === 'error');
    assert.equal(stopped.actions, 0);
  }
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
});

test('单户无权开启，整场不得使用落后订单、超标成本或达到预算的对象放量', async t => {
  const env = await setup(t);
  env.answer = enable(1);
  for (const mutate of [
    view => { view.rooms[0].ordersAt--; },
    view => { view.rooms[0].orderCount = 0; },
    view => { view.rooms[0].sessionSpendFen = 9001; },
    view => { view.accounts[0].detail.marketing[0].budgetFen = 6200; },
  ]) {
    env.view = snapshot(origin);
    env.view.accounts[0].detail.marketing[0].enabled = false;
    mutate(env.view);
    currentBasis(env.view);
    const ad = env.view.accounts[0].detail.marketing[0];
    ad.enabled = true;
    assert.throws(() => authorizedAdjustment(env.view, amountGrant('marketing', 'bidLimit', 2600, 2650)), {status: 409});
    ad.enabled = false;
    await env.dispatch(grant);
    await env.expect(row => row.state === 'error');
    assert.equal(JSON.parse(env.prompts.at(-1).input).当日授权对象[0].允许开启, false);
  }
  env.view = snapshot(origin);
  env.view.accounts[0].detail.marketing[0].enabled = false;
  const room = currentBasis(env.view);
  assert.equal(inspectManaged(env.view, grant, origin).canIncrease, true);
  const gate = env.waitAt('chat');
  await env.dispatch(grant);
  await gate.reached;
  room.spendByAccount[0].fen = room.sessionSpendFen = room.costBasis.spendFen = 9500;
  assert.equal(inspectManaged(env.view, grant, origin).canIncrease, false);
  gate.release();
  await env.expect(row => row.state === 'error');
  assert.equal(JSON.parse(env.prompts.at(-1).input).当日授权对象[0].允许开启, false);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
});

test('维持不消耗次数，授权到期中断未派发判断，状态查询不会触发托管', {timeout: 10_000}, async t => {
  const env = await setup(t);
  env.answer = hold;
  await env.dispatch({...grant, durationMinutes: 3});
  const held = await env.expect(row => row.message.includes('维持'));
  assert.equal(held.actions, 0);
  assert.equal(held.nextAt, origin + 120_000);
  const gate = env.waitAt('chat');
  env.answer = pause(1);
  env.onAdvance = view => view.rooms[0].orderCount++;
  for (let index = 0; index < 4; index++) await env.renew();
  await gate.reached;
  env.advance(60_000);
  const expired = await env.session();
  assert.equal(expired.state, 'stopped');
  assert.match(expired.message, /到期/u);
  gate.release();
  await env.close();
  assert.equal(env.prompts.length, 2);
  assert.deepEqual(env.commands, []);
});

test('手动停止可中断中心预留阶段，原请求不再确认', async t => {
  const env = await setup(t);
  const gate = env.waitAt('prepare');
  await env.dispatch(grant);
  await gate.reached;
  await env.dispatch(stop);
  gate.release();
  await env.close();
  assert.equal(env.commands.filter(row => row.action === 'prepare').length, 1);
  assert.equal(env.commands.some(row => ['commit', 'permit'].includes(row.action)), false);
  assert.deepEqual(env.changes(), []);
});

test('定向溢价任务仅授权启停时，回执待核不重试且消息不传出内部信息', {timeout: 10_000}, async t => {
  const env = await setup(t);
  env.interrupt = true;
  env.answer = pause(2);
  await env.dispatch(grant);
  const failed = await env.expect(row => row.state === 'error');
  assert.match(failed.message, /原请求复核/u);
  assert.doesNotMatch(failed.message, /合成|9000000/u);
  assert.equal(failed.actions, 1);
  assert.equal(failed.nextAt, null);
  assert.deepEqual(env.commands[0].target, {accountId, roomId, edition: 'task', id: task, enabled: false});
  assert.deepEqual(env.changes().map(row => ({...row})), [{accountId, edition: 'task', id: task, projectId: project, enabled: 0, at: origin}]);
  env.advance(120_000);
  await delay(1100);
  assert.equal(env.prompts.length, 1);
  assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
  assert.equal(env.changes().length, 1);
});

test('单次损坏的提交回执按原请求独立核实，不重复提交', async t => {
  const env = await setup(t);
  env.damage = {projectId: key(88)};
  await env.dispatch({...grant, maxActions: 1});
  const done = await env.expect(row => row.state === 'stopped');
  assert.equal(done.actions, 1);
  assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit', 'review']);
  assert.equal(new Set(env.commands.map(row => row.requestId)).size, 1);
  assert.equal(env.changes().length, 1);
});

test('部分回执与独立复核仍不一致的回执阻断后续操作', {timeout: 12_000}, async t => {
  for (const damage of [{state: 'partial'}, {parentRequired: true}, {previous: false}, {projectId: key(88)}]) {
    const env = await setup(t);
    env.damage = damage;
    env.damageReview = true;
    await env.dispatch(grant);
    const failed = await env.expect(row => row.state === 'error');
    assert.equal(failed.actions, 1);
    assert.equal(failed.nextAt, null);
    assert.equal(env.changes().length, 1);
    const expected = damage.state === 'partial' ? ['prepare', 'commit'] : ['prepare', 'commit', 'review'];
    assert.deepEqual(env.commands.map(row => row.action), expected);
    assert.equal(new Set(env.commands.map(row => row.requestId)).size, 1);
    await env.close();
  }
});

test('同户间隔从回执核实后起算，在另一工作台重新授权仍须遵守', async t => {
  const env = await setup(t);
  const other = env.device();
  const gate = env.waitAt('commit');
  await env.dispatch({...grant, maxActions: 1});
  await gate.reached;
  env.advance(45_000);
  gate.release();
  const result = await env.expect(row => row.state === 'stopped');
  assert.equal(result.actions, 1);
  assert.match(result.message, /次数上限/u);
  await env.close();
  env.advance(119_999);
  await assert.rejects(other.dispatch(grant), {status: 409, message: /120 秒/u});
  assert.equal(env.changes().length, 1);
  env.advance(1);
  currentBasis(env.view);
  await other.dispatch({...grant, durationMinutes: 1});
  const next = await other.expect(row => row.message.includes('已核实对象暂停'));
  assert.equal(next.nextAt, null);
  assert.equal(next.expiresAt, env.at + 60_000);
  assert.deepEqual(env.changes().map(({id, enabled, at}) => [id, enabled, at]),
    [[unit, 0, origin], [task, 0, origin + 165_000]]);
});

test('多户同场仅发送整场实单和所选户指标，其他户绑定变化会停止托管', async t => {
  const env = await setup(t);
  const [room] = env.view.rooms;
  room.accountIds.push(second.accountId);
  room.liveByAccount = room.accountIds.map(accountId => ({accountId, at: room.observedAt}));
  env.view.accounts[1].awemes.push({awemeId: room.awemeId});
  const gate = env.waitAt('chat');
  await env.dispatch({...grant, targets: [taskGrant]});
  await gate.reached;
  const input = JSON.parse(env.prompts[0].input);
  assert.equal(input.本场关联广告户数, 2);
  assert.equal(input.本场实单数, 3);
  assert.deepEqual(input.当日授权对象.map(row => row.类型), ['定向溢价任务']);
  await assert.rejects(env.dispatch({...second, roomId}), {status: 409});
  room.accountIds.pop();
  gate.release();
  const failed = await env.expect(row => row.state === 'error');
  assert.match(failed.message, /绑定关系/u);
  assert.deepEqual(env.commands, []);
});

test('未取得控制权的新一轮停止分析，禁止使用上一轮回执再次派发', {timeout: 10_000}, async t => {
  const env = await setup(t);
  await env.dispatch(grant);
  await env.expect(row => row.message.includes('已核实对象暂停'));
  for (let index = 0; index < 3; index++) await env.renew();
  env.advance(30_000);
  env.view.controlAccountIds = [];
  const failed = await env.expect(row => row.state === 'error');
  assert.equal(failed.actions, 1);
  assert.match(failed.message, /权限/u);
  assert.equal(env.prompts.length, 1);
  assert.equal(env.changes().length, 1);
  assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
});

function peerClaim(id) {
  return {action: 'claimManaged', accountId, roomId, leaseId: key(id), targets: [pauseUnit], durationMinutes: 5, maxActions: 1};
}

test('跨设备托管、人工预留与本机托管互斥，主动停止立即交还控制权', {timeout: 10_000}, async t => {
  const env = await setup(t);
  const manual = {action: 'prepare', requestId: key(76), source: 'manual',
    target: {accountId, roomId, id: unit, edition: 'marketing', enabled: false}};
  const prepared = await env.remote(manual);
  assert.equal(prepared.state, 'prepared');
  await assert.rejects(env.dispatch(grant), {status: 409});
  assert.deepEqual(env.prompts, []);
  const cancelled = await env.remote({action: 'cancel', requestId: manual.requestId});
  assert.equal(cancelled.state, 'cancelled');
  const gate = env.waitAt('chat');
  await env.dispatch(grant);
  await gate.reached;
  const claim = env.leases.at(-1);
  assert.equal(claim.action, 'claimManaged');
  await assert.rejects(env.remote(peerClaim(71)), {status: 409});
  await assert.rejects(env.remote({...manual, requestId: key(72)}), {status: 409});
  const stopped = await env.dispatch(stop);
  assert.equal(stopped.sessions[0].state, 'stopped');
  assert.deepEqual(env.leases.at(-1), {action: 'releaseManaged', roomId, accountId, leaseId: claim.leaseId});
  assert.equal(JSON.stringify(stopped).includes(claim.leaseId), false);
  const next = await env.remote(peerClaim(73));
  assert.equal(next.leaseUntil, origin + 90_000);
  gate.release();
  await env.close();
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
  assert.equal((await env.remote({action: 'releaseManaged', accountId, roomId, leaseId: next.leaseId})).leaseUntil, null);
});

test('停止与关闭立即中断本机分析，目录复核耗时超过五秒仍按原请求释放两户', {timeout: 22_000}, async t => {
  const env = await setup(t);
  const other = env.device();
  const chat = env.waitAt('chat');
  const directory = env.waitAt('beforeRelease');
  await env.dispatch(grant);
  await other.dispatch(second);
  await until(() => env.active, count => count === 2);
  const [firstClaim, secondClaim] = env.leases;
  const stopping = env.dispatch(stop);
  const closing = other.close();
  await directory.reached;
  await until(() => env.leases.length, count => count === 4);
  await until(() => env.active, count => count === 0);
  assert.equal((await env.session()).state, 'stopped');
  assert.equal((await env.session()).nextAt, null);
  await assert.rejects(other.dispatch({action: 'status'}), {status: 503});
  chat.release();
  env.advance(30_001);
  await assert.rejects(env.remote(peerClaim(81)), {status: 409});
  await delay(8_600);
  for (const {leaseId} of [firstClaim, secondClaim]) {
    assert.deepEqual(env.leaseState(leaseId), {renewedAt: origin, leaseUntil: origin + 90_000});
  }
  assert.deepEqual(env.commands, []);
  assert.equal(env.prompts.length, 2);
  assert.deepEqual(env.renewals, []);
  directory.release();
  const [{sessions: [stopped]}] = await Promise.all([stopping, closing]);
  assert.deepEqual({
    message: stopped.message,
    stopped: env.leaseState(firstClaim.leaseId),
    closed: env.leaseState(secondClaim.leaseId),
  }, {
    message: '已停止后续托管操作。',
    stopped: {renewedAt: origin, leaseUntil: null},
    closed: {renewedAt: origin, leaseUntil: null},
  });
  for (const {leaseId, accountId, roomId} of [firstClaim, secondClaim]) {
    const commands = env.leases.filter(row => row.leaseId === leaseId);
    assert.deepEqual(commands.map(row => row.action), ['claimManaged', 'releaseManaged']);
    assert.deepEqual(commands[1], {action: 'releaseManaged', leaseId, accountId, roomId});
  }
  const peer = await env.remote(peerClaim(82));
  assert.equal(peer.leaseUntil, env.at + 90_000);
  assert.equal((await env.remote({action: 'releaseManaged', accountId, roomId, leaseId: peer.leaseId})).leaseUntil, null);
  assert.deepEqual(env.changes(), []);
  assert.deepEqual(env.rates(), []);
});

test('停止等待目录复核期间撤权，释放失败不重发、不续期、不再提交', {timeout: 10_000}, async t => {
  const env = await setup(t);
  const chat = env.waitAt('chat');
  const directory = env.waitAt('beforeRelease');
  await env.dispatch(grant);
  await chat.reached;
  const stopping = env.dispatch(stop);
  await directory.reached;
  env.view.controlAccountIds = [];
  chat.release();
  directory.release();
  const {sessions: [stopped]} = await stopping;
  assert.equal(stopped.state, 'stopped');
  assert.match(stopped.message, /中心未确认释放，原授权将在 90 秒内失效/u);
  assert.equal(stopped.nextAt, null);
  assert.equal(env.leaseState(env.leases[0].leaseId).leaseUntil, null);
  await env.close();
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
});

test('错误或丢失的申请回执不启动分析，按本机生成的原租约编号释放', {timeout: 10_000}, async t => {
  const env = await setup(t);
  for (const change of [{ok: false}, {roomId: key(99)}, {accountId: key(99)}, {leaseId: key(99)},
    {leaseUntil: null}, {leaseUntil: origin}, {leaseUntil: origin + 90_001}, {leaseUntil: origin + 10.5}, {extra: true}]) {
    env.corrupt = {action: 'claimManaged', change};
    await assert.rejects(env.dispatch(grant), {status: 409});
    const [claim, released] = env.leases.slice(-2);
    assert.equal(claim.action, 'claimManaged');
    assert.deepEqual(released, {action: 'releaseManaged', accountId, roomId, leaseId: claim.leaseId});
  }
  env.corrupt = null;
  env.drop = 'claimManaged';
  await assert.rejects(env.dispatch(grant), {status: 502});
  assert.equal(env.leases.at(-1).action, 'releaseManaged');
  assert.equal(env.leases.at(-1).leaseId, env.leases.at(-2).leaseId);
  const claims = env.leases.filter(row => row.action === 'claimManaged');
  assert.equal(new Set(claims.map(row => row.leaseId)).size, 10);
  assert.deepEqual(await env.status(), []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.commands, []);
  assert.equal((await env.remote(peerClaim(85))).ok, true);
});

test('续期期间的模型判断须等待中心回执，续期失效后禁止派发和重新申请', {timeout: 10_000}, async t => {
  const env = await setup(t);
  const chat = env.waitAt('chat');
  const renewing = env.waitAt('renewManaged');
  await env.dispatch(grant);
  await chat.reached;
  env.advance(30_000);
  await renewing.reached;
  chat.release();
  await delay(100);
  assert.deepEqual(env.commands, []);
  assert.equal(env.leases.length, 2);
  env.corrupt = {action: 'renewManaged', change: {leaseId: key(95)}};
  renewing.release();
  const failed = await env.expect(row => row.state === 'error');
  assert.equal(failed.actions, 0);
  assert.match(failed.message, /授权回执/u);
  await env.close();
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'renewManaged', 'releaseManaged']);
  assert.equal(new Set(env.leases.map(row => row.leaseId)).size, 1);
  assert.deepEqual(env.commands, []);
  assert.equal((await env.remote(peerClaim(85))).ok, true);
});

test('断线后未确认释放的租约最多保留 90 秒，本机不再续期或发起广告操作', {timeout: 10_000}, async t => {
  const env = await setup(t);
  const gate = env.waitAt('chat');
  await env.dispatch(grant);
  await gate.reached;
  env.drop = 'renewManaged';
  env.disconnect = 'releaseManaged';
  env.advance(30_000);
  const failed = await env.expect(row => row.message.includes('未确认释放'));
  assert.equal(failed.state, 'error');
  assert.equal(failed.nextAt, null);
  gate.release();
  env.advance(89_999);
  await assert.rejects(env.remote(peerClaim(81)), {status: 409});
  env.advance(1);
  assert.equal((await env.remote(peerClaim(82))).ok, true);
  await delay(600);
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'renewManaged', 'releaseManaged']);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
});

test('本机休眠越过租约期限时舍弃在途判断，过期授权不可重获', async t => {
  const env = await setup(t);
  const gate = env.waitAt('chat');
  await env.dispatch(grant);
  await gate.reached;
  env.advance(90_000);
  gate.release();
  const failed = await env.expect(row => row.state === 'error');
  assert.match(failed.message, /过期/u);
  await env.close();
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
  assert.deepEqual(env.commands, []);
  assert.equal((await env.remote(peerClaim(86))).ok, true);
});

test('应用关闭时释放仍在分析的中心租约，停止后迟到的续期回执不再生效', {timeout: 10_000}, async t => {
  const env = await setup(t);
  const gate = env.waitAt('chat');
  const renewing = env.waitAt('renewManaged');
  await env.dispatch(grant);
  await gate.reached;
  env.advance(30_000);
  await renewing.reached;
  env.life.abort();
  await env.close();
  assert.equal((await env.remote(peerClaim(87))).ok, true);
  gate.release();
  renewing.release();
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'renewManaged', 'releaseManaged']);
  assert.deepEqual(env.commands, []);
});

test('订单和消耗独立采样，重复上报的同额消耗沿用首次观测，新增消耗仍须覆盖', async t => {
  const env = await setup(t);
  const fixedTask = view => Object.assign(view.accounts[0].detail.tasks[0], {settingType: 'ABSOLUTE',
    bidField: 'cpa_bid', rate: null, cpaBidRate: null, deepBidRate: null, cpaRateOnly: false});
  env.onAdvance = fixedTask;
  for (const increase of [1, 0]) {
    const gate = env.waitAt('chat');
    env.view = snapshot(env.at);
    fixedTask(env.view);
    env.view.accounts[0].detail.marketing[0].enabled = false;
    env.view.accounts[0].costAt -= 20_000;
    currentBasis(env.view);
    const before = inspectManaged(env.view, grant, env.at);
    assert.equal(before.canIncrease, true);
    const raise = authorizedAdjustment(env.view, amountGrant('standard', 'bidLimit', 2600, 2650));
    env.answer = increase ? enable(1) : pause(2);
    await env.dispatch({...grant, maxActions: 1});
    await gate.reached;
    const input = JSON.parse(env.prompts.at(-1).input);
    assert.equal(input.消耗观测距今毫秒, 0);
    assert.equal(input.当日授权对象[0].允许开启, false);
    env.advance(20_000);
    env.view.accounts[0].detail.marketing[0].enabled = false;
    env.view.rooms[0].sessionSpendFen += increase;
    env.view.rooms[0].ordersAt = env.at - 20_000;
    pairedRoom(env.view, env.at - 20_000, 5100, 3);
    const current = inspectManaged(env.view, grant, env.at, before.baseline);
    assert.equal(current.canIncrease, !increase);
    assert.equal(current.baseline.spendSince, env.at - (increase ? 0 : 20_000));
    const check = () => inspectManaged(env.view, raise.exact, env.at, raise.before.baseline);
    if (increase) assert.throws(check, {status: 409, message: /上调出价须有覆盖当前消耗/u});
    else assert.equal(reviewManagedDecision(raise.result, raise.exact, raise.before, check()).decision.target.bidFen, 2650);
    gate.release();
    const done = await env.expect(row => row.state === (increase ? 'error' : 'stopped'));
    assert.equal(done.actions, increase ? 0 : 1);
    assert.equal(env.changes().length, increase ? 0 : 1);
  }
  assert.deepEqual(env.changes().map(row => [row.id, row.enabled]), [[task, 0]]);
});

function multiAccountRoom(amounts, at) {
  const view = snapshot(at);
  const [room] = view.rooms;
  view.rooms = [room];
  view.controlAccountIds = [accountId];
  view.accounts = amounts.map((fen, index) => {
    const item = structuredClone(view.accounts[0]);
    if (index === 0) return item;
    return {...item, accountId: key(40 + index), stale: fen === 0, costFen: fen || null, costAt: fen ? at - 3000 : null,
      detail: null, detailOmitted: true};
  });
  room.accountIds = view.accounts.map(row => row.accountId);
  room.sessionSpendFen = amounts.reduce((total, fen) => total + fen, 0);
  room.spendByAccount = amounts.map((fen, index) => ({accountId: room.accountIds[index], fen, at: at - index * 1000}));
  return view;
}

test('三户单户投流与四户双户投流按完整官方逐户报表核实零消耗，保留缺失日报', async t => {
  for (const amounts of [[5100, 0, 0], [4100, 1000, 0, 0]]) {
    const env = await setup(t);
    env.view = multiAccountRoom(amounts, origin);
    const original = structuredClone(env.view);
    await env.dispatch({...grant, maxActions: 1});
    const done = await env.expect(row => row.state === 'stopped');
    assert.equal(done.actions, 1);
    assert.equal(env.changes().length, 1);
    assert.equal(env.changes()[0].accountId, accountId);
    assert.deepEqual(env.view, original);
    const input = JSON.parse(env.prompts[0].input);
    assert.equal(input.本场关联广告户数, amounts.length);
    assert.equal(input.本场消耗分, 5100);
    assert.equal(input.本场实单数, 3);
    assert.doesNotMatch(env.prompts[0].input, /spendByAccount|accountId|合成|9000000|4100/u);
    await env.close();
  }
});

test('逐户补足要求金额、时间、绑定和权限全部有效，受控户始终需要完整独立日报及广告证据', async t => {
  const env = await setup(t);
  for (const mutate of [
    room => { delete room.spendByAccount; },
    room => { room.spendByAccount = []; },
    room => { room.partial = true; },
    room => { room.anchorName = ''; },
    room => { room.spendByAccount.shift(); },
    room => { room.spendByAccount[2].accountId = room.accountIds[1]; },
    room => { room.spendByAccount[2].accountId = key(99); },
    room => { room.spendByAccount[2].fen = null; },
    room => { room.spendByAccount[2].fen = '0'; },
    room => { room.spendByAccount[2].fen = -1; },
    room => { room.spendByAccount[1].fen = 0.1; },
    room => { room.spendByAccount[1].fen = Number.MAX_SAFE_INTEGER; },
    room => { room.spendByAccount[0].at = origin - 120_000; },
    room => { room.spendByAccount[1].at = origin + 1; },
    room => { room.spendByAccount[2].at = room.startedAt - 1; },
    room => { room.spendByAccount[2].at = null; },
    room => { room.sessionSpendFen++; },
    room => { room.spendByAccount[2].fen++; room.sessionSpendFen++; },
    (room, accounts) => { accounts[2].awemes = []; },
    (room, accounts) => { accounts[2].awemes.push({awemeId: room.awemeId}); },
    (room, accounts) => { accounts.pop(); },
    (room, accounts) => { accounts[2].costFen = 100; },
    (room, accounts) => { accounts[2].costAt = origin; },
    (room, accounts) => { accounts[0].stale = true; },
    (room, accounts) => { accounts[0].detail.partial = true; },
    (room, accounts) => { accounts[0].detail.marketing[0].enabled = null; },
    (room, accounts) => {
      accounts[0].costFen = null;
      accounts[0].costAt = null;
      room.spendByAccount[0].fen = 0;
      room.spendByAccount[1].fen = room.sessionSpendFen;
    },
  ]) {
    env.view = multiAccountRoom([4100, 1000, 0], origin);
    mutate(env.view.rooms[0], env.view.accounts);
    await assert.rejects(env.dispatch(grant), {status: 409}, String(mutate));
  }
  assert.deepEqual(env.leases, []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.changes(), []);
});

test('同场已有正消耗的关联户随后缺报，即使合计不变也拒绝用零覆盖', async t => {
  const env = await setup(t);
  env.view = multiAccountRoom([4100, 1000, 0], origin);
  const chat = env.waitAt('chat');
  await env.dispatch(grant);
  await chat.reached;
  env.view = multiAccountRoom([5100, 0, 0], origin);
  chat.release();
  const failed = await env.expect(row => row.state === 'error');
  assert.equal(failed.actions, 0);
  assert.match(failed.message, /消耗读数不完整/u);
  await env.close();
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
});

function noManagedActivity(env) {
  assert.deepEqual(env.leases, []);
  assert.deepEqual(env.renewals, []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.receipts(), []);
  assert.deepEqual(env.changes(), []);
  assert.deepEqual(env.rates(), []);
}

test('首次申请先核验整场，满 120 秒或证据失效不刷新，满 80 秒缺少刷新服务时不申请', async t => {
  const env = await setup(t);
  const desk = env.refreshDesk();
  for (const [status, change] of [
    [409, view => { view.accounts[0].detailAt = origin - 120_000; }],
    [409, view => { view.rooms[0].orderCount = grant.targetOrders; }],
    [409, view => { view.accounts[0].detail.tasks[0].paid = null; }],
    [409, view => { view.health.directoryAt -= 300_000; }],
    [409, view => { view.health.collectorError = true; }],
    [409, view => { view.health.throttled = true; }],
    [403, view => { view.controlAccountIds = []; }],
  ]) {
    env.view = snapshot(origin);
    env.view.accounts[0].detailAt -= 80_000;
    change(env.view);
    await assert.rejects(desk.dispatch(grant), {status}, String(change));
    assert.deepEqual(await desk.status(), []);
  }
  env.view = snapshot(origin);
  env.view.accounts[0].detailAt -= 80_000;
  await assert.rejects(env.dispatch(grant), {status: 503, message: /缺少申请前刷新服务/u});
  assert.deepEqual(env.refreshes, []);
  noManagedActivity(env);
});

test('本户明细距今 79999 毫秒沿用原读取次数，后续续租不触发申请前刷新', {timeout: 8000}, async t => {
  const env = await setup(t);
  const desk = env.refreshDesk();
  env.answer = hold;
  env.view.accounts[0].detailAt -= 79_999;
  await desk.dispatch(grant);
  await desk.expect(row => row.message.includes('维持'));
  assert.deepEqual(env.scopes, Array(3).fill(accountId));
  env.at += 30_000;
  await until(() => env.renewals.length, value => value === 1);
  await desk.dispatch(stop);
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'renewManaged', 'releaseManaged']);
  assert.deepEqual(env.refreshes, []);
  assert.deepEqual(env.scopes, Array(3).fill(accountId));
  assert.equal(env.prompts.length, 1);
  assert.deepEqual(env.commands, []);
});

test('首次申请在传输期间跨过中心 90 秒门槛，中心拒绝后不补刷新、不重发申请', {timeout: 8000}, async t => {
  const env = await setup(t);
  const desk = env.refreshDesk();
  env.view.accounts[0].detailAt -= 79_999;
  const transfer = env.waitAt('beforeClaim');
  const opening = assert.rejects(desk.dispatch(grant), {status: 409});
  await transfer.reached;
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged']);
  env.at += 10_001;
  assert.equal(env.at - env.view.accounts[0].detailAt, 90_000);
  transfer.release();
  await opening;
  assert.deepEqual(await desk.status(), []);
  assert.deepEqual(env.scopes, [accountId]);
  assert.deepEqual(env.refreshes, []);
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
  assert.equal(env.leases[0].leaseId, env.leases[1].leaseId);
  assert.deepEqual(env.leaseState(env.leases[0].leaseId), {});
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.receipts(), []);
});

test('明细满 80 秒且不足 120 秒仅刷新本户一次，刷新后和获准后各独立核实，原授权截止不顺延',
  {timeout: 20_000}, async t => {
    for (const age of [80_000, 115_227, 119_999]) {
      const env = await setup(t);
      const desk = env.refreshDesk();
      env.answer = hold;
      env.view.accounts[0].detailAt -= age;
      const initialDetail = env.view.accounts[0].detailAt;
      const refreshed = env.waitAt('read/2');
      const before = env.waitAt('read/3');
      const after = env.waitAt('read/4');
      const opening = desk.dispatch({...grant, durationMinutes: 1});
      await refreshed.reached;
      assert.deepEqual(env.refreshes, [{accountIds: [accountId]}]);
      noManagedActivity(env);
      assert.deepEqual(await desk.status(), []);
      await assert.rejects(desk.dispatch(grant), {status: 409});
      await assert.rejects(env.dispatch(grant), {status: 409});
      env.advance(4825);
      assert.equal(env.at - initialDetail, age + 4825);
      env.view.accounts[0].detail.marketing[0].paid = 5;
      refreshed.release();
      await before.reached;
      noManagedActivity(env);
      before.release();
      await after.reached;
      assert.deepEqual(env.leases.map(row => row.action), ['claimManaged']);
      assert.deepEqual(env.prompts, []);
      assert.deepEqual(env.commands, []);
      after.release();
      const result = await opening;
      assert.equal(result.sessions[0].expiresAt, origin + 60_000);
      await desk.expect(row => row.message.includes('维持'));
      assert.equal(env.prompts.length, 1);
      assert.equal(JSON.parse(env.prompts[0].input).当日授权对象[0].当日平台归因付费数, 5);
      assert.deepEqual(env.scopes, Array(5).fill(accountId));
      assert.deepEqual(env.refreshes, [{accountIds: [accountId]}]);
      await desk.dispatch(stop);
      assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
      assert.deepEqual(env.commands, []);
      await desk.close();
      await env.close();
    }
  });

test('等待明细刷新时停止、断开、关闭或超时立即终止，迟到响应不申请、不续期、不分析', {timeout: 12_000}, async t => {
  for (const action of ['stop', 'disconnect', 'close', 'timeout', 'network', 'throttled']) {
    const env = await setup(t);
    const desk = env.refreshDesk();
    const caller = new AbortController();
    env.view.accounts[0].detailAt -= 115_227;
    const gate = env.waitAt('refresh');
    const status = {timeout: 504, network: 502, throttled: 429}[action] ?? 409;
    const opening = assert.rejects(desk.dispatch(grant, caller.signal), {status}, action);
    await gate.reached;
    noManagedActivity(env);
    if (action === 'stop') await desk.dispatch(stop);
    if (action === 'disconnect') caller.abort();
    if (action === 'close') await desk.close();
    if (action === 'timeout') env.at += 25_000;
    if (action === 'network') env.disconnect = 'refresh';
    if (action === 'throttled') env.refreshError = 429;
    if (['stop', 'disconnect', 'close'].includes(action)) await opening;
    gate.release();
    await opening;
    assert.deepEqual(env.refreshes, [{accountIds: [accountId]}]);
    assert.deepEqual(env.scopes, [accountId]);
    noManagedActivity(env);
    await desk.close();
    await env.close();
  }
});

test('单次调幅在轮询或完整复核期间停止，原申请不再生效，允许投手另行授权', {timeout: 15_000}, async t => {
  for (const number of [2, 3]) {
    const env = await setup(t);
    const desk = env.refreshDesk();
    env.answer = hold;
    env.view = growthView(origin);
    env.view.accounts[0].detailAt -= 90_000;
    const gate = env.waitAt('refresh');
    const read = env.waitAt('read/' + number);
    const opening = assert.rejects(desk.dispatch(rateGrant(33, 30)), {status: 409});
    await gate.reached;
    env.view = growthView(origin);
    gate.release();
    await read.reached;
    await desk.dispatch(stop);
    await opening;
    read.release();
    assert.deepEqual(await desk.status(), []);
    assert.deepEqual(env.scopes, Array(number).fill(accountId));
    noManagedActivity(env);
    await desk.dispatch(rateGrant(33, 30));
    await desk.expect(row => row.message.includes('维持'));
    await desk.dispatch(stop);
    assert.equal(env.prompts.length, 1);
    assert.deepEqual(env.refreshes, [{accountIds: [accountId]}]);
    assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
    assert.deepEqual(env.commands, []);
    assert.deepEqual(env.rates(), []);
    await desk.close();
    await env.close();
  }
});

test('轮询已取得更新，申领前完整复核仍拒绝时标异常、换场、撤权、目标达成、开关变化及采集异常',
  {timeout: 35_000}, async t => {
    const env = await setup(t);
    const desk = env.refreshDesk();
    for (const [status, change] of [
      [409, view => { view.accounts[0].detailAt -= 80_000; }],
      [409, view => { view.accounts[0].detailAt++; }],
      [409, view => { view.rooms[0].startedAt++; }],
      [409, view => { view.rooms[0].orderCount = grant.targetOrders; }],
      [409, view => { view.rooms[0].sessionSpendFen = grant.targetOrders * grant.targetCostFen; }],
      [409, view => { view.accounts[0].detail.marketing[0].enabled = false; }],
      [409, view => { view.health.collectorError = true; }],
      [409, view => { view.health.directoryAt--; }],
      [403, view => { view.controlAccountIds = []; }],
    ]) {
      const calls = env.refreshes.length;
      const reads = env.scopes.length;
      env.view = snapshot(origin);
      env.view.accounts[0].detailAt -= 80_000;
      const gate = env.waitAt('refresh');
      const before = env.waitAt('read/' + (reads + 3));
      const opening = assert.rejects(desk.dispatch(grant), {status}, String(change));
      await gate.reached;
      env.view = snapshot(origin);
      gate.release();
      await before.reached;
      noManagedActivity(env);
      change(env.view);
      before.release();
      await opening;
      assert.deepEqual(await desk.status(), []);
      assert.equal(env.refreshes.length, calls + 1);
      assert.deepEqual(env.scopes.slice(reads), Array(3).fill(accountId));
      noManagedActivity(env);
    }
  });

test('中心申请在途时停止或变更场次，释放原租约且不向模型提供已变更的数据', {timeout: 10_000}, async t => {
  const env = await setup(t);
  for (const cancel of [true, false]) {
    env.view = snapshot(origin);
    const gate = env.waitAt('claimManaged');
    const start = assert.rejects(env.dispatch(grant), {status: 409});
    await gate.reached;
    if (cancel) await env.dispatch(stop);
    else env.view.rooms[0].startedAt++;
    gate.release();
    await start;
    assert.deepEqual(await env.status(), []);
    const [claim, release] = env.leases.slice(-2);
    assert.equal(claim.action, 'claimManaged');
    assert.deepEqual(release, {action: 'releaseManaged', accountId, roomId, leaseId: claim.leaseId});
  }
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.commands, []);
  assert.equal((await env.remote(peerClaim(92))).ok, true);
});

test('释放期间的停止请求同时撤销尚未申请的下一次启动', {timeout: 10_000}, async t => {
  const env = await setup(t);
  env.answer = hold;
  await env.dispatch(grant);
  await env.expect(row => row.message.includes('维持'));
  const gate = env.waitAt('releaseManaged');
  const ending = env.dispatch(stop);
  await gate.reached;
  const pending = assert.rejects(env.dispatch(grant), {status: 409});
  const cancel = env.dispatch(stop);
  gate.release();
  await Promise.all([ending, pending, cancel]);
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
  assert.equal(env.prompts.length, 1);
  assert.deepEqual(env.commands, []);
});

function withRate(view, base, from) {
  const {standard, tasks} = view.accounts[0].detail;
  standard[0].bidFen = base;
  Object.assign(tasks[0], {rate: from, cpaBidRate: from, deepBidRate: null, settingType: 'RATIO', cpaRateOnly: true,
    budgetMode: 'BUDGET_MODE_SET', bidFen: Math.round(base * (100 + from) / 100), status: 'ADJUSTING', reasons: ['ENABLE']});
  return {parent: standard[0], ad: tasks[0]};
}

function withAmounts(view) {
  const {standard, marketing, tasks} = view.accounts[0].detail;
  Object.assign(standard[0], {budgetMode: 'BUDGET_MODE_DAY', bidField: 'cpa_bid', budgetFen: 90000});
  Object.assign(marketing[0], {enabled: true, budgetMode: 'BUDGET_MODE_DAY', bidField: 'bid'});
  Object.assign(tasks[0], {settingType: 'ABSOLUTE', budgetMode: 'BUDGET_MODE_SET', bidField: 'cpa_bid', bidFen: 3000,
    rate: null, cpaBidRate: null, deepBidRate: null, cpaRateOnly: false, status: 'ADJUSTING', reasons: ['ENABLE']});
}

test('三类托管金额只接受投手单项单次授权，模型只能维持或采纳原目标', () => {
  for (const edition of ['standard', 'marketing', 'task']) {
    for (const [key, field, name] of [['budgetLimit', 'budgetFen', '预算'], ['bidLimit', 'bidFen', '出价']]) {
      const view = snapshot(origin);
      withAmounts(view);
      currentBasis(view);
      const detail = view.accounts[0].detail;
      const ad = detail[edition === 'task' ? 'tasks' : edition][0];
      const from = ad[field], to = from + (edition === 'marketing' && key === 'budgetLimit' ? 10_000 : 100);
      const request = amountGrant(edition, key, from, to);
      assert.throws(() => inspectManaged(view, managedRequest(request), origin), {status: 409, message: /整场放量授权/u});
      const {exact: input} = authorizedAdjustment(view, request);
      request.targets[0][key].to++;
      const before = inspectManaged(view, input, origin);
      assert.match(managedInstructions(input), /禁止选择金额/u);
      assert.doesNotMatch(before.input, /9000000000|合成|budgetFen|bidFen/u);
      assert.equal(before.objects[0].调整项, name);
      assert.equal(before.objects[0].原值分, from);
      assert.equal(before.objects[0].目标值分, to);
      const review = text => reviewManagedDecision({text}, input, before, inspectManaged(view, input, origin, before.baseline));
      assert.deepEqual(review(adjust).decision, {offset: 0, target: {accountId, roomId, edition, id: ad.id, [field]: to}});
      assert.equal(review(hold).decision, null);
      for (const answer of [pause(1), enable(1), JSON.stringify({action: 'adjust', index: 1, [field]: to})]) {
        assert.throws(() => review(answer), /模型返回的判断/u);
      }
      ad[field]++;
      assert.throws(() => review(adjust), {status: 409});
      ad[field] = from;
      ad.enabled = false;
      assert.throws(() => review(adjust), {status: 409});
      ad.enabled = true;
      view.rooms[0].costBasis = null;
      assert.throws(() => inspectManaged(view, input, origin), /同一时段核算/u);
      assert.throws(() => review(adjust), /核算证据缺失/u);
    }
  }
});

test('金额授权拒绝混合操作、重复次数、非整数分、无变化、旧授权和低于已消耗的预算', () => {
  const valid = amountGrant('marketing', 'budgetLimit', 50000, 55000);
  const [entry] = valid.targets;
  for (const request of [
    {...valid, maxActions: 2}, {...valid, targets: [entry, marketing]}, {...valid, targets: [{...entry, enable: true}]},
    {...valid, targets: [{...entry, bidLimit: {from: 3000, to: 3100}}]}, {...valid, targets: [{...entry, rateLimit: {from: 30, to: 32}}]},
    ...[null, 0, -1, 2600, 2600.5, '3200', Number.MAX_SAFE_INTEGER + 1].map(to => amountGrant('marketing', 'bidLimit', 2600, to)),
  ]) assert.throws(() => managedRequest(request), {status: 400});
  const view = snapshot(origin);
  withAmounts(view);
  currentBasis(view);
  const pauseOnly = managedRequest({...grant, targets: [marketing]});
  const before = inspectManaged(view, pauseOnly, origin);
  assert.throws(() => reviewManagedDecision({text: adjust}, pauseOnly, before, before), /模型返回的判断/u);
  const exhausted = amountGrant('marketing', 'budgetLimit', 50000, 6200);
  assert.throws(() => inspectManaged(view, exhausted, origin), /预算/u);
});

test('单次调幅只采用投手授权的精确目标，原出价按分取整，复核目标不改项目基价', async t => {
  for (const [base, from, to] of [[2650, 33, 30], [2600, 33, 28]]) {
    const env = await setup(t);
    withRate(env.view, base, from);
    if (base === 2600) env.view.rooms[0].orderCount = 0;
    currentBasis(env.view);
    if (base === 2650) {
      const selection = authorizedAdjustment(env.view, rateGrant(from, 36));
      const {exact, before, result} = selection;
      assert.equal(before.baseline.rows[0].pricing.bidFen, 3525);
      assert.equal(reviewManagedDecision(result, exact, before, before).decision.target.rate, 36);
    }
    const request = rateGrant(from, to);
    const gate = env.waitAt('chat');
    env.answer = adjust;
    await env.dispatch(request);
    await gate.reached;
    request.targets[0].rateLimit.to = to + 1;
    gate.release();
    const done = await env.expect(row => row.state !== 'running');
    assert.equal(done.state, 'stopped', done.message);
    assert.match(done.message, /目标增幅和计算出价/u);
    assert.equal(done.actions, 1);
    assert.equal(done.nextAt, null);
    assert.deepEqual(env.leases[0].targets, rateGrant(from, to).targets);
    assert.equal(env.leases[0].maxActions, 1);
    const [prompt] = env.prompts;
    assert.match(prompt.instructions, /adjust/u);
    assert.doesNotMatch(prompt.instructions, /pause|enable/u);
    assert.doesNotMatch(JSON.stringify(prompt), /9000000|rateLimit|合成|bidFen|budgetFen/u);
    assert.deepEqual(JSON.parse(prompt.input).当日授权对象, [{序号: 1, 类型: '定向溢价任务', 已开启: true,
      父项目开启: true, 当日消耗分: 2900, 当日平台归因付费数: 3, 允许单次调幅: true, 调幅方向: to > from ? '上调' : '下调'}]);
    assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
    const [prepare, commit] = env.commands;
    assert.deepEqual(prepare.target, {accountId, roomId, edition: 'task', id: task, rate: to});
    assert.equal(prepare.leaseId, env.leases[0].leaseId);
    assert.equal(prepare.source, 'managed');
    assert.equal(commit.requestId, prepare.requestId);
    assert.equal(commit.confirmParentId, null);
    assert.deepEqual(env.rates().map(row => ({...row})), [{accountId, id: task, projectId: project, rate: to, at: origin}]);
    assert.deepEqual(env.receipts().map(row => ({...row})), [{state: 'verified', step: 1, requestId: prepare.requestId}]);
    assert.deepEqual(env.changes(), []);
    await env.close();
    assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
  }
});

test('单次调幅在第 29 秒提交，等待中心回执跨过续租点仍按原授权完成', {timeout: 10_000}, async t => {
  const env = await setup(t);
  withRate(env.view, 2600, 33);
  currentBasis(env.view);
  env.answer = adjust;
  const chat = env.waitAt('chat'), receipt = env.waitAt('commit');
  await env.dispatch(rateGrant(33, 30));
  await chat.reached;
  env.at += 29_000;
  chat.release();
  await receipt.reached;
  assert.deepEqual(env.rates().map(row => row.rate), [30]);
  env.at += 2_000;
  await delay(700);
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged']);
  assert.deepEqual(env.leaseState(env.leases[0].leaseId), {renewedAt: origin, leaseUntil: origin + 90_000});
  receipt.release();
  const result = await env.expect(row => row.state !== 'running');
  assert.equal(result.state, 'stopped', result.message);
  assert.match(result.message, /已核实授权的目标增幅/u);
  await env.close();
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
  assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
  assert.deepEqual(env.receipts().map(row => row.state), ['verified']);
});

test('调幅独立授权拒绝混合方向、越界幅度、多对象和非整数百分比', async t => {
  const env = await setup(t);
  const valid = rateGrant(33, 35);
  const [entry] = valid.targets;
  for (const request of [
    {...valid, maxActions: 2}, {...valid, targets: [entry, marketing]}, {...valid, targets: [entry, entry]},
    {...valid, targets: [{...entry, enable: true, pause: true}]}, {...valid, targets: [{...entry, edition: 'standard'}]},
    {...valid, targets: [{...entry, rateLimit: {from: 33, to: 35, rate: 35}}]}, {...valid, targets: [{...entry, rateLimit: null}]},
    rateGrant(33, 33), rateGrant(33, 39), rateGrant(33, 27), rateGrant(4, 5), rateGrant(50, 51), rateGrant(33, '34'),
    rateGrant(33, 34.5), rateGrant(33.2, 35),
  ]) await assert.rejects(env.dispatch(request), {status: 400});
  assert.deepEqual(env.scopes, []);
  assert.deepEqual(env.leases, []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.rates(), []);
});

test('调幅拒绝模式、原值、计算出价、实单、预算和开关证据异常', async t => {
  const env = await setup(t);
  for (const mutate of [
    ({ad}) => { ad.enabled = false; },
    ({parent}) => { parent.enabled = false; },
    ({ad}) => { ad.settingType = 'AMOUNT'; },
    ({ad}) => { ad.deepBidRate = 20; },
    ({ad}) => { ad.cpaRateOnly = false; },
    ({ad}) => { ad.cpaBidRate++; },
    ({ad}) => { ad.bidFen++; },
    ({ad}) => { ad.bidFen = null; },
    ({parent}) => { parent.bidFen = 0; },
    ({parent}) => { parent.bidFen = Number.MAX_SAFE_INTEGER; },
    ({ad}) => { ad.paid = null; },
    ({ad}) => { ad.spendFen = null; },
    ({ad}) => { ad.budgetFen = ad.spendFen; },
    ({ad}) => { ad.budgetMode = 'BUDGET_MODE_INFINITE'; ad.budgetFen = -1; },
    ({parent}) => { parent.budgetFen = parent.spendFen; },
    ({room}) => { room.orderCount = 0; },
    ({room}) => { room.orderCount = 0; room.sessionSpendFen = 0; },
    ({room}) => { room.ordersAt -= 1; },
    ({room}) => { room.sessionSpendFen = 9001; },
  ]) {
    env.view = snapshot(origin);
    mutate({...withRate(env.view, 2600, 33), room: env.view.rooms[0]});
    currentBasis(env.view);
    assert.throws(() => authorizedAdjustment(env.view, rateGrant(33, 36)), {status: 409}, String(mutate));
    await assert.rejects(env.dispatch(rateGrant(33, 36)), {status: 409, message: /单户/u}, String(mutate));
  }
  env.view = snapshot(origin);
  withRate(env.view, 2650, 33);
  currentBasis(env.view);
  assert.throws(() => authorizedAdjustment(env.view, rateGrant(32, 36)), {status: 409});
  assert.throws(() => authorizedAdjustment(env.view, rateGrant(33, 35)), {status: 409});
  await assert.rejects(env.dispatch(rateGrant(32, 36)), {status: 409});
  await assert.rejects(env.dispatch(rateGrant(33, 35)), {status: 409});
  assert.deepEqual(env.leases, []);
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.rates(), []);
});

test('启停与调幅互斥，禁止模型指定增幅、选择其他序号或切换开关，维持不消耗次数', async t => {
  const env = await setup(t);
  withRate(env.view, 2600, 33);
  currentBasis(env.view);
  const request = rateGrant(33, 30);
  for (const [input, reply] of [
    [grant, adjust], [request, pause(1)], [request, enable(1)], [request, '{"action":"adjust"}'],
    [request, '{"action":"adjust","index":2}'], [request, '{"action":"adjust","index":"1"}'],
    [request, '{"action":"adjust","index":1,"rate":36}'], [request, '{"action":"adjust","index":1,"to":35}'],
    [request, '{"action":"adjust","action":"hold","index":1}'],
  ]) {
    env.answer = reply;
    await env.dispatch(input);
    const failed = await env.expect(row => row.state === 'error');
    assert.equal(failed.actions, 0);
    assert.match(failed.message, /模型返回的判断/u);
  }
  env.answer = hold;
  await env.dispatch(request);
  const held = await env.expect(row => row.message.includes('维持'));
  assert.equal(held.actions, 0);
  assert.equal(held.nextAt, origin + 120_000);
  await env.dispatch(stop);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.rates(), []);
  assert.deepEqual(env.changes(), []);
});

test('模型判断期间原价、任务价格、预算或调幅额度变化，停止后不派发', async t => {
  const env = await setup(t);
  for (const mutate of [
    () => withRate(env.view, 2700, 33),
    () => withRate(env.view, 2600, 34),
    ({ad}) => { ad.budgetFen++; },
    ({parent}) => { parent.budgetFen--; },
    ({parent}) => { parent.spendFen--; },
    () => {
      const [room] = env.view.rooms;
      room.spendByAccount[0].fen = room.sessionSpendFen = room.costBasis.spendFen = 9001;
    },
  ]) {
    env.view = snapshot(origin);
    const rows = withRate(env.view, 2600, 33);
    currentBasis(env.view);
    const gate = env.waitAt('chat');
    env.answer = adjust;
    await env.dispatch(rateGrant(33, 30));
    await gate.reached;
    mutate(rows);
    gate.release();
    const failed = await env.expect(row => row.state === 'error');
    assert.equal(failed.actions, 0);
    assert.equal(failed.nextAt, null);
  }
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.rates(), []);
});

test('调幅后任务出价或项目基价不符时保留原未决请求，停止托管并阻断其他设备', async t => {
  for (const anomaly of ['wrongBid', 'driftBase']) {
    const env = await setup(t);
    withRate(env.view, 2600, 33);
    env[anomaly] = true;
    currentBasis(env.view);
    env.answer = adjust;
    await env.dispatch(rateGrant(33, 30));
    const failed = await env.expect(row => row.state === 'error');
    assert.equal(failed.actions, 1);
    assert.equal(failed.nextAt, null);
    await env.close();
    assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
    assert.deepEqual(env.rates().map(row => row.rate), [30]);
    assert.deepEqual(env.changes(), []);
    assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
    assert.deepEqual(env.receipts().map(row => row.state), ['pending']);
    assert.equal(env.receipts()[0].requestId, env.commands[0].requestId);
    assert.equal(env.commands[1].requestId, env.commands[0].requestId);
    env.advance(120_000);
    withRate(env.view, 2600, 33);
    await assert.rejects(env.remote(peerClaim(77)), {status: 409});
  }
});

test('采样时间更新且业务读数不变时每 120 秒核实一次，满 10 分钟才再次请求模型', {timeout: 25_000}, async t => {
  const env = await setup(t);
  const desk = env.openLog();
  env.answer = hold;
  await desk.dispatch({...grant, durationMinutes: 15});
  await desk.expect(row => row.message.includes('维持'));
  for (let round = 1; round <= 5; round++) {
    for (let step = 0; step < 2; step++) {
      env.advance(60_000);
      await until(() => env.renewals.length, value => value === round * 2 + step - 1);
    }
    const next = await desk.expect(row => row.nextAt === env.at + 120_000 && row.message.includes(round === 5 ? '维持' : '跳过'));
    assert.equal(next.actions, 0);
    assert.equal(env.prompts.length, round === 5 ? 2 : 1);
    assert.deepEqual(desk.read().map(row => row.at), round === 5 ? [origin + 600_000, origin] : [origin]);
  }
  assert.equal(env.scopes.length, 9);
  env.advance(60_000);
  await until(() => env.renewals.length, value => value === 11);
  env.advance(60_000);
  env.view.rooms[0].partial = true;
  const failed = await desk.expect(row => row.state === 'error');
  assert.equal(failed.actions, 0);
  assert.equal(failed.nextAt, null);
  assert.equal(env.prompts.length, 2);
  assert.deepEqual(desk.events.map(row => row.phase), ['hold', 'hold']);
  assert.deepEqual(env.commands, []);
});

function manyRooms(env, count) {
  const {view} = env;
  const [baseRoom] = view.rooms, [baseAccount] = view.accounts;
  view.rooms = [];
  view.accounts = [];
  view.controlAccountIds = [];
  return Array.from({length: count}, (_, index) => {
    const id = digit => '910000000000000000' + String(index).padStart(2, '0') + digit;
    const accountId = id(1), roomId = id(2), awemeId = '合成账号' + index;
    const room = {...baseRoom, accountIds: [accountId], roomId, anchorId: id(7), awemeId, sessionSpendFen: 5100 + index};
    const ad = {...baseAccount.detail.marketing[0], awemeId, id: id(3), projectId: id(4)};
    const detail = {...baseAccount.detail, standard: [], tasks: [], marketing: [ad]};
    view.rooms.push(room);
    view.controlAccountIds.push(accountId);
    view.accounts.push({...baseAccount, accountId, awemes: [{awemeId, name: '合成主播'}], detail});
    return {...grant, roomId, accountId, durationMinutes: index === 4 ? 1 : 5, targets: [{...marketing, id: ad.id}]};
  });
}

test('两工作台 30 场托管共享两个模型调用，按序排队并复查最新数据，停止、下播和到期均退出队列', {timeout: 20_000}, async t => {
  const env = await setup(t);
  const other = env.device();
  const all = async () => [...await env.status(), ...await other.status()];
  const first = env.waitAt('chat/1'), rest = env.waitAt('chat');
  env.answer = hold;
  const requests = manyRooms(env, 30);
  for (const [index, request] of requests.entries()) {
    await (index % 2 ? other : env).dispatch(request);
    if (index === 0) await first.reached;
    if (index === 1) await rest.reached;
  }
  const current = await all();
  assert.equal(current.length, 30);
  assert.equal(current.filter(row => row.state === 'running' && row.message.includes('排队') && row.nextAt === null).length, 28);
  assert.equal(env.prompts.length, 2);
  assert.equal(env.active, 2);
  assert.equal(env.leases.filter(row => row.action === 'claimManaged').length, 30);
  assert.doesNotMatch(JSON.stringify(current), /leaseId|targets|rateLimit/u);
  await env.dispatch({action: 'stop', roomId: requests[2].roomId, accountId: requests[2].accountId});
  Object.assign(env.view.rooms[3], {status: 'END', endedAt: origin});
  env.view.rooms[5].sessionSpendFen = 6600;
  env.at += 60_000;
  const expired = (await all()).find(row => row.accountId === requests[4].accountId);
  assert.equal(expired.state, 'stopped');
  assert.match(expired.message, /到期/u);
  rest.release();
  await until(() => env.prompts.length, count => count === 27);
  first.release();
  const done = await until(all, rows => rows.filter(row => row.message.includes('维持')).length === 27);
  assert.equal(done.filter(row => row.state === 'stopped').length, 2);
  assert.equal(done.find(row => row.accountId === requests[3].accountId).state, 'error');
  assert.equal(env.peak, 2);
  assert.equal(env.active, 0);
  assert.deepEqual(env.prompts.map(row => JSON.parse(row.input).本场消耗分),
    env.view.rooms.filter((_, index) => ![2, 3, 4].includes(index)).map(room => room.sessionSpendFen));
  assert.deepEqual(env.commands, []);
  await Promise.all([env.close(), other.close()]);
  const released = env.leases.filter(row => row.action === 'releaseManaged');
  assert.equal(released.length, 30);
  assert.equal(new Set(released.map(row => row.leaseId)).size, 30);
});

test('分析等待队列满时仅停止新增场次并释放租约，关闭工作台不再请求排队场次', {timeout: 20_000}, async t => {
  const env = await setup(t);
  const blocked = env.waitAt('chat');
  env.answer = hold;
  const requests = manyRooms(env, 35);
  for (const request of requests) await env.dispatch(request);
  await blocked.reached;
  const sessions = await until(env.status, rows => rows.some(row => row.state === 'error'));
  assert.equal(sessions.filter(row => row.state === 'running' && row.message.includes('排队')).length, 32);
  const last = sessions.find(row => row.accountId === requests[34].accountId);
  assert.equal(last.state, 'error');
  assert.match(last.message, /队列已满/u);
  const releases = await until(() => env.leases.filter(row => row.action === 'releaseManaged'), rows => rows.length === 1);
  assert.equal(releases[0].accountId, last.accountId);
  assert.equal(env.active, 2);
  await env.close();
  blocked.release();
  assert.equal(env.prompts.length, 2);
  assert.equal(env.leases.filter(row => row.action === 'releaseManaged').length, 35);
  assert.deepEqual(env.commands, []);
});

test('排队场次重新读取广告证据时仍可停止，未发起的模型请求随授权撤销', {timeout: 10_000}, async t => {
  const env = await setup(t);
  const gate = env.waitAt('chat');
  env.answer = hold;
  const requests = manyRooms(env, 3);
  for (const request of requests) await env.dispatch(request);
  await until(() => env.prompts.length, count => count === 2);
  const {accountId, roomId} = requests[2];
  const reading = env.waitAt('state/' + accountId);
  gate.release();
  await reading.reached;
  await env.dispatch({action: 'stop', accountId, roomId});
  reading.release();
  const sessions = await until(env.status, rows => rows.filter(row => row.message.includes('维持')).length === 2);
  assert.equal(sessions.find(row => row.accountId === accountId).state, 'stopped');
  await env.close();
  assert.equal(env.scopes.filter(row => row === accountId).length, 3);
  assert.equal(env.prompts.length, 2);
  assert.deepEqual(env.commands, []);
});

test('不限预算的任务禁止上调，单次降幅仍须核实父项目剩余预算', async t => {
  const env = await setup(t);
  const {ad, parent} = withRate(env.view, 2600, 33);
  currentBasis(env.view);
  Object.assign(ad, {budgetMode: 'BUDGET_MODE_INFINITE', budgetFen: null});
  parent.budgetFen = parent.spendFen + 1;
  assert.throws(() => authorizedAdjustment(env.view, rateGrant(33, 36)), {status: 409, message: /等效出价须符合任务预算与父项目预算/u});
  await assert.rejects(env.dispatch(rateGrant(33, 36)), {status: 409, message: /单户/u});
  env.answer = adjust;
  const gate = env.waitAt('chat');
  await env.dispatch(rateGrant(33, 30));
  await gate.reached;
  parent.spendFen++;
  gate.release();
  const failed = await env.expect(row => row.state === 'error');
  assert.equal(failed.actions, 0);
  assert.match(failed.message, /预算/u);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.rates(), []);
});

function decisionFields(env, action, edition, id, previous, next) {
  const {orderCount, sessionSpendFen} = env.view.rooms[0];
  const {targetOrders, targetCostFen} = grant;
  return {accountId, action, edition, id, previous, next, orderCount, sessionSpendFen, targetOrders, targetCostFen};
}

test('维持只保存一次，使用模型返回后核验的在播读数，重启只读记录不恢复托管', async t => {
  const env = await setup(t);
  const desk = env.openLog();
  const gate = env.waitAt('chat');
  env.answer = hold;
  await desk.dispatch(grant);
  await gate.reached;
  env.advance(1000);
  Object.assign(env.view.rooms[0], {orderCount: 4, sessionSpendFen: 6800});
  gate.release();
  await desk.expect(row => row.message.includes('维持'));
  const held = {...decisionFields(env, 'hold', null, null, null, null), phase: 'hold', requestId: null};
  assert.deepEqual(desk.events, [{room: env.view.rooms[0], ...held}]);
  assert.deepEqual(desk.read(), [{at: env.at, ...held}]);
  await desk.close();
  const opened = env.openLog();
  assert.deepEqual(await opened.status(), []);
  assert.deepEqual(opened.read(), [{at: env.at, ...held}]);
  assert.deepEqual(opened.events, []);
  assert.equal(env.prompts.length, 1);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
});

test('暂停单元、暂停任务和单次降幅先同步写入拟执行记录，独立核实后关联原请求号，缺少平台凭证不归因', {timeout: 12_000}, async t => {
  for (const [action, answer, previous, next] of [['pause', pause(1), true, false], ['pause', pause(2), true, false], ['adjust', adjust, 33, 30]]) {
    const env = await setup(t);
    const desk = env.openLog();
    const rate = action === 'adjust';
    if (rate) withRate(env.view, 2600, previous);
    else env.view.accounts[0].detail.marketing[0].enabled = previous;
    if (rate || answer === pause(2)) currentBasis(env.view);
    env.answer = answer;
    const gate = env.waitAt('prepare');
    await desk.dispatch(rate ? rateGrant(previous, next) : {...grant, maxActions: 1});
    await gate.reached;
    const isTask = rate || answer === pause(2);
    const fields = decisionFields(env, action, isTask ? 'task' : 'marketing', isTask ? task : unit, previous, next);
    const decided = {...fields, phase: 'decided', requestId: null};
    assert.deepEqual(desk.read(), [{at: origin, ...decided}]);
    assert.deepEqual(env.changes(), []);
    assert.deepEqual(env.rates(), []);
    env.at++;
    gate.release();
    const done = await desk.expect(row => row.state !== 'running');
    assert.equal(done.state, 'stopped', done.message);
    const {requestId} = env.commands[0];
    assert.deepEqual(env.receiptEvidence(), [{requestId, step: 1, state: 'verified', attribution: 'unknown'}]);
    const recorded = {...fields, phase: 'unconfirmed', requestId};
    const room = env.view.rooms[0];
    assert.deepEqual(desk.events, [{room, ...decided}, {room, ...recorded}]);
    assert.deepEqual(desk.read(), [{at: env.at, ...recorded}, {at: origin, ...decided}]);
    assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
    assert.equal(env.rates().length + env.changes().length, 1);
    await desk.close();
    await env.close();
  }
});

test('调控前本机决策数据库只读时停止并释放租约，不发起任何调控', async t => {
  for (const answer of [hold, pause(1), adjust]) {
    const env = await setup(t);
    const desk = env.openLog();
    if (answer === adjust) {
      withRate(env.view, 2600, 33);
      currentBasis(env.view);
    }
    env.answer = answer;
    desk.readOnly();
    await desk.dispatch(answer === adjust ? rateGrant(33, 30) : grant);
    const failed = await desk.expect(row => row.state === 'error');
    assert.equal(failed.actions, 0);
    assert.match(failed.message, /记录保存失败.*未提交/u);
    assert.doesNotMatch(failed.message, /sqlite|合成|9000000/iu);
    assert.deepEqual(desk.events.map(event => event.phase), [answer === hold ? 'hold' : 'decided']);
    await desk.close();
    const opened = env.openLog();
    assert.deepEqual(opened.read(), []);
    assert.deepEqual(env.commands, []);
    assert.deepEqual(env.changes(), []);
    assert.deepEqual(env.rates(), []);
    assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
  }
});

test('调控结果记录失败时保留操作前记录，提示先核实原请求，禁止重试', async t => {
  for (const pending of [true, false]) {
    const env = await setup(t);
    const desk = env.openLog();
    env.interrupt = pending;
    const gate = env.waitAt('commit');
    await desk.dispatch(grant);
    await gate.reached;
    const before = desk.read();
    assert.equal(before.length, 1);
    assert.equal(before[0].phase, 'decided');
    desk.readOnly();
    gate.release();
    const failed = await desk.expect(row => row.state === 'error');
    assert.equal(failed.actions, 1);
    assert.equal(failed.nextAt, null);
    assert.match(failed.message, /记录保存失败.*先按原请求核实调控回执/u);
    assert.doesNotMatch(failed.message, /已核实|已撤回|成功/u);
    const {requestId} = env.commands[0];
    assert.deepEqual(env.receiptEvidence(), [{requestId, step: 1, state: pending ? 'pending' : 'verified',
      attribution: pending ? null : 'unknown'}]);
    assert.deepEqual(desk.events.map(row => [row.phase, row.requestId]), [['decided', null], ['unconfirmed', requestId]]);
    await desk.close();
    const opened = env.openLog();
    assert.deepEqual(opened.read(), before);
    assert.deepEqual(await opened.status(), []);
    assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
    assert.equal(env.changes().length, 1);
    assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
    await opened.close();
    await env.close();
  }
});

test('断线和未决结果只记录待核实，按已核验的原请求号关联并禁止自动重试', async t => {
  for (const phase of ['prepare', 'pending', 'partial']) {
    const env = await setup(t);
    const desk = env.openLog();
    if (phase === 'prepare') env.disconnect = 'prepare';
    if (phase === 'pending') env.interrupt = true;
    if (phase === 'partial') env.damage = {state: 'partial'};
    await desk.dispatch(grant);
    const failed = await desk.expect(row => row.state === 'error');
    assert.equal(failed.actions, 1);
    assert.match(failed.message, /原请求复核/u);
    const requestId = phase === 'prepare' ? null : env.commands[0].requestId;
    const fields = decisionFields(env, 'pause', 'marketing', unit, true, false);
    assert.deepEqual(desk.read(), [{at: origin, ...fields, phase: 'unconfirmed', requestId},
      {at: origin, ...fields, phase: 'decided', requestId: null}]);
    assert.deepEqual(env.commands.map(row => row.action), phase === 'prepare' ? ['prepare'] : ['prepare', 'commit']);
    assert.equal(env.changes().length, phase === 'prepare' ? 0 : 1);
    await desk.close();
    await env.close();
  }
});

test('提交回执在途时停止，保留待核实记录并提示投手按原请求复核', {timeout: 10_000}, async t => {
  const env = await setup(t);
  const desk = env.openLog();
  const gate = env.waitAt('commit');
  await desk.dispatch(grant);
  await gate.reached;
  assert.equal(env.changes().length, 1);
  const {sessions: [stopped]} = await desk.dispatch(stop);
  assert.equal(stopped.state, 'stopped');
  assert.match(stopped.message, /原请求复核/u);
  assert.doesNotMatch(stopped.message, /成功|已撤回|已核实/u);
  gate.release();
  await desk.close();
  const opened = env.openLog();
  const fields = decisionFields(env, 'pause', 'marketing', unit, true, false);
  assert.deepEqual(opened.read(), [{at: origin, ...fields, phase: 'unconfirmed', requestId: null},
    {at: origin, ...fields, phase: 'decided', requestId: null}]);
  assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
  assert.equal(env.changes().length, 1);
  assert.deepEqual(await opened.status(), []);
});

function currentBasis(view) {
  const [room] = view.rooms;
  return pairedRoom(view, room.ordersAt, room.sessionSpendFen, room.orderCount);
}

function pairedRoom(view, through, spendFen, orderCount) {
  const [room] = view.rooms;
  room.spendByAccount ??= [{accountId, at: room.observedAt, fen: room.sessionSpendFen}];
  room.costBasis = {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: room.sessionSpendFen - spendFen};
  return room;
}

test('同场多户按共同截止时间计算实单成本，最新实单、消耗和核算后新增消耗分别保留', async t => {
  const env = await setup(t);
  env.view = multiAccountRoom([4800, 1901, 0], origin);
  const room = pairedRoom(env.view, origin - 82_000, 4201, 2);
  room.costBasis.firstAt -= 2000;
  room.ordersAt -= 52_000;
  room.orderCount = 4;
  const desk = env.openLog();
  env.answer = hold;
  await desk.dispatch(grant);
  await desk.expect(row => row.message.includes('维持'));
  const [prompt] = env.prompts;
  const data = JSON.parse(prompt.input);
  assert.equal(data.本场消耗分, 6701);
  assert.equal(data.本场实单数, 4);
  assert.equal(data.最早采样时间毫秒, origin - 84_000);
  assert.equal(data.核算截止时间毫秒, origin - 82_000);
  assert.equal(data.核算消耗分, 4201);
  assert.equal(data.核算实单数, 2);
  assert.equal(data.核算后新增消耗分, 2500);
  assert.equal(data.核算实单成本分, 2101);
  assert.match(prompt.instructions, /禁止.*直接相除/u);
  assert.match(prompt.instructions, /核算后新增消耗/u);
  assert.doesNotMatch(prompt.input, /合成|9000000|4800|1901|spendByAccount|accountId|roomId|anchorId/u);
  const [held] = desk.read();
  assert.equal(held.orderCount, 4);
  assert.equal(held.sessionSpendFen, 6701);
  assert.equal(held.phase, 'hold');
  assert.deepEqual(env.commands, []);
});

test('核算段零单或明确无配对数据时不提供均价，不用最新实单填补核算段', async t => {
  const env = await setup(t);
  for (const empty of [false, true]) {
    env.view = snapshot(origin);
    const room = pairedRoom(env.view, origin - 20_000, 5100, 0);
    if (empty) room.costBasis = null;
    env.view.accounts[0].detail.marketing[0].enabled = false;
    env.answer = enable(1);
    await env.dispatch(grant);
    const failed = await env.expect(row => row.state === 'error');
    assert.equal(failed.actions, 0);
    const prompt = env.prompts.at(-1);
    const input = JSON.parse(prompt.input);
    assert.equal(input.本场实单数, 3);
    assert.equal(input.核算实单数, empty ? undefined : 0);
    assert.equal(input.核算实单成本分, empty ? undefined : null);
    assert.equal(input.当日授权对象[0].允许开启, false);
    assert.match(prompt.instructions, /零单.*禁止/u);
    withRate(env.view, 2600, 33);
    assert.throws(() => authorizedAdjustment(env.view, rateGrant(33, 36)), {status: 409});
    await assert.rejects(env.dispatch(rateGrant(33, 36)), {status: 409, message: /单户/u});
  }
  assert.equal(env.prompts.length, 2);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
  assert.deepEqual(env.rates(), []);
});

test('共同截止点与最新消耗均需通过增投限制，禁止以较早时点的低成本放开启用或上调', async t => {
  const env = await setup(t);
  for (const [spendFen, orders, latest, ordersAt] of [
    [5100, 1, 5100, origin],
    [3001, 1, 3001, origin],
    [3000, 2, 5100, origin],
    [3000, 2, 9001, origin],
    [5100, 3, 5100, origin - 1],
  ]) {
    env.view = snapshot(origin);
    env.view.rooms[0].sessionSpendFen = latest;
    const room = pairedRoom(env.view, origin - 30_000, spendFen, orders);
    room.ordersAt = ordersAt;
    env.view.accounts[0].detail.marketing[0].enabled = false;
    env.answer = enable(1);
    await env.dispatch(grant);
    const failed = await env.expect(row => row.state === 'error');
    assert.equal(failed.actions, 0);
    assert.equal(JSON.parse(env.prompts.at(-1).input).当日授权对象[0].允许开启, false);
    withRate(env.view, 2600, 33);
    assert.throws(() => authorizedAdjustment(env.view, rateGrant(33, 36)), {status: 409});
    await assert.rejects(env.dispatch(rateGrant(33, 36)), {status: 409, message: /单户/u});
  }
  assert.equal(env.prompts.length, 5);
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.rates(), []);
});

test('采样过期、分户凭据不完整、时序矛盾或金额不符时停止，不以日报推算核算成本', async t => {
  const env = await setup(t);
  for (const change of [
    room => { room.costBasis.firstAt = origin - 120_000; room.costBasis.through = origin - 110_000; },
    room => { room.costBasis.firstAt = origin - 90_001; },
    room => { room.costBasis.firstAt = origin; },
    room => { room.ordersAt = room.costBasis.through - 1; },
    room => { room.costBasis.through = origin + 1; },
    room => { room.costBasis.orderCount = room.orderCount + 1; },
    room => { room.costBasis.spendFen = 5200; },
    room => { room.costBasis.unmatchedSpendFen++; },
    room => { room.costBasis.unmatchedSpendFen = null; },
    room => { room.costBasis.spendFen = '4100'; },
    room => { room.costBasis.orderCount = 1.1; },
    room => { room.costBasis.orderCount = -1; },
    room => { room.spendByAccount = []; },
    room => { room.spendByAccount[0].fen--; },
    room => { room.spendByAccount[0].at -= 120_000; },
  ]) {
    env.view = snapshot(origin);
    const room = pairedRoom(env.view, origin - 30_000, 4100, 2);
    change(room);
    await assert.rejects(env.dispatch(grant), {status: 409}, String(change));
  }
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.leases, []);
  assert.deepEqual(env.commands, []);
});

test('模型返回后重新核对共同截止点，新增消耗、迟单、配对缺失或采样回退阻止派发', async t => {
  const env = await setup(t);
  env.answer = pause(1);
  for (const change of [
    room => { room.costBasis = null; },
    room => { delete room.costBasis; },
    room => { room.costBasis.orderCount++; },
    room => { room.costBasis.orderCount--; },
    room => { room.costBasis.firstAt--; room.costBasis.through--; },
    room => { room.costBasis.spendFen--; room.costBasis.unmatchedSpendFen++; },
    room => { room.costBasis.spendFen++; room.costBasis.unmatchedSpendFen--; },
    room => { room.sessionSpendFen++; room.spendByAccount[0].fen++; room.costBasis.unmatchedSpendFen++; },
    room => { room.spendByAccount[0].fen--; room.spendByAccount[1].fen++; },
    room => { room.spendByAccount[1].at--; },
  ]) {
    env.view = multiAccountRoom([4100, 1000], origin);
    const room = pairedRoom(env.view, origin - 30_000, 4100, 2);
    room.costBasis.firstAt -= 1000;
    const gate = env.waitAt('chat');
    await env.dispatch(grant);
    await gate.reached;
    change(room);
    gate.release();
    const failed = await env.expect(row => row.state === 'error');
    assert.equal(failed.actions, 0);
    assert.equal(failed.nextAt, null);
  }
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
});

test('完整核算证据下独立暂停或降幅，整场放量决定在同值采样推进时保持有效', async t => {
  for (const adjustRate of [false, true]) {
    const env = await setup(t);
    if (adjustRate) withRate(env.view, 2600, 33);
    const room = pairedRoom(env.view, origin - 30_000, 5100, 3);
    const raise = adjustRate ? rateGrant(33, 36) : amountGrant('marketing', 'bidLimit', 2600, 2650);
    const {exact, before, result} = authorizedAdjustment(env.view, raise);
    env.answer = adjustRate ? adjust : pause(1);
    const gate = env.waitAt('chat');
    await env.dispatch(adjustRate ? rateGrant(33, 30) : {...grant, maxActions: 1});
    await gate.reached;
    room.costBasis.firstAt += 20_000;
    room.costBasis.through += 20_000;
    const current = inspectManaged(env.view, exact, env.at, before.baseline);
    const {decision} = reviewManagedDecision(result, exact, before, current);
    assert.equal(adjustRate ? decision.target.rate : decision.target.bidFen, adjustRate ? 36 : 2650);
    gate.release();
    const done = await env.expect(row => row.state !== 'running');
    assert.equal(done.state, 'stopped', done.message);
    assert.equal(done.actions, 1);
    assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
    assert.equal(env.rates().length, Number(adjustRate));
    assert.equal(env.changes().length, Number(!adjustRate));
    await env.close();
  }
});

test('只更新核算采样时钟不重调模型，最新累计未变但迟单计入核算段时重新分析', {timeout: 15_000}, async t => {
  const env = await setup(t);
  env.answer = hold;
  env.onAdvance = view => {
    const room = pairedRoom(view, view.asOf - 30_000, 5100, view.asOf < origin + 240_000 ? 2 : 3);
    room.ordersAt -= 20_000;
    view.accounts[0].detail.marketing[0].enabled = false;
  };
  env.onAdvance(env.view);
  let previous = inspectManaged(env.view, grant, env.at);
  const eligibility = [previous.canIncrease];
  await env.dispatch(grant);
  await env.expect(row => row.message.includes('维持'));
  for (let round = 1; round <= 2; round++) {
    for (let step = 0; step < 4; step++) await env.renew();
    await env.expect(row => row.nextAt === env.at + 120_000 && row.message.includes(round === 1 ? '跳过' : '维持'));
    assert.equal(env.prompts.length, round);
    const report = inspectManaged(env.view, grant, env.at, previous.baseline);
    eligibility.push(report.canIncrease);
    previous = report;
  }
  assert.deepEqual(env.prompts.map(({input}) => JSON.parse(input).核算实单成本分), [2550, 1700]);
  assert.deepEqual(env.prompts.map(({input}) => JSON.parse(input).当日授权对象[0].允许开启), [false, false]);
  assert.deepEqual(eligibility, [false, true, true]);
  assert.deepEqual(env.commands, []);
});

test('核算证据须与设备授权目录、关联抖音号和唯一场次一致', async t => {
  const env = await setup(t);
  for (const change of [
    view => { view.health.directoryAt -= 300_000; },
    view => { view.health.collectorError = true; },
    view => { view.asOf--; },
    view => { view.accounts[0].awemes[0].accountId = second.accountId; },
    view => { view.rooms[1].anchorId = view.rooms[0].anchorId; },
    view => { view.rooms[1].awemeId = view.rooms[0].awemeId; },
  ]) {
    env.view = snapshot(origin);
    pairedRoom(env.view, origin - 30_000, 5100, 3);
    change(env.view);
    await assert.rejects(env.dispatch(grant), {status: 409}, String(change));
  }
  assert.deepEqual(env.prompts, []);
  assert.deepEqual(env.leases, []);
});

test('显示均价按整数分精确取整，增投门槛按原金额核对，超出一分也不放开', async t => {
  const env = await setup(t);
  env.answer = hold;
  for (const [amount, targetCostFen, average] of [[9001, 3000, 3000], [9007199254740988, 1801439850948198, 3002399751580329]]) {
    env.view = snapshot(origin);
    env.view.accounts[0].detail.marketing[0].enabled = false;
    env.view.accounts[0].costFen = amount;
    Object.assign(env.view.rooms[0], {sessionSpendFen: amount, orderCount: 4});
    pairedRoom(env.view, origin - 30_000, amount, 3);
    const request = {...grant, targetOrders: 5, targetCostFen};
    assert.equal(inspectManaged(env.view, request, origin).canIncrease, false);
    await env.dispatch(request);
    await env.expect(row => row.message.includes('维持'));
    const data = JSON.parse(env.prompts.at(-1).input);
    assert.equal(data.核算实单成本分, average);
    assert.equal(data.当日授权对象[0].允许开启, false);
    await env.dispatch(stop);
  }
  assert.deepEqual(env.commands, []);
});

test('调幅预留后核算依据消失、消耗新增或采样时间回退时取消原请求，禁止确认提交', {timeout: 12_000}, async t => {
  for (const change of [
    room => { delete room.costBasis; },
    room => { room.sessionSpendFen++; room.spendByAccount[0].fen++; room.costBasis.unmatchedSpendFen++; },
    room => { room.costBasis.firstAt--; room.costBasis.through--; },
  ]) {
    const env = await setup(t);
    withRate(env.view, 2600, 33);
    const room = pairedRoom(env.view, origin - 30_000, 5100, 3);
    env.answer = adjust;
    const gate = env.waitAt('prepare');
    await env.dispatch(rateGrant(33, 30));
    await gate.reached;
    change(room);
    gate.release();
    const failed = await env.expect(row => row.state === 'error');
    assert.equal(failed.nextAt, null);
    assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'cancel']);
    assert.equal(env.commands[0].requestId, env.commands[1].requestId);
    assert.deepEqual(env.rates(), []);
    assert.deepEqual(env.changes(), []);
    await env.close();
  }
});

function growthView(at) {
  const view = multiAccountRoom([4100, 1000, 0], at);
  view.accounts[2].costQueriedAt = at;
  const room = currentBasis(view);
  room.costBasis.firstAt = at - 2000;
  view.controlAccountIds = [...room.accountIds].reverse();
  view.accounts[0].detail.marketing[0].enabled = false;
  withRate(view, 2600, 33);
  return view;
}

function increaseCost(view) {
  const room = view.rooms[0];
  room.sessionSpendFen += 3;
  room.costBasis.spendFen += 3;
  room.spendByAccount[0].fen += 3;
}

function actionView(at, request) {
  const view = growthView(at);
  const [entry] = request.targets;
  if (entry.bidLimit || entry.budgetLimit) withAmounts(view);
  if (entry.edition === 'marketing') view.accounts[0].detail.marketing[0].enabled = true;
  return projectView(view);
}

async function blockedGrowth(t, request, stage, change, lowerChange) {
  const env = await setup(t);
  const desk = env.openLog();
  const [entry] = request.targets;
  const limit = adjustmentLimit(entry);
  const raising = limit ? request : {...request, maxActions: 1,
    targets: [entry.edition === 'task' ? rateGrant(33, 35).targets[0] : amountGrant('marketing', 'bidLimit', 2600, 2650).targets[0]]};
  const lowering = limit ? {...request, targets: [entry.rateLimit ? rateGrant(33, 30).targets[0] :
    amountGrant(entry.edition, entry.bidLimit ? 'bidLimit' : 'budgetLimit', limit.from, 2 * limit.from - limit.to).targets[0]]}
    : {...request, targets: [{...entry, enable: false}]};
  env.view = actionView(origin, raising);
  const {exact, before: initial, result} = authorizedAdjustment(env.view, raising);
  assert.equal(reviewManagedDecision(result, exact, initial, initial).decision.offset, 0);
  env.answer = limit ? adjust : pause(1);
  const before = env.waitAt('read/4');
  const prepared = stage === 'prepared' && env.waitAt('prepare');
  await desk.dispatch(lowering);
  await before.reached;
  assert.deepEqual(env.commands, []);
  assert.deepEqual(desk.events.map(event => event.phase), ['decided']);
  env.at += 10;
  env.view = actionView(env.at, raising);
  let prior = initial;
  if (prepared) {
    prior = inspectManaged(structuredClone(env.view), exact, env.at, initial.baseline);
    assert.equal(reviewManagedDecision(result, exact, initial, prior).decision.offset, 0);
    before.release();
    await prepared.reached;
    assert.deepEqual(env.commands.map(row => row.action), ['prepare']);
  }
  const review = structuredClone(env.view);
  change(review);
  let refused, reviewed;
  try {
    const current = inspectManaged(review, exact, env.at, prior.baseline);
    reviewed = reviewManagedDecision(result, exact, prior, current);
  } catch (error) {
    assert.equal(error.status, review.controlAccountIds.length < 3 ? 403 : 409, String(change));
    refused = error.message;
  }
  if (!refused) assert.deepEqual(reviewed, {decision: null, outdated: true}, String(change));
  (lowerChange ?? change)(env.view);
  (prepared || before).release();
  const failed = await desk.expect(row => row.state !== 'running');
  assert.equal(failed.state, 'error', String(change));
  assert.equal(failed.nextAt, null);
  assert.equal(failed.actions, 1);
  assert.match(failed.message, /复核调控回执/u);
  await desk.dispatch(stop);
  await assert.rejects(desk.dispatch(lowering), {status: 409, message: /120 秒/u});
  await assert.rejects(desk.dispatch(raising), {status: 409, message: /单户/u});
  assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
  assert.equal(env.leases[0].leaseId, env.leases[1].leaseId);
  assert.equal(env.leaseState(env.leases[0].leaseId).leaseUntil, null);
  assert.deepEqual(env.scopes, Array(prepared ? 5 : 4).fill(accountId));
  assert.equal(env.prompts.length, 1);
  assert.deepEqual(env.commands.map(row => row.action), prepared ? ['prepare', 'cancel'] : [], String(change));
  if (prepared) assert.deepEqual(env.commands[1], {action: 'cancel', requestId: env.commands[0].requestId});
  assert.deepEqual(env.receipts().map(row => [row.state, row.requestId]), prepared ? [['revoked', env.commands[0].requestId]] : []);
  assert.deepEqual(desk.events.map(row => [row.phase, row.requestId]), [['decided', null], ['unconfirmed', null]]);
  assert.deepEqual(env.changes(), []);
  assert.deepEqual(env.rates(), []);
  await desk.close();
  await env.close();
  return refused;
}

test('单次上调预算或出价在预留前及提交前复核放量条件，任一阶段成本超标时撤销', {timeout: 15_000}, async t => {
  for (const stage of ['before', 'prepared']) {
    for (const request of [amountGrant('marketing', 'budgetLimit', 50000, 60000),
      amountGrant('standard', 'bidLimit', 2600, 2700), amountGrant('task', 'bidLimit', 3000, 3100)]) {
      const message = await blockedGrowth(t, {...request, targetCostFen: 1700}, stage, increaseCost);
      assert.match(message, /上调(预算|出价)须有覆盖当前消耗的同一时段实单/u);
    }
  }
});

test('预留前和提交前均按投手原目标复核，超出一分、达到订单目标或缺少核算证据均停止且不重试',
  {timeout: 15_000}, async t => {
    for (const stage of ['before', 'prepared']) {
      for (const request of [{...grant, targets: [marketing]}, rateGrant(33, 36)]) {
        const limits = {...request, targetCostFen: 1700, targetOrders: 4};
        const message = await blockedGrowth(t, limits, stage, increaseCost);
        if (request.targets[0].rateLimit) assert.match(message, /上调增幅须有覆盖当前消耗的同一时段实单/u);
        await blockedGrowth(t, limits, stage, view => {
          view.rooms[0].orderCount = view.rooms[0].costBasis.orderCount = 4;
        });
        await blockedGrowth(t, limits, stage, view => { delete view.rooms[0].costBasis; });
      }
    }
  });

test('放量两次复核须保持本场、全部户、已核算的读数、目标和父项目不变，低于成本上限也不沿用原判断',
  {timeout: 15_000}, async t => {
    for (const change of [
      increaseCost,
      view => { view.rooms[0].orderCount = view.rooms[0].costBasis.orderCount = 4; },
      view => { view.rooms[0].anchorId = key(88); },
      view => { view.rooms[0].status = 'PAUSE'; },
      view => { view.accounts[1].costFen++; },
      view => { view.accounts[0].detail.marketing[0].budgetFen--; },
      view => { view.accounts[0].detail.marketing[0].paid++; },
      view => { view.accounts[0].detail.marketing[0].parentEnabled = false; },
    ]) await blockedGrowth(t, {...grant, targets: [marketing]}, 'before', change);
    await blockedGrowth(t, {...grant, targets: [marketing]}, 'before',
      view => { view.controlAccountIds = [accountId, key(41)]; }, view => { view.controlAccountIds = [key(41)]; });
    for (const change of [
      view => { view.accounts[0].detail.tasks[0].spendFen++; },
      view => { view.accounts[0].detail.standard[0].clicks++; },
      view => { view.accounts[0].detail.standard[0].budgetFen = 19000; },
      view => { view.accounts[0].detail.standard[0].enabled = false; },
    ]) await blockedGrowth(t, rateGrant(33, 36), 'prepared', change);
  });

test('预留后逐项比较首次复核已采集的新时标，仍晚于模型判断的回退快照也取消原请求', {timeout: 15_000}, async t => {
  for (const change of [
    view => { view.health.directoryAt--; },
    view => { view.accounts[0].costAt--; },
    view => { view.accounts[1].costAt--; },
    view => { view.accounts[0].detailAt--; },
    view => { view.rooms[0].spendByAccount[1].at--; },
    view => { Object.assign(view, actionView(origin + 9, grant)); },
  ]) await blockedGrowth(t, {...grant, targets: [marketing]}, 'prepared', change);
  await blockedGrowth(t, rateGrant(33, 36), 'prepared', view => { view.health.directoryAt--; });
});

test('普通任务降险及整场调幅在预留前和提交前都检查原父项目开关、出价、消耗和预算', {timeout: 12_000}, async t => {
  const request = {...grant, targets: [{...taskGrant, enable: true}]};
  for (const stage of ['before', 'prepared']) {
    for (const change of [
      view => { view.accounts[0].detail.standard[0].enabled = false; },
      view => { view.accounts[0].detail.standard[0].spendFen++; },
      view => { view.accounts[0].detail.standard[0].bidFen++; },
      view => { view.accounts[0].detail.standard[0].budgetFen = 19000; },
    ]) await blockedGrowth(t, request, stage, change);
  }
});

test('降险复核读取期间主动停止，迟到的快照不能预留或提交，中心撤销已有预留', {timeout: 12_000}, async t => {
  for (const number of [4, 5]) {
    const env = await setup(t);
    env.view = growthView(origin);
    env.answer = pause(1);
    const read = env.waitAt('read/' + number);
    await env.dispatch({...grant, targets: [taskGrant]});
    await read.reached;
    const result = await env.dispatch(stop);
    assert.equal(result.sessions[0].state, 'stopped');
    read.release();
    await env.close();
    assert.deepEqual(env.scopes, Array(number).fill(accountId));
    assert.deepEqual(env.commands.map(row => row.action), number === 5 ? ['prepare'] : []);
    assert.deepEqual(env.receipts().map(row => row.state), number === 5 ? ['revoked'] : []);
    assert.deepEqual(env.leases.map(row => row.action), ['claimManaged', 'releaseManaged']);
    assert.equal(env.leaseState(env.leases[0].leaseId).leaseUntil, null);
    assert.deepEqual(env.changes(), []);
    assert.deepEqual(env.rates(), []);
    const peer = await env.remote(peerClaim(89));
    assert.equal(peer.leaseUntil, origin + 90_000);
    await env.remote({action: 'releaseManaged', roomId, accountId, leaseId: peer.leaseId});
  }
});

test('降险首次复核等到本轮第 120 秒时，即使租约已续期且数据完整也停止', {timeout: 12_000}, async t => {
  const env = await setup(t);
  env.view = growthView(origin);
  env.onAdvance = view => { env.view = growthView(view.asOf); };
  env.answer = pause(1);
  const read = env.waitAt('read/4');
  await env.dispatch({...grant, targets: [taskGrant]});
  await read.reached;
  for (let index = 0; index < 4; index++) await env.renew();
  assert.equal(env.at, origin + 120_000);
  assert.equal(env.renewals[3].leaseUntil, env.at + 90_000);
  read.release();
  const failed = await env.expect(row => row.state !== 'running');
  assert.equal(failed.state, 'error');
  assert.match(failed.message, /分析已超过本轮有效期/u);
  await env.close();
  assert.equal(env.prompts.length, 1);
  assert.deepEqual(env.scopes, Array(4).fill(accountId));
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
  assert.equal(env.leaseState(env.leases[0].leaseId).leaseUntil, null);
});

test('两次操作复核允许同值的新采样和分户重排，沿用五次读取，中心仅收到既定指令', {timeout: 12_000}, async t => {
  for (const adjusting of [false, true]) {
    const env = await setup(t);
    const increase = adjusting ? rateGrant(33, 35) : amountGrant('marketing', 'bidLimit', 2600, 2650);
    env.view = actionView(origin, increase);
    const {exact, before: initial, result} = authorizedAdjustment(env.view, increase);
    env.answer = adjusting ? adjust : pause(1);
    const before = env.waitAt('read/4');
    const prepared = env.waitAt('prepare');
    await env.dispatch(adjusting ? rateGrant(33, 30) : {...grant, targets: [marketing], maxActions: 1});
    await before.reached;
    env.view = actionView(++env.at, increase);
    const first = inspectManaged(env.view, exact, env.at, initial.baseline);
    const choice = reviewManagedDecision(result, exact, initial, first);
    assert.equal(choice.decision.offset, 0);
    before.release();
    await prepared.reached;
    env.view = actionView(++env.at, increase);
    env.view.accounts.reverse();
    env.view.rooms[0].accountIds.reverse();
    env.view.rooms[0].spendByAccount.reverse();
    const second = inspectManaged(env.view, exact, env.at, first.baseline);
    assert.deepEqual(reviewManagedDecision(result, exact, first, second), choice);
    prepared.release();
    const done = await env.expect(row => row.state !== 'running');
    assert.equal(done.state, 'stopped', done.message);
    assert.deepEqual(env.scopes, Array(5).fill(accountId));
    assert.equal(env.prompts.length, 1);
    const {requestId} = env.commands[0];
    const target = adjusting ? {roomId, accountId, edition: 'task', id: task, rate: 30}
      : {roomId, accountId, edition: 'marketing', id: unit, enabled: false};
    assert.deepEqual(env.commands, [
      {action: 'prepare', requestId, target, source: 'managed', leaseId: env.leases[0].leaseId},
      {action: 'commit', requestId, confirmParentId: null},
    ]);
    assert.equal(env.changes().length, Number(!adjusting));
    assert.equal(env.rates().length, Number(adjusting));
    await env.close();
  }
});

test('旧快照、零消耗零单、目录时间缺失或关联户控制权限不足时不申请上调，启停授权不能开启', {timeout: 12_000}, async t => {
  const env = await setup(t);
  for (const limit of [
    view => { delete view.rooms[0].costBasis; },
    view => {
      delete view.rooms[0].costBasis;
      view.rooms[0].liveByAccount = view.rooms[0].spendByAccount.map(({accountId, at}) => ({accountId, at}));
      delete view.rooms[0].spendByAccount;
      Object.assign(view.accounts[2], {stale: false, costAt: origin, costFen: 0});
    },
    view => { delete view.health.directoryAt; },
    view => { view.controlAccountIds = [accountId, key(41)]; },
    view => { view.controlAccountIds = [accountId, key(42)]; },
    view => {
      const [room] = view.rooms;
      for (const row of room.spendByAccount) row.fen = 0;
      room.sessionSpendFen = room.costBasis.spendFen = 0;
      room.orderCount = room.costBasis.orderCount = 0;
    },
    view => {
      view.accounts = [view.accounts[0]];
      const room = view.rooms[0];
      room.accountIds = [accountId];
      room.sessionSpendFen = 0;
      room.orderCount = 0;
      room.spendByAccount = [{accountId, at: origin, fen: 0}];
      view.controlAccountIds = [accountId];
      delete room.costBasis;
    },
  ]) {
    env.view = growthView(origin);
    limit(env.view);
    const before = env.leases.length;
    const prompts = env.prompts.length;
    const full = env.view.rooms[0].accountIds.every(id => env.view.controlAccountIds.includes(id));
    assert.throws(() => authorizedAdjustment(env.view, rateGrant(33, 36)), {status: full ? 409 : 403}, String(limit));
    await assert.rejects(env.dispatch(rateGrant(33, 36)), {status: 409, message: /单户/u}, String(limit));
    assert.equal(env.leases.length, before);
    assert.equal(env.prompts.length, prompts);
    env.answer = enable(1);
    await env.dispatch({...grant, targets: [marketing]});
    const failed = await env.expect(row => row.state === 'error');
    assert.equal(failed.actions, 0);
    assert.equal(env.prompts.length, prompts + 1);
    assert.equal(JSON.parse(env.prompts.at(-1).input).当日授权对象[0].允许开启, false);
    await env.dispatch(stop);
    assert.deepEqual(env.leases.slice(before).map(row => row.action), ['claimManaged', 'releaseManaged']);
  }
  assert.deepEqual(env.commands, []);
  assert.deepEqual(env.changes(), []);
  assert.deepEqual(env.rates(), []);
});

test('缺少核算字段且只有操作户控制权时仍可按原授权暂停或降幅', async t => {
  for (const lowering of [false, true]) {
    const env = await setup(t);
    env.view = multiAccountRoom([4100, 1000, 0], origin);
    assert.equal(Object.hasOwn(env.view.rooms[0], 'costBasis'), false);
    assert.deepEqual(env.view.controlAccountIds, [accountId]);
    withRate(env.view, 2600, 33);
    env.answer = lowering ? adjust : pause(1);
    await env.dispatch(lowering ? rateGrant(33, 28) : {...grant, maxActions: 1});
    const result = await env.expect(row => row.state !== 'running');
    assert.equal(result.state, 'stopped', result.message);
    assert.equal(result.actions, 1);
    assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
    assert.deepEqual(env.rates().map(row => row.rate), lowering ? [28] : []);
    assert.deepEqual(env.changes().map(row => row.enabled), lowering ? [] : [0]);
    await env.close();
  }
});

test('模型判断期间撤回零消耗关联户的控制权，禁止开启和上调', {timeout: 12_000}, async t => {
  for (const raising of [false, true]) {
    const env = await setup(t);
    const request = raising ? rateGrant(33, 35) : amountGrant('marketing', 'bidLimit', 2600, 2650);
    env.view = actionView(origin, request);
    const {exact, before} = authorizedAdjustment(env.view, request);
    const [object] = before.objects;
    assert.equal(raising ? object.允许单次调幅 : object.允许单次调整金额, true);
    env.answer = raising ? adjust : enable(1);
    const gate = env.waitAt('chat');
    await env.dispatch({...grant, targets: [marketing]});
    await gate.reached;
    const [target] = JSON.parse(env.prompts[0].input).当日授权对象;
    assert.equal(target.允许开启, false);
    env.view.controlAccountIds = [accountId, key(41)];
    assert.throws(() => inspectManaged(env.view, exact, env.at, before.baseline), {status: 403, message: /全部关联/u});
    gate.release();
    const failed = await env.expect(row => row.state === 'error');
    assert.equal(failed.actions, 0);
    assert.deepEqual(env.commands, []);
    assert.deepEqual(env.changes(), []);
    assert.deepEqual(env.rates(), []);
    await env.close();
  }
});

test('单户等待核算或关联户权限补齐后仍不得开启，下一轮只可按原授权暂停', {timeout: 18_000}, async t => {
  for (const missing of ['核算', '权限']) {
    const env = await setup(t);
    env.view = growthView(origin);
    if (missing === '核算') delete env.view.rooms[0].costBasis;
    else env.view.controlAccountIds = [accountId, key(41)];
    const enableOnly = {...grant, maxActions: 1, targets: [{...marketing, pause: false}]};
    await assert.rejects(env.dispatch(enableOnly), {status: 409, message: /单户/u});
    noManagedActivity(env);
    assert.throws(() => authorizedAdjustment(env.view, rateGrant(33, 35)), {status: missing === '权限' ? 403 : 409});
    env.answer = hold;
    await env.dispatch({...grant, maxActions: 1});
    const held = await env.expect(row => row.message.includes('维持'));
    assert.equal(held.actions, 0);
    assert.deepEqual(env.commands, []);
    env.answer = pause(2);
    env.onAdvance = view => {
      env.view = growthView(view.asOf);
      env.view.accounts[0].detail.tasks[0].paid++;
    };
    for (let index = 0; index < 4; index++) await env.renew();
    const done = await env.expect(row => row.state !== 'running');
    assert.equal(done.state, 'stopped', done.message);
    assert.equal(done.actions, 1);
    assert.deepEqual(env.prompts.map(row => JSON.parse(row.input).当日授权对象[0].允许开启), [false, false]);
    assert.equal(authorizedAdjustment(env.view, rateGrant(33, 35)).before.objects[0].允许单次调幅, true);
    await assert.rejects(env.dispatch(enableOnly), {status: 409, message: /单户/u});
    assert.equal(env.leases.filter(row => row.action === 'claimManaged').length, 1);
    assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
    assert.equal(env.commands[0].leaseId, env.leases[0].leaseId);
    assert.deepEqual(env.changes().map(row => [row.accountId, row.id, row.enabled]), [[accountId, task, 0]]);
    await env.close();
  }
});

test('关联户全部有控制权且实报完整时，按目标成本上限核实唯一授权的上调', async t => {
  const env = await setup(t);
  env.view = growthView(origin);
  const request = {...rateGrant(33, 36), targetCostFen: 1700};
  await assert.rejects(env.dispatch(request), {status: 409, message: /单户/u});
  noManagedActivity(env);
  const {exact, before, result} = authorizedAdjustment(env.view, request);
  const reviewed = reviewManagedDecision(result, exact, before, inspectManaged(env.view, exact, env.at, before.baseline));
  assert.deepEqual(reviewed.decision, {offset: 0, target: {roomId, accountId, edition: 'task', id: task, rate: 36}});
  assert.equal(JSON.parse(before.input).核算实单成本分, 1700);
  env.answer = adjust;
  await env.dispatch({...rateGrant(33, 30), targetCostFen: 1700});
  const done = await env.expect(row => row.state !== 'running');
  assert.equal(done.state, 'stopped', done.message);
  assert.equal(done.actions, 1);
  assert.equal(env.prompts.length, 1);
  assert.equal(JSON.parse(env.prompts[0].input).核算实单成本分, 1700);
  assert.deepEqual(env.commands.map(row => row.action), ['prepare', 'commit']);
  assert.deepEqual(env.rates().map(row => [row.accountId, row.id, row.rate]), [[accountId, task, 30]]);
  assert.deepEqual(env.changes(), []);
});

test('只允许暂停或降幅时，补齐其他户控制权不触发重复分析', {timeout: 18_000}, async t => {
  for (const lowering of [false, true]) {
    const env = await setup(t);
    env.onAdvance = view => {
      env.view = growthView(view.asOf);
      env.view.accounts[0].detail.marketing[0].enabled = true;
    };
    env.onAdvance(env.view);
    env.view.controlAccountIds = [accountId];
    env.answer = hold;
    await env.dispatch(lowering ? rateGrant(33, 28) : {...grant, targets: [{...marketing, enable: false}]});
    await env.expect(row => row.message.includes('维持'));
    for (let index = 0; index < 4; index++) await env.renew();
    const next = await env.expect(row => row.nextAt === env.at + 120_000);
    assert.match(next.message, /跳过/u);
    assert.equal(next.actions, 0);
    assert.equal(env.prompts.length, 1);
    assert.deepEqual(env.commands, []);
    await env.close();
  }
});

test('完整核算、关联户权限与固定额度齐备，单户请求也不能直接开启、上调或伪造整场授权', async t => {
  const env = await setup(t);
  env.view = projectView(growthView(origin));
  const onlyEnable = {...grant, targets: [{...marketing, pause: false}]};
  const increases = [rateGrant(33, 35), amountGrant('standard', 'budgetLimit', 50_000, 51_000),
    amountGrant('standard', 'bidLimit', 2600, 2650)];
  const checked = inspectManaged(env.view, onlyEnable, origin);
  assert.equal(checked.canIncrease, true);
  assert.equal(checked.objects[0].允许开启, false);
  assert.throws(() => reviewManagedDecision({text: enable(1)}, onlyEnable, checked, checked), {status: 409});
  for (const [i, request] of [onlyEnable, ...increases].entries()) {
    await assert.rejects(env.dispatch(request), {status: 409, message: /单户/u});
    await assert.rejects(env.dispatch({...request, growth}), {status: 400});
    await assert.rejects(env.dispatch({...request, roomLeaseId: key(60)}), {status: 400});
    await assert.rejects(env.remote({...peerClaim(61 + i), targets: request.targets}), {status: 409});
  }
  await assert.rejects(env.remote({...peerClaim(65), targets: [marketing, taskGrant]}), {status: 409});
  const {accountIds} = env.view.rooms[0];
  const roomGrant = {action: 'start', model, roomId, accountIds, targetCostFen: 3000, targetOrders: 12};
  assert.throws(() => managedRequest({...roomGrant, growth: {...growth, allowEnable: true}}), {status: 400});
  for (const request of increases) {
    const [entry] = request.targets;
    const {field, to} = adjustmentLimit(entry);
    if (field === 'bidFen') {
      const detail = env.view.accounts[0].detail;
      assert.equal(detail.tasks[0].settingType, 'RATIO');
      detail.tasks = [];
    }
    const target = {roomId, accountId, edition: entry.edition, id: entry.id, [field]: to};
    assert.throws(() => selectedOperation({...roomGrant, leaseId: key(60)}, {view: env.view, at: origin},
      {entry, target}), {status: 409, message: /整场放量授权/u});
  }
  noManagedActivity(env);
});
