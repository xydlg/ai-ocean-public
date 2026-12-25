import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {updateAccount} from '../src/orgbravo/center.mjs';
import {createSpendCoverage} from '../src/orgbravo/center-coverage.mjs';
import {hasAwemes, orderSamples, roomGroups, saveOrders, visibleRooms} from '../src/orgbravo/center-rooms.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {buildAnalysis} from '../src/orgbravo/client-analysis.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {createMaintenance} from '../src/orgbravo/maintenance.mjs';
import {inspectManaged} from '../src/orgbravo/managed-policy.mjs';
import {sample} from '../src/orgbravo/risk.mjs';
import {liveGapSummary, pendingOrders, roomCostReadings, roomGap} from '../src/orgbravo/web/insights.js';

test('实单归属待核时仅展示已确认数，按户告警，补记后恢复完整核算，缺消耗不误报订单异常', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-orders-partial-')));
  const db = new DatabaseSync(join(directory, 'center.sqlite'));
  const day = '2026-12-14';
  let at = Date.parse(day + 'T12:00:00+08:00');
  const now = () => at;
  const signal = new AbortController().signal;
  const store = createCenterStore(db);
  const maintenance = createMaintenance({db, now, directory, signal});
  const learning = createLearning({db, scope: randomBytes(32).toString('hex'), now, demo: false});
  t.after(async () => {
    await maintenance.close();
    db.close();
    await rm(directory, {recursive: true, force: true});
  });
  const names = {A: '测试甲', B: '测试乙', C: '测试丙', D: '测试丁'};
  const ids = ['9101', '9102', '9103', '9104'];
  const startedAt = at - 90_000;
  store.directory(ids.map(accountId => ({accountId, name: null})), startedAt);
  for (const [index, row] of store.accounts().entries()) {
    const awemeId = Object.keys(names)[index];
    updateAccount(store, row, 'awemes', [{awemeId, name: names[awemeId]}], at, day, true);
    updateAccount(store, row, 'rooms', [{awemeId, roomId: String(7101 + index), anchorId: String(7201 + index),
      startedAt, status: 'LIVING', endedAt: null, ...(index < 3 && {reportedSpendFen: 500})}], at, day, true);
    store.save(row, 0);
  }
  const groups = () => roomGroups(store.accounts(), at, names);
  const alerts = () => maintenance.dispatch({deviceId: 'reader', allowedIds: ids, request: {action: 'list'}}).alerts;
  async function read(counts, pending) {
    const batch = groups(), samples = batch.map(group => orderSamples(group, at));
    const rows = batch.map(({query}, i) => ({...query, count: counts[i], partial: i < pending,
      ...(i >= pending && samples[i] && {basis: {through: samples[i].through, count: counts[i]}})}));
    saveOrders(store, batch, {asOf: at, refreshAt: at + 80_000, partial: pending > 0, rows}, at, samples);
    const coverage = createSpendCoverage(store.accounts(), at, hasAwemes);
    const rooms = visibleRooms(store, groups(), new Set(ids), names, at, true, coverage);
    const accounts = store.accounts().map(({accountId, data}) => ({accountId, awemes: data.awemes.rows,
      collectionStatus: 'live', costAt: at, costFen: 500, stale: false, detailAt: at,
      detail: {partial: false, standard: [], marketing: [], tasks: [], materials: []}}));
    const health = {directoryReady: true, directoryAt: at, ordersEnabled: true};
    const view = {company: 'orgbravo', version: '2.0', rooms, accounts, controlAccountIds: ids, asOf: at, health};
    await maintenance.tick(view);
    if (pending) {
      const legacy = {...view, rooms: rooms.map(room => {
        const row = {...room};
        delete row.ordersPartial;
        return row;
      })};
      const history = await learning.dispatch({action: 'overview'}, {view: legacy, signal});
      assert.ok(history.sessions.every(row => !Object.hasOwn(row, 'ordersPartial') && !row.complete));
    }
    const {sessions} = await learning.dispatch({action: 'overview'}, {view, signal});
    const analysis = room => buildAnalysis(view, room, at);
    return {view, rooms, sessions, analysis};
  }

  const first = await read([null, 3, 21, 0], 3);
  assert.deepEqual(alerts().map(row => [row.code, ...row.accountIds]).sort(),
    ids.slice(0, 3).map(id => ['order_abnormal', id]));
  assert.deepEqual(first.rooms.map(row => [row.orderCount, row.ordersPartial, row.partial, row.costBasis]),
    [[null, true, true, null], [3, true, true, null], [21, true, true, null], [0, undefined, true, null]]);
  assert.deepEqual(first.rooms.map(pendingOrders),
    ['实单总数待核实', '已确认 3 单，实单总数待核实', '已确认 21 单，实单总数待核实', null]);
  assert.deepEqual(first.rooms.map(room => room.spendComplete), [true, true, true, undefined]);
  assert.equal(liveGapSummary(first.view, at), '3 场实单待核、1 场消耗待核');
  assert.equal(liveGapSummary(first.view, at + 300_000), '4 场观测待更新');
  assert.equal(roomGap(first.rooms[3], true)[0], '消耗待核');
  assert.ok(visibleRooms(store, groups(), new Set(ids), names, at, false)
    .every(row => row.orderCount === null && !Object.hasOwn(row, 'ordersPartial')));
  for (const room of first.rooms.slice(0, 3)) {
    const {input, sample: evidence} = first.analysis(room);
    const prompt = JSON.parse(input);
    assert.equal(prompt.本场实单数, null);
    assert.equal(prompt.订单观测时间毫秒, null);
    assert.equal(prompt.核算实单数, undefined);
    assert.equal(evidence.orderCount, null);
    assert.equal(evidence.ordersPartial, true);
    assert.match(prompt.证据提示.join('。'), /订单回执不完整/u);
    const session = first.sessions.find(row => row.roomId === room.roomId);
    assert.deepEqual([session.orderCount, session.ordersPartial, session.complete, session.paired],
      [room.orderCount, true, false, null]);
    const grant = {roomId: room.roomId, accountId: room.accountIds[0]};
    assert.throws(() => inspectManaged(first.view, grant, at), {status: 409, message: /实单.*不完整/u});
    assert.equal(sample(first.view, grant, null, at).code, 'stale');
  }
  const spendGap = first.analysis(first.rooms[3]);
  assert.equal(JSON.parse(spendGap.input).本场实单数, 0);
  assert.equal(spendGap.sample.ordersPartial, undefined);
  assert.doesNotMatch(spendGap.warnings.join('。'), /订单回执不完整/u);
  assert.equal(roomCostReadings(first.view).costs.size, 0);
  assert.equal(roomCostReadings(first.view).estimates.size, 0);
  at += 80_000;
  const latest = await read([0, 4, 21, 0], 0);
  assert.equal(liveGapSummary(latest.view, at), '1 场消耗待核');
  assert.equal(roomGap(latest.rooms[0], true), null);
  assert.deepEqual(alerts(), []);
  assert.equal(roomCostReadings(latest.view).costs.size, 3);
  assert.deepEqual(latest.rooms.map(room => room.spendCoverage), ['confirmed', 'confirmed', 'confirmed', 'incomplete']);
  const unverified = visibleRooms(store, groups(), new Set(ids), names, at, true);
  assert.equal(roomCostReadings({...latest.view, rooms: unverified}).costs.size, 0);
  assert.ok(latest.rooms.every(room => !Object.hasOwn(room, 'ordersPartial')));
  assert.ok(latest.sessions.every(row => !Object.hasOwn(row, 'ordersPartial')));
  for (const room of latest.rooms.slice(0, 3)) {
    const prompt = JSON.parse(latest.analysis(room).input);
    assert.equal(prompt.本场实单数, room.orderCount);
    assert.equal(prompt.核算实单数, room.orderCount);
    assert.equal(pendingOrders(room), null);
    const grant = {roomId: room.roomId, accountId: room.accountIds[0]};
    assert.equal(sample(latest.view, grant, null, at).state.counters.orders, room.orderCount);
  }
});
