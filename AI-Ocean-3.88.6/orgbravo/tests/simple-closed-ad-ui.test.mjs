import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import test from 'node:test';
import {readManagedPolicy} from '../src/simple/anchor-policy.mjs';

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }

const options = {skip: !playwright && '设置 PLAYWRIGHT_PATH 运行离线浏览器验收', timeout: 35_000};
const origin = 'http://127.0.0.1:44119';
const now = Date.parse('2026-12-09T19:30:00+08:00');
const csrf = 'closed-ad-fixture-csrf';
const anchorId = 'fixture-anchor';
const account = {company: 'orgbravo', accountId: '90071992547409931'};
const secondAccount = {company: 'orgalpha', accountId: '90071992547409932'};
const marketing = {...account, edition: 'marketing'};
const secondMarketing = {...secondAccount, edition: 'marketing'};
const standard = {...account, edition: 'standard'};
const projectId = '90071992547410101';
const promotionId = '90071992547410102';
const sha = 'ddab1234'.repeat(8);
const template = {id: '直播 模板一', name: '直播 模板一', revision: sha, ready: true, budgetFen: 18_500};
const oldTemplate = {id: '旧的审核模板', name: '旧的审核模板', revision: 7, ready: true, budgetFen: 12_300};
const missing = '本户写入策略未授权';
const ready = {available: true, canCreate: true, canRead: true, canDelete: true, canTest: true};
const denied = {available: false, canCreate: false, canRead: true, canDelete: false, canTest: false, reason: missing};
const assets = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']]]);
const key = (...parts) => JSON.stringify(parts);
const scopeKey = ({company, accountId, edition}) => key(company, accountId, edition);
const scopedBody = scope => ({id: anchorId, revision: 4, ...scope});

let browser;
test.after(async () => browser?.close());

