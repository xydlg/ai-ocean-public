import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createCenter, retainLimit, updateAccount} from '../src/orgbravo/center.mjs';
import {roomSpend} from '../src/orgbravo/center-reports.mjs';
import {dueOrders, orderSamples, roomGroups, saveOrders, visibleRooms} from '../src/orgbravo/center-rooms.mjs';
import {createCenterSelection} from '../src/orgbravo/center-selection.mjs';
import {createCenterStore, freshMs} from '../src/orgbravo/center-store.mjs';
import {validatedCostBasis} from '../src/orgbravo/cost-basis.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';

const day = '2026-12-15', openedAt = Date.parse(day + 'T09:00:00+08:00');
const ids = demoAccounts.slice(0, 2).map(row => row.accountId);
const {host} = demoAccounts[0];

function select(selection, scope) {
  selection.dispatch({deviceId: 'admin', ...scope,
    request: {action: 'save', version: selection.version(), awemeId: host.awemeId, enabled: true, accountIds: ids}});
}

test('同一房间同户重复行只计一次，不同户各自实报同额仍计两笔消耗，实单只取一份', async t => {
  const at = openedAt + 600_000, now = () => at;
  const db = new DatabaseSync(':memory:');
  const store = createCenterStore(db);
  const demo = await startDemoSources({now, openedAt, standalone: true});
  t.after(async () => {
    db.close();
    await demo.close();
  });
  const selection = createSelection({db, now});
  const scope = createCenterSelection(selection, retainLimit);
  const directory = await demo.ocean.directory();
  store.directory(directory, openedAt);
  for (const row of store.accounts()) {
    updateAccount(store, row, 'awemes', await demo.ocean.awemes(row.accountId), at, day, true);
    store.save(row, 0);
  }
  const accounts = store.accounts().map(row => ({accountId: row.accountId, awemes: row.data.awemes.rows}));
  select(selection, {summary: {accounts, rooms: []}, authorize: () => store.verifiedAt() === openedAt});
  for (const row of scope.accounts(store.accounts(), at)) {
    if (!row.selectedAwemes.size) continue;
    const previous = row.data.rooms;
    const report = {...host, accountId: row.accountId, status: 'LIVING', startedAt: openedAt, endedAt: null,
      reportedSpendFen: 713};
    updateAccount(store, row, 'rooms', [report, {...report}], at, day, true);
    scope.updated(row, previous, at, day);
    assert.equal(row.data.rooms.rows.length, 1);
    store.save(row, 0);
  }
  const groups = () => roomGroups(scope.accounts(store.accounts(), at), at, demoAnchorLabels);
  const batch = dueOrders(groups(), at);
  assert.deepEqual(batch.map(group => group.query), [{name: host.name, from: openedAt, to: null}]);
  const samples = batch.map(group => orderSamples(group, at));
  const reply = await demo.orders(batch.map(group => group.query), undefined, samples.map(sample => sample.through));
  saveOrders(store, batch, reply, at, samples);
  const view = allowed => visibleRooms(store, groups(), new Set(allowed), demoAnchorLabels, at, true);
  const rooms = view(ids);
  assert.equal(rooms.length, 1);
  const [room] = rooms;
  assert.deepEqual(room.spendByAccount, ids.map(accountId => ({accountId, fen: 713, at})));
  assert.equal(room.sessionSpendFen, 1426);
  assert.equal(room.orderCount, 10);
  assert.deepEqual(validatedCostBasis(room, at),
    {firstAt: at, through: at, spendFen: 1426, orderCount: 10, unmatchedSpendFen: 0});
  const [limited] = view([ids[0]]);
  assert.equal(limited.sessionSpendFen, 713);
  assert.equal(limited.orderCount, null);
  assert.equal(limited.costBasis, null);
  assert.equal(validatedCostBasis({...room, spendByAccount: [room.spendByAccount[0], room.spendByAccount[0]]}, at), null);
});

