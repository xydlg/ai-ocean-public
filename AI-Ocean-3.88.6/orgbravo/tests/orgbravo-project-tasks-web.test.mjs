import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {recordDetail} from '../src/orgbravo/center-reports.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '请在项目离线沙箱中配置 Playwright 后运行', timeout: 45_000};
const [first, second] = demoAccounts;
const accountIds = [first.accountId, second.accountId];
const {roomId} = first.host;
const main = '999105000000000001', adjacent = '999105000000000002', empty = '999108000000000001';
const active = '999109000000000001', paused = '999109000000000002', other = '999109000000000003';
const identity = (accountId, id) => ({accountId, roomId, id, edition: 'task'});
const project = (page, id) => page.locator('#detail-data tr[data-project-id="' + id + '"]');
const group = (page, id) => page.locator('#detail-data tbody[data-project-tasks="' + id + '"]');
const child = (page, id) => page.locator('#detail-data tr[data-task-id="' + id + '"]');
const spendToggle = page => page.locator('#detail-spend-toggle');
const toggle = (page, id) => project(page, id).locator('button[aria-expanded]');
const button = (scope, name) => scope.getByRole('button', {name, exact: true});
const tab = (page, name) => page.getByRole('tab', {name, exact: true});
let browser;

test.before(async () => {
  if (!offline) return;
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
});
test.after(async () => browser?.close());

function prepareDetails(store, accountId) {
  const detail = store.detail(accountId);
  const [parent] = detail.standard;
  parent.budgetMode = 'BUDGET_MODE_DAY';
  const task = {...detail.tasks[0], id: active, projectId: main, name: '主投年龄', settingType: 'RATIO',
    cpaRateOnly: true, rate: 25, cpaBidRate: 25, deepBidRate: null, bidFen: 4750, budgetMode: 'BUDGET_MODE_SET', spendFen: 1234};
  if (accountId === second.accountId) {
    detail.standard = [{...parent, id: main, projectId: main}];
    detail.tasks = [{...task, accountId, name: '协投年龄'}];
    return detail;
  }
  parent.spendFen = 30000;
  detail.standard[1].spendFen = 20000;
  const nearby = {...parent, id: adjacent, projectId: adjacent, name: parent.name, spendFen: 0};
  detail.standard.splice(1, 0, nearby);
  detail.tasks = [task,
    {...task, id: other, projectId: adjacent, name: '相邻项目任务', bidFen: 4751, spendFen: 0},
    {...task, id: paused, accountId, name: '主投性别', status: 'UNADJUSTED', reasons: ['DISABLE'],
      audience: {type: 'GENDER', gender: 'FEMALE'}, enabled: false, spendFen: 0}];
  return detail;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'td-project-tasks-'));
  const token = randomUUID(), errors = [], requests = [];
  const devices = [{id: 'projects', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds, controlAccountIds: [first.accountId]}];
  let source, center, client, page;
  t.after(async () => {
    for (const service of [page, client, center, source]) {
      try { await service?.close(); }
      catch (error) { errors.push(error); }
    }
    await rm(root, {recursive: true, force: true, maxRetries: 3});
    assert.deepEqual(errors, []);
  });
  source = await startDemoSources({now: Date.now, openedAt: Date.now() - 240_000, standalone: true});
  const write = createLoopbackWriter({appId: orgbravoAppId, socketPath: join(root, 'no-grant.sock'),
    port: Number(new URL(source.url).port), now: Date.now});
  center = await startCenter({directory: join(root, 'center'), devices, collectionAccountIds: accountIds,
    ocean: source.ocean, orders: source.orders, write, intervalMs: 3_600_000,
    orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  await center.center.tick();
  const store = createCenterStore(center.db);
  function save(accountId, detail) {
    const account = store.accounts().find(row => row.accountId === accountId);
    const meta = account.data.detail;
    const at = Date.now();
    const size = recordDetail(store, account, meta.day, at, detail);
    Object.assign(meta, size, {at, partial: detail.partial});
    store.save(account, 0);
  }
  for (const id of accountIds) save(id, prepareDetails(store, id));
  client = await startClient({directory: join(root, 'client'), port: 0, token, centerUrl: center.url,
    profileId: 'offline-' + randomUUID()});
  async function open() {
    page = await browser.newPage({viewport: {width: 1440, height: 900}, serviceWorkers: 'block', locale: 'zh-CN'});
    page.setDefaultTimeout(7000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (!request.url().startsWith(client.url + '/')) errors.push('检测到工作台以外的请求');
      if (request.method() !== 'POST') return;
      const path = new URL(request.url()).pathname;
      const body = request.postDataJSON();
      if (request.headers()['x-orgbravo'] !== '2.0' || path === '/api/operation' && !['prepare', 'cancel'].includes(body.action) ||
          path === '/api/control' && body.action !== 'preview' || ['/api/managed', '/api/creation', '/api/analyze'].includes(path)) {
        errors.push([path, body.action]);
      }
      if (['/api/operation', '/api/inspection', '/api/control', '/api/refresh'].includes(path)) requests.push({path, body});
    });
    await page.goto(client.url);
    await page.locator('#room-grid .room-item[data-room-id="' + roomId + '"] > button.room-card').click();
    await page.locator('#desk-room .room-item[data-room-id="' + roomId + '"]').waitFor();
    assert.equal(await page.locator('#desk-switch').inputValue(), roomId);
    await tab(page, '智擎项目').click();
    await page.locator('#detail-account').selectOption(first.accountId);
    await page.locator('#detail-data').getByText(main, {exact: true}).waitFor();
    return page;
  }
  return {open, requests, db: center.db, store, save, url: client.url};
}

