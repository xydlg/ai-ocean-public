import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../src/orgalpha/center-activity-store.mjs';
import {startClient} from '../src/orgalpha/client.mjs';
import {callCenter, centerState} from '../src/orgalpha/client-center.mjs';
import {centerConnection} from '../src/orgalpha/client-config.mjs';
import {createKnowledgeActivity} from '../src/orgalpha/knowledge-activity.mjs';
import {createOperatorCatalog} from '../src/orgalpha/operator-catalog.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {createRoster} from '../src/orgalpha/roster.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';
import {testOutput} from './test-output.mjs';

const root = join(testOutput, 'web');
const minute = 60_000;
const ids = demoAccounts.map(row => row.accountId);
const pair = ids.slice(0, 2);
const sequences = {action: 'operatorLessons', view: 'sequences'};
const strategies = {action: 'operatorLessons', view: 'strategies'};
const button = (root, name) => root.getByRole('button', {name, exact: true});
const click = (root, name) => button(root, name).click();
const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');

async function workspace(t) {
  await mkdir(root, {recursive: true, mode: 0o700});
  const directory = await mkdtemp(join(root, 'browser-'));
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  resources.defer(() => rm(directory, {recursive: true, force: true, maxRetries: 5}));
  const tokens = new Map(['owner', 'viewer', 'writer'].map(id => [id, randomBytes(32).toString('base64url')]));
  const devices = [...tokens].map(([id, token]) => ({id, accountIds: ids, tokenHash: createHash('sha256').update(token).digest('hex')}));
  const openedAt = Math.floor(Date.now() / 1000) * 1000 - 21 * minute;
  const sources = await startDemoSources({now: Date.now, openedAt, standalone: true});
  resources.defer(sources.close);
  const service = await startCenter({directory: join(directory, 'center'), devices, adminDeviceIds: ['owner'],
    ocean: sources.ocean, collectionAccountIds: ids, adScope: 'account', anchorLabels: demoAnchorLabels, intervalMs: 3_600_000});
  resources.defer(service.close);
  await service.center.tick();
  service.center.watch('owner', ids, ids);
  await service.center.tick();
  const connection = centerConnection(service.url, tokens.get('owner'));
  const request = async request => (await callCenter(connection, '/api/control',
    {action: 'workspace', domain: 'knowledge', request}, AbortSignal.timeout(5000))).data;
  async function grant(deviceId, accountIds, contribution) {
    const {version, operators} = await request({action: contribution ? 'agentPermissions' : 'permissions'});
    const {confirmation} = operators.find(item => item.deviceId === deviceId);
    await request({action: contribution ? 'agentGrant' : 'grant', deviceId, accountIds, version, confirmation});
  }
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  resources.defer(() => browser.close());

  async function open(id) {
    const client = await startClient({directory: join(directory, id), port: 0, centerUrl: service.url,
      token: tokens.get(id), gptSource: 'local'});
    resources.defer(client.close);
    const page = await browser.newPage({locale: 'zh-CN', viewport: {width: 1440, height: 930}, serviceWorkers: 'block'});
    page.setDefaultTimeout(8000);
    const errors = [], reads = [];
    resources.defer(async () => {
      await page.close();
      assert.deepEqual(errors, []);
    });
    const url = client.url + '/api/learning';
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', req => {
      const {origin, pathname} = new URL(req.url());
      if (origin !== client.url) errors.push('非本机请求');
      if (req.method() !== 'POST') return;
      if (req.url() !== url) {
        if (!['/api/workspace', '/api/modes'].includes(pathname)) errors.push(pathname);
        return;
      }
      const input = req.postDataJSON();
      reads.push(input);
      if (!['central', 'agentOverview', 'operatorLessons'].includes(input.action)) errors.push(input.action);
      if (input.action === 'operatorLessons' && !['sequences', 'strategies'].includes(input.view)) errors.push(input.view);
    });
    await page.goto(client.url);
    const dialog = page.locator('#learning-dialog'), panel = dialog.locator('#learning-content');
    async function read(activate, action) {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === url && r.request().postDataJSON().action === action), activate(),
      ]);
      const result = await response.json();
      assert.equal(response.status(), 200, JSON.stringify(result.error));
      await dialog.locator('#learning-content[aria-busy="false"]').waitFor();
      assert.equal(await panel.getAttribute('data-ready'), 'true', await dialog.locator('#learning-message').textContent());
      if (action === 'operatorLessons') {
        assert.partialDeepStrictEqual(result, {source: 'ad', scope: 'room', ok: true});
        assert.doesNotMatch(await panel.textContent(), /实单|元\/单|订单|\d 单|未执行|NaN|undefined|测试操作人|测试对象|targetId|objectId/u);
      }
      return result;
    }
    const submit = (name, root = dialog) => read(() => click(root, name), 'operatorLessons');
    const select = (name, value) => read(() => panel.getByRole('combobox', {name, exact: true}).selectOption(value), 'operatorLessons');
    const enter = async () => {
      await read(() => page.locator('#open-learning').click(), 'central');
      return submit('团队 AI 经验');
    };
    return {page, dialog, panel, read, submit, select, enter, reads};
  }
  return {open, grant, service, connection, openedAt};
}

