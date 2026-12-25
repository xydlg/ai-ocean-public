import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {createCenter} from '../src/orgbravo/center.mjs';
import {createKnowledgeAccess} from '../src/orgbravo/knowledge-access.mjs';
import {createBackups} from '../src/orgbravo/maintenance-backup.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {normalizeDevices} from '../src/orgbravo/server-config.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createTeam} from '../src/orgbravo/team.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const accounts = demoAccounts.map(row => row.accountId);
const [a, b, c] = accounts;
const full = new Set(accounts);
const started = Date.parse('2026-12-14T05:00:00Z');
const tokenHash = () => randomBytes(32).toString('hex');
const permissions = {action: 'permissions'};
const save = {action: 'save', deviceId: 'desk', name: '甲班', expiresAt: null, viewIds: [a, b], controlIds: [], managedIds: []};

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-knowledge-access-'));
  let at = started;
  const now = () => at;
  const devices = ['admin', 'desk', 'other', 'reader'].map(id => ({
    id, tokenHash: tokenHash(), accountIds: id === 'admin' ? accounts : [a, b],
    controlAccountIds: id === 'reader' || id === 'admin' ? [] : [a, b], expiresAt: started + 86_400_000,
  }));
  const sources = await startDemoSources({now, openedAt: started - 1_200_000, standalone: true});
  const write = createLoopbackWriter({appId: orgbravoAppId, socketPath: join(directory, 'unused.sock'),
    port: Number(new URL(sources.url).port), now});
  let db, team, access, summary, center, operations;
  async function close() {
    await operations?.close();
    await center?.close();
    db?.close();
  }
  t.after(async () => {
    await close();
    await sources.close();
    await rm(directory, {recursive: true, force: true});
  });

  function configure() {
    team.configure(normalizeDevices(devices, true), ['admin'], summary, []);
  }
  async function open(path) {
    await close();
    db = openPrivateDb(path, 'orgbravo-v2.sqlite');
    const roster = createRoster({db, now});
    center = createCenter({db, now, roster, ocean: sources.ocean, orders: sources.orders});
    await center.tick();
    summary = center.snapshot('orgbravo:timeline', accounts, 'summary');
    assert.equal(summary.health.directoryReady, true);
    team = createTeam({db, now, collection: full, label: roster.label, requireManagedPolicy: true,
      changed: () => center.replaceGrants(devices.map(({id}) => team.byId(id)))});
    configure();
    operations = createOperations({db, now, snapshot: center.snapshot, refresh: center.refresh, write,
      controlIdsFor: principal => team.byPrincipal(principal).controlAccountIds, readDetail: sources.ocean.detail});
    access = createKnowledgeAccess({db, now, team});
  }
  await open(directory);
  const manage = request => access.dispatch(team.byId('admin'), full, request, summary);
  const edit = request => team.dispatch(team.byId('admin'), request, summary);
  const read = id => access.scope(team.byId(id), full, accounts);
  function grant(deviceId, accountIds) {
    const {version, operators} = manage(permissions);
    const {confirmation} = operators.find(row => row.deviceId === deviceId);
    return {action: 'grant', version, deviceId, accountIds, confirmation};
  }
  return {now, directory, manage, edit, read, grant, open, configure, devices, advance(ms) {at += ms;},
    get db() {return db;}, get team() {return team;}, get access() {return access;},
    get center() {return center;}, get summary() {return summary;}, get operations() {return operations;}};
}

