import assert from 'node:assert/strict';
import {createHash, createHmac, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startOrgbravoDemo} from '../scripts/orgbravo-demo.mjs';
import {openPrivateDb, privateDirectory} from '../src/runtime/private-db.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {spendIntervals} from '../src/orgbravo/web/desk.js';

const minute = 60_000;
const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const browserTest = {skip: !offline && '请使用项目离线沙箱和 Playwright 运行', timeout: 60_000};
const ids = demoAccounts.map(row => row.accountId);
const {roomId} = demoAccounts[0].host;

test('消耗速度逐段核算到分，零消耗保留，缺口、回退、跨场和过期采样不外推', () => {
  const point = (minutes, sessionSpendFen) => ({at: minutes * minute, partial: false, sessionSpendFen});
  const trend = [point(1, 0), point(6, 15000), point(7, 15000), point(9, 15001)];
  const room = {startedAt: minute, observedAt: 9 * minute, partial: false, sessionSpendFen: 15001, trend};
  const rates = changes => spendIntervals({...room, ...changes}).map(row => row.fen);
  assert.deepEqual(rates({}), [3000, 0, 1]);
  assert.deepEqual(rates({partial: true}), []);
  assert.deepEqual(rates({reportRegressed: true}), []);
  assert.deepEqual(rates({startedAt: 2 * minute}), []);
  assert.deepEqual(rates({observedAt: 19 * minute}), []);
  assert.deepEqual(rates({endedAt: 8 * minute}), []);
  assert.deepEqual(rates({trend: [trend[0], trend[0]]}), []);
  assert.deepEqual(rates({trend: trend.toReversed()}), []);
  assert.deepEqual(rates({trend: [trend[0], point(1.5, 10)]}), [null]);
  assert.deepEqual(rates({trend: [trend[0], point(11, 2000)], observedAt: 11 * minute}), [null]);
  assert.deepEqual(rates({trend: [trend[1], point(7, 50)]}), [null]);
  assert.deepEqual(rates({trend: [trend[0], {...trend[1], partial: true}, trend[2], trend[3]]}), [null, null, 1]);
  assert.deepEqual(rates({trend: [trend[0], point(8, 18000)]}), [null]);
});

