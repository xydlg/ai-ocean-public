import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createOrderBinding} from '../src/orgbravo/center-rooms.mjs';
import {readRooms} from '../src/orgbravo/ocean-live.mjs';
import {createServerOrders} from '../src/orgbravo/server-orders.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {createTimeline} from '../src/orgbravo/timeline.mjs';

const initial = Date.parse('2026-12-12T16:10:00+08:00');
const minute = 60_000;
const a = '98765432100000000000000000000001';
const b = '98765432100000000000000000000002';
const roomId = '98765432100000000001';
const awemeId = '合成抖音号甲';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'td-timeline-'));
  const path = join(directory, 'timeline.sqlite');
  let db, timeline, at = initial;
  function open() {
    db = new DatabaseSync(path);
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
    timeline = createTimeline({db, now: () => at});
  }
  t.after(() => {
    try { db?.close(); }
    finally { rmSync(directory, {recursive: true, force: true}); }
  });
  open();
  return {
    get db() { return db; },
    restart() { db.close(); open(); },
    record(state) { at = state.asOf; timeline.record(state); },
    setTime(time) { at = time; },
    view(state, readFull) { timeline.attach(state, readFull); return state.rooms[0]?.trend; },
    rows: () => db.prepare('SELECT * FROM td_timeline ORDER BY at').all(),
  };
}

function room(at, accountIds) {
  const elapsed = Math.floor((at - initial) / minute);
  return {roomId, awemeId, accountIds, status: 'LIVING', startedAt: initial, endedAt: null,
    observedAt: at, sessionSpendFen: elapsed * 101, orderCount: elapsed, ordersAt: at, partial: false};
}

function snapshot(at, rooms) {
  const accounts = new Map();
  for (const row of rooms) {
    for (const accountId of row.accountIds) {
      if (!accounts.has(accountId)) accounts.set(accountId, {accountId, awemes: []});
      accounts.get(accountId).awemes.push({awemeId: row.awemeId});
    }
  }
  const n = accounts.size;
  return {company: 'orgbravo', version: '2.0', asOf: at, rooms, accounts: [...accounts.values()], watch: [],
    health: {directoryReady: true, directoryAt: at, ordersEnabled: true, directory: {accounts: n, awemes: n, rooms: n}}};
}

function point(at, sessionSpendFen, orderCount, partial) {
  return {at, sessionSpendFen, orderCount, partial};
}

function during(at, rooms) {
  const state = snapshot(at, rooms);
  state.health.directoryAt = initial;
  return state;
}

test('旧键保留原值，独立调用与中心绑定分别计算场次键，禁止按当前身份认领旧样本', t => {
  const f = fixture(t);
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const oldScope = digest([roomId, awemeId, initial, [a, b]]);
  f.db.prepare('INSERT INTO td_timeline VALUES(?,?,?,?,?)').run(oldScope, initial, 999, 99, 0);
  f.restart();
  const live = {...room(initial, [b, a]), anchorId: '9007199254740993', sessionSpendFen: 123, orderCount: 1};
  const state = () => snapshot(initial, [{...live}]);
  const key = binding => digest(['orgbravo:timeline:2', roomId, live.anchorId, awemeId, initial, [a, b], binding]);
  f.record(state());
  assert.deepEqual(f.view(state()), [point(initial, 123, 1, false)]);
  for (const anchorId of [null, '9007199254740992', '0', 9007199254740992]) {
    assert.equal(f.view(snapshot(initial, [{...live, anchorId}])), undefined);
  }
  const orderBinding = createOrderBinding({orderNames: {}, orderAnchorIds: undefined});
  const bound = createTimeline({db: f.db, now: () => initial, orderBinding});
  const current = snapshot(initial, [{...live, sessionSpendFen: 345, orderCount: null, ordersAt: null, partial: true}]);
  assert.equal(bound.attach(current).rooms[0].trend, undefined);
  bound.record(current);
  assert.deepEqual(bound.attach(current).rooms[0].trend, [point(initial, 345, null, true)]);
  assert.deepEqual(new Map(f.rows().map(row => [row.scope, [row.sessionSpendFen, row.orderCount]])), new Map([
    [oldScope, [999, 99]], [key('standalone'), [123, 1]], [key(orderBinding(live)), [345, null]],
  ]));
  assert.equal(f.rows().length, 3);
});

