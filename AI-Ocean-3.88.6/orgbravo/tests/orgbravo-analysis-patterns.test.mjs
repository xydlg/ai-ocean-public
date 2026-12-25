import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {json} from 'node:stream/consumers';
import test from 'node:test';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {createChatGPT} from '../src/dashboard/chatgpt.mjs';
import {resource, shareScope} from '../src/dashboard/chatgpt-protocol.mjs';
import {analysisRequestContent, authorizeAnalysisResult, collectAnalysis, loadAnalysisReferences, managedAnalysisReferences}
  from '../src/orgbravo/client-analysis.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {createKnowledgeSync} from '../src/orgbravo/knowledge-sync.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {roomPlan} from '../src/orgbravo/room-plan.mjs';
import {startCreationCenter} from './orgbravo-creation-center-fixture.test.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';
import {centerRecords, operatorStudy} from './orgbravo-learning-operator-history-fixture.mjs';

const model = 'local-input-check';
const minute = 60_000;
const day = 1440 * minute;
const signal = () => AbortSignal.timeout(10_000);
const grant = {action: 'start', model, targetOrders: 100, targetCostFen: 5000};

function seed(db, at, groups) {
  const start = at - 10 * day;
  const {record} = centerRecords(db, start);
  for (const [index, group] of groups.entries()) {
    const {host: {awemeId, anchorId, name: anchorName}} = group[0];
    const accountIds = group.map(row => row.accountId);
    for (let n = 1; n <= 6; n++) {
      for (const second of [0, 1]) {
        const {view} = operatorStudy({start: start + 45 * minute * second, accountIds, awemeId, anchorId, anchorName});
        for (const offset of [30, 55]) {
          const orders = (second && n !== 3 ? 4 : 2) + (offset === 55 ? 2 : 0);
          const state = view(n, offset, offset === 30 ? 4000 : 5000, orders);
          state.rooms[0].roomId = String(960001000000 + index * 100 + n * 10 + second);
          record(state);
        }
      }
    }
  }
}

async function managedCenter(t) {
  const center = await startCreationCenter(t, {realTime: true});
  const {app: {db}, control, admin, now, accountId, deviceId} = center;
  seed(db, now(), [[demoAccounts[1]]]);
  const authorize = async accountIds => {
    const request = async body => (await control({action: 'workspace', domain: 'knowledge', request: body}, 200, admin)).data;
    const {operators, version} = await request({action: 'permissions'});
    const {confirmation} = operators.find(row => row.deviceId === deviceId);
    await request({action: 'grant', deviceId, accountIds, confirmation, version});
  };
  await authorize([accountId]);
  return {center, authorize};
}

