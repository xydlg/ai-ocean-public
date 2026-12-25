import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {transaction} from '../src/runtime/transaction.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {updateAccount} from '../src/orgbravo/center.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {historicalEvidence} from '../src/orgbravo/learning-operator-windows.mjs';
import {learningPatterns} from '../src/orgbravo/learning-patterns.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';

const minute = 60_000;
const day = 1_440 * minute;
const initial = Date.parse('2026-12-01T09:00:00+08:00');
const accountIds = ['981234567890123456789010', '981234567890123456789020'];
const awemeId = 'synthetic_identity';
const anchorId = '98123456789012345030';
const roomId = '98123456789012345040';
const businessId = '981234567890123456789050';
const orderName = '合成业务姓名';
const config = {orderNames: {[awemeId]: orderName}, orderAnchorIds: {[businessId]: orderName},
  anchorLabels: {[awemeId]: '合成展示名'}};

function full(at, rooms) {
  const accounts = accountIds.map(accountId => ({accountId, awemes: [{awemeId, name: '合成平台昵称'}]}));
  return {company: 'orgbravo', version: '2.0', asOf: at, accounts, rooms,
    health: {directoryReady: true, ordersEnabled: true, directoryAt: at, directory: {accounts: 2, rooms: 2, awemes: 2}}};
}

function sample(at, elapsed, end, spend, orders) {
  const through = end ?? at;
  return {roomId, anchorId, awemeId, startedAt: through - elapsed, endedAt: end, observedAt: at, ordersAt: at,
    accountIds: accountIds.toReversed(), status: end ? 'END' : 'LIVING', sessionSpendFen: spend, orderCount: orders,
    partial: false, spendByAccount: accountIds.map((accountId, i) => ({accountId, at, fen: i ? spend : 0})),
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    costBasis: {firstAt: through, through, spendFen: spend, orderCount: orders, unmatchedSpendFen: 0}};
}

function closed(n, at) {
  return Array.from({length: n}, (_, i) => ({
    ...sample(at, 500, at - (20 * minute + 1000 * i), i * 100, i),
    roomId: String(BigInt(roomId) + BigInt(i)),
  }));
}

function fixture(t) {
  const path = mkdtempSync(join(tmpdir(), 'orgbravo-knowledge-rooms-'));
  let db, library, archive, roster, at;
  const now = () => at;
  function open(settings) {
    db?.close();
    db = new DatabaseSync(join(path, 'center.sqlite'));
    db.exec('PRAGMA foreign_keys=ON');
    roster = createRoster({db, now, ...settings});
    archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
    library = null;
  }
  function enable() {
    library = transaction(db, () => createKnowledgeRooms({db, now, orderBinding: roster.orderBinding, label: roster.label}));
  }
  function record(state) {
    at = state.asOf;
    archive.record(state);
    library?.record(state);
  }
  function read(state, ids) {
    return library.read(state, ids);
  }
  function reopen(settings) {
    open(settings);
    enable();
  }
  t.after(() => {
    try { db?.close(); }
    finally { rmSync(path, {recursive: true, force: true}); }
  });
  at = initial;
  open(config);
  return {now, enable, record, read, reopen, get db() { return db; }, get library() { return library; },
    capture(stamp) { at = stamp; roster.capture([], [], at); },
    changes: () => db.prepare('SELECT total_changes() AS n').get().n};
}

