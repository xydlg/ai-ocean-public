import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {maxBindings} from '../src/simple/collector-protocol.mjs';
import {serveCollector} from '../src/simple/collector-server.mjs';
import {createCollectorTodayLiveRooms} from '../src/simple/collector-today-live-rooms.mjs';
import {readTodayLiveRooms} from '../src/simple/today-live-rooms-client.mjs';

const key = 'ce'.repeat(32);
const owner = randomUUID();
const alpha = {company: 'orgalpha', accountId: '123456789123456789'};
const beta = {company: 'orgbravo', accountId: '223456789123456789'};
const absent = {company: 'orgbravo', accountId: '323456789123456789'};
const anchorId = '7000000000000040021';
const roomId = '7000000000000040022';
const title = '主播甲';
const path = '/v1/today-live-rooms';

function receipt({company, accountId}, observedAt, live = false) {
  return {snapshot: {version: 1, company, accountId, observedAt, status: 'ok',
    identities: live ? [{handle: 'host001', anchorId}] : [],
    rooms: live ? [{handle: null, anchorId, roomId, state: 'LIVING', startedAt: observedAt - 10_000, endedAt: null}] : []},
    names: live ? [{anchorId, nickname: title}] : []};
}

async function harness(t, list, read, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'collector-today-live-rooms-'));
  const keyFile = join(root, 'bridge.key');
  await writeFile(keyFile, key + '\n', {mode: 0o600});
  let server, captures = 0;
  t.after(async () => {
    try { await server?.close(); }
    finally { await rm(root, {recursive: true, force: true}); }
  });
  const sources = {
    async listAccounts() { return {accounts: await list(), errors: {}}; },
    async checkAccess() { return true; },
    async captureApi() { captures++; throw new Error('广告报表采集须有单独持久绑定'); },
    async captureBrowser() { assert.fail('今日场次仅走官方 API'); },
  };
  const {roomOptions, ...collectorOptions} = options;
  server = await serveCollector({directory: join(root, 'state'), port: 0, keyFile, sources, readTodayLiveRooms: read,
    todayLiveRoomsOptions: {minIntervalMs: 1, ...roomOptions}, ...collectorOptions});
  async function call(url, data, client = owner, credential = key) {
    const response = await fetch(server.url + url, {method: data === undefined ? 'GET' : 'POST',
      headers: {Authorization: 'Bearer ' + credential, 'X-Collector-Client': client,
        ...(data !== undefined && {'Content-Type': 'application/json'})},
      ...(data !== undefined && {body: JSON.stringify(data)})});
    return {status: response.status, body: await response.json()};
  }
  const query = accounts => call(path, {accounts}).then(({status, body}) => {
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  });
  return {call, query, captures: () => captures};
}

async function until(read, ready) {
  const deadline = performance.now() + 10_000;
  for (;;) {
    const reply = await read();
    if (ready(reply)) return reply;
    if (performance.now() > deadline) assert.fail('今日场次未取得预期回执');
    await delay(15);
  }
}

test('今日场次只读取当前授权户，空场户有成功回执，未绑定户不启动报表采集', async t => {
  const reads = [], release = Promise.withResolvers();
  const env = await harness(t, () => [alpha, beta], async scope => {
    reads.push(scope.company + '/' + scope.accountId);
    await release.promise;
    return receipt(scope, Date.now(), scope.company === alpha.company);
  });
  const initialBindings = await env.call('/v1/bindings');
  assert.equal(initialBindings.body.claimed, false);
  assert.equal((await env.call(path, {accounts: [alpha]}, owner, 'invalid')).status, 403);
  assert.equal((await env.call(path, {accounts: [alpha, alpha]})).status, 400);
  assert.equal((await env.call(path, {accounts: [{...alpha, accountId: Number(alpha.accountId)}]})).status, 400);
  const oversized = Array.from({length: 129}, (_, index) => ({company: alpha.company, accountId: String(index + 1)}));
  assert.equal((await env.call(path, {accounts: oversized})).status, 400);
  assert.equal(reads.length, 0);
  try {
    const first = await env.query([alpha, beta, absent]);
    assert.deepEqual(first, {snapshots: [], names: [], pending: 2, failed: 1, total: 3});
  } finally { release.resolve(); }
  const reply = await until(() => env.query([alpha, beta, absent]), value => value.pending === 0);
  assert.equal(reply.failed, 1);
  assert.deepEqual(reply.snapshots.map(row => [row.company, row.accountId, row.status, row.rooms.length]),
    [[alpha.company, alpha.accountId, 'ok', 1], [beta.company, beta.accountId, 'ok', 0]]);
  assert.equal(reply.snapshots[0].rooms[0].roomId, roomId);
  assert.deepEqual(reply.names, [{...alpha, anchorId, nickname: title}]);
  assert.equal(reads.length, 2);
  assert.equal(env.captures(), 0);
  assert.deepEqual(await env.call('/v1/bindings'), initialBindings);
});

