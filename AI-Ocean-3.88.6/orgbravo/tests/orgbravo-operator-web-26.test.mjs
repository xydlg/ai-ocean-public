import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';
import {centerRecords, minute, operatorStudy, roomNumber, targetId} from './orgbravo-learning-operator-history-fixture.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const day = 1440 * minute;
const bid = '修改 出价: 360.00 -> 380.00', budget = '修改 预算: 500.00 -> 800.00';
const decrease = '修改 出价: 380.00 -> 360.00';
const click = (root, name) => root.getByRole('button', {name, exact: true}).click();

function archive(db, start) {
  const {record} = centerRecords(db, start);
  const logs = createActivityStore(db);
  function add(index, host, steps, readings, end) {
    const {awemeId, anchorId, name: anchorName} = demoAccounts[host].host;
    const accountIds = demoAccounts.filter(row => row.host.awemeId === awemeId).map(row => row.accountId);
    const {view} = operatorStudy({start, awemeId, anchorId, anchorName, accountIds});
    let room;
    for (const [m, spend, orders] of readings) {
      const state = view(index, m, spend, orders);
      [room] = state.rooms;
      room.roomId = roomNumber(index);
      room.endedAt = m >= end ? room.startedAt + end * minute : null;
      room.status = room.endedAt ? 'END' : 'LIVING';
      room.costBasis.firstAt = room.costBasis.through = room.endedAt ?? state.asOf;
      record(state);
    }
    const events = steps.map(([seconds, change]) => ({at: room.startedAt + seconds * 1000, operator: '原日志投手',
      objectType: '单元', objectId: targetId, objectName: '原日志广告名称', title: '修改', changes: [change]}));
    const last = room.observedAt;
    const receipt = {through: room.endedAt - 1, reconciled: last, last, status: 'ok', complete: true};
    if (index !== -1) logs.remember({...room, endedAt: null, status: 'LIVING'}, accountIds[0],
      {marketing: [{id: targetId, awemeId}]}, room.startedAt + minute);
    for (const [i, id] of accountIds.entries()) logs.save(room, id, i ? [] : events, receipt);
  }
  const before = [[29, 1000, 1], [39, 3000, 3]], final = [95, 9000, 14];
  const measured = [...before, [41, 3400, 4], [51, 5400, 7], final];
  add(-1, 0, [[2400, decrease]], measured, 80);
  for (let i = 0; i < 5; i++) add(i, i % 2 ? 2 : 0, [[2400, bid]],
    i === 1 ? [...before, [41, 3400, 4], [51, 6800, 5], final] : measured, 80);
  add(5, 0, [[2400, budget]], measured, 80);
  add(6, 0, [[2400, bid], [2407, budget]], measured, 80);
  add(7, 0, [[2400, bid], [2779, '修改 出价: 380.00 -> 400.00']],
    [...before, [47, 3400, 4], [57, 5400, 7], final], 80);
  add(8, 0, Array.from({length: 51}, (_, i) => [600 + i * 180, decrease]), [[195, 10000, 7]], 180);
  add(9, 0, [[2400, decrease]], [
    ...[9, 19, 29, 34, 36, 39, 41, 44, 46, 51, 60].map(m => [m, m * 100, m]),
    [76, 6100, 60], [77, 6126, 60],
  ], 61);
}

