import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startOrgbravoDemo} from '../scripts/orgbravo-demo.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';
import {centerRecords, historyBinding, operatorStudy, roomNumber, startHistoryClient, startOperatorStudy}
  from './orgbravo-learning-operator-history-fixture.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '通过项目离线沙箱和 Playwright 运行 Chrome 验收', timeout: 60_000};
const {roomId, awemeId} = demoAccounts[0].host;
const accounts = demoAccounts.map(row => row.accountId);
const choice = (region, name) => region.getByRole('combobox', {name, exact: true});
const click = (region, name) => region.getByRole('button', {name, exact: true}).click();
const mainTabs = ['场次学习', '总经验', '更多'];

async function expand(region, name) {
  const summary = region.locator('summary').filter({hasText: name});
  if (!await summary.evaluate(node => node.parentElement.open)) await summary.click();
}

async function manage(region, action) {
  await expand(region, '管理经验');
  await click(region, action);
}

async function selectSource(panel, roomId) {
  await expand(panel, '手动添加经验');
  await choice(panel, '选择来源场次').selectOption(roomId);
}

async function openBrowser(t, url) {
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const errors = [], requests = [], assets = [];
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });
  const context = await browser.newContext({serviceWorkers: 'block', viewport: {width: 1440, height: 970},
    locale: 'zh-CN', timezoneId: 'America/Los_Angeles'});
  context.setDefaultTimeout(7500);
  context.on('request', req => {
    const {origin, pathname} = new URL(req.url());
    if (origin !== url) errors.push('出现非本机请求');
    if (pathname === '/learning.js' || pathname === '/learning.css') assets.push(pathname);
    if (req.method() !== 'POST') return;
    if (req.headers()['x-orgbravo'] !== '2.0' || req.headers()['content-type'] !== 'application/json') errors.push('请求协议不符');
    requests.push({path: pathname, body: req.postDataJSON()});
  });
  async function open(visible = true) {
    const page = await context.newPage();
    page.on('pageerror', cause => errors.push(cause.message));
    page.on('console', msg => { if (/content security policy/iu.test(msg.text())) errors.push(msg.text()); });
    await page.goto(url);
    if (visible) await page.locator('#open-learning:enabled').waitFor();
    else await page.locator('#workspace-identity').filter({hasText: '只读'}).waitFor();
    const dialog = page.locator('#learning-dialog');
    const panel = dialog.locator('#learning-content');
    const tab = name => dialog.getByRole('tab', {name, exact: true}).click();
    const tool = async name => {
      const tools = panel.getByRole('group', {name: '更多工具'});
      if (!await tools.isVisible()) await tab('更多');
      await click(tools, name);
    };
    const message = label => dialog.locator('#learning-message').filter({hasText: label}).waitFor();
    const request = async (action, press) => {
      const response = page.waitForResponse(res => res.url() === url + '/api/learning' && res.request().postDataJSON().action === action);
      await press();
      const result = await response;
      const data = await result.json();
      assert.equal(result.status(), 200, data.error);
      await dialog.locator('#learning-content[data-ready="true"][aria-busy="false"]').waitFor().catch(async error => {
        error.message += '\n' + action + ' · ' + await dialog.locator('#learning-message').textContent() +
          ' · ' + await page.locator('#operation-status').textContent();
        throw error;
      });
      return data;
    };
    const submit = (name, action, region = dialog) => request(action, () => click(region, name));
    return {page, dialog, panel, tab, tool, submit, request, message};
  }
  return {open, requests, assets};
}

async function layout(page, sizes) {
  for (const width of sizes) {
    await page.setViewportSize({width, height: width < 700 ? 720 : 940});
    const overflow = await page.locator('#learning-dialog').evaluate(root => {
      const clipped = [...root.querySelectorAll('button,dt,dd,label,td,summary,.learning-table,.dialog-body,.detail-tabs')].filter(node => {
        const bounds = node.getBoundingClientRect();
        return bounds.width && (bounds.left < -1 || bounds.right > root.ownerDocument.documentElement.clientWidth + 1 ||
          node.scrollWidth > node.clientWidth + 1);
      });
      if (root.scrollWidth > root.clientWidth + 1) clipped.push(root);
      return clipped.map(node => [node.tagName, node.className, node.textContent.slice(0, 30)]);
    });
    assert.deepEqual(overflow, [], '宽度 ' + width + '，存在溢出 ' + JSON.stringify(overflow));
  }
}

