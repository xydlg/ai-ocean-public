import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createServer as createSocketServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {oceanPaths as paths} from '../src/orgbravo/ocean-data.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {roomCosts} from '../src/orgbravo/web/insights.js';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const start = Date.parse('2026-12-14T12:00:00+08:00');
const openedAt = start - 600_000;
const all = demoAccounts.map(row => row.accountId);
const [a, b, c] = all;
const first = demoAccounts[0].host.awemeId, ended = demoAccounts[2].host.awemeId, spare = 'demo_qiuyue';
const mainProject = '999105000000000001', spareProject = '999108000000000001';
const secondProject = '999105000000000002';
const ordersPath = 'demo-orders';
const catalog = new Set([paths.grants, paths.enterprise, paths.advertiser, paths.awemes]);
const details = [paths.standard, paths.marketing, paths.parents, paths.report, paths.audience, paths.tools];
const localTime = at => new Date(at + 28_800_000).toISOString().slice(0, 19).replace('T', ' ');

async function fixture(t, liveSelection) {
  const directory = await mkdtemp(join(tmpdir(), 'td-selection-'));
  const token = randomUUID(), tokenHash = createHash('sha256').update(token).digest('hex');
  const devices = [{id: 'admin', tokenHash, accountIds: all, controlAccountIds: all}];
  const data = {at: start, accounts: all, status: {}, calls: []};
  const now = () => data.at;
  const demo = await startDemoSources({now, openedAt, standalone: true});
  let app, gate, launched = 0;
  const errors = [];
  const socketPath = join(directory, 'write.sock');
  const broker = createSocketServer(socket => {
    errors.push(new Error('保存采集范围不应请求调控凭据'));
    socket.end(JSON.stringify({app_id: orgbravoAppId, access_token: randomUUID(), access_token_expires_at: now() + 60_000}));
  });
  const provider = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'GET');
      const url = new URL(req.url, demo.url);
      assert.equal(url.origin, demo.url);
      const path = url.pathname.slice(1), params = JSON.parse(url.searchParams.get('params'));
      const call = {path, params, index: Number(url.searchParams.get('index'))};
      data.calls.push(call);
      if (path === paths.rooms && data.failRooms) return res.writeHead(503).end();
      const reply = await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(5000)});
      assert.equal(reply.status, 200, path);
      const body = await reply.json();
      if (path === paths.enterprise) body.accounts = body.accounts.filter(row => data.accounts.includes(row.account_id));
      if (path === paths.awemes && params.advertiser_id === a && data.unlinked) {
        body.list = body.list.filter(row => row.aweme_id !== first);
        body.page_info.total_number = body.list.length;
      }
      if (path === paths.standard && data.project !== undefined) {
        if (data.project === null) {
          body.list.shift();
          body.page_info.total_number = body.list.length;
        } else {
          delete body.list[0].native_setting;
          Object.assign(body.list[0], data.project);
        }
      }
      if (path === paths.rooms) {
        call.spend = new Map(body.list.map(row => [row.room_id, row.fields.std_ad_cost_amount_td]));
        for (const row of body.list) {
          const status = data.status[row.aweme_id];
          if (status) {
            row.room_status = status;
            row.room_finish_time = status === 'END' && data.endedAt ? localTime(data.endedAt) : null;
          }
          if (data.noStart) row.room_create_time = null;
        }
      }
      if (gate?.path === path) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(body));
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  t.after(async () => {
    gate?.release.resolve();
    try {
      if (app) assert.equal(app.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
    } finally {
      await app?.close();
      provider.closeAllConnections();
      await Promise.all([provider, broker].map(server => new Promise(resolve => server.close(resolve))));
      await demo.close();
      await rm(directory, {recursive: true, force: true});
    }
    assert.deepEqual(errors, []);
  });
  provider.listen(0, '127.0.0.1');
  broker.listen(socketPath);
  await Promise.all([once(provider, 'listening'), once(broker, 'listening')]);
  const write = createLoopbackWriter({appId: orgbravoAppId, socketPath, now, port: provider.address().port});
  async function get(path, params, signal, cutoffs) {
    const url = new URL('http://127.0.0.1:' + provider.address().port + '/' + path);
    url.searchParams.set('index', String(++launched));
    url.searchParams.set('params', JSON.stringify(params));
    if (cutoffs) url.searchParams.set('cutoffs', JSON.stringify(cutoffs));
    const response = await fetch(url, {signal: signal ?? AbortSignal.timeout(5000), redirect: 'error'});
    if (!response.ok) throw Object.assign(new Error('企业乙回环服务读取失败'), {statusCode: response.status});
    return response.json();
  }
  async function open(enabled, collectionAccountIds) {
    await app?.close();
    app = await startCenter({directory, devices, adminDeviceIds: ['admin'], collectionAccountIds,
      intervalMs: 3_600_000, now, liveSelection: enabled, ocean: createOcean({get}),
      orderNames: demoAnchorLabels, orders: (queries, signal, cutoffs) => get(ordersPath, queries, signal, cutoffs), write});
    await app.center.tick();
  }
  async function request(path, body, detail, expectedStatus = 200) {
    const headers = {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'};
    if (detail) headers['X-Orgbravo-Detail'] = detail;
    const response = await fetch(app.url + '/api/' + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body), headers, signal: AbortSignal.timeout(5000),
    });
    const result = await response.json();
    assert.equal(response.status, expectedStatus, path + ' ' + (result.error ?? ''));
    return result;
  }
  function workspace(domain, input, status) {
    return request('control', {action: 'workspace', domain, request: input}, undefined, status);
  }
  async function selection(input) {
    const reply = await workspace('selection', input, 200);
    assert.equal(reply.ok, true);
    return reply.data;
  }
  async function tick(elapsed) {
    data.at += elapsed;
    await app.center.tick();
  }
  async function during(path, work) {
    gate = {path, entered: Promise.withResolvers(), release: Promise.withResolvers()};
    const round = tick(1000);
    try {
      await Promise.race([gate.entered.promise, round.then(() => assert.fail('本轮未收到 ' + path))]);
      await work();
      return launched;
    } finally {
      gate.release.resolve();
      gate = undefined;
      await round;
    }
  }
  await open(liveSelection, all);
  return {data, tick, during, workspace, restart: () => open(true, all), changeScope: ids => open(true, ids), get app() { return app; },
    list: () => selection({action: 'list'}),
    save: (version, awemeId, enabled, accountIds) => selection({action: 'save', version, awemeId, enabled, accountIds}),
    state: (detail, status) => request('state', undefined, detail, status),
    catalog: () => selection({action: 'catalog'}),
    async requestAll(accountIds, ...operations) {
      for (const path of operations) {
        if (accountIds.length < all.length) await request(path, {accountIds: all}, undefined, 403);
        assert.deepEqual(await request(path, {accountIds}), {ok: true});
      }
    },
    take: () => data.calls.splice(0)};
}

