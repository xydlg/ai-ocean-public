import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createServer as createSocketServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {directoryRenewalAt} from '../src/orgbravo/center.mjs';
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {createBackups} from '../src/orgbravo/maintenance-backup.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {createOceanTransport} from '../src/orgbravo/ocean-transport.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {devicePrincipal, readServerConfig} from '../src/orgbravo/server-config.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const a = '930000000000001001', b = '930000000000001002', c = '930000000000001003';
const roomId = '920000000000001001', projectId = '910000000000001001';
const instant = Date.parse('2026-12-12T05:00:00Z');
const read = {action: 'read'}, list = {action: 'list'};
const accountIds = [a, b];
const token = new Map(['admin', 'desk1', 'desk2', 'observer'].map(id => [id, randomUUID()]));
const hash = key => createHash('sha256').update(key).digest('hex');
const devices = [...token].map(([id, key]) => ({
  id, tokenHash: hash(key), accountIds, controlAccountIds: ['desk1', 'desk2'].includes(id) ? accountIds : [],
  expiresAt: instant + 86_400_000 * 14,
}));
const assignment = {action: 'save', version: 0, name: '甲班', deviceId: 'desk1', expiresAt: null,
  viewIds: [a], controlIds: [a], managedIds: []};
const linked = {...assignment, viewIds: [], controlIds: [], viewAwemeIds: ['first'], controlAwemeIds: ['first']};
const adminOptions = (...ids) => ({adminDeviceIds: ids, stopLossAccountIds: []});
const target = {roomId, accountId: a, edition: 'standard', id: projectId, enabled: false};
const prepare = requestId => ({action: 'prepare', source: 'manual', requestId, target});
const commit = requestId => ({action: 'commit', requestId, confirmParentId: null});
const lease = {roomId, accountId: a, leaseId: '101'};
const claim = {action: 'claimManaged', ...lease, durationMinutes: 2, maxActions: 1,
  targets: [{edition: 'standard', id: projectId, enable: false, pause: true}]};

async function fixture(t, settings) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-team-'));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const scenario = {at: instant, shared: false, hold: false, shifted: false, status: 'LIVING',
    accounts: accountIds, prefix: '测试户', offline: false, holdDirectory: false, writes: []};
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    if (req.url === '/open_api/v3.0/project/status/update/') {
      scenario.writes.push(Buffer.concat(chunks).toString());
      return res.destroy();
    }
    const [first] = JSON.parse(Buffer.concat(chunks));
    const anchor = first === b && !scenario.shared || first === a && scenario.shifted ? 'second' : 'first';
    const detail = {standard: [{id: projectId, projectId, awemeId: anchor, enabled: true}],
      tasks: [], marketing: [], materials: [], partial: false};
    if (req.url === '/controlDetail' && scenario.hold || req.url === '/directory' && scenario.holdDirectory) {
      entered.resolve();
      await release.promise;
    }
    if (req.url === '/directory' && scenario.offline) return res.writeHead(503).end('内部采集错误');
    const body = {
      directory: () => scenario.accounts.map((accountId, i) => ({accountId, name: scenario.prefix + i})),
      costs: () => first.map(accountId => ({accountId, spendFen: 150})),
      awemes: () => [{awemeId: anchor, name: anchor}],
      rooms: () => [{roomId: anchor === 'first' ? roomId : '920000000000001002', anchorId: anchor === 'first' ? '11' : '12',
        awemeId: anchor, name: anchor, status: scenario.status, startedAt: instant - 5000, endedAt: null}],
      detail: () => detail, controlDetail: () => detail,
    }[req.url.slice(1)]();
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(body));
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const origin = 'http://127.0.0.1:' + provider.address().port;
  const socketPath = join(directory, 'local.sock');
  const delivery = createSocketServer(socket => socket.end(JSON.stringify({
    app_id: orgbravoAppId, access_token: randomUUID(), access_token_expires_at: scenario.at + 120_000,
  })));
  delivery.listen(socketPath);
  await once(delivery, 'listening');
  const write = createLoopbackWriter({appId: orgbravoAppId, socketPath, port: provider.address().port, now: () => scenario.at});
  async function query(path, args, signal) {
    const response = await fetch(origin + '/' + path, {method: 'POST', body: JSON.stringify(args), signal});
    assert.equal(response.status, 200);
    return response.json();
  }
  const ocean = Object.fromEntries(['directory', 'costs', 'awemes', 'rooms', 'detail'].map(path =>
    [path, (...args) => query(path, args, AbortSignal.timeout(5_000))]));
  ocean.controlDetail = (id, day, identity, signal) => query('controlDetail', [id, day, identity], signal);
  let service;
  t.after(async () => {
    release.resolve();
    await service?.close();
    provider.closeAllConnections();
    await Promise.all([delivery, provider].map(server => new Promise(resolve => server.close(resolve))));
    await rm(directory, {recursive: true, force: true});
  });

  async function restart(extra) {
    await service?.close();
    service = await startCenter({directory, devices, adminDeviceIds: ['admin'], collectionAccountIds: accountIds,
      now: () => scenario.at, intervalMs: 3_600_000, ocean, write, ...settings, ...extra});
    await service.center.tick();
  }
  async function http(id, path, body, status, headers) {
    const response = await fetch(service.url + path, {method: body ? 'POST' : 'GET', headers: {
      Authorization: 'Bearer ' + token.get(id), 'Content-Type': 'application/json', ...headers},
      signal: AbortSignal.timeout(5000), body: JSON.stringify(body)});
    const raw = await response.text();
    assert.equal(response.status, status, raw.slice(0, 250));
    assert.ok(![...token.values()].some(value => raw.includes(value) || raw.includes(hash(value))));
    assert.doesNotMatch(raw, /tokenHash|principal|orderTokenFile/u);
    const parsed = JSON.parse(raw);
    if (status >= 400) assert.deepEqual(Object.keys(parsed), ['error']);
    return parsed;
  }
  const control = (id, body, status) => http(id, '/api/control', body, status);
  async function workspace(id, domain, request, status) {
    const result = await control(id, {action: 'workspace', domain, request}, status);
    if (status !== 200) return result.error;
    assert.equal(result.ok, true);
    return result.data;
  }
  const team = (request, status) => workspace('admin', 'team', request, status);
  await restart({});
  return {team, http, control, workspace, restart, scenario, directory, entered: entered.promise, release: release.resolve,
    get app() { return service; }};
}

