import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {releaseVersion} from '../src/orgbravo/version.mjs';

const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright')); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }
const options = {skip: !chromium && '设置 PLAYWRIGHT_PATH 运行隔离浏览器验收', timeout: 50_000};

let browser;
test.before(async () => {
  if (!chromium) return;
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
});
test.after(async () => browser?.close());

const accountIds = demoAccounts.map(row => row.accountId);
const [first, second, third] = accountIds;
const {roomId} = demoAccounts[0].host;
const navigation = (page, name) => page.locator('#workspace-nav').getByRole('button', {name, exact: true});
const subpage = (page, name) => page.locator('#workspace-subnav').getByRole('button', {name, exact: true});
const pageButton = (page, name) => page.locator('#workspace-content').getByRole('button', {name, exact: true});

async function checkCurrent(page, parent, child) {
  assert.deepEqual(await page.locator('#workspace-nav [aria-current="page"]').allTextContents(), [parent]);
  assert.deepEqual(await page.locator('#workspace-subnav [aria-current="page"]').allTextContents(), [child]);
  assert.ok(await subpage(page, child).isEnabled());
}

async function checkRestricted(page) {
  await checkCurrent(page, '值班中心', '服务状态');
  assert.ok(await navigation(page, '主播配置').isHidden());
  assert.ok(await navigation(page, '管理中心').isHidden());
  assert.ok(await subpage(page, '投手与权限').isHidden());
  for (const name of ['待处理', '场次核算', '风险与接管']) assert.ok(await subpage(page, name).isDisabled());
  assert.ok(await page.locator('#workspace-emergency').isHidden());
}

async function openRoom(page) {
  await page.locator(`#room-grid .room-item[data-room-id="${roomId}"] > button.room-card`).click();
  await page.locator(`#desk-room .room-item[data-room-id="${roomId}"] > div.room-card`).waitFor();
  assert.ok(await page.locator('#live-overview').isHidden());
  assert.equal(await page.locator('#desk-switch').inputValue(), roomId);
}

const cost = page => page.locator('#insight-personal').getByLabel('目标实单成本（元/单）');

async function editCost(page, amount) {
  await page.getByRole('button', {name: '个人目标与只读分析'}).click();
  await cost(page).fill(amount);
}

