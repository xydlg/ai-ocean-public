import assert from 'node:assert/strict';
import test from 'node:test';
import {createDeskOperations} from '../orgbravo/src/orgbravo/desk-ops.mjs';
import {managedAmounts} from '../orgbravo/src/orgbravo/managed-amounts.mjs';
import {managedRequest} from '../orgbravo/src/orgbravo/managed-policy.mjs';
import {reviewManagedDecision} from '../orgbravo/src/orgbravo/managed.mjs';
import {decisionEvidence} from '../orgbravo/src/orgbravo/operations-evidence.mjs';
import {selectedOperation} from '../orgbravo/src/orgbravo/room-managed.mjs';
import {roomPlan} from '../orgbravo/src/orgbravo/room-plan.mjs';
import {openGuard} from './v380-guard-safety-fixture.mjs';

const model = 'local-synthetic';

async function guardedProject(t, enabled) {
  const f = await openGuard(t, 'orgbravo', {growth: true, trial: false, enabled, spendFen: 38_000, orders: 10});
  const {accountId, roomId, id, edition} = f.grant;
  const accountIds = [accountId];
  const amounts = managedAmounts(f.db, f.projectPolicy, null);
  const read = () => {
    const view = {...f.snapshot('desk', accountIds), controlAccountIds: accountIds};
    view.health.managedPolicy = amounts.project(view, 'desk');
    return view;
  };
  const send = body => f.operations.dispatch('desk', body);
  return {...f, target: {roomId, accountId, id, edition}, accountIds, state: read, send};
}

test('人工启用固定项目额度、版本和金额，确认前降价或改为不限额须撤销，单独更新指标仍能核实原请求', async t => {
  for (const patch of [{bidFen: 999}, {budgetMode: 'BUDGET_MODE_INFINITE', budgetFen: null}, {shows: 25_001}]) {
    const f = await guardedProject(t, false);
    const desk = createDeskOperations({now: f.now, lifetime: t.signal, readState: f.state, send: f.send});
    try {
      const target = {...f.target, enabled: true};
      const issue = body => desk.operation(body, t.signal);
      const ticket = await issue({action: 'prepare', target});
      const {requestId, activation} = ticket;
      assert.equal(ticket.state, 'prepared');
      assert.equal(ticket.policyVersion, f.projectPolicy.policyVersion);
      assert.equal(activation.budgetMode, 'BUDGET_MODE_DAY');
      assert.equal(activation.budgetFen, 50_000);
      assert.equal(activation.bidFen, 1000);
      const ad = f.read();
      Object.assign(ad.standard[0], patch);
      f.set(ad);
      f.report();
      const confirm = {action: 'confirm', requestId, confirmParentId: null};
      if (patch.shows) {
        const verified = await issue(confirm);
        assert.equal(verified.state, 'verified');
        assert.equal(verified.requestId, requestId);
        assert.deepEqual(verified.activation, activation);
        assert.deepEqual(f.writes().map(row => row.requestId), [requestId]);
      } else {
        const message = patch.bidFen ? /10\.00 元 → 9\.99 元/u : /日预算 → 不限预算/u;
        await assert.rejects(issue(confirm), {status: 409, message});
        assert.deepEqual(f.writes(), []);
      }
      await assert.rejects(issue(confirm), {status: 409});
      assert.equal((await issue({action: 'review', requestId})).state, patch.shows ? 'verified' : 'cancelled');
      assert.equal(f.read().standard[0].enabled, !!patch.shows);
    } finally {
      await desk.close();
    }
  }
});

test('人工启用任务须保持父项目开关、预算、出价和归属，单独更新消耗允许确认', async t => {
  for (const [patch, message] of [
    [{bidFen: 999}, /项目基价 10\.00 元 → 9\.99 元/u],
    [{budgetFen: 49_999}, /父项目预算 500\.00 元 → 499\.99 元/u],
    [{enabled: false}, /父项目已关闭/u],
    [{projectId: '390'}, /所属项目 383 → 390/u],
    [{}, null],
  ]) {
    const f = await guardedProject(t, true);
    const detail = f.read();
    detail.tasks.push({id: '389', projectId: f.target.id, enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE'],
      spendFen: 250, paid: 0, shows: 100, clicks: 2, budgetMode: 'BUDGET_MODE_SET', budgetFen: 20_000,
      bidFen: 1100, settingType: 'ABSOLUTE', bidField: 'cpa_bid', rate: null, cpaBidRate: null, deepBidRate: null,
      cpaRateOnly: false});
    f.set(detail);
    f.report();
    const desk = createDeskOperations({now: f.now, lifetime: t.signal, readState: f.state, send: f.send});
    try {
      const target = {...f.target, edition: 'task', id: '389', enabled: true};
      const issue = body => desk.operation(body, t.signal);
      const {requestId, activation} = await issue({action: 'prepare', target});
      assert.equal(activation.parentBidFen, 1000);
      assert.equal(activation.parentBudgetFen, 50_000);
      assert.equal(activation.bidFen, 1100);
      assert.equal(activation.budgetFen, 20_000);
      const updated = f.read();
      if (patch.projectId) {
        updated.standard.push({...updated.standard[0], id: patch.projectId, projectId: patch.projectId});
        updated.tasks[0].projectId = patch.projectId;
      } else Object.assign(updated.standard[0], patch);
      f.set(updated);
      f.report({spendFen: 38_001});
      const confirm = {action: 'confirm', requestId, confirmParentId: null};
      if (message) await assert.rejects(issue(confirm), {status: 409, message});
      else assert.equal((await issue(confirm)).state, 'verified');
      assert.equal((await issue({action: 'review', requestId})).state, message ? 'cancelled' : 'verified');
      assert.deepEqual(f.writes().map(row => row.requestId), message ? [] : [requestId]);
      assert.equal(f.read().tasks[0].enabled, !message);
    } finally {
      await desk.close();
    }
  }
});

