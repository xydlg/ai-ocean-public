import assert from 'node:assert/strict';
import {chmodSync} from 'node:fs';
import test from 'node:test';
import {openGuard} from './v380-guard-safety-fixture.mjs';

const manualLimits = {
  budgetFen: {maxValueFen: 95_000, maxIncreaseBps: 2000, maxIncreaseFen: 9000,
    maxAccountIncreaseFen: 10_000, maxRoomIncreaseFen: 11_000},
  bidFen: {maxValueFen: 4200, maxIncreaseBps: 1500, maxIncreaseFen: 120,
    maxAccountIncreaseFen: 170, maxRoomIncreaseFen: 200},
};
const manualBid = {...manualLimits.bidFen, maxIncreaseFen: 70, maxAccountIncreaseFen: 80};
const managedBudget = {maxValueFen: 80_000, maxIncreaseBps: 1000, maxIncreaseFen: 4000,
  maxAccountIncreaseFen: 7000, maxRoomIncreaseFen: 9000};
const target = {accountId: '381', roomId: '382', edition: 'standard', id: '383'};
const {roomId, accountId} = target;
const ids = [accountId];
const separate = {manualLimits, manualAccountLimits: {[accountId]: {bidFen: manualBid}},
  accountLimits: {[accountId]: {budgetFen: managedBudget}}};
