import assert from 'node:assert/strict';
import test from 'node:test';
import {openGuard} from './v380-guard-safety-fixture.mjs';

const accountId = '381', roomId = '382', projectId = '383';
const request = {action: 'trial', roomId, accountId, edition: 'standard', id: projectId, projectId,
  budgetFen: 50_000, limitFen: 50_000, durationMinutes: 2, enabled: true};
const stop = trialId => ({action: 'stopTrial', trialId});
const lease = {action: 'claimManaged', roomId, accountId, leaseId: '3888', durationMinutes: 2, maxActions: 1,
  targets: [{edition: 'standard', id: projectId, enable: false, pause: true}]};
const configure = fixture => fixture.funds({...fixture.configure, noOrderMinutes: 30, durationMinutes: 30});
const latest = async fixture => (await fixture.list()).trials[0];
const invalid = {status: 400}, denied = {status: 403}, conflict = {status: 409};

function interruptReadback(fixture) {
  fixture.source.exec(`CREATE TRIGGER incomplete AFTER UPDATE OF detail ON td_center_detail
    WHEN json_extract(NEW.detail,'$.partial')=0 BEGIN
    UPDATE td_center_detail SET detail=json_set(detail,'$.partial',json('true')) WHERE accountId=NEW.accountId;
    END`);
  return () => {
    fixture.source.exec('DROP TRIGGER incomplete');
    fixture.set({...fixture.read(), partial: false});
  };
}

async function start(fixture) {
  const {trials: [opening]} = await fixture.funds(request);
  assert.equal(opening.state, 'opening');
  await fixture.safety.idle();
  const current = await latest(fixture);
  assert.equal(current.state, 'running', JSON.stringify(current));
  assert.equal(current.enabled, true);
  assert.ok(current.observedAt >= current.sentAt && current.sentAt >= current.createdAt);
  assert.equal(current.stopAt, current.expiresAt - 75_000);
  assert.equal(current.expiresAt - current.createdAt, 120_000);
  assert.deepEqual(fixture.safety.monitoredAccounts(fixture.now()), new Set([accountId]));
  return current;
}

function receipts(fixture) {
  return fixture.db.prepare('SELECT * FROM td_control_receipt ORDER BY rowid').all().map(row =>
    ({...row, plan: JSON.parse(row.plan), observed: JSON.parse(row.observed)}));
}

async function verifyPaused(fixture) {
  await fixture.safety.idle();
  const current = await latest(fixture);
  assert.equal(current.state, 'stopped', JSON.stringify(current));
  assert.equal(current.enabled, false);
  assert.ok(current.observedAt >= current.sentAt && current.observedAt < current.expiresAt);
  const rows = receipts(fixture);
  assert.equal(rows.length, 2);
  const [opened, paused] = rows;
  assert.equal(opened.requestId, current.requestId);
  assert.equal(paused.requestId, current.pauseRequestId);
  assert.notEqual(opened.requestId, paused.requestId);
  assert.deepEqual(opened.plan.guard, paused.plan.guard);
  assert.equal(opened.plan.guard.grantId, current.trialId);
  assert.equal(opened.plan.source, 'trial');
  assert.equal(paused.plan.source, 'safety');
  assert.equal(opened.expiresAt, current.stopAt);
  assert.equal(paused.expiresAt, current.expiresAt);
  for (const row of rows) {
    const enabled = row === opened;
    assert.equal(row.state, 'verified');
    assert.equal(row.step, 1);
    assert.match(row.owner, /^safety:/u);
    assert.deepEqual(row.plan.layers, ['project']);
    assert.deepEqual(row.plan.target, {roomId, accountId, edition: 'standard', id: projectId, enabled});
    assert.equal(row.observed.enabled, enabled);
    const remote = fixture.ledger.details({requestId: row.requestId, step: 1});
    const local = fixture.db.prepare('SELECT * FROM td_control_step WHERE requestId=? AND step=1').get(row.requestId);
    assert.equal(local.state, 'verified');
    assert.equal(local.approvalDigest, remote.approvalDigest);
    assert.equal(local.gatewaySentAt, remote.sentAt);
    assert.equal(local.observedAt, row.observedAt);
    assert.deepEqual(JSON.parse(local.observed), row.observed);
    assert.equal(remote.state, 'verified');
    assert.deepEqual(remote.evidence.guard, row.plan.guard);
    assert.equal(remote.evidence.source, row.plan.source);
    assert.equal(remote.command.enabled, enabled);
    assert.ok(remote.deadlineAt <= row.expiresAt);
  }
  assert.equal(fixture.read().standard[0].enabled, false);
  assert.equal(fixture.read().standard[0].budgetFen, request.budgetFen);
  fixture.safety.tick();
  await fixture.safety.idle();
  await assert.rejects(fixture.funds(request), conflict);
  await assert.rejects(fixture.funds(stop(current.trialId)), conflict);
  assert.equal(fixture.writes().length, 2);
  return current;
}

