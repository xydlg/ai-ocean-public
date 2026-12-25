import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createOrderBinding} from '../src/orgbravo/center-rooms.mjs';
import {createCenterClock} from '../src/orgbravo/center-time.mjs';
import {centerArchive, centerState} from '../src/orgbravo/client-center.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createRosterStore} from '../src/orgbravo/roster-store.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '请在项目离线沙箱中配置 Playwright 后运行', timeout: 55_000};
const assets = new Set(['index.html', 'app.js', 'style.css', 'insights.js', 'insights.css', 'desk.js', 'desk.css',
  'archive.js', 'archive.css', 'strategy.js', 'strategy.css', 'directory-coverage.mjs']);
const types = {html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css'};
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const a = '91000000000000000000000000000001', b = '91000000000000000002', c = '91000000000000000003';
const labels = {beijing_A: '合成主播甲', beijing_B: '合成<乙>'};
const linked = {beijing_A: [a, b], beijing_B: [c], beijing_C: [a]};
const roomId = index => String(92000000000000000000n + BigInt(index));
const dayMs = 86_400_000;
const day = at => new Date(at + 8 * 3_600_000).toISOString().slice(0, 10);

function dataset(db, clock, latestEnd) {
  const now = Date.now(), midnight = Date.parse(day(now) + 'T00:00:00+08:00');
  const date = offset => day(midnight - offset * dayMs);
  const accounts = [a, b, c].map(accountId => ({accountId, name: '合成户' + accountId.at(-1),
    awemes: Object.keys(linked).filter(key => linked[key].includes(accountId)).map(awemeId => ({
      awemeId, name: '合成昵称' + awemeId, anchorName: labels[awemeId]}))}));
  const snapshot = (at, rooms) => ({company: 'orgbravo', version: '2.0', rooms, asOf: at, watch: [],
    accounts, controlAccountIds: [], health: {directoryReady: true, directoryAt: at, ordersEnabled: true,
      directory: {accounts: 3, awemes: 3, rooms: 3}}});
  let recordingAt;
  const archive = createSessionArchive({db, now: () => recordingAt ?? clock(),
    orderBinding: createOrderBinding({orderNames: labels, orderAnchorIds: undefined})});
  function batch(at, inputs) {
    recordingAt = at;
    const rooms = inputs.map(([index, awemeId, sessionSpendFen, orderCount, endedAt]) => {
      const accountIds = linked[awemeId];
      const observedAt = Math.max(endedAt, at - 200);
      return {roomId: roomId(index), anchorId: String(93000 + Object.keys(linked).indexOf(awemeId)),
        awemeId, anchorName: labels[awemeId], name: '合成昵称' + awemeId, accountIds,
        spendCoverage: 'confirmed', orderScope: 'anchorRoom', spendScope: 'selectedAccounts',
        status: 'END', partial: false, startedAt: endedAt - 60_000, endedAt, observedAt, ordersAt: at,
        sessionSpendFen, orderCount, spendByAccount: accountIds.map((accountId, position) => ({
          accountId, fen: position ? 0 : sessionSpendFen, at: observedAt})),
        costBasis: {firstAt: endedAt, through: endedAt, spendFen: sessionSpendFen, orderCount, unmatchedSpendFen: 0}};
    });
    const state = snapshot(at, rooms);
    archive.record(state);
    recordingAt = null;
    return state;
  }
  const oldest = midnight - 29 * dayMs + 3_600_000;
  batch(oldest, [[5, 'beijing_B', Number.MAX_SAFE_INTEGER, 1, oldest - 500],
    [6, 'beijing_A', Number.MAX_SAFE_INTEGER, 1, oldest - 1000]]);
  const bulk = midnight - 2 * dayMs + 60_000 * 730;
  batch(bulk, Array.from({length: 513}, (_, index) => [1000 + index, 'beijing_B', 1, 1, bulk - (index + 1) * 60_000]));
  const yesterday = midnight - 3_600_000;
  batch(yesterday, [[4, 'beijing_C', 501, 0, yesterday - 3000], [2, 'beijing_A', 1001, 2, yesterday - 1000],
    [3, 'beijing_B', 3999, 3, yesterday - 2000]]);
  const full = batch(now, [[1, 'beijing_A', 1201, 0, latestEnd ?? midnight]]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM td_session_archive').get().n, 519);
  const updateBulk = () => batch(bulk + 10_000, [[999, 'beijing_B', 1, 1, bulk],
    [1050, 'beijing_B', 999, 3, bulk - 51 * 60_000]]);
  return {date, archive, full, updateBulk};
}

function reassigned(db, now) {
  const source = dataset(db, now, now());
  const {full, date} = source;
  const config = {db, now, orderNames: labels, anchorLabels: labels};
  const records = createRosterStore(config);
  const awemeId = 'beijing_A', accountIds = linked[awemeId];
  const {id} = records.catalogue().handles.get(awemeId)[0];
  records.save('manager', {action: 'save', id, version: records.version(), confirmed: true,
    orderAnchorId: '990001', orderName: '合成接班主播', anchorName: '合成新展示名', awemeIds: [awemeId], accountIds,
    effectiveAt: full.rooms[0].endedAt}, {visible: new Set([id]), inactive: new Set(), allowed: new Set(accountIds),
    awemes: new Map([[awemeId, {accountIds}]])});
  const roster = createRoster(config);
  const archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
  for (const {accountId, awemes} of full.accounts) {
    for (const item of awemes) item.anchorName = roster.label({...item, accountIds: [accountId]}) ?? undefined;
  }
  for (const room of full.rooms) room.anchorName = roster.label(room);
  assert.equal(full.accounts[0].awemes[0].anchorName, '合成新展示名');
  assert.equal(full.rooms[0].anchorName, labels[awemeId]);
  for (const day of [date(0), date(1)]) {
    const {rows} = archive.read({day, full, allowedIds: [a, b, c]});
    assert.equal(rows.find(row => row.awemeId === awemeId)?.anchorName, labels[awemeId]);
    assert.equal(archive.read({day, full, allowedIds: [a, c]}).rows.some(row => row.awemeId === awemeId), false);
  }
  return {...source, archive};
}

async function fixture(t, width, demo, source = dataset) {
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const directory = await mkdtemp(join(tmpdir(), 'td-archive-web-'));
  const db = new DatabaseSync(join(directory, 'center.sqlite'));
  const servers = [], failures = [], requests = [], queries = [], waiting = [];
  const view = {allowed: [a, b, c], connected: true, authorized: true, demo};
  const clock = () => Date.now() + (view.advance ?? 0);
  const calibrated = createCenterClock({localNow: Date.now, monotonicNow: () => performance.now()});
  let browser, origin;
  t.after(async () => {
    waiting.forEach(pause => pause.release());
    try {
      await browser?.close();
      for (const server of servers) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
    } finally {
      db.close();
      await rm(directory, {recursive: true, force: true});
    }
    assert.deepEqual(failures, []);
  });
  const {archive, full, date, updateBulk} = source(db, clock);
  const json = (res, code, value) => res.writeHead(code, {'Content-Type': 'application/json'}).end(JSON.stringify(value));
  async function listen(serve) {
    const server = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      Promise.resolve().then(() => serve(req, res)).catch(error => {
        if (error.status) return json(res, error.status, {error: '合成服务拒绝本次请求'});
        failures.push(error);
        res.destroy();
      });
    }).listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }
  const token = randomBytes(32).toString('hex');
  const center = await listen((req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/api/state');
    assert.ok(req.headers.authorization === 'Bearer ' + token);
    if (!view.authorized) return json(res, 403, {error: '合成设备已撤权'});
    if (!view.connected) return json(res, 503, {error: '合成连接不可用'});
    const detail = req.headers['x-orgbravo-detail'];
    if (detail === 'summary') {
      const accounts = full.accounts.filter(row => view.allowed.includes(row.accountId));
      const rooms = full.rooms.filter(row => row.accountIds.every(accountId => view.allowed.includes(accountId)));
      const health = structuredClone(full.health);
      for (const key of ['accounts', 'awemes', 'rooms']) {
        health.directory[key] = Math.min(health.directory[key], accounts.length);
      }
      if (view.calibrate) res.setHeader('X-Orgbravo-Time', String(clock()));
      return json(res, 200, {...full, accounts, rooms, health, demo: view.demo});
    }
    assert.match(detail, /^archive\.\d{4}-\d{2}-\d{2}$/u);
    const day = detail.slice(8);
    queries.push(day);
    const result = archive.read({day, full, allowedIds: view.allowed, labels, measurements: true});
    if (view.calibrate) res.setHeader('X-Orgbravo-Time', String(clock()));
    return json(res, 200, {company: 'orgbravo', version: '2.0', archive: result});
  });
  const connection = {url: new URL(center), token, clock: calibrated};
  origin = await listen(async (req, res) => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    assert.equal(req.headers.authorization, undefined);
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    if (req.method === 'GET') {
      const file = req.url === '/' ? 'index.html' : req.url.slice(1);
      if (assets.has(file)) {
        const bytes = await readFile(new URL('../src/orgbravo/' + (file === 'directory-coverage.mjs' ? file : 'web/' + file), import.meta.url));
        return res.writeHead(200, {'Content-Type': types[file.split('.').at(-1)] + '; charset=utf-8'}).end(bytes);
      }
      if (req.url === '/favicon.ico') return res.writeHead(204).end();
      if (view.calibrate) res.setHeader('X-Orgbravo-Clock-Lead-Ms', String(calibrated.leadMs()));
      if (view.stateLead !== undefined) res.setHeader('X-Orgbravo-Clock-Lead-Ms', view.stateLead);
      if (req.url === '/api/gpt') return json(res, 200, {connected: false, demo, models: []});
      assert.equal(req.url, '/api/state');
      assert.equal(req.headers['x-orgbravo-detail'], 'summary');
      const data = await centerState(connection, controller.signal, 'summary');
      if (view.calibrate) res.setHeader('X-Orgbravo-Clock-Lead-Ms', String(calibrated.leadMs()));
      return json(res, 200, data);
    }
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/archive');
    assert.equal(req.headers.origin, origin);
    assert.equal(req.headers['content-type'], 'application/json');
    assert.equal(req.headers['x-orgbravo'], '2.0');
    assert.equal(req.headers['x-orgbravo-detail'], undefined);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.deepEqual(Object.keys(body), ['day']);
    requests.push(body.day);
    const value = await centerArchive(connection, body.day, controller.signal, view.calibrate ? calibrated.now : clock);
    if (view.calibrate) res.setHeader('X-Orgbravo-Clock-Lead-Ms', String(calibrated.leadMs()));
    if (view.lead !== undefined) res.setHeader('X-Orgbravo-Clock-Lead-Ms', view.lead);
    const pause = waiting.find(item => !item.started);
    if (pause) {
      pause.started = true;
      res.on('close', pause.closed);
      pause.received();
      await pause.resume;
    }
    if (!res.destroyed) return json(res, 200, value);
  });
  function hold() {
    const start = Promise.withResolvers(), finish = Promise.withResolvers(), closed = Promise.withResolvers();
    const pause = {received: start.resolve, resume: finish.promise, release: finish.resolve, closed: closed.resolve};
    waiting.push(pause);
    return {ready: start.promise, release: finish.resolve, closed: closed.promise};
  }
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const context = await browser.newContext({viewport: {width, height: 850}, hasTouch: width <= 440,
    timezoneId: 'Pacific/Honolulu', serviceWorkers: 'block'});
  context.setDefaultTimeout(6500);
  context.on('request', request => {
    if (!request.url().startsWith(origin + '/')) failures.push('出现外部请求');
  });
  const page = await context.newPage();
  page.on('pageerror', error => failures.push(error.message));
  page.on('console', message => {
    if (/content security policy/iu.test(message.text())) failures.push('页面安全策略冲突');
  });
  await page.goto(origin);
  await page.getByText('中心已连接', {exact: true}).or(page.getByText('演示数据已载入', {exact: true})).first().waitFor();
  const open = page.locator('#live-overview').getByRole('button', {name: '场次复盘', exact: true});
  const dialog = page.getByRole('dialog', {name: '场次复盘', exact: true});
  const select = dialog.getByRole('combobox', {name: '下播日（北京时间）'});
  const search = dialog.getByRole('searchbox');
  const refresh = dialog.getByRole('button', {name: '重新读取'});
  const close = dialog.getByRole('button', {name: '关闭'});
  const summary = dialog.locator('#archive-summary');
  const list = dialog.locator('tbody tr');
  async function sync() {
    await page.evaluate(async () => {
      const {syncArchive} = await import('/archive.js');
      const res = await globalThis.fetch('/api/state', {headers: {'X-Orgbravo-Detail': 'summary'}, cache: 'no-store'});
      const state = res.ok ? await res.json() : null;
      syncArchive(state, !!state?.health?.directoryReady && !state.health.collectorError,
        Number(res.headers.get('X-Orgbravo-Clock-Lead-Ms')));
    });
  }
  const recheck = () => page.evaluate(async () => (await import('/archive.js')).recheckArchive());
  return {page, view, full, date, requests, queries, hold, sync, open, dialog, select, search, refresh, close, summary, list,
    recheck, updateBulk};
}

