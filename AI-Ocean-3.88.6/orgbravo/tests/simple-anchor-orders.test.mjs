import assert from 'node:assert/strict';
import {chmod, mkdtemp, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as pause} from 'node:timers/promises';
import {createAnchorOrders} from '../src/simple/anchor-orders.mjs';

const endpoint = 'https://orders.example.invalid/api/example/orders/orgbravo-data/query';
const products = ['SN00000001-001', 'SN00000001-002'];
const fakeToken = 'fixture-order-credential';
const daytime = Date.parse('2026-12-08T03:00:00Z');
const received = '2026-12-08T02:45:00.123456Z';

function event(id, name, changes = {}) {
  const number = `fixture-order-${id}`;
  return {id, source_system: 'orgbravo_crm', product_sn: products[0], business_status: 0,
    received_at: received, order_time: '2026-12-08T00:01:00Z', external_user_id: '00042', order_no: number,
    order_detail: {orderSn: number, operation: {anchorName: name}},
    processing_status: 'failed', real_name: 'fixture-private-name', mobile_masked: 'fixture-private-phone', ...changes};
}

function page({page, page_size}, events, changes = {}) {
  const ordered = events.toSorted((a, b) => Date.parse(b.received_at) - Date.parse(a.received_at) || b.id.localeCompare(a.id));
  return Response.json({success: true, data: {page, page_size, total: ordered.length,
    has_more: page * page_size < ordered.length,
    items: ordered.slice((page - 1) * page_size, page * page_size), ...changes}});
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(message);
    await pause(5);
  }
}

async function fixture(t, {clockAt = daytime, roster = ['甲', '乙', '丙'], intervalMs, response} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'anchor-order-test-'));
  const tokenFile = join(directory, 'orders.token');
  const calls = [];
  let clock = clockAt;
  let names = roster;
  let handler = response ?? (params => page(params, []));
  const options = {directory, clock: () => clock, tokenFile, getAnchorNames: () => names, intervalMs,
    fetchImpl(url, init) {
      const params = JSON.parse(init.body);
      calls.push({url, params, init});
      return handler(params, init);
    }};
  const orders = createAnchorOrders(options);
  t.after(async () => {
    await orders.close();
    await rm(directory, {recursive: true, force: true});
  });
  await writeFile(tokenFile, `${fakeToken}\n`, {mode: 0o600});
  return {orders, calls, tokenFile, directory, options,
    setClock: value => { clock = value; }, setNames: value => { names = value; }, setResponse: value => { handler = value; }};
}

test('同一轮完整复核两商品的分页，按订单业务日和复合订单身份统计', async t => {
  const paid = event('z-pay', '甲');
  const fromOtherProduct = {...paid, id: 'z-copy', product_sn: products[1]};
  const sameOrderNumberOtherUser = {...paid, id: 'z-other-user', external_user_id: '42'};
  const repeated = Array.from({length: 100}, (_, i) => ({...paid, id: `copy-${i}`, business_status: i % 2 ? 1 : 2}));
  const events = [paid, fromOtherProduct, sameOrderNumberOtherUser, ...repeated,
    event('fallback', '乙', {product_sn: products[1], order_time: null, order_detail: {
      orderSn: 'fixture-order-fallback', orderTime: '2026-12-08 00:00:00', operation: {anchorName: '乙'},
    }}),
    event('yesterday', '乙', {order_time: '2026-12-07T15:59:59.999999Z'}),
    event('refund-only', '丙', {business_status: 2}), event('upgrade-only', '丙', {business_status: 3}),
    event('unmatched-name', '甲 ', {owner_name: '甲', company: 'orgbravo'})];
  const {orders, calls} = await fixture(t, {response: params => page(params, events)});
  const started = orders.start();
  assert.strictEqual(orders.start(), started);
  assert.equal(orders.state('甲').loading, true);
  await started;
  assert.deepEqual(calls.map(({params}) => params.page), [1, 2, 1, 2]);
  for (const {url, params, init} of calls) {
    assert.equal(url, endpoint);
    assert.deepEqual(params, {page: params.page, page_size: 100, product_sns: products,
      received_from: '2026-12-07T16:00:00.000Z', received_to: '2026-12-08T03:00:00.000Z'});
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.headers.Authorization, `Bearer ${fakeToken}`);
  }
  const view = {day: '2026-12-08', count: 2, asOf: daytime, status: 'ready', loading: false, partial: false, error: null};
  assert.deepEqual(orders.state('甲'), view);
  assert.deepEqual(orders.state('乙'), {...view, count: 1});
  assert.deepEqual(orders.state('丙'), {...view, count: 0});
  assert.deepEqual(orders.state('甲 '), {...view, count: null, status: 'unmatched'});
  assert.deepEqual(orders.state(), {...view, count: null});
});

