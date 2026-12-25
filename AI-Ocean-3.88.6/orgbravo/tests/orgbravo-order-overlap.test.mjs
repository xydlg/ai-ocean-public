import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {retainLimit, updateAccount} from '../src/orgbravo/center.mjs';
import {dueOrders, orderSamples, roomGroups, saveOrders, visibleRooms} from '../src/orgbravo/center-rooms.mjs';
import {createCenterSelection, selectedOrders} from '../src/orgbravo/center-selection.mjs';
import {createCenterStore, dayMs, freshMs} from '../src/orgbravo/center-store.mjs';
import {selectRoomWindow} from '../src/orgbravo/ocean-live.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createRosterStore} from '../src/orgbravo/roster-store.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';
import {createPendingClosure} from '../src/orgbravo/settlement.mjs';

const midnight = Date.parse('2026-12-16T00:00:00+08:00');
const accountId = '9300000000000000001', allowed = new Set([accountId]);
const a = {roomId: '7101', anchorId: '7201', awemeId: 'A', status: 'LIVING', startedAt: midnight - 402_000,
  endedAt: null, reportedSpendFen: 100};
const b = {...a, roomId: '7102', anchorId: '7202', awemeId: 'B', startedAt: midnight - 100_000};
const c = {...b, roomId: '7103', anchorId: '7203', awemeId: 'C'};
const hosts = [a, b, c].map(({awemeId}) => ({awemeId, name: '昵称' + awemeId}));
const end = (room, endedAt) => ({...room, status: 'END', endedAt});

function setup(t, {initial, rename, selected}) {
  const dir = mkdtempSync(join(tmpdir(), 'td-overlap-'));
  let db, store, scope, roster, time = initial;
  const orderNames = rename ? {A: '原姓名', C: '独立主播'} : {A: '同一主播', B: '同一主播', C: '独立主播'};
  const orderAnchorIds = rename ? {'9101': orderNames.A} : undefined;
  t.after(() => {
    db.close();
    rmSync(dir, {recursive: true, force: true});
  });
  function open() {
    db?.close();
    db = new DatabaseSync(join(dir, 'center.sqlite'));
    const options = {db, now: () => time, orderNames, orderAnchorIds};
    store = createCenterStore(db);
    roster = createRoster(options);
    const selection = selected && createSelection(options);
    if (selected) scope = createCenterSelection(selection, retainLimit, createPendingClosure(db, roster.orderBinding));
    if (store.exists(accountId)) return;
    store.directory([{accountId, name: null}], initial);
    const [row] = store.accounts();
    updateAccount(store, row, 'awemes', hosts, initial, beijingDay(initial), true);
    store.save(row, 0);
    const summary = {accounts: [{accountId, awemes: hosts}], rooms: []};
    if (selected) for (const {awemeId} of hosts) {
      selection.dispatch({deviceId: 'admin', authorize: () => store.verifiedAt() === initial, summary,
        request: {action: 'save', version: selection.version(), awemeId, enabled: true, accountIds: [accountId]}});
    }
    if (rename) {
      const records = createRosterStore(options);
      const {id} = records.lookup(a, initial);
      const awemes = new Map(hosts.map(({awemeId}) => [awemeId, {accountIds: [accountId]}]));
      records.save('admin', {action: 'save', id, version: 0, confirmed: true, effectiveAt: midnight - 200_000,
        orderAnchorId: '9101', orderName: '新姓名', anchorName: '主播', awemeIds: ['B'], accountIds: [accountId]},
      {awemes, allowed, inactive: new Set(), visible: new Set([id])});
    }
  }
  function read(at, reports) {
    time = at;
    const day = beijingDay(at);
    const [account] = store.accounts();
    const row = selected ? scope.project(account, at, day) : account;
    const previous = row.data.rooms;
    updateAccount(store, row, 'rooms', selectRoomWindow(reports, day), at, day, true);
    if (selected) scope.updated(row, previous, at, day);
    store.save(row, 0);
    const rows = selected ? scope.accounts(store.accounts(), at) : store.accounts();
    const groups = roomGroups(rows, at, orderNames, roster.orderBinding);
    roster.capture(rows, groups, at);
    const rooms = visibleRooms(store, groups, allowed, orderNames, at, true);
    return {groups, rooms, account: rows[0], due: dueOrders(groups, at), store, db};
  }
  open();
  return {open, read};
}

function blocked({rooms, due}) {
  assert.deepEqual(rooms.map(room => room.awemeId).sort(), ['B', 'C']);
  const room = rooms.find(item => item.awemeId === 'B');
  assert.equal(room.orderCount, null);
  assert.equal(room.ordersAt, null);
  assert.equal(room.costBasis, null);
  assert.equal(room.partial, true);
  assert.deepEqual(due.map(group => group.room.awemeId), ['C']);
}