test('本机演示按需展示复盘，保存标注和版本化经验，合并、归档和恢复，全程不向模型或投放接口发请求', options, async t => {
  const demo = await startOrgbravoDemo();
  t.after(() => demo.close());
  const {open, requests, assets} = await openBrowser(t, demo.url);
  const {page, dialog, panel, tool, submit, request, message} = await open();
  assert.deepEqual(assets, []);
  assert.deepEqual(requests, []);
  const initial = await submit('AI 知识库', 'overview', page.locator('#live-overview'));
  assert.equal(initial.demo, true);
  assert.deepEqual(await dialog.getByRole('tab').allTextContents(), mainTabs);
  await panel.getByText('学习状态', {exact: true}).waitFor();
  assert.deepEqual(assets.sort(), ['/learning.css', '/learning.js']);
  assert.deepEqual(requests, [{path: '/api/learning', body: {action: 'overview'}}]);
  await layout(page, [1440, 800, 390, 320]);
  const search = panel.getByRole('searchbox', {name: '搜索场次'});
  await search.fill('不存在的场次');
  await panel.getByText('没有符合条件的场次。').waitFor();
  await search.fill(awemeId);
  await click(panel, '筛选');
  await choice(panel, '直播状态').selectOption('LIVING');
  assert.equal(await panel.getByRole('button', {name: '查看详情'}).count(), 1);
  const detail = await submit('查看详情', 'detail');
  assert.equal(detail.session.roomId, roomId);
  assert.ok(detail.eventCount >= detail.events.length);
  assert.equal(await panel.getByText(/GPT 三组盲测/u).count(), 0);
  await panel.locator('summary').filter({hasText: '编辑目标与业务标注'}).click();
  await panel.getByLabel('目标实单成本（元/单）').fill('35.001');
  await panel.getByLabel('目标出单量（单）').fill('50');
  await click(panel, '保存标注');
  assert.equal(requests.at(-1).body.action, 'detail');
  await panel.getByLabel('目标实单成本（元/单）').fill('35.01');
  await panel.getByLabel('产品', {exact: true}).fill('双人套餐');
  await panel.getByLabel('本场有促销').check();
  await panel.getByLabel('存在人工干预').check();
  await panel.getByLabel('业务说明').fill('本轮换品 <b>组合</b>');
  await layout(page, [320, 1440]);
  const annotated = await submit('保存标注', 'annotate');
  const row = annotated.sessions.find(item => item.roomId === roomId);
  assert.deepEqual([row.targetCostFen, row.targetOrders, row.product, row.promotion, row.manual],
    [3501, 50, '双人套餐', true, true]);
  await message('已保存本场标注');
  await panel.getByText('本轮换品 <b>组合</b>', {exact: true}).waitFor();
  assert.equal(await panel.locator('b').count(), 0);
  await click(panel, '新建经验');
  assert.equal(await choice(panel, '投放动作').locator('option').count(), 1);
  await panel.getByLabel('经验内容').fill('促销期间观察另一完整时段再判断');
  await choice(panel, '判断方向').selectOption('over');
  await layout(page, [320, 1440]);
  const first = await submit('保存为候选', 'create');
  const card = first.cards.find(item => item.text === '促销期间观察另一完整时段再判断');
  assert.equal(card.version, 1);
  assert.equal(card.status, 'candidate');
  const item = panel.getByRole('article').filter({has: page.locator('.learning-note').filter({hasText: '促销期间'})});
  await manage(item, '编辑');
  await panel.getByLabel('经验内容').fill('促销期间对比下个完整窗口');
  const edited = await submit('保存新版本', 'edit');
  assert.equal(edited.cards.find(row => row.id === card.id).version, 2);
  const versions = await request('versions', () => manage(item, '版本记录'));
  assert.equal(versions.lifecycle.version, 2);
  assert.equal(versions.lifecycle.reconstructed, true);
  assert.deepEqual(versions.lifecycle.events.map(row => row.kind), ['version']);
  await panel.getByRole('heading', {name: '评分依据'}).waitFor();
  await panel.getByText('暂无留出对照，无法判断额外改善。', {exact: true}).waitFor();
  await expand(panel, '版本记录与适用范围');
  assert.deepEqual(versions.versions.map(row => row.version).sort(), [1, 2]);
  for (const row of versions.versions) {
    assert.ok(row.changeReason);
    await panel.locator('details[open]').getByText(row.changeReason, {exact: true}).waitFor();
  }
  await layout(page, [1440, 320]);
  const earlier = await request('versions', () => choice(panel, '查看版本').selectOption('1'));
  assert.equal(earlier.lifecycle.version, 1);
  await panel.getByText(/旧版已于.*不可引用/u).waitFor();
  assert.equal(await panel.getByText('管理经验', {exact: true}).count(), 0);
  await click(panel, '返回总经验');
  for (const [label, action, mode] of [['暂停', 'pause', 'paused'], ['归档', 'archive', 'archived'], ['恢复并复核', 'restore', 'auto']]) {
    await manage(item, label);
    const response = await submit('确认' + label, action);
    assert.equal(response.cards.find(row => row.id === card.id).mode, mode);
  }
  await selectSource(panel, roomId);
  await click(panel, '新建经验');
  await panel.getByLabel('经验内容').fill('新的同条件经验');
  await choice(panel, '判断方向').selectOption('over');
  await choice(panel, '直播阶段').selectOption(card.condition.stage);
  await choice(panel, '当前成本状态').selectOption(card.condition.band);
  const second = await submit('保存为候选', 'create');
  assert.equal(second.cards.find(row => row.id === card.id).duplicates.length, 1);
  await request('versions', () => click(item, '评分与逐场记录'));
  await click(panel, '合并重复经验');
  const merged = await submit('确认合并', 'merge');
  const kept = merged.cards.find(row => row.id === card.id);
  assert.ok(kept.merged.length);
  await manage(item, '拆分条件');
  assert.equal(await panel.getByLabel('经验内容').inputValue(), kept.text);
  await click(panel, '拆分为新候选');
  assert.equal(requests.at(-1).body.action, 'merge');
  await panel.getByLabel('产品', {exact: true}).fill('三人套餐');
  await choice(panel, '开播星期').selectOption('weekend');
  await choice(panel, '开播时段').selectOption('evening');
  const split = await submit('拆分为新候选', 'split');
  const candidate = split.cards.find(row => row.splitFrom?.id === kept.id);
  assert.equal(candidate.splitFrom.version, kept.version);
  assert.equal(candidate.condition.product, '三人套餐');
  assert.equal(candidate.condition.weekGroup, 'weekend');
  assert.equal(candidate.condition.openingPeriod, 'evening');
  assert.equal(candidate.status, 'candidate');
  assert.equal(split.cards.find(row => row.id === kept.id).version, kept.version);
  await tool('健康看板');
  await panel.getByRole('heading', {name: '订单回传延迟'}).waitFor();
  await panel.getByRole('heading', {name: '模型与程序的预测偏差'}).waitFor();
  assert.ok(merged.diagnostics.delay.comparableRooms >= 0);
  await layout(page, [320, 1440]);
  await tool('学习漏斗');
  await panel.getByRole('heading', {name: '学习漏斗', exact: true}).waitFor();
  await panel.locator('.learning-funnel-counts').first().waitFor();
  await layout(page, [320, 1440]);
  await tool('回测与影子');
  await panel.getByText(/本机程序计算三种方法的误差，不调用模型/u).waitFor();
  await submit('运行回测', 'replay');
  await layout(page, [1440, 390, 320]);
  await tool('历史辅助');
  await panel.locator('summary').filter({hasText: '本机如何处理经验'}).click();
  await layout(page, [320, 1440]);
  assert.deepEqual(await panel.locator('button:enabled').allTextContents(), ['健康看板', '学习漏斗', '回测与影子', '历史辅助']);
  await dialog.locator('[aria-selected="true"]').press('Home');
  assert.equal(await dialog.locator('[aria-selected="true"]').textContent(), '场次学习');
  await click(dialog, '关闭');
  assert.equal(await panel.textContent(), '');
  assert.ok(await page.locator('#open-learning').evaluate(node => node === node.ownerDocument.activeElement));
  await page.locator('#room-grid .room-item[data-room-id="' + roomId + '"] > button.room-card').click();
  await page.locator('#room-learning').click();
  await panel.getByText('本轮换品 <b>组合</b>', {exact: true}).waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await dialog.waitFor({state: 'hidden'});
  assert.deepEqual(await page.evaluate(() => [globalThis.localStorage.length, globalThis.sessionStorage.length]), [0, 0]);
  assert.ok(requests.every(({path, body}) => path === '/api/learning' && !['review', 'settings', 'experiment', 'sync'].includes(body.action)));
});

