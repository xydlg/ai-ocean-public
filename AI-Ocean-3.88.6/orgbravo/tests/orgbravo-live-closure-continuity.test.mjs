import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {retainLimit, updateAccount} from '../src/orgbravo/center.mjs';
import {dueOrders, orderSamples, roomGroups, saveOrders, visibleRooms} from '../src/orgbravo/center-rooms.mjs';
import {createCenterSelection, selectedOrders} from '../src/orgbravo/center-selection.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {validatedCostBasis} from '../src/orgbravo/cost-basis.mjs';
import {selectRoomWindow} from '../src/orgbravo/ocean-live.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';
import {createPendingClosure} from '../src/orgbravo/settlement.mjs';

const day = '2026-12-15', start = Date.parse(day + 'T11:00:00+08:00');
const ids = ['9200000000000000011', '9200000000000000012'];
const identity = {awemeId: 'A', name: '甲主播'};
const session = {...identity, anchorId: '7201', roomId: '7101', startedAt: start - 60_000};
const orderNames = {[identity.awemeId]: identity.name};
const live = reportedSpendFen => [{...session, status: 'LIVING', endedAt: null, reportedSpendFen}];
const end = (endedAt, reportedSpendFen) => [{...session, status: 'END', endedAt, reportedSpendFen}];

function scenario(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = start;
  const now = () => at;
  const store = createCenterStore(db);
  const selection = createSelection({db, now});
  let roster, scope, archive;
  function reopen() {
    roster = createRoster({db, now, orderNames});
    scope = createCenterSelection(selection, retainLimit, createPendingClosure(db, roster.orderBinding));
    archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
  }
  reopen();
  const ledger = db.prepare('SELECT status,endedAt,accountIds,sessionSpendFen,orderCount FROM td_settlement');
  const directory = ids.map(accountId => ({accountId, name: null}));
  store.directory(directory, at);
  for (const account of store.accounts()) {
    updateAccount(store, account, 'awemes', [identity], at, day, true);
    store.save(account, 0);
  }
  const authorized = accounts => accounts.map(({accountId, data}) => ({accountId, awemes: data.awemes.rows}));
  selection.dispatch({deviceId: 'admin', summary: {accounts: authorized(store.accounts()), rooms: []},
    authorize: () => store.verifiedAt() === at, request: {action: 'save', version: selection.version(),
      awemeId: identity.awemeId, enabled: true, accountIds: ids}});

  function snapshot() {
    const accounts = scope.accounts(store.accounts(), at);
    const groups = roomGroups(accounts, at, orderNames, roster.orderBinding);
    const due = dueOrders(groups.filter(group => selectedOrders(group, new Map(), at, beijingDay(at))), at);
    roster.capture(accounts, groups, at);
    const rooms = visibleRooms(store, groups, new Set(ids), orderNames, at, true);
    const full = {company: 'orgbravo', version: '2.0', asOf: at, accounts: authorized(accounts), rooms,
      health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled: true,
        directory: {accounts: ids.length, awemes: ids.length, rooms: ids.length}}};
    archive.record(full);
    const archived = archive.read({day, full, allowedIds: ids}).rows;
    const settlements = ledger.all().map(row =>
      [row.status, row.endedAt, JSON.parse(row.accountIds), row.sessionSpendFen, row.orderCount]);
    return {rooms, due, archived, settlements};
  }

  function scan(elapsed, first, second) {
    at = start + elapsed;
    store.directory(directory, at);
    for (const [i, row] of store.accounts().entries()) {
      const account = scope.project(row, at, day);
      const previous = account.data.rooms;
      updateAccount(store, account, 'rooms', selectRoomWindow(i ? second : first, day), at, day, true);
      scope.updated(account, previous, at, day);
      store.save(account, 0);
    }
    return snapshot();
  }

  function orders({due}, to, count, partial) {
    const query = {name: identity.name, from: session.startedAt, to};
    assert.deepEqual(due.map(group => [group.room.roomId, group.query]), [[session.roomId, query]]);
    const row = {...query, count, partial};
    if (to === null) row.basis = {through: at, count};
    const samples = due.map(group => orderSamples(group, at));
    saveOrders(store, due, {asOf: at, refreshAt: at + 80_000, partial, rows: [row]}, at, samples);
    return snapshot();
  }

  function stopAndReadTomorrow(rooms) {
    selection.dispatch({deviceId: 'admin', summary: {accounts: authorized(store.accounts()), rooms},
      authorize: () => store.verifiedAt() === at, request: {action: 'save', version: selection.version(),
        awemeId: identity.awemeId, enabled: false, accountIds: ids}});
    at = start + 86_400_000;
    store.directory(directory, at);
    for (const account of store.accounts()) {
      updateAccount(store, account, 'awemes', [identity], at, beijingDay(at), true);
      store.save(account, 0);
    }
    assert.equal(scope.requested().size, 0);
    return snapshot();
  }

  return {scan, orders, now, db, stopAndReadTomorrow, reopen};
}

