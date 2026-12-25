import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {startCenter} from '../src/orgbravo/server.mjs';
import {startClient} from '../src/orgbravo/client.mjs';

const day = '2026-12-12';
const midnight = Date.parse(day + 'T00:00:00+08:00');
const initial = midnight + 300_000;
const nextDay = initial + 86_400_000;
const a = '98000000000000000001', b = '98000000000000000002';
const shared = '97000000000000000001', single = '97000000000000000002', live = '97000000000000000003';
const names = {host_a: '合成业务甲', host_b: '合成业务乙', host_c: '合成业务丙'};
const crm = ['90111111111111111111', '90111111111111111112', '90111111111111111113'];
const bindings = Object.fromEntries(Object.values(names).map((name, i) => [crm[i], name]));
const sharedRow = {roomId: shared, awemeId: 'host_a', anchorName: '公开甲', accountIds: [a, b],
  startedAt: midnight - 120_000, endedAt: midnight + 180_000, observedAt: initial, ordersAt: initial,
  sessionSpendFen: 1512, orderCount: 3};
const singleRow = {roomId: single, awemeId: 'host_b', anchorName: null, accountIds: [a],
  startedAt: midnight + 5_000, endedAt: midnight + 60_000, observedAt: initial, ordersAt: initial,
  sessionSpendFen: 609, orderCount: 0};

function grant(id, accountIds) {
  const token = randomBytes(24).toString('hex');
  return {token, device: {id, accountIds, tokenHash: createHash('sha256').update(token).digest('hex')}};
}

function envelope(asOf, rows, date = day) {
  return {company: 'orgbravo', version: '2.0', archive: {day: date, asOf, truncated: false, rows}};
}

