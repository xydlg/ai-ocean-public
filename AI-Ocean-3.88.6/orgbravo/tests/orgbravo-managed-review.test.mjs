import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createCenter} from '../src/orgbravo/center.mjs';
import {reviewManagedDecision} from '../src/orgbravo/managed.mjs';
import {inspectManaged, managedRequest} from '../src/orgbravo/managed-policy.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';
import {roomPlan} from '../src/orgbravo/room-plan.mjs';
import {createSafety} from '../src/orgbravo/safety.mjs';

const accountId = '920000000000000001', roomId = '920000000000000002', anchorId = '920000000000000003';
const project = '920000000000000004', other = '920000000000000005', awemeId = 'review_case';
const lease = {accountId, roomId, leaseId: '410'};
const claim = {...lease, action: 'claimManaged', durationMinutes: 10, maxActions: 2,
  targets: [project, other].map(id => ({id, edition: 'standard', enable: false, pause: true}))};
const renew = {...lease, action: 'renewManaged'};
const review = {action: 'review', requestId: '411'};
const commit = {action: 'commit', requestId: review.requestId, confirmParentId: null};
const initial = Date.parse('2026-12-14T12:00:00+08:00');

async function open(t) {
  const db = new DatabaseSync(':memory:');
  const source = new DatabaseSync(':memory:');
  let at = initial;
  const now = () => at;
  source.exec(`CREATE TABLE rooms(accountId TEXT PRIMARY KEY, roomId TEXT, anchorId TEXT, awemeId TEXT,
      name TEXT, status TEXT, startedAt INTEGER, endedAt INTEGER, reportedSpendFen INTEGER) STRICT;
    CREATE TABLE orders(name TEXT, paidAt INTEGER) STRICT;
    CREATE TABLE projects(accountId TEXT, id TEXT PRIMARY KEY, enabled INTEGER, budgetFen INTEGER, bidFen INTEGER) STRICT;
    CREATE TABLE reads(id TEXT, at INTEGER) STRICT;
    CREATE TABLE writes(id TEXT, enabled INTEGER) STRICT;
    CREATE TRIGGER apply_write AFTER INSERT ON writes BEGIN
      UPDATE projects SET enabled=NEW.enabled WHERE id=NEW.id;
    END;`);
  source.prepare("INSERT INTO rooms VALUES(?,?,?,?,'回读测试','LIVING',?,NULL,200)").run(
    accountId, roomId, anchorId, awemeId, at - 60_000);
  source.prepare("INSERT INTO orders VALUES('回读测试',?)").run(at - 30_000);
  for (const id of [project, other]) source.prepare('INSERT INTO projects VALUES(?,?,1,10000,1000)').run(accountId, id);
  const read = source.prepare(`SELECT id,id AS projectId,enabled,budgetFen,bidFen,awemeId FROM projects
    JOIN rooms USING(accountId) WHERE accountId=?`);
  function detail(id) {
    const standard = read.all(id).map(row => ({...row, enabled: !!row.enabled, spendFen: 100, paid: 1,
      budgetMode: 'BUDGET_MODE_DAY', bidField: 'cpa_bid'}));
    return {standard, tasks: [], marketing: [], materials: [], partial: false};
  }
  const ocean = {
    directory: () => source.prepare('SELECT accountId FROM rooms').all(),
    costs: () => source.prepare('SELECT accountId,reportedSpendFen AS spendFen FROM rooms').all(),
    awemes: id => source.prepare('SELECT awemeId FROM rooms WHERE accountId=?').all(id),
    rooms: id => source.prepare('SELECT * FROM rooms WHERE accountId=?').all(id),
    detail,
  };
  const count = source.prepare('SELECT count(*) AS n FROM orders WHERE name=? AND paidAt>=? AND paidAt<?');
  function orders(queries, signal, cutoffs) {
    signal?.throwIfAborted();
    const rows = queries.map(({name, from, to}, index) => {
      const through = cutoffs?.[index];
      return {name, from, to, partial: false, count: count.get(name, from, to ?? at).n,
        ...(through != null && {basis: {through, count: count.get(name, from, through).n}})};
    });
    return {asOf: at, partial: false, rows};
  }
  const center = createCenter({db, now, ocean, orders, managedAccounts: time => operations.managedAccounts('desk', time),
    monitoredAccounts: time => safety.monitoredAccounts(time)});
  const accountIds = ocean.directory().map(row => row.accountId);
  const rights = new Map([
    ['desk', {operatorId: 'desk', accountIds, managedOnly: true, controlAccountIds: accountIds, managedAccountIds: accountIds}],
    ['operator', {operatorId: 'operator', accountIds, controlAccountIds: accountIds}],
    ['admin', {operatorId: 'admin', accountIds, adminAccountIds: accountIds}],
  ]);
  const services = {db, now, snapshot: center.snapshot, write(input) {
    const {signal, ...action} = input;
    signal.throwIfAborted();
    assert.deepEqual(action, {accountId, edition: 'standard', projectId: project, id: project,
      layer: 'project', enabled: action.enabled});
    assert.equal(typeof action.enabled, 'boolean');
    const result = source.prepare('INSERT INTO writes VALUES(?,?)').run(action.id, Number(action.enabled));
    return {ok: result.changes === 1};
  }, readDetail(id, day, identity, signal) {
    signal.throwIfAborted();
    source.prepare('INSERT INTO reads VALUES(?,?)').run(identity.id, at);
    return detail(id);
  }};
  const safety = createSafety({...services, scopeFor: id => rights.get(id)});
  const operations = createOperations({...services, safety, managedOnly: true, refresh: center.refresh,
    controlIdsFor: id => rights.get(id).controlAccountIds});
  let manualOperations;
  function manual(body) {
    manualOperations ??= createOperations({...services, safety, managedOnly: false, refresh: center.refresh,
      controlIdsFor: id => rights.get(id).controlAccountIds});
    return manualOperations.dispatch('operator', body);
  }
  t.after(async () => {
    await manualOperations?.close();
    await operations.close();
    await safety.close();
    await center.close();
    source.close();
    db.close();
  });
  const op = body => operations.dispatch('desk', body);
  const admin = body => safety.dispatch('admin', body);
  const prepare = (requestId, enabled) => op({action: 'prepare', requestId, leaseId: lease.leaseId,
    source: 'managed', target: {accountId, roomId, edition: 'standard', id: project, enabled}});
  await center.tick();
  await safety.dispatch('desk', {action: 'configure', accountId, roomId, durationMinutes: 15,
    roomLimitFen: 5000, accountLimitFen: 3000, maxCostFen: 500, noOrderMinutes: 10});
  await op(claim);
  const prepared = await prepare(commit.requestId, false);
  assert.equal(prepared.state, 'prepared');
  assert.equal(prepared.route, 'api');
  async function collect() {
    center.refresh('desk', accountIds, accountIds);
    await center.tick();
  }
  function snapshot() {
    const state = center.snapshot('desk', accountIds, accountId);
    state.controlAccountIds = rights.get('desk').controlAccountIds;
    state.health.safetyEnabled = safety.strict('desk');
    return state;
  }
  return {op, admin, manual, prepare, prepared, db, collect, safety, source, snapshot, now, advance: ms => { at += ms; },
    pause: id => source.prepare('UPDATE projects SET enabled=0 WHERE id=?').run(id),
    writes: () => source.prepare('SELECT enabled FROM writes ORDER BY rowid').all().map(row => row.enabled),
    reads: () => source.prepare('SELECT count(*) AS n FROM reads').get().n,
    alerts: async () => (await admin({action: 'list'})).alerts.map(row => row.code)};
}