test('缺字段、订单冲突和同名只保留可证的个人单数，当前名单变化即时生效', async t => {
  const normal = event('normal', '甲');
  const conflict = event('conflict-paid', '甲');
  const supplemented = event('supplement', '乙');
  const events = [normal, conflict, {...conflict, id: 'conflict-refund', business_status: 2,
    order_detail: {operation: {anchorName: '乙'}}}, supplemented,
    {...supplemented, id: 'unnamed-original', order_detail: null},
    event('shared', '同名'), event('no-anchor', null, {owner_name: '甲',
      order_detail: {operation: {ownerName: '甲', operatorName: '甲'}}}),
    event('no-identity', '甲', {external_user_id: null}),
    event('mismatched-detail', '甲', {order_detail: {orderSn: 'another-order', operation: {anchorName: '甲'}}}),
    event('no-business-time', '甲', {order_time: null}),
    event('invalid-business-time', '甲', {order_time: '2026-02-30T00:01:00Z'}),
    event('lookalike-status', '甲', {business_status: '0'})];
  const {orders, calls, setNames} = await fixture(t, {roster: ['甲', '乙', '同名', '同名', '丙'],
    response: params => page(params, events)});
  await orders.start();
  assert.equal(orders.state('甲').count, 1);
  assert.equal(orders.state('乙').count, 1);
  assert.equal(orders.state('甲').partial, true);
  assert.equal(orders.state('乙').partial, true);
  assert.equal(orders.state('丙').count, null);
  assert.equal(orders.state('丙').partial, true);
  assert.equal(orders.state().partial, true);
  assert.equal(orders.state('同名').count, null);
  assert.equal(orders.state('同名').status, 'ambiguous');
  setNames(['甲', '同名']);
  assert.equal(orders.state('同名').count, 1);
  assert.equal(orders.state('乙').status, 'unmatched');
  assert.equal(calls.length, 1);
  const publicState = JSON.stringify([orders.state(), orders.state('甲'), orders.state('乙')]);
  for (const privateValue of [fakeToken, 'fixture-private', 'fixture-order-normal', '00042', 'anchorName', 'normal', '甲', '乙']) {
    assert.ok(!publicState.includes(privateValue));
  }
});

test('复扫补录到账的当天订单，前一天的水位与单数在北京时间零点失效', async t => {
  const original = event('initial', '甲');
  const {orders, calls, setClock, setResponse} = await fixture(t, {response: params => page(params, [original])});
  await orders.start();
  assert.equal(orders.state('甲').count, 1);
  const later = Date.parse('2026-12-08T15:59:30Z');
  setClock(later);
  setResponse(params => page(params, [original, event('late-today', '甲', {received_at: '2026-12-08T15:45:00Z'}),
    event('late-yesterday', '甲', {received_at: '2026-12-08T15:50:00Z', order_time: '2026-12-07T15:59:59Z'})]));
  await orders.start();
  assert.equal(orders.state('甲').count, 2);
  assert.equal(orders.state('甲').asOf, later);
  const tomorrow = Date.parse('2026-12-08T16:01:00Z');
  setClock(tomorrow);
  assert.deepEqual(orders.state('甲'), {day: '2026-12-09', count: null, asOf: null,
    status: 'pending', loading: false, partial: false, error: null});
  setResponse(params => page(params, []));
  await orders.start();
  assert.equal(calls.at(-1).params.received_from, '2026-12-08T16:00:00.000Z');
  assert.equal(orders.state('甲').count, 0);
});

test('只有开通或退款的未核实订单时，业务实单处于缺数而非实测零', async t => {
  const {orders} = await fixture(t, {response: params => page(params, [event('open', '甲', {business_status: 1})])});
  await orders.start();
  assert.equal(orders.state('甲').count, null);
  assert.equal(orders.state('甲').partial, true);
});

test('跨日完成的上一日报表不会发布，下一轮自动改读新日', async t => {
  const oldQuery = Promise.withResolvers();
  const finishOldQuery = Promise.withResolvers();
  const {orders, calls, setClock} = await fixture(t, {clockAt: Date.parse('2026-12-08T15:59:59Z'),
    response: async params => {
      if (params.received_from === '2026-12-07T16:00:00.000Z') {
        oldQuery.resolve();
        await finishOldQuery.promise;
        return page(params, [event('old-day', '甲')]);
      }
      return page(params, []);
    }});
  const first = orders.start();
  await oldQuery.promise;
  setClock(Date.parse('2026-12-08T16:00:01Z'));
  finishOldQuery.resolve();
  await first;
  assert.equal(orders.state('甲').count, null);
  assert.equal(orders.state('甲').asOf, null);
  await waitFor(() => orders.state('甲').status === 'ready', '零点后的自动采集未完成');
  assert.equal(calls.length, 2);
  assert.equal(calls.at(-1).params.received_from, '2026-12-08T16:00:00.000Z');
  assert.equal(orders.state('甲').count, 0);
});

