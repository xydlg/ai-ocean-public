import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {readClientConfig} from '../src/orgbravo/client-config.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {parseServerJson} from '../src/orgbravo/server-config.mjs';
import {releaseVersion} from '../src/orgbravo/version.mjs';

const [first, second, third] = demoAccounts;
const {roomId, awemeId} = first.host;
const pair = [first.accountId, second.accountId];
const all = [...pair, third.accountId];
const orderAnchorId = '999112000000000001';
const read = {action: 'read'}, list = {action: 'list'};
const workspace = '/api/workspace';
const adminId = 'review-admin', sourceId = 'review-day', receiverId = 'review-night';
const hash = data => createHash('sha256').update(data).digest('hex');
const primary = {deviceId: sourceId, name: '日班投手', expiresAt: null, viewIds: pair, controlIds: pair, managedIds: pair};
const viewer = {deviceId: receiverId, name: '晚班投手', expiresAt: null, viewIds: pair, controlIds: [], managedIds: []};
const selection = {awemeId, enabled: true, accountIds: pair};
const personal = {action: 'get', roomId};
const outside = Array.from({length: 50}, (_, i) => ({accountId: String(621000 + i), name: '目录外部演练户' + i}));

async function directoryCenter(root, catalog) {
  await mkdir(catalog, {mode: 0o700});
  const generatedAt = Date.now();
  const accounts = [...outside, ...demoAccounts].map(({accountId, name}) => ({
    accountId, name, previousName: null, changedAt: null, verifiedAt: null, failed: false, awemes: [],
  }));
  await writeFile(join(catalog, 'catalog.json'), JSON.stringify({tenant: 'orgbravo', generatedAt,
    expiresAt: generatedAt + 1_200_000, accounts}), {mode: 0o600});
  const source = join(root, 'src');
  await cp(new URL('../src', import.meta.url), source, {recursive: true});
  const module = join(source, 'orgbravo', 'discovery.mjs');
  const code = await readFile(module, 'utf8');
  const installed = "'/var/lib/ai-ocean-discovery-orgbravo'";
  assert.equal(code.split(installed).length, 2);
  await writeFile(module, code.replace(installed, JSON.stringify(catalog)));
  return (await import(pathToFileURL(join(source, 'orgbravo', 'server.mjs')))).startCenter;
}

async function checkDirectory(admin, day, night) {
  const firstPage = {action: 'discover', page: 1};
  const head = await admin.call('selection', firstPage, 200);
  assert.match(head.version, /^[0-9a-f]{64}$/u);
  const secondPage = {action: 'discover', page: 2, version: head.version};
  const tail = await admin.call('selection', secondPage, 200);
  for (const [i, data] of [head, tail].entries()) {
    assert.equal(data.tenant, 'orgbravo');
    assert.equal(data.page, i + 1);
    assert.equal(data.total, 53);
    assert.equal(data.version, head.version);
    assert.equal(data.generatedAt, head.generatedAt);
    assert.equal(data.expiresAt, head.generatedAt + 1_200_000);
    assert.ok(data.expiresAt > Date.now());
    assert.deepEqual(data.accounts.map(row => [row.accountId, row.name, row.inProject]),
      (i ? demoAccounts : outside).map(row => [row.accountId, row.name, i === 1]));
  }
  for (const device of [day, night]) {
    for (const request of [firstPage, secondPage]) {
      await device.call('selection', request, 403);
      await device.direct('selection', request, 403);
    }
  }
  return [{request: firstPage, data: head}, {request: secondPage, data: tail}];
}

async function setup(t, {clock, step, liveSelection}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-workbench-')));
  const directory = join(root, 'center');
  const current = Math.floor(clock() / 1000) * 1000;
  const openedAt = current - 30 * 60_000;
  let sampleAt = openedAt;
  const now = () => sampleAt ?? clock();
  const tokens = new Map([adminId, sourceId, receiverId].map(id => [id, randomUUID()]));
  const devices = [...tokens].map(([id, token]) => ({id, tokenHash: hash(token),
    accountIds: id === sourceId ? pair : all, controlAccountIds: id === adminId ? [] : pair}));
  const clients = new Map();
  let sources, center;
  t.after(async () => {
    const errors = [];
    for (const service of [...clients.values(), center, sources]) {
      try { await service?.close(); }
      catch (error) { errors.push(error); }
    }
    await rm(root, {recursive: true, force: true, maxRetries: 4});
    if (errors.length) throw new AggregateError(errors, '回环服务关闭失败');
  });
  sources = await startDemoSources({now, openedAt, standalone: true});
  const detailDirectory = join(root, 'discovery');
  const start = liveSelection ? await directoryCenter(root, detailDirectory) : startCenter;
  center = await start({directory, detailDirectory, port: 0, host: '127.0.0.1', devices, collectionAccountIds: all,
    ocean: sources.ocean, orders: sources.orders, spiTasks: [], now, intervalMs: 3_600_000,
    maintenanceEnabled: true, requireManagedPolicy: true, liveSelection, anchorLabels: demoAnchorLabels,
    orderNames: demoAnchorLabels, orderAnchorIds: {[orderAnchorId]: first.host.name, '999112000000000002': third.host.name,
      '999112000000000003': demoAnchorLabels.demo_qiuyue}});
  await center.center.tick();

  async function send(url, path, body, headers, status) {
    const response = await fetch(url + path, {method: body === undefined ? 'GET' : 'POST', headers,
      body: typeof body === 'string' ? body : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5000)});
    const text = await response.text();
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-type'), /^application\/json/u);
    for (const token of tokens.values()) assert.ok(!text.includes(token) && !text.includes(hash(token)));
    assert.doesNotMatch(text, /tokenHash|principal|Bearer |session\.sqlite|profileId|\/private\//iu);
    const result = JSON.parse(text);
    assert.equal(response.status, status, [path, body?.domain, body?.request?.action, result.error].filter(Boolean).join(' '));
    if (status === 200) return result;
    assert.deepEqual(Object.keys(result), ['error']);
    assert.match(result.error, /\p{Script=Han}/u);
    assert.doesNotMatch(result.error, /\d{6}|sqlite|stack|review-|localhost|127\.0\.0\.1/iu);
    return result.error;
  }

  async function login(id, as) {
    const base = join(root, id, '.local/share/ai-ocean-public/2.0');
    const file = join(base, 'client.json');
    await clients.get(id)?.close();
    await mkdir(base, {recursive: true, mode: 0o700});
    await writeFile(file, JSON.stringify({centerUrl: center.url, token: tokens.get(as), port: 0}), {mode: 0o600});
    const config = readClientConfig(file);
    assert.equal(config.directory, join(base, 'orgbravo-client'));
    const client = await startClient({...config, now});
    clients.set(id, client);
    const {url} = client;
    const headers = {origin: url, 'content-type': 'application/json', 'x-orgbravo': '2.0'};
    const post = (path, body, status) => send(url, path, body, headers, status);
    async function call(domain, request, status) {
      const reply = await post(workspace, {domain, request}, status);
      if (status !== 200) return reply;
      assert.deepEqual(Object.keys(reply).sort(), ['data', 'ok']);
      assert.equal(reply.ok, true);
      return reply.data;
    }
    return {id: as, url, post, call, headers,
      state: (detail, status) => send(url, '/api/state', undefined, {'x-orgbravo-detail': detail}, status),
      team: (request, status) => call('team', request, status),
      own: () => call('overview', read, 200),
      direct: (domain, request, status) => send(center.url, '/api/control', {action: 'workspace', domain, request},
        {'content-type': 'application/json', authorization: 'Bearer ' + tokens.get(as)}, status)};
  }
  const admin = await login(adminId, adminId);
  const day = await login(sourceId, sourceId);
  const night = await login(receiverId, receiverId);
  assert.equal((await admin.own()).admin, false);
  await admin.team(list, 403);
  center.replaceDevices(devices, null, {adminDeviceIds: [adminId], stopLossAccountIds: []});
  assert.equal((await admin.own()).admin, true);
  if (liveSelection) {
    await admin.call('selection', {action: 'refresh', all: true}, 200);
    await center.center.tick();
    assert.equal((await admin.call('selection', {action: 'status'}, 200)).refresh.succeeded, all.length);
    assert.deepEqual(await admin.call('selection', {action: 'save', version: 0, ...selection}, 200),
      {version: 1, entries: [selection]});
    for (const device of [day, night]) {
      await device.call('selection', list, 403);
      await device.call('selection', {action: 'catalog'}, 403);
      await device.call('selection', {action: 'refresh', all: true}, 403);
      await device.call('selection', {action: 'status'}, 403);
      await device.call('selection', {action: 'save', version: 1, ...selection, enabled: false}, 403);
    }
    const ended = {awemeId: third.host.awemeId, enabled: true, accountIds: [third.accountId]};
    assert.deepEqual(await admin.call('selection', {action: 'save', version: 1, ...ended}, 200),
      {version: 2, entries: [selection, ended]});
  }
  while (sampleAt < current) {
    await center.center.tick();
    sampleAt += step;
  }
  sampleAt = null;
  await center.center.tick();
  assert.deepEqual(await admin.post('/api/watch', {accountIds: all}, 200), {ok: true});
  await center.center.tick();
  return {admin, day, night, login, center, directory, send, openedAt};
}

