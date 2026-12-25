import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const budget = {maxValueFen: 123456, maxIncreaseBps: 1535, maxIncreaseFen: 12345,
  maxRoomIncreaseFen: 45000, maxAccountIncreaseFen: 22000};
const budgetCap = {...budget, maxValueFen: 300000, maxIncreaseBps: 2000};
const snapshot = {version: 'ab'.repeat(32), asOf: Date.now(), days: 60, defaults: {budgetFen: budget},
  manual: {}, effective: {budgetFen: budget}, samples: {budgetFen: {rooms: 17, changes: 31}, bidFen: {rooms: 0, changes: 0}}};
const button = (root, name) => root.getByRole('button', {name, exact: true});
const input = (root, name) => root.locator('input[name="' + name + '"]');
const limitReply = (page, action) => page.waitForResponse(response => {
  if (!response.url().endsWith('/api/workspace')) return false;
  const body = response.request().postDataJSON();
  return body.domain === 'limits' && body.request.action === action;
});

async function publish(tenant, directory, config, limits) {
  const {loadProject, releaseVersion, versionDirectory, projectFilename} =
    await import('../' + tenant + '/src/' + tenant + '/project-policy.mjs');
  const ids = config.collectionAccountIds;
  const policy = {tenant, collectionPaused: false, collectionAccountIds: ids, controlAccountIds: ids,
    actions: ['budgetFen', 'bidFen'], maxBudgetFen: 300000, maxBidFen: 1500, managedLimits: {budgetFen: budgetCap}, ...limits};
  const publication = {actor: 'admin', publishedAt: Date.now(), previousPolicyVersion: null,
    previewDigest: createHash('sha256').update(JSON.stringify(policy)).digest('hex')};
  const policyVersion = releaseVersion(policy, config, publication);
  const file = join(directory, projectFilename);
  const folder = versionDirectory(file, policyVersion);
  await mkdir(folder, {recursive: true, mode: 0o700});
  for (const [path, body] of [[file, {...policy, policyVersion}], [join(folder, 'publication.json'), publication],
    [join(folder, 'config.json'), config]]) await writeFile(path, JSON.stringify(body), {mode: 0o400});
  return () => loadProject(file);
}

async function environment(t, tenant, published) {
  const {startClient} = await import('../' + tenant + '/src/' + tenant + '/client.mjs');
  const {startCenter} = await import('../' + tenant + '/src/' + tenant + '/server.mjs');
  const {startPreferences} = await import('../' + tenant + '/scripts/' + tenant + '-preferences.mjs');
  const {demoAccounts, startDemoSources} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'limit-ui-'));
  const accountIds = demoAccounts.map(row => row.accountId);
  const tokens = {admin: randomUUID(), peer: randomUUID(), viewer: randomUUID()};
  const devices = Object.entries(tokens).map(([id, token]) => ({
    id, tokenHash: createHash('sha256').update(token).digest('hex'), accountIds, expiresAt: Date.now() + 3_600_000,
  }));
  let source, center, browser, standalone;
  const clients = [], failures = [];
  async function close() {
    for (const context of browser?.contexts() ?? []) await context.close();
    for (const client of clients.splice(0)) await client.close();
    await center?.close();
  }
  t.after(async () => {
    if (standalone) await new Promise(resolve => standalone.server.close(resolve));
    await close();
    await browser?.close();
    await source?.close();
    await rm(directory, {recursive: true, force: true});
    assert.deepEqual(failures, []);
  });
  source = await startDemoSources({now: Date.now, openedAt: Date.now() - 600000, standalone: true});
  const config = {directory: join(directory, 'center'), devices, port: 4328,
    adminDeviceIds: ['admin', 'peer'], collectionAccountIds: accountIds};
  const project = published && await publish(tenant, directory, config, published === true ? {} : published);
  async function restart() {
    await close();
    const {parsed, projectPolicy} = project ? project() : {parsed: config};
    center = await startCenter({...parsed, projectPolicy, port: 0,
      liveSelection: true, ocean: source.ocean, intervalMs: 3600000});
    await center.center.tick();
  }
  await restart();
  browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  async function open(role, width) {
    const config = {directory: join(directory, role), centerUrl: center.url, port: 0,
      token: tokens[role === 'standalone' ? 'admin' : role]};
    let origin;
    if (role === 'standalone') {
      await mkdir(config.directory, {mode: 0o700});
      standalone = await startPreferences(config, 0);
      origin = standalone.origin;
    } else {
      const client = await startClient(config);
      clients.push(client);
      origin = client.url;
    }
    const page = await browser.newPage({viewport: {width, height: 820}, serviceWorkers: 'block'});
    page.setDefaultTimeout(7000);
    const requests = [];
    page.on('pageerror', error => failures.push(error.message));
    page.on('request', req => {
      if (!req.url().startsWith(origin + '/')) failures.push('出现非本机请求');
      if (req.url().endsWith('/api/workspace')) requests.push(req.postDataJSON());
    });
    await page.goto(origin);
    if (role === 'standalone') await page.locator('.pref-page .pref-empty:visible').waitFor();
    else await page.locator('#workspace-nav [aria-current="page"]').waitFor();
    return {page, requests};
  }
  return {open, restart};
}