test('多场同时前进只核对一次完整快照，只读历史截止于最后持久化的样本', t => {
  const f = fixture(t);
  const second = '98765432100000000002';
  const other = '98765432100000000003';
  const rows = at => [
    {...room(at, [a]), sessionSpendFen: 100 + (at - initial) / 1000},
    {...room(at, [b]), roomId: second, awemeId: '合成抖音号乙', sessionSpendFen: 200 + (at - initial) / 1000},
    {...room(at, [other]), roomId: other, awemeId: '不可见的合成抖音号'},
  ];
  const view = at => during(at, rows(at).slice(0, 2));
  f.record(during(initial, rows(initial)));
  const previous = initial + 20_000;
  f.record(during(previous, rows(previous)));
  const at = initial + 45_000;
  f.setTime(at);
  const full = during(at, rows(at));
  const original = structuredClone(full);
  let reads = 0;
  const readFull = () => { reads++; return full; };
  const changes = f.db.prepare('SELECT total_changes() AS n');
  const before = changes.get().n;
  f.db.exec('PRAGMA query_only=ON');
  const expected = [[point(initial, 100, 0, false)], [point(initial, 200, 0, false)]];
  const unchanged = view(previous);
  f.view(unchanged, readFull);
  assert.deepEqual(unchanged.rooms.map(row => row.trend), expected);
  assert.equal(reads, 0);
  const fresh = view(at);
  assert.equal(f.view(fresh), undefined);
  f.view(fresh, readFull);
  assert.equal(reads, 1);
  assert.deepEqual(fresh.rooms.map(row => row.trend), expected);
  assert.equal(JSON.stringify(fresh).includes(other), false);
  assert.deepEqual(full, original);
  f.view(fresh, () => { reads++; return null; });
  assert.equal(reads, 2);
  assert.ok(fresh.rooms.every(row => !Object.hasOwn(row, 'trend')));
  assert.equal(f.view(view(at)), undefined);
  assert.deepEqual(f.view(view(previous)), expected[0]);
  assert.equal(changes.get().n, before);
});

test('无法核对当前全量归属、房间读数混合、订单权限改变或资料过期时隐藏历史', t => {
  const f = fixture(t);
  const at = initial + 35_000;
  const prior = {...room(initial, [a]), anchorId: '7001'};
  f.record(snapshot(initial, [prior]));
  f.setTime(at);
  const updated = {...prior, observedAt: at, ordersAt: at, sessionSpendFen: 80, orderCount: 2};
  const current = () => during(at, [{...updated}]);
  const proof = row => during(at, [{...updated, ...row}]);
  assert.deepEqual(f.view(current(), current), [point(initial, 0, 0, false)]);
  for (const change of [
    {accountIds: [a, b]}, {accountIds: [b]}, {accountIds: [a, a]}, {roomId: '991'},
    {startedAt: initial + 1}, {awemeId: '其他绑定号'}, {anchorId: '7002'}, {status: 'PAUSE'},
    {status: 'END', endedAt: at}, {observedAt: at - 1}, {observedAt: at + 1},
    {ordersAt: initial}, {orderCount: 1}, {sessionSpendFen: 800}, {partial: true},
    {ordersAt: null, orderCount: null, partial: true},
  ]) assert.equal(f.view(current(), () => proof(change)), undefined);
  for (const change of [
    state => { state.health.directoryAt++; },
    state => { state.health.directoryReady = false; },
    state => { state.health.directory.accounts++; },
    state => { state.health.ordersEnabled = false; },
    state => { state.health.collectorError = '合成采集错误'; },
    state => { state.asOf = at + 1; },
    state => { state.company = 'other'; },
    state => { state.demo = true; },
    state => { state.accounts[0].awemes = []; },
    state => { state.rooms.push({...updated}); },
    state => { state.rooms.length = 0; },
  ]) {
    const full = current();
    change(full);
    assert.equal(f.view(current(), () => full), undefined);
  }
  const noRead = () => assert.fail('观测无效或授权发生变化时不应补查');
  f.record(during(initial + 20_000, [{...prior, observedAt: initial + 20_000, ordersAt: initial + 15_000}]));
  f.setTime(at);
  for (const change of [
    {observedAt: initial + 19_999}, {ordersAt: initial}, {anchorId: '7002'}, {startedAt: initial + 1},
    {status: 'END', endedAt: at}, {status: 'PAUSE'}, {awemeId: '同名其他抖音号'}, {accountIds: [a, b]},
    {ordersAt: null, orderCount: null, partial: true},
  ]) assert.equal(f.view(proof(change), noRead), undefined);
  assert.equal(f.view(snapshot(at, [updated]), noRead), undefined);
  f.setTime(initial + 5 * minute);
  assert.equal(f.view(current(), noRead), undefined);
  assert.equal(f.rows().length, 1);
  const sameAnchor = time => snapshot(time, [{...room(time, [a]), anchorId: prior.anchorId}]);
  const renewed = initial + 45_000;
  f.record(sameAnchor(renewed));
  assert.deepEqual(f.rows().map(row => row.at), [initial]);
  const late = initial + 5 * minute;
  f.setTime(late);
  const active = sameAnchor(late);
  active.health.directoryAt = renewed;
  assert.equal(f.view(active, noRead), undefined);
  f.record(sameAnchor(late));
  f.record(sameAnchor(renewed));
  f.setTime(late);
  assert.equal(f.view(active, noRead), undefined);
});

test('只读消耗时核对完整户集合，新增未授权关联户或订单权限变化后旧趋势不可见', t => {
  const f = fixture(t);
  const at = initial + 30_000;
  const spend = (time, ids) => {
    const state = during(time, [{...room(time, ids), orderCount: null, ordersAt: null, partial: true}]);
    state.health.ordersEnabled = false;
    return state;
  };
  f.record(spend(initial, [a]));
  f.setTime(at);
  const view = spend(at, [a]);
  assert.deepEqual(f.view(view, () => spend(at, [a])), [point(initial, 0, null, true)]);
  assert.equal(f.view(view, () => spend(at, [a, b])), undefined);
  const changed = spend(at, [a]);
  changed.health.ordersEnabled = true;
  assert.equal(f.view(view, () => changed), undefined);
  assert.equal(f.view(changed, () => assert.fail('订单权限已变更')), undefined);
});

