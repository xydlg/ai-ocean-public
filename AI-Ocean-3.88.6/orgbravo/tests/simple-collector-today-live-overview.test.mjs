import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {serveCollector} from '../src/simple/collector-server.mjs';
import {createCollectorTodayLiveRooms} from '../src/simple/collector-today-live-rooms.mjs';
import {createTodayLiveSchedule} from '../src/simple/collector-today-live-schedule.mjs';
import {openTodayLiveRoomStore} from '../src/simple/today-live-room-store.mjs';

const nowAt = Date.parse('2026-12-09T13:00:00+08:00');
const alpha = {company: 'orgalpha', accountId: '7000000000040001'};
const beta = {company: 'orgbravo', accountId: '7000000000040002'};
const another = {company: 'orgalpha', accountId: '7000000000040003'};
const roomId = '7000000000000040022';
const anchorId = '7000000000000040005';
const oldRoom = {roomId, anchorId, handle: 'host001', state: 'LIVING', startedAt: nowAt - 3_600_000, endedAt: null};

function reply(scope, at, rooms = []) {
  const {company, accountId} = scope;
  return {snapshot: {version: 1, company, accountId, status: 'ok', observedAt: at,
    identities: rooms.map(({handle, anchorId}) => ({handle, anchorId})), rooms},
  names: rooms.map(({anchorId}) => ({anchorId, nickname: '离线主播'}))};
}

async function waitFor(read, condition) {
  const deadline = performance.now() + 4000;
  do {
    const value = await read();
    if (condition(value)) return value;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail('今日场次 fixture 未进入预期状态');
}

async function serviceFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'collector-today-overview-'));
  const directory = join(root, 'state'), keyFile = join(root, 'bridge.key');
  const key = 'e8'.repeat(32), clientId = randomUUID();
  let server;
  t.after(async () => {
    try { await server?.close(); }
    finally { await rm(root, {recursive: true, force: true}); }
  });
  await writeFile(keyFile, key + '\n', {mode: 0o600});
  const calls = {reports: 0, checks: 0};
  async function open() {
    server = await serveCollector({port: 0, keyFile, directory,
      sources: {
        listAccounts: options.listAccounts ?? (() => ({accounts: [alpha, beta], errors: {}})),
        async checkAccess() { calls.checks++; return true; },
        async captureApi() { calls.reports++; throw new Error('离线夹具无日报'); },
      },
      clock: options.clock, readTodayLiveRooms: options.read, readLiveRooms: options.readBinding,
      todayLiveRoomsOptions: {background: true, minIntervalMs: 0, ...options.today},
      observeTodayLiveAccess: options.observeAccess, knownAwemeAccess: options.knownAccess});
  }
  async function call(path, body, method = 'POST', client = clientId) {
    const response = await fetch(server.url + path, {method, signal: AbortSignal.timeout(3000),
      headers: {Authorization: 'Bearer ' + key, 'X-Collector-Client': client, 'Content-Type': 'application/json'},
      body: JSON.stringify(body)});
    return {status: response.status, body: await response.json()};
  }
  const overview = (accounts, company, priorityAccountIds) => call('/v1/company-today-live-overview',
    {accounts, company, priorityAccountIds});
  await open();
  return {call, calls, overview, async restart() { await server.close(); await open(); }};
}

