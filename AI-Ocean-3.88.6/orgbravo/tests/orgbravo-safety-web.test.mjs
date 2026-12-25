import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {startClient} from '../src/orgbravo/client.mjs';
import {callCenter} from '../src/orgbravo/client-center.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '请在项目离线沙箱内运行 Chromium 用例', timeout: 55_000};
const accountId = '8201000000000000001', roomId = '8201000000000000002', unit = '8201000000000000003';
const projectId = '8201000000000000004', smart = '8201000000000000005', task = '8201000000000000006';
const other = '8202000000000000001', otherRoom = '8202000000000000002', requestId = '81234567890123456789012345678901';
const pair = {accountId, roomId};
const ids = [accountId, other];
const credential = id => 'synthetic-safety-web-' + id;
const device = (id, accountIds, controlAccountIds) => ({id, accountIds, controlAccountIds,
  tokenHash: createHash('sha256').update(credential(id)).digest('hex')});
const devices = [device('admin', ids, []), device('operator', ids, ids),
  device('single', [accountId], [accountId]), device('viewer', [accountId], [])];
const button = (root, name) => root.getByRole('button', {name, exact: true});
const input = (root, name) => root.locator('input[name="' + name + '"]');
const live = '#workspace-nav [data-page="live"]';
const duty = '#workspace-nav [data-page="duty"]';
const management = '#workspace-nav [data-page="management"]';
const inbox = '#workspace-subnav [data-page="inbox"]';

async function visitSafety(page) {
  await page.locator(duty).click();
  await page.locator('#workspace-subnav [data-page="safety"]').click();
}

function platform(db, shared) {
  db.exec('CREATE TABLE ads(accountId TEXT PRIMARY KEY,room TEXT,detail TEXT); CREATE TABLE events(kind TEXT, body TEXT);');
  const startedAt = Date.now() - 65_000;
  for (const [index, id] of ids.entries()) {
    const group = shared ? 0 : index;
    const awemeId = 'SyntheticSafety_' + group;
    const room = {roomId: group ? otherRoom : roomId, startedAt, endedAt: null, status: 'LIVING',
      anchorId: String(8201000000000000100n + BigInt(group)), awemeId, name: '合成直播间' + group, reportedSpendFen: 180};
    const promotion = {id: unit, name: '测试单元<选项>', projectId, awemeId, enabled: true, parentEnabled: true, budgetFen: 5666,
      spendFen: 100, paid: 1};
    const detail = {partial: false, materials: [],
      marketing: [promotion, {...promotion, id: '81943', enabled: false}, {...promotion, id: '81944', parentEnabled: false, projectId: '81945'}],
      standard: [{id: smart, projectId: smart, awemeId, enabled: true, budgetFen: 33000, bidFen: 1200, spendFen: 80, paid: 1}],
      tasks: [{id: task, projectId: smart, enabled: true, status: 'ADJUSTING', reasons: ['ENABLE'],
        budgetFen: 7676, bidFen: 1440, spendFen: 10, paid: 1}]};
    db.prepare('INSERT INTO ads VALUES(?,?,?)').run(id, JSON.stringify(room), JSON.stringify(detail));
  }
  const read = id => db.prepare('SELECT * FROM ads WHERE accountId=?').get(id);
  const room = id => JSON.parse(read(id).room);
  const detail = id => JSON.parse(read(id).detail);
  const log = db.prepare('INSERT INTO events VALUES(?,?)');
  const gates = new Set();
  const ocean = {
    async directory() { return ids.map(id => ({accountId: id, name: '合成户' + id, company: 'orgbravo'})); },
    async awemes(id) { return [{awemeId: room(id).awemeId}]; },
    async rooms(id) { return [room(id)]; },
    async costs(accounts) { return accounts.map(id => ({accountId: id, spendFen: room(id).reportedSpendFen})); },
    async detail(id) { return detail(id); },
    async controlDetail(id, day, identity, signal) {
      log.run('读', JSON.stringify({id, day, identity}));
      const gate = [...gates].find(item => !item.started);
      if (gate) {
        gate.started = true;
        signal.addEventListener('abort', gate.cancelled.resolve, {once: true});
        gate.entered.resolve();
        await gate.done.promise;
        gates.delete(gate);
      }
      signal.throwIfAborted();
      return detail(id);
    },
  };
  async function orders(queries, signal, cutoffs) {
    signal?.throwIfAborted();
    return {asOf: Date.now(), partial: false, rows: queries.map((query, index) => ({...query, count: 2, partial: false,
      ...(cutoffs?.[index] != null && {basis: {through: cutoffs[index], count: 2}})}))};
  }
  async function write({signal, ...body}) {
    signal.throwIfAborted();
    const current = detail(body.accountId);
    const target = current[body.edition === 'task' ? 'tasks' : body.edition].find(row => row.id === body.id);
    target.enabled = body.enabled;
    db.prepare('UPDATE ads SET detail=? WHERE accountId=?').run(JSON.stringify(current), body.accountId);
    log.run('写', JSON.stringify(body));
    return {ok: true};
  }
  function hold() {
    const gate = {entered: Promise.withResolvers(), done: Promise.withResolvers(), cancelled: Promise.withResolvers()};
    gates.add(gate);
    return {ready: gate.entered.promise, release: gate.done.resolve, cancelled: gate.cancelled.promise};
  }
  return {ocean, orders, write, hold, release() { for (const gate of gates) gate.done.resolve(); },
    detail, events: kind => db.prepare('SELECT body FROM events WHERE kind=? ORDER BY rowid').all(kind).map(row => JSON.parse(row.body))};
}