async function openSelectedCenter(t, now, standalone) {
  const requests = [];
  const demo = await startDemoSources({now, openedAt, standalone,
    observe: (path, params) => requests.push({path, params})});
  const db = new DatabaseSync(':memory:');
  const selection = createSelection({db, now, changed: () => center.selectionChanged()});
  const roster = createRoster({db, now, orderNames: demoAnchorLabels});
  const center = createCenter({db, now, roster, ocean: demo.ocean, orders: demo.orders,
    orderNames: demoAnchorLabels, selection, roundBudgetMs: 5_000});
  let closing;
  const disconnect = () => closing ??= demo.close();
  t.after(async () => {
    await center.close();
    await disconnect();
    db.close();
  });
  const state = () => center.snapshot('admin', ids, 'summary');
  await center.tick();
  center.requestAwemeRefresh(ids);
  await center.tick();
  select(selection, {center, summary: state(), authorize: () => center.health().directoryReady});
  await center.tick();
  return {db, center, state, requests, disconnect};
}

test('概要和完整快照按授权与在播抖音号标记有正消耗的版本，独立处理缺报和过期', async t => {
  let at = openedAt + 600_000;
  const {db, center, state, requests} = await openSelectedCenter(t, () => at, true);
  const store = createCenterStore(db);
  const [shared, single] = store.accounts();
  const {awemeId} = host;
  const both = {marketing: [awemeId], standard: [awemeId]};
  const count = requests.length;
  function check(account, expected) {
    for (const scope of ['summary', account.accountId]) {
      const row = center.snapshot('admin', ids, scope).accounts.find(item => item.accountId === account.accountId);
      assert.deepEqual(row.spendEditions, expected, scope);
      assert.equal(row.detail === null, scope === 'summary');
    }
  }
  function save(account, detail) {
    updateAccount(store, account, 'detail', detail, at, day);
    store.save(account, 0);
  }
  assert.equal(shared.data.awemes.rows.length, 2);
  assert.equal(single.data.awemes.rows.length, 1);
  check(shared, both);
  check(single, both);
  const detail = store.detail(shared.accountId);
  const other = shared.data.awemes.rows.find(row => row.awemeId !== awemeId).awemeId;
  const project = detail.standard[0];
  const unit = detail.marketing[0];
  save(shared, {...detail, standard: [project, {...project, id: '111', projectId: '111'}]});
  check(shared, both);
  save(shared, {...detail, standard: [{...project, awemeId: other}], marketing: [{...unit, spendFen: 0}]});
  check(shared, undefined);
  save(shared, {...detail, standard: [{...project, awemeId: null}], marketing: [{...unit, spendFen: null}]});
  check(shared, undefined);
  const singleDetail = store.detail(single.accountId);
  save(single, {...singleDetail, standard: [{...singleDetail.standard[0], awemeId: null}]});
  check(single, both);
  save(shared, {...detail, partial: true, issues: ['materialsMarketing', 'tasksList']});
  check(shared, both);
  save(shared, {...detail, partial: true, issues: ['standardOwner']});
  check(shared, {marketing: [awemeId], standard: []});
  assert.deepEqual(state().accounts[0].editionDailySpend, [{awemeId, marketing: unit.spendFen, standard: null}]);
  save(shared, {...detail, partial: true, issues: ['marketingReport']});
  check(shared, {marketing: [], standard: [awemeId]});
  save(shared, {...detail, partial: true, issues: ['unknown']});
  check(shared, undefined);
  save(shared, {...detail, settingsAt: at - freshMs + 1});
  check(shared, both);
  at++;
  check(shared, undefined);
  assert.equal(state().accounts[0].editionDailySpend, undefined);
  assert.ok(state().accounts.every(row => row.detailOmitted));
  assert.equal(requests.length, count);
});

test('同号多户按版本回传日报和场次增量，多号户仅包含选中在播号，概要与单户明细一致', async t => {
  let at = openedAt + 1000;
  const {center, state, requests} = await openSelectedCenter(t, () => at, true);
  const {awemeId} = host;
  assert.deepEqual(state().accounts[0].editionDailySpend, [{awemeId, marketing: 0, standard: 0}]);
  at += 120_000;
  center.refresh('admin', ids, ids);
  await center.tick();
  const before = requests.length;
  const {rooms: [room], accounts} = state();
  const expected = ids.map((accountId, index) => {
    const {fen} = room.spendByAccount[index];
    const standard = Math.floor(fen * 0.63), marketing = fen - standard;
    assert.ok(marketing > 0 && standard > 0);
    assert.deepEqual(accounts[index].editionDailySpend, [{awemeId, marketing, standard}]);
    const full = center.snapshot('admin', [accountId], accountId);
    assert.deepEqual(full.accounts[0].editionDailySpend, accounts[index].editionDailySpend);
    assert.deepEqual(full.rooms[0].editionSpendByAccount, [{accountId, marketing, standard}]);
    return {accountId, marketing, standard};
  });
  assert.deepEqual(room.editionSpendByAccount, expected);
  assert.ok(accounts[0].costFen > room.spendByAccount[0].fen);
  assert.equal(requests.length, before);
});

