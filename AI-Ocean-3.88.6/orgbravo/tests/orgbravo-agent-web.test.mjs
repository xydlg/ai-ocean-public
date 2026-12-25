import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {normalizeEvent} from '../src/orgbravo/agent-event.mjs';
import {createAgentOutbox} from '../src/orgbravo/agent-outbox.mjs';
import {agentBaseline, agentOutcome} from '../src/orgbravo/agent-outcome.mjs';
import {createAgentStore} from '../src/orgbravo/agent-store.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {centerConnection, deviceScope} from '../src/orgbravo/client-config.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {centerRecords, minute, operatorStudy, roomNumber, targetId} from './orgbravo-learning-operator-history-fixture.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '通过项目离线沙箱和 Playwright 运行 Chrome 验收', timeout: 60_000};
const accounts = demoAccounts.map(row => row.accountId), pair = accounts.slice(0, 2);
const {roomId} = demoAccounts[0].host;
const click = (root, name) => root.getByRole('button', {name, exact: true}).click();
const firstPractice = {action: 'operatorLessons', view: 'episodes'};
const hash = value => createHash('sha256').update(value).digest('hex');

let browser;
test.before(async () => {
  if (!offline) return;
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
});
test.after(async () => browser?.close());

async function fixture(t, {deskControl, ordersEnabled}) {
  const root = await mkdtemp(join(tmpdir(), 'td-agent-web-'));
  const services = [], errors = [];
  t.after(async () => {
    try { for (const item of services.reverse()) await item.close(); }
    finally { await rm(root, {recursive: true, force: true}); }
    assert.deepEqual(errors, []);
  });
  const source = await startDemoSources({now: Date.now, standalone: true, openedAt: Date.now() - 30 * 60_000});
  services.push(source);
  const tokens = {admin: randomUUID(), desk: randomUUID()};
  const devices = Object.entries(tokens).map(([id, token]) => ({id, tokenHash: hash(token),
    accountIds: id === 'admin' ? accounts : pair, controlAccountIds: id === 'desk' ? deskControl : [],
    expiresAt: Date.now() + 86_400_000}));
  const center = await startCenter({directory: join(root, 'center'), host: '127.0.0.1', port: 0, devices,
    ocean: source.ocean, orders: ordersEnabled ? source.orders : null, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels,
    collectionAccountIds: accounts, adminDeviceIds: ['admin'], requireManagedPolicy: true, intervalMs: 3_600_000});
  services.push(center);
  await center.center.tick();
  async function open(id) {
    const directory = join(root, id);
    const client = await startClient({directory, port: 0, centerUrl: center.url, token: tokens[id]});
    services.push(client);
    const page = await browser.newPage({serviceWorkers: 'block', viewport: {width: 1440, height: 960}, locale: 'zh-CN'});
    services.push(page);
    page.setDefaultTimeout(8000);
    const requests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', req => {
      const {origin, pathname} = new URL(req.url());
      if (origin !== client.url) errors.push('出现非本机请求');
      if (req.method() !== 'POST') return;
      if (pathname !== '/api/learning') {
        if (!['/api/workspace', '/api/modes'].includes(pathname)) errors.push(pathname);
        return;
      }
      if (req.headers()['x-orgbravo'] !== '2.0' || req.headers()['content-type'] !== 'application/json') errors.push('请求协议不符');
      requests.push(req.postDataJSON());
    });
    await page.goto(client.url);
    const dialog = page.locator('#learning-dialog'), panel = dialog.locator('#learning-content');
    const request = async (name, action, region = dialog) => {
      const opening = name === 'AI 知识库';
      if (opening) await page.locator('#open-learning:enabled').waitFor();
      const [response] = await Promise.all([
        page.waitForResponse(res => res.url() === client.url + '/api/learning' && res.request().postDataJSON().action === action),
        click(opening ? page.locator('#live-overview') : region, name),
      ]);
      return response;
    };
    const checked = async result => {
      const data = await result.json();
      assert.equal(result.status(), 200, data.error);
      await dialog.locator('#learning-content[aria-busy="false"]').waitFor();
      assert.equal(await panel.getAttribute('data-ready'), 'true', await dialog.locator('#learning-message').textContent());
      return data;
    };
    const submit = async (name, action, region) => checked(await request(name, action, region));
    const choose = action => async (name, value) => {
      const [response] = await Promise.all([
        page.waitForResponse(res => res.url() === client.url + '/api/learning' && res.request().postDataJSON().action === action),
        panel.getByRole('combobox', {name, exact: true}).selectOption(value),
      ]);
      return checked(response);
    };
    const connection = centerConnection(center.url, tokens[id]);
    return {page, dialog, panel, request, submit, selectPattern: choose('experiencePatterns'),
      selectPractice: choose('operatorLessons'), requests, directory, connection};
  }
  return {center, open};
}

async function layout({page, dialog}) {
  for (const width of [320, 390, 850, 1024, 1440]) {
    await page.setViewportSize({width, height: 820});
    const overflow = await dialog.evaluate(root => [root, ...root.querySelectorAll('button,dt,dd,label,td,summary,article,.dialog-body,table,li,details')]
      .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.tagName, el.className, el.textContent.slice(0, 30)]));
    assert.deepEqual(overflow, [], '宽度 ' + width + ' 溢出 ' + JSON.stringify(overflow));
  }
}

function enqueue({directory, connection}, events) {
  using db = openPrivateDb(directory, 'agent-outbox.sqlite');
  const queue = createAgentOutbox({db, scope: deviceScope(connection, 'learning'), now: Date.now});
  for (const event of events) assert.equal(queue.enqueue(event).duplicate, false);
}