async function fixture(t, {liveSelection = false} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'td-archive-server-'));
  const full = grant('full', [a, b]), limited = grant('limited', [a]);
  const devices = [full.device, limited.device];
  const data = {at: initial, step: 0, ids: [a, b], handles: {[a]: ['host_a', 'host_b'], [b]: ['host_a', 'host_c']},
    orderAnchorIds: bindings, anchorLabels: {host_a: '公开甲'}, orders: true, calls: [], failure: null, gate: null,
    rooms: [
      {roomId: shared, awemeId: 'host_a', anchorId: '96000000000000000001', startedAt: sharedRow.startedAt,
        endedAt: sharedRow.endedAt, spend: {[a]: 701, [b]: 811}, count: 3},
      {roomId: single, awemeId: 'host_b', anchorId: '96000000000000000002', startedAt: singleRow.startedAt,
        endedAt: singleRow.endedAt, spend: {[a]: 609}, count: 0},
      {roomId: live, awemeId: 'host_c', anchorId: '96000000000000000003', startedAt: initial - 10_000,
        endedAt: null, spend: {[b]: 452}, count: 2},
    ]};
  const sources = {
    directory: () => data.ids.map(accountId => ({accountId, company: 'orgbravo', name: '合成私有户名'})),
    costs: ids => ids.map(accountId => ({accountId, spendFen: 1700})),
    awemes: accountId => data.handles[accountId].map(awemeId => ({awemeId, name: '合成平台昵称'})),
    rooms: (accountId, handles) => data.rooms.filter(room =>
      handles.includes(room.awemeId) && Object.hasOwn(room.spend, accountId)).map(room => ({
      accountId, roomId: room.roomId, awemeId: room.awemeId, anchorId: room.anchorId,
      startedAt: room.startedAt, endedAt: room.endedAt, status: room.endedAt === null ? 'LIVING' : 'END',
      reportedSpendFen: room.spend[accountId]})),
    detail: () => ({standard: [], marketing: [], tasks: [], materials: [], partial: false}),
    orders: (queries, signal, cutoffs) => ({asOf: data.at, partial: false, rows: queries.map((query, i) => {
      const show = data.rooms.find(row => names[row.awemeId] === query.name && query.from === row.startedAt);
      const count = show?.count ?? null;
      return {...query, count, partial: count === null, privateOrder: '合成订单原文',
        ...(cutoffs?.[i] != null && {basis: {through: cutoffs[i], count}})};
    })}),
  };
  let app;
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const args = JSON.parse(Buffer.concat(chunks));
    const kind = req.url.slice(1);
    if (kind === 'directory' && data.gate) {
      data.gate.entered.resolve();
      await data.gate.release.promise;
    }
    if (kind === 'costs' && data.costGate) {
      data.costGate.entered.resolve();
      await data.costGate.release.promise;
    }
    if (kind === data.failure) return res.writeHead(503).end();
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(sources[kind](...args)));
  });
  t.after(async () => {
    data.gate?.release.resolve();
    data.costGate?.release.resolve();
    try { await app?.close(); }
    finally {
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
      await rm(directory, {recursive: true, force: true});
    }
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = 'http://127.0.0.1:' + upstream.address().port + '/';
  const source = kind => async (...args) => {
    data.calls.push({kind, args});
    const response = await fetch(origin + kind, {method: 'POST', body: JSON.stringify(args),
      signal: AbortSignal.timeout(5_000)});
    if (!response.ok) throw Object.assign(new Error('合成读取失败'), {status: response.status});
    return response.json();
  };
  const ocean = Object.fromEntries(['directory', 'costs', 'awemes', 'rooms', 'detail'].map(key => [key, source(key)]));
  function now() {
    data.at += data.step;
    return data.at;
  }
  async function open() {
    await app?.close();
    app = await startCenter({directory, devices, ocean, collectionAccountIds: [a, b], now,
      liveSelection, adminDeviceIds: liveSelection ? [full.device.id] : [],
      intervalMs: 3_600_000, orders: data.orders ? source('orders') : null, orderNames: names,
      orderAnchorIds: data.orderAnchorIds, anchorLabels: data.anchorLabels});
    await app.center.tick();
  }
  async function send(user, detail, status, path = '/api/state', body, extra) {
    const headers = {...extra};
    if (user) headers.Authorization = 'Bearer ' + user.token;
    if (detail !== undefined) headers['X-Orgbravo-Detail'] = detail;
    if (body) headers['Content-Type'] = 'application/json';
    const changes = app.db.prepare('SELECT total_changes() AS total');
    const writes = changes.get().total;
    const reads = data.calls.length;
    const req = request(app.url + path, {method: body ? 'POST' : 'GET', headers, signal: AbortSignal.timeout(5_000)});
    const pending = once(req, 'response');
    req.end(body ? JSON.stringify(body) : undefined);
    const [res] = await pending;
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    assert.equal(res.statusCode, status);
    assert.equal(res.headers['cache-control'], 'no-store');
    const stamps = res.headersDistinct['x-orgbravo-time'];
    if (status === 200 && path.startsWith('/api/')) assert.deepEqual(stamps, [String(data.at)]);
    else assert.equal(stamps, undefined);
    assert.equal(res.headersDistinct['x-orgbravo-clock-lead-ms'], undefined);
    assert.equal(data.calls.length, reads);
    if (!body) assert.equal(changes.get().total, writes);
    const raw = Buffer.concat(chunks).toString();
    assert.ok(![full.token, limited.token, ...crm, ...Object.values(names), '合成订单原文'].some(text => raw.includes(text)));
    assert.doesNotMatch(raw, /orderAnchorIds|orderBinding|orderNames|[0-9a-f]{64}/u);
    const result = JSON.parse(raw);
    if (status >= 400) assert.deepEqual(Object.keys(result), ['error']);
    return result;
  }
  await open();
  return {data, full, limited, open, send, get app() { return app; },
    read: (user, date = day, status = 200) => send(user, 'archive.' + date, status),
    async tick(at) { data.at = at; await app.center.tick(); }};
}

const gateForRead = () => ({entered: Promise.withResolvers(), release: Promise.withResolvers()});
const normalRound = ['costs', 'detail', 'detail', 'directory', 'orders', 'rooms', 'rooms'];

async function reviewing(f, at) {
  const gate = gateForRead();
  f.data.gate = gate;
  const marker = f.data.calls.length;
  const calls = () => f.data.calls.slice(marker).map(item => item.kind).sort();
  const checking = f.tick(at);
  async function entered(barrier) {
    await Promise.race([barrier.entered.promise, checking.then(() => assert.fail('复核已结束，未进入预期采集阶段'))]);
  }
  await entered(gate);
  assert.deepEqual(calls(), ['directory']);
  return {
    calls,
    async receiveDirectory() {
      f.data.costGate = gateForRead();
      gate.release.resolve();
      await entered(f.data.costGate);
      assert.deepEqual(calls(), ['costs', 'directory']);
      assert.equal(f.app.db.prepare('SELECT verifiedAt FROM td_center_directory').get().verifiedAt, f.data.at);
    },
    async finish() {
      gate.release.resolve();
      f.data.costGate?.release.resolve();
      await checking;
      f.data.gate = f.data.costGate = null;
    },
  };
}

async function waitingArchive(f, user, date) {
  const detail = 'archive.' + date;
  const port = Number(new URL(f.app.url).port);
  const endpoint = channel('http.server.request.start');
  const arrived = Promise.withResolvers();
  function observe({request, response}) {
    if (request.socket.localPort === port && request.url === '/api/state' &&
        request.headers['x-orgbravo-detail'] === detail) arrived.resolve(response);
  }
  const controller = new AbortController();
  const headers = {Authorization: 'Bearer ' + user.token, 'X-Orgbravo-Detail': detail};
  const changes = f.app.db.prepare('SELECT total_changes() AS n');
  const before = changes.get().n, upstream = f.data.calls.length;
  endpoint.subscribe(observe);
  try {
    const req = request(f.app.url + '/api/state', {headers, agent: false,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)])});
    const pending = once(req, 'response');
    req.end();
    const response = await Promise.race([arrived.promise, pending.then(() => null)]);
    assert.ok(response);
    await nextTurn();
    assert.equal(response.headersSent, false, '目录复核和归档写入前不得返回旧结果或提前拒绝');
    assert.equal(changes.get().n, before);
    assert.equal(f.data.calls.length, upstream);
    return {
      response,
      async read(status) {
        const [res] = await pending;
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        assert.equal(res.statusCode, status);
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.deepEqual(res.headersDistinct['x-orgbravo-time'], status === 200 ? [String(f.data.at)] : undefined);
        const result = JSON.parse(Buffer.concat(chunks).toString());
        if (status !== 200) assert.deepEqual(Object.keys(result), ['error']);
        return result;
      },
      async disconnect() {
        const closed = once(response, 'close', {signal: AbortSignal.timeout(2_000)});
        controller.abort();
        await Promise.all([closed, assert.rejects(pending, {code: 'ABORT_ERR'})]);
        assert.equal(response.headersSent, false);
      },
    };
  } finally {
    endpoint.unsubscribe(observe);
  }
}

