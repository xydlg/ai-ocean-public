import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createCenterStore, flags, freshMs} from '../src/orgalpha/center-store.mjs';
import {awemeRows, directoryRows} from '../src/orgalpha/center-reports.mjs';
import {createSnapshotGroups, orderSamples, roomGroups, roomReport, saveOrders, visibleRooms} from '../src/orgalpha/center-rooms.mjs';
import {parseRoomRow, selectRoomWindow} from '../src/orgalpha/ocean-live.mjs';
import {oceanPaths} from '../src/orgalpha/ocean-data.mjs';
import {parseOceanJson} from '../src/orgalpha/ocean-transport.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {testOutput} from './test-output.mjs';

const at = Date.parse('2026-12-17T10:15:00+08:00');
const day = beijingDay(at);
const one = '100000000000000001', two = '100000000000000002';
const identity = {awemeId: 'dd04', name: '测试主播'};
const raw = {room_id: '7888888888888888888', anchor_id: '1234567899876543210',
  aweme_id: identity.awemeId, room_create_time: '2026-12-17 09:00:00', room_status: 'LIVING'};
const closed = {room_status: 'END', room_finish_time: '2026-12-17 10:10:00'};
const policy = {mode: 'auto', adScope: 'account'};

function receipt(spend, paid, room) {
  const fields = {std_ad_cost_amount_td: spend, std_app_game_pay_cnt_td: paid};
  const bytes = Buffer.from(JSON.stringify({...raw, ...room, fields}));
  return parseRoomRow(parseOceanJson(bytes, oceanPaths.rooms), [identity], day + ' 23:59:59');
}

function initialize(db, ids) {
  const store = createCenterStore(db);
  store.directory(directoryRows(ids.map(accountId => ({accountId, company: 'orgalpha'}))), at - 7_200_000);
  for (const account of store.accounts()) {
    account.data.awemes = {at: at - 100_000, rows: awemeRows([identity])};
    store.save(account, 0);
  }
  return store;
}

function memory(t, ids) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return initialize(db, ids);
}

function record(store, accountId, rows, stamp) {
  const account = store.accounts().find(item => item.accountId === accountId);
  const day = beijingDay(stamp);
  const report = roomReport(selectRoomWindow(rows, day), account, stamp, false);
  account.data.rooms = {at: stamp, checkedAt: stamp, day, ...report};
  store.save(account, flags.rooms);
}

function views(store, ids, stamp, names) {
  const groups = createSnapshotGroups(names ?? {})(store.snapshotAccounts(), stamp);
  return visibleRooms(store, groups, new Set(ids), names ?? {}, stamp, !!names);
}

test('真实 SQLite 重开后保留各户原生付费、精确分值和各自时间，未绑定实单仍可按户分析', t => {
  const root = join(testOutput, '04');
  mkdirSync(root, {recursive: true, mode: 0o700});
  const directory = mkdtempSync(join(root, 'sqlite-'));
  const path = join(directory, 'center.sqlite');
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  let db = new DatabaseSync(path);
  let store = initialize(db, [one, two]);
  record(store, one, [receipt('12.34', '3.0')], at - 15_000);
  record(store, two, [receipt(0, 0)], at);
  db.close();
  db = new DatabaseSync(path);
  t.after(() => db.close());
  store = createCenterStore(db);
  const [room] = views(store, [one, two], at);
  assert.equal(room.adEligible, true);
  assert.equal(room.orderCount, null);
  assert.equal(room.costBasis, null);
  assert.equal(room.dataIssue, 'binding');
  assert.deepEqual(room.adSamples, [
    {accountId: one, at: at - 15_000, fen: 1234, paid: 3},
    {accountId: two, at, fen: 0, paid: 0},
  ]);
  const analysis = resolveOrderAnalysis(room, policy, at);
  assert.deepEqual([analysis.source, analysis.scope, analysis.count, analysis.spendFen, analysis.covered, analysis.total],
    ['ad', 'room', 3, 1234, 2, 2]);
  assert.equal(resolveOrderAnalysis(room, {...policy, adScope: 'unknown'}, at).source, 'none');
});

