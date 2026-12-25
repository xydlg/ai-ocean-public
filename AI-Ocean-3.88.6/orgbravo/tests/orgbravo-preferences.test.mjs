import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { demoAccounts, demoAnchorLabels, startDemoSources } from '../scripts/orgbravo-demo-data.mjs';
import { preferenceWorkspace, startPreferences } from '../scripts/orgbravo-preferences.mjs';
import { openPrivateDb } from '../src/runtime/private-db.mjs';
import { configuredAwemeIds, monitorChange, preferences } from '../src/orgbravo/preferences.mjs';
import { startCenter } from '../src/orgbravo/server.mjs';
import { releaseVersion } from '../src/orgbravo/version.mjs';

async function directoryFor(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-prefs-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const accounts = [
    { accountId: '91', name: '共用户', awemes: ['alpha', 'beta', 'gamma', 'delta'] },
    { accountId: '92', name: '关联户', awemes: ['alpha', 'beta', 'delta'] },
    { accountId: '93', name: '关联户', awemes: ['alpha'] },
    { accountId: '94', name: '无关联户', awemes: [] },
  ].map(account => ({ ...account, awemes: account.awemes.map(awemeId => ({ awemeId, name: '同名主播' })) }));
  const asOf = Date.now();
  const overview = { admin: true, asOf, operator: { status: 'active', viewIds: ['91', '92', '93', '94'], expiresAt: null } };
  const state = { company: 'orgbravo', asOf, accounts, health: { directoryReady: true, directoryAt: asOf } };
  return { directory, scope: 'device', state, overview, request: { action: 'list' } };
}

function legacy(directory) {
  const db = openPrivateDb(directory, 'preferences.sqlite');
  try {
    db.exec(`CREATE TABLE aweme_preferences (
      scope TEXT NOT NULL, ordinal INTEGER NOT NULL, aweme_id TEXT NOT NULL, day TEXT NOT NULL,
      costs TEXT NOT NULL, primary_id TEXT, source TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (scope, aweme_id)
    ) STRICT;
    INSERT INTO aweme_preferences VALUES
      ('device',1,'alpha','2026-12-14','{"91":0,"92":2,"93":1}','92','highest',1),
      ('device',0,'beta','2026-12-14','{"91":0,"92":0}','92','manual',3),
      ('device',2,'gamma','','{}',null,'unset',0),
      ('other',0,'delta','2026-12-14','{"91":8,"92":8}',null,'tie',1);`);
  } finally { db.close(); }
}

test('旧库只读保留主播顺序和设备隔离，历史主户与消耗不参与排序、展示和默认勾选', async t => {
  const ctx = await directoryFor(t);
  const { directory } = ctx;
  assert.deepEqual(preferences(ctx).rows, []);
  assert.deepEqual(await readdir(directory), []);
  legacy(directory);
  const path = join(directory, 'preferences.sqlite');
  const original = await readFile(path);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o077, 0);
  assert.deepEqual(configuredAwemeIds(directory, 'device'), ['beta', 'alpha', 'gamma']);
  assert.deepEqual(configuredAwemeIds(directory, 'other'), ['delta']);
  assert.equal(configuredAwemeIds(directory, 'unknown'), undefined);
  const readonly = preferences(ctx);
  assert.equal(readonly.canManage, false);
  assert.ok(readonly.rows.every(row => row.collection === null && !row.monitorIds.length));
  for (const action of ['save', 'initialize', 'monitor']) {
    assert.throws(() => preferences({ ...ctx, request: { action } }), { status: 409 });
  }
  const selection = { version: 7, entries: [{ awemeId: 'alpha', accountIds: ['93'], enabled: false }] };
  const result = preferences({ ...ctx, selection });
  assert.equal(result.canManage, true);
  assert.equal(result.version, 7);
  assert.doesNotMatch(JSON.stringify(result), /primary|source|spendFen|costFen|costs|2026-12-14/u);
  assert.deepEqual(result.rows.map(row => [row.awemeId, row.name, row.monitorIds]),
    [['beta', '同名主播', []], ['alpha', '同名主播', ['93']], ['gamma', '同名主播', []]]);
  assert.deepEqual(result.rows[1].accounts.map(row => row.accountId), ['91', '92', '93']);
  assert.equal(result.rows[1].collection.enabled, false);
  assert.deepEqual(result.candidates, [{ awemeId: 'delta', name: '同名主播', accountIds: ['91', '92'] }]);
  assert.deepEqual(result.accounts.map(row => row.accountId), ['91', '92', '93', '94']);
  selection.entries.push({ awemeId: 'delta', enabled: true, accountIds: ['94'], manualAccountIds: ['94'] });
  const added = preferences({ ...ctx, selection, request: { action: 'monitor' } }).rows.at(-1);
  assert.deepEqual(added.monitorIds, ['94']);
  assert.deepEqual(added.accounts.map(row => row.accountId), ['91', '92']);
  assert.deepEqual(added.collection, { enabled: true, count: 1, selectedCount: 1 });
  assert.deepEqual(await readFile(path), original);
});

