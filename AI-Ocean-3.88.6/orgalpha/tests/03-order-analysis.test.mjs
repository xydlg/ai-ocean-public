import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {roomGroups, roomReport, orderSamples, saveOrders, visibleRooms} from '../src/orgalpha/center-rooms.mjs';
import {createCenterStore} from '../src/orgalpha/center-store.mjs';
import {createOrderResolver, resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {orderSettings} from '../src/orgalpha/order-settings.mjs';
import {orderProgress, orderReading} from '../src/orgalpha/web/insights.js';

const now = Date.parse('2026-12-16T16:45:00+08:00');
const minute = 60_000;
const session = {roomId: '201', anchorId: '301', awemeId: 'test01', name: '测试主播',
  status: 'LIVING', startedAt: now - 80 * minute, endedAt: null};
const accounts = ['101', '102'];
const first = {accountId: '101', at: now - 5_000, fen: 30_000, paid: 5};
const second = {accountId: '102', at: now - 10_000, fen: 30_000, paid: 7};
const adWindow = {from: now - 20 * minute, through: now - minute, spendFen: 901, count: 2, covered: 2, total: 2};
const room = {...session, observedAt: first.at, accountIds: accounts, partial: true, adEligible: true,
  adSamples: [first, second], orderCount: null, costBasis: null};
const auto = {mode: 'auto', adScope: 'account', targetCostFen: 3500, targetCount: 24};
const ad = {...auto, mode: 'ad'};

function unavailable(value) {
  assert.equal(value.source, 'none');
  assert.equal(value.scope, 'none');
  assert.ok(value.reason);
  assert.ok(value.covered >= 0 && value.covered <= value.total);
  for (const key of ['count', 'spendFen', 'costFen', 'from', 'through', 'targetCostFen', 'targetCount']) {
    assert.equal(value[key], null, key);
  }
}

test('中心入库、读取和自动切换保留真实零单及上一轮同期实单，固定来源互不回退', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  store.directory(accounts.map(accountId => ({accountId, name: '本地测试户'})), session.startedAt - 1);
  const settings = orderSettings(db, 'account');
  const policy = settings.dispatch({action: 'save', mode: 'auto', targetCostFen: 3500, targetCount: 24},
    {id: 'local'}, true, now);
  function collect(at, fen) {
    for (const account of store.accounts()) {
      const sample = room.adSamples.find(row => row.accountId === account.accountId);
      const observedAt = sample.at + (at - now);
      account.data.awemes = {at: observedAt, rows: [{awemeId: session.awemeId, name: session.name}]};
      const rows = [{...session, reportedSpendFen: fen, reportedPaid: sample.paid}];
      account.data.rooms = {at: observedAt, ...roomReport(rows, account, observedAt, false)};
      store.save(account, 0);
    }
  }
  function read(at, allowed) {
    const groups = roomGroups(store.snapshotAccounts(), at);
    return visibleRooms(store, groups, new Set(allowed), undefined, at, true)[0];
  }
  function orders(at, count, partial) {
    const groups = roomGroups(store.accounts(), at);
    const sample = orderSamples(groups[0], at);
    const rows = [{...groups[0].query, partial, count, basis: {through: sample.through, count}}];
    saveOrders(store, groups, {rows, asOf: at, partial}, at, [sample]);
  }
  collect(now, 30_000);
  assert.equal(resolveOrderAnalysis(read(now, accounts), policy, now).source, 'ad');
  unavailable(resolveOrderAnalysis(read(now, ['101']), policy, now));
  orders(now, 0, false);
  const zeroRoom = read(now, accounts);
  const zero = resolveOrderAnalysis(zeroRoom, policy, now);
  assert.deepEqual(zero, {mode: 'auto', source: 'crm', scope: 'room', count: 0, spendFen: 60_000,
    costFen: null, from: session.startedAt, through: first.at, reason: zero.reason, covered: 2, total: 2,
    targetCostFen: null, targetCount: null});
  assert.match(zero.reason, /实单为零/u);
  assert.equal(resolveOrderAnalysis(zeroRoom, ad, now).count, 12);
  assert.equal(zeroRoom.orderCount, 0);
  assert.equal(zeroRoom.costBasis.orderCount, 0);
  orders(now + 1, 1, true);
  const partial = read(now + 1, accounts);
  assert.equal(resolveOrderAnalysis(partial, policy, now + 1).count, 12);
  unavailable(resolveOrderAnalysis(partial, {...policy, mode: 'crm'}, now + 1));
  orders(now + 2, 20, false);
  collect(now + minute, 35_000);
  const current = read(now + minute, accounts);
  assert.equal(current.sessionSpendFen, 70_000);
  const result = resolveOrderAnalysis(current, settings.read(), now + minute);
  assert.equal(result.source, 'crm');
  assert.equal(result.count, 20);
  assert.equal(result.spendFen, 60_000);
  assert.equal(result.through, first.at);
  assert.equal(result.costFen, 3_000);
  assert.match(result.reason, /等待更新/u);
  unavailable(resolveOrderAnalysis({...current, adEligible: false}, ad, now + minute));
  const expired = {...current, ordersAt: now - 10 * minute};
  assert.equal(resolveOrderAnalysis(expired, policy, now + minute).source, 'ad');
});

