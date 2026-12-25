import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {adManagementBasis} from '../src/orgalpha/ad-management.mjs';
import {adRooms} from '../src/orgalpha/ad-knowledge.mjs';
import {awemeRows, detailRows, directoryRows, recordDetail} from '../src/orgalpha/center-reports.mjs';
import {createSnapshotGroups, roomReport, visibleRooms} from '../src/orgalpha/center-rooms.mjs';
import {createCenterStore, flags} from '../src/orgalpha/center-store.mjs';
import {inspectCreation} from '../src/orgalpha/creation-client-policy.mjs';
import {createDecisionLog} from '../src/orgalpha/decisions.mjs';
import {createDeskOperations} from '../src/orgalpha/desk-ops.mjs';
import {inspectManaged, managedDecision, managedInstructions, managedRequest} from '../src/orgalpha/managed-policy.mjs';
import {reviewManagedDecision} from '../src/orgalpha/managed.mjs';
import {createOperations} from '../src/orgalpha/operations.mjs';
import {operationPlan, roomBinding} from '../src/orgalpha/operations-evidence.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {breach, roomGrowthAllowed, roomSample, sample} from '../src/orgalpha/risk.mjs';
import {managedRoom, selectedOperation} from '../src/orgalpha/room-managed.mjs';
import {roomPlan} from '../src/orgalpha/room-plan.mjs';
import {createSafety} from '../src/orgalpha/safety.mjs';
import {orgalphaAppId} from '../src/orgalpha/spi-protocol.mjs';
import {initialPolicy, scopeOf} from '../src/orgalpha/team-policy.mjs';
import {createLoopbackWriter} from '../src/orgalpha/writer.mjs';

const at = Date.parse('2026-12-17T11:00:00+08:00');
const roomId = '28101', accountIds = ['281', '282'], [accountId] = accountIds, awemeId = 'dd_test_28';
const device = 'local28', model = 'local';
const base = {roomId, anchorId: '2801', awemeId, startedAt: at - 900_000, status: 'LIVING', endedAt: null};
const project = {edition: 'standard', id: '2811'};
const off = {edition: 'standard', id: '2812'};
const goal = {targetCostFen: 1000, targetOrders: 20};
const start = {action: 'start', model, roomId, accountIds, ...goal};
const single = {action: 'start', model, roomId, accountId, ...goal, durationMinutes: 2, maxActions: 1,
  targets: [{...off, enable: true, pause: false}]};
const policy = {roomId, accountId, roomLimitFen: 50000, accountLimitFen: 10000, maxCostFen: 1000,
  noOrderMinutes: 5, noOrderSpendFen: 1000, durationMinutes: 10};
const reply = row => ({text: JSON.stringify(row)});
const increase = reply({action: 'enable', index: 1});
const pause = {roomId, accountId, ...project, enabled: false};
const reducing = {...single, targets: [{...project, enable: false, pause: true}]};

