import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {historicalGateway} from './control-history.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, now = Date.parse('2026-12-18T11:00:00+08:00');
const roomId = '38001', accountId = '38002', anchorId = '38003', awemeId = 'signals_380';
const projectId = '38004', taskId = '38005', other = '38006';
const goal = {targetCostFen: 1000, targetOrders: 20};
const growth = {mode: 'first', expiresAt: now + 30 * minute, maxRoomSpendFen: 15_000, maxAccountRiskFen: 40_000,
  maxIncreaseFen: 1000, maxRoomIncreaseFen: 4000, maxAccountIncreaseFen: 2000, allowEnable: false, allowBid: false,
  allowRate: false, policyVersion: 'a'.repeat(64), settingsVersion: 'b'.repeat(64)};
const day = 'BUDGET_MODE_DAY';
const project = {roomId, accountId, id: projectId, edition: 'standard'};

for (const company of ['orgbravo', 'orgalpha']) {
  const gateway = await historicalGateway(company);
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {strategySignals, validGrowthObservation} = await load('strategy-signals');
  const {strategyHistory, strategyWindows, strategyObject, strategyEligible} = await load('strategy-windows');
  const {managedObject, matches, operationPlan, readEvidence} = await load('operations-evidence');
  const {inspectManaged} = await load('managed-policy');
  const {operationsStore, verifyObservation} = await load('operations-receipts');
  const {createOperationObservations} = await load('operations-observation');
  const {bindGrowth} = await load('growth-authorization');
  const ordersEnabled = company === 'orgbravo';

  function snapshot({at, spendFen, count, daily, shows}, {accountIds, budgetFen, task, extra}) {
    const spendByAccount = accountIds.map((id, index) => ({accountId: id, fen: ordersEnabled && index ? 0 : spendFen, at}));
    const room = {roomId, accountIds, anchorId, awemeId, startedAt: now - 30 * minute, status: 'LIVING', endedAt: null,
      partial: false, observedAt: at, spendByAccount};
    if (ordersEnabled) {
      Object.assign(room, {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed', orderCount: count, ordersAt: at, sessionSpendFen: spendFen,
        costBasis: {firstAt: at, through: at, orderCount: count, spendFen, unmatchedSpendFen: 0}});
    } else {
      room.adEligible = true;
      room.adSamples = spendByAccount.map(row => ({...row, paid: count}));
      const analysis = resolveOrderAnalysis(room, {mode: 'ad', ordersEnabled, adScope: 'room'}, at);
      room.adAttribution = analysis.adAttribution;
      room.orderAnalysis = structuredClone(analysis);
      delete room.adSamples;
    }
    const ad = {id: projectId, projectId, awemeId, enabled: true, budgetMode: day, budgetFen, bidField: 'cpa_bid',
      bidFen: 2000, paid: 35, clicks: 50, shows, spendFen: daily};
    const tasks = task ? [{...ad, id: taskId, budgetMode: 'BUDGET_MODE_SET', budgetFen: 23_000, bidField: null,
      rate: 10, bidFen: 2200, cpaBidRate: 10, cpaRateOnly: true, settingType: 'RATIO', deepBidRate: null,
      status: 'ADJUSTING', reasons: ['ENABLE']}] : [];
    const accounts = accountIds.map(id => ({accountId: id, awemes: [{awemeId}], costFen: daily, costAt: at, detailAt: at,
      stale: false, budgetCoverage: 'confirmed', detailPartial: false, detailOmitted: false,
      detail: {partial: false, standard: id === accountId ? [ad] : [],
        marketing: [{...ad, projectId: '38007', id: '38008', parentEnabled: true, enabled: !!extra, spendFen: 0}],
        tasks: id === accountId ? tasks : [], materials: []}}));
    return {company, accounts, controlAccountIds: accountIds, rooms: [room], asOf: at, version: '2.0',
      health: {directoryReady: true, directoryAt: at, ordersEnabled, safetyEnabled: true}};
  }

  function series(options = {}) {
    const setup = {accountIds: [accountId], budgetFen: 20_000, ...options};
    const grant = {roomId, accountIds: setup.accountIds, ...goal, growth: {...growth}};
    const points = [
      {at: now - 10 * minute, spendFen: 2000, count: 3, daily: 16_000, shows: 1000},
      {at: now - 5 * minute, spendFen: 2900, count: 4, daily: 17_200, shows: 1200},
      {at: now, spendFen: 4700, count: 6, daily: 18_000, shows: 1300},
    ];
    const views = points.map(point => snapshot(point, setup));
    const view = views.at(-1), [room] = view.rooms;
    const history = views.reduce((rows, sample) => strategyHistory({history: rows, view: sample, room: sample.rooms[0],
      at: sample.asOf}), []);
    const windows = strategyWindows({view, room, history, at: now});
    const objects = [];
    for (const account of view.accounts) {
      for (const edition of ['standard', 'marketing', 'task']) {
        for (const {id} of account.detail[edition === 'task' ? 'tasks' : edition]) {
          const input = managedObject(account.detail, {edition, id, awemeId});
          objects.push(strategyObject(account.accountId, {...input, edition}, objects.length + 1));
        }
      }
    }
    const checked = inspectManaged(view, {...grant, accountId, targets: []}, now);
    const context = {view, room, objects, canIncrease: checked.canIncrease};
    const signals = () => strategySignals({context, grant, settings: grant.growth, now, windows, history});
    const eligible = (target, approved) => strategyEligible({view, room, history, at: now, ...goal, growth: grant.growth,
      target, approved, usedBudgetIncreases: view.accounts.flatMap(a => a.managedObservations ?? [])
        .filter(row => row.action === 'budget' && row.to > row.from).length});
    return {setup, grant, view, room, context, objects, windows, history, signals, eligible};
  }

  test(company + ' 相邻两段正消耗各有转化，合计恰为三次且成本为目标的九成，日预算余量恰够十分钟', () => {
    const f = series({accountIds: [accountId, other]});
    const s = f.signals();
    assert.equal(s.live, true);
    assert.equal(s.complete, true);
    assert.equal(s.stage, 'steady');
    assert.equal(s.pace, 'unknown');
    assert.equal(s.remaining, 14);
    assert.equal(s.remainingSpendFen, 10_300);
    assert.equal(s.conversionProgressBps, 3000);
    assert.equal(s.spendProgressBps, 2350);
    assert.deepEqual([s.spendFen, s.count, s.costFen], [4700, 6, 783]);
    assert.deepEqual([s.windowReady, s.windowCount, s.windowSpendFen, s.windowCostFen], [true, 3, 2700, 900]);
    assert.equal(s.costTrend, 'flat');
    assert.deepEqual(s.activeIndexes, [1]);
    assert.deepEqual(s.nearBudgetIndexes, [1]);
    assert.equal(s.budgetMinutes, 10);
    assert.equal(s.bottleneck, 'budget');
    assert.equal(s.canIncrease, true);
    assert.equal(f.eligible({...project, budgetFen: 21_000}, false), true);
    assert.equal(f.eligible({...project, budgetFen: 21_001}, false), false);
    f.grant.growth.plannedEndAt = now + 30 * minute;
    assert.equal(f.signals().pace, 'behind');
    f.grant.growth.plannedEndAt = now + 70 * minute;
    assert.equal(f.signals().pace, 'onTrack');
    f.grant.growth.plannedEndAt = now;
    assert.equal(f.signals().canIncrease, false);
    f.grant.targetOrders = 6;
    assert.equal(f.signals().pace, 'reached');
    assert.equal(f.signals().bottleneck, 'target');
  });

  test(company + ' 按分和次数交叉相乘，展示舍入、单段过高或转化集中均不能通过', () => {
    const f = series();
    const [a, b] = f.windows;
    b.spendFen++;
    assert.equal(f.signals().windowCostFen, 900);
    assert.equal(f.signals().canIncrease, false);
    assert.equal(f.signals().costTrend, 'up');
    b.spendFen = 1600;
    a.spendFen = 1001;
    assert.equal(f.signals().costTrend, 'down');
    assert.equal(f.signals().bottleneck, 'cost');
    a.spendFen = 0;
    assert.equal(f.signals().canIncrease, false);
    assert.equal(f.signals().costTrend, 'unknown');
    a.spendFen = 100;
    for (const [first, last] of [[0, 3], [3, 0], [1, 1]]) {
      a.count = first;
      b.count = last;
      assert.equal(f.signals().bottleneck, 'conversion');
      assert.equal(f.signals().canIncrease, false);
    }
  });

  test(company + ' 拒绝重叠、断档、不同核算截止、跨对象、消耗倒退和不完整采样', () => {
    for (const invalidate of [
      ([a, b]) => { b.from = a.through - 1; a.through += 1; },
      ([a]) => { a.through -= 1; a.from -= 1; },
      ([a]) => { a.from++; },
      ([a]) => { a.from -= minute + 1; },
      ([, b]) => { b.firstAt--; },
      ([, b]) => { b.through++; },
      ([a]) => { a.objects[0].id = taskId; },
      ([a]) => { a.objects.length = 0; },
      ([a]) => { a.objects[0].elapsed = 0; },
      ([a]) => { a.objects[0].spendFen = -1; },
      ([a]) => { a.interference = true; },
      ([a]) => { a.count = 5; },
      ([a]) => { a.spendFen = null; },
      windows => { windows.length = 1; },
    ]) {
      const f = series();
      invalidate(f.windows);
      const s = f.signals();
      assert.equal(s.windowReady, false, String(invalidate));
      assert.equal(s.canIncrease, false);
      assert.deepEqual(s.nearBudgetIndexes, []);
    }
  });

  test(company + ' 仅按唯一在投对象的实际采样时长估算耗尽时间，并核实日预算利用率', () => {
    const f = series();
    const [ad] = f.objects;
    f.windows[0].objects[0].elapsed++;
    assert.equal(f.signals().budgetMinutes, 11);
    assert.deepEqual(f.signals().nearBudgetIndexes, []);
    assert.equal(f.signals().canIncrease, false);
    f.windows[0].objects[0].elapsed = 4 * minute;
    ad.spendFen--;
    assert.deepEqual(f.signals().nearBudgetIndexes, []);
    ad.spendFen = ad.budgetFen;
    assert.deepEqual(f.signals().nearBudgetIndexes, []);
    ad.spendFen--;
    assert.equal(f.signals().budgetMinutes, 1);
    ad.budgetMode = 'BUDGET_MODE_TOTAL';
    assert.deepEqual(f.signals().nearBudgetIndexes, []);
    const many = series({extra: true});
    assert.deepEqual(many.signals().activeIndexes, [1, 2]);
    assert.equal(many.signals().windowReady, true);
    assert.deepEqual(many.signals().nearBudgetIndexes, []);
    assert.equal(many.signals().canIncrease, false);
    assert.equal(many.eligible({...project, budgetFen: 21_000}, false), false);
  });

  test(company + ' 在播状态、企业归属、同期覆盖、完整明细、授权及预算余量逐一核对', () => {
    for (const invalidate of [
      ({room}) => { room.status = 'PAUSE'; },
      ({room}) => { room.observedAt -= 120_000; },
      ({room}) => { room.reportRegressed = true; },
      ({view}) => { view.company = ordersEnabled ? 'orgalpha' : 'orgbravo'; },
      ({view}) => { view.health.collectorError = true; },
      ({view}) => { view.accounts[1].detailOmitted = true; },
      ({view}) => { delete view.accounts[1].budgetCoverage; },
      ({view}) => { view.accounts[1].budgetCoverage = 'incomplete'; },
      ({view}) => { view.accounts[1].costAt -= 120_000; },
      ({view}) => { view.controlAccountIds = [accountId]; },
      ({context}) => { context.canIncrease = false; },
      ({grant}) => { grant.growth.expiresAt = now; },
      ({history}) => { history[1].interference = true; },
      ({grant}) => { delete grant.growth.maxRoomSpendFen; },
      ({grant}) => { grant.growth.maxRoomSpendFen = 4700; },
      ({room}) => { if (ordersEnabled) room.spendCoverage = 'unknown'; else delete room.adAttribution; },
      ({room}) => { if (ordersEnabled) room.orderCount++; else room.orderAnalysis.scope = 'window'; },
    ]) {
      const f = series({accountIds: [accountId, other]});
      invalidate(f);
      assert.equal(f.signals().canIncrease, false, String(invalidate));
    }
  });

  async function observe(t, f, target, authorized, elapsed, unattributed) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = operationsStore(db);
    const observations = createOperationObservations(db);
    const at = now - (elapsed === undefined ? 11 * minute : elapsed + 1000);
    const earlier = snapshot({at, spendFen: 1200, count: 2, daily: 14_000, shows: 900}, f.setup);
    const detail = earlier.accounts[0].detail;
    if (f.setup.task) Object.assign(detail.tasks[0], {rate: 11, cpaBidRate: 11, bidFen: 2220});
    else detail.standard[0].budgetFen = target.budgetFen - 1000;
    const plan = operationPlan(earlier, target, 'managed', at);
    plan.policyVersion = f.grant.growth.policyVersion;
    if (authorized) {
      const managedLimits = {budgetFen: {maxValueFen: 50_000, maxIncreaseFen: 1000, maxIncreaseBps: 500,
        maxRoomIncreaseFen: 4000, maxAccountIncreaseFen: 2000}};
      const {policyVersion, settingsVersion} = f.grant.growth;
      plan.growthAuthorization = bindGrowth(f.grant.growth, {roomId, awemeId, anchorId, startedAt: f.room.startedAt, at,
        accountIds: f.room.accountIds, leaseId: '38009', managedLimits, policyVersion, settingsVersion});
    }
    plan.observation = observations.assess(earlier, plan, {scope: {roomLeaseId: '38009'}}, goal, at);
    const id = '38010';
    store.reserve(id, 'local', store.owner, plan, at, at + minute);
    assert.ok(store.claim(id, store.owner, at));
    assert.ok(store.send(id, store.owner, 0, at, at + 10_000));
    const proof = {observedAt: at + 1000, value: readEvidence(f.view.accounts[0].detail, plan.identity)};
    store.observe(id, 1, proof);
    assert.equal(matches(plan, 1, proof.value), true);
    assert.equal(await verifyObservation(store.get(id), proof, null, t.signal), false);
    const receipt = unattributed ? undefined : gateway(store.get(id), proof);
    assert.ok(store.settle(id, 1, 'verified', proof, undefined, receipt));
    if (elapsed !== undefined) {
      const saved = db.prepare("SELECT json_extract(managedEffect,'$.after.through') AS stamp FROM td_control_receipt WHERE requestId=?");
      const premature = snapshot({at: proof.observedAt + 10 * minute - 1, spendFen: 3800, count: 5,
        daily: 17_900, shows: 1250}, f.setup);
      observations.capture(premature, () => premature, premature.asOf);
      assert.equal(saved.get(id).stamp, null);
      observations.capture(f.view, () => f.view, now);
      assert.equal(saved.get(id).stamp, now);
    }
    observations.attach(f.view, new Set([accountId]), null, now);
    const [result] = f.view.accounts[0].managedObservations;
    assert.equal(result.covered, true);
    assert.equal(result.interference, false);
    assert.equal(result.missing, false);
    return result;
  }

  test(company + ' 首次预算上调回读后第 10 至 12 分钟自动保存观察，迟到一毫秒不得连续放量', async t => {
    for (const elapsed of [10 * minute, 11 * minute, 12 * minute, 12 * minute + 1]) {
      const f = series();
      const observation = await observe(t, f, {...project, budgetFen: 20_000}, true, elapsed);
      assert.equal(observation.after.through - observation.observedAt, elapsed);
      assert.equal(validGrowthObservation(observation, now), elapsed <= 12 * minute);
      assert.equal(f.eligible({...project, budgetFen: 21_000}, false), false);
      f.grant.growth.mode = 'continuous';
      assert.equal(f.eligible({...project, budgetFen: 21_000}, false), elapsed > 10 * minute && elapsed <= 12 * minute);
    }
  });

  test(company + ' 同值回读可观察风险，来源未核实的调控不能作为继续放量的依据', async t => {
    const f = series();
    const observation = await observe(t, f, {...project, budgetFen: 20_000}, true, 11 * minute, true);
    assert.equal(observation.attribution, 'unknown');
    assert.equal(validGrowthObservation(observation, now), false);
    f.grant.growth.mode = 'continuous';
    assert.equal(f.eligible({...project, budgetFen: 21_000}, false), false);
  });

  if (ordersEnabled) test('企业乙核算中保留旧观察且暂停放量，新实单和消耗对齐后才恢复', () => {
    const f = series();
    const earlier = f.history.slice(0, 2);
    const {view, room} = f;
    const current = {...room};
    room.ordersAt = now - minute + 5000;
    room.costBasis = {firstAt: now - minute, through: now - minute, orderCount: 5, spendFen: 4500, unmatchedSpendFen: 200};
    const input = {view, room, history: earlier, at: now};
    assert.deepEqual(strategyHistory(input), earlier);
    assert.deepEqual(strategyWindows(input), []);
    assert.equal(f.eligible({...project, budgetFen: 21_000}, false), false);
    Object.assign(room, current);
    assert.equal(strategyWindows(input).length, 2);
    assert.equal(f.eligible({...project, budgetFen: 21_000}, false), true);
  });

  test(company + ' 旧版五分钟预算观察即使第十一分钟才拿到完整回读，也不能据此提价', async t => {
    const f = series({budgetFen: 24_000});
    Object.assign(f.grant.growth, {mode: 'continuous', allowBid: true});
    const row = await observe(t, f, {...project, budgetFen: 24_000}, false);
    assert.equal(row.until - row.observedAt, 5 * minute);
    assert.equal(validGrowthObservation(row, now), false);
    assert.deepEqual(f.signals().bidIndexes, []);
    assert.equal(f.eligible({...project, bidFen: 2040}, true), false);
  });

  for (const task of [false, true]) test(company + (task ? ' 溢价任务' : ' 项目提价') +
    ' 须同一对象有已核实的观察和两段减速证据，并经人工确认', async t => {
    const f = series({budgetFen: 24_000, task});
    const index = task ? 3 : 1;
    const key = task ? 'rateIndexes' : 'bidIndexes';
    const object = task ? {...project, edition: 'task', id: taskId} : project;
    const target = task ? {...object, rate: 11} : {...object, bidFen: 2040};
    Object.assign(f.grant.growth, {mode: 'continuous', allowRate: true, allowBid: true});
    assert.deepEqual(f.signals()[key], []);
    const observation = await observe(t, f, task ? {...object, rate: 10} : {...object, budgetFen: 24_000}, true);
    assert.equal(observation.until - observation.observedAt, 10 * minute);
    assert.equal(validGrowthObservation(observation, now), true);
    assert.deepEqual(f.signals().activeIndexes, [1]);
    assert.deepEqual(f.signals()[key], [index]);
    assert.deepEqual(f.signals()[task ? 'bidIndexes' : 'rateIndexes'], []);
    assert.equal(f.eligible(target, false), false);
    assert.equal(f.eligible(target, true), true);
    const segment = f.windows[1].objects.at(-1);
    segment.shows = 200;
    assert.deepEqual(f.signals()[key], []);
    segment.shows = 100;
    observation.interference = true;
    assert.deepEqual(f.signals()[key], []);
    assert.equal(f.signals().canIncrease, false);
    observation.interference = false;
    observation.after.adAt = observation.until - 1;
    assert.deepEqual(f.signals()[key], []);
    observation.after.adAt = now;
    f.objects[0].budgetFen = 22_500;
    assert.deepEqual(f.signals()[key], []);
  });
}
