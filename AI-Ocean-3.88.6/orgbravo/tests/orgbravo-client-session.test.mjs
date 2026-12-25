import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { demoAccounts, startDemoSources } from '../scripts/orgbravo-demo-data.mjs';
import { createChatGPT } from '../src/dashboard/chatgpt.mjs';
import { issuer, resource, shareScope } from '../src/dashboard/chatgpt-protocol.mjs';
import { startClient } from '../src/orgbravo/client.mjs';
import { startCenter } from '../src/orgbravo/server.mjs';
import { releaseVersion } from '../src/orgbravo/version.mjs';

import { createLoopbackWriter } from '../src/orgbravo/writer.mjs';
import { orgbravoAppId as appId } from '../src/orgbravo/spi-protocol.mjs';

const now = () => Date.UTC(2026, 11, 11, 3);
const model = 'isolated-model';
const anchorName = '合成主播展示名';
const { accountId, host: { roomId } } = demoAccounts[1];
const scope = { accountId, roomId };
const analysis = { accountIds: [accountId], roomId, model, goal: '检查本场消耗' };
const json = (res, status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
const post = (url, path, data, signal) => fetch(url + path, {
  method: 'POST', headers: { Origin: url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json' },
  body: JSON.stringify(data), signal,
});
const read = url => fetch(url + '/api/gpt');

function seed(directory, session) {
  createChatGPT({ directory, now }).close();
  const db = new DatabaseSync(join(directory, 'chatgpt', 'session.sqlite'));
  db.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)')
    .run('synthetic-client', 'synthetic-subject', 'synthetic@example.invalid', JSON.stringify(session));
  db.prepare('UPDATE local_host SET selected=? WHERE id=1').run('synthetic-client');
  return db;
}

function environment(t, handle) {
  return timedEnvironment(t, handle, now);
}

async function timedEnvironment(t, handle, now) {
  const home = await mkdtemp(join(tmpdir(), 'orgbravo-client-home-'));
  const previous = process.env.HOME;
  process.env.HOME = home;
  const shared = join(home, '.local', 'share', 'ai-ocean-public', 'dashboard', 'companies', 'orgbravo');
  const token = randomUUID();
  const grant = { id: 'client-session', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: [accountId], controlAccountIds: [accountId] };
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    handle(req, res, body);
  });
  const clients = [];
  let sources, center, db;
  t.after(async () => {
    try {
      if (provider.listening) {
        const stopped = once(provider, 'close');
        provider.close();
        provider.closeAllConnections();
        await stopped;
      }
      await Promise.all(clients.map(client => client.close()));
      await center?.close();
      await sources?.close();
      db?.close();
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const chatFetch = (address, init) => {
    const url = new URL(address);
    assert.ok([issuer + '/api/accounts/oauth/token', resource + '/models', resource + '/responses'].includes(url.href));
    return fetch('http://127.0.0.1:' + provider.address().port + url.pathname, init);
  };
  sources = await startDemoSources({ now, openedAt: now() });
  const write = createLoopbackWriter({ appId, port: 1, socketPath: join(home, 'disabled.sock'), now });
  center = await startCenter({ write, directory: join(home, 'center'), ocean: sources.ocean, orders: sources.orders,
    collectionAccountIds: [accountId],
    orderNames: { [demoAccounts[1].host.awemeId]: demoAccounts[1].host.name },
    anchorLabels: { [demoAccounts[1].host.awemeId]: anchorName }, now, intervalMs: 3_600_000, devices: [grant] });
  await center.center.tick();
  async function start(gptSource, { directory = join(home, 'workbench-' + clients.length), credential = token } = {}) {
    const client = await startClient({ directory, now, port: 0, token: credential, centerUrl: center.url, gptSource, chatFetch });
    clients.push(client);
    return { ...client, directory };
  }
  function login(options) {
    db = seed(shared, { access: randomUUID(), scopes: [shareScope], expires: now() + 600_000,
      catalog: { at: now(), slugs: [model] }, ...options });
    return db;
  }
  function addDevice(controlAccountIds) {
    const credential = randomUUID();
    const tokenHash = createHash('sha256').update(credential).digest('hex');
    center.replaceDevices([grant, { id: 'client-peer', tokenHash, accountIds: [accountId], controlAccountIds }]);
    return credential;
  }
  return { shared, start, login, token, addDevice, revoke: () => center.replaceDevices([{ ...grant, controlAccountIds: [] }]),
    snapshot: () => center.center.snapshot(grant.id, grant.accountIds, accountId), tick: () => center.center.tick() };
}

test('共享登录须显式选择并核对权限，缺失时不创建，切回个人登录后两个数据库独立', { timeout: 10_000 }, async t => {
  const calls = [];
  const { shared, login, start } = await environment(t, (req, res) => {
    calls.push(req.url);
    res.writeHead(403).end();
  });
  const { url, directory } = await start('orgbravo');
  assert.deepEqual(await (await read(url)).json(), { connected: false, models: [], shared: true });
  await assert.rejects(stat(shared), { code: 'ENOENT' });
  const db = login({ scopes: [] });
  const filename = join(shared, 'chatgpt', 'session.sqlite');
  await chmod(filename, 0o644);
  assert.equal((await read(url)).status, 503);
  await chmod(filename, 0o600);
  assert.deepEqual(await (await read(url)).json(), { connected: true, models: [], shared: true });
  assert.equal((await post(url, '/api/analyze', analysis)).status, 403);
  for (const path of ['/api/gpt/login', '/api/gpt/logout']) {
    const result = await post(url, path, {});
    assert.equal(result.status, 403);
    assert.match((await result.json()).error, /原登录端/u);
  }
  await assert.rejects(stat(join(directory, 'chatgpt')), { code: 'ENOENT' });
  const personal = await start(undefined);
  assert.deepEqual(await (await read(personal.url)).json(), { connected: false, models: [] });
  assert.equal((await post(personal.url, '/api/gpt/logout', {})).status, 200);
  assert.equal((await stat(join(personal.directory, 'chatgpt', 'session.sqlite'))).mode & 0o777, 0o600);
  assert.equal(db.prepare('SELECT count(*) AS n FROM registrations WHERE session IS NOT NULL AND revision=0').get().n, 1);
  assert.deepEqual(calls, []);
});

test('两台本机工作台共用原库的 OAuth 续期锁，只轮换一次且只向网页返回模型列表', { timeout: 10_000 }, async t => {
  const entered = Promise.withResolvers();
  const calls = [];
  const refresh = randomUUID();
  const replacement = randomUUID();
  const { login, start } = await environment(t, (req, res, body) => {
    calls.push(req.url);
    if (req.url === '/api/accounts/oauth/token') {
      const form = new URLSearchParams(body);
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.ok(form.get('refresh_token') === refresh);
      entered.resolve(res);
      return;
    }
    assert.equal(req.url, '/v1/models');
    assert.ok(req.headers.authorization === 'Bearer ' + replacement);
    json(res, 200, { models: [{ slug: model, visibility: 'list' }] });
  });
  const db = login({ refresh, expires: now() - 1, catalog: null });
  const first = await start('orgbravo');
  const second = await start('orgbravo');
  const pending = read(first.url);
  const grant = await entered.promise;
  assert.equal(db.prepare('SELECT lease IS NOT NULL AS leased FROM registrations').get().leased, 1);
  assert.equal((await read(second.url)).status, 409);
  json(grant, 200, { access_token: replacement, refresh_token: randomUUID(), token_type: 'bearer', expires_in: 3600,
    scope: shareScope + ' offline_access' });
  const expected = { connected: true, models: [model], shared: true };
  assert.deepEqual(await (await pending).json(), expected);
  assert.deepEqual(await (await read(second.url)).json(), expected);
  assert.deepEqual(calls, ['/api/accounts/oauth/token', '/v1/models']);
  const row = db.prepare("SELECT revision, lease, json_extract(session,'$.access')=? AS rotated FROM registrations").get(replacement);
  assert.deepEqual({ ...row }, { revision: 1, lease: null, rotated: 1 });
  for (const client of [first, second]) await assert.rejects(stat(join(client.directory, 'chatgpt')), { code: 'ENOENT' });
});

test('共享登录续期被拒时释放租约并保留原会话', { timeout: 10_000 }, async t => {
  const { login, start } = await environment(t, (req, res) => {
    assert.equal(req.url, '/api/accounts/oauth/token');
    json(res, 400, { error: 'invalid_grant' });
  });
  const db = login({ refresh: randomUUID(), expires: now() - 1, catalog: null });
  const { url } = await start('orgbravo');
  assert.equal((await read(url)).status, 401);
  const row = db.prepare('SELECT revision, lease, session IS NOT NULL AS active FROM registrations').get();
  assert.deepEqual({ ...row }, { revision: 0, lease: null, active: 1 });
});

function answer(res, text) {
  const events = [{ type: 'response.output_text.delta', delta: JSON.stringify({ text }) }, { type: 'response.completed' }];
  res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
}

test('原登录端在分析期间撤销订阅使用权限后，工作台丢弃模型回包', { timeout: 10_000 }, async t => {
  const entered = Promise.withResolvers();
  const { start, login } = await environment(t, (req, res) => {
    assert.equal(req.url, '/v1/responses');
    entered.resolve(res);
  });
  const db = login({});
  const { url } = await start('orgbravo');
  const analysisReply = post(url, '/api/analyze', analysis);
  const streaming = await entered.promise;
  db.exec("UPDATE registrations SET session=json_set(session,'$.scopes',json('[]')),revision=revision+1");
  answer(streaming, '撤权期间返回的合成结果');
  const result = await analysisReply;
  assert.equal(result.status, 409);
  assert.doesNotMatch(await result.text(), /撤权期间返回的合成结果/u);
  assert.deepEqual(await (await read(url)).json(), { connected: true, models: [], shared: true });
});

test('手工分析校验模型目录和匿名数据，页面断开后停止上游分析并保留提交限流', { timeout: 10_000 }, async t => {
  const received = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  let submitted = 0;
  const { start, login, token } = await environment(t, (req, res, body) => {
    assert.equal(req.url, '/v1/responses');
    submitted++;
    if (submitted === 1) return answer(res, '合成分析建议核对本场实单回传。');
    res.once('close', stopped.resolve);
    received.resolve(JSON.parse(body));
  });
  login({});
  const { url, directory } = await start('orgbravo');
  const analyze = (body, signal) => post(url, '/api/analyze', body, signal);
  assert.equal((await analyze({ ...analysis, model: 'unknown-model' })).status, 409);
  assert.equal(submitted, 0);
  const success = await analyze(analysis);
  assert.equal(success.status, 200);
  const {text} = await success.json();
  assert.match(text, /合成分析建议核对本场实单回传。/u);
  assert.doesNotMatch(text, /模型正文含无法核实的内容/u);
  const other = { ...analysis, goal: '仅检查本场订单' };
  const active = new AbortController();
  const current = analyze(other, active.signal);
  const request = await received.promise;
  assert.equal(request.model, model);
  assert.equal(request.store, false);
  const payload = request.input[0].content;
  assert.equal(JSON.parse(payload).经营目标, other.goal);
  for (const value of [roomId, accountId, token, anchorName, demoAccounts[1].name]) assert.ok(!payload.includes(value));
  active.abort();
  await assert.rejects(current, { name: 'AbortError' });
  await stopped.promise;
  assert.equal((await analyze(other)).status, 429);
  const db = new DatabaseSync(join(directory, 'analysis.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM analysis_requests WHERE active=0').get().n, 2);
  } finally { db.close(); }
  assert.equal(submitted, 2);
});

const personal = async (client, action, fields) => {
  const result = await post(client.url, '/api/personal', { action, roomId, ...fields });
  const data = await result.json();
  assert.equal(result.status, 200, data.error);
  assert.equal(data.ok, true);
  assert.equal(data.roomId, roomId);
  return data;
};

test('只读设备可保存目标和匿名分析，记录按设备隔离，重启保留目标与历史并停止监控', { timeout: 10_000 }, async t => {
  const requests = [];
  const { start, login, token, addDevice } = await environment(t, (req, res, body) => {
    assert.equal(req.url, '/v1/responses');
    requests.push(JSON.parse(body));
    answer(res, '本场实单为零。' + accountId + '。');
  });
  const credential = addDevice([]);
  const reader = await start('orgbravo', { credential });
  const { directory } = reader;
  const filename = join(directory, 'personal.sqlite');
  const empty = { ok: true, roomId, goal: null, monitor: null, records: [] };
  const state = await (await fetch(reader.url + '/api/state')).json();
  assert.deepEqual(state.controlAccountIds, []);
  await assert.rejects(stat(filename), { code: 'ENOENT' });
  assert.deepEqual(await Promise.all([personal(reader, 'get'), personal(reader, 'get')]), [empty, empty]);
  const goal = { targetCostFen: 2050, targetOrders: 10 };
  assert.deepEqual(await personal(reader, 'save', goal), { ...empty, goal });
  assert.equal((await stat(filename)).mode & 0o777, 0o600);
  assert.deepEqual(requests, []);
  await assert.rejects(stat(join(directory, 'analysis.sqlite')), { code: 'ENOENT' });
  login({});
  const started = await personal(reader, 'start', { ...analysis, durationMinutes: 10 });
  assert.equal(started.monitor.state, 'running');
  assert.equal(started.monitor.expiresAt, now() + 600_000);
  assert.equal(started.monitor.nextAt, now() + 120_000);
  let observed = started;
  while (observed.monitor.state === 'running' && !observed.records.length) {
    await wait(10);
    observed = await personal(reader, 'get');
  }
  assert.equal(observed.monitor.state, 'running', observed.monitor.message);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.store, false);
  assert.equal(request.model, model);
  const payload = request.input[0].content;
  assert.equal(JSON.parse(payload).经营目标, analysis.goal);
  assert.equal(observed.records.length, 1);
  const [{ text, ...metrics }] = observed.records;
  assert.match(text, /本场实单为零/u);
  assert.match(text, /3 个对象中有 3 条建议缺失/u);
  assert.deepEqual(metrics, { at: now(), orderCount: 0, sessionSpendFen: 0, partial: false });
  const project = '999105000000000002', parent = '999106000000000002', unit = '999107000000000002', task = '999109000000000002';
  const missing = { accountId, enabled: true, action: null, reason: null, recheck: null, missing: '模型未返回本对象的建议。' };
  const missingAdvice = [{ at: now(), advice: [
    { ...missing, alias: '智擎项目1', edition: 'standard', id: project, projectId: project,
      facts: { alias: '智擎项目1', enabled: true, spendFen: 23328, paid: 7, shows: 5832, clicks: 424,
        budgetFen: 150000, bidFen: 3800 } },
    { ...missing, alias: '标准单元1', edition: 'marketing', id: unit, projectId: parent,
      facts: { alias: '标准单元1', enabled: true, spendFen: 13702, paid: 4, shows: 3425, clicks: 249,
        budgetFen: 150000, bidFen: 3800, parent: '标准项目1', parentEnabled: true } },
    { ...missing, alias: '溢价任务1', edition: 'task', id: task, projectId: project,
      facts: { alias: '溢价任务1', enabled: true, spendFen: 6531, paid: 2, shows: 1632, clicks: 118,
        budgetFen: 28000, bidFen: 4750, parent: '智擎项目1', parentEnabled: true, rate: 25 } },
  ] }];
  assert.deepEqual(observed.missingAdvice, missingAdvice);
  assert.equal((await post(reader.url, '/api/analyze', analysis)).status, 429);
  assert.deepEqual(await (await post(reader.url, '/api/managed', { action: 'status' })).json(), { ok: true, sessions: [] });
  await reader.close();
  const bytes = await readFile(filename);
  for (const value of [token, credential, accountId, roomId, anchorName, demoAccounts[1].host.awemeId, project, parent, unit, task]) {
    assert.ok(!payload.includes(value));
    assert.ok(!text.includes(value));
    assert.ok(!bytes.includes(value));
  }
  const other = await start('orgbravo', { directory });
  assert.deepEqual(await personal(other, 'get'), empty);
  assert.deepEqual(await personal(other, 'clear'), empty);
  await other.close();
  const restarted = await start('orgbravo', { directory, credential });
  assert.deepEqual(await personal(restarted, 'get'), { ...empty, goal, records: observed.records, missingAdvice });
  assert.deepEqual(await personal(restarted, 'clear'), { ...empty, goal });
  assert.equal(requests.length, 1);
});

