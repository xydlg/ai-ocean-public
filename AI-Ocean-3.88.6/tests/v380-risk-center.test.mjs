import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const start = Date.parse('2026-12-20T08:10:00+08:00');
const deviceId = 'local_growth', roomId = '380111', accountId = '380112', id = '380113';
const accountIds = [accountId], project = {id, edition: 'standard'};
const room = {roomId, accountIds, leaseId: '380114'};
const goal = {targetCostFen: 5000, targetOrders: 50};
const allocation = {budgetFen: {maxValueFen: 100_000, maxIncreaseBps: 1000, maxIncreaseFen: 5000,
  maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 8000}};
const target = {...project, accountId, roomId, budgetFen: 52_500};
const conflict = {status: 409};

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {createCenter} = await load('center');
  const {createActivityStore} = await load('center-activity-store');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {decisionEvidence, managedContext, managedObject, managedReadings} = await load('operations-evidence');
  const {managedAmounts} = await load('managed-amounts');
  const {createManagedSettings} = await load('managed-settings');
  const {policyBody, releaseVersion} = await load('project-policy');
  const {operationCounts} = await load('project-runtime');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const createCore = (await load('ocean-core'))[tenant === 'orgbravo' ? 'createOrgbravoCore' : 'createOrgalphaCore'];

  async function session(t) {
    const dir = mkdtempSync(join(tmpdir(), 'growth-center-'));
    const db = new DatabaseSync(join(dir, 'center.db'));
    const source = new DatabaseSync(':memory:');
    source.exec(`CREATE TABLE rooms(accountId TEXT PRIMARY KEY, roomId TEXT, awemeId TEXT, anchorId TEXT, name TEXT,
        status TEXT, startedAt INTEGER, endedAt INTEGER, reportedSpendFen INTEGER, reportedPaid INTEGER) STRICT;
      CREATE TABLE paid(paidAt INTEGER PRIMARY KEY) STRICT;
      CREATE TABLE projects(accountId TEXT PRIMARY KEY, id TEXT, budgetFen INTEGER, bidFen INTEGER, shows INTEGER) STRICT;
      CREATE TABLE selected(accountId TEXT PRIMARY KEY) STRICT;`);
    source.prepare("INSERT INTO rooms VALUES(?,?,'growth_local','380115','本场核验','LIVING',?,NULL,38000,10)")
      .run(accountId, roomId, start - 600_000);
    source.prepare('INSERT INTO projects VALUES(?,?,50000,1000,25000)').run(accountId, id);
    source.prepare('INSERT INTO selected VALUES(?)').run(accountId);
    const addOrder = source.prepare('INSERT INTO paid VALUES(?)');
    for (let i = 1; i <= 10; i++) addOrder.run(start - 1000 * i);
    const count = source.prepare('SELECT count(*) AS n FROM paid WHERE paidAt>=? AND paidAt<?');
    let at = start;
    const now = () => at;
    const detail = source.prepare(`SELECT id,id AS projectId,awemeId,budgetFen,bidFen,reportedSpendFen AS spendFen,
      reportedPaid AS paid,shows FROM projects JOIN rooms USING(accountId) WHERE accountId=?`);
    const ocean = {
      directory: () => source.prepare('SELECT accountId FROM rooms').all(),
      awemes: key => source.prepare('SELECT awemeId FROM rooms WHERE accountId=?').all(key),
      rooms: key => source.prepare('SELECT * FROM rooms WHERE accountId=?').all(key),
      costs: () => source.prepare('SELECT accountId,reportedSpendFen AS spendFen FROM rooms').all(),
      detail: key => ({standard: detail.all(key).map(row => ({...row, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
        bidField: 'cpa_bid'})), marketing: [], tasks: [], materials: [], partial: false}),
    };
    function orders(queries, signal, cutoffs) {
      signal?.throwIfAborted();
      return {asOf: at, partial: false, rows: queries.map(({name, from, to}, i) => {
        const through = cutoffs?.[i];
        return {name, from, to, count: count.get(from, to ?? at).n, partial: false,
          ...(through != null && {basis: {through, count: count.get(from, through).n}})};
      })};
    }
    const center = createCenter({db, ocean, now, orders: tenant === 'orgbravo' ? orders : null, adScope: 'account'});
    const base = policyBody({tenant, collectionPaused: false, collectionAccountIds: accountIds, controlAccountIds: accountIds,
      maxBudgetFen: 100_000, maxBidFen: 0, actions: ['enable', 'disable', 'budgetFen'], managedLimits: allocation});
    const policyVersion = releaseVersion(base, {collectionAccountIds: accountIds}, {publishedAt: start - 1000});
    const settings = createManagedSettings({db, now, project: {...base, policyVersion},
      accounts: () => source.prepare('SELECT accountId FROM selected').all().map(row => row.accountId),
      busy: stamp => Object.values(operationCounts(db, stamp)).some(Boolean)});
    const projectPolicy = Object.freeze({...base, policyVersion,
      get settingsVersion() { return settings.version(); }, get managedLimits() { return settings.effective(); }});
    const limit = {deviceId, principal: deviceId, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const access = initialPolicy(limit, false);
    const scopeFor = key => key === deviceId && {...scopeOf(limit, access, new Map()), operatorId: key, stopLossAccountIds: []};
    const {write, reconciliation} = createCore({projectPolicy, socketPath: join(dir, 'unbound.sock')});
    const deps = {db, now, projectPolicy, snapshot: center.snapshot, readDetail: ocean.detail, write, reconciliation};
    const safety = createSafety({...deps, scopeFor});
    const ops = createOperations({...deps, safety, refresh: center.refresh, deviceExpiresAt: null,
      controlIdsFor: key => scopeFor(key).controlAccountIds});
    const amounts = managedAmounts(db, projectPolicy, null);
    t.after(async () => {
      await ops.close();
      await safety.close();
      await center.close();
      source.close();
      db.close();
      rmSync(dir, {force: true, recursive: true});
    });
    const funds = body => safety.dispatch(deviceId, body);
    const send = body => ops.dispatch(deviceId, body);
    async function collect() {
      await center.tick();
      center.refresh(deviceId, accountIds, accountIds);
      await center.tick();
    }
    await collect();
    const state = () => ({...center.snapshot(deviceId, accountIds), controlAccountIds: accountIds});
    const {settingsVersion} = amounts.project(state(), deviceId);
    const growth = {mode: 'first', maxRoomSpendFen: 52_500, maxAccountRiskFen: 52_500, maxIncreaseFen: 2500,
      maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 4000, policyVersion, settingsVersion, allowEnable: false,
      allowBid: false, allowRate: false, expiresAt: at + 40 * 60_000};
    const begin = changes => funds({action: 'startRoom', ...room, ...goal, ...changes});
    const claim = (leaseId, to, extra) => send({action: 'claimManaged', roomLeaseId: room.leaseId,
      accountId, roomId, leaseId, durationMinutes: 2, maxActions: 1,
      targets: [{...project, budgetLimit: {from: 50_000, to}}], ...extra});
    const prepare = (leaseId, requestId) => {
      const view = state();
      const [session] = view.rooms;
      const object = managedObject(view.accounts[0].detail, {...target, awemeId: session.awemeId});
      const decision = decisionEvidence(managedContext(view, session), managedReadings(object), target, leaseId, at + 120_000);
      return send({action: 'prepare', source: 'managed', leaseId, target, requestId, decision});
    };
    async function advance(minutes) {
      let result;
      for (let i = 0; i < minutes; i++) {
        at += 60_000;
        source.exec('UPDATE rooms SET reportedSpendFen=reportedSpendFen+1000,reportedPaid=reportedPaid+1');
        addOrder.run(at - 1000);
        await collect();
        result = await funds({action: 'renewRoom', ...room});
      }
      return result;
    }
    const release = leaseId => send({action: 'releaseManaged', leaseId, accountId, roomId});
    return {db, source, now, funds, begin, claim, prepare, release, growth, send, state, advance};
  }

  test(tenant + ' 整场授权、两段采集、领单与预备使用同一笔风险，变更设置后不得取得发送许可', async t => {
    const f = await session(t);
    const initial = await f.begin({growth: f.growth});
    assert.deepEqual(initial.growth, f.growth);
    assert.equal(initial.strategyHistory.length, 1);
    const events = f.db.prepare("SELECT evidence FROM td_safety_event WHERE action='startRoom'").all();
    assert.equal(events.length, accountIds.length);
    const saved = JSON.parse(events[0].evidence).growth;
    assert.deepEqual(saved.managedLimits, allocation);
    assert.deepEqual(saved.accountIds, accountIds);
    assert.equal(saved.leaseId, room.leaseId);
    assert.equal(saved.startedAt, start - 600_000);
    await assert.rejects(f.claim('381001', 52_500), conflict);
    const renewed = await f.advance(10);
    assert.ok(renewed.strategyHistory.length >= 3);
    await assert.rejects(f.claim('381002', 52_501), conflict);
    const lease = await f.claim('381003', 52_500);
    assert.ok(lease.leaseUntil > f.now());
    const ticket = await f.prepare(lease.leaseId, '381004');
    assert.equal(ticket.state, 'prepared');
    const row = f.db.prepare('SELECT * FROM td_control_receipt WHERE requestId=?').get(ticket.requestId);
    const plan = JSON.parse(row.plan);
    assert.deepEqual(plan.growthAuthorization, saved);
    assert.equal(plan.growthIncreaseFen, 2500);
    assert.equal(plan.growthRisk.roomRiskFen, 50_000);
    assert.equal(plan.growthRisk.accountRiskFen, 50_000);
    f.source.prepare('INSERT INTO selected VALUES(?)').run('380116');
    const result = await f.send({action: 'commit', requestId: ticket.requestId, confirmParentId: null});
    assert.equal(result.sentAt, null);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n, 0);
  });

  test(tenant + ' 未授权整场只可降险，影子禁止调控，同场重新申请不能绕过试验分组', async t => {
    const f = await session(t);
    for (const patch of [{policyVersion: '1'.repeat(64)}, {settingsVersion: '2'.repeat(64)}, {expiresAt: start}]) {
      await assert.rejects(f.begin({growth: {...f.growth, ...patch}}), conflict);
    }
    await f.begin({});
    await assert.rejects(f.claim('382001', 52_500), conflict);
    await assert.rejects(f.funds({action: 'renewRoom', ...room, growth: f.growth}), {status: 400});
    await f.claim('382002', 49_000);
    await f.release('382002');
    await f.funds({action: 'stopRoom', ...room});
    const next = {...room, leaseId: '382003'};
    await f.begin({...next, growth: {...f.growth, mode: 'shadow'}});
    await assert.rejects(f.claim('382004', 52_500, {roomLeaseId: next.leaseId}), conflict);
    await assert.rejects(f.claim('382008', 49_000, {roomLeaseId: next.leaseId}), conflict);
    await f.funds({action: 'stopRoom', ...next});
    const experiment = {...room, leaseId: '382005'};
    const assigned = await f.begin({...experiment, growth: {...f.growth, trial: 'aa'}});
    assert.equal(assigned.growthTrial.allowIncrease, false);
    await f.funds({action: 'stopRoom', ...experiment});
    const restarted = await f.begin({leaseId: '382006', growth: f.growth});
    assert.equal(restarted.growthTrial.allowIncrease, false);
    assert.equal(restarted.growthTrial.group, assigned.growthTrial.group);
    await assert.rejects(f.claim('382007', 52_500, {roomLeaseId: restarted.leaseId}), conflict);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  });

  test(tenant + ' 人工批准逐笔绑定到对象、金额、时间和授权号，原建议不能改租约复用', async t => {
    const f = await session(t);
    await f.begin({growth: {...f.growth, mode: 'manual'}});
    await f.advance(10);
    const growthApproval = {proposalId: '383001', createdAt: f.now() - 1000, approvedAt: f.now(), expiresAt: f.now() + 20_000,
      accountId, edition: project.edition, id, field: 'budgetFen', from: 50_000, to: 52_500};
    await assert.rejects(f.claim('383002', 52_500), conflict);
    await assert.rejects(f.claim('383003', 52_499, {growthApproval}), conflict);
    const lease = await f.claim('383004', 52_500, {growthApproval});
    assert.equal(lease.leaseUntil, growthApproval.expiresAt);
    const ticket = await f.prepare(lease.leaseId, '383005');
    assert.equal(ticket.expiresAt, growthApproval.expiresAt);
    const row = f.db.prepare('SELECT plan FROM td_control_receipt WHERE requestId=?').get(ticket.requestId);
    assert.deepEqual(JSON.parse(row.plan).growthApproval, growthApproval);
    await f.send({action: 'cancel', requestId: ticket.requestId});
    await assert.rejects(f.claim('383006', 52_500, {growthApproval}), conflict);
  });

  test(tenant + ' 平台人工改动后即使已恢复原值，也必须从最后一次改动重新观察', async t => {
    const f = await session(t);
    await f.begin({growth: f.growth});
    const observed = await f.advance(10);
    assert.ok(observed.strategyHistory[0].firstAt < f.now() - 300_000);
    const store = createActivityStore(f.db);
    const {rooms: [live], accounts: [account]} = f.state();
    store.remember(live, accountId, account.detail, f.now());
    const changedAt = f.now() - 180_000;
    store.save(live, accountId, ['500 -> 510', '510 -> 500'].map((value, i) => ({
      at: changedAt - 10_000 + i * 10_000, operator: '本地投手', title: '修改', objectType: '项目', objectName: '本场广告',
      objectId: id, changes: ['修改 预算: ' + value],
    })), {through: f.now(), last: f.now(), status: 'ok'});
    await assert.rejects(f.claim('384001', 52_500), conflict);
    const renewed = await f.funds({action: 'renewRoom', ...room});
    assert.ok(renewed.strategyHistory.length > 0);
    assert.ok(renewed.strategyHistory.every(row => row.firstAt > changedAt));
  });
}