function editionSeries(t, startedAt) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db), [accountId] = ids;
  store.directory([{accountId, name: null}], startedAt - 60_000);
  const [account] = store.accounts();
  const {awemeId} = host;
  updateAccount(store, account, 'awemes', [{awemeId}, {awemeId: 'other'}], startedAt - 60_000, beijingDay(startedAt));
  return (offset, marketing, standard, reportedSpendFen) => {
    const at = startedAt + offset, date = beijingDay(at);
    if (offset >= 0) updateAccount(store, account, 'rooms', [
      {...host, accountId, startedAt, status: 'LIVING', endedAt: null, reportedSpendFen},
    ], at, date);
    updateAccount(store, account, 'detail', {
      marketing: [{id: '123', projectId: '456', awemeId, spendFen: marketing}],
      standard: [{id: '789', projectId: '789', awemeId, spendFen: standard},
        {id: '987', projectId: '987', awemeId: 'other', spendFen: 99999 + offset}],
      tasks: [], materials: [], partial: false,
    }, at, date);
    store.save(account, 0);
    const groups = roomGroups(store.accounts(), at, demoAnchorLabels);
    const [room] = visibleRooms(store, groups, new Set([accountId]), demoAnchorLabels, at, false);
    if (offset >= 0) assert.deepEqual(room.spendByAccount, [{accountId, fen: reportedSpendFen, at}]);
    return room?.editionSpendByAccount;
  };
}

test('两版日报分别保峰，合计吻合后继续拆分，缺报、断采和合计不符时拒绝拆分', t => {
  const read = editionSeries(t, openedAt);
  read(-10_000, 200, 700);
  read(10_000, 200, 700, 0);
  assert.deepEqual(read(60_000, 210, 720, 30), [{accountId: ids[0], marketing: 10, standard: 20}]);
  assert.equal(read(90_000, 220, 730, 51), undefined);
  assert.equal(read(120_000, 219, 750, 69), undefined);
  assert.deepEqual(read(150_000, 210, 750, 70), [{accountId: ids[0], marketing: 20, standard: 50}]);
  assert.deepEqual(read(180_000, 230, 760, 90), [{accountId: ids[0], marketing: 30, standard: 60}]);
  const missed = editionSeries(t, openedAt);
  missed(0, 0, 0, 0);
  missed(30_000, 10, null, 20);
  assert.equal(missed(60_000, 20, 40, 60), undefined);
  const late = editionSeries(t, openedAt);
  assert.equal(late(90_000, 30, 40, 70), undefined);
  const gap = editionSeries(t, openedAt);
  gap(0, 0, 0, 0);
  assert.equal(gap(freshMs + 1, 50, 80, 130), undefined);
});

test('跨北京午夜分段计算两版消耗，次日累计重新从零开始', t => {
  const read = editionSeries(t, Date.parse(day + 'T23:58:00+08:00'));
  read(0, 110, 220, 0);
  read(110_000, 115, 255, 40);
  assert.deepEqual(read(160_000, 35, 20, 95), [{accountId: ids[0], marketing: 40, standard: 55}]);
});