test('管理员及独立暂停名单仅支持显式配置，范围不能超出采集和设备授权', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-team-config-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const path = join(directory, 'center.json');
  async function validate(options) {
    const config = {directory, devices, port: 12345, collectionAccountIds: accountIds, ...options};
    await writeFile(path, JSON.stringify(config), {mode: 0o600});
    return readServerConfig(path);
  }
  const basic = await validate({});
  assert.deepEqual(basic.adminDeviceIds, []);
  assert.deepEqual(basic.stopLossAccountIds, []);
  const selected = await validate({adminDeviceIds: ['admin'], stopLossAccountIds: [a]});
  assert.deepEqual(selected.adminDeviceIds, ['admin']);
  assert.deepEqual(selected.stopLossAccountIds, [a]);
  for (const patch of [{adminDeviceIds: ['admin', 'admin']}, {adminDeviceIds: null}, {adminDeviceIds: ['ghost']},
    {adminDeviceIds: ['admin'], collectionAccountIds: [...accountIds, c]}, {stopLossAccountIds: null},
    {stopLossAccountIds: [a, a]}, {stopLossAccountIds: [c]}, {stopLossAccountIds: [b], collectionAccountIds: [a]},
    {stopLossAccountIds: [a], devices: [devices[0]]}]) await assert.rejects(validate(patch), /管理员|独立暂停/u);
});

test('工作区严格分发和设备隔离，原传输版本与四个公网接口保持不变', async t => {
  const {workspace, team, http, control, app} = await fixture(t, {});
  const self = await workspace('desk1', 'overview', read, 200);
  assert.equal(self.admin, false);
  assert.equal(self.release, '2.1');
  assert.deepEqual(self.operator.viewIds, accountIds);
  assert.equal(self.operator.expiring, false);
  assert.doesNotMatch(JSON.stringify(self), /desk2|observer|operators|audit|leases/u);
  const initial = await http('desk1', '/api/state', undefined, 200);
  assert.equal(initial.version, '2.0');
  assert.deepEqual(initial.controlAccountIds, accountIds);
  assert.equal((await workspace('admin', 'overview', read, 200)).admin, true);
  await workspace('desk1', 'team', list, 403);
  await workspace('desk1', 'roster', list, 403);
  await workspace('desk1', 'settlement', {action: 'repair'}, 403);
  await workspace('desk1', 'overview', {...read, deviceId: 'admin'}, 400);
  await workspace('admin', 'team', {action: 'prepare'}, 400);
  await workspace('admin', 'roster', {action: 'repair'}, 400);
  await workspace('admin', 'settlement', {action: 'save'}, 400);
  await workspace('admin', 'maintenance', list, 503);
  await workspace('admin', '__proto__', list, 400);
  const envelope = {action: 'workspace', domain: 'team', request: list};
  await control('admin', {...envelope, target}, 400);
  await control('desk1', {...prepare('12'), domain: 'team'}, 400);
  await http('admin', '/api/workspace', envelope, 404);
  await http('admin', '/api/control', envelope, 403, {'sec-fetch-site': 'same-origin'});
  await http('admin', '/api/control', envelope, 403, {Origin: 'http://127.0.0.1'});
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  await team({...assignment, deviceId: 'admin'}, 403);
  await team({...assignment, deviceId: 'ghost'}, 403);
  await team({...assignment, deviceId: 'observer'}, 403);
  await team({...assignment, viewIds: [c]}, 403);
  await team({...assignment, controlIds: [b]}, 403);
  await team({...assignment, managedIds: [b]}, 403);
  await team({...assignment, admin: true}, 400);
  await team({...assignment, expiresAt: instant + 30 * 86_400_000}, 400);
  assert.equal((await team(list, 200)).version, 0);
  app.replaceDevices(devices, null, {adminDeviceIds: [], stopLossAccountIds: []});
  await team(list, 403);
});

