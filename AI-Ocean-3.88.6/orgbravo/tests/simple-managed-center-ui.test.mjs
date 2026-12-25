import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }

const options = {skip: !playwright && '设置 PLAYWRIGHT_PATH 运行离线浏览器验收', timeout: 60_000};
const origin = 'http://127.0.0.1:44164';
const csrf = 'learning-fixture';
const now = Date.parse('2026-12-10T18:04:05+08:00');
const accountId = '90071992547409931';
const first = {company: 'orgbravo', accountId, name: '企业乙测试户'};
const second = {company: 'orgalpha', accountId, name: '企业甲测试户'};
const unverified = {company: 'orgbravo', accountId: '90071992547409932', name: '不可用测试户'};
const resources = {'/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css']};
const scope = ({company, accountId}) => JSON.stringify([company, accountId]);

let browser;
test.after(async () => browser?.close());

async function fixture(t, accounts = [first]) {
  browser ??= await playwright.chromium.launch({channel: 'chrome', args: ['--disable-background-networking']});
  const page = await browser.newPage({viewport: {width: 980, height: 800}});
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.clock.setFixedTime(now);
  const anchor = {id: 'offline-anchor', name: '离播主播', revision: 2, accounts, activeSession: null,
    readings: [], ai: {mode: 'off'}, history: []};
  const state = {anchors: [anchor], accounts, directory: {version: 1}, csrf, features: {managedLearning: true}};
  const flags = {allowed: accounts.filter(account => account !== unverified), earlier: new Map()};
  const library = new Map(accounts.map(account => [scope(account), {cards: [], cases: []}]));
  const reads = [], writes = [];
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const resource = resources[url.pathname];
    if (resource) return route.fulfill({contentType: resource[1] + '; charset=utf-8',
      body: await readFile(new URL('../src/simple/web/' + resource[0], import.meta.url))});
    if (url.pathname === '/api/state') return route.fulfill({json: state});
    if (url.pathname === '/api/detail') {
      return route.fulfill({json: {anchor: {...anchor, managedLearningAccounts: flags.allowed}, csrf}});
    }
    if (url.pathname !== '/api/managed-learning') return route.fulfill({status: 404, json: {error: '夹具路径不存在'}});
    const target = Object.fromEntries(url.searchParams);
    assert.equal(target.id, anchor.id);
    const entry = library.get(scope(target));
    if (!entry || !flags.allowed.some(account => scope(account) === scope(target))) {
      return route.fulfill({status: 403, json: {error: '广告户已失去授权'}});
    }
    if (req.method() === 'GET') {
      reads.push(target);
      const page = target.before ? flags.earlier.get(target.before) : entry;
      return route.fulfill({json: {cards: page.cards, cases: page.cases, nextBefore: page.nextBefore, csrf}});
    }
    const input = req.postDataJSON();
    writes.push({target, input, csrf: req.headers()['x-csrf-token']});
    const previous = entry.cards.find(row => row.id === input.id);
    if (input.baseVersion !== (previous?.version ?? 0)) {
      return route.fulfill({status: 409, json: {error: '经验版本已更新'}});
    }
    const card = {id: input.id ?? 'manual-card', version: input.baseVersion + 1,
      text: input.text, active: input.active, source: previous?.source ?? 'manual'};
    entry.cards = [card, ...entry.cards.filter(row => row.id !== card.id)];
    if (flags.dropSaveReply) {
      flags.dropSaveReply = false;
      return route.abort('failed');
    }
    return route.fulfill({json: {card}});
  });
  await page.goto(origin);
  const row = page.locator('.anchor-row');
  await row.getByRole('button', {name: anchor.name, exact: true}).click();
  await row.getByText('正在读取主播明细…').waitFor({state: 'hidden'});
  const panel = row.locator('.managed-learning');
  await panel.locator('summary').first().click();
  return {page, panel, reads, writes, library, flags, state};
}