test('查看权限独立于贡献权限，空数据可切换两种决策视图并保留原有团队页面', async t => {
  const {open, grant} = await workspace(t);
  await grant('viewer', pair, false);
  await grant('writer', pair, true);
  const viewer = await open('viewer');
  const {panel, reads} = viewer;
  const first = await viewer.enter();
  assert.equal(first.total, 0);
  assert.deepEqual(reads, [{action: 'central'}, {action: 'agentOverview'}, sequences]);
  assert.match(await panel.innerText(), /只读.*广告归因付费次数.*暂无可核实的操作记录/su);
  assert.equal(await button(panel, '手动补传').count(), 0);
  assert.equal((await viewer.submit('决策归纳')).total, 0);
  assert.deepEqual(reads.at(-1), strategies);
  await click(panel, '经验验证');
  assert.match(await panel.innerText(), /暂无可查看的经验/u);
  await click(panel, '模型表现');
  assert.match(await panel.innerText(), /暂无可评估的模型决策/u);
  await click(panel, '投手实战');
  assert.equal(await button(panel, '决策归纳').getAttribute('aria-pressed'), 'true');
  const writer = await open('writer');
  await writer.read(() => writer.page.locator('#open-learning').click(), 'agentOverview');
  assert.match(await writer.panel.innerText(), /暂无团队经验读取权限/u);
  assert.doesNotMatch(await writer.dialog.textContent(), /投手实战|决策回放|决策归纳/u);
  assert.deepEqual(writer.reads, [{action: 'agentOverview'}]);
});