test('仅鉴权成功的设备接口在发送时返回唯一中心时间，不采用请求头或快照中的时间', async t => {
  const f = await fixture(t);
  const {app, full, limited, data, send} = f;
  data.at += 1_986;
  data.step = 1;
  const injected = {'X-Orgbravo-Time': ['1', '9999999999999'], 'X-Orgbravo-Clock-Lead-Ms': '5000'};
  const state = await send(full, 'summary', 200, '/api/state', undefined, injected);
  assert.equal(state.asOf, initial);
  assert.ok(data.at > state.asOf);
  const result = await send(full, 'archive.' + day, 200, '/api/state', undefined, injected);
  assert.ok(result.archive.asOf > initial && result.archive.asOf < data.at);
  assert.deepEqual(result, envelope(result.archive.asOf, [sharedRow, singleRow]));
  app.replaceDevices([{...full.device, controlAccountIds: [b]}, limited.device]);
  const history = await send(full, undefined, 200, '/api/control', {action: 'history', accountId: b}, injected);
  assert.deepEqual(history, {ok: true, rows: []});
  await send(limited, undefined, 403, '/api/control', {action: 'history', accountId: b});
  for (const path of ['/api/watch', '/api/refresh']) {
    assert.deepEqual(await send(full, undefined, 200, path, {accountIds: [b]}, injected), {ok: true});
    await send(limited, undefined, 403, path, {accountIds: [b]});
  }
  await send(null, 'summary', 401, '/api/state', undefined, injected);
  const challenge = await send(null, undefined, 200, '/bridge/public/spi/oceanengine/orgbravo/?event=verify_webhook&challenge=7');
  assert.equal(challenge.challenge, 7);
});

async function narrowedSession(t) {
  const f = await fixture(t, {liveSelection: true});
  const select = request => f.send(f.full, undefined, 200, '/api/control',
    {action: 'workspace', domain: 'selection', request});
  await select({action: 'refresh', all: true});
  await f.tick(initial);
  await select({action: 'save', version: 0, awemeId: sharedRow.awemeId, enabled: true, accountIds: [a, b]});
  await f.tick(initial + 1000);
  await f.tick(initial + 61_000);
  const [archived] = (await f.read(f.full)).archive.rows;
  assert.equal(archived.roomId, shared);
  assert.deepEqual(archived.accountIds, [a, b]);
  assert.equal(archived.sessionSpendFen, sharedRow.sessionSpendFen);
  assert.equal(archived.orderCount, sharedRow.orderCount);

  await select({action: 'save', version: 1, awemeId: sharedRow.awemeId, enabled: true, accountIds: [a]});
  await f.tick(initial + 362_000);
  return {f, archived};
}