const grant = managedRequest({action: 'start', accountId, roomId, model: 'gpt-5', targetCostFen: 500,
  targetOrders: 8, durationMinutes: 10, maxActions: 2, targets: claim.targets});
const pauseFirst = {text: JSON.stringify({action: 'pause', index: 1})};

test('严格托管复查中心快照，实单和消耗正常增长只丢弃旧判断，同一采样时点改数仍阻断', async t => {
  const f = await open(t);
  const before = inspectManaged(f.snapshot(), grant, f.now());
  const reviewAt = state => reviewManagedDecision(pauseFirst, grant, before,
    inspectManaged(state, grant, f.now(), before.baseline));
  const unchanged = reviewAt(f.snapshot());
  assert.equal(unchanged.outdated, false);
  assert.deepEqual(unchanged.decision.target, f.prepared.target);
  const invalid = f.snapshot();
  invalid.rooms[0].orderCount++;
  invalid.rooms[0].costBasis.orderCount++;
  assert.throws(() => reviewAt(invalid), /累计或核算读数发生变化/u);
  f.advance(30_000);
  f.source.prepare("INSERT INTO orders VALUES('回读测试',?)").run(f.now() - 5_000);
  f.source.exec('UPDATE rooms SET reportedSpendFen=250');
  await f.collect();
  const latest = f.snapshot();
  assert.equal(latest.rooms[0].orderCount, 2);
  assert.equal(latest.rooms[0].sessionSpendFen, 250);
  assert.deepEqual(reviewAt(latest), {decision: null, outdated: true});
  const next = inspectManaged(latest, grant, f.now(), before.baseline);
  assert.deepEqual(reviewManagedDecision(pauseFirst, grant, next, next), unchanged);
  f.pause(other);
  f.advance(5_000);
  await f.collect();
  assert.throws(() => reviewAt(f.snapshot()), /广告开关/u);
});

