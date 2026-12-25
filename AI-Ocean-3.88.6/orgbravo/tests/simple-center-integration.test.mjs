import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {openPrivateDb} from '../src/dashboard/store.mjs';
import {createAnchorLedger} from '../src/simple/anchor-ledger.mjs';
import {maxBindings} from '../src/simple/collector-protocol.mjs';
import {createCollectorBridge} from '../src/simple/collector-bridge.mjs';
import {serveCollector} from '../src/simple/collector-server.mjs';
import {captureLiveSessionEvidence} from '../src/simple/live-session.mjs';
import {serveSimple} from '../src/simple/server.mjs';
import {todayLiveRoomsTtlMs} from '../src/simple/today-live-rooms-time.mjs';

const first = {company: 'orgalpha', accountId: '987654321012345678'};
const second = {company: 'orgbravo', accountId: '987654321012345679'};
const projectId = '987654321012345671';
const unitId = '987654321012345672';
const activeUnitId = '987654321012345674';
const startTime = Date.parse('2026-12-08T00:30:00+08:00');
const beijingDate = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const accountKey = ({company, accountId}) => `${company}/${accountId}`;
const detailPath = id => `/api/detail?id=${encodeURIComponent(id)}`;
const todayPath = ({company}) => `/api/today-live-rooms?company=${company}`;

function frame(source, account, sample, sampledAt) {
  const statDate = beijingDate.format(sampledAt);
  const base = {...account, source: 'oceanengine-' + source, statDate, sampledAt,
    completedAt: sampledAt, collectionStatus: 'ok'};
  const {spendFen, paid, name, conversions = 99, extraMarketingUnits = []} = sample;
  const metrics = {spendFen, impressions: 100, clicks: 10};
  const apiMetrics = {...metrics, conversions};
  const emptyTotals = {spendFen: 0, impressions: 0, clicks: 0, conversions: 0};
  const idleUnit = {id: unitId, ...emptyTotals};
  const marketingUnits = [idleUnit, ...extraMarketingUnits];
  const marketingTotals = Object.fromEntries(Object.keys(emptyTotals).map(key =>
    [key, marketingUnits.reduce((total, row) => total + row[key], 0)]));
  if (source === 'api') {
    return {...base, reportEdition: 'both', ...apiMetrics, editionReports: {
      standard: {status: 'ok', totals: apiMetrics, errors: {}, apiReports: {ad: {
        complete: true, total: 1, idField: 'cdp_project_id', dataTopic: 'STD_BASIC_DATA',
        rows: [{id: projectId, name: `${name}-API`, ...apiMetrics}],
      }}},
      marketing: {status: 'ok', totals: marketingTotals, errors: {}, apiReports: {ad: {
        complete: true, total: marketingUnits.length, idField: 'cdp_promotion_id', dataTopic: 'BASIC_DATA',
        rows: [{...idleUnit, name: '标准版报表单元'}, ...extraMarketingUnits],
      }}},
    }};
  }
  const browserGroup = {status: 'ok', statDate, projectCount: 1, capturedAt: sampledAt,
    platformAt: sampledAt, platformTime: new Date(sampledAt).toISOString()};
  return {...base, browserEditions: {
    standard: {...browserGroup, ...metrics, paid, projects: [{id: projectId, name: `${name}-浏览器`,
      ...metrics, paid, enabled: true, materialCount: 1,
      materials: [{id: '987654321012345673', name: '夹具素材', ...metrics, paid}]}]},
    marketing: {...browserGroup, ...marketingTotals, paid: 0, projectCount: marketingUnits.length,
      projects: [{...idleUnit, name: '标准版浏览器单元'}, ...extraMarketingUnits]
        .map(row => ({...row, paid: 0, enabled: row.spendFen > 0, materialCount: 0, materials: []}))},
  }, inventory: {complete: true, projectCount: 1, targetTaskCount: 0, projects: []}};
}

function http(url, path, {method = 'GET', headers = {}, rawBody} = {}) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, url), {method, headers, agent: false}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    req.setTimeout(5_000, () => req.destroy(new Error(`${method} ${path} 请求超时`)));
    req.end(rawBody);
  });
}

async function until(read, description) {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(15);
  }
  assert.fail(description);
}

async function fixture(t, {controlFactory, decide, bridgeFactory = () => null, liveEvents = false, orders} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'simple-center-'));
  const accounts = [first, second].map((account, index) => ({...account, name: `授权账户 ${index + 1}`}));
  const allowed = new Set(accounts.map(accountKey));
  const accessDenied = new Set();
  const directoryErrors = {};
  const samples = new Map([
    [accountKey(first), {spendFen: 1_000, paid: 0, name: '甲户明细标记'}],
    [accountKey(second), {spendFen: 2_000, paid: 0, name: '乙户明细标记'}],
  ]);
  const gates = new Map();
  const captures = [];
  const analyses = [];
  const connections = [];
  let now = startTime;
  let app;

  function hold(name) {
    assert.ok(!gates.has(name), `已有暂停点 ${name}`);
    const paused = Promise.withResolvers();
    const gate = {entered: false, wait: paused.promise, release: () => {
      gates.delete(name);
      paused.resolve();
    }};
    gates.set(name, gate);
    return gate;
  }

  async function pause(name) {
    const gate = gates.get(name);
    if (!gate) return;
    gate.entered = true;
    await gate.wait;
  }

  async function capture(source, {company, accountId, signal}) {
    const account = {company, accountId};
    const key = accountKey(account);
    const sample = samples.get(key);
    const result = frame(source, account, sample, now);
    const call = {source, key, signal, completed: false};
    captures.push(call);
    // A transport can resolve with old data even after its signal is cancelled.
    await pause(`${source}:${key}`);
    if (liveEvents && source === 'browser') await captureLiveSessionEvidence(result, join(directory, 'live.json'));
    call.completed = true;
    if (source === 'api' && sample.apiError) throw new Error(sample.apiError);
    return result;
  }

  function releaseGates() {
    for (const gate of gates.values()) gate.release();
  }

  async function stop() {
    releaseGates();
    const server = app;
    app = undefined;
    await server?.close();
  }

  t.after(async () => {
    try { await stop(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });

  function raw(path, options) { return http(app.url, path, options); }
  async function json(path, {status = 200, ...options} = {}) {
    const res = await raw(path, options);
    assert.equal(res.status, status, `${options.method ?? 'GET'} ${path}: ${res.body.slice(0, 500)}`);
    return JSON.parse(res.body);
  }
  const post = (path, body, csrf, status = 200) => json(`/api/${path}`, {status, method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-CSRF-Token': csrf}, rawBody: JSON.stringify(body)});
  const state = () => json('/api/state?view=center');
  const detail = async id => (await json(detailPath(id))).anchor;
  async function add(name, bound) {
    const {csrf} = await state();
    const updated = await post('anchor', {name, accounts: bound}, csrf);
    assert.equal(updated.csrf, csrf);
    const added = updated.anchors.find(item => item.name === name);
    assert.ok(added, `保存后应返回主播 ${name}`);
    assert.equal(typeof added.id, 'string');
    assert.deepEqual(added.accounts, bound);
    assert.equal(added.activeSession, null);
    assert.equal(added.ai.mode, 'off');
    return added;
  }

  return {directory, allowed, accessDenied, directoryErrors, captures, analyses, connections, hold, raw, json, state, post, detail, add, stop,
    get now() { return now; },
    get url() { return app.url; },
    advance(milliseconds = 1_000) { now += milliseconds; },
    sample(account, metrics) { Object.assign(samples.get(accountKey(account)), metrics); },
    async open({closePreferences = () => {}, reasoningEffort = ''} = {}) {
      const sources = {
        async listAccounts() {
          await pause('accounts');
          return {accounts: accounts.filter(item => allowed.has(accountKey(item))), errors: {...directoryErrors}};
        },
        checkAccess: async item => allowed.has(accountKey(item)) && !accessDenied.has(accountKey(item)),
        captureApi: item => capture('api', item),
        captureBrowser: item => capture('browser', item),
        close: releaseGates,
      };
      const ai = {
        status: async () => ({connected: true, sharing: true, pending: false, error: null}),
        cachedModels: () => [],
        modelEfforts: () => ({'fixture-model': ['low']}),
        models: async () => { await pause('models'); return ['fixture-model']; },
        async begin() {
          connections.push(now);
          await pause('connect');
          return {pending: true};
        },
        analyze: async input => {
          const call = {...input, completed: false};
          analyses.push(call);
          await pause('analysis');
          call.completed = true;
          return decide?.(input) ?? {summary: '夹具分析', decisions: []};
        },
        close: releaseGates,
      };
      const preferences = {read: () => ({model: 'fixture-model', reasoningEffort}), close: closePreferences};
      app = await serveSimple({port: 0, directory, sources, ai, preferences, clock: () => now,
        bridgeFactory, controlFactory, orders});
      return until(async () => {
        const current = await state();
        return !current.directory.loading && current.accounts.length === allowed.size && current;
      }, '未加载授权账户目录');
    },
  };
}

const anchorIn = (state, id) => state.anchors.find(anchor => anchor.id === id);

test('授权目录核实较慢时今日场次立即显示待核，撤权后首次结果只读剩余账户', async t => {
  const scopes = [];
  const f = await fixture(t, {bridgeFactory: () => ({
    setAccounts() {}, state: () => ({mode: 'remote'}), close() {},
    async todayLiveRooms(accounts) {
      scopes.push(accounts);
      return {snapshots: [], nicknames: new Map(), failed: 0};
    },
  })});
  const {csrf} = await f.open();
  const gate = f.hold('accounts');
  f.allowed.delete(accountKey(second));
  const refresh = f.post('accounts', {}, csrf);
  await until(() => gate.entered, '授权目录核实未开始');
  try {
    const pending = await f.json('/api/today-live-rooms');
    assert.equal(pending.directoryPending, true);
    assert.deepEqual(pending.rooms, []);
    assert.equal(pending.observedAt, null);
    assert.deepEqual(scopes, []);
  } finally {
    gate.release();
    await refresh;
  }
  const ready = await f.json('/api/today-live-rooms');
  assert.equal(ready.directoryPending, undefined);
  assert.deepEqual(scopes, [[first]]);
  assert.equal(ready.coverage.total, 1);
});

test('分企今日场次合并同企在途查询，目录核实期间扣留旧回执并在撤权后清除', async t => {
  const calls = [];
  const releaseFirst = Promise.withResolvers();
  const f = await fixture(t, {bridgeFactory: () => ({
    setAccounts() {}, state: () => ({mode: 'remote'}), close() {},
    async todayLiveRooms(accounts, signal, company) {
      calls.push({accounts, company});
      if (company === first.company) await releaseFirst.promise;
      return {snapshots: [], nicknames: new Map(), failed: 0};
    },
  })});
  const {csrf} = await f.open();
  const firstRead = f.raw(todayPath(first));
  let refresh, directoryGate;
  try {
    await until(() => calls.length === 1, '企业甲直播查询未开始');
    const duplicate = f.raw(todayPath(first));
    const other = await f.json(todayPath(second));
    assert.equal(other.company, second.company);
    assert.equal(other.coverage.total, 1);

    f.allowed.delete(accountKey(first));
    directoryGate = f.hold('accounts');
    refresh = f.post('accounts', {}, csrf);
    await until(() => directoryGate.entered, '授权目录核实未开始');
    releaseFirst.resolve();
    const pending = await f.json(todayPath(first));
    assert.equal(pending.company, first.company);
    assert.equal(pending.directoryPending, true);
    assert.deepEqual(pending.rooms, []);
    for (const receipt of await Promise.all([firstRead, duplicate])) {
      assert.equal(receipt.status, 409);
      assert.match(JSON.parse(receipt.body).error, /范围已变化/u);
    }
    directoryGate.release();
    await refresh;
    const empty = await f.json(todayPath(first));
    assert.equal(empty.company, first.company);
    assert.deepEqual(empty.coverage, {total: 0, ready: 0, pending: 0, failed: 0});
    assert.equal(empty.directoryPending, undefined);
    assert.deepEqual(await f.json(todayPath(second)), other);
    assert.deepEqual(calls, [{accounts: [first], company: first.company}, {accounts: [second], company: second.company}]);
  } finally {
    releaseFirst.resolve();
    directoryGate?.release();
    await refresh;
  }
});

test('企业目录失败只影响相应场次查询，确认没有授权户后回零覆盖', async t => {
  const calls = [];
  const f = await fixture(t, {bridgeFactory: () => ({
    setAccounts() {}, state: () => ({mode: 'remote'}), close() {},
    async todayLiveRooms(accounts, signal, company) {
      calls.push({accounts, company});
      return {snapshots: [], nicknames: new Map(), failed: 0};
    },
  })});
  const {csrf} = await f.open();
  const stable = await f.json(todayPath(first));
  await f.json(todayPath(second));
  f.allowed.delete(accountKey(second));
  f.directoryErrors[second.company] = '该企业授权目录暂不可用';
  await f.post('accounts', {}, csrf);
  assert.deepEqual(await f.json(todayPath(first)), stable);
  assert.equal(stable.directoryIncomplete, undefined);
  assert.match((await f.json(todayPath(second), {status: 503})).error, /授权范围待核实/u);
  const legacyPartial = await f.json('/api/today-live-rooms');
  assert.equal(Object.hasOwn(legacyPartial, 'company'), false);
  assert.equal(legacyPartial.directoryIncomplete, true);
  assert.equal(legacyPartial.coverage.total, 1);
  delete f.directoryErrors[second.company];
  await f.post('accounts', {}, csrf);
  const empty = await f.json(todayPath(second));
  assert.equal(empty.company, second.company);
  assert.equal(empty.directoryIncomplete, undefined);
  assert.deepEqual(empty.coverage, {total: 0, ready: 0, pending: 0, failed: 0});
  assert.deepEqual(empty.rooms, []);
  assert.deepEqual(calls, [{accounts: [first], company: first.company}, {accounts: [second], company: second.company},
    {accounts: [first], company: undefined}]);
});

test('北京时间换日后分企请求独立于旧日在途查询和缓存', async t => {
  const calls = [];
  const releaseOld = Promise.withResolvers();
  const f = await fixture(t, {bridgeFactory: () => ({
    setAccounts() {}, state: () => ({mode: 'remote'}), close() {},
    async todayLiveRooms(accounts, signal, company) {
      calls.push({accounts, company, date: beijingDate.format(f.now)});
      if (calls.length === 1) await releaseOld.promise;
      return {snapshots: [], nicknames: new Map(), failed: 0};
    },
  })});
  await f.open();
  f.advance(Date.parse('2026-12-09T00:00:00+08:00') - f.now - 1);
  const old = f.raw(todayPath(first));
  try {
    await until(() => calls.length === 1, '午夜前场次查询未开始');
    f.advance(1);
    const current = await f.json(todayPath(first));
    assert.equal(current.company, first.company);
    assert.equal(current.date, '2026-12-09');
    releaseOld.resolve();
    assert.equal((await old).status, 409);
    assert.deepEqual(await f.json(todayPath(first)), current);
    assert.deepEqual(calls, ['2026-12-08', '2026-12-09'].map(date => ({accounts: [first], company: first.company, date})));
  } finally { releaseOld.resolve(); }
});

test('分企短缓存随官方回执有效期到期', async t => {
  const observedAt = startTime - todayLiveRoomsTtlMs + 1;
  let calls = 0;
  const f = await fixture(t, {bridgeFactory: () => ({
    setAccounts() {}, state: () => ({mode: 'remote'}), close() {},
    async todayLiveRooms(accounts) {
      calls++;
      const snapshots = accounts.map(account => ({version: 1, ...account, observedAt, status: 'ok', identities: [], rooms: []}));
      return {snapshots, nicknames: new Map(), failed: 0};
    },
  })});
  await f.open();
  assert.deepEqual((await f.json(todayPath(first))).coverage, {total: 1, ready: 1, pending: 0, failed: 0});
  f.advance(1);
  assert.deepEqual((await f.json(todayPath(first))).coverage, {total: 1, ready: 0, pending: 0, failed: 1});
  assert.equal(calls, 2);
});

test('目录 GET 永远只读磁盘，手动更新按企业幂等，重启保留结果，撤权和迟到回执隔离', async t => {
  const calls = [], bindings = [];
  let gate;
  const f = await fixture(t, {bridgeFactory: () => ({
    setAccounts: accounts => bindings.push(accounts), state: () => ({mode: 'remote'}), close() {},
    async awemeDirectory(accounts, signal, refreshId) {
      calls.push({accounts, refreshId});
      if (gate) await gate.promise;
      return {rows: accounts.map(a => ({...a, observedAt: f.now, identities: [{handle: 'hostA', nickname: a.company}]})),
        pending: 0, failed: 0, total: accounts.length};
    },
  })});
  const path = '/api/aweme-directory';
  const get = () => f.json(path);
  let {csrf, features} = await f.open();
  assert.equal(features.manualAwemeDirectory, true);
  const refresh = (company, requestId = randomUUID(), status = 202) => f.post('aweme-directory/refresh', {company, requestId}, csrf, status);
  await f.json(path, {headers: {'Sec-Fetch-Site': 'cross-site'}, status: 403});
  await f.post('aweme-directory/refresh', {company: 'all', requestId: randomUUID()}, 'invalid', 403);
  await f.json(path + '/refresh', {method: 'POST', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': csrf,
    'Sec-Fetch-Site': 'cross-site'}, rawBody: JSON.stringify({company: 'all', requestId: randomUUID()}), status: 403});
  await refresh('unknown', randomUUID(), 400);
  await refresh('all', '', 400);
  await f.json(path + '/refresh', {status: 404});
  for (let i = 0; i < 3; i++) {
    const cold = await get();
    assert.equal(cold.total, 2);
    assert.equal(cold.pending, 0);
    assert.deepEqual(cold.rows, []);
  }
  assert.deepEqual(calls, []);
  const requestId = randomUUID();
  await Promise.all([refresh('orgalpha', requestId), refresh('orgalpha', requestId)]);
  await until(async () => (await get()).companies.orgalpha.status === 'complete', '单独更新企业甲应完成');
  assert.deepEqual(calls.map(call => call.accounts.map(a => a.accountId)), [[first.accountId]]);
  assert.match(calls[0].refreshId, /^[0-9a-f-]{36}$/u);
  f.advance(3_600_000);
  await f.stop();
  ({csrf} = await f.open());
  await refresh('orgalpha', requestId);
  const restored = await get();
  assert.deepEqual(restored.rows.map(a => a.accountId), [first.accountId]);
  assert.equal(restored.companies.orgbravo.cached, 0);
  assert.equal(calls.length, 1);
  await refresh('all');
  await until(async () => (await get()).rows.length === 2, '全量手动更新两企业均有缓存');
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map(call => call.refreshId)).size, 3);
  gate = Promise.withResolvers();
  try {
    await refresh('orgbravo');
    await until(() => calls.length === 4, '手动更新未开始');
    assert.equal((await get()).rows.length, 2);
    f.allowed.delete(accountKey(second));
    await f.post('accounts', {}, csrf);
  } finally { gate.resolve(); }
  const refreshed = await get();
  assert.deepEqual(refreshed.rows.map(a => a.accountId), [first.accountId]);
  f.allowed.add(accountKey(second));
  await f.post('accounts', {}, csrf);
  assert.equal((await get()).companies.orgbravo.cached, 0);
  assert.equal(calls.length, 4);
  assert.deepEqual((await f.state()).anchors, []);
  assert.ok(bindings.every(accounts => accounts.length === 0));
  assert.equal(f.captures.length, 0);
});
test('可选抖音号缓存损坏时原主播和授权户清单仍可用', async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory, 'aweme-directory.sqlite3'), 'invalid fixture database', {mode: 0o600});
  const {csrf, accounts} = await f.open();
  assert.equal(accounts.length, 2);
  const reply = await f.json('/api/aweme-directory', {status: 503});
  assert.match(reply.error, /缓存不可用/u);
  assert.equal((await f.post('accounts', {}, csrf)).accounts.length, 2);
  assert.equal((await f.add('缓存独立测试', [])).name, '缓存独立测试');
});