async function fixture(t, shared) {
  const root = await mkdtemp(join(tmpdir(), 'td-safety-web-'));
  const db = new DatabaseSync(join(root, 'ads.sqlite'));
  const source = platform(db, shared);
  const clients = [], errors = [];
  let server, browser;
  t.after(async () => {
    source.release();
    try {
      await browser?.close();
      for (const client of clients) await client.close();
      await server?.close();
    } finally {
      db.close();
      await rm(root, {recursive: true, force: true});
    }
    assert.deepEqual(errors, []);
  });
  server = await startCenter({directory: join(root, 'center'), devices, collectionAccountIds: ids, adminDeviceIds: ['admin'],
    stopLossAccountIds: [accountId], ocean: source.ocean, orders: source.orders, write: source.write,
    requireManagedPolicy: true, intervalMs: 90_000});
  await server.center.tick();
  const admin = {url: new URL(server.url), token: credential('admin')};
  const assignment = {action: 'save', version: 0, deviceId: 'operator', name: '合成投手', expiresAt: null,
    viewIds: ids, controlIds: ids, managedIds: ids};
  const save = request => callCenter(admin, '/api/control', {action: 'workspace', domain: 'team', request}, AbortSignal.timeout(5000));
  const saved = await save(assignment);
  assert.deepEqual(saved.data.operators.find(row => row.deviceId === 'operator').managedIds, ids);
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  async function open(id, width, loadDetails) {
    const client = await startClient({directory: join(root, 'client-' + id), port: 0, centerUrl: server.url, token: credential(id)});
    clients.push(client);
    const context = await browser.newContext({viewport: {width, height: 830}, timezoneId: 'Pacific/Honolulu', serviceWorkers: 'block'});
    context.setDefaultTimeout(6500);
    const page = await context.newPage();
    const requests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', req => {
      if (!req.url().startsWith(client.url + '/')) errors.push('非本机请求');
      if (req.url() !== client.url + '/api/workspace') return;
      const {domain, request} = req.postDataJSON();
      if (domain !== 'safety') return;
      requests.push(request);
      if (req.method() !== 'POST' || req.headers()['x-orgbravo'] !== '2.0') errors.push('工作区请求格式错误');
    });
    await page.goto(client.url);
    await page.locator(duty + ':enabled').waitFor();
    if (loadDetails) {
      await page.locator('#room-grid').getByRole('button', {name: /合成直播间0/u}).click();
      await page.locator('#tab-marketing').click();
      await page.locator('#detail-account').selectOption(accountId);
      await page.locator('#detail-data').getByText(unit, {exact: true}).waitFor();
    }
    await visitSafety(page);
    const panel = page.locator('#workspace-content .safety');
    await panel.getByText('当前告警', {exact: true}).waitFor();
    return {page, panel, requests, changes: () => requests.filter(row => row.action !== 'list')};
  }
  const control = body => callCenter({url: new URL(server.url), token: credential('operator')},
    '/api/control', body, AbortSignal.timeout(5000));
  const withdrawManaged = () => save({...assignment, version: saved.data.version, managedIds: []});
  return {open, source, server, control, db, withdrawManaged};
}