test('离播主播按企业和同一完整户号查看各自历史，撤权后清除经验', options, async t => {
  const {page, panel, reads, library, flags, state} = await fixture(t, [first, second, unverified]);
  const firstLibrary = library.get(scope(first));
  firstLibrary.cards = [{id: 'auto-card', version: 2, text: '当前自动经验', active: true, source: 'auto'}];
  firstLibrary.cases = [{id: 'first-case', sessionId: 'prior-session', at: now, summary: '先观察回传再放量',
    evidence: {asOf: now - 120_000, complete: true, spendFen: 20000, orders: 2,
      spendBasis: 'oceanengine-api-ledger-observation-v1', targetCostFen: 9000, targetOrderCount: 4,
      costPerOrderFen: 10000, remainingOrders: 2},
    references: [{id: 'auto-card', version: 1, text: '<b>当时引用的经验</b>', source: 'auto'}],
    actions: [{edition: 'standard', action: 'enable', projectId: '911222333', key: 'switch-key',
      outcome: {status: 'verified', requestId: 'switch-receipt'}}],
    forecast: {horizonMinutes: 10, hold: {spendFen: [1000, 1500], orders: [1, 2]},
      proposed: {spendFen: [1000, 2000], orders: [2, 3]}, reviewWhen: '等待下一笔实单'},
    review: {status: 'observed', deltaSpendFen: 4000, deltaOrders: 1, deltaCostFen: 4000, note: '整场复查记录',
      evidence: {asOf: now - 30_000, spendBasis: 'oceanengine-api-ledger-observation-v1', targetCostFen: 9000,
        targetOrderCount: 4, costPerOrderFen: 8000, remainingOrders: 1, note: '本次只覆盖至所示观测截止，下播前余段待核'}}}];
  firstLibrary.nextBefore = 'first/page+cursor';
  const secondCursor = 'second/page+cursor';
  flags.earlier.set(firstLibrary.nextBefore, {cards: [], cases: [], nextBefore: secondCursor});
  flags.earlier.set(secondCursor, {nextBefore: null,
    cards: [{id: 'older-card', version: 1, text: '更早的人工经验', active: true, source: 'manual'},
      {...firstLibrary.cards[0], version: 3, text: '翻页时更新的自动经验'}],
    cases: [{id: 'approximate-case', sessionId: 'rough-session', at: now - 900_000,
    summary: '不同广告户分时回读', references: [], actions: [],
    evidence: {complete: false, spendFen: 30000, coverage: {from: now - 600_000, to: now - 570_000, ordersFrom: 3, ordersTo: 4}},
    review: {status: 'incomparable', approximate: {before: {from: now - 600_000, to: now - 570_000},
      after: {from: now - 120_000, to: now - 90_000}, readbackSpendChangeFen: 1100, orderRange: [1, 2]}}}]});
  const secondLibrary = library.get(scope(second));
  const manual = {id: 'only-second', version: 1, text: '仅企业甲测试户的经验', active: true, source: 'manual'};
  secondLibrary.cards = [manual, {id: 'several-sources', version: 2, text: '依赖其他已授权广告户的整场经验', active: true,
    source: 'automatic', sourceSessionIds: ['source-a', 'source-b']}];
  const account = panel.getByLabel('经验所属广告户');
  const optionTexts = await account.locator('option').allTextContents();
  assert.ok(optionTexts.some(label => label.includes(first.name)));
  assert.ok(optionTexts.some(label => label.includes(second.name)));
  assert.ok(optionTexts.every(label => !label.includes(unverified.name)));
  assert.deepEqual(reads, []);
  await account.selectOption(scope(first));
  await panel.getByText('当前自动经验', {exact: true}).waitFor();
  const decision = panel.locator('.learning-case').filter({hasText: '先观察回传再放量'});
  await decision.locator('summary').click();
  await decision.getByText('<b>当时引用的经验</b>', {exact: true}).waitFor();
  assert.equal(await decision.locator('b').count(), 0);
  await decision.getByText('自动经验', {exact: false}).waitFor();
  await decision.getByText('第 1 版', {exact: false}).waitFor();
  await decision.getByText('回读已核实', {exact: false}).waitFor();
  await decision.getByText('switch-receipt', {exact: false}).waitFor();
  await decision.getByText('账本共同观测', {exact: true}).waitFor();
  await decision.getByText('复查条件 · 等待下一笔实单', {exact: true}).waitFor();
  await decision.getByText('¥10.00 至 ¥15.00', {exact: true}).waitFor();
  await decision.getByText('+¥40.00', {exact: true}).waitFor();
  await decision.getByText('区间每单成本', {exact: true}).waitFor();
  await decision.getByText('¥80.00', {exact: true}).waitFor();
  await decision.getByText('本次只覆盖至所示观测截止，下播前余段待核', {exact: true}).waitFor();
  const older = panel.getByRole('button', {name: '查看更早记录'});
  await older.click();
  await older.click();
  const approximate = panel.locator('.learning-case').filter({hasText: '不同广告户分时回读'});
  await approximate.locator('summary').click();
  await approximate.getByText('错峰回读 · 采集区间参考', {exact: true}).waitFor();
  await approximate.getByText('3 至 4', {exact: true}).waitFor();
  await approximate.getByText('口径不可比', {exact: true}).waitFor();
  await approximate.getByText('同期参考', {exact: true}).waitFor();
  await approximate.getByText('实单变化参考范围', {exact: true}).waitFor();
  await panel.getByText('更早的人工经验', {exact: true}).waitFor();
  await panel.getByText('翻页时更新的自动经验', {exact: true}).waitFor();
  assert.equal(await panel.getByText('当前自动经验', {exact: true}).count(), 0);
  assert.equal(await approximate.getByText('业务截止', {exact: true}).count(), 0);
  await decision.getByText('账本共同观测', {exact: true}).waitFor();
  await account.selectOption(scope(second));
  await panel.getByText('仅企业甲测试户的经验', {exact: true}).waitFor();
  await panel.getByText('来源场次 source-a、source-b', {exact: true}).waitFor();
  assert.equal(await panel.getByText('翻页时更新的自动经验', {exact: true}).count(), 0);
  assert.equal(await panel.getByText('更早的人工经验', {exact: true}).count(), 0);
  assert.equal(await approximate.count(), 0);
  assert.deepEqual(reads.map(({company, accountId, before}) => [company, accountId, before]),
    [['orgbravo', accountId, undefined], ['orgbravo', accountId, firstLibrary.nextBefore],
      ['orgbravo', accountId, secondCursor], ['orgalpha', accountId, undefined]]);

  flags.allowed = [second];
  secondLibrary.cards = [manual];
  state.directory.version++;
  await panel.getByText('依赖其他已授权广告户的整场经验', {exact: true}).waitFor({state: 'hidden'});
  await panel.getByText('仅企业甲测试户的经验', {exact: true}).waitFor();
  assert.deepEqual(reads.at(-1), {id: 'offline-anchor', company: second.company, accountId});
  assert.equal(reads.length, 5);

  flags.allowed = [];
  state.directory.version++;
  await panel.getByText('请先绑定当前已授权的广告户。').waitFor();
  assert.equal(await page.getByText('仅企业甲测试户的经验').count(), 0);
});