test('空值、占位符、缺行和缺消耗不补零，不把旧房间值或日报值拼入新回执', t => {
  const store = memory(t, [one, two]);
  record(store, one, [receipt('10', 2)], at);
  record(store, two, [receipt('12', 3)], at);
  let stamp = at;
  for (const paid of [undefined, null, '', '-']) {
    const row = receipt('13', paid);
    assert.equal(Object.hasOwn(row, 'reportedPaid'), false);
    record(store, two, [row], ++stamp);
    const [room] = views(store, [one, two], stamp);
    assert.equal(room.adEligible, true);
    assert.deepEqual(room.adSamples, [{accountId: one, at, fen: 1000, paid: 2}]);
    const result = resolveOrderAnalysis(room, policy, stamp);
    assert.deepEqual([result.source, result.covered, result.total, result.count], ['none', 1, 2, null]);
  }
  store.point(two, '', day, at - 4_500_000, 0);
  store.point(two, '', day, stamp + 1, 6000);
  record(store, two, [receipt(undefined, 6)], ++stamp);
  assert.equal(views(store, [one, two], stamp)[0].adSamples.length, 1);
  record(store, two, [], ++stamp);
  assert.equal(views(store, [one, two], stamp)[0].adEligible, false);
});

test('当次明确付费为零，保留本场消耗且平均成本为空', t => {
  const store = memory(t, [one]);
  record(store, one, [receipt(35.11, '0')], at);
  const [room] = views(store, [one], at);
  const analysis = resolveOrderAnalysis(room, policy, at);
  assert.deepEqual([analysis.source, analysis.count, analysis.spendFen, analysis.costFen], ['ad', 0, 3511, null]);
});

test('拒绝负数、小数、非数字、不安全整数、重复矛盾及其他企业或广告户的回执', t => {
  const store = memory(t, [one]);
  for (const bad of [-1, 1.5, '2.1', true, ' ', '9007199254740992']) {
    assert.throws(() => receipt(1, bad));
    assert.throws(() => record(store, one, [{...receipt(1, 1), reportedPaid: bad}], at));
  }
  assert.throws(() => record(store, one, [receipt(1, 0), receipt(1, 1)], at));
  assert.throws(() => record(store, one, [{...receipt(1, 1), company: 'other'}], at));
  assert.throws(() => record(store, one, [{...receipt(1, 1), accountId: two}], at));
});

test('设备对子集有权时仅返回获权户样本，关联户漏报、状态不一或归属不明时禁用整场', t => {
  const store = memory(t, [one, two]);
  record(store, one, [receipt(12, 2)], at);
  record(store, two, [receipt(23, 4)], at);
  const [partial] = views(store, [one], at);
  assert.equal(partial.adEligible, false);
  assert.deepEqual(partial.adSamples, [{accountId: one, at, fen: 1200, paid: 2}]);
  assert.equal(JSON.stringify(partial).includes(two), false);
  assert.equal(resolveOrderAnalysis(partial, policy, at).source, 'none');
  assert.deepEqual(views(store, [], at), []);
  record(store, two, [receipt(24, 5, {room_status: 'PAUSE'})], at + 1);
  assert.equal(views(store, [one, two], at + 1)[0].adEligible, false);
  record(store, two, [], at + 2);
  record(store, two, [{...receipt(25, 5), anchorId: null}], at + 3);
  assert.equal(views(store, [one, two], at + 3)[0].adEligible, false);
  record(store, two, [], at + 4);
  record(store, two, [receipt(26, 5, {anchor_id: '888'})], at + 5);
  assert.deepEqual(views(store, [one, two], at + 5), []);
});

test('采集名册的应有户缺失，或手选户复核失败时，不因实单未接入放宽权限', t => {
  const store = memory(t, [one, two]);
  for (const id of [one, two]) record(store, id, [receipt(3, 0)], at);
  const requestedAccountsByAweme = new Map([[identity.awemeId, new Set([one, two])]]);
  const accounts = store.accounts().map(account => ({...account, requestedAccountsByAweme,
    selectedAwemes: new Set([identity.awemeId]), roomsVerified: true}));
  const eligible = rows => visibleRooms(store, roomGroups(rows, at, {}), new Set([one, two]), {}, at, false)[0].adEligible;
  assert.equal(eligible(accounts), true);
  assert.equal(eligible(accounts.slice(0, 1)), false);
  accounts[1].data.rooms.failedManualAwemeIds = [identity.awemeId];
  assert.equal(eligible(accounts), false);
  delete accounts[1].data.rooms.failedManualAwemeIds;
  accounts[1].data.awemes.failures = 1;
  assert.equal(eligible(accounts), false);
});

