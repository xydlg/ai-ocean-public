import assert from 'node:assert/strict';
import {once} from 'node:events';
import {chmod, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createOrderReads} from '../src/distribution/orders.mjs';
import {createCenter} from '../src/orgbravo/center.mjs';
import {dueOrders, roomGroups, saveOrders, visibleRooms} from '../src/orgbravo/center-rooms.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';
import {createServerOrders} from '../src/orgbravo/server-orders.mjs';

const midnight = Date.parse('2026-12-12T00:00:00+08:00');
const start = midnight + 600_000;
const first = '98765432101234567890123456789012', second = '98765432101234567890123456789013';
const a = '林一青', b = '林二青', c = '杨小平';
const directory = {[first]: a, [second]: b, 73: c};
const iso = time => new Date(time).toISOString();
const live = name => ({name, from: midnight, to: null});

function payment(id, anchorId, anchorName, at) {
  return {id, source_system: 'orgbravo_crm', product_sn: 'SN00000001-001', business_status: 0,
    external_user_id: 'private-buyer', order_no: 'private-sale-' + id, order_time: iso(at), received_at: iso(at + 1),
    order_detail: {operation: {anchorId, anchorName}}};
}

async function fixture(t, events, orderAnchorIds) {
  const folder = await mkdtemp(join(tmpdir(), 'orgbravo-order-identity-'));
  const tokenFile = join(folder, 'local.token');
  const calls = [];
  const f = {at: start, calls, tokenFile, folder};
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const params = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url.startsWith('/ocean/')) {
      const data = f.ocean[req.url.slice(7)];
      res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(data));
      return;
    }
    const {page, page_size, received_from, received_to} = params;
    const from = Date.parse(received_from), to = Date.parse(received_to);
    const rotated = req.headers.authorization === 'Bearer synthetic-replacement';
    calls.push({page, from, to, rotated, at: f.at});
    if (req.method !== 'POST' || req.url !== '/api/example/orders/orgbravo-data/query' ||
        f.denied || !rotated && req.headers.authorization !== 'Bearer synthetic-local' ||
        Object.keys(params).sort().join() !== 'page,page_size,product_sns,received_from,received_to') {
      res.writeHead(403).end();
      return;
    }
    if (f.hold) {
      f.hold.resolve();
      return;
    }
    const rows = events.filter(row => from <= Date.parse(row.received_at) && Date.parse(row.received_at) < to)
      .sort((x, y) => y.received_at.localeCompare(x.received_at));
    res.writeHead(200, {'Content-Type': 'application/json'});
    const payload = JSON.stringify({success: true, data: {page, page_size, total: rows.length,
      has_more: page * page_size < rows.length, items: rows.slice((page - 1) * page_size, page * page_size)}});
    res.end(f.duplicateId ? payload.replace('"anchorId":', '"anchor\\u0049d":73,"anchorId":') : payload);
  });
  t.after(async () => {
    try {
      await f.closeCenter?.();
      await f.source?.close();
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(folder, {recursive: true, force: true});
    }
  });
  await writeFile(tokenFile, 'synthetic-local', {mode: 0o600});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  f.origin = origin;
  f.fetchImpl = (url, init) => fetch(origin + new URL(url).pathname, init);
  f.openOrders = () => createServerOrders({tokenFile, orderAnchorIds, now: () => f.at, fetchImpl: f.fetchImpl});
  f.source = f.openOrders();
  return f;
}

function checkPrivate(value) {
  const json = JSON.stringify(value);
  for (const fragment of [first, second, 'private-', 'synthetic-', 'order_detail', 'order_no', 'orderAnchorIds',
    'external_user_id', 'received_at', 'tokenFile']) {
    assert.ok(!json.includes(fragment));
  }
}

test('混用全名和相同脱敏名时按完整编号归属，跨商品重复上报及分页复核只计一单', async t => {
  const original = payment('one', JSON.rawJSON(first), '林*青', midnight);
  const copies = Array.from({length: 100}, (_, i) => ({
    ...original, id: 'copy-' + i, product_sn: 'SN00000001-002', order_detail: {operation: {anchorId: first, anchorName: a}},
  }));
  const events = [original, ...copies, payment('two', JSON.rawJSON(second), '林*青', midnight + 10),
    payment('three', second, '林＊青', midnight + 20), payment('four', 73, '杨●平', midnight + 30),
    payment('other', '8282', '林*青', midnight + 40)];
  const config = {...directory};
  const f = await fixture(t, events, config);
  config[first] = b;
  const queries = [live(a), live(b), live(c), ...Array(62).fill(live(a))];
  const [result, concurrent] = await Promise.all([f.source.read(queries), f.source.read([live(b)])]);
  assert.equal(result.asOf, start);
  assert.equal(result.refreshAt, start + 80_000);
  assert.equal(result.partial, false);
  assert.deepEqual(result.rows, queries.map(query => ({...query, count: query.name === b ? 2 : 1, partial: false})));
  assert.deepEqual(concurrent.rows, [result.rows[1]]);
  assert.deepEqual(f.calls.map(call => call.page), [1, 2, 1, 2]);
  checkPrivate(result);
  await assert.rejects(f.source.read([{...live(a), anchorId: first}]), {status: 400});
});

test('全名与编号不符、同一订单关联不同编号、缺失编号分别按相关窗口标为待核', async t => {
  const disputed = payment('disputed', first, '林*青', midnight + 300);
  const events = [
    payment('wrong-name', first, b, midnight + 100), payment('known', first, a, midnight + 100),
    payment('other-id', '335', a, midnight + 200),
    disputed, {...payment('copy', second, '林*青', midnight + 300), order_no: disputed.order_no, business_status: 2},
    payment('missing', undefined, a, midnight + 400), payment('masked', undefined, '林*青', midnight + 500),
    payment('unknown-name', second, '其他姓名', midnight + 600),
    payment('known-too', second, b, midnight + 500),
  ];
  const f = await fixture(t, events, directory);
  const windows = [100, 200, 300, 400, 500, 600, 700];
  const queries = windows.flatMap(ms => [a, b, c].map(name => ({name, from: midnight + ms, to: midnight + ms + 1})));
  const result = await f.source.read([...queries, live('林*青'), live('未配置人员')]);
  const pending = [null, true], empty = [0, false];
  assert.equal(result.partial, true);
  assert.deepEqual(result.rows.map(({count, partial}) => [count, partial]), [
    [1, true], pending, empty,
    pending, empty, empty,
    pending, pending, empty,
    pending, empty, empty,
    pending, [1, true], pending,
    empty, pending, empty,
    empty, empty, empty,
    pending, pending,
  ]);
  checkPrivate(result);
});