test('投手权限变更即时收缩真实读取、订阅、调控和复盘，重启及到期后保持隔离', async t => {
  const lab = await fixture(t, {});
  const {workspace, team, http, control, scenario} = lab;
  await http('desk1', '/api/watch', {accountIds}, 200);
  const saved = await team({...assignment, expiresAt: instant + 5000}, 200);
  assert.equal(saved.version, 1);
  assert.equal(saved.audit[0].actorId, 'admin');
  const self = await workspace('desk1', 'overview', read, 200);
  assert.equal(self.operator.name, '甲班');
  assert.equal(self.operator.expiring, true);
  assert.deepEqual(self.operator.managedIds, []);
  const state = await http('desk1', '/api/state', undefined, 200);
  assert.deepEqual(state.watch, [a]);
  assert.deepEqual(state.accounts.map(row => row.accountId), [a]);
  assert.equal(state.health.safetyEnabled, true);
  assert.ok(!JSON.stringify(state).includes(b));
  await http('desk1', '/api/state', undefined, 403, {'x-orgbravo-detail': b});
  await http('desk1', '/api/watch', {accountIds: [b]}, 403);
  await http('desk1', '/api/refresh', {accountIds: [b]}, 403);
  await control('desk1', {action: 'history', accountId: b}, 403);
  await control('desk1', claim, 403);
  const candidates = await Promise.all([1, 2].map(async () => {
    const res = await fetch(lab.app.url + '/api/control', {method: 'POST',
      headers: {Authorization: 'Bearer ' + token.get('admin'), 'Content-Type': 'application/json'},
      body: JSON.stringify({action: 'workspace', domain: 'team', request: {action: 'suspend', version: 1, deviceId: 'desk1'}})});
    await res.arrayBuffer();
    return res.status;
  }));
  assert.deepEqual(candidates.sort(), [200, 409]);
  assert.equal((await workspace('desk1', 'overview', read, 200)).operator.status, 'suspended');
  await http('desk1', '/api/state', undefined, 403);
  await http('desk1', '/api/state', undefined, 403, {'x-orgbravo-detail': 'archive.2026-12-12'});
  await lab.restart({});
  await http('desk1', '/api/state', undefined, 403);
  await team({action: 'resume', deviceId: 'desk1', version: 2}, 200);
  assert.deepEqual((await http('desk1', '/api/state', undefined, 200)).watch, []);
  scenario.at += 5_000;
  const expired = await workspace('desk1', 'overview', read, 200);
  assert.equal(expired.operator.status, 'expired');
  assert.deepEqual(expired.operator.viewIds, []);
  await http('desk1', '/api/state', undefined, 403);
  await control('desk1', prepare('15'), 403);
  await lab.restart({});
  await http('desk1', '/api/state', undefined, 403);
  assert.equal((await team(list, 200)).audit.length, 3);
});

test('主播授权按完整关联户预检，绑定变化后只保留仍属于该主播的户', async t => {
  const lab = await fixture(t, {});
  const {scenario, team, workspace} = lab;
  scenario.shared = true;
  scenario.at += 1_200_001;
  await lab.app.center.tick();
  await lab.app.center.tick();
  const result = await team({...assignment, action: 'preflight', managedIds: [a]}, 200);
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, [{roomId, viewIds: [b], controlIds: [b], managedIds: [b]}]);
  const all = {...assignment, viewIds: [], controlIds: [], viewAwemeIds: ['first'], controlAwemeIds: ['first'],
    managedAwemeIds: ['first']};
  const check = await team({...all, action: 'preflight'}, 200);
  assert.equal(check.ok, true);
  assert.deepEqual(check.operator.managedIds.sort(), accountIds);
  await team(all, 200);
  await lab.restart({});
  const own = () => workspace('desk1', 'overview', read, 200);
  assert.deepEqual((await own()).operator.controlIds.sort(), accountIds);
  scenario.shifted = true;
  scenario.at += 1_200_001;
  await lab.app.center.tick();
  await lab.app.center.tick();
  assert.deepEqual((await own()).operator.viewIds, [b]);
  await lab.http('desk1', '/api/state', undefined, 403, {'x-orgbravo-detail': a});
  await lab.control('desk1', prepare('21'), 403);
  await team({...all, version: 1, viewAwemeIds: ['unknown']}, 409);
});

test('同户互斥，换班撤销旧租约和预留，新设备不能继承旧票据', async t => {
  const lab = await fixture(t, {});
  const {control, team, workspace} = lab;
  const handover = {action: 'handover', deviceId: 'desk1', toDeviceId: 'desk2', version: 0};
  await control('desk1', claim, 200);
  await control('desk2', {...claim, leaseId: '102'}, 409);
  await control('desk2', prepare('111'), 409);
  const initial = await team(list, 200);
  assert.equal(initial.leases[0].deviceId, 'desk1');
  assert.equal(initial.leases[0].accountId, a);
  await team({...handover, toDeviceId: 'observer'}, 403);
  assert.equal((await team(list, 200)).leases.length, 1);
  const result = await team(handover, 200);
  assert.deepEqual(result.leases, []);
  assert.equal(result.operators.find(item => item.deviceId === 'desk1').status, 'suspended');
  assert.equal(result.operators.find(item => item.deviceId === 'desk2').status, 'active');
  await control('desk1', {action: 'renewManaged', ...lease}, 403);
  await control('desk2', {action: 'renewManaged', ...lease}, 409);
  await control('desk2', prepare('112'), 200);
  const back = await team({...handover, version: 1, deviceId: 'desk2', toDeviceId: 'desk1'}, 200);
  assert.equal(back.history[0].deviceId, 'desk2');
  assert.equal(back.history[0].state, 'revoked');
  await control('desk1', commit('112'), 403);
  await control('desk2', {action: 'history', accountId: a}, 403);
  assert.equal((await workspace('desk2', 'overview', read, 200)).operator.status, 'suspended');
  await lab.restart({});
  const restarted = await team(list, 200);
  assert.deepEqual(restarted.history, back.history);
  assert.deepEqual(restarted.leases, []);
  assert.equal(restarted.audit[0].toDeviceId, 'desk1');
});

