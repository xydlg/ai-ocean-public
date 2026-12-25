import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createChatGPT} from '../src/dashboard/chatgpt.mjs';
import {resource, shareScope} from '../src/dashboard/chatgpt-protocol.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '请用项目离线沙箱和 Playwright 运行 Chromium 验收', timeout: 60_000};
let browser;
test.before(async () => {
  if (!offline) return;
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
});
test.after(async () => browser?.close());

const [shared, second] = demoAccounts;
const accounts = [shared.accountId, second.accountId];
const primary = shared.host.roomId;
const model = 'offline-analysis';
const card = (page, id) => page.locator('#room-grid .room-item[data-room-id="' + id + '"] > button.room-card');
const room = (page, id) => page.locator('#desk-room .room-item[data-room-id="' + id + '"]');
const mode = (page, id, name) => room(page, id).locator('input[type="button"][data-room-mode="' + name + '"]');
const history = (page, id) => room(page, id).locator('[data-room-creation-history]');

function localSession(directory) {
  createChatGPT({directory}).close();
  const db = new DatabaseSync(join(directory, 'chatgpt', 'session.sqlite'));
  try {
    const session = {access: randomUUID(), scopes: [shareScope], expires: Date.now() + 600_000,
      catalog: {at: Date.now(), slugs: [model]}};
    db.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)')
      .run('local-test', 'isolated', 'test@example.invalid', JSON.stringify(session));
    db.prepare('UPDATE local_host SET selected=? WHERE id=1').run('local-test');
  } finally { db.close(); }
}

