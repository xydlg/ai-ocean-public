import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {operatorStudy} from '../orgbravo/tests/orgbravo-learning-operator-history-fixture.mjs';
import * as orgbravo from '../orgbravo/src/orgbravo/client-analysis.mjs';
import * as orgalpha from '../orgalpha/src/orgalpha/client-analysis.mjs';
import {createLearning as tdLearning} from '../orgbravo/src/orgbravo/learning.mjs';
import {createLearning as ddLearning} from '../orgalpha/src/orgalpha/learning.mjs';
import {createLearningStore as tdStore} from '../orgbravo/src/orgbravo/learning-store.mjs';
import {createLearningStore as ddStore} from '../orgalpha/src/orgalpha/learning-store.mjs';
import {historyContent} from '../orgalpha/src/orgalpha/client-analysis-history.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {parseSceneSummary} from '../orgbravo/src/orgbravo/operator-scene.mjs';

const start = Date.parse('2026-11-01T09:00:00+08:00');
const accountIds = ['900000001', '900000002'];
const identity = {anchorId: '910000001', awemeId: '验证样本甲', anchorName: '验证主播甲', accountIds};
const knowledge = {admin: true, local: true, read: true, revision: '4'.repeat(64)};
const scope = 'a'.repeat(64);
const signal = new AbortController().signal;
const model = 'analysis-local';
const goal = '目标实单成本 50.00 元/单，目标出单量 100 单。';

function realOrders() {
  const {view} = operatorStudy({start, ...identity, learningKey: 'f'.repeat(64)});
  const state = view(1, 5, 1200, 2);
  state.health.knowledge = {...knowledge};
  return state;
}

function adPayments() {
  const at = start + 300000;
  const room = {company: 'orgalpha', ...identity, roomId: '920000001', startedAt: start, observedAt: at,
    endedAt: null, status: 'LIVING', adEligible: true, dataIssue: 'binding', partial: true, orderCount: null,
    ordersAt: null, costBasis: null, learningKey: null, sessionSpendFen: null,
    adSamples: accountIds.map(accountId => ({accountId, at, paid: 2, fen: 1200}))};
  room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'auto', ordersEnabled: false, adScope: 'room',
    targetCostFen: 1000, targetCount: 4}, at);
  return {company: 'orgalpha', version: '2.0', asOf: at, controlAccountIds: accountIds,
    accounts: accountIds.map(accountId => ({accountId, company: 'orgalpha', awemes: [{awemeId: identity.awemeId}]})),
    rooms: [room], health: {directoryReady: true, directoryAt: at, ordersEnabled: false, knowledge: {...knowledge}}};
}

for (const [label, snapshot, client, createLearning, createStore] of [
  ['企业乙', realOrders, orgbravo, tdLearning, tdStore], ['企业甲', adPayments, orgalpha, ddLearning, ddStore],
]) {
  test(label + '开场、定期请求和本机加密记录可按序号核对，撤权后隐藏场景', async () => {
    using db = new DatabaseSync(':memory:');
    const state = snapshot(), [room] = state.rooms;
    const {roomId} = room;
    const service = createLearning({db, scope, now: () => state.asOf, demo: false});
    const store = createStore({db, scope});
    service.observe(state);
    const apply = body => service.request(body, {view: state, signal});
    const options = {roomId, accountIds, model, history: true, goal};
    const evidence = client.buildAnalysis(state, options, state.asOf);
    const begin = crossAccount => service.begin({room: evidence.learningRoom(), kind: 'analysis', model, accountId: null,
      edition: 'room', paired: true, history: true, crossAccount, input: evidence.input});
    for (const periodic of [false, true]) {
      const ticket = begin(!periodic);
      assert.equal(ticket.canReferenceReviews(), true);
      const summary = periodic ? '原文 场景复核｜开场｜放量｜已有转化｜改善复现｜4｜3｜1｜1' :
        '原文\n场景复核｜开场｜放量｜已有转化｜风险提示｜2｜0｜2｜2';
      const scene = {范围: periodic ? '同主播' : '跨主播', ...parseSceneSummary(summary), 匹配依据: '本场同期累计'};
      const operatorLessons = [{范围: '同主播', 阶段: '开场', 策略: '放量', 操作类别: '提高出价', 等级: '单次',
        支持数: 0, 反例数: 1, 场景复核: scene, 案例: [{主窗口: {}}]}];
      const joined = {...evidence, operatorLessons};
      if (client === orgalpha) joined.input = historyContent(evidence.input, joined);
      const content = client.analysisRequestContent(joined, ticket);
      assert.match(content.instructions, /sceneUse/u);
      assert.match(content.instructions, client === orgalpha ? /转化只指整场广告归因付费次数/u : /转化只指企业乙实单/u);
      assert.deepEqual(JSON.parse(content.input).投手经验[0].场景复核, scene);
      assert.doesNotMatch(content.input, /原文|场景复核｜/u);
      const sceneUse = periodic ? [] : [1];
      ticket.primary({text: '核对同期变化。', assessment: {reason: 'risk', hold: null, chosen: null, review: 'next', sceneUse}},
        undefined, operatorLessons);
      ticket.record({phase: 'observed', action: 'observe', periodic, reason: '本场分析', operatorLessons});
      const saved = store.list('decision').find(row => !!row.periodic === periodic);
      assert.deepEqual(saved.sceneHits, [scene]);
      assert.deepEqual(saved.sceneUse, sceneUse);
      assert.deepEqual(saved.adopted, []);
      assert.deepEqual(saved.offered, []);
      const detail = await apply({action: 'detail', roomId});
      const shown = detail.decisions.find(row => !!row.periodic === periodic);
      assert.match(shown.comparison, periodic ? /改善复现.*模型反馈未参考/u : /风险提示.*模型反馈参考了第 1 条/u);
      assert.doesNotMatch(shown.input, /场景复核|原文|投手经验/u);
    }
    const rows = db.prepare("SELECT payload FROM learning_log WHERE kind='decision'").all();
    assert.equal(rows.length, 2);
    for (const {payload} of rows) assert.doesNotMatch(Buffer.from(payload).toString(), /sceneHits|sceneUse|风险提示|改善复现/u);
    state.health.knowledge = {...knowledge, admin: false, read: false, revision: '6'.repeat(64)};
    const detail = await apply({action: 'detail', roomId});
    assert.equal(detail.decisions.length, 2);
    for (const row of detail.decisions) {
      assert.equal(row.sceneHits, undefined);
      assert.equal(row.sceneUse, undefined);
      assert.doesNotMatch(row.comparison, /场景复核|模型反馈/u);
    }
  });
}
