import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {createRosterStore} from '../src/orgbravo/roster-store.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {createServerOrders} from '../src/orgbravo/server-orders.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
export const options = {skip: !offline && '请在项目离线沙箱中配置 Playwright 后运行', timeout: 60_000};
export const accounts = demoAccounts.map(row => row.accountId);
export const anchorId = '91010000000000000000000000000001';
export const day = at => new Date(at + 28_800_000).toISOString().slice(0, 10);
export const dayMs = 86_400_000;
export const midnight = Date.parse(day(Date.now()) + 'T00:00:00+08:00');
const lead = Math.max(0, midnight + 3_600_000 - Date.now());
export const now = () => Date.now() + lead;

export function recordInactive(db) {
  const store = createRosterStore({db, now, orderNames: {}, orderAnchorIds: {}, anchorLabels: {}});
  const removed = '919100000000000001';
  const context = {allowed: new Set([accounts[1], removed]), awemes: new Map([
    ['demo_chunhe', {accountIds: [accounts[1]]}],
    ['archived_one', {accountIds: [removed]}],
    ['archived_two', {accountIds: [removed]}],
  ])};
  for (const [index, keys] of [['demo_chunhe', 'archived_one'], ['archived_two']].entries()) {
    store.save('admin', {action: 'save', version: index, confirmed: true, effectiveAt: midnight - dayMs,
      anchorName: '旧展示名' + index, orderName: '原订单姓名' + index, orderAnchorId: '81420990000000000' + index,
      awemeIds: keys, accountIds: index ? [removed] : [accounts[1], removed]}, context, null);
  }
  return store.audit().reverse().map(row => row.id);
}

async function orderFeed(directory, now) {
  const file = join(directory, 'synthetic');
  await writeFile(file, 'offline-synthetic', {mode: 0o600});
  const at = new Date(midnight + 30_000).toISOString();
  const entries = [[anchorId, '合成甲'], ['115', '合成乙'], ['116', '合成乙'], ['117', '合*']];
  const items = entries.map(([key, anchorName], index) => ({
    id: 'sample-' + index, order_no: 'sample-order-' + index, external_user_id: 'sample-user',
    product_sn: 'SN00000001-001', business_status: 0, source_system: 'orgbravo_crm',
    order_time: at, received_at: at, order_detail: {operation: {anchorId: JSON.rawJSON(key), anchorName}},
  }));
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const query = JSON.parse(raw);
    const rows = items.filter(item => item.received_at >= query.received_from && item.received_at < query.received_to);
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({success: true,
      data: {page: 1, page_size: query.page_size, total: rows.length, has_more: false, items: rows}}));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const source = createServerOrders({tokenFile: file, now, orderAnchorIds: {}, fetchImpl: (_, init) => fetch(origin, init)});
  return {read: source.read, nextScanAt: source.nextScanAt, async close() {
    await source.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }};
}

export async function selectionRequest(page, request, status) {
  const {code, result} = await page.evaluate(async request => {
    const response = await fetch('/api/workspace', {method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-Orgbravo': '2.0',
    }, body: JSON.stringify({domain: 'selection', request})});
    return {code: response.status, result: await response.json()};
  }, request);
  assert.equal(code, status, result.error);
  if (status === 200) {
    assert.equal(result.ok, true);
    return result.data;
  }
  assert.deepEqual(Object.keys(result), ['error']);
  assert.match(result.error, /\p{Script=Han}/u);
}

export async function selectFromCatalog(page, awemeId, accountId) {
  const catalog = await selectionRequest(page, {action: 'catalog'}, 200);
  const candidate = catalog.accounts.find(row => row.accountId === accountId);
  assert.ok(candidate?.awemes.some(link => link.awemeId === awemeId && link.valid));
  const entry = {awemeId, enabled: true, accountIds: [accountId]};
  const result = await selectionRequest(page, {action: 'save', version: catalog.version, ...entry}, 200);
  assert.equal(result.version, catalog.version + 1);
  assert.deepEqual(result.entries.find(row => row.awemeId === awemeId), entry);
  return result;
}