async function post(url, domain, request) {
  const response = await fetch(url + '/api/workspace', {
    method: 'POST', redirect: 'error', headers: {Origin: url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json'},
    body: JSON.stringify({domain, request}), signal: AbortSignal.timeout(5000),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.ok, true);
  return result.data;
}

async function fixture(t, width, offline) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'td-workbench-')));
  const cleanup = [];
  const errors = [], requests = [], assets = [];
  t.after(async () => {
    try {
      for (const service of cleanup.reverse()) await service.close();
    } finally { await rm(dir, {recursive: true, force: true}); }
    assert.deepEqual(errors, []);
    assert.deepEqual(assets.filter(path => /^\/simulation\./u.test(path)), []);
    assert.ok(!requests.some(([, body]) => body.domain === 'simulation'));
  });
  const source = await startDemoSources({now: Date.now, openedAt: Date.now() - 120_000, standalone: true});
  if (offline === 'directory') await source.close();
  else cleanup.push(source);
  const devices = [], tokens = new Map();
  for (const [id, visible, controls] of [['manager', accountIds, accountIds], ['reader', [first], []],
    ['operator', [first, second], [first, second]]]) {
    const token = randomUUID();
    tokens.set(id, token);
    devices.push({id, tokenHash: createHash('sha256').update(token).digest('hex'),
      accountIds: visible, controlAccountIds: controls, expiresAt: Date.now() + 2 * 86_400_000});
  }
  let oceanExpiresAt = null;
  const center = await startCenter({
    collectionAccountIds: accountIds,
    directory: join(dir, 'center'), devices, ocean: source.ocean, orders: source.orders, orderNames: demoAnchorLabels,
    anchorLabels: demoAnchorLabels, adminDeviceIds: ['manager'], maintenanceEnabled: true,
    requireManagedPolicy: true, readOceanExpiry: () => oceanExpiresAt, intervalMs: 3_600_000,
  });
  cleanup.push(center);
  await center.center.tick();
  const {db} = center;
  const verified = db.prepare('SELECT verifiedAt FROM td_maintenance_backup WHERE verifiedAt IS NOT NULL');
  const signal = AbortSignal.timeout(8000);
  while (!verified.get()) await delay(20, null, {signal});

  function alert(code, scope) {
    const id = randomUUID(), at = Date.now();
    db.prepare('INSERT INTO td_maintenance_alert(id,code,scope,at,lastAt) VALUES(?,?,?,?,?)')
      .run(id, code, JSON.stringify(scope), at, at);
    return id;
  }

  const origins = new Set();
  async function client(id) {
    const configured = id !== 'setup', demo = id === 'demo';
    const service = await startClient({directory: join(dir, id), port: 0, demo,
      ...(configured ? {centerUrl: center.url, token: tokens.get(demo ? 'manager' : id)} : {})});
    cleanup.push(service);
    origins.add(service.url);
    return service.url;
  }
  const context = await browser.newContext({viewport: {width, height: 800}, locale: 'zh-CN',
    serviceWorkers: 'block', timezoneId: 'America/Los_Angeles'});
  cleanup.push(context);
  context.setDefaultTimeout(8000);
  await context.route('**/*', async route => {
    const req = route.request();
    const {origin, pathname} = new URL(req.url());
    const headers = await req.allHeaders();
    if (!origins.has(origin) || headers.authorization || headers.cookie) {
      errors.push(pathname);
      return route.abort();
    }
    if (req.method() === 'POST' && (headers.origin !== origin || headers['x-orgbravo'] !== '2.0' ||
        headers['content-type'] !== 'application/json')) errors.push('请求头异常 ' + pathname);
    return route.continue();
  });
  context.on('request', req => {
    const {pathname} = new URL(req.url());
    if (req.method() === 'GET') assets.push(pathname);
    if (req.method() !== 'POST') return;
    requests.push([pathname, req.postDataJSON()]);
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && /content security policy/iu.test(message.text())) errors.push(message.text());
  });
  const calls = () => requests.filter(([path]) => path === '/api/workspace').map(([, data]) => data);
  async function open(url) {
    const lists = Promise.all(['maintenance', 'safety'].map(domain => page.waitForResponse(res =>
      res.url() === url + '/api/workspace' && res.request().postDataJSON().domain === domain &&
      res.request().postDataJSON().request.action === 'list')));
    await page.goto(url);
    await navigation(page, '值班中心').waitFor();
    assert.ok(await page.locator('#workspace-subnav').isHidden());
    assert.deepEqual((await lists).map(res => res.status()), [200, 200]);
    await page.locator('#workspace-identity').getByText(/管理员|手动调控|只读|可申请托管/u).waitFor({state: 'attached'});
    assert.equal(await page.title(), `企业乙 ${releaseVersion} 投放工作台`);
    await page.locator('#live-overview').getByRole('heading', {name: '直播总览'}).waitFor();
    assert.ok(await page.locator('#live-desk').isHidden());
    assert.equal(await page.locator('#room-grid .room-mode-panel').count(), 0);
    assert.equal(await page.locator('[data-page="simulation"], [title*="模拟托管"]').count(), 0);
    assert.doesNotMatch(await page.locator('body').textContent(), /模拟托管/u);
  }
  async function updateExpiry(at) {
    oceanExpiresAt = at;
    await center.center.tick();
  }
  return {page, center, client, open, devices, alert, requests, assets, calls, updateExpiry};
}

async function fits(page, width) {
  await page.setViewportSize({width, height: 800});
  const dimensions = await page.evaluate(() => {
    const nav = document.getElementById('workspace-nav');
    const labels = [...document.querySelectorAll(':is(#workspace-nav, #workspace-subnav, #workspace-audit-nav) button')]
      .filter(item => item.getClientRects().length);
    return {scroll: document.documentElement.scrollWidth, height: nav.offsetHeight,
      cropped: labels.filter(item => item.scrollWidth > item.clientWidth).map(item => item.textContent)};
  });
  assert.ok(dimensions.scroll <= width, JSON.stringify(dimensions));
  assert.ok(dimensions.height <= (width <= 650 ? 90 : 48), JSON.stringify(dimensions));
  assert.deepEqual(dimensions.cropped, []);
}

