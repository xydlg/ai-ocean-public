import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');

async function open(t, company) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {startCenter} = await load('server');
  const {startClient} = await load('client');
  const {centerConnection, deviceScope} = await load('client-config');
  const {centerState} = await load('client-center');
  const {createCenterStore, flags} = await load('center-store');
  const {createModePreferences} = await load('room-modes');
  const {createLoopbackWriter} = await load('writer');
  const protocol = await load('spi-protocol');
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
  const stack = new AsyncDisposableStack();
  t.after(() => stack.disposeAsync());
  const root = await mkdtemp(join(tmpdir(), 'mode-preferences-'));
  stack.defer(() => rm(root, {recursive: true, force: true, maxRetries: 3}));
  const accountIds = demoAccounts.slice(0, 2).map(row => row.accountId);
  const roomId = demoAccounts[0].host.roomId;
  const token = randomUUID();
  const device = {id: 'operator', tokenHash: createHash('sha256').update(token).digest('hex'), accountIds, controlAccountIds: accountIds};
  let offset = -10_000;
  const now = () => Date.now() + offset;
  const source = await startDemoSources({now, openedAt: now() - 600_000, standalone: true});
  stack.defer(source.close);
  assert.equal(new URL(source.url).hostname, '127.0.0.1');
  const write = createLoopbackWriter({appId: protocol[company + 'AppId'], now,
    port: Number(new URL(source.url).port), socketPath: join(root, 'disabled.sock')});
  const writable = new Set(accountIds);
  const center = await startCenter({directory: join(root, 'center'), port: 0, devices: [device], write,
    maintenanceEnabled: true, now, canWrite: id => writable.has(id),
    collectionAccountIds: accountIds, ocean: source.ocean, intervalMs: 3_600_000, anchorLabels: demoAnchorLabels,
    ...(company === 'orgbravo' ? {orders: source.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
  stack.defer(center.close);
  stack.defer(() => assert.equal(center.db.prepare('SELECT COUNT(*) AS n FROM td_control_receipt').get().n, 0));
  assert.equal(new URL(center.url).hostname, '127.0.0.1');
  await center.center.tick();
  center.center.watch(device.id, accountIds, accountIds);
  offset = 0;
  await center.center.tick();
  const connection = centerConnection(center.url, token);
  const state = await centerState(connection, t.signal, 'summary');
  const room = state.rooms.find(row => row.roomId === roomId);
  assert.deepEqual(room.accountIds.toSorted(), accountIds.toSorted());
  assert.deepEqual(state.health.managedAccountIds.toSorted(), accountIds.toSorted());
  const directory = join(root, 'client');
  await mkdir(directory, {mode: 0o700});
  const scope = deviceScope(connection, 'personal');
  function save(source, single) {
    const choices = createModePreferences({directory, scope, now: Date.now});
    try {
      const selected = source === 'personal' ? accountIds.slice(0, 1) : accountIds;
      return choices.save(room, source, single ? {roomId, accountId: accountIds[0]} : {roomId, accountIds: selected});
    } finally {
      choices.close();
    }
  }
  const first = save('personal', false);
  const client = await startClient({directory, port: 0, token, centerUrl: center.url, gptSource: 'local'});
  stack.defer(client.close);
  assert.equal(new URL(client.url).hostname, '127.0.0.1');
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  stack.defer(() => browser.close());
  const page = await browser.newPage({viewport: {width: 1280, height: 880}, locale: 'zh-CN', serviceWorkers: 'block'});
  page.setDefaultTimeout(10_000);
  const errors = [], writes = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', reply => {
    if (reply.status() >= 500) errors.push([new URL(reply.url()).pathname, reply.status()]);
  });
  page.on('request', request => {
    const {origin, pathname} = new URL(request.url());
    if (origin !== client.url) errors.push('非本机请求');
    if (request.method() !== 'POST') return;
    const body = request.postDataJSON();
    if (!['list', 'read', 'get', 'status'].includes(body.action ?? body.request?.action)) writes.push({pathname, body});
  });
  const modes = action => page.waitForResponse(res => res.url() === client.url + '/api/modes' &&
    res.request().postDataJSON().action === action);
  async function read() {
    const [reply] = await Promise.all([modes('list'), page.goto(client.url)]);
    assert.equal(reply.status(), 200);
    const result = await reply.json();
    assert.deepEqual(result.rooms, []);
    return result.preferences ?? [];
  }
  const grant = enabled => center.replaceDevices([enabled ? device : {...device, controlAccountIds: []}]);
  async function suspend() {
    assert.ok(createCenterStore(center.db).request(accountIds[1], flags.verifiedDetail));
    const response = await fetch(client.url + '/api/managed', {method: 'POST', redirect: 'error', signal: t.signal,
      headers: {Origin: client.url, ['X-' + company]: '2.0', 'Content-Type': 'application/json'},
      body: JSON.stringify({action: 'start', roomId, accountIds, model: 'no-session-local', targetCostFen: 10_000, targetOrders: 100})});
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    assert.equal(result.sessions[0].state, 'running');
    writable.delete(accountIds[1]);
    return result.sessions[0].runId;
  }
  return {page, read, modes, first, save, grant, errors, writes, roomId, accountIds, suspend};
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 关闭本机后保留选择，恢复需新确认，撤权隐藏，旧窗口不能取消后来的选择', {timeout: 60_000}, async t => {
    const {page, read, modes, first, save, grant, errors, writes, roomId, accountIds, suspend} = await open(t, company);
    const card = page.locator('#room-grid [data-room-id="' + roomId + '"] .room-card');
    const desk = page.locator('#desk-room');
    const dialog = page.locator('#room-goal-dialog[open]');
    const forget = desk.locator('.room-mode-preference button');
    const confirm = page.locator('#room-stop-confirm');
    const cancel = page.locator('#room-stop-cancel');
    async function verify(id, label, action) {
      const [saved] = await read();
      assert.equal(saved.preferenceId, id);
      await card.getByText('监控', {exact: true}).waitFor();
      await card.getByText(label + '待确认').waitFor();
      await card.click();
      await desk.locator('[data-room-mode="monitor"][aria-pressed="true"]').waitFor();
      await desk.getByText('已保留' + label + ' · 待重新确认').waitFor();
      assert.equal(await desk.locator('[data-room-mode][aria-pressed="true"]').count(), 1);
      for (const width of [320, 768, 1280]) {
        await page.setViewportSize({width, height: 880});
        assert.deepEqual(await desk.locator('.room-mode-panel, .room-mode-panel *').evaluateAll(nodes => nodes
          .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1).map(node => node.className)), []);
      }
      if (!action) return;
      await desk.getByRole('button', {name: action, exact: true}).click();
      await dialog.locator('#room-goal-checks').getByText(/请重新确认.*原授权不会自动延续/u).waitFor();
      const scope = await dialog.locator('#room-goal-context').innerText();
      if (id === first) {
        assert.ok(scope.includes(accountIds[0]));
        assert.ok(!scope.includes(accountIds[1]));
      } else assert.match(scope, /全部 2 个关联户/u);
      await dialog.locator('#room-goal-cost').fill('50');
      await dialog.locator('#room-goal-orders').fill('100');
      assert.ok(await dialog.locator('#room-goal-start').isDisabled());
      assert.match(await dialog.locator('#room-goal-message').innerText(), /GPT/u);
      await dialog.locator('#room-goal-cancel').click();
      await forget.click();
      assert.equal(await confirm.innerText(), '确认取消选择');
      await cancel.click();
      assert.deepEqual(writes, []);
    }
    await verify(first, '定期分析', '恢复分析');
    const second = save('managed', false);
    grant(false);
    assert.deepEqual(await read(), []);
    await card.getByText('监控', {exact: true}).waitFor();
    assert.equal(await card.locator('.room-preference-label').count(), 0);
    grant(true);
    await verify(second, '整场托管', '恢复托管');
    const single = save('managed', true);
    await verify(single, '单户托管');
    assert.equal(await desk.getByRole('button', {name: '恢复托管'}).count(), 0);
    assert.match(await desk.locator('.room-mode-hint').innerText(), /重新选择广告对象/u);
    await forget.click();
    const updated = save('creation', true);
    const [rejected] = await Promise.all([modes('forget'), confirm.click()]);
    assert.equal(rejected.status(), 409);
    await page.locator('#room-stop-message').getByText(/已.*变化/u).waitFor();
    await cancel.click();
    await verify(updated, '模板新建托管');
    assert.match(await desk.locator('.room-mode-hint').innerText(), /核对原新建记录/u);
    await forget.click();
    const [done] = await Promise.all([modes('forget'), confirm.click()]);
    assert.equal(done.status(), 200);
    await forget.waitFor({state: 'detached'});
    assert.deepEqual(await read(), []);
    assert.deepEqual(writes, [single, updated].map(preferenceId =>
      ({pathname: '/api/modes', body: {action: 'forget', roomId, preferenceId}})));
    const runId = await suspend();
    const [held] = await read();
    assert.equal(held.waiting, true);
    assert.equal(held.runId, undefined);
    await card.getByText('托管待恢复', {exact: true}).waitFor();
    await card.click();
    await desk.getByText(/原授权待核实.*暂停自动操作/u).waitFor();
    assert.equal(await forget.count(), 0);
    assert.equal(await desk.locator('[data-room-mode][aria-pressed="true"]').count(), 0);
    assert.equal(await desk.locator('[data-room-mode]:enabled').count(), 1);
    assert.ok(!(await desk.innerText()).includes(runId));
    await desk.getByRole('button', {name: '停止托管', exact: true}).click();
    const [stopped] = await Promise.all([modes('stop'), confirm.click()]);
    assert.equal(stopped.status(), 200);
    assert.equal(writes.length, 3);
    assert.deepEqual(writes.at(-1), {pathname: '/api/modes', body: {action: 'stop', roomId, preferenceId: held.preferenceId}});
    await desk.locator('[data-room-mode="monitor"][aria-pressed="true"]').waitFor();
    assert.deepEqual(await read(), []);
    assert.deepEqual(errors, []);
  });
}
