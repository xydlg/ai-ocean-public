import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const start = Date.parse('2026-12-23T10:00:00+08:00'), device = 'desktop_387';
const accountId = '3881801', accountIds = [accountId], roomId = '3881802', awemeId = 'host_38818';
const id = '3881803', anchorId = '3881804', leaseId = '3881805', requestId = '3881806';
const room = {roomId, accountIds, leaseId: '3881807'};
const goal = {targetCostFen: 2000, targetOrders: 50};
const versions = {policyVersion: 'ab'.repeat(32), settingsVersion: 'cd'.repeat(32)};
const caps = {maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 4000};
const growth = {...versions, ...caps, mode: 'continuous', autonomous: true, allowBid: false, allowRate: false,
  allowEnable: false, maxRoomSpendFen: 80_000, maxAccountRiskFen: 60_000,
  expiresAt: start + 3_600_000, plannedEndAt: start + 3_600_000};
const projectPolicy = {...versions, actions: ['disable', 'budgetFen'], maxBudgetFen: 100_000, maxBidFen: 0,
  managedLimits: {budgetFen: {...caps, maxValueFen: 100_000, maxIncreaseBps: 1000}}};
const entry = {edition: 'standard', id, enable: false, pause: true};
const target = {roomId, accountId, edition: 'standard', id, enabled: false};
const claim = {action: 'claimManaged', roomId, accountId, leaseId, roomLeaseId: room.leaseId,
  durationMinutes: 2, maxActions: 1, targets: [entry]};
