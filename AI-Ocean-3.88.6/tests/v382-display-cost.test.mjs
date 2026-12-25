import assert from 'node:assert/strict';
import test from 'node:test';
import {orderSummary} from '../orgalpha/src/orgalpha/advice.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {orderProgress, orderReading} from '../orgalpha/src/orgalpha/web/insights.js';
import {goalProgress} from '../orgbravo/src/orgbravo/advice.mjs';
import * as orgbravoRisk from '../orgbravo/src/orgbravo/risk.mjs';
import {goalCostStatus, roomCostReadings} from '../orgbravo/src/orgbravo/web/insights.js';

const at = Date.parse('2026-12-22T09:10:00+08:00');
const accountId = '38211', roomId = '38212', awemeId = 'local382', accountIds = [accountId];
const goal = {targetCostFen: 1000, targetOrders: 100};
const grant = {roomId, accountId, accountIds, ...goal, targets: []};
const limits = {roomLimitFen: 100000, accountLimitFen: 100000, maxCostFen: goal.targetCostFen, noOrderMinutes: 30};

function snapshot(company, spendFen, count) {
  const ordersEnabled = company === 'orgbravo';
  const room = {roomId, company, anchorId: '38213', awemeId, accountIds, status: 'LIVING', partial: false,
    startedAt: at - 600000, endedAt: null, observedAt: at, sessionSpendFen: spendFen,
    spendByAccount: [{accountId, at, fen: spendFen}]};
  if (ordersEnabled) {
    Object.assign(room, {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'});
    room.orderCount = count;
    room.ordersAt = at;
    room.costBasis = {firstAt: at, through: at, spendFen, orderCount: count, unmatchedSpendFen: 0};
  } else {
    room.adEligible = true;
    room.orderAnalysis = resolveOrderAnalysis({...room, adSamples: [{accountId, at, fen: spendFen, paid: count}]},
      {mode: 'ad', adScope: 'account', targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
  }
  const account = {accountId, awemes: [{awemeId}], costAt: at, costFen: spendFen, stale: false, detailAt: at,
    detail: {standard: [], marketing: [], tasks: [], materials: [], partial: false}};
  return {company, version: '2.0', asOf: at, rooms: [room], accounts: [account], controlAccountIds: accountIds,
    health: {directoryReady: true, directoryAt: at, ordersEnabled, safetyEnabled: true}};
}

for (const company of ['orgalpha', 'orgbravo']) {
  const {inspectManaged} = await import(`../${company}/src/${company}/managed-policy.mjs`);
  const {sample, breach} = await import(`../${company}/src/${company}/risk.mjs`);
  test(company + ' 均价显示 10.00 元时，累计相差一分的目标进度与分析、托管和风控一致', () => {
    for (const [spend, comparison] of [[2999, '比目标低不足 0.01 元'], [3000, '与目标持平'], [3001, '比目标高不足 0.01 元']]) {
      const view = snapshot(company, spend, 3), [room] = view.rooms;
      if (company === 'orgalpha') {
        const reading = orderReading(room, at, 1);
        assert.equal(reading.costFen, 1000);
        assert.equal(orderProgress(reading)[1], '成本目标 ¥10.00/次，' + comparison);
        assert.ok(orderSummary(room.orderAnalysis).progress.includes(comparison));
      } else {
        const cost = roomCostReadings(view).costs.get(roomId);
        assert.equal(goalCostStatus(cost, room.orderCount, goal.targetCostFen), '实单成本 ¥10.00 · 目标 ¥10.00/单，' + comparison);
        assert.ok(goalProgress(goal, room.orderCount, cost.spendFen, cost.orderCount, '').includes(comparison));
      }
      assert.equal(inspectManaged(view, grant, at).canIncrease, spend <= 3000);
      assert.equal(breach(sample(view, grant, null, at).state, limits), spend > 3000 ? 'cost' : null);
    }
  });
}

test('企业甲未核实的均价、零消耗和零付费不判断高低，仅设成本目标时仍按累计消耗比较', () => {
  for (const [spend, count, costFen] of [[0, 3, null], [1500, 0, null], [3001, 3, 999], [3001, 3, null], [3001, 3, 1000]]) {
    const [room] = snapshot('orgalpha', spend, count).rooms;
    Object.assign(room.orderAnalysis, {costFen, targetCount: null});
    const suffix = costFen === 1000 ? '，比目标高不足 0.01 元' : '';
    assert.deepEqual(orderProgress(orderReading(room, at, 1)), ['成本目标 ¥10.00/次' + suffix]);
  }
});

test('企业乙覆盖由完整转为不全或未知时撤下成本并禁止放量，金额上限持续生效，补齐后可恢复', () => {
  const view = snapshot('orgbravo', 3000, 3), [room] = view.rooms;
  let previous = null;
  for (const coverage of ['confirmed', 'incomplete', 'unknown', 'confirmed']) {
    room.spendCoverage = coverage;
    const {costs, estimates} = roomCostReadings(view);
    assert.equal(costs.has(roomId), coverage === 'confirmed');
    assert.equal(estimates.has(roomId), false);
    const {state} = orgbravoRisk.roomSample(view, roomId, previous, at);
    assert.equal(orgbravoRisk.roomGrowthAllowed(state, goal), coverage === 'confirmed');
    const measured = orgbravoRisk.sample(view, grant, null, at).state;
    assert.equal(orgbravoRisk.breach(measured, {...limits, roomLimitFen: 3000}), 'roomLimit');
    assert.equal(orgbravoRisk.breach(measured, {...limits, accountLimitFen: 3000}), 'accountLimit');
    previous = state;
  }
});

test('企业乙只比较核算截止时点的实单与消耗，后续实单、参考成本和零值不参与', () => {
  const view = snapshot('orgbravo', 3001, 3), [room] = view.rooms;
  room.ordersAt = view.asOf = at + 1000;
  room.orderCount = 5;
  const status = () => goalCostStatus(roomCostReadings(view).costs.get(roomId), room.orderCount, goal.targetCostFen);
  assert.match(status(), /比目标高不足 0\.01 元$/u);
  room.costBasis = null;
  const estimate = roomCostReadings(view).estimates.get(roomId);
  assert.equal(estimate.average, '¥6.00');
  assert.equal(status(), '实单成本 等待同步 · 目标 ¥10.00/单');
  assert.equal(goalCostStatus(estimate, room.orderCount, goal.targetCostFen), status());
  for (const [spend, count] of [[0, 3], [100, 0]]) {
    const cost = roomCostReadings(snapshot('orgbravo', spend, count)).costs.get(roomId);
    assert.doesNotMatch(goalCostStatus(cost, count, goal.targetCostFen), /持平|比目标/u);
  }
});

test('安全整数上限的消耗和目标金额保留最后一分', () => {
  const spend = Number.MAX_SAFE_INTEGER, target = (spend - 1) / 3;
  const cost = roomCostReadings(snapshot('orgbravo', spend, 3)).costs.get(roomId);
  assert.match(goalCostStatus(cost, 3, target), /比目标高不足 0\.01 元$/u);
  const single = roomCostReadings(snapshot('orgbravo', spend, 1)).costs.get(roomId);
  assert.equal(goalCostStatus(single, 1, spend), '实单成本 ¥90,071,992,547,409.91 · 目标 ¥90,071,992,547,409.91/单，与目标持平');
  const [room] = snapshot('orgalpha', spend, 3).rooms;
  const reading = orderReading(room, at, 1);
  assert.match(orderProgress({...reading, targetCostFen: target, targetCount: 3})[1], /比目标高不足 0\.01 元$/u);
});
