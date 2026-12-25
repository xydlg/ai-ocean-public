import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {centerConnection, deviceScope} from '../src/orgbravo/client-config.mjs';
import {openCreationStore} from '../src/orgbravo/creation-client-store.mjs';
import {startCreationCenter} from './orgbravo-creation-center-fixture.test.mjs';
import {startCreationDevice} from './orgbravo-creation-client-fixture.test.mjs';

const offline = process.env.PLAYWRIGHT_PATH && process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '请用项目离线沙箱及 Playwright 验收新建记录界面', timeout: 45_000};
let browser;

test.before(async () => {
  if (!offline) return;
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
});
test.after(async () => browser?.close());

async function visit(t, device, width, roomId) {
  const errors = [], requests = [];
  const page = await browser.newPage({viewport: {width, height: 780}, serviceWorkers: 'block', timezoneId: 'America/Chicago'});
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(7500);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', item => { if (/content security policy/iu.test(item.text())) errors.push(item.text()); });
  page.on('request', request => {
    if (!request.url().startsWith(device.client.url + '/')) errors.push('存在非本机请求');
    if (!request.url().endsWith('/api/creation')) return;
    if (request.method() !== 'POST' || request.headers()['x-orgbravo'] !== '2.0') errors.push('请求来源或版本错误');
    const body = request.postDataJSON();
    requests.push(body);
    if (!['list', 'status', 'review'].includes(body.action)) errors.push('新建记录越权 ' + body.action);
  });
  const dialog = page.locator('#creation-dialog');
  const control = key => dialog.locator('#creation-' + key);
  const loaded = page.waitForResponse(device.client.url + '/creation.js');
  await page.goto(device.client.url);
  await page.locator('#room-grid .room-item[data-room-id="' + roomId + '"] > button.room-card').click();
  const asset = await loaded;
  assert.equal(asset.status(), 200);
  assert.equal(await asset.finished(), null);
  await page.locator('#desk-room .room-item[data-room-id="' + roomId + '"]').waitFor();
  assert.equal(await page.locator('[data-room-create]').count(), 0);
  return {page, requests, control, dialog};
}

async function open(t, settings, width) {
  const center = await startCreationCenter(t, {at: Date.now(), realTime: true, ...settings});
  const device = await startCreationDevice(t, {centerUrl: center.url, token: center.token, now: center.now});
  const {accountId, roomId, template} = center;
  const {page, requests, control, dialog} = await visit(t, device, width, roomId);
  const scope = {roomId, accountId, edition: 'standard'};
  async function enter() {
    const trigger = page.locator('#desk-room [data-room-creation-history="' + roomId + '"]:enabled');
    await trigger.waitFor();
    await trigger.click();
    await control('reload').waitFor();
    await dialog.locator('#creation-reload:enabled').waitFor();
    assert.ok((await control('room').innerText()).includes(roomId));
    assert.equal(await control('account').inputValue(), accountId);
  }
  const request = {action: 'preview', ...scope, model: device.model, targetOrders: 200, targetCostFen: 8015,
    templateId: template.templateId, fingerprint: template.fingerprint};
  const preview = async () => (await device.post(request)).preview.requestId;
  const begin = requestId => ({action: 'start', ...scope, requestId, confirm: true});
  async function legacyJob(expected) {
    const requestId = await preview();
    assert.equal((await device.post(begin(requestId))).state, 'running');
    await t.waitFor(async () => {
      const row = await device.post({action: 'status', ...scope, requestId});
      assert.equal(row.state, expected);
    }, {timeout: 5000});
    return requestId;
  }
  function authorize(creationGrants) {
    center.app.replaceDevices(center.devices, null, {adminDeviceIds: ['admin'], stopLossAccountIds: [], creationGrants});
  }
  return {center, device, page, dialog, requests, scope, control, enter, request, preview, begin, legacyJob, authorize};
}

