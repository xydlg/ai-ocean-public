import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, test} from 'node:test';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');

async function open(t, company) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {startClient} = await load('client');
  const {startCenter} = await load('server');
  const {startDemoSources, demoAccounts} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
  const stack = new AsyncDisposableStack();
  t.after(() => stack.disposeAsync());
  const root = await mkdtemp(join(tmpdir(), 'polling-'));
  stack.defer(() => rm(root, {recursive: true, force: true}));
  const source = await startDemoSources({now: Date.now, openedAt: Date.now() - 600_000, standalone: true});
  stack.defer(source.close);
  const token = randomUUID();
  const accountIds = demoAccounts.map(row => row.accountId);
  const device = {id: 'reader', tokenHash: createHash('sha256').update(token).digest('hex'), accountIds, controlAccountIds: []};
  const center = await startCenter({directory: join(root, 'center'), devices: [device], collectionAccountIds: accountIds,
    ocean: source.ocean, intervalMs: 3_600_000});
  stack.defer(center.close);
  await center.center.tick();
  const client = await startClient({directory: join(root, 'client'), port: 0, centerUrl: center.url, token, gptSource: 'local'});
  stack.defer(client.close);
  for (const service of [source, center, client]) assert.equal(new URL(service.url).hostname, '127.0.0.1');
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  stack.defer(() => browser.close());
  const page = await browser.newPage({serviceWorkers: 'block'});
  page.setDefaultTimeout(8_000);
  const errors = [], reads = [];
  const state = client.url + '/api/state';
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => {
    if (new URL(req.url()).origin !== client.url) errors.push('非本机请求');
    if (req.url() === state) reads.push(performance.now());
    if (req.method() !== 'POST') return;
    const {action, request} = req.postDataJSON();
    if (!['list', 'read'].includes(action ?? request?.action)) errors.push(req.url());
  });
  await page.goto(client.url);
  return {page, reads, errors, accountIds, next: timeout => page.waitForResponse(state, {timeout}),
    allow: ids => center.replaceDevices(ids.length ? [{...device, accountIds: ids}] : [])};
}

describe('中心状态重试', {concurrency: true}, () => {
  for (const company of ['orgbravo', 'orgalpha']) {
    test(company + ' 撤权清空后逐步退避，手动重连和网络恢复均立即重读新权限，成功后重置间隔', async t => {
      const {page, reads, errors, accountIds, next, allow} = await open(t, company);
      const cards = page.locator('#room-grid .room-card');
      await cards.first().waitFor();
      allow([]);
      const [denied] = await Promise.all([next(5_000), cards.first().click()]);
      assert.equal(denied.status(), 401);
      await page.locator('#connection-label').getByText('中心已断连').waitFor();
      assert.equal(await cards.count(), 0);
      assert.ok(await page.locator('#refresh').isDisabled());
      for (const wait of [10_000, 20_000]) {
        assert.equal((await next(wait + 5_000)).status(), 401);
        const elapsed = reads.at(-1) - reads.at(-2);
        assert.ok(elapsed >= wait - 100, '实际重试间隔 ' + Math.round(elapsed) + ' 毫秒');
      }
      allow([accountIds[0]]);
      const [recovered] = await Promise.all([next(5_000), page.locator('#reconnect').click()]);
      assert.equal(recovered.status(), 200);
      assert.deepEqual((await recovered.json()).accounts.map(row => row.accountId), [accountIds[0]]);
      await cards.first().waitFor();
      assert.equal((await next(15_000)).status(), 200);
      assert.ok(reads.at(-1) - reads.at(-2) >= 9_900);
      assert.equal(reads.length, 6);
      await page.context().setOffline(true);
      await page.locator('#connection-label').getByText('中心已断连').waitFor();
      assert.ok(await page.locator('#refresh').isDisabled());
      allow([]);
      const [revoked] = await Promise.all([next(5_000), page.context().setOffline(false)]);
      assert.equal(revoked.status(), 401);
      await cards.first().waitFor({state: 'detached'});
      assert.equal((await next(25_000)).status(), 401);
      assert.ok(reads.at(-1) - reads.at(-2) >= 19_900);
      assert.deepEqual(errors, []);
    });
  }
});
