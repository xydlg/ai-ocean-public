import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {createSessionArchive} from '../orgbravo/src/orgbravo/archive.mjs';
import {activityPlan, createCenterActivity} from '../orgbravo/src/orgbravo/center-activity.mjs';
import {activityKey, createActivityStore} from '../orgbravo/src/orgbravo/center-activity-store.mjs';
import {createCenterStore, dayMs} from '../orgbravo/src/orgbravo/center-store.mjs';
import {createOcean, createOrgbravoGet} from '../orgbravo/src/orgbravo/ocean.mjs';
import {createRoster} from '../orgbravo/src/orgbravo/roster.mjs';
import {createSettlement} from '../orgbravo/src/orgbravo/settlement.mjs';
import {orgbravoAppId} from '../orgbravo/src/orgbravo/spi-protocol.mjs';

const minute = 60_000;
const midnight = Date.parse('2026-12-23T00:00:00+08:00');
const at = midnight + 720 * minute;
const endedAt = at - 10 * minute;
const accountId = '910', awemeId = 'host', anchorId = '912';
const roomId = n => String(9000000000000000000n + BigInt(n));

function fixture(t, ids) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const center = createCenterStore(db);
  center.directory(ids.map(accountId => ({accountId, name: null})), at);
  const store = createActivityStore(db);
  const {orderBinding} = createRoster({db, now: Date.now, orderNames: {}, anchorLabels: {}});
  createSessionArchive({db, now: Date.now, orderBinding});
  createSettlement({db, now: Date.now, binding: orderBinding, resolve: orderBinding.resolve, version: orderBinding.version});
  const save = db.prepare('INSERT INTO td_session_archive VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1)');
  const fallback = db.prepare("INSERT INTO td_settlement VALUES (?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,'pending','',0,NULL,NULL,0)");
  function add(n, end, id, source) {
    const key = roomId(n), start = end - minute;
    const fields = [key, awemeId, anchorId, JSON.stringify([id]), start, end, at];
    if (source === 'archive') save.run('marker-' + key, ...fields, at, 1, 1, 'seal');
    else fallback.run(...fields);
    return {roomId: key, awemeId, anchorId, accountIds: [id], startedAt: start, endedAt: end, status: 'END'};
  }
  return {db, center, store, add};
}

test('企业乙补采按结束时间和完整场次号轮转，同秒跨页优先归档，新增和迟到场次均可补入', t => {
  const {store, add} = fixture(t, [accountId]);
  const expected = [];
  for (let i = 0; i < 3000; i++) {
    const end = i < 1500 ? endedAt : endedAt - 1;
    expected.push(add(i, end, accountId, i % 2 ? 'archive' : 'settlement'));
  }
  add(127, endedAt, '999', 'settlement');
  add(129, endedAt, '999', 'settlement');
  add(131, endedAt - 1, '999', 'settlement');
  const read = () => {
    const page = store.unfinished(at);
    assert.ok(page.length <= 128);
    return page;
  };
  const seen = read();
  const latest = add(3000, endedAt + 5, accountId, 'archive');
  const late = add(3001, endedAt - 10, accountId, 'settlement');
  for (let page = 1; page < 24; page++) seen.push(...read());
  assert.deepEqual(seen, [...expected, late]);
  assert.deepEqual(read()[0], latest);
  assert.deepEqual(store.unfinished(at - 1)[0], latest);
});

test('归档与结算同号同毫秒恰跨第 128、129 行时只取归档，下一页不跳过后继场次', t => {
  const {store, add} = fixture(t, [accountId]);
  for (let n = 0; n < 127; n++) add(n, endedAt, accountId, 'settlement');
  add(127, endedAt, '999', 'settlement');
  const archive = add(127, endedAt, accountId, 'archive');
  const following = add(128, endedAt, accountId, 'settlement');
  const first = store.unfinished(at);
  assert.equal(first.length, 128);
  assert.deepEqual(first.at(-1), archive);
  assert.equal(store.moreUnfinished(), true);
  assert.deepEqual(store.unfinished(at), [following]);
  assert.equal(store.moreUnfinished(), false);
});