function fixture(t, rows, adScope) {
  let stamp = at;
  const now = () => stamp;
  const db = new DatabaseSync(':memory:');
  const store = createCenterStore(db);
  const grouping = createSnapshotGroups({});
  const limit = {deviceId: device, principal: device, maxViewIds: accountIds, maxControlIds: accountIds};
  const permissions = initialPolicy(limit, false);
  const scopeFor = id => id === device && {...scopeOf(limit, permissions, new Map()), operatorId: device,
    requiresPolicy: true, stopLossAccountIds: [accountId]};
  function record(readings, time) {
    stamp = time;
    const day = beijingDay(stamp);
    store.directory(directoryRows(accountIds.map(accountId => ({accountId, company: 'orgalpha'}))), stamp);
    for (const [i, account] of store.accounts().entries()) {
      const [reportedSpendFen, reportedPaid, offset = 0] = readings[i];
      const observed = stamp - offset;
      const ad = {awemeId, budgetFen: 100000, bidFen: 1200, bidField: 'cpa_bid', budgetMode: 'BUDGET_MODE_DAY',
        spendFen: 18000, paid: 99, shows: 101, clicks: 100, enabled: true};
      const id = account.accountId;
      account.data.awemes = {at: observed, rows: awemeRows([{awemeId}])};
      account.data.rooms = {at: observed, day, ...roomReport([{...base, reportedSpendFen, reportedPaid}], account, observed, false)};
      account.data.cost = {at: observed, day, value: 18000};
      const detail = detailRows({standard: [{...ad, id: id + '1', projectId: id + '1'},
        {...ad, id: id + '2', projectId: id + '2', enabled: false}], marketing: [], tasks: [], materials: [], partial: false}, id, observed);
      account.data.detail = {at: observed, day, ...recordDetail(store, account, day, observed, detail)};
      store.save(account, flags.rooms | flags.detail);
    }
  }
  function snapshot(id, ids, detailScope) {
    const access = scopeFor(id);
    const allowed = new Set(ids.filter(key => access.accountIds.includes(key)));
    const data = store.snapshotAccounts();
    const rooms = visibleRooms(store, grouping(data, stamp), allowed, {}, stamp, false);
    for (const room of rooms) {
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope, ordersEnabled: false}, stamp);
      delete room.adSamples;
    }
    const accounts = data.filter(row => allowed.has(row.accountId)).map(({accountId, data}) => {
      const detailOmitted = detailScope !== undefined && detailScope !== accountId;
      return {accountId, awemes: data.awemes.rows, costFen: data.cost.value, costAt: data.cost.at, detailAt: data.detail.at,
        detail: detailOmitted ? null : store.detail(accountId), detailOmitted, detailPartial: false, stale: false};
    });
    return {company: 'orgalpha', version: '2.0', asOf: stamp, accounts, rooms,
      controlAccountIds: access.controlAccountIds.filter(key => allowed.has(key)),
      health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled: false, safetyEnabled: true}};
  }
  record(rows, stamp);
  t.after(() => db.close());
  return {db, store, now, record, scopeFor, permissions, snapshot, view: () => snapshot(device, accountIds)};
}

test('整场和单户只用同期归因付费，日报、历史实单字段均不能替换，金额按原始分值比较', t => {
  const f = fixture(t, [[2100, 2, 5000], [900, 1]], 'account');
  const view = f.view(), [room] = view.rooms;
  assert.equal(room.partial, true);
  assert.equal(room.orderCount, null);
  assert.equal(roomBinding(room), adRooms(f.db, view, accountIds, at).get(roomId).binding);
  assert.equal(managedRoom(view, start, undefined, at), room);
  const grant = managedRequest(single);
  const checked = inspectManaged(view, grant, at);
  assert.deepEqual(checked.totals, [3000, 3]);
  assert.equal(checked.baseline.basis.costFen, 1000);
  assert.equal(checked.canIncrease, true);
  assert.equal(checked.objects[0].允许开启, false);
  assert.throws(() => managedDecision(increase, grant, checked, checked), {status: 409});
  assert.deepEqual(operationPlan(view, {roomId, accountId, ...off, enabled: true}, 'trial', at).layers, ['project']);
  const plan = roomPlan(view, start, at, []);
  const input = JSON.parse(plan.input);
  assert.deepEqual([input.本场归因付费次数, input.本场消耗分, input.本场付费成本分, input.允许放量], [3, 3000, 1000, false]);
  assert.doesNotMatch([plan.input, plan.instructions, checked.input, managedInstructions(grant)].join(''), /实单|订单|orderCount|当日平台归因付费数/u);
  assert.throws(() => plan.decide(reply({action: 'enable', index: 2})), {status: 409});
  const choice = plan.decide(reply({action: 'pause', index: 1}));
  assert.deepEqual(selectedOperation({...start, leaseId: '199'}, {view, at}, choice).before.totals, [3000, 3]);
  Object.assign(room, {orderCount: 9999, sessionSpendFen: 999999, ordersAt: at, costBasis: {spendFen: 1, orderCount: 9999}});
  assert.deepEqual(inspectManaged(view, grant, at).totals, checked.totals);
  f.record([[2101, 2], [900, 1]], at + 1000);
  const later = f.view();
  const expensive = inspectManaged(later, grant, f.now(), checked.baseline);
  assert.equal(expensive.baseline.basis.costFen, 1000);
  assert.equal(expensive.canIncrease, false);
  assert.equal(breach(sample(later, policy, null, f.now()).state, policy), 'cost');
  assert.throws(() => managedDecision(increase, grant, checked, expensive));
});

