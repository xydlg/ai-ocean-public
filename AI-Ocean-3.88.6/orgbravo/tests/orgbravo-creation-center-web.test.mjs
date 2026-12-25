import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {startCreationCenter} from './orgbravo-creation-center-fixture.test.mjs';
import {startCreationDevice} from './orgbravo-creation-client-fixture.test.mjs';

const offline = process.env.PLAYWRIGHT_PATH && process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '需在项目 Playwright 离线沙箱中运行安全台', timeout: 50_000};

test('跨日且原场次卡片已消失，管理员由安全台按原请求只读复核异常开启的新广告', options, async t => {
  const day = 86_400_000;
  const f = await startCreationCenter(t, {at: Date.now() - day, realTime: true});
  const {accountId, roomId, template} = f;
  const scope = {accountId, roomId, edition: 'standard', requestId: '12345678901234567890123456789012'};
  f.state.unexpectedEnabled = true;
  const pending = await f.control({...scope, action: 'creation', operation: 'create',
    templateId: template.templateId, fingerprint: template.fingerprint});
  assert.equal(pending.enabled, true);
  await f.control({action: 'workspace', domain: 'team',
    request: {action: 'suspend', version: 1, deviceId: f.deviceId}}, 200, f.admin);
  f.advance(day);
  const {host} = demoAccounts[1];
  const nextRoom = '999104000000000012';
  try {
    host.roomId = nextRoom;
    await f.restart();
  } finally { host.roomId = roomId; }
  const rooms = f.app.center.snapshot('admin', [accountId], 'summary').rooms;
  assert.ok(!rooms.some(row => row.roomId === roomId));
  const {page, requests, device} = await visit(t, f, nextRoom);
  const overview = page.locator('#live-overview #room-grid');
  assert.equal(await overview.locator('.room-item[data-room-id="' + roomId + '"]').count(), 0);
  await openReview(page, '新广告异常开启');
  const warning = page.locator('.safety-alert[role="alert"]');
  await warning.waitFor();
  assert.equal(await warning.getAttribute('data-request-id'), scope.requestId);
  assert.deepEqual(requests, []);
  for (const id of [roomId, accountId, scope.requestId, pending.projectId]) assert.ok((await warning.innerText()).includes(id));
  const review = page.getByRole('button', {name: '复核新建记录', exact: true});
  f.state.pending = true;
  await review.click();
  const result = page.locator('.safety-result');
  await result.filter({hasText: '回读发现开启'}).waitFor();
  assert.ok(await warning.isVisible());
  f.state.pending = false;
  f.setEnabled(false);
  await review.click();
  await result.filter({hasText: '已独立核实关闭'}).waitFor();
  assert.ok((await result.innerText()).includes(pending.projectId));
  assert.equal(await warning.count(), 0);
  assert.deepEqual(requests, Array.from({length: 2}, () => ({...scope, action: 'review'})));
  assert.equal(f.state.calls.filter(action => action === 'createLayer').length, 1);
  assert.deepEqual(device.inputs, []);
});

test('安全台按原请求核实首层被拒，显示未生成新项目并清除待核告警', options, async t => {
  const f = await startCreationCenter(t, {at: Date.now(), realTime: true, driver: {budgetLimitFen: 10000}});
  const {accountId, roomId, template} = f;
  const scope = {accountId, roomId, edition: 'standard', requestId: '8274'};
  f.state.lostReceipt = true;
  const pending = await f.control({...scope, action: 'creation', operation: 'create',
    templateId: template.templateId, fingerprint: template.fingerprint});
  assert.equal(pending.state, 'pending');
  const {page, requests, device} = await visit(t, f, roomId);
  await openReview(page, '新广告待复核');
  const warning = page.locator('.safety-alert[data-request-id="' + scope.requestId + '"]');
  await warning.waitFor();
  f.state.lostReceipt = false;
  await warning.getByRole('button', {name: '复核新建记录', exact: true}).click();
  await page.locator('.safety-result').filter({hasText: '未生成新项目'}).waitFor();
  assert.equal(await warning.count(), 0);
  assert.deepEqual(requests, [{...scope, action: 'review'}]);
  assert.equal(f.state.calls.filter(action => action === 'createLayer').length, 1);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(device.inputs, []);
});

async function visit(t, f, roomId) {
  const device = await startCreationDevice(t, {centerUrl: f.url, token: f.admin, now: f.now});
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const failures = [], requests = [];
  t.after(async () => {
    await browser.close();
    assert.deepEqual(failures, []);
  });
  const page = await browser.newPage({viewport: {width: 358, height: 820}, serviceWorkers: 'block'});
  page.setDefaultTimeout(8500);
  page.on('pageerror', error => failures.push(error.message));
  page.on('request', request => {
    if (!request.url().startsWith(device.client.url + '/')) failures.push('非本机请求');
    if (request.url().endsWith('/api/creation')) requests.push(request.postDataJSON());
  });
  await page.goto(device.client.url);
  const overview = page.locator('#live-overview #room-grid');
  await overview.locator('.room-item[data-room-id="' + roomId + '"] > button.room-card').waitFor();
  assert.ok(await page.locator('#live-desk').isHidden());
  return {page, requests, device};
}

async function openReview(page, title) {
  await page.locator('#workspace-nav [data-page="duty"]').click();
  const ticket = page.locator('#workspace-content .wb-ticket[data-kind="safety"]').filter({hasText: title});
  await ticket.click();
  await page.locator('.wb-ticket-panel').getByRole('button', {name: '处理风险', exact: true}).click();
}
