import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {retainLimit, updateAccount} from '../src/orgbravo/center.mjs';
import {recent} from '../src/orgbravo/center-reports.mjs';
import {roomGroups} from '../src/orgbravo/center-rooms.mjs';
import {collecting, createCenterSelection, selectedProbes} from '../src/orgbravo/center-selection.mjs';
import {createCenterStore, flags, freshMs} from '../src/orgbravo/center-store.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';
import {createPendingClosure} from '../src/orgbravo/settlement.mjs';

const start = Date.parse('2026-12-14T12:00:00+08:00'), day = beijingDay(start);
const idleMs = 60_000, liveMs = 20_000, duration = 240_000;
const live = {roomId: '7101', anchorId: '7201', awemeId: 'A', status: 'LIVING', startedAt: start - 30_000, endedAt: null};
const other = {...live, roomId: '7102', anchorId: '7202', awemeId: 'B'};
const closed = {...live, status: 'END', startedAt: start - 120_000, endedAt: start - 60_000, reportedSpendFen: 125};
const idOf = row => row.accountId;

function setup(t, size) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  const ids = Array.from({length: size}, (_, i) => String(9300000000000000001n + BigInt(i)));
  store.directory(ids.map(accountId => ({accountId, name: null})), start - 1000);
  const selection = createSelection({db, now: () => start});
  let scope = createCenterSelection(selection, retainLimit);

  function grant(row, handles, at) {
    updateAccount(store, row, 'awemes', handles.map(awemeId => ({awemeId})), at, day, false);
    store.save(row, flags.awemes);
  }
  for (const row of store.accounts()) grant(row, ['A', 'B', 'C'], store.verifiedAt());

  function select(awemeId, accountIds, enabled, manualAccountIds) {
    const accounts = store.accounts().map(({accountId, data}) => ({accountId, awemes: data.awemes.rows}));
    selection.dispatch({deviceId: 'admin', summary: {accounts, rooms: []},
      authorize: () => recent(store.verifiedAt(), start, freshMs),
      request: {action: 'save', version: selection.version(), awemeId, enabled, accountIds,
        ...(manualAccountIds && {manualAccountIds})}});
  }

  const accounts = at => scope.accounts(store.accounts(), at);
  function openRoster(at) {
    const orderNames = {A: '甲主播'};
    const roster = createRoster({db, now: () => at, orderNames});
    scope = createCenterSelection(selection, retainLimit, createPendingClosure(db, roster.orderBinding));
    return () => {
      const rows = accounts(at);
      roster.capture(rows, roomGroups(rows, at, orderNames, roster.orderBinding), at);
    };
  }
  function due(at) {
    const rows = accounts(at);
    const probe = selectedProbes(rows, at, day, idleMs, liveMs);
    return rows.filter(probe).sort((a, b) => probe.priority(a) - probe.priority(b) || probe.deadline(a) - probe.deadline(b));
  }
  function observe(row, at, rooms) {
    const previous = row.data.rooms;
    updateAccount(store, row, 'rooms', rooms, at, day, !!row.pendingClosure);
    scope.updated(row, previous, at, day);
    store.save(row, flags.rooms);
  }
  return {ids, store, select, grant, accounts, openRoster, due, next: at => due(at)[0], observe};
}

test('八户同选在播号和空闲号时，合查不早于在播复查节奏', t => {
  const f = setup(t, 8);
  for (const id of ['A', 'B']) f.select(id, f.ids, true);
  for (const row of f.accounts(start)) f.observe(row, start, [live]);
  assert.deepEqual(f.due(start + liveMs - 1), []);
  assert.deepEqual(f.due(start + liveMs).map(idOf), f.ids);
});

function sweep(f, activeId) {
  const times = new Map(f.ids.map(id => [id, []]));
  for (let elapsed = 0; elapsed <= duration; elapsed += 1000) {
    const at = start + elapsed;
    for (;;) {
      const row = f.next(at);
      if (!row) break;
      const history = times.get(row.accountId);
      assert.notEqual(history.at(-1), elapsed, row.accountId + ' 在同轮重复发起探测');
      history.push(elapsed);
      f.observe(row, at, row.accountId === activeId ? [other] : []);
    }
  }
  return times;
}