async function archive({service, connection, openedAt}) {
  const {accounts, health} = await centerState(connection, AbortSignal.timeout(5000), 'summary');
  const {db} = service;
  const archive = createAdArchive(db), logs = createActivityStore(db);
  let clock;
  const now = () => clock;
  const roster = createRoster({db, now, anchorLabels: demoAnchorLabels});
  const catalog = createOperatorCatalog({db, now, roster, activity: createKnowledgeActivity({db})});
  function add(days, accountIds, result) {
    const {host} = demoAccounts.find(item => item.accountId === accountIds[0]);
    const startedAt = openedAt - days * 86_400_000, endedAt = startedAt + 85 * minute;
    const room = {company: 'orgalpha', roomId: String(697500 + days), accountIds, startedAt, anchorId: host.anchorId,
      awemeId: host.awemeId, anchorName: host.name, endedAt: null, status: 'LIVING', adEligible: true};
    const objects = ['690241', '690242'];
    const detail = {marketing: objects.map(id => ({id, awemeId: room.awemeId, projectId: '690240'}))};
    logs.remember(room, accountIds[0], detail, startedAt + minute);
    const log = (m, i, change, suffix) => ({at: startedAt + m * minute, operator: '测试操作人' + suffix, title: '修改',
      objectType: '单元', objectId: objects[i], objectName: '测试对象', changes: [change]});
    const steps = result === 'missing' ? Array.from({length: 106}, (_, i) => log(2 + i / 4, 0, '出价: 32 -> 30', i)) :
      result === 'zero' ? [log(40.5, 0, '出价: 27 -> 30', '')] :
        [log(40.5, 0, '出价: 27 -> 30', ''), log(44.5, 1, '日预算: 550 -> 620', ''), log(48.5, 0, '出价: 30 -> 32', '')];
    const targets = result === 'zero' ? {targetCostFen: null, targetCount: null} : {targetCostFen: 210, targetCount: 121};
    function record(m, ended) {
      clock = ended ? endedAt + 16 * minute : startedAt + m * minute;
      const first = Math.min(m, result === 'zero' ? 41 : 49), rest = m - first;
      const fen = first * 175 + rest * 240;
      const paid = first + rest * (result === 'positive' ? 2 : result === 'zero' ? 0 : 1);
      const sample = {...room, observedAt: clock, adSamples: accountIds.map(accountId => ({accountId, at: clock, fen, paid}))};
      if (ended) {
        Object.assign(sample, {status: 'END', endedAt});
        for (const [i, id] of accountIds.entries()) logs.save(sample, id, i ? [] : steps,
          {through: endedAt - 1, reconciled: clock, last: clock, status: 'ok', complete: true});
      }
      sample.orderAnalysis = resolveOrderAnalysis(sample, {mode: 'ad', adScope: 'room', ...targets}, clock);
      assert.equal(sample.orderAnalysis.source, 'ad');
      if (ended) archive.record([sample], clock);
      catalog.record({company: 'orgalpha', asOf: clock, health: {...health, directoryAt: clock}, accounts, rooms: [sample]});
    }
    if (result !== 'missing') {
      const short = result === 'short';
      for (let m = short ? 35 : 6; m <= (short ? 55 : 82); m++) record(m, false);
    }
    record(85, true);
  }
  add(8, pair, 'missing');
  add(7, pair, 'missing');
  add(6, pair, 'zero');
  add(5, pair, 'short');
  add(4, ids.slice(2), 'negative');
  add(3, pair, 'negative');
  add(2, pair, 'positive');
}

async function layout({page, dialog}, name) {
  for (const width of [320, 390, 768, 851, 1024, 1440]) {
    await page.setViewportSize({width, height: 914});
    const overflow = await dialog.evaluate(root => [root, ...root.querySelectorAll(
      'summary, details, button, td, li, dt, dd, .learning-practice-tools, .learning-practice-counts, #learning-content')]
      .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1)
      .map(node => [node.tagName, node.className, node.innerText.slice(0, 60)]));
    assert.deepEqual(overflow, [], '宽度 ' + width + ' · ' + JSON.stringify(overflow));
    if (width === 390 || width === 1440) await dialog.screenshot({path: join(root, name + '-' + width + '.png')});
  }
}