test('独立统计可核实的无主播支付，缺订单键、时刻冲突和单号不符仍待核', async t => {
  const empty = (id, ms) => payment(id, null, null, midnight + ms);
  const mismatch = empty('mismatch', 20);
  mismatch.order_detail.orderSn = 'wrong';
  const repeated = empty('repeated', 40);
  const other = payment('updated', '', '  ', midnight + 60);
  const events = [
    empty('missing', 10), mismatch, {...empty('no-key', 30), external_user_id: null},
    repeated, {...empty('later', 41), order_no: repeated.order_no},
    {...empty('unpaid', 50), business_status: 2}, other,
    {...payment('correction', first, a, midnight + 60), order_no: other.order_no},
    {...empty('unknown-time', 1), order_time: null},
  ];
  const f = await fixture(t, events, directory);
  const queries = [0, 10, 20, 30, 40, 50, 60, 70].map(ms => ({name: a, from: midnight + ms, to: midnight + ms + 10}));
  const reply = await f.source.read(queries);
  assert.deepEqual(reply.unassignedPayments, {count: 1, times: [midnight + 10]});
  assert.ok(reply.rows.every(row => !Object.hasOwn(row, 'unassignedPayment')));
  assert.deepEqual(reply.rows.map(row => [row.count, row.partial]), [
    [null, true], [0, false], [null, true], [null, true], [null, true], [null, true], [1, false], [0, false],
  ]);
  assert.doesNotMatch(JSON.stringify(reply), /unassignedPayment/u);
  checkPrivate(reply);
  const legacy = createOrderReads({clock: () => f.at, tokenFile: f.tokenFile, fetchImpl: f.fetchImpl});
  t.after(() => legacy.close());
  const previous = await legacy.handle({queries: [queries[1], live(a)]});
  assert.deepEqual(previous.rows, [{...queries[1], count: null, partial: true}, {...live(a), count: 1, partial: false}]);
  assert.ok(previous.rows.every(row => !Object.hasOwn(row, 'unassignedPayment')));
});

test('重叠直播间各自核算实单和成本，空身份支付跨批只记一次，同单补正后归属唯一主播', async t => {
  const t1 = midnight + 1000, t2 = midnight + 2000;
  const one = payment('one', null, '', t1);
  const events = [one, {...one, id: 'again', product_sn: 'SN00000001-002'},
    {...one, id: 'other-status', business_status: 2}, payment('two', undefined, null, t2),
    payment('known', first, a, t1), payment('known-b', second, b, t2)];
  const f = await fixture(t, events, directory);
  const queries = [...Array(64).fill(live(a)), live(b), live(c)];
  const cuts = queries.map(() => t2);
  const initial = await f.source.read(queries, undefined, cuts);
  assert.equal(initial.partial, false);
  assert.deepEqual(initial.unassignedPayments, {count: 2, times: [t1, t2]});
  assert.deepEqual(initial.rows, queries.map(query => ({...query, count: query.name === c ? 0 : 1, partial: false,
    basis: {through: t2, count: query.name === a ? 1 : 0}})));
  assert.doesNotMatch(JSON.stringify(initial), /unassignedPayment/u);
  checkPrivate(initial);
  events.push({...payment('correction', second, b, t1), order_no: one.order_no, received_at: iso(start + 1)});
  f.at += 80_000;
  const result = await f.source.read(queries.slice(-3));
  assert.equal(result.partial, false);
  assert.deepEqual(result.unassignedPayments, {count: 1, times: [t2]});
  assert.deepEqual(result.rows.map(row => row.count), [1, 2, 0]);
  checkPrivate(result);
});

test('同一订单出现未登记编号时拒绝确认为实单，明细订单号错配时丢弃明细归属', async t => {
  const original = payment('original', first, a, midnight + 10);
  const repeat = {...payment('repeat', '99999', '林*青', midnight + 10), order_no: original.order_no};
  const mismatch = payment('wrong-number', second, b, midnight + 20);
  mismatch.order_detail.orderSn = 'another-order';
  const f = await fixture(t, [original, repeat, mismatch], directory);
  const earlier = [a, b, c].map(name => ({name, from: midnight, to: midnight + 20}));
  const later = [a, b, c].map(name => ({name, from: midnight + 20, to: null}));
  const result = await f.source.read([...earlier, ...later]);
  assert.deepEqual(result.rows, [
    {...earlier[0], count: null, partial: true},
    {...earlier[1], count: 0, partial: false},
    {...earlier[2], count: 0, partial: false},
    ...later.map(query => ({...query, count: null, partial: true})),
  ]);
  checkPrivate(result);
});

test('编号不做隐式转换，拒绝非十进制、注入字段、脱敏配置和重复姓名', async t => {
  const badIds = ['073', '-73', '73\n', ' 73', '7.3e1', '73.0', first + '1', '__proto__', 'constructor',
    ['73'], {toString: '73'}, false, 0, JSON.rawJSON('7.3e1'), JSON.rawJSON('73.000000000000001')];
  const events = badIds.map((id, i) => payment(String(i), id, c, midnight + i));
  const injected = payment('injected', undefined, '杨*平', midnight + badIds.length);
  injected.anchorId = 73;
  injected.order_detail.operation.note = '{"anchorId":73}';
  events.push(injected);
  const f = await fixture(t, events, directory);
  const queries = events.map((_, i) => ({name: c, from: midnight + i, to: midnight + i + 1}));
  const result = await f.source.read(queries);
  assert.deepEqual(result.rows, queries.map(query => ({...query, count: null, partial: true})));
  for (const invalid of [null, [], {0: a}, {'073': c}, {[first + '1']: a}, {['__proto__']: a},
    {1: a, 2: a}, {1: '林*青'}, {1: '杨●平'}, {1: '杨\u200b平'}, {1: ' ' + c}]) {
    assert.throws(() => createServerOrders({tokenFile: f.tokenFile, orderAnchorIds: invalid}), /订单主播/u);
  }
  checkPrivate(result);
});

test('响应含转义后同名的编号字段时拒绝发布，恢复后重新读取原窗口', async t => {
  const f = await fixture(t, [payment('duplicate', first, '林*青', midnight)], directory);
  f.duplicateId = true;
  await assert.rejects(f.source.read([live(a)]), {status: 502, message: '业务订单暂不可用'});
  f.duplicateId = false;
  const result = await f.source.read([live(a)]);
  assert.deepEqual(result.rows, [{...live(a), count: 1, partial: false}]);
});

test('中心从 SQLite 恢复在播场次，复用同一观测到第 80 秒，再读取迟单且保留直播间身份', async t => {
  const late = {...payment('late', JSON.rawJSON(first), '林*青', midnight + 50), received_at: iso(start + 20_000)};
  const f = await fixture(t, [payment('paid', first, a, midnight), late], directory);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  const accountId = '7001', roomId = '8001', anchorId = '9001', awemeId = 'local_user';
  const names = {[awemeId]: a};
  store.directory([{accountId, name: '合成广告户'}], start);
  const [account] = store.accounts();
  account.data.awemes = {at: start, rows: [{awemeId, name: '合成账号'}]};
  account.data.rooms = {at: start, rows: [{roomId, anchorId, name: '合成账号', awemeId,
    startedAt: midnight, endedAt: null, observedAt: start, status: 'LIVING', reportedSpendFen: 3200}]};
  store.save(account, 0);
  const groups = () => roomGroups(store.accounts(), f.at, names);
  async function collect() {
    const pending = dueOrders(groups(), f.at);
    assert.equal(pending.length, 1);
    const result = await f.source.read(pending.map(group => group.query));
    assert.equal(result.refreshAt, result.asOf + 80_000);
    saveOrders(store, pending, result, f.at);
    const [room] = visibleRooms(store, groups(), new Set([accountId]), names, f.at, true);
    assert.equal(room.anchorId, anchorId);
    assert.equal(room.partial, false);
    checkPrivate([store.accounts(), room]);
    return [room.orderCount, room.ordersAt];
  }
  assert.deepEqual(await collect(), [1, start]);
  f.at += 30_000;
  assert.deepEqual(await collect(), [1, start]);
  assert.equal(groups()[0].saved.retryAt, start + 80_000);
  f.at = start + 79_999;
  assert.deepEqual(dueOrders(groups(), f.at), []);
  assert.equal((await f.source.read([live(a)])).asOf, start);
  assert.equal(f.calls.length, 1);
  f.at++;
  assert.deepEqual(await collect(), [2, f.at]);
  assert.deepEqual(f.calls.map(call => call.to), [start, start + 80_000]);
});