test('中心采集进行中，房间已经更新而实单仍在等待，只向全场授权设备返回已落盘历史', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'td-timeline-http-'));
  let at = initial, center, source;
  const now = () => at;
  const waiting = Promise.withResolvers(), resume = Promise.withResolvers();
  const ids = demoAccounts.map(account => account.accountId);
  const [first, second] = ids;
  const token = randomBytes(24).toString('hex');
  const device = {id: 'timeline-viewer', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: [first, second]};
  t.after(async () => {
    resume.resolve();
    try { await center?.close(); }
    finally {
      try { await source?.close(); }
      finally { rmSync(directory, {recursive: true, force: true}); }
    }
  });
  source = await startDemoSources({now, openedAt: initial - 635_000, standalone: true});
  let orderReads = 0;
  async function orders(queries) {
    orderReads++;
    const reply = await source.orders(queries);
    if (at > initial) {
      waiting.resolve(true);
      await resume.promise;
    }
    return reply;
  }
  center = await startCenter({directory, now, ocean: source.ocean, orders, devices: [device],
    collectionAccountIds: ids, intervalMs: 3_600_000});
  await center.center.tick();
  async function live() {
    const response = await fetch(center.url + '/api/state', {signal: AbortSignal.timeout(5_000),
      headers: {Authorization: 'Bearer ' + token, 'X-Orgbravo-Detail': 'summary'}});
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.health.timelineError, undefined);
    assert.equal(data.health.directoryAt, initial);
    assert.equal(JSON.stringify(data).includes(ids[2]), false);
    return data.rooms.find(row => row.status === 'LIVING');
  }
  const before = await live();
  assert.deepEqual(before.trend, [point(initial, before.sessionSpendFen, before.orderCount, false)]);
  const rows = () => center.db.prepare('SELECT * FROM td_timeline ORDER BY scope, at').all();
  const stored = rows();
  at += 30_000;
  const tick = center.center.tick();
  try {
    assert.equal(await Promise.race([waiting.promise, tick]), true, '采集轮次未等待订单回包');
    const updated = await live();
    assert.deepEqual(updated.accountIds, [first, second]);
    assert.equal(updated.observedAt, at);
    assert.equal(updated.ordersAt, initial);
    assert.ok(updated.sessionSpendFen > before.sessionSpendFen);
    assert.deepEqual(updated.trend, before.trend);
    center.replaceDevices([{...device, accountIds: [first]}]);
    const limited = await live();
    assert.deepEqual(limited.accountIds, [first]);
    assert.equal(limited.orderCount, null);
    assert.equal(limited.trend, undefined);
    assert.deepEqual(rows(), stored);
  } finally {
    resume.resolve();
    await tick;
  }
  center.replaceDevices([device]);
  const restored = await live();
  assert.deepEqual([restored.ordersAt, restored.orderCount, restored.trend], [initial, before.orderCount, before.trend]);
  assert.deepEqual(rows(), stored);
  const priorReads = orderReads;
  at += 1000;
  await center.center.tick();
  assert.equal(orderReads, priorReads + 1);
  const completed = await live();
  assert.equal(completed.ordersAt, at);
  assert.deepEqual(completed.trend, before.trend);
  assert.deepEqual(rows(), stored);
});

const businessA = '合成订单甲', businessB = '合成订单乙';
const crmA = '90071992547409921111', crmB = '90071992547409921112';

