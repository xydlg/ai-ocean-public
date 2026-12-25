import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';

const startedAt = Date.UTC(2026, 9, 1), minute = 60_000, endedAt = startedAt + 10 * minute;
const nextDay = startedAt + 86_400_000;
const roomId = '83001', awemeId = '合成主播甲', anchorId = '83002';
const a = '81001', b = '81002', c = '81003';
const original = 'a'.repeat(64), updated = 'b'.repeat(64);
const scope = 'c'.repeat(64), signal = new AbortController().signal;

function state(at, rooms, ids = [a, b, c]) {
  return {company: 'orgbravo', version: '2.0', asOf: at, rooms, controlAccountIds: [a],
    health: {ordersEnabled: true, directoryReady: true, directoryAt: at},
    accounts: ids.map(accountId => ({accountId, awemes: [{awemeId}]}))};
}

function live(n, accountIds, partial, changes = {}) {
  const at = startedAt + n * minute;
  const orderCount = partial ? null : 2, sessionSpendFen = 250 * accountIds.length;
  return {roomId, awemeId, anchorId, startedAt, accountIds, anchorName: '甲', learningKey: original,
    observedAt: at, status: 'LIVING', endedAt: null, partial, ordersAt: partial ? null : at, orderCount,
    sessionSpendFen, spendByAccount: accountIds.map(accountId => ({accountId, fen: 250, at})),
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: partial ? 'unknown' : 'confirmed',
    costBasis: partial ? null : {firstAt: at, through: at, spendFen: sessionSpendFen, orderCount, unmatchedSpendFen: 0},
    ...changes};
}

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let view, service;
  const store = createLearningStore({db, scope});
  function restart() {
    service = createLearning({db, scope, demo: false, now: () => view.asOf});
  }
  restart();
  function observe(next) {
    view = next;
    service.observe(view);
  }
  return {store, restart, observe, get service() {return service;},
    live: (room, ids) => observe(state(room.observedAt, [room], ids)),
    detail: () => service.request({action: 'detail', roomId}, {view, signal}),
    overview: () => service.request({action: 'overview'}, {view, signal})};
}

test('同场首次缺户补齐后按完整户组独立核算，旧决策及原文只留在原绑定', async t => {
  const f = fixture(t);
  const first = live(1, [a], true);
  f.live(first);
  const ticket = f.service.begin({kind: 'managed', room: first, accountId: a, edition: 'standard',
    input: '{"记录":"原户组私有输入"}', targetCostFen: 1200, targetOrders: 8});
  ticket.record({action: 'pause', phase: 'decided', requestId: '901', id: '902',
    previous: true, next: false, reason: '原户组私有判断'});
  const prior = await f.detail();
  assert.equal(prior.session.complete, false);
  assert.equal(prior.session.targetOrders, 8);
  assert.equal(prior.decisions.length, 1);
  const [old] = f.store.list('decision', {roomId});
  f.restart();
  f.live(live(2, [b, a], false));
  const current = await f.overview();
  assert.equal(current.sessions.length, 1);
  const detail = await f.detail();
  assert.deepEqual(detail.session.accountIds, [a, b]);
  assert.equal(detail.session.complete, true);
  assert.equal(detail.session.targetOrders, null);
  assert.equal(detail.session.firstSeenAt, startedAt + 2 * minute);
  assert.equal(detail.session.paired.spendFen, 500);
  assert.equal(detail.eventCount, 1);
  assert.deepEqual(detail.decisions, []);
  assert.deepEqual(detail.points, []);
  assert.doesNotMatch(JSON.stringify([current, detail]), /原户组私有|a{64}/u);
  assert.notEqual(f.store.get('session', roomId).binding, old.binding);
  f.service.receipt({ok: true, source: 'managed', requestId: '901', state: 'verified', previous: true,
    target: {roomId, accountId: a, edition: 'standard', id: '902', enabled: false}});
  assert.deepEqual(f.store.get('decision', old.id), old);
  assert.match(f.store.get('input', old.id).input, /原户组私有输入/u);
  assert.equal(f.store.list('session', {roomId, binding: old.binding, versions: true}).length, 1);
  f.live(live(3, [a], true), [a]);
  await assert.rejects(f.detail(), {status: 403});
  f.live(live(4, [a, b], false));
  assert.deepEqual((await f.detail()).decisions, []);
});

