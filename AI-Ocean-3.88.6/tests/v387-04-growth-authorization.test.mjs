import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createSpendCoverage} from '../orgbravo/src/orgbravo/center-coverage.mjs';

const day = '2026-12-23', at = Date.parse(day + 'T09:00:00+08:00'), minute = 60_000, hour = 60 * minute;
const device = 'local', roomId = '387041', accountId = '387042', accountIds = [accountId], leaseId = '387043';
const awemeId = 'local_38704', anchorId = '387044', startedAt = at - 20 * minute;
const room = {roomId, accountIds, leaseId}, goal = {targetCostFen: 1000, targetOrders: 150};
const object = {accountId, roomId, edition: 'standard', id: '387045'};
const budget = {...object, budgetFen: 52_500}, bid = {...object, id: '387046', bidFen: 1530};
const before = {budgetFen: 50_000, bidFen: 1500, enabled: true, budgetMode: 'BUDGET_MODE_DAY'};
const versions = {policyVersion: 'ab'.repeat(32), settingsVersion: 'cd'.repeat(32)};
const increases = {maxIncreaseFen: 5000, maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 8000};
const managedLimits = {
  budgetFen: {...increases, maxIncreaseBps: 1000, maxValueFen: 80_000},
  bidFen: {...increases, maxIncreaseFen: 50, maxIncreaseBps: 500, maxValueFen: 3000},
};
const context = {...room, at, awemeId, anchorId, startedAt, ...versions, managedLimits};
const legacy = {...versions, ...increases, mode: 'continuous', maxRoomSpendFen: 102_500, maxAccountRiskFen: 102_500,
  allowEnable: false, allowRate: false, allowBid: true, expiresAt: at + 2 * hour};
const growth = {...legacy, autonomous: true, expiresAt: at + 12 * hour, plannedEndAt: at + 12 * hour};
const approval = {proposalId: '387047', createdAt: at, approvedAt: at, expiresAt: at + minute, accountId,
  edition: bid.edition, id: bid.id, field: 'bidFen', from: before.bidFen, to: bid.bidFen};