async function collectHistory(directory, url, token) {
  const {learningKey, scope} = await historyBinding(directory, url, token);
  const db = openPrivateDb(directory, 'learning.sqlite');
  try {
    const minute = 60_000, first = Date.now() - 7 * 86_400_000;
    const history = [];
    let at;
    const service = createLearning({db, scope, now: () => at, demo: false});
    const accountIds = accounts.slice(0, 2);
    const directory = {version: '2.0', company: 'orgbravo', controlAccountIds: [accounts[0]],
      accounts: accountIds.map(accountId => ({accountId, awemes: [{awemeId}]})),
      health: {ordersEnabled: true, directoryReady: true}};
    for (let index = 0; index < 6; index++) {
      const startedAt = first + index * 86_400_000, close = startedAt + 20 * minute;
      const base = {...demoAccounts[0].host, spendCoverage: 'confirmed', orderScope: 'anchorRoom', spendScope: 'selectedAccounts', accountIds, learningKey, roomId: String(990100 + index), startedAt, partial: false};
      function capture(time, spendFen, orderCount) {
        at = time;
        const endedAt = at >= close ? close : null;
        const through = endedAt ?? at;
        const room = {...base, observedAt: at, ordersAt: at, sessionSpendFen: spendFen, orderCount,
          endedAt, status: endedAt ? 'END' : 'LIVING',
          spendByAccount: accountIds.map(accountId => ({accountId, fen: spendFen / 2, at})),
          costBasis: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: 0}};
        service.observe({...directory, asOf: at, rooms: [room]});
        return room;
      }
      const room = capture(startedAt + 10 * minute, 1000, 2);
      const ticket = service.begin({kind: 'analysis', room, accountId: null, edition: 'room', paired: true,
        targetCostFen: index === 5 ? 550 : 500, targetOrders: 5, input: JSON.stringify({本场消耗分: 1000, 本场实单数: 2,
          核算消耗分: 1000, 核算实单数: 2, 核算截止时间毫秒: at, 核算后新增消耗分: 0})});
      await ticket.compare({action: 'observe', edition: 'room'});
      ticket.record({phase: 'observed', action: 'observe'});
      capture(close, 2000, 2);
      history.push(capture(close + 15 * minute, 2000, 5));
    }
    const store = createLearningStore({db, scope});
    const [source] = store.list('card');
    const id = randomUUID();
    store.transaction(() => store.append('card', id, {...source, id, origin: 'manual', version: 1, mode: 'paused',
      text: '旧版调幅经验', condition: {...source.condition, action: 'adjust', accountId: accounts[0], edition: 'task'}}, at));
    return history;
  } finally { db.close(); }
}