async function workspace(t) {
  const started = Math.floor(Date.now() / 1000) * 1000 - 3 * day;
  const {db, center, directory, tokens} = await operatorScenario(started).fixture(t, [], [[], []]);
  archive(db, started - 11 * day);
  const client = await startClient({directory: join(directory, 'client'), centerUrl: center.url, port: 0, token: tokens.admin});
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  let browser;
  const errors = [], reads = [];
  t.after(async () => {
    await browser?.close();
    await client.close();
    assert.deepEqual(errors, []);
  });
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  const page = await browser.newPage({serviceWorkers: 'block', viewport: {width: 1360, height: 900}, locale: 'zh-CN'});
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const url = client.url + '/api/learning';
  page.on('request', request => {
    if (new URL(request.url()).origin !== client.url) errors.push('非本机请求');
    if (request.method() !== 'POST') return;
    if (request.url() === url) reads.push(request.postDataJSON());
    else if (!['/api/workspace', '/api/modes'].includes(new URL(request.url()).pathname)) errors.push(request.url());
  });
  await page.goto(client.url);
  const dialog = page.locator('#learning-dialog'), panel = dialog.locator('#learning-content');
  async function read(root, name, action) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === url && r.request().postDataJSON().action === action),
      click(root, name),
    ]);
    const data = await response.json();
    assert.equal(response.status(), 200, data.error);
    await dialog.locator('#learning-content[aria-busy="false"]').waitFor();
    assert.equal(await panel.getAttribute('data-ready'), 'true', await dialog.locator('#learning-message').textContent());
    return data;
  }
  const submit = name => read(dialog, name, 'operatorLessons');
  await read(page.locator('#live-overview'), 'AI 知识库', 'overview');
  const initial = await submit('团队 AI 经验');
  return {page, panel, dialog, reads, read, submit, initial};
}

async function layout({page, dialog}) {
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({width, height: 840});
    const overflow = await dialog.evaluate(root => [root, ...root.querySelectorAll(
      'summary, details, button, td, li, dt, dd, .learning-practice-tools, .learning-practice-counts, #learning-content')]
      .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1)
      .map(node => [node.tagName, node.className, node.innerText.slice(0, 60)]));
    assert.deepEqual(overflow, [], '宽度 ' + width + ' · ' + JSON.stringify(overflow));
  }
}

