import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../orgalpha/scripts/orgalpha-demo-data.mjs';
import {beijingDay} from '../orgalpha/src/simple/today-live-rooms-time.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createAdClosure} from '../orgalpha/src/orgalpha/ad-closure.mjs';
import {adManagementBasis} from '../orgalpha/src/orgalpha/ad-management.mjs';
import {createDecisionCapture} from '../orgalpha/src/orgalpha/decision-capture.mjs';
import {createCenter, retainLimit, updateAccount} from '../orgalpha/src/orgalpha/center.mjs';
import {createOrderBinding, roomGroups, visibleRooms} from '../orgalpha/src/orgalpha/center-rooms.mjs';
import {createCenterSelection} from '../orgalpha/src/orgalpha/center-selection.mjs';
import {createCenterStore, dayMs, flags} from '../orgalpha/src/orgalpha/center-store.mjs';
import {oceanPaths} from '../orgalpha/src/orgalpha/ocean-data.mjs';
import {parseRoomRow, selectRoomWindow} from '../orgalpha/src/orgalpha/ocean-live.mjs';
import {createOrderResolver} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {orderSettings} from '../orgalpha/src/orgalpha/order-settings.mjs';
import {createSelection} from '../orgalpha/src/orgalpha/selection.mjs';

const minute = 60_000;
const end = Date.parse('2026-12-16T23:50:00+08:00');
const day = beijingDay(end);
const [a, b] = ['101', '102'];
const host = {awemeId: 'ad_closure', name: '收场测试'};
const directory = [host, {awemeId: 'other_host', name: '另一主播'}];
const stamp = at => new Date(at + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

function platform(id, spend, paid, patch) {
  return parseRoomRow({room_id: '103', anchor_id: '104', aweme_id: host.awemeId, advertiser_id: id,
    room_create_time: stamp(end - 45 * minute), room_finish_time: stamp(end), room_status: 'END',
    fields: {std_ad_cost_amount_td: spend, std_app_game_pay_cnt_td: paid}, ...patch}, directory, day + ' 23:59:59');
}

function ledger(t, ids, scope) {
  const dir = mkdtempSync(join(tmpdir(), 'closure-'));
  let at = end - 2 * minute, db, store, closure, settings, selection, projected;
  const now = () => at;
  function open() {
    db?.close();
    db = new DatabaseSync(join(dir, 'data.sqlite'));
    store = createCenterStore(db);
    selection = createSelection({db, now});
    settings = orderSettings(db, scope);
    const binding = createOrderBinding({orderNames: {}});
    closure = createAdClosure({db, now, binding, scope, selection, settings});
    projected = createCenterSelection(selection, retainLimit, closure.pendingClosure);
  }
  t.after(() => {
    db.close();
    rmSync(dir, {recursive: true, force: true});
  });
  function authorize() {
    for (const account of store.accounts()) {
      updateAccount(store, account, 'awemes', directory, at, beijingDay(at), false);
      store.save(account, flags.awemes);
    }
  }
  function select(awemeId, accountIds) {
    authorize();
    const accounts = store.accounts().map(({accountId, data}) => ({accountId, awemes: data.awemes.rows}));
    selection.dispatch({deviceId: 'admin', summary: {accounts, rooms: []}, authorize: () => ids.every(store.exists),
      request: {action: 'save', version: selection.version(), awemeId, enabled: accountIds.length > 0, accountIds}});
  }
  function target(targetCostFen) {
    settings.dispatch({action: 'save', mode: 'ad', targetCostFen, targetCount: 3}, {id: 'admin'}, true, at);
  }
  function collect(id, ...receipts) {
    const account = projected.accounts(store.accounts(), at).find(row => row.accountId === id);
    const previous = account.data.rooms;
    const date = beijingDay(at);
    updateAccount(store, account, 'rooms', selectRoomWindow(receipts, date), at, date, true);
    projected.updated(account, previous, at, date);
    store.save(account, flags.rooms);
    closure.capture([account], at);
    return account.data.rooms;
  }
  function recordToday() {
    const accounts = projected.accounts(store.accounts(), at);
    const rooms = visibleRooms(store, roomGroups(accounts, at, {}), new Set(ids), {}, at, false);
    const resolver = createOrderResolver();
    for (const room of rooms) resolver.apply(room, {...settings.read(), ordersEnabled: false}, at, true);
    createAdArchive(db).record(rooms, at);
    return rooms[0];
  }
  open();
  store.directory(ids.map(accountId => ({accountId, name: null})), at);
  select(host.awemeId, ids);
  target(1500);
  return {open, select, collect, target, now, recordToday, capture: () => createDecisionCapture(db, 'orgalpha'),
    move(ms) { at = end + ms; authorize(); },
    list: (allowed = ids, handles) => closure.list(allowed, at, handles),
    stats: (allowed = ids, handles) => closure.stats(new Set(allowed), at, handles),
    due: () => closure.due(at, projected.requested()),
    archives: date => createAdArchive(db).read(date, ids, at).rows,
    counts: () => db.prepare('SELECT count(*) AS total,sum(active) AS active FROM dd_ad_archive').get(),
  };
}

test('23:50 下播次日 00:05 后逐户新读才成熟，订正只更新原日且能跨重启续查', t => {
  const f = ledger(t, [a, b], 'account');
  for (const id of [a, b]) f.collect(id, platform(id, 9, 0, {room_status: 'LIVING', room_finish_time: null}));
  f.move(1000);
  for (const id of [a, b]) f.collect(id, platform(id, 10, 0));
  assert.partialDeepStrictEqual(f.list()[0], {day, mature: false, spendFen: 2000, paid: 0,
    live: {paid: 0, spendFen: 1800}, revision: 0});
  assert.deepEqual(f.archives(day), []);
  f.recordToday();
  assert.equal(f.archives(day)[0].orderAnalysis.count, 0);
  f.move(5 * minute);
  for (const id of [a, b]) f.collect(id, platform(id, 10, 0));
  f.target(8000);
  f.open();
  f.move(15 * minute - 1);
  assert.equal(f.due(), null);
  for (const id of [a, b]) assert.deepEqual(f.collect(id, platform(id, 10, 0)).rows, []);
  f.move(15 * minute);
  assert.equal(f.due().roomId, '103');
  const today = platform(a, 5000, 33, {room_id: '105', room_status: 'LIVING',
    room_create_time: stamp(end + 12 * minute), room_finish_time: null});
  const data = f.collect(a, platform(a, 11, 1), today);
  assert.deepEqual(data.rows.map(row => row.roomId), ['105']);
  assert.deepEqual(data.midnight.map(row => row.roomId), ['103']);
  assert.equal(f.list()[0].mature, false);
  f.move(15 * minute + 2500);
  f.collect(b, platform(b, 12, 1));
  const [row] = f.list();
  assert.partialDeepStrictEqual(row, {roomId: '103', mature: true, day, status: 'verified', revision: 1,
    targetCostFen: 1500, observedAt: f.now(), firstAt: end + 15 * minute, paid: 2, spendFen: 2300});
  assert.equal(f.due(), null);
  assert.partialDeepStrictEqual(f.archives(day)[0], {roomId: '103', orderAnalysis: {count: 2, spendFen: 2300, targetCostFen: 1500}});
  assert.deepEqual(f.archives(beijingDay(f.now())), []);
  f.collect(b, platform(b, 12, 1));
  assert.deepEqual(f.list()[0], row);
  f.open();
  f.move(30 * minute);
  for (const id of [a, b]) f.collect(id, platform(id, 12, 2));
  assert.partialDeepStrictEqual(f.list()[0], {paid: 4, spendFen: 2400, mature: true, revision: 2});
  assert.equal(f.archives(day).length, 1);
  assert.equal(f.archives(day)[0].orderAnalysis.count, 4);
  assert.equal(f.counts().active, 1);
  assert.partialDeepStrictEqual(f.stats(), {rooms: 1, mature: 1, pending: 0, correctedRooms: 1, spendCorrectedRooms: 1,
    comparableRooms: 1, lateRooms: 1, paidDelta: 4, spendDeltaFen: 400, initialZeroRooms: 1, zeroFlips: 1, riskFlips: 1,
    p50Ms: 15 * minute + 2500, p90Ms: 15 * minute + 2500,
    live: {rooms: 1, readings: 1, comparableRooms: 1, paidDelta: 0, spendDeltaFen: 200}});
  assert.deepEqual(f.stats().checkpoints.map(point => [point.minutes, point.due, point.observed, point.paidDelta]),
    [[5, 1, 1, 0], [15, 1, 1, 2], [30, 1, 1, 4], [60, 0, 0, 0]]);
  f.move(60 * minute);
  assert.equal(f.due().roomId, '103');
  for (const id of [a, b]) f.collect(id, platform(id, 12, 2));
  assert.equal(f.due(), null);
  assert.equal(f.list()[0].revision, 2);
  assert.equal(f.counts().total, 3);
});

for (const [scope, readings, expected] of [
  ['room', [70, 90], null], ['room', [70, 70], 10000], ['room', [100, 90], null],
  ['room', [110, 115], null], ['room', [70], 10000], ['account', [70, 90], 20000],
]) {
  test('企业甲 ' + scope + ' 原始消耗 ' + readings.join('/') + ' 元，先核对整场一致性再采用历史峰值', t => {
    const ids = [a, b].slice(0, readings.length);
    const f = ledger(t, ids, scope);
    const sample = (id, value) => platform(id, value, 3, {room_status: 'LIVING', room_finish_time: null});
    for (const id of ids) f.collect(id, sample(id, 100));
    f.open();
    f.move(-90_000);
    for (const [i, id] of ids.entries()) f.collect(id, sample(id, readings[i]));
    const room = f.recordToday();
    const time = f.now();
    const state = {company: 'orgalpha', version: '2.0', asOf: time, rooms: [room],
      accounts: ids.map(accountId => ({accountId, awemes: [host]})),
      health: {directoryAt: time, directoryReady: true, ordersEnabled: false}};
    assert.equal(room.orderAnalysis.spendFen, expected);
    assert.deepEqual(room.adSamples.map(row => row.rawFen ?? row.fen), readings.map(value => value * 100));
    assert.deepEqual(room.spendByAccount.map(row => row.fen), readings.map(value => Math.max(value, 100) * 100));
    assert.equal(adManagementBasis(state, room, time)?.spendFen ?? null, expected);
    if (expected === null) {
      assert.match(room.orderAnalysis.reason, /不一致/u);
      assert.equal(room.adAttribution, undefined);
    } else if (readings[0] < 100) assert.match(room.orderAnalysis.reason, /峰值/u);
    if (ids.length === 2 && expected !== null && scope === 'room') {
      room.adSamples[1].rawFen++;
      assert.equal(adManagementBasis(state, room, time), null);
      assert.equal(f.capture().observe({...room, binding: 'b'.repeat(64)}, time), undefined);
    }
  });
}

test('跨日整场归档在峰值相等时仍拒绝原始回落冲突，补齐一致回执后按一次峰值入账', t => {
  const f = ledger(t, [a, b], 'room');
  for (const id of [a, b]) f.collect(id, platform(id, 100, 3, {room_status: 'LIVING', room_finish_time: null}));
  f.move(16 * minute);
  f.collect(a, platform(a, 70, 3));
  f.open();
  f.collect(b, platform(b, 90, 3));
  assert.partialDeepStrictEqual(f.list()[0], {mature: false, spendFen: null, samples: []});
  assert.deepEqual(f.archives(day), []);
  f.move(17 * minute);
  for (const id of [a, b]) f.collect(id, platform(id, 90, 3));
  assert.partialDeepStrictEqual(f.list()[0], {mature: true, spendFen: 10000, paid: 3});
  assert.deepEqual(f.archives(day).map(row => row.orderAnalysis.spendFen), [10000]);
  f.move(30 * minute);
  f.collect(a, platform(a, 85, 3));
  f.collect(b, platform(b, 90, 3));
  f.open();
  assert.deepEqual(f.archives(day), []);
  assert.partialDeepStrictEqual(f.list()[0], {mature: false, status: 'pending', spendFen: null, paid: null});
  assert.equal(f.stats().mature, 0);
  assert.equal(f.list()[0].samples.length, 1);
  f.move(31 * minute);
  for (const id of [a, b]) f.collect(id, platform(id, 90, 3));
  assert.partialDeepStrictEqual(f.list()[0], {mature: true, spendFen: 10000, paid: 3});
  assert.deepEqual(f.archives(day).map(row => row.orderAnalysis.spendFen), [10000]);
  assert.equal(f.counts().active, 1);
});

test('整场口径只计一次。缺户、回退和不一致的逐户回执保留缺口，未知多户口径不能相加', t => {
  for (const scope of ['room', 'unknown']) {
    const f = ledger(t, [a, b], scope);
    f.move(0);
    f.collect(a, platform(a, 12, 1));
    assert.partialDeepStrictEqual(f.stats(), {rooms: 1, pending: 1, noReadings: 1, comparableRooms: 0});
    f.collect(b, platform(b, 12, 1));
    const confirmed = scope === 'room';
    assert.equal(f.list()[0].paid, confirmed ? 1 : null);
    assert.equal(f.stats().once, Number(confirmed));
    f.move(15 * minute);
    f.collect(a, platform(a, 12, 0));
    f.collect(b, platform(b, 13, 2));
    assert.equal(f.list()[0].mature, false);
    f.move(16 * minute);
    f.collect(a, platform(a, 13, 1));
    f.collect(b, platform(b, 13, 2));
    assert.equal(f.list()[0].mature, false);
    f.move(17 * minute);
    f.collect(a, platform(a, 13, 2));
    f.collect(b, platform(b, 13, 2));
    assert.partialDeepStrictEqual(f.list()[0], {mature: confirmed, paid: confirmed ? 2 : null,
      spendFen: confirmed ? 1300 : null});
    assert.equal(f.archives(day).length, Number(confirmed));
    assert.equal(f.stats().checkpoints[0].missing, 1);
  }
});

test('跨日漏掉下播首读，可按既有在播身份补查，缺基线不作零值，改选及分权不能泄露', t => {
  const f = ledger(t, [a, b], 'account');
  for (const id of [a, b]) f.collect(id, platform(id, 9, 0, {room_status: 'LIVING', room_finish_time: null}));
  f.open();
  f.move(30 * minute);
  for (const id of [a, b]) f.collect(id, platform(id, 11, 1));
  assert.partialDeepStrictEqual(f.stats(), {rooms: 1, mature: 1, once: 1, comparableRooms: 0, initialZeroRooms: 0,
    lateRooms: 0, p50Ms: null, p90Ms: null});
  assert.deepEqual(f.stats().checkpoints.map(row => row.missing), [1, 1, 0, 0]);
  assert.deepEqual(f.list([a]), []);
  assert.deepEqual(f.list([a, b], new Set(['other_host'])), []);
  const links = new Map([[a, new Set([host.awemeId])], [b, new Set(['other_host'])]]);
  assert.equal(f.stats([a, b], links).rooms, 0);
  links.get(b).add(host.awemeId);
  assert.equal(f.stats([a, b], links).rooms, 1);
  assert.equal(f.stats([a], links).rooms, 0);
  links.get(a).delete(host.awemeId);
  assert.equal(f.stats([a, b], links).rooms, 0);
  f.select('other_host', [a]);
  assert.equal(f.list().length, 1);
  assert.equal(f.stats().rooms, 1);
  f.select(host.awemeId, [a]);
  assert.deepEqual(f.list(), []);
  assert.equal(f.stats().rooms, 0);
  f.select(host.awemeId, [a, b]);
  f.open();
  f.move(60 * minute);
  assert.equal(f.due(), null);
  for (const id of [a, b]) f.collect(id, platform(id, 66, 2));
  assert.deepEqual(f.list(), []);
  assert.equal(f.archives(day)[0].orderAnalysis.count, 2);
});

test('分户观测横跨成熟时刻，首户未复采前归档不能提前成熟，迟到订正去重', t => {
  const f = ledger(t, [a, b], 'account');
  f.move(1000);
  for (const id of [a, b]) f.collect(id, platform(id, 10, 0));
  f.recordToday();
  f.move(15 * minute - 1);
  f.collect(a, platform(a, 10, 1));
  f.move(15 * minute + 1);
  f.collect(b, platform(b, 10, 2));
  assert.equal(f.archives(day)[0].observedAt, end + 1000);
  assert.partialDeepStrictEqual(f.stats(), {mature: 0, pending: 1, comparableRooms: 0});
  f.move(15 * minute + 2000);
  f.collect(a, platform(a, 10, 1));
  assert.partialDeepStrictEqual(f.stats(), {mature: 1, pending: 0, comparableRooms: 1, paidDelta: 3});
  assert.equal(f.archives(day)[0].orderAnalysis.count, 3);
  f.move(90 * minute);
  for (const id of [a, b]) f.collect(id, platform(id, 10, 2));
  f.open();
  f.move(91 * minute);
  for (const id of [a, b]) f.collect(id, platform(id, 10, 2));
  assert.equal(f.list()[0].samples.length, 3);
  assert.equal(f.stats().paidDelta, 4);
  assert.equal(f.stats().p90Ms, 15 * minute + 2000);
  assert.equal(f.counts().total, 3);
  f.move(30 * dayMs);
  assert.equal(f.stats().rooms, 0);
  assert.equal(f.due(), null);
});

test('停用企业订单的正式采集链路重启后自动接收昨日回执，原场不进入今天快照', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ad-center-'));
  let at = end + 1000, db, center, selection;
  const now = () => at;
  const {accountId, host: {roomId, awemeId}} = demoAccounts[2];
  const ids = [accountId];
  const calls = [];
  const source = await startDemoSources({now, openedAt: end + 14 * minute, standalone: true,
    observe(path, params) { if (path === oceanPaths.rooms) calls.push(params.end_time); }});
  t.after(async () => {
    await center.close();
    await source.close();
    db.close();
    rmSync(dir, {recursive: true, force: true});
  });
  function open() {
    db = new DatabaseSync(join(dir, 'center.sqlite'));
    selection = createSelection({db, now});
    center = createCenter({db, now, selection, ocean: source.ocean, adScope: 'account', roundBudgetMs: 10_000});
  }
  const snapshot = () => center.snapshot('admin', ids, 'summary');
  open();
  await center.tick();
  center.requestAwemeRefresh(ids);
  await center.tick();
  selection.dispatch({center, deviceId: 'admin', summary: snapshot(), authorize: () => center.health().directoryReady,
    request: {action: 'save', version: selection.version(), awemeId, enabled: true, accountIds: ids}});
  await center.tick();
  const [first] = center.adClosure.list(ids, at);
  assert.partialDeepStrictEqual(first, {roomId, endedAt: end, mature: false, spendFen: 15810, paid: 4});
  assert.equal(snapshot().health.ordersEnabled, false);
  createAdArchive(db).record(snapshot().rooms, at);
  await center.close();
  db.close();
  at = end + 15 * minute;
  open();
  const before = center.adClosure.list(ids, at)[0];
  assert.equal(before.mature, false);
  calls.length = 0;
  await center.tick();
  assert.ok(calls.length);
  assert.deepEqual(snapshot().rooms, []);
  const [row] = center.adClosure.list(ids, at);
  assert.partialDeepStrictEqual(row, {roomId, endedAt: end, mature: true, day, spendFen: 15810,
    paid: 4, observedAt: at, revision: 0});
  const archive = createAdArchive(db);
  assert.deepEqual(archive.read(beijingDay(at), ids, at).rows, []);
  assert.partialDeepStrictEqual(archive.read(day, ids, at).rows[0], {roomId, endedAt: end, observedAt: at});
});

