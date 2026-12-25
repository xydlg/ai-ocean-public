import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {agentBaseline, agentOutcome} from '../src/orgbravo/agent-outcome.mjs';
import {createSpendCoverage} from '../src/orgbravo/center-coverage.mjs';
import {hasAwemes, orderSamples, roomGroups, roomRows, saveOrders, visibleRooms} from '../src/orgbravo/center-rooms.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';

const minute = 60_000;
const startedAt = Date.parse('2026-12-01T10:00:00+08:00');
const start = startedAt + 30 * minute - 15_000, end = start + 10 * minute;
const roomId = '9807771234567890003', accountIds = ['9807771234567890001', '9807771234567890002'];
const identity = {roomId, anchorId: '9807771234567890004', awemeId: 'alpha', name: '合成主播甲', startedAt};
const event = {id: '00000000-0000-4000-8000-000000007017', kind: 'decision', roomId, accountIds, at: start,
  model: '测试模型', action: 'pause', reason: '复核整场成本', targetCostFen: 500, expectedSpendFen: 900, expectedOrders: 7};
const unavailable = status => ({status, through: null, spendFen: null, orders: null, costPerOrderFen: null});

function snapshot(through, spendFen, orders, options = {}) {
  using db = new DatabaseSync(':memory:');
  const store = createCenterStore(db);
  store.directory(accountIds.map(accountId => ({accountId, name: '合成户'})), startedAt);
  const status = options.status ?? 'LIVING';
  function report(at, total) {
    const accounts = store.accounts();
    for (const [i, account] of accounts.entries()) {
      const row = {...identity, status, endedAt: status === 'END' ? through : null,
        reportedSpendFen: i ? Math.floor(total / 2) : Math.ceil(total / 2)};
      const rows = options.overlap ? [row, {...row, roomId: '9807771234567890005'}] : [row];
      account.data.awemes = {at, rows: [{awemeId: identity.awemeId, name: identity.name}]};
      account.data.rooms = {at, rows: roomRows(rows, account, at, false)};
      store.save(account, 0);
    }
    return roomGroups(accounts, at);
  }
  const [group] = report(through, spendFen);
  const asOf = options.latestOrders === undefined ? through : through + 5000;
  if (group.query && orders !== null) {
    const row = {...group.query, count: options.latestOrders ?? orders, partial: false};
    if (status !== 'END') row.basis = {through, count: orders};
    saveOrders(store, [group], {partial: false, rows: [row], asOf}, asOf, [orderSamples(group, through)]);
  }
  const now = options.latestSpend === undefined ? asOf : options.latestAt ?? through + 30_000;
  if (options.latestSpend !== undefined) report(now, options.latestSpend);
  const accounts = store.snapshotAccounts();
  const groups = roomGroups(accounts, now);
  const coverage = createSpendCoverage(accounts, now, hasAwemes);
  return visibleRooms(store, groups, new Set(options.allowed ?? accountIds), undefined, now, true, coverage)[0];
}

function decision(input) {
  const baseline = agentBaseline(snapshot(start, 1000, 2), input, start);
  return {...input, baseline, receivedAt: start};
}

test('两户消耗和实单先后更新，只按同期截止核算，判断不受展示取整、预估或建议动作影响', () => {
  const initial = snapshot(start, 1000, 2, {latestSpend: 1100, latestOrders: 3});
  const receivedAt = start + 30_000;
  const baseline = agentBaseline(initial, event, receivedAt);
  assert.deepEqual(baseline, {stage: 'opening', band: 'within', through: start, spendFen: 1000, orders: 2});
  const row = {...event, baseline, receivedAt};
  const room = snapshot(end, 2501, 5, {latestSpend: 2600, latestOrders: 7});
  assert.equal(room.sessionSpendFen, 2600);
  assert.equal(room.orderCount, 7);
  assert.deepEqual(agentOutcome(row, room, end + 30_000),
    {status: 'over', through: end, spendFen: 1501, orders: 3, costPerOrderFen: 500});
});

test('按同期截止区分稳定期和后期，零单、缺目标和超标分别标记', () => {
  const steady = startedAt + 30 * minute, late = startedAt + 120 * minute;
  assert.deepEqual(agentBaseline(snapshot(steady, 1001, 2), {...event, at: steady}, steady),
    {stage: 'steady', band: 'over', through: steady, spendFen: 1001, orders: 2});
  assert.deepEqual(agentBaseline(snapshot(late, 1000, 0), {...event, at: late}, late),
    {stage: 'late', band: 'zero', through: late, spendFen: 1000, orders: 0});
  const noGoal = {...event};
  delete noGoal.targetCostFen;
  const row = decision(noGoal);
  assert.equal(row.baseline.band, 'unknown');
  assert.deepEqual(agentOutcome(row, snapshot(end, 1999, 4), end),
    {status: 'unknown', through: end, spendFen: 999, orders: 2, costPerOrderFen: 500});
});

