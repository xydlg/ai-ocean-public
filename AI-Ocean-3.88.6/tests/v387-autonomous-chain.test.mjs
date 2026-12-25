import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createSpendCoverage} from '../orgbravo/src/orgbravo/center-coverage.mjs';

const day = '2026-12-18', origin = Date.parse(day + 'T11:00:00+08:00'), minute = 60_000;
const device = 'strategy', roomId = '38501', accountId = '38502', accountIds = [accountId];
const id = '38503', awemeId = 'growth_host', anchorId = '38504', names = {[awemeId]: '户组甲'};
const goal = {roomId, accountIds, model: 'sqlite', targetCostFen: 1000, targetOrders: 100};
const caps = {maxIncreaseFen: 5000, maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 10_000};
const policyVersion = 'ab'.repeat(32), settingsVersion = 'de'.repeat(32);
const projectPolicy = {policyVersion, settingsVersion, actions: ['enable', 'disable', 'budgetFen', 'bidFen'],
  maxBudgetFen: 80_000, maxBidFen: 2000, managedLimits: {
    budgetFen: {...caps, maxValueFen: 80_000, maxIncreaseBps: 1000},
    bidFen: {...caps, maxValueFen: 2000, maxIncreaseBps: 500}}};
const terms = {policyVersion, settingsVersion, ...caps, maxRoomSpendFen: 90_000, maxAccountRiskFen: 60_000,
  expiresAt: origin + 30 * minute, plannedEndAt: origin + 40 * minute,
  allowBid: false, allowRate: false, allowEnable: false};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore} = await load('center-store');
  const {updateAccount} = await load('center');
  const {hasAwemes, roomGroups, visibleRooms, saveOrders, orderSamples} = await load('center-rooms');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createSafety} = await load('safety');
  const {managedAmounts} = await load('managed-amounts');
  const {roomPlan, InvalidRoomReply} = await load('room-plan');
  const {roomLease, roomJudgment, selectedOperation} = await load('room-managed');
  const {managedRequest} = await load('managed-policy');
  const orders = company === 'orgbravo';

  async function scenario(t, kind, mode, bidOnly = false) {
    const db = new DatabaseSync(':memory:');
    let at = origin;
    const now = () => at;
    const store = createCenterStore(db);
    const limit = {deviceId: device, principal: device, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const scope = scopeOf(limit, initialPolicy(limit, false), new Map());
    const scopeFor = key => key === device && {...scope, operatorId: device};
    const bid = kind === 'bid';
    const multi = kind.startsWith('multi');
    const grant = managedRequest({action: 'start', ...goal, growth: {...terms, mode, autonomous: true,
      allowBid: bid || bidOnly, ...(bidOnly && {allowBudget: false}), expiresAt: origin + 12 * minute, plannedEndAt: origin + 15 * minute}});
    const groups = () => roomGroups(store.accounts(), at, names);
    function collect(n) {
      at = origin + n * minute;
      const prior = Math.min(n, 5), recent = Math.max(n - 5, 0);
      const spendFen = (bid ? 10_000 : kind === 'early' ? 41_250 : kind === 'far' ? 41_249 : 45_000) + prior * 400 + recent * 300;
      const count = (bid ? 30 : 60) + Math.floor(n * 0.6);
      store.directory([{accountId, name: '户甲'}], at);
      const [account] = store.accounts();
      updateAccount(store, account, 'awemes', [{awemeId, name: names[awemeId]}], at, day);
      updateAccount(store, account, 'cost', spendFen, at, day);
      updateAccount(store, account, 'rooms', [{roomId, anchorId, awemeId, startedAt: origin - 20 * minute, endedAt: null,
        status: 'LIVING', reportedSpendFen: spendFen, reportedPaid: count}], at, day, false);
      const ad = {id, projectId: id, awemeId, enabled: true, bidFen: 1500, bidField: 'cpa_bid',
        budgetMode: 'BUDGET_MODE_DAY', budgetFen: multi ? 25_000 : 50_000, spendFen: multi ? spendFen / 2 : spendFen,
        shows: 500 + prior * 20 + recent * 10, paid: multi ? 5 + Math.floor(n / 5) : count, clicks: 200};
      const standard = [ad];
      if (multi) standard.push({...ad, projectId: '38509', id: '38509', paid: kind === 'multiBad' ? 0 : ad.paid});
      const detail = {partial: false, standard, tasks: [], marketing: [], materials: []};
      updateAccount(store, account, 'detail', detail, at, day);
      store.save(account, 0);
      if (orders) {
        const batch = groups();
        const rows = batch.map(({query}) => ({...query, count, partial: false, basis: {through: at, count}}));
        assert.ok(saveOrders(store, batch, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at,
          batch.map(group => orderSamples(group, at))));
      }
    }
    function snapshot(key, ids) {
      const rights = scopeFor(key);
      const visible = new Set(ids.filter(id => rights.accountIds.includes(id)));
      const coverage = orders ? createSpendCoverage(store.accounts(), at, hasAwemes, visible) : undefined;
      const rooms = visibleRooms(store, groups(), visible, names, at, orders, coverage);
      if (!orders) for (const room of rooms) {
        room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false,
          targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
        delete room.adSamples;
      }
      const accounts = store.accounts().filter(row => visible.has(row.accountId)).map(({accountId, data}) => ({
        accountId, awemes: data.awemes.rows, detail: store.detail(accountId), detailAt: data.detail.at,
        budgetCoverage: data.detail.budgetCoverage,
        costAt: data.cost.at, costFen: data.cost.value, stale: !data.detail.at, detailPartial: false, detailOmitted: false}));
      return {company, version: '2.0', asOf: at, rooms, accounts, controlAccountIds: rights.controlAccountIds,
        health: {directoryReady: true, ordersEnabled: orders, directoryAt: store.verifiedAt(), safetyEnabled: true,
          knowledge: {admin: true, read: true, local: true, revision: '9'.repeat(64)}}};
    }
    collect(0);
    const price = {bidFen: projectPolicy.managedLimits.bidFen};
    const policy = bidOnly ? {...projectPolicy, actions: ['disable', 'bidFen'], maxBudgetFen: 0, managedLimits: price,
      fundAccountMode: 'listed', manualLimits: {}, accountLimits: {[accountId]: price}} : projectPolicy;
    const safety = createSafety({db, now, snapshot, readDetail: store.detail, scopeFor, projectPolicy: policy});
    const amounts = managedAmounts(db, policy, null);
    function readState() {
      const view = snapshot(device, accountIds);
      view.health.managedPolicy = amounts.project(view, device);
      return view;
    }
    const send = async ({request}, signal) => {
      signal.throwIfAborted();
      return {ok: true, data: await safety.dispatch(device, request)};
    };
    t.after(async () => {
      await safety.close();
      assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
      db.close();
    });
    const job = {grant, lease: {roomId, accountIds, leaseId: '38505'}};
    for (let n = 0; n <= 10; n++) {
      if (n) collect(n);
      const until = await roomLease(send, job, n ? 'renewManaged' : 'claimManaged', t.signal);
      assert.ok(until > at);
    }
    const view = readState();
    return {view, grant, job, safety, plan: roomPlan(view, grant, at, [], job.strategyHistory), at};
  }

  test(company + ' 自主托管预计再多一分消耗才能落入十五分钟边界，保留控耗', async t => {
    const {plan} = await scenario(t, 'far', 'continuous');
    const input = JSON.parse(plan.input);
    assert.equal(input.本场判断.budgetMinutes, 16);
    assert.equal(input.允许放量, false);
    assert.equal(input.本轮候选.some(c => c.to > c.from), false);
    assert.ok(input.本轮候选.some(c => c.action === 'pause'));
  });

  for (const mode of ['continuous', 'shadow']) {
    test(company + ' 仅提价 ' + mode + ' 从采集到续租及中心复核均不要求加预算权限', async t => {
      const {grant, plan, job, view, safety, at} = await scenario(t, 'bid', mode, true);
      const input = JSON.parse(plan.input);
      const raises = input.本轮候选.filter(row => row.to > row.from);
      assert.equal(input.允许放量, true, input.本场判断.reason);
      assert.equal(grant.growth.allowBudget, false);
      assert.ok(raises.length && raises.every(row => row.action === 'bid' && row.to <= 1530));
      const {choice} = roomJudgment(plan, {text: JSON.stringify({candidateId: raises.at(-1).id}), assessment: {
        reason: 'orders', hold: {spendFen: 2300, orders: 3}, chosen: {spendFen: 3150, orders: 4}, review: 'next'}});
      const op = selectedOperation({...grant, leaseId: job.lease.leaseId}, {view, at}, choice);
      const req = {target: choice.target, before: op.before.baseline.rows[0].pricing,
        leaseId: '38506', roomLeaseId: job.lease.leaseId};
      const verify = () => safety.growthAuthorization(device, req);
      if (mode === 'shadow') assert.throws(verify, {status: 409});
      else assert.equal(verify().growthIncreaseFen, 30);
      req.target = {roomId, accountId, edition: 'standard', id, budgetFen: 51_000};
      assert.throws(verify, {status: 409});
    });

    test(company + ' 仅提价 ' + mode + ' 预算告急时仍保留降险并拒绝加预算', async t => {
      const {plan} = await scenario(t, 'budget', mode, true);
      const input = JSON.parse(plan.input);
      assert.equal(input.允许放量, false);
      assert.equal(input.本轮候选.some(row => row.to > row.from), false);
      assert.ok(input.本轮候选.some(row => row.action === 'pause'));
    });
  }

  for (const kind of ['budget', 'early', 'bid', 'multi', 'multiBad']) {
    for (const mode of ['continuous', 'shadow']) {
      test(company + ' 自主托管 ' + mode + ' ' + kind + ' 从采集续租到提交前核验', async t => {
        const {view, grant, job, safety, plan, at} = await scenario(t, kind, mode);
        const input = JSON.parse(plan.input);
        assert.equal(input.自主调控, true);
        assert.equal(input.允许放量, true, JSON.stringify(input.本场判断));
        const raises = input.本轮候选.filter(row => row.to > row.from);
        assert.equal(raises.length, kind === 'multi' ? 4 : 2);
        assert.equal(input.各档额度核实.length, raises.length);
        assert.ok(input.本轮候选.some(c => c.action === 'pause'));
        assert.equal(raises[0].action, kind === 'bid' ? 'bid' : 'budget');
        assert.ok(raises[0].to < raises[1].to);
        if (kind === 'multiBad') assert.ok(raises.every(c => c.index === 1));
        for (const raise of raises) {
          assert.equal(raise.requireApproval, undefined);
          const reply = {text: JSON.stringify({candidateId: raise.id}), assessment: {
            reason: 'orders', hold: {spendFen: 2300, orders: 3}, chosen: {spendFen: 3150, orders: 4}, review: 'next'}};
          const {choice, strategy} = roomJudgment(plan, reply);
          assert.equal(strategy.state, mode === 'shadow' ? 'shadow' : 'approved');
          assert.equal(strategy.risk.increaseFen, raise.to - raise.from);
          assert.equal(strategy.autonomous, true);
          const op = selectedOperation({...grant, leaseId: job.lease.leaseId}, {view, at}, choice);
          const req = {target: choice.target, before: op.before.baseline.rows[0].pricing,
            leaseId: '38506', roomLeaseId: job.lease.leaseId};
          const verify = () => safety.growthAuthorization(device, req);
          if (mode === 'shadow') assert.throws(verify, {status: 409});
          else {
            assert.equal(verify().growthIncreaseFen, raise.to - raise.from);
            req.target = {...choice.target, [raise.action + 'Fen']: raise.from + Math.floor(raise.from / (kind === 'bid' ? 50 : 10)) + 1};
            assert.throws(verify);
          }
        }
      });
    }
  }
}
