import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {authorizeAnalysisResult, buildAnalysis, createAnalysisGate} from '../src/orgbravo/client-analysis.mjs';
import {createDecisionLog} from '../src/orgbravo/decisions.mjs';
import {operationsStore} from '../src/orgbravo/operations-receipts.mjs';
import {createPersonal} from '../src/orgbravo/personal.mjs';
import {createRoomModes} from '../src/orgbravo/room-modes.mjs';
import {createTimeline} from '../src/orgbravo/timeline.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '请在项目离线沙箱中配置 Playwright 后运行', timeout: 45_000};

let browser;
test.before(async () => {
  if (!offline) return;
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
});
test.after(async () => browser?.close());

const first = '91000000000000000001', second = '91000000000000000002', earlier = '91000000000000000003';
const a = '92000000000000000001', b = '92000000000000000002', c = '92000000000000000003';
const startedAt = Date.parse('2026-12-11T23:45:00+08:00');
const latest = startedAt + 120 * 60_000;
const models = ['synthetic-main', 'synthetic-mini'];
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const files = new Map([['/', ['index.html', 'text/html']], ['/style.css', ['style.css', 'text/css']],
  ['/creation.js', ['creation.js', 'text/javascript']], ['/creation.css', ['creation.css', 'text/css']],
  ['/archive.js', ['archive.js', 'text/javascript']], ['/archive.css', ['archive.css', 'text/css']],
  ['/strategy.js', ['strategy.js', 'text/javascript']], ['/strategy.css', ['strategy.css', 'text/css']],
  ['/directory-coverage.mjs', ['../directory-coverage.mjs', 'text/javascript']],
  ['/insights.css', ['insights.css', 'text/css']], ['/app.js', ['app.js', 'text/javascript']],
  ['/desk.js', ['desk.js', 'text/javascript']], ['/desk.css', ['desk.css', 'text/css']],
  ['/insights.js', ['insights.js', 'text/javascript']]]);

function dataset(db, demo) {
  let at = startedAt;
  const timeline = createTimeline({db, now: () => at});
  const room = {spendCoverage: 'confirmed', orderScope: 'anchorRoom', spendScope: 'selectedAccounts',
    roomId: first, anchorId: '93000000000000000001', awemeId: 'test-anchor-1', name: '合成主播甲',
    status: 'LIVING', startedAt, endedAt: null, accountIds: [a, b]};
  const other = {...room, roomId: second, anchorId: '93000000000000000002', awemeId: 'test-anchor-2', name: '合成主播乙',
    accountIds: [c], status: 'PAUSE', partial: true, sessionSpendFen: 0, orderCount: null, ordersAt: null, observedAt: latest};
  const view = {company: 'orgbravo', version: '2.0', rooms: [room], watch: [], controlAccountIds: [],
    accounts: [a, b, c].map(accountId => {
      const {awemeId, name} = accountId === c ? other : room;
      const projectId = '9400000000000000000' + accountId.at(-1);
      const standard = [{id: projectId, projectId, awemeId, spendFen: 4800, shows: 120, clicks: 7, paid: 1}];
      return {accountId, name: '合成户' + accountId.at(-1), awemes: [{awemeId, name}], costFen: 6200,
        costAt: latest, detailAt: latest, stale: false, detail: {standard, marketing: [], tasks: [], materials: [], partial: false}};
    }),
    health: {directoryReady: true, ordersEnabled: true, throttled: false, directory: {accounts: 3, awemes: 3, rooms: 3}}};
  for (let minute = 0; minute <= 120; minute++) {
    if (minute > 15 && minute < 31) continue;
    at = startedAt + minute * 60_000;
    view.asOf = view.health.directoryAt = at;
    Object.assign(room, {observedAt: at, ordersAt: at, orderCount: minute === 5 ? null : Math.floor(minute / 30),
      sessionSpendFen: minute === 120 ? 12345 : minute * 100, partial: minute === 5});
    timeline.record(view);
  }
  timeline.attach(view);
  view.rooms.push(other, {...room, roomId: earlier, status: 'END', startedAt: startedAt - 3600_000,
    endedAt: startedAt - 60_000, observedAt: startedAt, orderCount: 0, sessionSpendFen: 0, trend: []});
  view.demo = demo;
  return {view, snapshot: () => demo ? view : timeline.attach(structuredClone(view))};
}

