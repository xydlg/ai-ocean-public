import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {EventEmitter, on} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoActivity, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startOrgbravoDemo} from '../scripts/orgbravo-demo.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const browserTest = {skip: !offline && '请使用项目离线沙箱和 Playwright 运行', timeout: 60_000};
const [primary, secondary, outside] = demoAccounts.map(row => row.accountId);
const {roomId} = demoAccounts[0].host;

async function launchBrowser() {
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  return chromium.launch({channel: 'chrome', args: ['--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
}

function activity(room, status) {
  if (room.roomId !== roomId) return {records: []};
  const {startedAt, observedAt: through} = room;
  if (['loading', 'error'].includes(status)) {
    const accounts = [primary, secondary].map(accountId => ({accountId, status, through: null}));
    return {records: [], platform: {roomId, startedAt, accounts, records: []}};
  }
  const item = {accountId: primary, at: through, source: 'operator', scope: 'room', operator: '80001234',
    objectId: '1234567890123456789', objectName: '<b>单元甲</b>', objectType: '单元', title: '修改',
    changes: ['操作状态：暂停 → 正常', '预算：100 → 200', '出价：20 → 30']};
  const records = [
    {...item, id: 'system', operator: '系统', source: 'automatic', title: '审核'},
    {...item, id: 'unknown', source: 'unknown', operator: '', scope: 'account'},
    {...item, id: 'other', accountId: outside, operator: '场外'},
    {...item, id: 'early', at: startedAt - 1, operator: '场前'},
    {...item, id: 'late', at: through + 1, operator: '尚未读取'},
    ...Array.from({length: 62}, (_, i) => ({...item, id: String(i)})),
  ];
  const accounts = [{accountId: primary, status, through}, status === 'ok' ?
    {accountId: secondary, status, through: startedAt + 1000} : {accountId: secondary, status: 'error', through: null}];
  return {...demoActivity(room), platform: {roomId, startedAt, accounts, records}};
}

test('巨量日志与本机回执合并，按来源过滤、逐批展开、刷新撤权和切场', browserTest, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-demo-platform-'));
  const services = [], errors = [];
  t.after(async () => {
    try { for (const service of services.reverse()) await service.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
    assert.deepEqual(errors, []);
  });
  const token = randomUUID();
  const device = {id: 'td-platform', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: [primary, secondary, outside]};
  const now = () => Date.parse('2026-12-15T00:10:20+08:00');
  const sources = await startDemoSources({now, openedAt: now() - 30 * 60_000, standalone: true});
  services.push(sources);
  const center = await startCenter({directory: join(directory, 'center'), host: '127.0.0.1', port: 0,
    collectionAccountIds: device.accountIds,
    devices: [device], ocean: sources.ocean, orders: sources.orders, intervalMs: 3_600_000, now});
  services.push(center);
  await center.center.tick();
  let status = 'ok';
  const client = await startClient({directory: join(directory, 'client'), port: 0, centerUrl: center.url,
    token, demo: true, now, demoActivity: room => activity(room, status)});
  services.push(client);
  const browser = await launchBrowser();
  services.push(browser);
  const page = await browser.newPage({viewport: {width: 1280, height: 800}, timezoneId: 'America/Chicago'});
  page.setDefaultTimeout(16_000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(client.url + '/#desk');
  const coverage = page.locator('#activity-platform summary');
  await coverage.filter({hasText: '2 户已读至 12-14 23:40:21'}).waitFor();
  const box = await coverage.boundingBox();
  assert.ok(box.y > 0 && box.y + box.height < 800 && box.x + box.width <= 1280);
  for (const [state, label, message] of [['loading', '2 户读取中', '正在读取巨量后台记录'],
    ['error', '2 户读取失败', '巨量后台记录不完整']]) {
    status = state;
    await page.reload();
    await coverage.filter({hasText: label}).waitFor();
    await page.locator('[data-feed="manual"]').click();
    await page.locator('#activity-empty').filter({hasText: message}).waitFor();
    assert.doesNotMatch(await page.locator('#activity-body').innerText(), /暂无|暂未返回/u);
  }
  status = 'partial';
  await page.setViewportSize({width: 320, height: 800});
  await page.reload();
  const list = page.locator('#activity-list'), entries = list.locator('.activity-item'), more = page.locator('#activity-more');
  await entries.first().filter({hasText: '系统 / API'}).waitFor();
  assert.equal(await entries.count(), 30);
  assert.match(await page.locator('#activity-platform').innerText(), /记录不全.*读取失败/u);
  await page.locator('[data-feed="manual"]').click();
  assert.match(await entries.first().innerText(), /来源待核.*本场归属待核/su);
  const entry = entries.nth(1);
  assert.match(await entry.innerText(), /80001234.*修改.*暂停 → 正常/su);
  assert.match(await entry.innerText(), /<b>单元甲<\/b>/u);
  assert.equal(await entry.locator('.activity-account b').count(), 0);
  await entry.locator('summary').click();
  assert.match(await entry.innerText(), /出价：20 → 30.*1234567890123456789/su);
  assert.equal(await page.locator('#activity-body').evaluate(node => node.scrollWidth - node.clientWidth), 0);
  await more.click();
  assert.equal(await entries.count(), 60);
  assert.ok(await entries.nth(30).locator('summary').evaluate(node => node.matches(':focus')));
  await more.click();
  assert.equal(await entries.count(), 65);
  assert.equal(await more.isVisible(), false);
  assert.equal(await list.locator('details[open]').count(), 1);
  assert.match(await entries.last().innerText(), /本机回执/u);
  assert.doesNotMatch(await list.textContent(), /场前|尚未读取|场外|审核/u);
  status = 'denied';
  await page.locator('#activity-platform summary').filter({hasText: '无日志权限'}).waitFor();
  assert.equal(await entries.count(), 2);
  assert.doesNotMatch(await list.textContent(), /80001234/u);
  await page.locator('#desk-switch').selectOption({index: 1});
  await page.locator('#activity-empty').filter({hasText: '暂无'}).waitFor();
  assert.equal(await page.locator('#activity-platform').isVisible(), false);
  assert.equal(await entries.count(), 0);
});

test('隐藏工作台标签页时继续读普通状态，切回时立即补读本场动态', browserTest, async t => {
  const demo = await startOrgbravoDemo();
  t.after(() => demo.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const events = new EventEmitter();
  const responses = channel('http.server.response.finish');
  function observe({request}) {
    if ('http://' + request.headers.host + request.url === demo.url + '/api/state') events.emit('state', request.headers);
  }
  responses.subscribe(observe);
  t.after(() => responses.unsubscribe(observe));
  const reads = on(events, 'state', {signal: AbortSignal.timeout(35_000)});
  t.after(() => reads.return());
  const nextRoom = async () => (await reads.next()).value[0]['x-orgbravo-activity'];
  // 单独创建 Chrome 上下文，避免 Playwright 默认保持所有页面可见。
  const chrome = await browser.newBrowserCDPSession();
  const {browserContextId} = await chrome.send('Target.createBrowserContext');
  const {targetId} = await chrome.send('Target.createTarget', {browserContextId, url: demo.url + '/#desk'});
  assert.equal(await nextRoom(), undefined);
  assert.equal(await nextRoom(), roomId);
  await chrome.send('Target.createTarget', {browserContextId, url: 'about:blank'});
  assert.equal(await nextRoom(), undefined);
  const start = performance.now();
  await chrome.send('Target.activateTarget', {targetId});
  assert.equal(await nextRoom(), roomId);
  assert.ok(performance.now() - start < 5000);
});
