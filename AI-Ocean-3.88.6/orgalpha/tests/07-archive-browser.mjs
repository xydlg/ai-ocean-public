import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {beijingDay, beijingMidnight} from '../src/simple/today-live-rooms-time.mjs';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {startClient} from '../src/orgalpha/client.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';
import {testOutput} from './test-output.mjs';

const work = join(testOutput, '07');
mkdirSync(work, {recursive: true});
process.env.TMPDIR = work;
const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || process.env.PLAYWRIGHT_CORE || 'playwright-core');
const day = beijingDay(Date.now() - 86_400_000);
const {accountId, host} = demoAccounts[2];
const hour = 3_600_000;

function session(id, endHour, fen, paid, kind) {
  const endedAt = beijingMidnight(day) + endHour * hour;
  const now = endedAt + 30_000;
  const room = {roomId: id, accountIds: [accountId], awemeId: host.awemeId, anchorId: host.anchorId, anchorName: host.name,
    startedAt: endedAt - hour, endedAt, observedAt: now, status: 'END', sessionSpendFen: fen, partial: true,
    orderCount: null, ordersAt: null, adEligible: true};
  if (kind === 'crm') Object.assign(room, {partial: false, orderCount: paid, ordersAt: now,
    spendByAccount: [{accountId, at: now, fen}],
    costBasis: {firstAt: endedAt, through: endedAt, spendFen: fen, orderCount: paid, unmatchedSpendFen: 0}});
  if (kind === 'ad') room.adSamples = [{accountId, at: now, fen, paid}];
  if (kind === 'window') room.adWindow = {from: endedAt - 600_000, through: endedAt - 60_000,
    spendFen: 1200, count: paid, covered: 1, total: 1};
  return {...room, orderAnalysis: resolveOrderAnalysis(room, {mode: 'auto', adScope: 'account'}, now)};
}

function populate(db) {
  const archive = createAdArchive(db);
  const initial = session('73001', 14, 6000, 1, 'ad');
  archive.record([initial], initial.observedAt);
  const at = initial.observedAt + 1000;
  archive.record([{...session('73001', 14, 6000, 3, 'ad'), observedAt: at}, session('73002', 12, 1500, 0, 'ad'),
    session('73003', 11, 5150, 2, 'window'), session('73004', 10, 8000, 4, 'crm')], at);
  assert.equal(archive.read(day, [accountId], at).rows.length, 4);
}

const directory = mkdtempSync(join(work, 'archive-ui-'));
let browser, client, center, sources;
try {
  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const accountIds = demoAccounts.map(row => row.accountId);
  const id = 'archive-browser';
  const openedAt = Math.floor(Date.now() / 1000) * 1000 - 30 * 60_000;
  sources = await startDemoSources({now: Date.now, openedAt, standalone: true});
  center = await startCenter({directory: join(directory, 'center'), devices: [{id, tokenHash, accountIds}],
    collectionAccountIds: accountIds, ocean: sources.ocean, anchorLabels: demoAnchorLabels, adScope: 'account', adminDeviceIds: [id], intervalMs: 1500});
  await center.center.tick();
  center.center.watch(id, accountIds, accountIds);
  await center.center.tick();
  populate(center.db);
  client = await startClient({directory: join(directory, 'client'), port: 0, centerUrl: center.url, token, demo: true});
  browser = await chromium.launch({executablePath: process.env.CHROME_PATH ??
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
    args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page = await browser.newPage({viewport: {width: 1420, height: 980}});
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(client.url);
  await page.locator('#open-archive:enabled').click();
  const summary = page.locator('#archive-summary');
  const rows = page.locator('#archive-rows > tr');
  await summary.waitFor();
  assert.match(await summary.innerText(), /广告归因付费/u);
  await page.selectOption('#archive-day', day);
  await rows.nth(3).waitFor();
  assert.equal(await rows.count(), 4);
  assert.deepEqual(await summary.locator('dd').allTextContents(), [
    '2 场', '¥75.00', '3 次', '¥25.00/次', '1 场', '¥12.00', '2 次', '¥6.00/次', '1 场', '¥80.00', '4 单', '¥20.00/单',
  ]);
  assert.match(await rows.nth(0).innerText(), /下播后订正/u);
  assert.match(await rows.nth(1).innerText(), /付费回传可能延迟/u);
  assert.match(await rows.nth(2).innerText(), /核算至 .*10:59:00/u);
  assert.match(await rows.nth(3).innerText(), /企业实单/u);
  await page.locator('#archive-dialog').screenshot({path: join(work, 'archive-desktop.png')});
  await page.fill('#archive-search', '73003');
  assert.equal(await rows.count(), 1);
  assert.deepEqual(await summary.locator('dd').allTextContents(), ['1 场', '¥12.00', '2 次', '¥6.00/次']);
  await page.fill('#archive-search', '73009');
  assert.equal(await summary.isHidden(), true);
  await page.fill('#archive-search', host.awemeId);
  assert.equal(await rows.count(), 4);
  await page.setViewportSize({width: 385, height: 882});
  await page.locator('#archive-dialog').screenshot({path: join(work, 'archive-mobile.png')});
  for (const selector of ['#archive-dialog', '#archive-summary', '#archive-results']) {
    const gap = await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth);
    assert.equal(gap, 0, selector);
  }
  await page.click('#archive-close');
  assert.equal(await summary.isHidden(), true);
  assert.equal(await rows.count(), 0);
  assert.deepEqual(errors, []);
  console.log('Chrome 完成企业甲本地中心、客户端和场次复盘的归档读取、分组、搜索、订正与窄屏验证。');
} finally {
  await browser?.close();
  await client?.close();
  await center?.close();
  await sources?.close();
  rmSync(directory, {recursive: true, force: true});
}
