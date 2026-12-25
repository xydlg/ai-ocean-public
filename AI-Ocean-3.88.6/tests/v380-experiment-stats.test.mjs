import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const goal = {targetCostFen: 500, targetOrders: 4}, minute = 60_000;
const accountId = '80001', awemeId = '实验组核算', accountIds = [accountId];
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, actual + ' ≠ ' + expected);

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {experimentStats} = await load('experiment-stats');
  const {learningDirectory, learningFact} = await load('learning-evidence');
  const {createLearningStore} = await load('learning-store');

  function ledger(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = createLearningStore({db, scope: 'b'.repeat(64)});
    const assignments = [];
    function add(group, count, spendFen, changes = {}, delay = 15) {
      const n = assignments.length, roomId = String(81000 + n);
      const startedAt = Date.UTC(2026, 9, 1) + n * 60 * minute, endedAt = startedAt + 15 * minute;
      const at = endedAt + delay * minute;
      const room = {company, roomId, anchorId: '82001', learningKey: 'e'.repeat(64), awemeId, accountIds,
        status: 'END', startedAt, endedAt, observedAt: at, ordersAt: at};
      if (company === 'orgbravo') {
        Object.assign(room, {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
          partial: false, orderCount: count, sessionSpendFen: spendFen,
          spendByAccount: [{accountId, fen: spendFen, at}],
          costBasis: {firstAt: endedAt, through: endedAt, spendFen, orderCount: count, unmatchedSpendFen: 0}});
      } else {
        Object.assign(room, {partial: true, adEligible: true, dataIssue: 'binding', orderCount: 999,
          sessionSpendFen: 999999, adSamples: [{accountId, at, paid: count, fen: spendFen}]});
        room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', ordersEnabled: false, adScope: 'room',
          targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
      }
      const directory = learningDirectory({company, version: '2.0', asOf: at, rooms: [room],
        accounts: [{company, accountId, awemes: [{awemeId}]}], controlAccountIds: accountIds,
        health: {directoryReady: true, directoryAt: at, ordersEnabled: company === 'orgbravo'}}, at);
      const session = learningFact({room, at, digest: store.digest, directory});
      assert.equal(session?.mature, delay >= 15);
      store.transaction(() => store.append('session', roomId, session, at));
      const assignment = {id: roomId, roomId, experiment: 'budget', phase: 'ab', policyVersion: 'v1', assignedAt: startedAt,
        startedAt, goal, group, stratum: ['常规', '平日'], clusterId: roomId, executed: false, ...changes};
      if (assignment.experiment === 'experience') assignment.binding = session.binding;
      assignments.push(assignment);
      return assignment;
    }
    const sessions = () => store.list('session');
    const stats = options => experimentStats({assignments, sessions: sessions(), actions: new Map(), ...options});
    return {add, assignments, sessions, stats};
  }

  test(company + ' 保留全部初始分配，未执行、人工操作、零转化、待成熟和失访分列', t => {
    const f = ledger(t);
    const original = f.add('treatment', 4, 2000, {executed: true});
    f.add('treatment', 0, 500);
    f.add('treatment', 10, 0, {executed: null});
    f.add('treatment', 8, 9999, {}, 14);
    const missing = f.add('treatment', 6, 9999, {executed: undefined, manual: true});
    f.add('control', 0, 501);
    const sessions = f.sessions().filter(row => row.roomId !== missing.roomId).map(row =>
      row.roomId === original.roomId ? {...row, manual: true, corrected: true, targetCostFen: 10} : row);
    const [report] = f.stats({sessions});
    const {control, treatment: arm, comparison} = report;
    assert.deepEqual([arm.assigned, arm.executed, arm.notExecuted, arm.unknownExecution], [5, 1, 2, 2]);
    assert.deepEqual([arm.mature, arm.manualRooms, arm.pending, arm.lost], [3, 2, 1, 1]);
    assert.deepEqual([arm.orders, arm.spendFen, arm.zeroOrderRooms, arm.zeroSpendRooms], [14, 2500, 1, 1]);
    assert.equal(arm.costFen, 2500 / 14);
    assert.deepEqual([arm.riskRooms, arm.overTargetRooms, arm.overTargetRate, arm.goalMet], [2, 1, 0.5, 1]);
    assert.deepEqual(arm.riskBounds, {lower: 0.2, upper: 0.8});
    assert.deepEqual([control.orders, control.costFen, control.overTargetRate], [0, null, 1]);
    assert.deepEqual([comparison.status, comparison.orders.estimate, comparison.recommendation], ['incomplete', null, 'hold']);
    assert.deepEqual(f.stats({sessions: [...sessions, {...sessions[0]}], assignments: [...f.assignments, {...original}]}), [report]);
    assert.doesNotMatch(JSON.stringify(report), /8100|常规|平日|binding|clusterId/u);
  });

  test(company + ' 首次上调和经验对照独立，区分政策版本、AA、AB 和无采纳记录', t => {
    const f = ledger(t);
    const budget = f.add('control', 4, 2000, {phase: 'aa'});
    const exp = {experiment: 'experience', executed: undefined};
    const assisted = f.add('assisted', 2, 800, exp);
    const control = f.add('control', 3, 1500, exp);
    f.add('assisted', 0, 400, exp);
    f.add('treatment', 5, 600, {executed: true});
    f.add('treatment', 6, 700, {policyVersion: 'v2', executed: true});
    const binding = assisted.binding;
    const actions = new Map([[assisted.roomId, [{binding, kind: 'managed', phase: 'hold', adopted: ['经验1']}]],
      [control.roomId, [{binding, kind: 'analysis', phase: 'observed'}, {binding: '其他分组', kind: 'managed', adopted: ['经验2']}]]]);
    const assignments = [...f.assignments, {...budget, ...exp, group: 'control', phase: 'ab', binding}];
    const [aa, experience, ab, v2] = f.stats({assignments, actions});
    assert.deepEqual([aa.phase, aa.control.orders, ab.phase, ab.treatment.orders, v2.policyVersion, v2.treatment.orders],
      ['aa', 4, 'ab', 5, 'v2', 6]);
    assert.deepEqual([experience.control.assigned, experience.control.adoptedRooms, experience.control.notExecuted,
      experience.control.unknownExecution, experience.control.orders], [2, 0, 1, 1, 7]);
    assert.deepEqual([experience.control.executed, experience.control.adoptedExecutedRooms, experience.control.analysisRooms],
      [0, 0, 1]);
    const arm = experience.treatment;
    assert.deepEqual([arm.assigned, arm.adoptedRooms, arm.executed, arm.unknownExecution, arm.orders], [2, 1, 0, 1, 2]);
    assert.deepEqual([arm.notExecuted, arm.adoptedExecutedRooms, arm.analysisRooms, arm.notSubmittedRooms, arm.shadowRooms],
      [1, 0, 0, 0, 0]);
    assert.equal(experience.comparison.status, 'incomplete');
    assert.equal(experience.comparison.orders.estimate, -2.5);
  });

  test(company + ' 经验可见性变化、跳过和未知来源不充作确认未干预', t => {
    const f = ledger(t);
    const actions = new Map();
    for (const action of [{kind: 'managed', phase: 'skipped'}, {kind: 'analysis', phase: 'observed', referencesHidden: true},
      {kind: 'manual', phase: 'verified', sourceUnknown: true}, {kind: 'managed', phase: 'verified', periodic: true},
      {kind: 'analysis', phase: 'observed', operatorReference: {used: true}}]) {
      const {binding, roomId} = f.add('assisted', 5, 1000, {experiment: 'experience', executed: undefined});
      actions.set(roomId, [{binding, roomId, ...action}]);
    }
    const [{treatment: arm}] = f.stats({actions});
    assert.deepEqual([arm.assigned, arm.mature, arm.orders, arm.manualRooms, arm.executed, arm.notExecuted, arm.unknownExecution],
      [5, 5, 25, 0, 0, 1, 4]);
    assert.deepEqual([arm.adoptedRooms, arm.adoptedExecutedRooms, arm.analysisRooms, arm.notSubmittedRooms, arm.shadowRooms],
      [1, 0, 1, 0, 0]);
  });

  test(company + ' 维持和只读分析中的采纳不能归到同场另一条已核实操作', t => {
    const f = ledger(t);
    const {roomId, binding, startedAt} = f.add('assisted', 3, 1200, {experiment: 'experience', executed: undefined});
    const verified = {roomId, binding, kind: 'managed', phase: 'verified', action: 'pause',
      sentAt: startedAt + minute, receivedAt: startedAt + minute + 1000};
    const measure = (...rows) => f.stats({actions: new Map([[roomId, rows]])})[0].treatment;
    for (const row of [{roomId, binding, kind: 'managed', phase: 'hold', adopted: ['经验1']},
      {roomId, binding, kind: 'analysis', phase: 'observed', operatorReference: {used: true}}]) {
      assert.partialDeepStrictEqual(measure(row), {adoptedRooms: 1, executed: 0, notExecuted: 1, unknownExecution: 0,
        adoptedExecutedRooms: 0});
      assert.partialDeepStrictEqual(measure(row, verified), {adoptedRooms: 1, executed: 1, notExecuted: 0, unknownExecution: 0,
        adoptedExecutedRooms: 0});
    }
    assert.partialDeepStrictEqual(measure({...verified, adopted: ['经验1']}), {adoptedRooms: 1, executed: 1,
      notExecuted: 0, unknownExecution: 0, adoptedExecutedRooms: 1});
  });

  test(company + ' 预算按场次及开播时间、经验按场次及绑定核对，缺测和错位均不补零', t => {
    const f = ledger(t);
    const budget = f.add('control', 4, 1000);
    const experience = f.add('assisted', 7, 1400, {experiment: 'experience'});
    const stale = f.stats({assignments: [{...budget, startedAt: budget.startedAt + 1}, {...experience, binding: '过期'}]});
    for (const arm of [stale[0].control, stale[1].treatment]) {
      assert.deepEqual([arm.assigned, arm.lost, arm.orders, arm.spendFen, arm.zeroOrderRooms], [1, 1, null, null, 0]);
    }
    const sessions = f.sessions().map(row => ({...row, paired: {...row.paired, through: row.endedAt - 1}}));
    assert.equal(f.stats({sessions})[0].control.lost, 1);
    const other = f.sessions().map(row => ({...row, company: company === 'orgalpha' ? 'orgbravo' : 'orgalpha'}));
    assert.equal(f.stats({sessions: other})[0].control.lost, 1);
    assert.equal(f.stats({assignments: [{...budget, lost: true}]})[0].control.lost, 1);
    const duplicates = f.sessions().map(row => ({...row, orderCount: 99}));
    assert.equal(f.stats({sessions: [...duplicates, ...f.sessions()]})[0].control.lost, 1);
  });

  test(company + ' 原始分配场次加权，整体成本用标准化的总消耗与总转化，单侧分层阻断推断', t => {
    const f = ledger(t);
    for (const [n, cost] of [[2, 800], [4, 1200]]) f.add('control', n, cost);
    for (const [n, cost] of [[5, 1000], [7, 2000]]) f.add('treatment', n, cost);
    for (const n of [8, 12, 11, 9]) f.add('control', n, n * 100, {stratum: '节日'});
    f.add('treatment', 9, 1800, {stratum: '节日'});
    f.add('treatment', 7, 2200, {stratum: '节日'});
    const [{control, treatment, comparison}] = f.stats();
    assert.equal(control.costFen, 6000 / 46);
    assert.equal(treatment.costFen, 7000 / 28);
    assert.deepEqual([comparison.strata, comparison.matchedStrata], [2, 2]);
    close(comparison.orders.estimate, 0);
    close(comparison.spendFen.estimate, 800);
    close(comparison.costFen.estimate, 800 / 7.2);
    assert.ok(comparison.costFen.lower < comparison.costFen.upper);
    f.add('control', 9, 900, {stratum: '限时'});
    const [{comparison: oneSided}] = f.stats();
    assert.deepEqual([oneSided.strata, oneSided.matchedStrata, oneSided.status, oneSided.orders.estimate],
      [3, 2, 'unmatched', null]);
  });

  test(company + ' 逐簇剔除同时覆盖跨层共享预算，同簇重复场次不能缩小区间', t => {
    const f = ledger(t);
    function repeat(stratum) {
      for (const group of ['control', 'treatment']) {
        for (const n of [2, 4, 6]) f.add(group, n + (group === 'control' ? 0 : 2), n * 200, {clusterId: group + n, stratum});
      }
    }
    repeat('正常');
    const [{comparison: first}] = f.stats();
    assert.equal(first.orders.estimate, 2);
    close(first.orders.standardError, Math.sqrt(10 / 3));
    assert.equal(first.degreesOfFreedom, 2);
    repeat('促销');
    const [{comparison: repeated}] = f.stats();
    assert.deepEqual(repeated.orders, first.orders);
    assert.deepEqual([repeated.clusters, repeated.strata, repeated.status], [6, 2, 'insufficient']);
    const assignments = f.assignments.map(row => ({...row, clusterId: row.group}));
    const [{comparison: paired}] = f.stats({assignments});
    assert.deepEqual([paired.clusters, paired.orders.estimate, paired.orders.lower, paired.orders.upper,
      paired.sampleSize.requiredClusters], [2, 2, null, null, null]);
    const mixed = assignments.map(row => ({...row, clusterId: '同一预算'}));
    assert.equal(f.stats({assignments: mixed})[0].comparison.status, 'conflict');
    const reassigned = {...assignments[0], group: 'treatment', assignedAt: assignments[0].assignedAt + 1};
    const [conflict] = f.stats({assignments: [reassigned, ...assignments]});
    assert.deepEqual([conflict.control.assigned, conflict.treatment.assigned, conflict.comparison.status,
      conflict.comparison.recommendation], [6, 6, 'conflict', 'review']);
  });

  test(company + ' 经验报告按目标来源分层，控制组实际接触历史或混入预算试验时撤回比较', async t => {
    const {experienceStats} = await load('learning-evaluation');
    const f = ledger(t);
    const batch = {experiment: 'experience', batchId: '2026-09-28', scopeVersion: 'd'.repeat(64),
      cutoffAt: Date.parse('2026-10-06T00:00:00+08:00'), policyVersion: 'v3'};
    const a = f.add('control', 4, 800, {...batch, goalSource: 'managed'});
    const b = f.add('assisted', 4, 800, {...batch, goalSource: 'personal'});
    const decisions = [a, b].map(row => ({roomId: row.roomId, binding: row.binding, at: row.startedAt + minute,
      kind: 'managed', phase: 'hold', initialAction: 'hold', action: 'hold', policyVersion: row.policyVersion,
      exposure: {assignment: row.group, initial: true, windows: true, expert: false, history: false}}));
    const summarize = () => experienceStats({assignments: f.assignments, sessions: f.sessions(), decisions,
      points: [], samples: [], at: batch.cutoffAt})[0];
    const first = summarize();
    assert.equal(first.comparison.strata, 2);
    assert.equal(first.comparison.status, 'unmatched');
    assert.equal(first.control.unusedRooms, 1);
    b.goalSource = a.goalSource;
    assert.equal(summarize().comparison.strata, 1);
    decisions[0].exposure.history = true;
    assert.equal(summarize().control.exposureConflicts, 1);
    assert.equal(summarize().comparison.status, 'conflict');
    assert.equal(summarize().comparison.costFen.estimate, null);
    decisions[0].exposure.history = false;
    decisions[1].exposure.growthTrial = {phase: 'ab', group: 'assisted', allowIncrease: true};
    assert.equal(summarize().comparison.status, 'conflict');
    assert.equal(summarize().comparison.orders.estimate, null);
    delete decisions[1].exposure.growthTrial;
    decisions[1].referencesHidden = true;
    assert.equal(summarize().treatment.insufficientRooms, 1);
    assert.equal(summarize().treatment.unknownExecution, 1);
    assert.equal(summarize().comparison.status, 'incomplete');
  });

  test(company + ' 经验实验区分未提交与未决干扰，结案后补报的回执不能追认执行', async t => {
    const {experienceStats} = await load('learning-evaluation');
    const f = ledger(t);
    const cutoffAt = Date.parse('2026-10-06T00:00:00+08:00');
    const trial = f.add('assisted', 7, 1100, {experiment: 'experience', batchId: '2026-09-28', cutoffAt});
    const {roomId, binding, startedAt} = trial, at = startedAt + minute;
    const decision = {roomId, binding, at, kind: 'managed', initialAction: 'pause', action: 'pause', phase: 'failed',
      notSubmitted: true, sentAt: null, receivedAt: null, exposure: {assignment: trial.group, initial: true}};
    const stats = decisions => experienceStats({assignments: f.assignments, sessions: f.sessions(), decisions,
      points: [], samples: [], at: cutoffAt + minute})[0];
    const initial = stats([decision]);
    assert.partialDeepStrictEqual(initial.treatment, {mature: 1, notExecuted: 1, notSubmittedRooms: 1,
      unresolvedRooms: 0, unknownExecution: 0, goalMet: 1});
    const pending = {roomId, binding, at, kind: 'manual', phase: 'unconfirmed', action: 'pause', sentAt: at};
    const open = stats([decision, pending]);
    assert.partialDeepStrictEqual(open.treatment, {assigned: 1, manualRooms: 1, unresolvedRooms: 1, mature: 0, costFen: null, goalMet: 0});
    assert.equal(open.comparison.status, 'incomplete');
    for (const field of ['recordedAt', 'receivedAt']) {
      const late = stats([{...decision, phase: 'verified', notSubmitted: false, sentAt: at,
        receivedAt: at + minute, recordedAt: at + minute, [field]: cutoffAt}]);
      assert.partialDeepStrictEqual(late.treatment, {assigned: 1, executed: 0, notExecuted: 0, unknownExecution: 1,
        unresolvedRooms: 1, noInitialRooms: 0, goalMet: 0, mature: 0});
      assert.equal(late.comparison.status, 'incomplete');
    }
  });

  test(company + ' 结案按原始分母判定缺失率，零消耗和失访的风险边界不按零填补', t => {
    const f = ledger(t);
    const batch = {batchId: '2026-09-28', cutoffAt: Date.parse('2026-10-06T00:00:00+08:00'), phase: 'aa'};
    for (const group of ['control', 'treatment']) {
      for (let n = 0; n < 20; n++) f.add(group, 19 + n % 2, group === 'control' && !n ? 0 : 9000,
        {...batch, lost: group === 'treatment' && !n});
    }
    const [pending] = f.stats();
    assert.equal(pending.comparison.status, 'incomplete');
    const assignments = f.assignments.map(row => ({...row, closed: true}));
    const [closed] = f.stats({assignments});
    assert.deepEqual([closed.control.assigned, closed.treatment.assigned, closed.control.zeroSpendRooms,
      closed.treatment.lost, closed.control.riskRooms, closed.treatment.riskRooms], [20, 20, 1, 1, 19, 19]);
    assert.deepEqual(closed.control.riskBounds, {lower: 0, upper: 0.05});
    assert.deepEqual(closed.treatment.riskBounds, {lower: 0, upper: 0.05});
    assert.equal(closed.comparison.overTargetRate.estimate, 0);
    assert.equal(closed.comparison.recommendation, 'aa_pass', JSON.stringify(closed));
    assignments[1].lost = true;
    const [over] = f.stats({assignments});
    assert.equal(over.control.assigned, 20);
    assert.equal(over.control.riskRooms, 18);
    assert.equal(over.comparison.status, 'incomplete');
    assert.equal(over.comparison.recommendation, 'hold');
  });

  test(company + ' AA 两组均核实未上调，波动、有效幅度和执行状态共同限制分组检验', t => {
    const f = ledger(t);
    for (const group of ['control', 'treatment']) {
      for (let i = 0; i < 20; i++) f.add(group, 19 + i % 2, 9000, {phase: 'aa'});
    }
    const [{comparison: base}] = f.stats();
    const [{comparison: strict}] = f.stats({minimumEffect: 0.1});
    assert.deepEqual([base.sampleSize.minimumEffect, base.sampleSize.power, base.sampleSize.alpha], [1, 0.8, 0.05]);
    assert.deepEqual([base.status, base.recommendation], ['estimated', 'aa_pass']);
    assert.ok(base.sampleSize.requiredClusters < strict.sampleSize.requiredClusters);
    assert.deepEqual([strict.status, strict.recommendation], ['insufficient', 'hold']);
    const intervention = executed => f.stats({assignments: f.assignments.map((row, i) => i ? row : {...row, executed})})[0].comparison;
    assert.equal(intervention(true).recommendation, 'review');
    assert.equal(intervention(undefined).recommendation, 'hold');
    assert.throws(() => f.stats({minimumEffect: 0}), RangeError);
    const flat = f.stats({assignments: f.assignments.filter((_, i) => i % 2)})[0].comparison;
    assert.deepEqual([flat.status, flat.orders.lower, flat.sampleSize.requiredClusters, flat.recommendation],
      ['insufficient', null, null, 'hold']);
  });

  test(company + ' AB 同时报出成熟转化、成本和超标率区间，获益也只提交人工复核', t => {
    const f = ledger(t);
    for (let i = 0; i < 32; i++) {
      const c = 3 + i % 2, a = c + 5;
      f.add('control', c, c * (i % 4 === 0 ? 400 : 700));
      f.add('treatment', a, a * (i % 4 === 0 ? 520 : 200), {executed: i % 3 !== 0});
    }
    const [{comparison, treatment}] = f.stats();
    assert.deepEqual([treatment.assigned, treatment.executed, treatment.notExecuted], [32, 21, 11]);
    assert.equal(comparison.orders.estimate, 5);
    assert.equal(comparison.overTargetRate.estimate, -0.5);
    assert.ok(comparison.orders.lower > 0 && comparison.costFen.upper < 0 && comparison.overTargetRate.upper < 0);
    assert.equal(comparison.recommendation, 'ab_review');
  });
}