test('在途独立核验遇撤权即时中断，恢复后旧确认保持撤销，未决回执阻止换班', async t => {
  const lab = await fixture(t, {});
  const {team, control, scenario} = lab;
  await control('desk1', prepare('40'), 200);
  scenario.hold = true;
  const confirming = control('desk1', commit('40'), 401);
  await Promise.race([confirming, lab.entered]);
  const suspended = await team({action: 'suspend', version: 0, deviceId: 'desk1'}, 200);
  await confirming;
  lab.release();
  assert.equal(suspended.history[0].state, 'revoked');
  assert.equal(suspended.history[0].sentAt, null);
  await team({action: 'resume', version: 1, deviceId: 'desk1'}, 200);
  assert.equal((await control('desk1', commit('40'), 200)).state, 'cancelled');
  assert.deepEqual(scenario.writes, []);
  await control('desk1', prepare('41'), 200);
  const sent = await control('desk1', commit('41'), 200);
  assert.equal(sent.route, 'api');
  assert.equal(sent.state, 'pending');
  assert.deepEqual(scenario.writes, [`{"advertiser_id":${a},"data":[{"project_id":${projectId},"opt_status":"DISABLE"}]}`]);
  await team({action: 'handover', deviceId: 'desk1', toDeviceId: 'desk2', version: 2}, 409);
  assert.equal((await team(list, 200)).version, 2);
});

test('交接未决清单独立于最近百条历史，含新建请求，仅返回管理范围内的核查标识', async t => {
  const {app, control, team, workspace} = await fixture(t, {});
  const store = controlStore(app.db);
  const principal = devicePrincipal(devices.find(row => row.id === 'desk2'));
  const handover = {action: 'handover', deviceId: 'desk1', toDeviceId: 'desk2', version: 0};
  await control('desk1', prepare('401'), 200);
  assert.equal((await control('desk1', commit('401'), 200)).state, 'pending');
  const second = {roomId: '920000000000001002', accountId: b, edition: 'standard'};
  const owner = 'operations:' + randomUUID();
  for (let n = 0; n < 100; n++) {
    const key = String(500 + n);
    store.reserve(key, principal, owner, {identity: second, source: 'manual'}, instant, instant + 5000);
    assert.ok(store.claim(key, owner, instant));
    assert.ok(store.settle(key, 0, 'skipped', null));
  }
  const creation = 'creation:' + randomUUID();
  for (const [key, accountId] of [['402', b], ['403', c]]) {
    const identity = {...second, accountId};
    store.reserve(key, principal, creation, {identity, grantId: randomUUID(), template: {templateId: 'private'}},
      instant, instant + 5000);
    assert.ok(store.claim(key, creation, instant));
    assert.ok(store.send(key, creation, 0, instant, instant + 5000));
  }
  const result = await team(list, 200);
  assert.equal(result.history.length, 100);
  assert.ok(result.history.every(row => row.state === 'skipped'));
  const operation = {requestId: '401', deviceId: 'desk1', accountId: a, roomId};
  const created = {requestId: '402', deviceId: 'desk2', accountId: b, roomId: second.roomId};
  assert.deepEqual(result.handoverPending, [operation, created]);
  assert.doesNotMatch(JSON.stringify(result), /templateId|grantId|private/u);
  await workspace('desk2', 'team', list, 403);
  await team(handover, 409);
  assert.ok(store.settle('401', 1, 'skipped', null));
  assert.deepEqual((await team(list, 200)).handoverPending, [created]);
  await team(handover, 409);
  assert.ok(store.settle('402', 1, 'verified', null));
  assert.deepEqual((await team(list, 200)).handoverPending, []);
  assert.equal(store.get('403').state, 'pending');
  await team(handover, 409);
  assert.ok(store.settle('403', 1, 'verified', null));
  assert.equal((await team(handover, 200)).version, 1);
});

test('配置收缩、凭据轮换、审计写入失败均不得放宽原权限', async t => {
  const lab = await fixture(t, {});
  const {team, app, workspace} = lab;
  await team(assignment, 200);
  await team({action: 'suspend', version: 1, deviceId: 'desk1'}, 200);
  const reduced = devices.map(row => row.id === 'desk1' ? {...row, controlAccountIds: []} : row);
  app.replaceDevices(reduced);
  await team({action: 'resume', version: 2, deviceId: 'desk1'}, 403);
  app.replaceDevices(devices);
  app.db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON td_team_audit BEGIN SELECT raise(ABORT,'private'); END");
  await team({action: 'resume', version: 2, deviceId: 'desk1'}, 500);
  assert.equal((await workspace('desk1', 'overview', read, 200)).operator.status, 'suspended');
  assert.equal(app.db.prepare("SELECT version FROM td_team_operator WHERE deviceId='desk1'").get().version, 2);
  app.db.exec('DROP TRIGGER reject_audit');
  await team({action: 'resume', version: 2, deviceId: 'desk1'}, 200);
  const newDevices = devices.map(row => row.id === 'desk1' ? {...row, tokenHash: hash(randomUUID())} : row);
  app.replaceDevices(newDevices);
  await workspace('desk1', 'overview', read, 401);
  assert.equal((await team(list, 200)).operators.find(item => item.deviceId === 'desk1').status, 'suspended');
  await team({action: 'resume', version: 3, deviceId: 'desk1'}, 409);
});