async function fixture(t, {multi = false, viewport, live = true} = {}) {
  browser ??= await playwright.chromium.launch({channel: 'chrome', args: ['--disable-background-networking']});
  const page = await browser.newPage({viewport});
  page.setDefaultTimeout(10_000);
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const anchor = {id: anchorId, name: '验收主播', revision: 4, accounts: multi ? [account, secondAccount] : [account],
    activeSession: live ? {id: 'live-fixture', startedAt: now - 60_000} : null, live: {openingProjectCount: 0},
    ai: {mode: 'off', version: 0}, readings: [], history: []};
  const state = {version: '1.01', csrf, features: {managedPolicy: true, autonomousManagement: true, closedAdCreation: true},
    anchors: [anchor], accounts: anchor.accounts.map((row, i) => ({...row, name: '验收广告户 ' + (i + 1)})),
    directory: {version: 1}, connection: {connected: true, sharing: true}};
  const catalog = new Map([
    [scopeKey(marketing), {...marketing, capabilities: ready, templates: [template, oldTemplate]}],
    [scopeKey(standard), {...standard, capabilities: denied, templates: []}],
    [scopeKey(secondMarketing), {...secondMarketing, capabilities: ready, templates: [
      {...template, id: '第二户 模板', name: '第二户 模板'}
    ]}]
  ]);
  const writes = [], operations = [];
  const flags = {};
  const seenCreate = Promise.withResolvers(), finishCreate = Promise.withResolvers();
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const asset = assets.get(url.pathname);
    if (asset) {
      const [file, contentType] = asset;
      return route.fulfill({contentType, body: await readFile(new URL('../src/simple/web/' + file, import.meta.url))});
    }
    const path = url.pathname.slice(5);
    if (req.method() === 'GET') {
      if (path === 'state') return route.fulfill({json: state});
      if (path === 'detail') {
        if (flags.failDetailRead) return route.abort('connectionreset');
        const accounts = [...catalog.values()].filter(row =>
          state.accounts.some(a => a.company === row.company && a.accountId === row.accountId));
        const recent = flags.omitReceipts ? [] : operations.slice(-50).reverse();
        return route.fulfill({json: {csrf, anchor: {...anchor, adCreation: {accounts, operations: recent}}}});
      }
      return route.fulfill({status: 404, json: {error: '页面夹具入口不存在'}});
    }
    const body = req.postDataJSON();
    writes.push({path, body, csrf: req.headers()['x-csrf-token']});
    if (path === 'mode') {
      let managedPolicy;
      try { managedPolicy = readManagedPolicy(body.managedPolicy); }
      catch (error) { return route.fulfill({status: error.status ?? 400, json: {error: error.message}}); }
      anchor.ai = {mode: body.mode, version: anchor.ai.version + 1, managedPolicy};
      return route.fulfill({json: state});
    }
    if (path === 'ad-templates') {
      if (flags.finishTemplateRead) await flags.finishTemplateRead.promise;
      if (flags.failTemplateRead) return route.abort('connectionreset');
      const snapshot = catalog.get(scopeKey(body));
      return route.fulfill({json: {capabilities: snapshot.capabilities, templates: snapshot.templates}});
    }
    if (path === 'ad-stage') {
      if (flags.lostStage) return route.abort('connectionreset');
      assert.equal(anchor.activeSession, null);
      assert.equal(body.purpose, 'production');
      const {company, accountId, edition, requestId, templateId, templateRevision, purpose} = body;
      const existing = operations.find(row => row.requestId === requestId && scopeKey(row) === scopeKey(body));
      if (existing) {
        assert.equal(existing.templateId, templateId);
        assert.equal(existing.templateRevision, templateRevision);
        assert.equal(existing.purpose, purpose);
        assert(['ready', 'awaiting_readback'].includes(existing.status));
        Object.assign(existing, verified(existing.projectId ?? projectId));
        return route.fulfill({json: {operation: existing}});
      }
      const operation = {anchorId, company, accountId, edition, requestId, templateId, templateRevision, purpose,
        ...verified(), sessionId: null, frozenSessionId: null, budgetFen: template.budgetFen};
      operations.push(operation);
      return route.fulfill({json: {operation}});
    }
    if (path === 'ad-create') {
      const row = {...catalog.get(scopeKey(body))};
      const operation = {anchorId, company: body.company, accountId: body.accountId, edition: body.edition,
        requestId: body.requestId, templateId: body.templateId, templateRevision: body.templateRevision, purpose: body.purpose};
      seenCreate.resolve();
      if (flags.delayCreate) await finishCreate.promise;
      if (flags.lostCreateBeforeLedger) return route.abort('connectionreset');
      if (flags.lostCreate) {
        operations.push({...operation, status: 'uncertain'});
        return route.abort('connectionreset');
      }
      Object.assign(operation, flags.rejectCreate ? {status: 'failed'} : verified());
      assert.equal(row.capabilities?.canTest, true);
      operations.push(operation);
      if (flags.loseDetailAfterCreate) flags.failDetailRead = true;
      return route.fulfill({json: {operation}});
    }
    if (path === 'ad-reconcile' && flags.reconcileError) {
      return route.fulfill({status: 404, json: {error: flags.reconcileError}});
    }
    const operation = operations.find(row => row.requestId === body.requestId && scopeKey(row) === scopeKey(body));
    if (!operation) return route.fulfill({status: 404, json: {error: '未找到本主播本户的创建请求'}});
    if (path === 'ad-reconcile') {
      if (!flags.keepUncertain) Object.assign(operation, verified());
    }
    else if (path === 'ad-cleanup') Object.assign(operation, {status: 'cleaned', cleanedAt: now + 9});
    else return route.fulfill({status: 404, json: {error: '页面夹具入口不存在'}});
    return route.fulfill({json: {operation}});
  });
  await page.goto(origin + '/');
  await page.getByRole('button', {name: anchor.name, exact: true}).waitFor();
  return {page, anchor, state, catalog, writes, operations, flags, seenCreate, finishCreate};
}

function verified(project = projectId, promotion = promotionId) {
  return {status: 'verified', projectId: project, promotionId: promotion, verifiedAt: now,
    layers: [{layer: 'project', id: project, enabled: false}, {layer: 'promotion', id: promotion, enabled: false}]};
}

function incompleteStage(requestId) {
  return {anchorId, ...marketing, requestId, purpose: 'production', templateId: template.id, templateRevision: sha,
    sessionId: null, frozenSessionId: null, status: 'awaiting_readback', projectId, promotionId: null,
    layers: [
      {layer: 'project', createStatus: 'received', id: projectId, enabled: false, platformRequestId: 'project-receipt'},
      {layer: 'promotion', createStatus: 'ready', id: null, enabled: null, platformRequestId: null},
    ]};
}

async function manualPanel(page) {
  await page.getByRole('button', {name: '按模板建广告', exact: true}).click();
  return page.locator('.ad-creation');
}

async function chooseTemplate(panel, scope = marketing, selected = template) {
  await panel.getByLabel('广告户与版别').selectOption(scopeKey(scope));
  await panel.getByLabel('广告模板').selectOption(key(selected.id, selected.revision));
}

function resolveDialog(page, accept) {
  const handled = Promise.withResolvers();
  page.once('dialog', async dialog => {
    const value = dialog.message();
    if (accept) await dialog.accept();
    else await dialog.dismiss();
    handled.resolve(value);
  });
  return handled.promise;
}

