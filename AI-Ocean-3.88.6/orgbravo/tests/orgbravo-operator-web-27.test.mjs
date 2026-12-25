import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';
import {centerRecords, minute, operatorStudy, roomNumber, targetId} from './orgbravo-learning-operator-history-fixture.mjs';

const day = 1440 * minute;
const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {timeout: 60_000, skip: !offline && '通过项目离线沙箱和 Playwright 运行 Chrome 验收'};
const click = (root, name) => root.getByRole('button', {name, exact: true}).click();
const sequences = {action: 'operatorLessons', view: 'sequences'};
const strategies = {action: 'operatorLessons', view: 'strategies'};
const history = [demoAccounts.slice(0, 2), demoAccounts.slice(2)];
const otherId = '8100438', projectId = '8100439';

function archive(db, start) {
  const {record} = centerRecords(db, start);
  const logs = createActivityStore(db);
  function add(n, host, samples, steps) {
    const accountIds = history[host].map(row => row.accountId);
    const {awemeId, anchorId, name: anchorName} = history[host][0].host;
    const {view} = operatorStudy({start, accountIds, awemeId, anchorId, anchorName});
    for (const sample of samples) record(view(n, ...sample));
    const final = view(n, 55, 12500, 15);
    record(final);
    const [room] = final.rooms;
    const events = steps.map(([minutes, objectId, change, title = '修改', operator = '隔离验收投手']) => ({
      at: room.startedAt + minutes * minute, objectId, objectType: objectId === projectId ? '项目' : '单元',
      objectName: '隔离验收广告', operator, title, changes: change ? ['修改 ' + change] : [],
    }));
    logs.remember({...room, endedAt: null, status: 'LIVING'}, accountIds[0], {
      marketing: [targetId, otherId].map(id => ({id, awemeId})), standard: [{id: projectId, projectId, awemeId}],
    }, room.startedAt + minute);
    for (const [i, id] of accountIds.entries()) logs.save(room, id, i ? [] : events,
      {through: room.endedAt - 1, reconciled: final.asOf, last: final.asOf, status: 'ok', complete: true});
  }
  const steps = [[16, targetId, '出价: 300 -> 330'], [22, otherId, '预算: 500 -> 600'], [28, targetId, '出价: 330 -> 360']];
  const before = [[5, 800, 1], [15, 3000, 3], [21, 4250, 4], [27, 5820, 5], [29, 6300, 6]];
  add(0, 0, [], Array.from({length: 51}, (_, i) =>
    [2 + i / 4, targetId, '出价: 330 -> 300', '修改', '隔离验收投手' + i]));
  add(1, 0, [...before, [39, 8800, 10]], steps);
  add(2, 0, [...before, [39, 9200, 7]], steps);
  add(3, 1, [...before, [39, 9300, 7]], steps);
  add(4, 0, [[12, 2300, 2], ...before.slice(1), [32, 7250, 6]], steps);
  add(5, 0, [...before, [39, 8800, 10]], [
    [16, projectId, '项目出价: 360 -> 380'], [16, projectId, '出价: 414 -> 437', '修改定向调控任务(系统联动修改): 93(定向)'],
    [19, projectId, null, '新建定向调控任务: 94(定向)'], [28, projectId, '项目出价: 380 -> 360'],
  ]);
}

