import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, realpathSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {loadRuntime} from '../../oceanengine-core-3.88.6/api/orgbravo-runtime.mjs';
import {authorizeRequest} from '../../oceanengine-core-3.88.6/api/control.mjs';
import {validateEvidence} from '../../oceanengine-core-3.88.6/api/control-evidence.mjs';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {createReconciliation} from '../../oceanengine-core-3.88.6/api/control-reconciliation.mjs';
import {ControlStateConflict, verifiedProjectPolicy} from '../../oceanengine-core-3.88.6/api/control-project.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {openGuard} from './v380-guard-safety-fixture.mjs';

const runtime = await loadRuntime();
const gateway = new URL('../../oceanengine-core-3.88.6/', import.meta.url);
const at = Date.parse('2026-12-22T12:00:00+08:00');
const roomId = '3886001', accountId = '3886002', projectId = '3886003', id = '3886004', awemeId = 'test_3886';
const accounts = [accountId, '3886005'];
const account = {accountId, roomId};
const standard = {...account, edition: 'standard', id: projectId};
const task = {...account, edition: 'task', id};
const policyVersion = 'a'.repeat(64);
const bidFen = {maxValueFen: 10350, maxIncreaseFen: 450, maxIncreaseBps: 500,
  maxRoomIncreaseFen: 460, maxAccountIncreaseFen: 460};
const budgetFen = {...bidFen, maxValueFen: 120000, maxIncreaseFen: 5000,
  maxRoomIncreaseFen: 9000, maxAccountIncreaseFen: 9000};
const policy = {policyVersion, collectionPaused: false, actions: ['bidFen', 'rate', 'budgetFen', 'enable', 'disable'],
  maxBidFen: 11000, maxBudgetFen: 125000, managedLimits: {budgetFen, bidFen}};
const scope = {startedAt: at - 600000, accounts: {[accountId]: {bidFen: 460, budgetFen: 9000}}};

