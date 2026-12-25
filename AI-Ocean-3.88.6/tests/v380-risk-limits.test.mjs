import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const at = Date.parse('2026-12-20T09:15:00+08:00');
const startedAt = at - 900_000, roomId = '81300', awemeId = 'sample_room';
const accountIds = ['81301', '81302'], [first, second] = accountIds;
const growth = {mode: 'continuous', maxRoomSpendFen: 11_700, maxAccountRiskFen: 19_800,
  maxIncreaseFen: 900, maxRoomIncreaseFen: 1500, maxAccountIncreaseFen: 1200,
  allowBid: true, allowRate: true, allowEnable: true, expiresAt: at + 60_000};
const target = (accountId, change) => ({roomId, accountId, edition: 'standard', id: accountId === first ? '81401' : '81402', ...change});
const budget = target(first, {budgetFen: 10_500});

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {growthRisk, growthRiskEvaluator, growthUsage} = await load('growth-risk');
  const {operationPlan} = await load('operations-evidence');
  const {initializeLeases} = await load('operations-leases');
  const {createCreationStore} = await load('creation-center-store');
  const {operationsStore} = await load('operations-receipts');
  const {initializeReceiptState} = await load('receipt-state');
  const {detailRows} = await load('center-reports');
  const {managedAmounts} = await load('managed-amounts');

  function fixture(t, scope) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = operationsStore(db);
    initializeReceiptState(db);
    const session = scope === 'room' ? [5000, 5000] : [3000, 2000];
    const spendByAccount = accountIds.map((accountId, i) => ({accountId, at, fen: session[i]}));
    const room = {roomId, anchorId: '81303', awemeId, accountIds, status: 'LIVING', startedAt, observedAt: at,
      endedAt: null, spendByAccount, partial: false, sessionSpendFen: 5000};
    if (company === 'orgbravo') {
      Object.assign(room, {spendCoverage: 'confirmed', orderCount: 6, ordersAt: at,
        costBasis: {firstAt: at - 1000, through: at - 1000, orderCount: 5, spendFen: 4200, unmatchedSpendFen: 800}});
    } else {
      room.adEligible = true;
      room.adSamples = spendByAccount.map(row => ({...row, paid: 3}));
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: scope, ordersEnabled: false}, at);
      room.adAttribution = room.orderAnalysis.adAttribution;
      delete room.adSamples;
    }
    const accounts = accountIds.map((accountId, i) => {
      const {id} = target(accountId, {});
      const ad = {id, projectId: id, awemeId, enabled: true, spendFen: i ? 4000 : 8000, shows: 100, clicks: 10, paid: 3,
        budgetFen: i ? 6000 : 10000, budgetMode: 'BUDGET_MODE_DAY', bidFen: 1000, bidField: 'cpa_bid'};
      const standard = [ad, {...ad, id: '81502', projectId: '81502', enabled: false, budgetFen: 5000, spendFen: 4300}];
      const marketing = i ? [] : [{...ad, id: '81503', projectId: '81603', parentEnabled: true, spendFen: 3000, budgetFen: 5000}];
      const tasks = i ? [] : [{...ad, id: '81504', status: 'ADJUSTING', reasons: ['ENABLE'], budgetMode: 'BUDGET_MODE_SET',
        budgetFen: 10_000, spendFen: 2000, settingType: 'RATIO', rate: 20, cpaRateOnly: true, cpaBidRate: 20,
        deepBidRate: null, bidField: null, bidFen: 1200}];
      const detail = detailRows({partial: false, standard, marketing, tasks, materials: []}, accountId, at);
      return {accountId, awemes: [{awemeId}], costFen: i ? 8300 : 15300, costAt: at,
        stale: false, detailAt: at, detail, detailPartial: false, detailOmitted: false, budgetCoverage: 'confirmed'};
    });
    const view = {company, version: '2.0', asOf: at, controlAccountIds: accountIds, accounts, rooms: [room],
      health: {directoryReady: true, directoryAt: at, ordersEnabled: company === 'orgbravo'}};
    const usage = changes => growthUsage(db, {roomId, startedAt, accountIds, awemeId, at, principal: null, leaseId: null, ...changes});
    const assess = changes => growthRisk({view, room, growth,
      receipts: usage().receipts, target: budget, before: {budgetFen: 10000}, at, ...changes});
    function reserve(id, item, time, fields) {
      const plan = {...operationPlan(view, item, fields.source ?? 'managed', at), leaseId: id, ...fields};
      store.reserve(id, 'operator', store.owner, plan, time, time + 90_000);
    }
    function send(id, time) {
      assert.ok(store.claim(id, store.owner, time));
      assert.ok(store.send(id, store.owner, 0, time, time + 5000));
    }
    function verify(id, time) {
      const {before, target} = JSON.parse(store.get(id).plan);
      const field = ['budgetFen','bidFen','rate','enabled'].find(name => Object.hasOwn(target, name));
      const value = {...before, [field]: target[field]};
      if (field === 'rate') value.bidFen = before.parentBidFen * (100 + target.rate) / 100;
      assert.ok(store.settle(id, 1, 'verified', {observedAt: time, value}));
    }
    return {view, room, accounts, assess, usage, store, db, reserve, send, verify};
  }

  test(company + ' 最新全场消耗与剩余预算只计一次，户风险含关闭前花费，单分边界生效', t => {
    const {assess, accounts} = fixture(t, 'account');
    assert.deepEqual(assess(), {allowed: true, reason: null, roomSpendFen: 5000, roomRiskFen: 11_000,
      accountRiskFen: 19_300, remainingFen: 500, roomIncreaseFen: 0, accountIncreaseFen: 0, increaseFen: 500});
    assert.equal(assess({target: {...budget, budgetFen: 10501}}).allowed, false);
    assert.equal(assess({accountRoomRemainingFen: 4500}).allowed, true);
    assert.equal(assess({accountRoomRemainingFen: 4499}).remainingFen, 499);
    assert.equal(assess({accountRoomRemainingFen: -1}).allowed, false);
    assert.equal(assess({growth: {...growth, maxAccountRiskFen: 20000, maxRoomSpendFen: 11_499}}).remainingFen, 499);
    accounts[0].costFen = 13_000;
    assert.equal(assess().accountRiskFen, 19_300);
    accounts[0].costFen = 15_301;
    assert.equal(assess().remainingFen, 499);
    accounts[1].costFen = 18_000;
    assert.equal(assess().allowed, false);
  });

  test(company + ' 模板创建未核实前阻止放量，回读确认关闭后只保留模板自身的额度占用', t => {
    const {db, usage, assess, accounts} = fixture(t, 'account');
    initializeLeases(db);
    let current = at - 300_000;
    const store = createCreationStore(db, () => current);
    const scope = {accountId: first, roomId, edition: 'standard'};
    const requestId = '83102', projectId = '83103';
    const plan = {source: 'managed', target: scope, identity: {...scope, startedAt, awemeId, company, anchorId: '81303'},
      grantId: '83101', layers: ['project'], original: [], template: {templateId: '83104', awemeId,
        fingerprint: '1'.repeat(64), budgetFen: 5000, bidFen: 1000}};
    const row = store.reserve('operator', requestId, plan, current + 60_000);
    assert.equal(usage({at: current}).receipts, null);
    const left = {roomRemaining: 10_000, accountRemaining: 10_000};
    assert.ok(store.permit(row, plan, {requestId, layer: 'project', parentId: null}, () => store.remaining(scope, left, requestId)));
    assert.equal(assess().allowed, false);
    current += 5000;
    store.finish(requestId, plan, {state: 'verified', projectId, promotionId: null, enabled: false,
      layers: [{layer: 'project', id: projectId, createStatus: 'received', enabled: false,
        budgetFen: plan.template.budgetFen, verifiedAt: current}]}, false, false);
    assert.equal(store.ticket(requestId).state, 'verified');
    current = at - 120_000;
    assert.equal(store.remaining(scope, left), 5000);
    assert.equal(usage().usedBudgetIncreases, 0);
    assert.equal(assess().allowed, true);
    const {standard} = accounts[0].detail;
    standard.push({...standard[0], id: projectId, projectId, enabled: true, budgetFen: 5000, spendFen: 0});
    assert.equal(assess().allowed, false);
    standard.pop();
    const retry = {...plan, grantId: '83108'};
    const failed = store.reserve('operator', '83109', retry, current + 60_000);
    assert.ok(store.permit(failed, retry, {requestId: '83109', layer: 'project', parentId: null},
      () => store.remaining(scope, left, '83109')));
    store.finish('83109', retry, {state: 'failed', projectId: null, promotionId: null, enabled: null,
      layers: [{layer: 'project', id: null, enabled: null, createStatus: 'failed', budgetFen: null, verifiedAt: null}]}, false, false);
    assert.equal(store.ticket('83109').state, 'failed');
    assert.equal(assess().allowed, true);
    assert.throws(() => store.remaining(scope, left), /120 秒/u);
    current = at;
    const old = {...plan, grantId: '83105', template: {...plan.template, fingerprint: null}};
    const legacy = store.reserve('operator', '83106', old, at + 60_000);
    assert.ok(store.permit(legacy, old, {requestId: '83106', layer: 'project', parentId: null},
      () => store.remaining(scope, left, '83106')));
    store.finish('83106', old, {state: 'verified', projectId: '83107', promotionId: null, enabled: false,
      layers: [{layer: 'project', id: '83107', createStatus: 'received', enabled: false,
        budgetFen: old.template.budgetFen, verifiedAt: at}]}, false, false);
    assert.equal(usage().receipts, null);
  });

  test(company + ' 旧快照、缺户、活跃对象无限预算或归属冲突不得放量', t => {
    const {view, room, accounts, assess, usage} = fixture(t, 'account');
    assert.equal(assess({receipts: null}).allowed, false);
    assert.equal(assess({receipts: {...usage().receipts, startedAt: startedAt - 1}}).allowed, false);
    assert.equal(assess({growth: {...growth, expiresAt: at}}).allowed, false);
    assert.equal(assess({growth: {...growth, plannedEndAt: at}}).allowed, false);
    assert.equal(assess({view: {...view, accounts: accounts.slice(0, 1)}}).allowed, false);
    const second = accounts[1];
    for (const coverage of [undefined, 'unknown', 'incomplete']) {
      second.budgetCoverage = coverage;
      assert.equal(assess().allowed, false);
    }
    second.budgetCoverage = 'confirmed';
    second.detailAt = at - 120000;
    assert.equal(assess().allowed, false);
    second.detailAt = at;
    const ad = second.detail.standard[0];
    ad.budgetMode = 'BUDGET_MODE_INFINITE';
    assert.equal(assess().allowed, false);
    ad.enabled = false;
    assert.equal(assess().allowed, true);
    if (company === 'orgbravo') {
      room.spendCoverage = 'unknown';
      assert.equal(assess().allowed, false);
      delete room.spendCoverage;
      assert.equal(assess().allowed, false);
      room.spendCoverage = 'confirmed';
    }
    accounts[0].detail.tasks[0].projectId = '9999';
    assert.equal(assess().allowed, false);
  });

  test(company + ' 启用按本对象剩余预算计入增量，出价和调幅共用另一科目', t => {
    const {view, assess, reserve, send, verify, usage} = fixture(t, 'account');
    const enable = target(second, {enabled: true, id: '81502'});
    const before = operationPlan(view, enable, 'managed', at).before;
    const start = assess({target: enable, before});
    assert.equal(start.allowed, true);
    assert.equal(start.increaseFen, 700);
    assert.equal(assess({target: enable, before, growth: {...growth, allowEnable: false}}).allowed, false);
    reserve('301', enable, at - 1000, {growthIncreaseFen: start.increaseFen});
    send('301', at - 1000);
    assert.equal(assess().roomRiskFen, 11700);
    assert.equal(assess().remainingFen, 0);
    assert.equal(assess().roomIncreaseFen, 700);
    assert.equal(usage().usedBudgetIncreases, 0);
    verify('301', at - 950);
    assert.throws(() => reserve('302', target(first, {bidFen: 1070}), at - 800, {}), /关联的溢价任务/u);
    for (const [id, item] of [['302', target(first, {edition: 'marketing', id: '81503', bidFen: 1070})],
      ['303', target(first, {edition: 'task', id: '81504', rate: 25})]]) {
      reserve(id, item, at - 800, {});
      send(id, at - 800);
      verify(id, at - 790);
    }
    const adjustment = target(first, {edition: 'task', id: '81504', rate: 24});
    const result = assess({target: adjustment, before: operationPlan(view, adjustment, 'managed', at).before});
    assert.equal(result.increaseFen, 40);
    assert.equal(result.roomIncreaseFen, 120);
    assert.equal(result.accountIncreaseFen, 120);
    assert.equal(assess().roomIncreaseFen, 700);
    assert.equal(assess().accountIncreaseFen, 0);
    assert.equal(usage().usedBudgetIncreases, 0);
  });

  test(company + ' 试投只扣开启时尚可花费的预算，缺少可信金额的旧启用保守拦截', t => {
    const {usage, reserve, send, verify, assess} = fixture(t, 'account');
    const enable = target(second, {enabled: true, id: '81502'});
    reserve('321', enable, at - 1200, {source: 'trial', guard: {budgetFen: 5000}, growthIncreaseFen: 700});
    assert.equal(usage({principal: 'operator'}).receipts.room.budgetFen, 700);
    send('321', at - 1200);
    verify('321', at - 1100);
    assert.equal(assess().roomIncreaseFen, 700);
    assert.equal(usage().usedBudgetIncreases, 0);
    reserve('322', enable, at - 1000, {});
    send('322', at - 1000);
    assert.equal(usage().receipts, null);
    assert.equal(assess().allowed, false);
  });

  test(company + ' 预备占用、当前租约排除、已发未决与后续明细去重，投影不暴露原回执', t => {
    const {view, accounts, assess, reserve, send, verify, usage, db, store} = fixture(t, 'account');
    const item = target(second, {budgetFen: 6400});
    reserve('504', item, at - 100, {});
    const projected = managedAmounts(db, {actions: ['enable', 'disable']}, null).project(view, 'reader');
    const held = projected.rooms[roomId].growthUsage;
    assert.deepEqual(held, usage());
    assert.doesNotMatch(JSON.stringify(held), /operator|requestId|leaseId|81402|deviceId|plan|before/u);
    assert.equal(held.usedBudgetIncreases, 1);
    assert.equal(assess({receipts: held.receipts}).remainingFen, 300);
    assert.equal(usage({leaseId: '504'}).usedBudgetIncreases, 0);
    for (const patch of [{roomId: '999'}, {startedAt: startedAt - 1}, {awemeId: 'separate'}]) {
      const foreign = usage({principal: 'operator', ...patch}).receipts.accounts[second];
      assert.equal(foreign.budgetFen, 400);
      assert.equal(foreign.unconfirmed, true);
      assert.deepEqual(foreign.commitments, []);
      assert.doesNotMatch(JSON.stringify(foreign), /6400|81402|operator/u);
    }
    assert.equal(usage({at: at + 90_000}).usedBudgetIncreases, 0);
    send('504', at - 100);
    store.revoke(at, 'operator', '504');
    assert.equal(usage({leaseId: '504'}).usedBudgetIncreases, 1);
    assert.equal(assess().roomRiskFen, 11_400);
    accounts[1].detail.standard[0].budgetFen = 6400;
    assert.equal(assess().roomRiskFen, 11_400);
    verify('504', at - 20);
    assert.equal(assess().roomRiskFen, 11_400);
    accounts[1].detail.standard[0].budgetFen = 6000;
    accounts[1].detailAt = at - 50;
    assert.equal(assess().roomRiskFen, 11_400);
    accounts[1].detailAt = at;
    assert.equal(assess().roomRiskFen, 11_000);
    assert.equal(assess().roomIncreaseFen, 400);
  });

  test(company + ' 同户其他主播只占账户风险，未核实其他房间在途明细时不放量', t => {
    const {assess, accounts, reserve, send, usage} = fixture(t, 'account');
    const detail = accounts[0].detail;
    detail.standard.push({...detail.standard[0], id: '87878', projectId: '87878', awemeId: 'other_host', spendFen: 0, budgetFen: 200});
    assert.equal(assess().roomRiskFen, 11_000);
    assert.equal(assess().accountRiskFen, 19_500);
    assert.equal(assess().remainingFen, 300);
    reserve('601', target(second, {budgetFen: 6200}), at - 1, {});
    send('601', at - 1);
    const receipts = usage({awemeId: 'other_host'}).receipts;
    assert.equal(assess({receipts}).allowed, false);
  });

  test(company + ' 同户未决跨日换场仍占额度，确认后按原发送日和全场累计归集', t => {
    const {reserve, send, verify, usage} = fixture(t, 'account');
    const tomorrow = at + 86_400_000;
    const other = {at: tomorrow, roomId: '901', startedAt: tomorrow - 1000};
    reserve('701', budget, at, {});
    send('701', at);
    assert.equal(usage(other).receipts.accounts[first].budgetFen, 500);
    verify('701', at + 1);
    assert.equal(usage(other).receipts.accounts[first].budgetFen, 0);
    assert.equal(usage({at: tomorrow}).receipts.accounts[first].budgetFen, 500);
    assert.equal(usage({at: tomorrow}).usedBudgetIncreases, 1);
    assert.equal(usage({...other, at, startedAt}).receipts.accounts[first].budgetFen, 500);
    assert.equal(usage({...other, at, startedAt}).receipts.room.budgetFen, 0);
  });

  test(company + ' 既有预备撤销可释放，已发送下调和人工调整不能重置增量', t => {
    const {reserve, send, verify, usage, store, assess} = fixture(t, 'account');
    reserve('801', budget, at - 5000, {});
    assert.ok(store.revoke(at - 4900, 'operator', '801'));
    assert.equal(usage().usedBudgetIncreases, 0);
    for (const [id, item, extra] of [['802', budget, {}], ['803', target(first, {budgetFen: 9500}), {}],
      ['804', target(first, {budgetFen: 10800}), {source: 'manual'}]]) {
      reserve(id, item, at - 4000, extra);
      send(id, at - 4000);
      verify(id, at - 3900);
    }
    assert.equal(usage().usedBudgetIncreases, 1);
    assert.equal(assess().roomIncreaseFen, 500);
    assert.equal(assess().accountIncreaseFen, 500);
    const result = assess({growth: {...growth, maxIncreaseFen: 750, maxRoomIncreaseFen: 830,
      maxAccountRiskFen: 20_000, maxAccountIncreaseFen: 920}});
    assert.equal(result.allowed, false);
    assert.equal(result.remainingFen, 330);
  });

  if (company === 'orgalpha') test('企业甲仅有整场归因时，不能把重复的全场消耗记入每户或相加', t => {
    const {view, room, accounts, usage} = fixture(t, 'room');
    accounts[1].detail.standard.pop();
    accounts[1].costFen = 4500;
    const evaluate = growthRiskEvaluator({view, room, at, receipts: usage().receipts, growth: {...growth, maxAccountRiskFen: 20000}});
    const result = evaluate({target: target(second, {budgetFen: 6400}), before: {budgetFen: 6000}});
    assert.equal(result.allowed, true);
    assert.equal(result.roomRiskFen, 11_000);
    assert.equal(result.roomSpendFen, 5000);
    assert.equal(result.accountRiskFen, 6500);
  });
}
