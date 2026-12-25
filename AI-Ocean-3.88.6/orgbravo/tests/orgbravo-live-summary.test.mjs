import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {startOrgbravoDemo} from '../scripts/orgbravo-demo.mjs';
import {needsReview, roomCosts, roomCostReadings, roomDuration} from '../src/orgbravo/web/insights.js';

const noon = Date.parse('2026-12-12T12:00:00+08:00');
const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '请在项目离线沙箱中配置 Playwright 后运行', timeout: 45_000};

async function fixture(t) {
  const demo = await startOrgbravoDemo({now: () => noon});
  t.after(() => demo.close());
  const response = await fetch(demo.url + '/api/state', {signal: t.signal});
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.deepEqual(view.rooms.map(row => row.status), ['LIVING', 'PAUSE', 'END']);
  return {url: demo.url, view};
}

test('开播时长跨日累计、超过一天不归零，下播按结束时间固定，时间不完整时不推算', () => {
  const startedAt = Date.parse('2024-04-08T22:00:00+08:00');
  const snapshot = Date.parse('2024-04-09T00:15:30+08:00');
  const room = {startedAt, endedAt: null, status: 'LIVING'};
  assert.equal(roomDuration(room, startedAt), '00:00:00');
  assert.equal(roomDuration(room, snapshot), '02:15:30');
  assert.equal(roomDuration(room, snapshot + 86_400_000), '26:15:30');
  assert.equal(roomDuration({...room, status: 'PAUSE'}, snapshot), '02:15:30');
  assert.equal(roomDuration({...room, status: 'END', endedAt: snapshot}, snapshot + 60_000), '02:15:30');
  for (const patch of [{startedAt: null}, {startedAt: snapshot + 1}, {status: 'PREPARING'}, {status: 'END'},
    {status: 'END', endedAt: startedAt - 1}, {status: 'END', endedAt: snapshot + 1}, {endedAt: snapshot}]) {
    assert.equal(roomDuration({...room, ...patch}, snapshot), null);
  }
});

function staggeredRoom(live) {
  return {...live, startedAt: noon - 8_130_000, orderCount: 20, ordersAt: noon - 45_000,
    sessionSpendFen: 420_500, costBasis: null, trend: live.trend.filter(row => row.at < noon - 45_000 && row.orderCount <= 20),
    spendByAccount: live.spendByAccount.map((row, i) => ({...row, at: noon - i * 2000, fen: i ? 0 : 420_500}))};
}

test('消耗和实单分时更新时仅展示参考成本，不将缺报、回退或未通过核验的场次计入', async t => {
  const {view} = await fixture(t);
  const room = staggeredRoom(view.rooms[0]);
  const read = (rooms, health) => roomCostReadings({...view, rooms, health: {...view.health, ...health}});
  const {costs, estimates} = read([room]);
  assert.equal(estimates.get(room.roomId).average, '¥210.25');
  assert.equal(costs.size, 0);
  assert.equal(needsReview(room, costs), true);
  assert.equal(read([{...room, orderCount: 0, trend: []}]).estimates.get(room.roomId).average, null);
  assert.equal(read([room, {...room}]).estimates.size, 0);
  assert.equal(read([room, {...room, roomId: '123'}]).estimates.size, 0);
  for (const patch of [{partial: true}, {costBasis: {}}, {reportRegressed: true}, {orderCount: null},
    {ordersAt: noon - 600_000}, {ordersAt: noon + 1}, {ordersAt: noon}, {sessionSpendFen: 420_499},
    {spendByAccount: room.spendByAccount.slice(1)}, {trend: [
      {partial: false, orderCount: 21, sessionSpendFen: 420_500}, {partial: false, orderCount: 20, sessionSpendFen: 420_500}]}]) {
    assert.equal(read([{...room, ...patch}]).estimates.size, 0, JSON.stringify(patch));
  }
  for (const health of [{directoryReady: false}, {ordersEnabled: false}, {collectorError: true}, {directoryAt: noon - 300_000}]) {
    assert.equal(read([room], health).estimates.size, 0);
  }
});

test('企业乙总览沿用场次核算校验，重复房间、重叠主播、失配和缺单待核实，准备中除外', async t => {
  const {view} = await fixture(t);
  const [live, pause, end] = view.rooms;
  assert.ok(live.accountIds.includes(pause.accountIds[0]));
  const review = rooms => {
    const costs = roomCosts({...view, rooms});
    return rooms.map(room => needsReview(room, costs));
  };
  assert.deepEqual(review(view.rooms), [false, false, false]);
  assert.deepEqual(review([live, {...live}, end]), [true, true, false]);
  assert.deepEqual(review([live, {...pause, anchorId: live.anchorId}, end]), [true, true, false]);
  assert.deepEqual(review([live, {...pause, awemeId: live.awemeId}]), [true, true]);
  for (const patch of [{partial: true}, {costBasis: null}, {orderCount: null}, {ordersAt: null},
    {accountIds: [live.accountIds[0], live.accountIds[0]]}, {ordersAt: noon - 600_000},
    {spendByAccount: [live.spendByAccount[0]]}]) {
    assert.deepEqual(review([{...live, ...patch}, pause]), [true, false]);
  }
  const preparing = {...live, status: 'PREPARING', startedAt: null, partial: true,
    ordersAt: null, orderCount: null, sessionSpendFen: null, costBasis: null};
  assert.deepEqual(review([preparing, pause]), [false, false]);
  const legacy = {...live};
  delete legacy.costBasis;
  const cost = roomCosts({...view, rooms: [legacy]}).get(live.roomId);
  assert.deepEqual([cost.spendFen, cost.orderCount, cost.average], [106_022, 29, '¥36.56']);
});

