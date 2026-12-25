import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as drain, setTimeout as delay} from 'node:timers/promises';
import {adBinding} from '../orgalpha/src/orgalpha/ad-management.mjs';
import {createCenter, updateAccount} from '../orgalpha/src/orgalpha/center.mjs';
import {createCenterStore, flags} from '../orgalpha/src/orgalpha/center-store.mjs';
import {parseServerJson} from '../orgalpha/src/orgalpha/client-validation.mjs';
import {createDeskOperations} from '../orgalpha/src/orgalpha/desk-ops.mjs';
import {createOrgalphaCore} from '../orgalpha/src/orgalpha/ocean-core.mjs';
import {createOcean} from '../orgalpha/src/orgalpha/ocean.mjs';
import {createCoreRead} from '../orgalpha/src/orgalpha/ocean-transport.mjs';
import {createOperations} from '../orgalpha/src/orgalpha/operations.mjs';
import {createSafety} from '../orgalpha/src/orgalpha/safety.mjs';
import {initialPolicy, scopeOf} from '../orgalpha/src/orgalpha/team-policy.mjs';
import {managedReadiness} from '../orgalpha/src/orgalpha/web/desk.js';

const day = '2026-12-23', origin = Date.parse(day + 'T12:00:00+08:00');
const deviceId = 'desk', accountId = '388101', accountIds = [accountId], other = '388102';
const roomId = '388103', awemeId = 'host_3881', anchorId = '388104', id = '388105';
const room = {roomId, accountIds, leaseId: '388106'}, goal = {targetCostFen: 2000, targetOrders: 50};
const claim = {action: 'claimManaged', roomId, accountId, roomLeaseId: room.leaseId, leaseId: '388107',
  durationMinutes: 2, maxActions: 1, targets: [{edition: 'standard', id, enable: false, pause: true}]};
const live = {roomId, anchorId, awemeId, status: 'LIVING', startedAt: origin - 600_000, endedAt: null,
  reportedSpendFen: 5000, reportedPaid: 2};
const versions = {policyVersion: 'ab'.repeat(32), settingsVersion: 'cd'.repeat(32)};
const limits = {maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 4000};
const projectPolicy = {...versions, actions: ['disable', 'budgetFen'], maxBudgetFen: 100_000, maxBidFen: 0,
  managedLimits: {budgetFen: {...limits, maxValueFen: 100_000, maxIncreaseBps: 1000}}};
const growth = {...versions, ...limits, autonomous: true, mode: 'continuous', allowBid: false, allowRate: false,
  allowEnable: false, maxRoomSpendFen: 80_000, maxAccountRiskFen: 60_000,
  expiresAt: origin + 3_600_000, plannedEndAt: origin + 3_600_000};
const grant = {action: 'start', roomId, accountIds, ...goal, model: 'local-sqlite'};
const wire = value => parseServerJson(Buffer.from(JSON.stringify(value)));

