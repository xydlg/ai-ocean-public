import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const load = (company, part) => import('../' + company + '/src/' + company + '/' + part + '.mjs');
const minute = 60_000, hour = 60 * minute;
const goal = {targetCostFen: 1000, targetOrders: 5};
const roomId = n => String(830091000 + n);
const button = (region, name) => region.getByRole('button', {name, exact: true});

async function history(company, directory, connection, host) {
  const {deviceScope} = await load(company, 'client-config');
  const {centerState} = await load(company, 'client-center');
  const {createLearning} = await load(company, 'learning');
  const {privateDirectory, openPrivateDb} = await load(company, '../runtime/private-db');
  const {beijingDay} = await load(company, '../simple/today-live-rooms-time');
  const state = await centerState(connection, AbortSignal.timeout(5000), 'summary');
  const {accountIds, learningKey} = state.rooms.find(row => row.roomId === host.roomId);
  const td = company === 'orgbravo';
  const start = Math.floor(Date.now() / 1000) * 1000 - 9 * hour;
  privateDirectory(directory, {create: true});
  const db = openPrivateDb(directory, 'learning.sqlite');
  let at;
  const service = createLearning({db, scope: deviceScope(connection, 'learning'), demo: false, now: () => at});
  function observe(n, minutes, spendFen, count) {
    const startedAt = n ? start + n * hour : start - 48 * hour;
    at = startedAt + minutes * minute;
    const endedAt = minutes >= 27 ? startedAt + 27 * minute : null;
    const through = endedAt ?? at;
    const room = {...host, company, accountIds, learningKey, roomId: roomId(n), startedAt, endedAt,
      status: endedAt ? 'END' : 'LIVING', observedAt: at};
    if (td) {
      Object.assign(room, {spendCoverage: 'confirmed', orderScope: 'anchorRoom', spendScope: 'selectedAccounts', partial: false, sessionSpendFen: spendFen, orderCount: count, ordersAt: at,
        spendByAccount: accountIds.map(accountId => ({accountId, at, fen: spendFen / accountIds.length})),
        costBasis: {firstAt: through, through, spendFen, orderCount: count, unmatchedSpendFen: 0}});
    } else {
      Object.assign(room, {adEligible: true, partial: true, dataIssue: 'binding',
        adSamples: accountIds.map(accountId => ({accountId, at, paid: count / accountIds.length, fen: spendFen / accountIds.length}))});
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', ordersEnabled: false, adScope: 'room',
        ...(n !== 1 && {targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders})}, at);
    }
    const view = {...state, asOf: at, rooms: [room], health: {...state.health, directoryAt: at}};
    service.observe(view);
    return room;
  }
  try {
    for (let n = 0; n <= 7; n++) {
      const room = observe(n, 5, 1000, 2);
      if (td && n !== 1) assert.equal(service.inheritGoal(room, goal), true);
      if (n === 7) {
        const operation = {action: 'budget', edition: 'standard', previous: 20_000, next: 21_000};
        const ticket = service.begin({kind: 'managed', room, accountId: accountIds[0], edition: 'standard', ...goal,
          input: JSON.stringify({orderAnalysis: room.orderAnalysis})});
        await ticket.compare(operation);
        ticket.record({...operation, phase: 'decided', requestId: '83420001'});
        ticket.record({...operation, phase: 'verified', requestId: '83420001', sentAt: at, observedAt: at});
      } else if (n >= 2) {
        const ticket = service.begin({kind: 'managed', room, accountId: null, edition: 'room', ...goal, paired: true,
          input: JSON.stringify({orderAnalysis: room.orderAnalysis})});
        const pending = n === 2;
        ticket.record({phase: 'hold', action: 'hold', reason: pending ? '等待批准' : '维持后复核',
          strategy: {proposalId: roomId(n), mode: 'manual', state: pending ? 'pending' : 'hold',
            candidate: pending ? {id: 'C1', action: 'budget'} : {id: 'C0', action: 'hold'}}});
      }
      observe(n, 17, 3000, n === 7 ? 2 : 6);
      observe(n, 27, 5000, 8);
      observe(n, 42, 5000, 8);
    }
    const day = beijingDay(start - 48 * hour + 27 * minute);
    for (const asOf of [at - 1, at]) service.recordArchive({day, asOf, rows: [], truncated: false});
  } finally { db.close(); }
}

