import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, test} from 'node:test';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');

async function open(t, tenant) {
  const {startClient} = await import('../' + tenant + '/src/' + tenant + '/client.mjs');
  const {startCenter} = await import('../' + tenant + '/src/' + tenant + '/server.mjs');
  const {startDemoSources, demoAccounts} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
  const stack = new AsyncDisposableStack();
  t.after(() => stack.disposeAsync());
  const root = await mkdtemp(join(tmpdir(), 'gpt-recovery-'));
  stack.defer(() => rm(root, {recursive: true, force: true}));
  let offset = 0;
  const now = () => Date.now() + offset;
  const source = await startDemoSources({now, openedAt: now() - 600_000, standalone: true});
  stack.defer(source.close);
  const token = randomUUID();
  const accountIds = [demoAccounts[0].accountId];
  const device = {id: 'reader', tokenHash: createHash('sha256').update(token).digest('hex'), accountIds, controlAccountIds: []};
  const center = await startCenter({directory: join(root, 'center'), detailDirectory: root, devices: [device],
    collectionAccountIds: accountIds, now, maintenanceEnabled: true, ocean: source.ocean, intervalMs: 3_600_000});
  stack.defer(center.close);
  await center.center.tick();
  const client = await startClient({directory: join(root, 'client'), port: 0, centerUrl: center.url, token,
    gptSource: 'local', now});
  stack.defer(client.close);
  for (const server of [source, center, client]) assert.equal(new URL(server.url).hostname, '127.0.0.1');
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  stack.defer(() => browser.close());
  const page = await browser.newPage({serviceWorkers: 'block'});
  page.setDefaultTimeout(10_000);
  const errors = [], reads = [], logins = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (!response.ok()) errors.push([new URL(response.url()).pathname, response.status()]);
  });
  await page.context().route(url => url.origin !== client.url, route => route.abort('blockedbyclient'));
  const status = client.url + '/api/gpt', login = status + '/login';
  page.on('request', request => {
    if (request.url() === status) reads.push(performance.now());
    if (request.url() === login) logins.push(request.postDataJSON());
  });
  async function connect(id) {
    const [reply, popup, check] = await Promise.all([page.waitForResponse(login), page.waitForEvent('popup'),
      page.waitForResponse(status), page.locator(id).click()]);
    assert.equal(reply.status(), 200);
    assert.deepEqual(await check.json(), {connected: false, models: [], pending: true});
    const tag = 'x-' + tenant + '-login-id';
    assert.match(reply.headers()[tag], /^[0-9a-f-]{36}$/u);
    assert.equal(reply.headers()[tag], check.headers()[tag]);
    await popup.close();
    const {url} = await reply.json();
    assert.equal(new URL(url).origin, 'https://auth.openai.com');
    await page.locator('#gpt-login-url[href]').waitFor();
    assert.ok(await page.locator('#gpt-login-url').getAttribute('href') === url);
    return url;
  }
  async function load(first) {
    const [reply] = await Promise.all([page.waitForResponse(status), first ? page.goto(client.url) : page.reload()]);
    await page.locator('#open-desk:enabled').click();
    return reply.json();
  }
  async function anotherLogin() {
    const headers = {origin: client.url, ['x-' + tenant]: '2.0', 'content-type': 'application/json'};
    const response = await fetch(login, {method: 'POST', headers, body: '{}', redirect: 'error'});
    assert.equal(response.status, 200);
    return (await response.json()).url;
  }
  async function poll(interval) {
    const reply = await page.waitForResponse(status, {timeout: interval + 5000});
    assert.equal(reply.status(), 200);
    const elapsed = reads.at(-1) - reads.at(-2);
    t.diagnostic('检查间隔 ' + Math.round(elapsed) + ' 毫秒');
    assert.ok(elapsed >= interval - 100 && elapsed < interval + 5000);
    return reply.json();
  }
  async function expire() {
    for (let minute = 0; minute < 5; minute++) {
      offset += 60_000;
      await center.center.tick();
    }
  }
  return {page, load, connect, anotherLogin, poll, errors, logins, expire};
}

async function cancel(url) {
  const auth = new URL(url).searchParams;
  const callback = new URL(auth.get('redirect_uri'));
  assert.equal(callback.hostname, '127.0.0.1');
  callback.search = new URLSearchParams({state: auth.get('state'), error: 'access_denied'});
  const cancelled = await fetch(callback, {redirect: 'error'});
  assert.equal(cancelled.status, 400);
  assert.match(await cancelled.text(), /已取消/u);
}

describe('个人登录恢复', () => {
  for (const tenant of ['orgbravo', 'orgalpha']) {
    test(tenant + ' 刷新后重开原请求，取消和到期均清除旧链接并回到 20 秒检查', {timeout: 110_000}, async t => {
      const {page, load, connect, anotherLogin, poll, errors, logins, expire} = await open(t, tenant);
      const idle = {connected: false, models: []}, waiting = {...idle, pending: true};
      assert.deepEqual(await load(true), idle);
      const link = page.locator('#gpt-login-url');
      const original = await connect('#gpt-connect');
      assert.deepEqual(await load(false), waiting);
      await page.locator('#gpt-status').getByText('等待登录', {exact: true}).waitFor();
      assert.equal(await link.getAttribute('href'), null);
      assert.ok(await page.locator('#gpt-reauthorize').isHidden());
      assert.equal(await page.locator('#gpt-connect').innerText(), '打开登录页');
      assert.ok(await connect('#gpt-connect') === original);
      assert.deepEqual(logins, [{}, {resume: true}]);
      assert.deepEqual(await poll(3000), waiting);
      await cancel(original);
      async function ended() {
        assert.deepEqual(await poll(3000), idle);
        await page.locator('#gpt-status').getByText('未连接', {exact: true}).waitFor();
        assert.ok(await link.isHidden());
        assert.equal(await link.getAttribute('href'), null);
        assert.equal(await page.locator('#gpt-connect').innerText(), '连接 GPT');
        assert.ok(await page.locator('#gpt-reauthorize').isVisible());
        assert.deepEqual(await poll(20_000), idle);
      }
      await ended();
      const next = await connect('#gpt-reauthorize');
      assert.ok(next !== original);
      assert.deepEqual(await poll(3000), waiting);
      await expire();
      await ended();
      assert.deepEqual(await load(false), idle);
      assert.equal(await link.getAttribute('href'), null);
      assert.deepEqual(logins, [{}, {resume: true}, {addAccount: true}]);
      const obsolete = await connect('#gpt-connect');
      await cancel(obsolete);
      const replacement = await anotherLogin();
      assert.ok(replacement !== obsolete);
      assert.deepEqual(await poll(3000), waiting);
      await page.locator('#gpt-login-url[href]').waitFor({state: 'detached'});
      assert.equal(await page.locator('#gpt-connect').innerText(), '打开登录页');
      assert.ok(await connect('#gpt-connect') === replacement);
      assert.deepEqual(logins.slice(-2), [{}, {resume: true}]);
      assert.deepEqual(await load(false), waiting);
      await cancel(replacement);
      const latest = await anotherLogin();
      await Promise.all([page.waitForResponse('**/api/gpt/login'), page.waitForResponse('**/api/gpt'),
        page.locator('#gpt-connect').click()]);
      await page.locator('#gpt-connect:enabled').waitFor();
      assert.equal(await link.getAttribute('href'), null);
      assert.ok(await connect('#gpt-connect') === latest);
      await cancel(latest);
      assert.deepEqual(errors, []);
    });
  }
});