async function fixture(t, width, demo) {
  const directory = await mkdtemp(join(tmpdir(), 'td-insights-'));
  const center = new DatabaseSync(join(directory, 'timeline.sqlite'));
  const db = new DatabaseSync(join(directory, 'personal.sqlite'));
  const lifetime = new AbortController();
  const now = () => latest;
  const gate = createAnalysisGate({db: new DatabaseSync(join(directory, 'analysis.sqlite')), now, lifetime: lifetime.signal});
  const failures = [], calls = [], analyses = [];
  let context, server, origin, service, held;
  t.after(async () => {
    held?.resume.resolve();
    lifetime.abort();
    try {
      await context?.close();
      if (server?.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
      await service?.close();
      await gate.close();
    } finally {
      db.close();
      center.close();
      await rm(directory, {recursive: true, force: true});
    }
    assert.deepEqual(failures, []);
  });
  const {view, snapshot} = dataset(center, demo);
  const state = {online: true, view};
  const readState = async (scope, signal) => {
    signal.throwIfAborted();
    assert.equal(scope, 'summary');
    assert.equal(state.online, true);
    return snapshot();
  };
  async function summarize(input, signal, markSubmitted) {
    const evidence = buildAnalysis(await readState('summary', signal), input, now());
    const metrics = JSON.parse(evidence.input);
    markSubmitted();
    analyses.push({model: input.model, metrics});
    const text = `<b>本轮统计</b>\n已选 ${metrics.关联广告户数} 户，实单 ${metrics.本场实单数 ?? '未记录'}。`;
    return authorizeAnalysisResult(await readState('summary', signal), input, evidence, {text});
  }
  if (!demo) service = createPersonal({db, now, scope: 'synthetic-device', readState, lifetime: lifetime.signal,
    submitAnalysis: (input, signal) => gate.run(input, summarize, signal)});

  const modes = createRoomModes({now, readState, services: () => ({personal: service}), lifetime: lifetime.signal});
  async function serve(req, res) {
    if (req.url === '/api/state' && !demo) res.setHeader('X-Orgbravo-Modes', '1');
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const json = (status, body) => res.writeHead(status, {'Content-Type': 'application/json'}).end(JSON.stringify(body));
    assert.equal(req.headers.authorization, undefined);
    if (req.method === 'GET') {
      if (files.has(req.url)) {
        const [file, type] = files.get(req.url);
        const bytes = await readFile(new URL('../src/orgbravo/web/' + file, import.meta.url));
        return res.writeHead(200, {'Content-Type': type + '; charset=utf-8'}).end(bytes);
      }
      if (req.url === '/favicon.ico') return res.writeHead(204).end();
      if (req.url === '/component') return res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}).end(
        '<!doctype html><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/insights.css"><main><section id="room-insights" hidden></section></main>');
      if (req.url === '/api/state') return state.online ? json(200, snapshot()) : json(503, {error: '合成中心断线'});
      if (req.url === '/api/gpt') return json(200, {connected: !demo, demo, models: demo ? [] : models});
      assert.fail(`未知读取路径 ${req.url}`);
    }
    assert.equal(req.method, 'POST');
    assert.equal(demo, false);
    assert.equal(req.headers.origin, origin);
    assert.equal(req.headers['x-orgbravo'], '2.0');
    assert.equal(req.headers['content-type'], 'application/json');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    if (req.url === '/api/modes') {
      assert.deepEqual(request, {action: 'list'});
      return json(200, await modes.request(request, lifetime.signal));
    }
    calls.push(request);
    if (req.url === '/api/operation') {
      assert.deepEqual(request, {action: 'history', accountId: a});
      assert.ok(view.controlAccountIds.includes(a));
      return json(200, {ok: true, rows: state.ledger.history('isolated-browser', a)});
    }
    let result;
    try {
      if (req.url === '/api/decisions') {
        assert.deepEqual(Object.keys(request), ['roomId']);
        result = state.decisions.read(snapshot(), request.roomId);
      } else {
        assert.equal(req.url, '/api/personal');
        result = await modes.dispatch('personal', request, lifetime.signal, signal => service.dispatch(request, signal));
      }
    } catch (error) {
      if (!error.status) throw error;
      return json(error.status, {error: error.message});
    }
    if (held && !held.sent && (request.action === 'get' || req.url === '/api/decisions') && request.roomId === first) {
      held.sent = true;
      held.received.resolve();
      await held.resume.promise;
    }
    return json(200, result);
  }
  server = createServer((req, res) => void serve(req, res).catch(error => {
    failures.push(error);
    res.destroy();
  })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  context = await browser.newContext({viewport: {width, height: 900}, hasTouch: width <= 440,
    serviceWorkers: 'block', timezoneId: 'America/Chicago'});
  context.setDefaultTimeout(6500);
  context.on('request', request => {
    if (!request.url().startsWith(origin + '/')) failures.push('出现外部请求');
  });
  const page = await context.newPage();
  page.on('pageerror', error => failures.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && /content security policy/iu.test(message.text())) failures.push(message.text());
  });
  await page.goto(origin);
  const card = page.locator('#room-grid').getByRole('button', {name: /合成主播甲.*在播/u});
  await card.click();
  const panel = page.locator('#room-insights');
  await panel.getByRole('slider').waitFor();
  await page.locator('#gpt-status').getByText(demo ? '离线演示' : '已连接', {exact: true}).waitFor();
  const action = name => panel.getByRole('button', {name, exact: true});
  const cost = panel.getByLabel('目标实单成本（元/单）');
  const quantity = panel.getByLabel('目标出单量（单）');
  const dialog = page.locator('#room-goal-dialog');
  const start = dialog.getByRole('button', {name: '确定', exact: true});
  const prepare = async (price, orders) => {
    await action('开始只读分析').click();
    await dialog.waitFor();
    assert.deepEqual(await dialog.locator('input,select,textarea').evaluateAll(nodes => nodes.map(node => node.id)),
      ['room-goal-cost', 'room-goal-orders']);
    await dialog.locator('#room-goal-cost').fill(price);
    await dialog.locator('#room-goal-orders').fill(orders);
    assert.ok(await start.isEnabled());
  };
  const open = async () => {
    await action('个人目标与只读分析').click();
    await cost.waitFor();
  };
  const hold = () => {
    held = {sent: false, received: Promise.withResolvers(), resume: Promise.withResolvers()};
    return {wait: held.received.promise, release: held.resume.resolve};
  };
  const register = (id, sentAt, observedAt) => {
    state.ledger ??= operationsStore(center);
    const ledger = state.ledger;
    const projectId = view.accounts[0].detail.standard[0].id;
    const target = {accountId: a, roomId: first, id: projectId, edition: 'standard', enabled: false};
    const identity = {...target, company: 'orgbravo', anchorId: view.rooms[0].anchorId, awemeId: view.rooms[0].awemeId, startedAt};
    const plan = {target, identity, before: {enabled: true, projectId}, parentRequired: false, source: 'manual'};
    ledger.reserve(id, 'isolated-browser', ledger.owner, plan, sentAt - 5000, sentAt + 75_000);
    assert.ok(ledger.claim(id, ledger.owner, sentAt - 1000));
    assert.ok(ledger.send(id, ledger.owner, 0, sentAt, sentAt + 1000));
    assert.ok(ledger.settle(id, 1, 'verified', {observedAt, value: {enabled: false}}));
    return ledger.history('isolated-browser', a).find(row => row.requestId === id);
  };
  return {page, view, state, card, panel, calls, analyses, action, cost, quantity, dialog, start, prepare, open, hold, register};
}

async function monitorAfter(control, action) {
  const [response] = await Promise.all([
    control.page().waitForResponse(reply => reply.url().endsWith('/api/personal') && reply.request().postDataJSON().action === action),
    control.click(),
  ]);
  assert.equal(response.status(), 200);
  return (await response.json()).monitor;
}

async function checkLayout(page) {
  const layout = await page.locator('#room-insights').evaluate(node => {
    const rect = node.getBoundingClientRect();
    const viewport = node.ownerDocument.documentElement;
    const overflow = [...node.querySelectorAll('input,button,summary,h2,h3,p,svg,text,progress')].filter(control => {
      const box = control.getBoundingClientRect();
      return box.width && (box.left < rect.left - 1 || box.right > rect.right + 1);
    });
    return {overflow: overflow.map(item => item.textContent), horizontal: viewport.scrollWidth - viewport.clientWidth};
  });
  assert.deepEqual(layout, {overflow: [], horizontal: 0});
}