test('维护、名册、场次与安全接口按域授权，普通设备仅见自己的信息', async t => {
  const {workspace, http, control, team} = await fixture(t, {maintenanceEnabled: true, requireManagedPolicy: true});
  const role = await workspace('desk1', 'overview', read, 200);
  assert.equal(role.operator.requiresPolicy, true);
  assert.deepEqual(role.operator.managedIds, []);
  await control('desk1', claim, 403);
  await team({...assignment, managedIds: [a]}, 200);
  assert.equal((await http('desk1', '/api/state', undefined, 200)).health.safetyEnabled, true);
  await control('desk1', {...claim, targets: [{...claim.targets[0], enable: true}]}, 409);
  const admin = await workspace('admin', 'maintenance', list, 200);
  assert.ok(admin.resources && admin.backup);
  const user = await workspace('desk1', 'maintenance', list, 200);
  assert.deepEqual(Object.keys(user).sort(), ['alerts', 'asOf']);
  await workspace('desk1', 'maintenance', {action: 'ack', id: randomUUID()}, 403);
  const roster = await workspace('admin', 'roster', list, 200);
  assert.equal(roster.awemes.length, 2);
  const settlement = await workspace('desk1', 'settlement', list, 200);
  assert.deepEqual(settlement.audit, []);
  assert.deepEqual(settlement.entries, []);
  const safety = await workspace('desk1', 'safety', list, 200);
  assert.deepEqual(safety.permissions.stopLossAccountIds, []);
  assert.equal(safety.permissions.operatorId, 'desk1');
  assert.deepEqual(safety.permissions.adminAccountIds, []);
  await workspace('desk1', 'safety', {action: 'emergency', reason: '权限校验'}, 403);
});

test('恢复后仅保留显式管理员的查看和管理权限，所有投手必须重新分配', async t => {
  const elevated = devices.map(row => row.id === 'admin' ? {...row, controlAccountIds: accountIds} : row);
  const lab = await fixture(t, {devices: elevated, requireManagedPolicy: true});
  const {team, http, workspace, control, directory} = lab;
  const own = id => workspace(id, 'overview', read, 200);
  assert.deepEqual((await own('admin')).operator.managedIds, []);
  await team({...assignment, managedIds: [a]}, 200);
  await control('desk1', prepare('201'), 200);
  const backups = createBackups({db: lab.app.db, directory, now: () => instant, signal: AbortSignal.timeout(5000)});
  await backups.run(instant);
  assert.equal(backups.status().count, 1);
  const {digest} = lab.app.db.prepare('SELECT digest FROM td_maintenance_backup').get();
  const backup = join(directory, 'backups', 'orgbravo-' + instant + '-' + digest + '.sqlite');
  const restored = join(directory, 'restored');
  const script = fileURLToPath(new URL('../scripts/orgbravo-restore.mjs', import.meta.url));
  await promisify(execFile)(process.execPath, [script, '--backup', backup, '--directory', restored]);
  await lab.restart({directory: restored});
  const admin = await own('admin');
  assert.equal(admin.admin, true);
  assert.deepEqual(admin.operator.viewIds, accountIds);
  assert.deepEqual(admin.operator.controlIds, []);
  assert.deepEqual(admin.operator.managedIds, []);
  await control('admin', prepare('202'), 403);
  const view = await team(list, 200);
  assert.equal(view.history[0].state, 'revoked');
  for (const id of ['desk1', 'desk2', 'observer']) {
    const role = await own(id);
    assert.equal(role.operator.status, 'suspended');
    assert.deepEqual(role.operator.viewIds, []);
    await http(id, '/api/state', undefined, 403);
    await team({action: 'resume', deviceId: id, version: view.version}, 409);
  }
  await team({...assignment, version: view.version}, 200);
  await lab.restart({directory: restored});
  assert.deepEqual((await own('desk1')).operator.viewIds, [a]);
  assert.equal((await own('desk2')).operator.status, 'suspended');
  lab.app.replaceDevices(elevated, null, adminOptions('admin', 'observer'));
  assert.equal((await own('observer')).admin, true);
  lab.app.replaceDevices(elevated, null, adminOptions('admin'));
  assert.equal((await own('observer')).operator.status, 'suspended');
  await http('observer', '/api/state', undefined, 403);
});

test('已核实的企业乙只读授权只通知毫秒到期时间，不增加交付或接口调用', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-expiry-'));
  const socketPath = join(directory, 'grant.sock');
  let requests = 0, grants = 0;
  const issued = randomUUID();
  let expiry = Date.now() + 120_000;
  const delivery = createSocketServer(socket => {
    grants++;
    socket.end(JSON.stringify({app_id: orgbravoAppId, access_token: issued, access_token_expires_at: expiry}));
  });
  const api = createServer((req, res) => {
    requests++;
    assert.equal(req.headers['access-token'], issued);
    res.writeHead(200, {'Content-Type': 'application/json'}).end('{"code":0,"data":{"rows":[]}}');
  });
  t.after(async () => {
    api.closeAllConnections();
    await Promise.all([delivery, api].map(server => new Promise(resolve => server.close(resolve))));
    await rm(directory, {recursive: true, force: true});
  });
  delivery.listen(socketPath);
  api.listen(0, '127.0.0.1');
  await Promise.all([once(delivery, 'listening'), once(api, 'listening')]);
  const observed = [];
  const get = createOceanTransport({appId: orgbravoAppId, socketPath,
    root: 'http://127.0.0.1:' + api.address().port + '/open_api/', apiTimeoutMs: 2_000,
    grantTimeoutMs: 1_000, maxResponseBytes: 8192, onGrantExpiry: (...args) => observed.push(args)});
  assert.deepEqual(await get(oceanPaths.costs, {advertiser_id: a}), {rows: []});
  const original = expiry;
  expiry += 86_400_000;
  const renewed = expiry;
  await get(oceanPaths.costs, {advertiser_id: b});
  expiry = Date.now() - 1;
  await assert.rejects(get(oceanPaths.costs, {advertiser_id: a}), /过期/u);
  assert.deepEqual(observed, [[original], [renewed]]);
  assert.equal(grants, 3);
  assert.equal(requests, 2);
});

