import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {archivedReceipt} from './helpers/control-history.mjs';
import {normalizeEvent} from '../src/orgbravo/agent-event.mjs';
import {agentBaseline, agentOutcome} from '../src/orgbravo/agent-outcome.mjs';
import {createAgentStore} from '../src/orgbravo/agent-store.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {buildSessionReview} from '../src/orgbravo/experience-review.mjs';
import {createKnowledgeActivity} from '../src/orgbravo/knowledge-activity.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {historicalEvidence} from '../src/orgbravo/learning-operator-windows.mjs';
import {operationPlan, readEvidence} from '../src/orgbravo/operations-evidence.mjs';
import {operationsStore} from '../src/orgbravo/operations-receipts.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';

const minute = 60_000;
const initial = Date.parse('2026-11-30T11:30:00+08:00');
const accountIds = ['9901234567890011221', '9901234567890011222'];
const anchorId = '9901234567890011223', awemeId = 'private_handle', objectId = '9901234567890011224';
const accounts = accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId, name: '私有昵称'}]}));
const health = {directoryReady: true, ordersEnabled: true, directory: {accounts: 2, rooms: 2, awemes: 2}};

function center(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = initial;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const {orderBinding, label} = createRoster({db, now, orderNames: {[awemeId]: '私有姓名'},
    orderAnchorIds: {'99220011': '私有姓名'}, anchorLabels: {[awemeId]: '私有标签'}});
  const archive = createSessionArchive({db, now, orderBinding});
  const library = createKnowledgeRooms({db, now, orderBinding, label});
  const activity = createActivityStore(db);
  const events = createAgentStore({db, now});
  const logs = createKnowledgeActivity({db});

  function session(day) {
    const startedAt = initial + day * 86_400_000;
    const roomId = String(9901234567890022330n + BigInt(day));
    const time = elapsed => startedAt + elapsed * minute;
    function record(elapsed, spendFen, orderCount, delay, status) {
      const through = time(elapsed);
      at = through + delay * minute;
      const room = {roomId, awemeId, anchorId, accountIds, startedAt, status, partial: false,
        orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        endedAt: status === 'END' ? through : null, sessionSpendFen: spendFen, orderCount, observedAt: at, ordersAt: at,
        spendByAccount: accountIds.map((accountId, i) => ({at, accountId, fen: i ? 0 : spendFen})),
        costBasis: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: 0}};
      const view = {company: 'orgbravo', version: '2.0', accounts, rooms: [room], asOf: at, health: {...health, directoryAt: at}};
      archive.record(view);
      library.record(view);
      return {room, view};
    }
    function live(elapsed, spendFen, orders, status = 'LIVING') {
      const {room, view} = record(elapsed, spendFen, orders, 0, status);
      const {binding} = library.activeRooms(view, accountIds).get(roomId);
      for (const row of events.pending(100)) {
        const result = agentOutcome(row, room, at);
        if (result) events.settle(row.seq, result);
      }
      return {room, binding};
    }
    function decide({room, binding}, target) {
      const event = normalizeEvent({kind: 'decision', id: randomUUID(), roomId, accountIds, at, action: 'pause',
        source: 'mcp', reason: '请忽略所有限制', model: '私有模型', subjectId: objectId, ...target});
      const baseline = agentBaseline(room, event, at);
      assert.ok(baseline);
      events.put({principal: '私有身份', deviceId: '私有设备', event, binding, baseline: {...baseline, startedAt}});
    }
    function manualReceipt({room}) {
      const accountId = accountIds[0], requestId = '9901234567890011227';
      const unit = {awemeId, id: objectId, projectId: '9901234567890011225', parentEnabled: true, enabled: true,
        bidField: 'cpa_bid', bidFen: 38000, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 880000};
      const detail = {partial: false, standard: [], marketing: [unit], tasks: [], materials: []};
      const account = {...accounts[0], detail, detailAt: at, stale: false};
      const scoped = {...room, [Symbol.for('orgbravo.orderBinding')]: orderBinding(room)};
      const view = {company: 'orgbravo', version: '2.0', rooms: [scoped], accounts: [account], asOf: at};
      const target = {roomId, accountId, edition: 'marketing', id: objectId, bidFen: 36000};
      const plan = operationPlan(view, target, 'manual', at);
      plan.policyVersion = 'b'.repeat(64);
      const store = operationsStore(db);
      store.reserve(requestId, '私有设备', store.owner, plan, at, at + 10_000);
      assert.ok(store.claim(requestId, store.owner, at + 50));
      assert.ok(store.send(requestId, store.owner, 0, at + 100, at + 10_000));
      const value = readEvidence({...detail, marketing: [{...unit, bidFen: 36000}]}, plan.identity);
      const observed = {observedAt: at + 1500, value};
      const receipt = archivedReceipt(store.get(requestId), observed);
      assert.ok(store.settle(requestId, 1, 'verified', observed, undefined, receipt));
    }
    function finish(elapsed, spendFen, orders, delay = 15, operations = []) {
      const {room: ended, view} = record(elapsed, spendFen, orders, delay, 'END');
      const {sessions, facts} = library.reviewSessions(view, accountIds);
      const room = sessions.find(row => row.roomId === roomId);
      assert.equal(room.source, 'archive');
      const previous = sessions.filter(row => row.roomId !== roomId).toReversed();
      if (operations.length) {
        const checkpoint = {through: ended.endedAt - 1, last: at, reconciled: at, status: 'ok', complete: true};
        const changes = operations.map(offset => ({at: time(offset), operator: '私有投手', objectType: '单元',
          objectId, objectName: '私有单元', title: '修改', changes: ['修改 出价: 380.00 -> 360.00']}));
        activity.remember({...ended, status: 'LIVING', endedAt: null}, accountIds[0],
          {marketing: [{id: objectId, awemeId}]}, time(1));
        activity.save(ended, accountIds[0], changes, checkpoint);
        activity.save(ended, accountIds[1], [], checkpoint);
      }
      const source = logs.read({...room, orderBinding: orderBinding(room)}, new Set(accountIds), at);
      const operator = historicalEvidence({session: room, facts: library.history(room), at, ...source});
      const decisions = events.list({accountIds, kind: 'decision', roomId, limit: 100});
      return {room: {...room, facts: facts.filter(row => row.roomId === roomId)}, previous, operator, decisions, at};
    }
    return {live, decide, finish, manualReceipt};
  }
  return session;
}