test('名册初次核实和旧中心公开标签一致时可补齐，主播、授权、户组或核算不符时拒绝', async t => {
  for (const key of [null, undefined, original]) {
    const f = fixture(t);
    f.live(live(1, [a], true, {learningKey: key}));
    const prior = f.store.get('session', roomId);
    const learningKey = key === null ? original : key;
    for (const changes of [{anchorId: '83003'}, {startedAt: startedAt - 1}, {learningKey: null},
      {costBasis: null}, key === original ? {learningKey: updated} : {anchorName: '乙'}]) {
      f.live(live(2, [a, b], false, {learningKey, ...changes}));
      assert.deepEqual((await f.overview()).sessions, []);
    }
    f.live(live(2, [b, c], false, {learningKey}));
    await assert.rejects(f.detail(), {status: 403});
    f.live(live(2, [a, b], false, {learningKey}), [a]);
    await assert.rejects(f.detail(), {status: 403});
    assert.deepEqual(f.store.get('session', roomId), prior);
    f.live(live(3, [a, b], false, {learningKey}));
    assert.equal((await f.detail()).session.complete, true);
  }
});

test('已核实单户临时缺失再重启，后续多户实时快照不得覆盖原核算', async t => {
  const f = fixture(t);
  f.live(live(1, [a], false));
  f.live(live(2, [a], true));
  f.restart();
  f.live(live(3, [a, b], false));
  await assert.rejects(f.detail(), {status: 403});
  assert.deepEqual(f.store.get('session', roomId).accountIds, [a]);
  f.live(live(4, [a], false));
  assert.equal((await f.detail()).session.complete, true);
});

test('扩户归档省略平台主播编号时，不能绕过实时目录已确认的主播变更', async t => {
  const f = fixture(t);
  f.live(live(1, [a], true));
  const prior = f.store.get('session', roomId);
  const closing = live(30, [a, b], false, {anchorId: '83003', endedAt, status: 'END', learningKey: updated});
  Object.assign(closing.costBasis, {firstAt: endedAt, through: endedAt});
  f.live(closing);
  const asOf = closing.observedAt;
  const row = {roomId, awemeId, startedAt, endedAt, observedAt: asOf, ordersAt: asOf, anchorName: '甲',
    accountIds: [a, b], sessionSpendFen: 500, orderCount: 2, learningKey: updated};
  f.service.recordArchive({day: '2026-10-01', asOf, rows: [row], truncated: false});
  assert.deepEqual(f.store.get('session', roomId), prior);
  await assert.rejects(f.detail(), {status: 403});
});

test('撤回旧归档后仅接受名册核实且两项业务时间前进的完整扩户回执', async t => {
  const f = fixture(t);
  const old = {roomId, awemeId, startedAt, endedAt, observedAt: endedAt, ordersAt: endedAt + 15 * minute,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    learningKey: original, anchorName: '甲', accountIds: [a], sessionSpendFen: 250, orderCount: 1};
  const verified = {...old, observedAt: nextDay - minute, ordersAt: nextDay - minute};
  const row = {...old, observedAt: nextDay, ordersAt: nextDay, learningKey: updated, anchorName: '乙',
    accountIds: [a, b], sessionSpendFen: 750, orderCount: 2};
  function archive(offset, rows, truncated = false, ids) {
    const asOf = nextDay + offset * minute;
    f.observe(state(asOf, [], ids));
    f.service.recordArchive({day: '2026-10-01', asOf, rows, truncated});
  }
  archive(0, [old]);
  f.service.saveGoal(roomId, {targetCostFen: 1200, targetOrders: 8});
  assert.equal((await f.detail()).session.targetOrders, 8);
  const before = f.store.get('session', roomId);
  archive(1, [verified]);
  assert.equal(f.store.get('confirmed', roomId).observedAt, verified.observedAt);
  assert.deepEqual(f.store.get('session', roomId), before);
  archive(2, []);
  await assert.rejects(f.detail(), {status: 403});
  f.restart();
  archive(2, [row]);
  await assert.rejects(f.detail(), {status: 403});
  for (const change of [{learningKey: null}, {learningKey: undefined}, {observedAt: old.observedAt},
    {ordersAt: old.ordersAt}, {observedAt: verified.observedAt}, {ordersAt: verified.ordersAt},
    {orderCount: null}, {accountIds: [b, c]}, {endedAt: endedAt + 1}]) {
    archive(3, [{...row, ...change}]);
    await assert.rejects(f.detail(), {status: 403});
  }
  archive(3, [row], true);
  await assert.rejects(f.detail(), {status: 403});
  archive(3, [row], false, [a]);
  await assert.rejects(f.detail(), {status: 403});
  assert.deepEqual(f.store.get('session', roomId), before);
  archive(4, [row]);
  const {session, eventCount} = await f.detail();
  assert.deepEqual(session.accountIds, [a, b]);
  assert.equal(session.sessionSpendFen, 750);
  assert.equal(session.targetOrders, null);
  assert.equal(session.anchorName, '乙');
  assert.equal(session.complete, true);
  assert.equal(eventCount, 1);
  assert.notEqual(f.store.get('session', roomId).binding, before.binding);
  assert.deepEqual(f.store.list('session', {roomId, binding: before.binding, versions: true}), [before]);
});