test('广告归因决策按整组核对步骤、五档读数和分步增量，按正反例、风险和观察跨页筛查', async t => {
  const env = await workspace(t);
  await archive(env);
  const desk = await env.open('owner');
  const {panel, reads, submit, select} = desk;
  const first = await desk.enter();
  assert.deepEqual(reads.at(-1), sequences);
  assert.deepEqual([first.total, first.coverage.actions], [217, 225]);
  assert.deepEqual(await panel.locator('.learning-practice-counts dd').allTextContents(), ['225 笔', '217 组', '4 组', '1 组', '212 组']);
  const entries = panel.locator('.learning-sequence'), entry = entries.first();
  assert.equal(await entries.count(), 20);
  assert.match(await entry.innerText(), /放量.*正例.*改善信号.*操作前 ¥17\.50 · 10 次.*操作中 ¥15\.75 · 9 次 · 9 分.*操作后 ¥24\.00 · 20 次/su);
  await entry.locator('summary').click();
  const table = entry.getByRole('table', {name: '整场同期消耗与广告归因付费次数'});
  await table.waitFor();
  assert.deepEqual(await table.locator('th').allTextContents(), ['前后时长', '操作前', '操作中', '操作后', '证据']);
  assert.deepEqual((await table.locator('tbody tr td:first-child').allTextContents()).map(s => parseInt(s, 10)), [3, 5, 10, 20, 30]);
  const primary = table.locator('tbody tr').filter({hasText: '主时段'});
  assert.match(await primary.innerText(), /1\.75 元\/次.*¥15\.75 · 9 次.*1\.20 元\/次/su);
  assert.doesNotMatch(await primary.locator('td').nth(2).innerText(), /元\/次/u);
  assert.deepEqual(await entry.locator('.learning-changes li .learning-stack strong').allTextContents(),
    ['第 1 步 · 对象 1', '第 2 步 · 对象 2', '第 3 步 · 对象 1']);
  assert.match(await entry.innerText(), /广告目标.*2\.10 元\/次 · 121 次.*上调出价.*上调预算.*上调出价.*分步实测.*第 2 步前.*累计消耗 ¥7\.00，新增广告归因付费 4 次.*第 3 步前.*累计消耗 ¥14\.00，新增广告归因付费 8 次/su);
  assert.doesNotMatch(await panel.textContent(), /标注|测试操作人|测试对象|69024[012]|实单|元\/单|订单|\d 单/u);
  await layout(desk, 'sequence');
  await entries.nth(4).locator('summary').click();
  const zero = entries.nth(4);
  await zero.locator('table').waitFor();
  assert.match(await zero.innerText(), /广告目标.*未设置.*零次付费，暂无付费成本/su);
  await submit('下一页');
  assert.deepEqual(reads.at(-1), {...sequences, offset: 20});
  assert.match(await entry.innerText(), /仅观察.*信号待核.*证据不足.*缺少读数/su);
  await entry.locator('summary').click();
  await entry.locator('table').waitFor();
  assert.doesNotMatch(await entry.innerText(), /¥0\.00| 0 次/u);
  await submit('上一页');
  assert.deepEqual(reads.at(-1), sequences);
  await submit('仅风险信号');
  assert.deepEqual(reads.slice(-4), [0, 50, 100, 150].map(offset => ({...sequences, limit: 50, offset})));
  assert.equal(await entries.count(), 1);
  assert.match(await entry.innerText(), /放量.*仅观察.*风险信号 · 不计票.*短时观察/su);
  assert.doesNotMatch(await entry.innerText(), /反例/u);
  assert.match(await panel.innerText(), /已筛查 200 \/ 217/u);
  await submit('继续筛查');
  assert.deepEqual(reads.at(-1), {...sequences, limit: 50, offset: 200});
  assert.match(await panel.innerText(), /共 1 组回放/u);
  await submit('只看正例');
  assert.equal(await entries.count(), 1);
  await submit('只看反例');
  assert.equal(await entries.count(), 3);
  await select('决策类型', 'scale');
  assert.equal(await entries.count(), 3);
  await submit('只看未计票');
  assert.equal(await entries.count(), 1);
  await submit('清空筛选');
  await select('证据质量', 'observed');
  assert.deepEqual(reads.at(-1), {...sequences, quality: 'observed'});
  await select('直播阶段', 'late');
  assert.match(await panel.innerText(), /没有符合条件的决策回放/u);
  await submit('清空筛选');
  await select('操作类型', 'mixed');
  assert.equal(await entries.count(), 4);
  await select('主播', demoAccounts[2].host.awemeId);
  assert.deepEqual(reads.at(-1), {...sequences, kind: 'mixed', awemeId: demoAccounts[2].host.awemeId});
  assert.equal(await entries.count(), 1);
  await desk.page.setViewportSize({width: 320, height: 760});
  await click(panel, '筛选 2');
  await select('证据质量', 'comparable');
  assert.deepEqual(reads.at(-1), {...sequences, kind: 'mixed', awemeId: demoAccounts[2].host.awemeId, quality: 'comparable'});
  assert.equal(await button(panel, '筛选 3').getAttribute('aria-expanded'), 'true');
  await click(panel, '筛选 3');
  assert.ok(await panel.locator('.learning-filter-options').isHidden());
});