test('回环中心中核对多场预测与补单，按户组启停历史辅助，拒绝过期版本并在撤权后清空详情', options, async t => {
  const {center, client, device} = await startHistoryClient(t, accounts.slice(0, 1), collectHistory);
  const {open, requests} = await openBrowser(t, client.url);
  async function enter() {
    const ui = await open();
    await ui.page.locator('#workspace-identity').filter({hasText: /手动调控|可申请托管/u}).waitFor();
    const data = await ui.submit('AI 知识库', 'overview', ui.page.locator('#live-overview'));
    const setting = data.settings.find(row => row.awemeId === awemeId);
    assert.deepEqual(setting.accountIds, accounts.slice(0, 2));
    assert.equal(setting.history, false);
    assert.equal(data.diagnostics.delay.lateRooms, 6);
    assert.equal(data.diagnostics.delay.riskFlips, 6);
    assert.deepEqual(data.diagnostics.bias.map(row => [row.source, row.count, row.ordersBias]), [['baseline', 6, -1]]);
    assert.equal(data.replay.rooms, 6);
    assert.ok(data.cards.some(row => row.origin === 'auto' && row.eligible));
    await ui.tool('历史辅助');
    const item = ui.panel.getByRole('article').filter({hasText: awemeId});
    const start = item.getByRole('button', {name: '开启历史辅助'});
    assert.ok(await start.isDisabled());
    await item.getByRole('checkbox', {name: /我同意/u}).check();
    assert.ok(await start.isEnabled());
    return {...ui, item, start};
  }
  const first = await enter(), second = await enter();
  const {item, panel, tab, submit, page, dialog, tool, request} = first;
  await item.getByLabel('按整场随机留出一半作对照').check();
  await layout(page, [320, 1440]);
  const enabled = await submit('开启历史辅助', 'settings', item);
  assert.deepEqual(enabled.settings.filter(row => row.history).map(row => [row.awemeId, row.trial]), [[awemeId, true]]);
  const stale = second.page.waitForResponse(res => res.url() === client.url + '/api/learning' &&
    res.request().postDataJSON().action === 'settings');
  await second.start.click();
  assert.equal((await stale).status(), 409);
  await second.dialog.locator('#learning-message[data-tone="bad"]').waitFor();
  assert.equal(await second.panel.textContent(), '');
  assert.ok(await second.dialog.locator('#learning-refresh').evaluate(button => button.ownerDocument.activeElement === button));
  const reloaded = await second.submit('刷新', 'overview');
  assert.equal(reloaded.settings.find(row => row.awemeId === awemeId).trial, true);
  await second.item.getByRole('button', {name: '关闭历史辅助'}).waitFor();
  await second.page.close();
  await item.getByLabel('按整场随机留出一半作对照').uncheck();
  const updated = await submit('保存对照设置', 'settings', item);
  assert.equal(updated.settings.find(row => row.awemeId === awemeId).trial, false);
  const disabled = await submit('关闭历史辅助', 'settings', item);
  assert.ok(disabled.settings.every(row => !row.history));
  await tool('健康看板');
  await panel.getByRole('table', {name: '预测偏差分组'}).getByText('-1 单').waitFor();
  await panel.getByRole('table', {name: '主播分阶段经营数据'}).waitFor();
  await layout(page, [980, 320, 1440]);
  await tool('回测与影子');
  await panel.getByRole('table', {name: '补单误判对照'}).waitFor();
  await panel.getByRole('table', {name: '完整匹配的逐场对照'}).waitFor();
  await panel.getByText('GPT 三组盲测汇总', {exact: true}).waitFor();
  await layout(page, [320, 980, 1440]);
  await tab('场次学习');
  await panel.getByRole('searchbox', {name: '搜索场次'}).fill('990105');
  const history = await submit('查看详情', 'detail');
  assert.equal(history.points[0].experimentEligible, true);
  const supported = history.contributions.find(row => row.role === 'support');
  assert.ok(supported?.evidence.length);
  const support = panel.getByRole('article').filter({hasText: supported.text}).filter({hasText: '支持窗口'});
  await support.getByText('支持', {exact: true}).waitFor();
  const opened = await request('versions', () => click(support, '查看经验'));
  assert.equal(opened.lifecycle.version, supported.version);
  assert.equal(opened.versions[0].id, supported.id);
  assert.equal(opened.lifecycle.events[0].roomId, '990105');
  await panel.getByText('逐场迭代 · 6 条', {exact: true}).waitFor();
  await panel.getByText(/基础分 .*$/u).waitFor();
  await layout(page, [1440, 920, 390, 320, 1440]);
  await submit('刷新', 'overview');
  await panel.getByRole('heading', {name: '评分依据'}).waitFor();
  const fromEvent = await submit('场次 990104', 'detail');
  assert.equal(fromEvent.session.roomId, '990104');
  await panel.getByText(/房间号 990104/u).waitFor();
  await submit('返回经验', 'versions');
  assert.ok(await panel.getByRole('button', {name: '场次 990104'}).evaluate(node => node === node.ownerDocument.activeElement));
  await submit('返回场次', 'detail');
  assert.ok(await support.getByRole('button', {name: '查看经验'}).evaluate(node => node === node.ownerDocument.activeElement));
  await expand(panel, '决策快照与回执');
  await panel.locator('summary').filter({hasText: '只读分析'}).click();
  await panel.locator('summary').filter({hasText: '完整脱敏快照'}).click();
  await panel.getByText('本场程序外推', {exact: true}).waitFor();
  await expand(panel, '影子预测与实测');
  await panel.locator('summary').filter({hasText: '可做 GPT 三组盲测'}).click();
  await panel.getByRole('table', {name: '未来 10 分钟影子预测'}).waitFor();
  assert.equal(await panel.getByRole('button', {name: '开始 GPT 三组盲测'}).count(), 0);
  await layout(page, [320, 980, 1440]);
  await click(panel, '返回列表');
  assert.equal(await panel.getByRole('searchbox', {name: '搜索场次'}).inputValue(), '990105');
  assert.ok(await panel.getByRole('button', {name: '查看详情'}).evaluate(node => node === node.ownerDocument.activeElement));
  await tool('补录场次');
  await submit('补录中心场次', 'sync');
  await panel.getByRole('searchbox', {name: '搜索场次'}).fill(roomId);
  await submit('查看详情', 'detail');
  await click(panel, '新建经验');
  await choice(panel, '投放动作').selectOption('adjust');
  assert.deepEqual(await choice(panel, '投放对象').locator('option').allTextContents(), ['定向溢价任务']);
  assert.deepEqual(await choice(panel, '广告户').locator('option').allTextContents(), ['请选择广告户', accounts[0]]);
  const delta = choice(panel, '调幅（百分点）');
  assert.deepEqual(await delta.locator('option').evaluateAll(options => options.map(row => row.value)),
    ['', '-5', '-4', '-3', '-2', '-1', '1', '2', '3', '4', '5']);
  await click(panel, '取消编辑');
  await tab('总经验');
  const old = panel.getByRole('article').filter({hasText: '旧版调幅经验'});
  await old.getByText('调幅不全，不能引用').waitFor();
  assert.equal(await old.getByText('可引用', {exact: true}).count(), 0);
  assert.equal(await old.getByRole('button', {name: '恢复并复核'}).count(), 0);
  await manage(old, '编辑');
  assert.equal(await delta.inputValue(), '');
  await click(panel, '保存新版本');
  assert.equal(requests.at(-1).body.action, 'detail');
  await click(panel, '取消编辑');
  const example = panel.getByRole('article').first();
  await example.getByText('可引用', {exact: true}).waitFor();
  const details = await request('versions', () => click(example, '评分与逐场记录'));
  assert.equal(details.lifecycle.total, 6);
  assert.equal(details.lifecycle.events.filter(row => row.kind === 'validated').length, 5);
  await panel.getByText('预测一致率 100%', {exact: true}).waitFor();
  await panel.getByText(/留出效用 50 分.*预测误差基本持平/u).waitFor();
  await expand(panel, '版本记录与适用范围');
  await panel.getByText(/原目标 .*成本达标/u).waitFor();
  await click(panel, '返回总经验');
  await selectSource(panel, roomId);
  await click(panel, '新建经验');
  assert.ok(await delta.isHidden());
  await panel.getByLabel('经验内容').fill('上调后复核出单速度');
  await choice(panel, '判断方向').selectOption('within');
  await choice(panel, '投放动作').selectOption('adjust');
  await choice(panel, '广告户').selectOption(accounts[0]);
  await panel.getByLabel('目标实单成本（元/单）').fill('18');
  await panel.getByLabel('目标出单量（单）').fill('50');
  await click(panel, '保存为候选');
  assert.ok(await delta.evaluate(node => node.validity.valueMissing));
  await delta.selectOption('5');
  await layout(page, [320, 1440]);
  const created = await submit('保存为候选', 'create');
  const card = created.cards.find(row => row.text === '上调后复核出单速度');
  assert.equal(card.condition.rateDelta, 5);
  const adjustment = panel.getByRole('article').filter({hasText: card.text});
  assert.match(await adjustment.innerText(), /上调 5 个百分点/u);
  await manage(adjustment, '编辑');
  assert.equal(await delta.inputValue(), '5');
  await delta.selectOption('-5');
  await panel.getByLabel('经验内容').fill('核对调整后出单速度');
  const edited = await submit('保存新版本', 'edit');
  assert.equal(edited.cards.find(row => row.id === card.id).condition.rateDelta, -5);
  const down = panel.getByRole('article').filter({hasText: '核对调整后出单速度'}).filter({hasText: '下调 5 个百分点'});
  await manage(down, '拆分条件');
  assert.equal(await delta.inputValue(), '-5');
  await delta.selectOption('1');
  const split = await submit('拆分为新候选', 'split');
  assert.equal(split.cards.find(row => row.splitFrom?.id === card.id).condition.rateDelta, 1);
  await manage(down, '编辑');
  await choice(panel, '投放动作').selectOption('hold');
  assert.ok(await delta.isHidden());
  const hold = await submit('保存新版本', 'edit');
  assert.equal(Object.hasOwn(hold.cards.find(row => row.id === card.id).condition, 'rateDelta'), false);
  const amountCard = panel.getByRole('article').filter({hasText: '核对调整后出单速度'}).filter({hasText: '维持'});
  await manage(amountCard, '编辑');
  const before = panel.getByLabel('调整前金额（元）'), after = panel.getByLabel('调整后金额（元）');
  for (const action of ['budget', 'bid']) {
    await choice(panel, '投放动作').selectOption(action);
    assert.deepEqual(await choice(panel, '投放对象').locator('option').allTextContents(), ['智擎项目', '标准版单元', '定向溢价任务']);
    assert.ok(await delta.isHidden());
    await before.fill('32.01');
    await after.fill('32.01');
    await click(panel, '保存新版本');
    assert.equal(await after.evaluate(node => node.validity.customError), true);
  }
  await after.fill('30.09');
  await layout(page, [320, 1440]);
  const bid = await submit('保存新版本', 'edit');
  const saved = bid.cards.find(row => row.id === card.id).condition;
  assert.deepEqual([saved.action, saved.previousFen, saved.nextFen, saved.rateDelta], ['bid', 3201, 3009, undefined]);
  const amount = panel.getByRole('article').filter({hasText: /调整出价.*32\.01.*30\.09/u});
  await manage(amount, '编辑');
  assert.equal(await before.inputValue(), '32.01');
  assert.equal(await after.inputValue(), '30.09');
  await choice(panel, '投放动作').selectOption('hold');
  assert.ok(await after.isHidden());
  const restored = await submit('保存新版本', 'edit');
  assert.deepEqual(restored.cards.find(row => row.id === card.id).condition, hold.cards.find(row => row.id === card.id).condition);
  center.replaceDevices([{...device, tokenHash: createHash('sha256').update(randomUUID()).digest('hex')}], null);
  await dialog.locator('#learning-refresh').click();
  await dialog.waitFor({state: 'hidden'});
  assert.equal(await panel.textContent(), '');
  assert.ok(requests.every(({path}) => ['/api/learning', '/api/workspace', '/api/modes'].includes(path)));
  assert.ok(requests.every(({body}) => !['experiment', 'review'].includes(body.action)));
  assert.ok(!requests.some(({body}) => body.action === 'review'));
});

