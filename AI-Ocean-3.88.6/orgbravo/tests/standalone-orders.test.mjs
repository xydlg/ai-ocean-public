import assert from 'node:assert/strict';
import test from 'node:test';
import {createRemoteOrders} from '../src/standalone/orders.mjs';

test('订单动态窗口按同一回执聚合，保留跨日历史、同名冲突和不完整状态', async t => {
  let now = Date.parse('2026-12-10T23:59:00+08:00'), names = ['甲'], partial = false;
  const calls = [];
  const orders = createRemoteOrders({clock: () => now, getAnchorNames: () => names,
    async call(op, {queries}) {
      assert.equal(op, 'orders');
      calls.push(queries);
      return {asOf: now, partial, rows: queries.map(q => ({...q, count: partial ? 0 : q.to === null ? 5 : 2, partial}))};
    }});
  t.after(() => orders.close());
  const live = {startedAt: now - 120_000}, past = {...live, endedAt: now - 60_000, orderAnchorName: '甲'};
  const read = session => orders.state('甲', session);
  assert.equal(read(live).status, 'pending');
  read(past);
  await orders.start();
  assert.equal(calls.length, 1);
  assert.equal(read(live).count, 5);
  assert.equal(read(past).count, 2);
  assert.equal(read({...live, endedAt: now}).count, 5);
  now += 10_000;
  const review = {...live, endedAt: now - 1};
  assert.equal(read(review).count, null);
  await orders.start();
  assert.equal(read(review).asOf, read(live).asOf);
  assert.equal(read(review).count, 2);
  names = ['甲', '甲'];
  assert.equal(read(past).status, 'ambiguous');
  names = [];
  assert.equal(read(live).status, 'unmatched');
  now += 120_000;
  partial = true;
  assert.equal(read(past).count, null);
  await orders.start();
  assert.equal(read(past).partial, true);
  assert.equal(read(past).count, null);
});

test('订单撤权清缓存，恢复后重新请求且每批至多64个窗口', async t => {
  let now = Date.now(), deny = false;
  const batches = [];
  const orders = createRemoteOrders({clock: () => now, getAnchorNames: () => ['甲'],
    async call(op, {queries}) {
      batches.push(queries.length);
      if (deny) throw Object.assign(new Error(), {status: 403});
      return {asOf: now, partial: false, rows: queries.map(q => ({...q, count: 1, partial: false}))};
    }});
  t.after(() => orders.close());
  for (let n = 1; n <= 70; n++) orders.state('甲', {startedAt: now - n});
  await orders.start();
  assert.deepEqual(batches, [64, 6]);
  const session = {startedAt: now - 1};
  assert.equal(orders.state('甲', session).count, 1);
  deny = true;
  await orders.start();
  assert.equal(orders.state('甲', session).count, null);
  deny = false;
  now += 31_000;
  await orders.start();
  orders.state('甲', session);
  await orders.start();
  assert.equal(orders.state('甲', session).count, 1);
});