test('Ubuntu 启动时独立采两企业，未打开列表已入库，重启后历史与新鲜覆盖分别读取', async t => {
  let now = nowAt, first = true;
  const seen = [];
  const env = await serviceFixture(t, {clock: () => now, today: {ttlMs: 50, activeRefreshMs: 120_000},
    read(scope) {
      seen.push(scope.company);
      return reply(scope, now, scope.company === alpha.company && first ? [oldRoom] : []);
    }});
  await waitFor(() => seen.length, value => value === 2);
  assert.deepEqual(seen.sort(), ['orgalpha', 'orgbravo']);
  assert.deepEqual(env.calls, {reports: 0, checks: 0});
  const initial = (await env.overview([alpha], alpha.company)).body;
  assert.match(initial.authorizationGeneration, /^[0-9a-f-]{36}$/u);
  assert.equal(initial.date, '2026-12-09');
  assert.deepEqual(initial.accounts, [{accountId: alpha.accountId, status: 'ready', observedAt: now, authorizedSince: 0}]);
  assert.equal(initial.sources[0].roomId, roomId);
  assert.equal(initial.sources[0].nickname, '离线主播');
  assert.deepEqual((await env.overview([beta], beta.company)).body.sources, []);
  assert.equal((await env.overview([alpha], alpha.company, [beta.accountId])).status, 400);
  assert.equal((await env.overview([alpha], beta.company)).status, 400);
  assert.equal((await env.overview([alpha, another], alpha.company)).body.accounts[1].status, 'denied');

  now += 51;
  first = false;
  await env.restart();
  const recovered = (await env.overview([alpha], alpha.company)).body;
  assert.notEqual(recovered.authorizationGeneration, initial.authorizationGeneration);
  assert.equal(recovered.accounts[0].status, 'pending');
  assert.equal(recovered.accounts[0].observedAt, nowAt);
  assert.deepEqual(recovered.sources, initial.sources);
  assert.equal(seen.filter(company => company === alpha.company).length, 1);
});

test('超过后台户上限的当前授权账户显示失败，正常入队户可继续等待', async t => {
  const accounts = Array.from({length: 2049}, (_, index) => ({company: alpha.company, accountId: String(index + 1)}));
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const env = await serviceFixture(t, {clock: () => nowAt, listAccounts: () => ({accounts}),
    async read(scope) { await gate.promise; return reply(scope, nowAt); }});
  const view = await env.overview([accounts[2047], accounts[2048]], alpha.company);
  assert.equal(view.status, 200);
  assert.deepEqual(view.body.accounts.map(row => row.status), ['pending', 'failed']);
  assert.deepEqual(view.body.sources, []);
});

test('失去一个企业授权目录证明时，另一企业继续读，撤权以及重授权移除旧房间', async t => {
  let now = nowAt, list = {accounts: [alpha, beta], errors: {}}, notify, reads = 0, restoredAt = 0, blocked = false;
  const second = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const env = await serviceFixture(t, {clock: () => now, listAccounts: () => list, today: {authorizationTtlMs: 5,
    activeRefreshMs: 15, ordinaryRefreshMs: 1000}, knownAccess(scope, since) {
      return scope.company !== alpha.company || (!blocked && (since === undefined || since >= restoredAt));
    },
    observeAccess(callback) { notify = callback; },
    async read(scope) {
      if (scope.company === beta.company) return reply(scope, now);
      if (++reads === 1) return reply(scope, now, [oldRoom]);
      if (reads === 2) {
        second.resolve(scope.signal);
        await release.promise;
        return reply(scope, now, [oldRoom]);
      }
      return reply(scope, now);
    }});
  const initial = await waitFor(() => env.overview([alpha], alpha.company), ({body}) => body.sources?.length === 1);
  // Scope becomes unverifiable while the authorized response for a previous batch could still be in transit.
  blocked = true;
  const held = (await env.overview([alpha], alpha.company)).body;
  assert.equal(held.accounts[0].status, 'unverified');
  assert.notEqual(held.authorizationGeneration, initial.body.authorizationGeneration);
  assert.deepEqual(held.sources, []);
  blocked = false;
  now += 16;
  await env.overview([alpha], alpha.company);
  const signal = await second.promise;
  list = {accounts: [beta], errors: {orgalpha: '目录暂不可用'}};
  now += 6;
  const unavailable = (await env.overview([alpha], alpha.company)).body;
  assert.equal(unavailable.accounts[0].status, 'unverified');
  assert.deepEqual(unavailable.sources, []);
  assert.equal((await env.overview([beta], beta.company)).body.accounts[0].status, 'ready');

  notify(alpha.company, id => id === alpha.accountId, now);
  list = {accounts: [beta], errors: {}};
  now += 6;
  const denied = (await env.overview([alpha], alpha.company)).body;
  assert.equal(signal.aborted, true);
  assert.equal(denied.accounts[0].status, 'denied');
  assert.notEqual(denied.authorizationGeneration, initial.body.authorizationGeneration);
  assert.deepEqual(denied.sources, []);
  release.resolve();
  list = {accounts: [alpha, beta], errors: {}};
  restoredAt = now += 6;
  const restored = (await waitFor(() => env.overview([alpha], alpha.company), ({body}) => body.accounts?.[0].status === 'ready')).body;
  assert.notEqual(restored.authorizationGeneration, denied.authorizationGeneration);
  assert.equal(restored.accounts[0].authorizedSince, restoredAt);
  assert.deepEqual(restored.sources, []);
});