test('当日两户下播归档后改选一户，原核算留存，管理员和投手均只能看到当前一户消耗', async t => {
  const {f, archived} = await narrowedSession(t);
  const stored = f.app.db.prepare(`SELECT accountIds,sessionSpendFen,orderCount,observedAt,ordersAt
    FROM td_session_archive WHERE roomId=?`).get(shared);
  assert.deepEqual({...stored, accountIds: JSON.parse(stored.accountIds)}, {accountIds: archived.accountIds,
    sessionSpendFen: archived.sessionSpendFen, orderCount: archived.orderCount, observedAt: archived.observedAt,
    ordersAt: archived.ordersAt});
  for (const user of [f.limited, f.full]) {
    const {accounts, rooms} = await f.send(user, 'summary', 200);
    assert.deepEqual(accounts.map(row => row.accountId), [a]);
    assert.equal(rooms.length, 1);
    const [room] = rooms;
    assert.equal(room.roomId, shared);
    assert.equal(room.status, 'END');
    assert.deepEqual(room.accountIds, [a]);
    assert.equal(room.sessionSpendFen, f.data.rooms[0].spend[a]);
    assert.equal(room.partial, true);
    assert.equal(room.orderCount, null);
    assert.equal(room.ordersAt, null);
    assert.equal(room.costBasis, null);
    assert.equal(Object.hasOwn(room, 'previousSettlement'), false);
    await f.send(user, b, 403);
    assert.deepEqual(await f.read(user), envelope(f.data.at, []));
  }
});

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
test('当日缩户后总览和工作台仅展示当前一户消耗，原场实单和消耗均隐藏且不计入筛选核算',
  {skip: !offline && '请在项目离线沙箱中配置 Playwright 后运行', timeout: 45_000}, async t => {
    const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
    const {f} = await narrowedSession(t);
    const directory = await mkdtemp(join(tmpdir(), 'td-archive-display-'));
    let client, browser;
    t.after(async () => {
      await browser?.close();
      await client?.close();
      await rm(directory, {recursive: true, force: true});
    });
    client = await startClient({directory, port: 0, now: () => f.data.at, centerUrl: f.app.url, token: f.full.token});
    browser = await chromium.launch({channel: 'chrome', headless: true, args: [
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const page = await browser.newPage({serviceWorkers: 'block', viewport: {width: 390, height: 850}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(client.url);
    async function check(panel) {
      const card = page.locator(panel + ' .room-card');
      await card.getByText('¥7.01', {exact: true}).waitFor();
      const text = await card.innerText();
      assert.match(text, /1 个关联户/u);
      assert.match(text, /原场待核/u);
      assert.match(text, /暂不合并实单/u);
      assert.doesNotMatch(text, /原场结算|原场实单|原场消耗|原场 2 户|当前范围已缩小|¥15\.12|¥8\.11/u);
      assert.ok(!text.includes(b));
      assert.deepEqual(await card.locator('.room-metric-label').allTextContents().then(labels => labels.slice(0, 3)),
        ['最新实单', '已知消耗', '实单成本']);
      assert.deepEqual(await card.locator('.room-metric-value').allTextContents().then(values => values.slice(0, 3)),
        ['订单未知', '¥7.01', '待核实']);
      return card;
    }
    const entry = await check('#room-grid');
    assert.equal(await page.locator('#overview-coverage').innerText(), '当前筛选 1 场 · 可核算 0 场');
    assert.equal(await page.locator('#overview-orders').innerText(), '—');
    assert.equal(await page.locator('#overview-spend').innerText(), '—');
    await entry.click();
    await check('#desk-room');
    assert.deepEqual(errors, []);
  });

test('复盘只接受单个日期请求头，保留原鉴权、状态、关注和预演入口', async t => {
  const f = await fixture(t);
  const {full, limited, send, data} = f;
  const state = await send(full, undefined, 200);
  assert.equal(state.rooms.length, 3);
  assert.equal(Object.hasOwn(state, 'archive'), false);
  const room = state.rooms.find(row => row.roomId === shared);
  assert.equal(room.partial, false);
  assert.deepEqual(room.costBasis, {firstAt: sharedRow.endedAt, through: sharedRow.endedAt,
    spendFen: 1512, orderCount: 3, unmatchedSpendFen: 0});
  assert.equal(room.trend.at(-1).orderCount, 3);
  const [queries, signal, cutoffs] = data.calls.find(call => call.kind === 'orders').args;
  assert.equal(signal, undefined);
  assert.deepEqual(cutoffs, queries.map(query => query.to === null ? initial : null));
  assert.equal((await send(full, 'summary', 200)).accounts.every(row => row.detail === null), true);
  assert.ok((await send(full, b, 200)).accounts.find(row => row.accountId === b).detail);
  await send(limited, b, 403);
  const header = 'archive.' + day;
  for (const value of ['archive', 'archive.', 'ARCHIVE.' + day, 'archive.2026-12-1', 'archive.2026-11-31',
    'archive.2026-11-12', 'archive.2026-12-13', 'archive.2026/12/12', header + ',summary',
    [header, 'summary'], [header, header], [a, header]]) await send(full, value, 400);
  await send(null, header, 401);
  await send({token: 'synthetic-revoked'}, header, 401);
  await send(full, undefined, 404, '/api/state?day=' + day);
  await send(full, header, 404, '/api/state?day=' + day);
  await send(full, undefined, 404, '/api/archive', {day});
  for (const path of ['/api/watch', '/api/refresh', '/api/control']) await send(full, header, 400, path, {});
  await send(full, undefined, 200, '/api/watch', {accountIds: [a]});
  assert.deepEqual((await send(full, 'summary', 200)).watch, [a]);
  const preview = await send(full, undefined, 200, '/api/control',
    {action: 'preview', accountId: b, roomId: live, edition: 'standard', id: '96000000000000000004', enabled: true});
  assert.equal(preview.executable, false);
});

test('复盘按下播日返回完整可见的整场，零单保留，缩户、撤权和设备到期即时生效', async t => {
  const f = await fixture(t);
  const {full, limited, app, data} = f;
  assert.deepEqual(await f.read(full), envelope(initial, [sharedRow, singleRow]));
  assert.deepEqual(await f.read(limited), envelope(initial, [singleRow]));
  assert.deepEqual(await f.read(full, '2026-12-11'), envelope(initial, [], '2026-12-11'));
  assert.deepEqual(await f.read(full, '2026-11-13'), envelope(initial, [], '2026-11-13'));
  app.replaceDevices([{...full.device, accountIds: [b]}, limited.device]);
  assert.deepEqual(await f.read(full), envelope(initial, []));
  assert.deepEqual(await f.read(limited), envelope(initial, [singleRow]));
  app.replaceDevices([{...full.device, expiresAt: initial + 1_000}]);
  await f.read(limited, day, 401);
  data.at = initial + 999;
  assert.deepEqual(await f.read(full), envelope(data.at, [sharedRow, singleRow]));
  data.at++;
  await f.read(full, day, 401);
  app.replaceDevices([limited.device]);
  assert.deepEqual(await f.read(limited), envelope(data.at, [singleRow]));
});

test('下播实单修订后跨日重启，按当前展示名读取，切换业务编号或关闭订单源时隔离旧记录', async t => {
  const f = await fixture(t);
  const {full, limited, data} = f;
  assert.deepEqual(await f.read(full), envelope(initial, [sharedRow, singleRow]));
  data.rooms[0].count = 5;
  await f.send(full, undefined, 200, '/api/refresh', {accountIds: [a, b]});
  await f.tick(initial + 61_000);
  const revised = {...sharedRow, observedAt: data.at, ordersAt: data.at, orderCount: 5};
  const zero = {...singleRow, observedAt: data.at, ordersAt: data.at};
  assert.deepEqual(await f.read(full), envelope(data.at, [revised, zero]));
  data.at = nextDay;
  data.rooms = [];
  data.anchorLabels = {host_a: '今日公开甲'};
  await f.open();
  const updated = {...revised, anchorName: '今日公开甲'};
  assert.deepEqual(await f.read(full), envelope(nextDay, [updated, zero]));
  assert.deepEqual(await f.read(full, '2026-12-13'), envelope(nextDay, [], '2026-12-13'));
  assert.deepEqual(await f.read(limited), envelope(nextDay, [zero]));
  assert.deepEqual((await f.send(full, 'summary', 200)).rooms, []);
  data.orderAnchorIds = {...bindings};
  delete data.orderAnchorIds[crm[0]];
  data.orderAnchorIds['90111111111111111114'] = names.host_a;
  await f.open();
  assert.deepEqual(await f.read(full), envelope(nextDay, [zero]));
  data.orderAnchorIds = bindings;
  data.orders = false;
  await f.open();
  await f.read(full, day, 503);
  assert.equal((await f.send(full, 'summary', 200)).health.ordersEnabled, false);
});

test('目录复核在途、过期、读取失败和抖音号覆盖不全时拒绝复盘，不沿用上次结果', async t => {
  const f = await fixture(t);
  const {full, data} = f;
  assert.deepEqual(await f.read(full), envelope(initial, [sharedRow, singleRow]));
  const gate = {entered: Promise.withResolvers(), release: Promise.withResolvers()};
  data.gate = gate;
  const checking = f.tick(initial + 61_000);
  try {
    await Promise.race([gate.entered.promise, checking.then(() => assert.fail('未进入目录复核'))]);
    assert.equal((await f.send(full, 'summary', 200)).health.directoryReady, true);
    await f.read(full, day, 503);
  } finally {
    gate.release.resolve();
    data.gate = null;
    await checking;
  }
  assert.equal((await f.read(full)).archive.rows.length, 2);
  data.at += 300_000;
  await f.read(full, day, 503);
  data.failure = 'directory';
  await f.tick(data.at);
  assert.equal((await f.send(full, 'summary', 200)).health.directoryReady, false);
  await f.read(full, day, 503);
  data.failure = 'awemes';
  await f.tick(initial + 31 * 60_000);
  const {health} = await f.send(full, 'summary', 200);
  assert.equal(health.directoryReady, true);
  assert.equal(health.directory.accounts, 2);
  assert.equal(health.directory.awemes, 0);
  await f.read(full, day, 503);
});

test('复盘等待同一轮目录和归档写入，两日并发读取与目录回包后的新请求均使用新凭据', {timeout: 8_000}, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.read(f.full), envelope(initial, [sharedRow, singleRow]));
  const at = initial + 61_000;
  f.data.rooms[0].count = 5;
  const review = await reviewing(f, at);
  const today = await waitingArchive(f, f.full, day);
  const yesterday = await waitingArchive(f, f.full, '2026-12-11');
  assert.deepEqual(review.calls(), ['directory']);
  await review.receiveDirectory();
  const current = f.app.db.prepare('SELECT orderCount FROM td_session_archive WHERE roomId=? AND active');
  assert.equal(current.get(shared).orderCount, 3);
  const scoped = await waitingArchive(f, f.limited, day);
  assert.equal(today.response.headersSent, false);
  assert.equal(yesterday.response.headersSent, false);
  await review.finish();
  assert.equal(current.get(shared).orderCount, 5);
  const revised = {...sharedRow, observedAt: at, ordersAt: at, orderCount: 5};
  const zero = {...singleRow, observedAt: at, ordersAt: at};
  assert.deepEqual(await today.read(200), envelope(at, [revised, zero]));
  assert.deepEqual(await yesterday.read(200), envelope(at, [], '2026-12-11'));
  assert.deepEqual(await scoped.read(200), envelope(at, [zero]));
  assert.deepEqual(review.calls(), normalRound);
  assert.deepEqual(await f.read(f.full), envelope(at, [revised, zero]));
});

for (const mode of ['撤销设备', '更换令牌', '缩减范围', '设备到期']) {
  test('复盘等待目录期间' + mode + '，原请求重新鉴权失败且不返回场次', {timeout: 8_000}, async t => {
    const f = await fixture(t);
    const {app, full, limited, data} = f;
    const at = initial + 61_000;
    if (mode === '设备到期') app.replaceDevices([{...full.device, expiresAt: at + 1}, limited.device]);
    const review = await reviewing(f, at);
    const previous = await waitingArchive(f, full, day);
    if (mode === '撤销设备') app.replaceDevices([limited.device]);
    if (mode === '更换令牌') app.replaceDevices([grant('full', [a, b]).device, limited.device]);
    if (mode === '缩减范围') app.replaceDevices([{...full.device, accountIds: [a]}, limited.device]);
    if (mode === '设备到期') data.at++;
    await review.finish();
    assert.deepEqual(await previous.read(401), {error: '设备授权无效或已过期'});
    assert.deepEqual(review.calls(), normalRound);
    const zero = {...singleRow, observedAt: data.at, ordersAt: data.at};
    assert.deepEqual(await f.read(limited), envelope(data.at, [zero]));
    if (mode === '缩减范围') assert.deepEqual(await f.read(full), envelope(data.at, [zero]));
    else await f.read(full, day, 401);
  });
}

test('复盘等待期间目录缺户时保护全部历史，恢复后仅返回仍有完整关联的历史场次', {timeout: 8_000}, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.read(f.full), envelope(initial, [sharedRow, singleRow]));
  f.data.rooms = [];
  const review = await reviewing(f, nextDay);
  const prior = await waitingArchive(f, f.full, day);
  f.data.ids = [a];
  await review.finish();
  assert.deepEqual(await prior.read(503), {error: '企业乙中心暂不可用'});
  assert.deepEqual(review.calls(), ['directory']);
  await f.read(f.full, day, 503);
  f.data.ids = [a, b];
  f.data.handles[b] = ['host_c'];
  await f.tick(nextDay + 31 * 60_000);
  assert.deepEqual(await f.read(f.full), envelope(f.data.at, [singleRow]));
});

test('复盘等待目录期间跨过北京零点，返回前再次核对最近三十日', {timeout: 8_000}, async t => {
  const f = await fixture(t);
  const oldest = '2026-11-13';
  assert.deepEqual(await f.read(f.full, oldest), envelope(initial, [], oldest));
  f.data.rooms = [];
  const review = await reviewing(f, midnight + 86_400_000 - 1);
  const prior = await waitingArchive(f, f.full, oldest);
  f.data.at++;
  await review.finish();
  assert.deepEqual(await prior.read(400), {error: '请求参数无效'});
  assert.equal(review.calls().filter(kind => kind === 'directory').length, 1);
  assert.deepEqual(await f.read(f.full, '2026-11-14'), envelope(f.data.at, [], '2026-11-14'));
});

test('复盘等待目录失败时立即返回 503，不读取旧归档或主动重试', {timeout: 8_000}, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.read(f.full), envelope(initial, [sharedRow, singleRow]));
  const review = await reviewing(f, initial + 61_000);
  const prior = await waitingArchive(f, f.full, day);
  f.data.failure = 'directory';
  const released = performance.now();
  await review.finish();
  assert.deepEqual(await prior.read(503), {error: '企业乙中心暂不可用'});
  assert.ok(performance.now() - released < 2_000);
  assert.deepEqual(review.calls(), ['directory']);
  await f.read(f.full, day, 503);
});

