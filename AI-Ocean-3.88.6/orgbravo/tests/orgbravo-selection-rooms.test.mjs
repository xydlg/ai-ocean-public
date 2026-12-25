import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay, beijingMidnight} from '../src/simple/today-live-rooms-time.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createCenter, retainLimit, updateAccount} from '../src/orgbravo/center.mjs';
import {createCenterSelection, selectedProbes} from '../src/orgbravo/center-selection.mjs';
import {createCenterStore, freshMs} from '../src/orgbravo/center-store.mjs';
import {detailRows, recent, recordDetail, roomSpend, selectedDetail} from '../src/orgbravo/center-reports.mjs';
import {createSnapshotGroups, dueOrders, orderSamples, roomGroups, roomRows, saveOrders,
  visibleRooms} from '../src/orgbravo/center-rooms.mjs';
import {createMaintenance} from '../src/orgbravo/maintenance.mjs';
import {selectRoomWindow} from '../src/orgbravo/ocean-live.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';
import {createPendingClosure} from '../src/orgbravo/settlement.mjs';

const day = '2026-12-14', at = Date.parse(day + 'T12:00:00+08:00'), startedAt = at - 30_000;
const names = {A: '甲主播', B: '乙主播'};
const source = {day, at, checkedAt: at};
const live = {roomId: '7101', anchorId: '7201', awemeId: 'A', status: 'LIVING', startedAt, endedAt: null};
const other = {...live, roomId: '7102', awemeId: 'B', anchorId: '7202'};

function dataset(t, size) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ids = Array.from({length: size}, (_, i) => String(9200000000000000001n + BigInt(i)));
  const store = createCenterStore(db);
  store.directory(ids.map(accountId => ({accountId, name: null})), startedAt);
  const accounts = store.accounts();
  store.atomic(() => {
    for (const [index, row] of accounts.entries()) {
      row.data.awemes = {...source, rows: Object.entries(names).map(([awemeId, name]) => ({awemeId, name}))};
      row.data.rooms = {...source, rows: roomRows([{...live, reportedSpendFen: index + 1}], row, at)};
      store.save(row, 0);
    }
  });
  return {db, store, ids, accounts};
}

function scoped(accounts, pairs) {
  const requestedAccountsByAweme = new Map(Object.entries(pairs).map(([id, ids]) => [id, new Set(ids)]));
  return accounts.map(account => {
    const requestedAwemes = new Set(Object.keys(pairs).filter(id => pairs[id].includes(account.accountId)));
    const selectedAwemes = new Set(account.data.awemes.rows.map(row => row.awemeId).filter(id => requestedAwemes.has(id)));
    return {...account, requestedAccountsByAweme, requestedAwemes, selectedAwemes};
  });
}

function settle(store, group, count) {
  const reply = {asOf: at, partial: false, refreshAt: at + 80_000,
    rows: [{...group.query, count, partial: false, basis: {count, through: at}}]};
  assert.equal(saveOrders(store, [group], reply, at, [orderSamples(group, at)]), true);
}

async function selectedStore(t, initial, handles = [live.awemeId]) {
  const path = await mkdtemp(join(tmpdir(), 'td-room-restart-'));
  const ids = ['9200000000000000011', '9200000000000000012'];
  let db, store, selection, scope, roster, archive, time = initial;
  t.after(async () => {
    db?.close();
    await rm(path, {recursive: true, force: true});
  });
  function open() {
    db?.close();
    db = new DatabaseSync(join(path, 'center.sqlite'));
    const options = {db, now: () => time, orderNames: names};
    store = createCenterStore(db);
    selection = createSelection(options);
    roster = createRoster(options);
    scope = createCenterSelection(selection, retainLimit, createPendingClosure(db, roster.orderBinding));
    archive = createSessionArchive({...options, orderBinding: roster.orderBinding});
  }
  function select(accountIds, awemeId = handles[0]) {
    const accounts = store.accounts().map(row => ({accountId: row.accountId, awemes: row.data.awemes.rows}));
    selection.dispatch({deviceId: 'admin', summary: {accounts, rooms: []},
      authorize: () => recent(store.verifiedAt(), time, freshMs), request: {action: 'save', awemeId,
        version: selection.version(), enabled: !!accountIds.length, accountIds}});
  }
  function read(stamp, inputs, savedOnly = false) {
    time = stamp;
    const date = beijingDay(time);
    store.directory(ids.map(accountId => ({accountId, name: null})), time);
    for (const [i, reports] of inputs.entries()) {
      if (!reports) continue;
      const row = scope.project(store.accounts()[i], time, date);
      const previous = row.data.rooms;
      updateAccount(store, row, 'rooms', selectRoomWindow(reports, date), time, date, true);
      scope.updated(row, previous, time, date);
      store.save(row, 0);
    }
    if (savedOnly) return {store, db};
    const accounts = scope.accounts(store.accounts(), time);
    const groups = roomGroups(accounts, time, names, roster.orderBinding);
    roster.capture(accounts, groups, time);
    const rooms = visibleRooms(store, groups, new Set(ids), names, time, true);
    return {accounts, groups, rooms, due: roster.due(time, scope.requested()), store, db, archive};
  }
  open();
  store.directory(ids.map(accountId => ({accountId, name: null})), initial);
  for (const row of store.accounts()) {
    const awemes = handles.map(awemeId => ({awemeId, name: names[awemeId]}));
    updateAccount(store, row, 'awemes', awemes, initial, beijingDay(initial), true);
    store.save(row, 0);
  }
  select(ids);
  return {open, select, read, ids};
}