async function fixture(t, role) {
  const root = await mkdtemp(join(tmpdir(), 'td-room-modes-'));
  const token = randomUUID(), failures = [], posts = [], requests = [];
  const devices = [{id: role, tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: accounts, controlAccountIds: role === 'operator' ? accounts : []}];
  let source, center, client, context;
  const receiver = createServer((req, res) => {
    req.resume();
    requests.push(res);
  });
  t.after(async () => {
    const errors = [];
    for (const service of [context, client, center, source]) {
      try { await service?.close(); }
      catch (error) { errors.push(error); }
    }
    receiver.closeAllConnections();
    await new Promise(resolve => receiver.close(resolve));
    await rm(root, {recursive: true, force: true, maxRetries: 3});
    assert.deepEqual([...failures, ...errors], []);
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const chatFetch = (url, init) => {
    assert.equal(url, resource + '/responses');
    return fetch('http://127.0.0.1:' + receiver.address().port, {...init, redirect: 'error'});
  };
  source = await startDemoSources({now: Date.now, openedAt: Date.now() - 240_000, standalone: true});
  const write = createLoopbackWriter({appId: orgbravoAppId, port: 1, socketPath: join(root, 'disabled.sock'), now: Date.now});
  center = await startCenter({directory: join(root, 'center'), devices, write, collectionAccountIds: accounts,
    adminDeviceIds: role === 'admin' ? [role] : [],
    ocean: source.ocean, orders: source.orders, anchorLabels: demoAnchorLabels, orderNames: demoAnchorLabels, intervalMs: 3_600_000});
  await center.center.tick();
  const store = createCenterStore(center.db);
  const account = store.accounts().find(row => row.accountId === shared.accountId);
  const alternate = account.data.rooms.rows.find(row => row.status === 'PAUSE');
  const other = alternate.roomId;
  function setStatus(status) {
    alternate.status = status;
    alternate.endedAt = status === 'END' ? Date.now() : null;
    alternate.observedAt = Date.now();
    store.save(account, 0);
  }
  setStatus('LIVING');
  const directory = join(root, 'client');
  client = await startClient({directory, port: 0, token, centerUrl: center.url, chatFetch});
  localSession(directory);
  context = await browser.newContext({serviceWorkers: 'block', viewport: {width: 1440, height: 900}});
  context.setDefaultTimeout(8000);
  context.on('request', request => {
    if (!request.url().startsWith(client.url + '/')) failures.push('存在本机工作台以外的请求');
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (request.headers()['x-orgbravo'] !== '2.0') failures.push('请求缺少企业乙工作台标识');
    const input = request.postDataJSON();
    if (['/api/control', '/api/operation', '/api/inspection', '/api/analyze'].includes(path) ||
        path === '/api/creation' && input.action !== 'list') failures.push(path);
    posts.push({path, ...input});
  });
  async function open() {
    const page = await context.newPage();
    page.on('pageerror', error => failures.push(error.message));
    const [state] = await Promise.all([page.waitForResponse(client.url + '/api/state'), page.goto(client.url)]);
    assert.equal(state.headers()['x-orgbravo-modes'], '1');
    await badge(page, primary, '监控');
    assert.ok(await page.locator('#live-overview').isVisible());
    assert.ok(await page.locator('#live-desk').isHidden());
    return page;
  }
  const pending = expected => t.waitFor(() => assert.deepEqual(requests.map(res => !res.destroyed), expected), {timeout: 5000});
  return {open, center, other, setStatus, posts, pending};
}

async function badge(page, id, label) {
  const entry = card(page, id).locator('.room-entry');
  await entry.getByText(label, {exact: true}).waitFor();
  assert.equal(await entry.locator('.tag').innerText(), label);
}

async function current(page, id) {
  await room(page, id).locator('div.room-card').waitFor();
  assert.ok(await page.locator('#live-overview').isHidden());
  assert.equal(await page.locator('#desk-room .room-item').count(), 1);
  assert.equal(await page.locator('#desk-switch').inputValue(), id);
}

async function enter(page, id) {
  await card(page, id).click();
  await page.locator('#gpt-status').getByText('已连接', {exact: true}).waitFor();
  await current(page, id);
}

async function pressed(page, id, expected) {
  const inputs = room(page, id).locator('[data-room-mode][aria-pressed="true"]');
  await room(page, id).locator('[data-room-mode="' + expected + '"][aria-pressed="true"]').waitFor();
  assert.equal(await inputs.count(), 1);
}

async function observe(page, path, action, perform) {
  const [response] = await Promise.all([
    page.waitForResponse(reply => new URL(reply.url()).pathname === path && reply.request().postDataJSON().action === action),
    perform(),
  ]);
  return {status: response.status(), input: response.request().postDataJSON(), result: await response.json()};
}

const submit = (control, path, action) => observe(control.page(), path, action, () => control.click());

async function goals(page, id, name) {
  await mode(page, id, name).click();
  const panel = page.locator('#room-goal-dialog[open]');
  await panel.waitFor();
  await current(page, id);
  assert.ok((await panel.locator('#room-goal-context').innerText()).includes(id));
  assert.deepEqual(await panel.locator('input,select,textarea').evaluateAll(nodes => nodes.map(node => node.id)),
    ['room-goal-cost', 'room-goal-orders']);
  assert.equal(await panel.getByRole('button').count(), 2);
  assert.equal(await page.locator('#gpt-model,#analysis-selected,#goal,#managed-account,#managed-consent').count(), 0);
  const start = panel.getByRole('button', {name: '确定', exact: true});
  await panel.locator('#room-goal-cost').fill(name === 'managed' ? '50' : '60.01');
  await panel.locator('#room-goal-orders').fill('100');
  assert.ok(await start.isEnabled());
  return start;
}

async function records(page) {
  const {status, result} = await submit(page.locator('#open-managed'), '/api/managed', 'status');
  assert.equal(status, 200, result.error);
  const panel = page.locator('#managed-dialog[open]');
  await panel.locator('#managed-status:enabled').waitFor();
  assert.equal(await panel.locator('input,select,textarea').count(), 0);
  return panel;
}

async function confirmStop(page, id, runId) {
  await mode(page, id, 'monitor').click();
  assert.ok((await page.locator('#room-stop-context').innerText()).includes(id));
  assert.match(await page.locator('#room-stop-impact').innerText(), /定期分析.*托管.*模板新建.*其他场次.*继续/u);
  const receipt = await submit(page.locator('#room-stop-confirm'), '/api/modes', 'stop');
  assert.deepEqual(receipt.input, {action: 'stop', roomId: id, ...(runId && {runId})});
  return receipt;
}

async function inspectCreation(page, id, expected) {
  const dialog = page.locator('#creation-dialog[open]');
  const account = dialog.locator('#creation-account');
  const {status, input, result} = await observe(page, '/api/creation', 'list', async () => {
    await history(page, id).click();
    if (!await account.inputValue()) await account.selectOption(shared.accountId);
  });
  assert.equal(status, 200, result.error);
  assert.deepEqual(input, {action: 'list', roomId: id, accountId: await account.inputValue(), edition: 'standard'});
  assert.deepEqual(result.templates, []);
  assert.match(result.message, expected);
  await dialog.locator('#creation-message').getByText(/只读/u).waitFor();
  assert.ok((await dialog.locator('#creation-room').innerText()).includes(id));
  await current(page, id);
  assert.equal(await dialog.locator('#creation-preview,#creation-start,#creation-fields').count(), 0);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state: 'hidden'});
}