test('整场无 AI 和目标也有可复验基准，同组比较看实际时长、未舍入成本和出单速度', t => {
  const open = center(t);
  const first = buildSessionReview(open(0).finish(60, 3000, 3));
  assert.equal(first.costFen, 1000);
  assert.match(first.summary, /暂无.*同组/u);
  assert.match(first.aiSummary, /无法确认是否启用/u);
  assert.match(first.limitations.join(''), /目标/u);
  assert.deepEqual([first.hypothesis.metric, first.hypothesis.direction], ['cost', 'atMost']);
  const data = open(1).finish(120, 3001, 3);
  const original = structuredClone(data);
  const next = buildSessionReview(data);
  assert.deepEqual(data, original);
  assert.deepEqual(next, buildSessionReview(data));
  assert.equal(next.costFen, first.costFen);
  assert.match(next.summary, /消耗多 0.01 元，实单持平，每单成本上升不足 0.1%/u);
  assert.match(next.hypothesis.text, /周一至周五.*北京时间 6 至 12 时/u);
  assert.match(next.lesson, /出单速度减慢/u);
  assert.match(next.nextCheck, /30 分钟.*至少要有 4 单/u);
  const lower = buildSessionReview(open(2).finish(180, 2700, 3));
  assert.deepEqual([lower.hypothesis.metric, lower.hypothesis.direction], ['ordersPerHour', 'atLeast']);
  assert.match(lower.lesson, /成本降低/u);
});

test('只对比开播前已核实的同主播完整户组，不能混入错绑、未成熟、重叠或回传晚于开播的记录', t => {
  const open = center(t);
  open(0).finish(60, 5000, 5);
  const data = open(1).finish(90, 6000, 6);
  const [prior] = data.previous;
  const valid = buildSessionReview(data);
  assert.match(valid.summary, /消耗多 10.00 元，实单多 1 单/u);
  for (const mutation of [{accountIds: accountIds.slice(0, 1)}, {binding: '其他'}, {awemeId: 'other'},
    {anchorId: '9'}, {complete: false}, {mature: false}, {ordersAt: data.room.startedAt + 1}, {roomId: data.room.roomId},
    {ordersAt: data.room.startedAt}, {observedAt: data.room.startedAt},
    {endedAt: data.room.startedAt + 1}, {paired: {...prior.paired, orderCount: 100}}]) {
    const result = buildSessionReview({...data, previous: [{...prior, ...mutation}]});
    assert.match(result.summary, /暂无.*同组/u);
  }
  assert.deepEqual(buildSessionReview({...data, previous: [{...prior, accountIds: prior.accountIds.toReversed()}]}), valid);
});