test('零付费不推算成本，达到阈值只允许降量，付费更新后重新计时', t => {
  const f = fixture(t, [[1300, 0], [1100, 0]], 'account');
  const view = f.view();
  const first = sample(view, policy, null, at).state;
  assert.equal(first.accountSpendFen, 1300);
  assert.equal(first.roomSpendFen, 2400);
  assert.equal(breach(first, policy), 'noOrder');
  const plan = roomPlan(view, start, at, []);
  assert.equal(JSON.parse(plan.input).本场付费成本分, null);
  assert.equal(roomGrowthAllowed(roomSample(view, roomId, null, at).state, goal), false);
  assert.deepEqual(plan.decide(reply({action: 'pause', index: 1})).target, pause);
  assert.throws(() => plan.decide(reply({action: 'enable', index: 2})));
  assert.throws(() => plan.decide(reply({action: 'bid', index: 1, bidFen: 1500})));
  assert.equal(plan.decide(reply({action: 'bid', index: 1, bidFen: 1000})).target.bidFen, 1000);
  f.record([[1300, 2], [1100, 1]], at + 1000);
  const next = sample(f.view(), policy, first, f.now()).state;
  assert.equal(breach(next, policy), null);
  assert.equal(next.since, null);
  assert.equal(roomGrowthAllowed(roomSample(f.view(), roomId, null, f.now()).state, {...goal, targetOrders: 3}), false);
  f.record([[2300, 2], [1100, 1]], at + 2000);
  const more = sample(f.view(), policy, next, f.now()).state;
  assert.equal(breach(more, {...policy, maxCostFen: 2000}), 'noOrder');
  assert.equal(breach(more, {...policy, roomLimitFen: 3400}), 'roomLimit');
  assert.equal(breach(more, {...policy, accountLimitFen: 2300}), 'accountLimit');
});

test('拒绝跨公司、跨场、不同窗、失效授权、过期证据及非整场来源', t => {
  const f = fixture(t, [[2000, 2], [900, 1]], 'account');
  const changed = [
    view => { view.company = 'orgbravo'; }, view => { view.demo = true; },
    view => { view.rooms[0].company = 'orgbravo'; }, view => { view.rooms[0].adEligible = false; },
    view => { view.rooms[0].reportRegressed = true; }, view => { view.rooms[0].status = 'PAUSE'; },
    view => { view.rooms[0].orderAnalysis.source = 'crm'; }, view => { view.rooms[0].orderAnalysis.scope = 'window'; },
    view => { view.rooms[0].orderAnalysis.scope = 'none'; }, view => { view.rooms[0].orderAnalysis.through--; },
    view => { view.rooms[0].orderAnalysis.from++; }, view => { view.rooms[0].orderAnalysis.covered--; },
    view => { view.rooms[0].orderAnalysis.costFen++; }, view => { view.rooms[0].spendByAccount.pop(); },
    view => { view.rooms[0].spendByAccount[0].fen++; }, view => { view.rooms[0].spendByAccount[0].at -= 60001; },
    view => { view.rooms.push({...view.rooms[0], roomId: '298'}); }, view => { view.rooms[0].observedAt++; },
    view => { view.accounts[1].company = 'orgbravo'; }, view => { view.accounts[1].awemes = [{awemeId, valid: false}]; },
    view => { view.health.collectorError = true; }, view => { view.health.directoryAt -= 300000; },
  ];
  for (const alter of changed) {
    const view = f.view();
    alter(view);
    assert.equal(adManagementBasis(view, view.rooms[0], at), null, String(alter));
    assert.throws(() => inspectManaged(view, single, at));
    assert.throws(() => operationPlan(view, pause, 'managed', at));
    assert.equal(sample(view, policy, null, at).state, undefined);
  }
  const view = f.view();
  assert.throws(() => inspectManaged(view, single, at + 120000));
  assert.equal(roomSample(view, roomId, null, at + 120000).code, 'stale');
  f.permissions.controlIds = [accountId];
  assert.throws(() => roomPlan(f.view(), start, at, []), {status: 403});
  assert.equal(inspectManaged(f.view(), single, at).canIncrease, false);
  f.permissions.viewIds = [accountId];
  assert.equal(f.view().rooms[0].orderAnalysis.source, 'none');
  assert.throws(() => inspectManaged(f.view(), single, at));
});

