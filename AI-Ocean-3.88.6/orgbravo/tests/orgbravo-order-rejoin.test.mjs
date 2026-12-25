import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {retainLimit, updateAccount} from '../src/orgbravo/center.mjs';
import {recent} from '../src/orgbravo/center-reports.mjs';
import {dueOrders, orderSamples, roomGroups, saveOrders, visibleRooms} from '../src/orgbravo/center-rooms.mjs';
import {createCenterSelection, selectedOrders, selectedProbes} from '../src/orgbravo/center-selection.mjs';
import {createCenterStore, flags, freshMs} from '../src/orgbravo/center-store.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';

const start = Date.parse('2026-12-14T12:00:00+08:00'), day = beijingDay(start);
const ids = ['9300000000000000001', '9300000000000000002', '9300000000000000003'];
const names = {A: '甲主播', B: '乙主播'};
const live = {roomId: '7101', anchorId: '7201', awemeId: 'A', status: 'LIVING', startedAt: start - 30_000, endedAt: null};
const reports = [{...live, reportedSpendFen: 100}, {...live, reportedSpendFen: 200},
  {...live, roomId: '7102', anchorId: '7202', awemeId: 'B', reportedSpendFen: 400}];

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  store.directory(ids.map(accountId => ({accountId, name: null})), start);
  const selection = createSelection({db, now: store.verifiedAt});
  const scope = createCenterSelection(selection, retainLimit);
  for (const [index, row] of store.accounts().entries()) {
    const {awemeId} = reports[index];
    updateAccount(store, row, 'awemes', [{awemeId, name: names[awemeId]}], start, day, false);
    store.save(row, flags.awemes);
  }
  const accounts = store.accounts().map(({accountId, data}) => ({accountId, awemes: data.awemes.rows}));
  for (const [awemeId, accountIds] of [['A', ids.slice(0, 2)], ['B', ids.slice(2)]]) {
    selection.dispatch({deviceId: 'admin', summary: {accounts, rooms: []},
      authorize: () => recent(store.verifiedAt(), start, freshMs),
      request: {action: 'save', version: selection.version(), awemeId, enabled: true, accountIds}});
  }

  function observe(index, at, rooms) {
    const row = scope.project(store.accounts()[index], at, day);
    const previous = row.data.rooms;
    updateAccount(store, row, 'rooms', rooms, at, day, false);
    scope.updated(row, previous, at, day);
    store.save(row, flags.rooms);
  }

  function read(at) {
    const rows = scope.accounts(store.accounts(), at);
    const groups = roomGroups(rows, at, names);
    const rooms = visibleRooms(store, groups, new Set(ids), names, at, true);
    const eligible = groups.filter(group => selectedOrders(group, new Map(), at, day));
    const due = dueOrders(eligible, at);
    const probes = rows.filter(selectedProbes(rows, at, day, 60_000, 20_000)).map(row => row.accountId);
    return {due, probes, rooms, main: rooms.find(row => row.awemeId === 'A'), other: rooms.find(row => row.awemeId === 'B')};
  }

  function confirm(due, at, counts) {
    const samples = due.map(group => orderSamples(group, at));
    const rows = due.map(({query, room}, i) => {
      const count = counts[room.awemeId];
      return {...query, count, partial: false, basis: {count, through: samples[i].through}};
    });
    assert.equal(saveOrders(store, due, {asOf: at, refreshAt: at + 80_000, partial: false, rows}, at, samples), true);
  }

  function failSecondProbe() {
    const failedAt = start + 20_000, retryAt = failedAt + 5000;
    observe(0, failedAt, [reports[0]]);
    observe(2, failedAt, [reports[2]]);
    const failed = store.accounts()[1];
    Object.assign(failed.data.rooms, {failures: 1, checkedAt: failedAt, retryAt});
    store.save(failed, 0);
    return retryAt;
  }

  reports.forEach((room, index) => observe(index, start, [room]));
  confirm(read(start).due, start, {A: 3, B: 7});
  return {store, observe, read, confirm, failSecondProbe};
}

