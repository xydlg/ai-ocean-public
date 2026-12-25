import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../orgalpha/src/simple/today-live-rooms-time.mjs';
import {createCenterStore, dayMs, flags, freshMs} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createCenterSelection} from '../orgalpha/src/orgalpha/center-selection.mjs';
import {createSelection} from '../orgalpha/src/orgalpha/selection.mjs';
import {retainLimit, updateAccount} from '../orgalpha/src/orgalpha/center.mjs';
import {roomGroups, visibleRooms} from '../orgalpha/src/orgalpha/center-rooms.mjs';
import {parseRoomRow} from '../orgalpha/src/orgalpha/ocean-live.mjs';
import {createOrderResolver} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {adManagementBasis} from '../orgalpha/src/orgalpha/ad-management.mjs';
import {roomGrowthAllowed, roomSample} from '../orgalpha/src/orgalpha/risk.mjs';

const start = Date.parse('2026-12-17T10:00:00+08:00');
const a = '401', b = '402', roomId = '403', anchorId = '404', awemeId = 'dd_peak';
const hosts = [{awemeId}, {awemeId: 'dd_other'}];
const policy = {mode: 'ad', adScope: 'account', ordersEnabled: false, targetCostFen: 6000, targetCount: 20};
const goal = {targetCostFen: policy.targetCostFen, targetOrders: policy.targetCount};
const receipt = (yuan, paid, extra) => parseRoomRow({room_id: roomId, anchor_id: anchorId, aweme_id: awemeId,
  room_status: 'LIVING', room_create_time: '2026-12-17 09:00:00', ...extra,
  fields: {std_ad_cost_amount_td: yuan, std_app_game_pay_cnt_td: paid}}, hosts, '2026-12-17 23:59:59');