const fingerprints387 = {
  orgbravo: 'facbb0217198ad81d993d456805940c3d8b90e2b3c3827abca47658a18dff1c4',
  orgalpha: 'e7e51c8cd6ae19a80cd280bd6fb3302deef0fa36bb789c5886496858fb1cfe0e',
};
const conflict = {status: 409};
const encode = value => Buffer.from(JSON.stringify(value));

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {createCenter} = await load('center');
  const {createOperations} = await load('operations');
  const {createSafety} = await load('safety');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {managedAmounts} = await load('managed-amounts');
  const {parseServerJson} = await load('server-config');
  const createCore = (await load('ocean-core'))[company === 'orgbravo' ? 'createOrgbravoCore' : 'createOrgalphaCore'];
  const {managedRequest, intervalMs} = await load('managed-policy');
  const {assertRoomCurrent, inspectRoom, roomLease, roomIdentity, selectedOperation} = await load('room-managed');
  const {decisionEvidence} = await load('operations-evidence');
  const {parseServerJson: parseReply} = await load(company === 'orgbravo' ? 'server-config' : 'client-validation');
  const decision387 = {deadlineAt: start + 60_000, fingerprint: fingerprints387[company]};
  const prepare387 = {action: 'prepare', source: 'managed', requestId, target, leaseId, decision: decision387};

  async function session(t, age, issue) {
    const db = new DatabaseSync(':memory:');
    let at = start;
    const now = () => at;
    db.exec(`CREATE TABLE live(accountId TEXT PRIMARY KEY, roomId TEXT, awemeId TEXT, anchorId TEXT,
      startedAt INTEGER, id TEXT, settingsAt INTEGER, issue TEXT, spendFen INTEGER) STRICT;
      CREATE TABLE paid(paidAt INTEGER PRIMARY KEY) STRICT`);
    db.prepare('INSERT INTO live VALUES(?,?,?,?,?,?,?,?,?)').run(accountId, roomId, awemeId, anchorId,
      start - 600_000, id, start - age, issue ?? null, 3200);
    db.prepare('INSERT INTO paid VALUES(?),(?)').run(start - 2000, start - 1000);
    const count = db.prepare('SELECT count(*) AS n FROM paid WHERE paidAt>=? AND paidAt<?');
    function orders(queries, signal, cutoffs) {
      signal?.throwIfAborted();
      return {asOf: at, partial: false, rows: queries.map(({name, from, to}, i) => {
        const through = cutoffs?.[i];
        return {name, from, to, partial: false, count: count.get(from, to ?? at).n,
          ...(through != null && {basis: {through, count: count.get(from, through).n}})};
      })};
    }
    const ocean = {
      directory: () => db.prepare('SELECT accountId FROM live').all(),
      awemes: key => db.prepare("SELECT awemeId,'本地主播' AS name FROM live WHERE accountId=?").all(key),
      rooms: key => db.prepare(`SELECT roomId,anchorId,awemeId,startedAt,'LIVING' AS status,NULL AS endedAt,
        spendFen AS reportedSpendFen,(SELECT count(*) FROM paid) AS reportedPaid FROM live WHERE accountId=?`).all(key),
      costs: () => db.prepare('SELECT accountId,spendFen FROM live').all(),
      detail(key) {
        const {settingsAt, issue, ...ad} = db.prepare(`SELECT id,id AS projectId,awemeId,spendFen,settingsAt,issue,
          (SELECT count(*) FROM paid) AS paid FROM live WHERE accountId=?`).get(key);
        return {settingsAt, materialsAt: at, issues: issue ? [issue] : [], partial: !!issue,
          standard: [{...ad, enabled: true, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidField: 'cpa_bid',
            bidFen: 1000, shows: 200, clicks: 20}], marketing: [], tasks: [], materials: []};
      },
    };
    const center = createCenter({db, ocean, now, managedAccounts: time => safety.roomAccounts(time),
      ...(company === 'orgbravo' ? {orders, orderNames: {[awemeId]: '本地主播'}} : {adScope: 'account'})});
    const limit = {deviceId: device, principal: device, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const rights = scopeOf(limit, initialPolicy(limit, false), new Map());
    const scopeFor = key => key === device && {...rights, operatorId: device, stopLossAccountIds: []};
    const {write, reconciliation} = createCore({projectPolicy, socketPath: '/dev/null/offline-38818.sock'});
    const deps = {db, now, snapshot: center.snapshot, readDetail: ocean.detail, projectPolicy, write, reconciliation};
    const safety = createSafety({...deps, scopeFor});
    const ops = createOperations({...deps, safety, deviceExpiresAt: null, refresh: center.refresh,
      controlIdsFor: key => scopeFor(key).controlAccountIds});
    const amounts = managedAmounts(db, projectPolicy, null);
    const receipts = () => db.prepare('SELECT requestId,sentAt FROM td_control_receipt').all();
    t.after(async () => {
      await ops.close();
      await safety.close();
      await center.close();
      const sent = receipts().filter(row => row.sentAt != null);
      db.close();
      assert.deepEqual(sent, []);
    });
    await center.tick();
    function readState(scope) {
      const view = center.snapshot(device, accountIds, scope);
      view.controlAccountIds = rights.managedAccountIds;
      view.health.safetyEnabled = true;
      view.health.managedPolicy = amounts.project(view, device);
      return parseReply(encode(view));
    }
    const grant = managedRequest({action: 'start', model: 'offline', roomId, accountIds, ...goal, growth});
    const job = {grant, lease: room, controller: new AbortController(), identity: roomIdentity(readState().rooms[0])};
    const funds = body => safety.dispatch(device, parseServerJson(encode(body)));
    async function send(envelope, signal) {
      signal.throwIfAborted();
      const body = parseServerJson(encode(envelope));
      const {action} = body.request;
      assert.deepEqual(body, {action: 'workspace', domain: 'safety',
        request: {action, ...room, ...(action === 'startRoom' && {...goal, growth})}});
      const data = await safety.dispatch(device, body.request);
      return parseReply(encode({ok: true, data}));
    }
    const lease = action => roomLease(send, job, action, t.signal);
    async function dispatch(body) {
      const reply = await ops.dispatch(device, parseServerJson(encode(body)));
      return parseReply(encode(reply));
    }
    function inspect() {
      job.roomSummary = readState('summary');
      return inspectRoom({readState, now}, job);
    }
    return {readState, job, lease, funds, dispatch, inspect, receipts, now, async advance(ms) { at += ms; await center.tick(); }};
  }

  test(company + ' 3.88 中心与 3.87 托管协议 2.0 互通，续租和重放不能改变授权', async t => {
    const {clientBuild, clientVersion, clientProtocol} = await load('client-config');
    const {releaseBuild, releaseVersion, releaseProtocol} = await load('center-version');
    assert.deepEqual([releaseBuild, releaseVersion, releaseProtocol], ['3.88.6', '3.88', '2.0']);
    assert.deepEqual([clientBuild, clientVersion, clientProtocol], [releaseBuild, releaseVersion, releaseProtocol]);
    assert.equal(intervalMs, 120_000);
    const f = await session(t, 0);
    const view = f.readState();
    assert.equal(view.version, '2.0');
    assert.equal(view.company, company);
    for (const field of ['policyVersion', 'settingsVersion']) {
      await assert.rejects(f.funds({action: 'startRoom', ...room, ...goal, growth: {...growth, [field]: 'ef'.repeat(32)}}), conflict);
    }
    assert.ok(await f.lease('claimManaged') > start);
    assert.deepEqual(f.job.grant.growth, growth);
    assert.ok(Array.isArray(f.job.strategyHistory));
    await assert.rejects(f.lease('claimManaged'), conflict);
    await assert.rejects(f.funds({action: 'renewRoom', ...room, growth: {...growth, maxIncreaseFen: 2501}}), {status: 400});
    assert.ok(await f.lease('renewManaged') > start);
    const ready = await f.inspect();
    assert.equal(ready.readyUntil, start + 120_000);
    assert.throws(() => assertRoomCurrent({...view, version: '3.88'}, f.job.grant, f.job.identity, start, ready.baseline),
      {status: 403});
    assert.equal(await f.lease('releaseManaged'), null);
    await assert.rejects(f.lease('renewManaged'), conflict);
    await assert.rejects(f.dispatch(claim), conflict);
    assert.deepEqual(f.receipts(), []);
  });

  test(company + ' 3.87 初判和两级租约仍有效时，原始配置满两分钟也必须拒绝预备', async t => {
    const f = await session(t, 60_001);
    const roomUntil = await f.lease('claimManaged');
    const lease = await f.dispatch(claim);
    await f.advance(59_999);
    assert.ok(Math.min(roomUntil, lease.leaseUntil, decision387.deadlineAt) > f.now());
    const [row] = f.readState().accounts;
    assert.equal(f.now() - row.detailAt, 120_000);
    assert.ok(row.costAt > row.detailAt && row.metricsAt > row.detailAt);
    await assert.rejects(f.dispatch(prepare387), conflict);
    assert.deepEqual(f.receipts(), []);
  });

  test(company + ' 3.87 初判凭据与 3.88 预备回执都受原始配置的两分钟时限约束', async t => {
    const f = await session(t, 60_000);
    await f.lease('claimManaged');
    const ready = await f.inspect();
    assert.equal(ready.readyUntil, start + 60_000);
    const {exact, before} = selectedOperation({...f.job.grant, leaseId: room.leaseId}, ready,
      {action: 'pause', entry, target});
    assert.deepEqual(exact.targets, claim.targets);
    const decision = decisionEvidence(before.baseline.context, before.baseline.rows[0].growth,
      target, leaseId, ready.readyUntil);
    assert.deepEqual(decision, decision387);
    const lease = await f.dispatch(claim);
    assert.deepEqual(lease, {ok: true, roomId, accountId, leaseId, decisionRequired: true, leaseUntil: start + 90_000});
    const ticket = await f.dispatch(prepare387);
    assert.equal(ticket.state, 'prepared');
    assert.equal(ticket.expiresAt, ready.readyUntil);
    const current = time => assertRoomCurrent(f.readState(accountId), f.job.grant, f.job.identity, time, ready.baseline);
    assert.doesNotThrow(() => current(ready.readyUntil - 1));
    await f.advance(60_000);
    assert.throws(() => current(f.now()), conflict);
    const [row] = f.readState().accounts;
    assert.equal(row.detailAt, start - 60_000);
    assert.equal(row.metricsAt, f.now());
    assert.equal(row.costAt, f.now());
    assert.equal(await f.inspect(), null);
    assert.equal(f.job.roomWait.code, 'detail');
    const replay = await f.dispatch(prepare387);
    assert.partialDeepStrictEqual(replay, {state: 'expired', expiresAt: ready.readyUntil, requestId, sentAt: null});
    assert.equal(f.receipts().length, 1);
  });

  const other = company === 'orgbravo' ? 'orgalpha' : 'orgbravo';
  for (const [label, decision] of [
    ['跨公司复用', {...decision387, fingerprint: fingerprints387[other]}],
    ['仅延长截止时间', {...decision387, deadlineAt: decision387.deadlineAt + 1}],
    ['缺失', undefined],
  ]) {
    test(company + ' 3.87 初判凭据' + label + '时，3.88 中心拒绝预备', async t => {
      const f = await session(t, 0);
      await f.lease('claimManaged');
      await f.dispatch(claim);
      await assert.rejects(f.dispatch({...prepare387, decision}), conflict);
      assert.deepEqual(f.receipts(), []);
    });
  }

  for (const elapsed of [59_999, 60_000]) {
    test(company + ' 3.87 初判在途 ' + elapsed + ' 毫秒，中心独立检查决策期限', async t => {
      const f = await session(t, 0);
      const roomUntil = await f.lease('claimManaged');
      const lease = await f.dispatch(claim);
      await f.advance(elapsed);
      assert.ok(Math.min(roomUntil, lease.leaseUntil) > f.now());
      const ready = await f.inspect();
      assert.ok(ready.readyUntil > f.now());
      if (elapsed < 60_000) {
        const ticket = await f.dispatch(prepare387);
        assert.equal(ticket.state, 'prepared');
        assert.equal(ticket.expiresAt, f.now() + 1);
      } else {
        await assert.rejects(f.dispatch(prepare387), conflict);
        assert.deepEqual(f.receipts(), []);
      }
    });
  }

  for (const [issue, code] of [['standardOwner', 'standardOwner'], ['materialsLimit', 'materials']]) {
    test(company + ' 3.87 客户端与中心都拒绝不完整的明细 ' + issue, async t => {
      const f = await session(t, 0, issue);
      await f.lease('claimManaged');
      const [row] = f.readState().accounts;
      assert.equal(row.detailPartial, true);
      assert.ok(row.detailIssues.includes(issue));
      assert.equal(await f.inspect(), null);
      assert.equal(f.job.roomWait.code, code);
      await assert.rejects(f.dispatch(claim), conflict);
      assert.deepEqual(f.receipts(), []);
    });
  }

  for (const age of [89_999, 90_000, 120_000]) {
    test(company + ' 3.87 领单按配置年龄 ' + age + ' 毫秒核验，最新指标不能代替配置', async t => {
      const f = await session(t, age);
      await f.lease('claimManaged');
      for (const scope of ['summary', accountId, undefined]) {
        const [row] = f.readState(scope).accounts;
        assert.equal(row.detailAt, start - age);
        assert.equal(row.metricsAt, start);
        assert.equal(row.costAt, start);
        assert.equal(row.materialsAt, start);
        assert.equal(row.detailOmitted, scope === 'summary');
      }
      if (age < 90_000) assert.ok((await f.dispatch(claim)).leaseUntil > start);
      else await assert.rejects(f.dispatch(claim), conflict);
      assert.deepEqual(f.receipts(), []);
    });
  }
}