function directory(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'amount3886-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function snapshot(company, limits) {
  const row = {projectId, awemeId, id: projectId, enabled: true, bidFen: 9000, bidField: 'cpa_bid',
    budgetFen: 100000, budgetMode: 'BUDGET_MODE_DAY', spendFen: 20, paid: 2};
  const ratio = {...row, id, settingType: 'RATIO', bidField: null, rate: 10, cpaBidRate: 10,
    deepBidRate: null, cpaRateOnly: true, budgetFen: 10350, budgetMode: 'BUDGET_MODE_SET', bidFen: 9900};
  const detail = {standard: [row], tasks: [ratio], marketing: [], materials: [], partial: false};
  const room = {roomId, accountIds: [accountId], anchorId: '3886010', awemeId, status: 'LIVING', partial: false,
    startedAt: scope.startedAt, endedAt: null, observedAt: at, spendByAccount: [{accountId, at, fen: 20}]};
  if (company === 'orgalpha') {
    room.adEligible = true;
    room.adSamples = [{accountId, at, fen: 20, paid: 2}];
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
    room.adAttribution = room.orderAnalysis.adAttribution;
    delete room.adSamples;
  }
  const managedPolicy = {...limits, rooms: {[roomId]: structuredClone(scope)}};
  return {company, version: '2.0', asOf: at, rooms: [room], controlAccountIds: [accountId],
    accounts: [{accountId, detail, stale: false, detailAt: at, costAt: at, costFen: 20, awemes: [{awemeId}]}],
    health: {directoryReady: true, directoryAt: at, managedPolicy, ordersEnabled: company === 'orgbravo'}};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {operationPlan, readEvidence, matches, writeInput, amountChanges, platformAllows} = await load('operations-evidence');
  const {approvedReceipt, cancelPending, operationsStore, ticket, writeReceipt} = await load('operations-receipts');
  const {createOperations} = await load('operations');
  const {managedAmounts, ManagedLimitError} = await load('managed-amounts');
  const {equivalentBid, managedAllowed} = await load('managed-limits');
  const createCore = (await load('ocean-core'))[tenant === 'orgbravo' ? 'createOrgbravoCore' : 'createOrgalphaCore'];

  async function localGateway(t) {
    if (tenant === 'orgbravo') return {authorize: authorizeRequest.bind(null, runtime), path: '/control', runtime,
      validate: body => validateEvidence({...body, runtime})};
    const dir = directory(t);
    symlinkSync(gateway, join(dir, 'core'), 'dir');
    cpSync(new URL('gateway/', gateway), join(dir, 'gateway'), {recursive: true});
    const source = join(dir, 'gateway/src/orgalpha');
    return {authorize: (await import(join(source, 'read-service.mjs'))).authorizeRequest, path: '/write',
      validate: (await import(join(source, 'gateway-evidence.mjs'))).validateEvidence,
      runtime: {...await import(join(source, 'operations-evidence.mjs')), ...await import(join(source, 'ocean-detail.mjs')),
        ...await import(join(source, 'ocean-data.mjs'))}};
  }

  function payload(plan) {
    const {signal, ...command} = writeInput(plan, plan.layers[0], undefined);
    return {...writeReceipt(plan, '3886007', 1, null), command, policyVersion,
      approvalDigest: 'b'.repeat(64), deadlineAt: Date.now() + 9000};
  }

  test(tenant + ' 启用绑定金额、父项目、关联对象和策略，独立回读金额变化后旧确认失效，暂停只核验开关', async t => {
    const gw = await localGateway(t);
    const view = snapshot(tenant, policy);
    const detail = view.accounts[0].detail;
    detail.tasks[0].enabled = false;
    const before = operationPlan(view, {...task, enabled: true}, 'manual', at);
    assert.equal(before.policyVersion, policyVersion);
    const input = payload(before);
    const approved = gw.validate(input);
    const authorization = verifiedProjectPolicy(tenant, runtime.isAmountFen, {tenant, ...policy});
    assert.deepEqual(gw.authorize(authorization, true, 'POST', gw.path, input).ids, [accountId]);
    const old = structuredClone(input);
    delete old.evidence.before.activation;
    assert.throws(() => gw.validate(old), {status: 400});
    assert.throws(() => gw.authorize(authorization, true, 'POST', gw.path, old));
    assert.doesNotThrow(() => gw.validate({...old, review: true}));
    assert.throws(() => gw.authorize({...authorization, policyVersion: 'f'.repeat(64)}, true, 'POST', gw.path, input));
    const check = (changed, equal) => {
      assert.equal(matches(before, 0, readEvidence(changed, before.identity)), equal);
      assert.equal(gw.runtime.matches(approved, 0, gw.runtime.readEvidence(changed, approved.identity)), equal);
    };
    for (const [key, update] of [['tasks', {budgetFen: 10000}], ['tasks', {bidFen: 9800}],
      ['standard', {budgetMode: 'BUDGET_MODE_INFINITE', budgetFen: null}], ['standard', {budgetFen: 99999}],
      ['standard', {bidFen: 8800}], ['tasks', {settingType: 'ABSOLUTE'}]]) {
      const current = structuredClone(detail);
      Object.assign(current[key][0], update);
      check(current, false);
      assert.match(amountChanges(before.before, readEvidence(current, before.identity)), /→.*重新确认/u);
    }
    const changed = structuredClone(detail);
    changed.tasks[0].spendFen++;
    changed.standard[0].paid++;
    check(changed, true);
    changed.tasks.push({...changed.tasks[0], id: '3886012'});
    check(changed, false);
    changed.standard[0].id = changed.standard[0].projectId = changed.tasks[0].projectId = '3886013';
    check(changed, false);
    const pause = operationPlan(view, {...standard, enabled: false}, 'manual', at);
    const stop = gw.validate(payload(pause));
    Object.assign(detail.standard[0], {bidFen: 18000, budgetMode: 'BUDGET_MODE_INFINITE', budgetFen: null});
    assert.ok(matches(pause, 0, readEvidence(detail, pause.identity)));
    assert.ok(gw.runtime.matches(stop, 0, gw.runtime.readEvidence(detail, stop.identity)));
    detail.tasks[0].enabled = true;
    assert.equal(matches(pause, 0, readEvidence(detail, pause.identity)), false);
  });

  test(tenant + ' 在投比例任务或状态冲突阻止智擎提价，固定价任务、降价、暂停和历史回读保留', () => {
    const view = snapshot(tenant, policy);
    const detail = view.accounts[0].detail;
    const ratio = {...detail.tasks[0], status: 'ADJUSTING', reasons: ['ENABLE']};
    const fixed = {...ratio, settingType: 'ABSOLUTE', bidField: 'cpa_bid', rate: null, cpaBidRate: null, cpaRateOnly: false};
    const raise = {...standard, bidFen: 9200};
    for (const source of ['manual', 'managed']) {
      const plan = target => operationPlan(view, target, source, at);
      detail.tasks[0] = fixed;
      const allowed = plan(raise);
      assert.deepEqual(allowed.before.related, [[id, true]]);
      for (const child of [ratio, {...ratio, settingType: null}, {...fixed, cpaBidRate: 10},
        {...ratio, enabled: false}, {...ratio, reasons: ['DISABLE']}]) {
        detail.tasks[0] = child;
        assert.throws(() => plan(raise), /核实或暂停关联的溢价任务/u);
        assert.doesNotThrow(() => plan({...standard, bidFen: 8900}));
        assert.doesNotThrow(() => plan({...standard, enabled: false}));
      }
      detail.tasks[0] = ratio;
      assert.ok(matches(allowed, 0, readEvidence(detail, allowed.identity)));
      detail.tasks[0] = {...ratio, enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE']};
      assert.deepEqual(plan(raise).before.related, [[id, false]]);
    }
  });

  test(tenant + ' 人工启用智擎时关联任务须已确认关闭，冲突状态不可据开关值放行', async () => {
    const {linkedBidAllowed} = await load('managed-limits');
    const {linkedBidAllowed: gateway} = await import('../../oceanengine-core-3.88.6/api/managed-limits.mjs');
    const view = snapshot(tenant, policy);
    const {detail} = view.accounts[0];
    detail.standard[0].enabled = false;
    const target = {...standard, enabled: true};
    const child = detail.tasks[0];
    Object.assign(child, {enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE']});
    const {before} = operationPlan(view, target, 'manual', at);
    for (const check of [linkedBidAllowed, gateway]) assert.ok(check(detail, target, before));
    for (const reasons of [['DISABLE_BY_QUOTA'], ['ENABLE','DISABLE'], []]) {
      child.reasons = reasons;
      assert.throws(() => operationPlan(view, target, 'manual', at), /关联任务已关闭/u);
      for (const check of [linkedBidAllowed, gateway]) {
        assert.equal(check(detail, target, before), false);
        assert.equal(check(detail, {...target, enabled: false}, before), true);
      }
    }
  });

  test(tenant + ' 比例任务启用按项目基价复算，中心和网关各自拒绝错配，未产生预占', async t => {
    const gw = await localGateway(t);
    const ledger = openTenantLedger(tenant, join(directory(t), 'ratio-gateway.sqlite'));
    t.after(() => ledger.close());
    const authorized = verifiedProjectPolicy(tenant, runtime.isAmountFen, {tenant, ...policy});
    const view = snapshot(tenant, policy);
    const detail = view.accounts[0].detail;
    const target = {...task, enabled: true};
    Object.assign(detail.tasks[0], {enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE'], rate: 15,
      cpaBidRate: 15, bidFen: 10350, budgetFen: 20_000});
    const authorize = input => gw.authorize(authorized, true, 'POST', gw.path, input);
    const withoutPolicy = {...view, health: {...view.health}};
    delete withoutPolicy.health.managedPolicy;
    for (const source of ['manual', 'managed']) {
      detail.standard[0].bidFen = 9000;
      const approved = payload(operationPlan(view, target, source, at));
      assert.deepEqual(authorize(approved).ids, [accountId]);
      for (const price of [8900, 9200]) {
        detail.standard[0].bidFen = price;
        const input = payload(operationPlan(withoutPolicy, target, source, at));
        assert.equal(input.evidence.before.activation.parentBidFen, price);
        assert.throws(() => operationPlan(view, target, source, at), /累计/u);
        assert.throws(() => authorize(input), {status: 403});
        const row = {...input, command: bindEvidence(input.command, input.evidence), now: Date.now()};
        assert.throws(() => ledger.reserve(row, authorized), {status: 403});
        assert.equal(ledger.details(row), null);
      }
    }
  });

  test(tenant + ' 中心禁止绕过比例任务提价，暂停后允许提价，错配不开启且不新增请求', async t => {
    const f = await openGuard(t, tenant, {growth: true, trial: false, funding: {actions: policy.actions,
      maxBidFen: policy.maxBidFen, maxBudgetFen: policy.maxBudgetFen, managedLimits: policy.managedLimits,
      manualLimits: policy.managedLimits}});
    const parent = {accountId: f.grant.accountId, roomId: f.grant.roomId, edition: 'standard', id: f.grant.id};
    const child = {...parent, edition: 'task', id};
    const detail = f.read();
    detail.standard[0].bidFen = 9000;
    detail.tasks.push({...snapshot(tenant, policy).accounts[0].detail.tasks[0], projectId: parent.id,
      awemeId: detail.standard[0].awemeId, status: 'ADJUSTING', reasons: ['ENABLE'], rate: 15, cpaBidRate: 15,
      bidFen: 10350, budgetFen: 20_000});
    f.set(detail);
    f.report();
    const send = body => f.operations.dispatch('desk', body);
    const prepare = (requestId, target) => send({action: 'prepare', source: 'manual', requestId, target});
    const sent = [];
    async function commit(requestId, target) {
      assert.equal((await prepare(requestId, target)).state, 'prepared');
      assert.equal((await send({action: 'commit', requestId, confirmParentId: null})).state, 'verified');
      sent.push(requestId);
      f.report();
    }
    function unsent(requestId) {
      assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, sent.length);
      assert.equal(f.ledger.details({requestId, step: 1}), null);
      assert.deepEqual(f.writes().map(row => row.requestId), sent);
    }
    await assert.rejects(prepare('3886101', {...parent, bidFen: 9200}), /核实或暂停关联的溢价任务/u);
    unsent('3886101');
    await commit('3886102', {...parent, bidFen: 8900});
    await commit('3886103', {...child, enabled: false});
    await commit('3886104', {...parent, bidFen: 9200});
    assert.equal(f.read().standard[0].bidFen, 9200);
    await assert.rejects(prepare('3886105', {...child, enabled: true}), ManagedLimitError);
    unsent('3886105');
    assert.equal(f.read().tasks[0].enabled, false);
    await commit('3886106', {...parent, bidFen: 9000});
    await commit('3886107', {...child, enabled: true});
    assert.equal(f.read().tasks[0].enabled, true);
    assert.deepEqual(f.writes().map(row => row.requestId), sent);
  });

  test(tenant + ' 调幅按分独立复算，任务和父级预算、项目上限、单笔及累计只取最严值', async t => {
    const gw = await localGateway(t);
    const check = (rules, input) => gw.authorize(verifiedProjectPolicy(tenant, runtime.isAmountFen,
      {tenant, ...rules}), true, 'POST', gw.path, input);
    const view = snapshot(tenant, policy);
    const detail = view.accounts[0].detail;
    const plan = operationPlan(view, {...task, rate: 15}, 'manual', at);
    const input = payload({...plan, managedRoomId: roomId});
    for (const source of ['manual', 'managed']) {
      input.evidence.source = source;
      assert.ok(platformAllows(detail, plan.identity, plan.before));
      assert.doesNotThrow(() => operationPlan(view, {...task, rate: 15}, source, at));
      assert.doesNotThrow(() => check(policy, input));
      assert.doesNotThrow(() => check({...policy, maxBidFen: 10350}, input));
      assert.throws(() => check({...policy, maxBidFen: 10349}, input));
      assert.throws(() => check({...policy, managedLimits: {bidFen: {...bidFen, maxIncreaseFen: 449}}}, input));
      assert.throws(() => check({...policy, managedLimits: {bidFen: {...bidFen, maxIncreaseBps: 454}}}, input));
      for (const cap of [10000, 10349, 10350, 10351]) {
        detail.tasks[0].budgetFen = cap;
        input.evidence.before.budgetFen = cap;
        assert.equal(platformAllows(detail, plan.identity, plan.before), cap >= 10350);
        if (cap >= 10350) {
          assert.doesNotThrow(() => operationPlan(view, {...task, rate: 15}, source, at));
          assert.doesNotThrow(() => check(policy, input));
        } else {
          assert.throws(() => operationPlan(view, {...task, rate: 15}, source, at), /预算/u);
          assert.throws(() => gw.validate(input));
          assert.throws(() => check(policy, input));
        }
      }
      for (const cap of [10349, 10350, 100000]) {
        detail.standard[0].budgetFen = input.evidence.before.parentBudgetFen = cap;
        assert.equal(managedAllowed(policy, input.command, input.evidence.before), cap >= 10350);
        if (cap < 10350) {
          assert.throws(() => operationPlan(view, {...task, rate: 15}, source, at));
          assert.throws(() => check(policy, input));
        } else assert.doesNotThrow(() => check(policy, input));
      }
      const missing = {...policy};
      delete missing.managedLimits;
      assert.throws(() => check(missing, input));
      assert.throws(() => check(missing, {...input, evidence: {...input.evidence, managedLimits: policy.managedLimits}}));
      const down = operationPlan(snapshot(tenant, missing), {...task, rate: 5}, source, at);
      assert.doesNotThrow(() => check(missing, payload(down)));
    }
    detail.standard[0].bidFen++;
    detail.tasks[0].bidFen++;
    assert.throws(() => operationPlan(view, {...task, rate: 15}, 'manual', at), /整数分/u);
    assert.throws(() => gw.validate({...input, evidence: {...input.evidence, before: {...plan.before, bidFen: 9901,
      parentBidFen: 9001}}}));
    assert.equal(equivalentBid(9001, 15, false), null);
    assert.equal(equivalentBid(9000, 15, false), 10350);
    assert.equal(equivalentBid(100_000_000_000_000, 15, false), 115_000_000_000_000);
    assert.equal(equivalentBid(Number.MAX_SAFE_INTEGER, 15, false), null);
  });

  test(tenant + ' 指定广告户仅可收紧项目上限，手工限额和分户限额分别取严，网关独立阻止放宽', async t => {
    const {policyBody} = await load('project-policy');
    const gw = await localGateway(t);
    const limits = {...bidFen, maxIncreaseFen: 449, maxAccountIncreaseFen: 449};
    const rules = {tenant, ...policy, collectionAccountIds: accounts, controlAccountIds: accounts,
      accountLimits: {[accountId]: {bidFen: limits}}};
    const project = {...policyBody(rules), policyVersion};
    const gatewayPolicy = verifiedProjectPolicy(tenant, runtime.isAmountFen, rules);
    assert.ok(Object.isFrozen(project.accountLimits[accountId].bidFen));
    assert.deepEqual(gatewayPolicy.accountLimits, project.accountLimits);
    for (const bad of [{}, {'999999': {bidFen: limits}}, {[accountId]: {rate: limits}},
      {[accountId]: {bidFen: {...bidFen, maxIncreaseBps: 501}}},
      {[accountId]: {bidFen: {...bidFen, maxIncreaseFen: 1.5}}},
      {[accountId]: {bidFen: {...bidFen, maxValueFen: Number.MAX_SAFE_INTEGER}}}]) {
      const updated = {...rules, accountLimits: bad};
      assert.throws(() => policyBody(updated));
      assert.throws(() => verifiedProjectPolicy(tenant, runtime.isAmountFen, updated));
    }
    const dir = directory(t);
    const db = new DatabaseSync(join(dir, 'limits.sqlite'));
    operationsStore(db);
    const ledger = openTenantLedger(tenant, join(dir, 'limits-gateway.sqlite'));
    t.after(() => { ledger.close(); db.close(); });
    const view = snapshot(tenant, policy);
    const amounts = managedAmounts(db, project, null);
    const raised = operationPlan(view, {...task, rate: 15}, 'manual', at);
    view.health.managedPolicy = amounts.project(view, 'desk');
    const room = view.health.managedPolicy.rooms[roomId];
    assert.equal(room.accounts[accountId].bidFen, 449);
    assert.equal(room.accounts[accountId].budgetFen, budgetFen.maxAccountIncreaseFen);
    assert.equal(room.accountLimits[accountId].bidFen.maxIncreaseFen, 449);
    const invalid = payload({...raised, managedRoomId: roomId, managedLimits: policy.managedLimits});
    for (const source of ['manual', 'managed']) {
      invalid.evidence.source = source;
      assert.throws(() => operationPlan(view, {...task, rate: 15}, source, at), /累计/u);
      assert.throws(() => amounts.check(raised.target, raised.before, at), ManagedLimitError);
      assert.throws(() => gw.authorize(gatewayPolicy, true, 'POST', gw.path, invalid), {status: 403});
    }
    view.accounts[0].detail.tasks[0].enabled = false;
    const allowed = operationPlan(view, {...standard, bidFen: 9449}, 'manual', at);
    const request = payload({...allowed, managedRoomId: roomId, managedLimits: policy.managedLimits});
    const now = Date.now();
    assert.doesNotThrow(() => gw.authorize(gatewayPolicy, true, 'POST', gw.path, request));
    const denied = {...request, evidence: {...request.evidence, managedLimits: {bidFen: {...limits, maxIncreaseFen: 448}}}};
    assert.throws(() => gw.authorize(gatewayPolicy, true, 'POST', gw.path, denied), {status: 403});
    assert.ok(ledger.reserve({...request, command: bindEvidence(request.command, request.evidence), now}, gatewayPolicy).fresh);
    const next = payload({...operationPlan(view, {...standard, bidFen: 9001}, 'manual', at),
      managedRoomId: roomId, managedLimits: policy.managedLimits});
    next.command.id = next.command.projectId = next.evidence.before.projectId = '3886099';
    assert.throws(() => ledger.reserve({...next, requestId: '3886098',
      command: bindEvidence(next.command, next.evidence), now}, gatewayPolicy), {status: 403});
    const other = {...raised.target, accountId: accounts[1]};
    assert.doesNotThrow(() => amounts.check(other, raised.before, at));
  });

  test(tenant + ' 中心原确认和独立读取分离，金额变动记录差额且不取发送许可', async t => {
    const dir = directory(t);
    const db = new DatabaseSync(join(dir, 'accounts.sqlite'));
    const projectPolicy = {...policy, tenant, controlAccountIds: accounts, collectionAccountIds: accounts};
    const {write, reconciliation} = createCore({projectPolicy, socketPath: join(dir, 'offline.sock')});
    db.exec('CREATE TABLE snapshots (name TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT');
    const set = db.prepare('INSERT OR REPLACE INTO snapshots VALUES(?,?)');
    const get = db.prepare('SELECT data FROM snapshots WHERE name=?');
    const snapshotAt = () => JSON.parse(get.get('center').data);
    const readDetail = () => JSON.parse(get.get('independent').data);
    const ops = createOperations({db, snapshot: snapshotAt, refresh: snapshotAt,
      controlIdsFor: () => snapshotAt().controlAccountIds, readDetail, now: () => at,
      projectPolicy, deviceExpiresAt: null, write, reconciliation});
    t.after(async () => { await ops.close(); db.close(); });
    const sent = db.prepare('SELECT sentAt,step,observed FROM td_control_receipt WHERE requestId=?');
    for (const [name, requestId] of [['center','301'], ['independent','302']]) {
      const view = snapshot(tenant, policy);
      const detail = view.accounts[0].detail;
      detail.tasks = [];
      detail.standard[0].enabled = false;
      set.run('center', JSON.stringify(view));
      set.run('independent', JSON.stringify(detail));
      const ticket = await ops.dispatch('test', {action: 'prepare', requestId, source: 'manual', target: {...standard, enabled: true}});
      assert.equal(ticket.state, 'prepared');
      assert.equal(ticket.activation.budgetFen, 100000);
      assert.equal(ticket.policyVersion, policyVersion);
      Object.assign(detail.standard[0], {budgetMode: 'BUDGET_MODE_INFINITE', budgetFen: null, bidFen: 18000});
      set.run(name, JSON.stringify(name === 'center' ? view : detail));
      const result = await ops.dispatch('test', {action: 'commit', requestId, confirmParentId: null});
      assert.equal(result.state, 'failed');
      assert.match(result.message, /日预算 → 不限预算.*90\.00 元 → 180\.00 元.*重新确认/u);
      assert.equal(sent.get(requestId).sentAt, null);
      assert.equal(sent.get(requestId).step, 0);
      assert.equal(JSON.parse(sent.get(requestId).observed).activation.bidFen, 18000);
      assert.deepEqual(await ops.dispatch('test', {action: 'review', requestId}), result);
    }
  });

  test(tenant + ' 网关预占后预算下降一分，核实原号未发后在中心历史回执中显示变更前后的金额', async t => {
    const dir = directory(t), gw = await localGateway(t);
    const db = new DatabaseSync(join(dir, 'change.sqlite'));
    const store = operationsStore(db);
    const ledger = openTenantLedger(tenant, join(dir, 'check.sqlite'));
    const checks = createReconciliation({ledger, bindEvidence, validateEvidence: gw.validate,
      readControlDetail: gw.runtime.readControlDetail, readEvidence: gw.runtime.readEvidence,
      matches: gw.runtime.matches, oceanPaths: gw.runtime.oceanPaths});
    t.after(() => { checks.stop(); ledger.close(); db.close(); });
    const view = snapshot(tenant, {...policy, settingsVersion: 'c'.repeat(64)});
    const detail = view.accounts[0].detail;
    detail.tasks = [];
    detail.standard[0].enabled = false;
    const plan = operationPlan(view, {...standard, enabled: true}, 'manual', at);
    const requestId = '3886033', now = Date.now();
    store.reserve(requestId, 'desk', store.owner, plan, now, now + 90000);
    assert.equal(ticket(store.get(requestId)).settingsVersion, view.health.managedPolicy.settingsVersion);
    assert.ok(store.claim(requestId, store.owner, now));
    assert.ok(store.send(requestId, store.owner, 0, now, now + 9000));
    const row = store.get(requestId);
    const record = approvedReceipt(row, null);
    const input = {...record, command: payload(plan).command};
    const approved = gw.validate(input);
    const request = {...input, command: bindEvidence(input.command, input.evidence), now: Date.now()};
    assert.ok(ledger.reserve(request, policy).fresh);
    detail.standard[0].budgetFen--;
    const observed = gw.runtime.readEvidence(detail, approved.identity);
    assert.equal(gw.runtime.matches(approved, 0, observed), false);
    const {change} = new ControlStateConflict(approved, observed);
    assert.deepEqual(Object.keys(change).sort(), ['activation', 'observedAt', 'projectId', 'relatedChanged']);
    assert.equal(ledger.cancel({...request, now: Date.now()}).state, 'cancelled');
    await cancelPending(store, row, {cancel: checks.handle.bind(null, '/cancel')}, undefined, {ok: false, change});
    const [result] = store.history('desk', accountId);
    assert.equal(result.notSubmitted, true);
    assert.equal(result.sentAt, null);
    assert.match(result.message, /1000\.00 元 → 999\.99 元.*重新确认/u);
    assert.equal(ledger.details(request).sentAt, null);
  });

  test(tenant + ' 实际两层 SQLite 合并人工及托管预占，释放仅限原请求，同户换场及跨日同场各自累计', t => {
    const dir = directory(t);
    const db = new DatabaseSync(join(dir, 'operations.sqlite'));
    const store = operationsStore(db);
    const amounts = managedAmounts(db, policy, null);
    const ledger = openTenantLedger(tenant, join(dir, 'gateway.sqlite'));
    t.after(() => { db.close(); ledger.close(); });
    const now = Date.now();
    const nextDay = now + 86_400_000;
    const view = snapshot(tenant, policy);
    const plan = {...operationPlan(view, {...task, rate: 15}, 'manual', at), managedRoomId: roomId};
    const prepared = payload(plan);
    const row = {...prepared, command: bindEvidence(prepared.command, prepared.evidence), now};
    const requestId = row.requestId;
    store.reserve(requestId, 'desk', store.owner, plan, now, now + 90000);
    assert.ok(ledger.reserve(row, policy).fresh);
    view.accounts[0].detail.tasks[0].enabled = false;
    const follow = (value, other, different) => {
      const target = {...standard, id: '3886021', accountId: accounts[Number(other)], roomId: different ? '3886015' : roomId,
        bidFen: value};
      const next = operationPlan(view, {...standard, bidFen: value}, 'managed', at);
      const input = payload({...next, managedRoomId: target.roomId});
      const command = {...input.command, accountId: target.accountId, id: target.id, projectId: target.id};
      const evidence = {...input.evidence, before: {...input.evidence.before, projectId: target.id}};
      const receipt = {...input, evidence, command: bindEvidence(command, evidence), requestId: '3886022', now};
      return {target, before: next.before, receipt};
    };
    for (const args of [[9011, true, false], [9011, false, true]]) {
      const {target, before, receipt} = follow(...args);
      assert.throws(() => amounts.check(target, before, now), ManagedLimitError);
      assert.throws(() => ledger.reserve(receipt, policy), {status: 403});
    }
    const observedAt = ledger.markSending({...row, now: Date.now()}, policy).sentAt;
    assert.ok(store.claim(requestId, store.owner, now));
    assert.ok(store.send(requestId, store.owner, 0, now, now + 9000));
    const value = {...plan.before, rate: 15, bidFen: 10350};
    assert.ok(store.settle(requestId, 1, 'verified', {observedAt, value}));
    ledger.settle({...row, now: Date.now(), state: 'verified', receipt: {source: 'center', observedAt, value}});
    const {target, before, receipt} = follow(9011, true, false);
    assert.throws(() => amounts.check(target, before, nextDay), ManagedLimitError);
    assert.throws(() => ledger.reserve({...receipt, now: nextDay, deadlineAt: nextDay + 9000}, policy), {status: 403});
    const exact = follow(9010, true, false);
    amounts.check(exact.target, exact.before, nextDay);
    assert.ok(ledger.reserve({...exact.receipt, now: nextDay, deadlineAt: nextDay + 9000}, policy).fresh);
  });
}