async function cancelMonitor(t, stop) {
  const arrived = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const { start, login } = await environment(t, (req, res) => {
    assert.equal(req.url, '/v1/responses');
    res.once('close', ended.resolve);
    arrived.resolve();
  });
  login({});
  const client = await start('orgbravo');
  assert.equal((await personal(client, 'start', { ...analysis, durationMinutes: 5 })).monitor.state, 'running');
  await arrived.promise;
  assert.equal((await post(client.url, '/api/analyze', { ...analysis, goal: '检查另一项指标' })).status, 429);
  if (stop) {
    const stopped = await personal(client, 'stop');
    assert.equal(stopped.monitor.state, 'stopped');
    assert.deepEqual(stopped.records, []);
    await ended.promise;
  }
  await Promise.all([client.close(), client.close()]);
  await ended.promise;
  const db = new DatabaseSync(join(client.directory, 'analysis.sqlite'), { readOnly: true });
  try { assert.deepEqual(db.prepare('SELECT active FROM analysis_requests').all().map(row => row.active), [0]); }
  finally { db.close(); }
  const restarted = await start('orgbravo', { directory: client.directory });
  assert.deepEqual(await personal(restarted, 'get'), { ok: true, roomId, goal: null, monitor: null, records: [] });
}

test('停止只读监控会中止在途分析并释放 SQLite 占用', { timeout: 10_000 }, t => cancelMonitor(t, true));
test('关闭工作台会中止在途分析，重复关闭后可重启且不自动恢复监控', { timeout: 10_000 }, t => cancelMonitor(t, false));

