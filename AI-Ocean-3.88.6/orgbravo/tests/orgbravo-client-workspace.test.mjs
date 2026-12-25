import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createChatGPT } from '../src/dashboard/chatgpt.mjs';
import { shareScope } from '../src/dashboard/chatgpt-protocol.mjs';
import { startClient } from '../src/orgbravo/client.mjs';
import { releaseVersion } from '../src/orgbravo/version.mjs';

const path = '/api/workspace';
const overview = { domain: 'overview', request: { action: 'read' } };
const check = { domain: 'local', request: { action: 'check' } };
const roomId = '90123456789012345678901234567890';
const accountId = '80123456789012345678901234567890';
const project = { accountId, roomId, edition: 'standard', id: '123', enabled: false };
const operator = { deviceId: 'test-device', name: '合成投手', status: 'active', expiresAt: null, expiring: false,
  viewIds: [accountId], controlIds: [], managedIds: [], requiresPolicy: true };
const data = { release: '2.1', admin: false, operator, asOf: Date.UTC(2026, 11, 12, 1) };
const headers = url => ({ 'Content-Type': 'application/json', Origin: url, 'X-Orgbravo': '2.0' });
const post = (url, body, options) => fetch(url + path, { method: 'POST', headers: headers(url),
  body: JSON.stringify(body), ...options });
const reply = (res, status, value) => res.writeHead(status, { 'Content-Type': 'application/json' })
  .end(typeof value === 'string' ? value : JSON.stringify(value));

