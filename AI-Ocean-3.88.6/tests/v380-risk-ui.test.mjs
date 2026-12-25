import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const budgetFen = {maxValueFen: 500000, maxIncreaseBps: 1250, maxIncreaseFen: 15000,
  maxRoomIncreaseFen: 30000, maxAccountIncreaseFen: 22000};
const bidFen = {maxValueFen: 7500, maxIncreaseBps: 500, maxIncreaseFen: 125,
  maxRoomIncreaseFen: 420, maxAccountIncreaseFen: 300};
const digest = data => createHash('sha256').update(data).digest('hex');
const load = (tenant, name) => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');

async function publish(tenant, directory, accounts, token, funds) {
  const {loadProject, projectFilename, releaseVersion, versionDirectory} = await load(tenant, 'project-policy');
  const device = {id: 'operator', tokenHash: digest(token), accountIds: accounts,
    controlAccountIds: accounts, expiresAt: Date.now() + 3600000};
  const config = {directory: join(directory, 'center'), port: 4328, collectionAccountIds: accounts, devices: [device]};
  const policy = {tenant, collectionPaused: false, collectionAccountIds: accounts, controlAccountIds: accounts,
    actions: ['disable', 'budgetFen', 'bidFen', 'rate'], maxBudgetFen: 500000, maxBidFen: 7500,
    managedLimits: {budgetFen, bidFen}, ...funds};
  const publication = {actor: 'local', publishedAt: Date.now(), previousPolicyVersion: null,
    previewDigest: digest(JSON.stringify(policy))};
  const policyVersion = releaseVersion(policy, config, publication);
  const path = join(directory, projectFilename), folder = versionDirectory(path, policyVersion);
  await mkdir(folder, {mode: 0o700, recursive: true});
  for (const [file, data] of [[path, {...policy, policyVersion}], [join(folder, 'publication.json'), publication],
    [join(folder, 'config.json'), config]]) await writeFile(file, JSON.stringify(data), {mode: 0o400});
  return loadProject(path);
}

