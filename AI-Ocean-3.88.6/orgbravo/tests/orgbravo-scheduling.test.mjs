import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as nextTurn, setTimeout as delay} from 'node:timers/promises';
import {createCenter} from '../src/orgbravo/center.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {OceanRateLimitError, readLimit} from '../src/orgbravo/ocean-throttle.mjs';
import {createOrgbravoReadThrottle} from '../src/orgbravo/ocean-transport.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';
import {createServerOrders} from '../src/orgbravo/server-orders.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const start = Date.parse('2026-12-12T10:00:00+08:00');
const midnight = Date.parse('2026-12-13T00:00:00+08:00');
const id = index => String(9300000000000000000n + BigInt(index));
const first = id(0);
const device = 'viewer';
const handles = index => ['host_A', 'host_B', 'rare_' + index % 48];
const sorted = ids => [...ids].sort();

function dataset(count) {
  return Array.from({length: count}, (_, index) => ({
    accountId: id(index), name: '合成户' + index, spendFen: 0, rooms: [], enabled: true,
    awemes: handles(index).map(awemeId => ({awemeId, name: '合成主播' + awemeId})),
  }));
}

function live(row, index) {
  const awemeId = row.awemes[2].awemeId;
  row.rooms = [{accountId: row.accountId, roomId: id(5000 + index), anchorId: id(6000 + index),
    awemeId, startedAt: start, endedAt: null, status: 'LIVING'}];
}