async function environment(t, serve) {
  const directory = await mkdtemp(join(tmpdir(), 'td-workspace-'));
  const token = randomUUID(), profileId = '隔离编号-' + randomUUID();
  const clients = [], requests = [];
  const server = createServer(async (req, res) => {
    let value = '';
    for await (const part of req) value += part;
    requests.push({ path: req.url, method: req.method, headers: req.headers, body: value ? JSON.parse(value) : null });
    serve(req, res, token);
  });
  t.after(async () => {
    try { await Promise.all(clients.map(client => client.close())); }
    finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const centerUrl = 'http://127.0.0.1:' + server.address().port + '/orgbravo/v2/';
  async function start(options) {
    const client = await startClient({ directory, token, centerUrl, port: 0, ...options });
    clients.push(client);
    return client;
  }
  return { start, directory, token, profileId, centerUrl, requests };
}

async function rawStatus(url, extra) {
  const req = request(url + path, { method: 'POST', headers: { ...headers(url), ...extra } });
  req.end(JSON.stringify(overview));
  const [res] = await once(req, 'response');
  res.resume();
  return res.statusCode;
}

test('工作区只接受同源 JSON，拒绝重复键、身份和请求头注入、嵌套指令与越权动作', async t => {
  const env = await environment(t, (_, res) => reply(res, 500, {}));
  const { url } = await env.start({});
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT']) {
    const result = await fetch(url + path, { method });
    assert.equal(result.status, 405);
    assert.equal(result.headers.get('allow'), 'POST');
    assert.equal(result.headers.has('access-control-allow-origin'), false);
  }
  for (const item of [{ Origin: 'null' }, { Origin: env.centerUrl }, { Origin: [url, url] }, { Host: 'localhost' },
    { 'X-Orgbravo': '2.1' }, { 'X-Orgbravo': ['2.0', '2.0'] }, { 'Sec-Fetch-Site': 'same-site' },
    { 'Sec-Fetch-Site': 'cross-site' }]) assert.equal(await rawStatus(url, item), 403);
  for (const key of ['X-Orgbravo-Detail', 'X-Device-Id', 'X-Admin', 'X-Orgbravo-Time', 'Authorization', 'Cookie']) {
    assert.equal(await rawStatus(url, { [key]: 'injected' }), 400);
  }
  assert.equal((await post(url, overview, { headers: { ...headers(url), 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await post(url, overview, { body: ' '.repeat(65537) })).status, 413);
  assert.equal((await fetch(url + path + '?action=commit', { method: 'POST', headers: headers(url),
    body: JSON.stringify(overview) })).status, 400);
  for (const body of ['{"domain":"team","domain":"overview","request":{"action":"read"}}',
    '{"domain":"overview","request":{"action":"list","\\u0061ction":"read"}}',
    '{"domain":"safety","request":{"action":"emergency","reason":"检查","reason":"核查"}}', Buffer.from([0xff])]) {
    assert.equal((await post(url, null, { body })).status, 400);
  }
  const invalid = [null, [], {}, { domain: 'team', request: [] }, { ...overview, action: 'commit' },
    { ...overview, admin: true }, { ...overview, headers: {} }, { ...overview, domain: ['overview'] },
    { domain: 'local', request: { action: 'check', profileId: '注入' } },
    { domain: 'team', request: { action: 'suspend', version: 0, deviceId: 'x\r\ny' } },
    { domain: 'team', request: { action: 'resume', version: 0, deviceId: 'x', actorId: 'admin' } },
    { domain: 'team', request: { action: 'list', deviceId: 'admin' } },
    { domain: 'roster', request: { action: 'list', admin: true } },
    { domain: 'safety', request: { action: 'modelFault', roomId, accountId, leaseId: '1' } },
    { domain: 'safety', request: { action: 'emergency', reason: { action: 'commit' } } },
    ...[{ projectId: '456' }, { enabled: true }, { edition: 'marketing' }, { edition: 'task' }, { edition: 'unknown' }]
      .map(change => ({ domain: 'safety', request: { action: 'grant', ...project, projectId: '123',
        budgetFen: 1000, limitFen: 500, durationMinutes: 5, ...change } }))];
  for (const domain of ['overview', 'local', 'team', 'roster', 'settlement', 'maintenance', 'safety', 'selection', 'control', '__proto__']) {
    for (const action of ['commit', 'prepare', 'permit', 'claimManaged', 'workspace']) {
      invalid.push({ domain, request: { action, target: project } });
    }
  }
  for (const body of invalid) assert.equal((await post(url, body)).status, 400, JSON.stringify(body));
  assert.deepEqual(env.requests, []);
  assert.deepEqual(await readdir(env.directory), []);
});

test('工作区校验中心身份和时钟，检查本机连接时不启动浏览器、不查询模型、不返回档案', async t => {
  let time;
  const env = await environment(t, (_, res) => {
    if (time) res.setHeader('X-Orgbravo-Time', time);
    reply(res, 200, { ok: true, data });
  });
  const previous = process.env.PATH;
  process.env.PATH = env.directory;
  t.after(() => { process.env.PATH = previous; });
  const { url } = await env.start({ profileId: env.profileId });
  const expected = { release: '2.1', profileConfigured: true, browserAvailable: false, centerReady: true,
    clockReady: false, gptConnected: false };
  assert.deepEqual(await (await post(url, check)).json(), { ok: true, data: expected });
  assert.deepEqual(await readdir(env.directory), []);
  createChatGPT({ directory: env.directory }).close();
  const db = new DatabaseSync(join(env.directory, 'chatgpt', 'session.sqlite'));
  try {
    db.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)')
      .run('isolated', 'local', 'local@example.invalid', JSON.stringify({ access: randomUUID(), expires: Date.now() + 60_000,
        scopes: [shareScope] }));
    db.exec("UPDATE local_host SET selected='isolated' WHERE id=1");
  } finally { db.close(); }
  time = Date.now();
  assert.deepEqual(await (await post(url, check)).json(), { ok: true, data: { ...expected, clockReady: true, gptConnected: true } });
  time += 60_000;
  assert.deepEqual(await (await post(url, check)).json(), { ok: true, data: { ...expected, centerReady: false, gptConnected: true } });
  time = Date.now();
  const response = await post(url, overview);
  assert.deepEqual(await response.json(), { ok: true, data });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(env.requests.length, 4);
  for (const req of env.requests) {
    assert.equal(req.method, 'POST');
    assert.equal(req.path, '/orgbravo/v2/api/control');
    assert.equal(req.headers.authorization, 'Bearer ' + env.token);
    assert.deepEqual(Object.keys(req.headers).sort(), ['accept', 'authorization', 'connection', 'content-length', 'content-type', 'host', 'x-ocean-trace']);
    assert.match(req.headers['x-ocean-trace'], /^[a-f0-9]{32}$/u);
    assert.deepEqual(req.body, { action: 'workspace', ...overview });
  }
});

test('工作区概览兼容旧回包，仅接受约定的服务异常且保持原有权限', async t => {
  let current = data;
  const env = await environment(t, (_, res) => reply(res, 200, { ok: true, data: current }));
  const { url } = await env.start({});
  const injected = { domain: 'overview', request: { action: 'read', serviceIssue: 'expired' } };
  assert.equal((await post(url, injected)).status, 400);
  assert.deepEqual(env.requests, []);
  const restricted = { ...data, operator: { ...operator, viewIds: [] } };
  const issues = ['directory', 'collector', 'expired'].map(serviceIssue => ({ ...restricted, serviceIssue }));
  for (const expected of [data, { ...data, admin: true }, ...issues]) {
    current = expected;
    const response = await post(url, overview);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, data: expected });
  }
  const invalid = ['unknown', 'Expired', '', null, true, 1, ['directory'], { admin: true }];
  for (const extra of [...invalid.map(serviceIssue => ({ serviceIssue })), { serviceIssue: 'expired', message: '内部信息' },
    { operator: { ...operator, serviceIssue: 'collector' } },
    { serviceIssue: 'directory', admin: true, operator: { ...operator, status: 'suspended' } }]) {
    current = { ...data, ...extra };
    const response = await post(url, overview);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: '中心返回的工作区数据无效' });
  }
});