test('真实本机中心核对授权与回执，明确托管后才访问模型，停止时取消分析，撤权后拒绝再次调控', { timeout: 10_000 }, async t => {
  const received = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  let submitted = 0;
  const { start, login, revoke, token } = await environment(t, (req, res, body) => {
    submitted++;
    assert.equal(req.url, '/v1/responses');
    res.once('close', stopped.resolve);
    received.resolve(JSON.parse(body));
  });
  login({});
  const { url } = await start('orgbravo');
  const manage = data => post(url, '/api/managed', data);
  const operate = data => post(url, '/api/operation', data);
  const desktop = async () => (await (await fetch(url + '/api/state', {
    headers: { 'X-Orgbravo-Detail': 'summary' },
  })).json()).health.desktop;
  const state = await (await fetch(url + '/api/state')).json();
  assert.deepEqual(state.health.desktop, { browser: null, pending: 0, prepared: 0 });
  assert.deepEqual(state.controlAccountIds, [accountId]);
  const room = state.rooms.find(row => row.roomId === roomId);
  assert.equal(room.anchorName, anchorName);
  assert.equal(state.accounts[0].awemes[0].anchorName, anchorName);
  assert.deepEqual({ partial: room.partial, spend: room.sessionSpendFen, orders: room.orderCount, at: room.ordersAt },
    { partial: false, spend: 0, orders: 0, at: now() });
  const { id } = state.accounts[0].detail.standard[0];
  const target = { ...scope, edition: 'standard', id, enabled: false };
  const prepared = await (await operate({ action: 'prepare', target })).json();
  assert.equal(prepared.state, 'prepared', prepared.error);
  assert.match(prepared.requestId, /^[1-9]\d{0,31}$/u);
  assert.equal(prepared.route, 'api');
  assert.deepEqual(prepared.target, target);
  assert.deepEqual(await desktop(), { browser: null, pending: 0, prepared: 1 });
  const cancelled = await (await operate({ action: 'cancel', requestId: prepared.requestId })).json();
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual(await desktop(), { browser: null, pending: 0, prepared: 0 });
  assert.deepEqual(await (await manage({ action: 'status' })).json(), { ok: true, sessions: [] });
  assert.equal(submitted, 0);
  const grant = { action: 'start', ...scope, model, targetCostFen: 2000, targetOrders: 20, maxActions: 1,
    durationMinutes: 10, targets: [{ edition: 'standard', id, enable: false, pause: true }] };
  const running = await (await manage(grant)).json();
  assert.equal(running.ok, true, running.error);
  assert.equal(running.sessions[0].state, 'running');
  assert.deepEqual(Object.keys(running.sessions[0]).sort(),
    ['accountId', 'actions', 'expiresAt', 'maxActions', 'message', 'nextAt', 'roomId', 'state']);
  const request = await received.promise;
  assert.equal(request.model, model);
  assert.equal(request.store, false);
  const payload = request.input[0].content;
  for (const value of [roomId, accountId, id, token, anchorName, demoAccounts[1].host.awemeId]) assert.ok(!payload.includes(value));
  const input = JSON.parse(payload);
  assert.equal(input.目标实单成本分, grant.targetCostFen);
  assert.equal(input.目标订单量, grant.targetOrders);
  assert.equal(input.当日授权对象[0].允许暂停, true);
  assert.equal(input.当日授权对象[0].允许开启, false);
  assert.equal((await manage(grant)).status, 409);
  const ended = await (await manage({ action: 'stop', ...scope })).json();
  assert.equal(ended.sessions[0].state, 'stopped');
  assert.equal(ended.sessions[0].actions, 0);
  assert.doesNotMatch(ended.sessions[0].message, /中心未确认释放/u);
  await stopped.promise;
  const history = await (await operate({ action: 'history', accountId })).json();
  assert.deepEqual(history.rows, [cancelled]);
  revoke();
  assert.deepEqual((await (await fetch(url + '/api/state')).json()).controlAccountIds, []);
  assert.equal((await operate({ action: 'prepare', target })).status, 403);
  assert.equal((await manage(grant)).status, 403);
  assert.equal(submitted, 1);
});

