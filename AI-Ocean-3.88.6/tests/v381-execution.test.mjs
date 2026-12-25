import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const startedAt = Date.UTC(2026, 10, 1), endedAt = startedAt + 900_000, at = endedAt + 900_000;
const goal = {targetCostFen: 500, targetOrders: 4};
const adopted = ['经验卡'];
const verified = {kind: 'managed', phase: 'verified', action: 'pause', sentAt: startedAt + 20, receivedAt: startedAt + 25};
const analysis = {kind: 'analysis', phase: 'observed', action: 'observe', operatorReference: {used: true}};
const hold = {kind: 'managed', phase: 'hold', action: 'hold', adopted};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createLearningStore} = await load('learning-store');
  const {experienceStats} = await load('learning-evaluation');
  const {experimentStats} = await load('experiment-stats');

  function report(rooms) {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope: 'a'.repeat(64)});
    store.transaction(() => {
      for (const [i, {actions, group = 'assisted', orders = 4, spendFen = 1500}] of rooms.entries()) {
        const roomId = String(81000 + i), binding = '场次绑定';
        const room = {roomId, binding, startedAt};
        store.append('trial', roomId, {...room, assignedAt: startedAt, group, goal}, startedAt);
        for (const [j, action] of actions.entries()) {
          store.append('decision', roomId + '-' + j, {roomId, binding, at: startedAt + 10, ...action}, startedAt + 30);
        }
        store.append('session', roomId, {...room, company, endedAt, status: 'END', mature: true, complete: true,
          ...(company === 'orgbravo' && {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed', ordersAt: at}),
          ...(company === 'orgalpha' && {sourceMetric: 'ad', scope: 'room'}), evidenceAt: at, observedAt: at,
          orderCount: orders, sessionSpendFen: spendFen, paired: {orderCount: orders, spendFen, unmatchedSpendFen: 0,
            firstAt: endedAt, through: endedAt}}, at);
      }
    });
    return experienceStats({assignments: store.list('trial'), sessions: store.list('session'),
      decisions: store.list('decision'), points: [], samples: [], at})[0];
  }

  test(company + ' 维持、只读分析、影子建议和网关确认未提交均可采纳经验，但都未执行', () => {
    const {treatment} = report([{actions: [hold]}, {actions: [analysis, analysis]},
      {actions: [{...hold, strategy: {mode: 'shadow', state: 'shadow'}}]},
      {actions: [{kind: 'managed', action: 'pause', phase: 'skipped', notSubmitted: true, sentAt: null, adopted}]}]);
    assert.partialDeepStrictEqual(treatment, {assigned: 4, mature: 4, adoptedRooms: 4, executed: 0, notExecuted: 4,
      unknownExecution: 0, analysisRooms: 1, shadowRooms: 1, notSubmittedRooms: 1, orders: 16, spendFen: 6000});
  });

  test(company + ' 托管执行和经验采纳分别按场去重，只有同一条核实操作才计作采纳后执行', () => {
    const {control, treatment, comparison} = report([{group: 'control', actions: [verified]},
      {actions: [verified, analysis]}, {actions: [{...verified, adopted}, {...verified, adopted}]},
      {actions: [hold, {...verified, kind: 'manual'}]}, {actions: [{...verified, operatorReference: {used: true}}]}]);
    assert.partialDeepStrictEqual(control, {executed: 1, adoptedRooms: 0, adoptedExecutedRooms: 0});
    assert.partialDeepStrictEqual(treatment, {executed: 3, adoptedRooms: 4, adoptedExecutedRooms: 2,
      manualRooms: 1, notExecuted: 1, unknownExecution: 0});
    assert.equal(comparison.recommendation, 'hold');
  });

  test(company + ' 待回读、来源不明、隐藏、跳过和无记录均保留未知，分析不能覆盖待核实操作', () => {
    const actions = [[], [{...verified, binding: '旧绑定'}], [{...verified, receivedAt: at + 1}],
      [{...verified, receivedAt: startedAt + 19}], [{...verified, sentAt: null}], [{...verified, action: 'observe'}],
      [{...verified, strategy: {state: 'pending'}}], [{...verified, kind: 'analysis'}],
      [{...verified, sourceUnknown: true}], [{...verified, referencesHidden: true, adopted}], [{...analysis, periodic: true}],
      [{...hold, phase: 'skipped'}], [{...verified, phase: 'decided', adopted}], [analysis, {...verified, phase: 'unconfirmed'}]];
    const {treatment, comparison} = report(actions.map(actions => ({actions})));
    const pending = [2, 8, 12, 13];
    assert.partialDeepStrictEqual(treatment, {assigned: actions.length, executed: 0, notExecuted: 0,
      unknownExecution: actions.length, mature: actions.length - pending.length,
      unresolvedRooms: pending.length, lost: pending.length, goalMet: actions.length - pending.length});
    for (const i of pending) {
      const arm = report([{actions: actions[i]}]).treatment;
      assert.partialDeepStrictEqual(arm, {unresolvedRooms: 1, mature: 0, costFen: null, orders: null, riskRooms: 0});
    }
    const settled = report(actions.map((values, i) => ({actions: pending.includes(i) ? [verified] : values})));
    assert.equal(settled.treatment.mature, actions.length);
    assert.equal(comparison.status, 'incomplete');
    assert.equal(comparison.orders.estimate, null);
  });

  test(company + ' 经验组获益时仍须核实采纳对应的操作，对照组常规托管不影响对照', () => {
    function compare(control, treatment) {
      const rooms = [];
      for (let i = 0; i < 32; i++) {
        const orders = 3 + i % 2;
        rooms.push({group: 'control', actions: control, orders, spendFen: orders * (i % 4 ? 700 : 400)},
          {actions: treatment, orders: orders + 5, spendFen: (orders + 5) * (i % 4 ? 200 : 520)});
      }
      const {comparison} = report(rooms);
      if (control.includes(analysis)) {
        assert.equal(comparison.status, 'conflict');
        assert.equal(comparison.orders.estimate, null);
        assert.equal(comparison.costFen.estimate, null);
      } else {
        assert.equal(comparison.status, 'estimated');
        assert.equal(comparison.orders.estimate, 5);
      }
      return comparison.recommendation;
    }
    assert.equal(compare([verified], [analysis, verified]), 'hold');
    assert.equal(compare([verified], [{...verified, adopted}]), 'ab_review');
    assert.equal(compare([analysis], [{...verified, adopted}]), 'review');
  });

  test(company + ' 仅预算实验沿用分配记录中已按回执核对的执行状态', () => {
    const common = {roomId: '81111', binding: '绑定', startedAt, goal, phase: 'ab', clusterId: '簇',
      group: 'assisted', stratum: '常规'};
    const reports = experimentStats({assignments: ['budget', 'experience'].map(experiment =>
      ({...common, experiment, executed: true})), sessions: [common], actions: new Map()});
    assert.partialDeepStrictEqual(reports[0].treatment, {executed: 1, notExecuted: 0, unknownExecution: 0});
    assert.partialDeepStrictEqual(reports[1].treatment, {executed: 0, notExecuted: 0, unknownExecution: 1});
  });
}