test('偏移页重读发现等数量的内容变化，整轮重试后采用稳定结果', async t => {
  const entries = Array.from({length: 101}, (_, i) => event(`id-${String(i).padStart(3, '0')}`, '甲'));
  const changed = [{...entries[0], order_detail: {operation: {anchorName: '乙'}}}, ...entries.slice(1)];
  let request = 0;
  const {orders, calls} = await fixture(t, {response: params => page(params, ++request < 3 ? entries : changed)});
  await orders.start();
  assert.deepEqual(calls.map(({params}) => params.page), [1, 2, 1, 2, 1, 2, 1, 2]);
  assert.equal(orders.state('甲').count, 100);
  assert.equal(orders.state('乙').count, 1);
});

test('重复的事件或短页不能更新水位，读取故障保留同日的上轮核实值', async t => {
  const seed = event('seed', '甲');
  const {orders, setResponse, setClock, calls} = await fixture(t, {response: params => page(params, [seed])});
  await orders.start();
  const additional = Array.from({length: 101}, (_, i) => event(`later-${String(i).padStart(3, '0')}`, '甲'));
  setClock(daytime + 60_000);
  setResponse(params => {
    if (params.page === 1) return page(params, additional);
    return page(params, additional, {items: calls.length === 3 ? [additional.at(-1)] : []});
  });
  await orders.start();
  assert.deepEqual(calls.map(({params}) => params.page), [1, 1, 2, 1, 2]);
  assert.equal(orders.state('甲').status, 'stale');
  assert.equal(orders.state('甲').count, 1);
  assert.equal(orders.state('甲').asOf, daytime);
});

test('大页按错误码缩页，正文截断重试，错误分类不包含原始正文', async t => {
  let step = 0;
  const {orders, calls, setResponse} = await fixture(t, {response: params => {
    if (step++ === 0) return Response.json({error: {code: 'BAD_REQUEST', message: 'fixture-private-message'}}, {status: 400});
    if (step === 2) return new Response('{"success":true,"fixture-private-message":');
    return page(params, [event('recovered', '甲')]);
  }});
  await orders.start();
  assert.deepEqual(calls.map(({params}) => params.page_size), [100, 50, 50]);
  assert.equal(orders.state('甲').count, 1);
  setResponse(() => new Response('fixture-private-message', {status: 403}));
  await orders.start();
  assert.equal(orders.state('甲').status, 'unavailable');
  assert.equal(orders.state('甲').count, null);
  assert.equal(orders.state('甲').asOf, null);
  assert.equal(orders.state('甲').error, '业务订单查询授权未通过');
});

test('跨来源、越界或商品不符的响应不能发布个人单数', async t => {
  const {orders, setResponse} = await fixture(t);
  for (const changes of [{source_system: 'other'}, {product_sn: 'unapproved-SN'},
    {received_at: '2026-12-08T03:00:00.000000Z'}, {received_at: '2026-12-07T15:59:59.999999Z'}]) {
    setResponse(params => page(params, [event('outside', '甲', changes)]));
    await orders.start();
    assert.equal(orders.state('甲').status, 'unavailable');
    assert.equal(orders.state('甲').count, null);
    assert.equal(orders.state('甲').asOf, null);
  }
});

test('后台每轮重查凭据，删除、宽权限或符号链接会阻止下一次请求', async t => {
  const {orders, calls, tokenFile, directory} = await fixture(t, {intervalMs: 30, response: params => page(params, [event('paid', '甲')])});
  await orders.start();
  assert.equal(orders.state('甲').count, 1);
  await rm(tokenFile);
  await waitFor(() => orders.state().status === 'unconfigured', '后台轮询未发现凭据已移除');
  assert.equal(orders.state('甲').count, null);
  assert.equal(calls.length, 1);
  const wide = join(directory, 'wide.token');
  await writeFile(wide, fakeToken, {mode: 0o600});
  await chmod(wide, 0o644);
  await rename(wide, tokenFile);
  await orders.start();
  assert.equal(orders.state().error, '业务订单凭据文件或权限无效');
  assert.equal(calls.length, 1);
  await rm(tokenFile);
  const elsewhere = join(directory, 'elsewhere.token');
  await writeFile(elsewhere, fakeToken, {mode: 0o600});
  await symlink(elsewhere, tokenFile);
  await orders.start();
  assert.equal(orders.state().status, 'unavailable');
  assert.equal(calls.length, 1);
  await rm(tokenFile);
  await writeFile(tokenFile, `${fakeToken}\n\n`, {mode: 0o600});
  await orders.start();
  assert.equal(orders.state().status, 'unavailable');
  assert.equal(calls.length, 1);
  await writeFile(tokenFile, 'fixture-replacement-token', {mode: 0o600});
  await orders.start();
  assert.equal(orders.state('甲').count, 1);
  assert.equal(calls.at(-1).init.headers.Authorization, 'Bearer fixture-replacement-token');
});