async function fit(dialog) {
  const overflow = await dialog.evaluate(root => {
    const clipped = [...root.querySelectorAll('label,button,select,input,dd,p,h3')].filter(node => {
      const box = node.getBoundingClientRect();
      return box.width && (box.left < 0 || box.right > root.ownerDocument.documentElement.clientWidth ||
        node.scrollWidth > node.clientWidth + 1);
    });
    return [root.scrollWidth - root.clientWidth, clipped.map(node => node.id || node.tagName)];
  });
  assert.deepEqual(overflow, [0, []]);
}

async function readOnly(dialog) {
  assert.equal(await dialog.locator('input,#creation-fields,#creation-preview,#creation-start,#creation-template,#creation-consent').count(), 0);
  assert.equal(await dialog.getByRole('button', {name: /新建广告|停止本次托管/u}).count(), 0);
  assert.match(await dialog.innerText(), /只读/u);
}

test('启停与调幅权限不授予新建，未独立授权仅可查看本场本版账本', options, async t => {
  const {dialog, requests, scope, control, center, enter} = await open(t, {disabled: true}, 340);
  await enter();
  await readOnly(dialog);
  await control('edition').selectOption('marketing');
  await dialog.locator('#creation-reload:enabled').waitFor();
  await readOnly(dialog);
  assert.deepEqual(requests, [{action: 'list', ...scope}, {action: 'list', ...scope, edition: 'marketing'}]);
  assert.equal(center.rows().length, 0);
  await fit(dialog);
});

test('即使拥有模板授权也只展示旧审批记录，切版隔离且不能重提', options, async t => {
  const {dialog, requests, scope, control, center, device, enter, request, preview, begin, legacyJob} = await open(t, {}, 1200);
  for (const targetCostFen of [0, 1.001, Number.MAX_SAFE_INTEGER]) await device.post({...request, targetCostFen}, 400);
  const previous = await preview();
  await preview();
  await device.post(begin(previous), 409);
  assert.deepEqual(device.inputs, []);
  const id = await legacyJob('hold');
  await enter();
  await readOnly(dialog);
  await fit(dialog);
  await control('history').getByText('维持现状，未新建').waitFor();
  const text = await control('history').innerText();
  for (const value of ['本机审批', id, center.template.templateId]) assert.ok(text.includes(value), text);
  await control('edition').selectOption('marketing');
  await dialog.locator('#creation-reload:enabled').waitFor();
  assert.ok(!(await control('history').innerText()).includes(id));
  await control('edition').selectOption('standard');
  await control('history').getByText('维持现状，未新建').waitFor();
  await readOnly(dialog);
  assert.deepEqual(requests, ['standard', 'marketing', 'standard'].map(edition => ({action: 'list', ...scope, edition})));
  assert.equal(center.rows().length, 0);
  assert.equal(device.inputs.length, 1);
});

test('中心确认未受理后账本展示封存的原号，刷新也不重提', options, async t => {
  const {center, device, dialog, control, scope, enter, requests} = await open(t, {}, 1200);
  const key = deviceScope(centerConnection(center.url, center.token), 'creation');
  const store = openCreationStore({dataDirectory: device.directory, scope: key, now: center.now});
  const grant = {...scope, ...center.template, requestId: '4519876', awemeId: center.awemeId,
    approvedAt: center.now() - 125_000, model: device.model, targetCostFen: 5000, targetOrders: 100};
  try {
    store.begin(grant);
    store.markPending(grant);
  } finally { store.close(); }
  await enter();
  await control('history').getByText(/中心确认未受理/u).waitFor();
  assert.ok((await control('history').innerText()).includes(grant.requestId));
  await control('reload').click();
  await dialog.locator('#creation-reload:enabled').waitFor();
  await readOnly(dialog);
  assert.deepEqual(requests, [{action: 'list', ...scope}, {action: 'list', ...scope}]);
  assert.deepEqual(center.rows(), []);
});