test('今日场次 collector 至本机客户端保留缺失开播时间，并继续校验户归属和昵称', async t => {
  const env = await harness(t, () => [alpha], async scope => {
    const reading = receipt(scope, Date.now(), true);
    reading.snapshot.rooms[0].startedAt = null;
    return reading;
  });
  const reply = await until(() => env.query([alpha]), value => value.pending === 0);
  const signal = AbortSignal.timeout(5000);
  const read = await readTodayLiveRooms([alpha], env.query, signal);
  assert.equal(read.failed, 0);
  assert.equal(reply.snapshots[0].rooms[0].startedAt, null);
  assert.deepEqual(read.snapshots, reply.snapshots);
  assert.deepEqual(read.nicknames, new Map([[`${alpha.company}/${alpha.accountId}/ocean-anchor:${anchorId}`, title]]));
  await assert.rejects(readTodayLiveRooms([alpha], async () => ({...reply, snapshots: [{...reply.snapshots[0], ...beta}]}),
    signal), {status: 502});
  await assert.rejects(readTodayLiveRooms([alpha], async () => ({...reply, names: [{...reply.names[0], ...beta}]}),
    signal), {status: 502});
});

test('撤权不复用缓存，跨北京时间午夜丢弃昨日回执并重新查询', async t => {
  let now = Date.parse('2026-12-09T23:59:00+08:00');
  let accounts = [alpha, beta];
  const reads = [];
  const env = await harness(t, () => accounts, async scope => {
    reads.push([scope.accountId, now]);
    return receipt(scope, now);
  }, {clock: () => now});
  const before = await until(() => env.query([alpha, beta]), value => value.snapshots.length === 2);
  assert.ok(before.snapshots.every(snapshot => snapshot.observedAt === now));
  accounts = [alpha];
  now = Date.parse('2026-12-10T00:00:01+08:00');
  const after = await env.query([alpha, beta]);
  assert.equal(after.failed, 1);
  assert.equal(after.pending + after.snapshots.length, 1);
  assert.ok(after.snapshots.every(row => row.accountId === alpha.accountId && row.observedAt === now));
  const refreshed = await until(() => env.query([alpha, beta]), value => value.snapshots.length === 1);
  assert.equal(refreshed.failed, 1);
  assert.equal(refreshed.snapshots[0].observedAt, now);
  assert.deepEqual(reads.map(([id]) => id).sort(), [alpha.accountId, alpha.accountId, beta.accountId].sort());
});

test('不接受跨账户或未核实的直播回执，并在失败退避后恢复', async t => {
  let now = Date.parse('2026-12-09T16:00:00+08:00');
  let retry = false, reads = 0;
  const env = await harness(t, () => [alpha], async scope => {
    reads++;
    return receipt(retry ? scope : beta, now);
  }, {clock: () => now, roomOptions: {retryMs: 1000}});
  const failed = await until(() => env.query([alpha]), value => value.failed > 0);
  assert.equal(failed.snapshots.length, 0);
  assert.equal(reads, 1);
  const blocked = await env.query([alpha]);
  assert.equal(blocked.failed, 1);
  assert.equal(reads, 1);
  retry = true;
  now += 1001;
  const current = await until(() => env.query([alpha]), value => value.snapshots.length === 1);
  assert.equal(current.failed, 0);
  assert.equal(reads, 2);
});