function probes(calls) {
  return calls.filter(call => call.path === paths.rooms).flatMap(({params}) =>
    params.filtering.aweme_ids.map(awemeId => [params.advertiser_id, awemeId])).sort();
}

function onlyProbes(calls, pairs) {
  assert.deepEqual(probes(calls), pairs);
  assert.deepEqual(calls.filter(({path}) => !catalog.has(path) && path !== paths.rooms), []);
}

function finalOrders(calls, pairs, to) {
  onlyProbes(calls.filter(row => row.path !== ordersPath), pairs);
  assert.deepEqual(calls.filter(row => row.path === ordersPath).map(row => row.params),
    [[{name: demoAnchorLabels[first], from: openedAt, to}]]);
}

function collection(calls, pairs, accountIds, handles) {
  assert.deepEqual(probes(calls), pairs);
  const requests = path => calls.filter(call => call.path === path).map(call => call.params);
  assert.deepEqual(requests(paths.costs).flatMap(row => row.account_ids.slice(1, -1).split(',')).sort(), accountIds);
  assert.deepEqual(requests(paths.standard).map(row => row.advertiser_id).sort(), accountIds);
  for (const path of details) {
    assert.deepEqual([...new Set(requests(path).map(row => row.advertiser_id))].sort(), accountIds, path);
  }
  const orders = requests(ordersPath);
  if (!handles.length) assert.deepEqual(orders, []);
  const expected = handles.map(id => ({name: demoAnchorLabels[id], from: id === spare ? openedAt - 420_000 : openedAt, to: null}));
  const byName = (left, right) => left.name.localeCompare(right.name);
  assert.deepEqual(orders.flat().sort(byName), expected.sort(byName));
  const allowed = new Set([...catalog, paths.rooms, paths.costs, ...details, ordersPath]);
  assert.deepEqual(calls.filter(({path}) => !allowed.has(path)), []);
}

function projects(calls, accountId, ids) {
  const tools = calls.filter(row => row.path === paths.tools && row.params.advertiser_id === accountId);
  const audience = calls.filter(row => row.path === paths.audience && row.params.advertiser_id === accountId);
  assert.deepEqual(tools.flatMap(row => row.params.project_ids.slice(1, -1).split(',')).sort(), ids);
  const parse = (key, value, context) => key === 'project_id' ? context.source : value;
  assert.deepEqual(audience.map(row => JSON.parse(row.params.filtering, parse).project_id).sort(), ids);
}

function idle(state) {
  assert.deepEqual(state.rooms, []);
  for (const account of state.accounts) {
    assert.equal(account.costFen, null);
    assert.equal(account.costAt, null);
    assert.equal(account.detail, null);
    assert.equal(account.detailAt, null);
  }
  assert.equal(state.health.directory.pending, 0);
  assert.equal(state.health.directory.retrying, 0);
  assert.ok(!state.health.degraded && !state.health.collectorError);
}

function directory(state) {
  assert.deepEqual(state.accounts.map(row => [row.accountId, row.awemes.map(item => item.awemeId).sort()]),
    [[a, [first, spare]], [b, [first]], [c, [ended]]]);
}

function mainDirectory(calls) {
  assert.deepEqual(calls.map(row => row.path), [paths.grants, paths.enterprise, paths.advertiser]);
  assert.deepEqual(calls[2].params.advertiser_ids.toSorted(), all);
}

function authorizationReads(calls) {
  return calls.filter(row => row.path === paths.awemes).map(row => row.params.advertiser_id).sort();
}