test('投放明细按完整户号读取，同项目与同任务编号不能继承另一户的调控权限', async t => {
  const {url, db} = await fixture(t);
  for (const [index, accountId] of accountIds.entries()) {
    const response = await fetch(url + '/api/state', {headers: {'X-Orgbravo-Detail': accountId}, signal: t.signal});
    assert.equal(response.status, 200);
    const snapshot = await response.json();
    assert.deepEqual(snapshot.controlAccountIds, [first.accountId]);
    const room = snapshot.rooms.find(item => item.roomId === roomId);
    assert.equal(room.status, 'LIVING');
    assert.equal(room.partial, false);
    assert.equal(snapshot.health.desktop.inspection, true);
    const current = snapshot.accounts.find(row => row.accountId === accountId);
    assert.equal(current.stale, false);
    assert.equal(current.detail.tasks.find(row => row.id === active).name, index ? '协投年龄' : '主投年龄');
    assert.equal(snapshot.accounts.find(row => row.accountId !== accountId).detail, null);
  }
  const target = {...identity(second.accountId, active), enabled: false};
  const response = await fetch(url + '/api/operation', {method: 'POST', signal: t.signal,
    headers: {Origin: url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0'},
    body: JSON.stringify({action: 'prepare', target})});
  assert.equal(response.status, 403, await response.text());
  assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
});

async function submit(control, path, expectedBody, status) {
  const [response] = await Promise.all([
    control.page().waitForResponse(reply => new URL(reply.url()).pathname === path),
    control.click(),
  ]);
  assert.deepEqual(response.request().postDataJSON(), expectedBody);
  const result = await response.json();
  assert.equal(response.status(), status, JSON.stringify(result));
  return result;
}

async function preview(page, accountId, name) {
  await button(child(page, active), '预演启停 ' + name).click();
  const dialog = page.getByRole('dialog', {name: '预演启停'});
  const object = await dialog.locator('#preview-object').innerText();
  assert.equal(object, '定向溢价任务 · ' + name + ' · ID ' + active);
  await dialog.getByText(accountId, {exact: true}).waitFor();
  await dialog.getByText(main, {exact: true}).waitFor();
  await dialog.getByRole('radio', {name: '关闭'}).check();
  const result = await submit(dialog.locator('#preview-submit'), '/api/control',
    {action: 'preview', ...identity(accountId, active), enabled: false}, 200);
  assert.equal(result.executable, false);
  assert.equal(result.route, 'api');
  assert.match(result.message, /开关证据已核实/u);
  await dialog.getByText('未执行', {exact: true}).waitFor();
  await button(dialog, '关闭').click();
}

test('智擎同名项目下按完整 ID 分组，零消耗项目和任务默认折叠，跨户同号与折叠状态隔离', options, async t => {
  const {open, requests} = await fixture(t);
  const page = await open();
  const table = page.getByRole('table', {name: '智擎项目', exact: true});
  assert.equal(await tab(page, '定向溢价').count(), 0);
  assert.equal(await page.locator('#tab-tasks').count(), 0);
  const fold = spendToggle(page);
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  assert.match(await fold.innerText(), /零消耗\s*3\s*条/u);
  const rows = () => table.locator('tbody tr').evaluateAll(nodes => nodes.map(row =>
    [row.dataset.projectId ?? null, row.parentElement.dataset.projectTasks ?? null, row.dataset.taskId ?? null]));
  assert.deepEqual(await rows(), [[main, null, null], [null, main, active], [empty, null, null]]);
  await fold.press('Enter');
  assert.equal(await fold.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(await rows(), [[main, null, null], [null, main, active], [null, main, paused],
    [empty, null, null], [adjacent, null, null], [null, adjacent, other]]);
  assert.equal(await table.getByText(main, {exact: true}).count(), 1);
  assert.equal(await toggle(page, main).getAttribute('aria-expanded'), 'true');
  assert.match(await toggle(page, main).innerText(), /定向溢价\s*2\s*条/u);
  assert.match(await project(page, empty).innerText(), /暂无定向溢价/u);
  assert.equal(await toggle(page, empty).count(), 0);
  for (const [id, values] of [[active, ['主投年龄', '开启', '¥12.34', '25%', '¥47.50', '25–34 岁']],
    [paused, ['主投性别', '关闭', '¥0.00', '女性']], [other, ['相邻项目任务', '原出价待核实']]]) {
    const text = await child(page, id).innerText();
    for (const value of [id, ...values]) assert.ok(text.includes(value), value + ' / ' + text);
  }
  assert.equal(await child(page, other).getByRole('button', {name: /修改比例/u}).count(), 0);
  await toggle(page, main).press('Enter');
  assert.equal(await toggle(page, main).getAttribute('aria-expanded'), 'false');
  assert.ok(await group(page, main).isHidden());
  assert.ok(await child(page, other).isVisible());
  await toggle(page, main).press('Space');
  assert.equal(await table.locator('[data-task-id]').count(), 3);
  const original = group(page, main).getByRole('row').filter({hasText: '主投年龄'});
  assert.ok(await button(original, '修改比例 主投年龄').isVisible());
  await button(original, '页面核对 主投年龄').click();
  await page.locator('#inspection-context').getByText(new RegExp(active, 'u')).waitFor();
  await page.keyboard.press('Escape');
  await toggle(page, main).click();
  for (const name of ['标准版单元', '素材']) {
    await tab(page, name).click();
    assert.ok(await page.getByRole('table', {name, exact: true}).isVisible());
    assert.equal(await page.locator('#detail-data').getByText('主投年龄').count(), 0);
  }
  await tab(page, '智擎项目').click();
  assert.equal(await toggle(page, main).getAttribute('aria-expanded'), 'false');
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  assert.ok(await project(page, adjacent).isHidden());
  const picker = page.locator('#detail-account');
  await picker.selectOption(second.accountId);
  await child(page, active).getByText('协投年龄', {exact: true}).waitFor();
  assert.equal(await toggle(page, main).getAttribute('aria-expanded'), 'true');
  assert.equal(await table.locator('[data-task-id]').count(), 1);
  assert.equal(await table.getByText('主投年龄').count(), 0);
  assert.deepEqual(await child(page, active).getByRole('button').allTextContents(), ['预演启停', '页面核对']);
  await preview(page, second.accountId, '协投年龄');
  await picker.selectOption(first.accountId);
  await project(page, empty).waitFor();
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  assert.equal(await toggle(page, main).getAttribute('aria-expanded'), 'false');
  const rooms = page.locator('#desk-switch');
  const alternate = await rooms.locator('option').filter({hasText: '秋月'}).getAttribute('value');
  await rooms.selectOption(alternate);
  await page.locator('#desk-room .room-card').filter({hasText: '秋月'}).waitFor();
  assert.equal(await toggle(page, main).getAttribute('aria-expanded'), 'true');
  assert.equal(await child(page, active).getByRole('button', {name: /正式启停|修改比例|页面核对/u}).count(), 0);
  await rooms.selectOption(roomId);
  await page.locator('#desk-room .room-item[data-room-id="' + roomId + '"]').waitFor();
  assert.equal(await toggle(page, main).getAttribute('aria-expanded'), 'false');
  await toggle(page, main).press('Space');
  await button(child(page, active), '修改比例 主投年龄').waitFor();
  assert.deepEqual(requests.map(item => item.path), ['/api/control']);
});

test('项目、同项目任务、单元和素材按消耗降序显示，切换页签重新折叠零消耗和未读项', options, async t => {
  const {open, store, save, requests} = await fixture(t);
  const detail = store.detail(first.accountId);
  detail.standard.reverse();
  const high = '999109000000000004';
  detail.tasks.push({...detail.tasks[0], id: high, name: '高消耗任务', spendFen: 2345});
  for (const field of ['marketing', 'materials']) {
    const [sample] = detail[field];
    detail[field] = [null, 1, 0, 1200].map((spendFen, index) => ({...sample, id: sample.id + index, spendFen}));
  }
  save(first.accountId, detail);
  const page = await open();
  const region = page.locator('#detail-data');
  const fold = spendToggle(page);
  assert.deepEqual(await region.locator('[data-project-id]').evaluateAll(rows => rows.map(row => row.dataset.projectId)),
    [main, empty]);
  assert.deepEqual(await group(page, main).locator('[data-task-id]').evaluateAll(rows => rows.map(row => row.dataset.taskId)),
    [high, active]);
  for (const [tabName, field] of [['标准版单元', 'marketing'], ['素材', 'materials']]) {
    await tab(page, tabName).click();
    const ids = () => region.locator('tbody tr td:first-child .entity-id').allTextContents();
    const [unknown, low, zero, top] = detail[field].map(row => row.id);
    assert.deepEqual(await ids(), [top, low]);
    assert.equal(await fold.getAttribute('aria-expanded'), 'false');
    assert.match(await fold.innerText(), /零消耗\s*1\s*条/u);
    assert.match(await fold.innerText(), /消耗未知\s*1\s*条/u);
    await fold.click();
    assert.deepEqual(await ids(), [top, low, zero, unknown]);
    const spend = (await region.locator('thead th').allTextContents()).indexOf('当日消耗');
    assert.ok(spend >= 0);
    assert.deepEqual(await region.locator('tbody tr td:nth-child(' + (spend + 1) + ')').allTextContents(),
      ['¥12.00', '¥0.01', '¥0.00', '未记录']);
    await fold.click();
    assert.deepEqual(await ids(), [top, low]);
    await fold.click();
  }
  await tab(page, '智擎项目').click();
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  assert.ok(await child(page, paused).isHidden());
  assert.deepEqual(store.detail(first.accountId), detail);
  assert.deepEqual(requests, []);
});

test('在投子任务可预演，并按原户、项目和任务申请启停及调幅，逐笔撤销且没有发送记录', options, async t => {
  const {open, db, requests, store} = await fixture(t);
  const page = await open();
  const original = store.detail(first.accountId);
  await preview(page, first.accountId, '主投年龄');
  await spendToggle(page).click();
  const dialog = page.locator('#operation-dialog');
  for (const [id, name, change, previous] of [[active, '主投年龄', {enabled: false}, true],
    [paused, '主投性别', {enabled: true}, false], [active, '主投年龄', {rate: 30}, 25]]) {
    const target = {...identity(first.accountId, id), ...change};
    await button(child(page, id), (change.rate ? '修改比例 ' : '正式启停 ') + name).click();
    assert.equal(await dialog.locator('#operation-object').innerText(), '定向溢价任务 · ' + name);
    const context = await dialog.locator('#operation-context').innerText();
    for (const value of [first.accountId, roomId, main, id]) assert.ok(context.includes(value), context);
    const apply = dialog.locator('#operation-prepare');
    assert.ok(await apply.isDisabled());
    if (change.rate) {
      for (const value of ['25%', '¥38.00', '¥47.50']) assert.ok(context.includes(value), context);
      const rate = dialog.locator('#operation-rate');
      for (const value of ['4', '25', '51', '30.5']) {
        await rate.fill(value);
        assert.ok(await apply.isDisabled(), value);
      }
      await rate.fill('30');
      assert.match(await dialog.locator('#operation-impact').innerText(), /¥49\.40/u);
    } else {
      assert.equal(await dialog.locator('#operation-enable').isEnabled(), change.enabled);
      assert.equal(await dialog.locator('#operation-pause').isEnabled(), !change.enabled);
      await dialog.locator(change.enabled ? '#operation-enable' : '#operation-pause').check();
    }
    const ticket = await submit(apply, '/api/operation', {action: 'prepare', target}, 200);
    assert.equal(ticket.state, 'prepared');
    assert.deepEqual(ticket.target, target);
    assert.equal(ticket.projectId, main);
    assert.equal(ticket.previous, previous);
    assert.equal(ticket.parentRequired, false);
    await dialog.getByText('待确认', {exact: true}).waitFor();
    assert.ok(await dialog.locator('#operation-confirm').isDisabled());
    assert.ok(!await dialog.locator('#confirm-impact').isChecked());
    const cancel = await submit(dialog.locator('#operation-cancel'), '/api/operation',
      {action: 'cancel', requestId: ticket.requestId}, 200);
    assert.equal(cancel.state, 'cancelled');
    assert.deepEqual(cancel.target, target);
    await dialog.getByText('已取消', {exact: true}).waitFor();
    await button(dialog, '关闭').click();
  }
  assert.deepEqual(requests.map(row => row.body.action), ['preview', 'prepare', 'cancel', 'prepare', 'cancel', 'prepare', 'cancel']);
  assert.equal(db.prepare("SELECT count(*) AS n FROM td_control_receipt WHERE state='revoked' AND sentAt IS NULL").get().n, 3);
  assert.deepEqual(store.detail(first.accountId), original);
});

test('两版广告与任务按原模式核对预算和出价，拦截越界与舍入，按原请求撤销', options, async t => {
  const {open, store, save, requests, db} = await fixture(t);
  const detail = store.detail(first.accountId);
  const [parent, nearby] = detail.standard;
  const [ratio, neighboringTask, fixed] = detail.tasks;
  const [unit] = detail.marketing;
  Object.assign(unit, {budgetMode: 'BUDGET_MODE_TOTAL', budgetFen: 150000, bidField: 'bid', bidFen: 1200,
    parentEnabled: false, enabled: false, spendFen: 1900});
  Object.assign(parent, {budgetMode: 'BUDGET_MODE_DAY', budgetFen: 150000, bidField: 'cpa_bid'});
  Object.assign(ratio, {budgetMode: 'BUDGET_MODE_SET', budgetFen: 28000, bidField: null});
  Object.assign(neighboringTask, {enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE']});
  Object.assign(fixed, {budgetMode: 'BUDGET_MODE_SET', budgetFen: 28000, settingType: 'ABSOLUTE', cpaRateOnly: false,
    bidField: 'cpa_bid', rate: null, cpaBidRate: null});
  save(first.accountId, detail);
  const page = await open();
  await spendToggle(page).click();
  assert.equal(await button(child(page, active), '修改出价 主投年龄').count(), 0);
  assert.equal(await button(child(page, paused), '修改比例 主投性别').count(), 0);
  const changes = [
    [parent, 'budgetFen', '1500.01', 150001, ['1500']],
    [parent, 'bidFen', '37.99', 3799, ['38.00', '38.01']],
    [nearby, 'bidFen', '38.01', 3801, ['38.00']],
    [ratio, 'budgetFen', '199.1', 19910, ['99.99', '1500.01', '280']],
    [fixed, 'budgetFen', '280.01', 28001, ['99.99', '1500.01', '280']],
    [fixed, 'bidFen', '39.99', 3999, ['280.01', '47.50']],
    [unit, 'budgetFen', '1100.09', 110009, ['1500']],
    [unit, 'bidFen', '10.01', 1001, ['12']],
  ];
  for (const [row, field, valid, fen, invalid] of changes) {
    const label = field === 'bidFen' ? '修改出价' : '修改预算';
    const edition = row === unit ? 'marketing' : row === parent || row === nearby ? 'standard' : 'task';
    if (row === unit) await tab(page, '标准版单元').click();
    const scope = row === unit ? page.locator('#detail-data') : edition === 'standard' ? project(page, row.id) : child(page, row.id);
    await button(scope, label + ' ' + row.name).click();
    const dialog = page.getByRole('dialog', {name: label});
    const input = dialog.locator('#operation-amount');
    const prepare = dialog.locator('#operation-prepare');
    for (const value of [...invalid, '0', '-1', '1.001', '1e3', '70368744177664', '90071992547409.92']) {
      await input.fill(value);
      assert.ok(await prepare.isDisabled(), value);
    }
    await input.fill(valid);
    const target = {roomId, accountId: first.accountId, edition, id: row.id, [field]: fen};
    const ticket = await submit(prepare, '/api/operation', {action: 'prepare', target}, 200);
    assert.equal(ticket.route, 'api');
    assert.deepEqual(ticket.target, target);
    assert.equal(ticket.previous, row[field]);
    assert.equal(ticket.parentRequired, false);
    const consent = dialog.locator('#confirm-impact');
    await consent.waitFor();
    assert.match(await dialog.locator('#operation-receipt').innerText(), /¥[0-9,.]+ → ¥[0-9,.]+/u);
    assert.ok(await dialog.locator('#operation-confirm').isDisabled());
    await consent.check();
    assert.ok(await dialog.locator('#operation-confirm').isEnabled());
    await submit(dialog.locator('#operation-cancel'), '/api/operation', {action: 'cancel', requestId: ticket.requestId}, 200);
    await dialog.getByText('已取消', {exact: true}).waitFor();
    await button(dialog, '关闭').click();
  }
  assert.deepEqual(requests.map(row => row.body.action), changes.flatMap(() => ['prepare', 'cancel']));
  assert.equal(db.prepare("SELECT count(*) AS n FROM td_control_receipt WHERE state='revoked' AND sentAt IS NULL").get().n, changes.length);
  assert.deepEqual(store.detail(first.accountId), detail);
});

test('标准版连带开启核对两层金额，预备回执的父级金额变动后只允许撤销', options, async t => {
  const {open, store, save, requests, db} = await fixture(t);
  const detail = store.detail(first.accountId);
  const [unit] = detail.marketing;
  Object.assign(unit, {enabled: false, parentEnabled: false, budgetMode: 'BUDGET_MODE_DAY',
    budgetFen: 150000, bidField: 'cpa_bid', bidFen: 3800, pricing: 'PRICING_OCPC',
    parentBudgetMode: 'BUDGET_MODE_TOTAL', parentBudgetFen: 180000, parentBidField: 'bid', parentBidFen: 4100});
  save(first.accountId, detail);
  const page = await open();
  await tab(page, '标准版单元').click();
  await button(page.locator('#detail-data'), '正式启停 ' + unit.name).click();
  const dialog = page.locator('#operation-dialog');
  await dialog.locator('#operation-enable').check();
  assert.match(await dialog.locator('#operation-impact').innerText(), /日预算 ¥1,500\.00.*父项目总预算 ¥1,800\.00.*¥41\.00/u);
  const target = {roomId, accountId: first.accountId, edition: 'marketing', id: unit.id, enabled: true};
  const latest = store.detail(first.accountId);
  Object.assign(latest.marketing[0], {parentBudgetFen: 180001, parentBidFen: 4101});
  save(first.accountId, latest);
  const ticket = await submit(dialog.locator('#operation-prepare'), '/api/operation', {action: 'prepare', target}, 200);
  assert.ok(ticket.parentRequired);
  assert.equal(ticket.activation.parentBudgetFen, 180001);
  assert.equal(ticket.activation.parentBidFen, 4101);
  await dialog.locator('#operation-cancel').waitFor();
  assert.match(await dialog.locator('#operation-message').innerText(),
    /父项目预算 ¥1,800\.00 → ¥1,800\.01.*父项目出价 ¥41\.00 → ¥41\.01.*重新核对/u);
  assert.ok(await dialog.locator('#operation-confirm').isHidden());
  await submit(dialog.locator('#operation-cancel'), '/api/operation', {action: 'cancel', requestId: ticket.requestId}, 200);
  assert.deepEqual(requests.map(row => row.body.action), ['prepare', 'cancel']);
  assert.equal(db.prepare("SELECT count(*) AS n FROM td_control_receipt WHERE state='revoked' AND sentAt IS NULL").get().n, 1);
});

test('重复项目、重复任务及归属冲突只在智擎待核实表列出原因，不能错挂或发起任何操作', options, async t => {
  const {open, store, save, requests} = await fixture(t);
  const detail = store.detail(first.accountId);
  const [task] = detail.tasks;
  detail.standard.push({...detail.standard[1]});
  const conflicts = [
    ['主投年龄', '任务 ID 重复'],
    ['相邻项目任务', '项目 ID 重复'],
    ['跨项目重号', '任务 ID 重复', {id: active, projectId: empty}],
    ['仅前缀相同', '未匹配到智擎项目', {projectId: main + '9'}],
    ['缺少父项目', '未匹配到智擎项目', {projectId: null}],
    ['其他户', '广告户归属不符', {accountId: second.accountId}],
    ['其他企业', '广告户归属不符', {company: 'other'}],
    ['抖音号不符任务', '抖音号不符', {awemeId: 'another_handle'}],
    ['父子同号', '任务 ID 缺失或不符', {id: main}],
  ];
  conflicts.forEach(([name, , patch], index) => {
    if (patch) detail.tasks.push({...task, name, id: active + index, ...patch});
  });
  save(first.accountId, detail);
  const page = await open();
  await spendToggle(page).click();
  const issues = page.locator('#project-task-issues');
  assert.match(await issues.innerText(), /9\s*条.*待核实/u);
  assert.deepEqual(await page.locator('#detail-data tr[data-task-id]').evaluateAll(rows =>
    rows.map(row => row.dataset.taskId)), [paused]);
  assert.match(await project(page, empty).innerText(), /定向溢价待核实/u);
  const duplicates = page.locator('#detail-data tbody tr').filter({has: page.getByText(adjacent, {exact: true})});
  assert.equal(await duplicates.count(), 2);
  assert.equal(await duplicates.filter({hasText: '项目 ID 重复'}).count(), 2);
  assert.equal(await duplicates.locator('button').count(), 0);
  const review = page.locator('#project-task-review');
  assert.equal(await issues.getAttribute('aria-expanded'), 'false');
  assert.ok(await review.isHidden());
  await issues.click();
  assert.equal(await issues.getAttribute('aria-expanded'), 'true');
  assert.equal(await tab(page, '智擎项目').getAttribute('aria-selected'), 'true');
  const summary = review.getByRole('table', {name: '归属待核实的定向溢价', exact: true});
  assert.equal(await summary.locator('tbody tr').count(), conflicts.length);
  assert.equal(await summary.getByText('主投性别', {exact: true}).count(), 0);
  for (const [name, reason] of conflicts) {
    const row = summary.getByRole('row').filter({has: page.getByText(name, {exact: true})});
    const text = await row.innerText();
    assert.ok(text.includes(reason) && text.includes('待核实'), text);
    assert.equal(await row.getByRole('button').count(), 0);
  }
  await issues.click();
  assert.ok(await review.isHidden());
  assert.deepEqual(requests, []);
});

test('子任务页面核对须由用户确认，明细在确认前失效时，回环服务拒绝读取且不产生调控', options, async t => {
  const {open, store, save, requests, db} = await fixture(t);
  const page = await open();
  const inspect = button(child(page, active), '页面核对 主投年龄');
  const dialog = page.locator('#inspection-dialog');
  await inspect.dispatchEvent('click');
  assert.ok(await dialog.isHidden());
  await inspect.click();
  const context = await dialog.locator('#inspection-context').innerText();
  for (const value of [roomId, first.accountId, main, active, '主投年龄']) assert.ok(context.includes(value), context);
  assert.doesNotMatch(context, new RegExp(adjacent + '|' + paused, 'u'));
  const confirm = dialog.locator('#inspection-submit');
  await confirm.dispatchEvent('click');
  assert.deepEqual(requests, []);
  const detail = store.detail(first.accountId);
  save(first.accountId, {...detail, partial: true});
  const result = await submit(confirm, '/api/inspection', identity(first.accountId, active), 409);
  assert.match(result.error, /刷新/u);
  await dialog.getByText(/场次数据已变化/u).waitFor();
  assert.equal(await dialog.locator('#inspection-result').innerText(), '');
  await dialog.locator('#inspection-done').click();
  await submit(page.locator('#refresh'), '/api/refresh', {accountIds: [first.accountId]}, 200);
  await page.locator('#table-context').getByText('部分明细', {exact: true}).waitFor();
  assert.match(await project(page, empty).innerText(), /定向溢价待核实/u);
  assert.equal(await page.locator('#detail-data').getByRole('button', {name: /正式启停|修改比例|页面核对/u}).count(), 0);
  assert.deepEqual(requests.map(row => row.path), ['/api/inspection', '/api/refresh']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
});

test('新增任务后自动刷新保留滚动和折叠，关闭旧核对窗口，手动刷新待核实时隐藏调控入口', options, async t => {
  const {open, store, save, requests} = await fixture(t);
  const detail = store.detail(first.accountId);
  const original = detail.tasks[0];
  const sample = index => ({...original, id: '9991090000000001' + index, name: '批次' + index});
  detail.tasks.push(...Array.from({length: 12}, (_, index) => sample(index + 10)));
  save(first.accountId, detail);
  const page = await open();
  await spendToggle(page).click();
  await toggle(page, adjacent).click();
  const retained = child(page, sample(14).id);
  await retained.evaluate(row => {
    const scroll = row.closest('#detail-data');
    scroll.scrollTop = row.offsetTop - scroll.querySelector('thead').offsetHeight + 2;
  });
  const position = () => retained.evaluate(row => row.offsetTop - row.closest('#detail-data').scrollTop);
  const before = await position();
  assert.ok(before > 0 && before < 100);
  detail.tasks.unshift(sample(99));
  save(first.accountId, detail);
  await child(page, sample(99).id).waitFor({timeout: 15_000});
  assert.ok(Math.abs(await position() - before) <= 1);
  assert.equal(await toggle(page, adjacent).getAttribute('aria-expanded'), 'false');
  await button(child(page, active), '页面核对 主投年龄').click();
  await page.locator('#inspection-dialog[open]').waitFor();
  Object.assign(original, {name: '自动刷新年龄', bidFen: 4751});
  save(first.accountId, detail);
  await child(page, active).getByText('自动刷新年龄', {exact: true}).waitFor({timeout: 15_000});
  assert.ok(await page.locator('#inspection-dialog').isHidden());
  assert.equal(await page.locator('#inspection-context').textContent(), '');
  assert.equal(await toggle(page, adjacent).getAttribute('aria-expanded'), 'false');
  assert.match(await child(page, active).innerText(), /原出价待核实/u);
  assert.equal(await child(page, active).getByRole('button', {name: /修改比例/u}).count(), 0);
  assert.ok(await button(child(page, paused), '正式启停 主投性别').isVisible());
  assert.deepEqual(requests, []);
  original.name = '手动刷新年龄';
  save(first.accountId, detail);
  await submit(page.locator('#refresh'), '/api/refresh', {accountIds: [first.accountId]}, 200);
  await child(page, active).getByText('手动刷新年龄', {exact: true}).waitFor();
  assert.equal(await toggle(page, adjacent).getAttribute('aria-expanded'), 'false');
  assert.ok(await group(page, adjacent).isHidden());
  assert.equal(await child(page, paused).getByRole('button', {name: /正式启停|修改比例|页面核对/u}).count(), 0);
  assert.deepEqual(requests.map(row => row.path), ['/api/refresh']);
});

test('同号任务换到另一父项目后，自动关闭旧预演且不会发送预演请求', options, async t => {
  const {open, store, save, requests} = await fixture(t);
  const page = await open();
  await button(child(page, active), '预演启停 主投年龄').click();
  const dialog = page.locator('#preview-dialog');
  await dialog.getByRole('radio', {name: '关闭'}).check();
  const detail = store.detail(first.accountId);
  detail.tasks[0].projectId = adjacent;
  save(first.accountId, detail);
  await group(page, adjacent).getByText(active, {exact: true}).waitFor({timeout: 15_000});
  assert.equal(await group(page, main).getByText(active, {exact: true}).count(), 0);
  assert.equal(await child(page, active).count(), 1);
  assert.equal(await spendToggle(page).getAttribute('aria-expanded'), 'false');
  const context = page.locator('#detail-data tr').filter({has: page.getByText(adjacent, {exact: true})});
  assert.match(await context.innerText(), /项目明细已折叠/u);
  assert.equal(await context.getByRole('button', {name: /预演启停|正式启停|页面核对/u}).count(), 0);
  assert.ok(await child(page, other).isHidden());
  assert.ok(await dialog.isHidden());
  assert.equal(await dialog.locator('#preview-object').textContent(), '');
  assert.equal(await dialog.locator('#preview-context').textContent(), '');
  assert.deepEqual(requests, []);
});

test('宽窄屏投放明细只在表格内滚动，手机上可以折叠任务、预演和查看调幅', options, async t => {
  const {open, requests} = await fixture(t);
  const page = await open();
  await spendToggle(page).click();
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({width, height: 860});
    const overflow = await page.locator('#detail-data').evaluate(table => {
      const root = table.ownerDocument.documentElement;
      return [root, table.closest('.detail'), table.parentElement, ...table.querySelectorAll('button')]
        .filter(node => !node.clientWidth || node.scrollWidth > node.clientWidth + 1)
        .map(node => [node.id || node.textContent, node.scrollWidth, node.clientWidth]);
    });
    assert.deepEqual(overflow, [], '视口宽度 ' + width);
    if (width > 390) continue;
    assert.ok(await page.locator('#detail-account').evaluate(node => node.clientWidth >= 200));
    await toggle(page, main).click();
    assert.ok(await group(page, main).isHidden());
    await toggle(page, main).click();
    assert.ok(await child(page, paused).isVisible());
    await preview(page, first.accountId, '主投年龄');
    await button(child(page, active), '修改比例 主投年龄').click();
    await page.locator('#operation-dialog[open]').getByText(active, {exact: true}).waitFor();
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(requests.map(row => row.path), ['/api/control', '/api/control']);
});
