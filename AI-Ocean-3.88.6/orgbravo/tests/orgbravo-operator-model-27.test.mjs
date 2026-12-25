import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {analysisRequestContent, authorizeAnalysisResult, collectAnalysis, loadAnalysisReferences, managedAnalysisReferences}
  from '../src/orgbravo/client-analysis.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {createKnowledgeSync} from '../src/orgbravo/knowledge-sync.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {roomPlan} from '../src/orgbravo/room-plan.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';
import {centerRecords, minute, operatorStudy} from './orgbravo-learning-operator-history-fixture.mjs';

const day = 1440 * minute;
const {roomId, awemeId, anchorId, name: anchorName} = demoAccounts[0].host;
const accountIds = demoAccounts.slice(0, 2).map(row => row.accountId);
const model = 'local-analysis-27';
const request = {roomId, accountIds, model, goal: '目标实单成本 50.00 元/单，目标出单量 100 单。'};
const signal = () => AbortSignal.timeout(10_000);
const projectId = '99900071001', taskId = '99900071002', linked = '99900071003';

function history(db, start, readings) {
  const {record} = centerRecords(db, start);
  const {view, firstAction} = operatorStudy({start, accountIds, awemeId, anchorId, anchorName});
  const store = createActivityStore(db);
  for (const [n, {after, interference, extended}] of readings.entries()) {
    let room;
    for (const point of [[5, 1000, 1], [15, 3000, 3], [19, 3400, 4], [27, 4500, 5],
      [29, 5000, 5], [39, ...after], [55, 10000, 12]]) {
      const state = view(n, ...point);
      [room] = state.rooms;
      room.startedAt -= 50 * minute;
      record(state);
    }
    const live = {...room, status: 'LIVING', endedAt: null};
    store.remember(live, accountIds[0], {standard: [{id: projectId, projectId, awemeId}],
      tasks: [taskId, linked].map(id => ({id, projectId, enabled: true}))}, live.startedAt + minute);
    const row = {objectType: '项目', objectId: projectId, objectName: '禁止透出的项目', operator: '禁止透出的投手'};
    const at = firstAction(n);
    const budgets = extended ? Array.from({length: 5}, (_, i) => ({...row, at: at + (5 + i) * minute, title: '修改',
      changes: [`修改 预算: ${1000 + 100 * i} -> ${1100 + 100 * i}`]})) : [];
    const logs = [
      {...row, at, title: '修改项目出价', changes: ['修改 项目出价: 360 -> 380']},
      {...row, at: at + 1000, title: '修改定向调控任务(系统联动修改): ' + linked, changes: ['修改 出价: 414 -> 437']},
      {...row, at: at + minute, title: '新建定向调控任务: ' + taskId, changes: []},
      {...row, at: at + 4 * minute, title: '修改调控任务: ' + taskId, changes: ['修改 启停状态: 暂停 -> 启用']},
      ...budgets,
      {...row, at: at + 12 * minute, title: '修改项目出价', changes: ['修改 项目出价: 380 -> 400']},
    ];
    if (interference) logs.push({...row, at: at + 15 * minute, operator: '系统', title: '修改项目出价',
      changes: ['修改 项目出价: 400 -> 410']});
    const checkpoint = {through: room.endedAt - 1, reconciled: room.ordersAt, last: room.ordersAt, status: 'ok', complete: true};
    for (const id of accountIds) store.save(room, id, id === accountIds[0] ? logs : [], checkpoint);
  }
}