async function layout(page) {
  const issues = await page.locator('#archive-dialog').evaluate(dialog => {
    const root = dialog.ownerDocument.documentElement;
    const body = dialog.getBoundingClientRect();
    const overflow = [...dialog.querySelectorAll('button,input,select,td,dd,summary')].some(item => {
      const rect = item.getBoundingClientRect();
      return rect.width && (rect.left < body.left || rect.right > body.right || item.scrollWidth > item.clientWidth + 1);
    });
    return {page: root.scrollWidth - root.clientWidth, dialog: dialog.scrollWidth - dialog.clientWidth, overflow};
  });
  assert.deepEqual(issues, {page: 0, dialog: 0, overflow: false});
}

async function empty(page) {
  const dialog = page.locator('#archive-dialog');
  assert.equal(await dialog.locator('tbody tr').count(), 0);
  assert.deepEqual(await dialog.locator('dd').allTextContents(), ['', '', '', '']);
  assert.equal(await dialog.locator('input').inputValue(), '');
  assert.equal(await dialog.locator('#archive-warning').isVisible(), false);
}

test('抖音号换主播后复盘保留开播时姓名和整日统计，同房身份冲突或撤权立即清空', options, async t => {
  const {page, open, dialog, full, sync, date, select, refresh, summary, list, view} = await fixture(t, 1280, false, reassigned);
  await open.click();
  await summary.waitFor();
  assert.equal(await list.locator('td:first-child strong').innerText(), labels.beijing_A);
  await select.selectOption(date(1));
  await list.nth(2).waitFor();
  assert.equal(await list.first().locator('td:first-child strong').innerText(), labels.beijing_A);
  assert.deepEqual(await summary.locator('dd').allTextContents(), ['3 场', '¥55.01', '5 单', '¥11.00']);
  await sync();
  assert.equal(await list.count(), 3);
  const link = full.accounts[0].awemes.shift();
  await sync();
  await empty(page);
  full.accounts[0].awemes.unshift(link);
  await refresh.click();
  await dialog.getByText(/未通过核验/u).waitFor();
  await empty(page);
  view.allowed = [a, c];
  await sync();
  await empty(page);
  await refresh.click();
  await list.nth(1).waitFor();
  assert.equal(await list.count(), 2);
  assert.ok(!(await dialog.textContent()).includes(roomId(2)));
  view.allowed = [a, b, c];
  await sync();
  await select.selectOption(date(0));
  await summary.waitFor();
  const room = full.rooms.pop();
  await sync();
  await empty(page);
  full.rooms.push(room);
  await refresh.click();
  await dialog.getByText(/未通过核验/u).waitFor();
  await empty(page);
  room.anchorName = '合成新展示名';
  await sync();
  await refresh.click();
  await dialog.getByText(/未通过核验/u).waitFor();
  await empty(page);
});

