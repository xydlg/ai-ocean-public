import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {trialLimits} from '../tools/fund-policy.mjs';

const at = Date.parse('2026-12-24T11:00:00+08:00');
const roomId = '388601', anchorId = '388602', awemeId = 'funds_3886', accountId = '388603';
const scope = {roomId, anchorId, awemeId, startedAt: at - 1_800_000, accountIds: [accountId]};
const target = {roomId, accountId, id: '388604', edition: 'standard'};
const increments = {maxIncreaseFen: 20_000, maxRoomIncreaseFen: 60_000, maxAccountIncreaseFen: 40_000};
const versions = {policyVersion: 'aa'.repeat(32), settingsVersion: 'bb'.repeat(32)};
const rule = {...increments, maxIncreaseBps: 1000, maxValueFen: 200_000};
const policy = {...versions, actions: ['disable', 'budgetFen', 'bidFen'], managedLimits: {budgetFen: rule, bidFen: rule},
  maxBudgetFen: 200_000, maxBidFen: 3000};
const growth = {...versions, ...increments, mode: 'continuous', autonomous: true, allowBid: true,
  allowRate: false, allowEnable: false, plannedEndAt: at + 600_000, expiresAt: at + 600_000,
  maxRoomSpendFen: 100_000, maxAccountRiskFen: 100_000};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {updateAccount} = await load('center');
  const {createCenterStore} = await load('center-store');
  const {detailRows, budgetCoverage} = await load('center-reports');
  const {bindGrowth} = await load('growth-authorization');
  const {growthUsage, growthRisk, roomExposure} = await load('growth-risk');
  const {managedAmounts} = await load('managed-amounts');
  const {operationPlan, readEvidence} = await load('operations-evidence');
  const {operationsStore, verifyObservation} = await load('operations-receipts');
  const {roomPlan} = await load('room-plan');
  const {strategyHistory} = await load('strategy-windows');
  const ordersEnabled = company === 'orgbravo';

  function setup(t, edition, budgetFen, settings, samples, scenario) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const ledger = operationsStore(db);
    const amounts = managedAmounts(db, settings, null);
    let history = [], view;
    for (const i of [0, 1, 2]) {
      const time = at - (2 - i) * 300_000, paid = 60 + i * 3;
      const [spendFen, shows] = samples?.[i] ?? [budgetFen - 5000 + i * 1500, 1000 + i * 100];
      const report = {accountId, at: time, fen: spendFen};
      const room = {...scope, observedAt: time, status: 'LIVING', endedAt: null, partial: false,
        spendByAccount: [report], sessionSpendFen: spendFen};
      if (ordersEnabled) Object.assign(room, {spendCoverage: 'confirmed', spendScope: 'selectedAccounts',
        orderScope: 'anchorRoom', ordersAt: time, orderCount: paid,
        costBasis: {through: time, firstAt: time, spendFen, orderCount: paid, unmatchedSpendFen: 0}});
      else {
        room.adEligible = true;
        room.orderAnalysis = resolveOrderAnalysis({...room, adSamples: [{...report, paid}]},
          {mode: 'ad', adScope: 'account', ordersEnabled}, time);
      }
      const ad = {id: target.id, projectId: target.id, enabled: true, awemeId, budgetFen,
        budgetMode: 'BUDGET_MODE_DAY', bidField: 'cpa_bid', bidFen: scenario?.bidFen ?? 1500, spendFen, paid, shows, clicks: 200};
      const rows = {standard: [], marketing: [], tasks: [], materials: [], partial: false};
      if (edition === 'standard') rows.standard.push(ad);
      else rows.marketing.push({...ad, projectId: '388605', parentEnabled: true, pricing: 'PRICING_OCPM'});
      const detail = detailRows(rows, accountId, time);
      const account = {accountId, awemes: [{awemeId}], costAt: time, costFen: spendFen, budgetCoverage: budgetCoverage(detail, detail),
        detail, detailAt: time, stale: false, detailPartial: false, detailOmitted: false};
      view = {company, version: '2.0', rooms: [room], accounts: [account], asOf: time, controlAccountIds: scope.accountIds,
        health: {directoryReady: true, directoryAt: time, ordersEnabled, safetyEnabled: true}};
      history = strategyHistory({view, room, history, at: time, autonomous: true});
    }
    const [account] = view.accounts, [room] = view.rooms, {detail} = account;
    const [ad] = detail[edition];
    const receipts = () => growthUsage(db, {...scope, at: view.asOf}).receipts;
    const check = (terms, change, extra) => growthRisk({view, room, growth: terms, receipts: receipts(), at: view.asOf,
      target: {...target, edition, ...change}, before: ad, ...extra});
    function plan(terms) {
      const grant = {roomId, accountIds: scope.accountIds, model: 'local',
        targetCostFen: scenario?.targetCostFen ?? 2000, targetOrders: 100, growth: terms};
      view.health.managedPolicy = amounts.project(view, 'reader');
      return JSON.parse(roomPlan(view, grant, at, [], history).input);
    }
    function reserve(requestId, change, source) {
      const operation = operationPlan(view, {...target, ...change}, source, at);
      ledger.reserve(requestId, 'desk', ledger.owner, operation, at, at + 60_000);
      assert.ok(ledger.claim(requestId, ledger.owner, at));
      assert.ok(ledger.send(requestId, ledger.owner, 0, at, at + 10_000));
      return operation;
    }
    return {db, view, room, account, detail, ad, check, plan, reserve, receipts, ledger};
  }

  test(company + ' 同户停投广告之间调账时不叠加各自峰值，日报更高时保留整户已用金额', t => {
    const {db, account, ad, check} = setup(t, 'standard', 50_000, policy);
    const store = createCenterStore(db), day = '2026-12-24';
    const other = 'peer_3886';
    store.directory([{accountId, name: null}], at - 1000);
    const [source] = store.accounts();
    source.liveAwemes = source.selectedAwemes = new Set([awemeId, other]);
    account.awemes.push({awemeId: other});
    updateAccount(store, source, 'awemes', account.awemes, at - 1000, day);
    const stopped = (id, spendFen) => ({...ad, id, projectId: id, awemeId: other, enabled: false, spendFen});
    function collect(time, first, second, costFen) {
      updateAccount(store, source, 'cost', costFen, time, day);
      updateAccount(store, source, 'detail', {partial: false, settingsAt: time, materialsAt: time, issues: [],
        standard: [ad, stopped('388615', first), stopped('388616', second)], marketing: [], tasks: [], materials: []}, time, day);
      store.save(source, 0);
      Object.assign(account, {detail: store.detail(accountId), detailAt: time, metricsAt: time, costAt: time,
        costFen: source.data.cost.value, budgetCoverage: source.data.detail.budgetCoverage});
    }
    collect(at - 1000, 20_000, 0, 68_000);
    collect(at - 500, 0, 20_000, 68_000);
    const [, original, next] = account.detail.standard;
    assert.deepEqual([original.spendFen, original.deductibleSpendFen, next.spendFen], [20_000, 0, 20_000]);
    const terms = {...growth, maxAccountRiskFen: 70_010};
    const bid = {bidFen: 1510};
    assert.partialDeepStrictEqual(check(terms, bid), {allowed: true, roomRiskFen: 50_000, accountRiskFen: 70_000, remainingFen: 10});
    assert.equal(check({...terms, maxAccountRiskFen: 70_009}, bid).allowed, false);
    collect(at - 500, 0, 20_000, 68_001);
    assert.equal(check(terms, bid).accountRiskFen, null);
    collect(at, 0, 20_000, 68_001);
    assert.partialDeepStrictEqual(check(terms, bid), {allowed: false, accountRiskFen: 70_001, remainingFen: 9});
  });

  test(company + ' 大额日预算仅授权提价，实际在投余额和风险上限逐分生效，金额待核后按原授权恢复', t => {
    const bid = {bidFen: {...rule, maxValueFen: 3000, maxIncreaseBps: 200}};
    const priceOnly = {...policy, actions: ['disable', 'bidFen'], maxBudgetFen: 0, managedLimits: bid,
      manualLimits: {}, fundAccountMode: 'listed', accountLimits: {[accountId]: bid}};
    for (const budgetFen of [5_000_000, 60_000_000]) {
      const {ad, plan} = setup(t, 'standard', budgetFen, priceOnly, [[10_000, 1000], [12_000, 1200], [13_500, 1300]]);
      const terms = {...growth, maxRoomSpendFen: budgetFen + 30, maxAccountRiskFen: budgetFen + 30, allowBudget: false};
      const increases = input => input.本轮候选.filter(item => item.to > item.from).map(({action, to}) => [action, to]);
      const before = plan(terms);
      assert.deepEqual(increases(before), [['bid', 1515], ['bid', 1530]]);
      assert.partialDeepStrictEqual(before.额度核实, {roomSpendFen: 13_500, roomRiskFen: budgetFen, accountRiskFen: budgetFen});
      for (const field of ['maxRoomSpendFen', 'maxAccountRiskFen']) {
        assert.deepEqual(increases(plan({...terms, [field]: budgetFen + 1})), [['bid', 1501]]);
        assert.deepEqual(increases(plan({...terms, [field]: budgetFen})), []);
      }
      ad.budgetFen = null;
      const waiting = plan(terms);
      assert.deepEqual(increases(waiting), []);
      assert.match(waiting.本场判断.reason, /预算金额/u);
      assert.ok(waiting.本轮候选.some(row => row.action === 'pause'));
      ad.budgetFen = budgetFen;
      assert.deepEqual(increases(plan(terms)), increases(before));
    }
  });

  function priceReview(t, budgetFen, bidFen, spendFen) {
    const {managed, manual} = trialLimits;
    const settings = {...policy, maxBidFen: 40_000, maxBudgetFen: 60_000_000, fundAccountMode: 'listed',
      manualLimits: manual, managedLimits: managed, accountLimits: {[accountId]: {bidFen: managed.bidFen}}};
    const samples = [[spendFen - 3500, 1000], [spendFen - 1500, 1200], [spendFen, 1300]];
    const {plan} = setup(t, 'standard', budgetFen, settings, samples, {bidFen, targetCostFen: 33_500});
    const terms = {...growth, allowBudget: false, maxIncreaseFen: 500, maxRoomIncreaseFen: 3000, maxAccountIncreaseFen: 3000};
    return limit => plan({...terms, maxRoomSpendFen: limit, maxAccountRiskFen: limit});
  }

  const increases = input => input.本轮候选.filter(item => item.to > item.from).map(({action, from, to}) => [action, from, to]);
  test(company + ' 智擎合成提价场景逐笔核对，目标金额不构成授权', t => {
    const changes = [
      [352, 357], [358, 363], [365, 370], [372, 377], [379, 384], [386, 391], [395, 400],
      [362, 366], [368, 379], [377, 389], [392, 405], [381, 399], [371, 401], [354, 388], [400, 407],
    ];
    const counts = {exact: 0, smaller: 0, capped: 0};
    for (const [from, to] of changes) {
      const review = priceReview(t, 120_000, from * 100, 13_500);
      const choices = increases(review(120_500));
      for (const [action, previous, next] of choices) {
        assert.equal(action, 'bid');
        assert.equal(previous, from * 100);
        assert.ok(next <= Math.min(40_000, previous + 500, from * 102));
      }
      if (from === 400) {
        assert.deepEqual(choices, []);
        counts.capped++;
      } else if (choices.some(([, , next]) => next === to * 100)) counts.exact++;
      else {
        assert.ok(choices.some(([, , next]) => next < to * 100));
        counts.smaller++;
      }
    }
    assert.deepEqual(counts, {exact: 7, smaller: 7, capped: 1});
  });

  const snapshots = [
    [3_000_000, 36_500, 6_000], [12_000_000, 37_000, 30_000],
    [40_000_000, 38_500, 220_000], [60_000_000, 40_000, 400_000],
  ];
  for (const [budgetFen, bidFen, spendFen] of snapshots) {
    test(company + ' 智擎合成快照 ' + budgetFen / 100 + ' 元，按假设的流量窗口和授权对照提价边界', t => {
      const review = priceReview(t, budgetFen, bidFen, spendFen);
      const short = review(1_005_000);
      assert.deepEqual(increases(short), []);
      assert.ok(short.本轮候选.some(item => item.action === 'pause'));
      const covered = review(budgetFen + 500);
      const atCap = bidFen === 40_000;
      assert.deepEqual(increases(covered), atCap ? [] : [['bid', bidFen, bidFen + 250], ['bid', bidFen, bidFen + 500]],
        covered.本场判断.reason);
      assert.equal(covered.允许放量, !atCap);
      if (!atCap) assert.partialDeepStrictEqual(covered.额度核实, {roomSpendFen: spendFen, roomRiskFen: budgetFen, accountRiskFen: budgetFen});
    });
  }

  test(company + ' 整场消耗、在投剩余、同户风险与单独账户限额分别解释到分', t => {
    const {check, plan} = setup(t, 'standard', 50_000, policy);
    const increase = {bidFen: 1510};
    assert.equal(check({...growth, maxRoomSpendFen: 50_010}, increase).allowed, true);
    for (const [terms, extra, match] of [
      [{maxRoomSpendFen: 48_009}, {}, /本场总额.*480\.00 元.*0\.09 元/u],
      [{maxRoomSpendFen: 50_009}, {}, /在投.*在途.*20\.00 元.*0\.09 元/u],
      [{maxAccountRiskFen: 50_009}, {}, /本户总风险.*500\.00 元.*0\.09 元/u],
      [{}, {accountRoomRemainingFen: 2009}, /本户本场.*0\.09 元/u],
      [{maxIncreaseFen: 9}, {}, /单次.*0\.09 元/u]
    ]) {
      const result = check({...growth, ...terms}, increase, extra);
      assert.equal(result.allowed, false);
      assert.match(result.reason, match);
    }
    const capped = plan({...growth, maxRoomSpendFen: 50_000});
    assert.equal(capped.允许放量, false);
    assert.match(capped.本场判断.reason, /在投.*在途.*20\.00 元/u);
    const roomLeft = plan({...growth, maxRoomSpendFen: 50_001});
    assert.equal(roomLeft.允许放量, true, roomLeft.本场判断.reason);
    assert.equal(roomLeft.额度核实.increaseFen, 1);
  });

  test(company + ' 只提价授权仍需核实全部关联预算，不得利用其他放量授权加预算', t => {
    const {check, ad, plan, view, room, receipts} = setup(t, 'standard', 50_000, policy);
    const terms = {...growth, allowBudget: false};
    const bound = bindGrowth(terms, {...scope, ...policy, at, leaseId: '388606', managedLimits: {bidFen: rule}});
    for (const grant of [terms, bound]) {
      assert.equal(check(grant, {bidFen: 1510}).allowed, true);
      assert.equal(check(grant, {budgetFen: 50_001}).allowed, false);
      assert.match(check(grant, {budgetFen: 50_001}).reason, /仅.*提价/u);
      assert.equal(check({...grant, maxRoomSpendFen: 50_009}, {bidFen: 1510}).allowed, false);
    }
    const {autonomous, ...legacy} = terms;
    assert.equal(check(legacy, {bidFen: 1510}).allowed, false);
    assert.equal(plan(terms).允许放量, false);
    assert.match(plan(terms).本场判断.reason, /仅.*提价/u);
    ad.budgetFen = null;
    assert.match(check(terms, {bidFen: 1510}).reason, /预算金额/u);
    assert.equal(roomExposure(view, room, receipts(), [], at, true), null);
    ad.budgetMode = 'BUDGET_MODE_INFINITE';
    assert.match(check(terms, {bidFen: 1510}).reason, /不限预算/u);
    assert.match(plan(terms).本场判断.reason, /不限预算/u);
  });

  test(company + ' 标准版单元单次不足 100 元时解释平台步长，拒绝不影响降险候选', t => {
    const {plan, check} = setup(t, 'marketing', 50_000, policy);
    const input = plan(growth);
    assert.equal(input.允许放量, false);
    assert.match(input.本场判断.reason, /标准版单元.*100 元/u);
    assert.ok(input.本轮候选.some(item => item.action === 'pause'));
    const tooSmall = check(growth, {budgetFen: 59_999});
    assert.equal(tooSmall.allowed, false);
    assert.match(tooSmall.reason, /标准版单元.*100 元/u);
    assert.equal(check(growth, {bidFen: 1501}).allowed, true);
  });

  test(company + ' 标准版单元达到 100 元步长才生成增量，整场或单户少一分均拦截', t => {
    const {plan} = setup(t, 'marketing', 100_000, policy);
    const terms = {...growth, maxRoomSpendFen: 110_000, maxAccountRiskFen: 110_000};
    const exact = plan(terms);
    assert.equal(exact.允许放量, true, exact.本场判断.reason);
    assert.deepEqual(exact.本轮候选.filter(item => item.to > item.from).map(item => item.to), [110_000]);
    assert.equal(exact.额度核实.increaseFen, 10_000);
    for (const field of ['maxRoomSpendFen', 'maxAccountRiskFen']) {
      const blocked = plan({...terms, [field]: 109_999});
      assert.equal(blocked.允许放量, false);
      assert.match(blocked.本场判断.reason, /99\.99 元.*标准版单元.*100 元/u);
    }
  });

  test(company + ' 按户仅授权出价时解释预算权限缺口，并保留暂停候选', t => {
    const listed = {...policy, manualLimits: {}, fundAccountMode: 'listed', accountLimits: {[accountId]: {bidFen: rule}}};
    const {plan} = setup(t, 'standard', 50_000, listed);
    const input = plan(growth);
    assert.equal(input.允许放量, false);
    assert.match(input.本场判断.reason, /广告户未获托管预算上调额度/u);
    assert.ok(input.本轮候选.some(item => item.action === 'pause'));
  });

  test(company + ' 上调在途按回执和现值取大，分别保留本户与全场累计额度', t => {
    const {ad, detail, reserve, check} = setup(t, 'standard', 50_000, policy);
    const id = '388613', sibling = {...ad, id, projectId: id, spendFen: 2000, budgetFen: 20_000};
    detail.standard.push(sibling);
    reserve('388614', {id, budgetFen: 21_000}, 'managed');
    for (const [key, match] of [['maxRoomIncreaseFen', /本场累计上调余额/u], ['maxAccountIncreaseFen', /本户累计上调余额/u]]) {
      const terms = {...growth, maxIncreaseFen: 100, [key]: 1009};
      for (const [current, expected] of [[20_000, 69_000], [21_000, 69_000], [22_000, 70_000]]) {
        sibling.budgetFen = current;
        const result = check(terms, {budgetFen: 50_010});
        assert.equal(result.allowed, false);
        assert.equal(result.roomRiskFen, expected);
        assert.equal(result.remainingFen, 9);
        assert.match(result.reason, match);
        assert.equal(check(terms, {budgetFen: 50_009}).allowed, true);
      }
    }
  });

  test(company + ' 启用在途以确认时和当前预算较大值计一次，归属变化或对应广告消失禁止放量', async t => {
    const {ad, detail, check, reserve, ledger, account, view, room} = setup(t, 'standard', 50_000, policy);
    const id = '388607', requestId = '388608';
    const opening = {...ad, id, projectId: id, enabled: false, spendFen: 2000, budgetFen: 20_000};
    detail.standard.push(opening);
    const operation = reserve(requestId, {id, enabled: true}, 'manual');
    const assess = () => check(growth, {bidFen: 1510});
    for (const [enabled, budgetFen, expected] of [[false, 10_000, 68_000], [true, 20_000, 68_000], [true, 22_000, 70_000]]) {
      Object.assign(opening, {enabled, budgetFen});
      assert.equal(assess().roomRiskFen, expected);
    }
    opening.awemeId = 'elsewhere';
    assert.equal(assess().allowed, false);
    detail.standard.pop();
    assert.equal(assess().allowed, false);
    detail.standard.push(Object.assign(opening, {awemeId, budgetFen: 20_000}));
    const proof = {observedAt: at + 1, value: readEvidence(detail, operation.identity)};
    ledger.observe(requestId, 1, proof);
    assert.ok(await verifyObservation(ledger.get(requestId), proof, null, t.signal));
    assert.ok(ledger.settle(requestId, 1, 'verified', proof));
    opening.budgetFen = 10_000;
    view.asOf = account.detailAt = at + 2;
    assert.equal(assess().roomRiskFen, 108_000);
    const [report] = room.spendByAccount;
    room.observedAt = account.costAt = report.at = view.asOf;
    if (ordersEnabled) room.ordersAt = room.costBasis.firstAt = room.costBasis.through = view.asOf;
    else room.orderAnalysis = resolveOrderAnalysis({...room, adSamples: [{...report, paid: ad.paid}]},
      {mode: 'ad', adScope: 'account', ordersEnabled}, view.asOf);
    assert.equal(assess().roomRiskFen, 58_000);
  });

  test(company + ' 在途定向任务及同户多个子任务合并到原父项目，父项消失不得释放', t => {
    const {ad, detail, check, reserve} = setup(t, 'standard', 50_000, policy);
    const id = '388609';
    const parent = {...ad, id, projectId: id, spendFen: 2000, budgetFen: 20_000};
    detail.standard.push(parent);
    for (const taskId of ['388610', '388611']) detail.tasks.push({...parent, id: taskId, status: 'ADJUSTING',
      reasons: ['ENABLE'], settingType: 'ABSOLUTE', cpaRateOnly: false, rate: null, cpaBidRate: null, deepBidRate: null,
      budgetMode: 'BUDGET_MODE_SET', budgetFen: 15_000, spendFen: 1000});
    reserve('388612', {id: '388610', edition: 'task', budgetFen: 15_500}, 'manual');
    const assess = () => check(growth, {budgetFen: 50_001});
    assert.equal(assess().roomRiskFen, 68_000);
    parent.budgetFen = 17_000;
    assert.equal(assess().roomRiskFen, 68_000);
    parent.enabled = false;
    assert.equal(assess().roomRiskFen, 68_000);
    detail.tasks.length = 0;
    detail.standard.pop();
    assert.equal(assess().allowed, false);
  });
}