async function fit(page, selector) {
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({width, height: 800});
    const issues = await page.locator(selector).evaluate(grid => {
      const doc = grid.ownerDocument.documentElement;
      const nodes = [doc, grid, ...grid.querySelectorAll('.room-item,.room-card,button,input,.room-mode-panel,.room-mode-hint')];
      return nodes.filter(node => !node.clientWidth || node.scrollWidth > node.clientWidth + 1)
        .map(node => [node.className || node.tagName, node.scrollWidth, node.clientWidth]);
    });
    assert.deepEqual(issues, [], selector + ' 视口宽度 ' + width);
  }
}

test('总览卡片仅展示模式，工作台逐场切换，下播停止分析并保留模板复核入口，宽窄屏无溢出', options, async t => {
  const {open, other, setStatus, posts, pending} = await fixture(t, 'operator');
  const page = await open();
  assert.equal(await page.locator('#room-grid .room-item').count(), 2);
  assert.equal(await page.locator('#room-grid :is(.room-mode-panel,[data-room-mode],[data-room-create],[data-room-creation-history])').count(), 0);
  for (const id of [primary, other]) {
    await badge(page, id, '监控');
    assert.ok(await card(page, id).locator('.room-open').isVisible());
    assert.equal(await card(page, id).locator('input,button').count(), 0);
  }
  await fit(page, '#room-grid');
  await card(page, other).press('Enter');
  await page.locator('#gpt-status').getByText('已连接', {exact: true}).waitFor();
  await current(page, other);
  assert.match(await page.locator('#analysis-context').innerText(), /秋月/u);
  const picker = page.locator('#desk-switch');
  for (const id of [other, primary]) {
    if (id === primary) await picker.selectOption(id);
    await pressed(page, id, 'monitor');
    assert.ok(await mode(page, id, 'monitor').isDisabled());
    for (const [name, text] of [['monitor', '监控'], ['analysis', '分析'], ['managed', '托管']]) {
      assert.equal(await mode(page, id, name).inputValue(), text);
    }
    assert.equal(await room(page, id).locator('[data-room-create]').count(), 0);
    await history(page, id).waitFor();
    assert.equal(await history(page, id).inputValue(), '新建记录');
    await goals(page, id, 'analysis');
    await page.locator('#room-goal-cancel').click();
    await mode(page, id, 'managed').click();
    await page.locator('#room-goal-dialog[open]').waitFor();
    await page.keyboard.press('Escape');
    await fit(page, '#desk-room');
  }
  await inspectCreation(page, primary, /未开放|无权限/u);
  assert.deepEqual(posts.filter(row => ['start', 'stop'].includes(row.action)), []);
  await pending([]);
  await picker.selectOption(other);
  const analysis = await submit(await goals(page, other, 'analysis'), '/api/personal', 'start');
  assert.equal(analysis.status, 200, analysis.result.error);
  assert.deepEqual(analysis.input, {action: 'start', roomId: other, accountIds: [shared.accountId], model,
    goal: '目标实单成本 60.01 元/单，目标出单量 100 单。', durationMinutes: null});
  await page.locator('#room-goal-dialog').waitFor({state: 'hidden'});
  assert.equal(analysis.result.monitor.expiresAt, null);
  await pressed(page, other, 'analysis');
  assert.match(await room(page, other).locator('.room-mode-hint').innerText(), /定期分析至本场下播.*切回监控可停止/u);
  await mode(page, other, 'analysis').click();
  await page.locator('#insight-personal .insight-analysis').getByText(/至本场下播/u).waitFor();
  await pending([true]);
  await picker.selectOption(primary);
  await pressed(page, primary, 'monitor');
  await page.locator('#back-overview').click();
  await badge(page, other, '分析中');
  await badge(page, primary, '监控');
  await page.locator('#open-desk').click();
  await current(page, primary);
  await picker.selectOption(other);
  await page.locator('#back-overview').click();
  await page.locator('#open-desk').click();
  await current(page, other);
  await pressed(page, other, 'analysis');
  await page.locator('#back-overview').click();
  await enter(page, primary);
  setStatus('END');
  await page.locator('#refresh').click();
  await pending([false]);
  await current(page, primary);
  await page.locator('#back-overview').click();
  await card(page, other).getByText('已下播', {exact: true}).waitFor();
  await badge(page, other, '监控');
  await enter(page, other);
  await pressed(page, other, 'monitor');
  assert.equal(await room(page, other).locator('input[data-room-mode]:disabled:visible').count(), 3);
  const ended = await submit(page.getByRole('button', {name: '个人目标与只读分析'}), '/api/personal', 'get');
  assert.equal(ended.status, 200, ended.result.error);
  assert.deepEqual(ended.input, {action: 'get', roomId: other});
  assert.equal(ended.result.monitor.state, 'stopped');
  assert.equal(ended.result.monitor.expiresAt, null);
  assert.equal(ended.result.monitor.nextAt, null);
  const panel = page.locator('#insight-personal');
  await panel.getByText('已停止', {exact: true}).waitFor();
  await panel.getByText(/已下播.*已停止只读分析/u).waitFor();
  assert.ok(await panel.getByRole('button', {name: '开始只读分析'}).isDisabled());
  assert.ok(await page.getByRole('button', {name: '停止只读分析'}).isHidden());
  await inspectCreation(page, other, /未在播.*原请求/u);
  await picker.selectOption(primary);
  await room(page, primary).locator('[data-room-mode="managed"]:enabled').waitFor();
  assert.deepEqual(posts.filter(row => ['start', 'stop'].includes(row.action)), [{path: '/api/personal', ...analysis.input}]);
});