test('管理员在原工作台按需进入维护页，核对告警、授权与备份，确认一次后回读数据库并保留场次、广告户和输入', options, async t => {
  const {page, center, client, open, alert, calls, assets} = await fixture(t, 1366);
  const id = alert('backup_failed', []);
  const url = await client('manager');
  await open(url);
  await page.locator('#workspace-summary').getByText(/服务告警 1 条待确认/u).waitFor();
  assert.deepEqual(calls().map(row => row.domain + '.' + row.request.action).sort(),
    ['maintenance.list', 'overview.read', 'safety.list']);
  assert.deepEqual(assets.filter(value => /^\/(inbox|safety|maintenance|team|roster|preferences)\./u.test(value)), []);
  await fits(page, 1366);
  const gridTop = await page.locator('#room-grid').evaluate(element => element.getBoundingClientRect().top);
  assert.ok(gridTop < 310, String(gridTop));
  await page.locator('#room-search').fill('春禾');
  await openRoom(page);
  await page.getByRole('tab', {name: '智擎项目'}).click();
  await page.locator('#detail-account').selectOption(second);
  await editCost(page, '66.55');
  await navigation(page, '直播投放').focus();
  await page.keyboard.press('End');
  assert.equal(await navigation(page, '管理中心').evaluate(button => button === document.activeElement), true);
  await page.keyboard.press('Enter');
  await checkCurrent(page, '管理中心', '订单绑定');
  await subpage(page, '订单绑定').press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  assert.ok(await subpage(page, '系统维护').evaluate(button => button === document.activeElement));
  await page.keyboard.press('Enter');
  await checkCurrent(page, '管理中心', '系统维护');
  const content = page.locator('#workspace-content');
  await content.getByText('已通过完整性校验').waitFor();
  await content.getByText('七日内到期').waitFor();
  await content.getByText('浏览器档案', {exact: true}).waitFor();
  await content.getByText('GPT 连接').waitFor();
  await content.getByText('安装与故障排查').click();
  await content.getByText(/导入企业乙设备.command/u).waitFor();
  await pageButton(page, '确认告警').click();
  await pageButton(page, '取消').click();
  const acks = () => calls().filter(input => input.request.action === 'ack');
  assert.equal(acks().length, 0);
  await pageButton(page, '确认告警').click();
  await pageButton(page, '确认知悉').click();
  await content.getByText('已确认告警。').waitFor();
  assert.deepEqual(acks(), [{domain: 'maintenance', request: {action: 'ack', id}}]);
  assert.equal(center.db.prepare('SELECT acknowledgedBy FROM td_maintenance_alert WHERE id=?').get(id).acknowledgedBy, 'manager');
  assert.doesNotMatch(await page.locator('#workspace-summary').innerText(), /服务告警/u);
  await pageButton(page, '重新检查').click();
  await content.getByText('已确认', {exact: true}).waitFor();
  for (const width of [1024, 720, 650, 390, 340, 320]) await fits(page, width);
  await navigation(page, '直播投放').click();
  assert.equal(await content.textContent(), '');
  assert.ok(await page.locator('#live-desk').isVisible());
  assert.equal(await page.locator('#desk-switch').inputValue(), roomId);
  assert.equal(await page.locator('#detail-account').inputValue(), second);
  assert.equal(await cost(page).inputValue(), '66.55');
  assert.equal(await page.locator('#tab-standard').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#desk-room .room-item').getAttribute('data-room-id'), roomId);
  await page.locator('#back-overview').click();
  assert.ok(await page.locator('#live-overview').isVisible());
  assert.equal(await page.locator('#room-search').inputValue(), '春禾');
});

test('只读设备仅查看本人可见的告警与核算，隐藏管理和正式调控入口，断线后保留快照时点', options, async t => {
  const {page, center, client, open, alert, requests, calls} = await fixture(t, 340);
  alert('disk_low', []);
  alert('order_abnormal', [first]);
  alert('collection_stalled', [third]);
  await open(await client('reader'));
  await fits(page, 340);
  assert.ok(await navigation(page, '主播配置').isHidden());
  assert.ok(await navigation(page, '管理中心').isHidden());
  await openRoom(page);
  await fits(page, 340);
  assert.ok(await page.locator('#control-tools').isHidden());
  await page.getByRole('tab', {name: '智擎项目'}).click();
  await page.locator('#detail-data').getByText('预演启停').first().waitFor();
  assert.equal(await page.getByRole('button', {name: /正式启停|正式调幅|修改比例|修改预算|修改出价|托管记录/u}).count(), 0);
  await page.locator('#workspace-notices').click();
  await checkCurrent(page, '值班中心', '服务状态');
  assert.ok(await subpage(page, '投手与权限').isHidden());
  const content = page.locator('#workspace-content');
  await content.getByText('待管理员确认').waitFor();
  assert.match(await content.innerText(), new RegExp(first));
  assert.doesNotMatch(await content.textContent(), new RegExp(third + '|磁盘|备份|内存|确认告警|采集数据超过'));
  await fits(page, 340);
  await subpage(page, '场次核算').click();
  await content.getByRole('heading', {name: '场次核算', exact: true}).waitFor();
  await content.getByText(/仅查看授权范围内的完整场次/u).waitFor();
  assert.ok(calls().some(row => row.domain === 'settlement'));
  assert.ok(!calls().some(row => ['team', 'roster', 'preferences'].includes(row.domain)));
  await navigation(page, '直播投放').click();
  await center.close();
  await page.locator('#connection-label').getByText('中心已断连').waitFor({timeout: 16_000});
  assert.match(await page.locator('#connection-message').innerText(), /当前显示 \d{4}-.+ 的快照/u);
  await navigation(page, '值班中心').click();
  await checkRestricted(page);
  await content.getByText('浏览器档案', {exact: true}).waitFor();
  assert.ok(!requests.some(([path]) => ['/api/operation', '/api/managed'].includes(path)));
});

test('演示与未配置中心均无工作区资源和请求', options, async t => {
  const {page, client, assets, requests} = await fixture(t, 340);
  await page.goto(await client('demo'));
  await page.getByText('演示数据已载入').waitFor();
  assert.ok(await page.locator('#workspace-nav').isHidden());
  await page.goto(await client('setup'));
  await page.getByRole('heading', {name: '首次连接'}).waitFor();
  assert.deepEqual(assets.filter(value => /^\/(workspace|inbox|maintenance|safety|roster|team|preferences)\./u.test(value)), []);
  assert.deepEqual(requests, []);
});

test('仅部分关联户具备托管权限时禁止整场启动，仍可在安全页核对获权广告户', options, async t => {
  const {page, client, open, requests} = await fixture(t, 1280);
  const admin = await client('manager');
  const operator = await client('operator');
  const team = await post(admin, 'team', {action: 'list'});
  const policy = {action: 'save', deviceId: 'operator', name: '合成投手 <b>测试</b>', expiresAt: null,
    viewIds: [first, second], controlIds: [first, second]};
  const state = await post(admin, 'team', {...policy, version: team.version, managedIds: [second]});
  await open(operator);
  assert.equal(await page.locator('#workspace-identity b').count(), 0);
  await openRoom(page);
  await page.locator('#open-managed').click();
  await page.locator('#managed-dialog').getByText('本机暂无托管记录。').waitFor();
  await page.locator('#desk-room').getByText('本场部分关联户缺少托管权限，无法启动整场托管').waitFor();
  assert.equal(await page.locator('#managed-dialog input,#managed-dialog select,#managed-start').count(), 0);
  await page.keyboard.press('Escape');
  const partial = page.locator('#desk-room [data-room-mode="managed"]');
  assert.ok(await partial.isDisabled());
  assert.equal(await page.locator('[data-room-create]').count(), 0);
  await navigation(page, '值班中心').click();
  await subpage(page, '风险与接管').click();
  const safety = page.locator('#workspace-content');
  await safety.getByLabel('在播场次').waitFor();
  await checkCurrent(page, '值班中心', '风险与接管');
  await safety.getByLabel('在播场次').selectOption(roomId);
  await safety.getByLabel('关联广告户').selectOption(second);
  assert.equal(await safety.getByLabel('在播场次').inputValue(), roomId);
  assert.equal(await safety.getByLabel('关联广告户').inputValue(), second);
  await fits(page, 340);
  await navigation(page, '直播投放').click();
  await post(admin, 'team', {...policy, version: state.version, managedIds: []});
  await open(operator);
  await openRoom(page);
  await page.getByText('仅手动调控', {exact: true}).waitFor();
  const room = page.locator('#desk-room [data-room-id="' + roomId + '"]');
  await room.getByText('仅手动调控 · 无托管权限', {exact: true}).waitFor();
  const managed = room.locator('[data-room-mode="managed"]');
  assert.ok(await managed.isDisabled());
  assert.equal(await managed.getAttribute('title'), '仅手动调控 · 无托管权限');
  assert.ok(await page.locator('#open-managed').isHidden());
  assert.ok(await page.locator('#open-history').isVisible());
  assert.deepEqual(requests.filter(([path]) => path === '/api/managed'), [['/api/managed', {action: 'status'}]]);
});

test('工作台按需加载各页面，风险通知和键盘导航均可直达安全页，撤回管理权限清除敏感内容', options, async t => {
  const {page, center, client, open, devices, assets, calls} = await fixture(t, 1320);
  const url = await client('manager');
  await post(url, 'safety', {action: 'takeover', roomId, accountId: second, reason: '合成本机接管'});
  const receipts = controlStore(center.db), requestId = '99550123', owner = 'operations:workbench';
  const at = Date.now(), target = {roomId, accountId: first, edition: 'standard', id: '999105000000000001', enabled: false};
  const identity = {...target, company: 'orgbravo', projectId: target.id};
  receipts.reserve(requestId, 'synthetic', owner, {identity, target, source: 'manual', layers: ['project'],
    before: {enabled: true, projectId: target.id}}, at, at + 60_000);
  assert.ok(receipts.claim(requestId, owner, at));
  assert.ok(receipts.send(requestId, owner, 0, at, at + 10_000));
  await open(url);
  await page.locator('#workspace-summary').getByText(/中心待核 1 笔.*风险提醒 1 条/u).waitFor();
  await page.locator('#workspace-risk').click();
  await checkCurrent(page, '值班中心', '风险与接管');
  const content = page.locator('#workspace-content');
  await content.getByText(/已由人工接管/u).first().waitFor();
  assert.match(await content.innerText(), new RegExp(requestId));
  assert.equal(receipts.get(requestId).state, 'pending');
  await navigation(page, '主播配置').click();
  await content.getByText('暂无已配置的主播。', {exact: true}).waitFor();
  await content.getByText('当前中心仅支持查看主播配置。', {exact: true}).waitFor();
  assert.ok(await content.getByRole('button', {name: '添加主播'}).isHidden());
  await fits(page, 340);
  await fits(page, 1320);
  await navigation(page, '值班中心').click();
  await checkCurrent(page, '值班中心', '待处理');
  await content.locator('.wb-inbox[aria-busy="false"]').waitFor();
  assert.equal(await content.locator('.wb-inbox-status').textContent(), '');
  assert.equal(await content.locator('.wb-ticket[data-kind="safety"]').filter({hasText: requestId}).count(), 1);
  assert.equal(receipts.get(requestId).state, 'pending');
  await fits(page, 340);
  await subpage(page, '待处理').press('ArrowRight');
  await page.keyboard.press('Enter');
  await content.getByText(/已由人工接管/u).first().waitFor();
  await checkCurrent(page, '值班中心', '风险与接管');
  await navigation(page, '管理中心').click();
  for (const [name, text] of [['订单绑定', '新增绑定'], ['投手与权限', '权限审计'], ['操作记录', '订单绑定操作记录'],
    ['系统维护', '服务内存占用']]) {
    if (name !== '订单绑定') await subpage(page, name).click();
    await checkCurrent(page, '管理中心', name);
    await content.getByText(text).first().waitFor();
    await fits(page, 340);
    await fits(page, 1320);
  }
  for (const module of ['preferences', 'inbox', 'safety', 'roster', 'team', 'maintenance']) {
    assert.ok(assets.includes('/' + module + '.js'), module);
    assert.ok(assets.includes('/' + module + '.css'), module);
  }
  center.replaceDevices(devices, null, {adminDeviceIds: [], stopLossAccountIds: []});
  await pageButton(page, '重新检查').click();
  await navigation(page, '管理中心').waitFor({state: 'hidden'});
  await checkCurrent(page, '值班中心', '服务状态');
  assert.ok(await subpage(page, '投手与权限').isHidden());
  assert.ok(await navigation(page, '主播配置').isHidden());
  await content.getByText('浏览器档案', {exact: true}).waitFor();
  assert.doesNotMatch(await content.textContent(), /备份|磁盘|内存|巨量访问凭据|接管原因/u);
  assert.ok(calls().every(row => ['list', 'check', 'read', 'history', 'status', 'get'].includes(row.request.action)));
});

test('巨量访问凭据未获取、过期和换新与设备授权分开展示，按北京时间更新', options, async t => {
  const {page, client, open, updateExpiry} = await fixture(t, 1280);
  await open(await client('manager'));
  await page.locator('#workspace-notices').click();
  await checkCurrent(page, '管理中心', '系统维护');
  const content = page.locator('#workspace-content');
  await content.getByText('尚未获取', {exact: true}).waitFor();
  await updateExpiry(Date.now() - 10_000);
  await pageButton(page, '重新检查').click();
  await content.getByText('已过期，等待换新', {exact: true}).waitFor();
  await content.getByText('七日内到期', {exact: true}).waitFor();
  await page.locator('#workspace-summary').getByText(/巨量访问凭据已过期/u).waitFor();
  const next = Date.now() + 12 * 3_600_000;
  await updateExpiry(next);
  await pageButton(page, '重新检查').click();
  await content.getByText('已换新，当前有效', {exact: true}).waitFor();
  const label = new Date(next + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
  await content.getByText(label, {exact: true}).waitFor();
  assert.doesNotMatch(await page.locator('#workspace-summary').innerText(), /凭据已过期/u);
  assert.equal(await content.getByText('七日内到期', {exact: true}).count(), 1);
});

test('目录失效时已登记管理员仅收到故障提示，普通设备不显示原因，均无业务操作', options, async t => {
  const {page, client, updateExpiry, calls} = await fixture(t, 340, 'directory');
  const manager = await client('manager');
  const reader = await client('reader');
  const summary = page.locator('#workspace-summary'), content = page.locator('#workspace-content');
  await page.goto(manager);
  await summary.getByText(/中心采集异常.*检查采集任务/u).waitFor();
  await page.locator('#workspace-notices').click();
  await content.getByText(/中心采集异常.*网络连接/u).waitFor();
  for (const [expiry, reason] of [[Date.now() + 600_000, /广告户目录未就绪.*核对巨量授权/u],
    [Date.now() - 600_000, /巨量访问凭据已过期.*换新/u]]) {
    await updateExpiry(expiry);
    await pageButton(page, '重新检查').click();
    await summary.getByText(reason).waitFor();
    await content.getByText(reason).waitFor();
    assert.equal(await page.locator('#workspace-identity').textContent(), '授权待核实');
    await checkRestricted(page);
    assert.equal(await page.locator('[data-page="simulation"]').count(), 0);
    assert.ok(await page.locator('#control-tools').isHidden());
    assert.doesNotMatch(await content.textContent(), /manager|磁盘|备份|内存|确认告警|涉及广告户/u);
    await fits(page, 340);
  }
  const overview = page.waitForResponse(res => res.url() === reader + '/api/workspace' &&
    res.request().postDataJSON().domain === 'overview');
  await page.goto(reader);
  assert.equal(Object.hasOwn((await (await overview).json()).data, 'serviceIssue'), false);
  await navigation(page, '值班中心').click();
  await checkRestricted(page);
  await content.getByText('浏览器档案', {exact: true}).waitFor();
  assert.ok(await page.locator('#workspace-alerts').isHidden());
  assert.doesNotMatch(await content.textContent(), /巨量访问凭据|核对巨量授权|中心采集异常|manager|reader/u);
  assert.ok(calls().every(row => row.domain === 'overview' && row.request.action === 'read' ||
    row.domain === 'local' && row.request.action === 'check'));
});

test('后台每分钟复查一次服务及风险，自动提示新告警且不改变经营目标和焦点', {...options, timeout: 88_000}, async t => {
  const {page, client, open, alert, calls} = await fixture(t, 1120);
  await open(await client('manager'));
  await page.locator('#workspace-summary').getByText(/设备授权/u).waitFor();
  await openRoom(page);
  await editCost(page, '21.50');
  const started = performance.now();
  alert('disk_low', []);
  await page.locator('#workspace-summary').getByText(/服务告警 1 条待确认/u).waitFor({timeout: 75_000});
  assert.ok(performance.now() - started > 50_000);
  assert.equal(await cost(page).inputValue(), '21.50');
  assert.ok(await cost(page).evaluate(input => input === document.activeElement));
  assert.deepEqual(calls().map(row => row.domain + '.' + row.request.action).sort(),
    ['maintenance.list', 'maintenance.list', 'overview.read', 'overview.read', 'safety.list', 'safety.list']);
});

test('模块资源加载断线时直播页仍可用，恢复后重读并清除已暂停设备的管理界面', options, async t => {
  const {page, client, open, calls} = await fixture(t, 1152);
  const manager = await client('manager');
  const operator = await client('operator');
  await open(operator);
  await openRoom(page);
  await editCost(page, '52.01');
  await page.context().setOffline(true);
  await page.getByText('中心已断连', {exact: true}).waitFor();
  await navigation(page, '值班中心').click();
  await checkRestricted(page);
  await pageButton(page, '重新加载').waitFor();
  await navigation(page, '直播投放').click();
  assert.ok(await page.locator('#live-desk').isVisible());
  assert.equal(await page.locator('#desk-switch').inputValue(), roomId);
  assert.ok(await page.locator('#insight-personal').getByText(/中心连接或授权目录暂不可用/u).isVisible());
  assert.ok(await cost(page).isHidden());
  assert.equal(await cost(page).inputValue(), '');
  await page.context().setOffline(false);
  await page.getByText('中心已连接', {exact: true}).waitFor();
  await navigation(page, '值班中心').click();
  await subpage(page, '服务状态').click();
  await page.locator('#workspace-content').getByText('投手与设备授权').waitFor();
  const team = await post(manager, 'team', {action: 'list'});
  await post(manager, 'team', {action: 'suspend', deviceId: 'operator', version: team.version});
  await pageButton(page, '重新检查').click();
  await page.locator('#workspace-summary').getByText(/投手权限已暂停/u).waitFor();
  await checkRestricted(page);
  assert.ok(await page.locator('#control-tools').isHidden());
  assert.equal(await page.locator('#room-grid .room-card').count(), 0);
  assert.equal(await page.locator('#desk-room .room-card').count(), 0);
  await navigation(page, '直播投放').click();
  assert.ok(await page.locator('#live-overview').isVisible());
  assert.ok(await page.locator('#live-desk').isHidden());
  assert.ok(calls().every(input => ['read', 'list', 'check'].includes(input.request.action)));
});

test('订单候选同步缺少数据时只提交一次，切页后仅重新读取名册', options, async t => {
  const {page, client, open, calls} = await fixture(t, 1140);
  const url = await client('manager');
  await open(url);
  await navigation(page, '管理中心').click();
  await checkCurrent(page, '管理中心', '订单绑定');
  await page.locator('#workspace-content').getByRole('button', {name: /^订单候选/u}).click();
  const result = page.waitForResponse(response => response.url() === url + '/api/workspace' &&
    response.request().postDataJSON().request.action === 'sync');
  await pageButton(page, '同步订单候选').click();
  assert.equal((await result).status(), 503);
  await page.locator('#workspace-content').getByText(/处理结果待核实.*避免重复提交/u).waitFor();
  await navigation(page, '直播投放').click();
  await navigation(page, '管理中心').click();
  await page.locator('#workspace-content').getByText(/^版本 \d+/u).waitFor();
  assert.deepEqual(calls().filter(row => row.domain === 'roster').map(row => row.request), [
    {action: 'list'}, {action: 'sync'}, {action: 'list'},
  ]);
});
