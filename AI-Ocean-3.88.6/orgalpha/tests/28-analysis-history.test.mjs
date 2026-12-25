import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {mkdtemp, rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../src/orgalpha/center-activity-store.mjs';
import {createAnalysisHistory, startClient} from '../src/orgalpha/client.mjs';
import {analysisRequest, analysisRequestContent, authorizeAnalysisResult, collectAnalysis,
  historyIdentity, loadAnalysisReferences, managedAnalysisReferences, markAnalysisError, attachAnalysisReviews} from '../src/orgalpha/client-analysis.mjs';
import {callCenter, centerState} from '../src/orgalpha/client-center.mjs';
import {centerConnection, deviceScope} from '../src/orgalpha/client-config.mjs';
import {createKnowledgeActivity} from '../src/orgalpha/knowledge-activity.mjs';
import {createKnowledgeSync, knowledgeRole} from '../src/orgalpha/knowledge-sync.mjs';
import {createLearning} from '../src/orgalpha/learning.mjs';
import {createOperatorCatalog} from '../src/orgalpha/operator-catalog.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {createRoster} from '../src/orgalpha/roster.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';

const root = import.meta.dirname;
const ids = demoAccounts.map(row => row.accountId), pair = ids.slice(0, 2);
const {roomId} = demoAccounts[0].host;
const minute = 60_000;
const input = analysisRequest({roomId, model: 'analysis-28', accountIds: pair, history: true});
const targets = {targetCostFen: 2200, targetCount: 24};

async function local(t) {
  const home = await mkdtemp(join(root, '28-analysis-local-'));
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  resources.defer(() => rm(home, {recursive: true, force: true, maxRetries: 5}));
  const secrets = new Map(['admin', 'reader'].map(id => [id, randomBytes(32).toString('base64url')]));
  const devices = [...secrets].map(([id, token]) => ({
    id, accountIds: ids, tokenHash: createHash('sha256').update(token).digest('hex'),
  }));
  const openedAt = Math.floor(Date.now() / 1000) * 1000 - 18 * minute;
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
  return {grant, service, openedAt, connection, signal, sync, readState, client, requests: () => controls};
}

async function recordHistory({service, openedAt, connection}) {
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

test('本机中心与 SQLite 实测手动、定期授权、同目标复盘、跨主播反例和权限撤销', async t => {
  const work = await local(t);
  const {grant, readState, sync, signal, requests} = work;
  await recordHistory(work);
  await grant(ids);
  const view = await readState('summary', signal);
  const permission = createAnalysisHistory();
  permission.authorize(knowledgeRole(view));
  const access = permission.readSignal;
  const current = await collectAnalysis(readState, input, signal, Date.now);
  assert.deepEqual(current.sample.paired, [current.sample.orderAnalysis.spendFen, current.sample.orderAnalysis.count, 0]);
  assert.equal(historyIdentity(view, input, Date.now()), current.roomIdentity);
  const partial = await collectAnalysis(readState, {...input, accountIds: pair.slice(0, 1)}, signal, Date.now);
  const before = requests();
  assert.equal(await loadAnalysisReferences(sync, partial, true, signal, access), partial);
  assert.equal(await loadAnalysisReferences(sync, current, undefined, signal, access, {...input, history: false, crossAccount: true}), current);
  assert.equal(await loadAnalysisReferences(sync, current, undefined, signal, access, {...input, roomId: '123'}), current);
  assert.equal(await loadAnalysisReferences(sync, current, false, signal, access), current);
  assert.equal(requests(), before);

  const personal = await loadAnalysisReferences(sync, current, undefined, signal, access, input);
  assert.ok(personal.reviews?.length);
  assert.ok(personal.patterns?.length);
  assert.ok(personal.operatorLessons?.length);
  assert.ok([...personal.operatorLessons, ...personal.patterns].every(row => row.范围 === '同主播'));
  const request = analysisRequestContent(personal);
  const payload = JSON.parse(request.input);
  assert.equal(payload.开场参考.length, 4);
  assert.equal(payload.投手经验[0].反例数, 1);
  assert.equal(payload.投手经验[0].案例[0].结果, '反例');
  assert.deepEqual(payload.投手经验[0].案例[0].对象顺序, [1, 1, 2]);
  assert.equal(payload.投手经验[0].案例[0].主窗口.中段.广告归因付费次数, 2);
  assert.doesNotMatch(request.input, /实单|订单|测试投手|测试单元|76653\d{2}|766521[23]|roomId|anchorId|episodeId|accountId|awemeId|deviceId|orders|跨主播/u);
  assert.doesNotMatch(request.instructions, /企业乙|企业实单|元\/单/u);
  for (const id of ids) assert.ok(!request.input.includes(id));
  await request.beforeSend(signal);

  const other = {...input, crossAccount: true};
  const both = await loadAnalysisReferences(sync, current, undefined, signal, access, other);
  assert.ok(both.operatorLessons.some(row => row.范围 === '跨主播' && row.用途.includes('仅提示')));
  assert.ok(both.operatorLessons.length + both.patterns.length <= 8);
  const prepared = analysisRequestContent(both, undefined, active => readState('summary', active));
  await prepared.beforeSend(signal);
  const latest = await readState('summary', signal);
  const result = authorizeAnalysisResult(latest, other, both, {text: '核对当日消耗。'});
  for (const change of [{history: false}, {crossAccount: false}, {model: 'other'}]) {
    assert.throws(() => authorizeAnalysisResult(latest, {...other, ...change}, both, result), {status: 409});
  }
  assert.match(result.text, /投手经验 · .*反例/u);
  assert.match(result.text, /开场参考 · .*4 场匿名复盘/u);

  const reviews = await sync.request({action: 'sessionReviews', referenceRoomId: roomId, limit: 40}, view, signal);
  assert.equal(attachAnalysisReviews(current, reviews, true).reviews.length, 4);
  for (const change of [
    data => { data.source = 'crm'; }, data => { data.rows[0].orderAnalysis.scope = 'window'; },
    data => { data.rows[0].orderAnalysis.targetCount += 1; }, data => { data.rows[0].accountIds.pop(); },
    data => { data.rows[0].corrected = true; }, data => { data.rows[0].anchorId = '111'; },
  ]) {
    const invalid = structuredClone(reviews);
    change(invalid);
    assert.equal(attachAnalysisReviews(current, invalid, true), current);
  }
  await grant([]);
  await assert.rejects(prepared.beforeSend(signal), error => error.status === 409 && markAnalysisError(new Error(), error) === error);
  const revoked = await readState('summary', signal);
  assert.throws(() => authorizeAnalysisResult(revoked, other, both, result), {status: 409});
  permission.authorize(knowledgeRole(revoked));
  assert.equal(access.aborted, true);
  await grant(ids);
  const restored = await readState('summary', signal);
  assert.throws(() => authorizeAnalysisResult(restored, input, personal, result), {status: 409});
});

test('托管分析使用真实本机学习授权，成本、次数、控制户和历史同意均匹配才引用', async t => {
  const work = await local(t);
  const {signal, connection} = work;
  await recordHistory(work);
  const view = await centerState(connection, signal, 'summary');
  const room = view.rooms.find(row => row.roomId === roomId);
  const now = Date.now;
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const scope = deviceScope(connection, 'learning');
  const sync = createKnowledgeSync({connection, scope, lifetime: signal});
  const book = createLearning({db, scope, now, demo: false});
  view.controlAccountIds = pair;
  const overview = await book.request({action: 'overview'}, {view, signal});
  const setting = overview.settings.find(row => row.roomId === roomId);
  const {roomToken, updatedAt} = setting;
  const enabled = await book.request({action: 'settings', roomId, roomToken, history: true, updatedAt}, {view, signal});
  const evidence = await collectAnalysis((detail, active, budget) => centerState(connection, active, detail, budget), input, signal, now);
  const manual = book.begin({kind: 'analysis', room, accountId: null, edition: 'room', model: input.model,
    paired: true, history: true, input: evidence.input});
  assert.equal(manual.canReferenceReviews(), true);
  const personal = await loadAnalysisReferences(sync, evidence, manual, signal, undefined, input);
  const content = analysisRequestContent(personal, manual, active => centerState(connection, active, 'summary'));
  const payload = JSON.parse(content.input);
  assert.equal(payload.开场参考.length, 4);
  assert.ok(payload.投手经验.length);
  assert.ok(payload.经验归纳.length);
  assert.doesNotMatch(content.input, /跨主播/u);
  await content.beforeSend(signal);
  const grant = {accountIds: pair, roomId, targetCostFen: targets.targetCostFen, targetOrders: targets.targetCount,
    history: true, crossAccount: true};
  const ticket = book.begin({kind: 'managed', room, accountId: null, edition: 'mixed', model: 'analysis-28', input: '{}', ...grant});
  assert.equal(ticket.canReferencePatterns(), true);
  const options = {sync, view, room, grant, ticket, input: '{}', instructions: '仅核对已明确授权对象。', now, signal};
  for (const change of [{history: false}, {crossAccount: false}, {targetCostFen: 1}, {targetOrders: 1},
    {roomId: '99'}, {accountIds: pair.slice(0, 1)}]) {
    assert.equal(await managedAnalysisReferences({...options, grant: {...grant, ...change}}), undefined);
  }
  const reference = await managedAnalysisReferences(options);
  assert.ok(reference?.operatorLessons?.length);
  assert.ok(reference.count > 0);
  assert.match(reference.instructions, /不得用历史推迟/u);
  assert.doesNotMatch(reference.input, /实单|订单|开场参考|测试投手|76653\d{2}|roomId|accountId/u);
  reference.check(view);
  grant.accountIds = pair.slice(1);
  assert.throws(() => reference.check(view), {status: 409});
  grant.accountIds = pair;
  assert.throws(() => reference.check({...view, controlAccountIds: pair.slice(1)}), {status: 409});
  const current = enabled.settings.find(row => row.roomId === roomId);
  await book.request({action: 'settings', roomId, roomToken: current.roomToken, history: false, updatedAt: current.updatedAt}, {view, signal});
  assert.equal(ticket.canReferencePatterns(), false);
  assert.equal(manual.canReferenceReviews(), false);
  await assert.rejects(content.beforeSend(signal), {status: 409});
  assert.throws(() => reference.check(view), {status: 409});
  assert.equal(await managedAnalysisReferences(options), undefined);
});

test('本机客户端未连接模型时手动分析不提取历史，定期任务可单独选择和撤销跨户参考', async t => {
  const work = await local(t);
  await work.grant(ids);
  const origin = await work.client();
  async function post(path, body, status) {
    const response = await fetch(origin + '/api/' + path, {method: 'POST', signal: work.signal, redirect: 'error',
      headers: {'content-type': 'application/json', origin, 'x-orgalpha': '2.0'}, body: JSON.stringify(body)});
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data).slice(0, 200));
    return data;
  }
  const before = work.requests();
  await post('analyze', {...input, crossAccount: 'true'}, 400);
  await post('analyze', {...input, history: false, crossAccount: true}, 400);
  await post('analyze', {...input, crossAccount: true}, 401);
  assert.equal(work.requests(), before);
  const start = {...input, action: 'start', goal: '核对本场广告归因付费和消耗。', durationMinutes: 10};
  const stop = {action: 'stop', roomId};
  await post('personal', {...start, crossAccount: 1}, 400);
  await post('personal', {...start, history: false, crossAccount: true}, 400);
  const first = await post('personal', {...start, history: false}, 200);
  assert.equal(first.monitor.history, undefined);
  await post('personal', stop, 200);
  const own = await post('personal', start, 200);
  assert.equal(own.monitor.state, 'running');
  assert.equal(own.monitor.history, true);
  assert.equal(own.monitor.crossAccount, undefined);
  await post('personal', {...start, crossAccount: true}, 409);
  await post('personal', stop, 200);
  const both = await post('personal', {...start, crossAccount: true}, 200);
  assert.equal(both.monitor.history, true);
  assert.equal(both.monitor.crossAccount, true);
  await post('personal', stop, 200);
  const denied = await post('personal', {...start, history: false}, 200);
  assert.equal(denied.monitor.history, undefined);
  assert.equal(denied.monitor.crossAccount, undefined);
  await post('personal', stop, 200);
});