test('平台日志按整场展示投手操作前后，缺少当时目标只供观察，缩权关闭并清空', options, async t => {
  const {room, fixture, points, endedAt, pair} = operatorScenario(Math.floor(Date.now() / 1000) * 1000 - 3 * 86_400_000);
  const {center, directory, tokens, now, devices} = await fixture(t, points);
  const client = await startClient({directory: join(directory, 'desktop'), port: 0, centerUrl: center.url, token: tokens.desk, now});
  try {
    const {open, requests} = await openBrowser(t, client.url);
    const {page, dialog, panel, tool, submit} = await open();
    await submit('AI 知识库', 'overview', page.locator('#live-overview'));
    await tool('补录场次');
    await choice(panel, '下播日').selectOption(beijingDay(endedAt));
    const loaded = await submit('补录中心场次', 'sync');
    const session = loaded.sessions.find(item => item.roomId === room.roomId);
    assert.deepEqual(session.operatorSummary, {total: 1, comparable: 1, complete: true, used: 0});
    await choice(panel, '学习成果').selectOption('operations');
    await panel.getByText(session.takeaway, {exact: true}).waitFor();
    const result = await submit('查看详情', 'detail');
    const [window] = result.operatorWindows;
    assert.equal(result.session.roomId, room.roomId);
    assert.deepEqual([window.source, window.status, window.before.costFen, window.after.costFen],
      ['platform', 'ready', 1000, 900]);
    assert.deepEqual(result.operatorHistory, []);
    assert.equal(await panel.locator('summary').filter({hasText: '过去同类调整'}).count(), 0);
    await panel.getByText('平台操作日志', {exact: true}).waitFor();
    await panel.getByText(result.operatorNote, {exact: true}).waitFor();
    const side = panel.locator('.learning-window');
    assert.match(await side.innerText(), /操作前.*20\.00.*2 单.*10\.00.*操作后.*27\.00.*3 单.*9\.00/su);
    assert.match(await panel.innerText(), /不能据此认定单笔操作或广告贡献/u);
    assert.equal((await panel.innerText()).match(/回传/gu)?.length, 1);
    assert.doesNotMatch(await panel.innerText(), /已核实人工操作|测试投手|测试单元|修改 出价/u);
    await layout(page, [1440, 920, 768, 390, 320, 1440]);
    center.replaceDevices(devices.map(row => row.id === 'desk' ? {...row, controlAccountIds: [pair[0]]} : row));
    await dialog.waitFor({state: 'hidden', timeout: 16_000});
    assert.equal(await panel.textContent(), '');
    const restricted = await submit('AI 知识库', 'overview', page.locator('#live-overview'));
    assert.equal(restricted.sessions.find(item => item.roomId === room.roomId).operatorSummary, null);
    assert.ok(requests.every(({path}) => ['/api/learning', '/api/workspace', '/api/modes'].includes(path)));
  } finally { await client.close(); }
});

test('迟到日志改变来源后旧经验只读，能在旧版本和重新提炼的经验之间往返', options, async t => {
  const accountIds = accounts.slice(0, 2);
  const {client} = await startHistoryClient(t, accountIds, async (dir, url, token, db) => {
    const {learningKey, scope} = await historyBinding(dir, url, token);
    const start = Math.floor(Date.now() / 1000) * 1000 - 6 * 86_400_000;
    const {awemeId, anchorId, name} = demoAccounts[0].host;
    const {openNotebook, firstAction, view} = operatorStudy({start, accountIds, awemeId, anchorId, anchorName: name, learningKey});
    const {record, read} = centerRecords(db, start);
    const f = openNotebook({dir, scope, record});
    try {
      for (let n = 1; n <= 5; n++) {
        f.open(n);
        const {data, apply} = f.close(n, 3, false, true);
        f.observe(view(n, 56, 8500, 10));
        assert.ok(apply(data(read(f.state.rooms[0], n === 1 ? firstAction(n) : null))));
      }
    } finally { f.closeDb(); }
  });
  const {open} = await openBrowser(t, client.url);
  const {page, panel, submit, tab, request} = await open();
  const {cards} = await submit('AI 知识库', 'overview', page.locator('#live-overview'));
  const old = cards.find(card => card.supersededBy);
  const current = cards.find(card => card.id === old.supersededBy);
  assert.equal(current.support, 3);
  await tab('总经验');
  const prior = panel.getByRole('article').filter({hasText: '已归档'});
  await prior.waitFor();
  assert.equal(await prior.getByText('管理经验').count(), 0);
  const response = await submit('评分与逐场记录', 'versions', prior);
  assert.equal(response.versions[0].id, old.id);
  assert.equal(await panel.getByText('管理经验').count(), 0);
  await panel.getByText('重新提炼的经验', {exact: true}).waitFor();
  await layout(page, [1440, 390, 320]);
  const fresh = await submit(current.text, 'versions');
  assert.equal(fresh.versions[0].id, current.id);
  assert.ok(await panel.getByText('管理经验', {exact: true}).isVisible());
  await panel.getByText('原来源已失效', {exact: true}).waitFor();
  const back = await submit(old.text, 'versions');
  assert.equal(back.versions[0].id, old.id);
  const initial = await request('versions', () => choice(panel, '查看版本').selectOption('1'));
  assert.equal(initial.lifecycle.events[0].windowCount, 1);
  assert.equal(await panel.getByText('管理经验').count(), 0);
});

