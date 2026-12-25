import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openGuard} from './v380-guard-safety-fixture.mjs';
import {managedWorkspace} from './v384-managed-workspace.mjs';

const device = 'desk', accountId = '381', roomId = '382', accountIds = [accountId];
const object = {edition: 'standard', id: '383'};
const scope = '9'.repeat(64);
const clock = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', timeStyle: 'medium'}).format;
const room = {roomId, accountIds, leaseId: '38819'};
const goal = {targetCostFen: 1000, targetOrders: 100};
const timeout = {timeout: 12_000};

function shadow(f, duration) {
  const {policyVersion, settingsVersion} = f.projectPolicy;
  return {mode: 'shadow', autonomous: true, policyVersion, settingsVersion,
    allowBid: true, allowRate: false, allowEnable: false, maxRoomSpendFen: 90_000, maxAccountRiskFen: 60_000,
    maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 4000,
    expiresAt: f.now() + duration, plannedEndAt: f.now() + 900_000};
}

function noSubmission(f) {
  assert.deepEqual(f.writes(), []);
  for (const table of ['td_managed_lease', 'td_control_receipt', 'td_control_step']) {
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0, table);
  }
  const [ad] = f.read().standard;
  assert.deepEqual([ad.enabled, ad.budgetFen, ad.bidFen], [true, 50_000, 1000]);
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
  const {createManaged} = await load('managed');
  const {managedAmounts} = await load('managed-amounts');
  const {createLearning} = await load('learning');
  const {readLearningLog} = await load('learning-store');
  const {applyProject, operationCounts} = await load('project-runtime');
  const {shadowSocket, createOrgbravoCore, createOrgalphaCore} = await load('ocean-core');
  const {beijingDay, beijingMidnight} = await load('../simple/today-live-rooms-time');
  const {managedReadiness} = await import(`../${tenant}/src/${tenant}/web/desk.js`);
  const {approvalRequest} = await import(`../${tenant}/src/${tenant}/web/strategy.js`);
  const open = t => openGuard(t, tenant, {growth: true, trial: false});

  function readiness(f, session) {
    const {rooms, accounts, asOf} = f.snapshot(device, accountIds);
    const now = f.now();
    return managedReadiness({room: rooms[0], accounts: accounts.map(account => ({account})), asOf, now,
      midnight: beijingMidnight(beijingDay(now)), checks: [], mode: 'managed', clock, job: session, session});
  }

  async function workspace(t, duration) {
    let desk;
    t.after(async () => { await desk?.close(); });
    const f = await open(t);
    const {db, now, projectPolicy} = f;
    const amounts = managedAmounts(db, projectPolicy, null);
    const learning = createLearning({db, now, scope, demo: false});
    const commands = [], reads = [], choices = [];
    const select = db.prepare(`SELECT json_object('candidateId', value->>'id') AS text
      FROM json_each(?, '$.本轮候选') WHERE value->>'action'='pause' AND value->>'from'=1 AND value->>'to'=0`);
    desk = createManaged({now, learning, lifetime: t.signal,
      readState(detailScope, signal) {
        signal.throwIfAborted();
        reads.push(detailScope);
        const view = {...f.snapshot(device, accountIds), controlAccountIds: accountIds};
        Object.assign(view.health, {managedPolicy: amounts.project(view, device), safetyEnabled: true,
          knowledge: {admin: true, local: true, read: true, revision: 'd'.repeat(64)}, knowledgeAccountIds: accountIds});
        learning.observe(view);
        return view;
      },
      async chat({input, signal, beforeSend}) {
        await beforeSend(signal);
        const {text} = select.get(input);
        choices.push(JSON.parse(text).candidateId);
        return {text, assessment: {reason: 'insufficient', review: 'data', hold: null, chosen: null}};
      },
      async send(body, signal) {
        signal.throwIfAborted();
        commands.push(body.request?.action ?? body.action);
        if (body.action === 'workspace') return {ok: true, data: await f.funds(body.request)};
        return f.operations.dispatch(device, body);
      }});
    const dispatch = body => desk.dispatch(body, t.signal);
    const status = async () => (await dispatch({action: 'status'})).sessions[0];
    const until = async phase => {
      for (;;) {
        const row = await status();
        assert.equal(row.state, 'running', row.message);
        if (row.decisionStatus.phase === phase) return row;
        await delay(10, undefined, {signal: t.signal});
      }
    };
    const grant = {action: 'start', model: 'local-sqlite', ...goal, roomId, accountIds, growth: shadow(f, duration)};
    return {...f, desk, grant, commands, reads, choices, dispatch, status, until};
  }

  test(tenant + ' 影子网关不暴露写入及回执接口，缺少项目策略时拒绝初始化', async t => {
    const {projectPolicy} = await open(t);
    const create = tenant === 'orgbravo' ? createOrgbravoCore : createOrgalphaCore;
    assert.throws(() => create({socketPath: shadowSocket}), TypeError);
    const core = create({socketPath: shadowSocket, projectPolicy});
    assert.equal(core.canWrite(accountId, {...object, roomId, accountId, enabled: false}), false);
    assert.equal(core.write, null);
    assert.equal(core.reconciliation, null);
  });

  test(tenant + ' 正式项目影子授权不允许领单、手工提交、新建或续租改为实调，撤权后释放', async t => {
    const f = await open(t);
    const growth = shadow(f, 300_000);
    const start = {action: 'startRoom', ...room, ...goal, growth};
    await assert.rejects(f.funds({...start, growth: {...growth, settingsVersion: '0'.repeat(64)}}), {status: 409});
    assert.deepEqual((await f.funds(start)).growth, growth);
    const renew = {action: 'renewRoom', ...room};
    await assert.rejects(f.funds({...renew, growth: {...growth, mode: 'continuous'}}), {status: 400});
    f.report();
    await f.funds(renew);
    const send = body => f.operations.dispatch(device, body);
    const claim = {action: 'claimManaged', accountId, roomId, leaseId: '388191', durationMinutes: 2, maxActions: 1};
    const roomLeaseId = room.leaseId;
    for (const permission of [{enable: false, pause: true}, {enable: true, pause: false},
      {budgetLimit: {from: 50_000, to: 52_500}}, {budgetLimit: {from: 50_000, to: 47_500}},
      {bidLimit: {from: 1000, to: 1020}}, {bidLimit: {from: 1000, to: 980}}]) {
      const targets = [{...object, ...permission}];
      await assert.rejects(send({...claim, roomLeaseId, targets}), /影子模式/u);
      await assert.rejects(send({...claim, targets}), {status: 409});
    }
    const target = {accountId, roomId, ...object, enabled: false};
    await assert.rejects(send({action: 'prepare', requestId: '388192', source: 'manual', target}), {status: 409});
    assert.throws(() => f.safety.checkCreation(device, {accountId, roomId, roomLeaseId}), /影子模式/u);
    assert.throws(() => f.safety.growthAuthorization(device, {roomLeaseId,
      target: {accountId, roomId, ...object, bidFen: 1020}, before: {bidFen: 1000}}), /影子模式/u);
    assert.equal(operationCounts(f.db, f.now()).roomLeases, 1);
    assert.throws(() => applyProject(f.db, f.projectPolicy, [], f.now()), /推迟切换/u);
    f.rights.get(device).managedAccountIds = [];
    await assert.rejects(f.funds(renew), {status: 409});
    assert.equal(operationCounts(f.db, f.now()).roomLeases, 0);
    noSubmission(f);
  });

  test(tenant + ' 具备试投权限的关闭广告在整场影子租约期间不能开启', async t => {
    const f = await openGuard(t, tenant, {growth: true, trial: true, enabled: false, spendFen: 0, orders: 0});
    await f.funds({action: 'startRoom', ...room, ...goal, growth: shadow(f, 300_000)});
    const trial = {...f.grant, action: 'trial', enabled: true, limitFen: f.grant.budgetFen, durationMinutes: 2};
    await assert.rejects(f.funds(trial), /本户或本场已有操作/u);
    await f.safety.idle();
    assert.equal(operationCounts(f.db, f.now()).roomLeases, 1);
    assert.deepEqual((await f.list()).trials, []);
    assert.equal(f.read().standard[0].enabled, false);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
    assert.deepEqual(f.writes(), []);
  });

  test(tenant + ' 明细不全时延期，补齐后选中暂停也只记影子判断，人工确认无效', timeout, async t => {
    const f = await workspace(t, 300_000);
    const full = f.read();
    f.set({...full, partial: true});
    f.report();
    await f.dispatch(f.grant);
    const waiting = await f.until('waiting');
    assert.match(waiting.message, /明细不完整/u);
    assert.equal(waiting.decisionStatus.lastDecisionAt, null);
    assert.ok(waiting.nextAt > f.now() && waiting.nextAt < waiting.decisionStatus.deadlineAt);
    const pending = readiness(f, waiting);
    assert.match(pending.state, /仅模拟.*等待重新核验.*不提交调控/u);
    assert.equal(pending.ready, 0);
    assert.equal(pending.progress.phase, 'waiting');
    assert.equal(approvalRequest(waiting, f.now()), null);
    assert.deepEqual(f.reads, ['summary']);
    assert.deepEqual(f.choices, []);
    noSubmission(f);
    f.set(full);
    f.report({advanceMs: waiting.nextAt - f.now()});
    const row = await f.until('decided');
    const {strategy, runId} = row;
    assert.equal(row.decisionStatus.lastDecision, 'shadow');
    assert.equal(row.decisionStatus.lastDecisionAt, f.now());
    assert.equal(row.actions, 0);
    assert.deepEqual(f.choices, [strategy.candidate.id]);
    assert.deepEqual([strategy.state, strategy.candidate.action, strategy.candidate.to], ['shadow', 'pause', false]);
    assert.match(readiness(f, row).state, /仅模拟.*不提交调控/u);
    assert.equal(approvalRequest(row, f.now()), null);
    const {proposalId} = strategy;
    await assert.rejects(f.dispatch({action: 'approve', roomId, runId, proposalId}), {status: 409});
    const log = [...readLearningLog({db: f.db, scope, at: f.now(), kinds: ['decision']})];
    const {value} = log.find(item => item.value.strategy?.proposalId === proposalId);
    assert.equal(value.strategy.state, 'shadow');
    assert.equal(value.strategy.candidate.action, 'pause');
    assert.deepEqual([value.phase, value.action, value.requestId, value.sentAt, value.pointId], ['hold', 'hold', null, null, null]);
    assert.deepEqual(await f.desk.stopRoom(roomId), {pending: false});
    assert.equal(waiting.waiting, true);
    assert.equal(waiting.nextAt - waiting.decisionStatus.startedAt, 30_000);
    assert.equal(row.waiting, undefined);
    assert.deepEqual(f.commands, ['startRoom', 'renewRoom', 'stopRoom']);
    noSubmission(f);
  });

  test(tenant + ' 已有独立止损授权也不能在明细不完整时发送，补齐后不得补发', async t => {
    const f = await open(t);
    await f.funds(f.configure);
    await f.funds(f.grant);
    await f.funds({action: 'startRoom', ...room, ...goal, growth: shadow(f, 300_000)});
    const full = f.read();
    f.set({...full, partial: true});
    f.report({spendFen: f.grant.limitFen});
    f.safety.patrol();
    await f.safety.idle();
    assert.equal((await f.list()).grants[0].status, 'revoked');
    assert.equal(operationCounts(f.db, f.now()).roomLeases, 0);
    noSubmission(f);
    f.set(full);
    f.report({spendFen: f.grant.limitFen + 1});
    f.safety.patrol();
    await f.safety.idle();
    noSubmission(f);
  });

  test(tenant + ' 旧影子授权从过期转为素材只读，等待不更新决策期限，完整采集后才判断', timeout, async t => {
    const f = await managedWorkspace(t, tenant, {shadow: true, detailAge: 120_000});
    await f.start();
    const waiting = await f.until(row => row.decisionStatus.phase === 'waiting');
    assert.equal(f.view().accounts[0].detailAt, f.origin - 120_000);
    assert.equal(waiting.decisionStatus.lastDecisionAt, null);
    assert.equal(waiting.decisionStatus.deadlineAt, f.origin + 300_000);
    f.collect(waiting.nextAt - f.origin, {age: 0, issue: 'materialsMarketing'});
    const readOnly = await f.until(row => row.decisionStatus.phase === 'readOnly');
    assert.match(readOnly.message, /素材明细不完整/u);
    assert.equal(readOnly.decisionStatus.deadlineAt, waiting.decisionStatus.deadlineAt);
    assert.equal(readOnly.decisionStatus.lastDecisionAt, null);
    assert.equal(f.requests.length, 0);
    assert.deepEqual(f.commands, ['startRoom']);
    f.collect(readOnly.nextAt - f.origin, {age: 0});
    const fresh = await f.until(row => row.decisionStatus.lastDecision === 'shadow');
    assert.equal(fresh.decisionStatus.lastDecisionAt, f.now());
    assert.equal(fresh.actions, 0);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.commands, ['startRoom']);
  });

  test(tenant + ' 延期中授权先到期，后续完整读数不能恢复已停止的影子会话', timeout, async t => {
    const f = await workspace(t, 4000);
    const full = f.read();
    f.set({...full, partial: true});
    f.report();
    await f.dispatch(f.grant);
    const waiting = await f.until('waiting');
    assert.equal(waiting.nextAt, null);
    f.advance(f.grant.growth.expiresAt - f.now());
    const row = await f.status();
    assert.deepEqual([row.state, row.decisionStatus.phase, row.actions, row.nextAt], ['stopped', 'ended', 0, null]);
    assert.match(row.message, /授权已到期/u);
    f.set(full);
    f.report();
    await assert.rejects(f.dispatch(f.grant), {status: 409});
    assert.deepEqual(f.commands, ['startRoom', 'stopRoom']);
    assert.deepEqual(f.choices, []);
    assert.equal(operationCounts(f.db, f.now()).roomLeases, 0);
    noSubmission(f);
  });

  for (const armed of [false, true]) {
    test(tenant + ' 影子观察期间' + (armed ? '此前独立授权的止损只触发一次' : '不能新增止损授权或自动暂停'), async t => {
      const f = await open(t);
      await f.funds(f.configure);
      const prior = armed && (await f.funds(f.grant)).grants[0];
      await f.funds({action: 'startRoom', ...room, ...goal, growth: shadow(f, 300_000)});
      if (!armed) await assert.rejects(f.funds(f.grant), {status: 409});
      f.report({spendFen: f.grant.limitFen - 1});
      f.safety.patrol();
      await f.safety.idle();
      noSubmission(f);
      assert.equal(operationCounts(f.db, f.now()).roomLeases, 1);
      f.report({spendFen: f.grant.limitFen});
      f.safety.patrol();
      await f.safety.idle();
      f.safety.patrol();
      await f.safety.idle();
      if (!armed) {
        assert.deepEqual((await f.list()).grants, []);
        noSubmission(f);
        return;
      }
      const writes = f.writes();
      assert.equal(writes.length, 1);
      const [{evidence, command}] = writes;
      assert.deepEqual([evidence.source, evidence.guard.grantId, command.id, command.enabled],
        ['safety', prior.grantId, object.id, false]);
      assert.equal((await f.list()).grants[0].status, 'verified');
      assert.equal(operationCounts(f.db, f.now()).roomLeases, 0);
    });
  }
}
