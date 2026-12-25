import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { lstat, mkdtemp, readdir, readFile, rm, utimes } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { demoAccounts, startDemoSources } from '../scripts/orgbravo-demo-data.mjs';
import { createChatGPT } from '../src/dashboard/chatgpt.mjs';
import { shareScope } from '../src/dashboard/chatgpt-protocol.mjs';
import { openPrivateDb } from '../src/runtime/private-db.mjs';
import { startClient } from '../src/orgbravo/client.mjs';
import { startCenter } from '../src/orgbravo/server.mjs';
import { createLoopbackWriter } from '../src/orgbravo/writer.mjs';
import { orgbravoAppId as appId } from '../src/orgbravo/spi-protocol.mjs';
import { releaseVersion } from '../src/orgbravo/version.mjs';

const { accountId, host: { name, awemeId, roomId } } = demoAccounts[1];
const now = () => Date.UTC(2026, 11, 12, 2);
const list = { action: 'list' };
const read = { action: 'read' };
const model = 'synthetic-local';

async function submit(client, path, body, expected) {
  const { url } = client;
  const response = await fetch(url + '/api/' + path, { method: 'POST', headers: {
    Origin: url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0',
  }, body: JSON.stringify(body) });
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify([path, body.action, body.domain, result.error]));
  if (expected !== 200) {
    assert.deepEqual(Object.keys(result), ['error']);
    assert.match(result.error, /\p{Script=Han}/u);
    return result;
  }
  assert.equal(result.ok, true);
  return result;
}