test('企业乙个人目标按最新单量显示进度，成本与卡片共用核算截止，撤回配对后保留进度和编辑焦点', options, async t => {
  const {page, card, panel, view, cost, quantity, calls, open, analyses} = await fixture(t, 390, false);
  const room = view.rooms[0];
  const through = latest - 85_000;
  Object.assign(room, {orderCount: 7, sessionSpendFen: 16002, ordersAt: latest - 50_000,
    spendByAccount: [{accountId: a, fen: 9999, at: latest}, {accountId: b, fen: 6003, at: latest - 10_000}],
    costBasis: {firstAt: through - 17_250, through, spendFen: 10001, orderCount: 2, unmatchedSpendFen: 6001}});
  await page.reload();
  const goals = panel.locator('.insight-achieved');
  const details = goals.locator('.insight-cost-basis');
  await card.getByText('¥50.01', {exact: true}).waitFor();
  const metrics = ['7', '¥160.02', '¥50.01'];
  assert.deepEqual(await card.locator('.room-metric-value').allTextContents(), metrics);
  await card.click();
  const current = page.locator('#desk-room .room-card');
  const values = current.locator('.room-metric-value');
  assert.deepEqual(await values.allTextContents(), metrics);
  assert.equal(await values.nth(0).getAttribute('title'), '实单更新 2026-12-12 01:44:10');
  assert.equal(await values.nth(1).getAttribute('title'), '场次观测 2026-12-12 01:45:00');
  assert.deepEqual(calls, []);
  await open();
  await quantity.fill('10');
  await cost.fill('55.00');
  await goals.getByText('按输入目标 7 单 / 10 单（70%）', {exact: true}).waitFor();
  await goals.getByText('实单成本 ¥50.01 · 目标 ¥55.00/单', {exact: true}).waitFor();
  assert.equal(await details.textContent(),
    '核算截止 2026-12-12 01:43:35 · 核算消耗 ¥100.01 · 核算实单 2 单 · 核算后新增消耗 ¥60.01 · 分户采样时间差 17.25 秒');
  assert.equal(await values.nth(2).getAttribute('title'), await details.textContent());
  assert.doesNotMatch(await goals.innerText(), /¥22\.86|¥80\.01|¥14\.29/u);
  await checkLayout(page);
  await cost.press('ArrowLeft');
  const selection = await cost.evaluate(input => input.selectionStart);
  const before = await goals.boundingBox();
  room.costBasis = null;
  await current.getByText('参考成本', {exact: true}).waitFor({timeout: 16_000});
  assert.deepEqual(await values.allTextContents(), ['7', '¥160.02', '¥22.86']);
  assert.equal(await current.locator('.room-time-pending').filter({hasText: '实单 01:44:10'}).innerText(), '实单 01:44:10 · 消耗 01:45:00');
  const hint = await values.nth(2).getAttribute('title');
  assert.match(hint, /参考成本.*不用于托管/u);
  assert.doesNotMatch(hint, /核算截止|核算消耗|核算实单/u);
  assert.equal(await goals.locator('progress').getAttribute('value'), '7');
  assert.equal(await details.textContent(), '');
  await goals.getByText('实单成本 等待同步 · 目标 ¥55.00/单', {exact: true}).waitFor();
  assert.deepEqual(await goals.boundingBox(), before);
  assert.doesNotMatch(await goals.innerText(), /¥50\.01|¥60\.01|¥22\.86/u);
  assert.equal(await cost.inputValue(), '55.00');
  assert.deepEqual(await cost.evaluate(input => [document.activeElement === input, input.selectionStart]), [true, selection]);
  assert.deepEqual(calls, [{action: 'get', roomId: first}]);
  assert.deepEqual(analyses, []);
});

test('企业乙目标按核算时零单保留最新订单，部分授权或分户读数缺失不展示配对明细', options, async t => {
  const {page, card, panel, view, cost, quantity, calls, open} = await fixture(t, 1440, false);
  const room = view.rooms[0];
  const through = latest - 80_000;
  const reports = [{accountId: a, fen: 12345, at: latest}, {accountId: b, fen: 0, at: latest}];
  Object.assign(room, {spendByAccount: reports,
    costBasis: {firstAt: through, through, spendFen: 12222, orderCount: 0, unmatchedSpendFen: 123}});
  const goals = panel.locator('.insight-achieved');
  const inspect = async () => {
    await page.reload();
    await card.click();
    await open();
    await cost.fill('45.00');
    await quantity.fill('12');
  };
  await inspect();
  await goals.getByText('实单成本 核算时暂无实单 · 目标 ¥45.00/单', {exact: true}).waitFor();
  assert.match(await goals.innerText(), /核算消耗 ¥122\.22 · 核算实单 0 单 · 核算后新增消耗 ¥1\.23/u);
  assert.equal(await goals.locator('progress').getAttribute('value'), '4');
  await checkLayout(page);
  room.spendByAccount = [reports[0]];
  await inspect();
  await goals.getByText('实单成本 等待同步 · 目标 ¥45.00/单', {exact: true}).waitFor();
  assert.doesNotMatch(await goals.innerText(), /核算消耗|¥122\.22|¥30\.86/u);
  room.spendByAccount = reports;
  room.partial = true;
  await inspect();
  await goals.getByText('本场数据有缺口，进度待核实').waitFor();
  await goals.getByText('实单成本待核实').waitFor();
  assert.doesNotMatch(await goals.innerText(), /核算消耗|¥122\.22|¥30\.86/u);
  assert.equal(await page.locator('#desk-room .room-metric-value').nth(2).getAttribute('title'), '核算明细待同步');
  assert.deepEqual(calls, Array.from({length: 3}, () => ({action: 'get', roomId: first})));
});

test('本场汇总和订单状态独立于趋势采样，订单补齐后仍可回查历史缺口', options, async t => {
  const {page, view, panel} = await fixture(t, 390, false);
  const room = view.rooms[0];
  const slider = panel.getByRole('slider');
  const tag = panel.locator('.insight-legend .tag');
  assert.equal(await tag.textContent(), '历史有缺口');
  assert.match(await tag.getAttribute('class'), /tag-info/u);
  assert.match(await tag.getAttribute('title'), /本场汇总完整/u);
  room.partial = true;
  await present(page, first, models[0]);
  assert.equal(await tag.textContent(), '汇总不全');
  room.ordersPartial = true;
  await present(page, first, models[0]);
  assert.equal(await tag.textContent(), '订单未齐');
  assert.match(await tag.getAttribute('class'), /tag-warn/u);
  assert.match(await tag.getAttribute('title'), /本场订单未齐/u);
  await slider.press('Home');
  await slider.press('ArrowRight');
  assert.match(await slider.getAttribute('aria-valuetext'), /23:50:00 · 部分数据，消耗 ¥5\.00，实单 未记录/u);
  assert.equal(await tag.textContent(), '订单未齐');
  assert.match(await panel.locator('.insight-legend .entity-id').innerText(), /23:50:00 · 部分数据/u);
  room.partial = false;
  delete room.ordersPartial;
  await present(page, first, models[0]);
  assert.equal(await tag.textContent(), '该段有缺口');
  await slider.press('End');
  assert.equal(await tag.textContent(), '历史有缺口');
  assert.equal(await slider.locator('.insight-break').count(), 2);
  assert.equal(await slider.locator('.insight-gap').count(), 1);
  await checkLayout(page);
});