async function assign(admin) {
  const before = await admin.team(list, 200);
  assert.equal(before.version, 0);
  assert.deepEqual(before.operators.map(row => [row.deviceId, row.admin]).sort(),
    [[adminId, true], [sourceId, false], [receiverId, false]].sort());
  const gap = [second.accountId];
  const one = [first.accountId];
  const partial = {...primary, action: 'preflight', version: 0, viewIds: one, controlIds: one, managedIds: one};
  const incomplete = await admin.team(partial, 200);
  assert.equal(incomplete.ok, false);
  assert.deepEqual(incomplete.missing, [{roomId, viewIds: gap, controlIds: gap, managedIds: gap}]);
  await admin.team({...partial, viewIds: all}, 403);
  const complete = await admin.team({...primary, action: 'preflight', version: 0}, 200);
  assert.equal(complete.ok, true);
  assert.deepEqual(complete.missing, []);
  assert.deepEqual(complete.operator.managedIds, pair);
  assert.equal((await admin.team(list, 200)).version, 0);
  assert.equal((await admin.team({...primary, action: 'save', version: 0}, 200)).version, 1);
  assert.equal((await admin.team({...viewer, action: 'save', version: 1}, 200)).version, 2);
}

async function backup(admin, directory) {
  const signal = AbortSignal.timeout(5000);
  let info = await admin.call('maintenance', list, 200);
  while (!info.backup.count && !info.backup.error) {
    await delay(25, undefined, {signal});
    info = await admin.call('maintenance', list, 200);
  }
  const {at, verifiedAt, count, error} = info.backup;
  assert.equal(error, null);
  assert.equal(count, 1);
  assert.ok(at > 0 && verifiedAt >= at && info.resources.diskFreeBytes > 0 && info.resources.memoryBytes > 0);
  const dir = join(directory, 'backups');
  const files = await readdir(dir);
  assert.equal(files.length, count);
  const [file] = files;
  const path = join(dir, file);
  assert.equal(file, 'orgbravo-' + at + '-' + hash(await readFile(path)) + '.sqlite');
  const copy = new DatabaseSync(path, {readOnly: true});
  try {
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(copy.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(copy.prepare('SELECT count(*) AS n FROM td_team_audit').get().n, 0);
  } finally { copy.close(); }
}

const sampleTime = Date.parse('2026-12-13T12:00:00+08:00');
const noon = () => sampleTime;

test('本机工作区校验同源、设备身份、名册版本、结算隔离与中心备份', {timeout: 30_000}, async t => {
  const {admin, day, night, directory, send, openedAt} = await setup(t, {clock: noon, step: 30 * 60_000, liveSelection: false});
  const input = {domain: 'overview', request: read};
  const {url, headers} = admin;
  await send(url, workspace, undefined, {}, 405);
  await send(url, workspace, input, {origin: url, 'content-type': 'application/json'}, 403);
  await send(url, workspace, input, {...headers, origin: night.url}, 403);
  await send(url, workspace, input, {...headers, 'x-orgbravo': '2.1'}, 403);
  await send(url, workspace, input, {...headers, 'content-type': 'text/plain'}, 415);
  await send(url, workspace, input, {...headers, 'x-device-id': sourceId}, 400);
  await admin.post(workspace, '{"domain":"overview","domain":"team","request":{"action":"list"}}', 400);
  await admin.post(workspace, {...input, admin: true}, 400);
  await admin.call('overview', {...read, deviceId: sourceId}, 400);
  await admin.call('team', {...primary, action: 'save', version: 0, admin: true}, 400);
  await admin.call('unknown', list, 400);
  await admin.direct('local', {action: 'check'}, 400);
  const history = {action: 'history', roomId};
  await admin.direct('simulation', history, 400);
  for (const device of [admin, day, night]) await device.call('simulation', history, 400);
  const self = await day.own();
  assert.deepEqual(await day.direct('overview', read, 200), {ok: true, data: self});
  assert.equal(self.release, '2.1');
  assert.equal(self.admin, false);
  assert.equal(self.operator.deviceId, sourceId);
  assert.doesNotMatch(JSON.stringify(self), /review-admin|review-night|operators|audit|leases/u);
  for (const device of [day, night]) {
    await device.team(list, 403);
    await device.call('roster', list, 403);
    await device.call('settlement', {action: 'repair', version: 0, roomId: third.host.roomId}, 403);
    await device.call('safety', {action: 'emergency', reason: '权限检查'}, 403);
    assert.deepEqual(Object.keys(await device.call('maintenance', list, 200)).sort(), ['alerts', 'asOf']);
  }
  const local = await day.call('local', {action: 'check'}, 200);
  assert.equal(local.release, '2.1');
  assert.equal(local.profileConfigured, false);
  assert.equal(local.gptConnected, false);
  assert.equal(local.clockReady, true);
  assert.equal(local.centerReady, true);
  await backup(admin, directory);
  const roster = await admin.call('roster', list, 200);
  const {id, orderName} = roster.entries.find(row => row.orderAnchorId === orderAnchorId);
  assert.equal(orderName, first.host.name);
  assert.deepEqual(roster.awemes.find(row => row.awemeId === awemeId).accountIds.sort(), pair);
  const binding = {action: 'save', version: roster.version, id, orderName, orderAnchorId, confirmed: true,
    anchorName: '春禾合成场次', awemeIds: [awemeId], accountIds: pair, effectiveAt: openedAt};
  await admin.call('roster', {...binding, confirmed: false}, 400);
  await admin.call('roster', {...binding, accountIds: all}, 403);
  const saved = await admin.call('roster', binding, 200);
  assert.equal(saved.version, 1);
  assert.equal(saved.entries.find(row => row.id === id).anchorName, binding.anchorName);
  assert.match(await admin.call('roster', binding, 409), /版本/u);
  assert.equal((await admin.call('roster', list, 200)).audit.length, 1);
  const state = await day.state('summary', 200);
  assert.equal(state.version, '2.0');
  assert.equal(state.rooms.find(row => row.roomId === roomId).anchorName, binding.anchorName);
  const scoped = await day.call('settlement', list, 200);
  for (const name of ['entries', 'awemes', 'candidates', 'audit']) assert.deepEqual(scoped[name], []);
  for (const value of [third.accountId, third.host.roomId, third.host.awemeId, orderAnchorId, id]) {
    assert.ok(!JSON.stringify([state, scoped]).includes(value));
  }
  const closed = (await night.call('settlement', list, 200)).settlements.find(row => row.roomId === third.host.roomId);
  assert.equal(closed.status, 'verified');
  assert.deepEqual(closed.accountIds, [third.accountId]);
  assert.equal(closed.orderCount, 21);
});

test('双投手预检、回收与交接即时生效，同一客户端更换设备身份后个人目标隔离', {timeout: 30_000}, async t => {
  const {admin, day, night, login, center} = await setup(t, {clock: noon, step: 30 * 60_000, liveSelection: false});
  await assign(admin);
  const {accountId} = first;
  const live = await day.state(accountId, 200);
  assert.deepEqual(live.controlAccountIds, pair);
  assert.deepEqual(live.accounts.map(row => row.accountId), pair);
  const [project] = live.accounts.find(row => row.accountId === accountId).detail.standard;
  const target = {roomId, accountId, id: project.id, edition: 'standard', enabled: false};
  const own = await night.own();
  assert.equal(own.operator.name, viewer.name);
  assert.deepEqual(own.operator.viewIds, pair);
  assert.deepEqual(own.operator.controlIds, []);
  assert.deepEqual(own.operator.managedIds, []);
  assert.deepEqual((await night.state('summary', 200)).controlAccountIds, []);
  await night.state(third.accountId, 403);
  await night.post('/api/watch', {accountIds: [third.accountId]}, 403);
  await night.post('/api/operation', {action: 'prepare', target}, 403);
  const limits = {action: 'configure', roomId, accountId, roomLimitFen: 350000, accountLimitFen: 200000,
    maxCostFen: 10000, noOrderMinutes: 30, durationMinutes: 60};
  await night.call('safety', limits, 403);
  const configured = await day.call('safety', limits, 200);
  assert.deepEqual(configured.policies.map(row => [row.deviceId, row.accountId, row.status]), [[sourceId, accountId, 'active']]);
  const visible = await night.call('safety', list, 200);
  assert.deepEqual(visible.permissions.adminAccountIds, []);
  assert.deepEqual(visible.policies, []);
  assert.deepEqual(visible.audit, []);
  assert.ok(!JSON.stringify(visible).includes(sourceId));
  const goal = {targetCostFen: 3456, targetOrders: 72};
  assert.deepEqual((await night.post('/api/personal', {...personal, action: 'save', ...goal}, 200)).goal, goal);
  assert.equal((await day.post('/api/personal', personal, 200)).goal, null);
  assert.deepEqual(await day.post('/api/watch', {accountIds: [accountId]}, 200), {ok: true});
  assert.deepEqual((await night.state('summary', 200)).watch, []);
  const shift = {action: 'handover', deviceId: sourceId, toDeviceId: receiverId, version: 2};
  await night.team(shift, 403);
  const moved = await admin.team(shift, 200);
  assert.equal(moved.version, 3);
  assert.equal(moved.audit[0].toDeviceId, receiverId);
  assert.equal(moved.audit[0].actorId, adminId);
  await admin.team(shift, 409);
  const suspended = (await day.own()).operator;
  assert.equal(suspended.status, 'suspended');
  for (const field of ['viewIds', 'controlIds', 'managedIds']) assert.deepEqual(suspended[field], []);
  await day.state('summary', 403);
  await day.post('/api/personal', personal, 403);
  await day.call('safety', list, 403);
  assert.equal((await day.call('local', {action: 'check'}, 200)).centerReady, false);
  const replacement = (await night.own()).operator;
  assert.equal(replacement.name, viewer.name);
  assert.deepEqual(replacement.controlIds, pair);
  assert.deepEqual(replacement.managedIds, pair);
  const received = await night.state('summary', 200);
  assert.deepEqual(received.controlAccountIds, pair);
  assert.deepEqual(received.watch, []);
  assert.deepEqual((await night.call('safety', list, 200)).policies, []);
  const paused = await login(sourceId, sourceId);
  await paused.state('summary', 403);
  await admin.team({action: 'resume', version: 3, deviceId: sourceId}, 200);
  assert.deepEqual((await paused.state('summary', 200)).watch, []);
  const other = await login(receiverId, sourceId);
  assert.equal((await other.own()).operator.deviceId, sourceId);
  assert.equal((await other.post('/api/personal', personal, 200)).goal, null);
  const restored = await login(receiverId, receiverId);
  assert.deepEqual((await restored.post('/api/personal', personal, 200)).goal, goal);
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  assert.deepEqual((await admin.team(list, 200)).audit.map(row => row.action), ['resume', 'handover', 'save', 'save']);
});

const wide = {width: 1440, height: 960};
const narrow = {width: 390, height: 844};
const button = (root, name) => root.getByRole('button', {name, exact: true});
const content = page => page.locator('#workspace-content');
const nav = page => page.getByRole('navigation', {name: '工作台导航'});
const subnav = page => page.locator('#workspace-subnav');
const liveRoom = page => page.locator('#desk-room .room-item[data-room-id="' + roomId + '"]');

function checkBrowserRequest(request, device, discovery) {
  const {origin, pathname} = new URL(request.url());
  const headers = request.headers();
  assert.equal(origin, device.url);
  assert.equal(headers.authorization, undefined);
  if (request.method() === 'GET') {
    assert.doesNotMatch(pathname, /^\/simulation\.(?:css|js)$/u);
    if (pathname.startsWith('/api/')) assert.ok(['/api/state', '/api/gpt'].includes(pathname), pathname);
    return null;
  }
  assert.equal(request.method(), 'POST');
  assert.equal(headers.origin, origin);
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['x-orgbravo'], '2.0');
  const body = parseServerJson(request.postDataBuffer());
  if (pathname === '/api/modes') {
    assert.equal(request.url(), origin + '/api/modes');
    assert.deepEqual(body, list);
    return null;
  }
  if (pathname === '/api/watch' && device.id === adminId) {
    assert.equal(request.url(), origin + '/api/watch');
    assert.deepEqual(body, {awemeIds: [third.host.awemeId], version: 0});
    return 'watch.save';
  }
  if (pathname === '/api/archive' && device.id === receiverId) {
    assert.equal(request.url(), origin + '/api/archive');
    assert.deepEqual(body, {day: beijingDay(sampleTime)});
    return 'archive.read';
  }
  if (pathname === '/api/personal' && [sourceId, receiverId].includes(device.id)) {
    assert.equal(request.url(), origin + '/api/personal');
    assert.deepEqual(body, personal);
    return 'personal.get';
  }
  if (pathname === '/api/managed' && device.id === sourceId) {
    assert.equal(request.url(), origin + '/api/managed');
    assert.deepEqual(body, {action: 'status'});
    return 'managed.status';
  }
  assert.equal(request.url(), origin + workspace);
  const key = body.domain + '.' + body.request.action;
  const allowed = new Map([['overview.read', read], ['maintenance.list', list], ['safety.list', list]]);
  if (device.id === adminId) {
    allowed.set('preferences.list', list);
    if (discovery) allowed.set('selection.discover', discovery.request);
    allowed.set('selection.catalog', {action: 'catalog'});
    allowed.set('roster.list', list).set('local.check', {action: 'check'}).set('team.list', list);
    allowed.set('team.preflight', {...primary, action: 'preflight', version: 2, revokeAll: false, managedIds: [first.accountId]});
    allowed.set('team.handover', {action: 'handover', version: 2, deviceId: sourceId, toDeviceId: receiverId});
    allowed.set('team.resume', {action: 'resume', version: 3, deviceId: sourceId});
  }
  if (device.id === receiverId) {
    allowed.set('settlement.list', list).set('local.check', {action: 'check'});
  }
  assert.ok(allowed.has(key), key);
  assert.deepEqual(body, {domain: key.split('.')[0], request: allowed.get(key)});
  return key;
}

