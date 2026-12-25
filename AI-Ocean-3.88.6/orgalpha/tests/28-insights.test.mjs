import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../src/orgalpha/center-activity-store.mjs';
import {startClient} from '../src/orgalpha/client.mjs';
import {centerState} from '../src/orgalpha/client-center.mjs';
import {centerConnection} from '../src/orgalpha/client-config.mjs';
import {createKnowledgeActivity} from '../src/orgalpha/knowledge-activity.mjs';
import {createOperatorCatalog} from '../src/orgalpha/operator-catalog.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {createRoster} from '../src/orgalpha/roster.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';
import {orderSummary} from '../src/orgalpha/advice.mjs';
import {analysisParts, orderReading} from '../src/orgalpha/web/insights.js';

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const minute = 60_000;
const accountIds = demoAccounts.map(a => a.accountId);
const {host, accountId} = demoAccounts[0];
const pair = accountIds.slice(0, 2);
const button = (parent, name) => parent.getByRole('button', {name, exact: true});

function history(db, state, start) {
  const archive = createAdArchive(db), logs = createActivityStore(db);
  let at;
  const now = () => at;
  const roster = createRoster({db, now, anchorLabels: demoAnchorLabels});
  const catalog = createOperatorCatalog({db, now, roster, activity: createKnowledgeActivity({db})});
  for (let day = 9; day >= 2; day--) {
    const startedAt = start - day * 86_400_000;
    const room = {company: 'orgalpha', roomId: String(886700 + day), accountIds: pair, startedAt, anchorId: host.anchorId,
      awemeId: host.awemeId, anchorName: host.name, endedAt: null, status: 'LIVING', adEligible: true};
    const id = '780211';
    logs.remember(room, accountId, {marketing: [{id, awemeId: host.awemeId, projectId: '780210'}]}, startedAt + minute);
    const event = {at: startedAt + 40.5 * minute, operator: '测试投手', title: '修改', objectType: '单元',
      objectId: id, objectName: '测试单元', changes: ['出价: 27 -> 30']};
    for (let m = 5; m <= 85; m++) {
      const ended = m === 85, before = Math.min(m, 41);
      at = startedAt + (ended ? m + 16 : m) * minute;
      const fen = before * 180 + (m - before) * 220;
      const paid = before + (m - before) * (day === 4 ? 1 : 2);
      const sample = {...room, observedAt: at, adSamples: pair.map(accountId => ({accountId, at, fen, paid}))};
      if (ended) {
        Object.assign(sample, {status: 'END', endedAt: startedAt + m * minute});
        for (const id of pair) logs.save(sample, id, id === accountId ? [event] : [],
          {through: sample.endedAt - 1, reconciled: at, last: at, status: 'ok', complete: true});
      }
      sample.orderAnalysis = resolveOrderAnalysis(sample, {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 120}, at);
      assert.equal(orderReading(sample, at, pair.length).source, 'ad');
      assert.equal(orderReading({...sample, company: 'orgbravo'}, at, pair.length).source, 'none');
      if (ended) archive.record([sample], at);
      catalog.record({company: 'orgalpha', asOf: at, health: {...state.health, directoryAt: at}, accounts: state.accounts, rooms: [sample]});
    }
  }
}

