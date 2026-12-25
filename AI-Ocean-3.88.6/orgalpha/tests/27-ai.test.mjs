import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../src/orgalpha/center-activity-store.mjs';
import {createAnalysisHistory, startClient} from '../src/orgalpha/client.mjs';
import {analysisRequest, analysisRequestContent, authorizeAnalysisResult, collectAnalysis,
  historyIdentity, loadAnalysisReferences} from '../src/orgalpha/client-analysis.mjs';
import {callCenter, centerState} from '../src/orgalpha/client-center.mjs';
import {centerConnection, deviceScope} from '../src/orgalpha/client-config.mjs';
import {createKnowledgeActivity} from '../src/orgalpha/knowledge-activity.mjs';
import {createKnowledgeSync, knowledgeRole} from '../src/orgalpha/knowledge-sync.mjs';
import {createOperatorCatalog} from '../src/orgalpha/operator-catalog.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {createRoster} from '../src/orgalpha/roster.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';
import {testOutput} from './test-output.mjs';

const root = join(testOutput, 'ai');
const ids = demoAccounts.map(row => row.accountId), pair = ids.slice(0, 2);
const {roomId} = demoAccounts[0].host;
const minute = 60_000;
const input = analysisRequest({roomId, model: 'analysis-27', accountIds: pair, history: true});
const targets = {targetCostFen: 2200, targetCount: 24};

async function local(t, elapsed = 18) {
  await mkdir(root, {recursive: true, mode: 0o700});
  const home = await mkdtemp(join(root, 'local-'));
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  resources.defer(() => rm(home, {recursive: true, force: true, maxRetries: 5}));
  const secrets = new Map(['admin', 'reader'].map(id => [id, randomBytes(32).toString('base64url')]));
  const devices = [...secrets].map(([id, token]) => ({
    id, accountIds: ids, tokenHash: createHash('sha256').update(token).digest('hex'),
  }));
  const openedAt = Math.floor(Date.now() / 1000) * 1000 - elapsed * minute;
  const sources = await startDemoSources({now: Date.now, openedAt, standalone: true});
  resources.defer(sources.close);
  const service = await startCenter({directory: join(home, 'center'), port: 0, host: '127.0.0.1',
    devices, adminDeviceIds: ['admin'], collectionAccountIds: ids, adScope: 'account', ocean: sources.ocean,
    anchorLabels: demoAnchorLabels, intervalMs: 3_600_000});
  resources.defer(service.close);
  await service.center.tick();
  service.center.watch('admin', ids, ids);
  await service.center.tick();
  const connection = centerConnection(service.url, secrets.get('admin'));
  const reader = centerConnection(service.url, secrets.get('reader'));
  const signal = AbortSignal.timeout(30_000);
  const readState = (detail, active, budget) => centerState(reader, active, detail, budget);
  const sync = createKnowledgeSync({connection: reader, scope: deviceScope(reader, 'learning'), lifetime: signal});
  async function workspace(domain, request) {
    const response = await callCenter(connection, '/api/control', {action: 'workspace', domain, request}, signal);
    return response.data;
  }
  async function grant(accountIds) {
    const {version, operators} = await workspace('knowledge', {action: 'permissions'});
    const {deviceId, confirmation} = operators.find(row => row.deviceId === 'reader');
    await workspace('knowledge', {action: 'grant', deviceId, confirmation, version, accountIds});
  }
  await workspace('orderSettings', {action: 'save', mode: 'ad', ...targets});
  await service.center.tick();
  const requests = channel('http.server.request.start');
  const port = Number(new URL(service.url).port);
  let controls = 0;
  const observe = ({request}) => {
    if (request.socket.localPort === port && request.url === '/api/control') controls++;
  };
  requests.subscribe(observe);
  resources.defer(() => requests.unsubscribe(observe));
  async function client() {
    const result = await startClient({directory: join(home, 'client'), port: 0, centerUrl: service.url,
      token: secrets.get('reader'), gptSource: 'local'});
    resources.defer(result.close);
    return result.url;
  }
  return {grant, workspace, service, openedAt, connection, signal, sync, readState, client, resources, requests: () => controls};
}