test('同一份整场金额只计一次，不能作为各户独立止损金额', t => {
  const f = fixture(t, [[3000, 3], [3000, 3]], 'room');
  const view = f.view();
  const plan = roomPlan(view, start, at, []);
  const data = JSON.parse(plan.input);
  assert.equal(data.本场消耗分, 3000);
  assert.equal(data.本场归因付费次数, 3);
  assert.deepEqual(data.广告户.map(row => row.本场消耗分), [null, null]);
  assert.equal(roomSample(view, roomId, null, at).state.roomSpendFen, 3000);
  assert.equal(sample(view, policy, null, at).code, 'stale');
});

test('分析期间新读数触发重新判断，同时间矛盾回执和付费回退不能执行', t => {
  const f = fixture(t, [[2000, 2], [1000, 1]], 'account');
  const view = f.view();
  const before = inspectManaged(view, reducing, at);
  const prior = sample(view, policy, null, at).state;
  const a = view.rooms[0].orderAnalysis;
  Object.assign(a, {count: 4, costFen: 750});
  assert.throws(() => inspectManaged(view, reducing, at, before.baseline));
  assert.equal(sample(view, policy, prior, at).code, 'stale');
  f.record([[2000, 3], [1000, 1]], at + 1000);
  const current = inspectManaged(f.view(), reducing, f.now(), before.baseline);
  assert.deepEqual(reviewManagedDecision(reply({action: 'pause', index: 1}), reducing, before, current), {decision: null, outdated: true});
  f.record([[2000, 1], [1000, 1]], at + 2000);
  assert.throws(() => inspectManaged(f.view(), reducing, f.now(), current.baseline));
});

async function services(f, action) {
  const {db, now, scopeFor, snapshot, store} = f;
  const guard = createServer();
  guard.listen(0, '127.0.0.1');
  await once(guard, 'listening');
  const write = createLoopbackWriter({now, port: guard.address().port, socketPath: '/dev/null/dd-28.sock', appId: orgalphaAppId});
  const safety = createSafety({db, now, scopeFor, snapshot, write, readDetail: store.detail});
  const ops = createOperations({db, now, snapshot, safety, write, readDetail: store.detail,
    controlIdsFor: id => scopeFor(id).controlAccountIds,
    refresh: (id, allowed, keys) => keys.filter(key => allowed.includes(key) && scopeFor(id).accountIds.includes(key))
      .forEach(key => store.request(key, flags.detail))});
  const signal = new AbortController().signal;
  const control = request => ops.dispatch(device, request);
  const desk = createDeskOperations({now, lifetime: signal, send: control, readState: scope => snapshot(device, accountIds, scope)});
  try {
    await action({desk: request => desk.operation(request, signal), control, safety, funds: request => safety.dispatch(device, request)});
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n, 0);
  } finally {
    await desk.close();
    await ops.close();
    await safety.close();
    await guard[Symbol.asyncDispose]();
  }
}