test('新建记录保留获许可后明确失败的时间和原号，刷新后仍然只读', options, async t => {
  const {center, device, dialog, control, scope, enter, requests, legacyJob} = await open(t, {driver: {bidLimitFen: 1000}}, 340);
  device.setDecision('create');
  const id = await legacyJob('failed');
  await enter();
  await control('history').getByText('新建失败', {exact: true}).waitFor();
  await control('reload').click();
  await dialog.locator('#creation-reload:enabled').waitFor();
  const history = await control('history').innerText();
  for (const text of [id, '未生成新项目', '提交许可']) assert.ok(history.includes(text), history);
  assert.doesNotMatch(history, /未提交|未受理|待核实/u);
  assert.equal(await dialog.getByRole('button', {name: '按原请求只读复核'}).count(), 0);
  await readOnly(dialog);
  await fit(dialog);
  assert.deepEqual(requests, [{action: 'list', ...scope}, {action: 'list', ...scope}]);
  assert.deepEqual(center.rows(), []);
});

test('按原请求复核丢失的创建回执，关闭重开后保持待核，回读新 ID 全层关闭且仅创建一次', options, async t => {
  const {center, device, page, dialog, requests, scope, control, enter, legacyJob} = await open(t, {}, 340);
  center.state.lostReceipt = true;
  device.setDecision('create');
  const requestId = await legacyJob('pending');
  await enter();
  await readOnly(dialog);
  const review = dialog.getByRole('button', {name: '按原请求只读复核'});
  await review.waitFor();
  assert.equal(center.rows().length, 1);
  await readOnly(dialog);
  await dialog.getByRole('button', {name: '关闭', exact: true}).click();
  await enter();
  await review.waitFor();
  assert.ok((await control('history').innerText()).includes(requestId));
  await readOnly(dialog);
  center.state.lostReceipt = false;
  await review.click();
  await dialog.locator('#creation-reload:enabled').waitFor();
  assert.match(await dialog.innerText(), /已新建，全部关闭/u);
  assert.deepEqual(requests.at(-1), {action: 'review', ...scope, requestId});
  assert.equal(requests.filter(row => row.action === 'start').length, 0);
  assert.equal(center.state.calls.filter(action => action === 'createLayer').length, 1);
  const [row] = center.rows();
  assert.equal(row.enabled, 0);
  const text = await control('history').innerText();
  for (const value of [row.id, requestId, '独立回读', '已核实全部关闭', '本机审批']) assert.ok(text.includes(value));
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  await fit(dialog);
});

test('模板授权过期或撤权，旧预览无法启动，新建记录保持只读', options, async t => {
  const {center, device, dialog, authorize, preview, begin, control, requests, enter} = await open(t, {}, 880);
  const expiresAt = center.now() + 6000;
  authorize([{...center.grant, expiresAt}]);
  const expired = await preview();
  await t.waitFor(() => assert.ok(center.now() >= expiresAt), {timeout: 8000});
  await device.post(begin(expired), 409);
  await enter();
  await readOnly(dialog);
  authorize([center.grant]);
  const revoked = await preview();
  authorize([]);
  await device.post(begin(revoked));
  await t.waitFor(async () => assert.equal((await device.post({action: 'status', accountId: center.accountId,
    roomId: center.roomId, edition: 'standard', requestId: revoked})).state, 'failed'), {timeout: 5000});
  await control('reload').click();
  await dialog.getByText('新建失败', {exact: true}).waitFor();
  await readOnly(dialog);
  assert.deepEqual(requests.map(row => row.action), ['list', 'list']);
  assert.equal(center.rows().length, 0);
  assert.deepEqual(device.inputs, []);
});