test('管理员单独授权贡献，普通设备只读回本机案例，补传按整场核验，撤权后清空', options, async t => {
  const {center, open} = await fixture(t, {deskControl: [], ordersEnabled: true});
  const admin = await open('admin'), desk = await open('desk');
  await desk.page.locator('#workspace-identity').filter({hasText: '只读'}).waitFor();
  assert.ok(await desk.page.locator('#open-learning').isHidden());
  await admin.submit('AI 知识库', 'overview');
  assert.deepEqual(admin.requests, [{action: 'overview'}]);
  const initial = await admin.submit('团队 AI 经验', 'agentOverview');
  assert.equal(initial.admin, true);
  assert.equal(initial.sharing, false);
  await admin.panel.locator('summary').filter({hasText: '本机上传'}).click();
  assert.equal((await admin.submit('开启自动归集', 'agentSharing')).sharing, true);
  assert.equal((await admin.submit('刷新', 'agentOverview')).sharing, true);
  assert.equal((await admin.submit('停止自动归集', 'agentSharing')).sharing, false);
  assert.doesNotMatch(await admin.panel.innerText(), /自动备份/u);
  assert.match(await admin.dialog.locator('#learning-time').textContent(), /北京时间/u);
  const {operators: [device], version} = await admin.submit('贡献权限', 'agentPermissions');
  assert.equal(await admin.dialog.locator('#learning-time').textContent(), '');
  assert.deepEqual([device.deviceId, device.viewIds, device.accountIds], ['desk', pair, []]);
  assert.match(await admin.panel.innerText(), /贡献权限不授予知识库读取或广告写入权限/u);
  const choice = id => admin.panel.getByRole('checkbox', {name: '广告户 ' + id});
  assert.equal(await choice(accounts[2]).count(), 0);
  for (const id of pair) await choice(id).check();
  await click(admin.panel, '核对变更');
  await admin.panel.getByText('保存后可贡献').waitFor();
  await layout(admin);
  await click(admin.panel, '取消');
  assert.ok(await choice(pair[0]).isChecked());
  await click(admin.panel, '核对变更');
  const updated = await admin.submit('确认保存', 'agentGrant');
  assert.deepEqual(admin.requests.at(-1), {action: 'agentGrant', deviceId: 'desk', accountIds: pair,
    version, confirmation: device.confirmation});
  assert.equal(updated.version, version + 1);
  assert.deepEqual(updated.operators[0].accountIds, pair);
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_knowledge_access').get().n, 0);
  await desk.page.reload();
  const first = await desk.submit('AI 知识库', 'agentOverview');
  assert.deepEqual([first.canRead, first.canContribute, first.contributionIds], [false, true, pair]);
  assert.deepEqual(desk.requests, [{action: 'agentOverview'}]);
  assert.equal(await desk.dialog.getByRole('tab').count(), 0);
  assert.equal(await desk.dialog.getByRole('button', {name: /贡献权限|投手实战|归纳经验|每场复盘|跨场验证|经验验证|模型表现|返回知识库/u}).count(), 0);
  const event = {id: randomUUID(), roomId, accountIds: pair, at: Date.now(), model: 'gpt-5.5', kind: 'decision',
    action: 'pause', reason: '等待整场 <b>实单</b> 回传', targetCostFen: 3501, expectedSpendFen: 0, expectedOrders: 0,
    subjectId: '12345678901234567890123456789012', requestId: 'request-001', source: 'mcp'};
  const review = {...event, id: randomUUID(), kind: 'review', referenceId: event.id, reason: '本次复盘只保留观察'};
  enqueue(desk, [event, review, {...event, id: randomUUID(), accountIds: [pair[0]], reason: '范围不全'}]);
  assert.equal((await desk.submit('刷新', 'agentOverview')).queue.pending, 3);
  const result = await desk.submit('手动补传', 'agentFlush');
  assert.deepEqual([result.queue.pending, result.queue.blocked], [0, 1]);
  assert.deepEqual(result.rows.map(item => item.id), [review.id, event.id]);
  assert.ok((await desk.panel.innerText()).includes(result.queue.lastError));
  assert.doesNotMatch(await desk.panel.innerText(), /范围不全/u);
  const article = desk.panel.getByRole('article').filter({hasText: event.reason});
  await article.getByText(event.reason, {exact: true}).waitFor();
  assert.equal(await article.locator('b').count(), 0);
  assert.match(await article.innerText(), /目标成本 ¥35\.01\/单.*预计消耗 ¥0\.00.*预计 0 单/u);
  assert.match(await desk.panel.innerText(), /不代表已执行.*不能证明因果关系/u);
  await article.locator('summary').click();
  for (const id of [event.id, roomId, ...pair, event.subjectId, event.requestId]) assert.ok((await article.innerText()).includes(id));
  await layout(desk);
  await desk.panel.getByRole('combobox', {name: '案例类型'}).selectOption('review');
  assert.equal(await desk.panel.getByRole('article').count(), 1);
  assert.ok((await desk.panel.getByRole('article').textContent()).includes(event.id));
  assert.deepEqual(desk.requests.map(row => row.action), ['agentOverview', 'agentOverview', 'agentFlush']);
  await click(admin.panel, '撤回全部');
  const revoked = await admin.submit('确认撤回', 'agentGrant');
  assert.deepEqual(revoked.operators[0].accountIds, []);
  await desk.dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await desk.panel.textContent(), '');
  assert.ok(await desk.page.locator('#open-learning').isHidden());
  await admin.submit('返回团队 AI 经验', 'agentOverview');
  await admin.submit('返回知识库', 'overview');
  assert.equal(await admin.dialog.getByRole('button', {name: '贡献权限'}).count(), 0);
  assert.deepEqual(await admin.dialog.getByRole('tab').allTextContents(), ['场次学习', '总经验', '更多']);
});

test('未启用订单服务时团队概览返回 503，管理员仍可独立授予和撤回贡献权限', options, async t => {
  const {center, open} = await fixture(t, {deskControl: [], ordersEnabled: false});
  assert.equal(center.center.health().ordersEnabled, false);
  const admin = await open('admin');
  async function unavailable({request, dialog, panel}, name) {
    assert.equal((await request(name, 'agentOverview')).status(), 503);
    await dialog.locator('#learning-message[data-tone="bad"]').filter({hasText: '团队 AI 经验暂不可用'}).waitFor();
    assert.equal(await panel.textContent(), '');
    assert.equal(await panel.getAttribute('data-ready'), null);
    assert.equal(await dialog.locator('#learning-time').textContent(), '');
    assert.equal(await dialog.getByRole('button', {name: /手动补传|自动归集|确认保存|确认撤回/u}).count(), 0);
  }
  await admin.submit('AI 知识库', 'overview');
  await unavailable(admin, '团队 AI 经验');
  assert.match(await admin.dialog.locator('#learning-message').textContent(), /仍可单独管理贡献权限/u);
  const manage = admin.dialog.getByRole('button', {name: '贡献权限', exact: true});
  assert.equal(await manage.count(), 1);
  assert.ok(await manage.isEnabled());
  await layout(admin);
  const {operators: [device], version} = await admin.submit('贡献权限', 'agentPermissions');
  assert.deepEqual([device.deviceId, device.viewIds, device.accountIds], ['desk', pair, []]);
  for (const id of pair) await admin.panel.getByRole('checkbox', {name: '广告户 ' + id}).check();
  await click(admin.panel, '核对变更');
  const granted = await admin.submit('确认保存', 'agentGrant');
  assert.equal(granted.version, version + 1);
  assert.deepEqual(granted.operators[0].accountIds, pair);
  const desk = await open('desk');
  await unavailable(desk, 'AI 知识库');
  assert.equal(await desk.dialog.getByRole('button', {name: /贡献权限|返回知识库/u}).count(), 0);
  assert.deepEqual(desk.requests, [{action: 'agentOverview'}]);
  await unavailable(admin, '返回团队 AI 经验');
  const current = await admin.submit('贡献权限', 'agentPermissions');
  assert.deepEqual(current, granted);
  await click(admin.panel, '撤回全部');
  const revoked = await admin.submit('确认撤回', 'agentGrant');
  assert.equal(revoked.version, granted.version + 1);
  assert.deepEqual(revoked.operators[0].accountIds, []);
  assert.deepEqual(await admin.submit('刷新', 'agentPermissions'), revoked);
  assert.deepEqual(admin.requests.map(row => row.action), ['overview', 'agentOverview', 'agentPermissions', 'agentGrant',
    'agentOverview', 'agentPermissions', 'agentGrant', 'agentPermissions']);
  await desk.page.reload();
  await desk.page.locator('#workspace-identity').filter({hasText: '只读'}).waitFor();
  assert.ok(await desk.page.locator('#open-learning').isHidden());
  assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_knowledge_access').get().n, 0);
});

