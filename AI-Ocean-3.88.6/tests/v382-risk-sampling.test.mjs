import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {historicalGateway} from './control-history.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createSpendCoverage} from '../orgbravo/src/orgbravo/center-coverage.mjs';

const minute = 60_000, day = '2026-12-22', origin = Date.parse(day + 'T10:00:00+08:00');
const accountId = '38201', accountIds = [accountId], awemeId = 'risk_382', names = {[awemeId]: '本地核算'};
const roomId = '38202', anchorId = '38203', startedAt = origin - 20 * minute;
const room = {roomId, accountIds, leaseId: '38204'}, device = 'local';
const goal = {targetCostFen: 1000, targetOrders: 100};
const ad = {accountId, roomId, edition: 'standard', id: '38205'};
const versions = {policyVersion: 'a'.repeat(64), settingsVersion: 'b'.repeat(64)};
const limits = {maxIncreaseFen: 5000, maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 10_000};
const terms = {...versions, ...limits, allowEnable: false, allowRate: false, expiresAt: origin + 30 * minute};
const funds = {action: 'configure', roomId, accountId, roomLimitFen: 100_000, accountLimitFen: 100_000,
  maxCostFen: 3000, noOrderMinutes: 20, durationMinutes: 30};

for (const company of ['orgbravo', 'orgalpha']) {
  const gateway = await historicalGateway(company);
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore} = await load('center-store');
  const {updateAccount} = await load('center');
  const {hasAwemes, roomGroups, visibleRooms, saveOrders, orderSamples} = await load('center-rooms');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createSafety} = await load('safety');
  const {managedAmounts} = await load('managed-amounts');
  const {managedRequest} = await load('managed-policy');
  const {roomPlan} = await load('room-plan');
  const {matches, operationPlan, readEvidence} = await load('operations-evidence');
  const {operationsStore, verifyObservation} = await load('operations-receipts');
  const {createOperationObservations} = await load('operations-observation');
  const orders = company === 'orgbravo';

  async function session(t, {maxRoomSpendFen, maxAccountRiskFen, mode, manualLimit, offset, extraDaily}) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const limit = {deviceId: device, principal: device, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const access = scopeOf(limit, initialPolicy(limit, false), new Map());
    const scopeFor = id => id === device && {...access, operatorId: device};
    const allowBid = mode !== 'first', field = allowBid ? 'bidFen' : 'budgetFen';
    const growth = {...terms, mode, allowBid, maxRoomSpendFen, maxAccountRiskFen};
    const projectPolicy = {...versions, actions: ['enable', 'disable', field], maxBudgetFen: allowBid ? 0 : 100_000, maxBidFen: allowBid ? 3000 : 0,
      managedLimits: {[field]: {...limits, maxValueFen: allowBid ? 3000 : 100_000, maxIncreaseBps: 1000}}};
    const grant = managedRequest({action: 'start', roomId, accountIds, model: 'offline', ...goal, growth});
    let at = origin, history;
    const groups = () => roomGroups(store.accounts(), at, names);
    function record(time, spendFen, count, shows, bidFen, report) {
      at = time;
      store.directory([{accountId, name: null}], at);
      const [account] = store.accounts();
      updateAccount(store, account, 'awemes', [{awemeId, name: names[awemeId]}], at, day);
      if (report) updateAccount(store, account, 'rooms', [{roomId, awemeId, anchorId, startedAt, endedAt: null,
        status: 'LIVING', reportedSpendFen: spendFen - offset, reportedPaid: count}], at, day, false);
      if (report || !extraDaily) updateAccount(store, account, 'cost', spendFen + (extraDaily ?? 0), at, day);
      const project = {id: ad.id, projectId: ad.id, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
        budgetFen: 50_000, bidField: 'cpa_bid', bidFen, shows, clicks: 200, spendFen, paid: count};
      updateAccount(store, account, 'detail', {standard: [project], marketing: [], tasks: [], materials: [], partial: false}, at, day);
      store.save(account, 0);
      if (orders && report) {
        const batch = groups();
        const rows = batch.map(({query}) => ({...query, count, partial: false, basis: {through: at, count}}));
        assert.ok(saveOrders(store, batch, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at,
          batch.map(group => orderSamples(group, at))));
      }
    }
    function snapshot(key, ids) {
      const visible = new Set(ids.filter(id => scopeFor(key).accountIds.includes(id)));
      const source = store.accounts();
      const coverage = orders ? createSpendCoverage(source, at, hasAwemes, visible) : undefined;
      const rooms = visibleRooms(store, groups(), visible, names, at, orders, coverage);
      if (!orders) for (const current of rooms) {
        current.orderAnalysis = resolveOrderAnalysis(current, {mode: 'ad', adScope: 'account', ordersEnabled: false,
          targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
        delete current.adSamples;
      }
      const accounts = source.filter(row => visible.has(row.accountId)).map(({accountId, data}) => ({
        accountId, awemes: data.awemes.rows, costFen: data.cost.value, costAt: data.cost.at, detail: store.detail(accountId),
        detailAt: data.detail.at, metricsAt: data.detail.at, detailOmitted: false, detailPartial: data.detail.partial,
        budgetCoverage: data.detail.budgetCoverage, stale: !data.detail.at}));
      return {company, version: '2.0', asOf: at, accounts, rooms, controlAccountIds: scopeFor(key).controlAccountIds,
        health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled: orders, safetyEnabled: true}};
    }
    const safety = createSafety({db, now: () => at, snapshot, readDetail: store.detail, scopeFor, projectPolicy});
    const amounts = managedAmounts(db, projectPolicy, null);
    const observations = createOperationObservations(db);
    const dispatch = request => safety.dispatch(device, request);
    function read() {
      const view = snapshot(device, accountIds);
      view.health.managedPolicy = amounts.project(view, device);
      observations.attach(view, new Set(accountIds), null, at);
      return view;
    }
    t.after(async () => {
      await safety.close();
      const receipts = db.prepare('SELECT requestId,state FROM td_control_receipt').all();
      db.close();
      assert.deepEqual(receipts.map(row => [row.requestId, row.state]), allowBid ? [['38209', 'verified']] : []);
    });
    if (allowBid) {
      const receipts = operationsStore(db), target = {...ad, bidFen: 1480}, requestId = '38209';
      record(origin - minute, 9000, 23, 900, 1500, true);
      const view = read(), plan = operationPlan(view, target, 'managed', at);
      plan.policyVersion = projectPolicy.policyVersion;
      plan.observation = observations.assess(view, plan, {scope: {roomLeaseId: '38208'}}, goal, at);
      receipts.reserve(requestId, device, receipts.owner, plan, at, at + minute);
      assert.ok(receipts.claim(requestId, receipts.owner, at));
      assert.ok(receipts.send(requestId, receipts.owner, 0, at, at + 10_000));
      record(at + 1000, 9000, 23, 900, 1480, true);
      const proof = {observedAt: at, value: readEvidence(read().accounts[0].detail, plan.identity)};
      receipts.observe(requestId, 1, proof);
      assert.ok(matches(plan, 1, proof.value));
      assert.equal(await verifyObservation(receipts.get(requestId), proof, null, t.signal), false);
      const verified = gateway(receipts.get(requestId), proof);
      assert.equal(verified.attribution, 'official');
      assert.ok(receipts.settle(requestId, 1, 'verified', proof, null, verified));
      assert.equal(receipts.get(requestId).attribution, 'official');
    }
    const bid = allowBid ? 1480 : 1500;
    const point = n => allowBid ?
      [10_000 + Math.min(n, 5) * 300 + Math.max(0, n - 5) * 150, 25 + Math.floor(n * 2 / 5),
        1000 + Math.min(n, 5) * 20 + Math.max(0, n - 5) * 8] :
      [45_000 + 300 * n, 60 + Math.floor(n / 2), 500 + n * 10];
    for (let n = 0; n <= 10; n++) {
      record(origin + n * minute, ...point(n), bid, true);
      if (n === 0 && manualLimit) await dispatch({...funds, ...manualLimit});
      safety.tick();
      const result = await dispatch(n ? {action: 'renewRoom', ...room} : {action: 'startRoom', ...room, ...goal, growth});
      history = result.strategyHistory;
    }
    function inspect() {
      const view = read(), input = JSON.parse(roomPlan(view, grant, at, [], history).input);
      const raise = input.本轮候选.find(row => row.to > row.from);
      assert.ok(input.本轮候选.some(row => row.action === 'pause'));
      function authorize(to, approved) {
        const target = {...ad, [field]: to};
        const before = operationPlan(view, target, 'managed', at).before;
        const approval = approved && {accountId, edition: ad.edition, id: ad.id, field, from: bid, to,
          proposalId: '38207', createdAt: at, approvedAt: at, expiresAt: at + minute};
        return safety.growthAuthorization(device, {target, before, leaseId: '38206', roomLeaseId: room.leaseId,
          ...(approved && {approval})});
      }
      return {raise, authorize, input};
    }
    async function advance(lag, delta, report) {
      const [spend, count, shows] = point(10);
      record(origin + 10 * minute + lag, spend + delta, count, shows + 1, bid, report);
      safety.tick();
      history = (await dispatch({action: 'renewRoom', ...room})).strategyHistory;
      return inspect();
    }
    return {inspect, advance, dispatch};
  }

  const baseline = {mode: 'first', maxRoomSpendFen: 50_000, maxAccountRiskFen: 80_000, offset: 0};
  test(company + ' 账户日报更新较慢时，其他当日消耗已占用的额度不能释放', async t => {
    for (const extra of [0, 1]) {
      const f = await session(t, {...baseline, maxRoomSpendFen: 70_000, maxAccountRiskFen: 62_000 + extra, extraDaily: 12_000});
      for (const check of [f.inspect, () => f.advance(1000, 1, false), () => f.advance(minute, 300, false),
        () => f.advance(minute, 300, true)]) {
        const current = await check();
        assert.equal(current.raise?.to, extra ? 50_001 : undefined);
        if (extra) assert.equal(current.authorize(50_001, false).growthRisk.accountRiskFen, 62_000);
        assert.throws(() => current.authorize(50_001 + extra, false), {status: 409});
      }
    }
  });

  test(company + ' 日报提前一秒一分或一分钟三元时，已满的整场额度不能再增加预算', async t => {
    for (const [lag, delta] of [[1000, 1], [minute, 300]]) {
      const f = await session(t, baseline);
      for (const check of [f.inspect, () => f.advance(lag, delta, false), () => f.advance(lag, delta, true)]) {
        const current = await check();
        assert.equal(current.raise, undefined);
        assert.throws(() => current.authorize(50_001, false), {status: 409});
      }
    }
  });

  test(company + ' 只扣已核实消耗，保留场次累计与广告当日消耗之间原有的差额', async t => {
    for (const offset of [-5000, 0, 5000]) {
      const f = await session(t, {...baseline, offset, maxRoomSpendFen: 52_200 - offset});
      for (const check of [f.inspect, () => f.advance(1000, 1, false), () => f.advance(minute, 300, false),
        () => f.advance(minute, 300, true)]) {
        const current = await check();
        assert.equal(current.raise?.to, 52_200, current.input.本场判断.reason);
        const {growthRisk} = current.authorize(52_200, false);
        assert.equal(growthRisk.roomRiskFen, 50_000 - offset);
        assert.equal(growthRisk.accountRiskFen, Math.max(50_000, 50_000 - offset));
        assert.throws(() => current.authorize(52_201, false), {status: 409});
      }
    }
  });

  test(company + ' 独立设置本场或本户资金限制时，日报领先不能释放一分', async t => {
    for (const field of ['roomLimitFen', 'accountLimitFen']) {
      for (const delta of [-1, 0, 1]) {
        const f = await session(t, {...baseline, maxRoomSpendFen: 70_000, manualLimit: {[field]: 50_000 + delta}});
        for (const [lag, spend, report] of [[1000, 1, false], [minute, 300, false], [minute, 300, true]]) {
          const current = await f.advance(lag, spend, report);
          if (delta > 0) assert.equal(current.authorize(50_001, false).growthIncreaseFen, 1);
          assert.throws(() => current.authorize(delta > 0 ? 50_002 : 50_001, false), {status: 409});
          const [policy] = (await f.dispatch({action: 'list'})).policies;
          assert.deepEqual(policy.commitment, {complete: true, remainingFen: report ? 1700 : 2000, risk: delta < 0});
        }
      }
    }
  });

  for (const mode of ['manual', 'continuous']) {
    test(company + ' ' + mode + ' 仅有提价权限时，风险已满与真实余量一分均按原授权核算', async t => {
      for (const extra of [0, 1]) {
        const f = await session(t, {...baseline, mode, maxRoomSpendFen: 50_000 + extra});
        for (const check of [f.inspect, () => f.advance(1000, 1, false), () => f.advance(1000, 1, true)]) {
          const current = await check();
          assert.deepEqual(current.input.本场判断.bidIndexes, [1]);
          assert.throws(() => current.authorize(1509, false), {status: 409});
          if (!extra) {
            assert.equal(current.raise, undefined);
            assert.throws(() => current.authorize(1509, true), {status: 409});
            continue;
          }
          assert.equal(current.raise?.to, 1509, current.input.本场判断.reason);
          assert.equal(current.raise.requireApproval, true);
          assert.equal(current.authorize(1509, true).growthRisk.roomRiskFen, 50_000);
        }
      }
    });
  }
}