test('工作区仅接收结构和权限范围有效的回包，保留业务状态与安全中文错误，禁止重定向及自动重发', async t => {
  let answer;
  const env = await environment(t, (_, res, token) => answer(res, token));
  const { url } = await env.start({});
  let calls = 0;
  async function send(status) {
    const response = await post(url, overview);
    assert.equal(response.status, status);
    const result = await response.json();
    assert.deepEqual(Object.keys(result), ['error']);
    assert.match(result.error, /\p{Script=Han}/u);
    assert.ok(!result.error.includes(env.token));
    assert.equal(env.requests.length, ++calls);
    return result.error;
  }
  const bad = [{ ok: true }, { ok: false, data }, { ok: true, data, route: 'api' }, { ok: true, data: [] },
    '{"ok":true,"data":{"admin":false,"admin":true}}', ...[{ admin: 1 }, { release: '2.0' }, { operators: [] },
      { operator: { ...operator, name: env.token } }, { operator: { ...operator, managedIds: [accountId] } },
      { operator: { ...operator, tokenHash: '内部字段' } }].map(item => ({ ok: true, data: { ...data, ...item } }))];
  for (const body of bad) {
    answer = res => reply(res, 200, body);
    await send(502);
  }
  for (const status of [400, 401, 403, 404, 409, 413, 422, 429, 503, 504]) {
    answer = (res, token) => reply(res, status, { error: '错误 ' + token });
    await send(status);
  }
  answer = res => reply(res, 409, { error: '名册版本已更新，请刷新后重新核对' });
  assert.equal(await send(409), '名册版本已更新，请刷新后重新核对');
  answer = res => res.writeHead(302, { Location: '/second' }).end();
  await send(502);
});

test('工作区名册解除保留原请求，停用失效条目仅允许额外提交布尔真值确认', async t => {
  const env = await environment(t, (_, res) => reply(res, 200, { ok: true, data: { entries: [] } }));
  const { url } = await env.start({});
  const remove = { action: 'remove', id: randomUUID(), version: 1, effectiveAt: data.asOf };
  const confirmed = { ...remove, id: randomUUID(), version: 2, confirmed: true };
  const submit = request => post(url, { domain: 'roster', request });
  for (const request of [remove, confirmed]) assert.equal((await submit(request)).status, 200);
  for (const value of [false, null, 1, 'true', [true], { confirmed: true }]) {
    assert.equal((await submit({ ...remove, confirmed: value })).status, 400);
  }
  assert.equal((await submit({ ...confirmed, inactive: true })).status, 400);
  assert.equal((await submit({ action: 'sync', confirmed: true })).status, 400);
  assert.deepEqual(env.requests.map(row => row.body),
    [remove, confirmed].map(request => ({ action: 'workspace', domain: 'roster', request })));
});

test('工作区对名册同步和独立核查、结案各等待超过 35 秒，每个请求只提交一次', { timeout: 45_000 }, async t => {
  const env = await environment(t, (_, res) => setTimeout(() => reply(res, 409, { error: '需重新核对' }), 35_100).unref());
  const { url } = await env.start({});
  const requests = [{ domain: 'roster', request: { action: 'sync' } },
    { domain: 'safety', request: { action: 'inspect', requestId: '456' } },
    { domain: 'safety', request: { action: 'resolve', requestId: '789', reviewId: randomUUID(), reason: '人工核查' } }];
  const results = await Promise.all(requests.map(body => post(url, body)));
  for (const response of results) assert.equal(response.status, 409);
  assert.deepEqual(env.requests.map(req => req.body).sort((a, b) => a.request.action.localeCompare(b.request.action)),
    requests.map(body => ({ action: 'workspace', ...body })).sort((a, b) => a.request.action.localeCompare(b.request.action)));
});

test('工作区在页面断开、关闭与正文超时时取消在途中心读取，不重发', { timeout: 25_000 }, async t => {
  let arrived, closed;
  const env = await environment(t, (_, res) => {
    res.once('close', closed.resolve);
    res.writeHead(200, { 'Content-Type': 'application/json' }).write('{"ok":');
    arrived.resolve();
  });
  for (const action of ['abort', 'close', 'timeout']) {
    const client = await env.start({});
    arrived = Promise.withResolvers();
    closed = Promise.withResolvers();
    const controller = new AbortController();
    const pending = post(client.url, overview, { signal: controller.signal });
    await arrived.promise;
    if (action === 'timeout') assert.equal((await pending).status, 504);
    else {
      const rejected = assert.rejects(pending, { name: action === 'abort' ? 'AbortError' : 'TypeError' });
      if (action === 'abort') controller.abort();
      else await Promise.all([client.close(), client.close()]);
      await rejected;
    }
    await closed.promise;
    await client.close();
  }
  assert.equal(env.requests.length, 3);
});

