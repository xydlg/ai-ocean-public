import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer as createHttp} from 'node:http';
import {createServer as createUnix} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createOcean, createOrgbravoGet} from '../src/orgbravo/ocean.mjs';
import {OceanAccessError, oceanPaths as paths} from '../src/orgbravo/ocean-data.mjs';
import {createOceanThrottle} from '../src/orgbravo/ocean-throttle.mjs';
import {createOceanTransport, createOrgbravoReadThrottle} from '../src/orgbravo/ocean-transport.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';

const first = '8800010000000100001';
const second = '8800010000000100002';
const third = '8800010000000100003';
const core = {data_topic: 'STD_BASIC_DATA', dimensions: ['cdp_project_id']};
const audience = {...core, dimensions: [...core.dimensions, 'audience_adjustment_id']};
const material = {data_topic: 'MATERIAL_DATA', dimensions: ['material_id', 'cdp_promotion_id']};
const limits = {concurrency: 1, pathIntervalMs: 5, accountIntervalMs: 10, waitMs: 2000, queueLimit: 18};

async function local(t, throttle, blocked) {
  const dir = await mkdtemp(join(tmpdir(), 'td-rate-'));
  const socketPath = join(dir, 'grant');
  const token = randomUUID();
  const broker = createUnix(socket => socket.end(JSON.stringify({app_id: orgbravoAppId, access_token: token,
    access_token_expires_at: Date.now() + 60_000})));
  const calls = [];
  const gates = new Map(blocked.map(key => [key, {started: Promise.withResolvers(), release: Promise.withResolvers()}]));
  const server = createHttp(async (request, response) => {
    if (request.headers['access-token'] !== token || request.method !== 'GET') return response.writeHead(403).end();
    const params = new URL(request.url, 'http://127.0.0.1').searchParams;
    const key = params.get('key');
    calls.push(key);
    const gate = gates.get(key);
    if (gate) {
      gate.started.resolve();
      await gate.release.promise;
    }
    const code = Number(params.get('code'));
    if (code === 429) return response.writeHead(429, {'Retry-After': '0.12'}).end();
    if (code) response.setHeader('X-RateLimit-RetryIn', params.get('retryIn') ?? '0.04');
    response.end(JSON.stringify({code, data: {key}}));
  });
  t.after(async () => {
    for (const {release} of gates.values()) release.resolve();
    server.closeAllConnections();
    await Promise.all([server, broker].map(item => new Promise(resolve => item.close(resolve))));
    await rm(dir, {recursive: true, force: true});
  });
  broker.listen(socketPath);
  server.listen(0, '127.0.0.1');
  await Promise.all([once(broker, 'listening'), once(server, 'listening')]);
  const get = createOceanTransport({socketPath, appId: orgbravoAppId, throttle,
    root: 'http://127.0.0.1:' + server.address().port + '/open_api/', apiTimeoutMs: 4000, grantTimeoutMs: 1000,
    maxResponseBytes: 4096});
  return {get, calls, server, started: key => gates.get(key).started.promise, release: key => gates.get(key).release.resolve()};
}