test('中心首次从既有 24 场归档回填，重复轮次和重启均不重复，未记录目标也可汇总，查询全程只读', t => {
  const f = fixture(t);
  f.record(full(initial, closed(24, initial)));
  f.enable();
  const today = full(initial + day, []);
  f.record(today);
  const before = f.changes();
  f.record(today);
  assert.equal(f.changes(), before);
  const {sessions, facts} = f.read(today, accountIds);
  assert.equal(sessions.length, 24);
  assert.ok(sessions.every(row => row.mature && row.complete && row.identified && row.status === 'END'));
  assert.equal(new Set(sessions.map(row => row.binding)).size, 1);
  assert.deepEqual(sessions[0].accountIds, accountIds);
  assert.equal(sessions[0].anchorName, '合成展示名');
  assert.deepEqual(facts, []);
  const [group] = learningPatterns(sessions, facts);
  assert.deepEqual([group.rooms, group.zeroOrderRooms, group.orders, group.spendFen, group.costFen], [24, 1, 276, 27_600, 100]);
  const stored = JSON.stringify(f.db.prepare('SELECT * FROM td_knowledge_rooms').all());
  for (const word of [orderName, businessId, '合成展示名', '合成平台昵称', 'targetCostFen', 'goal', 'note']) {
    assert.equal(stored.includes(word), false);
  }
  f.reopen({...config, anchorLabels: {[awemeId]: '更新后的展示名'}});
  f.db.exec('PRAGMA query_only=ON');
  const again = f.read(today, accountIds.toReversed());
  assert.equal(again.sessions[0].binding, sessions[0].binding);
  assert.equal(again.sessions[0].anchorName, '更新后的展示名');
  assert.equal(again.sessions.length, 24);
  assert.equal(f.changes(), 0);
  f.reopen({...config, orderAnchorIds: {'12345678901234567890': orderName}});
  assert.deepEqual(f.read(today, accountIds), {sessions: [], facts: []});
});

test('只保留 30、120 分钟边界两侧最近配对回执，等到下播十五分钟后的实单回执，迟单订正后只计整场', t => {
  const f = fixture(t);
  f.enable();
  for (const m of [10, 28, 29, 31, 32, 60, 118, 119, 121, 122, 140]) {
    const at = initial + m * minute;
    const row = sample(at, m * minute, null, 100 * m, m);
    if (m === 31) row.status = 'PAUSE';
    f.record(full(at, [row]));
    assert.deepEqual(f.read(full(at, [row]), accountIds), {sessions: [], facts: []});
  }
  const end = initial + 150 * minute;
  const closing = (delay, n) => {
    const at = end + delay * minute;
    return full(at, [sample(at, 150 * minute, end, 15_000, n)]);
  };
  const early = closing(14, 150);
  f.record(early);
  const waiting = f.read(early, accountIds);
  assert.equal(waiting.sessions[0].mature, false);
  assert.equal(learningPatterns(waiting.sessions, waiting.facts)[0].rooms, 0);
  const mature = closing(15, 150);
  f.record(mature);
  const {sessions, facts} = f.read(mature, accountIds);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].corrected, false);
  assert.deepEqual(facts.map(row => row.orderCount), [29, 31, 119, 121]);
  const [group] = learningPatterns(sessions, facts);
  assert.deepEqual(group.stages.map(row => [row.rooms, row.orders, row.spendFen, row.durationMs / minute]),
    [[1, 29, 2900, 29], [1, 88, 8800, 88], [1, 29, 2900, 29]]);
  assert.deepEqual(f.read(mature, accountIds.slice(0, 1)), {sessions: [], facts: []});
  f.reopen(config);
  assert.deepEqual(f.read(mature, accountIds), {sessions, facts});
  const revised = closing(16, 151);
  f.record(revised);
  const result = f.read(revised, accountIds);
  assert.equal(result.sessions[0].binding, sessions[0].binding);
  assert.equal(result.sessions[0].corrected, true);
  assert.deepEqual(result.facts, []);
  const [updated] = learningPatterns(result.sessions, result.facts);
  assert.deepEqual([updated.rooms, updated.orders, updated.correctedRooms], [1, 151, 1]);
  assert.ok(updated.stages.every(row => row.rooms === 0));
});