function waiting(state, endedAt) {
  assert.deepEqual(state.archived, []);
  assert.deepEqual(state.settlements, [['pending', endedAt, ids, null, null]]);
  assert.equal(state.rooms[0].orderCount, null);
  assert.equal(state.rooms[0].costBasis, null);
}

for (const missingAmount of [false, true]) {
  test('漏报后缺开播时间且' + (missingAmount ? '缺金额' : '金额回退') + '，确认原场并拿到有效金额后按分户峰值核算', t => {
    const {scan, orders, now, reopen} = scenario(t);
    const initial = orders(scan(0, live(500), live(0)), null, 2, false);
    assert.equal(validatedCostBasis(initial.rooms[0], now()).spendFen, 500);
    scan(20_000, [], live(0));
    const incomplete = [{...live(missingAmount ? undefined : 100)[0], startedAt: null}];
    const unknown = scan(40_000, incomplete, live(0));
    assert.deepEqual(unknown.due, []);
    assert.equal(unknown.rooms[0].costBasis, null);
    if (missingAmount) {
      reopen();
      scan(60_000, [], live(0));
    }
    const low = orders(scan(100_000, live(200), live(0)), null, 2, false);
    assert.deepEqual(validatedCostBasis(low.rooms[0], now()),
      {firstAt: now(), through: now(), spendFen: 500, orderCount: 2, unmatchedSpendFen: 0});
    assert.equal(Object.hasOwn(low.rooms[0], 'reportRegressed'), false);
    const restored = orders(scan(200_000, live(500), live(0)), null, 3, false);
    assert.equal(validatedCostBasis(restored.rooms[0], now()).spendFen, 500);
  });
}

test('漏报后先缺金额再缺开播时间，沿用原开播时间和分户消耗峰值核算', t => {
  const {scan, orders, now} = scenario(t);
  const initial = orders(scan(0, live(500), live(0)), null, 2, false);
  assert.equal(validatedCostBasis(initial.rooms[0], now()).spendFen, 500);
  scan(20_000, [], live(0));
  const missing = scan(40_000, live(), live(0));
  assert.equal(missing.rooms[0].costBasis, null);
  const incomplete = scan(60_000, [{...live(100)[0], startedAt: null}], live(0));
  assert.equal(incomplete.rooms[0].startedAt, session.startedAt);
  assert.equal(Object.hasOwn(incomplete.rooms[0], 'reportRegressed'), false);
  assert.equal(incomplete.rooms[0].sessionSpendFen, 500);
  assert.equal(orderSamples(incomplete.due[0], now()).spendFen, 500);
  const low = orders(scan(100_000, live(200), live(0)), null, 2, false);
  assert.equal(Object.hasOwn(low.rooms[0], 'reportRegressed'), false);
  assert.deepEqual(validatedCostBasis(low.rooms[0], now()),
    {firstAt: now(), through: now(), spendFen: 500, orderCount: 2, unmatchedSpendFen: 0});
  const restored = orders(scan(200_000, live(500), live(0)), null, 3, false);
  assert.equal(validatedCostBasis(restored.rooms[0], now()).spendFen, 500);
});

test('下播时一户回零另一户增长，按分户峰值结算，重启后两户回零也不撤回归档', t => {
  const {scan, orders, now, reopen} = scenario(t);
  const initial = orders(scan(0, live(500), live(100)), null, 2, false);
  assert.equal(validatedCostBasis(initial.rooms[0], now()).spendFen, 600);
  const endedAt = start + 90_000;
  const final = orders(scan(100_000, end(endedAt, 0), end(endedAt, 150)), endedAt, 3, false);
  assert.deepEqual(final.settlements, [['verified', endedAt, ids, 650, 3]]);
  assert.deepEqual(final.archived.map(row => [row.sessionSpendFen, row.orderCount]), [[650, 3]]);
  reopen();
  const repeated = scan(120_000, end(endedAt, 0), end(endedAt, 0));
  assert.deepEqual(repeated.due, []);
  assert.deepEqual(repeated.settlements, final.settlements);
  assert.deepEqual(repeated.archived, [{...final.archived[0], observedAt: now()}]);
  for (const [state, at] of [[final, start + 100_000], [repeated, start + 120_000]]) {
    const [room] = state.rooms;
    assert.equal(Object.hasOwn(room, 'reportRegressed'), false);
    assert.deepEqual(room.spendByAccount, ids.map((accountId, i) => ({accountId, fen: i ? 150 : 500, at})));
    assert.deepEqual(validatedCostBasis(room, at),
      {firstAt: endedAt, through: endedAt, spendFen: 650, orderCount: 3, unmatchedSpendFen: 0});
  }
});