async function layout(panel) {
  const overflow = await panel.evaluate(root => {
    const issues = [];
    for (const node of [root.ownerDocument.documentElement, root, ...root.querySelectorAll('button,dl,dd,input,select,label,summary')]) {
      if (!node.getBoundingClientRect().width) continue;
      if (node.scrollWidth > node.clientWidth + 1) issues.push([node.tagName, node.className, node.scrollWidth - node.clientWidth]);
    }
    return issues;
  });
  assert.deepEqual(overflow, []);
}

async function confirm(panel, title) {
  const yes = button(panel, '确认' + title);
  assert.equal(await yes.isDisabled(), true);
  await panel.getByRole('checkbox', {name: /我已逐项核对/u}).check();
  await yes.evaluate(node => { node.click(); node.click(); });
  const ready = panel.getByText('当前告警', {exact: true});
  await ready.or(panel.locator('.safety-result[data-tone="bad"]')).waitFor();
  assert.ok(await ready.isVisible(), await panel.innerText());
}

async function reason(panel, title, text) {
  await button(panel, title).click();
  await input(panel, 'reason').fill(text);
  await button(panel, '核对提交内容').click();
  await confirm(panel, title);
}

async function fillSettings(panel) {
  await button(panel, '设置风险上限').click();
  const fields = {roomLimitFen: '98.99', accountLimitFen: '92.01', maxCostFen: '25', noOrderMinutes: '7', durationMinutes: '120'};
  for (const [name, value] of Object.entries(fields)) await input(panel, name).fill(value);
}

test('本场配置逐项校验和二次确认，止损从已开启对象中选一项，仅暂停且可撤回', options, async t => {
  const {open, source, server, withdrawManaged} = await fixture(t, false);
  const {panel, page, changes} = await open('operator', 1250, true);
  await layout(panel);
  for (const action of ['紧急停止', '强制接管', '解除接管', '结案', '授权止损']) assert.equal(await button(panel, action).count(), 0);
  assert.equal(await panel.getByText(/操作记录（/u).count(), 0);
  await fillSettings(panel);
  const review = button(panel, '核对提交内容');
  for (const [name, invalid, valid] of [['noOrderMinutes', '121', '120'], ['durationMinutes', '0', '1'],
    ['roomLimitFen', '88.123', '98.99'], ['maxCostFen', '0', '25'], ['accountLimitFen', '90071992547409.92', '92.01'],
    ['noOrderSpendFen', '1e3', '4.06']]) {
    await input(panel, name).fill(invalid);
    await review.click();
    assert.ok(await panel.getByRole('alert').isVisible());
    assert.equal(await button(panel, '确认设置风险上限').count(), 0);
    await input(panel, name).fill(valid);
  }
  await review.click();
  assert.match(await panel.innerText(), /¥92\.01/u);
  await input(panel, 'durationMinutes').fill('120');
  assert.equal(await button(panel, '确认设置风险上限').count(), 0);
  assert.deepEqual(changes(), []);
  await review.click();
  await confirm(panel, '设置风险上限');
  assert.deepEqual(changes(), [{action: 'configure', ...pair, roomLimitFen: 9899, accountLimitFen: 9201, maxCostFen: 2500,
    noOrderMinutes: 120, noOrderSpendFen: 406, durationMinutes: 120}]);
  assert.match(await panel.innerText(), /已保存风险设置/u);
  await button(panel, '授权止损').click();
  const picker = panel.getByRole('combobox', {name: '止损对象'});
  assert.deepEqual(await picker.locator('option').evaluateAll(nodes => nodes.map(row => row.value)), ['', 'standard/' + smart, 'marketing/' + unit, 'task/' + task]);
  await picker.selectOption('marketing/' + unit);
  await input(panel, 'limitFen').fill('92.02');
  await input(panel, 'durationMinutes').fill('20');
  await button(panel, '核对提交内容').click();
  assert.match(await panel.getByRole('alert').innerText(), /小于或等于/u);
  await input(panel, 'limitFen').fill('12.34');
  await button(panel, '核对提交内容').click();
  await picker.selectOption('task/' + task);
  assert.equal(await button(panel, '确认授权止损').count(), 0);
  await button(panel, '核对提交内容').click();
  const reviewText = await panel.innerText();
  for (const value of [accountId, roomId, task, smart, '¥76.76', '¥12.34', '¥330.00', '仅暂停']) assert.ok(reviewText.includes(value));
  assert.match(reviewText, /授权最晚在本户风险设置到期时失效/u);
  await layout(panel);
  await confirm(panel, '授权止损');
  assert.deepEqual(changes()[1], {action: 'grant', ...pair, edition: 'task', id: task, projectId: smart,
    budgetFen: 7676, limitFen: 1234, durationMinutes: 20, enabled: false});
  const {grantId, status} = server.db.prepare('SELECT grantId,status FROM td_safety_grant').get();
  assert.equal(status, 'armed');
  await page.setViewportSize({width: 340, height: 710});
  await layout(panel);
  await button(panel, '撤回止损').click();
  assert.match(await panel.innerText(), /撤回不改变广告已生效/u);
  await layout(panel);
  await confirm(panel, '撤回止损');
  assert.deepEqual(changes().slice(2), [{action: 'revoke', grantId}]);
  assert.equal(server.db.prepare('SELECT status FROM td_safety_grant').get().status, 'revoked');
  assert.ok(await button(panel, '授权止损').isVisible());
  const updated = await withdrawManaged();
  const operator = updated.data.operators.find(row => row.deviceId === 'operator');
  assert.deepEqual(operator.controlIds, ids);
  assert.deepEqual(operator.managedIds, []);
  await button(panel, '刷新安全状态').click();
  await panel.getByText('当前告警', {exact: true}).waitFor();
  assert.equal(await button(panel, '授权止损').count(), 0);
  assert.equal(await button(panel, '设置风险上限').count(), 0);
  assert.equal(changes().length, 3);
  assert.deepEqual(source.events('写'), []);
  assert.equal(source.detail(accountId).tasks[0].enabled, true);
});