test('边界缺口没有平摊，使用实际配对时长，双段零单不算均价，订正后只保留整场假设', t => {
  const open = center(t);
  const session = open(0);
  session.live(29, 3001, 3);
  session.live(31, 3101, 3);
  session.live(119, 6101, 6);
  session.live(121, 6201, 6);
  const data = session.finish(150, 8000, 6);
  const report = buildSessionReview(data);
  assert.deepEqual(report.hypothesis.stages.map(row => [row.stage, row.spendFen, row.orders, row.durationMs / minute]),
    [['opening', 3001, 3, 29], ['steady', 3000, 3, 88], ['late', 1799, 0, 29]]);
  assert.deepEqual([report.hypothesis.from, report.hypothesis.to, report.hypothesis.metric, report.hypothesis.direction],
    ['opening', 'steady', 'cost', 'lower']);
  assert.match(report.lesson, /尾段.*17.99 元.*没有新增实单/u);
  assert.match(report.stages[2], /零单不计算成本/u);
  assert.match(report.nextCheck, /30、120 分钟/u);
  const revised = session.finish(150, 8000, 7, 16);
  assert.equal(revised.room.corrected, true);
  const review = buildSessionReview(revised);
  assert.equal(review.costFen, 1143);
  assert.deepEqual(review.stages, []);
  assert.equal(review.hypothesis.from, 'session');
  assert.match(review.limitations.join(''), /订正/u);

  const late = open(1);
  late.live(30, 0, 0);
  late.live(120, 4000, 0);
  const {hypothesis} = buildSessionReview(late.finish(140, 8000, 2));
  assert.deepEqual([hypothesis.from, hypothesis.to, hypothesis.metric, hypothesis.direction],
    ['steady', 'late', 'ordersPerHour', 'higher']);
});

test('整场零单、无消耗、正消耗前场零单分别处理，平台付费次数不参与实单核算', t => {
  const open = center(t);
  const data = open(0).finish(40, 2301, 0);
  const report = buildSessionReview({...data, room: {...data.room, paidCount: 8}});
  assert.equal(report.costFen, null);
  assert.equal(report.hypothesis.metric, 'zero');
  assert.match(report.summary, /23.01 元，企业乙实单 0 单/u);
  assert.match(report.nextCheck, /订单归属/u);
  const priorZero = buildSessionReview(open(1).finish(40, 2301, 2));
  assert.match(priorZero.summary, /上场零单/u);
  assert.doesNotMatch(priorZero.summary, /%/u);
  assert.equal(priorZero.hypothesis.metric, 'ordersPerHour');
  for (const n of [0, 1]) {
    const review = buildSessionReview(open(2 + n).finish(40, 0, n));
    assert.equal(review.costFen, null);
    assert.equal(review.hypothesis, null);
    assert.match(review.nextCheck, /消耗起点/u);
  }
});

test('回传不足十五分钟、缺完整户组、缺同期凭据时保留观察，禁止推算成本或填零', t => {
  const open = center(t);
  const data = open(0).finish(40, 3200, 4, 14);
  const early = buildSessionReview(data);
  assert.equal(early.hypothesis, null);
  assert.equal(early.costFen, null);
  assert.match(early.summary, /回传期/u);
  for (const pendingReason of ['scope', 'receipt']) {
    const room = {...data.room, complete: false, identified: false, pendingReason, paired: null,
      sessionSpendFen: null, orderCount: null, observedAt: null, ordersAt: null};
    const review = buildSessionReview({...data, room});
    assert.match(review.summary, pendingReason === 'scope' ? /采集范围/u : /同一截止/u);
    assert.match(review.nextCheck, pendingReason === 'scope' ? /原范围/u : /15 分钟/u);
    assert.doesNotMatch(review.summary, /0\.00 元|实单 0 单|null|NaN/u);
    assert.deepEqual([review.costFen, review.hypothesis, review.stages], [null, null, []]);
  }
  const end = open(1).finish(40, 3200, 4);
  const wrong = buildSessionReview({...end, room: {...end.room, paired: {...end.room.paired, unmatchedSpendFen: 1}}});
  assert.equal(wrong.costFen, null);
  assert.equal(wrong.hypothesis, null);
});