test('人工经验可以新增、处理版本冲突、撤回和恢复', options, async t => {
  const {page, panel, writes, library} = await fixture(t);
  const dialog = page.getByRole('dialog', {name: '新增人工经验'});
  await panel.getByRole('button', {name: '新增人工经验'}).click();
  await dialog.getByLabel('经验内容').fill('等待实单齐备后复查');
  await dialog.getByRole('button', {name: '保存经验'}).click();
  await panel.getByText('等待实单齐备后复查', {exact: true}).waitFor();
  const id = writes[0].input.id;
  assert.match(id, /^[0-9a-f-]{36}$/u);
  assert.deepEqual(writes[0], {target: {id: 'offline-anchor', company: first.company, accountId},
    input: {id, baseVersion: 0, text: '等待实单齐备后复查', active: true}, csrf});

  const cardPanel = panel.locator('.learning-card');
  await cardPanel.getByRole('button', {name: '编辑', exact: true}).click();
  const edit = page.getByRole('dialog', {name: '编辑投放经验'});
  const entry = library.get(scope(first));
  entry.cards = [{...entry.cards[0], version: 2, text: '另一页更新后的版本'}];
  const input = edit.getByLabel('经验内容');
  await input.fill('等待窗口成熟后的草稿');
  const save = edit.getByRole('button', {name: '保存经验'});
  await save.click();
  await edit.getByRole('alert').waitFor();
  await edit.getByText('另一页更新后的版本', {exact: true}).waitFor();
  assert.equal(await input.inputValue(), '等待窗口成熟后的草稿');
  assert.equal(await save.isDisabled(), true);
  await edit.getByRole('button', {name: '保留草稿并采用当前版本'}).click();
  await save.click();
  await cardPanel.getByText('等待窗口成熟后的草稿', {exact: true}).waitFor();
  await cardPanel.getByRole('button', {name: '撤回', exact: true}).click();
  await cardPanel.getByText('第 4 版 · 已撤回', {exact: false}).waitFor();
  await cardPanel.getByRole('button', {name: '恢复', exact: true}).click();
  await cardPanel.getByText('第 5 版 · 生效中', {exact: false}).waitFor();
  assert.deepEqual(writes.map(({input}) => [input.baseVersion, input.active]), [[0, true], [1, true], [2, true], [3, false], [4, true]]);
  assert.ok(writes.every(({input}) => input.id === id));
});

test('新增回执丢失时按原经验编号核对，只创建一次', options, async t => {
  const {page, panel, flags, reads, writes, library} = await fixture(t);
  flags.dropSaveReply = true;
  await panel.getByRole('button', {name: '新增人工经验'}).click();
  const dialog = page.getByRole('dialog', {name: '新增人工经验'});
  await dialog.getByLabel('经验内容').fill('回执丢失后可回读的经验');
  await dialog.getByRole('button', {name: '保存经验'}).click();
  await dialog.waitFor({state: 'hidden'});
  await panel.getByText('已保存第 1 版经验。', {exact: true}).waitFor();
  assert.equal(writes.length, 1);
  assert.equal(reads.length, 2);
  assert.deepEqual(library.get(scope(first)).cards.map(card => [card.id, card.version]), [[writes[0].input.id, 1]]);
});