async function recordHistory({service, openedAt, connection}, weak = false) {
  const {accounts, health} = await centerState(connection, AbortSignal.timeout(5000), 'summary');
  const {db} = service;
  const archive = createAdArchive(db), logs = createActivityStore(db);
  let at;
  const now = () => at;
  const roster = createRoster({db, now, anchorLabels: demoAnchorLabels});
  const catalog = createOperatorCatalog({db, now, roster, activity: createKnowledgeActivity({db})});
  function add(roomId, days, accountIds, improved, goal, late) {
    const {host} = demoAccounts.find(row => row.accountId === accountIds[0]);
    const startedAt = openedAt - days * 86_400_000;
    const endedAt = startedAt + 45 * minute;
    const checkedAt = late ? openedAt + minute : endedAt + 16 * minute;
    const room = {company: 'orgalpha', roomId, anchorId: host.anchorId, awemeId: host.awemeId, anchorName: host.name,
      accountIds, startedAt, endedAt: null, status: 'LIVING', adEligible: true};
    const objects = ['7665212', '7665213'];
    logs.remember(room, accountIds[0], {marketing: objects.map(id => ({id, awemeId: host.awemeId}))}, startedAt + minute);
    const edits = ['修改 出价: 20 -> 22', '修改 出价: 22 -> 24', '修改 预算: 700 -> 800'];
    const actions = edits.map((edit, i) => ({at: startedAt + (12 + 4 * i) * minute + 30_000,
      operator: '测试投手', title: '修改', objectType: '单元', objectId: i === 2 ? objects[1] : objects[0],
      objectName: '测试单元', changes: [edit]}));
    function record(m, closed) {
      at = closed ? checkedAt : startedAt + m * minute;
      const count = m <= 22 ? Math.floor(m / 5) : 4 + Math.floor((m - 22) / (improved ? 2 : 10));
      const sample = {...room, observedAt: at, adSamples: accountIds.map((accountId, i) =>
        ({accountId, at, fen: i ? 0 : m * 300, paid: i ? 0 : count}))};
      if (closed) {
        Object.assign(sample, {status: 'END', endedAt});
        for (const [i, id] of accountIds.entries()) {
          logs.save(sample, id, i ? [] : actions, {status: 'ok', through: endedAt - 1, last: at, reconciled: at});
        }
      }
      sample.orderAnalysis = resolveOrderAnalysis(sample, {mode: 'ad', adScope: 'account', ...goal}, at);
      assert.equal(sample.orderAnalysis.source, 'ad');
      if (closed) archive.record([sample], at);
      catalog.record({company: 'orgalpha', asOf: at, health: {...health, directoryAt: at}, accounts, rooms: [sample]});
    }
    for (let m = 0; m <= 44; m += 2) record(m, false);
    record(45, true);
  }
  add('7665301', 10, pair, true, targets, false);
  if (weak) {
    add('7665302', 9, ids.slice(2), false, targets, false);
    return;
  }
  add('7665302', 9, pair, false, targets, false);
  add('7665303', 8, pair, true, targets, false);
  add('7665304', 7, pair, true, targets, false);
  add('7665305', 6, ids.slice(2), true, targets, false);
  add('7665306', 5, ids.slice(2), true, targets, false);
  add('7665307', 4, pair, true, {...targets, targetCount: 25}, false);
  add('7665308', 3, pair, true, {...targets, targetCostFen: 2100}, false);
  add('7665310', 2, pair.slice(0, 1), true, targets, false);
  add('7665309', 1, pair, true, targets, true);
}