test('整场显式放量经两个连续窗口核实，中心重复收到同一请求只写一次，预留前后成本超标均禁止写入', async t => {
  for (const stage of ['before', 'prepared', 'verified']) {
    const f = await guardedProject(t, true);
    const {accountId, roomId, edition, id} = f.target;
    const {accountIds, projectPolicy: {policyVersion, settingsVersion}} = f;
    const terms = {mode: 'first', policyVersion, settingsVersion, allowEnable: false, allowBid: false, allowRate: false,
      maxRoomSpendFen: 52_500, maxAccountRiskFen: 52_500, maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000,
      maxAccountIncreaseFen: 4000, expiresAt: f.now() + 1_800_000};
    const goal = {targetCostFen: 2400, targetOrders: 50};
    const room = {roomId, accountIds, leaseId: '3806181'};
    const request = managedRequest({action: 'start', model, roomId, accountIds, ...goal, growth: terms});
    let lease = await f.funds({action: 'startRoom', ...room, ...goal, growth: terms});
    assert.deepEqual(lease.growth, terms);
    const target = {...f.target, budgetFen: 52_500};
    const claim = {action: 'claimManaged', roomId, accountId, leaseId: '3806182', roomLeaseId: room.leaseId,
      targets: [{edition, id, budgetLimit: {from: 50_000, to: 52_500}}], durationMinutes: 2, maxActions: 1};
    const initial = JSON.parse(roomPlan(f.state(), request, f.now(), [], lease.strategyHistory).input);
    assert.equal(initial.允许放量, false);
    assert.deepEqual(initial.相邻核算窗口, []);
    assert.equal(initial.本轮候选.some(item => item.to > item.from), false);
    await assert.rejects(f.send(claim), {status: 409});
    for (let i = 1; i <= 10; i++) {
      f.report({advanceMs: 60_000, spendFen: 38_000 + 1000 * i, orders: 10 + i});
      lease = await f.funds({action: 'renewRoom', ...room});
    }
    const view = f.state();
    const proposal = roomPlan(view, request, f.now(), [], lease.strategyHistory);
    const input = JSON.parse(proposal.input);
    assert.equal(input.允许放量, true, input.本场判断.reason);
    assert.equal(input.相邻核算窗口.length, 2);
    assert.equal(input.核算实单成本分, goal.targetCostFen);
    const [candidate] = input.本轮候选.filter(item => item.to > item.from);
    assert.deepEqual([candidate.action, candidate.from, candidate.to], ['budget', 50_000, 52_500]);
    assert.deepEqual(input.额度核实, {candidateId: candidate.id, allowed: true, remainingFen: 2500, reason: null,
      roomSpendFen: 48_000, roomRiskFen: 50_000, accountRiskFen: 50_000, roomIncreaseFen: 0, accountIncreaseFen: 0, increaseFen: 2500});
    const choice = proposal.decide({text: JSON.stringify({candidateId: candidate.id}), assessment: {
      reason: 'orders', review: 'next', hold: {spendFen: 1000, orders: 1}, chosen: {spendFen: 1500, orders: 2}}});
    const {exact, before, result} = selectedOperation({...request, leaseId: room.leaseId}, {view, at: f.now()}, choice);
    assert.deepEqual(exact.targets, claim.targets);
    assert.deepEqual(reviewManagedDecision(result, exact, before, before).decision.target, target);
    assert.equal((await f.send(claim)).decisionRequired, true);
    const decision = decisionEvidence(before.baseline.context, before.baseline.rows[0].growth, target, claim.leaseId, f.now() + 120_000);
    const requestId = '3806183';
    const prepare = {action: 'prepare', source: 'managed', leaseId: claim.leaseId, target, requestId, decision};
    const commit = {action: 'commit', requestId, confirmParentId: null};
    if (stage === 'before') {
      f.report({spendFen: 48_001});
      await assert.rejects(f.send(prepare), {status: 409});
      assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
    } else {
      const ticket = await f.send(prepare);
      assert.equal(ticket.state, 'prepared');
      assert.deepEqual(await f.send(prepare), ticket);
      await assert.rejects(f.send({...prepare, target: {...target, budgetFen: 52_499}}), {status: 409});
      if (stage === 'prepared') {
        f.report({spendFen: 48_001});
        await assert.rejects(f.send(commit), {status: 409, message: /同一时段实单成本不满足放量条件/u});
        const cancelled = await f.send({action: 'cancel', requestId});
        assert.equal(cancelled.sentAt, null);
        assert.equal(cancelled.state, 'cancelled');
        assert.deepEqual(await f.send({action: 'review', requestId}), cancelled);
      } else {
        const verified = await f.send(commit);
        assert.equal(verified.state, 'verified');
        assert.deepEqual(await f.send(commit), verified);
        assert.deepEqual(await f.send({action: 'review', requestId}), verified);
      }
    }
    assert.deepEqual(f.writes().map(row => row.requestId), stage === 'verified' ? [requestId] : []);
    assert.equal(f.read().standard[0].budgetFen, stage === 'verified' ? 52_500 : 50_000);
    await f.funds({action: 'stopRoom', ...room});
  }
});
