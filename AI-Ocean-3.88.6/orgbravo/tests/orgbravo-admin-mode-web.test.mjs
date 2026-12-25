import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {devicePrincipal} from '../src/orgbravo/server-config.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';
import {startCreationDevice} from './orgbravo-creation-client-fixture.test.mjs';
import {options} from './orgbravo-directory-web-fixture.mjs';

const [first, selected, ended] = demoAccounts;
const {accountId, host: {roomId}} = selected;
const accountIds = demoAccounts.map(row => row.accountId);
const deviceId = 'offline-admin';
const role = '管理员 · 仅限按场托管';
const target = {edition: 'standard', id: '999105000000000002', enable: false, pause: true};
const taskId = '999109000000000002';
const model = 'local-analysis';
const linked = [first.accountId, accountId];
const grant = {action: 'start', roomId, accountIds: linked, model, targetCostFen: 5001, targetOrders: 100};
const readOnly = new Set(['overview.read', 'safety.list', 'maintenance.list', 'local.check', 'team.list', 'roster.list',
  '/api/modes.list', '/api/managed.status', '/api/creation.list', '/api/personal.get', '/api/decisions']);
const card = (page, id) => page.locator('#desk-room .room-item[data-room-id="' + id + '"]');
const mode = (page, name) => card(page, roomId).locator('[data-room-mode="' + name + '"]');
const button = (area, name) => area.getByRole('button', {name, exact: true});
const pressed = (page, name) => card(page, roomId).locator('[data-room-mode="' + name + '"][aria-pressed="true"]').waitFor();

async function enter(page, status) {
  const entry = page.locator('#room-grid .room-item[data-room-id="' + roomId + '"] > button.room-card');
  await entry.locator('.room-entry').getByText(status, {exact: true}).waitFor();
  await entry.click();
  await card(page, roomId).waitFor();
  assert.equal(await page.locator('#desk-switch').inputValue(), roomId);
}

function operation(request) {
  const path = new URL(request.url()).pathname;
  const body = request.postDataJSON();
  if (path === '/api/workspace') return body.domain + '.' + body.request.action;
  return body.action ? path + '.' + body.action : path;
}

async function submit(control, expected) {
  const [reply] = await Promise.all([
    control.page().waitForResponse(res => res.request().method() === 'POST' && operation(res.request()) === expected),
    control.click(),
  ]);
  const body = await reply.json();
  assert.equal(reply.status(), 200, body.error);
  assert.equal(body.ok, true);
  return body;
}