test('同户增删其他抖音号后重新探测，原号缺场、重启仍按原房分户峰值核对消耗', async t => {
  const f = await selectedStore(t, at, ['B', 'A']);
  const reports = fen => [fen, 300].map(reportedSpendFen => [{...other, reportedSpendFen}]);
  const initial = f.read(at, reports(1500));
  settle(initial.store, initial.groups[0], 5);
  f.select([f.ids[0]], 'A');
  const pending = f.read(at + 1, []);
  assert.equal(pending.accounts[0].roomsVerified, false);
  assert.equal(pending.accounts[0].liveAwemes.size, 0);
  assert.equal(pending.rooms[0].costBasis, null);
  const low = f.read(at + 10_000, reports(500));
  assert.equal(low.rooms[0].sessionSpendFen, 1800);
  assert.equal(Object.hasOwn(low.rooms[0], 'reportRegressed'), false);
  assert.equal(low.rooms[0].ordersAt, null);
  assert.equal(low.rooms[0].costBasis, null);
  assert.equal(orderSamples(low.groups[0], at + 10_000).spendFen, 1800);
  f.read(at + 20_000, [[], []]);
  f.select([], 'A');
  f.open();
  const below = f.read(at + 30_000, reports(1499));
  assert.equal(Object.hasOwn(below.rooms[0], 'reportRegressed'), false);
  assert.equal(orderSamples(below.groups[0], at + 30_000).spendFen, 1800);
  assert.equal(below.rooms[0].costBasis, null);
  const restored = f.read(at + 40_000, reports(1500));
  assert.equal(orderSamples(restored.groups[0], at + 40_000).spendFen, 1800);
});

for (const shrink of [false, true]) {
  test('同毫秒' + (shrink ? '缩户' : '取消') + '后选回原广告户，只清除改选号的历史峰值', async t => {
    const f = await selectedStore(t, at, ['B', 'A']);
    f.select(f.ids, 'A');
    const reports = reportedSpendFen => f.ids.map(() => [{...live, reportedSpendFen}, {...other, reportedSpendFen}]);
    f.read(at, reports(1500));
    f.select(shrink ? f.ids.slice(0, 1) : [], 'B');
    f.select(f.ids, 'B');
    f.open();
    assert.deepEqual(f.read(at + 1, []).rooms, []);
    const {rooms} = f.read(at + 10_000, reports(500));
    for (const [id, expected] of [['B', 500], ['A', 1500]]) {
      const room = rooms.find(row => row.awemeId === id);
      assert.equal(Object.hasOwn(room, 'reportRegressed'), false);
      assert.deepEqual(room.spendByAccount, f.ids.map(accountId => ({accountId, fen: expected, at: at + 10_000})));
      assert.equal(room.sessionSpendFen, expected * 2);
    }
  });
}

test('重启后同号旧场和空回执均不能清除原房分户峰值，重新选择后不认领原峰值', async t => {
  const f = await selectedStore(t, at);
  const reports = (a, b) => [a, b].map(reportedSpendFen => [{...live, reportedSpendFen}]);
  const initial = f.read(at, reports(500, 300));
  settle(initial.store, initial.groups[0], 5);
  f.open();
  assert.deepEqual(f.read(at + 1, []).rooms, []);
  const prior = {...live, roomId: '7010', startedAt: startedAt - 60_000, endedAt: startedAt - 1,
    status: 'END', reportedSpendFen: 10};
  const gap = f.read(at + 10_000, [[prior], []]);
  assert.deepEqual(gap.rooms.map(row => row.roomId), [prior.roomId]);
  assert.ok(gap.accounts.every(row => !row.liveAwemes.size));
  f.open();
  const missing = f.read(at + freshMs + 10_000, [[], []]);
  assert.ok(missing.accounts.every(row => !row.liveAwemes.size));
  const lower = f.read(at + freshMs + 30_000, reports(499, 310));
  const room = lower.rooms.find(row => row.roomId === live.roomId);
  assert.equal(room.sessionSpendFen, 810);
  assert.equal(Object.hasOwn(room, 'reportRegressed'), false);
  assert.equal(room.ordersAt, null);
  assert.equal(room.costBasis, null);
  const sample = orderSamples(lower.groups.find(group => group.room.roomId === live.roomId), room.observedAt);
  assert.deepEqual(sample.rows, f.ids.map((accountId, i) => ({accountId, fen: i ? 310 : 500, at: room.observedAt})));
  const restored = f.read(at + freshMs + 60_000, reports(500, 310));
  const group = restored.groups.find(group => group.room.roomId === live.roomId);
  assert.equal(orderSamples(group, group.room.observedAt).spendFen, 810);
  f.select([f.ids[0]]);
  f.open();
  const changed = f.read(at + freshMs + 80_000, [[{...live, reportedSpendFen: 1}], null]);
  assert.equal(changed.rooms[0].reportRegressed, undefined);
  assert.equal(changed.rooms[0].sessionSpendFen, 1);
  assert.deepEqual(changed.rooms[0].accountIds, [f.ids[0]]);
});