test('严格托管在租约申请前就拒绝缺少同一时段核算证据的暂停请求', async t => {
  const f = await open(t);
  const state = f.snapshot();
  assert.equal(state.health.safetyEnabled, true);
  state.rooms[0].costBasis = null;
  const pauseOnly = {...grant, targets: [{...grant.targets[0], enable: false}]};
  assert.throws(() => inspectManaged(state, pauseOnly, f.now()), /尚未按同一时段核算/u);
});

test('核实最后一次操作随即释放租约，补采期间仍监测原风控且不允许新授权', async t => {
  const f = await open(t);
  assert.equal((await f.op(commit)).state, 'verified');
  f.advance(4_000);
  assert.equal((await f.op(review)).state, 'verified');
  await f.op({...lease, action: 'releaseManaged'});
  assert.deepEqual(f.safety.monitoredAccounts(f.now()), new Set([accountId]));
  assert.equal(f.snapshot().accounts[0].stale, true);
  f.safety.tick();
  assert.deepEqual(await f.alerts(), []);
  await assert.rejects(f.op({...claim, leaseId: '456'}), {status: 409});
  await f.collect();
  f.safety.tick();
  assert.deepEqual(await f.alerts(), []);
  f.advance(120_000);
  f.safety.tick();
  assert.deepEqual(await f.alerts(), ['stale']);
  assert.equal(f.safety.monitoredAccounts(f.now()).size, 0);
});

test('累计值不变时实单同步后重新核算，满足放量证据仍不能越过暂停授权', async t => {
  const f = await open(t);
  assert.equal((await f.op(commit)).state, 'verified');
  f.advance(4_000);
  assert.equal((await f.op(review)).state, 'verified');
  await f.collect();
  const roomGrant = {roomId, accountIds: [accountId], model: grant.model,
    targetCostFen: grant.targetCostFen, targetOrders: grant.targetOrders};
  const waiting = inspectManaged(f.snapshot(), grant, f.now());
  const earlier = roomPlan(f.snapshot(), roomGrant, f.now(), [], []);
  assert.equal(waiting.objects[0].允许开启, false);
  f.advance(30_000);
  await f.collect();
  const ready = inspectManaged(f.snapshot(), grant, f.now(), waiting.baseline);
  assert.equal(waiting.canIncrease, false);
  assert.equal(ready.canIncrease, true);
  assert.equal(ready.objects[0].允许开启, false);
  assert.ok(ready.baseline.ordersAt > waiting.baseline.ordersAt);
  assert.ok(ready.baseline.ordersAt >= ready.baseline.spendSince);
  assert.deepEqual(ready.totals, waiting.totals);
  assert.notEqual(ready.input, waiting.input);
  const current = roomPlan(f.snapshot(), roomGrant, f.now(), [], []);
  assert.notEqual(current.readings, earlier.readings);
});

test('严格托管智擎项目只接受中心 API 确认，同一请求只写一次并独立回读', async t => {
  const f = await open(t);
  await assert.rejects(f.op({action: 'permit', requestId: review.requestId, observed: true}), {status: 400});
  assert.deepEqual(f.writes(), []);
  const result = await f.op(commit);
  assert.equal(result.state, 'verified');
  assert.equal(result.route, 'api');
  assert.equal(result.requestId, f.prepared.requestId);
  assert.equal(result.previous, true);
  assert.equal(Object.hasOwn(result, 'permitUntil'), false);
  assert.deepEqual(await f.op(commit), result);
  assert.deepEqual(await f.op(review), result);
  assert.deepEqual(f.writes(), [0]);
  assert.equal(f.reads(), 2);
  assert.deepEqual(await f.alerts(), []);
});

for (const order of ['采集前巡检', '采集后巡检']) {
  test('严格托管智擎项目核实后续租，接管复核后由有权操作员重新开启，' + order, async t => {
    const f = await open(t);
    assert.equal((await f.op(commit)).state, 'verified');
    f.advance(4_000);
    if (order === '采集前巡检') {
      f.safety.tick();
      await f.op(renew);
    }
    assert.equal((await f.op(review)).state, 'verified');
    assert.equal(f.reads(), 2);
    await f.collect();
    f.safety.tick();
    assert.deepEqual(await f.alerts(), []);
    for (const ms of [26_000, 30_000, 30_000, 30_000]) {
      f.advance(ms);
      await f.collect();
      await f.op(renew);
    }
    await assert.rejects(f.prepare('412', true), {status: 409});
    const manual = {action: 'prepare', requestId: '413', source: 'manual',
      target: {accountId, roomId, edition: 'standard', id: project, enabled: true}};
    await assert.rejects(f.op(manual), {status: 403});
    await assert.rejects(f.manual(manual), {status: 409});
    assert.deepEqual(f.writes(), [0]);
    const takeover = {action: 'takeover', roomId, accountId, reason: '接管核实项目预算及重新开启权限'};
    const {alerts: [{eventId, version, code}]} = await f.admin(takeover);
    assert.equal(code, 'takeover');
    const resumed = await f.admin({...takeover, action: 'resume', eventId, version});
    assert.deepEqual(resumed.policies, []);
    await assert.rejects(f.op(renew), {status: 409});
    const confirmed = await f.manual(manual);
    assert.equal(confirmed.state, 'prepared');
    assert.equal(confirmed.activation.budgetFen, 10000);
    assert.equal(confirmed.activation.bidFen, 1000);
    const next = await f.manual({...commit, requestId: manual.requestId});
    assert.equal(next.state, 'verified');
    assert.equal(next.route, 'api');
    assert.deepEqual(f.writes(), [0, 1]);
    assert.equal(f.reads(), 4);
    assert.deepEqual(await f.alerts(), []);
  });
}

