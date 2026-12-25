import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createCenter} from '../src/orgbravo/center.mjs';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {oceanPaths as paths} from '../src/orgbravo/ocean-data.mjs';
import {OceanRateLimitError, readLimit} from '../src/orgbravo/ocean-throttle.mjs';
import {createOrgbravoReadThrottle} from '../src/orgbravo/ocean-transport.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const start = Date.parse(beijingDay(Date.now() - 86_400_000) + 'T12:00:00+08:00');
const id = index => String(9300000000000000000n + BigInt(index));
const handle = 'same_handle';
const company = '示例乙企业有限公司';
const orders = 'orders';
const room = {room_id: id(401), anchor_id: id(402), aweme_id: handle, room_status: 'LIVING',
  anchor_nick: '合成主播'};
const catalogue = new Set([paths.grants, paths.enterprise, paths.advertiser, paths.awemes]);

function recentStart(span) {
  // 把整个采集窗口放在过去，避开跨日和十分钟边界前 75 秒的提前刷新。
  const now = Date.now(), phase = now % 600_000;
  const end = now - phase + (phase < span ? 0 : Math.min(phase, 520_000));
  return end - span;
}

function page(rows, params) {
  const {page, page_size} = params.page_info ?? params;
  const total_number = rows.length;
  return {list: rows, page_info: {page, page_size, total_page: Math.ceil(total_number / page_size), total_number}};
}