test('同机双页同时申请分析只启动一次，另一场独立托管，重载和停止按完整场次隔离', options, async t => {
  const {open, other, posts, pending, center} = await fixture(t, 'operator');
  const pages = await Promise.all([open(), open()]);
  await Promise.all(pages.map(page => enter(page, other)));
  const forms = await Promise.all(pages.map(page => goals(page, other, 'analysis')));
  const replies = await Promise.all(forms.map(button => submit(button, '/api/personal', 'start')));
  assert.deepEqual(replies.map(row => row.status).sort(), [200, 409]);
  for (const {input} of replies) {
    assert.equal(input.roomId, other);
    assert.deepEqual(input.accountIds, [shared.accountId]);
    assert.equal(input.durationMinutes, null);
  }
  const denied = replies.findIndex(row => row.status === 409);
  await pages[denied].locator('#room-goal-dialog').getByText(replies[denied].result.error, {exact: true}).waitFor();
  await pages[denied].close();
  const page = pages[replies.findIndex(row => row.status === 200)];
  await pressed(page, other, 'analysis');
  assert.ok(await mode(page, other, 'managed').isDisabled());
  await inspectCreation(page, other, /未开放|无权限/u);
  await pending([true]);
  await page.locator('#desk-switch').selectOption(primary);
  await pressed(page, primary, 'monitor');
  const grant = await submit(await goals(page, primary, 'managed'), '/api/managed', 'start');
  assert.equal(grant.status, 200, grant.result.error);
  assert.deepEqual(grant.input, {action: 'start', roomId: primary, accountIds: accounts, model, targetCostFen: 5000, targetOrders: 100});
  assert.equal(grant.result.sessions[0].state, 'running');
  assert.deepEqual(grant.result.sessions[0].accountIds, accounts);
  assert.equal(grant.result.sessions[0].expiresAt, null);
  const {runId} = grant.result.sessions[0];
  assert.match(runId, /^[1-9]\d{0,31}$/u);
  await page.locator('#room-goal-dialog').waitFor({state: 'hidden'});
  await pressed(page, primary, 'managed');
  assert.ok(await mode(page, primary, 'analysis').isDisabled());
  const lease = () => center.db.prepare('SELECT roomId, leaseId, targetCostFen, targetOrders FROM td_safety_room_lease').get();
  const original = lease();
  assert.ok(original.leaseId);
  assert.equal(original.roomId, primary);
  assert.deepEqual([original.targetCostFen, original.targetOrders], [5000, 100]);
  await page.locator('#tab-standard').click();
  await page.locator('#tab-marketing').click();
  await page.locator('#workspace-nav [data-page="duty"]').click();
  await page.locator('#workspace-subnav [data-page="diagnostics"]').click();
  await page.locator('#workspace-content').getByText('本机环境', {exact: true}).waitFor();
  await page.locator('#workspace-page').waitFor();
  await page.locator('[data-page="live"]').click();
  await current(page, primary);
  await pressed(page, primary, 'managed');
  await page.locator('#back-overview').click();
  await badge(page, primary, '托管中');
  await page.locator('#open-desk').click();
  await current(page, primary);
  await pressed(page, primary, 'managed');
  assert.deepEqual(lease(), original);
  await pending([true, true]);
  const modes = await observe(page, '/api/modes', 'list', () => page.reload());
  assert.equal(modes.status, 200, modes.result.error);
  assert.deepEqual(modes.result.rooms.find(row => row.roomId === other),
    {roomId: other, mode: 'analysis', source: 'personal', accountIds: [shared.accountId], expiresAt: null});
  assert.equal(modes.result.rooms.find(row => row.roomId === primary).expiresAt, grant.result.sessions[0].expiresAt);
  assert.equal(modes.result.rooms.find(row => row.roomId === primary).runId, runId);
  await badge(page, primary, '托管中');
  await badge(page, other, '分析中');
  await enter(page, primary);
  await pressed(page, primary, 'managed');
  await page.locator('#managed-count').getByText('1 场运行中', {exact: true}).waitFor();
  assert.deepEqual(lease(), original);
  assert.equal(posts.filter(row => row.path === '/api/managed' && row.action === 'start').length, 1);
  assert.equal(posts.filter(row => row.action === 'stop').length, 0);
  await page.locator('#desk-switch').selectOption(other);
  await pressed(page, other, 'analysis');
  await mode(page, other, 'monitor').click();
  await page.locator('#room-stop-cancel').click();
  assert.equal(posts.filter(row => row.action === 'stop').length, 0);
  await pressed(page, other, 'analysis');
  const first = await confirmStop(page, other);
  assert.equal(first.status, 200, first.result.error);
  assert.deepEqual(first.result.rooms.map(row => [row.roomId, row.mode, row.source, row.accountIds]),
    [[primary, 'managed', 'managed', accounts]]);
  await pressed(page, other, 'monitor');
  await goals(page, other, 'managed');
  assert.ok(!(await page.locator('#room-goal-dialog').innerText()).includes(primary));
  await page.locator('#room-goal-cancel').click();
  await page.locator('#desk-switch').selectOption(primary);
  await pressed(page, primary, 'managed');
  const managed = await records(page);
  const record = managed.locator('#managed-sessions article');
  assert.equal(await record.count(), 1);
  const text = await record.innerText();
  for (const value of [primary, ...accounts, '托管中']) assert.ok(text.includes(value), text);
  assert.ok(await record.getByRole('button', {name: '停止托管'}).isEnabled());
  await managed.locator('[data-close="managed-dialog"]').click();
  await pending([false, true]);
  const last = await confirmStop(page, primary, runId);
  assert.equal(last.status, 200, last.result.error);
  assert.deepEqual(last.result.rooms, []);
  await pressed(page, primary, 'monitor');
  await pending([false, false]);
  assert.equal(lease(), undefined);
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
});

