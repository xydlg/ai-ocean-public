import {strict as assert} from 'node:assert';
import {createHash, randomBytes} from 'node:crypto';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {test} from 'node:test';
import {startCenter} from '../src/orgalpha/server.mjs';
import {startClient} from '../src/orgalpha/client.mjs';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {orderTargets} from '../src/orgalpha/web/workspace.js';
import {orderProgress, orderReading, summarizeOrders} from '../src/orgalpha/web/insights.js';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {testOutput} from './test-output.mjs';

const output = join(testOutput, '05');
const require = createRequire(import.meta.url);

test('广告成本按分精确提交，次数只能是正整数，两个目标均可单独留空', () => {
  assert.deepEqual(orderTargets('1.15', ''), {targetCostFen: 115, targetCount: null});
  assert.deepEqual(orderTargets('0.1', '21'), {targetCostFen: 10, targetCount: 21});
  assert.deepEqual(orderTargets('  ', '1'), {targetCostFen: null, targetCount: 1});
  assert.deepEqual(orderTargets('', ''), {targetCostFen: null, targetCount: null});
  for (const value of ['0','0.00','-1','1.234','1e3','10000000.01']) assert.equal(orderTargets(value,'').field, 'order-cost');
  for (const value of ['0','-1','0.1','1e3','1000000001']) assert.equal(orderTargets('', value).field, 'order-count');
});

test('企业甲服务端核算与工作台读数一致，观测期、缺口、零次和混合来源各自处理', () => {
  const now = Date.UTC(2026, 11, 17, 6, 30);
  const base = {roomId: '1', anchorId: '100', awemeId: 'dd', accountIds: ['10'], status: 'LIVING', startedAt: now - 600_000,
    observedAt: now, endedAt: null, sessionSpendFen: 60000, orderCount: null, costBasis: null, adEligible: true};
  const policy = {mode: 'auto', targetCount: 24, targetCostFen: 4500, adScope: 'account'};
  const make = (room, settings) => {
    const orderAnalysis = resolveOrderAnalysis(room, settings, now);
    return orderReading({...room, orderAnalysis}, now, room.accountIds.length);
  };
  const sample = {accountId: '10', at: now, fen: 60000, paid: 12};
  const ad = make({...base, adSamples: [sample]}, policy);
  assert.equal(ad.source, 'ad');
  assert.equal(ad.costFen, 5000);
  const invalidCost = {...resolveOrderAnalysis({...base, adSamples: [sample]}, policy, now), costFen: 1};
  assert.equal(orderReading({...base, orderAnalysis: invalidCost}, now, 1).costFen, null);
  assert.match(orderProgress(ad)[0], /50%/u);
  assert.match(orderProgress(ad)[1], /高.*5\.00/u);
  const zero = make({...base, adSamples: [{...sample, paid: 0}]}, policy);
  assert.equal(zero.count, 0);
  assert.equal(zero.costFen, null);
  assert.match(zero.reason, /延迟/u);
  const partial = make({...base, accountIds: ['10','11'], adSamples: [sample]}, policy);
  assert.equal(partial.source, 'none');
  assert.match(partial.coverage, /1\/2/u);
  const win = make({...base, adWindow: {from: now-120000, through: now, count: 3, spendFen: 5000, covered: 1, total: 1}}, policy);
  assert.equal(win.scope, 'window');
  assert.equal(win.count, 3);
  assert.deepEqual(orderProgress(win), []);
  const crm = make({...base, adSamples: [sample], ordersAt: now, orderCount: 0, partial: false,
    spendByAccount: [{accountId: '10', at: now, fen: 60000}],
    costBasis: {through: now, firstAt: now, orderCount: 0, spendFen: 60000, unmatchedSpendFen: 0}}, policy);
  assert.equal(crm.source, 'crm');
  assert.equal(crm.count, 0);
  assert.equal(crm.costFen, null);
  assert.deepEqual(orderProgress(crm), []);
  const rows = [ad, zero, partial, win, crm];
  const summary = summarizeOrders(rows.map((_, i) => ({roomId: String(i), status: 'LIVING'})), rows);
  assert.equal(summary.groups.get('ad').quantity, 12n);
  assert.equal(summary.groups.get('ad').spend, 120000n);
  assert.equal(summary.groups.get('crm').quantity, 0n);
  assert.equal(summary.groups.get('crm').spend, 60000n);
  assert.equal(summary.windows, 1);
  assert.equal(summary.covered, 3);
  assert.equal(orderReading({...base, orderCount: 8}, now, 1).source, 'none');
});

