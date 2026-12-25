import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {historicalGateway} from './control-history.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const at = Date.parse('2026-12-18T11:00:00+08:00'), startedAt = at - 3_600_000;
const roomId = '38001', accountId = '38002', accountIds = [accountId], awemeId = 'live380', projectId = '38003';
const goal = {roomId, accountIds, targetCostFen: 1000, targetOrders: 1000, model: 'local'};
const growth = {mode: 'first', maxRoomSpendFen: 1_000_000, maxAccountRiskFen: 1_000_000, maxIncreaseFen: 20_000,
  maxAccountIncreaseFen: 50_000, maxRoomIncreaseFen: 100_000, allowBid: false, allowRate: false, allowEnable: false,
  policyVersion: 'ce'.repeat(32), settingsVersion: 'ab'.repeat(32), expiresAt: at + 600_000};
const rule = {maxIncreaseBps: 1000, maxValueFen: 1_000_000, maxIncreaseFen: 20_000,
  maxAccountIncreaseFen: 50_000, maxRoomIncreaseFen: 100_000};
const policy = {actions: ['budgetFen', 'bidFen', 'rate', 'disable', 'enable'], maxBudgetFen: 1_000_000, maxBidFen: 10_000,
  managedLimits: {budgetFen: rule, bidFen: rule}, policyVersion: growth.policyVersion, settingsVersion: growth.settingsVersion};
const increase = ({from, to}) => to > from;
const reply = (candidateId, assessment) => ({text: JSON.stringify({candidateId}), assessment});
const forecast = {reason: 'orders', hold: {spendFen: 1701, orders: 2}, chosen: {spendFen: 2600, orders: 3}, review: 'next'};
const uncertain = {reason: 'insufficient', hold: null, chosen: null, review: 'data'};