async function openWorkbench(browser, device, label, issues, discovery = []) {
  const context = await browser.newContext({serviceWorkers: 'block', viewport: wide, locale: 'zh-CN'});
  const calls = [];
  const pages = [];
  let nextPage = 0;
  await context.route('**/*', route => {
    try {
      const key = checkBrowserRequest(route.request(), device, discovery[nextPage]);
      if (key === 'selection.discover') nextPage++;
      if (key) calls.push(key);
    } catch (error) {
      issues.push([device.id, error.message]);
      return route.abort();
    }
    return route.continue();
  });
  const page = await context.newPage();
  await page.clock.setSystemTime(sampleTime);
  page.setDefaultTimeout(7000);
  page.on('pageerror', error => issues.push(error.message));
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (!response.ok()) issues.push([device.id, path, response.status()]);
    if (path === workspace && response.request().postDataJSON().request.action === 'discover') pages.push(response);
  });
  await page.goto(device.url);
  assert.deepEqual(issues, []);
  await nav(page).waitFor();
  await page.getByText(label, {exact: true}).waitFor();
  assert.equal(await page.title(), `企业乙 ${releaseVersion} 投放工作台`);
  assert.equal(await page.locator('.brand-name').innerText(), `企业乙 ${releaseVersion}`);
  assert.equal(await page.locator('[data-page="simulation"]').count(), 0);
  assert.doesNotMatch(await nav(page).textContent(), /模拟托管/u);
  assert.deepEqual(await nav(page).getByRole('button').allTextContents(), device.id === adminId
    ? ['直播投放', '主播配置', '值班中心', '管理中心']
    : ['直播投放', '值班中心']);
  assert.ok(await subnav(page).isHidden());
  assert.ok(calls.includes('overview.read'));
  await checkOverview(page, device.id === adminId ? [roomId, third.host.roomId] : [roomId]);
  return {page, calls, discovery, pages};
}