async function legacyPending(control, db) {
  const target = {accountId, roomId, id: smart, edition: 'standard', enabled: false};
  const ready = await control({action: 'prepare', source: 'manual', requestId, target});
  assert.equal(ready.state, 'prepared');
  const at = Date.now(), reviewAfter = at + 4_000;
  const result = db.prepare(`UPDATE td_control_receipt SET plan=json_remove(plan,'$.route'), state='pending', step=1,
    sentAt=?, reviewAfter=? WHERE requestId=? AND state='granted'`).run(at, reviewAfter, requestId);
  assert.equal(result.changes, 1);
  return reviewAfter;
}

test('管理员接管保留旧版智擎未决，离开页面不接收迟到回执，独立核查与再次核查后按最新记录结案', options, async t => {
  const {open, source, server, control} = await fixture(t, false);
  const until = await legacyPending(control, server.db);
  const {page, panel, changes} = await open('admin', 340, false);
  await page.locator(inbox).click();
  const ticket = page.locator('#workspace-content .wb-ticket[data-kind="safety"]');
  await ticket.first().waitFor();
  assert.equal(await ticket.count(), 1);
  await ticket.click();
  await button(page.locator('.wb-ticket-panel'), '处理风险').click();
  const pending = panel.getByRole('region', {name: '未决请求'});
  await pending.locator('.safety-focus[data-request-id="' + requestId + '"]').waitFor();
  assert.deepEqual(changes(), []);
  const row = () => server.db.prepare('SELECT state,revokedAt FROM td_control_receipt WHERE requestId=?').get(requestId);
  const text = await pending.innerText();
  for (const value of [smart, accountId, roomId, requestId, '原值', '开启', '暂停', '最早核查时间']) assert.ok(text.includes(value));
  assert.equal(await button(panel, '结案').count(), 0);
  assert.equal(await button(panel, '设置风险上限').count(), 0);
  assert.equal(await button(panel, '授权止损').count(), 0);
  await layout(panel);
  await reason(panel, '强制接管', '交接并核实平台状态');
  assert.equal(row().state, 'pending');
  assert.ok(row().revokedAt > 0);
  assert.equal(await button(panel, '解除接管').count(), 0);
  assert.deepEqual(changes(), [{action: 'takeover', ...pair, reason: '交接并核实平台状态'}]);
  await delay(Math.max(0, until - Date.now()) + 20);
  await button(panel, '刷新安全状态').click();
  await button(panel, '独立核查').click();
  const gate = source.hold();
  await panel.getByRole('checkbox').check();
  await button(panel, '确认独立核查').click();
  await gate.ready;
  assert.equal(await button(panel, '刷新安全状态').isDisabled(), true);
  await page.locator(live).click();
  await gate.cancelled;
  gate.release();
  await page.locator('#workspace-content').waitFor({state: 'hidden'});
  assert.equal(await panel.count(), 0);
  assert.equal(server.db.prepare('SELECT count(*) AS n FROM td_safety_review').get().n, 0);
  await visitSafety(page);
  await button(panel, '独立核查').waitFor();
  assert.equal(await button(panel, '结案').count(), 0);
  const reviewId = () => server.db.prepare('SELECT reviewId FROM td_safety_review WHERE requestId=?').get(requestId).reviewId;
  const reviews = new Set();
  for (let i = 0; i < 2; i++) {
    await button(panel, '独立核查').click();
    await confirm(panel, '独立核查');
    assert.match(reviewId(), /^[a-f0-9-]{36}$/u);
    reviews.add(reviewId());
    assert.ok((await pending.innerText()).includes(reviewId()));
    assert.match(await pending.innerText(), /原值未变/u);
    assert.equal(row().state, 'pending');
  }
  assert.equal(reviews.size, 2);
  const latest = reviewId();
  await reason(panel, '结案', '已核对智擎项目未执行暂停');
  assert.equal(row().state, 'skipped');
  assert.deepEqual(changes().slice(1), [...Array.from({length: 3}, () => ({action: 'inspect', requestId})),
    {action: 'resolve', requestId, reviewId: latest, reason: '已核对智擎项目未执行暂停'}]);
  assert.equal(await button(panel, '结案').count(), 0);
  await reason(panel, '解除接管', '投手已接班');
  assert.match(await panel.innerText(), /重新配置/u);
  assert.equal(server.db.prepare('SELECT count(*) AS n FROM td_safety_block').get().n, 0);
  await panel.locator('summary').click();
  assert.ok((await panel.innerText()).includes('已核对智擎项目未执行暂停'));
  await layout(panel);
  assert.deepEqual(source.events('写'), []);
});