test('复盘仅展开后读取，北京时间按下播日汇总整场，筛选和超大金额均按分计算', options, async t => {
  const {page, requests, queries, open, dialog, close, select, search, summary, list, date} = await fixture(t, 1440, false);
  const live = page.locator('#room-grid');
  const liveText = await live.textContent();
  assert.deepEqual(requests, []);
  await open.click();
  await summary.waitFor();
  const values = () => summary.locator('dd').allTextContents();
  assert.deepEqual(await select.locator('option').evaluateAll(nodes => nodes.map(node => node.value)),
    Array.from({length: 30}, (_, index) => date(index)));
  assert.equal(await select.inputValue(), date(0));
  assert.deepEqual(await values(), ['1 场', '¥12.01', '0 单', '未计算']);
  assert.ok((await list.innerText()).includes('开播 ' + date(1) + ' 23:59:00'));
  assert.ok((await list.innerText()).includes('下播 ' + date(0) + ' 00:00:00'));
  assert.match(await dialog.innerText(), /零单时不计算实单成本/u);
  await list.locator('summary').click();
  for (const id of [a, b, roomId(1)]) assert.ok((await list.innerText()).includes(id));
  assert.ok(!(await list.innerText()).includes(c));
  await layout(page);
  await select.selectOption(date(1));
  await list.nth(2).waitFor();
  assert.deepEqual(await values(), ['3 场', '¥55.01', '5 单', '¥11.00']);
  for (const index of [2, 3, 4]) assert.ok((await list.nth(index - 2).innerText()).includes(roomId(index)));
  assert.match(await list.nth(1).innerText(), /合成<乙>/u);
  assert.equal(await list.locator('td > strong > *').count(), 0);
  assert.match(await list.nth(2).innerText(), /未配置姓名/u);
  await search.fill('主播甲');
  assert.deepEqual(await values(), ['1 场', '¥10.01', '2 单', '¥5.01']);
  await search.fill('@BEIJING_b');
  assert.deepEqual(await values(), ['1 场', '¥39.99', '3 单', '¥13.33']);
  await search.fill(roomId(4));
  assert.deepEqual(await values(), ['1 场', '¥5.01', '0 单', '未计算']);
  await search.fill('无匹配姓名');
  assert.ok(await summary.isHidden());
  assert.equal(await list.count(), 0);
  assert.deepEqual(requests, [date(0), date(1)]);
  await select.selectOption(date(29));
  await list.nth(1).waitFor();
  assert.equal(await search.inputValue(), '');
  assert.deepEqual(await values(), ['2 场', '¥180,143,985,094,819.82', '2 单', '¥90,071,992,547,409.91']);
  await layout(page);
  await select.selectOption(date(3));
  await dialog.getByText(/当日暂无可见的已核实/u).waitFor();
  await empty(page);
  await close.click();
  await empty(page);
  assert.equal(await live.textContent(), liveText);
  assert.deepEqual(queries, [date(0), date(1), date(29), date(3)]);
  assert.deepEqual(requests, queries);
  assert.deepEqual(await page.evaluate(() => [globalThis.localStorage.length, globalThis.sessionStorage.length]), [0, 0]);
});

