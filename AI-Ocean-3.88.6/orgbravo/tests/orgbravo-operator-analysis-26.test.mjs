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
import {centerRecords, minute, operatorStudy, targetId} from './orgbravo-learning-operator-history-fixture.mjs';

const day = 1440 * minute;
const signal = () => AbortSignal.timeout(10_000);
const model = 'analysis-local-26';
const {roomId} = demoAccounts[0].host;
const personal = demoAccounts.slice(0, 2);
const team = demoAccounts.slice(2);
const accountIds = personal.map(row => row.accountId);
const request = {roomId, accountIds, model, goal: '目标实单成本 50.00 元/单，目标出单量 100 单。'};
const bid = '出价: 360.00 -> 380.00', decrease = '出价: 380.00 -> 360.00';
const budget = '预算: 1000.00 -> 1200.00', cut = '预算: 1200.00 -> 1000.00';

async function context(t) {
  const scenario = operatorScenario(Date.parse('2026-12-14T09:00:00+08:00'));
  const {db, center, now, call, tokens} = await scenario.fixture(t, [], [[], []]);
  center.center.watch('desk', accountIds, accountIds);
  await center.center.tick();
  const origin = Math.floor(now() / 1000) * 1000 - 18 * day;
  const {record} = centerRecords(db, origin);
  const history = createActivityStore(db);
  let index = 0;
  function add(accounts, offset, changes, after, hasOwner = true) {
    const start = origin + offset;
    const {awemeId, anchorId, name: anchorName} = accounts[0].host;
    const ids = accounts.map(row => row.accountId);
    const {view, firstAction} = operatorStudy({start, accountIds: ids, anchorId, anchorName, awemeId});
    const readings = after ? [[5, 1000, 1], [15, 3000, 3], [17, 3400, 4], [28, ...after]] : [];
    const id = String(910026000000 + ++index);
    let room;
    for (const point of [...readings, [55, 9000, 12]]) {
      const state = view(0, ...point);
      [room] = state.rooms;
      room.roomId = id;
      room.startedAt -= 50 * minute;
      record(state);
    }
    const live = {...room, endedAt: null, status: 'LIVING'};
    const entries = changes.map((line, n) => ({at: firstAction(0) + n * 5000, operator: '匿名校验投手',
      objectType: '单元', objectId: targetId, objectName: '不应展示的原始名称', title: '修改', changes: ['修改 ' + line]}));
    if (hasOwner) history.remember(live, ids[0], {marketing: [{id: targetId, awemeId}]}, live.startedAt + minute);
    const checkpoint = {through: room.endedAt - 1, last: room.ordersAt, reconciled: room.ordersAt, status: 'ok', complete: true};
    for (const account of ids) history.save(room, account, account === ids[0] ? entries : [], checkpoint);
  }
  async function load(who) {
    if (who === 'desk') {
      const {operators, version} = await call('admin', {action: 'permissions'}, 200);
      const {confirmation} = operators.find(row => row.deviceId === who);
      await call('admin', {action: 'grant', deviceId: who, accountIds, version, confirmation}, 200);
    }
    const connection = {url: new URL(center.url), token: tokens[who]};
    const scope = randomBytes(32).toString('hex');
    const sync = createKnowledgeSync({connection, scope, now, lifetime: signal()});
    const read = (detail, active) => centerState(connection, active, detail);
    const evidence = await collectAnalysis(read, request, signal(), now);
    const view = evidence.reviewState(), room = evidence.learningRoom();
    const local = new DatabaseSync(':memory:');
    t.after(() => local.close());
    const service = createLearning({db: local, now, scope, demo: false});
    service.observe(view);
    const settings = body => service.request(body, {view, signal: signal()});
    const setHistory = async history => {
      const {settings: list} = await settings({action: 'overview'});
      const {roomToken, updatedAt} = list.find(item => item.roomId === roomId);
      await settings({action: 'settings', roomId, roomToken, updatedAt, history});
    };
    const opening = async () => {
      const ticket = service.begin({kind: 'analysis', room, model, accountId: null, edition: 'room',
        input: evidence.input, paired: !!evidence.sample.paired});
      const joined = await loadAnalysisReferences(sync, evidence, ticket, signal());
      const content = analysisRequestContent(joined, ticket, active => read('summary', active));
      await content.beforeSend?.(signal());
      return {data: JSON.parse(content.input), content, joined, ticket};
    };
    const managed = async () => {
      const grant = {roomId, accountIds, model, targetCostFen: 5000, targetOrders: 100};
      const latest = await centerState(connection, signal());
      const {input, instructions} = roomPlan(latest, grant, now(), []);
      const ticket = service.begin({...grant, kind: 'managed', accountId: null, edition: 'mixed', room, input});
      return managedAnalysisReferences({sync, view: latest, room, grant, ticket, input, instructions, now, signal: signal()});
    };
    return {view, settings, setHistory, opening, managed};
  }
  return {add, load, call};
}