test('复盘客户端断开后结束等待，不取消其他设备共用的目录核验', {timeout: 8_000}, async t => {
  const f = await fixture(t);
  const at = initial + 61_000;
  const review = await reviewing(f, at);
  const cancelled = await waitingArchive(f, f.full, day);
  const survivor = await waitingArchive(f, f.limited, day);
  await cancelled.disconnect();
  assert.equal(survivor.response.headersSent, false);
  assert.deepEqual(review.calls(), ['directory']);
  await review.finish();
  const zero = {...singleRow, observedAt: at, ordersAt: at};
  assert.deepEqual(await survivor.read(200), envelope(at, [zero]));
  assert.equal(cancelled.response.headersSent, false);
  assert.deepEqual(review.calls(), normalRound);
});

test('跨日后关联户解绑抖音号或撤出目录，隐去整场，未变更的另一场仍可见', async t => {
  const f = await fixture(t);
  const {full, limited, data} = f;
  data.rooms = [];
  data.handles[b] = ['host_c'];
  await f.tick(nextDay);
  assert.deepEqual(await f.read(full), envelope(nextDay, [singleRow]));
  assert.deepEqual(await f.read(limited), envelope(nextDay, [singleRow]));
  data.handles[b] = ['host_a', 'host_c'];
  data.ids = [a];
  await f.tick(nextDay + 31 * 60_000);
  const failed = await f.send(full, 'summary', 200);
  assert.deepEqual(failed.accounts, []);
  assert.equal(failed.health.directoryReady, false);
  await f.read(full, day, 503);
  data.ids = [a, b];
  data.handles[b] = ['host_c'];
  await f.tick(nextDay + 62 * 60_000);
  assert.deepEqual(await f.read(full), envelope(data.at, [singleRow]));
});