async function workspace(t, device) {
  const at = Math.floor(Date.now() / 1000) * 1000 - 3 * day;
  const {fixture, pair} = operatorScenario(at);
  const {center, db, call, directory, tokens} = await fixture(t, [], [[], []]);
  archive(db, at - 8 * day);
  async function grant(accountIds) {
    const {version, operators} = await call('admin', {action: 'permissions'}, 200);
    const {deviceId, confirmation} = operators.find(row => row.deviceId === device);
    await call('admin', {action: 'grant', version, deviceId, confirmation, accountIds}, 200);
  }
  if (device !== 'admin') await grant(pair);
  const client = await startClient({directory: join(directory, 'client'), centerUrl: center.url, port: 0, token: tokens[device]});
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
  const page = await browser.newPage({serviceWorkers: 'block', locale: 'zh-CN', viewport: {width: 1440, height: 900}});
  page.setDefaultTimeout(8000);
  const url = client.url + '/api/learning';
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const {origin, pathname} = new URL(request.url());
    if (origin !== client.url) errors.push('非本机请求');
    if (request.method() !== 'POST') return;
    if (request.url() === url) {
      const input = request.postDataJSON();
      reads.push(input);
      if (!['overview', 'central', 'agentOverview', 'operatorLessons', 'sessionReviews'].includes(input.action)) errors.push(input.action);
    } else if (!['/api/workspace', '/api/modes'].includes(pathname)) errors.push(pathname);
  });
  await page.goto(client.url);
  const dialog = page.locator('#learning-dialog'), panel = dialog.locator('#learning-content');
  async function read(activate, action) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === url && r.request().postDataJSON().action === action), activate(),
    ]);
    const data = await response.json();
    assert.equal(response.status(), 200, data.error);
    await dialog.locator('#learning-content[aria-busy="false"]').waitFor();
    assert.equal(await panel.getAttribute('data-ready'), 'true', await dialog.locator('#learning-message').textContent());
    return data;
  }
  const submit = (name, root = dialog, action = 'operatorLessons') => read(() => click(root, name), action);
  const select = (name, value) => read(() => panel.getByRole('combobox', {name, exact: true}).selectOption(value), 'operatorLessons');
  await submit('AI 知识库', page.locator('#live-overview'), device === 'admin' ? 'overview' : 'central');
  const initial = await submit('团队 AI 经验');
  assert.deepEqual(reads.at(-1), {action: 'operatorLessons', view: 'episodes'});
  return {page, panel, dialog, submit, select, initial, reads, grant};
}

async function layout({page, dialog}) {
  for (const width of [320, 390, 768, 851, 1024, 1440]) {
    await page.setViewportSize({width, height: 840});
    const overflow = await dialog.evaluate(root => [root, ...root.querySelectorAll(
      'summary, details, button, td, li, dt, dd, .learning-practice-tools, .learning-practice-counts, #learning-content')]
      .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1)
      .map(node => [node.tagName, node.className, node.innerText.slice(0, 60)]));
    assert.deepEqual(overflow, [], '宽度 ' + width + ' · ' + JSON.stringify(overflow));
  }
}