test('手动查询穿过实际 HTTP 采集器，页面重读不增加上游读取，新一轮绕过仍热的旧结果', async t => {
  const calls = [];
  const root = await mkdtemp(join(tmpdir(), 'aweme-directory-http-'));
  const keyFile = join(root, 'bridge.key');
  await writeFile(keyFile, 'ab'.repeat(32), {mode: 0o600});
  const server = await serveCollector({directory: join(root, 'remote'), port: 0, keyFile, clock: () => startTime,
    awemeDirectoryOptions: {minIntervalMs: 0},
    sources: {listAccounts: async () => ({accounts: [first, second]}), checkAccess: async () => true,
      captureApi: () => assert.fail('读取目录不会建立报表采集绑定')},
    readAwemeDirectory: async ({company, accountId}) => {
      calls.push(accountId);
      return {version: 1, company, accountId, observedAt: startTime, status: 'ok',
        identities: [{handle: '987654321', nickname: '测试昵称' + calls.length}]};
    }});
  t.after(async () => { await server.close(); await rm(root, {recursive: true, force: true}); });
  const f = await fixture(t, {bridgeFactory: options => createCollectorBridge({...options, endpoint: server.url, keyFile})});
  const {csrf} = await f.open();
  const get = () => f.json('/api/aweme-directory');
  for (let i = 0; i < 2; i++) assert.equal((await get()).pending, 0);
  assert.deepEqual(calls, []);
  for (let round = 1; round <= 2; round++) {
    await f.post('aweme-directory/refresh', {company: 'orgbravo', requestId: randomUUID()}, csrf, 202);
    await until(async () => (await get()).companies.orgbravo.status === 'complete', '采集器更新结果应写入本机');
    const snapshot = await get();
    assert.equal(snapshot.rows.length, 1);
    assert.equal(snapshot.rows[0].accountId, second.accountId);
    assert.equal(snapshot.rows[0].identities[0].nickname, '测试昵称' + round);
    assert.equal(snapshot.companies.orgalpha.cached, 0);
    assert.equal(calls.length, round);
  }
  assert.equal(f.captures.length, 0);
});
const modeInput = ({id, revision, activeSession, ai}, mode) => ({id, revision,
  sessionId: activeSession?.id ?? null, modeVersion: ai.version, mode});

function assertSpendActivity(anchor, account, observedAt, previousZeroAt = null) {
  const key = accountKey(account);
  const activity = anchor.readings.find(reading => accountKey(reading) === key)?.spendActivity;
  assert.ok(activity, `账户 ${key} 缺少首次正消耗观测`);
  assert.equal(accountKey(activity), key);
  assert.equal(activity.observedAt, observedAt);
  assert.equal(activity.previousZeroAt ?? null, previousZeroAt);
  assert.ok(!Object.hasOwn(anchor, 'spendActivity'));
}

function assertNoSpendActivity(payload) {
  const serialized = JSON.stringify(payload, (key, value) => {
    if (key !== 'liveRoomMonitor') return value;
    const {observedAt: officialPollTime, ...rest} = value;
    return rest;
  });
  assert.doesNotMatch(serialized, /"(?:spendActivity|observedAt|previousZeroAt)":/u);
}

function completeReadings(f, id) {
  return until(async () => {
    const anchor = await f.detail(id);
    return anchor.readings.length === anchor.accounts.length && anchor.readings.every(reading =>
      ['api', 'browser'].every(source => !reading[source].loading && reading[source].data?.sampledAt === f.now)) && anchor;
  }, `主播 ${id} 的两条数据源未完成本次采集`);
}

async function collect(f, id, csrf) {
  const response = await f.post('collect', {id}, csrf);
  assert.equal(response.csrf, csrf);
  return completeReadings(f, id);
}

function remoteSamples() {
  const storeId = randomUUID();
  const bindings = new Map([first, second].map(a => [a.accountId, {bindingId: randomUUID(), sequence: 0}]));
  return (account, spendFen, at) => {
    const binding = bindings.get(account.accountId);
    return {...frame('api', account, {name: '远端日报', spendFen}, at),
      collector: {storeId, bindingId: binding.bindingId, sequence: ++binding.sequence}};
  };
}