test('抖音号首笔请求在分配连接时停顿，下一户仍按实际发送间隔发出，无须等待首笔回执', async t => {
  const throttle = createOrgbravoReadThrottle();
  const {get, calls, release} = await local(t, throttle, ['slow']);
  const path = paths.awemes;
  const created = channel('http.client.request.created'), sent = channel('http.client.request.start');
  const starts = [], finishes = [];
  const observe = ({request}) => {
    if (!request.path.startsWith('/open_api/' + path)) return;
    request.once('finish', () => finishes.push(performance.now()));
    if (!starts.length) request.once('socket', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80));
  };
  const record = ({request}) => {
    if (request.path.startsWith('/open_api/' + path)) starts.push(performance.now());
  };
  created.subscribe(observe);
  sent.subscribe(record);
  t.after(() => {
    created.unsubscribe(observe);
    sent.unsubscribe(record);
  });
  const slow = get(path, {advertiser_id: first, key: 'slow'});
  const next = get(path, {advertiser_id: second, key: 'next'}).finally(() => release('slow'));
  assert.deepEqual(await Promise.all([slow, next]), [{key: 'slow'}, {key: 'next'}]);
  assert.deepEqual(calls, ['slow', 'next']);
  assert.equal(starts.length, 2);
  assert.equal(finishes.length, 2);
  const interval = throttle.intervalMs(path);
  assert.equal(interval, 220);
  t.diagnostic(JSON.stringify({gap: starts[1] - starts[0], sinceFinish: starts[1] - finishes[0]}));
  assert.ok(starts[1] - starts[0] >= interval - 10, 'awemes 只读请求发送过早');
  assert.ok(starts[1] - finishes[0] >= interval);
});

test('连接被拒或发出前撤权会释放同接口准备槽，后续请求仍可发送', async t => {
  const throttle = createOrgbravoReadThrottle();
  const path = paths.awemes;
  const offline = await local(t, throttle, []);
  const {get, calls} = await local(t, throttle, []);
  await new Promise(resolve => offline.server.close(resolve));
  const controller = new AbortController();
  const reason = Object.assign(new OceanAccessError('目录切换'), {kind: 'directoryChange'});
  const created = channel('http.client.request.created');
  const errors = [];
  const observe = ({request}) => {
    if (!request.path.startsWith('/open_api/' + path)) return;
    request.once('error', error => errors.push(error.code));
    if (request.path.includes('key=cancel')) controller.abort(reason);
  };
  created.subscribe(observe);
  t.after(() => created.unsubscribe(observe));
  const refused = assert.rejects(offline.get(path, {key: 'refused'}), /只读响应无效/u);
  const cancelled = assert.rejects(get(path, {key: 'cancel'}, controller.signal), error => error === reason);
  const next = get(path, {key: 'next'});
  await Promise.all([refused, cancelled, next]);
  assert.deepEqual(errors, ['ECONNREFUSED', 'ABORT_ERR']);
  assert.deepEqual(calls, ['next']);
  assert.equal(get.readStats().paths[path].requests, 1);
});

test('请求已通过校验后遇到限流，迟到的发送与回执均不计入连续八次恢复', async t => {
  const throttle = createOceanThrottle(limits);
  const {get} = await local(t, throttle, []);
  const path = paths.awemes;
  const sent = channel('http.client.request.start');
  const limit = ({request}) => {
    if (request.path.startsWith('/open_api/' + path)) throttle.coolDown(50, path, first, 'readPath', 40110);
  };
  sent.subscribe(limit);
  try {
    await get(path, {advertiser_id: first});
  } finally {
    sent.unsubscribe(limit);
  }
  assert.equal(get.readStats().paths[path].cooldownRejected, 0);
  await delay(60);
  for (let i = 0; i < 8; i++) {
    assert.equal(throttle.intervalMs(path), limits.pathIntervalMs * 2);
    await get(path, {advertiser_id: second});
  }
  assert.equal(throttle.intervalMs(path), limits.pathIntervalMs);
  assert.equal(get.readStats().paths[path].requests, 9);
});

test('按原始配额保留三成余量，接口、单户、秒、分钟与原间隔同时取最严值', () => {
  const quotas = {
    [paths.standard]: {qps: 100, qpm: 1000, accountQps: 10},
    [paths.rooms]: {qps: 5, qpm: 500, accountQps: 2},
    [paths.report]: {qps: 10, qpm: 120, accountQpm: 40},
    [paths.reportConfig]: {qps: 1, accountQpm: 1},
    [paths.costs]: {qpm: 60},
  };
  const throttle = createOrgbravoReadThrottle(quotas);
  quotas[paths.report].accountQpm = 1000;
  for (const [path, interval, account] of [
    [paths.standard, 550, 550], [paths.rooms, 334, 1000], [paths.report, 715, 2143],
    [paths.reportConfig, 1429, 85_715], [paths.costs, 1429, 1429], [paths.marketing, 220, 220],
  ]) {
    assert.equal(throttle.intervalMs(path), interval);
    assert.equal(throttle.intervalMs(path, first), account);
  }
  assert.throws(() => createOrgbravoReadThrottle({[paths.rooms]: {qps: 0}}), /配额/u);
});