function checkGaps(times, limit, key) {
  const boundaries = [0, ...times];
  assert.ok(duration - boundaries.at(-1) < limit, key + ' 超过探测期限，探测时刻 ' + JSON.stringify(times));
  for (let i = 1; i < boundaries.length; i++) {
    const gap = boundaries[i] - boundaries[i - 1];
    assert.ok(gap <= limit, key + ' 探测间隔 ' + gap + 'ms，探测时刻 ' + JSON.stringify(times));
  }
}

test('同号两户空闲时每分钟轮换，首户在途时不重复派发', t => {
  const f = setup(t, 2);
  f.select('A', f.ids, true);
  const first = f.next(start);
  const rows = f.accounts(start);
  rows.find(row => row.accountId === first.accountId).busy = flags.rooms;
  const probe = selectedProbes(rows, start, day, idleMs, liveMs);
  assert.ok(!rows.some(row => !row.busy && probe(row)));
  f.observe(first, start, []);
  assert.deepEqual(f.due(start + idleMs - 1), []);
  const second = f.next(start + idleMs);
  assert.notEqual(second.accountId, first.accountId);
  f.observe(second, start + idleMs, []);
  assert.deepEqual(f.due(start + 2 * idleMs - 1), []);
  assert.equal(f.next(start + 2 * idleMs).accountId, first.accountId);
});

for (const size of [7, 304]) {
  test(size + ' 户同号冷启动仅查一户，此后每号至多间隔 60 秒、每对至多间隔 120 秒', t => {
    const f = setup(t, size);
    f.select('A', f.ids, true);
    const times = sweep(f, null);
    const all = [...times.values()].flat().sort((a, b) => a - b);
    assert.equal(all.filter(at => at === 0).length, 1);
    checkGaps(all, idleMs, 'A');
    for (const [id, values] of times) checkGaps(values, 120_000, id);
  });
}

test('同轮到期的在播、空闲号探测和逐户轮查保留各自的优先级与截止时刻', t => {
  const f = setup(t, 5);
  f.select('A', [f.ids[0]], true);
  f.select('B', [f.ids[1]], true);
  f.select('C', f.ids.slice(2), true);
  const rows = f.accounts(start);
  f.observe(rows[2], start, []);
  f.observe(rows[3], start + 40_000, []);
  f.observe(rows[1], start + 61_000, []);
  f.observe(rows[4], start + 80_000, []);
  f.observe(rows[0], start + 102_000, [live]);
  const at = start + 123_000, accounts = f.accounts(at);
  const probe = selectedProbes(accounts, at, day, idleMs, liveMs);
  assert.deepEqual(accounts.filter(probe).map(row => [row.accountId, probe.priority(row), probe.deadline(row) - start]),
    [[f.ids[0], 0, 122_000], [f.ids[1], 1, 121_000], [f.ids[2], 2, 120_000]]);
});

for (const seconds of [5, 180]) {
  test('首户退避 ' + seconds + ' 秒，其他户按分钟探测，成功回执不能掩盖首户失败或推迟重试', t => {
    const f = setup(t, 2);
    f.select('A', f.ids, true);
    const [first, second] = f.accounts(start);
    const retryAt = start + seconds * 1000;
    Object.assign(first.data.rooms, {selection: first.selectionStamp, failures: 1, checkedAt: start, retryAt, limited: seconds === 180});
    f.store.save(first, 0);
    for (let at = start; at < retryAt; at += idleMs) {
      const due = f.due(at);
      assert.deepEqual(due.map(idOf), [second.accountId]);
      f.observe(due[0], at, []);
      assert.equal(f.accounts(at)[0].probeCovered, false);
      assert.deepEqual(f.due(at), []);
      assert.deepEqual(f.due(Math.min(at + idleMs, retryAt) - 1), []);
    }
    assert.deepEqual(f.due(retryAt).map(idOf), [first.accountId]);
  });
}

test('同户多号优先合查，仅带上本户启用且已获授权的抖音号', t => {
  const f = setup(t, 5), shared = f.ids.at(-1);
  f.select('A', f.ids, true);
  f.select('B', [shared], true);
  f.select('C', f.ids, false);
  const first = f.next(start);
  assert.equal(first.accountId, shared);
  assert.deepEqual(first.selectedAwemes, new Set(['A', 'B']));
  f.observe(first, start, []);
  assert.deepEqual(f.due(start), []);
});

