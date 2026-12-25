import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {adGrowthAllowed, adManagementBasis} from '../orgalpha/src/orgalpha/ad-management.mjs';
import {createOrderResolver} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {parseRoomRow} from '../orgalpha/src/orgalpha/ocean-live.mjs';
import {roomGroups, roomReport, visibleRooms} from '../orgalpha/src/orgalpha/center-rooms.mjs';
import {createDecisionCapture} from '../orgalpha/src/orgalpha/decision-capture.mjs';
import {roomSample, roomGrowthAllowed} from '../orgalpha/src/orgalpha/risk.mjs';
import {separateSpend} from '../orgalpha/src/orgalpha/web/desk.js';
import {createCenterStore as tdStore} from '../orgbravo/src/orgbravo/center-store.mjs';
import * as td from '../orgbravo/src/orgbravo/center-rooms.mjs';
import {validatedCostBasis} from '../orgbravo/src/orgbravo/cost-basis.mjs';

const day = '2026-12-17', now = Date.parse(day + 'T10:00:00+08:00');
const accounts = ['111', '222'];
const host = {awemeId: 'local_33', name: '本地主播'};
const goal = {targetCostFen: 1000, targetOrders: 20};
const base = {room_id: '333', anchor_id: '444', aweme_id: host.awemeId, room_status: 'LIVING',
  room_create_time: day + ' 09:00:00'};

function receipt(advertiser_id, fen, paid) {
  const fields = {std_ad_cost_amount_td: (fen / 100).toFixed(2), std_app_game_pay_cnt_td: paid};
  return parseRoomRow({...base, advertiser_id, fields}, [host], day + ' 23:59:59');
}

function directory(t, factory) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = factory(db);
  store.directory(accounts.map(accountId => ({accountId, name: null})), now);
  return {db, store};
}

function snapshot(t, adScope, values) {
  const {db, store} = directory(t, createCenterStore);
  for (const [i, row] of store.accounts().entries()) {
    const at = now - i * 1000;
    row.data.awemes = {at, rows: [host]};
    const report = receipt(row.accountId, ...values[i]);
    assert.throws(() => roomReport([report], {...row, accountId: accounts[1 - i]}, at, false));
    row.data.rooms = {at, day, ...roomReport([report, report], row, at, false)};
    store.save(row, 0);
  }
  const groups = roomGroups(store.snapshotAccounts(), now, {});
  const [room] = visibleRooms(store, groups, new Set(accounts), {}, now, false);
  createOrderResolver().apply(room, {mode: 'auto', ordersEnabled: false, adScope}, now, false);
  const samples = room.adSamples;
  delete room.adSamples;
  const view = JSON.parse(JSON.stringify({company: 'orgalpha', version: '2.0', asOf: now, rooms: [room],
    accounts: accounts.map(accountId => ({accountId, awemes: [host]})),
    health: {directoryAt: now, directoryReady: true, ordersEnabled: false}}));
  return {db, view, samples, room: view.rooms[0]};
}

test('企业甲同额同次数的分户与整场遵循显式口径，零消耗也能区分，复采同一户只计一次', t => {
  for (const scope of ['account', 'room']) {
    for (const fen of [0, 2000]) {
      const {view, room} = snapshot(t, scope, [[fen, 2], [fen, 2]]);
      const n = scope === 'account' ? 2 : 1;
      assert.equal(room.adAttribution.scope, scope);
      assert.deepEqual(Object.keys(room.adAttribution).sort(), ['digest', 'scope']);
      assert.ok(!('adAttribution' in room.orderAnalysis) && !('adSamples' in room));
      assert.equal(room.sessionSpendFen, n * fen);
      assert.equal(separateSpend(room), n === 2);
      room.spendByAccount.reverse();
      const basis = adManagementBasis(view, room, now);
      assert.deepEqual([basis.count, basis.spendFen, basis.roomOnly], [n * 2, n * fen, n === 1]);
      const {state} = roomSample(view, room.roomId, null, now);
      assert.equal(roomGrowthAllowed(state, goal), fen > 0);
    }
  }
});

