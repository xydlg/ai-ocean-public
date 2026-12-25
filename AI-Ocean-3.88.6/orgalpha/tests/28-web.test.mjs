import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {startClient} from '../src/orgalpha/client.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {devicePrincipal} from '../src/orgalpha/server-config.mjs';
import {separateSpend, spendIntervals} from '../src/orgalpha/web/desk.js';
import {startCenter} from '../src/orgalpha/server.mjs';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const ids = demoAccounts.map(row => row.accountId);
const roomId = demoAccounts[0].host.roomId;
const mode = (page, value) => page.locator('[data-room-mode="' + value + '"]');
const button = (root, name) => root.getByRole('button', {name, exact: true});

async function fixture(t, adScope) {
  const directory = await mkdtemp(join(import.meta.dirname, '28-web-'));
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  resources.defer(() => rm(directory, {recursive: true, force: true, maxRetries: 4}));
  const tokens = new Map(['admin', 'operator', 'viewer', 'roomAdmin'].map(id => [id, randomBytes(32).toString('base64url')]));
  const devices = [...tokens].map(([id, key]) => ({id, accountIds: ids, controlAccountIds: id === 'operator' ? ids : [],
    expiresAt: Date.now() + 86_400_000, tokenHash: createHash('sha256').update(key).digest('hex')}));
  const openedAt = Math.floor(Date.now() / 1000) * 1000 - 21 * 60_000;
  const sources = await startDemoSources({now: Date.now, openedAt, standalone: true});
  resources.defer(sources.close);
  const center = await startCenter({directory: join(directory, 'center'), devices, collectionAccountIds: ids,
    adminDeviceIds: ['admin', 'roomAdmin'],
    adminManagedGrants: [{deviceId: 'roomAdmin', devicePrincipal: devicePrincipal(devices.find(d => d.id === 'roomAdmin')), accountIds: ids}],
    adScope, ocean: sources.ocean, intervalMs: 3_600_000,
    anchorLabels: demoAnchorLabels, maintenanceEnabled: true});
  resources.defer(center.close);
  await center.center.tick();
  center.center.watch('admin', ids, ids);
  await center.center.tick();
  let browser;
  async function client(id) {
    const local = await startClient({directory: join(directory, id), port: 0, centerUrl: center.url,
      token: tokens.get(id), gptSource: 'local'});
    resources.defer(local.close);
    return local.url;
  }
  async function open(id) {
    const url = await client(id);
    if (!browser) {
      browser = await chromium.launch({channel: 'chrome', headless: true, args: [
        '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      ]});
      resources.defer(() => browser.close());
    }
    const page = await browser.newPage({locale: 'zh-CN', viewport: {width: 1440, height: 930}, serviceWorkers: 'block'});
    page.setDefaultTimeout(6000);
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', req => {
      const {origin, pathname} = new URL(req.url());
      if (origin !== url) errors.push('工作台发出非本机请求');
      if (req.method() === 'POST') {
        const body = req.postDataJSON();
        requests.push({pathname, body});
        if (pathname === '/api/operation' && body.action === 'prepare') return;
        if (['/api/managed', '/api/operation', '/api/personal', '/api/creation'].includes(pathname) &&
            !['history','status','list','get'].includes(body.action)) errors.push(pathname + ' ' + body.action);
      }
    });
    resources.defer(async () => {
      await page.close();
      assert.deepEqual(errors, []);
    });
    await page.goto(url);
    await page.locator('#workspace-nav:visible').waitFor();
    await page.locator('#workspace-identity').getByText(new RegExp(id, 'u')).waitFor();
    return {page, requests};
  }
  return {open, client, center, devices};
}

test('临时企业甲中心按广告户汇总整场广告归因，客户端保留分层权限和本场模式', async t => {
  const {client} = await fixture(t, 'account');
  const url = await client('operator');
  const response = await fetch(url + '/api/state', {headers: {'X-Orgalpha-Detail': ids[0]}});
  const data = await response.json();
  assert.equal(response.status, 200, data.error);
  assert.equal(response.headers.get('X-Orgalpha-Modes'), '1');
  assert.equal(data.company, 'orgalpha');
  assert.deepEqual(data.controlAccountIds.toSorted(), ids);
  const room = data.rooms.find(row => row.roomId === roomId);
  assert.partialDeepStrictEqual(room.orderAnalysis, {source: 'ad', scope: 'room', total: 2, covered: 2});
  assert.ok(room.orderAnalysis.count > 0 && room.orderAnalysis.spendFen > 0);
  assert.equal(room.orderAnalysis.costFen, Math.round(room.orderAnalysis.spendFen / room.orderAnalysis.count));
  assert.ok(data.accounts.find(row => row.accountId === ids[0]).detail.standard.length);
});

async function enterRoom(page) {
  await page.locator('#room-grid [data-room-id="' + roomId + '"] .room-card').click();
  await page.locator('#desk-room .room-card[data-source="ad"][data-scope="room"]').waitFor();
  await page.locator('[data-room-mode="monitor"][aria-pressed="true"]').waitFor();
  const text = await page.locator('#desk-room').innerText();
  assert.match(text, /广告归因付费.*同期消耗.*元\/次/su);
  assert.doesNotMatch(text, /企业乙|元\/单|实单成本|undefined|NaN/u);
}

async function verifyLayout(page, selector) {
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({width, height: 900});
    const overflow = await page.locator(selector).evaluate(node => [document.documentElement, node,
      ...node.querySelectorAll('.room-modes,.room-mode-caption,.detail-tools,.room-goal-inputs,.dialog-actions,.control-field')]
      .filter(item => item.clientWidth && item.scrollWidth > item.clientWidth + 1).map(item => [item.tagName, item.className,
        item.scrollWidth, item.clientWidth]));
    assert.deepEqual(overflow, [], '宽度 ' + width + ' · ' + JSON.stringify(overflow));
  }
}

