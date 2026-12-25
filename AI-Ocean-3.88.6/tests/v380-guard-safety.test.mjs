import assert from 'node:assert/strict';
import {unlinkSync} from 'node:fs';
import test from 'node:test';
import {openGuard} from './v380-guard-safety-fixture.mjs';

const key = {accountId: '381', roomId: '382'};
const project = {edition: 'standard', id: '383'};
const task = {id: '390', projectId: project.id, budgetFen: 10_000, budgetMode: 'BUDGET_MODE_SET',
  enabled: true, spendFen: 25, paid: 1, status: 'ADJUSTING', reasons: ['ENABLE']};
const lease = {action: 'claimManaged', ...key, leaseId: '391', maxActions: 1, durationMinutes: 2};
const sent = f => f.db.prepare('SELECT * FROM td_control_receipt WHERE sentAt IS NOT NULL ORDER BY rowid').all();

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {budgetCommitment, pauseThreshold} = await load('safety-guard');
  const {receiptKey} = await load('operations-receipts');
  const {readEvidence, decisionEvidence, managedContext, managedReadings, managedObject} = await load('operations-evidence');
  const {controlStore} = await load('control-store');

  test(tenant + ' 同一智擎项目预算只计一次，标准版逐单元计算，缺数、归属冲突和无限预算保留未知', async t => {
    const f = await openGuard(t, tenant);
    const detail = f.read(), [parent] = detail.standard;
    const ad = {...parent, parentEnabled: true, projectId: '395', budgetFen: 2000};
    detail.tasks.push(task, {...task, id: '392'});
    detail.marketing.push({...ad, id: '393'}, {...ad, id: '394'}, {...ad, id: '396', enabled: false});
    detail.standard.push({...parent, id: '398', projectId: '398', awemeId: 'other'});
    const check = value => budgetCommitment(value, parent.awemeId, 53_700);
    assert.deepEqual(check(detail), {complete: true, remainingFen: 53_700, risk: false});
    f.set(detail);
    f.report();
    const [policy] = (await f.funds({...f.configure, roomLimitFen: 53_799})).policies;
    assert.deepEqual(policy.commitment, {complete: true, remainingFen: 53_700, risk: true});
    for (const change of [{partial: true}, {tasks: [{...task, projectId: '399'}]}, {standard: [parent, parent]},
      {standard: [{...parent, spendFen: null}]}, {standard: [{...parent, budgetMode: 'BUDGET_MODE_INFINITE'}]},
      {marketing: [{...ad, id: '393', parentEnabled: null}]}, {standard: [{...parent, awemeId: null}]}]) {
      assert.deepEqual(check({...detail, ...change}), {complete: false, remainingFen: null, risk: true});
    }
    assert.deepEqual(f.writes(), []);
  });

  test(tenant + ' 独立止损显式限定原对象和分值，预算模式及金额与独立网关一致', async t => {
    const f = await openGuard(t, tenant);
    await f.funds(f.configure);
    assert.equal(pauseThreshold(f.grant), 1000);
    for (const leadFen of [null, -1, 0.1, 1000, 1001, '10']) {
      await assert.rejects(f.funds({...f.grant, leadFen}), {status: 400});
    }
    for (const change of [{enabled: true}, {budgetFen: Number.MAX_SAFE_INTEGER}, {limitFen: Number.MAX_SAFE_INTEGER},
      {bidFen: 1000}, {source: 'managed'}]) await assert.rejects(f.funds({...f.grant, ...change}), {status: 400});
    await assert.rejects(f.funds({...f.grant, leadFen: 900}), {status: 409});
    const detail = f.read();
    detail.tasks = [task];
    detail.standard[0].budgetMode = null;
    f.set(detail);
    f.report();
    await assert.rejects(f.funds(f.grant), {status: 409});
    const child = {...f.grant, edition: 'task', id: task.id, budgetFen: task.budgetFen};
    await assert.rejects(f.funds(child), {status: 409});
    detail.standard[0].budgetMode = 'BUDGET_MODE_TOTAL';
    detail.tasks = [{...task, budgetMode: 'BUDGET_MODE_DAY'}];
    f.set(detail);
    f.report();
    await assert.rejects(f.funds(child), {status: 409});
    f.rights.get('desk').expiresAt = f.now() + 59_999;
    await assert.rejects(f.funds(f.grant), {status: 409});
    assert.deepEqual((await f.list()).grants, []);
    assert.deepEqual(sent(f), []);
  });

  test(tenant + ' 设备失联后只保留既有暂停授权，提前额边界触发一次，审批与独立回读可追溯', async t => {
    const f = await openGuard(t, tenant, {trial: false, deliveryMs: 231});
    await f.funds(f.configure);
    const [grant] = (await f.funds({...f.grant, leadFen: 200})).grants;
    assert.equal(grant.thresholdFen, 800);
    await assert.rejects(f.operations.dispatch('desk', {...lease, leaseId: '389',
      targets: [{...project, enable: true, pause: false}]}), {status: 409});
    await f.operations.dispatch('desk', {...lease, targets: [{...project, enable: false, pause: true}]});
    f.report({spendFen: 799, advanceMs: 90_001});
    f.safety.patrol();
    await f.safety.idle();
    assert.equal(f.db.prepare("SELECT leaseUntil FROM td_managed_lease WHERE leaseId='391'").get().leaseUntil, null);
    assert.equal((await f.list()).grants[0].status, 'armed');
    assert.ok(f.safety.monitoredAccounts(f.now()).has(key.accountId));
    assert.equal(f.read().standard[0].enabled, true);
    assert.deepEqual(sent(f), []);
    f.report({spendFen: 800});
    const expected = f.read();
    expected.standard[0].enabled = false;
    f.safety.patrol();
    f.safety.patrol();
    await f.safety.idle();
    f.safety.patrol();
    const status = await f.list();
    assert.equal(status.grants[0].status, 'verified');
    assert.equal(status.alerts[0].objects[0].status, 'paused');
    assert.deepEqual(f.read(), expected);
    assert.equal(sent(f).length, 1);
    assert.equal(f.writes().length, 1);
    const [receipt] = f.writes(), [row] = sent(f);
    assert.equal(receipt.requestId, status.grants[0].requestId);
    assert.equal(receipt.approvalDigest, receiptKey(row).approvalDigest);
    assert.equal(receipt.policyVersion, f.projectPolicy.policyVersion);
    assert.equal(receipt.evidence.source, 'safety');
    assert.deepEqual(receipt.evidence.guard, {grantId: grant.grantId, createdAt: grant.createdAt,
      expiresAt: grant.expiresAt, budgetFen: grant.budgetFen, limitFen: grant.limitFen, roomId: key.roomId});
    assert.equal(receipt.command.enabled, false);
    assert.equal(receipt.command.id, project.id);
    assert.equal(JSON.parse(row.observed).enabled, false);
    const step = f.db.prepare('SELECT * FROM td_control_step WHERE requestId=? AND step=1').get(row.requestId);
    assert.equal(step.state, 'verified');
    assert.equal(step.dispatchedAt, row.sentAt);
    assert.equal(step.approvalDigest, receipt.approvalDigest);
    assert.equal(step.gatewayCreatedAt, receipt.createdAt);
    assert.equal(step.gatewaySentAt, receipt.sentAt);
    assert.equal(step.gatewaySentAt, row.sentAt + 231);
    assert.equal(step.gatewayUpdatedAt, receipt.updatedAt);
    assert.equal(step.observedAt, row.observedAt);
    assert.equal(status.grants[0].observedAt, row.observedAt);
    assert.ok(step.gatewaySentAt <= step.observedAt && step.observedAt < grant.expiresAt);
    assert.ok(receipt.deadlineAt <= grant.expiresAt - 25_000);
  });

  test(tenant + ' 同场另一户上调在途时不能授权，发送前另有上调未决时也不会写入', async t => {
    const f = await openGuard(t, tenant);
    const store = controlStore(f.db);
    const target = {...key, ...project, accountId: '388', budgetFen: 51_000};
    const plan = {target, identity: target, before: {budgetFen: 50_000}, source: 'managed'};
    const owner = 'operations:desk';
    const reserve = requestId => store.reserve(requestId, 'desk', owner, plan, f.now(), f.now() + 60_000);
    await f.funds(f.configure);
    reserve('402');
    await assert.rejects(f.funds(f.grant), {status: 409});
    assert.ok(store.revoke(f.now(), 'desk', '402'));
    await f.funds(f.grant);
    f.report({spendFen: 1000});
    f.safety.tick();
    reserve('403');
    assert.ok(store.claim('403', owner, f.now()));
    assert.ok(store.send('403', owner, 0, f.now(), f.now() + 10_000));
    await f.safety.idle();
    assert.equal((await f.list()).grants[0].status, 'skipped');
    assert.deepEqual(sent(f).map(row => row.requestId), ['403']);
    assert.equal(f.read().standard[0].enabled, true);
  });

  for (const edition of ['marketing', 'task']) {
    test(tenant + ' 按原授权暂停' + (edition === 'task' ? '任务' : '营销单元') + '，父项目和兄弟对象保持原值', async t => {
      const f = await openGuard(t, tenant);
      const detail = f.read(), collection = edition === 'task' ? 'tasks' : edition;
      const ad = edition === 'task' ? task : {...detail.standard[0], projectId: '395', id: '396', parentEnabled: true};
      detail[collection] = [ad, {...ad, id: '397'}];
      f.set(detail);
      f.report();
      await f.funds(f.configure);
      await f.funds({...f.grant, edition, id: ad.id, projectId: ad.projectId, budgetFen: ad.budgetFen});
      f.report({spendFen: 1000});
      const expected = f.read();
      expected[collection][0].enabled = false;
      if (edition === 'task') Object.assign(expected.tasks[0], {status: 'UNADJUSTED', reasons: ['DISABLE']});
      f.safety.patrol();
      await f.safety.idle();
      assert.equal((await f.list()).grants[0].status, 'verified');
      assert.deepEqual(f.read(), expected);
      assert.deepEqual(f.writes().map(row => row.command.id), [ad.id]);
    });
  }

  for (const enabled of [true, null]) {
    test(tenant + ' 未选主播的广告' + (enabled ? '在投' : '状态未知') + '时不展示完整预算，降险仍可执行', async t => {
      const f = await openGuard(t, tenant);
      const detail = f.read();
      detail.standard.push({...detail.standard[0], id: '398', projectId: '398', awemeId: 'other', enabled});
      f.set(detail);
      const liveAwemes = ['test_380'];
      f.report({liveAwemes});
      const [account] = f.snapshot('desk', [key.accountId]).accounts;
      assert.equal(account.detail.standard.length, 1);
      assert.equal(account.budgetCoverage, enabled ? 'incomplete' : 'unknown');
      const [policy] = (await f.funds(f.configure)).policies;
      assert.deepEqual(policy.commitment, {complete: false, remainingFen: null, risk: true});
      await f.funds(f.grant);
      f.report({liveAwemes, spendFen: 1000});
      f.safety.patrol();
      await f.safety.idle();
      assert.equal((await f.list()).grants[0].status, 'verified');
      assert.deepEqual(f.read().standard.map(row => row.enabled), [false, enabled]);
    });
  }

  async function growthSession(t, guardFirst, limitFen = 53_500) {
    const f = await openGuard(t, tenant, {trial: false, growth: true, spendFen: 38_000, orders: 10});
    const {settingsVersion, policyVersion} = f.projectPolicy;
    const growth = {mode: 'first', maxRoomSpendFen: 52_500, maxAccountRiskFen: 52_500, maxIncreaseFen: 2500,
      maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 4000, policyVersion, settingsVersion, allowEnable: false,
      allowBid: false, allowRate: false, expiresAt: f.now() + 40 * 60_000};
    const room = {roomId: key.roomId, accountIds: [key.accountId], leaseId: '410'};
    const protect = () => f.funds({...f.grant, durationMinutes: 20, limitFen, leadFen: 1000});
    const send = body => f.operations.dispatch('desk', body);
    await f.funds(f.configure);
    if (guardFirst) await protect();
    await f.funds({action: 'startRoom', ...room, targetCostFen: 5000, targetOrders: 50, growth});
    if (!guardFirst) await protect();
    for (let i = 1; i <= 10; i++) {
      f.report({advanceMs: 60_000, spendFen: 38_000 + i * 1000, orders: 10 + i});
      await f.funds({action: 'renewRoom', ...room});
    }
    const target = {...key, ...project, budgetFen: 52_500};
    const claim = send({...lease, roomLeaseId: room.leaseId,
      targets: [{...project, budgetLimit: {from: 50_000, to: target.budgetFen}}]});
    if (limitFen - 1000 < target.budgetFen) {
      await assert.rejects(claim, {status: 409});
      return f;
    }
    const {leaseId} = await claim;
    const view = {...f.snapshot('desk', room.accountIds), controlAccountIds: room.accountIds};
    const [session] = view.rooms;
    const object = managedObject(view.accounts[0].detail, {...target, awemeId: session.awemeId});
    const decision = decisionEvidence(managedContext(view, session), managedReadings(object), target, leaseId, f.now() + 120_000);
    const ticket = await send({action: 'prepare', source: 'managed', requestId: '411', target, leaseId, decision});
    assert.equal(ticket.state, 'prepared');
    const result = await send({action: 'commit', requestId: ticket.requestId, confirmParentId: null});
    assert.equal(result.state, 'verified');
    assert.equal(f.read().standard[0].budgetFen, target.budgetFen);
    return f;
  }

  test(tenant + ' 当期消耗和剩余承诺加本次上调超过提前止损线时拒绝增长', async t => {
    const f = await growthSession(t, true, 50_000);
    assert.deepEqual(sent(f), []);
    assert.deepEqual(f.writes(), []);
    assert.equal((await f.list()).grants[0].status, 'armed');
  });

  test(tenant + ' 先独立授权后同场放量，已核实的增预算不改变止损线，断线后仍能暂停', async t => {
    const f = await growthSession(t, true);
    f.report({advanceMs: 90_001, spendFen: 52_499, orders: 21});
    f.safety.patrol();
    await f.safety.idle();
    const status = await f.list(), [grant] = status.grants;
    assert.equal(grant.status, 'armed');
    assert.equal(grant.budgetFen, 50_000);
    assert.equal(grant.currentBudgetFen, 52_500);
    assert.equal(grant.thresholdFen, 52_500);
    assert.equal(grant.expiresAt - grant.createdAt, 20 * 60_000);
    assert.equal(status.audit.find(row => row.action === 'followGrowth').requestId, '411');
    f.report({spendFen: 52_500});
    f.safety.patrol();
    await f.safety.idle();
    assert.equal((await f.list()).grants[0].status, 'verified');
    const writes = f.writes();
    assert.deepEqual(writes.map(row => row.evidence.source), ['managed', 'safety']);
    assert.equal(writes[1].evidence.guard.budgetFen, 52_500);
    assert.equal(writes[1].evidence.guard.limitFen, 53_500);
    assert.equal(writes[1].evidence.guard.grantId, grant.grantId);
    assert.equal(f.read().standard[0].enabled, false);
  });

  test(tenant + ' 先授权放量后独立止损，已核实的增长不能掩盖额外人工调价', async t => {
    const f = await growthSession(t, false);
    const detail = f.read();
    detail.standard[0].bidFen++;
    f.set(detail);
    f.report({advanceMs: 90_001, spendFen: 52_500, orders: 21});
    f.safety.patrol();
    await f.safety.idle();
    const [grant] = (await f.list()).grants;
    assert.equal(grant.status, 'revoked');
    assert.equal(grant.currentBudgetFen, 50_000);
    assert.deepEqual(f.writes().map(row => row.evidence.source), ['managed']);
    assert.equal(f.read().standard[0].enabled, true);
  });

  test(tenant + ' 增长回执缺失网关发送时间时不得采用新预算执行暂停', async t => {
    const f = await growthSession(t, true);
    const erased = f.db.prepare("UPDATE td_control_step SET gatewaySentAt=NULL WHERE requestId='411' AND step=1").run();
    assert.equal(erased.changes, 1);
    f.report({advanceMs: 90_001, spendFen: 52_500, orders: 21});
    f.safety.patrol();
    await f.safety.idle();
    const [grant] = (await f.list()).grants;
    assert.equal(grant.status, 'revoked');
    assert.equal(grant.currentBudgetFen, 50_000);
    assert.deepEqual(f.writes().map(row => row.evidence.source), ['managed']);
    assert.equal(f.read().standard[0].enabled, true);
  });

  test(tenant + ' 网关预留后超过发送截止时间，有可核对的取消回执且未改广告', async t => {
    const f = await openGuard(t, tenant, {deliveryMs: 10_000});
    await f.funds(f.configure);
    await f.funds(f.grant);
    f.report({spendFen: 1000});
    f.safety.tick();
    await f.safety.idle();
    const [row] = sent(f);
    assert.equal(row.state, 'skipped');
    const step = f.db.prepare('SELECT * FROM td_control_step WHERE requestId=?').get(row.requestId);
    assert.equal(step.approvalDigest, receiptKey(row).approvalDigest);
    assert.equal(step.state, 'cancelled');
    assert.equal(step.gatewaySentAt, null);
    assert.deepEqual(f.writes(), []);
    assert.equal(f.read().standard[0].enabled, true);
  });

  for (const reason of ['撤销授权', '过期', '不足提交和回读时间', '项目已变更', '独立原值已变更']) {
    test(tenant + ' 发送前' + reason + '不落发送许可，不提交暂停', async t => {
      const f = await openGuard(t, tenant);
      await f.funds(f.configure);
      await assert.rejects(f.funds({...f.grant, durationMinutes: 1}), {status: 400});
      const [{grantId}] = (await f.funds({...f.grant, durationMinutes: 2})).grants;
      const advanceMs = reason === '不足提交和回读时间' ? 85_000 : 1000;
      f.report({spendFen: 1000, advanceMs});
      if (reason === '独立原值已变更') {
        const detail = f.read();
        detail.standard[0].bidFen++;
        f.set(detail);
      }
      f.safety.tick();
      assert.equal(f.db.prepare('SELECT status FROM td_safety_grant').get().status, 'checking');
      if (reason === '撤销授权') await f.funds({action: 'revoke', grantId});
      if (reason === '过期') f.advance(119_000);
      if (reason === '不足提交和回读时间') f.advance(1);
      if (reason === '项目已变更') unlinkSync(f.file);
      await f.safety.idle();
      assert.deepEqual(sent(f), []);
      assert.deepEqual(f.writes(), []);
      assert.equal(f.read().standard[0].enabled, true);
      assert.equal((await f.list()).grants[0].status, reason === '撤销授权' ? 'revoked' : 'skipped');
    });
  }

  test(tenant + ' 写后读数不完整时按原请求锁定，撤销与重启不重发，凭原账本和独立回读结案', async t => {
    const f = await openGuard(t, tenant);
    await f.funds(f.configure);
    const [{grantId}] = (await f.funds(f.grant)).grants;
    f.report({spendFen: 1000});
    f.source.exec(`CREATE TRIGGER lose_detail AFTER UPDATE ON td_center_detail WHEN json_extract(NEW.detail,'$.partial')=0 BEGIN
      UPDATE td_center_detail SET detail=json_set(detail,'$.partial',json('true')) WHERE accountId=NEW.accountId;
    END`);
    f.safety.tick();
    await f.safety.idle();
    const [pending] = (await f.list()).pending;
    assert.equal(pending.source, 'safety');
    assert.equal(f.read().standard[0].enabled, false);
    await f.funds({action: 'revoke', grantId});
    await f.safety.idle();
    f.safety.recoverStartup();
    await f.safety.idle();
    assert.equal((await f.list()).pending[0].requestId, pending.requestId);
    assert.equal(sent(f).length, 1);
    assert.equal(f.writes().length, 1);
    f.source.exec('DROP TRIGGER lose_detail');
    f.set({...f.read(), partial: false});
    const [record] = f.writes();
    f.ledger.settle({...record, now: f.now(), state: 'verified', receipt: {source: 'gateway',
      observedAt: f.now(), value: readEvidence(f.read(), JSON.parse(sent(f)[0].plan).identity)}});
    f.advance(10_000);
    const admin = request => f.safety.dispatch('admin', request);
    const {requestId} = pending;
    const [review] = (await admin({action: 'inspect', requestId})).pending;
    assert.equal(review.outcome, 'verified');
    const closed = await admin({action: 'resolve', requestId, reviewId: review.reviewId, reason: '按原请求确认平台已暂停'});
    assert.equal(closed.grants[0].status, 'verified');
    assert.deepEqual(closed.pending, []);
    assert.equal(f.writes().length, 1);
  });
}