async function checkOverview(page, roomIds) {
  const overview = page.locator('#live-overview');
  assert.equal(await overview.locator('#rooms-title').innerText(), '直播总览');
  assert.ok(await overview.isVisible());
  assert.ok(await page.locator('#live-desk').isHidden());
  assert.equal(await page.locator('#room-insights:visible, .work-grid:visible, .room-mode-panel:visible').count(), 0);
  assert.equal(await overview.locator('.room-mode-panel, [data-room-mode], [data-room-create], [data-room-creation-history]').count(), 0);
  const grid = overview.locator('#room-grid');
  const rooms = grid.locator('.room-item');
  assert.deepEqual(await rooms.evaluateAll(items => items.map(item => item.dataset.roomId)), roomIds);
  assert.equal(await grid.getByRole('button').count(), roomIds.length);
  assert.equal(await grid.locator('.room-item > button.room-card .room-entry .tag:visible').count(), roomIds.length);
  assert.equal(await grid.locator('.room-item > button.room-card .room-open:visible').count(), roomIds.length);
  assert.match(await overview.locator('#overview-coverage').innerText(), new RegExp('当前筛选 ' + roomIds.length + ' 场', 'u'));
  assert.equal(await overview.locator('#overview-living').innerText(), roomIds.includes(roomId) ? '1' : '0');
}