function noIdentity(rows) {
  const text = JSON.stringify(rows);
  assert.doesNotMatch(text, /匿名校验投手|不应展示|910026|8100437|修改 |[0-9a-f]{64}|anchorName|roomId|episodeId|learningKey/u);
  for (const {accountId, name, host} of demoAccounts) {
    for (const value of [accountId, name, ...Object.values(host)]) assert.ok(!text.includes(value));
  }
}

test('同阶段有五十组以上本人操作时仍取得团队稳定经验和反例，优先于单次和观察', async t => {
  const {add, load, call} = await context(t);
  for (let n = 0; n < 4; n++) add(team, n * day, [bid], n === 1 ? [6600, 5] : [5400, 7]);
  for (let n = 0; n < 5; n++) add(personal, (n + 4) * day, [decrease], n === 2 ? [6600, 5] : [4500, 6]);
  add(personal, 9 * day, [bid], [5400, 7]);
  const edits = [bid, decrease, budget, cut, '投放状态: 开启 -> 暂停', '投放状态: 暂停 -> 开启'];
  for (let mask = 1; mask < 2 ** edits.length; mask++) {
    const steps = edits.filter((_, bit) => mask & (1 << bit));
    if (steps.length > 1) add(personal, 10 * day + 120 * mask * minute, steps, [5400, 7]);
  }
  const params = {action: 'operatorLessons', referenceRoomId: roomId, stage: 'steady', limit: 50};
  const first = await call('admin', {...params, view: 'episodes'}, 200);
  assert.equal(first.truncated, true);
  const lessons = await call('admin', params, 200);
  assert.equal(lessons.truncated, true);
  const {opening, view} = await load('admin');
  const {data, joined} = await opening();
  const rows = data.投手经验;
  noIdentity(rows);
  assert.ok(rows.length <= 6 && rows.length + (data.经验归纳?.length ?? 0) <= 8);
  assert.deepEqual(rows.slice(0, 2).map(row => [row.范围, row.阶段, row.等级, row.操作类别]),
    [['同主播', '中段', '稳定', '降低出价'], ['跨主播', '中段', '稳定', '提高出价']]);
  for (const row of rows.slice(0, 2)) {
    assert.deepEqual([row.支持数, row.反例数], [4, 1]);
    assert.deepEqual(row.案例.map(item => item.结果), ['反例', '支持']);
  }
  assert.ok(rows[1].案例.every(item => !item.同主播));
  assert.match(rows[1].用途, /风险/u);
  const narrow = structuredClone(view);
  narrow.accounts.find(row => row.accountId === team[0].accountId).awemes = [];
  assert.throws(() => authorizeAnalysisResult(narrow, request, joined, {text: '复核'}), {status: 409});
});

test('调价、加预算整组提供，保留末笔和前后读数，单次只提示复查，记录不保存案例明细', async t => {
  const {add, load} = await context(t);
  const series = Array.from({length: 6}, (_, i) => '出价: ' + (310 + i * 10) + ' -> ' + (320 + i * 10));
  add(personal, day, [...series, budget], [6000, 5]);
  const {opening, settings} = await load('admin');
  const {data, content, joined, ticket} = await opening();
  const [group] = data.投手经验;
  noIdentity(data.投手经验);
  assert.deepEqual([group.操作类别, group.操作组数, group.总笔数, group.案例.length], ['组合调整', 1, 7, 1]);
  assert.deepEqual([group.组合方向, group.等级, group.支持数, group.反例数], ['提高出价并增加预算', '单次', 0, 1]);
  assert.match(group.用途, /复查|核对/u);
  assert.match(group.核对事项, /整组/u);
  const [sample] = group.案例;
  assert.match(sample.操作路径, /提高出价.*增加预算/u);
  assert.equal(sample.操作.length, 6);
  assert.equal(sample.操作.at(-1).动作, '预算');
  assert.equal(sample.另有未列操作笔数, 1);
  assert.equal(sample.主窗口.前段.实单数, 2);
  assert.equal(sample.主窗口.后段.实单数, 1);
  assert.deepEqual(sample.整组变化, {耗速: '上升', 单速: '下降', 实单成本: '上升'});
  assert.match(content.instructions, /不得拆分.*不能证明因果/u);
  ticket.record({phase: 'observed', action: 'observe', periodic: true, reason: '仅核对',
    operatorLessons: joined.operatorLessons, patternCount: joined.patterns?.length});
  const {decisions: [saved]} = await settings({action: 'detail', roomId});
  assert.equal(saved.periodic, true);
  assert.match(saved.comparison, /匿名投手经验.*组合调整/u);
  assert.equal(JSON.parse(saved.input).投手经验, undefined);
  assert.deepEqual(saved.adopted, []);
});