test('工作区演示禁网，未配置设备仅提供本机检查，智擎项目调控依赖中心连接', async t => {
  const env = await environment(t, (_, res) => reply(res, 200, { company: 'orgbravo', version: '2.0',
    asOf: data.asOf, accounts: [], rooms: [], watch: [], health: {}, demo: true }));
  const demo = await env.start({ demo: true, profileId: env.profileId });
  const simulation = { domain: 'simulation', request: { action: 'status', roomId } };
  for (const body of [overview, check, simulation]) assert.equal((await post(demo.url, body)).status, 403);
  const setup = await env.start({ centerUrl: undefined, token: undefined });
  assert.ok((await (await fetch(setup.url)).text()).includes(`首次连接 · 企业乙 ${releaseVersion}`));
  assert.equal((await post(setup.url, overview)).status, 503);
  assert.equal((await post(setup.url, simulation)).status, 400);
  const { data: local } = await (await post(setup.url, check)).json();
  assert.equal(local.centerReady, false);
  assert.equal(local.clockReady, false);
  assert.equal(local.profileConfigured, false);
  const { url } = await env.start({ centerUrl: env.centerUrl.replace('http:', 'https:') });
  const managed = { action: 'start', accountId, roomId, targetCostFen: 500, targetOrders: 10, durationMinutes: 5,
    maxActions: 1, model: 'synthetic', targets: ['marketing', 'standard'].map(edition =>
      ({ edition, id: '123', enable: false, pause: true })) };
  for (const [route, body] of [['operation', { action: 'prepare', target: project }], ['managed', managed]]) {
    const response = await fetch(url + '/api/' + route, { method: 'POST', headers: headers(url), body: JSON.stringify(body) });
    assert.equal(response.status, 502);
    assert.doesNotMatch((await response.json()).error, /浏览器档案/u);
  }
  assert.deepEqual(env.requests, []);
  assert.deepEqual(await readdir(env.directory), []);
  const remote = await env.start({});
  assert.equal((await (await fetch(remote.url + '/api/state')).json()).demo, true);
  for (const body of [overview, check, simulation]) assert.equal((await post(remote.url, body)).status, 403);
  assert.deepEqual(env.requests.map(row => row.path), ['/orgbravo/v2/api/state']);
});

const chromium = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
test('隔离 Chromium 在首次连接页执行本机检查，工作区静态资源沿用 CSP 和精确白名单',
  { skip: !chromium && '需要项目离线 Chromium 环境', timeout: 30_000 }, async t => {
    const env = await environment(t, (_, res) => reply(res, 500, {}));
    const { url } = await env.start({ centerUrl: undefined, token: undefined });
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
    const browser = await chromium.launch({ channel: 'chrome', headless: true,
      args: ['--disable-background-networking', '--disable-sync', '--no-first-run'] });
    try {
      const page = await browser.newPage();
      const document = await page.goto(url);
      const policy = document.headers()['content-security-policy'];
      assert.match(policy, /script-src 'self'; style-src 'self'; connect-src 'self'/u);
      assert.match(policy, /frame-ancestors 'none'/u);
      assert.equal(await page.title(), `首次连接 · 企业乙 ${releaseVersion} 投放工作台`);
      const result = await page.evaluate(async body => {
        const response = await fetch('/api/workspace', { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Orgbravo': '2.0' }, body: JSON.stringify(body) });
        return response.json();
      }, check);
      assert.equal(result.ok, true);
      assert.equal(result.data.release, '2.1');
      for (const name of ['workspace', 'inbox', 'roster', 'team', 'safety', 'maintenance', 'creation', 'preferences', 'selection']) {
        for (const [ext, type] of [['css', 'text/css'], ['js', 'text/javascript']]) {
          const asset = '/' + name + '.' + ext;
          const response = await fetch(url + asset);
          assert.equal(response.headers.get('content-security-policy'), policy);
          assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
          const source = await readFile(new URL('../src/orgbravo/web' + asset, import.meta.url), 'utf8')
            .catch(error => { if (error.code === 'ENOENT') return null; throw error; });
          assert.equal(response.status, source === null ? 503 : 200, asset);
          if (source !== null) {
            assert.equal(response.headers.get('content-type'), type + '; charset=utf-8');
            assert.equal(await response.text(), source);
          }
        }
      }
      for (const asset of ['/settlement.js', '/local.css', '/workspace.mjs', '/client-workspace.mjs', '/team.js.map']) {
        assert.equal((await fetch(url + asset)).status, 404);
      }
    } finally { await browser.close(); }
    assert.deepEqual(env.requests, []);
  });