test('全量采集忽略无广告且无场次的授权号，授权变化后不能跨授权沿用场次基线', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db), [accountId] = ids;
  store.directory([{accountId, name: null}], openedAt);
  const [account] = store.accounts();
  const {awemeId} = host;
  const authorized = [{awemeId}, ...Array.from({length: 1000}, (_, i) => ({awemeId: 'other' + i}))];
  function observe(offset, owners, fen) {
    const at = openedAt + offset;
    updateAccount(store, account, 'awemes', owners, at, day);
    updateAccount(store, account, 'rooms', [{...host, accountId, startedAt: openedAt, status: 'LIVING',
      endedAt: null, reportedSpendFen: fen}], at, day);
    updateAccount(store, account, 'detail', {marketing: [], standard: [
      {id: '789', projectId: '789', awemeId, spendFen: fen},
    ], partial: false, tasks: [], materials: []}, at, day);
    store.save(account, 0);
    assert.deepEqual(store.data(accountId).detail.editionDailySpend, [{awemeId, marketing: 0, standard: fen}]);
    const groups = roomGroups(store.accounts(), at, demoAnchorLabels);
    return visibleRooms(store, groups, new Set([accountId]), demoAnchorLabels, at, false)[0].editionSpendByAccount;
  }
  observe(0, authorized, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM td_center_point WHERE instr(scope, ' ') > 0").get().n, 2);
  assert.deepEqual(observe(60_000, authorized, 30), [{accountId, marketing: 0, standard: 30}]);
  assert.equal(observe(120_000, [{awemeId}], 50), undefined);
});

test('中途开始采集时只有当日日报首笔读数，缺少本场实报不能按日累计或零分核算', async t => {
  const at = openedAt + 600_000;
  const {state} = await openSelectedCenter(t, () => at, false);
  const {accounts, rooms} = state();
  assert.deepEqual(accounts.map(row => row.costFen), [94_540, 45_330]);
  assert.deepEqual(rooms.map(row => [row.status, row.sessionSpendFen, row.orderCount]), [['LIVING', null, 13]]);
  assert.equal(rooms[0].partial, true);
  assert.deepEqual(rooms[0].spendByAccount, []);
  assert.equal(rooms[0].costBasis, null);
});

test('多号户在播中解绑其他号，缺少场次实报时只延续本号可核实的增量，新场恢复单号差分', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db), [accountId] = ids, {awemeId} = host;
  let at = openedAt - 60_000;
  store.directory([{accountId, name: null}], at);
  const selection = createSelection({db, now: () => at});
  const scope = createCenterSelection(selection, retainLimit);
  function authorize(handles) {
    const [row] = store.accounts();
    updateAccount(store, row, 'awemes', handles.map(awemeId => ({awemeId})), at, day);
    store.save(row, 0);
  }
  authorize([awemeId, 'other']);
  const accounts = [{accountId, awemes: store.data(accountId).awemes.rows}];
  selection.dispatch({deviceId: 'admin', summary: {accounts, rooms: []}, authorize: () => store.exists(accountId),
    request: {action: 'save', version: 0, awemeId, enabled: true, accountIds: [accountId]}});
  function sample(offset, total, own, reportedSpendFen, startedAt) {
    at = openedAt + offset;
    const [row] = scope.accounts(store.accounts(), at), previous = row.data.rooms;
    const roomId = startedAt === openedAt ? host.roomId : '999';
    updateAccount(store, row, 'rooms', [{...host, roomId, startedAt, endedAt: null, status: 'LIVING', reportedSpendFen}], at, day, true);
    scope.updated(row, previous, at, day);
    updateAccount(store, row, 'cost', total, at, day);
    const standard = own === null ? [] : [{id: '123', projectId: '123', awemeId, spendFen: own,
      enabled: true, shows: 10, clicks: 1, paid: 0}];
    updateAccount(store, row, 'detail', {standard, marketing: [], tasks: [], materials: [], partial: false,
      settingsAt: at, materialsAt: at, issues: []}, at, day);
    store.save(row, 0);
    const groups = roomGroups(scope.accounts(store.snapshotAccounts(), at), at, demoAnchorLabels);
    return visibleRooms(store, groups, new Set([accountId]), demoAnchorLabels, at, true)[0];
  }
  assert.equal(sample(0, 0, 0, undefined, openedAt).sessionSpendFen, 0);
  assert.equal(sample(60_000, 10_000, 100, undefined, openedAt).sessionSpendFen, 100);
  at = openedAt + 120_000;
  authorize([awemeId]);
  assert.equal(sample(120_000, 10_000, 100, undefined, openedAt).sessionSpendFen, 100);
  authorize([awemeId]);
  assert.equal(sample(180_000, 15_000, 160, undefined, openedAt).sessionSpendFen, 160);
  const missing = sample(240_000, 15_200, null, undefined, openedAt);
  assert.equal(missing.sessionSpendFen, 160);
  assert.equal(missing.partial, true);
  assert.equal(missing.costBasis, null);
  assert.deepEqual(roomSpend(store, scope.accounts(store.accounts(), at)[0], missing, at), {fen: 160, partial: true});
  assert.equal(sample(300_000, 15_400, 290, 275, openedAt).sessionSpendFen, 275);
  const next = openedAt + 360_000;
  assert.equal(sample(360_000, 15_400, 290, undefined, next).sessionSpendFen, 0);
  assert.equal(sample(420_000, 15_480, 300, undefined, next).sessionSpendFen, 80);
});