test('操作员核对整场及单户托管、历史和分析范围，在未连接模型时不可启动', async t => {
  const {open} = await fixture(t, 'account');
  const {page, requests} = await open('operator');
  await enterRoom(page);
  await mode(page, 'managed').click();
  const goals = page.locator('#room-goal-dialog[open]');
  await goals.waitFor();
  assert.match(await goals.innerText(), /整场托管.*广告归因付费成本（元\/次）.*目标广告归因付费次数.*实际消耗/su);
  for (const id of ids.slice(0, 2)) assert.match(await goals.innerText(), new RegExp(id, 'u'));
  await page.locator('#room-goal-cost').fill('35.00');
  await page.locator('#room-goal-orders').fill('100');
  assert.ok(await page.locator('#room-goal-start').isDisabled());
  await verifyLayout(page, '#room-goal-dialog');
  await page.locator('#room-goal-cancel').click();
  await mode(page, 'analysis').click();
  await page.locator('#analysis-frequency').selectOption('once');
  await page.locator('#analysis-account').selectOption(ids[0]);
  assert.equal(await page.locator('#analysis-account').inputValue(), ids[0]);
  assert.ok((await page.locator('#room-goal-context').innerText()).endsWith('仅广告户 ' + ids[0]));
  assert.ok(await page.locator('#room-goal-inputs').isHidden());
  assert.ok(await page.locator('#room-history-options').isHidden());
  await page.locator('#analysis-frequency').selectOption('30');
  assert.ok(await page.locator('#analysis-account').isHidden());
  assert.ok(await page.locator('#room-goal-inputs').isVisible());
  await page.locator('#room-goal-cancel').click();
  await page.locator('#open-managed').click();
  await page.locator('#managed-sessions').getByText('本机暂无托管记录。').waitFor();
  await page.locator('[data-close="managed-dialog"]').click();
  await page.locator('#open-history').click();
  await page.locator('#history-account').selectOption(ids[1]);
  await page.locator('#history-refresh:enabled').waitFor();
  await page.locator('[data-close="history-dialog"]').click();
  await page.locator('#tab-standard').click();
  await page.locator('#detail-account').selectOption(ids[0]);
  const operation = page.getByRole('button', {name: /正式启停 演示智擎项目·直播推广/u});
  await operation.click();
  await page.locator('#operation-pause').check();
  assert.ok(await page.locator('#operation-prepare').isEnabled());
  assert.ok(await page.locator('#operation-confirm').isHidden());
  await page.locator('#operation-manage').click();
  assert.match(await goals.innerText(), /单户托管.*智擎项目.*开启 → (?:关闭|暂停).*最多操作一次/su);
  assert.ok(!(await goals.innerText()).includes(ids[1]));
  await page.locator('#operation-duration').fill('121');
  assert.match(await page.locator('#room-goal-message').innerText(), /1 至 120/u);
  assert.ok(await page.locator('#room-goal-start').isDisabled());
  await page.locator('#room-goal-cancel').click();
  await verifyLayout(page, '#live-desk');
  assert.ok(requests.some(row => row.pathname === '/api/operation' && row.body.action === 'history' && row.body.accountId === ids[1]));
  assert.ok(requests.some(row => row.pathname === '/api/managed' && row.body.action === 'status'));
  assert.ok(requests.every(row => !['/api/analyze', '/api/gpt/login'].includes(row.pathname)));
});