test('按户模板创建关闭测试广告，断线后按原键核对，只用返回的新 ID 复核清理', options, async t => {
  const {page, writes, flags, seenCreate, finishCreate} = await fixture(t, {viewport: {width: 390, height: 844}});
  flags.delayCreate = true;
  flags.lostCreate = true;
  const panel = await manualPanel(page);
  await chooseTemplate(panel);
  await panel.getByText(sha, {exact: true}).waitFor();
  const create = panel.getByRole('button', {name: '创建关闭的测试广告'});
  const cancelled = resolveDialog(page, false);
  await create.click();
  assert.match(await cancelled, /标准版.*直播 模板一/su);
  assert.deepEqual(writes, []);
  const accepted = resolveDialog(page, true);
  await create.click();
  await accepted;
  await seenCreate.promise;
  assert.equal(await create.isDisabled(), true);
  await panel.getByText('正在提交关闭创建…', {exact: true}).waitFor();
  await create.dispatchEvent('click', {detail: 2});
  assert.equal(writes.length, 1);
  finishCreate.resolve();
  await panel.getByText('结果待核对', {exact: false}).first().waitFor();
  const clean = panel.getByRole('button', {name: '清理测试广告'});
  const reconcile = panel.getByRole('button', {name: '按原键核对'});
  assert.equal(await clean.isDisabled(), true);
  assert.equal(await create.isDisabled(), true);
  const requestId = writes[0].body.requestId;
  assert.match(requestId, /^[0-9a-f-]{36}$/u);
  assert.deepEqual(writes[0], {path: 'ad-create', csrf, body: {...scopedBody(marketing), requestId, purpose: 'test',
    templateId: template.id, templateRevision: sha}});
  await reconcile.click();
  await panel.getByText(projectId, {exact: true}).waitFor();
  await panel.getByText(promotionId, {exact: true}).waitFor();
  await panel.getByText('测试 · 已核实关闭', {exact: true}).waitFor();
  const cancelledClean = resolveDialog(page, false);
  await clean.click();
  assert.match(await cancelledClean, new RegExp(projectId + '.*' + promotionId, 's'));
  assert.equal(writes.length, 2);
  const acceptedClean = resolveDialog(page, true);
  await clean.click();
  assert.match(await acceptedClean, new RegExp(requestId));
  await panel.getByText('测试 · 已核实清理', {exact: true}).waitFor();
  assert.deepEqual(writes.slice(1), ['ad-reconcile', 'ad-cleanup'].map(path =>
    ({path, csrf, body: {...scopedBody(marketing), requestId}})));
  assert.equal(await clean.count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('页面切换和刷新保留未入账的测试原键，原模板重试并核实列表之外的回执', options, async t => {
  const {page, writes, flags, operations} = await fixture(t);
  flags.lostCreateBeforeLedger = true;
  let panel = await manualPanel(page);
  await chooseTemplate(panel);
  const accepted = resolveDialog(page, true);
  await panel.getByRole('button', {name: '创建关闭的测试广告'}).click();
  await accepted;
  await panel.getByText('提交结果待确认。请按原键核对。', {exact: true}).waitFor();
  assert.deepEqual(operations, []);
  const original = writes[0];
  const {requestId} = original.body;

  await page.getByRole('tab', {name: '主播与广告户'}).click();
  await page.getByRole('tab', {name: '主播消耗中台'}).click();
  await panel.getByText(requestId, {exact: true}).waitFor();
  await page.reload();
  panel = await manualPanel(page);
  await chooseTemplate(panel);
  await panel.getByText(requestId, {exact: true}).waitFor();
  assert.equal(await panel.getByRole('button', {name: '创建关闭的测试广告'}).isDisabled(), true);
  const retry = panel.getByRole('button', {name: '按原键重试测试广告'});
  flags.reconcileError = '页面夹具入口不存在';
  await panel.getByRole('button', {name: '按原键核对'}).click();
  await panel.getByText(flags.reconcileError, {exact: true}).waitFor();
  assert.equal(await retry.count(), 0);
  flags.reconcileError = null;
  await panel.getByRole('button', {name: '按原键核对'}).click();
  await retry.waitFor();
  await page.reload();
  panel = await manualPanel(page);
  await chooseTemplate(panel, marketing, oldTemplate);
  assert.equal(await retry.isDisabled(), true);
  await chooseTemplate(panel);

  flags.lostCreateBeforeLedger = false;
  flags.omitReceipts = true;
  const replay = resolveDialog(page, true);
  await retry.click();
  assert.match(await replay, new RegExp(requestId));
  await panel.getByText('测试 · 已核实关闭', {exact: true}).waitFor();
  assert.equal(operations.length, 1);
  const reconcile = {path: 'ad-reconcile', csrf, body: {...scopedBody(marketing), requestId}};
  assert.deepEqual(writes.slice(0, 4), [original, reconcile, reconcile, original]);

  await page.reload();
  panel = await manualPanel(page);
  await chooseTemplate(panel);
  await panel.getByText(requestId, {exact: true}).waitFor();
  const clean = panel.getByRole('button', {name: '清理测试广告'});
  assert.equal(await clean.isDisabled(), true);
  await panel.getByRole('button', {name: '按原键核对'}).click();
  await panel.getByText('测试 · 已核实关闭', {exact: true}).waitFor();
  const cleanup = resolveDialog(page, true);
  await clean.click();
  assert.match(await cleanup, new RegExp(projectId + '.*' + promotionId + '.*' + requestId, 's'));
  await panel.getByText('测试 · 已核实清理', {exact: true}).waitFor();
  assert.deepEqual(writes.slice(4), ['ad-reconcile', 'ad-cleanup'].map(path =>
    ({path, csrf, body: {...scopedBody(marketing), requestId}})));
});

test('建单回执已确认后遇到明细断线及最近 50 条截断，刷新仍可按原键恢复', options, async t => {
  const {page, writes, flags, operations} = await fixture(t);
  flags.loseDetailAfterCreate = true;
  let panel = await manualPanel(page);
  await chooseTemplate(panel);
  const accepted = resolveDialog(page, true);
  await panel.getByRole('button', {name: '创建关闭的测试广告'}).click();
  await accepted;
  await panel.getByText('暂时无法读取主播明细', {exact: true}).waitFor();
  const {requestId} = writes[0].body;
  assert.equal(await panel.getByText(requestId, {exact: true}).isVisible(), true);
  assert.equal(await panel.getByRole('button', {name: '创建关闭的测试广告'}).isDisabled(), true);
  assert.equal(await panel.getByRole('button', {name: '清理测试广告'}).isDisabled(), true);

  flags.failDetailRead = false;
  await page.getByRole('button', {name: '重试明细'}).click();
  await panel.getByText(sha, {exact: true}).waitFor();
  await panel.getByText('测试 · 已核实关闭', {exact: true}).waitFor();
  operations.push(...Array.from({length: 50}, (_, index) => ({
    anchorId, ...standard, requestId: 'another-operation-' + index, purpose: 'production', status: 'failed'
  })));
  await page.reload();
  panel = await manualPanel(page);
  await chooseTemplate(panel);
  await panel.getByText(requestId, {exact: true}).waitFor();
  await panel.getByText('测试 · 等待提交结果', {exact: true}).waitFor();
  assert.equal(await panel.getByRole('button', {name: '创建关闭的测试广告'}).isDisabled(), true);

  flags.reconcileError = '未找到本主播本户的创建请求';
  const reconcile = panel.getByRole('button', {name: '按原键核对'});
  await reconcile.click();
  await panel.getByText(flags.reconcileError, {exact: true}).waitFor();
  assert.equal(await panel.getByRole('button', {name: '按原键重试测试广告'}).count(), 0);
  flags.reconcileError = null;
  await reconcile.click();
  await panel.getByText('测试 · 已核实关闭', {exact: true}).waitFor();
  const clean = resolveDialog(page, true);
  await panel.getByRole('button', {name: '清理测试广告'}).click();
  assert.match(await clean, new RegExp(projectId + '.*' + promotionId + '.*' + requestId, 's'));
  await panel.getByText('测试 · 已核实清理', {exact: true}).waitFor();
  assert.deepEqual(writes.slice(1), ['ad-reconcile', 'ad-reconcile', 'ad-cleanup'].map(path =>
    ({path, csrf, body: {...scopedBody(marketing), requestId}})));
  assert.equal(operations.filter(row => row.purpose === 'test').length, 1);
});

test('浏览器无法写入会话存储时，测试建单停在提交前', options, async t => {
  const {page, writes} = await fixture(t);
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('ai-ocean.ad-create.')) throw new DOMException('Fixture storage unavailable', 'QuotaExceededError');
      return setItem.call(this, key, value);
    };
  });
  const panel = await manualPanel(page);
  await chooseTemplate(panel);
  const accepted = resolveDialog(page, true);
  await panel.getByRole('button', {name: '创建关闭的测试广告'}).click();
  await accepted;
  await panel.getByText(/浏览器无法保存原请求键/u).waitFor();
  assert.deepEqual(writes, []);
});