for (const change of [{anchorId: '7202'}, {startedAt: session.startedAt + 10_000}]) {
  test('漏报后开播时间缺失，补齐时' + (change.anchorId ? '主播' : '开播时间') + '不同不沿用原峰值', t => {
    const {scan} = scenario(t);
    scan(0, live(500), live(0));
    scan(20_000, [], []);
    const changed = fen => [{...live(fen)[0], ...change}];
    scan(40_000, [{...changed(100)[0], startedAt: null}], []);
    const next = scan(100_000, changed(200), changed(0));
    assert.equal(next.rooms[0].reportRegressed, undefined);
    assert.equal(orderSamples(next.due[0], start + 100_000).spendFen, 200);
  });
}

for (const rechecked of [false, true]) {
  test('同日下播金额上调后' + (rechecked ? '重新核单再停采，次日仅展示订正金额' : '核单前停采，次日仍隐藏旧金额'), t => {
    const {scan, orders, stopAndReadTomorrow} = scenario(t);
    const endedAt = start - 30_000;
    const initial = orders(scan(0, end(endedAt, 500), end(endedAt, 0)), endedAt, 2, false);
    assert.deepEqual(initial.archived.map(row => [row.sessionSpendFen, row.orderCount]), [[500, 2]]);
    const revised = scan(30_000, end(endedAt, 800), end(endedAt, 0));
    assert.deepEqual(revised.archived, []);
    assert.equal(revised.rooms[0].costBasis, null);
    const current = rechecked ? orders(scan(90_000, end(endedAt, 800), end(endedAt, 0)), endedAt, 3, false) : revised;
    const tomorrow = stopAndReadTomorrow(current.rooms);
    assert.deepEqual(tomorrow.archived.map(row => [row.sessionSpendFen, row.orderCount]), rechecked ? [[800, 3]] : []);
    assert.equal(revised.settlements[0][0], 'pending');
    assert.equal(tomorrow.settlements[0][0], rechecked ? 'verified' : 'pending');
  });
}

test('重启核对旧库已结算金额，只按原场关联户的分户峰值撤回旧结果', t => {
  const {scan, orders, db, reopen, stopAndReadTomorrow} = scenario(t);
  const endedAt = start - 30_000;
  const initial = orders(scan(0, end(endedAt, 500), end(endedAt, 0)), endedAt, 2, false);
  db.prepare('INSERT INTO td_settlement_report VALUES(?,?,?)').run(session.roomId, '9200000000000000013', 800);
  reopen();
  assert.equal(db.prepare('SELECT status FROM td_settlement').get().status, 'verified');
  db.prepare('UPDATE td_settlement_report SET peakFen=? WHERE roomId=? AND accountId=?').run(800, session.roomId, ids[0]);
  reopen();
  const tomorrow = stopAndReadTomorrow(initial.rooms);
  assert.deepEqual(tomorrow.archived, []);
  assert.equal(tomorrow.settlements[0][0], 'pending');
});