test('北京换日只登记重新读到的昨日原房下播，分户跨轮补齐并核对峰值，停采后不派发', async t => {
  const midnight = beijingMidnight(day), before = midnight - 20_000, after = midnight + 5_000;
  const f = await selectedStore(t, before);
  const prior = {...live, startedAt: before - 60_000};
  const closed = {...prior, status: 'END', endedAt: midnight - 1_000, reportedSpendFen: 499};
  const unrelated = {...closed, roomId: '7801'};
  const reports = selectRoomWindow([closed, unrelated], day);
  assert.deepEqual(reports, []);
  assert.equal(JSON.stringify(reports), '[]');
  f.read(before, [[{...prior, reportedSpendFen: 500}], [{...prior, reportedSpendFen: 110}]]);
  f.open();
  const empty = f.read(after, [[unrelated, {...closed, startedAt: prior.startedAt - 1}], null]);
  assert.equal(empty.db.prepare('SELECT count(*) AS n FROM td_settlement').get().n, 0);
  assert.deepEqual(empty.rooms, []);
  const first = f.read(after + 60_000, [[closed], null]);
  assert.equal(first.due, null);
  assert.deepEqual(first.rooms, []);
  const probe = selectedProbes(first.accounts, after + 60_000, day, 60_000, 20_000);
  assert.equal(probe(first.accounts[1]), true);
  assert.equal(probe(first.accounts[0]), false);
  f.read(after + 120_000, [[], null]);
  f.open();
  const last = f.read(after + 180_000, [null, [{...closed, reportedSpendFen: undefined}]]);
  assert.deepEqual(last.rooms, []);
  assert.deepEqual(last.due.accountIds, f.ids);
  assert.equal(last.due.roomId, prior.roomId);
  assert.equal(last.due.endedAt, closed.endedAt);
  assert.equal(last.due.status, 'pending');
  assert.equal(last.due.sessionSpendFen, null);
  assert.equal(last.due.orderCount, null);
  assert.equal(last.db.prepare('SELECT count(*) AS n FROM td_session_archive').get().n, 0);
  assert.deepEqual(last.db.prepare('SELECT peakFen FROM td_settlement_report ORDER BY accountId').all()
    .map(row => row.peakFen), [500, 110]);
  f.select([]);
  assert.equal(f.read(after + 180_001, []).due, null);
});

const midnight = beijingMidnight(day), before = midnight - 20_000, after = midnight + 5_000;
const previousRoom = {...live, startedAt: before - 60_000};
const opening = [500, 110].map(reportedSpendFen => [{...previousRoom, reportedSpendFen}]);
const ending = (endedAt, reportedSpendFen) => [{...previousRoom, status: 'END', endedAt, reportedSpendFen}];
const settlementIds = db => JSON.parse(db.prepare('SELECT accountIds FROM td_settlement').get().accountIds);
const reportPeaks = db => db.prepare('SELECT peakFen FROM td_settlement_report ORDER BY accountId').all().map(row => row.peakFen);

test('首次接到零点下播后重启并漏报，保留原号唯一的下播窗口，不恢复实时回执', async t => {
  const f = await selectedStore(t, after, ['A', 'B']);
  const previous = {...ending(previousRoom.startedAt, 300)[0], roomId: '7100', startedAt: previousRoom.startedAt - 60_000};
  f.read(after, [[previous, ...ending(midnight, 510)], ending(midnight, 120)]);
  f.select([f.ids[0]], 'B');
  f.open();
  const missing = f.read(after + 10_000, [[], []]);
  assert.deepEqual(missing.rooms, []);
  const windows = missing.accounts.map(row => row.data.rooms.priorReports.map(report =>
    [report.roomId, report.name, report.startedAt, report.endedAt, report.peak]));
  assert.deepEqual(windows, [510, 120].map(peak => [[previousRoom.roomId, names.A, previousRoom.startedAt, midnight, peak]]));
  assert.deepEqual(missing.accounts[0].data.rooms.orderWindows.map(room => room.roomId), [previous.roomId]);
  assert.ok(missing.accounts.every(row => !row.liveAwemes.size));
  f.select([]);
  f.select(f.ids);
  const restarted = f.read(after + 20_000, []);
  assert.ok(restarted.accounts.every(row => !row.data.rooms.priorReports && !row.data.rooms.orderWindows?.length));
});