test('多户先明确同户同版，禁写原因、失败与撤权均阻止无范围的写入', options, async t => {
  const {page, state, catalog, writes, flags} = await fixture(t, {multi: true});
  const panel = await manualPanel(page);
  const select = panel.getByLabel('广告户与版别');
  assert.equal(await select.inputValue(), '');
  assert.equal(await panel.getByRole('button', {name: '创建关闭的测试广告'}).count(), 0);
  await select.selectOption(scopeKey(standard));
  await panel.getByText(missing, {exact: true}).waitFor();
  assert.equal(await panel.getByRole('button', {name: '创建关闭的测试广告'}).isDisabled(), true);
  await panel.getByRole('button', {name: '读取本户模板'}).click();
  const secondTemplate = catalog.get(scopeKey(secondMarketing)).templates[0];
  await chooseTemplate(panel, secondMarketing, secondTemplate);
  flags.rejectCreate = true;
  const accepted = resolveDialog(page, true);
  await panel.getByRole('button', {name: '创建关闭的测试广告'}).click();
  assert.match(await accepted, /企业甲.*第二户 模板/su);
  await panel.getByText('测试 · 创建失败', {exact: true}).waitFor();
  assert.equal(await panel.getByRole('button', {name: '清理测试广告'}).isDisabled(), true);
  assert.equal(writes[1].body.accountId, secondAccount.accountId);
  assert.deepEqual(writes[0], {path: 'ad-templates', csrf, body: scopedBody(standard)});
  state.accounts = state.accounts.filter(row => row.accountId !== secondAccount.accountId);
  state.directory.version++;
  await panel.getByText('当前户授权待核。', {exact: true}).waitFor();
  assert.equal(await panel.getByText('测试 · 创建失败', {exact: true}).count(), 0);
  assert.equal(await panel.getByRole('button', {name: '读取本户模板'}).isDisabled(), true);
  assert.deepEqual(writes.map(row => row.path), ['ad-templates', 'ad-create']);
});