test('同房一户漏报恢复后按配额提前核实整场订单，保留漏报前实单且不重复扫描', async t => {
  const {demoAccounts, startDemoSources} = await import('../scripts/orgbravo-demo-data.mjs?order-rejoin');
  const [, secondAccount, other] = demoAccounts;
  const {host} = secondAccount;
  const ids = demoAccounts.slice(0, 2).map(row => row.accountId);
  const f = await fixture(t, [-5_000, 15_000, 62_000].map((ms, i) => payment('paid' + i, first, a, start + ms)), directory);
  const now = () => f.at, openedAt = start - 300_000;
  const demo = await startDemoSources({now, openedAt, standalone: true});
  const db = new DatabaseSync(':memory:');
  const selection = createSelection({db, now, changed: () => center.selectionChanged()});
  const center = createCenter({db, now, selection, ocean: demo.ocean, orders: f.source.read, nextOrderScanAt: f.source.nextScanAt,
    orderNames: {[host.awemeId]: a}, orderAnchorIds: directory, roundBudgetMs: 5000});
  f.closeCenter = async () => {
    await center.close();
    await demo.close();
    db.close();
  };
  const snapshot = () => center.snapshot('admin', ids, 'summary');
  await center.tick();
  center.requestAwemeRefresh(ids);
  await center.tick();
  selection.dispatch({deviceId: 'admin', center, summary: snapshot(), authorize: () => center.health().directoryReady,
    request: {action: 'save', version: selection.version(), awemeId: host.awemeId, enabled: true, accountIds: ids}});
  center.watch('admin', ids, ids);
  async function tick(elapsed) {
    f.at = start + elapsed;
    await center.tick();
    const {rooms} = snapshot();
    assert.equal(rooms.length, 1);
    assert.equal(rooms[0].startedAt, openedAt);
    return rooms[0];
  }
  assert.equal((await tick(0)).orderCount, 1);
  for (const [missing, restored, ready, count] of [[20_000, 25_000, 40_000, 2], [60_000, 80_000, 120_000, 3]]) {
    secondAccount.host = other.host;
    const gap = await tick(missing);
    assert.deepEqual(gap.accountIds, ids.slice(0, 1));
    assert.equal(gap.orderCount, null);
    assert.deepEqual([gap.spendCoverage, gap.costBasis], ['incomplete', null]);
    secondAccount.host = host;
    f.at = start + restored;
    center.refresh('admin', ids, [secondAccount.accountId]);
    for (const elapsed of [restored, ready - 1]) {
      const pending = await tick(elapsed);
      assert.deepEqual(pending.accountIds, ids);
      assert.deepEqual([pending.orderCount, pending.ordersAt, pending.costBasis, pending.partial], [null, null, null, true]);
      assert.equal(f.calls.length, count - 1);
    }
    const current = await tick(ready);
    assert.deepEqual([current.orderCount, current.ordersAt, current.partial], [count, start + ready, false]);
    assert.equal(current.costBasis.orderCount, count);
    assert.equal(current.costBasis.spendFen, current.sessionSpendFen);
    assert.equal((await tick(ready + 1)).ordersAt, start + ready);
  }
  assert.deepEqual(f.calls.map(row => row.at - start), [0, 40_000, 120_000]);
});

test('北京时间换日使旧快照失效，跨日重复单和迟单按业务时间切分，当日与历史使用同一截止', async t => {
  const old = payment('old', first, '林*青', midnight - 2000);
  const events = [old, {...old, id: 'repeat', received_at: iso(midnight + 100)},
    {...payment('late', first, a, midnight - 1), received_at: iso(midnight + 200)},
    payment('new', first, a, midnight)];
  const f = await fixture(t, events, directory);
  const open = {name: a, from: midnight - 5000, to: null};
  f.at = midnight - 1000;
  assert.deepEqual((await f.source.read([open])).rows, [{...open, count: 1, partial: false}]);
  f.at = midnight + 1000;
  const windows = [open, {...open, to: midnight}, live(a)];
  const snapshot = await f.source.read(windows);
  assert.deepEqual(snapshot.rows, windows.map((query, i) => ({...query, count: [3, 2, 1][i], partial: false})));
  assert.deepEqual(f.calls.map(({from, to}) => [from, to]), [
    [midnight - 86_400_000, midnight - 1000], [midnight, f.at], [midnight - 86_400_000, f.at],
  ]);
  assert.equal(snapshot.asOf, f.at);
  f.at += 1000;
  const closed = {...live(a), to: f.at};
  assert.equal((await f.source.read([closed])).asOf, f.at);
  assert.equal(f.calls.length, 4);
});

test('凭据轮换使快照失效，十分钟内第九轮被限流，缓存命中和窗口到期后读取正常', async t => {
  const f = await fixture(t, [], directory);
  const query = [live(a)];
  assert.equal((await f.source.read(query)).asOf, start);
  await writeFile(f.tokenFile, 'synthetic-replacement');
  f.at++;
  assert.equal((await f.source.read(query)).asOf, start + 1);
  assert.deepEqual(f.calls.map(row => row.rotated), [false, true]);
  for (let i = 1; i <= 6; i++) {
    f.at += 80_000;
    assert.equal((await f.source.read(query)).asOf, f.at);
  }
  const latest = f.at;
  f.at++;
  assert.equal(f.source.nextScanAt(query, f.at), f.at);
  assert.equal(f.source.nextScanAt([{...live(a), from: f.at}], f.at), start + 600_000);
  await assert.rejects(f.source.read([{...live(a), from: f.at}]), {status: 429});
  assert.equal((await f.source.read(query)).asOf, latest);
  f.at = start + 599_999;
  assert.equal(f.source.nextScanAt(query, f.at), start + 600_000);
  await assert.rejects(f.source.read(query), {status: 429});
  assert.equal(f.calls.length, 8);
  f.at++;
  assert.equal(f.source.nextScanAt(query, f.at), f.at);
  assert.equal((await f.source.read(query)).asOf, f.at);
  assert.equal(f.calls.length, 9);
});