test('企业甲多户不同金额同次数仍按户合计，整场回执不一致、缺字段或口径不明时停用放量', t => {
  const {view, room} = snapshot(t, 'account', [[2100, 2], [900, 2]]);
  assert.partialDeepStrictEqual(adManagementBasis(view, room, now), {spendFen: 3000, count: 4, costFen: 750});
  for (const [scope, rows] of [['room', [[2100, 2], [900, 2]]], ['room', [[900, 2], [900, 3]]],
    ['unknown', [[900, 2], [900, 2]]], ['account', [[900, 2], [900, null]]]]) {
    const {view, room} = snapshot(t, scope, rows);
    assert.equal(room.orderAnalysis.source, 'none');
    assert.equal(room.adAttribution, undefined);
    if (scope !== 'account') assert.equal(room.sessionSpendFen, null);
    assert.equal(roomSample(view, room.roomId, null, now).code, 'stale');
  }
});

test('企业甲拒绝重算整场、误去重分户、改付费与均价、篡改口径和跨场复用', t => {
  for (const scope of ['account', 'room']) {
    const {view, room, samples, db} = snapshot(t, scope, [[2000, 2], [2000, 2]]);
    const capture = createDecisionCapture(db, 'orgalpha');
    const binding = 'a'.repeat(64);
    const n = scope === 'account' ? 1 : 2;
    for (const change of [
      r => Object.assign(r.orderAnalysis, {spendFen: 2000 * n, count: 2 * n}),
      r => Object.assign(r.orderAnalysis, {count: r.orderAnalysis.count * 2, costFen: 500}),
      r => { r.adAttribution.scope = scope === 'room' ? 'account' : 'room'; },
      r => { delete r.adAttribution; }, r => { r.adAttribution.digest = 'a'.repeat(64); },
      r => { r.spendByAccount[1].at++; }, r => { r.roomId = '555'; }, r => { r.corrected = true; },
    ]) {
      const copy = structuredClone(view), [row] = copy.rooms;
      change(row);
      assert.equal(adManagementBasis(copy, row, now), null);
      assert.equal(roomSample(copy, row.roomId, null, now).code, 'stale');
    }
    const mismatched = {...room.orderAnalysis, spendFen: 2000 * n, count: 2 * n};
    assert.equal(capture.observe({...room, orderAnalysis: mismatched, binding, adSamples: samples}, now), undefined);
    assert.equal(capture.observe({...room, binding, adSamples: samples}, now).total, room.orderAnalysis.count);
  }
  for (const value of [null, '2', NaN, Infinity, 2.5]) {
    assert.equal(adGrowthAllowed({count: value, spendFen: 1000}, goal), false);
  }
});

test('企业乙同额消耗按户汇总，实单只采用同期企业订单回执，不取企业甲广告付费', t => {
  const {store} = directory(t, tdStore);
  for (const row of store.accounts()) {
    row.data.awemes = {at: now, rows: [host]};
    const report = receipt(row.accountId, 2000, 99);
    row.data.rooms = {at: now, day, ...td.roomReport([report], row, now, false)};
    store.save(row, 0);
  }
  const groups = td.roomGroups(store.accounts(), now);
  const [group] = groups, samples = td.orderSamples(group, now);
  const rows = [{...group.query, count: 3, partial: false, basis: {through: samples.through, count: 3}}];
  assert.ok(td.saveOrders(store, groups, {asOf: now, refreshAt: now + 80_000, rows, partial: false}, now, [samples]));
  const [room] = td.visibleRooms(store, td.roomGroups(store.accounts(), now), new Set(accounts), undefined, now, true);
  assert.partialDeepStrictEqual(validatedCostBasis(room, now), {spendFen: 4000, orderCount: 3});
  assert.ok(!('adAttribution' in room) && !('adSamples' in room) && !('orderAnalysis' in room));
});