async function beginManagement(client) {
  const state = await (await fetch(client.url + '/api/state')).json();
  const { id } = state.accounts[0].detail.standard[0];
  const grant = { action: 'start', ...scope, model, targetCostFen: 2025, targetOrders: 16, maxActions: 1,
    durationMinutes: 5, targets: [{ edition: 'standard', id, enable: false, pause: true }] };
  const started = await (await post(client.url, '/api/managed', grant)).json();
  assert.equal(started.ok, true, started.error);
  assert.equal(started.sessions[0].state, 'running');
  return grant;
}

async function managedOutcome(client) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const { sessions } = await (await post(client.url, '/api/managed', { action: 'status' })).json();
    const [session] = sessions;
    if (session.state !== 'running' || session.message.includes('维持当前投放')) return session;
    await wait(15);
  }
  assert.fail('未能在时限内取得本场托管决策状态');
}

test('桌面托管在原明细达到 115 秒时等待中心完成刷新并复核，取得授权后只分析一次', { timeout: 12_000 }, async t => {
  let origin, submissions = 0;
  const time = () => origin === undefined ? now() : now() + 115_227 + Math.floor(performance.now() - origin);
  const { start, login, snapshot, tick } = await timedEnvironment(t, (req, res) => {
    assert.equal(req.url, '/v1/responses');
    submissions++;
    answer(res, JSON.stringify({ action: 'hold' }));
  }, time);
  login({});
  const client = await start('orgbravo');
  const initial = snapshot().accounts[0];
  assert.equal(initial.detailAt, now());
  assert.equal(initial.stale, false);
  origin = performance.now();
  async function refresh() {
    const deadline = origin + 4000;
    while (!snapshot().health.directory.pending && performance.now() < deadline) await wait(10);
    const pending = snapshot();
    assert.equal(pending.health.directory.pending, 1);
    assert.equal(pending.accounts[0].stale, true);
    assert.equal(pending.accounts[0].detailAt, initial.detailAt);
    assert.equal(submissions, 0);
    await tick();
    const updated = snapshot();
    assert.equal(updated.health.directory.pending, 0);
    assert.equal(updated.accounts[0].stale, false);
    assert.ok(updated.accounts[0].detailAt >= initial.detailAt + 115_227);
  }
  await Promise.all([beginManagement(client), refresh()]);
  const session = await managedOutcome(client);
  assert.equal(session.state, 'running', session.message);
  assert.equal(session.actions, 0);
  assert.equal(submissions, 1);
  const stopped = await (await post(client.url, '/api/managed', { action: 'stop', ...scope })).json();
  assert.equal(stopped.sessions[0].state, 'stopped');
  assert.doesNotMatch(stopped.sessions[0].message, /中心未确认释放/u);
});