function fixture(t, ids) {
  const folder = mkdtempSync(join(import.meta.dirname, 'dd-peaks-'));
  let at = start, db, store, selection, scope, resolver;
  const now = () => at;
  const directory = ids.map(accountId => ({accountId, name: null}));
  function open() {
    db?.close();
    db = new DatabaseSync(join(folder, 'center.sqlite'));
    store = createCenterStore(db);
    selection = createSelection({db, now});
    scope = createCenterSelection(selection, retainLimit);
    resolver = createOrderResolver();
  }
  t.after(() => { db.close(); rmSync(folder, {recursive: true, force: true}); });
  const accounts = () => store.accounts().map(({accountId, data}) => ({accountId, awemes: data.awemes.rows}));
  function select(handle, accountIds) {
    selection.dispatch({deviceId: 'admin', authorize: () => ids.every(store.exists), summary: {accounts: accounts(), rooms: []},
      request: {action: 'save', version: selection.version(), awemeId: handle, enabled: !!accountIds.length, accountIds}});
  }
  function authorize(id, rows) {
    const account = store.accounts().find(row => row.accountId === id);
    updateAccount(store, account, 'awemes', rows, at, beijingDay(at), false);
    store.save(account, flags.awemes);
  }
  const projected = () => scope.accounts(store.accounts(), at);
  function view() {
    const rooms = visibleRooms(store, roomGroups(projected(), at, {}), new Set(ids), {}, at, false);
    for (const room of rooms) resolver.apply(room, policy, at, true);
    return {company: 'orgalpha', version: '2.0', asOf: at, rooms, accounts: accounts(),
      health: {directoryReady: true, directoryAt: at, ordersEnabled: false}};
  }
  function observe(...reports) {
    at += 1000;
    assert.equal(reports.length, ids.length);
    for (const [i, account] of projected().entries()) {
      const previous = account.data.rooms;
      const rows = reports[i] ? [reports[i]] : [];
      updateAccount(store, account, 'rooms', rows, at, beijingDay(at), false);
      scope.updated(account, previous, at, beijingDay(at));
      store.save(account, flags.rooms);
    }
    return view();
  }
  function regrant(delay = 0) {
    const [old] = projected();
    store.directory(directory.slice(1), ++at);
    assert.equal(store.data(a), null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM dd_detached_ad_peaks').get().n, 1);
    open();
    at += delay;
    store.directory(directory, ++at);
    assert.equal(db.prepare('SELECT count(*) AS n FROM dd_detached_ad_peaks').get().n, 0);
    assert.throws(() => store.save(old, flags.rooms), {status: 409});
    assert.deepEqual(store.data(a).awemes.rows, []);
    assert.deepEqual(store.data(a).rooms.rows, []);
    authorize(a, hosts);
    assert.equal(projected()[0].liveAwemes.size, 0);
  }
  open();
  store.directory(directory, at);
  for (const id of ids) authorize(id, hosts);
  select(awemeId, ids);
  return {observe, view, open, select, regrant, authorize, now, projected, data: () => store.data(a),
    advance(ms) { at += ms; }};
}

function blocked(view) {
  const [room] = view.rooms;
  assert.equal(room.orderAnalysis.source, 'none');
  assert.equal(room.orderAnalysis.count, null);
  assert.equal(room.adSamples.some(row => row.accountId === a), false);
  assert.equal(adManagementBasis(view, room, view.asOf), null);
  assert.deepEqual(roomSample(view, room.roomId, null, view.asOf), {code: 'stale'});
}

function measured(view, fen, paid) {
  const [room] = view.rooms;
  assert.partialDeepStrictEqual(adManagementBasis(view, room, view.asOf), {count: paid, spendFen: fen, through: view.asOf});
  const {state} = roomSample(view, room.roomId, null, view.asOf);
  assert.equal(roomGrowthAllowed(state, goal), !!fen && !!paid);
}

for (const step of ['连续采集', '中心重启', '广告户撤权再授权', '抖音号解绑再授权']) {
  test('企业甲选户漏报后缺开播时间，' + step + '仍按原场累计峰值限制放量，实报追平后恢复', t => {
    const f = fixture(t, [a]);
    measured(f.observe(receipt(100, 5)), 10000, 5);
    const original = f.data().liveAdPeaks;
    assert.deepEqual(f.observe(null).rooms, []);
    const incomplete = f.observe(receipt(101, 1, {room_create_time: '-'}));
    blocked(incomplete);
    assert.equal(incomplete.rooms[0].startedAt, null);
    assert.equal(f.projected()[0].liveAwemes.size, 0);
    if (step === '中心重启') f.open();
    if (step === '广告户撤权再授权') f.regrant();
    if (step === '抖音号解绑再授权') {
      f.authorize(a, []);
      f.open();
      f.authorize(a, hosts);
    }
    const kept = f.data().liveAdPeaks;
    blocked(f.observe(receipt(102, 2)));
    assert.deepEqual(kept, original);
    assert.equal(f.data().rooms.rows[0].reportedPaid, 2);
    assert.equal(f.data().liveAdPeaks[0].paid, 5);
    f.open();
    blocked(f.observe(receipt(103, 4)));
    measured(f.observe(receipt(104, 5)), 10400, 5);
  });
}

test('同场各户消耗独立保峰，缺报或付费下降不因其他户增长而放行', t => {
  const f = fixture(t, [a, b]);
  measured(f.observe(receipt(100, 5), receipt(0, 0)), 10000, 5);
  f.observe(null, receipt(10, 1));
  f.observe(receipt(90, 1, {room_create_time: null}), receipt(200, 50));
  const before = f.observe(receipt(99, 6), receipt(300, 51));
  assert.equal(before.rooms[0].adSamples.find(row => row.accountId === a).fen, 10000);
  assert.partialDeepStrictEqual(adManagementBasis(before, before.rooms[0], f.now()), {count: 57, spendFen: 40000});
  blocked(f.observe(receipt(101, 5), receipt(310, 52)));
  blocked(f.observe(receipt(undefined, 7), receipt(320, 53)));
  blocked(f.observe(receipt(105, undefined), receipt(330, 54)));
  f.open();
  const after = f.observe(receipt(104, 7), receipt(340, 55));
  assert.equal(after.rooms[0].adSamples.find(row => row.accountId === a).fen, 10500);
  assert.partialDeepStrictEqual(adManagementBasis(after, after.rooms[0], f.now()), {count: 62, spendFen: 44500});
  f.observe(receipt(106, 8, {room_status: 'PAUSE'}), receipt(350, 56, {room_status: 'PAUSE'}));
  f.observe(null, null);
  blocked(f.observe(receipt(106, 7), receipt(360, 57)));
  const recovered = f.observe(receipt(106, 8), receipt(360, 57));
  assert.partialDeepStrictEqual(adManagementBasis(recovered, recovered.rooms[0], f.now()), {count: 65, spendFen: 46600});
});

test('同户另一抖音号改选保留峰值，原号停采重选与新场均独立，实报零值可核算', t => {
  const f = fixture(t, [a]);
  f.observe(receipt(100, 5));
  f.observe(null);
  f.observe(receipt(101, 1, {room_create_time: null}));
  f.select('dd_other', [a]);
  f.open();
  blocked(f.observe(receipt(102, 2)));
  f.select(awemeId, []);
  f.select(awemeId, [a]);
  measured(f.observe(receipt(10, 1)), 1000, 1);
  f.observe(receipt(10, 1, {room_status: 'END', room_finish_time: '2026-12-17 10:00:05'}));
  measured(f.observe(receipt(0, 0, {room_id: '499', room_create_time: '2026-12-17 10:00:06'})), 0, 0);
});

test('峰值不续期在播或填造实报，旧场比较依据过期后移除', t => {
  const f = fixture(t, [a]);
  f.observe(receipt(100, 5));
  const original = f.data().liveAdPeaks;
  f.observe(null);
  f.advance(freshMs);
  assert.deepEqual(f.view().rooms, []);
  assert.equal(f.projected()[0].rechecking, undefined);
  blocked(f.observe(receipt(null, null, {room_create_time: null})));
  assert.deepEqual(f.data().liveAdPeaks, original);
  assert.equal(f.data().rooms.rows[0].reportedSpendFen, undefined);
  assert.equal(f.data().rooms.rows[0].reportedPaid, undefined);
  f.advance(dayMs);
  f.authorize(a, hosts);
  f.observe(null);
  assert.equal(f.data().liveAdPeaks, undefined);
});

test('本轮直接缺开播时间时也不沿用旧开播，无法核对场次的高值不能充当后续比较依据', t => {
  const f = fixture(t, [a]);
  f.observe(receipt(100, 5));
  const original = f.data().liveAdPeaks;
  const gap = f.observe(receipt(300, 12, {room_create_time: null}));
  blocked(gap);
  assert.equal(gap.rooms[0].startedAt, null);
  assert.deepEqual(f.data().liveAdPeaks, original);
  measured(f.observe(receipt(101, 5)), 10100, 5);
});

test('重启复核仍拒绝同刻矛盾回执，新时刻的实报订正后恢复', t => {
  const f = fixture(t, [a]);
  f.observe(receipt(100, 5));
  f.open();
  f.advance(-1000);
  blocked(f.observe(receipt(100, 6)));
  measured(f.observe(receipt(101, 6)), 10100, 6);
});

test('撤权暂存按最近真实观测时间过期，重新授权不能延长有效期', t => {
  const f = fixture(t, [a]);
  f.observe(receipt(100, 5));
  f.observe(null);
  f.regrant(dayMs);
  assert.equal(f.data().liveAdPeaks, undefined);
  measured(f.observe(receipt(20, 1, {room_create_time: '2026-12-18 09:00:00'})), 2000, 1);
});
