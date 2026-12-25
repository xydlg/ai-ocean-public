import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createOrderReads} from '../src/distribution/orders.mjs';
import {createAnchorOrders} from '../src/simple/anchor-orders.mjs';

const midnight = Date.parse('2026-12-08T00:00:00+08:00');
const minute = 60_000, day = 86_400_000;
const names = ['甲', '乙', '丙', '丁'];
const iso = at => new Date(at).toISOString();

function payment(id, name, at, received = at + 1000, changes = {}) {
  return {id, source_system: 'orgbravo_crm', product_sn: 'SN00000001-001', business_status: 0,
    external_user_id: 'private-user', order_no: 'private-order-' + id, order_time: iso(at), received_at: iso(received),
    order_detail: {operation: {anchorName: name}}, ...changes};
}

async function fixture(t, events) {
  const directory = await mkdtemp(join(tmpdir(), 'order-parity-'));
  const tokenFile = join(directory, 'fixture.token');
  await writeFile(tokenFile, 'private-fixture-credential', {mode: 0o400});
  let now = midnight + 120 * minute;
  const clock = () => now;
  const fetchImpl = async (_url, {body}) => {
    const {received_from, received_to, page, page_size} = JSON.parse(body);
    const from = Date.parse(received_from), to = Date.parse(received_to);
    const rows = events.filter(row => from <= Date.parse(row.received_at) && Date.parse(row.received_at) < to)
      .sort((a, b) => b.received_at.localeCompare(a.received_at) || b.id.localeCompare(a.id));
    return Response.json({success: true, data: {page, page_size, total: rows.length, has_more: page * page_size < rows.length,
      items: rows.slice((page - 1) * page_size, page * page_size)}});
  };
  const original = createAnchorOrders({tokenFile, clock, fetchImpl, getAnchorNames: () => names});
  const service = createOrderReads({tokenFile, clock, fetchImpl});
  t.after(async () => {
    try { await Promise.all([original.close(), service.close()]); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });

  async function compare(queries) {
    await original.start();
    const read = ({name, from, to}) => original.state(name, {startedAt: from, endedAt: to, orderAnchorName: name});
    let expected = queries.map(read);
    const deadline = Date.now() + 3000;
    while (expected.some(row => row.loading) && Date.now() < deadline) {
      await delay(5);
      expected = queries.map(read);
    }
    const actual = await service.handle({queries}, new AbortController().signal);
    assert.deepEqual(Object.keys(actual).sort(), ['asOf', 'partial', 'rows']);
    assert.equal(actual.asOf, now);
    assert.equal(actual.partial, original.state().partial);
    assert.deepEqual(actual.rows, expected.map(({count, partial, asOf, status}, i) => {
      assert.equal(status, 'ready');
      assert.equal(asOf, actual.asOf);
      return {...queries[i], count, partial};
    }));
    assert.doesNotMatch(JSON.stringify(actual), /private-|order_no|external_user_id|order_detail|received_at/u);
    return actual;
  }
  return {compare, service, original, advance(ms) { now += ms; }};
}

test('服务端逐窗口对照原版双商品统计，包含分页复核、复合订单身份、冲突和无归属支付', async t => {
  const paid = payment('paid', '甲', midnight);
  const conflict = payment('conflict', '乙', midnight + minute);
  const boundary = midnight + 2 * minute;
  const events = [
    paid,
    ...Array.from({length: 101}, (_, i) => ({...paid, id: 'repeat-' + i, product_sn: 'SN00000001-002'})),
    {...paid, id: 'other-user', external_user_id: 'private-second-user'},
    conflict, {...conflict, id: 'conflicting-copy', order_time: iso(boundary), order_detail: {operation: {anchorName: '丙'}}},
    payment('unknown', null, midnight + 3 * minute),
    payment('refund', '丁', midnight + 4 * minute, midnight + 5 * minute, {business_status: 2}),
    payment('fallback', '甲', boundary, boundary + 1, {order_time: null, order_detail: {
      orderSn: 'private-order-fallback', orderTime: '2026-12-08 00:02:00', operation: {anchorName: '甲'}}}),
    payment('similar', '甲 ', midnight + minute),
  ];
  const {compare, service, original} = await fixture(t, events);
  const windows = [[midnight, boundary], [boundary, boundary + minute], [boundary + minute, null],
    [midnight, null], [midnight + 4 * minute, null]];
  const reply = await compare(names.flatMap(name => windows.map(([from, to]) => ({name, from, to}))));
  assert.equal(reply.rows[0].count, 2);
  assert.equal(reply.rows[1].count, 1);
  assert.equal(reply.rows[2].count, null);
  assert.equal(reply.rows[2].partial, true);
  assert.equal(reply.partial, true);
  assert.deepEqual(await service.handle({queries: []}), {asOf: reply.asOf, partial: original.state().partial, rows: []});
});

test('超过 31 日的跨段重复上报只计一次，跨北京时间零点按支付时间归入已结束场次', async t => {
  const start = midnight - 45 * day - minute, end = start + 2 * minute;
  const first = payment('first', '甲', start);
  const {compare} = await fixture(t, [
    first, {...first, id: 'late-copy', received_at: iso(midnight + minute)},
    payment('after-midnight', '甲', end - 1, midnight + minute),
    payment('before-show', '甲', start - 1, start + 1),
    payment('next-show', '甲', end, midnight + minute),
  ]);
  const {rows} = await compare([{name: '甲', from: start, to: end}, {name: '甲', from: end, to: end + minute},
    {name: '乙', from: start, to: end}]);
  assert.deepEqual(rows.map(row => row.count), [2, 1, 0]);
});

test('托管复查在同次扫单内重算旧截止，迟到的旧单不计入下一段增量', async t => {
  const first = midnight + 30 * minute, second = midnight + 90 * minute;
  const events = [payment('baseline', '甲', first - 1), payment('new', '甲', first)];
  const {compare, advance, service} = await fixture(t, events);
  const windows = [first, second, null].map(to => ({name: '甲', from: midnight, to}));
  const before = await compare(windows);
  events.push(payment('delayed', '甲', first - 2, before.asOf + minute));
  advance(9 * minute);
  assert.deepEqual(await service.handle({queries: windows}), before);
  advance(minute);
  const after = await compare(windows);
  assert.equal(after.asOf, before.asOf + 10 * minute);
  assert.deepEqual(after.rows.map(row => row.count), [2, 3, 3]);
  assert.equal(after.rows[0].count - before.rows[0].count, 1);
  assert.equal(after.rows[1].count - after.rows[0].count, 1);
});

test('同一批查询含历史与当日时，昨日的同键冲突不会污染当日独立扫描', async t => {
  const old = payment('same', '甲', midnight - minute);
  const today = {...old, id: 'today', order_time: iso(midnight + minute), received_at: iso(midnight + 2 * minute),
    order_detail: {operation: {anchorName: '乙'}}};
  const {compare, service} = await fixture(t, [old, today]);
  const history = {name: '甲', from: midnight - minute, to: midnight};
  const current = {name: '乙', from: midnight, to: null};
  const reply = await compare([history, current]);
  assert.equal(reply.rows[0].partial, true);
  assert.equal(reply.rows[1].count, 1);
  assert.equal(reply.rows[1].partial, false);
  assert.deepEqual((await service.handle({queries: [current]})).rows, [reply.rows[1]]);
  assert.equal((await service.handle({queries: []})).partial, false);
});

test('北京时间换日后重新核对当日，跨日场次仍能收到按旧业务时间归场的迟到单', async t => {
  const next = midnight + day;
  const {compare, advance} = await fixture(t, [
    payment('before', '甲', next - minute, next - 5000),
    payment('late', '甲', next - 1, next + 5000),
    payment('after', '甲', next, next + 1),
  ]);
  advance(day - 120 * minute - 1000);
  const live = {name: '甲', from: next - minute, to: null};
  assert.equal((await compare([live])).rows[0].count, 1);
  advance(10_000);
  const reply = await compare([live, {...live, to: next}, {...live, from: next}]);
  assert.deepEqual(reply.rows.map(row => row.count), [3, 2, 1]);
});

test('缺失订单身份只标记受影响的窗口，已核实正数与未知零值分别保留', async t => {
  const {compare} = await fixture(t, [
    payment('confirmed', '甲', midnight + minute),
    payment('bad-key', '甲', midnight + minute, midnight + 2 * minute, {external_user_id: null}),
    payment('no-name', null, midnight + minute),
  ]);
  const first = {name: '甲', from: midnight, to: midnight + 2 * minute};
  const reply = await compare([first, {...first, name: '乙'}, {...first, from: first.to, to: null}]);
  assert.deepEqual(reply.rows.map(({count, partial}) => [count, partial]), [[1, true], [null, true], [0, false]]);
});
