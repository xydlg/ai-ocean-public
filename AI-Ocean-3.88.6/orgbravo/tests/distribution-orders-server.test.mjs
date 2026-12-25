import assert from 'node:assert/strict';
import {chmod, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createOrderReads} from '../src/distribution/orders.mjs';

const day = 86_400_000, minute = 60_000;
const start = Date.parse('2026-12-08T00:00:00+08:00');
const query = {name: '离线主播', from: start, to: null};
const body = {queries: [query]};
const secret = 'private-fixture-only';
const empty = ({page, page_size}) => Response.json({success: true,
  data: {page, page_size, total: 0, has_more: false, items: []}});
const rejected = status => cause => cause.status === status && !String(cause).includes(secret);

async function fixture(t, respond = empty) {
  const directory = await mkdtemp(join(tmpdir(), 'distribution-order-server-'));
  const tokenFile = join(directory, 'token');
  await writeFile(tokenFile, secret + '\n', {mode: 0o600});
  let now = start + 3 * 60 * minute;
  const calls = [];
  const service = createOrderReads({clock: () => now, tokenFile, fetchImpl: async (url, init) => {
    assert.equal(url, 'https://orders.example.invalid/api/example/orders/orgbravo-data/query');
    const request = JSON.parse(init.body);
    calls.push({request, init});
    return respond(request, init, calls.length);
  }});
  t.after(async () => {
    try { await service.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  return {...service, tokenFile, calls, now: () => now, advance(ms) { now += ms; }};
}

test('只接受限定的聚合条件，64 项边界、重复窗口和健康请求均可用', async t => {
  const f = await fixture(t);
  for (const bad of [null, [], {}, {queries: [], tokenFile: secret}, {queries: Array(65).fill(query)},
    ...[null, {}, {...query, order_no: secret}, {...query, name: ''}, {...query, name: '甲\n乙'},
      {...query, name: '甲'.repeat(121)}, {...query, from: '0'}, {...query, from: -1}, {...query, from: 0},
      {...query, to: start - 1}, {...query, to: f.now() + 1}, {...query, to: 0.5}].map(row => ({queries: [row]}))]) {
    await assert.rejects(f.handle(bad), rejected(400));
  }
  assert.equal(f.calls.length, 0);
  const queries = Array(64).fill(query);
  const reply = await f.handle({queries});
  assert.deepEqual(reply, {asOf: f.now(), partial: false, rows: queries.map(row => ({...row, count: 0, partial: false}))});
  assert.deepEqual(await f.handle({queries: []}), {asOf: f.now(), partial: false, rows: []});
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer ' + secret);
  assert.equal(f.calls[0].init.redirect, 'manual');
  assert.deepEqual(f.calls[0].request.product_sns, ['SN00000001-001', 'SN00000001-002']);
});

test('并发历史窗口共用最早起始日，当日独立查询，同一批截止一致', async t => {
  const f = await fixture(t);
  const older = {...query, from: start - 3 * day + minute, to: start - day};
  const newer = {...query, from: start - 2 * day + minute};
  const replies = await Promise.all([f.handle({queries: [older, query]}), f.handle({queries: [newer]}), f.handle(body)]);
  assert.ok(replies.every(reply => reply.asOf === f.now()));
  assert.deepEqual(f.calls.map(({request}) => Date.parse(request.received_from)), [start, start - 3 * day]);
  assert.ok(f.calls.every(({request}) => Date.parse(request.received_to) === f.now()));
  f.advance(minute);
  assert.deepEqual(await f.handle({queries: [newer]}), replies[1]);
  assert.equal(f.calls.length, 2);
});

test('新开场和刚下播的固定截止不能使用更早的缓存冒充完整结果', async t => {
  const f = await fixture(t);
  await f.handle(body);
  f.advance(minute);
  assert.equal((await f.handle({queries: [{...query, from: f.now() - 1}]})).asOf, f.now());
  f.advance(minute);
  assert.equal((await f.handle({queries: [{...query, to: f.now() - 1}]})).asOf, f.now());
  assert.equal(f.calls.length, 3);
});

test('单人取消不打断其他人共用的扫描，关闭会中止最后一项并拒绝新请求', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), second = Promise.withResolvers();
  const f = await fixture(t, async (params, {signal}, n) => {
    if (n === 1) {
      entered.resolve(signal);
      await release.promise;
      return empty(params);
    }
    second.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
  });
  t.after(release.resolve);
  const owner = new AbortController();
  const first = f.handle(body, owner.signal);
  const other = f.handle(body);
  const signal = await entered.promise;
  owner.abort();
  await assert.rejects(first, {name: 'AbortError'});
  assert.equal(signal.aborted, false);
  release.resolve();
  assert.equal((await other).rows[0].count, 0);
  assert.equal(f.calls.length, 1);
  f.advance(10 * minute);
  const stopped = assert.rejects(f.handle(body), rejected(503));
  const active = await second.promise;
  await f.close();
  await stopped;
  assert.ok(active.aborted);
  await assert.rejects(f.handle(body), rejected(503));
});

test('每次请求复核服务凭据，轮换后清缓存，宽权限、链接和移除均拒绝', async t => {
  const f = await fixture(t);
  await f.handle(body);
  await writeFile(f.tokenFile, 'replacement');
  await f.handle(body);
  assert.equal(f.calls[1].init.headers.Authorization, 'Bearer replacement');
  await chmod(f.tokenFile, 0o644);
  await assert.rejects(f.handle(body), rejected(503));
  await rm(f.tokenFile);
  await assert.rejects(f.handle(body), rejected(503));
  const other = f.tokenFile + '-other';
  await writeFile(other, secret, {mode: 0o400});
  await symlink(other, f.tokenFile);
  await assert.rejects(f.handle(body), rejected(503));
  assert.equal(f.calls.length, 2);
});

test('扫描中撤换凭据或跨过北京时间零点，旧结果不能发布或留作下轮缓存', async t => {
  const f = await fixture(t, async (params, _init, n) => {
    if (n === 1) await writeFile(f.tokenFile, 'replacement');
    if (n === 2) f.advance(day);
    return empty(params);
  });
  await assert.rejects(f.handle(body), rejected(503));
  await assert.rejects(f.handle(body), rejected(503));
  const reply = await f.handle({queries: [{...query, from: start + day}]});
  assert.equal(reply.asOf, f.now());
  assert.equal(f.calls.length, 3);
});

test('上游拒绝、错来源、限流或不可核实的正文只返回脱敏错误，绝不合成零单', async t => {
  const bad = [
    [503, () => new Response(secret, {status: 403})],
    [502, params => Response.json({success: true, data: {...params, total: 1, has_more: false, items: [{id: secret}]}})],
    [429, () => new Response(secret, {status: 429, headers: {'Retry-After': '60'}})],
    [502, () => Response.json({success: false, error: secret})],
  ];
  const f = await fixture(t, (params, _init, n) => bad[n - 1][1](params));
  for (const [status] of bad) await assert.rejects(f.handle(body), rejected(status));
  assert.equal(f.calls.length, bad.length);
});

test('不断移动查询起点不能无限强制复扫，已覆盖的请求仍可读，十分钟后恢复', async t => {
  const f = await fixture(t);
  const refresh = () => f.handle({queries: [{...query, from: f.now() - 1}]});
  for (let i = 0; i < 8; i++) {
    await refresh();
    f.advance(100);
  }
  await assert.rejects(refresh(), rejected(429));
  await f.handle(body);
  assert.equal(f.calls.length, 8);
  f.advance(10 * minute);
  assert.equal((await refresh()).asOf, f.now());
});

test('当日刷新后混查不得回退到旧历史快照，扩展范围复用最新截止', async t => {
  const f = await fixture(t);
  const mixed = {queries: [query, {...query, from: start - day}]};
  await f.handle(mixed);
  f.advance(minute);
  const fresh = await f.handle({queries: [{...query, to: f.now()}]});
  f.advance(minute);
  const expanded = await f.handle(mixed);
  assert.equal(expanded.asOf, fresh.asOf);
  assert.deepEqual(f.calls.map(({request}) => Date.parse(request.received_from)), [start, start - day, start, start - day]);
  assert.equal(Date.parse(f.calls.at(-1).request.received_to), fresh.asOf);
  assert.deepEqual(await f.handle(mixed), expanded);
  assert.equal(f.calls.length, 4);
});