test('六场同类投手操作可回看过往结果，从反例和决策追溯对应经验及评分记录', options, async t => {
  const {client, center, device} = await startOperatorStudy(t);
  const {open, requests} = await openBrowser(t, client.url);
  const {page, dialog, panel, submit, tab} = await open();
  const data = await submit('AI 知识库', 'overview', page.locator('#live-overview'));
  const card = data.cards.find(row => row.operator);
  assert.ok(card?.eligible);
  const search = panel.getByRole('searchbox', {name: '搜索场次'});
  await search.fill('零实单');
  const matches = panel.getByRole('table', {name: '本机复盘场次'}).locator('tbody tr');
  assert.equal(await matches.count(), 1);
  assert.ok((await matches.innerText()).includes(roomNumber(5)));
  await search.fill(roomNumber(6));
  const scoreLink = '本条当前 ' + card.score + ' 分';
  const proof = await submit(scoreLink, 'versions');
  assert.equal(proof.versions[0].id, card.id);
  assert.equal(proof.lifecycle.total, 6);
  assert.match(await panel.innerText(), /按以上四项加权后取整/u);
  assert.doesNotMatch(await panel.innerText(), /留出修正|暂无留出对照/u);
  await click(panel, '返回列表');
  assert.equal(await panel.getByRole('searchbox', {name: '搜索场次'}).inputValue(), roomNumber(6));
  assert.ok(await panel.getByRole('button', {name: scoreLink}).evaluate(node => node === node.ownerDocument.activeElement));
  const current = await submit('查看详情', 'detail');
  assert.equal(current.session.roomId, roomNumber(6));
  assert.ok(await panel.getByText(current.session.takeaway, {exact: true}).isVisible());
  const [past] = current.operatorHistory;
  assert.equal(past.operatorId, current.operatorWindows[0].id);
  assert.deepEqual([past.matched, past.lower, past.higher, past.equal, past.zero, past.unknown], [5, 4, 0, 0, 1, 0]);
  const heading = '过去同类调整 · 5 场';
  const examples = panel.getByRole('table', {name: '同类调整前后对比'});
  assert.equal(await examples.isVisible(), false);
  await expand(panel, heading);
  await panel.getByText('成本下降 4 场 · 有消耗零实单 1 场', {exact: true}).waitFor();
  await panel.getByText(/不参与评分或 AI 分析/u).waitFor();
  const rows = examples.locator('tbody tr');
  assert.equal(await rows.count(), 4);
  assert.match(await rows.first().innerText(), /98763000005.*380\.00.*360\.00.*有消耗零实单.*10\.00.*2 单.*27\.00.*0 单/su);
  assert.match(await rows.nth(1).innerText(), /成本下降.*10\.00.*9\.00.*3 单/su);
  await layout(page, [1440, 920, 768, 390, 320, 1440]);
  const logs = panel.getByText('核对巨量操作日志', {exact: true});
  const events = panel.locator('.archive-events');
  const archiveReads = () => requests.filter(row => row.path === '/api/archive').map(row => row.body);
  assert.deepEqual(archiveReads(), []);
  assert.doesNotMatch(await panel.textContent(), /测试投手|测试单元|修改 出价/u);
  await logs.click();
  await events.getByText('修改', {exact: true}).waitFor();
  await events.getByText('修改 出价: 380.00 -> 360.00', {exact: true}).waitFor();
  assert.match(await events.innerText(), /操作人 测试投手.*测试单元.*8100437/su);
  const firstRead = {day: beijingDay(current.session.endedAt), roomId: current.session.roomId};
  assert.deepEqual(archiveReads(), [firstRead]);
  await logs.click();
  await events.waitFor({state: 'detached'});
  assert.doesNotMatch(await panel.textContent(), /测试投手|测试单元|修改 出价/u);
  const counter = '场次 ' + roomNumber(5);
  const prior = await submit(counter, 'detail', examples);
  assert.equal(prior.session.roomId, roomNumber(5));
  assert.equal(prior.operatorHistory[0].matched, 4);
  assert.ok(prior.contributions.some(item => item.id === card.id && item.role === 'against'));
  const impact = prior.contributions.find(item => item.id === card.id).change;
  assert.deepEqual([impact.before, impact.after, impact.delta, impact.simultaneous], [78, 70, -8, false]);
  const contribution = panel.getByRole('article').filter({hasText: '本场入库时 78 分 → 70 分'});
  assert.match(await contribution.innerText(), /当前评分 74 分.*本场入库时 78 分 → 70 分.*-8 分/su);
  assert.ok(await panel.locator('.learning-window').getByText('零实单，无法计算成本', {exact: true}).isVisible());
  await panel.getByText('过去同类调整 · 4 场', {exact: true}).waitFor();
  await submit('返回场次', 'detail');
  await examples.waitFor();
  assert.ok(await examples.getByRole('button', {name: counter}).evaluate(node => node === node.ownerDocument.activeElement));
  await expand(panel, '决策快照与回执');
  await expand(panel, '只读分析');
  const reference = current.decisions.find(row => row.operatorReference).operatorReference;
  await panel.getByText(reference.text, {exact: true}).waitFor();
  const referenced = await submit('查看当时版本', 'versions');
  assert.equal(referenced.lifecycle.version, reference.version);
  assert.equal(referenced.versions[0].id, reference.id);
  await tab('总经验');
  const operator = panel.getByRole('article').filter({hasText: '操作观察'});
  const selected = await submit('查看评分依据', 'versions', operator);
  assert.equal(selected.versions[0].id, card.id);
  assert.equal(selected.lifecycle.total, 6);
  assert.ok(selected.lifecycle.events.find(row => row.roomId === roomNumber(5)).delta < 0);
  await panel.getByText(/上次入库后 79 分.*按时间减权重算为 78 分/u).waitFor();
  const origin = await submit('场次 ' + roomNumber(1), 'detail');
  assert.equal(origin.session.roomId, roomNumber(1));
  assert.deepEqual(origin.operatorHistory, []);
  assert.equal(await panel.locator('summary').filter({hasText: '过去同类调整'}).count(), 0);
  await submit('返回经验', 'versions');
  const fromScore = await submit(counter, 'detail');
  assert.equal(fromScore.session.roomId, roomNumber(5));
  assert.deepEqual(fromScore.proposal.links, [{id: card.id, version: card.version, role: 'against', windowRole: 'against'}]);
  await panel.getByText('所选窗口与本场综合判断一致，计为 1 场反例。', {exact: true}).waitFor();
  assert.equal(await panel.getByText('核对并新建经验').count(), 0);
  const linked = await submit('查看关联经验 · 74 分', 'versions');
  assert.equal(linked.versions[0].id, card.id);
  await submit('返回场次', 'detail');
  assert.deepEqual(archiveReads(), [firstRead]);
  await logs.click();
  await events.getByText('修改 出价: 380.00 -> 360.00', {exact: true}).waitFor();
  center.replaceDevices([{...device, controlAccountIds: accounts.slice(0, 1)}], null);
  await dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await panel.textContent(), '');
  const restricted = await submit('AI 知识库', 'overview', page.locator('#live-overview'));
  assert.equal(restricted.sessions.find(row => row.roomId === roomNumber(6)).operatorSummary, null);
  await panel.getByRole('searchbox', {name: '搜索场次'}).fill(roomNumber(6));
  const hidden = await submit('查看详情', 'detail');
  assert.deepEqual(hidden.operatorWindows, []);
  assert.deepEqual(hidden.operatorHistory, []);
  assert.ok(hidden.decisions.every(row => !row.operatorReference));
  assert.equal(await logs.count(), 0);
  assert.doesNotMatch(await panel.textContent(), /过去同类调整|测试投手|测试单元|修改 出价/u);
  assert.deepEqual(archiveReads(), [firstRead, {day: beijingDay(fromScore.session.endedAt), roomId: roomNumber(5)}]);
  assert.ok(requests.every(({path}) => ['/api/learning', '/api/archive', '/api/workspace', '/api/modes'].includes(path)));
  assert.ok(requests.filter(row => row.path === '/api/learning').every(({body}) =>
    ['overview', 'detail', 'versions'].includes(body.action)));
});