for (const change of ['其他项目开关', '原项目预算']) {
  test('智擎托管独立回读后发现' + change + '变化立即移交', async t => {
    const f = await open(t);
    assert.equal((await f.op(commit)).state, 'verified');
    if (change === '其他项目开关') f.pause(other);
    else f.source.prepare('UPDATE projects SET budgetFen=20000 WHERE id=?').run(project);
    f.advance(1_000);
    await f.collect();
    f.safety.tick();
    assert.deepEqual(await f.alerts(), ['manual']);
    await assert.rejects(f.op(renew), {status: 409});
    assert.deepEqual(f.writes(), [0]);
  });
}

for (const [reason, change] of [
  ['原项目缺失', 'DELETE FROM projects WHERE id=NEW.id'],
  ['原出价变化', 'UPDATE projects SET bidFen=1350 WHERE id=NEW.id'],
  ['仍为原值', 'UPDATE projects SET enabled=1 WHERE id=NEW.id'],
]) {
  test('智擎托管独立回读发现' + reason + '保留待核锁，禁止重发', async t => {
    const f = await open(t);
    f.source.exec(`CREATE TRIGGER change_read BEFORE INSERT ON reads WHEN EXISTS(SELECT 1 FROM writes)
      BEGIN ${change}; END`);
    assert.equal((await f.op(commit)).state, 'pending');
    assert.equal(f.reads(), 2);
    f.safety.expire();
    assert.deepEqual(await f.alerts(), ['pending', reason === '原出价变化' ? 'manual' : 'pendingHandover']);
    await assert.rejects(f.op(renew), {status: 409});
    assert.equal((await f.op(commit)).state, 'pending');
    assert.deepEqual(f.writes(), [0]);
  });
}

for (const command of ['takeover', 'emergency']) {
  test('智擎 API 结果待核期间' + (command === 'takeover' ? '人工接管' : '紧急停止') + '后仅管理员可复核结案', async t => {
    const f = await open(t);
    f.source.exec(`CREATE TRIGGER unreadable BEFORE INSERT ON reads WHEN EXISTS(SELECT 1 FROM writes)
      BEGIN SELECT RAISE(ABORT, '隔离数据源中断'); END`);
    assert.equal((await f.op(commit)).state, 'pending');
    f.source.exec('DROP TRIGGER unreadable');
    await f.admin({action: command, reason: '隔离测试', ...(command === 'takeover' && {roomId, accountId})});
    f.advance(9_999);
    await assert.rejects(f.admin({...review, action: 'inspect'}), {status: 409});
    f.advance(1);
    assert.equal((await f.op(review)).state, 'pending');
    assert.equal(f.reads(), 1);
    const [checked] = (await f.admin({...review, action: 'inspect'})).pending;
    assert.equal(checked.outcome, 'verified');
    const resolved = await f.admin({...review, action: 'resolve', reviewId: checked.reviewId, reason: '已核实原项目状态'});
    assert.deepEqual(resolved.pending, []);
    assert.deepEqual(await f.alerts(), [command]);
    assert.deepEqual(f.writes(), [0]);
  });
}

test('旧浏览器已发出的请求按原等待时限只读核实，无法再提交', async t => {
  const f = await open(t);
  f.db.prepare(`UPDATE td_control_receipt SET plan=json_remove(plan,'$.route'),state='pending',step=1,
    sentAt=?,reviewAfter=? WHERE requestId=?`).run(initial, initial + 4000, review.requestId);
  f.pause(project);
  f.advance(3999);
  const pending = await f.op(review);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.route, 'browser');
  assert.equal(f.reads(), 0);
  f.advance(1);
  const [row] = (await f.admin({...review, action: 'inspect'})).pending;
  assert.equal(row.outcome, 'verified');
  assert.equal(row.reviewAfter, initial + 4000);
  assert.equal(f.reads(), 1);
  assert.deepEqual(f.writes(), []);
});