async function open(t) {
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const directory = await mkdtemp(join(tmpdir(), 'td-admin-mode-'));
  const token = randomUUID(), tokenHash = createHash('sha256').update(token).digest('hex');
  const devices = [{id: deviceId, tokenHash, accountIds, controlAccountIds: [], expiresAt: Date.now() + 864_000_000}];
  const principal = devicePrincipal(devices[0]);
  const access = {adminDeviceIds: [deviceId], stopLossAccountIds: [],
    adminManagedGrants: [{deviceId, devicePrincipal: principal, accountIds}]};
  const errors = [], writes = [];
  let source, center, browser;
  t.after(async () => {
    for (const service of [browser, center, source]) {
      try { await service?.close(); }
      catch (error) { errors.push(error); }
    }
    await rm(directory, {recursive: true, force: true, maxRetries: 3});
    assert.deepEqual(errors, []);
  });
  source = await startDemoSources({now: Date.now, openedAt: Date.now() - 240_000, standalone: true});
  const write = createLoopbackWriter({appId: orgbravoAppId, port: 1, socketPath: join(directory, 'disabled.sock'), now: Date.now});
  center = await startCenter({directory, devices, write, ...access, collectionAccountIds: accountIds, requireManagedPolicy: true,
    maintenanceEnabled: true, ocean: source.ocean, orders: source.orders, anchorLabels: demoAnchorLabels,
    orderNames: demoAnchorLabels, intervalMs: 3_600_000});
  await center.center.tick();
  const device = await startCreationDevice(t, {centerUrl: center.url, token, now: Date.now, model});
  device.pauseDecision();
  browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, serviceWorkers: 'block'});
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (!request.url().startsWith(device.client.url + '/')) errors.push('出现非本机工作台请求');
    if (request.method() === 'GET') return;
    if (request.method() !== 'POST' || request.headers()['x-orgbravo'] !== '2.0') errors.push('工作台请求协议错误');
    const key = operation(request);
    if (!readOnly.has(key)) writes.push([key, request.postDataJSON()]);
  });
  const [state, overview] = await Promise.all([
    page.waitForResponse(device.client.url + '/api/state'),
    page.waitForResponse(res => res.request().method() === 'POST' && operation(res.request()) === 'overview.read'),
    page.goto(device.client.url),
  ]);
  const snapshot = await state.json();
  assert.equal(snapshot.health.managedOnly, true);
  assert.equal(snapshot.health.safetyEnabled, true);
  assert.deepEqual(snapshot.controlAccountIds.toSorted(), accountIds);
  const {data} = await overview.json();
  assert.equal(data.admin, true);
  assert.equal(data.operator.requiresPolicy, true);
  assert.deepEqual(data.operator.controlIds.toSorted(), accountIds);
  assert.deepEqual(data.operator.managedIds.toSorted(), accountIds);
  await page.locator('#workspace-identity').getByText(role).waitFor();
  await enter(page, '监控');
  await page.locator('#gpt-status').getByText('已连接', {exact: true}).waitFor();
  await pressed(page, 'monitor');
  const leases = () => center.db.prepare('SELECT * FROM td_safety_room_lease ORDER BY rowid').all();
  const approvals = () => center.db.prepare("SELECT accountId, evidence FROM td_safety_event WHERE action='startRoom' ORDER BY seq").all();
  const authorize = enabled => center.replaceDevices(devices, write, enabled ? access : {...access, adminManagedGrants: []});
  function noAdvertising() {
    assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
    assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_safety_grant').get().n, 0);
    assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
  }
  return {page, writes, device, principal, leases, approvals, authorize, noAdvertising};
}

async function goals(page) {
  await mode(page, 'managed').click();
  const panel = page.locator('#room-goal-dialog[open]');
  const scope = await panel.locator('#room-goal-context').innerText();
  assert.ok(scope.includes(roomId) && scope.includes('全部 2 个关联户'), scope);
  assert.deepEqual(await panel.locator('input,select,textarea').evaluateAll(nodes => nodes.map(node => node.id)),
    ['room-goal-cost', 'room-goal-orders']);
  assert.ok(await panel.locator('#room-goal-start').isDisabled());
  return panel;
}