async function navigate(page, name) {
  await page.locator('[data-page="' + name + '"]').click();
}

test('只读投手只能预演，不能调控、启动托管、修改团队权限或企业核算设置', async t => {
  const {open} = await fixture(t, 'account');
  const {page, requests} = await open('viewer');
  await enterRoom(page);
  assert.ok(await mode(page, 'analysis').isEnabled());
  assert.ok(await mode(page, 'managed').isDisabled());
  assert.ok(await page.locator('#control-tools').isHidden());
  await page.locator('#tab-standard').click();
  await page.locator('#detail-account').selectOption(ids[0]);
  const detail = page.locator('#detail-data');
  await detail.locator('[aria-label^="预演启停"]').first().click();
  await page.locator('#preview-target [value=false]').check();
  await page.locator('#preview-submit').click();
  await page.locator('#preview-result').getByText('未执行').waitFor();
  await page.locator('[data-close="preview-dialog"]').click();
  assert.doesNotMatch(await detail.innerText(), /正式启停|修改预算|修改出价|修改比例/u);
  await navigate(page, 'management');
  await page.locator('#order-access').getByText(/仅可查看/u).waitFor();
  assert.ok(await page.locator('#order-save').isHidden());
  assert.ok(await page.locator('[data-page=team]').isHidden());
  assert.ok(requests.every(row => !['/api/operation', '/api/managed'].includes(row.pathname)));
  assert.deepEqual(requests.filter(row => row.pathname === '/api/control').map(row => row.body.action), ['preview']);
});

test('管理员按查看、调控、托管分层收回权限，风险核查和交接入口保留', async t => {
  const {open, center} = await fixture(t, 'account');
  const {page, requests} = await open('admin');
  await navigate(page, 'management');
  await page.locator('#order-fields:enabled').waitFor();
  await page.locator('[name=mode][value=ad]').check();
  await page.locator('#order-cost').fill('38.76');
  await page.locator('#order-count').fill('123');
  await page.locator('#order-save').click();
  await page.locator('#order-message').getByText(/已保存/u).waitFor();
  await navigate(page, 'team');
  const root = page.locator('#workspace-content');
  const op = root.locator('tbody tr').filter({hasText: 'operator'});
  await button(op, '分配权限').click();
  const check = name => root.getByRole('checkbox', {name: name + ' ' + ids[0], exact: true});
  assert.ok(await check('查看').isDisabled());
  assert.ok(await check('调控').isDisabled());
  await check('托管').uncheck();
  await check('调控').uncheck();
  assert.ok(await check('查看').isEnabled());
  assert.ok(await check('托管').isDisabled());
  await button(root, '预检权限').click();
  const confirm = button(root, '确认保存权限');
  await confirm.waitFor();
  assert.ok(await confirm.isDisabled());
  assert.match(await root.innerText(), /缺少调控.*缺少托管/su);
  await root.getByRole('checkbox').check();
  await confirm.click();
  await root.getByText('保存权限已完成。').waitFor();
  const policy = JSON.parse(center.db.prepare('SELECT policy FROM td_team_operator WHERE deviceId=?').get('operator').policy);
  assert.deepEqual(policy.viewIds, ids);
  assert.deepEqual(policy.controlIds, ids.slice(1));
  assert.deepEqual(policy.managedIds, ids.slice(1));
  await button(op, '整班交接').click();
  await root.getByRole('combobox', {name: '接收投手'}).selectOption('viewer');
  assert.match(await root.innerText(), /接收.*调控/u);
  assert.equal(await button(root, '预览交接').count(), 0);
  await navigate(page, 'duty');
  await navigate(page, 'safety');
  await button(root, '紧急停止').click();
  await root.locator('[name=reason]').fill('临时数据下核对管理范围');
  await button(root, '核对提交内容').click();
  assert.ok(await button(root, '确认紧急停止').isDisabled());
  await button(root, '取消操作').click();
  await verifyLayout(page, '#workspace-content');
  const member = await open('operator');
  await enterRoom(member.page);
  assert.ok(await mode(member.page, 'managed').isDisabled());
  assert.match(await member.page.locator('#desk-room').innerText(), /部分关联户缺少托管权限/u);
  await member.page.locator('#tab-standard').click();
  const selected = member.page.locator('#detail-account');
  await selected.selectOption(ids[0]);
  await member.page.locator('#detail-data [aria-label^="预演启停"]').first().waitFor();
  assert.equal(await member.page.locator('#detail-data [aria-label^="正式启停"]').count(), 0);
  await selected.selectOption(ids[1]);
  await member.page.locator('#detail-data [aria-label^="正式启停"]').first().waitFor();
  await navigate(member.page, 'duty');
  await navigate(member.page, 'safety');
  await button(member.page, '设置风险上限').click();
  assert.match(await member.page.locator('#workspace-content').innerText(), /广告归因付费成本上限.*无新增归因付费/su);
  assert.ok(requests.filter(row => row.body.domain === 'safety').every(row => row.body.request.action === 'list'));
});

