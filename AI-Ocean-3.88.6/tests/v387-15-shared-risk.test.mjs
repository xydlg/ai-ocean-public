import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {verifiedProjectPolicy} from '../../oceanengine-core-3.88.6/api/control-project.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {beijingDay, beijingMidnight} from '../orgbravo/src/simple/today-live-rooms-time.mjs';

const hour = 3_600_000;
const issuedAt = beijingMidnight(beijingDay(Date.now() + 24 * hour)) + 8 * hour;
const accountIds = ['387151', '387152'], [first, second] = accountIds;
const scope = {roomId: '387153', awemeId: 'room_38715', anchorId: '387154', startedAt: issuedAt - 60_000, accountIds};
const policy = {policyVersion: '1'.repeat(64), settingsVersion: '2'.repeat(64), actions: ['budgetFen'],
  maxBudgetFen: 100_000, maxBidFen: 0, managedLimits: {budgetFen: {maxValueFen: 100_000,
    maxIncreaseBps: 1000, maxIncreaseFen: 2000, maxRoomIncreaseFen: 2400, maxAccountIncreaseFen: 1800}}};
const terms = {mode: 'continuous', autonomous: true, plannedEndAt: issuedAt + 12 * hour, expiresAt: issuedAt + 12 * hour,
  maxRoomSpendFen: 66_000, maxAccountRiskFen: 60_000, maxIncreaseFen: 1500, maxRoomIncreaseFen: 2000,
  maxAccountIncreaseFen: 1600, allowEnable: false, allowBid: false, allowRate: false,
  policyVersion: policy.policyVersion, settingsVersion: policy.settingsVersion};