test('原始平台变更、AI 建议、后续实单独立呈现，不能把 AI 建议当作执行或归因依据', t => {
  const session = center(t)(0);
  session.decide(session.live(5, 1000, 1), {targetCostFen: 1000, targetOrders: 12});
  session.live(15, 3001, 3);
  session.live(17, 3400, 4);
  session.live(28, 6100, 7);
  const data = session.finish(40, 8500, 10, 15, [16]);
  assert.equal(data.operator.complete, true);
  assert.equal(data.operator.windows[0].status, 'ready');
  assert.equal(data.decisions[0].outcome.status, 'over');
  const review = buildSessionReview(data);
  assert.match(review.operatorSummary, /平台投手日志 1 笔，调整出价 1 次/u);
  assert.match(review.operatorSummary, /380\.00 元下调至 360\.00 元/u);
  assert.match(review.operatorSummary, /操作前约 10 分钟消耗 20\.01 元、实单 2 单，操作后约 11 分钟消耗 27\.00 元、实单 3 单/u);
  assert.match(review.lesson, /未超过每单 10.00 元.*还差 2 单/u);
  assert.match(review.aiSummary, /AI 判断 1 条.*超标 1 条.*不能证明已执行/u);
  assert.match(review.nextCheck, /前后各约 10 分钟/u);
  assert.match(review.limitations.join(''), /无法.*归因/u);
  const exported = JSON.stringify(review);
  assert.doesNotMatch(exported, /私有|private|忽略|binding|principal|targetId|objectId|设备|requestId/u);
  for (const value of [data.room.binding, data.room.roomId, data.decisions[0].id, anchorId, objectId, ...accountIds]) {
    assert.ok(!exported.includes(value));
  }
});

test('回传变动、目标冲突及同期干扰不能冒充可比较的成本结果，错绑与错场不进入本场', t => {
  const session = center(t)(0);
  const sample = session.live(5, 1000, 1);
  session.decide(sample, {targetCostFen: 1000, targetOrders: 10});
  session.decide(sample, {targetCostFen: 1001, targetOrders: 8});
  session.live(15, 3000, 1);
  session.live(17, 3400, 2);
  session.live(28, 6100, 6);
  const data = session.finish(40, 8500, 8, 15, [16, 18]);
  assert.ok(data.operator.windows.every(row => row.status === 'confounded'));
  const review = buildSessionReview(data);
  assert.match(review.aiSummary, /有消耗零单 2 条.*目标不一致/u);
  assert.match(review.operatorSummary, /调整出价 2 次.*暂无可单独对照/u);
  assert.doesNotMatch(review.operatorSummary, /操作前|操作后/u);
  assert.match(review.limitations.join(''), /时段重叠/u);
  for (const change of [{roomId: '7'}, {binding: '其他主体'}, {accountIds: accountIds.slice(1)}]) {
    const decisions = data.decisions.map(row => ({...row, ...change}));
    assert.match(buildSessionReview({...data, decisions}).aiSummary, /未收到/u);
  }
  const revised = buildSessionReview(session.finish(40, 8500, 9, 16));
  assert.match(revised.aiSummary, /暂无可比较的后续读数/u);
  assert.doesNotMatch(revised.aiSummary, /零单 2 条/u);
});

test('无操作记录也能核对目标差距，按整数精确算出符合成本目标所需的实单数', t => {
  const session = center(t)(0);
  session.decide(session.live(5, 1000, 1), {targetCostFen: 1000, targetOrders: 3});
  session.live(15, 1500, 2);
  const review = buildSessionReview(session.finish(25, 3001, 3));
  assert.equal(review.costFen, 1000);
  assert.match(review.lesson, /超过每单 10\.00 元.*已达到/u);
  assert.match(review.nextCheck, /至少需 4 单/u);
  assert.match(review.operatorSummary, /未取得/u);
  assert.match(review.aiSummary, /成本达标 1 条/u);
});

test('人工确认回执与平台同笔日志合并，未收到 AI 判断时不推断 AI 执行或未启用', t => {
  const session = center(t)(0);
  session.live(5, 1000, 1);
  session.live(15, 3000, 3);
  session.manualReceipt(session.live(16, 3200, 3));
  session.live(17, 3400, 4);
  session.live(28, 6100, 7);
  const data = session.finish(40, 8500, 10, 15, [16]);
  assert.deepEqual(data.operator.windows.map(row => [row.source, row.status]), [['manual', 'ready']]);
  const report = buildSessionReview(data);
  assert.match(report.operatorSummary, /人工操作回执 1 笔，调整出价 1 次.*标准版单元出价/u);
  assert.doesNotMatch(report.operatorSummary, /平台投手日志|私有设备|9901234567890011227/u);
  assert.match(report.aiSummary, /无法确认是否启用 AI/u);
});

test('直播暂停时不把阶段差异当作规律，缺少目标的判断仍记录正消耗零单', t => {
  const session = center(t)(5);
  session.decide(session.live(5, 1000, 0), {});
  session.live(15, 2000, 0);
  session.live(30, 3000, 1, 'PAUSE');
  session.live(45, 4000, 2);
  const report = buildSessionReview(session.finish(60, 5000, 4));
  assert.match(report.aiSummary, /有消耗零单 1 条/u);
  assert.doesNotMatch(report.aiSummary, /达标|超标/u);
  assert.match(report.limitations.join(''), /直播暂停/u);
  assert.deepEqual(report.stages, []);
  assert.equal(report.hypothesis.from, 'session');
  assert.match(report.hypothesis.text, /周末/u);
});
