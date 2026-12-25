import assert from 'node:assert/strict';
import {hash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {beijingDay, beijingMidnight} from '../src/simple/today-live-rooms-time.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {operationLogPage, operationLogWindow} from '../src/orgbravo/ocean-logs.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '请使用项目离线沙箱和 Playwright 运行', timeout: 60_000};
const {accountId, host} = demoAccounts[2];
const ids = demoAccounts.map(row => row.accountId);
const minute = 60_000;
const objectId = '93000000000000000001';

function saveActivity(store, room) {
  const {startedAt, endedAt, awemeId} = room;
  const live = {...room, status: 'LIVING', endedAt: null};
  store.remember(live, accountId, {standard: [{id: objectId, awemeId}, {id: '33', awemeId: 'other'}]}, startedAt);
  const logs = [
    [startedAt, '测试投手<甲>', objectId],
    [endedAt - 1000, 'API', objectId],
    [endedAt - 1000, '系统审核', objectId],
    [endedAt - 1000, '场外操作', '33'],
    [endedAt - 2000, '同期投手', '22'],
    [endedAt - 3000, '', objectId],
  ].map(([at, operator, object_id]) => ({operator, object_id, advertiser_id: accountId,
    create_time: new Date(at + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' '),
    content_title: '调整广告设置', object_type: '项目', object_name: '<b>项目甲</b>', content_log: ['预算 100 → 200', '出价 20 → 30']}));
  const page_info = {page: 1, page_size: 20, total_page: 1, total_number: logs.length};
  const page = operationLogPage({logs, page_info}, accountId, operationLogWindow(startedAt, endedAt - 1));
  assert.equal(page.partial, false);
  const rows = page.entries.map(entry => entry.row);
  const checkpoint = {through: endedAt - 1, reconciled: endedAt + 5 * minute, last: endedAt + 5 * minute};
  store.save(room, accountId, [...rows, ...Array(30).fill(rows[0])], {...checkpoint, status: 'ok'});
  return checkpoint;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'td-archive-activity-'));
  const services = [], errors = [], reads = [];
  t.after(async () => {
    try { for (const service of services.reverse()) await service.close(); }
    finally { await rm(root, {recursive: true, force: true}); }
    assert.deepEqual(errors, []);
  });
  const token = randomUUID();
  const grant = {id: 'archive-activity', tokenHash: hash('sha256', token), accountIds: ids, controlAccountIds: [accountId]};
  const date = beijingDay(Date.now() - 86_400_000);
  let at = beijingMidnight(date) + 40 * minute;
  const now = () => at;
  const sources = await startDemoSources({now, openedAt: at, standalone: true});
  services.push(sources);
  const center = await startCenter({directory: join(root, 'center'), host: '127.0.0.1', port: 0, devices: [grant], collectionAccountIds: ids,
    ocean: sources.ocean, orders: sources.orders, orderNames: {[host.awemeId]: host.name},
    anchorLabels: {[host.awemeId]: host.name}, intervalMs: 3_600_000, now});
  services.push(center);
  const summary = () => centerState({url: new URL(center.url), token}, AbortSignal.timeout(5000), 'summary');
  await center.center.tick();
  const room = (await summary()).rooms.find(row => row.roomId === host.roomId);
  assert.equal(room?.status, 'END');
  assert.equal(beijingDay(room.endedAt), date);
  assert.notEqual(beijingDay(room.startedAt), date);
  at = Date.now();
  await center.center.tick();
  assert.ok(!(await summary()).rooms.some(row => row.roomId === host.roomId));
  const store = createActivityStore(center.db);
  const client = await startClient({directory: join(root, 'client'), port: 0, centerUrl: center.url, token, now});
  services.push(client);
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const browser = await chromium.launch({channel: 'chrome', args: ['--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  services.push(browser);
  const page = await browser.newPage({viewport: {width: 1280, height: 800}, timezoneId: 'Pacific/Honolulu'});
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url() === client.url + '/api/archive') reads.push(request.postDataJSON());
    if (!request.url().startsWith(client.url + '/')) errors.push('页面访问了非本机客户端地址');
  });
  await page.goto(client.url);
  await page.locator('#open-archive').click();
  await page.locator('#archive-status').filter({hasText: '中心复核'}).waitFor();
  await page.locator('#archive-day').selectOption(date);
  const toggle = page.getByRole('button', {name: '人工操作', exact: true});
  await toggle.waitFor();
  const panel = page.locator('#archive-activity');
  const readLogs = () => reads.filter(body => Object.hasOwn(body, 'roomId'));
  return {page, date, toggle, panel, readLogs, center, grant, room, store};
}