test('同号两户临时缺场不结算，零消耗户补齐下播金额、原窗口实单核实后只归档一次', t => {
  const {scan, orders, now, db} = scenario(t);
  const initial = orders(scan(0, live(500), live(0)), null, 4, false);
  assert.equal(validatedCostBasis(initial.rooms[0], now()).orderCount, 4);
  const single = scan(30_000, live(520), []);
  assert.equal(single.rooms[0].partial, true);
  assert.equal(single.rooms[0].orderCount, null);
  assert.equal(single.rooms[0].costBasis, null);
  assert.deepEqual(single.due, []);
  assert.deepEqual(single.settlements, []);
  for (const elapsed of [60_000, 720_000]) {
    const gap = scan(elapsed, [], []);
    assert.deepEqual(gap.rooms, []);
    assert.deepEqual(gap.due, []);
    assert.deepEqual(gap.settlements, []);
    assert.deepEqual(gap.archived, []);
  }
  const resumed = scan(750_000, live(560), live(0));
  assert.equal(resumed.rooms[0].orderCount, null);
  const current = orders(resumed, null, 6, false);
  assert.equal(validatedCostBasis(current.rooms[0], now()).spendFen, 560);
  assert.deepEqual(current.settlements, []);

  const endedAt = start + 800_000;
  for (const [elapsed, second] of [[810_000, []], [840_000, end(endedAt)]]) {
    const state = scan(elapsed, end(endedAt, 600), second);
    waiting(state, endedAt);
    assert.deepEqual(state.due, []);
  }
  const complete = scan(870_000, end(endedAt, 600), end(endedAt, 0));
  waiting(orders(complete, endedAt, 0, true), endedAt);
  assert.equal(db.prepare('SELECT count(*) AS n FROM td_session_archive').get().n, 0);
  const final = orders(scan(960_000, end(endedAt, 620), end(endedAt, 0)), endedAt, 8, false);
  assert.deepEqual(final.rooms[0].spendByAccount, ids.map((accountId, i) => ({accountId, fen: i ? 0 : 620, at: now()})));
  assert.deepEqual(validatedCostBasis(final.rooms[0], now()),
    {firstAt: endedAt, through: endedAt, spendFen: 620, orderCount: 8, unmatchedSpendFen: 0});
  assert.deepEqual(final.settlements, [['verified', endedAt, ids, 620, 8]]);
  const repeated = scan(980_000, end(endedAt, 620), end(endedAt, 0));
  assert.deepEqual(repeated.due, []);
  const archived = repeated.archived.map(row =>
    [row.roomId, row.accountIds, row.startedAt, row.endedAt, row.sessionSpendFen, row.orderCount, row.ordersAt]);
  assert.deepEqual(archived, [[session.roomId, ids, session.startedAt, endedAt, 620, 8, start + 960_000]]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM td_session_archive').get().n, 1);
});

test('同房下播缺结束时间后重新确认在播，撤销待核并重查实单，明确下播后不被在播回执改写', t => {
  const {scan, orders, now} = scenario(t);
  const initial = orders(scan(0, live(0), live(0)), null, 0, false);
  assert.equal(validatedCostBasis(initial.rooms[0], now()).spendFen, 0);
  const unknown = scan(30_000, end(null, 0), end(null, 0));
  waiting(unknown, null);
  assert.deepEqual(unknown.due, []);
  const mixed = scan(45_000, live(0), []);
  waiting(mixed, null);
  assert.deepEqual(mixed.due, []);
  const resumed = scan(60_000, live(0), live(0));
  assert.deepEqual(resumed.rooms.map(room => [room.status, room.observedAt, room.orderCount]), [['LIVING', now(), null]]);
  assert.deepEqual(resumed.settlements, []);
  const open = orders(resumed, null, 1, false);
  assert.equal(validatedCostBasis(open.rooms[0], now()).orderCount, 1);
  const endedAt = start + 90_000;
  const final = orders(scan(120_000, end(endedAt, 0), end(endedAt, 0)), endedAt, 2, false);
  assert.deepEqual(final.settlements, [['verified', endedAt, ids, 0, 2]]);
  assert.deepEqual(final.archived.map(row => [row.sessionSpendFen, row.orderCount]), [[0, 2]]);
  const stale = scan(150_000, live(0), live(0));
  assert.deepEqual(stale.rooms.map(room => [room.status, room.endedAt]), [['END', endedAt]]);
  assert.deepEqual(stale.due, []);
  assert.deepEqual(stale.settlements, final.settlements);
});

test('待核期间名册绑定发生变化，同房重新在播不清除原归属的待核记录与分户金额', t => {
  const {scan, db} = scenario(t);
  scan(0, live(120), live(0));
  waiting(scan(30_000, end(null, 120), end(null, 0)), null);
  db.prepare('UPDATE td_settlement SET stamp=? WHERE roomId=?').run('previous-binding', session.roomId);
  const amounts = db.prepare('SELECT accountId,peakFen FROM td_settlement_report WHERE roomId=? ORDER BY accountId');
  const peaks = () => amounts.all(session.roomId).map(({accountId, peakFen}) => [accountId, peakFen]);
  assert.deepEqual(peaks(), [[ids[0], 120], [ids[1], 0]]);
  const current = scan(60_000, live(130), live(0));
  assert.deepEqual(current.settlements, [['pending', null, ids, null, null]]);
  assert.deepEqual(peaks(), [[ids[0], 120], [ids[1], 0]]);
  assert.deepEqual(current.archived, []);
});