test('紧急停止仅影响管理范围内的后续操作，空房间告警按当前在播房间解除，调控和只读设备按户隔离', options, async t => {
  const {open, source, server} = await fixture(t, false);
  const {page, panel, requests, changes} = await open('admin', 1080, false);
  await page.locator(inbox).click();
  const prior = requests.length;
  await page.locator('#workspace-emergency').click();
  await input(panel, 'reason').waitFor();
  assert.ok(requests.length > prior);
  for (const id of ids) assert.ok((await panel.innerText()).includes(id));
  assert.equal(await button(panel, '确认紧急停止').count(), 0);
  await button(panel, '取消').click();
  assert.deepEqual(changes(), []);
  await button(panel, '紧急停止').click();
  for (const text of [accountId, other, '不会暂停平台广告', '智擎项目', '原预算']) assert.ok((await panel.innerText()).includes(text));
  await button(panel, '核对提交内容').click();
  assert.match(await panel.getByRole('alert').innerText(), /操作原因/u);
  assert.equal(await button(panel, '确认紧急停止').count(), 0);
  await button(panel, '取消').click();
  assert.deepEqual(changes(), []);
  const why = '交班核查 <img src="private">';
  await reason(panel, '紧急停止', why);
  assert.deepEqual(changes(), [{action: 'emergency', reason: why}]);
  const blocks = () => server.db.prepare('SELECT accountId,roomId,code FROM td_safety_block ORDER BY accountId')
    .all().map(row => ({...row}));
  assert.deepEqual(blocks(), ids.map(id => ({accountId: id, roomId: null, code: 'emergency'})));
  assert.equal(await panel.locator('img').count(), 0);
  assert.ok((await panel.textContent()).includes(why));
  assert.match(await panel.innerText(), /当前在播场次/u);
  await page.locator(management).click();
  await page.locator('#workspace-subnav [data-page="audit"]').click();
  await page.locator('#workspace-audit-nav [data-page="safetyAudit"]').click();
  await panel.locator('.safety-log[open]').waitFor();
  assert.ok((await panel.innerText()).includes(why));
  assert.deepEqual(await panel.getByRole('button').allInnerTexts(), ['刷新安全状态']);
  assert.equal(await panel.locator('img, input, select, .safety-alert').count(), 0);
  await button(panel, '刷新安全状态').click();
  await panel.locator('.safety-log[open]').waitFor();
  assert.deepEqual(changes(), [{action: 'emergency', reason: why}]);
  await visitSafety(page);
  const limited = await open('single', 340, true);
  const viewer = await open('viewer', 900, false);
  assert.ok((await limited.panel.innerText()).includes(accountId));
  assert.match(await limited.panel.innerText(), /紧急停止/u);
  assert.match(await limited.panel.innerText(), /停止后续自动操作不会暂停平台广告.*智擎项目/u);
  for (const view of [viewer, limited]) {
    assert.ok(await view.page.locator(management).isHidden());
    assert.ok(await view.page.locator('#workspace-emergency').isHidden());
    const text = await view.panel.textContent();
    for (const hidden of [other, otherRoom, why, '操作记录', '未决请求']) assert.ok(!text.includes(hidden), hidden);
    assert.deepEqual(await view.panel.getByRole('button').allInnerTexts(), ['刷新安全状态']);
    assert.deepEqual(view.changes(), []);
    await layout(view.panel);
  }
  await panel.getByRole('combobox', {name: '在播场次'}).selectOption(otherRoom);
  const event = server.db.prepare('SELECT eventId,version FROM td_safety_block_version WHERE accountId=?').get(other);
  await reason(panel, '解除接管', '恢复第二户');
  assert.deepEqual(changes()[1], {action: 'resume', roomId: otherRoom, accountId: other, ...event, reason: '恢复第二户'});
  assert.deepEqual(blocks(), [{accountId, roomId: null, code: 'emergency'}]);
  assert.equal(source.detail(other).marketing[0].enabled, true);
  assert.deepEqual(source.events('写'), []);
});