test('绑定通道已核实的观测可供历史查看，同时保持独立今日覆盖', async t => {
  const unboundReading = Promise.withResolvers();
  t.after(() => unboundReading.resolve());
  const env = await serviceFixture(t, {clock: () => nowAt, listAccounts: () => ({accounts: [alpha]}),
    async read(scope) { await unboundReading.promise; return reply(scope, nowAt); },
    readBinding(scope) { return reply(scope, nowAt, [oldRoom]).snapshot; }});
  const {body: binding} = await env.call('/v1/bindings', undefined, 'GET');
  const published = await env.call('/v1/bindings', {...binding, accounts: [alpha]}, 'PUT');
  assert.equal(published.status, 200);
  const found = await waitFor(() => env.overview([alpha], alpha.company), ({body}) => body.sources?.length === 1);
  assert.equal(found.body.sources[0].roomId, roomId);
  assert.equal(found.body.accounts[0].status, 'pending');
  assert.equal(found.body.accounts[0].observedAt, null);
  const {bindingId} = published.body.accounts[0];
  const verified = await env.call('/v1/live-rooms', {storeId: binding.storeId, bindingId});
  assert.equal(verified.body.snapshot.rooms[0].roomId, roomId);
  assert.equal(env.calls.reports, 1);
});

test('官方完整目录移除抖音号后，历史换代且旧场次接口替换该户缓存', async t => {
  let now = nowAt;
  const env = await serviceFixture(t, {clock: () => now, listAccounts: () => ({accounts: [alpha]}),
    read(scope) { return reply(scope, now, now === nowAt ? [oldRoom] : []); }});
  const initial = (await waitFor(() => env.overview([alpha], alpha.company), ({body}) => body.sources?.length === 1)).body;
  const legacy = () => env.call('/v1/company-today-live-rooms', {company: alpha.company, accounts: [alpha]});
  assert.equal((await legacy()).body.snapshots[0].rooms[0].roomId, roomId);
  now += 120_000;
  const reduced = await waitFor(() => env.overview([alpha], alpha.company), ({body}) => body.accounts?.[0].observedAt === now);
  assert.notEqual(reduced.body.authorizationGeneration, initial.authorizationGeneration);
  assert.deepEqual(reduced.body.sources, []);
  assert.deepEqual((await legacy()).body.snapshots[0].rooms, []);
});

test('百个同房同号仅一个活跃主查，主查失败时转给已验证备选，普通队列保留轮次', () => {
  const observedAt = nowAt - 900_000;
  const duplicates = Array.from({length: 100}, (_, index) => ({
    scope: {company: alpha.company, accountId: String(1000 + index)}, failures: 0, dueAt: nowAt, priorityUntil: 0,
    hint: {observedAt, lastActiveAt: nowAt - 120_000, active: true, activeRooms: [oldRoom],
      handles: [oldRoom.handle], reportedHandles: [oldRoom.handle]},
  }));
  // A directory account without a room never preempts an account with the exact handle on a room.
  const directory = {...duplicates[0], scope: {company: alpha.company, accountId: '1'}, hint: {
    ...duplicates[0].hint, active: false, activeRooms: [], handles: ['shared_other'], reportedHandles: [],
  }};
  const reporter = {...directory, scope: {company: alpha.company, accountId: '2'},
    hint: {...directory.hint, reportedHandles: ['shared_other']}};
  const picker = createTodayLiveSchedule({activeRefreshMs: 120_000, refreshMs: 300_000, ordinaryRefreshMs: 900_000});
  const entries = [directory, reporter, ...duplicates];
  const candidates = () => picker.select(entries, nowAt).get(alpha.company);
  const first = candidates();
  assert.equal(first.get('active').entry, duplicates[0]);
  assert.equal(first.get('preferred').entry, reporter);
  assert.equal(first.get('ordinary').entry, directory);
  // Each priority is continuously overdue, yet the ordinary queue keeps its place.
  assert.deepEqual(Array.from({length: 4}, () => picker.pick(alpha.company, first, nowAt)),
    [duplicates[0], reporter, duplicates[0], directory]);
  duplicates[0].hint.observedAt = nowAt;
  reporter.hint.observedAt = nowAt;
  assert.equal(candidates().get('active').due, nowAt + 120_000);
  assert.equal(candidates().get('preferred').due, nowAt + 300_000);
  duplicates[0].failures = 1;
  assert.equal(candidates().get('active').entry, duplicates[1]);
  assert.equal(candidates().get('preferred').entry, reporter);
  reporter.failures = 1;
  assert.equal(candidates().get('preferred').entry, directory);
});