test('读取模板显示进度与数量，保留能力原因，切户切版后清除回执', options, async t => {
  const {page, flags, writes} = await fixture(t, {multi: true});
  const panel = await manualPanel(page);
  const scope = panel.getByLabel('广告户与版别');
  const read = panel.getByRole('button', {name: '读取本户模板'});
  const empty = panel.getByText(/已读取[^\n]*0 个模板/u);
  const two = panel.getByText(/已读取[^\n]*2 个模板/u);
  await scope.selectOption(scopeKey(standard));
  flags.finishTemplateRead = Promise.withResolvers();
  try {
    await read.click();
    await panel.getByText('正在读取本户模板…', {exact: true}).waitFor();
    assert.equal(await read.isDisabled(), true);
  } finally {
    flags.finishTemplateRead.resolve();
  }
  await empty.waitFor();
  await panel.getByText(missing, {exact: true}).waitFor();
  assert.equal(await panel.getByLabel('广告模板').isDisabled(), true);

  await scope.selectOption(scopeKey(marketing));
  assert.equal(await empty.count(), 0);
  await read.click();
  await two.waitFor();
  await panel.getByLabel('广告模板').locator('option').filter({hasText: template.name}).waitFor({state: 'attached'});
  assert.equal(await panel.getByLabel('广告模板').locator('option').count(), 3);
  await scope.selectOption(scopeKey(secondMarketing));
  assert.equal(await two.count(), 0);
  await scope.selectOption(scopeKey(marketing));
  assert.equal(await two.count(), 0);
  assert.deepEqual(writes.map(row => row.body), [scopedBody(standard), scopedBody(marketing)]);
});

test('读取后可选本户的只读参考模板，按版别核对来源项目和单元', options, async t => {
  const {page, catalog, writes} = await fixture(t, {live: false});
  const learned = {id: '已学习配置', name: '已学习配置', revision: sha, sourceProjectId: projectId,
    budgetFen: 20_000, ready: false};
  catalog.get(scopeKey(standard)).templates = [learned];
  catalog.get(scopeKey(marketing)).templates.push({...learned, sourcePromotionId: promotionId});
  const panel = await manualPanel(page);
  for (const target of [standard, marketing]) {
    await panel.getByLabel('广告户与版别').selectOption(scopeKey(target));
    await panel.getByRole('button', {name: '读取本户模板'}).click();
    await panel.getByLabel('广告模板').selectOption({label: '已学习配置（只读参考）'});
    const facts = panel.locator('dl');
    assert.equal(await facts.getByText('来源项目 ID', {exact: true}).isVisible(), true);
    assert.equal(await facts.getByText(projectId, {exact: true}).isVisible(), true);
    assert.equal(await facts.getByText('来源单元 ID', {exact: true}).count(), target === marketing ? 1 : 0);
    assert.equal(await facts.getByText(promotionId, {exact: true}).count(), target === marketing ? 1 : 0);
    assert.equal(await panel.getByRole('button', {name: '为开播备正式广告'}).isDisabled(), true);
    assert.equal(await panel.getByRole('button', {name: '创建关闭的测试广告'}).isDisabled(), true);
  }
  await chooseTemplate(panel, marketing, template);
  assert.equal(await panel.getByText('来源项目 ID', {exact: true}).count(), 0);
  assert.equal(await panel.getByRole('button', {name: '创建关闭的测试广告'}).isEnabled(), true);
  assert.deepEqual(writes.map(row => row.path), ['ad-templates', 'ad-templates']);
});