async function checkDesk(page, host, accountIds) {
  const desk = page.locator('#live-desk');
  await desk.locator('#desk-title').waitFor();
  assert.equal(await desk.locator('#desk-title').innerText(), '投放工作台');
  assert.ok(await page.locator('#live-overview').isHidden());
  assert.ok(await desk.locator('.work-grid').isVisible());
  assert.equal(await desk.locator('#desk-switch').inputValue(), host.roomId);
  assert.equal(await desk.locator('#desk-room .room-item').getAttribute('data-room-id'), host.roomId);
  assert.ok(await desk.locator('#desk-room .room-item > div.room-card').isVisible());
  assert.ok(await desk.locator('#desk-room .room-mode-panel').isVisible());
  assert.equal(await desk.locator('#room-insights .insight-name').innerText(), host.name);
  assert.equal(await desk.locator('#analysis-context').innerText(), host.name + ' · ' + accountIds.length + ' 个关联户');
  assert.equal(await desk.locator('[data-room-create], #analysis-accounts, #gpt-model, #goal').count(), 0);
  assert.equal(await desk.locator('#room-context').count(), 0);
  assert.equal(await desk.locator('#room-accounts').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await desk.locator('#detail-data th').allTextContents(), ['广告户', '本场消耗', '版本', '当日累计']);
  assert.ok(await desk.locator('#detail-spend-toggle').isHidden());
  assert.deepEqual(await desk.locator('#detail-data tbody tr td:first-child .entity-id').allTextContents(), accountIds);
}

async function pickLive(page) {
  await page.locator('#room-grid').getByRole('button', {name: /演示主播·春禾/u}).click();
  await checkDesk(page, first.host, pair);
}

async function navigate(page, name, ready) {
  const item = button(nav(page), name);
  await item.click();
  assert.equal(await item.getAttribute('aria-current'), 'page');
  assert.equal(await nav(page).locator('[aria-current]').count(), 1);
  assert.equal(await page.locator('#workspace-live').isVisible(), name === '直播投放');
  if (name === '管理中心' || name === '值班中心') {
    const labels = name === '管理中心' ? ['订单绑定', '投手与权限', '系统维护', '操作记录'] :
      ['待处理', '风险与接管', '场次核算', '服务状态'];
    assert.deepEqual(await subnav(page).locator('button[data-page]:visible').allTextContents(), labels);
    assert.deepEqual(await subnav(page).locator('[aria-current="page"]').allTextContents(), [labels[0]]);
  } else assert.ok(await subnav(page).isHidden());
  await ready.waitFor();
}

async function navigateSubpage(page, name, ready) {
  const parent = nav(page).locator('[aria-current="page"]');
  const before = await parent.innerText();
  await button(subnav(page), name).click();
  assert.equal(await parent.innerText(), before);
  assert.deepEqual(await subnav(page).locator('[aria-current="page"]').allTextContents(), [name]);
  assert.ok(await page.locator('#workspace-live').isHidden());
  await ready.waitFor();
}

async function layout(page, name) {
  for (const [size, viewport] of [['wide', wide], ['narrow', narrow]]) {
    await page.setViewportSize(viewport);
    const actual = await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
      const items = document.querySelectorAll(
        ':is(#workspace-nav, #workspace-subnav, #workspace-audit-nav):not([hidden]) button:not([hidden]), #room-goal-dialog[open] :is(input, button)');
      const bounds = [...items].map(item => item.getBoundingClientRect());
      return {width: document.documentElement.scrollWidth, reachable: bounds.every(box =>
        box.width > 0 && box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight)};
    });
    assert.deepEqual(actual, {width: viewport.width, reachable: true}, name + ' ' + size);
    if (process.env.TD_WORKBENCH_SCREENSHOTS === '1') {
      const path = join(tmpdir(), name + '-' + size + '.png');
      await page.screenshot({path, fullPage: true, animations: 'disabled', timeout: 25_000});
    }
  }
}