test('旧库中途从多号变单号，缺少本号明细与官方金额时不认领整户日报', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db), [accountId] = ids, {awemeId} = host;
  store.directory([{accountId, name: null}], openedAt);
  const [row] = store.accounts();
  const changedAt = openedAt + 60_000;
  updateAccount(store, row, 'awemes', [{awemeId}, {awemeId: 'other'}], openedAt, day);
  updateAccount(store, row, 'cost', 0, openedAt, day);
  updateAccount(store, row, 'awemes', [{awemeId}], changedAt, day);
  delete row.data.awemes.scopeChangedAt;
  store.save(row, 0);
  for (const at of [changedAt, changedAt + 60_000]) {
    const [current] = store.accounts();
    if (at > changedAt) updateAccount(store, current, 'awemes', [{awemeId}], at, day);
    updateAccount(store, current, 'rooms', [{...host, startedAt: openedAt, endedAt: null, status: 'LIVING'}], at, day);
    updateAccount(store, current, 'cost', at - openedAt, at, day);
    store.save(current, 0);
    const groups = roomGroups(store.snapshotAccounts(), at, demoAnchorLabels);
    const [room] = visibleRooms(store, groups, new Set([accountId]), demoAnchorLabels, at, true);
    assert.equal(room.sessionSpendFen, null);
    assert.equal(room.partial, true);
    assert.deepEqual(room.spendByAccount, []);
  }
});

test('零消耗开播按户复核，整户日报含其他号消耗时只取本房实报，场次服务离线后不结场', async t => {
  let at = openedAt + 1_000;
  const {db, center, state, requests, disconnect} = await openSelectedCenter(t, () => at, true);
  const initial = state();
  assert.ok(initial.accounts[0].costFen > 0);
  assert.deepEqual(initial.accounts.map(row => row.collectionStatus), ['live', 'live']);
  assert.deepEqual(initial.rooms.map(row => [row.status, row.sessionSpendFen, row.orderCount]), [['LIVING', 0, 0]]);
  assert.deepEqual(initial.rooms[0].spendByAccount, ids.map(accountId => ({accountId, fen: 0, at})));
  for (const accountId of ids) {
    const paths = requests.filter(row => row.params.advertiser_id === accountId).map(row => row.path);
    assert.ok(paths.indexOf(oceanPaths.rooms) >= 0 && paths.indexOf(oceanPaths.standard) > paths.indexOf(oceanPaths.rooms));
  }
  at = openedAt + 600_000;
  await center.tick();
  const current = state();
  const [room] = current.rooms;
  assert.deepEqual(room.spendByAccount.map(row => row.fen), [15_868, 8_517]);
  assert.equal(room.sessionSpendFen, 24_385);
  assert.ok(current.accounts.reduce((sum, row) => sum + row.costFen, 0) > room.sessionSpendFen);
  assert.equal(room.orderCount, 10);
  assert.equal(validatedCostBasis(room, at).spendFen, 24_385);
  await disconnect();
  at += 20_000;
  await center.tick();
  assert.equal(state().rooms[0].observedAt, room.observedAt);
  at += 12_000;
  await center.tick();
  const failed = state();
  assert.deepEqual(failed.rooms, []);
  assert.equal(failed.health.directoryReady, true);
  assert.deepEqual(failed.accounts.map(row => [row.collectionStatus, row.costFen]), [['waiting', null], ['waiting', null]]);
  assert.equal(failed.health.directory.retrying, ids.length);
  assert.equal(db.prepare('SELECT count(*) AS n FROM td_settlement').get().n, 0);
  assert.deepEqual(requests.filter(row => row.path === 'demo-orders').map(row => row.params),
    Array.from({length: 2}, () => [{name: host.name, from: openedAt, to: null}]));
});
