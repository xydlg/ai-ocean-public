import assert from 'node:assert/strict';
import {once} from 'node:events';
import {cp, mkdtemp, realpath, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {describe, test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createControlService} from '../../oceanengine-core-3.88.6/api/control.mjs';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {checkGuardAuthorization, verifiedProjectPolicy} from '../../oceanengine-core-3.88.6/api/control-project.mjs';
import {loadRuntime} from '../../oceanengine-core-3.88.6/api/orgbravo-runtime.mjs';

const core = new URL('../../oceanengine-core-3.88.6/', import.meta.url);
const runtime = await loadRuntime(new URL('orgbravo-runtime/', core));
const accountId = '38001', projectId = '38002', roomId = '38003', requestId = '38004', awemeId = 'ledger_380';
const accounts = [accountId], device = 'operator', policyVersion = 'e'.repeat(64);
const managedLimits = {bidFen: {maxValueFen: 2000, maxIncreaseBps: 2500, maxIncreaseFen: 300,
  maxRoomIncreaseFen: 400, maxAccountIncreaseFen: 400}};
const target = {accountId, id: projectId, edition: 'standard', roomId, bidFen: 1500};
const detail = bidFen => ({accountId, partial: false, tasks: [], marketing: [], materials: [],
  standard: [{id: projectId, projectId, awemeId, enabled: true, budgetFen: 50000, budgetMode: 'BUDGET_MODE_DAY',
    spendFen: 100, paid: 1, bidFen, bidField: 'cpa_bid'}]});

async function localGateway(company, folder, ledger, ledgerPath) {
  const policyPath = join(folder, 'isolated'), socketPath = join(folder, 'unused');
  if (company === 'orgbravo') {
    return createControlService({runtime, appId: runtime.orgbravoAppId, project: true, socketPath, policyPath, ledger});
  }
  await symlink(core, join(folder, 'core'), 'dir');
  await cp(new URL('gateway/', core), join(folder, 'gateway'), {recursive: true});
  const {createReadService} = await import(join(folder, 'gateway/src/orgalpha/read-service.mjs'));
  return createReadService(null, {project: true, socketPath, isolatedFile: policyPath, ledgerPath});
}

async function setup(t, tenant, previous) {
  const load = module => import('../' + tenant + '/src/' + tenant + '/' + module + '.mjs');
  const {createCenterStore} = await load('center-store');
  const {createCenter} = await load('center');
  const {createOperations} = await load('operations');
  const {createSafety} = await load('safety');
  const {approvedReceipt, operationsStore, receiptKey} = await load('operations-receipts');
  const {readEvidence, operationPlan, writeInput} = await load('operations-evidence');
  const {managedAmounts} = await load('managed-amounts');
  const {operationExclusion} = await load('operations-leases');
  const {createOrgbravoCore, createOrgalphaCore} = await load('ocean-core');
  const folder = await mkdtemp(join(await realpath(tmpdir()), 'g38-'));
  const db = new DatabaseSync(join(folder, 'center.sqlite'));
  const ledgerPath = join(folder, 'gateway.sqlite'), socketPath = join(folder, 'api');
  const ledger = openTenantLedger(tenant, ledgerPath);
  let service, center, safety, operations;
  t.after(async () => {
    await operations?.close();
    await safety?.close();
    await center?.close();
    if (service?.listening) await new Promise(resolve => service.close(resolve));
    ledger.close();
    db.close();
    await rm(folder, {recursive: true, force: true});
  });
  service = await localGateway(tenant, folder, ledger, ledgerPath);
  const paths = [];
  service.on('request', request => paths.push(request.url));
  service.listen(socketPath);
  await once(service, 'listening');
  const projectPolicy = verifiedProjectPolicy(tenant, runtime.isAmountFen, {tenant, policyVersion, collectionPaused: false,
    actions: ['bidFen'], maxBudgetFen: 0, maxBidFen: 2000, managedLimits});
  const ocean = (createOrgbravoCore ?? createOrgalphaCore)({socketPath, projectPolicy});
  const {reconciliation} = ocean;
  const data = createCenterStore(db);
  data.directory([{accountId, name: tenant}], Date.now());
  const save = value => data.setDetail(accountId, Date.now(), JSON.stringify({...value, company: tenant}));
  save(detail(1200));
  center = createCenter({db, ocean});
  const principals = new Map([device, 'admin'].map(operatorId => [operatorId, {operatorId, accountIds: accounts,
    adminAccountIds: operatorId === 'admin' ? accounts : [], controlAccountIds: accounts, managedAccountIds: accounts}]));
  const deps = {db, now: Date.now, snapshot: center.snapshot, readDetail: data.detail, projectPolicy, reconciliation};
  safety = createSafety({...deps, scopeFor: principals.get.bind(principals)});
  operations = createOperations({...deps, safety, refresh: center.refresh, deviceExpiresAt: null,
    controlIdsFor: id => principals.get(id).controlAccountIds, write: ocean.write, canWrite: ocean.canWrite});
  const store = operationsStore(db);
  const at = Date.now() - (previous ? 15_000 : 0);
  const room = {roomId, awemeId, anchorId: '38005', accountIds: accounts, status: 'LIVING', startedAt: at - 120_000,
    endedAt: null, observedAt: at, adEligible: true, spendByAccount: [{accountId, fen: 100, at}]};
  const view = {company: tenant, version: '2.0', asOf: at, controlAccountIds: accounts,
    health: {directoryReady: true, directoryAt: at, ordersEnabled: tenant === 'orgbravo'}, rooms: [room],
    accounts: [{accountId, stale: false, awemes: [{awemeId}], detailAt: at, detail: data.detail(accountId)}]};
  if (tenant === 'orgalpha') {
    room.orderAnalysis = {mode: 'ad', source: 'ad', scope: 'room', from: room.startedAt, through: at, reason: '已按本场核实',
      count: 1, spendFen: 100, costFen: 100, covered: 1, total: 1, targetCount: null, targetCostFen: null};
  }
  const plan = {...operationPlan(view, target, 'managed', at), policyVersion, detailAt: at, managedRoomId: roomId,
    managedLimits, leaseId: '38006'};
  const amounts = managedAmounts(db, projectPolicy, null);
  const remaining = () => amounts.project({...view, asOf: Date.now()}, 'other').rooms[roomId].accounts[accountId].bidFen;
  assert.equal(remaining(), 400);
  store.reserve(requestId, device, store.owner, plan, at, at + 90_000);
  assert.equal(remaining(), 100);
  assert.ok(store.claim(requestId, store.owner, at));
  const sentAt = previous ? at : Date.now();
  assert.ok(store.send(requestId, store.owner, 0, sentAt, sentAt + 5000));
  const row = () => store.get(requestId);
  const step = () => db.prepare('SELECT * FROM td_control_step WHERE requestId=? AND step=1').get(requestId);
  const receipt = approvedReceipt(row(), null);
  const {signal, ...command} = writeInput(plan, plan.layers[0], undefined);
  const record = {...receipt, command: bindEvidence(command, receipt.evidence)};
  const key = receiptKey(row());
  const reserve = () => ledger.reserve({...record, now: Date.now()}, projectPolicy);
  const send = () => ledger.markSending({...record, now: Date.now()}, projectPolicy);
  const settle = (state, receipt) => ledger.settle({...record, now: Date.now(), state, receipt});
  const verified = () => settle('verified', {source: 'gateway', observedAt: Date.now(),
    value: readEvidence(detail(1500), plan.identity)});
  const {free, checkInterval} = operationExclusion(db);
  const recent = () => checkInterval(target, Date.now());
  const op = action => operations.dispatch(device, {action, requestId, ...(action === 'commit' && {confirmParentId: null})});
  const admin = body => safety.dispatch('admin', {requestId, ...body});
  async function desktop() {
    const {createDeskOperations} = await load('desk-ops');
    const desk = createDeskOperations({now: Date.now, lifetime: t.signal, send: operations.dispatch.bind(operations, device),
      readState: center.snapshot.bind(center, device, accounts)});
    t.after(() => desk.close());
    return body => desk.operation(body, t.signal);
  }
  const ready = async () => {
    while (Date.now() < row().reviewAfter) await delay(Math.max(1, row().reviewAfter - Date.now()));
  };
  function legacyRecord() {
    db.prepare("UPDATE td_control_receipt SET state='skipped' WHERE requestId=? AND state='pending'").run(requestId);
    db.prepare('DELETE FROM td_control_step WHERE requestId=?').run(requestId);
    return () => db.prepare('SELECT * FROM td_control_receipt WHERE requestId=?').get(requestId);
  }
  return {op, admin, save, paths, key, row, step, ready, reserve, send, settle, verified, recent, remaining, reconciliation,
    desktop, legacyRecord, active: () => store.active(accountId), free: () => free(target)};
}

for (const tenant of ['orgbravo', 'orgalpha']) describe(tenant + ' 真实中心与本地网关的逐步额度', () => {
  for (const phase of ['missing', 'reserved', 'notSent']) test(phase + ' 已派发后取得未发凭证，释放且原请求不可重发', async t => {
    const f = await setup(t, tenant, phase === 'missing');
    if (phase !== 'missing') assert.ok(f.reserve().fresh);
    if (phase === 'notSent') {
      f.send();
      f.settle('rejected', {notSent: true});
    }
    assert.equal(f.remaining(), 100);
    assert.throws(f.free, {status: 409});
    const ticket = await f.op(phase === 'missing' ? 'review' : 'cancel');
    assert.equal(ticket.state, phase === 'missing' ? 'failed' : 'cancelled');
    assert.equal(ticket.notSubmitted, true);
    assert.equal(ticket.sentAt, null);
    assert.ok(f.row().sentAt > 0);
    assert.equal(f.step().state, 'cancelled');
    assert.equal(f.step().gatewaySentAt, null);
    assert.equal(f.remaining(), 400);
    assert.equal(f.active(), undefined);
    f.recent();
    f.free();
    assert.equal(f.reserve().fresh, false);
    assert.deepEqual(await f.op('review'), ticket);
    assert.deepEqual(await f.op('commit'), ticket);
    assert.equal(f.remaining(), 400);
    assert.deepEqual(f.paths, phase === 'missing' ? ['/receipt', '/cancel'] : ['/cancel']);
    await assert.rejects(f.reconciliation.lookup({...f.key, approvalDigest: 'f'.repeat(64), version: 2}));
  });

  test('平台明确拒绝释放额度，保留发出证据和防频间隔', async t => {
    const f = await setup(t, tenant, false);
    assert.ok(f.reserve().fresh);
    const {sentAt} = f.send();
    const receipt = tenant === 'orgbravo' ? {officialRequestId: 'object-refused', ok: false} :
      {requestId: 'object-refused', accepted: false, responseHash: 'd'.repeat(64)};
    f.settle('rejected', {...receipt, code: 0, objectId: projectId});
    const result = await f.op('cancel');
    assert.equal(result.state, 'failed');
    assert.equal(result.notSubmitted, undefined);
    assert.ok(result.sentAt > 0);
    assert.equal(f.step().state, 'rejected');
    assert.equal(f.step().gatewaySentAt, sentAt);
    assert.equal(f.step().rejectionConfirmed, 1);
    assert.equal(f.remaining(), 400);
    assert.throws(f.recent, {status: 409});
    assert.deepEqual(await f.op('cancel'), result);
    assert.equal(f.remaining(), 400);
    assert.deepEqual(f.paths, ['/cancel']);
  });

  test('旧结案按原单主动复核，查无记录不撤销，取得已有未发凭据才补账', async t => {
    const f = await setup(t, tenant, true);
    const desk = await f.desktop();
    const read = f.legacyRecord(), original = read();
    assert.equal(f.step(), undefined);
    assert.equal((await f.op('commit')).state, 'failed');
    assert.deepEqual(f.paths, []);
    assert.equal((await f.op('review')).notSubmitted, undefined);
    assert.equal(f.remaining(), 100);
    assert.deepEqual(f.paths, ['/receipt']);
    assert.equal(f.step(), undefined);
    await f.reconciliation.cancel({...f.key, version: 2});
    assert.equal(f.remaining(), 100);
    const ticket = await desk({action: 'review', requestId});
    assert.equal(ticket.notSubmitted, true);
    assert.equal(ticket.sentAt, null);
    assert.equal(f.step().state, 'cancelled');
    assert.equal(f.remaining(), 400);
    assert.deepEqual(await f.op('review'), ticket);
    assert.deepEqual((await desk({action: 'history', accountId})).rows, [ticket]);
    assert.deepEqual(f.paths, ['/receipt', '/cancel', '/receipt']);
    assert.deepEqual(read(), original);
  });

  for (const status of ['uncertain', 'rejected']) test(status + ' 结果未明保留冲突锁，迟到核实与现值一致后仅记一笔', async t => {
    const f = await setup(t, tenant, false);
    assert.ok(f.reserve().fresh);
    const {sentAt} = f.send();
    f.settle(status, {unconfirmed: true});
    assert.equal((await f.op('cancel')).state, 'pending');
    assert.equal(f.step().state, 'pending');
    assert.equal(f.remaining(), 100);
    assert.throws(f.free, {status: 409});
    assert.equal(f.active().requestId, requestId);
    f.verified();
    await f.ready();
    assert.equal((await f.op('review')).state, 'pending');
    assert.equal(f.remaining(), 100);
    f.save(detail(1500));
    assert.equal((await f.op('review')).state, 'verified');
    assert.equal(f.step().gatewaySentAt, sentAt);
    assert.equal(f.remaining(), 100);
    assert.equal((await f.op('commit')).state, 'verified');
    assert.equal(f.remaining(), 100);
    assert.equal(f.active(), undefined);
    assert.deepEqual(f.paths, ['/cancel', '/receipt', '/receipt', '/verify']);
  });

  test('管理员封存未发步骤后只在显式结案时释放，普通复核不可提前解锁', async t => {
    const f = await setup(t, tenant, true);
    const [check] = (await f.admin({action: 'inspect'})).pending;
    assert.equal(check.gatewayState, 'cancelled');
    assert.equal(check.outcome, 'skipped');
    assert.equal(check.canClose, true);
    assert.equal(f.remaining(), 100);
    assert.equal((await f.op('review')).state, 'pending');
    assert.throws(f.free, {status: 409});
    const result = await f.admin({action: 'resolve', reviewId: check.reviewId, reason: '确认网关未向平台发送，已复核原审批'});
    assert.deepEqual(result.pending, []);
    assert.equal(f.step().state, 'cancelled');
    assert.equal(f.remaining(), 400);
    assert.equal((await f.op('review')).notSubmitted, true);
    f.recent();
    assert.deepEqual(f.paths, ['/receipt', '/cancel', '/receipt']);
  });

  test('中心和网关按同一份审批限制独立启停的对象、预算、方向和剩余时间', async t => {
    const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
    const {guardAllowed} = await load('operations-gateway');
    const {operationsStore, approvedReceipt} = await load('operations-receipts');
    const {writeInput} = await load('operations-evidence');
    const {policyBody} = await load('project-policy');
    const project = {tenant, controlAccountIds: accounts, collectionAccountIds: accounts, collectionPaused: false,
      actions: ['enable', 'disable'], maxBudgetFen: 0, maxBidFen: 0, stopLossAccountIds: accounts,
      coldTrial: {accountIds: accounts, maxBudgetFen: 50000, maxDurationMinutes: 5}};
    const policy = {...policyBody(project), policyVersion};
    const gateway = verifiedProjectPolicy(tenant, runtime.isAmountFen, policy);
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = operationsStore(db);
    const createdAt = Date.parse('2026-12-18T09:30:00+08:00');
    const guard = {grantId: '00000000-0000-4000-8000-000000000801', createdAt, expiresAt: createdAt + 300000,
      budgetFen: 50000, limitFen: 50000, roomId};
    const at = guard.expiresAt - 84_000;
    const target = {accountId, roomId, enabled: true, edition: 'standard', id: projectId};
    const before = {projectId, enabled: false, parentEnabled: null, related: []};
    const plan = {source: 'trial', target, before, layers: ['project'], guard, policyVersion,
      identity: {...target, company: tenant, projectId, awemeId}, parentRequired: false};
    store.reserve(requestId, device, store.owner, plan, at, guard.expiresAt - 75_000);
    assert.ok(store.claim(requestId, store.owner, at));
    assert.ok(store.send(requestId, store.owner, 0, at, at + 9000));
    const receipt = approvedReceipt(store.get(requestId), null);
    const {signal, ...command} = writeInput(plan, 'project', undefined);
    const {evidence} = receipt;
    assert.deepEqual(evidence.guard, guard);
    assert.equal(guardAllowed(policy, command, receipt, at), true);
    checkGuardAuthorization(gateway, {...receipt, command}, at);
    for (const update of [{step: 2}, {deadlineAt: receipt.deadlineAt + 1},
      {evidence: {...evidence, guard: {...guard, limitFen: 50001}}},
      {evidence: {...evidence, guard: {...guard, budgetFen: 50001}}},
      {evidence: {...evidence, source: 'safety'}}, {evidence: {...evidence, source: 'manual'}}]) {
      assert.equal(guardAllowed(policy, command, {...receipt, ...update}, at), false);
      assert.throws(() => checkGuardAuthorization(gateway, {...receipt, ...update, command}, at));
    }
    assert.equal(guardAllowed(policy, {...command, bidFen: 2000}, receipt, at), false);
    assert.equal(guardAllowed({...policy, coldTrial: undefined}, command, receipt, at), false);
    const pause = {...receipt, evidence: {...evidence, source: 'safety', before: {...before, enabled: true}}};
    const disable = {...command, enabled: false};
    assert.equal(guardAllowed(policy, disable, pause, at), true);
    checkGuardAuthorization(gateway, {...pause, command: disable}, at);
    assert.equal(guardAllowed({...policy, stopLossAccountIds: []}, disable, pause, at), false);
    assert.equal(guardAllowed(policy, {...disable, layer: 'promotion'}, pause, at), false);
    assert.equal(guardAllowed(policy, {...disable, enabled: true}, pause, at), false);
  });
});