test('企业乙桌面趋势按北京时间标注采样与缺口，展开后才读取个人目标并校验分与单量', options, async t => {
  const {page, view, panel, calls, analyses, action, cost, quantity, open, hold} = await fixture(t, 1440, false);
  const slider = panel.getByRole('slider');
  assert.equal(await action('托管决策记录').count(), 0);
  assert.ok((await panel.boundingBox()).height < 170);
  assert.equal(await slider.getAttribute('aria-valuemax'), String(view.rooms[0].trend.length));
  assert.match(await slider.getAttribute('aria-valuetext'), /北京时间 .*01:45:00，消耗 ¥123\.45，实单 4 单/u);
  assert.equal(await slider.locator('.insight-break').count(), 2);
  assert.equal(await slider.locator('.insight-gap').count(), 1);
  assert.equal(await slider.locator('.insight-spend path').count(), 1);
  const spendPath = await slider.locator('.insight-spend path').getAttribute('d');
  assert.equal(spendPath.match(/M/gu).length, 5);
  assert.ok(spendPath.includes('L'));
  assert.ok((await slider.locator('text').allTextContents()).includes('23:45'));
  await slider.press('Home');
  assert.match(await slider.getAttribute('aria-valuetext'), /23:45:00，消耗 ¥0\.00，实单 0 单/u);
  await slider.press('ArrowRight');
  assert.match(await slider.getAttribute('aria-valuetext'), /23:50:00 · 部分数据，消耗 ¥5\.00，实单 未记录/u);
  await slider.press('End');
  await checkLayout(page);
  assert.deepEqual(calls, []);
  await open();
  assert.deepEqual(calls, [{action: 'get', roomId: first}]);
  await quantity.fill('10');
  for (const bad of ['0', '-1', '12.345', '1e2', '90071992547409.92']) {
    await cost.fill(bad);
    assert.ok(await action('保存目标').isDisabled(), bad);
  }
  await cost.fill('31.09');
  await quantity.fill('2.4');
  assert.ok(await action('保存目标').isDisabled());
  await quantity.fill('10');
  await action('保存目标').click();
  await panel.getByText('个人目标已保存。').waitFor();
  assert.deepEqual(calls, [{action: 'get', roomId: first}, {action: 'save', roomId: first, targetCostFen: 3109, targetOrders: 10}]);
  assert.equal(await panel.locator('progress').getAttribute('value'), '4');
  assert.equal(await panel.locator('progress').getAttribute('max'), '10');
  await panel.getByText('本场实单 4 单 / 10 单（40%）').waitFor();
  await panel.getByText(/实单成本 ¥30\.86 · 目标 ¥31\.09/u).waitFor();
  const pending = hold();
  await action('刷新个人数据').click();
  await pending.wait;
  await cost.fill('19.9');
  await cost.press('ArrowLeft');
  const selection = await cost.evaluate(node => node.selectionStart);
  const refreshed = page.waitForResponse(response => response.url().endsWith('/api/personal'));
  pending.release();
  await refreshed;
  await page.locator('#insight-personal[aria-busy="false"]').waitFor();
  assert.deepEqual(await cost.evaluate(node => [node.value, node.selectionStart, node === node.ownerDocument.activeElement]),
    ['19.9', selection, true]);
  assert.deepEqual(analyses, []);
  await checkLayout(page);
});

test('企业乙只读分析确定即启动至下播，限流时暂停，恢复后沿用原授权', options, async t => {
  const {view, panel, calls, analyses, action, dialog, start, prepare, open} = await fixture(t, 1300, false);
  await open();
  const analysis = panel.locator('.insight-analysis');
  assert.equal(await analysis.locator('input,select,textarea').count(), 0);
  await prepare('12.3', '20');
  assert.match(await dialog.innerText(), /本场下播.*切回监控/u);
  assert.deepEqual(calls.map(row => row.action), ['get', 'get']);
  const active = await monitorAfter(start, 'start');
  assert.equal(active.state, 'running');
  assert.equal(active.expiresAt, null);
  assert.equal(active.nextAt, latest + 120_000);
  assert.deepEqual(calls.filter(row => row.action === 'start'), [{action: 'start', roomId: first,
    model: models[0], accountIds: [a, b], goal: '目标实单成本 12.30 元/单，目标出单量 20 单。', durationMinutes: null}]);
  await analysis.getByText('只读分析中', {exact: true}).waitFor();
  const schedule = await analysis.innerText();
  assert.match(schedule, /下次检查 .*01:47:00.*至本场下播/u);
  assert.doesNotMatch(schedule, /到期|待定|1970/u);
  await panel.locator('.insight-records').getByText(/已选 2 户，实单 4/u).waitFor();
  view.health.throttled = true;
  const failed = await monitorAfter(action('刷新个人数据'), 'get');
  assert.equal(failed.state, 'running');
  assert.equal(failed.expiresAt, null);
  assert.equal(failed.nextAt, active.nextAt);
  assert.equal(failed.waiting, true);
  assert.match(failed.message, /中心.*(?:限流|频率)/u);
  assert.doesNotMatch(failed.message, /额度|ChatGPT/u);
  await analysis.getByText(failed.message, {exact: true}).waitFor();
  assert.ok(await action('停止只读分析').isEnabled());
  view.health.throttled = false;
  const restored = await monitorAfter(action('刷新个人数据'), 'get');
  assert.equal(restored.state, 'running');
  assert.ok(await action('停止只读分析').isEnabled());
  assert.ok(await dialog.isHidden());
  assert.equal(calls.filter(row => row.action === 'start').length, 1);
  assert.equal(analyses.length, 1);
});

test('企业乙只读分析仅填写两项目标即可确认，自动加载历史并按采样展示，停止与清空保留目标', options, async t => {
  const {page, panel, calls, analyses, action, cost, quantity, dialog, start, prepare, open} = await fixture(t, 1300, false);
  await open();
  await cost.fill('12.3');
  await quantity.fill('20');
  await action('保存目标').click();
  await panel.getByText('个人目标已保存。').waitFor();
  await prepare('12.3', '20');
  for (const bad of ['', '0', '1.2', '-3', '1e2', '9007199254740992']) {
    await dialog.locator('#room-goal-orders').fill(bad);
    assert.ok(await start.isDisabled(), bad);
  }
  await dialog.locator('#room-goal-orders').fill('20');
  for (const bad of ['', '0', '12.301', '-3', '1e2', '90071992547409.92']) {
    await dialog.locator('#room-goal-cost').fill(bad);
    assert.ok(await start.isDisabled(), bad);
  }
  await dialog.locator('#room-goal-cost').fill('12.3');
  await dialog.locator('#room-goal-cancel').click();
  assert.deepEqual(calls.map(row => row.action), ['get', 'save', 'get']);
  await cost.fill('9.8');
  await quantity.fill('24');
  await action('开始只读分析').click();
  await dialog.waitFor();
  assert.equal(await dialog.locator('#room-goal-cost').inputValue(), '9.80');
  assert.equal(await dialog.locator('#room-goal-orders').inputValue(), '24');
  assert.ok(await start.isEnabled());
  await dialog.locator('#room-goal-cancel').click();
  assert.deepEqual(calls.map(row => row.action), ['get', 'save', 'get']);
  await cost.fill('12.3');
  await quantity.fill('20');
  await prepare('12.3', '20');
  const active = await monitorAfter(start, 'start');
  assert.equal(active.expiresAt, null);
  assert.equal(active.nextAt, latest + 120_000);
  await panel.locator('.insight-analysis .status-dot').getByText('只读分析中').waitFor();
  assert.match(await panel.locator('.insight-analysis').innerText(), /至本场下播/u);
  assert.deepEqual(calls.filter(row => row.action === 'start'), [{action: 'start', roomId: first,
    model: models[0], accountIds: [a, b], goal: '目标实单成本 12.30 元/单，目标出单量 20 单。', durationMinutes: null}]);
  const history = panel.locator('.insight-records');
  await history.getByText(/已选 2 户，实单 4/u).waitFor();
  assert.equal(analyses.length, 1);
  assert.equal(analyses[0].metrics.本场消耗分, 12345);
  assert.equal(analyses[0].model, models[0]);
  assert.equal(analyses[0].metrics.经营目标, calls.find(row => row.action === 'start').goal);
  assert.match(await history.locator('summary').innerText(), /采样 .*01:45:00 · 消耗 ¥123\.45 · 实单 4 单/u);
  assert.ok((await history.innerText()).includes('<b>本轮统计</b>'));
  assert.equal(await history.locator('b').count(), 0);
  const stopped = await monitorAfter(action('停止只读分析'), 'stop');
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.expiresAt, active.expiresAt);
  assert.equal(stopped.nextAt, null);
  await panel.getByText('已停止', {exact: true}).waitFor();
  await history.getByText(/已选 2 户，实单 4/u).waitFor();
  await checkLayout(page);
  page.once('dialog', dialog => void dialog.dismiss());
  await action('清空本场记录').click();
  assert.equal(calls.filter(row => row.action === 'clear').length, 0);
  page.once('dialog', dialog => void dialog.accept());
  await action('清空本场记录').click();
  await panel.getByText('本场分析记录已清空。').waitFor();
  assert.equal(await history.locator('details').count(), 0);
  assert.deepEqual(calls.filter(row => row.action === 'clear'), [{action: 'clear', roomId: first}]);
  assert.equal(await quantity.inputValue(), '20');
  assert.ok(await dialog.isHidden());
});