async function capture(t, {now, token, url: centerUrl}) {
  const directory = await mkdtemp(join(tmpdir(), 'td-analysis-patterns-'));
  const requests = [];
  const receiver = createServer(async (req, res) => {
    requests.push(await json(req));
    res.writeHead(204).end();
  });
  let client;
  t.after(async () => {
    await client?.close();
    receiver.closeAllConnections();
    await new Promise(resolve => receiver.close(resolve));
    await rm(directory, {recursive: true, force: true});
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const chatFetch = (url, init) => {
    assert.equal(url, resource + '/responses');
    return fetch('http://127.0.0.1:' + receiver.address().port, {...init, redirect: 'error'});
  };
  createChatGPT({directory, now, fetch: chatFetch}).close();
  using db = new DatabaseSync(join(directory, 'chatgpt', 'session.sqlite'));
  const session = {access: randomUUID(), scopes: [shareScope], expires: now() + 600_000, catalog: {at: now(), slugs: [model]}};
  db.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)')
    .run('local', 'local', 'local@example.invalid', JSON.stringify(session));
  db.prepare("UPDATE local_host SET selected='local' WHERE id=1").run();
  client = await startClient({directory, centerUrl, token, port: 0, now, chatFetch});

  async function post(path, body, expected = 200) {
    const response = await fetch(client.url + '/api/' + path, {method: 'POST', signal: signal(),
      headers: {Origin: client.url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result).slice(0, 512));
    return result;
  }
  const read = async count => {
    await t.waitFor(() => assert.equal(requests.length, count), {timeout: 10_000});
    const body = requests[count - 1];
    assert.equal(body.model, model);
    assert.equal(body.store, false);
    assert.equal(body.input.length, 1);
    assert.equal(body.input[0].role, 'user');
    assert.ok(!JSON.stringify(body).includes(token));
    return {instructions: body.instructions, data: JSON.parse(body.input[0].content)};
  };
  return {post, read};
}

async function setHistory(request, roomId, history) {
  const {settings} = await request({action: 'overview'});
  const {roomToken, updatedAt} = settings.find(row => row.roomId === roomId);
  return request({action: 'settings', roomId, roomToken, updatedAt, history});
}

function verifyPatterns({instructions, data}) {
  assert.match(instructions, /先看反例.*同主播.*跨主播.*初步仅作提醒.*可参考.*辅助判断.*稳定.*重点复查.*有争议.*暂停引用/u);
  assert.ok(data.经验归纳.length > 0 && data.经验归纳.length <= 8);
  assert.ok(data.经验归纳[0].反例数 > 0);
  const cost = data.经验归纳.find(row => row.范围 === '同主播' && /15 分钟.*每单成本/u.test(row.核对事项));
  assert.deepEqual([cost.等级, cost.支持数, cost.反例数, cost.主播数], ['稳定', 5, 1, 1]);
  const text = JSON.stringify(data);
  for (const {accountId, name, host} of demoAccounts) {
    for (const value of [accountId, name, ...Object.values(host)]) assert.ok(!text.includes(value));
  }
  assert.doesNotMatch(text, /9600010000|supportRoomIds|sources|learningKey|anchorName|roomIds|[a-f0-9]{64}/u);
}

test('开场与定期分析的实际 HTTP 请求都含归纳、逐场复盘和反例，关闭或撤权后只发送本场数据', async t => {
  const {center, authorize} = await managedCenter(t);
  const {roomId, accountId} = center;
  const {post, read} = await capture(t, center);
  const input = {roomId, accountIds: [accountId], model, goal: '核对本场实单。'};
  await post('analyze', input, 502);
  const opening = await read(1);
  verifyPatterns(opening);
  assert.equal(opening.data.开场参考.length, 5);
  await post('personal', {...input, action: 'start', durationMinutes: 1, goal: '核对单量。'});
  const periodic = await read(2);
  verifyPatterns(periodic);
  assert.deepEqual(periodic.data.经验归纳, opening.data.经验归纳);
  assert.deepEqual(periodic.data.开场参考, opening.data.开场参考);
  await post('personal', {action: 'stop', roomId});
  const request = body => post('learning', body);
  await setHistory(request, roomId, false);
  await post('analyze', {...input, goal: '检查消耗变化。'}, 502);
  const closed = await read(3);
  assert.equal(closed.data.经验归纳, undefined);
  assert.equal(closed.data.开场参考, undefined);
  await setHistory(request, roomId, true);
  await authorize([]);
  await post('analyze', {...input, goal: '检查本场成本。'}, 502);
  const revoked = await read(4);
  assert.equal(revoked.data.经验归纳, undefined);
  assert.equal(revoked.data.开场参考, undefined);
});

for (const mode of ['整场', '单户', '未开启历史辅助']) {
  test(mode + '托管初判仅在授权范围内发送匿名归纳，接收端只记录请求，未产生投放操作', async t => {
    const {center} = await managedCenter(t);
    const {roomId, accountId} = center;
    const {post, read} = await capture(t, center);
    const permitted = mode !== '未开启历史辅助';
    if (permitted) await setHistory(body => post('learning', body), roomId, true);
    const selection = mode === '单户' ? {accountId, maxActions: 1, durationMinutes: 5,
      targets: [{edition: 'standard', id: '999105000000000002', enable: false, pause: true}]} : {accountIds: [accountId]};
    await post('managed', {...grant, roomId, ...selection});
    const request = await read(1);
    assert.equal(request.data.开场参考, undefined);
    if (permitted) verifyPatterns(request);
    else assert.equal(request.data.经验归纳, undefined);
    if (mode === '单户') {
      assert.equal(request.data.当日授权对象.length, 1);
      assert.equal(request.data.当日授权对象[0].允许暂停, true);
      assert.equal(request.data.当日授权对象[0].允许开启, false);
    } else assert.equal(request.data.广告户.length, 1);
    await t.waitFor(async () => {
      const {sessions: [status]} = await post('managed', {action: 'status'});
      assert.equal(status.state, 'error');
      assert.equal(status.actions, 0);
    }, {timeout: 10_000});
    assert.deepEqual((await post('operation', {action: 'history', accountId})).rows, []);
  });
}

test('两位主播相同条件的归纳与本人场次分开提供，来源户变化阻断发送及结果展示', async t => {
  const scenario = operatorScenario(Date.parse('2026-12-14T09:00:00+08:00'));
  const {db, center, tokens, now} = await scenario.fixture(t, scenario.points);
  seed(db, now(), [demoAccounts.slice(0, 2), demoAccounts.slice(2)]);
  const connection = {url: new URL(center.url), token: tokens.admin};
  const scope = randomBytes(32).toString('hex');
  const sync = createKnowledgeSync({connection, scope, lifetime: signal(), now});
  const readState = (detail, active) => centerState(connection, active, detail);
  const input = {roomId: demoAccounts[0].host.roomId, accountIds: scenario.pair, model, goal: ''};
  const evidence = await collectAnalysis(readState, input, signal(), now);
  const view = evidence.reviewState();
  using local = new DatabaseSync(':memory:');
  const service = createLearning({db: local, now, scope, demo: false});
  service.observe(view);
  const ticket = service.begin({kind: 'analysis', room: evidence.learningRoom(), accountId: null, edition: 'room',
    model, paired: true, input: evidence.input});
  const joined = await loadAnalysisReferences(sync, evidence, ticket, signal());
  const request = analysisRequestContent(joined, ticket, active => readState('summary', active));
  const data = JSON.parse(request.input);
  verifyPatterns({instructions: request.instructions, data});
  const team = data.经验归纳.find(row => row.范围 === '跨主播' && /15 分钟.*每单成本/u.test(row.核对事项));
  assert.deepEqual([team.主播数, team.支持数, team.反例数], [2, 10, 2]);
  assert.equal(JSON.parse(ticket.analysisInput).经验归纳, undefined);
  await request.beforeSend(signal());
  const latest = await readState('summary', signal());
  const result = {text: '核对下一段实单。'};
  assert.match(authorizeAnalysisResult(latest, input, joined, result).text, /同主播.*跨主播/u);
  latest.accounts.find(row => row.accountId === demoAccounts[2].accountId).awemes = [];
  assert.throws(() => authorizeAnalysisResult(latest, input, joined, result), {status: 409});
  await setHistory(body => service.request(body, {view, signal: signal()}), input.roomId, false);
  await assert.rejects(request.beforeSend(signal()), {status: 409});
  assert.throws(() => authorizeAnalysisResult(view, input, joined, result), {status: 409});
});

test('托管复查保留原有授权对象和操作范围，权限或本机设置变更使已构造的请求失效', async t => {
  const {center, authorize} = await managedCenter(t);
  const {accountId, roomId, token, now} = center;
  const connection = {url: new URL(center.url), token};
  const scope = randomBytes(32).toString('hex');
  const sync = createKnowledgeSync({connection, scope, lifetime: signal(), now});
  const view = await centerState(connection, signal());
  const room = view.rooms.find(row => row.roomId === roomId);
  const current = {...grant, roomId, accountIds: [accountId]};
  const {input, instructions, decide} = roomPlan(view, current, now(), []);
  using db = new DatabaseSync(':memory:');
  const service = createLearning({db, now, scope, demo: false});
  service.observe(view);
  const request = body => service.request(body, {view, signal: signal()});
  const prepare = () => {
    const ticket = service.begin({...current, kind: 'managed', room, accountId: null, edition: 'mixed', input});
    return managedAnalysisReferences({sync, view, room, grant: current, ticket, input, instructions, now, signal: signal()});
  };
  assert.equal(await prepare(), undefined);
  await setHistory(request, roomId, true);
  const allowed = await prepare();
  const {经验归纳: patterns, ...rest} = JSON.parse(allowed.input);
  assert.ok(patterns.length > 0);
  assert.deepEqual(rest, JSON.parse(input));
  assert.throws(() => decide({text: '{"action":"create","index":1}'}), {status: 409});
  const latest = await centerState(connection, signal(), 'summary');
  allowed.check(latest);
  assert.throws(() => allowed.check({...latest, controlAccountIds: []}), {status: 409});
  await setHistory(request, roomId, false);
  assert.throws(() => allowed.check(latest), {status: 409});
  await setHistory(request, roomId, true);
  assert.throws(() => allowed.check(latest), {status: 409});
  const renewed = await prepare();
  await authorize([]);
  const revoked = await centerState(connection, signal(), 'summary');
  assert.throws(() => renewed.check(revoked), {status: 409});
});