test('跨主播归纳可按反例回放对应决策，撤回场次后单独提示缺证，筛选随视图分开保存', async t => {
  const env = await workspace(t);
  await archive(env);
  const desk = await env.open('owner');
  const {panel, reads, submit, select} = desk;
  await desk.enter();
  const data = await submit('跨主播归纳');
  assert.deepEqual(reads.at(-1), {...strategies, scope: 'team'});
  assert.equal(data.total, 1);
  const lesson = panel.locator('.learning-strategy');
  assert.match(await lesson.innerText(), /跨主播.*放量.*改善信号 1 组.*风险信号 3 组.*正例 1 票.*反例 2 票.*未计票 1 组/su);
  await lesson.locator('summary').click();
  await lesson.getByText(data.rows[0].nextCheck, {exact: true}).waitFor();
  assert.match(await lesson.innerText(), /下次验证.*跨主播仅提示共性风险/su);
  const evidence = lesson.locator('.learning-pattern-evidence > li:visible');
  assert.equal(await evidence.count(), 4);
  await lesson.getByRole('checkbox', {name: '只看反例'}).check();
  assert.equal(await evidence.count(), 2);
  const item = data.rows[0].evidence.find(row => row.outcome === 'against');
  const detail = await submit('查看回放', evidence.first());
  assert.deepEqual(reads.at(-1), {...sequences, roomId: item.roomId, limit: 50});
  assert.equal(detail.rows[0].id, item.episodeId);
  assert.deepEqual(detail.rows[0].checkpoints.map(point => point.payments), [4, 8]);
  assert.match(await evidence.first().innerText(), /反例.*第 3 步 · 对象 1.*¥15\.75 · 9 次/su);
  await layout(desk, 'evidence');
  await click(evidence.first(), '收起回放');
  createAdArchive(env.service.db).record([{roomId: item.roomId, status: 'END', conflict: true}], Date.now());
  assert.equal((await submit('查看回放', evidence.first())).total, 0);
  assert.match(await evidence.first().innerText(), /原决策证据缺失或已变化/u);
  assert.equal(await evidence.first().locator('.learning-changes').count(), 0);
  await submit('查看回放', evidence.last());
  await evidence.last().locator('.learning-changes').waitFor();
  await submit('清空筛选');
  await select('归纳级别', 'observation');
  assert.deepEqual(reads.at(-1), {...strategies, tier: 'observation'});
  await submit('决策回放');
  await select('证据质量', 'observed');
  assert.deepEqual(reads.at(-1), {...sequences, quality: 'observed'});
  await submit('决策归纳');
  assert.deepEqual(reads.at(-1), {...strategies, tier: 'observation'});
  await submit('清空筛选');
  await submit('有正例');
  assert.match(await lesson.first().innerText(), /正例 1 票/u);
  await submit('有反例');
  assert.match(await lesson.first().innerText(), /反例 [1-9] 票/u);
  await submit('有风险信号');
  assert.match(await lesson.first().innerText(), /风险信号 [1-9] 组/u);
  await submit('有观察记录');
  assert.match(await lesson.first().innerText(), /未计票 [1-9]/u);
});

test('普通只读设备仅查看授权完整的户组，撤权后关闭知识库并清空已展开的证据', async t => {
  const env = await workspace(t);
  await archive(env);
  await env.grant('viewer', pair, false);
  const desk = await env.open('viewer');
  const {panel, submit, dialog} = desk;
  const first = await desk.enter();
  assert.equal(first.total, 216);
  assert.ok(first.sources.every(row => row.awemeId === demoAccounts[0].host.awemeId));
  const data = await submit('决策归纳');
  assert.ok(data.rows.length && data.rows.every(row => row.scope === 'personal'));
  assert.ok(data.sources.every(row => row.awemeId === demoAccounts[0].host.awemeId));
  const strategy = panel.locator('.learning-strategy').first();
  await strategy.locator('summary').click();
  await submit('查看回放', strategy.locator('li').first());
  await strategy.locator('.learning-changes').waitFor();
  assert.doesNotMatch(await panel.innerText(), /手动补传|标注|开启自动归集|测试操作人|测试对象/u);
  await env.grant('viewer', [], false);
  await dialog.waitFor({state: 'hidden', timeout: 16_000});
  assert.equal(await panel.textContent(), '');
  assert.equal(await desk.page.locator('#open-learning').isHidden(), true);
});