async function prepared(t) {
  const f = await fixture(t, true);
  mainDirectory(f.take());
  await f.workspace('selection', {action: 'refresh', all: true}, 200);
  await f.tick(0);
  const reads = f.take();
  assert.deepEqual(reads.map(row => row.path), all.map(() => paths.awemes));
  assert.deepEqual(authorizationReads(reads), all);
  directory(await f.catalog());
  assert.deepEqual((await f.state('summary')).accounts, []);
  return f;
}

test('空选时按分钟核验广告户主目录，订阅、刷新、失效通知和定时轮询均不查逐户授权或投放', async t => {
  const f = await fixture(t, true);
  assert.deepEqual(await f.list(), {version: 0, entries: []});
  const initial = await f.state('summary');
  idle(initial);
  mainDirectory(f.take());
  assert.deepEqual(initial.accounts, []);
  const candidates = await f.catalog();
  assert.deepEqual(candidates.accounts.map(row => row.accountId), all);
  assert.ok(candidates.accounts.every(row => !row.awemes.length));
  for (const operation of ['watch', 'refresh']) {
    await f.requestAll([], operation);
    await f.tick(1000);
    assert.deepEqual(f.take(), []);
    idle(await f.state());
  }
  f.app.center.invalidate({accountId: a});
  await f.tick(57_999);
  assert.deepEqual(f.take(), []);
  for (const elapsed of [1, 60_000, 1_200_000, 1_800_000]) {
    await f.tick(elapsed);
    mainDirectory(f.take());
    const refreshed = await f.state();
    assert.equal(refreshed.health.directoryAt, f.data.at);
    assert.equal(refreshed.health.directory.awemes, 0);
    assert.deepEqual(refreshed.accounts, []);
    assert.deepEqual((await f.catalog()).accounts.map(row => row.accountId), all);
    idle(refreshed);
  }
});

