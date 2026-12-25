import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createCenter, retainLimit, updateAccount} from '../src/orgbravo/center.mjs';
import {recent, roomSpend} from '../src/orgbravo/center-reports.mjs';
import {roomGroups, visibleRooms} from '../src/orgbravo/center-rooms.mjs';
import {collecting, createCenterSelection, selectedProbes} from '../src/orgbravo/center-selection.mjs';
import {createCenterStore, freshMs} from '../src/orgbravo/center-store.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';

const day = '2026-12-15', startedAt = Date.parse(day + 'T09:00:00+08:00');
const [linked, , manual] = demoAccounts;
const {accountId, host: other} = manual;
const {awemeId, name} = linked.host;
const live = {...linked.host, status: 'LIVING', startedAt, endedAt: null};
const otherIdentity = {awemeId: other.awemeId, name: other.name};
const ids = [linked.accountId, accountId];
const handPicked = {accountIds: [accountId], manualAccountIds: [accountId]};

function collection(t, official) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = startedAt;
  const now = () => at;
  const store = createCenterStore(db);
  const selection = createSelection({db, now});
  const scope = createCenterSelection(selection, retainLimit);
  store.directory([linked, manual], at);
  function update(id, kind, value) {
    const row = scope.project(store.accounts().find(item => item.accountId === id), at, day);
    const previous = row.data.rooms;
    updateAccount(store, row, kind, value, at, day, true);
    if (kind === 'rooms') scope.updated(row, previous, at, day);
    store.save(row, 0);
  }
  update(linked.accountId, 'awemes', [{awemeId, name}]);
  update(accountId, 'awemes', official);
  function view() {
    const accounts = scope.accounts(store.snapshotAccounts(), at);
    const groups = roomGroups(accounts, at, demoAnchorLabels);
    const rooms = visibleRooms(store, groups, new Set(ids), demoAnchorLabels, at, true);
    const probes = accounts.filter(selectedProbes(accounts, at, day, 60_000, 20_000)).map(row => row.accountId);
    const active = accounts.filter(row => collecting(row, at, day)).map(row => row.accountId);
    return {accounts, groups, rooms, probes, active};
  }
  function select(enabled, {accountIds, manualAccountIds}) {
    const accounts = store.accounts().map(row => ({accountId: row.accountId, awemes: row.data.awemes.rows}));
    return selection.dispatch({deviceId: 'admin', summary: {accounts, rooms: view().rooms},
      authorize: () => recent(store.verifiedAt(), at, freshMs),
      request: {action: 'save', version: selection.version(), awemeId, enabled, accountIds, manualAccountIds}});
  }
  return {store, update, view, select, now, advance(ms) { at += ms; }};
}

function detail(at, standard, marketing) {
  const metrics = {enabled: true, shows: 1000, clicks: 20, paid: 1};
  return {accountId, partial: false, settingsAt: at, materialsAt: at, issues: [],
    standard: [{...metrics, id: '11', projectId: '11', awemeId, spendFen: standard}],
    marketing: [{...metrics, id: '21', projectId: '31', awemeId, parentEnabled: true, spendFen: marketing}],
    tasks: [{...metrics, id: '41', projectId: '11', spendFen: 20}],
    materials: [{id: '51', edition: 'marketing', projectId: '31', adId: '21', spendFen: 10}]};
}

function unclaimedDetail(at) {
  const body = detail(at, 100, 50);
  body.standard[0].awemeId = null;
  body.marketing[0].awemeId = null;
  return body;
}

for (const official of [[], [otherIdentity]]) {
  test('手选监控户在官方目录' + (official.length ? '仅有其他号' : '为空') + '时只采集明确匹配的场次和广告', t => {
    const {store, select, view, update, now} = collection(t, official);
    select(true, handPicked);
    const pending = view();
    assert.deepEqual(pending.probes, [accountId]);
    assert.deepEqual(pending.active, []);
    assert.deepEqual([...pending.accounts[1].selectedAwemes], [awemeId]);
    assert.deepEqual(pending.accounts[1].data.awemes.rows, official);
    for (const invalid of [{...live, awemeId: null}, {...live, accountId: linked.accountId}]) {
      assert.throws(() => update(accountId, 'rooms', [invalid]), /直播场次回执无效/u);
    }
    const reports = [{...live, accountId, reportedSpendFen: 713}];
    if (official.length) reports.push({...live, ...other, accountId, reportedSpendFen: 5_000});
    update(accountId, 'rooms', reports);
    const current = view();
    assert.deepEqual(current.active, [accountId]);
    assert.deepEqual(current.rooms.map(row => [row.roomId, row.awemeId, row.accountIds, row.sessionSpendFen]),
      [[live.roomId, awemeId, [accountId], 713]]);
    assert.equal(current.groups[0].incomplete, false);
    const body = detail(now(), 100, 50);
    for (const [index, owner] of [other.awemeId, null].entries()) {
      const projectId = String(12 + index), adId = String(22 + index);
      body.standard.push({...body.standard[0], id: projectId, projectId, awemeId: owner});
      body.marketing.push({...body.marketing[0], id: adId, awemeId: owner});
      body.tasks.push({...body.tasks[0], id: String(42 + index), projectId});
      body.materials.push({...body.materials[0], id: String(52 + index), adId});
    }
    body.tasks.push({...body.tasks[0], id: '44', awemeId: other.awemeId});
    body.materials.push({...body.materials[0], id: '54', awemeId: other.awemeId});
    update(accountId, 'detail', body);
    const saved = store.detail(accountId);
    assert.deepEqual(['standard', 'marketing', 'tasks', 'materials'].map(kind => saved[kind].map(row => row.id)),
      [['11'], ['21'], ['41'], ['51']]);
    assert.equal(saved.partial, true);
    assert.deepEqual(store.data(accountId).awemes.rows, official);
    assert.equal(store.detail(linked.accountId), null);
  });
}