async function open(t, tenant, funding, prepare) {
  const {startCenter} = await load(tenant, 'server');
  const {startClient} = await load(tenant, 'client');
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'growth-ui-'));
  const resources = new AsyncDisposableStack(), failures = [];
  t.after(async () => {
    await resources.disposeAsync();
    assert.deepEqual(failures, []);
  });
  resources.defer(() => rm(root, {recursive: true, force: true, maxRetries: 3}));
  const accounts = demoAccounts.map(row => row.accountId), token = randomUUID();
  const {parsed, projectPolicy} = await publish(tenant, root, accounts, token, funding?.(accounts));
  const calls = [];
  const sources = await startDemoSources({now: Date.now, openedAt: Date.now() - 600000, standalone: true, observe(path) { calls.push(path); }});
  resources.defer(sources.close);
  const center = await startCenter({...parsed, port: 0, projectPolicy, ocean: sources.ocean, intervalMs: 3600000,
    anchorLabels: demoAnchorLabels, ...(tenant === 'orgbravo' ? {orders: sources.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
  resources.defer(center.close);
  await center.center.tick();
  if (funding) {
    center.center.watch('operator', accounts, accounts);
    await center.center.tick();
  }
  if (prepare) await prepare(center.db, accounts);
  const client = await startClient({directory: join(root, 'client'), port: 0, token, centerUrl: center.url, gptSource: 'local'});
  resources.defer(client.close);
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  resources.defer(() => browser.close());
  const page = await browser.newPage({viewport: {width: 1280, height: 820}, serviceWorkers: 'block', locale: 'zh-CN'});
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => failures.push(error.message));
  page.on('request', request => {
    const {origin, pathname} = new URL(request.url());
    if (origin !== client.url) failures.push('出现非工作台请求');
    if (request.method() !== 'POST') return;
    const body = request.postDataJSON();
    if (pathname === '/api/managed' && body.action !== 'status' ||
        ['/api/control', '/api/analyze', '/api/operation', '/api/gpt/login'].includes(pathname)) failures.push(pathname);
  });
  const [reply] = await Promise.all([page.waitForResponse(client.url + '/api/state'), page.goto(client.url)]);
  assert.equal(reply.status(), 200);
  const state = await reply.json(), roomId = demoAccounts[0].host.roomId;
  const room = state.rooms.find(item => item.roomId === roomId), policy = state.health.managedPolicy;
  assert.equal(policy.policyVersion, projectPolicy.policyVersion);
  assert.match(policy.settingsVersion, /^[a-f0-9]{64}$/u);
  assert.equal(policy.rooms[roomId].startedAt, room.startedAt);
  await page.locator('#room-grid .room-item[data-room-id="' + roomId + '"] .room-card').click();
  await page.locator('#desk-room [data-room-mode="managed"]:enabled').waitFor();
  return {page, room, policy, calls, accounts};
}

async function layout(panel) {
  for (const width of [1280, 768, 390, 320]) {
    await panel.page().setViewportSize({width, height: 800});
    const overflow = await panel.evaluate(root => [root, ...root.querySelectorAll('fieldset, div, p, label, summary, footer')]
      .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1).map(node => [node.className, node.scrollWidth, node.clientWidth]));
    assert.deepEqual(overflow, [], '宽度 ' + width + ' · ' + JSON.stringify(overflow));
  }
}

async function editAds(tenant, db, accountId, edit) {
  const {createCenterStore} = await load(tenant, 'center-store');
  const {recordDetail} = await load(tenant, 'center-reports');
  const store = createCenterStore(db), detail = store.detail(accountId);
  const account = store.accounts().find(row => row.accountId === accountId);
  const meta = account.data.detail;
  edit(detail);
  Object.assign(meta, recordDetail(store, account, meta.day, meta.at, detail));
  store.save(account, 0);
}

async function checkPlan(tenant, page, roomId, accountId) {
  const {operationPlan} = await load(tenant, 'operations-evidence');
  const reply = await page.request.get(new URL('/api/state', page.url()).href, {headers: {['x-' + tenant + '-detail']: accountId}});
  assert.equal(reply.status(), 200);
  const state = await reply.json();
  return (edition, id, values, expected) => {
    const target = {accountId, roomId, edition, id, ...values};
    const plan = () => operationPlan(state, target, 'manual', state.asOf);
    if (expected === true) assert.deepEqual(plan().target, target);
    else assert.throws(plan, expected === false ? /核对项目动作权限/u : expected);
  };
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 标准版单元人工开启须核实自身出价方式，预算最小调整精确到分', async t => {
    const fields = [
      [null, null, false], ['cpa_bid', 'PRICING_CPM', false], ['bid', 'PRICING_OCPM', false],
      ['cpa_bid', 'PRICING_OCPC', true], ['bid', 'PRICING_CPC', true],
    ];
    const links = [
      [{}, true],
      [{parentBudgetFen: 500001}, false],
      [{parentBidFen: 7501}, false],
      [{parentBudgetMode: 'BUDGET_MODE_INFINITE', parentBudgetFen: null}, false],
      [{parentBidField: null}, false],
      [{parentBudgetFen: null, parentBudgetMode: null, parentBidFen: null, parentBidField: null}, true],
      [{parentEnabled: true, parentBudgetFen: 500001, parentBidFen: 7501}, true],
    ];
    const {page, calls, accounts, room} = await open(t, tenant, () => ({
      actions: ['enable', 'disable', 'budgetFen', 'bidFen'], manualLimits: {budgetFen, bidFen},
    }), (db, [id]) => editAds(tenant, db, id, detail => {
      detail.marketing = fields.map(([bidField, pricing], i) => ({...detail.marketing[0],
        id: '8038' + i, name: '核对单元' + i, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 150000,
        bidFen: 3800, enabled: false, parentEnabled: true, bidField, pricing}));
      detail.marketing.push(...links.map(([change], i) => ({...detail.marketing[3],
        projectId: '8039' + i, id: '8040' + i, name: '联动单元' + i,
        parentEnabled: false, parentBudgetMode: 'BUDGET_MODE_TOTAL', parentBudgetFen: 185055,
        parentBidField: 'cpa_bid', parentBidFen: 4250, ...change})));
    }));
    const count = calls.length;
    await page.locator('#tab-marketing').click();
    await page.locator('#detail-account').selectOption(accounts[0]);
    const verify = await checkPlan(tenant, page, room.roomId, accounts[0]);
    const detail = page.locator('#detail-data'), prepare = page.locator('#operation-prepare');
    const enable = page.locator('#operation-enable'), close = page.locator('[data-close="operation-dialog"]');
    for (const [i, [, , valid]] of fields.entries()) {
      verify('marketing', '8038' + i, {enabled: true}, valid);
      await detail.getByRole('button', {name: '正式启停 核对单元' + i, exact: true}).click();
      assert.equal(await enable.isEnabled(), valid);
      assert.ok(await prepare.isDisabled());
      if (valid) {
        await enable.check();
        assert.ok(await prepare.isEnabled());
      } else assert.match(await page.locator('#operation-message').innerText(), /单元独立出价方式未核实/u);
      await close.click();
    }
    for (const [i, [, valid]] of links.entries()) {
      verify('marketing', '8040' + i, {enabled: true}, valid);
      await detail.getByRole('button', {name: '正式启停 联动单元' + i, exact: true}).click();
      assert.equal(await enable.isEnabled(), valid);
      if (valid) {
        await enable.check();
        assert.ok(await prepare.isEnabled());
        const text = await page.locator('#operation-impact').innerText();
        if (!i) assert.match(text, /1,500\.00.*38\.00.*父项目.*1,850\.55.*42\.50/u);
        else assert.doesNotMatch(text, /父项目日预算|父项目总预算|5,000\.01|75\.01/u);
      } else assert.match(await page.locator('#operation-message').innerText(), /父项目.*暂不可连带开启/u);
      await close.click();
    }
    await detail.getByRole('button', {name: '修改预算 核对单元3', exact: true}).click();
    assert.match(await page.locator('#operation-limit-value').innerText(), /沿用项目限额/u);
    for (const [value, valid] of [['1400.01', false], ['1400', true], ['1599.99', false], ['1600', true]]) {
      await page.locator('#operation-amount').fill(value);
      assert.equal(await prepare.isEnabled(), valid);
      if (!valid) assert.match(await page.locator('#operation-message').innerText(), /至少调整 100 元/u);
    }
    await close.click();
    assert.equal(calls.length, count);
  });

  test(tenant + ' 智擎按任务开关和出价方式核验父项目提价、开启及降险，任务原价须按基价折算', async t => {
    const fixed = {settingType: 'ABSOLUTE', bidField: 'cpa_bid', cpaRateOnly: false, rate: null, cpaBidRate: null};
    const paused = {enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE']};
    const variants = [
      ['比例在投', {}, false],
      ['在投设置不明', {settingType: null}, false],
      ['开关待核实', {...paused, reasons: ['DISABLE_BY_QUOTA']}, false],
      ['固定价在投', fixed, true],
      ['比例已停', paused, true],
      ['原价不符', {...paused, bidFen: 4751}, true],
      ['固定价证据冲突', {...fixed, cpaBidRate: 10}, false],
    ];
    const {page, calls, accounts, room} = await open(t, tenant, () => ({
      actions: ['enable', 'disable', 'budgetFen', 'bidFen'], manualLimits: {budgetFen, bidFen},
    }), (db, [id]) => editAds(tenant, db, id, detail => {
      const parent = {...detail.standard[0], budgetMode: 'BUDGET_MODE_DAY', budgetFen: 150000, bidField: 'cpa_bid'};
      const task = {...detail.tasks[0], budgetMode: 'BUDGET_MODE_SET', budgetFen: 28000,
        settingType: 'RATIO', rate: 25, cpaBidRate: 25, cpaRateOnly: true, deepBidRate: null, bidField: null, bidFen: 4750};
      detail.standard = variants.map(([name], i) => ({...parent, id: '810' + i, projectId: '810' + i, name}));
      detail.tasks = variants.map(([, change], i) => ({...task, id: '811' + i, projectId: '810' + i, name: '任务' + i, ...change}));
      for (const i of [0, 2, 3, 4]) {
        detail.standard.push({...parent, id: '812' + i, projectId: '812' + i, name: '关闭项目' + i, enabled: false});
        detail.tasks.push({...detail.tasks[i], id: '813' + i, projectId: '812' + i, name: '关联任务' + i});
      }
      detail.standard.push({...parent, id: '8129', projectId: '8129', name: '出价方式未知', enabled: false, bidField: null});
    }));
    const count = calls.length;
    await page.locator('#tab-standard').click();
    await page.locator('#detail-account').selectOption(accounts[0]);
    const verify = await checkPlan(tenant, page, room.roomId, accounts[0]);
    const detail = page.locator('#detail-data'), prepare = page.locator('#operation-prepare');
    const enable = page.locator('#operation-enable'), close = page.locator('[data-close="operation-dialog"]');
    const amount = page.locator('#operation-amount'), message = page.locator('#operation-message');
    const action = name => detail.getByRole('button', {name, exact: true});
    for (const [i, [name, , permitted]] of variants.entries()) {
      verify('standard', '810' + i, {bidFen: 3801}, permitted || /核实或暂停关联的溢价任务/u);
      verify('standard', '810' + i, {bidFen: 3799}, true);
      verify('standard', '810' + i, {enabled: false}, true);
      await action('修改出价 ' + name).click();
      await amount.fill('38.01');
      assert.equal(await prepare.isEnabled(), permitted, name);
      if (!permitted) assert.match(await message.innerText(), /任务.*提价/u);
      await amount.fill('37.99');
      assert.ok(await prepare.isEnabled(), name);
      await close.click();
      await action('正式启停 ' + name).click();
      await page.locator('#operation-pause').check();
      assert.ok(await prepare.isEnabled(), name);
      await close.click();
    }
    for (const i of [0, 2, 3]) {
      verify('standard', '812' + i, {enabled: true}, i === 2 ? /核实关联任务已关闭/u : /同时启用已有的定向溢价任务/u);
      assert.equal(await action('正式启停 关闭项目' + i).count(), 0);
    }
    verify('standard', '8124', {enabled: true}, true);
    verify('standard', '8129', {enabled: true}, false);
    verify('task', '8114', {enabled: true}, true);
    verify('task', '8115', {enabled: true}, false);
    for (const [name, permitted] of [['关闭项目4', true], ['任务4', true], ['任务5', false], ['出价方式未知', false]]) {
      await action('正式启停 ' + name).click();
      assert.equal(await enable.isEnabled(), permitted, name);
      if (permitted) {
        await enable.check();
        assert.ok(await prepare.isEnabled());
      } else assert.match(await message.innerText(), /基价.*出价|智擎项目出价方式未核实/u);
      await close.click();
    }
    assert.equal(calls.length, count);
  });

  test(tenant + ' 人工与 AI 分户名单互不继承，纯 AI 只提价需明确选择，切换模式撤销确认', async t => {
    const manual = {...bidFen, maxIncreaseBps: 2000, maxIncreaseFen: 800, maxRoomIncreaseFen: 2000, maxAccountIncreaseFen: 1500};
    const {page, calls, accounts: [first, second]} = await open(t, tenant, ([a, b]) => ({
      fundAccountMode: 'listed', managedLimits: {bidFen}, manualLimits: {budgetFen, bidFen: manual},
      accountLimits: {[b]: {bidFen}}, manualAccountLimits: {[a]: {bidFen: {...manual, maxValueFen: 6000, maxIncreaseFen: 500}}},
    }), async (db, ids) => {
      for (const id of ids.slice(0, 2)) await editAds(tenant, db, id, detail => {
        Object.assign(detail.tasks[0], {enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE']});
      });
    });
    const count = calls.length;
    await page.locator('#tab-standard').click();
    const edit = page.locator('#detail-data [aria-label^="修改出价 演示智擎项目"]').first();
    const prepare = page.locator('#operation-prepare'), amount = page.locator('#operation-amount');
    await page.locator('#detail-account').selectOption(first);
    await edit.click();
    assert.match(await page.locator('#operation-limit-title').innerText(), /人工调控.*分别累计/u);
    assert.match(await page.locator('#operation-limit-value').innerText(), /分户名单.*5\.00.*20%.*60\.00.*15\.00/su);
    await page.locator('#operation-limit-ai summary').click();
    assert.match(await page.locator('#operation-limit-ai-value').innerText(), /出价未获分户授权/u);
    await amount.fill('43.01');
    assert.ok(await prepare.isDisabled());
    assert.match(await page.locator('#operation-message').innerText(), /人工上调额度.*5\.00/u);
    await amount.fill('43.00');
    assert.ok(await prepare.isEnabled());
    if (tenant === 'orgalpha') assert.ok(await page.locator('#operation-manage').isDisabled());
    await page.locator('[data-close="operation-dialog"]').click();
    await page.locator('#detail-account').selectOption(second);
    await edit.click();
    assert.match(await page.locator('#operation-limit-value').innerText(), /出价未获分户授权/u);
    await page.locator('#operation-limit-ai summary').click();
    assert.match(await page.locator('#operation-limit-ai-value').innerText(), /1\.25.*75\.00/su);
    await amount.fill('38.01');
    assert.ok(await prepare.isDisabled());
    await amount.fill('37.99');
    assert.ok(await prepare.isEnabled());
    await layout(page.locator('#operation-limits'));
    await page.locator('[data-close="operation-dialog"]').click();
    await page.locator('#desk-room [data-room-mode="managed"]').click();
    const dialog = page.locator('#room-goal-dialog[open]');
    await dialog.locator('#room-goal-cost').fill('50');
    await dialog.locator('#room-goal-orders').fill('80');
    const panel = dialog.locator('.growth-options');
    await panel.locator(':scope > summary').click();
    const field = key => panel.locator('[name="growth.' + key + '"]');
    const mode = field('mode'), choice = field('actions'), confirm = field('confirm');
    await mode.selectOption('autonomousShadow');
    assert.equal(await choice.inputValue(), '');
    assert.deepEqual(await choice.evaluate(node => Array.from(node.options, option => [option.value, option.matches(':disabled')])),
      [['', false], ['budget', true], ['bid', false], ['both', true]]);
    assert.ok(!await field('allowBid').isChecked());
    assert.ok(await confirm.isDisabled());
    assert.match(await panel.innerText(), /在投广告剩余预算.*字段缺失.*保留原托管.*不会因此自动停投.*各设为 100 元/su);
    for (const [key, value] of Object.entries({maxRoomSpendFen: '10000', maxAccountRiskFen: '6000', maxIncreaseFen: '100',
      maxRoomIncreaseFen: '100', maxAccountIncreaseFen: '100', durationMinutes: '30',
      plannedEndAt: new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 16)})) {
      assert.equal(await field(key).inputValue(), '');
      await field(key).fill(value);
    }
    assert.ok(await confirm.isDisabled());
    for (const blocked of ['budget', 'both']) {
      await choice.evaluate((node, value) => {
        node.value = value;
        node.dispatchEvent(new Event('input', {bubbles: true}));
      }, blocked);
      assert.ok(await confirm.isDisabled());
      assert.ok(!await confirm.isChecked());
      assert.ok(await dialog.locator('#room-goal-start').isDisabled());
    }
    await choice.selectOption('bid');
    assert.equal(await choice.inputValue(), 'bid');
    await confirm.press('Space');
    assert.ok(await confirm.isChecked());
    assert.match(await panel.innerText(), /本场禁止上调.*出价.*1\.25.*2%.*仅模拟.*只提价，不加预算.*不提交广告调控/su);
    await panel.locator('.growth-accounts summary').click();
    await panel.locator('.growth-accounts p').first().waitFor();
    assert.match(await panel.locator('.growth-accounts').innerText(), /预算未获分户授权.*出价未获分户授权/su);
    assert.match(await panel.locator('.growth-accounts').innerText(), /出价 · 单次最多.*1\.25.*2%/su);
    await layout(dialog);
    await mode.selectOption('autonomous');
    assert.equal(await choice.inputValue(), '');
    assert.ok(!await confirm.isChecked());
    assert.ok(await confirm.isDisabled());
    await choice.selectOption('bid');
    await confirm.check();
    assert.match(await panel.innerText(), /实际调控.*只提价，不加预算.*不逐笔确认/su);
    await mode.selectOption('continuous');
    assert.ok(await choice.isHidden());
    assert.ok(!await confirm.isChecked());
    assert.ok(!await field('allowBid').isChecked());
    await dialog.locator('#room-goal-cancel').click();
    assert.equal(calls.length, count);
  });

  test(tenant + ' 仅预算项目按名单分别授权，纯 AI 预览列明本场和每户实际限制', async t => {
    const capped = {...budgetFen, maxIncreaseBps: 750, maxIncreaseFen: 11000,
      maxRoomIncreaseFen: 18000, maxAccountIncreaseFen: 15000};
    const {page, calls, accounts: [first, second], room} = await open(t, tenant, ([a, b]) => ({
      actions: ['disable', 'budgetFen'], maxBidFen: 0, fundAccountMode: 'listed',
      managedLimits: {budgetFen}, manualLimits: {budgetFen}, accountLimits: {[a]: {budgetFen: capped}},
      manualAccountLimits: {[b]: {budgetFen}},
    }), async (db, ids) => {
      for (const id of ids.slice(0, 2)) await editAds(tenant, db, id, detail => {
        Object.assign(detail.standard[0], {budgetMode: 'BUDGET_MODE_DAY', budgetFen: 150000});
      });
    });
    const count = calls.length;
    await page.locator('#tab-standard').click();
    const prepare = page.locator('#operation-prepare'), amount = page.locator('#operation-amount');
    const close = page.locator('[data-close="operation-dialog"]');
    for (const id of [first, second]) {
      await page.locator('#detail-account').selectOption(id);
      const verify = await checkPlan(tenant, page, room.roomId, id);
      const project = page.locator('#detail-data tr[data-project-id]').filter({hasText: '直播推广'}).first();
      const key = await project.getAttribute('data-project-id');
      await project.locator('[aria-label^="修改预算"]').click();
      for (const [value, allowed] of [[160000, id === second], [149999, true]]) {
        verify('standard', key, {budgetFen: value}, allowed);
        await amount.fill((value / 100).toFixed(2));
        assert.equal(await prepare.isEnabled(), allowed);
      }
      await close.click();
      await project.locator('[aria-label^="修改出价"]').click();
      verify('standard', key, {bidFen: 3799}, false);
      await amount.fill('37.99');
      assert.ok(await prepare.isDisabled());
      if (tenant === 'orgalpha') assert.ok(await page.locator('#operation-manage').isDisabled());
      assert.match(await page.locator('#operation-message').innerText(), /项目未授权调整出价/u);
      await close.click();
    }
    await page.locator('#desk-room [data-room-mode="managed"]').click();
    const dialog = page.locator('#room-goal-dialog[open]');
    await dialog.locator('#room-goal-cost').fill('50');
    await dialog.locator('#room-goal-orders').fill('80');
    const panel = dialog.locator('.growth-options');
    await panel.locator(':scope > summary').click();
    const field = key => panel.locator('[name="growth.' + key + '"]');
    const mode = field('mode'), actions = field('actions'), confirm = field('confirm');
    await mode.selectOption('autonomous');
    assert.deepEqual(await actions.evaluate(node => Array.from(node.options, item => [item.value, item.disabled])),
      [['', false], ['budget', false], ['bid', true], ['both', true]]);
    for (const [key, value] of Object.entries({maxRoomSpendFen: '10000', maxAccountRiskFen: '6000', maxIncreaseFen: '100',
      maxRoomIncreaseFen: '140', maxAccountIncreaseFen: '120', durationMinutes: '30',
      plannedEndAt: new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 16)})) await field(key).fill(value);
    await panel.locator('.growth-accounts summary').click();
    for (const selected of ['autonomous', 'autonomousShadow']) {
      await mode.selectOption(selected);
      assert.equal(await actions.inputValue(), '');
      assert.ok(await confirm.isDisabled());
      await actions.selectOption('budget');
      await confirm.check();
      const text = await panel.innerText();
      assert.match(text, /只加日预算.*扣除已消耗后剩余.*还需扣除在投和在途预算/su);
      assert.doesNotMatch(text, /每次提价最多|出价 · 单次最多/u);
      const account = id => panel.locator('.growth-accounts p').filter({hasText: id}).innerText();
      assert.match(await account(first), /预算 · 单次最多.*100\.00.*7\.5%.*140\.00.*120\.00.*累计上调可用.*120\.00/su);
      assert.match(await account(second), /预算未获分户授权/u);
      assert.doesNotMatch(await dialog.locator('#room-goal-impact').innerText(), /下调出价|下调溢价/u);
    }
    await field('maxRoomIncreaseFen').fill('110');
    assert.ok(!await confirm.isChecked());
    assert.match(await panel.locator('.growth-accounts').innerText(), /累计上调可用.*110\.00/u);
    await layout(dialog);
    await dialog.locator('#room-goal-cancel').click();
    assert.equal(calls.length, count);
  });

  test(tenant + ' 整场增长授权默认关闭，金额、期限、提价与试验逐项确认，切换模式不继承权限', async t => {
    const {page, room, policy} = await open(t, tenant);
    const manage = page.locator('#desk-room [data-room-mode="managed"]');
    await manage.click();
    const dialog = page.locator('#room-goal-dialog[open]');
    const panel = dialog.locator('.growth-options');
    const summary = panel.locator('summary');
    assert.match(await summary.innerText(), /本场增长授权.*关闭/u);
    assert.equal(await panel.locator('input, select').count(), 0);
    await dialog.locator('#room-goal-cost').fill('50.01');
    await dialog.locator('#room-goal-orders').fill('100');
    await summary.click();
    const field = key => panel.locator('[name="growth.' + key + '"]');
    const mode = field('mode'), confirm = field('confirm'), start = dialog.locator('#room-goal-start');
    assert.equal(await mode.inputValue(), '');
    await mode.selectOption('first');
    assert.equal(await field('trial').inputValue(), '');
    assert.ok(await field('allowBid').isHidden());
    assert.ok(await field('allowRate').isDisabled());
    assert.equal(await field('allowEnable').count(), 0);
    assert.ok(await confirm.isDisabled());
    const first = await panel.innerText();
    for (const text of ['一次日预算', '100 元', '授权限额试投', policy.policyVersion.slice(0, 12),
      policy.settingsVersion.slice(0, 12)]) assert.ok(first.includes(text), text);
    for (const [key, value] of Object.entries({maxRoomSpendFen: '10000', maxAccountRiskFen: '6000', maxIncreaseFen: '100.01',
      maxRoomIncreaseFen: '400', maxAccountIncreaseFen: '200', durationMinutes: '30'})) await field(key).fill(value);
    assert.ok(await confirm.isEnabled());
    assert.match(await panel.innerText(), /100\.01.*12\.5%.*300\.00.*200\.00/su);
    for (const value of ['0', '-1', '1.001', '1e3', '70368744177664', '90071992547409.91']) {
      await field('maxIncreaseFen').fill(value);
      assert.equal(await field('maxIncreaseFen').getAttribute('aria-invalid'), 'true');
      assert.ok(await confirm.isDisabled());
    }
    await field('maxIncreaseFen').fill('200.01');
    assert.match(await dialog.locator('#room-goal-message').innerText(), /不能超过/u);
    await field('maxIncreaseFen').fill('100.01');
    for (const value of ['0', '1.5', '121']) {
      await field('durationMinutes').fill(value);
      assert.ok(await confirm.isDisabled());
    }
    await field('durationMinutes').fill('120');
    await field('plannedEndAt').fill('2020-01-01T12:00');
    assert.ok(await confirm.isDisabled());
    await field('plannedEndAt').fill('');
    await field('trial').selectOption('aa');
    await confirm.check();
    assert.match(await panel.innerText(), /A\/A 试验，仅观察/u);
    await field('trial').selectOption('ab');
    assert.ok(!await confirm.isChecked());
    await confirm.check();
    await mode.selectOption('continuous');
    assert.ok(!await confirm.isChecked());
    assert.ok(await field('trial').isHidden());
    assert.ok(!await field('allowBid').isChecked());
    await field('allowBid').check();
    await field('allowRate').check();
    await confirm.check();
    assert.match(await panel.innerText(), /出价与溢价.*1\.25.*5%/su);
    await layout(dialog);
    await dialog.locator('#room-goal-orders').fill('101');
    assert.ok(!await confirm.isChecked());
    await mode.selectOption('manual');
    assert.ok(!await field('allowBid').isChecked());
    assert.ok(!await field('allowRate').isChecked());
    await confirm.check();
    assert.ok(await start.isDisabled());
    assert.match(await dialog.locator('#room-goal-message').innerText(), /GPT/u);
    await mode.selectOption('shadow');
    assert.match(await panel.innerText(), /不执行增长操作、下调或暂停。独立授权的止损仍然有效/u);
    assert.match(await dialog.locator('#room-goal-impact').innerText(), /不提交广告调控/u);
    await mode.selectOption('first');
    assert.equal(await field('trial').inputValue(), '');
    assert.ok(!await confirm.isChecked());
    await mode.selectOption('autonomous');
    await field('plannedEndAt').fill(new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 16));
    assert.equal(await field('actions').inputValue(), '');
    assert.ok(await confirm.isDisabled());
    for (const action of ['budget', 'bid', 'both']) {
      await field('actions').selectOption(action);
      assert.ok(!await confirm.isChecked());
      await confirm.check();
      const caps = await panel.locator('.growth-terms > .growth-caps').last().innerText();
      assert.equal(caps.includes('日预算 · 本场禁止上调'), action === 'bid');
      assert.equal(caps.includes('出价 · 单次最多'), action !== 'budget');
    }
    await dialog.locator('#room-goal-cancel').click();
    await manage.click();
    assert.equal(await panel.locator('input, select').count(), 0);
    assert.match(await summary.innerText(), /关闭/u);
    await dialog.locator('#room-goal-cancel').click();
    await page.locator('#desk-room [data-room-mode="analysis"]').click();
    assert.equal(await panel.count(), 0);
    await dialog.locator('#room-goal-cancel').click();
    const {managedRequest} = await load(tenant, 'managed-policy');
    const at = Date.now();
    const grantFor = growth => managedRequest({action: 'start', roomId: room.roomId, accountIds: room.accountIds,
      model: 'local', targetOrders: 100, targetCostFen: 5001, growth}).growth;
    const growth = grantFor({mode: 'first', trial: 'aa', allowEnable: false, allowRate: false, allowBid: false,
      maxIncreaseFen: 10001, maxAccountIncreaseFen: 20000, maxRoomIncreaseFen: 40000, maxRoomSpendFen: 1000000,
      maxAccountRiskFen: 600000, expiresAt: at + 600000, plannedEndAt: at + 3600000,
      policyVersion: policy.policyVersion, settingsVersion: policy.settingsVersion});
    const {createGrowthAuthorization} = await import('../' + tenant + '/src/' + tenant + '/web/desk.js');
    const {matches, issue} = createGrowthAuthorization({});
    const growthTrial = {phase: 'aa', group: 'control', allowIncrease: false};
    assert.ok(matches({}, {}));
    assert.ok(matches({growth}, {growth, growthTrial}));
    assert.ok(!matches({growth}, {growth}));
    assert.ok(!matches({growth}, {growth, growthTrial: {...growthTrial, allowIncrease: true}}));
    assert.ok(!matches({growth}, {}));
    assert.ok(!matches({}, {growth}));
    assert.ok(!matches({growth}, {growth: {...growth, maxIncreaseFen: 10002}, growthTrial}));
    assert.equal(issue(growth, room, policy, at), '');
    assert.match(issue(growth, room, policy, growth.expiresAt), /到期/u);
    assert.match(issue(growth, room, {...policy, settingsVersion: digest('changed')}, at), /设置已变化/u);
    const recordText = (authorization, trial) => page.evaluate(async ({roomId, accountIds, growth, growthTrial}) => {
      const {sessionRecord} = await import('/app.js');
      const record = sessionRecord({roomId, accountIds, runId: '1', state: 'stopped', actions: 0,
        expiresAt: null, nextAt: null, message: '', growth, growthTrial}, false);
      const section = record.querySelector('.growth-record');
      if (section.querySelector('input,select,button')) throw new Error('授权记录须为只读');
      return section.textContent;
    }, {roomId: room.roomId, accountIds: room.accountIds, growth: grantFor(authorization), growthTrial: trial});
    assert.match(await recordText(growth, growthTrial), /首次放量.*已停止.*100\.01.*计划下播.*A\/A 试验.*仅观察/su);
    for (const mode of ['continuous', 'shadow']) {
      const autonomous = {...growth, mode, autonomous: true};
      delete autonomous.trial;
      const text = await recordText({...autonomous, allowBid: true, allowBudget: false});
      assert.match(text, mode === 'shadow' ? /仅模拟提价，不加预算/u : /只提价，不加预算.*仍可按授权降险/u);
      assert.doesNotMatch(text, /上调日预算|增加日预算/u);
      const onlyBudget = await recordText(autonomous);
      assert.match(onlyBudget, mode === 'shadow' ? /只加日预算。不模拟提价/u : /只加日预算。未授权自动上调出价/u);
      const both = await recordText({...autonomous, allowBid: true});
      assert.match(both, mode === 'shadow' ? /加日预算和提价。包含模拟提价/u : /加日预算和提价。已另行授权自动上调出价/u);
    }
  });
}
