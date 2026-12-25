import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {once} from 'node:events';
import {mkdtemp, rename, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createServer as createSocketServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createOcean, isDirectoryChange} from '../src/orgbravo/ocean.mjs';
import {OceanAccessError, oceanPaths as paths} from '../src/orgbravo/ocean-data.mjs';
import {createOceanTransport} from '../src/orgbravo/ocean-transport.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {normalizeDevices} from '../src/orgbravo/server-config.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';

const accountId = '9100000000000000001', readOnly = '9100000000000000002';
const outside = '9100000000000000003', missing = '9100000000000000004';
const roomId = '9200000000000000001', awemeId = 'Synthetic_09', anchorId = '9200000000000000002';
const projectId = '9300000000000000001', taskId = '9300000000000000002';
const parentId = '9400000000000000001', unitId = '9400000000000000002';
const instant = Date.parse('2026-12-12T10:00:00+08:00');
const project = {roomId, accountId, edition: 'standard', id: projectId, enabled: false};
const task = {roomId, accountId, edition: 'task', id: taskId, enabled: true};
const unit = {roomId, accountId, edition: 'marketing', id: unitId, enabled: true};
const ratio = {roomId, accountId, edition: 'task', id: taskId, rate: 35};
const token = 'synthetic-operator', viewer = 'synthetic-viewer', replacement = 'synthetic-replacement';
const hash = value => createHash('sha256').update(value).digest('hex');
const device = {id: 'operator', tokenHash: hash(token), accountIds: [accountId, readOnly, outside, missing],
  controlAccountIds: [accountId, outside, missing]};
const observer = {id: 'viewer', tokenHash: hash(viewer), accountIds: [accountId]};
const prepare = (requestId, target) => ({action: 'prepare', requestId, target, source: 'manual'});
const commit = requestId => ({action: 'commit', requestId, confirmParentId: null});
const history = {action: 'history', accountId};

function observeConnections(t, app) {
  const start = channel('http.server.request.start');
  const port = Number(new URL(app.url).port);
  let current;
  function capture({request}) {
    const {socket} = request;
    if (socket.localPort === port) current = {socket, initialTimeout: socket.timeout};
  }
  start.subscribe(capture);
  t.after(() => start.unsubscribe(capture));
  return () => current;
}