test('手选户无场次实报时只按同号项目与单元差分，整户日报不补缺', t => {
  const {store, select, view, update, now, advance} = collection(t, []);
  select(true, handPicked);
  update(accountId, 'rooms', [live]);
  update(accountId, 'cost', 10_000);
  update(accountId, 'detail', detail(now(), 100, 50));
  advance(30_000);
  update(accountId, 'cost', 16_000);
  update(accountId, 'detail', detail(now(), 125, 55));
  const {accounts, rooms} = view();
  assert.deepEqual(roomSpend(store, accounts[1], live, now()), {fen: 30, partial: false});
  assert.equal(rooms[0].sessionSpendFen, 30);
  assert.deepEqual(rooms[0].spendByAccount, []);
  assert.deepEqual(accounts[1].data.detail.editionDailySpend, [{awemeId, marketing: 55, standard: 125}]);
});

for (const gainsLink of [false, true]) {
  test('手选户' + (gainsLink ? '后来获得同号关联' : '仅关联其他号') + '时不能把整户日报或无归属广告计入本场', t => {
    const {store, view, select, update, advance, now} = collection(t, [otherIdentity]);
    select(true, handPicked);
    advance(1_000);
    if (gainsLink) update(accountId, 'awemes', [{awemeId, name}]);
    update(accountId, 'rooms', [{...live, startedAt: now()}]);
    update(accountId, 'cost', 10_000);
    advance(30_000);
    update(accountId, 'cost', 16_000);
    update(accountId, 'detail', unclaimedDetail(now()));
    const liveView = view();
    assert.deepEqual(liveView.active, [accountId]);
    assert.equal(liveView.rooms[0].sessionSpendFen, null);
    const saved = store.detail(accountId);
    assert.deepEqual([...saved.standard, ...saved.marketing, ...saved.tasks, ...saved.materials], []);
  });
}

test('明确从手选切回官方单号关联需重新探测，恢复单号核算，解绑后停采', t => {
  const {store, view, select, update, advance, now} = collection(t, []);
  select(true, handPicked);
  advance(1_000);
  update(accountId, 'awemes', [{awemeId, name}]);
  const report = {...live, startedAt: now()};
  update(accountId, 'rooms', [report]);
  assert.deepEqual(view().active, [accountId]);
  select(true, {accountIds: [accountId], manualAccountIds: []});
  const changed = view();
  assert.deepEqual(changed.probes, [accountId]);
  assert.deepEqual(changed.active, []);
  assert.deepEqual(changed.rooms, []);
  update(accountId, 'rooms', [report]);
  update(accountId, 'cost', 10_000);
  advance(30_000);
  update(accountId, 'cost', 16_000);
  update(accountId, 'detail', unclaimedDetail(now()));
  assert.deepEqual(store.detail(accountId).standard.map(row => row.id), ['11']);
  assert.equal(view().rooms[0].sessionSpendFen, 6_000);
  update(accountId, 'awemes', []);
  const revoked = view();
  assert.deepEqual(revoked.active, []);
  assert.deepEqual(revoked.probes, []);
  assert.deepEqual(revoked.rooms, []);
  assert.equal(store.detail(accountId), null);
});

