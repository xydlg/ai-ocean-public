import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createSessionArchive} from '../orgbravo/src/orgbravo/archive.mjs';
import {createSpendCoverage} from '../orgbravo/src/orgbravo/center-coverage.mjs';
import {validOrderDelay} from '../orgbravo/src/orgbravo/center-order-delay.mjs';
import {createOrderBinding, hasAwemes, orderSamples, roomGroups, roomQuery, saveOrders,
  visibleRooms} from '../orgbravo/src/orgbravo/center-rooms.mjs';
import {createCenterSelection} from '../orgbravo/src/orgbravo/center-selection.mjs';
import {createCenterStore, flags} from '../orgbravo/src/orgbravo/center-store.mjs';
import {retainLimit, updateAccount} from '../orgbravo/src/orgbravo/center.mjs';
import {validatedCostBasis} from '../orgbravo/src/orgbravo/cost-basis.mjs';
import {createRosterStore} from '../orgbravo/src/orgbravo/roster-store.mjs';
import {createRoster} from '../orgbravo/src/orgbravo/roster.mjs';
import {createSelection} from '../orgbravo/src/orgbravo/selection.mjs';
import {createServerOrders} from '../orgbravo/src/orgbravo/server-orders.mjs';

const minute = 60_000, day = '2026-12-18';
const startedAt = Date.parse('2026-12-17T23:53:00+08:00'), endedAt = startedAt + 12 * minute;
const at = startedAt + 22 * minute, now = () => at;
const host = {awemeId: 'speaker_380', name: '企业乙主播甲'};
const ids = ['811', '812', '813'], scope = new Set(ids);
const anchorId = '998112345678912001', secondId = '998112345678912002';
const orderAnchorIds = {[anchorId]: host.name, [secondId]: '企业乙主播乙', '871': '企业乙主播丙'};
const iso = time => new Date(time).toISOString();