test('本户独立止损名单、可选无单金额、业务拒绝后的手动读取与重复提交保护', options, async t => {
  const {open, server, source} = await fixture(t, false);
  const {panel, page, changes} = await open('operator', 1100, true);
  const settings = async () => {
    await fillSettings(panel);
    await button(panel, '核对提交内容').click();
    await confirm(panel, '设置风险上限');
  };
  await settings();
  assert.equal(Object.hasOwn(changes()[0], 'noOrderSpendFen'), false);
  assert.ok(await button(panel, '授权止损').isVisible());
  assert.match(await panel.innerText(), /本场实际执行上限/u);
  await panel.getByRole('combobox', {name: '在播场次'}).selectOption(otherRoom);
  await settings();
  assert.equal(await button(panel, '授权止损').count(), 0);
  assert.equal(changes()[1].accountId, other);
  await page.locator(live).click();
  assert.equal(await page.locator('#desk-switch').inputValue(), roomId);
  await page.locator('#desk-switch').selectOption(otherRoom);
  await page.locator('#desk-room .room-card').getByText('合成直播间1', {exact: true}).waitFor();
  await page.locator('#tab-marketing').click();
  await page.locator('#detail-account').selectOption(other);
  await page.locator('#detail-data').getByText(unit, {exact: true}).waitFor();
  await visitSafety(page);
  await button(panel, '设置风险上限').waitFor();
  assert.equal(await panel.getByRole('combobox', {name: '关联广告户'}).inputValue(), other);
  assert.equal(await button(panel, '授权止损').count(), 0);
  await fillSettings(panel);
  await button(panel, '核对提交内容').click();
  const admin = await open('admin', 1080, false);
  await admin.panel.getByRole('combobox', {name: '在播场次'}).selectOption(otherRoom);
  await reason(admin.panel, '强制接管', '人工处理');
  await panel.getByRole('checkbox').check();
  await button(panel, '确认设置风险上限').evaluate(node => { node.click(); node.click(); });
  await panel.getByText(/避免重复提交/u).waitFor();
  assert.equal(await button(panel, '确认设置风险上限').count(), 0);
  assert.equal(changes().length, 3);
  assert.equal(server.db.prepare("SELECT count(*) AS n FROM td_safety_event WHERE action='configure'").get().n, 2);
  await button(panel, '刷新安全状态').click();
  await panel.getByText(/已由人工接管/u).waitFor();
  assert.equal(changes().length, 3);
  assert.deepEqual(source.events('写'), []);
});