async function identityCenter(t) {
  const directory = mkdtempSync(join(tmpdir(), 'td-timeline-binding-'));
  const tokenFile = join(directory, 'synthetic-order-source');
  const token = randomBytes(24).toString('hex');
  const devices = [{id: 'viewer', tokenHash: createHash('sha256').update(token).digest('hex'), accountIds: [a]}];
  const data = {at: initial, listed: true, present: true, anchorId: '9007199254740992', spend: 100,
    endedAt: null, scans: 0, masked: false};
  const now = () => data.at;
  const beijing = at => new Date(at + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
  const paid = new Date(initial - 5_000).toISOString();
  const sources = {
    directory: () => [{accountId: data.listed ? a : b}],
    costs: () => data.listed ? [{accountId: a, spendFen: data.spend + 1000}] : [{accountId: b, spendFen: 0}],
    awemes: () => data.listed ? [{awemeId, name: '合成主播'}] : [],
    detail: () => ({standard: [], marketing: [], tasks: [], materials: [], partial: false}),
    rooms({page, page_size}) {
      const list = data.present ? [{room_id: roomId, anchor_id: data.anchorId, aweme_id: awemeId,
        room_status: data.endedAt === null ? 'LIVING' : 'END', room_create_time: beijing(initial - minute),
        room_finish_time: data.endedAt === null ? null : beijing(data.endedAt),
        fields: {std_ad_cost_amount_td: (data.spend / 100).toFixed(2)}}] : [];
      return {list, page_info: {page, page_size, total_page: list.length, total_number: list.length}};
    },
    orders({page, page_size, product_sns}) {
      data.scans++;
      const items = [crmA, crmB, crmB, crmB].map((anchorId, i) => ({
        id: 'event-' + i, source_system: 'orgbravo_crm', product_sn: product_sns[0], business_status: 0,
        external_user_id: 'synthetic-person', order_no: 'synthetic-order-' + i, order_time: paid, received_at: paid,
        order_detail: {operation: {anchorId, anchorName: data.masked ? '合*' : i ? businessB : businessA}},
      }));
      return {success: true, data: {page, page_size, total: items.length, has_more: false, items}};
    },
  };
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const source = sources[req.url.slice(1)];
    const value = source(chunks.length ? JSON.parse(Buffer.concat(chunks)) : null);
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(value));
  });
  let app, orders;
  async function close() {
    try { await app?.close(); }
    finally { await orders?.close(); }
  }
  t.after(async () => {
    try { await close(); }
    finally {
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
      rmSync(directory, {recursive: true, force: true});
    }
  });
  writeFileSync(tokenFile, randomBytes(32).toString('hex'), {mode: 0o400});
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const local = 'http://127.0.0.1:' + upstream.address().port + '/';
  const post = async (kind, body) => {
    const response = await fetch(local + kind, {method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000)});
    assert.equal(response.status, 200);
    return response.json();
  };
  const ocean = {
    directory: () => post('directory', null), costs: () => post('costs', null),
    awemes: () => post('awemes', null), detail: () => post('detail', null),
    rooms: (id, handles, day) => readRooms((path, params) => post('rooms', params), id,
      handles.map(awemeId => ({awemeId, name: '合成主播'})), day),
  };
  async function tick() {
    await app.center.tick();
    const changes = app.db.prepare('SELECT total_changes() AS n');
    const before = changes.get().n;
    const response = await fetch(app.url + '/api/state', {signal: AbortSignal.timeout(5000),
      headers: {Authorization: 'Bearer ' + token, 'X-Orgbravo-Detail': 'summary'}});
    assert.equal(response.status, 200);
    const state = await response.json();
    assert.equal(changes.get().n, before);
    assert.equal(state.health.directoryReady, true);
    assert.equal(state.health.timelineError, undefined);
    for (const value of [businessA, businessB, crmA, crmB, token]) assert.equal(JSON.stringify(state).includes(value), false);
    assert.doesNotMatch(JSON.stringify(state), /[a-f0-9]{64}/u);
    return state.rooms[0];
  }
  async function open(config) {
    await close();
    data.masked = config.orderAnchorIds !== undefined;
    orders = createServerOrders({tokenFile, now, orderAnchorIds: config.orderAnchorIds,
      fetchImpl: (target, init) => fetch(local + 'orders', init)});
    app = await startCenter({directory, devices, collectionAccountIds: [data.listed ? a : b], ocean,
      orders: orders.read, ...config, intervalMs: 3_600_000, now});
    return tick();
  }
  return {data, tick, open, rows: () => app.db.prepare('SELECT * FROM td_timeline ORDER BY at, scope').all(),
    cache: () => app.db.prepare('SELECT data FROM td_center_account WHERE accountId=?').all(a).map(row => JSON.parse(row.data).rooms)};
}

test('在播房间先清空再重启，或撤户再恢复，同场更换平台主播后均隔离原趋势', async t => {
  const {data, tick, open, rows, cache} = await identityCenter(t);
  const config = {orderNames: {[awemeId]: businessA}};
  const original = await open(config);
  assert.deepEqual(original.trend, [point(initial, 100, 1, false)]);
  const first = rows()[0];
  data.at += minute;
  data.anchorId = '9007199254740993';
  assert.equal(await open(config), undefined);
  assert.equal(cache()[0].failures, 1);
  assert.equal(cache()[0].rows[0].anchorId, original.anchorId);
  data.at += minute;
  data.present = false;
  assert.equal(await tick(), undefined);
  assert.deepEqual(cache()[0].rows, []);
  data.at += minute;
  data.present = true;
  data.spend = 300;
  const rebound = await open(config);
  assert.equal(rebound.anchorId, data.anchorId);
  assert.deepEqual(rebound.trend, [point(data.at, 300, 1, false)]);
  data.at += minute;
  data.listed = false;
  assert.equal(await open(config), undefined);
  assert.deepEqual(cache(), []);
  data.at += minute;
  data.listed = true;
  data.anchorId = '9007199254740994';
  data.spend = 500;
  const restored = await open(config);
  assert.equal(restored.anchorId, data.anchorId);
  assert.deepEqual(restored.trend, [point(data.at, 500, 1, false)]);
  data.at += minute;
  data.spend = 600;
  const same = await open({...config, anchorLabels: {[awemeId]: '合成展示名'}});
  assert.deepEqual(same.trend, [...restored.trend, point(data.at, 600, 1, false)]);
  assert.equal(rows().length, 4);
  assert.equal(new Set(rows().map(row => row.scope)).size, 3);
  assert.deepEqual(rows()[0], first);
});

