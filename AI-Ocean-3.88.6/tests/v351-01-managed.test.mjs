import assert from 'node:assert/strict';
import {createHmac, randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {updateAccount} from '../orgbravo/src/orgbravo/center.mjs';
import {createSpendCoverage} from '../orgbravo/src/orgbravo/center-coverage.mjs';
import {createCenterStore, flags} from '../orgbravo/src/orgbravo/center-store.mjs';
import {hasAwemes, roomGroups, visibleRooms, orderSamples, saveOrders} from '../orgbravo/src/orgbravo/center-rooms.mjs';
import {inspectCreation} from '../orgbravo/src/orgbravo/creation-client-policy.mjs';
import {createDeskOperations} from '../orgbravo/src/orgbravo/desk-ops.mjs';
import {inspectManaged, managedInstructions, managedRequest} from '../orgbravo/src/orgbravo/managed-policy.mjs';
import {createOperations} from '../orgbravo/src/orgbravo/operations.mjs';
import {decisionEvidence, roomBinding} from '../orgbravo/src/orgbravo/operations-evidence.mjs';
import {breach, roomGrowthAllowed, roomSample, sample} from '../orgbravo/src/orgbravo/risk.mjs';
import {roomPlan} from '../orgbravo/src/orgbravo/room-plan.mjs';
import {createRoster} from '../orgbravo/src/orgbravo/roster.mjs';
import {createSafety} from '../orgbravo/src/orgbravo/safety.mjs';
import {accounting} from '../orgbravo/src/orgbravo/server-orders.mjs';
import {orgbravoAppId} from '../orgbravo/src/orgbravo/spi-protocol.mjs';
import {initialPolicy, scopeOf} from '../orgbravo/src/orgbravo/team-policy.mjs';
import {createLoopbackWriter} from '../orgbravo/src/orgbravo/writer.mjs';

const day = '2026-12-18', origin = Date.parse(day + 'T11:30:00+08:00');
const accountIds = ['501', '502'], [accountId] = accountIds, device = 'local';
const roomId = '601', awemeId = 'local_351', anchorId = '701', name = '离线核算';
const goal = {targetCostFen: 600, targetOrders: 20};
const start = {action: 'start', model: 'local-sqlite', roomId, accountIds, ...goal};
const parent = {action: 'startRoom', roomId, accountIds, leaseId: '901', ...goal};
const template = {accountId, edition: 'standard', awemeId, templateId: 'test351', fingerprint: 'de'.repeat(32),
  budgetFen: 20000, bidFen: 1200, expiresAt: origin + 120_000};
const raise = {edition: 'task', id: '803', rateLimit: {from: 12, to: 13}};
const reduce = {...raise, rateLimit: {from: 12, to: 11}};
const enable = {edition: 'marketing', id: '802', enable: true, pause: false};
const {growth} = managedRequest({...start, growth: {mode: 'continuous', maxRoomSpendFen: 100000,
  maxAccountRiskFen: 80000, maxIncreaseFen: 5000, maxRoomIncreaseFen: 10000, maxAccountIncreaseFen: 10000,
  allowBid: false, allowRate: true, allowEnable: false, expiresAt: origin + 1800000,
  policyVersion: 'aa'.repeat(32), settingsVersion: 'bb'.repeat(32)}});
const limits = {roomLimitFen: 20000, accountLimitFen: 10000, maxCostFen: 2000, noOrderMinutes: 10, durationMinutes: 20};
const single = entry => ({action: 'start', model: start.model, roomId, accountId, ...goal,
  durationMinutes: 2, maxActions: 1, targets: [entry]});
const claim = (entry, leaseId) => ({action: 'claimManaged', roomId, accountId, durationMinutes: 2, maxActions: 1,
  leaseId, targets: [entry]});
const prepare = (leaseId, entry, setting) => ({action: 'prepare', requestId: '905', source: 'managed', leaseId,
  target: {roomId, accountId, edition: entry.edition, id: entry.id, ...setting}});

function setup(t, amounts, orders, detailAge) {
  let at = origin;
  const now = () => at;
  const db = new DatabaseSync(':memory:');
  const store = createCenterStore(db);
  const names = {[awemeId]: name};
  let roster = createRoster({db, now, orderNames: names});
  const groups = () => roomGroups(store.accounts(), at, names, roster.orderBinding);
  const ids = accountIds.slice(0, amounts.length);
  store.directory(ids.map(id => ({accountId: id, name: id})), at);
  function detail(account, time) {
    const ad = {awemeId, enabled: true, spendFen: 1000, paid: 2, shows: 90, clicks: 15, budgetFen: 50000,
      budgetMode: 'BUDGET_MODE_DAY', bidFen: 1200, bidField: 'cpa_bid'};
    updateAccount(store, account, 'detail', {partial: false, materials: [],
      standard: [{...ad, id: '801', projectId: '801'}],
      marketing: [{...ad, id: '802', projectId: '804', parentEnabled: true, enabled: false}],
      tasks: [{...ad, id: '803', projectId: '801', budgetMode: 'BUDGET_MODE_SET', budgetFen: 20000,
        settingType: 'RATIO', rate: 12, cpaRateOnly: true, cpaBidRate: 12, deepBidRate: null, bidField: null,
        bidFen: 1344, status: 'ADJUSTING', reasons: ['ENABLE']}]}, time, day);
  }
  function report(time, values) {
    at = time;
    for (const [i, account] of store.accounts().entries()) {
      if (time === origin) updateAccount(store, account, 'awemes', [{awemeId, name}], at, day);
      updateAccount(store, account, 'cost', 4000 + values[i], at, day);
      updateAccount(store, account, 'rooms', [{roomId, awemeId, anchorId, name, startedAt: origin - 600_000,
        status: 'LIVING', endedAt: null, reportedSpendFen: values[i]}], at, day, false);
      if (time === origin) detail(account, at - detailAge);
      store.save(account, 0);
    }
  }
  function syncOrders() {
    const batch = groups();
    const rows = batch.map(({query}) => ({...query, count: orders, partial: false, basis: {through: at, count: orders}}));
    saveOrders(store, batch, {asOf: at, partial: false, rows}, at, batch.map(row => orderSamples(row, at)));
  }
  function rebind() {
    roster = createRoster({db, now, orderNames: names, orderAnchorIds: {'705': name}});
    syncOrders();
  }
  report(at, amounts);
  syncOrders();
  const limit = {deviceId: device, principal: device, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
  const policy = initialPolicy(limit, false);
  const scopeFor = key => key === device && {...scopeOf(limit, policy, new Map()), operatorId: key, stopLossAccountIds: []};
  function snapshot(key, allowed, scope) {
    const rights = scopeFor(key);
    const visible = new Set(allowed.filter(id => rights.accountIds.includes(id)));
    const source = store.accounts();
    const rooms = visibleRooms(store, groups(), visible, names, at, true, createSpendCoverage(source, at, hasAwemes, visible));
    const accounts = source.filter(row => visible.has(row.accountId)).map(({accountId, data}) => {
      const detailOmitted = scope !== undefined && scope !== accountId;
      return {accountId, awemes: data.awemes.rows, costAt: data.cost.at, costFen: data.cost.value,
        detail: detailOmitted ? null : store.detail(accountId), detailAt: data.detail.at, detailOmitted,
        detailPartial: data.detail.partial, stale: !data.detail.at};
    });
    return {company: 'orgbravo', version: '2.0', asOf: at, rooms, accounts, controlAccountIds: rights.controlAccountIds,
      health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled: true, safetyEnabled: true}};
  }
  const write = createLoopbackWriter({appId: orgbravoAppId, now, port: 1, socketPath: '/dev/null/unused.sock'});
  const deps = {db, now, snapshot, write, readDetail: store.detail};
  const safety = createSafety({...deps, scopeFor});
  const refresh = (key, allowed, requested) => requested.filter(id => allowed.includes(id) &&
    scopeFor(key).accountIds.includes(id)).forEach(id => store.request(id, flags.detail));
  const ops = createOperations({...deps, safety, refresh, controlIdsFor: key => scopeFor(key).controlAccountIds});
  const readState = scope => snapshot(device, ids, scope);
  const secret = randomBytes(32);
  function publicView(scope) {
    const view = structuredClone(readState(scope));
    for (const room of view.rooms) {
      const identity = accounting.learningIdentity({principal: device, room, orderBinding: roster.orderBinding, at});
      const value = identity ? createHmac('sha256', secret).update(JSON.stringify(identity)).digest('hex') : null;
      Object.defineProperty(room, 'learningKey', {value});
    }
    return view;
  }
  const control = request => ops.dispatch(device, request);
  const funds = request => safety.dispatch(device, request);
  const refreshDetail = (id, previous) => {
    const account = store.accounts().find(row => row.accountId === id);
    assert.equal(account.data.detail.at, previous);
    refresh(device, ids, [id]);
    detail(account, at);
    store.save(account, flags.detail);
    return store.data(id).detail.at > previous;
  };
  t.after(async () => {
    await ops.close();
    await safety.close();
    const sent = db.prepare('SELECT count(*) AS n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n;
    db.close();
    assert.equal(sent, 0);
  });
  return {db, now, readState, publicView, control, funds, safety, report, refreshDetail, rebind, syncOrders};
}

for (const orders of [0, 1, 4]) {
  test('企业乙零消耗 ' + orders + ' 单，单户与整场成本待核，仍可降幅和暂停', t => {
    const {readState, now} = setup(t, [0, 0], orders, 0);
    const view = readState();
    const before = inspectManaged(view, single(enable), now());
    assert.equal(before.canIncrease, false);
    assert.equal(before.objects[0].允许开启, false);
    assert.equal(JSON.parse(before.input).核算实单成本分, null);
    assert.match(managedInstructions(single(enable)), /消耗.*零.*成本待核/u);
    for (const entry of [raise, {edition: 'standard', id: '801', bidLimit: {from: 1200, to: 1300}},
      {edition: 'standard', id: '801', budgetLimit: {from: 50000, to: 60000}}]) {
      assert.throws(() => inspectManaged(view, single(entry), now()), {status: 409});
    }
    assert.equal(inspectManaged(view, single(reduce), now()).objects[0].调幅方向, '下调');
    assert.throws(() => inspectCreation(view, {...template, roomId, ...goal}, now()), {status: 409});
    const plan = roomPlan(view, start, now(), [template]);
    const input = JSON.parse(plan.input);
    assert.match(plan.instructions, /消耗.*零.*成本待核/u);
    assert.equal(input.允许放量, false);
    assert.equal(input.核算实单成本分, null);
    assert.deepEqual(input.已授权模板, []);
    assert.deepEqual(input.广告户[0].当日广告[1].允许操作, []);
    assert.equal(plan.decide({text: '{"action":"pause","index":1}'}).action, 'pause');
    assert.equal(plan.decide({text: '{"action":"adjust","index":3,"rate":11}'}).entry.rateLimit.to, 11);
    assert.throws(() => plan.decide({text: '{"action":"adjust","index":3,"rate":13}'}), {status: 409});
    assert.equal(roomGrowthAllowed(roomSample(view, roomId, null, now()).state, goal), false);
  });
}

test('单户中心拒绝零消耗有单的上调、开启和新建，保留向下调控', async t => {
  const {control, funds, safety, now} = setup(t, [0], 1, 0);
  await funds({action: 'configure', roomId, accountId, ...limits});
  assert.throws(() => safety.checkCreation(device, {accountId, roomId}), {status: 409});
  await assert.rejects(control(claim(raise, '910')), {status: 409});
  await assert.rejects(control(claim(enable, '911')), {status: 409});
  await assert.rejects(control(prepare('911', enable, {enabled: true})), {status: 409});
  assert.ok((await control(claim(reduce, '912'))).leaseUntil > now());
});

test('单户正消耗且订单已覆盖，未授权整场放量仅可预留下调', async t => {
  const {readState, control, funds, safety, now} = setup(t, [1000], 2, 0);
  await funds({action: 'configure', roomId, accountId, ...limits});
  assert.equal(inspectManaged(readState(), single(reduce), now()).canIncrease, true);
  assert.throws(() => inspectManaged(readState(), single(raise), now()), {status: 409});
  assert.equal(safety.checkCreation(device, {accountId, roomId}).state.roomSpendFen, 1000);
  await assert.rejects(control(claim(raise, '919')), {status: 409});
  await control(claim(reduce, '919'));
  assert.equal((await control(prepare('919', reduce, {rate: 11}))).state, 'prepared');
  assert.equal((await control({action: 'cancel', requestId: '905'})).state, 'cancelled');
});

test('开播十分钟首次采样零单，未证实连续消耗不触发时长告警，金额达到上限仍触发', async t => {
  for (const amount of [0, 1000]) {
    const {readState, now, control} = setup(t, [amount], 0, 0);
    const view = readState();
    const {state} = sample(view, {accountId, roomId}, null, now());
    assert.equal(state.since, null);
    assert.equal(breach(state, limits), null);
    assert.equal(breach(state, {...limits, noOrderSpendFen: 1000}), amount ? 'noOrder' : null);
    assert.equal(inspectManaged(view, single(enable), now()).objects[0].允许开启, false);
    assert.equal(JSON.parse(roomPlan(view, {...start, accountIds: [accountId]}, now(), [template]).input).允许放量, false);
    await assert.rejects(control(claim(raise, '920')), {status: 409});
  }
});

test('整场中心拒绝零消耗有单的开启、上调和新建，可派生下调租约', async t => {
  const {control, funds, safety, now} = setup(t, [0, 0], 1, 0);
  await funds(parent);
  for (const entry of [enable, raise]) {
    await assert.rejects(control({...claim(entry, '910'), roomLeaseId: parent.leaseId}), {status: 409});
  }
  assert.throws(() => safety.checkCreation(device, {accountId, roomId, roomLeaseId: parent.leaseId}), {status: 409});
  assert.ok((await control({...claim(reduce, '911'), roomLeaseId: parent.leaseId})).leaseUntil > now());
});

test('同期消耗 20 元 4 单符合目标，无整场额度仍可下调和使用独立授权的关闭模板', async t => {
  const {readState, now, funds, control, safety} = setup(t, [1000, 1000], 4, 0);
  const view = readState();
  const data = JSON.parse(inspectManaged(view, single(enable), now()).input);
  assert.equal(data.核算实单成本分, 500);
  assert.equal(data.当日授权对象[0].允许开启, false);
  assert.throws(() => inspectManaged(view, single(raise), now()), {status: 409});
  assert.equal(inspectManaged(view, {...single(raise), growth, roomLeaseId: parent.leaseId}, now()).canIncrease, true);
  assert.equal(JSON.parse(inspectCreation(view, {...template, roomId, ...goal}, now()).input).核算实单成本分, 500);
  const plan = roomPlan(view, start, now(), [template]);
  assert.equal(JSON.parse(plan.input).允许放量, false);
  assert.equal(JSON.parse(plan.input).已授权模板[0].发布时开启, false);
  assert.equal(plan.decide({text: '{"action":"create","index":1}'}).template, template);
  await funds(parent);
  assert.equal(safety.checkCreation(device, {accountId, roomId, roomLeaseId: parent.leaseId}).state.roomSpendFen, 2000);
  await assert.rejects(control({...claim(raise, '915'), roomLeaseId: parent.leaseId}), {status: 409});
  assert.ok((await control({...claim(reduce, '915'), roomLeaseId: parent.leaseId})).leaseUntil > now());
});

test('两户各 10 元 4 单，20 秒同额续报保留整场基线，无放量额度时可续租和预留下调', async t => {
  const {db, readState, control, funds, report, now, safety} = setup(t, [1000, 1000], 4, 0);
  await funds(parent);
  const grant = {...single(raise), growth, roomLeaseId: parent.leaseId};
  const before = inspectManaged(readState(), grant, now());
  report(origin + 20_000, [1000, 1000]);
  const [room] = readState().rooms;
  assert.equal(room.costBasis.through, origin);
  assert.equal(room.ordersAt, origin);
  assert.deepEqual(room.spendByAccount.map(row => row.at), [now(), now()]);
  assert.equal(inspectManaged(readState(), grant, now(), before.baseline).baseline.spendSince, origin);
  assert.throws(() => inspectManaged(readState(), single(raise), now(), before.baseline), {status: 409});
  assert.throws(() => inspectManaged(readState(), {...grant, roomLeaseId: '999'}, now(), before.baseline), {status: 409});
  const increasing = {...claim(raise, '910'), roomLeaseId: parent.leaseId};
  assert.equal(safety.checkLease(device, increasing)(readState(), now()), origin);
  await assert.rejects(control(increasing), {status: 409});
  const child = {...claim(reduce, '910'), roomLeaseId: parent.leaseId};
  assert.throws(() => managedRequest({...single(raise), roomLeaseId: parent.leaseId}), {status: 400});
  assert.throws(() => managedRequest({...start, spendSince: origin}), {status: 400});
  await assert.rejects(control({...child, spendSince: origin}), {status: 400});
  await assert.rejects(control({...child, targets: [{...raise, stats: {spendSince: origin}}]}), {status: 400});
  await assert.rejects(control({...child, roomLeaseId: '999'}), {status: 409});
  await assert.rejects(control(claim(raise, '912')), {status: 409});
  assert.ok((await control(child)).leaseUntil > now());
  const since = () => JSON.parse(db.prepare('SELECT scope FROM td_managed_lease WHERE leaseId=?').get(child.leaseId).scope).targets[0].stats.spendSince;
  assert.equal(since(), origin + 20_000);
  report(origin + 30_000, [1000, 1000]);
  await control({action: 'renewManaged', leaseId: child.leaseId, roomId, accountId});
  assert.equal(since(), origin + 20_000);
  assert.equal(safety.checkLease(device, increasing)(readState(), now()), origin);
  assert.equal((await control(prepare(child.leaseId, reduce, {rate: 11}))).state, 'prepared');
  assert.equal((await control({action: 'cancel', requestId: '905'})).state, 'cancelled');
});

test('整场同户同额且订单完整，订单主播绑定变化后禁止复用父租约', async t => {
  const {readState, funds, control, rebind, report, now} = setup(t, [1000, 1000], 4, 0);
  await funds(parent);
  const grant = {...single(raise), growth, roomLeaseId: parent.leaseId};
  const before = inspectManaged(readState(), grant, now());
  assert.ok(roomBinding(before.room));
  rebind();
  report(origin + 20_000, [1000, 1000]);
  const after = readState();
  assert.notEqual(roomBinding(after.rooms[0]), roomBinding(before.room));
  assert.deepEqual(after.rooms[0].costBasis, before.room.costBasis);
  assert.throws(() => inspectManaged(after, grant, now(), before.baseline), {status: 409});
  await assert.rejects(control({...claim(raise, '913'), roomLeaseId: parent.leaseId}), {status: 409});
});

test('客户端收到的场次身份凭据更换后，同额读数不得沿用旧基线', t => {
  const {publicView, rebind, report, now} = setup(t, [1000, 1000], 4, 0);
  const grant = {...single(raise), growth, roomLeaseId: parent.leaseId};
  const before = inspectManaged(publicView(), grant, now());
  assert.match(before.room.learningKey, /^[a-f0-9]{64}$/u);
  rebind();
  report(origin + 20_000, [1000, 1000]);
  const view = publicView();
  assert.notEqual(view.rooms[0].learningKey, before.room.learningKey);
  assert.throws(() => inspectManaged(view, grant, now(), before.baseline), {status: 409});
});

test('90 秒租约到期时，明细和配对读数仍有效也不能派生子租约', async t => {
  const {funds, control, report, readState, now} = setup(t, [1000, 1000], 4, 0);
  const {leaseUntil} = await funds(parent);
  report(leaseUntil, [1000, 1000]);
  assert.equal(leaseUntil - origin, 90_000);
  assert.ok(roomSample(readState(), roomId, null, now()).state);
  await assert.rejects(control({...claim(raise, '914'), roomLeaseId: parent.leaseId}), {status: 409});
});

test('父租约续租后分户采样时间回退，旧快照不能再用于上调', async t => {
  const {funds, control, report, readState, now} = setup(t, [1000, 1000], 4, 0);
  await funds(parent);
  const grant = {...single(raise), growth, roomLeaseId: parent.leaseId};
  const before = inspectManaged(readState(), grant, now());
  report(origin + 10_000, [1000, 1000]);
  const older = readState();
  report(origin + 20_000, [1000, 1000]);
  await funds({action: 'renewRoom', roomId, accountIds, leaseId: parent.leaseId});
  const current = inspectManaged(readState(), grant, now(), before.baseline);
  assert.throws(() => inspectManaged(older, grant, now(), current.baseline), {status: 409});
  report(origin + 10_000, [1000, 1000]);
  await assert.rejects(control({...claim(raise, '918'), roomLeaseId: parent.leaseId}), {status: 409});
});

test('同额续报不能将基线传给新开的整场授权，补齐实单核算后可按新证据授权', async t => {
  const {control, report, funds, syncOrders, readState, now} = setup(t, [1000, 1000], 4, 0);
  await funds(parent);
  report(origin + 20_000, [1000, 1000]);
  await funds({action: 'stopRoom', roomId, accountIds, leaseId: parent.leaseId});
  const leaseId = '903';
  await funds({...parent, leaseId});
  await assert.rejects(control({...claim(raise, '915'), roomLeaseId: leaseId}), {status: 409});
  const grant = {...single(raise), growth, roomLeaseId: leaseId};
  assert.throws(() => inspectManaged(readState(), grant, now()), {status: 409});
  syncOrders();
  assert.equal(inspectManaged(readState(), grant, now()).baseline.spendSince, now());
  await assert.rejects(control({...claim(raise, '916'), roomLeaseId: leaseId}), {status: 409});
  assert.ok((await control({...claim(reduce, '916'), roomLeaseId: leaseId})).leaseUntil > now());
});

test('已有子租约的调幅在同额重报后增加 1 分，预留前再次拦截', async t => {
  const {control, report, funds, readState, now} = setup(t, [1000, 1000], 4, 0);
  await funds(parent);
  const grant = {...single(raise), growth, roomLeaseId: parent.leaseId};
  const prior = inspectManaged(readState(), grant, now());
  report(origin + 20_000, [1000, 1000]);
  const current = inspectManaged(readState(), grant, now(), prior.baseline);
  assert.equal(current.baseline.spendSince, origin);
  const down = {...grant, targets: [reduce]};
  const {baseline} = inspectManaged(readState(), down, now());
  await control({...claim(reduce, '917'), roomLeaseId: parent.leaseId});
  const request = prepare('917', reduce, {rate: 11});
  request.decision = decisionEvidence(baseline.context, baseline.rows[0].growth, request.target, '917', now() + 60_000);
  report(origin + 30_000, [1000, 1001]);
  const view = readState();
  assert.equal(view.rooms[0].costBasis.unmatchedSpendFen, 1);
  assert.throws(() => inspectManaged(view, grant, now(), current.baseline), {status: 409});
  await assert.rejects(control(request), {status: 409});
});

test('同额重报后首次独立授权没有已核实基线，不能沿用整场时间', async t => {
  const {control, report, funds} = setup(t, [1000, 1000], 4, 0);
  await funds(parent);
  report(origin + 20_000, [1000, 1000]);
  await funds({action: 'stopRoom', roomId, accountIds, leaseId: parent.leaseId});
  await assert.rejects(control(claim(raise, '910')), {status: 409});
  await assert.rejects(control({...claim(raise, '911'), roomLeaseId: parent.leaseId}), {status: 409});
});

for (const amounts of [[1000, 1001], [1001, 999]]) {
  test('20 秒后逐户消耗变为 ' + amounts.join('/') + ' 分，客户端与中心均拒绝沿用基线', async t => {
    const {readState, control, funds, report, now} = setup(t, [1000, 1000], 4, 0);
    await funds(parent);
    const grant = {...single(raise), growth, roomLeaseId: parent.leaseId};
    const before = inspectManaged(readState(), grant, now());
    report(origin + 20_000, amounts);
    assert.throws(() => inspectManaged(readState(), grant, now(), before.baseline), {status: 409});
    await assert.rejects(control({...claim(raise, '910'), roomLeaseId: parent.leaseId}), {status: 409});
  });
}

for (const [age, extra] of [[0, 0], [65_000, 0], [65_000, 1], [0, 1]]) {
  test('整场桌面调幅 12% 至 11%，同场 20 秒后增加 ' + extra + ' 分，明细距今 ' + (age / 1000 + 20) + ' 秒',
    {timeout: 5000}, async t => {
      const f = setup(t, [1000, 1000], 4, age);
      const steps = [];
      const nextRate = f.db.prepare(`SELECT json_object('action','adjust','index',json_extract(ad.value,'$.序号'),
        'rate',rate.value) AS text FROM json_each(?, '$.广告户[0].当日广告') AS ad,
        json_each(ad.value,'$.可选增幅百分比') AS rate
        WHERE rate.value=json_extract(ad.value,'$.增幅百分比')-1`);
      async function decide({input, signal, beforeSend}) {
        await beforeSend(signal);
        const choice = nextRate.get(input);
        f.report(origin + 20_000, [1000, 1000 + extra]);
        return {...choice};
      }
      async function send(body, signal) {
        signal.throwIfAborted();
        const request = body.request ?? body;
        steps.push(request.action);
        if (body.action === 'workspace') return {ok: true, data: await f.funds(request)};
        if (body.action === 'commit') {
          const cancelled = await f.control({action: 'cancel', requestId: body.requestId});
          assert.equal(cancelled.state, 'cancelled');
        }
        return f.control(body);
      }
      const desk = createDeskOperations({now: f.now, readState: f.publicView, send, chat: decide,
        lifetime: t.signal, preflight: f.refreshDetail});
      try {
        await desk.managed(start, t.signal);
        let status;
        do {
          await nextTurn(undefined, {signal: t.signal});
          status = (await desk.managed({action: 'status'}, t.signal)).sessions[0];
        } while (status.state === 'running' && !(extra && status.decisionStatus.phase === 'waiting' &&
          status.message.includes('本轮未提交')));
        const receipt = f.db.prepare('SELECT plan,state,sentAt FROM td_control_receipt').get();
        assert.equal(steps[0], 'startRoom');
        assert.equal(f.now(), origin + 20_000);
        assert.equal(f.readState().rooms[0].costBasis.unmatchedSpendFen, extra);
        if (extra) {
          assert.equal(status.state, 'running', status.message);
          assert.equal(status.actions, 0);
          assert.match(status.message, /本场读数已更新.*本轮未提交/u);
          assert.equal(steps.includes('prepare'), false);
          assert.equal(steps.includes('commit'), false);
          assert.equal(receipt, undefined);
          return;
        }
        assert.deepEqual(steps.filter(step => ['claimManaged', 'prepare', 'commit'].includes(step)),
          ['claimManaged', 'prepare', 'commit'], status.message);
        assert.equal(f.readState().accounts[0].detailAt, age ? f.now() : origin);
        assert.equal(JSON.parse(receipt.plan).target.rate, 11);
        assert.equal(receipt.state, 'revoked');
        assert.equal(receipt.sentAt, null);
      } finally {
        await desk.close();
      }
    });
}
