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
import {DatabaseSync} from 'node:sqlite';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {createBackups} from '../src/orgbravo/maintenance-backup.mjs';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {readServerConfig} from '../src/orgbravo/server-config.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';
import {startCreationDevice} from './orgbravo-creation-client-fixture.test.mjs';

const {accountId, host: {roomId, awemeId, name}} = demoAccounts[1];
const visible = Array.from({length: 304}, (_, i) => String(999102000000000001n + BigInt(i)));
const outOfScope = '999102000000000305';
const hash = value => createHash('sha256').update(value).digest('hex');
const tokens = {mac: randomUUID(), admin: randomUUID(), reader: randomUUID()};
const adminDeviceIds = ['mac', 'admin'];
const list = {action: 'list'};
const pair = {accountId, roomId};
const unit = {...pair, edition: 'marketing', id: '999107000000000002', enabled: false};
const project = {...pair, edition: 'standard', id: '999105000000000002', enabled: false};
const pause = ({edition, id}) => ({edition, id, enable: false, pause: true});
const lease = {...pair, leaseId: '12001'};
const claim = {...lease, action: 'claimManaged', durationMinutes: 5, maxActions: 1, targets: [pause(project)]};
const renew = {...lease, action: 'renewManaged'};
const configuration = {...pair, action: 'configure', roomLimitFen: 500_000, accountLimitFen: 400_000,
  maxCostFen: 100_000, noOrderMinutes: 30, durationMinutes: 10};
const prepare = (requestId, target) => ({action: 'prepare', requestId, target, source: 'managed', leaseId: lease.leaseId});
const commit = requestId => ({action: 'commit', requestId, confirmParentId: null});
const command = promisify(execFile);
const authorization = (model, target) => ({...pair, action: 'start', model, targetOrders: 100, targetCostFen: 3000,
  maxActions: 1, durationMinutes: 5, targets: [pause(target)]});

function grantFor(device, accountIds) {
  return {deviceId: device.id, devicePrincipal: hash(device.id + ':' + device.tokenHash.toLowerCase()), accountIds};
}

function devicesFor(accountIds) {
  const expiresAt = Date.now() + 7 * 86_400_000;
  return Object.entries(tokens).map(([id, token]) =>
    ({id, tokenHash: hash(token), expiresAt, accountIds, controlAccountIds: []}));
}

function configurationFor(directory, accountIds) {
  const devices = devicesFor(accountIds);
  return {directory, port: 12001, devices, adminDeviceIds, collectionAccountIds: accountIds,
    stopLossAccountIds: [], adminManagedGrants: [grantFor(devices[0], accountIds)]};
}

async function privateConfig(root, config) {
  const path = join(root, 'center.json');
  await writeFile(path, JSON.stringify(config), {mode: 0o600});
  return path;
}

async function localInventory(root, url, now) {
  const db = new DatabaseSync(join(root, 'inventory.sqlite'));
  db.exec('CREATE TABLE change(accountId TEXT, id TEXT, status TEXT) STRICT');
  const save = db.prepare('INSERT INTO change VALUES(?,?,?)');
  const last = db.prepare('SELECT status FROM change WHERE accountId=? AND id=? ORDER BY rowid DESC LIMIT 1');
  const access = randomUUID();
  const socketPath = join(root, 'local.sock');
  let directory;
  function pauseDirectory() {
    const entered = Promise.withResolvers(), released = Promise.withResolvers();
    directory = {entered, released};
    return {ready: entered.promise, release() { directory = null; released.resolve(); }};
  }
  const broker = createSocketServer(socket => socket.end(JSON.stringify({
    app_id: appId, access_token: access, access_token_expires_at: now() + 600_000,
  })));
  const routes = new Map([
    ['/open_api/v3.0/promotion/status/update/', ['promotion', unit.id]],
    ['/open_api/v3.0/project/status/update/', ['project', project.id]],
  ]);
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || !routes.has(request.url) ||
        request.headers['access-token'] !== access) return response.writeHead(403).end();
    const [kind, id] = routes.get(request.url);
    const body = JSON.parse(await text(request), (key, value, context) => key.endsWith('_id') ? context.source : value);
    const status = 'DISABLE';
    if (body.advertiser_id !== accountId || body.data.length !== 1 || body.data[0][kind + '_id'] !== id ||
        body.data[0].opt_status !== status) {
      return response.writeHead(400).end();
    }
    const {lastInsertRowid} = save.run(accountId, id, status);
    response.end(JSON.stringify({code: 0, request_id: String(lastInsertRowid), data: {[kind + '_ids']: [JSON.rawJSON(id)]}}));
  });
  async function close() {
    await Promise.all([server, broker].map(service => new Promise(resolve => service.close(resolve))));
    db.close();
  }
  try {
    broker.listen(socketPath);
    await once(broker, 'listening');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const write = createLoopbackWriter({appId, socketPath, port: server.address().port, now});
    const ocean = createOcean({async get(path, params, signal) {
      const endpoint = new URL('/' + path, url);
      endpoint.searchParams.set('params', JSON.stringify(params));
      const response = await fetch(endpoint, {signal, redirect: 'error'});
      assert.equal(response.status, 200);
      const data = await response.json();
      if (path === oceanPaths.grants && directory) {
        directory.entered.resolve();
        await directory.released.promise;
      }
      if (path === oceanPaths.audience) {
        for (const row of data.list) row.delivery_setting.setting_type = 'RATIO';
      }
      if (path === oceanPaths.marketing || path === oceanPaths.standard) {
        for (const row of data.list) {
          const change = last.get(row.advertiser_id, path === oceanPaths.marketing ? row.promotion_id : row.project_id);
          if (change) row.opt_status = change.status;
        }
      }
      return data;
    }});
    return {write, ocean, close, pauseDirectory,
      changes: () => db.prepare('SELECT * FROM change ORDER BY rowid').all().map(row => ({...row}))};
  } catch (error) {
    await close();
    throw error;
  }
}

