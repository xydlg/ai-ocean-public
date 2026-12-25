import assert from 'node:assert/strict';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {openGuard} from './v380-guard-safety-fixture.mjs';

const minute = 60_000;
const room = {roomId: '382', accountIds: ['381'], leaseId: '3871501'};
const project = {edition: 'standard', id: '383'};
const target = {...project, roomId: room.roomId, accountId: room.accountIds[0], budgetFen: 52_500};
const claim = {action: 'claimManaged', roomLeaseId: room.leaseId, leaseId: '3871502', accountId: target.accountId,
  roomId: room.roomId, durationMinutes: 2, maxActions: 1, targets: [{...project, budgetLimit: {from: 50_000, to: 52_500}}]};
const renew = {action: 'renewRoom', ...room};
const conflict = {status: 409};

function mandate(f) {
  const {policyVersion, settingsVersion} = f.projectPolicy;
  const expiresAt = f.now() + 360 * minute;
  return {action: 'startRoom', ...room, targetCostFen: 5000, targetOrders: 50,
    growth: {mode: 'continuous', autonomous: true, allowBid: false, allowRate: false, allowEnable: false,
      maxRoomSpendFen: 52_500, maxAccountRiskFen: 52_500, maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000,
      maxAccountIncreaseFen: 4000, expiresAt, plannedEndAt: expiresAt, policyVersion, settingsVersion}};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
  const {growthUsage} = await load('growth-risk');
  const {readEvidence, managedObject, managedContext, decisionEvidence, managedReadings} = await load('operations-evidence');
  const session = t => openGuard(t, tenant, {growth: true, trial: false, spendFen: 38_000, orders: 10});

  test(tenant + ' 项目具备调幅权限时，六小时自主授权仍须排除溢价下调并在中心拦截', async t => {
    const {policyBody, releaseVersion} = await load('project-policy');
    const {createManagedSettings} = await load('managed-settings');
    const {operationCounts} = await load('project-runtime');
    const {managedAmounts} = await load('managed-amounts');
    const {roomPlan} = await load('room-plan');
    const {createSafety} = await load('safety');
    const {createOperations} = await load('operations');
    const {createCenterStore, flags} = await load('center-store');
    const createCore = (await load('ocean-core'))[tenant === 'orgbravo' ? 'createOrgbravoCore' : 'createOrgalphaCore'];
    const f = await session(t);
    const {db, now, snapshot, rights, reconciliation} = f;
    const {accountIds, roomId} = room;
    const detail = f.read();
    detail.tasks.push({id: '388', projectId: project.id, enabled: true, budgetMode: 'BUDGET_MODE_SET',
      budgetFen: 10_000, spendFen: 1000, shows: 200, paid: 2, clicks: 5, status: 'ADJUSTING', reasons: ['ENABLE'],
      settingType: 'RATIO', rate: 20, cpaRateOnly: true, cpaBidRate: 20, deepBidRate: null, bidField: null, bidFen: 1200});
    f.set(detail);
    f.report();
    const base = policyBody({tenant, collectionPaused: false, collectionAccountIds: accountIds,
      controlAccountIds: accountIds, actions: ['disable', 'budgetFen', 'bidFen', 'rate'],
      maxBudgetFen: 100_000, maxBidFen: 5000, managedLimits: f.projectPolicy.managedLimits});
    const policyVersion = releaseVersion(base, {collectionAccountIds: accountIds}, {publishedAt: now()});
    const store = createCenterStore(db);
    const settings = createManagedSettings({db, now, project: {...base, policyVersion},
      accounts: () => store.accounts().map(row => row.accountId),
      busy: at => Object.values(operationCounts(db, at)).some(Boolean)});
    const projectPolicy = {...base, policyVersion, settingsVersion: settings.version(), managedLimits: settings.effective()};
    const {write} = createCore({projectPolicy, socketPath: join(dirname(f.file), 'unbound.sock')});
    const deps = {db, now, snapshot, projectPolicy, reconciliation, readDetail: f.read, write};
    const safety = createSafety({...deps, scopeFor: rights.get.bind(rights)});
    const operations = createOperations({...deps, safety, deviceExpiresAt: null,
      controlIdsFor: key => rights.get(key).controlAccountIds,
      refresh: (key, ids, selected) => selected.filter(id => ids.includes(id)).forEach(id => store.request(id, flags.detail))});
    const send = body => operations.dispatch('desk', body);
    const start = mandate({now, projectPolicy});
    const amounts = managedAmounts(db, projectPolicy, null);
    const task = {edition: 'task', id: '388'};
    const change = {...task, roomId, accountId: target.accountId, rate: 19};
    async function prepareRate(view, roomLeaseId, leaseId, requestId) {
      await send({...claim, roomLeaseId, leaseId, targets: [{...task, rateLimit: {from: 20, to: change.rate}}]});
      const [live] = view.rooms;
      const ad = managedObject(view.accounts[0].detail, {...change, awemeId: live.awemeId});
      const decision = decisionEvidence(managedContext(view, live), managedReadings(ad), change, leaseId, now() + 2 * minute);
      return send({action: 'prepare', requestId, leaseId, target: change, source: 'managed', decision});
    }
    try {
      const view = {...snapshot('desk', accountIds), controlAccountIds: accountIds};
      view.health.managedPolicy = amounts.project(view, 'desk');
      view.health.safetyEnabled = true;
      const {autonomous, ...legacy} = start.growth;
      const legacyLease = '3871510';
      await safety.dispatch('desk', {...start, leaseId: legacyLease,
        growth: {...legacy, allowRate: true, expiresAt: now() + 90 * minute}});
      const ticket = await prepareRate(view, legacyLease, '3871511', '3871512');
      assert.equal(ticket.state, 'prepared');
      assert.equal(ticket.sentAt, null);
      await send({action: 'cancel', requestId: ticket.requestId});
      await safety.dispatch('desk', {action: 'stopRoom', ...room, leaseId: legacyLease});
      const lease = await safety.dispatch('desk', start);
      assert.equal(lease.growth.autonomous, true);
      assert.equal(lease.growth.allowRate, false);
      const plan = roomPlan(view, {...start, model: 'sqlite'}, now(), [], lease.strategyHistory);
      const choices = JSON.parse(plan.input).本轮候选;
      assert.ok(choices.some(row => row.action === 'pause'));
      assert.deepEqual(choices.filter(row => row.action === 'adjust'), []);
      const requestId = '3871514';
      await assert.rejects(prepareRate(view, room.leaseId, '3871513', requestId),
        {status: 409, publicMessage: /调幅|本场放量授权/u});
      assert.equal(db.prepare('SELECT 1 FROM td_control_receipt WHERE requestId=?').get(requestId), undefined);
      assert.deepEqual(f.writes(), []);
    } finally {
      await operations.close();
      await safety.close();
    }
  });

  test(tenant + ' 六小时授权持续续租超过两小时，写后缺读、失联和重启均不得重发或释放未决额度', async t => {
    const f = await session(t);
    const send = body => f.operations.dispatch('desk', body);
    const start = mandate(f);
    const initial = await f.funds(start);
    assert.deepEqual(initial.growth, start.growth);
    assert.equal(initial.leaseUntil, f.now() + 90_000);
    for (let i = 1; i <= 130; i++) {
      const recent = Math.max(0, i - 120);
      f.report({advanceMs: minute, spendFen: 38_000 + recent * 1000, orders: 10 + recent});
      const lease = await f.funds(renew);
      assert.equal(lease.leaseUntil, f.now() + 90_000);
    }
    const view = {...f.snapshot('desk', room.accountIds), controlAccountIds: room.accountIds};
    const [live] = view.rooms;
    const usage = () => growthUsage(f.db, {...room, startedAt: live.startedAt, awemeId: live.awemeId,
      at: f.now(), principal: null, leaseId: null});
    const {leaseId} = await send(claim);
    const ad = managedObject(view.accounts[0].detail, {...target, awemeId: live.awemeId});
    const decision = decisionEvidence(managedContext(view, live), managedReadings(ad), target, leaseId, f.now() + 2 * minute);
    const requestId = '3871503';
    const prepared = await send({action: 'prepare', source: 'managed', requestId, leaseId, target, decision});
    assert.equal(prepared.state, 'prepared');
    assert.equal(usage().receipts.room.budgetFen, 2500);
    f.source.exec(`CREATE TRIGGER incomplete AFTER UPDATE ON td_center_detail
      WHEN json_extract(NEW.detail,'$.standard[0].budgetFen')=52500 AND json_extract(NEW.detail,'$.partial')=0 BEGIN
        UPDATE td_center_detail SET detail=json_set(detail,'$.partial',json('true')) WHERE accountId=NEW.accountId;
      END`);
    const commit = {action: 'commit', requestId, confirmParentId: null};
    const review = {action: 'review', requestId};
    assert.equal((await send(commit)).state, 'pending');
    assert.equal(f.read().standard[0].budgetFen, 52_500);
    assert.equal(f.writes().length, 1);
    assert.equal((await send(commit)).state, 'pending');
    assert.equal((await send(review)).state, 'pending');
    f.advance(90_001);
    f.safety.tick();
    assert.equal(f.safety.roomAccounts(f.now()).size, 0);
    await assert.rejects(f.funds(renew), conflict);
    f.safety.recoverStartup();
    await f.safety.idle();
    assert.equal((await send(review)).state, 'pending');
    assert.equal(usage().receipts.accounts[target.accountId].budgetFen, 2500);
    assert.equal(usage().usedBudgetIncreases, 1);
    assert.deepEqual((await f.list()).pending.map(row => row.requestId), [requestId]);
    f.source.exec('DROP TRIGGER incomplete');
    f.set({...f.read(), partial: false});
    f.report({spendFen: 48_100, orders: 21});
    await assert.rejects(f.funds({...start, leaseId: '3871504'}), conflict);
    const [record] = f.writes();
    const {identity, growthAuthorization, growthRisk} = JSON.parse(f.db.prepare(
      'SELECT plan FROM td_control_receipt WHERE requestId=?').get(requestId).plan);
    assert.equal(growthAuthorization.leaseId, room.leaseId);
    assert.equal(growthAuthorization.expiresAt, start.growth.expiresAt);
    assert.equal(growthRisk.roomRiskFen + growthRisk.increaseFen, start.growth.maxRoomSpendFen);
    f.ledger.settle({...record, now: f.now(), state: 'verified',
      receipt: {source: 'gateway', observedAt: f.now(), value: readEvidence(f.read(), identity)}});
    assert.equal((await send(review)).state, 'verified');
    assert.equal((await send(review)).state, 'verified');
    assert.equal((await send(commit)).state, 'verified');
    assert.deepEqual((await f.list()).pending, []);
    assert.equal(usage().receipts.room.budgetFen, 2500);
    assert.equal(usage().usedBudgetIncreases, 1);
    assert.equal(f.writes().length, 1);
    assert.equal(f.safety.roomAccounts(f.now()).size, 0);
  });

  test(tenant + ' 长授权不延长独立止损或资金策略，到期后原租约不能继续操作', async t => {
    const f = await session(t);
    const start = mandate(f);
    await assert.rejects(f.funds({...f.configure, durationMinutes: 360}), {status: 400});
    const [policy] = (await f.funds({...f.configure, durationMinutes: 2})).policies;
    await assert.rejects(f.funds({...f.grant, durationMinutes: 360, limitFen: 50_000}), {status: 400});
    const [grant] = (await f.funds({...f.grant, durationMinutes: 2, limitFen: 50_000})).grants;
    await f.funds(start);
    f.report({advanceMs: minute, spendFen: 49_999, orders: 12});
    const lease = await f.funds(renew);
    assert.equal(lease.leaseUntil, policy.expiresAt);
    assert.equal(grant.expiresAt, policy.expiresAt);
    assert.ok(start.growth.expiresAt > lease.leaseUntil);
    f.report({advanceMs: minute, spendFen: 50_000});
    f.safety.patrol();
    await f.safety.idle();
    await assert.rejects(f.funds(renew), conflict);
    assert.equal(f.safety.roomAccounts(f.now()).size, 0);
    assert.equal((await f.list()).grants[0].status, 'revoked');
    assert.equal(f.read().standard[0].enabled, true);
    assert.deepEqual(f.writes(), []);
  });

  for (const protectedRoom of [false, true]) {
    test(tenant + ' 设备断线后' + (protectedRoom ? '仅已独立授权的对象触线暂停一次' : '达到增长上限也不能自行停投'), async t => {
      const f = await session(t);
      const start = mandate(f);
      if (protectedRoom) {
        await f.funds(f.configure);
        await f.funds({...f.grant, limitFen: 50_000, leadFen: 500});
      } else {
        f.rights.get('desk').stopLossAccountIds = [];
        start.growth.maxRoomSpendFen = 49_500;
      }
      await f.funds(start);
      f.report({advanceMs: 90_001, spendFen: 49_499, orders: 12});
      f.safety.tick();
      await f.safety.idle();
      assert.equal(f.safety.roomAccounts(f.now()).size, 0);
      await assert.rejects(f.funds(renew), conflict);
      await assert.rejects(f.operations.dispatch('desk', claim), conflict);
      assert.deepEqual(f.writes(), []);
      f.report({spendFen: 49_500});
      f.safety.patrol();
      await f.safety.idle();
      f.safety.tick();
      await f.safety.idle();
      const {grants} = await f.list();
      assert.equal(f.read().standard[0].enabled, !protectedRoom);
      if (!protectedRoom) {
        assert.deepEqual(grants, []);
        f.report({spendFen: 49_501});
        f.safety.tick();
        await f.safety.idle();
        assert.equal(f.read().standard[0].enabled, true);
        assert.deepEqual(f.writes(), []);
        return;
      }
      assert.equal(grants.length, 1);
      assert.equal(grants[0].status, 'verified');
      assert.equal(grants[0].thresholdFen, 49_500);
      assert.equal(grants[0].expiresAt - grants[0].createdAt, f.grant.durationMinutes * minute);
      assert.deepEqual(f.writes().map(row => [row.evidence.source, row.command.id, row.command.enabled]),
        [['safety', project.id, false]]);
    });
  }
}