for (const [endedAt, firstAt] of [[midnight, after], [midnight - 5_000, midnight - 2_000]]) {
  test('原选两户的下播回执分批到达，' + (endedAt === midnight ? '零点整下播' : '跨零点重启') + '后仅在同场到齐时补查', async t => {
    const f = await selectedStore(t, before);
    f.read(before, opening);
    if (firstAt > midnight) f.open();
    const first = f.read(firstAt, [ending(endedAt, 510), firstAt > midnight ? null : []]);
    assert.equal(first.due, null);
    assert.deepEqual(settlementIds(first.db), f.ids);
    assert.deepEqual(reportPeaks(first.db), [510]);
    if (firstAt > midnight) {
      const probe = selectedProbes(first.accounts, firstAt, day, 60_000, 20_000);
      assert.deepEqual(first.accounts.map(probe), [false, true]);
    } else f.open();
    const both = f.read(after + 10_000, [[], ending(endedAt, 120)]);
    assert.deepEqual(both.due.accountIds, f.ids);
    assert.equal(both.due.endedAt, endedAt);
    assert.deepEqual(reportPeaks(both.db), [510, 120]);
    assert.deepEqual(both.rooms, []);
  });
}

test('原选户中只收到一户下播，其他户终值冲突或改选缩户后重启都不得自动补查', async t => {
  const f = await selectedStore(t, before);
  f.read(before, opening);
  f.open();
  const first = f.read(after, [ending(midnight - 1_000, 510), null]);
  assert.equal(first.due, null);
  const mismatch = f.read(after + 200, [[], ending(midnight - 2_000, 120)]);
  assert.equal(mismatch.due, null);
  assert.deepEqual(reportPeaks(mismatch.db), [510]);
  f.select([f.ids[0]]);
  f.open();
  const shrunk = f.read(after + 10_000, []);
  assert.equal(shrunk.due, null);
  assert.deepEqual(settlementIds(shrunk.db), f.ids);
  assert.deepEqual(reportPeaks(shrunk.db), [510]);
});

test('北京时间末秒按秒核对下播，早于最后确认在播的其他秒不参与自动补查', async t => {
  const f = await selectedStore(t, before);
  f.read(midnight - 900, opening);
  f.open();
  const receipts = endedAt => [ending(endedAt, 510), ending(endedAt, 130)];
  const older = f.read(after, receipts(midnight - 2_000));
  assert.equal(older.due, null);
  assert.deepEqual(reportPeaks(older.db), []);
  const same = f.read(after + 1_000, receipts(midnight - 1_000));
  assert.deepEqual(same.due.accountIds, f.ids);
  assert.equal(same.due.endedAt, midnight - 1_000);
});