test('开场只读分析仅经明示同意查询，核对同户组与跨主播成熟归纳，模型输入保留匿名反例、整组读数与顺序', async t => {
  const work = await local(t);
  const {grant, readState, sync, signal, requests} = work;
  await recordHistory(work);
  await grant(ids);
  const raw = await collectAnalysis(readState, input, signal, Date.now);
  assert.equal(raw.sample.orderAnalysis.source, 'ad');
  const initial = await readState('summary', signal);
  assert.equal(historyIdentity(initial, input, Date.now()), raw.roomIdentity);
  const permission = createAnalysisHistory();
  permission.authorize(knowledgeRole(initial));
  const access = permission.readSignal, before = requests();
  for (const allowed of [false, undefined, 'true', 1]) {
    assert.equal(await loadAnalysisReferences(sync, raw, allowed, signal, access), raw);
  }
  const partial = await collectAnalysis(readState, {...input, accountIds: pair.slice(0, 1)}, signal, Date.now);
  assert.equal(await loadAnalysisReferences(sync, partial, true, signal, access), partial);
  assert.equal(requests(), before);
  const evidence = await loadAnalysisReferences(sync, raw, true, signal, access, {...input, crossAccount: true});
  assert.equal(requests() - before, 4);
  const request = analysisRequestContent(evidence);
  assert.match(request.instructions, /跨主播归纳仅提示本企业共性风险/u);
  assert.match(request.instructions, /元\/次/u);
  const data = JSON.parse(request.input), lessons = data.投手经验;
  assert.partialDeepStrictEqual(data.orderAnalysis, {source: 'ad', scope: 'room', ...targets});
  assert.doesNotMatch(request.input, /实单|订单观测|测试投手|测试单元|76653\d{2}|766521[23]|roomId|anchorId|episodeId|accountId|awemeId|deviceId|orders/u);
  for (const id of ids) assert.ok(!request.input.includes(id));
  assert.equal(lessons.length, 2);
  assert.partialDeepStrictEqual(lessons[0], {范围: '同主播', 操作组数: 4, 支持数: 3, 反例数: 1, 阶段: '开场'});
  assert.partialDeepStrictEqual(lessons[1], {范围: '跨主播', 操作组数: 6, 主播数: 2, 等级: '稳定'});
  assert.match(lessons[1].用途, /仅提示.*不能推断本主播效果/u);
  const [risk, benefit] = lessons[0].案例;
  assert.deepEqual([risk.结果, benefit.结果], ['反例', '支持']);
  assert.equal(lessons.flatMap(row => row.案例).filter(item => item.结果 === '反例').length, 1);
  assert.deepEqual(risk.对象顺序, [1, 1, 2]);
  assert.deepEqual(risk.操作.map(row => row.动作), ['提高出价', '提高出价', '增加预算']);
  assert.deepEqual(risk.主窗口.中段, {时长秒: 600, 消耗分: 3000, 广告归因付费次数: 2});
  assert.deepEqual(risk.操作间读数.map(row => [row.笔次, row.中段已过秒, row.中段累计消耗分, row.中段累计广告归因付费次数]),
    [[2, 240, 1200, 1], [3, 480, 2400, 2]]);
  assert.equal(risk.主窗口.后段.广告归因付费次数, 1);
  assert.equal(benefit.主窗口.后段.广告归因付费次数, 5);
  await request.beforeSend(signal);
  const latest = await readState('summary', signal);
  const approved = authorizeAnalysisResult(latest, {...input, crossAccount:true}, evidence, {text: '核对同期消耗。'});
  assert.match(approved.text, /投手经验 · 优先复查反例/u);
  assert.doesNotMatch(approved.text, /76653|测试投手|测试单元|2200|2400/u);
  await grant([]);
  const revoked = await readState('summary', signal);
  await assert.rejects(request.beforeSend(signal), {status: 409});
  assert.throws(() => authorizeAnalysisResult(revoked, {...input, crossAccount:true}, evidence, approved), {status: 409});
  assert.equal(await loadAnalysisReferences(sync, raw, true, signal, access), raw);
  permission.authorize(knowledgeRole(revoked));
  assert.ok(access.aborted);
  await grant(pair);
  const restored = await readState('summary', signal);
  permission.authorize(knowledgeRole(restored));
  assert.throws(() => authorizeAnalysisResult(restored, input, evidence, approved), {status: 409});
  const current = await collectAnalysis(readState, input, signal, Date.now);
  const localOnly = await loadAnalysisReferences(sync, current, true, signal, permission.readSignal);
  assert.deepEqual(localOnly.operatorLessons.map(row => row.范围), ['同主播']);
  await work.workspace('orderSettings', {action: 'save', mode: 'ad', ...targets, targetCount: 25});
  await work.service.center.tick();
  await assert.rejects(localOnly.beforeSend(signal), {status: 409});
});