for (const [selected, rename] of [[true, false], [true, true], [false, false]]) {
  test((selected ? '按号采集' : '全户采集') + (rename ? '同编号改名' : '同姓名') +
    '跨午夜重叠，昨日下播不重显，后续缺场、重启及本场下播后均不计单', t => {
    const initial = midnight - 2_000;
    const f = setup(t, {initial, rename, selected});
    assert.deepEqual(f.read(initial, [a, b, c]).due.map(group => group.room.awemeId), ['C']);
    const boundary = f.read(midnight + 2_000, [end(a, midnight), b, c]);
    assert.equal(boundary.account.data.rooms.midnight[0].roomId, a.roomId);
    blocked(boundary);
    blocked(f.read(midnight + 22_000, [b, c]));
    f.open();
    blocked(f.read(midnight + 42_000, [b, c]));
    const closed = f.read(midnight + freshMs + 1, [end(b, midnight + 99_000), c]);
    blocked(closed);
    const saved = closed.db.prepare('SELECT status,orderCount FROM td_settlement WHERE roomId=?').get(b.roomId);
    assert.equal(saved.status, 'pending');
    assert.equal(saved.orderCount, null);
  });
}

for (const selected of [true, false]) {
  test((selected ? '按号采集' : '全户采集') + '冷启动仅收到昨日下播窗口，持续核对重叠但不登记旧场结算', t => {
    const initial = midnight + 2000;
    const f = setup(t, {initial, rename: false, selected});
    const first = f.read(initial, [end(a, midnight - 1000), b, c]);
    blocked(first);
    assert.equal(first.account.data.rooms.midnight, undefined);
    assert.equal(first.account.data.rooms.priorReports, undefined);
    assert.equal(first.db.prepare('SELECT count(*) AS n FROM td_settlement').get().n, 0);
    f.open();
    blocked(f.read(initial + 20_000, [b, c]));
    const last = f.read(initial + 40_000, [end(a, midnight - 1000), b, c]);
    blocked(last);
    assert.equal(last.db.prepare('SELECT count(*) AS n FROM td_settlement').get().n, 0);
  });
}

test('午夜先下播后开播的相邻场次不重叠，首次接入后仍按新场核单', t => {
  const initial = midnight + 2_000;
  const f = setup(t, {initial, rename: false, selected: true});
  const next = {...b, startedAt: midnight};
  for (const {due} of [f.read(initial, [end(a, midnight), next]), f.read(initial + 20_000, [next])]) {
    assert.deepEqual(due.map(group => group.query), [{name: '同一主播', from: midnight, to: null}]);
  }
});

test('同一订单主播已同时在播，漏报复查和复查期满均不恢复另一场旧订单，其他主播仍可核单', t => {
  const initial = midnight + 2_000;
  const f = setup(t, {initial, rename: false, selected: true});
  const {store, due} = f.read(initial, [b]);
  const sample = orderSamples(due[0], initial);
  const row = {...due[0].query, count: 3, partial: false, basis: {count: 3, through: initial}};
  saveOrders(store, due, {asOf: initial, partial: false, rows: [row]}, initial, [sample]);
  assert.equal(f.read(initial + 1000, [b]).rooms[0].orderCount, 3);
  const prior = initial + 20_000;
  assert.deepEqual(f.read(prior, [a, b, c]).due.map(group => group.room.awemeId), ['C']);
  const gap = f.read(prior + 20_000, [b, c]);
  assert.ok(gap.account.rechecking.has('A'));
  blocked(gap);
  f.open();
  blocked(f.read(prior + 40_000, [b, c]));
  blocked(f.read(prior + freshMs + 1, [b, c]));
});

