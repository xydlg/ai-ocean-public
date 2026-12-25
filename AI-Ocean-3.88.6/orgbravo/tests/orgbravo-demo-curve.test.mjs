import assert from 'node:assert/strict';
import {copyFileSync, existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startOrgbravoDemo} from '../scripts/orgbravo-demo.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';

const minute = 60_000;
const noon = Date.parse('2026-12-12T12:00:00+08:00');
const midnight = Date.parse('2026-12-13T00:00:00+08:00');
const [primary, secondary, closed] = demoAccounts;
const currency = new Intl.NumberFormat('zh-CN', {style: 'currency', currency: 'CNY', currencyDisplay: 'narrowSymbol'});
const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright')); }
catch (error) {
  if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error;
}

async function state(demo) {
  const response = await fetch(demo.url + '/api/state', {signal: AbortSignal.timeout(5_000)});
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.equal(view.company, 'orgbravo');
  assert.equal(view.demo, true);
  assert.deepEqual(view.controlAccountIds, []);
  assert.deepEqual(view.watch, demoAccounts.map(row => row.accountId));
  assert.equal(view.health.timelineError, undefined);
  assert.equal(view.health.directoryReady, true);
  for (const account of view.accounts) {
    assert.equal(account.stale, false);
    const ads = [...account.detail.standard, ...account.detail.marketing];
    assert.equal(ads.reduce((sum, ad) => sum + ad.spendFen, 0), account.costFen);
  }
  for (const room of view.rooms) {
    assert.equal(room.partial, false);
    assert.deepEqual(room.spendByAccount.map(row => row.accountId), room.accountIds);
    assert.equal(room.spendByAccount.reduce((sum, row) => sum + row.fen, 0), room.sessionSpendFen);
    assert.ok(room.spendByAccount.every(row => row.at === room.observedAt));
  }
  return view;
}