test('开场经验不进入中段分析，无法匹配时沿用本场输入', async t => {
  const work = await local(t, 40);
  const {grant, readState, sync, signal, requests} = work;
  await recordHistory(work);
  await grant(ids);
  const current = await collectAnalysis(readState, input, signal, Date.now);
  const before = requests();
  const latest = await loadAnalysisReferences(sync, current, true, signal);
  assert.ok(!latest.operatorLessons?.some(item => item.阶段 === '开场'));
  assert.equal(requests() - before, 6);
  assert.ok(!JSON.parse(analysisRequestContent(current).input).投手经验);
});

test('跨主播仅有单次或存在争议时，不能用其他主播的反例作本场依据', async t => {
  const work = await local(t);
  const {grant, readState, sync, signal} = work;
  await recordHistory(work, true);
  await grant(ids);
  const current = await collectAnalysis(readState, input, signal, Date.now);
  const evidence = await loadAnalysisReferences(sync, current, true, signal);
  assert.deepEqual(evidence.operatorLessons.map(row => [row.范围, row.等级, row.用途]), [
    ['同主播', '单次', '仅提示复查，不作效果依据'],
  ]);
});

async function post(origin, path, body, status) {
  const res = await fetch(origin + '/api/' + path, {method: 'POST', headers: {
    'content-type': 'application/json', origin, 'x-orgalpha': '2.0',
  }, body: JSON.stringify(body)});
  const data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data).slice(0, 250));
  return data;
}

test('本机接口执行查看授权，未连接 GPT 时不发模型请求，定期任务的历史同意单独生效', async t => {
  const work = await local(t);
  const {grant, client, requests} = work;
  await recordHistory(work);
  const url = await client();
  const page = {action: 'operatorLessons', view: 'strategies', referenceRoomId: roomId, stage: 'opening'};
  await post(url, 'learning', page, 403);
  await grant(ids);
  const lessons = await post(url, 'learning', page, 200);
  assert.partialDeepStrictEqual(lessons, {ok: true, source: 'ad', scope: 'room', total: 2});
  const sequences = await post(url, 'learning', {...page, view: 'sequences'}, 200);
  assert.deepEqual(sequences.rows.map(row => row.roomId).sort(), ['7665301', '7665302', '7665303', '7665304', '7665305', '7665306']);
  await post(url, 'learning', {...page, view: 'unknown'}, 400);
  await post(url, 'analyze', {...input, history: 'true'}, 400);
  const before = requests();
  await post(url, 'analyze', {...input, history: false}, 401);
  assert.equal(requests(), before);
  await post(url, 'analyze', input, 401);
  assert.equal(requests(), before);
  const start = {...input, action: 'start', goal: '按中心核实的广告归因付费次数和同期消耗复查。', durationMinutes: 10};
  await post(url, 'personal', {...start, history: 1}, 400);
  await post(url, 'personal', {...start, history: false}, 200);
  await post(url, 'personal', {action: 'stop', roomId}, 200);
  const result = await post(url, 'personal', start, 200);
  assert.partialDeepStrictEqual(result.monitor, {state: 'running', history: true});
  await post(url, 'personal', {...start, history: false}, 409);
  assert.partialDeepStrictEqual((await post(url, 'personal', {action: 'get', roomId}, 200)).monitor, {state: 'running', history: true});
  await post(url, 'personal', {action: 'stop', roomId}, 200);
  const other = await post(url, 'personal', {...start, history: false}, 200);
  assert.equal(other.monitor.history, undefined);
  await post(url, 'personal', start, 409);
  assert.equal((await post(url, 'personal', {action: 'get', roomId}, 200)).monitor.history, undefined);
  await post(url, 'personal', {action: 'stop', roomId}, 200);
  await grant([]);
  await post(url, 'learning', page, 403);
  const revoked = requests();
  await post(url, 'analyze', input, 401);
  assert.equal(requests(), revoked);
});