test('未配置编号时保留按姓名读取，反复关闭中断在途请求并拒绝下一次读取', {timeout: 5000}, async t => {
  const f = await fixture(t, [payment('legacy', second, a, midnight)], undefined);
  const result = await f.source.read([live(a)]);
  assert.deepEqual(result.rows, [{...live(a), count: 1, partial: false}]);
  assert.equal(result.refreshAt, start + 80_000);
  f.at += 80_000;
  f.hold = Promise.withResolvers();
  const stopped = assert.rejects(f.source.read([live(a)]), {status: 503});
  await f.hold.promise;
  assert.equal(f.source.nextScanAt([live(a)], f.at), start + 120_000);
  await Promise.all([stopped, f.source.close(), f.source.close()]);
  await assert.rejects(f.source.read([live(a)]), {status: 503});
  assert.equal(f.calls.length, 2);
});

function session(n, startedAt, endedAt) {
  return {roomId: String(8000 + n), anchorId: String(9000 + n), awemeId: 'local_' + n, name: '合成场次' + n,
    startedAt, endedAt, status: endedAt === null ? 'LIVING' : 'END', reportedSpendFen: 2000};
}

async function centerFixture(t, rooms, events, automatic) {
  const orderAnchorIds = {...directory, 74: '李四'};
  const f = await fixture(t, events, orderAnchorIds);
  const accountId = '7001';
  const orderNames = {local_1: a, local_2: b, local_3: c, local_4: '李四'};
  f.ocean = {directory: [{accountId, company: 'orgbravo'}], costs: [{accountId, spendFen: 8000}],
    awemes: Object.keys(orderNames).map(awemeId => ({awemeId, name: orderNames[awemeId]})), rooms,
    detail: {standard: [], marketing: [], materials: [], tasks: [], partial: false}};
  const ocean = Object.fromEntries(Object.keys(f.ocean).map(kind => [kind, async (...args) => {
    const reply = await fetch(f.origin + '/ocean/' + kind, {method: 'POST', body: JSON.stringify(args)});
    return reply.json();
  }]));
  const failures = [], batches = [];
  async function orders(queries, signal, cutoffs) {
    batches.push({at: f.at, queries, cutoffs});
    try { return await f.source.read(queries, signal, cutoffs); }
    catch (error) {
      failures.push([f.at - start, error.status]);
      throw error;
    }
  }
  let db, center;
  f.closeCenter = async () => {
    await center?.close();
    db?.close();
    db = center = null;
  };
  async function restart(restartOrders) {
    await f.closeCenter();
    if (restartOrders) {
      await f.source.close();
      f.source = f.openOrders();
    }
    db = new DatabaseSync(join(f.folder, 'orders.sqlite'));
    center = createCenter({db, ocean, orders, now: () => f.at, orderNames, orderAnchorIds,
      nextOrderScanAt: automatic ? f.source.nextScanAt : undefined});
  }
  await restart(false);
  async function tick(elapsed) {
    f.at = start + elapsed;
    await center.tick();
    return center.snapshot('订单测试设备', [accountId], 'summary').rooms;
  }
  function saved() {
    const row = db.prepare('SELECT data FROM td_center_account WHERE accountId=?').get(accountId);
    checkPrivate(row.data);
    return JSON.parse(row.data).rooms.rows.map(room => room.orders);
  }
  const refresh = () => center.refresh('订单测试设备', [accountId], [accountId]);
  return {tick, restart, refresh, saved, failures, batches, calls: f.calls, orderAnchorIds,
    rotate: () => writeFile(f.tokenFile, 'synthetic-replacement'),
    directory: f.ocean.directory, denyOrders: denied => { f.denied = denied; }};
}

function* ticks(until) {
  let elapsed = 0;
  for (let i = 0; ; i++) {
    yield elapsed;
    if (elapsed >= until) return;
    elapsed += 1000 + i * 643 % 1201;
  }
}

function scanStats(calls) {
  const today = calls.filter(row => row.from === midnight);
  const history = calls.filter(row => row.from === midnight - 86_400_000);
  const rounds = [...new Set(calls.map(row => row.at))];
  const peak = Math.max(...rounds.map(end => rounds.filter(at => at <= end && end - at < 600_000).length));
  const maximumGap = Math.max(0, ...today.slice(1).map((row, i) => row.to - today[i].to));
  return {http: calls.length, rounds: rounds.length, today: today.length, history: history.length,
    extensions: history.filter(row => row.to !== row.at).length, peak, maximumGap};
}

test('跨日已下播场次单独复查，完整重启后仍按原计划纳入迟单', async t => {
  const room = session(4, midnight - 60_000, midnight + 60_000);
  const old = payment('old', '74', '李四', room.startedAt);
  const late = {...payment('late', '74', '李四', room.endedAt - 1), received_at: iso(start + 200_000)};
  const f = await centerFixture(t, [room], [old, late], false);
  const check = async (elapsed, count, at) => {
    const [view] = await f.tick(elapsed);
    assert.deepEqual([view.orderCount, view.ordersAt, view.partial], [count, start + at, false]);
  };
  await check(0, 1, 0);
  await f.restart(true);
  await check(80_000, 1, 0);
  await check(239_999, 1, 0);
  await check(240_000, 2, 240_000);
  await check(480_000, 2, 480_000);
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.batches.map(row => row.at - start), [0, 240_000, 480_000]);
  assert.deepEqual(scanStats(f.calls), {http: 6, rounds: 3, today: 3, history: 3, extensions: 0, peak: 3, maximumGap: 240_000});
});

test('重启后跨日场次的姓名不变但编号更换，立即读取新归属并保留其他在播场次的实际观测', async t => {
  const old = session(4, midnight - 60_000, midnight + 60_000);
  const replacement = '789123456789123456789';
  const events = [payment('active', first, a, midnight), payment('previous', 74, '李*', old.startedAt),
    payment('replacement-1', replacement, '李*', midnight - 10), payment('replacement-2', replacement, '李*', midnight + 10)];
  const f = await centerFixture(t, [session(1, midnight, null), old], events, false);
  for (const at of [0, 80_567, 160_696, 191_000]) {
    const rows = await f.tick(at);
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => !row.partial && row.orderCount === 1));
  }
  const before = f.saved();
  assert.equal(before[1].retryAt, start + 240_000);
  delete f.orderAnchorIds['74'];
  f.orderAnchorIds[replacement] = '李四';
  await f.restart(true);
  const rows = await f.tick(230_000);
  assert.deepEqual(rows.map(row => [row.roomId, row.orderCount, row.ordersAt, row.partial]), [
    ['8001', 1, start + 160_696, false], ['8004', 2, start + 230_000, false],
  ]);
  const after = f.saved();
  assert.equal(after[0].key, before[0].key);
  assert.notEqual(after[1].key, before[1].key);
  assert.ok(!JSON.stringify([rows, after]).includes(replacement));
  assert.deepEqual(f.batches.at(-1).queries, [{name: '李四', from: old.startedAt, to: old.endedAt}]);
  assert.deepEqual(f.calls.slice(-2).map(row => [row.from, row.to]),
    [[midnight, start + 230_000], [midnight - 86_400_000, start + 230_000]]);
  assert.deepEqual(f.failures, []);
});