test('凭据路径允许环境覆盖，显式禁用时启动与关闭都无需请求', async t => {
  const {options, tokenFile, calls} = await fixture(t);
  const previous = process.env.AI_OCEAN_101_ORDER_TOKEN_FILE;
  process.env.AI_OCEAN_101_ORDER_TOKEN_FILE = tokenFile;
  t.after(() => {
    if (previous === undefined) delete process.env.AI_OCEAN_101_ORDER_TOKEN_FILE;
    else process.env.AI_OCEAN_101_ORDER_TOKEN_FILE = previous;
  });
  const configured = createAnchorOrders({...options, tokenFile: undefined});
  const disabled = createAnchorOrders({...options, tokenFile: null});
  t.after(() => Promise.all([configured.close(), disabled.close()]));
  await configured.start();
  assert.equal(configured.state('甲').status, 'ready');
  await disabled.start();
  assert.equal(disabled.state().status, 'unconfigured');
  assert.equal(calls.length, 1);
});

test('关闭中止本轮网络请求并丢弃状态', async t => {
  const entered = Promise.withResolvers();
  let aborted = false;
  const {orders, calls} = await fixture(t, {response: (_params, {signal}) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, {once: true});
    entered.resolve();
  })});
  const started = orders.start();
  await entered.promise;
  assert.equal(orders.state('甲').loading, true);
  await orders.close();
  await started;
  assert.equal(aborted, true);
  assert.equal(orders.state('甲').status, 'closed');
  assert.equal(orders.state('甲').loading, false);
  assert.equal(orders.state('甲').count, null);
  await orders.start();
  assert.equal(calls.length, 1);
});


test('同日多场按业务时间切分，迟到支付归原场，不受其他主播待核影响', async t => {
  const at = value => Date.parse(`2026-12-08T${value}Z`);
  const payment = (id, name, time) => event(id, name, {order_time: new Date(at(time)).toISOString()});
  const first = {startedAt: at('01:00:00'), endedAt: at('02:00:00'), orderAnchorName: '甲'};
  const second = {startedAt: first.endedAt, endedAt: null};
  const firstPaid = payment('at-open', '甲', '01:00:00');
  const events = [payment('pre-open', '甲', '00:59:59.999'), firstPaid, {...firstPaid, id: 'second-notice'},
    payment('at-end', '甲', '02:00:00'), payment('in-second', '甲', '02:20:00'),
    {...payment('other-pending', '乙', '02:30:00'), external_user_id: null}];
  const {orders, calls, setNames} = await fixture(t, {response: params => page(params, events)});
  await orders.start();
  assert.equal(orders.state('甲', first).count, 1);
  assert.equal(orders.state('甲', second).count, 2);
  assert.equal(orders.state('甲', second).partial, false);
  assert.equal(orders.state('乙', first).count, 0);
  assert.equal(orders.state('乙', second).partial, true);
  assert.equal(orders.state('甲').count, 4);
  assert.equal(calls.length, 1);
  setNames([]);
  assert.equal(orders.state('甲', first).count, 1);
  assert.equal(orders.state('甲', second).status, 'unmatched');
  setNames(['甲', '甲']);
  assert.equal(orders.state('甲', first).status, 'ambiguous');
});

