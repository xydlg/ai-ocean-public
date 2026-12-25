import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createCenter, updateAccount} from '../src/orgbravo/center.mjs';
import {createOrderBinding} from '../src/orgbravo/center-rooms.mjs';
import {createCenterStore, dayMs} from '../src/orgbravo/center-store.mjs';
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';
import {normalizeDevices} from '../src/orgbravo/server-config.mjs';
import {createTeam} from '../src/orgbravo/team.mjs';
import {createTimeline} from '../src/orgbravo/timeline.mjs';

const day = '2026-12-13';
const at = Date.parse(day + 'T13:30:00+08:00');
const elapsed = 31 * 60_000;
const ids = demoAccounts.map(row => row.accountId);
const [a, b, c] = ids;
const {awemeId, name, roomId} = demoAccounts[2].host;
const directoryPaths = [oceanPaths.grants, oceanPaths.enterprise, oceanPaths.advertiser];

async function setup(t, mode) {
  const db = new DatabaseSync(':memory:');
  const store = createCenterStore(db);
  let time = at, center, archive, roster, knowledge, team;
  const now = () => time;
  const calls = [];
  const source = await startDemoSources({now, openedAt: at - 300_000, standalone: true, observe(path, params) {
    if (!directoryPaths.includes(path)) calls.push([path, params.advertiser_id]);
  }});
  t.after(async () => {
    await center?.close();
    await source.close();
    db.close();
  });
  const selection = createSelection({db, now, changed: () => center.selectionChanged()});
  const summary = () => center.snapshot('admin', ids, 'summary');
  const devices = normalizeDevices(['admin', 'desk'].map(id => ({id, accountIds: ids, controlAccountIds: ids,
    tokenHash: createHash('sha256').update(id).digest('hex')})), false);
  function synchronize() {
    const operators = Array.from(devices.byId.keys(), id => team.byId(id));
    center.replaceGrants(operators.filter(row => !row.suspended).map(({id, accountIds}) => ({id, accountIds})));
  }
  async function open(mode) {
    await center?.close();
    roster = mode === 'legacy' ? null : createRoster({db, now});
    if (mode === 'team') {
      controlStore(db);
      team = createTeam({db, now, label: roster.label, requireManagedPolicy: true, changed: synchronize});
      team.configure(devices, ['admin'], null, []);
    }
    center = createCenter({db, now, roster, selection, ocean: source.ocean,
      orders: mode === 'spend' ? null : source.orders, requiredAccountIds: team?.requiredAccountIds});
    const orderBinding = roster?.orderBinding ?? createOrderBinding({});
    archive = createSessionArchive({db, now, orderBinding});
    if (roster) knowledge = createKnowledgeRooms({db, now, orderBinding, label: roster.label});
    await center.tick();
    team?.refresh(summary());
  }
  async function tick(delta) {
    time += delta;
    await center.tick();
    const full = summary();
    team?.refresh(full);
    return full;
  }
  function record() {
    const full = summary();
    archive.record(full);
    knowledge?.record(full);
  }
  async function refresh(accountIds) {
    center.requestAwemeRefresh(accountIds);
    await tick(0);
  }
  function select(enabled) {
    return selection.dispatch({deviceId: 'admin', center, summary: summary(), authorize: () => center.health().directoryReady,
      request: {action: 'save', awemeId, version: selection.version(), enabled, accountIds: [c]}});
  }
  await open(mode);
  await refresh([c]);
  return {db, now, store, summary, record, tick, refresh, select, open, calls,
    get roster() { return roster; }, get team() { return team; },
    assign: request => team.dispatch(team.byId('admin'), request, summary()),
    manage: request => roster.dispatch({deviceId: 'admin', allowedIds: ids, domain: 'roster', request}),
    read: allowedIds => archive.read({day, full: summary(), allowedIds}).rows,
    knowledge: allowedIds => knowledge.read(summary(), allowedIds).sessions};
}