async function workspace(client, domain, request, expected) {
  const result = await submit(client, 'workspace', { domain, request }, expected);
  if (expected !== 200) return result.error;
  assert.deepEqual(Object.keys(result).sort(), ['data', 'ok']);
  return result.data;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'td-client-workspace-'));
  const clients = [], tokens = [randomUUID(), randomUUID()];
  const devices = tokens.map((token, index) => ({ id: 'device-' + index, tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: [accountId], controlAccountIds: index === 0 ? [accountId] : [] }));
  let sources, center;
  t.after(async () => {
    try {
      await Promise.all(clients.map(client => client.close()));
      await center?.close();
      await sources?.close();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  sources = await startDemoSources({ now, openedAt: now() - 600_000, standalone: true });
  const write = createLoopbackWriter({ appId, port: 1, socketPath: join(root, 'disabled.sock'), now });
  center = await startCenter({ write, directory: join(root, 'center'), devices, now, intervalMs: 3_600_000,
    collectionAccountIds: [accountId],
    ocean: sources.ocean, orders: sources.orders, orderNames: { [awemeId]: name }, maintenanceEnabled: true });
  await center.center.tick();
  async function start(index, options) {
    const client = await startClient({ directory: join(root, devices[index].id), port: 0, now,
      centerUrl: center.url, token: tokens[index], ...options });
    clients.push(client);
    return client;
  }
  const admins = adminDeviceIds => center.replaceDevices(devices, write, { adminDeviceIds, stopLossAccountIds: [] });
  return { root, center, start, admins, tokens };
}

test('工作区由真实中心逐次核准身份，管理员仅能分配授权范围内的权限，撤权立即生效', async t => {
  const { start, admins, tokens } = await fixture(t);
  const owner = await start(0, { admin: true });
  const peer = await start(1, { admin: true });
  const initial = await workspace(owner, 'overview', read, 200);
  assert.equal(initial.admin, false);
  assert.equal(initial.operator.deviceId, 'device-0');
  assert.deepEqual(initial.operator.viewIds, [accountId]);
  assert.deepEqual(initial.operator.controlIds, [accountId]);
  assert.deepEqual(initial.operator.managedIds, [accountId]);
  await workspace(owner, 'team', list, 403);
  await workspace(owner, 'roster', { action: 'sync' }, 403);
  admins(['device-0']);
  assert.equal((await workspace(owner, 'overview', read, 200)).admin, true);
  assert.equal((await workspace(peer, 'overview', read, 200)).admin, false);
  await workspace(peer, 'team', list, 403);
  await workspace(peer, 'roster', list, 403);
  await workspace(peer, 'settlement', { action: 'repair', roomId, version: 0 }, 403);
  const settlement = await workspace(peer, 'settlement', list, 200);
  for (const key of ['entries', 'awemes', 'candidates', 'audit']) assert.deepEqual(settlement[key], []);
  const team = await workspace(owner, 'team', list, 200);
  assert.deepEqual(team.operators.map(row => row.admin), [true, false]);
  assert.ok(tokens.every(token => !JSON.stringify(team).includes(token)));
  const roster = await workspace(owner, 'roster', list, 200);
  assert.ok(roster.awemes.some(row => row.awemeId === awemeId));
  const safety = await workspace(peer, 'safety', list, 200);
  assert.deepEqual(safety.permissions.adminAccountIds, []);
  assert.deepEqual(safety.permissions.controlAccountIds, []);
  assert.deepEqual(safety.audit, []);
  const maintenance = await workspace(peer, 'maintenance', list, 200);
  assert.deepEqual(Object.keys(maintenance).sort(), ['alerts', 'asOf']);
  const request = { action: 'preflight', deviceId: 'device-1', version: team.version, name: '合成投手',
    viewIds: [accountId], controlIds: [], managedIds: [], expiresAt: now() + 86_400_000 };
  await workspace(owner, 'team', { ...request, admin: true }, 400);
  await workspace(owner, 'team', { ...request, controlIds: [accountId] }, 403);
  assert.equal((await workspace(owner, 'team', request, 200)).operator.name, request.name);
  const saved = await workspace(owner, 'team', { ...request, action: 'save' }, 200);
  assert.equal(saved.version, team.version + 1);
  assert.equal(saved.audit[0].actorId, 'device-0');
  assert.equal(saved.audit[0].deviceId, 'device-1');
  assert.match(await workspace(owner, 'team', { ...request, action: 'save' }, 409), /权限已变化/u);
  const effective = await workspace(peer, 'overview', read, 200);
  assert.equal(effective.operator.name, request.name);
  assert.equal(effective.operator.expiring, true);
  assert.deepEqual(effective.operator.controlIds, []);
  await workspace(owner, 'team', { action: 'suspend', deviceId: 'device-1', version: saved.version }, 200);
  const suspended = await workspace(peer, 'overview', read, 200);
  assert.equal(suspended.operator.status, 'suspended');
  assert.deepEqual(suspended.operator.viewIds, []);
  assert.equal((await workspace(peer, 'local', { action: 'check' }, 200)).centerReady, false);
  await workspace(peer, 'settlement', list, 403);
  admins([]);
  assert.equal((await workspace(owner, 'overview', read, 200)).admin, false);
  await workspace(owner, 'team', list, 403);
});

test('无浏览器档案时可预留与取消智擎 API 请求，中心接口不可用时不回退', async t => {
  const { start } = await fixture(t);
  const client = await start(0, {});
  const state = async () => (await fetch(client.url + '/api/state')).json();
  const snapshot = await state();
  const { id } = snapshot.accounts[0].detail.standard[0];
  const target = { edition: 'standard', accountId, roomId, id, enabled: false };
  const { requestId, route } = await submit(client, 'operation', { action: 'prepare', target }, 200);
  assert.equal(route, 'api');
  assert.deepEqual((await state()).health.desktop, { prepared: 1, pending: 0, browser: null });
  assert.equal((await submit(client, 'operation', { action: 'cancel', requestId }, 200)).state, 'cancelled');
  const second = await submit(client, 'operation', { action: 'prepare', target }, 200);
  const result = await submit(client, 'operation', { action: 'confirm', requestId: second.requestId, confirmParentId: null }, 200);
  assert.equal(result.route, 'api');
  assert.equal(result.state, 'failed');
  assert.deepEqual((await state()).health.desktop, { prepared: 0, pending: 0, browser: null,
    submissions: [{accountId, roomId, edition: 'standard', id, requestId: second.requestId, at: now(), state: 'failed'}] });
});

test('工作区拒绝网页冒报模型故障，真实托管只按持有的租约报告一次并释放授权', async t => {
  const { start, admins, center } = await fixture(t);
  admins(['device-1']);
  const admin = await start(1, {});
  const client = await start(0, {});
  const { version } = await workspace(admin, 'team', list, 200);
  await workspace(admin, 'team', { action: 'save', version, deviceId: 'device-0', name: '合成投手',
    viewIds: [accountId], controlIds: [accountId], managedIds: [accountId], expiresAt: null }, 200);
  const state = await (await fetch(client.url + '/api/state')).json();
  assert.equal(state.health.safetyEnabled, true);
  const { id } = state.accounts[0].detail.standard[0];
  const configuration = { action: 'configure', accountId, roomId, roomLimitFen: 500_000, accountLimitFen: 400_000,
    maxCostFen: 100_000, durationMinutes: 15, noOrderMinutes: 30 };
  await workspace(client, 'safety', configuration, 200);
  await workspace(client, 'safety', { action: 'modelFault', roomId, accountId, leaseId: '999' }, 400);
  assert.deepEqual((await workspace(admin, 'safety', list, 200)).alerts, []);
  await submit(client, 'managed', { action: 'start', model, accountId, roomId, targetOrders: 100,
    targetCostFen: 3000, durationMinutes: 5, maxActions: 1,
    targets: [{ edition: 'standard', id, enable: false, pause: true }] }, 200);
  let view;
  for (let i = 0; i < 100; i++) {
    view = await workspace(admin, 'safety', list, 200);
    if (view.alerts.length && !(await workspace(admin, 'team', list, 200)).leases.length) break;
    await delay(15);
  }
  assert.deepEqual(view.alerts.map(row => row.code), ['modelFault']);
  assert.equal(view.audit.filter(row => row.action === 'modelFault').length, 1);
  assert.deepEqual((await workspace(admin, 'team', list, 200)).leases, []);
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
});

test('工作区按未知域拒绝旧版模拟托管请求，不转发、不调用模型，保留原设备历史', { timeout: 15_000 }, async t => {
  const { root, start, center } = await fixture(t);
  const directory = join(root, 'device-1');
  const incoming = channel('http.server.request.start');
  const outgoing = channel('undici:request:create');
  const centerPort = Number(new URL(center.url).port);
  const forwarded = [];
  const origins = new Set();
  function observe({ request }) {
    if (request.socket.localPort === centerPort) forwarded.push(request.url);
  }
  function recordOrigin({ request }) {
    origins.add(new URL(request.origin).origin);
  }
  incoming.subscribe(observe);
  outgoing.subscribe(recordOrigin);
  t.after(() => incoming.unsubscribe(observe));
  t.after(() => outgoing.unsubscribe(recordOrigin));

  const fresh = await start(1, { directory });
  const snapshot = await (await fetch(fresh.url + '/api/state')).json();
  assert.deepEqual(snapshot.controlAccountIds, []);
  assert.equal(snapshot.rooms.find(row => row.roomId === roomId).costBasis?.through, now());
  assert.deepEqual(forwarded.splice(0), ['/api/state']);
  const grant = { action: 'start', roomId, accountId, model, targetCostFen: 2500, targetOrders: 10, durationMinutes: 5,
    targets: [{ edition: 'standard', id: snapshot.accounts[0].detail.standard[0].id, enable: false, pause: true }] };
  const requests = [grant, { action: 'actual', roomId, recordId: '123', decision: 'pause', index: 1 }, { action: 'recap' },
    ...['get', 'status', 'history', 'stop', 'replay'].map(action => ({ action, roomId }))];
  async function rejected(client) {
    const invalid = await workspace(client, 'unknown', read, 400);
    await Promise.all(requests.map(async request => {
      assert.equal(await workspace(client, 'simulation', request, 400), invalid, request.action);
    }));
    for (const asset of ['/simulation.js', '/simulation.css']) {
      for (const method of ['GET', 'HEAD']) assert.equal((await fetch(client.url + asset, { method })).status, 404);
    }
    await client.close();
    assert.deepEqual(forwarded, []);
    assert.deepEqual([...origins], [client.url]);
    origins.clear();
  }
  await rejected(fresh);
  assert.deepEqual(await readdir(directory), []);

  const history = openPrivateDb(directory, 'simulation.sqlite');
  try {
    history.exec(`CREATE TABLE simulation_records (
      recordId TEXT PRIMARY KEY, device TEXT NOT NULL, room TEXT NOT NULL, access TEXT NOT NULL, run TEXT NOT NULL,
      submittedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, payload TEXT NOT NULL CHECK(length(payload)<=32768),
      signature TEXT NOT NULL
    ) STRICT`);
    history.prepare('INSERT INTO simulation_records VALUES(?,?,?,?,?,?,?,?,?)')
      .run('123', 'device', 'room', 'access', 'run', now(), now(), '{"decision":"hold"}', 'signature');
  } finally { history.close(); }
  createChatGPT({ directory, now }).close();
  const credentials = openPrivateDb(join(directory, 'chatgpt'), 'session.sqlite');
  try {
    credentials.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)')
      .run('client', 'test', 'test@example.invalid', JSON.stringify({ access: randomUUID(), scopes: [shareScope],
        expires: now() + 600_000, catalog: { at: now(), slugs: [model] } }));
    credentials.exec("UPDATE local_host SET selected='client' WHERE id=1");
  } finally { credentials.close(); }
  const files = [];
  for (const file of [join(directory, 'simulation.sqlite'), join(directory, 'chatgpt', 'session.sqlite')]) {
    const bytes = await readFile(file);
    await utimes(file, new Date(0), new Date(now()));
    files.push({ file, bytes, metadata: await lstat(file, { bigint: true }) });
  }
  for (const index of [1, 0]) await rejected(await start(index, { directory }));
  for (const { file, bytes, metadata } of files) {
    assert.deepEqual(await lstat(file, { bigint: true }), metadata);
    assert.deepEqual(await readFile(file), bytes);
  }
  assert.deepEqual((await readdir(directory)).sort(), ['chatgpt', 'simulation.sqlite']);
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
});

const isolated = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
test('工作区只读设备在隔离 Chromium 中打开服务状态，检查结果只含设备可见状态',
  { skip: !isolated && '需要项目离线 Chromium 环境', timeout: 30_000 }, async t => {
    const { start, tokens } = await fixture(t);
    const profileId = '隔离编号-' + randomUUID();
    const { url } = await start(1, { profileId });
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
    const browser = await chromium.launch({ channel: 'chrome', headless: true,
      args: ['--disable-background-networking', '--disable-sync', '--no-first-run'] });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      const requests = [], errors = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', req => {
        if (req.url() === url + '/api/workspace') requests.push(req.postDataJSON());
        if (!req.url().startsWith(url + '/') || req.headers().authorization) errors.push('页面请求超出本机范围');
      });
      await page.goto(url);
      await page.locator('#workspace-identity').getByText('device-1 · 只读').waitFor();
      assert.equal(await page.title(), `企业乙 ${releaseVersion} 投放工作台`);
      assert.equal(await page.locator('[data-page="team"]').isVisible(), false);
      assert.ok(await page.locator('#workspace-nav [data-page="management"]').isHidden());
      await page.locator('#workspace-nav [data-page="duty"]').click();
      assert.ok(await page.locator('#workspace-subnav [data-page="maintenance"]').isHidden());
      await page.locator('#workspace-subnav [data-page="diagnostics"]').click();
      const content = page.locator('#workspace-content');
      await content.getByText('已校准', { exact: true }).waitFor();
      assert.equal(await page.title(), `服务状态 · 企业乙 ${releaseVersion} 投放工作台`);
      const text = await content.innerText();
      assert.match(text, /已配置/u);
      assert.match(text, /未连接/u);
      assert.doesNotMatch(text, /中心凭据、备份与恢复|device-0/u);
      for (const value of [...tokens, profileId]) assert.ok(!text.includes(value));
      assert.ok(requests.some(body => body.domain === 'local' && body.request.action === 'check'));
      const reads = new Set(['local.check', 'overview.read', 'maintenance.list', 'safety.list', 'settlement.list']);
      assert.ok(requests.every(body => reads.has(body.domain + '.' + body.request.action)));
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