test('下播跨日后按需读取人工操作，优先展示已确认项，逐批展开，缩权后立即清除', options, async t => {
  const {page, date, toggle, panel, readLogs, center, grant, room, store} = await fixture(t);
  const checkpoint = saveActivity(store, room);
  assert.deepEqual(readLogs(), []);
  await toggle.click();
  await panel.getByText('已确认 31 条 · 待核 2 条').waitFor();
  assert.deepEqual(readLogs(), [{day: date, roomId: host.roomId}]);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  const identity = page.locator('#archive-rows tr:first-child td:first-child');
  const header = await page.locator('#archive-results thead').boundingBox();
  assert.ok((await identity.boundingBox()).y >= header.y + header.height - 1);
  const entries = panel.locator('li');
  assert.equal(await entries.count(), 30);
  const first = await entries.first().innerText();
  for (const text of [beijingDay(room.startedAt) + ' 23:26:00', '测试投手<甲>', '调整广告设置', accountId, objectId,
    '<b>项目甲</b>', '预算 100 → 200', '出价 20 → 30']) assert.ok(first.includes(text), text);
  assert.equal(await entries.locator('b').count(), 0);
  await page.setViewportSize({width: 320, height: 780});
  await panel.getByRole('button', {name: /查看更多/u}).click();
  assert.equal(await entries.count(), 33);
  assert.match(await entries.nth(31).innerText(), /关联户同期操作.*本场归属待核.*同期投手/su);
  assert.match(await entries.nth(32).innerText(), /来源待核/u);
  assert.doesNotMatch(await panel.locator('ol').textContent(), /API|系统审核|场外操作/u);
  assert.equal(await page.locator('#archive-results').evaluate(node => node.scrollWidth - node.clientWidth), 0);
  await page.evaluate(async () => (await import('/archive.js')).recheckArchive());
  assert.equal(await entries.count(), 33);
  assert.equal(readLogs().length, 1);
  await toggle.click();
  assert.equal(await panel.count(), 0);
  store.save(room, accountId, [], {...checkpoint, status: 'partial'});
  await toggle.click();
  await panel.getByText(/记录不全/u).first().waitFor();
  await page.locator('#archive-search').fill('无匹配场次');
  assert.equal(await panel.count(), 0);
  await page.locator('#archive-search').clear();
  assert.equal(readLogs().length, 2);
  await toggle.click();
  await entries.first().waitFor();
  center.replaceDevices([{...grant, controlAccountIds: []}], null);
  await page.evaluate(() => globalThis.dispatchEvent(new Event('online')));
  await panel.waitFor({state: 'detached'});
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await toggle.click();
  await panel.getByText(/无日志权限/u).first().waitFor();
  assert.doesNotMatch(await panel.textContent(), /测试投手|同期投手|本场未查到/u);
  assert.equal(readLogs().length, 4);
  await page.locator('#archive-close').click();
  assert.equal(await panel.count(), 0);
});

test('未采集、记录过期与核实完整后零条分别提示，换下播日清除明细', options, async t => {
  const {page, toggle, panel, readLogs, room, store} = await fixture(t);
  const unavailable = panel.locator('summary').filter({hasText: '未采集或记录已过期'});
  await toggle.click();
  await unavailable.waitFor();
  assert.doesNotMatch(await panel.innerText(), /本场未查到/u);
  await toggle.click();
  const at = room.endedAt + 5 * minute;
  store.save(room, accountId, [], {through: room.endedAt - 1, reconciled: at, last: at, status: 'ok'});
  await toggle.click();
  await panel.getByText('本场未查到人工操作').waitFor();
  assert.match(await panel.innerText(), /已读至下播/u);
  await toggle.click();
  store.expire(room.endedAt + 30 * 86_400_000);
  await toggle.click();
  await unavailable.waitFor();
  assert.doesNotMatch(await panel.innerText(), /本场未查到/u);
  await page.locator('#archive-day').selectOption({index: 0});
  assert.equal(await panel.count(), 0);
  assert.equal(readLogs().length, 3);
});