test('重启更换订单姓名后立即独立采样，移除映射和恢复原姓名均只读对应历史', async t => {
  const {data, open, rows} = await identityCenter(t);
  const first = {orderNames: {[awemeId]: businessA}};
  const original = await open(first);
  assert.deepEqual(original.trend, [point(initial, 100, 1, false)]);
  data.at += 25_000;
  data.spend = 150;
  const rebound = await open({orderNames: {[awemeId]: businessB}});
  assert.equal(rebound.orderCount, 3);
  assert.deepEqual(rebound.trend, [point(data.at, 150, 3, false)]);
  data.at = initial + minute;
  data.spend = 200;
  const removed = await open({orderNames: {}});
  assert.equal(removed.ordersAt, null);
  assert.deepEqual(removed.trend, [point(data.at, 200, null, true)]);
  data.at += 30_000;
  data.spend = 300;
  const restored = await open(first);
  assert.deepEqual(restored.trend, [...original.trend, point(data.at, 300, 1, false)]);
  assert.deepEqual(rows().map(row => row.orderCount), [1, 3, null, 1]);
  assert.equal(new Set(rows().map(row => row.scope)).size, 3);
});

test('同名更换或移除订单编号时重查实单，同一下播时间按原身份保留各自的终值', async t => {
  const {data, open, rows} = await identityCenter(t);
  const config = orderAnchorIds => ({orderNames: {[awemeId]: businessA}, orderAnchorIds});
  const first = config({[crmA]: businessA}), second = config({[crmB]: businessA});
  const original = await open(first);
  assert.deepEqual(original.trend, [point(initial, 100, 1, false)]);
  data.at += 10_000;
  const changed = await open(second);
  assert.equal(data.scans, 2);
  assert.equal(changed.ordersAt, data.at);
  assert.equal(changed.orderCount, 3);
  assert.deepEqual(changed.trend, [point(initial, 100, 3, false)]);
  data.at += 10_000;
  const removed = await open(config({}));
  assert.equal(data.scans, 3);
  assert.equal(removed.orderCount, null);
  assert.deepEqual(removed.trend, [point(removed.observedAt, 100, null, true)]);
  data.at = initial + 2 * minute;
  data.endedAt = data.at;
  data.spend = 500;
  const ended = await open(second);
  assert.equal(ended.status, 'END');
  assert.deepEqual(ended.trend, [...changed.trend, point(data.endedAt, 500, 3, true)]);
  const terminal = () => rows().filter(row => row.at === data.endedAt);
  const saved = terminal()[0];
  data.at += 10_000;
  const previous = await open(first);
  assert.deepEqual(previous.trend, [...original.trend, point(data.endedAt, 500, 1, true)]);
  data.at += 10_000;
  const missing = await open(config({}));
  assert.deepEqual(missing.trend, [...removed.trend, point(data.endedAt, 500, null, true)]);
  assert.deepEqual(terminal().map(row => row.orderCount).sort(), [1, 3, null]);
  assert.deepEqual(terminal().find(row => row.scope === saved.scope), saved);
  const stored = rows();
  data.at += 10_000;
  const restored = await open({orderNames: {other: businessB, [awemeId]: businessA},
    orderAnchorIds: {[crmA]: businessB, [crmB]: businessA}, anchorLabels: {[awemeId]: '新展示名'}});
  assert.deepEqual(restored.trend, ended.trend);
  assert.deepEqual(rows(), stored);
  assert.equal(new Set(stored.map(row => row.scope)).size, 3);
  assert.equal(stored.length, 6);
});

test('按真实观测时间采样，零值与缺数分开，近两小时的五分钟分段汇总保留缺口', t => {
  const f = fixture(t);
  for (let i = 0; i <= 130; i++) {
    const at = initial + i * minute;
    const row = room(at, [b, a]);
    if (i === 12 || i === 20) Object.assign(row, {sessionSpendFen: null, orderCount: null, partial: true});
    const state = snapshot(at, [row]);
    const before = structuredClone(state);
    f.record(state);
    f.record(state);
    assert.deepEqual(state, before);
    if (!i) assert.deepEqual(f.view(before), [point(initial, 0, 0, false)]);
    const early = at + minute - 1;
    f.record(snapshot(early, [{...room(early, [a, b]), sessionSpendFen: 999_999}]));
  }
  const rows = f.rows();
  assert.equal(rows.length, 131);
  assert.deepEqual(rows.map(row => row.at), Array.from({length: 131}, (_, i) => initial + i * minute));
  assert.equal(rows[12].sessionSpendFen, null);
  assert.equal(rows[12].orderCount, null);
  assert.equal(rows[12].partial, 1);
  assert.ok(rows.every(row => row.sessionSpendFen !== 999_999));
  const at = initial + 130 * minute + minute - 1;
  const state = snapshot(at, [room(at, [a, b])]);
  const before = structuredClone(state);
  const points = f.view(state);
  assert.deepEqual(points, Array.from({length: 26}, (_, i) => {
    const m = (i + 1) * 5;
    return point(initial + m * minute, m === 20 ? null : m * 101, m === 20 ? null : m, m === 15 || m === 20);
  }));
  delete state.rooms[0].trend;
  assert.deepEqual(state, before);
  assert.deepEqual(f.rows(), rows);
});

