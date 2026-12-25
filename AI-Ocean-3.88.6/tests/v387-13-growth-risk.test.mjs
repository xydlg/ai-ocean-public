import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const day = '2026-12-23', at = Date.parse(day + 'T10:00:00+08:00');
const roomId = '3871301', accountId = '3871302', accountIds = [accountId], anchorId = '3871303';
const startedAt = at - 1_800_000, awemeId = 'local_13', other = 'another_13';
const identities = [{awemeId}, {awemeId: other}];
const project = {roomId, accountId, edition: 'standard', id: '3871304'};
const bid = {...project, bidFen: 1020}, budget = {...project, budgetFen: 10_015};
const increments = {maxIncreaseFen: 30, maxRoomIncreaseFen: 60, maxAccountIncreaseFen: 39};
const rule = {...increments, maxValueFen: 100_000, maxIncreaseBps: 1000};
const policy = {actions: ['budgetFen', 'bidFen'], maxBudgetFen: 100_000, maxBidFen: 5000,
  managedLimits: {budgetFen: rule, bidFen: rule}, policyVersion: 'a'.repeat(64), settingsVersion: 'b'.repeat(64)};
const growth = {mode: 'continuous', autonomous: true, allowBid: true, allowRate: false, allowEnable: false,
  policyVersion: policy.policyVersion, settingsVersion: policy.settingsVersion, ...increments,
  maxRoomSpendFen: 19_020, maxAccountRiskFen: 22_320, plannedEndAt: at + 3_600_000, expiresAt: at + 3_600_000};
const scope = {roomId, accountIds, awemeId, startedAt, at};