test('投手授权到期即撤销未确认票据，时钟回退及重新授权均不能沿用', async t => {
  const lab = await fixture(t, {});
  const {control, scenario, team, workspace} = lab;
  await team({...assignment, expiresAt: instant + 4_000}, 200);
  assert.equal((await control('desk1', prepare('70'), 200)).state, 'prepared');
  scenario.at += 4_000;
  assert.equal((await workspace('desk1', 'overview', read, 200)).operator.status, 'expired');
  const record = lab.app.db.prepare('SELECT state,sentAt FROM td_control_receipt WHERE requestId=?');
  assert.deepEqual({...record.get('70')}, {state: 'revoked', sentAt: null});
  scenario.at -= 1000;
  assert.equal((await control('desk1', commit('70'), 200)).state, 'cancelled');
  scenario.at += 1000;
  await team({...assignment, version: 1}, 200);
  assert.equal((await control('desk1', commit('70'), 200)).state, 'cancelled');
});

test('安全接管、未决请求核查及投手跨域操作在工作区入口再次校验管理员资格', async t => {
  const {workspace} = await fixture(t, {});
  for (const action of ['inspect', 'resolve', 'takeover', 'emergency', 'resume']) {
    await workspace('desk1', 'safety', {action}, 403);
  }
  await workspace('observer', 'roster', {action: 'sync'}, 403);
  await workspace('desk1', 'team', {...assignment, action: 'preflight'}, 403);
  await workspace('observer', 'maintenance', {action: 'ack', id: randomUUID()}, 403);
});

test('预检后主播增加关联户或设备换证时，原确认不能自动扩大范围', async t => {
  const lab = await fixture(t, {});
  const {team, scenario, app} = lab;
  const check = () => team({...linked, action: 'preflight'}, 200);
  assert.deepEqual((await check()).operator.viewIds, [a]);
  scenario.shared = true;
  scenario.at += 1_200_001;
  await app.center.tick();
  await app.center.tick();
  await team(linked, 409);
  assert.deepEqual((await check()).operator.viewIds.sort(), accountIds);
  app.replaceDevices(devices.map(row => row.id === 'desk1' ? {...row, tokenHash: hash(randomUUID())} : row));
  await team(linked, 409);
  assert.equal((await team(list, 200)).version, 0);
  await check();
  assert.equal((await team(linked, 200)).version, 1);
});

test('按主播保存仅接受当前管理员最近一次预检的原请求，按完整户号保存独立生效', async t => {
  const {team, workspace} = await fixture(t, {adminDeviceIds: ['admin', 'observer']});
  const preflight = request => team({...request, action: 'preflight'}, 200);
  await team(linked, 409);
  await preflight(linked);
  await workspace('observer', 'team', linked, 409);
  await team({...linked, name: '其他班次'}, 409);
  await team({...linked, deviceId: 'desk2'}, 409);
  await team({...linked, expiresAt: instant + 100_000}, 409);
  await preflight({...linked, name: '乙班'});
  await team(linked, 409);
  await preflight(assignment);
  await team({...linked, name: '乙班'}, 409);
  assert.equal((await team(list, 200)).version, 0);
  await team({...assignment, viewAwemeIds: []}, 200);
  await team({...assignment, version: 1}, 200);
  assert.equal((await team(list, 200)).audit.length, 2);
});

test('主播预检五分钟到期，服务重启、目录内容变化或轮换后换回原凭据均须重新预检', async t => {
  const lab = await fixture(t, {});
  const {team, scenario} = lab;
  const preflight = () => team({...linked, action: 'preflight'}, 200);
  await preflight();
  await lab.restart({});
  await team(linked, 409);
  scenario.at += 10_000;
  await preflight();
  scenario.at -= 1000;
  await team(linked, 409);
  scenario.at += 1000;
  await team(linked, 409);
  await preflight();
  scenario.at += 300_000;
  await lab.app.center.tick();
  await team(linked, 409);
  await preflight();
  scenario.at += 60_001;
  scenario.prefix = '新名称';
  await lab.app.center.tick();
  await team(linked, 409);
  await preflight();
  const rotate = devices.map(row => row.id === 'desk1' ? {...row, tokenHash: hash(randomUUID())} : row);
  lab.app.replaceDevices(rotate);
  lab.app.replaceDevices(devices);
  await team(linked, 409);
  await preflight();
  scenario.at += 299_999;
  await lab.app.center.tick();
  const saved = await team(Object.fromEntries(Object.entries(linked).reverse()), 200);
  assert.equal(saved.version, 1);
});

test('关联户不变时，整场权限缺口变化也要重新预检并确认', async t => {
  const {app, scenario, team} = await fixture(t, {});
  scenario.shared = true;
  scenario.at += 1_200_001;
  await app.center.tick();
  await app.center.tick();
  const proposal = {...linked, controlIds: [a], controlAwemeIds: []};
  const check = () => team({...proposal, action: 'preflight'}, 200);
  assert.deepEqual((await check()).missing, [{roomId, viewIds: [], controlIds: [b], managedIds: []}]);
  scenario.status = 'PAUSE';
  scenario.at += 60_001;
  await app.center.tick();
  await team(proposal, 409);
  const revised = await check();
  assert.deepEqual(revised.missing, []);
  assert.deepEqual(revised.operator.viewIds, accountIds);
  await team(proposal, 200);
});