test('缺失、重复、错绑及未配对的阶段回执一律排除，同一时点的两条边界读数去重', t => {
  const f = fixture(t);
  f.enable();
  const at = initial + 30 * minute;
  const row = sample(at, 30 * minute, null, 5000, 5);
  const changed = {...row, [Symbol.for('orgbravo.orderBinding')]: null};
  for (const rooms of [[{...row, partial: true}], [row, row], [changed], [{...row, costBasis: null}],
    [{...row, orderCount: 6}], [{...row, roomId: '123456789012345678901'}],
    [{...row, spendByAccount: []}]]) f.record(full(at, rooms));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_knowledge_stages').get().n, 0);
  f.record(full(at, [row]));
  const before = f.changes();
  f.record(full(at, [row]));
  assert.equal(f.changes(), before);
  const state = full(initial + 70 * minute, [sample(initial + 70 * minute, 50 * minute, initial + 50 * minute, 8000, 8)]);
  f.record(state);
  assert.deepEqual(f.read(state, accountIds).facts.map(row => row.orderCount), [5]);
  f.db.exec('UPDATE td_knowledge_stages SET orderCount=3');
  assert.deepEqual(f.read(state, accountIds).facts, []);
});

test('阶段边界以外发生的累计读数回退也会使旧分段失效，重启后仍按最终整场核算', t => {
  const f = fixture(t);
  f.enable();
  for (const [m, orders] of [[30, 3], [45, 8], [46, 7], [60, 9]]) {
    const at = initial + m * minute;
    f.record(full(at, [sample(at, m * minute, null, m * 100, orders)]));
  }
  f.reopen(config);
  const at = initial + 90 * minute;
  const state = full(at, [sample(at, 70 * minute, at - 20 * minute, 7000, 10)]);
  f.record(state);
  const {sessions, facts} = f.read(state, accountIds);
  assert.equal(sessions[0].corrected, true);
  assert.deepEqual(facts, []);
  const [group] = learningPatterns(sessions, facts);
  assert.deepEqual([group.rooms, group.spendFen, group.orders], [1, 7000, 10]);
  assert.ok(group.stages.every(row => row.rooms === 0));
});

test('中心记录可定位的配对回退并继续采集，重启后仅供历史复盘局部比较，终值另有订正时降为观察', t => {
  const f = fixture(t);
  f.enable();
  const stamp = m => initial + m * minute;
  for (const [m, orders, cutoff] of [[3, 2], [4, 1, 2.5], [4.25, 1], [5, 1], [15, 3], [17, 4], [28, 7]]) {
    const through = stamp(cutoff ?? m), at = stamp(m) + 10_000, spendFen = m * 100;
    const room = sample(at, at - initial, null, spendFen + 100, orders + 1);
    room.costBasis = {firstAt: through, through, spendFen, orderCount: orders, unmatchedSpendFen: 100};
    f.record(full(at, [room]));
    f.record(full(at, [room]));
  }
  const close = (m, orders) => full(stamp(m), [sample(stamp(m), 40 * minute, stamp(40), 5000, orders)]);
  const view = close(55, 10);
  f.record(view);
  f.reopen(config);
  const [session] = f.library.reviewSessions(view, accountIds).sessions;
  assert.equal(session.corrected, true);
  assert.equal(session.receiptCorrected, false);
  const facts = f.library.history(session);
  assert.deepEqual(facts.map(row => row.paired.through), [3, 2.5, 5, 15, 17, 28].map(stamp));
  assert.deepEqual(facts.filter(row => row.corrected).map(row => row.revisedAt), [stamp(4) + 10_000]);
  assert.equal(f.library.history({...session, binding: 'invalid'}), null);
  const before = f.changes();
  const old = f.library.evidence(view, accountIds, [roomId], (_, readings) => ({readings: readings()}));
  assert.deepEqual(old.rooms, [{readings: null}]);
  const events = [{id: 'bid', roomId, accountId: accountIds[0], targetId: '12345', source: 'manual', edition: 'marketing',
    action: 'bid', previous: 1000, next: 1050, at: stamp(16), until: stamp(16) + 1000}];
  const review = historicalEvidence({session, facts, events, complete: true, interference: [], at: f.now()});
  assert.equal(review.complete, true);
  const [row] = review.windows;
  assert.equal(row.status, 'ready');
  assert.deepEqual([row.before.orders, row.before.spendFen, row.after.orders, row.after.spendFen], [2, 1000, 3, 1100]);
  assert.equal(f.changes(), before);
  const updated = close(56, 11);
  f.record(updated);
  const [receipt] = f.library.reviewSessions(updated, accountIds).sessions;
  assert.equal(receipt.receiptCorrected, true);
  const observed = historicalEvidence({session: receipt, facts: f.library.history(receipt), events,
    complete: true, interference: [], at: f.now()});
  assert.equal(observed.complete, false);
  assert.equal(observed.windows[0].status, 'unavailable');
  assert.deepEqual(observed.windows[0].after, row.after);
  f.db.prepare('UPDATE td_knowledge_pairs SET corrected=1 WHERE roomId=? AND through=?').run(roomId, stamp(15));
  assert.equal(f.library.history(receipt), null);
});

