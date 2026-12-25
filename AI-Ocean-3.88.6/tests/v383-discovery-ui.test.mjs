import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');

async function workstation(t, tenant) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'discovery-ui-'));
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  resources.defer(() => rm(directory, {recursive: true, force: true, maxRetries: 4}));
  const catalog = join(directory, 'directory');
  await mkdir(catalog, {mode: 0o700});
  await cp(new URL('../' + tenant + '/src', import.meta.url), join(directory, 'src'), {recursive: true});
  const source = join(directory, 'src', tenant, 'discovery.mjs');
  const code = await readFile(source, 'utf8');
  const installed = "'/var/lib/ai-ocean-discovery-" + tenant + "'";
  assert.ok(code.includes(installed));
  await writeFile(source, code.replace(installed, JSON.stringify(catalog)));
  const {startCenter} = await import(pathToFileURL(join(directory, 'src', tenant, 'server.mjs')));
  const {startClient} = await import('../' + tenant + '/src/' + tenant + '/client.mjs');
  const {demoAccounts, startDemoSources} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
  const demo = await startDemoSources({now: Date.now, openedAt: Date.now() - 600_000, standalone: true});
  resources.defer(demo.close);
  assert.equal(new URL(demo.url).hostname, '127.0.0.1');
  const accountIds = demoAccounts.map(row => row.accountId);
  const token = randomUUID();
  const devices = [{id: 'admin', accountIds, tokenHash: createHash('sha256').update(token).digest('hex')}];
  const center = await startCenter({directory: join(directory, 'center'), devices, adminDeviceIds: ['admin'],
    collectionAccountIds: accountIds, liveSelection: true, ocean: demo.ocean, intervalMs: 3_600_000});
  resources.defer(center.close);
  assert.equal(new URL(center.url).hostname, '127.0.0.1');
  await center.center.tick();
  const client = await startClient({directory: join(directory, 'client'), port: 0, centerUrl: center.url, token});
  resources.defer(client.close);
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  resources.defer(() => browser.close());
  const page = await browser.newPage({viewport: {width: 360, height: 800}, serviceWorkers: 'block'});
  page.setDefaultTimeout(15_000);
  const requests = [], problems = [];
  page.on('pageerror', error => problems.push(error.message));
  page.on('request', request => {
    if (!request.url().startsWith(client.url + '/')) problems.push('非本机请求');
    if (request.url().endsWith('/api/workspace')) requests.push(request.postDataJSON());
  });
  resources.defer(() => assert.deepEqual(problems, []));
  await page.goto(client.url);
  const open = () => page.locator('#workspace-nav').getByText('主播配置', {exact: true}).click();
  const root = page.locator('#workspace-content .pref-page');
  const button = name => root.getByRole('button', {name, exact: true});
  const response = action => page.waitForResponse(reply => reply.url().endsWith('/api/workspace') &&
    reply.request().postDataJSON().request.action === action);
  return {page, root, open, button, response, requests, demoAccounts, center, file: join(catalog, 'catalog.json')};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 企业目录自动分页且搜索不联网，历史关联须经单户核验后才可选择，项目外仅提示', async t => {
    const {page, root, open, button, response, requests, demoAccounts, center, file} = await workstation(t, tenant);
    const generatedAt = Date.now();
    const [first, second] = demoAccounts;
    const {awemeId, name} = first.host;
    const blank = {previousName: null, changedAt: null, failed: false, verifiedAt: null, awemes: []};
    const accounts = Array.from({length: 50}, (_, i) => ({...blank, accountId: String(72000 + i), name: '其他账户' + i}));
    accounts[0] = {...accounts[0], name: '项目外测试户', changedAt: generatedAt,
      verifiedAt: generatedAt, awemes: [{awemeId: 'outside', name: '项目外历史昵称'}]};
    accounts.push({...blank, name: first.name, accountId: first.accountId, changedAt: generatedAt,
      previousName: '旧名称甲', verifiedAt: generatedAt, awemes: [{awemeId, name}]});
    accounts.push({...blank, name: second.name, accountId: second.accountId, failed: true,
      verifiedAt: generatedAt, awemes: [{awemeId, name}]});
    await writeFile(file, JSON.stringify({tenant, generatedAt, expiresAt: generatedAt + 1_200_000, accounts}), {mode: 0o600});
    await open();
    const panel = root.locator('.pref-discovery');
    await panel.getByText(/企业广告户 52 户/u).waitFor();
    assert.match(await panel.innerText(), /新户 1 .*改名 1 .*待纳入 50/u);
    const reads = () => requests.filter(row => row.request.action === 'discover').map(row => row.request);
    assert.deepEqual(reads().map(row => row.page), [1, 2]);
    assert.deepEqual(reads()[0], {action: 'discover', page: 1});
    assert.match(reads()[1].version, /^[0-9a-f]{64}$/u);
    const filter = root.locator('.pref-controls input');
    for (const text of [name, ' @' + awemeId.toUpperCase() + ' ', first.name, first.accountId, '旧名称甲']) {
      await filter.fill(text);
      await panel.getByText(first.accountId, {exact: true}).waitFor();
      assert.match(await panel.innerText(), /已改名.*旧名称甲[\s\S]*历史关联待核验/u);
    }
    await filter.fill('@outside');
    assert.match(await panel.innerText(), /项目外 · 待纳入/u);
    assert.equal(await panel.getByRole('button').count(), 0);
    await button('添加主播').click();
    const picker = root.getByRole('dialog', {name: '添加主播', exact: true});
    const search = picker.getByRole('searchbox');
    assert.equal(await search.inputValue(), '@outside');
    assert.equal(await picker.locator('button.pref-choice, .pref-discovery-row button').count(), 0);
    await search.fill('@' + awemeId);
    assert.equal(await picker.locator('button.pref-choice').count(), 0);
    assert.equal(await picker.locator('.pref-discovery-row').count(), 2);
    assert.match(await picker.innerText(), /最近一次核验失败/u);
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({width, height: 800});
      assert.equal(await picker.evaluate(node => node.scrollWidth - node.clientWidth), 0);
    }
    assert.equal(reads().length, 2);
    assert.ok(!requests.some(row => row.request.action === 'refresh'));
    const verify = picker.getByRole('button', {name: '核验广告户 ' + first.accountId});
    center.center.requestAwemeRefresh([demoAccounts[2].accountId]);
    await verify.click();
    await picker.getByText(/中心正在核验其他请求/u).waitFor();
    assert.ok(!requests.some(row => row.request.action === 'refresh'));
    await center.center.tick();
    const reply = response('refresh');
    await verify.dblclick();
    assert.equal((await reply).status(), 200);
    await center.center.tick();
    await picker.getByText(/核验完成/u).waitFor();
    assert.deepEqual(requests.filter(row => row.request.action === 'refresh'),
      [{domain: 'selection', request: {action: 'refresh', accountIds: [first.accountId]}}]);
    assert.equal(requests.filter(row => row.domain === 'preferences' && row.request.action === 'list').length, 2);
    assert.equal(await search.inputValue(), '@' + awemeId);
    const ready = picker.locator('button.pref-choice').filter({hasText: awemeId});
    assert.equal(await ready.count(), 1);
    assert.equal(await picker.locator('.pref-discovery-row').count(), 1);
    await search.fill('旧名称甲');
    assert.deepEqual((await picker.locator('button.pref-choice .pref-sub').allTextContents()).sort(),
      [awemeId, 'demo_qiuyue'].sort());
    assert.match(await ready.innerText(), /1 个关联户/u);
    await ready.click();
    const dialog = root.getByRole('dialog', {name: '添加主播并开启监控'});
    await dialog.waitFor();
    assert.equal(await dialog.getByRole('checkbox', {checked: true}).count(), 0);
    assert.ok(await button('确认添加').isDisabled());
    assert.match(await dialog.locator('.pref-choice').filter({hasText: second.accountId}).innerText(), /未关联/u);
    await dialog.getByRole('searchbox').fill('旧名称甲');
    assert.deepEqual(await dialog.getByRole('checkbox').evaluateAll(items => items.map(item => item.value)), [first.accountId]);
    await dialog.getByRole('button', {name: '取消'}).click();
    await picker.getByRole('button', {name: '取消'}).click();
    await rm(file);
    const missing = response('discover');
    await button('重新读取').click();
    assert.equal((await missing).status(), 503);
    await panel.waitFor({state: 'hidden'});
    await button('添加主播').click();
    await search.fill('@' + awemeId);
    await ready.waitFor();
    assert.ok(!requests.some(row => ['monitor', 'save'].includes(row.request.action)));
    assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_selection_audit').get().n, 0);
  });
}