async function localDesk(t, extraReceipts = [], minutesAgo = []) {
  const root = await mkdtemp(join(tmpdir(), 'td-desk-'));
  const services = [];
  t.after(async () => {
    try { for (const service of services.reverse()) await service.close(); }
    finally { await rm(root, {recursive: true, force: true}); }
  });
  const token = randomUUID();
  const device = {id: 'td-desk', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: ids, controlAccountIds: ids.slice(0, 2)};
  const current = Math.floor(Date.now() / 1000) * 1000;
  let sampleAt = minutesAgo.length ? current - minutesAgo[0] * minute : null;
  const now = () => sampleAt ?? Date.now();
  const sources = await startDemoSources({now, openedAt: current - 30 * minute, standalone: true});
  services.push(sources);
  const center = await startCenter({directory: join(root, 'center'), host: '127.0.0.1', port: 0, devices: [device],
    collectionAccountIds: ids,
    ocean: sources.ocean, orders: sources.orders, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels,
    now, intervalMs: 3_600_000, maintenanceEnabled: true});
  services.push(center);
  await center.center.tick();
  center.center.watch(device.id, ids, ids);
  for (const offset of minutesAgo.slice(1)) {
    sampleAt = current - offset * minute;
    await center.center.tick();
  }
  sampleAt = null;
  await center.center.tick();
  const directory = join(root, 'client');
  const url = new URL(center.url);
  const state = await centerState({url, token}, new AbortController().signal, 'summary');
  const room = state.rooms.find(item => item.roomId === roomId);
  privateDirectory(directory, {create: true});
  const db = openPrivateDb(directory, 'learning.sqlite');
  const scope = createHmac('sha256', token).update(JSON.stringify(['orgbravo', '2.0', 'learning', url.href])).digest('hex');
  try {
    const service = createLearning({db, scope, demo: false, now: Date.now});
    service.observe(state);
    const input = JSON.stringify({本场消耗分: room.sessionSpendFen, 本场实单数: room.orderCount, 详情: '仅留在本机证据中'});
    const analysis = service.begin({room, kind: 'analysis', accountId: null, edition: 'room', input});
    analysis.record({phase: 'observed', action: 'observe', reason: '观察实单成本 <b>维持</b>'});
    const createdAt = Date.now() - 8 * minute;
    const manual = {ok: true, requestId: '830011', source: 'manual', createdAt,
      target: {roomId, accountId: ids[1], id: '820011', edition: 'standard', enabled: false}, previous: true};
    service.receipt({...manual, state: 'pending'});
    service.receipt({...manual, state: 'verified', observedAt: createdAt + 1000});
    for (const receipt of extraReceipts) service.receipt({...manual, route: 'api', state: 'verified', ...receipt,
      target: {...receipt.target, roomId, accountId: ids[1]}, observedAt: createdAt + 2000});
    service.receipt({...manual, state: 'pending'});
    const managed = service.begin({room, kind: 'managed', accountId: ids[0], edition: 'task', input});
    managed.record({action: 'adjust', id: '820012', requestId: '830012', previous: 20, next: 25,
      phase: 'unconfirmed', reason: '待复核'});
    const creation = service.begin({room, kind: 'creation', accountId: ids[0], edition: 'marketing', input});
    creation.record({action: 'create', id: '820013', requestId: '830013', next: false, phase: 'verified', reason: '已核实关闭'});
    const periodic = service.begin({room, kind: 'analysis', accountId: null, edition: 'room', input});
    periodic.record({phase: 'observed', action: 'observe', periodic: true, reason: '已转入定期记录'});
    assert.equal(service.activity(state, roomId).records.length, 4 + extraReceipts.length);
    const managedOnly = {...state, health: {...state.health, managedOnly: true}};
    service.observe(managedOnly);
    assert.ok(!service.activity(managedOnly, roomId).records.some(row => row.kind === 'manual'));
    service.observe(state);
    assert.equal(service.activity({...state, rooms: [{...room}]}, roomId), null);
    service.observe({...state, rooms: [room, room]});
    assert.equal(service.activity(state, roomId), null);
    service.observe({...state, rooms: [{...room, startedAt: room.startedAt + 1, learningKey: room.learningKey}]});
    assert.equal(service.activity(state, roomId), null);
  } finally { db.close(); }
  const client = await startClient({directory, port: 0, centerUrl: center.url, token});
  services.push(client);
  const personalScope = createHmac('sha256', token).update(JSON.stringify(['orgbravo', '2.0', 'personal', url.href])).digest('hex');
  function confirmAdjustment() {
    const history = openPrivateDb(directory, 'learning.sqlite');
    try {
      const service = createLearning({db: history, scope, demo: false, now: Date.now});
      service.observe(state);
      service.receipt({ok: true, source: 'managed', requestId: '830012', state: 'verified', attribution: 'official',
        target: {roomId, accountId: ids[0], id: '820012', edition: 'task', rate: 25}, previous: 20, observedAt: Date.now()});
      assert.equal(service.activity(state, roomId).records.find(row => row.requestId === '830012').phase, 'verified');
    } finally { history.close(); }
  }
  return {url: client.url, device, center, directory, room, personalScope, confirmAdjustment};
}