test('已核实旧场只有操作时最多提供一条匿名路径，不给托管，不提供金额和效果', async t => {
  const {add, load} = await context(t);
  add(personal, day, [bid, budget], null);
  add(personal, 2 * day, [decrease], null);
  const {opening, setHistory, managed} = await load('desk');
  const {data, content} = await opening();
  const rows = data.投手经验;
  noIdentity(rows);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.等级, '仅观察');
  assert.match(row.用途, /仅核对操作路径/u);
  assert.deepEqual([row.支持数, row.反例数, row.案例.length, row.案例[0].主窗口], [0, 0, 1, null]);
  assert.doesNotMatch(JSON.stringify(row), /金额分|变化分|实单数|消耗分|开播后秒/u);
  assert.match(content.instructions, /操作路径.*不得.*效果/u);
  await setHistory(true);
  await assert.rejects(content.beforeSend(signal()), {status: 409});
  const history = await managed();
  assert.equal(history && JSON.parse(history.input).投手经验, undefined);
});

test('经其他历史快照核对的旧场，仅提示对象归属待核，无归属凭据时不进入分析', async t => {
  const {add, load, call} = await context(t);
  add(personal, day, [bid, budget], null, false);
  const {opening, setHistory, managed} = await load('desk');
  assert.equal((await opening()).data.投手经验, undefined);
  add(personal, 2 * day, [], null);
  const query = {action: 'operatorLessons', referenceRoomId: roomId, view: 'episodes', stage: 'steady'};
  const {rows: [event]} = await call('admin', query, 200);
  assert.equal(event.complete, false);
  assert.equal(event.ownerEvidence, 'historical');
  assert.equal(event.primary, null);
  assert.equal((await opening()).data.投手经验, undefined);
  await setHistory(true);
  const {data, content} = await opening();
  const [path] = data.投手经验;
  noIdentity(path);
  assert.match(path.用途, /仅核对操作路径.*归属.*待核/u);
  assert.equal(path.案例[0].日志完整, false);
  assert.equal(path.案例[0].主窗口, null);
  assert.doesNotMatch(JSON.stringify(path), /金额分|变化分|实单数|消耗分|开播后秒|整组变化/u);
  const history = await managed();
  assert.equal(history && JSON.parse(history.input).投手经验, undefined);
  await setHistory(false);
  await assert.rejects(content.beforeSend(signal()), {status: 409});
  assert.equal((await opening()).data.投手经验, undefined);
});

test('出价和预算同降按整组保留反例，异向只观察，零单不推算成本，托管只读核对', async t => {
  const {add, load} = await context(t);
  for (let n = 0; n < 4; n++) {
    add(personal, n * day, n % 2 ? [decrease, cut] : [cut, decrease], n === 1 ? [6700, 4] : [4500, 6]);
  }
  add(personal, 5 * day, [bid, cut], [5600, 6]);
  const {opening, setHistory, managed} = await load('desk');
  await setHistory(true);
  const {data} = await opening();
  const [down, mixed] = data.投手经验;
  assert.deepEqual([down.组合方向, down.等级, down.支持数, down.反例数], ['降低出价并降低预算', '可参考', 3, 1]);
  assert.deepEqual(down.案例.map(row => row.结果), ['反例', '支持']);
  assert.equal(down.案例[0].整组变化.实单成本, null);
  assert.deepEqual([mixed.组合方向, mixed.等级, mixed.支持数, mixed.反例数], [undefined, '仅观察', 0, 0]);
  assert.match(mixed.用途, /仅提示复查/u);
  const history = await managed();
  assert.deepEqual(JSON.parse(history.input).投手经验, data.投手经验);
  assert.match(history.instructions, /仅观察.*不得作为托管决策依据.*不能据此选择本场对象、金额或联动动作/u);
});