test('分户累计仅取本场原生数据，整房去重须消耗和归因次数都一致', () => {
  const result = resolveOrderAnalysis({...room, dataIssue: 'binding', adWindow}, auto, now);
  assert.deepEqual(result, {mode: 'auto', source: 'ad', scope: 'room', count: 12, spendFen: 60_000,
    costFen: 5_000, from: session.startedAt, through: first.at, reason: result.reason, covered: 2, total: 2,
    targetCostFen: 3_500, targetCount: 24});
  assert.match(result.reason, /绑定/u);
  const identical = {...room, adSamples: [first, {...second, paid: first.paid}]};
  const whole = {...ad, adScope: 'room'};
  const once = resolveOrderAnalysis(identical, whole, now);
  assert.deepEqual([once.count, once.spendFen, once.covered], [5, 30_000, 2]);
  unavailable(resolveOrderAnalysis(room, whole, now));
  unavailable(resolveOrderAnalysis({...room, adSamples: [first, {...second, paid: 5, fen: 30_001}]}, whole, now));
  unavailable(resolveOrderAnalysis(identical, {...ad, adScope: 'unknown'}, now));
  const single = {...room, accountIds: ['101'], adSamples: [first]};
  assert.equal(resolveOrderAnalysis(single, {mode: 'auto', adScope: 'unknown'}, now).count, 5);
  assert.equal(resolveOrderAnalysis(single, undefined, now).mode, 'auto');
});

test('下播同期实单可独立于广告归属使用，零消耗不比较成本', () => {
  const endedAt = now - minute;
  const ended = {...room, status: 'END', endedAt, partial: false, adEligible: false, ordersAt: now,
    spendByAccount: [first, second].map(({accountId, at}) => ({accountId, at, fen: 0})),
    sessionSpendFen: 0, orderCount: 1, costBasis: {firstAt: endedAt, through: endedAt,
      spendFen: 0, orderCount: 1, unmatchedSpendFen: 0}};
  const result = resolveOrderAnalysis(ended, {...auto, mode: 'crm'}, now);
  assert.equal(result.source, 'crm');
  assert.deepEqual([result.count, result.spendFen, result.costFen, result.through], [1, 0, null, endedAt]);
  assert.match(result.reason, /消耗为零/u);
  unavailable(resolveOrderAnalysis({...ended, costBasis: {...ended.costBasis, through: first.at}}, auto, now));
});

test('零次保留同期消耗，成本按分四舍五入，拒绝无效目标与汇总溢出', () => {
  const single = {...room, accountIds: ['101']};
  const value = (fen, paid) => resolveOrderAnalysis({...single, adSamples: [{...first, fen, paid}]}, ad, now);
  const zero = value(12_345, 0);
  assert.deepEqual([zero.source, zero.count, zero.spendFen, zero.costFen], ['ad', 0, 12_345, null]);
  assert.match(zero.reason, /延迟/u);
  assert.equal(value(0, 0).count, 0);
  assert.equal(value(0, 1).costFen, null);
  assert.equal(value(901, 2).costFen, 451);
  assert.equal(value(Number.MAX_SAFE_INTEGER, 3).costFen, 3_002_399_751_580_330);
  const invalid = resolveOrderAnalysis(room, {...ad, targetCostFen: 0, targetCount: 1.1}, now);
  assert.deepEqual([invalid.targetCostFen, invalid.targetCount], [null, null]);
  for (const key of ['fen', 'paid']) {
    for (const bad of [null, undefined, -1, '0', false, NaN, Infinity, 0.01, Number.MAX_SAFE_INTEGER]) {
      unavailable(resolveOrderAnalysis({...room, adSamples: [first, {...second, [key]: bad}]}, ad, now));
    }
  }
});