test('演示窄屏仅只读展示复盘，截断提示与合计限于可见 512 场，关窗清空', options, async t => {
  const {page, open, dialog, select, search, list, summary, requests, date} = await fixture(t, 390, true);
  const positions = await page.locator('#live-overview h1, #live-overview #open-archive').evaluateAll(nodes =>
    nodes.map(node => Math.floor(node.getBoundingClientRect().top)));
  assert.equal(positions.length, 2);
  assert.ok(Math.abs(positions[0] - positions[1]) < 8);
  await open.tap();
  await summary.waitFor();
  assert.equal(await dialog.locator('#archive-mode').innerText(), '离线演示 · 合成数据');
  await list.locator('summary').tap();
  assert.ok((await list.innerText()).includes(a));
  await layout(page);
  await select.selectOption(date(2));
  await dialog.getByText(/结果已截断/u).waitFor();
  assert.equal(await list.count(), 512);
  assert.deepEqual(await summary.locator('dd').allTextContents(), ['512 场', '¥5.12', '512 单', '¥0.01']);
  assert.ok((await list.last().innerText()).includes(roomId(1511)));
  assert.ok(!(await dialog.textContent()).includes(roomId(1512)));
  await search.fill(roomId(1001));
  assert.equal(await list.count(), 1);
  assert.deepEqual(await summary.locator('dd').allTextContents(), ['1 场', '¥0.01', '1 单', '¥0.01']);
  assert.ok(await dialog.getByText(/结果已截断/u).isVisible());
  await page.setViewportSize({width: 320, height: 680});
  await layout(page);
  await search.press('Escape');
  assert.equal(await search.inputValue(), '');
  assert.equal(await list.count(), 512);
  await dialog.locator('#archive-close').focus();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state: 'hidden'});
  await empty(page);
  assert.deepEqual(requests, [date(0), date(2)]);
});

