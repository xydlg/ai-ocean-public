import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {retainLimit, updateAccount} from '../src/orgbravo/center.mjs';
import {roomGroups} from '../src/orgbravo/center-rooms.mjs';
import {collecting, createCenterSelection, selectedProbes} from '../src/orgbravo/center-selection.mjs';
import {createCenterStore, flags, freshMs} from '../src/orgbravo/center-store.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';

const start = Date.parse('2026-12-15T11:59:59+08:00');
const ids = ['9300000000000000001', '9300000000000000002'];
const live = {roomId: '701', anchorId: '801', awemeId: 'host', name: '主播', startedAt: start - 60_000,
  endedAt: null, status: 'LIVING', reportedSpendFen: 0};
const interval = 20_000;

function open(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  store.directory(ids.map(accountId => ({accountId, name: null})), start);
  const selection = createSelection({db, now: store.verifiedAt});
  let scope = createCenterSelection(selection, retainLimit);
  for (const row of store.accounts()) {
    updateAccount(store, row, 'awemes', [{awemeId: live.awemeId}], start, beijingDay(start), false);
    store.save(row, flags.awemes);
  }
  function select(accountIds) {
    const accounts = store.accounts().map(({accountId, data}) => ({accountId, awemes: data.awemes.rows}));
    selection.dispatch({deviceId: 'admin', authorize: () => store.verifiedAt() === start, summary: {accounts, rooms: []},
      request: {action: 'save', version: selection.version(), awemeId: live.awemeId, enabled: !!accountIds.length, accountIds}});
  }
  select(ids);
  const rows = at => scope.accounts(store.accounts(), at);
  function due(at) {
    const accounts = rows(at);
    return accounts.filter(selectedProbes(accounts, at, beijingDay(at), 60_000, interval)).map(row => row.accountId);
  }
  function receive(at, reports, accountId) {
    for (const row of rows(at)) {
      if (accountId && row.accountId !== accountId) continue;
      const previous = row.data.rooms;
      updateAccount(store, row, 'rooms', reports, at, beijingDay(at), true);
      scope.updated(row, previous, at, beijingDay(at));
      store.save(row, flags.rooms);
    }
  }
  const restart = () => { scope = createCenterSelection(createSelection({db, now: store.verifiedAt}), retainLimit); };
  return {rows, due, receive, restart, select, store};
}

test('同场全部零消耗户连续缺场仍逐户按在播节奏复核，缺报期间不沿用在播证据或生成下播', t => {
  const f = open(t);
  f.receive(start, [live]);
  for (let step = 1; step <= 4; step++) {
    const at = start + step * interval;
    assert.deepEqual(f.due(at - 1), []);
    assert.deepEqual(f.due(at), ids);
    f.receive(at, []);
    const accounts = f.rows(at);
    assert.ok(accounts.every(row => !collecting(row, at, beijingDay(at))));
    assert.deepEqual(roomGroups(accounts, at), []);
  }
  const recovered = start + 5 * interval;
  assert.deepEqual(f.due(recovered), ids);
  f.receive(recovered, [live]);
  assert.ok(f.rows(recovered).every(row => collecting(row, recovered, beijingDay(recovered))));
  const end = recovered + interval;
  f.receive(end, [{...live, status: 'END', endedAt: end - 1000}]);
  assert.deepEqual(f.due(end + interval), []);
  assert.deepEqual(roomGroups(f.rows(end), end).map(group => group.room.status), ['END']);
});

test('空回执复查不得越过单户退避，重启后按原勾选继续，取消勾选立即停止', t => {
  const f = open(t);
  f.receive(start, [live]);
  const missing = start + interval;
  f.receive(missing, []);
  const [row] = f.store.accounts();
  const retryAt = missing + 45_000;
  Object.assign(row.data.rooms, {failures: 1, limited: true, checkedAt: missing, retryAt});
  f.store.save(row, 0);
  f.restart();
  assert.deepEqual(f.due(missing + interval), [ids[1]]);
  assert.ok(f.rows(missing + interval).every(account => !collecting(account, missing + interval, beijingDay(missing))));
  assert.ok(f.due(retryAt).includes(ids[0]));
  f.select([]);
  assert.deepEqual(f.due(retryAt + interval), []);
});

test('重复空回执不延长最近在播时间，超过五分钟仍按普通轮询继续查，未产生下播', t => {
  const f = open(t);
  f.receive(start, [live]);
  for (let elapsed = interval; elapsed < freshMs; elapsed += interval) f.receive(start + elapsed, []);
  const last = start + freshMs - interval;
  assert.deepEqual(f.due(last + interval), []);
  assert.ok(f.due(last + 60_000).length > 0);
  assert.deepEqual(roomGroups(f.rows(last + 60_000), last + 60_000), []);
});

test('下播时间缺失时继续快速复查，缺开播时间的回执不能撤回待核状态', t => {
  const f = open(t);
  f.receive(start, [live]);
  f.receive(start + interval, [{...live, status: 'END'}]);
  const at = start + 2 * interval;
  assert.deepEqual(f.due(at), ids);
  f.receive(at, [{...live, startedAt: null}]);
  assert.ok(f.rows(at).every(row => !collecting(row, at, beijingDay(at))));
  assert.deepEqual(f.due(at + interval), ids);
  f.receive(at + interval, [live]);
  assert.ok(f.rows(at + interval).every(row => collecting(row, at + interval, beijingDay(at))));
});

test('先报在播的户开始缺场，同号另一户仍按自己的 20 秒时刻复查且独立确认', t => {
  const f = open(t);
  f.receive(start, [live], ids[0]);
  f.receive(start + 5000, [], ids[1]);
  f.receive(start + interval, [], ids[0]);
  const next = start + interval + 5000;
  assert.deepEqual(f.due(next - 1), []);
  assert.deepEqual(f.due(next), [ids[1]]);
  assert.ok(f.rows(next).every(row => !collecting(row, next, beijingDay(next))));
  f.receive(next, [live], ids[1]);
  assert.deepEqual(f.rows(next).map(row => collecting(row, next, beijingDay(next))), [false, true]);
});

test('一户缺场后另一户明确下播，立即核实此前的空回执，未补齐仍按 20 秒继续', t => {
  const f = open(t);
  f.receive(start, [live]);
  f.receive(start + interval, [], ids[0]);
  const end = start + interval + 5000;
  f.receive(end, [{...live, status: 'END', endedAt: end - 1000}], ids[1]);
  assert.deepEqual(f.due(end), [ids[0]]);
  f.receive(end, [], ids[0]);
  assert.deepEqual(f.due(end + interval - 1), []);
  assert.ok(f.due(end + interval).includes(ids[0]));
});