test('主播映射仅由用户保存，官方房间独立决定零消耗开播、准备采集、同房下播与托管门槛', async t => {
  let bridge;
  const f = await fixture(t, {bridgeFactory: hooks => {
    bridge = hooks;
    return {setAccounts() {}, state: () => ({mode: 'remote'}), close() {}};
  }});
  const {csrf} = await f.open();
  const handle = 'host_123', anchorId = '765432101234567890', roomId = '7654321098765432199';
  const name = '官方直播主播';
  const saved = await f.post('anchor', {name, accounts: [first], platformAnchorId: 'aweme:' + handle}, csrf);
  let row = saved.anchors.find(anchor => anchor.name === name);
  assert.equal(row.liveRoomMonitor.browserMode, 'off');
  assert.equal(row.liveRoomMonitor.state, 'unknown');
  assert.equal(f.captures.length, 0);
  const id = row.id;
  const identities = [{handle, anchorId}, {handle: 'other', anchorId: '87654'}];
  const send = (rooms, status = 'ok', scope = first) => bridge.onLiveRooms(scope, {version: 1, ...scope,
    observedAt: f.now, status, identities: status === 'ok' ? identities : [], rooms});
  const startedAt = f.now;
  const room = (state, endedAt = null) => ({handle, anchorId, roomId, state, startedAt, endedAt});
  send([]);
  row = await f.detail(id);
  assert.equal(row.liveRoomMonitor.state, 'idle');
  assert.equal(row.liveRoomMonitor.candidates.length, 2);
  f.advance();
  send([room('LIVING')], 'ok', second);
  assert.equal((await f.detail(id)).activeSession, null);
  const receipts = remoteSamples();
  await bridge.onFrame(receipts(first, 0, f.now));
  f.advance();
  send([room('PREPARING')]);
  row = await f.detail(id);
  assert.equal(row.liveRoomMonitor.browserMode, 'opening');
  assert.equal(row.activeSession, null);
  f.advance();
  send([room('LIVING')]);
  row = await f.detail(id);
  assert.equal(row.metrics.todaySpendFen, 0);
  assert.equal(row.liveRoomMonitor.browserMode, 'full');
  assert.equal(row.activeSession?.platformSessionId, roomId);
  assert.equal(row.activeSession.startedAt, startedAt);
  const sessionId = row.activeSession.id;
  assert.equal(row.ai.mode, 'off');
  send([room('LIVING')]);
  assert.equal((await f.detail(id)).activeSession.id, sessionId);
  const managed = await f.post('mode', modeInput(row, 'managed'), csrf);
  assert.equal(anchorIn(managed, id).ai.mode, 'managed', '旧客户端省略托管策略仍需遵守官方场次门槛');
  f.advance();
  send([room('PAUSE')]);
  row = await f.detail(id);
  assert.equal(row.liveRoomMonitor.state, 'paused');
  assert.equal(row.activeSession.id, sessionId);
  assert.equal(row.ai.mode, 'off');
  await f.post('mode', modeInput(row, 'managed'), csrf, 409);
  f.advance();
  send([], 'unknown');
  assert.equal((await f.detail(id)).activeSession.id, sessionId);
  f.advance();
  send([room('END', f.now)]);
  row = await f.detail(id);
  assert.equal(row.activeSession, null);
  assert.equal(row.liveRoomMonitor.browserMode, 'off');
  assert.equal(row.history.length, 1);
  f.advance();
  await bridge.onFrame(receipts(first, 300, f.now));
  assert.equal((await f.detail(id)).activeSession, null, '消耗增长不可重新打开已下播主播');
});

for (const scope of ['session', 'anchor']) test('按指定官方房间确认消耗场，确认范围 ' + scope, async t => {
  let bridge;
  const f = await fixture(t, {bridgeFactory: hooks => {
    bridge = hooks;
    return {setAccounts() {}, state: () => ({mode: 'remote'}), close() {}};
  }});
  let {csrf} = await f.open();
  const {id} = await f.add('按场确认主播', [first]);
  const handle = 'presenter', anchorId = '50001', roomId = '90001';
  const identities = [{handle, anchorId}, {handle: 'second', anchorId: '50002'}];
  const startedAt = f.now, receipts = remoteSamples();
  const main = {handle, anchorId, roomId, state: 'LIVING', startedAt, endedAt: null};
  const other = {...main, ...identities[1], roomId: '90002'};
  const send = (rooms, account = first) => bridge.onLiveRooms(account, {version: 1, ...account, status: 'ok',
    observedAt: f.now, identities, rooms});
  f.advance();
  await bridge.onFrame(receipts(first, 0, f.now));
  f.advance();
  await bridge.onFrame(receipts(first, 50, f.now));
  const inferred = await f.detail(id);
  assert.equal(inferred.activeSession.startSource, 'spend');
  const input = {id, revision: inferred.revision, sessionId: inferred.activeSession.id, platformAnchorId: 'aweme:' + handle, roomId, scope};
  send([main], second);
  await f.post('confirm-room', input, csrf, 409);
  assert.equal((await f.detail(id)).liveRoomMonitor.roomChoices, undefined);
  f.advance();
  send([{...main, startedAt: f.now}, other]);
  await f.post('confirm-room', input, csrf, 409);
  f.advance();
  send([main, other]);
  const choices = (await f.detail(id)).liveRoomMonitor.roomChoices;
  assert.deepEqual(choices.map(room => [room.roomId, room.handle]).sort(), [[roomId, handle], [other.roomId, 'second']]);
  await f.post('confirm-room', {...input, roomId: other.roomId}, csrf, 409);
  await f.post('confirm-room', {...input, revision: input.revision - 1}, csrf, 409);
  await f.post('confirm-room', input, csrf);
  await f.post('confirm-room', input, csrf);
  let row = await f.detail(id);
  assert.equal(row.platformAnchorId, scope === 'anchor' ? input.platformAnchorId : null);
  assert.deepEqual([row.activeSession.id, row.activeSession.platformSessionId, row.activeSession.startedAt, row.activeSession.roomIdentity],
    [inferred.activeSession.id, roomId, startedAt, input.platformAnchorId]);
  assert.equal(row.revision, inferred.revision + 1);
  await f.stop();
  ({csrf} = await f.open());
  f.advance();
  send([main, other]);
  assert.equal((await f.detail(id)).liveRoomMonitor.roomId, roomId);
  for (let minute = 0; minute < 12; minute++) {
    f.advance(60_000);
    await bridge.onFrame(receipts(first, 50, f.now));
  }
  f.advance(60_000);
  await bridge.onFrame(receipts(first, 60, f.now));
  send([other]);
  assert.equal((await f.detail(id)).activeSession.id, inferred.activeSession.id, '官方场次在读数过期、连续停耗和另一房在播时仍保持');
  f.advance();
  send([{...main, state: 'END'}, other]);
  assert.equal((await f.detail(id)).activeSession.platformSessionId, roomId, '同房缺少下播时间时不结束');
  f.advance();
  send([{...main, state: 'END', endedAt: f.now}, other]);
  row = await f.detail(id);
  assert.equal(row.activeSession, null);
  assert.equal(row.history[0].endedAt, f.now);
  f.advance();
  send([{...main, roomId: '90003', startedAt: f.now}]);
  assert.equal((await f.detail(id)).activeSession?.platformSessionId ?? null, scope === 'anchor' ? '90003' : null);
});

test('支持直播读取的远端待配置时浏览器休息，已知别名禁止重复绑定，多户托管遇一户撤权立即关闭', async t => {
  let hooks;
  const f = await fixture(t, {bridgeFactory: callbacks => {
    hooks = callbacks;
    return {roomAvailability: () => true, setAccounts() {}, state: () => ({mode: 'remote'}), close() {}};
  }});
  const {csrf} = await f.open();
  const pending = await f.add('待绑抖音号', [first]);
  assert.equal(pending.liveRoomMonitor.state, 'unconfigured');
  assert.equal(pending.liveRoomMonitor.browserMode, 'off');
  const anchorId = '12345678901234567', handle = '主播-A';
  const send = (rooms = []) => hooks.onLiveRooms(first, {version: 1, ...first, status: 'ok', observedAt: f.now,
    identities: [{handle, anchorId}], rooms});
  send();
  const loaded = await f.detail(pending.id);
  assert.equal(loaded.platformAnchorId, null);
  assert.equal(loaded.liveRoomMonitor.candidates[0].handle, handle);
  assert.equal(f.captures.length, 0);
  await f.post('anchor', {...pending, accounts: [first], platformAnchorId: 'aweme:' + handle}, csrf);
  await f.post('anchor', {name: '重复数字身份', accounts: [second], platformAnchorId: 'ocean-anchor:' + anchorId}, csrf, 409);
  await f.post('anchor', {name: '带空格的标识', accounts: [second], platformAnchorId: ' ocean-anchor:' + anchorId}, csrf, 400);
  let row = await f.detail(pending.id);
  await f.post('anchor', {id: row.id, name: row.name, revision: row.revision, accounts: [first, second]}, csrf);
  f.advance();
  const roomId = '90071992547409931';
  send([{handle, anchorId, roomId, state: 'LIVING', startedAt: f.now, endedAt: null}]);
  row = await f.detail(row.id);
  await f.post('mode', modeInput(row, 'managed'), csrf);
  hooks.onBindingAccess({...second, access: 'revoked'});
  assert.equal((await f.detail(row.id)).ai.mode, 'off');
  await f.post('accounts', {}, csrf);
  assert.ok(!(await f.state()).accounts.some(a => a.accountId === second.accountId));
  hooks.onBindingAccess({...second, access: 'authorized'});
  assert.equal((await f.detail(row.id)).ai.mode, 'off');
});

test('绑定户的日报首次增长自动开一场，首笔差额入账，下播后的新基线分隔第二场', async t => {
  const f = await fixture(t);
  const {csrf} = await f.open();
  const anchor = await f.add('消耗开播主播', [first, second]);
  const initial = await completeReadings(f, anchor.id);
  assert.equal(initial.activeSession, null);
  assert.equal(initial.metrics.todaySpendFen, 3_000);
  const board = anchorIn(await f.state(), anchor.id);
  assert.deepEqual(board.deliveryUnits, {count: 2, complete: false, standardProjects: 2, marketingUnits: 0, targetTasks: null});
  assert.deepEqual(initial.deliveryUnits, board.deliveryUnits);
  f.advance(60_000);
  assert.equal((await collect(f, anchor.id, csrf)).activeSession, null);

  f.advance(60_000);
  f.sample(first, {spendFen: 1_001});
  f.sample(second, {spendFen: 2_030});
  const live = await collect(f, anchor.id, csrf);
  assert.equal(live.activeSession?.startSource, 'spend');
  assert.equal(live.metrics.sessionSpendFen, 31);
  assert.equal(live.ai.mode, 'off');
  f.advance(60_000);
  f.sample(first, {spendFen: 1_050});
  const same = await collect(f, anchor.id, csrf);
  assert.equal(same.activeSession.id, live.activeSession.id);
  assert.equal(same.revision, live.revision);
  assert.equal(same.metrics.sessionSpendFen, 80);

  f.advance();
  await f.post('end', {id: anchor.id, sessionId: live.activeSession.id, revision: live.revision}, csrf);
  f.advance(60_000);
  f.sample(first, {spendFen: 1_100});
  assert.equal((await collect(f, anchor.id, csrf)).activeSession, null);
  f.advance(60_000);
  f.sample(second, {spendFen: 2_032});
  const next = await collect(f, anchor.id, csrf);
  assert.equal(next.activeSession?.startSource, 'spend');
  assert.notEqual(next.activeSession.id, same.activeSession.id);
  assert.equal(next.metrics.sessionSpendFen, 2);
  assert.equal(next.history.length, 1);
  assert.equal(next.history[0].startSource, 'spend');
  assert.equal(next.history[0].metrics.sessionSpendFen, 80);
  assert.equal(f.analyses.length, 0);
});

test('所有绑定户共同停耗满十分钟才分场，短一毫秒继续原场，新场两户首笔都入账', async t => {
  const f = await fixture(t);
  const {csrf} = await f.open();
  const {id} = await f.add('同日自动分场', [first, second]);
  const tick = async (ms = 60_000) => {
    f.advance(ms);
    return collect(f, id, csrf);
  };
  await completeReadings(f, id);
  f.sample(first, {spendFen: 1_010});
  const prior = await tick();
  assert.equal(prior.metrics.sessionSpendFen, 10);

  for (let i = 0; i < 9; i++) await tick();
  await tick(59_999);
  f.sample(second, {spendFen: 2_008});
  const continued = await tick(1_000);
  assert.equal(continued.activeSession?.id, prior.activeSession.id);
  assert.equal(continued.metrics.sessionSpendFen, 18);
  assert.equal(continued.history.length, 0);

  for (let i = 0; i < 10; i++) await tick();
  f.sample(first, {spendFen: 1_017});
  f.sample(second, {spendFen: 2_011});
  const next = await tick();
  assert.equal(next.activeSession?.startSource, 'spend');
  assert.notEqual(next.activeSession.id, prior.activeSession.id);
  assert.deepEqual(next.history.map(item => [item.id, item.metrics.sessionSpendFen]), [[prior.activeSession.id, 18]]);
  assert.equal(next.metrics.sessionSpendFen, 10);
  assert.equal(next.ai.mode, 'off');
  for (let i = 0; i < 10; i++) await tick();
  f.sample(second, {spendFen: 2_015});
  const third = await tick();
  assert.notEqual(third.activeSession?.id, next.activeSession.id);
  assert.equal(third.metrics.sessionSpendFen, 4);
  assert.deepEqual(third.history.map(item => [item.id, item.metrics.sessionSpendFen]),
    [[next.activeSession.id, 10], [prior.activeSession.id, 18]]);
});

