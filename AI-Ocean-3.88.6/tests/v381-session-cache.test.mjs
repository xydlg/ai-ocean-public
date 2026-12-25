import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const scope = '9'.repeat(64), roomId = '381101', accountId = '381102', awemeId = '离线主播';
const startedAt = Date.UTC(2026, 11, 10), at = startedAt + 120_000;
const signal = new AbortController().signal;

for (const company of ['orgbravo', 'orgalpha']) {
  const base = '../' + company + '/src/' + company + '/';
  const {createLearning} = await import(base + 'learning.mjs');
  const {createLearningStore} = await import(base + 'learning-store.mjs');
  const {createSessionCache} = await import(base + 'learning-session-cache.mjs');
  const fact = {company, roomId, binding: 'a'.repeat(64), startedAt, status: 'LIVING', accountIds: [accountId],
    awemeId, anchorId: '381103', anchorName: awemeId, identified: true, complete: true, mature: false,
    endedAt: null, observedAt: at, evidenceAt: at, ordersAt: at, orderCount: 1, sessionSpendFen: 800,
    paired: {firstAt: at, through: at, orderCount: 1, spendFen: 800, unmatchedSpendFen: 0},
    goalAtObservation: {accountId, targetOrders: 10, targetCostFen: 1200},
    ...(company === 'orgalpha' && {sourceMetric: 'ad', scope: 'room'})};

  test(company + ' 场次增量复用不可变原件，同刻订正、切换绑定和替换记录与全量解密一致', () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope});
    const cache = createSessionCache({db, store});
    function add(row) {
      store.transaction(() => store.append('session', roomId, row, at));
    }
    function read(session) {
      const rows = cache.read([session]).get(roomId);
      assert.deepEqual(rows, store.list('session', {roomId, binding: session.binding, versions: true}));
      return rows;
    }
    add(fact);
    const initial = read(fact);
    assert.strictEqual(read(fact), initial);
    assert.throws(() => { initial[0].goalAtObservation.targetOrders = 0; }, TypeError);
    assert.throws(() => initial[0].accountIds.pop(), TypeError);
    add({...fact, corrected: true, revision: 1});
    add({...fact, corrected: true, revision: 2});
    const updated = read(fact);
    assert.strictEqual(updated[2], initial[0]);
    assert.deepEqual(updated.map(row => row.revision), [2, 1, undefined]);
    store.transaction(() => store.checkpoint('session', roomId, {...fact, revision: 3}, at));
    assert.equal(read(fact)[0].revision, 3);
    const other = {...fact, binding: 'b'.repeat(64)};
    add(other);
    assert.deepEqual(read(other), [other]);
    add(fact);
    const restored = read(fact);
    assert.notStrictEqual(restored.at(-1), initial[0]);
    cache.clear();
    assert.notStrictEqual(read(fact)[0], restored[0]);
    const empty = cache.read([]);
    assert.equal(empty.size, 0);
  });

  test(company + ' 超出行数或字节预算时保留完整历史，退出可见范围后释放缓存', () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope});
    const other = {...fact, roomId: '381104'};
    store.transaction(() => {
      store.append('session', roomId, fact, at);
      store.append('session', other.roomId, other, at);
      store.append('session', other.roomId, {...other, revision: 1}, at);
    });
    const bytes = db.prepare("SELECT length(payload) AS n FROM learning_log WHERE kind='session' ORDER BY seq LIMIT 1").get().n;
    for (const limits of [{maxRows: 2}, {maxBytes: bytes}]) {
      const cache = createSessionCache({db, store, ...limits});
      const first = cache.read([fact, other]);
      const second = cache.read([fact, other]);
      assert.strictEqual(first.get(roomId), second.get(roomId));
      assert.notStrictEqual(first.get(other.roomId)[0], second.get(other.roomId)[0]);
      assert.deepEqual(second.get(other.roomId), store.list('session', {roomId: other.roomId, versions: true}));
      cache.read([other]);
      assert.notStrictEqual(cache.read([fact]).get(roomId)[0], first.get(roomId)[0]);
    }
  });

  test(company + ' 概览重新核验目标权限、归属和时间，结果与详情及重启后一致', async () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope});
    store.transaction(() => {
      for (const record of [{...fact, startedAt: startedAt - 1}, {...fact, evidenceAt: at + 1}, fact]) {
        store.append('session', roomId, record, at);
      }
    });
    let now = at;
    const open = () => createLearning({db, scope, demo: false, now: () => now});
    const service = open();
    const view = {company, version: '2.0', asOf: at, rooms: [], controlAccountIds: [accountId],
      accounts: [{company, accountId, awemes: [{awemeId}]}], health: {directoryReady: true, directoryAt: at,
        ordersEnabled: company === 'orgbravo', knowledge: {local: true, admin: true, read: true, revision: '3'.repeat(64)}}};
    const overview = client => client.request({action: 'overview'}, {view, signal});
    async function check(live, goals) {
      const result = await overview(service);
      const detail = await service.request({action: 'detail', roomId}, {view, signal});
      const status = result.sessions[0].learningStatus;
      assert.deepEqual([status.liveFacts, status.goalFacts], [live, goals]);
      assert.deepEqual(status, detail.session.learningStatus);
      assert.deepEqual(result, await overview(open()));
      return result;
    }
    const expected = await check(1, 1);
    assert.deepEqual(await overview(service), expected);
    view.controlAccountIds = [];
    await check(1, 0);
    view.accounts[0].awemes = [];
    assert.deepEqual((await overview(service)).sessions, []);
    view.accounts[0].awemes = [{awemeId}];
    view.controlAccountIds = [accountId];
    assert.deepEqual(await check(1, 1), expected);
    now++;
    await check(2, 2);
    store.transaction(() => store.append('session', roomId, {...fact, corrected: true, revision: 1}, at));
    await check(3, 3);
    store.transaction(() => store.append('session', roomId, {...fact, binding: 'c'.repeat(64)}, at));
    await check(1, 1);
    assert.deepEqual(store.list('session', {roomId, versions: true}).map(row => row.goalAtObservation),
      Array(5).fill(fact.goalAtObservation));
  });
}
