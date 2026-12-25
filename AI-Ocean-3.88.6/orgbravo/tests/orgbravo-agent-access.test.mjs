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
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {createContributionAccess, createKnowledgeAccess} from '../src/orgbravo/knowledge-access.mjs';
import {createBackups} from '../src/orgbravo/maintenance-backup.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {normalizeDevices} from '../src/orgbravo/server-config.mjs';
import {createTeam} from '../src/orgbravo/team.mjs';

const accounts = demoAccounts.map(row => row.accountId);
const [a, b, c] = accounts;
const full = new Set(accounts);
const permissions = {action: 'permissions'};
const tokenHash = () => randomBytes(32).toString('hex');
const now = () => Date.parse('2026-12-14T05:00:00Z');

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-agent-access-'));
  const source = await startDemoSources({now, openedAt: now() - 1_200_000, standalone: true});
  const devices = ['admin', 'desk'].map(id => ({id, tokenHash: tokenHash(), expiresAt: now() + 86_400_000,
    accountIds: id === 'admin' ? accounts : [a, b]}));
  let db, center;
  async function close() {
    await center?.close();
    db?.close();
  }
  t.after(async () => {
    await close();
    await source.close();
    await rm(directory, {recursive: true, force: true});
  });

  async function open(path) {
    await close();
    db = openPrivateDb(path, 'orgbravo-v2.sqlite');
    controlStore(db);
    const roster = createRoster({db, now});
    center = createCenter({db, now, roster, ocean: source.ocean, orders: source.orders});
    await center.tick();
    const summary = center.snapshot('admin', accounts, 'summary');
    assert.equal(summary.health.directoryReady, true);
    const team = createTeam({db, now, collection: full, label: roster.label, requireManagedPolicy: true,
      changed: () => center.replaceGrants(devices.map(({id}) => team.byId(id)))});
    const configure = () => team.configure(normalizeDevices(devices, true), ['admin'], summary, []);
    configure();
    const admin = team.byId('admin');
    const desk = () => team.byId('desk');
    const view = createKnowledgeAccess({db, now, team});
    const contribute = createContributionAccess({db, now, team});
    const scope = access => access.scope(desk(), full, accounts);
    const manage = (access, request) => access.dispatch(admin, full, request, summary);
    function grant(access, accountIds) {
      const {version, operators: [{confirmation}]} = manage(access, permissions);
      return {action: 'grant', deviceId: 'desk', accountIds, version, confirmation};
    }
    function setView(viewIds) {
      const {version} = team.dispatch(admin, {action: 'list'}, summary);
      team.dispatch(admin, {action: 'save', version, deviceId: 'desk', name: '甲班', expiresAt: null,
        viewIds, controlIds: [], managedIds: []}, summary);
    }
    return {db, directory, open, devices, configure, admin, desk, summary, view, contribute, scope, manage, grant, setView};
  }
  return open(directory);
}

test('管理员按当前范围贡献，普通设备默认无权贡献或管理授权', async t => {
  const {admin, desk, summary, contribute, scope, manage, grant} = await fixture(t);
  const initial = contribute.scope(admin, full, accounts);
  assert.equal(initial.admin, true);
  assert.deepEqual(initial.accountIds, accounts);
  assert.deepEqual(contribute.scope(admin, new Set([a, b]), [b, c]).accountIds, [b]);
  assert.deepEqual(scope(contribute).accountIds, []);
  for (const actor of [desk(), {...admin}, null]) {
    assert.throws(() => contribute.dispatch(actor, full, permissions, summary), {status: 403});
  }
  assert.throws(() => contribute.dispatch(admin, full, permissions, null), {status: 503});
  assert.throws(() => manage(contribute, grant(contribute, [c])), {status: 403});
  assert.equal(manage(contribute, permissions).version, 0);
});