test('自动复核保留同日列表、展开项和焦点，新增场次后仍停在原行，撤权或失败立即清空', options, async t => {
  const {page, open, dialog, select, search, list, summary, requests, date, hold, sync, view, recheck, updateBulk, refresh} =
    await fixture(t, 1280, false);
  await open.click();
  await summary.waitFor();
  await select.selectOption(date(2));
  await list.nth(511).waitFor();
  await search.fill('@BEIJING_b');
  const target = await list.nth(50).locator('summary').elementHandle();
  await target.click();
  const reading = () => target.evaluate(node => ({
    focused: node === node.ownerDocument.activeElement, open: node.parentElement.open,
    top: node.getBoundingClientRect().top, scroll: node.closest('#archive-results')?.scrollTop,
  }));
  const before = await reading();
  assert.ok(before.focused && before.open && before.scroll > 0);
  const pending = hold();
  const same = recheck();
  await pending.ready;
  await sync();
  await recheck();
  assert.deepEqual(requests, [date(0), date(2), date(2)]);
  assert.deepEqual(await reading(), before);
  assert.ok(await dialog.getByText(/结果已截断/u).isVisible());
  pending.release();
  await same;
  assert.deepEqual(await reading(), before);
  updateBulk();
  await recheck();
  const after = await reading();
  assert.ok(after.focused && after.open && after.scroll > before.scroll);
  assert.ok(Math.abs(after.top - before.top) <= 1);
  assert.equal(await search.inputValue(), '@BEIJING_b');
  assert.ok((await list.first().innerText()).includes(roomId(999)));
  assert.ok((await list.nth(51).innerText()).includes('¥9.99'));
  assert.ok(!(await dialog.textContent()).includes(roomId(1511)));
  assert.deepEqual(await summary.locator('dd').allTextContents(), ['512 场', '¥15.10', '514 单', '¥0.03']);
  const held = hold();
  const denied = recheck();
  await held.ready;
  view.allowed = [a, b];
  await sync();
  await held.closed;
  held.release();
  await denied;
  await empty(page);
  view.allowed = [a, b, c];
  await sync();
  await refresh.click();
  await summary.waitFor();
  view.authorized = false;
  await recheck();
  await dialog.getByText(/无法核实本机查看权限/u).waitFor();
  await empty(page);
});