test('本机动态仅按场次返回本人可见的精简记录，回执按请求归并，切换权限即时收回', async t => {
  const {url, center, device} = await localDesk(t);
  async function read(id, code = 200) {
    const headers = {'X-Orgbravo-Detail': 'summary'};
    if (id) headers['X-Orgbravo-Activity'] = id;
    const response = await fetch(url + '/api/state', {headers, signal: AbortSignal.timeout(5000)});
    const state = await response.json();
    assert.equal(response.status, code, state.error);
    if (code === 200) assert.equal(response.headers.get('X-Orgbravo-Activity'), '1');
    return state.deskActivity;
  }
  assert.equal(await read(), undefined);
  await read('bad', 400);
  await read(roomId + ',' + roomId, 400);
  const activity = await read(roomId);
  assert.equal(activity.roomId, roomId);
  assert.equal(activity.records.length, 4);
  assert.equal(activity.records.find(row => row.kind === 'manual').phase, 'verified');
  assert.equal(activity.records.find(row => row.kind === 'managed').phase, 'unconfirmed');
  assert.doesNotMatch(JSON.stringify(activity), /input|anchorId|binding|learningKey|详情|仅留在本机证据中|forecast|offered|model/u);
  assert.equal((await read(demoAccounts[2].host.roomId))?.records.length ?? 0, 0);
  assert.equal(await read('99399122'), undefined);
  center.replaceDevices([{...device, controlAccountIds: [ids[0]]}], null);
  const changed = await read(roomId);
  assert.ok(changed?.records.some(row => row.kind === 'managed'));
  assert.ok(!changed.records.some(row => row.accountId === ids[1]));
  center.replaceDevices([{...device, accountIds: [ids[2]], controlAccountIds: []}], null);
  assert.equal(await read(roomId), undefined);
});