test('后台闲置时按低频发现授权，实际采集到期要先续验', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-today-discovery-'));
  const store = openTodayLiveRoomStore(directory);
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: nowAt});
  const discoveries = [], reads = [];
  const scheduler = createCollectorTodayLiveRooms({background: true, store, clock: Date.now,
    signal: new AbortController().signal, authorizationTtlMs: 5000, authorizationDiscoveryMs: 60_000,
    ordinaryRefreshMs: 90_000, listAccounts() {
      discoveries.push(Date.now());
      return {accounts: [alpha]};
    }, read(scope) {
      reads.push(Date.now());
      return reply(scope, Date.now());
    }});
  t.after(async () => { await scheduler.close(); store.close(); await rm(directory, {recursive: true, force: true}); });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  async function advance(ms) { t.mock.timers.tick(ms); await settle(); }
  scheduler.start();
  await settle();
  assert.deepEqual(discoveries, [nowAt]);
  assert.deepEqual(reads, [nowAt]);
  await advance(59_999);
  assert.deepEqual(discoveries, [nowAt]);
  await advance(1);
  assert.deepEqual(discoveries, [nowAt, nowAt + 60_000]);
  assert.deepEqual(reads, [nowAt]);
  await advance(30_000);
  assert.deepEqual(discoveries, [nowAt, nowAt + 60_000, nowAt + 90_000]);
  assert.deepEqual(reads, [nowAt, nowAt + 90_000]);
});

test('今日历史因写库失败暂扣授权，目录观察与另一企业可以继续', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-today-revocation-'));
  const durable = openTodayLiveRoomStore(directory);
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: nowAt});
  let pendingWrite = false, observe, alphaReads = 0;
  const store = {...durable, invalidateWhere(...args) {
    if (pendingWrite) throw new Error('离线夹具模拟今日库暂时不可写');
    durable.invalidateWhere(...args);
  }};
  const scheduler = createCollectorTodayLiveRooms({background: true, store, clock: Date.now,
    signal: new AbortController().signal, retryMs: 10, minIntervalMs: 0,
    listAccounts: () => ({accounts: [alpha, beta]}), observeAccess(callback) { observe = callback; }, read(scope) {
      return reply(scope, Date.now(), scope.company === alpha.company && ++alphaReads === 1 ? [oldRoom] : []);
    }});
  t.after(async () => { await scheduler.close(); durable.close(); await rm(directory, {recursive: true, force: true}); });
  scheduler.start();
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  const initial = await scheduler.overview([alpha], alpha.company);
  assert.equal(initial.sources.length, 1);
  pendingWrite = true;
  assert.doesNotThrow(() => observe(alpha.company, id => id === alpha.accountId, Date.now()));
  const blocked = await scheduler.overview([alpha], alpha.company);
  assert.notEqual(blocked.authorizationGeneration, initial.authorizationGeneration);
  assert.equal(blocked.accounts[0].status, 'unverified');
  assert.deepEqual(blocked.sources, []);
  assert.equal((await scheduler.overview([beta], beta.company)).accounts[0].status, 'ready');
  pendingWrite = false;
  t.mock.timers.tick(10);
  await settle();
  const recovered = await scheduler.overview([alpha], alpha.company);
  assert.notEqual(recovered.authorizationGeneration, blocked.authorizationGeneration);
  assert.equal(recovered.accounts[0].authorizedSince, nowAt + 10);
  assert.equal(recovered.accounts[0].status, 'ready');
  assert.deepEqual(recovered.sources, []);
});