test('本机 API 抛错后展示的上次读数不能拼入十分钟停耗', async t => {
  const f = await fixture(t);
  const {csrf} = await f.open();
  const {id} = await f.add('本机断采', [first]);
  await completeReadings(f, id);
  const tick = async (ms = 60_000) => {
    f.advance(ms);
    return collect(f, id, csrf);
  };
  f.sample(first, {spendFen: 1_010});
  const live = await tick();
  for (let i = 0; i < 5; i++) await tick();
  f.sample(first, {apiError: '夹具断线'});
  f.advance(60_000);
  await f.post('collect', {id}, csrf);
  await until(async () => (await f.detail(id)).readings[0].api.error?.includes('夹具断线'), '本机 API 未报告断线');
  f.sample(first, {apiError: null});
  // The collector's first retry is two minutes later. The valid endpoint readings are only three minutes apart.
  await tick(120_000);
  for (let i = 0; i < 5; i++) await tick();
  f.sample(first, {spendFen: 1_013});
  const resumed = await tick();
  assert.equal(resumed.activeSession?.id, live.activeSession.id);
  assert.equal(resumed.history.length, 0);
  assert.equal(resumed.metrics.sessionSpendFen, 13);
});

test('远端两户错开采样，单版缺数和整户断采都打断停耗证明，重启重送保留分场与首笔', async t => {
  let deliver;
  const f = await fixture(t, {bridgeFactory: ({onFrame}) => {
    deliver = onFrame;
    return {setAccounts() {}, state: () => ({mode: 'remote'}), close() {}};
  }});
  await f.open();
  const {id} = await f.add('远端自动分场', [first, second]);
  const receiptFor = remoteSamples();
  const minute = 60_000;
  let spendA = 1_000, spendB = 2_000;
  async function round(index, {missingEdition = false, omitSecond = false} = {}) {
    f.advance(startTime + index * minute - f.now);
    await deliver(receiptFor(first, spendA, f.now));
    f.advance(20_000);
    if (omitSecond) return;
    const receipt = receiptFor(second, spendB, f.now);
    if (missingEdition) {
      receipt.collectionStatus = 'partial';
      receipt.editionReports.marketing = {status: 'error', totals: null, errors: {daily: '日报读取失败'}};
    }
    await deliver(receipt);
    return receipt;
  }
  await round(0);
  spendA += 10;
  await round(1);
  const prior = (await f.detail(id)).activeSession;
  for (let m = 2; m <= 12; m++) await round(m, {missingEdition: m === 7});
  spendA += 3;
  await round(13);
  assert.equal((await f.detail(id)).activeSession?.id, prior.id);

  for (let m = 14; m <= 26; m++) await round(m, {omitSecond: m >= 16 && m < 25});
  spendA += 2;
  await round(27);
  const interrupted = await f.detail(id);
  assert.equal(interrupted.activeSession?.id, prior.id);
  assert.equal(interrupted.metrics.sessionSpendFen, 15);

  for (let m = 28; m <= 32; m++) await round(m);
  await f.stop();
  await f.open();
  for (let m = 33; m <= 38; m++) await round(m);
  spendB += 17;
  const increased = await round(39);
  const next = await f.detail(id);
  assert.equal(next.activeSession?.startSource, 'spend');
  assert.notEqual(next.activeSession.id, prior.id);
  assert.equal(next.metrics.sessionSpendFen, 17);
  assert.deepEqual(next.history.map(item => [item.id, item.metrics.sessionSpendFen]), [[prior.id, 15]]);
  await deliver(increased);
  const retried = await f.detail(id);
  assert.equal(retried.activeSession.id, next.activeSession.id);
  assert.equal(retried.metrics.sessionSpendFen, 17);
  assert.equal(retried.history.length, 1);
});

async function checkBatchedReplay(t, {growthA, growthB, offsetB, expected}) {
  let deliver;
  const f = await fixture(t, {bridgeFactory: ({onFrame}) => {
    deliver = onFrame;
    return {setAccounts() {}, state: () => ({mode: 'remote'}), close() {}};
  }});
  await f.open();
  const {id} = await f.add('分户补送', [first, second]);
  const receiptFor = remoteSamples();
  f.advance(16 * 60_000);
  for (const account of [first, second]) {
    const growth = account === first ? growthA : growthB;
    let spendFen = account === first ? 1_000 : 2_000;
    for (let m = 0; m <= 15; m++) {
      spendFen += growth[m] ?? 0;
      const at = startTime + m * 60_000 + (account === second ? offsetB : 0);
      await deliver(receiptFor(account, spendFen, at));
    }
  }
  const anchor = await f.detail(id);
  assert.equal(anchor.history.length, 1);
  assert.equal(anchor.history[0].metrics.sessionSpendFen, expected[0]);
  assert.equal(anchor.activeSession?.startSource, 'spend');
  assert.equal(anchor.metrics.sessionSpendFen, expected[1]);
}

test('服务器按户分批回放，最后一户补齐停耗证据后按各户观测时间分场', async t => {
  await checkBatchedReplay(t, {growthA: {1: 10, 14: 7}, growthB: {13: 3}, offsetB: 20_000, expected: [10, 10]});
});

test('后回放的户比先回放的户更早开过首场，恢复真实顺序并保留两场的首笔增量', async t => {
  await checkBatchedReplay(t, {growthA: {14: 5}, growthB: {1: 20, 13: 7}, offsetB: 5_000, expected: [20, 12]});
});

test('服务器回放的日报增量独立触发开播，浏览器读数滞后和重试不冲掉首笔消耗', async t => {
  let deliver;
  const f = await fixture(t, {bridgeFactory: ({onFrame}) => {
    deliver = onFrame;
    return {setAccounts() {}, state: () => ({mode: 'remote'}), close() {}};
  }});
  const {csrf} = await f.open();
  const anchor = await f.add('服务器消耗主播', [first]);
  const daily = (spendFen, at = f.now) => frame('api', first, {spendFen, name: '远端'}, at);
  const baseline = daily(1_000);
  await deliver(baseline);
  assert.equal((await completeReadings(f, anchor.id)).activeSession, null);
  f.advance(60_000);
  const increased = daily(1_120);
  await deliver(increased);
  const live = await collect(f, anchor.id, csrf);
  assert.equal(live.activeSession?.startSource, 'spend');
  assert.equal(live.readings[0].browser.data.browserEditions.standard.spendFen, 1_000);
  assert.equal(live.metrics.sessionSpendFen, 120);
  await deliver(increased);
  await f.stop();
  const restarted = await f.open();
  await deliver(increased);
  assert.equal(anchorIn(restarted, anchor.id).activeSession.id, live.activeSession.id);
  assert.equal((await f.detail(anchor.id)).metrics.sessionSpendFen, 120);
  f.advance();
  await f.post('end', {id: anchor.id, revision: live.revision, sessionId: live.activeSession.id}, restarted.csrf);
  await deliver(baseline);
  await deliver(increased);
  assert.equal((await f.detail(anchor.id)).activeSession, null);

  f.advance(60_000);
  await deliver(daily(1_300));
  f.advance(60_000);
  f.accessDenied.add(accountKey(first));
  await assert.rejects(deliver(daily(1_400)), {status: 403});
  assert.equal((await f.detail(anchor.id)).activeSession, null);
});

test('已绑定平台标识的主播可由消耗开播，随后到达的平台证据在同一场登记起止', async t => {
  const f = await fixture(t, {liveEvents: true});
  const {csrf} = await f.open();
  const input = {name: '平台场次主播', platformAnchorId: 'douyin:fixture_anchor', accounts: [first]};
  const [anchor] = (await f.post('anchor', input, csrf)).anchors;
  await completeReadings(f, anchor.id);
  f.advance(60_000);
  f.sample(first, {spendFen: 1_010});
  const updated = await collect(f, anchor.id, csrf);
  assert.equal(updated.metrics.todaySpendFen, 1_010);
  assert.equal(updated.activeSession?.startSource, 'spend');
  assert.equal(updated.metrics.sessionSpendFen, 10);
  const sessionId = updated.activeSession.id;
  const event = {...first, anchorIdentity: input.platformAnchorId, platformSessionId: '7654321098765432123',
    startedAt: f.now - 30_000, endedAt: null};
  const publish = endedAt => writeFile(join(f.directory, 'live.json'), JSON.stringify({version: 1,
    records: [{...event, endedAt, platformAt: f.now}]}), {mode: 0o600});
  f.advance(60_000);
  await publish(null);
  const confirmed = await collect(f, anchor.id, csrf);
  assert.equal(confirmed.activeSession?.id, sessionId);
  assert.equal(confirmed.activeSession.platformSessionId, event.platformSessionId);
  assert.equal(confirmed.activeSession.startedAt, event.startedAt);
  f.advance(60_000);
  await publish(f.now);
  const ended = await collect(f, anchor.id, csrf);
  assert.equal(ended.activeSession, null);
  assert.equal(ended.history.length, 1);
  assert.equal(ended.history[0].id, sessionId);
  assert.equal(ended.history[0].endedAt, f.now);
});

test('远端缺项时首页和详情给出同一原因，全失败保留当日上次数据，恢复后清掉旧提示', async t => {
  let deliver;
  const f = await fixture(t, {bridgeFactory: ({onFrame}) => {
    deliver = onFrame;
    return {setAccounts() {}, state: () => ({mode: 'remote'}), close() {}};
  }});
  await f.open();
  const anchor = await f.add('部分取数主播', [first]);
  const sample = () => {
    const result = frame('api', first, {spendFen: 1_000, paid: 0, name: '远端'}, f.now);
    for (const group of Object.values(result.editionReports)) {
      group.apiReports.material = {complete: true, total: 0, rows: []};
    }
    return result;
  };
  f.advance();
  const partial = sample();
  const group = partial.editionReports.standard;
  group.totals.costPerConversionFen = 321;
  delete group.apiReports.material;
  group.errors.material = '读取素材第 2 页超时';
  group.status = partial.collectionStatus = 'partial';
  await deliver(partial);
  const compact = async () => anchorIn(await f.state(), anchor.id).readings[0].api;
  const summary = await compact();
  assert.equal(summary.status, 'partial');
  assert.equal(summary.data, null);
  assert.ok(summary.issues.some(issue => issue.includes('智擎版') && issue.includes('读取素材第 2 页超时')));
  const apiDetail = async () => (await f.detail(anchor.id)).readings[0].api;
  const partialDetail = await apiDetail();
  assert.deepEqual(partialDetail.issues, summary.issues);
  assert.equal(partialDetail.data.editionReports.standard.totals.ctrPercent, 10);
  assert.ok(!Object.hasOwn(partialDetail.data.editionReports.standard.totals, 'costPerConversionFen'));
  assert.equal(group.totals.costPerConversionFen, 321);
  f.advance(60_000);
  const failed = sample();
  failed.collectionStatus = 'error';
  for (const edition of Object.keys(failed.editionReports)) {
    failed.editionReports[edition] = {status: 'error', totals: null, apiReports: {},
      errors: {daily: '日报超时', ad: '广告超时', material: '素材超时'}};
  }
  await deliver(failed);
  const retained = await apiDetail();
  assert.equal(retained.status, 'partial');
  assert.equal(retained.stale, true);
  assert.equal(retained.updatedAt, partial.completedAt);
  assert.equal(retained.attemptedAt, failed.completedAt);
  assert.equal(retained.data.sampledAt, partial.sampledAt);
  assert.deepEqual(retained.data.editionReports, partialDetail.data.editionReports);
  assert.deepEqual(retained.issues, (await compact()).issues);
  assert.ok(retained.issues.some(issue => issue.includes('日报超时')));
  f.advance(300_000);
  await deliver(sample());
  const restored = await compact();
  assert.equal(restored.status, 'ok');
  assert.ok(!restored.stale);
  assert.deepEqual(restored.issues, []);
  assert.equal(restored.updatedAt, f.now);
});