const budget = (accountId, budgetFen) => ({roomId: scope.roomId, accountId, edition: 'standard',
  id: accountId === first ? '387155' : '387156', budgetFen});

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {detailRows} = await load('center-reports');
  const {bindGrowth, checkGrowth} = await load('growth-authorization');
  const {growthUsage, growthRisk} = await load('growth-risk');
  const {managedAmounts} = await load('managed-amounts');
  const {operationPlan, readEvidence, matches, isAmountFen, writeInput} = await load('operations-evidence');
  const {initializeLeases, operationExclusion} = await load('operations-leases');
  const {operationsStore, approvedReceipt} = await load('operations-receipts');

  function snapshot(at, firstBudgetFen) {
    const spendByAccount = accountIds.map((accountId, i) => ({accountId, at, fen: i ? 12_000 : 30_000}));
    const room = {...scope, status: 'LIVING', endedAt: null, observedAt: at, partial: false,
      spendByAccount, sessionSpendFen: 42_000};
    const ordersEnabled = company === 'orgbravo';
    if (ordersEnabled) {
      Object.assign(room, {spendCoverage: 'confirmed', orderCount: 12, ordersAt: at,
        costBasis: {firstAt: at, through: at, orderCount: 12, spendFen: 42_000, unmatchedSpendFen: 0}});
    } else {
      room.adEligible = true;
      room.orderAnalysis = resolveOrderAnalysis({...room, adSamples: spendByAccount.map(row => ({...row, paid: 6}))},
        {mode: 'ad', adScope: 'account', ordersEnabled}, at);
      room.adAttribution = room.orderAnalysis.adAttribution;
    }
    const accounts = accountIds.map((accountId, i) => {
      const {id, budgetFen} = budget(accountId, i ? 30_000 : firstBudgetFen);
      const ad = {id, projectId: id, awemeId: scope.awemeId, enabled: true, budgetFen, budgetMode: 'BUDGET_MODE_DAY',
        spendFen: i ? 18_000 : 40_000, bidFen: 1000, bidField: 'cpa_bid', shows: 20_000, clicks: 500, paid: 6};
      const detail = detailRows({standard: [ad], marketing: [], tasks: [], materials: [], partial: false}, accountId, at);
      return {accountId, awemes: [{awemeId: scope.awemeId}], stale: false, costAt: at, costFen: ad.spendFen,
        detailAt: at, detail, detailPartial: false, detailOmitted: false, budgetCoverage: 'confirmed'};
    });
    return {company, version: '2.0', asOf: at, accounts, rooms: [room], controlAccountIds: accountIds,
      health: {directoryReady: true, directoryAt: at, ordersEnabled}};
  }

  test(company + ' 长场两户共用上调额度，未决期间锁全场，核实后仅扣一次且保留单户限制', t => {
    const directory = mkdtempSync(join(tmpdir(), 'shared-38715-'));
    const db = new DatabaseSync(join(directory, 'center.sqlite'));
    const gateway = openTenantLedger(company, join(directory, 'gateway.sqlite'));
    t.after(() => {
      db.close();
      gateway.close();
      rmSync(directory, {recursive: true, force: true});
    });
    const {policyVersion, managedLimits, actions, maxBudgetFen, maxBidFen} = policy;
    const controls = verifiedProjectPolicy(company, isAmountFen, {tenant: company, collectionPaused: false,
      policyVersion, managedLimits, actions, maxBudgetFen, maxBidFen});
    const store = operationsStore(db);
    initializeLeases(db);
    const {free} = operationExclusion(db);
    const amounts = managedAmounts(db, policy, null);
    const context = {...scope, ...policy, leaseId: '387157', at: issuedAt};
    const growth = bindGrowth(terms, context);
    const sentAt = issuedAt + 3 * hour;
    const view = snapshot(sentAt, 50_000);
    const target = budget(first, 51_500);
    const plan = {...operationPlan(view, target, 'managed', sentAt), leaseId: '387158', growthAuthorization: growth,
      managedRoomId: scope.roomId, policyVersion, managedLimits};
    const usage = at => growthUsage(db, {...scope, at, principal: null, leaseId: null});
    checkGrowth(growth, {...context, at: sentAt, target, before: plan.before});
    const requestId = '387159';
    store.reserve(requestId, 'desk', store.owner, plan, sentAt, sentAt + 60_000);
    assert.equal(usage(sentAt).receipts.room.budgetFen, 1500);
    assert.ok(store.claim(requestId, store.owner, sentAt));
    assert.ok(store.send(requestId, store.owner, 0, sentAt, sentAt + 10_000));
    const approval = approvedReceipt(store.get(requestId), null);
    const {signal, ...command} = writeInput(plan, plan.layers[0], t.signal);
    const input = {...approval, command: bindEvidence(command, approval.evidence), now: sentAt};
    assert.equal(gateway.reserve(input, controls).fresh, true);
    gateway.markSending(input, controls);
    gateway.settle({...input, state: 'uncertain', now: sentAt + 100});
    store.stop(sentAt + 1000, store.owner);
    const at = growth.expiresAt - 60_000;
    store.expire(at);
    gateway.cancel({...input, now: at});
    const pending = gateway.receipt(input);
    assert.equal(pending.state, 'uncertain');
    assert.throws(() => store.settle(requestId, 1, 'skipped', null, null, pending), /审批/u);
    assert.equal(store.active(first).state, 'pending');
    assert.throws(() => free(budget(second, 30_500)), {status: 409});
    const held = usage(at);
    assert.equal(held.usedBudgetIncreases, 1);
    assert.equal(held.receipts.room.budgetFen, 1500);
    assert.equal(held.receipts.accounts[first].commitments[0].budgetFen, 51_500);
    const current = snapshot(at, 51_500);
    const value = readEvidence(current.accounts[0].detail, plan.identity);
    assert.ok(matches(plan, 1, value));
    const observed = {observedAt: at, value};
    gateway.settle({...input, now: at, state: 'verified', receipt: {source: 'gateway', ...observed}});
    assert.ok(store.settle(requestId, 1, 'verified', observed, null, gateway.receipt(input)));
    assert.equal(gateway.reserve({...input, now: at}, controls).fresh, false);
    free(budget(second, 30_500));
    const projected = amounts.project(current, 'desk').rooms[scope.roomId];
    assert.deepEqual(projected.growthUsage, usage(at));
    assert.equal(projected.accounts[first].budgetFen, 300);
    assert.equal(projected.accounts[second].budgetFen, 900);
    const {receipts} = projected.growthUsage;
    const evaluate = (accountId, to) => growthRisk({view: current, room: current.rooms[0], growth, receipts, at,
      target: budget(accountId, to), before: {budgetFen: accountId === first ? 51_500 : 30_000}});
    const next = evaluate(second, 30_500);
    assert.equal(next.allowed, true);
    assert.equal(next.roomSpendFen, 42_000);
    assert.equal(next.roomRiskFen, 65_500);
    assert.equal(next.roomIncreaseFen, 1500);
    assert.equal(next.accountIncreaseFen, 0);
    assert.equal(next.remainingFen, 500);
    assert.equal(evaluate(second, 30_501).allowed, false);
    assert.equal(evaluate(first, 51_600).remainingFen, 100);
    assert.equal(evaluate(first, 51_601).allowed, false);
    assert.equal(evaluate(first, 51_600).allowed, true);
    const [other] = current.accounts;
    const setSpend = fen => {
      other.costFen = fen;
      other.detail.standard[0].spendFen = fen;
    };
    setSpend(40_001);
    assert.equal(evaluate(second, 30_501).roomRiskFen, 65_499);
    assert.equal(evaluate(second, 30_501).remainingFen, 500);
    assert.equal(evaluate(second, 30_501).allowed, false);
    setSpend(39_999);
    assert.equal(evaluate(second, 30_500).remainingFen, 499);
    assert.equal(evaluate(second, 30_500).allowed, false);
    assert.equal(evaluate(second, 30_499).allowed, true);
    setSpend(40_000);
    other.costFen = 48_501;
    assert.equal(evaluate(second, 30_500).allowed, false);
    other.costFen = 40_000;
    other.budgetCoverage = 'unknown';
    assert.equal(evaluate(second, 30_500).allowed, false);
    other.budgetCoverage = 'confirmed';
    other.detailAt = at - 120_000;
    assert.equal(evaluate(second, 30_500).allowed, false);
    other.detailAt = at;
    assert.equal(evaluate(second, 30_500).allowed, true);
  });
}