test('跨日下播与当日多场共用快照，中心重启后连续三十分钟按实际观测更新', {timeout: 30_000}, async t => {
  const rooms = [session(1, midnight, null), session(2, midnight, null),
    session(3, midnight + 100, start - 100_000), session(4, midnight - 60_000, midnight + 60_000)];
  const old = payment('old', '74', '李四', rooms[3].startedAt);
  const arrivals = Array.from({length: 18}, (_, i) => start + i * 100_000 + 20_000);
  const events = [payment('a', first, a, midnight), payment('b', second, b, midnight),
    payment('today', 73, c, midnight + 200), old, payment('night', '74', '李四', midnight),
    {...old, id: 'old-repeated', received_at: iso(start + 400_000)},
    payment('outside', '74', '李四', rooms[3].endedAt),
    {...payment('late-night', '74', '李四', rooms[3].endedAt - 1), received_at: iso(start + 240_001)},
    {...payment('late-today', 73, c, rooms[2].endedAt - 1), received_at: iso(start + 350_000)},
    ...arrivals.map((at, i) => payment('new-' + i, first, '林*青', at - 1))];
  const f = await centerFixture(t, rooms, events, false);
  const readings = [], planned = [];
  let restarted = false, finalCounts, duration;
  for (const elapsed of ticks(1_800_000)) {
    if (!restarted && elapsed >= 200_000) {
      await f.restart(false);
      restarted = true;
    }
    if (!planned.length || elapsed - planned.at(-1) >= 80_000) planned.push(elapsed);
    const rows = (await f.tick(elapsed)).sort((x, y) => x.roomId.localeCompare(y.roomId));
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map(row => row.roomId), rooms.map(room => room.roomId));
    assert.deepEqual(rows.map(row => row.status), ['LIVING', 'LIVING', 'END', 'END']);
    assert.ok(rows.every(row => row.ordersAt >= start && row.ordersAt <= start + elapsed));
    const [at, otherAt, todayAt, historyAt] = rows.map(row => row.ordersAt);
    assert.equal(at, otherAt);
    finalCounts = rows.map(row => row.orderCount);
    assert.deepEqual(finalCounts, [1 + arrivals.filter(time => time < at).length, 1,
      1 + Number(todayAt > start + 350_000), 2 + Number(historyAt > start + 240_001)]);
    duration = elapsed;
    readings.push({partial: rows.some(row => row.partial), age: start + elapsed - at, at: at - start, historyAt: historyAt - start});
  }
  const stats = scanStats(f.calls);
  const maxAge = Math.max(...readings.map(r => r.age));
  t.diagnostic(JSON.stringify({合成时长毫秒: duration, 轮询次数: readings.length, 中心查询: f.batches.length,
    订单请求: stats.http, 扫描轮数: stats.rounds, 十分钟峰值: stats.peak, 历史扩展: stats.extensions,
    在播最大间隔毫秒: stats.maximumGap, 最大观测年龄毫秒: maxAge, 异常: f.failures.length,
    缺数轮次: readings.filter(r => r.partial).length, 最终实单: finalCounts}));
  assert.ok(duration >= 1_800_000);
  assert.deepEqual(finalCounts, [19, 1, 2, 3]);
  assert.deepEqual([0, 1, 2].map(i => f.calls.filter(({from, at}) =>
    from === midnight && Math.floor((at - start) / 600_000) === i).length), [8, 7, 8]);
  assert.deepEqual(f.failures, []);
  assert.ok(readings.every(r => !r.partial));
  assert.ok(maxAge <= 90_000 && stats.maximumGap <= 90_000);
  assert.deepEqual([...new Set(readings.map(r => r.at))], planned);
  assert.deepEqual([...new Set(readings.map(r => r.historyAt))], planned.filter((_, i) => i % 3 === 0));
  assert.ok(f.calls.every(row => row.at === row.to && row.page === 1));
  assert.deepEqual(stats, {http: 31, rounds: 23, today: 23, history: 8, extensions: 0, peak: 8, maximumGap: 82_151});
  assert.ok(f.saved().every(saved => saved.failures === 0 && !saved.partial));
});

test('跨日下播到期前新开一场，到期后另一场下播时立即合并旧场迟单与在播订单', async t => {
  const rooms = [session(1, midnight, null), session(2, midnight, null),
    session(4, midnight - 60_000, midnight + 60_000)];
  const events = [payment('a', first, a, midnight), payment('b', second, b, midnight),
    payment('old', 74, '李四', midnight - 1000), payment('c', 73, c, start + 229_500),
    {...payment('late', 74, '李四', midnight + 1000), received_at: iso(start + 280_000)}];
  const f = await centerFixture(t, rooms, events, false);
  for (const at of [0, 80_500, 161_000]) await f.tick(at);
  rooms.push(session(3, start + 229_000, null));
  const opened = await f.tick(230_000);
  assert.equal(opened.length, 4);
  assert.ok(opened.filter(row => row.status === 'LIVING').every(row => row.ordersAt === start + 230_000));
  assert.ok(opened.every(row => !row.partial && row.orderCount === 1));
  const pending = await f.tick(240_000);
  assert.equal(pending.find(row => row.roomId === '8004').ordersAt, start);
  Object.assign(rooms[1], {status: 'END', endedAt: start + 284_000});
  const updated = await f.tick(285_000);
  assert.equal(updated.find(row => row.roomId === '8002').endedAt, start + 284_000);
  assert.ok(updated.every(row => !row.partial && row.ordersAt === start + 285_000));
  assert.deepEqual(updated.toSorted((x, y) => x.roomId.localeCompare(y.roomId)).map(row => row.orderCount), [1, 1, 1, 2]);
  assert.deepEqual(f.calls.map(row => [row.from === midnight, row.at - start, row.to - start]), [
    [true, 0, 0], [false, 0, 0], [true, 80_500, 80_500], [true, 161_000, 161_000], [true, 230_000, 230_000],
    [true, 285_000, 285_000], [false, 285_000, 285_000],
  ]);
  assert.deepEqual(f.failures, []);
});

test('超过 64 个窗口时先取最早起始日，下一批复用同一快照，未查场次保留缺数', async t => {
  const ended = Array.from({length: 64}, (_, i) => ({
    ...session(1, midnight + 1000 * i, midnight + 1000 * (i + 1)), roomId: String(10_000 + i),
  }));
  const rooms = [...ended, session(2, midnight, null), session(4, midnight - 1000, midnight + 1000)];
  const events = [...ended.map((row, i) => payment('show-' + i, first, a, row.startedAt)),
    payment('current', second, b, midnight), payment('old', '74', '李四', midnight - 1000)];
  const f = await centerFixture(t, rooms, events, false);
  const batch = await f.tick(0);
  assert.equal(batch.length, 66);
  assert.equal(batch.filter(row => row.partial && row.ordersAt === null && row.orderCount === null).length, 2);
  assert.equal(batch.filter(row => !row.partial && row.ordersAt === start && row.orderCount === 1).length, 64);
  assert.ok(f.batches[0].queries.some(query => query.from === midnight - 1000));
  rooms[64].reportedSpendFen = 2300;
  f.refresh();
  const rest = await f.tick(1700);
  assert.equal(rest.length, 66);
  assert.ok(rest.every(row => !row.partial && row.ordersAt === start && row.orderCount === 1));
  assert.deepEqual(f.batches.map(batch => batch.queries.length), [64, 2]);
  const active = rest.find(row => row.status === 'LIVING');
  assert.equal(active.sessionSpendFen, 2300);
  assert.deepEqual(active.costBasis, {firstAt: start, through: start, spendFen: 2000, orderCount: 1, unmatchedSpendFen: 300});
  assert.deepEqual(f.batches[1].cutoffs, f.batches[1].queries.map(query => query.to === null ? start : null));
  assert.deepEqual(f.calls.map(({from, at, to}) => [from, at, to]),
    [[midnight, start, start], [midnight - 86_400_000, start, start]]);
  assert.deepEqual(f.failures, []);
});