test('限户投手在暂停及策略到期后显式提升只读管理员，撤销后须重新分配且重启不复用历史权限', async t => {
  const lab = await fixture(t, {});
  const {team, scenario, workspace, control, http} = lab;
  const own = () => workspace('desk1', 'overview', read, 200);
  const promote = adminOptions('admin', 'desk1');
  const refused = devices.map(row => row.id === 'desk1' ? {...row, accountIds: [a], controlAccountIds: [a]} : row);
  await team({...assignment, managedIds: [a], expiresAt: instant + 5000}, 200);
  assert.throws(() => lab.app.replaceDevices(refused, null, promote), /全部采集户/u);
  assert.equal((await own()).admin, false);
  await team({action: 'suspend', version: 1, deviceId: 'desk1'}, 200);
  scenario.at += 5000;
  lab.app.replaceDevices(devices, null, promote);
  async function checkAdmin() {
    const {admin, operator} = await own();
    assert.equal(admin, true);
    assert.equal(operator.status, 'active');
    assert.equal(operator.name, 'desk1');
    assert.deepEqual(operator.viewIds, accountIds);
    assert.deepEqual(operator.controlIds, []);
    assert.deepEqual(operator.managedIds, []);
    assert.deepEqual((await http('desk1', '/api/state', undefined, 200)).controlAccountIds, []);
    await workspace('desk1', 'team', list, 200);
    await control('desk1', prepare('703'), 403);
    await control('desk1', claim, 403);
  }
  await checkAdmin();
  await lab.restart(promote);
  await checkAdmin();
  lab.app.replaceDevices(devices, null, adminOptions('admin'));
  await lab.restart({});
  const row = (await team(list, 200)).operators.find(item => item.deviceId === 'desk1');
  assert.equal(row.needsApproval, true);
  assert.equal(row.status, 'suspended');
  assert.deepEqual(row.viewIds, []);
  await team({action: 'resume', version: 2, deviceId: 'desk1'}, 409);
  await team({action: 'handover', version: 2, deviceId: 'desk2', toDeviceId: 'desk1'}, 409);
  await http('desk1', '/api/state', undefined, 403);
  await team({...assignment, version: 2, viewIds: [b], controlIds: []}, 200);
  await lab.restart({});
  assert.deepEqual((await own()).operator.viewIds, [b]);
  await control('desk1', prepare('704'), 403);
});

test('同编号换证后显式指定的唯一管理员仅查看和管理，旧凭据与到期设备均无权访问', async t => {
  const lab = await fixture(t, {});
  const {workspace, scenario, team, http} = lab;
  await team(assignment, 200);
  const change = devices.filter(row => row.id !== 'observer').map(row => row.id === 'desk1'
    ? {...row, tokenHash: hash(token.get('observer')), expiresAt: instant + 8000} : row);
  const promote = adminOptions('desk1');
  lab.app.replaceDevices(change, null, promote);
  await workspace('desk1', 'overview', read, 401);
  await team(list, 403);
  const own = () => workspace('observer', 'overview', read, 200);
  assert.equal((await own()).admin, true);
  await lab.restart({...promote, devices: change});
  const {operator} = await own();
  assert.equal(operator.deviceId, 'desk1');
  assert.deepEqual(operator.viewIds, accountIds);
  assert.deepEqual(operator.controlIds, []);
  assert.deepEqual(operator.managedIds, []);
  const view = await workspace('observer', 'team', list, 200);
  assert.deepEqual(view.operators.filter(row => row.admin).map(row => row.deviceId), ['desk1']);
  scenario.at += 8000;
  await workspace('observer', 'overview', read, 401);
  await http('observer', '/api/state', undefined, 401);
  await lab.restart({...promote, devices: change});
  await workspace('observer', 'team', list, 401);
});

test('管理员降级仅保留原设备的静态只读权限，存在投手记录、调控上限或凭据变更时须重新批准', async t => {
  const lab = await fixture(t, {});
  const {team, workspace, http} = lab;
  const own = id => workspace(id, 'overview', read, 200);
  const promote = adminOptions('admin', 'desk1', 'observer');
  const demote = adminOptions('admin');
  lab.app.replaceDevices(devices, null, promote);
  lab.app.replaceDevices(devices, null, demote);
  await lab.restart({});
  const observer = await own('observer');
  assert.equal(observer.admin, false);
  assert.deepEqual(observer.operator.viewIds, accountIds);
  assert.deepEqual(observer.operator.controlIds, []);
  assert.deepEqual(observer.operator.managedIds, []);
  assert.equal((await own('desk1')).operator.status, 'suspended');
  const readonly = devices.map(row => row.id === 'desk1' ? {...row, controlAccountIds: []} : row);
  lab.app.replaceDevices(readonly);
  assert.equal((await own('desk1')).operator.status, 'suspended');
  await team({...assignment, deviceId: 'observer', controlIds: []}, 200);
  lab.app.replaceDevices(readonly, null, promote);
  lab.app.replaceDevices(readonly, null, demote);
  assert.equal((await own('observer')).operator.status, 'suspended');
  const change = readonly.filter(row => row.id !== 'desk2').map(row => row.id === 'admin'
    ? {...row, tokenHash: hash(token.get('desk2'))} : row);
  lab.app.replaceDevices(change);
  await workspace('admin', 'overview', read, 401);
  const replacement = await own('desk2');
  assert.equal(replacement.admin, false);
  assert.equal(replacement.operator.status, 'suspended');
  await http('desk2', '/api/state', undefined, 403);
  await lab.restart({...adminOptions(), devices: change});
  assert.equal((await own('desk2')).operator.status, 'suspended');
  lab.app.replaceDevices(readonly, null, adminOptions());
  assert.equal((await own('admin')).operator.status, 'suspended');
});