async function fixture(t, readings) {
  const scenario = operatorScenario(Date.parse('2026-12-14T09:00:00+08:00'));
  const {center, db, tokens, now, call, advance} = await scenario.fixture(t, [], [[], []]);
  center.center.watch('desk', accountIds, accountIds);
  await center.center.tick();
  history(db, Math.floor(now() / 1000) * 1000 - 14 * day, readings);
  async function authorize(ids) {
    const {operators, version} = await call('admin', {action: 'permissions'}, 200);
    const {confirmation} = operators.find(row => row.deviceId === 'desk');
    await call('admin', {action: 'grant', deviceId: 'desk', accountIds: ids, confirmation, version}, 200);
  }
  await authorize(accountIds);
  const connection = {url: new URL(center.url), token: tokens.desk};
  const scope = randomBytes(32).toString('hex');
  const sync = createKnowledgeSync({connection, scope, now, lifetime: signal()});
  const read = (detail, active) => centerState(connection, active, detail);
  const latest = active => read('summary', active);
  const evidence = await collectAnalysis(read, request, signal(), now);
  const view = evidence.reviewState(), room = evidence.learningRoom();
  const local = new DatabaseSync(':memory:');
  t.after(() => local.close());
  const service = createLearning({db: local, now, scope, demo: false});
  service.observe(view);
  const settings = body => service.request(body, {view, signal: signal()});
  async function enable(history) {
    const {settings: list} = await settings({action: 'overview'});
    const {roomToken, updatedAt} = list.find(item => item.roomId === roomId);
    await settings({action: 'settings', roomId, roomToken, updatedAt, history});
  }
  async function analysis() {
    const ticket = service.begin({kind: 'analysis', room, model, accountId: null, edition: 'room',
      input: evidence.input, paired: !!evidence.sample.paired});
    const joined = await loadAnalysisReferences(sync, evidence, ticket, signal());
    const content = analysisRequestContent(joined, ticket, latest);
    await content.beforeSend?.(signal());
    return {data: JSON.parse(content.input), content, joined};
  }
  async function managed() {
    const grant = {roomId, accountIds, model, targetCostFen: 5000, targetOrders: 100};
    const state = await centerState(connection, signal());
    const plan = roomPlan(state, grant, now(), []);
    const ticket = service.begin({...grant, room, kind: 'managed', accountId: null, edition: 'mixed', input: plan.input});
    const reference = await managedAnalysisReferences({sync, view: state, room, grant, ticket,
      input: plan.input, instructions: plan.instructions, now, signal: signal()});
    return {plan, reference};
  }
  return {analysis, managed, authorize, latest, enable, call, advance: async ms => {
    advance(ms);
    await center.center.tick();
  }};
}

const good = {after: [6600, 8]}, bad = {after: [8200, 6]};

test('同主播整套提价与任务操作跨十二分钟，初判优先反例、完整保留对象顺序和前中后，托管沿用本场授权', async t => {
  const {analysis, managed, enable, latest, authorize, call} = await fixture(t, [good, bad, good, good]);
  const query = {action: 'operatorLessons', referenceRoomId: roomId, stage: 'steady'};
  const sequences = await call('desk', {...query, view: 'sequences'}, 200);
  assert.equal(sequences.rows.length, 4);
  assert.ok((await call('desk', {...query, view: 'episodes'}, 200)).total > sequences.total);
  assert.equal((await managed()).reference, undefined);
  await enable(true);
  const {data, content, joined} = await analysis();
  assert.equal(data.投手经验.length, 1);
  const [row] = data.投手经验;
  assert.deepEqual([row.策略, row.阶段, row.操作组数, row.总笔数, row.支持数, row.反例数], ['放量', '中段', 4, 12, 3, 1]);
  assert.deepEqual([row.改善信号组数, row.风险信号组数, row.仅观察组数], [3, 1, 0]);
  assert.deepEqual(row.案例.map(item => [item.结果, item.信号]), [['反例', '风险信号'], ['支持', '改善信号']]);
  const [sample] = row.案例;
  assert.deepEqual(sample.对象顺序, [1, 2, 1]);
  assert.deepEqual([sample.系统联动条数, sample.同期新建相关任务数], [1, 1]);
  assert.match(sample.操作路径, /对象1提高出价.*对象2开启.*对象1提高出价/u);
  assert.deepEqual(sample.操作.map(step => step.开播后秒), [66 * 60, 70 * 60, 78 * 60]);
  assert.deepEqual(sample.操作间读数, [
    {笔次: 2, 距该笔秒: 60, 中段已过秒: 240, 中段累计消耗分: 400, 中段累计实单数: 1},
    {笔次: 3, 距该笔秒: 60, 中段已过秒: 720, 中段累计消耗分: 1500, 中段累计实单数: 2},
  ]);
  assert.deepEqual(sample.主窗口, {窗口分钟: 10, 前段: {时长秒: 600, 消耗分: 2000, 实单数: 2},
    中段: {时长秒: 840, 消耗分: 2000, 实单数: 2}, 后段: {时长秒: 600, 消耗分: 3200, 实单数: 1}, 状态: '读数齐全'});
  assert.doesNotMatch(JSON.stringify(row), /禁止透出|修改|99900071|987630|roomId|anchorName|episodeId|[a-f0-9]{64}/u);
  assert.match(content.instructions, /先核对反例.*对象顺序.*本场或其他案例.*不能证明因果/u);
  const {plan, reference} = await managed();
  const {投手经验, 经验归纳, ...current} = JSON.parse(reference.input);
  assert.deepEqual(投手经验, data.投手经验);
  assert.deepEqual(current, JSON.parse(plan.input));
  assert.match(reference.instructions, /历史对象序号与授权对象无关.*禁止仅因历史经验/u);
  reference.check(await latest(signal()));
  await authorize([]);
  await assert.rejects(content.beforeSend(signal()), {status: 409});
  const revoked = await latest(signal());
  assert.throws(() => reference.check(revoked), {status: 409});
  assert.throws(() => authorizeAnalysisResult(revoked, request, joined, {text: '核对实单'}), {status: 409});
});

