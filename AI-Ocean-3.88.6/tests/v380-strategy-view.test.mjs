import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const runId = '38461', proposalId = '38462', objectId = '938461000000000002';
const at = Date.parse('2026-12-18T11:00:00+08:00');
const rule = {maxValueFen: 100000, maxIncreaseBps: 1000, maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 3000};
const policy = {actions: ['disable', 'budgetFen'], maxBudgetFen: 100000, maxBidFen: 0, managedLimits: {budgetFen: rule},
  policyVersion: '4a'.repeat(32), settingsVersion: '6b'.repeat(32)};

async function open(t, tenant, {accountIds, roomId}, {startDemoSources, demoAnchorLabels}) {
  const {startClient} = await import('../' + tenant + '/src/' + tenant + '/client.mjs');
  const {startCenter} = await import('../' + tenant + '/src/' + tenant + '/server.mjs');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'strategy-view-'));
  const token = randomUUID(), failures = [], approvals = [];
  const resources = new AsyncDisposableStack();
  t.after(async () => {
    await resources.disposeAsync();
    assert.deepEqual(failures, []);
  });
  resources.defer(() => rm(root, {force: true, recursive: true, maxRetries: 3}));
  const sources = await startDemoSources({now: Date.now, openedAt: Date.now() - 600000, standalone: true});
  resources.defer(sources.close);
  const device = {id: 'desk', accountIds, tokenHash: createHash('sha256').update(token).digest('hex')};
  const center = await startCenter({directory: join(root, 'center'), port: 0, devices: [device], ocean: sources.ocean,
    collectionAccountIds: accountIds, intervalMs: 3600000, maintenanceEnabled: true, anchorLabels: demoAnchorLabels,
    ...(tenant === 'orgbravo' ? {orders: sources.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
  resources.defer(center.close);
  resources.defer(() => assert.equal(center.db.prepare('SELECT COUNT(*) AS n FROM td_control_receipt').get().n, 0));
  await center.center.tick();
  const client = await startClient({directory: join(root, 'client'), port: 0, centerUrl: center.url, token, gptSource: 'local'});
  resources.defer(client.close);
  for (const server of [sources, center, client]) assert.equal(new URL(server.url).hostname, '127.0.0.1');
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  resources.defer(() => browser.close());
  const page = await browser.newPage({viewport: {width: 1280, height: 820}, locale: 'zh-CN', serviceWorkers: 'block'});
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => failures.push(error.message));
  page.on('response', response => {
    if (response.status() >= 500) failures.push([response.url(), response.status()]);
  });
  page.on('request', request => {
    const {origin, pathname} = new URL(request.url());
    if (origin !== client.url || ['/api/operation', '/api/control', '/api/creation', '/api/gpt/login'].includes(pathname)) failures.push(request.url());
    if (pathname === '/api/managed') approvals.push(request.postDataJSON());
  });
  const [state, css] = await Promise.all([page.waitForResponse(client.url + '/api/state'),
    page.waitForResponse(client.url + '/strategy.css'), page.goto(client.url)]);
  const view = await state.json();
  assert.deepEqual(view.rooms.find(room => room.roomId === roomId)?.accountIds, accountIds);
  assert.deepEqual(view.controlAccountIds, []);
  assert.deepEqual(view.health.managedAccountIds, []);
  assert.equal(css.status(), 200);
  async function grant() {
    center.replaceDevices([{...device, controlAccountIds: accountIds}]);
    const granted = await page.evaluate(async () => (await fetch('/api/state')).json());
    assert.deepEqual(granted.controlAccountIds, accountIds);
    assert.deepEqual(granted.health.managedAccountIds, accountIds);
  }
  return {page, approvals, grant};
}

async function render(page, session) {
  await page.evaluate(async item => {
    const {sessionRecord} = await import('/app.js');
    const panel = document.getElementById('managed-dialog');
    document.getElementById('managed-sessions').replaceChildren(sessionRecord(item, false));
    if (!panel.open) panel.showModal();
  }, session);
  return page.locator('#managed-sessions .strategy');
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {roomPlan} = await load('room-plan');
  const {managedAmounts} = await load('managed-amounts');
  const {operationsStore} = await load('operations-receipts');
  const {strategyHistory} = await load('strategy-windows');
  const {managedRequest} = await load('managed-policy');
  const {approvalRequest, approvalReceipt} = await import('../' + tenant + '/src/' + tenant + '/web/strategy.js');
  const ordersEnabled = tenant === 'orgbravo';
  const demo = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
  const {accountId, host: {roomId, awemeId, anchorId}} = demo.demoAccounts[1];
  const accountIds = [accountId], expected = {action: 'approve', roomId, runId, proposalId};

  function strategyInputs(t, mode, edition) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    operationsStore(db);
    const shadow = mode === 'shadow';
    const budgets = managedAmounts(db, shadow ? {...policy, managedLimits: undefined} : policy, null);
    const grant = managedRequest({action: 'start', model: 'local', roomId, accountIds, targetOrders: 100, targetCostFen: 1000,
      growth: {mode, maxRoomSpendFen: 100000, maxAccountRiskFen: 60000, maxIncreaseFen: 2500,
        maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 3000, allowBid: false, allowRate: false, allowEnable: false,
        policyVersion: policy.policyVersion, settingsVersion: policy.settingsVersion,
        expiresAt: at + 3600000, plannedEndAt: at + 600000}});
    let history = [], view;
    for (const [stamp, spendFen, count] of [[at - 600000, 44700, 57], [at - 300000, 46500, 59], [at, 47300, 60]]) {
      const room = {roomId, accountIds, anchorId, awemeId, status: 'LIVING', startedAt: at - 3600000,
        observedAt: stamp, endedAt: null, partial: false, spendByAccount: [{accountId, at: stamp, fen: spendFen}]};
      if (ordersEnabled) Object.assign(room, {sessionSpendFen: spendFen, orderCount: count, ordersAt: stamp,
        orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        costBasis: {firstAt: stamp, through: stamp, spendFen, orderCount: count, unmatchedSpendFen: 0}});
      else {
        room.adEligible = true;
        room.adSamples = [{accountId, at: stamp, fen: spendFen, paid: count}];
        room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled}, stamp);
        delete room.adSamples;
      }
      const ad = {id: objectId, projectId: objectId, awemeId, enabled: true, budgetFen: 49500, budgetMode: 'BUDGET_MODE_DAY',
        bidFen: 1500, bidField: 'cpa_bid', spendFen, paid: count, shows: count * 100, clicks: count * 5};
      if (edition === 'marketing') Object.assign(ad, {projectId: '38465', parentEnabled: true, pricing: 'PRICING_OCPM'});
      const detail = {standard: [], marketing: [], tasks: [], materials: [], partial: false};
      detail[edition].push(ad);
      const account = {accountId, costFen: spendFen, costAt: stamp, detailAt: stamp, stale: false, budgetCoverage: 'confirmed', awemes: [{awemeId}],
        detail};
      view = {company: tenant, version: '2.0', asOf: stamp, rooms: [room], accounts: [account], controlAccountIds: accountIds,
        health: {ordersEnabled, directoryAt: stamp, directoryReady: true, safetyEnabled: true}};
      history = strategyHistory({view, room, history, at: stamp});
    }
    view.health.managedPolicy = budgets.project(view, null);
    return {view, grant, history, shadow};
  }

  function session(t, mode, edition) {
    const {view, grant, history, shadow} = strategyInputs(t, mode, edition);
    const plan = roomPlan(view, grant, at, [], history);
    const candidate = JSON.parse(plan.input).本轮候选.find(row => row.to > row.from);
    if (shadow) assert.equal(candidate, undefined);
    else assert.equal(candidate?.to, 51975, plan.input);
    const hold = {spendFen: 1700, orders: 2};
    const {strategy} = plan.judge({text: JSON.stringify({candidateId: shadow ? 'C0' : candidate.id}), assessment: {
      reason: 'orders', hold, chosen: shadow ? hold : {spendFen: 2400, orders: 3}, review: 'next'}});
    assert.equal(strategy.state, shadow ? 'shadow' : 'pending');
    return {roomId, accountIds, runId, state: 'running', actions: 0, expiresAt: null, nextAt: at + 90000, message: '',
      growth: grant.growth, strategy: {...strategy, proposalId, createdAt: at, expiresAt: at + 90000}};
  }

  if (ordersEnabled) test('企业乙实单或消耗统计范围缺失时，即使上一窗口完整也不生成上调候选', t => {
    const {view, grant, history} = strategyInputs(t, 'manual', 'standard');
    const evaluate = room => JSON.parse(roomPlan({...view, rooms: [room]}, grant, at, [], history).input);
    const [complete] = view.rooms;
    assert.equal(evaluate(complete).允许放量, true);
    for (const field of ['orderScope', 'spendScope']) {
      const room = {...complete};
      delete room[field];
      const input = evaluate(room);
      assert.equal(input.本场判断.complete, false, field);
      assert.equal(input.允许放量, false, field);
      assert.equal(input.本轮候选.some(row => row.to > row.from), false, field);
    }
  });

  test(tenant + ' 审批只提交场次、托管与建议编号，过期、错户、候选改变和非人工确认均拦截', t => {
    const item = session(t, 'manual', 'standard'), {strategy, growth} = item;
    assert.deepEqual(managedRequest(approvalRequest(item, at)), expected);
    assert.deepEqual(approvalRequest(item, strategy.expiresAt - 1), expected);
    for (const time of [at - 1, strategy.expiresAt, strategy.expiresAt + 1, NaN]) assert.equal(approvalRequest(item, time), null);
    for (const fields of [{state: 'stopped'}, {accountIds: ['123']}, {runId: ''}, {growth: null},
      {growth: {...growth, plannedEndAt: at}}, {growth: {...growth, expiresAt: at}}]) {
      assert.equal(approvalRequest({...item, ...fields}, at), null);
    }
    for (const fields of [{mode: 'shadow'}, {state: 'approved'}, {state: 'verified'}, {state: 'skipped'}, {state: 'failed'},
      {choices: []}, {candidate: {...strategy.candidate, to: 53000}}, {risk: {...strategy.risk, allowed: false}},
      {signals: {...strategy.signals, windowReady: false}}, {signals: {...strategy.signals, live: false}}]) {
      assert.equal(approvalRequest({...item, strategy: {...strategy, ...fields}}, at), null);
    }
    const accepted = {...strategy, state: 'approved', approvedAt: at + 1000};
    assert.ok(approvalReceipt(item, {...item, strategy: accepted}, proposalId));
    for (const patch of [{proposalId: '1'}, {state: 'pending'}, {approvedAt: at - 1}, {approvedAt: strategy.expiresAt},
      {candidate: {...accepted.candidate, objectId: '2'}}]) {
      assert.equal(approvalReceipt(item, {...item, strategy: {...accepted, ...patch}}, proposalId), false);
    }
    for (const [action, permission, edition, from, to] of [['bid', 'allowBid', 'standard', 2000, 2040], ['adjust', 'allowRate', 'task', 15, 16]]) {
      const row = {...strategy.candidate, action, edition, from, to, requireApproval: true};
      const plan = {...strategy, mode: 'continuous', choices: [strategy.choices[0], row], candidate: row};
      const grant = {...growth, mode: plan.mode};
      assert.equal(approvalRequest({...item, growth: grant, strategy: plan}, at), null);
      const request = approvalRequest({...item, growth: {...grant, [permission]: true}, strategy: plan}, at);
      assert.deepEqual(managedRequest(request), expected);
    }
  });

  test(tenant + ' 浏览器核对决策证据、整场预测、权限、窄屏折行和重复点击，空会话不会执行', async t => {
    const item = session(t, 'manual', 'standard'), {strategy} = item;
    const {page, approvals, grant} = await open(t, tenant, item, demo);
    const expired = Date.now() - 1000;
    const panel = await render(page, {...item, strategy: {...strategy, createdAt: expired - 90000, expiresAt: expired}});
    const text = await panel.innerText();
    for (const expected of ['日预算', '495.00', '519.75', '24.75', '上调5%', accountId, objectId, '在播', '稳定期', '日预算紧张',
      '下降', '落后', '9 分钟后耗尽', '60% / 47.3%', '近两段合计', '未来 10 分钟', '维持现状', '所选方案',
      '预测差额', '放量前风险', '已累计上调', '本次可上调', '方案已过期', ordersEnabled ? '实单' : '广告归因付费']) {
      assert.ok(text.includes(expected), expected + '\n' + text);
    }
    assert.doesNotMatch(text, ordersEnabled ? /广告归因付费/u : /实单/u);
    const forecast = await panel.locator('.strategy-estimates tr').allInnerTexts();
    assert.match(forecast[0], /17\.00.*2 .*8\.50/u);
    assert.match(forecast[1], /24\.00.*3 .*8\.00/u);
    assert.match(forecast[2], /\+.*7\.00.*\+1 .*−.*0\.50/u);
    assert.ok(await panel.getByRole('button', {name: '批准本次上调'}).isDisabled());
    await panel.locator('summary').click();
    assert.match(await panel.locator('details').innerText(), /维持现状[\s\S]*暂停/u);
    for (const width of [1280, 768, 390, 320]) {
      await page.setViewportSize({width, height: 820});
      const overflow = await page.locator('#managed-dialog').evaluate(root =>
        [root, ...root.querySelectorAll('article, section, div, details, table, td, th, dd, p')]
          .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => [node.className, node.scrollWidth, node.clientWidth]));
      assert.deepEqual(overflow, [], '宽度 ' + width + ' · ' + JSON.stringify(overflow));
    }
    const live = Date.now();
    const active = {...item, growth: {...item.growth, expiresAt: live + 3600000, plannedEndAt: live + 600000},
      strategy: {...strategy, createdAt: live, expiresAt: live + 90000}};
    await render(page, active);
    assert.ok(await panel.getByRole('button', {name: '批准本次上调'}).isDisabled());
    await panel.getByRole('button', {name: '批准本次上调'}).dispatchEvent('click');
    for (const state of ['shadow', 'approved', 'verified', 'skipped', 'expired', 'failed']) {
      await render(page, {...item, strategy: {...strategy, state}});
      assert.equal(await panel.getByRole('button').count(), 0);
    }
    await render(page, {...item, strategy: {...strategy, state: 'approved', approvedAt: at + 4000}});
    assert.match(await panel.innerText(), /已批准 · 待核实[\s\S]*人工批准时间 .*11:00:04/u);
    await render(page, {...item, strategy: {...strategy, state: 'hold'}});
    assert.match(await panel.innerText(), /维持现状[\s\S]*复核前的候选方案/u);
    await render(page, {...item, strategy: {...strategy, candidate: strategy.choices[0], state: 'hold',
      forecast: {...strategy.forecast, hold: null, chosen: null, uncertainty: 'insufficient'}}});
    assert.match(await panel.innerText(), /依据不足，暂无预测/u);
    for (const [edition, minimum] of [['standard', '0.01'], ['marketing', '100.00']]) {
      const shadow = session(t, 'shadow', edition);
      const {simulation} = shadow.strategy;
      assert.equal(simulation.to, 51975);
      assert.equal(approvalRequest(shadow, at), null);
      await render(page, shadow);
      const block = panel.locator('.strategy-simulation');
      const summary = await block.innerText();
      for (const value of ['模拟提预算，未纳入可执行候选', '原日预算 ¥495.00', '5% 增量 ¥24.75', '模拟目标 ¥519.75',
        '平台最低步长 ¥' + minimum, '项目尚无完整的预算上调额度', accountId, objectId]) assert.ok(summary.includes(value), summary);
      if (edition === 'marketing') assert.match(summary, /5% 增量未达到平台最低调整金额/u);
      assert.equal(await panel.locator('button, input, a').count(), 0);
      assert.ok(await block.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      await render(page, {...shadow, strategy: {...shadow.strategy, simulation: {...simulation, accountId: '987654321'}}});
      assert.doesNotMatch(await panel.innerText(), /987654321|模拟目标/u);
      await render(page, {...item, strategy: {...strategy, simulation}});
      assert.equal(await block.count(), 0);
    }
    assert.deepEqual(approvals, []);
    const origin = new URL(page.url()).origin;
    const denied = await page.request.post(origin + '/api/managed', {headers: {Origin: origin, ['X-' + tenant]: '2.0'}, data: expected});
    assert.equal(denied.status(), 403);
    assert.match((await denied.json()).error, /本场托管权限已变化/u);
    await grant();
    await page.evaluate(async ({active, tenant}) => {
      const {createApprovals} = await import('/strategy.js');
      const queue = createApprovals({now: Date.now, approve: request => fetch('/api/managed', {method: 'POST',
        headers: {'Content-Type': 'application/json', ['X-' + tenant]: '2.0'}, body: JSON.stringify(request)})
        .then(response => response.json())});
      const panel = document.querySelector('#managed-sessions');
      panel.replaceChildren();
      for (const name of ['本轮批准', '重读本轮']) {
        const button = document.createElement('button');
        button.textContent = name;
        button.addEventListener('click', event => queue.submit(event, active));
        panel.append(button);
      }
    }, {active, tenant});
    const send = page.getByRole('button', {name: '本轮批准'});
    await send.dispatchEvent('click');
    assert.ok(await send.isEnabled());
    const reply = page.waitForResponse(origin + '/api/managed');
    await send.click();
    const rejected = await reply;
    assert.equal(rejected.status(), 409);
    assert.match((await rejected.json()).error, /本轮建议已失效/u);
    assert.ok(await send.isDisabled());
    await page.getByRole('button', {name: '重读本轮'}).click();
    assert.deepEqual(approvals, [expected]);
  });
}