async function setup(t, size, linked, roundBudgetMs = 5_000, origin = start) {
  const ids = Array.from({length: size}, (_, i) => id(i));
  const db = new DatabaseSync(':memory:');
  const room_create_time = new Date(origin - 120_000 + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
  const state = {at: origin, live: new Set(), spending: new Set(), projects: new Set(), failed: new Set(), calls: []};
  const now = () => state.at;
  const spend = account => state.spending.has(account) ? '12.34' : '0.00';
  function result(path, params) {
    const account = params.advertiser_id;
    switch (path) {
      case paths.grants: return {list: [{account_name: company, account_id: id(500),
        account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', is_valid: true}]};
      case paths.enterprise: return {accounts: ids.map(account_id => ({account_id, account_type: 'AD'}))};
      case paths.advertiser: return params.advertiser_ids.map(id => ({company, id}));
      case paths.awemes: return page((linked === account ? [handle, 'other'] : [handle]).map(aweme_id =>
        ({aweme_id, auth_status: 'AUTHRIZED', aweme_name: room.anchor_nick})), params);
      case paths.rooms: return page(state.live.has(account) ?
        [{...room, room_create_time, fields: {std_ad_cost_amount_td: spend(account)}}] : [], params);
      case paths.costs: return page(params.account_ids.slice(1, -1).split(',').map(account_id =>
        ({account_id, date: params.start_date, cost: spend(account_id)})), params);
      case paths.standard: return page(state.projects.has(account) ?
        [{project_id: id(700), aweme_id: handle, opt_status: 'ENABLE'}] : [], params);
      case paths.tools: return {project_adjust_info: [{project_id: id(700)}]};
      case paths.audience:
      case paths.report:
      case paths.marketing:
      case paths.parents: return page([], params);
      case orders: return {asOf: now(), partial: false, rows: params.map(row => ({...row, count: 1, partial: false}))};
      default: throw new Error(path);
    }
  }
  const service = createServer(async (request, response) => {
    const path = request.url.slice(1), chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const params = JSON.parse(Buffer.concat(chunks));
    state.calls.push({path, params, at: now()});
    if (path === paths.rooms && state.failed.has(params.advertiser_id)) return response.writeHead(503).end();
    if (path === paths.report && state.limit?.account === params.advertiser_id &&
        (state.limit.tasks ? params.dimensions.includes('audience_adjustment_id') : params.data_topic === 'MATERIAL_DATA')) {
      return response.writeHead(429, {'retry-after': '45'}).end(String(state.limit.code));
    }
    response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(result(path, params)));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  async function request(path, params, signal) {
    const response = await fetch('http://127.0.0.1:' + service.address().port + '/' + path,
      {method: 'POST', body: JSON.stringify(params), signal});
    if (response.status === 429) {
      const code = Number(await response.text());
      if (code === 429) throw new OceanRateLimitError('http', code, 45_000);
      throw readLimit(path, params.advertiser_id, code, Object.fromEntries(response.headers));
    }
    if (!response.ok) throw Object.assign(new Error('场次读取失败'), {statusCode: response.status});
    return response.json();
  }
  function get(path, params, signal) {
    if (!state.pace || path !== paths.rooms) return request(path, params, signal);
    return state.pace.run(path, signal, start => {
      start();
      return request(path, params, signal);
    }, params.advertiser_id);
  }
  const selection = createSelection({db, now, changed: () => center.selectionChanged()});
  const ocean = createOcean({get});
  const center = createCenter({db, now, selection, ocean, roundBudgetMs,
    managedAccounts: at => operations.managedAccounts('admin', at),
    orders: (queries, signal) => get(orders, queries, signal)});
  const operations = createOperations({db, now, snapshot: center.snapshot, refresh: center.refresh,
    controlIdsFor: device => device === 'admin' ? ids : [], readDetail: ocean.detail,
    write: createLoopbackWriter({appId: orgbravoAppId, now, socketPath: join(tmpdir(), randomUUID() + '.sock'),
      port: service.address().port})});
  t.after(async () => {
    await operations.close();
    await center.close();
    service.closeAllConnections();
    await new Promise(resolve => service.close(resolve));
    db.close();
  });
  const summary = () => center.snapshot('admin', ids, 'summary');
  async function tick(delta) {
    state.at += delta;
    await center.tick();
  }
  await tick(1000);
  assert.equal(summary().health.directory.accounts, size);
  assert.equal(summary().health.directory.awemes, 0);
  assert.ok(state.calls.every(call => catalogue.has(call.path) && call.path !== paths.awemes));
  const calls = path => state.calls.filter(call => call.path === path).map(call => call.params);
  const queried = path => calls(path).map(params => params.advertiser_id).sort();
  const costs = () => calls(paths.costs).flatMap(params => params.account_ids.slice(1, -1).split(',')).sort();
  const core = () => calls(paths.report).filter(params => params.data_topic === 'STD_BASIC_DATA' && params.dimensions.length === 1)
    .map(params => params.advertiser_id);
  const reset = () => { state.calls.length = 0; };
  async function select(accountIds) {
    center.requestAwemeRefresh(accountIds, {verifyTogether: true});
    for (let i = 0; i < accountIds.length && center.awemeRefreshStatus().pending; i++) await tick(1000);
    assert.equal(center.awemeRefreshStatus().succeeded, accountIds.length);
    assert.deepEqual(queried(paths.awemes), accountIds.toSorted());
    assert.ok(state.calls.every(call => catalogue.has(call.path)));
    assert.equal(summary().health.directory.awemes, accountIds.length);
    selection.dispatch({deviceId: 'admin', center, summary: summary(), authorize: () => center.health().directoryReady,
      request: {action: 'save', awemeId: handle, version: selection.version(), enabled: true, accountIds}});
    reset();
  }
  reset();
  return {state, ids, center, tick, select, summary, calls, queried, costs, core, reset, operations, db};
}

test('304 户中仅选同号三户，每 40 秒轮查一户且每户间隔 120 秒，发现开播立即逐户核实', async t => {
  const f = await setup(t, 304);
  const selected = [f.ids[7], f.ids[102], f.ids[300]];
  f.center.refresh('admin', f.ids, f.ids);
  await f.select(selected);
  const last = new Map();
  for (let i = 0; i < 7; i++) {
    await f.tick(i === 0 ? 1000 : 1);
    const account = selected[i % 3];
    assert.deepEqual(f.queried(paths.rooms), [account]);
    if (last.has(account)) assert.equal(f.state.at - last.get(account), 120_000);
    last.set(account, f.state.at);
    assert.deepEqual(f.calls(paths.rooms)[0].filtering.aweme_ids, [handle]);
    f.center.invalidate({accountId: selected[0]});
    await f.tick(39_999);
    assert.equal(f.calls(paths.rooms).length, 1);
    assert.deepEqual(f.queried(paths.awemes), []);
    assert.ok(f.state.calls.every(call => catalogue.has(call.path) || call.path === paths.rooms));
    const {health} = f.summary();
    assert.equal(health.directory.accounts, 304);
    assert.equal(health.directory.awemes, selected.length);
    assert.equal(health.directory.pending, 0);
    assert.equal(health.directory.retrying, 0);
    assert.ok(!health.degraded);
    f.reset();
  }
  f.state.live = new Set([selected[0], selected[1], f.ids[0]]);
  f.state.spending = new Set(f.state.live);
  await f.tick(1);
  assert.deepEqual(f.queried(paths.rooms), selected);
  assert.deepEqual(f.costs(), selected.slice(0, 2));
  assert.deepEqual(f.queried(paths.standard), selected.slice(0, 2));
  assert.equal(f.calls(orders).length, 0);
  const partial = f.summary();
  assert.deepEqual(partial.rooms[0].accountIds, selected.slice(0, 2));
  assert.equal(partial.rooms[0].partial, true);
  f.state.live.add(selected[2]);
  f.state.spending.add(selected[2]);
  f.reset();
  await f.tick(20_000);
  assert.deepEqual(f.queried(paths.rooms), selected);
  assert.deepEqual(f.calls(orders).flat().map(row => row.name), [room.anchor_nick]);
  assert.deepEqual(f.summary().rooms[0].accountIds, selected);
  f.state.live.clear();
  f.reset();
  await f.tick(30_000);
  assert.deepEqual(f.queried(paths.rooms), selected);
  assert.deepEqual(f.costs(), []);
  assert.deepEqual(f.queried(paths.standard), []);
  assert.deepEqual(f.calls(orders), []);
  assert.deepEqual(f.summary().rooms, []);
  assert.ok(f.summary().accounts.every(row => row.costAt === null && row.detailAt === null));
});

test('80 个同号在播户的零消耗明细按轮错峰、活跃户优先，日报在本轮场次核实后合批', async t => {
  const f = await setup(t, 80);
  f.state.live = new Set(f.ids);
  f.state.spending = new Set(f.ids.slice(0, 2));
  await f.select(f.ids);
  for (let i = 0; i < 20; i++) {
    const before = f.core().length;
    await f.tick(1000);
    const current = f.core().slice(before);
    if (i === 0) assert.deepEqual(current.slice(0, 2).sort(), f.ids.slice(0, 2));
    assert.ok(current.filter(account => !f.state.spending.has(account)).length <= 2);
  }
  assert.deepEqual(f.queried(paths.rooms), f.ids);
  assert.deepEqual(f.costs(), f.ids);
  assert.equal(f.calls(paths.costs).length, 20);
  assert.ok(f.core().length > 30);
  assert.equal(new Set(f.core()).size, f.core().length);
  assert.equal(f.calls(orders).length, 1);
  assert.deepEqual(f.summary().rooms[0].accountIds, f.ids);
  f.reset();
  await f.tick(1000);
  assert.deepEqual(f.queried(paths.rooms).slice(0, 2), f.ids.slice(0, 2));
  assert.ok(f.core().every(account => !f.state.spending.has(account)));
  for (let i = 0; i < 69; i++) await f.tick(1000);
  assert.ok(f.summary().accounts.every(row => row.stale === false && row.detailAt !== null));
});

test('首次选中即探测失败保留退避，恢复后才能读日报，空场与失败均使在播证据失效', async t => {
  const f = await setup(t, 1), [account] = f.ids;
  await f.select(f.ids);
  f.state.failed.add(account);
  await f.tick(1000);
  assert.equal(f.summary().health.directory.retrying, 1);
  await f.tick(4999);
  assert.deepEqual(f.queried(paths.rooms), [account]);
  assert.deepEqual(f.costs(), []);
  f.state.failed.clear();
  f.state.live.add(account);
  await f.tick(1);
  assert.deepEqual(f.costs(), [account]);
  assert.equal(f.summary().accounts[0].collectionStatus, 'live');
  f.reset();
  f.state.failed.add(account);
  await f.tick(30_000);
  assert.deepEqual(f.costs(), []);
  assert.deepEqual(f.calls(orders), []);
  assert.equal(f.summary().accounts[0].collectionStatus, 'waiting');
  assert.deepEqual(f.summary().rooms, []);
});

function checkReads(f, id, first, {rooms, costs, metrics, standard, inventory, tasks, materials}) {
  const reads = new Map();
  for (const {path, params, at} of f.state.calls) {
    if (path === paths.costs ? !params.account_ids.slice(1, -1).split(',').includes(id) : params.advertiser_id !== id) continue;
    const name = path !== paths.report ? path :
      params.dimensions.includes('audience_adjustment_id') ? 'audience_adjustment_id' : params.data_topic;
    if (!reads.has(name)) reads.set(name, []);
    reads.get(name).push((at - first) / 1000);
  }
  for (const [expected, names] of [
    [rooms, [paths.rooms]], [costs, [paths.costs]], [metrics, ['STD_BASIC_DATA', 'BASIC_DATA', 'audience_adjustment_id']],
    [standard, [paths.standard]], [inventory, [paths.marketing, paths.parents]], [tasks, [paths.tools, paths.audience]],
    [materials, ['STD_MATERIAL_DATA', 'MATERIAL_DATA']],
  ]) {
    for (const name of names) {
      assert.deepEqual(reads.get(name) ?? [], expected, id + ' ' + name);
      reads.delete(name);
    }
  }
  assert.deepEqual([...reads.keys()], []);
}

for (const projects of [true, false]) test('304 个已选关联户分批核实后，高优先级户' +
    (projects ? '含任务设置，60 秒复读核心报表' : '三页设置与核心报表按 96 秒对齐') + '，同房订单可核算', async t => {
  const f = await setup(t, 304);
  f.state.live = new Set(f.ids);
  f.state.spending = new Set(f.ids.slice(0, 4));
  if (projects) f.state.projects = new Set(f.state.spending);
  await f.select(f.ids);
  const first = f.state.at + 1000;
  for (let i = 0; i < 90; i++) await f.tick(1000);
  const view = f.summary();
  assert.equal(view.rooms[0].accountIds.length, f.ids.length);
  assert.equal(view.rooms[0].orderCount, 1);
  assert.equal(view.rooms[0].partial, false);
  assert.ok(f.calls(orders).length > 0);
  const details = f.core();
  for (const account of f.state.spending) assert.equal(details.filter(id => id === account).length, projects ? 2 : 1);
  const quiet = details.filter(id => !f.state.spending.has(id));
  assert.ok(quiet.length > 60 && quiet.length <= 180);
  assert.equal(new Set(quiet).size, quiet.length);
  for (let i = 90; i <= 96; i++) await f.tick(1000);
  const metrics = [0, projects ? 60 : 96];
  for (const account of f.state.spending) {
    checkReads(f, account, first, {rooms: [0, 20, 40, 60, 80], costs: [0, 30, 60, 90], metrics,
      standard: metrics, inventory: projects ? [0] : metrics, tasks: projects ? [0] : [], materials: [0]});
  }
  assert.ok(f.calls(paths.costs).every(row => row.account_ids.split(',').length <= 100));
});

for (const projects of [true, false]) test('在播每 20 秒探测、30 秒查消耗，' +
    (projects ? '60 秒更新核心及已过期的智擎清单，任务和其他清单分别按 180、240 秒刷新' :
      '三页设置与核心报表每 96 秒更新，素材沿用原采集时间'), {timeout: 10_000}, async t => {
  const f = await setup(t, 1), [account] = f.ids;
  f.state.live.add(account);
  f.state.spending.add(account);
  if (projects) f.state.projects.add(account);
  await f.select(f.ids);
  await f.tick(1000);
  const first = f.state.at;
  const end = projects ? 240 : 288;
  const every = step => Array.from({length: 1 + Math.floor(end / step)}, (_, i) => i * step);
  const metrics = every(projects ? 60 : 96);
  for (let elapsed = 1; elapsed <= end; elapsed++) {
    await f.tick(1000);
    const [row] = f.summary().accounts;
    assert.equal(row.stale, false);
    assert.equal(row.metricsAt, first + 1000 * metrics.findLast(time => time <= elapsed));
    const settingsAt = elapsed < 240 ? first : first + 180_000;
    assert.equal(row.detailAt, projects ? settingsAt : row.metricsAt);
    assert.equal(row.materialsAt, elapsed < end ? first : f.state.at);
    assert.deepEqual(row.detailIssues, []);
    const detail = f.center.snapshot('admin', f.ids, account).accounts[0].detail;
    assert.equal(detail.settingsAt, row.detailAt);
    assert.equal(detail.materialsAt, row.materialsAt);
  }
  checkReads(f, account, first, {rooms: every(20), costs: every(30), metrics, standard: metrics,
    inventory: projects ? [0, 240] : metrics, tasks: projects ? [0, 180] : [], materials: [0, end]});
});

test('120 户同场按正式 220 毫秒场次间隔持续轮询，跨轮排队时仍能读取到期订单', {timeout: 60_000}, async t => {
  const f = await setup(t, 120, undefined, 1000);
  f.state.live = new Set(f.ids);
  f.state.spending = new Set(f.ids.slice(0, 4));
  await f.select(f.ids);
  f.state.pace = createOrgbravoReadThrottle();
  const started = performance.now();
  for (let i = 0; i < 36 && f.summary().rooms[0]?.orderCount !== 1; i++) await f.tick(1000);
  const [live] = f.summary().rooms;
  t.diagnostic(JSON.stringify({场次请求: f.queried(paths.rooms).length, 关联户: live.accountIds.length, 订单: f.calls(orders).length}));
  assert.equal(live.accountIds.length, 120);
  assert.equal(live.orderCount, 1);
  assert.equal(f.calls(orders).length, 1);
  for (let i = 0; i < 5 && f.summary().rooms[0].ordersAt === live.ordersAt; i++) {
    const before = performance.now();
    await f.tick(i ? 1000 : 30_000);
    await delay(Math.max(0, 1000 - (performance.now() - before)));
  }
  assert.equal(f.calls(orders).length, 2);
  assert.ok(f.summary().rooms[0].ordersAt >= live.ordersAt + 30_000);
  const stats = f.state.pace.readStats().paths[paths.rooms];
  assert.equal(stats.intervalMs, 220);
  assert.equal(stats.queueTimeouts, 0);
  assert.equal(stats.requestTimeouts, 0);
  assert.ok(stats.requests >= f.ids.length);
  assert.ok(stats.requests <= 1 + Math.floor((performance.now() - started) / 220));
});

test('连续九分钟巡检零消耗同房户，明细分轮更新不跨五分钟有效期', async t => {
  const f = await setup(t, 8);
  f.state.live = new Set(f.ids);
  await f.select(f.ids);
  for (let i = 0; i < 4; i++) await f.tick(1000);
  for (let i = 0; i < 54; i++) {
    await f.tick(10_000);
    for (const account of f.summary().accounts) {
      assert.equal(account.stale, false);
      assert.equal(account.detailAt, account.materialsAt);
      assert.equal(account.detailAt, account.metricsAt);
      assert.ok(f.state.at - account.detailAt < 300_000);
    }
  }
  for (const account of f.ids) {
    const starts = f.state.calls.filter(call => call.path === paths.standard && call.params.advertiser_id === account)
      .map(call => call.at);
    assert.equal(starts.length, 3);
    for (let i = 1; i < starts.length; i++) {
      const gap = starts[i] - starts[i - 1];
      assert.ok(gap >= 240_000 && gap < 300_000, String(gap));
    }
  }
});

for (const watched of [true, false]) test('在播零消耗转正立即补齐该户，' +
    (watched ? '被关注的多页户满 60 秒只查核心报表' : '同房两户按各自 96 秒核对设置') +
    '，手动与 SPI 刷新绕过缓存', {timeout: 10_000}, async t => {
  const f = await setup(t, 2, undefined, 5_000, recentStart(watched ? 90_000 : 125_000)), [account, other] = f.ids;
  f.state.live = new Set(f.ids);
  if (watched) f.state.projects.add(account);
  await f.select(f.ids);
  if (watched) f.center.watch('admin', f.ids, [account]);
  await f.tick(1000);
  const first = f.state.at;
  f.state.spending.add(account);
  const end = watched ? 80 : 116;
  for (let elapsed = 1; elapsed <= end; elapsed++) {
    await f.tick(1000);
    const [active, quiet] = f.summary().accounts;
    assert.equal(active.metricsAt, first + 1000 * (elapsed < 20 ? 0 : elapsed < end ? 20 : end));
    assert.equal(quiet.metricsAt, first + (elapsed < 96 ? 0 : 96_000));
    assert.equal(active.materialsAt, first + (elapsed < 20 ? 0 : 20_000));
    assert.equal(quiet.materialsAt, first);
    assert.ok(!active.stale && !quiet.stale);
  }
  const rooms = watched ? [0, 20, 40, 60, 80] : [0, 20, 68, 116];
  const costs = watched ? [0, 30, 60] : [0, 30, 60, 90];
  const settings = watched ? [0, 20] : [0, 20, 116];
  checkReads(f, account, first, {rooms, costs, metrics: [0, 20, end], standard: settings,
    inventory: settings, tasks: watched ? [0, 20] : [], materials: [0, 20]});
  const quiet = watched ? [0] : [0, 96];
  checkReads(f, other, first, {rooms, costs, metrics: quiet, standard: quiet, inventory: quiet, tasks: [], materials: [0]});
  f.reset();
  f.center.invalidate({accountId: other});
  f.center.refresh('admin', f.ids, [account]);
  await f.tick(1);
  assert.deepEqual(f.queried(paths.standard), f.ids);
  assert.deepEqual(f.core().sort(), f.ids);
  assert.equal(f.calls(paths.report).length, 10);
  assert.ok(f.summary().accounts.every(row => row.detailAt === f.state.at && row.stale === false));
});

test('新关注只为零消耗户强制补读一次，随后按四分钟调度', async t => {
  const f = await setup(t, 1);
  f.state.live = new Set(f.ids);
  await f.select(f.ids);
  await f.tick(1000);
  f.reset();
  f.center.watch('admin', f.ids, f.ids);
  await f.tick(1);
  assert.deepEqual(f.queried(paths.standard), f.ids);
  f.reset();
  await f.tick(60_000);
  assert.deepEqual(f.core(), []);
  await f.tick(180_000);
  assert.deepEqual(f.queried(paths.standard), f.ids);
});

test('同场托管户和多号关联户按分钟更新完整清单，释放后停止强制刷新', {timeout: 10_000}, async t => {
  const f = await setup(t, 3, id(1), 5_000, recentStart(125_000)), [account, multi, single] = f.ids;
  f.state.projects.add(account);
  f.state.live = new Set(f.ids);
  f.state.spending.add(account);
  await f.select(f.ids);
  await f.tick(1000);
  const first = f.state.at;
  const scope = {accountId: account, roomId: room.room_id, leaseId: id(900)};
  const result = await f.operations.dispatch('admin', {...scope, action: 'claimManaged', durationMinutes: 10, maxActions: 1,
    targets: [{edition: 'standard', id: id(700), enable: false, pause: true}]});
  assert.equal(result.leaseUntil, first + 90_000);
  f.reset();
  await f.tick(60_000);
  assert.deepEqual(f.queried(paths.standard), [account, multi]);
  assert.equal(f.summary().accounts.find(row => row.accountId === single).detailAt, first);
  await f.operations.dispatch('admin', {...scope, action: 'releaseManaged'});
  f.reset();
  await f.tick(60_000);
  assert.deepEqual(f.core(), [account]);
  assert.deepEqual(f.queried(paths.standard), []);
  assert.equal(f.calls(paths.report).length, 3);
  assert.equal(f.summary().accounts[0].detailAt, first + 60_000);
});

test('仅受众报表限流时保留已查项目，不能用于分析与托管，冷却到期重采', async t => {
  const f = await setup(t, 1), [account] = f.ids;
  f.state.projects.add(account);
  f.state.live.add(account);
  f.state.spending.add(account);
  f.state.limit = {account, code: 40130, tasks: true};
  await f.select(f.ids);
  await f.tick(1000);
  const view = f.center.snapshot('admin', f.ids, account);
  const [row] = view.accounts;
  assert.equal(view.health.collection.details.throttled, 1);
  assert.equal(row.detailAt, f.state.at);
  assert.equal(row.metricsAt, f.state.at);
  assert.equal(row.detail.standard[0].id, id(700));
  assert.equal(row.detailPartial, true);
  assert.equal(row.stale, true);
  assert.ok(row.detailIssues.includes('tasksReport'));
  assert.notEqual(row.analysisCore, true);
  assert.ok(!f.calls(paths.report).some(params => params.data_topic.includes('MATERIAL')));
  await assert.rejects(f.operations.dispatch('admin', {action: 'claimManaged', accountId: account, roomId: room.room_id,
    leaseId: id(901), durationMinutes: 10, maxActions: 1, targets: [{edition: 'standard', id: id(700), enable: false, pause: true}]}),
  error => error.status === 409);
  f.reset();
  f.state.limit = null;
  await f.tick(44_999);
  assert.deepEqual(f.core(), []);
  await f.tick(1);
  assert.deepEqual(f.core(), [account]);
  assert.equal(f.summary().accounts[0].stale, false);
});

test('素材缺失时正文与摘要的设置时间冲突或刷新未完成，均不允许分析', async t => {
  const f = await setup(t, 1), [account] = f.ids;
  f.state.live.add(account);
  f.state.spending.add(account);
  f.state.limit = {account, code: 40130};
  await f.select(f.ids);
  await f.tick(1000);
  const detail = () => f.center.snapshot('admin', f.ids, account).accounts[0];
  assert.equal(detail().analysisCore, true);
  f.db.prepare("UPDATE td_center_detail SET detail=json_set(detail,'$.settingsAt',?) WHERE accountId=?")
    .run(f.state.at - 1, account);
  assert.notEqual(detail().analysisCore, true);
  assert.deepEqual(detail().detailIssues, ['unknown']);
  f.center.invalidate({accountId: account});
  assert.notEqual(f.summary().accounts[0].analysisCore, true);
});

for (const code of [40130, 40100, 429]) {
  test('素材报表限流 ' + code + ' 保留核心与原始时间，退避范围和恢复时点按上游执行', async t => {
    const f = await setup(t, 2), [account, other] = f.ids;
    f.state.live = new Set(f.ids);
    f.state.spending = new Set(f.ids);
    await f.select(f.ids);
    await f.tick(1000);
    assert.ok(f.summary().accounts.every(row => row.stale === false));
    f.state.limit = {account, code};
    f.center.invalidate({accountId: account});
    await f.tick(1);
    const view = f.summary();
    assert.equal(view.health.throttled, code === 429);
    if (code !== 429) assert.equal(view.health.collection.details.throttled, code === 40130 ? 1 : 2);
    assert.equal(view.health.directory.retrying, 1);
    for (const row of [view.accounts[0], f.center.snapshot('admin', f.ids, account).accounts[0]]) {
      assert.equal(row.detailAt, f.state.at);
      assert.equal(row.metricsAt, f.state.at);
      assert.equal(row.materialsAt, null);
      assert.ok(row.detailIssues.includes('materialsLimit'));
      assert.equal(row.analysisCore, true);
      assert.equal(row.detailPartial, true);
      assert.equal(row.stale, true);
    }
    f.reset();
    f.state.limit = null;
    f.center.invalidate({accountId: other});
    await f.tick(44_999);
    assert.deepEqual(f.core(), code === 40130 ? [other] : []);
    f.reset();
    await f.tick(1);
    assert.deepEqual(f.core().sort(), code === 40130 ? [account] : f.ids);
    const after = f.summary();
    assert.equal(after.health.directory.retrying, 0);
    assert.equal(after.health.throttled, false);
    assert.ok(!after.health.collection?.details);
    assert.equal(after.accounts[0].metricsAt, f.state.at);
    assert.equal(after.accounts[0].detailAt, f.state.at - 45_000);
    assert.equal(after.accounts[0].materialsAt, f.state.at);
    assert.equal(after.accounts[0].stale, false);
    assert.deepEqual(after.accounts[0].detailIssues, []);
  });
}