test('整套决策按对象顺序展示三段实测，区分正反例与短窗风险，归纳证据可回查同组和原复盘', options, async t => {
  const desk = await workspace(t, 'admin');
  const {panel, submit, select, reads, initial} = desk;
  const first = await submit('决策回放');
  assert.deepEqual(reads.at(-1), sequences);
  assert.deepEqual([first.total, first.coverage.actions], [56, 65]);
  assert.deepEqual([initial.total, initial.coverage.actions], [65, 65]);
  assert.deepEqual(await panel.locator('.learning-practice-counts dd').allTextContents(), ['65 笔', '56 组', '4 组', '1 组', '51 组']);
  const entries = panel.locator('.learning-sequence'), entry = entries.first();
  assert.equal(await entries.count(), 20);
  assert.match(await entry.innerText(), /回调.*正例.*改善信号/su);
  await entry.locator('summary').click();
  await entry.locator('.learning-changes').waitFor();
  assert.match(await entry.innerText(), /系统联动 1 条.*同期新建相关任务 1 个/su);
  assert.doesNotMatch(await entry.textContent(), /标注|操作原因/u);
  const next = await submit('下一页');
  assert.deepEqual(reads.at(-1), {...sequences, offset: 20});
  assert.equal(next.total, 56);
  assert.match(await entry.innerText(), /仅观察.*信号待核.*证据不足.*缺少读数/su);
  assert.doesNotMatch(await entry.innerText(), /¥0\.00| 0 单/u);
  await submit('仅风险信号');
  assert.deepEqual(reads.slice(-2), [0, 50].map(offset => ({...sequences, limit: 50, offset})));
  assert.equal(await entries.count(), 1);
  assert.match(await entry.innerText(), /放量.*仅观察.*风险信号 · 不计票.*短时观察/su);
  assert.doesNotMatch(await entry.innerText(), /反例/u);
  await submit('只看正例');
  assert.equal(await entries.count(), 2);
  await select('决策类型', 'scale');
  assert.equal(await entries.count(), 1);
  assert.deepEqual(reads.at(-1), {...sequences, limit: 50, offset: 50});
  assert.match(await entry.innerText(), /正例.*操作前 ¥22\.00 · 2 单.*操作中 ¥33\.00 · 3 单 · 14 分.*操作后 ¥25\.00 · 4 单/su);
  await submit('只看反例');
  assert.equal(await entries.count(), 2);
  await entry.locator('summary').click();
  const table = entry.getByRole('table', {name: '整场同期消耗与企业乙实单'});
  await table.waitFor();
  assert.deepEqual(await table.locator('th').allTextContents(), ['前后时长', '操作前', '操作中', '操作后', '证据']);
  const primary = table.locator('tbody tr').filter({hasText: '主时段'});
  assert.match(await primary.innerText(), /¥22\.00 · 2 单.*¥33\.00 · 3 单.*14 分.*¥30\.00 · 1 单/su);
  assert.doesNotMatch(await primary.locator('td').nth(2).innerText(), /实单成本/u);
  assert.deepEqual(await entry.locator('.learning-changes li .learning-stack strong').allTextContents(),
    ['第 1 步 · 对象 1', '第 2 步 · 对象 2', '第 3 步 · 对象 1']);
  assert.match(await entry.locator('.learning-changes').innerText(), /上调出价.*上调预算.*上调出价/su);
  assert.match(await entry.innerText(), /首末相隔 12 分.*分步实测.*第 2 步前.*累计消耗 ¥12\.50，新增实单 1 单.*第 3 步前.*累计消耗 ¥28\.20，新增实单 2 单/su);
  await layout(desk);
  await submit('清空筛选');
  const team = await submit('跨主播归纳');
  assert.deepEqual(reads.at(-1), {...strategies, scope: 'team'});
  assert.equal(team.total, 1);
  const lesson = panel.locator('.learning-strategy');
  assert.match(await lesson.innerText(), /跨主播.*放量.*改善信号 1 组.*风险信号 3 组.*正例 1 票.*反例 2 票.*未计票 1 组/su);
  await lesson.locator('summary').click();
  await lesson.getByText(team.rows[0].nextCheck, {exact: true}).waitFor();
  assert.match(await lesson.innerText(), /下次验证.*跨主播仅提示共性风险/su);
  const evidence = lesson.locator('.learning-pattern-evidence > li:visible');
  assert.equal(await evidence.count(), 4);
  await lesson.getByRole('checkbox', {name: '只看反例'}).check();
  assert.equal(await evidence.count(), 2);
  const item = team.rows[0].evidence.find(row => row.outcome === 'against');
  const detail = await submit('查看回放', evidence.first());
  assert.deepEqual(reads.at(-1), {...sequences, roomId: item.roomId, limit: 50});
  assert.equal(detail.rows[0].id, item.episodeId);
  assert.deepEqual(detail.rows[0].checkpoints.map(point => point.step), [2, 3]);
  assert.match(await evidence.first().innerText(), /反例.*第 3 步 · 对象 1.*¥33\.00 · 3 单/su);
  assert.doesNotMatch(await panel.textContent(), /标注|操作原因|隔离验收|810043[789]|objectId|targetId/u);
  await layout(desk);
  await click(evidence.first(), '收起回放');
  const review = await submit('查看复盘 ' + item.roomId, evidence.first(), 'sessionReviews');
  assert.ok((await evidence.first().innerText()).includes(review.rows[0].summary));
  await submit('清空筛选');
  await select('归纳级别', 'observation');
  assert.deepEqual(reads.at(-1), {...strategies, tier: 'observation'});
  await submit('决策回放');
  await select('证据质量', 'observed');
  assert.deepEqual(reads.at(-1), {...sequences, quality: 'observed'});
  await submit('决策归纳');
  assert.deepEqual(reads.at(-1), {...strategies, tier: 'observation'});
  await submit('实战案例');
  assert.deepEqual(reads.at(-1), {action: 'operatorLessons', view: 'episodes', quality: 'observed'});
});

test('普通设备仅看完整授权户组的决策，撤权后关闭并清空已展开的回放', options, async t => {
  const {submit, panel, dialog, grant} = await workspace(t, 'viewer');
  const team = await submit('决策归纳');
  assert.ok(team.rows.length && team.rows.every(row => row.scope === 'personal'));
  assert.ok(team.sources.every(source => source.awemeId === demoAccounts[0].host.awemeId));
  const replay = await submit('决策回放');
  assert.equal(replay.total, 55);
  assert.ok(replay.sources.every(source => source.awemeId === demoAccounts[0].host.awemeId));
  const row = panel.locator('.learning-sequence').first();
  await row.locator('summary').click();
  await row.locator('.learning-changes').waitFor();
  assert.doesNotMatch(await panel.textContent(), /标注|操作原因|隔离验收/u);
  await grant([]);
  await dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await panel.textContent(), '');
});