test('托管维持仅记录一次，跨重启可查，同目录的其他设备和撤权设备不可读取且不恢复托管', { timeout: 15_000 }, async t => {
  const entered = Promise.withResolvers();
  let submissions = 0;
  const { start, login, token, addDevice, revoke } = await environment(t, (req, res) => {
    assert.equal(req.url, '/v1/responses');
    submissions++;
    entered.resolve(res);
  });
  const access = randomUUID();
  login({ access });
  const client = await start('orgbravo');
  const { directory } = client;
  const filename = join(directory, 'decisions.sqlite');
  const readHistory = local => post(local.url, '/api/decisions', { roomId });
  const empty = { ok: true, roomId, records: [] };
  assert.deepEqual(await (await readHistory(client)).json(), empty);
  const grant = await beginManagement(client);
  const pending = await entered.promise;
  await assert.rejects(stat(filename), { code: 'ENOENT' });
  const raw = JSON.stringify({ action: 'hold' });
  answer(pending, raw);
  const session = await managedOutcome(client);
  assert.equal(session.state, 'running', session.message);
  assert.equal(session.actions, 0);
  assert.equal((await stat(filename)).mode & 0o777, 0o600);
  const expected = { ...empty, records: [{ at: now(), accountId, action: 'hold', edition: null, id: null,
    previous: null, next: null, orderCount: 0, sessionSpendFen: 0, targetOrders: grant.targetOrders,
    targetCostFen: grant.targetCostFen, phase: 'hold', requestId: null }] };
  const results = await Promise.all([readHistory(client), readHistory(client)]);
  for (const result of results) assert.deepEqual(await result.json(), expected);
  await client.close();
  const bytes = await readFile(filename);
  for (const value of [token, access, raw, model, anchorName, '目标实单成本分', '当日授权对象']) assert.ok(!bytes.includes(value));
  const credential = addDevice([accountId]);
  const peer = await start('orgbravo', { directory, credential });
  assert.deepEqual(await (await readHistory(peer)).json(), empty);
  await peer.close();
  const restarted = await start('orgbravo', { directory });
  assert.deepEqual(await (await readHistory(restarted)).json(), expected);
  assert.deepEqual(await (await post(restarted.url, '/api/managed', { action: 'status' })).json(), { ok: true, sessions: [] });
  revoke();
  const denied = await readHistory(restarted);
  assert.equal(denied.status, 403);
  assert.doesNotMatch(await denied.text(), /targetOrders|targetCostFen|hold/u);
  assert.equal(submissions, 1);
});