async function open(t, autonomous = false) {
  let at = origin;
  const now = () => at;
  const db = new DatabaseSync(':memory:');
  const store = createCenterStore(db);
  const ids = [accountId, other];
  store.directory(ids.map(accountId => ({accountId, name: '本地户'})), at);
  function collect(elapsed, changes, {owner = accountId, issues = [], dailyFen = 6000, withDetail = true} = {}) {
    at = origin + elapsed;
    for (const account of store.accounts()) {
      const active = owner === account.accountId;
      const handle = active ? awemeId : 'offline_' + account.accountId;
      updateAccount(store, account, 'awemes', [{awemeId: handle, name: '本地主播'}], at, day);
      updateAccount(store, account, 'cost', dailyFen, at, day);
      updateAccount(store, account, 'rooms', active ? [{...live, ...changes}] : [], at, day, false);
      if (!withDetail) {
        store.save(account, flags.awemes | flags.cost | flags.rooms);
        continue;
      }
      const project = {id, projectId: id, awemeId: handle, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
        budgetFen: 50_000, bidFen: 1000, bidField: 'cpa_bid', spendFen: dailyFen, paid: 2, shows: 200, clicks: 20};
      updateAccount(store, account, 'detail', {settingsAt: at, materialsAt: at, issues, partial: !!issues.length,
        standard: active ? [project] : [], marketing: [], tasks: [], materials: []}, at, day);
      store.save(account, flags.awemes | flags.cost | flags.rooms | flags.detail | flags.verifiedDetail);
    }
  }
  collect(0, {}, {owner: null});
  const ocean = createOcean({get: createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
  const center = createCenter({db, now, ocean, adScope: 'account',
    managedAccounts: time => new Set([...ops.managedAccounts(deviceId, time), ...safety.roomAccounts(time)]),
    monitoredAccounts: time => safety.monitoredAccounts(time)});
  const limit = {deviceId, principal: deviceId, deviceExpiresAt: null, maxViewIds: ids, maxControlIds: ids};
  const policy = initialPolicy(limit, false);
  const scopeFor = key => key === deviceId && {...scopeOf(limit, policy, new Map()), operatorId: deviceId};
  const {write, reconciliation} = createOrgalphaCore({projectPolicy: autonomous ? projectPolicy : null,
    socketPath: '/dev/null/offline.sock'});
  const deps = {db, now, snapshot: center.snapshot, readDetail: store.detail, write, reconciliation,
    deviceExpiresAt: null, ...(autonomous && {projectPolicy})};
  const safety = createSafety({...deps, scopeFor});
  const ops = createOperations({...deps, safety, refresh: center.refresh, controlIdsFor: key => scopeFor(key).controlAccountIds});
  const funds = body => safety.dispatch(deviceId, body);
  const control = body => ops.dispatch(deviceId, body);
  const lease = () => db.prepare('SELECT * FROM td_safety_room_lease WHERE roomId=?').get(roomId);
  function readState(scope) {
    const view = center.snapshot(deviceId, ids, scope);
    view.controlAccountIds = scopeFor(deviceId).managedAccountIds;
    view.health.safetyEnabled = true;
    return wire(view);
  }
  const commands = [], details = [], deliveries = new EventEmitter();
  const desk = createDeskOperations({now, lifetime: t.signal,
    async readState(scope, signal) {
      signal.throwIfAborted();
      const state = readState(scope);
      if (scope !== 'summary') {
        details.push(state);
        await once(deliveries, 'ready', {signal});
      }
      return state;
    },
    async send(body, signal) {
      signal.throwIfAborted();
      commands.push(body.request ?? body);
      if (body.action === 'workspace') return wire({ok: true, data: await funds(body.request)});
      return control(body);
    }});
  t.after(async () => {
    await desk.close();
    await ops.close();
    await safety.close();
    await center.close();
    const receipts = db.prepare('SELECT requestId,sentAt FROM td_control_receipt').all();
    db.close();
    assert.deepEqual(receipts, []);
    assert.ok(Object.values(ocean.readStats().paths).every(path => path.requests === 0));
  });
  await center.tick();
  collect(0, {});
  const active = () => {
    const state = readState('summary');
    return desk.activeRooms({state, visible: new Map(state.rooms.map(row => [row.roomId, row])),
      controls: new Set(state.controlAccountIds)});
  };
  const status = async () => (await desk.managed({action: 'status'}, t.signal)).sessions[0];
  async function until(condition) {
    for (;;) {
      const row = await status();
      if (condition(row)) return row;
      assert.equal(row.state, 'running', row.message);
      await delay(10, undefined, {signal: t.signal});
    }
  }
  return {center, store, collect, lease, readState, control, commands, details, status, until, active, stop: () => desk.stopRoom(roomId),
    revoke() { policy.managedIds = []; }, deliver: () => deliveries.emit('ready'),
    start: () => funds({action: 'startRoom', ...room, ...goal, ...(autonomous && {growth})}),
    renew: () => funds({action: 'renewRoom', ...room}),
    manage: () => desk.managed(autonomous ? {...grant, growth} : grant, t.signal)};
}

const regression = {reportedSpendFen: 4800};
const since = origin + 30_000;
const operation = {roomId, accountId, leaseId: claim.leaseId};

function assertReport(view, fen, at) {
  assert.equal(view.reportRegressed, undefined);
  assert.equal(view.reportHold, undefined);
  assert.equal(view.reportHoldBinding, undefined);
  assert.equal(view.reportHoldZeros, undefined);
  assert.equal(view.observedAt, at);
  assert.deepEqual(view.spendByAccount, [{accountId, fen, at}]);
  assert.equal(view.sessionSpendFen, fen);
  assert.equal(view.spendComplete, true);
  assert.equal(view.orderAnalysis.source, 'ad');
  assert.equal(view.orderAnalysis.through, at);
  assert.equal(view.orderAnalysis.spendFen, fen);
  assert.equal(view.orderAnalysis.count, live.reportedPaid);
  assert.equal(view.orderAnalysis.costFen, Math.round(fen / live.reportedPaid));
  assert.doesNotMatch(view.orderAnalysis.reason, /回退|暂缓/u);
}

function assertLease(f, leaseId, at, fen) {
  const lease = f.lease();
  assert.equal(lease.leaseId, leaseId);
  assert.equal(lease.renewedAt, at);
  assert.equal(lease.leaseUntil, at + 90_000);
  const sample = JSON.parse(lease.sample);
  assert.equal(sample.reportHold, undefined);
  assert.equal(sample.roomSpendFen, fen);
  assert.equal(sample.counters.spendFen, fen);
  assert.equal(sample.counters['cost' + accountId], fen);
  assert.equal(sample.counters['at' + accountId], at);
  assert.equal(sample.counters.through, at);
  return sample;
}

async function renewRoom(f, at, fen) {
  const renewal = await f.renew();
  assert.equal(renewal.reportHold, undefined);
  assert.equal(renewal.leaseId, room.leaseId);
  assert.equal(renewal.leaseUntil, at + 90_000);
  assertReport(f.readState('summary').rooms[0], fen, at);
  return assertLease(f, room.leaseId, at, fen);
}

function assertChecking(session) {
  assert.equal(session.state, 'running');
  assert.equal(session.reportHold, undefined);
  assert.doesNotMatch(session.message, /回退|暂缓/u);
  assert.equal(session.decisionStatus.phase, 'checking');
  assert.equal(session.decisionStatus.lastDecisionAt, null);
  assert.equal(session.actions, 0);
}

async function claimAndRelease(f, at) {
  const lease = await f.control(claim);
  assert.equal(lease.leaseId, claim.leaseId);
  assert.equal(lease.leaseUntil, at + 90_000);
  assert.equal((await f.control({action: 'releaseManaged', ...operation})).leaseUntil, null);
}

test('企业甲累计消耗回退后沿用最高值，按新读数续租并可领取操作，超过最高值后正常更新', async t => {
  const f = await open(t);
  const binding = adBinding(f.readState().rooms[0]);
  assert.ok(binding);
  assert.equal((await f.start()).reportHold, undefined);
  f.collect(30_000, regression);
  const [view] = f.readState('summary').rooms;
  assert.equal(adBinding(view), binding);
  await renewRoom(f, since, 5000);
  await claimAndRelease(f, since);
  f.collect(65_000, {reportedSpendFen: 4999});
  await renewRoom(f, origin + 65_000, 5000);
  f.collect(95_000, {reportedSpendFen: 5100});
  await renewRoom(f, origin + 95_000, 5100);
  assert.ok((await f.control({...claim, leaseId: '388108'})).leaseUntil > origin + 95_000);
});

for (const reportedSpendFen of [4800, 0]) {
  test('企业甲累计消耗回退到 ' + reportedSpendFen + ' 分后，中心能以最高值新开整场托管', async t => {
    const f = await open(t);
    f.collect(30_000, {reportedSpendFen});
    assertReport(f.readState('summary').rooms[0], 5000, since);
    const started = await f.start();
    assert.equal(started.reportHold, undefined);
    assert.equal(started.leaseId, room.leaseId);
    assert.equal(started.leaseUntil, since + 90_000);
    assertLease(f, room.leaseId, since, 5000);
    await claimAndRelease(f, since);
  });

  test('企业甲累计消耗回退到 ' + reportedSpendFen + ' 分后，本机能以最高值新开整场托管', {timeout: 12_000}, async t => {
    const f = await open(t);
    f.collect(30_000, {reportedSpendFen});
    await f.manage();
    const session = await f.until(() => f.details.length === 1);
    assertChecking(session);
    assertReport(f.details[0].rooms[0], 5000, since);
    assertLease(f, f.commands[0].leaseId, since, 5000);
    assert.equal(f.active()[0].runId, session.runId);
  });
}

test('企业甲连续回退超过 90 秒，中心按每次续租时间延长原租约，继续跟踪新高', async t => {
  const f = await open(t);
  await f.start();
  for (const elapsed of [30_000, 75_000, 119_999, 120_000, 121_000]) {
    f.collect(elapsed, regression);
    await renewRoom(f, origin + elapsed, 5000);
  }
  await claimAndRelease(f, origin + 121_000);
  f.collect(122_000, {reportedSpendFen: 5100});
  await renewRoom(f, origin + 122_000, 5100);
  f.collect(123_000, {reportedSpendFen: 0});
  await renewRoom(f, origin + 123_000, 5100);
});

test('企业甲回退期间缺少续租心跳，补报消耗不能恢复已过期的整场授权', async t => {
  const f = await open(t);
  await f.start();
  f.collect(30_000, regression);
  await renewRoom(f, since, 5000);
  f.collect(120_000, regression);
  await assert.rejects(f.renew(), {status: 409});
  assert.equal(f.lease(), undefined);
  f.collect(121_000, {reportedSpendFen: 5100});
  await assert.rejects(f.renew(), {status: 409});
});

test('企业甲消耗降至零时归因付费增加，中心按最高消耗和最新付费次数核算', async t => {
  const f = await open(t);
  await f.start();
  f.collect(30_000, {reportedSpendFen: 0, reportedPaid: 3});
  assert.equal((await f.renew()).reportHold, undefined);
  const sample = assertLease(f, room.leaseId, since, 5000);
  assert.equal(sample.counters.paidCount, 3);
  const {orderAnalysis} = f.readState('summary').rooms[0];
  assert.equal(orderAnalysis.source, 'ad');
  assert.equal(orderAnalysis.count, 3);
  assert.equal(orderAnalysis.spendFen, 5000);
  assert.equal(orderAnalysis.costFen, 1667);
  assert.equal(orderAnalysis.through, since);
});

for (const [label, change] of [
  ['下播', f => f.collect(40_000, {...regression, status: 'END', endedAt: origin + 40_000})],
  ['换人', f => {
    f.collect(39_000, {}, {owner: null});
    f.collect(40_000, {...regression, anchorId: '388109'});
    const [current] = f.readState().rooms;
    assert.equal(current.anchorId, '388109');
    assert.equal(current.sessionSpendFen, 4800);
  }],
  ['换户', f => {
    f.collect(40_000, regression, {owner: other});
    const [current] = f.readState().rooms;
    assert.deepEqual(current.accountIds, [other]);
    assert.deepEqual(current.spendByAccount, [{accountId: other, fen: 4800, at: origin + 40_000}]);
  }],
  ['撤权', f => f.revoke()],
  ['缺归因付费', f => f.collect(40_000, {...regression, reportedPaid: undefined})],
  ['归因付费回退', f => f.collect(40_000, {...regression, reportedPaid: 1})],
  ['缺本场消耗', f => f.collect(40_000, {reportedSpendFen: undefined})],
  ['广告明细不完整', f => f.collect(40_000, regression, {issues: ['standardOwner']})],
]) {
  test('企业甲消耗回退后' + label + '，中心立即收回整场租约', async t => {
    const f = await open(t);
    await f.start();
    f.collect(30_000, regression);
    await renewRoom(f, since, 5000);
    change(f);
    await assert.rejects(f.renew(), {status: 409});
    assert.equal(f.lease(), undefined);
  });

  test('企业甲消耗回退后' + label + '，本机核验失败立即停止', {timeout: 12_000}, async t => {
    const f = await open(t);
    await f.manage();
    await f.until(() => f.details.length === 1);
    f.collect(30_000, regression);
    assertChecking(f.active()[0]);
    change(f);
    assert.deepEqual(f.active(), []);
    await drain();
    assert.equal((await f.status()).state, 'error');
    assert.equal(f.lease(), undefined);
    assert.equal(f.commands.at(-1).action, 'stopRoom');
  });
}

test('企业甲回退续租不中断本机在途读取，明细临近过期时原会话正常重读', {timeout: 12_000}, async t => {
  const f = await open(t);
  await f.manage();
  const first = await f.until(() => f.details.length === 1);
  assert.equal(f.details[0].rooms[0].orderAnalysis.spendFen, 5000);
  const {leaseId} = f.lease();
  f.collect(30_000, regression);
  const ongoing = await f.until(() => f.lease()?.renewedAt === since);
  assertChecking(ongoing);
  assert.equal(ongoing.runId, first.runId);
  assert.deepEqual(ongoing.decisionStatus, first.decisionStatus);
  assertLease(f, leaseId, since, 5000);
  assert.equal(f.active()[0].runId, first.runId);
  f.collect(60_000, regression);
  assertChecking(await f.until(() => f.lease()?.renewedAt === origin + 60_000));
  assert.equal(f.details.length, 1);
  assertLease(f, leaseId, origin + 60_000, 5000);
  f.collect(85_000, {reportedSpendFen: 5200});
  assert.equal(f.deliver(), true);
  await drain();
  const next = await f.status();
  assert.equal(next.actions, 0);
  assert.match(next.message, /即将过期/u);
  assert.equal(next.nextAt, origin + 90_000);
  f.collect(90_000, {reportedSpendFen: 5200});
  const resumed = await f.until(() => f.details.length === 2);
  assertReport(f.details[1].rooms[0], 5200, origin + 90_000);
  assert.equal(resumed.runId, first.runId);
  assertChecking(resumed);
  assertLease(f, leaseId, origin + 90_000, 5200);
  assert.ok(f.commands.every(({action}) => ['startRoom', 'renewRoom'].includes(action)));
});

test('企业甲消耗回退后工作台保持就绪，手动停止托管后仍可正常监控', {timeout: 12_000}, async t => {
  const f = await open(t);
  const clock = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', timeStyle: 'medium'}).format;
  function inspect(mode, session, now) {
    const {rooms: [room], accounts, asOf} = f.readState('summary');
    return managedReadiness({room, accounts: accounts.filter(a => room.accountIds.includes(a.accountId)).map(account => ({account})),
      now, asOf, midnight: origin - 12 * 3600_000, checks: [], clock, mode, job: session, session});
  }
  await f.manage();
  await f.until(() => f.details.length === 1);
  f.collect(30_000, regression);
  const [ongoing] = f.active();
  assertChecking(ongoing);
  const managed = inspect('managed', ongoing, since);
  assert.equal(managed.ready, 1);
  assert.equal(managed.rows[0].status, 'ready');
  assert.equal(managed.rows[0].reason, '数据就绪');
  assert.doesNotMatch(managed.state, /回退|暂缓|等待期限/u);
  assert.doesNotMatch(inspect('managed', ongoing, since + 90_000).state, /回退|暂缓|等待期限/u);
  assert.equal(managed.progress.phase, 'checking');
  await f.stop();
  assert.deepEqual(f.active(), []);
  const monitor = inspect('monitor', null, since);
  assert.match(monitor.state, /普通监控/u);
  assert.equal(monitor.ready, 1);
  assert.equal(monitor.rows[0].reason, '数据就绪');
  f.collect(60_000, {reportedSpendFen: 5200});
  const recovered = inspect('monitor', null, origin + 60_000);
  assert.equal(recovered.ready, 1);
  assert.doesNotMatch(recovered.rows[0].reason, /回退/u);
});

test('企业甲自主整场消耗回退不改变放量授权，原操作租约可续期且不超过申请期限', async t => {
  const f = await open(t, true);
  assert.deepEqual((await f.start()).growth, growth);
  assert.equal((await f.control(claim)).leaseUntil, origin + 90_000);
  const original = JSON.parse(f.lease().sample).growth;
  const renew = {action: 'renewManaged', ...operation};
  f.collect(30_000, regression);
  assert.deepEqual((await renewRoom(f, since, 5000)).growth, original);
  assert.equal((await f.control(renew)).leaseUntil, origin + 120_000);
  f.collect(60_000, {reportedSpendFen: 5100});
  assert.deepEqual((await renewRoom(f, origin + 60_000, 5100)).growth, original);
  assert.equal((await f.control(renew)).leaseUntil, origin + 120_000);
  assert.equal((await f.control({action: 'releaseManaged', ...operation})).leaseUntil, null);
  await assert.rejects(f.control(renew), {status: 409});
  assert.ok((await f.control({...claim, leaseId: '388108'})).leaseUntil > origin + 60_000);
});

test('企业甲本机持续回退超过 90 秒仍正常续租，原决策期限与整场授权不变', {timeout: 12_000}, async t => {
  const f = await open(t, true);
  await f.manage();
  const first = await f.until(() => f.details.length === 1);
  const {leaseId} = f.lease();
  for (const elapsed of [30_000, 60_000]) {
    f.collect(elapsed, regression);
    assertChecking(f.active()[0]);
    assertChecking(await f.until(() => f.lease()?.renewedAt === origin + elapsed));
    assertLease(f, leaseId, origin + elapsed, 5000);
  }
  f.collect(85_000, regression);
  assert.equal(f.deliver(), true);
  await drain();
  f.collect(90_000, regression);
  await f.until(() => f.details.length === 2);
  assertReport(f.details[1].rooms[0], 5000, origin + 90_000);
  f.collect(119_999, regression);
  assertChecking(f.active()[0]);
  f.collect(120_000, regression);
  const renewed = await f.until(() => f.lease()?.renewedAt === origin + 120_000);
  assertChecking(renewed);
  assertLease(f, leaseId, origin + 120_000, 5000);
  f.collect(125_000, {reportedSpendFen: 0});
  const [ongoing] = f.active();
  assertChecking(ongoing);
  assert.equal(ongoing.runId, first.runId);
  assert.deepEqual(ongoing.growth, growth);
  assert.deepEqual(ongoing.decisionStatus, first.decisionStatus);
  assert.ok(f.commands.every(({action}) => ['startRoom', 'renewRoom'].includes(action)));
});

test('企业甲实报消耗降至零，仍按同户同场最高值核算、续租和领取操作', async t => {
  const f = await open(t);
  await f.start();
  f.collect(30_000, {reportedSpendFen: 0});
  await renewRoom(f, since, 5000);
  await claimAndRelease(f, since);
  f.collect(60_000, {reportedSpendFen: 5000});
  await renewRoom(f, origin + 60_000, 5000);
  assertReport(f.readState().rooms[0], 5000, origin + 60_000);
});

const refreshIds = [accountId, other], dailyFen = 30_000;
const dipAt = origin + 34_950;
const peakFen = 28_992;

async function queuedRefresh(t, actor, desktop = false) {
  const f = await open(t, true);
  f.collect(1000, {reportedSpendFen: peakFen}, {dailyFen});
  if (desktop) {
    await f.manage();
    await f.until(() => f.details.length === 1);
  } else await f.start();
  assert.equal(f.center.refresh(actor, refreshIds, refreshIds, {coalesce: true}).ok, true);
  f.collect(34_950, {reportedSpendFen: 28_953}, {dailyFen, withDetail: false});
  const {accounts, rooms: [current]} = f.readState('summary');
  const row = accounts.find(item => item.accountId === accountId);
  assert.equal(dipAt - row.detailAt, 33_950);
  assert.equal(row.detailPartial, false);
  assert.deepEqual(row.detailIssues, []);
  assert.equal(row.stale, false);
  assertReport(current, peakFen, dipAt);
  const pending = new Map(f.store.accounts().map(item => [item.accountId, item.pending]));
  assert.ok(pending.get(accountId) & (flags.detail | flags.verifiedDetail));
  assert.equal(pending.get(other), flags.detail);
  assert.equal(accounts.find(item => item.accountId === other).stale, true);
  return f;
}

for (const actor of [deviceId, 'admin']) {
  test('企业甲整场托管期间' + (actor === deviceId ? '本机' : '另一管理员') + '刷新多户，原明细有效时消耗回退仍可续租并领取操作', async t => {
    const f = await queuedRefresh(t, actor);
    await renewRoom(f, dipAt, peakFen);
    await claimAndRelease(f, dipAt);
    f.collect(50_000, {reportedSpendFen: 29_010}, {dailyFen});
    await renewRoom(f, origin + 50_000, 29_010);
    assert.ok((await f.control({...claim, leaseId: '388108'})).leaseUntil > origin + 50_000);
  });
}

test('企业甲整场刷新排队后发生写入失效，再次合并刷新不能恢复旧明细', async t => {
  const f = await queuedRefresh(t, 'admin');
  assert.equal(f.center.invalidate({accountId}).ok, true);
  assert.equal(f.center.refresh(deviceId, refreshIds, refreshIds, {coalesce: true}).ok, true);
  f.collect(36_000, {reportedSpendFen: 28_955}, {dailyFen, withDetail: false});
  const current = f.store.accounts().find(row => row.accountId === accountId);
  assert.ok(current.pending & flags.detail);
  const row = f.readState('summary').accounts.find(item => item.accountId === accountId);
  assert.equal(row.stale, true);
  assert.equal(row.detailAt, origin + 1000);
  await assert.rejects(f.renew(), {status: 409});
  assert.equal(f.lease(), undefined);
  await assert.rejects(f.control(claim), {status: 409});
});

test('企业甲回退期间刷新排队，原明细满 90 秒拒绝新操作授权，满 120 秒拒绝整场续租', async t => {
  const f = await queuedRefresh(t, 'admin');
  await renewRoom(f, dipAt, peakFen);
  const read = elapsed => {
    f.collect(elapsed, {reportedSpendFen: 0}, {dailyFen, withDetail: false});
    const row = f.readState('summary').accounts.find(item => item.accountId === accountId);
    assert.equal(row.detailAt, origin + 1000);
    return row;
  };
  assert.equal(read(91_000).stale, false);
  await renewRoom(f, origin + 91_000, peakFen);
  await assert.rejects(f.control(claim), {status: 409, message: /明细.*90 秒/u});
  assert.equal(read(120_999).stale, false);
  await renewRoom(f, origin + 120_999, peakFen);
  assert.equal(read(121_000).stale, true);
  await assert.rejects(f.renew(), {status: 409});
  assert.equal(f.lease(), undefined);
  await assert.rejects(f.control(claim), {status: 409});
});

test('企业甲整场刷新排队期间明细确实缺失，不能用排队状态代替原始明细', async t => {
  const f = await queuedRefresh(t, 'admin');
  const current = f.store.accounts().find(row => row.accountId === accountId);
  f.store.clearDetail(accountId);
  current.data.detail = {};
  f.store.save(current, 0);
  const row = f.readState(accountId).accounts.find(item => item.accountId === accountId);
  assert.equal(row.detail, null);
  assert.equal(row.detailAt, null);
  assert.equal(row.stale, true);
  await assert.rejects(f.renew(), {status: 409});
  assert.equal(f.lease(), undefined);
  await assert.rejects(f.control(claim), {status: 409});
});

test('企业甲另一管理员刷新后，明细排队中的消耗回退不中断本机核验和续租', {timeout: 12_000}, async t => {
  const f = await queuedRefresh(t, 'admin', true);
  const {leaseId} = f.lease();
  const [ongoing] = f.active();
  assertChecking(ongoing);
  const confirmed = await f.until(() => f.lease()?.renewedAt === dipAt);
  assertChecking(confirmed);
  assert.equal(confirmed.runId, ongoing.runId);
  assertLease(f, leaseId, dipAt, peakFen);
  assert.equal(f.details.length, 1);
  assert.equal(f.store.accounts().find(row => row.accountId === accountId).pending, flags.detail);
  assert.ok(f.commands.every(({action}) => ['startRoom', 'renewRoom'].includes(action)));
});

test('企业甲合并刷新排队时只剩明细时间戳，SQLite 明细行已丢失，中心拒绝续租', async t => {
  const f = await queuedRefresh(t, 'admin');
  assert.equal(f.store.clearDetail(accountId).changes, 1);
  assert.equal(f.store.data(accountId).detail.settingsAt, origin + 1000);
  const row = f.readState(accountId).accounts.find(item => item.accountId === accountId);
  assert.equal(row.detail, null);
  assert.equal(row.detailAt, null);
  assert.equal(row.stale, true);
  assert.equal(f.readState('summary').accounts.find(item => item.accountId === accountId).stale, true);
  await assert.rejects(f.renew(), {status: 409});
  assert.equal(f.lease(), undefined);
  await assert.rejects(f.control(claim), {status: 409});
});

test('企业甲消耗回退期间多次合并普通刷新，保留排队明细并按最高消耗续租整场与操作授权', async t => {
  const f = await queuedRefresh(t, 'admin');
  const queued = () => f.store.accounts().find(item => item.accountId === accountId);
  const {revision} = queued();
  assert.equal(queued().pending, flags.detail);
  await renewRoom(f, dipAt, peakFen);
  assert.equal((await f.control(claim)).leaseUntil, dipAt + 90_000);
  for (const [actor, elapsed, currentFen] of [[deviceId, 50_000, 28_980], ['admin', 72_000, 28_991]]) {
    assert.equal(f.center.refresh(actor, refreshIds, refreshIds, {coalesce: true}).ok, true);
    f.collect(elapsed, {reportedSpendFen: currentFen}, {dailyFen, withDetail: false});
    assert.equal(queued().pending, flags.detail);
    assert.equal(queued().revision, revision);
    await renewRoom(f, origin + elapsed, peakFen);
    const renewed = await f.control({action: 'renewManaged', ...operation});
    assert.equal(renewed.leaseId, claim.leaseId);
    assert.equal(renewed.leaseUntil, Math.min(origin + elapsed + 90_000, dipAt + 120_000));
    assert.equal(queued().pending, flags.detail);
    assert.equal(queued().revision, revision);
  }
  f.collect(85_000, {reportedSpendFen: peakFen}, {dailyFen});
  assert.equal(queued().pending, 0);
  await renewRoom(f, origin + 85_000, peakFen);
  assert.equal((await f.control({action: 'releaseManaged', ...operation})).leaseUntil, null);
  assert.ok((await f.control({...claim, leaseId: '388108'})).leaseUntil > origin + 85_000);
});