test('本机与中心联查手动开关、预算和出价，撤销后不能再次确认，撤权立即拒绝', async t => {
  const f = fixture(t, [[2000, 2], [1000, 1]], 'account');
  await services(f, async ({desk, control}) => {
    for (const change of [{enabled: false}, {budgetFen: 89000}, {bidFen: 1300}]) {
      const target = {roomId, accountId, ...project, ...change};
      const receipt = await desk({action: 'prepare', target});
      assert.equal(receipt.state, 'prepared');
      assert.equal(receipt.source, 'manual');
      assert.equal(receipt.route, 'api');
      const {requestId} = receipt;
      assert.equal((await desk({action: 'cancel', requestId})).state, 'cancelled');
      await assert.rejects(desk({action: 'confirm', requestId, confirmParentId: null}), {status: 409});
    }
    assert.equal((await desk({action: 'history', accountId})).rows.length, 3);
    f.permissions.controlIds = [];
    await assert.rejects(desk({action: 'prepare', target: pause}), {status: 403});
    await assert.rejects(control({action: 'history', accountId}), {status: 403});
  });
});

test('整场授权、单户精确授权和受限操作使用真实 SQLite 租约，权限变动撤回原请求', async t => {
  const f = fixture(t, [[2000, 2], [1000, 1]], 'account');
  await services(f, async ({control, funds, safety}) => {
    const lease = {roomId, accountIds, leaseId: '900'};
    const claim = {action: 'claimManaged', roomId, accountId, roomLeaseId: lease.leaseId,
      leaseId: '901', targets: reducing.targets, durationMinutes: 2, maxActions: 1};
    await assert.rejects(funds({action: 'startRoom', ...lease, ...goal, accountIds: [accountId]}), {status: 409});
    f.permissions.managedIds = [accountId];
    await assert.rejects(funds({action: 'startRoom', ...lease, ...goal}), {status: 403});
    f.permissions.managedIds = accountIds;
    assert.equal((await funds({action: 'startRoom', ...lease, ...goal})).leaseUntil, at + 90000);
    await assert.rejects(control({action: 'prepare', source: 'manual', target: pause, requestId: '910'}), {status: 409});
    await assert.rejects(control({...claim, targets: single.targets}), {status: 409});
    assert.equal((await control(claim)).leaseUntil, at + 90000);
    const request = {action: 'prepare', source: 'managed', leaseId: claim.leaseId, requestId: '911'};
    const target = {roomId, accountId, ...off, enabled: true};
    await assert.rejects(control({...request, target}), {status: 409});
    assert.equal((await control({...request, target: pause})).state, 'prepared');
    f.permissions.managedIds = [accountId];
    safety.tick();
    assert.equal(safety.roomAccounts(at).size, 0);
    assert.equal((await control({action: 'review', requestId: request.requestId})).state, 'cancelled');
    await assert.rejects(funds({action: 'renewRoom', ...lease}), {status: 409});
  });
});

test('独立暂停仅限已授权账户和对象，撤销后成本超限只拦截后续自动操作', async t => {
  const f = fixture(t, [[2000, 2], [1000, 1]], 'account');
  await services(f, async ({funds, safety}) => {
    await funds({action: 'configure', ...policy});
    const request = {action: 'grant', ...pause, projectId: project.id, budgetFen: 100000, limitFen: 5000, durationMinutes: 5};
    await assert.rejects(funds({...request, enabled: true}), {status: 400});
    await assert.rejects(funds({...request, accountId: accountIds[1]}), {status: 403});
    const granted = await funds(request);
    assert.equal(granted.grants[0].status, 'armed');
    await funds({action: 'revoke', grantId: granted.grants[0].grantId});
    f.record([[4000, 2], [1000, 1]], at + 1000);
    safety.tick();
    const list = await funds({action: 'list'});
    assert.equal(list.grants[0].status, 'revoked');
    assert.equal(list.policies[0].status, 'blocked');
    assert.equal(list.alerts[0].code, 'cost');
    assert.match(list.alerts[0].message, /归因付费成本/u);
  });
});