test('手选号失败不能代替同号其他户的首查，官方号正常覆盖，空闲失败户按分钟重测', t => {
  const f = setup(t, 3);
  const [shared, linked, spare] = f.ids;
  f.grant(f.store.accounts()[0], ['B'], start);
  f.select('A', [shared, linked], true, [shared]);
  f.select('B', [shared, spare], true);
  f.observe(f.next(start), start, Object.assign([], {failedManualAwemeIds: ['A']}));
  assert.deepEqual(f.accounts(start).map(row => row.probeCovered), [false, false, true]);
  assert.deepEqual(f.due(start).map(idOf), [linked]);
  f.observe(f.next(start), start + 1, []);
  assert.deepEqual(f.due(start + idleMs - 1), []);
  assert.deepEqual(f.due(start + idleMs).map(idOf).sort(), [shared, spare]);
  f.observe(f.accounts(start + idleMs)[0], start + idleMs, []);
  assert.equal(f.accounts(start + idleMs)[0].probeCovered, true);
});

test('手选号在播时读取失败只复查该号，同户官方号的在播凭据仍然有效', t => {
  const f = setup(t, 2);
  const [shared] = f.ids;
  f.grant(f.store.accounts()[0], ['B'], start);
  f.select('A', [shared], true, [shared]);
  f.select('B', [shared], true);
  f.observe(f.next(start), start, [live]);
  const at = start + liveMs;
  f.observe(f.next(at), at, Object.assign([other], {failedManualAwemeIds: ['A']}));
  const [row] = f.accounts(at);
  assert.deepEqual(row.liveAwemes, new Set(['B']));
  assert.deepEqual(row.rechecking, new Set(['A']));
  assert.ok(collecting(row, at, day));
  assert.deepEqual(f.due(at + liveMs - 1), []);
  assert.deepEqual(f.due(at + liveMs).map(idOf), [shared]);
});

test('在播号每 20 秒带查空闲号，空闲号在其余户仍须逐对覆盖', t => {
  const f = setup(t, 5), shared = f.ids.at(-1);
  f.select('A', f.ids, true);
  f.select('B', [shared], true);
  const times = sweep(f, shared);
  assert.deepEqual(times.get(shared), Array.from({length: duration / liveMs + 1}, (_, i) => i * liveMs));
  for (const id of f.ids.slice(0, -1)) checkGaps(times.get(id), 120_000, id);
  const at = start + duration;
  assert.deepEqual(f.accounts(at).filter(row => collecting(row, at, day)).map(idOf), [shared]);
});

test('发现同号在播立即复核刚空查的户和未查户，排除撤权、停用和未选配对', t => {
  const f = setup(t, 6);
  const [source, empty, missing, revoked, unrelated] = f.ids;
  f.select('A', [source, empty, missing, revoked], true);
  f.select('B', [unrelated], true);
  f.select('C', f.ids, false);
  const rows = f.accounts(start);
  f.grant(rows[3], ['B', 'C'], start);
  f.store.request(revoked, flags.rooms);
  f.observe(rows[1], start, []);
  f.observe(rows[4], start, [live]);
  const found = start + 1;
  f.observe(rows[0], found, [live]);
  const due = f.due(found);
  assert.deepEqual(due.map(idOf), [empty, missing]);
  assert.ok(due.every(row => !collecting(row, found, day)));
  f.observe(due[0], found, []);
  f.observe(due[1], found, [live]);
  assert.deepEqual(f.accounts(found).filter(row => collecting(row, found, day)).map(idOf), [source, missing]);
  assert.deepEqual(f.due(found + liveMs - 1), []);
  assert.deepEqual(f.due(found + liveMs).map(idOf), [source, empty, missing]);
});

test('同场连续确认在播按各户自身时刻间隔 20 秒，换场后立即重新核实', t => {
  const f = setup(t, 2);
  f.select('A', f.ids, true);
  const [first, second] = f.accounts(start);
  f.observe(first, start, [live]);
  f.observe(second, start + 5000, []);
  const next = start + liveMs;
  const due = f.due(next);
  assert.deepEqual(due.map(idOf), [first.accountId]);
  f.observe(due[0], next, [live]);
  assert.deepEqual(f.due(next + 4999), []);
  const later = f.due(next + 5000);
  assert.deepEqual(later.map(idOf), [second.accountId]);
  f.observe(later[0], next + 5000, []);
  const changed = next + liveMs;
  f.observe(f.next(changed), changed, [{...live, roomId: '7103', startedAt: changed - 1000}]);
  assert.deepEqual(f.due(changed).map(idOf), [second.accountId]);
});