async function receipts(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE receipt (id TEXT PRIMARY KEY, received TEXT, product TEXT, body TEXT) STRICT');
  const insert = db.prepare('INSERT INTO receipt VALUES(?,?,?,?)');
  function pay(key, time, delay, extras) {
    const row = {id: randomUUID(), source_system: 'orgbravo_crm', product_sn: 'SN00000001-001', business_status: 0,
      order_time: iso(time), received_at: iso(time + delay), external_user_id: 'test-user-id', order_no: 'test-order-' + key,
      order_detail: {operation: {anchorId, anchorName: host.name}}, mobile_masked: 'test-private-phone', ...extras};
    insert.run(row.id, row.received_at, row.product_sn, JSON.stringify(row));
  }
  for (const [i, delay] of [0, 300_000, 600_000, 900_000, 960_000, -1, 299_999].entries()) {
    pay(i, startedAt + i * minute, delay);
  }
  for (let i = 0; i < 100; i++) pay(0, startedAt, 1_200_000 + i, {product_sn: 'SN00000001-002'});
  pay(1, startedAt + minute, 100, {business_status: 2});
  pay(6, startedAt + 6 * minute, 200, {order_detail: null});
  pay('early', startedAt - 1, minute);
  pay('boundary', endedAt, 0);
  for (const offset of [1, 2]) pay('conflict', startedAt + offset, 2000,
    {order_detail: {operation: {anchorId: secondId, anchorName: orderAnchorIds[secondId]}}});
  for (let i = 1; i <= 20; i++) pay('rank' + i, startedAt, i * minute,
    {order_detail: {operation: {anchorId: '871', anchorName: orderAnchorIds['871']}}});

  const directory = await mkdtemp(join(tmpdir(), 'v380-orders-'));
  const token = randomUUID(), tokenFile = join(directory, 'token');
  await writeFile(tokenFile, token, {mode: 0o400});
  const read = db.prepare(`SELECT body, count(*) OVER () AS total FROM receipt
    WHERE received >= ? AND received < ? AND product IN (SELECT value FROM json_each(?))
    ORDER BY received DESC, id LIMIT ? OFFSET ?`);
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer ' + token || request.method !== 'POST' ||
        request.url !== '/api/example/orders/orgbravo-data/query') return response.writeHead(403).end();
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const {received_from, received_to, product_sns, page, page_size} = JSON.parse(Buffer.concat(chunks));
    const rows = read.all(received_from, received_to, JSON.stringify(product_sns), page_size, (page - 1) * page_size);
    const total = rows[0]?.total ?? 0;
    response.end(JSON.stringify({success: true, data: {page, page_size, total, has_more: page * page_size < total,
      items: rows.map(row => JSON.parse(row.body))}}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const orders = createServerOrders({tokenFile, now, orderAnchorIds,
    fetchImpl: (url, init) => fetch(origin + new URL(url).pathname, init)});
  t.after(async () => {
    await orders.close();
    await new Promise(resolve => server.close(resolve));
    db.close();
    await rm(directory, {recursive: true, force: true});
  });
  return orders;
}

const endedDelay = {orders: 7, samples: 6, clockErrors: 1, p50Ms: 300_000, p90Ms: 960_000, p95Ms: 960_000,
  atLeast5m: 4, atLeast10m: 3, atLeast15m: 2, afterEnd: 3};
const liveDelay = {...endedDelay, orders: 8, samples: 7, afterEnd: null};

test('企业乙跨日按支付归场，用去重后的首次有效回传统计延迟，负延迟单列，支付冲突保留缺数', async t => {
  const orders = await receipts(t);
  const query = {name: host.name, from: startedAt, to: endedAt};
  const reply = await orders.read([query, {...query, to: null}, {...query, from: endedAt + 1, to: null},
    {...query, name: orderAnchorIds[secondId]}, {...query, name: '未登记主播'}]);
  const [ended, live, empty, conflict, unknown] = reply.rows;
  assert.deepEqual(ended, {...query, count: 7, partial: false});
  assert.deepEqual(ended.orderDelay, endedDelay);
  assert.deepEqual(live.orderDelay, liveDelay);
  assert.deepEqual(empty.orderDelay, {orders: 0, samples: 0, clockErrors: 0, p50Ms: null, p90Ms: null, p95Ms: null,
    atLeast5m: 0, atLeast10m: 0, atLeast15m: 0, afterEnd: null});
  for (const row of [ended, live, empty]) assert.ok(validOrderDelay(row.orderDelay, row.count, row.to !== null));
  for (const row of [conflict, unknown]) {
    assert.equal(row.partial, true);
    assert.equal(row.orderDelay, null);
  }
  assert.doesNotMatch(JSON.stringify(reply), /orderDelay|test-|order_no|mobile|received_at|external_user_id/u);
  const {rows: [ranked]} = await orders.read([{...query, name: orderAnchorIds['871']}]);
  assert.deepEqual(ranked.orderDelay, {orders: 20, samples: 20, clockErrors: 0, p50Ms: 10 * minute, p90Ms: 18 * minute,
    p95Ms: 19 * minute, atLeast5m: 16, atLeast10m: 11, atLeast15m: 6, afterEnd: 9});
  assert.ok(validOrderDelay(ranked.orderDelay, 20, true));
});

test('延迟校验拒绝分位次序、同一名次、阈值计数、单量及场次状态矛盾和额外字段', () => {
  for (const changes of [{clockErrors: -1}, {orders: 6}, {samples: 3}, {p90Ms: 950_000}, {p95Ms: null},
    {p50Ms: 299_999}, {p95Ms: Number.MAX_SAFE_INTEGER}, {atLeast15m: 4}, {atLeast10m: 0.5},
    {atLeast5m: 7}, {atLeast15m: -1}, {afterEnd: 7}, {afterEnd: null}, {order_no: 'private'}]) {
    assert.equal(validOrderDelay({...endedDelay, ...changes}, 7, true), false, JSON.stringify(changes));
  }
  assert.equal(validOrderDelay(endedDelay, 7, false), false);
  assert.equal(validOrderDelay(null, 7, true), false);
});

test('企业乙归档将回传分布绑定到同一份实单，覆盖变化不改结算，旧回执没有延迟时不沿用历史分布', async t => {
  const source = await receipts(t);
  const {rows: [receipt]} = await source.read([{name: host.name, from: startedAt, to: endedAt}]);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let stamp = at;
  const orderBinding = createOrderBinding({orderNames: {[host.awemeId]: host.name}, orderAnchorIds});
  const archive = createSessionArchive({db, now: () => stamp, orderBinding});
  const accountIds = ids.slice(0, 2), accounts = accountIds.map(accountId => ({accountId, awemes: [host]}));
  const room = {...host, accountIds, startedAt, endedAt, roomId: '8110123', anchorId: '8110124',
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    observedAt: at, ordersAt: at, status: 'END', partial: false, orderCount: receipt.count, orderDelay: receipt.orderDelay,
    sessionSpendFen: 2400, spendByAccount: accountIds.map(accountId => ({accountId, fen: 1200, at})),
    costBasis: {firstAt: endedAt, through: endedAt, spendFen: 2400, orderCount: receipt.count, unmatchedSpendFen: 0}};
  const full = {company: 'orgbravo', version: '2.0', asOf: at, accounts, rooms: [room],
    health: {directoryReady: true, directoryAt: at, ordersEnabled: true, directory: {accounts: 2, awemes: 2, rooms: 2}}};
  const read = measurements => archive.read({day, full, allowedIds: accountIds, measurements}).rows[0];
  archive.record(full);
  assert.deepEqual(read(true).orderDelay, endedDelay);
  assert.equal(read(false).spendCoverage, undefined);
  assert.equal(read(false).orderDelay, undefined);
  const previous = db.prepare('SELECT * FROM td_session_archive').get();
  room.spendCoverage = 'incomplete';
  archive.record(full);
  assert.partialDeepStrictEqual(read(true), {spendCoverage: 'incomplete', orderDelay: endedDelay});
  assert.deepEqual(db.prepare('SELECT * FROM td_session_archive').get(), previous);
  const writes = () => db.prepare('SELECT total_changes() AS total').get().total;
  const count = writes();
  archive.record(full);
  assert.equal(writes(), count);
  stamp = full.asOf = room.ordersAt = at + 1000;
  delete room.orderDelay;
  archive.record(full);
  assert.equal(read(true).orderDelay, undefined);
  assert.equal(read(true).spendCoverage, 'incomplete');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

function collection(t, selected, linked, expired, assigned) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  const entries = ids.map(accountId => ({accountId, name: null,
    awemes: linked.includes(accountId) ? [host] : [{awemeId: 'another_host', name: '其他主播'}]}));
  store.directory(entries, startedAt, scope);
  if (assigned) createRosterStore({db, now}).save('admin', {action: 'save', version: 0, confirmed: true,
    orderAnchorId: anchorId, orderName: host.name, anchorName: host.name, accountIds: assigned,
    awemeIds: [host.awemeId], effectiveAt: startedAt},
  {allowed: scope, awemes: new Map([[host.awemeId, {accountIds: assigned}]])});
  const {orderBinding} = createRoster({db, now});
  for (const [i, account] of store.accounts().entries()) {
    const checkedAt = expired.includes(account.accountId) ? at - 31 * minute : at;
    updateAccount(store, account, 'awemes', entries[i].awemes, checkedAt, day, false);
    store.save(account, flags.awemes);
  }
  const selection = createSelection({db, now});
  selection.dispatch({deviceId: 'admin', authorize: () => selected.every(store.exists), summary: {accounts: entries, rooms: []},
    request: {action: 'save', enabled: true, version: 0, awemeId: host.awemeId, accountIds: selected,
      manualAccountIds: selected.filter(id => !linked.includes(id))}});
  const project = createCenterSelection(selection, retainLimit);
  const accounts = () => project.accounts(store.accounts(), at);
  function report(account, reportedSpendFen) {
    const previous = account.data.rooms;
    const row = {...host, roomId: '80000001', anchorId: '81000001', status: 'LIVING', startedAt, endedAt: null,
      reportedSpendFen, reportedPaid: 91};
    updateAccount(store, account, 'rooms', [row], at, day, false);
    project.updated(account, previous, at, day);
    store.save(account, flags.rooms);
  }
  for (const account of accounts()) if (account.selectedAwemes.has(host.awemeId)) report(account, 1500);
  function read(allowed, candidates) {
    const all = accounts();
    const groups = roomGroups(all, at, undefined, orderBinding);
    return visibleRooms(store, groups, allowed, undefined, at, true, createSpendCoverage(all, at, hasAwemes, candidates))[0];
  }
  return {store, read, group: () => roomGroups(accounts(), at, undefined, orderBinding)[0],
    update: (id, fen) => report(accounts().find(row => row.accountId === id), fen)};
}

async function measured(t, source, selected) {
  const result = collection(t, selected, ids.slice(0, 2), [], null);
  const current = result.group(), basis = orderSamples(current, at);
  const request = roomQuery(current.room, current.query, current.entries);
  const reply = await source.read([request], undefined, [basis.through]);
  assert.ok(saveOrders(result.store, [current], reply, at, [basis]));
  return result;
}

test('同一主播选一户或两户只影响消耗，实单均取全场，覆盖不完整时保留已选户核算依据', async t => {
  const source = await receipts(t);
  for (const selected of [ids.slice(0, 1), ids.slice(0, 2)]) {
    const {store, read} = await measured(t, source, selected);
    const room = read(scope, scope);
    assert.deepEqual(room.accountIds, selected);
    assert.equal(room.spendScope, 'selectedAccounts');
    assert.equal(room.orderScope, 'anchorRoom');
    assert.equal(room.spendCoverage, selected.length === 1 ? 'incomplete' : 'confirmed');
    assert.equal(room.sessionSpendFen, selected.length * 1500);
    assert.equal(room.orderCount, 8);
    assert.deepEqual(room.orderDelay, liveDelay);
    assert.partialDeepStrictEqual(validatedCostBasis(room, at), {spendFen: selected.length * 1500, orderCount: 8});
    assert.doesNotMatch(JSON.stringify(store.accounts()), /test-order|test-user|test-private|received_at/u);
    for (const id of ids.filter(id => !selected.includes(id))) assert.deepEqual(store.data(id).rooms.rows, []);
    if (selected.length === 2) {
      const restricted = read(new Set([ids[0]]), scope);
      assert.equal(restricted.spendCoverage, 'incomplete');
      assert.equal(restricted.orderCount, null);
      assert.equal(restricted.orderDelay, undefined);
      assert.equal(restricted.sessionSpendFen, 1500);
    }
  }
});

test('同批分户回传延迟不一致或缺失时，仅撤下延迟统计，补齐后恢复', async t => {
  const {store, read} = await measured(t, await receipts(t), ids.slice(0, 2));
  const initial = read(scope, scope);
  assert.deepEqual(initial.orderDelay, liveDelay);
  const [, secondary] = store.accounts();
  const {orders} = secondary.data.rooms.rows[0];
  const alternate = {...orders.orderDelay, p50Ms: orders.orderDelay.p50Ms + 1};
  assert.ok(validOrderDelay(alternate, initial.orderCount, false));
  for (const delay of [alternate, undefined, liveDelay]) {
    orders.orderDelay = delay;
    store.save(secondary, 0);
    const current = read(scope, scope);
    assert.deepEqual(current.orderDelay, delay === liveDelay ? liveDelay : undefined);
    assert.equal(current.orderCount, initial.orderCount);
    assert.equal(current.spendCoverage, 'confirmed');
    assert.deepEqual(current.costBasis, initial.costBasis);
  }
});

test('完整目录、管理员单抖音号绑定、漏选、授权过期及手选分别核对，不将已选户当作全部候选', t => {
  const [a, b, c] = ids;
  const current = collection(t, [a], [a], [], null);
  assert.equal(current.read(scope, scope).spendCoverage, 'confirmed');
  assert.equal(current.read(scope, undefined).spendCoverage, 'unknown');
  assert.equal(current.read(scope, new Set([a])).spendCoverage, 'unknown');
  assert.equal(collection(t, [a], [a], [b], null).read(scope, scope).spendCoverage, 'unknown');
  assert.equal(collection(t, [a], [a, b], [b], null).read(scope, scope).spendCoverage, 'incomplete');
  assert.equal(collection(t, [a], [a], [b, c], [a]).read(scope, undefined).spendCoverage, 'confirmed');
  assert.equal(collection(t, [a], [a], [b, c], [a, b]).read(scope, undefined).spendCoverage, 'incomplete');
  assert.equal(collection(t, [a, b], [a], [], null).read(scope, scope).spendCoverage, 'unknown');
  const replaced = collection(t, [a], [a, b], [], null);
  const [, old] = replaced.store.accounts();
  updateAccount(replaced.store, old, 'awemes', [], at, day, false);
  replaced.store.save(old, flags.awemes);
  assert.equal(replaced.read(scope, scope).spendCoverage, 'unknown');
  current.update(a, 1200);
  assert.equal(current.read(scope, scope).spendCoverage, 'incomplete');
});