async function environment(t, company) {
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
  const {startCenter} = await load(company, 'server');
  const {startClient} = await load(company, 'client');
  const {centerConnection} = await load(company, 'client-config');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'v380-learning-'));
  const stack = new AsyncDisposableStack();
  t.after(() => stack.disposeAsync());
  stack.defer(() => rm(root, {recursive: true, force: true, maxRetries: 4}));
  const source = await startDemoSources({now: Date.now, standalone: true, openedAt: Date.now() - 30 * minute});
  stack.defer(() => source.close());
  const token = randomUUID();
  const ids = demoAccounts.map(item => item.accountId);
  const device = {id: 'operator', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: ids, controlAccountIds: ids};
  const center = await startCenter({directory: join(root, 'center'), port: 0, host: '127.0.0.1', devices: [device],
    ocean: source.ocean, collectionAccountIds: ids, intervalMs: hour, anchorLabels: demoAnchorLabels,
    ...(company === 'orgbravo' ? {orders: source.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
  stack.defer(() => center.close());
  await center.center.tick();
  center.center.watch(device.id, ids, ids);
  await center.center.tick();
  const directory = join(root, 'client');
  await history(company, directory, centerConnection(center.url, token), demoAccounts[0].host);
  const client = await startClient({directory, port: 0, centerUrl: center.url, token});
  stack.defer(() => client.close());
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  stack.defer(() => browser.close());
  const page = await browser.newPage({viewport: {width: 1440, height: 940}, serviceWorkers: 'block', locale: 'zh-CN'});
  const errors = [], reads = [];
  page.setDefaultTimeout(12_000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => {
    if (new URL(req.url()).origin !== client.url) errors.push('非本机请求');
    if (req.url() === client.url + '/api/learning') reads.push(req.postDataJSON().action);
  });
  await page.goto(client.url);
  const dialog = page.locator('#learning-dialog');
  const panel = dialog.locator('#learning-content');
  async function request(action, trigger) {
    const response = page.waitForResponse(res => res.url() === client.url + '/api/learning' &&
      res.request().postDataJSON().action === action);
    await trigger.click();
    const reply = await response;
    const data = await reply.json();
    assert.equal(reply.status(), 200, data.error);
    await dialog.locator('#learning-content[data-ready="true"][aria-busy="false"]').waitFor();
    return data;
  }
  return {page, panel, dialog, errors, reads, request};
}

async function layout(page, root) {
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({width, height: width < 700 ? 720 : 940});
    const clipped = await root.evaluate(dialog => [dialog, ...dialog.querySelectorAll('button,dt,dd,label,td,summary,table,#learning-content')]
      .filter(node => node.getBoundingClientRect().width && node.scrollWidth > node.clientWidth + 1)
      .map(node => [node.tagName, node.className, node.textContent.slice(0, 40)]));
    assert.deepEqual(clipped, [], String(width));
  }
}

const cells = table => table.locator('tbody tr').evaluateAll(rows => rows.map(row => [...row.cells].map(cell => cell.innerText)));
const namedTable = (panel, name) => panel.getByRole('table', {name, exact: true});
const expand = (root, title) => root.locator('summary').filter({hasText: title}).click();

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 学习漏斗按成熟窗口分层，可追溯决策和同期目标，撤回单列', async t => {
    const {page, panel, dialog, errors, reads, request} = await environment(t, company);
    const data = await request('overview', page.locator('#open-learning:enabled'));
    const {funnel} = data;
    const tab = name => dialog.getByRole('tab', {name, exact: true}).click();
    const td = company === 'orgbravo';
    const rule = td ? /目标实单成本和目标单量允许各上下浮动 20%/u : /目标付费成本和目标归因付费次数必须精确匹配/u;
    await button(panel, '查看学习漏斗').click();
    for (const [name, rows] of [['学习阶段', funnel.stages], ['缺失与排除原因', funnel.losses]]) {
      assert.deepEqual(await cells(namedTable(panel, name)), rows.map(row => [row.label, String(row.rooms), String(row.points)]));
    }
    assert.equal(funnel.stages.length, 14);
    assert.equal(funnel.losses.find(row => row.code === 'noGoal').rooms, 1);
    assert.equal(funnel.stages.find(row => row.code === 'independent').points, 12);
    assert.deepEqual(await cells(namedTable(panel, '决策与窗口')), funnel.decisions.map(row =>
      [row.label, row.count, row.rooms, row.points, row.within, row.over].map(String)));
    assert.equal(funnel.decisions.find(row => row.code === 'hold').within, 4);
    assert.equal(funnel.decisions.find(row => row.code === 'pending').points, 0);
    assert.equal(funnel.decisions.find(row => row.code === 'verified').over, 1);
    const withdrawn = await cells(namedTable(panel, '已撤回证据'));
    assert.equal(withdrawn.length, 1);
    assert.ok(withdrawn[0][0].includes(roomId(0)));
    assert.equal(withdrawn[0][1], '工作台观测');
    assert.equal(withdrawn[0][3], '2');
    assert.match(withdrawn[0][4], /连续两次完整归档/u);
    const anchors = namedTable(panel, '分主播预测误差');
    const [anchor] = await cells(anchors);
    assert.equal(funnel.anchors[0].roomIds.length, 6);
    assert.equal(anchor[1], '6 / 17');
    assert.equal(anchor[2], '16');
    assert.equal(funnel.stages.find(row => row.code === 'covered').rooms, 5);
    assert.equal(anchor[5], '0 / 5 / 0');
    assert.match(await anchors.innerText(), td ? /实单平均绝对误差/u : /归因付费次数平均绝对误差/u);
    await expand(panel, '经验匹配与自动失效');
    assert.match(await panel.innerText(), rule);
    assert.match(await panel.innerText(), /仅用于影子预测.*不参与正式验证/u);
    assert.match(await panel.innerText(), /3 场独立支持.*8 场独立验证/u);
    assert.match(await panel.innerText(), /连续五场失准时归档/u);
    assert.match(await panel.innerText(), /暂无单独采用一条经验/u);
    await layout(page, dialog);
    await anchors.getByRole('button', {name: funnel.anchors[0].anchorName}).click();
    assert.equal(await button(panel, '查看详情').count(), 6);
    const search = panel.getByRole('searchbox', {name: '搜索场次'});
    await search.fill(roomId(6));
    const detail = await request('detail', button(panel, '查看详情'));
    assert.equal(detail.session.learningStatus.comparable, 3);
    await expand(panel, '决策快照与回执');
    await expand(panel, '托管');
    assert.match(await panel.innerText(), /策略提案/u);
    await expand(panel, '影子预测与实测');
    await panel.locator('summary').filter({hasText: '维持'}).last().click();
    await namedTable(panel, '未来 10 分钟影子预测').waitFor();
    assert.match(await panel.innerText(), /12 分钟/u);
    await expand(panel, '原始观测与订正');
    const events = await namedTable(panel, '原始观测与订正').innerText();
    assert.match(events, /工作台观测/u);
    assert.match(events, td ? /个人目标 · 版本 1/u : /广告目标 · 版本 1/u);
    await layout(page, dialog);
    await button(panel, '返回列表').click();
    assert.equal(await search.inputValue(), roomId(6));
    await search.fill(roomId(2));
    await request('detail', button(panel, '查看详情'));
    await expand(panel, '决策快照与回执');
    await expand(panel, '提议调整预算 · 待人工批准');
    assert.match(await panel.innerText(), /人工确认/u);
    await button(panel, '返回列表').click();
    await button(panel, '返回学习漏斗').click();
    await button(panel, '回测与影子').click();
    await expand(panel, td ? '查看补单回测条件' : '查看延迟回传回测条件');
    assert.match(await panel.innerText(), rule);
    if (!td) assert.doesNotMatch(await panel.innerText(), /上下浮动不超过 20%/u);
    await tab('场次学习');
    await panel.getByRole('combobox', {name: '证据状态'}).selectOption('noPoint');
    assert.equal(await button(panel, '查看详情').count(), data.sessions.filter(row =>
      row.learningStatus.goalFacts > 0 && !row.learningStatus.points).length);
    await panel.getByRole('combobox', {name: '证据状态'}).selectOption('missingGoal');
    const missing = await request('detail', panel.getByRole('row').filter({hasText: roomId(1)}).getByRole('button', {name: '查看详情'}));
    assert.equal(missing.session.learningStatus.goalFacts, 0);
    assert.match(await panel.innerText(), /缺少同期目标/u);
    await button(panel, '新建经验').click();
    assert.match(await panel.innerText(), rule);
    await button(panel, '取消编辑').click();
    await tab('总经验');
    assert.equal(data.cards.find(card => card.lessonKind === 'hold')?.eligible, true);
    await layout(page, dialog);
    const kind = panel.getByRole('combobox', {name: '经验类别'});
    await kind.selectOption('failure');
    await panel.getByRole('article').getByText('失败经验', {exact: true}).waitFor();
    assert.match(await panel.innerText(), /有超标风险/u);
    await kind.selectOption('hold');
    await panel.getByRole('article').getByText('等待经验', {exact: true}).waitFor();
    await request('versions', button(panel, '评分与逐场记录'));
    await expand(panel, '评分和引用条件');
    assert.match(await panel.innerText(), /最近三场误差均增加/u);
    assert.deepEqual(errors, []);
    assert.ok(reads.every(action => ['overview', 'detail', 'versions'].includes(action)));
  });
}