test('同场按原目标重新授权后，旧托管记录和已经打开的停止确认框都不能停止新任务', options, async t => {
  const {open, center, posts, pending} = await fixture(t, 'operator');
  const [page, dialog, history] = await Promise.all([open(), open(), open()]);
  await enter(page, primary);
  async function start() {
    const receipt = await submit(await goals(page, primary, 'managed'), '/api/managed', 'start');
    assert.equal(receipt.status, 200, receipt.result.error);
    await pressed(page, primary, 'managed');
    return receipt.result.sessions[0].runId;
  }
  const original = await start();
  await pending([true]);
  await Promise.all([dialog, history].map(async other => {
    await other.reload();
    await badge(other, primary, '托管中');
    await enter(other, primary);
    await pressed(other, primary, 'managed');
  }));
  await mode(dialog, primary, 'monitor').click();
  await dialog.locator('#room-stop-dialog[open]').waitFor();
  const panel = await records(history);
  const button = panel.getByRole('button', {name: '停止托管'});
  await button.waitFor();
  assert.equal((await confirmStop(page, primary, original)).status, 200);
  await pressed(page, primary, 'monitor');
  const current = await start();
  assert.notEqual(current, original);
  const lease = () => center.db.prepare('SELECT leaseId FROM td_safety_room_lease WHERE roomId=?').get(primary)?.leaseId;
  const active = lease();
  assert.ok(active);
  const stale = await submit(button, '/api/modes', 'stop');
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.input, {action: 'stop', roomId: primary, runId: original});
  await panel.locator('#managed-message').getByText(stale.result.error, {exact: true}).waitFor();
  await dialog.waitForResponse(async reply => reply.url().endsWith('/api/modes') &&
    reply.request().postDataJSON().action === 'list' && (await reply.json()).rooms.some(row => row.runId === current),
  {timeout: 20_000});
  await dialog.locator('#room-stop-confirm').click();
  await dialog.locator('#room-stop-message').getByText(/状态已变化.*重新核实/u).waitFor();
  assert.deepEqual(posts.filter(row => row.action === 'stop').map(row => row.runId), [original, original]);
  assert.equal(lease(), active);
  await pending([false, true]);
  assert.equal((await confirmStop(page, primary, current)).status, 200);
  await pending([false, false]);
  assert.equal(lease(), undefined);
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
});

