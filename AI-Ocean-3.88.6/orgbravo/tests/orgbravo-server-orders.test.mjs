import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {chmod, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createOrderReads} from '../src/distribution/orders.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {createServerOrders} from '../src/orgbravo/server-orders.mjs';

const midnight = Date.parse('2026-12-12T00:00:00+08:00');
const minute = 60_000;

function payment(id, name, at, received) {
  return {id, source_system: 'orgbravo_crm', product_sn: 'SN00000001-001', business_status: 0,
    external_user_id: 'synthetic-user', order_no: 'synthetic-order-' + id, order_time: new Date(at).toISOString(),
    received_at: new Date(received).toISOString(), order_detail: {operation: {anchorName: name}}};
}

async function localOrders(t, {events, now, orderAnchorIds, oceanData}) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-server-orders-'));
  const tokenFile = join(directory, 'orders.token');
  await writeFile(tokenFile, 'synthetic-order-credential\n', {mode: 0o400});
  const knownScopes = [], windows = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url.startsWith('/ocean/')) {
      res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(oceanData[req.url.slice(7)]));
      return;
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    knownScopes.push({path: req.url, method: req.method,
      authorized: req.headers.authorization === 'Bearer synthetic-order-credential', products: data.product_sns});
    const from = Date.parse(data.received_from), to = Date.parse(data.received_to);
    windows.push({from, to});
    const items = events.filter(row => from <= Date.parse(row.received_at) && Date.parse(row.received_at) < to)
      .sort((a, b) => b.received_at.localeCompare(a.received_at));
    const {page, page_size} = data;
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({success: true, data: {page, page_size, total: items.length,
      has_more: items.length > page * page_size, items: items.slice((page - 1) * page_size, page * page_size)}}));
  });
  let source;
  t.after(async () => {
    try {
      await source?.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  function fetchImpl(target, init) {
    const endpoint = new URL(target);
    assert.equal(endpoint.pathname, '/api/example/orders/orgbravo-data/query');
    return fetch(origin + endpoint.pathname, init);
  }
  source = createServerOrders({tokenFile, now, fetchImpl, orderAnchorIds});
  return {directory, tokenFile, origin, source, knownScopes, windows, fetchImpl};
}

test('显式凭据直读合成订单，跨午夜迟单按业务时间计入，回包只含请求的汇总', async t => {
  let clock = midnight + minute;
  const events = [
    payment('before', '合成业务主播', midnight - 1000, midnight - 900),
    payment('next', '合成业务主播', midnight + 1000, midnight + 1100),
    payment('late', '合成业务主播', midnight - 500, midnight + 2 * minute),
  ];
  const {source, knownScopes, tokenFile} = await localOrders(t, {events, now: () => clock});
  const closedRoom = {name: '合成业务主播', from: midnight - minute, to: midnight};
  const openRoom = {name: '合成业务主播', from: midnight, to: null};
  const first = await source.read([closedRoom, openRoom]);
  assert.deepEqual(first, {asOf: clock, partial: false, rows: [
    {...closedRoom, count: 1, partial: false}, {...openRoom, count: 1, partial: false},
  ]});
  clock += 10 * minute;
  const second = await source.read([closedRoom, openRoom, ...Array(64).fill(openRoom)]);
  assert.equal(second.asOf, clock);
  assert.equal(second.rows.length, 66);
  assert.deepEqual(second.rows[0], {...closedRoom, count: 2, partial: false});
  assert.ok(second.rows.slice(1).every(row => row.count === 1));
  assert.doesNotMatch(JSON.stringify(second), /synthetic-(user|order|credential)|external_user_id|order_no/u);
  assert.ok(knownScopes.length >= 3);
  for (const entry of knownScopes) {
    assert.deepEqual(entry, {path: '/api/example/orders/orgbravo-data/query', method: 'POST',
      authorized: true, products: ['SN00000001-001', 'SN00000001-002']});
  }
  const count = knownScopes.length;
  await chmod(tokenFile, 0o644);
  await assert.rejects(source.read([closedRoom]), {status: 503});
  assert.equal(knownScopes.length, count);
});

test('129 个窗口分三批复用当日与跨日索引，半开区间去重且按同一观测纳入迟单', async t => {
  const firstAt = midnight + minute, name = '合成业务主播';
  let clock = firstAt;
  const before = payment('before', name, midnight - 1000, midnight - 900);
  const events = [
    payment('early', name, midnight - minute - 1, midnight - minute),
    before,
    {...before, id: 'duplicate', received_at: new Date(midnight + 500).toISOString()},
    payment('start', name, midnight, midnight + 900),
    payment('boundary', name, midnight + 9999, midnight + 10_000),
    payment('late', name, midnight - 500, firstAt + 1),
  ];
  const {source, windows} = await localOrders(t, {events, now: () => clock});
  const today = {name, from: midnight, to: null}, history = {name, from: midnight - minute, to: null};
  const queries = Array.from({length: 129}, (_, i) => i < 64 ? today : history);
  const cutoffs = queries.map(({from}, i) => [null, from, midnight, midnight + 1, midnight + 9999, firstAt][i % 6]);
  function expected(prior) {
    return queries.map((query, i) => {
      const previous = query === history ? prior : 0;
      const count = [null, 0, previous, previous + 1, previous + 1, previous + 2][i % 6];
      return {...query, count: previous + 2, partial: false,
        ...(count !== null && {basis: {through: cutoffs[i], count}})};
    });
  }
  const copy = cutoffs.slice();
  const pending = source.read(queries, undefined, copy);
  copy.fill(null);
  const first = await pending;
  assert.deepEqual(first, {asOf: firstAt, partial: false, rows: expected(1)});
  assert.equal(first.refreshAt, firstAt + 80_000);
  const ranges = to => [{from: midnight, to}, {from: midnight - 86_400_000, to}];
  assert.deepEqual(windows, ranges(firstAt));

  clock = firstAt + 79_999;
  const latest = await source.read([history, today], undefined, [clock, midnight + 1]);
  assert.deepEqual(latest, {asOf: firstAt, partial: false, rows: [
    {...history, count: 3, partial: false},
    {...today, count: 2, partial: false, basis: {through: midnight + 1, count: 1}},
  ]});
  assert.equal(latest.refreshAt, first.refreshAt);
  assert.equal(source.nextScanAt([history, today], clock), clock);
  assert.deepEqual(windows, ranges(firstAt));
  clock++;
  const second = await source.read(queries, undefined, cutoffs);
  assert.deepEqual(second, {asOf: clock, partial: false, rows: expected(2)});
  assert.equal(second.refreshAt, clock + 80_000);
  assert.deepEqual(windows, [...ranges(firstAt), ...ranges(clock)]);
  assert.deepEqual(await source.read([history, today]), {asOf: clock, partial: false, rows: [
    {...history, count: 4, partial: false}, {...today, count: 2, partial: false},
  ]});
  assert.equal(windows.length, 4);
});

test('截止时只有待核记录、整行归属冲突或主播未登记时省略核算，保留其他完整行', async t => {
  const now = () => midnight + minute, through = midnight + 200;
  const orderAnchorIds = {71: '合成甲', 72: '合成乙', 73: '合成丙'};
  function event(id, anchorId, offset) {
    const row = payment(id, '合*员', midnight + offset, midnight + offset + 1);
    row.order_detail.operation.anchorId = anchorId;
    return row;
  }
  const conflict = event('conflict', '72', 400);
  const events = [{...event('unpaid', '71', 100), business_status: 1},
    event('a', '71', 300), event('b', '72', 300), event('c', '73', 300),
    conflict, {...event('different-time', '72', 500), order_no: conflict.order_no}];
  const {source, windows} = await localOrders(t, {events, now, orderAnchorIds});
  const queries = [...Object.values(orderAnchorIds), '未登记主播'].map(name => ({name, from: midnight, to: null}));
  const result = await source.read(queries, undefined, [through, midnight + 350, through, through]);
  assert.deepEqual(result, {asOf: now(), partial: true, rows: [
    {...queries[0], count: 1, partial: false},
    {...queries[1], count: 1, partial: true},
    {...queries[2], count: 1, partial: false, basis: {through, count: 0}},
    {...queries[3], count: null, partial: true},
  ]});
  const complete = await source.read([queries[0]], undefined, [midnight + 301]);
  assert.deepEqual(complete.rows, [{...queries[0], count: 1, partial: false, basis: {through: midnight + 301, count: 1}}]);
  assert.deepEqual(windows, [{from: midnight, to: now()}]);
});

test('多笔冲突订单的候选人共享离散付款时点，空档内保留实单且不受其他主播冲突影响', async t => {
  const orderAnchorIds = {71: '合成甲', 72: '合成乙', 73: '合成丙', 74: '合成丁'};
  const events = [];
  function add(order, anchorId, offset) {
    const row = payment(String(events.length), orderAnchorIds[anchorId], midnight + offset, midnight + offset + 1);
    row.order_no = order;
    row.order_detail.operation.anchorId = anchorId;
    events.push(row);
  }
  for (let i = 0; i < 64; i++) {
    add('shared-' + i, '71', i * 100);
    add('shared-' + i, '72', i * 100 + 10);
    add('shared-' + i, '73', i * 100 + 20);
  }
  add('confirmed', '71', 3);
  add('other', '74', 5);
  add('other', '74', 7);
  const {source} = await localOrders(t, {events, now: () => midnight + minute, orderAnchorIds});
  const query = (name, start, end) => ({name, from: midnight + start, to: midnight + end});
  const gaps = Array.from({length: 64}, (_, i) => query('合成甲', i * 100 + 11, i * 100 + 20));
  const {rows} = await source.read([...gaps, query('合成甲', 3, 5), query('合成甲', 5, 10),
    query('合成丁', 5, 10), query('合成甲', 3, 11), query('合成丙', 6300, 6301)]);
  assert.deepEqual(rows.slice(0, gaps.length), gaps.map(row => ({...row, count: 0, partial: false})));
  assert.deepEqual(rows.slice(gaps.length).map(row => [row.count, row.partial]), [
    [1, false], [0, false], [null, true], [1, true], [null, true],
  ]);
});

test('截止时间只供内部使用，参数错误、取消、凭据撤销及旧接口均保留各自的校验', async t => {
  let clock = midnight + minute;
  const now = () => clock;
  const {source, tokenFile, windows, fetchImpl} = await localOrders(t, {events: [], now});
  const query = {name: '合成业务主播', from: midnight, to: null};
  const body = {queries: [query]}, through = clock - 1;
  for (const invalid of [null, through, {0: through, length: 1}, [], [null, through]]) {
    await assert.rejects(source.read([query], undefined, invalid), {status: 400});
  }
  await assert.rejects(source.read(Array(65).fill(query), undefined, Array(64).fill(null)), {status: 400});
  await assert.rejects(source.read([], undefined, [null]), {status: 400});
  assert.deepEqual(await source.read([], undefined, []), {asOf: null, partial: false, rows: []});
  await assert.rejects(source.read([query], AbortSignal.abort(), [through]), {name: 'AbortError'});
  await assert.rejects(source.read([{...query, through}], undefined, [through]), {status: 400});
  assert.equal(windows.length, 0);

  const invalid = [null, undefined, '1', false, {}, -1, NaN, Infinity, through + 0.5,
    Number.MAX_SAFE_INTEGER + 1, midnight - 1, clock + 1];
  const closed = {...query, to: clock};
  const queries = [...invalid.map(() => query), closed];
  const result = await source.read(queries, undefined, [...invalid, through]);
  assert.deepEqual(result, {asOf: clock, partial: false, rows: queries.map(row => ({...row, count: 0, partial: false}))});
  assert.equal(windows.length, 1);
  const legacy = createOrderReads({tokenFile, clock: now, fetchImpl});
  try {
    await assert.rejects(legacy.handle({...body, cutoffs: [through]}), {status: 400});
    await assert.rejects(legacy.handle({queries: [{...query, basis: {through, count: 0}}]}), {status: 400});
    const reply = await legacy.handle(body, undefined, [through]);
    assert.deepEqual(reply, {asOf: clock, partial: false, rows: [{...query, count: 0, partial: false}]});
    clock += 10 * minute - 1;
    assert.deepEqual(await legacy.handle(body), reply);
    assert.equal(windows.length, 2);
    clock++;
    assert.equal((await legacy.handle(body)).asOf, clock);
    assert.equal(windows.length, 3);
  } finally {
    await legacy.close();
  }
  await chmod(tokenFile, 0o644);
  await assert.rejects(source.read([query], undefined, [through]), {status: 503});
  assert.equal(windows.length, 3);
});

test('内部入口在入队前校验并复制截止时间，异常属性与后续变更不影响同批查询', async t => {
  const now = () => midnight + minute, through = midnight + 500;
  const query = {name: '合成业务主播', from: midnight, to: null}, body = {queries: [query]};
  const events = [payment('example', query.name, through, through + 1)];
  const {source, tokenFile, windows, fetchImpl} = await localOrders(t, {events, now});
  const reads = createOrderReads({tokenFile, clock: now, fetchImpl});
  const row = {...query, count: 1, partial: false};
  const early = {...row, basis: {through, count: 0}};
  const late = {...row, basis: {through: through + 1, count: 1}};
  let accessed = 0;
  function invalid() {
    accessed++;
    throw new Error('合成异常属性');
  }
  try {
    const values = [through, null, null];
    Object.defineProperty(values, 1, {get: invalid});
    const first = reads.handleWithCutoffs({queries: Array(3).fill(query)}, undefined, values);
    values[0] = null;
    values[2] = through + 1;
    const second = reads.handleWithCutoffs(body, undefined, [through + 1]);
    const plain = reads.handle(body);
    await assert.rejects(reads.handleWithCutoffs(body, undefined, []), {status: 400});
    await assert.rejects(reads.handleWithCutoffs(body, undefined, {0: through, length: 1}), {status: 400});
    const broken = new Proxy([through], {getOwnPropertyDescriptor: invalid});
    await assert.rejects(reads.handleWithCutoffs(body, undefined, broken), {status: 400, message: '业务订单查询参数无效'});
    const responses = await Promise.all([first, second, plain]);
    assert.deepEqual(responses.map(result => result.rows), [[early, row, row], [late], [row]]);
    assert.equal(accessed, 1);
    assert.deepEqual(windows, [{from: midnight, to: now()}]);
    const split = Array(65).fill(through);
    Object.defineProperty(split, 64, {get: invalid});
    const reply = await source.read(Array(65).fill(query), undefined, split);
    assert.deepEqual(reply.rows, [...Array(64).fill(early), row]);
    assert.equal(accessed, 1);
    assert.equal(windows.length, 2);
  } finally {
    await reads.close();
  }
});

test('中心经 HTTP 和 SQLite 按实报截止点核算，保留更新的实单、分户消耗及观测时间', async t => {
  const start = midnight + minute, through = start + 64_000;
  let clock = start;
  const now = () => clock;
  const accountId = '710000000000000001', awemeId = 'synthetic_live', name = '合成业务主播';
  const room = {roomId: '910000000000000001', anchorId: '810000000000000001', awemeId, name: '合成展示名',
    status: 'LIVING', startedAt: midnight, endedAt: null, reportedSpendFen: 510};
  const oceanData = {directory: [{accountId, name: '合成账户'}], costs: [{accountId, spendFen: 9500}],
    awemes: [{awemeId, name: room.name}], rooms: [room],
    detail: {standard: [], marketing: [], materials: [], tasks: [], partial: false}};
  const crmId = '510000000000000001';
  const orderAnchorIds = {[crmId]: name};
  const events = [
    payment('initial', name, start - 2000, start - 1000),
    payment('delayed', '合*播', through - 1, through + 5000),
    payment('at-boundary', name, through, through + 1000),
  ];
  for (const row of events) row.order_detail.operation.anchorId = crmId;
  const {directory, origin, source, windows} = await localOrders(t, {events, now, orderAnchorIds, oceanData});
  const ocean = Object.fromEntries(Object.keys(oceanData).map(kind => [kind, async (...args) => {
    const result = await fetch(origin + '/ocean/' + kind, {method: 'POST', body: JSON.stringify(args)});
    return result.json();
  }]));
  const device = 'synthetic-basis-device';
  const devices = [{id: 'basis', accountIds: [accountId], tokenHash: createHash('sha256').update(device).digest('hex')}];
  const app = await startCenter({directory: join(directory, 'center'), intervalMs: 60_000, devices, now, ocean,
    collectionAccountIds: [accountId],
    orders: source.read, nextOrderScanAt: source.nextScanAt, orderNames: {[awemeId]: name}, orderAnchorIds});
  async function tick(elapsed, spendFen) {
    clock = start + elapsed;
    room.reportedSpendFen = spendFen;
    await app.center.tick();
    const response = await fetch(app.url + '/api/state', {headers: {Authorization: 'Bearer ' + device}});
    assert.equal(response.status, 200);
    const state = await response.json();
    const stored = app.db.prepare('SELECT data FROM td_center_account WHERE accountId=?').get(accountId);
    assert.ok(stored);
    const exposed = JSON.stringify([state, stored.data]);
    for (const text of [crmId, name, 'synthetic-user', 'synthetic-order-', 'order_detail', 'orders.token']) {
      assert.equal(exposed.includes(text), false);
    }
    assert.equal(state.rooms.length, 1);
    return state.rooms[0];
  }
  try {
    const first = await tick(0, 510);
    assert.deepEqual(first.costBasis, {firstAt: start, through: start, spendFen: 510, orderCount: 1, unmatchedSpendFen: 0});
    const cached = await tick(64_000, 710);
    assert.equal(cached.ordersAt, start);
    assert.deepEqual(cached.costBasis, {...first.costBasis, unmatchedSpendFen: 200});
    assert.deepEqual(windows, [{from: midnight, to: start}]);
    const paired = await tick(80_000, 710);
    assert.equal(paired.observedAt, through);
    assert.equal(paired.ordersAt, start + 80_000);
    assert.equal(paired.orderCount, 3);
    assert.deepEqual(paired.costBasis, {firstAt: through, through, spendFen: 710, orderCount: 2, unmatchedSpendFen: 0});
    const latest = await tick(86_000, 799);
    assert.equal(latest.ordersAt, paired.ordersAt);
    assert.equal(latest.orderCount, 3);
    assert.equal(latest.sessionSpendFen, 799);
    assert.deepEqual(latest.spendByAccount, [{accountId, at: clock, fen: 799}]);
    assert.deepEqual(latest.costBasis, {...paired.costBasis, unmatchedSpendFen: 89});
    assert.deepEqual(windows, [{from: midnight, to: start}, {from: midnight, to: start + 80_000}]);
  } finally {
    await app.close();
  }
});