test('按场托管管理员保留管理与只读复核入口，风险设置不会开启托管、手工调控、新建或独立止损', options, async t => {
  const {page, device, writes, leases, noAdvertising} = await open(t);
  const content = page.locator('#workspace-content');
  await page.locator('#workspace-nav [data-page="management"]').click();
  await page.locator('#workspace-subnav [data-page="team"]').click();
  const admin = content.getByRole('row').filter({hasText: deviceId});
  await admin.getByText(role).waitFor();
  assert.equal(await admin.locator('summary').innerText(), '3 / 0 / 3 户');
  assert.ok((await admin.innerText()).includes('查看 3 户，按场托管 3 户'));
  assert.equal(await admin.getByRole('button').count(), 0);
  await page.locator('#workspace-subnav [data-page="maintenance"]').click();
  await content.getByText(/手动调控 0 户.*按场托管 3 户/u).waitFor();
  await page.locator('[data-page="live"]').click();
  await page.locator('#control-tools #managed-only').getByText(role).waitFor();
  assert.ok(await page.locator('#open-managed').isVisible());
  assert.ok(await page.locator('#open-history').isEnabled());
  await page.locator('#desk-switch').selectOption(ended.host.roomId);
  assert.ok(await card(page, ended.host.roomId).locator('[data-room-mode="managed"]').isDisabled());
  assert.equal(await page.locator('[data-room-create]').count(), 0);
  await page.locator('#desk-switch').selectOption(roomId);
  await pressed(page, 'monitor');
  assert.equal(await page.locator('[data-room-create]').count(), 0);
  const details = page.locator('#detail-data');
  assert.equal(await details.getByText('按场托管', {exact: true}).count(), 2);
  await details.getByRole('button', {name: selected.name}).click();
  assert.equal(await page.locator('#detail-account').inputValue(), accountId);
  assert.equal(await page.locator('#tab-tasks').count(), 0);
  for (const [tab, id] of [['standard', target.id], ['marketing', '999107000000000002']]) {
    await page.locator('#tab-' + tab).click();
    await details.getByText(id, {exact: true}).waitFor();
    if (tab === 'standard') {
      await details.locator('[data-project-tasks="' + target.id + '"] [data-task-id="' + taskId + '"]').waitFor();
    }
    assert.match(await page.locator('#control-access').innerText(), /按场托管/u);
    assert.equal(await details.getByRole('button', {name: /正式启停|修改比例/u}).count(), 0);
  }
  const history = await submit(card(page, roomId).locator('[data-room-creation-history]'), '/api/creation.list');
  assert.deepEqual(history.templates, []);
  const dialog = page.getByRole('dialog', {name: '新建记录'});
  await dialog.getByText(/管理员.*只读复核/u).waitFor();
  assert.equal(await dialog.locator('#creation-fields,#creation-consent,#creation-preview:visible,#creation-start:visible').count(), 0);
  await button(dialog, '关闭').click();
  const panel = await goals(page);
  await panel.locator('#room-goal-cancel').click();
  await page.locator('#workspace-nav [data-page="duty"]').click();
  await page.locator('#workspace-subnav [data-page="safety"]').click();
  await content.getByLabel('在播场次').selectOption(roomId);
  await content.getByLabel('关联广告户').selectOption(accountId);
  await button(content, '设置风险上限').click();
  const limits = {roomLimitFen: '5000', accountLimitFen: '2500', maxCostFen: '200', noOrderMinutes: '10', durationMinutes: '60'};
  for (const [key, value] of Object.entries(limits)) await content.locator('input[name="' + key + '"]').fill(value);
  await button(content, '核对提交内容').click();
  const confirm = button(content, '确认设置风险上限');
  assert.ok(await confirm.isDisabled());
  await content.getByRole('checkbox', {name: /我已逐项核对/u}).check();
  assert.deepEqual(writes, []);
  const {data} = await submit(confirm, 'safety.configure');
  assert.equal(data.permissions.stopLossEnabled, false);
  await content.getByText(/已保存风险设置/u).waitFor();
  await content.getByText(/本机不能授权自动止损/u).waitFor();
  assert.equal(await button(content, '授权止损').count(), 0);
  await page.locator('[data-page="live"]').click();
  await goals(page);
  assert.equal(await panel.locator('input[type="checkbox"]').count(), 0);
  await panel.locator('#room-goal-cancel').click();
  assert.deepEqual(writes, [['safety.configure', {domain: 'safety', request: {action: 'configure', roomId, accountId,
    roomLimitFen: 500000, accountLimitFen: 250000, maxCostFen: 20000, noOrderMinutes: 10, durationMinutes: 60}}]]);
  assert.deepEqual(leases(), []);
  assert.deepEqual(device.inputs, []);
  noAdvertising();
});