test('后台复核仍在等待时，旧结果到期即清空并中断请求', options, async t => {
  const {page, open, dialog, select, list, summary, date, hold, full, view, recheck, sync} = await fixture(t, 390, false);
  await open.tap();
  await summary.waitFor();
  view.advance = -296_000;
  full.asOf = full.health.directoryAt = Date.now() + view.advance;
  await select.selectOption(date(2));
  await list.nth(511).waitFor();
  view.advance = 0;
  full.asOf = full.health.directoryAt = Date.now();
  await sync();
  const pending = hold();
  const checking = recheck();
  await pending.ready;
  assert.ok(await summary.isVisible());
  await dialog.getByText(/中心复核时间已失效/u).waitFor();
  await pending.closed;
  pending.release();
  await checking;
  await empty(page);
});

test('日期变化和关窗中断原请求，回执乱序或无效日期均不复用上次结果', options, async t => {
  const {page, open, dialog, select, close, summary, hold, requests, date} = await fixture(t, 1100, false);
  await open.click();
  await summary.waitFor();
  const old = hold();
  await select.selectOption(date(1));
  await old.ready;
  await empty(page);
  await select.selectOption(date(29));
  await summary.waitFor();
  await old.closed;
  old.release();
  assert.equal(await select.inputValue(), date(29));
  assert.equal(await summary.locator('#archive-count').innerText(), '2 场');
  assert.ok(!(await dialog.textContent()).includes(roomId(2)));
  for (const value of [date(30), date(-1), '2026-02-30', '2026-1-9']) {
    await select.evaluate((picker, invalid) => {
      const option = picker.ownerDocument.createElement('option');
      option.value = invalid;
      picker.append(option);
      picker.value = invalid;
      picker.dispatchEvent(new globalThis.Event('change', {bubbles: true}));
    }, value);
    await dialog.getByText(/请选择最近 30 天内的下播日/u).waitFor();
    await empty(page);
  }
  const pending = hold();
  await select.selectOption(date(1));
  await pending.ready;
  await close.click();
  await pending.closed;
  await empty(page);
  await open.click();
  await summary.waitFor();
  pending.release();
  assert.equal(await select.inputValue(), date(0));
  assert.equal(await summary.locator('#archive-count').innerText(), '1 场');
  assert.deepEqual(requests, [date(0), date(1), date(29), date(1), date(0)]);
});