test('复盘落盘失败时保留实时状态与趋势，恢复后重新核算，趋势故障不影响复盘', async t => {
  const f = await fixture(t);
  const {app, full, data} = f;
  const refresh = async count => {
    data.rooms[0].count = count;
    await f.send(full, undefined, 200, '/api/refresh', {accountIds: [a, b]});
    await f.tick(data.at + 61_000);
  };
  assert.deepEqual(await f.read(full), envelope(initial, [sharedRow, singleRow]));
  app.db.exec(`CREATE TEMP TRIGGER reject_archive BEFORE INSERT ON td_session_archive
    BEGIN SELECT RAISE(ABORT, 'synthetic-private-error'); END`);
  await refresh(4);
  const failure = await f.read(full, day, 503);
  assert.deepEqual(failure, {error: '企业乙中心暂不可用'});
  const state = await f.send(full, 'summary', 200);
  assert.equal(state.health.collectorError, undefined);
  assert.equal(state.health.timelineError, undefined);
  const room = state.rooms.find(row => row.roomId === shared);
  assert.equal(room.orderCount, 4);
  assert.equal(room.trend.at(-1).orderCount, 4);
  assert.equal(app.db.prepare('SELECT orderCount FROM td_session_archive WHERE roomId=?').get(shared).orderCount, 3);
  app.db.exec('DROP TRIGGER reject_archive');
  await app.center.tick();
  assert.equal((await f.read(full)).archive.rows[0].orderCount, 4);
  app.db.exec(`CREATE TEMP TRIGGER reject_trend BEFORE INSERT ON td_timeline
    BEGIN SELECT RAISE(ABORT, 'synthetic-private-error'); END`);
  await refresh(5);
  assert.equal((await f.send(full, 'summary', 200)).health.timelineError, '场次趋势暂不可用');
  assert.equal((await f.read(full)).archive.rows[0].orderCount, 5);
});