test('637 户能够分批完成，单企业并发为 1，重复轮询合用回执', async t => {
  const accounts = Array.from({length: 637}, (_, index) => ({company: index < 333 ? alpha.company : beta.company,
    accountId: '170000000000' + String(1000 + index)}));
  const batches = [];
  for (let start = 0; start < accounts.length; start += 128) batches.push(accounts.slice(start, start + 128));
  const active = new Set(), read = new Set();
  const env = await harness(t, () => accounts, async scope => {
    assert.equal(active.has(scope.company), false);
    assert.equal(read.has(scope.accountId), false);
    active.add(scope.company);
    read.add(scope.accountId);
    await delay(1, undefined, {signal: scope.signal});
    active.delete(scope.company);
    return receipt(scope, Date.now());
  });
  const replies = await until(() => Promise.all(batches.map(env.query)), values =>
    values.every(value => value.pending === 0));
  assert.equal(replies.reduce((total, value) => total + value.failed, 0), 0);
  assert.equal(replies.reduce((total, value) => total + value.snapshots.length, 0), accounts.length);
  assert.equal(read.size, accounts.length);
  assert.equal(env.captures(), 0);
});

test('企业范围查询可一次登记超过 128 户且拒绝异企和越界请求', async t => {
  const accounts = Array.from({length: 333}, (_, index) => ({company: alpha.company, accountId: String(index + 1)}));
  const collector = createCollectorTodayLiveRooms({listAccounts: async () => ({accounts}),
    read: scope => receipt(scope, Date.now()), clock: Date.now, signal: new AbortController().signal});
  t.after(() => collector.close());
  await assert.rejects(collector.query(accounts), {status: 400});
  await assert.rejects(collector.query([], 'unknown'), {status: 400});
  await assert.rejects(collector.query([alpha, beta], alpha.company), {status: 400});
  await assert.rejects(collector.query(Array(maxBindings + 1).fill(alpha), alpha.company), {status: 400});
  const reply = await collector.query(accounts, alpha.company);
  assert.equal(reply.total, accounts.length);
  assert.equal(reply.pending + reply.snapshots.length, accounts.length);
  assert.equal(reply.failed, 0);
});

test('慢授权完成后自动派发原批次中的现授权户', {timeout: 5000}, async t => {
  const listReleased = Promise.withResolvers(), started = Promise.withResolvers();
  const reads = [];
  const env = await harness(t, async () => {
    await listReleased.promise;
    return [alpha, beta];
  }, async scope => {
    reads.push(scope.accountId);
    if (reads.length === 2) started.resolve();
    return receipt(scope, Date.now(), scope.accountId === alpha.accountId);
  });
  t.after(() => listReleased.resolve());
  assert.deepEqual(await env.query([alpha, beta, absent]), {snapshots: [], names: [], pending: 3, failed: 0, total: 3});
  assert.deepEqual(reads, []);
  listReleased.resolve();
  await started.promise;
  assert.deepEqual(reads.sort(), [alpha.accountId, beta.accountId]);
  const ready = await env.query([alpha, beta, absent]);
  assert.equal(ready.snapshots.length, 2);
  assert.equal(ready.failed, 1);
});

test('有效回执在慢授权续验后继续交付，撤权户从回执和名称中移除', {timeout: 5000}, async t => {
  let now = Date.parse('2026-12-09T12:00:00+08:00'), authorizations = 0, accounts = [alpha, beta];
  const env = await harness(t, async () => {
    authorizations++;
    if (authorizations === 2) await delay(1720);
    if (authorizations === 3) await delay(650);
    return accounts;
  }, scope => receipt(scope, now, true), {clock: () => now});
  const before = await until(() => env.query([alpha, beta]), value => value.snapshots.length === 2);
  now += 5001;
  const checked = await Promise.all([env.query([alpha]), env.query([beta])]);
  assert.equal(authorizations, 2);
  assert.deepEqual(checked.flatMap(reply => reply.snapshots), before.snapshots);
  assert.deepEqual(checked.flatMap(reply => reply.names), before.names);
  assert.ok(checked.every(reply => reply.pending === 0 && reply.failed === 0));
  now += 5001;
  accounts = [beta];
  const revoked = await env.query([alpha, beta]);
  assert.equal(authorizations, 3);
  assert.deepEqual(revoked, {snapshots: before.snapshots.slice(1), names: before.names.slice(1), pending: 0, failed: 1, total: 2});
});