test('手选户暂停或移除立即停采，恢复后必须重新探测', t => {
  const {view, select, update, advance} = collection(t, []);
  function stop(selection, expected) {
    update(accountId, 'rooms', [live]);
    assert.deepEqual(view().active, [accountId]);
    advance(1_000);
    const saved = select(false, selection);
    assert.deepEqual(saved.entries, expected);
    const stopped = view();
    assert.deepEqual(stopped.probes, []);
    assert.deepEqual(stopped.active, []);
    assert.deepEqual(stopped.rooms, []);
    assert.equal(stopped.accounts[1].selectedAwemes.size, 0);
  }
  select(true, handPicked);
  stop(handPicked, [{awemeId, enabled: false, ...handPicked}]);
  select(true, handPicked);
  const resumed = view();
  assert.deepEqual(resumed.probes, [accountId]);
  assert.deepEqual(resumed.active, []);
  stop({accountIds: [], manualAccountIds: []}, []);
});

test('手选广告户被撤权后不再探测或采集，场次和投放明细同步移除', t => {
  const {store, view, select, update, advance, now} = collection(t, []);
  select(true, handPicked);
  update(accountId, 'rooms', [live]);
  update(accountId, 'detail', detail(now(), 100, 50));
  assert.deepEqual(view().active, [accountId]);
  assert.equal(store.detail(accountId).standard.length, 1);
  advance(1_000);
  store.directory([linked], now());
  const revoked = view();
  assert.deepEqual(revoked.active, []);
  assert.deepEqual(revoked.probes, []);
  assert.deepEqual(revoked.rooms, []);
  assert.equal(store.detail(accountId), null);
  assert.throws(() => select(true, handPicked), {status: 403});
});

test('同号并选的官方关联户失去关联后停止采集，手选户不替它补齐整场', t => {
  const {view, select, update, advance} = collection(t, []);
  select(true, {...handPicked, accountIds: ids});
  update(linked.accountId, 'rooms', [{...live, reportedSpendFen: 510}]);
  update(accountId, 'rooms', [{...live, reportedSpendFen: 130}]);
  const all = view();
  assert.deepEqual(all.active, ids);
  assert.equal(all.rooms[0].sessionSpendFen, 640);
  assert.equal(all.groups[0].incomplete, false);
  advance(1_000);
  update(linked.accountId, 'awemes', []);
  const remaining = view();
  assert.equal(remaining.accounts[0].selectedAwemes.size, 0);
  assert.deepEqual(remaining.active, [accountId]);
  assert.deepEqual(remaining.rooms[0].accountIds, [accountId]);
  assert.equal(remaining.rooms[0].sessionSpendFen, 130);
  assert.equal(remaining.groups[0].incomplete, true);
  assert.equal(remaining.groups[0].query, undefined);
});

test('手选回执失败时名册只提示受影响的广告户，另一主播照常核算，重新读齐后自动解除提示', async t => {
  const db = new DatabaseSync(':memory:');
  let at = startedAt + 30 * 60_000;
  const now = () => at;
  const sources = await startDemoSources({now, openedAt: startedAt, standalone: true});
  const store = createCenterStore(db);
  const selection = createSelection({db, now, changed: () => center.selectionChanged()});
  const roster = createRoster({db, now, orderNames: demoAnchorLabels});
  const center = createCenter({db, now, selection, roster, ocean: sources.ocean, orders: sources.orders});
  t.after(async () => {
    await center.close();
    await sources.close();
    db.close();
  });
  const allowedIds = demoAccounts.map(row => row.accountId);
  const summary = () => center.snapshot('admin', allowedIds);
  const issues = () => roster.dispatch({deviceId: 'admin', allowedIds, domain: 'roster', request: {action: 'list'}})
    .diagnostics.filter(item => item.code === 'rooms_incomplete');
  await center.tick();
  center.requestAwemeRefresh(allowedIds);
  for (let i = 0; i < 4 && summary().health.directory.awemes < allowedIds.length; i++) await center.tick();
  for (const id of [awemeId, other.awemeId]) {
    selection.dispatch({deviceId: 'admin', summary: summary(), authorize: () => center.health().directoryReady,
      request: {action: 'save', awemeId: id, accountIds: [linked.accountId], enabled: true, version: selection.version(),
        manualAccountIds: id === awemeId ? [] : [linked.accountId]}});
  }
  at += 5_000;
  await center.tick();
  const before = summary().rooms[0];
  assert.ok(before.orderCount > 0 && !before.partial);
  assert.deepEqual(issues(), []);
  const row = store.accounts().find(item => item.accountId === linked.accountId);
  row.data.rooms.failedManualAwemeIds = [other.awemeId];
  store.save(row, 0);
  assert.deepEqual(issues().map(item => [item.accountIds, item.roomIds]), [[[linked.accountId], []]]);
  assert.equal(summary().health.directory.retrying, 1);
  assert.deepEqual(summary().rooms[0], before);
  at += 30_000;
  await center.tick();
  assert.deepEqual(issues(), []);
  assert.equal(summary().health.directory.retrying, 0);
});