test('同房一户失败后五秒恢复，不代用另一户旧订单，只重查本场一次，核实后复用新单量', t => {
  const {observe, read, confirm, failSecondProbe} = setup(t);
  const initial = read(start);
  assert.equal(initial.main.orderCount, 3);
  assert.equal(initial.other.orderCount, 7);
  const retryAt = failSecondProbe();
  const gap = read(retryAt - 1);
  assert.deepEqual(gap.probes, []);
  assert.deepEqual(gap.main.accountIds, [ids[0]]);
  assert.equal(gap.main.partial, true);
  assert.equal(gap.main.orderCount, null);
  assert.equal(gap.other.costBasis.orderCount, 7);
  assert.deepEqual(gap.due, []);
  assert.deepEqual(read(retryAt).probes, [ids[1]]);

  observe(1, retryAt, [reports[1], reports[1]]);
  const restored = read(retryAt);
  assert.deepEqual(restored.main.accountIds, ids.slice(0, 2));
  assert.equal(restored.main.sessionSpendFen, 300);
  assert.equal(restored.main.orderCount, null);
  assert.equal(restored.main.ordersAt, null);
  assert.equal(restored.main.partial, true);
  assert.equal(restored.main.costBasis, null);
  assert.deepEqual(restored.other, gap.other);
  assert.deepEqual(restored.due.map(group => group.room.roomId), [live.roomId]);

  confirm(restored.due, retryAt, {A: 4});
  for (const at of [retryAt, retryAt + 1000]) {
    const current = read(at);
    assert.equal(current.rooms.length, 2);
    assert.equal(current.main.orderCount, 4);
    assert.equal(current.main.ordersAt, retryAt);
    assert.equal(current.main.partial, false);
    assert.equal(current.main.costBasis.orderCount, 4);
    assert.equal(current.main.costBasis.spendFen, 300);
    assert.deepEqual(current.other, gap.other);
    assert.deepEqual(current.due, []);
  }
});

test('同房首户空回执，另一户仍在播，下一轮恢复前后均不沿用缺报前的整场订单', t => {
  const {observe, read} = setup(t);
  const gapAt = start + 20_000, retryAt = gapAt + 20_000;
  observe(0, gapAt, []);
  observe(1, gapAt, [reports[1]]);
  observe(2, gapAt, [reports[2]]);
  const gap = read(gapAt);
  assert.equal(gap.main.status, 'LIVING');
  assert.deepEqual(gap.main.accountIds, [ids[1]]);
  assert.equal(gap.main.dataIssue, 'coverage');
  assert.equal(gap.main.spendComplete, undefined);
  assert.equal(gap.main.orderCount, null);
  assert.deepEqual(read(retryAt - 1).probes, []);
  assert.deepEqual(read(retryAt).probes, ids);

  observe(0, retryAt, [reports[0]]);
  const restored = read(retryAt);
  assert.deepEqual(restored.main.accountIds, ids.slice(0, 2));
  assert.equal(restored.main.dataIssue, undefined);
  assert.equal(restored.main.spendComplete, true);
  assert.equal(restored.main.orderCount, null);
  assert.equal(restored.main.ordersAt, null);
  assert.equal(restored.main.partial, true);
  assert.equal(restored.main.costBasis, null);
  assert.deepEqual(restored.other, gap.other);
  assert.equal(restored.due.filter(group => group.room.roomId === live.roomId).length, 1);
});

test('恢复后重查命中早于恢复时间的订单快照，等待下一批新快照再显示实单和核算结果', t => {
  const {store, observe, read, confirm, failSecondProbe} = setup(t);
  const retryAt = failSecondProbe(), refreshAt = start + 80_000;
  observe(1, retryAt, [reports[1]]);
  const {due, other} = read(retryAt);
  assert.deepEqual(due.map(group => group.room.roomId), [live.roomId]);
  const rows = [{...due[0].query, count: 3, partial: false}];
  saveOrders(store, due, {asOf: start, refreshAt, partial: false, rows}, retryAt, [orderSamples(due[0], retryAt)]);
  assert.deepEqual(read(retryAt + 1000).due, []);
  for (const at of [retryAt, refreshAt - 1]) {
    const pending = read(at);
    assert.equal(pending.main.orderCount, null);
    assert.equal(pending.main.ordersAt, null);
    assert.equal(pending.main.partial, true);
    assert.equal(pending.main.costBasis, null);
    assert.deepEqual(pending.other, other);
  }

  reports.forEach((room, index) => observe(index, refreshAt, [room]));
  const next = read(refreshAt);
  assert.equal(next.due.filter(group => group.room.roomId === live.roomId).length, 1);
  confirm(next.due, refreshAt, {A: 5, B: 8});
  const current = read(refreshAt + 1000);
  assert.equal(current.main.ordersAt, refreshAt);
  assert.equal(current.main.orderCount, 5);
  assert.equal(current.main.costBasis.orderCount, 5);
  assert.equal(current.main.partial, false);
  assert.deepEqual(current.due, []);
});