test('截至满 10 分钟才核算，允许延至第 12 分钟含下播终值，过期不补算', () => {
  const row = decision(event), last = end + 2 * minute;
  const early = snapshot(end - 1, 1500, 3);
  assert.equal(agentOutcome(row, null, end - 1), null);
  assert.equal(agentOutcome(row, early, end), null);
  assert.deepEqual(agentOutcome(row, early, last + 1), unavailable('unknown'));
  for (const [through, status] of [[end, 'LIVING'], [last, 'END']]) {
    assert.deepEqual(agentOutcome(row, snapshot(through, 1500, 3, {status}), through),
      {status: 'within', through, spendFen: 500, orders: 1, costPerOrderFen: 500});
  }
  assert.deepEqual(agentOutcome(row, snapshot(last + 1, 1500, 3), last + 1), unavailable('unknown'));
  assert.deepEqual(agentOutcome(row, snapshot(end, 1500, 3), end + 5 * minute), unavailable('unknown'));
});

test('明确零单不推算成本，零消耗有实单也不判达标', () => {
  const row = decision(event);
  assert.deepEqual(agentOutcome(row, snapshot(end, 1200, 2), end),
    {status: 'zero', through: end, spendFen: 200, orders: 0, costPerOrderFen: null});
  assert.deepEqual(agentOutcome(row, snapshot(end, 1000, 5), end),
    {status: 'unknown', through: end, spendFen: 0, orders: 3, costPerOrderFen: null});
});

test('两户在原采样三十秒后回报较低消耗，保留各户峰值和原同期核算截止', () => {
  const room = snapshot(end, 1500, 3, {latestSpend: 1400});
  assert.equal(Object.hasOwn(room, 'reportRegressed'), false);
  assert.equal(room.sessionSpendFen, 1500);
  assert.deepEqual(room.spendByAccount, accountIds.map(accountId => ({accountId, at: end + 30_000, fen: 750})));
  assert.deepEqual(agentOutcome(decision(event), room, end + 30_000),
    {status: 'within', through: end, spendFen: 500, orders: 1, costPerOrderFen: 500});
});

test('暂停、同主播重叠、同刻读数冲突、回退、订正和不完整证据均不能用于正常观察', () => {
  const row = decision(event), room = snapshot(end, 1500, 3);
  const regression = snapshot(end, 1500, 3, {latestSpend: 1400, latestAt: end});
  assert.equal(regression.reportRegressed, true);
  for (const [status, current] of [
    ['confounded', snapshot(end, 1500, 3, {status: 'PAUSE'})],
    ['confounded', snapshot(end, 1500, 3, {overlap: true})],
    ['corrected', regression],
    ['corrected', {...room, corrected: true}],
    ['unknown', snapshot(end, 1500, 3, {allowed: accountIds.slice(1)})],
    ['unknown', snapshot(end, 1500, null)],
    ['unknown', {...room, costBasis: null}],
    ['unknown', {...room, spendCoverage: 'unknown'}],
    ['unknown', {...room, spendCoverage: 'incomplete'}],
    ['unknown', {...room, orderScope: undefined}],
    ['unknown', {...room, spendScope: undefined}],
    ['unknown', {...room, roomId: '9807771234567890005'}],
    ['unknown', null],
  ]) {
    assert.equal(agentBaseline(current, {...event, at: end}, end + 30_000), null);
    assert.deepEqual(agentOutcome(row, current, end + 30_000), unavailable(status));
  }
  assert.deepEqual(agentOutcome(row, snapshot(end, 999, 3), end), unavailable('corrected'));
  assert.deepEqual(agentOutcome(row, snapshot(end, 1500, 1), end), unavailable('corrected'));
  assert.equal(agentBaseline(room, event, end + 2 * minute + 1), null);
  assert.equal(agentBaseline(snapshot(end, 1500, 3, {status: 'END'}), event, end), null);
  assert.deepEqual(agentOutcome({...row, baseline: null}, room, end), unavailable('unknown'));
  assert.deepEqual(agentOutcome({...row, receivedAt: start - 1}, room, end), unavailable('unknown'));
});
