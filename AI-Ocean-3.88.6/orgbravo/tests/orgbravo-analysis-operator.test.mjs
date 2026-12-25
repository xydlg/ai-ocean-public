import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels} from '../scripts/orgbravo-demo-data.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {analysisRequestContent, authorizeAnalysisResult, collectAnalysis, loadAnalysisReferences, managedAnalysisReferences}
  from '../src/orgbravo/client-analysis.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {createKnowledgeActivity} from '../src/orgbravo/knowledge-activity.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {createKnowledgeSync} from '../src/orgbravo/knowledge-sync.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {createOperatorCatalog} from '../src/orgbravo/operator-catalog.mjs';
import {roomPlan} from '../src/orgbravo/room-plan.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {startCreationCenter} from './orgbravo-creation-center-fixture.test.mjs';
import {startCreationDevice} from './orgbravo-creation-client-fixture.test.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';
import {minute, operatorStudy, targetId} from './orgbravo-learning-operator-history-fixture.mjs';

const model = 'local-operator-analysis';
const goal = '目标实单成本 50.00 元/单，目标出单量 100 单。';
const signal = () => AbortSignal.timeout(10_000);
const day = 1440 * minute;
const {accountId, host: {roomId}} = demoAccounts[1];
const grant = {action: 'start', roomId, model, targetCostFen: 5000, targetOrders: 100};
const input = {roomId, accountIds: [accountId], goal, model};
const result = {text: '下一段同期数据更新后核对成本和实单。', advice: []};