test('授权按最新完整户组复核，停采同组可读，缺户、改组、目录失效、身份变化、撤回和结算待查均不能沿用旧结果', t => {
  const f = fixture(t);
  const today = full(initial + day, []);
  const selection = createSelection({db: f.db, now: () => today.asOf});
  const directory = createCenterStore(f.db);
  directory.directory(today.accounts.map(({accountId}) => ({accountId, name: null})), today.asOf);
  for (const account of directory.accounts()) {
    updateAccount(directory, account, 'awemes', [{awemeId}], today.asOf, beijingDay(today.asOf));
    directory.save(account, 0);
  }
  const select = (enabled, ids) => selection.dispatch({deviceId: 'admin', summary: today,
    authorize: () => today.health.directoryReady, request: {action: 'save', version: selection.version(),
      awemeId, enabled, accountIds: ids}});
  select(true, accountIds);
  f.enable();
  f.record(full(initial, closed(3, initial)));
  f.record(today);
  const read = () => f.read(today, accountIds).sessions;
  assert.equal(read().length, 3);
  for (const ids of [[], accountIds.slice(1), accountIds.slice(0, 1)]) assert.deepEqual(f.read(today, ids).sessions, []);
  select(false, accountIds);
  assert.equal(read().length, 3);
  select(true, accountIds.slice(1));
  assert.deepEqual(read(), []);
  select(true, accountIds);
  assert.equal(read().length, 3);
  for (const change of [
    state => { state.demo = true; },
    state => { state.health.directoryReady = false; },
    state => { state.health.ordersEnabled = false; },
    state => { state.health.directory.accounts--; },
    state => { state.health.directoryAt -= 5 * minute; },
    state => { state.health.collectorError = '合成故障'; },
  ]) {
    const state = structuredClone(today);
    change(state);
    assert.throws(() => f.read(state, accountIds), {status: 503});
  }
  const missing = structuredClone(today);
  missing.accounts[0].awemes = [];
  assert.deepEqual(f.read(missing, accountIds).sessions, []);
  const conflicting = full(today.asOf, [{...closed(1, today.asOf)[0], roomId: '777', anchorId: '888'}]);
  assert.deepEqual(f.read(conflicting, accountIds).sessions, []);
  const [a, b, c] = read();
  f.db.prepare('UPDATE td_session_archive SET active=0 WHERE roomId=?').run(a.roomId);
  f.db.prepare("UPDATE td_settlement SET status='pending' WHERE roomId=?").run(b.roomId);
  f.db.prepare('UPDATE td_session_archive SET orderCount=orderCount+1 WHERE roomId=?').run(c.roomId);
  assert.deepEqual(read(), []);
});