test('浏览器只在有查看权的整场广告归因场次提供同意入口，默认不选且断开模型时禁用', async t => {
  const {grant, client, resources} = await local(t);
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
  const url = await client();
  await grant(ids);
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  resources.defer(() => browser.close());
  const page = await browser.newPage({locale: 'zh-CN', viewport: {width: 1440, height: 930}, serviceWorkers: 'block'});
  page.setDefaultTimeout(5000);
  const errors = [], personal = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (new URL(request.url()).origin !== url || request.url() === url + '/api/analyze') errors.push(request.url());
    if (request.url() === url + '/api/personal') personal.push(request.postDataJSON());
  });
  const checkbox = page.locator('#analysis-history');
  const open = async () => {
    await page.goto(url);
    await page.locator('.room-item[data-room-id="' + roomId + '"] button.room-card').first().click();
    await page.locator('#analysis-context').waitFor();
    assert.match(await page.locator('#analysis-context').innerText(), /广告归因付费/u);
    assert.equal(await page.locator('#analysis-frequency').inputValue(), 'live');
    assert.equal(await checkbox.isChecked(), false);
  };
  await open();
  const mode = value => page.locator('[data-room-mode="' + value + '"]');
  await mode('analysis').click();
  await checkbox.waitFor();
  assert.ok(!await checkbox.isChecked());
  assert.ok(await page.locator('#analysis-cross-account').isDisabled());
  assert.match(await page.locator('#room-history-options').textContent(), /同主播、同户组.*匿名经验/su);
  assert.ok(await page.locator('#room-goal-start').isDisabled());
  await page.locator('#room-goal-cancel').click();
  const start = {...input, action: 'start', goal: '复查广告归因付费次数。', durationMinutes: 10};
  await post(url, 'personal', {...start, history: false}, 200);
  await post(url, 'personal', {action: 'stop', roomId}, 200);
  const result = await post(url, 'personal', start, 200);
  assert.partialDeepStrictEqual(result.monitor, {state: 'running', history: true});
  await post(url, 'personal', {...start, history: false}, 409);
  assert.partialDeepStrictEqual((await post(url, 'personal', {action: 'get', roomId}, 200)).monitor, {state: 'running', history: true});
  await open();
  await page.locator('[data-room-mode="analysis"][aria-pressed="true"]').waitFor();
  await mode('monitor').click();
  await page.locator('#room-stop-dialog[open]').waitFor();
  assert.match(await page.locator('#room-stop-context').innerText(), /定期分析中/u);
  await page.locator('#room-stop-confirm').click();
  await page.locator('[data-room-mode="monitor"][aria-pressed="true"]').waitFor();
  assert.ok(personal.every(request => ['get','stop'].includes(request.action)));
  assert.equal((await post(url, 'personal', {action: 'get', roomId}, 200)).monitor.state, 'stopped');
  await grant([]);
  await open();
  await mode('analysis').click();
  await page.locator('#room-goal-dialog[open]').waitFor();
  assert.ok(await checkbox.isHidden());
  assert.deepEqual(errors, []);
});