test('重启后回查跨午夜的已结束场次，同一窗口多主播共用查询且去除跨日重复回传', async t => {
  const start = '2026-12-07T15:30:00.000Z', end = '2026-12-07T17:00:00.000Z';
  const session = {startedAt: Date.parse(start), endedAt: Date.parse(end), orderAnchorName: '甲'};
  const paid = event('first-night', '甲', {order_time: start, received_at: '2026-12-07T15:45:00Z'});
  const delayed = event('second-night', '甲', {order_time: '2026-12-07T16:30:00Z'});
  const events = [paid, {...paid, id: 'repeat-next-day', received_at: received}, delayed,
    event('pre', '甲', {order_time: '2026-12-07T15:29:59.999Z'}), event('post', '甲', {order_time: end})];
  const {orders, calls, options} = await fixture(t, {response: params => page(params,
    events.filter(e => Date.parse(e.received_at) >= Date.parse(params.received_from) && Date.parse(e.received_at) < Date.parse(params.received_to)))});
  await orders.start();
  const restarted = createAnchorOrders(options);
  t.after(() => restarted.close());
  for (const reader of [orders, restarted]) {
    assert.equal(reader.state('甲', session).status, 'pending');
    assert.equal(reader.state('乙', session).loading, true);
    await waitFor(() => reader.state('甲', session).status === 'ready', '跨日历史查询未完成');
    assert.equal(reader.state('甲', session).count, 2);
    assert.equal(reader.state('乙', session).count, 0);
  }
  assert.equal(calls.filter(({params}) => params.received_from === '2026-12-06T16:00:00.000Z').length, 2);
});


test('无归属支付只影响相应时段的零判定，已核实的个人正数继续显示', async t => {
  const known = event('known', '甲'), missing = event('unnamed', null);
  const {orders} = await fixture(t, {response: params => page(params, [known, missing])});
  await orders.start();
  const all = {startedAt: Date.parse('2026-12-08T00:00:00Z'), endedAt: null};
  const later = {startedAt: Date.parse('2026-12-08T01:00:00Z'), endedAt: null};
  assert.equal(orders.state('甲', all).count, 1);
  assert.equal(orders.state('甲', all).partial, false);
  assert.equal(orders.state('乙', all).count, null);
  assert.equal(orders.state('乙', all).partial, true);
  assert.equal(orders.state('乙', later).count, 0);
  assert.equal(orders.state('乙', later).partial, false);
});

test('同笔订单有多个候选主播与付款时间时，候选人共享离散的待核时点并保留各自已核实单数', async t => {
  const start = Date.parse('2026-12-08T00:00:00Z');
  function payment(id, name, number, minutes) {
    return event(id, name, {order_no: number, order_detail: {orderSn: number, operation: {anchorName: name}},
      order_time: new Date(start + minutes * 60_000).toISOString()});
  }
  const events = [payment('1', '甲', 'shared', 5), payment('2', '乙', 'shared', 20),
    payment('3', '丙', 'shared', 35), payment('4', '甲', 'another', 20)];
  const {orders} = await fixture(t, {roster: ['甲', '乙', '丙', '丁'], response: params => page(params, events)});
  await orders.start();
  function result(name, first, last) {
    const {count, partial} = orders.state(name, {startedAt: start + first * 60_000, endedAt: start + last * 60_000});
    return [count, partial];
  }
  for (const name of ['甲', '乙', '丙']) {
    assert.deepEqual(result(name, 5, 6), [null, true]);
    assert.deepEqual(result(name, 6, 20), [0, false]);
    assert.deepEqual(result(name, 35, 36), [null, true]);
  }
  assert.deepEqual(result('甲', 20, 21), [1, true]);
  assert.deepEqual(result('丁', 0, 40), [0, false]);
});

test('多个历史主播、起始日共用一次接收范围扫描，超过31天分段并跨段去重', async t => {
  const earlier = Date.parse('2026-10-10T00:00:00Z');
  const later = Date.parse('2026-11-10T00:00:00Z');
  const original = event('oct-order', '甲', {received_at: new Date(earlier + 2000).toISOString(),
    order_time: new Date(earlier + 1000).toISOString()});
  const events = [original, {...original, id: 'duplicate-dec', received_at: received},
    event('nov-order', '乙', {received_at: received, order_time: new Date(later + 1000).toISOString()})];
  const {orders, calls} = await fixture(t, {response: params => {
    const from = Date.parse(params.received_from), to = Date.parse(params.received_to);
    assert.ok(to - from <= 31 * 86_400_000);
    return page(params, events.filter(e => from <= Date.parse(e.received_at) && Date.parse(e.received_at) < to));
  }});
  const oct = {startedAt: earlier, endedAt: earlier + 3600_000}, nov = {startedAt: later, endedAt: later + 3600_000};
  assert.equal(orders.state('乙', nov).loading, true);
  assert.equal(orders.state('甲', oct).loading, true);
  assert.equal(orders.state('丙', nov).loading, true);
  await waitFor(() => orders.state('甲', oct).status === 'ready', '跨月历史读取未完成');
  assert.equal(orders.state('乙', nov).count, 1);
  assert.equal(orders.state('甲', oct).count, 1);
  assert.equal(orders.state('丙', nov).count, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].params.received_to, calls[1].params.received_from);
});