test('本机决策库不可写时在提交前停止托管，中心没有操作回执且未启动浏览器', { timeout: 10_000 }, async t => {
  let submitted = 0;
  const { start, login } = await environment(t, (req, res) => {
    assert.equal(req.url, '/v1/responses');
    submitted++;
    answer(res, JSON.stringify({ action: 'pause', index: 1 }));
  });
  login({});
  const client = await start('orgbravo');
  await mkdir(join(client.directory, 'decisions.sqlite'), { mode: 0o700 });
  await beginManagement(client);
  const session = await managedOutcome(client);
  assert.equal(session.state, 'error');
  assert.equal(session.actions, 0);
  assert.match(session.message, /决策记录保存失败.*未提交调控/u);
  const history = await post(client.url, '/api/operation', { action: 'history', accountId });
  assert.deepEqual(await history.json(), { ok: true, rows: [] });
  const state = await (await fetch(client.url + '/api/state')).json();
  assert.deepEqual(state.health.desktop, { browser: null, pending: 0, prepared: 0 });
  assert.equal(submitted, 1);
});

const inspectionPath = '/api/inspection';
const inspectionTarget = { ...scope, edition: 'standard', id: '1900000000000012301' };
const idle = { browser: null, pending: 0, prepared: 0 };

async function inspectionCenter(t) {
  const home = await mkdtemp(join(tmpdir(), 'orgbravo-client-inspection-'));
  const profileId = 'isolated-profile-' + randomUUID();
  const token = randomUUID();
  const requests = [], clients = [];
  const snapshot = { company: 'orgbravo', version: '2.0', asOf: now(), accounts: [], rooms: [], watch: [],
    controlAccountIds: [], health: { directoryReady: true, desktop: { inspection: true, profileId } } };
  let barrier;
  function block() {
    barrier = { received: Promise.withResolvers(), closed: Promise.withResolvers() };
    return { received: barrier.received.promise, closed: barrier.closed.promise };
  }
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, detail: req.headers['x-orgbravo-detail'] });
    if (req.method !== 'GET' || req.url !== '/api/state' || req.headers.authorization !== 'Bearer ' + token) {
      return json(res, 403, { error: '拒绝其他请求' });
    }
    if (barrier) {
      res.once('close', barrier.closed.resolve);
      barrier.received.resolve();
      barrier = null;
      return;
    }
    json(res, 200, snapshot);
  });
  t.after(async () => {
    try {
      await Promise.all(clients.map(client => client.close()));
      const stop = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await stop;
    } finally { await rm(home, { recursive: true, force: true }); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const centerUrl = 'http://127.0.0.1:' + server.address().port;
  const configured = { centerUrl, token, profileId };
  async function start(options) {
    const directory = join(home, 'client-' + clients.length);
    const client = await startClient({ directory, now, port: 0, ...options });
    clients.push(client);
    return client;
  }
  return { home, configured, snapshot, start, requests, block };
}

test('首次连接提示导入本人只读配置，保留手动设置权限和重启步骤', async t => {
  const { start, configured, requests } = await inspectionCenter(t);
  const setup = await start({});
  const instructions = await (await fetch(setup.url)).text();
  assert.match(instructions, /双击「导入企业乙设备\.command」，选择管理员为本人签发的 <code>client\.json<\/code>/u);
  assert.ok(instructions.includes('chmod 600 ~/.local/share/ai-ocean-public/2.0/client.json'));
  assert.ok(instructions.includes('AI_OCEAN_PUBLIC_20_CONFIG'));
  assert.match(instructions, /重启看板<\/h3>.*退出当前看板进程，再打开「打开投放看板\.command」/u);
  assert.doesNotMatch(instructions, /<input|<form|<script/u);
  const connected = await start(configured);
  assert.doesNotMatch(await (await fetch(connected.url)).text(), /导入企业乙设备\.command/u);
  assert.deepEqual(requests, []);
});

test('浏览器核对能力仅由本机正式配置提供，演示、空配置和缺少档案均不可用', async t => {
  const { start, configured, snapshot, requests } = await inspectionCenter(t);
  const { centerUrl, token, profileId } = configured;
  const disconnected = await start({ profileId });
  const demo = await start({ ...configured, demo: true });
  const ordinary = await start({ centerUrl, token });
  const enabled = await start(configured);
  assert.deepEqual(requests, []);
  for (const [local, status] of [[disconnected, 503], [demo, 403], [ordinary, 403]]) {
    const refused = await post(local.url, inspectionPath, inspectionTarget);
    assert.equal(refused.status, status);
    assert.equal((await refused.text()).includes(profileId), false);
  }
  assert.deepEqual(requests, []);
  async function desktop(local) {
    const result = await fetch(local.url + '/api/state', { headers: { 'X-Orgbravo-Detail': 'summary' } });
    const bytes = await result.text();
    assert.equal(result.status, 200);
    assert.equal(bytes.includes(profileId) || bytes.includes(token), false);
    return JSON.parse(bytes).health.desktop;
  }
  assert.equal(await desktop(demo), undefined);
  assert.deepEqual(await desktop(ordinary), idle);
  assert.deepEqual(await desktop(enabled), { ...idle, inspection: true });
  assert.deepEqual(await (await post(enabled.url, '/api/managed', { action: 'status' })).json(), { ok: true, sessions: [] });
  assert.deepEqual(await desktop(enabled), { ...idle, inspection: true });
  snapshot.demo = true;
  assert.equal(await desktop(enabled), undefined);
  assert.deepEqual(requests, Array(5).fill({ method: 'GET', path: '/api/state', detail: 'summary' }));
});

test('只读核对仅接受同源 POST 和四个完整字段，拒绝页面地址、脚本、标签、写操作和许可证', async t => {
  const { start, configured, requests } = await inspectionCenter(t);
  const { url } = await start(configured);
  const endpoint = url + inspectionPath;
  const headers = { Origin: url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0' };
  const body = JSON.stringify(inspectionTarget);
  const send = changes => fetch(endpoint, { method: 'POST', headers: { ...headers, ...changes }, body });
  assert.equal((await fetch(endpoint)).status, 405);
  assert.equal((await fetch(endpoint, { method: 'HEAD' })).status, 405);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Orgbravo': '2.0' }, body })).status, 403);
  assert.equal((await send({ Origin: configured.centerUrl })).status, 403);
  assert.equal((await send({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await send({ 'X-Orgbravo': '1.01' })).status, 403);
  assert.equal((await send({ 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await fetch(endpoint + '?id=1', { method: 'POST', headers, body })).status, 400);
  assert.equal((await fetch(endpoint, { method: 'POST', headers, body: body.slice(0, -1) + ',"id":"1"}' })).status, 400);
  for (const key of Object.keys(inspectionTarget)) {
    const missing = { ...inspectionTarget };
    delete missing[key];
    assert.equal((await post(url, inspectionPath, missing)).status, 400);
  }
  for (const changes of [{ accountId: Number(accountId) }, { roomId: '0' + roomId }, { id: '1'.repeat(33) },
    { id: 42 }, { id: '名称' }, { edition: 'marketing' }, { edition: 'project' }, { edition: null },
    { profileId: 'other' }, { targetId: 'tab' }, { tabId: 'tab' }, { label: 'p1' }, { url: configured.centerUrl },
    { script: 'invalid' }, { projectId: '1' }, { enabled: true }, { rate: 35 }, { action: 'permit' },
    { requestId: '1' }, { permitUntil: now() + 1000 }, { selected: true }, { day: '2026-12-11' }]) {
    assert.equal((await post(url, inspectionPath, { ...inspectionTarget, ...changes })).status, 400);
  }
  assert.equal((await post(url, '/api/control', { action: 'inspection', ...inspectionTarget })).status, 403);
  assert.equal((await post(url, '/api/operation', { action: 'inspection', ...inspectionTarget })).status, 400);
  assert.equal((await post(url, '/api/browser', inspectionTarget)).status, 404);
  assert.deepEqual(requests, []);
});

test('项目与任务核对只请求所选户，缺少权限、中心演示和限流时停止核对', async t => {
  const { start, configured, snapshot, requests } = await inspectionCenter(t);
  const client = await start(configured);
  for (const edition of ['standard', 'task']) {
    const denied = await post(client.url, inspectionPath, { ...inspectionTarget, edition });
    assert.equal(denied.status, 403);
    const error = await denied.text();
    assert.equal(error.includes(configured.profileId) || error.includes(configured.token), false);
  }
  snapshot.demo = true;
  assert.equal((await post(client.url, inspectionPath, inspectionTarget)).status, 403);
  snapshot.demo = false;
  snapshot.health.throttled = true;
  assert.equal((await post(client.url, inspectionPath, inspectionTarget)).status, 429);
  assert.deepEqual(requests, Array(4).fill({ method: 'GET', path: '/api/state', detail: accountId }));
  const summary = await (await fetch(client.url + '/api/state')).json();
  assert.deepEqual(summary.health.desktop, { ...idle, inspection: true });
});

test('只读核对拒绝并发，网页断开和工作台关闭均取消在途读取且不重试', { timeout: 10_000 }, async t => {
  const { start, configured, requests, block } = await inspectionCenter(t);
  const client = await start(configured);
  const caller = new AbortController();
  const first = block();
  const interrupted = post(client.url, inspectionPath, inspectionTarget, caller.signal);
  await first.received;
  assert.equal((await post(client.url, inspectionPath, inspectionTarget)).status, 429);
  assert.equal(requests.length, 1);
  caller.abort();
  await assert.rejects(interrupted, { name: 'AbortError' });
  await first.closed;
  const second = block();
  const closing = assert.rejects(post(client.url, inspectionPath, { ...inspectionTarget, edition: 'task' }), { name: 'TypeError' });
  await second.received;
  await client.close();
  await Promise.all([closing, second.closed]);
  assert.deepEqual(requests, Array(2).fill({ method: 'GET', path: '/api/state', detail: accountId }));
});

test('明确配置档案后，启动器、独立客户端与只读查询均不会主动核对网页', { timeout: 15_000 }, async t => {
  const { home, configured, requests } = await inspectionCenter(t);
  const config = join(home, 'client.json');
  await writeFile(config, JSON.stringify({ ...configured, port: 0 }), { mode: 0o600 });
  const env = { HOME: home, TMPDIR: home, AI_OCEAN_PUBLIC_20_CONFIG: config };
  const args = ['--permission', '--allow-fs-read=*', '--allow-fs-write=' + home];
  const filename = path => fileURLToPath(new URL('../' + path, import.meta.url));
  for (const [entry, flags] of [['src/orgbravo/client.mjs', ['--open']], ['scripts/orgbravo-release-launch.mjs', ['--config', config]]]) {
    const processArgs = [...args, filename(entry), ...flags];
    const child = spawn(process.execPath, processArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'exit');
    try {
      const line = await Promise.race([once(child.stdout, 'data').then(([part]) => String(part)), exited.then(() => '')]);
      const origin = new RegExp(String.raw`^企业乙投放看板 ${RegExp.escape(releaseVersion)} (http://127\.0\.0\.1:\d+)\n$`, 'u').exec(line)?.[1];
      assert.ok(origin);
      const state = await (await fetch(origin + '/api/state', { headers: { 'X-Orgbravo-Detail': 'summary' } })).json();
      assert.deepEqual(state.health.desktop, { ...idle, inspection: true });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      assert.deepEqual(await exited, [0, null]);
    }
  }
  const query = await promisify(execFile)(process.execPath, [...args, filename('scripts/orgbravo-query.mjs'),
    '--config', config, '--json'], { env, timeout: 5000 });
  assert.equal(query.stdout.includes(configured.token) || query.stdout.includes(configured.profileId), false);
  assert.deepEqual(requests, Array(3).fill({ method: 'GET', path: '/api/state', detail: 'summary' }));
});