async function fixture(t, rows, roundBudgetMs, controls) {
  const directory = await mkdtemp(join(tmpdir(), 'td-scheduling-'));
  const file = join(directory, 'state.sqlite');
  const state = {at: start, calls: [], failures: new Map(), peak: 0, peakDetails: 0, hold: null, orderCount: 3};
  const accounts = new Map(rows.map(row => [row.accountId, row]));
  const errors = [];
  const firstBatches = Promise.withResolvers();
  let batches = 0, grants = 0;
  let db, center, automatic, operations, active = 0, details = 0;
  const handlers = {
    directory() {
      accounts.clear();
      for (const row of rows) accounts.set(row.accountId, row);
      return rows.map(({accountId, name}) => ({accountId, name}));
    },
    costs: ids => ids.map(key => accounts.get(key)).filter(row => row.spendFen !== null)
      .map(({accountId, spendFen}) => ({accountId, spendFen})),
    awemes: key => accounts.get(key).awemes,
    rooms(key, wanted) {
      const row = accounts.get(key);
      assert.deepEqual(wanted, [...new Set(row.awemes.map(item => item.awemeId))]);
      return row.rooms;
    },
    orders: queries => ({asOf: state.at, partial: false,
      rows: queries.map(query => ({...query, count: state.orderCount, partial: false}))}),
    scan({received_from, received_to, page, page_size}) {
      const from = Date.parse(received_from), to = Date.parse(received_to);
      const items = state.payments.filter(row => from <= Date.parse(row.received_at) && Date.parse(row.received_at) < to)
        .sort((a, b) => b.received_at.localeCompare(a.received_at));
      return {success: true, data: {page, page_size, total: items.length, has_more: false, items}};
    },
    detail(key) {
      const row = accounts.get(key);
      return {partial: row.partial === true, marketing: [], tasks: [], materials: [],
        standard: [{accountId: key, id: key, projectId: key, enabled: row.enabled,
          awemeId: row.awemes[2].awemeId, spendFen: row.detailSpendFen ?? row.spendFen}]};
    },
  };

  const service = createServer(async (request, response) => {
    state.peak = Math.max(state.peak, ++active);
    const kind = request.url.slice(1);
    if (kind === 'detail') state.peakDetails = Math.max(state.peakDetails, ++details);
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const args = kind === 'scan' ? [payload] : payload;
      const key = kind + '/' + (kind === 'costs' ? args[0][0] : args[0]);
      state.calls.push({kind, args, at: state.at});
      const failure = state.failures.get(key) ?? state.failures.get(kind);
      const body = JSON.stringify(failure ?? handlers[kind](...args));
      if (kind === 'costs' && accounts.size > 300 && ++batches <= 4) {
        if (batches === 4) firstBatches.resolve();
        await firstBatches.promise;
      }
      const hold = state.hold;
      if ((hold?.key === key || hold?.key === kind) && hold.except !== key) {
        hold.arrived.resolve();
        await hold.release.promise;
      }
      if (kind === 'rooms' && state.roomGate) await state.roomGate.arrive();
      await delay(1);
      response.writeHead(failure?.status ?? 200, {'Content-Type': 'application/json', ...failure?.headers}).end(body);
    } catch (error) {
      errors.push(error);
      response.writeHead(500).end();
    } finally {
      if (kind === 'detail') details--;
      active--;
    }
  });
  async function close() {
    await operations?.close();
    await center?.close();
    db?.close();
  }
  t.after(async () => {
    firstBatches.resolve();
    state.grants?.resolve();
    state.roomGate?.release.resolve();
    state.hold?.release.resolve();
    try {
      await close();
      await automatic?.close();
    }
    finally {
      service.closeAllConnections();
      await new Promise(resolve => service.close(resolve));
      await rm(directory, {recursive: true, force: true});
    }
    assert.deepEqual(errors, []);
    assert.ok(state.peak <= 4);
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const url = 'http://127.0.0.1:' + service.address().port;
  const request = async (kind, args) => {
    const hold = state.hold;
    if (hold && hold.key === 'send/' + kind + '/' + args[0]) {
      hold.arrived.resolve();
      await hold.release.promise;
    }
    const response = await fetch(url + '/' + kind, {method: 'POST', body: JSON.stringify(args),
      signal: AbortSignal.timeout(8_000)});
    const result = await response.json();
    if (result.apiPath && result.code) {
      const accountId = kind === 'costs' ? null : args[0];
      throw readLimit(result.apiPath, accountId, result.code, Object.fromEntries(response.headers));
    }
    if (result.code && result.kind) {
      throw new OceanRateLimitError(result.kind, result.code, result.retryAfterMs, result.cooldownScope, result.cooldownPath);
    }
    if (!response.ok || result.code) throw Object.assign(new Error('合成读取失败'), result, {statusCode: response.status});
    if (kind === 'awemes' && state.grants && ++grants <= state.grants.size) {
      if (grants === state.grants.size) state.grants.resolve();
      await state.grants.promise;
    }
    return result;
  };
  const read = kind => (...args) => {
    const paced = state.throttle && (kind === 'awemes' || kind === 'rooms');
    const task = paced ? state.throttle.run(oceanPaths[kind], AbortSignal.timeout(8_000), markStart => {
      markStart();
      return request(kind, args);
    }, args[0]) : request(kind, args);
    state.launched?.push({kind, args, at: state.at, task});
    return task;
  };
  const ocean = Object.fromEntries(Object.keys(handlers).map(kind => [kind, read(kind)]));
  function open() {
    db = new DatabaseSync(file);
    const now = () => state.at;
    const orders = state.orderNames || state.ordersEnabled ? read('orders') : null;
    center = createCenter({db, ocean, now, orderNames: state.orderNames, roundBudgetMs,
      managedAccounts: controls ? at => operations.managedAccounts(device, at) : undefined,
      orderAnchorIds: state.orderAnchorIds, orders: automatic?.read ?? orders, nextOrderScanAt: automatic?.nextScanAt});
    if (controls) operations = createOperations({db, now, snapshot: center.snapshot,
      refresh: center.refresh, controlIdsFor: key => key === device ? [...controls] : [], readDetail: ocean.detail,
      write: createLoopbackWriter({appId: orgbravoAppId, socketPath: join(directory, 'unused.sock'),
        port: service.address().port, now})});
  }
  async function enableScans(payments) {
    await close();
    state.payments = payments;
    const tokenFile = join(directory, 'synthetic.token');
    await writeFile(tokenFile, 'local-test-only', {mode: 0o600});
    const source = createServerOrders({tokenFile, now: () => state.at, orderAnchorIds: state.orderAnchorIds,
      fetchImpl: (target, init) => {
        assert.equal(new URL(target).pathname, '/api/example/orders/orgbravo-data/query');
        return fetch(url + '/scan', init);
      }});
    const checks = [], reads = [];
    automatic = {
      close: source.close,
      read(queries) {
        reads.push({at: state.at, queries: structuredClone(queries)});
        return source.read(queries);
      },
      nextScanAt(queries, at) {
        const next = source.nextScanAt(queries, at);
        checks.push({at, next, queries: structuredClone(queries)});
        return next;
      },
    };
    open();
    return {checks, reads, requestTimes: () => state.calls.filter(call => call.kind === 'scan').map(call => call.at - start)};
  }
  open();
  const calls = kind => state.calls.filter(call => call.kind === kind).map(call => call.args);
  return {
    state, calls, enableScans, get center() { return center; }, get db() { return db; },
    get operations() { return operations; },
    ids: kind => calls(kind).map(args => args[0]),
    launches: kind => state.launched.filter(call => call.kind === kind).map(call => call.args[0]),
    groupGrants(size) {
      state.grants = {size, ...Promise.withResolvers()};
    },
    holdRoomsAfter(count) {
      const release = Promise.withResolvers(), arrivals = new Map();
      let received = 0;
      state.roomGate = {
        release,
        arrive() {
          arrivals.get(++received)?.resolve();
          if (received > count) return release.promise;
        },
        until(number) {
          if (received >= number) return Promise.resolve();
          if (!arrivals.has(number)) arrivals.set(number, Promise.withResolvers());
          return arrivals.get(number).promise;
        },
      };
      return state.roomGate;
    },
    view: ids => center.snapshot(device, ids),
    async withPeer(check) {
      const connection = new DatabaseSync(file);
      const peer = createCenter({db: connection, ocean, now: () => state.at});
      try {
        await peer.tick();
        await check(peer);
      } finally {
        await peer.close();
        connection.close();
      }
    },
    async tick(at) { state.at = at; await center.tick(); },
    async restart() { await close(); open(); },
    hold(key) {
      state.hold = {key, arrived: Promise.withResolvers(), release: Promise.withResolvers()};
      return state.hold;
    },
  };
}

async function scanFixture(t, count, times) {
  const rows = dataset(count);
  for (const [i, row] of rows.entries()) {
    row.spendFen = 10 + i;
    row.awemes[2] = {awemeId: 'scan_' + i, name: '合成账号' + i};
    live(row, i);
    Object.assign(row.rooms[0], {startedAt: start - 10_000, reportedSpendFen: 10 + i});
  }
  const f = await fixture(t, rows);
  const ids = rows.map(row => row.accountId);
  f.state.orderNames = Object.fromEntries(rows.map((row, i) => [row.awemes[2].awemeId, '合成扫描' + i]));
  f.state.orderAnchorIds = Object.fromEntries(rows.map((row, i) => [id(9100 + i), '合成扫描' + i]));
  const payments = times.map((offset, i) => ({
    id: 'payment-' + i, source_system: 'orgbravo_crm', product_sn: 'SN00000001-001',
    business_status: 0, external_user_id: 'synthetic-user-' + i, order_no: 'synthetic-order-' + i,
    order_time: new Date(start + offset).toISOString(), received_at: new Date(start + offset + 1).toISOString(),
    order_detail: {operation: {anchorId: id(9100), anchorName: f.state.orderNames.scan_0}},
  }));
  const log = await f.enableScans(payments);
  const room = index => f.view(ids).rooms.find(row => row.roomId === id(5000 + index));
  const receipt = index => {
    const stored = f.db.prepare('SELECT data FROM td_center_account WHERE accountId=?').get(first);
    return JSON.parse(stored.data).rooms.rows.find(row => row.roomId === id(5000 + index)).orders;
  };
  return {f, rows, ids, room, receipt, ...log};
}

test('自动扫描延迟期间切场立即可见，按最新场次合并，撤户后不再使用旧查询，已覆盖窗口及时读取', async t => {
  const {f, rows, ids, room, receipt, checks, reads, requestTimes} = await scanFixture(t, 2, [-5_000, 15_000, 30_000, 31_000]);
  const rotate = (index, elapsed) => {
    const prior = rows[0].rooms.at(-1);
    Object.assign(prior, {status: 'END', endedAt: start + elapsed});
    rows[0].rooms.push({...prior, roomId: id(5000 + index), startedAt: prior.endedAt, status: 'LIVING', endedAt: null});
  };
  await f.center.tick();
  assert.equal(room(0).orderCount, 1);
  assert.equal(room(1).orderCount, 0);
  assert.deepEqual(requestTimes(), [0]);
  assert.equal(checks.length, 1);
  await f.tick(start + 10_000);
  assert.equal(checks.length, 1);
  rotate(2, 10_000);
  await f.tick(start + 20_000);
  assert.equal(checks.at(-1).at, start + 20_000);
  assert.equal(checks.at(-1).next, start + 40_000);
  assert.equal(reads.length, 1);
  assert.equal(room(0).status, 'END');
  assert.equal(room(0).orderCount, null);
  assert.equal(room(2).status, 'LIVING');
  assert.equal(room(2).orderCount, null);
  assert.equal(room(2).ordersAt, null);
  assert.equal(room(2).partial, true);
  assert.equal(receipt(2), null);
  assert.equal(room(1).ordersAt, start);
  assert.equal(f.view(ids).accounts[0].detailAt, start + 20_000);
  rotate(3, 25_000);
  f.center.refresh(device, ids, [first]);
  await f.tick(start + 30_000);
  assert.equal(room(2).status, 'END');
  assert.equal(room(3).ordersAt, null);
  assert.equal(f.view(ids).accounts[0].costAt, start + 30_000);
  await f.tick(start + 39_999);
  assert.deepEqual(requestTimes(), [0]);
  assert.equal(reads.length, 1);
  assert.equal(receipt(3), null);
  assert.equal(checks.at(-1).queries.length, 4);
  assert.equal(checks.at(-1).next, start + 40_000);
  await f.tick(start + 40_000);
  assert.deepEqual(requestTimes(), [0, 40_000]);
  assert.deepEqual([room(0).orderCount, room(1).orderCount, room(2).orderCount, room(3).orderCount], [1, 0, 1, 2]);
  assert.ok(f.view(ids).rooms.every(row => row.ordersAt === start + 40_000));
  rotate(4, 41_000);
  f.center.refresh(device, ids, [first]);
  await f.tick(start + 41_000);
  assert.equal(checks.at(-1).next, start + 120_000);
  assert.equal(room(4).orderCount, null);
  assert.equal(receipt(4), null);
  rows.shift();
  await f.tick(start + 60_000);
  assert.deepEqual(f.view([first]).accounts, []);
  await f.tick(start + 70_000);
  assert.equal(checks.at(-1).next, start + 70_000);
  assert.equal(reads.length, 3);
  assert.equal(room(1).ordersAt, start + 40_000);
  assert.deepEqual(requestTimes(), [0, 40_000]);
  await f.tick(start + 120_000);
  assert.deepEqual(requestTimes(), [0, 40_000, 120_000]);
  assert.equal(room(1).ordersAt, start + 120_000);
  for (const batch of reads.slice(2)) {
    assert.deepEqual(batch.queries, [{name: f.state.orderNames.scan_1, from: start - 10_000, to: null}]);
  }
  assert.deepEqual(reads, checks.filter(row => row.next <= row.at).map(({at, queries}) => ({at, queries})));
});

test('真实订单扫描失败先依原退避重试，扫描窗口未到不追加失败或改写回执', async t => {
  const {f, room, receipt, checks, reads, requestTimes} = await scanFixture(t, 1, [-3_000]);
  f.state.failures.set('scan', {status: 503});
  await f.center.tick();
  if (!receipt(0)) await f.center.tick();
  const failed = receipt(0);
  assert.equal(failed.failures, 1);
  assert.equal(failed.retryAt, start + 5_000);
  assert.equal(failed.asOf, null);
  assert.equal(room(0).orderCount, null);
  f.state.failures.clear();
  await f.tick(start + 4_999);
  assert.equal(checks.length, 1);
  for (const elapsed of [5_000, 20_000, 39_999]) {
    await f.tick(start + elapsed);
    assert.equal(checks.at(-1).at, start + elapsed);
    assert.equal(checks.at(-1).next, start + 40_000);
    assert.equal(reads.length, 1);
    assert.deepEqual(requestTimes(), [0, 0, 0]);
    assert.deepEqual(receipt(0), failed);
    assert.equal(room(0).ordersAt, null);
    assert.equal(f.center.health().throttled, false);
  }
  await f.tick(start + 40_000);
  assert.deepEqual(reads.map(row => row.at - start), [0, 40_000]);
  assert.deepEqual(requestTimes(), [0, 0, 0, 40_000]);
  assert.equal(room(0).orderCount, 1);
  assert.equal(room(0).ordersAt, start + 40_000);
  assert.equal(receipt(0).failures, 0);
});

test('65 个在播订单窗口只检查待查的两批，第二批复用已覆盖快照，不产生额外扫描', async t => {
  const {f, ids, checks, reads, requestTimes} = await scanFixture(t, 65, []);
  for (let i = 0; i < 20; i++) await f.center.tick();
  assert.deepEqual(checks.map(check => check.queries.length), [64, 1]);
  assert.deepEqual(reads, checks.map(({at, queries}) => ({at, queries})));
  assert.ok(checks.every(check => check.at === start && check.next === start));
  assert.deepEqual(requestTimes(), [0]);
  const rooms = f.view(ids).rooms;
  assert.equal(rooms.length, 65);
  assert.ok(rooms.every(row => row.orderCount === 0 && row.ordersAt === start));
});

test('在播与下播订单跨重启按本场姓名和完整编号复用，配置重排和其他主播更改不影响本场', async t => {
  const rows = dataset(2);
  const ids = rows.map(row => row.accountId);
  for (const [i, row] of rows.entries()) live(row, i);
  Object.assign(rows[1].rooms[0], {status: 'END', startedAt: start - 90_000, endedAt: start - 10_000});
  const f = await fixture(t, rows);
  const a = '合成业务甲', b = '合成业务乙', renamed = '合成业务丙';
  const anchor = id(9100), original = id(9101), replacement = id(9102);
  const session = index => f.view(ids).rooms.find(room => room.roomId === id(5000 + index));
  const reopen = async elapsed => {
    await f.restart();
    await f.tick(start + elapsed);
  };
  f.state.orderNames = {rare_0: a, rare_1: b, other: '合成无关甲'};
  f.state.orderAnchorIds = {[anchor]: a, [original]: b, [id(9103)]: '合成无关甲'};
  await reopen(0);
  assert.equal(f.calls('orders').length, 1);
  assert.equal(f.calls('orders')[0][0].length, 2);
  assert.equal(session(0).orderCount, 3);
  assert.equal(session(1).orderCount, 3);
  f.state.orderNames = {other: '合成无关乙', rare_1: b, rare_0: a};
  f.state.orderAnchorIds = {[id(9104)]: '合成无关乙', [original]: b, [anchor]: a};
  f.state.orderCount = 7;
  await reopen(1_000);
  assert.equal(f.calls('orders').length, 1);
  assert.equal(session(0).ordersAt, start);
  assert.equal(session(1).ordersAt, start);
  f.state.orderAnchorIds = {[anchor]: a, [replacement]: b};
  const blocked = f.hold('orders');
  const changing = reopen(2_000);
  assert.equal(await Promise.race([blocked.arrived.promise.then(() => true), changing.then(() => false)]), true);
  assert.equal(session(1).orderCount, null);
  assert.equal(session(1).ordersAt, null);
  assert.equal(session(1).partial, true);
  assert.equal(session(0).orderCount, 3);
  blocked.release.resolve();
  await changing;
  assert.equal(f.calls('orders').length, 2);
  assert.deepEqual(f.calls('orders')[1][0], [{name: b, from: start - 90_000, to: start - 10_000}]);
  assert.equal(session(1).orderCount, 7);
  assert.equal(session(1).ordersAt, start + 2_000);
  f.state.orderNames = {rare_0: renamed, rare_1: b};
  f.state.orderAnchorIds = {[anchor]: renamed, [replacement]: b};
  f.state.failures.set('orders', {status: 503});
  await reopen(3_000);
  assert.equal(f.calls('orders').length, 3);
  assert.deepEqual(f.calls('orders')[2][0], [{name: renamed, from: start, to: null}]);
  assert.equal(session(0).orderCount, null);
  assert.equal(session(0).ordersAt, null);
  assert.equal(session(1).orderCount, 7);
  f.state.failures.clear();
  f.state.orderCount = 12;
  await reopen(7_999);
  assert.equal(f.calls('orders').length, 3);
  await f.tick(start + 8_000);
  assert.equal(session(0).orderCount, 12);
  assert.equal(session(1).orderCount, 7);
  const output = JSON.stringify(f.view(ids));
  const cache = JSON.stringify(f.db.prepare('SELECT data FROM td_center_account').all());
  assert.ok(!/[a-f0-9]{64}|orderBinding|orderAnchorIds/u.test(output));
  for (const value of [a, b, renamed, anchor, original, replacement]) {
    assert.equal(output.includes(value), false);
    assert.equal(cache.includes(value), false);
  }
});

test('默认主播名称、显式空名册、按名查询和启用编号后无匹配分别核对，禁止套用其他模式的订单', async t => {
  const rows = dataset(1);
  live(rows[0], 0);
  const name = rows[0].awemes[2].name;
  const f = await fixture(t, rows);
  f.state.ordersEnabled = true;
  async function check(elapsed, count, calls) {
    await f.restart();
    await f.tick(start + elapsed);
    assert.equal(f.calls('orders').length, calls);
    assert.equal(f.view([first]).rooms[0].orderCount, count);
  }
  await check(0, 3, 1);
  f.state.orderNames = {};
  await check(1_000, null, 1);
  f.state.orderNames = {rare_0: name, other: '合成其他'};
  f.state.orderCount = 4;
  await check(2_000, 4, 2);
  f.state.orderAnchorIds = {[id(9200)]: '合成其他'};
  f.state.failures.set('orders', {status: 503});
  await check(3_000, null, 3);
  f.state.failures.clear();
  f.state.orderAnchorIds = {[id(9201)]: name};
  f.state.orderCount = 6;
  await check(4_000, 6, 4);
  f.state.orderAnchorIds = undefined;
  f.state.orderCount = 8;
  await check(5_000, 8, 5);
  for (const [queries] of f.calls('orders')) assert.deepEqual(queries, [{name, from: start, to: null}]);
});

test('同场覆盖户数不变但授权户集合改变后重查订单，部分可见设备始终不展示整场订单', async t => {
  const rows = dataset(3);
  const ids = rows.map(row => row.accountId);
  for (const row of rows) row.awemes[2] = {...rows[0].awemes[2]};
  live(rows[0], 0);
  live(rows[1], 0);
  const f = await fixture(t, rows);
  f.state.orderNames = {rare_0: '合成名册'};
  await f.restart();
  await f.center.tick();
  assert.equal(f.view(ids).rooms[0].orderCount, 3);
  assert.equal(f.view([first]).rooms[0].orderCount, null);
  rows[1].rooms = [];
  live(rows[2], 0);
  f.center.refresh(device, ids, ids.slice(1));
  f.state.failures.set('orders', {status: 503});
  await f.tick(start + 1_000);
  assert.deepEqual(f.view(ids).rooms[0].accountIds, [first, id(2)]);
  assert.equal(f.view(ids).rooms[0].orderCount, null);
  assert.equal(f.calls('orders').length, 2);
  f.state.failures.clear();
  f.state.orderCount = 11;
  await f.tick(start + 6_000);
  assert.equal(f.view([first, id(2)]).rooms[0].orderCount, 11);
  assert.equal(f.view([first, id(1)]).rooms[0].orderCount, null);
});

test('场次清空后同一房间重新出现且平台主播编号改变，拒绝旧主播在途实单', {timeout: 10_000}, async t => {
  const rows = dataset(1);
  live(rows[0], 0);
  const f = await fixture(t, rows);
  f.state.orderNames = {rare_0: '合成名册'};
  f.state.orderAnchorIds = {[id(9300)]: '合成名册'};
  await f.restart();
  const blocked = f.hold('orders');
  await f.center.tick();
  assert.equal(f.calls('orders').length, 1);
  rows[0].rooms = [];
  f.center.refresh(device, [first], [first]);
  await f.tick(start + 1_000);
  assert.deepEqual(f.view([first]).rooms, []);
  live(rows[0], 0);
  rows[0].rooms[0].anchorId = id(6001);
  f.center.refresh(device, [first], [first]);
  await f.tick(start + 2_000);
  assert.equal(f.view([first]).rooms[0].anchorId, id(6001));
  const settle = f.tick(start + 3_000);
  blocked.release.resolve();
  await settle;
  assert.equal(f.calls('orders').length, 1);
  assert.equal(f.view([first]).rooms[0].orderCount, null);
  assert.equal(f.view([first]).rooms[0].ordersAt, null);
  const data = JSON.parse(f.db.prepare('SELECT data FROM td_center_account WHERE accountId=?').get(first).data);
  assert.equal(data.rooms.rows[0].orders, null);
  f.state.orderCount = 9;
  await f.tick(start + 4_000);
  assert.equal(f.calls('orders').length, 2);
  assert.deepEqual(f.calls('orders')[0], f.calls('orders')[1]);
  assert.equal(f.view([first]).rooms[0].orderCount, 9);
});

function missingCost(row, queriedAt) {
  assert.equal(row.costFen, null);
  assert.equal(row.costAt, null);
  assert.equal(row.stale, true);
  assert.equal(Object.hasOwn(row, 'costQueriedAt'), queriedAt !== null);
  if (queriedAt !== null) assert.equal(row.costQueriedAt, queriedAt);
}

test('304 户日报四批只返回 4 户金额，缺行仅展示本户查询时刻，场次零分不补日报', async t => {
  const rows = dataset(304);
  const ids = rows.map(row => row.accountId);
  for (const [i, row] of rows.entries()) row.spendFen = i < 300 ? null : 100 + i;
  live(rows[0], 0);
  rows[0].rooms[0].reportedSpendFen = 0;
  const f = await fixture(t, rows);
  await f.center.tick();
  assert.deepEqual(f.ids('costs').map(batch => batch.length).sort((a, b) => b - a), [100, 100, 100, 4]);
  assert.deepEqual(sorted(f.ids('costs').flat()), ids);
  const marker = f.state.calls.length;
  for (const scope of [undefined, 'summary', first]) {
    const view = f.center.snapshot(device, ids, scope);
    assert.equal(view.health.directory.accounts, 304);
    assert.equal(view.health.directory.costs, 4);
    assert.equal(view.accounts.length, 304);
    for (const row of view.accounts.slice(0, 300)) {
      missingCost(row, start);
      assert.ok(row.costQueriedAt <= view.asOf);
    }
    for (const [i, row] of view.accounts.slice(300).entries()) {
      assert.equal(row.costFen, 400 + i);
      assert.equal(row.costAt, start);
      assert.equal(Object.hasOwn(row, 'costQueriedAt'), false);
    }
  }
  const single = f.center.snapshot('limited', [first], 'summary');
  assert.equal(single.rooms[0].sessionSpendFen, 0);
  assert.deepEqual(single.rooms[0].accountIds, [first]);
  assert.deepEqual(single.accounts.map(row => row.accountId), [first]);
  assert.equal(single.health.directory.costs, 0);
  missingCost(single.accounts[0], start);
  assert.throws(() => f.center.snapshot('limited', [first], id(300)), {status: 403});
  assert.equal(f.state.calls.length, marker);
  f.center.refresh(device, ids, [id(299)]);
  await f.tick(start + 1_000);
  assert.deepEqual(f.ids('costs').at(-1), [id(299)]);
  const limited = f.center.snapshot('limited', [id(298)], 'summary');
  assert.equal(limited.asOf, start);
  missingCost(limited.accounts[0], start);
  assert.doesNotMatch(JSON.stringify(limited), new RegExp([id(299), id(300)].join('|')));
  missingCost(f.view([id(299)]).accounts[0], start + 1_000);
});

test('日报明确零分、无效金额、首次缺行和正额后缺行分别处理，缺行不写消费点', async t => {
  const rows = dataset(6);
  const ids = rows.map(row => row.accountId);
  const values = [null, 0, 432, undefined, -1, '23'];
  for (const [i, row] of rows.entries()) row.spendFen = values[i];
  const f = await fixture(t, rows);
  const blocked = f.hold('costs/' + first);
  const pending = f.center.tick();
  await blocked.arrived.promise;
  for (const row of f.view(ids).accounts) missingCost(row, null);
  blocked.release.resolve();
  await pending;
  const initial = f.view(ids);
  assert.equal(initial.health.directory.costs, 2);
  missingCost(initial.accounts[0], start);
  for (const i of [1, 2]) {
    assert.equal(initial.accounts[i].costFen, values[i]);
    assert.equal(initial.accounts[i].costAt, start);
    assert.equal(Object.hasOwn(initial.accounts[i], 'costQueriedAt'), false);
  }
  for (const row of initial.accounts.slice(3)) missingCost(row, null);
  rows[2].spendFen = null;
  await f.tick(start + 30_000);
  const current = f.view([first, id(2)]);
  assert.equal(current.health.directory.costs, 0);
  for (const row of current.accounts) missingCost(row, start + 30_000);
  assert.equal(current.asOf, start + 30_000);
  assert.equal(f.view([first]).asOf, start + 30_000);
  const points = accountId => f.db.prepare("SELECT at,lastAt,fen FROM td_center_point WHERE accountId=? AND scope='' ORDER BY at").all(accountId);
  assert.deepEqual(points(first), []);
  assert.deepEqual(points(id(2)).map(row => ({...row})), [{at: start, lastAt: start, fen: 432}]);
  await f.restart();
  await f.tick(start + 31_000);
  missingCost(f.view([id(2)]).accounts[0], start + 30_000);
  rows[2].spendFen = 0;
  await f.tick(start + 60_000);
  const [zero, recovered] = f.view([id(1), id(2)]).accounts;
  assert.equal(zero.costFen, 0);
  assert.equal(zero.costAt, start + 60_000);
  assert.equal(Object.hasOwn(zero, 'costQueriedAt'), false);
  assert.equal(recovered.costFen, 432);
  assert.equal(recovered.costAt, start + 60_000);
  assert.equal(Object.hasOwn(recovered, 'costQueriedAt'), false);
  assert.deepEqual(points(id(2)).map(row => ({...row})), [{at: start, lastAt: start + 60_000, fen: 432}]);
  rows[2].spendFen = 450;
  await f.tick(start + 90_000);
  assert.equal(f.view([id(2)]).accounts[0].costFen, 450);
});

test('过期、读取失败、退避中、跨日均不输出日报查询时间，恢复后只发布新回执时间', async t => {
  const rows = dataset(1);
  rows[0].spendFen = null;
  const f = await fixture(t, rows);
  const current = () => f.view([first]).accounts[0];
  await f.center.tick();
  missingCost(current(), start);
  f.state.failures.set('costs', {status: 503});
  const blocked = f.hold('costs/' + first);
  const collecting = f.tick(start + 299_999);
  await blocked.arrived.promise;
  missingCost(current(), start);
  f.state.at = start + 300_000;
  missingCost(current(), null);
  blocked.release.resolve();
  await collecting;
  missingCost(current(), null);
  f.state.failures.clear();
  await f.tick(start + 305_000);
  missingCost(current(), start + 305_000);
  f.state.failures.set('costs', {status: 503});
  await f.tick(start + 335_000);
  missingCost(current(), null);
  f.state.failures.clear();
  await f.restart();
  await f.tick(start + 339_999);
  missingCost(current(), null);
  await f.tick(start + 340_000);
  missingCost(current(), start + 340_000);
  await f.tick(midnight - 1_000);
  missingCost(current(), midnight - 1_000);
  f.state.at = midnight;
  missingCost(current(), null);
  await f.center.tick();
  missingCost(current(), midnight);
  assert.equal(f.view([first]).asOf, midnight);
});

test('日报接口或全局正在退避时隐藏无记录标记，其他类别单独退避不改变有效日报判断', async t => {
  const rows = dataset(2);
  rows[0].spendFen = null;
  const f = await fixture(t, rows);
  const current = () => f.view([first]).accounts[0];
  await f.center.tick();
  f.state.failures.set('detail', {apiPath: oceanPaths.standard, code: 40100});
  f.center.invalidate({accountId: id(1)});
  await f.tick(start + 1_000);
  missingCost(current(), start);
  f.state.failures.clear();
  f.state.failures.set('costs', {apiPath: oceanPaths.costs, code: 40110});
  f.center.refresh(device, [id(1)], [id(1)]);
  await f.tick(start + 2_000);
  assert.deepEqual(f.ids('costs').at(-1), [id(1)]);
  missingCost(current(), null);
  f.state.failures.clear();
  await f.tick(start + 32_000);
  missingCost(current(), start + 32_000);
  f.state.failures.set('detail', {status: 429});
  f.center.invalidate({accountId: id(1)});
  await f.tick(start + 33_000);
  assert.equal(f.center.health().throttled, true);
  missingCost(current(), null);
});

test('连续设备快照隔离广告户、抖音号、明细、场次和关注，刷新与撤权实时生效', async t => {
  const rows = dataset(2), ids = rows.map(row => row.accountId);
  for (const [index, row] of rows.entries()) {
    row.awemes[2] = {...rows[0].awemes[2]};
    row.spendFen = 100 + index;
    live(row, 0);
    row.rooms[0].reportedSpendFen = row.spendFen;
  }
  const f = await fixture(t, rows);
  f.state.ordersEnabled = true;
  await f.restart();
  await f.center.tick();
  f.center.watch(device, ids, [first]);
  await f.center.tick();
  const calls = f.state.calls.length;
  const view = f.view(ids), expected = structuredClone(view);
  assert.equal(view.rooms[0].orderCount, 3);
  assert.equal(view.rooms[0].sessionSpendFen, 201);
  view.accounts[0].name = '改动户名';
  view.accounts[0].awemes[2].name = '改动主播名';
  view.accounts[0].awemes.length = 0;
  view.accounts[1].awemes[2].awemeId = 'changed';
  view.accounts[1].detail.standard[0].enabled = false;
  view.rooms[0].name = '改动场次';
  view.rooms[0].accountIds.length = 0;
  view.rooms[0].spendByAccount[1].fen = 0;
  view.watch.length = 0;
  view.health.directory.accounts = 0;
  assert.deepEqual(f.view(ids), expected);
  const other = f.center.snapshot('other', [id(1)]);
  assert.deepEqual(other.accounts, [expected.accounts[1]]);
  assert.deepEqual(other.watch, []);
  assert.deepEqual(other.rooms[0].accountIds, [id(1)]);
  assert.deepEqual(other.rooms[0].spendByAccount, [expected.rooms[0].spendByAccount[1]]);
  assert.equal(other.rooms[0].orderCount, null);
  assert.equal(f.state.calls.length, calls);
  f.center.refresh(device, ids, [id(1)]);
  assert.equal(f.view(ids).accounts[1].stale, true);
  rows[1].enabled = false;
  await f.tick(start + 1_000);
  assert.equal(f.view(ids).accounts[1].detail.standard[0].enabled, false);
  rows.shift();
  await f.tick(start + 60_000);
  assert.deepEqual(f.view([first]).accounts, []);
  assert.deepEqual(f.view(ids).watch, []);
  assert.deepEqual(f.view(ids).rooms[0].accountIds, [id(1)]);
});

test('另一连接只更新订阅和待查标记时，本轮识别新请求，在途明细不清除后续刷新', {timeout: 10_000}, async t => {
  const rows = dataset(2), ids = rows.map(row => row.accountId);
  rows[0].spendFen = 150;
  live(rows[0], 0);
  const f = await fixture(t, rows);
  await f.center.tick();
  await f.withPeer(async peer => {
    const initial = f.view(ids);
    assert.deepEqual(initial.watch, []);
    assert.equal(initial.accounts[0].detail.standard[0].enabled, true);
    f.state.calls.length = 0;
    peer.watch(device, ids, [id(1)]);
    peer.invalidate({accountId: first});
    const block = f.hold('detail/' + first);
    const pending = f.tick(start + 1_000);
    try {
      await block.arrived.promise;
      rows[0].enabled = false;
      rows[0].spendFen = 380;
      peer.refresh(device, ids, [first]);
    } finally {
      block.release.resolve();
    }
    await pending;
    const active = f.view(ids);
    assert.deepEqual(active.watch, [id(1)]);
    assert.deepEqual(sorted(f.ids('detail')), ids);
    assert.deepEqual(f.ids('costs'), []);
    assert.equal(active.accounts[0].stale, true);
    assert.equal(active.accounts[0].detail.standard[0].enabled, true);
    assert.equal(active.health.directory.pending, 1);
    await f.tick(start + 2_000);
    const refreshed = f.view(ids);
    assert.equal(refreshed.accounts[0].costFen, 380);
    assert.equal(refreshed.accounts[0].detail.standard[0].enabled, false);
    assert.equal(refreshed.accounts[0].stale, false);
    assert.equal(refreshed.health.directory.pending, 0);
    assert.deepEqual(f.ids('costs'), [[first]]);
    assert.deepEqual(f.ids('rooms'), [first]);
    assert.deepEqual(sorted(f.ids('detail')), [first, first, id(1)]);
    assert.equal(initial.accounts[0].costFen, 150);
    assert.equal(initial.accounts[0].detail.standard[0].enabled, true);
    assert.deepEqual(initial.watch, []);
  });
});

test('订单预选读取其他连接的新场次，回包时同名同期开播的房间已替换则拒绝旧实单', {timeout: 10_000}, async t => {
  const rows = dataset(1);
  rows[0].spendFen = 100;
  live(rows[0], 0);
  const f = await fixture(t, rows);
  f.state.ordersEnabled = true;
  await f.restart();
  await f.center.tick();
  await f.withPeer(async peer => {
    const view = () => f.view([first]);
    async function changeRoom(index, offset) {
      f.state.at = start + offset;
      live(rows[0], index);
      rows[0].rooms[0].startedAt = start + 1_000;
      rows[0].spendFen += 100;
      peer.refresh(device, [first], [first]);
      await peer.tick();
    }
    const previous = view();
    assert.equal(previous.rooms[0].orderCount, 3);
    await changeRoom(1, 1_000);
    f.state.orderCount = 7;
    const block = f.hold('orders');
    const pending = f.center.tick();
    try {
      await block.arrived.promise;
      const inFlight = view();
      assert.equal(inFlight.rooms[0].roomId, id(5001));
      assert.equal(inFlight.rooms[0].orderCount, null);
      await changeRoom(2, 2_000);
    } finally {
      block.release.resolve();
    }
    await pending;
    const changed = view();
    assert.equal(changed.rooms[0].roomId, id(5002));
    assert.equal(changed.rooms[0].orderCount, null);
    assert.equal(changed.accounts[0].costFen, 300);
    assert.equal(changed.accounts[0].detail.standard[0].spendFen, 300);
    assert.equal(f.calls('orders').length, 2);
    f.state.at = start + 1_999;
    assert.deepEqual(view().rooms, []);
    f.state.at = start + 2_000;
    assert.deepEqual(view(), changed);
    f.state.orderCount = 11;
    await f.tick(start + 3_000);
    assert.equal(f.calls('orders').length, 3);
    assert.deepEqual(f.calls('orders')[1], f.calls('orders')[2]);
    assert.equal(view().rooms[0].orderCount, 11);
    assert.equal(previous.rooms[0].roomId, id(5000));
    assert.equal(previous.rooms[0].orderCount, 3);
  });
});

test('304 户冷启动优先取末尾消耗户，关注和 SPI 跨重启，按抖音号错峰复查空闲户', {timeout: 20_000}, async t => {
  const rows = dataset(304);
  const all = rows.map(row => row.accountId);
  const paying = all.slice(-4);
  for (let i = 300; i < rows.length; i++) {
    rows[i].spendFen = 100 + i;
    live(rows[i], i);
  }
  rows[0].spendFen = null;
  rows[0].awemes.push({...rows[0].awemes[0]});
  const f = await fixture(t, rows);
  await f.center.tick();
  assert.deepEqual(f.ids('costs').map(ids => ids.length).sort((a, b) => a - b), [4, 100, 100, 100]);
  assert.deepEqual(sorted(f.ids('costs').flat()), all);
  assert.deepEqual(sorted(f.ids('awemes').slice(0, 4)), paying);
  assert.deepEqual(sorted(f.ids('rooms').slice(0, 4)), paying);
  assert.deepEqual(sorted(f.ids('detail')), paying);
  const initial = f.view(all);
  assert.deepEqual(sorted(initial.rooms.flatMap(room => room.accountIds)), paying);
  assert.ok(initial.accounts.slice(-4).every(row => !row.stale && row.detail.standard[0].id === row.accountId));
  assert.equal(initial.accounts[0].costFen, null);
  assert.equal(initial.accounts[0].costAt, null);
  assert.equal(initial.health.directory.costs, 303);
  assert.equal(initial.health.directory.accounts, 304);
  assert.deepEqual(f.view([first]).health.directory,
    {accounts: 1, costs: 0, awemes: 1, rooms: 1, details: 0, retrying: 0, pending: 0});
  assert.equal(f.state.peak, 4);
  const watched = id(298), notified = id(299);
  f.center.watch(device, all, [watched]);
  for (let i = 0; i < 10; i++) f.center.invalidate({accountId: notified});
  await f.restart();
  await f.center.tick();
  assert.deepEqual(f.view(all).watch, [watched]);
  for (const kind of ['awemes', 'rooms', 'detail']) {
    for (const key of [...paying, watched, notified]) assert.equal(f.ids(kind).filter(id => id === key).length, 1);
  }
  for (let i = 0; i < 76; i++) await f.center.tick();
  assert.deepEqual(sorted(f.ids('rooms')), all);
  assert.deepEqual(sorted(f.ids('awemes')), all);
  assert.deepEqual(sorted(f.ids('detail')), sorted([...paying, watched, notified]));
  const idle = f.center.snapshot('separate', [id(12)]);
  assert.equal(idle.accounts[0].awemes[2].awemeId, rows[300].awemes[2].awemeId);
  assert.deepEqual(idle.rooms, []);
  assert.equal(idle.accounts[0].costFen, 0);
  f.state.calls.length = 0;
  await f.tick(start + 31_000);
  assert.deepEqual(sorted(f.ids('costs').flat()), all);
  assert.deepEqual(sorted(f.ids('rooms')), sorted([...paying, watched]));
  assert.deepEqual(sorted(f.ids('detail')), sorted([...paying, watched]));
  await f.restart();
  f.state.calls.length = 0;
  await f.tick(start + 180_000);
  for (let i = 0; i < 18; i++) await f.center.tick();
  const probes = f.calls('rooms');
  assert.equal(new Set(probes.flatMap(([, handles]) => handles)).size, 50);
  assert.ok(probes.length < 75);
  assert.equal(new Set(f.ids('rooms')).size, probes.length);
  assert.equal(f.ids('awemes').length, 0);
  assert.deepEqual(sorted(f.ids('detail')), sorted([...paying, watched]));
  assert.deepEqual(f.center.snapshot('separate', [id(12)]).rooms, []);
  t.diagnostic(JSON.stringify({广告户: all.length, 抖音号: 50, 首轮在播户: initial.rooms.length,
    三分钟场次复查户: probes.length, 峰值并发: f.state.peak}));
});

for (const [size, authorizations, rooms] of [[304, 8, 4], [560, 8, 4], [561, 9, 4], [640, 10, 4], [641, 10, 5], [2600, 32, 16]]) {
  test(size + ' 户目录按容量分配空闲查询，保留消耗优先、批量上限和并发上限', async t => {
    const rows = dataset(size);
    const paying = rows.slice(-4);
    for (const [i, row] of paying.entries()) {
      row.spendFen = 100 + i;
      live(row, i);
    }
    const active = paying.map(row => row.accountId);
    const f = await fixture(t, rows, 5_000);
    f.state.launched = [];
    f.groupGrants(4);
    await f.center.tick();
    assert.equal(f.state.peak, 4);
    assert.equal(f.ids('costs').length, Math.ceil(size / 100));
    assert.ok(f.ids('costs').every(batch => batch.length <= 100));
    assert.deepEqual(sorted(f.ids('costs').flat()), rows.map(row => row.accountId));
    assert.deepEqual(sorted(f.ids('detail')), active);
    for (const [kind, limit] of [['awemes', authorizations], ['rooms', rooms]]) {
      const checked = f.ids(kind);
      assert.equal(checked.length, limit + active.length);
      assert.equal(new Set(checked).size, checked.length);
      assert.deepEqual(sorted(checked.slice(0, 4)), active);
      const launched = f.launches(kind);
      assert.deepEqual(sorted(launched.slice(0, 4)), active);
      assert.deepEqual(sorted(launched), sorted(checked));
    }
  });
}

async function delayedStartup(t, key) {
  const rows = dataset(304);
  const active = rows.slice(-4);
  for (const [i, row] of active.entries()) {
    row.spendFen = 100 + i;
    live(row, i);
  }
  const f = await fixture(t, rows, 5_000);
  f.state.launched = [];
  const held = f.hold(key + id(302));
  const gate = f.holdRoomsAfter(2);
  f.groupGrants(key === 'send/rooms/' ? 4 : 3);
  const pending = f.center.tick();
  const paying = active.map(row => row.accountId);
  const wait = number => Promise.race([Promise.all([held.arrived.promise, gate.until(number)]), pending]);
  async function finish() {
    held.release.resolve();
    gate.release.resolve();
    await pending;
    assert.equal(f.state.peak, 4);
    assert.ok(f.state.peakDetails <= 2);
    assert.equal(f.ids('costs').length, 4);
    assert.deepEqual(sorted(f.ids('costs').flat()), rows.map(row => row.accountId));
    assert.deepEqual(sorted(f.ids('detail')), paying);
    for (const [kind, count] of [['awemes', 12], ['rooms', 8], ['detail', 4]]) {
      const launched = f.launches(kind);
      assert.equal(launched.length, count);
      assert.equal(new Set(launched).size, count);
      assert.deepEqual(sorted(launched), sorted(f.ids(kind)));
      assert.deepEqual(sorted(launched.filter(accountId => paying.includes(accountId))), paying);
    }
  }
  return {f, paying, held, wait, finish};
}

for (const key of ['awemes/', 'send/awemes/']) {
  test('304 户主投授权' + (key === 'awemes/' ? '回包' : '发送') + '延迟时其他户继续查场次，就绪后主投户优先', {
    timeout: 10_000,
  }, async t => {
    const {f, paying, held, wait, finish} = await delayedStartup(t, key);
    try {
      await wait(5);
      assert.deepEqual(sorted(f.launches('awemes').slice(0, 4)), paying);
      assert.equal(f.ids('awemes').includes(id(302)), key === 'awemes/');
      const started = f.launches('rooms');
      assert.equal(started.length, 5);
      assert.deepEqual(sorted(started), sorted(f.ids('rooms')));
      assert.deepEqual(sorted(started.slice(0, 3)), [id(300), id(301), id(303)]);
      assert.ok(started.slice(3).every(accountId => !paying.includes(accountId)));
      held.release.resolve();
      await wait(6);
      assert.equal(f.launches('rooms')[5], id(302));
      assert.equal(f.ids('rooms')[5], id(302));
      const waiting = f.view(f.ids('awemes')).accounts.filter(row =>
        !paying.includes(row.accountId) && row.awemes.length && !started.includes(row.accountId));
      assert.ok(waiting.length > 0);
    } finally {
      await finish();
    }
  });
}

test('304 户主投场次发送延迟时前四次发起均为主投，服务端先收到已就绪的其他户', {
  timeout: 10_000,
}, async t => {
  const {f, paying, wait, finish} = await delayedStartup(t, 'send/rooms/');
  try {
    await wait(4);
    assert.deepEqual(sorted(f.launches('awemes').slice(0, 4)), paying);
    assert.deepEqual(sorted(f.launches('rooms').slice(0, 4)), paying);
    assert.equal(f.ids('rooms').includes(id(302)), false);
    assert.ok(f.ids('rooms').slice(0, 4).some(accountId => !paying.includes(accountId)));
  } finally {
    await finish();
  }
});

test('2000 户中一笔场次请求跨轮送达，配额按启动轮次核算', {timeout: 10_000}, async t => {
  const rows = dataset(2000);
  const f = await fixture(t, rows);
  f.state.launched = [];
  const hold = f.hold('send/rooms/' + first);
  const pending = f.center.tick();
  await hold.arrived.promise;
  await pending;
  const second = f.tick(start + 1_000);
  hold.release.resolve();
  await second;
  const numbers = (calls, kind) => [start, start + 1_000].map(at =>
    calls.filter(call => call.kind === kind && call.at === at).length);
  const launched = numbers(f.state.launched, 'rooms'), received = numbers(f.state.calls, 'rooms');
  t.diagnostic(JSON.stringify({场次启动: launched, 场次到达: received, 授权启动: numbers(f.state.launched, 'awemes'),
    授权到达: numbers(f.state.calls, 'awemes'), 峰值并发: f.state.peak}));
  assert.deepEqual(launched, [13, 13]);
  assert.deepEqual(received, [12, 14]);
  assert.deepEqual(numbers(f.state.launched, 'awemes'), [29, 29]);
  assert.equal(new Set(f.ids('rooms')).size, 26);
  assert.deepEqual(sorted(f.ids('rooms')), sorted(f.state.launched.filter(row => row.kind === 'rooms').map(row => row.args[0])));
});

test('2000 户共享两个通用号，100 个主投户位于队尾，空闲场次和授权持续补齐且不重复读取', {
  timeout: 120_000,
}, async t => {
  const rows = dataset(2000);
  const paying = rows.slice(-100);
  for (const [i, row] of paying.entries()) {
    row.spendFen = 100 + i;
    row.awemes[2] = {awemeId: 'active_' + i, name: '合成在播' + i};
    live(row, i);
    row.rooms[0].reportedSpendFen = row.spendFen;
  }
  const active = new Set(paying.map(row => row.accountId));
  const f = await fixture(t, rows);
  f.state.orderNames = Object.fromEntries(paying.map(row => [row.awemes[2].awemeId, row.awemes[2].name]));
  await f.restart();
  const observed = {awemes: new Map(), rooms: new Map(), detail: new Map(), orders: new Map()};
  const identity = ({at, kind, args}) => JSON.stringify([at, kind, args]);
  const last = 150;
  for (let second = 0; second <= last; second++) {
    const marker = f.state.calls.length;
    f.state.launched = [];
    await f.tick(start + second * 1_000);
    // 轮预算耗尽时请求仍可在途，推进合成时钟前让本轮回执落库。
    await Promise.all(f.state.launched.map(row => row.task));
    await nextTurn();
    const received = f.state.calls.slice(marker);
    assert.deepEqual(sorted(received.map(identity)), sorted(f.state.launched.map(identity)));
    const idle = {awemes: 0, rooms: 0};
    for (const {kind, args} of received) {
      const log = observed[kind];
      if (!log) continue;
      const keys = kind === 'orders' ? args[0].map(query => query.name) : [args[0]];
      for (const key of keys) {
        if (kind in idle && !active.has(key)) idle[kind]++;
        if (!log.has(key)) log.set(key, []);
        log.get(key).push(second);
      }
    }
    assert.ok(idle.awemes <= 29 && idle.rooms <= 13);
    if (!second) assert.deepEqual(idle, {awemes: 29, rooms: 13});
    if (second === 12) {
      assert.deepEqual(sorted(observed.detail.keys()), sorted(active));
      assert.ok([...active].every(key => observed.rooms.has(key)));
    }
    if (second === 90) assert.equal(observed.orders.size, 100);
  }
  const ids = rows.map(row => row.accountId);
  assert.deepEqual(sorted(observed.awemes.keys()), ids);
  assert.deepEqual(sorted(observed.rooms.keys()), ids);
  assert.deepEqual(sorted(observed.detail.keys()), sorted(active));
  assert.deepEqual(sorted(observed.orders.keys()), sorted(Object.values(f.state.orderNames)));
  for (const key of ids) {
    assert.equal(observed.awemes.get(key).length, 1);
    if (!active.has(key)) assert.equal(observed.rooms.get(key).length, 1);
  }
  for (const kind of ['detail', 'rooms', 'orders']) {
    const period = kind === 'orders' ? 30 : 20;
    for (const [key, times] of observed[kind]) {
      if (kind === 'rooms' && !active.has(key)) continue;
      for (let i = 1; i < times.length; i++) assert.equal(times[i] - times[i - 1], period);
      assert.ok(last - times.at(-1) < period);
    }
  }
  const result = f.view(ids);
  assert.equal(result.health.directory.rooms, 2000);
  assert.equal(result.health.directory.details, 100);
  assert.ok(result.rooms.every(room => room.orderCount === 3));
  assert.equal(result.rooms.length, 100);
  assert.equal(f.state.peak, 4);
  const completion = kind => Math.max(...[...observed[kind].values()].map(times => times[0]));
  t.diagnostic(JSON.stringify({广告户: ids.length, 全部授权秒: completion('awemes'), 全部场次秒: completion('rooms'),
    主投明细秒: completion('detail'), 订单齐全秒: completion('orders'), 峰值并发: f.state.peak}));
});

for (const scenario of ['已核实的例行复查', '明确刷新', '旧日报失效', '主投授权待核实']) {
  test('消耗批次在途时按授权与回执决定主投明细启动时机，' + scenario, {timeout: 15_000}, async t => {
    const rows = dataset(420), active = rows.slice(0, 4);
    const ids = active.map(row => row.accountId);
    for (const [i, row] of active.entries()) {
      row.spendFen = 10 + i;
      live(row, i);
    }
    const f = await fixture(t, rows);
    const missing = scenario === '主投授权待核实';
    if (missing) f.state.failures.set('awemes/' + ids[3], {status: 503});
    await f.tick(start);
    assert.equal(f.ids('costs').length, 5);
    assert.deepEqual(sorted(f.ids('detail')), missing ? ids.slice(0, 3) : ids);
    f.state.failures.clear();
    f.state.calls.length = 0;
    f.state.launched = [];
    for (const row of active) row.spendFen += 100;
    const hold = f.hold('costs');
    hold.except = 'costs/' + first;
    if (scenario === '明确刷新') f.center.refresh(device, ids, [first]);
    const at = start + (scenario === '旧日报失效' ? 300_000 : 30_000);
    try {
      await f.tick(at);
      const starts = f.state.launched.map(row => row.kind).filter(kind => kind === 'detail' || kind === 'costs');
      assert.deepEqual(starts.slice(0, 4), Array(4).fill('costs'));
      const interleaved = scenario === '已核实的例行复查';
      assert.equal(starts[4], interleaved ? 'detail' : 'costs');
      assert.deepEqual(sorted(f.ids('detail')), interleaved ? ids : []);
      assert.equal(f.ids('costs').length, 5);
    } finally {
      hold.release.resolve();
    }
    await Promise.all(f.state.launched.map(row => row.task));
    await nextTurn();
    await f.tick(at + 1);
    const view = f.view(ids);
    assert.deepEqual(view.accounts.map(row => row.costFen), active.map(row => row.spendFen));
    assert.deepEqual(view.accounts.map(row => row.detail.standard[0].spendFen), active.map(row => row.spendFen));
    assert.deepEqual(sorted(f.ids('detail')), ids);
    assert.deepEqual(sorted(f.ids('costs').flat()), rows.map(row => row.accountId));
    assert.equal(f.ids('costs').length, 5);
    assert.ok(f.state.peakDetails <= 2);
    assert.equal(f.state.peak, 4);
  });
}

test('主投户首次授权仍在批量处理时，已查户的例行明细不挤占首批完整明细', async t => {
  const rows = dataset(304), paying = rows.slice(-100);
  for (const [index, row] of paying.entries()) {
    row.spendFen = 300 + index;
    row.awemes[2] = {awemeId: 'first_' + index, name: '合成主播' + index};
    live(row, index);
  }
  const f = await fixture(t, rows);
  for (let i = 0; i <= 12; i++) await f.tick(start + i * 3_000);
  const ids = paying.map(row => row.accountId);
  const state = f.view(ids);
  assert.equal(state.health.directory.details, 100);
  assert.equal(state.health.directory.rooms, 100);
  for (const kind of ['rooms', 'awemes', 'detail']) {
    assert.deepEqual(sorted(new Set(f.ids(kind).filter(key => ids.includes(key)))), ids);
  }
  assert.ok(f.ids('detail').length <= 13 * 8);
});

test('两个慢明细跨轮占用名额，授权与场次按正式路径频控并行，持续有消耗时仍可查齐关联和订单', {
  timeout: 20_000,
}, async t => {
  const rows = dataset(132);
  for (const [i, row] of rows.entries()) row.awemes[2] = {awemeId: 'active_' + i, name: '合成主播' + i};
  const added = rows.splice(120);
  const f = await fixture(t, rows);
  await populate(f, rows);
  const paying = rows.slice(-40), active = new Set(paying.map(row => row.accountId));
  for (const [i, row] of paying.entries()) {
    row.spendFen = 100 + i;
    live(row, i);
    row.rooms[0].reportedSpendFen = row.spendFen;
  }
  const owner = paying[0].accountId, peer = added[0].accountId;
  added[0].awemes[2] = {...paying[0].awemes[2]};
  live(added[0], 0);
  added[0].rooms[0].reportedSpendFen = 0;
  rows.push(...added);
  f.state.ordersEnabled = true;
  await f.restart();
  f.state.launched = [];
  f.state.throttle = createOrgbravoReadThrottle();
  const blocked = f.hold('detail');
  const progress = [];
  for (let i = 0; i < 4; i++) {
    await f.tick(start + 60_000 + i * 1_000);
    const paid = f.ids('rooms').filter(key => active.has(key)).length;
    progress.push({授权: f.ids('awemes').length, 主投场次: paid, 空闲场次: f.ids('rooms').length - paid});
    assert.equal(f.ids('detail').length, 2);
    if (!i) {
      assert.deepEqual(f.ids('orders'), []);
      assert.ok(f.view([owner]).rooms.every(row => row.orderCount === null));
    }
  }
  blocked.release.resolve();
  await Promise.all(f.state.launched.map(row => row.task));
  await nextTurn();
  t.diagnostic(JSON.stringify({持续高负载: progress}));
  assert.equal(f.state.peakDetails, 2);
  assert.deepEqual(sorted(f.ids('awemes')), added.map(row => row.accountId));
  assert.ok(progress[1].授权 > progress[0].授权);
  assert.ok(progress.slice(1).every((point, i) => point.主投场次 > progress[i].主投场次));
  assert.ok(progress.at(-1).空闲场次 >= 2);
  assert.ok(progress.at(-1).主投场次 < active.size);
  assert.ok(f.ids('rooms').slice(0, 4).every(key => active.has(key)));
  assert.equal(new Set(f.ids('rooms')).size, f.ids('rooms').length);
  const session = f.view([owner, peer]).rooms.find(room => room.roomId === id(5000));
  assert.deepEqual(session.accountIds, [owner, peer]);
  assert.equal(session.orderCount, 3);
  assert.equal(f.view([owner]).rooms[0].orderCount, null);
  assert.equal(f.view([peer]).rooms[0].sessionSpendFen, 0);
  assert.equal(f.view([owner]).accounts[0].detailAt, start + 63_000);
  const urgent = paying.at(-1).accountId;
  f.state.throttle = null;
  f.center.invalidate({accountId: urgent});
  await f.tick(start + 64_000);
  assert.equal(f.ids('detail')[2], urgent);
  assert.equal(f.view([urgent]).accounts[0].detailAt, start + 64_000);
  assert.ok(f.state.peak <= 4);
});

test('304 户共用两个抖音号，场次首次失败到期后每轮最多优先补查一户，后续失败回归公平轮询', {
  timeout: 20_000,
}, async t => {
  const rows = dataset(304);
  for (const row of rows.slice(0, 300)) row.awemes.length = 2;
  const active = rows.slice(-4);
  for (const [i, row] of active.entries()) {
    row.spendFen = 100 + i;
    live(row, i);
  }
  const f = await fixture(t, rows);
  await populate(f, rows);
  const at = start + 360_000;
  for (const row of active) row.spendFen++;
  const paying = active.map(row => row.accountId);
  const failed = [first, id(1)];
  for (const key of failed) f.state.failures.set('rooms/' + key, {status: 503});
  const round = async elapsed => {
    const marker = f.state.calls.length;
    await f.tick(at + elapsed);
    return f.state.calls.slice(marker).filter(call => call.kind === 'rooms').map(call => call.args[0]);
  };
  const initial = await round(0);
  assert.deepEqual(sorted(initial.slice(0, 4)), paying);
  assert.deepEqual(sorted(initial.slice(4)), [first, id(1), id(2), id(3)]);
  assert.equal(f.view(failed).health.directory.retrying, 2);
  await f.restart();
  f.state.failures.delete('rooms/' + id(1));
  assert.deepEqual(sorted(await round(4_999)), [id(4), id(5), id(6), id(7)]);
  f.center.refresh(device, paying, [paying[0]]);
  const recovered = await round(5_000);
  assert.equal(recovered[0], paying[0]);
  assert.deepEqual(sorted(recovered.slice(1)), [first, id(8), id(9), id(10)]);
  assert.deepEqual(sorted(await round(5_001)), [id(1), id(11), id(12), id(13)]);
  assert.equal(f.view(failed).health.directory.retrying, 1);
  f.state.failures.clear();
  assert.deepEqual(sorted(await round(15_000)), [id(14), id(15), id(16), id(17)]);
  for (let i = 0; i < 71; i++) await f.center.tick();
  const idle = f.ids('rooms').filter(key => !paying.includes(key));
  assert.equal(idle.length, 303);
  assert.equal(new Set(idle).size, 300);
  assert.equal(idle.filter(key => key === first).length, 3);
  assert.equal(idle.filter(key => key === id(1)).length, 2);
  assert.equal(f.view(failed).health.directory.retrying, 0);
  assert.equal(f.view(failed).health.directory.rooms, 2);
});

test('超过四批的目录完整查消耗，慢批次不阻塞其他户的场次、明细和操作刷新', {timeout: 10_000}, async t => {
  const rows = dataset(412);
  const target = rows.at(-1);
  const {accountId} = target;
  target.spendFen = 501;
  live(target, 412);
  const f = await fixture(t, rows);
  const block = f.hold('costs/' + first);
  const pending = f.center.tick();
  await block.arrived.promise;
  await pending;
  assert.equal(f.ids('costs').length, 5);
  assert.deepEqual(sorted(f.ids('costs').flat()), rows.map(row => row.accountId));
  assert.equal(f.view([accountId]).accounts[0].stale, false);
  assert.equal(f.view([first]).accounts[0].costAt, null);
  target.enabled = false;
  target.spendFen = 729;
  for (let i = 0; i < 5; i++) f.center.refresh(device, [accountId], [accountId]);
  await f.tick(start + 1_000);
  const view = f.view([accountId]);
  assert.equal(view.accounts[0].detail.standard[0].enabled, false);
  assert.equal(view.accounts[0].costFen, 729);
  assert.equal(view.accounts[0].stale, false);
  assert.equal(f.ids('detail').filter(key => key === accountId).length, 2);
  assert.equal(f.ids('rooms').filter(key => key === accountId).length, 2);
  assert.deepEqual(f.ids('costs').at(-1), [accountId]);
  block.release.resolve();
  await f.center.tick();
  assert.equal(f.view([first]).accounts[0].costFen, 0);
  assert.equal(f.ids('costs').flat().filter(key => key === first).length, 1);
  assert.equal(f.state.peak, 4);
});

for (const {kind, error, interval} of [
  {kind: 'directory', error: {status: 429}, interval: 30_000},
  {kind: 'costs', error: {code: '40100'}, interval: 30_000},
  {kind: 'awemes', error: {code: 40110, retryAfterMs: 45_000}, interval: 45_000},
  {kind: 'rooms', error: {code: 40130}, interval: 30_000},
  {kind: 'rooms', error: {kind: 'business', code: 40130, cooldownScope: 'reportAccount'}, interval: 30_000},
  {kind: 'detail', error: {kind: 'http', code: 429, retryAfterMs: 65_000}, interval: 65_000},
  {kind: 'detail', error: {kind: 'business', code: 40130}, interval: 30_000},
  {kind: 'detail', error: {kind: 'business', code: 40110, cooldownScope: 'unknown'}, interval: 30_000},
  ...[
    ['directory', 40100, 'readPath', oceanPaths.grants],
    ['awemes', 40100, 'readPath', oceanPaths.rooms],
    ['costs', 40130, 'readAccount', oceanPaths.costs],
    ['costs', 40100, 'readPath', undefined],
    ['rooms', 40130, 'readAccount', oceanPaths.standard],
    ['detail', 40110, 'readPath', oceanPaths.reportConfig],
    ['detail', 40110, 'readPath', 'unverified/'],
    ['detail', 40130, 'readPath', oceanPaths.standard],
    ['detail', 40100, 'readAccount', oceanPaths.standard],
    ['detail', 40999, 'readPath', oceanPaths.standard],
    ['detail', 429, 'readPath', oceanPaths.standard],
  ].map(([kind, code, cooldownScope, cooldownPath]) => ({
    kind, error: {kind: code === 429 ? 'http' : 'business', code, cooldownScope, cooldownPath}, interval: 30_000,
  })),
  {kind: 'rooms', error: {code: 40130, cooldownScope: 'readAccount', cooldownPath: oceanPaths.rooms}, interval: 30_000},
  {kind: 'costs', error: {apiPath: oceanPaths.costs, code: 40130, headers: {'X-RateLimit-RetryIn': '89'}}, interval: 89_000},
  {kind: 'detail', error: {apiPath: oceanPaths.reportConfig, code: 40100}, interval: 30_000},
]) {
  test(kind + ' 限流 ' + (error.code ?? error.status) + ' 范围 ' + (error.cooldownScope ?? '未指定') +
      ' ' + (error.cooldownPath ?? '') + ' 在中心重启后仍按上游要求全局退避', async t => {
    const rows = dataset(1);
    if (kind === 'detail') live(rows[0], 0);
    const f = await fixture(t, rows);
    f.state.failures.set(kind, error);
    await f.center.tick();
    assert.equal(f.center.health().throttled, true);
    assert.equal(f.ids(kind).length, 1);
    if (kind !== 'directory') {
      assert.equal(f.view([first]).health.directory.retrying, 1);
      assert.equal(f.view([first]).accounts[0].stale, true);
      f.center.refresh(device, [first], [first]);
    }
    const marker = f.state.calls.length;
    await f.restart();
    f.state.failures.clear();
    await f.tick(start + interval - 1);
    assert.equal(f.state.calls.length, marker);
    assert.equal(f.center.health().throttled, true);
    await f.tick(start + interval);
    assert.equal(f.ids(kind).length, 2);
    assert.equal(f.center.health().throttled, false);
    const state = f.view([first]);
    assert.equal(state.accounts[0].costFen, 0);
    assert.equal(state.health.directory.retrying, 0);
    assert.equal(state.health.directory.pending, 0);
  });
}

for (const [code, cooldownScope] of [[40130, 'reportAccount'], [40110, 'report'], [40100, 'report']]) {
  test('自定义报表限流 ' + code + ' 在明细退避期间继续采集场次、目录、消耗与订单', async t => {
    const rows = dataset(3);
    const ids = rows.map(row => row.accountId), affected = ids.slice(1);
    for (const [i, row] of rows.entries()) {
      row.spendFen = i === 0 ? 101 : null;
      live(row, i);
      row.rooms[0].reportedSpendFen = row.spendFen ?? 0;
    }
    const f = await fixture(t, rows);
    f.state.orderNames = Object.fromEntries(rows.map((row, i) => [row.rooms[0].awemeId, '合成主播' + i]));
    await f.restart();
    await f.center.tick();
    assert.deepEqual(sorted(f.ids('detail')), ids);
    assert.ok(f.view(ids).rooms.every(room => room.orderCount === 3));
    f.state.calls.length = 0;
    for (const [i, accountId] of affected.entries()) {
      f.state.failures.set('detail/' + accountId, i && code !== 40130 ?
        {kind: 'cooldown', code: 429, cooldownScope, retryAfterMs: 90_000} :
        {apiPath: oceanPaths.report, code, headers: {'X-RateLimit-RetryIn': '90'}});
      f.center.invalidate({accountId});
    }
    await f.tick(start + 1_000);
    const limited = f.view(ids);
    assert.equal(f.center.health().throttled, false);
    assert.deepEqual(sorted(f.ids('detail')), affected);
    assert.equal(limited.health.directory.retrying, 2);
    assert.deepEqual(limited.health.collection.details, {total: 3, throttled: code === 40130 ? 2 : 3});
    if (code === 40130) assert.equal(f.view([first]).health.collection, undefined);
    else assert.deepEqual(f.view([first]).health.collection.details, {total: 1, throttled: 1});
    assert.equal(f.view([first]).health.directory.retrying, 0);
    assert.ok(limited.accounts.slice(1).every(row => row.stale && row.detail === null && row.detailAt === null));
    f.state.failures.clear();
    await f.restart();
    await f.tick(start + 2_000);
    f.center.refresh(device, ids, affected);
    for (const elapsed of [31_000, 62_000, 90_999]) {
      await f.tick(start + elapsed);
      assert.equal(f.view(ids).health.throttled, false);
      assert.deepEqual(f.view(affected).health.collection.details, {total: 2, throttled: 2});
      assert.deepEqual(sorted(f.ids('detail').filter(key => key !== first)), affected);
      if (code !== 40130) {
        assert.equal(f.view([first]).accounts[0].detailAt, start);
        assert.deepEqual(f.view([first]).health.collection.details, {total: 1, throttled: 1});
      }
    }
    assert.equal(f.ids('directory').length, 2);
    assert.ok(f.ids('costs').length >= 2);
    assert.ok(f.ids('orders').length >= 2);
    assert.ok(f.view(ids).rooms.every(room => room.ordersAt >= start + 62_000 && room.observedAt >= start + 62_000));
    assert.equal(f.ids('detail').filter(key => key === first).length, code === 40130 ? 3 : 0);
    await f.tick(start + 91_000);
    if (code !== 40130) assert.equal(f.view([first]).accounts[0].detailAt, start + 91_000);
    assert.deepEqual(sorted(f.ids('detail').filter(key => key !== first)), sorted([...affected, ...affected]));
    const restored = f.view(affected);
    assert.equal(restored.health.directory.retrying, 0);
    assert.equal(restored.health.directory.pending, 0);
    assert.equal(restored.health.collection, undefined);
    assert.ok(restored.accounts.every(row => row.detailAt === start + 91_000 && row.costFen === null));
  });
}

async function activeDirectory(t) {
  const rows = dataset(3);
  for (const [i, row] of rows.entries()) {
    row.spendFen = 10 + i;
    live(row, i);
    row.rooms[0].reportedSpendFen = row.spendFen;
  }
  const f = await fixture(t, rows);
  const ids = rows.map(row => row.accountId);
  f.state.orderNames = Object.fromEntries(rows.map((row, i) => [row.rooms[0].awemeId, '合成主播' + i]));
  await f.restart();
  await f.center.tick();
  const view = f.view(ids);
  assert.deepEqual(sorted(f.ids('detail')), ids);
  assert.equal(view.rooms.length, 3);
  assert.ok(view.rooms.every(room => room.orderCount === 3));
  f.state.calls.length = 0;
  return {f, rows, ids};
}

function materialAccounts(count) {
  const rows = dataset(count);
  for (const [index, row] of rows.entries()) {
    live(row, index);
    row.spendFen = 100 + index;
    row.partial = true;
  }
  return rows;
}

async function inspectMaterialRead(f, at, ids, inspect) {
  f.state.launched = [];
  for (const accountId of ids) f.center.invalidate({accountId});
  const blocked = f.hold(ids.length > 1 ? 'detail' : 'detail/' + first);
  const pending = f.tick(at);
  try {
    await Promise.race([blocked.arrived.promise, pending.then(() => assert.fail('未发起本户明细查询'))]);
    const details = f.state.launched.filter(row => row.kind === 'detail');
    const claims = ids.map(key => {
      const job = details.find(row => row.args[0] === key);
      assert.ok(job);
      return job.args[2];
    });
    await inspect(...claims);
  } finally {
    blocked.release.resolve();
    await pending;
  }
}

test('素材复查仅在前次明细有缺口时开放，未申请不占额度，明细完成后许可失效', async t => {
  const rows = materialAccounts(1);
  rows[0].partial = false;
  const f = await fixture(t, rows);
  await f.tick(start);
  assert.deepEqual(f.calls('detail'), [[first, '2026-12-12']]);
  rows[0].partial = true;
  await inspectMaterialRead(f, start + 1_000, [first], claim => assert.equal(claim, undefined));
  assert.equal(f.view([first]).accounts[0].detail.partial, true);
  let unused;
  await inspectMaterialRead(f, start + 2_000, [first], claim => { unused = claim; });
  assert.equal(unused(), false);
  rows[0].partial = false;
  await inspectMaterialRead(f, start + 3_000, [first], claim => {
    assert.equal(claim(), true);
    assert.equal(claim(), false);
  });
  assert.equal(f.view([first]).accounts[0].detail.partial, false);
  await inspectMaterialRead(f, start + 4_000, [first], claim => assert.equal(claim, undefined));
  assert.equal(f.ids('detail').length, 5);
});

test('素材复查两户同轮只批准一次，间隔满三十秒才可重新申请，本场实报可独立证明消耗', async t => {
  const rows = materialAccounts(2);
  const ids = rows.map(row => row.accountId);
  rows[1].spendFen = null;
  rows[1].rooms[0].reportedSpendFen = 12;
  const f = await fixture(t, rows);
  await f.tick(start);
  assert.equal(f.view(ids).accounts[1].costFen, null);
  await inspectMaterialRead(f, start + 1_000, ids, (a, b) => {
    assert.equal(b(), true);
    assert.equal(a(), false);
    assert.equal(b(), false);
  });
  await inspectMaterialRead(f, start + 30_999, [first], claim => assert.equal(claim(), false));
  await inspectMaterialRead(f, start + 31_000, [first], claim => assert.equal(claim(), true));
  assert.equal(f.state.peakDetails, 2);
});

for (const [name, begin, check, allowed] of [
  ['明细余八秒', 1_000, 17_000, true],
  ['明细少一毫秒', 1_000, 17_001, false],
  ['目录余八秒', 50_000, 52_000, true],
  ['目录少一毫秒', 50_000, 52_001, false],
  ['时钟回拨', 1_000, 999, false],
]) {
  test('素材复查按申请时剩余预算判断，' + name, async t => {
    const f = await fixture(t, materialAccounts(1));
    await f.tick(start);
    await inspectMaterialRead(f, start + begin, [first], claim => {
      f.state.at = start + check;
      assert.equal(claim(), allowed);
    });
    assert.equal(f.ids('detail').length, 2);
  });
}

for (const reason of ['全局退避', '报表退避', '下播', '撤销授权', '关闭', '跨北京日']) {
  test('素材复查在途遇到' + reason + '时原许可失效', async t => {
    const rateLimited = reason === '全局退避' || reason === '报表退避';
    const rows = materialAccounts(rateLimited ? 2 : 1);
    const f = await fixture(t, rows);
    const at = reason === '跨北京日' ? midnight - 2_000 : start;
    await f.tick(at);
    if (rateLimited) {
      const failure = reason === '全局退避' ? {status: 429} : {apiPath: oceanPaths.report, code: 40110};
      f.state.failures.set('detail/' + id(1), failure);
      f.center.invalidate({accountId: id(1)});
    }
    if (reason === '下播') Object.assign(rows[0].rooms[0], {status: 'END', endedAt: start + 19_000});
    await inspectMaterialRead(f, at + (reason === '下播' ? 20_000 : 1_000), [first], async claim => {
      if (rateLimited) {
        await assert.rejects(f.state.launched.find(row => row.kind === 'detail' && row.args[0] === id(1)).task);
        await nextTurn();
        const {health} = f.view([first]);
        if (reason === '全局退避') assert.equal(health.throttled, true);
        else assert.equal(health.collection.details.throttled, 1);
      }
      if (reason === '下播') {
        await f.state.launched.find(row => row.kind === 'rooms').task;
        await nextTurn();
        assert.equal(f.view([first]).rooms[0].status, 'END');
      }
      if (reason === '撤销授权') f.center.replaceGrants([]);
      if (reason === '关闭') await f.center.close();
      if (reason === '跨北京日') f.state.at = midnight;
      assert.equal(claim(), false);
    });
  });
}

test('素材复查排除零消耗、非在播、上次失败及过期明细', async t => {
  const rows = materialAccounts(1);
  const row = rows[0];
  row.spendFen = 0;
  row.rooms[0].reportedSpendFen = 0;
  const f = await fixture(t, rows);
  await f.tick(start);
  const denied = claim => assert.equal(claim, undefined);
  await inspectMaterialRead(f, start + 1_000, [first], denied);
  row.spendFen = 100;
  row.rooms[0].status = 'PAUSE';
  await f.tick(start + 31_000);
  assert.equal(f.view([first]).rooms[0].status, 'PAUSE');
  await inspectMaterialRead(f, start + 32_000, [first], denied);
  row.rooms[0].status = 'LIVING';
  f.state.failures.set('detail/' + first, {status: 503});
  await f.tick(start + 52_000);
  assert.equal(f.view([first]).health.directory.retrying, 1);
  f.state.failures.clear();
  await inspectMaterialRead(f, start + 57_000, [first], denied);
  await inspectMaterialRead(f, start + 357_000, [first], denied);
});

for (const age of [119_999, 120_000]) {
  test('素材复查同日上次明细已过 ' + age + ' 毫秒时重新核对时效', async t => {
    const f = await fixture(t, materialAccounts(1));
    await f.tick(start);
    await inspectMaterialRead(f, start + 119_999, [first], async claim => {
      await f.state.launched.find(row => row.kind === 'rooms').task;
      await nextTurn();
      const view = f.view([first]);
      assert.equal(view.rooms[0].observedAt, start + 119_999);
      assert.equal(view.accounts[0].costAt, start + 119_999);
      assert.equal(view.accounts[0].detailAt, start);
      f.state.at = start + age;
      assert.equal(claim(), age === 119_999);
    });
  });
}

for (const kind of ['costs', 'rooms']) {
  test('素材复查申请时' + (kind === 'costs' ? '日报正额' : '本场观测') + '满 120 秒，常规读数仍按原期限展示', async t => {
    const rows = materialAccounts(2);
    const f = await fixture(t, rows);
    await f.tick(start);
    f.center.refresh(device, rows.map(row => row.accountId), [first]);
    await f.tick(start + 1_000);
    f.state.failures.set(kind + '/' + id(1), {apiPath: oceanPaths[kind], code: 40100,
      headers: {'X-RateLimit-RetryIn': '120'}});
    await f.tick(start + (kind === 'costs' ? 30_000 : 20_000));
    f.state.failures.clear();
    await f.tick(start + 110_000);
    await inspectMaterialRead(f, start + 120_999, [first], claim => {
      f.state.at = start + 121_000;
      const view = f.view([first]);
      assert.equal(view.accounts[0].detailAt, start + 110_000);
      assert.equal(view.accounts[0].costAt, start + (kind === 'costs' ? 1_000 : 110_000));
      assert.equal(view.rooms[0].observedAt, start + (kind === 'rooms' ? 1_000 : 110_000));
      assert.equal(claim(), false);
    });
  });
}

test('素材复查不使用本场开播前的缺口，下次取得本场明细后才允许申请', async t => {
  const rows = materialAccounts(1);
  const f = await fixture(t, rows);
  await f.tick(start);
  f.center.invalidate({accountId: first});
  await f.tick(start + 10_000);
  Object.assign(rows[0].rooms[0], {roomId: id(5001), startedAt: start + 15_000});
  await f.tick(start + 20_000);
  const view = f.view([first]);
  assert.equal(view.rooms[0].startedAt, start + 15_000);
  assert.equal(view.accounts[0].detailAt, start + 10_000);
  await inspectMaterialRead(f, start + 21_000, [first], claim => assert.equal(claim, undefined));
  await inspectMaterialRead(f, start + 22_000, [first], claim => assert.equal(claim(), true));
});

test('素材复查排除截断和单户限流遗留的缺口', async t => {
  const {f, rows, sample, account} = await detailQueue(t, 1);
  rows[0].partial = true;
  const name = '合成项目'.repeat(240);
  await sample(start + 1_000, {partial: false, marketing: [], tasks: [], materials: [],
    standard: Array.from({length: 5_000}, (_, index) => ({id: id(index), name}))});
  assert.equal(account(first).truncated, true);
  f.state.failures.clear();
  await inspectMaterialRead(f, start + 2_000, [first], claim => assert.equal(claim, undefined));
  assert.equal(account(first).partial, true);
  await sample(start + 3_000, {apiPath: oceanPaths.report, code: 40130});
  assert.equal(account(first).limited, true);
  f.state.failures.clear();
  await inspectMaterialRead(f, start + 33_000, [first], claim => assert.equal(claim, undefined));
});

async function detailQueue(t, count) {
  const rows = dataset(count);
  for (const [i, row] of rows.entries()) {
    row.spendFen = 100 + i;
    live(row, i);
  }
  const f = await fixture(t, rows, 500);
  await f.center.tick();
  const ids = rows.map(row => row.accountId);
  assert.deepEqual(sorted(f.ids('detail')), ids);
  f.state.calls.length = 0;
  const limit = path => f.db.prepare('SELECT * FROM td_center_detail_throttle WHERE path=?').get(path);
  const aggregate = () => f.db.prepare("SELECT * FROM td_center_read_throttle WHERE kind='detail'").get();
  const account = accountId => JSON.parse(f.db.prepare('SELECT data FROM td_center_account WHERE accountId=?')
    .get(accountId).data).detail;
  async function sample(at, error) {
    if (error) f.state.failures.set('detail/' + first, error);
    else f.state.failures.delete('detail/' + first);
    const before = f.ids('detail').length;
    f.center.invalidate({accountId: first});
    await f.tick(at);
    assert.deepEqual(f.ids('detail').slice(before), [first]);
  }
  return {f, rows, ids, limit, aggregate, account, sample};
}

async function roomQueue(t, count) {
  const {f, ids} = await detailQueue(t, count);
  const limit = () => f.db.prepare("SELECT * FROM td_center_read_throttle WHERE kind='rooms'").get();
  async function sample(at, error) {
    if (error) f.state.failures.set('rooms/' + first, error);
    else f.state.failures.delete('rooms/' + first);
    const before = f.ids('rooms').length;
    f.center.refresh(device, ids, [first]);
    await f.tick(at);
    assert.deepEqual(f.ids('rooms').slice(before), [first]);
  }
  return {f, ids, limit, sample};
}

for (const successes of [7, 8]) {
  test('直播间接口间隔 123、328、185 秒四次限流，每段连续成功 ' + successes + ' 次后复验退避', async t => {
    const {f, ids, limit, sample} = await roomQueue(t, 1);
    let at = start + 1_000;
    for (const [index, gap] of [0, 123, 328, 185].entries()) {
      at += gap * 1000;
      await sample(at, {apiPath: oceanPaths.rooms, code: 40110});
      const failures = successes === 8 ? 1 : index + 1;
      const until = at + 30_000 * 2 ** (failures - 1);
      assert.deepEqual({...limit()}, {kind: 'rooms', checkedAt: at, retryAt: until, failures});
      f.state.failures.clear();
      const count = f.ids('rooms').length;
      await f.restart();
      await f.tick(until - 1);
      assert.equal(f.ids('rooms').length, count);
      assert.equal(f.view(ids).health.collection.rooms.throttled, 1);
      for (let i = 0; i < successes; i++) await sample(until + i);
      assert.equal(f.view(ids).rooms[0].observedAt, until + successes - 1);
      assert.equal(!!limit(), successes < 8);
    }
  });
}

test('直播间接口连续成功遇到失败、单户限流、回拨和重启后从头累计，满八次后持久清除', async t => {
  const {f, ids, limit, sample} = await roomQueue(t, 1);
  await sample(start + 1_000, {apiPath: oceanPaths.rooms, code: 40100, headers: {'Retry-After': '400'}});
  const until = start + 401_000;
  assert.equal(limit().retryAt, until);
  f.state.failures.clear();
  await f.restart();
  await f.tick(start + 999);
  f.center.refresh(device, ids, ids);
  await f.tick(start + 999);
  await f.tick(until - 1);
  assert.equal(f.ids('rooms').length, 1);
  let at = until;
  async function seven() {
    for (let i = 0; i < 7; i++) await sample(at++);
    assert.equal(limit().failures, 1);
  }
  await seven();
  await sample(at, {status: 503});
  at += 5_000;
  await seven();
  await sample(at, {apiPath: oceanPaths.rooms, code: 40130, headers: {'X-RateLimit-RetryIn': '50'}});
  at += 50_000;
  assert.equal(limit().retryAt, until);
  await seven();
  at -= 6;
  await seven();
  await f.restart();
  await f.tick(at++);
  await seven();
  await sample(at++);
  assert.equal(limit(), undefined);
  await f.restart();
  await f.tick(at++);
  await sample(at, {apiPath: oceanPaths.rooms, code: 40110});
  assert.equal(limit().retryAt, at + 30_000);
});

test('直播间接口新限流前已发出的成功回执晚于截止时间到达，保留回执但不计入八次恢复', async t => {
  const {f, ids, limit, sample} = await roomQueue(t, 2);
  const late = f.hold('rooms/' + ids[1]);
  f.state.launched = [];
  f.state.failures.set('rooms/' + first, {apiPath: oceanPaths.rooms, code: 40110});
  f.center.refresh(device, ids, ids);
  await f.tick(start + 1_000);
  const until = start + 31_000;
  assert.equal(limit().retryAt, until);
  f.state.at = until;
  late.release.resolve();
  await f.state.launched.find(job => job.kind === 'rooms' && job.args[0] === ids[1]).task;
  await nextTurn();
  assert.equal(f.view([ids[1]]).rooms[0].observedAt, until);
  for (let i = 0; i < 7; i++) await sample(until + i);
  assert.equal(limit().failures, 1);
  await sample(until + 7);
  assert.equal(limit(), undefined);
});

test('直播间接口八次成功后仍保留并发取得的四百秒单户和明细接口等待', async t => {
  const {f, ids, limit, sample} = await roomQueue(t, 2);
  const at = start + 1_000;
  const headers = {'Retry-After': '400'};
  f.state.failures.set('rooms/' + first, {apiPath: oceanPaths.rooms, code: 40110});
  f.state.failures.set('rooms/' + ids[1], {apiPath: oceanPaths.rooms, code: 40130, headers});
  f.state.failures.set('detail/' + first, {apiPath: oceanPaths.standard, code: 40110, headers});
  f.center.refresh(device, ids, ids);
  await f.tick(at);
  assert.equal(limit().retryAt, at + 30_000);
  assert.deepEqual(sorted(f.ids('rooms')), ids);
  f.state.failures.clear();
  for (let i = 0; i < 8; i++) await sample(at + 30_000 + i);
  assert.equal(limit(), undefined);
  assert.equal(f.view(ids).health.collection.rooms.throttled, 1);
  assert.equal(f.view(ids).health.collection.details.throttled, 2);
  await f.restart();
  f.state.calls.length = 0;
  await f.tick(at + 399_999);
  assert.deepEqual(f.ids('rooms'), [first]);
  assert.deepEqual(f.ids('detail'), []);
  await f.tick(at + 400_000);
  assert.deepEqual(f.ids('rooms'), ids);
  assert.deepEqual(sorted(f.ids('detail')), ids);
});

test('直播间接口第八次成功在途收到新的持久化等待时保留新的截止时间', async t => {
  const {f, limit, sample} = await roomQueue(t, 1);
  await sample(start + 1_000, {apiPath: oceanPaths.rooms, code: 40110});
  const at = start + 31_000;
  for (let i = 0; i < 7; i++) await sample(at + i);
  const held = f.hold('rooms/' + first);
  const pending = sample(at + 7);
  try {
    await held.arrived.promise;
    f.db.prepare("UPDATE td_center_read_throttle SET failures=2,checkedAt=?,retryAt=? WHERE kind='rooms'")
      .run(at + 7, at + 70_000);
  } finally {
    held.release.resolve();
    await pending;
  }
  assert.equal(limit().failures, 2);
  assert.equal(limit().retryAt, at + 70_000);
  const before = f.ids('rooms').length;
  await f.tick(at + 69_999);
  assert.equal(f.ids('rooms').length, before);
  await f.tick(at + 70_000);
  assert.equal(f.ids('rooms').length, before + 1);
});

for (const successes of [1, 8]) {
  test('明细路径按四次限流实际间隔复验，每轮成功 ' + successes + ' 次不跨接口叠加', async t => {
    const {f, limit, aggregate, sample} = await detailQueue(t, 1);
    const events = [
      ['18:11:17', oceanPaths.standard, 40100, 30],
      ['18:15:32', oceanPaths.report, 40110, 30],
      ['18:21:13', oceanPaths.standard, 40100, 30],
      ['18:24:07', oceanPaths.standard, 40100, successes === 8 ? 30 : 60],
    ];
    for (const [time, apiPath, code, seconds] of events) {
      const at = Date.parse('2026-12-12T' + time + '+08:00');
      const until = at + seconds * 1000;
      await sample(at, {apiPath, code});
      assert.deepEqual({...limit(apiPath)}, {path: apiPath, checkedAt: at, retryAt: until, failures: seconds / 30});
      assert.equal(aggregate().retryAt, until);
      const before = f.ids('detail').length;
      await f.restart();
      await f.tick(until - 1);
      assert.equal(f.ids('detail').length, before);
      assert.equal(f.view([first]).health.collection.details.throttled, 1);
      for (let i = 0; i < successes; i++) await sample(until + i);
      assert.equal(f.view([first]).accounts[0].detailAt, until + successes - 1);
      assert.equal(!!limit(apiPath), successes < 8);
    }
  });
}

test('明细路径同接口持续限流按原序列退避，单户失败次数与其他路径分开', async t => {
  const {f, limit, aggregate, account, sample} = await detailQueue(t, 1);
  let at = start + 1_000;
  const apiPath = oceanPaths.report;
  for (const [index, seconds] of [30, 60, 120, 240, 300, 300].entries()) {
    await sample(at, {apiPath, code: index % 2 ? 40110 : 40100});
    at += seconds * 1000;
    assert.equal(limit(apiPath).failures, index + 1);
    assert.equal(aggregate().retryAt, at);
    assert.equal(account(first).retryAt, at);
    await f.restart();
    await f.tick(at - 1);
    assert.equal(f.ids('detail').length, index + 1);
  }
  for (const [path, code, seconds] of [
    [oceanPaths.standard, 40130, 30], [apiPath, 40130, 30], [oceanPaths.parents, 40110, 30],
    [oceanPaths.standard, 40130, 60], [apiPath, 40130, 60], [oceanPaths.parents, 40100, 60],
  ]) {
    await sample(at, {apiPath: path, code});
    at += seconds * 1000;
    assert.equal(account(first).retryAt, at);
    assert.equal(f.view([first]).health.throttled, false);
    const before = f.ids('detail').length;
    await f.restart();
    await f.tick(at - 1);
    assert.equal(f.ids('detail').length, before);
  }
  await sample(at);
  assert.equal(account(first).failures, undefined);
  assert.equal(account(first).accountFailures, undefined);
});

test('明细路径单户限流按各自截止时间衰减，跨日及长时间空闲后重新计数', async t => {
  const {f, sample, account, aggregate} = await detailQueue(t, 1);
  const apiPath = oceanPaths.standard;
  const at = start + 1_000;
  await sample(at, {apiPath, code: 40130, headers: {'Retry-After': '50', 'X-RateLimit-RetryIn': '375'}});
  const until = at + 375_000;
  assert.equal(account(first).retryAt, until);
  await f.restart();
  await f.tick(until - 1);
  assert.equal(f.ids('detail').length, 1);
  await sample(until, {apiPath: oceanPaths.report, code: 40130});
  assert.equal(account(first).retryAt, until + 30_000);
  const repeated = until + 299_999;
  await sample(repeated, {apiPath, code: 40130});
  assert.equal(account(first).retryAt, repeated + 60_000);
  const expired = repeated + 60_000 + 300_000;
  await sample(expired, {apiPath, code: 40130});
  assert.equal(account(first).retryAt, expired + 30_000);
  await sample(midnight + 1_000, {apiPath, code: 40130});
  assert.equal(account(first).retryAt, midnight + 31_000);
  assert.equal(aggregate(), undefined);
});

test('明细路径连续八次完整成功仅恢复必读接口，可选接口保留自身有效期', async t => {
  const {limit, sample} = await detailQueue(t, 1);
  const required = [oceanPaths.standard, oceanPaths.marketing, oceanPaths.parents, oceanPaths.report];
  let at = start + 1_000;
  for (const apiPath of [oceanPaths.tools, oceanPaths.audience, ...required]) {
    await sample(at, {apiPath, code: 40110});
    assert.equal(limit(apiPath).retryAt, at + 30_000);
    at += 30_000;
  }
  for (let i = 0; i < 7; i++) await sample(at++);
  for (const path of required) assert.equal(limit(path).failures, 1);
  await sample(at++);
  for (const path of required) assert.equal(limit(path), undefined);
  await sample(at, {apiPath: oceanPaths.tools, code: 40100});
  assert.equal(limit(oceanPaths.tools).retryAt, at + 60_000);
  const expired = start + 61_000 + 300_000;
  await sample(expired, {apiPath: oceanPaths.audience, code: 40100});
  assert.equal(limit(oceanPaths.audience).retryAt, expired + 30_000);
});

test('明细路径连续成功在局部返回、截断、读取失败和重启后重新累计', async t => {
  const {f, rows, limit, account, sample} = await detailQueue(t, 1);
  const apiPath = oceanPaths.report;
  await sample(start + 1_000, {apiPath, code: 40110});
  let at = start + 31_000;
  async function seven() {
    for (let i = 0; i < 7; i++) await sample(at++);
    assert.equal(limit(apiPath).failures, 1);
  }
  await seven();
  rows[0].partial = true;
  await sample(at++);
  assert.equal(account(first).partial, true);
  rows[0].partial = false;
  await seven();
  const name = '合成项目'.repeat(240);
  await sample(at++, {partial: false, marketing: [], tasks: [], materials: [],
    standard: Array.from({length: 5_000}, (_, index) => ({id: id(index), name}))});
  assert.equal(account(first).truncated, true);
  await seven();
  await sample(at, {status: 503});
  assert.equal(account(first).retryAt, at + 5_000);
  at += 5_000;
  await seven();
  await f.restart();
  await f.tick(at++);
  assert.equal(f.ids('detail').length, 32);
  await seven();
  await sample(at);
  assert.equal(limit(apiPath), undefined);
});

test('明细路径上轮在途成功晚于等待期到达时保留数据且不计入八次恢复', async t => {
  const {f, ids, limit, sample} = await detailQueue(t, 2);
  const apiPath = oceanPaths.standard;
  const delayed = f.hold('detail/' + ids[1]);
  f.state.launched = [];
  f.state.failures.set('detail/' + first, {apiPath, code: 40100});
  for (const accountId of ids) f.center.invalidate({accountId});
  await f.tick(start + 1_000);
  assert.deepEqual(sorted(f.ids('detail')), ids);
  const until = start + 31_000;
  assert.equal(limit(apiPath).retryAt, until);
  f.state.at = until;
  delayed.release.resolve();
  await f.state.launched.find(job => job.kind === 'detail' && job.args[0] === ids[1]).task;
  await nextTurn();
  assert.equal(f.view(ids).accounts[1].detailAt, until);
  for (let i = 0; i < 7; i++) await sample(until + i);
  assert.equal(limit(apiPath).failures, 1);
  await sample(until + 7);
  assert.equal(limit(apiPath), undefined);
});

test('明细路径同轮排队拦截合并截止时间，不重复累计或重启三十秒等待', async t => {
  const {f, ids, limit, aggregate, account} = await detailQueue(t, 2);
  const path = oceanPaths.standard;
  const delayed = f.hold('detail/' + ids[1]);
  f.state.failures.set('detail/' + first, {apiPath: path, code: 40100});
  f.state.failures.set('detail/' + ids[1], {kind: 'cooldown', code: 429, cooldownScope: 'readPath',
    cooldownPath: path, retryAfterMs: 20_000});
  for (const accountId of ids) f.center.invalidate({accountId});
  await f.tick(start + 1_000);
  assert.deepEqual(sorted(f.ids('detail')), ids);
  const next = f.tick(start + 11_000);
  delayed.release.resolve();
  await next;
  assert.equal(aggregate().retryAt, start + 31_000);
  assert.equal(limit(path).failures, 1);
  assert.equal(account(ids[1]).retryAt, start + 31_000);
  f.state.failures.clear();
  await f.tick(start + 31_000);
  assert.deepEqual(sorted(f.ids('detail').slice(2)), ids);
});

for (const [initial, delayed, seconds] of [[400, 30, 400], [30, 400, 410]]) {
  test('明细路径同接口较晚回执要求 ' + delayed + ' 秒时保留最长有效等待，不重复计数', async t => {
    const {f, ids, limit, aggregate} = await detailQueue(t, 2);
    const apiPath = oceanPaths.report;
    const held = f.hold('detail/' + ids[1]);
    f.state.failures.set('detail/' + first, {apiPath, code: 40110, headers: {'Retry-After': String(initial)}});
    f.state.failures.set('detail/' + ids[1], {apiPath, code: 40100, headers: {'X-RateLimit-RetryIn': String(delayed)}});
    for (const accountId of ids) f.center.invalidate({accountId});
    const at = start + 1_000;
    await f.tick(at);
    assert.deepEqual(sorted(f.ids('detail')), ids);
    assert.equal(limit(apiPath).retryAt, at + initial * 1000);
    const next = f.tick(at + 10_000);
    held.release.resolve();
    await next;
    const until = at + seconds * 1000;
    assert.equal(aggregate().retryAt, until);
    assert.equal(limit(apiPath).retryAt, until);
    assert.equal(limit(apiPath).failures, 1);
    f.state.failures.clear();
    await f.restart();
    await f.tick(until - 1);
    assert.equal(f.ids('detail').length, 2);
    await f.tick(until);
    assert.deepEqual(sorted(f.ids('detail').slice(2)), ids);
  });
}

test('明细路径并发等待取最长上游值，进程重启和旧库升级均保留聚合截止时间', async t => {
  const {f, ids, limit, aggregate} = await detailQueue(t, 2);
  const at = start + 1_000;
  const until = at + 421_000;
  f.state.failures.set('detail/' + first, {apiPath: oceanPaths.standard, code: 40100,
    headers: {'Retry-After': '421', 'X-RateLimit-RetryIn': '380'}});
  f.state.failures.set('detail/' + ids[1], {apiPath: oceanPaths.report, code: 40110,
    headers: {'X-RateLimit-Dimension': 'developer_qpm'}});
  for (const accountId of ids) f.center.invalidate({accountId});
  await f.tick(at);
  assert.deepEqual(sorted(f.ids('detail')), ids);
  assert.equal(limit(oceanPaths.standard).retryAt, until);
  assert.equal(limit(oceanPaths.report).retryAt, at + 300_000);
  assert.equal(aggregate().retryAt, until);
  f.state.failures.clear();
  await f.restart();
  await f.tick(at + 300_000);
  assert.equal(f.ids('detail').length, 2);
  assert.equal(f.view(ids).health.collection.details.throttled, 2);
  f.db.exec('DROP TABLE td_center_detail_throttle');
  await f.restart();
  await f.tick(until - 1);
  assert.equal(f.ids('detail').length, 2);
  assert.equal(limit(oceanPaths.report), undefined);
  assert.equal(f.view(ids).health.collection.details.throttled, 2);
  f.state.failures.set('detail/' + first, {apiPath: oceanPaths.marketing, code: 40110});
  await f.tick(until);
  assert.equal(limit(oceanPaths.marketing).retryAt, until + 30_000);
  assert.equal(aggregate().retryAt, until + 30_000);
});

test('明细路径白名单及聚合写入遵守同一 SQLite 事务', async t => {
  const {f, limit, aggregate, account} = await detailQueue(t, 1);
  assert.throws(() => f.db.prepare('INSERT INTO td_center_detail_throttle VALUES(?,?,?,?)')
    .run(oceanPaths.reportConfig, start, start + 300_000, 1), /CHECK constraint failed/);
  f.db.exec(`CREATE TRIGGER block_detail BEFORE INSERT ON td_center_read_throttle
    WHEN NEW.kind='detail' BEGIN SELECT RAISE(ABORT, '合成聚合写入失败'); END`);
  f.state.failures.set('detail', {apiPath: oceanPaths.standard, code: 40100});
  f.center.invalidate({accountId: first});
  await assert.rejects(f.tick(start + 1_000), /合成聚合写入失败/);
  assert.equal(limit(oceanPaths.standard), undefined);
  assert.equal(aggregate(), undefined);
  assert.equal(account(first).failures, undefined);
});

test('智擎项目列表限流五分钟，保留独立完成的在途明细，跨重启、撤权和新增户持续查场次与订单', {
  timeout: 10_000,
}, async t => {
  const {f, rows, ids} = await activeDirectory(t);
  rows[1].enabled = false;
  f.state.failures.set('detail/' + first, {apiPath: oceanPaths.standard, code: 40100,
    headers: {'X-RateLimit-Dimension': 'developer_qpm'}});
  const delayed = f.hold('detail/' + ids[1]);
  for (const accountId of ids.slice(0, 2)) f.center.invalidate({accountId});
  const collecting = f.tick(start + 1_000);
  await delayed.arrived.promise;
  await collecting;
  assert.equal(f.center.health().throttled, false);
  assert.equal(f.view(ids).accounts[0].detail, null);
  assert.equal(f.view(ids).accounts[0].detailAt, null);
  assert.equal(f.view(ids).accounts[2].detailAt, start);
  assert.deepEqual(f.view(ids).health.collection.details, {total: 3, throttled: 3});
  assert.deepEqual(f.view([ids[2]]).health.collection.details, {total: 1, throttled: 1});
  assert.equal(f.view([]).health.collection, undefined);
  f.center.invalidate({accountId: ids[2]});
  const next = f.tick(start + 2_000);
  delayed.release.resolve();
  await next;
  assert.equal(f.view(ids).accounts[1].detailAt, start + 2_000);
  assert.equal(f.view(ids).accounts[1].detail.standard[0].enabled, false);
  assert.deepEqual(sorted(f.ids('detail')), ids.slice(0, 2));
  const stored = f.db.prepare('SELECT at FROM td_center_detail WHERE accountId=?').get(first);
  assert.equal(stored.at, start);
  f.state.failures.clear();
  rows.shift();
  const added = dataset(4)[3];
  added.spendFen = 300;
  live(added, 3);
  rows.push(added);
  const visible = rows.map(row => row.accountId);
  await f.restart();
  for (const elapsed of [31_000, 91_000, 151_000, 211_000, 271_000, 300_999]) {
    await f.tick(start + elapsed);
    const state = f.view(visible);
    assert.equal(state.health.throttled, false);
    assert.equal(state.health.collection.details.throttled, 3);
    assert.deepEqual(f.view([first]).accounts, []);
    assert.equal(f.ids('detail').length, 2);
    assert.equal(state.accounts[0].costAt, start + elapsed - (elapsed === 300_999 ? 29_999 : 0));
    assert.equal(state.rooms.find(room => room.roomId === id(5001)).observedAt, start + elapsed);
    assert.ok(state.rooms.find(room => room.roomId === id(5001)).ordersAt >= start + elapsed - 30_000);
  }
  assert.ok(f.ids('directory').length >= 5);
  assert.ok(f.ids('orders').length >= 5);
  assert.equal(f.view(visible).accounts[1].detailAt, null);
  assert.equal(f.db.prepare('SELECT 1 FROM td_center_detail WHERE accountId=?').get(first), undefined);
  await f.tick(start + 301_000);
  assert.deepEqual(sorted(f.ids('detail').slice(2)), visible);
  const restored = f.view(visible);
  assert.equal(restored.health.collection, undefined);
  assert.equal(restored.health.directory.pending, 0);
  assert.ok(restored.accounts.every(row => row.detailAt === start + 301_000));
});

for (const [kind, key, path] of [
  ['awemes', 'awemes', oceanPaths.awemes],
  ['rooms', 'rooms', oceanPaths.rooms],
  ['detail', 'details', oceanPaths.marketing],
  ['detail', 'details', oceanPaths.parents],
  ['detail', 'details', oceanPaths.tools],
  ['detail', 'details', oceanPaths.audience],
]) {
  test(path + ' 单户退避与整类退避各自持久化，其他类别按期采集', async t => {
    const {f, rows, ids} = await activeDirectory(t);
    const at = start + (kind === 'awemes' ? 1_200_000 : 30_000);
    f.state.failures.set(kind + '/' + first,
      {apiPath: path, code: 40130, headers: {'X-RateLimit-RetryIn': '75', 'Retry-After': '30'}});
    await f.tick(at);
    assert.equal(f.center.health().throttled, false);
    assert.deepEqual(f.view(ids).health.collection[key], {total: 3, throttled: 1});
    assert.deepEqual(f.view([first]).health.collection[key], {total: 1, throttled: 1});
    assert.equal(f.view(ids.slice(1)).health.collection, undefined);
    assert.equal(f.view([first]).accounts[0].stale, true);
    assert.equal(f.ids(kind).filter(key => key === first).length, 1);
    f.state.failures.clear();
    await f.restart();
    await f.tick(at + 1_000);
    f.center.refresh(device, ids, ids);
    await f.tick(at + 74_999);
    assert.equal(f.ids(kind).filter(key => key === first).length, 1);
    assert.ok(f.ids(kind).includes(ids[1]));
    const peer = f.view([ids[1]]);
    assert.equal(peer.accounts[0].costAt, at + 74_999);
    assert.equal(peer.accounts[0].detailAt, at + 74_999);
    assert.equal(peer.rooms[0].observedAt, at + 74_999);
    await f.tick(at + 75_000);
    assert.equal(f.ids(kind).filter(key => key === first).length, 2);
    assert.equal(f.view(ids).health.directory.retrying, 0);
    assert.equal(f.view(ids).health.collection, undefined);
    const again = at + 1_300_000;
    f.state.failures.set(kind,
      {apiPath: path, code: 40110, headers: {'X-RateLimit-RetryIn': '35', 'Retry-After': '65'}});
    await f.tick(again);
    assert.deepEqual(f.view(ids).health.collection[key],
      kind === 'rooms' ? {total: 3, pending: 3, throttled: 3} : {total: 3, throttled: 3});
    assert.equal(f.center.health().throttled, false);
    const calls = f.ids(kind).length;
    f.state.failures.clear();
    await f.restart();
    rows[0].spendFen = 17;
    await f.tick(again + 64_999);
    assert.equal(f.ids(kind).length, calls);
    assert.equal(f.view(ids).accounts[0].costFen, 17);
    await f.tick(again + 65_000);
    assert.equal(f.ids(kind).length, calls + 3);
    assert.equal(f.view(ids).health.collection, undefined);
  });
}

for (const code of [40100, 40130]) {
  test('场次读取触发抖音号复核限流 ' + code + ' 时按授权接口退避，缓存命中户继续采集', async t => {
    const {f, rows, ids} = await activeDirectory(t);
    const fresh = dataset(4)[3];
    fresh.spendFen = 30;
    live(fresh, 3);
    rows.push(fresh);
    const all = [...ids, fresh.accountId];
    await f.tick(start + 240_000);
    assert.deepEqual(f.ids('awemes'), [fresh.accountId]);
    f.state.calls.length = 0;
    f.state.failures.set('rooms/' + first, {apiPath: oceanPaths.awemes, code, headers: {'X-RateLimit-RetryIn': '90'}});
    await f.tick(start + 310_000);
    assert.equal(f.center.health().throttled, false);
    const blocked = f.view([first]);
    assert.deepEqual(blocked.rooms, []);
    assert.equal(blocked.accounts[0].stale, true);
    assert.deepEqual(blocked.health.collection.awemes, {total: 1, throttled: 1});
    assert.deepEqual(f.view(all).health.collection.awemes, {total: 4, throttled: code === 40130 ? 1 : 4});
    assert.equal(f.ids('rooms').filter(key => key === first).length, 1);
    f.state.failures.clear();
    f.center.refresh(device, all, all);
    await f.tick(start + 320_000);
    assert.equal(f.view([fresh.accountId]).rooms[0].observedAt, start + 320_000);
    assert.equal(f.view([ids[1]]).rooms[0].observedAt, start + (code === 40130 ? 320_000 : 310_000));
    assert.equal(f.view([first]).accounts[0].costAt, start + 320_000);
    assert.equal(f.view([first]).accounts[0].detailAt, start + 320_000);
    f.state.calls.length = 0;
    await f.restart();
    await f.tick(start + 350_000);
    f.center.refresh(device, all, all);
    await f.tick(start + 399_999);
    assert.equal(f.center.health().throttled, false);
    assert.equal(f.ids('awemes').length, 0);
    assert.ok(!f.ids('rooms').includes(first));
    if (code === 40130) assert.deepEqual(sorted(new Set(f.ids('rooms'))), all.slice(1));
    else assert.deepEqual(f.ids('rooms'), []);
    assert.ok(f.ids('orders').length > 0);
    assert.equal(f.view([first]).accounts[0].costAt, start + 399_999);
    assert.deepEqual(f.view([first]).rooms, []);
    await f.tick(start + 400_000);
    assert.deepEqual(f.ids('awemes'), [first]);
    assert.equal(f.ids('rooms').filter(key => key === first).length, 1);
    assert.equal(f.view([first]).rooms[0].observedAt, start + 400_000);
    assert.equal(f.view(all).health.collection, undefined);
    assert.equal(f.view(all).health.directory.pending, 0);
  });
}

test('跨北京日抖音号授权变更清除旧明细，单户接口退避仍按原期限执行', async t => {
  const rows = dataset(2);
  const ids = rows.map(row => row.accountId);
  for (const [i, row] of rows.entries()) {
    row.spendFen = 100 + i;
    live(row, i);
  }
  const f = await fixture(t, rows);
  await f.tick(midnight - 1_220_000);
  assert.deepEqual(sorted(f.ids('detail')), ids);
  f.center.invalidate({accountId: first});
  f.state.failures.set('detail/' + first, {apiPath: oceanPaths.standard, code: 40130,
    headers: {'X-RateLimit-RetryIn': '90'}});
  await f.tick(midnight - 30_000);
  assert.deepEqual(f.view(ids).health.collection.details, {total: 2, throttled: 1});
  rows[0].awemes.push({awemeId: 'updated', name: '新增授权'});
  rows[0].spendFen = null;
  f.state.failures.clear();
  f.state.calls.length = 0;
  await f.restart();
  await f.tick(midnight + 1_000);
  assert.equal(f.view([first]).accounts[0].awemes.length, 4);
  assert.equal(f.db.prepare('SELECT 1 FROM td_center_detail WHERE accountId=?').get(first), undefined);
  f.center.refresh(device, ids, ids);
  await f.tick(midnight + 59_999);
  const view = f.view(ids);
  assert.equal(view.health.throttled, false);
  assert.deepEqual(view.health.collection.details, {total: 2, throttled: 1});
  assert.equal(view.accounts[0].detail, null);
  assert.equal(view.accounts[0].costAt, null);
  assert.equal(view.accounts[1].detailAt, midnight + 59_999);
  assert.equal(f.ids('detail').includes(first), false);
  await f.tick(midnight + 60_000);
  assert.deepEqual(f.calls('detail').filter(([key]) => key === first), [[first, '2026-12-13']]);
  assert.equal(f.view([first]).accounts[0].detailAt, midnight + 60_000);
  assert.equal(f.view(ids).health.collection, undefined);
});

test('批量消耗接口退避时立即停止未发出的批次，保留上次样本且继续读取在播明细和场次', async t => {
  const rows = dataset(501);
  rows[0].spendFen = 250;
  live(rows[0], 0);
  const f = await fixture(t, rows);
  await f.center.tick();
  assert.equal(f.view([first]).accounts[0].costFen, 250);
  f.state.calls.length = 0;
  rows[0].spendFen = 310;
  f.state.failures.set('costs', {apiPath: oceanPaths.costs, code: 40100, headers: {'X-RateLimit-RetryIn': '75'}});
  await f.tick(start + 30_000);
  assert.equal(f.ids('costs').length, 4);
  assert.equal(f.center.health().throttled, false);
  assert.equal(f.view([first]).accounts[0].costFen, null);
  assert.equal(f.view([first]).accounts[0].costAt, null);
  assert.equal(f.db.prepare("SELECT fen FROM td_center_point WHERE accountId=? AND scope=''").get(first).fen, 250);
  assert.deepEqual(f.view([id(500)]).health.collection.costs, {total: 1, throttled: 1});
  f.state.failures.clear();
  await f.restart();
  await f.tick(start + 60_000);
  f.center.refresh(device, [first], [first]);
  await f.tick(start + 104_999);
  const limited = f.view([first]);
  assert.equal(limited.accounts[0].costFen, null);
  assert.equal(limited.rooms[0].observedAt, start + 104_999);
  assert.equal(limited.accounts[0].detailAt, start + 104_999);
  assert.equal(f.ids('costs').length, 4);
  await f.tick(start + 105_000);
  assert.deepEqual(sorted(f.ids('costs').slice(4).flat()), rows.map(row => row.accountId));
  assert.equal(f.view([first]).accounts[0].costFen, 310);
  assert.equal(f.view([first]).health.collection, undefined);
});

test('同一时段反复限流递增退避，授权拒绝与限流分开处理', async t => {
  const rows = dataset(1);
  rows[0].spendFen = 100;
  live(rows[0], 0);
  const f = await fixture(t, rows);
  f.state.failures.set('detail', {code: 40110});
  await f.center.tick();
  await f.tick(start + 30_000);
  assert.equal(f.ids('detail').length, 2);
  const marker = f.state.calls.length;
  await f.tick(start + 89_999);
  assert.equal(f.state.calls.length, marker);
  f.state.failures.set('detail', {status: 403});
  await f.tick(start + 90_000);
  assert.equal(f.ids('detail').length, 3);
  assert.equal(f.center.health().throttled, false);
  assert.deepEqual(f.view([first]).accounts, []);
  assert.throws(() => f.center.invalidate({accountId: first}), {statusCode: 403});
});

test('同户独立回包不覆盖新消费，处理期间的新刷新保留，撤权后丢弃迟到明细', {timeout: 10_000}, async t => {
  const rows = dataset(2);
  rows[0].spendFen = 100;
  live(rows[0], 0);
  const f = await fixture(t, rows);
  await f.center.tick();
  const request = () => f.center.refresh(device, [first], [first]);
  const block = f.hold('detail/' + first);
  f.center.invalidate({accountId: first});
  const pending = f.center.tick();
  await block.arrived.promise;
  rows[0].spendFen = 250;
  rows[0].enabled = false;
  request();
  await pending;
  await f.tick(start + 2_000);
  assert.equal(f.view([first]).accounts[0].costFen, 250);
  assert.equal(f.view([first]).accounts[0].stale, true);
  assert.equal(f.ids('detail').length, 2);
  block.release.resolve();
  await f.center.tick();
  assert.equal(f.view([first]).accounts[0].costFen, 250);
  await f.center.tick();
  const current = f.view([first]).accounts[0];
  assert.equal(current.detail.standard[0].enabled, false);
  assert.equal(current.stale, false);
  assert.equal(f.ids('detail').length, 3);
  const denied = f.hold('detail/' + first);
  f.center.watch(device, [first], [first]);
  const running = f.center.tick();
  await denied.arrived.promise;
  await running;
  rows.shift();
  f.state.at = start + 60_000;
  const reload = f.center.tick();
  while (f.ids('directory').length < 2) await delay(1);
  denied.release.resolve();
  await reload;
  assert.deepEqual(f.view([first]).accounts, []);
  assert.deepEqual(f.view([first]).watch, []);
  for (const table of ['account', 'watch', 'detail', 'point']) {
    assert.equal(f.db.prepare('SELECT count(*) n FROM td_center_' + table + ' WHERE accountId=?').get(first).n, 0);
  }
  assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('跨北京日的在途消费失效，次日漏行和过期场次保持未知，撤销授权后停止明细', async t => {
  const rows = dataset(1);
  rows[0].spendFen = 500;
  live(rows[0], 0);
  const f = await fixture(t, rows);
  await f.tick(midnight - 40_000);
  assert.equal(f.view([first]).accounts[0].stale, false);
  f.center.watch(device, [first], [first]);
  f.center.refresh(device, [first], [first]);
  const block = f.hold('costs/' + first);
  const pending = f.tick(midnight - 1);
  await block.arrived.promise;
  f.state.at = midnight;
  block.release.resolve();
  await pending;
  const boundary = f.view([first]);
  assert.equal(boundary.accounts[0].costAt, null);
  assert.equal(boundary.accounts[0].detail, null);
  assert.deepEqual(boundary.rooms, []);
  assert.equal(f.db.prepare('SELECT max(lastAt) AS at FROM td_center_point WHERE scope=?').get('').at, midnight - 40_000);
  rows[0].spendFen = null;
  rows[0].rooms = [];
  await f.center.tick();
  const fresh = f.view([first]);
  assert.equal(f.calls('costs').at(-1)[1], '2026-12-13');
  assert.equal(f.calls('rooms').at(-1)[2], '2026-12-13');
  assert.equal(f.calls('detail').at(-1)[1], '2026-12-13');
  assert.equal(fresh.accounts[0].costFen, null);
  assert.equal(fresh.accounts[0].costAt, null);
  assert.equal(fresh.accounts[0].stale, true);
  assert.equal(fresh.health.directory.costs, 0);
  assert.deepEqual(fresh.rooms, []);
  const detailCount = f.ids('detail').length;
  f.center.replaceGrants([]);
  await f.tick(midnight + 31_000);
  assert.equal(f.ids('detail').length, detailCount);
  assert.deepEqual(f.view([first]).watch, []);
  assert.equal(f.ids('costs').length, 4);
  await f.tick(midnight + 301_000);
  const expired = f.view([first]);
  assert.equal(expired.accounts[0].detail, null);
  assert.equal(expired.health.directory.details, 0);
});

test('同房 208 个授权户独立发现，重复授权的空闲户降低复查频率，新增消耗立即按本户核实', {timeout: 15_000}, async t => {
  const rows = dataset(208);
  const ids = rows.map(row => row.accountId);
  for (const row of rows) {
    row.rooms = [{accountId: row.accountId, roomId: id(8001), anchorId: id(8002),
      awemeId: 'host_A', startedAt: start, endedAt: null, status: 'LIVING'}];
  }
  const f = await fixture(t, rows);
  for (let i = 0; i < 55; i++) await f.center.tick();
  for (const kind of ['awemes', 'rooms', 'detail']) assert.deepEqual(sorted(f.ids(kind)), ids);
  assert.deepEqual(f.view(ids).rooms[0].accountIds, ids);
  const watched = ids.at(-1), paying = ids.at(-2);
  f.center.watch(device, ids, [watched]);
  await f.center.tick();
  await f.restart();
  f.state.calls.length = 0;
  rows.at(-2).spendFen = 350;
  rows.at(-2).rooms = [];
  await f.tick(start + 30_000);
  assert.deepEqual(sorted(f.ids('costs').flat()), ids);
  for (const kind of ['rooms', 'detail']) {
    assert.deepEqual(sorted(f.ids(kind)), [first, paying, watched]);
  }
  const payingView = f.center.snapshot('paying', [paying]);
  assert.deepEqual(payingView.rooms, []);
  assert.equal(payingView.accounts[0].costFen, 350);
  const watchedView = f.center.snapshot('watched', [watched]);
  assert.deepEqual(watchedView.rooms[0].accountIds, [watched]);
  assert.equal(watchedView.accounts[0].costFen, 0);
  assert.equal(watchedView.rooms[0].observedAt, start + 30_000);
  assert.equal(f.center.snapshot('other', [id(1)]).rooms[0].observedAt, start);
});

test('304 户中 4 个主投户和 6 个日报缺行的零消耗关联户分开调度场次和明细，重启后仍错峰', {
  timeout: 15_000,
}, async t => {
  const rows = dataset(304);
  const active = rows.slice(0, 4), peers = rows.slice(4, 10);
  for (const [i, row] of [...active, ...peers].entries()) {
    const group = i < active.length ? i : i < 8 ? 0 : 1;
    row.awemes[2] = {...active[group].awemes[2]};
    row.spendFen = i < active.length ? 100 + i : null;
    live(row, group);
    row.rooms[0].reportedSpendFen = row.spendFen ?? 0;
  }
  const f = await fixture(t, rows);
  for (let elapsed = 0; elapsed < 120_000; elapsed += 2_600) {
    if (elapsed === 2_600) await f.restart();
    await f.tick(start + elapsed);
  }
  const times = (kind, row) => f.state.calls.filter(call => call.kind === kind && call.args[0] === row.accountId)
    .map(call => call.at - start);
  const starts = peers.flatMap(row => times('detail', row)).sort((a, b) => a - b);
  assert.equal(starts.length, 6);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 5_000);
  for (const row of active) {
    assert.equal(times('detail', row).length, 6);
    assert.equal(times('rooms', row).length, 6);
  }
  for (const row of peers) {
    const rooms = times('rooms', row);
    assert.equal(times('detail', row).length, 1);
    assert.ok(rooms.length >= 3);
    for (let i = 1; i < rooms.length; i++) assert.ok(rooms[i] - rooms[i - 1] >= 20_000 && rooms[i] - rooms[i - 1] <= 60_000);
    const view = f.view([row.accountId]);
    assert.equal(view.accounts[0].costFen, null);
    assert.equal(view.accounts[0].costAt, null);
    assert.equal(view.accounts[0].stale, true);
    assert.equal(view.rooms[0].sessionSpendFen, 0);
  }
  t.diagnostic(JSON.stringify({两分钟主投明细次数: active.flatMap(row => times('detail', row)).length,
    关联户明细次数: starts.length, 关联户场次次数: peers.flatMap(row => times('rooms', row)).length}));
  await f.restart();
  for (let elapsed = 180_000; elapsed < 216_000; elapsed += 2_600) await f.tick(start + elapsed);
  for (const row of peers) {
    const details = times('detail', row);
    assert.equal(details.length, 2);
    assert.ok(details[1] - details[0] >= 180_000);
  }
});

test('小目录保留首次明细，零消耗关联户的主动刷新、关注和 SPI 无须等待低频轮询', async t => {
  const rows = dataset(4);
  const ids = rows.map(row => row.accountId);
  for (const [i, row] of rows.entries()) {
    row.spendFen = null;
    live(row, i);
    row.rooms[0].reportedSpendFen = 0;
  }
  const f = await fixture(t, rows);
  await f.center.tick();
  assert.deepEqual(sorted(f.ids('detail')), ids);
  f.state.calls.length = 0;
  await f.tick(start + 20_000);
  assert.deepEqual(f.ids('detail'), []);
  f.center.watch(device, ids, [first]);
  f.center.refresh(device, ids, [id(1)]);
  f.center.invalidate({accountId: id(2)});
  await f.tick(start + 40_000);
  assert.deepEqual(sorted(f.ids('detail')), ids.slice(0, 3));
  assert.deepEqual(sorted(f.ids('rooms')), ids);
  assert.equal(f.view(ids).health.directory.pending, 0);
  await f.tick(start + 60_000);
  assert.equal(f.ids('detail').at(-1), first);
  assert.equal(f.ids('detail').length, 4);
  f.center.watch(device, ids, []);
  await f.tick(start + 80_000);
  assert.equal(f.ids('detail').length, 4);
  f.state.calls.length = 0;
  rows[1].rooms[0].reportedSpendFen = 3;
  rows[2].spendFen = 6;
  await f.tick(start + 110_000);
  assert.deepEqual(sorted(f.ids('detail')), [id(1), id(2)]);
  assert.equal(f.view([id(1)]).accounts[0].costAt, null);
  assert.equal(f.view([id(2)]).accounts[0].costFen, 6);
});

test('跨日先核实各户持续在播，昨日的零消耗场次不会同时触发整批明细', async t => {
  const rows = dataset(6);
  const ids = rows.map(row => row.accountId);
  for (const [i, row] of rows.entries()) {
    row.spendFen = null;
    live(row, i);
    row.rooms[0].reportedSpendFen = 0;
  }
  const f = await fixture(t, rows);
  await f.tick(midnight - 50_000);
  await f.tick(midnight - 40_000);
  assert.deepEqual(sorted(f.ids('rooms')), ids);
  f.state.calls.length = 0;
  rows[0].rooms = [];
  await f.tick(midnight);
  await f.tick(midnight + 2_600);
  assert.deepEqual(sorted(f.ids('rooms')), ids);
  assert.deepEqual(f.ids('detail'), []);
  await f.tick(midnight + 10_000);
  assert.equal(f.ids('directory').length, 1);
  assert.equal(f.ids('detail').length, 1);
  assert.ok(!f.ids('detail').includes(first));
  assert.deepEqual(f.view([first]).rooms, []);
  assert.equal(f.view([first]).accounts[0].detail, null);
});

test('本户当天日报、场次或明细曾有正消耗及多场金额缺失的在播户保留高频明细', async t => {
  const rows = dataset(4);
  const ids = rows.map(row => row.accountId);
  for (const [i, row] of rows.entries()) {
    row.spendFen = i === 0 ? 90 : null;
    live(row, i);
    row.rooms[0].reportedSpendFen = i === 1 ? 70 : 0;
  }
  rows[2].detailSpendFen = 50;
  rows[3].rooms.push({...rows[3].rooms[0], roomId: id(5800), awemeId: 'host_A', reportedSpendFen: undefined});
  const f = await fixture(t, rows);
  await f.center.tick();
  assert.deepEqual(sorted(f.ids('detail')), ids);
  rows[0].spendFen = null;
  rows[1].rooms[0].reportedSpendFen = 0;
  rows[2].detailSpendFen = 0;
  for (const elapsed of [30_000, 50_000]) {
    f.state.calls.length = 0;
    await f.restart();
    await f.tick(start + elapsed);
    assert.deepEqual(sorted(f.ids('detail')), ids);
    assert.deepEqual(sorted(f.ids('rooms')), ids);
    assert.ok(f.view(ids).accounts.every(row => row.costAt === null));
  }
});

test('异户抖音号和场次回执拒绝入库，读消耗期间撤销设备订阅后保留独立 SPI', async t => {
  const rows = dataset(3);
  rows[0].awemes[0].accountId = id(1);
  live(rows[1], 1);
  rows[1].rooms[0].accountId = id(2);
  const f = await fixture(t, rows);
  await f.center.tick();
  const ids = rows.map(row => row.accountId);
  assert.deepEqual(f.view(ids).rooms, []);
  assert.deepEqual(f.view(ids).accounts[0].awemes, []);
  assert.equal(f.view(ids).health.directory.retrying, 2);
  assert.equal(f.center.snapshot('limited', [id(2)]).health.directory.retrying, 0);
  assert.equal(f.ids('rooms').includes(first), false);
  rows[0].awemes[0].accountId = first;
  rows[1].rooms = [];
  await f.tick(start + 5_000);
  assert.equal(f.view(ids).health.directory.retrying, 0);
  f.center.watch(device, ids, [first]);
  f.center.invalidate({accountId: id(2)});
  const block = f.hold('costs/' + first);
  const running = f.tick(start + 31_000);
  await block.arrived.promise;
  f.center.replaceGrants([]);
  block.release.resolve();
  await running;
  await f.center.tick();
  assert.deepEqual(f.ids('detail'), [id(2)]);
  assert.deepEqual(f.view(ids).watch, []);
  assert.equal(f.view(ids).health.directory.pending, 0);
});

function rosterDirectory() {
  const rows = dataset(304);
  const names = Object.fromEntries(Array.from({length: 8}, (_, i) => ['listed_' + i, '合成业务姓名' + i]));
  const listed = rows.slice(-27);
  for (const [i, row] of rows.entries()) {
    const awemeId = i < 277 ? 'other_' + i % 51 : 'listed_' + (i - 277) % 8;
    row.awemes[2] = {awemeId, name: '合成昵称' + awemeId};
  }
  return {rows, names, listed};
}

async function populate(f, rows) {
  for (let i = 0; i < 80 && f.ids('rooms').length < rows.length; i++) await f.center.tick();
  assert.deepEqual(sorted(f.ids('rooms')), rows.map(row => row.accountId));
  f.state.calls.length = 0;
}

async function advanceDuringDetail(f, accountId, from, to) {
  f.center.invalidate({accountId});
  const hold = f.hold('detail/' + accountId);
  const pending = f.tick(from);
  await hold.arrived.promise;
  f.state.at = to;
  hold.release.resolve();
  await pending;
}

test('空场户同轮满三分钟即复查，日报缺行户的完整同号覆盖仍使其他户错峰至四分钟', {timeout: 10_000}, async t => {
  const rows = dataset(101);
  for (const row of rows.slice(1, -1)) row.awemes[2] = {...rows[1].awemes[2]};
  rows[1].spendFen = null;
  const f = await fixture(t, rows);
  await populate(f, rows);
  f.center.refresh(device, [id(1)], [id(1)]);
  await f.tick(start + 90_000);
  f.center.refresh(device, [id(100)], [id(100)]);
  await f.tick(start + 169_000);
  f.state.calls.length = 0;
  await advanceDuringDetail(f, id(100), start + 179_999, start + 180_000);
  assert.deepEqual(f.ids('rooms'), [first]);
  assert.equal(f.state.calls.find(call => call.kind === 'rooms').at, start + 180_000);
  await f.tick(start + 239_999);
  assert.deepEqual(f.ids('rooms'), [first]);
  await f.tick(start + 240_000);
  assert.deepEqual(sorted(f.ids('rooms')), [first, id(2), id(3), id(4), id(5)]);
});

test('空场户同轮回拨早于最近场次回执时重新核查，已核实的抖音号继续有效', {timeout: 10_000}, async t => {
  const rows = dataset(101);
  const f = await fixture(t, rows);
  await populate(f, rows);
  f.center.refresh(device, [first], [first]);
  await f.tick(start + 10_000);
  f.state.calls.length = 0;
  await advanceDuringDetail(f, id(1), start + 11_000, start + 5_000);
  assert.deepEqual(f.ids('awemes'), []);
  assert.deepEqual(f.ids('rooms'), [first]);
  assert.equal(f.state.calls.find(call => call.kind === 'rooms').at, start + 5_000);
});

test('空场户同轮授权满二十分钟时按原空闲配额续查，场次未到期不重读', {timeout: 10_000}, async t => {
  const rows = dataset(101);
  const f = await fixture(t, rows);
  await populate(f, rows);
  f.state.at = start + 1_190_000;
  await populate(f, rows);
  await advanceDuringDetail(f, id(100), start + 1_199_999, start + 1_200_000);
  assert.deepEqual(sorted(f.ids('awemes')), [...rows.slice(0, 8).map(row => row.accountId), id(100)]);
  assert.ok(f.state.calls.filter(call => call.kind === 'awemes').every(call => call.at === start + 1_200_000));
  assert.deepEqual(f.ids('rooms'), []);
});

test('304 户 61 个抖音号重启时优先复查 8 个名册号对应的 27 户，逐户恢复在播和已下播场次', {
  timeout: 15_000,
}, async t => {
  const {rows, names, listed} = rosterDirectory();
  const all = rows.map(row => row.accountId);
  const ids = listed.map(row => row.accountId);
  const active = listed.filter((_, i) => i % 8 === 0);
  const ended = [rows[214], rows[266], rows[274]];
  assert.equal(new Set(rows.flatMap(row => row.awemes.map(item => item.awemeId))).size, 61);
  active[0].spendFen = 200;
  for (const [i, row] of ended.entries()) row.spendFen = 100 + i;
  const f = await fixture(t, rows);
  await populate(f, rows);
  for (const [i, row] of active.entries()) {
    live(row, 100);
    row.rooms[0].reportedSpendFen = i === 0 ? 200 : 0;
  }
  for (const [i, row] of ended.entries()) {
    live(row, 200 + i);
    Object.assign(row.rooms[0], {status: 'END', endedAt: start + 120_000, reportedSpendFen: row.spendFen});
  }
  f.state.orderNames = names;
  await f.restart();
  const at = start + 360_000;
  const firstSeen = new Map();
  for (let elapsed = 0; elapsed < 60_000; elapsed += 2_600) {
    await f.tick(at + elapsed);
    for (const key of f.ids('rooms')) if (!firstSeen.has(key)) firstSeen.set(key, elapsed);
  }
  const mapped = ids.filter(key => firstSeen.has(key));
  assert.equal(mapped.length, 27);
  assert.ok(ended.every(row => firstSeen.has(row.accountId)));
  assert.ok(firstSeen.size > ids.length + ended.length);
  const paid = new Set([...ended, active[0]].map(row => row.accountId));
  const idleByRound = new Map();
  for (const [key, time] of firstSeen) {
    if (!paid.has(key)) idleByRound.set(time, (idleByRound.get(time) ?? 0) + 1);
  }
  assert.ok(Math.max(...idleByRound.values()) <= 4);
  const view = f.view(all);
  assert.equal(view.health.degraded, true);
  assert.deepEqual(view.health.collection.rooms, {total: 304, pending: 304 - firstSeen.size});
  const deferred = all.find(key => !firstSeen.has(key));
  const limited = f.center.snapshot('limited', [deferred]);
  assert.deepEqual(limited.health.collection.rooms, {total: 1, pending: 1});
  assert.deepEqual(limited.rooms, []);
  assert.equal(limited.accounts[0].stale, true);
  const listedOnly = f.center.snapshot('listed', ids);
  assert.equal(listedOnly.health.degraded, undefined);
  assert.equal(listedOnly.health.collection, undefined);
  const living = view.rooms.find(room => room.roomId === id(5100));
  assert.deepEqual(living.accountIds, active.map(row => row.accountId));
  assert.equal(living.orderCount, 3);
  assert.deepEqual(view.rooms.filter(room => room.status === 'END').map(room => room.roomId).sort(),
    ended.map(row => row.rooms[0].roomId).sort());
  assert.equal(f.center.snapshot('one', [active[2].accountId]).rooms[0].sessionSpendFen, 0);
  assert.equal(f.center.snapshot('one', [active[2].accountId]).rooms[0].orderCount, null);
  assert.ok(f.ids('detail').filter(key => key === active[0].accountId).length >= 2);
  const eligible = [...ended, ...active].map(row => row.accountId);
  assert.deepEqual(sorted(new Set(f.ids('detail'))), sorted(eligible));
  assert.doesNotMatch(JSON.stringify(view), /合成业务姓名/u);
  t.diagnostic(JSON.stringify({名册户数: mapped.length, 名册复查完成毫秒: Math.max(...ids.map(key => firstSeen.get(key))),
    同场核实毫秒: Math.max(...active.map(row => firstSeen.get(row.accountId))), 采集间隔毫秒: 1600, 每轮预留毫秒: 1000}));
});

test('名册授权超过有效期只提供查询顺序，一次失败退避后优先重查，旧房间和金额不会重新生效', {
  timeout: 15_000,
}, async t => {
  const {rows, names, listed} = rosterDirectory();
  const old = listed.at(-1);
  const {accountId} = old;
  live(old, 400);
  old.rooms[0].reportedSpendFen = 830;
  const f = await fixture(t, rows);
  await populate(f, rows);
  old.rooms = [];
  f.state.orderNames = names;
  await f.restart();
  const at = start + 31 * 60_000;
  f.state.failures.set('awemes/' + accountId, {status: 503});
  for (let i = 0; i < 6 && !f.ids('awemes').includes(accountId); i++) await f.tick(at + i * 2_600);
  assert.ok(f.ids('awemes').includes(accountId));
  const failedAt = f.state.at;
  const stale = f.view([accountId]);
  assert.deepEqual(stale.accounts[0].awemes, []);
  assert.deepEqual(stale.rooms, []);
  assert.equal(stale.accounts[0].stale, true);
  assert.equal(stale.health.directory.retrying, 1);
  assert.ok(!f.ids('rooms').includes(accountId));
  f.state.failures.clear();
  await f.tick(failedAt + 4_999);
  assert.equal(f.ids('awemes').filter(key => key === accountId).length, 1);
  const blocked = f.hold('awemes/' + accountId);
  const recovery = f.tick(failedAt + 5_000);
  await blocked.arrived.promise;
  const otherRooms = () => f.state.calls.filter(call => call.at === failedAt + 5_000 && call.kind === 'rooms');
  const deadline = performance.now() + 700;
  while (otherRooms().length < 3 && performance.now() < deadline) await delay(2);
  assert.equal(otherRooms().length, 3);
  blocked.release.resolve();
  await recovery;
  assert.equal(otherRooms().length, 4);
  assert.equal(f.ids('awemes').filter(key => key === accountId).length, 2);
  assert.equal(f.ids('rooms').filter(key => key === accountId).length, 1);
  assert.deepEqual(f.view([accountId]).rooms, []);
  assert.equal(f.view([accountId]).accounts[0].awemes.length, 3);
  assert.equal(f.view([accountId]).health.directory.retrying, 0);
  assert.equal(f.ids('detail').length, 0);
});

async function measureDetails(f, durations) {
  for (const duration of durations) {
    f.center.invalidate({accountId: first});
    const block = f.hold('detail/' + first);
    const pending = f.tick(f.state.at + 1);
    await block.arrived.promise;
    f.state.at += duration;
    block.release.resolve();
    await pending;
    assert.equal(f.view([first]).accounts[0].detailAt, f.state.at);
  }
}

async function startLiveDetails(f, rows, at) {
  const ids = rows.map(row => row.accountId);
  for (const [index, row] of rows.entries()) {
    live(row, index);
    row.spendFen = 100 + index;
  }
  f.center.refresh(device, ids, ids);
  for (let i = 0; i < rows.length; i += 4) await f.tick(at);
  assert.deepEqual(f.view(ids).accounts.map(row => row.detailAt), ids.map(() => at));
  f.state.calls.length = 0;
}

async function leaseFixture(t, count, initial = count) {
  const rows = dataset(count);
  const ids = rows.map(row => row.accountId);
  const controls = new Set(ids);
  const f = await fixture(t, rows, undefined, controls);
  await populate(f, rows);
  await startLiveDetails(f, rows.slice(0, initial), start);
  const dispatch = (index, action, extra) => f.operations.dispatch(device, {
    action, accountId: ids[index], roomId: id(5000 + index), leaseId: id(8000 + index), ...extra,
  });
  const claim = (index, durationMinutes = 10) => dispatch(index, 'claimManaged', {durationMinutes, maxActions: 1,
    targets: [{edition: 'standard', id: ids[index], enable: false, pause: true}]});
  async function run(elapsed) {
    f.state.launched = [];
    await f.tick(start + elapsed);
    return f.state.launched.filter(row => row.kind === 'detail').map(row => row.args[0]);
  }
  return {f, ids, rows, controls, run, claim, dispatch};
}

test('四个托管户满 80 秒才优先采集，连续两户后按原顺序继续，续租不追加明细', async t => {
  const {f, ids, run, claim, dispatch} = await leaseFixture(t, 16);
  const before = f.view(ids);
  for (const index of [15, 14, 13, 12]) assert.equal((await claim(index)).leaseUntil, start + 90_000);
  assert.deepEqual(f.view(ids), before);
  assert.deepEqual(await run(79_999), ids.slice(0, 4));
  for (const index of [15, 14, 13, 12, 13]) {
    assert.equal((await dispatch(index, 'renewManaged')).leaseUntil, start + 169_999);
  }
  assert.deepEqual(await run(80_000), [id(12), id(13), id(4), id(5)]);
  assert.deepEqual(await run(80_001), [id(14), id(15), id(6), id(7)]);
  assert.deepEqual(await run(80_002), ids.slice(8, 12));
  assert.deepEqual(await run(80_003), []);
  assert.deepEqual(await run(99_998), []);
  assert.deepEqual(sorted(f.ids('detail')), ids);
  assert.deepEqual(sorted(f.ids('rooms')), ids);
  assert.deepEqual(f.ids('costs'), [ids]);
  assert.equal(f.ids('directory').length, 1);
  assert.equal(f.state.peakDetails, 2);
  assert.deepEqual(await run(99_999), ids.slice(0, 4));
});

test('托管户调度逐次复核主动释放、撤权、短租约到期与租约心跳截止，失效后立即回到原队列', async t => {
  const {f, ids, controls, run, claim, dispatch} = await leaseFixture(t, 16);
  for (const index of [11, 12, 13, 14, 15]) await claim(index, index === 11 ? 1 : 10);
  f.state.at = start + 59_999;
  assert.equal((await dispatch(12, 'releaseManaged')).leaseUntil, null);
  controls.delete(id(13));
  await dispatch(15, 'renewManaged');
  assert.deepEqual(f.operations.managedAccounts(device, f.state.at), new Set([id(11), id(14), id(15)]));
  assert.deepEqual(await run(90_000), [id(15), first, id(1), id(2)]);
  assert.deepEqual(f.operations.managedAccounts(device, f.state.at), new Set([id(15)]));
  assert.equal((await dispatch(15, 'releaseManaged')).leaseUntil, null);
  assert.deepEqual(await run(90_001), ids.slice(3, 7));
  assert.deepEqual(await run(90_002), ids.slice(7, 11));
  assert.deepEqual(await run(90_003), ids.slice(11, 15));
  assert.deepEqual(sorted(f.ids('detail')), ids);
});

test('多场托管仍保留普通户份额，同轮明细在途时释放的其他租约即时退出优先队列', {timeout: 15_000}, async t => {
  const {f, ids, run, claim, dispatch} = await leaseFixture(t, 104, 96);
  for (let i = 84; i < 96; i++) await claim(i);
  assert.deepEqual(await run(80_000), [84, 85, 0, 86, 87, 1, 88, 2].map(id));
  const block = f.hold('detail');
  const next = run(80_001);
  try {
    await block.arrived.promise;
    for (let i = 91; i < 96; i++) await dispatch(i, 'releaseManaged');
  } finally {
    block.release.resolve();
  }
  assert.deepEqual(await next, [89, 90, 3, 4, 5, 6, 7, 8].map(id));
  for (let elapsed = 80_002; elapsed <= 80_011; elapsed++) assert.equal((await run(elapsed)).length, 8);
  assert.deepEqual(sorted(f.ids('detail')), ids.slice(0, 96));
  assert.deepEqual(sorted(f.ids('rooms')), ids.slice(0, 96));
  assert.deepEqual(sorted(f.ids('costs').flat()), ids);
  assert.equal(f.state.peakDetails, 2);
});

test('新开播普通户的首次明细先于到期托管户，未查批次和每轮名额不变', async t => {
  const {f, ids, rows, claim, run} = await leaseFixture(t, 12, 4);
  for (let i = 0; i < 4; i++) await claim(i);
  for (let i = 4; i < rows.length; i++) {
    live(rows[i], i);
    rows[i].spendFen = 100 + i;
  }
  assert.deepEqual(await run(80_000), ids.slice(4, 8));
  assert.deepEqual(await run(80_001), ids.slice(8, 12));
  assert.deepEqual(await run(80_002), ids.slice(0, 4));
  assert.deepEqual(sorted(f.ids('detail')), ids);
  assert.deepEqual(sorted(f.ids('rooms')), ids);
  assert.ok(f.view(ids).accounts.every(row => !row.stale));
});

test('手动刷新和 SPI 先于托管明细，同批托管户按最早完整回执排序', async t => {
  const {f, ids, claim, run} = await leaseFixture(t, 20);
  f.center.refresh(device, ids, [id(12), id(13)]);
  assert.deepEqual(await run(5_000), [id(12), id(13)]);
  for (const index of [12, 13, 14, 15]) await claim(index);
  f.center.refresh(device, ids, [id(18)]);
  f.center.invalidate({accountId: id(19)});
  assert.deepEqual(await run(85_000), [id(18), id(19), id(14), first]);
  assert.deepEqual(await run(85_001), [id(15), id(12), id(1), id(2)]);
  assert.deepEqual(await run(85_002), [id(13), id(3), id(4), id(5)]);
  assert.equal(f.view(ids).health.directory.pending, 0);
  assert.equal(f.state.peakDetails, 2);
});

async function staggeredCosts(t, count, preparedAt, at) {
  const {f, ids, rows, run, claim, dispatch} = await leaseFixture(t, count + 4, count);
  const selected = ids.slice(count - 4, count);
  for (const row of rows.slice(0, count)) row.spendFen += 1_000;
  const refreshed = await run(171_000);
  assert.equal(refreshed.length, 8);
  f.center.refresh(device, ids, selected);
  const initial = await run(preparedAt);
  assert.deepEqual(initial.filter(key => selected.includes(key)), selected);
  refreshed.push(...initial);
  for (let i = count - 4; i < count; i++) await claim(i);
  for (const time of [211_000, 240_000, at - 30_000, 270_000]) {
    const batch = await run(time);
    assert.equal(batch.length, 8);
    refreshed.push(...batch);
  }
  for (let i = count - 4; i < count; i++) await dispatch(i, 'renewManaged');
  assert.equal(new Set(refreshed).size, 48);
  const {accounts} = f.view(ids);
  const waiting = accounts.slice(0, count - 4).filter(row => !refreshed.includes(row.accountId));
  assert.equal(waiting.length, count - 48);
  assert.ok(waiting.every(row => row.detailAt === start && row.costAt === start + at - 30_000));
  assert.ok(accounts.slice(count - 4, count).every(row =>
    row.detailAt === start + preparedAt && row.costAt === start + 270_000));
  f.state.calls.length = 0;
  return {f, ids, run, selected, waiting};
}

test('普通户明细已满 281.37 秒且正在查日报，82.91 秒的托管明细让出本轮名额', async t => {
  const at = 281_370;
  const {f, ids, run, selected} = await staggeredCosts(t, 100, 198_460, at);
  const blocked = f.hold('costs');
  const pending = run(at);
  try {
    await blocked.arrived.promise;
    assert.ok(f.state.launched.every(row => row.kind !== 'detail'));
  } finally {
    blocked.release.resolve();
  }
  assert.deepEqual(await pending, ids.slice(44, 52));
  assert.deepEqual(f.ids('costs'), [[...ids.slice(0, 96), ...ids.slice(100)]]);
  assert.ok(f.view(selected).accounts.every(row => row.detailAt === start + 198_460));
  assert.equal(f.state.peakDetails, 2);
});

test('普通户日报在途且明细将过期，托管户进入保护窗口仍立即启动明细', async t => {
  const at = 299_000;
  const {f, run, selected} = await staggeredCosts(t, 100, 199_000, at);
  const blocked = f.hold('costs');
  try {
    assert.deepEqual(await run(at), selected);
    assert.equal(f.ids('costs').length, 1);
    assert.ok(f.view(selected).accounts.every(row => row.detailAt === start + at));
  } finally {
    blocked.release.resolve();
  }
});

test('慢日报只影响当轮例行明细，SPI 立即采集，下一轮其他可查户继续且不重发日报', async t => {
  const at = 281_370;
  const {f, run, selected} = await staggeredCosts(t, 100, 198_460, at);
  f.center.invalidate({accountId: selected[0]});
  const blocked = f.hold('costs');
  try {
    assert.deepEqual(await run(at), selected.slice(0, 1));
    assert.deepEqual(await run(at + 1_000), selected.slice(1));
    assert.equal(f.ids('costs').length, 1);
  } finally {
    blocked.release.resolve();
  }
});

test('首批日报较慢时第二批已核实的活跃户按原有名额读取明细', async t => {
  const at = 281_370;
  const {f, ids, run, waiting} = await staggeredCosts(t, 200, 198_460, at);
  const second = waiting.map(row => row.accountId).filter(key => ids.slice(100, 196).includes(key));
  const blocked = f.hold('costs/' + first);
  try {
    assert.deepEqual(await run(at), second.slice(0, 8));
    assert.deepEqual(sorted(f.ids('costs').flat()), [...ids.slice(0, 196), ...ids.slice(200)]);
    assert.equal(f.state.peakDetails, 2);
  } finally {
    blocked.release.resolve();
  }
});

test('普通户比四个托管户早两秒到期，先查普通户，临近托管截止再按份额交错回读', async t => {
  const {f, ids, rows, claim, run} = await leaseFixture(t, 24);
  await measureDetails(f, Array(4).fill(4_250));
  const baseline = 18_000;
  await startLiveDetails(f, rows, start + baseline);
  for (const row of rows) row.spendFen += 100;
  f.center.refresh(device, ids, ids.slice(20));
  assert.deepEqual(await run(baseline + 182_000), ids.slice(20));
  assert.deepEqual(await run(baseline + 242_000), ids.slice(0, 4));
  for (let i = 20; i < 24; i++) await claim(i);
  assert.deepEqual(await run(baseline + 262_000), ids.slice(4, 8));
  assert.deepEqual(await run(baseline + 267_000), ids.slice(8, 12));
  assert.deepEqual(await run(baseline + 272_000), ids.slice(12, 16));
  assert.deepEqual(await run(baseline + 282_000), [20, 21, 16, 17].map(id));
  assert.deepEqual(await run(baseline + 286_000), [22, 23, 18, 19].map(id));
  const view = f.view(ids);
  assert.ok(view.accounts.every(row => !row.stale));
  assert.deepEqual(view.accounts.slice(20).map(row => row.detailAt - start - baseline - 182_000),
    [100_000, 100_000, 104_000, 104_000]);
  assert.deepEqual(sorted(f.ids('detail')), ids.flatMap((key, i) => i < 20 ? [key] : [key, key]));
  assert.equal(f.state.peakDetails, 2);
});

test('普通户距过期只余十秒时按原截止时间先读，托管户仍在 120 秒内完成', async t => {
  const {f, ids, claim, run} = await leaseFixture(t, 12);
  f.center.refresh(device, ids, ids.slice(8));
  assert.deepEqual(await run(210_000), ids.slice(8));
  for (const index of [8, 9, 10, 11]) await claim(index);
  assert.deepEqual(await run(290_000), ids.slice(0, 4));
  assert.deepEqual(await run(298_000), ids.slice(4, 8));
  assert.deepEqual(await run(298_001), ids.slice(8));
  assert.ok(f.view(ids).accounts.every(row => row.detailAt >= start + 290_000));
});

test('普通户成批过期时仍按份额为四个托管户留出回读时间，过期读数保持未知', async t => {
  const {f, ids, rows, claim, run, dispatch} = await leaseFixture(t, 32);
  for (const row of rows) row.spendFen += 100;
  f.center.refresh(device, ids, ids.slice(28));
  assert.deepEqual(await run(203_000), ids.slice(28));
  assert.deepEqual(await run(270_000), ids.slice(0, 4));
  for (let i = 28; i < 32; i++) await claim(i);
  assert.deepEqual(await run(303_000), [28, 29, 4, 5].map(id));
  assert.deepEqual(await run(307_000), [30, 31, 6, 7].map(id));
  assert.ok(f.view(ids.slice(8, 28)).accounts.every(row => row.stale && row.detailAt === null && row.detail === null));
  for (let i = 0; i < 5; i++) assert.deepEqual(await run(308_000 + i), ids.slice(8 + 4 * i, 12 + 4 * i));
  await run(308_005);
  f.state.at = start + 323_818;
  for (let i = 28; i < 32; i++) assert.equal((await dispatch(i, 'renewManaged')).leaseUntil, start + 413_818);
  assert.deepEqual(f.view(ids.slice(28)).accounts.map(row => row.detailAt - start - 203_000),
    [100_000, 100_000, 104_000, 104_000]);
  assert.ok(f.view(ids).accounts.every(row => !row.stale));
});

test('目录复核耗时 8.5 秒且临近普通户截止时，托管户在复核前分批完成，临界明细复核后补读',
  {timeout: 10_000}, async t => {
    const {f, ids, claim, run} = await leaseFixture(t, 24);
    await measureDetails(f, Array(4).fill(4_250));
    assert.deepEqual(await run(170_000), ids.slice(1, 5));
    f.center.refresh(device, ids, ids.slice(20));
    assert.deepEqual(await run(209_000), ids.slice(20));
    async function verifyDirectory(offset) {
      const block = f.hold('directory');
      const pending = run(offset);
      await block.arrived.promise;
      f.state.at += 8_500;
      block.release.resolve();
      const batch = await pending;
      assert.equal(f.center.health().directoryAt, start + offset + 8_500);
      return batch;
    }
    assert.deepEqual(await verifyDirectory(236_500), ids.slice(5, 9));
    for (let i = 20; i < 24; i++) await claim(i);
    assert.deepEqual(await run(296_001), [20, 21, 9, 10].map(id));
    assert.deepEqual(await run(299_000), [22, 23, 11, 12].map(id));
    assert.deepEqual(await run(300_501), []);
    assert.equal(f.view([id(13)]).accounts[0].detailAt, null);
    assert.deepEqual(await verifyDirectory(305_000), ids.slice(13, 17));
    assert.deepEqual(f.view(ids.slice(20)).accounts.map(row => row.detailAt - start - 209_000),
      [87_001, 87_001, 90_000, 90_000]);
    assert.equal(f.ids('directory').length, 3);
    assert.equal(f.state.peakDetails, 2);
  });

for (const after of [false, true]) {
  test('四户错峰，第四户在第 1037 秒目录复核' + (after ? '前遇 SPI，复核后首批补读' : '前完成明细'),
    {timeout: 10_000}, async t => {
      const {f, rows, ids, run, claim, dispatch} = await leaseFixture(t, 32);
      const offset = 731_000;
      const detail = ['detail/' + id(31), 4_250];
      const directory = ['directory', 8_400];
      async function readAt(at, ...steps) {
        let block = steps.length && f.hold(steps[0][0]);
        const pending = run(at - offset);
        for (const [index, [kind, duration]] of steps.entries()) {
          await Promise.race([block.arrived.promise, pending.then(() => assert.fail('本轮没有发起 ' + kind))]);
          f.state.at += duration;
          block.release.resolve();
          if (index + 1 < steps.length) block = f.hold(steps[index + 1][0]);
        }
        return pending;
      }
      await measureDetails(f, Array(4).fill(4_250));
      for (const row of rows) row.spendFen += 100;
      await readAt(901_000);
      f.center.refresh(device, ids, ids.slice(28));
      assert.deepEqual(await readAt(935_300), ids.slice(28));
      await readAt(968_600, directory);
      assert.equal(f.center.health().directoryAt, start + 977_000 - offset);
      for (let i = 28; i < 32; i++) await claim(i);
      for (const [index, at] of [[28, 1_018_700], [29, 1_019_100]]) {
        f.center.invalidate({accountId: id(index)});
        assert.equal((await readAt(at))[0], id(index));
        assert.equal(f.view([id(31)]).accounts[0].detailAt, start + 935_300 - offset);
      }
      f.center.invalidate({accountId: id(30)});
      if (after) {
        for (const accountId of ids.slice(24, 27)) f.center.invalidate({accountId});
        assert.deepEqual(sorted(await readAt(1_028_200)), [24, 25, 26, 30].map(id));
        assert.equal((await readAt(1_037_000, directory, detail))[0], id(31));
      } else {
        assert.deepEqual((await readAt(1_028_200, detail)).slice(0, 2), [id(30), id(31)]);
        await readAt(1_037_000, directory);
      }
      assert.equal(f.center.health().directoryAt, start + 1_045_400 - offset);
      const last = f.view([id(31)]).accounts[0].detailAt;
      assert.equal(last - (start + 935_300 - offset), after ? 114_350 : 97_150);
      assert.equal(f.ids('detail').filter(key => key === id(31)).length, 2);
      for (let i = 0; i < 4; i++) await readAt(1_051_000 + i);
      f.state.at = start + 1_056_100 - offset;
      for (let i = 28; i < 32; i++) assert.equal((await dispatch(i, 'renewManaged')).leaseUntil, f.state.at + 90_000);
      assert.equal(f.view([id(31)]).accounts[0].detailAt, last);
      assert.equal(f.state.peakDetails, 2);
    });
}

test('托管明细遇单户接口限流仍遵守等待期，保留其他户和场次采集，过期证据不续租', async t => {
  const {f, ids, claim, run, dispatch} = await leaseFixture(t, 12);
  f.state.at = start + 60_000;
  await claim(10);
  await claim(11);
  f.state.failures.set('detail/' + id(10), {apiPath: oceanPaths.standard, code: 40130,
    headers: {'X-RateLimit-RetryIn': '75'}});
  assert.deepEqual(await run(80_000), [id(10), id(11), first, id(1)]);
  f.state.failures.clear();
  assert.deepEqual(f.view(ids).health.collection.details, {total: 12, throttled: 1});
  assert.equal(f.view([id(10)]).accounts[0].detailAt, null);
  f.center.invalidate({accountId: id(10)});
  assert.deepEqual(await run(80_001), ids.slice(2, 6));
  assert.deepEqual(await run(80_002), ids.slice(6, 10));
  assert.deepEqual(sorted(f.ids('rooms')), ids);
  assert.equal(f.center.health().throttled, false);
  f.state.at = start + 120_000;
  await assert.rejects(dispatch(10, 'renewManaged'), {status: 409});
  assert.equal((await dispatch(11, 'renewManaged')).leaseUntil, start + 210_000);
  assert.equal((await run(154_999)).includes(id(10)), false);
  assert.equal(f.ids('detail').filter(key => key === id(10)).length, 1);
  assert.equal((await run(155_000))[0], id(10));
  assert.equal(f.view([id(10)]).accounts[0].detailAt, start + 155_000);
  assert.deepEqual(f.operations.managedAccounts(device, f.state.at), new Set([id(11)]));
});

for (const [description, durations, reserve] of [
  ['不足四笔非零耗时照常启动', [5_000, 5_000, 5_000, 0, 0], 0],
  ['短请求至少预留三秒', [100, 150, 200, 250], 3_000],
  ['第九十百分位另加二百五十毫秒', [...Array(8).fill(500), 4_750, 9_000], 5_000],
  ['慢请求最多预留八秒', [200, 500, 1_000, 9_000], 8_000],
  ['仅保留最近三十二笔', [...Array(4).fill(5_000), ...Array(32).fill(100)], 3_000],
]) {
  test('目录复核前的例行明细按本进程完整读取耗时调度，' + description, {timeout: 10_000}, async t => {
    const rows = dataset(2);
    const f = await fixture(t, rows);
    await populate(f, rows);
    await measureDetails(f, durations);
    const boundary = start + 60_000 - (reserve || 2);
    await startLiveDetails(f, rows, boundary - 20_000);
    f.center.invalidate({accountId: id(1)});
    await f.tick(boundary - 19_999);
    f.state.calls.length = 0;
    await f.tick(boundary);
    assert.deepEqual(f.ids('detail'), [first]);
    await f.tick(boundary + 1);
    assert.deepEqual(f.ids('detail'), reserve ? [first] : [first, id(1)]);
    assert.equal(f.ids('directory').length, 0);
    await f.tick(start + 60_000);
    assert.equal(f.ids('directory').length, 1);
    assert.deepEqual(f.ids('detail'), [first, id(1)]);
    assert.equal(f.view([id(1)]).accounts[0].detailAt, reserve ? start + 60_000 : boundary + 1);
  });
}

for (const reason of ['读取不完整', '重启', '超过五分钟', '跨北京日']) {
  test('明细耗时样本因' + reason + '不足四笔，复核前仍执行例行查询', {timeout: 10_000}, async t => {
    const rows = dataset(1);
    const f = await fixture(t, rows);
    const origin = reason === '跨北京日' ? midnight - 30_000 : start;
    f.state.at = origin;
    await populate(f, rows);
    await measureDetails(f, [1_000, 1_000, 1_000]);
    rows[0].partial = reason === '读取不完整';
    await measureDetails(f, [5_000]);
    assert.equal(f.view([first]).accounts[0].detailPartial, rows[0].partial);
    rows[0].partial = false;
    if (reason === '重启') await f.restart();
    const next = origin + (reason === '超过五分钟' ? 300_000 : 60_000);
    await f.tick(next);
    await startLiveDetails(f, rows, next + 39_999);
    await f.tick(next + 59_999);
    assert.deepEqual(f.ids('detail'), [first]);
    assert.equal(f.view([first]).accounts[0].detailAt, next + 59_999);
  });
}

test('慢明细临近复核仅推迟例行请求，主动刷新、通知和新关注优先，撤权后分批补齐', {timeout: 10_000}, async t => {
  const rows = dataset(9), ids = rows.map(row => row.accountId);
  const f = await fixture(t, rows);
  await populate(f, rows);
  await measureDetails(f, [4_750, 4_750, 4_750, 4_750]);
  const prior = start + 35_001;
  await startLiveDetails(f, rows, prior);
  for (const elapsed of [55_001, 56_000, 57_000]) await f.tick(start + elapsed);
  assert.deepEqual(sorted(f.ids('rooms')), ids);
  assert.deepEqual(f.ids('detail'), []);
  assert.ok(f.view(ids).accounts.every(row => row.detailAt === prior));
  assert.equal(f.view(ids).health.directory.retrying, 0);
  f.center.refresh(device, ids, [id(6)]);
  f.center.invalidate({accountId: id(7)});
  f.center.watch(device, ids, [id(8)]);
  await f.tick(start + 59_999);
  assert.deepEqual(sorted(f.ids('detail')), ids.slice(6));
  assert.deepEqual(f.view([first]).accounts.map(row => row.detailAt), [prior]);
  assert.equal(f.view(ids).health.directory.pending, 0);
  f.state.calls.length = 0;
  rows.splice(5, 1);
  await f.tick(start + 60_000);
  assert.equal(f.state.calls[0].kind, 'directory');
  assert.deepEqual(f.view([id(5)]).accounts, []);
  assert.equal(f.ids('detail').length, 4);
  await f.tick(start + 60_001);
  assert.deepEqual(sorted(f.ids('detail')), ids.slice(0, 5));
  assert.ok(f.view(ids.slice(0, 5)).accounts.every(row => row.detailAt >= start + 60_000));
  assert.ok(f.view(ids.slice(6)).accounts.every(row => row.detailAt === start + 59_999));
  assert.equal(f.state.peakDetails, 2);
  assert.ok(f.state.peak <= 4);
});

test('复核前首次、失败、过期及不完整的活跃户明细照常读取，完整户等目录重新确认', {timeout: 10_000}, async t => {
  const rows = dataset(5), ids = rows.map(row => row.accountId);
  const f = await fixture(t, rows);
  f.state.at = start - 245_000;
  await populate(f, rows);
  f.center.invalidate({accountId: id(4)});
  await f.center.tick();
  assert.equal(f.view([id(4)]).accounts[0].detailAt, start - 245_000);
  await f.tick(start);
  await measureDetails(f, [500, 1_000, 2_000, 5_000]);
  f.center.invalidate({accountId: id(2)});
  await f.tick(start + 23_000);
  rows[1].partial = true;
  f.state.failures.set('detail/' + id(2), {status: 503});
  f.center.refresh(device, ids, ids.slice(0, 3));
  await f.tick(start + 24_000);
  assert.equal(f.view(ids).accounts[1].detailPartial, true);
  assert.equal(f.view(ids).health.directory.retrying, 1);
  rows[1].partial = false;
  f.state.failures.clear();
  for (const row of rows) row.spendFen = 100;
  f.state.calls.length = 0;
  await f.tick(start + 59_000);
  assert.deepEqual(sorted(f.ids('detail')), ids.slice(1));
  assert.equal(f.view(ids).health.directory.retrying, 0);
  assert.equal(f.view([first]).accounts[0].detailAt, start + 24_000);
  assert.ok(f.view(ids.slice(1)).accounts.every(row => row.detailAt === start + 59_000 && !row.detailPartial));
  f.state.failures.set('directory', {status: 503});
  await f.tick(start + 60_000);
  assert.deepEqual(f.view(ids).accounts, []);
  assert.equal(f.ids('detail').length, 4);
  f.state.failures.clear();
  await f.tick(start + 65_000);
  assert.equal(f.ids('detail').length, 5);
  assert.equal(f.view([first]).accounts[0].detailAt, start + 65_000);
});

test('目录复核前推迟非紧急明细，在播户和明确刷新仍按时采集，复核后继续原户', async t => {
  const rows = dataset(3);
  rows[0].spendFen = 250;
  live(rows[1], 1);
  const f = await fixture(t, rows);
  for (const seconds of [0, 320, 390, 460]) await f.tick(start + seconds * 1_000);
  const before = f.view([first]).accounts[0].detailAt;
  assert.equal(before, start + 320_000);
  f.state.calls.length = 0;
  f.center.invalidate({accountId: id(2)});
  await f.tick(start + 500_000);
  assert.equal(f.ids('directory').length, 0);
  assert.deepEqual(sorted(f.ids('detail')), [id(1), id(2)]);
  assert.equal(f.view([first]).accounts[0].detailAt, before);
  await f.tick(start + 520_000);
  assert.equal(f.ids('directory').length, 1);
  assert.equal(f.ids('detail').filter(key => key === first).length, 1);
  assert.equal(f.view([first]).accounts[0].detailAt, start + 520_000);
});

test('非名册号按当日消耗变化、曾经在播、订单窗口和小范围授权查证，同户漏行只用作调度提示', {
  timeout: 15_000,
}, async t => {
  const rows = dataset(304);
  const groups = ['changed', 'ordered', 'earlier', 'small', 'unique'];
  for (const [index, row] of rows.entries()) {
    const awemeId = index >= 275 && index < 294 ? groups[Math.floor((index - 275) / 5)] :
      index === 303 ? 'unique' : 'wide';
    row.awemes[2] = {awemeId, name: '合成主播' + awemeId};
  }
  live(rows[280], 600);
  Object.assign(rows[280].rooms[0], {status: 'END', startedAt: start - 10_000, endedAt: start});
  live(rows[285], 601);
  rows[299].spendFen = 600;
  const f = await fixture(t, rows);
  f.state.orderNames = {ordered: '合成业务姓名'};
  await f.restart();
  await populate(f, rows);
  assert.equal(f.view([id(280)]).rooms[0].orderCount, 3);
  rows[285].rooms = [];
  f.center.refresh(device, [id(285)], [id(285)]);
  await f.tick(start + 1_000);
  assert.deepEqual(f.view([id(285)]).rooms, []);
  f.state.orderNames = {};
  await f.restart();
  rows[275].spendFen = 100;
  rows[299].spendFen = null;
  for (const index of [275, 277, 279]) live(rows[index], 610);
  f.state.calls.length = 0;
  const at = start + 360_000;
  for (let round = 0; round < 8; round++) await f.tick(at + round * 2_600);
  const checked = new Set(f.ids('rooms'));
  assert.deepEqual(rows.slice(275, 294).filter(row => !checked.has(row.accountId)), []);
  assert.ok(checked.has(id(303)));
  assert.ok(checked.has(id(299)));
  const full = f.view(rows.map(row => row.accountId));
  assert.deepEqual(full.rooms.find(room => room.roomId === id(5610)).accountIds, [id(275), id(277), id(279)]);
  assert.ok(!full.rooms.some(room => room.roomId === id(5601)));
  assert.deepEqual(f.view([id(276)]).rooms, []);
  assert.equal(f.view([id(299)]).accounts[0].costAt, null);
  assert.equal(f.view([id(299)]).accounts[0].costFen, null);
  assert.ok(checked.has(first));
  assert.ok(checked.size < 70);
  assert.deepEqual(sorted(new Set(f.ids('detail'))), [id(275), id(277), id(279)]);
});

test('首次开播晚于同号空场回执，只在原配额中补查一次其他同号户，全户通用号不触发连查', {
  timeout: 15_000,
}, async t => {
  const rows = dataset(304);
  const peers = rows.slice(-4);
  const ids = peers.map(row => row.accountId);
  for (const row of peers) row.awemes[2] = {awemeId: 'new_session', name: '合成新场'};
  const f = await fixture(t, rows);
  await populate(f, rows);
  peers[0].spendFen = 500;
  for (const index of [0, 2]) {
    live(peers[index], 800);
    peers[index].rooms[0].startedAt = start + 15_000;
  }
  await f.tick(start + 31_000);
  await f.tick(start + 33_600);
  assert.deepEqual(sorted(f.ids('rooms')), ids);
  assert.deepEqual(f.view(ids).rooms[0].accountIds, [ids[0], ids[2]]);
  assert.deepEqual(f.view([ids[1]]).rooms, []);
  assert.deepEqual(sorted(f.ids('detail')), [ids[0], ids[2]]);
  f.state.calls.length = 0;
  await f.tick(start + 59_000);
  await f.tick(start + 61_600);
  assert.deepEqual(sorted(f.ids('rooms')), [ids[0], ids[2]]);
  assert.deepEqual(sorted(f.ids('detail')), [ids[0], ids[2]]);
});