for (const company of ['orgbravo', 'orgalpha']) {
  const gateway = await historicalGateway(company);
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {strategyChoices, strategyDecision, strategyInstructions, strategyPrompt, InvalidStrategyReply} = await load('strategy-choices');
  const {primaryInstructions, primaryResult} = await load('learning-model');
  const {managedObject, managedOptions, managedPolicyFor, operationPlan, readEvidence, matches} = await load('operations-evidence');
  const {managedAmounts} = await load('managed-amounts');
  const {operationsStore} = await load('operations-receipts');
  const {createOperationObservations} = await load('operations-observation');
  const {normalizeGrowth} = await load('growth-authorization');
  const {growthRiskEvaluator} = await load('growth-risk');
  const {detailRows} = await load('center-reports');
  const {inspectManaged} = await load('managed-policy');
  const {strategyObject, strategyHistory, strategyWindows, strategyEligible, observedGrowth} = await load('strategy-windows');
  const {strategySignals} = await load('strategy-signals');
  const {strategyPlan} = await load('strategy-plan');

  function snapshot(ad, count, options, at) {
    const {spendFen} = ad;
    const room = {roomId, accountIds, anchorId: '38004', awemeId, status: 'LIVING', startedAt, observedAt: at,
      endedAt: null, partial: false, orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed', spendByAccount: [{accountId, at, fen: spendFen}]};
    const ordersEnabled = company === 'orgbravo';
    if (ordersEnabled) {
      Object.assign(room, {sessionSpendFen: spendFen, orderCount: count, ordersAt: at,
        costBasis: {firstAt: at, through: at, spendFen, orderCount: count, unmatchedSpendFen: 0}});
    } else {
      room.adEligible = true;
      room.adSamples = [{accountId, at, fen: spendFen, paid: count}];
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
      delete room.adSamples;
    }
    const marketing = options.unit ? [{...ad, id: '38005', pricing: 'PRICING_OCPM', parentEnabled: true}] : [];
    const tasks = options.task ? [{...ad, id: '38006', status: 'ADJUSTING', reasons: ['ENABLE'],
      budgetFen: 20_000, budgetMode: 'BUDGET_MODE_SET', bidFen: ad.bidFen * 1.2, bidField: null,
      rate: 20, cpaBidRate: 20, cpaRateOnly: true, deepBidRate: null, settingType: 'RATIO'}] : [];
    const detail = detailRows({partial: false, standard: options.unit ? [] : [ad], marketing, tasks, materials: []}, accountId, at);
    const account = {accountId, detail, detailAt: at, costFen: spendFen, costAt: at, awemes: [{awemeId}],
      stale: false, budgetCoverage: 'confirmed', detailPartial: false, detailOmitted: false};
    return {company, version: '2.0', rooms: [room], accounts: [account], asOf: at, controlAccountIds: accountIds,
      health: {directoryReady: true, directoryAt: at, ordersEnabled, safetyEnabled: true}};
  }

  function previousIncrease(db, store, view, ad, count, options, grant) {
    const start = at - 660_000;
    const before = snapshot({...ad, spendFen: ad.spendFen - 4500, shows: ad.shows - 500}, count - 5, options, start);
    const edition = options.task ? 'task' : 'standard';
    const [prior] = before.accounts[0].detail[options.task ? 'tasks' : 'standard'];
    const target = {accountId, roomId, edition, id: prior.id, budgetFen: prior.budgetFen};
    prior.budgetFen -= 500;
    const observations = createOperationObservations(db);
    const plan = operationPlan(before, target, 'managed', start);
    plan.policyVersion = grant.growth.policyVersion;
    plan.growthAuthorization = grant.growth;
    plan.observation = observations.assess(before, plan, {scope: {roomLeaseId: '38008'}}, goal, start);
    const id = '38009';
    store.reserve(id, 'local', store.owner, plan, start, start + 60_000);
    assert.ok(store.claim(id, store.owner, start));
    assert.ok(store.send(id, store.owner, 0, start, start + 10_000));
    const proof = {observedAt: start + 1000, value: readEvidence(view.accounts[0].detail, plan.identity)};
    assert.ok(matches(plan, 1, proof.value));
    store.observe(id, 1, proof);
    const receipt = options.unattributed ? undefined : gateway(store.get(id), proof);
    assert.ok(store.settle(id, 1, 'verified', proof, null, receipt));
    observations.attach(view, new Set(accountIds), null, at);
    const [record] = view.accounts[0].managedObservations;
    assert.equal(record.until - record.observedAt, 600_000);
    assert.equal(record.attribution, options.unattributed ? 'unknown' : 'official');
    assert.ok(record.covered && !record.missing && !record.interference);
  }

  function setup(t, options) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = operationsStore(db);
    const grant = {...goal, growth: normalizeGrowth({...growth, ...options.growth})};
    const ad = {awemeId, id: projectId, projectId, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
      budgetFen: 50_019, bidFen: 1005, bidField: 'cpa_bid', spendFen: 47_500, paid: 60, shows: 10_000, clicks: 500,
      ...options.ad};
    const count = Math.ceil(ad.spendFen / 800);
    let history = [];
    for (const [ago, multiplier] of [[600_000, 3], [300_000, 1]]) {
      const delta = (options.unit ? 5 : 1) * multiplier;
      const before = {...ad, spendFen: ad.spendFen - 900 * delta, shows: ad.shows - 100 * delta};
      const view = snapshot(before, count - delta, options, at - ago);
      history = strategyHistory({view, room: view.rooms[0], history, at: at - ago});
    }
    const view = snapshot(ad, count, options, at);
    const [room] = view.rooms, {detail} = view.accounts[0];
    if (options.observed) previousIncrease(db, store, view, ad, count, options, grant);
    view.health.managedPolicy = managedAmounts(db, {...policy, ...options.policy}, null).project(view, null);
    const checked = inspectManaged(view, {...goal, accountId, targets: []}, at);
    const {canIncrease} = checked;
    const objects = [];
    for (const edition of ['standard', 'marketing', 'task']) {
      for (const row of detail[edition === 'task' ? 'tasks' : edition]) {
        const item = managedObject(detail, {edition, id: row.id, awemeId});
        const {actions = [], options = {}} = managedOptions(item, canIncrease, managedPolicyFor(view, room, accountId));
        objects.push({...strategyObject(accountId, item, objects.length + 1), actions, options, waiting: false});
      }
    }
    const {receipts, usedBudgetIncreases} = view.health.managedPolicy.rooms[roomId].growthUsage;
    assert.equal(usedBudgetIncreases, options.observed ? 1 : 0);
    const assess = growthRiskEvaluator({view, room, growth: grant.growth, receipts, at});
    function target({object, action, to}) {
      const field = {budget: 'budgetFen', bid: 'bidFen', adjust: 'rate', pause: 'enabled'}[action];
      return {roomId, accountId, edition: object.edition, id: object.id, [field]: to};
    }
    const evaluate = step => assess({target: target(step), before: step.object});
    const blocked = observedGrowth({view, room, growth: grant.growth, at, usedBudgetIncreases});
    const context = {view, room, objects, canIncrease: canIncrease && !blocked};
    const windows = strategyWindows({view, room, history, at});
    const signals = {...strategySignals({context, grant, settings: grant.growth, now: at, windows, history}), ...options.signals};
    const input = {objects, grant, signals, canIncrease, evaluate};
    const choices = strategyChoices(input);
    for (const choice of choices.slice(1)) {
      const object = objects[choice.index - 1];
      const operation = target({...choice, object});
      assert.deepEqual(operationPlan(view, operation, 'managed', at).target, operation);
      if (increase(choice)) {
        const context = {...grant, view, room, history, at, target: operation, usedBudgetIncreases};
        assert.equal(strategyEligible({...context, approved: true}), grant.growth.mode !== 'shadow');
        if (choice.requireApproval) assert.equal(strategyEligible({...context, approved: false}), false);
      }
    }
    return {choices, input, signals, view, history, checked};
  }

  test(company + ' 单一在投的日预算至多增加 5%，同时保留维持、暂停和小幅下调', t => {
    for (const mode of ['first', 'manual', 'shadow', 'continuous']) {
      const {choices, input} = setup(t, {growth: {mode}});
      assert.deepEqual(choices, [
        {id: 'C0', action: 'hold'},
        {id: 'C1', action: 'budget', index: 1, from: 50_019, to: 52_519},
        {id: 'C2', action: 'budget', index: 1, from: 50_019, to: 47_519},
        {id: 'C3', action: 'bid', index: 1, from: 1005, to: 955},
        {id: 'C4', action: 'pause', index: 1, from: true, to: false},
      ]);
      assert.ok(Object.isFrozen(choices) && choices.every(Object.isFrozen));
      assert.deepEqual(strategyChoices(input), choices);
      assert.doesNotMatch(JSON.stringify(choices), /38001|38002|38003|live380/u);
    }
  });

  test(company + ' 项目上限、单次限额和扣除在投承诺后的余额分别约束增幅，不能突破单元最小步长', t => {
    for (const [options, to] of [
      [{policy: {maxBudgetFen: 51_222}}, 51_222],
      [{growth: {maxIncreaseFen: 300}}, 50_319],
      [{growth: {maxAccountRiskFen: 50_420}}, 50_420],
      [{growth: {maxRoomSpendFen: 50_777}}, 50_777],
      [{signals: {remainingSpendFen: 37}}, 50_056],
      [{growth: {maxAccountRiskFen: 50_019}}, undefined],
      [{unit: true, ad: {budgetFen: 199_999, spendFen: 188_000}}, undefined],
      [{unit: true, ad: {budgetFen: 200_000, spendFen: 188_000}}, 210_000],
      [{unit: true, ad: {budgetFen: 200_000, spendFen: 188_000}, growth: {maxAccountRiskFen: 209_999}}, undefined],
    ]) assert.equal(setup(t, options).choices.find(increase)?.to, to, JSON.stringify(options));
  });

  test(company + ' 任一门槛未通过时保留减量，缺额度、超成本、活跃子任务和多对象均禁止放量', t => {
    const {input, signals} = setup(t, {});
    for (const patch of [
      {live: false}, {complete: false}, {windowReady: false}, {canIncrease: false}, {windowCount: 2},
      {windowSpendFen: 2701}, {count: 47}, {remaining: 0}, {remainingSpendFen: null}, {activeIndexes: [1, 2]},
      {activeIndexes: []}, {nearBudgetIndexes: []}, {nearBudgetIndexes: [2]}, {bottleneck: 'traffic'},
      {budgetMinutes: null}, {budgetMinutes: 11},
    ]) {
      const choices = strategyChoices({...input, signals: {...signals, ...patch}});
      assert.ok(!choices.some(increase) && choices.some(item => item.action === 'pause'), JSON.stringify(patch));
    }
    for (const patch of [{canIncrease: false}, {grant: goal}, {evaluate: undefined},
      {objects: [{...input.objects[0], waiting: true}]}]) {
      assert.ok(!strategyChoices({...input, ...patch}).some(increase));
    }
    for (const options of [{ad: {spendFen: 45_000}}, {ad: {budgetMode: 'BUDGET_MODE_TOTAL'}},
      {ad: {enabled: false}}, {task: true, ad: {bidFen: 1000}}, {growth: {expiresAt: at}}]) {
      assert.ok(!setup(t, options).choices.some(increase), JSON.stringify(options));
    }
  });

  test(company + ' 已核实的首次放量不能重复，连续模式仅保留一条已复核额度的增长候选', t => {
    const unconfirmed = setup(t, {observed: true, unattributed: true, growth: {mode: 'continuous'}});
    assert.ok(!unconfirmed.choices.some(increase));
    for (const mode of ['first', 'continuous']) {
      const {view, checked, input, history, choices} = setup(t, {observed: true, growth: {mode, maxAccountRiskFen: 50_420}});
      const {summary} = strategyPlan({view, checked, grant: input.grant, at, objects: input.objects, history,
        readings: checked.readings});
      assert.deepEqual(summary.本轮候选, choices);
      assert.equal(choices.filter(increase).length, mode === 'first' ? 0 : 1);
      if (mode === 'first') {
        assert.equal(summary.额度核实, null);
      } else {
        assert.equal(summary.额度核实.candidateId, choices.find(increase).id);
        assert.equal(summary.额度核实.increaseFen, 401);
        assert.equal(summary.额度核实.allowed, true);
      }
    }
  });

  test(company + ' 提价和任务调幅分别授权，逐分核对换算出价，所有上调均标明人工确认', t => {
    const ad = {spendFen: 10_000};
    for (const mode of ['manual', 'continuous']) {
      const bid = {ad, observed: true, growth: {mode, allowBid: true}};
      assert.deepEqual(setup(t, bid).choices.find(increase),
        {id: 'C1', action: 'bid', index: 1, from: 1005, to: 1025, requireApproval: true});
      const rate = {task: true, ad: {...ad, bidFen: 1050}, observed: true, growth: {mode, allowRate: true}};
      assert.deepEqual(setup(t, rate).choices.find(increase),
        {id: 'C1', action: 'adjust', index: 2, from: 20, to: 22, requireApproval: true});
      assert.equal(setup(t, {...rate, ad: {...ad, bidFen: 1000}}).choices.find(increase).to, 21);
      for (const options of [
        {...bid, growth: rate.growth}, {...rate, growth: bid.growth}, {...rate, growth: {...rate.growth, maxIncreaseFen: 20}},
        {...rate, observed: false}, {...bid, observed: false},
        {...bid, ad: {...ad, spendFen: 41_000}}, {...rate, ad: {...ad, spendFen: 16_000}},
      ]) assert.ok(!setup(t, options).choices.some(increase));
    }
    assert.ok(!setup(t, {ad, observed: true}).choices.some(increase));
  });

  test(company + ' 固定候选编号，按当日消耗排序并限制输入规模，关闭对象不进入启停候选', t => {
    const {input} = setup(t, {});
    const objects = Array.from({length: 80}, (_, index) => ({...input.objects[0], id: String(4000 + index),
      index: index + 1, spendFen: index, enabled: index !== 79}));
    const choices = strategyChoices({...input, objects, canIncrease: false});
    assert.equal(choices.length, 32);
    assert.equal(choices[1].index, 79);
    assert.ok(choices.every((choice, index) => choice.id === 'C' + index && choice.index !== 80));
    assert.deepEqual(strategyChoices({...input, objects: objects.toReversed(), canIncrease: false}), choices);
  });

  test(company + ' 校验候选评估并保留学习结构，预测成本按同期整数计算，零单或零消耗不推算成本', t => {
    const {choices, signals} = setup(t, {});
    assert.equal(primaryInstructions(strategyInstructions, 'managed', 0), strategyPrompt);
    assert.match(strategyPrompt, company === 'orgbravo' ? /企业乙实单/u : /广告归因付费/u);
    const raw = reply('C1', forecast);
    const result = strategyDecision(raw, choices, signals);
    assert.deepEqual(result.candidate, choices[1]);
    assert.deepEqual(result.assessment, forecast);
    assert.equal(result.explanation, primaryResult(raw, 'managed', false, 0).assessment.reason);
    assert.deepEqual(result.forecast, {horizonMs: 600_000, review: 'next', uncertainty: 'estimate',
      hold: {...forecast.hold, costFen: 851}, chosen: {...forecast.chosen, costFen: 867}});
    for (const row of [{spendFen: 0, orders: 3}, {spendFen: 1000, orders: 0}]) {
      const value = strategyDecision(reply('C0', {...forecast, hold: row, chosen: row}), choices, signals);
      assert.equal(value.forecast.hold.costFen, null);
      assert.equal(value.forecast.chosen.costFen, null);
    }
    const missing = {...signals, windowReady: false};
    for (const id of ['C0', 'C4']) {
      const value = strategyDecision(reply(id, uncertain), choices, missing);
      assert.equal(value.forecast.uncertainty, 'insufficient');
      assert.equal(value.forecast.hold, null);
      assert.equal(value.forecast.chosen, null);
    }
  });

  test(company + ' 拒绝越权指令、重复字段、无效预测、不一致维持和证据不足的增长判断', t => {
    const {choices, signals} = setup(t, {});
    const raw = reply('C1', forecast);
    for (const value of [
      null, {}, {text: raw.text}, {...raw, action: 'hold'}, {...raw, text: '{"action":"hold"}'},
      {...raw, text: '{"candidateId":"C0","candidate\\u0049d":"C1"}'},
      {...raw, text: '{"candidateId":"C1","budgetFen":99999}'}, {...raw, text: '{"candidateId":"C1","index":2}'},
      reply(1, forecast), reply('C5', forecast), reply('C0', forecast), reply('C1', uncertain),
      ...[{reason: 'anything'}, {review: 'tomorrow'}, {action: 'enable'}, {reason: 'insufficient'}, {review: 'data'},
        {hold: null}, {chosen: null}, {hold: {...forecast.hold, budgetFen: 99999}}, {chosen: {spendFen: 1, orders: -1}},
        {chosen: {spendFen: 0, orders: 1}}, {chosen: {spendFen: 1, orders: 0}}, {chosen: {spendFen: 3001, orders: 3}},
        {chosen: {spendFen: 10, orders: 1.5}}, {chosen: {spendFen: 10, orders: Number.MAX_SAFE_INTEGER + 1}},
      ].map(patch => reply('C1', {...forecast, ...patch})),
    ]) assert.throws(() => strategyDecision(value, choices, signals), InvalidStrategyReply, JSON.stringify(value));
    for (const patch of [{complete: false}, {windowReady: false}, {canIncrease: false},
      {activeIndexes: [2]}, {nearBudgetIndexes: []}, {budgetMinutes: 11}]) {
      assert.throws(() => strategyDecision(raw, choices, {...signals, ...patch}), InvalidStrategyReply);
    }
  });
}
