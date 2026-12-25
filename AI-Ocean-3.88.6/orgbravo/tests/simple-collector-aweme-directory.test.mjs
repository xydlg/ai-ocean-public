import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {serveCollector} from '../src/simple/collector-server.mjs';

const key = 'e2'.repeat(32);
const owner = randomUUID();
const orgalpha = {company: 'orgalpha', accountId: '123456789123456789'};
const orgbravo = {company: 'orgbravo', accountId: '223456789123456789'};
const other = {company: 'orgalpha', accountId: '323456789123456789'};
const at = Date.parse('2026-12-09T15:00:00+08:00');

function receipt(scope, observedAt, identities = [{handle: 'douyin_one', nickname: '直播号'}], status = 'ok') {
  const {company, accountId} = scope;
  return {version: 1, company, accountId, observedAt, status, identities};
}

async function until(read, check) {
  const end = performance.now() + 5000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await sleep(10);
  } while (performance.now() < end);
  assert.fail('目录状态等待超时 ' + JSON.stringify(value).slice(0, 500));
}

async function fixture(t, {clock = Date.now, readDirectory = scope => receipt(scope, clock()),
  options, knownAwemeAccess, withLiveRooms = false} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'aweme-directory-'));
  let server;
  t.after(async () => {
    try { await server?.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  const keyFile = join(directory, 'bridge.key');
  await writeFile(keyFile, key + '\n', {mode: 0o600});
  const calls = {directory: [], captures: [], access: [], live: [], browser: [], authorization: 0};
  const state = {list: () => ({accounts: [orgalpha, orgbravo, other], errors: {}})};
  const sources = {
    async listAccounts() { calls.authorization++; return state.list(); },
    async checkAccess(scope) { calls.access.push(scope.accountId); return true; },
    async captureApi(scope) { calls.captures.push(scope.accountId); throw new Error('无日报帧'); },
    async captureBrowser(scope) { calls.browser.push(scope.accountId); throw new Error('目录不需要浏览器'); },
  };
  server = await serveCollector({directory, keyFile, sources, port: 0, clock,
    readAwemeDirectory: scope => { calls.directory.push(scope.accountId); return readDirectory(scope); },
    knownAwemeAccess, awemeDirectoryOptions: {minIntervalMs: 1, ...options},
    readLiveRooms: withLiveRooms ? async ({company, accountId}) => {
      calls.live.push(accountId);
      return {version: 1, company, accountId, observedAt: clock(), status: 'ok', identities: [], rooms: []};
    } : undefined,
  });
  async function api(path, {method = 'GET', data, client = owner, token = key, origin} = {}) {
    const result = await fetch(server.url + path, {method, signal: AbortSignal.timeout(2000),
      headers: {'X-Collector-Client': client, Authorization: `Bearer ${token}`,
        ...(data && {'Content-Type': 'application/json'}), ...(origin && {Origin: origin})},
      body: data && JSON.stringify(data)});
    return {status: result.status, data: await result.json()};
  }
  const query = (accounts, {refreshId, ...options} = {}) =>
    api('/v1/aweme-directory', {method: 'POST', data: {accounts, refreshId}, ...options});
  async function publish(accounts, client = owner) {
    const {data: {storeId, revision}} = await api('/v1/bindings', {client});
    return api('/v1/bindings', {method: 'PUT', data: {storeId, revision, accounts}, client});
  }
  return {state, calls, api, query, publish};
}

function held(gate, signal) {
  signal.throwIfAborted();
  const value = Promise.withResolvers();
  const abort = () => value.reject(signal.reason);
  signal.addEventListener('abort', abort, {once: true});
  return Promise.race([gate.promise, value.promise]).finally(() => signal.removeEventListener('abort', abort));
}

test('抖音号目录支持空工作台、跨企业、重复户及反查授权，查询不触发直播、日报或浏览器', async t => {
  const gate = Promise.withResolvers();
  const env = await fixture(t, {withLiveRooms: true, readDirectory: async scope => {
    await held(gate, scope.signal);
    return receipt(scope, Date.now(), scope.company === 'orgalpha' ?
      [{handle: 'douyin_one', nickname: '直播号'}, {handle: 'douyin_one', nickname: '直播号'}] :
      [{handle: 'douyin_one', nickname: null}]);
  }});
  env.state.list = () => ({accounts: [orgalpha, orgbravo], errors: {}});
  const accounts = [orgalpha, orgbravo, orgalpha, other, {...orgbravo, company: 'orgalpha'}];
  assert.deepEqual(await env.query([]), {status: 200, data: {rows: [], pending: 0, failed: 0, total: 0}});
  assert.equal((await env.query(accounts, {origin: 'http://127.0.0.1'})).status, 403);
  assert.equal((await env.query(accounts, {token: 'incorrect'})).status, 403);
  assert.equal((await env.query([{...orgalpha, accountId: 123}])).status, 400);
  assert.equal((await env.query(Array.from({length: 1025}, () => orgalpha))).status, 400);
  assert.equal(env.calls.authorization, 0);
  assert.deepEqual(await env.query(accounts), {status: 200, data: {rows: [], pending: 2, failed: 2, total: 4}});
  await until(() => env.calls.directory.length, count => count === 2);
  assert.deepEqual(await env.query(accounts), {status: 200, data: {rows: [], pending: 2, failed: 2, total: 4}});
  gate.resolve();
  const {data} = await until(() => env.query(accounts), ({data}) => data.rows?.length === 2);
  assert.deepEqual(data.rows.map(({observedAt, ...row}) => row), [
    {...orgalpha, identities: [{handle: 'douyin_one', nickname: '直播号'}]},
    {...orgbravo, identities: [{handle: 'douyin_one', nickname: null}]},
  ]);
  assert.deepEqual(env.calls.directory.sort(), [orgalpha.accountId, orgbravo.accountId]);
  assert.deepEqual([env.calls.captures, env.calls.access, env.calls.live, env.calls.browser], [[], [], [], []]);
  const {data: bindings} = await env.api('/v1/bindings');
  assert.equal(bindings.claimed, false);
  assert.equal(bindings.revision, 0);
  assert.deepEqual(bindings.accounts, []);
});

test('目录持有未完成的官方查询时，正常绑定仍运行直播和报告；新的认领者独占目录', async t => {
  const gate = Promise.withResolvers();
  const env = await fixture(t, {withLiveRooms: true, readDirectory: async scope => {
    await held(gate, scope.signal);
    return receipt(scope, Date.now());
  }});
  const first = await env.query([other]);
  assert.equal(first.data.pending, 1);
  await until(() => env.calls.directory.length, count => count === 1);
  const newOwner = randomUUID();
  const {data: bindings} = await env.publish([orgalpha], newOwner);
  assert.equal(bindings.claimed, true);
  await until(() => env.calls, ({captures, live}) => captures.length && live.length);
  assert.equal((await env.query([other])).status, 423);
  assert.equal((await env.query([other], {client: newOwner})).data.pending, 1);
  gate.resolve();
  const {data} = await until(() => env.query([other], {client: newOwner}), ({data}) => data.rows?.length === 1);
  assert.equal(data.rows[0].accountId, other.accountId);
  const {data: current} = await env.api('/v1/bindings', {client: newOwner});
  assert.equal(current.revision, bindings.revision);
  assert.deepEqual(current.accounts.map(account => account.bindingId), bindings.accounts.map(account => account.bindingId));
  assert.deepEqual([...new Set([...env.calls.captures, ...env.calls.live])], [orgalpha.accountId]);
  assert.deepEqual(env.calls.directory, [other.accountId]);
  assert.deepEqual(env.calls.browser, []);
});

test('首次授权目录仍在读取时，已启动的请求也受新认领者限制', async t => {
  const requested = Promise.withResolvers(), gate = Promise.withResolvers();
  const env = await fixture(t);
  env.state.list = () => {
    requested.resolve();
    return gate.promise;
  };
  const previous = env.query([other]);
  await requested.promise;
  const ownerAfterClaim = randomUUID();
  assert.equal((await env.publish([orgalpha], ownerAfterClaim)).status, 200);
  gate.resolve({accounts: [other], errors: {}});
  assert.equal((await previous).status, 423);
  const {data} = await until(() => env.query([other], {client: ownerAfterClaim}), ({data}) => data.rows?.length === 1);
  assert.equal(data.rows[0].accountId, other.accountId);
});

test('目录按户保存空回执和指数退避，并在 TTL 后重读', async t => {
  let now = at;
  let invalid = true;
  let unknown = true;
  const env = await fixture(t, {clock: () => now, options: {ttlMs: 100, retryMs: 10}, readDirectory: scope => {
    if (scope.company === 'orgalpha') return receipt(scope, now, []);
    if (unknown) return receipt(scope, now, [], 'unknown');
    if (invalid) return {...receipt(scope, now), secret: 'invalid-private-field'};
    return receipt(scope, now);
  }});
  const accounts = [orgalpha, orgbravo];
  const {data: first} = await until(() => env.query(accounts), ({data}) => data.rows?.length === 1 && data.failed === 1);
  assert.deepEqual(first.rows[0].identities, []);
  assert.deepEqual(await env.query(accounts), {status: 200, data: first});
  assert.equal(env.calls.directory.length, 2);
  now += 10;
  unknown = false;
  await env.query(accounts);
  await until(() => env.query(accounts), ({data}) => data.failed === 1);
  now += 10;
  assert.equal((await env.query(accounts)).data.failed, 1);
  assert.equal(env.calls.directory.length, 3);
  now += 10;
  invalid = false;
  const {data: recovered} = await until(() => env.query(accounts), ({data}) => data.rows?.length === 2);
  assert.equal(recovered.failed, 0);
  assert.equal(env.calls.directory.length, 4);
  now += 80;
  const {data: expired} = await env.query(accounts);
  assert.equal(expired.pending, 1);
  assert.equal(expired.rows[0].accountId, orgbravo.accountId);
  const {data: refreshed} = await until(() => env.query(accounts), ({data}) => data.rows?.length === 2);
  assert.equal(refreshed.rows[0].observedAt, now);
  assert.equal(env.calls.directory.length, 5);
});

test('授权目录复核移除撤权户及尚在途中的回执，恢复授权时重读', async t => {
  let now = at;
  const gate = Promise.withResolvers();
  const firstPending = Promise.withResolvers();
  const env = await fixture(t, {clock: () => now, options: {authorizationTtlMs: 5}, readDirectory: async scope => {
    if (scope.company === 'orgbravo' && !firstPending.started) {
      firstPending.started = true;
      firstPending.resolve(scope.signal);
      await held(gate, scope.signal);
    }
    return receipt(scope, now);
  }});
  const accounts = [orgalpha, orgbravo];
  await until(() => env.query(accounts), ({data}) => data.rows?.length === 1 && data.pending === 1);
  const signal = await firstPending.promise;
  env.state.list = () => ({accounts: [], errors: {orgbravo: '夹具目录异常'}});
  now += 6;
  const revoked = await env.query(accounts);
  assert.deepEqual(revoked, {status: 200, data: {rows: [], pending: 0, failed: 2, total: 2}});
  assert.equal(signal.aborted, true);
  gate.resolve();
  assert.deepEqual(await env.query(accounts), revoked);
  env.state.list = () => ({accounts, errors: {}});
  now += 6;
  const {data: refreshed} = await until(() => env.query(accounts), ({data}) => data.rows?.length === 2);
  assert.deepEqual(refreshed.rows.map(row => row.observedAt), [now, now]);
  assert.equal(env.calls.directory.length, 4);
});

test('长授权读取返回待核并保留查询需求；当前已知的重授权日期淘汰旧缓存', async t => {
  let now = at;
  let restoredAt = 0;
  const initial = Promise.withResolvers();
  const env = await fixture(t, {clock: () => now, knownAwemeAccess: (_, since) => since === undefined || since >= restoredAt});
  env.state.list = () => initial.promise;
  assert.deepEqual(await env.query([orgalpha]), {status: 200, data: {rows: [], pending: 1, failed: 0, total: 1}});
  assert.deepEqual(env.calls.directory, []);
  initial.resolve({accounts: [orgalpha, orgbravo], errors: {}});
  await until(() => env.calls.directory.length, count => count === 1);
  const {data: first} = await until(() => env.query([orgalpha]), ({data}) => data.rows?.length === 1);
  assert.equal(first.rows[0].observedAt, at);
  now += 2;
  restoredAt = now;
  const check = await env.query([orgalpha]);
  assert.deepEqual(check, {status: 200, data: {rows: [], pending: 1, failed: 0, total: 1}});
  const {data: second} = await until(() => env.query([orgalpha]), ({data}) => data.rows?.length === 1);
  assert.equal(second.rows[0].observedAt, now);
  assert.equal(env.calls.authorization, 1);
  assert.equal(env.calls.directory.length, 2);
});

test('手动目录更新绕过旧缓存和退避，并按轮次保留空结果及单户失败', async t => {
  let now = at, phase = 'legacy';
  const gate = Promise.withResolvers();
  const env = await fixture(t, {clock: () => now, options: {retryMs: 60_000}, readDirectory: async scope => {
    if (phase === 'legacy') {
      return scope.company === 'orgalpha' ? receipt(scope, now) : receipt(scope, now, [], 'unknown');
    }
    if (phase === 'refresh') {
      if (scope.company === 'orgbravo') throw new Error('夹具官方接口失败');
      await held(gate, scope.signal);
      return receipt(scope, now, []);
    }
    return receipt(scope, now, [{handle: 'douyin_two', nickname: null}]);
  }});
  const accounts = [orgalpha, orgbravo];
  const settled = ({data}) => data.pending === 0;
  const legacy = await until(() => env.query(accounts), settled);
  assert.equal(legacy.data.rows.length, 1);
  assert.equal(legacy.data.failed, 1);

  now += 2;
  phase = 'refresh';
  const refresh = {refreshId: randomUUID()};
  const first = await env.query(accounts, refresh);
  assert.deepEqual(first.data, {rows: [], pending: 2, failed: 0, total: 2});
  await Promise.all([env.query([orgalpha], refresh), env.query([orgbravo, orgalpha], refresh)]);
  const waiting = await until(() => env.query(accounts, refresh), ({data}) => data.failed === 1);
  assert.deepEqual(waiting.data, {rows: [], pending: 1, failed: 1, total: 2});
  assert.deepEqual(await env.query(accounts), legacy);
  gate.resolve();
  const partial = await until(() => env.query(accounts, refresh), settled);
  assert.deepEqual(partial.data, {rows: [{...orgalpha, identities: [], observedAt: now}], pending: 0, failed: 1, total: 2});
  assert.deepEqual(await env.query([orgbravo], refresh), {status: 200, data: {rows: [], pending: 0, failed: 1, total: 1}});
  assert.equal(env.calls.directory.length, 4);

  now += 21 * 60_000;
  phase = 'recovered';
  assert.deepEqual(await env.query(accounts, refresh), partial);
  const next = {refreshId: randomUUID()};
  const recovered = await until(() => env.query(accounts, next), settled);
  assert.equal(recovered.data.failed, 0);
  assert.deepEqual(recovered.data.rows.map(row => [row.accountId, row.observedAt, row.identities[0].handle]), [
    [orgalpha.accountId, now, 'douyin_two'], [orgbravo.accountId, now, 'douyin_two'],
  ]);
  assert.deepEqual(await env.query(accounts, refresh), partial);
  assert.equal(env.calls.directory.length, 6);
});

test('手动轮次拒绝不完整请求并按桥接客户端、企业和完整广告户号隔离', async t => {
  const env = await fixture(t);
  const refreshId = randomUUID();
  const refresh = {refreshId};
  for (const invalid of [null, 12, '', 'not-a-uuid', refreshId + '\n', {refreshId}]) {
    assert.equal((await env.query([orgalpha], {refreshId: invalid})).status, 400);
  }
  for (const data of [{refreshId}, {accounts: [orgalpha], refreshId, extra: true}, {accounts: true, refreshId}]) {
    assert.equal((await env.query([orgalpha], {data})).status, 400);
  }
  assert.equal((await env.query([{...orgalpha, accountId: Number(orgalpha.accountId)}], refresh)).status, 400);
  assert.equal(env.calls.authorization, 0);

  const wrongCompany = {...orgalpha, company: orgbravo.company};
  const accounts = [orgalpha, wrongCompany, orgbravo];
  const ready = ({data}) => data.rows?.length === 2;
  const first = await until(() => env.query(accounts, refresh), ready);
  assert.deepEqual(first.data.rows.map(({company, accountId}) => ({company, accountId})), [orgalpha, orgbravo]);
  assert.equal(first.data.failed, 1);
  const secondClient = {...refresh, client: randomUUID()};
  assert.deepEqual((await env.query(accounts, secondClient)).data, {rows: [], pending: 2, failed: 1, total: 3});
  assert.equal((await until(() => env.query(accounts, secondClient), ready)).data.failed, 1);
  assert.deepEqual(await env.query(accounts, refresh), first);
  assert.equal(env.calls.directory.length, 4);
});

test('手动轮次的在途及已返回回执在掉权后失效，恢复授权须使用新轮次', async t => {
  let now = at, restoredAt = 0;
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const env = await fixture(t, {clock: () => now, options: {authorizationTtlMs: 5},
    knownAwemeAccess: (scope, since) => since === undefined || scope.company === 'orgbravo' || since >= restoredAt,
    readDirectory: async scope => {
      if (scope.company === 'orgbravo' && !started.active) {
        started.active = true;
        started.resolve(scope.signal);
        await held(gate, scope.signal);
      }
      return receipt(scope, now);
    }});
  const accounts = [orgalpha, orgbravo], refresh = {refreshId: randomUUID()};
  await until(() => env.query(accounts, refresh), ({data}) => data.rows?.length === 1 && data.pending === 1);
  const inFlight = await started.promise;
  now += 2;
  restoredAt = now;
  assert.deepEqual((await env.query(accounts, refresh)).data, {rows: [], pending: 1, failed: 1, total: 2});
  env.state.list = () => ({accounts: [orgalpha], errors: {}});
  now += 6;
  const revoked = await env.query(accounts, refresh);
  assert.deepEqual(revoked.data, {rows: [], pending: 0, failed: 2, total: 2});
  assert.equal(inFlight.aborted, true);
  gate.resolve();
  env.state.list = () => ({accounts, errors: {}});
  now += 6;
  assert.deepEqual(await env.query(accounts, refresh), revoked);
  const next = {refreshId: randomUUID()};
  const {data} = await until(() => env.query(accounts, next), ({data}) => data.rows?.length === 2);
  assert.deepEqual(data.rows.map(row => row.observedAt), [now, now]);
  assert.equal(env.calls.directory.length, 4);
});

test('完整接收 1024 户并按企业平行、同企业串行；超大目录回执可分批读取', async t => {
  const accounts = Array.from({length: 1024}, (_, i) => ({company: i % 2 ? 'orgalpha' : 'orgbravo', accountId: String(i + 1)}));
  const active = new Set();
  const dense = Array.from({length: 1200}, (_, i) => ({handle: 'handle' + 'x'.repeat(110) + i, nickname: '播'.repeat(128)}));
  const env = await fixture(t, {readDirectory: async scope => {
    assert.equal(active.has(scope.company), false);
    active.add(scope.company);
    try { await sleep(1); return receipt(scope, Date.now(), Number(scope.accountId) <= 8 ? dense : []); }
    finally { active.delete(scope.company); }
  }});
  env.state.list = () => ({accounts, errors: {}});
  const {data: initial} = await env.query(accounts);
  assert.equal(initial.total, 1024);
  assert.equal(initial.pending, 1024);
  const strong = await until(() => env.query(accounts), ({status}) => status === 413);
  assert.equal(strong.status, 413);
  const batches = [accounts.slice(0, 4), accounts.slice(4, 8), accounts.slice(8)];
  const replies = [];
  for (const batch of batches) replies.push(await until(() => env.query(batch), ({data}) => data.rows?.length === batch.length));
  assert.deepEqual(replies.map(({data}) => data.rows.length), [4, 4, 1016]);
  assert.equal(new Set(env.calls.directory).size, 1024);
  assert.equal(env.calls.directory.length, 1024);
  assert.deepEqual(env.calls.directory.slice(0, 4).sort(), ['1', '2', '3', '4']);
});

test('手动目录大回执按同一个刷新标识拆分，每户只查一次', async t => {
  const accounts = Array.from({length: 8}, (_, i) => ({
    company: i % 2 ? 'orgalpha' : 'orgbravo', accountId: '12345678912345678' + i,
  }));
  const dense = Array.from({length: 1200}, (_, i) => ({handle: 'handle' + 'x'.repeat(110) + i, nickname: '播'.repeat(128)}));
  const env = await fixture(t, {readDirectory: scope => receipt(scope, Date.now(), dense)});
  env.state.list = () => ({accounts, errors: {}});
  const refresh = {refreshId: randomUUID()};
  await until(() => env.query(accounts, refresh), ({status}) => status === 413);
  for (const page of [accounts.slice(0, 4), accounts.slice(4)]) {
    const reply = await until(() => env.query(page, refresh), ({status, data}) => status === 200 && data.pending === 0);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.data.rows.map(({company, accountId}) => ({company, accountId})), page);
    assert.equal(reply.data.pending + reply.data.failed, 0);
  }
  assert.equal(env.calls.directory.length, accounts.length);
});