test('HTTP API 详情只展示有消耗广告，保留原始覆盖、素材、派生指标和授权范围', async t => {
  let deliver;
  const f = await fixture(t, {bridgeFactory: ({onFrame}) => {
    deliver = onFrame;
    return {setAccounts() {}, state: () => ({mode: 'remote'}), close() {}};
  }});
  const {csrf} = await f.open();
  const {id} = await f.add('报表效率主播', [first]);
  f.advance();
  const receipt = frame('api', first, {spendFen:1_000, conversions:5, name:'真实报表夹具'}, f.now);
  const {standard, marketing} = receipt.editionReports;
  standard.skippedReports = ['material'];
  standard.dailyReadAt = f.now;
  standard.totals.costPerConversionFen = 200;
  marketing.totals.costPerConversionFen = null;
  Object.assign(standard.apiReports.ad.rows[0], {spendFen:1_800, impressions:200, clicks:20, conversions:4, costPerConversionFen:450});
  standard.apiReports.ad.rows.push({id:'1001', spendFen:0}, {id:'1002', spendFen:null});
  Object.assign(standard.apiReports.ad, {sampledRows:3, total:4, complete:false});
  Object.assign(marketing.apiReports.ad.rows[0], {spendFen:1, impressions:200, costPerConversionFen:null});
  delete marketing.apiReports.ad.rows[0].conversions;
  marketing.apiReports.material = {complete:false, total:3, page:1, dataTopic:'MATERIAL_DATA', rows:[
    {id:'987654321012345673', name:'正常素材', spendFen:1_250, impressions:200, clicks:25, conversions:5, costPerConversionFen:250},
    {id:'987654321012345674', name:'消耗未取得的素材', spendFen:null, impressions:80, clicks:8, conversions:2, costPerConversionFen:null},
  ]};
  receipt.costPerConversionFen = 200;
  receipt.totals = {...standard.totals};
  receipt.apiReports = {ad:standard.apiReports.ad};
  const original = structuredClone(receipt);
  await deliver(receipt);

  const detail = (await f.detail(id)).readings[0].api.data;
  assert.doesNotMatch(JSON.stringify(detail), /"costPerConversionFen":/u);
  const groups = detail.editionReports;
  const expectedStandard = original.editionReports.standard;
  const expectedMarketing = original.editionReports.marketing;
  const withoutOldCost = ({costPerConversionFen, ...row}) => row;
  assert.deepEqual(groups.standard.totals, {...withoutOldCost(expectedStandard.totals),
    ctrPercent:10, cpcFen:100, cpmFen:10_000});
  assert.deepEqual(groups.standard.apiReports.ad, {...expectedStandard.apiReports.ad, spendFilterMinFen:1, rows:[
    {...withoutOldCost(expectedStandard.apiReports.ad.rows[0]), ctrPercent:10, cpcFen:90, cpmFen:9_000},
  ]});
  assert.equal(groups.standard.dailyReadAt, f.now);
  assert.deepEqual(groups.standard.skippedReports, ['material']);
  assert.ok(!Object.hasOwn(groups.standard.apiReports, 'material'));
  assert.deepEqual(groups.marketing.totals, {...withoutOldCost(expectedMarketing.totals),
    ctrPercent:null, cpcFen:null, cpmFen:null});
  assert.deepEqual(groups.marketing.apiReports.ad.rows[0], {...withoutOldCost(expectedMarketing.apiReports.ad.rows[0]),
    ctrPercent:0, cpcFen:null, cpmFen:5});
  assert.equal(groups.marketing.apiReports.ad.sampledRows, 1);
  assert.equal(groups.marketing.apiReports.ad.spendFilterMinFen, 1);
  const [material, missingSpend] = expectedMarketing.apiReports.material.rows;
  assert.deepEqual(groups.marketing.apiReports.material, {...expectedMarketing.apiReports.material, rows:[
    {...withoutOldCost(material), ctrPercent:12.5, cpcFen:50, cpmFen:6_250},
    {...withoutOldCost(missingSpend), ctrPercent:10, cpcFen:null, cpmFen:null},
  ]});
  assert.deepEqual(detail.totals, withoutOldCost(original.totals));
  assert.deepEqual(detail.apiReports, {ad:{...original.apiReports.ad, spendFilterMinFen:1,
    rows:[withoutOldCost(original.apiReports.ad.rows[0])]}});
  assert.deepEqual((await f.detail(id)).readings[0].api.data, detail);
  assert.deepEqual(receipt, original);
  assert.equal(anchorIn(await f.state(), id).readings[0].api.data, null);
  f.allowed.delete(accountKey(first));
  await f.post('accounts', {}, csrf);
  assert.equal((await f.detail(id)).readings[0].api.data, null);
});

test('一个主播的浏览器采集暂停时，两主播的 API 均可完成，详情数据按户隔离', async t => {
  const f = await fixture(t);
  const initialAt = f.now;
  f.sample(second, {spendFen: 0});
  const {csrf} = await f.open();
  const pending = f.hold(`browser:${accountKey(first)}`);
  const a = await f.add('第一主播', [first]);
  await until(() => pending.entered, '第一主播未开始浏览器采集');
  const b = await f.add('第二主播', [second]);
  const views = await until(async () => {
    const [aDetail, bDetail] = await Promise.all([f.detail(a.id), f.detail(b.id)]);
    return aDetail.readings[0]?.api.data && bDetail.readings[0]?.api.data && [aDetail, bDetail];
  }, '第一个浏览器任务阻塞了 API');
  assert.equal(views[0].readings[0].browser.loading, true);
  assert.equal(views[0].readings[0].api.data.editionReports.standard.apiReports.ad.rows[0].name, '甲户明细标记-API');
  assert.deepEqual(views[1].readings[0].api.data.editionReports.standard.apiReports.ad.rows, []);
  assert.equal(views[1].readings[0].api.data.editionReports.standard.apiReports.ad.sampledRows, 1);
  assertSpendActivity(views[0], first, initialAt);
  assertNoSpendActivity(views[1]);

  pending.release();
  const [aDetail, bDetail] = await Promise.all([completeReadings(f, a.id), completeReadings(f, b.id)]);
  const compact = await f.state();
  assert.ok(!Object.hasOwn(compact, 'collection'));
  assertNoSpendActivity(compact);
  for (const item of compact.anchors) for (const reading of item.readings) {
    assert.equal(reading.api.data, null);
    assert.equal(reading.browser.data, null);
    assert.equal(reading.api.updatedAt, f.now);
    assert.equal(reading.browser.updatedAt, f.now);
  }
  for (const [detail, account, name] of [[aDetail, first, '甲户明细标记'], [bDetail, second, '乙户明细标记']]) {
    const [reading] = detail.readings;
    assert.equal(reading.accountId, account.accountId);
    assert.deepEqual(reading.api.data.editionReports.marketing.apiReports.ad.rows, []);
    const editions = reading.browser.data.browserEditions;
    assert.equal(editions.marketing.projects[0].id, unitId);
    assert.equal(editions.standard.projects[0].id, projectId);
    assert.equal(editions.standard.projects[0].name, `${name}-浏览器`);
    assert.equal(editions.standard.projects[0].materials[0].name, '夹具素材');
  }

  f.advance();
  const secondPositiveAt = f.now;
  f.sample(second, {spendFen: 2_000});
  const apiPending = f.hold(`api:${accountKey(first)}`);
  async function checkUnblockedSources() {
    try {
      const freshB = await collect(f, b.id, csrf);
      assert.equal(freshB.ai.mode, 'off');
      assertSpendActivity(freshB, second, secondPositiveAt, initialAt);
      const ownBrowser = await until(async () => {
        const detail = await f.detail(a.id);
        return detail.readings[0]?.browser.data?.sampledAt === f.now && detail;
      }, '单户 API 阻塞了同户浏览器采集');
      assert.equal(ownBrowser.readings[0].api.loading, true);
      assertSpendActivity(ownBrowser, first, initialAt);
    } finally { apiPending.release(); }
  }
  const [freshA] = await Promise.all([collect(f, a.id, csrf), checkUnblockedSources()]);
  assertSpendActivity(freshA, first, initialAt);
  assertNoSpendActivity(await f.state());

  f.advance(24 * 60 * 60_000);
  assertNoSpendActivity(await f.json(detailPath(a.id)));
  const nextDay = await collect(f, a.id, csrf);
  assert.equal(nextDay.readings[0].api.data.statDate, '2026-12-09');
  assertSpendActivity(nextDay, first, f.now);
  assert.equal(f.analyses.length, 0);
});

test('保存主播绑定需使用当前版本，旧表单无法覆盖已保存的更新', async t => {
  const f = await fixture(t);
  const {csrf} = await f.open();
  const a = await f.add('绑定主播', [first]);
  await completeReadings(f, a.id);
  const firstObservedAt = f.now;
  f.advance();
  const change = {id: a.id, name: '更新绑定', accounts: [first, second], revision: a.revision};
  const updated = anchorIn(await f.post('anchor', change, csrf), a.id);
  assert.ok(updated.revision > a.revision);
  assert.deepEqual(updated.accounts, [first, second]);
  assert.equal(updated.ai.mode, 'off');

  await f.post('anchor', {...change, name: a.name, accounts: [first]}, csrf, 409);
  const detail = await collect(f, a.id, csrf);
  assert.equal(detail.revision, updated.revision);
  assert.equal(detail.name, '更新绑定');
  assert.deepEqual(detail.readings.map(reading => reading.accountId), [first.accountId, second.accountId]);
  assert.equal(detail.metrics.todaySpendFen, 3_000);
  assertSpendActivity(detail, first, firstObservedAt);
  const secondObservedAt = f.now;
  assertSpendActivity(detail, second, secondObservedAt);

  f.allowed.delete(accountKey(first));
  assertNoSpendActivity(await f.post('accounts', {}, csrf));
  const {anchor: partiallyAllowed, ...envelope} = await f.json(detailPath(a.id));
  assertNoSpendActivity(envelope);
  const revokedReading = partiallyAllowed.readings.find(reading => reading.accountId === first.accountId);
  assert.ok(revokedReading);
  assertNoSpendActivity(revokedReading);
  assertSpendActivity(partiallyAllowed, second, secondObservedAt);
});

test('远端绑定满额时同一新增请求仍可重试，第 1025 个账户不能写入', async t => {
  assert.equal(maxBindings, 1_024);
  const publications = [];
  const f = await fixture(t, {bridgeFactory: () => ({
    setAccounts(accounts) { publications.push(accounts.map(accountKey)); },
    state: () => ({mode: 'remote'}),
    close() {},
  })});
  const seeded = Array.from({length: maxBindings - 1}, (_, index) => ({company: first.company,
    accountId: '88000000000000' + String(index).padStart(4, '0')}));
  // The remote target includes previously saved bindings even when the current catalog is smaller.
  const ledger = createAnchorLedger({directory: f.directory, clock: () => f.now});
  try {
    for (let offset = 0; offset < seeded.length; offset += 100) {
      ledger.save({name: `预填主播 ${offset + 1}`, accounts: seeded.slice(offset, offset + 100)});
    }
  } finally { ledger.close(); }

  const opened = await f.open();
  assert.equal(opened.collector.mode, 'remote');
  assert.deepEqual(new Set(publications.at(-1)), new Set(seeded.map(accountKey)));
  const add = {requestId: '00000000-0000-4000-8000-000000007020', name: '第 1024 户', accounts: [first]};
  const created = await f.post('anchor', add, opened.csrf);
  const anchor = created.anchors.find(item => item.name === add.name);
  assert.ok(anchor);
  assert.deepEqual(anchor.accounts, [first]);
  assert.equal(publications.at(-1).length, maxBindings);
  assert.deepEqual(new Set(publications.at(-1)), new Set([...seeded, first].map(accountKey)));

  const repeated = await f.post('anchor', add, opened.csrf);
  assert.equal(repeated.anchors.length, created.anchors.length);
  assert.equal(anchorIn(repeated, anchor.id).revision, anchor.revision);
  const count = publications.length;
  const overflow = {requestId: '00000000-0000-4000-8000-000000007022', name: '第 1025 户', accounts: [second]};
  const refused = await f.post('anchor', overflow, opened.csrf, 400);
  assert.match(refused.error, /绑定上限/);
  assert.equal(publications.length, count);

  await f.stop();
  const restarted = await f.open();
  assert.deepEqual(restarted.anchors.map(item => item.id), created.anchors.map(item => item.id));
  const afterRestart = await f.post('anchor', add, restarted.csrf);
  assert.deepEqual(anchorIn(afterRestart, anchor.id).accounts, [first]);
  assert.equal(afterRestart.anchors.length, created.anchors.length);
  assert.equal(publications.at(-1).length, maxBindings);
});