test('整场汇总只计一次，同额的真实分户数据按户累计', () => {
  const now = Date.now(), pair = ids.slice(0, 2);
  const spendByAccount = pair.map(accountId => ({accountId, fen: 3521, at: now}));
  const room = {company: 'orgalpha', roomId, anchorId: '12345678', awemeId: 'test_room', status: 'LIVING',
    startedAt: now - 120_000, observedAt: now, endedAt: null, adEligible: true, partial: false, accountIds: pair,
    spendByAccount, sessionSpendFen: 7042, adSamples: spendByAccount.map(row => ({...row, paid: 1})),
    trend: [{at: now - 60_000, partial: false, sessionSpendFen: 6400}, {at: now, partial: false, sessionSpendFen: 7042}]};
  const shared = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room'}, now);
  const separate = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account'}, now);
  assert.partialDeepStrictEqual(shared, {source: 'ad', count: 1, spendFen: 3521, costFen: 3521});
  assert.partialDeepStrictEqual(separate, {source: 'ad', count: 2, spendFen: 7042, costFen: 3521});
  assert.equal(separateSpend({...room, orderAnalysis: shared}), false);
  assert.deepEqual(spendIntervals({...room, orderAnalysis: shared}), []);
  assert.equal(separateSpend({...room, orderAnalysis: separate}), true);
  assert.equal(spendIntervals({...room, orderAnalysis: separate})[0].fen, 642);
});

test('管理员专属托管授权仅开放整场，历史辅助需明确同意，切换范围后撤回', async t => {
  const {open} = await fixture(t, 'account');
  const {page} = await open('roomAdmin');
  await enterRoom(page);
  await mode(page, 'managed').click();
  await page.locator('#room-goal-dialog[open]').waitFor();
  assert.doesNotMatch(await page.locator('#room-goal-impact').innerText(), /新建/u);
  const history = page.locator('#analysis-history'), cross = page.locator('#analysis-cross-account');
  assert.ok(await history.isVisible());
  assert.ok(!await history.isChecked() && await cross.isDisabled());
  await history.check();
  await cross.check();
  await history.uncheck();
  assert.ok(!await cross.isChecked() && await cross.isDisabled());
  await history.check();
  await page.locator('#room-goal-cancel').click();
  await mode(page, 'analysis').click();
  assert.ok(!await history.isChecked());
  await history.check();
  await cross.check();
  await page.locator('#analysis-frequency').selectOption('once');
  assert.ok(!await history.isChecked() && !await cross.isChecked());
  await history.check();
  await page.locator('#analysis-account').selectOption(ids[0]);
  assert.ok(await history.isHidden() && !await history.isChecked() && await cross.isDisabled());
  await page.locator('#room-goal-cancel').click();
  await page.locator('#tab-standard').click();
  await page.locator('#detail-account').selectOption(ids[0]);
  await page.locator('#managed-only:visible').waitFor();
  const detail = page.locator('#detail-data');
  await detail.locator('[aria-label^="预演启停"]').first().waitFor();
  assert.doesNotMatch(await detail.innerText(), /正式启停|修改预算|修改出价|修改比例/u);
});