test('同号重叠开播即使没有 CRM 也停用，先后两场独立，跨日只保留本场值', t => {
  const store = memory(t, [one]);
  const other = {room_id: '999', room_create_time: '2026-12-16 23:59:20'};
  record(store, one, [receipt(1, 0), receipt(99, 20, other)], at);
  const overlap = views(store, [one], at);
  assert.equal(overlap.length, 2);
  assert.ok(overlap.every(room => room.adEligible === false));
  record(store, one, [receipt(2, 1), receipt(100, 21,
    {...other, ...closed, room_finish_time: '2026-12-17 09:00:00'})], at + 1);
  const consecutive = views(store, [one], at + 1);
  assert.equal(consecutive.length, 2);
  assert.ok(consecutive.every(room => room.adEligible));
  assert.deepEqual(consecutive.map(room => room.adSamples[0].paid), [1, 21]);
  assert.deepEqual(consecutive.map(room => room.adSamples[0].fen), [200, 10000]);
});

test('消耗取最高值，付费回退与同一时间矛盾回执仍不可用', t => {
  const store = memory(t, [one]);
  const observe = (fen, paid, stamp) => {
    record(store, one, [receipt(fen, paid)], stamp);
    return views(store, [one], stamp)[0];
  };
  assert.equal(observe(5, 5, at).adSamples.length, 1);
  assert.equal(observe(6, undefined, at + 1).adSamples.length, 0);
  assert.equal(observe(7, 4, at + 2).adSamples.length, 0);
  assert.equal(observe(8, 5, at + 3).adSamples.length, 1);
  assert.equal(observe(8, 6, at + 3).adSamples.length, 0);
  const lower = observe(7, 7, at + 4);
  assert.deepEqual(lower.adSamples, [{accountId: one, fen: 800, rawFen: 700, paid: 7, at: at + 4}]);
  assert.equal(lower.reportRegressed, undefined);
  assert.deepEqual(observe(9, 8, at + 5).adSamples, [{accountId: one, fen: 900, paid: 8, at: at + 5}]);
});

test('下播后漏报和过期不延长采样时间，后续补记采信最新原生值', t => {
  const store = memory(t, [one]);
  record(store, one, [receipt(12, 3, closed)], at);
  record(store, one, [], at + 5_000);
  const [missing] = views(store, [one], at + 5_000);
  assert.equal(missing.observedAt, at);
  assert.equal(missing.adEligible, false);
  assert.deepEqual(missing.adSamples, []);
  record(store, one, [receipt(12, 4, closed)], at + 20_000);
  const [revised] = views(store, [one], at + 20_000);
  assert.deepEqual(revised.adSamples, [{accountId: one, at: at + 20_000, fen: 1200, paid: 4}]);
  const [stale] = views(store, [one], at + 20_000 + freshMs);
  assert.equal(stale.adEligible, false);
  assert.deepEqual(stale.adSamples, []);
});

test('在播整行漏报后不能用回退的付费次数恢复核算，其他场次不继承原场峰值', t => {
  const store = memory(t, [one]);
  record(store, one, [receipt(20, 5)], at);
  record(store, one, [], at + 1);
  assert.deepEqual(views(store, [one], at + 1), []);
  record(store, one, [receipt(21, 1)], at + 2);
  assert.deepEqual(views(store, [one], at + 2)[0].adSamples, []);
  record(store, one, [receipt(25, 6)], at + 3);
  assert.equal(views(store, [one], at + 3)[0].adSamples[0].paid, 6);
  record(store, one, [], at + 4);
  record(store, one, [receipt(10, 7)], at + 5);
  assert.deepEqual(views(store, [one], at + 5)[0].adSamples, [{accountId: one, fen: 2500, rawFen: 1000, paid: 7, at: at + 5}]);
  record(store, one, [receipt(2, 1, {room_id: '1212'})], at + 6);
  assert.deepEqual(views(store, [one], at + 6)[0].adSamples, [{accountId: one, fen: 200, paid: 1, at: at + 6}]);
});

test('付费次数不改写实单，已核实的零实单优先于同期广告付费', t => {
  const store = memory(t, [one]);
  const names = {[identity.awemeId]: identity.name};
  record(store, one, [receipt(12, 3, closed)], at);
  const groups = roomGroups(store.accounts(), at, names);
  const [group] = groups;
  saveOrders(store, groups, {asOf: at, partial: false, rows: [{...group.query, count: 0, partial: false}]},
    at, [orderSamples(group, at)]);
  const [room] = views(store, [one], at, names);
  assert.equal(room.adSamples[0].paid, 3);
  assert.equal(room.orderCount, 0);
  assert.equal(room.costBasis.orderCount, 0);
  assert.equal(resolveOrderAnalysis(room, policy, at).source, 'crm');
  record(store, one, [receipt(12, 2, closed)], at + 1);
  const [revised] = views(store, [one], at + 1, names);
  assert.deepEqual(revised.adSamples, []);
  assert.deepEqual(revised.costBasis, room.costBasis);
});