test('复盘表不可读取或重启时不可初始化，实时、趋势与调控预演继续可用', async t => {
  const f = await fixture(t);
  const {full} = f;
  f.app.db.exec('DROP TABLE td_session_archive; CREATE TABLE td_session_archive(invalid TEXT)');
  await f.read(full, day, 503);
  await f.open();
  await f.read(full, day, 503);
  await f.read(full, '2026-11-31', 400);
  const state = await f.send(full, undefined, 200);
  assert.equal(state.health.collectorError, undefined);
  assert.equal(state.health.timelineError, undefined);
  assert.equal(state.rooms.find(row => row.roomId === shared).trend.at(-1).orderCount, 3);
  const result = await f.send(full, undefined, 200, '/api/control',
    {action: 'preview', accountId: b, roomId: live, edition: 'standard', id: '96000000000000000004', enabled: true});
  assert.equal(result.executable, false);
});

test('复盘最近三十个北京时间自然日含今天，跨过边界后拒绝过期日并清理原记录', async t => {
  const f = await fixture(t);
  const {full, data} = f;
  data.rooms = [];
  await f.tick(initial + 29 * 86_400_000);
  assert.deepEqual(await f.read(full), envelope(data.at, [sharedRow, singleRow]));
  await f.tick(initial + 30 * 86_400_000);
  await f.read(full, day, 400);
  assert.equal(f.app.db.prepare('SELECT count(*) AS n FROM td_session_archive').get().n, 0);
});