test('快照未到期时及早续验，续验失败后不再交付旧回执', {timeout: 5000}, async t => {
  let now = Date.parse('2026-12-09T12:00:00+08:00'), authorizations = 0;
  const renewal = Promise.withResolvers(), renewing = Promise.withResolvers();
  const env = await harness(t, async () => {
    if (++authorizations > 1) {
      renewing.resolve();
      await renewal.promise;
      throw new Error('授权目录暂不可用');
    }
    return [alpha];
  }, scope => receipt(scope, now, true), {clock: () => now});
  t.after(() => renewal.resolve());
  const before = await until(() => env.query([alpha]), value => value.snapshots.length === 1);
  now += 3100;
  const whileRenewing = await Promise.all([env.query([alpha]), env.query([alpha])]);
  assert.deepEqual(whileRenewing, [before, before]);
  await renewing.promise;
  assert.equal(authorizations, 2);
  renewal.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const unavailable = await env.query([alpha]);
  assert.deepEqual(unavailable, {snapshots: [], names: [], pending: 0, failed: 1, total: 1});
});

test('已过期的授权在续验等待结束后仍未确认时只返回待查', {timeout: 5000}, async t => {
  let now = Date.parse('2026-12-09T12:00:00+08:00'), authorizations = 0;
  const renewal = Promise.withResolvers();
  const env = await harness(t, async () => {
    if (++authorizations > 1) await renewal.promise;
    return [alpha];
  }, scope => receipt(scope, now, true), {clock: () => now,
    roomOptions: {authorizationWaitMs: 5, authorizationCachedWaitMs: 50}});
  t.after(() => renewal.resolve());
  const before = await until(() => env.query([alpha]), value => value.snapshots.length === 1);
  now += 5001;
  assert.deepEqual(await env.query([alpha]), {snapshots: [], names: [], pending: 1, failed: 0, total: 1});
  renewal.resolve();
  const verified = await until(() => env.query([alpha]), value => value.snapshots.length === 1);
  assert.deepEqual(verified, before);
});