function inventory() {
  const active = {id: project.id, projectId: project.id, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
    budgetFen: 10_000, spendFen: 4000, shows: 1000, clicks: 10, paid: 4, bidFen: 1000, bidField: 'cpa_bid'};
  const unit = {...active, id: '3871305', projectId: '3871306', parentEnabled: true, budgetFen: 5000, spendFen: 1000};
  const sibling = {...unit, id: '3871307', awemeId: other, budgetFen: 3000};
  return {partial: false, issues: [], settingsAt: at, materialsAt: at, standard: [active,
    {...active, id: '3871308', projectId: '3871308', enabled: false, spendFen: 200}],
    marketing: [unit, sibling, {...sibling, id: '3871309', enabled: false, spendFen: 300}],
    tasks: [{...active, id: '3871310', enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE'], spendFen: 1200}],
    materials: [{...active, id: '3871311', adId: active.id, edition: 'standard'}]};
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore} = await load('center-store');
  const {updateAccount} = await load('center');
  const {budgetCoverage, costRows, detailRows, selectedDetail} = await load('center-reports');
  const {growthUsage, growthRisk} = await load('growth-risk');
  const {bindGrowth, checkGrowth} = await load('growth-authorization');
  const {operationPlan, readEvidence} = await load('operations-evidence');
  const {operationsStore, verifyObservation} = await load('operations-receipts');
  const {managedAmounts} = await load('managed-amounts');
  const {readTransaction, transaction} = await load('../runtime/transaction');
  const foreign = company === 'orgbravo' ? 'orgalpha' : 'orgbravo';

  function fixture(t, concurrent = false) {
    const directory = concurrent && mkdtempSync(join(tmpdir(), 'risk-387-13-'));
    const file = directory ? join(directory, 'risk.sqlite') : ':memory:';
    const db = new DatabaseSync(file);
    if (directory) db.exec('PRAGMA journal_mode=WAL');
    const store = createCenterStore(db), ledger = operationsStore(db);
    const reader = directory ? new DatabaseSync(file) : db;
    t.after(() => {
      if (reader !== db) reader.close();
      db.close();
      if (directory) rmSync(directory, {recursive: true, force: true});
    });
    const amounts = managedAmounts(reader, policy, null);
    const ordersEnabled = company === 'orgbravo';
    const spendByAccount = [{accountId, at, fen: 9000}];
    const room = {roomId, anchorId, accountIds, awemeId, status: 'LIVING', startedAt, endedAt: null,
      observedAt: at, spendByAccount, partial: false, sessionSpendFen: 9000};
    function report(time) {
      room.observedAt = time;
      spendByAccount[0].at = time;
      if (ordersEnabled) {
        Object.assign(room, {spendCoverage: 'confirmed', orderCount: 12, ordersAt: time,
          costBasis: {firstAt: time, through: time, orderCount: 12, spendFen: 9000, unmatchedSpendFen: 0}});
        return;
      }
      room.adEligible = true;
      room.adSamples = [{...spendByAccount[0], paid: 12}];
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled}, time);
      delete room.adSamples;
    }
    store.directory([{accountId, name: null}], at);
    const [source] = store.accounts();
    source.liveAwemes = source.selectedAwemes = new Set([awemeId, other]);
    updateAccount(store, source, 'awemes', identities, at, day);
    const account = {accountId, awemes: identities, stale: false, detailOmitted: false, detailPartial: false};
    const view = {company, version: '2.0', controlAccountIds: accountIds, rooms: [room], accounts: [account], asOf: at,
      health: {ordersEnabled, directoryReady: true, directoryAt: at}};
    function record(kind, value, time) {
      updateAccount(store, source, kind, value, time, day);
      if (kind === 'detail') {
        report(time);
        updateAccount(store, source, 'cost', source.data.cost.value, time, day);
      }
      store.save(source, 0);
      const {cost, detail} = source.data;
      Object.assign(account, {detail: store.detail(accountId), detailAt: detail.settingsAt, metricsAt: detail.at,
        budgetCoverage: detail.budgetCoverage, costFen: cost.value, costAt: cost.at});
      view.asOf = time;
    }
    record('cost', 6500, at);
    record('detail', inventory(), at);
    const plan = target => operationPlan(view, target, 'managed', view.asOf);
    const {before} = plan(bid);
    const usage = changes => growthUsage(reader, {...scope, at: view.asOf, ...changes});
    const assess = (changes = {}) => growthRisk({view, room, at: view.asOf, growth, target: bid, before,
      receipts: usage().receipts, ...changes});
    const projection = () => amounts.project(view, 'reader').rooms[roomId].growthUsage;
    return {db, reader, ledger, record, view, room, account, plan, usage, assess, projection};
  }

  test(company + ' 自主提价同时核对整场、同户及单独设置的余额，人工提价沿用原规则', t => {
    const {assess, plan, account} = fixture(t);
    const context = {...policy, ...scope, anchorId, leaseId: '3871312'};
    const grant = bindGrowth(growth, context);
    const {before} = plan(bid);
    assert.deepEqual(checkGrowth(grant, {...context, before, target: bid, usedBudgetIncreases: 0}), grant);
    assert.deepEqual(assess({growth: grant}), {allowed: true, reason: null, roomSpendFen: 9000,
      roomRiskFen: 19_000, accountRiskFen: 22_300, remainingFen: 20, increaseFen: 20,
      roomIncreaseFen: 0, accountIncreaseFen: 0});
    const {autonomous, ...legacy} = growth;
    for (const limits of [{maxRoomSpendFen: 19_019}, {maxAccountRiskFen: 22_319}]) {
      const risk = assess({growth: {...growth, ...limits}});
      assert.equal(risk.allowed, false);
      assert.equal(risk.remainingFen, 19);
      assert.equal(assess({growth: {...legacy, ...limits}}).allowed, true);
    }
    assert.equal(assess({accountRoomRemainingFen: 10_019}).allowed, false);
    assert.equal(assess({accountRoomRemainingFen: 10_020}).allowed, true);
    for (const patch of [{allowBid: false}, {allowEnable: true}, {allowRate: true}, {autonomous: false},
      {plannedEndAt: undefined}, {mode: 'manual'}, {expiresAt: at + 13 * 3_600_000, plannedEndAt: at + 13 * 3_600_000}]) {
      assert.equal(assess({growth: {...growth, ...patch}}).allowed, false);
    }
    account.detail.tasks[0].spendFen += 1000;
    account.detail.materials[0].spendFen += 1000;
    assert.equal(assess().accountRiskFen, 22_300);
  });

  test(company + ' 未展示的同户单元开关、父项目及归属须完整，跨企业来源不能成为预算证据', t => {
    const {record, account} = fixture(t);
    const select = body => {
      const full = detailRows(body, accountId, at);
      const filtered = selectedDetail(full, new Set([awemeId]), identities, at);
      assert.doesNotMatch(JSON.stringify(filtered), /another_13|3871307|3871309/u);
      return budgetCoverage(full, filtered);
    };
    const body = inventory();
    assert.equal(select(body), 'incomplete');
    body.marketing[1].enabled = false;
    assert.equal(select(body), 'confirmed');
    body.marketing[1].parentEnabled = false;
    assert.equal(select(body), 'unknown');
    body.marketing[0].parentEnabled = false;
    body.marketing[2].parentEnabled = false;
    body.marketing[1].enabled = null;
    assert.equal(select(body), 'unknown');
    assert.throws(() => costRows([{accountId, spendFen: 10, company: foreign}], accountIds));
    assert.throws(() => detailRows({...body, company: foreign}, accountId, at));
    assert.throws(() => record('detail', {...inventory(), accountId: '999'}, at + 1));
    assert.equal(account.budgetCoverage, 'confirmed');
  });

  test(company + ' 户日报与分版消耗沿用当日峰值，不额外释放额度，同刻矛盾仍拒绝', t => {
    const {record, assess, account} = fixture(t);
    record('cost', 10_300, at + 1);
    assert.equal(assess().allowed, true);
    record('cost', 10_299, at + 1);
    assert.equal(assess().allowed, false);
    for (const n of [2, 3]) {
      record('cost', 10_299, at + n);
      assert.equal(account.costFen, 10_300);
      assert.equal(assess().allowed, true);
      assert.equal(assess().remainingFen, 20);
    }
    record('cost', 10_300, at + 4);
    assert.equal(assess().allowed, true);
    const body = inventory();
    body.marketing[2].spendFen--;
    for (const n of [5, 6]) {
      record('detail', body, at + n);
      assert.equal(account.detail.marketing[2].spendFen, 300);
      assert.equal(account.budgetCoverage, 'confirmed');
      assert.equal(assess().allowed, true);
      assert.equal(assess().remainingFen, 20);
    }
    record('detail', inventory(), at + 7);
    assert.equal(assess().allowed, true);
    record('cost', 10_301, at + 8);
    assert.equal(assess().remainingFen, 19);
  });

  test(company + ' 两个 SQLite 连接对账，未提交预备不可见，在途预算与提前更新的明细只记一次', async t => {
    const {db, reader, ledger, projection, record, assess, usage, plan, account} = fixture(t, true);
    const requestId = '3871313', leaseId = '3871314';
    const operation = {...plan(budget), leaseId};
    const reserve = () => ledger.reserve(requestId, 'operator', ledger.owner, operation, at, at + 60_000);
    const available = projection();
    assert.throws(() => transaction(db, () => {
      reserve();
      assert.deepEqual(projection(), available);
      throw new Error('撤回预备');
    }), /撤回预备/u);
    assert.deepEqual(projection(), available);
    readTransaction(reader, () => {
      assert.deepEqual(projection(), available);
      reserve();
      assert.deepEqual(projection(), available);
    });
    assert.equal(projection().usedBudgetIncreases, 1);
    assert.equal(usage({leaseId}).usedBudgetIncreases, 0);
    assert.equal(usage({leaseId: '3871399', principal: 'operator'}).usedBudgetIncreases, 1);
    assert.equal(assess().remainingFen, 5);
    assert.ok(ledger.claim(requestId, ledger.owner, at));
    assert.ok(ledger.send(requestId, ledger.owner, 0, at, at + 5000));
    assert.equal(usage({leaseId}).usedBudgetIncreases, 1);
    const next = inventory();
    next.standard[0].budgetFen = budget.budgetFen;
    record('detail', {...next, settingsAt: at + 1}, at + 1);
    assert.equal(assess().roomRiskFen, 19_015);
    const proof = {observedAt: at + 1, value: readEvidence(account.detail, operation.identity)};
    ledger.observe(requestId, 1, proof);
    assert.ok(await verifyObservation(ledger.get(requestId), proof, null, t.signal));
    assert.ok(ledger.settle(requestId, 1, 'verified', proof));
    assert.equal(ledger.settle(requestId, 1, 'verified', proof), false);
    assert.equal(assess().accountRiskFen, 22_315);
    assert.equal(projection().receipts.room.budgetFen, 15);
    assert.doesNotMatch(JSON.stringify(projection()), /operator|3871313|3871314|another_13|3871304/u);
  });

  test(company + ' 提价在途及核实后同户累计不释放，跨企业同号回执不能复用', async t => {
    const {reader, ledger, assess, account, record, plan, projection} = fixture(t, true);
    const requestId = '3871315', operation = {...plan(bid), leaseId: '3871316'};
    ledger.reserve(requestId, 'operator', ledger.owner, operation, at, at + 60_000);
    assert.equal(projection().receipts.accounts[accountId].bidFen, 20);
    assert.equal(assess().allowed, false);
    assert.ok(ledger.claim(requestId, ledger.owner, at));
    assert.ok(ledger.send(requestId, ledger.owner, 0, at, at + 5000));
    assert.ok(ledger.revoke(at, 'operator', requestId));
    assert.equal(projection().receipts.room.bidFen, 20);
    const body = inventory();
    body.standard[0].bidFen = bid.bidFen;
    record('detail', {...body, settingsAt: at + 1}, at + 1);
    const proof = {observedAt: at + 1, value: readEvidence(account.detail, operation.identity)};
    ledger.observe(requestId, 1, proof);
    assert.ok(await verifyObservation(ledger.get(requestId), proof, null, t.signal));
    assert.ok(ledger.settle(requestId, 1, 'verified', proof));
    const current = assess({target: {...bid, bidFen: 1040}, before: proof.value});
    assert.equal(current.accountIncreaseFen, 20);
    assert.equal(current.remainingFen, 19);
    assert.equal(current.allowed, false);
    const alternate = await import('../' + foreign + '/src/' + foreign + '/growth-risk.mjs');
    assert.equal(alternate.growthUsage(reader, {...scope, at: at + 1}).receipts, null);
  });
}