function seed(db, now, accounts, prefix, steady) {
  const start = Math.floor(now / 1000) * 1000 - 14 * day;
  const {awemeId, anchorId, name: anchorName} = accounts[0].host;
  const accountIds = accounts.map(row => row.accountId);
  const {view, firstAction} = operatorStudy({start, accountIds, awemeId, anchorId, anchorName});
  let at = start;
  const clock = () => at;
  const roster = createRoster({db, now: clock, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  const {orderBinding, label} = roster;
  const archive = createSessionArchive({db, now: clock, orderBinding});
  const library = createKnowledgeRooms({db, now: clock, orderBinding, label});
  const directory = {accounts: accounts.length, rooms: accounts.length, awemes: accounts.length};
  const history = createActivityStore(db);
  for (let n = 1; n <= 8; n++) {
    const [spend, orders] = n === 3 ? [6400, 5] : n === 6 ? [4500, 6] : [4500, 6];
    let state, full;
    const readings = [[5, 1000, 1], [15, 3000, 3], [17, 3400, 4], [28, spend, orders], [55, 8500, 10]];
    const points = steady ? [[-18, 1000, 1], [-8, 3000, 3], [2, 5000, 5],
      ...readings.map(([m, fen, count]) => [m, fen + 5000, count + 5])] : readings;
    for (const point of points) {
      if (n === 7 && point[0] !== 55) continue;
      state = view(n, ...point);
      state.rooms[0].roomId = prefix + n;
      if (steady) state.rooms[0].startedAt -= 50 * minute;
      at = state.asOf;
      full = {...state, accounts: accounts.map(({accountId, host}) => ({accountId, awemes: [host]})),
        rooms: [{...state.rooms[0], name: anchorName}], health: {...state.health, directory}};
      archive.record(full);
      library.record(full);
    }
    const [room] = state.rooms;
    const checkpoint = {through: room.endedAt - 1, last: state.asOf, reconciled: state.asOf, status: 'ok', complete: true};
    const edit = n === 6 ? '投放状态: 开启 -> 暂停' : n === 7 ? '预算: 1000.00 -> 1200.00' :
      n === 8 ? '出价: 360.00 -> 380.00' : '出价: 380.00 -> 360.00';
    const change = {at: firstAction(n), operator: '隐私投手', objectType: '单元', objectId: targetId,
      objectName: '隐私单元', title: '修改', changes: ['修改 ' + edit]};
    history.remember({...room, status: 'LIVING', endedAt: null}, accountIds[0],
      {marketing: [{id: targetId, awemeId}]}, room.startedAt + minute);
    const logs = [change];
    if (n === 8) logs.push({...change, at: firstAction(n) + 4 * minute, operator: '系统'});
    for (const id of accountIds) history.save(room, id, id === accountIds[0] ? logs : [], checkpoint);
    if (n === 8) {
      const catalog = createOperatorCatalog({db, library, roster, activity: createKnowledgeActivity({db})});
      const {sessions} = library.reviewSessions(full, accountIds);
      const request = {action: 'operatorLessons', view: 'episodes', roomId: room.roomId};
      const {rows: [episode]} = catalog.read({sessions, reference: null, asOf: at, request, admin: true});
      catalog.annotate(sessions.find(row => row.roomId === room.roomId), {
        roomId: room.roomId, episodeId: episode.id, updatedAt: 0, code: 'closing',
      }, at);
    }
  }
}

async function fixture(t, elapsedMs) {
  const center = await startCreationCenter(t, {realTime: true, elapsedMs});
  const {control, admin, now, token, deviceId} = center;
  seed(center.app.db, now(), [demoAccounts[1]], '900008000000', false);
  async function authorize(accountIds) {
    const call = async request => (await control({action: 'workspace', domain: 'knowledge', request}, 200, admin)).data;
    const {version, operators} = await call({action: 'permissions'});
    const {confirmation} = operators.find(row => row.deviceId === deviceId);
    await call({action: 'grant', deviceId, accountIds, confirmation, version});
  }
  await authorize([accountId]);
  const device = await startCreationDevice(t, {centerUrl: center.url, token, now, model});
  const post = (path, body, status = 200) => device.post(body, status, '/api/' + path);
  const learning = body => post('learning', body);
  return {center, device, post, authorize, learning};
}

async function setHistory(learning, history) {
  const {settings} = await learning({action: 'overview'});
  const {roomToken, updatedAt} = settings.find(row => row.roomId === roomId);
  await learning({action: 'settings', roomId, roomToken, updatedAt, history});
}

function verify(data) {
  const {投手经验: rows, 经验归纳: generic = []} = data;
  assert.ok(rows?.length === 2);
  assert.ok(rows.length + generic.length <= 8);
  if (generic.length) assert.ok(Object.keys(data).indexOf('投手经验') < Object.keys(data).indexOf('经验归纳'));
  const [bid] = rows;
  assert.deepEqual([bid.范围, bid.阶段, bid.操作类别, bid.等级, bid.支持数, bid.反例数],
    ['同主播', '开场', '降低出价', '稳定', 4, 1]);
  assert.deepEqual(bid.案例.map(row => row.结果), ['反例', '支持']);
  const [opposite, support] = bid.案例;
  assert.ok(opposite.同主播 && opposite.同户组);
  assert.deepEqual(opposite.操作, [{开播后秒: 960, 来源: '平台日志', 类型: '标准版单元', 动作: '出价',
    原金额分: 38000, 新金额分: 36000, 变化分: -2000}]);
  assert.deepEqual(opposite.主窗口.前段, {时长秒: 600, 消耗分: 2000, 实单数: 2});
  assert.deepEqual(opposite.主窗口.后段, {时长秒: 660, 消耗分: 3000, 实单数: 1});
  assert.deepEqual(support.主窗口.后段, {时长秒: 660, 消耗分: 1100, 实单数: 2});
  const pause = rows.find(row => row.操作类别 === '暂停');
  assert.deepEqual(pause.案例[0].主窗口.后段, {时长秒: 660, 消耗分: 1100, 实单数: 2});
  assert.equal(rows.some(row => row.操作类别 === '增加预算'), false);
  assert.ok(rows.every(row => row.操作类别 !== '提高出价' && row.策略 !== '收尾'));
  assert.ok(rows.every(row => row.案例.every(item => item.团队事后补注 !== '下播收尾')));
  const text = JSON.stringify(rows);
  for (const {accountId, host, name} of demoAccounts) {
    for (const value of [accountId, name, ...Object.values(host)]) assert.ok(!text.includes(value));
  }
  assert.doesNotMatch(text, /隐私|9000080|修改 出价|8100437|[a-f0-9]{64}|anchorName|roomId|episodeId|learningKey/u);
}

test('开场和周期分析随同一次请求发送匿名投手操作、主窗口与反例，关闭后停用并保留实际提供记录', async t => {
  const {device, post, learning} = await fixture(t, 10 * minute);
  device.setDecision(result);
  const opening = await post('analyze', input);
  verify(await device.waitForDecision(1));
  assert.match(opening.text, /开场参考 · 已向模型提供.*匿名投手经验.*降低出价.*4 票支持、1 票反例/u);
  await post('personal', {...input, goal: '复查近期操作', action: 'start', durationMinutes: 1});
  verify(await device.waitForDecision(2));
  await t.waitFor(async () => {
    const {records} = await post('personal', {action: 'get', roomId});
    assert.match(records[0].text, /匿名投手经验.*1 票反例/u);
  });
  await post('personal', {action: 'stop', roomId});
  const {decisions} = await learning({action: 'detail', roomId});
  assert.equal(decisions.length, 2);
  for (const row of decisions) {
    assert.match(row.comparison, /初判已提供.*匿名投手经验.*降低出价/u);
    assert.equal(JSON.parse(row.input).投手经验, undefined);
    assert.deepEqual(row.adopted, []);
  }
  await setHistory(learning, false);
  const off = await post('analyze', {...input, goal: '核对成本'});
  assert.doesNotMatch(off.text, /匿名投手经验/u);
  assert.equal(device.inputs.length, 3);
  assert.equal(device.inputs.at(-1).投手经验, undefined);
});

for (const roomWide of [false, true]) {
  test((roomWide ? '整场' : '单户') + '托管仅向初判提供历史案例，原授权对象、动作和次数保持不变', async t => {
    const {device, post, learning} = await fixture(t, 10 * minute);
    await setHistory(learning, true);
    const scope = roomWide ? {accountIds: [accountId]} : {accountId, maxActions: 1, durationMinutes: 5,
      targets: [{edition: 'standard', id: '999105000000000002', enable: false, pause: true}]};
    await post('managed', {...grant, ...scope});
    const data = await device.waitForDecision();
    verify(data);
    assert.equal(data.开场参考, undefined);
    if (roomWide) assert.equal(data.广告户.length, 1);
    else {
      assert.equal(data.当日授权对象.length, 1);
      assert.equal(data.当日授权对象[0].允许开启, false);
      assert.equal(data.当日授权对象[0].允许暂停, true);
    }
    await t.waitFor(async () => {
      const {sessions: [status]} = await post('managed', {action: 'status'});
      assert.match(status.message, /维持/u);
      assert.equal(status.actions, 0);
    });
    const {decisions: [held]} = await learning({action: 'detail', roomId});
    assert.match(held.comparison, /匿名投手经验.*降低出价.*1 票反例/u);
    assert.equal(held.phase, 'hold');
    assert.equal(device.inputs.length, 1);
    assert.deepEqual((await post('operation', {action: 'history', accountId})).rows, []);
  });
}

test('中心只读权限下优先同阶段同主播案例，团队不重复同一观测，来源关系或权限变动后阻断发送和展示', async t => {
  const scenario = operatorScenario(Date.parse('2026-12-14T09:00:00+08:00'));
  const {center, db, tokens, now, call} = await scenario.fixture(t, scenario.points);
  seed(db, now(), demoAccounts.slice(0, 2), '900008010000', true);
  seed(db, now(), demoAccounts.slice(2), '900008020000', true);
  const connection = {url: new URL(center.url), token: tokens.admin};
  const scope = randomBytes(32).toString('hex');
  const sync = createKnowledgeSync({connection, scope, lifetime: signal(), now});
  const read = (detail, active) => centerState(connection, active, detail);
  const request = {...input, accountIds: scenario.pair};
  const evidence = await collectAnalysis(read, request, signal(), now);
  const view = evidence.reviewState();
  using local = new DatabaseSync(':memory:');
  const service = createLearning({db: local, scope, now, demo: false});
  service.observe(view);
  const ticket = service.begin({kind: 'analysis', room: evidence.learningRoom(), accountId: null, model,
    edition: 'room', paired: true, input: evidence.input});
  const joined = await loadAnalysisReferences(sync, evidence, ticket, signal());
  const content = analysisRequestContent(joined, ticket, active => read('summary', active));
  const {投手经验: rows} = JSON.parse(content.input);
  assert.ok(rows.every(row => row.阶段 === '中段' && row.与本场同阶段));
  assert.equal(rows[0].范围, '同主播');
  const team = rows.find(row => row.范围 === '跨主播' && row.操作类别 === '降低出价');
  assert.deepEqual([team.主播数, team.支持数, team.反例数], [2, 8, 2]);
  assert.ok(team.案例.every(row => !row.同主播 && !row.同户组));
  assert.deepEqual(rows[0].案例[0].同场较早无操作对照, {窗口分钟: 10,
    前段: {时长秒: 600, 消耗分: 2000, 实单数: 2}, 后段: {时长秒: 600, 消耗分: 2000, 实单数: 2}});
  assert.match(content.instructions, /优先看同主播.*先核对反例.*事后补注.*无法推断投手有意维持.*不能证明因果/u);
  await content.beforeSend(signal());
  const latest = await read('summary', signal());
  assert.match(authorizeAnalysisResult(latest, request, joined, result).text, /同主播中段.*跨主播中段/u);
  latest.accounts.find(row => row.accountId === demoAccounts[2].accountId).awemes = [];
  assert.throws(() => authorizeAnalysisResult(latest, request, joined, result), {status: 409});

  const allow = async accountIds => {
    const {version, operators} = await call('admin', {action: 'permissions'}, 200);
    const {confirmation} = operators.find(row => row.deviceId === 'viewer');
    await call('admin', {action: 'grant', deviceId: 'viewer', accountIds, version, confirmation}, 200);
  };
  await allow(scenario.pair);
  const viewer = {url: new URL(center.url), token: tokens.viewer};
  const confirm = active => centerState(viewer, active, 'summary');
  const snapshot = await collectAnalysis((detail, active) => centerState(viewer, active, detail), request, signal(), now);
  assert.equal(snapshot.reviewAccess.local, false);
  const permitted = await loadAnalysisReferences(createKnowledgeSync({connection: viewer, scope, lifetime: signal(), now}),
    snapshot, undefined, signal());
  const prepared = analysisRequestContent(permitted, undefined, confirm);
  assert.ok(JSON.parse(prepared.input).投手经验.every(row => row.范围 === '同主播'));
  await prepared.beforeSend(signal());
  await allow([]);
  await assert.rejects(prepared.beforeSend(signal()), {status: 409});
  const denied = await confirm(signal());
  assert.throws(() => authorizeAnalysisResult(denied, request, permitted, result), {status: 409});
});

test('托管不扩大对象或操作权限，未开历史或开关变化后不引用，过大输入保留授权证据', async t => {
  const {center, authorize} = await fixture(t, 10 * minute);
  const {token, now} = center;
  const connection = {url: new URL(center.url), token};
  const view = await centerState(connection, signal());
  const room = view.rooms.find(row => row.roomId === roomId);
  const current = {...grant, accountIds: room.accountIds};
  const plan = roomPlan(view, current, now(), []);
  const scope = randomBytes(32).toString('hex');
  const sync = createKnowledgeSync({connection, scope, lifetime: signal(), now});
  using local = new DatabaseSync(':memory:');
  const service = createLearning({db: local, scope, now, demo: false});
  service.observe(view);
  const apply = body => service.request(body, {view, signal: signal()});
  const prepare = input => {
    const ticket = service.begin({...current, kind: 'managed', room, accountId: null, edition: 'mixed', input});
    return managedAnalysisReferences({sync, view, room, grant: current, ticket, input, instructions: plan.instructions,
      now, signal: signal()});
  };
  assert.equal(await prepare(plan.input), undefined);
  await setHistory(apply, true);
  const allowed = await prepare(plan.input);
  const {投手经验: lessons, 经验归纳: generic, ...rest} = JSON.parse(allowed.input);
  assert.ok(lessons.length && lessons.length + generic.length <= 8);
  assert.deepEqual(rest, JSON.parse(plan.input));
  assert.match(allowed.instructions, /禁止仅因历史经验.*不得用历史经验推迟本场需要的暂停或下调/u);
  assert.throws(() => plan.decide({text: '{"action":"create","index":1}'}), {status: 409});
  const padded = JSON.stringify({...rest, 证据提示: '甲'.repeat(256 * 1024 - plan.input.length - 12)});
  assert.ok(padded.length <= 256 * 1024);
  assert.equal(await prepare(padded), undefined);
  const latest = await centerState(connection, signal(), 'summary');
  allowed.check(latest);
  assert.throws(() => allowed.check({...latest, controlAccountIds: []}), {status: 409});
  await setHistory(apply, false);
  await setHistory(apply, true);
  assert.throws(() => allowed.check(latest), {status: 409});
  const renewed = await prepare(plan.input);
  await authorize([]);
  const revoked = await centerState(connection, signal(), 'summary');
  assert.throws(() => renewed.check(revoked), {status: 409});
});

test('模型请求发出后撤销中心查看权限，本轮结果不展示，后续只发本场', async t => {
  const {device, authorize, post} = await fixture(t, 10 * minute);
  device.setDecision(result);
  const release = device.pauseDecision();
  const pending = post('analyze', input, 409);
  verify(await device.waitForDecision());
  await authorize([]);
  release();
  const denied = await pending;
  assert.doesNotMatch(JSON.stringify(denied), /下一段同期数据|降低出价/u);
  const current = await post('analyze', {...input, goal: '复查实单进度'});
  assert.doesNotMatch(current.text, /投手经验/u);
  assert.equal(device.inputs.length, 2);
  for (const key of ['投手经验', '经验归纳', '开场参考']) assert.equal(device.inputs[1][key], undefined);
});

test('缺少同阶段样本时仅补本主播其他阶段的核对线索，开播后补注不进入本场', async t => {
  const {center, post, learning, device} = await fixture(t, 50 * minute);
  const {rows: [prior]} = await learning({action: 'operatorLessons', view: 'episodes', kind: 'pause'});
  const request = {action: 'operatorReason', code: 'closing', episodeId: prior.id, roomId: prior.roomId, updatedAt: 0};
  await center.control({action: 'workspace', domain: 'knowledge', request}, 200, center.admin);
  const {rows: [updated]} = await learning({action: 'operatorLessons', view: 'episodes', kind: 'pause'});
  assert.equal(updated.reason.code, 'closing');
  device.setDecision(result);
  await post('analyze', input);
  const data = await device.waitForDecision();
  verify(data);
  assert.ok(data.投手经验.every(row => row.范围 === '同主播' && row.与本场同阶段 === false));
  const pause = data.投手经验.find(row => row.操作类别 === '暂停');
  assert.equal(pause.案例[0].团队事后补注, '未记录');
  assert.equal(pause.支持数, 1);
});