test('本机管理员按户核验，只有已选户自动续验，过期候选跨重启保留且核实后才能改选', async t => {
  const root = await mkdtemp(join(tmpdir(), 'td-selection-flow-'));
  const token = randomUUID(), tokenHash = createHash('sha256').update(token).digest('hex');
  const devices = [{id: 'admin', tokenHash, accountIds: all}];
  const calls = [], take = () => calls.splice(0);
  let at = start, server, client, sources;
  const now = () => at;
  async function close() {
    await client?.close();
    await server?.close();
    await sources?.close();
  }
  t.after(async () => {
    try { await close(); }
    finally { await rm(root, {recursive: true, force: true}); }
  });
  async function open() {
    sources = await startDemoSources({now, openedAt, standalone: true, observe: (path, params) => calls.push({path, params})});
    server = await startCenter({directory: join(root, 'center'), now, devices, adminDeviceIds: ['admin'],
      collectionAccountIds: all,
      intervalMs: 3_600_000, liveSelection: true, ocean: sources.ocean, orders: sources.orders, orderNames: demoAnchorLabels});
    await server.center.tick();
    mainDirectory(take());
    client = await startClient({directory: join(root, 'client'), now, port: 0, token, centerUrl: server.url});
  }
  async function selection(request, status) {
    const response = await fetch(client.url + '/api/workspace', {method: 'POST', redirect: 'error',
      headers: {Origin: client.url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0'},
      body: JSON.stringify({domain: 'selection', request}), signal: AbortSignal.timeout(5000)});
    const reply = await response.json();
    assert.equal(response.status, status, reply.error);
    if (status === 200) assert.equal(reply.ok, true);
    else assert.match(reply.error, /授权/u);
    return reply.data;
  }
  async function tick(elapsed) {
    at += elapsed;
    await server.center.tick();
    return take();
  }
  async function verify(accountIds) {
    const initial = await selection({action: 'refresh', accountIds}, 200);
    assert.equal(initial.refresh.pending, accountIds.length);
    assert.deepEqual(take(), []);
    const reads = await tick(0);
    assert.equal(reads.length, accountIds.length);
    assert.deepEqual(authorizationReads(reads), accountIds);
    const {refresh} = await selection({action: 'status'}, 200);
    assert.deepEqual(refresh, {pending: 0, running: 0, succeeded: accountIds.length, failed: 0, requestedAt: at});
  }
  const save = (version, enabled, accountIds) => ({action: 'save', version, awemeId: first, enabled, accountIds});
  const catalog = () => selection({action: 'catalog'}, 200);
  await open();
  assert.deepEqual((await catalog()).accounts.map(row => [row.accountId, row.verifiedAt, row.awemes]),
    all.map(id => [id, null, []]));
  await verify([a, b]);
  await selection(save(0, true, [b]), 200);
  collection(await tick(1000), [[b, first]], [b], [first]);
  const renewed = await tick(1_199_000);
  assert.deepEqual(authorizationReads(renewed), [b]);
  collection(renewed, [[b, first]], [b], [first]);
  const expired = await tick(600_000);
  assert.deepEqual(authorizationReads(expired), []);
  collection(expired, [[b, first]], [b], [first]);
  const before = await catalog();
  assert.deepEqual(before.accounts.map(row => [row.verifiedAt, row.awemes.map(link => link.valid)]),
    [[start, [false, false]], [start + 1_200_000, [true]], [null, []]]);
  await selection(save(1, true, [a, b]), 403);
  assert.deepEqual(await catalog(), before);
  const stopped = await selection(save(1, false, [b]), 200);
  mainDirectory(await tick(1_200_000));
  await close();
  await open();
  const restored = await catalog();
  assert.deepEqual({version: restored.version, entries: restored.entries}, stopped);
  assert.deepEqual(restored.accounts.map(row => row.awemes.map(link => [link.awemeId, link.valid]).sort()),
    [[[first, false], [spare, false]], [[first, false]], []]);
  await verify([a]);
  await selection(save(2, true, [a]), 200);
  collection(await tick(1000), [[a, first]], [a], [first]);
  assert.equal(server.db.prepare('SELECT count(*) AS n FROM td_selection_audit').get().n, 3);
  assert.equal(server.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
});

test('仅采已开启的抖音号及所选户，未选同号户不阻断订单，停用保留勾选，清空删除该号', async t => {
  const f = await prepared(t);
  const entry = {awemeId: first, enabled: false, accountIds: [a]};
  assert.deepEqual(await f.save(0, first, false, [a]), {version: 1, entries: [entry]});
  await f.requestAll([], 'watch', 'refresh');
  await f.tick(1000);
  onlyProbes(f.take(), []);
  idle(await f.state());
  assert.deepEqual(await f.save(1, first, true, [a]), {version: 2, entries: [{...entry, enabled: true}]});
  await f.tick(1000);
  const active = f.take();
  collection(active, [[a, first]], [a], [first]);
  projects(active, a, [mainProject]);
  const state = await f.state();
  directory(await f.catalog());
  assert.deepEqual(state.accounts.map(row => row.awemes.map(link => link.awemeId)), [[first]]);
  const [selected, ...others] = state.accounts;
  assert.ok(selected.costFen > 0 && selected.detail.standard.length && !selected.detailPartial);
  assert.deepEqual(selected.detail.standard.map(row => row.awemeId), [first]);
  assert.deepEqual(state.accounts.map(row => row.collectionStatus), ['live']);
  assert.deepEqual(others, []);
  assert.equal(state.rooms.length, 1);
  const [room] = state.rooms;
  assert.equal(room.awemeId, first);
  assert.deepEqual(room.accountIds, [a]);
  assert.equal(room.status, 'LIVING');
  assert.ok(room.orderCount > 0 && room.sessionSpendFen > 0 && !room.partial);
  assert.equal(room.ordersAt, f.data.at);
  await f.requestAll([a], 'watch', 'refresh');
  await f.tick(91_000);
  collection(f.take(), [[a, first]], [a], [first]);
  assert.deepEqual(await f.save(2, first, false, [a]), {version: 3, entries: [entry]});
  await f.state(a, 403);
  idle(await f.state());
  await f.requestAll([], 'watch', 'refresh');
  await f.tick(91_000);
  await f.restart();
  onlyProbes(f.take(), []);
  assert.deepEqual(await f.list(), {version: 3, entries: [entry]});
  await f.workspace('selection', {action: 'save', version: 3, ...entry, enabled: true}, 409);
  assert.deepEqual(await f.list(), {version: 3, entries: [entry]});
  assert.equal((await f.workspace('selection', {action: 'status'}, 200)).data.refresh.pending, 1);
  await f.tick(1000);
  assert.deepEqual(f.take().map(({path, params}) => [path, params.advertiser_id]), [[paths.awemes, a]]);
  assert.deepEqual(await f.list(), {version: 3, entries: [entry]});
  idle(await f.state());
  await f.save(3, first, true, [a]);
  await f.tick(1000);
  collection(f.take(), [[a, first]], [a], [first]);
  assert.equal((await f.state()).rooms[0].ordersAt, f.data.at);
  assert.deepEqual(await f.save(4, first, false, []), {version: 5, entries: []});
  await f.tick(301_000);
  onlyProbes(f.take(), []);
  idle(await f.state());
});

test('同户多号分别启用和撤销，同号已选两户都核实在播后只查一份订单', async t => {
  const f = await prepared(t);
  f.data.status[spare] = 'LIVING';
  await f.save(0, first, true, [a, b]);
  const result = await f.save(1, spare, true, [a]);
  assert.deepEqual(result.entries, [{awemeId: first, enabled: true, accountIds: [a, b]},
    {awemeId: spare, enabled: true, accountIds: [a]}]);
  await f.tick(1000);
  const both = f.take();
  collection(both, [[a, first], [a, spare], [b, first]], [a, b], [first, spare]);
  projects(both, a, [mainProject, spareProject]);
  projects(both, b, [secondProject]);
  const state = await f.state();
  directory(await f.catalog());
  assert.deepEqual(state.accounts.map(row => row.awemes.map(link => link.awemeId).sort()), [[first, spare], [first]]);
  assert.deepEqual(state.rooms.map(room => [room.awemeId, room.accountIds]).sort(), [[first, [a, b]], [spare, [a]]]);
  assert.ok(state.rooms.every(room => room.orderCount > 0 && !room.partial));
  const remaining = await f.save(2, first, false, []);
  assert.deepEqual(remaining, {version: 3, entries: [{awemeId: spare, enabled: true, accountIds: [a]}]});
  await f.requestAll([a], 'watch', 'refresh');
  await f.tick(91_000);
  const single = f.take();
  collection(single, [[a, spare]], [a], [spare]);
  projects(single, a, [spareProject]);
  const updated = await f.state();
  directory(await f.catalog());
  assert.deepEqual(updated.accounts.map(row => row.awemes.map(link => link.awemeId)), [[spare]]);
  assert.deepEqual(updated.rooms.map(room => [room.awemeId, room.accountIds]), [[spare, [a]]]);
  assert.equal(updated.accounts[0].detailPartial, false);
  assert.deepEqual(updated.accounts[0].detail.standard.map(row => row.awemeId), [spare]);
  assert.deepEqual(updated.accounts[0].detail.tasks, []);
  assert.deepEqual(updated.accounts[0].detail.marketing, []);
  assert.deepEqual(updated.accounts[0].detail.materials, []);
  assert.deepEqual(updated.accounts.map(row => row.accountId), [a]);
  await f.state(b, 403);
});

test('同一户选中两号且仅一号在播时，项目工具、溢价任务和订单随在播号切换', async t => {
  const f = await prepared(t);
  await f.save(0, first, true, [a]);
  await f.save(1, spare, true, [a]);
  for (const [active, projectId] of [[first, mainProject], [spare, spareProject]]) {
    f.data.status[first] = active === first ? 'LIVING' : 'PAUSE';
    f.data.status[spare] = active === spare ? 'LIVING' : 'PAUSE';
    await f.requestAll([a], 'watch', 'refresh');
    await f.tick(91_000);
    const calls = f.take();
    collection(calls, [[a, first], [a, spare]], [a], [active]);
    projects(calls, a, [projectId]);
    const state = await f.state(a);
    assert.equal(state.accounts[0].detailPartial, false);
    assert.deepEqual(state.accounts[0].detail.standard.map(row => row.id), [projectId]);
    assert.equal(state.rooms.find(room => room.awemeId === active).ordersAt, f.data.at);
  }
});

for (const [reason, project] of [
  ['未注明抖音号', {}],
  ['抖音号相互矛盾', {aweme_id: first, native_setting: {aweme_id: spare}}],
  ['关联多个抖音号', {native_setting: {aweme_ids: [first, spare]}}],
  ['仅在日报中出现', null],
]) {
  test('多号户项目' + reason + '时不定向读取工具和任务，保留明细缺口', async t => {
    const f = await prepared(t);
    f.data.project = project;
    await f.save(0, first, true, [a]);
    await f.tick(1000);
    const calls = f.take();
    assert.deepEqual(probes(calls), [[a, first]]);
    assert.deepEqual(calls.filter(row => row.path === paths.standard).map(row => row.params.advertiser_id), [a]);
    assert.deepEqual(calls.filter(row => [paths.tools, paths.audience].includes(row.path)), []);
    const {accounts: [row]} = await f.state(a);
    assert.equal(row.detailPartial, true);
    assert.deepEqual(row.detail.standard, []);
    assert.deepEqual(row.detail.tasks, []);
    assert.ok(row.detail.materials.every(item => item.edition !== 'standard'));
  });
}

for (const [description, id, project, projectId] of [
  ['多号户项目只列出一个匹配的抖音号', a, {native_setting: {aweme_ids: [first]}}, mainProject],
  ['单号户项目未注明抖音号', b, {}, secondProject],
]) {
  test(description + '时保留已核实项目的工具和任务', async t => {
    const f = await prepared(t);
    f.data.project = project;
    await f.save(0, first, true, [id]);
    await f.tick(1000);
    const calls = f.take();
    collection(calls, [[id, first]], [id], [first]);
    projects(calls, id, [projectId]);
    const row = (await f.state(id)).accounts.find(account => account.accountId === id);
    assert.equal(row.detailPartial, false);
    assert.deepEqual(row.detail.tasks.map(task => task.projectId), [projectId]);
  });
}

test('预备、暂停、缺开播或下播时间只探测场次，正式开播才读取投放数据', async t => {
  const f = await prepared(t);
  await f.save(0, first, true, [a]);
  for (const status of ['LIVING', 'PREPARING', 'PAUSE', 'LIVING', 'PAUSE', 'END', 'END']) {
    f.data.status[first] = status;
    f.data.noStart = f.data.at === start;
    await f.requestAll([a], 'watch', 'refresh');
    await f.tick(91_000);
    if (status === 'LIVING' && !f.data.noStart) {
      collection(f.take(), [[a, first]], [a], [first]);
      assert.equal((await f.state()).rooms[0].status, 'LIVING');
    } else {
      onlyProbes(f.take(), [[a, first]]);
      const state = await f.state(a);
      assert.equal(state.accounts[0].collectionStatus, 'waiting');
      assert.equal(state.accounts[0].costAt, null);
      assert.equal(state.accounts[0].detailAt, null);
    }
  }
  await f.tick(301_000);
  onlyProbes(f.take(), [[a, first]]);
  await f.tick(86_400_000);
  const nextDay = f.take();
  onlyProbes(nextDay, [[a, first], [a, first]]);
  const windows = nextDay.filter(row => row.path === paths.rooms)
    .map(({params}) => [params.start_time, params.end_time]).sort();
  assert.deepEqual(windows, [
    ['2026-12-12 00:00:00', '2026-12-15 23:59:59'],
    ['2026-12-13 00:00:00', '2026-12-15 23:59:59'],
  ]);
  const {data: roster} = await f.workspace('roster', {action: 'list'}, 200);
  assert.deepEqual(roster.settlements.map(row => [row.status, row.endedAt, row.sessionSpendFen, row.orderCount]),
    [['pending', null, null, null]]);
  for (const date of ['2026-12-14', '2026-12-15']) {
    assert.deepEqual((await f.state('archive.' + date)).archive.rows, []);
  }
});

async function closedSession(t) {
  const f = await prepared(t);
  const pairs = [[a, first], [b, first]];
  await f.save(0, first, true, [a, b]);
  await f.tick(1000);
  collection(f.take(), pairs, [a, b], [first]);
  const [live] = (await f.state()).rooms;
  assert.equal(live.orderCount, 10);
  f.data.status[first] = 'END';
  f.data.endedAt = start + 80_000;
  await f.tick(119_000);
  finalOrders(f.take(), pairs, f.data.endedAt);
  return {f, live};
}

test('同号两户下播后自动按开下播时间核实一份实单，归档整场消耗，不再读取日报或投放明细', async t => {
  const {f, live} = await closedSession(t);
  const state = await f.state();
  const {accounts, rooms} = state;
  for (const account of accounts.slice(0, 2)) {
    assert.equal(account.collectionStatus, 'waiting');
    assert.equal(account.costAt, null);
    assert.equal(account.detailAt, null);
    assert.equal(account.detail, null);
  }
  assert.equal(rooms.length, 1);
  const [closed] = rooms;
  assert.equal(closed.roomId, live.roomId);
  assert.equal(closed.status, 'END');
  assert.equal(closed.partial, false);
  assert.deepEqual(closed.accountIds, [a, b]);
  assert.equal(closed.orderCount, 11);
  assert.equal(closed.ordersAt, f.data.at);
  assert.deepEqual(closed.spendByAccount, [{accountId: a, fen: 22_491, at: f.data.at},
    {accountId: b, fen: 12_072, at: f.data.at}]);
  assert.equal(closed.sessionSpendFen, 34_563);
  assert.deepEqual(closed.costBasis, {firstAt: f.data.endedAt, through: f.data.endedAt,
    spendFen: 34_563, orderCount: 11, unmatchedSpendFen: 0});
  assert.equal(roomCosts(state).get(closed.roomId).average, '¥31.42');
  const {archive} = await f.state('archive.2026-12-14');
  assert.equal(archive.rows.length, 1);
  for (const key of ['roomId', 'accountIds', 'startedAt', 'endedAt', 'sessionSpendFen', 'orderCount', 'ordersAt']) {
    assert.deepEqual(archive.rows[0][key], closed[key], key);
  }
  const {data: roster} = await f.workspace('roster', {action: 'list'}, 200);
  const [verified] = roster.settlements;
  assert.equal(verified.status, 'verified');
  assert.deepEqual(verified.accountIds, [a, b]);
  assert.equal(verified.sessionSpendFen, closed.sessionSpendFen);
  assert.equal(verified.orderCount, closed.orderCount);
});

test('普通下播自动和手动复核均限于原日，次日空闲探测按同一抖音号去重', async t => {
  const {f, live} = await closedSession(t);
  const archive = async day => (await f.state('archive.' + day)).archive.rows;
  assert.equal((await archive('2026-12-14'))[0].sessionSpendFen, 34_563);
  await f.tick(86_400_000);
  const nextDay = f.take();
  const windows = calls => calls.filter(row => row.path === paths.rooms)
    .map(({params}) => [params.advertiser_id, params.start_time, params.end_time]).sort();
  const prior = [a, b].map(id => [id, '2026-12-12 00:00:00', '2026-12-14 23:59:59']);
  assert.deepEqual(windows(nextDay), [...prior, [a, '2026-12-13 00:00:00', '2026-12-15 23:59:59']].sort());
  const {data: roster} = await f.workspace('roster', {action: 'list'}, 200);
  await f.workspace('settlement', {action: 'repair', version: roster.version, roomId: live.roomId}, 200);
  await f.tick(1000);
  const manual = f.take();
  assert.deepEqual(windows(manual), prior);
  const total = manual.filter(row => row.path === paths.rooms)
    .reduce((fen, row) => fen + Math.round(Number(row.spend.get(live.roomId)) * 100), 0);
  assert.ok(total > 34_563);
  assert.deepEqual((await archive('2026-12-14')).map(row => [row.roomId, row.endedAt, row.sessionSpendFen, row.orderCount]),
    [[live.roomId, f.data.endedAt, total, 11]]);
  assert.deepEqual(await archive('2026-12-15'), []);
});

async function checkNarrowedArchive(t, elapsed, expectedFen) {
  const {f} = await closedSession(t);
  const {data: roster} = await f.workspace('roster', {action: 'list'}, 200);
  const [closed] = roster.settlements;
  assert.equal(closed.status, 'verified');
  assert.deepEqual(closed.accountIds, [a, b]);
  const {db} = f.app;
  const peaks = () => db.prepare('SELECT peakFen FROM td_settlement_report WHERE roomId=? ORDER BY accountId')
    .all(closed.roomId).map(row => row.peakFen);
  assert.deepEqual(peaks(), [22_491, 12_072]);
  await f.save(1, first, true, [a]);
  await f.workspace('settlement', {action: 'repair', version: roster.version, roomId: closed.roomId}, 409);
  const {data: changed} = await f.workspace('roster', {action: 'list'}, 200);
  assert.equal(changed.version, roster.version);
  assert.deepEqual(changed.audit, roster.audit);
  onlyProbes(f.take(), []);
  await f.tick(elapsed);
  const calls = f.take();
  onlyProbes(calls, [[a, first]]);
  const reading = calls.find(call => call.path === paths.rooms).spend.get(closed.roomId);
  assert.equal(Math.round(Number(reading) * 100), expectedFen);
  assert.deepEqual(peaks(), [expectedFen, 12_072]);
  assert.equal(roomCosts(await f.state()).has(closed.roomId), false);
  const archived = db.prepare('SELECT * FROM td_session_archive WHERE roomId=? AND active=1').get(closed.roomId);
  const settled = db.prepare('SELECT * FROM td_settlement WHERE roomId=?').get(closed.roomId);
  assert.equal(settled.seal, archived.seal);
  for (const row of [archived, settled]) {
    assert.deepEqual(JSON.parse(row.accountIds), [a, b]);
    assert.equal(row.sessionSpendFen, closed.sessionSpendFen);
    assert.equal(row.orderCount, closed.orderCount);
    assert.equal(row.ordersAt, closed.ordersAt);
  }
  return settled;
}

test('已核实整场从两户改选一户后，拒绝错范围补查，后续轮询不按单户覆盖原归档', async t => {
  const settled = await checkNarrowedArchive(t, 1000, 22_491);
  assert.equal(settled.status, 'verified');
});

test('两户下播后只选一户，后续实报上修时保留原归档且整场转待核，禁止沿用旧成本', async t => {
  const settled = await checkNarrowedArchive(t, 301_000, 38_222);
  assert.equal(settled.status, 'pending');
  assert.equal(settled.message, '分户下播消耗缺失或回执不一致');
});

test('首次采集时已下播按分钟轮查两户，齐备前不核算，回执过期后逐户复查', async t => {
  const f = await prepared(t);
  f.data.status[first] = 'END';
  f.data.endedAt = start - 80_000;
  await f.save(0, first, true, [a, b]);
  await f.tick(1000);
  onlyProbes(f.take(), [[a, first]]);
  const [pending] = (await f.state('summary')).rooms;
  assert.deepEqual(pending.accountIds, [a]);
  assert.equal(pending.orderCount, null);
  assert.equal(pending.costBasis, null);
  await f.tick(59_999);
  onlyProbes(f.take(), []);
  assert.deepEqual((await f.state('archive.2026-12-14')).archive.rows, []);
  for (const [elapsed, pairs] of [[1, [[b, first]]], [301_000, [[a, first], [b, first]]]]) {
    await f.tick(elapsed);
    finalOrders(f.take(), pairs, f.data.endedAt);
    const state = await f.state('summary');
    const [room] = state.rooms;
    assert.deepEqual(room.accountIds, [a, b]);
    assert.equal(room.orderCount, 9);
    assert.equal(room.costBasis.through, f.data.endedAt);
    assert.equal(roomCosts(state).get(room.roomId).spendFen, room.sessionSpendFen);
    const {archive} = await f.state('archive.2026-12-14');
    assert.equal(archive.rows.length, 1);
    assert.equal(archive.rows[0].sessionSpendFen, room.sessionSpendFen);
  }
});

test('下播终单请求在途时停采，迟到回执不能覆盖原订单或写入归档', async t => {
  const f = await prepared(t);
  await f.save(0, first, true, [a]);
  await f.tick(1000);
  collection(f.take(), [[a, first]], [a], [first]);
  const [live] = (await f.state()).rooms;
  f.data.status[first] = 'END';
  f.data.at += 80_000;
  f.data.endedAt = f.data.at;
  await f.during(ordersPath, () => f.save(1, first, false, [a]));
  finalOrders(f.take(), [[a, first]], f.data.endedAt);
  idle(await f.state());
  await f.tick(301_000);
  onlyProbes(f.take(), []);
  const {db} = f.app;
  const {data} = db.prepare('SELECT data FROM td_center_account WHERE accountId=?').get(a);
  const [stored] = JSON.parse(data).rooms.rows;
  assert.equal(stored.roomId, live.roomId);
  assert.equal(stored.status, 'END');
  assert.ok(!stored.orders || stored.orders.asOf === live.ordersAt);
  assert.equal(db.prepare('SELECT count(*) AS n FROM td_session_archive WHERE roomId=?').get(live.roomId).n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM td_settlement WHERE roomId=? AND status='verified'").get(live.roomId).n, 0);
});

test('同库重启须重新核验在播，已选户的场次接口失败不能凭旧在播继续读投放数据', async t => {
  const f = await prepared(t);
  const saved = await f.save(0, first, true, [b]);
  await f.tick(1000);
  collection(f.take(), [[b, first]], [b], [first]);
  f.data.status[first] = 'PAUSE';
  await f.restart();
  assert.deepEqual(await f.list(), saved);
  onlyProbes(f.take(), [[b, first]]);
  f.data.status[first] = 'LIVING';
  await f.requestAll([b], 'watch', 'refresh');
  await f.tick(91_000);
  collection(f.take(), [[b, first]], [b], [first]);
  f.data.failRooms = true;
  await f.requestAll([b], 'watch', 'refresh');
  await f.tick(91_000);
  onlyProbes(f.take(), [[b, first]]);
  assert.ok((await f.state()).rooms.every(room => room.status !== 'LIVING'));
  f.data.failRooms = false;
  await f.tick(91_000);
  collection(f.take(), [[b, first]], [b], [first]);
});

test('广告户撤权与抖音号解绑后不再向该户发起在播和投放请求', async t => {
  const f = await prepared(t);
  await f.save(0, first, true, [a, b]);
  await f.tick(1000);
  collection(f.take(), [[a, first], [b, first]], [a, b], [first]);
  f.data.accounts = [a, c];
  await f.tick(91_000);
  onlyProbes(f.take(), []);
  const unavailable = await f.state();
  assert.equal(unavailable.health.directoryReady, false);
  assert.deepEqual(unavailable.accounts, []);
  assert.deepEqual(unavailable.rooms, []);
  await f.changeScope([a, c]);
  collection(f.take(), [[a, first]], [a], []);
  const partial = await f.state();
  assert.deepEqual(partial.accounts.map(row => row.accountId), [a]);
  assert.deepEqual((await f.catalog()).accounts.map(row => row.accountId), [a, c]);
  assert.equal(partial.rooms[0].orderCount, null);
  assert.equal(partial.rooms[0].partial, true);
  f.data.unlinked = true;
  await f.tick(1_201_000);
  const unlinked = f.take();
  onlyProbes(unlinked, []);
  assert.deepEqual(authorizationReads(unlinked), [a]);
  const revoked = await f.state();
  assert.deepEqual(revoked.accounts[0].awemes, []);
  assert.deepEqual((await f.catalog()).accounts[0].awemes.map(row => row.awemeId), [spare]);
  idle(revoked);
  f.data.unlinked = false;
  await f.tick(1_200_000);
  const rebound = f.take();
  assert.deepEqual(authorizationReads(rebound), [a]);
  collection(rebound, [[a, first]], [a], []);
  assert.deepEqual((await f.state()).rooms[0].accountIds, [a]);
});

test('场次探测在途时改选同号另一户，旧户不再采集，新户独立复核并取得订单', async t => {
  const f = await prepared(t);
  await f.save(0, first, true, [a]);
  await f.during(paths.rooms, () => f.save(1, first, true, [b]));
  onlyProbes(f.take(), [[a, first]]);
  await f.tick(1000);
  collection(f.take(), [[b, first]], [b], [first]);
  const state = await f.state();
  assert.deepEqual(state.accounts.map(row => row.accountId), [b]);
  await f.state(a, 403);
  assert.deepEqual(state.rooms.map(room => room.accountIds), [[b]]);
  assert.equal(state.rooms[0].ordersAt, f.data.at);
});

for (const [kind, path] of [['场次', paths.rooms], ['成本', paths.costs], ['明细', paths.report], ['订单', ordersPath]]) {
  test(kind + '回执在途时停用，旧回执不落库且不继续发起下轮采集', async t => {
    const f = await prepared(t);
    await f.save(0, first, true, [a]);
    const last = await f.during(path, () => f.save(1, first, false, [a]));
    const account = f.app.db.prepare('SELECT data FROM td_center_account WHERE accountId=?').get(a);
    const data = JSON.parse(account.data);
    if (path === paths.rooms) assert.equal(data.rooms.at, undefined);
    if (path === paths.costs) {
      assert.equal(data.cost.value, undefined);
      assert.equal(f.app.db.prepare("SELECT count(*) AS n FROM td_center_point WHERE scope=''").get().n, 0);
    }
    if (path === paths.report) {
      assert.equal(data.detail.at, undefined);
      assert.equal(f.app.db.prepare('SELECT count(*) AS n FROM td_center_detail').get().n, 0);
    }
    if (path === ordersPath) assert.ok(data.rooms.rows.every(room => !room.orders));
    await f.state(a, 403);
    idle(await f.state());
    const calls = f.take();
    if (path === paths.rooms) onlyProbes(calls, [[a, first]]);
    else onlyProbes(calls.filter(call => call.index > last), []);
    await f.tick(91_000);
    onlyProbes(f.take(), []);
    idle(await f.state());
  });
}

test('启用按号采集后不沿用旧库的在播、消耗、明细、订阅刷新和订单任务', async t => {
  const f = await fixture(t, false);
  const old = await f.state();
  assert.ok(old.accounts.every(row => row.costFen > 0 && row.detailAt === start));
  assert.ok(old.rooms.some(row => row.status === 'LIVING' && row.orderCount > 0));
  await f.requestAll(all, 'watch', 'refresh');
  assert.ok(f.take().some(row => row.path === ordersPath));
  await f.restart();
  onlyProbes(f.take(), []);
  await f.state(a, 403);
  idle(await f.state());
  assert.deepEqual(await f.list(), {version: 0, entries: []});
  await f.tick(1_201_000);
  onlyProbes(f.take(), []);
  idle(await f.state());
});
