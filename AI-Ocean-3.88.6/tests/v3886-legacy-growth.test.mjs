import assert from 'node:assert/strict';
import {backup, DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {managedUsage} from '../tools/managed-usage.mjs';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createSpendCoverage} from '../orgbravo/src/orgbravo/center-coverage.mjs';

const day = '2026-12-24', start = Date.parse(day + 'T10:00:00+08:00');
const roomId = '3886501', accountId = '3886502', accountIds = [accountId], id = '3886503';
const awemeId = 'legacy_growth_05', names = {[awemeId]: '本地核实'};
const device = 'desk_01', other = 'desk_02', leaseId = '3886504', roomLeaseId = '3886505';
const room = {roomId, accountIds, leaseId: roomLeaseId};
const ad = {edition: 'standard', id}, paused = {...ad, id: '3886506'};
const enable = {...paused, enable: true, pause: false}, pause = {...ad, enable: false, pause: true};
const raise = {...ad, budgetLimit: {from: 50_000, to: 52_500}};
const reduce = {...ad, budgetLimit: {from: 50_000, to: 49_000}};
const goal = {targetCostFen: 1000, targetOrders: 100};
const startRoom = {action: 'startRoom', ...room, ...goal};
const grant = {action: 'start', model: 'local', roomId, ...goal};
const single = entry => ({...grant, accountId, targets: [entry], maxActions: 1, durationMinutes: 2});
const claim = {action: 'claimManaged', roomId, accountId, leaseId, maxActions: 1, durationMinutes: 2};
const reply = (action, index) => ({text: JSON.stringify({action, index})});
const unlimited = {budgetMode: 'BUDGET_MODE_INFINITE', budgetFen: null};
const versions = {policyVersion: 'd1'.repeat(32), settingsVersion: 'c1'.repeat(32)};
const caps = {maxIncreaseFen: 5000, maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 10_000};
const rule = {...caps, maxIncreaseBps: 1000, maxValueFen: 80_000};
const policy = {...versions, actions: ['enable', 'disable', 'budgetFen', 'bidFen'], maxBudgetFen: 80_000, maxBidFen: 3000,
  managedLimits: {budgetFen: rule, bidFen: {...rule, maxValueFen: 3000}}};
const growth = {...versions, ...caps, mode: 'continuous', maxRoomSpendFen: 90_000, maxAccountRiskFen: 60_000,
  allowBid: true, allowRate: false, allowEnable: false, expiresAt: start + 1_800_000};