function mockScheduler(t, options, now = '2026-12-09T12:00:00+08:00') {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: Date.parse(now)});
  const collector = createCollectorTodayLiveRooms({clock: Date.now, signal: new AbortController().signal,
    minIntervalMs: 1, ttlMs: 30, interestMs: 20, ...options});
  t.after(() => collector.close());
  return {
    query: (accounts, company = alpha.company) => collector.query(accounts, company),
    async advance(ms) {
      t.mock.timers.tick(ms);
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('同日有房户过期重开先读，每次插队后按普通次序读三户', async t => {
  const ordinary = Array.from({length: 7}, (_, index) => ({company: alpha.company, accountId: String(100 + index)}));
  const rooms = Array.from({length: 3}, (_, index) => ({company: alpha.company, accountId: String(200 + index)}));
  const accounts = [...ordinary, ...rooms], reads = [];
  const scheduler = mockScheduler(t, {listAccounts: async () => ({accounts}), read(scope) {
    reads.push(scope.accountId);
    return receipt(scope, Date.now(), rooms.some(account => account.accountId === scope.accountId));
  }});
  await scheduler.query(rooms);
  for (let i = 0; i < rooms.length; i++) await scheduler.advance(1);
  assert.deepEqual(reads, rooms.map(room => room.accountId));
  reads.length = 0;
  await scheduler.advance(40);
  assert.deepEqual(reads, []);
  const first = await scheduler.query(accounts);
  assert.deepEqual(first, {snapshots: [], names: [], pending: accounts.length, failed: 0, total: accounts.length});
  await scheduler.advance(0);
  const partial = await scheduler.query(accounts);
  assert.deepEqual(partial.snapshots.map(snapshot => snapshot.accountId), [rooms[0].accountId]);
  assert.deepEqual(partial.names, [{...rooms[0], anchorId, nickname: title}]);
  for (let i = 0; i < accounts.length; i++) await scheduler.advance(1);
  assert.deepEqual(reads, ['200', '100', '101', '102', '201', '103', '104', '105', '202', '106']);
  const done = await scheduler.query(accounts);
  assert.equal(done.snapshots.length, accounts.length);
  assert.equal(done.names.length, rooms.length);
});

test('提示过期、跨日或授权中断后，同户旧场次不参与优先派发', async t => {
  for (const scenario of ['提示到期', '午夜', '移除户', '已观察到授权重授']) {
    await t.test(scenario, async st => {
      const ordinary = {company: alpha.company, accountId: '4'};
      let accounts = [ordinary, alpha], restoredAt = 0;
      const reads = [];
      const scheduler = mockScheduler(st, {authorizationTtlMs: 100, listAccounts: async () => ({accounts}),
        knownAccess(scope, since) { return scope.accountId !== alpha.accountId || since === undefined || since >= restoredAt; },
        read(scope) {
          reads.push(scope.accountId);
          return receipt(scope, Date.now(), scope.accountId === alpha.accountId);
        }}, scenario === '午夜' ? '2026-12-09T23:59:59.950+08:00' : undefined);
      await scheduler.query([alpha]);
      await scheduler.advance(40);
      assert.deepEqual(reads, [alpha.accountId]);
      reads.length = 0;
      if (scenario === '提示到期') await scheduler.advance(60 * 60_000);
      if (scenario === '午夜') await scheduler.advance(20);
      if (scenario === '移除户') {
        accounts = [ordinary];
        await scheduler.advance(101);
        assert.equal((await scheduler.query([alpha])).failed, 1);
        accounts = [ordinary, alpha];
        await scheduler.advance(101);
      }
      if (scenario === '已观察到授权重授') restoredAt = Date.now();
      const reply = await scheduler.query(accounts);
      assert.equal(reply.snapshots.length, 0);
      await scheduler.advance(0);
      assert.deepEqual(reads, [ordinary.accountId]);
    });
  }
});

test('快照到期也保留同户失败退避', async t => {
  let reads = 0;
  const scheduler = mockScheduler(t, {ttlMs: 8, refreshMs: 5, retryMs: 25, interestMs: 30,
    listAccounts: async () => ({accounts: [alpha]}), read(scope) {
      if (++reads === 2) throw new Error('本户读取失败');
      return receipt(scope, Date.now(), true);
    }});
  await scheduler.query([alpha]);
  await scheduler.advance(0);
  await scheduler.advance(5);
  assert.equal(reads, 2);
  assert.equal((await scheduler.query([alpha])).snapshots.length, 1);
  t.mock.timers.setTime(Date.now() + 3);
  assert.equal((await scheduler.query([alpha])).failed, 1);
  await scheduler.advance(21);
  assert.equal(reads, 2);
  await scheduler.advance(1);
  assert.equal(reads, 3);
});

test('企业限流期间另一企业仍可采集，同企后续读取遵守 Retry-After', async t => {
  const other = {company: alpha.company, accountId: '4'};
  const accounts = [alpha, other, beta], reads = [];
  const scheduler = mockScheduler(t, {ttlMs: 300, interestMs: 500, retryMs: 10, listAccounts: async () => ({accounts}), read(scope) {
    reads.push(scope.accountId);
    const reading = receipt(scope, Date.now());
    if (scope.accountId === alpha.accountId && reads.length === 1) {
      reading.snapshot.status = 'unknown';
      return {...reading, retryAfterMs: 100};
    }
    return reading;
  }});
  await scheduler.query([alpha, other]);
  await scheduler.advance(0);
  await scheduler.query([beta], beta.company);
  await scheduler.advance(99);
  assert.deepEqual(reads, [alpha.accountId, beta.accountId]);
  await scheduler.advance(1);
  await scheduler.advance(1);
  assert.deepEqual(reads, [alpha.accountId, beta.accountId, other.accountId, alpha.accountId]);
});