async function workspace(t) {
  const directory = await mkdtemp(join(import.meta.dirname, '28-insights-run-'));
  const stack = new AsyncDisposableStack();
  t.after(() => stack.disposeAsync());
  stack.defer(() => rm(directory, {recursive: true, force: true, maxRetries: 5}));
  const token = randomBytes(32).toString('base64url');
  const id = 'reviewer', tokenHash = createHash('sha256').update(token).digest('hex');
  const openedAt = Math.floor(Date.now() / 1000) * 1000 - 21 * minute;
  const sources = await startDemoSources({now: Date.now, openedAt, standalone: true});
  stack.defer(sources.close);
  const service = await startCenter({directory: join(directory, 'center'), port: 0, devices: [{id, accountIds, tokenHash}],
    adminDeviceIds: [id], ocean: sources.ocean, collectionAccountIds: accountIds,
    adScope: 'account', anchorLabels: demoAnchorLabels, intervalMs: 3_600_000});
  stack.defer(service.close);
  await service.center.tick();
  service.center.watch(id, accountIds, accountIds);
  await service.center.tick();
  const state = await centerState(centerConnection(service.url, token), AbortSignal.timeout(5000), 'summary');
  history(service.db, state, openedAt);
  const client = await startClient({directory: join(directory, 'local'), port: 0, centerUrl: service.url, token, gptSource: 'local'});
  stack.defer(client.close);
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  stack.defer(() => browser.close());
  const page = await browser.newPage({locale: 'zh-CN', viewport: {width: 1440, height: 925}, serviceWorkers: 'block'});
  page.setDefaultTimeout(7000);
  const errors = [];
  stack.defer(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.on('pageerror', error => errors.push(error.stack));
  page.on('request', req => {
    const {origin, pathname} = new URL(req.url());
    if (origin !== client.url || req.method() === 'POST' &&
        !['/api/workspace', '/api/modes', '/api/learning', '/api/personal', '/api/archive'].includes(pathname)) errors.push(pathname);
  });
  await page.goto(client.url);
  const dialog = page.locator('#learning-dialog'), panel = dialog.locator('#learning-content');
  async function read(action, control) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === client.url + '/api/learning' && r.request().postDataJSON().action === action),
      control.click(),
    ]);
    const result = await response.json();
    assert.equal(response.status(), 200, action + ' ' + JSON.stringify(result.error));
    await dialog.locator('#learning-content[aria-busy="false"]').waitFor();
    const message = await dialog.locator('#learning-message').textContent();
    assert.equal(await panel.getAttribute('data-ready'), 'true', action + ' ' + message);
    assert.ok(await dialog.locator('#learning-message[data-tone="bad"]').count() === 0, message);
    return result;
  }
  const central = await read('central', page.locator('#open-learning'));
  assert.equal(central.rooms.filter(row => row.awemeId === host.awemeId).length, 8);
  return {page, dialog, panel, read, central, day: beijingDay(openedAt - 2 * 86_400_000 + 85 * minute)};
}

async function checkLayout(page, dialog) {
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({width, height: 920});
    const overflow = await dialog.evaluate(root => [root, ...root.querySelectorAll(
      'summary, details, button, td, li, dt, dd, .learning-practice-tools, #learning-content')]
      .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1)
      .map(node => [node.tagName, node.className, node.innerText.slice(0, 40)]));
    assert.deepEqual(overflow, [], '宽度 ' + width + ' ' + JSON.stringify(overflow));
  }
}

