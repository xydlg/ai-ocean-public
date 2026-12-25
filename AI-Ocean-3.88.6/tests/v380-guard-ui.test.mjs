import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {bindEvidence} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {openGuard} from './v380-guard-safety-fixture.mjs';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const button = (root, name) => root.getByRole('button', {name, exact: true});
const field = (root, name) => root.locator('input[name="' + name + '"]');
const select = (root, name) => root.getByRole('combobox', {name, exact: true});
const hash = text => createHash('sha256').update(text).digest('hex');

async function publish(load, tenant, directory, config) {
  const {loadProject, projectFilename, releaseVersion, versionDirectory} = await load('project-policy');
  const {collectionAccountIds, stopLossAccountIds} = config;
  const policy = {tenant, collectionAccountIds, controlAccountIds: collectionAccountIds, collectionPaused: false,
    maxBudgetFen: 0, maxBidFen: 0, actions: ['enable', 'disable'], stopLossAccountIds,
    coldTrial: {accountIds: stopLossAccountIds, maxBudgetFen: 8000, maxDurationMinutes: 6}};
  const publication = {actor: 'admin', publishedAt: Date.now(), previousPolicyVersion: null,
    previewDigest: hash(JSON.stringify(policy))};
  const policyVersion = releaseVersion(policy, config, publication);
  const file = join(directory, projectFilename);
  const release = versionDirectory(file, policyVersion);
  await mkdir(release, {recursive: true, mode: 0o700});
  for (const [path, data] of [[file, {...policy, policyVersion}], [join(release, 'publication.json'), publication],
    [join(release, 'config.json'), config]]) await writeFile(path, JSON.stringify(data), {mode: 0o400});
  return loadProject(file).projectPolicy;
}