test('生产读取共用一个配额和计数器，拒绝同一进程中冲突的配额', () => {
  const options = {appId: orgbravoAppId, socketPath: join(tmpdir(), 'unused.sock'),
    oceanReadQuotas: {[paths.standard]: {qpm: 100, qps: 2}}};
  const get = createOrgbravoGet(options);
  const {readStats} = createOcean({get});
  assert.equal(createOrgbravoGet(structuredClone(options)).readStats, readStats);
  assert.equal(readStats().paths[paths.standard].intervalMs, 1000);
  assert.deepEqual(readStats().quotaPaths, [paths.standard]);
  assert.deepEqual(createOrgbravoReadThrottle().readStats().quotaPaths, []);
  assert.throws(() => createOrgbravoGet({...options, oceanReadQuotas: undefined}), /共用同一份配额/u);
});

test('同户配置报表按分钟配额排队，其他户按接口秒配额先发，户号不唯一时不发送', async t => {
  const path = paths.reportConfig;
  const throttle = createOrgbravoReadThrottle({[path]: {qps: 5, accountQpm: 60}});
  const {get, calls} = await local(t, throttle, []);
  const read = (key, advertiser_id) => get(path, {key, advertiser_id});
  const start = performance.now();
  const one = read('first', first), queued = read('same', first);
  await Promise.all([one, read('other', second)]);
  assert.ok(performance.now() - start >= 334);
  await queued;
  assert.ok(performance.now() - start >= 1429);
  await assert.rejects(get(path, {advertiser_id: first, account_ids: [second]}), /唯一的广告户/u);
  await assert.rejects(get(path, {}), /唯一的广告户/u);
  assert.deepEqual(calls, ['first', 'other', 'same']);
  assert.equal(get.readStats().paths[path].requests, 3);
});

for (const [path, code, interval, accountInterval] of [
  [paths.standard, 40100, 10, 10], [paths.marketing, 40110, 10, 10],
  [paths.report, 40130, 5, 20], [paths.awemes, 429, 5, 5],
]) {
  test('限流 ' + code + ' 分开统计真实发送、排队拦截和恢复，诊断不含查询内容', async t => {
    const {get, calls, started, release} = await local(t, createOceanThrottle(limits), ['private']);
    const {readStats} = createOcean({get});
    const read = key => get(path, {advertiser_id: first, key});
    const failure = assert.rejects(get(path, {advertiser_id: first, key: 'private', code, retryIn: '0.12'}),
      {code, retryAfterMs: 120});
    await started('private');
    const queued = assert.rejects(read('queued'), {kind: 'cooldown'});
    release('private');
    await Promise.all([failure, queued]);
    await assert.rejects(read('blocked'), {kind: 'cooldown'});
    assert.deepEqual(calls, ['private']);
    const snapshot = readStats();
    const row = snapshot.paths[path];
    assert.equal(row.requests, 1);
    assert.equal(row.requestsLastMinute, 1);
    assert.equal(row.limited, 1);
    assert.equal(row.limitsByCode[code], 1);
    assert.equal(row.lastCode, code);
    assert.equal(row.cooldownRejected, 2);
    assert.ok(row.lastLimitedAt >= snapshot.since && row.retryAt > snapshot.at);
    assert.equal(snapshot.globalRetryAt !== null, code === 429);
    assert.equal(row.lastRecoveredAt, null);
    assert.equal(row.intervalMs, interval);
    assert.equal(row.accountIntervalMs, accountInterval);
    assert.equal(row.recovering, code !== 429);
    assert.doesNotMatch(JSON.stringify(snapshot), new RegExp(first + '|private|advertiser_id|access_token', 'u'));
    row.limitsByCode[code] = 0;
    row.requests = 0;
    await delay(130);
    for (let index = 0; index < 8; index++) await read('recover');
    const recovered = readStats().paths[path];
    assert.equal(recovered.requests, calls.length);
    assert.equal(recovered.limitsByCode[code], 1);
    assert.equal(recovered.retryAt, null);
    assert.ok(recovered.lastRecoveredAt >= row.retryAt);
    assert.equal(recovered.intervalMs, recovered.baseIntervalMs);
    assert.equal(recovered.recovering, false);
    assert.equal(recovered.accountIntervalMs, path === paths.report ? 10 : recovered.baseIntervalMs);
  });
}