test('主播中台和明细保留全部正消耗广告建议及模型排序，排除零消耗单元', async t => {
  const adAdvice = [
    {...second, edition: 'marketing', adId: activeUnitId, suggestion: '检查单元的新读数。'},
    {...first, edition: 'standard', adId: projectId, suggestion: '核对项目的点击成本。'},
    {...second, edition: 'standard', adId: projectId, suggestion: '继续观察项目消耗。'},
    {...first, edition: 'marketing', adId: activeUnitId, suggestion: '等待下一次点击读数。'},
  ];
  const ignored = {...first, edition: 'marketing', adId: unitId, suggestion: '继续观察单元。'};
  const f = await fixture(t, {decide: () => ({adAdvice: [ignored, ...adAdvice, adAdvice[0]]})});
  for (const account of [first, second]) f.sample(account, {extraMarketingUnits: [
    {id: activeUnitId, name: '正消耗单元', spendFen: 440, impressions: 33, clicks: 0, conversions: 0},
  ]});
  const {csrf} = await f.open();
  const anchor = await f.add('逐条建议主播', [first, second]);
  const ready = await completeReadings(f, anchor.id);
  await f.post('mode', modeInput(ready, 'analysis'), csrf);
  const completed = await until(async () => {
    const ai = anchorIn(await f.state(), anchor.id).ai;
    assert.equal(ai.error, null);
    return !ai.running && ai.lastAnalysis;
  }, '主播中台未收到逐条广告建议');
  assert.equal(f.analyses.length, 1);
  const [request] = f.analyses;
  assert.equal(request.input.includes(unitId), false);
  for (const account of JSON.parse(request.input).accounts) {
    assert.partialDeepStrictEqual(account.adPerformance.marketing, [{id: activeUnitId, spendFen: 440, clicks: 0, conversions: 0}]);
  }
  assert.deepEqual(completed.adAdvice.map(({adName, ...ad}) => ad), adAdvice);
  assert.deepEqual(completed.actions, []);
  assert.deepEqual((await f.detail(anchor.id)).ai.lastAnalysis.adAdvice, completed.adAdvice);
});

test('浏览器刷新保留明确选择的 AI 模式，重启后主播与场次恢复为只读取数', async t => {
  const f = await fixture(t);
  const {csrf} = await f.open();
  const a = await f.add('重启主播', [first]);
  await completeReadings(f, a.id);
  const initial = anchorIn(await f.state(), a.id);
  assert.equal(initial.ai.mode, 'off');
  assert.equal(initial.ai.version, 0);
  const running = anchorIn(await f.post('start', {id: a.id, revision: initial.revision}, csrf), a.id);
  const sessionId = running.activeSession.id;
  const enabled = anchorIn(await f.post('mode', modeInput(running, 'analysis'), csrf), a.id);
  assert.equal(enabled.ai.mode, 'analysis');
  await until(() => f.analyses.length > 0, '分析状态未触发夹具模型');
  assert.equal(anchorIn(await f.state(), a.id).ai.mode, 'analysis');
  const rounds = f.analyses.length;

  await f.stop();
  const restarted = await f.open();
  const restored = anchorIn(restarted, a.id);
  assert.notEqual(restarted.csrf, csrf);
  assert.deepEqual(restored.accounts, [first]);
  assert.equal(restored.activeSession.id, sessionId);
  assert.equal(restored.ai.mode, 'off');
  await f.post('collect', {id: a.id}, csrf, 403);
  const collected = await collect(f, a.id, restarted.csrf);
  assert.equal(collected.ai.mode, 'off');
  assert.equal(f.analyses.length, rounds);
});

test('关闭偏好资源失败仍释放数据目录锁，同目录重启后可以继续采集', async t => {
  const f = await fixture(t);
  const fault = new Error('夹具偏好存储关闭失败');
  const {csrf} = await f.open({closePreferences() { throw fault; }});
  const a = await f.add('关停重启主播', [first]);
  await completeReadings(f, a.id);

  await assert.rejects(f.stop(), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [fault]);
    return true;
  });

  const restarted = await f.open();
  assert.notEqual(restarted.csrf, csrf);
  assert.deepEqual(anchorIn(restarted, a.id).accounts, [first]);
  await completeReadings(f, a.id);
  f.advance();
  const detail = await collect(f, a.id, restarted.csrf);
  assert.equal(detail.ai.mode, 'off');
  assert.equal(detail.readings[0].api.data.accountId, first.accountId);
});