async function environment(t, tenant) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {startCenter} = await load('server');
  const {startClient} = await load('client');
  const {callCenter} = await load('client-center');
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {directoryAuthority} = await load('project-reads');
  const createCore = (await load('ocean-core'))[tenant === 'orgbravo' ? 'createOrgbravoCore' : 'createOrgalphaCore'];
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'guard-ui-'));
  const ids = demoAccounts.map(row => row.accountId);
  const accountId = ids[1], roomId = demoAccounts[1].host.roomId;
  const tokens = {admin: randomUUID(), operator: randomUUID(), viewer: randomUUID()};
  const devices = Object.entries(tokens).map(([id, token]) => ({id, tokenHash: hash(token), accountIds: ids,
    expiresAt: Date.now() + 86_400_000, controlAccountIds: id === 'operator' ? ids : []}));
  const config = {directory: join(directory, 'center'), devices, port: 4328, collectionAccountIds: ids,
    adminDeviceIds: ['admin'], stopLossAccountIds: [accountId]};
  const clients = [], failures = [];
  let source, center, browser;
  t.after(async () => {
    await browser?.close();
    for (const client of clients) await client.close();
    await center?.close();
    await source?.close();
    await rm(directory, {recursive: true, force: true});
    assert.deepEqual(failures, []);
  });
  const now = Date.now;
  source = await startDemoSources({now, openedAt: now() - 20_000, standalone: true});
  const projectPolicy = await publish(load, tenant, directory, config);
  const gateway = createCore({projectPolicy, socketPath: join(directory, 'isolated.sock')});
  const {actions, maxBudgetFen, maxBidFen, controlAccountIds} = projectPolicy;
  const auth = {revision: tenant, expiresAt: Date.now() + 60_000};
  const status = {ready: true, actions, controlAccountIds, maxBudgetFen, maxBidFen};
  const {canWrite} = directoryAuthority({...auth, data: await source.ocean.directory()}, {...auth, data: status},
    projectPolicy, performance.now() + 60_000);
  center = await startCenter({...config, now, projectPolicy, port: 0, ocean: source.ocean, intervalMs: 3_600_000,
    anchorLabels: demoAnchorLabels, requireManagedPolicy: true, write: gateway.write, reconciliation: gateway.reconciliation,
    canWrite, ...(tenant === 'orgbravo' ? {orders: source.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
  await center.center.tick();
  const command = (domain, request) => callCenter({url: center.url, token: tokens.admin}, '/api/control',
    {action: 'workspace', domain, request}, AbortSignal.timeout(5000));
  if (tenant === 'orgalpha') await command('orderSettings', {action: 'save', mode: 'ad', targetCostFen: 2200, targetCount: 24});
  await command('team', {action: 'save', version: 0, deviceId: 'operator', name: '验收投手', expiresAt: null,
    viewIds: ids, controlIds: ids, managedIds: ids});
  center.center.watch('operator', ids, ids);
  await center.center.tick();
  const store = createCenterStore(center.db);
  const account = store.accounts().find(row => row.accountId === accountId);
  const detail = store.detail(accountId);
  const [project] = detail.standard, [unit] = detail.marketing;
  Object.assign(project, {budgetMode: 'BUDGET_MODE_DAY', budgetFen: 12000});
  Object.assign(unit, {enabled: false, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 5678});
  detail.marketing.push({...unit, id: '91011', budgetMode: 'BUDGET_MODE_INFINITE', budgetFen: null},
    {...unit, id: '91012', projectId: '91013', parentEnabled: false}, {...unit, id: '91014', budgetFen: 8001},
    {...unit, id: '91015', status: 'PROMOTION_STATUS_DELETED'});
  updateAccount(store, account, 'detail', detail, now(), account.data.detail.day);
  store.save(account, 0);
  const linked = store.accounts().find(row => row.accountId === ids[0]);
  const inventory = store.detail(linked.accountId);
  for (const ad of [...inventory.standard, ...inventory.marketing]) {
    ad.budgetMode = 'BUDGET_MODE_DAY';
    if (ad.awemeId === project.awemeId) ad.budgetFen = 3500;
  }
  updateAccount(store, linked, 'detail', inventory, now(), linked.data.detail.day);
  store.save(linked, 0);
  browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  async function open(role) {
    const client = await startClient({directory: join(directory, role), now, port: 0, centerUrl: center.url, token: tokens[role]});
    clients.push(client);
    const context = await browser.newContext({viewport: {width: 1280, height: 850}, timezoneId: 'Pacific/Honolulu', serviceWorkers: 'block'});
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const writes = [];
    page.on('pageerror', error => failures.push(error.message));
    page.on('request', request => {
      if (!request.url().startsWith(client.url + '/')) failures.push('出现非本机请求');
      if (request.url() !== client.url + '/api/workspace') return;
      const body = request.postDataJSON();
      if (body.domain === 'safety' && body.request.action !== 'list') writes.push(body.request);
    });
    await page.goto(client.url);
    await page.locator('#workspace-nav [data-page="duty"]:enabled').waitFor();
    if (role === 'operator') {
      await page.locator('#room-grid').getByRole('button', {name: /春禾/u}).click();
      await page.locator('#tab-marketing').click();
      await page.locator('#detail-account').selectOption(accountId);
      await page.locator('#detail-spend-toggle[aria-expanded="false"]').click();
      await page.locator('#detail-data').getByText(unit.id, {exact: true}).waitFor();
    }
    await page.locator('#workspace-nav [data-page="duty"]').click();
    await page.locator('#workspace-subnav [data-page="safety"]').click();
    const panel = page.locator('#workspace-content .safety');
    await panel.getByText('当前告警', {exact: true}).waitFor();
    return {page, panel, writes};
  }
  return {open, accountId, roomId, other: ids[0], project, unit, db: center.db, command,
    requestDetail: id => store.request(id, flags.verifiedDetail)};
}

async function checkLayout(panel) {
  const issues = await panel.evaluate(root => [root, ...root.querySelectorAll('button,dl,dd,input,select,label,article,section')]
    .filter(node => node.getBoundingClientRect().width && node.scrollWidth > node.clientWidth + 1)
    .map(node => [node.tagName, node.className, node.scrollWidth - node.clientWidth]));
  assert.deepEqual(issues, []);
}

async function confirm(panel, name) {
  const yes = button(panel, '确认' + name);
  assert.ok(await yes.isDisabled());
  await panel.getByRole('checkbox').check();
  await yes.evaluate(node => { node.click(); node.click(); });
  const ready = panel.getByText('当前告警', {exact: true});
  await ready.or(panel.locator('.safety-result[data-tone="bad"]')).waitFor();
  assert.ok(await ready.isVisible(), await panel.innerText());
}

async function configure(panel, accountLimitFen) {
  await button(panel, '设置风险上限').click();
  assert.match(await panel.innerText(), /首次采样不追溯.*持平.*2 分钟.*累计消耗单独判断/su);
  const fields = {roomLimitFen: '300', accountLimitFen, noOrderSpendFen: '250', maxCostFen: '25',
    noOrderMinutes: '20', durationMinutes: '15'};
  for (const [key, value] of Object.entries(fields)) await field(panel, key).fill(value);
  await button(panel, '核对提交内容').click();
  await confirm(panel, '设置风险上限');
}

async function mountGuard(guard, page, bridge) {
  const {permissions} = await guard.list();
  const snapshot = () => guard.snapshot(permissions.operatorId, permissions.accountIds);
  const writes = [];
  await page.exposeFunction(bridge, (domain, request) => {
    assert.equal(domain, 'safety');
    if (request.action !== 'list') writes.push(request);
    return guard.funds(request);
  });
  const editor = await page.evaluateHandle(async ({state, bridge, admin}) => {
    const {mount} = await import('/safety.js');
    const host = document.createElement('dialog');
    document.body.append(host);
    host.showModal();
    let at = state.asOf;
    const destroy = mount(host, {page: 'safety', signal: new AbortController().signal, state, overview: {admin}, now: () => at,
      async request(domain, body) {
        const data = await window[bridge](domain, body);
        at = data.asOf;
        return data;
      }});
    return {host, destroy, state};
  }, {state: snapshot(), bridge, admin: !!permissions.adminAccountIds?.length});
  const panel = page.locator('dialog[open] .safety');
  return {panel, editor, writes, snapshot};
}

async function verifyExpiredStop(t, tenant, page) {
  const guard = await openGuard(t, tenant);
  await guard.funds(guard.configure);
  await assert.rejects(guard.funds({...guard.grant, durationMinutes: 1}), {status: 400});
  await guard.funds({...guard.grant, durationMinutes: 2});
  guard.report({spendFen: guard.grant.limitFen, advanceMs: 1000});
  guard.safety.tick();
  guard.advance(119_000);
  await guard.safety.idle();
  assert.equal((await guard.list()).grants[0].status, 'skipped');
  const {panel, editor, writes} = await mountGuard(guard, page, 'expiredStopRequest');
  await panel.getByText('未确认暂停', {exact: true}).waitFor();
  assert.match(await panel.innerText(), /只停止后续写入.*请人工核查开关/su);
  assert.doesNotMatch(await panel.innerText(), /原值未变|中心已独立回读确认这一对象暂停/u);
  assert.deepEqual(writes, []);
  assert.deepEqual(guard.writes(), []);
  assert.equal(guard.read().standard[0].enabled, true);
  await editor.evaluate(({host, destroy}) => { destroy(); host.remove(); });
}

async function verifyWarning(t, tenant, page) {
  const guard = await openGuard(t, tenant);
  await guard.funds(guard.configure);
  await guard.funds({...guard.grant, durationMinutes: 2});
  guard.report({advanceMs: 55_000});
  guard.safety.tick();
  const {panel, editor, writes} = await mountGuard(guard, page, 'stopDeadlineRequest');
  await panel.getByText('即将到达最晚触发时间', {exact: true}).waitFor();
  assert.match(await panel.innerText(), /剩余时间可能不足.*广告可能继续消耗/u);
  guard.report({advanceMs: 30_001});
  guard.safety.tick();
  await button(panel, '刷新安全状态').click();
  await panel.getByText('已过最晚触发时间', {exact: true}).waitFor();
  assert.match(await panel.innerText(), /不能再触发新的自动暂停.*广告可能继续消耗/u);
  assert.equal((await guard.list()).grants[0].status, 'armed');
  assert.deepEqual(guard.writes(), []);
  assert.deepEqual(writes, []);
  await checkLayout(panel);
  await editor.evaluate(({host, destroy}) => { destroy(); host.remove(); });
}

async function verifyStopLoss(t, tenant, page) {
  const guard = await openGuard(t, tenant, {trial: false, deliveryMs: 231});
  await guard.funds(guard.configure);
  const {panel, editor, writes} = await mountGuard(guard, page, 'stopLossRequest');
  await button(panel, '授权止损').click();
  await select(panel, '止损对象').selectOption('standard/' + guard.grant.id);
  await field(panel, 'limitFen').fill('10');
  await field(panel, 'leadFen').fill('2');
  await field(panel, 'durationMinutes').fill('1');
  await button(panel, '核对提交内容').click();
  assert.match(await panel.getByRole('alert').innerText(), /至少需要 2 分钟/u);
  assert.equal(await button(panel, '确认授权止损').count(), 0);
  await field(panel, 'durationMinutes').fill('5');
  await button(panel, '核对提交内容').click();
  assert.match(await panel.innerText(), /预计完整核验窗口截止.*预计最晚可触发时间.*预计授权失效时间/su);
  await confirm(panel, '授权止损');
  await panel.getByText('已授权，等待触发', {exact: true}).waitFor();
  assert.match(await panel.innerText(), /完整核验窗口截止.*最晚可触发时间.*授权失效时间/su);
  guard.report({spendFen: 799});
  guard.safety.patrol();
  await guard.safety.idle();
  assert.equal(guard.writes().length, 0);
  guard.report({spendFen: 800});
  guard.safety.patrol();
  await panel.getByText('中心已独立回读确认这一对象暂停。', {exact: true}).waitFor({timeout: 24000});
  assert.deepEqual(writes, [{...guard.grant, leadFen: 200}]);
  assert.deepEqual(guard.writes().map(row => row.command.enabled), [false]);
  const [result] = (await guard.list()).grants;
  assert.equal(result.status, 'verified');
  assert.equal(result.observedAt, guard.now());
  assert.ok(await panel.getByText(result.requestId, {exact: true}).isVisible());
  assert.ok(await panel.getByText('回读时间', {exact: true}).isVisible());
  assert.ok(await button(panel, '撤回止损').isHidden());
  await editor.evaluate(({host, destroy}) => { destroy(); host.remove(); });
}

async function verifyNoOrderTimes(t, tenant, page) {
  const guard = await openGuard(t, tenant, {orders: 0, spendFen: 0});
  await guard.funds(guard.configure);
  for (const spendFen of [100, 110, 110, 125]) {
    guard.report({advanceMs: 60_000, orders: 1, spendFen});
    guard.safety.tick();
  }
  const {panel, editor, writes} = await mountGuard(guard, page, 'noOrderRequest');
  const conversion = tenant === 'orgbravo' ? '实单' : '广告归因付费';
  const reading = name => panel.getByText(name, {exact: true}).locator('..').locator('dd').innerText();
  assert.equal(await reading('距上次确认新增' + conversion), '3 分 0 秒');
  assert.equal(await reading('未新增' + conversion + '的连续消耗时长'), '1 分 0 秒');
  assert.equal(await reading('未新增' + conversion + '的累计消耗'), '¥0.25');
  await checkLayout(panel);
  guard.report({advanceMs: 60_000, orders: 2});
  guard.safety.tick();
  await button(panel, '刷新安全状态').click();
  await panel.getByText('未计时', {exact: true}).waitFor();
  assert.equal(await reading('距上次确认新增' + conversion), '0 分 0 秒');
  assert.equal(await reading('未新增' + conversion + '的累计消耗'), '¥0.00');
  assert.deepEqual(writes, []);
  await editor.evaluate(({host, destroy}) => { destroy(); host.remove(); });
}

async function verifyReadback(t, tenant, page, firstOrder) {
  const guard = await openGuard(t, tenant, {enabled: false, orders: 0, spendFen: 0});
  await guard.funds(guard.configure);
  const original = guard.read();
  if (!firstOrder) {
    const [ad] = original.standard;
    guard.set({...original, standard: [ad, {...ad, id: '482', projectId: '482', awemeId: 'other_380', enabled: true}]});
    guard.report({liveAwemes: [ad.awemeId]});
  }
  const {panel, editor, writes, snapshot} = await mountGuard(guard, page, firstOrder ? 'firstOrderRequest' : 'manualStopRequest');
  if (!firstOrder) {
    assert.equal(snapshot().accounts[0].budgetCoverage, 'incomplete');
    await panel.getByText(/未覆盖本户全部在投广告，暂不可授权/u).waitFor();
    assert.ok(await button(panel, '授权单条试投').isHidden());
    assert.deepEqual(writes, []);
    guard.set(original);
    guard.report();
    assert.equal(snapshot().accounts[0].budgetCoverage, 'confirmed');
    await editor.evaluate(({state}, next) => { Object.assign(state, next); }, snapshot());
    await button(panel, '刷新安全状态').click();
  }
  await button(panel, '授权单条试投').click();
  await select(panel, '试投对象').selectOption('standard/' + guard.grant.id);
  await field(panel, 'limitFen').fill('500');
  await field(panel, 'durationMinutes').fill('2');
  await button(panel, '核对提交内容').click();
  await confirm(panel, '授权单条试投');
  await panel.getByText('试投中', {exact: true}).waitFor();
  const [active] = (await guard.list()).trials;
  assert.equal(active.enabled, true);
  const expected = [{...guard.grant, action: 'trial', durationMinutes: 2, limitFen: 50000, enabled: true}];
  if (firstOrder) {
    guard.report({advanceMs: 1000, spendFen: 100, orders: 1});
    guard.safety.tick();
  } else {
    const stop = button(panel, '终止试投并暂停');
    await stop.click();
    assert.match(await panel.innerText(), /授权到期或撤销后停止写入/u);
    assert.ok(await button(panel, '确认终止试投并暂停').isDisabled());
    await button(panel, '取消操作').click();
    assert.equal(writes.length, 1);
    assert.equal(guard.writes().length, 1);
    await stop.click();
    await confirm(panel, '终止试投并暂停');
    expected.push({action: 'stopTrial', trialId: active.trialId});
  }
  await panel.getByText('已回读确认暂停', {exact: true}).waitFor({timeout: 24000});
  if (firstOrder) assert.match(await panel.innerText(), tenant === 'orgbravo' ? /已出单.*不自动加量/u : /已有归因付费.*不自动加量/u);
  const [stopped] = (await guard.list()).trials;
  assert.equal(stopped.enabled, false);
  assert.deepEqual(writes, expected);
  assert.equal(guard.read().standard[0].budgetFen, guard.grant.budgetFen);
  assert.deepEqual(guard.writes().map(row => row.command.enabled), [true, false]);
  for (const id of [active.trialId, active.requestId, stopped.pauseRequestId]) {
    assert.ok(await panel.getByText(id, {exact: true}).isVisible());
  }
  assert.ok(await button(panel, '授权单条试投').isHidden());
  assert.ok(await button(panel, '终止试投并暂停').isHidden());
  await editor.evaluate(({host, destroy}) => { destroy(); host.remove(); });
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 管理员核销须先核查原号、填写平台最终结果和依据，重复确认只结案一次', async t => {
    const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
    const {operationsStore, approvedReceipt, ticket} = await load('operations-receipts');
    const {operationPlan, writeInput} = await load('operations-evidence');
    const guard = await openGuard(t, tenant);
    const {ledger, rights, snapshot} = guard;
    const {accountId, roomId, edition, id} = guard.grant;
    const requestId = '900719925474099301', at = guard.now();
    const store = operationsStore(guard.db);
    const plan = operationPlan(snapshot('desk', [accountId]), {accountId, roomId, edition, id, enabled: false}, 'manual', at);
    plan.policyVersion = guard.projectPolicy.policyVersion;
    store.reserve(requestId, 'desk', store.owner, plan, at, at + 60_000);
    assert.ok(store.claim(requestId, store.owner, at));
    assert.ok(store.send(requestId, store.owner, 0, at, at + 10_000));
    const receipt = approvedReceipt(store.get(requestId), null);
    const {signal, ...command} = writeInput(plan, 'project', t.signal);
    const record = {...receipt, command: bindEvidence(command, receipt.evidence), now: at};
    assert.ok(ledger.reserve(record).fresh);
    ledger.markSending(record);
    ledger.settle({...record, state: 'uncertain', receipt: {unconfirmed: true}});
    guard.advance(30_001);
    assert.equal((await guard.list()).pending[0].canInspect, false);
    rights.get('desk').adminAccountIds = [accountId];
    const env = await environment(t, tenant);
    const {page} = await env.open('admin');
    const {panel, editor, writes} = await mountGuard(guard, page, 'reviewOriginal');
    await button(panel, '独立核查').click();
    await confirm(panel, '独立核查');
    await button(panel, '按平台记录核销').click();
    assert.match(await panel.innerText(), /保留额度占用.*不会重发/u);
    assert.ok(await panel.locator('.safety-editor').getByText(requestId, {exact: true}).isVisible());
    await field(panel, 'officialRecord').fill(requestId);
    await button(panel, '核对提交内容').click();
    assert.match(await panel.innerText(), /不可填写中心请求号/u);
    await field(panel, 'officialRecord').fill('local-case-380');
    await button(panel, '核对提交内容').click();
    assert.match(await panel.innerText(), /请选择平台记录确认的最终结果/u);
    await panel.locator('select[name=disposition]').selectOption('notExecuted');
    await field(panel, 'reason').fill('平台工单已核实该操作未执行');
    await button(panel, '核对提交内容').click();
    assert.match(await panel.locator('.safety-review').innerText(), /local-case-380.*平台确认未执行/su);
    await confirm(panel, '结案');
    assert.deepEqual(writes.map(row => row.action), ['inspect', 'resolve']);
    assert.ok(writes.every(row => row.requestId === requestId));
    const closed = await guard.list();
    assert.deepEqual(closed.pending, []);
    assert.equal(closed.audit.find(row => row.action === 'resolve').officialRecord, 'local-case-380');
    assert.equal(ledger.receipt(receipt).state, 'resolved');
    assert.equal(ticket(store.get(requestId)).attribution, 'manual');
    assert.equal(guard.read().standard[0].enabled, true);
    assert.equal(ledger.reserve(record).fresh, false);
    await editor.evaluate(({host, destroy}) => { destroy(); host.remove(); });
  });

  test(tenant + ' 正式预备前核对原独立授权，取消后保留，紧停换批后旧解除确认冲突', async t => {
    const {open, accountId, roomId, project, db, command} = await environment(t, tenant);
    const desk = await open('operator');
    await select(desk.panel, '关联广告户').selectOption(accountId);
    await configure(desk.panel, '250');
    await button(desk.panel, '授权止损').click();
    await select(desk.panel, '止损对象').selectOption('standard/' + project.id);
    await field(desk.panel, 'limitFen').fill('10');
    await field(desk.panel, 'durationMinutes').fill('6');
    await button(desk.panel, '核对提交内容').click();
    await confirm(desk.panel, '授权止损');
    const {page} = desk;
    await page.locator('#workspace-nav [data-page="live"]').click();
    await page.locator('#tab-standard').click();
    await page.locator('#detail-account').selectOption(accountId);
    await page.locator('#detail-spend-toggle[aria-expanded="false"]').click();
    const projectRow = page.locator('#detail-data tr').filter({hasText: project.id});
    await projectRow.getByText(project.id, {exact: true}).first().waitFor();
    const actions = projectRow.locator('[aria-label^="正式启停"]');
    assert.ok(await actions.count(), await page.locator('#detail-panel').innerText());
    await actions.first().click();
    await page.locator('#operation-pause').check();
    const impact = await page.locator('#operation-impact').innerText();
    assert.ok(impact.includes(roomId) && impact.includes(project.id), impact);
    assert.match(impact, /取消或超时均保留止损.*正式提交后原止损将撤销.*广告仍可消耗/u);
    const grant = db.prepare('SELECT * FROM td_safety_grant WHERE accountId=?').get(accountId);
    assert.equal(grant.status, 'armed');
    await page.locator('#operation-prepare').click();
    await page.locator('#operation-cancel').click();
    await page.locator('#operation-receipt').getByText('已取消', {exact: true}).waitFor();
    await page.locator('[data-close="operation-dialog"]').first().click();
    assert.deepEqual(db.prepare('SELECT * FROM td_safety_grant WHERE accountId=?').get(accountId), grant);
    const stop = reason => command('safety', {action: 'emergency', reason});
    const block = () => db.prepare('SELECT * FROM td_safety_block JOIN td_safety_block_version USING(accountId) WHERE accountId=?')
      .get(accountId);
    await stop('首次紧停');
    const first = block();
    const {panel, writes} = await open('admin');
    const alert = panel.locator('.safety-alert').filter({hasText: accountId});
    const preview = async event => {
      await button(alert, '解除接管').click();
      await field(panel, 'reason').fill('已核对紧停记录');
      await button(panel, '核对提交内容').click();
      const text = await panel.innerText();
      assert.ok(text.includes(event.eventId) && text.includes(event.batchId), text);
    };
    await preview(first);
    await stop('再次紧停');
    const second = block();
    assert.notEqual(first.eventId, second.eventId);
    assert.equal(second.version, first.version + 1);
    await panel.getByRole('checkbox').check();
    await button(panel, '确认解除接管').click();
    await panel.getByText(/接管记录已变化/u).waitFor();
    assert.deepEqual(block(), second);
    await button(panel, '刷新安全状态').click();
    await preview(second);
    await confirm(panel, '解除接管');
    assert.equal(block(), undefined);
    assert.deepEqual(writes, [first, second].map(({eventId, version}) => ({action: 'resume', accountId, roomId,
      reason: '已核对紧停记录', eventId, version})));
    assert.equal(db.prepare('SELECT count(*) n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n, 0);
    await page.bringToFront();
    await page.setViewportSize({width: 320, height: 760});
    await verifyWarning(t, tenant, page);
  });

  test(tenant + ' 风险页分别显示距上次转化的时间、连续消耗时长和金额，补回转化后清零', async t => {
    const {open} = await environment(t, tenant);
    const {page} = await open('operator');
    await page.setViewportSize({width: 320, height: 760});
    await verifyNoOrderTimes(t, tenant, page);
  });

  test(tenant + ' 在本机工作台按户独立授权止损和试投，写前回读不一致时停止', async t => {
    const {open, accountId, roomId, other, project, unit, db} = await environment(t, tenant);
    const {page, panel, writes} = await open('operator');
    const review = button(panel, '核对提交内容');
    const grant = button(panel, '授权止损');
    const trial = button(panel, '授权单条试投');
    assert.ok(await trial.isHidden() && await grant.isHidden());
    assert.deepEqual(writes, []);
    assert.match(await panel.innerText(), /冻结增长.*停止托管.*平台暂停/su);
    await select(panel, '关联广告户').selectOption(other);
    await configure(panel, '250');
    assert.ok(await trial.isHidden() && await grant.isHidden());
    await select(panel, '关联广告户').selectOption(accountId);
    await configure(panel, '119.99');
    assert.match(await panel.innerText(), /本场本户已开启广告剩余预算.*¥120\.00.*已开启广告可能超过剩余额度/su);
    assert.ok(await trial.isHidden());
    await grant.click();
    assert.match(await panel.innerText(), /另行授权本场托管增长.*回读核实.*原对象、触发金额和期限.*人工更改后停止自动保护/su);
    const target = select(panel, '止损对象');
    assert.deepEqual(await target.locator('option').evaluateAll(nodes => nodes.map(node => node.value)), ['', 'standard/' + project.id]);
    assert.equal(await target.inputValue(), '');
    await target.selectOption('standard/' + project.id);
    await field(panel, 'limitFen').fill('10.15');
    await field(panel, 'durationMinutes').fill('6');
    const lead = field(panel, 'leadFen');
    for (const invalid of ['10.15', '10.16', '0.001', '-1', '1e2']) {
      await lead.fill(invalid);
      await review.click();
      assert.ok(await panel.getByRole('alert').isVisible());
      assert.ok(await button(panel, '确认授权止损').isHidden());
    }
    await lead.fill('1.11');
    await review.click();
    assert.match(await panel.innerText(), /仅暂停.*暂停提前量.*¥1\.11.*实际触发金额.*¥9\.04/su);
    await panel.getByRole('checkbox').check();
    await lead.fill('1.21');
    assert.ok(await button(panel, '确认授权止损').isHidden());
    await review.click();
    await confirm(panel, '授权止损');
    assert.deepEqual(writes.at(-1), {action: 'grant', accountId, roomId, edition: 'standard', id: project.id,
      projectId: project.id, budgetFen: 12000, limitFen: 1015, leadFen: 121, durationMinutes: 6, enabled: false});
    assert.equal(writes.length, 3);
    assert.match(await panel.innerText(), /已授权，等待触发.*¥8\.94/su);
    assert.ok(await trial.isHidden() && await grant.isHidden());
    await button(panel, '刷新安全状态').click();
    await button(panel, '撤回止损').click();
    await confirm(panel, '撤回止损');
    const row = db.prepare('SELECT grantId,status FROM td_safety_grant').get();
    assert.deepEqual(writes.at(-1), {action: 'revoke', grantId: row.grantId});
    assert.equal(row.status, 'revoked');
    assert.match(await panel.innerText(), /已撤回.*只停止后续写入.*请人工核查开关/su);
    await configure(panel, '250');
    await trial.click();
    const ad = select(panel, '试投对象');
    assert.deepEqual(await ad.locator('option').evaluateAll(nodes => nodes.map(node => node.value)), ['', 'marketing/' + unit.id]);
    assert.equal(await ad.inputValue(), '');
    const amount = field(panel, 'limitFen'), duration = field(panel, 'durationMinutes');
    assert.equal(await amount.inputValue(), '');
    assert.equal(await duration.inputValue(), '');
    await ad.selectOption('marketing/' + unit.id);
    for (const [value, minutes] of [['56.77', '3'], ['80.01', '3'], ['50.123', '3'], ['80', '1'], ['80', '7']]) {
      await amount.fill(value);
      await duration.fill(minutes);
      await review.click();
      assert.ok(await panel.getByRole('alert').isVisible());
      assert.ok(await button(panel, '确认授权单条试投').isHidden());
    }
    await amount.fill('79.99');
    await duration.fill('5');
    await review.click();
    assert.equal(writes.length, 5);
    assert.match(await panel.innerText(), /不自动加量.*75 秒.*撤权或到期.*¥56\.78.*¥79\.99/su);
    await checkLayout(panel);
    for (const width of [768, 390, 320]) {
      await page.setViewportSize({width, height: 760});
      await checkLayout(panel);
    }
    await confirm(panel, '授权单条试投');
    assert.deepEqual(writes.at(-1), {action: 'trial', accountId, roomId, edition: 'marketing', id: unit.id,
      projectId: unit.projectId, budgetFen: 5678, limitFen: 7999, durationMinutes: 5, enabled: true});
    assert.equal(writes.length, 6);
    const trialRow = db.prepare('SELECT * FROM td_cold_trial').get();
    assert.deepEqual(JSON.parse(trialRow.sample).commitments, {roomHeldFen: 24_678, accountHeldFen: 17_678});
    assert.equal(trialRow.expiresAt - trialRow.stopAt, 75000);
    await panel.getByText('需人工接管', {exact: true}).waitFor();
    assert.match(await panel.innerText(), /暂停尚未核实/u);
    assert.doesNotMatch(await panel.innerText(), /已回读确认暂停/u);
    assert.ok(await button(panel, '终止试投并暂停').isHidden());
    assert.equal(db.prepare('SELECT count(*) n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n, 0);
    assert.equal(writes.length, 6);
    await checkLayout(panel);
    await verifyExpiredStop(t, tenant, page);
    await verifyStopLoss(t, tenant, page);
    await verifyReadback(t, tenant, page, false);
    await verifyReadback(t, tenant, page, true);
    const viewer = await open('viewer');
    assert.deepEqual(await viewer.panel.getByRole('button').allTextContents(), ['刷新安全状态']);
    assert.doesNotMatch(await viewer.panel.innerText(), new RegExp(trialRow.trialId));
  });
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 风险页在选择器聚焦、记录展开时按期重试，跨过止损触发截止仍保留焦点', async t => {
    const {open} = await environment(t, tenant);
    const {page} = await open('admin');
    const guard = await openGuard(t, tenant);
    const rights = guard.rights.get('desk');
    rights.adminAccountIds = [...rights.accountIds];
    await guard.funds(guard.configure);
    await guard.funds({...guard.grant, durationMinutes: 2});
    guard.report({advanceMs: 83_000});
    guard.safety.tick();
    const {panel, editor, writes} = await mountGuard(guard, page, 'focusedGuardRequest');
    await panel.getByText('即将到达最晚触发时间', {exact: true}).waitFor();
    const activity = panel.locator('details.safety-log');
    await activity.locator('summary').click();
    const picker = select(panel, '关联广告户');
    await picker.focus();
    const selected = await picker.inputValue();
    const stamp = panel.getByText(/数据时间 .*最近成功/u);
    const previous = await stamp.innerText();
    guard.rights.delete('desk');
    try {
      await panel.getByText(/安全状态读取失败，正在自动重试/u).waitFor();
      assert.equal(await stamp.innerText(), previous);
      assert.equal(await picker.evaluate(node => document.activeElement === node), true);
    } finally {
      guard.rights.set('desk', rights);
    }
    guard.report({advanceMs: 2_001});
    guard.safety.tick();
    await panel.getByText('已过最晚触发时间', {exact: true}).waitFor();
    assert.notEqual(await stamp.innerText(), previous);
    assert.equal(await picker.inputValue(), selected);
    assert.equal(await picker.evaluate(node => document.activeElement === node), true);
    assert.equal(await activity.evaluate(node => node.open), true);
    assert.deepEqual(writes, []);
    assert.deepEqual(guard.writes(), []);
    await editor.evaluate(({host, destroy}) => { destroy(); host.remove(); });
  });
}

async function networkDelay(page) {
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('Network.enable');
  const set = latency => devtools.send('Network.emulateNetworkConditions',
    {offline: false, latency, downloadThroughput: -1, uploadThroughput: -1});
  await set(1300);
  return async () => { await set(0); await devtools.detach(); };
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 正式提交后关窗仍有全局回执，重载可按原请求核实且不会再次提交', async t => {
    const {open, accountId, project, db} = await environment(t, tenant);
    const {page} = await open('operator');
    const commands = [];
    page.on('request', request => {
      if (request.url().endsWith('/api/operation')) commands.push(request.postDataJSON());
    });
    await page.locator('#workspace-nav [data-page="live"]').click();
    await page.locator('#tab-standard').click();
    await page.locator('#detail-account').selectOption(accountId);
    const toggle = page.locator('#detail-spend-toggle[aria-expanded="false"]');
    if (await toggle.isVisible()) await toggle.click();
    const row = page.locator('#detail-data tr').filter({hasText: project.id});
    await row.locator('[aria-label^="正式启停"]').first().click();
    await page.locator('#operation-pause').check();
    await page.locator('#operation-prepare').click();
    await page.locator('#confirm-impact').check();
    const resume = await networkDelay(page);
    const posting = page.waitForRequest(request => request.url().endsWith('/api/operation') &&
      request.postDataJSON().action === 'confirm');
    await page.locator('#operation-confirm').click();
    const {requestId} = (await posting).postDataJSON();
    if (tenant === 'orgbravo') await page.keyboard.press('Escape');
    else await page.locator('[data-close="operation-dialog"]').first().click();
    const inbox = page.locator('#submission-inbox');
    await inbox.getByText('正在提交', {exact: true}).waitFor();
    assert.ok((await inbox.innerText()).includes(requestId));
    await row.locator('[aria-label^="正式启停"]').first().click();
    await page.locator('#history-dialog[open]').waitFor();
    await page.keyboard.press('Escape');
    await inbox.getByText('正在提交', {exact: true}).waitFor({state: 'hidden'});
    await resume();
    await page.reload();
    await inbox.getByText(new RegExp(requestId, 'u')).waitFor();
    const review = button(inbox, '按原请求只读复核');
    if (await review.isVisible()) {
      await review.click();
      await page.waitForFunction(() => !document.querySelector('#submission-list button:disabled'));
      assert.equal(commands.findLast(body => body.action === 'review')?.requestId, requestId);
    }
    const stored = db.prepare('SELECT requestId FROM td_control_receipt WHERE accountId=?').all(accountId);
    assert.deepEqual(stored.map(entry => entry.requestId), [requestId]);
    assert.equal(commands.filter(body => body.action === 'confirm').length, 1);
    assert.equal(commands.filter(body => body.action === 'prepare').length, 1);
  });

  test(tenant + ' 第二页与重载恢复整场进度，慢状态查询期间停止优先且只发送一次', async t => {
    const {open, accountId, roomId, requestDetail} = await environment(t, tenant);
    const {page} = await open('operator');
    const otherPage = await page.context().newPage();
    otherPage.setDefaultTimeout(10_000);
    const room = await page.evaluate(async roomId => {
      const data = await (await fetch('/api/state')).json();
      return data.rooms.find(row => row.roomId === roomId);
    }, roomId);
    assert.ok(room.accountIds.includes(accountId));
    assert.ok(requestDetail(accountId));
    const start = await page.evaluate(async ({roomId, accountIds, tenant}) => {
      const result = await fetch('/api/managed', {method: 'POST', headers: {'Content-Type': 'application/json', ['X-' + tenant]: '2.0'},
        body: JSON.stringify({action: 'start', roomId, accountIds, model: 'local', targetOrders: 30, targetCostFen: 2000})});
      return result.json();
    }, {roomId, accountIds: room.accountIds, tenant});
    assert.equal(start.ok, true, start.error);
    const run = start.sessions.find(row => row.roomId === roomId);
    assert.equal(run.state, 'running');
    const stops = [];
    otherPage.on('request', request => {
      if (request.url().endsWith('/api/modes') && request.postDataJSON().action === 'stop') stops.push(request.postDataJSON());
    });
    const status = request => request.url().endsWith('/api/managed') && request.postDataJSON().action === 'status';
    for (const load of [() => otherPage.goto(page.url()), () => otherPage.reload()]) {
      const read = otherPage.waitForResponse(response => status(response.request()));
      await load();
      const jobs = await (await read).json();
      assert.equal(jobs.sessions.find(row => row.state === 'running')?.runId, run.runId, JSON.stringify(jobs));
    }
    await otherPage.locator('#room-grid').getByRole('button', {name: /春禾/u}).click();
    await otherPage.locator('#open-managed').click();
    const panel = otherPage.locator('#managed-dialog');
    const stop = button(panel, '停止托管');
    await stop.waitFor();
    await panel.locator('#managed-status:enabled').waitFor();
    assert.match(await panel.innerText(), /中心租约至.*整场托管至本场下播/su);
    const resume = await networkDelay(otherPage);
    const reading = otherPage.waitForRequest(status);
    await panel.locator('#managed-status').click();
    await reading;
    assert.ok(await stop.isEnabled());
    await stop.click();
    const stopping = button(panel, '正在停止…');
    await stopping.waitFor();
    assert.equal(await stopping.isDisabled(), true);
    await stopping.click({force: true});
    await panel.getByText(/本机托管已停止，中心租约已释放.*平台广告未随托管暂停/su).waitFor();
    await resume();
    await panel.locator('#managed-status:enabled').waitFor();
    assert.equal(await stop.count(), 0);
    assert.deepEqual(stops, [{action: 'stop', roomId, runId: run.runId}]);
  });
}