test('模板读取失败可以重试，相同模板仍显示本次读取数量', options, async t => {
  const {page, flags, writes} = await fixture(t);
  const panel = await manualPanel(page);
  await panel.getByLabel('广告户与版别').selectOption(scopeKey(marketing));
  const read = panel.getByRole('button', {name: '读取本户模板'});
  const failure = panel.getByText(/模板读取失败/u);
  const receipt = panel.getByText(/已读取[^\n]*2 个模板/u);
  flags.failTemplateRead = true;
  await read.click();
  await failure.waitFor();
  assert.doesNotMatch(await panel.innerText(), /提交结果待确认/u);

  flags.failTemplateRead = false;
  await read.click();
  await receipt.waitFor();
  assert.equal(await failure.count(), 0);
  flags.finishTemplateRead = Promise.withResolvers();
  try {
    await read.click();
    await panel.getByText('正在读取本户模板…', {exact: true}).waitFor();
  } finally {
    flags.finishTemplateRead.resolve();
  }
  await panel.getByText('正在读取本户模板…', {exact: true}).waitFor({state: 'hidden'});
  assert.equal(await receipt.isVisible(), true);
  assert.deepEqual(writes.map(row => row.path), ['ad-templates', 'ad-templates', 'ad-templates']);
});

test('业务采样、场次和分析时间不变时，已展开详情自动跟进 AI 建单与回读', options, async t => {
  const {page, anchor, operations, writes} = await fixture(t);
  await page.clock.setFixedTime(new Date(now));
  anchor.ai.mode = 'managed';
  const panel = await manualPanel(page);
  await chooseTemplate(panel);
  await panel.getByText(sha, {exact: true}).waitFor();

  const requestId = 'ai-live-fixture-create';
  const action = {...marketing, action: 'create_closed', requestId, status: 'uncertain'};
  const operation = {anchorId, ...marketing, requestId, purpose: 'production', status: 'uncertain'};
  operations.push(operation);
  anchor.ai.lastAnalysis = {at: now, sessionId: anchor.activeSession.id, summary: '跟进本场建单', actions: [action]};
  await panel.getByText('正式 · 结果待核对', {exact: true}).waitFor();
  await panel.getByText(requestId, {exact: true}).waitFor();

  Object.assign(operation, verified());
  Object.assign(action, {status: 'verified', projectId, promotionId, verifiedAt: now});
  await panel.getByText('正式 · 已核实关闭', {exact: true}).waitFor();
  await panel.getByText(projectId, {exact: true}).waitFor();
  await panel.getByText(promotionId, {exact: true}).waitFor();

  operation.status = 'enabled';
  anchor.ai.lastInput = {at: now, sessionId: anchor.activeSession.id, accounts: [{...account, takeoverProjects: [
    {...marketing, projectId, promotionId, requestId, enabled: true, readAt: now, ready: true, action: 'pause_created'}
  ]}]};
  await panel.getByText('正式 · 已核实开启', {exact: true}).waitFor();
  assert.deepEqual(writes, []);
  assert.equal(await panel.getByLabel('广告模板').inputValue(), key(template.id, sha));
});

async function managedPanel(page) {
  await page.getByRole('button', {name: '托管', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: '本场托管条件'});
  await dialog.getByLabel('本场托管广告户').waitFor();
  return dialog;
}