test('知识查看和贡献各自维护版本，确认凭据不能混用，授权和撤权互不影响', async t => {
  const {db, view, contribute, scope, manage, grant} = await fixture(t);
  const indexes = db.prepare(`SELECT name, tbl_name FROM sqlite_schema WHERE type='index'
    AND tbl_name IN ('td_knowledge_access', 'td_knowledge_contribution_access') ORDER BY tbl_name`).all();
  assert.deepEqual(indexes.map(row => [row.name, row.tbl_name]), [
    ['td_knowledge_device', 'td_knowledge_access'],
    ['td_knowledge_contribution_device', 'td_knowledge_contribution_access'],
  ]);
  const read = grant(view, [a]), write = grant(contribute, [b]);
  const before = scope(contribute);
  assert.notEqual(scope(view).revision, before.revision);
  assert.throws(() => manage(view, write), {status: 409});
  assert.throws(() => manage(contribute, read), {status: 409});
  assert.equal(manage(view, read).version, 1);
  assert.deepEqual(scope(contribute), before);
  const granted = scope(view);
  assert.deepEqual(granted.accountIds, [a]);
  assert.equal(manage(contribute, write).version, 1);
  assert.throws(() => manage(contribute, write), {status: 409});
  assert.deepEqual(scope(view), granted);
  const contribution = scope(contribute);
  assert.deepEqual(contribution.accountIds, [b]);
  manage(view, grant(view, []));
  assert.deepEqual(scope(view).accountIds, []);
  assert.deepEqual(scope(contribute), contribution);
  manage(view, grant(view, [a]));
  assert.equal(manage(contribute, grant(contribute, [])).version, 2);
  assert.deepEqual(scope(view).accountIds, [a]);
  assert.deepEqual(scope(contribute).accountIds, []);
});

test('贡献范围与可见户、采集范围和当前允许户取交集，团队缩权后不自动恢复', async t => {
  const {desk, view, contribute, scope, manage, grant, setView} = await fixture(t);
  manage(contribute, grant(contribute, [b, a]));
  assert.deepEqual(scope(view).accountIds, []);
  assert.deepEqual(scope(contribute).accountIds, [a, b]);
  assert.deepEqual(contribute.scope(desk(), new Set([b]), accounts).accountIds, [b]);
  assert.deepEqual(contribute.scope(desk(), full, [a]).accountIds, [a]);
  const stale = grant(contribute, [a, b]);
  setView([a]);
  assert.deepEqual(scope(contribute).accountIds, [a]);
  assert.throws(() => manage(contribute, stale), {status: 409});
  assert.throws(() => manage(contribute, grant(contribute, [b])), {status: 403});
  setView([a, b]);
  assert.deepEqual(scope(contribute).accountIds, [a]);
  assert.deepEqual(manage(contribute, permissions).operators[0].accountIds, [a]);
});

test('重启保留贡献授权，换证后旧身份、确认和授权失效', async t => {
  const f = await fixture(t);
  f.manage(f.contribute, f.grant(f.contribute, [a]));
  const prior = f.grant(f.contribute, [b]);
  const {devices, configure, desk, contribute, scope, manage, grant} = await f.open(f.directory);
  assert.deepEqual(scope(contribute).accountIds, [a]);
  assert.throws(() => manage(contribute, prior), {status: 409});
  const previous = desk(), stale = grant(contribute, [b]);
  devices.find(row => row.id === 'desk').tokenHash = tokenHash();
  configure();
  assert.throws(() => manage(contribute, stale), {status: 409});
  assert.deepEqual(scope(contribute).accountIds, []);
  manage(contribute, grant(contribute, [b]));
  assert.deepEqual(scope(contribute).accountIds, [b]);
  assert.deepEqual(contribute.scope(previous, full, accounts).accountIds, []);
});

test('中心备份恢复后重开团队查看仍需重新授予贡献权限', async t => {
  const f = await fixture(t);
  f.manage(f.contribute, f.grant(f.contribute, [a]));
  const backups = createBackups({db: f.db, directory: f.directory, now, signal: AbortSignal.timeout(10_000)});
  await backups.run(now());
  assert.equal(backups.status().count, 1);
  const {digest} = f.db.prepare('SELECT digest FROM td_maintenance_backup').get();
  const backup = join(f.directory, 'backups', 'orgbravo-' + now() + '-' + digest + '.sqlite');
  const restored = join(f.directory, 'restored');
  const script = fileURLToPath(new URL('../scripts/orgbravo-restore.mjs', import.meta.url));
  await promisify(execFile)(process.execPath, [script, '--backup', backup, '--directory', restored]);
  const {contribute, scope, manage, grant, setView} = await f.open(restored);
  setView([a, b]);
  assert.deepEqual(scope(contribute).accountIds, []);
  manage(contribute, grant(contribute, [b]));
  assert.deepEqual(scope(contribute).accountIds, [b]);
});
