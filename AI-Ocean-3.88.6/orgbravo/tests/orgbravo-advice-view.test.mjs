import assert from 'node:assert/strict';
import {createHash, createHmac, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {adviceStorage, collectAdvice} from '../src/orgbravo/advice.mjs';
import {collectAnalysis} from '../src/orgbravo/client-analysis.mjs';
import {callCenter, centerState} from '../src/orgbravo/client-center.mjs';
import {centerConnection} from '../src/orgbravo/client-config.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const options = {skip: !offline && '请在项目离线沙箱中配置 Playwright 后运行', timeout: 60_000};
const digest = (key, values) => createHmac('sha256', key).update(JSON.stringify(values)).digest('hex');

function addRounds(directory, connection, room, evidence, advice, current) {
  const scope = digest(connection.token, ['orgbravo', '2.0', 'personal', connection.url.href]);
  const anchor = digest(scope, ['anchor', room.anchorId, room.awemeId]);
  const access = digest(scope, ['history', anchor, room.roomId, room.startedAt, [...room.accountIds].sort()]);
  const storage = adviceStorage(scope);
  const db = new DatabaseSync(join(directory, 'personal.sqlite'));
  try {
    const record = db.prepare('INSERT INTO personal_history VALUES(?, ?, ?, 5, 12345, 0, ?)');
    const details = db.prepare('INSERT INTO personal_advice VALUES(?, ?, ?)');
    const save = (at, text, detail) => {
      record.run(access, at, text, randomUUID());
      if (detail) details.run(access, at, storage.seal(access, at, detail));
    };
    save(room.observedAt - 240_000, current?.legacy ?? '旧版正文', null);
    save(room.observedAt - 120_000, '只返回正文', {textOnly: true,
      advice: collectAdvice(undefined, evidence.references, evidence.redact).advice});
    save(room.observedAt, current?.text ?? '核对本场新增消耗', {advice, goal: {targetCostFen: 3580, targetOrders: 42}});
  } finally { db.close(); }
}

async function fixture(t, current) {
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const root = await mkdtemp(join(tmpdir(), 'td-advice-view-'));
  const directory = join(root, 'client');
  const accountIds = demoAccounts.slice(0, 2).map(row => row.accountId);
  const token = randomUUID(), failures = [];
  const devices = [{id: 'reader', tokenHash: createHash('sha256').update(token).digest('hex'), accountIds,
    controlAccountIds: current?.operatorAccess ? accountIds : []}];
  const adminToken = randomUUID();
  if (current?.operatorAccess) devices.push({id: 'admin', tokenHash: createHash('sha256').update(adminToken).digest('hex'), accountIds});
  let source, center, client, browser;
  t.after(async () => {
    for (const service of [browser, client, center, source]) {
      try { await service?.close(); }
      catch (error) { failures.push(error); }
    }
    await rm(root, {recursive: true, force: true});
    assert.deepEqual(failures, []);
  });
  source = await startDemoSources({now: Date.now, openedAt: Date.now() - 600_000, standalone: true});
  center = await startCenter({directory: join(root, 'center'), devices, collectionAccountIds: accountIds, ocean: source.ocean,
    adminDeviceIds: current?.operatorAccess ? ['admin'] : [],
    orders: source.orders, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels, intervalMs: 3_600_000});
  await center.center.tick();
  if (current?.operatorAccess) {
    const admin = centerConnection(center.url, adminToken);
    const knowledge = request => callCenter(admin, '/api/control', {action: 'workspace', domain: 'knowledge', request}, t.signal);
    const {data: {version, operators}} = await knowledge({action: 'permissions'});
    const {confirmation} = operators.find(row => row.deviceId === 'reader');
    await knowledge({action: 'grant', deviceId: 'reader', accountIds, version, confirmation});
  }
  const connection = centerConnection(center.url, token);
  const read = (scope, signal, budget) => centerState(connection, signal, scope, budget);
  const view = await read('summary', t.signal);
  const room = view.rooms.find(row => row.status === 'LIVING');
  const other = view.rooms.find(row => row.status === 'PAUSE');
  const evidence = await collectAnalysis(read, {roomId: room.roomId, accountIds, goal: ''}, t.signal, Date.now, view);
  const {references} = evidence;
  assert.equal(references.length, 6);
  const proposals = references.slice(1).map(({alias, id, enabled}, index) => ({alias,
    action: current?.actions?.[index] ?? (enabled ? 'pause' : 'wait'),
    reason: `消耗待核对 <b>样本</b> ${id}`, recheck: '实单更新后复核。'}));
  const {advice} = collectAdvice(proposals, references, evidence.redact);
  client = await startClient({directory, port: 0, token, centerUrl: center.url});
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page = await browser.newPage({viewport: {width: 1440, height: 780}, serviceWorkers: 'block'});
  page.setDefaultTimeout(7000);
  page.on('pageerror', error => failures.push(error.message));
  page.on('request', request => {
    if (!request.url().startsWith(client.url + '/')) failures.push('检测到外部请求');
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (['/api/analyze', '/api/operation', '/api/control', '/api/managed', '/api/creation'].includes(path) ||
        path === '/api/personal' && request.postDataJSON().action !== 'get') failures.push(path);
  });
  await page.goto(client.url);
  await page.locator(`#room-grid .room-item[data-room-id="${room.roomId}"] > button.room-card`).click();
  await page.getByRole('button', {name: '个人目标与只读分析'}).click();
  const panel = page.locator('#insight-personal');
  await panel.getByText('本场暂无只读分析记录。').waitFor();
  addRounds(directory, connection, room, evidence, advice, current);
  await panel.getByRole('button', {name: '刷新个人数据'}).click();
  await panel.getByText('本场分析记录（3）').waitFor();
  return {page, panel, room, other, references, advice, revoke: () => center.replaceDevices([], null),
    restrict: () => center.replaceDevices([{...devices[0], controlAccountIds: accountIds.slice(0, 1)}, devices[1]], null)};
}

test('本机加密历史逐轮展示前三条、漏回与当时目标，展开可查完整对象，切场清空', options, async t => {
  const {page, panel, room, other, references} = await fixture(t);
  await page.locator('#analysis-output').getByText('核对本场新增消耗').waitFor();
  await page.locator('#reference-summary').getByText('对象对照表 · 6 项').click();
  const mapping = page.locator('#reference-data');
  const ref = references[0];
  const row = mapping.getByRole('row').filter({hasText: ref.alias});
  for (const id of [ref.accountId, ref.id, ref.projectId]) assert.ok((await row.innerText()).includes(id));
  await row.getByRole('button', {name: '预演启停 ' + ref.alias, exact: true}).click();
  const preview = page.getByRole('dialog', {name: '预演启停'});
  await preview.getByText('分析时开关', {exact: true}).waitFor();
  await preview.getByRole('button', {name: '关闭', exact: true}).click();
  const records = panel.locator('.insight-records details');
  const latest = records.first();
  const list = latest.getByRole('list', {name: '本轮广告建议'});
  await list.waitFor();
  assert.deepEqual(await list.locator('strong').allTextContents(), references.slice(1, 4).map(row => row.alias));
  assert.match(await latest.innerText(), /本轮经营目标 · 实单成本 ¥35\.80\/单 · 出单 42 单/u);
  assert.match(await latest.innerText(), /GPT 漏回.*1 项待补/u);
  assert.match(await list.innerText(), /消耗待核对 <b>样本<\/b> ［已隐藏］/u);
  assert.equal(await list.locator('b, a, button, input').count(), 0);
  assert.equal(await list.getByText('复查条件', {exact: true}).count(), 3);
  const more = latest.getByRole('button', {name: '其他广告建议（2 条）'});
  await more.click();
  await latest.getByRole('button', {name: '待补建议的广告（1 条）'}).click();
  assert.equal(await latest.getByRole('list', {name: '其他广告建议'}).locator('li').count(), 2);
  assert.ok((await latest.getByRole('list', {name: '待补建议的广告'}).innerText()).includes(references[0].alias));
  for (const ref of references) assert.ok(!(await latest.textContent()).includes(ref.accountId));
  const lookup = latest.getByRole('button', {name: '本轮对象对照表（6 项）'});
  await lookup.click();
  const table = latest.getByRole('list', {name: '本轮对象对照表'});
  for (const ref of references) {
    const row = await table.locator('li').filter({hasText: ref.alias}).innerText();
    for (const id of [ref.accountId, ref.id, ref.projectId]) assert.ok(row.includes(id));
  }
  await panel.getByRole('button', {name: '刷新个人数据'}).click();
  await page.locator('#insight-personal[aria-busy="false"]').waitFor();
  assert.equal(await more.getAttribute('aria-expanded'), 'true');
  for (const width of [1440, 880, 390, 320]) {
    await page.setViewportSize({width, height: 760});
    const overflow = await latest.evaluate(node => {
      const controls = [node.ownerDocument.documentElement, node, ...node.querySelectorAll('li,dd,button,span')];
      return controls.filter(row => row.clientWidth && row.scrollWidth > row.clientWidth + 1).map(row => row.className);
    });
    assert.deepEqual(overflow, [], String(width));
  }
  await lookup.click();
  assert.ok(!(await latest.textContent()).includes(references[0].accountId));
  await records.nth(1).locator('summary').click();
  await records.nth(1).getByText(/GPT 漏回.*6 项待补/u).waitFor();
  await records.last().locator('summary').click();
  await records.last().getByText('旧版正文').waitFor();
  assert.equal(await records.last().locator('.insight-advice').count(), 0);
  await page.locator('#desk-switch').selectOption(other.roomId);
  await page.locator(`#desk-room .room-item[data-room-id="${other.roomId}"]`).waitFor();
  assert.equal(await records.count(), 0);
  assert.ok(await page.locator('#analysis-output').isHidden());
  assert.ok(await page.locator('#analysis-references').isHidden());
  assert.ok(!(await mapping.textContent()).includes(ref.accountId));
  const opened = await page.evaluate(async id => (await import('/insights.js')).openRoomAnalysis(id), room.roomId);
  assert.equal(opened, false);
});

test('判断与复查优先展示，行动建议同级保序，明细提示可展开，经验和反例仅供阅读', options, async t => {
  const judgment = '先核对标准单元2。下一轮实单更新后，复查同期成本。';
  const progress = '核算至 15:58:40（3 单），实单成本约 40.00 元/单，比目标高 4.20 元。本场实单 5/42 单，还差 37 单。';
  const material = '广告户1的标准版素材不完整，本轮已省略该户素材。';
  const missing = '本场订单观测距今超过 5 分钟。';
  const example = '反例窗口新增消耗 9.00 元、实单 0 单。';
  const text = [progress + '\n' + judgment,
    '注意事项 · ' + material + missing + '本轮 6 个对象中有 1 条建议缺失。另有 1 条建议无法匹配本轮对象，已忽略。',
    '历史复核 · 保留原判断。采纳经验 1（5 场支持，1 场反例）。',
    '投手经验 · <b>曾暂停智擎项目</b>。' + example + '整场变化无法归因到单个广告或动作。'].join('\n\n');
  const {page, panel, references} = await fixture(t, {text, operatorAccess: true, actions: ['hold', 'wait', 'hold', 'pause', 'pause'],
    legacy: '核算时段内实单为零，无法计算实单成本。调控建议仅供预演。\n\n旧版判断\n\n旧版补充说明。'});
  const latest = panel.locator('.insight-records details').first();
  const output = page.locator('#analysis-output');
  for (const section of [latest, output]) {
    const summary = section.locator('.analysis-summary');
    await summary.getByText(judgment, {exact: true}).waitFor();
    assert.equal(await summary.locator('.analysis-progress').innerText(), progress);
    assert.deepEqual(await summary.locator('.analysis-actions span').allTextContents(),
      ['建议暂停 2 项', '继续观察 1 项', '维持现状 2 项']);
    const visible = await summary.innerText();
    assert.ok(visible.indexOf(judgment) < visible.indexOf(progress));
    assert.ok(visible.includes(missing) && visible.includes('无法匹配本轮对象') && !visible.includes(material));
    assert.match(visible, /历史复核.*5 场支持，1 场反例/u);
    assert.match(visible, /投手经验.*<b>曾暂停智擎项目<\/b>/u);
    assert.equal(await summary.locator('.analysis-counterexample').innerText(), example);
    assert.equal(await summary.locator('.analysis-references-text :is(b, a, input, button)').count(), 0);
    const toggle = summary.getByRole('button', {name: '明细提示（2 条）'});
    await toggle.click();
    assert.ok((await summary.innerText()).includes(material));
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  }
  assert.ok(await latest.locator('.insight-record-body > .analysis-summary:first-child').isVisible());
  assert.ok(await panel.locator('.insight-editor > .insight-history:first-child').isVisible());
  const aliases = (...indices) => indices.map(index => references[index].alias);
  for (const section of [latest, page.locator('#analysis-advice')]) {
    const list = name => section.getByRole('list', {name}).locator('strong').allTextContents();
    assert.deepEqual(await list('本轮广告建议'), aliases(4, 5, 2));
    await section.getByRole('button', {name: '其他广告建议（2 条）'}).click();
    assert.deepEqual(await list('其他广告建议'), aliases(1, 3));
  }
  await latest.getByRole('button', {name: '本轮对象对照表（6 项）'}).click();
  const table = latest.getByRole('list', {name: '本轮对象对照表'});
  assert.deepEqual(await table.locator('strong').allTextContents(), aliases(0, 1, 2, 3, 4, 5));
  await panel.getByRole('button', {name: '刷新个人数据'}).click();
  await page.locator('#insight-personal[aria-busy="false"]').waitFor();
  for (const section of [latest, output]) assert.ok((await section.innerText()).includes(material));
  const oldest = panel.locator('.insight-records details').last();
  await oldest.locator('summary').click();
  await oldest.getByText('旧版判断').waitFor();
  assert.equal(await oldest.locator('.insight-record-text').textContent(), '旧版判断\n\n旧版补充说明。');
  assert.match(await oldest.innerText(), /实单为零，无法计算实单成本。调控建议仅供预演。/u);
  await page.getByRole('tab', {name: '智擎项目', exact: true}).click();
  const feed = page.locator('#activity-list [data-kind="analysis"] summary').first();
  await feed.getByText(judgment, {exact: true}).waitFor();
  await feed.click();
  await feed.getByText(progress).waitFor();
  assert.equal(await feed.locator('.activity-reason').textContent(), text);
  await feed.click();
  await feed.getByText(judgment, {exact: true}).waitFor();
});

test('完整授权下可见投手经验和反例，撤回一户调控权限后同时更新两处历史及本场动态', options, async t => {
  const judgment = '先观察。待实单回传后，按相同截止时间核对新增消耗。';
  const report = '核算至 15:58:40（5 单），实单成本约 24.69 元/单，比目标低 11.11 元。本场实单 5/42 单，还差 37 单。';
  const operator = '投手经验 · 第 1 版，按本场条件评分 70 分。GPT 参考了这条经验。反例窗口新增消耗 27.00 元、实单 0 单。';
  const text = report + '\n' + judgment + '\n\n历史复核 · 保留原判断。\n\n' + operator;
  const {page, panel, restrict} = await fixture(t, {text, operatorAccess: true});
  const output = page.locator('#analysis-output');
  const latest = panel.locator('.insight-records details').first();
  for (const region of [latest, output]) {
    await region.getByText('GPT 已参考', {exact: true}).waitFor();
    assert.match(await region.innerText(), /按本场条件 70 分 · 第 1 版/u);
    assert.deepEqual(await region.locator('.analysis-values strong').allTextContents(), ['24.69 元/单', '5/42 单']);
    assert.equal(await region.locator('.analysis-counterexample').innerText(), '反例窗口新增消耗 27.00 元、实单 0 单。');
  }
  restrict();
  for (const region of [output, latest]) {
    await region.locator('.analysis-counterexample').waitFor({state: 'detached', timeout: 16_000});
    await region.getByText(judgment, {exact: true}).waitFor();
    assert.match(await region.innerText(), /历史复核 · 保留原判断/u);
    assert.doesNotMatch(await region.textContent(), /投手经验|按本场条件|GPT 已参考|反例窗口/u);
  }
  await page.getByRole('tab', {name: '智擎项目', exact: true}).click();
  const feed = page.locator('#activity-list [data-kind="analysis"] summary').first();
  await feed.getByText(judgment, {exact: true}).waitFor();
  await feed.click();
  await feed.getByText(report).waitFor();
  assert.equal(await feed.locator('.activity-reason').textContent(), text.split('\n\n投手经验')[0]);
});

test('只读设备打开旧报告不渲染投手操作经验', options, async t => {
  const {page, panel} = await fixture(t, {text: '本场独立判断。\n\n投手经验 · 反例窗口新增消耗 27.00 元、实单 0 单。'});
  for (const region of [page.locator('#analysis-output'), panel]) {
    await region.getByText('本场独立判断。', {exact: true}).waitFor();
    assert.doesNotMatch(await region.textContent(), /投手经验|反例窗口/u);
  }
});

test('单次建议核对完整对照表，匿名展示，隐藏不匹配及已撤回的回执', options, async t => {
  const {page, references, advice} = await fixture(t);
  const result = await page.evaluate(async ({references, advice}) => {
    const {renderAdvice} = await import('/insights.js');
    const node = globalThis.document.getElementById('analysis-advice');
    renderAdvice(advice, references, '本场观察实单变化');
    const content = node.textContent;
    const visible = node.querySelectorAll('li').length;
    renderAdvice(advice, references.slice(1), '本场观察实单变化');
    const mismatch = node.textContent;
    renderAdvice(null);
    return {content, visible, mismatch, hidden: node.hidden && !node.childElementCount};
  }, {references, advice});
  assert.equal(result.visible, 3);
  assert.match(result.content, /本轮经营目标 · 本场观察实单变化/u);
  assert.match(result.content, /其他广告建议（2 条）/u);
  assert.doesNotMatch(result.content, /\d{7,}/u);
  assert.match(result.mismatch, /无法核实/u);
  assert.doesNotMatch(result.mismatch, /样本|经营目标/u);
  assert.equal(result.hidden, true);
});

test('收起分析后设备撤权，重新展开不会先展示缓存记录', options, async t => {
  const {page, panel, revoke} = await fixture(t);
  const toggle = page.getByRole('button', {name: '个人目标与只读分析', exact: true});
  await panel.getByRole('button', {name: '本轮对象对照表（6 项）'}).click();
  await toggle.click();
  const history = panel.locator('.insight-records');
  assert.equal(await history.textContent(), '');
  await history.evaluate(node => {
    const observer = new MutationObserver(changes => {
      if (changes.some(change => change.addedNodes.length)) node.dataset.reused = 'true';
    });
    observer.observe(node, {childList: true});
  });
  revoke();
  await toggle.click();
  await panel.getByText(/无法核实当前设备授权|授权目录暂不可用|设备授权无效/u).waitFor();
  assert.equal(await history.getAttribute('data-reused'), null);
  assert.equal(await history.textContent(), '');
  assert.equal(await panel.getByRole('checkbox').count(), 0);
  for (const id of ['analysis-output', 'analysis-advice', 'reference-data']) {
    assert.equal(await page.locator('#' + id).textContent(), '');
  }
});