test('开播前正式备单与测试分开，断线刷新可用原键重试，开播后可按户设置成本和单量目标', options, async t => {
  const {page, anchor, catalog, writes, flags} = await fixture(t, {live: false});
  catalog.get(scopeKey(marketing)).capabilities = {...ready, canTest: false, testReason: '测试回收能力待核'};
  flags.lostStage = true;
  let panel = await manualPanel(page);
  await chooseTemplate(panel);
  const stageButton = () => panel.getByRole('button', {name: '为开播备正式广告', exact: true});
  assert.equal(await panel.getByRole('button', {name: '创建关闭的测试广告'}).isDisabled(), true);
  const cancelled = resolveDialog(page, false);
  await stageButton().click();
  const confirmation = await cancelled;
  assert.match(confirmation, /验收广告户 1.*标准版.*直播 模板一.*185\.00/su);
  assert.match(confirmation, /按照关闭状态创建，正式广告会保留在该户。开播后选择该户托管，AI 可决定启停。/u);
  assert.deepEqual(writes, []);
  const accepted = resolveDialog(page, true);
  await stageButton().click();
  await accepted;
  await panel.getByText('提交结果待确认。请按原键核对。', {exact: true}).waitFor();
  const {requestId} = writes[0].body;
  const intent = {...scopedBody(marketing), requestId, templateId: template.id, templateRevision: sha, purpose: 'production'};
  assert.deepEqual(writes[0], {path: 'ad-stage', csrf, body: intent});

  await page.reload();
  panel = await manualPanel(page);
  await chooseTemplate(panel);
  await panel.getByText(requestId, {exact: true}).waitFor();
  assert.equal(await stageButton().isDisabled(), true);
  await panel.getByRole('button', {name: '按原键核对'}).click();
  const retry = panel.getByRole('button', {name: '按原键重试备单'});
  await retry.waitFor();
  flags.lostStage = false;
  const replay = resolveDialog(page, true);
  await retry.click();
  await replay;
  await panel.getByText('正式备单 · 已核实关闭', {exact: true}).waitFor();
  assert.deepEqual(writes.slice(1), [
    {path: 'ad-reconcile', csrf, body: {...scopedBody(marketing), requestId}},
    {path: 'ad-stage', csrf, body: intent}
  ]);
  assert.equal(await panel.getByRole('button', {name: '清理测试广告'}).count(), 0);
  assert.equal(await stageButton().isDisabled(), true);
  anchor.activeSession = {id: 'live-fixture', startedAt: now};
  anchor.revision += 1;
  await page.getByText('已登记开播', {exact: true}).waitFor();
  assert.equal(await stageButton().isDisabled(), true);
  const dialog = await managedPanel(page);
  assert.equal(await dialog.getByLabel('本场托管广告户').inputValue(), key(account.company, account.accountId));
  await dialog.getByLabel('目标实单成本').fill('35.25');
  await dialog.getByLabel('目标出单量').fill('50');
  await dialog.getByRole('button', {name: '开始本场托管'}).click();
  await dialog.waitFor({state: 'hidden'});
  assert.deepEqual(writes.at(-1).body.managedPolicy, {strategy: 'autonomous', ...account, targetCostFen: 3525, targetOrderCount: 50});
});

test('开播前从已确认未发的单元回执续建，使用原键和原版本，不取当前下拉模板', options, async t => {
  const {page, operations, writes} = await fixture(t, {live: false});
  const operation = incompleteStage('continue-closed-ad');
  operations.push(operation);
  await page.reload();
  const panel = await manualPanel(page);
  await chooseTemplate(panel, marketing, oldTemplate);
  const resume = panel.getByRole('button', {name: '按原键续建', exact: true});
  await resume.waitFor();
  assert.equal(await panel.getByRole('button', {name: '为开播备正式广告', exact: true}).isDisabled(), true);

  const cancelled = resolveDialog(page, false);
  await resume.click();
  assert.match(await cancelled, /验收广告户 1.*标准版.*按原键续建.*直播 模板一.*版本 ddab.*185\.00.*原请求键 continue-closed-ad/su);
  assert.deepEqual(writes, []);
  const accepted = resolveDialog(page, true);
  await resume.click();
  await accepted;
  await panel.getByText('正式备单 · 已核实关闭', {exact: true}).waitFor();
  assert.deepEqual(writes, [{path: 'ad-stage', csrf, body: {...scopedBody(marketing), requestId: operation.requestId,
    templateId: template.id, templateRevision: sha, purpose: 'production'}}]);
  assert.equal(operations.length, 1);
  assert.equal(operation.projectId, projectId);
  assert.equal(operation.promotionId, promotionId);
  assert.equal(await resume.count(), 0);
});