test('定期分析只展示同场同户组摘要，清空个人记录后不从知识库恢复，库异常时仍能看大屏', async t => {
  const {url, directory, room, personalScope} = await localDesk(t);
  async function personal(action) {
    const result = await fetch(url + '/api/personal', {method: 'POST',
      headers: {Origin: url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0'}, body: JSON.stringify({action, roomId})});
    assert.equal(result.status, 200);
    return result.json();
  }
  async function read() {
    const result = await fetch(url + '/api/state', {headers: {'X-Orgbravo-Activity': roomId, 'X-Orgbravo-Detail': 'summary'}});
    assert.equal(result.status, 200);
    return result.json();
  }
  assert.deepEqual((await personal('get')).records, []);
  const db = openPrivateDb(directory, 'personal.sqlite');
  try {
    const key = values => createHmac('sha256', personalScope).update(JSON.stringify(values)).digest('hex');
    const anchor = key(['anchor', room.anchorId, room.awemeId]);
    const insert = db.prepare('INSERT INTO personal_history VALUES(?,?,?,NULL,NULL,1,?)');
    for (const accounts of [room.accountIds, [ids[0]]]) {
      const access = key(['history', anchor, roomId, room.startedAt, [...accounts].sort()]);
      insert.run(access, room.startedAt + minute, accounts.length === 1 ? '其他授权范围' : '本轮建议'.repeat(140), randomUUID());
    }
    const {deskActivity} = await read();
    assert.equal(deskActivity.records.length, 5);
    assert.equal(deskActivity.warning, false);
    assert.doesNotMatch(JSON.stringify(deskActivity), /其他授权范围|已转入定期记录/u);
    const periodic = deskActivity.records.find(row => row.periodic);
    assert.equal(periodic.reason.length, 500);
    assert.ok(periodic.reason.endsWith('…'));
    assert.deepEqual((await personal('clear')).records, []);
    assert.equal((await read()).deskActivity.records.length, 4);
    db.exec('ALTER TABLE personal_history RENAME TO unavailable_history');
    const next = await read();
    assert.equal(next.deskActivity.warning, true);
    assert.equal(next.deskActivity.records.length, 4);
    assert.ok(next.rooms.some(row => row.roomId === roomId));
  } finally { db.close(); }
});

async function openDesk(t, url, direct = false, explicit = []) {
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const browser = await chromium.launch({channel: 'chrome', args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  const errors = [];
  t.after(async () => { await browser.close(); assert.deepEqual(errors, []); });
  const page = await browser.newPage({viewport: {width: 1512, height: 945}, timezoneId: 'America/Chicago', locale: 'zh-CN'});
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', entry => { if (/content security policy/iu.test(entry.text())) errors.push(entry.text()); });
  page.on('request', req => {
    const {origin, pathname} = new URL(req.url());
    if (origin !== url) errors.push(pathname);
    if (req.method() === 'POST' && !['/api/workspace', '/api/modes'].includes(pathname)) {
      const key = pathname + '/' + req.postDataJSON().action;
      if (explicit.shift() !== key) errors.push(key);
    }
  });
  await page.goto(url + (direct ? '/#desk' : ''));
  if (!direct) await page.locator('#room-grid [data-room-id="' + roomId + '"] button.room-card').click();
  await page.locator('.activity-item').first().waitFor();
  return page;
}

test('正式客户端轮询断网后保留本场趋势和消耗速度，自动重连后撤下断线前提示', browserTest, async t => {
  const {url, room, center} = await localDesk(t, [], [6, 5, 3, 2, 1, 0]);
  assert.equal(room.status, 'LIVING');
  assert.equal(room.partial, false);
  assert.ok(room.chartTrend.length > room.trend.length);
  const page = await openDesk(t, url);
  const plot = page.locator('#room-insights .insight-plot');
  const legend = page.locator('#room-insights .insight-legend');
  const bars = page.locator('#speed-plot .speed-slot');
  const value = page.locator('#speed-value');
  const reading = await plot.getAttribute('aria-valuetext');
  const speed = await value.innerText();
  assert.match(reading, /消耗 ¥.*实单 .* 单/u);
  assert.match(speed, /¥.*分钟/u);

  async function checkCharts(disconnected) {
    assert.ok(await plot.isVisible());
    assert.equal(await plot.getAttribute('aria-valuemax'), String(room.chartTrend.length));
    assert.equal(await plot.getAttribute('aria-valuetext'), reading);
    assert.ok(await bars.first().isVisible());
    assert.equal(await bars.count(), room.chartTrend.length - 1);
    assert.ok(await bars.and(page.locator('.speed-gap')).count() > 0);
    assert.equal(await page.locator('#desk-room .desk-rate-value').innerText() === '—', disconnected);
    assert.ok((await value.innerText()).includes(speed));
    for (const label of [legend, value]) assert.equal((await label.innerText()).includes('断线前'), disconnected);
  }
  await checkCharts(false);
  await page.context().setOffline(true);
  await page.locator('#connection-label').filter({hasText: '中心已断连'}).waitFor({timeout: 16_000});
  await checkCharts(true);
  await page.context().setOffline(false);
  await page.locator('#connection-label').filter({hasText: '中心已连接'}).waitFor({timeout: 16_000});
  await checkCharts(false);
  await center.close();
  const response = await page.waitForResponse(reply => reply.url() === url + '/api/state' && reply.status() === 502,
    {timeout: 16_000});
  assert.equal(await response.headerValue('X-Orgbravo-Disconnected'), '1');
  await page.locator('#connection-label').filter({hasText: '中心已断连'}).waitFor();
  await checkCharts(true);
});

test('回环中心中的正式客户端显示授权摘要、金额和原请求，撤销设备后清空本场', browserTest, async t => {
  const {url, device, center} = await localDesk(t, [
    {requestId: '830014', target: {edition: 'standard', id: '820014', budgetFen: 129900}, previous: 119999},
    {requestId: '830015', target: {edition: 'task', id: '820015', bidFen: 1801}, previous: 1999},
  ]);
  const explicit = [];
  const page = await openDesk(t, url, false, explicit);
  const list = page.locator('#activity-list');
  await list.locator('.activity-item[data-kind="manual"]').first().waitFor();
  assert.equal(await list.locator('.activity-item').count(), 6);
  assert.match(await list.innerText(), /修改智擎项目预算\s+¥1,199\.99 → ¥1,299\.00/u);
  assert.match(await list.innerText(), /修改定向溢价任务出价\s+¥19\.99 → ¥18\.01/u);
  assert.equal(await list.locator('.activity-reason b').count(), 0);
  assert.match(await list.innerText(), /<b>维持<\/b>/u);
  assert.match(await list.innerText(), /20% → 25%/u);
  assert.equal(await list.locator('.activity-item').last().getAttribute('data-kind'), 'manual');
  assert.match(await list.innerText(), /新建标准版单元 · 已关闭/u);
  await page.locator('#activity-pending').click();
  await list.locator('summary').click();
  assert.match(await list.innerText(), /820012.*830012/su);
  explicit.push('/api/operation/history');
  const history = page.waitForResponse(reply => reply.url() === url + '/api/operation');
  await list.getByRole('button', {name: '查看本户调控历史'}).click();
  assert.equal((await history).status(), 200);
  assert.equal(await page.locator('#history-account').inputValue(), ids[0]);
  await page.keyboard.press('Escape');
  explicit.push('/api/personal/get');
  const personal = page.waitForResponse(reply => reply.url() === url + '/api/personal');
  await page.locator('#desk-room input[data-room-mode="analysis"]:enabled').click();
  assert.equal((await personal).status(), 200);
  const goals = page.locator('#room-goal-dialog[open]');
  assert.equal(await goals.locator('input,select,textarea').count(), 2);
  await goals.locator('#room-goal-cost').fill('25.50');
  await goals.locator('#room-goal-orders').fill('50');
  await goals.getByText(/请先.*连接 GPT/u).waitFor();
  assert.ok(await goals.locator('#room-goal-start').isDisabled());
  await goals.locator('#room-goal-cancel').click();
  explicit.push('/api/personal/get');
  await page.getByRole('button', {name: '个人目标与只读分析'}).click();
  await page.locator('#insight-personal[aria-busy="false"]').waitFor();
  assert.ok(await page.locator('#insight-personal').isVisible());
  assert.deepEqual(explicit, []);
  center.replaceDevices([{...device, tokenHash: createHash('sha256').update(randomUUID()).digest('hex')}], null);
  await page.locator('#live-desk').waitFor({state: 'hidden', timeout: 16000});
  assert.equal(await list.textContent(), '');
  assert.equal(await page.locator('#allocation-list').textContent(), '');
  assert.equal(await page.locator('#room-insights .insight-plot, #speed-plot .speed-slot').count(), 0);
});

test('新的核实回执替换同一请求，刷新后保持筛选、展开和键盘焦点，撤回单户权限只清除对应记录', browserTest, async t => {
  const {url, device, center, confirmAdjustment} = await localDesk(t);
  const page = await openDesk(t, url);
  await page.locator('[data-feed="managed"]').click();
  const entry = page.locator('.activity-item[data-phase="unconfirmed"]');
  await entry.locator('summary').click();
  const id = await entry.getAttribute('data-entry');
  assert.ok(id);
  confirmAdjustment();
  const current = page.locator('.activity-item[data-entry="' + id + '"]');
  await current.locator('details[open]').filter({hasText: '已核实'}).waitFor({timeout: 16000});
  assert.equal(await current.getAttribute('data-phase'), 'verified');
  assert.equal(await page.locator('.activity-item').count(), 2);
  assert.equal(await page.locator('#activity-pending').isVisible(), false);
  assert.equal(await page.locator('.activity-filters [aria-pressed="true"]').innerText(), 'AI 调控');
  assert.ok(await current.locator('summary').evaluate(node => node === document.activeElement));
  assert.match(await current.innerText(), /830012.*核实时间/su);
  await page.locator('[data-feed="all"]').click();
  await page.locator('.activity-item[data-kind="manual"]').waitFor();
  assert.equal(await page.locator('.activity-item').first().getAttribute('data-entry'), id);
  center.replaceDevices([{...device, controlAccountIds: [ids[0]]}], null);
  await page.locator('.activity-item[data-kind="manual"]').waitFor({state: 'detached', timeout: 16000});
  assert.equal(await page.locator('.activity-item').count(), 3);
  assert.ok(await current.isVisible());
});

test('离线演示三栏布局、悬停和键盘读图、筛选、全屏、刷新与换场全程只读', browserTest, async t => {
  const demo = await startOrgbravoDemo();
  t.after(() => demo.close());
  const page = await openDesk(t, demo.url, true);
  assert.equal(await page.locator('#desk-title').evaluate(node => node.matches(':focus-visible')), false);
  const filters = page.locator('.activity-filters');
  const entries = page.locator('.activity-item');
  for (const [name, count] of [['AI 建议', 2], ['AI 调控', 3], ['人工操作', 2], ['全部', 7]]) {
    await filters.getByRole('button', {name, exact: true}).click();
    assert.equal(await entries.count(), count);
  }
  const bars = page.locator('.speed-slot');
  assert.ok(await bars.count() >= 6);
  await bars.first().hover();
  const value = await page.locator('#speed-value').innerText();
  await bars.first().press('End');
  assert.notEqual(await page.locator('#speed-value').innerText(), value);
  assert.equal(await page.locator('.allocation-row progress').count(), 2);
  const heights = await page.locator('#desk-board').evaluate(node =>
    [...node.children].map(item => item.getBoundingClientRect().height));
  assert.equal(new Set(heights).size, 1);
  assert.equal(await page.locator('.desk-reserved').evaluate(node => node.childNodes.length), 0);
  await page.locator('#activity-pending').click();
  assert.equal(await entries.count(), 1);
  await entries.locator('summary').click();
  const request = page.waitForResponse(res => res.url() === demo.url + '/api/state' &&
    res.request().headers()['x-orgbravo-activity'] === roomId, {timeout: 16000});
  await request;
  await page.locator('.activity-item details[open]').waitFor();
  assert.match(await entries.innerText(), /避免重复提交/u);
  await page.locator('#desk-switch').selectOption({index: 1});
  await page.locator('#activity-empty').filter({hasText: /暂无/u}).waitFor();
  assert.equal(await entries.count(), 0);
  assert.equal(await filters.locator('[aria-pressed="true"]').innerText(), '全部');
  await page.locator('#desk-switch').selectOption(roomId);
  await entries.first().waitFor();
  assert.equal(await entries.locator('details[open]').count(), 0);
  await page.locator('#desk-fullscreen').click();
  await page.locator('#desk-fullscreen[aria-pressed="true"]').waitFor();
  await page.locator('#desk-fullscreen').click();
  await page.locator('#desk-fullscreen[aria-pressed="false"]').waitFor();
  for (const width of [1920, 1440, 1280, 1024, 768, 390, 320]) {
    await page.setViewportSize({width, height: 800});
    const layout = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const root = document.documentElement;
      const nodes = [...document.querySelectorAll('.desk-board > *')];
      const [left, middle, right] = nodes.map(node => node.getBoundingClientRect());
      return {scroll: root.scrollWidth - root.clientWidth,
        overflow: nodes.filter(node => node.scrollWidth > node.clientWidth + 1).length,
        columns: middle.width > 0 && left.right < middle.left && middle.right < right.left && left.top === right.top,
        stacked: right.top > left.bottom, blank: middle.width === 0, bottom: left.bottom};
    });
    assert.equal(layout.scroll, 0, String(width));
    assert.equal(layout.overflow, 0);
    assert.equal(layout.columns, width >= 981);
    assert.equal(layout.blank, width < 981);
    assert.equal(layout.stacked, width < 731);
    if (width >= 981) assert.ok(layout.bottom <= 800 && layout.bottom >= 770);
  }
  await page.locator('#desk-jump-activity').click();
  assert.ok((await page.locator('#activity-title').boundingBox()).y < 60);
  await page.locator('#desk-jump-detail').click();
  assert.ok((await page.locator('#detail-title').boundingBox()).y < 130);
  assert.ok(await page.locator('#desk-jump-analysis').isDisabled());
  assert.ok(await page.locator('#analyze').isDisabled());
  assert.ok(await page.locator('#room-goal-dialog').isHidden());
  await page.locator('#desk-return').click();
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await page.locator('#back-overview').click();
  assert.equal(await entries.count(), 0);
});