export async function fixture(t, {liveSelection = false, refreshAwemes = liveSelection, readStats} = {}) {
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const directory = await mkdtemp(join(tmpdir(), 'td-registry-web-'));
  const keys = new Map(['admin', 'morning', 'night', 'viewer'].map(key => [key, randomUUID()]));
  const devices = [...keys].map(([id, value]) => ({
    id, tokenHash: createHash('sha256').update(value).digest('hex'), accountIds: accounts,
    controlAccountIds: ['morning', 'night'].includes(id) ? accounts : [], expiresAt: midnight + 14 * dayMs,
  }));
  const clients = [], failures = [];
  let center, sources, orders, browser;
  t.after(async () => {
    try {
      await browser?.close();
      await Promise.all(clients.map(client => client.close()));
      await center?.close();
      await orders?.close();
      await sources?.close();
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
    assert.deepEqual(failures, []);
  });
  const clock = liveSelection ? Date.now : now;
  const openedAt = Math.min(midnight + 20 * 60_000, clock() - 240_000);
  sources = await startDemoSources({now: clock, openedAt, standalone: true});
  orders = await orderFeed(directory, clock);
  center = await startCenter({directory: join(directory, 'center'), devices, adminDeviceIds: ['admin'],
    collectionAccountIds: accounts, liveSelection, intervalMs: 3_600_000, now: clock,
    ocean: {...sources.ocean, readStats}, orderNames: {}, orderAnchorIds: {},
    orders: orders.read, nextOrderScanAt: orders.nextScanAt, maintenanceEnabled: true});
  await center.center.tick();
  if (refreshAwemes) {
    center.center.requestAwemeRefresh(accounts);
    await center.center.tick();
    assert.equal(center.center.awemeRefreshStatus().succeeded, accounts.length);
  }
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  async function open(deviceId, width) {
    const client = await startClient({directory: join(directory, 'device-' + clients.length), port: 0, now: clock,
      centerUrl: center.url, token: keys.get(deviceId)});
    clients.push(client);
    const context = await browser.newContext({serviceWorkers: 'block', timezoneId: 'Pacific/Honolulu', viewport: {width, height: 850}});
    context.setDefaultTimeout(7500);
    const page = await context.newPage();
    const requests = [];
    page.on('pageerror', error => failures.push(error.message));
    page.on('console', msg => { if (/content security policy/iu.test(msg.text())) failures.push(msg.text()); });
    page.on('request', req => {
      if (!req.url().startsWith(client.url + '/')) failures.push('出现非本机请求');
      if (!req.url().endsWith('/api/workspace')) return;
      if (req.method() !== 'POST' || req.headers()['x-orgbravo'] !== '2.0') failures.push('请求协议错误');
      requests.push(req.postDataJSON());
    });
    await page.goto(client.url);
    const root = page.locator('#workspace-content');
    const nav = page.locator('#workspace-nav');
    const button = name => root.getByRole('button', {name, exact: typeof name === 'string'});
    const check = name => root.getByRole('checkbox', {name, exact: true});
    const pick = name => root.getByRole('combobox', {name, exact: true});
    const enter = async name => {
      await nav.getByRole('button', {name}).click();
      await root.getByText(/^版本 \d+/u).waitFor();
    };
    async function confirm(label, revision) {
      const submit = button('确认' + label);
      await submit.waitFor();
      assert.ok(await submit.isDisabled());
      await root.getByRole('checkbox').check();
      await submit.click();
      await root.getByText(new RegExp('^版本 ' + revision + ' ·')).waitFor();
    }
    return {page, root, nav, button, check, pick, enter, confirm, requests};
  }
  function rotate(deviceId) {
    const device = devices.find(row => row.id === deviceId);
    device.tokenHash = createHash('sha256').update(randomUUID()).digest('hex');
    center.replaceDevices(devices, null, {adminDeviceIds: ['admin'], stopLossAccountIds: []});
  }
  return {center, open, rotate, clock};
}

export async function layout(page) {
  const issues = await page.locator('.td-registry').evaluate(root => {
    const doc = root.ownerDocument.documentElement;
    const box = root.getBoundingClientRect();
    const clipped = [...root.querySelectorAll('button,select,td,label,summary,.registry-table,.team-choices')].filter(node => {
      const rect = node.getBoundingClientRect();
      return rect.width && (rect.left < box.left - 1 || rect.right > box.right + 1 || node.scrollWidth > node.clientWidth + 1);
    });
    return {page: doc.scrollWidth - doc.clientWidth, root: root.scrollWidth - root.clientWidth,
      clipped: clipped.map(node => node.textContent.slice(0, 40))};
  });
  assert.deepEqual(issues, {page: 0, root: 0, clipped: []});
}