test('服务关闭主动断开未完成的 HTTP 上传并允许同目录重启', async t => {
  const f = await fixture(t);
  const {csrf} = await f.open();
  const partial = '{"name":"未完成上传"';
  const upload = request(new URL('/api/anchor', f.url), {method: 'POST', agent: false,
    headers: {Expect: '100-continue', 'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(partial) + 1, 'X-CSRF-Token': csrf}});
  let disconnected = false;
  let closing;
  upload.on('error', () => {});
  upload.once('close', () => { disconnected = true; });

  try {
    const continued = once(upload, 'continue', {signal: AbortSignal.timeout(4_000)});
    upload.flushHeaders();
    await continued;
    await new Promise((resolve, reject) => upload.write(partial, error => error ? reject(error) : resolve()));

    let stopped = false;
    const markStopped = () => { stopped = true; };
    closing = f.stop();
    void closing.then(markStopped, markStopped);
    await until(() => disconnected && stopped, '关停仍在等待客户端补完请求体');
    await closing;
  } finally {
    upload.destroy();
    await closing?.catch(() => {});
  }

  assert.deepEqual((await f.open()).anchors, []);
});

test('旧 selection.sqlite3 中的选户可用旧版只读字段查看', async t => {
  const f = await fixture(t);
  const db = openPrivateDb(f.directory, 'selection.sqlite3');
  try {
    db.exec('CREATE TABLE selection (id INTEGER PRIMARY KEY CHECK(id=1), company TEXT NOT NULL, accountId TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO selection VALUES (1, ?, ?)').run(first.company, first.accountId);
  } finally { db.close(); }

  await f.open();
  const oldClient = await until(async () => {
    const state = await f.json('/api/state');
    return state.account?.accountId === first.accountId && state.collection?.api?.data &&
      state.collection?.browser?.data && state;
  }, '旧版选户客户端无法读取已保存账户及采集数据');
  assert.equal(oldClient.account.company, first.company);
  assert.equal(oldClient.collection.api.data.accountId, first.accountId);
  assert.equal(oldClient.collection.browser.data.accountId, first.accountId);
  assert.equal(oldClient.ai.mode, 'off');
  f.advance();
  const refreshed = await f.post('collect', first, oldClient.csrf);
  assert.equal(refreshed.account.accountId, first.accountId);
  await until(async () => {
    const {collection} = await f.json('/api/state');
    return collection.api.data?.sampledAt === f.now && collection.browser.data?.sampledAt === f.now;
  }, '旧版刷新请求没有触发当前账户的两种采集');
});

test('开播前启用分析，手动开播后继续分析，下播关闭', async t => {
  const f = await fixture(t);
  const {csrf} = await f.open();
  const a = await f.add('先分析后开播主播', [first]);
  await completeReadings(f, a.id);
  const enabled = anchorIn(await f.post('mode', modeInput(a, 'analysis'), csrf), a.id);
  assert.equal(enabled.ai.mode, 'analysis');
  assert.equal(enabled.activeSession, null);
  const beforeStart = await until(async () => {
    const detail = await f.detail(a.id);
    return detail.ai.lastAnalysis && detail;
  }, '开播前未触发分析');
  assert.equal(beforeStart.ai.lastAnalysis.sessionId, null);

  const started = anchorIn(await f.post('start', {id: a.id, revision: beforeStart.revision}, csrf), a.id);
  assert.equal(started.ai.mode, 'analysis');
  assert.ok(started.ai.nextAnalysisAt > f.now);
  const during = await until(async () => {
    const detail = await f.detail(a.id);
    return detail.ai.lastAnalysis?.sessionId === started.activeSession.id && detail;
  }, '手动开播后未产生归属于当前场次的新分析');
  assert.equal(during.activeSession.id, started.activeSession.id);
  assert.equal(during.ai.mode, 'analysis');
  assert.ok(f.analyses.some(call => call.completed && JSON.parse(call.input).activeSession?.id === started.activeSession.id));

  f.advance();
  const ended = anchorIn(await f.post('end', {id: a.id, revision: during.revision,
    sessionId: started.activeSession.id}, csrf), a.id);
  assert.equal(ended.activeSession, null);
  assert.equal(ended.ai.mode, 'off');
  assert.equal(ended.ai.nextAnalysisAt, null);
  assert.equal(ended.ai.lastAnalysis, null);
  assert.equal((await f.detail(a.id)).ai.mode, 'off');
});

test('本机下播入口按实际时间补登，重复提交可核实，修订过期不会覆盖历史', async t => {
  const f = await fixture(t);
  const {csrf} = await f.open();
  const anchor = await f.add('补登收播时间', [first]);
  const live = anchorIn(await f.post('start', {id: anchor.id, revision: anchor.revision}, csrf), anchor.id);
  const {id: sessionId, startedAt} = live.activeSession;
  f.advance(600_000);
  const body = {id: anchor.id, revision: live.revision, sessionId, endedAt: startedAt + 500_000};
  await f.post('end', {...body, endedAt: f.now + 1}, csrf, 400);
  for (let i = 0; i < 2; i++) {
    const ended = anchorIn(await f.post('end', body, csrf), anchor.id);
    assert.equal(ended.activeSession, null);
    assert.equal(ended.history.find(session => session.id === sessionId).endedAt, body.endedAt);
  }
  await f.post('end', {...body, endedAt: body.endedAt - 1}, csrf, 409);
});

test('本场托管的经营条件经 HTTP 传至模型，关闭后清除，新场不能沿用旧版本', async t => {
  const f = await fixture(t);
  const {csrf, features} = await f.open({reasoningEffort: 'low'});
  assert.equal(features.managedPolicy, true);
  const anchor = await f.add('本场授权验收', [first]);
  assert.deepEqual(anchor.businessGoals, {revision: 0, targetCostFen: null, spendAlertFen: null});
  const amounts = {id: anchor.id, revision: 0, targetCostFen: 3895, spendAlertFen: 200000};
  const preferences = anchorIn(await f.post('anchor-goals', amounts, csrf), anchor.id);
  assert.equal(preferences.businessGoals.revision, 1);
  assert.equal(preferences.ai.mode, 'off');
  await completeReadings(f, anchor.id);
  const started = anchorIn(await f.post('start', {id: anchor.id, revision: anchor.revision}, csrf), anchor.id);
  const input = modeInput(started, 'managed');
  await f.post('mode', {...input, managedPolicy: {allowEnable: true, allowPause: false}}, csrf, 400);
  const managedPolicy = {allowEnable: false, allowPause: true, targetCostFen: null, spendAlertFen: null};
  const updated = anchorIn(await f.post('mode', {...input, managedPolicy}, csrf), anchor.id);
  assert.equal(updated.ai.mode, 'managed');
  assert.deepEqual(updated.ai.managedPolicy, managedPolicy);
  assert.equal(updated.ai.model, 'fixture-model');
  assert.equal(updated.ai.reasoningEffort, 'low');
  const edited = anchorIn(await f.post('anchor-goals', {...amounts, revision: 1, targetCostFen: 5000}, csrf), anchor.id);
  assert.equal(edited.businessGoals.targetCostFen, 5000);
  assert.deepEqual(edited.ai.managedPolicy, managedPolicy);
  await f.post('anchor-goals', {...amounts, spendAlertFen: null}, csrf, 409);
  await until(() => f.analyses.some(call => call.completed), '托管须发起分析');
  assert.deepEqual(JSON.parse(f.analyses.at(-1).input).managedPolicy, managedPolicy);
  assert.equal(f.analyses.at(-1).reasoningEffort, 'low');
  const closed = anchorIn(await f.post('mode', modeInput(updated, 'off'), csrf), anchor.id);
  assert.equal(closed.ai.managedPolicy, null);
  assert.equal(closed.ai.model, null);
  await f.post('mode', {...input, managedPolicy}, csrf, 409);
  await f.stop();
  const reopened = anchorIn(await f.open(), anchor.id);
  assert.equal(reopened.ai.mode, 'off');
  assert.equal(reopened.businessGoals.targetCostFen, 5000);
  assert.equal(reopened.businessGoals.spendAlertFen, 200000);
});

test('等待模型期间下播使在途托管命令失效，旧场次与旧 AI 版本无法重新接管', async t => {
  const f = await fixture(t);
  const {csrf} = await f.open();
  const a = await f.add('竞态主播', [first]);
  await completeReadings(f, a.id);
  const start = {id: a.id, revision: a.revision};
  const firstShow = anchorIn(await f.post('start', start, csrf), a.id);
  const repeatedStart = anchorIn(await f.post('start', start, csrf), a.id);
  assert.equal(repeatedStart.activeSession.id, firstShow.activeSession.id);
  assert.equal(repeatedStart.revision, firstShow.revision);
  const managed = modeInput(firstShow, 'managed');
  const pending = f.hold('models');
  async function endWhileWaitingForModel() {
    try {
      await until(() => pending.entered, '托管请求未进入模型等待');
      f.advance();
      const ended = anchorIn(await f.post('end', {id: a.id, revision: firstShow.revision,
        sessionId: firstShow.activeSession.id}, csrf), a.id);
      assert.equal(ended.activeSession, null);
      assert.equal(ended.ai.mode, 'off');
    } finally { pending.release(); }
  }
  await Promise.all([f.post('mode', managed, csrf, 409), endWhileWaitingForModel()]);
  assert.equal(f.analyses.length, 0);

  const ended = anchorIn(await f.state(), a.id);
  const secondShow = anchorIn(await f.post('start', {id: a.id, revision: ended.revision}, csrf), a.id);
  assert.notEqual(secondShow.activeSession.id, firstShow.activeSession.id);
  await f.post('mode', {...modeInput(secondShow, 'managed'), sessionId: firstShow.activeSession.id}, csrf, 409);
  await f.post('end', {id: a.id, revision: secondShow.revision, sessionId: firstShow.activeSession.id}, csrf, 409);
  const analysis = anchorIn(await f.post('mode', modeInput(secondShow, 'analysis'), csrf), a.id);
  const outdated = modeInput(analysis, 'managed');
  const off = anchorIn(await f.post('mode', {...outdated, mode: 'off', modeVersion: outdated.modeVersion - 1}, csrf), a.id);
  assert.ok(off.ai.version > outdated.modeVersion);
  await f.post('mode', outdated, csrf, 409);
  const after = await f.detail(a.id);
  assert.equal(after.activeSession.id, secondShow.activeSession.id);
  assert.equal(after.ai.mode, 'off');
});

test('关闭托管无需等待旧场模型，下一场只接受当场的有效开关建议', async t => {
  const switches = [];
  let oldSessionId;
  const f = await fixture(t, {
    controlFactory: () => ({
      open: async (account, scope, createdAt) => ({...account, ...scope, createdAt}),
      record: async (_grant, data) => ({roundId: 'fixture-window', switchProjects: [projectId],
        expiresAt: data.completedAt + 120_000}),
      async apply({decision, expected, checkAllowed, checkReportAccess, signal}) {
        switches.push({decision, expected});
        assert.equal(checkAllowed(), true);
        assert.equal(await checkReportAccess(signal), true);
        return {status: 'verified'};
      },
      async release() {},
      close() {},
    }),
    decide: ({input}) => {
      const {activeSession} = JSON.parse(input);
      const reason = activeSession.id === oldSessionId ? '旧场迟到的暂停建议' : '本场有效的暂停建议';
      return {summary: reason, decisions: [{...first, projectId, action: 'pause', reason}]};
    },
  });
  const {csrf} = await f.open();
  const a = await f.add('模型迟到主播', [first]);
  await completeReadings(f, a.id);
  const open = async revision => anchorIn(await f.post('start', {id: a.id, revision}, csrf), a.id);
  const oldShow = await open(a.revision);
  oldSessionId = oldShow.activeSession.id;
  const late = f.hold('analysis');
  const managed = anchorIn(await f.post('mode', modeInput(oldShow, 'managed'), csrf), a.id);
  assert.equal(managed.ai.mode, 'managed');
  await until(() => late.entered, '首场托管未发起夹具模型请求');
  const pending = f.analyses[0];
  const priorInput = JSON.parse(pending.input);
  assert.equal(priorInput.activeSession.id, oldSessionId);
  assert.deepEqual(priorInput.accounts[0].actionableProjectIds, [projectId]);

  const off = anchorIn(await f.post('mode', modeInput(managed, 'off'), csrf), a.id);
  assert.equal(off.ai.mode, 'off');
  assert.equal(pending.signal.aborted, true);
  assert.equal(pending.completed, false);
  f.advance();
  const ended = anchorIn(await f.post('end', {id: a.id, revision: off.revision,
    sessionId: oldSessionId}, csrf), a.id);
  const newShow = await open(ended.revision);
  assert.notEqual(newShow.activeSession.id, oldSessionId);
  const newManaged = anchorIn(await f.post('mode', modeInput(newShow, 'managed'), csrf), a.id);
  assert.equal(newManaged.ai.mode, 'managed');
  assert.equal(pending.completed, false);

  // Keep the old proof fresh while the same project is managed in the next session.
  late.release();
  await until(() => pending.completed, '旧场的模型夹具没有回传暂停建议');
  const afterOldReply = await f.detail(a.id);
  assert.equal(afterOldReply.ai.mode, 'managed');
  assert.notEqual(afterOldReply.ai.lastAnalysis?.sessionId, oldSessionId);
  assert.notEqual(afterOldReply.ai.lastAnalysis?.summary, '旧场迟到的暂停建议');
  assert.deepEqual(switches, []);

  const refreshed = await collect(f, a.id, csrf);
  const ready = anchorIn(await f.post('mode', modeInput(refreshed, 'off'), csrf), a.id);
  await f.post('mode', modeInput(ready, 'managed'), csrf);
  const after = await until(async () => {
    const detail = await f.detail(a.id);
    return detail.ai.lastAnalysis?.actions.some(action => action.status === 'verified') && detail;
  }, '在权限和两源证据有效时，本场的建议未抵达模拟开关执行器');
  assert.equal(after.ai.lastAnalysis.sessionId, newShow.activeSession.id);
  assert.deepEqual(switches, [{expected: true,
    decision: {...first, projectId, action: 'pause', reason: '本场有效的暂停建议'}}]);
});

test('托管等待清理时拒绝更换连接，连接在途时也拒绝开启托管', async t => {
  const cleanup = Promise.withResolvers();
  let releasing = false;
  const f = await fixture(t, {controlFactory: () => ({
    async release() { releasing = true; await cleanup.promise; },
    open: async (account, scope, createdAt) => ({...account, ...scope, createdAt}),
    record: async () => null,
    close() {},
  })});
  const {csrf} = await f.open();
  const a = await f.add('换连接竞态主播', [first]);
  await completeReadings(f, a.id);
  const running = anchorIn(await f.post('start', {id: a.id, revision: a.revision}, csrf), a.id);

  async function attemptConnectionWhileManagedIsPending() {
    try {
      await until(() => releasing, '托管未进入开关资源清理');
      assert.equal((await f.detail(a.id)).ai.mode, 'off');
      await f.post('connect', {}, csrf, 409);
      assert.equal(f.connections.length, 0);
    } finally { cleanup.resolve(); }
  }
  const [enabled] = await Promise.all([
    f.post('mode', modeInput(running, 'managed'), csrf), attemptConnectionWhileManagedIsPending(),
  ]);
  const managed = anchorIn(enabled, a.id);
  assert.equal(managed.ai.mode, 'managed');
  const off = anchorIn(await f.post('mode', modeInput(managed, 'off'), csrf), a.id);

  const pendingConnect = f.hold('connect');
  async function attemptManagedWhileConnecting() {
    try {
      await until(() => pendingConnect.entered, '连接请求未进入夹具提供方');
      await f.post('mode', modeInput(off, 'managed'), csrf, 409);
      assert.equal((await f.detail(a.id)).ai.mode, 'off');
    } finally { pendingConnect.release(); }
  }
  const [connected] = await Promise.all([f.post('connect', {}, csrf), attemptManagedWhileConnecting()]);
  assert.deepEqual(connected, {pending: true});
  assert.equal(f.connections.length, 1);
});

test('HTTP 请求校验 Host、Origin、CSRF、JSON 形状和请求体大小', async t => {
  const f = await fixture(t);
  const {csrf} = await f.open();
  const create = {name: '越权请求主播', accounts: [first]};
  const rawBody = JSON.stringify(create);
  const headers = {'Content-Type': 'application/json', 'X-CSRF-Token': csrf};
  const unsafe = [
    [403, {}, {Host: 'fixture.invalid'}],
    [403, {}, {Origin: 'https://fixture.invalid'}],
    [403, {method: 'POST', rawBody}, {'Content-Type': 'application/json'}],
    [403, {method: 'POST', rawBody}, {...headers, 'X-CSRF-Token': 'not-the-token'}],
    [415, {method: 'POST', rawBody}, {...headers, 'Content-Type': 'text/plain'}],
    [400, {method: 'POST', rawBody: '{'}, headers],
    [400, {method: 'POST', rawBody: '[]'}, headers],
    [413, {method: 'POST', rawBody: JSON.stringify({...create, name: '甲'.repeat(11_000)})}, headers],
    [431, {}, {'X-Fixture': 'x'.repeat(9_000)}],
  ];
  for (const [status, options, requestHeaders] of unsafe) {
    const path = options.method === 'POST' ? '/api/anchor' : '/api/state';
    const rejected = await f.raw(path, {...options, headers: requestHeaders});
    assert.equal(rejected.status, status, `${options.method ?? 'GET'} ${path}: ${rejected.body.slice(0, 300)}`);
    assert.ok(!rejected.body.includes(csrf));
  }
  const refreshed = await f.post('accounts', {}, csrf);
  assert.equal(refreshed.csrf, csrf);
  assert.deepEqual(refreshed.anchors, []);
});

test('目录撤权后旧数据和晚到读数不会进入主播视图，其他主播仍可读取', async t => {
  const f = await fixture(t);
  const {csrf, directory: {version: authorizedVersion}} = await f.open();
  assert.ok(Number.isSafeInteger(authorizedVersion));
  const a = await f.add('撤权主播', [first]);
  const before = await completeReadings(f, a.id);
  assertSpendActivity(before, first, f.now);
  f.advance();
  const b = await f.add('正常主播', [second]);
  const bObservedAt = f.now;
  assertSpendActivity(await completeReadings(f, b.id), second, bObservedAt);
  assert.match(JSON.stringify(before), /甲户明细标记/);
  assert.equal(before.metrics.todaySpendFen, 1_000);
  const running = anchorIn(await f.post('start', {id: a.id, revision: before.revision}, csrf), a.id);
  const sessionId = running.activeSession.id;
  f.advance();
  await f.post('end', {id: a.id, revision: running.revision, sessionId}, csrf);
  const sessionPath = `/api/session?id=${a.id}&sessionId=${sessionId}`;
  assert.equal((await f.json(sessionPath)).session.id, sessionId);
  const visibleHistory = await f.json(`/api/history?id=${a.id}`);
  f.advance();
  f.sample(first, {name: '撤权晚到数据标记'});
  const late = f.hold(`api:${accountKey(first)}`);
  await f.post('collect', {id: a.id}, csrf);
  await until(() => late.entered, '撤权前未发起夹具采集');
  const flight = f.captures.findLast(call => call.source === 'api' && call.key === accountKey(first));

  f.allowed.delete(accountKey(first));
  assertNoSpendActivity(await f.post('accounts', {}, csrf));
  const denied = await until(async () => {
    const state = await f.state();
    return !state.directory.loading && !state.accounts.some(account => account.accountId === first.accountId) && state;
  }, '撤权后授权目录仍包含原账户');
  assert.ok(denied.directory.version > authorizedVersion);
  assert.doesNotMatch(JSON.stringify(denied), /甲户明细标记|撤权晚到数据标记/);
  assertNoSpendActivity(denied);
  assertNoSpendActivity(await f.json('/api/state'));
  const hiddenResponse = await f.json(detailPath(a.id));
  assertNoSpendActivity(hiddenResponse);
  const {anchor: hidden} = hiddenResponse;
  assert.doesNotMatch(JSON.stringify(hidden), /甲户明细标记|撤权晚到数据标记/);
  assert.equal(hidden.metrics.todaySpendFen, null);
  assert.equal(hidden.readings[0].api.data, null);
  assert.equal(hidden.readings[0].browser.data, null);
  assert.deepEqual((await f.json(`/api/history?id=${a.id}`)).sessions, []);
  await f.json(sessionPath, {status: 403});
  assert.equal(flight.signal.aborted, true);

  late.release();
  await until(() => flight.completed, '已撤权的读取未从夹具返回');
  const healthy = await collect(f, b.id, csrf);
  assert.match(JSON.stringify(healthy), /乙户明细标记/);
  assertSpendActivity(healthy, second, bObservedAt);
  const afterLate = await f.json(detailPath(a.id));
  assert.doesNotMatch(JSON.stringify(afterLate), /甲户明细标记|撤权晚到数据标记/);
  assertNoSpendActivity(afterLate);
  assert.deepEqual(visibleHistory.sessions.map(session => session.id), [sessionId]);
});

test('授权目录仍列户时，实时核验拒绝立即隐藏数据并关闭该主播的 AI', async t => {
  const f = await fixture(t);
  const {csrf, directory: {version: initialVersion}} = await f.open();
  const a = await f.add('缓存撤权主播', [first]);
  const b = await f.add('缓存正常主播', [second]);
  await Promise.all([completeReadings(f, a.id), completeReadings(f, b.id)]);
  const aLive = anchorIn(await f.post('start', {id: a.id, revision: a.revision}, csrf), a.id);
  const bLive = anchorIn(await f.post('start', {id: b.id, revision: b.revision}, csrf), b.id);
  await Promise.all([f.post('mode', modeInput(aLive, 'analysis'), csrf), f.post('mode', modeInput(bLive, 'analysis'), csrf)]);
  const [aBefore, bBefore] = await until(async () => {
    const views = await Promise.all([f.detail(a.id), f.detail(b.id)]);
    return views.every(view => view.ai.lastAnalysis) && views;
  }, '两名主播都应先收到夹具分析');
  assert.match(JSON.stringify(aBefore), /甲户明细标记/);
  const observedAt = f.now;
  assertSpendActivity(aBefore, first, observedAt);
  assertSpendActivity(bBefore, second, observedAt);

  const refresh = f.hold('accounts');
  f.accessDenied.add(accountKey(first));
  try {
    await f.post('mode', modeInput(aBefore, 'managed'), csrf, 403);
    await until(() => refresh.entered, '实时拒绝后没有尝试刷新目录');
    const denied = await f.state();
    assert.equal(denied.directory.loading, true);
    assert.ok(denied.directory.version > initialVersion);
    assert.deepEqual(denied.accounts.map(accountKey), [accountKey(second)]);
    assertNoSpendActivity(denied);
    const hiddenResponse = await f.json(detailPath(a.id));
    assertNoSpendActivity(hiddenResponse);
    const {anchor: hidden} = hiddenResponse;
    assert.equal(hidden.ai.mode, 'off');
    assert.equal(hidden.ai.lastAnalysis, null);
    assert.equal(hidden.activeSession.id, aLive.activeSession.id);
    assert.equal(hidden.activeSession.spendIdle, null);
    assert.equal(hidden.businessGoals, null);
    assert.equal(hidden.metrics.todaySpendFen, null);
    for (const source of ['api', 'browser']) assert.equal(hidden.readings[0][source].data, null);
    assert.doesNotMatch(JSON.stringify(hidden), /甲户明细标记/);
    const healthy = await f.detail(b.id);
    assert.equal(healthy.ai.mode, 'analysis');
    assert.equal(healthy.ai.version, bBefore.ai.version);
    assert.equal(healthy.activeSession.id, bLive.activeSession.id);
    assert.match(JSON.stringify(healthy), /乙户明细标记/);
    assertSpendActivity(healthy, second, observedAt);
  } finally { refresh.release(); }

  assert.ok(f.allowed.has(accountKey(first)), '目录夹具应继续列出已撤权账户');
  const refreshed = await f.post('accounts', {}, csrf);
  assert.deepEqual(refreshed.accounts.map(accountKey), [accountKey(second)]);
  assertNoSpendActivity(refreshed);
  assertNoSpendActivity(await f.json(detailPath(a.id)));
  await f.post('mode', modeInput(anchorIn(refreshed, a.id), 'analysis'), csrf, 403);
  const priorCaptures = f.captures.filter(call => call.key === accountKey(first)).length;
  f.advance();
  await f.post('collect', {id: a.id}, csrf);
  const healthy = await collect(f, b.id, csrf);
  assert.equal(healthy.ai.mode, 'analysis');
  assertSpendActivity(healthy, second, observedAt);
  assert.equal(f.captures.filter(call => call.key === accountKey(first)).length, priorCaptures);
});

test('直播中保存主播新名后立即按原开播时间匹配订单，下播后保留本场归属名', async t => {
  const orders = {start() {}, close() {}, state(name, session) {
    const matched = name === '订单名' && session?.startedAt === startTime;
    return {count: matched ? 3 : 0, status: 'ready', partial: false};
  }};
  const f = await fixture(t, {orders});
  const {csrf} = await f.open();
  const anchor = await f.add('开播名', [first]);
  await completeReadings(f, anchor.id);
  const live = anchorIn(await f.post('start', {id: anchor.id, revision: anchor.revision}, csrf), anchor.id);
  assert.equal(live.metrics.sessionPaid, 0);
  f.advance(60_000);
  f.sample(first, {spendFen: 4_000});
  await collect(f, anchor.id, csrf);
  const rename = (revision, name) => f.post('anchor', {id: anchor.id, revision, accounts: [first], name}, csrf);
  const updated = anchorIn(await rename(live.revision, '订单名'), anchor.id);
  for (const row of [updated, await f.detail(anchor.id)]) {
    assert.equal(row.activeSession.id, live.activeSession.id);
    assert.equal(row.activeSession.orderAnchorName, '订单名');
    assert.equal(row.metrics.sessionPaid, 3);
    assert.equal(row.metrics.costPerOrderFen, 1_000);
  }
  const closed = await f.post('end', {id: anchor.id, revision: updated.revision, sessionId: live.activeSession.id}, csrf);
  await rename(anchorIn(closed, anchor.id).revision, '下场新名');
  const history = await f.json('/api/history?id=' + anchor.id);
  assert.equal(history.sessions[0].orderAnchorName, '订单名');
  assert.equal(history.sessions[0].metrics.sessionPaid, 3);
});

test('同一智擎项目一天投两场，场间消耗留在今日累计，零单场次没有每单成本', async t => {
  const counts = new Map();
  const orders = {start() {}, close() {}, state(name, session) {
    return {count: counts.get(session?.id) ?? null, status: 'ready', partial: false};
  }};
  const f = await fixture(t, {orders});
  const {csrf} = await f.open();
  const a = await f.add('两场主播', [first]);
  const baseline = await completeReadings(f, a.id);
  assert.equal(baseline.readings[0].api.data.statDate, '2026-12-08');
  assert.equal(new Date(f.now).toISOString().slice(0, 10), '2026-12-07');
  const open = async revision => anchorIn(await f.post('start', {id: a.id, revision}, csrf), a.id);
  const close = async anchor => anchorIn(await f.post('end', {id: a.id, revision: anchor.revision,
    sessionId: anchor.activeSession.id}, csrf), a.id);

  const morning = await open(a.revision);
  counts.set(morning.activeSession.id, 8);
  f.advance(60_000);
  f.sample(first, {spendFen: 14_862, paid: 1, conversions: 109});
  const morningData = await collect(f, a.id, csrf);
  assert.equal(morningData.metrics.todaySpendFen, 14_862);
  assert.equal(morningData.metrics.sessionSpendFen, 13_862);
  assert.equal(morningData.metrics.sessionPaid, 8);
  assert.equal(morningData.metrics.costPerOrderFen, 1733);
  assert.equal(morningData.metrics.paidBasis, 'orgbravo-orders');
  const between = await close(morningData);
  assert.equal(between.activeSession, null);

  f.advance(30 * 60_000);
  f.sample(first, {spendFen: 15_000});
  await collect(f, a.id, csrf);
  const later = await open(between.revision);
  counts.set(later.activeSession.id, 0);
  assert.notEqual(later.activeSession.id, morning.activeSession.id);
  f.advance(60_000);
  f.sample(first, {spendFen: 15_400, conversions: 129});
  const laterData = await collect(f, a.id, csrf);
  assert.equal(laterData.metrics.todaySpendFen, 15_400);
  assert.equal(laterData.metrics.sessionSpendFen, 400);
  assert.equal(laterData.metrics.sessionPaid, 0);
  assert.equal(laterData.metrics.costPerOrderFen, null);
  await close(laterData);

  const history = await f.json(`/api/history?id=${a.id}`);
  assert.equal(history.csrf, csrf);
  assert.deepEqual(history.sessions.map(session => session.id), [later.activeSession.id, morning.activeSession.id]);
  const previous = await f.json(`/api/history?id=${a.id}&before=${later.activeSession.id}`);
  assert.deepEqual(previous.sessions.map(session => session.id), [morning.activeSession.id]);
  const old = await f.json(`/api/session?id=${a.id}&sessionId=${morning.activeSession.id}`);
  assert.equal(old.csrf, csrf);
  assert.equal(old.session.id, morning.activeSession.id);
  assert.equal(old.session.metrics.sessionSpendFen, 13_862);
  assert.equal(old.session.metrics.sessionPaid, 8);
});

test('首页、主播详情与新版提交不查历史，按主播分页及旧客户端仍保留原读数', async t => {
  const seen = [];
  const orders = {start() {}, close() {}, state(name, session) {
    if (session?.endedAt != null) seen.push(name);
    return {status: 'ready', count: 2, partial: false};
  }};
  const f = await fixture(t, {orders});
  const {csrf} = await f.open();
  const a = await f.add('历史甲', [first]);
  const b = await f.add('历史乙', [second]);
  for (const row of [a, b]) {
    const opened = anchorIn(await f.post('start', {id: row.id, revision: row.revision}, csrf), row.id);
    f.advance();
    await f.post('end', {id: row.id, revision: opened.revision, sessionId: opened.activeSession.id}, csrf);
  }
  seen.length = 0;
  const query = '/api/state?view=center&history=visible';
  for (let i = 0; i < 2; i++) {
    const compact = await f.json(query);
    assert.ok(compact.anchors.every(anchor => anchor.historyDeferred && anchor.history.length === 0));
  }
  assert.deepEqual((await f.json(detailPath(a.id) + '&history=visible')).anchor.history, []);
  const posted = await f.json('/api/accounts', {method: 'POST', rawBody: '{}',
    headers: {'Content-Type': 'application/json', 'X-CSRF-Token': csrf, 'X-AI-Ocean-History': 'visible'}});
  assert.ok(posted.anchors.every(anchor => anchor.historyDeferred && anchor.history.length === 0));
  assert.deepEqual(seen, []);
  const opened = await f.json('/api/history?id=' + a.id);
  assert.equal(opened.sessions[0].metrics.sessionPaid, 2);
  assert.deepEqual(seen, ['历史甲']);
  assert.equal((await f.json(detailPath(a.id))).anchor.history[0].businessOrders.count, 2);
  assert.deepEqual((await f.state()).anchors.map(anchor => anchor.history.length), [1, 1]);
  assert.deepEqual((await f.post('accounts', {}, csrf)).anchors.map(anchor => anchor.history.length), [1, 1]);
  assert.equal((await f.json('/api/history?id=' + b.id)).sessions[0].businessOrders.count, 2);
  f.allowed.delete(accountKey(first));
  await f.post('accounts', {}, csrf);
  seen.length = 0;
  assert.deepEqual((await f.json('/api/history?id=' + a.id)).sessions, []);
  assert.deepEqual(seen, []);
  await f.stop();
  const reopened = await f.open();
  assert.notEqual(reopened.csrf, csrf);
  seen.length = 0;
  assert.ok((await f.json(query)).anchors.every(anchor => anchor.historyDeferred && anchor.history.length === 0));
  assert.deepEqual(seen, []);
});

test('两份采样完成时间相同但明细不同，轮询与详情标记跟随新数据', async t => {
  let deliver;
  const f = await fixture(t, {bridgeFactory: ({onFrame}) => {
    deliver = onFrame;
    return {setAccounts() {}, state: () => ({mode: 'remote'}), close() {}};
  }});
  const {csrf} = await f.open();
  const a = await f.add('同完成时间', [first]);
  await f.post('account', first, csrf);
  f.advance(10_000);
  const make = (name, offset) => ({...frame('api', first, {name, spendFen: 1000, paid: 0}, f.now),
    sampledAt: f.now - offset});
  await deliver(make('前', 2_000));
  const previous = await f.raw('/api/state');
  const previousVersion = anchorIn(JSON.parse(previous.body), a.id).readings[0].api.dataVersion;
  const headers = {'If-None-Match': previous.headers.etag};
  assert.equal((await f.raw('/api/state', {headers})).status, 304);
  await deliver(make('后', 1_000));
  const next = await f.raw('/api/state', {headers});
  assert.equal(next.status, 200);
  const detail = await f.detail(a.id);
  assert.notEqual(detail.readings[0].api.dataVersion, previousVersion);
  assert.equal(detail.readings[0].api.data.editionReports.standard.apiReports.ad.rows[0].name, '后-API');
  assert.equal((await f.raw('/api/state', {headers: {'If-None-Match': next.headers.etag}})).status, 304);
});