async function lab(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-server-operations-'));
  let at = instant;
  const writes = [], reads = [], signals = [], services = [], errors = [], gates = new Set();
  const room = {roomId, anchorId, awemeId, name: '合成主播', status: 'LIVING', startedAt: at - 5_000, endedAt: null};
  const detail = {
    standard: [{id: projectId, projectId, awemeId, enabled: true, bidFen: 37_500, bidField: 'cpa_bid',
      budgetMode: 'BUDGET_MODE_DAY', budgetFen: 100_000, spendFen: 200}],
    marketing: [{id: unitId, projectId: parentId, awemeId, enabled: false, parentEnabled: false}],
    tasks: [{id: taskId, projectId, enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE'],
      budgetMode: 'BUDGET_MODE_SET', budgetFen: 60_000, spendFen: 120,
      rate: 25, settingType: 'RATIO', cpaBidRate: 25, bidFen: 46_875,
      deepBidRate: null, cpaRateOnly: true}],
    materials: [], partial: false,
  };
  const source = {accounts: [accountId, readOnly, outside], rooms: new Map([[accountId, room]]),
    denied: false, failDirectory: false};
  function hold(kind) {
    const entered = Promise.withResolvers(), done = Promise.withResolvers();
    gates.add({kind, entered, done});
    return {entered: entered.promise, release: done.resolve};
  }
  function apply(input) {
    writes.push(input);
    assert.equal(input.accountId, accountId);
    if (input.layer === 'promotion') detail.marketing[0].enabled = input.enabled;
    else if (input.layer === 'project' && input.edition === 'standard') detail.standard[0].enabled = input.enabled;
    else if (input.layer === 'project') detail.marketing[0].parentEnabled = input.enabled;
    else if ('rate' in input) Object.assign(detail.tasks[0], {cpaBidRate: input.rate, rate: input.rate,
      bidFen: Math.round(detail.standard[0].bidFen * (100 + input.rate) / 100)});
    else Object.assign(detail.tasks[0], {enabled: input.enabled, status: input.enabled ? 'ADJUSTING' : 'UNADJUSTED',
      reasons: input.enabled ? [] : ['DISABLE']});
    return {ok: true};
  }
  const server = createServer(async (req, res) => {
    try {
      const kind = req.url.slice(1);
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const input = JSON.parse(Buffer.concat(parts).toString());
      if (kind !== 'write') reads.push({kind, input});
      const actions = {
        directory: () => source.accounts.map(id => ({accountId: id, name: '合成广告户', company: 'orgbravo'})),
        costs: () => input[0].map(id => ({accountId: id, spendFen: 200})),
        awemes: () => source.rooms.has(input[0]) ? [{awemeId, name: source.rooms.get(input[0]).name}] : [],
        rooms: () => [source.rooms.get(input[0])],
        orders: () => ({asOf: at, partial: false,
          rows: input.queries.map((query, i) => ({...query, count: source.orderCount, partial: false,
            ...(!source.omitBasis && input.cutoffs?.[i] != null &&
              {basis: {through: input.cutoffs[i], count: source.orderCount}})}))}),
        detail: () => source.rooms.has(input[0]) ? detail : {...detail, standard: [], marketing: [], tasks: []},
        controlDetail: () => input[2].edition === 'marketing' ?
          {...detail, tasks: [], standard: [], materials: []} : {...detail, marketing: [], materials: []},
        write: () => apply(input),
      };
      const result = actions[kind]();
      const gate = [...gates].find(item => item.kind === kind && !item.started);
      if (gate) {
        gate.started = true;
        gate.entered.resolve();
        await gate.done.promise;
        gates.delete(gate);
      }
      if (kind === 'directory' && source.failDirectory) return res.writeHead(503).end();
      if (kind === 'detail' && source.denied) return res.writeHead(403).end();
      if (kind === 'controlDetail' && source.controlFailure) return res.writeHead(source.controlFailure).end();
      res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(result));
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  t.after(async () => {
    for (const gate of gates) gate.done.resolve();
    try {
      for (const service of services.reverse()) await service.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
    assert.deepEqual(errors, []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function call(kind, input, signal) {
    const response = await fetch(origin + '/' + kind, {method: 'POST', body: JSON.stringify(input), signal, redirect: 'error'});
    if (!response.ok) throw Object.assign(new Error('合成数据源拒绝请求'), {status: response.status});
    return response.json();
  }
  const ocean = Object.fromEntries(['directory', 'costs', 'awemes', 'rooms', 'detail']
    .map(kind => [kind, (...args) => call(kind, args, AbortSignal.timeout(kind === 'directory' ? 16_000 : 4_000))]));
  const controlOcean = {...ocean, controlDetail(id, day, identity, signal) {
    signals.push(signal);
    return call('controlDetail', [id, day, identity], signal);
  }};
  const write = ({signal, ...input}) => call('write', input, signal);
  const orders = (queries, signal, cutoffs) => call('orders', {queries, cutoffs}, signal ?? AbortSignal.timeout(4_000));
  async function start(options) {
    const app = await startCenter({directory, ocean, now: () => at, devices: [device, observer],
      collectionAccountIds: [accountId, readOnly], intervalMs: 60_000, ...options});
    services.push(app);
    async function request(path, body, expected, auth, headers, timeout = 4_000) {
      const response = await fetch(app.url + path, {method: body ? 'POST' : 'GET', redirect: 'error',
        headers: {Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json', ...headers},
        body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(timeout)});
      const data = await response.json();
      assert.equal(response.status, expected, JSON.stringify(data));
      assert.equal(response.headers.get('cache-control'), 'no-store');
      if (expected !== 200) assert.deepEqual(Object.keys(data), ['error']);
      return data;
    }
    const control = (body, expected = 200, auth = token, headers) => request('/api/control', body, expected, auth, headers);
    const state = (auth = token, headers) => request('/api/state', undefined, 200, auth, headers);
    return {app, request, control, state};
  }
  return {start, hold, source, room, detail, writes, reads, signals, controlOcean, write, orders, advance: ms => { at += ms; }};
}

async function activeOcean(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-read-'));
  const socketPath = join(directory, 'a.sock');
  const company = '示例乙企业有限公司';
  const raw = JSON.rawJSON;
  const ids = [accountId, readOnly, outside, missing];
  const indexOf = value => ids.indexOf(value);
  const objectId = (base, i) => String(BigInt(base) + BigInt(i));
  const grants = ids.map((id, i) => ({accountId: id, roomId: objectId(roomId, i), leaseId: String(970 + i)}));
  const devices = ids.map((id, i) => ({id: 'active' + i, tokenHash: hash(token + i),
    accountIds: [id], controlAccountIds: [id]}));
  const calls = [], issues = [], errors = [], holds = new Map();
  const settings = {denied: null, rejectPath: null, valid: true};
  const rejected = Promise.withResolvers(), resume = Promise.withResolvers();
  const socket = createSocketServer(stream => {
    stream.on('error', () => {});
    if (settings.stall) {
      stream.write('{"app_id":');
      stream.resume();
      return;
    }
    const payload = settings.payload ?? JSON.stringify({app_id: raw(orgbravoAppId), access_token: 'synthetic-read-only',
      access_token_expires_at: Date.now() + 30_000});
    if (!settings.delivery) return stream.end(payload);
    const delivery = settings.delivery;
    delete settings.delivery;
    stream.resume();
    delivery.then(() => stream.end(payload));
  });
  function result(path, query) {
    if (path === paths.grants) return {list: [{account_name: company, account_id: raw('9800000000000000001'),
      account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', is_valid: settings.valid}]};
    if (path === paths.enterprise) return {accounts: ids.map((id, i) => ({account_id: raw(id), name: '合成户' + i}))};
    if (path === paths.advertiser) return ids.map(id => ({id: raw(id), company: id === settings.excluded ? '其他企业' : company}));
    const page = rows => ({page_info: {...(query.has('page_info') ? JSON.parse(query.get('page_info')) :
      {page: Number(query.get('page')), page_size: Number(query.get('page_size'))}),
      total_number: rows.length, total_page: Number(rows.length > 0)}, [path === paths.report ? 'rows' : 'list']: rows});
    if (path === paths.costs) return page(query.get('account_ids').match(/\d+/gu).map(id =>
      ({account_id: raw(id), date: query.get('start_date'), cost: raw('2.00')})));
    const i = indexOf(query.get('advertiser_id'));
    assert.ok(i >= 0);
    if (path === paths.awemes) return page([{aweme_id: awemeId + i, auth_status: 'AUTHRIZED', aweme_name: '合成主播' + i}]);
    if (path === paths.rooms) return page([{room_id: raw(grants[i].roomId), anchor_id: raw(objectId(anchorId, i)),
      room_status: 'LIVING', room_create_time: '2026-12-12 09:59:55', fields: {std_ad_cost_amount_td: raw('2.00')}}]);
    if (path === paths.standard) return page([{project_id: raw(projectId), opt_status: 'ENABLE', aweme_id: awemeId + i}]);
    if (path === paths.tools) return {project_adjust_info: [{project_id: raw(projectId)}]};
    assert.ok([paths.report, paths.marketing, paths.parents, paths.audience].includes(path), path);
    return page([]);
  }
  const upstream = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'GET');
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname.slice('/open_api/'.length);
      calls.push(path);
      const hold = holds.get(path);
      if (hold && !hold.started) {
        hold.started = true;
        res.once('close', hold.closed.resolve);
        hold.entered.resolve();
        await hold.done.promise;
        if (res.destroyed) return;
      }
      if (path === settings.rejectPath) {
        settings.rejectPath = null;
        return res.writeHead(settings.denied).end();
      }
      if (path === settings.businessPath) {
        settings.businessPath = null;
        return res.end(JSON.stringify({code: settings.businessCode}));
      }
      res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({code: 0, data: result(path, url.searchParams)}));
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  function hold(path, late) {
    const gate = {entered: Promise.withResolvers(), closed: Promise.withResolvers(),
      done: Promise.withResolvers(), aborted: Promise.withResolvers(), late};
    holds.set(path, gate);
    return {entered: gate.entered.promise, closed: gate.closed.promise, aborted: gate.aborted.promise,
      release() { gate.done.resolve(); holds.delete(path); }};
  }
  t.after(async () => {
    resume.resolve();
    for (const gate of holds.values()) gate.done.resolve();
    upstream.closeAllConnections();
    await Promise.all([socket, upstream].map(service => new Promise(resolve => service.close(resolve))));
    await rm(directory, {recursive: true, force: true});
    assert.deepEqual(errors, []);
  });
  socket.listen(socketPath);
  upstream.listen(0, '127.0.0.1');
  await Promise.all([once(socket, 'listening'), once(upstream, 'listening')]);
  const transport = createOceanTransport({appId: orgbravoAppId, socketPath,
    root: 'http://127.0.0.1:' + upstream.address().port + '/open_api/', apiTimeoutMs: 6_000, grantTimeoutMs: 1_000,
    maxResponseBytes: 1_048_576, onIssue: issue => issues.push(issue)});
  const ocean = createOcean({async get(path, params, signal) {
    try {
      return await transport(path, params, signal);
    } catch (error) {
      if (error instanceof OceanAccessError && error.kind === 'http' && error.code === settings.denied) {
        rejected.resolve(error);
        await resume.promise;
      }
      const gate = holds.get(path);
      if (gate && signal.aborted && signal.reason === error) {
        gate.aborted.resolve(error);
        if (gate.late) await gate.done.promise;
      }
      throw error;
    }
  }});
  const fixture = await lab(t);
  const open = collectionAccountIds => fixture.start({ocean, devices, collectionAccountIds, write: fixture.write});
  const service = await open(ids);
  const {app, control, state} = service;
  await app.center.tick();
  assert.deepEqual(errors, []);
  const active = () => app.db.prepare('SELECT leaseId,leaseUntil FROM td_managed_lease WHERE leaseUntil IS NOT NULL ORDER BY leaseId')
    .all().map(row => ({...row}));
  for (const [i, grant] of grants.entries()) {
    const view = await state(token + i);
    assert.deepEqual(view.controlAccountIds, [grant.accountId]);
    assert.equal(view.accounts[0].stale, false);
    const claim = {action: 'claimManaged', ...grant, durationMinutes: 5, maxActions: 1,
      targets: [{edition: 'standard', id: projectId, enable: false, pause: true}]};
    assert.equal((await control(claim, 200, token + i)).leaseUntil, instant + 90_000);
  }
  const sendAll = (action, status) => Promise.all(grants.map((grant, i) => control({...grant, action}, status, token + i)));
  return {...fixture, ...service, hold, calls, issues, active, grants, sendAll, settings, ocean, transport, socket, socketPath,
    ids, open, rejected: rejected.promise, resume: resume.resolve};
}

function storedRows(db) {
  return ['account', 'watch', 'point', 'detail'].map(table =>
    db.prepare('SELECT count(*) AS n FROM td_center_' + table).get().n);
}

function storedCache(db) {
  return ['account', 'watch', 'point', 'detail'].map(table =>
    db.prepare('SELECT * FROM td_center_' + table + ' ORDER BY accountId, 1, 2').all());
}

async function assertIsolated({app, state, control}, before) {
  const hidden = await state(token + 0);
  assert.equal(hidden.health.directoryReady, false);
  for (const key of ['accounts', 'watch', 'rooms', 'controlAccountIds']) assert.deepEqual(hidden[key], []);
  await control(prepare('992', project), 403, token + 0);
  assert.deepEqual(storedCache(app.db), before);
}

function renewedGrant(fields) {
  return JSON.stringify({app_id: orgbravoAppId, access_token: 'synthetic-renewed-read',
    access_token_expires_at: Date.now() + 120_000, ...fields});
}

test('在途目录读取返回 40102，交付已换发同应用新令牌时撤租并隐藏数据，完整复核后保留关注', {timeout: 10_000}, async t => {
  const f = await activeOcean(t);
  await f.request('/api/watch', {accountIds: [accountId]}, 200, token + 0);
  const before = storedRows(f.app.db);
  const hold = f.hold(paths.grants, false);
  Object.assign(f.settings, {businessPath: paths.grants, businessCode: 40102});
  f.advance(60_001);
  const pending = f.app.center.tick();
  await hold.entered;
  const count = f.calls.length;
  const release = Promise.withResolvers();
  const connected = once(f.socket, 'connection');
  Object.assign(f.settings, {payload: renewedGrant(), delivery: release.promise});
  hold.release();
  await pending;
  assert.deepEqual(storedRows(f.app.db), before);
  const [stream] = await connected;
  const closed = once(stream, 'close');
  assert.deepEqual(f.active(), []);
  const hidden = await f.state(token + 0);
  assert.equal(hidden.health.directoryReady, false);
  for (const key of ['accounts', 'watch', 'rooms', 'controlAccountIds']) assert.deepEqual(hidden[key], []);
  await f.sendAll('renewManaged', 403);
  release.resolve();
  await closed;
  assert.equal(f.calls.length, count);
  assert.deepEqual(f.issues, [{path: paths.grants, category: 'business', code: 40102}]);
  assert.deepEqual(storedRows(f.app.db), before);
  assert.equal((await f.state(token + 0)).health.directoryReady, false);
  f.advance(5_000);
  await f.app.center.tick();
  const view = await f.state(token + 0);
  assert.equal(view.health.directoryReady, true);
  assert.deepEqual(view.watch, [accountId]);
  await f.sendAll('renewManaged', 409);
  assert.deepEqual(f.writes, []);
});

test('40102 后同令牌、有效期未延后、过期、应用不符、交付异常，以及其他授权拒绝均隔离缓存和关注、撤租并拒绝调控', {timeout: 15_000}, async t => {
  for (const [code, payload, stall] of [
    [40102, renewedGrant({access_token: 'synthetic-read-only'})],
    [40102, renewedGrant({access_token_expires_at: Date.now() + 10_000})],
    [40102, renewedGrant({access_token_expires_at: Date.now() - 1})],
    [40102, renewedGrant({app_id: '1'})],
    [40102, renewedGrant({extra: 1})], [40102, ''], [40102, '{"app_id":'], [40102, '', true],
    [40101, renewedGrant()], [40103, renewedGrant()], [40104, renewedGrant()], [40105, renewedGrant()],
  ]) {
    const f = await activeOcean(t);
    await f.request('/api/watch', {accountIds: [accountId]}, 200, token + 0);
    const before = storedCache(f.app.db);
    const hold = f.hold(paths.grants, false);
    Object.assign(f.settings, {businessPath: paths.grants, businessCode: code});
    f.advance(60_001);
    const pending = f.app.center.tick();
    await hold.entered;
    const count = f.calls.length;
    const checked = Promise.withResolvers();
    let attempts = 0;
    f.socket.on('connection', stream => {
      attempts++;
      stream.once('close', checked.resolve);
    });
    Object.assign(f.settings, {payload, stall});
    hold.release();
    await pending;
    if (code === 40102) await checked.promise;
    assert.equal(attempts, Number(code === 40102));
    await assertIsolated(f, before);
    assert.equal(f.calls.length, count);
    assert.deepEqual(f.active(), []);
    assert.equal((await f.state(token + 0)).health.directoryReady, false);
    assert.deepEqual(f.writes, []);
  }
});

test('智擎项目写前核对收到 40102 立即拒绝，不等待交付复核，迟到的旧复核失败不清理新目录', {timeout: 10_000}, async t => {
  const f = await activeOcean(t);
  await f.control({...f.grants[0], action: 'releaseManaged'}, 200, token + 0);
  const ticket = await f.control(prepare('991', project), 200, token + 0);
  const before = storedRows(f.app.db);
  const hold = f.hold(paths.standard, false);
  const audience = f.hold(paths.audience, false);
  Object.assign(f.settings, {businessPath: paths.standard, businessCode: 40102});
  const pending = f.control(commit(ticket.requestId), 403, token + 0);
  await Promise.all([hold.entered, audience.entered]);
  const release = Promise.withResolvers();
  const connected = once(f.socket, 'connection');
  Object.assign(f.settings, {payload: '', delivery: release.promise});
  hold.release();
  const [stream] = await connected;
  const closed = once(stream, 'close');
  await pending;
  const [error] = await Promise.all([audience.aborted, audience.closed]);
  audience.release();
  assert.ok(error instanceof OceanAccessError);
  assert.equal(error.kind, 'business');
  assert.equal(error.code, 40102);
  assert.equal(stream.destroyed, false);
  assert.deepEqual(f.active(), []);
  assert.deepEqual((await f.state(token + 0)).accounts, []);
  assert.deepEqual(storedRows(f.app.db), before);
  f.settings.payload = renewedGrant();
  f.advance(5_000);
  await f.app.center.tick();
  const current = storedRows(f.app.db);
  assert.deepEqual((await f.state(token + 0)).controlAccountIds, [accountId]);
  assert.equal(stream.destroyed, false);
  release.resolve();
  await closed;
  assert.deepEqual(storedRows(f.app.db), current);
  assert.deepEqual((await f.state(token + 0)).controlAccountIds, [accountId]);
  await f.sendAll('renewManaged', 409);
  assert.deepEqual(f.writes, []);
});

test('中心关闭时 40102 交付复核未完成，重启仍隔离未复核的缓存和关注', {timeout: 10_000}, async t => {
  const f = await activeOcean(t);
  await f.request('/api/watch', {accountIds: [accountId]}, 200, token + 0);
  const before = storedCache(f.app.db);
  const hold = f.hold(paths.grants, false);
  Object.assign(f.settings, {businessPath: paths.grants, businessCode: 40102});
  f.advance(60_001);
  const pending = f.app.center.tick();
  await hold.entered;
  const connected = once(f.socket, 'connection');
  f.settings.stall = true;
  hold.release();
  await connected;
  await pending;
  assert.deepEqual(storedCache(f.app.db), before);
  await f.app.close();
  Object.assign(f.settings, {stall: false, payload: ''});
  const restart = await f.open(f.ids);
  await restart.app.center.tick();
  await assertIsolated(restart, before);
  assert.deepEqual(f.writes, []);
});

for (const [stage, elapsed, stale] of [['目录复核', 60_001, false], ['日常采集', 35_000, true]]) {
  test(stage + '时授权交付套接字未就绪，隐藏快照并撤销租约，重新验权后保留本户历史和关注', {timeout: 10_000}, async t => {
    const f = await activeOcean(t);
    const {app, socket, socketPath} = f;
    await f.request('/api/watch', {accountIds: [accountId]}, 200, token + 0);
    const before = storedRows(app.db);
    assert.ok(before.every(n => n > 0));
    if (stale) await rename(socketPath, socketPath + '.stale');
    await new Promise(resolve => socket.close(resolve));
    if (stale) await rename(socketPath + '.stale', socketPath);
    f.advance(elapsed);
    await app.center.tick();
    const hidden = await f.state(token + 0);
    assert.equal(hidden.health.directoryReady, false);
    for (const key of ['accounts', 'watch', 'rooms', 'controlAccountIds']) assert.deepEqual(hidden[key], []);
    assert.deepEqual(f.active(), []);
    await f.sendAll('renewManaged', 403);
    await f.control(prepare('991', project), 403, token + 0);
    await f.control({action: 'creation', operation: 'list', accountId, roomId, edition: 'standard'}, 403, token + 0);
    await f.request('/api/watch', {accountIds: []}, 403, token + 0);
    assert.deepEqual(storedRows(app.db), before);
    if (stale) await rm(socketPath);
    socket.listen(socketPath);
    await once(socket, 'listening');
    f.advance(5_000);
    await app.center.tick();
    const restored = await f.state(token + 0);
    assert.equal(restored.health.directoryReady, true);
    assert.deepEqual(restored.watch, [accountId]);
    assert.deepEqual(restored.controlAccountIds, [accountId]);
    await f.sendAll('renewManaged', 409);
    assert.deepEqual(f.writes, []);
  });
}

for (const offline of [true, false]) {
  const failure = offline ? '授权交付套接字未就绪' : '交付内容无效';
  test('智擎项目写前核对时' + failure + '，立即隐藏快照并禁止再次授权', {timeout: 10_000}, async t => {
    const f = await activeOcean(t);
    await f.control({...f.grants[0], action: 'releaseManaged'}, 200, token + 0);
    const ticket = await f.control(prepare('991', project), 200, token + 0);
    const before = storedCache(f.app.db);
    if (offline) await new Promise(resolve => f.socket.close(resolve));
    else f.settings.payload = '{}';
    await f.control(commit(ticket.requestId), 403, token + 0);
    const hidden = await f.state(token + 0);
    assert.deepEqual(hidden.controlAccountIds, []);
    assert.equal(hidden.health.directoryReady, false);
    assert.deepEqual(hidden.accounts, []);
    assert.deepEqual(f.active(), []);
    await assertIsolated(f, before);
    assert.deepEqual(f.writes, []);
  });
}

test('重启后交付读取中途超时和零字节关闭均保留本地记录，重新核验开户主体后删除已转户的记录', {timeout: 10_000}, async t => {
  const f = await activeOcean(t);
  await f.request('/api/watch', {accountIds: [accountId]}, 200, token + 0);
  const before = storedRows(f.app.db);
  await f.app.close();
  f.settings.stall = true;
  const connected = once(f.socket, 'connection');
  const {app, state, control} = await f.open(f.ids);
  await connected;
  const hidden = async () => {
    const view = await state(token + 0);
    assert.equal(view.health.directoryReady, false);
    for (const key of ['accounts', 'rooms', 'watch', 'controlAccountIds']) assert.deepEqual(view[key], []);
    await control(prepare('991', project), 403, token + 0);
    assert.deepEqual(storedRows(app.db), before);
  };
  await hidden();
  await app.center.tick();
  await hidden();
  f.settings.stall = false;
  f.settings.payload = '';
  f.advance(5_000);
  await app.center.tick();
  await hidden();
  delete f.settings.payload;
  f.settings.excluded = accountId;
  f.advance(10_000);
  await app.center.tick();
  await hidden();
  await app.close();
  const retained = [readOnly, outside, missing];
  const narrowed = await f.open(retained);
  await narrowed.app.center.tick();
  const removed = await narrowed.state(token + 0);
  assert.equal(removed.health.directoryReady, true);
  assert.deepEqual(removed.watch, []);
  assert.deepEqual(removed.accounts, []);
  assert.deepEqual(removed.controlAccountIds, []);
  for (const table of ['account', 'watch', 'point', 'detail']) {
    assert.equal(narrowed.app.db.prepare('SELECT count(*) AS n FROM td_center_' + table + ' WHERE accountId=?').get(accountId).n, 0);
  }
  const scopes = ['', 'marketing', 'standard'];
  assert.deepEqual(storedRows(narrowed.app.db), [3, 0, retained.length * scopes.length, 3]);
  const points = narrowed.app.db.prepare('SELECT accountId, scope FROM td_center_point').all();
  for (const id of retained) {
    const rows = points.filter(row => row.accountId === id);
    assert.deepEqual(rows.map(row => row.scope.split(' ')[0]).sort(), scopes);
  }
  assert.deepEqual((await narrowed.state(token + 1)).controlAccountIds, [readOnly]);
});

test('收到非空残缺、非法、字段不符、错误应用或已过期的交付内容时隔离数据、禁止读取与调控', {timeout: 10_000}, async t => {
  const grant = {app_id: orgbravoAppId, access_token: 'synthetic-read-only', access_token_expires_at: Date.now() + 30_000};
  for (const payload of ['{"app_id":', 'invalid', JSON.stringify({...grant, extra: 1}),
    JSON.stringify({...grant, app_id: '1'}), JSON.stringify({...grant, access_token_expires_at: Date.now() - 1})]) {
    const f = await activeOcean(t);
    await f.request('/api/watch', {accountIds: [accountId]}, 200, token + 0);
    const before = storedCache(f.app.db);
    f.settings.payload = payload;
    f.advance(60_001);
    await f.app.center.tick();
    const view = await f.state(token + 0);
    assert.equal(view.health.directoryReady, false);
    assert.deepEqual(view.accounts, []);
    assert.deepEqual(view.controlAccountIds, []);
    assert.deepEqual(f.active(), []);
    await assertIsolated(f, before);
    assert.deepEqual(f.writes, []);
  }
});

test('真实采集切换目录中止旧代读取，四个有效租约跨两轮复核均可按期续租', {timeout: 20_000}, async t => {
  const f = await activeOcean(t);
  const {app, grants, active, state, control, sendAll} = f;
  for (const [round, path] of [paths.rooms, paths.costs].entries()) {
    const prior = active();
    const old = f.hold(path, round === 1);
    f.advance(35_000);
    const reading = app.center.tick();
    await old.entered;
    await reading;
    const directory = f.hold(paths.grants, false);
    f.advance(25_001);
    const checking = app.center.tick();
    await directory.entered;
    const [error] = await Promise.all([old.aborted, old.closed]);
    assert.ok(error instanceof OceanAccessError);
    assert.equal(error.kind, 'directoryChange');
    assert.equal(isDirectoryChange(f.ocean, error), true);
    assert.equal(isDirectoryChange(createOcean({get: f.transport}), error), false);
    assert.equal(isDirectoryChange(f.ocean, Object.assign(new OceanAccessError(error.message), {kind: error.kind})), false);
    assert.deepEqual((await state(token + 0)).controlAccountIds, []);
    assert.deepEqual(active(), prior);
    await control(prepare('980', project), 403, token + 0);
    const waiting = round ? [] : grants.map((grant, i) => control({...grant, action: 'renewManaged'}, 200, token + i));
    if (waiting.length) await assertWaiting(app, waiting);
    assert.deepEqual(active(), prior);
    directory.release();
    await checking;
    old.release();
    const renewed = round ? await sendAll('renewManaged', 200) : await Promise.all(waiting);
    const until = instant + 60_001 * (round + 1) + 90_000;
    assert.deepEqual(renewed, grants.map(grant => ({ok: true, ...grant, leaseUntil: until})));
    assert.deepEqual(active(), grants.map(({leaseId}) => ({leaseId, leaseUntil: until})));
    for (const [i, grant] of grants.entries()) {
      assert.deepEqual((await state(token + i)).controlAccountIds, [grant.accountId]);
    }
  }
  assert.equal(f.calls.filter(path => path === paths.grants).length, 3);
  assert.deepEqual(f.issues.map(({path, category}) => [path, category]),
    [[paths.rooms, 'directoryChange'], [paths.costs, 'directoryChange']]);
  await sendAll('releaseManaged', 200);
  assert.deepEqual(active(), []);
  assert.deepEqual(f.writes, []);
});

test('旧代消耗请求收到真实 HTTP 401 或 403，延迟传回至目录复核中或通过后仍立即撤销租约',
  {timeout: 15_000}, async t => {
    for (const status of [401, 403]) await t.test('HTTP ' + status, async t => {
      const f = await activeOcean(t);
      Object.assign(f.settings, {rejectPath: paths.costs, denied: status});
      f.advance(35_000);
      const reading = f.app.center.tick();
      const refused = await f.rejected;
      assert.equal(isDirectoryChange(f.ocean, refused), false);
      assert.equal(refused.code, status);
      await reading;
      assert.equal(f.active().length, 4);
      const directory = f.hold(paths.grants, false);
      f.advance(25_001);
      const checking = f.app.center.tick();
      await directory.entered;
      if (status === 403) {
        directory.release();
        await checking;
        assert.deepEqual((await f.state(token + 0)).controlAccountIds, [accountId]);
      }
      const waiting = status === 401 ? [f.control({...f.grants[0], action: 'renewManaged'}, 403, token + 0)] : [];
      if (waiting.length) await assertWaiting(f.app, waiting);
      f.resume();
      await Promise.all(waiting);
      const view = await f.state(token + 0);
      assert.deepEqual(view.controlAccountIds, []);
      assert.deepEqual(f.active(), []);
      if (status === 401) {
        directory.release();
        await checking;
      }
      assert.deepEqual(f.active(), []);
      await f.sendAll('renewManaged', status === 401 ? 409 : 403);
      assert.deepEqual(f.issues.map(({path, category, code}) => [path, category, code]), [[paths.costs, 'http', status]]);
      assert.deepEqual(f.writes, []);
    });
  });

test('切换目录中断旧明细后新工作台授权核验失败，停止等待和全部租约，恢复后旧授权仍失效',
  {timeout: 12_000}, async t => {
    const f = await activeOcean(t);
    const old = f.hold(paths.standard, false);
    f.advance(35_000);
    const reading = f.app.center.tick();
    await old.entered;
    await reading;
    const directory = f.hold(paths.grants, false);
    f.settings.valid = false;
    f.advance(25_001);
    const checking = f.app.center.tick();
    await directory.entered;
    await old.closed;
    assert.equal(isDirectoryChange(f.ocean, await old.aborted), true);
    old.release();
    assert.equal(f.active().length, 4);
    const renewing = f.control({...f.grants[0], action: 'renewManaged'}, 403, token + 0);
    await assertWaiting(f.app, [renewing]);
    directory.release();
    await Promise.all([checking, renewing]);
    assert.deepEqual(f.active(), []);
    assert.equal((await f.state(token + 0)).health.directoryReady, false);
    f.settings.valid = true;
    f.advance(6_000);
    await f.app.center.tick();
    assert.deepEqual((await f.state(token + 0)).controlAccountIds, [accountId]);
    await f.sendAll('renewManaged', 409);
    assert.deepEqual(f.active(), []);
    assert.deepEqual(f.writes, []);
  });

test('当前目录代次未变时即使收到同实例的切换错误也停止授权，跨代成功复核不恢复到期租约',
  {timeout: 12_000}, async t => {
    for (const mode of ['同代', '到期']) {
      const f = await activeOcean(t);
      const old = f.hold(paths.costs, false);
      f.advance(35_000);
      const reading = f.app.center.tick();
      await old.entered;
      await reading;
      if (mode === '到期') f.advance(55_000);
      const checking = mode === '同代' ? f.ocean.directory() : f.app.center.tick();
      assert.equal(isDirectoryChange(f.ocean, await old.aborted), true);
      await old.closed;
      old.release();
      await checking;
      const view = await f.state(token + 0);
      assert.deepEqual(view.controlAccountIds, mode === '同代' ? [] : [accountId]);
      await f.sendAll('renewManaged', mode === '同代' ? 403 : 409);
      assert.deepEqual(f.active(), []);
      assert.deepEqual(f.writes, []);
    }
  });

test('调控户是授权户的独立子集，默认只读且不继承输入对象的后续修改', async t => {
  const input = structuredClone(device);
  const grants = normalizeDevices([input, observer], false);
  input.controlAccountIds.push(readOnly);
  assert.deepEqual(grants.byId.get(device.id).controlAccountIds, [accountId, outside, missing]);
  assert.deepEqual(grants.byId.get(observer.id).controlAccountIds, []);
  for (const controlAccountIds of [undefined, null, true, [accountId, accountId], ['0'], [1], ['5'], Array(1)]) {
    assert.throws(() => normalizeDevices([{...device, controlAccountIds}], false), /调控户/u);
  }
  const fixture = await lab(t);
  await assert.rejects(fixture.start({write: true}), /启动参数无效/u);
  const cold = fixture.hold('directory');
  const {app, state, control, request} = await fixture.start({write: fixture.write});
  await cold.entered;
  assert.deepEqual((await state()).controlAccountIds, []);
  await control(history, 403);
  cold.release();
  await app.center.tick();
  for (const headers of [{}, {'X-Orgbravo-Detail': 'summary'}, {'X-Orgbravo-Detail': accountId}]) {
    const view = await state(token, headers);
    assert.deepEqual(view.accounts.map(row => row.accountId), [accountId, readOnly]);
    assert.deepEqual(view.controlAccountIds, [accountId]);
  }
  assert.deepEqual((await state(viewer)).controlAccountIds, []);
  assert.equal((await control({action: 'preview', ...project}, 200, viewer)).executable, false);
  await control(prepare('1', project), 403, viewer);
  for (const id of [readOnly, outside, missing]) {
    await control({...history, accountId: id}, 403);
    await control(prepare('2', {...task, accountId: id}), 403);
  }
  await request('/api/operation', prepare('3', project), 404, token);
  await control(prepare('3', project), 403, token, {Origin: app.url});
  await control(prepare('3', project), 403, token, {'Sec-Fetch-Site': 'same-origin'});
  await control({...prepare('3', project), deviceId: device.id}, 400);
  await control(prepare('3', {...task, rate: 12}), 400);
  await control(prepare('3', {...task, budgetFen: 100}), 400);
  await control('{"action":"history","accountId":"5","accountId":"' + accountId + '"}', 400);
  assert.deepEqual(await control(history), {ok: true, rows: []});
  assert.deepEqual(fixture.writes, []);
});

test('未配置写入接口时三类对象均拒绝正式调控，智擎项目不回退到旧浏览器许可', async t => {
  const fixture = await lab(t);
  const {app, control} = await fixture.start({});
  await app.center.tick();
  for (const [index, target] of [task, project, unit].entries()) {
    await control(prepare(String(10 + index), target), 503);
  }
  await control({action: 'permit', requestId: '11', observed: true}, 400);
  assert.deepEqual(await control(history), {ok: true, rows: []});
  assert.deepEqual(fixture.writes, []);
});

test('智擎项目预留后设备授权到期，即使已有请求号也不能提交或复核', async t => {
  const fixture = await lab(t);
  const expiresAt = instant + 2_500;
  const {app, control} = await fixture.start({devices: [{...device, expiresAt}], write: fixture.write});
  await app.center.tick();
  const ready = await control(prepare('11', project));
  assert.equal(ready.route, 'api');
  assert.equal(ready.state, 'prepared');
  fixture.advance(2_500);
  await control(commit('11'), 401);
  await control({action: 'review', requestId: '11'}, 401);
  await control(history, 401);
  assert.deepEqual(fixture.writes, []);
});

test('标准版单元、任务比例按原对象独立回读，重复提交、跨设备历史和只读订阅隔离', async t => {
  const fixture = await lab(t);
  const other = {...observer, controlAccountIds: [accountId]};
  const {app, control, request, state} = await fixture.start({devices: [device, other], write: fixture.write});
  await app.center.tick();
  await request('/api/watch', {accountIds: [accountId, readOnly]}, 200, token);
  await app.center.tick();
  const ready = await control(prepare('20', unit));
  assert.equal(ready.parentRequired, true);
  assert.equal(ready.projectId, parentId);
  assert.equal(ready.route, 'api');
  assert.equal(ready.state, 'prepared');
  await control(commit('20'), 400);
  await control({...commit('20'), confirmParentId: parentId}, 403, viewer);
  await control(prepare('21', project), 409, viewer);
  assert.deepEqual(fixture.writes, []);
  const confirm = {...commit('20'), confirmParentId: parentId};
  assert.equal((await control(confirm)).state, 'verified');
  assert.equal((await control(confirm)).state, 'verified');
  await app.center.tick();
  const initial = (await state()).accounts[0].detail;
  const row = initial.tasks[0];
  assert.deepEqual([initial.standard[0].bidFen, row.bidFen], [37_500, 46_875]);
  assert.deepEqual([row.settingType, row.cpaBidRate, row.deepBidRate, row.rate], ['RATIO', 25, null, 25]);
  assert.equal(row.cpaRateOnly, true);
  await control({...prepare('22', ratio), source: 'managed'}, 400);
  const price = await control(prepare('22', ratio));
  assert.equal(price.previous, 25);
  assert.equal((await control(commit('22'))).state, 'verified');
  await app.center.tick();
  const updated = (await state()).accounts[0].detail;
  assert.deepEqual(updated.standard[0], initial.standard[0]);
  assert.deepEqual(updated.tasks[0], {...row, rate: 35, cpaBidRate: 35, bidFen: 50_625});
  assert.deepEqual(fixture.writes, [
    {accountId, edition: 'marketing', id: unitId, projectId: parentId, layer: 'promotion', enabled: true},
    {accountId, edition: 'marketing', id: unitId, projectId: parentId, layer: 'project', enabled: true},
    {accountId, edition: 'task', id: taskId, projectId, layer: 'task', rate: 35},
  ]);
  assert.deepEqual((await control(history)).rows.map(item => item.requestId), ['22', '20']);
  assert.deepEqual(await control(history, 200, viewer), {ok: true, rows: []});
  assert.deepEqual((await state()).watch, [accountId, readOnly]);
  assert.ok(fixture.reads.filter(row => row.kind === 'detail').every(row =>
    row.input.length === 2 && row.input[1] === '2026-12-12'));
});

test('调控前后只按原计划读取开关，经营采集保留素材与财务明细，独立回读失败不回退', async t => {
  const fixture = await lab(t);
  fixture.detail.materials.push({id: '9500000000000000001', edition: 'standard', projectId, spendFen: 4321});
  await assert.rejects(fixture.start({ocean: {...fixture.controlOcean, controlDetail: null}}), /启动参数无效/u);
  const {app, control, request, state} = await fixture.start({ocean: fixture.controlOcean, write: fixture.write});
  await app.center.tick();
  assert.equal(fixture.signals.length, 0);
  const before = (await state()).accounts[0].detail;
  assert.equal(before.materials[0].spendFen, 4321);
  const marker = fixture.reads.length;
  await request('/api/controlDetail', {identity: task}, 404, token);
  await control({...prepare('25', task), identity: task}, 400);
  await control(prepare('25', task));
  assert.equal((await control(commit('25'))).state, 'verified');
  assert.deepEqual(fixture.reads.slice(marker).map(row => row.kind), ['controlDetail', 'controlDetail']);
  assert.equal(fixture.signals.length, 2);
  assert.ok(fixture.signals.every(signal => signal instanceof AbortSignal));
  for (const {input} of fixture.reads.slice(marker)) {
    const [id, day, identity] = input;
    assert.equal(id, accountId);
    assert.equal(day, '2026-12-12');
    assert.deepEqual(identity, {...task, projectId, company: 'orgbravo', awemeId, anchorId, startedAt: instant - 5_000,
      confirmAmounts: true});
  }
  assert.deepEqual((await state()).accounts[0].detail, before);
  await app.center.tick();
  const updated = (await state()).accounts[0].detail;
  assert.equal(updated.tasks[0].enabled, true);
  assert.deepEqual(updated.materials, before.materials);
  fixture.source.controlFailure = 503;
  const point = fixture.reads.length;
  await control(prepare('26', {...task, enabled: false}));
  assert.equal((await control(commit('26'))).state, 'failed');
  assert.deepEqual(fixture.reads.slice(point).map(row => row.kind), ['controlDetail']);
  assert.equal(fixture.writes.length, 1);
});

test('撤销设备控制户时立即中断正式回读，禁止使用经营快照继续确认', {timeout: 8_000}, async t => {
  const fixture = await lab(t);
  const {app, control} = await fixture.start({ocean: fixture.controlOcean, write: fixture.write});
  await app.center.tick();
  await control(prepare('27', task));
  const gate = fixture.hold('controlDetail');
  const pending = control(commit('27'), 401);
  await Promise.race([gate.entered, pending]);
  assert.equal(fixture.signals[0].aborted, false);
  app.replaceDevices([{...device, controlAccountIds: []}]);
  assert.equal(fixture.signals[0].aborted, true);
  await pending;
  gate.release();
  assert.deepEqual(fixture.writes, []);
});

test('正式确认等待超过十二秒仍可完成一次提交，未认证、错误及普通请求保持短超时', {timeout: 23_000}, async t => {
  const fixture = await lab(t);
  const {app, control, request, state} = await fixture.start({ocean: fixture.controlOcean, write: fixture.write});
  const current = observeConnections(t, app);
  await app.center.tick();
  await control(commit('28'), 401, replacement);
  assert.equal(current().initialTimeout, 12_000);
  await control(prepare('28', task));
  await control({...commit('28'), unknown: true}, 400);
  assert.equal(current().initialTimeout, 12_000);
  const gate = fixture.hold('controlDetail');
  const pending = request('/api/control', commit('28'), 200, token, {}, 20_000);
  await Promise.race([gate.entered, pending]);
  assert.equal(current().initialTimeout, 12_000);
  assert.equal(current().socket.timeout, 100_000);
  const timer = setTimeout(gate.release, 12_250);
  try {
    await control(commit('28'), 409);
    assert.equal((await pending).state, 'verified');
  } finally {
    clearTimeout(timer);
  }
  await state();
  assert.equal(current().initialTimeout, 12_000);
  assert.equal((await control(commit('28'))).state, 'verified');
  assert.deepEqual(fixture.writes.map(row => row.id), [taskId]);
});

test('智擎项目正式提交与原票据复核分别采用一百秒和三十秒的空闲超时', {timeout: 8_000}, async t => {
  const fixture = await lab(t);
  const {app, control} = await fixture.start({ocean: fixture.controlOcean, write: fixture.write});
  const current = observeConnections(t, app);
  await app.center.tick();
  await control(prepare('29', project));
  await control({action: 'permit', requestId: '29', observed: true}, 400);
  assert.equal(current().initialTimeout, 12_000);
  const sending = fixture.hold('write');
  const pending = control(commit('29'));
  await Promise.race([sending.entered, pending]);
  assert.equal(current().initialTimeout, 12_000);
  assert.equal(current().socket.timeout, 100_000);
  assert.equal(fixture.detail.standard[0].enabled, false);
  fixture.source.controlFailure = 503;
  sending.release();
  assert.equal((await pending).state, 'pending');
  assert.equal((await control(commit('29'))).state, 'pending');
  fixture.source.controlFailure = null;
  const reading = fixture.hold('controlDetail');
  const reviewing = control({action: 'review', requestId: '29'});
  await Promise.race([reading.entered, reviewing]);
  assert.equal(current().initialTimeout, 12_000);
  assert.equal(current().socket.timeout, 30_000);
  reading.release();
  assert.equal((await reviewing).state, 'verified');
  assert.equal((await control(commit('29'))).state, 'verified');
  assert.equal(fixture.signals.length, 3);
  assert.deepEqual(fixture.writes, [
    {accountId, edition: 'standard', id: projectId, projectId, layer: 'project', enabled: false},
  ]);
});

test('首层写入后连接空闲超时，原票据仅可复核且不再启动父项目', {timeout: 8_000}, async t => {
  const fixture = await lab(t);
  const {app, control} = await fixture.start({ocean: fixture.controlOcean, write: fixture.write});
  const current = observeConnections(t, app);
  await app.center.tick();
  await control(prepare('31', unit));
  const confirm = {...commit('31'), confirmParentId: parentId};
  const gate = fixture.hold('write');
  const pending = control(confirm);
  await Promise.race([gate.entered, pending]);
  const {socket} = current();
  assert.equal(socket.timeout, 100_000);
  const closed = once(socket, 'close');
  socket.setTimeout(50);
  await Promise.all([closed, assert.rejects(pending, TypeError)]);
  gate.release();
  assert.equal((await control(confirm)).state, 'pending');
  assert.equal((await control({action: 'review', requestId: '31'})).state, 'partial');
  assert.equal((await control(confirm)).state, 'partial');
  assert.deepEqual(fixture.writes.map(row => row.layer), ['promotion']);
});

test('比例模式缺失、深层比例混用或浅层比例不一致时拒绝预留', async t => {
  const fixture = await lab(t);
  const {app, control} = await fixture.start({write: fixture.write});
  await app.center.tick();
  const original = fixture.detail.tasks[0];
  for (const rate of [4, 51, 12.5, '25']) await control(prepare('30', {...ratio, rate}), 400);
  await control(prepare('30', {...ratio, cpaRateOnly: true}), 400);
  for (const change of [{settingType: 'ABSOLUTE'}, {settingType: undefined}, {settingType: 'OTHER'},
    {cpaRateOnly: false}, {cpaRateOnly: undefined}, {cpaRateOnly: 'true'}, {cpaBidRate: 30},
    {cpaBidRate: 51, rate: 51}, {deepBidRate: 20}, {deepBidRate: '未知'}, {deepBidRate: undefined}]) {
    fixture.detail.tasks[0] = {...original, ...change};
    app.center.refresh(device.id, [accountId], [accountId]);
    await app.center.tick();
    await control(prepare('30', ratio), 400);
  }
  assert.deepEqual((await control(history)).rows, []);
  assert.deepEqual(fixture.writes, []);
});

test('项目基价或任务原价不符、目标价非整分时拒绝预留，独立回读发现变价时停止提交', async t => {
  const fixture = await lab(t);
  const {app, control} = await fixture.start({ocean: fixture.controlOcean, write: fixture.write});
  const parent = fixture.detail.standard[0], item = fixture.detail.tasks[0];
  await app.center.tick();
  async function refresh(base, bid) {
    parent.bidFen = base;
    item.bidFen = bid;
    app.center.refresh(device.id, [accountId], [accountId]);
    await app.center.tick();
  }
  for (const [base, bid] of [[null, 46_875], [37_500, null], [37_500, 46_874], [37_501, 46_876],
    [100_000_000_000_000, 125_000_000_000_000]]) {
    await refresh(base, bid);
    await control(prepare('32', ratio), 400);
  }
  assert.deepEqual((await control(history)).rows, []);
  await refresh(37_500, 46_875);
  assert.equal((await control(prepare('32', ratio))).state, 'prepared');
  item.bidFen = 46_874;
  assert.equal((await control(commit('32'))).state, 'failed');
  await refresh(37_500, 46_875);
  assert.equal((await control(prepare('33', ratio))).state, 'prepared');
  parent.bidFen = 37_600;
  item.bidFen = 47_000;
  assert.equal((await control(commit('33'))).state, 'failed');
  assert.equal(fixture.signals.length, 2);
  assert.deepEqual(fixture.writes, []);
});

test('调幅后任务价格差一分或项目基价改变，按原请求保持待核并阻止重复写入', {timeout: 8_000}, async t => {
  const fixture = await lab(t);
  const {app, control} = await fixture.start({ocean: fixture.controlOcean, write: fixture.write});
  await app.center.tick();
  const parent = fixture.detail.standard[0], item = fixture.detail.tasks[0];
  const review = {action: 'review', requestId: '34'};
  await control(prepare('34', ratio));
  const gate = fixture.hold('write');
  const pending = control(commit('34'));
  await Promise.race([gate.entered, pending]);
  assert.deepEqual([parent.bidFen, item.bidFen, item.rate], [37_500, 50_625, 35]);
  item.bidFen = 50_624;
  gate.release();
  assert.equal((await pending).state, 'pending');
  assert.equal((await control(commit('34'))).state, 'pending');
  await control(prepare('35', task), 409);
  assert.equal((await control(review)).state, 'pending');
  parent.bidFen = 37_600;
  item.bidFen = 50_760;
  assert.equal((await control(review)).state, 'pending');
  parent.bidFen = 37_500;
  item.bidFen = 50_625;
  assert.equal((await control(review)).state, 'verified');
  assert.deepEqual(fixture.writes, [{accountId, edition: 'task', id: taskId, projectId, layer: 'task', rate: 35}]);
});

async function rateLab(t, orderCount) {
  const fixture = await lab(t);
  fixture.source.orderCount = orderCount;
  fixture.room.reportedSpendFen = 200;
  Object.assign(fixture.detail.standard[0], {budgetFen: 100_000, spendFen: 200});
  Object.assign(fixture.detail.tasks[0], {enabled: true, status: 'ADJUSTING', reasons: ['ENABLE'],
    budgetMode: 'BUDGET_MODE_SET', budgetFen: 50_000, spendFen: 120, paid: 1});
  const service = await fixture.start({write: fixture.write, ocean: fixture.controlOcean,
    orders: fixture.orders, orderNames: {[awemeId]: '合成业务名'}});
  await service.app.center.tick();
  const [room] = (await service.state()).rooms;
  assert.deepEqual([room.orderCount, room.ordersAt, room.sessionSpendFen, room.partial], [orderCount, instant, 200, false]);
  assert.deepEqual(room.costBasis, {firstAt: instant, through: instant, spendFen: 200, orderCount, unmatchedSpendFen: 0});
  const lease = {accountId, roomId, leaseId: '7101'};
  const claim = {action: 'claimManaged', ...lease, maxActions: 1, durationMinutes: 5,
    targets: [{edition: 'task', id: taskId, rateLimit: {from: 25, to: 30}}]};
  const reserve = {...prepare('36', {...ratio, rate: 30}), source: 'managed', leaseId: lease.leaseId};
  const lower = {...claim, targets: [{...claim.targets[0], rateLimit: {from: 25, to: 21}}]};
  return {...service, fixture, lease, claim, reserve, lower};
}

test('单户调幅托管拒绝未获整场授权的上调、越界目标与混合授权，仅可按指定百分比下调一次', async t => {
  const {app, control, state, fixture, lease, claim: raise, reserve: increase, lower: claim} = await rateLab(t, 2);
  await control(raise, 409);
  await control(increase, 409);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
  const reserve = {...increase, target: {...ratio, rate: 21}};
  const [item] = claim.targets;
  const toggle = {edition: 'task', id: taskId, enable: false, pause: true};
  for (const rateLimit of [{from: 25, to: 31}, {from: 25, to: 19}, {from: 25, to: 25},
    {from: 4, to: 9}, {from: 46, to: 51}, {from: 25, to: 29.5}, {from: 25, to: '30'}, {...item.rateLimit, bidFen: 1}]) {
    await control({...claim, targets: [{...item, rateLimit}]}, 400);
  }
  await control({...claim, maxActions: 2}, 400);
  for (const targets of [[item, toggle], [item, item], [{...item, ...toggle}], [{...item, edition: 'standard'}]]) {
    await control({...claim, targets}, 400);
  }
  await control({...claim, targets: [{...item, rateLimit: {from: 26, to: 30}}]}, 409);
  await control(reserve, 409);
  await control({...claim, leaseId: '7102', targets: [toggle]});
  await control({...reserve, leaseId: '7102'}, 409);
  await control({action: 'releaseManaged', ...lease, leaseId: '7102'});
  assert.deepEqual(await control(claim), {ok: true, ...lease, leaseUntil: instant + 90_000});
  await control({...reserve, source: 'manual'}, 400);
  await control(prepare('36', reserve.target), 409);
  for (const target of [task, {...task, enabled: false}, ratio, increase.target, {...ratio, rate: 29}, {...ratio, rate: 20},
    {...reserve.target, id: unitId}, {...reserve.target, roomId: anchorId}]) {
    await control({...reserve, target}, 409);
  }
  await control({...reserve, target: {...reserve.target, budgetFen: 1}}, 400);
  assert.deepEqual((await control(history)).rows, []);
  const prepared = await control(reserve);
  assert.deepEqual(prepared.target, reserve.target);
  assert.equal(prepared.previous, 25);
  assert.equal(prepared.parentRequired, false);
  assert.equal(prepared.source, 'managed');
  assert.equal(prepared.state, 'prepared');
  await control({...reserve, requestId: '37'}, 409);
  assert.deepEqual(fixture.writes, []);
  const receipt = await control(commit('36'));
  assert.equal(receipt.state, 'verified');
  assert.deepEqual(await control(commit('36')), receipt);
  assert.deepEqual(await control(reserve), receipt);
  await control({...reserve, requestId: '38'}, 409);
  await control({action: 'renewManaged', ...lease}, 409);
  assert.deepEqual((await control(history)).rows, [receipt]);
  assert.deepEqual(fixture.writes, [{accountId, edition: 'task', id: taskId, projectId, layer: 'task', rate: 21}]);
  assert.equal(fixture.signals.length, 2);
  await app.center.tick();
  const {tasks, standard} = (await state()).accounts[0].detail;
  assert.deepEqual([standard[0].enabled, standard[0].bidFen, standard[0].budgetFen], [true, 37_500, 100_000]);
  assert.deepEqual([tasks[0].enabled, tasks[0].rate, tasks[0].bidFen, tasks[0].budgetFen], [true, 21, 45_375, 50_000]);
});

test('整场未授权时拒绝单户托管上调，原设备人工确认同一上调目标仅执行一次', async t => {
  const {app, control, state, fixture, claim, reserve} = await rateLab(t, 2);
  await control(claim, 409);
  await control(reserve, 409);
  assert.deepEqual((await control(history)).rows, []);
  assert.deepEqual(fixture.writes, []);
  const manual = prepare(reserve.requestId, reserve.target);
  const prepared = await control(manual);
  assert.equal(prepared.previous, 25);
  assert.equal(prepared.source, 'manual');
  assert.equal(prepared.state, 'prepared');
  assert.deepEqual(prepared.target, reserve.target);
  const receipt = await control(commit(reserve.requestId));
  assert.equal(receipt.state, 'verified');
  assert.deepEqual(await control(commit(reserve.requestId)), receipt);
  assert.deepEqual(await control(manual), receipt);
  assert.deepEqual((await control(history)).rows, [receipt]);
  assert.deepEqual(fixture.writes, [{accountId, edition: 'task', id: taskId, projectId, layer: 'task', rate: 30}]);
  assert.equal(fixture.signals.length, 2);
  await app.center.tick();
  const {tasks, standard} = (await state()).accounts[0].detail;
  assert.deepEqual([standard[0].enabled, standard[0].bidFen, standard[0].budgetFen], [true, 37_500, 100_000]);
  assert.deepEqual([tasks[0].enabled, tasks[0].rate, tasks[0].bidFen, tasks[0].budgetFen], [true, 30, 48_750, 50_000]);
});

test('单户托管有同步实单仍不可擅自上调，日指标缺失、预算耗尽或开关已关时连下调也拒绝', async t => {
  const {app, control, state, fixture, claim, lease, lower} = await rateLab(t, 0);
  await control(claim, 409);
  fixture.source.orderCount = 2;
  fixture.advance(31_000);
  await app.center.tick();
  const [current] = (await state()).rooms;
  assert.deepEqual([current.orderCount, current.ordersAt, current.partial], [2, instant + 31_000, false]);
  const original = structuredClone(fixture.detail);
  const parent = fixture.detail.standard[0], item = fixture.detail.tasks[0];
  for (const [row, change] of [[parent, {enabled: false}], [parent, {budgetFen: 200}],
    [item, {enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE']}], [item, {paid: null}],
    [item, {spendFen: null}], [item, {budgetFen: 120}], [item, {bidFen: 46_874}]]) {
    Object.assign(row, change);
    app.center.refresh(device.id, [accountId], [accountId]);
    await app.center.tick();
    await control(claim, 409);
    await control(lower, 409);
    Object.assign(parent, original.standard[0]);
    Object.assign(item, original.tasks[0]);
  }
  app.center.refresh(device.id, [accountId], [accountId]);
  await app.center.tick();
  await control(claim, 409);
  assert.equal((await control(lower)).leaseId, lease.leaseId);
  await control({action: 'releaseManaged', ...lease});
  fixture.advance(1_000);
  fixture.room.reportedSpendFen = 201;
  app.center.refresh(device.id, [accountId], [accountId]);
  await app.center.tick();
  const [ahead] = (await state()).rooms;
  assert.deepEqual([ahead.orderCount, ahead.ordersAt, ahead.sessionSpendFen, ahead.partial],
    [2, instant + 31_000, 201, false]);
  assert.equal(ahead.spendByAccount[0].at, instant + 32_000);
  await control({...claim, leaseId: '7103'}, 409);
  assert.deepEqual(fixture.writes, []);
});

test('线上目录重查、异常和单户拒绝均停止授权，重新核实后旧预留仍失效', async t => {
  const fixture = await lab(t);
  const {app, control, state} = await fixture.start({write: fixture.write});
  await app.center.tick();
  assert.equal((await control(prepare('40', task))).state, 'prepared');
  const directory = fixture.hold('directory');
  fixture.advance(60_001);
  fixture.source.failDirectory = true;
  const syncing = app.center.tick();
  await directory.entered;
  assert.deepEqual((await state()).controlAccountIds, []);
  await control(commit('40'), 403);
  directory.release();
  await syncing;
  assert.deepEqual((await state()).controlAccountIds, []);
  await control(history, 403);
  fixture.source.failDirectory = false;
  fixture.advance(6_000);
  await app.center.tick();
  assert.deepEqual((await state()).controlAccountIds, [accountId]);
  assert.equal((await control(commit('40'))).state, 'cancelled');
  await control(prepare('41', task));
  fixture.source.denied = true;
  await control(commit('41'), 403);
  assert.deepEqual((await state()).controlAccountIds, []);
  await control(history, 403);
  fixture.source.denied = false;
  fixture.source.accounts = [readOnly];
  fixture.advance(60_001);
  await app.center.tick();
  const hidden = await state();
  assert.equal(hidden.health.directoryReady, false);
  assert.deepEqual(hidden.accounts, []);
  assert.deepEqual(hidden.controlAccountIds, []);
  await control(prepare('42', task), 403);
  await app.close();
  const narrowed = await fixture.start({collectionAccountIds: [readOnly], write: fixture.write});
  await narrowed.app.center.tick();
  const view = await narrowed.state();
  assert.equal(view.health.directoryReady, true);
  assert.deepEqual(view.accounts.map(row => row.accountId), [readOnly]);
  assert.deepEqual(view.controlAccountIds, []);
  await narrowed.control(prepare('42', task), 403);
  assert.deepEqual(fixture.writes, []);
});

test('已认证设备直连中心仍须核验配对实单，缺少配对时禁止开启和上调，仍可申请暂停', async t => {
  const {app, control, state, fixture, claim, reserve} = await rateLab(t, 2);
  fixture.source.omitBasis = true;
  fixture.advance(30_000);
  await app.center.tick();
  const [room] = (await state()).rooms;
  assert.deepEqual([room.costBasis, room.orderCount, room.sessionSpendFen, room.partial], [null, 2, 200, false]);
  await control(claim, 409);
  await control(reserve, 409);
  Object.assign(fixture.detail.tasks[0], {enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE']});
  app.center.refresh(device.id, [accountId], [accountId]);
  await app.center.tick();
  await control({...claimOriginal, targets: [{edition: 'task', id: taskId, enable: true, pause: false}]}, 409);
  const opening = {...prepare('819', task), source: 'managed', leaseId: original.leaseId};
  await control(opening, 409);
  await control(opening, 409);
  await control(renewOriginal, 409);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
  await control(claimOriginal);
  await control(renewOriginal);
  await control(opening, 409);
  assert.deepEqual((await control(history)).rows, []);
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(fixture.signals, []);
});

const detailHeader = {'X-Orgbravo-Detail': accountId};
const original = {accountId, roomId, leaseId: '8051'};
const claimOriginal = {action: 'claimManaged', ...original, durationMinutes: 5, maxActions: 1,
  targets: [{edition: 'standard', id: projectId, enable: false, pause: true}]};
const renewOriginal = {action: 'renewManaged', ...original};
const releaseOriginal = {action: 'releaseManaged', ...original};

test('旧端直连中心申请托管时明细满 90 秒即拒绝，115227 毫秒后显式刷新完成也不会自动创建租约', async t => {
  const fixture = await lab(t);
  const {app, control, state, request} = await fixture.start({write: fixture.write});
  await app.center.tick();
  const initialReads = fixture.reads.length;
  fixture.advance(90_000);
  await control(claimOriginal, 409);
  const leases = app.db.prepare('SELECT leaseId,leaseUntil FROM td_managed_lease');
  assert.deepEqual(leases.all(), []);
  fixture.advance(25_227);
  const old = await state(token, detailHeader);
  assert.deepEqual(old.controlAccountIds, [accountId]);
  assert.equal(old.accounts[0].stale, false);
  assert.equal(old.accounts[0].detailAt, instant);
  await control({...claimOriginal, leaseId: '8052'}, 409);
  await control(claimOriginal, 403, viewer);
  assert.equal(fixture.reads.length, initialReads);
  assert.deepEqual(leases.all(), []);
  const gate = fixture.hold('detail');
  assert.deepEqual(await request('/api/refresh', {accountIds: [accountId]}, 200, token), {ok: true});
  const collecting = app.center.tick();
  await gate.entered;
  fixture.advance(4_825);
  assert.deepEqual(leases.all(), []);
  gate.release();
  await collecting;
  assert.deepEqual(leases.all(), []);
  const current = await state(token, detailHeader);
  assert.equal(current.accounts[0].detailAt, instant + 120_052);
  assert.equal(current.accounts[0].stale, false);
  const before = fixture.reads.length;
  assert.equal((await control({...claimOriginal, leaseId: '8053'})).leaseUntil, instant + 210_052);
  await control({...releaseOriginal, leaseId: '8053'});
  assert.equal(fixture.reads.length, before);
  assert.deepEqual(leases.all().map(row => ({...row})), [{leaseId: '8053', leaseUntil: null}]);
  assert.deepEqual((await control(history)).rows, []);
  assert.deepEqual(fixture.writes, []);
});

async function reviewingDirectory(t, mode) {
  const fixture = await lab(t);
  const other = {...observer, id: 'other', controlAccountIds: [accountId], tokenHash: hash(replacement)};
  const operator = mode === '设备到期' ? {...device, expiresAt: instant + 61_000} : device;
  const service = await fixture.start({devices: [operator, other, observer], write: fixture.write});
  const {app, control} = service;
  await app.center.tick();
  const short = mode === '用户截止';
  if (short) fixture.advance(2_000);
  const receipt = await control({...claimOriginal, durationMinutes: short ? 1 : 5});
  const current = app.db.prepare('SELECT renewedAt,leaseUntil FROM td_managed_lease WHERE leaseId=?');
  const lease = () => ({...current.get(original.leaseId)});
  const before = lease();
  assert.equal(before.renewedAt, instant + (short ? 2_000 : 0));
  assert.equal(receipt.leaseUntil, Math.min(before.leaseUntil, operator.expiresAt ?? Infinity));
  const gate = fixture.hold('directory');
  if (mode === '目录撤户') fixture.source.accounts = [readOnly];
  if (mode === '目录失败') fixture.source.failDirectory = true;
  if (mode === '目录无效') fixture.source.accounts = Array(4_097).fill(accountId);
  if (mode === '单户拒绝') fixture.source.denied = true;
  fixture.advance(short ? 58_001 : 60_001);
  const tick = app.center.tick();
  await gate.entered;
  const finish = async () => {
    gate.release();
    await tick;
    assert.equal(fixture.reads.filter(row => row.kind === 'directory').length, 2);
    assert.deepEqual(fixture.writes, []);
  };
  return {...fixture, ...service, lease, before, finish};
}

async function assertWaiting(app, requests) {
  const start = channel('http.server.request.start');
  const port = Number(new URL(app.url).port);
  const arrived = Promise.withResolvers();
  const sockets = [];
  function capture({request}) {
    if (request.socket.localPort !== port) return;
    sockets.push(request.socket);
    if (sockets.length === requests.length) arrived.resolve();
  }
  start.subscribe(capture);
  try {
    const premature = Promise.race(requests).then(() => assert.fail('目录复核尚未结束，请求已提前返回'));
    await Promise.race([premature, arrived.promise.then(() => delay(30))]);
    return sockets;
  } finally {
    start.unsubscribe(capture);
  }
}

test('例行目录复核只等待原设备有效租约的续期和单户明细，其他调控及非托管查询仍立即返回', {timeout: 8_000}, async t => {
  const {app, state, control, lease, before, advance, finish, request} = await reviewingDirectory(t, '通过');
  const renewing = control(renewOriginal);
  const reading = state(token, detailHeader);
  const sockets = await assertWaiting(app, [renewing, reading]);
  for (const socket of sockets) assert.equal(socket.timeout, 12_000);
  for (const view of [await state(), await state(token, {'X-Orgbravo-Detail': 'summary'}),
    await state(token, {'X-Orgbravo-Detail': readOnly}), await state(viewer, detailHeader),
    await state(replacement, detailHeader)]) assert.deepEqual(view.controlAccountIds, []);
  await request('/api/state', undefined, 503, token, {'X-Orgbravo-Detail': 'archive.2026-12-11'});
  await request('/api/state', undefined, 401, 'unregistered', detailHeader);
  for (const body of [history, commit('881'), {action: 'permit', requestId: '881', observed: true},
    prepare('882', task), {...claimOriginal, leaseId: '8052'}, {...renewOriginal, leaseId: '8052'},
    {...releaseOriginal, roomId: '901'}]) await control(body, 403);
  await control(renewOriginal, 403, viewer);
  await control(renewOriginal, 403, replacement);
  await control(renewOriginal, 403, token, {'Sec-Fetch-Site': 'same-origin'});
  await control({...renewOriginal, extra: true}, 400);
  app.replaceDevices([device, observer]);
  assert.deepEqual(lease(), before);
  advance(2_000);
  await finish();
  const [receipt, view] = await Promise.all([renewing, reading]);
  assert.deepEqual(receipt, {ok: true, ...original, leaseUntil: instant + 152_001});
  assert.deepEqual(lease(), {renewedAt: instant + 62_001, leaseUntil: receipt.leaseUntil});
  assert.equal(view.health.directoryAt, instant + 62_001);
  assert.deepEqual(view.controlAccountIds, [accountId]);
  assert.equal(JSON.stringify(view).includes('leaseId'), false);
});

test('释放托管在当前目录复核通过后执行一次，原租约失效', {timeout: 8_000}, async t => {
  const {app, control, lease, before, finish} = await reviewingDirectory(t, '释放');
  const releasing = control(releaseOriginal);
  await assertWaiting(app, [releasing]);
  assert.deepEqual(lease(), before);
  await finish();
  assert.deepEqual(await releasing, {ok: true, ...original, leaseUntil: null});
  assert.deepEqual(lease(), {...before, leaseUntil: null});
  await control(renewOriginal, 409);
});

test('目录失败、撤户、设备撤权、令牌更换及原授权到期时拒绝等待中的续租与明细', {timeout: 15_000}, async t => {
  for (const [mode, status] of [['目录失败', 403], ['目录无效', 403], ['目录撤户', 403], ['单户拒绝', 403],
    ['设备撤权', 401], ['令牌更换', 401], ['设备到期', 401], ['租约到期', 409], ['用户截止', 409], ['回拨', 409]]) {
    const {app, control, request, lease, before, advance, finish, state} = await reviewingDirectory(t, mode);
    const renewing = control(renewOriginal, status);
    const reading = request('/api/state', undefined, status, token, detailHeader);
    await assertWaiting(app, [renewing, reading]);
    assert.deepEqual(lease(), before, mode);
    if (mode === '设备撤权') app.replaceDevices([{...device, controlAccountIds: []}, observer]);
    if (mode === '令牌更换') app.replaceDevices([{...device, tokenHash: hash(replacement)}, observer]);
    if (mode === '设备到期' || mode === '用户截止') advance(2_000);
    if (mode === '租约到期') advance(30_000);
    if (mode === '回拨') advance(-1_000);
    if (mode === '设备撤权' || mode === '令牌更换') await Promise.all([renewing, reading]);
    await finish();
    await Promise.all([renewing, reading]);
    assert.equal(lease().renewedAt, before.renewedAt, mode);
    if (status !== 409) assert.equal(lease().leaseUntil, null, mode);
    if (status === 403) assert.deepEqual((await state()).controlAccountIds, [], mode);
  }
});

test('目录复核期间连接中断时移除等待，目录通过后不续租也不释放', {timeout: 8_000}, async t => {
  const {app, lease, before, finish} = await reviewingDirectory(t, '断开');
  const controller = new AbortController();
  const requests = [renewOriginal, releaseOriginal].map(body => fetch(app.url + '/api/control', {
    method: 'POST', headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
    body: JSON.stringify(body), signal: controller.signal, redirect: 'error',
  }));
  const sockets = await assertWaiting(app, requests);
  const closed = sockets.map(socket => once(socket, 'close'));
  controller.abort();
  await Promise.all(requests.map(response => assert.rejects(response, {name: 'AbortError'})));
  await Promise.all(closed);
  await finish();
  assert.deepEqual(lease(), before);
});

test('停服立即拒绝等待中的原请求，目录迟到不恢复会话', {timeout: 8_000}, async t => {
  const {app, control, request, finish} = await reviewingDirectory(t, '关闭');
  const renewing = control(renewOriginal, 503);
  const reading = request('/api/state', undefined, 503, token, detailHeader);
  await assertWaiting(app, [renewing, reading]);
  const closing = app.close();
  await Promise.all([renewing, reading]);
  await finish();
  await closing;
});

test('目录超过十秒仍未返回时结束等待，迟到结果不触发续租', {timeout: 20_000}, async t => {
  const {request, lease, before, finish} = await reviewingDirectory(t, '超时');
  const start = performance.now();
  await Promise.all([request('/api/control', renewOriginal, 403, token, {}, 14_000),
    request('/api/state', undefined, 403, token, detailHeader, 14_000)]);
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 9_900 && elapsed < 12_000, String(elapsed));
  assert.deepEqual(lease(), before);
  await finish();
  assert.deepEqual(lease(), before);
});

test('相同编号替换令牌会立即中止提交前的核对，新设备无法继承原票据', {timeout: 8_000}, async t => {
  const fixture = await lab(t);
  const {app, control, state} = await fixture.start({write: fixture.write});
  await app.center.tick();
  await control(prepare('50', task));
  const gate = fixture.hold('detail');
  const pending = control(commit('50'), 401);
  await Promise.race([gate.entered, pending]);
  app.replaceDevices([{...device, tokenHash: hash(replacement)}]);
  await pending;
  gate.release();
  await control(history, 401);
  assert.deepEqual((await state(replacement)).controlAccountIds, [accountId]);
  assert.deepEqual((await control(history, 200, replacement)).rows, []);
  await control(commit('50'), 403, replacement);
  assert.equal((await control(prepare('51', task), 200, replacement)).state, 'prepared');
  app.replaceDevices([device]);
  assert.equal((await control(commit('50'))).state, 'cancelled');
  assert.deepEqual(fixture.writes, []);
});

test('重载只撤销发生变化的设备权限，其余设备仍可确认本机已预留的操作', async t => {
  const fixture = await lab(t);
  const other = {...observer, controlAccountIds: [accountId]};
  const {app, control} = await fixture.start({devices: [device, other], write: fixture.write});
  await app.center.tick();
  await control(prepare('55', task), 200, viewer);
  await control(history);
  app.replaceDevices([{...device, controlAccountIds: []}, structuredClone(other)]);
  await control(history, 403);
  assert.equal((await control(commit('55'), 200, viewer)).state, 'verified');
  assert.deepEqual(fixture.writes.map(row => row.id), [taskId]);
});

test('空设备名单和只读设备不创建托管会话，公网不能声明优先户或读取名单', async t => {
  const fixture = await lab(t);
  for (const collectionAccountIds of [undefined, []]) {
    await assert.rejects(fixture.start({devices: [], collectionAccountIds}), /启动参数无效/u);
  }
  assert.deepEqual(fixture.reads, []);
  const {app, request, state, control} = await fixture.start({devices: [], collectionAccountIds: fixture.source.accounts});
  const table = app.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='td_managed_lease'");
  await app.center.tick();
  assert.equal(table.get().n, 0);
  assert.deepEqual(fixture.reads.find(row => row.kind === 'costs').input[0], fixture.source.accounts);
  await request('/api/state', undefined, 401, viewer);
  app.replaceDevices([observer]);
  fixture.advance(60_001);
  await app.center.tick();
  const view = await state(viewer);
  assert.deepEqual(view.controlAccountIds, []);
  assert.ok(view.accounts.some(row => row.accountId === accountId));
  assert.equal(JSON.stringify(view).includes('managedAccounts'), false);
  await control({action: 'managedAccounts'}, 403, viewer);
  await request('/api/managedAccounts', undefined, 404, viewer);
  await request('/api/watch', {accountIds: [], managedAccounts: [accountId]}, 400, viewer);
  await request('/api/refresh', {accountIds: [], managedAccounts: [accountId]}, 400, viewer);
  await app.center.tick();
  assert.equal(table.get().n, 0);
  app.replaceDevices([device, observer]);
  fixture.advance(60_001);
  await app.center.tick();
  assert.deepEqual((await state()).controlAccountIds, [accountId, outside]);
  await control(renewOriginal, 409);
  await control({...renewOriginal, leaseId: 9}, 400);
  await control(releaseOriginal, 409);
  await control({...releaseOriginal, accountId: readOnly}, 403);
  assert.equal(table.get().n, 0);
  assert.deepEqual(fixture.writes, []);
});

test('中心仅优先采集有效租约的明细，续租后保持优先，释放、换权、到期和重启均恢复原顺序',
  {timeout: 30_000}, async t => {
    const ids = Array.from({length: 98}, (_, i) => String(9_000_000_000_000_000_000n + BigInt(i)));
    const secondId = '9100000000000000009', secondRoom = '9200000000000000009';
    const all = [...ids, accountId, secondId, '9900000000000000001'];
    const lease = {roomId, accountId, leaseId: '7901'};
    const claim = {...claimOriginal, ...lease};
    for (const mode of ['无托管', '续租', '释放', '换权', '设备到期', '租约到期', '重启', '两台设备', '撤回一台']) {
      const fixture = await lab(t);
      fixture.source.accounts = all;
      fixture.source.rooms.set(secondId, {...fixture.room, roomId: secondRoom, name: '合成第二场'});
      const operator = {...device, accountIds: [accountId], controlAccountIds: [accountId]};
      const other = {...observer, accountIds: [secondId], controlAccountIds: [secondId]};
      const paired = mode === '两台设备' || mode === '撤回一台';
      const second = {accountId: secondId, roomId: secondRoom, leaseId: '7902'};
      if (mode === '设备到期') operator.expiresAt = instant + 95_000;
      const options = {collectionAccountIds: all, devices: [operator, other], write: fixture.write};
      const service = await fixture.start(options);
      const {control, state} = service;
      let {app} = service;
      for (let i = 0; i < 16; i++) await app.center.tick();
      assert.equal((await state()).accounts[0].detailAt, instant, mode);
      const warmed = fixture.reads.filter(row => row.kind === 'detail').map(row => row.input[0]);
      assert.deepEqual(new Set(warmed), new Set(all), mode);
      const start = fixture.reads.length;
      if (mode !== '无托管') {
        assert.equal((await control(claim)).leaseUntil, instant + 90_000);
        if (paired) assert.equal((await control({...claim, ...second}, 200, viewer)).leaseUntil, instant + 90_000);
        const view = await state();
        assert.doesNotMatch(JSON.stringify(view), /managedAccounts|leaseId|leaseUntil/u);
      }
      fixture.advance(30_000);
      if (mode !== '无托管' && mode !== '租约到期') {
        const {leaseUntil} = await control({action: 'renewManaged', ...lease});
        assert.equal(leaseUntil, operator.expiresAt ?? instant + 120_000);
        if (paired) await control({action: 'renewManaged', ...second}, 200, viewer);
      }
      if (mode === '释放') await control({action: 'releaseManaged', ...lease});
      if (mode === '换权') app.replaceDevices([{...operator, tokenHash: hash(replacement)}, other]);
      if (mode === '续租') app.replaceDevices([structuredClone(operator), observer]);
      if (mode === '撤回一台') app.replaceDevices([{...operator, controlAccountIds: []}, structuredClone(other)]);
      assert.equal(fixture.reads.length, start, mode);
      if (mode === '重启') await app.close();
      fixture.advance(65_000);
      if (mode === '重启') app = (await fixture.start(options)).app;
      await app.center.tick();
      const reads = fixture.reads.slice(start);
      const details = reads.filter(row => row.kind === 'detail').map(row => row.input[0]);
      assert.equal(details.length, 8, mode);
      assert.equal(new Set(details).size, details.length, mode);
      assert.equal(details.includes(accountId), mode === '续租' || mode === '两台设备', mode);
      assert.equal(details.includes(secondId), paired, mode);
      const costs = reads.filter(row => row.kind === 'costs').flatMap(row => row.input[0]);
      assert.equal(costs.length, all.length, mode);
      assert.deepEqual(new Set(costs), new Set(all), mode);
      assert.equal(reads.filter(row => row.kind === 'directory').length, 1, mode);
      assert.equal(reads.some(row => row.kind === 'controlDetail'), false);
      assert.deepEqual(fixture.writes, []);
      assert.equal(app.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
      await app.close();
    }
  });

test('同户托管授权由中心排他校验，设备到期后释放占用，其他设备可重新申请', async t => {
  const fixture = await lab(t);
  const expiresAt = instant + 5_000;
  const other = {...observer, controlAccountIds: [accountId]};
  const {app, control} = await fixture.start({devices: [{...device, expiresAt}, other], write: fixture.write});
  await app.center.tick();
  const lease = {roomId, accountId, leaseId: '7001'};
  const claim = {...claimOriginal, ...lease};
  const next = {...claim, leaseId: '7002'};
  await control({...claim, deviceId: other.id}, 400);
  assert.deepEqual(await control(claim), {ok: true, ...lease, leaseUntil: expiresAt});
  await control(next, 409, viewer);
  await control({action: 'renewManaged', ...lease}, 409, viewer);
  await control(prepare('70', project), 409, viewer);
  await control(prepare('71', task), 409, viewer);
  fixture.advance(5_000);
  await control({action: 'renewManaged', ...lease}, 401);
  const result = await control(next, 200, viewer);
  assert.equal(result.leaseId, next.leaseId);
  assert.equal(result.leaseUntil, expiresAt + 90_000);
  const release = {action: 'releaseManaged', ...lease, leaseId: next.leaseId};
  assert.equal((await control(release, 200, viewer)).leaseUntil, null);
  assert.equal((await control(prepare('72', task), 200, viewer)).state, 'prepared');
  assert.deepEqual(fixture.writes, []);
});

test('线上目录撤户立即终止仍在核对的请求，迟到的原值回包不触发提交', {timeout: 8_000}, async t => {
  const fixture = await lab(t);
  const {app, control, state} = await fixture.start({write: fixture.write});
  await app.center.tick();
  await control(prepare('56', task));
  const gate = fixture.hold('detail');
  const pending = control(commit('56'), 403);
  await Promise.race([gate.entered, pending]);
  fixture.source.accounts = [readOnly];
  fixture.advance(60_001);
  await Promise.all([app.center.tick(), pending]);
  gate.release();
  assert.deepEqual((await state()).controlAccountIds, []);
  await control(commit('56'), 403);
  assert.deepEqual(fixture.writes, []);
});

test('独立回读期间设备到期，失效请求不再进入写入接口', {timeout: 8_000}, async t => {
  const fixture = await lab(t);
  const {app, control} = await fixture.start({devices: [{...device, expiresAt: instant + 1_000}], write: fixture.write});
  await app.center.tick();
  await control(prepare('52', task));
  const gate = fixture.hold('detail');
  const pending = control(commit('52'), 401);
  await Promise.race([gate.entered, pending]);
  fixture.advance(1_000);
  gate.release();
  await pending;
  await control(history, 401);
  app.replaceDevices([device]);
  assert.equal((await control(commit('52'))).state, 'cancelled');
  assert.deepEqual(fixture.writes, []);
});

test('提交前客户端连接中断，中心取消原请求并释放本户预留', {timeout: 8_000}, async t => {
  const fixture = await lab(t);
  const {app, control} = await fixture.start({write: fixture.write});
  await app.center.tick();
  await control(prepare('53', task));
  const gate = fixture.hold('detail');
  const controller = new AbortController();
  const pending = fetch(app.url + '/api/control', {method: 'POST', redirect: 'error', signal: controller.signal,
    headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'}, body: JSON.stringify(commit('53'))});
  await Promise.race([gate.entered, pending]);
  controller.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  const end = Date.now() + 2_000;
  while ((await control(history)).rows[0].state !== 'cancelled') {
    assert.ok(Date.now() < end, '连接中断后未撤销原请求');
    await delay(5);
  }
  gate.release();
  assert.equal((await control(prepare('54', task))).state, 'prepared');
  assert.deepEqual(fixture.writes, []);
});

test('首层已提交时撤权只保留待核回执，恢复权限后复核原请求不再启动父项目', {timeout: 8_000}, async t => {
  const fixture = await lab(t);
  const {app, control, state} = await fixture.start({write: fixture.write});
  await app.center.tick();
  await control(prepare('60', unit));
  const gate = fixture.hold('write');
  const confirm = {...commit('60'), confirmParentId: parentId};
  const pending = control(confirm, 401);
  await Promise.race([gate.entered, pending]);
  app.replaceDevices([{...device, controlAccountIds: []}]);
  await pending;
  gate.release();
  assert.deepEqual((await state()).controlAccountIds, []);
  await control(confirm, 403);
  await control(history, 403);
  app.replaceDevices([device]);
  assert.equal((await control(history)).rows[0].state, 'pending');
  assert.equal((await control(confirm)).state, 'pending');
  assert.equal((await control({action: 'review', requestId: '60'})).state, 'partial');
  assert.equal(fixture.detail.marketing[0].parentEnabled, false);
  assert.deepEqual(fixture.writes.map(row => row.layer), ['promotion']);
});

test('停服中止在途提交并取消未提交的预留，重启后按原票据复核', {timeout: 8_000}, async t => {
  const fixture = await lab(t);
  const options = {write: fixture.write};
  const {app, control} = await fixture.start(options);
  await app.center.tick();
  await control(prepare('70', task));
  const gate = fixture.hold('write');
  const pending = control(commit('70'), 503);
  await Promise.race([gate.entered, pending]);
  await Promise.all([app.close(), app.close(), pending]);
  gate.release();
  const restart = await fixture.start(options);
  await restart.app.center.tick();
  assert.equal((await restart.control(commit('70'))).state, 'pending');
  assert.equal((await restart.control({action: 'review', requestId: '70'})).state, 'verified');
  await restart.app.center.tick();
  assert.equal((await restart.control(prepare('71', project))).state, 'prepared');
  await restart.app.close();
  const restored = await fixture.start(options);
  await restored.app.center.tick();
  assert.equal((await restored.control(commit('71'))).state, 'cancelled');
  assert.deepEqual(fixture.writes.map(row => row.layer), ['task']);
});