test('团队投手实战按整场广告归因核对四种视图、标注回读、跨场验证与来源复盘', async t => {
  const {dialog, page, panel, read, central} = await workspace(t);
  assert.ok(central.patterns.some(row => row.awemeId === host.awemeId && row.rooms === 8));
  await dialog.getByRole('tab', {name: '更多'}).click();
  await panel.getByRole('table', {name: '主播分阶段经营数据'}).waitFor();
  assert.match(await panel.innerText(), /累计归因付费/u);
  assert.doesNotMatch(await panel.textContent(), /实单|元\/单|订单|\d 单|NaN|undefined/u);
  await checkLayout(page, dialog);
  await dialog.getByRole('tab', {name: '总经验'}).click();
  assert.match(await panel.innerText(), /中心共享/u);
  const fetchView = (name, action = 'operatorLessons') => read(action, button(dialog, name));
  const replay = await fetchView('团队 AI 经验');
  assert.equal(replay.total, 8);
  const episodes = await fetchView('实战案例');
  assert.equal(episodes.total, 8);
  const entry = panel.locator('.learning-episode').first();
  await entry.locator('summary').click();
  const windows = entry.getByRole('table', {name: '整场同期消耗与广告归因付费次数'});
  await windows.waitFor();
  assert.equal(await windows.locator('tr').count(), 6);
  assert.equal(await windows.locator('th').count(), 4);
  assert.match(await entry.innerText(), /1\.80 元\/次.*1\.10 元\/次/su);
  await entry.getByText('补充标注', {exact: true}).click();
  await entry.getByLabel('操作原因').selectOption('scale');
  const reason = await read('operatorReason', button(entry, '保存标注'));
  assert.equal(reason.reason.code, 'scale');
  assert.equal(reason.episodeId, episodes.rows[0].id);
  await checkLayout(page, dialog);
  const lessons = await fetchView('操作归纳');
  assert.ok(lessons.total);
  const lesson = panel.locator('.learning-lesson').first();
  await lesson.locator('summary').click();
  await read('operatorLessons', button(lesson, '查看案例').first());
  await lesson.locator('.learning-changes').waitFor();
  await checkLayout(page, dialog);
  const reread = await fetchView('实战案例');
  assert.deepEqual(reread.rows[0].reason, reason.reason);
  await entry.locator('summary').click();
  await entry.getByText('修改标注', {exact: true}).click();
  await entry.getByLabel('操作原因').selectOption('unknown');
  const cleared = await read('operatorReason', button(entry, '保存标注'));
  assert.ok(cleared.reason.updatedAt > reason.reason.updatedAt);
  assert.equal(cleared.reason.code, 'unknown');
  assert.ok((await fetchView('决策归纳')).total);
  const reports = await fetchView('每场复盘', 'sessionReviews');
  assert.equal(reports.total, central.rooms.length);
  assert.deepEqual(reports.rows.map(r => r.roomId).sort(), central.rooms.map(r => r.roomId).sort());
  assert.ok(reports.rows.every(row => row.payments === row.orderAnalysis.count && row.orderAnalysis.scope === 'room'));
  const first = panel.locator('.learning-review').first();
  await first.locator('summary').click();
  await first.locator('.learning-review-evidence').waitFor();
  await checkLayout(page, dialog);
  await button(panel, '跨场验证').click();
  const evidence = reports.rows.find(row => row.validation.support + row.validation.against > 0);
  assert.ok(evidence);
  const source = panel.locator('.learning-review').filter({hasText: '房间号 ' + evidence.roomId});
  await source.locator('summary').click();
  await source.getByRole('button', {name: /^查看复盘/u}).first().click();
  await source.locator('.learning-proof').waitFor();
  assert.doesNotMatch(await panel.textContent(), /实单|元\/单|订单|\d 单|NaN|undefined/u);
  const patterns = await fetchView('归纳经验', 'experiencePatterns');
  assert.ok(patterns.total);
  const pattern = panel.locator('.learning-pattern').first();
  await pattern.locator('summary').click();
  await read('sessionReviews', pattern.getByRole('button', {name: /^查看复盘/u}).first());
  await pattern.locator('.learning-proof').waitFor();
  assert.doesNotMatch(await panel.textContent(), /实单|元\/单|订单|\d 单|NaN|undefined/u);
  await checkLayout(page, dialog);
});