test('单户完整回执写失败时隐藏旧场，迟到的绑定回执和身份重授都不能复活旧场', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-today-write-recovery-'));
  const durable = openTodayLiveRoomStore(directory);
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: nowAt});
  let alphaReads = 0, writing = true;
  const store = {...durable, save(value, options) {
    if (!writing && value.snapshot.company === alpha.company) throw new Error('模拟本户完整回执写入失败');
    return durable.save(value, options);
  }, invalidate(scope, at) {
    if (!writing && scope.company === alpha.company) throw new Error('模拟本户撤权边界写入失败');
    durable.invalidate(scope, at);
  }};
  const scheduler = createCollectorTodayLiveRooms({background: true, store, clock: Date.now,
    signal: new AbortController().signal, activeRefreshMs: 20, retryMs: 10, minIntervalMs: 0,
    listAccounts: () => ({accounts: [alpha, beta]}), read(scope) {
      if (scope.company === beta.company) return reply(scope, Date.now());
      alphaReads++;
      const value = reply(scope, Date.now(), alphaReads === 1 ? [oldRoom] : []);
      if (alphaReads === 3) value.snapshot.identities = [{handle: oldRoom.handle, anchorId}];
      return value;
    }});
  t.after(async () => { await scheduler.close(); durable.close(); await rm(directory, {recursive: true, force: true}); });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  async function advance(ms) { t.mock.timers.tick(ms); await settle(); }
  scheduler.start();
  await settle();
  const initial = await scheduler.overview([alpha], alpha.company);
  assert.equal(initial.sources[0].roomId, roomId);
  assert.equal((await scheduler.query([alpha], alpha.company)).snapshots.length, 1);
  writing = false;
  await advance(20);
  assert.equal(alphaReads, 2);
  // The write rolled back, so privacy depends on the scheduler withholding the previous rows.
  assert.equal(durable.read(alpha, Date.now()).sources[0].roomId, roomId);
  const blocked = await scheduler.overview([alpha], alpha.company);
  assert.notEqual(blocked.authorizationGeneration, initial.authorizationGeneration);
  assert.equal(blocked.accounts[0].status, 'unverified');
  assert.deepEqual(blocked.sources, []);
  assert.deepEqual((await scheduler.query([alpha], alpha.company)).snapshots, []);
  assert.equal((await scheduler.overview([beta], beta.company)).accounts[0].status, 'ready');

  writing = true;
  scheduler.onBindingRead(reply(alpha, Date.now(), [oldRoom]).snapshot, nowAt + 1);
  assert.equal(durable.read(alpha, Date.now()).sources[0].observedAt, nowAt);
  await advance(10);
  assert.equal(alphaReads, 3);
  const recovered = await scheduler.overview([alpha], alpha.company);
  assert.notEqual(recovered.authorizationGeneration, blocked.authorizationGeneration);
  assert.equal(recovered.accounts[0].status, 'ready');
  assert.equal(recovered.accounts[0].authorizedSince, nowAt + 30);
  assert.deepEqual(recovered.sources, []);
  scheduler.onBindingRead(reply(alpha, Date.now(), [oldRoom]).snapshot, nowAt + 1);
  assert.deepEqual((await scheduler.overview([alpha], alpha.company)).sources, []);
});