for (const company of ['orgbravo', 'orgalpha']) {
  const workspace = (t, options) => openGuard(t, company, {enabled: false, spendFen: 0, orders: 0, ...options});

  test(company + ' 默认未开放试投，独立暂停和普通托管权限不能授权开启', async t => {
    const f = await workspace(t, {trial: false});
    const {permissions, trials} = await f.list();
    assert.equal(permissions.trialEnabled, false);
    assert.deepEqual(permissions.trialAccountIds, []);
    assert.deepEqual(trials, []);
    await assert.rejects(f.funds(request), denied);
    assert.equal(f.writes().length, 0);
    assert.equal(receipts(f).length, 0);
  });

  test(company + ' 必需本场风控，试投期限、广告原预算和账户及场次剩余额度同时受限', async t => {
    const f = await workspace(t);
    f.rights.get('desk').requiresPolicy = true;
    await assert.rejects(f.funds(request), conflict);
    await configure(f);
    for (const invalidFields of [{budgetFen: 0}, {budgetFen: 1.5}, {limitFen: 49_999}, {durationMinutes: 1},
      {durationMinutes: 121}, {enabled: false}, {bidFen: 1}, {rate: 1}, {extra: true},
      {projectId: '999'}, {id: '0'}, {edition: 'other'}]) {
      await assert.rejects(f.funds({...request, ...invalidFields}), invalid);
    }
    await assert.rejects(f.funds({...request, budgetFen: 49_999}), conflict);
    await assert.rejects(f.funds({...request, limitFen: 60_001}), denied);
    await assert.rejects(f.funds({...request, durationMinutes: 11}), denied);
    for (const patch of [{accountLimitFen: 49_999}, {roomLimitFen: 49_999}, {noOrderSpendFen: 49_999},
      {durationMinutes: 1}, {noOrderMinutes: 1}]) {
      await f.funds({...f.configure, durationMinutes: 30, noOrderMinutes: 30, ...patch});
      await assert.rejects(f.funds(request), conflict);
    }
    await f.funds({...f.configure, durationMinutes: 30, noOrderMinutes: 30, accountLimitFen: 50_000});
    await assert.rejects(f.funds({...request, limitFen: 50_001}), conflict);
    assert.equal(f.writes().length, 0);
    assert.equal(receipts(f).length, 0);
  });

  test(company + ' 本场已有成交时不允许冷启动', async t => {
    const f = await workspace(t, {orders: 1, spendFen: 100});
    await configure(f);
    await assert.rejects(f.funds(request), conflict);
    assert.deepEqual((await f.list()).trials, []);
    assert.equal(f.writes().length, 0);
  });

  test(company + ' 同户其他主播在投或开关未知时禁止试投，运行中丢失预算覆盖证据只暂停原广告', async t => {
    for (const [enabled, coverage] of [[true, 'incomplete'], [null, 'unknown']]) {
      const f = await workspace(t);
      function report(hidden) {
        const detail = f.read(), [ad] = detail.standard;
        const other = {...ad, id: '391', projectId: '391', awemeId: 'test_391', enabled: hidden};
        f.set({...detail, standard: [ad, other]});
        f.report({liveAwemes: ['test_380']});
        const [account] = f.snapshot('desk', [accountId]).accounts;
        assert.equal(account.detail.standard.length, 1);
        assert.equal(account.budgetCoverage, hidden === false ? 'confirmed' : coverage);
      }
      report(enabled);
      await configure(f);
      await assert.rejects(f.funds(request), /预算覆盖/u);
      report(false);
      const opening = f.funds(request);
      report(enabled);
      await opening;
      await f.safety.idle();
      assert.equal((await latest(f)).state, 'failed');
      assert.equal(f.writes().length, 0);
      report(false);
      await start(f);
      report(enabled);
      f.safety.tick();
      await f.safety.idle();
      const final = await latest(f);
      assert.equal(final.state, 'stopped');
      assert.equal(final.enabled, false);
      assert.match(final.reason, /预算覆盖/u);
      assert.equal(f.read().standard[1].enabled, enabled);
      assert.deepEqual(f.writes().map(({command}) => [command.id, command.enabled]),
        [[projectId, true], [projectId, false]]);
    }
  });

  test(company + ' 一条试投独占本户和场次，首笔成交仅请求暂停并回读，不改预算或出价', async t => {
    const f = await workspace(t);
    await configure(f);
    const current = await start(f);
    await assert.rejects(f.funds(request), conflict);
    await assert.rejects(configure(f), conflict);
    await assert.rejects(f.funds(f.grant), conflict);
    await assert.rejects(f.operations.dispatch('desk', lease), conflict);
    await assert.rejects(f.funds({action: 'startRoom', accountIds: [accountId], roomId, leaseId: '38301',
      targetCostFen: 1000, targetOrders: 100}), conflict);
    const peer = {...f.rights.get('desk'), operatorId: 'peer', adminAccountIds: []};
    f.rights.set('peer', peer);
    assert.deepEqual((await f.safety.dispatch('peer', {action: 'list'})).trials, []);
    await assert.rejects(f.safety.dispatch('peer', stop(current.trialId)), denied);
    f.report({advanceMs: 1000, spendFen: 100, orders: 1});
    f.safety.tick();
    const final = await verifyPaused(f);
    assert.match(final.reason, company === 'orgbravo' ? /已出单/u : /已有归因付费/u);
  });

  test(company + ' 不能连开父项目和子任务，未知或无限预算及消耗无法核算时拒绝试投', async t => {
    const f = await workspace(t);
    await configure(f);
    const ad = f.read().standard[0];
    const task = {...ad, id: '389', status: 'ADJUSTING', reasons: ['ENABLE'], enabled: true, budgetMode: 'BUDGET_MODE_SET'};
    const unit = {...ad, id: '390', projectId: '391', parentEnabled: false};
    for (const original of [{...ad, enabled: true}, {...ad, status: 'PROJECT_STATUS_DELETE'},
      {...ad, budgetMode: 'BUDGET_MODE_INFINITE', budgetFen: null}, {...ad, budgetMode: 'other'}]) {
      f.set({...f.read(), standard: [original]});
      f.report();
      await assert.rejects(f.funds(request), /试投|托管/u);
    }
    f.set({...f.read(), standard: [ad], tasks: [task], marketing: [unit]});
    f.report();
    await assert.rejects(f.funds(request), /任务/u);
    await assert.rejects(f.funds({...request, edition: 'marketing', projectId: unit.projectId, id: unit.id}), /父项目/u);
    f.set({...f.read(), tasks: [{...task, enabled: false, reasons: ['DISABLE'], status: 'UNADJUSTED'}],
      marketing: [{...unit, parentEnabled: true, spendFen: null}]});
    f.report();
    await assert.rejects(f.funds({...request, edition: 'task', id: task.id}), /父项目/u);
    await assert.rejects(f.funds({...request, edition: 'marketing', projectId: unit.projectId, id: unit.id}), conflict);
    assert.equal(receipts(f).length, 0);
    assert.equal(f.writes().length, 0);
  });

  test(company + ' 营销单元和有限预算溢价任务只切换原对象，任务不重复占用父项目预算', async t => {
    for (const edition of ['marketing', 'task']) {
      const f = await workspace(t);
      const task = edition === 'task';
      const ad = f.read().standard[0], id = task ? '387' : '388';
      const original = {...ad, id, projectId: task ? projectId : '389', spendFen: 1000};
      const unit = task ? {...original, status: 'UNADJUSTED', reasons: ['DISABLE'],
        budgetMode: 'BUDGET_MODE_SET', settingType: 'ABSOLUTE', cpaRateOnly: false} :
        {...original, parentEnabled: true};
      const field = task ? 'tasks' : 'marketing';
      f.set({...f.read(), standard: [{...ad, enabled: task}], [field]: [unit]});
      f.report();
      await f.funds({...f.configure, accountLimitFen: 50_000, roomLimitFen: 50_000});
      const body = {...request, edition, id, projectId: unit.projectId};
      const {trials: [{trialId}]} = await f.funds(body);
      await f.safety.idle();
      assert.equal((await latest(f)).state, 'running');
      assert.equal(f.read()[field][0].enabled, true);
      assert.equal(f.read().standard[0].enabled, task);
      await f.funds(stop(trialId));
      await f.safety.idle();
      assert.equal((await latest(f)).state, 'stopped');
      assert.equal(f.read()[field][0].enabled, false);
      assert.equal(f.read().standard[0].enabled, task);
      const [opened, closed] = receipts(f);
      assert.equal(opened.plan.growthIncreaseFen, 49_000);
      assert.equal(closed.plan.growthIncreaseFen, undefined);
      assert.deepEqual(f.writes().map(({command}) => [command.id, command.layer, command.enabled]),
        [[id, task ? 'task' : 'promotion', true], [id, task ? 'task' : 'promotion', false]]);
    }
  });

  test(company + ' 提交前原值、设备权限或剩余时间变化使本次开启失效，原请求不能重放', async t => {
    const f = await workspace(t);
    await configure(f);
    const original = f.read();
    f.set({...original, standard: [{...original.standard[0], budgetFen: 51_000}]});
    await f.funds(request);
    await f.safety.idle();
    const failed = await latest(f);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.sentAt, null);
    assert.equal(receipts(f)[0].state, 'skipped');
    await assert.rejects(f.funds(stop(failed.trialId)), conflict);
    await assert.rejects(f.operations.dispatch('desk', {action: 'commit', requestId: failed.requestId, confirmParentId: null}), denied);
    f.set(original);
    const opening = f.funds(request);
    f.advance(12_000);
    await opening;
    await f.safety.idle();
    assert.equal((await latest(f)).state, 'failed');
    assert.equal(f.writes().length, 0);
    const current = f.funds(request);
    f.rights.get('desk').managedAccountIds = [];
    await current;
    await f.safety.idle();
    assert.ok(receipts(f).every(row => row.sentAt === null));
    assert.equal(f.writes().length, 0);
    assert.equal(f.read().standard[0].enabled, false);
  });

  test(company + ' 试投消耗达到金额上限就暂停，无需等待到期', async t => {
    const f = await workspace(t);
    await configure(f);
    const {stopAt} = await start(f);
    f.report({spendFen: 50_000});
    f.safety.tick();
    const final = await verifyPaused(f);
    assert.match(final.reason, /限额/u);
    assert.ok(final.observedAt < stopAt);
  });

  test(company + ' 同户同主播切换场次后不再依据旧场次自动暂停', async t => {
    const f = await workspace(t);
    await configure(f);
    await start(f);
    const changed = f.db.prepare(`UPDATE td_center_account SET data=json_set(data,'$.rooms.rows[0].roomId','388')
      WHERE accountId=? AND json_extract(data,'$.rooms.rows[0].roomId')=?`).run(accountId, roomId);
    assert.equal(changed.changes, 1);
    assert.equal(f.snapshot('desk', [accountId]).rooms[0].roomId, '388');
    f.safety.tick();
    await f.safety.idle();
    assert.equal((await latest(f)).state, 'manual');
    assert.equal(f.read().standard[0].enabled, true);
    assert.equal(f.writes().length, 1);
  });

  test(company + ' 授权不跨北京零点，设备剩余时间必须覆盖整个试投期', async t => {
    const f = await workspace(t);
    const desk = f.rights.get('desk');
    desk.expiresAt = f.now() + 100_000;
    await assert.rejects(f.funds(request), denied);
    desk.expiresAt = null;
    const {beijingDay, beijingMidnight} = await import('../' + company + '/src/simple/today-live-rooms-time.mjs');
    const next = beijingMidnight(beijingDay(f.now())) + 86_400_000;
    f.advance(next - 60_000 - f.now());
    await assert.rejects(f.funds(request), /零点/u);
    assert.equal(receipts(f).length, 0);
  });

  test(company + ' 平台已关闭原广告时独立读回，不重复暂停', async t => {
    const f = await workspace(t);
    await configure(f);
    const {trialId} = await start(f);
    const value = f.read();
    value.standard[0].enabled = false;
    f.set(value);
    await f.funds(stop(trialId));
    await f.safety.idle();
    const row = await latest(f);
    assert.equal(row.state, 'stopped');
    assert.equal(row.enabled, false);
    assert.equal(receipts(f)[1].state, 'unchanged');
    assert.equal(f.writes().length, 1);
  });

  test(company + ' 暂停写后回读缺失保留未决锁，管理员只按原请求复核后结案', async t => {
    const f = await workspace(t);
    await configure(f);
    const {trialId} = await start(f);
    const restore = interruptReadback(f);
    await f.funds(stop(trialId));
    await f.safety.idle();
    const row = await latest(f);
    assert.equal(row.state, 'pending');
    assert.equal(row.enabled, null);
    const requestId = row.pauseRequestId;
    const admin = body => f.safety.dispatch('admin', body);
    const {pending: [unresolved]} = await admin({action: 'list'});
    assert.equal(unresolved.requestId, requestId);
    assert.equal(unresolved.source, 'safety');
    assert.equal(unresolved.canClose, false);
    await assert.rejects(f.funds(request), conflict);
    await assert.rejects(f.funds(stop(trialId)), conflict);
    await assert.rejects(f.operations.dispatch('desk', lease), conflict);
    await assert.rejects(f.funds({action: 'inspect', requestId}), denied);
    await assert.rejects(admin({action: 'inspect', requestId}), conflict);
    f.advance(10_001);
    await assert.rejects(admin({action: 'inspect', requestId}), conflict);
    assert.equal((await latest(f)).state, 'pending');
    restore();
    const {readEvidence} = await import('../' + company + '/src/' + company + '/operations-evidence.mjs');
    const value = readEvidence(f.read(), receipts(f)[1].plan.identity);
    const original = f.ledger.details({requestId, step: 1});
    assert.equal(value.enabled, false);
    f.ledger.settle({requestId, step: 1, command: original.command, now: f.now(), state: 'verified',
      receipt: {source: 'gateway', observedAt: f.now(), value}});
    const {pending: [review]} = await admin({action: 'inspect', requestId});
    assert.equal(review.canClose, true);
    assert.equal(review.outcome, 'verified');
    const resolved = await admin({action: 'resolve', requestId, reviewId: review.reviewId, reason: '核对原广告已关闭'});
    assert.equal(resolved.trials[0].state, 'stopped');
    assert.equal(resolved.trials[0].enabled, false);
    assert.equal(resolved.pending.length, 0);
    f.safety.tick();
    await f.safety.idle();
    assert.equal((await latest(f)).state, 'stopped');
    assert.equal((await latest(f)).enabled, false);
    assert.equal(f.writes().length, 2);
  });

  test(company + ' 历史凭证与当前开关相反时不可结案，复核一致后按当前回读时刻展示', async t => {
    const {readEvidence} = await import('../' + company + '/src/' + company + '/operations-evidence.mjs');
    for (const opening of [false, true]) {
      const f = await workspace(t);
      await configure(f);
      const trial = opening ? null : await start(f);
      const restore = interruptReadback(f);
      await f.funds(opening ? request : stop(trial.trialId));
      await f.safety.idle();
      const row = await latest(f);
      assert.equal(row.state, 'pending');
      const requestId = row.pauseRequestId ?? row.requestId;
      restore();
      const detail = f.read();
      const value = readEvidence(detail, receipts(f).at(-1).plan.identity);
      assert.equal(value.enabled, opening);
      const {command} = f.ledger.details({requestId, step: 1});
      const observedAt = f.now();
      f.ledger.settle({requestId, step: 1, command, now: observedAt, state: 'verified',
        receipt: {source: 'gateway', observedAt, value}});
      const admin = body => f.safety.dispatch('admin', body);
      f.advance(10_001);
      detail.tasks = [{id: '399', projectId, enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE']}];
      detail.standard[0].enabled = !opening;
      f.set(detail);
      const {pending: [conflicting]} = await admin({action: 'inspect', requestId});
      assert.equal(conflicting.canClose, false);
      assert.equal(conflicting.observed.enabled, !opening);
      await assert.rejects(admin({action: 'resolve', requestId, reviewId: conflicting.reviewId,
        reason: '原对象当前状态不一致'}), conflict);
      assert.equal((await latest(f)).state, 'pending');
      detail.standard[0].enabled = opening;
      f.set(detail);
      const {pending: [review]} = await admin({action: 'inspect', requestId});
      assert.equal(review.canClose, true);
      assert.equal(review.historical.observedAt, observedAt);
      assert.equal(review.observed.enabled, opening);
      f.advance(1000);
      const {trials: [closed]} = await admin({action: 'resolve', requestId, reviewId: review.reviewId,
        reason: '确认新增任务已关闭且原对象与历史凭证一致'});
      assert.equal(closed.state, opening ? 'manual' : 'stopped');
      assert.equal(closed.enabled, opening);
      assert.equal(closed.observedAt, f.now());
      assert.equal(receipts(f).at(-1).observedAt, observedAt);
      assert.equal(f.writes().length, opening ? 1 : 2);
    }
  });

  test(company + ' 网关确认从未发送的试投不占同场唯一一次额度，按实际发送时间记录', async t => {
    const f = await workspace(t, {deliveryMs: 10_000});
    await configure(f);
    for (let attempt = 1; attempt <= 2; attempt++) {
      f.report();
      const {trials} = await f.funds(request);
      assert.equal(trials.length, attempt);
      await f.safety.idle();
      const row = await latest(f);
      assert.equal(row.state, 'failed');
      assert.equal(row.sentAt, null);
      assert.equal(f.ledger.details({requestId: row.requestId, step: 1}).state, 'cancelled');
    }
    assert.equal(f.writes().length, 0);
    const accepted = await workspace(t, {deliveryMs: 231});
    await configure(accepted);
    const row = await start(accepted);
    assert.equal(row.sentAt, row.createdAt + 231);
    await accepted.funds(stop(row.trialId));
    await verifyPaused(accepted);
  });

  test(company + ' 开启回读缺失时留待复核，明确拒绝但原广告仍在投时转人工并阻止同场再开', async t => {
    const f = await workspace(t);
    await configure(f);
    const restore = interruptReadback(f);
    const {trials: [{requestId, trialId}]} = await f.funds(request);
    await f.safety.idle();
    const admin = body => f.safety.dispatch('admin', body);
    assert.equal((await latest(f)).state, 'pending');
    await assert.rejects(f.funds(stop(trialId)), conflict);
    await assert.rejects(f.operations.dispatch('desk', lease), conflict);
    await assert.rejects(f.funds(request), conflict);
    f.advance(10_001);
    restore();
    assert.equal(f.read().standard[0].enabled, true);
    const {command} = f.ledger.details({requestId, step: 1});
    const proof = company === 'orgbravo' ? {officialRequestId: requestId, ok: false} :
      {requestId, accepted: false, responseHash: 'd'.repeat(64)};
    f.ledger.settle({requestId, step: 1, command, now: f.now(), state: 'rejected',
      receipt: {...proof, code: 0, objectId: projectId}});
    const {pending: [review]} = await admin({action: 'inspect', requestId});
    assert.equal(review.outcome, 'skipped');
    assert.equal(review.observed.enabled, true);
    const result = await admin({action: 'resolve', requestId, reviewId: review.reviewId, reason: '核查试投拒绝后平台实际状态'});
    assert.equal(result.pending.length, 0);
    const [row] = result.trials;
    assert.equal(row.state, 'manual');
    assert.equal(row.enabled, true);
    assert.equal(row.observedAt, f.now());
    assert.equal(row.sentAt, f.writes()[0].sentAt);
    assert.match(row.reason, /人工核查/u);
    await assert.rejects(f.funds(stop(trialId)), conflict);
    await assert.rejects(f.operations.dispatch('desk', lease), conflict);
    const detail = f.read();
    detail.standard[0].enabled = false;
    f.set(detail);
    f.report({advanceMs: 61_000});
    const {eventId, version} = result.alerts.find(item => item.accountId === accountId && item.code !== 'pending');
    await admin({action: 'resume', roomId, accountId, eventId, version, reason: '人工核查广告已关闭'});
    await configure(f);
    await assert.rejects(f.funds(request), /本户或本场/u);
    assert.equal(f.writes().length, 1);
  });

  test(company + ' 无本场风控记录时仍按试投授权绑定接管和紧急停止的户与场', async t => {
    const f = await workspace(t);
    const {trialId} = await start(f);
    const admin = body => f.safety.dispatch('admin', body);
    await assert.rejects(admin({action: 'takeover', accountId, roomId: '399', reason: '核查其他场次'}), conflict);
    await assert.rejects(admin({action: 'takeover', accountId: '397', roomId, reason: '核查其他账户'}), denied);
    assert.equal((await latest(f)).state, 'running');
    const {alerts, trials} = await admin({action: 'emergency', reason: '人工紧急接管全部账户'});
    assert.equal(trials[0].state, 'manual');
    assert.ok(alerts.some(row => row.code === 'emergency' && row.roomId === roomId && row.accountId === accountId));
    await assert.rejects(f.funds(stop(trialId)), conflict);
    await assert.rejects(f.operations.dispatch('desk', lease), conflict);
    assert.equal(f.writes().length, 1);
  });

  test(company + ' 到期前留出独立读取、发送和回读窗口，重复巡检不重复提交', async t => {
    const f = await workspace(t);
    await configure(f);
    const current = await start(f);
    f.advance(current.stopAt - f.now() - 1);
    f.safety.patrol();
    assert.equal((await latest(f)).state, 'running');
    f.advance(1);
    f.safety.patrol();
    f.safety.tick();
    f.safety.patrol();
    const final = await verifyPaused(f);
    assert.match(final.reason, /预留/u);
  });

  test(company + ' 操作员和管理员可以提前结束，仅按已授权原对象暂停', async t => {
    for (const deviceId of ['desk', 'admin']) {
      const f = await workspace(t);
      await configure(f);
      const {trialId} = await start(f);
      await f.safety.dispatch(deviceId, stop(trialId));
      const final = await verifyPaused(f);
      assert.match(final.reason, /提前终止/u);
    }
  });

  test(company + ' 开启派发前提前终止或管理员接管立即撤销原请求', async t => {
    for (const takeover of [false, true]) {
      const f = await workspace(t);
      await configure(f);
      const begin = f.funds(request);
      const {trialId} = f.db.prepare("SELECT trialId FROM td_cold_trial WHERE state='opening'").get();
      if (takeover) await f.safety.dispatch('admin', {action: 'takeover', roomId, accountId, reason: '接管在途操作'});
      else await f.funds(stop(trialId));
      await begin;
      await f.safety.idle();
      const row = await latest(f);
      assert.equal(row.state, 'failed');
      assert.equal(row.sentAt, null);
      assert.equal(row.pauseRequestId, null);
      assert.equal(receipts(f)[0].state, 'revoked');
      assert.equal(f.writes().length, 0);
      assert.equal(f.read().standard[0].enabled, false);
    }
  });

  test(company + ' 撤权、到期、管理员接管或重启均不重发，未核实暂停时明确要求人工核查', async t => {
    for (const reason of ['revoked', 'expired', 'takeover', 'restart']) {
      const f = await workspace(t);
      await configure(f);
      const {expiresAt} = await start(f);
      if (reason === 'revoked') f.rights.get('desk').stopLossAccountIds = [];
      if (reason === 'expired') f.advance(expiresAt - f.now());
      if (reason === 'takeover') await f.safety.dispatch('admin', {action: 'takeover', roomId, accountId, reason: '人工核查'});
      if (reason === 'restart') f.safety.recoverStartup();
      f.safety.tick();
      await f.safety.idle();
      const {trials: [row], alerts} = await f.safety.dispatch('admin', {action: 'list'});
      assert.equal(row.state, 'manual', reason);
      assert.notEqual(row.enabled, false);
      assert.match(row.reason, /人工核查/u);
      assert.ok(alerts.some(item => item.accountId === accountId));
      assert.equal(f.writes().length, 1);
      assert.equal(f.read().standard[0].enabled, true);
      await assert.rejects(f.safety.dispatch('admin', stop(row.trialId)), conflict);
      await assert.rejects(f.funds(request), reason === 'revoked' ? denied : conflict);
      if (reason === 'takeover') await assert.rejects(f.operations.dispatch('desk', lease), conflict);
    }
  });
}