test('真实本机中心、客户端与 Chrome 验证企业甲工作台', {timeout: 90_000}, async t => {
  const {chromium} = require(process.env.PLAYWRIGHT_PATH || process.env.PLAYWRIGHT_CORE || 'playwright-core');
  await mkdir(output, {recursive:true, mode:0o700});
  const directory = await mkdtemp(join(output,'run-'));
  const accountIds = demoAccounts.map(({accountId}) => accountId);
  const ids = ['dd-admin-05','dd-viewer-05'];
  const tokens = ids.map(() => randomBytes(32).toString('base64url'));
  const devices = ids.map((id,i) => ({id,tokenHash:createHash('sha256').update(tokens[i]).digest('hex'),accountIds}));
  const close = [];
  t.after(async () => {
    for (const item of close.reverse()) await item.close();
    await rm(directory,{recursive:true,force:true,maxRetries:4});
  });
  const sources = await startDemoSources({now: Date.now, openedAt: Math.floor((Date.now()-1800000)/1000)*1000, standalone:true});
  close.push(sources);
  const center = await startCenter({directory:join(directory,'center'), devices, adminDeviceIds:[ids[0]], adScope:'account',
    ocean:sources.ocean, orders:null, collectionAccountIds:accountIds, intervalMs:1500, anchorLabels:demoAnchorLabels, maintenanceEnabled:true});
  close.push(center);
  await center.center.tick();
  center.center.watch(ids[0],accountIds,accountIds);
  await center.center.tick();
  const clients = [];
  for (const [i, id] of ids.entries()) {
    const client = await startClient({directory:join(directory,id),port:0,centerUrl:center.url,token:tokens[i],gptSource:'local'});
    clients.push(client);
    close.push(client);
  }
  const browser = await chromium.launch({executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless:true, args:['--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  close.push(browser);
  const errors = [], calls = [];
  const page = await browser.newPage({viewport:{width:1440,height:940}, locale:'zh-CN'});
  page.setDefaultTimeout(6500);
  page.on('pageerror', error => errors.push(error.stack));
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/')) calls.push({path:url.pathname,method:req.method(),body:req.postDataJSON(),headers:req.headers()});
  });
  const visible = selector => page.locator(selector).waitFor({state:'visible'});
  const text = selector => page.locator(selector).innerText();
  const snap = async name => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({path:join(output,name+'.png'),fullPage:true});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, name);
  };
  try {
    await page.goto(clients[0].url);
    await visible('#room-grid .room-card[data-source=ad] >> nth=0');
    await visible('[data-page="management"]');
    assert.match(await text('#overview-orders'), /次/u);
    assert.doesNotMatch(await text('body'), /实单未启用|订单未知|订单服务未启用|正式启停|修改预算|修改出价/u);
    await snap('overview');
    await page.click('[data-page="management"]');
    await visible('#order-save');
    await snap('order-settings');
    assert.equal(await page.locator('input[name=mode]:checked').inputValue(),'auto');
    await page.check('input[name=mode][value=ad]');
    await page.fill('#order-cost','45.555');
    await page.click('#order-save');
    assert.match(await text('#order-message'), /小数/u);
    await page.fill('#order-cost','45.15');
    await page.fill('#order-count','30');
    await page.click('#order-save');
    await page.getByText('已保存企业订单数据源设置。').waitFor();
    const saved = calls.find(row => row.path === '/api/order-settings' && row.method === 'POST');
    assert.deepEqual(saved.body,{mode:'ad',targetCostFen:4515,targetCount:30});
    assert.equal(saved.headers['x-orgalpha'],'2.0');
    assert.equal(saved.headers['content-type'],'application/json');
    await page.click('[data-page="live"]');
    await visible('.room-card .order-progress >> nth=0');
    await page.locator('.room-card[data-source=ad]').first().click();
    await visible('#desk-room .order-progress');
    await snap('desk');
    assert.doesNotMatch(await text('body'), /实单未启用|订单未知|订单服务未启用|正式启停|修改预算|修改出价/u);
    assert.ok(await page.locator('[data-room-mode="managed"]').isDisabled());
    assert.ok(await page.locator('#control-tools').isHidden());
    assert.equal(await page.locator('#gpt-connect').isVisible(), true);
    await page.click('#tab-standard');
    await visible('#detail-data button[aria-label^="预演启停"] >> nth=0');
    await page.locator('#detail-data button[aria-label^="预演启停"]').first().click();
    await page.check('#preview-target input[value="false"]');
    await page.click('#preview-submit');
    await page.getByText('未执行',{exact:true}).waitFor();
    await page.click('[data-close="preview-dialog"]');
    await page.click('#open-archive');
    await visible('#archive-dialog');
    await visible('#archive-results');
    assert.match(await text('#archive-results'), /广告归因付费/u);
    assert.doesNotMatch(await text('#archive-dialog'), /undefined|NaN/u);
    await snap('archive');
    await page.click('#archive-close');
    for (const width of [768,390]) {
      await page.setViewportSize({width,height:932});
      await snap('desk-'+width);
    }
    await page.click('#back-overview');
    await snap('overview-390');
    await page.click('[data-page="management"]');
    await visible('#order-save');
    assert.equal(await page.inputValue('#order-cost'),'45.15');
    await snap('order-settings-390');
    await page.fill('#order-cost','');
    await page.fill('#order-count','');
    await page.check('input[name=mode][value=crm]');
    await page.click('#order-save');
    await page.getByText('已保存企业订单数据源设置。').waitFor();
    await page.click('[data-page="live"]');
    await visible('#room-grid .room-card[data-source=none] >> nth=0');
    assert.equal(await text('#overview-orders'), '—');
    assert.match(await text('#room-grid'), /暂无本场企业实单回执/u);
    await page.click('[data-page="management"]');
    await visible('#order-save');
    assert.equal(await page.inputValue('#order-cost'),'');
    assert.equal(await page.inputValue('#order-count'),'');
    await page.check('input[name=mode][value=auto]');
    await page.click('#order-save');
    await page.getByText('已保存企业订单数据源设置。').waitFor();
    assert.deepEqual(calls.filter(row=>row.path==='/api/order-settings' && row.method==='POST').at(-1).body,
      {mode:'auto',targetCostFen:null,targetCount:null});
    await center.center.tick();
    await page.click('[data-page="team"]');
    await page.locator('#workspace-content').getByRole('button', {name:'分配权限'}).first().waitFor();
    assert.match(await text('#workspace-content'),/调控/u);
    assert.match(await text('#workspace-content'),/托管/u);
    await page.click('[data-page="duty"]');
    await page.getByText('当班待处理').waitFor();
    assert.ok(await page.locator('[data-page="safety"]').isVisible());
    assert.doesNotMatch(await text('body'), /实单未启用|订单未知|订单服务未启用|正式启停|修改预算|修改出价/u);
    await page.goto(clients[1].url);
    await page.click('[data-page="management"]');
    await page.getByText(/当前设备仅可查看/u).waitFor();
    assert.ok(await page.locator('#order-fields').evaluate(node => node.disabled && node.matches(':disabled')));
    for (const selector of ['#order-cost','#order-count','input[name="mode"][value="ad"]']) {
      assert.equal(await page.locator(selector).isDisabled(),true);
    }
    assert.equal(await page.locator('#order-save').isVisible(),false);
    assert.equal(await page.locator('[data-page="team"]').isVisible(),false);
    assert.equal(calls.some(row => ['/api/operation','/api/creation','/api/managed','/api/personal'].includes(row.path)),false);
    assert.ok(calls.filter(row=>row.path==='/api/modes').every(row=>row.body.action==='list'));
    assert.ok(calls.filter(row=>row.path==='/api/control').every(row=>row.body.action==='preview'));
    await page.click('[data-page="live"]');
    await page.click('#open-archive');
    await visible('#archive-results');
    assert.match(await text('#archive-results'), /广告归因付费/u);
    await page.click('#archive-close');
    await center.close();
    close.splice(close.indexOf(center),1);
    await page.reload();
    await visible('#connection-notice');
    await page.click('#open-archive');
    await visible('#archive-dialog');
    assert.match(await text('#archive-dialog'), /中心连接或授权目录暂不可用/u);
    assert.equal(await page.locator('#archive-results').isVisible(),false);
    assert.deepEqual(errors,[]);
  } catch(error) {
    console.error(errors, (await text('body')).slice(0,1400));
    await page.screenshot({path:join(output,'failure.png')});
    throw error;
  }
});
