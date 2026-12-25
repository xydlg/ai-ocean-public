import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createCenter} from '../src/orgbravo/center.mjs';
import {planFor} from '../src/orgbravo/control-evidence.mjs';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {oceanPaths as paths} from '../src/orgbravo/ocean-data.mjs';
import {readLimit} from '../src/orgbravo/ocean-throttle.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';

const start = Date.parse('2026-12-14T12:00:00+08:00');
const id = index => String(9400000000000000000n + BigInt(index));
const live = Array.from({length: 6}, (_, i) => id(i));
const [main, ...idle] = live;
const waiting = id(6), excluded = id(7), accounts = [...live, waiting, excluded];
const company = '示例乙企业有限公司';
const host = 'live_host', other = 'waiting_host', orders = 'orders';
const room = {room_id: id(20), anchor_id: id(21), aweme_id: host, anchor_nick: '验收主播', room_status: 'LIVING'};
const target = {roomId: room.room_id, accountId: main, edition: 'standard', id: id(30), enabled: false};
const listPaths = [paths.standard, paths.marketing, paths.parents];
const basic = ['STD_BASIC_DATA', 'BASIC_DATA', 'tasks'];
const materials = ['STD_MATERIAL_DATA', 'MATERIAL_DATA'];
const detailPaths = [...listPaths, ...basic, ...materials, paths.tools, paths.audience];

function page(params, rows) {
  const {page, page_size} = params.page_info ?? params;
  const offset = (page - 1) * page_size;
  return {[params.data_topic ? 'rows' : 'list']: rows.slice(offset, offset + page_size),
    page_info: {page, page_size, total_page: Math.ceil(rows.length / page_size), total_number: rows.length}};
}