for (const first of ['archive', 'settlement']) {
  test('三十日清理后长期保留已核实终值和阶段读数，撤回、待查场次不会重新出现，先清理 ' + first, t => {
    const f = fixture(t);
    f.enable();
    const at = initial + 30 * minute;
    f.record(full(at, [sample(at, 30 * minute, null, 2000, 2)]));
    const ended = initial + 60 * minute;
    const state = full(ended + 20 * minute, [sample(ended + 20 * minute, 60 * minute, ended, 4000, 4),
      ...[1, 2, 3].map(i => ({...sample(ended + 20 * minute, 500, initial - 1000 * i, 100, 1),
        roomId: String(BigInt(roomId) + BigInt(i))}))]);
    f.record(state);
    const [a, b, c, d] = f.read(state, accountIds).sessions;
    f.db.prepare('UPDATE td_session_archive SET active=0 WHERE roomId=?').run(b.roomId);
    f.db.prepare("UPDATE td_settlement SET status='pending' WHERE roomId=?").run(c.roomId);
    f.db.prepare('DELETE FROM td_session_archive WHERE roomId=?').run(d.roomId);
    const later = full(initial + 31 * day, []);
    if (first === 'settlement') f.capture(later.asOf);
    f.record(later);
    if (first === 'archive') f.capture(later.asOf);
    f.reopen(config);
    for (const table of ['td_session_archive', 'td_settlement']) {
      assert.equal(f.db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0);
    }
    const {sessions, facts} = f.read(later, accountIds);
    assert.deepEqual(sessions, [a]);
    assert.equal(facts.length, 1);
    assert.deepEqual(f.read(later, accountIds.slice(1)), {sessions: [], facts: []});
    f.reopen({...config, orderNames: {}, orderAnchorIds: {}});
    assert.deepEqual(f.read(later, accountIds), {sessions: [], facts: []});
    assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  });
}

test('多轮分批推进历史回填，直接核对中心最新归档，不复用未确认的同场订正', t => {
  const f = fixture(t);
  f.record(full(initial, closed(513, initial)));
  f.enable();
  const state = full(initial + day, []);
  for (const expected of [256, 512, 513]) {
    f.record(state);
    assert.equal(f.read(state, accountIds).sessions.length, expected);
  }
  const [first] = f.read(state, accountIds).sessions;
  f.db.prepare('UPDATE td_knowledge_rooms SET orderCount=3 WHERE roomId=?').run(first.roomId);
  assert.equal(f.read(state, accountIds).sessions.length, 512);
  f.db.prepare('UPDATE td_knowledge_rooms SET orderCount=9223372036854775807 WHERE roomId=?').run(first.roomId);
  assert.equal(f.read(state, accountIds).sessions.length, 512);
});

test('只读期间回填失败不移动游标，恢复可写后从同一批原归档继续', t => {
  const f = fixture(t);
  const state = full(initial, closed(257, initial));
  f.record(state);
  f.enable();
  f.db.exec('PRAGMA query_only=ON');
  assert.throws(() => f.record(state), /readonly/u);
  assert.equal(f.db.isTransaction, false);
  assert.deepEqual(f.read(state, accountIds), {sessions: [], facts: []});
  f.db.exec('PRAGMA query_only=OFF');
  f.record(state);
  assert.equal(f.read(state, accountIds).sessions.length, 257);
});

test('正在回填时同日新下播和订正优先核实，历史超过查询上限仍保留已采集的全部事实', t => {
  const f = fixture(t);
  f.record(full(initial, closed(4097, initial)));
  f.enable();
  const at = initial + day;
  const current = {...closed(1, at)[0], roomId: '99999999999999999999'};
  const state = full(at, [current]);
  f.record(state);
  assert.equal(f.read(state, accountIds).sessions[0].roomId, current.roomId);
  const revised = {...current, observedAt: at + 1, ordersAt: at + 1, orderCount: 5,
    costBasis: {...current.costBasis, orderCount: 5}, spendByAccount: current.spendByAccount.map(part => ({...part, at: at + 1}))};
  const latest = full(at + 1, [revised]);
  f.record(latest);
  const first = f.read(latest, accountIds).sessions[0];
  assert.equal(first.orderCount, 5);
  assert.equal(first.corrected, true);
  for (let i = 0; i < 15; i++) f.record(latest);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_knowledge_rooms').get().n, 4098);
  const {sessions} = f.read(latest, accountIds);
  assert.equal(sessions.length, 4096);
  assert.equal(sessions.at(-1).roomId, String(BigInt(roomId) + 4094n));
});