test('提升管理员立即撤销原投手票据和托管租约，重新分配后旧确认仍无效', async t => {
  const {app, control, team} = await fixture(t, {});
  await control('desk1', prepare('710'), 200);
  await control('desk2', {...claim, accountId: b, roomId: '920000000000001002'}, 200);
  const current = await team(list, 200);
  assert.equal(current.leases.length, 1);
  app.replaceDevices(devices, null, adminOptions('admin', 'desk1', 'desk2'));
  const elevated = await team(list, 200);
  assert.equal(elevated.history[0].state, 'revoked');
  assert.deepEqual(elevated.leases, []);
  const record = app.db.prepare("SELECT leaseUntil FROM td_managed_lease WHERE leaseId='101'").get();
  assert.equal(record.leaseUntil, null);
  app.replaceDevices(devices, null, adminOptions('admin'));
  await team(assignment, 200);
  assert.equal((await control('desk1', commit('710'), 200)).state, 'cancelled');
  await control('desk2', {action: 'renewManaged', ...lease}, 403);
});

test('目录故障仅向有效全量管理员返回分类，不包含旧户号、凭据到期时间或采集错误', async t => {
  let expiry = instant - 60_000;
  const lab = await fixture(t, {readOceanExpiry: () => expiry});
  const {scenario, workspace, team, app} = lab;
  const own = id => workspace(id, 'overview', read, 200);
  assert.equal(Object.hasOwn(await own('admin'), 'serviceIssue'), false);
  scenario.at += 300_000;
  const stale = await own('admin');
  assert.equal(stale.admin, false);
  assert.equal(stale.serviceIssue, 'expired');
  assert.deepEqual(stale.operator.viewIds, []);
  scenario.offline = true;
  await app.center.tick();
  for (const [value, issue] of [[null, 'collector'], [scenario.at + 50_000, 'directory'], [scenario.at, 'expired']]) {
    expiry = value;
    const admin = await own('admin');
    assert.equal(admin.admin, false);
    assert.equal(admin.serviceIssue, issue);
    assert.deepEqual(admin.operator.viewIds, []);
    assert.deepEqual(admin.operator.controlIds, []);
    assert.deepEqual(admin.operator.managedIds, []);
    assert.deepEqual(Object.keys(admin).sort(), ['admin', 'asOf', 'operator', 'release', 'serviceIssue']);
    assert.doesNotMatch(JSON.stringify(admin), /内部采集错误|desk1|desk2|observer|93000000000000100/u);
    const reader = await own('desk1');
    assert.equal(reader.admin, false);
    assert.equal(Object.hasOwn(reader, 'serviceIssue'), false);
    assert.deepEqual(reader.operator.viewIds, []);
    await team(list, 403);
    await workspace('admin', 'maintenance', list, 503);
  }
  await workspace('admin', 'overview', {...read, serviceIssue: 'collector'}, 400);
  app.replaceDevices(devices, null, adminOptions());
  assert.equal(Object.hasOwn(await own('admin'), 'serviceIssue'), false);
  scenario.offline = false;
  scenario.at += 60_001;
  expiry = scenario.at + 60_000;
  app.replaceDevices(devices, null, adminOptions('admin'));
  await app.center.tick();
  const healthy = await own('admin');
  assert.equal(healthy.admin, true);
  assert.equal(Object.hasOwn(healthy, 'serviceIssue'), false);
  assert.deepEqual(healthy.operator.viewIds, accountIds);
});

for (const leadMs of [0, 10_000]) for (const mode of ['通过', '撤销', '到期', '失败']) {
  const schedule = leadMs ? '（错峰）' : '';
  test('例行目录复核期间等待管理员概览，复核' + mode + '后沿用实时权限' + schedule, {timeout: 8000}, async t => {
    const {scenario, workspace, app, entered, release, team} = await fixture(t, {
      readOceanExpiry: () => instant + 600_000, canWrite: leadMs ? id => accountIds.includes(id) : null,
    });
    scenario.at = directoryRenewalAt(instant, app.center.health().directoryAt, leadMs);
    scenario.holdDirectory = true;
    const tick = app.center.tick();
    await Promise.race([entered, tick.then(() => assert.fail('未触发目录复核'))]);
    const start = channel('http.server.request.start');
    const port = Number(new URL(app.url).port);
    const arrived = Promise.withResolvers();
    let requests = 0;
    function capture({request}) {
      if (request.socket.localPort === port && ++requests === 2) arrived.resolve();
    }
    start.subscribe(capture);
    const status = ['撤销', '到期'].includes(mode) ? 401 : 200;
    const overview = workspace('admin', 'overview', read, status);
    const listing = team(list, mode === '失败' ? 503 : status);
    try {
      const premature = Promise.race([overview, listing]).then(() => assert.fail('目录未复核即返回'));
      await Promise.race([arrived.promise.then(() => delay(20)), premature]);
      const peer = await Promise.race([workspace('desk1', 'overview', read, 200), premature]);
      assert.equal(Object.hasOwn(peer, 'serviceIssue'), false);
      assert.deepEqual(peer.operator.viewIds, accountIds);
      await Promise.race([team({...assignment, action: 'preflight'}, 403), premature]);
      if (mode === '撤销') app.replaceDevices(devices, null, adminOptions());
      if (mode === '到期') scenario.at = devices[0].expiresAt;
      if (mode === '失败') scenario.offline = true;
    } finally {
      start.unsubscribe(capture);
      release();
    }
    const [result, members] = await Promise.all([overview, listing, tick]);
    if (mode === '撤销' || mode === '失败') await team(list, 403);
    if (status === 401) return;
    if (mode === '失败') {
      assert.equal(result.admin, false);
      assert.equal(result.serviceIssue, 'directory');
      assert.deepEqual(result.operator.viewIds, []);
      return;
    }
    assert.equal(app.center.health().directoryAt, scenario.at);
    assert.deepEqual(members.accounts.map(row => row.accountId), accountIds);
    assert.equal(result.admin, true);
    assert.deepEqual(result.operator.viewIds, accountIds);
    assert.equal(Object.hasOwn(result, 'serviceIssue'), false);
  });
}