test('窄屏点按趋势查看，分析自动包含全部关联户，断线隐藏记录且可在本机停止', options, async t => {
  const {page, panel, state, calls, analyses, action, dialog, start, prepare, open} = await fixture(t, 390, false);
  await panel.getByRole('slider').tap({position: {x: 51, y: 32}});
  await panel.getByText(/北京时间 .*23:45:00/u).waitFor();
  await open();
  assert.equal(await page.locator('#analysis-selected,#gpt-model,#analysis-choices').count(), 0);
  await prepare('8.01', '16');
  assert.match(await dialog.locator('#room-goal-context').innerText(), /全部 2 个关联户/u);
  await checkLayout(page);
  await page.setViewportSize({width: 320, height: 720});
  await page.waitForFunction(() => globalThis.document.querySelector('#room-insights svg').viewBox.baseVal.width < 300);
  await checkLayout(page);
  assert.equal(await dialog.evaluate(node => node.scrollWidth - node.clientWidth), 0);
  await start.tap();
  await panel.locator('.insight-records').getByText(/已选 2 户，实单 4/u).waitFor();
  await panel.locator('.insight-records summary').getByText(/消耗 ¥123\.45 · 实单 4 单/u).waitFor();
  assert.equal(analyses[0].metrics.本场消耗分, 12345);
  assert.equal(analyses[0].metrics.本场实单数, 4);
  assert.deepEqual(analyses[0].metrics.当日广告明细.map(row => row.智擎项目[0].当日消耗分), [4800, 4800]);
  assert.deepEqual(calls.find(row => row.action === 'start').accountIds, [a, b]);
  assert.equal(calls.find(row => row.action === 'start').durationMinutes, null);
  assert.equal(calls.some(row => row.action === 'save'), false);
  await checkLayout(page);
  state.online = false;
  await page.getByRole('tab', {name: '智擎项目'}).tap();
  await panel.getByText(/中心连接或授权目录暂不可用/u).waitFor();
  assert.ok(await page.locator('#live-desk').isVisible());
  assert.equal(await page.locator('#desk-room .room-item').getAttribute('data-room-id'), first);
  assert.equal(await panel.locator('.insight-records details').count(), 0);
  assert.equal(await panel.locator('.insight-plot svg text').count(), 0);
  assert.equal(await panel.locator('.insight-plot').getAttribute('aria-valuetext'), null);
  assert.equal(await panel.locator('.insight-plot').getAttribute('title'), null);
  assert.equal(await panel.getByRole('checkbox').count(), 0);
  await action('停止只读分析').tap();
  await panel.getByText('本场只读分析已停止。').waitFor();
  assert.equal(await action('停止只读分析').count(), 0);
  assert.deepEqual(calls.at(-1), {action: 'stop', roomId: first});
  assert.equal(analyses.length, 1);
  await checkLayout(page);
});

test('切场丢弃上一场延迟回执，同主播跨场仅加载已保存目标，下播和无场次均禁止启动', options, async t => {
  const {page, panel, calls, action, cost, quantity, open, hold} = await fixture(t, 880, false);
  await open();
  await cost.fill('0.01');
  await quantity.fill('18');
  await action('保存目标').click();
  await panel.getByText('个人目标已保存。').waitFor();
  const pending = hold();
  await action('刷新个人数据').click();
  await pending.wait;
  await page.locator('#desk-switch').selectOption(second);
  await page.locator('#desk-room .room-card').getByText('合成主播乙', {exact: true}).waitFor();
  assert.equal(await action('个人目标与只读分析').getAttribute('aria-expanded'), 'false');
  assert.equal(await panel.getByRole('slider').count(), 0);
  await open();
  await cost.fill('2.00');
  await quantity.fill('12');
  await panel.getByText('本场数据有缺口，进度待核实').waitFor();
  const delayed = page.waitForResponse(response => response.url().endsWith('/api/personal'));
  pending.release();
  await (await delayed).finished();
  assert.equal(await cost.inputValue(), '2.00');
  assert.equal(await quantity.inputValue(), '12');
  assert.ok(await action('开始只读分析').isDisabled());
  assert.deepEqual(calls.at(-1), {action: 'get', roomId: second});
  await page.locator('#desk-switch').selectOption(earlier);
  assert.match(await page.locator('#desk-room .room-card').textContent(), /合成主播甲.*已下播/u);
  await open();
  assert.equal(await cost.inputValue(), '0.01');
  assert.equal(await quantity.inputValue(), '18');
  await panel.getByText(/实单成本 暂无实单/u).waitFor();
  assert.deepEqual(calls.at(-1), {action: 'get', roomId: earlier});
  assert.ok(await action('开始只读分析').isDisabled());
  await checkLayout(page);
  await page.locator('#back-overview').click();
  await page.locator('#room-search').fill('无匹配房间');
  await page.locator('#open-desk').click();
  assert.ok(await page.locator('#live-desk').isVisible());
  assert.equal(await page.locator('#desk-room .room-item').count(), 0);
  assert.equal(await panel.isVisible(), false);
  assert.equal(await panel.locator('input').count(), 0);
});

test('同场可见账户变化时删除旧趋势与记录，原授权和迟到回执不能跨范围复用', options, async t => {
  const {page, panel, view, calls, analyses, action, cost, quantity, dialog, start, prepare, open, hold} = await fixture(t, 1280, false);
  await open();
  await cost.fill('31.00');
  await quantity.fill('12');
  await action('保存目标').click();
  await panel.getByText('个人目标已保存。').waitFor();
  await prepare('31.00', '12');
  await start.click();
  await panel.locator('.insight-records').getByText(/已选 2 户，实单 4/u).waitFor();
  const pending = hold();
  await action('刷新个人数据').click();
  await pending.wait;
  view.accounts = view.accounts.filter(account => account.accountId !== b);
  for (const room of view.rooms.filter(row => row.accountIds.includes(b))) {
    Object.assign(room, {accountIds: [a], orderCount: null, ordersAt: null, partial: true});
  }
  await page.getByRole('tab', {name: '智擎项目'}).click();
  await panel.getByText('本场暂无趋势采样').waitFor();
  assert.equal(await panel.locator('.insight-records details').count(), 0);
  assert.equal(await action('个人目标与只读分析').getAttribute('aria-expanded'), 'false');
  await open();
  await panel.getByText('本场暂无只读分析记录。').waitFor();
  assert.equal(await cost.inputValue(), '31.00');
  const delayed = page.waitForResponse(response => response.url().endsWith('/api/personal'));
  pending.release();
  await (await delayed).finished();
  assert.ok(await dialog.isHidden());
  assert.equal(await panel.locator('.insight-records details').count(), 0);
  assert.equal(await panel.getByRole('checkbox').count(), 0);
  assert.ok(!(await panel.textContent()).includes('本轮统计'));
  assert.equal(calls.filter(row => row.action === 'start').length, 1);
  assert.equal(analyses.length, 1);
  view.accounts[0].awemes = [];
  await action('刷新个人数据').click();
  await panel.getByText(/可见范围或抖音号归属已变化/u).waitFor();
  assert.ok(await cost.isHidden());
  assert.equal(await cost.inputValue(), '');
  assert.ok(await dialog.isHidden());
  assert.equal(await panel.getByRole('checkbox').count(), 0);
});

