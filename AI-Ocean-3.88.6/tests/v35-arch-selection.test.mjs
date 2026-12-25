import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-16', at = Date.parse(day + 'T14:00:00+08:00');
const a = '9007199254740993123', b = '9007199254740993124', ids = [a, b];
const first = 'anchor_A', second = 'anchor_B';
const room = {roomId: '31001', anchorId: '41001', awemeId: first, status: 'LIVING',
  startedAt: at - 600_000, endedAt: null, reportedSpendFen: 1500};
const directory = ids.map(accountId => ({accountId, name: accountId}));

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {updateAccount, retainLimit} = await load('center');
  const {createCenterStore, flags, freshMs} = await load('center-store');
  const {createCenterSelection, collecting} = await load('center-selection');
  const {roomGroups, visibleRooms} = await load('center-rooms');
  const {createSelection} = await load('selection');
  const {selectedControls} = await load('selection-control');
  const {businessDirectory} = await load('business-directory');

  function setup(t) {
    const path = mkdtempSync(join(tmpdir(), 'v35-selection-'));
    const file = join(path, 'test.sqlite');
    t.after(() => rmSync(path, {recursive: true, force: true}));
    function open() {
      const db = new DatabaseSync(file);
      t.after(() => db.close());
      db.exec('PRAGMA journal_mode=WAL');
      const store = createCenterStore(db);
      const selection = createSelection({db, now: store.verifiedAt});
      const controls = selectedControls(selection, {tenant, collectionAccountIds: ids});
      const scope = createCenterSelection(selection, retainLimit);
      const rows = time => scope.accounts(store.accounts(), time);
      function save(awemeId, accountIds, version = selection.version(), manualAccountIds = []) {
        const accounts = store.snapshotAccounts().map(({accountId, data}) => ({accountId, awemes: data.awemes.rows}));
        return selection.dispatch({deviceId: 'admin', authorize: () => ids.every(store.exists),
          summary: {accounts, rooms: []}, request: {action: 'save', version, awemeId, enabled: !!accountIds.length,
            accountIds, manualAccountIds}});
      }
      function observe(time, reports) {
        const [row] = rows(time);
        const previous = row.data.rooms;
        updateAccount(store, row, 'rooms', reports, time, day, false);
        scope.updated(row, previous, time, day);
        store.save(row, flags.rooms);
        return visibleRooms(store, roomGroups(rows(time), time, {}), new Set(ids), {}, time, false);
      }
      return {db, store, selection, controls, scope, rows, save, observe};
    }
    const local = open();
    local.store.directory(directory, at);
    for (const row of local.store.accounts()) {
      const handles = row.accountId === a ? [first, second] : [first];
      updateAccount(local.store, row, 'awemes', handles.map(awemeId => ({awemeId})), at, day, false);
      local.store.save(row, flags.awemes);
    }
    return {...local, peer: open(), open};
  }

  test(tenant + ' 外层事务回滚后另一连接复用同一版本，只认已提交的调控和采集范围', t => {
    const {db, store, selection, scope, controls, save, peer} = setup(t);
    const business = businessDirectory(new Set(ids), () => selection, () => db);
    save(first, [a]);
    assert.throws(() => store.atomic(() => {
      save(second, [a, b], 1, [b]);
      assert.equal(selection.version(), 2);
      assert.equal(controls.allowsPair(a, second), true);
      assert.deepEqual(scope.accountIds(), new Set(ids));
      assert.deepEqual(business.ids(), new Set(ids));
      assert.equal(peer.selection.version(), 1);
      throw new Error('撤回外层事务');
    }), /撤回外层事务/u);
    peer.save(first, [], 1);
    assert.equal(selection.version(), 2);
    assert.deepEqual(selection.pairs(), new Map());
    assert.deepEqual(business.ids(), new Set());
    assert.deepEqual({allowed: controls.allowsPair(a, second), controls: controls.pairs(), requested: scope.requested(),
      ids: scope.accountIds()}, {allowed: false, controls: new Map(), requested: new Map(), ids: new Set()});
  });

  test(tenant + ' 外层回滚不把另一主播的未提交改选当作原主播连续采集依据', t => {
    const {store, selection, save, peer} = setup(t);
    save(first, [a]);
    const retained = () => selection.continuous(a, at, at + 1, new Set([first]));
    assert.throws(() => store.atomic(() => {
      save(second, [a]);
      assert.deepEqual(retained(), new Set([first]));
      throw new Error('撤回改选');
    }), /撤回改选/u);
    peer.save(first, ids);
    assert.equal(selection.since(a), at + 1);
    assert.deepEqual(retained(), new Set());
  });

  test(tenant + ' 同版并发提交仅一次生效，重开保留共用户，停用和手选不移交写权', t => {
    const {db, controls, scope, save, selection, peer, open} = setup(t);
    save(first, ids);
    db.exec('BEGIN');
    const version = selection.version();
    peer.save(second, ids, version, [b]);
    assert.equal(controls.allowsPair(a, second), false);
    assert.deepEqual(scope.requested().get(first), new Set(ids));
    db.exec('COMMIT');
    assert.throws(() => save(first, [], version), {status: 409});
    assert.equal(controls.allowsPair(a, second), true);
    assert.equal(controls.allowsPair(b, second), false);
    assert.equal(save(second, ids, 2, [b]).version, 2);
    save(first, []);
    const again = open();
    assert.deepEqual(again.controls.pairs(), new Map([[a, new Set([second])]]));
    assert.deepEqual(again.scope.requested(), new Map([[second, new Set(ids)]]));
    assert.deepEqual(again.selection.manualPairs(), new Map([[b, new Set([second])]]));
    assert.equal(again.db.prepare('SELECT count(*) AS n FROM td_selection_audit').get().n, 3);
  });

  test(tenant + ' 同毫秒共用户改选后拒绝旧快照，费用采样一起回滚且未改户仍可保存', t => {
    const {store, peer, rows, save, observe} = setup(t);
    save(first, ids);
    observe(at, [room]);
    store.request(a, flags.rooms);
    const [old, other] = rows(at);
    peer.save(second, [a]);
    assert.equal(collecting(rows(at)[0], at, day), false);
    observe(at + 1, [{...room, reportedSpendFen: 1600}]);
    const current = store.data(a);
    assert.equal(current.rooms.rows[0].reportedSpendFen, 1600);
    assert.throws(() => store.atomic(() => {
      updateAccount(store, old, 'cost', 1700, at + 2, day);
      store.save(old, flags.cost);
    }), {status: 409});
    assert.deepEqual(store.data(a), current);
    assert.equal(store.window(a, '', day, at, at + 2).closing, undefined);
    assert.equal(store.save(other, 0).changes, 1);
    assert.equal(collecting(rows(at + 1 + freshMs)[0], at + 1 + freshMs, day), false);
  });

  test(tenant + ' 撤户再授权不能用原快照恢复官方关联与在播证据，也不能清除新刷新请求', t => {
    const {store, peer, save, rows, observe} = setup(t);
    save(first, [a]);
    observe(at, [room]);
    store.request(a, flags.rooms);
    const [old] = rows(at);
    peer.store.directory(directory.slice(1), at + 1);
    peer.store.directory(directory, at + 2);
    peer.store.request(a, flags.rooms);
    assert.throws(() => store.save(old, flags.rooms), {status: 409});
    const [current] = rows(at + 2);
    assert.equal(current.pending, flags.rooms);
    assert.deepEqual(current.data.awemes.rows, []);
    assert.deepEqual(current.liveAwemes, new Set());
  });

  if (tenant === 'orgalpha') test('企业甲同户另一主播改选不清除原场付费峰值，停采重选才重置', async t => {
    const {resolveOrderAnalysis} = await load('order-analysis');
    const {store, save, open, observe} = setup(t);
    save(first, [a]);
    assert.equal(observe(at, [{...room, reportedPaid: 5}])[0].adSamples[0].paid, 5);
    store.directory(directory, at + 1000);
    save(second, [a]);
    const again = open();
    assert.deepEqual(again.observe(at + 1500, []), []);
    const [low] = again.observe(at + 2000, [{...room, reportedPaid: 1}]);
    assert.equal(resolveOrderAnalysis(low, {mode: 'ad', adScope: 'account'}, at + 2000).source, 'none');
    assert.deepEqual(low.adSamples, []);
    assert.equal(again.observe(at + 3000, [{...room, reportedPaid: 5}])[0].adSamples[0].paid, 5);
    store.directory(directory, at + 4000);
    save(first, []);
    save(first, [a]);
    assert.equal(again.observe(at + 5000, [{...room, reportedPaid: 1}])[0].adSamples[0].paid, 1);
  });
}