test('新开播触发同轮订单快照，既有在播继续核算，迟发现的场次缺少原始采样时保持未知', async t => {
  for (const [began, found, scan] of [[42_000, 43_000, 43_000], [2000, 3000, 40_000], [-10_000, 1000, 80_000]]) {
    const rooms = [session(1, midnight, null)];
    const events = [payment('a', first, a, midnight), payment('b', second, b, start + began + 100),
      payment('a-later', first, a, start + 5000)];
    const f = await centerFixture(t, rooms, events, true);
    for (let elapsed = 0; elapsed <= scan + 80_000; elapsed += 1000) {
      if (elapsed === found) {
        rooms.push(session(2, start + began, null));
        f.refresh();
      }
      const rows = await f.tick(elapsed);
      const active = rows.find(row => row.roomId === '8001');
      assert.equal(active.partial, false);
      assert.ok(active.costBasis);
      assert.equal(active.costBasis.orderCount, elapsed < scan ? 1 : 2);
      if (elapsed < found) continue;
      const added = rows.find(row => row.roomId === '8002');
      if (elapsed < scan) {
        assert.equal(added.costBasis, null);
        assert.equal(added.partial, began > 0);
        assert.equal(added.orderCount, began > 0 ? null : 1);
      } else {
        assert.equal(added.partial, false);
        assert.equal(added.costBasis.orderCount, 1);
        assert.equal(added.ordersAt, active.ordersAt);
      }
    }
    assert.deepEqual(f.calls.map(row => row.at - start), [0, scan, scan + 80_000]);
    assert.deepEqual(f.failures, []);
  }
});

test('分批期间订单源轮换，实际观测时间改变后不在替换的快照上使用首批证据', async t => {
  const rooms = Array.from({length: 64}, (_, i) => ({
    ...session(1, midnight + 1000 * i, midnight + 1000 * (i + 1)), roomId: String(10_000 + i),
  }));
  rooms.push(session(2, midnight, null));
  const events = [payment('a', second, b, midnight), payment('b', second, b, start + 100)];
  const f = await centerFixture(t, rooms, events, true);
  const target = rows => rows.find(row => row.status === 'LIVING');
  assert.equal(target(await f.tick(0)).orderCount, null);
  await f.rotate();
  rooms.at(-1).reportedSpendFen += 10;
  f.refresh();
  const current = target(await f.tick(1000));
  assert.deepEqual(f.batches.at(-1).cutoffs, [start]);
  assert.equal(current.ordersAt, start + 1000);
  assert.equal(current.orderCount, 2);
  assert.equal(current.costBasis, null);
  assert.deepEqual(f.calls.map(call => call.rotated), [false, true]);
  assert.equal(f.saved().at(-1).basis, undefined);
  const fresh = target(await f.tick(120_000));
  assert.equal(fresh.costBasis.orderCount, 2);
  assert.equal(fresh.costBasis.spendFen, 2010);
  assert.deepEqual(f.calls.map(row => row.at - start), [0, 1000, 120_000]);
  assert.deepEqual(f.failures, []);
});

test('两场同时换场只占一轮，第九轮如实返回缺口，配额恢复后清除全部失败状态', async t => {
  const rooms = [session(3, midnight, null)];
  const events = [payment('continuous', 73, c, midnight)];
  const f = await centerFixture(t, rooms, events, false);
  for (let i = 0; i <= 8; i++) {
    const elapsed = i * 25_000, boundary = start + elapsed - 1000;
    for (const row of rooms) {
      if (row.status === 'LIVING' && row.roomId !== '8003') Object.assign(row, {status: 'END', endedAt: boundary});
    }
    for (const n of [1, 2]) {
      rooms.push({...session(n, boundary, null), roomId: String(11_000 + 2 * i + n)});
    }
    events.push(payment('a-' + i, first, a, boundary), payment('b-' + i, second, b, boundary),
      payment('more-' + i, second, b, boundary + 500));
    const rows = await f.tick(elapsed);
    const current = rows.filter(row => row.status === 'LIVING');
    assert.equal(current.length, 3);
    assert.equal(f.calls.length, Math.min(8, i + 1));
    if (i < 8) {
      assert.ok(rows.every(row => !row.partial && row.orderCount === (row.awemeId === 'local_2' ? 2 : 1)));
      assert.ok(current.every(row => row.ordersAt === start + elapsed));
      continue;
    }
    assert.deepEqual(f.failures, [[200_000, 429]]);
    assert.ok(current.every(row => row.partial));
    const prior = current.find(row => row.roomId === '8003');
    assert.deepEqual([prior.orderCount, prior.ordersAt], [1, start + 175_000]);
    assert.ok(current.filter(row => row !== prior).every(row => row.ordersAt === null && row.orderCount === null));
  }
  await f.tick(200_001);
  assert.deepEqual(f.failures, [[200_000, 429]]);
  const recovered = await f.tick(600_000);
  assert.equal(recovered.length, 19);
  assert.ok(recovered.every(row => row.ordersAt === start + 600_000 && !row.partial &&
    row.orderCount === (row.awemeId === 'local_2' ? 2 : 1)));
  assert.ok(f.saved().every(saved => saved.failures === 0 && !saved.partial));
  assert.deepEqual(f.calls.map(row => row.at - start), [0, 25_000, 50_000, 75_000, 100_000, 125_000, 150_000, 175_000, 600_000]);
});

test('单次新开播提前刷新后按滚动十分钟核对下一轮配额，限流期间保留真实观测', async t => {
  for (const offset of [20_000, 40_000]) {
    const rooms = [session(1, midnight, null)];
    const opening = start + offset - 1000;
    const events = [payment('first', first, a, midnight), payment('next', second, b, opening),
      payment('new', first, a, start + 550_000)];
    const f = await centerFixture(t, rooms, events, false);
    await f.tick(0);
    rooms.push(session(2, opening, null));
    for (let i = 0; i < 7; i++) {
      const elapsed = offset + i * 80_000;
      const rows = await f.tick(elapsed);
      assert.equal(rows.length, 2);
      assert.ok(rows.every(row => row.ordersAt === start + elapsed && !row.partial && row.orderCount === 1));
    }
    assert.equal(f.calls.length, 8);
    assert.deepEqual(f.failures, []);
    const next = offset + 7 * 80_000;
    if (next < 600_000) {
      const delayed = await f.tick(next);
      assert.deepEqual(f.failures, [[580_000, 429]]);
      assert.equal(f.calls.length, 8);
      assert.ok(delayed.every(row => row.partial && row.ordersAt === start + 500_000 && row.orderCount === 1));
    }
    const current = await f.tick(600_000);
    assert.equal(f.calls.length, 9);
    assert.equal(f.failures.length, offset === 20_000 ? 1 : 0);
    assert.ok(current.every(row => !row.partial && row.ordersAt === start + 600_000));
    assert.deepEqual(current.map(row => row.orderCount), [1, 2]);
    assert.ok(f.saved().every(saved => saved.failures === 0 && !saved.partial));
  }
});