test('决策记录与创建预览共用同场付费数字，拒绝错记及未经同意的跨户引用', t => {
  const f = fixture(t, [[2000, 2], [1000, 1]], 'account');
  const view = f.view();
  const [room] = view.rooms;
  const log = createDecisionLog({db: f.db, scope: roomBinding(room), now: f.now});
  const event = {room, accountId: null, ...goal, paidCount: 3, sessionSpendFen: 3000, phase: 'hold', action: 'hold',
    edition: null, requestId: null, id: null, previous: null, next: null};
  log.record(event);
  assert.throws(() => log.record({...event, paidCount: 99}));
  assert.equal(log.read(view, roomId).records[0].paidCount, 3);
  assert.throws(() => managedRequest({...single, crossAccount: true}));
  assert.equal(managedRequest({...start, history: true, crossAccount: true}).crossAccount, true);
  const preview = inspectCreation(view, {...start, accountId, awemeId, edition: 'standard', budgetFen: 30000, bidFen: 1200}, at);
  assert.equal(JSON.parse(preview.input).本场归因付费次数, 3);
});

test('整场汇总允许核实整场授权内单次下调，独立分户策略不可用，提交前原读数失效即拦截', async t => {
  const f = fixture(t, [[3000, 3], [3000, 3]], 'room');
  await services(f, async ({control, funds, safety}) => {
    await assert.rejects(funds({action: 'configure', ...policy}), {status: 409});
    const lease = {roomId, accountIds, leaseId: '810'};
    await funds({action: 'startRoom', ...lease, ...goal, targetOrders: 3});
    const claim = {action: 'claimManaged', roomId, accountId, roomLeaseId: lease.leaseId,
      leaseId: '811', targets: single.targets, durationMinutes: 2, maxActions: 1};
    await assert.rejects(control(claim), {status: 409});
    await control({...claim, targets: [{...project, bidLimit: {from: 1200, to: 1100}}]});
    const target = {roomId, accountId, ...project, bidFen: 1100};
    const receipt = await control({action: 'prepare', target, requestId: '812', source: 'managed', leaseId: claim.leaseId});
    assert.equal(receipt.state, 'prepared');
    const row = f.db.prepare('SELECT plan FROM td_control_receipt WHERE requestId=?').get(receipt.requestId);
    const plan = JSON.parse(row.plan);
    assert.deepEqual(plan.adEvidence, {from: base.startedAt, through: at, spendFen: 3000, count: 3});
    f.store.atomic(() => safety.guard(device, plan));
    f.record([[3100, 4], [3100, 4]], at + 1000);
    assert.throws(() => f.store.atomic(() => safety.guard(device, plan)), {status: 409});
    assert.equal((await control({action: 'cancel', requestId: receipt.requestId})).state, 'cancelled');
    await funds({action: 'stopRoom', ...lease});
  });
});

test('中心未开放调控时手动与托管都不产生预留或发送记录', async t => {
  const f = fixture(t, [[2000, 2], [1000, 1]], 'account');
  const {db, now, store, scopeFor, snapshot} = f;
  const safety = createSafety({db, now, scopeFor, snapshot, readDetail: store.detail});
  const ops = createOperations({db, now, safety, snapshot, controlIdsFor: id => scopeFor(id).controlAccountIds,
    readDetail: store.detail, refresh: store.request, write: null});
  try {
    const rights = await safety.dispatch(device, {action: 'list'});
    assert.equal(rights.permissions.stopLossEnabled, false);
    assert.deepEqual(rights.permissions.stopLossAccountIds, []);
    await assert.rejects(ops.dispatch(device, {action: 'prepare', target: pause, source: 'manual', requestId: '212'}), {status: 503});
    await assert.rejects(ops.dispatch(device, {action: 'claimManaged', roomId, accountId, leaseId: '215',
      maxActions: 1, durationMinutes: 2, targets: [{...project, enable: false, pause: true}]}), {status: 409});
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM td_control_receipt').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM td_managed_lease').get().n, 0);
  } finally {
    await ops.close();
    await safety.close();
  }
});

