import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {startCenter} = await load('server');
  const {startClient} = await load('client');
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {createOcean} = await load('ocean');
  const {createCoreRead} = await load('ocean-transport');
  const {beijingDay} = await import('../' + company + '/src/simple/today-live-rooms-time.mjs');
  const {preferenceWorkspace, startPreferences} = await import('../' + company + '/scripts/' + company + '-preferences.mjs');

  test(company + ' 旧目录响应兼容，工作台和独立主播配置均在保存前提示覆盖与采样状态', {timeout: 60_000}, async t => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'capacity3886-')));
    const ids = ['388601', '388602'], awemeId = 'live_3886', token = randomUUID();
    const awemes = [{awemeId, name: '本地主播'}];
    const db = new DatabaseSync(':memory:'), source = createCenterStore(db);
    source.directory(ids.map(accountId => ({accountId, name: '本地广告户', awemes})), Date.now());
    const ocean = createOcean({get: createCoreRead({}), readAccounts: async () => source.snapshotAccounts()});
    let center, client, standalone, browser;
    t.after(async () => {
      await browser?.close();
      if (standalone) await new Promise(resolve => standalone.server.close(resolve));
      await client?.close();
      await center?.close();
      db.close();
      await rm(directory, {recursive: true, force: true});
      assert.ok(Object.values(ocean.readStats().paths).every(path => path.requests === 0));
    });
    const generatedAt = Date.now();
    const accounts = ids.map(accountId => ({accountId, name: '本地广告户', awemes, verifiedAt: generatedAt,
      changedAt: null, previousName: null, failed: false}));
    await writeFile(join(directory, 'catalog.json'), JSON.stringify({tenant: company, generatedAt,
      expiresAt: generatedAt + 900_000, accounts}), {mode: 0o600});
    center = await startCenter({directory: join(directory, 'center'), discoveryDirectory: directory, adminDeviceIds: ['admin'],
      devices: [{id: 'admin', accountIds: ids, tokenHash: createHash('sha256').update(token).digest('hex')}],
      collectionAccountIds: ids, liveSelection: true, now: Date.now, intervalMs: 3_600_000, ocean, adScope: 'account'});
    await center.center.tick();
    const store = createCenterStore(center.db), at = Date.now();
    assert.equal(store.accounts().length, ids.length);
    for (const row of store.accounts()) {
      updateAccount(store, row, 'awemes', awemes, at, beijingDay(at));
      store.save(row, flags.awemes);
    }
    const config = {directory, token, centerUrl: center.url};
    const workspace = preferenceWorkspace(config);
    const query = {domain: 'selection', request: {action: 'catalog'}};
    const legacy = await fetch(center.url + '/api/control', {method: 'POST', redirect: 'error', signal: t.signal,
      headers: {'content-type': 'application/json', authorization: 'Bearer ' + token},
      body: JSON.stringify({action: 'workspace', ...query})});
    assert.equal(legacy.status, 200);
    assert.ok(!Object.hasOwn((await legacy.json()).data, 'roomTiming'));
    const {data} = await workspace.dispatch(query, t.signal, {});
    assert.equal(data.roomTiming.samples, 0);
    assert.equal(data.roomTiming.batchSize, company === 'orgbravo' ? 4 : 10);
    const preferences = await workspace.dispatch({domain: 'preferences', request: {action: 'list'}}, t.signal, {});
    assert.equal(preferences.data.candidates[0].awemeId, awemeId);
    assert.deepEqual(preferences.data.roomTiming, data.roomTiming);
    client = await startClient({...config, directory: join(directory, 'client'), gptSource: 'local', port: 0});
    standalone = await startPreferences({...config, port: Number(new URL(client.url).port)}, 0);
    browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--disable-background-networking',
      '--disable-component-update', '--disable-sync', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    for (const origin of [standalone.origin, client.url]) {
      const failures = [];
      const page = await browser.newPage({locale: 'zh-CN', viewport: {width: 390, height: 844}, serviceWorkers: 'block'});
      page.setDefaultTimeout(7000);
      page.on('pageerror', error => failures.push(error.message));
      page.on('response', reply => {
        if (reply.status() >= 400) failures.push(reply.status() + ' ' + new URL(reply.url()).pathname);
      });
      page.on('request', req => {
        const url = new URL(req.url());
        if (url.origin !== origin) failures.push('发出非本地界面请求');
        if (url.pathname !== '/api/workspace') return;
        const {domain, request} = req.postDataJSON();
        if (['selection', 'preferences'].includes(domain) && ['monitor', 'save', 'refresh'].includes(request.action)) {
          failures.push(request.action);
        }
      });
      await page.goto(origin);
      if (origin === client.url) await page.locator('[data-page=preferences]').click();
      await page.getByRole('button', {name: '添加主播', exact: true}).click();
      await page.locator('dialog button.pref-choice').filter({hasText: awemeId}).click();
      const dialog = page.getByRole('dialog', {name: '添加主播并开启监控', exact: true});
      await dialog.getByRole('checkbox', {name: /监控 .*388601$/u}).check();
      await dialog.getByText(/预计首轮覆盖.*仅监控 1 户.*采样不足.*暂停新增托管/u).waitFor();
      await dialog.getByRole('checkbox', {name: /监控 .*388602$/u}).check();
      await dialog.getByText(/预计首轮覆盖.*仅监控 2 户.*采样不足/u).waitFor();
      assert.equal(await dialog.evaluate(node => node.scrollWidth - node.clientWidth), 0);
      if (origin === client.url) {
        await page.keyboard.press('Escape');
        await dialog.waitFor({state: 'hidden'});
        await page.keyboard.press('Escape');
        await page.getByRole('button', {name: '核验关联户'}).click();
        await page.getByRole('checkbox', {name: '抖音号 ' + awemeId}).check();
        await page.getByRole('checkbox', {name: '广告户 ' + ids[0]}).check();
        await page.getByText(/预计首轮覆盖.*仅监控 [12] 户.*采样不足/u).waitFor();
      }
      assert.deepEqual(failures, []);
      await page.close();
    }
    assert.deepEqual((await workspace.dispatch(query, t.signal, {})).data.entries, []);
  });
}
