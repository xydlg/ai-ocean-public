import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {chmod, mkdir, mkdtemp, readdir, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

async function send(url, request, status) {
  const response = await fetch(url + '/api/workspace', {method: 'POST', redirect: 'error',
    headers: {origin: url, 'content-type': 'application/json', 'x-orgbravo': '2.0'},
    body: JSON.stringify({domain: 'maintenance', request}), signal: AbortSignal.timeout(3000)});
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  if (status !== 200) {
    assert.match(result.error, /\p{Script=Han}/u);
    return;
  }
  assert.equal(result.ok, true);
  return result.data;
}

test('本机工作区经回环中心读取后台备份告警，设备撤权即时生效，管理员确认可审计', {timeout: 15000}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-maintenance-http-')));
  const directory = join(root, 'center');
  const folder = join(directory, 'backups');
  const now = Date.now;
  const expiry = now() + 120_000;
  const accountIds = demoAccounts.map(row => row.accountId);
  const tokens = [randomUUID(), randomUUID()];
  const devices = tokens.map((token, index) => ({id: 'test-' + index,
    tokenHash: createHash('sha256').update(token).digest('hex'), accountIds: index ? accountIds.slice(0, 1) : accountIds}));
  const services = [];
  t.after(async () => {
    try { for (const app of services.reverse()) await app.close(); }
    finally { await rm(root, {recursive: true, force: true}); }
  });
  await mkdir(folder, {recursive: true, mode: 0o700});
  await chmod(folder, 0o755);
  const source = await startDemoSources({now, openedAt: now() - 120_000, standalone: true});
  services.push(source);
  const center = await startCenter({directory, now, ocean: source.ocean, orders: source.orders, devices,
    collectionAccountIds: accountIds,
    maintenanceEnabled: true, readOceanExpiry: () => expiry, adminDeviceIds: [devices[0].id], intervalMs: 200});
  services.push(center);
  const clients = [];
  for (const [index, token] of tokens.entries()) {
    const app = await startClient({directory: join(root, 'client-' + index), centerUrl: center.url, token, port: 0});
    services.push(app);
    clients.push(app.url);
  }
  const [admin, viewer] = clients;
  const ready = center.db.prepare("SELECT id FROM td_maintenance_alert WHERE code='backup_failed' AND resolvedAt IS NULL");
  const signal = AbortSignal.timeout(5000);
  while (!ready.get()) await setTimeout(10, undefined, {signal});
  const {id} = ready.get();
  const request = {action: 'ack', id};
  const invalid = await fetch(viewer + '/api/workspace', {method: 'POST',
    headers: {origin: viewer, 'content-type': 'application/json'},
    body: JSON.stringify({domain: 'maintenance', request})});
  await invalid.text();
  assert.equal(invalid.status, 403);
  const first = await send(admin, {action: 'list'}, 200);
  assert.equal(first.oceanExpiresAt, expiry);
  assert.ok(first.alerts.some(row => row.code === 'ocean_expiring'));
  assert.ok(first.backup.error && first.resources.memoryBytes > 0);
  assert.equal(first.alerts.find(row => row.id === id).acknowledged, false);
  const visible = await send(viewer, {action: 'list'}, 200);
  assert.deepEqual(Object.keys(visible).sort(), ['alerts', 'asOf']);
  assert.ok(!JSON.stringify(visible).includes(id));
  assert.ok(!JSON.stringify(visible).includes(String(expiry)));
  assert.ok(!visible.alerts.some(row => row.code.startsWith('ocean_')));
  await send(viewer, request, 403);
  const result = await send(admin, request, 200);
  assert.equal(result.alerts.find(row => row.id === id).acknowledged, true);
  assert.equal(center.db.prepare('SELECT acknowledgedBy FROM td_maintenance_alert WHERE id=?').get(id).acknowledgedBy,
    devices[0].id);
  center.replaceDevices(devices, null, {adminDeviceIds: [], stopLossAccountIds: []});
  await send(admin, request, 403);
  assert.deepEqual(Object.keys(await send(admin, {action: 'list'}, 200)).sort(), ['alerts', 'asOf']);
});