test('单户撤权回执和库写入同时失败，采集器关闭再启动会隔离旧房至新回执', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-history-dirty-stop-'));
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: nowAt});
  let durable = openTodayLiveRoomStore(directory), scheduler, failWrites = false;
  const release = Promise.withResolvers(), settle = () => new Promise(resolve => setImmediate(resolve));
  t.after(async () => {
    release.resolve();
    try { await scheduler?.close(); }
    finally { durable.close(); await rm(directory, {recursive: true, force: true}); }
  });
  function build(store, read) {
    return createCollectorTodayLiveRooms({background: true, store, clock: Date.now, signal: new AbortController().signal,
      activeRefreshMs: 20, retryMs: 100, listAccounts: () => ({accounts: [alpha]}), read, minIntervalMs: 0});
  }
  const unstable = {...durable, save(value, options) {
    if (failWrites) throw new Error('写入失败');
    return durable.save(value, options);
  }, invalidate(scope, at) {
    if (failWrites) throw new Error('撤权写入失败');
    return durable.invalidate(scope, at);
  }};
  scheduler = build(unstable, scope => reply(scope, Date.now(), failWrites ? [] : [oldRoom]));
  scheduler.start();
  await settle();
  assert.equal((await scheduler.overview([alpha], alpha.company)).sources.length, 1);
  failWrites = true;
  t.mock.timers.tick(20);
  await settle();
  assert.equal((await scheduler.overview([alpha], alpha.company)).accounts[0].status, 'unverified');
  await Promise.all([scheduler.close(), scheduler.close()]);
  durable.close();
  durable = openTodayLiveRoomStore(directory);
  const newRoom = {...oldRoom, roomId: '7000000000000040006'};
  scheduler = build(durable, async scope => {
    await release.promise;
    return reply(scope, Date.now(), [newRoom]);
  });
  scheduler.start();
  await settle();
  const empty = await scheduler.overview([alpha], alpha.company);
  assert.deepEqual(empty.sources, []);
  assert.equal(empty.accounts[0].status, 'pending');
  assert.equal(empty.accounts[0].observedAt, null);
  release.resolve();
  await settle();
  assert.deepEqual((await scheduler.overview([alpha], alpha.company)).sources.map(row => row.roomId), [newRoom.roomId]);
});

test('后台跨北京时间零点先查近期活跃主户，旧房间不会作为今日历史，限流只暂停同企业', async t => {
  const midnight = Date.parse('2026-12-10T00:00:00+08:00');
  const start = midnight - 50;
  const directory = await mkdtemp(join(tmpdir(), 'collector-today-midnight-'));
  const store = openTodayLiveRoomStore(directory);
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: start});
  const old = reply(alpha, start, [oldRoom]);
  old.names = old.names.map(row => ({...alpha, ...row}));
  assert.equal(store.save(old, {startedAt: start, now: start}), true);
  let limited = false;
  const reads = [];
  const scheduler = createCollectorTodayLiveRooms({background: true, store, clock: Date.now,
    signal: new AbortController().signal, minIntervalMs: 1, authorizationTtlMs: 1000,
    listAccounts: () => ({accounts: [another, alpha, beta]}),
    read(scope) {
      reads.push([scope.accountId, Date.now()]);
      const value = reply(scope, Date.now());
      if (scope.accountId === alpha.accountId && !limited) {
        limited = true;
        value.snapshot.status = 'unknown';
        return {...value, retryAfterMs: 100};
      }
      return value;
    }});
  t.after(async () => { await scheduler.close(); store.close(); await rm(directory, {recursive: true, force: true}); });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  async function advance(ms) { t.mock.timers.tick(ms); await settle(); }
  scheduler.start();
  await settle();
  assert.deepEqual(reads, [[another.accountId, start], [beta.accountId, start]]);

  await advance(50);
  assert.ok(reads.some(([id, at]) => id === beta.accountId && at === midnight));
  assert.equal(reads.filter(([id]) => id === alpha.accountId).length, 1);
  assert.equal(reads.filter(([id]) => id === another.accountId).length, 1);
  const view = await scheduler.overview([alpha, another], alpha.company);
  assert.equal(view.date, '2026-12-10');
  assert.deepEqual(view.sources, []);
  assert.equal(view.accounts[0].status, 'failed');
  await advance(99);
  assert.equal(reads.filter(([id]) => id === another.accountId).length, 1);
  await advance(1);
  assert.deepEqual(reads.filter(([id]) => id === another.accountId), [[another.accountId, start], [another.accountId, midnight + 100]]);
});