test('两户先后确认同房不会触发反向补查，同秒开播的另一房间仍须立即核实', t => {
  const f = setup(t, 2);
  f.select('A', f.ids, true);
  const [first, second] = f.accounts(start);
  f.observe(first, start, [live]);
  f.observe(second, start + 5000, [live]);
  const at = start + liveMs;
  assert.deepEqual(f.due(at - 1), []);
  assert.deepEqual(f.due(at).map(idOf), [first.accountId]);
  const next = {...live, roomId: '7103'};
  f.observe(f.next(at), at, [next]);
  assert.deepEqual(f.due(at).map(idOf), [second.accountId]);
  f.observe(f.next(at), at + 1, [next]);
  assert.deepEqual(f.due(at + 1), []);
});

test('首次查到已下播房间且无历史待核实结算，本轮登记后仍按 120 秒一轮分散探测', t => {
  const f = setup(t, 3);
  f.select('A', f.ids, true);
  const capture = f.openRoster(start);
  for (let i = 0; i <= 3; i++) {
    const at = start + i * 40_000;
    const due = f.due(at);
    assert.deepEqual(due.map(idOf), [f.ids[i % 3]]);
    f.observe(due[0], at, [closed]);
    if (i === 0) capture();
    assert.deepEqual(f.due(at), []);
    assert.deepEqual(f.due(at + 39_999), []);
  }
});

const midnight = Date.parse('2026-12-15T00:00:00+08:00');
for (const [boundary, at, urgent] of [
  ['下播后 59,999 毫秒', closed.endedAt + 59_999, true],
  ['下播后 60,000 毫秒', closed.endedAt + 60_000, false],
  ['北京换日前 120,001 毫秒', midnight - 120_001, false],
  ['北京换日前 120,000 毫秒', midnight - 120_000, true],
]) {
  test(boundary + (urgent ? '仅优先补查已选且已授权的未核户' : '继续普通轮查'), t => {
    const f = setup(t, 5);
    f.select('A', f.ids.slice(0, 4), true);
    const directory = f.store.accounts();
    f.store.directory(directory, at);
    for (const [i, row] of directory.entries()) f.grant(row, i === 3 ? ['B'] : ['A'], at);
    f.openRoster(at);
    f.observe(f.next(at), at, [closed]);
    const rows = f.accounts(at);
    const probe = selectedProbes(rows, at, day, idleMs, liveMs);
    const due = rows.filter(probe).map(row => [row.accountId, probe.priority(row)]);
    assert.deepEqual(due, urgent ? [[f.ids[1], 0], [f.ids[2], 0]] : []);
  });
}

test('同日已有待核实结算，重建调度器后首次读到同房下播立即优先补查原选户', t => {
  const f = setup(t, 3);
  f.select('A', f.ids, true);
  const capture = f.openRoster(start);
  f.observe(f.next(start), start, [closed]);
  capture();
  const at = start + 5000;
  f.openRoster(at);
  const [first] = f.due(at);
  assert.equal(first.pendingClosure(first, closed, at)?.status, 'pending');
  f.observe(first, at, [closed]);
  const rows = f.accounts(at);
  const probe = selectedProbes(rows, at, day, idleMs, liveMs);
  assert.deepEqual(rows.filter(probe).map(row => [row.accountId, probe.priority(row)]), f.ids.slice(1).map(id => [id, 0]));
});

test('空回执、失败、限流和未完成的回执均不能沿用上次在播证据', t => {
  const f = setup(t, 2);
  f.select('A', f.ids, true);
  f.observe(f.accounts(start)[0], start, [live]);
  const [saved] = f.store.accounts();
  const at = start + 1;
  for (const issue of [{failures: 1}, {limited: true}, {checkedAt: at}]) {
    f.store.save({...saved, data: {...saved.data, rooms: {...saved.data.rooms, ...issue}}}, 0);
    const rows = f.accounts(at);
    assert.equal(rows[0].probeCovered, false);
    assert.ok(rows.every(row => !collecting(row, at, day)));
  }
  f.store.save(saved, 0);
  f.observe(f.accounts(at)[0], at, []);
  assert.ok(f.accounts(at).every(row => !collecting(row, at, day)));
  assert.deepEqual(f.due(at), []);
});