test('合成演示只显示趋势，切场和刷新不读取个人数据', options, async t => {
  const {page, panel, calls, analyses} = await fixture(t, 390, true);
  await panel.getByRole('slider').press('Home');
  assert.equal(await panel.locator('button, input').count(), 0);
  await checkLayout(page);
  await page.locator('#back-overview').click();
  const status = page.locator('#room-status');
  const ended = status.getByRole('button', {name: '下播', exact: true});
  await ended.click();
  await page.locator('#open-desk').click();
  assert.equal(await page.locator('#desk-switch').inputValue(), earlier);
  await panel.getByText('本场暂无趋势采样').waitFor();
  await page.locator('#back-overview').click();
  assert.equal(await ended.getAttribute('aria-pressed'), 'true');
  await status.getByRole('button', {name: '开播', exact: true}).click();
  await page.locator('#open-desk').click();
  assert.equal(await page.locator('#desk-switch').inputValue(), first);
  await panel.getByRole('slider').waitFor();
  assert.deepEqual(calls, []);
  assert.deepEqual(analyses, []);
});

test('只读调控历史按真实回执比对整场消耗和实单，单独标出观测时间与窗口缺口', options, async t => {
  const {page, card, view, register, calls} = await fixture(t, 1280, false);
  view.controlAccountIds = [a];
  view.rooms[0].ordersAt = latest - 15_000;
  register('98000000000000000001', latest - 240_000, latest - 220_000);
  register('98000000000000000002', latest - 840_000, latest - 830_000);
  register('98000000000000000003', latest - 90_000, latest - 80_000);
  register('98000000000000000004', startedAt + 360_000, startedAt + 370_000);
  await page.reload();
  await card.click();
  await page.locator('#open-history').click();
  const dialog = page.getByRole('dialog', {name: '调控历史'});
  const change = suffix => dialog.getByRole('article').filter({hasText: '请求号 9800000000000000000' + suffix}).locator('.insight-change');
  await change(1).getByText('操作前后的场次变化', {exact: true}).waitFor();
  const values = change(1).locator('.insight-change-column');
  assert.equal(await values.count(), 2);
  assert.deepEqual(await values.first().locator('strong,span').allTextContents(), [
    '本场消耗 +¥8.45', '操作前 12/12 01:40:00 · ¥115.00', '回读后 12/12 01:45:00 · ¥123.45']);
  assert.deepEqual(await values.last().locator('strong,span').allTextContents(), [
    '本场实单 +1 单', '操作前 12/12 01:40:00 · 3 单', '回读后 12/12 01:44:45 · 4 单']);
  assert.match(await change(1).innerText(), /按整场累计值对照，不归因于单次调控/u);
  assert.doesNotMatch(await change(1).innerText(), /实单成本|¥48\.00|¥62\.00|广告效果/u);
  const columns = await values.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
  assert.equal(columns[0], columns[1]);
  assert.deepEqual(await change(2).locator('.insight-change-column strong').allTextContents(), ['本场消耗 +¥10.00', '本场实单 0 单']);
  assert.match(await change(2).innerText(), /回读后 12\/12 01:40:00/u);
  assert.match(await change(3).innerText(), /等待.*120 秒/u);
  assert.match(await change(4).innerText(), /数据有缺口/u);
  for (const suffix of [3, 4]) assert.equal(await change(suffix).locator('.insight-change-column').count(), 0);
  await page.setViewportSize({width: 320, height: 730});
  assert.ok(await values.evaluateAll(nodes => nodes[0].getBoundingClientRect().bottom <= nodes[1].getBoundingClientRect().top));
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.deepEqual(calls, [{action: 'history', accountId: a}]);
});

test('操作前迟到实单只补原截止，回读后按已核算时间显示变化，不混入更晚的实单', options, async t => {
  const {page, view, register} = await fixture(t, 900, false);
  view.controlAccountIds = [a];
  const start = latest - 180_000;
  const receipt = register('98000000000000000008', start + 10_000, start + 20_000);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = start;
  const timeline = createTimeline({db, now: () => at});
  const observe = (observedAt, ordersAt, orderCount, paid) => {
    at = Math.max(observedAt, ordersAt);
    const fen = observedAt === start ? 12000 : 12345;
    const state = {...view, asOf: at, health: {...view.health, directoryAt: at}, rooms: [{...view.rooms[0],
      observedAt, ordersAt, orderCount, sessionSpendFen: fen,
      spendByAccount: [{accountId: a, fen: 6000, at: observedAt}, {accountId: b, fen: fen - 6000, at: observedAt}],
      costBasis: paid === null ? null : {firstAt: observedAt, through: observedAt, spendFen: fen, orderCount: paid,
        unmatchedSpendFen: 0}}]};
    timeline.record(state);
    return timeline.attach(state);
  };
  const values = state => page.evaluate(async ({receipt, state}) => {
    const {observationFor} = await import('/insights.js');
    return [...observationFor(receipt, state).querySelectorAll('.insight-change-column strong, .insight-change-column span')]
      .map(node => node.textContent);
  }, {receipt, state});
  const pending = observe(start, start - 80_000, 1, null);
  assert.equal(pending.rooms[0].trend[0].partial, true);
  const corrected = observe(start, start + 30_000, 2, 2);
  assert.deepEqual(corrected.rooms[0].trend, [{at: start, sessionSpendFen: 12000, orderCount: 2, partial: false}]);
  observe(start + 70_000, start + 70_000, 2, 2);
  const after = observe(latest - 40_000, latest, 3, 2);
  assert.deepEqual(await values(after), ['本场消耗 +¥3.45', '操作前 12/12 01:42:00 · ¥120.00',
    '回读后 12/12 01:44:20 · ¥123.45', '本场实单 0 单', '操作前 12/12 01:42:00 · 2 单',
    '回读后 12/12 01:44:20 · 2 单']);
  const room = after.rooms[0];
  room.trend = corrected.rooms[0].trend;
  assert.equal((await values(after))[3], '本场实单 0 单');
  room.costBasis = null;
  assert.deepEqual(await values(after), []);
});