for (const selected of [true, false]) {
  for (const restart of [true, false]) {
    test((selected ? '按号采集' : '全户采集') + (restart ? '暂停后重启' : '暂停后续采') +
      '，漏报和跨午夜均保留同一主播的已证实交集，不恢复旧订单或在播凭据', t => {
      const initial = midnight - 35_000;
      const f = setup(t, {initial, rename: false, selected});
      const {store, due} = f.read(initial, [b]);
      const order = {...due[0].query, count: 3, partial: false, basis: {count: 3, through: initial}};
      saveOrders(store, due, {asOf: initial, partial: false, rows: [order]}, initial, [orderSamples(due[0], initial)]);
      const living = initial + 1000;
      assert.deepEqual(f.read(living, [a, b, c]).due.map(row => row.room.awemeId), ['C']);
      const paused = f.read(living + 20_000, [{...a, status: 'PAUSE'}, b, c]);
      assert.equal(paused.groups.find(group => group.room.awemeId === 'B').overlap, true);
      if (restart) f.open();
      const gap = f.read(living + 40_000, [b, c]);
      blocked(gap);
      if (selected) {
        assert.equal(gap.account.liveAwemes.has('A'), false);
        assert.equal(gap.account.rechecking.has('A'), true);
        const history = gap.account.data.rooms.priorReports.find(row => row.roomId === a.roomId);
        assert.equal(history.lastLiveAt, living);
        assert.equal(history.lastOpenAt, living + 20_000);
      }
      f.open();
      const expired = f.read(living + freshMs + 1, [b, c]);
      blocked(expired);
      if (selected) {
        assert.ok(!expired.account.rechecking?.has('A'));
        assert.equal(selectedOrders(expired.due[0], new Map(), living + freshMs + 1, beijingDay(midnight)), true);
      }
      const closed = f.read(living + freshMs + 20_000, [end(b, midnight + 60_000), c]);
      blocked(closed);
      assert.equal(closed.db.prepare('SELECT observedAt FROM td_settlement_overlap WHERE roomId=? AND otherRoomId=?')
        .get(b.roomId, a.roomId).observedAt, living + 20_000);
    });
  }
}

test('同一订单主播的暂停场与新场重叠，重启后仅经同一原场的权威结束订正才能解除', t => {
  const initial = midnight + 20_000;
  const f = setup(t, {initial, rename: false, selected: true});
  const next = {...b, startedAt: initial + 10_000};
  f.read(initial, [a]);
  f.read(initial + 20_000, [{...a, status: 'PAUSE'}, next, c]);
  f.open();
  blocked(f.read(initial + freshMs + 20_000, [next, c]));
  for (const other of [{...a, anchorId: c.anchorId}, {...a, awemeId: c.awemeId}, {...a, startedAt: a.startedAt + 1000}]) {
    assert.throws(() => f.read(initial + freshMs + 30_000, [end(other, next.startedAt), next, c]), /直播场次回执无效/u);
  }
  f.open();
  blocked(f.read(initial + freshMs + 35_000, [next, c]));
  const corrected = f.read(initial + freshMs + 40_000, [end(a, next.startedAt), next, c]);
  assert.deepEqual(corrected.due.map(row => row.room.awemeId).sort(), ['A', 'B', 'C']);
  assert.deepEqual(corrected.due.find(row => row.room.awemeId === 'B').query, {name: '同一主播', from: next.startedAt, to: null});
});

test('漏报期间暂缓同身份新场核算，确认前场恰好在新场开播时下播后解除', t => {
  const initial = midnight + 2_000;
  const f = setup(t, {initial, rename: true, selected: true});
  f.read(initial, [a]);
  const next = {...b, startedAt: initial + 10_000};
  blocked(f.read(initial + 20_000, [next, c]));
  const recovered = f.read(initial + 40_000, [end(a, next.startedAt), next, c]);
  assert.deepEqual(recovered.due.map(group => group.room.awemeId).sort(), ['A', 'B', 'C']);
});

test('待复查场次开播前已经结束的同名房间仍可核单', t => {
  const initial = midnight + 10_000;
  const f = setup(t, {initial, rename: false, selected: true});
  const latest = {...a, startedAt: initial - 5000};
  const previous = end(b, latest.startedAt);
  f.read(initial, [previous, latest]);
  const {account, due} = f.read(initial + 20_000, [previous]);
  assert.ok(account.rechecking.has('A'));
  assert.deepEqual(due.map(group => group.room.awemeId), ['B']);
});

test('未解除的重叠证据随原结算到期清理', t => {
  const initial = midnight + 20_000;
  const f = setup(t, {initial, rename: false, selected: true});
  const {db} = f.read(initial, [end(a, midnight - 1000), end(b, midnight + 10_000)]);
  assert.equal(db.prepare('SELECT otherRoomId FROM td_settlement_overlap WHERE roomId=?').get(b.roomId).otherRoomId, a.roomId);
  f.open();
  const expired = f.read(initial + 30 * dayMs, []);
  assert.equal(expired.db.prepare('SELECT count(*) AS n FROM td_settlement').get().n, 0);
  assert.equal(expired.db.prepare('SELECT count(*) AS n FROM td_settlement_overlap').get().n, 0);
  assert.deepEqual(expired.db.prepare('PRAGMA foreign_key_check').all(), []);
});