const prepare = (requestId, values) => ({action: 'prepare', source: 'manual', requestId, target: {...target, ...values}});
const confirm = requestId => ({action: 'confirm', requestId, confirmParentId: null});

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {managedAmounts, ManagedLimitError} = await load('managed-amounts');
  const {decisionEvidence, managedContext, managedObject, managedReadings, operationPlan} = await load('operations-evidence');
  const {createDeskOperations} = await load('desk-ops');
  const {writeReceipt} = await load('operations-receipts');

  async function setup(t, funding, enabled) {
    const f = await openGuard(t, tenant, {growth: true, funding, enabled});
    const {db, operations, projectPolicy, now, settings, rights} = f;
    const amounts = managedAmounts(db, projectPolicy, null);
    function read(principal) {
      const view = {...f.snapshot('desk', ids), controlAccountIds: ids};
      view.health.managedPolicy = amounts.project(view, principal);
      return view;
    }
    const send = body => operations.dispatch('desk', body);
    const desk = createDeskOperations({now, lifetime: t.signal, readState: () => read('desk'), send});
    t.after(() => desk.close());
    const stored = db.prepare('SELECT plan FROM td_control_receipt WHERE requestId=?');
    return {...f, amounts, send, readView: read, issue: body => desk.operation(body, t.signal),
      saved: requestId => JSON.parse(stored.get(requestId).plan),
      balance: principal => read(principal).health.managedPolicy.rooms[roomId],
      plan: (values, source) => operationPlan(read('desk'), {...target, ...values}, source, now()),
      tighten: manual => settings.dispatch('admin', {action: 'save', version: settings.version(), manual},
        () => rights.get('admin').adminAccountIds.includes(accountId))};
  }

  test(tenant + ' 人工、托管可分别收紧单户规则，管理员调整、预占、在途风险与最终累计按来源复核', async t => {
    const f = await setup(t, separate, true);
    const initial = f.balance('desk');
    assert.deepEqual(initial.manualAccountLimits[accountId], {budgetFen: manualLimits.budgetFen, bidFen: manualBid});
    assert.deepEqual(initial.accountLimits[accountId].budgetFen, managedBudget);
    assert.deepEqual(initial.manualAccounts[accountId], {budgetFen: 10_000, bidFen: 80});
    assert.deepEqual(initial.accounts[accountId], {budgetFen: 7000, bidFen: 100});
    const first = f.projectPolicy.settingsVersion;
    const next = f.tighten({bidFen: {maxIncreaseFen: 40, maxAccountIncreaseFen: 55}});
    assert.notEqual(first, next.version);
    assert.equal(f.readView('desk').health.managedPolicy.manualLimits.bidFen.maxIncreaseFen, 120);
    assert.equal(f.balance('desk').accounts[accountId].bidFen, 55);
    assert.equal(f.plan({bidFen: 1040}, 'managed').source, 'managed');
    assert.throws(() => f.plan({bidFen: 1041}, 'managed'), /累计/u);
    assert.equal(f.plan({bidFen: 1070}, 'manual').source, 'manual');
    assert.throws(() => f.plan({bidFen: 1071}, 'manual'), /累计/u);
    await assert.rejects(f.send(prepare('39101', {bidFen: 1071})), ManagedLimitError);
    const ticket = await f.issue({action: 'prepare', target: {...target, bidFen: 1070}});
    const {requestId} = ticket;
    assert.equal(ticket.state, 'prepared');
    assert.equal(f.balance('desk').manualAccounts[accountId].bidFen, 80);
    const held = f.balance('other');
    assert.equal(held.manualAccounts[accountId].bidFen, 10);
    assert.equal(held.accounts[accountId].bidFen, 55);
    assert.equal(held.growthUsage.receipts.accounts[accountId].pendingBid, true);
    const plan = f.saved(requestId);
    assert.deepEqual(plan.managedLimits, manualLimits);
    assert.deepEqual(writeReceipt(plan, requestId, 1, null).evidence.managedLimits, manualLimits);
    assert.equal((await f.issue(confirm(requestId))).state, 'verified');
    f.report();
    assert.equal(f.balance('desk').manualAccounts[accountId].bidFen, 10);
    assert.equal(f.balance('desk').accounts[accountId].bidFen, 55);
    assert.throws(() => f.plan({bidFen: 1081}, 'manual'), /累计/u);
    assert.equal(f.plan({bidFen: 1081}, 'managed').source, 'managed');
    await assert.rejects(f.send(prepare('39102', {bidFen: 1081})), ManagedLimitError);
    const down = await f.issue({action: 'prepare', target: {...target, bidFen: 1000}});
    assert.equal((await f.issue(confirm(down.requestId))).state, 'verified');
    assert.equal(f.balance('desk').manualAccounts[accountId].bidFen, 10);
  });

  test(tenant + ' 只授权人工开启，管理员下调托管金额不改变人工确认，托管专用设备不能伪装成人工', async t => {
    const f = await setup(t, separate, false);
    const opening = {enabled: true};
    const prior = f.plan(opening, 'manual');
    f.tighten({budgetFen: {maxValueFen: 49_999}, bidFen: {maxValueFen: 999}});
    assert.deepEqual(f.plan(opening, 'manual'), prior);
    assert.equal(prior.policyVersion, f.projectPolicy.policyVersion);
    assert.equal(prior.settingsVersion, undefined);
    assert.throws(() => f.plan(opening, 'managed'), /累计/u);
    const manual = prepare('39110', opening);
    const device = f.rights.get('desk');
    device.managedOnly = true;
    await assert.rejects(f.send(manual), {status: 403});
    device.managedOnly = false;
    await assert.rejects(f.send({...manual, leaseId: '39111'}), {status: 400});
    await assert.rejects(f.send({...manual, managedLimits: manualLimits}), {status: 400});
    await assert.rejects(f.send({...manual, source: 'managed'}), {status: 400});
    await assert.rejects(f.issue(manual), {status: 400});
    const ticket = await f.issue({action: 'prepare', target: manual.target});
    assert.equal(ticket.policyVersion, prior.policyVersion);
    assert.equal(ticket.settingsVersion, undefined);
    const {requestId} = ticket;
    await assert.rejects(f.send({...manual, requestId, source: 'managed', leaseId: '39111'}), {status: 409});
    await assert.rejects(f.send({...confirm(requestId), action: 'commit', source: 'managed'}), {status: 400});
    assert.deepEqual(f.writes(), []);
    assert.equal((await f.issue(confirm(requestId))).state, 'verified');
    assert.equal(f.writes().length, 1);
  });

  test(tenant + ' 人工调幅只预占本来源的等效提价，撤销后归还原额度', async t => {
    const f = await setup(t, {...separate, actions: ['enable', 'disable', 'budgetFen', 'bidFen', 'rate']}, true);
    const detail = f.read();
    detail.tasks.push({id: '389', projectId: target.id, enabled: true, status: 'ADJUSTING', reasons: ['ENABLE'],
      spendFen: 10, paid: 1, shows: 100, clicks: 2, budgetMode: 'BUDGET_MODE_SET', budgetFen: 20_000,
      bidFen: 1100, settingType: 'RATIO', bidField: null, rate: 10, cpaBidRate: 10, deepBidRate: null, cpaRateOnly: true});
    f.set(detail);
    f.report();
    f.tighten({bidFen: {maxIncreaseFen: 49}});
    const change = {edition: 'task', id: '389', rate: 15};
    assert.throws(() => f.plan(change, 'managed'), /累计/u);
    assert.equal(f.plan(change, 'manual').before.parentBidFen, 1000);
    assert.equal((await f.send(prepare('39112', change))).state, 'prepared');
    assert.equal(f.balance('other').manualAccounts[accountId].bidFen, 30);
    assert.equal(f.balance('other').accounts[accountId].bidFen, 100);
    assert.equal(f.balance('desk').manualAccounts[accountId].bidFen, 80);
    assert.equal((await f.send({action: 'cancel', requestId: '39112'})).state, 'cancelled');
    assert.equal(f.balance('other').manualAccounts[accountId].bidFen, 80);
  });

  test(tenant + ' 人工预备后项目版本或审批额度变化禁止派发，原步骤未发送', async t => {
    const f = await setup(t, separate, true);
    const requestId = '39113';
    await f.send(prepare(requestId, {bidFen: 1060}));
    const plan = f.saved(requestId);
    f.amounts.checkPlan(plan, f.now(), requestId);
    for (const changes of [{managedRoomId: '999'}, {managedLimits: f.projectPolicy.managedLimits},
      {policyVersion: 'b'.repeat(64)}]) {
      assert.throws(() => f.amounts.checkPlan({...plan, ...changes}, f.now(), requestId), ManagedLimitError);
    }
    chmodSync(f.file, 0o600);
    assert.equal(f.projectPolicy.current(), false);
    const stopped = await f.send({action: 'commit', requestId, confirmParentId: null});
    assert.equal(stopped.state, 'failed');
    assert.equal(stopped.sentAt, null);
    assert.deepEqual(f.writes(), []);
    assert.equal(f.db.prepare('SELECT state FROM td_control_step WHERE requestId=?').get(requestId).state, 'unused');
  });

  test(tenant + ' 托管按整场授权提预算，人工无法抢占租约，最终扣减仅影响托管累计', async t => {
    const f = await setup(t, separate, true);
    f.report({spendFen: 38_000, orders: 10});
    const {policyVersion, settingsVersion} = f.projectPolicy;
    const growth = {mode: 'first', policyVersion, settingsVersion, allowEnable: false, allowBid: false,
      allowRate: false, maxRoomSpendFen: 52_500, maxAccountRiskFen: 52_500, maxIncreaseFen: 2500,
      maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 4000, expiresAt: f.now() + 1_800_000};
    const room = {roomId, accountIds: ids, leaseId: '39115'};
    await f.funds({action: 'startRoom', ...room, targetCostFen: 2400, targetOrders: 50, growth});
    for (let minute = 1; minute <= 10; minute++) {
      f.report({advanceMs: 60_000, spendFen: 38_000 + minute * 1000, orders: 10 + minute});
      await f.funds({action: 'renewRoom', ...room});
    }
    const leaseId = '39116', requestId = '39117';
    const increase = {...target, budgetFen: 52_500};
    const grant = {action: 'claimManaged', roomId, roomLeaseId: room.leaseId, accountId, leaseId,
      durationMinutes: 2, maxActions: 1, targets: [{edition: target.edition, id: target.id,
        budgetLimit: {from: 50_000, to: increase.budgetFen}}]};
    assert.equal((await f.send(grant)).decisionRequired, true);
    await assert.rejects(f.send(prepare('39118', {budgetFen: 52_500})), {status: 409});
    const view = f.readView('desk');
    const ad = managedObject(view.accounts[0].detail, {...increase, awemeId: view.rooms[0].awemeId});
    const decision = decisionEvidence(managedContext(view, view.rooms[0]), managedReadings(ad),
      increase, leaseId, f.now() + 120_000);
    const request = {action: 'prepare', source: 'managed', leaseId, target: increase, requestId, decision};
    await assert.rejects(f.send({...request, source: 'manual'}), {status: 400});
    assert.equal((await f.send(request)).state, 'prepared');
    await assert.rejects(f.send(prepare(requestId, {budgetFen: 52_500})), {status: 409});
    assert.equal(f.balance('desk').accounts[accountId].budgetFen, 7000);
    assert.equal(f.balance('other').accounts[accountId].budgetFen, 4500);
    assert.equal(f.balance('other').manualAccounts[accountId].budgetFen, 10_000);
    assert.deepEqual(f.saved(requestId).managedLimits, f.projectPolicy.managedLimits);
    const result = await f.send({action: 'commit', requestId, confirmParentId: null});
    assert.equal(result.state, 'verified');
    const current = f.balance('desk');
    assert.equal(current.accounts[accountId].budgetFen, 4500);
    assert.equal(current.manualAccounts[accountId].budgetFen, 10_000);
    assert.equal(current.growthUsage.usedBudgetIncreases, 1);
    assert.equal(current.growthUsage.receipts.room.budgetFen, 2500);
    await f.funds({action: 'stopRoom', ...room});
    f.report();
    const manual = await f.issue({action: 'prepare', target: {...target, budgetFen: 61_500}});
    assert.equal((await f.issue(confirm(manual.requestId))).state, 'verified');
    const totals = f.balance('desk');
    assert.equal(totals.accounts[accountId].budgetFen, 4500);
    assert.equal(totals.manualAccounts[accountId].budgetFen, 1000);
    assert.equal(totals.growthUsage.usedBudgetIncreases, 1);
    assert.ok(totals.growthUsage.receipts.accounts[accountId].commitments.some(entry => entry.budgetFen === 61_500));
  });

  test(tenant + ' 按户授权只允许名单内的金额类别，缺少下发依据时不回退到项目规则', async t => {
    const f = await setup(t, {...separate, fundAccountMode: 'listed'}, true);
    const view = f.readView('desk');
    const policy = view.health.managedPolicy;
    const scope = policy.rooms[roomId];
    assert.equal(policy.fundAccountMode, 'listed');
    assert.deepEqual(scope.manualAccountLimits[accountId], {bidFen: manualBid});
    assert.deepEqual(scope.accountLimits[accountId], {budgetFen: managedBudget});
    assert.deepEqual(scope.manualAccounts[accountId], {bidFen: 80});
    assert.deepEqual(scope.accounts[accountId], {budgetFen: 7000});
    for (const [source, field, allowed, denied] of [
      ['manual', 'manualAccountLimits', {bidFen: 1070}, {budgetFen: 50_001}],
      ['managed', 'accountLimits', {budgetFen: 54_000}, {bidFen: 1001}],
    ]) {
      assert.equal(f.plan(allowed, source).source, source);
      assert.throws(() => f.plan(denied, source), /累计/u);
      assert.equal(f.plan({budgetFen: 49_999}, source).source, source);
      assert.throws(() => f.plan({enabled: true}, source), /累计/u);
      delete scope[field][accountId];
      assert.throws(() => operationPlan(view, {...target, ...allowed}, source, f.now()), /累计/u);
    }
    await assert.rejects(f.send(prepare('39120', {budgetFen: 50_001})), ManagedLimitError);
    assert.equal((await f.send(prepare('39121', {bidFen: 1070}))).state, 'prepared');
    await f.send({action: 'cancel', requestId: '39121'});
    assert.deepEqual(f.writes(), []);
  });

  test(tenant + ' 项目仅给人工配置提价时，托管没有新增额度，人工仍须核准与回读', async t => {
    const price = {bidFen: manualBid};
    const f = await openGuard(t, tenant, {funding: {actions: ['enable', 'disable', 'bidFen'], maxBidFen: 5000,
      fundAccountMode: 'listed', manualLimits: price, manualAccountLimits: {[accountId]: price}}});
    const amounts = managedAmounts(f.db, f.projectPolicy, null);
    const view = {...f.snapshot('desk', ids), controlAccountIds: ids};
    const policy = amounts.project(view, 'desk');
    view.health.managedPolicy = policy;
    assert.equal(policy.managedLimits, undefined);
    assert.deepEqual(policy.rooms[roomId].accounts[accountId], {});
    assert.deepEqual(policy.rooms[roomId].accountLimits[accountId], {});
    assert.deepEqual(policy.rooms[roomId].manualAccounts[accountId], {bidFen: 80});
    const request = prepare('39122', {bidFen: 1070});
    assert.throws(() => operationPlan(view, request.target, 'managed', f.now()), /累计/u);
    assert.equal(operationPlan(view, request.target, 'manual', f.now()).source, 'manual');
    assert.equal((await f.operations.dispatch('desk', request)).state, 'prepared');
    const reply = await f.operations.dispatch('desk', {action: 'commit', requestId: request.requestId, confirmParentId: null});
    assert.equal(reply.state, 'verified');
    assert.equal(amounts.project(view, 'desk').rooms[roomId].manualAccounts[accountId].bidFen, 10);
  });

  for (const funding of [{manualLimits: {}}, {manualLimits, fundAccountMode: 'listed'}]) {
    test(tenant + (funding.fundAccountMode ? ' 未列名广告户' : ' 人工空规则') + ' 仍可降额、暂停，独立冷启动保留原授权', async t => {
      const f = await setup(t, funding, true);
      const room = f.balance('desk');
      assert.deepEqual(room.manualAccounts[accountId], {});
      if (funding.fundAccountMode) {
        assert.deepEqual(room.manualAccountLimits[accountId], {});
        assert.deepEqual(room.accountLimits[accountId], {});
        assert.deepEqual(room.accounts[accountId], {});
        assert.throws(() => f.plan({bidFen: 1001}, 'managed'), /累计/u);
      } else assert.equal(f.plan({bidFen: 1001}, 'managed').source, 'managed');
      assert.throws(() => f.plan({bidFen: 1001}, 'manual'), /累计/u);
      await assert.rejects(f.send(prepare('39130', {bidFen: 1001})), ManagedLimitError);
      for (const change of [{budgetFen: 49_999}, {enabled: false}]) {
        const ticket = await f.issue({action: 'prepare', target: {...target, ...change}});
        assert.equal((await f.issue(confirm(ticket.requestId))).state, 'verified');
        f.report();
      }
      await assert.rejects(f.send(prepare('39131', {enabled: true})), ManagedLimitError);
      const trial = f.plan({enabled: true}, 'trial');
      f.amounts.checkTrial(trial.target, {roomId, budgetFen: 49_999, limitFen: 50_000});
      assert.throws(() => f.amounts.checkTrial(trial.target, {roomId, budgetFen: 49_999, limitFen: 60_001}), ManagedLimitError);
      assert.equal(f.writes().length, 2);
    });
  }
}