test('只核验必要采集户时可复盘，必要户证据缺失或旧版目录覆盖不全时清空', options, async t => {
  const {page, open, refresh, full, sync, summary, list} = await fixture(t, 1280, false);
  const coverage = {accounts: 3, awemes: 3, rooms: 2, required: 2, requiredAwemes: 2, requiredRooms: 2};
  full.health.directory = coverage;
  await sync();
  await open.click();
  await summary.waitFor();
  assert.equal(await list.count(), 1);
  for (const partial of [{...coverage, requiredAwemes: 1}, {...coverage, requiredRooms: 1},
    {accounts: 3, awemes: 3, rooms: 2}]) {
    full.health.directory = partial;
    await sync();
    await empty(page);
    assert.equal(await refresh.isDisabled(), true);
    full.health.directory = coverage;
    await sync();
    await refresh.click();
    await summary.waitFor();
    assert.equal(await list.count(), 1);
  }
});

test('撤回部分广告户后只展示完整可见场次，换绑、断线、目录失效和拒绝请求均清空', options, async t => {
  const {page, open, dialog, select, search, list, summary, refresh, full, view, hold, sync, date, requests} =
    await fixture(t, 390, false);
  await open.tap();
  await summary.waitFor();
  await select.selectOption(date(1));
  await list.nth(2).waitFor();
  await search.fill('主播甲');
  view.allowed = [a, c];
  await sync();
  await empty(page);
  assert.match(await dialog.innerText(), /授权范围已变化/u);
  assert.deepEqual(requests, [date(0), date(1)]);
  await refresh.tap();
  await list.nth(1).waitFor();
  assert.equal(await list.count(), 2);
  assert.ok(!(await dialog.textContent()).includes(b));
  assert.ok(!(await dialog.textContent()).includes(roomId(2)));
  assert.deepEqual(await summary.locator('dd').allTextContents(), ['2 场', '¥45.00', '3 单', '¥15.00']);
  const changing = hold();
  await refresh.tap();
  await changing.ready;
  full.accounts[2].awemes[0].awemeId = 'rebound';
  await sync();
  await changing.closed;
  changing.release();
  await empty(page);
  full.accounts[2].awemes[0].awemeId = 'beijing_B';
  view.allowed = [a, b, c];
  await sync();
  await refresh.tap();
  await summary.waitFor();
  full.rooms[0].anchorId = '950001';
  await sync();
  await empty(page);
  full.rooms[0].anchorId = '93000';
  await sync();
  await refresh.tap();
  await summary.waitFor();
  view.authorized = false;
  await refresh.tap();
  await dialog.getByText(/无法核实本机查看权限/u).waitFor();
  await empty(page);
  view.authorized = true;
  full.health.directory.rooms = 1;
  await refresh.tap();
  await dialog.getByText(/场次数据或授权目录暂不可用/u).waitFor();
  await empty(page);
  full.health.directory.rooms = 3;
  await refresh.tap();
  await summary.waitFor();
  view.connected = false;
  await sync();
  await empty(page);
  assert.ok(await refresh.isDisabled());
  view.connected = true;
  await sync();
  await refresh.tap();
  await summary.waitFor();
  full.health.collectorError = true;
  await sync();
  await empty(page);
  assert.ok(await refresh.isDisabled());
  full.health.collectorError = false;
  await sync();
  await refresh.tap();
  await summary.waitFor();
  full.health.directoryAt = Date.now() - 298_500;
  await sync();
  assert.ok(await summary.isVisible());
  await dialog.getByText(/中心连接或授权目录暂不可用/u).waitFor();
  await empty(page);
  assert.ok(await refresh.isDisabled());
});

