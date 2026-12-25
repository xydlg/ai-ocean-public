import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {subscribe, unsubscribe} from 'node:diagnostics_channel';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createCollectorBridge} from '../src/simple/collector-bridge.mjs';
import {accountKey} from '../src/simple/collector-protocol.mjs';
import {serveCollector} from '../src/simple/collector-server.mjs';
import {createPersistentAwemeDirectory} from '../src/simple/persistent-aweme-directory.mjs';
import {serveSimple} from '../src/simple/server.mjs';
import {openTodayLiveRoomStore} from '../src/simple/today-live-room-store.mjs';
import {interleaveCompanyAccounts, readTodayLiveRooms} from '../src/simple/today-live-rooms-client.mjs';

const todayPath = '/api/today-live-rooms';
const companyPath = company => `${todayPath}?company=${company}`;
const collectorTodayPath = '/v1/today-live-rooms';
const collectorCompanyPath = '/v1/company-today-live-rooms';
const key = '5b'.repeat(32);
const start = Date.parse('2026-12-09T15:00:00+08:00');
const account = (id, company) => ({company, accountId: '176003000000' + String(1000 + id)});
const a = account(1, 'orgbravo'), b = account(2, 'orgalpha');
const c = account(3, 'orgbravo'), d = account(4, 'orgalpha');
const handle = 'offline_room_host';
const anchorId = '9007199254740995';
const roomId = '7710000000000000001';
const nickname = '离线官方主播';
const live = {roomId, anchorId, handle, state: 'LIVING', startedAt: start - 60_000, endedAt: null};

function snapshot(scope, {observedAt = start, status = 'ok', rooms = []} = {}) {
  return {version: 1, ...scope, observedAt, status, rooms,
    identities: rooms.length ? [{handle, anchorId}] : []};
}

const namesFor = scope => [{...scope, anchorId, nickname}];
const page = (snapshots, names = [], {pending = 0, failed = 0} = {}) =>
  ({snapshots, names, pending, failed, total: snapshots.length + pending + failed});

test('Mac 今日场次桥接按 128 户分批，413 二分，保留逐户空成功和稀疏回执', async () => {
  const accounts = Array.from({length: 259}, (_, i) => account(i, i % 2 === 0 ? 'orgbravo' : 'orgalpha'));
  const signal = AbortSignal.timeout(8_000);
  const batches = [];
  const nameScope = accounts[200], failedScope = accounts[63], pendingScope = accounts[256];
  const result = await readTodayLiveRooms(accounts, async (scopes, stop) => {
    assert.equal(stop, signal);
    batches.push(scopes.length);
    if (scopes.length > 64) throw Object.assign(new Error('fixture size limit'), {status: 413});
    const snapshots = scopes.filter(scope => scope !== failedScope && scope !== pendingScope)
      .map(scope => snapshot(scope, {rooms: scope === nameScope ? [live] : []}));
    return page(snapshots, scopes.includes(nameScope) ? namesFor(nameScope) : [],
      {failed: Number(scopes.includes(failedScope)), pending: Number(scopes.includes(pendingScope))});
  }, signal);
  assert.deepEqual(batches, [128, 64, 64, 128, 64, 64, 3]);
  assert.deepEqual(result.snapshots.map(accountKey), accounts.filter(scope => scope !== failedScope && scope !== pendingScope).map(accountKey));
  assert.equal(result.snapshots.filter(row => row.rooms.length === 0).length, 256);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.nicknames, new Map([[`${accountKey(nameScope)}/ocean-anchor:${anchorId}`, nickname]]));
  await assert.rejects(readTodayLiveRooms([a], async () => {
    throw Object.assign(new Error('fixture size limit'), {status: 413});
  }, signal), {status: 413});
});

test('Mac 今日场次桥接拒绝错户、重复户、伪造昵称和不一致覆盖', async t => {
  const good = snapshot(a, {rooms: [live]}), empty = snapshot(b);
  const [name] = namesFor(a);
  const cases = [
    ['错户', page([snapshot(c), empty])],
    ['同户号错企业', page([snapshot({...a, company: b.company}), empty])],
    ['同一户重复', page([good, good])],
    ['待核快照冒充成功', page([snapshot(a, {status: 'unknown'}), empty])],
    ['回执中无归属的主播昵称', page([good, empty], [{...name, anchorId: '9007199254740997'}])],
    ['同主播 ID 错户昵称', page([good, empty], [{...name, ...b}])],
    ['同主播 ID 错企业昵称', page([good, empty], [{...name, company: b.company}])],
    ['重复昵称', page([good, empty], [name, {...name, nickname: '冒用名称'}])],
    ['含隐藏控制符的昵称', page([good, empty], [{...name, nickname: '隐\u200b藏'}])],
    ['统计总量不符', {...page([good, empty]), pending: 1}],
  ];
  for (const [label, reply] of cases) {
    await t.test(label, async () => {
      await assert.rejects(readTodayLiveRooms([a, b], async () => reply, AbortSignal.timeout(8000)), {status: 502});
    });
  }
});

test('Mac 今日场次桥接在回环首读重置后只补读一次，HTTP 鉴权错误直接返回', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'simple-today-live-retry-'));
  const keyFile = join(directory, 'bridge.key');
  let bridge, attempts = 0, dismiss;
  const gateway = createServer((req, res) => {
    attempts++;
    req.resume();
    if (dismiss === 'reset' || dismiss === 'first' && attempts === 1) return req.socket.destroy();
    const status = dismiss === 'forbidden' ? 403 : 200;
    res.writeHead(status, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(status === 200 ? page([snapshot(a)]) : {error: 'fixture authorization'}));
  });
  t.after(async () => {
    try {
      await bridge?.close();
      const drained = gateway.listening && new Promise(resolve => gateway.close(resolve));
      gateway.closeAllConnections();
      await drained;
    } finally { await rm(directory, {recursive: true, force: true}); }
  });
  await writeFile(keyFile, key + '\n', {mode: 0o600});
  await new Promise((resolve, reject) => {
    gateway.once('error', reject);
    gateway.listen(0, '127.0.0.1', resolve);
  });
  bridge = createCollectorBridge({directory, endpoint: `http://127.0.0.1:${gateway.address().port}`, keyFile,
    onFrame: () => assert.fail('今日场次补读不会触发日报')});
  const query = () => bridge.todayLiveRooms([a], AbortSignal.timeout(5000));
  dismiss = 'first';
  assert.deepEqual((await query()).snapshots, [snapshot(a)]);
  assert.equal(attempts, 2);
  dismiss = 'forbidden';
  await assert.rejects(query(), {status: 403});
  assert.equal(attempts, 3);
  dismiss = 'reset';
  await assert.rejects(query(), {code: 'ECONNRESET'});
  assert.equal(attempts, 5);
});

async function http(endpoint, path, options = {}) {
  const response = await fetch(new URL(path, endpoint), {...options, signal: AbortSignal.timeout(8000)});
  return {status: response.status, headers: response.headers, body: await response.json()};
}

function accepted({status, body}, expected = 200) {
  assert.equal(status, expected, JSON.stringify(body));
  return body;
}

async function poll(read, predicate) {
  const deadline = performance.now() + 6000;
  for (;;) {
    const result = await read();
    if (predicate(result)) return result;
    if (performance.now() >= deadline) assert.fail('今日场次未达到预期覆盖 ' + JSON.stringify(result));
    await delay(15);
  }
}