test('扫描前检查只读且校验原始窗口，缓存命中、历史扩展、时钟回拨按真实尝试计算', async t => {
  const f = await fixture(t, [payment('known', first, a, midnight)], directory);
  const {nextScanAt, read} = f.source;
  const query = live(a), opened = {...live(b), from: start + 19_000};
  const history = {...query, from: midnight - 1000, to: midnight};
  for (const invalid of [null, [], Array(65).fill(query), [{...query, token: 'unexpected'}],
    [{...query, from: start + 1}], [{...query, to: start + 1}]]) {
    assert.throws(() => nextScanAt(invalid, start), {status: 400});
  }
  for (const invalid of [null, -1, NaN, start + 0.5, String(start)]) {
    assert.throws(() => nextScanAt([query], invalid), {status: 400});
  }
  assert.equal(nextScanAt([query], start), start);
  assert.equal(f.calls.length, 0);
  await read([query]);
  f.at += 20_000;
  assert.equal(nextScanAt(Array(64).fill(query), f.at), f.at);
  assert.equal(nextScanAt([query, opened], f.at), start + 40_000);
  assert.equal(nextScanAt([{...query, to: f.at}], f.at), start + 40_000);
  assert.equal(nextScanAt([history], f.at), start + 40_000);
  assert.equal(nextScanAt([opened], start + 600_000), start + 600_000);
  assert.equal(nextScanAt([opened], f.at), start + 40_000);
  assert.equal(f.calls.length, 1);
  f.at = start + 40_000;
  assert.equal(nextScanAt([opened], f.at), f.at);
  assert.equal((await read([opened])).asOf, f.at);
  const later = {...live(c), from: start + 41_000};
  f.at += 1000;
  assert.equal(nextScanAt([query], start + 20_000), start + 40_000);
  assert.equal(nextScanAt([later], f.at), start + 120_000);
  assert.equal(nextScanAt([history], f.at), start + 120_000);
  assert.equal((await read([history])).asOf, start + 40_000);
  assert.deepEqual(f.calls.map(row => [row.at - start, row.to - start]), [[0, 0], [40_000, 40_000], [41_000, 40_000]]);
  assert.equal(nextScanAt([history, opened], start + 119_999), start + 119_999);
  assert.equal(nextScanAt([query], start + 120_000), start + 200_000);
  assert.equal(nextScanAt([later], f.at), start + 200_000);
  assert.equal(f.calls.length, 3);
  await f.source.close();
  assert.throws(() => nextScanAt([query], f.at), {status: 503});
});

test('后续扫描受中间一次尝试约束，首轮到期后仍为在播预留名额', async t => {
  const f = await fixture(t, [], directory);
  const {read, nextScanAt} = f.source;
  for (const elapsed of [0, 100_000, 110_000]) {
    f.at = start + elapsed;
    await read([{...live(a), from: f.at - 1}]);
  }
  const query = [{...live(b), from: f.at + 1}];
  assert.equal(nextScanAt(query, f.at + 1), start + 220_000);
  for (const elapsed of [120_000, 130_000, 140_000, 150_000, 160_000]) {
    f.at = start + elapsed;
    await read([{...live(a), from: f.at - 1}]);
  }
  assert.equal(f.calls.length, 8);
  const next = [{...live(b), from: f.at + 1}];
  for (const elapsed of [160_001, 599_999, 600_000, 619_999, 620_000]) {
    assert.equal(nextScanAt(next, start + elapsed), start + 620_000);
  }
  assert.equal(nextScanAt([live(a)], f.at + 1), f.at + 1);
  assert.equal(f.calls.length, 8);
});

test('北京日切换废弃旧快照并保留配额，默认十分钟数据源仍可直接查询新场', async t => {
  const f = await fixture(t, [payment('next-day', first, a, midnight + 100)], directory);
  const old = {...live(a), from: midnight - 60_000};
  f.at = midnight - 10_000;
  await f.source.read([old]);
  assert.equal(f.source.nextScanAt([old], midnight - 1), midnight - 1);
  assert.equal(f.source.nextScanAt([old], midnight), midnight + 30_000);
  assert.equal(f.source.nextScanAt([live(a)], midnight + 1), midnight + 30_000);
  f.at = midnight + 30_000;
  assert.equal(f.source.nextScanAt([live(a)], f.at), f.at);
  assert.deepEqual((await f.source.read([live(a)])).rows, [{...live(a), count: 1, partial: false}]);
  const legacy = createOrderReads({clock: () => f.at, tokenFile: f.tokenFile, fetchImpl: f.fetchImpl});
  t.after(legacy.close);
  await legacy.handle({queries: [live(a)]});
  f.at++;
  const queries = [{...live(a), from: f.at}];
  assert.equal(legacy.nextScanAt(queries, f.at), f.at);
  assert.equal((await legacy.handle({queries})).asOf, f.at);
  assert.equal(f.calls.length, 4);
});

test('上游拒绝计入尝试，缓存命中仍核实本地凭据，撤权与轮换不清除已使用的配额', async t => {
  const f = await fixture(t, [payment('known', first, a, midnight)], directory);
  const {nextScanAt, read} = f.source;
  const queries = [live(a)];
  f.denied = true;
  await assert.rejects(read(queries), {status: 503});
  assert.equal(nextScanAt(queries, start + 5000), start + 40_000);
  f.denied = false;
  f.at += 40_000;
  assert.equal((await read(queries)).rows[0].count, 1);
  f.at++;
  await chmod(f.tokenFile, 0o644);
  assert.equal(nextScanAt(queries, f.at), f.at);
  await assert.rejects(read(queries), {status: 503});
  assert.equal(nextScanAt(queries, f.at), start + 120_000);
  assert.equal(f.calls.length, 2);
  await chmod(f.tokenFile, 0o600);
  await writeFile(f.tokenFile, 'synthetic-replacement');
  f.at = start + 120_000;
  assert.equal(nextScanAt(queries, f.at), f.at);
  assert.deepEqual((await read(queries)).rows, [{...live(a), count: 1, partial: false}]);
  assert.deepEqual(f.calls.map(row => row.rotated), [false, false, true]);
  assert.equal(nextScanAt([{...live(a), from: f.at + 1}], f.at + 1), start + 200_000);
});