const bad = {status: 400}, conflict = {status: 409};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {normalizeGrowth, bindGrowth, checkGrowth} = await load('growth-authorization');
  const {managedRequest} = await load('managed-policy');

  test(company + ' 自主托管须明确开启、指定计划结束时间并限制模式及动作', () => {
    const request = {action: 'start', model: 'local', roomId, accountIds, ...goal, growth};
    assert.deepEqual(managedRequest(request).growth, growth);
    assert.deepEqual(normalizeGrowth({...growth, mode: 'shadow'}), {...growth, mode: 'shadow'});
    assert.deepEqual(normalizeGrowth(legacy), legacy);
    assert.throws(() => normalizeGrowth({...legacy, mode: 'shadow'}), bad);
    assert.throws(() => normalizeGrowth({...legacy, autonomous: true}), bad);
    for (const autonomous of [false, 'true', 1, null, undefined]) {
      assert.throws(() => normalizeGrowth({...growth, autonomous}), bad);
    }
    for (const patch of [{mode: 'first', allowBid: false}, {mode: 'manual'}, {trial: 'ab'}, {plannedEndAt: null},
      {plannedEndAt: growth.expiresAt - 1}, {allowEnable: true}, {allowRate: true}, {mode: 'shadow', allowRate: true},
      {allowBid: 'true'}, {issuedAt: at}, {maxAccountRiskFen: 0}, {maxRoomIncreaseFen: 1}, {policyVersion: ''}]) {
      assert.throws(() => managedRequest({...request, growth: {...growth, ...patch}}), bad);
    }
  });

  test(company + ' 从首次签发起计时，12 小时和北京时间零点均为最晚到期边界', () => {
    const binding = bindGrowth(growth, context);
    assert.equal(binding.issuedAt, at);
    const later = {...context, at: growth.expiresAt - 1};
    assert.deepEqual(checkGrowth(binding, later), binding);
    assert.throws(() => checkGrowth(binding, {...context, at: growth.expiresAt}), conflict);
    const over = {expiresAt: growth.expiresAt + 1, plannedEndAt: growth.expiresAt + 1};
    assert.throws(() => bindGrowth({...growth, ...over}, context), conflict);
    assert.throws(() => checkGrowth({...binding, ...over}, later), conflict);
    assert.throws(() => bindGrowth({...legacy, expiresAt: legacy.expiresAt + 1}, context), conflict);
    const midnight = Date.parse('2026-12-24T00:00:00+08:00');
    const evening = {...context, at: midnight - 2 * hour};
    const exact = {...growth, mode: 'shadow', expiresAt: midnight, plannedEndAt: midnight};
    const shadow = bindGrowth(exact, evening);
    assert.deepEqual(checkGrowth(shadow, {...context, at: midnight - 1}), shadow);
    assert.throws(() => checkGrowth(shadow, {...context, at: midnight}), conflict);
    assert.throws(() => bindGrowth({...exact, expiresAt: midnight + 1, plannedEndAt: midnight + 1}, evening), conflict);
    assert.equal(bindGrowth({...legacy, expiresAt: midnight + 1}, {...evening, at: midnight - minute}).expiresAt, midnight + 1);
  });

  test(company + ' 预算和获准提价的项目限额均须五项齐全，缺少预算不能仅凭提价权限启动', () => {
    for (const mode of ['continuous', 'shadow']) {
      const input = {...growth, mode};
      for (const missing of [undefined, {bidFen: managedLimits.bidFen}, {budgetFen: managedLimits.budgetFen}]) {
        assert.throws(() => bindGrowth(input, {...context, managedLimits: missing}), conflict);
      }
      for (const [field, rule] of Object.entries(managedLimits)) {
        for (const key of Object.keys(rule)) {
          const partial = structuredClone(managedLimits);
          delete partial[field][key];
          assert.throws(() => bindGrowth(input, {...context, managedLimits: partial}), conflict);
        }
      }
      const budgetOnly = {...context, managedLimits: {budgetFen: managedLimits.budgetFen}};
      const bound = bindGrowth({...input, allowBid: false}, budgetOnly);
      assert.throws(() => checkGrowth(bound, {...budgetOnly, target: bid, before}), conflict);
    }
  });

  test(company + ' 仅提价须明确授权，只能收紧权限，不能借已有项目预算增加权限', () => {
    for (const allowBudget of [true, null, 0, undefined, 'false']) {
      assert.throws(() => normalizeGrowth({...growth, allowBudget}), bad);
    }
    assert.throws(() => normalizeGrowth({...legacy, allowBudget: false}), bad);
    assert.throws(() => normalizeGrowth({...growth, allowBudget: false, allowBid: false}), bad);
    const onlyPrice = {...growth, allowBudget: false};
    for (const scope of [context, {...context, managedLimits: {bidFen: managedLimits.bidFen}}]) {
      const binding = bindGrowth(onlyPrice, scope);
      assert.deepEqual(checkGrowth(binding, {...scope, target: bid, before}), binding);
      assert.throws(() => checkGrowth(binding, {...scope, target: budget, before}), conflict);
      assert.deepEqual(checkGrowth(binding, {...scope, target: {...budget, budgetFen: 48_000}, before}), binding);
    }
  });

  test(company + ' 自主提价拒绝二次审批、越权动作及户组、租约或限额变动，影子禁止提交', () => {
    const bound = bindGrowth(growth, context);
    const price = {...context, target: bid, before};
    const previous = bindGrowth(legacy, context);
    const rate = {target: {...object, edition: 'task', rate: 19}, before: {rate: 20, bidFen: 1800, parentBidFen: 1500}};
    assert.deepEqual(checkGrowth(bound, price), bound);
    assert.deepEqual(checkGrowth(previous, {...price, approval}), previous);
    assert.deepEqual(checkGrowth(previous, {...context, ...rate}), previous);
    for (const change of [{approval}, {target: {...bid, bidFen: 1551}}, {target: {...object, enabled: true}},
      rate, {...rate, target: {...rate.target, rate: 22}},
      {leaseId: '1'}, {startedAt: startedAt + 1}, {anchorId: '2'}, {roomId: '3'}, {accountIds: [accountId, '4']},
      {policyVersion: '1'.repeat(64)}, {settingsVersion: '2'.repeat(64)},
      {managedLimits: {...managedLimits, bidFen: {...managedLimits.bidFen, maxIncreaseFen: 60}}}]) {
      assert.throws(() => checkGrowth(bound, {...price, ...change}), conflict);
    }
    const shadow = bindGrowth({...growth, mode: 'shadow'}, context);
    for (const target of [budget, bid, {...object, enabled: false}, {...object, budgetFen: 49_000}]) {
      assert.throws(() => checkGrowth(shadow, {...context, target, before}), conflict);
    }
  });

  test(company + ' 中心续租沿用原授权，多广告分别核实预算和提价，证据失效或额度不足即拦截', async t => {
    const {createCenterStore} = await load('center-store');
    const {updateAccount} = await load('center');
    const {hasAwemes, roomGroups, visibleRooms, saveOrders, orderSamples} = await load('center-rooms');
    const {createSafety} = await load('safety');
    const {initialPolicy, scopeOf} = await load('team-policy');
    const {operationPlan} = await load('operations-evidence');
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const limit = {deviceId: device, principal: device, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const rights = scopeOf(limit, initialPolicy(limit, false), new Map());
    const scopeFor = id => id === device && {...rights, operatorId: device};
    const orders = company === 'orgbravo', names = {[awemeId]: '本地核验'};
    let time = at;
    const groups = () => roomGroups(store.accounts(), time, names);
    function collect(n) {
      time = at + n * minute;
      const first = Math.min(n, 5), second = n - first;
      const ads = [
        {id: budget.id, spendFen: 45_000 + n * 300, shows: 500 + n * 10, paid: 60 + Math.floor(n / 2)},
        {id: bid.id, spendFen: 10_000 + first * 300 + second * 150, shows: 1000 + first * 20 + second * 8,
          paid: 20 + Math.floor(n / 2)},
      ];
      const standard = ads.map(ad => ({...before, ...ad, projectId: ad.id, awemeId, bidField: 'cpa_bid', clicks: 200}));
      const spendFen = ads[0].spendFen + ads[1].spendFen, count = ads[0].paid + ads[1].paid;
      store.directory([{accountId, name: '本地户'}], time);
      const [account] = store.accounts();
      updateAccount(store, account, 'awemes', [{awemeId, name: names[awemeId]}], time, day);
      updateAccount(store, account, 'cost', spendFen, time, day);
      updateAccount(store, account, 'rooms', [{roomId, anchorId, awemeId, startedAt, endedAt: null,
        status: 'LIVING', reportedSpendFen: spendFen, reportedPaid: count}], time, day, false);
      updateAccount(store, account, 'detail', {partial: false, standard, marketing: [], tasks: [], materials: []}, time, day);
      store.save(account, 0);
      if (!orders) return;
      const batch = groups();
      const rows = batch.map(({query}) => ({...query, count, partial: false, basis: {through: time, count}}));
      const reply = {asOf: time, refreshAt: time + 80_000, partial: false, rows};
      assert.ok(saveOrders(store, batch, reply, time, batch.map(group => orderSamples(group, time))));
    }
    function snapshot(key, ids) {
      const visible = new Set(ids.filter(id => scopeFor(key).accountIds.includes(id)));
      const source = store.accounts();
      const coverage = orders ? createSpendCoverage(source, time, hasAwemes, visible) : undefined;
      const rooms = visibleRooms(store, groups(), visible, names, time, orders, coverage);
      if (!orders) for (const row of rooms) {
        row.orderAnalysis = resolveOrderAnalysis(row, {mode: 'ad', adScope: 'account', ordersEnabled: false,
          targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, time);
        delete row.adSamples;
      }
      const accounts = source.filter(row => visible.has(row.accountId)).map(({accountId, data}) => ({
        accountId, awemes: data.awemes.rows, detail: store.detail(accountId), detailAt: data.detail.at,
        detailPartial: data.detail.partial, budgetCoverage: data.detail.budgetCoverage, stale: !data.detail.at,
        costFen: data.cost.value, costAt: data.cost.at, detailOmitted: false}));
      return {company, version: '2.0', asOf: time, accounts, rooms, controlAccountIds: scopeFor(key).controlAccountIds,
        health: {directoryReady: true, ordersEnabled: orders, directoryAt: store.verifiedAt()}};
    }
    const actions = ['disable', 'budgetFen', 'bidFen'];
    const projectPolicy = {...versions, actions, managedLimits, maxBudgetFen: 80_000, maxBidFen: 3000};
    const safety = createSafety({db, now: () => time, snapshot, scopeFor, readDetail: store.detail, projectPolicy});
    t.after(async () => {
      await safety.close();
      const receipts = db.prepare('SELECT count(*) AS n FROM td_control_receipt').get();
      db.close();
      assert.equal(receipts.n, 0);
    });
    const expiresAt = at + 10 * minute + 30_000;
    const grant = {...growth, expiresAt, plannedEndAt: at + 15 * minute};
    const start = {action: 'startRoom', ...room, ...goal, growth: grant};
    const renew = {action: 'renewRoom', ...room};
    const send = request => safety.dispatch(device, request);
    collect(0);
    for (const allowed of [['bidFen'], ['budgetFen', 'rate']]) {
      projectPolicy.actions = allowed;
      await assert.rejects(send(start), conflict);
      await assert.rejects(send({...start, growth: {...grant, mode: 'shadow'}}), conflict);
    }
    projectPolicy.actions = actions;
    assert.deepEqual((await send(start)).growth, grant);
    await assert.rejects(send({...renew, growth}), bad);
    const event = db.prepare("SELECT evidence FROM td_safety_event WHERE action='startRoom'").get();
    const saved = JSON.parse(event.evidence).growth;
    assert.deepEqual(saved, bindGrowth(grant, context));
    function authorize(target, approval) {
      const view = snapshot(device, accountIds);
      const {before} = operationPlan(view, target, 'managed', time);
      return safety.growthAuthorization(device, {target, before, leaseId: '387048', roomLeaseId: leaseId, approval});
    }
    assert.throws(() => authorize(budget), conflict);
    for (let n = 1; n <= 10; n++) {
      collect(n);
      const result = await send(renew);
      assert.equal(result.strategyHistory.at(-1).objects.length, 2);
      assert.ok(result.leaseUntil > time && result.leaseUntil <= expiresAt);
    }
    const permit = authorize(budget);
    assert.deepEqual(permit.growthAuthorization, saved);
    assert.equal(permit.growthIncreaseFen, 2500);
    assert.equal(permit.until, expiresAt);
    assert.throws(() => authorize({...budget, budgetFen: 52_501}), conflict);
    assert.equal(authorize(bid).growthIncreaseFen, 30);
    assert.throws(() => authorize(bid, {...approval, createdAt: time, approvedAt: time, expiresAt}), conflict);
    projectPolicy.actions = ['budgetFen'];
    assert.throws(() => authorize(bid), conflict);
    projectPolicy.actions = actions;
    const evidence = db.prepare("UPDATE td_safety_event SET evidence=? WHERE action='startRoom'");
    evidence.run(JSON.stringify({...JSON.parse(event.evidence), growth: {...saved, issuedAt: at + 1}}));
    assert.throws(() => authorize(budget), conflict);
    evidence.run(event.evidence);
    assert.equal(authorize(budget).until, expiresAt);
    time = expiresAt;
    assert.throws(() => authorize(budget), conflict);
    await assert.rejects(send(renew), conflict);
  });
}
