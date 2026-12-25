import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {startCenter} = await load('server');
  const {startClient} = await load('client');
  const {createOceanTransport} = await load('ocean-transport');
  const {createOcean} = await load('ocean');
  const {updateAccount} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {beijingDay} = await import('../' + tenant + '/src/simple/today-live-rooms-time.mjs');
  const appId = (await load('spi-protocol'))[tenant + 'AppId'];

  test(tenant + ' 目录失败时显示待核验，只有后续成功核实为空才显示暂无关联', async t => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'discovery-ui-'));
    const resources = new AsyncDisposableStack();
    t.after(() => resources.disposeAsync());
    resources.defer(() => rm(root, {recursive: true, force: true, maxRetries: 4}));
    const directory = join(root, 'directory');
    await mkdir(directory, {mode: 0o700});
    const id = '930000000000100001', name = '本地目录核验户';
    const db = new DatabaseSync(join(root, 'accounts.sqlite'));
    resources.defer(() => db.close());
    db.exec('CREATE TABLE accounts(accountId TEXT PRIMARY KEY, name TEXT) STRICT');
    db.prepare('INSERT INTO accounts VALUES(?,?)').run(id, name);
    const query = db.prepare('SELECT accountId, name FROM accounts');
    const get = createOceanTransport({socketPath: join(root, 'offline.sock'), appId, root: 'http://127.0.0.1:1/open_api/',
      apiTimeoutMs: 1000, grantTimeoutMs: 1000, maxResponseBytes: 1024});
    const ocean = createOcean({get, collectionAccountIds: [id], readAccounts: async () => query.all()});
    const token = randomUUID();
    const devices = [{id: 'admin', accountIds: [id], tokenHash: createHash('sha256').update(token).digest('hex')}];
    const center = await startCenter({directory: join(root, 'center'), detailDirectory: directory, discoveryDirectory: directory,
      devices, adminDeviceIds: ['admin'], collectionAccountIds: [id], liveSelection: true, ocean, intervalMs: 3_600_000});
    resources.defer(center.close);
    await center.center.tick();
    assert.equal(center.center.health().directoryReady, true);
    const store = createCenterStore(center.db);
    function verifyEmpty(at) {
      const account = store.accounts().find(row => row.accountId === id);
      updateAccount(store, account, 'awemes', [], at, beijingDay(at));
      store.save(account, flags.awemes);
    }
    verifyEmpty(Date.now() - 2 * 86_400_000);
    const generatedAt = Date.now();
    const accounts = [{accountId: id, name, previousName: null, changedAt: null, verifiedAt: null, failed: true, awemes: []}];
    await writeFile(join(directory, 'catalog.json'), JSON.stringify({tenant, generatedAt, expiresAt: generatedAt + 1_200_000,
      accounts}), {mode: 0o600});
    const client = await startClient({directory: join(root, 'client'), port: 0, centerUrl: center.url, token});
    resources.defer(client.close);
    const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ]});
    resources.defer(() => browser.close());
    const page = await browser.newPage({viewport: {width: 1220, height: 800}, serviceWorkers: 'block'});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (!request.url().startsWith(client.url + '/')) errors.push('非本机请求');
      if (request.url().endsWith('/api/workspace') && ['save', 'refresh'].includes(request.postDataJSON().request.action)) {
        errors.push('只读目录产生额外操作');
      }
    });
    await page.goto(client.url);
    await page.locator('#workspace-nav').getByText('主播配置', {exact: true}).click();
    const host = page.locator('#workspace-content .pref-page');
    const panel = host.locator('.pref-discovery');
    await panel.getByText(/企业广告户 1 户/u).click();
    await panel.getByText('最近一次核验失败', {exact: true}).waitFor();
    assert.match(await panel.innerText(), /抖音关联待核验/u);
    assert.doesNotMatch(await panel.innerText(), /暂无抖音关联/u);
    verifyEmpty(Date.now());
    await host.getByRole('button', {name: '重新读取', exact: true}).click();
    await panel.getByText('暂无抖音关联', {exact: true}).waitFor();
    assert.doesNotMatch(await panel.innerText(), /最近一次核验失败|抖音关联待核验/u);
    assert.deepEqual(errors, []);
    assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_selection_audit').get().n, 0);
  });
}