test('历史快照恢复后保留选户并关闭采集，当前管理员重新启用后才能为投手分配对应广告户', {timeout: 20_000}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-restore-http-')));
  const directory = join(root, 'center'), restored = join(root, 'rebuilt');
  let at = Date.parse('2026-11-01T09:00:00+08:00');
  const now = () => at;
  const accountIds = demoAccounts.map(row => row.accountId);
  const tokens = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const devices = tokens.map((token, n) => ({id: 'desk' + n, tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds, controlAccountIds: accountIds}));
  const source = await startDemoSources({now, openedAt: at - 120_000, standalone: true});
  const options = {now, ocean: source.ocean, orders: source.orders, collectionAccountIds: accountIds, adminDeviceIds: ['desk0'],
    intervalMs: 3_600_000, maintenanceEnabled: true, liveSelection: true};
  let app;
  t.after(async () => {
    try { await app?.close(); }
    finally {
      try { await source.close(); }
      finally { await rm(root, {recursive: true, force: true}); }
    }
  });

  async function workspace(index, domain, request, status) {
    const response = await fetch(app.url + '/api/control', {method: 'POST', redirect: 'error',
      headers: {authorization: 'Bearer ' + tokens[index], 'content-type': 'application/json'},
      body: JSON.stringify({action: 'workspace', domain, request}), signal: AbortSignal.timeout(3000)});
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    if (status === 200) assert.equal(result.ok, true);
    return result.data;
  }

  async function backup() {
    await app.center.tick();
    const signal = AbortSignal.timeout(5000);
    const saved = app.db.prepare('SELECT digest FROM td_maintenance_backup WHERE at=? AND verifiedAt IS NOT NULL');
    while (!saved.get(at)) await setTimeout(10, undefined, {signal});
    return join(directory, 'backups', 'orgbravo-' + at + '-' + saved.get(at).digest + '.sqlite');
  }

  const read = index => workspace(index, 'overview', {action: 'read'}, 200);
  const selection = () => workspace(0, 'selection', {action: 'list'}, 200);
  const audit = () => app.db.prepare('SELECT * FROM td_selection_audit ORDER BY version').all();
  app = await startCenter({...options, directory, devices: devices.slice(0, 3)});
  await backup();
  await workspace(0, 'selection', {action: 'refresh', all: true}, 200);
  await app.center.tick();
  assert.equal((await workspace(0, 'selection', {action: 'status'}, 200)).refresh.succeeded, accountIds.length);
  const entries = [
    {awemeId: demoAccounts[0].host.awemeId, enabled: true, accountIds: accountIds.slice(0, 2)},
    {awemeId: 'demo_qiuyue', enabled: false, accountIds: [accountIds[0]]},
    {awemeId: demoAccounts[2].host.awemeId, enabled: true, accountIds: [accountIds[2]]},
  ];
  for (const [version, entry] of entries.entries()) await workspace(0, 'selection',
    {action: 'save', version, ...entry, controlAccountIds: entry.enabled ? entry.accountIds : []}, 200);
  const original = audit();
  assert.equal(original.length, 3);
  assert.deepEqual(original.map(row => JSON.parse(row.current)), entries);
  await app.close();
  app = await startCenter({...options, directory, devices: devices.slice(0, 3)});
  await app.center.tick();
  assert.deepEqual(await selection(), {version: 3, entries});
  assert.deepEqual(audit(), original);
  const assign = {action: 'save', version: 0, deviceId: 'desk1', name: '合成投手', expiresAt: null,
    viewIds: accountIds, controlIds: accountIds, managedIds: accountIds};
  await workspace(0, 'team', assign, 200);
  assert.deepEqual((await read(1)).operator.managedIds, accountIds);
  at += 6 * 3_600_000;
  const path = await backup();
  assert.equal((await readdir(join(directory, 'backups'))).length, 2);
  await workspace(0, 'team', {action: 'suspend', deviceId: 'desk1', version: 1}, 200);
  assert.equal((await read(1)).operator.status, 'suspended');
  await app.close();
  const cli = fileURLToPath(new URL('../scripts/orgbravo-restore.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--backup', path, '--directory', restored],
    {encoding: 'utf8', timeout: 5000});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已关闭 2 个抖音号的采集，保留已选广告户/u);
  app = await startCenter({...options, directory: restored, devices});
  await app.center.tick();
  const disabled = entries.map(row => ({...row, enabled: false}));
  assert.deepEqual(await selection(), {version: 5, entries: disabled});
  const history = audit();
  assert.deepEqual(history.slice(0, 3), original);
  const {at: restoredAt} = app.db.prepare('SELECT at FROM td_maintenance_restore').get();
  assert.deepEqual(history.slice(3).map(row => ({...row, previous: JSON.parse(row.previous), current: JSON.parse(row.current)})),
    [0, 2].map((index, i) => ({version: 4 + i, at: restoredAt, actorId: 'orgbravo-restore', awemeId: entries[index].awemeId,
      previous: entries[index], current: disabled[index]})));
  await workspace(0, 'selection', {action: 'save', version: 3, ...entries[0]}, 409);
  assert.deepEqual(await selection(), {version: 5, entries: disabled});
  const admin = await read(0);
  assert.equal(admin.admin, true);
  assert.deepEqual(admin.operator.viewIds, []);
  assert.deepEqual(admin.operator.controlIds, []);
  assert.deepEqual(admin.operator.managedIds, []);
  for (const index of [1, 2, 3]) {
    const overview = await read(index);
    assert.equal(overview.admin, false);
    assert.equal(overview.operator.status, 'suspended');
    for (const role of ['viewIds', 'controlIds', 'managedIds']) assert.deepEqual(overview.operator[role], []);
    await workspace(index, 'maintenance', {action: 'list'}, 403);
  }
  const team = () => workspace(0, 'team', {action: 'list'}, 200);
  const {version, accounts, operators} = await team();
  assert.deepEqual(accounts, []);
  for (const operator of operators) {
    assert.deepEqual(operator.maxViewIds, []);
    assert.deepEqual(operator.maxControlIds, []);
  }
  const viewOnly = {...assign, version, viewIds: [accountIds[1]], controlIds: [], managedIds: []};
  await workspace(0, 'team', {action: 'resume', deviceId: 'desk1', version}, 409);
  await workspace(0, 'team', {...viewOnly, action: 'preflight'}, 403);
  await workspace(0, 'team', viewOnly, 403);
  assert.equal((await team()).version, version);
  assert.equal((await read(1)).operator.status, 'suspended');

  const [enabled] = entries;
  await workspace(0, 'selection', {action: 'refresh', accountIds: enabled.accountIds}, 200);
  await app.center.tick();
  assert.equal((await workspace(0, 'selection', {action: 'status'}, 200)).refresh.succeeded, enabled.accountIds.length);
  await workspace(0, 'selection', {action: 'save', version: 5, ...enabled}, 200);
  await app.center.tick();
  assert.deepEqual(await selection(), {version: 6, entries: [enabled, ...disabled.slice(1)]});
  assert.deepEqual((await read(0)).operator.viewIds, enabled.accountIds);
  assert.deepEqual((await team()).accounts.map(row => row.accountId), enabled.accountIds);
  assert.equal((await read(1)).operator.status, 'suspended');
  await workspace(0, 'team', {action: 'resume', deviceId: 'desk1', version}, 409);
  await workspace(0, 'team', {...assign, version}, 403);
  const preview = await workspace(0, 'team', {...viewOnly, action: 'preflight'}, 200);
  assert.deepEqual(preview.operator.viewIds, viewOnly.viewIds);
  await workspace(0, 'team', viewOnly, 200);
  const confirmed = (await read(1)).operator;
  assert.deepEqual(confirmed.viewIds, [accountIds[1]]);
  assert.deepEqual(confirmed.controlIds, []);
  assert.deepEqual(confirmed.managedIds, []);
});