test('已核对的空日志整页跳过，后页仍可达，迟到修复按约定时间触发并在复核完成后退出', t => {
  const {db, store, add} = fixture(t, [accountId]);
  const complete = {status: 'ok', through: endedAt - 1, last: at, reconciled: endedAt + 5 * minute};
  const rooms = Array.from({length: 257}, (_, i) => add(i, endedAt, accountId, 'archive'));
  for (const room of rooms.slice(0, 256)) store.save(room, accountId, [], complete);
  assert.deepEqual(store.unfinished(at), []);
  assert.deepEqual(store.unfinished(at), []);
  assert.deepEqual(store.unfinished(at), [rooms[256]]);
  const first = rooms[0];
  store.save(first, accountId, [], {...complete, status: 'partial', repairAt: at + minute});
  assert.deepEqual(store.unfinished(at), [first]);
  const state = store.state(activityKey(first, accountId));
  assert.equal(activityPlan(state, first, at), undefined);
  assert.ok(activityPlan(state, first, at + minute));
  store.save(first, accountId, [], {...complete, last: at + minute, reconciled: at + minute});
  assert.deepEqual(createActivityStore(db).unfinished(at + minute), []);
  assert.equal(db.prepare('SELECT count(*) n FROM td_activity_record').get().n, 0);
});

test('北京时间近三十天按毫秒截断，翻页时回拨和跨日均重新核对边界', t => {
  const {store, add} = fixture(t, [accountId]);
  const earliest = midnight - 29 * dayMs;
  add(0, earliest - 1, accountId, 'archive');
  add(1, at + 1, accountId, 'settlement');
  const first = add(2, at, accountId, 'settlement');
  const last = add(3, earliest, accountId, 'archive');
  assert.deepEqual(store.unfinished(at), [first, last]);
  for (let i = 4; i < 200; i++) add(i, earliest, accountId, 'archive');
  assert.equal(store.unfinished(at).length, 128);
  assert.deepEqual(store.unfinished(midnight + dayMs).map(row => row.roomId), [roomId(1), roomId(2)]);
  assert.deepEqual(store.unfinished(earliest - 1).map(row => row.roomId), [roomId(0)]);
});

test('失效页下一轮继续，低频调度和持续拒绝不阻塞其余户，撤权恢复后重新核验', async t => {
  const ids = Array.from({length: 9}, (_, i) => String(910 + i));
  const {db, center, add} = fixture(t, ids);
  for (let i = 0; i < 256; i++) add(i, endedAt, '999', 'archive');
  ids.forEach((id, i) => add(256 + i, endedAt, id, 'archive'));
  const get = createOrgbravoGet({socketPath: '/dev/null/unused.sock', appId: orgbravoAppId});
  const ocean = createOcean({get, collectionAccountIds: [], readAccounts: async () => center.snapshotAccounts()});
  assert.deepEqual(await ocean.directory(), []);
  const principals = new Map(ids.map(id => [id, 'desk']));
  principals.delete(ids[0]);
  const view = {health: {directoryReady: true}, rooms: [],
    accounts: ids.map(accountId => ({accountId, awemes: [{awemeId, anchorId}]}))};
  const controller = new AbortController();
  let time = at;
  const service = createCenterActivity({db, ocean, now: () => time, signal: controller.signal,
    canRead: (principal, id) => principals.get(id) === principal && center.exists(id)});
  const denied = db.prepare("SELECT accountId FROM td_activity_session WHERE json_extract(checkpoint,'$.status')='denied' ORDER BY accountId");
  async function collect(elapsed) {
    time += elapsed;
    service.collect(view, principals);
    await setImmediate();
    return denied.all().map(row => row.accountId);
  }
  try {
    assert.deepEqual(await collect(0), []);
    assert.deepEqual(await collect(1000), []);
    assert.deepEqual(await collect(1000), ids.slice(1, 5));
    assert.deepEqual(await collect(minute), ids.slice(1));
    principals.set(ids[0], 'desk');
    assert.deepEqual(await collect(minute), ids.slice(1));
    assert.deepEqual(await collect(1000), ids.slice(1));
    assert.deepEqual(await collect(1000), ids);
    for (const path of Object.values(ocean.readStats().paths)) assert.equal(path.requests, 0);
  } finally {
    controller.abort();
    await service.close();
  }
});