test('空闲时同一轮提交的同户核心报表优先于先登记的素材', async t => {
  const {get, calls} = await local(t, createOceanThrottle({...limits, concurrency: 3}), []);
  await Promise.all([
    get(paths.report, {key: 'material', ...material, advertiser_id: first}),
    get(paths.report, {key: 'core', ...core, advertiser_id: first}),
  ]);
  assert.deepEqual(calls, ['core', 'material']);
});

test('同户排队先发直播、消耗和开关，再发核心报表，受众及素材按原序发送', async t => {
  const {get, calls, started, release} = await local(t, createOceanThrottle(limits), ['start']);
  const start = get(paths.standard, {key: 'start'});
  await started('start');
  const report = (key, data) => get(paths.report, {key, ...data, advertiser_id: first});
  const work = [
    report('audience', audience), report('material', material),
    report('standardMaterial', {data_topic: 'STD_MATERIAL_DATA'}),
    report('core', core), get(paths.rooms, {key: 'live'}), get(paths.costs, {key: 'cost'}),
    get(paths.marketing, {key: 'control'}),
  ];
  release('start');
  await Promise.all([start, ...work]);
  assert.deepEqual(calls, ['start', 'live', 'cost', 'control', 'core', 'audience', 'material', 'standardMaterial']);
});

test('补充报表受并发上限约束，其他户核心报表和直播仍有空位', async t => {
  const throttle = createOceanThrottle({...limits, concurrency: 3});
  const {get, calls, started, release} = await local(t, throttle, ['material', 'core']);
  const active = get(paths.report, {key: 'material', ...material, advertiser_id: first});
  await started('material');
  const queued = get(paths.report, {key: 'audience', ...audience, advertiser_id: second});
  await delay(30);
  const basic = get(paths.report, {key: 'core', ...core, advertiser_id: third});
  await started('core');
  const next = get(paths.report, {key: 'next', ...core, advertiser_id: second});
  await delay(30);
  await get(paths.rooms, {key: 'live'});
  assert.deepEqual(calls, ['material', 'core', 'live']);
  release('material');
  await next;
  release('core');
  await Promise.all([active, queued, basic]);
  assert.deepEqual(calls, ['material', 'core', 'live', 'next', 'audience']);
});

test('素材及配置不能占满等待队列，报表饱和仍为消耗读取保留位置', async t => {
  const throttle = createOceanThrottle({...limits, queueLimit: 6});
  const {get, calls, started, release} = await local(t, throttle, ['start']);
  const start = get(paths.standard, {key: 'start'});
  await started('start');
  const extras = [get(paths.reportConfig, {key: 'config', data_topics: ['STD_MATERIAL_DATA']}),
    get(paths.report, {key: 'material', ...material})];
  await assert.rejects(get(paths.report, {key: 'overflow', ...audience}), /队列已满/u);
  const reports = [1, 2, 3].map(id => get(paths.report, {key: String(id), ...core}));
  await assert.rejects(get(paths.report, {key: 'rejected', ...core}), /队列已满/u);
  const cost = get(paths.costs, {key: 'cost'});
  release('start');
  await Promise.all([start, ...extras, ...reports, cost]);
  assert.deepEqual(calls.slice(0, 3), ['start', 'cost', '1']);
  assert.deepEqual(calls.filter(key => key !== 'config'), ['start', 'cost', '1', '2', '3', 'material']);
  assert.equal(calls.length, 7);
});