function platform(path, params, state) {
  const account = params.advertiser_id;
  const spend = key => state.spending.has(key) ? 100 + state.second : 0;
  const base = 30 + 5 * accounts.indexOf(account);
  const project = id(base), parent = id(base + 1), unit = id(base + 2), task = id(base + 3);
  const ad = {native_setting: {aweme_id: host}, opt_status: 'ENABLE', budget: '500', cpa_bid: '30'};
  function metric(dimensions, percent) {
    const cost = spend(account) * percent / 100;
    return {dimensions, metrics: {stat_cost: cost.toFixed(2), show_cnt: Math.floor(cost * 10),
      click_cnt: Math.floor(cost), convert_cnt: Math.floor(cost / 5), game_pay_count: Math.floor(cost / 10)}};
  }
  switch (path) {
    case paths.grants: return {list: [{account_name: company, account_id: id(10),
      account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', is_valid: true}]};
    case paths.enterprise: return {accounts: accounts.map(account_id => ({account_id, account_type: 'AD'}))};
    case paths.advertiser: return params.advertiser_ids.map(id => ({company, id}));
    case paths.awemes: return page(params, [{aweme_id: account === waiting ? other : host, auth_status: 'AUTHRIZED'}]);
    case paths.rooms: return page(params, state.offline.has(account) ? [] :
      [{...room, room_create_time: state.opened, fields: {std_ad_cost_amount_td: spend(account)}}]);
    case paths.costs: return page(params, params.account_ids.slice(1, -1).split(',').map(account_id =>
      ({account_id, date: params.start_date, cost: spend(account_id)})));
    case orders: return {asOf: state.start + state.second * 1000, partial: false,
      rows: params.map(row => ({...row, count: 1 + Math.floor(state.second / 60), partial: false}))};
    case paths.standard: return page(params, Array.from({length: state.paged === account ? 101 : 1},
      (_, index) => ({...ad, project_id: index ? id(1000 + index) : project})));
    case paths.parents: return page(params, [{...ad, project_id: parent}]);
    case paths.marketing: return page(params, [{...ad, project_id: parent, promotion_id: unit}]);
    case paths.tools: return {project_adjust_info: [{project_id: project}]};
    case paths.audience: return page(params, [{schedule_id: task, project_id: project, first_status: 'ADJUSTING',
      second_status: [], delivery_setting: {setting_type: 'RATIO', cpa_bid_rate: 20}}]);
    case paths.report: {
      const dimensions = {cdp_project_id: project};
      if (params.data_topic === 'STD_BASIC_DATA') return page(params, [params.dimensions.includes('audience_adjustment_id')
        ? metric({...dimensions, audience_adjustment_id: task}, 20) : metric(dimensions, 60)]);
      if (params.data_topic === 'BASIC_DATA') return page(params, [metric({cdp_promotion_id: unit}, 40)]);
      if (params.data_topic === 'MATERIAL_DATA') {
        return page(params, [metric({cdp_promotion_id: unit, material_id: id(base + 4)}, 10)]);
      }
      if (params.data_topic === 'STD_MATERIAL_DATA') {
        const length = state.drift && account === main ? 100 + params.page : 1;
        return page(params, Array.from({length}, (_, i) => metric({...dimensions, material_id: id(100 + i)}, i ? 0 : 30)));
      }
    }
  }
  throw new Error('未识别的采集请求 ' + path);
}

async function fixture(t, origin = start) {
  const db = new DatabaseSync(':memory:');
  const opened = new Date(origin - 60_000 + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
  const state = {start: origin, opened, second: 0, offline: new Set([waiting]), spending: new Set([main]), drift: false, limited: null};
  const now = () => origin + state.second * 1000;
  const calls = [], errors = [];
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const path = url.pathname.slice(1), params = JSON.parse(url.searchParams.get('params'));
      const name = params.dimensions?.includes('audience_adjustment_id') ? 'tasks' : params.data_topic ?? path;
      const ids = path === paths.costs ? params.account_ids.slice(1, -1).split(',') : [params.advertiser_id];
      const call = {name, ids, second: Number(url.searchParams.get('issued')), page: params.page};
      calls.push(call);
      if (state.beforeRead) await state.beforeRead(call);
      if (state.limited === name && params.advertiser_id === main) {
        return response.writeHead(200, {'Retry-After': String(state.retryAfter ?? 90)})
          .end(JSON.stringify({code: state.limitCode ?? 40130}));
      }
      const data = platform(path, params, state);
      response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({code: 0, data}));
    } catch (error) {
      errors.push(error);
      response.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  async function get(path, params, signal) {
    const url = new URL('http://127.0.0.1:' + server.address().port + '/' + path);
    url.searchParams.set('issued', String(state.second));
    url.searchParams.set('params', JSON.stringify(params));
    const response = await fetch(url, {signal, redirect: 'error'});
    const {data, code} = await response.json();
    if (code) throw readLimit(path, params.advertiser_id, code, response.headers.get('retry-after'));
    return data;
  }
  const selection = createSelection({db, now, changed: () => center.selectionChanged()});
  const open = () => createCenter({db, selection, now, ocean: createOcean({get}), roundBudgetMs: 5000,
    orders: (queries, signal) => get(orders, queries, signal)});
  let center = open();
  async function restart() {
    await center.close();
    center = open();
  }
  t.after(async () => {
    await center.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
    assert.deepEqual(errors, []);
  });
  const snapshot = () => center.snapshot('admin', accounts);
  const times = (name, account) => calls.filter(row => row.name === name && row.ids.includes(account)).map(row => row.second);
  await center.tick();
  assert.equal(snapshot().health.directory.awemes, 0);
  const selected = [...live, waiting];
  center.requestAwemeRefresh(selected);
  for (let i = 0; i < 8 && snapshot().health.directory.awemes !== selected.length; i++) await center.tick();
  assert.equal(snapshot().health.directory.awemes, selected.length);
  assert.deepEqual(times(paths.awemes, excluded), []);
  for (const [awemeId, accountIds] of [[host, live], [other, [waiting]]]) {
    selection.dispatch({deviceId: 'admin', summary: snapshot(), authorize: () => center.health().directoryReady,
      request: {action: 'save', awemeId, accountIds, enabled: true, version: selection.version()}});
  }
  let next = 0;
  async function through(second) {
    for (; next <= second; next += 5) {
      state.second = next;
      await center.tick();
    }
    return snapshot();
  }
  return {state, through, now, times, calls, restart, refresh: accountId => center.invalidate({accountId})};
}

test('同房六户仅一户消耗，智擎清单按系统时间过期时随核心报表重读，其他层独立更新，旧开关不可调控', async t => {
  const f = await fixture(t);
  const initial = await f.through(30);
  assert.deepEqual(initial.rooms[0].accountIds, live);
  assert.equal(initial.rooms[0].partial, false);
  assert.equal(planFor(initial, target, f.now()).before.enabled, true);
  const mid = await f.through(120);
  const [account] = mid.accounts;
  assert.deepEqual([account.metricsAt, account.detailAt, account.materialsAt], [f.now(), start, start]);
  assert.deepEqual([account.detail.standard[0], account.detail.marketing[0], account.detail.tasks[0]].map(row => row.spendFen),
    [13_200, 8800, 4400]);
  assert.deepEqual(account.detail.materials, initial.accounts[0].detail.materials);
  assert.throws(() => planFor(mid, target, f.now()), /过期/);
  const final = await f.through(300);
  assert.equal(final.accounts[0].materialsAt, start + 240_000);
  assert.equal(final.accounts[0].metricsAt, f.now());
  assert.equal(final.accounts[0].detailAt, start + 180_000);
  for (const name of [paths.standard, ...basic]) assert.deepEqual(f.times(name, main), [0, 60, 120, 180, 240, 300], name);
  for (const name of [paths.marketing, paths.parents, ...materials]) assert.deepEqual(f.times(name, main), [0, 240], name);
  for (const name of [paths.tools, paths.audience]) assert.deepEqual(f.times(name, main), [0, 180], name);
  assert.deepEqual(f.times(paths.rooms, main), Array.from({length: 16}, (_, i) => 20 * i));
  assert.deepEqual(f.times(paths.costs, main), Array.from({length: 11}, (_, i) => 30 * i));
  for (const id of idle) {
    const times = f.times('STD_BASIC_DATA', id);
    assert.equal(times.length, 2);
    assert.ok(times[0] <= 30 && times[1] - times[0] >= 240);
    for (const name of detailPaths) assert.deepEqual(f.times(name, id), times, name);
  }
  assert.deepEqual(final.accounts.slice(-2).map(row => row.collectionStatus), ['waiting', 'excluded']);
  assert.ok(f.times(paths.rooms, waiting).length > 0);
  assert.deepEqual(f.times(paths.rooms, excluded), []);
  for (const id of [waiting, excluded]) {
    for (const name of [paths.costs, ...detailPaths]) assert.deepEqual(f.times(name, id), [], name);
  }
});

test('同号另一户在播不能代替本户确认，零消耗转正立即补采，失去在播回执后停采', async t => {
  const f = await fixture(t);
  const late = live.at(-1), changed = idle[0];
  f.state.offline.add(late);
  const first = await f.through(30);
  assert.deepEqual(first.rooms[0].accountIds, live.slice(0, -1));
  assert.equal(first.rooms[0].orderCount, null);
  assert.ok(f.times(paths.rooms, late).length > 0);
  for (const name of [paths.costs, ...detailPaths]) assert.deepEqual(f.times(name, late), [], name);
  f.state.offline.delete(late);
  f.state.spending.add(changed);
  const active = await f.through(60);
  assert.deepEqual(active.rooms[0].accountIds, live);
  assert.ok(active.rooms[0].orderCount > 0);
  for (const name of detailPaths) assert.deepEqual(f.times(name, changed), [0, 40], name);
  assert.equal(active.accounts[1].detail.standard[0].spendFen, 8400);
  f.state.offline.add(changed);
  const paused = await f.through(125);
  assert.equal(paused.accounts[1].collectionStatus, 'waiting');
  assert.equal(paused.accounts[1].detail, null);
  assert.equal(paused.accounts[1].costAt, null);
  for (const name of [paths.costs, ...detailPaths]) assert.ok(f.times(name, changed).every(time => time <= 60), name);
});

test('智擎素材跨页由 101 增至 102 条时保留核心和另一版素材，自动补读成功后解除缺口', async t => {
  const f = await fixture(t);
  f.state.drift = true;
  const first = await f.through(30);
  const [account] = first.accounts;
  assert.deepEqual(f.calls.filter(call => call.name === 'STD_MATERIAL_DATA' && call.ids.includes(main)).map(call => call.page), [1, 2]);
  assert.equal(account.analysisCore, true);
  assert.equal(account.detailPartial, true);
  assert.deepEqual(account.detailIssues.toSorted(), ['materialsChanged', 'materialsStandard']);
  assert.deepEqual(account.detail.materials.map(row => row.edition), ['marketing']);
  assert.deepEqual([account.detail.standard[0].spendFen, account.detail.marketing[0].spendFen, account.detail.tasks[0].spendFen],
    [6000, 4000, 2000]);
  assert.throws(() => planFor(first, target, f.now()), /不完整/);
  f.state.drift = false;
  const recovered = await f.through(60);
  const [fresh] = recovered.accounts;
  assert.equal(fresh.metricsAt, f.now());
  assert.equal(fresh.detailPartial, false);
  assert.deepEqual(fresh.detailIssues, []);
  assert.notEqual(fresh.analysisCore, true);
  assert.deepEqual(fresh.detail.materials.map(row => row.edition).sort(), ['marketing', 'standard']);
  assert.equal(fresh.detail.standard[0].spendFen, 9600);
  assert.equal(planFor(recovered, target, f.now()).before.enabled, true);
});

test('单户核心报表 40130 按户退避，不中断同房其他户、场次、日报和订单，冷却后自动恢复', async t => {
  const f = await fixture(t);
  f.state.limited = 'STD_BASIC_DATA';
  const first = await f.through(30);
  assert.equal(first.health.throttled, false);
  assert.equal(first.health.collection.details.throttled, 1);
  assert.ok(first.accounts.slice(1, 6).every(row => row.detail && !row.detailPartial));
  f.state.limited = null;
  const during = await f.through(85);
  assert.deepEqual(f.times('STD_BASIC_DATA', main), [0]);
  assert.equal(during.accounts[0].costAt, start + 60_000);
  assert.ok(during.rooms[0].observedAt >= start + 80_000);
  assert.ok(during.rooms[0].ordersAt > first.rooms[0].ordersAt);
  assert.equal(during.rooms[0].orderCount, 2);
  const recovered = await f.through(90);
  assert.deepEqual(f.times('STD_BASIC_DATA', main), [0, 90]);
  assert.equal(recovered.accounts[0].metricsAt, f.now());
  assert.equal(recovered.accounts[0].detailPartial, false);
  assert.equal(recovered.health.directory.retrying, 0);
});

test('单户素材限流保留可核实的核心指标，冷却前不重试，补齐后恢复完整明细', async t => {
  const f = await fixture(t);
  f.state.limited = 'STD_MATERIAL_DATA';
  const first = await f.through(30);
  const [account] = first.accounts;
  assert.equal(account.analysisCore, true);
  assert.equal(account.detailPartial, true);
  assert.ok(account.detailIssues.includes('materialsLimit'));
  assert.equal(account.detail.standard[0].spendFen, 6000);
  assert.throws(() => planFor(first, target, f.now()), /不完整/);
  f.state.limited = null;
  await f.through(85);
  assert.deepEqual(f.times('STD_MATERIAL_DATA', main), [0]);
  const recovered = await f.through(90);
  assert.deepEqual(f.times('STD_MATERIAL_DATA', main), [0, 90]);
  assert.equal(recovered.accounts[0].detailPartial, false);
  assert.equal(recovered.accounts[0].detail.standard[0].spendFen, 11_400);
  assert.equal(recovered.health.directory.retrying, 0);
});

for (const limited of [false, true]) {
  test('智擎列表' + (limited ? '共享 40100 冷却' : '正常采集') + '期间，同场有效清单直接复用，只更新三份核心报表', async t => {
    // 按系统时间选取已结束的整分钟，避开跨日和十分钟边界前的提前刷新。
    const minute = Math.floor(Date.now() / 60_000);
    const origin = (minute - ([0, 9].includes(minute % 10) ? 2 : 1)) * 60_000;
    const f = await fixture(t, origin);
    const [warm] = idle;
    f.state.spending.add(warm);
    const initial = await f.through(30);
    if (limited) {
      f.state.limited = paths.standard;
      f.state.limitCode = 40100;
      f.refresh(main);
    }
    const during = await f.through(60);
    const row = during.accounts[1];
    assert.deepEqual(f.times(paths.standard, main), limited ? [0, 35] : [0]);
    assert.equal(during.health.directory.retrying, limited ? 1 : 0);
    assert.equal(row.detailPartial, false);
    assert.equal(row.stale, false);
    assert.equal(row.metricsAt, f.now());
    assert.equal(row.detailAt, initial.accounts[1].detailAt);
    assert.equal(row.materialsAt, initial.accounts[1].materialsAt);
    assert.deepEqual([row.detail.standard[0], row.detail.marketing[0], row.detail.tasks[0]].map(item => item.spendFen),
      [9600, 6400, 3200]);
    for (const name of detailPaths) assert.deepEqual(f.times(name, warm), basic.includes(name) ? [0, 60] : [0], name);
  });
}

test('智擎列表 40100 保留标准版单元与素材，过期清单不可用，强刷和到期补读遵守冷却', async t => {
  const f = await fixture(t);
  const [warm, forced] = idle;
  f.state.spending.add(warm);
  const initial = await f.through(30);
  const prior = initial.accounts[1];
  const original = f.times(paths.standard, forced);
  f.state.limited = paths.standard;
  f.state.limitCode = 40100;
  f.refresh(main);
  const first = await f.through(35);
  const [row] = first.accounts;
  assert.equal(first.health.throttled, false);
  assert.equal(row.detailPartial, true);
  assert.equal(row.stale, true);
  assert.notEqual(row.analysisCore, true);
  assert.ok(row.detailIssues.includes('standardList'));
  assert.deepEqual(row.detail.standard, []);
  assert.deepEqual(row.detail.tasks, []);
  assert.equal(row.detail.marketing[0].spendFen, 5400);
  assert.deepEqual(row.detail.materials.map(item => [item.edition, item.spendFen]), [['marketing', 1350]]);
  assert.throws(() => planFor(first, {...target, edition: 'marketing', id: id(32)}, f.now()), /不完整/);
  f.state.limited = null;
  f.refresh(forced);
  const during = await f.through(120);
  assert.deepEqual(f.times(paths.standard, main), [0, 35]);
  assert.deepEqual(f.times(paths.standard, forced), original);
  assert.deepEqual(f.times('BASIC_DATA', main), [0, 35, 95]);
  assert.deepEqual(f.times('MATERIAL_DATA', main), [0, 35]);
  assert.equal(during.accounts[0].detail.marketing[0].spendFen, 7800);
  assert.equal(during.accounts[0].materialsAt, start + 35_000);
  assert.deepEqual(f.times(paths.standard, warm), [0]);
  assert.deepEqual(f.times('STD_BASIC_DATA', warm), [0, 60, 120]);
  assert.deepEqual(f.times('BASIC_DATA', warm), [0, 60, 120]);
  assert.equal(during.accounts[1].detailPartial, true);
  assert.equal(during.accounts[1].stale, true);
  assert.ok(during.accounts[1].detailIssues.includes('standardList'));
  assert.equal(during.accounts[1].metricsAt, start + 120_000);
  assert.equal(during.accounts[1].detailAt, prior.detailAt);
  assert.equal(during.accounts[1].materialsAt, prior.materialsAt);
  assert.deepEqual(during.accounts[1].detail.standard, []);
  assert.deepEqual(during.accounts[1].detail.tasks, []);
  assert.equal(during.accounts[1].detail.marketing[0].spendFen, 8800);
  assert.deepEqual(during.accounts[1].detail.materials, prior.detail.materials.filter(item => item.edition === 'marketing'));
  assert.throws(() => planFor(during, {...target, accountId: warm, id: id(35)}, f.now()), /不完整/);
  assert.ok(during.accounts[2].detailIssues.includes('standardList'));
  assert.equal(during.health.directory.retrying, 3);
  const recovered = await f.through(130);
  assert.deepEqual(f.times(paths.standard, main), [0, 35, 125]);
  assert.deepEqual(f.times(paths.standard, warm), [0, 125]);
  assert.equal(recovered.accounts[1].detail.standard[0].spendFen, 13_500);
  assert.deepEqual(f.times(paths.standard, forced), [...original, 125]);
  assert.ok(recovered.accounts.slice(0, 6).every(account => account.stale === false));
  assert.equal(recovered.health.directory.retrying, 0);
});

test('智擎列表共享冷却跨重启后六户仍采标准版，报表接口独立限流期间保持整类等待', async t => {
  const f = await fixture(t);
  f.state.limited = paths.standard;
  f.state.limitCode = 40100;
  f.state.retryAfter = 180;
  await f.through(30);
  f.state.limited = null;
  await f.restart();
  const during = await f.through(60);
  assert.ok(during.accounts.slice(0, 6).every(row => row.detailPartial && row.detailIssues.includes('standardList') &&
    row.detail.marketing.length === 1 && row.detail.materials[0].edition === 'marketing'));
  for (const account of live) {
    assert.ok(f.times(paths.standard, account).every(time => time === 0));
    assert.ok(f.times('BASIC_DATA', account).some(time => time > 30));
    assert.ok(f.times('MATERIAL_DATA', account).some(time => time > 30));
  }
  f.state.limited = 'BASIC_DATA';
  f.state.limitCode = 40110;
  f.state.retryAfter = 45;
  const expected = ['STD_BASIC_DATA', 'BASIC_DATA', paths.marketing, paths.parents];
  const pending = new Set(expected), arrived = Promise.withResolvers();
  f.state.beforeRead = ({name, second, ids: [account]}) => {
    if (second !== 65 || account !== main) return;
    pending.delete(name);
    if (!pending.size) arrived.resolve();
    if (name === 'BASIC_DATA') return arrived.promise;
  };
  f.refresh(main);
  await f.through(65);
  f.state.beforeRead = null;
  f.state.limited = null;
  f.refresh(idle[0]);
  await f.through(105);
  const launches = f.calls.filter(row => detailPaths.includes(row.name) && row.second >= 65);
  assert.deepEqual(launches.map(row => [row.second, row.name, ...row.ids]).sort(),
    expected.map(name => [65, name, main]).sort());
  const resumed = await f.through(120);
  assert.equal(resumed.accounts[0].metricsAt, start + 110_000);
  assert.ok(resumed.accounts[0].detailIssues.includes('standardList'));
  assert.deepEqual(f.times(paths.standard, main), [0]);
  const restored = await f.through(200);
  assert.ok(restored.accounts.slice(0, 6).every(row => row.stale === false));
  assert.ok(!restored.health.collection?.details);
  for (const account of live) assert.ok(f.times(paths.standard, account).at(-1) >= 180);
  for (const account of [waiting, excluded]) {
    for (const name of detailPaths) assert.deepEqual(f.times(name, account), []);
  }
});

test('同轮另一户已发出第一页时出现智擎列表共享退避，停止翻页并丢弃未读全的清单', async t => {
  const f = await fixture(t);
  const [paged] = idle;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.state.spending.add(paged);
  f.state.paged = paged;
  f.state.limited = paths.standard;
  f.state.limitCode = 40100;
  f.state.beforeRead = ({name, ids: [account], page}) => {
    if (name === 'MATERIAL_DATA' && account === main) release.resolve();
    if (name !== paths.standard || page !== 1) return;
    if (account === main) return entered.promise;
    if (account === paged) {
      entered.resolve();
      return release.promise;
    }
  };
  const result = await f.through(5);
  assert.deepEqual(f.times(paths.standard, paged), [0]);
  assert.deepEqual(f.times(paths.audience, paged), []);
  assert.deepEqual(result.accounts[1].detail.standard, []);
  assert.ok(result.accounts[1].detailIssues.includes('standardList'));
  assert.equal(result.accounts[1].detail.marketing[0].spendFen, 4000);
});

for (const code of [40130, 429]) {
  test('智擎列表 ' + code + ' 保持原有单户或全局退避，不误判为共享路径冷却', async t => {
    const f = await fixture(t);
    await f.through(30);
    f.state.limited = paths.standard;
    f.state.limitCode = code;
    f.refresh(main);
    const limited = await f.through(35);
    assert.equal(limited.health.throttled, code === 429);
    if (code === 40130) assert.deepEqual(limited.health.collection.details, {total: 6, throttled: 1});
    f.state.limited = null;
    f.refresh(idle[0]);
    await f.through(120);
    assert.deepEqual(f.times(paths.standard, main), [0, 35]);
    assert.deepEqual(f.times('BASIC_DATA', main), [0, 35]);
    assert.equal(f.times(paths.standard, idle[0]).includes(40), code === 40130);
    const restored = await f.through(130);
    assert.deepEqual(f.times(paths.standard, main), [0, 35, 125]);
    assert.equal(restored.accounts[0].stale, false);
    assert.equal(restored.health.throttled, false);
  });
}