test('接管时按原托管对象独立回读，展示仍开启、已暂停和未核实的完整对象与时间', options, async t => {
  const {open, source, control, db, server} = await fixture(t, false);
  const policy = {action: 'configure', ...pair, roomLimitFen: 18000, accountLimitFen: 26000,
    maxCostFen: 1400, noOrderMinutes: 45, durationMinutes: 45};
  const reply = await control({action: 'workspace', domain: 'safety', request: policy});
  assert.equal(reply.data.policies[0].effectiveRoomLimitFen, 18000);
  await control({action: 'claimManaged', ...pair, leaseId: '555123', durationMinutes: 15, maxActions: 1,
    targets: [['standard', smart], ['marketing', unit], ['task', task]].map(([edition, id]) => ({edition, id, enable: false, pause: true}))});
  const {panel, page} = await open('admin', 1150, false);
  const changed = source.detail(accountId);
  changed.marketing[0].enabled = false;
  changed.tasks = [];
  db.prepare('UPDATE ads SET detail=? WHERE accountId=?').run(JSON.stringify(changed), accountId);
  const gate = source.hold();
  await reason(panel, '强制接管', '人工核查原授权范围');
  await server.center.tick();
  await gate.ready;
  const objects = panel.locator('.safety-objects');
  assert.equal(await objects.getByText('未核实', {exact: true}).count(), 3);
  gate.release();
  const result = server.db.prepare('SELECT checkedAt,results FROM td_safety_object_check WHERE accountId=?');
  for (let i = 0; i < 100 && !result.get(accountId).checkedAt; i++) await delay(25);
  const read = result.get(accountId);
  assert.ok(read.checkedAt > 0);
  assert.deepEqual(JSON.parse(read.results).map(row => row.status).sort(), ['enabled', 'paused', 'unknown']);
  await button(panel, '刷新安全状态').click();
  await objects.getByText('仍开启', {exact: true}).waitFor();
  const rows = objects.locator('dl');
  assert.equal(await rows.count(), 3);
  for (const [id, state] of [[smart, '仍开启'], [unit, '已暂停'], [task, '未核实']]) {
    const text = await rows.filter({hasText: id}).filter({hasText: state}).innerText();
    assert.match(text, /最近有效时间/u);
    if (state === '未核实') assert.match(text, /未记录/u);
    else assert.match(text, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/u);
  }
  assert.match(await objects.innerText(), /智擎项目仍开启.*人工接管/u);
  assert.ok((await objects.innerText()).includes(projectId));
  assert.ok(!(await objects.innerText()).includes('81944'));
  await layout(panel);
  await page.setViewportSize({width: 320, height: 680});
  await layout(panel);
  assert.deepEqual(source.events('写'), []);
});