test('未知提交只可核对，续建还要求原模板、父层已回读、未开播和本户授权', options, async t => {
  const {page, anchor, operations, state, flags, writes} = await fixture(t, {live: false});
  flags.keepUncertain = true;
  const uncertain = incompleteStage('unknown-layer');
  uncertain.status = 'uncertain';
  uncertain.projectId = null;
  uncertain.layers[0] = {layer: 'project', createStatus: 'submitting', id: null, enabled: null, platformRequestId: null};
  const notReadBack = incompleteStage('parent-state-unverified');
  notReadBack.layers[0].enabled = null;
  const staleTemplate = {...incompleteStage('obsolete-revision'), templateRevision: 'no-longer-approved'};
  const frozen = {...incompleteStage('frozen-request'), frozenSessionId: 'previous-session'};
  operations.push(uncertain, notReadBack, staleTemplate, frozen);
  const panel = await manualPanel(page);
  await chooseTemplate(panel);
  const receipt = requestId => panel.locator('.ad-receipt').filter({has: page.getByText(requestId, {exact: true})});
  await receipt(frozen.requestId).waitFor();
  const resume = panel.getByRole('button', {name: '按原键续建', exact: true});
  assert.equal(await resume.count(), 0);
  const reconciled = page.waitForResponse(response => new URL(response.url()).pathname === '/api/ad-reconcile');
  await receipt(uncertain.requestId).getByRole('button', {name: '按原键核对'}).click();
  assert.equal((await reconciled).status(), 200);
  await receipt(uncertain.requestId).getByText('正式备单 · 结果待核对', {exact: true}).waitFor();
  assert.deepEqual(writes, [{path: 'ad-reconcile', csrf, body: {...scopedBody(marketing), requestId: uncertain.requestId}}]);
  assert.equal(await resume.count(), 0);

  operations.splice(0, operations.length, incompleteStage('current-ready'));
  anchor.revision += 1;
  await resume.waitFor();
  anchor.activeSession = {id: 'live-fixture', startedAt: now};
  anchor.revision += 1;
  await page.getByText('已登记开播', {exact: true}).waitFor();
  await resume.waitFor({state: 'hidden'});
  anchor.activeSession = null;
  anchor.revision += 1;
  await resume.waitFor();
  state.accounts = [];
  state.directory.version += 1;
  await panel.getByText('当前户授权待核。', {exact: true}).waitFor();
  assert.equal(await resume.count(), 0);
  assert.deepEqual(writes.map(write => write.path), ['ad-reconcile']);
});

test('正式建单可用但原键查证能力待核时，阻止测试创建并显示具体原因', options, async t => {
  const {page, catalog, writes} = await fixture(t);
  const testReason = '当前连接缺少按原请求恢复平台提交结果的能力';
  catalog.get(scopeKey(marketing)).capabilities = {...ready, canTest: false, testReason};
  const panel = await manualPanel(page);
  await chooseTemplate(panel);
  await panel.getByText(testReason, {exact: true}).waitFor();
  assert.equal(await panel.getByRole('button', {name: '创建关闭的测试广告'}).isDisabled(), true);
  assert.deepEqual(writes, []);
});

test('托管只接受本场选定账户和两个目标，取消、缺少目标和小数单量不提交', options, async t => {
  const {page, writes} = await fixture(t, {multi: true, viewport: {width: 390, height: 844}});
  let dialog = await managedPanel(page);
  const selected = dialog.getByLabel('本场托管广告户');
  assert.equal(await selected.inputValue(), '');
  assert.equal(await dialog.getByRole('checkbox').count(), 0);
  assert.equal(await dialog.getByRole('radio').count(), 0);
  assert.equal(await dialog.getByRole('combobox').count(), 1);
  assert.equal(await dialog.getByRole('spinbutton').count(), 2);
  await selected.selectOption(key(account.company, account.accountId));
  await dialog.getByRole('button', {name: '取消'}).click();
  assert.deepEqual(writes, []);

  dialog = await managedPanel(page);
  const submit = dialog.getByRole('button', {name: '开始本场托管'});
  await dialog.getByLabel('目标实单成本').fill('30');
  await dialog.getByLabel('目标出单量').fill('11');
  await submit.click();
  assert.deepEqual(writes, []);
  await selected.selectOption(key(secondAccount.company, secondAccount.accountId));
  await dialog.getByLabel('目标出单量').fill('1.5');
  await submit.click();
  assert.deepEqual(writes, []);
  await dialog.getByLabel('目标出单量').fill('');
  await submit.click();
  assert.deepEqual(writes, []);
  await dialog.getByLabel('目标出单量').fill('12');
  await submit.click();
  await dialog.waitFor({state: 'hidden'});
  assert.deepEqual(writes, [{path: 'mode', csrf, body: {...scopedBody({}), sessionId: 'live-fixture',
    mode: 'managed', modeVersion: 0, managedPolicy: {strategy: 'autonomous', ...secondAccount, targetCostFen: 3000, targetOrderCount: 12}}}]);
});