test('整场托管失联后仍可按已核实的编号停止本机任务并提示中心释放待确认', options, async t => {
  const {open, center, pending} = await fixture(t, 'operator');
  const page = await open();
  await enter(page, primary);
  const grant = await submit(await goals(page, primary, 'managed'), '/api/managed', 'start');
  assert.equal(grant.status, 200, grant.result.error);
  await pressed(page, primary, 'managed');
  await pending([true]);
  await center.close();
  await page.locator('#tab-standard').click();
  await page.locator('#connection-label').getByText('中心已断连').waitFor();
  const stopped = await confirmStop(page, primary, grant.result.sessions[0].runId);
  assert.equal(stopped.status, 409);
  assert.match(stopped.result.error, /本机已停止.*中心尚未确认释放/u);
  await page.locator('#room-stop-message').getByText(stopped.result.error).waitFor();
  await pending([false]);
});

test('同场分析切回监控再托管复用已确认目标，取消编辑和切换场次不带入草稿', options, async t => {
  const {open, other, posts, pending} = await fixture(t, 'operator');
  const page = await open();
  await enter(page, primary);
  await page.locator('#desk-jump-analysis').click();
  const dialog = page.locator('#room-goal-dialog[open]');
  const cost = dialog.locator('#room-goal-cost');
  const orders = dialog.locator('#room-goal-orders');
  await cost.fill('36.05');
  await orders.fill('126');
  const analysis = await submit(dialog.locator('#room-goal-start'), '/api/personal', 'start');
  assert.equal(analysis.status, 200, analysis.result.error);
  await pressed(page, primary, 'analysis');
  await pending([true]);
  assert.equal((await confirmStop(page, primary)).status, 200);
  await pending([false]);
  await pressed(page, primary, 'monitor');
  await mode(page, primary, 'managed').click();
  await dialog.locator('#room-goal-start:enabled').waitFor();
  assert.deepEqual([await cost.inputValue(), await orders.inputValue()], ['36.05', '126']);
  await cost.fill('25');
  await dialog.locator('#room-goal-cancel').click();
  await page.locator('#analyze').click();
  await dialog.locator('#room-goal-start:enabled').waitFor();
  assert.deepEqual([await cost.inputValue(), await orders.inputValue()], ['36.05', '126']);
  await dialog.locator('#room-goal-cancel').click();
  await page.locator('#desk-switch').selectOption(other);
  const info = await submit(mode(page, other, 'managed'), '/api/personal', 'get');
  assert.equal(info.status, 200, info.result.error);
  assert.deepEqual([await cost.inputValue(), await orders.inputValue()], ['', '']);
  assert.ok(await dialog.locator('#room-goal-start').isDisabled());
  assert.deepEqual(posts.filter(row => ['start', 'save'].includes(row.action)), [{path: '/api/personal', ...analysis.input}]);
});

