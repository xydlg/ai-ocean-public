import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {historicalGateway} from './control-history.mjs';

const minute = 60_000, day = '2026-12-23', start = Date.parse(day + 'T10:00:00+08:00');
const deviceId = 'local_38719', roomId = '3871901', anchorId = '3871902', awemeId = 'host_38719';
const accountIds = ['3871903', '3871904'], [accountId, peer] = accountIds;
const project = {id: '3871905', edition: 'standard'};
const room = {roomId, accountIds, leaseId: '3871906'};
const leaseId = '3871907', requestId = '3871908';
const goal = {targetCostFen: 5000, targetOrders: 100};
const budgetLimit = {from: 50_000, to: 52_500};
const target = {...project, accountId, roomId, budgetFen: budgetLimit.to};
const limits = {budgetFen: {maxValueFen: 100_000, maxIncreaseBps: 1000, maxIncreaseFen: 5000,
  maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 8000}};

for (const tenant of ['orgbravo', 'orgalpha']) {
  const gateway = await historicalGateway(tenant);
  const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
  const {createCenter} = await load('center');
  const {createCenterClock} = await load('center-time');
  const {managedAmounts} = await load('managed-amounts');
  const {createSelection} = await load('selection');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createManagedSettings} = await load('managed-settings');
  const {operationCounts} = await load('project-runtime');
  const {policyBody, releaseVersion} = await load('project-policy');
  const {decisionEvidence, managedContext, managedObject, managedReadings, matches, operationPlan, readEvidence} =
    await load('operations-evidence');
  const {operationsStore, verifyObservation} = await load('operations-receipts');
  const {createOperationObservations} = await load('operations-observation');
  const {validGrowthObservation} = await load('strategy-signals');
  const {observedGrowth, strategyEligible} = await load('strategy-windows');
  const {assertRoomCurrent, inspectRoom, roomIdentity} = await load('room-managed');
  const createCore = (await load('ocean-core'))[tenant === 'orgbravo' ? 'createOrgbravoCore' : 'createOrgalphaCore'];

  async function workspace(t, emptyPeer) {
    const db = new DatabaseSync(':memory:'), source = new DatabaseSync(':memory:');
    let at = start;
    const now = () => at;
    source.exec(`CREATE TABLE live(accountId TEXT PRIMARY KEY, roomId TEXT, anchorId TEXT, awemeId TEXT,
        startedAt INTEGER, id TEXT, enabled INTEGER, reportedSpendFen INTEGER, reportedPaid INTEGER,
        settingsAge INTEGER, selected INTEGER, hasCost INTEGER, budgetFen INTEGER) STRICT;
      CREATE TABLE orders(paidAt INTEGER PRIMARY KEY) STRICT`);
    const insert = source.prepare('INSERT INTO live VALUES(?,?,?,?,?,?,?,?,?,0,1,1,50000)');
    insert.run(accountId, roomId, anchorId, awemeId, start - 600_000, project.id, 1, 38_000, 10);
    insert.run(peer, roomId, anchorId, awemeId, start - 600_000, emptyPeer ? null : '3871909', 0, 0, 0);
    const paid = source.prepare('INSERT INTO orders VALUES(?)');
    for (let n = 1; n <= 10; n++) paid.run(start - n * 1000);
    const count = source.prepare('SELECT count(*) AS n FROM orders WHERE paidAt>=? AND paidAt<?');
    function orders(queries, signal, cutoffs) {
      signal.throwIfAborted();
      return {asOf: at, partial: false, rows: queries.map(({name, from, to}, index) => {
        const through = cutoffs?.[index];
        return {name, from, to, count: count.get(from, to ?? at).n, partial: false,
          ...(through != null && {basis: {through, count: count.get(from, through).n}})};
      })};
    }
    const ad = source.prepare(`SELECT id,id AS projectId,awemeId,enabled,budgetFen,reportedSpendFen AS spendFen,
      reportedPaid AS paid,reportedPaid*1000 AS shows,reportedPaid*10 AS clicks,settingsAge FROM live WHERE accountId=?`);
    function detail(key) {
      const {settingsAge, enabled, ...row} = ad.get(key);
      return {standard: row.id ? [{...row, enabled: !!enabled, bidField: 'cpa_bid', bidFen: 1000,
        budgetMode: 'BUDGET_MODE_DAY'}] : [], tasks: [], marketing: [], materials: [],
        partial: false, issues: [], settingsAt: now() - settingsAge, materialsAt: now()};
    }
    const ocean = {
      directoryScope: () => new Set(accountIds),
      directory: () => source.prepare('SELECT accountId FROM live').all(),
      awemes: key => source.prepare("SELECT awemeId,'本地主播' AS name FROM live WHERE accountId=?").all(key),
      rooms: key => source.prepare(`SELECT accountId,roomId,anchorId,awemeId,startedAt,'本地主播' AS name,
        'LIVING' AS status,NULL AS endedAt,reportedSpendFen,reportedPaid FROM live WHERE accountId=?`).all(key),
      costs: () => source.prepare('SELECT accountId,reportedSpendFen AS spendFen FROM live WHERE hasCost=1').all(),
      detail,
    };
    const selection = createSelection({db, now, changed: () => center.selectionChanged()});
    const center = createCenter({db, now, ocean, selection, managedAccounts: time => safety.roomAccounts(time),
      ...(tenant === 'orgbravo' ? {orders, orderNames: {[awemeId]: '本地主播'}} : {adScope: 'account'})});
    const base = policyBody({tenant, collectionPaused: false, collectionAccountIds: accountIds, controlAccountIds: accountIds,
      maxBudgetFen: 100_000, maxBidFen: 0, actions: ['disable', 'budgetFen'], managedLimits: limits});
    const policyVersion = releaseVersion(base, {collectionAccountIds: accountIds}, {publishedAt: start - 1000});
    const settings = createManagedSettings({db, now, project: {...base, policyVersion},
      accounts: () => source.prepare('SELECT accountId FROM live WHERE selected=1').all().map(row => row.accountId),
      busy: time => Object.values(operationCounts(db, time)).some(Boolean)});
    const projectPolicy = Object.freeze({...base, policyVersion,
      get settingsVersion() { return settings.version(); }, get managedLimits() { return settings.effective(); }});
    const limit = {deviceId, principal: deviceId, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const policy = initialPolicy(limit, false);
    const scopeFor = key => key === deviceId && {...scopeOf(limit, policy, new Map()), operatorId: key, stopLossAccountIds: []};
    const {write, reconciliation} = createCore({projectPolicy, socketPath: '/dev/null/38719.sock'});
    const reading = Promise.withResolvers(), resume = Promise.withResolvers();
    const deps = {db, now, snapshot: center.snapshot, projectPolicy, write, reconciliation,
      async readDetail(key, date, identity, signal) {
        reading.resolve({key, date, identity});
        await resume.promise;
        signal.throwIfAborted();
        return detail(key);
      }};
    const safety = createSafety({...deps, scopeFor});
    const ops = createOperations({...deps, safety, deviceExpiresAt: null, refresh: center.refresh,
      controlIdsFor: key => scopeFor(key).controlAccountIds});
    const amounts = managedAmounts(db, projectPolicy, null);
    t.after(async () => {
      resume.resolve();
      await ops.close();
      await safety.close();
      await center.close();
      const sent = db.prepare('SELECT count(*) AS n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n;
      source.close();
      db.close();
      assert.equal(sent, 0);
    });
    function view(scope) {
      const snapshot = center.snapshot(deviceId, accountIds, scope);
      snapshot.controlAccountIds = scopeFor(deviceId).managedAccountIds;
      snapshot.health.safetyEnabled = true;
      snapshot.health.managedPolicy = amounts.project(snapshot, deviceId);
      return snapshot;
    }
    await center.tick();
    center.requestAwemeRefresh(accountIds);
    await center.tick();
    selection.dispatch({deviceId, center, summary: view(), authorize: () => center.health().directoryReady,
      request: {action: 'save', awemeId, version: selection.version(), enabled: true, accountIds}});
    await center.tick();
    const plannedEndAt = start + 4 * 60 * minute;
    const growth = {mode: 'continuous', autonomous: true, policyVersion, settingsVersion: settings.version(),
      plannedEndAt, expiresAt: plannedEndAt, allowBid: false, allowRate: false, allowEnable: false,
      maxRoomSpendFen: 80_000, maxAccountRiskFen: 60_000, maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000,
      maxAccountIncreaseFen: 4000};
    const funds = body => safety.dispatch(deviceId, body);
    const send = body => ops.dispatch(deviceId, body);
    const grant = {...room, ...goal, growth};
    const initial = await funds({action: 'startRoom', ...grant});
    assert.deepEqual(initial.growth, growth);
    assert.deepEqual(safety.roomAccounts(now()), new Set(accountIds));
    const renew = () => funds({action: 'renewRoom', ...room});
    async function advance(minutes) {
      let result;
      for (let i = 0; i < minutes; i++) {
        at += minute;
        source.prepare('UPDATE live SET reportedSpendFen=reportedSpendFen+1000,reportedPaid=reportedPaid+1 WHERE accountId=?')
          .run(accountId);
        paid.run(at - 1000);
        await center.tick();
        result = await renew();
      }
      return result;
    }
    const claim = () => send({action: 'claimManaged', roomLeaseId: room.leaseId, accountId, roomId, leaseId,
      durationMinutes: 2, maxActions: 1, targets: [{...project, budgetLimit}]});
    async function prepare() {
      const current = view(), [session] = current.rooms;
      const object = managedObject(current.accounts.find(row => row.accountId === accountId).detail, {...target, awemeId});
      const decision = decisionEvidence(managedContext(current, session), managedReadings(object), target, leaseId, at + 120_000);
      const lease = await claim();
      assert.equal(lease.decisionRequired, true);
      const ticket = await send({action: 'prepare', source: 'managed', leaseId, target, requestId, decision});
      assert.equal(ticket.state, 'prepared');
      return ticket;
    }
    async function dispatchAttempts(change) {
      let attempts = 0;
      db.function('auditPending', () => ++attempts);
      db.exec(`CREATE TEMP TRIGGER stopBeforeDispatch BEFORE UPDATE OF state ON td_control_receipt
        WHEN NEW.state='pending' BEGIN SELECT auditPending(); SELECT RAISE(ABORT, '禁止向网关发送'); END`);
      const result = send({action: 'commit', requestId, confirmParentId: null});
      const input = await Promise.race([reading.promise, result]);
      try {
        assert.partialDeepStrictEqual(input, {key: accountId, date: day, identity: target});
        assert.equal(db.prepare('SELECT state FROM td_control_receipt WHERE requestId=?').get(requestId).state, 'checking');
        await change();
      } finally {
        resume.resolve();
      }
      const ticket = await result;
      assert.equal(ticket.sentAt, null);
      const step = db.prepare('SELECT state,dispatchedAt FROM td_control_step WHERE requestId=?').get(requestId);
      assert.equal(step.state, 'unused');
      assert.equal(step.dispatchedAt, null);
      return attempts;
    }
    const job = {grant: {...grant, model: 'local'}, controller: new AbortController(), autonomous: true,
      roomSummary: view('summary'), identity: roomIdentity(view().rooms[0])};
    async function inspect() {
      job.roomSummary = view('summary');
      job.strategyHistory = (await renew()).strategyHistory;
      return inspectRoom({readState: view, now}, job);
    }
    const current = (ready, time) => assertRoomCurrent(view(accountId), job.grant, job.identity, time, ready.baseline);
    const account = key => view().accounts.find(row => row.accountId === key);
    const age = (key, ms) => source.prepare('UPDATE live SET settingsAge=? WHERE accountId=?').run(ms, key);
    return {db, source, center, grant, view, now, policy, settings, renew, advance, claim, prepare, dispatchAttempts, detail,
      inspect, current, job, account, age, move: ms => { at += ms; }};
  }

  for (const key of accountIds) {
    const role = key === accountId ? '操作户' : '关联户';
    test(tenant + ' 自主托管' + role + '设置满两分钟，即使指标和日报已更新也不得放量', async t => {
      const f = await workspace(t);
      await f.advance(10);
      const ready = await f.inspect();
      assert.equal(JSON.parse(ready.input).允许放量, true);
      f.age(key, 120_000);
      f.move(minute);
      await f.center.tick();
      const row = f.account(key);
      assert.equal(row.detailAt, f.now() - 120_000);
      assert.equal(row.metricsAt, f.now());
      assert.equal(row.costAt, f.now());
      assert.equal(await f.inspect(), null);
      assert.throws(() => f.current(ready, f.now()), {status: 409});
      await assert.rejects(f.claim(), {status: 409});
    });

    test(tenant + ' 自主托管预备以' + role + '设置为最早截止，独立回读跨过截止即禁止发送', async t => {
      const f = await workspace(t);
      f.age(key, 70_000);
      await f.advance(10);
      const ready = await f.inspect();
      const ticket = await f.prepare();
      assert.equal(ready.readyUntil, f.now() + 50_000);
      assert.equal(ticket.expiresAt, ready.readyUntil);
      f.move(35_000);
      assert.equal(await f.dispatchAttempts(() => {
        f.move(14_999);
        assert.doesNotThrow(() => f.current(ready, f.now()));
        f.move(1);
        assert.throws(() => f.current(ready, f.now()), {status: 409});
      }), 0);
    });
  }

  for (const [duration, age, allowed] of [[24999, 0, 1], [25000, 0, 0], [0, 120000, 0],
      [0, 111000, 1], [0, 111001, 0], [0, -1, 0]]) {
    test(tenant + ' 独立回读用时 ' + duration + ' 毫秒，设置距今 ' + age + ' 毫秒，登记前验证时限', async t => {
      const f = await workspace(t);
      await f.advance(10);
      await f.prepare();
      assert.equal(await f.dispatchAttempts(() => {
        f.move(duration);
        f.age(accountId, age);
      }), allowed);
    });
  }

  for (const remaining of [9000, 8999]) {
    test(tenant + ' 自主托管写前关联户证据剩余 ' + remaining + ' 毫秒，检查是否足够覆盖网关时限', async t => {
      const f = await workspace(t);
      f.age(peer, 70_000);
      await f.advance(10);
      const ticket = await f.prepare();
      f.move(40_000);
      const attempts = await f.dispatchAttempts(() => {
        f.move(10_000 - remaining);
        assert.equal(ticket.expiresAt - f.now(), remaining);
      });
      assert.equal(attempts, remaining === 9000 ? 1 : 0);
    });
  }

  test(tenant + ' 自主托管取得上调预备后，独立回读期间关联户撤权阻断发送', async t => {
    const f = await workspace(t);
    const renewed = await f.advance(10);
    assert.ok(renewed.strategyHistory.length >= 3);
    await f.prepare();
    assert.equal(await f.dispatchAttempts(() => { f.policy.managedIds = [accountId]; }), 0);
  });

  test(tenant + ' 自主托管独立回读期间项目选户变化，即使额度数值相同也拒绝原预备', async t => {
    const f = await workspace(t);
    await f.advance(10);
    await f.prepare();
    assert.equal(await f.dispatchAttempts(() => {
      f.source.prepare('UPDATE live SET selected=0 WHERE accountId=?').run(peer);
      assert.notEqual(f.settings.version(), f.grant.growth.settingsVersion);
      assert.deepEqual(f.settings.effective(), limits);
    }), 0);
  });

  test(tenant + ' 自主托管独立回读期间时钟回拨一毫秒，不得使用原决策', async t => {
    const f = await workspace(t);
    await f.advance(10);
    await f.prepare();
    f.move(5000);
    assert.equal(await f.dispatchAttempts(() => f.move(-1)), 0);
  });

  test(tenant + ' 自主托管零消耗空户转活，强制补采并阻断同场另一户的在途上调', async t => {
    const f = await workspace(t, true);
    await f.advance(10);
    const before = f.account(peer);
    assert.equal(before.costFen, 0);
    assert.deepEqual(before.detail.standard, []);
    assert.equal(f.db.prepare(`SELECT json_extract(evidence,'$.readOnly') AS role FROM td_safety_event
      WHERE action='startRoom' AND accountId=?`).get(peer).role, 1);
    await f.prepare();
    f.move(25_000);
    assert.equal(await f.dispatchAttempts(async () => {
      f.source.prepare("UPDATE live SET id='3871909',enabled=1,reportedSpendFen=100 WHERE accountId=?").run(peer);
      f.move(5000);
      await f.center.tick();
      const active = f.account(peer);
      assert.equal(active.costFen, 100);
      assert.equal(active.metricsAt, f.now());
      assert.equal(active.detailAt, f.now());
      assert.partialDeepStrictEqual(active.detail.standard[0], {enabled: true, spendFen: 100});
    }), 0);
    await assert.rejects(f.renew(), {status: 409});
    await assert.rejects(f.claim(), {status: 409});
  });

  test(tenant + ' 自主托管零耗户日报缺失时，即使已重新查询也不允许放量', async t => {
    const f = await workspace(t);
    await f.advance(10);
    assert.equal(JSON.parse((await f.inspect()).input).允许放量, true);
    f.source.prepare('UPDATE live SET hasCost=0 WHERE accountId=?').run(peer);
    await f.advance(1);
    assert.equal(f.account(peer).costAt, null);
    assert.equal(f.account(peer).costQueriedAt, f.now());
    assert.equal(JSON.parse((await f.inspect()).input).允许放量, false);
    await assert.rejects(f.claim(), {status: 409});
  });

  for (const offset of [0, 1]) {
    test(tenant + ' 自主托管连续放量核验回读后第 12 分钟加 ' + offset + ' 毫秒的上报', async t => {
      const f = await workspace(t);
      const db = new DatabaseSync(':memory:');
      t.after(() => db.close());
      const store = operationsStore(db), observations = createOperationObservations(db);
      const at = f.now(), before = f.view();
      const plan = operationPlan(before, target, 'managed', at);
      const event = f.db.prepare("SELECT evidence FROM td_safety_event WHERE action='startRoom' AND accountId=?").get(accountId);
      plan.growthAuthorization = JSON.parse(event.evidence).growth;
      plan.policyVersion = f.grant.growth.policyVersion;
      plan.observation = observations.assess(before, plan, {scope: {roomLeaseId: room.leaseId}}, goal, at);
      store.reserve(requestId, deviceId, store.owner, plan, at, at + minute);
      assert.ok(store.claim(requestId, store.owner, at));
      assert.ok(store.send(requestId, store.owner, 0, at, at + 10_000));
      f.move(1000);
      f.source.prepare('UPDATE live SET budgetFen=? WHERE accountId=?').run(target.budgetFen, accountId);
      const proof = {observedAt: f.now(), value: readEvidence(f.detail(accountId), plan.identity)};
      store.observe(requestId, 1, proof);
      assert.equal(matches(plan, 1, proof.value), true);
      assert.equal(await verifyObservation(store.get(requestId), proof, null, t.signal), false);
      assert.ok(store.settle(requestId, 1, 'verified', proof, undefined, gateway(store.get(requestId), proof)));
      f.move(offset);
      const renewed = await f.advance(12);
      const view = f.view();
      observations.attach(view, new Set(accountIds), null, f.now());
      const [row] = view.accounts.find(a => a.accountId === accountId).managedObservations;
      assert.equal(row.after.reportedAt - row.observedAt, 12 * minute + offset);
      assert.equal(row.covered, true);
      assert.equal(row.attribution, 'official');
      assert.equal(validGrowthObservation(row, f.now()), offset === 0);
      const context = {view, room: view.rooms[0], growth: f.grant.growth, at: f.now(), usedBudgetIncreases: 1};
      assert.equal(observedGrowth(context) === null, offset === 0);
      assert.equal(strategyEligible({...context, history: renewed.strategyHistory, ...goal,
        target: {...target, budgetFen: 53_500}, approved: false}), offset === 0);
    });
  }

  test(tenant + ' 终端回拨后仍按单调时长核验整场快照，到期只等待，不能提交', async t => {
    const f = await workspace(t);
    await f.advance(10);
    const ready = await f.inspect();
    let wall = f.now(), tick = 0;
    const clock = createCenterClock({localNow: () => wall, monotonicNow: () => tick});
    clock.accept(clock.mark(), clock.mark(), [String(f.now())]);
    tick = 119_999;
    wall += tick;
    assert.doesNotThrow(() => f.current(ready, clock.now()));
    wall -= 30_000;
    tick += 1;
    assert.equal(clock.now(), ready.readyUntil);
    assert.throws(() => f.current(ready, clock.now()), {status: 409});
    f.job.roomSummary = f.view('summary');
    assert.equal(await inspectRoom({readState: f.view, now: clock.now}, f.job), null);
    assert.equal(f.job.roomWait.code, 'expired');
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  });
}