test('授权目录按设备可见范围过滤，目录异常、过期、非管理员与演示状态拒绝访问', async t => {
  const ctx = await directoryFor(t);
  const { overview, state } = ctx;
  const read = () => preferences({ ...ctx, selection: { version: 0, entries: [] } });
  overview.operator.viewIds = ['92', '94', '95'];
  assert.deepEqual(read().accounts.map(row => row.accountId), ['92', '94']);
  assert.deepEqual(read().candidates.map(row => row.awemeId), ['alpha', 'beta', 'delta']);
  state.health.directoryAt -= 300_000;
  assert.throws(read, { status: 503 });
  state.health.directoryAt = state.asOf;
  state.health.directoryReady = false;
  assert.throws(read, { status: 503 });
  state.health.directoryReady = true;
  overview.operator.expiresAt = state.asOf;
  assert.throws(read, { status: 403 });
  overview.operator.expiresAt = null;
  state.demo = true;
  assert.throws(read, { status: 403 });
  state.demo = false;
  overview.admin = false;
  assert.throws(read, { status: 403 });
});

test('可任选部分关联户或手动指定获权户，禁止越权和将原有失效关联自动转为手动', async t => {
  const ctx = await directoryFor(t);
  const { state, overview } = ctx;
  const entry = { awemeId: 'alpha', enabled: true, accountIds: ['91', '93', '94'], manualAccountIds: ['94'] };
  const selection = { version: 2, entries: [entry] };
  const request = { action: 'monitor', version: 2, awemeId: 'alpha', enabled: true, accountIds: ['92'] };
  const plan = overrides => monitorChange({ state, overview, selection, request: { ...request, ...overrides } });
  assert.deepEqual(plan(), { ...request, action: 'save' });
  assert.deepEqual(plan({ accountIds: ['94', '92'] }),
    { ...request, action: 'save', accountIds: ['92', '94'], manualAccountIds: ['94'] });
  assert.deepEqual(plan({ awemeId: 'beta', accountIds: ['93'], manualAccountIds: ['93'] }).manualAccountIds, ['93']);
  for (const change of [{ version: 1 }, { accountIds: [] }, { accountIds: ['91', '91'] }, { awemeId: 'unknown' },
    { manualAccountIds: ['92'] }, { manualAccountIds: ['91'] }, { enabled: false }, { enabled: false, awemeId: 'beta' },
    { awemeId: 'beta', accountIds: ['93'] }, { accountIds: ['95'], manualAccountIds: ['95'] }]) {
    assert.throws(() => plan(change), { status: 409 });
  }
  state.accounts[2].awemes[0].valid = false;
  const row = preferences({ ...ctx, selection }).rows[0];
  assert.deepEqual(row.monitorIds, ['91', '93', '94']);
  assert.deepEqual(row.collection, { enabled: true, selectedCount: 3, count: 2 });
  assert.throws(() => plan({ accountIds: entry.accountIds }), { status: 409 });
  assert.deepEqual(plan({ accountIds: ['93'], manualAccountIds: ['93'] }).manualAccountIds, ['93']);
  overview.operator.viewIds = ['91', '92'];
  assert.throws(() => plan({ accountIds: ['93'], manualAccountIds: ['93'] }), { status: 409 });
  assert.throws(() => plan({ accountIds: ['94'] }), { status: 409 });
  assert.deepEqual(plan({ accountIds: entry.accountIds, enabled: false }),
    { ...entry, version: 2, action: 'save', enabled: false });
  entry.enabled = false;
  assert.throws(() => plan({ accountIds: entry.accountIds }), { status: 409 });
  assert.deepEqual(plan({ enabled: false }), { ...request, action: 'save', enabled: false });
  state.health.directoryReady = false;
  assert.throws(() => plan(), { status: 503 });
});