const conflict = {status: 409};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {roomGroups, visibleRooms, saveOrders, orderSamples, hasAwemes} = await load('center-rooms');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {managedRequest, inspectManaged, managedDecision} = await load('managed-policy');
  const {roomPlan} = await load('room-plan');
  const {selectedOperation} = await load('room-managed');
  const {decisionEvidence, operationPlan} = await load('operations-evidence');
  const {growthRisk, growthUsage} = await load('growth-risk');
  const {managedAmounts} = await load('managed-amounts');
  const orders = company === 'orgbravo';
  const createCore = (await load('ocean-core'))[orders ? 'createOrgbravoCore' : 'createOrgalphaCore'];

  function session(t, projectPolicy) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const devices = new Map([device, other].map(deviceId => {
      const limit = {deviceId, principal: deviceId, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
      return [deviceId, {...scopeOf(limit, initialPolicy(limit, false), new Map()), operatorId: deviceId}];
    }));
    const scopeFor = key => devices.get(key);
    let at = start;
    const now = () => at;
    const groups = () => roomGroups(store.accounts(), at, names);
    function collect(minute, off, project, readings) {
      at = start + minute * 60_000;
      const spendFen = readings?.spendFen ?? 45_000 + 300 * minute;
      const count = readings?.count ?? 60 + Math.floor(minute / 2);
      const base = {id, projectId: id, awemeId, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, spendFen,
        shows: 500 + 10 * minute, clicks: 200, paid: count, bidField: 'cpa_bid', bidFen: 1500, enabled: true};
      const standard = [{...base, ...project},
        {...base, id: paused.id, projectId: paused.id, spendFen: 0, paid: 0, enabled: false, ...off}];
      store.directory([{accountId, name: '本地户'}], at);
      const [row] = store.accounts();
      updateAccount(store, row, 'awemes', [{awemeId, name: names[awemeId]}], at, day);
      updateAccount(store, row, 'cost', spendFen, at, day);
      updateAccount(store, row, 'rooms', [{roomId, awemeId, anchorId: '3886507', startedAt: start - 1_200_000,
        endedAt: null, status: 'LIVING', reportedSpendFen: spendFen, reportedPaid: count}], at, day, false);
      updateAccount(store, row, 'detail', {standard, marketing: [], tasks: [], materials: [], partial: false}, at, day);
      store.save(row, 0);
      if (!orders) return;
      const batch = groups();
      const rows = batch.map(({query}) => ({...query, count, partial: false, basis: {through: at, count}}));
      assert.ok(saveOrders(store, batch, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at,
        batch.map(group => orderSamples(group, at))));
    }
    function snapshot(key, ids) {
      const rights = scopeFor(key);
      const visible = new Set(ids.filter(id => rights.accountIds.includes(id)));
      const source = store.accounts();
      const coverage = orders ? createSpendCoverage(source, at, hasAwemes, visible) : undefined;
      const rooms = visibleRooms(store, groups(), visible, names, at, orders, coverage);
      if (!orders) for (const item of rooms) {
        item.orderAnalysis = resolveOrderAnalysis(item, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
        delete item.adSamples;
      }
      const accounts = source.filter(row => visible.has(row.accountId)).map(({accountId, data}) => ({
        accountId, awemes: data.awemes.rows, costAt: data.cost.at, costFen: data.cost.value, detail: store.detail(accountId),
        detailAt: data.detail.at, budgetCoverage: data.detail.budgetCoverage, stale: !data.detail.at,
        detailPartial: data.detail.partial, detailOmitted: false}));
      return {company, version: '2.0', asOf: at, rooms, accounts, controlAccountIds: rights.controlAccountIds,
        health: {ordersEnabled: orders, directoryReady: true, directoryAt: store.verifiedAt(), safetyEnabled: true}};
    }
    const {write, reconciliation} = createCore({projectPolicy: projectPolicy ?? null, socketPath: '/dev/null/offline.sock'});
    const deps = {db, snapshot, now, readDetail: store.detail, write, reconciliation, projectPolicy};
    const safety = createSafety({...deps, scopeFor});
    const ops = createOperations({...deps, safety, deviceExpiresAt: null, controlIdsFor: key => scopeFor(key).controlAccountIds,
      refresh: (key, ids, requested) => requested.filter(id => ids.includes(id) && scopeFor(key).accountIds.includes(id))
        .forEach(id => store.request(id, flags.detail))});
    const amounts = projectPolicy && managedAmounts(db, projectPolicy, null);
    const read = () => {
      const view = snapshot(device, accountIds);
      if (amounts) view.health.managedPolicy = amounts.project(view, device);
      return view;
    };
    t.after(async () => {
      await ops.close();
      await safety.close();
      const sent = db.prepare('SELECT count(*) AS n FROM td_control_receipt WHERE sentAt IS NOT NULL').get();
      db.close();
      assert.equal(sent.n, 0);
    });
    collect(0);
    return {db, now, collect, read, safety, ops};
  }

  test(company + ' 单户成本达标仍不可自动开启，拒绝限额缺失、无上限和有限预算三种旧请求', async t => {
    const {collect, read, now, ops, db} = session(t);
    for (const [minute, settings] of [[1, unlimited], [2, {budgetFen: null}], [3, {}]]) {
      collect(minute, settings, undefined, {spendFen: 48_000, count: 60});
      const request = managedRequest(single(enable));
      const view = read();
      const checked = inspectManaged(view, request, now());
      if (settings.budgetFen === null) {
        const opening = {roomId, accountId, ...paused, enabled: true};
        for (const source of ['managed', 'trial']) {
          assert.throws(() => operationPlan(view, opening, source, now()), /核实有限预算/u);
        }
      }
      assert.equal(checked.canIncrease, true);
      assert.equal(JSON.parse(checked.input)[orders ? '核算实单成本分' : '本场付费成本分'], 800);
      assert.equal(checked.objects[0].允许开启, false);
      assert.throws(() => managedDecision(reply('enable', 1), request, checked, checked), conflict);
      await assert.rejects(ops.dispatch(device, {...claim, targets: [enable]}), conflict);
      await assert.rejects(ops.dispatch(device, {...claim, targets: [pause, enable]}), conflict);
    }
    for (const entry of [raise, {...ad, bidLimit: {from: 1500, to: 1510}}]) {
      assert.throws(() => inspectManaged(read(), single(entry), now()), conflict);
      await assert.rejects(ops.dispatch(device, {...claim, targets: [entry]}), conflict);
    }
    for (const scope of [{}, {...growth, expiresAt: now()}]) {
      assert.throws(() => inspectManaged(read(), {...single(raise), growth: scope, roomLeaseId}, now()), conflict);
    }
    const bid = {...ad, bidLimit: {from: 1500, to: 1510}};
    assert.throws(() => inspectManaged(read(), {...single(bid), growth: {...growth, allowBid: false}, roomLeaseId}, now()), conflict);
    assert.equal(db.prepare('SELECT count(*) n FROM td_managed_lease').get().n, 0);
    assert.equal(managedUsage(db).leases.singleShare, null);
    assert.equal(db.prepare('SELECT count(*) n FROM td_control_receipt').get().n, 0);
  });

  test(company + ' 未声明整场额度的旧租约只保留授权降险，第二台设备不能抢占或复用', async t => {
    const {read, now, safety, ops, db} = session(t);
    const plan = roomPlan(read(), {...grant, accountIds}, now(), []);
    assert.equal(JSON.parse(plan.input).允许放量, false);
    assert.throws(() => plan.decide(reply('enable', 2)), conflict);
    assert.throws(() => plan.decide({text: '{"action":"budget","index":1,"budgetFen":52500}'}), conflict);
    const {target} = plan.decide(reply('pause', 1));
    assert.equal(target.enabled, false);
    await safety.dispatch(device, startRoom);
    const child = {...claim, roomLeaseId};
    for (const entry of [enable, raise]) {
      await assert.rejects(ops.dispatch(device, {...child, targets: [entry]}), conflict);
    }
    await ops.dispatch(device, {...child, targets: [pause]});
    const prepare = {action: 'prepare', requestId: '3886508', source: 'managed', leaseId, target};
    await assert.rejects(ops.dispatch(other, prepare), conflict);
    await assert.rejects(ops.dispatch(other, {...child, leaseId: '3886509', targets: [pause]}), conflict);
    assert.equal((await ops.dispatch(device, prepare)).state, 'prepared');
    assert.equal((await ops.dispatch(device, {action: 'cancel', requestId: prepare.requestId})).state, 'cancelled');
    assert.equal((await ops.dispatch(device, {action: 'review', requestId: prepare.requestId})).state, 'cancelled');
    await safety.dispatch(device, {action: 'stopRoom', ...room});
    await ops.dispatch(device, {...claim, leaseId: '3886510', targets: [reduce]});
    const input = single(reduce), checked = inspectManaged(read(), input, now());
    const adjustment = managedDecision(reply('adjust', 1), input, checked, checked);
    const ticket = await ops.dispatch(device, {...prepare, requestId: '3886511', leaseId: '3886510', target: adjustment.target});
    assert.equal(ticket.state, 'prepared');
    const dir = mkdtempSync(join(tmpdir(), 'usage-'));
    t.after(() => rmSync(dir, {force: true, recursive: true}));
    const file = join(dir, 'snapshot.sqlite');
    await backup(db, file);
    const before = readFileSync(file);
    const output = execFileSync(process.execPath, [join(import.meta.dirname, '../tools/managed-usage.mjs'), file], {encoding: 'utf8'});
    assert.deepEqual(readFileSync(file), before);
    const report = JSON.parse(output);
    assert.equal(report.clientVersionUsage, null);
    assert.deepEqual(report.leases, {total: 2, single: 1, room: 1, unknown: 0, singleShare: 0.5});
    assert.deepEqual(report.devices, {total: 1, single: 1, room: 1, both: 1});
    for (const secret of [device, roomId, accountId, awemeId]) assert.equal(output.includes(secret), false);
  });

  test(company + ' 父项目不限额、余额耗尽或任务自身不限额时，试投和提价均不能放行', t => {
    const {read, now, db} = session(t);
    const view = read(), [live] = view.rooms, {detail} = view.accounts[0];
    const [parent] = detail.standard;
    const task = {...parent, id: '3886512', status: 'ADJUSTING', reasons: ['ENABLE'], settingType: 'ABSOLUTE',
      rate: null, cpaBidRate: null, deepBidRate: null, cpaRateOnly: false,
      budgetMode: 'BUDGET_MODE_SET', budgetFen: 20_000, spendFen: 500};
    detail.tasks.push(task);
    const key = {roomId, accountId, id: task.id, edition: 'task'};
    const target = {...key, bidFen: 1510};
    const {receipts} = growthUsage(db, {...live, at: now()});
    const risk = () => growthRisk({view, room: live, growth, receipts, at: now(), target, before: task});
    assert.equal(risk().allowed, true);
    assert.equal(operationPlan(view, target, 'managed', now()).layers.length, 1);
    for (const [item, change] of [[parent, unlimited], [parent, {budgetFen: null}], [parent, {budgetFen: parent.spendFen}],
      [task, unlimited], [task, {spendFen: null}], [task, {budgetFen: task.spendFen}]]) {
      const saved = {...item};
      Object.assign(item, change);
      assert.equal(risk().allowed, false);
      assert.throws(() => operationPlan(view, target, 'managed', now()));
      task.enabled = false;
      task.status = 'UNADJUSTED';
      task.reasons = ['DISABLE'];
      assert.throws(() => operationPlan(view, {...key, enabled: true}, 'trial', now()));
      Object.assign(task, {enabled: true, status: 'ADJUSTING', reasons: ['ENABLE']});
      Object.assign(item, saved);
    }
    Object.assign(task, {enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE']});
    assert.deepEqual(operationPlan(view, {...key, enabled: true}, 'trial', now()).layers, ['task']);
    Object.assign(task, {enabled: true, status: 'ADJUSTING', reasons: ['ENABLE']});
    Object.assign(detail.standard[1], unlimited, {enabled: true});
    assert.equal(risk().allowed, false);
  });

  test(company + ' 明确整场授权、双窗口核算、在投余额和项目限额齐全时保留上调', async t => {
    const {collect, read, now, safety, ops, db} = session(t, policy);
    let lease = await safety.dispatch(device, {...startRoom, growth});
    for (let n = 1; n <= 10; n++) {
      collect(n);
      lease = await safety.dispatch(device, {action: 'renewRoom', ...room});
    }
    const view = read();
    const input = managedRequest({...grant, accountIds, growth});
    const plan = roomPlan(view, input, now(), [], lease.strategyHistory);
    const candidate = JSON.parse(plan.input).本轮候选.find(row => row.to > row.from);
    assert.equal(candidate.to, raise.budgetLimit.to);
    const choice = plan.decide({text: JSON.stringify({candidateId: candidate.id}), assessment: {
      reason: 'orders', hold: {spendFen: 3000, orders: 5}, chosen: {spendFen: 3150, orders: 6}, review: 'next'}});
    const {exact, before, result} = selectedOperation({...input, leaseId: roomLeaseId}, {view, at: now()}, choice);
    assert.deepEqual(managedDecision(result, exact, before, before).target, choice.target);
    const child = {...claim, roomLeaseId, targets: exact.targets};
    await assert.rejects(ops.dispatch(other, child), conflict);
    assert.equal((await ops.dispatch(device, child)).decisionRequired, true);
    const decision = decisionEvidence(before.baseline.context, before.baseline.rows[0].growth, choice.target, leaseId, now() + 60_000);
    const ticket = await ops.dispatch(device, {action: 'prepare', source: 'managed', target: choice.target,
      leaseId, decision, requestId: '3886513'});
    assert.equal(ticket.state, 'prepared');
    const {plan: saved} = db.prepare('SELECT plan FROM td_control_receipt WHERE requestId=?').get(ticket.requestId);
    assert.equal(JSON.parse(saved).growthIncreaseFen, 2500);
  });
}