test('停采后复盘、知识库和结算不触发续查，管理员显式核验原户后恢复可见', async t => {
  const f = await setup(t, 'archive');
  f.select(true);
  const full = await f.tick(0);
  assert.equal(full.health.directory.awemes, 1);
  f.record();
  const [receipt] = f.read(ids);
  assert.equal(receipt.roomId, roomId);
  assert.deepEqual(receipt.accountIds, [c]);
  assert.equal(f.knowledge([c])[0].roomId, roomId);
  f.select(false);
  f.calls.length = 0;
  await f.tick(dayMs);
  const versions = f.db.prepare('SELECT total_changes() AS n');
  for (const read of [() => f.read([c]), () => f.knowledge([c]), () => f.manage({action: 'list'}).settlements]) {
    f.record();
    assert.deepEqual(f.roster.requiredAccountIds(), new Set());
    assert.deepEqual(f.read([a, b]), []);
    assert.deepEqual(f.knowledge([a, b]), []);
    assert.deepEqual(f.roster.requiredAccountIds(), new Set());
    assert.deepEqual(f.calls, []);
    const before = versions.get().n;
    assert.ok(read().every(row => row.orderCount === null && row.ordersAt === null && row.sessionSpendFen === null));
    assert.equal(versions.get().n, before);
    assert.deepEqual(f.roster.requiredAccountIds(), new Set([c]));
    await f.tick(1);
    assert.deepEqual(f.calls, []);
    assert.ok(read().every(row => row.orderCount === null && row.ordersAt === null && row.sessionSpendFen === null));
    await f.refresh([c]);
    assert.deepEqual(f.calls.splice(0), [[oceanPaths.awemes, c]]);
    assert.deepEqual(f.roster.requiredAccountIds(), new Set());
    const [result] = read();
    assert.equal(result.roomId, roomId);
    assert.equal(result.orderCount, receipt.orderCount);
    assert.equal(result.sessionSpendFen, receipt.sessionSpendFen);
    await f.tick(elapsed);
  }
  assert.deepEqual(f.calls, []);
});

test('旧昵称凭据重启时不触发未选号核验，管理员显式核验旧场原户后可恢复结算', async t => {
  const f = await setup(t, 'legacy');
  await f.refresh([a, b]);
  f.select(true);
  await f.tick(0);
  f.record();
  const [original] = f.db.prepare('SELECT * FROM td_session_archive').all();
  assert.equal(original.roomId, roomId);
  f.select(false);
  await f.tick(dayMs);
  f.calls.length = 0;
  await f.open('archive');
  assert.deepEqual(f.calls, []);
  await f.refresh([c]);
  assert.deepEqual(f.calls, [[oceanPaths.awemes, c]]);
  assert.deepEqual(f.db.prepare('SELECT * FROM td_session_archive').all(), [original]);
  assert.equal(f.read(ids)[0].roomId, roomId);
  assert.equal(f.manage({action: 'list'}).settlements[0].status, 'verified');
  assert.deepEqual(f.roster.requiredAccountIds(), new Set());
});

test('未结算场次停采后不派发授权、场次、日报、明细或订单，过期后移除依赖', async t => {
  const f = await setup(t, 'archive');
  f.select(true);
  await f.tick(0);
  f.select(false);
  assert.equal(f.manage({action: 'list'}).settlements[0].status, 'pending');
  assert.deepEqual(f.roster.requiredAccountIds(), new Set([c]));
  f.calls.length = 0;
  await f.tick(elapsed);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.roster.requiredAccountIds(), new Set([c]));
  await f.tick(30 * dayMs);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.roster.requiredAccountIds(), new Set());
});