test('本场零消耗即使有归因付费也不可放量，日报正消耗不能补入', t => {
  const f = fixture(t, [[0, 1], [0, 1]], 'account');
  const view = f.view();
  const state = roomSample(view, roomId, null, at).state;
  assert.equal(state.roomSpendFen, 0);
  assert.equal(state.counters.paidCount, 2);
  assert.equal(roomGrowthAllowed(state, goal), false);
  const managed = inspectManaged(view, managedRequest(single), at);
  assert.equal(managed.canIncrease, false);
  assert.equal(managed.baseline.basis.costFen, null);
  assert.equal(JSON.parse(roomPlan(view, start, at, []).input).允许放量, false);
});

test('标准版连带开启父项目须手动确认，启用兄弟单元和托管代开均被禁止', t => {
  const f = fixture(t, [[2000, 2], [1000, 1]], 'account');
  const view = f.view();
  const {marketing} = view.accounts[0].detail;
  const unit = {projectId: '5001', awemeId, enabled: false, parentEnabled: false, parentDeliveryType: 'NORMAL'};
  marketing.push({...unit, id: '5002'}, {...unit, id: '5003'});
  const target = {roomId, accountId, edition: 'marketing', id: '5002', enabled: true};
  const plan = operationPlan(view, target, 'manual', at);
  assert.deepEqual(plan.layers, ['promotion', 'project']);
  assert.equal(plan.parentRequired, true);
  assert.throws(() => operationPlan(view, target, 'managed', at));
  marketing[1].enabled = true;
  assert.throws(() => operationPlan(view, target, 'manual', at));
});

test('任务调幅核对父项目与原值，单次托管调整不得超过五个百分点', t => {
  const view = fixture(t, [[2000, 2], [1000, 1]], 'account').view();
  const {tasks} = view.accounts[0].detail;
  tasks.push({id: '5004', projectId: project.id, enabled: true, status: 'ADJUSTING', reasons: [], budgetFen: 30000,
    budgetMode: 'BUDGET_MODE_SET', bidFen: 1440, bidField: null, settingType: 'RATIO', rate: 20, cpaBidRate: 20,
    deepBidRate: null, cpaRateOnly: true});
  const target = {roomId, accountId, edition: 'task', id: '5004', rate: 25};
  assert.throws(() => operationPlan(view, target, 'managed', at), /核实有限预算/u);
  Object.assign(tasks[0], {spendFen: 1000, paid: 1});
  assert.deepEqual(operationPlan(view, target, 'managed', at).layers, ['task']);
  assert.throws(() => operationPlan(view, {...target, rate: 26}, 'managed', at));
  tasks[0].cpaBidRate = 15;
  assert.throws(() => operationPlan(view, target, 'managed', at));
});

test('只保留本户可见权限，整场授权不完整时桌面和中心均拒绝手动预备', async t => {
  const f = fixture(t, [[2000, 2], [1000, 1]], 'account');
  f.permissions.viewIds = [accountId];
  f.permissions.controlIds = [accountId];
  await services(f, async ({desk, control}) => {
    assert.equal(f.view().rooms[0].adEligible, false);
    await assert.rejects(desk({action: 'prepare', target: pause}), {status: 409});
    await assert.rejects(control({action: 'prepare', requestId: '333', source: 'manual', target: pause}),
      /授权归属/u);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM td_control_receipt').get().n, 0);
  });
});