test('同场多户显示最低有效上限，单元达到授权金额仅暂停一次，刷新后可查原请求和回读结果', options, async t => {
  const {open, server, source, control, db} = await fixture(t, true);
  const configure = {action: 'configure', roomId, accountId: other, roomLimitFen: 7707, accountLimitFen: 8500,
    maxCostFen: 5000, noOrderMinutes: 30, durationMinutes: 60};
  await control({action: 'workspace', domain: 'safety', request: configure});
  const {panel, changes} = await open('operator', 1120, true);
  const select = panel.getByRole('combobox', {name: '关联广告户'});
  await select.selectOption(accountId);
  await fillSettings(panel);
  await button(panel, '核对提交内容').click();
  await confirm(panel, '设置风险上限');
  const fact = name => panel.locator('dl div').filter({has: panel.page().getByText(name, {exact: true})}).locator('dd');
  assert.equal(await fact('本户设置的全场上限').innerText(), '¥98.99');
  assert.equal(await fact('本场实际执行上限').innerText(), '¥77.07');
  await select.selectOption(other);
  assert.equal(await fact('本户设置的全场上限').count(), 0);
  assert.equal(await fact('本场实际执行上限').innerText(), '¥77.07');
  await select.selectOption(accountId);
  await button(panel, '授权止损').click();
  assert.equal(await fact('本户设置的全场上限').filter({visible: true}).innerText(), '¥98.99');
  assert.equal(await fact('本场实际执行上限').filter({visible: true}).innerText(), '¥77.07');
  await panel.getByRole('combobox', {name: '止损对象'}).selectOption('marketing/' + unit);
  await input(panel, 'limitFen').fill('3.33');
  await input(panel, 'durationMinutes').fill('10');
  await button(panel, '核对提交内容').click();
  await confirm(panel, '授权止损');
  assert.deepEqual(changes()[1], {action: 'grant', ...pair, id: unit, edition: 'marketing', projectId, budgetFen: 5666,
    limitFen: 333, durationMinutes: 10, enabled: false});
  db.prepare("UPDATE ads SET room=json_set(room,'$.reportedSpendFen',333) WHERE accountId=?").run(accountId);
  server.center.refresh('operator', ids, ids);
  await server.center.tick();
  const grant = () => server.db.prepare('SELECT status,requestId FROM td_safety_grant WHERE accountId=?').get(accountId);
  for (let i = 0; i < 50 && grant().status !== 'verified'; i++) await delay(40);
  assert.equal(grant().status, 'verified');
  for (let i = 0; i < 2; i++) {
    await button(panel, '刷新安全状态').click();
    await panel.getByText('已核实目标值', {exact: true}).waitFor();
    assert.ok((await panel.innerText()).includes(grant().requestId));
  }
  assert.deepEqual(source.events('写'), [{accountId, edition: 'marketing', id: unit, projectId, layer: 'promotion', enabled: false}]);
  assert.equal(source.detail(accountId).marketing[0].enabled, false);
  assert.equal(source.detail(accountId).marketing[0].budgetFen, 5666);
  assert.equal(source.detail(accountId).standard[0].enabled, true);
  assert.equal(source.detail(other).marketing[0].enabled, true);
  assert.equal(changes().length, 2);
});

test('单独授权智擎项目止损，达到触发金额后项目关闭且任务开关和金额不变', options, async t => {
  const {open, server, source, db} = await fixture(t, false);
  const {panel, changes} = await open('operator', 1100, true);
  await fillSettings(panel);
  await button(panel, '核对提交内容').click();
  await confirm(panel, '设置风险上限');
  await button(panel, '授权止损').click();
  await panel.getByRole('combobox', {name: '止损对象'}).selectOption('standard/' + smart);
  await input(panel, 'limitFen').fill('3.33');
  await input(panel, 'durationMinutes').fill('10');
  await button(panel, '核对提交内容').click();
  const text = await panel.innerText();
  for (const value of [smart, '智擎项目', '定向溢价任务自身的开关保持不变', '官方 API', '¥330.00']) assert.ok(text.includes(value));
  await confirm(panel, '授权止损');
  assert.deepEqual(changes()[1], {action: 'grant', ...pair, id: smart, edition: 'standard', projectId: smart, budgetFen: 33000,
    limitFen: 333, durationMinutes: 10, enabled: false});
  assert.deepEqual(source.events('写'), []);
  const before = source.detail(accountId);
  db.prepare("UPDATE ads SET room=json_set(room,'$.reportedSpendFen',333) WHERE accountId=?").run(accountId);
  server.center.refresh('operator', ids, ids);
  await server.center.tick();
  const grant = server.db.prepare('SELECT status FROM td_safety_grant WHERE accountId=?');
  for (let i = 0; i < 50 && grant.get(accountId).status !== 'verified'; i++) await delay(40);
  assert.equal(grant.get(accountId).status, 'verified');
  await button(panel, '刷新安全状态').click();
  await panel.getByText('已核实目标值', {exact: true}).waitFor();
  assert.deepEqual(source.events('写'), [{accountId, edition: 'standard', id: smart, projectId: smart, layer: 'project', enabled: false}]);
  before.standard[0].enabled = false;
  assert.deepEqual(source.detail(accountId), before);
});