async function checkLayout(dialog) {
  const overflow = await dialog.evaluate(node => [node, ...node.querySelectorAll('div, section, footer, header')]
    .filter(item => item.scrollWidth > item.clientWidth + 1).map(item => item.className));
  assert.deepEqual(overflow, []);
}

async function render(page, data) {
  return page.evaluateHandle(async data => {
    const {limitDialog} = await import('/preferences.js');
    const editor = limitDialog(data, new Date(data.asOf).toLocaleString('zh-CN'));
    document.querySelector('.pref-page').append(editor.dialog);
    editor.dialog.showModal();
    return editor;
  }, data);
}

async function preferences({page, requests}) {
  await button(page.locator('#workspace-nav'), '主播配置').click();
  await page.locator('.pref-page .pref-empty:visible').waitFor();
  assert.ok(await button(page, '添加主播').isVisible());
  assert.deepEqual(requests.filter(row => row.domain === 'limits'), []);
  const response = limitReply(page, 'read');
  await button(page, '投放设置').click();
  const reply = await response;
  const read = {domain: 'limits', request: {action: 'read'}};
  assert.deepEqual(reply.request().postDataJSON(), read);
  assert.deepEqual(requests.filter(row => row.domain === 'limits'), [read]);
  return reply;
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 独立主播配置仍能加载，限额表单按分和基点精确编辑、清空与确认', async t => {
    const {open} = await environment(t, tenant, false);
    const {page, requests} = await open('standalone', 1280);
    const dialog = page.locator('dialog.pref-limits[open]');
    const editor = await render(page, snapshot);
    const draft = () => editor.evaluate(view => view.request);
    const save = button(dialog, '保存限额');
    const confirm = button(dialog, '确认保存');
    const fields = dialog.getByRole('textbox');
    assert.deepEqual(await fields.evaluateAll(items => items.map(item => item.value)), Array(10).fill(''));
    const text = await dialog.innerText();
    for (const expected of ['近 60 天', '项目授权', '样本 17 场 · 31 次调整', '1234.56元', '15.35%',
      '样本 0 场 · 0 次调整', '经验不足', '未生效']) assert.ok(text.includes(expected), expected);
    assert.ok(await save.isDisabled());
    await checkLayout(dialog);
    const amount = input(dialog, 'budgetFen.maxValueFen');
    const ratio = input(dialog, 'budgetFen.maxIncreaseBps');
    for (const invalid of ['0', '-1', '0.001', '1e3', '90071992547409.92', '1.00 元']) {
      await amount.fill(invalid);
      assert.equal(await amount.getAttribute('aria-invalid'), 'true');
      assert.ok(await save.isDisabled());
    }
    await amount.fill('90071992547409.91');
    assert.ok(await save.isEnabled());
    await ratio.fill('100.01');
    assert.ok(await save.isDisabled());
    await ratio.fill('100');
    await input(dialog, 'bidFen.maxIncreaseFen').fill('0.01');
    await save.click();
    assert.ok(await confirm.isDisabled());
    assert.ok(!await draft());
    assert.match(await dialog.innerText(), /出价经验不足.*不生效/u);
    await dialog.getByRole('checkbox').check();
    assert.deepEqual(await draft(), {action: 'save', version: snapshot.version, manual: {
      budgetFen: {maxValueFen: Number.MAX_SAFE_INTEGER, maxIncreaseBps: 10000}, bidFen: {maxIncreaseFen: 1}}});
    await button(dialog, '返回修改').click();
    assert.ok(!await draft());
    await button(dialog, '清空预算 · 调整后上限').click();
    assert.equal(await amount.inputValue(), '');
    await ratio.fill('12.3');
    await save.click();
    assert.ok(await confirm.isDisabled());
    await dialog.getByRole('checkbox').check();
    assert.deepEqual((await draft()).manual, {budgetFen: {maxIncreaseBps: 1230}, bidFen: {maxIncreaseFen: 1}});
    await page.keyboard.press('Escape');
    await dialog.waitFor({state: 'hidden'});

    const manual = {budgetFen: {maxIncreaseBps: 1230}, bidFen: budget};
    const current = await render(page, {...snapshot, manual,
      effective: {budgetFen: {...budget, maxIncreaseBps: 1230}, bidFen: budget}});
    assert.equal(await ratio.inputValue(), '12.30');
    assert.ok(await save.isDisabled());
    assert.match(await dialog.innerText(), /15\.35%.*12\.30%/su);
    for (const width of [680, 390, 320]) {
      await page.setViewportSize({width, height: 660});
      await checkLayout(dialog);
    }
    await button(dialog, '清空预算 · 单次上调幅度').click();
    await button(dialog, '清空出价 · 单场累计上调金额').click();
    await save.click();
    const review = await dialog.innerText();
    assert.match(review, /清空，恢复 15\.35%/u);
    assert.match(review, /出价经验不足.*不生效/u);
    await checkLayout(dialog);
    await dialog.getByRole('checkbox').check();
    const retained = {...budget};
    delete retained.maxRoomIncreaseFen;
    assert.deepEqual(await current.evaluate(view => view.request.manual), {bidFen: retained});
    await page.keyboard.press('Escape');
    await dialog.waitFor({state: 'hidden'});

    const excluded = {short: 0, watch: 0, adverse: 0, interference: 0, closing: 0, managed: 0, coverage: 0, invalid: 0};
    const evidence = {
      budgetFen: {version: 'cd'.repeat(32), manual: 4, platform: 27, positive: 20, neutral: 11, accountDays: 15,
        excluded: {...excluded, short: 3, interference: 2}},
      bidFen: {version: 'ef'.repeat(32), manual: 0, platform: 0, positive: 0, neutral: 0, accountDays: 0, excluded},
    };
    await render(page, {...snapshot, bounds: {budgetFen: null, bidFen: budget}, effective: {bidFen: budget}, evidence});
    assert.match(await dialog.innerText(), /项目未授权该项调控/u);
    assert.match(await dialog.innerText(), /留空项沿用项目授权上限/u);
    const summary = dialog.locator('.pref-limit-group summary').first();
    assert.equal(await summary.getAttribute('title'), evidence.budgetFen.version);
    await summary.click();
    const detail = await dialog.innerText();
    for (const expected of ['核对样本来源与排除原因', '样本版本 cdcdcdcdcdcd', '手工操作 4 次', '平台日志 27 次',
      '共 15 组', '改善 20 次', '持平 11 次', '观察窗口过短 3 次', '待核或受干扰 2 次']) assert.ok(detail.includes(expected), expected);
    await checkLayout(dialog);
    await amount.fill('250');
    await input(dialog, 'bidFen.maxIncreaseBps').fill('9');
    await save.click();
    assert.match(await dialog.innerText(), /项目未授权预算调控/u);
    assert.doesNotMatch(await dialog.innerText(), /出价经验不足/u);
    await checkLayout(dialog);
    assert.deepEqual(requests, [{domain: 'preferences', request: {action: 'list'}}]);
  });

  test(tenant + ' 未配置项目或旧中心未开放限额时，仅按需读取且保留原主播配置', async t => {
    const {open} = await environment(t, tenant, false);
    const admin = await open('admin', 360);
    const {page, requests} = admin;
    const response = await preferences(admin);
    const entry = button(page, '投放设置');
    if (response.status() === 400) {
      const {releaseBuild} = await import('../' + tenant + '/src/' + tenant + '/version.mjs');
      assert.equal(releaseBuild, '3.5.0');
      await entry.waitFor({state: 'hidden'});
      assert.ok(await entry.isHidden());
      t.diagnostic('3.5.0 中心拒绝未知域，原页面可用');
    } else {
      assert.equal(response.status(), 503);
      await page.locator('.pref-limit-open:enabled').waitFor();
    }
    assert.ok(await page.locator('dialog.pref-limits[open]').isHidden());
    await button(page, '添加主播').click();
    await page.getByRole('dialog', {name: '添加主播'}).waitFor();
    assert.ok(!requests.some(row => row.request.action === 'save'));
  });

  test(tenant + ' 分户项目人工额度只读，试运行参考不填表，管理员收紧仅影响 AI', async t => {
    const bidFen = {...budget, maxValueFen: 1500, maxIncreaseFen: 500};
    const manualLimits = {budgetFen: budget};
    const {open} = await environment(t, tenant, {fundAccountMode: 'listed', manualLimits, managedLimits: {bidFen}});
    const admin = await open('admin', 360);
    const {page, requests} = admin;
    const initial = (await (await preferences(admin)).json()).data;
    assert.deepEqual(initial.manualLimits, manualLimits);
    assert.equal(initial.fundAccountMode, 'listed');
    const dialog = page.locator('dialog.pref-limits[open]');
    await dialog.waitFor();
    const text = await dialog.innerText();
    assert.match(text, /人工调控.*只读.*1234\.56元.*出价 · 未配置.*只影响 AI/su);
    assert.match(text, /只提价，不加预算.*已启用分户名单/su);
    await dialog.getByText(/纯 AI 试运行参考/u).click();
    const visible = await dialog.innerText();
    assert.match(visible, /1500 元.*10%.*100 元.*200 元.*300 元.*400 元.*2%.*5 元.*30 元/su);
    assert.match(visible, /标准版单元预算.*100 元.*跳过/u);
    await checkLayout(dialog);
    assert.deepEqual(await dialog.getByRole('textbox').evaluateAll(items => items.map(item => item.value)), Array(10).fill(''));
    assert.equal(requests.filter(row => row.domain === 'limits').length, 1);
    await input(dialog, 'bidFen.maxIncreaseFen').fill('1.25');
    await button(dialog, '保存限额').click();
    assert.match(await dialog.innerText(), /仅修改 AI 限额，人工调控限额不变/u);
    assert.ok(await button(dialog, '确认保存').isDisabled());
    await dialog.getByRole('checkbox').check();
    const saving = limitReply(page, 'save');
    await button(dialog, '确认保存').click();
    const response = await saving;
    const manual = {bidFen: {maxIncreaseFen: 125}};
    assert.deepEqual(response.request().postDataJSON().request, {action: 'save', version: initial.version, manual});
    const saved = (await response.json()).data;
    assert.deepEqual(saved.manualLimits, manualLimits);
    assert.deepEqual(saved.effective, {bidFen: {...bidFen, maxIncreaseFen: 125}});
    await dialog.getByText('已保存企业投放设置。').waitFor();
    assert.equal(requests.filter(row => row.domain === 'limits').length, 2);
  });

  test(tenant + ' 管理员投放设置按需读取已发布项目，确认写入、企业共享与重启回读', async t => {
    const {open, restart} = await environment(t, tenant, true);
    const viewer = await open('viewer', 360);
    assert.ok(await viewer.page.locator('[data-page="preferences"]').isHidden());
    assert.ok(!viewer.requests.some(row => row.domain === 'limits'));
    const admin = await open('admin', 360);
    const {page, requests} = admin;
    const response = await preferences(admin);
    assert.equal(response.status(), 200);
    const first = (await response.json()).data;
    assert.deepEqual(first.manual, {});
    assert.deepEqual(first.bounds, {budgetFen: budgetCap, bidFen: null});
    assert.deepEqual(first.effective, {budgetFen: budgetCap});
    const dialog = page.locator('dialog.pref-limits[open]');
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /经验仅供复核，不自动调整额度/u);
    assert.match(await dialog.innerText(), /人工调控沿用 AI 生效额度，累计上调共用/u);
    await checkLayout(dialog);
    assert.deepEqual(await dialog.getByRole('textbox').evaluateAll(items => items.map(item => item.value)), Array(10).fill(''));
    for (const [key, value] of Object.entries(budget)) await input(dialog, 'budgetFen.' + key).fill((value / 100).toFixed(2));
    await button(dialog, '保存限额').click();
    assert.ok(!requests.some(row => row.domain === 'limits' && row.request.action === 'save'));
    assert.match(await dialog.innerText(), /本次修改同时影响人工操作/u);
    await dialog.getByRole('checkbox').check();
    const reply = limitReply(page, 'save');
    await button(dialog, '确认保存').dblclick();
    const saved = await reply;
    assert.equal(saved.status(), 200);
    const {data} = await saved.json();
    assert.deepEqual(data.manual, {budgetFen: budget});
    assert.deepEqual(data.effective, data.manual);
    await dialog.getByText('已保存企业投放设置。').waitFor();
    assert.equal(requests.filter(row => row.domain === 'limits' && row.request.action === 'save').length, 1);
    const denied = await viewer.page.evaluate(async ({tenant, version}) => {
      const result = await fetch('/api/workspace', {method: 'POST', headers: {
        ['x-' + tenant]: '2.0', 'content-type': 'application/json'},
        body: JSON.stringify({domain: 'limits', request: {action: 'save', version, manual: {}}})});
      return result.status;
    }, {tenant, version: data.version});
    assert.equal(denied, 403);
    await restart();
    const other = await open('peer', 1280);
    const {page: peer} = other;
    const again = await preferences(other);
    assert.equal(again.status(), 200);
    assert.deepEqual((await again.json()).data.manual, data.manual);
    assert.equal(await input(peer, 'budgetFen.maxIncreaseBps').inputValue(), '15.35');
    await button(peer, '清空预算 · 单次上调幅度').click();
    await button(peer, '保存限额').click();
    await peer.getByRole('dialog').getByRole('checkbox').check();
    const clearing = limitReply(peer, 'save');
    await button(peer, '确认保存').click();
    const cleared = await clearing;
    assert.equal(cleared.status(), 200);
    const updated = (await cleared.json()).data;
    assert.deepEqual(updated.effective, {budgetFen: {...budget, maxIncreaseBps: budgetCap.maxIncreaseBps}});
    const remaining = {...budget};
    delete remaining.maxIncreaseBps;
    assert.deepEqual(updated.manual, {budgetFen: remaining});

    const editor = peer.locator('dialog.pref-limits[open]');
    await editor.getByText('已保存企业投放设置。').waitFor();
    await input(editor, 'budgetFen.maxIncreaseBps').fill('15.35');
    await input(editor, 'budgetFen.maxValueFen').fill('3500');
    await button(editor, '保存限额').click();
    assert.match(await editor.innerText(), /3500\.00元（项目上限 3000\.00元）/u);
    await editor.getByRole('checkbox').check();
    const capped = limitReply(peer, 'save');
    await button(editor, '确认保存').click();
    const result = await capped;
    assert.equal(result.status(), 200);
    const limited = (await result.json()).data;
    assert.deepEqual(limited.manual, {budgetFen: {...budget, maxValueFen: 350000}});
    assert.deepEqual(limited.effective, {budgetFen: {...budget, maxValueFen: 300000}});
    await editor.getByText('已保存企业投放设置。').waitFor();
    assert.equal(await input(editor, 'budgetFen.maxValueFen').inputValue(), '3500.00');
    const row = editor.locator('.pref-limit-row').filter({has: input(peer, 'budgetFen.maxValueFen')});
    assert.match(await row.locator('.pref-limit-value').last().innerText(), /3000\.00元/u);
  });
}