function measuredHistory({db, center}) {
  const start = Math.floor(Date.now() / 1000) * 1000 - 7 * 86_400_000;
  const {awemeId, anchorId, name} = demoAccounts[0].host;
  const {view} = operatorStudy({start, accountIds: pair, awemeId, anchorId, anchorName: name});
  const {record} = centerRecords(db, start);
  const periods = [];
  for (let n = 1; n <= 6; n++) {
    const first = view(n, 15, 3000, 3);
    const next = view(n, 25, n === 5 ? 6501 : 5999, n === 6 ? 3 : 6);
    for (const snapshot of [first, next, view(n, 55, 8500, 10)]) record(snapshot);
    periods.push({first, next});
  }
  const {orderBinding, label} = createRoster({db, now: Date.now, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  const library = createKnowledgeRooms({db, now: Date.now, orderBinding, label});
  const {sessions} = library.read(center.snapshot('admin', accounts, 'summary'), accounts);
  let at;
  const store = createAgentStore({db, now: () => at});
  for (const [index, {first, next}] of periods.entries()) {
    const room = first.rooms[0];
    const session = sessions.find(item => item.roomId === room.roomId);
    assert.equal(session?.mature, true);
    at = first.asOf;
    const event = normalizeEvent({id: randomUUID(), kind: 'decision', roomId: room.roomId, accountIds: pair,
      at, model: 'demo-model', action: index < 4 ? 'hold' : 'observe', targetCostFen: 1000, targetOrders: 12,
      reason: '观察本轮消耗 ' + (index + 1), source: 'desktop'});
    const baseline = agentBaseline(room, event, at);
    const {row} = store.put({principal: hash('history'), deviceId: 'history', binding: session.binding,
      event, baseline: {...baseline, startedAt: room.startedAt}});
    const outcome = agentOutcome(row, next.rooms[0], next.asOf);
    assert.equal(outcome.status, index < 4 ? 'within' : index === 4 ? 'over' : 'zero');
    store.settle(row.seq, outcome);
  }
}

test('按整场同期数据展示真实成本和零单，读取授权可看复盘、独立验证和模型汇总，不能查看他人案例', options, async t => {
  const {center, open} = await fixture(t, {deskControl: [], ordersEnabled: true});
  measuredHistory(center);
  const admin = await open('admin');
  await admin.submit('AI 知识库', 'overview');
  const {rows, cards, models} = await admin.submit('团队 AI 经验', 'agentOverview');
  assert.equal(rows.length, 6);
  assert.equal(cards.length, 1);
  assert.deepEqual(models, [{model: 'demo-model', decisions: 6, rooms: 6, evaluated: 6, within: 4, over: 1, zero: 1}]);
  await click(admin.panel, '案例与同期结果');
  const article = n => admin.panel.getByRole('article').filter({hasText: '观察本轮消耗 ' + n});
  const result = n => article(n).locator('.learning-proof').innerText();
  assert.match(await result(1), /成本达标.*¥29\.99.*3 单.*¥10\.00/su);
  assert.match(await result(5), /成本超标.*¥35\.01.*3 单.*¥11\.67/su);
  assert.match(await result(6), /零实单.*¥29\.99.*0 单.*无法计算/su);
  await admin.panel.getByRole('combobox', {name: '同期结果'}).selectOption('zero');
  assert.equal(await admin.panel.getByRole('article').count(), 1);
  await layout(admin);
  await click(admin.panel, '经验验证');
  const card = admin.panel.getByRole('article');
  for (const value of [cards[0].text, cards[0].sourceRoomId, ...pair, '支持 3 场', '反例 0 场', '开播不足 30 分钟']) {
    assert.ok((await card.innerText()).includes(value), value);
  }
  await click(admin.panel, '模型表现');
  assert.deepEqual(await admin.panel.getByRole('table', {name: '模型表现'}).locator('td').allTextContents(),
    ['demo-model', '6', '6', '6', '4', '1', '1']);
  await layout(admin);
  await admin.submit('返回知识库', 'overview');
  await admin.dialog.getByRole('tab', {name: '更多'}).click();
  await admin.submit('查看权限', 'permissions');
  for (const id of pair) await admin.panel.getByRole('checkbox', {name: '广告户 ' + id}).check();
  await click(admin.panel, '核对变更');
  await admin.submit('确认保存', 'grant');
  const reader = await open('desk');
  await reader.submit('AI 知识库', 'central');
  const summary = await reader.submit('团队 AI 经验', 'agentOverview');
  assert.deepEqual([summary.canContribute, summary.canRead, summary.rows], [false, true, []]);
  assert.deepEqual(summary.cards, cards);
  assert.equal(await reader.dialog.getByRole('button', {name: /案例与同期结果|手动补传|贡献权限/u}).count(), 0);
  assert.doesNotMatch(await reader.panel.textContent(), /观察本轮消耗/u);
  assert.equal(await reader.panel.getByRole('button', {name: '投手实战'}).getAttribute('aria-pressed'), 'true');
  await reader.submit('归纳经验', 'experiencePatterns');
  assert.equal(await reader.panel.getByRole('button', {name: '归纳经验'}).getAttribute('aria-pressed'), 'true');
  await reader.submit('每场复盘', 'sessionReviews');
  const review = reader.panel.locator('.learning-review').filter({hasText: roomNumber(6)});
  await review.locator('summary').click();
  await review.getByText(/AI 判断 1 条/u).waitFor();
  assert.doesNotMatch(await reader.panel.textContent(), /观察本轮消耗/u);
  await click(reader.panel, '经验验证');
  await reader.panel.getByText(cards[0].text, {exact: true}).waitFor();
  await click(reader.panel, '模型表现');
  await reader.panel.getByText('demo-model', {exact: true}).waitFor();
  assert.deepEqual(reader.requests, [{action: 'central'}, {action: 'agentOverview'}, firstPractice, {action: 'experiencePatterns'}, {action: 'sessionReviews'}]);
  await click(reader.panel, '每场复盘');
  await review.locator('summary').click();
  await click(admin.panel, '撤回全部');
  await admin.submit('确认撤回', 'grant');
  await reader.dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await reader.panel.textContent(), '');
});

function historicalView(start, index) {
  const {awemeId, anchorId, name} = demoAccounts[index].host;
  const accountIds = index === 0 ? pair : [accounts[index]];
  return operatorStudy({start, awemeId, anchorId, anchorName: name, accountIds}).view;
}

function initialHistory({center, db}) {
  const {orderBinding, label} = createRoster({db, now: Date.now, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  const library = createKnowledgeRooms({db, now: Date.now, orderBinding, label});
  const {sessions} = library.reviewSessions(center.snapshot('admin', accounts, 'summary'), accounts);
  assert.ok(sessions.every(row => row.roomId === demoAccounts[2].host.roomId && row.mature));
  return sessions.length;
}

function adjacentSessions(db) {
  const start = (Math.floor(Date.now() / 86_400_000) - 4) * 86_400_000 + 2 * 3_600_000;
  const {record} = centerRecords(db, start);
  for (let day = 0; day < 3; day++) {
    for (const [index, host] of [0, 2, 0, 2].entries()) {
      const view = historicalView(start + (index >= 2 ? 50 * minute : 0), host);
      const sample = view(day, 55, 30_000, index < 2 ? 3 : day === 2 && host === 2 ? 2 : 4);
      sample.rooms[0].roomId = roomNumber(day * 4 + index);
      record(sample);
    }
  }
}

test('归纳经验按授权展示同主播、跨主播统计与反例，展开可回看两场复盘，撤权清空已读证据', options, async t => {
  const {center, open} = await fixture(t, {deskControl: [], ordersEnabled: true});
  const sessions = 12 + initialHistory(center);
  adjacentSessions(center.db);
  const admin = await open('admin');
  const {panel, requests, submit, selectPattern} = admin;
  await submit('AI 知识库', 'overview');
  const empty = await submit('团队 AI 经验', 'operatorLessons');
  assert.equal(empty.total, 0);
  assert.match(await panel.innerText(), /当前范围暂无可核实的操作记录/u);
  const patterns = await submit('归纳经验', 'experiencePatterns');
  assert.deepEqual(requests, [{action: 'overview'}, {action: 'agentOverview'}, firstPractice, {action: 'experiencePatterns'}]);
  assert.deepEqual(patterns.coverage, {sessions, mature: sessions, groups: 2, operators: 0, windows: {10: 0, 20: 0, 30: 0}});
  assert.equal(await panel.getByRole('button', {name: '归纳经验'}).getAttribute('aria-pressed'), 'true');
  assert.equal(await panel.locator('.learning-pattern').count(), 6);
  assert.ok((await panel.innerText()).includes('复盘 ' + sessions + ' 场'));
  assert.match(await panel.innerText(), /跨场统计.*可核实窗口.*10 分钟 0 次.*20 分钟 0 次.*30 分钟 0 次.*不能据此认定因果关系/su);
  await panel.locator('summary').filter({hasText: 'AI 如何引用归纳经验'}).click();
  assert.match(await panel.innerText(), /5 场匿名复盘.*8 条匿名归纳.*本场托管授权.*明确开启历史辅助.*不增加投放权限/su);
  await layout(admin);
  assert.equal((await selectPattern('经验范围', 'team')).total, 2);
  const selected = await selectPattern('经验类型', 'adjacentCost');
  assert.equal(selected.total, 1);
  const [cost] = selected.rows;
  assert.partialDeepStrictEqual(cost, {scope: 'team', support: 5, against: 1, anchors: 2, days: 3});
  assert.deepEqual((await selectPattern('经验级别', cost.tier)).rows, [cost]);
  assert.deepEqual(requests.at(-1), {action: 'experiencePatterns', scope: 'team', kind: 'adjacentCost', tier: cost.tier});
  const entry = panel.locator('.learning-pattern');
  const search = panel.getByRole('searchbox', {name: '搜索归纳经验'});
  await search.fill('@' + demoAccounts[2].host.awemeId);
  await panel.getByRole('combobox', {name: '反例筛选'}).selectOption('against');
  await entry.locator('summary').click();
  await entry.getByText('AI 如何引用', {exact: true}).waitFor();
  const detail = await entry.innerText();
  for (const word of [cost.title, cost.summary, cost.nextCheck, cost.caution, '跨主播', '2 位主播', '反例 1']) {
    assert.ok(detail.includes(word), word);
  }
  assert.equal(await entry.getByRole('listitem').count(), 6);
  await entry.getByRole('checkbox', {name: '只看反例'}).check();
  const evidence = entry.getByRole('listitem');
  assert.equal(await evidence.count(), 1);
  assert.ok((await evidence.innerText()).includes(cost.evidence.find(row => !row.support).detail));
  for (const index of [9, 11]) {
    const id = roomNumber(index);
    const {rows: [source]} = await submit('查看复盘 ' + id, 'sessionReviews', entry);
    assert.deepEqual(requests.at(-1), {action: 'sessionReviews', roomId: id});
    assert.equal(source.roomId, id);
    assert.ok((await entry.locator('.learning-proof').innerText()).includes(source.summary));
  }
  await layout(admin);
  await click(entry, '收起场次');
  await submit('跨场验证', 'sessionReviews');
  assert.match(await panel.innerText(), /逐场核对来源场次的预测/u);
  await click(panel, '归纳经验');
  assert.equal(await search.inputValue(), '@' + demoAccounts[2].host.awemeId);
  assert.equal(await entry.count(), 1);
  await submit('返回知识库', 'overview');
  await admin.dialog.getByRole('tab', {name: '更多'}).click();
  await submit('查看权限', 'permissions');
  for (const id of pair) await panel.getByRole('checkbox', {name: '广告户 ' + id}).check();
  await click(panel, '核对变更');
  await submit('确认保存', 'grant');
  const reader = await open('desk');
  await reader.submit('AI 知识库', 'central');
  await reader.submit('团队 AI 经验', 'operatorLessons');
  const own = await reader.submit('归纳经验', 'experiencePatterns');
  assert.deepEqual(own.coverage, {...patterns.coverage, sessions: 6, mature: 6, groups: 1});
  assert.equal(own.rows.length, 2);
  assert.ok(own.rows.every(row => row.scope === 'personal' && row.anchorName === demoAccounts[0].host.name));
  assert.ok(own.sources.every(source => source.awemeId === demoAccounts[0].host.awemeId));
  assert.equal((await reader.selectPattern('经验范围', 'team')).total, 0);
  await reader.panel.getByText('当前范围内暂无可查看的归纳经验。').waitFor();
  await reader.page.setViewportSize({width: 320, height: 720});
  await click(reader.panel, '筛选 1');
  await reader.selectPattern('经验范围', 'personal');
  await reader.panel.locator('.learning-pattern > summary').first().click();
  await reader.panel.getByRole('button', {name: '查看复盘 ' + roomNumber(10)}).click();
  await reader.panel.locator('.learning-proof').getByText('经验教训').waitFor();
  await layout(reader);
  await click(panel, '撤回全部');
  await submit('确认撤回', 'grant');
  await reader.dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await reader.panel.textContent(), '');
});

function operationsHistory(db) {
  const start = (Math.floor(Date.now() / 86_400_000) - 4) * 86_400_000 + 3_600_000;
  const {record} = centerRecords(db, start);
  const logs = createActivityStore(db);
  const changes = ['修改 出价: 380.00 -> 360.00', '修改 出价: 360.00 -> 380.00', '修改 预算: 300.00 -> 600.00'];
  const measurements = [[9, 1000, 1], [19, 2000, 2], [29, 3000, 3], [39, 4000, 4], [41, 4300, 5],
    [51, 4800, 7], [61, 5200, 9], [71, 5800, 11], [95, 8000, 14]];
  for (const [day, change] of changes.entries()) {
    for (const host of [0, 2]) {
      const view = historicalView(start, host);
      let room;
      for (const [m, spend, orders] of measurements) {
        const sample = view(day, m, spend, orders);
        [room] = sample.rooms;
        room.roomId = roomNumber(day * 10 + host);
        room.endedAt = m === 95 ? room.startedAt + 80 * minute : null;
        room.status = room.endedAt ? 'END' : 'LIVING';
        room.costBasis.firstAt = room.costBasis.through = room.endedAt ?? sample.asOf;
        record(sample);
      }
      const event = {at: room.startedAt + 40 * minute, operator: '隔离验收投手', objectType: '单元',
        objectId: targetId, objectName: '隔离验收广告', title: '修改', changes: [change]};
      const last = room.observedAt;
      const receipt = {through: room.endedAt - 1, reconciled: last, last, status: 'ok', complete: true};
      logs.remember({...room, endedAt: null, status: 'LIVING'}, room.accountIds[0],
        {marketing: [{id: targetId, awemeId: room.awemeId}]}, room.startedAt + minute);
      for (const [i, id] of room.accountIds.entries()) logs.save(room, id, i ? [] : [event], receipt);
    }
  }
}

test('操作经验按前后各 10、20、30 分钟分列，翻页和继续载入保留筛选，原始操作日志不下发', options, async t => {
  const {center, open} = await fixture(t, {deskControl: [], ordersEnabled: true});
  const sessions = 6 + initialHistory(center);
  operationsHistory(center.db);
  const admin = await open('admin');
  const {panel, requests, submit, selectPattern} = admin;
  await submit('AI 知识库', 'overview');
  await submit('团队 AI 经验', 'operatorLessons');
  const first = await submit('归纳经验', 'experiencePatterns');
  assert.deepEqual(first.coverage, {sessions, mature: sessions, groups: 2, operators: 6, windows: {10: 6, 20: 6, 30: 6}});
  assert.equal(first.truncated, true);
  assert.equal(first.rows.length, 50);
  assert.doesNotMatch(JSON.stringify(first), /隔离验收|380\.00 ->|300\.00 ->/u);
  const entries = panel.locator('.learning-pattern');
  assert.equal(await entries.count(), 20);
  await click(panel, '下一页');
  assert.match(await panel.getByRole('status').innerText(), /第 2 \/ 3 页/u);
  await click(panel, '上一页');
  const search = panel.getByRole('searchbox', {name: '搜索归纳经验'});
  const duration = panel.getByRole('combobox', {name: '操作时长'});
  await search.fill(roomNumber(20));
  await duration.selectOption('30');
  const next = await submit('载入更多经验', 'experiencePatterns');
  assert.deepEqual(requests.at(-1), {action: 'experiencePatterns', offset: 50});
  assert.equal(next.truncated, false);
  const rows = [...first.rows, ...next.rows];
  assert.equal(new Set(rows.map(row => row.id)).size, first.total);
  assert.equal(await search.inputValue(), roomNumber(20));
  assert.equal(await duration.inputValue(), '30');
  assert.equal(await entries.count(), 4);
  await click(panel, '清空筛选');
  assert.equal((await selectPattern('经验范围', 'team')).total, rows.filter(row => row.scope === 'team').length);
  const {rows: actions} = await selectPattern('经验类型', 'actionCost');
  assert.equal(actions.length, 9);
  for (const minutes of [10, 20, 30]) {
    await duration.selectOption(String(minutes));
    assert.equal(await entries.count(), 3);
    const row = actions.find(row => row.minutes === minutes);
    const item = entries.filter({hasText: row.title});
    await item.locator('summary').click();
    for (const evidence of row.evidence) {
      const example = item.getByRole('listitem').filter({hasText: evidence.anchorName});
      await example.getByText(evidence.detail, {exact: true}).waitFor();
    }
    const detail = await item.innerText();
    assert.ok(detail.includes(row.caution));
    assert.match(detail, /操作前.*消耗.*实单.*操作后.*消耗.*实单/su);
    assert.doesNotMatch(detail, /隔离验收/u);
  }
  await layout(admin);
});

function practiceHistory(db) {
  operationsHistory(db);
  const start = (Math.floor(Date.now() / 86_400_000) - 5) * 86_400_000 + 4 * 3_600_000;
  const {record} = centerRecords(db, start);
  const logs = createActivityStore(db);
  const bid = '修改 出价: 380.00 -> 360.00', budget = '修改 预算: 300.00 -> 600.00';
  const sequence = [[66, bid], [67, budget]];
  function session(day, moments, steps) {
    const view = historicalView(start, 0);
    let room;
    for (const m of moments) {
      const sample = view(day, m, Math.min(m, 100) * 100, Math.floor(Math.min(m, 100) / 5));
      [room] = sample.rooms;
      room.roomId = roomNumber(100 + day);
      room.endedAt = m === 115 ? room.startedAt + 100 * minute : null;
      room.status = room.endedAt ? 'END' : 'LIVING';
      room.costBasis.firstAt = room.costBasis.through = room.endedAt ?? sample.asOf;
      record(sample);
    }
    const events = steps.map(([m, change]) => ({at: room.startedAt + m * minute, operator: '隔离验收投手', objectType: '单元',
      objectId: targetId, objectName: '隔离验收广告', title: '修改', changes: [change]}));
    const last = room.observedAt;
    const receipt = {through: room.endedAt - 1, reconciled: last, last, status: 'ok', complete: true};
    logs.remember({...room, endedAt: null, status: 'LIVING'}, room.accountIds[0],
      {marketing: [{id: targetId, awemeId: room.awemeId}]}, room.startedAt + minute);
    for (const [i, id] of room.accountIds.entries()) logs.save(room, id, i ? [] : events, receipt);
  }
  session(0, [10, 115], Array.from({length: 20}, (_, i) => [15 + i * 3, bid]));
  session(1, [67, 77, 87, 92, 94, 97, 99, 115], [[98, '修改 状态: 开启 -> 关闭']]);
  session(2, [35, 45, 55, 60, 62, 65, 67, 70, 72, 77, 87, 97, 115], [[66, bid]]);
  session(4, [35, 45, 55, 60, 62, 65, 68, 71, 73, 78, 88, 98, 115], sequence);
}

test('投手实战首屏展示连续操作和五档实测时段，支持中心分页、组合筛选、操作归纳和原复盘回查', options, async t => {
  const {center, open} = await fixture(t, {deskControl: [], ordersEnabled: true});
  practiceHistory(center.db);
  const admin = await open('admin');
  const {panel, requests, submit, selectPractice} = admin;
  await submit('AI 知识库', 'overview');
  const first = await submit('团队 AI 经验', 'operatorLessons');
  assert.deepEqual(requests, [{action: 'overview'}, {action: 'agentOverview'}, firstPractice]);
  assert.deepEqual([first.total, first.rows.length, first.coverage.actions], [29, 20, 30]);
  assert.doesNotMatch(JSON.stringify(first), /隔离验收|380\.00 ->|300\.00 ->|targetId|objectId/u);
  assert.equal(await panel.getByRole('button', {name: '投手实战'}).getAttribute('aria-pressed'), 'true');
  assert.equal(await panel.getByRole('button', {name: '实战案例'}).getAttribute('aria-pressed'), 'true');
  const entries = panel.locator('.learning-episode');
  assert.equal(await entries.count(), 20);
  const entry = entries.first();
  assert.match(await entry.innerText(), /连续操作 2 笔.*¥380\.00 → ¥360\.00.*¥300\.00 → ¥600\.00.*操作前.*操作后/su);
  await entry.locator('summary').click();
  const proof = entry.getByRole('table', {name: '整场同期消耗与企业乙实单'});
  await proof.waitFor();
  assert.deepEqual(first.rows[0].windows.map(item => item.minutes), [3, 5, 10, 20, 30]);
  for (const [i, item] of first.rows[0].windows.entries()) {
    const line = proof.locator('tbody tr').nth(i);
    assert.match(await line.locator('td').first().innerText(), new RegExp('^' + item.minutes + ' 分钟'));
    for (const [index, side] of [item.before, item.after].entries()) {
      assert.ok(side);
      const cell = await line.locator('td').nth(index + 1).innerText();
      assert.ok(cell.includes('¥' + (side.spendFen / 100).toFixed(2) + ' · ' + side.orders + ' 单'), cell);
    }
    assert.equal(await line.locator('td').last().textContent(), i < 2 ? '短时观察' : '可比较');
  }
  assert.match(await entry.innerText(), /当时条件.*开播后 66 分.*调整出价.*调整预算.*未记录操作原因.*整组观察/su);
  assert.match(await entry.innerText(), /同场较早的无操作时段.*仅供对照/su);
  assert.match(await panel.innerText(), /不能据此推断投手意图或因果关系/u);
  await layout(admin);
  const original = await submit('查看复盘 ' + roomNumber(104), 'sessionReviews', entry);
  assert.ok((await entry.innerText()).includes(original.rows[0].summary));
  await click(entry, '收起场次');
  const next = await submit('下一页', 'operatorLessons');
  assert.deepEqual(requests.at(-1), {...firstPractice, offset: 20});
  assert.equal(new Set([...first.rows, ...next.rows].map(row => row.id)).size, first.total);
  await submit('上一页', 'operatorLessons');
  const {awemeId} = demoAccounts[0].host;
  const personal = await selectPractice('主播', awemeId);
  assert.equal(personal.total, 26);
  assert.ok(personal.sources.every(item => item.awemeId === awemeId));
  assert.equal((await selectPractice('直播阶段', 'steady')).total, 21);
  assert.equal((await selectPractice('操作类型', 'pause')).total, 1);
  const short = await selectPractice('证据质量', 'observed');
  assert.deepEqual(requests.at(-1), {...firstPractice, awemeId, stage: 'steady', kind: 'pause', quality: 'observed'});
  assert.equal(short.total, 1);
  await entry.locator('summary').click();
  await proof.waitFor();
  assert.match(await entry.innerText(), /开启 → 关闭.*仅供回看.*¥1\.00 · 1 单.*1 分.*时长不足/su);
  await submit('清空筛选', 'operatorLessons');
  const incomplete = await selectPractice('证据质量', 'incomplete');
  assert.equal(incomplete.total, 20);
  await entry.locator('summary').click();
  await proof.waitFor();
  assert.match(await entry.innerText(), /证据不足.*缺少读数/su);
  assert.doesNotMatch(await entry.innerText(), /¥0\.00| 0 单/u);
  await submit('清空筛选', 'operatorLessons');
  const all = await submit('操作归纳', 'operatorLessons');
  assert.deepEqual(requests.at(-1), {action: 'operatorLessons', view: 'lessons'});
  assert.ok(all.rows.some(row => row.scope === 'team'));
  await selectPractice('归纳范围', 'team');
  const filtered = await selectPractice('主播', awemeId);
  assert.ok(filtered.rows.every(row => row.scope === 'personal'));
  assert.deepEqual(requests.at(-1), {action: 'operatorLessons', view: 'lessons', awemeId});
  await selectPractice('操作类型', 'mixed');
  const {rows: [lesson]} = await selectPractice('归纳级别', 'observation');
  const report = panel.locator('.learning-lesson');
  await report.locator('summary').click();
  await report.getByText(lesson.nextCheck, {exact: true}).waitFor();
  assert.ok((await report.innerText()).includes(lesson.caution));
  const evidence = lesson.evidence[0];
  const details = await submit('查看案例', 'operatorLessons', report);
  assert.deepEqual(requests.at(-1), {...firstPractice, roomId: evidence.roomId, limit: 50});
  assert.equal(details.rows[0].id, evidence.episodeId);
  await report.getByRole('table', {name: '整场同期消耗与企业乙实单'}).waitFor();
  await layout(admin);
  await click(report, '收起案例');
  await submit('查看复盘 ' + evidence.roomId, 'sessionReviews', report);
  assert.ok((await report.innerText()).includes(original.rows[0].summary));
  await click(report, '收起场次');
  await submit('实战案例', 'operatorLessons');
  assert.equal(await entries.count(), 1);
  assert.equal(await panel.getByRole('combobox', {name: '主播'}).inputValue(), awemeId);
  await admin.page.setViewportSize({width: 320, height: 720});
  await click(panel, '筛选 2');
  await selectPractice('操作类型', 'budgetUp');
  assert.match(await entry.innerText(), /上调预算.*¥300\.00 → ¥600\.00/su);
  await layout(admin);
  assert.doesNotMatch(await panel.textContent(), /隔离验收/u);
  assert.ok(requests.every(row => ['overview', 'agentOverview', 'operatorLessons', 'sessionReviews'].includes(row.action)));
});

test('投手实战标注须管理员确认，跨设备可见，清除和撤权后不再显示', options, async t => {
  const {center, open} = await fixture(t, {deskControl: [], ordersEnabled: true});
  operationsHistory(center.db);
  const admin = await open('admin');
  const {panel, submit, requests} = admin;
  await submit('AI 知识库', 'overview');
  await admin.dialog.getByRole('tab', {name: '更多'}).click();
  await submit('查看权限', 'permissions');
  for (const id of pair) await panel.getByRole('checkbox', {name: '广告户 ' + id}).check();
  await click(panel, '核对变更');
  await submit('确认保存', 'grant');
  await submit('团队 AI 经验', 'operatorLessons');
  const {awemeId} = demoAccounts[0].host;
  const {rows: [row]} = await admin.selectPractice('主播', awemeId);
  const editor = panel.locator('.learning-episode').first();
  await editor.locator(':scope > summary').click();
  await editor.getByText('未记录操作原因').waitFor();
  await editor.getByText('补充标注', {exact: true}).click();
  const choice = editor.getByRole('combobox', {name: '操作原因'});
  assert.ok(await editor.getByRole('button', {name: '保存标注'}).isDisabled());
  await choice.selectOption('test');
  assert.ok(!requests.some(item => item.action === 'operatorReason'));
  await layout(admin);
  const saved = await submit('保存标注', 'operatorReason', editor);
  const input = {action: 'operatorReason', roomId: row.roomId, episodeId: row.id, updatedAt: 0, code: 'test'};
  assert.deepEqual(requests.at(-1), input);
  assert.ok(saved.reason.updatedAt > 0);
  await editor.getByText('团队复盘标注 · 试探调整').waitFor();
  const reader = await open('desk');
  await reader.submit('AI 知识库', 'central');
  const page = await reader.submit('团队 AI 经验', 'operatorLessons');
  assert.ok(page.sources.every(source => source.awemeId === awemeId));
  assert.deepEqual(page.rows.map(item => item.roomId).sort(), [0, 10, 20].map(roomNumber).sort());
  assert.deepEqual(page.rows[0].reason, saved.reason);
  const current = reader.panel.locator('.learning-episode').first();
  await current.locator(':scope > summary').click();
  await current.getByText('团队复盘标注 · 试探调整').waitFor();
  assert.doesNotMatch(await reader.panel.textContent(), /修改标注|补充标注|保存标注|隔离验收/u);
  await editor.getByText('修改标注', {exact: true}).click();
  await choice.selectOption('unknown');
  const cleared = await submit('保存标注', 'operatorReason', editor);
  assert.deepEqual(requests.at(-1), {...input, code: 'unknown', updatedAt: saved.reason.updatedAt});
  assert.ok(cleared.reason.updatedAt > saved.reason.updatedAt);
  await editor.getByText('未记录操作原因').waitFor();
  assert.equal((await reader.submit('刷新', 'operatorLessons')).rows[0].reason.code, 'unknown');
  await current.locator(':scope > summary').click();
  await current.getByText('未记录操作原因').waitFor();
  assert.doesNotMatch(await reader.panel.textContent(), /团队复盘标注 · 试探调整|修改标注|补充标注|保存标注/u);
  await reader.submit('查看复盘 ' + row.roomId, 'sessionReviews', current);
  assert.ok(!reader.requests.some(item => item.action === 'operatorReason'));
  await submit('返回知识库', 'overview');
  await admin.dialog.getByRole('tab', {name: '更多'}).click();
  await submit('查看权限', 'permissions');
  await click(panel, '撤回全部');
  await submit('确认撤回', 'grant');
  await reader.dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await reader.panel.textContent(), '');
});

function archivedReviews(db) {
  const sunday = Date.parse('2025-01-05T10:00:00+08:00'), week = 7 * 86_400_000;
  const start = sunday + (Math.floor((Date.now() - sunday) / week) - 2) * week;
  const {awemeId, anchorId, name} = demoAccounts[0].host;
  const {view, firstAction} = operatorStudy({start, accountIds: pair, awemeId, anchorId, anchorName: name});
  const {record, read} = centerRecords(db, start);
  for (const n of [1, 2, 3, 4, 5, 6, 8, 9]) {
    if (n === 1) {
      record(view(n, 5, 1000, 1));
      record(view(n, 15, 3000, 3));
      record(view(n, 17, 3400, 4));
      record(view(n, 28, 5500, 5));
    }
    record(view(n, 30, 6000, n === 6 ? 0 : 6));
    const closed = view(n, 55, n === 2 ? 11000 : 8000, n === 6 ? 0 : 10);
    record(closed);
    if (n === 1) read(closed.rooms[0], firstAction(1));
  }
  const changed = db.prepare("UPDATE td_settlement SET status='checking' WHERE roomId=?").run(roomNumber(9));
  assert.equal(changed.changes, 1);
}

test('无上报案例也能筛选历史自动复盘，在跨场验证中回看来源、支持和反例，待核读数不计零', options, async t => {
  const {center, open} = await fixture(t, {deskControl: [], ordersEnabled: true});
  archivedReviews(center.db);
  const admin = await open('admin');
  const {panel, requests, submit} = admin;
  await submit('AI 知识库', 'overview');
  await submit('团队 AI 经验', 'operatorLessons');
  const experience = await submit('归纳经验', 'experiencePatterns');
  assert.equal(await panel.getByRole('button', {name: '归纳经验'}).getAttribute('aria-pressed'), 'true');
  assert.ok(experience.rows.some(row => row.kind === 'openingCost'));
  const {rows, total} = await submit('每场复盘', 'sessionReviews');
  assert.equal(total, rows.length);
  assert.equal(await panel.getByRole('button', {name: '每场复盘'}).getAttribute('aria-pressed'), 'true');
  const reports = panel.locator('.learning-review');
  assert.equal(await reports.count(), total);
  const {awemeId} = demoAccounts[0].host;
  const sessions = rows.filter(row => row.awemeId === awemeId);
  assert.deepEqual(sessions.map(row => row.roomId), [9, 8, 6, 5, 4, 3, 2, 1].map(roomNumber));
  await panel.getByRole('searchbox', {name: '搜索复盘'}).fill('@' + awemeId);
  assert.equal(await reports.count(), 8);
  const first = sessions.at(-1), result = first.validation;
  assert.deepEqual([result.status, result.support, result.against], ['validated', 4, 1]);
  assert.deepEqual(result.againstRoomIds, [roomNumber(2)]);
  assert.equal(first.stages.length, 2);
  assert.equal(sessions[0].orderCount, null);
  assert.match(first.operatorSummary, /调整出价 1 次/u);
  const filter = panel.getByRole('combobox', {name: '复盘范围'});
  await filter.selectOption('pending');
  assert.equal(await reports.count(), 1);
  assert.match(await reports.innerText(), /消耗待核实.*实单待核实/su);
  assert.doesNotMatch(await reports.innerText(), /¥0\.00| 0 单|零实单/u);
  await filter.selectOption('zero');
  assert.equal(await reports.count(), 1);
  assert.match(await reports.innerText(), /零实单，无法计算.*¥80\.00.*0 单/su);
  await click(panel, '清空筛选');
  await panel.getByRole('searchbox', {name: '搜索复盘'}).fill(first.roomId);
  assert.equal(await reports.count(), 1);
  await reports.locator('summary').click();
  await reports.getByText('经验教训', {exact: true}).waitFor();
  const detail = await reports.innerText();
  for (const expected of [first.summary, first.lesson, first.nextCheck, first.operatorSummary, first.aiSummary,
    ...first.stages, ...first.limitations, result.claim, result.reason, ...pair, '人工操作', 'AI 判断', '下次核对']) {
    assert.ok(detail.includes(expected), expected);
  }
  await layout(admin);
  await click(panel, '跨场验证');
  await panel.getByRole('combobox', {name: '验证状态'}).selectOption('validated');
  assert.equal(await reports.count(), rows.filter(row => row.validation.status === 'validated').length);
  await filter.selectOption('against');
  assert.equal(await reports.count(), 1);
  await reports.locator('summary').click();
  await reports.getByText('来源场次').waitFor();
  assert.match(await reports.innerText(), /已验证.*支持 4 场.*反例 1 场/su);
  await click(reports, '查看复盘 ' + roomNumber(2));
  const evidence = reports.locator('.learning-proof');
  assert.match(await evidence.innerText(), /实单成本 ¥11\.00/u);
  await click(reports, '查看复盘 ' + roomNumber(8));
  assert.match(await evidence.innerText(), /实单成本 ¥8\.00/u);
  await layout(admin);
  await click(reports, '收起场次');
  assert.equal(await evidence.count(), 0);
  await click(panel, '每场复盘');
  assert.equal(await panel.getByRole('searchbox', {name: '搜索复盘'}).inputValue(), first.roomId);
  assert.deepEqual(requests, [{action: 'overview'}, {action: 'agentOverview'}, firstPractice, {action: 'experiencePatterns'}, {action: 'sessionReviews'}]);
});

test('查找早于首批 256 场的复盘，继续读历史时保留搜索条件', options, async t => {
  const {center, open} = await fixture(t, {deskControl: [], ordersEnabled: true});
  const start = Math.floor(Date.now() / 1000) * 1000 - 18 * 86_400_000;
  const {record} = centerRecords(center.db, start);
  const {awemeId, anchorId, name: anchorName} = demoAccounts[0].host;
  const historical = n => String(88891100000000000001n + BigInt(n));
  for (let n = 0; n < 257; n++) {
    const {view} = operatorStudy({start: start + n * 3_600_000, awemeId, anchorId, accountIds: pair, anchorName});
    const sample = view(0, 55, 9000 + n, n % 5 + 1);
    sample.rooms[0].roomId = historical(n);
    record(sample);
  }
  const {panel, submit, requests} = await open('admin');
  await submit('AI 知识库', 'overview');
  await submit('团队 AI 经验', 'operatorLessons');
  await submit('归纳经验', 'experiencePatterns');
  const first = await submit('每场复盘', 'sessionReviews');
  assert.equal(first.rows.length, 256);
  const search = panel.getByRole('searchbox', {name: '搜索复盘'});
  await search.fill(historical(0));
  await panel.getByText('没有符合条件的复盘。', {exact: true}).waitFor();
  const more = await submit('载入更早场次', 'sessionReviews');
  assert.equal(more.rows.length, first.total - 256);
  assert.equal(await search.inputValue(), historical(0));
  const detail = panel.locator('.learning-review');
  assert.equal(await detail.count(), 1);
  assert.ok((await detail.innerText()).includes(historical(0)));
  await detail.locator('summary').click();
  await detail.getByText('下次核对', {exact: true}).waitFor();
  assert.deepEqual(requests.at(-1), {action: 'sessionReviews', offset: 256});
});

test('本机知识库可用时按需核对团队权限，未授权或中心断连均显示提示并清空原记录', options, async t => {
  const {center, open} = await fixture(t, {deskControl: pair.slice(0, 1), ordersEnabled: true});
  const member = await open('desk');
  await member.submit('AI 知识库', 'overview');
  const denied = await member.submit('团队 AI 经验', 'agentOverview');
  assert.deepEqual([denied.canRead, denied.canContribute], [false, false]);
  await member.panel.getByText(/团队 AI 经验暂不可用/u).waitFor();
  assert.equal(await member.panel.getByRole('button').count(), 0);
  assert.equal(await member.dialog.getByRole('button', {name: '贡献权限'}).count(), 0);
  await member.submit('返回知识库', 'overview');
  const admin = await open('admin');
  await admin.submit('AI 知识库', 'overview');
  await admin.submit('团队 AI 经验', 'agentOverview');
  await click(admin.panel, '案例与同期结果');
  await admin.panel.getByText('授权范围内暂无可查看的案例。').waitFor();
  await center.close();
  assert.ok((await admin.request('刷新', 'agentOverview')).status() >= 500);
  await admin.dialog.locator('#learning-message[data-tone="bad"]').filter({hasText: '团队 AI 经验暂不可用'}).waitFor();
  assert.equal(await admin.panel.textContent(), '');
  assert.ok(await admin.dialog.getByRole('button', {name: '刷新', exact: true}).isEnabled());
});

test('未设置的授权户组只启用开场参考，可直接关闭，启用额外复核仍需单独同意', options, async t => {
  const {open} = await fixture(t, {deskControl: [], ordersEnabled: true});
  const {panel, submit, dialog} = await open('admin');
  const {awemeId} = demoAccounts[0].host;
  const setting = data => data.settings.find(row => row.awemeId === awemeId);
  const initial = setting(await submit('AI 知识库', 'overview'));
  assert.deepEqual([initial.updatedAt, initial.history], [0, false]);
  await dialog.getByRole('tab', {name: '更多'}).click();
  await click(panel, '历史辅助');
  const item = panel.getByRole('article').filter({hasText: awemeId});
  await item.getByText('仅开场参考').waitFor();
  const start = item.getByRole('button', {name: '开启历史辅助'});
  assert.ok(await start.isDisabled());
  const off = setting(await submit('关闭开场参考', 'settings', item));
  assert.ok(off.updatedAt > initial.updatedAt);
  assert.deepEqual([off.history, off.trial], [false, false]);
  const refreshed = await submit('刷新', 'overview');
  const saved = setting(refreshed);
  const binding = refreshed.sessions.find(row => row.roomId === off.roomId);
  assert.deepEqual(saved, {...off, roomToken: binding.roomToken});
  await item.getByText('未开启', {exact: true}).waitFor();
  assert.equal(await item.getByRole('button', {name: '关闭开场参考'}).count(), 0);
  assert.ok(await start.isDisabled());
  await item.getByRole('checkbox', {name: /我同意/u}).check();
  assert.equal(setting(await submit('开启历史辅助', 'settings', item)).history, true);
  await item.getByText('开场参考与额外复核').waitFor();
  assert.equal(setting(await submit('关闭历史辅助', 'settings', item)).history, false);
  await item.getByText('未开启', {exact: true}).waitFor();
});
