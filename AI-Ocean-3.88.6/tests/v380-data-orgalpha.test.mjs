import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {adRooms} from '../orgalpha/src/orgalpha/ad-knowledge.mjs';
import {adManagementBasis, validAdRoom} from '../orgalpha/src/orgalpha/ad-management.mjs';
import {orderSamples, roomGroups, roomReport, saveOrders, visibleRooms} from '../orgalpha/src/orgalpha/center-rooms.mjs';
import {createCenterStore, flags} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createDecisionCapture, nativeAdSamples} from '../orgalpha/src/orgalpha/decision-capture.mjs';
import {parseRoomRow} from '../orgalpha/src/orgalpha/ocean-live.mjs';
import {createOrderResolver, resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {roomSample, sample} from '../orgalpha/src/orgalpha/risk.mjs';
import {separateSpend} from '../orgalpha/src/orgalpha/web/desk.js';

const day = '2026-12-18', at = Date.parse(day + 'T10:00:00+08:00');
const archiveAt = at + 21 * 60_000;
const accountIds = ['901', '902', '903'], host = {awemeId: 'ad_380', name: '归因测试'};
const policy = {mode: 'auto', adScope: 'room', ordersEnabled: false};

function collection(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  function record(time, status) {
    store.directory(accountIds.map(accountId => ({accountId, name: null})), time);
    for (const [index, account] of store.accounts().entries()) {
      const stamp = time - index * 1000;
      account.data.awemes = {at: stamp, rows: [host]};
      const row = parseRoomRow({room_id: '905', anchor_id: '906', aweme_id: host.awemeId, advertiser_id: account.accountId,
        room_create_time: day + ' 09:00:00', ...status,
        fields: {std_ad_cost_amount_td: '12.34', std_app_game_pay_cnt_td: 2}}, [host], day + ' 23:59:59');
      account.data.rooms = {at: stamp, day, ...roomReport([row, row], account, stamp, false)};
      store.save(account, flags.rooms);
    }
  }
  record(at, {room_status: 'LIVING'});
  const [group] = roomGroups(store.accounts(), at), point = orderSamples(group, at);
  const rows = [{...group.query, count: 17, partial: false, basis: {through: point.through, count: 17}}];
  assert.ok(saveOrders(store, [group], {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at, [point]));
  function snapshot(time, ordersEnabled) {
    const groups = roomGroups(store.accounts(), time);
    const rooms = visibleRooms(store, groups, new Set(accountIds), undefined, time, ordersEnabled);
    assert.equal(rooms.length, 1);
    return rooms[0];
  }
  function finish() {
    record(archiveAt, {room_status: 'END', room_finish_time: day + ' 10:05:00'});
    return snapshot(archiveAt, false);
  }
  return {db, read: ordersEnabled => snapshot(at, ordersEnabled), finish};
}

function view(room) {
  return {company: 'orgalpha', version: '2.0', asOf: room.observedAt, rooms: [room],
    accounts: accountIds.map(accountId => ({accountId, awemes: [host]})),
    health: {directoryAt: room.observedAt, directoryReady: true, ordersEnabled: false}};
}

test('企业甲停用企业订单后不采用旧实单，分户相同的广告回执仍按户累计', t => {
  const {read} = collection(t);
  const room = read(true);
  assert.partialDeepStrictEqual(room.costBasis, {orderCount: 17, spendFen: 3702});
  const settings = {...policy, adScope: 'account'};
  assert.partialDeepStrictEqual(resolveOrderAnalysis(room, {...settings, ordersEnabled: true}, at),
    {source: 'crm', count: 17, spendFen: 3702});
  assert.equal(resolveOrderAnalysis(room, {...settings, mode: 'crm'}, at).source, 'none');
  createOrderResolver().apply(room, settings, at, true);
  assert.partialDeepStrictEqual(room, {orderCount: null, ordersAt: null, costBasis: null,
    orderAnalysis: {source: 'ad', count: 6, spendFen: 3702, costFen: 617}});
  assert.partialDeepStrictEqual(adManagementBasis(view(room), room, at), {roomOnly: false, count: 6, spendFen: 3702});
});

test('企业甲三户同场只用一次整场消耗和付费，旧实单不改变结果', t => {
  const {read} = collection(t);
  for (const ordersEnabled of [true, false]) {
    for (const mode of ['auto', 'ad']) {
      const room = read(true);
      const resolver = createOrderResolver();
      const settings = {...policy, mode, ordersEnabled};
      assert.equal(resolver.read(room, {...settings, mode: 'crm'}, at, false).source, 'none');
      resolver.apply(room, settings, at, true);
      assert.partialDeepStrictEqual(room, {sessionSpendFen: 1234, costBasis: null,
        orderAnalysis: {source: 'ad', scope: 'room', count: 2, spendFen: 1234, costFen: 617, covered: 3}});
      assert.equal(room.orderCount, ordersEnabled ? 17 : null);
      assert.equal(separateSpend(room), false);
      delete room.adSamples;
      const sent = JSON.parse(JSON.stringify(room));
      const state = view(sent);
      assert.partialDeepStrictEqual(adManagementBasis(state, sent, at), {roomOnly: true, count: 2, spendFen: 1234});
      assert.equal(roomSample(state, sent.roomId, null, at).state.roomSpendFen, 1234);
      assert.equal(sample(state, {roomId: sent.roomId, accountId: accountIds[0]}, null, at).code, 'stale');
      assert.equal(adManagementBasis({...state, rooms: [sent, sent]}, sent, at), null);
      state.health.ordersEnabled = true;
      assert.equal(adManagementBasis(state, sent, at), null);
    }
  }
});

test('企业甲在播重复采集、下播重复归档后仅保留一场、一个原始读数', t => {
  const {db, read, finish} = collection(t);
  const capture = createDecisionCapture(db, 'orgalpha');
  const archive = createAdArchive(db);
  const resolver = createOrderResolver();
  const room = read(false);
  resolver.apply(room, policy, at, true);
  room[nativeAdSamples] = room.adSamples;
  delete room.adSamples;
  const live = adRooms(db, view(room), accountIds, at).get(room.roomId);
  assert.partialDeepStrictEqual(capture.observe(live, at), {spendFen: 1234, total: 2});
  assert.partialDeepStrictEqual(capture.observe(live, at), {spendFen: 1234, total: 2});
  const closed = finish();
  resolver.apply(closed, policy, archiveAt, true);
  archive.record([closed], archiveAt);
  archive.record([closed], archiveAt);
  const {rows} = archive.read(day, accountIds, archiveAt);
  assert.equal(rows.length, 1);
  assert.partialDeepStrictEqual(rows[0], {sessionSpendFen: 1234, orderCount: null,
    orderAnalysis: {source: 'ad', scope: 'room', count: 2, spendFen: 1234}});
  const saved = adRooms(db, view(closed), accountIds, archiveAt).get(room.roomId);
  assert.equal(saved.mature, true);
  const points = capture.read(saved, archiveAt);
  assert.equal(points.length, 1);
  assert.partialDeepStrictEqual(points[0], {spendFen: 1234, payments: 2});
});

test('企业甲整场回执的金额、次数或覆盖冲突时，不得借用旧实单或沿用整场汇总', t => {
  const {read} = collection(t);
  for (const change of [
    rows => { rows[1].fen++; }, rows => { rows[1].paid++; }, rows => rows.pop(),
    rows => { rows[1] = rows[0]; }, rows => { rows[1].at -= 60_000; },
  ]) {
    const room = read(true);
    change(room.adSamples);
    createOrderResolver().apply(room, policy, at, true);
    assert.partialDeepStrictEqual(room, {sessionSpendFen: null, orderAnalysis: {source: 'none', count: null}});
    assert.equal(room.adAttribution, undefined);
    assert.equal(adManagementBasis(view(room), room, at), null);
  }
});

test('企业甲整场核算失效后只保留观测期增量，清除旧的整场金额和口径', t => {
  const room = collection(t).read(true);
  const resolver = createOrderResolver();
  const settings = {...policy, ordersEnabled: true};
  resolver.apply(room, settings, at, true);
  assert.equal(room.adAttribution.scope, 'room');
  room.adSamples[1].paid++;
  room.adWindow = {from: at - 60_000, through: at, spendFen: 123, count: 1, covered: 3, total: 3};
  resolver.apply(room, settings, at, true);
  assert.partialDeepStrictEqual(room, {sessionSpendFen: null, costBasis: null,
    orderAnalysis: {source: 'ad', scope: 'window', count: 1, spendFen: 123}});
  assert.equal(room.adAttribution, undefined);
  assert.equal(adManagementBasis(view(room), room, at), null);
});

test('企业甲托管与决策记录拒绝核算后发生冲突的整场快照和原生采样', t => {
  const {read} = collection(t);
  for (const change of [
    room => { room.sessionSpendFen *= 3; }, room => { room.adSamples[0].paid++; },
    room => { room[nativeAdSamples] = room.adSamples; delete room.adSamples; room[nativeAdSamples][1].fen++; },
    room => { room.spendByAccount[2].fen++; }, room => { room.adAttribution = null; },
    room => { room.adAttribution = {...room.adAttribution, scope: 'account'}; },
  ]) {
    const room = read(false);
    createOrderResolver().apply(room, policy, at, true);
    assert.ok(validAdRoom(room, at));
    assert.ok(adManagementBasis(view(room), room, at));
    change(room);
    assert.equal(validAdRoom(room, at), false, String(change));
    assert.equal(adManagementBasis(view(room), room, at), null, String(change));
  }
});