test('同房账户集合实时核对，身份变化、无授权、目录过期和混合场次均不返回旧趋势', t => {
  const f = fixture(t);
  const at = initial + 30_000;
  const single = room(at, [a]);
  f.record(snapshot(initial, [room(initial, [a])]));
  const full = {...room(at, [a, b]), sessionSpendFen: 702, orderCount: 34,
    name: '合成昵称', anchorName: '合成业务姓名', crmId: '合成订单编号', token: '合成敏感字段'};
  const state = snapshot(at, [full]);
  f.record(state);
  assert.deepEqual(f.view(snapshot(at, [{...full, accountIds: [b, a]}])), [point(at, 702, 34, false)]);
  for (const changed of [single, {...full, roomId: '98765432100000000002'}, {...full, awemeId: '同名其他抖音号'},
    {...full, startedAt: initial + 1}, {...full, startedAt: null}, {...full, accountIds: [a, a, b]},
    {...full, accountIds: [a, '98765432100000000000000000000003']}, {...full, status: 'PREPARING'},
    {...full, status: 'END', endedAt: null}, {...full, observedAt: at + 1},
    {...full, ordersAt: null, orderCount: null, partial: true}]) {
    assert.equal(f.view(snapshot(at, [{...changed, trend: ['待清理']}])), undefined);
  }
  for (const change of [
    value => { value.company = 'other'; },
    value => { value.demo = true; },
    value => { value.accounts.pop(); },
    value => { value.accounts[0].awemes = []; },
    value => { value.rooms.push({...single}); },
    value => { value.health.directoryReady = false; },
    value => { value.health.directoryAt = at - minute * 5; },
    value => { value.health.collectorError = '合成采集错误'; },
  ]) {
    const view = structuredClone(state);
    change(view);
    assert.equal(f.view(view), undefined);
  }
  const stored = f.rows();
  assert.deepEqual(Object.keys(stored[0]), ['scope', 'at', 'sessionSpendFen', 'orderCount', 'partial']);
  for (const item of stored) assert.match(item.scope, /^[a-f0-9]{64}$/u);
  for (const value of [a, b, roomId, awemeId, full.name, full.anchorName, full.crmId, full.token]) {
    assert.equal(JSON.stringify(stored).includes(value), false);
  }
  const unknown = snapshot(at, [{...full, orderCount: null, ordersAt: null, partial: true}]);
  unknown.health.directory.rooms--;
  f.record(unknown);
  assert.equal(f.view(state), undefined);
  assert.deepEqual(f.rows(), stored);
  f.record(snapshot(at, []));
  assert.equal(f.view(state), undefined);
});