test('投手实战按窗口标明订正与缺数，跨页核对调价和加预算，追溯团队证据和反例', {
  timeout: 60_000, skip: !offline && '通过项目离线沙箱和 Playwright 运行 Chrome 验收',
}, async t => {
  const desk = await workspace(t);
  const {panel, reads, read, submit, initial} = desk;
  const entries = panel.locator('.learning-episode');
  const counts = panel.locator('.learning-practice-counts');
  const entry = entries.first();
  assert.deepEqual([initial.total, initial.coverage.actions, initial.coverage.comparable], [61, 63, 9]);
  assert.deepEqual(await counts.locator('dd').allTextContents(), ['63 笔', '61 组', '9 组', '1 组', '51 组']);
  assert.equal(initial.rows[0].roomId, roomNumber(9));
  assert.deepEqual(initial.rows[0].windows.map(row => row.status), ['ready', 'ready', 'ready', 'corrected', 'corrected']);
  await entry.locator('summary').click();
  const table = entry.getByRole('table', {name: '整场同期消耗与企业乙实单'});
  await table.waitFor();
  assert.deepEqual(await table.locator('tbody tr td:last-child').allTextContents(),
    ['短时观察', '短时观察', '可比较', '此窗口有订正', '此窗口有订正']);
  assert.match(await entry.innerText(), /订正涉及 20、30 分钟窗口/u);
  assert.doesNotMatch(await entry.innerText(), /本场有数据订正|仅供回看/u);
  assert.doesNotMatch(await table.locator('tbody tr').last().innerText(), /实单成本/u);
  assert.match(await entries.nth(1).innerText(), /证据不足.*缺少读数/su);
  assert.doesNotMatch(await entries.nth(1).innerText(), /¥0\.00| 0 单/u);
  await layout(desk);
  await submit('含加预算');
  assert.deepEqual(reads.slice(-2), [0, 50].map(offset => ({action: 'operatorLessons', view: 'episodes', limit: 50, offset})));
  assert.equal(await entries.count(), 2);
  assert.match(await entry.innerText(), /组合操作.*连续操作 2 笔.*¥360\.00 → ¥380\.00.*¥500\.00 → ¥800\.00/su);
  assert.match(await entries.nth(1).innerText(), /上调预算.*\+60%/su);
  await submit('含调价');
  assert.match(await panel.getByRole('status').innerText(), /共 60 组案例 · 调价 61 笔 · 归属待核 1 组/u);
  await click(panel, '下一页');
  assert.match(await panel.getByRole('status').innerText(), /第 2 \/ 3 页/u);
  await click(panel, '下一页');
  const historical = entries.last();
  assert.match(await historical.innerText(), /归属待核 · 操作线索/u);
  await historical.locator('summary').click();
  await historical.locator('.learning-changes').waitFor();
  assert.match(await historical.innerText(), /缺少本场归属快照.*不得用于效果验证/su);
  assert.doesNotMatch(await historical.innerText(), /日志不完整|实单成本|可比较/u);
  await submit('连续操作');
  assert.equal(await entries.count(), 2);
  assert.match(await entry.innerText(), /连续操作 2 笔.*¥360\.00 → ¥380\.00.*¥380\.00 → ¥400\.00.*操作前.*¥20\.00 · 2 单.*操作后.*¥20\.00 · 3 单/su);
  await entry.locator('summary').click();
  await entry.locator('.learning-changes').waitFor();
  assert.equal(await entry.locator('.learning-changes li').count(), 2);
  await layout(desk);
  await submit('组合操作');
  assert.equal(await entries.count(), 1);
  assert.equal(reads.at(-1).kind, 'mixed');
  await submit('清空筛选');
  await submit('只看可比较');
  assert.equal(await entries.count(), 9);
  const team = await submit('跨主播归纳');
  assert.deepEqual(reads.at(-1), {action: 'operatorLessons', view: 'lessons', scope: 'team'});
  assert.ok(team.rows.some(row => row.tier === 'stable' && row.kind === 'bidUp'));
  assert.deepEqual(await counts.locator('dd').allTextContents(), ['63 笔', '61 组', '9 组', '1 组', '51 组']);
  await submit('稳定与可参考');
  const lesson = panel.locator('.learning-lesson').first();
  assert.match(await lesson.innerText(), /稳定.*开播 30 至不足 120 分钟.*支持 5 票.*反例 1 票/su);
  await submit('有反例');
  await lesson.locator('summary').click();
  await lesson.getByText('AI 使用限制', {exact: true}).waitFor();
  assert.match(await lesson.innerText(), /跨主播仅提示共性风险/u);
  const evidence = lesson.locator('.learning-pattern-evidence > li:visible');
  assert.equal(await evidence.count(), 6);
  await lesson.getByRole('checkbox', {name: '只看反例'}).check();
  assert.equal(await evidence.count(), 1);
  assert.match(await evidence.innerText(), /反例/u);
  const detail = await read(evidence, '查看案例', 'operatorLessons');
  assert.equal(detail.rows[0].roomId, roomNumber(1));
  await evidence.getByRole('table', {name: '整场同期消耗与企业乙实单'}).waitFor();
  assert.match(await evidence.innerText(), /¥34\.00 · 1 单/u);
  await layout(desk);
  await click(evidence, '收起案例');
  const review = await read(evidence, '查看复盘 ' + roomNumber(1), 'sessionReviews');
  assert.ok((await evidence.innerText()).includes(review.rows[0].summary));
  await submit('跨主播归纳');
  await panel.getByRole('combobox', {name: '操作类型'}).selectOption('bidUp');
  await desk.dialog.locator('#learning-content[aria-busy="false"]').waitFor();
  assert.equal(reads.at(-1).kind, 'bidUp');
  const all = await submit('同向组合');
  assert.equal(reads.at(-1).kind, 'mixed');
  assert.ok(all.rows.some(row => row.jointDirection === 'up' && row.support === 1 && row.kind === 'mixed'));
  assert.match(await lesson.innerText(), /提价与加预算按整组核对.*支持 1 票/su);
  await lesson.locator('summary').click();
  await read(lesson, '查看案例', 'operatorLessons');
  assert.match(await lesson.locator('.learning-changes').innerText(), /调整出价.*调整预算/su);
  await submit('单次观察');
  assert.equal(reads.at(-1).tier, 'single');
  assert.match(await lesson.innerText(), /单次 · 仅观察/u);
  assert.doesNotMatch(await panel.textContent(), /原日志投手|原日志广告名称|objectId|targetId/u);
  assert.ok(reads.every(item => ['overview', 'agentOverview', 'operatorLessons', 'sessionReviews'].includes(item.action)));
});