test('无采集选择时以原日期补读全场，重复执行到期项不重复查询和写入', async t => {
  let at = end + 1000;
  const now = () => at;
  const calls = [];
  const source = await startDemoSources({now, openedAt: end + 14 * minute, standalone: true,
    observe(path, params) { if (path === oceanPaths.rooms) calls.push(params.end_time); }});
  const db = new DatabaseSync(':memory:');
  t.after(async () => { await source.close(); db.close(); });
  const {accountId, host: {roomId, awemeId}} = demoAccounts[2];
  const ids = [accountId];
  const store = createCenterStore(db);
  const closure = createAdClosure({db, now, scope: 'account', selection: null,
    binding: createOrderBinding({orderNames: {}}), settings: orderSettings(db, 'account')});
  async function directory() {
    const accounts = await source.ocean.directory();
    store.directory(accounts.filter(item => item.accountId === accountId), at);
    const [row] = store.accounts();
    updateAccount(store, row, 'awemes', await source.ocean.awemes(accountId), at, beijingDay(at), false);
    store.save(row, flags.awemes);
  }
  await directory();
  const [account] = store.accounts();
  updateAccount(store, account, 'rooms', await source.ocean.rooms(accountId, [awemeId], day), at, day, true);
  store.save(account, flags.rooms);
  closure.capture(store.accounts(), at);
  at = end + 16 * minute;
  await directory();
  const request = closure.due(at);
  assert.equal(request.roomId, roomId);
  const io = {available: () => store.verifiedAt() === at, accounts: store.accounts,
    async rooms(id, handles, date, verifyBoundary) {
      return {rows: await source.ocean.rooms(id, handles, date, undefined, verifyBoundary)};
    }};
  calls.length = 0;
  await Promise.all([closure.recover(request, io), closure.recover(request, io)]);
  await closure.recover(request, io);
  assert.deepEqual(calls, [day + ' 23:59:59']);
  assert.partialDeepStrictEqual(closure.list(ids, at)[0], {roomId, mature: true, firstAt: at, observedAt: at,
    paid: 4, spendFen: 15810, attempts: 1, nextAt: end + 30 * minute});
  assert.equal(createAdArchive(db).read(day, ids, at).rows[0].orderAnalysis.count, 4);
  at = end + 30 * minute;
  await closure.recover(closure.due(at), io);
  assert.equal(calls.length, 1);
  assert.equal(closure.due(at), null);
  assert.partialDeepStrictEqual(closure.list(ids, at)[0], {attempts: 2, nextAt: at + 30_000, observedAt: end + 16 * minute});
  at += 30_000;
  await directory();
  await closure.recover(closure.due(at), io);
  assert.deepEqual(calls, [day + ' 23:59:59', day + ' 23:59:59']);
  assert.partialDeepStrictEqual(closure.list(ids, at)[0], {attempts: 3, nextAt: end + 60 * minute, observedAt: at});
});