test('重启后先核对全量场次，时钟回退不补写旧值，不返回未来观测，采集间断标记缺口', t => {
  const f = fixture(t);
  const view = minutes => {
    const at = initial + minutes * minute;
    return snapshot(at, [room(at, [a])]);
  };
  f.record(view(0));
  f.record(view(1));
  f.record(view(4));
  const stored = f.rows();
  assert.equal(stored.length, 3);
  assert.equal(stored[2].partial, 1);
  f.restart();
  assert.equal(f.view(view(4)), undefined);
  f.record(view(2));
  assert.deepEqual(f.view(view(2)), [point(initial, 0, 0, false), point(initial + minute, 101, 1, false)]);
  f.record(view(4));
  f.record(view(4.5));
  assert.deepEqual(f.rows(), stored);
  f.record(view(5));
  assert.deepEqual(f.view(view(5)), [point(initial, 0, 0, false), point(initial + 5 * minute, 505, 5, true)]);
  const noOrders = view(6);
  noOrders.health.ordersEnabled = false;
  Object.assign(noOrders.rooms[0], {orderCount: null, ordersAt: null, partial: true});
  f.record(noOrders);
  assert.deepEqual(f.view(noOrders), [point(initial, 0, null, true), point(initial + 5 * minute, 505, null, true),
    point(initial + 6 * minute, 606, null, true)]);
  assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('同一下播时间补齐实单，修复已存终值的错误缺口且重复读取不再写入', t => {
  const f = fixture(t);
  const end = initial + minute;
  const closed = (at, count) => snapshot(at, [{...room(end, [a]), status: 'END', endedAt: end,
    orderCount: count, ordersAt: count === null ? null : at, partial: count === null}]);
  f.record(snapshot(initial, [room(initial, [a])]));
  const pending = closed(end, null);
  f.record(pending);
  assert.deepEqual(f.view(pending), [point(initial, 0, null, true), point(end, 101, null, true)]);
  assert.deepEqual(f.rows().map(row => row.orderCount), [0, null]);
  const complete = closed(end + 10_000, 1);
  f.record(complete);
  const expected = [point(initial, 0, 0, false), point(end, 101, 1, false)];
  assert.deepEqual(f.view(complete), expected);
  assert.equal(f.db.prepare('UPDATE td_timeline SET partial=1 WHERE at=?').run(end).changes, 1);
  f.restart();
  f.record(complete);
  assert.deepEqual(f.view(complete), expected);
  assert.deepEqual(f.rows().map(row => row.partial), [0, 0]);
  const changes = f.db.prepare('SELECT total_changes() AS n');
  const before = changes.get().n;
  f.record(complete);
  assert.equal(changes.get().n, before);
});

test('在播同一观测时刻可补齐实单，后续累计值不能回填开播或其他分钟', t => {
  const f = fixture(t);
  const missing = at => snapshot(at, [{...room(at, [a]), orderCount: null, ordersAt: null, partial: true}]);
  f.record(missing(initial));
  const fresh = initial + 10_000;
  f.record(snapshot(fresh, [{...room(initial, [a]), ordersAt: fresh, orderCount: 2}]));
  assert.deepEqual(f.rows().map(row => row.orderCount), [null]);
  const verified = snapshot(fresh, [room(initial, [a])]);
  f.record(verified);
  assert.deepEqual(f.view(verified), [point(initial, 0, 0, false)]);
  const at = initial + minute;
  f.record(missing(at));
  f.restart();
  f.record(snapshot(at + 5_000, [room(at + 5_000, [a])]));
  f.record(snapshot(at + 10_000, [{...room(at, [a]), ordersAt: at - 1}]));
  assert.deepEqual(f.rows().map(row => row.orderCount), [0, null]);
  const recovered = snapshot(at + 15_000, [room(at, [a])]);
  f.record(recovered);
  assert.deepEqual(f.view(recovered), [point(initial, 0, 0, false), point(at, 101, 1, false)]);
});

test('在播趋势按支付截止核算，旧扫描不填入新消耗，晚到回执可修正同一时刻的单量', t => {
  const f = fixture(t);
  const at = initial + 2 * minute;
  const live = {...room(at, [a]), anchorId: '9007199254740993',
    spendByAccount: [{accountId: a, fen: 202, at}]};
  const pending = snapshot(at, [{...live, orderCount: 1, ordersAt: at - 80_000, costBasis: null}]);
  f.record(pending);
  assert.deepEqual(f.view(pending), [point(at, 202, null, true)]);
  const scan = (delay, total, paid) => snapshot(at + delay, [{...live, ordersAt: at + delay, orderCount: total,
    costBasis: {firstAt: at, through: at, spendFen: 202, orderCount: paid, unmatchedSpendFen: 0}}]);
  f.restart();
  const checked = scan(30_000, 2, 2);
  f.record(checked);
  assert.deepEqual(f.view(checked), [point(at, 202, 2, false)]);
  const revised = scan(40_000, 4, 3);
  f.record(revised);
  assert.deepEqual(f.view(revised), [point(at, 202, 3, false)]);
  const fresh = fixture(t);
  const later = scan(40_000, 2, 1);
  fresh.record(later);
  assert.deepEqual(fresh.view(later), [point(at, 202, 1, false)]);
  const invalid = fixture(t);
  later.rooms[0].spendByAccount = [{accountId: b, fen: 202, at}];
  invalid.record(later);
  assert.deepEqual(invalid.view(later), [point(at, 202, null, true)]);
});

test('升级保留旧趋势，后续核算仅修订相同截止的记录，不删除较新采样', t => {
  const f = fixture(t);
  const anchorId = '9007199254740993';
  const start = initial + minute;
  const end = start + minute;
  const live = at => ({...room(at, [a]), anchorId, spendByAccount: [{accountId: a, fen: room(at, [a]).sessionSpendFen, at}]});
  f.record(snapshot(start, [live(start)]));
  f.db.exec('DROP TABLE td_timeline_revision');
  f.restart();
  const latest = snapshot(end, [live(end)]);
  f.record(latest);
  assert.deepEqual(f.view(latest), [point(start, 101, 1, true), point(end, 202, 2, false)]);
  const revised = snapshot(end + 10_000, [{...live(end), ordersAt: end + 10_000, orderCount: 3,
    costBasis: {firstAt: start, through: start, spendFen: 101, orderCount: 2, unmatchedSpendFen: 101}}]);
  f.record(revised);
  const expected = [point(start, 101, 2, false), point(end, 202, 2, false)];
  assert.deepEqual(f.view(revised), expected);
  f.restart();
  f.record(revised);
  assert.deepEqual(f.view(revised), expected);
});

test('实单晚于消耗时只取同一截止时间且通过核验的消耗和实单', t => {
  const f = fixture(t);
  const at = initial + minute;
  const anchorId = '9007199254740993';
  f.record(snapshot(at, [{...room(at, [a]), anchorId, orderCount: null, ordersAt: null, partial: true}]));
  const fresh = at + 10_000;
  const paired = through => snapshot(fresh, [{...room(fresh, [a]), anchorId, sessionSpendFen: 140, orderCount: 3,
    spendByAccount: [{accountId: a, fen: 140, at: fresh}],
    costBasis: {firstAt: through, through, spendFen: 101, orderCount: 1, unmatchedSpendFen: 39}}]);
  f.record(paired(at + 1));
  const unverified = paired(at);
  unverified.rooms[0].spendByAccount[0].accountId = b;
  f.record(unverified);
  assert.deepEqual(f.rows().map(row => row.orderCount), [null]);
  const verified = paired(at);
  f.record(verified);
  assert.deepEqual(f.view(verified), [point(at, 101, 1, false)]);
  assert.deepEqual(f.rows().map(row => row.at), [at]);
  const pending = at + minute;
  f.record(snapshot(pending, [{...room(pending, [a]), anchorId, orderCount: null, ordersAt: null, partial: true}]));
  const next = pending + minute;
  f.record(snapshot(next, [{...room(next, [a]), anchorId, spendByAccount: [{accountId: a, fen: 303, at: next}],
    costBasis: {firstAt: pending, through: pending, spendFen: 202, orderCount: 2, unmatchedSpendFen: 101}}]));
  assert.deepEqual(f.rows().map(({at, sessionSpendFen, orderCount, partial}) => [at, sessionSpendFen, orderCount, partial]),
    [[at, 101, 1, 0], [pending, 202, 2, 0], [next, 303, 3, 0]]);
});

test('同刻补报仍保留采集中断和其他分钟的实单缺口', t => {
  const f = fixture(t);
  f.record(snapshot(initial, [room(initial, [a])]));
  const live = initial + 2 * minute;
  f.record(snapshot(live, [{...room(live, [a]), orderCount: null, partial: true}]));
  const complete = snapshot(live, [room(live, [a])]);
  f.record(complete);
  assert.deepEqual(f.view(complete), [point(initial, 0, 0, false), point(live, 202, 2, true)]);
  const next = live + minute;
  f.record(snapshot(next, [{...room(next, [a]), orderCount: null, partial: true}]));
  const end = next + minute;
  const closed = at => snapshot(at, [{...room(end, [a]), status: 'END', endedAt: end, ordersAt: at}]);
  const pending = closed(end);
  pending.rooms[0].partial = true;
  f.record(pending);
  const full = closed(end + 30_000);
  f.record(full);
  assert.deepEqual(f.rows().map(row => [row.orderCount, row.partial]), [[0, 0], [2, 1], [null, 1], [4, 0]]);
  assert.deepEqual(f.view(full), [point(initial, 0, 0, false), point(end, 404, 4, true)]);
});

test('下播时间挤掉末次在播点后仍按保留的前一条采样检查两分钟中断', t => {
  const f = fixture(t);
  f.record(snapshot(initial, [room(initial, [a])]));
  const live = initial + 90_000;
  f.record(snapshot(live, [room(live, [a])]));
  const end = initial + 2 * minute;
  const closed = snapshot(end, [{...room(end, [a]), status: 'END', endedAt: end}]);
  f.record(closed);
  f.restart();
  f.record(closed);
  assert.deepEqual(f.view(closed), [point(initial, 0, 0, false), point(end, 202, 2, true)]);
  assert.deepEqual(f.rows().map(row => row.at), [initial, end]);
});

test('迟报下播修正末段，回退时钟的回执不覆盖新读数，下播后的样本不留存', t => {
  const f = fixture(t);
  for (let i = 0; i <= 3; i++) {
    const at = initial + i * minute;
    f.record(snapshot(at, [room(at, [a])]));
  }
  const endedAt = initial + 135_000;
  const closed = at => snapshot(at, [{...room(at, [a]), status: 'END', endedAt, sessionSpendFen: 219, orderCount: 2}]);
  const original = f.rows();
  f.record(closed(initial + 150_000));
  assert.deepEqual(f.rows(), original);
  const corrected = closed(initial + 240_000);
  f.record(corrected);
  assert.deepEqual(f.rows().map(row => row.at), [initial, initial + minute, endedAt]);
  assert.deepEqual(f.view(corrected), [point(initial, 0, 0, false), point(endedAt, 219, 2, false)]);
  f.restart();
  f.record(closed(initial + 600_000));
  assert.deepEqual(f.rows().map(row => row.at), [initial, initial + minute, endedAt]);
});

test('按时间索引清理过期数据，限定多房间响应总点数和场次数，原列表顺序不变', t => {
  const f = fixture(t);
  const many = at => snapshot(at, Array.from({length: 520}, (_, index) => ({
    ...room(at, [String(1000 + index)]), roomId: String(10_000 + index), awemeId: '合成主播' + index,
  })));
  const first = many(initial);
  f.record(first);
  f.view(first);
  assert.equal(first.rooms.filter(item => item.trend).length, 512);
  for (let i = 1; i <= 25; i++) f.record(many(initial + i * 5 * minute));
  const state = many(initial + 125 * minute);
  const order = state.rooms.map(row => row.roomId);
  f.view(state);
  assert.deepEqual(state.rooms.map(row => row.roomId), order);
  assert.deepEqual(state.rooms.map(row => row.trend?.length ?? 0), order.map((_, i) => i < 157 ? 26 : 0));
  assert.ok(state.rooms.flatMap(row => row.trend ?? []).length <= 4096);
  const priority = many(state.asOf);
  for (const ended of priority.rooms.slice(0, -1)) Object.assign(ended, {status: 'END', endedAt: state.asOf});
  f.record(priority);
  f.view(priority);
  assert.deepEqual(priority.rooms.map(row => row.roomId), order);
  assert.equal(priority.rooms.at(-1).trend.length, 26);
  assert.equal(priority.rooms[156].trend, undefined);
  const count = () => f.db.prepare('SELECT COUNT(*) AS n FROM td_timeline').get().n;
  assert.equal(count(), 520 * 26);
  const indexes = f.db.prepare('PRAGMA index_list(td_timeline)').all();
  assert.ok(indexes.some(row => row.name === 'td_timeline_by_time'));
  const cutoff = initial + 48 * 60 * minute + 1;
  f.record(snapshot(cutoff, []));
  assert.equal(count(), 520 * 25);
  f.record(snapshot(cutoff + 125 * minute, []));
  assert.equal(count(), 0);
  assert.equal(f.db.isTransaction, false);
});