test('无权限、冲突、回退、错误归属和重复采样均不能用于整场核算', () => {
  for (const update of [{adEligible: false}, {adEligible: 1}, {adEligible: undefined}, {company: 'other'},
    {demo: true}, {anchorId: null}, {roomId: null}, {awemeId: ' '}, {accountIds: ['101', '101']},
    {mixed: true}, {conflict: true}, {adConflict: true}, {incomplete: true}, {overlap: true}, {reportRegressed: true},
    {dataIssue: 'mixed'}, {dataIssue: 'coverage'}, {dataIssue: 'overlap'}, {dataIssue: 'closedMismatch'}]) {
    unavailable(resolveOrderAnalysis({...room, adWindow, ...update}, ad, now));
  }
  for (const bad of [[first, first], [first, {...second, accountId: '103'}], [first, second, second], [first, null]]) {
    unavailable(resolveOrderAnalysis({...room, adSamples: bad}, ad, now));
  }
  const missing = resolveOrderAnalysis({...room, adSamples: [second]}, auto, now);
  unavailable(missing);
  assert.deepEqual([missing.covered, missing.total], [1, 2]);
  unavailable(resolveOrderAnalysis(null, auto, now));
  unavailable(resolveOrderAnalysis(room, {mode: 'invalid'}, now));
});

test('在播、暂停、下播分别约束采样和截止时间，五分钟过期，多户时差至多一分钟', () => {
  assert.equal(resolveOrderAnalysis({...room, status: 'PAUSE'}, ad, now).scope, 'room');
  const early = {...second, at: first.at - minute};
  assert.equal(resolveOrderAnalysis({...room, adSamples: [early, first]}, ad, now).through, first.at);
  for (const at of [first.at + 1, early.at - 1, session.startedAt - 1, null, NaN]) {
    unavailable(resolveOrderAnalysis({...room, adSamples: [first, {...second, at}]}, ad, now));
  }
  unavailable(resolveOrderAnalysis(room, ad, second.at + 5 * minute));
  assert.equal(resolveOrderAnalysis(room, ad, second.at + 5 * minute - 1).count, 12);
  unavailable(resolveOrderAnalysis({...room, adWindow, observedAt: now - 5 * minute}, ad, now));
  const end = {...room, status: 'END', endedAt: now - 3 * minute};
  assert.equal(resolveOrderAnalysis(end, ad, now).through, end.endedAt);
  for (const update of [{status: 'END'}, {status: 'PREPARING'}, {observedAt: now + 1}, {startedAt: now},
    {endedAt: end.endedAt}, {...end, endedAt: first.at}, {...end, endedAt: session.startedAt}]) {
    unavailable(resolveOrderAnalysis({...room, ...update}, ad, now));
  }
});

test('原生不可用时只核算成对观测期的增量，整场目标留空', () => {
  const data = {...room, adWindow, adSamples: []};
  const result = resolveOrderAnalysis(data, auto, now);
  assert.deepEqual(result, {mode: 'auto', source: 'ad', scope: 'window', ...adWindow, costFen: 451,
    reason: result.reason, targetCostFen: null, targetCount: null});
  assert.match(result.reason, /观测期新增归因付费/u);
  const zero = resolveOrderAnalysis({...room, adWindow: {...adWindow, count: 0}}, {mode: 'ad', adScope: 'unknown'}, now);
  assert.deepEqual([zero.scope, zero.count, zero.costFen], ['window', 0, null]);
  for (const update of [{from: session.startedAt - 1}, {through: now + 1}, {through: now - 5 * minute},
    {through: adWindow.from}, {count: null}, {spendFen: -1}, {covered: 1}, {covered: 1, total: 1}]) {
    unavailable(resolveOrderAnalysis({...data, adWindow: {...adWindow, ...update}}, auto, now));
  }
  const end = {...data, status: 'END', endedAt: adWindow.through};
  assert.equal(resolveOrderAnalysis(end, ad, now).scope, 'window');
  unavailable(resolveOrderAnalysis({...end, endedAt: end.endedAt - 1}, ad, now));
});

test('跨北京时间零点的场次可用原生本场值，日报观测须按日分段', () => {
  const midnight = Date.parse('2026-12-17T00:00:00+08:00');
  const at = midnight + 20_000;
  const live = {...room, startedAt: midnight - minute, observedAt: at, adSamples: [{...first, at}, {...second, at}]};
  assert.equal(resolveOrderAnalysis(live, ad, at).scope, 'room');
  unavailable(resolveOrderAnalysis({...live, adSamples: [{...first, at}, {...second, at: midnight - 1}]}, ad, at));
  const daily = {...live, adSamples: [], adWindow: {...adWindow, from: midnight, through: at}};
  assert.equal(resolveOrderAnalysis(daily, ad, at).scope, 'window');
  unavailable(resolveOrderAnalysis({...daily, adWindow: {...daily.adWindow, from: midnight - 1}}, ad, at));
  unavailable(resolveOrderAnalysis({...daily,
    adWindow: {...daily.adWindow, from: midnight - minute, through: midnight - 1}}, ad, at));
});