async function api(origin, path, body, expected, token) {
  assert.equal(new URL(origin).hostname, '127.0.0.1');
  const headers = token ? {Authorization: 'Bearer ' + token} : {Origin: origin, 'X-Orgbravo': '2.0'};
  const response = await fetch(origin + '/api/' + path, {method: body ? 'POST' : 'GET', redirect: 'error',
    signal: AbortSignal.timeout(5000), headers: {...headers, 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const raw = await response.text();
  assert.doesNotMatch(raw, /tokenHash|principal|adminManagedGrants|devicePrincipal/iu);
  for (const [id, token] of Object.entries(tokens)) {
    assert.ok([token, hash(token), hash(id + ':' + hash(token))].every(value => !raw.includes(value)));
  }
  const result = JSON.parse(raw);
  assert.equal(response.status, expected, JSON.stringify([path, body?.action, body?.request?.action, result.error]));
  if (expected >= 400) assert.deepEqual(Object.keys(result), ['error']);
  else if (body) assert.equal(result.ok, true);
  return result;
}

async function fixture(t, ids, options) {
  const root = await mkdtemp(join(tmpdir(), 'td-admin-'));
  const config = configurationFor(join(root, 'center'), ids);
  let at = new Date().setUTCHours(4, 0, 0, 0);
  const started = performance.now();
  const now = options.fixedTime ? () => at : () => at + Math.floor(performance.now() - started);
  let client, center, source, platform;
  async function stop() {
    await client?.close();
    await center?.close();
  }
  t.after(async () => {
    try {
      await stop();
      await platform?.close();
      await source?.close();
    } finally { await rm(root, {recursive: true, force: true}); }
  });
  const start = options.start ?? startDemoSources;
  source = await start({now, openedAt: at - 600_000, standalone: true});
  if (options.writable) platform = await localInventory(root, source.url, now);
  const write = platform?.write ?? null;
  async function restart(patch) {
    await stop();
    const settings = await readServerConfig(await privateConfig(root, {...config, ...patch}));
    center = await startCenter({...settings, port: 0, now, intervalMs: 3_600_000, requireManagedPolicy: true,
      ocean: platform?.ocean ?? source.ocean, write, orders: source.orders, orderNames: {[awemeId]: name}});
    await center.center.tick();
    client = await startClient({directory: join(root, 'client'), port: 0, now, centerUrl: center.url, token: tokens.mac});
  }
  await restart(options.patch);
  const local = (path, body, expected) => api(client.url, path, body, expected, null);
  const control = (body, expected) => api(center.url, 'control', body, expected, tokens.mac);
  const workspace = async (domain, request, expected) => (await local('workspace', {domain, request}, expected)).data;
  const reload = patch => center.replaceDevices(config.devices, write, {...config, ...patch});
  return {config, root, now, restart, local, control, workspace, reload, platform, advance(ms) { at += ms; },
    get center() { return center; }};
}

function sameIds(actual, expected) {
  assert.deepEqual(actual.toSorted(), expected.toSorted());
}

async function checkScope({local, workspace, config}, ids) {
  const state = await local('state', undefined, 200);
  assert.equal(state.health.directoryReady, true);
  assert.equal(state.health.managedOnly === true, ids.length > 0);
  assert.equal(state.health.safetyEnabled, true);
  sameIds(state.accounts.map(row => row.accountId), config.collectionAccountIds);
  sameIds(state.controlAccountIds, ids);
  const overview = await workspace('overview', {action: 'read'}, 200);
  assert.equal(overview.admin, true);
  const team = await workspace('team', list, 200);
  const mac = team.operators.find(row => row.deviceId === 'mac');
  for (const operator of [overview.operator, mac]) {
    assert.equal(operator.requiresPolicy, true);
    sameIds(operator.viewIds, config.collectionAccountIds);
    sameIds(operator.controlIds, ids);
    sameIds(operator.managedIds, ids);
  }
  assert.equal(mac.managedOnly === true, ids.length > 0);
  sameIds(mac.maxControlIds, ids);
  const {permissions} = await workspace('safety', list, 200);
  assert.equal(permissions.managedOnly === true, ids.length > 0);
  sameIds(permissions.controlAccountIds, ids);
  sameIds(permissions.managedAccountIds, ids);
  assert.equal(permissions.stopLossEnabled, false);
  assert.deepEqual(permissions.stopLossAccountIds, []);
  assert.deepEqual(config.devices[0].controlAccountIds, []);
  return team;
}

test('生产配置只允许当前管理员签发身份与明确的采集户子集，304 个完整户号无精度损失', async t => {
  const root = await mkdtemp(join(tmpdir(), 'td-admin-config-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const config = configurationFor(join(root, 'data'), visible);
  const [mac, admin, reader] = config.devices;
  const [grant] = config.adminManagedGrants;
  const path = await privateConfig(root, config);
  const server = join(import.meta.dirname, '../src/orgbravo/server.mjs');
  const cli = () => command(process.execPath, [server, '--check-config', path], {timeout: 5000});
  assert.match((await cli()).stdout, /配置校验通过/u);
  const normalized = await readServerConfig(path);
  assert.deepEqual(normalized.adminManagedGrants, [grant]);
  assert.deepEqual(normalized.devices, config.devices);
  assert.deepEqual(normalized.stopLossAccountIds, []);
  assert.deepEqual(normalized.creationGrants, []);
  const parse = async patch => readServerConfig(await privateConfig(root, {...config, ...patch}));
  assert.deepEqual((await parse({adminManagedGrants: undefined})).adminManagedGrants, []);
  assert.deepEqual((await parse({devices: [{...mac, expiresAt: 1}, admin, reader]})).adminManagedGrants, []);
  await assert.rejects(parse({devices: [{...mac, expiresAt: undefined}, admin, reader]}), /设备/u);
  assert.deepEqual((await parse({devices: [{...mac, tokenHash: mac.tokenHash.toUpperCase()}, admin, reader]}))
    .adminManagedGrants, [grant]);
  for (const entry of [null, {}, {...grant, extra: true}, {...grant, accountIds: []},
    {...grant, restoredAt: null}, {...grant, restoredAt: '1'}, {...grant, restoredAt: 0},
    {...grant, accountIds: [accountId, accountId]}, {...grant, accountIds: [Number(accountId)]},
    {...grant, accountIds: [accountId, outOfScope]}, {...grant, devicePrincipal: mac.tokenHash},
    {...grant, devicePrincipal: undefined}, {...grant, deviceId: admin.id}, grantFor(reader, visible)]) {
    await assert.rejects(parse({adminManagedGrants: [entry]}), /托管|管理员/u);
  }
  for (const patch of [{adminManagedGrants: null}, {adminManagedGrants: [grant, grantFor(mac, [accountId])]},
    {adminDeviceIds: [admin.id]}, {collectionAccountIds: [accountId]}, {stopLossAccountIds: [accountId]},
    {devices: [{...mac, tokenHash: hash(randomUUID())}, admin, reader]}]) {
    await assert.rejects(parse(patch), /托管|管理员|独立暂停/u);
  }
  await assert.rejects(cli(), {code: 1});
});

test('中心和本机只向指定管理员开放 304 户按场托管，其他管理员及只读设备保持原权限', async t => {
  const demo = await import('../scripts/orgbravo-demo-data.mjs?admin-304');
  for (const id of visible.slice(demo.demoAccounts.length)) {
    demo.demoAccounts.push({accountId: id, host: demo.demoAccounts[2].host, name: '合成户' + id, sampleFen: 0});
  }
  const lab = await fixture(t, visible, {start: demo.startDemoSources, patch: {adminManagedGrants: undefined}});
  const {config, local, control, workspace, reload} = lab;
  await checkScope(lab, []);
  await control(claim, 403);
  reload({});
  const team = await checkScope(lab, visible);
  assert.deepEqual(team.leases, []);
  assert.deepEqual(team.history, []);
  assert.deepEqual((await local('modes', list, 200)).rooms, []);
  for (const [id, admin] of [['admin', true], ['reader', false]]) {
    const state = await api(lab.center.url, 'state', undefined, 200, tokens[id]);
    sameIds(state.accounts.map(row => row.accountId), visible);
    assert.notEqual(state.health.managedOnly, true);
    assert.deepEqual(state.controlAccountIds, []);
    assert.equal(team.operators.find(row => row.deviceId === id).admin, admin);
    await api(lab.center.url, 'control', claim, 403, tokens[id]);
  }
  const save = {action: 'save', version: team.version, name: '合成投手', deviceId: 'mac', expiresAt: null,
    viewIds: visible, controlIds: visible, managedIds: visible};
  await workspace('team', save, 403);
  await workspace('team', {...save, deviceId: 'reader'}, 403);
  await workspace('team', {action: 'handover', deviceId: 'mac', toDeviceId: 'reader', version: team.version}, 403);
  reload({adminManagedGrants: [grantFor(config.devices[0], [visible.at(-1)])]});
  await checkScope(lab, [visible.at(-1)]);
  await control(claim, 403);
  await workspace('safety', configuration, 403);
  await control({...claim, accountId: outOfScope}, 403);
  reload({adminManagedGrants: []});
  await checkScope(lab, []);
  await control(claim, 403);
});

test('工作台必须主动按场申请，无模型连接时告警并释放租约，不执行广告操作', async t => {
  const lab = await fixture(t, [accountId], {writable: true});
  const {local, control, workspace, center, reload} = lab;
  const request = authorization('offline', project);
  reload({adminManagedGrants: []});
  await local('managed', request, 403);
  reload({});
  assert.deepEqual((await local('managed', {action: 'status'}, 200)).sessions, []);
  assert.deepEqual((await local('modes', list, 200)).rooms, []);
  await local('managed', {...request, targets: []}, 400);
  await local('managed', {...request, roomId: '3333'}, 409);
  await control({...claim, targets: [{...pause(project), enable: true}]}, 409);
  await workspace('safety', configuration, 200);
  assert.deepEqual((await workspace('team', list, 200)).leases, []);
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
  const started = await local('managed', request, 200);
  assert.equal(started.sessions[0].state, 'running');
  assert.equal(started.sessions[0].accountId, accountId);
  assert.equal(started.sessions[0].roomId, roomId);
  assert.equal(started.sessions[0].maxActions, 1);
  assert.doesNotMatch(JSON.stringify(started), /leaseId/u);
  const deadline = performance.now() + 5000;
  let safety;
  do {
    safety = await workspace('safety', list, 200);
    if (safety.alerts.length) break;
    await delay(10);
  } while (performance.now() < deadline);
  assert.deepEqual(safety.alerts.map(row => row.code), ['modelFault']);
  assert.deepEqual(safety.audit.map(row => row.action), ['modelFault', 'claimManaged', 'configure']);
  const [row] = center.db.prepare('SELECT * FROM td_managed_lease').all();
  assert.equal(row.deviceId, lab.config.adminManagedGrants[0].devicePrincipal);
  assert.equal(row.leaseUntil, null);
  assert.equal(row.maxActions, 1);
  assert.equal(JSON.parse(row.scope).targets[0].id, project.id);
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  assert.deepEqual((await local('modes', list, 200)).rooms, []);
});

for (const [label, target] of [['标准版单元', unit], ['智擎项目', project]]) test(label + '按场批准后通过 API 暂停一次并独立核实同一请求', async t => {
  const {center, platform, now, workspace, local} = await fixture(t, [accountId], {writable: true});
  const device = await startCreationDevice(t, {centerUrl: center.url, token: tokens.mac, now, model: 'local-analysis'});
  device.setDecision({text: JSON.stringify({action: 'pause', index: 1})});
  await workspace('safety', configuration, 200);
  const {sessions} = await device.post(authorization(device.model, target), 200, '/api/managed');
  assert.equal(sessions[0].state, 'running');
  const input = await device.waitForDecision();
  assert.equal(input.当日授权对象[0].允许暂停, true);
  assert.equal(input.当日授权对象[0].允许开启, false);
  assert.ok([accountId, roomId, target.id, tokens.mac].every(id => !JSON.stringify(input).includes(id)));
  let result;
  const deadline = performance.now() + 5000;
  do {
    [result] = (await device.post({action: 'status'}, 200, '/api/managed')).sessions;
    if (result.state !== 'running' && !(await workspace('team', list, 200)).leases.length) break;
    await delay(10);
  } while (performance.now() < deadline);
  assert.equal(result.state, 'stopped', result.message);
  assert.equal(result.actions, 1);
  const {records} = await device.post({roomId}, 200, '/api/decisions');
  assert.deepEqual(records.map(row => row.phase), ['unconfirmed', 'decided']);
  const {leases, history} = await workspace('team', list, 200);
  assert.deepEqual(leases, []);
  assert.deepEqual(history.map(row => [row.requestId, row.deviceId, row.state, row.source]),
    [[records[0].requestId, 'mac', 'verified', 'managed']]);
  const [receipt] = (await local('operation', {action: 'history', accountId}, 200)).rows;
  assert.equal(receipt.route, 'api');
  assert.equal(receipt.requestId, records[0].requestId);
  assert.equal(receipt.state, 'verified');
  assert.equal(receipt.attribution, 'unknown');
  assert.deepEqual(receipt.target, target);
  assert.deepEqual(platform.changes(), [{accountId, id: target.id, status: 'DISABLE'}]);
  assert.deepEqual((await device.post(list, 200, '/api/modes')).rooms, []);
});

for (const operator of [false, true]) for (const revoked of [false, true]) {
  const outcome = revoked ? '中撤权后原托管和续租失效' : '通过后继续原托管并允许续租';
  const role = operator ? '普通投手' : '仅托管管理员';
  test(role + '工作台刷新模式时等待本场租约的目录复核，核验' + outcome, {timeout: 12_000}, async t => {
    const devices = devicesFor([accountId]);
    devices[0].controlAccountIds = [accountId];
    const patch = operator ? {devices, adminDeviceIds: ['admin'], adminManagedGrants: []} : {};
    const {center, platform, now, advance, reload, control} = await fixture(t, [accountId], {writable: true, patch});
    if (operator) {
      const request = {action: 'save', version: 0, name: '合成投手', deviceId: 'mac', expiresAt: null,
        viewIds: [accountId], controlIds: [accountId], managedIds: [accountId]};
      await api(center.url, 'control', {action: 'workspace', domain: 'team', request}, 200, tokens.admin);
    }
    const device = await startCreationDevice(t, {centerUrl: center.url, token: tokens.mac, now, model: 'local-analysis'});
    const resume = device.pauseDecision();
    await device.post(authorization(device.model, unit), 200, '/api/managed');
    await device.waitForDecision();
    const current = () => center.db.prepare('SELECT * FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get();
    const before = current();
    const prepared = await control({...prepare('800', unit), leaseId: before.leaseId}, 200);
    assert.equal(prepared.state, 'prepared');
    const active = await device.post(list, 200, '/api/modes');
    assert.deepEqual(active.rooms.map(row => [row.roomId, row.mode, row.accountIds]), [[roomId, 'managed', [accountId]]]);
    const port = Number(new URL(center.url).port);
    const incoming = channel('http.server.request.start');
    const checking = Promise.withResolvers();
    let summary;
    function observe({request, response}) {
      if (request.socket.localPort !== port) return;
      const scope = request.headers['x-orgbravo-detail'];
      if (scope === 'summary') summary = response;
      if (scope === (operator ? accountId : 'summary')) checking.resolve(response);
    }
    const gate = platform.pauseDirectory();
    advance(60_001);
    const tick = center.center.tick();
    let reading;
    try {
      await gate.ready;
      incoming.subscribe(observe);
      const mode = device.post(list, revoked ? 401 : 200, '/api/modes');
      reading = Promise.allSettled([mode]);
      const pending = await Promise.race([checking.promise, reading.then(([result]) =>
        assert.fail('目录尚未复核，提前返回场次模式 ' + JSON.stringify(result.value ?? result.reason)))]);
      assert.equal(summary.writableEnded, operator);
      await control({...prepare('801', unit), leaseId: before.leaseId}, 403);
      await control(commit(prepared.requestId), 403);
      assert.equal(pending.writableEnded, false);
      assert.deepEqual(current(), before);
      assert.deepEqual(platform.changes(), []);
      if (revoked) reload({adminDeviceIds: operator ? ['admin'] : adminDeviceIds, adminManagedGrants: []});
    } finally {
      incoming.unsubscribe(observe);
      gate.release();
      await tick;
    }
    const [reply] = await reading;
    if (reply.status === 'rejected') throw reply.reason;
    const renewal = {...renew, leaseId: before.leaseId};
    if (revoked) {
      await control(renewal, 403);
      assert.deepEqual((await device.post(list, 200, '/api/modes')).rooms, []);
      assert.equal(current(), undefined);
    } else {
      assert.deepEqual(reply.value, active);
      assert.equal((await control(renewal, 200)).leaseUntil, current().renewedAt + 90_000);
      assert.equal(current().leaseId, before.leaseId);
      assert.deepEqual(await device.post(list, 200, '/api/modes'), active);
      await device.post({action: 'stop', roomId}, 200, '/api/modes');
      assert.equal(current(), undefined);
    }
    resume();
    await device.client.close();
    assert.deepEqual(platform.changes(), []);
    const receipts = center.db.prepare('SELECT requestId,state,sentAt FROM td_control_receipt').all();
    assert.deepEqual(receipts.map(row => ({...row})), [{requestId: prepared.requestId, state: 'revoked', sentAt: null}]);
  });
}

test('资金策略、按场对象方向、续租及次数限制生效，合成标准版单元暂停一次并独立回读', async t => {
  const lab = await fixture(t, [accountId], {writable: true});
  const {control, local, workspace, platform, config, center, advance, now} = lab;
  const [mac, admin, reader] = config.devices;
  center.replaceDevices([mac, admin, {...reader, controlAccountIds: [accountId]}], platform.write,
    {...config, stopLossAccountIds: [accountId]});
  await checkScope(lab, [accountId]);
  const {detail} = (await local('state', undefined, 200)).accounts[0];
  const [original] = detail.marketing;
  assert.equal(original.id, unit.id);
  assert.equal(original.enabled, true);
  const start = {...claim, targets: [pause(unit)]};
  await control({...start, targets: [{...pause(unit), enable: true}]}, 409);
  await control(prepare('401', unit), 409);
  await workspace('safety', configuration, 200);
  await workspace('safety', {...unit, action: 'grant', projectId: original.projectId, budgetFen: original.budgetFen,
    durationMinutes: 5, limitFen: 100_000}, 403);
  const create = {...pair, action: 'creation', operation: 'create', requestId: '402', edition: 'marketing',
    templateId: 'synthetic', fingerprint: hash('template')};
  await control(create, 403);
  assert.deepEqual((await local('creation', {...pair, action: 'list', edition: 'marketing'}, 200)).templates, []);
  const task = {...pair, edition: 'task', id: detail.tasks[0].id};
  const amounts = [project, unit, task].flatMap(({edition, id}) => [
    {...pair, edition, id, budgetFen: 120_000}, {...pair, edition, id, bidFen: 3000},
  ]);
  for (const target of [project, unit, {...task, rate: 24}, ...amounts]) {
    await local('operation', {action: 'prepare', target}, 403);
    await control({action: 'prepare', source: 'manual', requestId: '403', target}, 403);
  }
  assert.deepEqual(platform.changes(), []);
  const renewedAt = center.db.prepare('SELECT renewedAt FROM td_managed_lease WHERE leaseId=?');
  assert.equal((await control(start, 200)).leaseUntil, renewedAt.get(lease.leaseId).renewedAt + 90_000);
  await control({...start, leaseId: '12002'}, 409);
  advance(20_000);
  assert.equal((await control(renew, 200)).leaseUntil, renewedAt.get(lease.leaseId).renewedAt + 90_000);
  await control({...prepare('404', unit), leaseId: '12002'}, 409);
  await control(prepare('405', project), 409);
  await control(prepare('406', {...unit, enabled: true}), 409);
  await control(prepare('407', {...unit, roomId: '9999'}), 409);
  for (const [index, target] of amounts.entries()) await control(prepare(String(410 + index), target), 409);
  assert.deepEqual(platform.changes(), []);
  const ticket = await control(prepare('408', unit), 200);
  assert.equal(ticket.source, 'managed');
  assert.equal(ticket.state, 'prepared');
  assert.equal(ticket.previous, true);
  assert.equal(ticket.parentRequired, false);
  const done = await control(commit(ticket.requestId), 200);
  assert.equal(done.state, 'verified');
  assert.ok(done.sentAt >= ticket.createdAt && done.observedAt >= done.sentAt && done.observedAt <= now());
  assert.deepEqual(await control(commit(ticket.requestId), 200), done);
  await control(prepare('409', unit), 409);
  await control({...lease, action: 'releaseManaged'}, 200);
  await control(renew, 409);
  const [entry] = (await local('operation', {action: 'history', accountId}, 200)).rows;
  assert.equal(entry.requestId, ticket.requestId);
  assert.equal(entry.state, 'verified');
  assert.equal(entry.source, 'managed');
  assert.deepEqual(platform.changes(), [{accountId, id: unit.id, status: 'DISABLE'}]);
  const evidence = center.db.prepare('SELECT observed,observedAt,plan FROM td_control_receipt WHERE requestId=?').get(ticket.requestId);
  assert.equal(done.observedAt, evidence.observedAt);
  assert.equal(JSON.parse(evidence.observed).enabled, false);
  assert.equal(JSON.parse(evidence.plan).leaseId, lease.leaseId);
  const safety = await workspace('safety', list, 200);
  assert.deepEqual(safety.grants, []);
  assert.deepEqual(safety.alerts, []);
});

test('原投手改为仅托管管理员时，已有单元和项目手工票据均不能继续确认', async t => {
  const devices = devicesFor([accountId]);
  devices[0].controlAccountIds = [accountId];
  const lab = await fixture(t, [accountId], {writable: true,
    patch: {devices, adminDeviceIds: ['admin'], adminManagedGrants: []}});
  const {local, control, reload, platform, center} = lab;
  const first = await local('operation', {action: 'prepare', target: unit}, 200);
  assert.equal(first.source, 'manual');
  await local('operation', {action: 'cancel', requestId: first.requestId}, 200);
  const next = await local('operation', {action: 'prepare', target: project}, 200);
  assert.equal(next.route, 'api');
  reload({});
  await checkScope(lab, [accountId]);
  await control(commit(first.requestId), 403);
  await control(commit(next.requestId), 403);
  assert.deepEqual(center.db.prepare('SELECT state FROM td_control_receipt').all().map(row => row.state),
    ['revoked', 'revoked']);
  assert.deepEqual(platform.changes(), []);
});

test('临时撤权立即释放原租约并撤销预留，恢复权限或同设备换签后均不能沿用', async t => {
  const lab = await fixture(t, [accountId], {writable: true});
  const {control, center, config, reload, workspace} = lab;
  const {devices} = config;
  const [mac, admin, reader] = devices;
  const rotated = randomUUID();
  const replacement = [{...mac, tokenHash: hash(rotated)}, admin, reader];
  const receipt = requestId => center.db.prepare('SELECT state,sentAt FROM td_control_receipt WHERE requestId=?').get(requestId);
  const active = () => center.db.prepare('SELECT count(*) AS n FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().n;
  await control(claim, 200);
  center.replaceDevices(devices);
  await control(renew, 200);
  assert.throws(() => center.replaceDevices(replacement, null, config), /托管/u);
  assert.throws(() => reload({adminManagedGrants: [grantFor(mac, [outOfScope])]}), /托管/u);
  assert.equal((await control(prepare('601', project), 200)).state, 'prepared');
  assert.equal(active(), 1);
  center.replaceDevices(devices, null, {adminDeviceIds, stopLossAccountIds: []});
  assert.equal(active(), 0);
  assert.equal(receipt('601').state, 'revoked');
  assert.equal(receipt('601').sentAt, null);
  await checkScope(lab, []);
  await control(renew, 403);
  await control(commit('601'), 403);
  reload({});
  await checkScope(lab, [accountId]);
  await control(renew, 409);
  await control(commit('601'), 409);
  await control(claim, 409);
  const next = '12002';
  await control({...claim, leaseId: next}, 200);
  await control({...prepare('602', project), leaseId: next}, 200);
  center.replaceDevices(replacement);
  assert.equal(active(), 0);
  assert.equal(receipt('602').state, 'revoked');
  assert.equal(receipt('602').sentAt, null);
  await control({...renew, leaseId: next}, 401);
  await api(center.url, 'control', claim, 403, rotated);
  center.replaceDevices(replacement, null, {adminDeviceIds, stopLossAccountIds: []});
  const newView = await api(center.url, 'state', undefined, 200, rotated);
  assert.deepEqual(newView.controlAccountIds, []);
  assert.notEqual(newView.health.managedOnly, true);
  await api(center.url, 'control', {...renew, leaseId: next}, 403, rotated);
  reload({adminManagedGrants: []});
  assert.deepEqual((await checkScope(lab, [])).leases, []);
  assert.deepEqual((await workspace('team', list, 200)).history.map(row => row.state), ['revoked', 'revoked']);
});

test('设备到期截断托管租约，不能续租或沿用旧身份，其他管理员仍可查看', async t => {
  const lab = await fixture(t, [accountId], {writable: true, fixedTime: true});
  const {control, center, config, advance, now} = lab;
  const [mac, admin, reader] = config.devices;
  const expiresAt = now() + 5000;
  center.replaceDevices([{...mac, expiresAt}, admin, reader], lab.platform.write, config);
  async function checkOperator(status, ids) {
    const request = {action: 'workspace', domain: 'team', request: list};
    const {data} = await api(center.url, 'control', request, 200, tokens.admin);
    const operator = data.operators.find(row => row.deviceId === mac.id);
    assert.equal(operator.status, status);
    assert.equal(operator.managedOnly === true, ids.length > 0);
    for (const key of ['maxControlIds', 'controlIds', 'managedIds']) assert.deepEqual(operator[key], ids);
  }
  assert.equal((await control(claim, 200)).leaseUntil, expiresAt);
  advance(4999);
  assert.equal((await control(renew, 200)).leaseUntil, expiresAt);
  await checkOperator('active', [accountId]);
  advance(1);
  await checkOperator('expired', []);
  await control(renew, 401);
  assert.equal(center.db.prepare('SELECT leaseUntil FROM td_managed_lease').get().leaseUntil, null);
  const state = await api(center.url, 'state', undefined, 200, tokens.admin);
  assert.deepEqual(state.accounts.map(row => row.accountId), [accountId]);
  assert.deepEqual(state.controlAccountIds, []);
});

test('重启须重核资金策略和场次，恢复备份或原只读配置时不携带管理员托管权', async t => {
  const lab = await fixture(t, [accountId], {writable: true});
  const {workspace, local, now, root, control, restart, config: {directory}} = lab;
  const limited = await workspace('safety', {...configuration, accountLimitFen: 1}, 200);
  assert.deepEqual(limited.alerts.map(row => row.code), ['accountLimit']);
  await control(claim, 409);
  const resume = ({eventId, version}, reason) => workspace('safety', {...pair, action: 'resume', eventId, version, reason}, 200);
  await resume(limited.alerts[0], '已核对合成单元原值');
  await workspace('safety', configuration, 200);
  await control(claim, 200);
  await control(prepare('701', project), 200);
  const {db} = lab.center;
  const backups = createBackups({db, directory, now, signal: AbortSignal.timeout(5000)});
  await backups.run(now());
  assert.equal(backups.status().count, 1);
  const {at: backupAt, digest} = db.prepare('SELECT at,digest FROM td_maintenance_backup').get();
  const backup = join(directory, 'backups', 'orgbravo-' + backupAt + '-' + digest + '.sqlite');
  const restored = join(root, 'restored');
  const restore = join(import.meta.dirname, '../scripts/orgbravo-restore.mjs');
  await command(process.execPath, [restore, '--backup', backup, '--directory', restored], {timeout: 5000});
  await restart({});
  const team = await checkScope(lab, [accountId]);
  assert.deepEqual(team.leases, []);
  assert.equal(team.history[0].state, 'revoked');
  assert.deepEqual((await local('modes', list, 200)).rooms, []);
  assert.deepEqual((await workspace('safety', list, 200)).alerts.map(row => row.code), ['restart']);
  await control(renew, 409);
  await control({...claim, leaseId: '12003'}, 409);
  await restart({adminManagedGrants: undefined});
  await checkScope(lab, []);
  await control(claim, 403);
  const restoredGrant = restoredAt => ({adminManagedGrants: [{...lab.config.adminManagedGrants[0], restoredAt}]});
  lab.reload(restoredGrant(now()));
  await checkScope(lab, []);
  await restart({directory: restored});
  const recovered = await checkScope(lab, []);
  assert.deepEqual(recovered.leases, []);
  assert.equal(recovered.history[0].state, 'revoked');
  await control(renew, 403);
  await control({...claim, leaseId: '12004'}, 403);
  const {at} = lab.center.db.prepare('SELECT max(at) AS at FROM td_maintenance_restore').get();
  assert.ok(Number.isSafeInteger(at) && at > 0);
  lab.reload(restoredGrant(at - 1));
  await checkScope(lab, []);
  lab.reload(restoredGrant(at));
  assert.deepEqual((await checkScope(lab, [accountId])).leases, []);
  await control(renew, 409);
  await control(commit('701'), 409);
  await resume((await workspace('safety', list, 200)).alerts[0], '重核恢复后的合成账户和未决请求');
  await workspace('safety', configuration, 200);
  await control({...claim, leaseId: '12005'}, 200);
  await control({...lease, action: 'releaseManaged', leaseId: '12005'}, 200);
  await restart({directory: restored, ...restoredGrant(at)});
  assert.deepEqual((await checkScope(lab, [accountId])).leases, []);
});