test('下播回执重复时逐户保留峰值，拒绝与峰值不符的归档，核实后重启不重派', async t => {
  const f = await selectedStore(t, before);
  f.read(before, opening);
  f.open();
  const endedAt = midnight - 1_000;
  assert.equal(f.read(after, [ending(endedAt, 510), null]).due, null);
  f.read(after + 120_000, [ending(endedAt, 760), null], true);
  f.open();
  const stamp = after + 240_000;
  const last = f.read(stamp, [ending(endedAt, 540), ending(endedAt, 130)]);
  assert.deepEqual(last.due.accountIds, f.ids);
  assert.deepEqual(reportPeaks(last.db), [760, 130]);
  function record(fen) {
    const spend = fen + 130;
    const room = {...previousRoom, status: 'END', endedAt, observedAt: stamp, ordersAt: stamp,
      accountIds: f.ids, sessionSpendFen: spend, orderCount: 2, partial: false,
      spendByAccount: f.ids.map((accountId, i) => ({accountId, fen: i ? 130 : fen, at: stamp})),
      costBasis: {firstAt: endedAt, through: endedAt, spendFen: spend, orderCount: 2, unmatchedSpendFen: 0}};
    last.archive.record({company: 'orgbravo', version: '2.0', asOf: stamp, rooms: [room],
      accounts: last.accounts.map(({accountId, data}) => ({accountId, awemes: data.awemes.rows})),
      health: {directoryReady: true, directoryAt: stamp, ordersEnabled: true, directory: {accounts: 2, rooms: 2, awemes: 2}}});
  }
  record(540);
  assert.equal(last.db.prepare('SELECT count(*) AS n FROM td_session_archive').get().n, 0);
  record(760);
  const seal = last.db.prepare('SELECT seal FROM td_session_archive WHERE active=1').get().seal;
  f.open();
  const final = f.read(stamp + 1_000, [ending(endedAt, 540), ending(endedAt, 130)]);
  assert.equal(final.due, null);
  assert.equal(final.db.prepare("SELECT seal FROM td_settlement WHERE status='verified'").get().seal, seal);
  assert.deepEqual(reportPeaks(final.db), [760, 130]);
  const revised = f.read(stamp + 90_000, [ending(endedAt, 780), null]);
  assert.equal(revised.due.status, 'pending');
  assert.equal(revised.due.seal, seal);
  assert.deepEqual(reportPeaks(revised.db), [780, 130]);
  f.open();
  const repeated = f.read(stamp + 100_000, [ending(endedAt, 780), null]);
  assert.equal(repeated.due.nextAt, revised.due.nextAt);
  assert.equal(repeated.db.prepare('SELECT count(*) AS n FROM td_session_archive WHERE active=1').get().n, 1);
  assert.deepEqual(repeated.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(repeated.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

for (const changed of [false, true]) {
  test('前夜已写入下播但未结算，跨日重启' + (changed ? '改选后不沿用缺额证据' : '原选户可按原场补齐'), async t => {
    const f = await selectedStore(t, before);
    f.read(before, opening);
    f.read(before + 6_000, [[], []]);
    const end = midnight - 5_000;
    const saved = f.read(midnight - 2_000, [ending(end), ending(end)], true);
    assert.equal(saved.db.prepare('SELECT count(*) AS n FROM td_settlement').get().n, 0);
    f.open();
    assert.equal(f.read(after, []).due, null);
    if (changed) f.select([f.ids[0]]);
    f.open();
    const last = f.read(after + 1_000, [ending(end, 510), changed ? null : ending(end, 120)]);
    assert.deepEqual(last.due?.accountIds ?? null, changed ? null : f.ids);
    assert.deepEqual(reportPeaks(last.db), changed ? [] : [510, 120]);
  });
}

test('同日撤户后重新授权，原场下播消耗回退按已保存的分户峰值重新核单', async t => {
  const f = await selectedStore(t, before);
  const end = midnight + 400_000;
  const receipts = fen => [ending(end, fen), ending(end, 120)];
  f.read(midnight + 300_000, opening);
  const {store} = f.read(end + 15_000, receipts(510));
  store.directory([{accountId: f.ids[1], name: null}], end + 80_000);
  store.directory(f.ids.map(accountId => ({accountId, name: null})), end + 140_000);
  const [a] = store.accounts();
  updateAccount(store, a, 'awemes', [{awemeId: live.awemeId, name: names.A}], end + 145_000, day, true);
  store.save(a, 0);
  f.open();
  const low = f.read(end + 200_000, receipts(150));
  assert.deepEqual(reportPeaks(low.db), [510, 120]);
  assert.deepEqual(low.groups[0].query, {name: names.A, from: previousRoom.startedAt, to: end});
  assert.equal(Object.hasOwn(low.rooms[0], 'reportRegressed'), false);
  assert.equal(low.rooms[0].sessionSpendFen, 630);
  assert.equal(orderSamples(low.groups[0], end + 200_000).spendFen, 630);
  assert.equal(low.rooms[0].costBasis, null);
  const restored = f.read(end + 325_000, receipts(510));
  assert.equal(orderSamples(restored.groups[0], end + 325_000).spendFen, 630);
});

test('同日下播补齐未知开播时间且扩户获得完整回执，次日复查保留新增户零值和原户高报', async t => {
  const f = await selectedStore(t, before);
  f.select([f.ids[0]]);
  const end = midnight - 5_000;
  const first = f.read(midnight - 2_000, [[{...ending(end, 510)[0], startedAt: null}], null]);
  assert.deepEqual(reportPeaks(first.db), [510]);
  f.select(f.ids);
  const expanded = f.read(midnight - 1_500, [ending(end, 510), ending(end, 0)]);
  assert.equal(expanded.groups[0].query.from, previousRoom.startedAt);
  assert.deepEqual(reportPeaks(expanded.db), [510, 0]);
  f.open();
  const next = f.read(after, [ending(end, 760), ending(end, 0)]);
  assert.deepEqual(next.due.accountIds, f.ids);
  assert.equal(next.due.startedAt, previousRoom.startedAt);
  assert.deepEqual(reportPeaks(next.db), [760, 0]);
});

test('同库重启或漏报后首批有效消耗沿用分户峰值核算，改选清除峰值，缺报不代用旧金额或旧单', async t => {
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../scripts/orgbravo-demo-data.mjs?selection-rooms');
  const [main, second] = demoAccounts.slice(0, 2).map(account => ({...account}));
  const originals = demoAccounts.splice(0, 2, main, second);
  const ids = [main.accountId, second.accountId];
  const beforeMidnight = Date.parse(day + 'T23:59:15+08:00');
  let clock = beforeMidnight, db, center, selection, demo, directory;
  const now = () => clock, openedAt = beforeMidnight - 30 * 60_000;
  async function close() {
    await center?.close();
    db?.close();
    center = db = undefined;
  }
  t.after(async () => {
    try {
      await close();
    } finally {
      demoAccounts.splice(0, 2, ...originals);
      await Promise.all([demo?.close(), directory && rm(directory, {recursive: true, force: true})]);
    }
  });
  directory = await mkdtemp(join(tmpdir(), 'td-selection-restart-'));
  demo = await startDemoSources({now, openedAt, standalone: true});
  const state = () => center.snapshot('admin', ids, 'summary');
  function select(accountIds) {
    selection.dispatch({deviceId: 'admin', summary: state(), authorize: () => center.health().directoryReady,
      request: {action: 'save', awemeId: second.host.awemeId, version: selection.version(), enabled: true, accountIds}});
  }
  async function open({ocean, orders}) {
    await close();
    db = new DatabaseSync(join(directory, 'center.sqlite'));
    selection = createSelection({db, now, changed: () => center.selectionChanged()});
    center = createCenter({db, now, selection, ocean, orders, orderNames: demoAnchorLabels, roundBudgetMs: 5000});
    assert.deepEqual(state().rooms, []);
  }
  async function read(elapsed, reported, expected) {
    clock = beforeMidnight + elapsed;
    second.sampleFen = reported;
    if (center.health().directoryReady) center.refresh('admin', ids, ids);
    await center.tick();
    const {rooms} = state();
    assert.equal(rooms.length, 1);
    const [room] = rooms;
    assert.deepEqual(room.spendByAccount.find(row => row.accountId === second.accountId),
      {accountId: second.accountId, fen: expected, at: clock});
    assert.equal(Object.hasOwn(room, 'reportRegressed'), false);
    assert.equal(room.partial, false);
    assert.equal(room.ordersAt, clock);
    assert.equal(room.costBasis.through, clock);
    assert.equal(room.costBasis.spendFen, room.sessionSpendFen);
    assert.equal(room.costBasis.unmatchedSpendFen, 0);
    return room;
  }
  await open(demo);
  await center.tick();
  center.requestAwemeRefresh(ids);
  await center.tick();
  select(ids);
  const initial = await read(0, 507226, 507226);
  assert.ok(initial.orderCount > 0);
  await open(demo);
  main.sampleFen += 200;
  const first = await read(1000, 507129, 507226);
  assert.equal(first.sessionSpendFen, initial.sessionSpendFen + 200);
  await open(demo);
  await read(5000, 507225, 507226);
  await read(36000, 507226, 507226);
  select([second.accountId]);
  assert.deepEqual(state().rooms, []);
  await open(demo);
  const changed = await read(38000, 100, 100);
  assert.deepEqual(changed.accountIds, [second.accountId]);
  assert.equal(changed.costBasis.spendFen, 100);
  const withOrders = demo;
  demo = await startDemoSources({now, openedAt, spendFen: account => account.sampleFen});
  await withOrders.close();
  await open({ocean: demo.ocean, orders: withOrders.orders});
  clock += 1000;
  await center.tick();
  const [missing] = state().rooms;
  assert.deepEqual(missing.spendByAccount, []);
  assert.equal(missing.sessionSpendFen, 0);
  assert.equal(missing.partial, true);
  assert.equal(missing.orderCount, null);
  assert.equal(missing.ordersAt, null);
  assert.equal(missing.costBasis, null);
  const withoutReports = demo;
  demo = await startDemoSources({now, openedAt, standalone: true});
  await withoutReports.close();
  await open(demo);
  const afterGap = await read(40000, 99, 100);
  assert.equal(afterGap.sessionSpendFen, 100);
  await open(demo);
  const nextDay = await read(46000, 0, 100);
  assert.equal(nextDay.startedAt, openedAt);
  assert.equal(nextDay.sessionSpendFen, 100);
  const original = demo;
  demo = await startDemoSources({now, openedAt: clock - 30 * 60_000, standalone: true});
  await original.close();
  await open(demo);
  const nextSession = await read(47000, 10, 10);
  assert.notEqual(nextSession.startedAt, openedAt);
  assert.equal(nextSession.sessionSpendFen, 10);
});

test('304 户共享同号，主动缩为两户后重新核单，设备只见一户时隐藏整场订单', t => {
  const {store, ids, accounts} = dataset(t, 304);
  const [legacy] = roomGroups(accounts, at, names);
  settle(store, legacy, 88);
  const picked = ids.slice(0, 2);
  const rows = scoped(store.accounts(), {A: picked});
  rows[2].data.awemes.failures = 1;
  rows[3].data.rooms.at -= freshMs;
  rows[4].data.rooms.rows[0].anchorId = '9999';
  const [group] = roomGroups(rows, at, names);
  assert.equal(group.saved, undefined);
  assert.notEqual(group.key, legacy.key);
  assert.deepEqual(group.entries.map(entry => entry.account.accountId), picked);
  assert.equal(group.incomplete, false);
  assert.equal(dueOrders([group], at).length, 1);
  settle(store, group, 7);
  const read = createSnapshotGroups(names);
  const snapshot = store.snapshotAccounts();
  const selected = Object.freeze(scoped(snapshot, {A: picked}));
  const groups = read(selected, at);
  assert.equal(read(selected, at + 1), groups);
  const view = allowed => visibleRooms(store, groups, new Set(allowed), names, at, true);
  const [room] = view(ids);
  assert.deepEqual(room.accountIds, picked);
  assert.equal(room.sessionSpendFen, 3);
  assert.equal(room.orderCount, 7);
  assert.equal(room.costBasis.spendFen, 3);
  assert.equal(view([ids[0]])[0].orderCount, null);
  assert.deepEqual(view(ids.slice(2)), []);
  assert.deepEqual(read(Object.freeze(scoped(snapshot, {})), at + 2), []);
  assert.equal(store.data(ids[2]).rooms.rows[0].orders.count, 88);
});

test('已选配对缺报、目录失效或整户撤权均阻止整场计单，其他号独立', t => {
  const {store, ids: [a, b, c]} = dataset(t, 3);
  const accounts = scoped(store.accounts(), {A: [a, b], B: [c]});
  const inspect = rows => roomGroups(rows, at, names).find(group => group.room.awemeId === 'A');
  accounts[2].data.awemes.failures = 1;
  assert.equal(inspect(accounts).incomplete, false);
  accounts[1].data.rooms.rows = [];
  accounts[1].probeCovered = true;
  assert.equal(inspect(accounts).query, undefined);
  accounts[1].data.awemes.failures = 1;
  assert.deepEqual(inspect(accounts).unknownIds, [b]);
  const removed = inspect([accounts[0], accounts[2]]);
  assert.equal(removed.unlinked, true);
  assert.equal(removed.query, undefined);
  const [partial] = visibleRooms(store, [removed], new Set([a]), names, at, true);
  assert.equal(partial.partial, true);
  assert.equal(partial.sessionSpendFen, 1);
  assert.equal(partial.orderCount, null);
  const shared = scoped(store.accounts(), {A: [a], B: [b]});
  shared[1].data.rooms.rows = roomRows([other], shared[1], at);
  assert.ok(roomGroups(shared, at, {A: names.A, B: names.A}).every(group => group.overlap && !group.query));
});

test('同一快照在分户场次与抖音号授权到期时立即失效，不沿用原订单或核算依据', t => {
  const {store, ids} = dataset(t, 2);
  const accounts = scoped(store.accounts(), {A: ids});
  settle(store, roomGroups(accounts, at, names)[0], 3);
  const read = createSnapshotGroups(names);
  for (const [kind, ttl] of [['rooms', freshMs], ['awemes', 30 * 60_000]]) {
    const rows = scoped(store.accounts(), {A: ids});
    const second = rows[1].data;
    second[kind].at = at - ttl + 1;
    if (kind === 'rooms') second.rooms.rows[0].observedAt = second.rooms.at;
    Object.freeze(rows);
    const initial = read(rows, at);
    assert.equal(initial[0].saved.count, 3);
    const expired = read(rows, at + 1);
    assert.notEqual(expired, initial);
    assert.equal(expired[0].incomplete, true);
    assert.deepEqual(dueOrders(expired, at + 1), []);
    const [room] = visibleRooms(store, expired, new Set(ids), names, at + 1, true);
    assert.equal(room.orderCount, null);
    assert.equal(room.costBasis, null);
    assert.deepEqual(read(rows, at + freshMs), []);
  }
});

test('只保留选中身份的回执，错户和未授权身份仍拒绝，非在播状态只读', t => {
  const {accounts, ids: [a]} = dataset(t, 1);
  const closed = {...other, status: 'END', endedAt: at - 1};
  accounts[0].data.rooms.rows = roomRows([closed], accounts[0], at);
  const [row] = scoped(accounts, {A: [a]});
  assert.deepEqual(roomRows([closed, live], row, at).map(item => item.awemeId), ['A']);
  assert.throws(() => roomRows([{...other, accountId: '123'}], row, at));
  assert.throws(() => roomRows([{...other, awemeId: 'C'}], row, at));
  row.probeCovered = true;
  for (const status of ['PREPARING', 'PAUSE', 'END']) {
    row.data.rooms.rows = roomRows([{...live, status, endedAt: status === 'END' ? at : null}], row, at);
    const groups = roomGroups([row], at, names);
    assert.equal(groups[0].room.status, status);
    assert.deepEqual(dueOrders(groups, at), []);
  }
});

test('多号户仅保留同号广告及关联任务和素材，差分不使用整户日报', t => {
  const {accounts, store, ids: [a]} = dataset(t, 1);
  const [row] = scoped(accounts, {A: [a]});
  const authorized = row.data.awemes.rows;
  const detail = (one, two) => detailRows({partial: false,
    standard: [{id: '11', projectId: '11', awemeId: 'A', spendFen: one}, {id: '12', awemeId: 'B', spendFen: two}],
    marketing: [{id: '21', projectId: '31', awemeId: 'A', spendFen: 60}, {id: '22', projectId: '31', awemeId: 'B'}],
    tasks: [{id: '41', projectId: '11'}, {id: '42', projectId: '12'}, {id: '43', projectId: '11', awemeId: 'B'}],
    materials: [{id: '51', edition: 'standard', projectId: '11', adId: '11'},
      {id: '52', edition: 'standard', projectId: '11', adId: '12'},
      {id: '53', edition: 'marketing', projectId: '31', adId: '21'},
      {id: '54', edition: 'marketing', projectId: '31', adId: '22'},
      {id: '55', edition: 'marketing', projectId: '11', adId: '21'}]}, a);
  for (const [stamp, one, two] of [[startedAt, 100, 1000], [at, 125, 1600]]) {
    const filtered = selectedDetail(detail(one, two), row.selectedAwemes, authorized);
    assert.equal(filtered.partial, false);
    const size = recordDetail(store, row, day, stamp, filtered);
    row.data.detail = {...source, ...size, partial: false};
    store.point(a, '', day, stamp, one + two + 60);
  }
  const saved = store.detail(a);
  assert.deepEqual(['standard', 'marketing', 'tasks', 'materials'].map(key => saved[key].map(item => item.id)),
    [['11'], ['21'], ['41'], ['51', '53']]);
  assert.deepEqual(roomSpend(store, row, live, at), {fen: 25, partial: false});
  assert.equal(roomSpend(store, row, other, at).fen, null);
  assert.equal(store.window(a, 'B', day, startedAt, at).closing, undefined);
  const ambiguous = detail(100, 200);
  ambiguous.standard[0].awemeId = null;
  assert.equal(selectedDetail(ambiguous, row.selectedAwemes, authorized).partial, true);
  assert.deepEqual(selectedDetail(ambiguous, row.selectedAwemes, authorized).standard, []);
  const single = selectedDetail(ambiguous, row.selectedAwemes, authorized.slice(0, 1));
  assert.deepEqual(single.standard.map(item => [item.id, item.awemeId]), [['11', null]]);
  const duplicate = detail(100, 200);
  duplicate.standard[1].id = '11';
  assert.deepEqual(selectedDetail(duplicate, row.selectedAwemes, authorized).tasks, []);
});

test('名册保留完整授权目录，空闲代查和未选户不产生缺报诊断，所选户失联仍提示', t => {
  const {db, store, ids} = dataset(t, 4);
  const [a, b, c, d] = ids;
  const rows = scoped(store.accounts(), {A: [a, b]});
  rows[0].data.rooms.rows = [];
  rows[1].data.rooms = {rows: []};
  rows[1].probeCovered = true;
  rows[2].data.rooms.failures = 2;
  rows[3].data.awemes.failures = 1;
  const roster = createRoster({db, now: () => at});
  roster.attach({accounts: () => rows, available: stamp => recent(store.verifiedAt(), stamp, freshMs),
    groups: stamp => roomGroups(rows, stamp, undefined, roster.orderBinding)});
  const list = () => roster.dispatch({deviceId: 'admin', domain: 'roster', allowedIds: ids, request: {action: 'list'}});
  const state = list();
  assert.deepEqual(state.diagnostics, []);
  assert.deepEqual(state.awemes.find(row => row.awemeId === 'B').accountIds, [a, b, c]);
  assert.ok(!JSON.stringify(state).includes(d));
  rows[1].probeCovered = false;
  rows[1].selectedAt = at - freshMs + 1;
  assert.deepEqual(list().diagnostics, []);
  rows[1].selectedAt--;
  assert.deepEqual(list().diagnostics.map(row => [row.code, row.accountIds]), [['rooms_incomplete', [b]]]);
  rows[1].data.awemes.failures = 1;
  assert.deepEqual(list().diagnostics.map(row => [row.code, row.accountIds]), [['directory_unknown', [b]]]);
  for (const row of rows) {
    row.requestedAwemes = new Set();
    row.selectedAwemes = new Set();
    row.requestedAccountsByAweme.clear();
  }
  assert.deepEqual(list().diagnostics, []);
});

test('维护检查仅对在播采集户产生过期告警，停采后解除并保留告警历史', async t => {
  const {db, ids} = dataset(t, 3);
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-selection-rooms-')));
  let now = at;
  const maintenance = createMaintenance({db, now: () => now, directory, signal: new AbortController().signal});
  try {
    const accounts = ids.map((accountId, i) => ({accountId, collectionStatus: ['live', 'waiting', 'excluded'][i]}));
    const rooms = ids.map(id => ({status: 'LIVING', accountIds: [id], orderCount: null, ordersAt: null}));
    const health = {directoryReady: true, ordersEnabled: true, directory: {accounts: ids.length}};
    const tick = () => maintenance.tick({health, accounts, rooms});
    const alerts = () => maintenance.dispatch({admin: true, deviceId: 'admin', allowedIds: ids,
      request: {action: 'list'}}).alerts;
    await tick();
    now += freshMs;
    await tick();
    assert.deepEqual(alerts().map(row => [row.code, ...row.accountIds]).sort(),
      [['collection_stalled', ids[0]], ['order_abnormal', ids[0]]]);
    accounts[0].collectionStatus = 'excluded';
    now++;
    await tick();
    assert.deepEqual(alerts(), []);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_maintenance_alert WHERE resolvedAt=?').get(now).n, 2);
  } finally {
    await maintenance.close();
    await rm(directory, {recursive: true, force: true});
  }
});