test('后台查询旧任务保留滚动和焦点，仅可通过本场监控停止', options, async t => {
  const {center, device, dialog, requests, scope, control, enter, legacyJob, page} = await open(t, {}, 340);
  device.setDecision('create');
  const release = device.pauseDecision();
  const requestId = await legacyJob('running');
  await device.waitForDecision();
  await page.reload();
  await page.locator('#room-grid .room-item[data-room-id="' + scope.roomId + '"] > button.room-card').click();
  await enter();
  await readOnly(dialog);
  const query = dialog.getByRole('button', {name: '查询原请求'});
  await query.focus();
  const focused = await query.elementHandle();
  const position = await dialog.evaluate(root => {
    root.scrollTop = 30;
    return root.scrollTop;
  });
  await control('history').getByText(/正在根据本场实单和消耗/u).waitFor();
  const next = await page.waitForResponse(response => response.url().endsWith('/api/creation') &&
    response.request().postDataJSON().action === 'status');
  assert.equal((await next.json()).state, 'running');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(requests.at(-1), {action: 'status', ...scope, requestId});
  assert.equal(await dialog.evaluate(root => root.scrollTop), position);
  assert.ok(await focused.evaluate(node => node.isConnected && document.activeElement === node));
  await dialog.getByRole('button', {name: '关闭', exact: true}).click();
  await page.locator('#desk-room [data-room-mode="monitor"]').click();
  await page.locator('#room-stop-confirm').click();
  await page.locator('#desk-room [data-room-mode="monitor"][aria-pressed="true"]').waitFor();
  release();
  await enter();
  await dialog.getByText('已停止托管', {exact: true}).waitFor();
  await readOnly(dialog);
  assert.equal(center.rows().length, 0);
  assert.deepEqual(await device.post({action: 'list'}, 200, '/api/modes'), {ok: true, rooms: []});
});

test('回读意外开启保留原 ID 与处置提示，管理员仅能复核，确认全层关闭才解除告警', options, async t => {
  const {center, device, scope, control, dialog, enter, legacyJob} = await open(t, {}, 1024);
  center.state.unexpectedEnabled = true;
  device.setDecision('create');
  const requestId = await legacyJob('pending');
  await enter();
  await control('alert').waitFor();
  const [row] = center.rows();
  assert.equal(row.enabled, 1);
  const alert = await control('alert').innerText();
  for (const text of [row.id, '开启', '人工核查', '禁止重复']) assert.ok(alert.includes(text));
  await readOnly(dialog);
  center.state.pending = true;
  await dialog.getByRole('button', {name: '按原请求只读复核'}).click();
  await dialog.locator('#creation-reload:enabled').waitFor();
  assert.equal(await control('alert').innerText(), alert);
  assert.equal(center.rows()[0].enabled, 1);
  const other = await startCreationDevice(t, {centerUrl: center.url, token: center.admin, now: center.now});
  const admin = await visit(t, other, 340, scope.roomId);
  const history = admin.page.locator('#desk-room [data-room-creation-history="' + scope.roomId + '"]:enabled');
  await history.waitFor();
  await history.click();
  await admin.control('alert').waitFor();
  await readOnly(admin.dialog);
  assert.equal(await admin.control('alert').innerText(), alert);
  await fit(admin.dialog);
  center.state.pending = false;
  center.setEnabled(false);
  await admin.dialog.getByRole('button', {name: '按原请求只读复核'}).click();
  await admin.dialog.locator('#creation-reload:enabled').waitFor();
  assert.match(await admin.dialog.innerText(), /已新建，全部关闭/u);
  assert.ok(await admin.control('alert').isHidden());
  assert.deepEqual(admin.requests, [{action: 'list', ...scope}, {action: 'review', ...scope, requestId}]);
  await control('reload').click();
  await dialog.locator('#creation-reload:enabled').waitFor();
  assert.match(await dialog.innerText(), /已新建，全部关闭/u);
  assert.ok(await control('alert').isHidden());
  assert.equal(center.state.calls.filter(action => action === 'createLayer').length, 1);
});