test('新建记录按户及版本读取，未配置写入服务的临时中心拒绝手动调控预检', async t => {
  const {open, center} = await fixture(t, 'account');
  const {page, requests} = await open('operator');
  await enterRoom(page);
  await page.locator('[data-room-creation-history]').click();
  const ledger = page.locator('#creation-dialog');
  await ledger.waitFor();
  assert.match(await ledger.innerText(), /只读.*广告归因付费.*同期消耗/su);
  await page.locator('#creation-account').selectOption(ids[1]);
  await page.locator('#creation-history').getByText(/暂无新建记录/u).waitFor();
  await page.locator('#creation-edition').selectOption('marketing');
  await page.locator('#creation-history').getByText(/暂无新建记录/u).waitFor();
  await button(ledger, '关闭').click();
  assert.ok(requests.some(r => r.pathname === '/api/creation' && r.body.action === 'list' &&
    r.body.accountId === ids[1] && r.body.edition === 'marketing'));
  await page.locator('#tab-standard').click();
  await page.locator('#detail-account').selectOption(ids[0]);
  const detail = page.locator('#detail-data');
  await detail.locator('[aria-label^="正式启停"]').first().waitFor();
  await detail.locator('[aria-label^="修改出价 演示智擎项目"]').click();
  const amount = page.locator('#operation-amount'), prepare = page.locator('#operation-prepare');
  await amount.fill('39.123');
  assert.ok(await prepare.isDisabled());
  await amount.fill('38.00');
  assert.match(await page.locator('#operation-message').innerText(), /原值相同/u);
  await amount.fill('39.12');
  assert.ok(await prepare.isDisabled());
  assert.match(await page.locator('#operation-message').innerText(), /任务.*提价/u);
  assert.ok(await page.locator('#operation-manage').isDisabled());
  assert.match(await page.locator('#operation-manage').getAttribute('title'), /单户托管仅支持暂停或下调/u);
  await amount.fill('37.99');
  assert.ok(await prepare.isEnabled());
  assert.ok(await page.locator('#operation-manage').isEnabled());
  await page.locator('[data-close="operation-dialog"]').click();
  await page.locator('#tab-marketing').click();
  await detail.locator('[aria-label^="正式启停 演示标准版单元"]').click();
  await page.locator('#operation-pause').check();
  const waiting = page.waitForResponse(res => res.url().endsWith('/api/operation') &&
    res.request().postDataJSON()?.action === 'prepare');
  await prepare.click();
  const response = await waiting;
  assert.equal(response.status(), 503, await response.text());
  await page.locator('#operation-message[data-tone="bad"]').waitFor();
  assert.ok(await page.locator('#operation-confirm').isHidden());
  assert.deepEqual(requests.filter(r => r.pathname === '/api/operation' && r.body.action !== 'history')
    .map(r => r.body.action), ['prepare']);
  assert.equal(center.db.prepare('SELECT count(*) AS total FROM td_control_receipt').get().total, 0);
});

test('中心收回单户查看权限后，已打开的托管窗口清除原有授权范围', async t => {
  const {open, center, devices} = await fixture(t, 'account');
  const {page} = await open('operator');
  await enterRoom(page);
  await mode(page, 'managed').click();
  const dialog = page.locator('#room-goal-dialog');
  await dialog.waitFor();
  assert.ok((await dialog.innerText()).includes(ids[0]));
  center.replaceDevices(devices.map(d => d.id !== 'operator' ? d :
    {...d, accountIds: ids.slice(1), controlAccountIds: ids.slice(1)}));
  await dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await page.locator('#room-goal-context').textContent(), '');
  assert.equal(await page.locator('#analysis-account option').count(), 0);
  assert.ok(!await page.locator('#analysis-history').isChecked());
  assert.ok(!(await page.locator('body').innerText()).includes(ids[0]));
});

test('多户归因方式未核实时，保留仅本次明细分析，禁止整场托管和历史引用', async t => {
  const {open} = await fixture(t, 'unknown');
  const {page} = await open('operator');
  await page.locator('#room-grid [data-room-id="' + roomId + '"] .room-card').click();
  await page.locator('[data-room-mode="monitor"][aria-pressed="true"]').waitFor();
  assert.ok(await mode(page, 'managed').isDisabled());
  await mode(page, 'analysis').click();
  await page.locator('#room-goal-dialog[open]').waitFor();
  assert.ok(await page.locator('#analysis-frequency').isHidden());
  assert.equal(await page.locator('#analysis-frequency').inputValue(), 'once');
  assert.ok(await page.locator('#room-history-options').isHidden());
  assert.ok(await page.locator('#room-goal-inputs').isHidden());
  assert.match(await page.locator('#room-goal-schedule').innerText(), /不判断整场付费成本/u);
});