test('下播后将整场值和观测增量分别归档，核对看板读数及覆盖范围', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const archive = createAdArchive(db);
  const ended = {...room, status: 'END', endedAt: now - 30_000};
  const rooms = [ended, {...ended, roomId: '202', adWindow, adSamples: []},
    {...ended, roomId: '203', adSamples: [first, second].map(row => ({...row, fen: 0}))},
    {...ended, roomId: '204', adSamples: [first, second].map(row => ({...row, paid: 0}))}];
  const entries = rooms.map(item => ({...item, orderAnalysis: resolveOrderAnalysis(item, auto, now)}));
  archive.record(entries, now);
  const nextDay = now + 86_400_000;
  assert.equal(archive.read('2026-12-16', ['101'], nextDay).rows.length, 0);
  const saved = archive.read('2026-12-16', accounts, nextDay).rows;
  assert.equal(saved.length, rooms.length);
  for (const row of saved) {
    const expected = entries.find(item => item.roomId === row.roomId).orderAnalysis;
    assert.deepEqual(row.orderAnalysis, expected);
    const reading = orderReading(row, nextDay, accounts.length);
    for (const key of ['source', 'scope', 'from', 'through', 'count', 'spendFen', 'costFen']) {
      assert.equal(reading[key], expected[key]);
    }
    assert.equal(row.orderCount, null);
    if (reading.scope === 'window') assert.deepEqual(orderProgress(reading), []);
  }
});

test('已下播跨户错峰须逐户复采一致且时间区间重叠，单次读数、缺户、变动、过期与在播不可借用', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const archive = createAdArchive(db), resolver = createOrderResolver();
  const endedAt = now - 20 * minute;
  const at = (a, b, delta = {}) => ({...room, status: 'END', endedAt, observedAt: Math.max(a,b),
    adSamples: [{...first, at: a}, {...second, at: b, ...delta}]});
  const a = at(now - 4 * minute, now - 2 * minute);
  const b = at(now - 3.5 * minute, now - minute);
  const c = at(now - 1.5 * minute, now);
  const sample = r => resolver.read(r, ad, now, true);
  for (const r of [a,a,b]) unavailable(sample(r));
  unavailable(resolver.read(c, ad, now, false));
  unavailable(resolveOrderAnalysis(c, ad, now));
  const verified = sample(c);
  assert.equal(verified.count, 12);
  assert.equal(verified.spendFen, 60000);
  assert.equal(verified.through, endedAt);
  assert.match(verified.reason, /复采一致/u);
  assert.deepEqual(resolver.read(c, ad, now, false), verified);
  const refreshing = at(now - 1.5 * minute, now + 10_000);
  assert.deepEqual(resolver.read(refreshing, ad, now + 10_000, false), verified);
  const changed = at(now - 1.5 * minute, now + 10_000, {fen: 30001});
  unavailable(resolver.read(changed, ad, now + 10_000, false));
  unavailable(resolver.read(refreshing, ad, now + 5 * minute, false));
  archive.record([{...c, orderAnalysis: verified}], now);
  assert.deepEqual(archive.read('2026-12-16', accounts, now).rows[0].orderAnalysis, verified);
  assert.equal(archive.read('2026-12-16', accounts.slice(1), now).rows.length, 0);
  for (const bad of [{...c, status: 'LIVING', endedAt: null}, {...c, status: 'PAUSE', endedAt: null},
    {...c, reportRegressed: true}, {...c, adSamples: c.adSamples.slice(1)}, {...c, incomplete:true},
    {...c, anchorId:'501'}, {...c, company:'orgbravo'}, at(now - 1.5 * minute, now, {fen:29999}),
    at(now - 1.5 * minute, now, {paid:8})]) unavailable(resolver.read(bad, ad, now, false));
  unavailable(resolver.read(c, {...ad,targetCount:25}, now, false));
  unavailable(resolver.read(c, ad, now + 5 * minute, false));
  unavailable(sample({...c, incomplete: true}));
  unavailable(sample(c));
  resolver.retain(new Set());
  unavailable(sample(a));
  resolver.clear();
  unavailable(sample(c));
});