async function start({page, device, principal, leases, approvals, writes}, index) {
  const panel = await goals(page);
  const launch = panel.locator('#room-goal-start');
  await panel.locator('#room-goal-cost').fill('50.01');
  assert.ok(await launch.isDisabled());
  await panel.locator('#room-goal-orders').fill('100');
  assert.ok(await launch.isEnabled());
  assert.equal(writes.filter(([key]) => key === '/api/managed.start').length, index);
  assert.equal(device.inputs.length, index);
  assert.deepEqual(leases(), []);
  const result = await submit(launch, '/api/managed.start');
  assert.deepEqual(writes.at(-1), ['/api/managed.start', grant]);
  assert.deepEqual(result.sessions.map(row => [row.roomId, row.accountIds, row.state, row.actions, row.expiresAt]),
    [[roomId, linked, 'running', 0, null]]);
  const input = await device.waitForDecision(index + 1);
  assert.equal(input.目标实单成本分, grant.targetCostFen);
  assert.equal(input.目标订单量, grant.targetOrders);
  assert.equal(input.广告户.length, linked.length);
  for (const account of input.广告户) {
    assert.ok(account.当日广告.some(ad => ad.类型 === '智擎项目' && ad.允许操作.includes('pause')));
    assert.ok(account.当日广告.some(ad => ad.类型 === '标准版单元'));
  }
  assert.deepEqual(input.已授权模板, []);
  const live = leases();
  assert.equal(live.length, 1);
  const [row] = live;
  assert.equal(row.deviceId, principal);
  assert.equal(row.roomId, roomId);
  assert.deepEqual(JSON.parse(row.sample).identity.ids, linked);
  assert.equal(row.targetCostFen, grant.targetCostFen);
  assert.equal(row.targetOrders, grant.targetOrders);
  assert.ok(row.leaseUntil > Date.now());
  assert.deepEqual(approvals().filter(item => JSON.parse(item.evidence).leaseId === row.leaseId).map(item => item.accountId), linked);
  await panel.waitFor({state: 'hidden'});
  await pressed(page, 'managed');
  const {runId} = result.sessions[0];
  assert.match(runId, /^[1-9]\d{0,31}$/u);
  assert.notEqual(runId, row.leaseId);
  return {leaseId: row.leaseId, runId};
}

test('两项目标确认即登记整场托管，退回监控及中心撤权分别释放，恢复权限不自动重启', options, async t => {
  const fixture = await open(t);
  const {page, device, leases, authorize, writes, noAdvertising} = fixture;
  const firstRun = await start(fixture, 0);
  await page.reload();
  await enter(page, '托管中');
  await pressed(page, 'managed');
  await mode(page, 'monitor').click();
  assert.ok((await page.locator('#room-stop-context').innerText()).includes(roomId));
  const stopped = await submit(page.locator('#room-stop-confirm'), '/api/modes.stop');
  assert.deepEqual(stopped.rooms, []);
  await pressed(page, 'monitor');
  assert.deepEqual(leases(), []);
  const nextRun = await start(fixture, 1);
  assert.notEqual(nextRun.leaseId, firstRun.leaseId);
  assert.notEqual(nextRun.runId, firstRun.runId);
  authorize(false);
  await t.waitFor(() => assert.deepEqual(leases(), []), {timeout: 5000});
  await page.locator('#tab-standard').click();
  await pressed(page, 'monitor');
  await page.locator('#workspace-nav [data-page="management"]:enabled').waitFor();
  assert.equal(await page.locator('#workspace-identity').innerText(), deviceId + ' · 管理员');
  assert.ok(await mode(page, 'managed').isDisabled());
  assert.ok(await page.locator('#open-managed').isHidden());
  await page.locator('#workspace-nav [data-page="management"]').click();
  await page.locator('#workspace-subnav [data-page="team"]:enabled').waitFor();
  await page.locator('#workspace-nav [data-page="live"]').click();
  authorize(true);
  await page.locator('#tab-accounts').click();
  await page.locator('#workspace-identity').getByText(role).waitFor();
  await pressed(page, 'monitor');
  await card(page, roomId).locator('[data-room-mode="managed"]:enabled').waitFor();
  assert.deepEqual(writes, [['/api/managed.start', grant], ['/api/modes.stop', {action: 'stop', roomId, runId: firstRun.runId}],
    ['/api/managed.start', grant]]);
  assert.equal(device.inputs.length, 2);
  assert.deepEqual(leases(), []);
  assert.equal(fixture.approvals().length, 4);
  noAdvertising();
});