test('观察窗口拒绝跨场、撤权、未核实回执、回退与不连续采样，保留合法边界值和输入快照', options, async t => {
  const {page, view, register, calls} = await fixture(t, 900, false);
  view.controlAccountIds = [a];
  const row = register('98000000000000000005', latest - 150_000, latest - 120_000);
  const room = view.rooms[0];
  const result = async (receipt, state) => page.evaluate(async params => {
    const {observationFor} = await import('/insights.js');
    const saved = JSON.stringify(params);
    const element = observationFor(params.receipt, params.state);
    if (JSON.stringify(params) !== saved) throw new Error('观察渲染改动了输入快照或回执');
    if (element === null) return null;
    return {message: element.querySelector('p').textContent, values: [...element.querySelectorAll('.insight-change-column strong')]
      .map(node => node.textContent)};
  }, {receipt, state});
  const scoped = changes => ({...view, rooms: [{...room, ...changes}]});
  const sample = (at, sessionSpendFen, orderCount) => ({at, sessionSpendFen, orderCount, partial: false});
  const base = sample(row.sentAt - 60_000, 10500, 2);
  const between = sample(row.sentAt, 11500, 3);
  const current = sample(latest, 12345, 4);
  assert.deepEqual((await result(row, scoped({trend: [base, between, current]}))).values, ['本场消耗 +¥18.45', '本场实单 +2 单']);
  assert.deepEqual((await result(row, scoped({trend: [base, between]}))).values, ['本场消耗 +¥18.45', '本场实单 +2 单']);
  for (const state of ['prepared', 'pending', 'unchanged', 'cancelled', 'expired', 'partial', 'failed']) {
    assert.equal(await result({...row, state}, view), null);
  }
  for (const changes of [{sentAt: null}, {observedAt: null}, {sentAt: row.expiresAt}, {observedAt: row.sentAt - 1},
    {target: {...row.target, accountId: b}}, {target: {...row.target, roomId: second}}, {createdAt: startedAt - 1}]) {
    assert.equal(await result({...row, ...changes}, view), null);
  }
  for (const state of [{...view, controlAccountIds: []}, {...view, demo: true}, {...view, accounts: view.accounts.slice(1)},
    {...view, rooms: [room, room]}, {...view, health: {...view.health, directoryReady: false}}, scoped({accountIds: [b]}),
    scoped({startedAt: row.sentAt + 1}), scoped({status: 'END', endedAt: row.observedAt - 1})]) {
    assert.equal(await result(row, state), null);
  }
  const badPoint = sample(row.observedAt, 11499, 4);
  assert.equal(await result(row, scoped({partial: true})), null);
  for (const changes of [{orderCount: null}, {sessionSpendFen: null}, {ordersAt: null},
    {ordersAt: latest + 1}, {observedAt: latest + 1}, {orderCount: 1}, {sessionSpendFen: 0},
    {trend: []}, {trend: [between, current]}, {trend: [{...base, at: row.sentAt - 600_001}, current]},
    {trend: [base, {...between, partial: true}, current]}, {trend: [base, {...between, orderCount: null}, current]},
    {trend: [base, between, badPoint, current]}, {trend: [base, between, {...badPoint, sessionSpendFen: 11600, orderCount: 2}, current]},
    {trend: [base, between, between, current]}, {trend: [between, base, current]},
    {trend: [{...base, at: row.sentAt - 590_000}, current]}]) {
    const outcome = await result(row, scoped(changes));
    assert.match(outcome.message, /缺口/u);
    assert.deepEqual(outcome.values, []);
  }
  const delayed = await result(row, scoped({ordersAt: latest - 1}));
  assert.match(delayed.message, /等待/u);
  assert.deepEqual(delayed.values, []);
  const closed = scoped({status: 'END', endedAt: latest - 1, trend: [base, between, {...current, at: latest - 1}]});
  assert.match((await result(row, closed)).message, /缺口/u);
  const upper = register('98000000000000000006', latest - 610_000, latest - 600_000);
  assert.deepEqual((await result(upper, view)).values, ['本场消耗 +¥18.45', '本场实单 +1 单']);
  const past = register('98000000000000000007', latest - 610_001, latest - 600_001);
  assert.deepEqual((await result(past, view)).values, ['本场消耗 +¥10.00', '本场实单 0 单']);
  const noOrders = await result(row, {...view, health: {...view.health, ordersEnabled: false}});
  assert.match(noOrders.message, /缺口/u);
  assert.deepEqual(noOrders.values, []);
  assert.deepEqual(calls, []);
});

const sevenDays = 7 * 86_400_000;
async function present(page, roomId, model) {
  await page.evaluate(async inputs => {
    const {renderInsights} = await import('/insights.js');
    const state = await (await globalThis.fetch('/api/state', {headers: {'X-Orgbravo-Detail': 'summary'}})).json();
    const submit = async (path, body) => {
      const result = await globalThis.fetch(path, {method: 'POST', body: JSON.stringify(body),
        headers: {'Content-Type': 'application/json', 'X-Orgbravo': '2.0'},
        credentials: 'same-origin', cache: 'no-store', redirect: 'error'});
      if (!result.ok) throw Object.assign(new Error('读取失败'), {status: result.status});
      return result.json();
    };
    const room = state.rooms.find(row => row.roomId === inputs.roomId);
    renderInsights({room, online: state.health.directoryReady, demo: state.demo, model: inputs.model, accountIds: room.accountIds,
      post: body => submit('/api/personal', body), controlAccountIds: state.controlAccountIds,
      postDecisions: body => submit('/api/decisions', body)});
  }, {roomId, model});
}
const decisionTarget = {accountId: a, targetCostFen: 3150, targetOrders: 18};
const holdPosition = {...decisionTarget, action: 'hold', edition: null, id: null, previous: null, next: null,
  phase: 'hold', requestId: null};

async function decisionFixture(t, width) {
  const base = await fixture(t, width, false);
  const {page, panel, state, view} = base;
  const directory = await mkdtemp(join(tmpdir(), 'td-web-decisions-'));
  const stamp = Date.now() - 10_000;
  const room = view.rooms[0];
  view.asOf = view.health.directoryAt = stamp;
  view.controlAccountIds = [a];
  Object.assign(room, {startedAt: stamp - sevenDays - 60_000, observedAt: stamp, ordersAt: stamp});
  let db, recordedAt;
  t.after(async () => {
    db?.close();
    await rm(directory, {recursive: true, force: true});
  });
  function restart(scope) {
    db?.close();
    db = new DatabaseSync(join(directory, 'decisions.sqlite'));
    state.decisions = createDecisionLog({db, scope, now: () => recordedAt ?? Date.now()});
  }
  function record(at, event) {
    recordedAt = at;
    const data = {orderCount: 3, sessionSpendFen: 9301};
    const observedRoom = {...room, ...data, ordersAt: at, observedAt: at};
    try { state.decisions.record({room: observedRoom, ...data, ...event}); }
    finally { recordedAt = null; }
  }
  restart('bd'.repeat(32));
  await page.goto(new URL('/component', page.url()).href);
  await present(page, first, models[0]);
  const toggle = panel.getByRole('button', {name: '托管决策记录', exact: true});
  await toggle.waitFor();
  const decisions = panel.getByRole('region', {name: '本场托管决策记录'});
  return {...base, stamp, room, record, restart, toggle, decisions};
}