test('只读设备可分析并显示调控权限限制，失联后禁止启动，仍可停止本机任务且提示中心状态待核实', options, async t => {
  const {open, center, pending} = await fixture(t, 'viewer');
  const page = await open();
  await enter(page, primary);
  await pressed(page, primary, 'monitor');
  const item = room(page, primary);
  const hint = '只读 · 无调控权限';
  await item.getByText(hint, {exact: true}).waitFor();
  assert.equal(await page.locator('[data-room-creation-history]').count(), 0);
  assert.equal(await item.locator('[data-room-create]').count(), 0);
  const control = mode(page, primary, 'managed');
  assert.ok(await control.isDisabled());
  assert.equal(await control.getAttribute('title'), hint);
  const analysis = await submit(await goals(page, primary, 'analysis'), '/api/personal', 'start');
  assert.equal(analysis.status, 200, analysis.result.error);
  assert.deepEqual(analysis.input.accountIds.sort(), accounts);
  assert.equal(analysis.input.durationMinutes, null);
  assert.equal(analysis.result.monitor.expiresAt, null);
  await pressed(page, primary, 'analysis');
  const status = await item.locator('.room-mode-hint').innerText();
  assert.ok(status.includes('定期分析至本场下播'));
  assert.ok(status.includes(hint));
  await pending([true]);
  await center.close();
  await page.locator('#tab-standard').click();
  await page.locator('#connection-label').getByText('中心已断连').waitFor();
  await current(page, primary);
  assert.equal(await item.locator('[data-room-mode][aria-pressed="true"]').count(), 0);
  assert.equal(await item.locator('input[data-room-mode]:disabled').count(), 2);
  const stopped = await confirmStop(page, primary);
  assert.ok(stopped.status >= 500);
  assert.match(stopped.result.error, /本机已停止.*中心/u);
  await page.locator('#room-stop-message').getByText(stopped.result.error).waitFor();
  await pending([false]);
});

test('无调控权限的管理员可按场查看两版新建记录，模板授权与提交入口保持禁用', options, async t => {
  const {open, other, posts, pending} = await fixture(t, 'admin');
  const page = await open();
  await page.setViewportSize({width: 390, height: 820});
  await enter(page, other);
  const entry = room(page, other).locator('[data-room-creation-history]');
  assert.equal(await entry.inputValue(), '新建记录');
  assert.ok(await mode(page, other, 'managed').isDisabled());
  assert.equal(await room(page, other).locator('[data-room-create]').count(), 0);
  const dialog = page.getByRole('dialog', {name: '新建记录'});
  const scope = {action: 'list', accountId: shared.accountId, roomId: other};
  for (const edition of ['standard', 'marketing']) {
    const reply = await observe(page, '/api/creation', 'list', () => edition === 'standard' ?
      entry.click() : dialog.locator('#creation-edition').selectOption(edition));
    assert.equal(reply.status, 200, reply.result.error);
    assert.deepEqual(reply.input, {...scope, edition});
    assert.deepEqual(reply.result.templates, []);
    await dialog.locator('#creation-message').getByText(/管理员.*只读复核/u).waitFor();
    assert.ok((await dialog.locator('#creation-room').innerText()).includes(other));
    assert.equal(await dialog.locator('#creation-fields, #creation-consent, #creation-preview:visible, #creation-start:visible').count(), 0);
  }
  await current(page, other);
  assert.deepEqual(posts.filter(row => row.path === '/api/creation').map(row => row.action), ['list', 'list']);
  await pending([]);
});