async function reviewAdmin({page, calls, discovery, pages}) {
  const panel = content(page);
  const person = panel.getByRole('row').filter({hasText: sourceId});
  for (const field of ['spend', 'orders', 'cost']) {
    assert.match(await page.locator('#overview-' + field).innerText(), /\d/u);
  }
  await layout(page, 'live');
  const ended = page.locator('#room-grid').getByRole('button', {name: /演示主播·云帆/u});
  await ended.click();
  await checkDesk(page, third.host, [third.accountId]);
  const controls = page.locator('#desk-room');
  assert.ok(await button(controls, '分析').isDisabled());
  assert.ok(await button(controls, '托管').isDisabled());
  await page.locator('#desk-switch').selectOption(roomId);
  await checkDesk(page, first.host, pair);
  await page.locator('#detail-data').getByText(first.name, {exact: true}).waitFor();
  await layout(page, 'desk');
  await page.setViewportSize(wide);
  const table = panel.getByRole('table');
  await navigate(page, '主播配置', table.getByText(awemeId, {exact: true}));
  await panel.getByRole('heading', {name: '主播配置', level: 2, exact: true}).waitFor();
  const directory = panel.locator('.pref-discovery');
  await directory.locator('summary').filter({hasText: '企业广告户 53 户'}).waitFor();
  assert.match(await directory.innerText(), /待纳入 50/u);
  assert.equal(pages.length, 2);
  for (const [i, response] of pages.entries()) {
    assert.equal(response.status(), 200);
    assert.deepEqual(await response.json(), {ok: true, data: discovery[i].data});
  }
  const search = panel.locator('.pref-controls input');
  await search.fill(outside[0].accountId);
  await directory.getByText('项目外 · 待纳入', {exact: true}).waitFor();
  assert.equal(await directory.getByRole('button').count(), 0);
  await search.fill(first.accountId);
  await directory.getByText('项目内 · 广告户已授权', {exact: true}).waitFor();
  assert.ok(await button(directory, '核验广告户 ' + first.accountId).isEnabled());
  await search.clear();
  assert.deepEqual(await table.getByRole('columnheader').allTextContents(),
    ['昵称 / 抖音号', '关联户数', '监控户 · 户号后六位', '监控状态', '操作']);
  assert.deepEqual(await table.locator('tbody tr').evaluateAll(rows => rows.map(row => row.dataset.awemeId).sort()),
    [awemeId, third.host.awemeId]);
  assert.doesNotMatch(await panel.innerText(), /暂无已配置的主播|尚未初始化/u);
  const selected = table.locator('tr[data-aweme-id="' + awemeId + '"]');
  assert.equal(await selected.locator('.pref-related').innerText(), '2');
  assert.equal(await selected.locator('.pref-monitor').innerText(), '已启用');
  assert.equal(await selected.locator('.pref-ref').count(), 2);
  await button(selected, '户设置').click();
  const chooser = panel.getByRole('dialog');
  await chooser.waitFor();
  const values = items => items.map(item => item.value);
  assert.deepEqual(await chooser.getByRole('checkbox').evaluateAll(values), all);
  assert.deepEqual(await chooser.getByRole('checkbox', {checked: true}).evaluateAll(values), pair);
  assert.match(await chooser.locator('label').last().innerText(), /未关联/u);
  assert.doesNotMatch(await panel.innerHTML(), /[¥￥]|主户|分户消耗|消耗合计|pref-cash/u);
  await button(chooser, '取消').click();
  await layout(page, 'preferences');
  assert.deepEqual(calls.filter(key => /^(preferences|selection)\./u.test(key)),
    ['preferences.list', 'selection.discover', 'selection.discover']);
  await button(panel, '核验关联户').click();
  await panel.locator('.td-selection').getByText('版本 2', {exact: true}).waitFor();
  assert.equal(await nav(page).locator('[aria-current]').count(), 1);
  assert.equal(await nav(page).locator('[aria-current="page"]').innerText(), '主播配置');
  assert.ok(await page.locator('#workspace-live').isHidden());
  await panel.locator('button[data-aweme-id="' + awemeId + '"]').click();
  assert.ok(await panel.getByRole('checkbox', {name: '抖音号 ' + awemeId}).isChecked());
  for (const id of pair) assert.ok(await panel.getByRole('checkbox', {name: '广告户 ' + id}).isChecked());
  assert.equal(await panel.getByRole('checkbox', {name: '广告户 ' + third.accountId}).count(), 0);
  await layout(page, 'selection');
  await navigate(page, '直播投放', page.locator('#live-desk'));
  await checkDesk(page, first.host, pair);
  await page.locator('#back-overview').click();
  await button(page, '管理关注').click();
  const watch = page.locator('#watch-dialog');
  assert.deepEqual(await watch.getByRole('checkbox').evaluateAll(items => items.map(item => item.value).sort()),
    [awemeId, third.host.awemeId]);
  await watch.getByRole('checkbox', {name: third.host.awemeId}).check();
  await button(watch, '保存关注').click();
  await page.locator('#watched-count').filter({hasText: /^1$/u}).waitFor();
  await page.locator('#watched-rooms').click();
  await checkOverview(page, [third.host.roomId]);
  const endedFilter = button(page.locator('#room-status'), '下播');
  await endedFilter.click();
  await page.locator('#room-search').fill(third.accountId);
  await checkOverview(page, [third.host.roomId]);
  await ended.click();
  await checkDesk(page, third.host, [third.accountId]);
  await page.locator('#back-overview').click();
  await checkOverview(page, [third.host.roomId]);
  assert.equal(await page.locator('#watched-rooms').getAttribute('aria-pressed'), 'true');
  assert.equal(await endedFilter.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#room-search').inputValue(), third.accountId);
  const binding = panel.getByText(orderAnchorId, {exact: true});
  await navigate(page, '管理中心', binding);
  await layout(page, 'roster');
  await navigateSubpage(page, '系统维护', panel.getByText('已通过完整性校验', {exact: true}));
  await panel.getByText('已校准', {exact: true}).waitFor();
  await layout(page, 'maintenance');
  await navigateSubpage(page, '操作记录', panel.getByRole('heading', {name: '订单绑定操作记录', exact: true}));
  await panel.getByText(/^版本 \d+ · 北京时间/u).waitFor();
  await layout(page, 'audit');
  const audit = page.locator('#workspace-audit-nav');
  for (const [category, ready] of [
    ['投手与权限', panel.getByRole('heading', {name: '权限审计', exact: true})],
    ['安全与接管', panel.locator('.safety-log[open]')],
  ]) {
    await audit.locator('[aria-current="page"]').press('ArrowRight');
    assert.equal(await audit.locator(':focus').innerText(), category);
    await page.keyboard.press('Enter');
    await ready.waitFor();
    if (category === '投手与权限') await panel.getByText(/^版本 \d+ · 北京时间/u).waitFor();
    assert.deepEqual(await nav(page).locator('[aria-current]').allTextContents(), ['管理中心']);
    assert.deepEqual(await subnav(page).locator('[aria-current]').allTextContents(), ['操作记录']);
    assert.deepEqual(await audit.locator('[aria-current]').allTextContents(), [category]);
    assert.equal(await panel.getByRole('button', {name: /分配权限|整班交接|紧急停止|确认接管/u}).count(), 0);
  }
  const priorReads = calls.filter(key => key === 'roster.list').length;
  await navigate(page, '值班中心', panel.locator('.wb-inbox[aria-busy="false"]'));
  assert.equal(await panel.locator('.wb-inbox-status').textContent(), '');
  await page.locator('#workspace-emergency').waitFor();
  assert.equal(calls.filter(key => key === 'roster.list').length, priorReads + 1);
  assert.ok(!calls.includes('settlement.list'));
  await layout(page, 'inbox');
  await navigateSubpage(page, '场次核算', panel.getByRole('heading', {name: '场次核算', exact: true}));
  await panel.getByText(/^版本 \d+ · 北京时间/u).waitFor();
  await layout(page, 'settlement');
  await navigateSubpage(page, '服务状态', panel.getByText('已校准', {exact: true}));
  await layout(page, 'diagnostics');
  await navigateSubpage(page, '风险与接管', button(panel, '紧急停止'));
  await layout(page, 'safety');
  await navigate(page, '管理中心', binding);
  await navigateSubpage(page, '投手与权限', button(person, '分配权限'));
  await layout(page, 'team');
  await button(person, '分配权限').click();
  await panel.getByRole('checkbox', {name: '托管 ' + second.accountId}).uncheck();
  await button(panel, '预检权限').click();
  await panel.getByText(/以下在播场次存在权限缺口/u).waitFor();
  const gap = panel.getByRole('row').filter({hasText: roomId});
  assert.match(await gap.innerText(), new RegExp(second.accountId, 'u'));
  assert.equal(await button(panel, '确认保存权限').isDisabled(), true);
  await button(panel, '返回核对').click();
  await button(panel, '返回列表').click();
  await button(person, '整班交接').waitFor();
}

async function reviewGoals(page, mode, initial) {
  const room = liveRoom(page);
  const analysis = mode === 'analysis';
  const [prefill] = await Promise.all([
    page.waitForResponse(reply => new URL(reply.url()).pathname === '/api/personal'),
    button(room, analysis ? '分析' : '托管').click(),
  ]);
  assert.equal(prefill.status(), 200);
  assert.deepEqual(prefill.request().postDataJSON(), personal);
  const dialog = page.locator('#room-goal-dialog[open]');
  await dialog.getByText('请先在工作台连接 GPT。', {exact: true}).waitFor();
  const scope = await dialog.locator('#room-goal-context').innerText();
  for (const value of [first.host.name, roomId, '全部 2 个关联户']) assert.ok(scope.includes(value), scope);
  assert.match(await dialog.locator('#room-goal-impact').innerText(), analysis ? /仅提供建议.*不会调整投放/u : /全部关联户的本场广告/u);
  assert.match(await dialog.locator('#room-goal-schedule').innerText(), /下播.*监控/u);
  const fields = dialog.locator('input, select, textarea, [contenteditable=true]');
  assert.deepEqual(await fields.evaluateAll(items => items.map(item => item.id)), ['room-goal-cost', 'room-goal-orders']);
  assert.deepEqual(await dialog.getByRole('button').allTextContents(), ['取消', '确定']);
  await page.waitForFunction(([cost, orders]) => document.getElementById('room-goal-cost').value === cost &&
    document.getElementById('room-goal-orders').value === orders, initial);
  await dialog.getByLabel(/目标实单成本/u).fill('34.56');
  await dialog.getByLabel(/目标出单量/u).fill('72');
  assert.ok(await button(dialog, '确定').isDisabled());
  await layout(page, mode);
  await button(dialog, '取消').click();
  await dialog.waitFor({state: 'hidden'});
  assert.ok(await room.getByRole('button', {name: '监控', pressed: true}).isVisible());
  await page.setViewportSize(wide);
}

async function reviewViewer(page) {
  const panel = content(page);
  assert.equal(await button(nav(page), '管理中心').count(), 0);
  await pickLive(page);
  assert.equal(await page.locator('#control-tools').isVisible(), false);
  assert.equal(await page.locator('#open-managed').isVisible(), false);
  const room = liveRoom(page);
  await room.getByRole('button', {name: '监控', pressed: true}).waitFor();
  assert.ok(await button(room, '托管').isDisabled());
  assert.equal(await button(room, '模板新建').count(), 0);
  await reviewGoals(page, 'analysis', ['31.25', '68']);
  await button(page, '个人目标与只读分析').click();
  const analysis = page.locator('#insight-personal[aria-busy="false"]');
  await analysis.getByText('定期只读分析', {exact: true}).waitFor();
  assert.equal(await analysis.locator('.insight-analysis input, .insight-analysis select').count(), 0);
  await button(analysis, '开始只读分析').click();
  await page.locator('#room-goal-dialog[open]').getByText('请先在工作台连接 GPT。', {exact: true}).waitFor();
  await page.locator('#room-goal-cancel').click();
  await button(page, '个人目标与只读分析').click();
  await page.locator('#back-overview').click();
  await checkOverview(page, [roomId]);
  await button(page, '场次复盘').click();
  await page.locator('#archive-status').filter({hasText: '当日暂无可见的已核实下播场次'}).waitFor();
  assert.equal(await page.locator('#archive-rows tr').count(), 0);
  await page.locator('#archive-close').click();
  await page.locator('#open-desk').click();
  await checkDesk(page, first.host, pair);
  assert.equal(await page.getByRole('tab', {name: '定向溢价'}).count(), 0);
  for (const [tab, ...titles] of [['智擎项目', '演示智擎项目·直播推广', '演示溢价任务·年龄'], ['标准版单元', '演示标准版单元·直播推广']]) {
    await page.getByRole('tab', {name: tab}).click();
    const table = page.locator('#detail-data');
    for (const title of titles) {
      const row = table.getByRole('row').filter({has: page.getByText(title, {exact: true})});
      await row.getByRole('button', {name: /预演启停/u}).waitFor();
    }
    assert.equal(await table.getByRole('button', {name: /正式启停|修改比例/u}).count(), 0);
  }
  await page.setViewportSize(narrow);
  await navigate(page, '值班中心', panel.locator('.wb-inbox[aria-busy="false"]'));
  assert.equal(await panel.locator('.wb-inbox-status').textContent(), '');
  assert.equal(await button(subnav(page), '投手与权限').count(), 0);
  assert.ok(await page.locator('#workspace-emergency').isHidden());
  await navigateSubpage(page, '场次核算', panel.getByText(/仅查看授权范围内的完整场次/u));
  assert.equal(await panel.getByRole('button', {name: /新增绑定|订单候选|审计记录|补查结算/u}).count(), 0);
  await navigateSubpage(page, '服务状态', panel.getByText('已校准', {exact: true}));
  assert.match(await panel.innerText(), /查看 2 户 · 手动调控 0 户 · 托管 0 户/u);
  assert.doesNotMatch(await panel.innerText(), /中心备份|服务内存|磁盘可用|确认告警/u);
  await navigateSubpage(page, '风险与接管', panel.getByText('当前没有可见告警。'));
  assert.deepEqual(await panel.getByRole('button').allTextContents(), ['刷新安全状态']);
  const html = await page.content();
  for (const value of [sourceId, adminId, primary.name, third.accountId, third.host.name, third.host.roomId, third.host.awemeId, orderAnchorId]) {
    assert.ok(!html.includes(value), value);
  }
}

async function reviewEmptyDesk(page, admin, day) {
  await admin.call('selection', {action: 'save', version: 2, ...selection, enabled: false}, 200);
  const summary = await day.state('summary', 200);
  assert.deepEqual(summary.rooms, []);
  assert.deepEqual(summary.accounts, []);
  assert.deepEqual(summary.controlAccountIds, []);
  const own = await day.own();
  for (const field of ['viewIds', 'controlIds', 'managedIds']) assert.deepEqual(own.operator[field], []);
  const saved = await admin.call('selection', {action: 'list'}, 200);
  assert.deepEqual(saved.entries.find(row => row.awemeId === awemeId), {...selection, enabled: false});
  await page.reload();
  await page.getByText(primary.name + ' · 只读', {exact: true}).waitFor();
  await checkOverview(page, []);
  await page.locator('#open-desk').click();
  await page.locator('#live-desk .work-grid').waitFor();
  assert.ok(await page.locator('#live-overview').isHidden());
  assert.equal(await page.locator('#desk-room .room-item').count(), 0);
  assert.ok(await page.locator('#room-insights').isHidden());
  assert.ok(await page.locator('#room-accounts').isDisabled());
  assert.equal(await page.locator('#all-accounts').getAttribute('aria-pressed'), 'true');
  assert.ok(await page.locator('#detail-spend-toggle').isHidden());
  assert.equal(await page.locator('#detail-data tbody tr').count(), 0);
  assert.ok(await page.locator('#detail-empty').isVisible());
  await page.getByRole('tab', {name: '智擎项目'}).click();
  assert.deepEqual(await page.locator('#detail-account option').evaluateAll(rows => rows.map(row => row.value).filter(Boolean)), []);
  assert.equal(await page.locator('#detail-data tbody tr').count(), 0);
  assert.ok(await page.locator('#detail-empty').isVisible());
  const html = await page.locator('#workspace-live').innerHTML();
  for (const id of pair) assert.ok(!html.includes(id));
}

async function confirm(panel, label) {
  const submit = button(panel, '确认' + label);
  assert.equal(await submit.isDisabled(), true);
  await panel.getByRole('checkbox').check();
  await submit.click();
  await panel.getByText(label + '已完成。', {exact: true}).waitFor();
}

test('Chromium 三台设备核对总览与单场切换、工作区导航、窄屏、采集范围、只读分析、复盘、托管权限与交接恢复', {
  timeout: 75_000, skip: !process.env.PLAYWRIGHT_PATH && '指定 PLAYWRIGHT_PATH 运行隔离 Chromium',
}, async t => {
  const {admin, day, night, center} = await setup(t, {clock: noon, step: 60_000, liveSelection: true});
  await assign(admin);
  const live = await night.state(first.accountId, 200);
  const trend = live.rooms.find(row => row.roomId === roomId).trend;
  assert.ok(trend.length >= 6);
  assert.ok(trend.every(point => point.partial === false));
  assert.ok(trend.at(-1).sessionSpendFen > trend[0].sessionSpendFen && trend.at(-1).orderCount > trend[0].orderCount);
  assert.deepEqual(live.accounts.map(row => [row.accountId, row.collectionStatus]), pair.map(id => [id, 'live']));
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  const issues = [];
  try {
    const discovery = await checkDirectory(admin, day, night);
    const manager = await openWorkbench(browser, admin, adminId + ' · 管理员', issues, discovery);
    await reviewAdmin(manager);
    assert.equal(manager.calls.filter(key => key === 'watch.save').length, 1);
    assert.ok(manager.calls.includes('preferences.list'));
    assert.ok(manager.calls.includes('selection.catalog'));
    const saved = {targetCostFen: 3125, targetOrders: 68};
    assert.deepEqual((await night.post('/api/personal', {...personal, action: 'save', ...saved}, 200)).goal, saved);
    const reader = await openWorkbench(browser, night, viewer.name + ' · 只读', issues);
    await reviewViewer(reader.page);
    for (const key of ['personal.get', 'archive.read', 'settlement.list']) assert.ok(reader.calls.includes(key), key);
    assert.ok(!reader.calls.some(action => /^(team|roster|selection|preferences|managed)\./u.test(action)));
    const {page, calls} = await openWorkbench(browser, day, primary.name + ' · 可申请托管', issues);
    await pickLive(page);
    await page.locator('#open-managed').waitFor();
    assert.ok(!calls.includes('managed.status'));
    await reviewGoals(page, 'managed', ['', '']);
    assert.ok(calls.includes('personal.get'));
    assert.ok(!calls.includes('managed.status'));
    await button(page, '托管记录').click();
    const managed = page.locator('#managed-dialog[open]');
    await managed.getByText('本机暂无托管记录。').waitFor();
    assert.ok(calls.includes('managed.status'));
    assert.equal(await managed.locator('input, select, textarea, #managed-fields, #managed-start').count(), 0);
    assert.deepEqual(await managed.getByRole('button').allTextContents(), ['关闭', '刷新状态']);
    await button(managed, '关闭').click();
    for (const [device, expected] of [[day, null], [night, saved]]) {
      assert.deepEqual(await device.post('/api/modes', list, 200), {ok: true, rooms: []});
      assert.deepEqual((await device.post('/api/personal', personal, 200)).goal, expected);
    }
    const panel = content(manager.page);
    const row = panel.getByRole('row').filter({hasText: sourceId});
    await button(row, '整班交接').click();
    await panel.getByLabel('接收投手').selectOption(receiverId);
    await button(panel, '预览交接').click();
    await confirm(panel, '整班交接');
    assert.equal((await day.own()).operator.status, 'suspended');
    await page.locator('#reconnect').waitFor({timeout: 15_000});
    assert.equal(await page.locator('#open-managed').isVisible(), false);
    assert.equal(await page.locator('#room-grid').getByRole('button').count(), 0);
    assert.equal(await page.locator('#workspace-live .room-item, #desk-switch option[value="' + roomId + '"]').count(), 0);
    assert.deepEqual(issues.splice(0), [[sourceId, '/api/state', 403]]);
    await button(row, '恢复').click();
    await confirm(panel, '恢复投手');
    await page.locator('#reconnect').click();
    await page.getByText(primary.name + ' · 可申请托管', {exact: true}).waitFor();
    if (await page.locator('#live-overview').isVisible()) await pickLive(page);
    await page.locator('#open-managed').waitFor();
    await reader.page.setViewportSize(wide);
    await reader.page.reload();
    await reader.page.getByText(viewer.name + ' · 可申请托管', {exact: true}).waitFor();
    await pickLive(reader.page);
    await reader.page.locator('#open-managed').waitFor();
    await reviewEmptyDesk(page, admin, day);
    assert.deepEqual(manager.calls.filter(action => action.startsWith('team.')),
      ['team.list', 'team.list', 'team.preflight', 'team.handover', 'team.resume']);
    assert.deepEqual(manager.calls.filter(key => /^(preferences|selection)\./u.test(key)),
      ['preferences.list', 'selection.discover', 'selection.discover', 'selection.catalog']);
    for (const entries of [reader.calls, calls]) assert.ok(!entries.some(key => /^(preferences|selection)\./u.test(key)));
    assert.deepEqual(issues, []);
    assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  } finally {
    await browser.close();
  }
});