test('本机托管决策跨重启只在展开时读取，按当时目标和实单展示决定、回执与未决提示', options, async t => {
  const {page, panel, calls, stamp, record, restart, toggle, decisions} = await decisionFixture(t, 1440);
  const enable = {...decisionTarget, action: 'enable', edition: 'standard', id: '99100000000000000001000000000001', previous: false, next: true};
  const adjust = {...decisionTarget, action: 'adjust', edition: 'task', id: '99100000000000000002', previous: 25, next: 20};
  const pause = {...decisionTarget, action: 'pause', edition: 'marketing', id: '99100000000000000003', previous: true, next: false};
  record(stamp - sevenDays, holdPosition);
  record(stamp - 700_000, holdPosition);
  record(stamp - 600_000, {...holdPosition, accountId: b});
  record(stamp - 500_000, {...enable, phase: 'decided', requestId: null});
  record(stamp - 490_000, {...enable, phase: 'verified', requestId: '99200000000000000001000000000001'});
  record(stamp - 350_000, {...adjust, phase: 'decided', requestId: null});
  record(stamp - 340_000, {...adjust, phase: 'unconfirmed', requestId: '99200000000000000002'});
  record(stamp - 190_000, {...pause, phase: 'decided', requestId: null});
  record(stamp - 180_000, {...pause, phase: 'unconfirmed', requestId: null});
  restart('bd'.repeat(32));
  assert.deepEqual(calls, []);
  await toggle.evaluate(node => node.click());
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await toggle.click();
  await decisions.waitFor();
  assert.deepEqual(calls, [{roomId: first}]);
  const entries = decisions.getByRole('article');
  assert.equal(await entries.count(), 7);
  assert.deepEqual(await entries.locator('.tag').allTextContents(), [
    '结果待核实', '提交前决策', '结果待核实', '提交前决策', '已核实', '提交前决策', '维持投放']);
  assert.match(await entries.first().innerText(), /暂停投放（开启 → 关闭）/u);
  assert.match(await entries.first().innerText(), /广告户、对象和时间复核，勿重复提交/u);
  assert.match(await entries.nth(2).innerText(), /调整溢价 25% → 20%/u);
  assert.match(await entries.nth(2).innerText(), /按原请求号复核，勿重复提交/u);
  assert.match(await entries.nth(4).innerText(), /开启投放（关闭 → 开启）/u);
  assert.equal(await decisions.getByText('请求号 99200000000000000001000000000001', {exact: true}).count(), 1);
  assert.equal(await decisions.getByText('请求号 99200000000000000002', {exact: true}).count(), 1);
  for (const label of ['当时目标 · 实单成本 ¥31.50/单 · 出单 18 单', '决策依据 · 本场消耗 ¥93.01 · 实单 3 单']) {
    assert.equal(await decisions.getByText(label, {exact: true}).count(), 7);
  }
  const text = await decisions.innerText();
  for (const value of [a, enable.id, pause.id, adjust.id]) assert.ok(text.includes(value));
  for (const value of [b, '¥123.45', '已撤回', '已取消', 'undefined', 'null']) assert.ok(!text.includes(value));
  assert.equal(await decisions.locator('a,input,button').count(), 0);
  await present(page, first, models[1]);
  assert.equal(await entries.count(), 7);
  await checkLayout(page);
  for (const width of [880, 390, 320]) {
    await page.setViewportSize({width, height: 720});
    await checkLayout(page);
    assert.ok(await decisions.evaluate(node => node.scrollWidth <= node.clientWidth));
  }
  await toggle.click();
  assert.ok(!(await panel.textContent()).includes(adjust.id));
  assert.deepEqual(calls, [{roomId: first}]);
  await toggle.click();
  await decisions.waitFor();
  assert.deepEqual(calls, [{roomId: first}, {roomId: first}]);
});

test('托管决策记录切场丢弃延迟数据，撤权清空，重新授权后由用户再次展开', options, async t => {
  const {page, panel, view, stamp, record, calls, toggle, decisions, hold} = await decisionFixture(t, 390);
  record(stamp, holdPosition);
  const pending = hold();
  await toggle.tap();
  await pending.wait;
  await present(page, second, models[0]);
  assert.equal(await toggle.count(), 0);
  await present(page, first, models[0]);
  const delayed = page.waitForResponse(response => response.url().endsWith('/api/decisions'));
  pending.release();
  await (await delayed).finished();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await panel.locator('.insight-decision').count(), 0);
  await toggle.tap();
  await decisions.waitFor();
  view.controlAccountIds = [];
  await present(page, first, models[0]);
  await toggle.waitFor({state: 'detached'});
  assert.equal(await panel.locator('.insight-decision').count(), 0);
  view.controlAccountIds = [a];
  await present(page, first, models[0]);
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(calls, [{roomId: first}, {roomId: first}]);
  view.rooms[0].accountIds = [a];
  await toggle.tap();
  await panel.getByText(/本机近 7 天暂无该场次的托管决策记录/u).waitFor();
  assert.equal(await panel.locator('.insight-decision').count(), 0);
  assert.equal(calls.length, 3);
});

test('托管决策满七天后本地移除，展开期间不发起额外查询', options, async t => {
  const {toggle, decisions, panel, record, calls} = await decisionFixture(t, 1250);
  record(Date.now() - sevenDays + 3000, holdPosition);
  await toggle.click();
  await decisions.getByText('维持投放', {exact: true}).waitFor();
  await panel.getByText(/本机近 7 天暂无该场次的托管决策记录/u).waitFor();
  assert.equal(await panel.locator('.insight-decision').count(), 0);
  assert.deepEqual(calls, [{roomId: first}]);
});

test('托管决策读取前复核设备、目录时效和控制权，拒绝时清空上次内容', options, async t => {
  const {page, view, toggle, decisions, panel, stamp, record, restart, calls} = await decisionFixture(t, 1100);
  record(stamp, holdPosition);
  await toggle.click();
  await decisions.waitFor();
  assert.ok((await decisions.textContent()).includes(a));
  await toggle.click();
  restart('ce'.repeat(32));
  await toggle.click();
  await panel.getByText(/本机近 7 天暂无该场次的托管决策记录/u).waitFor();
  assert.equal(await panel.locator('.insight-decision').count(), 0);
  await toggle.click();
  restart('bd'.repeat(32));
  view.health.directoryAt = stamp - 300_000;
  await toggle.click();
  await panel.getByText(/授权目录暂不可用，请核对本机时间和中心连接/u).waitFor();
  assert.equal(await panel.locator('.insight-decision').count(), 0);
  await toggle.click();
  view.health.directoryAt = stamp;
  view.controlAccountIds = [c];
  await toggle.click();
  await panel.getByText(/无法核实本场广告户的调控权限/u).waitFor();
  assert.equal(await panel.locator('.insight-decision').count(), 0);
  await toggle.click();
  view.controlAccountIds = [a];
  await toggle.click();
  await decisions.waitFor();
  assert.equal(await decisions.getByRole('article').count(), 1);
  for (const [field, key, disabled] of [[view.health, 'directoryReady', false], [view.rooms[0], 'partial', true], [view, 'demo', true]]) {
    field[key] = disabled;
    await present(page, first, models[0]);
    assert.equal(await toggle.count(), 0);
    assert.equal(await panel.locator('.insight-decision').count(), 0);
    field[key] = !disabled;
    await present(page, first, models[0]);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  }
  assert.deepEqual(calls, Array.from({length: 5}, () => ({roomId: first})));
});