async function archive(demo, day, asOf) {
  const response = await fetch(demo.url + '/api/archive', {
    method: 'POST', headers: {Origin: demo.url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0'},
    body: JSON.stringify({day}), signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  const {rows, ...summary} = await response.json();
  assert.deepEqual(summary, {ok: true, day, asOf, truncated: false});
  return rows;
}

function checkClosed(rows, at) {
  assert.equal(rows.length, 1);
  const {observedAt, ordersAt, ...session} = rows[0];
  const endedAt = at - 44 * minute;
  assert.deepEqual(session, {roomId: closed.host.roomId, awemeId: closed.host.awemeId, anchorName: '演示主播·云帆',
    spendScope: 'selectedAccounts', spendCoverage: 'confirmed', orderScope: 'anchorRoom',
    accountIds: [closed.accountId], startedAt: endedAt - 60 * minute, endedAt, sessionSpendFen: 15_810, orderCount: 21});
  assert.ok(observedAt >= endedAt && observedAt <= at);
  assert.ok(ordersAt >= endedAt && ordersAt <= at);
  return rows[0];
}

function samples(demo, live) {
  // 中心独占数据库，在两轮采集之间同步复制已提交的临时库。
  const file = join(demo.directory, 'samples.sqlite');
  copyFileSync(join(demo.directory, 'center', 'orgbravo-v2.sqlite'), file);
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    return db.prepare(`SELECT at, sessionSpendFen, orderCount, partial FROM td_timeline
      WHERE scope IN (SELECT scope FROM td_timeline WHERE at=? AND sessionSpendFen=0 AND orderCount=0)
      ORDER BY at`).all(live.startedAt).map(row => ({...row, partial: Boolean(row.partial)}));
  } finally { db.close(); }
}

function checkLive(demo, view, at) {
  const live = view.rooms.find(row => row.status === 'LIVING');
  assert.equal(live.roomId, primary.host.roomId);
  assert.equal(live.startedAt, at - 30 * minute);
  assert.equal(live.observedAt, at);
  assert.equal(live.ordersAt, at);
  assert.deepEqual(live.spendByAccount, [
    {accountId: primary.accountId, fen: 68_992, at},
    {accountId: secondary.accountId, fen: 37_030, at},
  ]);
  assert.equal(live.sessionSpendFen, 106_022);
  assert.equal(live.orderCount, 29);
  assert.deepEqual(live.costBasis, {firstAt: at, through: at, spendFen: 106_022, orderCount: 29, unmatchedSpendFen: 0});
  assert.equal(Math.round(live.costBasis.spendFen / live.costBasis.orderCount), 3656);
  const rows = samples(demo, live);
  assert.deepEqual(rows.map(row => row.at), Array.from({length: 31}, (_, i) => live.startedAt + i * minute));
  assert.deepEqual(rows[0], {at: live.startedAt, sessionSpendFen: 0, orderCount: 0, partial: false});
  assert.deepEqual(rows.at(-1), {at, sessionSpendFen: live.sessionSpendFen, orderCount: live.orderCount, partial: false});
  assert.ok(rows.every(row => !row.partial));
  const increments = rows.slice(1).map((row, index) => {
    assert.ok(row.orderCount >= rows[index].orderCount);
    assert.ok(row.sessionSpendFen > rows[index].sessionSpendFen);
    return row.sessionSpendFen - rows[index].sessionSpendFen;
  });
  assert.ok(new Set(increments).size > 3);
  assert.deepEqual(live.trend, rows.filter((_, i) => i % 5 === 0));
  assert.deepEqual(live.trend.map(row => row.orderCount), [0, 3, 10, 14, 18, 22, 29]);
  return live;
}

test('独立演示预热三十分钟，分户、日报和实单与 SQLite 一致，场次和复盘使用同一主播名', async t => {
  const demo = await startOrgbravoDemo({now: () => noon});
  t.after(() => demo.close());
  const view = await state(demo);
  const live = checkLive(demo, view, noon);
  const pause = view.rooms.find(row => row.status === 'PAUSE');
  const ended = view.rooms.find(row => row.status === 'END');
  assert.equal(pause.sessionSpendFen, 17_248);
  assert.equal(pause.orderCount, 4);
  assert.deepEqual(pause.costBasis, {firstAt: noon, through: noon, spendFen: 17_248, orderCount: 4, unmatchedSpendFen: 0});
  assert.ok(pause.trend.every(row => row.sessionSpendFen === 17_248 && row.orderCount === 4 && !row.partial));
  assert.equal(ended.sessionSpendFen, 15_810);
  assert.equal(ended.orderCount, 21);
  assert.deepEqual(ended.costBasis, {firstAt: ended.endedAt, through: ended.endedAt, spendFen: 15_810,
    orderCount: 21, unmatchedSpendFen: 0});
  assert.equal(ended.trend.at(-1).at, ended.endedAt);
  const archived = checkClosed(await archive(demo, '2026-12-12', noon), noon);
  assert.deepEqual([archived.anchorName, archived.observedAt, archived.ordersAt],
    [ended.anchorName, ended.observedAt, ended.ordersAt]);
  assert.deepEqual([live.anchorName, pause.anchorName, ended.anchorName],
    ['演示主播·春禾', '演示主播·秋月', '演示主播·云帆']);
  for (const room of view.rooms) {
    assert.equal(room.anchorName, room.name);
    for (const accountId of room.accountIds) {
      const account = view.accounts.find(row => row.accountId === accountId);
      assert.equal(account.awemes.find(row => row.awemeId === room.awemeId).anchorName, room.anchorName);
    }
  }
  assert.deepEqual(await archive(demo, '2026-12-11', noon), []);
  assert.deepEqual(view.accounts.map(row => row.costFen), demoAccounts.map(row => row.sampleFen));
  assert.equal(live.spendByAccount[0].fen + pause.sessionSpendFen, view.accounts[0].costFen);
  await demo.close();
  assert.equal(existsSync(demo.directory), false);
});

test('跨北京午夜本场累计连续，日报归零，昨日下播场次退出列表并保留在下播日复盘', async () => {
  for (const at of [midnight, midnight + 10 * minute]) {
    const demo = await startOrgbravoDemo({now: () => at});
    try {
      const view = await state(demo);
      const live = checkLive(demo, view, at);
      assert.deepEqual(view.rooms.map(row => row.status), ['LIVING', 'PAUSE']);
      assert.deepEqual(await archive(demo, '2026-12-13', at), []);
      const archived = checkClosed(await archive(demo, '2026-12-12', at), at);
      assert.ok(archived.observedAt < midnight && archived.ordersAt < midnight);
      assert.deepEqual(view.accounts.map(row => row.costFen), at === midnight ? [0, 0, 0] : [22_077, 11_850, 0]);
      const before = live.trend.find(row => row.at === midnight).sessionSpendFen;
      assert.equal(live.sessionSpendFen - before, view.accounts.reduce((sum, row) => sum + row.costFen, 0));
    } finally { await demo.close(); }
  }
});

test('直接使用原合成源保留准备、开播及原实单间隔，场次字段仍按旧方式缺省', async t => {
  let at = noon - minute;
  const source = await startDemoSources({now: () => at, openedAt: noon});
  t.after(() => source.close());
  const day = '2026-12-12';
  const rooms = () => source.ocean.rooms(primary.accountId, [primary.host.awemeId], day);
  assert.equal((await rooms())[0].status, 'PREPARING');
  at = noon + 3 * minute;
  const [live] = await rooms();
  assert.equal(live.status, 'LIVING');
  assert.equal(Object.hasOwn(live, 'reportedSpendFen'), false);
  assert.equal(Object.hasOwn(live, 'anchorName'), false);
  const [cost] = await source.ocean.costs([primary.accountId], day);
  assert.equal(cost.spendFen, primary.sampleFen + 3 * 830);
  const query = {name: primary.host.name, from: noon, to: null};
  const result = await source.orders([query]);
  assert.deepEqual(result, {asOf: at, partial: false, rows: [{...query, count: 4, partial: false}]});
});

test('同一次演示订单请求按业务时间左闭右开核算，保留最新实单和每行原查询范围', async t => {
  const asOf = noon + 3 * minute;
  let reads = 0;
  const calls = [];
  const source = await startDemoSources({openedAt: noon, now: () => { reads++; return asOf; },
    observe: (path, params) => calls.push({path, params})});
  t.after(() => source.close());
  const live = {name: primary.host.name, from: noon, to: null};
  const later = {...live, from: noon + 43_000};
  const ended = {...live, to: noon + 86_000};
  const queries = [live, later, live, live, live, live, live, ended];
  const cutoffs = [noon + 86_000, noon + 129_000, noon, asOf, asOf + 1, null, noon - 1, noon + 43_000];
  const result = await source.orders(queries, AbortSignal.timeout(3000), cutoffs);
  const row = {...live, count: 4, partial: false};
  assert.deepEqual(result, {asOf, partial: false, rows: [
    {...row, basis: {through: noon + 86_000, count: 1}},
    {...later, count: 4, partial: false, basis: {through: noon + 129_000, count: 2}},
    {...row, basis: {through: noon, count: 0}},
    {...row, basis: {through: asOf, count: 4}},
    row, row, row, {...ended, count: 1, partial: false},
  ]});
  assert.equal(reads, 1);
  assert.deepEqual(calls, [{path: 'demo-orders', params: queries}]);
  await assert.rejects(source.orders(queries, AbortSignal.abort(), cutoffs), {name: 'AbortError'});
  await assert.rejects(source.orders([live], undefined, []), /演示订单查询无效/u);
  await assert.rejects(source.orders([live], undefined, {through: asOf}), /演示订单查询无效/u);
  await assert.rejects(source.orders([{...live, through: asOf}], undefined, [asOf]), /演示订单查询无效/u);
  for (const to of [NaN, Infinity, -Infinity, noon - 1]) {
    await assert.rejects(source.orders([{...live, to}], undefined, [asOf]), /演示订单查询无效/u);
  }
  assert.equal(calls.length, 1);
  assert.equal(reads, 1);
  await assert.rejects(source.orders([{...live, to: asOf + 1}], undefined, [asOf]), /HTTP 400/u);
  const bad = [asOf - 0.5, String(asOf), -1, {toJSON: () => asOf}, NaN, Infinity];
  const invalid = await source.orders(bad.map(() => live), undefined, bad);
  assert.deepEqual(invalid, {asOf, partial: false, rows: bad.map(() => row)});
});

test('真实 Chrome 总览选场后工作台曲线连续，实单成本和分户金额正确，卡片与复盘显示相同主播名', {
  skip: !chromium && '设置 PLAYWRIGHT_PATH 运行 Chrome 集成验收', timeout: 45_000,
}, async t => {
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  t.after(() => browser.close());
  const context = await browser.newContext({serviceWorkers: 'block', viewport: {width: 1440, height: 1000}});
  const demo = await startOrgbravoDemo();
  t.after(() => demo.close());
  const errors = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === demo.url) return route.continue();
    errors.push('页面请求超出演示地址');
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => errors.push(error.message));
  const response = page.waitForResponse(reply => new URL(reply.url()).pathname === '/api/state');
  await page.goto(demo.url);
  await page.getByText('离线演示 · 合成数据', {exact: true}).waitFor();
  const snapshot = await (await response).json();
  const live = snapshot.rooms.find(row => row.status === 'LIVING');
  const card = page.locator('#room-grid').getByRole('button', {name: /演示主播·春禾/u});
  await card.waitFor();
  assert.ok(await page.locator('#room-insights').isHidden());
  const money = fen => currency.format(fen / 100);
  assert.deepEqual(live.costBasis, {firstAt: live.observedAt, through: live.observedAt, spendFen: 106_022,
    orderCount: 29, unmatchedSpendFen: 0});
  assert.deepEqual(await card.locator('.room-metric-value').allTextContents(),
    [String(live.orderCount), money(live.sessionSpendFen), money(live.costBasis.spendFen / live.costBasis.orderCount)]);
  await card.click();
  assert.equal(await page.locator('#desk-switch').inputValue(), live.roomId);
  assert.equal(await page.locator('#desk-room .room-item').getAttribute('data-room-id'), live.roomId);
  const plot = page.locator('#room-insights').getByRole('slider');
  await plot.locator('svg path').first().waitFor();
  assert.equal(await plot.getAttribute('aria-valuemax'), '7');
  assert.equal(await plot.locator('.insight-incomplete, .insight-gap, .insight-break').count(), 0);
  assert.equal(await page.getByText('数据有缺口', {exact: true}).isVisible(), false);
  for (const kind of ['spend', 'orders']) {
    const series = plot.locator('svg g.insight-' + kind);
    assert.equal(await series.locator('circle').count(), 7);
    const path = await series.locator('path').getAttribute('d');
    assert.equal(path.match(/M/gu).length, 1);
    assert.equal(path.match(/L/gu).length, 6);
  }
  const table = page.locator('#detail-data');
  const {accounts} = await state(demo);
  const daily = snapshot.accounts.filter(row => row.costFen > 0).sort((a, b) => b.costFen - a.costFen);
  for (const [scope, expected] of [['room', live.accountIds], ['all', daily.map(row => row.accountId)]]) {
    if (scope === 'all') await page.locator('#all-accounts').click();
    assert.equal(await page.locator('#' + scope + '-accounts').getAttribute('aria-pressed'), 'true');
    assert.equal(await table.isVisible(), expected.length > 0);
    if (expected.length) assert.deepEqual(await table.getByRole('columnheader').allTextContents(),
      ['广告户', '本场消耗', '版本', '当日累计']);
    assert.deepEqual(await table.locator('tbody td:first-child .entity-id').allTextContents(), expected);
    assert.ok(await page.locator('#detail-spend-toggle').isHidden());
    const rows = await table.locator('tbody tr').evaluateAll(lines => lines.map(line => {
      const amounts = [...line.querySelectorAll('td.table-num')];
      return {span: line.cells[0].rowSpan, version: line.querySelector('td.table-edition .tag')?.textContent,
        amounts: amounts.map(cell => cell.innerText), spendSpan: amounts[0].rowSpan};
    }));
    let index = 0;
    for (const accountId of expected) {
      const spend = live.spendByAccount.find(row => row.accountId === accountId);
      const split = live.editionSpendByAccount?.find(row => row.accountId === accountId);
      const {detail, costFen} = accounts.find(row => row.accountId === accountId);
      const first = rows[index++];
      if (!split && costFen === 0) {
        assert.equal(first.span, 1);
        assert.deepEqual(first.amounts, [money(spend.fen), money(0)]);
        continue;
      }
      const second = rows[index++];
      assert.equal(first.span, 2);
      assert.deepEqual([first.version, second.version], ['标准版', '智擎版']);
      const totals = awemeId => [detail.marketing, detail.standard].map(ads =>
        ads.filter(ad => !awemeId || ad.awemeId === awemeId).reduce((sum, ad) => sum + ad.spendFen, 0));
      const roomDaily = totals(live.awemeId);
      const today = scope === 'room' ? roomDaily : totals(null);
      assert.deepEqual([first.amounts.at(-1), second.amounts.at(-1)], today.map(money));
      const sameDay = beijingDay(live.startedAt) === beijingDay(snapshot.asOf);
      if (spend && (sameDay || split)) {
        const session = sameDay ? roomDaily : [split.marketing, split.standard];
        assert.equal(session[0] + session[1], spend.fen);
        assert.equal(first.spendSpan, 1);
        assert.deepEqual([first.amounts, second.amounts], session.map((fen, i) => [money(fen), money(today[i])]));
        continue;
      }
      assert.equal(first.spendSpan, 2);
      assert.equal(second.amounts.length, 1);
      if (!spend) assert.equal(first.amounts[0], '—');
      else {
        assert.ok(first.amounts[0].includes('合计 ' + money(spend.fen)));
        assert.match(first.amounts[0], /缺少跨日分版读数/u);
      }
    }
    assert.equal(index, rows.length);
  }
  const screenshot = await page.screenshot({type: 'png', animations: 'disabled'});
  assert.equal(screenshot.readUInt32BE(16), 1440);
  assert.equal(screenshot.readUInt32BE(20), 1000);
  await plot.press('Home');
  assert.match(await plot.getAttribute('aria-valuetext'), /消耗 ¥0\.00，实单 0 单/u);
  await plot.press('End');
  const last = await plot.getAttribute('aria-valuetext');
  assert.ok(last.includes('消耗 ' + money(live.sessionSpendFen)));
  assert.ok(last.includes('实单 ' + live.orderCount + ' 单'));
  await page.locator('#back-overview').click();
  const titles = await page.locator('#room-grid .room-title').allTextContents();
  assert.deepEqual(titles.sort(), snapshot.rooms.map(room => room.name).sort());
  await page.locator('#open-archive').click();
  await page.locator('#archive-status').filter({hasText: '中心复核'}).waitFor();
  const selectedDay = await page.locator('#archive-day').inputValue();
  const ended = snapshot.rooms.filter(room => room.status === 'END' && beijingDay(room.endedAt) === selectedDay);
  assert.deepEqual(await page.locator('#archive-rows tr td:first-child strong').allTextContents(),
    ended.map(room => room.name));
  assert.deepEqual(errors, []);
});