test('企业乙总览跟随筛选，按已核算金额和单量汇总，空缺、零单、断线与大额分开显示', options, async t => {
  const {url, view} = await fixture(t);
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  t.after(() => browser.close());
  const page = await browser.newPage({serviceWorkers: 'block'});
  const errors = [];
  page.setDefaultTimeout(7000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (new URL(request.url()).origin !== url) errors.push('页面请求超出演示地址');
  });
  await page.goto(url);
  const fields = ['living', 'spend', 'orders', 'cost', 'coverage'];
  const summary = (rooms, online) => page.locator('#live-overview').evaluate(async (root, args) => {
    const {roomCostReadings, renderLiveSummary} = await import('/insights.js');
    const {costs, estimates} = roomCostReadings(args.view);
    renderLiveSummary(args.view.rooms, costs, args.online, estimates);
    return args.fields.map(field => root.querySelector('#overview-' + field).textContent);
  }, {fields, view: {...view, rooms}, online});
  const [live, pause, end] = view.rooms;
  const reference = staggeredRoom(live);
  const labels = page.locator('.overview-summary dt');
  assert.deepEqual(await summary([reference], true),
    ['1', '¥4,205.00', '20', '¥210.25', '当前筛选 1 场 · 可核算 0 场 · 1 场仅供参考']);
  assert.deepEqual(await labels.allTextContents(), ['在播场次', '最新消耗', '最新实单', '参考成本']);
  assert.deepEqual(await summary([reference, pause], true),
    ['1', '¥172.48', '4', '¥43.12', '当前筛选 2 场 · 可核算 1 场 · 1 场仅供参考']);
  assert.deepEqual(await labels.allTextContents(), ['在播场次', '核算消耗', '核算实单', '实单成本']);
  assert.deepEqual(await summary([reference], false), ['—', '—', '—', '—', '当前筛选 1 场 · 等待同步']);
  const through = noon - 85_000;
  const paired = {...live, costBasis: {firstAt: through, through, spendFen: 10_001, orderCount: 2, unmatchedSpendFen: 96_021}};
  const missing = {...end, costBasis: null};
  assert.deepEqual(await summary([paired, pause, missing], true), ['1', '¥272.49', '6', '¥45.42', '当前筛选 3 场 · 可核算 2 场']);
  assert.deepEqual(await summary([live, {...live}], true), ['1', '—', '—', '—', '当前筛选 1 场 · 可核算 0 场']);
  assert.deepEqual(await summary([live], false), ['—', '—', '—', '—', '当前筛选 1 场 · 等待同步']);
  const single = (room, spendFen, orderCount) => ({...room, sessionSpendFen: spendFen, orderCount,
    costBasis: {...room.costBasis, spendFen, orderCount}, spendByAccount: [{...room.spendByAccount[0], fen: spendFen}]});
  assert.deepEqual(await summary([single(pause, 0, 0)], true), ['0', '¥0.00', '0', '—', '当前筛选 1 场 · 可核算 1 场']);
  assert.deepEqual(await summary([single(pause, 100, 0), single(end, 1, 2)], true),
    ['0', '¥1.01', '2', '¥0.51', '当前筛选 2 场 · 可核算 2 场']);
  const max = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(await summary([single(pause, max, 1), single(end, max - 1, 1)], true),
    ['0', '¥180,143,985,094,819.81', '2', '¥90,071,992,547,409.91', '当前筛选 2 场 · 可核算 2 场']);

  await page.reload();
  const shown = page.locator(fields.map(field => '#overview-' + field).join(', '));
  await page.locator('#overview-coverage').filter({hasText: '当前筛选 3 场 · 可核算 3 场'}).waitFor();
  const all = ['1', '¥1,390.80', '54', '¥25.76', '当前筛选 3 场 · 可核算 3 场'];
  const status = page.locator('#room-status[role="group"]');
  const buttons = status.locator('button');
  const pressed = () => buttons.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-pressed')));
  assert.deepEqual(await buttons.allTextContents(), ['开播', '下播']);
  assert.deepEqual(await pressed(), ['false', 'false']);
  assert.deepEqual(await shown.allTextContents(), all);
  await status.locator('button[value="LIVING"]').click();
  assert.deepEqual(await pressed(), ['true', 'false']);
  assert.deepEqual(await shown.allTextContents(), ['1', '¥1,060.22', '29', '¥36.56', '当前筛选 1 场 · 可核算 1 场']);
  const ended = status.locator('button[value="END"]');
  await ended.click();
  assert.deepEqual(await pressed(), ['false', 'true']);
  assert.deepEqual(await shown.allTextContents(), ['0', '¥158.10', '21', '¥7.53', '当前筛选 1 场 · 可核算 1 场']);
  await ended.click();
  assert.deepEqual(await pressed(), ['false', 'false']);
  assert.deepEqual(await shown.allTextContents(), all);
  await page.locator('#room-search').fill(pause.name);
  assert.deepEqual(await shown.allTextContents(), ['0', '¥172.48', '4', '¥43.12', '当前筛选 1 场 · 可核算 1 场']);
  await page.locator('#room-search').fill('不存在的主播');
  assert.deepEqual(await shown.allTextContents(), ['0', '—', '—', '—', '当前筛选 0 场 · 可核算 0 场']);
  assert.deepEqual(errors, []);
});