test('名册只凭原户的有效授权确认失联，未核实与已解绑分开处理', async t => {
  const f = await setup(t, 'roster');
  const save = {action: 'save', version: 0, effectiveAt: at, confirmed: true, orderAnchorId: '880001',
    orderName: name, anchorName: name, awemeIds: [awemeId], accountIds: [c]};
  const [{id}] = f.manage(save).entries;
  assert.deepEqual(f.roster.requiredAccountIds(), new Set([c]));
  const remove = {action: 'remove', id, version: 1, effectiveAt: at, confirmed: true};
  const row = f.store.accounts().find(row => row.accountId === c);
  row.data.awemes.limited = true;
  f.store.save(row, 0);
  assert.deepEqual(f.manage({action: 'list'}).inactiveEntries, []);
  assert.throws(() => f.manage(remove), {status: 403});
  const updated = f.store.accounts().find(row => row.accountId === c);
  updateAccount(f.store, updated, 'awemes', [], at, day, true);
  f.store.save(updated, 0);
  assert.deepEqual(f.manage({action: 'list'}).inactiveEntries, []);
  assert.throws(() => f.manage(remove), {status: 403});
  await f.tick(1);
  const verified = f.store.accounts().find(row => row.accountId === c);
  updateAccount(f.store, verified, 'awemes', [], f.now(), day, true);
  f.store.save(verified, 0);
  assert.deepEqual(f.manage({action: 'list'}).inactiveEntries.map(row => row.id), [id]);
  f.manage(remove);
  assert.deepEqual(f.roster.requiredAccountIds(), new Set());
});

test('按主播分配须先核实完整目录，重启不会主动续查未选绑定户，显式刷新后恢复', async t => {
  const f = await setup(t, 'team');
  const request = {action: 'save', deviceId: 'desk', name: '投手', version: 0, expiresAt: at + 2 * elapsed,
    viewIds: [], viewAwemeIds: [awemeId], controlIds: [], controlAwemeIds: [awemeId], managedIds: []};
  const preflight = {...request, action: 'preflight'};
  assert.throws(() => f.assign(preflight), {status: 409});
  await f.refresh([a, b]);
  assert.deepEqual(f.assign(preflight).operator.viewIds, [c]);
  f.assign(request);
  const grant = f.team.byId('desk');
  assert.equal(f.team.validBindings(grant), true);
  assert.deepEqual(f.team.requiredAccountIds(), new Set([c]));
  f.assign({action: 'suspend', deviceId: 'desk', version: 1});
  f.calls.length = 0;
  await f.tick(elapsed);
  assert.deepEqual(f.calls, []);
  assert.equal(f.team.validBindings(grant), false);
  f.assign({action: 'resume', deviceId: 'desk', version: 2});
  assert.deepEqual(f.team.byId('desk').accountIds, []);
  assert.deepEqual(f.team.requiredAccountIds(), new Set([c]));
  await f.open('team');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.team.byId('desk').controlAccountIds, []);
  await f.refresh([c]);
  assert.deepEqual(f.calls.splice(0), [[oceanPaths.awemes, c]]);
  assert.deepEqual(f.team.byId('desk').controlAccountIds, [c]);
  const owner = f.store.accounts().find(row => row.accountId === c);
  owner.data.awemes.limited = true;
  f.store.save(owner, 0);
  assert.equal(f.team.validBindings(f.team.byId('desk')), false);
  f.team.refresh(f.summary());
  assert.deepEqual(f.team.byId('desk').controlAccountIds, []);
  assert.deepEqual(f.team.requiredAccountIds(), new Set([c]));
  await f.tick(elapsed);
  assert.deepEqual(f.team.requiredAccountIds(), new Set());
  assert.deepEqual(f.calls, []);
});

test('无订单趋势只在应核验范围齐全且本场抖音号逐户有效时可见', async t => {
  const f = await setup(t, 'spend');
  f.select(true);
  const full = await f.tick(0);
  const timeline = createTimeline({db: f.db, now: f.now, orderBinding: f.roster.orderBinding});
  timeline.record(full);
  assert.equal(timeline.attach(full).rooms[0].trend.length, 1);
  const missing = structuredClone(full);
  missing.health.directory.requiredAwemes = 0;
  assert.equal(timeline.attach(missing).rooms[0].trend, undefined);
  full.accounts[2].awemes = [];
  assert.equal(timeline.attach(full).rooms[0].trend, undefined);
});