test('自动查询把第 20 秒的新场并到第 40 秒，第 41 秒再开播时等待到第 120 秒', async t => {
  const rooms = [session(1, midnight, null)];
  const events = [payment('a', first, a, midnight), payment('b', second, b, start + 19_900),
    payment('c', 73, c, start + 40_900)];
  const f = await centerFixture(t, rooms, events, true);
  await f.tick(0);
  rooms.push(session(2, start + 19_800, null));
  f.refresh();
  const pending = await f.tick(20_000);
  assert.deepEqual(pending.map(row => [row.roomId, row.orderCount, row.ordersAt, row.partial]),
    [['8002', null, null, true], ['8001', 1, start, false]]);
  assert.deepEqual((await f.tick(39_999)).map(row => row.orderCount), [null, 1]);
  assert.equal(f.batches.length, 1);
  const confirmed = await f.tick(40_000);
  assert.ok(confirmed.every(row => row.ordersAt === start + 40_000 && row.orderCount === 1 && !row.partial));
  rooms.push(session(3, start + 40_800, null));
  f.refresh();
  for (const at of [41_000, 70_000, 119_999]) {
    const rows = await f.tick(at);
    assert.deepEqual(rows.map(row => [row.roomId, row.orderCount, row.ordersAt, row.partial]), [
      ['8003', null, null, true], ['8002', 1, start + 40_000, false], ['8001', 1, start + 40_000, false],
    ]);
  }
  for (let at = 120_000; at <= 600_000; at += 80_000) {
    const rows = await f.tick(at);
    assert.equal(rows.length, 3);
    assert.ok(rows.every(row => row.ordersAt === start + at && row.orderCount === 1 && !row.partial));
  }
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.calls.map(row => row.at - start), [0, 40_000, 120_000, 200_000, 280_000, 360_000, 440_000, 520_000, 600_000]);
});

test('自动查询期间撤回授权停止查询，恢复后按原失败记录限制扫描并清理故障', async t => {
  const rooms = [session(1, midnight, null)];
  const events = [payment('old', first, a, midnight), payment('new', second, b, start + 19_500)];
  const f = await centerFixture(t, rooms, events, true);
  await f.tick(0);
  rooms.push(session(2, start + 19_000, null));
  f.refresh();
  await f.tick(20_000);
  f.denyOrders(true);
  const failed = await f.tick(40_000);
  assert.deepEqual(f.failures, [[40_000, 503]]);
  assert.deepEqual(failed.map(row => [row.orderCount, row.ordersAt, row.partial]), [[null, null, true], [1, start, true]]);
  assert.ok(f.saved().every(row => row.failures === 1 && row.partial));
  f.denyOrders(false);
  assert.deepEqual(await f.tick(55_000), failed);
  const [account] = f.directory.splice(0);
  assert.deepEqual(await f.tick(60_000), []);
  assert.deepEqual(await f.tick(65_000), []);
  assert.deepEqual(await f.tick(100_000), []);
  assert.deepEqual(await f.tick(119_999), []);
  assert.equal(f.batches.length, 2);
  f.directory.push(account);
  const restored = await f.tick(120_000);
  assert.equal(restored.length, 2);
  assert.ok(restored.every(row => row.ordersAt === start + 120_000 && !row.partial && row.orderCount === 1));
  assert.ok(f.saved().every(row => !row.partial && row.failures === 0));
  assert.deepEqual(f.calls.map(row => row.at - start), [0, 40_000, 120_000]);
});

test('自动调度连续半小时频繁换场，每场按独立订单核对，未核实时保留缺数', {timeout: 60_000}, async t => {
  const rooms = [session(1, midnight, null)];
  const events = [payment('continuous', first, a, midnight)];
  const f = await centerFixture(t, rooms, events, true);
  const shows = new Map();
  let nextChange = 5000, current, maximumAge = 0, maxWait = 0, maxCloseWait = 0, duration = 0;
  for (const elapsed of ticks(1_890_000)) {
    duration = elapsed;
    if (elapsed >= nextChange && elapsed < 1_800_000) {
      const time = start + elapsed - 500;
      if (current) Object.assign(current, {status: 'END', endedAt: time});
      const index = shows.size;
      current = {...session(2, time, null), roomId: String(20_000 + index)};
      rooms.push(current);
      const count = 1 + index % 3;
      shows.set(current.roomId, {room: current, count, confirmed: null, closed: null});
      for (let j = 0; j < count; j++) events.push(payment(index + '-' + j, second, '林*青', time + 10 * j));
      events.push({...events.at(-1), id: 'repeat-' + index, product_sn: 'SN00000001-002'});
      f.refresh();
      nextChange = elapsed + 5000 + index * 3221 % 12_800;
    }
    const rows = await f.tick(elapsed);
    assert.equal(rows.length, rooms.length);
    for (const row of rows) {
      if (row.roomId === '8001') {
        assert.equal(row.orderCount, 1);
        assert.equal(row.partial, false);
        assert.ok(row.ordersAt >= start && row.ordersAt <= start + elapsed);
        maximumAge = Math.max(maximumAge, start + elapsed - row.ordersAt);
        continue;
      }
      const show = shows.get(row.roomId);
      assert.equal(row.status, show.room.status);
      assert.equal(row.startedAt, show.room.startedAt);
      assert.equal(row.endedAt, show.room.endedAt);
      if (row.partial) {
        assert.equal(row.orderCount, null);
        assert.equal(row.ordersAt, null);
        assert.equal(row.status === 'END' ? show.closed : show.confirmed, null);
        continue;
      }
      assert.equal(row.orderCount, show.count);
      assert.ok(row.ordersAt <= start + elapsed && row.ordersAt >= (row.endedAt ?? row.startedAt));
      show.confirmed ??= start + elapsed;
      maxWait = Math.max(maxWait, show.confirmed - row.startedAt);
      if (row.status === 'END') {
        show.closed ??= start + elapsed;
        maxCloseWait = Math.max(maxCloseWait, show.closed - row.endedAt);
      } else maximumAge = Math.max(maximumAge, start + elapsed - row.ordersAt);
    }
    if (elapsed >= 1_800_000 && rows.every(row => !row.partial)) break;
  }
  const stats = scanStats(f.calls);
  const peakPeriod = scanStats(f.calls.filter(row => row.at < start + 1_800_000));
  const receipts = [...shows.values()];
  const scans = [...new Set(f.calls.map(row => row.at))];
  const expectedHttp = scans.reduce((total, at) => {
    const size = events.filter(event => Date.parse(event.received_at) < at).length;
    return total + (size <= 100 ? 1 : Math.ceil(size / 100) * 2);
  }, 0);
  const saved = f.saved();
  const total = saved.reduce((sum, row) => sum + row.count, 0);
  t.diagnostic(JSON.stringify({时长毫秒: duration, 新场数: shows.size, 总实单: total, 半小时扫描轮数: peakPeriod.rounds,
    半小时订单请求: peakPeriod.http, 扫描轮数: stats.rounds, 十分钟峰值: stats.peak,
    订单请求含分页复核: stats.http, 最大在播观测年龄毫秒: maximumAge, 开播最长等待毫秒: maxWait,
    下播最长等待毫秒: maxCloseWait, 最长扫描间隔毫秒: stats.maximumGap, 异常: f.failures.length}));
  assert.ok(duration >= 1_800_000 && shows.size > 120);
  assert.equal(total, 1 + receipts.reduce((sum, show) => sum + show.count, 0));
  assert.equal(peakPeriod.rounds, 24);
  assert.deepEqual(f.failures, []);
  assert.equal(stats.peak, 8);
  assert.equal(stats.http, expectedHttp);
  assert.ok(f.calls.every(row => row.from === midnight && row.to === row.at));
  assert.ok(receipts.every(show => show.confirmed && (show.closed || show.room === current)));
  assert.ok(maximumAge <= 90_000 && maxWait <= 90_000 && maxCloseWait <= 90_000 && stats.maximumGap <= 90_000);
  assert.ok(saved.every(row => row.failures === 0 && !row.partial));
});