function recordHistory(db, records) {
  const at = Date.now(), now = () => at;
  const {orderBinding} = createRoster({db, now, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  const archive = createSessionArchive({db, now, orderBinding});
  const rooms = records.map(room => ({...room, observedAt: at, ordersAt: at,
    spendByAccount: room.spendByAccount.map(account => ({...account, at}))}));
  archive.record({company: 'orgbravo', version: '2.0', asOf: at, rooms,
    accounts: demoAccounts.map(({host, accountId}) => ({accountId, awemes: [host]})),
    health: {directoryReady: true, directoryAt: at, ordersEnabled: true, directory: {accounts: 3, awemes: 3, rooms: 3}}});
  assert.equal(db.prepare("SELECT count(*) AS n FROM td_settlement WHERE awemeId=? AND status='verified'").get(awemeId).n,
    rooms.length);
}

async function knowledgeTeam(t, memberId) {
  const directory = await mkdtemp(join(tmpdir(), 'td-knowledge-grants-'));
  const services = [];
  t.after(async () => {
    try { for (const service of services.reverse()) await service.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  const source = await startDemoSources({now: Date.now, standalone: true, openedAt: Date.now() - 30 * 60_000});
  services.push(source);
  const tokens = {admin: randomUUID(), [memberId]: randomUUID()};
  const pair = accounts.slice(0, 2);
  const devices = Object.entries(tokens).map(([id, token]) => ({id, tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: id === 'admin' ? accounts : pair, controlAccountIds: id === 'desk' ? [pair[0]] : [],
    expiresAt: Date.now() + 86_400_000}));
  const center = await startCenter({directory: join(directory, 'center'), host: '127.0.0.1', port: 0, devices,
    ocean: source.ocean, orders: source.orders, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels,
    collectionAccountIds: accounts, adminDeviceIds: ['admin'], requireManagedPolicy: true, intervalMs: 3_600_000, maintenanceEnabled: true});
  services.push(center);
  await center.center.tick();
  async function connect(id) {
    const client = await startClient({directory: join(directory, id), port: 0, centerUrl: center.url, token: tokens[id]});
    services.push(client);
    return openBrowser(t, client.url);
  }
  return {directory, center, tokens, pair, connect};
}

test('投手获准查看中心知识库后仍能关闭原有的本机历史辅助', options, async t => {
  const {connect, pair} = await knowledgeTeam(t, 'desk');
  const manager = await connect('admin'), member = await connect('desk');
  const admin = await manager.open(), desk = await member.open();
  const entry = desk.page.locator('#live-overview');
  await desk.submit('AI 知识库', 'overview', entry);
  await desk.tool('历史辅助');
  const item = desk.panel.getByRole('article').filter({hasText: awemeId});
  await item.getByRole('checkbox', {name: /我同意/u}).check();
  const enabled = await desk.submit('开启历史辅助', 'settings', item);
  assert.equal(enabled.settings.find(row => row.awemeId === awemeId).history, true);
  await click(desk.dialog, '关闭');
  await admin.submit('AI 知识库', 'overview', admin.page.locator('#live-overview'));
  await admin.request('permissions', () => admin.tool('查看权限'));
  for (const id of pair) await admin.panel.getByRole('checkbox', {name: '广告户 ' + id}).check();
  await click(admin.panel, '核对变更');
  await admin.submit('确认保存', 'grant');
  await desk.page.reload();
  await desk.page.locator('#open-learning:enabled').waitFor();
  const direct = await desk.submit('AI 知识库', 'overview', entry);
  assert.equal(direct.settings.find(row => row.awemeId === awemeId).history, true);
  const central = await desk.submit('中心只读', 'central');
  assert.equal(central.admin, false);
  assert.equal(central.backup, null);
  assert.deepEqual(await desk.dialog.getByRole('tab').allTextContents(),
    mainTabs);
  const current = await desk.submit('本机', 'overview');
  await desk.tool('历史辅助');
  assert.match(await desk.panel.innerText(), /开场和定期只读分析.*8 条匿名归纳.*明确开启历史辅助.*本场托管授权.*不附逐场复盘/su);
  assert.equal(current.settings.find(row => row.awemeId === awemeId).history, true);
  assert.deepEqual(current.controlAccountIds, [pair[0]]);
  const disabled = await desk.submit('关闭历史辅助', 'settings', item);
  assert.equal(disabled.settings.find(row => row.awemeId === awemeId).history, false);
  const saved = await desk.submit('刷新', 'overview');
  assert.equal(saved.settings.find(row => row.awemeId === awemeId).history, false);
  assert.ok(member.requests.every(({path}) => ['/api/learning', '/api/workspace', '/api/modes'].includes(path)));
});

test('中心授权按设备和完整户组生效，成员仅看中心，缩权和撤回后清空弹窗', options, async t => {
  const {directory, center, tokens, pair, connect} = await knowledgeTeam(t, 'reader');
  const records = await collectHistory(join(directory, 'admin'), center.url, tokens.admin);
  recordHistory(center.db, records);
  await center.center.tick();
  const manager = await connect('admin'), member = await connect('reader');
  const admin = await manager.open(), reader = await member.open(false);
  await admin.page.locator('#workspace-identity').filter({hasText: '管理员'}).waitFor();
  assert.ok(await reader.page.locator('#open-learning').isHidden());
  assert.ok(await reader.page.locator('#room-learning').evaluate(button => button.hidden));
  assert.equal(member.assets.length, 0);
  const openLibrary = ui => ui.submit('AI 知识库', 'central', ui.page.locator('#live-overview'));
  const overview = await admin.submit('AI 知识库', 'overview', admin.page.locator('#live-overview'));
  assert.equal(overview.demo, false);
  let central = await admin.submit('中心只读', 'central');
  assert.equal(central.admin, true);
  assert.equal(central.patterns.find(row => row.awemeId === awemeId)?.rooms, records.length);
  await admin.panel.getByText('自动备份').waitFor();
  const deadline = AbortSignal.timeout(6000);
  while (['syncing', 'pending'].includes(central.backup.state)) {
    await delay(200, null, {signal: deadline});
    central = await admin.submit('刷新', 'central');
  }
  assert.equal(central.backup.state, 'ready');
  assert.ok(central.backup.records > 0);
  assert.ok(central.cards.some(row => row.awemeId === awemeId));
  await admin.tab('更多');
  const pattern = choice(admin.panel, '主播与广告户组');
  await pattern.selectOption({index: central.patterns.findIndex(row => row.awemeId === awemeId)});
  await admin.panel.getByText('已计入 6 / 6 场').waitFor();
  assert.equal(await admin.panel.getByText('尚无场次到达该阶段。').count(), 2);
  await layout(admin.page, [320, 390, 440, 768, 920, 1440]);
  await admin.tab('场次学习');
  await admin.submit('本机', 'overview');
  await admin.panel.getByText('学习状态').waitFor();
  const initial = await admin.request('permissions', () => admin.tool('查看权限'));
  assert.deepEqual(initial.operators.map(row => [row.deviceId, row.viewIds, row.accountIds]), [['reader', pair, []]]);
  const check = id => admin.panel.getByRole('checkbox', {name: '广告户 ' + id});
  assert.equal(await check(accounts[2]).count(), 0);
  await check(pair[0]).check();
  const find = admin.panel.getByRole('searchbox', {name: '筛选广告户'});
  await find.fill(pair[1]);
  assert.equal(await check(pair[0]).count(), 0);
  await check(pair[1]).check();
  await find.clear();
  await layout(admin.page, [320, 390, 768, 1440]);
  await click(admin.panel, '核对变更');
  await layout(admin.page, [320, 1440]);
  await click(admin.panel, '取消');
  assert.ok(await check(pair[0]).isChecked());
  assert.ok(await check(pair[1]).isChecked());
  assert.equal(manager.requests.filter(({body}) => body.action === 'grant').length, 0);
  await click(admin.panel, '核对变更');
  const saved = await admin.request('grant', () => admin.panel.getByRole('button', {name: '确认保存'}).dblclick());
  assert.deepEqual(saved.operators[0].accountIds, pair);
  assert.equal(saved.version, initial.version + 1);
  await reader.page.reload();
  await reader.page.locator('#workspace-identity').filter({hasText: '只读'}).waitFor();
  const allowed = await openLibrary(reader);
  assert.equal(allowed.admin, false);
  assert.equal(allowed.backup, null);
  assert.ok(allowed.cards.length > 0);
  assert.deepEqual(allowed.rooms.map(row => row.roomId).sort(), records.map(row => row.roomId));
  assert.deepEqual(await reader.dialog.getByRole('tab').allTextContents(), mainTabs);
  assert.equal(await reader.dialog.getByRole('button', {name: '本机', exact: true}).count(), 0);
  await reader.tab('更多');
  await reader.panel.getByRole('table', {name: '主播分阶段经营数据'}).waitFor();
  assert.doesNotMatch(await reader.panel.innerText(), /自动备份|查看权限|补录中心场次/u);
  await reader.tab('总经验');
  const [card] = allowed.cards;
  await reader.panel.getByText(card.text, {exact: true}).first().waitFor();
  assert.equal(await reader.panel.getByRole('button', {name: '编辑'}).count(), 0);
  await layout(reader.page, [320, 1440]);
  await click(reader.panel, '来源场次 ' + card.sourceRoomId);
  await reader.panel.getByText(new RegExp('房间号 ' + card.sourceRoomId)).waitFor();
  await reader.panel.getByRole('button', {name: card.text, exact: true}).first().click();
  await reader.panel.getByRole('heading', {name: '中心评分'}).waitFor();
  await reader.panel.getByText(/未共享分项和逐场验证详情/u).waitFor();
  await click(reader.panel, '返回场次');
  await click(reader.panel, '返回总经验');
  await reader.tab('场次学习');
  await reader.panel.getByRole('table', {name: '中心场次'}).getByText(new RegExp(card.sourceRoomId)).waitFor();
  await layout(reader.page, [320, 1440]);
  await check(pair[1]).uncheck();
  await click(admin.panel, '核对变更');
  const reduced = await admin.submit('确认保存', 'grant');
  assert.deepEqual(reduced.operators[0].accountIds, pair.slice(0, 1));
  await reader.dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await reader.panel.textContent(), '');
  const partial = await openLibrary(reader);
  assert.deepEqual([partial.patterns, partial.rooms, partial.cards], [[], [], []]);
  await click(reader.dialog, '关闭');
  await reader.page.locator('#room-grid .room-item[data-room-id="' + roomId + '"] > button.room-card').click();
  await reader.request('central', () => reader.page.locator('#room-learning').click());
  assert.equal(await reader.panel.getByRole('searchbox', {name: '搜索场次'}).inputValue(), roomId);
  await click(admin.panel, '撤回全部');
  const revoked = await admin.submit('确认撤回', 'grant');
  assert.deepEqual(revoked.operators[0].accountIds, []);
  await reader.dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await reader.panel.textContent(), '');
  assert.ok(await reader.page.locator('#room-learning').isHidden());
  assert.equal(manager.requests.filter(({body}) => body.action === 'grant').length, 3);
  const reads = member.requests.filter(({path}) => path === '/api/learning');
  assert.ok(reads.length >= 3 && reads.every(({body}) => body.action === 'central'));
  assert.ok([...manager.requests, ...member.requests].every(({path}) =>
    ['/api/learning', '/api/workspace', '/api/modes'].includes(path)));
});