test('知识库只读授权由管理员独立授予，按设备查看范围和中心当前核验的户取交集', async t => {
  const f = await fixture(t);
  const {access, team, summary} = f;
  const admin = team.byId('admin'), reader = team.byId('reader');
  assert.equal(f.read('admin').admin, true);
  assert.deepEqual(f.read('admin').accountIds, accounts);
  for (const id of ['desk', 'reader', 'other']) assert.deepEqual(f.read(id).accountIds, []);
  const initial = f.manage(permissions);
  assert.equal(initial.version, 0);
  assert.deepEqual(initial.operators.map(row => row.deviceId), ['desk', 'other', 'reader']);
  assert.doesNotMatch(JSON.stringify(initial), /principal|token|controlIds|managedIds|leases|audit/iu);
  for (const actor of [reader, {...admin}, null]) {
    assert.throws(() => access.dispatch(actor, full, permissions, summary), {status: 403});
  }
  assert.throws(() => access.dispatch(admin, null, permissions, null), {status: 503});
  assert.throws(() => access.dispatch(admin, new Set([a]), permissions, summary), {status: 503});
  const duplicate = summary.accounts.with(1, summary.accounts[0]);
  assert.throws(() => access.dispatch(admin, full, permissions, {...summary, accounts: duplicate}), {status: 503});
  const request = f.grant('reader', [b, a]);
  for (const change of [{action: 'invalid'}, {accountIds: [a, a]}, {admin: true}, {version: -1}, {confirmation: ''}]) {
    assert.throws(() => f.manage({...request, ...change}), {status: 400});
  }
  for (const change of [{deviceId: 'admin'}, {deviceId: 'missing'}, {accountIds: [c]}]) {
    assert.throws(() => f.manage({...request, ...change}), {status: 403});
  }
  assert.throws(() => f.manage({...request, deviceId: 'other'}), {status: 409});
  assert.equal(f.manage(request).version, 1);
  assert.throws(() => f.manage(request), {status: 409});
  const granted = f.read('reader');
  assert.equal(granted.admin, false);
  assert.deepEqual(granted.accountIds, [a, b]);
  assert.deepEqual(reader.controlAccountIds, []);
  assert.deepEqual(access.scope(reader, new Set([b]), accounts).accountIds, [b]);
  assert.deepEqual(access.scope(reader, full, [a]).accountIds, [a]);
  assert.deepEqual(access.scope(reader, null, accounts).accountIds, []);
  assert.deepEqual(access.scope({...reader}, full, accounts).accountIds, []);
  f.manage(f.grant('reader', []));
  assert.deepEqual(f.read('reader').accountIds, []);
  f.manage(f.grant('reader', [a, b]));
  assert.notEqual(f.read('reader').revision, granted.revision);
  assert.deepEqual(f.read('other').accountIds, []);
  assert.equal(f.edit({action: 'list'}).version, 0);
  assert.deepEqual(f.db.prepare('SELECT accountIds FROM td_knowledge_access ORDER BY version').all()
    .map(row => JSON.parse(row.accountIds)), [[a, b], [], [a, b]]);
});

test('知识库变更保持已有投手策略、托管租约和独立调控预留', async t => {
  const f = await fixture(t);
  f.edit({...save, version: 0, controlIds: [a, b], managedIds: [b]});
  const {principal} = f.team.byId('desk');
  const project = id => f.center.snapshot('desk', [id], id).accounts[0].detail.standard.find(row => row.enabled).id;
  const roomId = demoAccounts[0].host.roomId;
  const lease = {roomId, accountId: b, leaseId: '101'};
  await f.operations.dispatch(principal, {action: 'claimManaged', ...lease,
    durationMinutes: 2, maxActions: 1, targets: [{edition: 'standard', id: project(b), enable: false, pause: true}]});
  const leased = f.edit({action: 'list'});
  assert.equal(leased.leases.length, 1);
  f.manage(f.grant('desk', [b]));
  assert.deepEqual(f.edit({action: 'list'}), leased);
  await f.operations.dispatch(principal, {action: 'releaseManaged', ...lease});
  await f.operations.dispatch(principal, {action: 'prepare', source: 'manual', requestId: '102',
    target: {roomId, accountId: a, edition: 'standard', id: project(a), enabled: false}});
  const before = f.edit({action: 'list'});
  assert.equal(before.history[0].state, 'granted');
  f.manage(f.grant('desk', []));
  assert.deepEqual(f.edit({action: 'list'}), before);
});

test('团队缩权后不自动恢复原户，暂停和到期设备可撤回、禁止新增，交接不转移知识库权限', async t => {
  const f = await fixture(t);
  f.manage(f.grant('desk', [a, b]));
  const stale = f.grant('desk', [a]);
  f.edit({...save, version: 0, viewIds: [a]});
  assert.throws(() => f.manage(stale), {status: 409});
  assert.deepEqual(f.read('desk').accountIds, [a]);
  f.edit({...save, version: 1});
  assert.deepEqual(f.read('desk').accountIds, [a]);
  f.edit({action: 'suspend', version: 2, deviceId: 'desk'});
  assert.deepEqual(f.read('desk').accountIds, []);
  const suspended = f.manage(permissions).operators.find(row => row.deviceId === 'desk');
  assert.equal(suspended.status, 'suspended');
  assert.deepEqual(suspended.accountIds, [a]);
  assert.throws(() => f.manage(f.grant('desk', [a])), {status: 403});
  f.manage(f.grant('desk', []));
  f.edit({action: 'resume', version: 3, deviceId: 'desk'});
  assert.deepEqual(f.read('desk').accountIds, []);
  f.manage(f.grant('desk', [a]));
  f.manage(f.grant('other', [b]));
  f.edit({action: 'handover', version: 4, deviceId: 'desk', toDeviceId: 'other'});
  assert.deepEqual(f.read('desk').accountIds, []);
  assert.deepEqual(f.read('other').accountIds, []);
  f.edit({...save, deviceId: 'reader', version: 5, expiresAt: started + 1000});
  f.manage(f.grant('reader', [a]));
  f.advance(1000);
  assert.deepEqual(f.read('reader').accountIds, []);
  assert.throws(() => f.manage(f.grant('reader', [a])), {status: 403});
  f.manage(f.grant('reader', []));
});