test('按设备完整可见场次计算 512 条上限，隐藏其他户时不披露截断或缺失数量', async t => {
  const f = await fixture(t);
  const {full, limited, data} = f;
  const start = midnight + 86_400_000;
  const date = '2026-12-13';
  const [pair, one] = data.rooms;
  data.at = start + 600_000;
  data.rooms = Array.from({length: 512}, (_, i) => ({
    ...pair, roomId: String(97000000000000001000n + BigInt(i)), startedAt: start + (i + 1) * 1000,
    endedAt: start + (i + 2) * 1000, spend: {[a]: 1, [b]: 2}, count: 1,
  }));
  const last = {...one, roomId: '97000000000000002000', startedAt: start, endedAt: start + 1_000};
  data.rooms.push(last);
  await f.open();
  for (let i = 1; i < 8; i++) await f.app.center.tick();
  const exact = (await f.read(full, date)).archive;
  assert.equal(exact.rows.length, 512);
  assert.equal(exact.truncated, false);
  await f.app.center.tick();
  const extra = (await f.read(full, date)).archive;
  assert.equal(extra.truncated, true);
  assert.deepEqual(extra.rows.map(row => row.roomId), data.rooms.slice(0, 512).reverse().map(row => row.roomId));
  assert.deepEqual(await f.read(limited, date), envelope(data.at, [
    {...singleRow, roomId: last.roomId, startedAt: last.startedAt, endedAt: last.endedAt,
      observedAt: data.at, ordersAt: data.at},
  ], date));
});