test('看板经真实回环桥接读取未绑定户，合并场次和进度，撤权或断线只返回当前范围', {timeout: 20_000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'simple-today-live-http-'));
  const keyFile = join(directory, 'bridge.key');
  const reads = [], captures = [], bridgeReads = [];
  const warmup = Promise.withResolvers();
  const entered = Promise.withResolvers(), releaseOld = Promise.withResolvers();
  let now = start, app, collector, macAccounts = [a, b, c, d], holdOld = false;
  const remoteAccounts = [a, b, c, d];
  t.after(async () => {
    warmup.resolve();
    releaseOld.resolve();
    try {
      await Promise.allSettled([app?.close(), collector?.close()]);
    } finally { await rm(directory, {recursive: true, force: true}); }
  });
  await writeFile(keyFile, key + '\n', {mode: 0o600});
  const listed = accounts => ({accounts: accounts.map((scope, index) => ({...scope, name: '离线账户 ' + index})), errors: {}});
  const sources = accounts => ({
    async listAccounts() { return listed(accounts()); },
    async checkAccess(scope) { return accounts().some(row => accountKey(row) === accountKey(scope)); },
    async captureApi(scope) { captures.push(['api', accountKey(scope)]); throw new Error('今日场次无需日报采样'); },
    async captureBrowser(scope) { captures.push(['browser', accountKey(scope)]); throw new Error('今日场次无需浏览器'); },
  });
  const readScope = async ({company, accountId}) => {
    const scope = {company, accountId};
    reads.push(accountKey(scope));
    await warmup.promise;
    if (accountId === d.accountId) return {snapshot: snapshot(scope, {observedAt: now, status: 'unknown'}), names: []};
    if (accountId === c.accountId) return {snapshot: snapshot(scope, {observedAt: now}), names: []};
    const room = accountId === a.accountId ? {...live, startedAt: null} : live;
    return {snapshot: snapshot(scope, {observedAt: now, rooms: [room]}), names: accountId === b.accountId ? [{anchorId, nickname}] : []};
  };
  const clock = () => now;
  const openCollector = port => serveCollector({port, directory: join(directory, 'ubuntu'), keyFile,
    sources: sources(() => remoteAccounts), clock, readTodayLiveRooms: readScope,
    todayLiveRoomsOptions: {background: false, minIntervalMs: 1, retryMs: 60_000}});
  collector = await openCollector(0);
  const endpoint = collector.url;
  const collectorPort = Number(new URL(endpoint).port);
  const collectorRequests = [];
  const observe = ({request, response}) => {
    if (request.socket.localPort !== collectorPort || ![collectorTodayPath, collectorCompanyPath].includes(request.url)) return;
    response.once('finish', () => collectorRequests.push([request.url, response.statusCode]));
  };
  subscribe('http.server.request.start', observe);
  t.after(() => unsubscribe('http.server.request.start', observe));
  app = await serveSimple({port: 0, directory: join(directory, 'mac'), clock, sources: sources(() => macAccounts),
    ai: {status: async () => ({connected: false, sharing: false, pending: false, error: null}), close() {}},
    preferences: {read: () => ({}), close() {}}, closedAdPlatform: {},
    bridgeFactory: options => {
      const bridge = createCollectorBridge({...options, endpoint, keyFile, pollMs: 30});
      return {...bridge, async todayLiveRooms(scopes, signal, company) {
        bridgeReads.push({scopes, company});
        const result = await bridge.todayLiveRooms(scopes, signal, company);
        if (holdOld) {
          holdOld = false;
          entered.resolve(result);
          await releaseOld.promise;
        }
        return result;
      }};
    }});
  const today = () => http(app.url, todayPath);
  const state = () => http(app.url, '/api/state?view=center').then(res => accepted(res));
  const bindingClient = randomUUID();
  const collectorToday = (body, {path = collectorCompanyPath, token = key} = {}) => http(endpoint, path, {
    method: 'POST', headers: {Authorization: 'Bearer ' + token, 'X-Collector-Client': bindingClient, 'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  });
  const bindings = () => http(endpoint, '/v1/bindings', {
    headers: {Authorization: 'Bearer ' + key, 'X-Collector-Client': bindingClient},
  }).then(res => accepted(res));
  const startBindings = await bindings();
  const initial = await poll(state, value => !value.directory.loading && value.accounts.length === 4);
  assert.deepEqual(initial.anchors, []);

  for (const headers of [{'Sec-Fetch-Site': 'cross-site'}, {Origin: 'https://external.example'}]) {
    const rejected = await http(app.url, todayPath, {headers});
    assert.match(accepted(rejected, 403).error, /来源|本机/u);
  }
  for (const selection of ['', 'all', 'unknown', 'ORGBRAVO', 'orgalpha&company=orgalpha', 'orgalpha&company=orgbravo']) {
    assert.match(accepted(await http(app.url, companyPath(selection)), 400).error, /company/u);
  }
  for (const input of [{accounts: [a]}, {company: 'all', accounts: []}, {company: a.company, accounts: [a, b]}]) {
    assert.match(accepted(await collectorToday(input), 400).error, /参数|企业/u);
  }
  assert.match(accepted(await collectorToday({company: a.company, accounts: [a]}, {token: '00'.repeat(32)}), 403).error, /未授权/u);
  const unknownAccounts = Array.from({length: 333}, (_, i) => account(i + 10, 'orgalpha'));
  const ungranted = accepted(await collectorToday({company: 'orgalpha', accounts: unknownAccounts}));
  assert.deepEqual(ungranted, page([], [], {failed: unknownAccounts.length}));
  assert.match(accepted(await collectorToday({accounts: unknownAccounts}, {path: collectorTodayPath}), 400).error, /128/u);
  assert.deepEqual(reads, []);
  assert.deepEqual(bridgeReads, []);
  const pending = await today();
  assert.equal(pending.headers.get('cache-control'), 'no-store');
  const first = accepted(pending);
  assert.equal(first.scope, 'authorized');
  assert.equal(Object.hasOwn(first, 'company'), false);
  assert.equal(first.date, '2026-12-09');
  assert.deepEqual(first.coverage, {total: 4, ready: 0, pending: 4, failed: 0});
  assert.deepEqual(first.rooms, []);
  assert.deepEqual(collectorRequests.at(-1), [collectorTodayPath, 200]);

  warmup.resolve();
  const complete = await poll(async () => {
    now += 2501;
    return accepted(await today());
  }, value => value.coverage.pending === 0);
  assert.deepEqual(complete.coverage, {total: 4, ready: 3, pending: 0, failed: 1});
  assert.equal(complete.rooms.length, 1);
  assert.equal(complete.rooms[0].roomId, roomId);
  assert.equal(complete.rooms[0].nickname, nickname);
  assert.equal(complete.rooms[0].startedAt, live.startedAt);
  assert.deepEqual(complete.rooms[0].accounts.map(accountKey).sort(), [a, b].map(accountKey).sort());
  assert.deepEqual(new Set(reads), new Set(remoteAccounts.map(accountKey)));

  const callsBeforeCompanyViews = bridgeReads.length, readsBeforeCompanyViews = reads.length;
  const requestsBeforeCompanyViews = collectorRequests.length;
  const orgbravo = accepted(await http(app.url, companyPath('orgbravo')));
  const orgalpha = accepted(await http(app.url, companyPath('orgalpha')));
  assert.equal(orgbravo.company, 'orgbravo');
  assert.equal(orgalpha.company, 'orgalpha');
  assert.deepEqual(orgbravo.coverage, {total: 2, ready: 2, pending: 0, failed: 0});
  assert.deepEqual(orgalpha.coverage, {total: 2, ready: 1, pending: 0, failed: 1});
  assert.deepEqual(orgbravo.rooms.map(row => [row.roomId, row.nickname, row.startedAt, row.accounts]), [[roomId, null, null, [a]]]);
  assert.deepEqual(orgalpha.rooms.map(row => [row.roomId, row.nickname, row.startedAt, row.accounts]), [[roomId, nickname, live.startedAt, [b]]]);
  assert.deepEqual(accepted(await http(app.url, companyPath('orgbravo'))), orgbravo);
  assert.deepEqual(accepted(await today()), complete);
  assert.deepEqual(bridgeReads.slice(callsBeforeCompanyViews), [
    {scopes: [a, c], company: 'orgbravo'}, {scopes: [b, d], company: 'orgalpha'},
  ]);
  assert.deepEqual(collectorRequests.slice(requestsBeforeCompanyViews), [[collectorCompanyPath, 200], [collectorCompanyPath, 200]]);
  assert.equal(reads.length, readsBeforeCompanyViews);
  assert.equal(startBindings.claimed, false);
  assert.deepEqual(await bindings(), startBindings);
  assert.deepEqual(captures, []);

  holdOld = true;
  now += 2501;
  const staleRequest = today();
  const delivered = await Promise.race([entered.promise, staleRequest.then(() => assert.fail('回执未停在桥接边界'))]);
  assert.ok(delivered.snapshots.some(row => row.accountId === b.accountId));
  macAccounts = [a, c, d];
  try {
    const updated = await http(app.url, '/api/accounts', {method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-CSRF-Token': initial.csrf}, body: '{}'});
    assert.deepEqual(accepted(updated).accounts.map(accountKey), macAccounts.map(accountKey));
  } finally { releaseOld.resolve(); }
  assert.match(accepted(await staleRequest, 409).error, /范围已变化/u);
  const current = accepted(await today());
  assert.deepEqual(current.coverage, {total: 3, ready: 2, pending: 0, failed: 1});
  assert.deepEqual(current.rooms[0].accounts, [a]);
  assert.equal(current.rooms[0].startedAt, null);

  await collector.close();
  now += 2501;
  const disconnected = accepted(await today(), 503);
  assert.match(disconnected.error, /暂时无法读取官方直播场次/u);
  assert.deepEqual(Object.keys(disconnected), ['error']);
  assert.equal((await state()).accounts.length, 3);

  collector = await openCollector(collectorPort);
  const recovered = await poll(async () => {
    now += 2501;
    return accepted(await today());
  }, value => value.coverage.pending === 0);
  assert.deepEqual(recovered.coverage, {total: 3, ready: 2, pending: 0, failed: 1});
  assert.deepEqual(recovered.rooms[0].accounts, [a]);
  assert.equal(recovered.rooms[0].startedAt, null);
  assert.equal((await bindings()).claimed, false);
  assert.deepEqual(captures, []);
});

test('企业授权户按八段轮读，完整保留原列表且各段内部次序稳定', () => {
  for (const count of [0, 7, 8]) {
    const accounts = Array.from({length: count}, (_, i) => account(i, 'orgalpha'));
    const ordered = interleaveCompanyAccounts(Object.freeze(accounts));
    assert.notEqual(ordered, accounts);
    assert.deepEqual(ordered, accounts);
  }

  const uneven = Array.from({length: 19}, (_, i) => account(i, 'orgbravo'));
  assert.deepEqual(interleaveCompanyAccounts(Object.freeze(uneven)),
    [0, 2, 4, 7, 9, 11, 14, 16, 1, 3, 5, 8, 10, 12, 15, 17, 6, 13, 18].map(index => uneven[index]));

  const accounts = Array.from({length: 333}, (_, i) => account(i, 'orgalpha'));
  const ordered = interleaveCompanyAccounts(Object.freeze(accounts));
  assert.deepEqual(ordered.slice(0, 8), [0, 41, 83, 124, 166, 208, 249, 291].map(index => accounts[index]));
  assert.equal(ordered.length, accounts.length);
  assert.deepEqual(new Set(ordered), new Set(accounts));
  for (let segment = 0; segment < 8; segment++) {
    const members = accounts.slice(Math.floor(segment * accounts.length / 8), Math.floor((segment + 1) * accounts.length / 8));
    const present = ordered.filter(scope => members.includes(scope));
    assert.deepEqual(present, members);
  }
});

test('后台独立发现备用户新场，双端重启后首页直接按本企业读出当天场次', {timeout: 15_000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'today-overview-e2e-'));
  const keyFile = join(directory, 'test.key');
  await writeFile(keyFile, key, {mode: 0o600});
  const company = b.company, scopes = [b, d], started = Date.now(), clock = () => start + Date.now() - started;
  const short = {...live, state: 'END', endedAt: start - 5_000};
  const resumed = {...live, roomId: '7710000000000000002', startedAt: null};
  // Independent synthetic platform ledger: both accounts see the first room; only one sees the new room.
  const records = new Map([[b.accountId,[short]], [d.accountId,[short, resumed]]]);
  const reads = new Set(), hints = [];
  const sources = {async listAccounts() { return {accounts:scopes, errors:{}}; }, async checkAccess() { return true; },
    async captureApi() { assert.fail('未绑定广告户不得启动日报'); },
    async captureBrowser() { assert.fail('今日清单不得调用浏览器'); }, close() {}};
  let collector, app, holdRefresh = false;
  const release = Promise.withResolvers();
  t.after(async () => {
    release.resolve();
    try { await Promise.allSettled([app?.close(), collector?.close()]); }
    finally { await rm(directory, {recursive:true,force:true}); }
  });
  const startCollector = () => serveCollector({port: 0, directory: join(directory,'server'), keyFile, sources, clock,
    todayLiveRoomsOptions: {background:true, minIntervalMs:1},
    readTodayLiveRooms: async ({company,accountId}) => {
      if (holdRefresh) await release.promise;
      reads.add(accountId);
      const rooms = records.get(accountId), observedAt = clock();
      return {snapshot:{version:1,company,accountId,observedAt,status:'ok',identities:[{handle, anchorId}], rooms}, names:[]};
    }});
  const startDashboard = () => serveSimple({port:0, directory:join(directory,'mac'), clock, sources,
    ai:{status:async () => ({connected:false,sharing:false,pending:false,error:null}), close() {}},
    preferences:{read:() => ({}),close() {}}, closedAdPlatform:{},
    bridgeFactory: options => {
      const bridge = createCollectorBridge({...options, endpoint:collector.url, keyFile});
      return {...bridge, async todayLiveOverview(accounts, signal, company, priorityAccountIds) {
        hints.push({accounts, priorityAccountIds});
        return bridge.todayLiveOverview(accounts, signal, company, priorityAccountIds);
      }};
    }});
  collector = await startCollector();
  await poll(async () => reads.size, count => count === scopes.length);
  const directoryCache = createPersistentAwemeDirectory({directory: join(directory, 'mac'), clock,
    read: async accounts => ({total: accounts.length, pending: 0, failed: 0, rows: accounts.map(scope =>
      ({...scope, observedAt: clock(), identities: [{handle, nickname: null}]}))})});
  try {
    directoryCache.start(scopes, company);
    await poll(async () => directoryCache.view(scopes, company).companies[company].status, status => status === 'complete');
  } finally { directoryCache.close(); }
  app = await startDashboard();
  await poll(async () => hints.length, count => count > 0);
  assert.deepEqual(hints[0], {accounts: [b], priorityAccountIds: [b.accountId]});
  const first = await poll(async () => accepted(await http(app.url, companyPath(company))), view => view.rooms.length === 2);
  assert.ok(first.authorizationGeneration);
  assert.deepEqual(first.rooms.map(room => [room.roomId,room.state,room.accounts.length]), [
    [short.roomId,'END',2], [resumed.roomId,'LIVING',1]]);
  assert.ok(first.rooms.every(room => room.observedAt >= start));
  const generation = first.authorizationGeneration;
  await app.close();
  await collector.close();
  holdRefresh = true;
  collector = await startCollector();
  app = await startDashboard();
  const restored = await poll(async () => accepted(await http(app.url, companyPath(company))), view => !view.directoryPending);
  assert.notEqual(restored.authorizationGeneration, generation);
  assert.deepEqual(restored.rooms, first.rooms);
  assert.deepEqual(accepted(await http(app.url, companyPath(a.company))).rooms, []);
  const timings = [];
  for (let i = 0; i < 24; i++) {
    const at = performance.now();
    const view = accepted(await http(app.url, companyPath(company)));
    assert.equal(view.rooms.length, 2);
    timings.push(performance.now()-at);
  }
  timings.sort((a,b)=>a-b);
  t.diagnostic('两户独立平台夹具，24 次本机热 HTTP 已知场次 P95 ' + timings[Math.ceil(0.95*timings.length)-1].toFixed(2) + ' ms');
});

test('333 个授权户的历史读数在新一轮官方采集前可独立显示 51 场', {timeout: 20_000}, async t => {
  const company = 'orgalpha';
  const accounts = Array.from({length: 333}, (_, i) => account(i, company));
  const directory = await mkdtemp(join(tmpdir(), 'today-company-scale-'));
  const serverDirectory = join(directory, 'collector'), keyFile = join(directory, 'bridge.key');
  const rooms = Array.from({length: 51}, (_, i) => ({...live, state: 'END', endedAt: start - 1000,
    handle: 'offline_host_' + i, anchorId: String(BigInt(anchorId) + BigInt(i)),
    roomId: String(BigInt(roomId) + BigInt(i))}));
  let now = start, collector, app, overviewReads = 0;
  const resume = Promise.withResolvers();
  t.after(async () => {
    resume.resolve();
    try { await Promise.allSettled([app?.close(), collector?.close()]); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  await writeFile(keyFile, key, {mode: 0o600});
  const store = openTodayLiveRoomStore(serverDirectory);
  try {
    for (const [index, scope] of accounts.entries()) {
      const room = rooms[index % rooms.length], {handle, anchorId} = room;
      assert.ok(store.save({snapshot: {...snapshot(scope, {rooms: [room]}), identities: [{handle, anchorId}]}},
        {now: start, startedAt: start}));
    }
  } finally { store.close(); }
  const sources = {async listAccounts() { return {accounts, errors: {}}; }, async checkAccess() { return true; },
    async captureApi() { assert.fail('场次查看不触发日报'); },
    async captureBrowser() { assert.fail('场次查看不触发浏览器'); }, close() {}};
  const clock = () => now;
  collector = await serveCollector({directory: serverDirectory, port: 0, keyFile, sources, clock,
    todayLiveRoomsOptions: {background: true}, readTodayLiveRooms: async scope => {
      await resume.promise;
      return {snapshot: snapshot(scope, {observedAt: clock()})};
    }});
  app = await serveSimple({port: 0, directory: join(directory, 'mac'), sources, clock, closedAdPlatform: {},
    ai: {status: async () => ({connected: false}), close() {}}, preferences: {read: () => ({}), close() {}},
    bridgeFactory: options => {
      const bridge = createCollectorBridge({...options, endpoint: collector.url, keyFile});
      return {...bridge, todayLiveOverview(...args) { overviewReads++; return bridge.todayLiveOverview(...args); }};
    }});
  async function load() {
    const at = performance.now();
    const view = accepted(await http(app.url, companyPath(company)));
    const elapsed = performance.now() - at;
    assert.equal(view.coverage.ready, accounts.length);
    assert.equal(view.rooms.length, rooms.length);
    assert.equal(view.rooms.reduce((total, room) => total + room.accounts.length, 0), accounts.length);
    return elapsed;
  }
  const first = await load(), timings = [];
  for (let i = 0; i < 24; i++) {
    now += 3000; // Expire the Mac's 2.5-second view before reading the collector again.
    timings.push(await load());
  }
  assert.equal(overviewReads, 25);
  timings.sort((a, b) => a - b);
  t.diagnostic('333 户、51 场本机 HTTP 首次 ' + first.toFixed(1) + ' ms，24 次过缓存窗口 P95 ' +
    timings[Math.ceil(0.95 * timings.length) - 1].toFixed(1) + ' ms');
});

const bindingPath = '/api/today-live-room-binding';
const today = '2026-12-09';
const unassociated = account(5, 'orgalpha');
const handleRoom = {...live, nickname};
const numericRoom = {...live, roomId: String(BigInt(roomId) + 1n), anchorId: String(BigInt(anchorId) + 1n),
  handle: null, nickname: '离线数字身份主播', state: 'END', endedAt: start - 1_000};

async function bindingFixture(t, {associatedRooms = new Map([[b.accountId, handleRoom], [d.accountId, handleRoom],
  [unassociated.accountId, numericRoom]]), known = [a, b, d, unassociated], directoryIdentities = new Map(), beforeOverview,
  beforeDirectory, transformOverview, online} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'simple-today-live-binding-'));
  const accountName = scope => '离线账户 ' + scope.accountId;
  let catalog = known, errors = {}, app, monitored = [], now = start;
  t.after(async () => {
    try { await app?.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  const sources = {
    async listAccounts() {
      await beforeDirectory?.();
      return {accounts: catalog.map(scope => ({...scope, name: accountName(scope)})), errors};
    },
    async checkAccess(scope) { return catalog.some(row => accountKey(row) === accountKey(scope)); },
    async captureApi() { return null; },
    async captureBrowser() { return null; },
    close() {},
  };
  app = await serveSimple({port: 0, directory, clock: () => now, sources, closedAdPlatform: {},
    ...(online && {localSession: true, online}),
    ai: {status: async () => ({connected: false}), close() {}}, preferences: {read: () => ({}), close() {}},
    bridgeFactory: () => ({
      setAccounts(accounts) { monitored = accounts; }, state: () => ({mode: 'remote'}), close() {},
      async todayLiveRooms() { assert.fail('场次绑定夹具使用分企概览'); },
      async awemeDirectory(scopes) {
        return {total: scopes.length, pending: 0, failed: 0, rows: scopes.map(scope => ({...scope, observedAt: now,
          identities: directoryIdentities.get(accountKey(scope)) ?? []}))};
      },
      async todayLiveOverview(scopes, _signal, company) {
        await beforeOverview?.(company);
        const reply = {company, date: today, authorizationGeneration: 'binding-fixture-overview',
          accounts: scopes.map(({accountId}) => ({accountId, status: 'ready', observedAt: start})),
          sources: scopes.flatMap(({accountId}) => {
            const room = associatedRooms.get(accountId);
            return room ? [{...room, accountId, observedAt: start, firstActivityAt: room.startedAt,
              lastActiveAt: room.state === 'LIVING' ? start : null}] : [];
          })};
        return transformOverview ? transformOverview(reply, now) : reply;
      },
    })});
  let localHeaders;
  if (online) {
    const launch = new URL(app.url);
    const token = new URLSearchParams(launch.hash.slice(1)).get('open');
    assert.ok(token);
    const opened = accepted(await http(app.url, '/open', {method: 'POST',
      headers: {Origin: launch.origin, 'Content-Type': 'application/json'}, body: JSON.stringify({token})}));
    localHeaders = {'X-AI-Ocean-Local': opened.token};
  }
  const request = (path, {headers, ...options} = {}) => http(app.url, path, {...options, headers: {...localHeaders, ...headers}});
  const rawState = () => request('/api/state?view=center');
  const state = async () => accepted(await rawState());
  const {csrf} = await poll(state, value => !value.directory.loading && value.accounts.length === known.length);
  const post = (path, input, {token = csrf, headers} = {}) => request(`/api/${path}`, {method: 'POST',
    headers: {'Content-Type': 'application/json', ...(token !== null && {'X-CSRF-Token': token}), ...headers},
    body: JSON.stringify(input)});
  const rawList = company => request(company ? companyPath(company) : todayPath);
  const list = async company => accepted(await rawList(company));
  return {post, state, rawState, accountName, list, rawList,
    get monitored() { return monitored; },
    get now() { return now; },
    advance(milliseconds) { now += milliseconds; },
    async awemeDirectory() { return accepted(await request('/api/aweme-directory')); },
    async context(room = handleRoom) {
      const {rooms, company, date, authorizationGeneration} = await list(b.company);
      const official = rooms.find(item => item.roomId === room.roomId);
      assert.ok(official, '分企场次应保留完整房间 ID');
      assert.ok(authorizationGeneration);
      return {company, roomId: official.roomId, date, generation: authorizationGeneration,
        anchorId: official.anchorId, handle: official.handle};
    },
    read({company, roomId, date, generation}, headers) {
      const query = new URLSearchParams({company, roomId, date, ...(generation !== undefined && {generation})});
      return request(`${bindingPath}?${query}`, {headers});
    },
    async setDirectory(scopes, issues = {}) {
      catalog = scopes;
      errors = issues;
      return accepted(await post('accounts', {}));
    },
  };
}

function bindingChoices(detail) {
  return Object.fromEntries(detail.accounts.map(row => [accountKey(row), [row.selected, row.selectable]]));
}

function refused(receipt, message) {
  assert.ok(receipt.status >= 400 && receipt.status < 500, JSON.stringify(receipt.body));
  assert.match(receipt.body.error, message);
}

test('企业概览逐户统计 333 户，已拒绝和待核户计入失败', {timeout: 15_000}, async t => {
  const known = Array.from({length: 333}, (_, index) => account(index, b.company));
  const [verified, denied, unverified, awaiting] = known;
  const associatedRooms = new Map([[verified.accountId, handleRoom], [denied.accountId, handleRoom],
    [unverified.accountId, numericRoom]]);
  const statuses = new Map([[denied.accountId, 'denied'], [unverified.accountId, 'unverified'], [awaiting.accountId, 'pending']]);
  const f = await bindingFixture(t, {known, associatedRooms, transformOverview(reply) {
    return {...reply, accounts: reply.accounts.map(row => statuses.has(row.accountId) ?
      {accountId: row.accountId, status: statuses.get(row.accountId), observedAt: null} : row),
    sources: reply.sources.filter(row => !statuses.has(row.accountId))};
  }});
  const view = await f.list(b.company);
  assert.equal(view.authorizationUncertain, true);
  assert.deepEqual(view.authorizationCoverage, {denied: 1, unverified: 1});
  assert.deepEqual(view.coverage, {total: 333, ready: 330, pending: 1, failed: 2});
  assert.equal(view.checkedToday, 330);
  assert.deepEqual(view.rooms.map(room => [room.roomId, room.accounts]), [[roomId, [verified]]]);
  assert.equal(view.authorizationGeneration, (await f.state()).directory.todayRoomGenerations[b.company]);

  statuses.set(unverified.accountId, 'pending');
  f.advance(2501);
  const deniedOnly = await f.list(b.company);
  assert.equal(deniedOnly.authorizationUncertain, true);
  assert.deepEqual(deniedOnly.authorizationCoverage, {denied: 1, unverified: 0});
  assert.deepEqual(deniedOnly.coverage, {total: 333, ready: 330, pending: 2, failed: 1});
  statuses.set(denied.accountId, 'pending');
  f.advance(2501);
  const authenticated = await f.list(b.company);
  assert.equal(authenticated.authorizationUncertain, false);
  assert.deepEqual(authenticated.authorizationCoverage, {denied: 0, unverified: 0});
  assert.deepEqual(authenticated.coverage, {total: 333, ready: 330, pending: 3, failed: 0});
});

test('相同上游代次的逐户资格与证据下限变化会更新中台企业代次', {timeout: 15_000}, async t => {
  let status = 'ready', floor = null;
  const f = await bindingFixture(t, {known: [a, b, d], transformOverview(reply, now) {
    if (reply.company !== b.company) return reply;
    const eligible = status === 'ready';
    const accounts = reply.accounts.map(row => {
      if (row.accountId !== b.accountId) return row;
      if (!eligible) return {accountId: row.accountId, status, observedAt: null};
      return {...row, observedAt: now, ...(floor === null ? {} : {authorizedSince: floor})};
    });
    return {...reply, accounts,
    sources: reply.sources.filter(row => row.accountId !== b.accountId || eligible && floor === null)};
  }});
  const other = await f.list(a.company);
  const context = await f.context();
  async function verify(view, {previous, uncertain, accounts}) {
    const state = await f.state();
    assert.equal(view.authorizationGeneration, state.directory.todayRoomGenerations[b.company]);
    assert.equal(other.authorizationGeneration, state.directory.todayRoomGenerations[a.company]);
    assert.equal(view.authorizationUncertain, uncertain);
    assert.deepEqual(view.rooms[0]?.accounts, accounts);
    if (previous) assert.notEqual(view.authorizationGeneration, previous);
    return view.authorizationGeneration;
  }
  let generation = await verify(await f.list(b.company), {uncertain: false, accounts: [b, d]});
  assert.equal(generation, context.generation);
  status = 'unverified';
  f.advance(2501);
  generation = await verify(await f.list(b.company), {previous: generation, uncertain: true, accounts: [d]});
  refused(await f.read(context), /范围|授权|刷新|读取/u);

  status = 'ready';
  f.advance(2501);
  generation = await verify(await f.list(b.company), {previous: generation, uncertain: false, accounts: [b, d]});
  const restored = await f.context();
  floor = start + 5003;
  f.advance(2501);
  const raised = await f.list(b.company);
  const newGeneration = await verify(raised, {previous: generation, uncertain: false, accounts: [d]});
  assert.deepEqual(raised.coverage, {total: 2, ready: 2, pending: 0, failed: 0});
  assert.equal((await f.list(b.company)).authorizationGeneration, newGeneration);
  refused(await f.read(restored), /范围|授权|刷新|读取/u);
});

test('授权目录更新中只有五秒内的本企干净凭据可用，绑定仍须等当前授权', {timeout: 20_000}, async t => {
  let directoryHold, uncertain = false;
  const f = await bindingFixture(t, {known: [a, b, d], beforeDirectory: () => directoryHold,
    transformOverview(reply) {
      if (!uncertain || reply.company !== b.company) return reply;
      return {...reply, accounts: reply.accounts.map(row => row.accountId === b.accountId ?
        {accountId: row.accountId, status: 'unverified', observedAt: null} : row),
      sources: reply.sources.filter(row => row.accountId !== b.accountId)};
    }});
  async function withPendingDirectory(next, check) {
    const release = Promise.withResolvers();
    directoryHold = release.promise;
    const refresh = f.setDirectory(next);
    try {
      await poll(f.state, view => view.directory.loading);
      return await check();
    } finally {
      directoryHold = undefined;
      release.resolve();
      await refresh;
    }
  }
  async function verifyPending({generation, isUncertain, date = today}) {
    const pending = await f.list(b.company);
    assert.equal(pending.date, date);
    assert.equal(pending.directoryPending, true);
    assert.equal(pending.authorizationUncertain, isUncertain);
    assert.equal(pending.authorizationGeneration, generation);
    assert.equal(Object.hasOwn(pending, 'authorizationCoverage'), false);
    assert.deepEqual(pending.rooms, []);
    assert.equal(pending.observedAt, null);
    if (generation) assert.equal(generation, (await f.state()).directory.todayRoomGenerations[b.company]);
  }

  const context = await f.context();
  f.advance(4999);
  await withPendingDirectory([a, b, d], async () => {
    const save = {requestId: randomUUID(), name: '授权待核时禁止绑定', accounts: [b], todayRoom: context};
    const [detail, write] = await Promise.all([f.read(context), f.post('anchor', save),
      verifyPending({generation: context.generation, isUncertain: false})]);
    refused(detail, /范围|授权|刷新|读取/u);
    refused(write, /范围|授权|刷新|读取/u);
    assert.deepEqual((await f.state()).anchors, []);
    const other = await f.list(a.company);
    assert.partialDeepStrictEqual(other, {directoryPending: true, authorizationUncertain: true, rooms: []});
    assert.equal(other.authorizationGeneration, undefined);
    f.advance(2);
    await verifyPending({isUncertain: true});
  });

  uncertain = true;
  const unverifiedView = await f.list(b.company);
  assert.equal(unverifiedView.authorizationUncertain, true);
  assert.deepEqual(unverifiedView.rooms[0]?.accounts, [d]);
  await withPendingDirectory([a, b, d], () => verifyPending({isUncertain: true}));

  uncertain = false;
  f.advance(2501);
  const restored = await f.context();
  assert.notEqual(restored.generation, unverifiedView.authorizationGeneration);
  await f.setDirectory([a, b]);
  assert.notEqual((await f.state()).directory.todayRoomGenerations[b.company], restored.generation);
  await withPendingDirectory([a, b], () => verifyPending({isUncertain: true}));
  assert.deepEqual((await f.list(b.company)).rooms[0]?.accounts, [b]);

  const midnight = Date.parse('2026-12-10T00:00:00+08:00');
  f.advance(midnight - f.now - 1000);
  const beforeMidnight = await f.context();
  await withPendingDirectory([a, b], async () => {
    await verifyPending({generation: beforeMidnight.generation, isUncertain: false});
    f.advance(1000);
    await verifyPending({isUncertain: true, date: '2026-12-10'});
  });
});

async function pendingOverviewRace(t, elapsed, authorizationUncertain) {
  let heldOverview, overviewEntered, heldDirectory;
  const f = await bindingFixture(t, {known: [a, b], beforeDirectory: () => heldDirectory?.promise,
    async beforeOverview(company) {
      if (company !== b.company || !heldOverview) return;
      overviewEntered.resolve();
      await heldOverview.promise;
    }});
  const previous = await f.context();
  f.advance(elapsed);
  heldOverview = Promise.withResolvers();
  overviewEntered = Promise.withResolvers();
  const reading = f.rawList(b.company);
  let refresh;
  try {
    await Promise.race([overviewEntered.promise, reading.then(() => assert.fail('场次回执未进入等待'))]);
    heldDirectory = Promise.withResolvers();
    refresh = f.setDirectory([a, b]);
    await poll(f.state, value => value.directory.loading);
    const detail = f.read(previous);
    const save = f.post('anchor', {requestId: randomUUID(), name: '目录未完成时不绑定', accounts: [b], todayRoom: previous});
    heldOverview.resolve();
    const pending = accepted(await reading);
    assert.partialDeepStrictEqual(pending, {company: b.company, date: today, directoryPending: true,
      authorizationUncertain, rooms: [], observedAt: null});
    assert.equal(pending.authorizationGeneration, authorizationUncertain ? undefined : previous.generation);
    accepted(await detail, 409);
    accepted(await save, 409);
    const state = await f.state();
    assert.equal(state.directory.loading, true);
    assert.equal(state.directory.todayRoomGenerations[b.company], previous.generation);
    assert.deepEqual(state.anchors, []);
  } finally {
    heldOverview.resolve();
    heldDirectory?.resolve();
    await Promise.allSettled([reading, refresh]);
  }
  const current = await f.list(b.company);
  assert.equal(current.directoryPending, undefined);
  assert.equal(current.authorizationGeneration, previous.generation);
  assert.deepEqual(current.rooms.map(room => room.roomId), [roomId]);
}

test('干净场次请求在途中遇到目录核实时允许短时展示，绑定读写仍拒绝', {timeout: 15_000},
  t => pendingOverviewRace(t, 2501, false));

test('干净场次请求在途中遇到目录核实且旧证明过期时只返回授权待核', {timeout: 15_000},
  t => pendingOverviewRace(t, 5001, true));

test('目录核实期间收到撤权回执，清除五秒内的旧场次授权证明', {timeout: 15_000}, async t => {
  const overviewEntered = Promise.withResolvers(), releaseOverview = Promise.withResolvers();
  const directoryEntered = Promise.withResolvers(), releaseDirectory = Promise.withResolvers();
  let readingRevocation = false, refreshingDirectory = false;
  const f = await bindingFixture(t, {known: [b], async beforeDirectory() {
    if (!refreshingDirectory) return;
    directoryEntered.resolve();
    await releaseDirectory.promise;
  }, async beforeOverview() {
    if (!readingRevocation) return;
    overviewEntered.resolve();
    await releaseOverview.promise;
  }, transformOverview(reply) {
    if (!readingRevocation) return reply;
    return {...reply, accounts: [{accountId: b.accountId, status: 'denied', observedAt: null}], sources: []};
  }});
  const previous = await f.context();
  f.advance(2501);
  readingRevocation = true;
  const reading = f.rawList(b.company);
  let refresh;
  try {
    await Promise.race([overviewEntered.promise, reading.then(() => assert.fail('撤权回执未开始读取'))]);
    refreshingDirectory = true;
    refresh = f.setDirectory([b]);
    await directoryEntered.promise;
    releaseOverview.resolve();
    accepted(await reading, 409);
    const pending = await f.list(b.company);
    assert.partialDeepStrictEqual(pending, {directoryPending: true, authorizationUncertain: true, rooms: []});
    assert.equal(pending.authorizationGeneration, undefined);
  } finally {
    releaseOverview.resolve();
    releaseDirectory.resolve();
    await Promise.all([reading, refresh]);
  }
  const current = await f.list(b.company);
  assert.notEqual(current.authorizationGeneration, previous.generation);
  assert.deepEqual(current.authorizationCoverage, {denied: 1, unverified: 0});
  assert.deepEqual(current.rooms, []);
});

test('企业概览保留可识别 HTTP 错误状态并清理上游错误细节', {timeout: 15_000}, async t => {
  const privateDetail = '内部夹具 https://internal.invalid Authorization: Bearer fake-fixture';
  const failures = [401, 403, 409, 429, 413, 502, 504, 418].map(status =>
    [Object.assign(new Error(privateDetail), {status}), status === 418 ? 503 : status]);
  failures.push([Object.assign(new Error(privateDetail), {status: 502, authorizationUncertain: true}), 409]);
  failures.push([new DOMException(privateDetail, 'TimeoutError'), 504], [new Error(privateDetail), 503]);
  let upstream;
  const f = await bindingFixture(t, {known: [b], beforeOverview() { if (upstream) throw upstream; }});
  for (const [error, expected] of failures) {
    upstream = error;
    const value = accepted(await f.rawList(b.company), expected);
    assert.equal(typeof value.error, 'string');
    assert.ok(value.error.length > 0);
    assert.doesNotMatch(JSON.stringify(value), /internal\.invalid|fake-fixture|内部夹具/u);
    assert.equal(Object.hasOwn(value, 'rooms'), false);
  }
  upstream = undefined;
  const recovered = await f.list(b.company);
  assert.equal(recovered.authorizationUncertain, false);
  assert.equal(recovered.rooms[0]?.roomId, roomId);
});

test('单机设备授权待核时场次清单与关联详情均不返回数据，其他只读入口仍可用', {timeout: 15_000}, async t => {
  let connected = false, hold, reads = 0;
  const entered = new Map([a, b].map(({company}) => [company, Promise.withResolvers()]));
  const f = await bindingFixture(t, {known: [a, b], online: () => connected, async beforeOverview(company) {
    reads++;
    if (!hold) return;
    entered.get(company).resolve();
    await hold.promise;
  }});
  function denied(receipt) {
    const value = accepted(receipt, 403);
    assert.equal(receipt.headers.get('X-AI-Ocean-Online'), '0');
    assert.deepEqual(Object.keys(value), ['error']);
    assert.match(value.error, /设备授权.*待核/u);
  }
  async function verifyLocalReads() {
    const state = await f.rawState();
    assert.equal(state.headers.get('X-AI-Ocean-Online'), '0');
    assert.equal(accepted(state).accounts.length, 2);
    assert.equal((await f.awemeDirectory()).companies[b.company].total, 1);
  }

  const reference = {company: b.company, roomId, date: today};
  for (const receipt of await Promise.all([f.rawList(b.company), f.rawList(), f.read(reference)])) denied(receipt);
  assert.equal(reads, 0);
  await verifyLocalReads();

  connected = true;
  const context = await f.context();
  const details = await f.read(context);
  assert.equal(details.headers.get('X-AI-Ocean-Online'), '1');
  assert.deepEqual(bindingChoices(accepted(details)), {[accountKey(b)]: [false, true]});
  f.advance(5001);
  hold = Promise.withResolvers();
  const overview = f.rawList(b.company), binding = f.read(context);
  try {
    await Promise.race([
      Promise.all([...entered.values()].map(gate => gate.promise)),
      Promise.race([overview, binding]).then(() => assert.fail('场次请求未停在采集器回执前')),
    ]);
    connected = false;
  } finally { hold.resolve(); }
  for (const receipt of await Promise.all([overview, binding])) denied(receipt);
  await verifyLocalReads();

  connected = true;
  assert.equal((await f.list(b.company)).rooms[0]?.roomId, roomId);
  assert.equal(accepted(await f.read(context)).roomId, roomId);
});

test('今日场次绑定走真实 HTTP 和临时账本，新增重试、改名改户和在播换户', {timeout: 15_000}, async t => {
  const f = await bindingFixture(t);
  const context = await f.context();
  const first = accepted(await f.read(context));
  assert.partialDeepStrictEqual(first, {company: b.company, roomId, date: today, handle, anchorId, nickname,
    anchor: null});
  assert.equal(typeof first.incomplete, 'boolean');
  assert.deepEqual(bindingChoices(first), {[accountKey(b)]: [false, true], [accountKey(d)]: [false, true]});
  assert.equal(first.accounts.find(row => row.accountId === b.accountId).name, f.accountName(b));

  const create = {requestId: randomUUID(), name: '场次新增主播', accounts: [b], todayRoom: context};
  const [saved, retried] = (await Promise.all([f.post('anchor', create), f.post('anchor', create)])).map(item => accepted(item));
  assert.equal(saved.anchors.length, 1);
  assert.equal(retried.anchors.length, 1);
  const [created] = saved.anchors;
  const {id, revision} = created;
  assert.equal(created.platformAnchorId, `aweme:${handle}`);
  assert.deepEqual(retried.anchors.map(item => [item.id, item.revision]), [[id, revision]]);
  const latest = accepted(await f.read(context));
  assert.deepEqual(latest.anchor, {id, name: create.name, revision, activeSession: false});
  assert.equal(latest.roomId, roomId);
  assert.deepEqual(bindingChoices(latest), {[accountKey(b)]: [true, true], [accountKey(d)]: [false, true]});
  refused(await f.post('anchor', {...create, name: '重复请求改名'}), /请求|资料|刷新|主播/u);
  assert.deepEqual(accepted(await f.read(context)), latest);

  const edit = {id, revision, name: '场次改名主播', accounts: [d], todayRoom: context};
  const [updated] = accepted(await f.post('anchor', edit)).anchors;
  assert.equal(updated.id, id);
  assert.ok(updated.revision > revision);
  assert.deepEqual(updated.accounts, [d]);
  assert.equal(updated.platformAnchorId, created.platformAnchorId);
  const edited = accepted(await f.read(context));
  assert.deepEqual(edited.anchor, {id, name: edit.name, revision: updated.revision, activeSession: false});
  assert.deepEqual(bindingChoices(edited), {[accountKey(b)]: [false, true], [accountKey(d)]: [true, true]});

  const [started] = accepted(await f.post('start', {id, revision: updated.revision})).anchors;
  const sessionId = started.activeSession?.id;
  assert.ok(sessionId);
  const active = accepted(await f.read(context));
  assert.equal(active.anchor.activeSession, true);
  const liveEdit = {id, revision: active.anchor.revision, name: '本场继续监控', accounts: [b]};
  const locked = await f.post('anchor', liveEdit);
  assert.match(accepted(locked, 409).error, /在播|直播|场次|下播/u);
  assert.deepEqual(accepted(await f.read(context)), active);
  assert.deepEqual(f.monitored, [d]);

  f.advance(1_000);
  const [changed] = accepted(await f.post('anchor', {...liveEdit, todayRoom: context})).anchors;
  assert.equal(changed.activeSession?.id, sessionId);
  assert.equal(changed.activeSession.startedAt, started.activeSession.startedAt);
  assert.deepEqual(changed.accounts, [b]);
  assert.deepEqual(changed.readings.map(accountKey), [accountKey(b)]);
  assert.deepEqual(f.monitored, [b]);
  const reread = accepted(await f.read(context));
  assert.deepEqual(reread.anchor, {id, name: liveEdit.name, revision: changed.revision, activeSession: true});
  assert.deepEqual(bindingChoices(reread), {[accountKey(b)]: [true, true], [accountKey(d)]: [false, true]});
});

test('今日场次绑定拒绝外部来源、无 CSRF、非关联或已撤权账户及过时详情，错误不落账', {timeout: 15_000}, async t => {
  const f = await bindingFixture(t);
  const context = await f.context();
  const create = {requestId: randomUUID(), name: '授权校验主播', accounts: [b], todayRoom: context};
  for (const headers of [{'Sec-Fetch-Site': 'cross-site'}, {Origin: 'https://external.example'}]) {
    accepted(await f.read(context, headers), 403);
  }
  for (const settings of [{token: null}, {token: 'invalid'}, {headers: {Origin: 'https://external.example'}}]) {
    accepted(await f.post('anchor', create, settings), 403);
  }
  assert.deepEqual((await f.state()).anchors, []);

  const [{id, revision}] = accepted(await f.post('anchor', create)).anchors;
  const before = accepted(await f.read(context));
  const edit = {id, revision, name: '原名应保持', accounts: [b, d], todayRoom: context};
  refused(await f.post('anchor', {...edit, accounts: [b, unassociated]}), /关联|范围|可选|授权|广告户/u);
  accepted(await f.post('anchor', {...edit, todayRoom: {...context, handle: 'forged_handle'}}), 409);
  refused(await f.read({...context, date: '2026-12-08'}), /日期|读取|刷新/u);
  refused(await f.post('anchor', {...edit, todayRoom: {...context, roomId: Number(context.roomId)}}), /房间|场次|参数|ID/u);
  assert.deepEqual(accepted(await f.read(context)), before);

  await f.setDirectory([a, b, unassociated]);
  const fresh = await f.context();
  assert.notEqual(fresh.generation, context.generation);
  refused(await f.read(context), /读取|重读|刷新|授权|范围/u);
  refused(await f.post('anchor', edit), /读取|重读|刷新|授权|范围/u);
  const withoutGeneration = {...fresh, generation: undefined};
  refused(await f.post('anchor', {...edit, todayRoom: withoutGeneration}), /关联|范围|可选|授权|广告户/u);
  const after = accepted(await f.read(withoutGeneration));
  assert.deepEqual(after.anchor, before.anchor);
  assert.deepEqual(bindingChoices(after), {[accountKey(b)]: [true, true]});
});

test('今日场次详情区分相邻长 ID，数字身份保留，部分目录呈现历史绑定和占用原因', {timeout: 15_000}, async t => {
  const f = await bindingFixture(t);
  assert.equal(Number(roomId), Number(numericRoom.roomId));
  const context = await f.context(numericRoom);
  const initial = accepted(await f.read(context));
  assert.partialDeepStrictEqual(initial, {roomId: numericRoom.roomId, anchorId: numericRoom.anchorId, handle: null, anchor: null});
  const numeric = {name: numericRoom.nickname, accounts: [unassociated], requestId: randomUUID(), todayRoom: context};
  const [created] = accepted(await f.post('anchor', numeric)).anchors;
  assert.equal(created.platformAnchorId, `ocean-anchor:${numericRoom.anchorId}`);
  assert.equal(accepted(await f.read(context)).anchor.id, created.id);

  const previous = accepted(await f.post('anchor', {name: '原有数字身份主播', accounts: [a],
    platformAnchorId: `ocean-anchor:${anchorId}`})).anchors.find(row => row.name === '原有数字身份主播');
  accepted(await f.post('anchor', {name: '广告户占用主播', accounts: [d]}));
  await f.setDirectory([b, d, unassociated], {orgalpha: '本轮企业目录部分待核'});
  assert.partialDeepStrictEqual(await f.list(b.company), {directoryIncomplete: true, authorizationUncertain: true});
  const partialContext = await f.context();
  const partial = accepted(await f.read(partialContext));
  assert.equal(partial.incomplete, true);
  assert.deepEqual(partial.anchor, {id: previous.id, name: previous.name, revision: previous.revision, activeSession: false});
  const choices = bindingChoices(partial);
  assert.deepEqual(Object.keys(choices).sort(), [a, b, d].map(accountKey).sort());
  assert.equal(choices[accountKey(a)][0], true);
  assert.deepEqual(choices[accountKey(b)], [false, true]);
  assert.deepEqual(choices[accountKey(d)], [false, false]);
  assert.match(partial.accounts.find(row => row.accountId === d.accountId).reason, /占用|已绑定/u);

  const update = {id: previous.id, revision: partial.anchor.revision, name: '部分目录改名', accounts: [a, b], todayRoom: partialContext};
  refused(await f.post('anchor', {...update, accounts: [a, b, d]}), /占用|绑定|可选|关联/u);
  assert.deepEqual(accepted(await f.read(partialContext)), partial);
  const updated = accepted(await f.post('anchor', update)).anchors.find(row => row.id === previous.id);
  assert.deepEqual(updated.accounts, [a, b]);
  assert.equal(updated.platformAnchorId, previous.platformAnchorId);
  assert.partialDeepStrictEqual(accepted(await f.read(partialContext)).anchor, {id: previous.id, name: update.name});
});

test('同一官方场次的抖音号与数字身份若指向不同中台主播，详情和写入均返回 409', {timeout: 15_000}, async t => {
  const f = await bindingFixture(t);
  const context = await f.context();
  accepted(await f.post('anchor', {name: '已绑定抖音号', accounts: [b], platformAnchorId: `aweme:${handle}`}));
  accepted(await f.post('anchor', {name: '已绑定数字身份', accounts: [d], platformAnchorId: `ocean-anchor:${anchorId}`}));
  const roster = async () => (await f.state()).anchors.map(({id, name, revision, accounts, platformAnchorId}) =>
    ({id, name, revision, accounts, platformAnchorId}));
  const before = await roster();
  assert.equal(before.length, 2);
  accepted(await f.read(context), 409);
  for (const {id, revision, accounts} of before) {
    accepted(await f.post('anchor', {id, revision, name: '不应写入的改名', accounts, todayRoom: context}), 409);
  }
  assert.deepEqual(await roster(), before);
});

test('首场只返回数字身份时，从同日起播的另一场核实抖音号并编辑原主播', {timeout: 15_000}, async t => {
  const earlier = {...handleRoom, roomId: String(BigInt(roomId) + 2n), handle: null, state: 'END',
    startedAt: start - 120_000, endedAt: start - 63_000};
  const f = await bindingFixture(t, {associatedRooms: new Map([[b.accountId, earlier], [d.accountId, handleRoom]])});
  const [previous] = accepted(await f.post('anchor', {name: '已有同日主播', accounts: [d],
    platformAnchorId: `aweme:${handle}`})).anchors;
  const context = await f.context(earlier);
  const detail = accepted(await f.read(context));
  assert.equal(detail.roomId, earlier.roomId);
  assert.equal(detail.anchorId, earlier.anchorId);
  assert.deepEqual(detail.anchor, {id: previous.id, name: previous.name, revision: previous.revision, activeSession: false});
  assert.deepEqual(bindingChoices(detail), {[accountKey(b)]: [false, true], [accountKey(d)]: [true, true]});

  const edit = {id: detail.anchor.id, revision: detail.anchor.revision, name: '从前一场编辑的原主播', accounts: [b, d],
    todayRoom: {...context, anchorId: detail.anchorId, handle: detail.handle}};
  const result = accepted(await f.post('anchor', edit));
  assert.equal(result.anchors.length, 1);
  const [saved] = result.anchors;
  assert.equal(saved.id, previous.id);
  assert.equal(saved.platformAnchorId, previous.platformAnchorId);
  assert.deepEqual(saved.accounts.map(accountKey).sort(), [b, d].map(accountKey).sort());
  const after = accepted(await f.read(context));
  assert.partialDeepStrictEqual(after.anchor, {id: previous.id, name: edit.name});
  assert.deepEqual(bindingChoices(after), {[accountKey(b)]: [true, true], [accountKey(d)]: [true, true]});
});

test('跨企业官方场次补齐目录未读的可选监控户，场次列表仍按企业展示', {timeout: 15_000}, async t => {
  const otherRoom = {...handleRoom, roomId: String(BigInt(roomId) + 3n), state: 'END',
    startedAt: start - 120_000, endedAt: start - 61_000};
  const f = await bindingFixture(t, {associatedRooms: new Map([[b.accountId, handleRoom], [a.accountId, otherRoom]])});
  const directory = await f.awemeDirectory();
  assert.equal(directory.companies[a.company].total, 1);
  assert.equal(directory.companies[a.company].cached, 0);

  const context = await f.context();
  const detail = accepted(await f.read(context));
  assert.equal(detail.incomplete, true);
  assert.deepEqual(bindingChoices(detail), {[accountKey(b)]: [false, true], [accountKey(a)]: [false, true]});
  const [saved] = accepted(await f.post('anchor', {requestId: randomUUID(), name: '跨企业监控主播',
    accounts: [a, b], todayRoom: context})).anchors;
  const after = accepted(await f.read(context));
  assert.equal(after.anchor.id, saved.id);
  assert.deepEqual(bindingChoices(after), {[accountKey(b)]: [true, true], [accountKey(a)]: [true, true]});

  const [orgalpha, orgbravo] = await Promise.all([f.list(b.company), f.list(a.company)]);
  const cards = ({rooms}) => rooms.map(({roomId, accounts}) => [roomId, accounts]);
  assert.deepEqual(cards(orgalpha), [[roomId, [b]]]);
  assert.deepEqual(cards(orgbravo), [[otherRoom.roomId, [a]]]);
});

test('另一企业补齐唯一抖音号后，以场次原始空抖音号编辑原主播并选择两家目录户', {timeout: 15_000}, async t => {
  const noHandle = {...handleRoom, handle: null};
  const companion = {...handleRoom, roomId: String(BigInt(roomId) + 4n), state: 'END',
    startedAt: start - 120_000, endedAt: start - 61_000};
  const known = [a, b, c, d, unassociated];
  const identities = [{handle, nickname}];
  const f = await bindingFixture(t, {known, associatedRooms: new Map([[b.accountId, noHandle], [a.accountId, companion]]),
    directoryIdentities: new Map([[accountKey(c), identities], [accountKey(d), identities]])});
  const [previous] = accepted(await f.post('anchor', {name: '原来已绑定抖音号的主播', accounts: [a],
    platformAnchorId: `aweme:${handle}`})).anchors;
  accepted(await f.post('aweme-directory/refresh', {company: 'all', requestId: randomUUID()}), 202);
  await poll(f.awemeDirectory, view => view.rows.length === known.length);

  const context = await f.context(noHandle);
  assert.equal(context.company, b.company);
  assert.equal(context.handle, null);
  const detail = accepted(await f.read(context));
  assert.partialDeepStrictEqual(detail, {roomId, anchorId, handle: null, resolvedHandle: handle,
    anchor: {id: previous.id, name: previous.name, revision: previous.revision, activeSession: false}});
  assert.deepEqual(bindingChoices(detail), {[accountKey(a)]: [true, true], [accountKey(b)]: [false, true],
    [accountKey(c)]: [false, true], [accountKey(d)]: [false, true]});

  const edit = {id: detail.anchor.id, revision: detail.anchor.revision, name: '从数字场次编辑原主播', accounts: [a, c, d], todayRoom: context};
  const {anchors} = accepted(await f.post('anchor', edit));
  assert.equal(anchors.length, 1);
  assert.partialDeepStrictEqual(anchors[0], {id: previous.id, name: edit.name, platformAnchorId: previous.platformAnchorId});
  assert.deepEqual(anchors[0].accounts.map(accountKey).sort(), edit.accounts.map(accountKey).sort());
  const after = accepted(await f.read(context));
  assert.partialDeepStrictEqual(after, {handle: null, resolvedHandle: handle, anchor: {id: previous.id, name: edit.name}});
  assert.deepEqual(bindingChoices(after), {[accountKey(a)]: [true, true], [accountKey(b)]: [false, true],
    [accountKey(c)]: [true, true], [accountKey(d)]: [true, true]});
});

test('另一企业官方回执未到时先返回已核实绑定候选，回执到后重读补齐', {timeout: 15_000}, async t => {
  const requested = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let otherReturned = false;
  const known = [a, b];
  const f = await bindingFixture(t, {known, associatedRooms: new Map([[b.accountId, handleRoom], [a.accountId, handleRoom]]),
    async beforeOverview(company) {
      if (company !== a.company) return;
      requested.resolve();
      await release.promise;
      otherReturned = true;
    },
  });
  accepted(await f.post('aweme-directory/refresh', {company: 'all', requestId: randomUUID()}), 202);
  await poll(f.awemeDirectory, view => view.rows.length === known.length);

  const context = await f.context();
  const began = performance.now();
  const first = f.read(context);
  await Promise.race([requested.promise, first.then(() => assert.fail('首读没有发出另一企业核实请求'))]);
  const partial = accepted(await first);
  const elapsed = performance.now() - began;
  assert.equal(otherReturned, false);
  assert.ok(elapsed < 5_000, `另一企业仍在等待时首读耗时 ${Math.round(elapsed)} 毫秒`);
  assert.equal(partial.incomplete, true);
  assert.deepEqual(bindingChoices(partial), {[accountKey(b)]: [false, true]});
  t.diagnostic(`另一企业仍在等待时，首读在 ${Math.round(elapsed)} 毫秒返回`);

  release.resolve();
  const complete = accepted(await f.read(context));
  assert.equal(otherReturned, true);
  assert.equal(complete.incomplete, false);
  assert.deepEqual(bindingChoices(complete), {[accountKey(b)]: [false, true], [accountKey(a)]: [false, true]});
});