test('暂停后重新保存或恢复、到期后续期，均需重新授予知识库权限', async t => {
  const f = await fixture(t);
  f.manage(f.grant('desk', [a]));
  f.edit({action: 'suspend', version: 0, deviceId: 'desk'});
  f.edit({...save, version: 1});
  assert.deepEqual(f.read('desk').accountIds, []);
  f.manage(f.grant('desk', [a]));
  f.edit({action: 'suspend', version: 2, deviceId: 'desk'});
  f.edit({action: 'resume', version: 3, deviceId: 'desk'});
  assert.deepEqual(f.read('desk').accountIds, []);
  f.edit({...save, version: 4, expiresAt: started + 1000});
  f.manage(f.grant('desk', [a]));
  f.advance(1000);
  f.edit({...save, version: 5});
  assert.deepEqual(f.read('desk').accountIds, []);
  const reader = f.devices.find(row => row.id === 'reader');
  reader.expiresAt = f.now() + 1000;
  f.configure();
  f.manage(f.grant('reader', [b]));
  f.advance(1000);
  reader.expiresAt = f.now() + 2000;
  f.configure();
  assert.deepEqual(f.read('reader').accountIds, []);
  f.manage(f.grant('reader', [b]));
  assert.deepEqual(f.read('reader').accountIds, [b]);
});

test('重启保留已授权范围，同号换证后旧身份、旧确认及原权限均失效', async t => {
  const f = await fixture(t);
  f.manage(f.grant('reader', [a]));
  const beforeRestart = f.grant('reader', [b]);
  const schema = () => f.db.prepare("SELECT type,sql FROM sqlite_schema WHERE tbl_name='td_knowledge_access' ORDER BY type").all();
  const original = schema();
  assert.deepEqual(original.map(row => row.type), ['index', 'table']);
  await f.open(f.directory);
  assert.deepEqual(schema(), original);
  assert.equal(f.manage(permissions).version, beforeRestart.version);
  assert.deepEqual(f.read('reader').accountIds, [a]);
  assert.throws(() => f.manage(beforeRestart), {status: 409});
  const old = f.team.byId('reader');
  const request = f.grant('reader', [b]);
  f.devices.find(row => row.id === 'reader').tokenHash = tokenHash();
  f.configure();
  assert.throws(() => f.manage(request), {status: 409});
  assert.deepEqual(f.read('reader').accountIds, []);
  f.manage(f.grant('reader', [b]));
  assert.deepEqual(f.read('reader').accountIds, [b]);
  assert.notEqual(f.team.byId('reader').principal, old.principal);
  assert.deepEqual(f.access.scope(old, full, accounts).accountIds, []);
});

test('授权记录损坏时拒绝读取和修改，返回可识别的服务状态', async t => {
  const f = await fixture(t);
  f.manage(f.grant('reader', [a]));
  const change = f.grant('reader', [b]);
  for (const value of ['[', '{}', '["0"]']) {
    f.db.prepare('UPDATE td_knowledge_access SET accountIds=? WHERE version=1').run(value);
    assert.throws(() => f.read('reader'), {status: 503});
    assert.throws(() => f.manage(change), {status: 503});
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_knowledge_access').get().n, 1);
});

test('从真实中心备份恢复后，重新开通团队查看仍需再次授予知识库权限', async t => {
  const f = await fixture(t);
  f.manage(f.grant('reader', [a]));
  const backups = createBackups({db: f.db, directory: f.directory, now: f.now, signal: AbortSignal.timeout(10_000)});
  await backups.run(f.now());
  assert.equal(backups.status().count, 1);
  const {digest} = f.db.prepare('SELECT digest FROM td_maintenance_backup').get();
  const backup = join(f.directory, 'backups', 'orgbravo-' + f.now() + '-' + digest + '.sqlite');
  const output = join(f.directory, 'restored');
  const script = fileURLToPath(new URL('../scripts/orgbravo-restore.mjs', import.meta.url));
  await promisify(execFile)(process.execPath, [script, '--backup', backup, '--directory', output]);
  await f.open(output);
  assert.equal(f.read('admin').admin, true);
  f.edit({...save, deviceId: 'reader', version: f.edit({action: 'list'}).version});
  assert.deepEqual(f.read('reader').accountIds, []);
  f.manage(f.grant('reader', [b]));
  assert.deepEqual(f.read('reader').accountIds, [b]);
});