test('受众等待超过排队期限的一半后先于后来请求发送', async t => {
  const throttle = createOceanThrottle({...limits, waitMs: 1200});
  const {get, calls, started, release} = await local(t, throttle, ['start']);
  const start = get(paths.standard, {key: 'start'});
  await started('start');
  const early = get(paths.report, {key: 'early', ...audience, advertiser_id: first});
  await delay(650);
  const later = [get(paths.rooms, {key: 'live'}), get(paths.report, {key: 'late', ...core, advertiser_id: first})];
  release('start');
  await Promise.all([start, early, ...later]);
  assert.deepEqual(calls, ['start', 'early', 'live', 'late']);
});

test('补充请求触发 40130 时同户高优先级报表也须冷却，其他户和直播可继续发送', async t => {
  const {get, calls, started, release} = await local(t, createOceanThrottle(limits), ['limited']);
  const scope = {cooldownScope: 'reportAccount'};
  const active = assert.rejects(get(paths.report, {key: 'limited', ...material, advertiser_id: first, code: 40130}),
    {...scope, code: 40130, retryAfterMs: 40});
  await started('limited');
  const queued = assert.rejects(get(paths.report, {key: 'blocked', ...core, advertiser_id: first}),
    {...scope, kind: 'cooldown'});
  const other = get(paths.report, {key: 'other', ...core, advertiser_id: second});
  const live = get(paths.rooms, {key: 'live', advertiser_id: first});
  release('limited');
  await Promise.all([active, queued, other, live]);
  assert.deepEqual(calls, ['limited', 'live', 'other']);
});

test('生产同户报表与智擎接口分别连续八次恢复，短期再次限流按四倍间隔发送', {timeout: 30_000}, async t => {
  const throttle = createOrgbravoReadThrottle();
  const {get} = await local(t, throttle, []);
  await Promise.all([[paths.report, 40130, 650], [paths.standard, 40100, 550]].map(async ([path, code, base]) => {
    const read = (advertiser_id, failure) => get(path, {advertiser_id, code: failure, key: path});
    await assert.rejects(read(first, code), {code});
    assert.equal(throttle.intervalMs(path, first), base * 2);
    await delay(60);
    for (let i = 0; i < 8; i++) {
      assert.equal(throttle.intervalMs(path, first), base * 2);
      await read(first);
    }
    assert.equal(throttle.intervalMs(path, first), base);
    await assert.rejects(read(path === paths.standard ? second : first, code), {code});
    assert.equal(throttle.intervalMs(path, first), base * 4);
    assert.equal(throttle.intervalMs(path, second), path === paths.standard ? base * 4 : base);
  }));
  assert.equal(throttle.intervalMs(paths.report), 450);
  assert.equal(throttle.intervalMs(paths.rooms), 220);
});

test('复发窗口到期后同户再次受限从两倍开始，未配置窗口时保留原恢复策略', async t => {
  for (const window of [400, 0]) {
    const throttle = createOceanThrottle({...limits, repeatWindowsMs: {[paths.report]: window}});
    const {get} = await local(t, throttle, []);
    const read = code => get(paths.report, {key: 'report', ...core, advertiser_id: first, code});
    await assert.rejects(read(40130), {code: 40130});
    await delay(60);
    for (let i = 0; i < 8; i++) await read();
    assert.equal(throttle.intervalMs(paths.report, first), 10);
    if (window) await delay(window);
    await assert.rejects(read(40130), {code: 40130});
    assert.equal(throttle.intervalMs(paths.report, first), 20);
  }
});