test('独立主播配置页接入本地中心，单户、混合多户、暂停编辑与恢复均回读中心原配置', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-prefs-center-'));
  const token = randomUUID(), tokenHash = createHash('sha256').update(token).digest('hex');
  const accountIds = demoAccounts.map(row => row.accountId);
  const [a, b, c] = accountIds;
  const { awemeId } = demoAccounts[0].host;
  const now = Date.now;
  const source = await startDemoSources({ now, openedAt: now() - 600_000, standalone: true });
  let center, app;
  t.after(async () => {
    if (app) await new Promise(resolve => app.server.close(resolve));
    await center?.close();
    await source.close();
    await rm(directory, { recursive: true, force: true });
  });
  center = await startCenter({ directory: join(directory, 'center'), devices: [{ id: 'admin', tokenHash, accountIds }],
    adminDeviceIds: ['admin'], collectionAccountIds: accountIds, ocean: source.ocean, orders: source.orders, orderNames: demoAnchorLabels,
    intervalMs: 3_600_000, liveSelection: true, now });
  await center.center.tick();
  const config = { directory, token, centerUrl: center.url, port: 4328 };
  const workspace = preferenceWorkspace(config);
  const selection = async request => (await workspace.dispatch({ domain: 'selection', request },
    AbortSignal.timeout(5000), {})).data;
  await selection({ action: 'refresh', all: true });
  await center.center.tick();
  app = await startPreferences(config, 0);
  assert.ok((await (await fetch(app.origin)).text()).includes(`企业乙 <span>${releaseVersion}</span>`));
  async function send(request, status) {
    const response = await fetch(app.origin + '/api/workspace', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: app.origin, 'X-Orgbravo': '2.0' },
      body: JSON.stringify({ domain: 'preferences', request }), signal: AbortSignal.timeout(5000) });
    const result = await response.json();
    assert.equal(response.status, status, result.error);
    return result.data;
  }
  const list = { action: 'list' };
  const initial = await send(list, 200);
  assert.equal(initial.canManage, true);
  assert.deepEqual(initial.accounts.map(row => row.accountId), accountIds);
  assert.deepEqual(initial.candidates.find(row => row.awemeId === awemeId).accountIds, [a, b]);
  const request = { action: 'monitor', version: 0, awemeId, enabled: true, accountIds: [b] };
  await send({ action: 'save', version: 0, awemeId, accountId: b }, 400);
  for (const manualAccountIds of [[], [c], [b, b], [0], 'x']) await send({ ...request, manualAccountIds }, 400);
  await send({ ...request, accountIds: [] }, 400);
  await send({ ...request, accountIds: [c] }, 409);
  assert.deepEqual((await send(request, 200)).rows[0].monitorIds, [b]);
  await send(request, 409);
  const mixed = { ...request, version: 1, accountIds: [c, a], manualAccountIds: [c] };
  const saved = await send(mixed, 200);
  assert.deepEqual(saved.rows[0].monitorIds, [a, c]);
  assert.deepEqual(saved.rows[0].manualAccountIds, [c]);
  assert.deepEqual(saved.rows[0].accounts.map(row => row.accountId), [a, b]);
  assert.deepEqual(saved.rows[0].collection, { enabled: true, count: 2, selectedCount: 2 });
  assert.deepEqual((await selection({ action: 'catalog' })).entries[0].manualAccountIds, [c]);
  const paused = await send({ ...request, version: 2, accountIds: [a, c], enabled: false }, 200);
  assert.equal(paused.rows[0].collection.enabled, false);
  assert.deepEqual(paused.rows[0].monitorIds, [a, c]);
  assert.deepEqual(paused.rows[0].manualAccountIds, [c]);
  const edited = await send({ ...mixed, version: 3, accountIds: [c], enabled: false }, 200);
  assert.equal(edited.rows[0].collection.enabled, false);
  assert.deepEqual(edited.rows[0].monitorIds, [c]);
  const resumed = await send({ ...request, version: 4, accountIds: [c] }, 200);
  assert.deepEqual(resumed.rows[0].collection, { enabled: true, count: 1, selectedCount: 1 });
  assert.deepEqual(await send(list, 200), resumed);
  await assert.rejects(selection({ action: 'save', awemeId, accountIds: [c], manualAccountIds: [], version: 5, enabled: true }),
    { status: 403 });
  assert.deepEqual(await selection(list), { version: 5,
    entries: [{ awemeId, accountIds: [c], manualAccountIds: [c], enabled: true }] });
  assert.ok(!(await readdir(directory)).includes('preferences.sqlite'));
});