test('本机学习可按下播日补录、保存业务标注，核算仅使用同一时段归因读数', async t => {
  const {dialog, page, panel, day, read} = await workspace(t);
  const local = await read('overview', button(dialog, '本机'));
  assert.equal(local.source, 'ad');
  assert.equal(local.scope, 'room');
  await dialog.getByRole('tab', {name: '更多'}).click();
  await button(panel, '补录场次').click();
  await panel.getByLabel('下播日').selectOption(day);
  const result = await read('sync', button(panel, '补录中心场次'));
  const session = result.sessions.find(row => row.roomId === '886702');
  assert.equal(session.orderCount, session.orderAnalysis.count);
  const {summary, progress} = orderSummary(session.orderAnalysis);
  const report = analysisParts(summary + progress + '\n本场复查。\n\n开场参考 · 本机历史。');
  assert.equal(report.progress, summary + progress);
  assert.equal(report.judgment, '本场复查。');
  assert.deepEqual(report.history, [{title: '开场参考', content: '本机历史。'}]);
  const row = panel.getByRole('row').filter({hasText: session.roomId});
  const detail = await read('detail', button(row, '查看详情'));
  assert.equal(detail.session.paired.orderCount, session.orderAnalysis.count);
  assert.doesNotMatch(await panel.textContent(), /实单|元\/单|订单|\d 单|NaN|undefined/u);
  await panel.getByText('编辑目标与业务标注', {exact: true}).click();
  await panel.getByLabel('业务说明').fill('仅核对本场归因指标');
  const saved = await read('annotate', button(panel, '保存标注'));
  assert.equal(saved.sessions.find(row => row.roomId === session.roomId).note, '仅核对本场归因指标');
  await panel.getByText('仅核对本场归因指标', {exact: true}).first().waitFor();
  await checkLayout(page, dialog);
  await dialog.getByRole('tab', {name: '总经验'}).click();
  await dialog.getByRole('tab', {name: '更多'}).click();
  for (const label of ['健康看板', '学习漏斗', '回测与影子', '历史辅助']) {
    await button(panel, label).click();
    await panel.getByRole('button', {name: label, pressed: true}).waitFor();
    assert.doesNotMatch(await panel.textContent(), /实单|元\/单|订单|\d 单|NaN|undefined/u);
    await checkLayout(page, dialog);
  }
  await button(dialog, '关闭').click();
  assert.equal(await panel.textContent(), '');
  await page.locator('.room-card[data-source="ad"]').first().click();
  const personal = page.getByRole('button', {name: '个人目标与只读分析', exact: true});
  await personal.click();
  await page.locator('#insight-personal .insight-editor').waitFor();
  const editor = page.locator('#insight-personal');
  assert.match(await editor.innerText(), /归因付费次数/u);
  const amount = editor.getByLabel('目标归因付费成本（元/次）');
  const times = editor.getByLabel('目标归因付费次数（次）');
  await amount.fill('1.001');
  await times.fill('200');
  assert.equal(await button(editor, '保存目标').isEnabled(), false);
  await amount.fill('2.50');
  const personalRequest = async (name, action) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/personal') && r.request().postDataJSON().action === action),
      button(editor, name).click(),
    ]);
    assert.equal(response.status(), 200);
    const data = await response.json();
    assert.deepEqual(data.goal, {targetOrders: 200, targetCostFen: 250});
    await page.locator('#insight-personal[aria-busy="false"]').waitFor();
  };
  await personalRequest('保存目标', 'save');
  await personalRequest('刷新个人数据', 'get');
  assert.equal(await times.inputValue(), '200');
  assert.equal(await amount.inputValue(), '2.50');
  assert.match(await editor.innerText(), /进度 .*200 次/u);
  assert.doesNotMatch(await editor.innerText(), /实单|元\/单|订单|\d 单|NaN|undefined/u);
  await checkLayout(page, page.locator('#room-insights'));
});

test('本机当前下播场次按整场读数核对归档操作日志，保留单独的日志覆盖提示', async t => {
  const {dialog, panel, page, read, central} = await workspace(t);
  const current = central.rooms.find(row => row.awemeId !== host.awemeId);
  assert.ok(current);
  await read('overview', button(dialog, '本机'));
  await dialog.getByRole('tab', {name: '更多'}).click();
  await button(panel, '补录场次').click();
  await panel.getByLabel('下播日').selectOption(beijingDay(current.endedAt));
  const known = await read('sync', button(panel, '补录中心场次'));
  const session = known.sessions.find(row => row.roomId === current.roomId);
  assert.equal(session.orderAnalysis.count, current.orderAnalysis.count);
  const row = panel.getByRole('row').filter({hasText: session.roomId});
  await read('detail', button(row, '查看详情'));
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/archive') && r.request().postDataJSON().roomId === current.roomId),
    panel.getByText('核对巨量操作日志', {exact: true}).click(),
  ]);
  assert.equal(response.status(), 200);
  const activity = await response.json();
  assert.equal(activity.row.orderAnalysis.count, session.orderCount);
  assert.equal(activity.platformActivity.accounts.length, session.accountIds.length);
  const logs = panel.getByText('核对巨量操作日志', {exact: true}).locator('..');
  await logs.getByText('正在核对本场巨量后台的操作记录…', {exact: true}).waitFor({state:'hidden'});
  assert.equal(await panel.locator('.archive-log-status').count(), 1, await logs.innerText());
  await panel.locator('.archive-log-status summary').click();
  for (const id of session.accountIds) assert.ok((await panel.locator('.archive-log-status').innerText()).includes(id));
  await checkLayout(page, dialog);
});
