import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createOrderBinding} from '../src/orgbravo/center-rooms.mjs';
import {createTimeline} from '../src/orgbravo/timeline.mjs';
import {spendIntervals} from '../src/orgbravo/web/desk.js';

const minute = 60_000;
const start = Date.parse('2026-12-14T19:20:00+08:00');
const awemeId = 'test_anchor';
const ids = ['91234567891234', '91234567891235'];

function point(offset, partial) {
  return {at: start + offset * minute, sessionSpendFen: offset * 20, orderCount: offset, partial};
}

function history(t, offsets, last) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const orderBinding = createOrderBinding({orderNames: {[awemeId]: '测试主播'}});
  let at = start;
  const open = () => createTimeline({db, now: () => at, orderBinding});
  const timeline = open();
  let state;
  for (const offset of offsets) {
    const sample = point(offset, false);
    at = sample.at;
    const room = {roomId: '92345678901', anchorId: '93456789012', awemeId, accountIds: [...ids],
      status: 'LIVING', startedAt: start, endedAt: null, observedAt: at, ordersAt: at,
      sessionSpendFen: sample.sessionSpendFen, orderCount: sample.orderCount, partial: false};
    if (offset === offsets.at(-1)) Object.assign(room, last);
    state = {company: 'orgbravo', asOf: at, rooms: [room], accounts: ids.map(accountId => ({accountId, awemes: [{awemeId}]})),
      health: {directoryReady: true, directoryAt: at, ordersEnabled: true, directory: {accounts: 2, awemes: 2, rooms: 2}}};
    timeline.record(state);
  }
  return {open, timeline, state: timeline.attach(state)};
}

function speeds(room) {
  assert.ok(Array.isArray(room.chartTrend), '应提供独立的图表采样');
  return spendIntervals(room).filter(row => row.fen !== null);
}

test('两次短中断保留中断前、两次中断之间和恢复后的速度，操作对照仍按五分钟标记缺口', t => {
  const {state} = history(t, [0, 1, 2, 4, 5, 6, 8, 9, 10]);
  const [room] = state.rooms;
  assert.deepEqual(room.trend, [point(0, false), point(5, true), point(10, true)]);
  const intervals = speeds(room);
  assert.deepEqual(room.chartTrend.filter(row => row.partial), [point(4, true), point(8, true)]);
  const segments = [[0, 2], [5, 6], [9, 10]];
  const covered = intervals.map(({from, through, fen}) => {
    assert.equal(fen, 20);
    return segments.findIndex(([a, b]) => from >= start + a * minute && through <= start + b * minute);
  });
  assert.deepEqual(new Set(covered), new Set([0, 1, 2]));
  assert.deepEqual(spendIntervals({...room, trend: []}), []);
  assert.deepEqual(spendIntervals({...room, trend: room.trend.slice(1)}).map(row => row.fen), [null]);
});

test('长时间中断后只用恢复后的连续完整采样计算速度，重建趋势实例后须先核实同场', t => {
  const {open, state} = history(t, [0, 15, 148, 149, 150]);
  const [room] = state.rooms;
  assert.deepEqual(room.trend, [point(148, true), point(150, false)]);
  assert.deepEqual(speeds(room), [{from: point(149, false).at, through: point(150, false).at, fen: 20}]);
  const expected = room.chartTrend;
  const reopened = open();
  assert.equal(reopened.attach(state).rooms[0].chartTrend, undefined);
  reopened.record(state);
  assert.deepEqual(reopened.attach(state).rooms[0].chartTrend, expected);
});

test('订单暂缺时保留核实过的消耗区间，不下发历史单量，也不跨缺口算速度', t => {
  const {timeline, state} = history(t, [0, 1, 2, 3, 4], {ordersAt: null, orderCount: null,
    partial: true, spendComplete: true});
  const [room] = state.rooms;
  assert.deepEqual(speeds(room), [{from: start, through: start + 3 * minute, fen: 20}]);
  assert.ok([...room.trend, ...room.chartTrend].every(row => row.partial && row.orderCount === null));
  assert.equal(spendIntervals(room).at(-1).fen, null);
  for (const change of [{spendComplete: false}, {dataIssue: 'coverage'}, {reportRegressed: true}]) {
    const view = structuredClone(state);
    Object.assign(view.rooms[0], change);
    assert.equal(timeline.attach(view).rooms[0].chartTrend, undefined);
    assert.deepEqual(spendIntervals(view.rooms[0]), []);
  }
});

test('采集异常、设备少户或抖音号失效时清除已附加的图表采样', t => {
  const {timeline, state} = history(t, [0, 1, 3, 4, 5]);
  assert.ok(state.rooms[0].chartTrend?.length);
  for (const change of [
    view => { view.health.collectorError = '读取失败'; },
    view => { view.accounts.pop(); view.rooms[0].accountIds.pop(); },
    view => { view.accounts[0].awemes[0].valid = false; },
  ]) {
    const view = structuredClone(state);
    change(view);
    const [room] = timeline.attach(view).rooms;
    assert.equal(room.chartTrend, undefined);
    assert.equal(room.trend, undefined);
  }
});