test('中心比本机快 1986 毫秒时读取复盘响应头与主界面偏移，拒绝异常偏移和过期目录', options, async t => {
  const {page, open, dialog, summary, refresh, view, full, date, requests, sync} = await fixture(t, 1280, false);
  view.advance = 1986;
  await open.click();
  await dialog.getByText(/未通过核验/u).waitFor();
  await empty(page);
  view.lead = '1986';
  await refresh.click();
  await summary.waitFor();
  assert.deepEqual(requests, [date(0), date(0)]);
  for (const offset of ['-1', '5001', '1e3', '01986', '1986, 1986']) {
    view.lead = offset;
    const response = page.waitForResponse(res => res.url().endsWith('/api/archive'));
    await refresh.click();
    assert.equal((await response).status(), 200);
    await dialog.getByText(/本机时间校准信息无效/u).waitFor();
    await empty(page);
  }
  view.stateLead = view.lead = '5000';
  view.advance = 5000;
  full.asOf = full.health.directoryAt = Date.now() + view.advance;
  await sync();
  await refresh.click();
  await summary.waitFor();
  view.advance = 1986;
  view.calibrate = true;
  delete view.stateLead;
  delete view.lead;
  full.asOf = full.health.directoryAt = Date.now() + view.advance;
  const stateResponse = page.waitForResponse(res => res.url().endsWith('/api/state'));
  await page.reload();
  const stateLead = Number(await (await stateResponse).headerValue('X-Orgbravo-Clock-Lead-Ms'));
  assert.ok(stateLead >= view.advance && stateLead <= 5000);
  const archiveResponse = page.waitForResponse(res => res.url().endsWith('/api/archive'));
  await open.click();
  await summary.waitFor();
  const archiveLead = Number(await (await archiveResponse).headerValue('X-Orgbravo-Clock-Lead-Ms'));
  assert.ok(archiveLead >= view.advance && archiveLead <= 5000);
  full.asOf = full.health.directoryAt = Date.now() + view.advance;
  await sync();
  assert.ok(await summary.isVisible());
  full.health.directoryAt = Date.now() - 298_014;
  await sync();
  await empty(page);
  assert.ok(await refresh.isDisabled());
});

test('页面接受收紧至 311 毫秒和零的偏移，过期目录不可复活，旧复盘回执不能覆盖新校准', options, async t => {
  const {page, view, full, open, dialog, summary, refresh, hold} = await fixture(t, 1180, false);
  async function poll(value, directoryAt) {
    view.stateLead = value;
    full.asOf = Date.now();
    full.health.directoryAt = directoryAt;
    const response = page.waitForResponse(res => res.url().endsWith('/api/state'));
    await page.evaluate(() => globalThis.dispatchEvent(new Event('online')));
    await (await response).finished();
    await page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))));
  }
  const expired = Date.now() - 299_400;
  await poll('813', expired);
  assert.ok(await open.isDisabled());
  await poll('311', expired);
  assert.ok(await open.isDisabled());
  await page.waitForFunction(at => Date.now() >= at, Date.now() + 600);
  await poll('311', Date.now() - 299_200);
  assert.ok(await open.isEnabled());
  await poll('311', Date.now());
  const pending = hold();
  view.lead = '5000';
  await open.click();
  await pending.ready;
  await poll('0', Date.now() - 298_000);
  pending.release();
  await summary.waitFor();
  await page.waitForFunction(at => Date.now() >= at, Date.now() + 350);
  await poll('0', Date.now() - 299_700);
  assert.ok(await refresh.isEnabled());
  await poll('0', Date.now());
  delete view.lead;
  await refresh.click();
  await dialog.getByText(/本机时间校准信息无效/u).waitFor();
  await empty(page);
  await poll(undefined, Date.now());
  await page.locator('#connection-message').getByText(/时间校准异常/u).waitFor();
  assert.ok(await refresh.isDisabled());
});

test('总览正常刷新快照后实时收回复盘权限，同日重读保留正在输入的筛选条件', options, async t => {
  const {page, open, dialog, search, select, refresh, summary, list, hold, view, date, requests} =
    await fixture(t, 1180, false);
  await open.click();
  await summary.waitFor();
  await select.selectOption(date(1));
  await list.nth(2).waitFor();
  await search.fill('主播甲');
  const pending = hold();
  await refresh.click();
  await pending.ready;
  assert.equal(await list.count(), 0);
  assert.equal(await search.inputValue(), '主播甲');
  await search.fill('合成<乙>');
  pending.release();
  await summary.waitFor();
  assert.equal(await list.count(), 1);
  assert.ok((await list.innerText()).includes(roomId(3)));
  assert.ok(await search.evaluate(node => node === node.ownerDocument.activeElement));
  const updated = page.waitForResponse(res => res.url().endsWith('/api/state'), {timeout: 18_000});
  view.allowed = [c];
  await updated;
  await dialog.getByText(/授权范围已变化/u).waitFor();
  await empty(page);
  assert.deepEqual(requests, [date(0), date(1), date(1)]);
  assert.equal(await select.inputValue(), date(1));
  await refresh.click();
  await summary.waitFor();
  assert.equal(await list.count(), 1);
  assert.ok((await list.textContent()).includes(c));
  assert.ok(!(await dialog.textContent()).includes(roomId(2)));
});
