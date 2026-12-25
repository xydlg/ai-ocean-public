import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

async function environment(t, company, complete) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {startCenter} = await load('server');
  const {startClient} = await load('client');
  const {createOcean} = await load('ocean');
  const {demoAccounts, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'selection-' + company + '-'));
  const ids = demoAccounts.map(item => item.accountId);
  const accountIds = complete ? ids : [...Array.from({length: 59}, (_, i) => String(81000 + i)), ...ids];
  const tokens = {admin: randomUUID(), viewer: randomUUID()};
  const devices = Object.entries(tokens).map(([id, token]) => ({
    id, accountIds, tokenHash: createHash('sha256').update(token).digest('hex'),
  }));
  let source, server, business, browser;
  const paths = [];
  const clients = [], failures = [];
  t.after(async () => {
    await browser?.close();
    for (const client of clients) await client.close();
    await server?.close();
    await source?.close();
    await rm(directory, {recursive: true, force: true});
    assert.deepEqual(failures, []);
  });
  source = await startDemoSources({now: Date.now, openedAt: Date.now() - 600_000, standalone: true, observe: path => paths.push(path)});
  const ocean = createOcean({collectionAccountIds: accountIds, businessAccountIds: () => [...business.ids()],
    scopeVersion: () => business.version(), async get(path, params, signal) {
      const url = new URL(path, source.url);
      assert.equal(url.hostname, '127.0.0.1');
      url.searchParams.set('params', JSON.stringify(params));
      const response = await fetch(url, {signal, redirect: 'error'});
      assert.equal(response.status, 200);
      return response.json();
    }});
  server = await startCenter({directory: join(directory, 'center'), devices, adminDeviceIds: ['admin'],
    collectionAccountIds: accountIds, liveSelection: true, ocean, intervalMs: 3_600_000,
    bindBusiness: value => { business = value; }});
  const tick = () => server.center.tick();
  await tick();
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
  browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  async function open(role, width) {
    const client = await startClient({directory: join(directory, role), centerUrl: server.url, port: 0, token: tokens[role]});
    clients.push(client);
    const page = await browser.newPage({viewport: {width, height: 800}, serviceWorkers: 'block'});
    page.setDefaultTimeout(7000);
    const requests = [];
    page.on('pageerror', error => failures.push(error.message));
    page.on('request', req => {
      if (!req.url().startsWith(client.url + '/')) failures.push('非本机请求');
      if (req.url().endsWith('/api/workspace')) requests.push(req.postDataJSON());
    });
    await page.goto(client.url);
    const nav = page.locator('#workspace-nav');
    await nav.locator('[aria-current="page"]').waitFor();
    const root = page.locator('#workspace-content');
    const button = name => root.getByRole('button', {name, exact: true});
    const check = name => root.getByRole('checkbox', {name, exact: true});
    const post = (domain, request) => page.evaluate(async ({company, domain, request}) => {
      const res = await fetch('/api/workspace', {method: 'POST', headers: {
        ['x-' + company]: '2.0', 'content-type': 'application/json'}, body: JSON.stringify({domain, request})});
      return {status: res.status, ...await res.json()};
    }, {company, domain, request});
    const select = request => post('selection', request);
    return {page, root, nav, button, check, requests, select, post};
  }
  return {ids, open, tick, server, devices, paths};
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 新库首次读目录可按户名片段检索，输入、清空和精确匹配不调用上游', async t => {
    const {ids: [a, b], open, paths, server} = await environment(t, company, true);
    const {root, nav, button, requests} = await open('admin', 360);
    await nav.getByText('主播配置').click();
    await root.locator('.pref-empty:visible').waitFor();
    await button('核验关联户').click();
    const lookup = root.locator('.selection-lookup');
    await lookup.locator('summary').click();
    const before = [...paths];
    const query = lookup.getByRole('searchbox');
    const picker = lookup.getByRole('combobox');
    await query.fill('春禾');
    assert.deepEqual(await picker.locator('option:not([value=""])').evaluateAll(items => items.map(item => item.value)), [a, b]);
    assert.equal(await picker.inputValue(), '');
    assert.ok(await button('核验指定户').isDisabled());
    await query.fill('  协投  ');
    assert.equal(await picker.inputValue(), b);
    assert.match(await lookup.locator('p').innerText(), /春禾协投/u);
    assert.ok(await lookup.getByText('下一页').isHidden());
    await query.clear();
    assert.equal(await picker.inputValue(), '');
    await query.fill(a);
    assert.equal(await picker.inputValue(), a);
    assert.deepEqual(paths, before);
    assert.ok(!requests.some(({request}) => ['refresh', 'save'].includes(request.action)));
    assert.equal(server.db.prepare('SELECT count(*) AS n FROM td_selection_audit').get().n, 0);
  });

  test(company + ' 空清单从管理员入口查找无历史名候选，翻页定向核验，切主播后仅提交当前勾选', async t => {
    const {ids: [a, b, c], open, tick, server} = await environment(t, company);
    const {page, root, nav, button, check, requests, select} = await open('admin', 360);
    const catalog = (await select({action: 'catalog'})).data;
    assert.equal(catalog.accounts.length, 62);
    assert.equal(catalog.accounts.find(row => row.accountId === b).name, b);
    assert.deepEqual(catalog.entries, []);
    await nav.getByText('主播配置').click();
    await root.locator('.pref-empty:visible').waitFor();
    assert.equal(await button('核验关联户').count(), 1, await root.innerText());
    await button('核验关联户').click();
    const lookup = root.locator('.selection-lookup');
    await lookup.locator('summary').click();
    const query = lookup.getByRole('searchbox');
    const picker = lookup.getByRole('combobox');
    const verify = button('核验指定户');
    const choices = () => picker.locator('option:not([value=""])').count();
    assert.equal(await choices(), 60);
    await lookup.getByText('下一页').click();
    assert.equal(await choices(), 2);
    await picker.selectOption(b);
    assert.ok(await lookup.getByText('下一页').isDisabled());
    await lookup.getByText('上一页').click();
    assert.ok(await verify.isDisabled());
    await lookup.getByText('下一页').click();
    await picker.selectOption(b);
    assert.match(await lookup.locator('p').innerText(), /账户名未记录/u);
    assert.equal((await lookup.locator('p').innerText()).split(b).length, 2);
    await query.fill('查无此户');
    assert.equal(await choices(), 0);
    assert.ok(await verify.isDisabled());
    await query.fill('  ' + b + '  ');
    assert.equal(await picker.inputValue(), b);
    await query.clear();
    assert.equal(await choices(), 60);
    assert.ok(await verify.isDisabled());
    await query.fill(b);
    assert.ok(!requests.some(({request}) => request.action === 'refresh'));
    await verify.dblclick();
    await root.locator('.selection-progress').filter({hasText: '排队 1 户'}).waitFor();
    await tick();
    const spring = 'demo_chunhe', autumn = 'demo_qiuyue';
    await check('抖音号 ' + spring).check();
    await check('广告户 ' + b).check();
    assert.deepEqual(requests.filter(({request}) => request.action === 'refresh'),
      [{domain: 'selection', request: {action: 'refresh', accountIds: [b]}}]);
    await query.fill(a);
    await verify.click();
    await root.locator('.selection-progress').filter({hasText: '排队 1 户'}).waitFor();
    await tick();
    await root.locator('button[data-aweme-id="' + autumn + '"]').click();
    assert.equal(await check('广告户 ' + b).count(), 0);
    assert.ok(!await check('广告户 ' + a).isChecked());
    await check('抖音号 ' + autumn).check();
    await check('广告户 ' + a).check();
    await button('仅看已选').click();
    const accountFilter = root.getByRole('searchbox', {name: '筛选广告户'});
    await accountFilter.fill(a);
    await root.getByRole('searchbox', {name: '搜索抖音号'}).fill('@' + spring);
    assert.equal(await accountFilter.inputValue(), '');
    assert.equal(await button('仅看已选').getAttribute('aria-pressed'), 'false');
    assert.ok(await check('广告户 ' + b).isChecked());
    assert.ok(!await check('广告户 ' + a).isChecked());
    assert.equal(await check('广告户 ' + c).count(), 0);
    assert.equal(await root.evaluate(node => node.scrollWidth - node.clientWidth), 0);
    const reply = page.waitForResponse(res => res.url().endsWith('/api/workspace') &&
      res.request().postDataJSON().request.action === 'save');
    await button('保存当前抖音号').dblclick();
    assert.equal((await reply).status(), 200);
    const entry = {awemeId: spring, enabled: true, accountIds: [b]};
    assert.deepEqual(requests.filter(({request}) => request.action === 'save'),
      [{domain: 'selection', request: {action: 'save', version: 0, ...entry}}]);
    assert.deepEqual((await select({action: 'list'})).data, {version: 1, entries: [entry]});
    assert.equal(server.db.prepare('SELECT count(*) AS n FROM td_selection_audit').get().n, 1);
    const viewer = await open('viewer', 1280);
    assert.ok(await viewer.nav.locator('[data-page="preferences"]').isHidden());
    assert.equal(await viewer.nav.getByRole('button', {name: '主播配置'}).count(), 0);
    assert.ok(!viewer.requests.some(({domain}) => ['preferences', 'selection'].includes(domain)));
    assert.equal((await viewer.select({action: 'catalog'})).status, 403);
    assert.equal((await viewer.select({action: 'save', version: 1, ...entry})).status, 403);
    assert.equal((await viewer.post('preferences', {action: 'list'})).status, 403);
    assert.equal((await select({action: 'save', version: 1, ...entry, enabled: false})).status, 200);
    await tick();
    await page.reload();
    await nav.getByText('主播配置').click();
    await root.locator('tr[data-aweme-id="' + spring + '"] .pref-monitor').getByText('已暂停').waitFor();
    await button('核验关联户').click();
    await root.locator('button[data-aweme-id="' + spring + '"]').click();
    assert.ok(!await check('抖音号 ' + spring).isChecked());
    assert.ok(await check('广告户 ' + b).isChecked());
  });

  test(company + ' 凭据失效后重新授权同设备，不复用先前未提交的勾选', async t => {
    const {ids: [a, b, c], open, tick, server, devices} = await environment(t, company);
    const {page, root, nav, button, check, select} = await open('admin', 1280);
    assert.equal((await select({action: 'refresh', accountIds: [a, b, c]})).status, 200);
    await tick();
    const awemeId = 'demo_chunhe';
    assert.equal((await select({action: 'save', version: 0, awemeId, enabled: true, accountIds: [a]})).status, 200);
    await tick();
    await page.reload();
    await nav.getByText('主播配置').click();
    await button('核验关联户').click();
    await root.locator('button[data-aweme-id="' + awemeId + '"]').click();
    await check('广告户 ' + b).check();
    assert.ok(await button('保存当前抖音号').isEnabled());
    server.replaceDevices(devices.filter(row => row.id !== 'admin'), null, {adminDeviceIds: [], stopLossAccountIds: []});
    const failure = page.waitForResponse(res => res.url().endsWith('/api/workspace') &&
      res.request().postDataJSON().domain === 'selection');
    await button('核验广告户 ' + a).click();
    assert.equal((await failure).status(), 401);
    await nav.locator('[aria-current="page"]').filter({hasText: '直播投放'}).waitFor();
    assert.equal(await root.innerHTML(), '');
    assert.equal(server.db.prepare('SELECT count(*) AS n FROM td_selection_audit').get().n, 1);
    server.replaceDevices(devices, null, {adminDeviceIds: ['admin'], stopLossAccountIds: []});
    assert.equal((await select({action: 'save', version: 1, awemeId: 'demo_yunfan', enabled: true, accountIds: [c]})).status, 200);
    await tick();
    const setup = nav.getByText('主播配置');
    await setup.waitFor({timeout: 16_000});
    await setup.click();
    await button('核验关联户').click();
    await root.locator('button[data-aweme-id="' + awemeId + '"]').click();
    assert.ok(await check('广告户 ' + a).isChecked());
    assert.ok(!await check('广告户 ' + b).isChecked());
    assert.ok(await button('保存当前抖音号').isDisabled());
  });

  test(company + ' 已返回的真实目录在设备授权到期后才到达页面，禁止回填', {timeout: 15_000}, async t => {
    const {open, server, devices} = await environment(t, company);
    const expiresAt = Date.now() + 3200;
    server.replaceDevices(devices.map(device => ({...device, expiresAt})), null,
      {adminDeviceIds: ['admin'], stopLossAccountIds: []});
    const {page, root, nav, button} = await open('admin', 1280);
    await nav.getByText('主播配置').click();
    await root.locator('.pref-empty:visible').waitFor();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Fetch.enable', {patterns: [{urlPattern: '*/api/workspace', requestStage: 'Response'}]});
    const response = new Promise(resolve => cdp.once('Fetch.requestPaused', resolve));
    await button('核验关联户').click();
    const {request, requestId, responseStatusCode} = await response;
    assert.equal(responseStatusCode, 200);
    assert.deepEqual(JSON.parse(request.postData), {domain: 'selection', request: {action: 'catalog'}});
    assert.ok(Date.now() < expiresAt);
    await delay(expiresAt - Date.now() + 100);
    await cdp.send('Fetch.continueResponse', {requestId});
    await cdp.detach();
    await nav.locator('[aria-current="page"]').filter({hasText: '直播投放'}).waitFor({timeout: 2000});
    assert.equal(await root.innerHTML(), '');
    assert.ok(await nav.locator('[data-page="preferences"]').isHidden());
    assert.equal(server.db.prepare('SELECT count(*) AS n FROM td_selection_audit').get().n, 0);
  });
}
