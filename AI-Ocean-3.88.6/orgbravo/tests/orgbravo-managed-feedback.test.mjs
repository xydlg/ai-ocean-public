import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {startClient} from '../src/orgbravo/client.mjs';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {createOceanTransport} from '../src/orgbravo/ocean-transport.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';

const options = {timeout: 30_000, skip: !process.env.PLAYWRIGHT_PATH && '设置 PLAYWRIGHT_PATH 运行浏览器验收'};

test('整场托管只填写两项目标，按场次和完整户集跟踪回执，兼容旧单户托管', options, async t => {
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const root = await mkdtemp(join(tmpdir(), 'td-managed-feedback-'));
  const token = randomUUID();
  const errors = [];
  let center, client, browser;
  t.after(async () => {
    for (const service of [browser, client, center]) await service?.close();
    await rm(root, {recursive: true, force: true});
    assert.deepEqual(errors, []);
  });
  const get = createOceanTransport({socketPath: join(root, 'unconfigured.sock'), appId: orgbravoAppId,
    root: 'http://127.0.0.1:0/open_api/', apiTimeoutMs: 1000, grantTimeoutMs: 1000, maxResponseBytes: 65536});
  const devices = [{id: 'readonly', tokenHash: createHash('sha256').update(token).digest('hex'), accountIds: []}];
  center = await startCenter({directory: join(root, 'center'), devices, collectionAccountIds: ['456', '654'], ocean: createOcean({get})});
  client = await startClient({directory: join(root, 'client'), port: 0, centerUrl: center.url, token});
  browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page = await browser.newPage({serviceWorkers: 'block'});
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (!request.url().startsWith(client.url + '/') || /\/api\/(managed|operation|control|creation)$/u.test(request.url())) {
      errors.push(request.url());
    }
  });
  const state = page.waitForResponse(client.url + '/api/state');
  await page.goto(client.url);
  const response = await state;
  assert.equal(response.status(), 200);
  const {health: {desktop}, controlAccountIds} = await response.json();
  assert.deepEqual(controlAccountIds, []);
  assert.deepEqual(desktop, {browser: null, prepared: 0, pending: 0});
  const form = page.locator('#room-goal-form');
  assert.deepEqual(await form.locator('input, select, textarea').evaluateAll(nodes => nodes.map(node => node.id)),
    ['room-goal-cost', 'room-goal-orders']);
  assert.deepEqual(await form.locator('button').allTextContents(), ['取消', '确定']);
  assert.equal(await page.locator('#managed-dialog :is(input, select, textarea)').count(), 0);
  const checks = await page.evaluate(async () => {
    const {managedActivity, sessionRecord} = await import('/app.js');
    const running = {roomId: '123', accountId: '456', state: 'running', actions: 1, maxActions: 3,
      expiresAt: Date.now() + 240_000, nextAt: Date.now() + 120_000, message: '正在分析本场消耗和实单。'};
    const stopped = {...running, state: 'stopped', nextAt: null, message: '本场托管授权已到期。'};
    const error = {...running, state: 'error', nextAt: null, message: '中心托管授权已过期，请重新授权。'};
    const status = record => sessionRecord(record, false).textContent;
    const whole = {roomId: running.roomId, accountIds: ['456', '654'], runId: '1001', state: 'running', actions: 11,
      expiresAt: null, nextAt: running.nextAt, message: '正在分析本场消耗、实单和各户广告。'};
    const done = {...whole, accountIds: ['654', '456'], state: 'stopped', nextAt: null, message: '本场托管已停止。'};
    return {
      whole: [whole, done].map(status),
      finished: managedActivity([whole], [done]),
      changed: managedActivity([whole], [{...done, roomId: '321'}, {...done, accountIds: ['456']},
        {...done, accountIds: ['456', '555']}, {...done, runId: '1002'}, stopped]),
      active: managedActivity([], [running]), ended: managedActivity([running], [stopped]),
      failed: managedActivity([running], [error]), repeated: managedActivity([stopped], [stopped]),
      unrelated: managedActivity([running], [{...stopped, roomId: '321'}, {...stopped, accountId: '654'},
        {...stopped, expiresAt: stopped.expiresAt + 1}]),
      messages: [running, stopped, error].map(status),
    };
  });
  assert.match(checks.whole[0], /托管中.*停止托管.*456、654.*已操作 11 次.*下次检查.*整场托管至本场下播.*正在分析/u);
  assert.match(checks.whole[0], /中心租约待核实.*未附加放量授权.*独立止损状态待核实/u);
  assert.match(checks.whole[1], /已停止.*654、456.*已操作 11 次.*本场托管已停止/u);
  assert.doesNotMatch(checks.whole[1], /下次检查|停止托管/u);
  assert.equal(checks.finished.running, false);
  assert.deepEqual(checks.finished.finished.map(item => item.accountIds), [['654', '456']]);
  assert.deepEqual(checks.changed, {finished: [], running: false});
  assert.deepEqual(checks.active, {finished: [], running: true});
  assert.equal(checks.ended.running, false);
  assert.equal(checks.ended.finished[0].state, 'stopped');
  assert.equal(checks.failed.running, false);
  assert.equal(checks.failed.finished[0].state, 'error');
  assert.deepEqual(checks.repeated, {finished: [], running: false});
  assert.deepEqual(checks.unrelated, {finished: [], running: false});
  assert.match(checks.messages[0], /托管中.*已操作 1 \/ 3 次.*下次检查.*正在分析/u);
  assert.match(checks.messages[1], /已停止.*本场托管授权已到期/u);
  assert.match(checks.messages[2], /托管异常.*中心托管授权已过期/u);
  for (const message of checks.messages.slice(1)) assert.doesNotMatch(message, /下次检查|停止托管/u);
});