test('同期干扰的风险和改善只提示，风险在前且不计票，关闭或过期后不再发送', async t => {
  const {analysis, managed, enable, advance} = await fixture(t, [{...bad, interference: true}, {...good, interference: true}]);
  await enable(true);
  const {data, content} = await analysis();
  const [row] = data.投手经验;
  assert.deepEqual([row.等级, row.反例数, row.支持数, row.风险信号组数, row.改善信号组数], ['仅观察', 0, 0, 1, 1]);
  assert.deepEqual(row.案例.map(item => [item.结果, item.信号]), [['仅观察', '风险信号'], ['仅观察', '改善信号']]);
  assert.ok(row.案例.every(item => item.主窗口.状态 === '同期有其他干扰' && !item.整组变化));
  assert.match(row.用途, /仅提示复查/u);
  assert.match(content.instructions, /信号组数.*不另计票/u);
  const {reference} = await managed();
  assert.match(reference.instructions, /仅观察.*不得作为托管决策依据/u);
  await enable(false);
  await assert.rejects(content.beforeSend(signal()), {status: 409});
  assert.equal((await analysis()).data.投手经验, undefined);
  assert.equal((await managed()).reference, undefined);
  await enable(true);
  const fresh = await analysis();
  await advance(6 * minute);
  await assert.rejects(fresh.content.beforeSend(signal()), {status: 409});
});

test('八笔回放保留中间调整及原始笔次，仅观察的风险与可比支持分开提供', async t => {
  const {analysis} = await fixture(t, [{...bad, extended: true, interference: true}, {...good, extended: true}]);
  const {data} = await analysis();
  const [row] = data.投手经验;
  assert.deepEqual([row.策略, row.等级, row.支持数, row.反例数, row.仅观察组数], ['放量', '单次', 1, 0, 1]);
  assert.deepEqual(row.案例.map(item => [item.结果, item.信号]), [['仅观察', '风险信号'], ['支持', '改善信号']]);
  for (const sample of row.案例) {
    assert.deepEqual(sample.对象顺序, [1, 2, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(sample.操作间读数.map(point => point.笔次), [2, 8]);
    assert.equal(sample.操作路径.split(' → ').length, 8);
    assert.match(sample.操作路径, /110000至120000分.*120000至130000分.*对象1提高出价$/u);
    assert.doesNotMatch(sample.操作路径, /禁止透出|99900071|…/u);
  }
});
