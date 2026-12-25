import assert from 'node:assert/strict';
import {once} from 'node:events';
import {cp, mkdtemp, realpath, rm, symlink} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {describe, test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createControlService} from '../../oceanengine-core-3.88.6/api/control.mjs';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {verifiedProjectPolicy} from '../../oceanengine-core-3.88.6/api/control-project.mjs';
import {loadRuntime} from '../../oceanengine-core-3.88.6/api/orgbravo-runtime.mjs';

const core = new URL('../../oceanengine-core-3.88.6/', import.meta.url);
const runtime = await loadRuntime(new URL('orgbravo-runtime/', core));
const accountId = '711', projectId = '811', awemeId = 'local_05', roomId = '901', requestId = '9007199254740993991';
const policyVersion = 'a'.repeat(64);
const ids = [accountId];
const original = {accountId, partial: false, standard: [{id: projectId, projectId, awemeId, enabled: true}],
  marketing: [], materials: [], tasks: [{id: '813', projectId, enabled: false}]};
const paused = {...original, standard: [{...original.standard[0], enabled: false}]};
const added = {...paused, tasks: [...paused.tasks, {id: '812', projectId, enabled: false}]};
const stop = {accountId, roomId, id: projectId, edition: 'standard', enabled: false};
const unit = {accountId, roomId, id: '821', edition: 'marketing', enabled: true};
const marketing = (enabled, parentEnabled) => ({...original,
  marketing: [{id: unit.id, projectId: '822', awemeId, enabled, parentEnabled, budgetMode: 'BUDGET_MODE_DAY',
    budgetFen: 100000, bidFen: 5000, bidField: 'bid'}]});
const resolve = row => ({action: 'resolve', requestId, reviewId: row.reviewId, reason: '按原请求核对两次独立读数'});
const inspect = {action: 'inspect', requestId};
const review = {action: 'review', requestId};
const signal = () => AbortSignal.timeout(3000);

async function waitUntil(at) {
  for (;;) {
    const remaining = at - Date.now();
    if (remaining <= 0) return;
    await delay(remaining);
  }
}

function proofQuery({requestId, step, command: {evidenceHash, ...command}, evidence, policyVersion, approvalDigest}) {
  return {version: 1, requestId, step, command, evidence, policyVersion, approvalDigest};
}

async function post(socketPath, path, body) {
  const req = request({socketPath, path, method: 'POST', agent: false, signal: signal(),
    headers: {'Content-Type': 'application/json'}});
  const answer = once(req, 'response');
  req.end(JSON.stringify(body));
  const [response] = await answer;
  const data = JSON.parse(await runtime.readBounded(response, 65536));
  return {status: response.statusCode, data: data.data};
}

async function startGateway(tenant, root, ledger, ledgerPath) {
  const file = join(root, 'policy'), socketPath = join(root, 'unused');
  if (tenant === 'orgbravo') {
    return createControlService({runtime, appId: runtime.orgbravoAppId, project: true, socketPath, policyPath: file, ledger});
  }
  await symlink(core, join(root, 'core'), 'dir');
  await cp(new URL('gateway/', core), join(root, 'gateway'), {recursive: true});
  const {createReadService} = await import(join(root, 'gateway/src/orgalpha/read-service.mjs'));
  return createReadService(null, {project: true, socketPath, isolatedFile: file, ledgerPath});
}

async function setup(t, tenant, {target = stop, before = original, legacy = false, source = 'manual'} = {}) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {createCenterStore} = await load('center-store');
  const {createCenter} = await load('center');
  const {createOperations} = await load('operations');
  const {createSafety} = await load('safety');
  const {operationPlan, writeInput, readEvidence} = await load('operations-evidence');
  const {approvedReceipt, operationsStore, receiptKey, reviewReceipt} = await load('operations-receipts');
  const {createOrgbravoCore, createOrgalphaCore} = await load('ocean-core');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'rc-'));
  const ledgerPath = join(root, 'gateway.db'), socketPath = join(root, 'api');
  const db = new DatabaseSync(join(root, 'center.db'));
  const ledger = openTenantLedger(tenant, ledgerPath);
  let service, center, safety, ops;
  t.after(async () => {
    await ops?.close();
    await safety?.close();
    await center?.close();
    if (service?.listening) await new Promise(done => service.close(done));
    ledger.close();
    db.close();
    await rm(root, {recursive: true, force: true});
  });
  service = await startGateway(tenant, root, ledger, ledgerPath);
  const calls = [];
  service.on('request', req => calls.push(req.url));
  service.listen(socketPath);
  await once(service, 'listening');
  const projectPolicy = verifiedProjectPolicy(tenant, runtime.isAmountFen,
    {tenant, policyVersion, collectionPaused: false, actions: [], maxBudgetFen: 0, maxBidFen: 0});
  const gateway = (createOrgbravoCore ?? createOrgalphaCore)({socketPath, projectPolicy});
  const {lookup, cancel, verify} = gateway.reconciliation;
  const reconciliation = legacy ? {lookup, cancel, verify} : gateway.reconciliation;
  const data = createCenterStore(db);
  const at = Date.now();
  data.directory([{accountId, name: tenant}], at);
  const detail = value => data.setDetail(accountId, Date.now(), JSON.stringify({...value, company: tenant}));
  detail(before);
  center = createCenter({db, ocean: gateway});
  const rights = new Map(['operator', 'admin', 'other'].map(operatorId => [operatorId, {operatorId,
    accountIds: ids, adminAccountIds: operatorId === 'operator' ? [] : ids,
    controlAccountIds: operatorId === 'operator' ? ids : [], managedAccountIds: ids}]));
  const deps = {db, now: Date.now, snapshot: center.snapshot, readDetail: data.detail, projectPolicy, reconciliation};
  safety = createSafety({...deps, scopeFor: rights.get.bind(rights)});
  ops = createOperations({...deps, safety, refresh: center.refresh, deviceExpiresAt: null,
    controlIdsFor: id => rights.get(id).controlAccountIds, write: gateway.write, canWrite: gateway.canWrite});
  const store = operationsStore(db);
  const view = {company: tenant, version: '2.0', asOf: at, health: {directoryReady: true, directoryAt: at},
    rooms: [{roomId, anchorId: '991', awemeId, accountIds: ids, status: 'LIVING', startedAt: at - 120_000,
      endedAt: null, observedAt: at, adEligible: true}],
    accounts: [{accountId, stale: false, awemes: [{awemeId}], detailAt: at, detail: data.detail(accountId)}]};
  if (source === 'managed' && tenant === 'orgalpha') {
    const room = view.rooms[0];
    view.health.ordersEnabled = false;
    room.spendByAccount = [{accountId, fen: 100, at}];
    room.orderAnalysis = {mode: 'ad', source: 'ad', scope: 'room', from: room.startedAt, through: at, reason: '按本场核对',
      count: 1, spendFen: 100, costFen: 100, covered: 1, total: 1, targetCount: null, targetCostFen: null};
  }
  const plan = {...operationPlan(view, target, source, at), policyVersion, detailAt: at};
  if (source === 'managed') {
    const {watched} = await load('risk');
    plan.leaseId = '755';
    const watch = watched(view, {roomId, accountId, targets: [target]}, at);
    db.prepare('INSERT INTO td_safety_watch VALUES(?,?)').run(plan.leaseId, JSON.stringify(watch));
  }
  store.reserve(requestId, 'operator', store.owner, plan, at, at + 90_000);
  assert.equal(store.claim(requestId, store.owner, at), true);
  const row = () => store.get(requestId);
  function send(step) {
    const now = Date.now();
    const prior = step === 2 ? ledger.receipt(record) : undefined;
    assert.equal(store.send(requestId, store.owner, step - 1, now, now + 10_000, undefined, undefined, prior), true);
    const receipt = approvedReceipt(row(), plan.parentRequired ? plan.before.projectId : null);
    const {signal, ...command} = writeInput(plan, plan.layers[step - 1], undefined);
    return {...receipt, command: bindEvidence(command, receipt.evidence)};
  }
  const record = send(1);
  function receive(input, state, observed) {
    assert.equal(ledger.reserve({...input, now: Date.now()}).fresh, true);
    if (state === 'reserved') return;
    ledger.markSending({...input, now: Date.now()});
    if (state === 'pending') return;
    if (['rejected', 'accepted', 'verified'].includes(state)) {
      const accepted = state !== 'rejected', objectId = input.command.layer === 'project' ? input.command.projectId : input.command.id;
      const official = 'control-' + input.requestId + '-' + input.step;
      const receipt = tenant === 'orgbravo' ? {objectId, code: 0, ok: accepted, officialRequestId: official} :
        {objectId, code: 0, accepted, requestId: official, responseHash: 'e'.repeat(64)};
      ledger.settle({...input, now: Date.now(), state: accepted ? 'accepted' : 'rejected', receipt});
      if (state !== 'verified') return receipt;
    }
    const receipt = state === 'verified' ? {source: 'gateway', observedAt: Date.now(),
      value: readEvidence(observed, plan.identity)} : {state};
    ledger.settle({...input, now: Date.now(), state, receipt});
    return receipt;
  }
  const ready = () => waitUntil(row().sentAt + 10_005);
  return {db, data, ledger, ledgerPath, service, safety, store, row, record, reconciliation, calls, detail, send, receive,
    post: (path, body) => post(socketPath, path, body), reconcile: () => reviewReceipt(row(), reconciliation, signal()),
    ready, key: () => receiptKey(row()), admin: body => safety.dispatch('admin', body), op: body => ops.dispatch('operator', body)};
}

describe('双租户中心和网关异常回执', {concurrency: 2}, () => {
  for (const tenant of ['orgbravo', 'orgalpha']) describe(tenant, {concurrency: 3}, () => receiptTests(tenant));
});

function receiptTests(tenant) {
  test('同值人工改动和不完整拒绝保留锁，管理员按官方记录两次核对后可原号核销', async t => {
    const f = await setup(t, tenant);
    f.receive(f.record, 'pending');
    f.ledger.settle({...f.record, now: Date.now(), state: 'rejected', receipt: {state: 'rejected'}});
    f.detail(paused);
    await f.ready();
    assert.equal((await f.op(review)).state, 'pending');
    assert.equal(f.ledger.receipt(f.record).state, 'uncertain');
    assert.equal(f.ledger.listPending().length, 1);
    const [first] = (await f.admin(inspect)).pending;
    assert.equal(first.canClose, false);
    assert.equal(first.canResolveManually, true);
    assert.equal(first.observed.enabled, false);
    const close = row => ({...resolve(row), officialRecord: 'audit-platform-20261224', disposition: 'notExecuted'});
    await assert.rejects(f.safety.dispatch('other', close(first)), {status: 409});
    await assert.rejects(f.safety.dispatch('operator', close(first)), {status: 403});
    await assert.rejects(f.admin({...close(first), officialRecord: requestId}), {status: 400});
    await assert.rejects(f.admin(resolve(first)), {status: 409});
    f.detail(original);
    await assert.rejects(f.admin(close(first)), {status: 409});
    assert.equal(f.ledger.listPending().length, 1);
    const [second] = (await f.admin(inspect)).pending;
    await assert.rejects(f.admin(close(first)), {status: 409});
    const closed = await f.admin(close(second));
    assert.deepEqual(closed.pending, []);
    const event = closed.audit.find(row => row.action === 'resolve');
    assert.equal(event.officialRecord, close(second).officialRecord);
    assert.equal(event.disposition, 'notExecuted');
    assert.equal(event.observed.enabled, true);
    const final = f.ledger.receipt(f.record);
    assert.equal(final.state, 'resolved');
    assert.equal(final.attribution, 'manual');
    assert.equal(final.manualReview.officialRecord, close(second).officialRecord);
    assert.equal(final.manualReview.disposition, 'notExecuted');
    assert.equal(final.rejectionConfirmed, false);
    assert.equal(f.ledger.details(f.record).observation.value.enabled, true);
    assert.equal(f.ledger.listPending().length, 0);
    assert.equal(f.store.active(accountId), undefined);
    const ticket = await f.op({action: 'commit', requestId, confirmParentId: null});
    assert.equal(ticket.manualReview, true);
    assert.equal(ticket.attribution, 'manual');
    assert.ok(ticket.sentAt > 0);
    assert.equal(f.ledger.reserve({...f.record, now: Date.now()}).fresh, false);
    const audit = f.db.prepare("SELECT actor,evidence FROM td_safety_event WHERE action='resolve'").get();
    assert.equal(audit.actor, 'admin');
    assert.equal(JSON.parse(audit.evidence).stopped.manualReview.reviewId, second.reviewId);
    assert.ok(f.calls.every(path => ['/receipt', '/receipt-review'].includes(path)));
  });

  test('首步有官方受理和独立回读，父项目明确拒绝只结案为部分执行', async t => {
    const f = await setup(t, tenant, {target: unit, before: marketing(false, false)});
    const first = f.receive(f.record, 'verified', marketing(true, false));
    f.store.observe(requestId, 1, first);
    const next = f.send(2);
    f.receive(next, 'rejected');
    const result = await f.op({action: 'cancel', requestId});
    assert.equal(result.state, 'partial');
    assert.equal(f.ledger.receipt(f.record).attribution, 'official');
    assert.equal(f.db.prepare('SELECT attribution FROM td_control_attribution WHERE step=1').get().attribution, 'official');
    assert.equal(f.ledger.receipt(next).rejectionConfirmed, true);
    assert.equal(f.ledger.listPending().length, 0);
    assert.deepEqual(f.calls, ['/cancel']);
  });

  test('管理员先核查缺失回执，原审批堵住迟到发送，二次回读后才可显式结案', async t => {
    const f = await setup(t, tenant);
    await f.ready();
    const [first] = (await f.admin(inspect)).pending;
    assert.equal(first.outcome, 'skipped');
    assert.equal(first.canClose, true);
    assert.equal(f.ledger.details(f.key()).approvalDigest, f.record.approvalDigest);
    assert.equal(f.ledger.lookup(f.key()).state, 'cancelled');
    assert.equal(f.ledger.reserve({...f.record, now: Date.now()}).fresh, false);
    assert.equal((await f.op(review)).state, 'pending');
    assert.equal((await f.op({action: 'cancel', requestId})).state, 'pending');
    assert.equal(f.store.active(accountId).requestId, requestId);
    await assert.rejects(f.safety.dispatch('other', resolve(first)), {status: 409});
    f.detail(paused);
    await assert.rejects(f.admin(resolve(first)), {status: 409});
    assert.equal(f.row().state, 'pending');
    f.detail(original);
    const [second] = (await f.admin(inspect)).pending;
    assert.notEqual(first.reviewId, second.reviewId);
    assert.deepEqual((await f.admin(resolve(second))).pending, []);
    assert.equal(f.row().state, 'skipped');
    assert.equal(f.calls.filter(path => path === '/cancel').length, 1);
    assert.ok(f.calls.every(path => ['/receipt', '/cancel'].includes(path)));
  });

  test('只有新增关闭任务时，普通复核用原始核实证据结案，现值单独记录', async t => {
    const f = await setup(t, tenant);
    const receipt = f.receive(f.record, 'verified', paused);
    f.detail(added);
    await f.ready();
    const result = await f.op(review);
    assert.equal(result.state, 'verified');
    assert.equal(result.observedAt, receipt.observedAt);
    assert.deepEqual(JSON.parse(f.row().observed), receipt.value);
    assert.ok(result.recheckedAt > receipt.observedAt);
    const saved = JSON.parse(f.row().recheck);
    assert.equal(saved.proof.observedAt, receipt.observedAt);
    assert.equal(saved.observedAt, result.recheckedAt);
    assert.deepEqual(saved.value.related, [['812', false], ['813', false]]);
    assert.deepEqual((await f.op({action: 'history', accountId})).rows, [result]);
    assert.deepEqual(await f.op({action: 'commit', requestId, confirmParentId: null}), result);
    assert.ok(!JSON.stringify(result).includes(f.record.approvalDigest));
    assert.match(result.message, /历史/);
    assert.deepEqual(f.calls, ['/receipt', '/receipt-proof']);
  });

  test('普通复核只按原摘要取消缺失步骤，重复提交不能再发', async t => {
    const f = await setup(t, tenant);
    assert.equal((await f.op(review)).state, 'pending');
    await assert.rejects(f.admin(inspect), {status: 409});
    assert.deepEqual(f.calls, []);
    await f.ready();
    assert.equal((await f.op(review)).state, 'failed');
    assert.equal(f.row().state, 'skipped');
    assert.equal(f.ledger.details(f.key()).approvalDigest, f.record.approvalDigest);
    assert.throws(() => f.ledger.cancel({...f.key(), now: Date.now(), approvalDigest: 'b'.repeat(64)}), {status: 409});
    assert.equal((await f.op({action: 'commit', requestId, confirmParentId: null})).state, 'failed');
    assert.equal((await f.op(review)).state, 'failed');
    assert.deepEqual(f.calls, ['/receipt', '/cancel']);
  });

  test('管理员首次取消后回读失败，普通复核和重启不能绕过再次核查和显式结案', async t => {
    const f = await setup(t, tenant);
    await f.ready();
    f.detail({...original, partial: true});
    await assert.rejects(f.admin(inspect), {status: 409});
    assert.equal(f.ledger.lookup(f.key()).state, 'cancelled');
    assert.equal((await f.op(review)).state, 'pending');
    f.safety.recoverStartup();
    assert.equal((await f.op({action: 'cancel', requestId})).state, 'pending');
    f.detail(paused);
    const [check] = (await f.admin(inspect)).pending;
    assert.equal(check.outcome, 'skipped');
    assert.equal(check.gatewayState, 'cancelled');
    assert.equal(check.observed.enabled, false);
    await f.admin(resolve(check));
    assert.equal(f.row().state, 'skipped');
    assert.deepEqual(f.calls, ['/receipt', '/cancel', '/receipt', '/receipt']);
  });

  test('托管开关复核允许凭证核实后的新增关闭任务，原预算改变时仍触发风控', async t => {
    const f = await setup(t, tenant, {source: 'managed'});
    const g = await setup(t, tenant, {source: 'managed'});
    for (const item of [f, g]) item.receive(item.record, 'verified', paused);
    f.detail(added);
    g.detail({...added, standard: [{...paused.standard[0], budgetFen: 10000}]});
    await Promise.all([f.ready(), g.ready()]);
    assert.equal((await f.op(review)).state, 'verified');
    assert.equal(f.db.prepare('SELECT code FROM td_safety_block').get(), undefined);
    assert.equal((await g.op(review)).state, 'pending');
    assert.equal(g.db.prepare('SELECT code FROM td_safety_block').get().code, 'manual');
    assert.equal(g.row().recheck, null);
  });

  test('旧中心库升级保留原审批，缺少原审批的旧请求不能封存或解锁', async t => {
    const f = await setup(t, tenant);
    const {operationsStore} = await import('../' + tenant + '/src/' + tenant + '/operations-receipts.mjs');
    const pending = f.row();
    f.db.exec('ALTER TABLE td_control_receipt DROP COLUMN recheck');
    assert.deepEqual(operationsStore(f.db).get(requestId), pending);
    f.db.exec("UPDATE td_control_receipt SET plan=json_remove(plan,'$.policyVersion')");
    await f.ready();
    assert.equal((await f.op(review)).state, 'pending');
    const [check] = (await f.admin(inspect)).pending;
    assert.equal(check.canClose, false);
    assert.deepEqual(f.calls, ['/receipt', '/receipt']);
    assert.equal(f.ledger.lookup(f.key()), null);
  });

  test('网关旧取消记录未绑定审批摘要，不能作为本次审批的撤销依据', async t => {
    const f = await setup(t, tenant);
    const key = {requestId, step: 1};
    f.ledger.cancel({...key, now: Date.now()});
    assert.equal(f.ledger.lookup(key).state, 'cancelled');
    assert.equal(f.ledger.details(key).approvalDigest, null);
    assert.throws(() => f.ledger.lookup(f.key()), {status: 409});
    await f.ready();
    assert.equal((await f.op(review)).state, 'pending');
    await assert.rejects(f.admin(inspect), {status: 409});
    assert.equal(f.store.active(accountId).requestId, requestId);
    assert.deepEqual(f.calls, ['/receipt', '/receipt']);
  });

  test('旧版空结论可由管理员重新核查，重启失效的结案号不能交给普通复核解锁', async t => {
    const f = await setup(t, tenant);
    await f.ready();
    f.db.prepare('INSERT INTO td_safety_review VALUES(?,?,?,?,?,NULL,1,?)')
      .run(requestId, 'before', 'admin', Date.now(), JSON.stringify(f.record.evidence.before), f.row().sentAt);
    f.store.revoke(Date.now(), 'operator', requestId);
    const [prior] = (await f.admin(inspect)).pending;
    assert.equal(prior.outcome, 'skipped');
    f.safety.recoverStartup();
    await assert.rejects(f.admin(resolve(prior)), {status: 409});
    assert.equal((await f.op(review)).state, 'pending');
    const [fresh] = (await f.admin(inspect)).pending;
    await f.admin(resolve(fresh));
    assert.equal(f.row().state, 'skipped');
    assert.deepEqual(f.calls, ['/receipt', '/cancel', '/receipt', '/receipt']);
  });

  test('取消回包到达时原审批已变，普通复核不覆盖新记录，管理员旧核查号也失效', async t => {
    const f = await setup(t, tenant);
    const {expiresAt} = f.row();
    const replace = f.db.prepare('UPDATE td_control_receipt SET expiresAt=? WHERE requestId=?');
    f.service.once('request', (req, res) => res.once('finish', () => replace.run(expiresAt - 1000, requestId)));
    await f.ready();
    assert.equal((await f.op(review)).state, 'pending');
    assert.equal(f.ledger.lookup(f.record).state, 'cancelled');
    assert.throws(() => f.ledger.lookup(f.key()), {status: 409});
    await assert.rejects(f.admin(inspect), {status: 409});
    replace.run(expiresAt, requestId);
    const [check] = (await f.admin(inspect)).pending;
    assert.equal(check.canClose, true);
    replace.run(expiresAt - 1000, requestId);
    await assert.rejects(f.admin(resolve(check)), {status: 409});
    assert.equal(f.row().state, 'pending');
    assert.equal(f.calls.filter(path => path === '/cancel').length, 1);
  });

  test('网关内部时序成立但早于中心发送，普通复核和管理员均拒绝历史凭证', async t => {
    const f = await setup(t, tenant);
    f.receive(f.record, 'verified', paused);
    const {sentAt, reviewAfter} = f.row();
    const db = new DatabaseSync(f.ledgerPath);
    try {
      db.prepare('UPDATE control_receipt SET createdAt=?').run(sentAt - 1);
      db.prepare('UPDATE control_receipt_detail SET sentAt=?,deadlineAt=?').run(sentAt - 1, reviewAfter - 1);
    } finally { db.close(); }
    assert.equal((await f.post('/receipt-proof', proofQuery(f.record))).status, 200);
    f.detail(added);
    await f.ready();
    assert.equal((await f.op(review)).state, 'pending');
    const [check] = (await f.admin(inspect)).pending;
    assert.equal(check.canClose, false);
    assert.equal(check.historical, undefined);
    assert.equal(f.store.active(accountId).requestId, requestId);
  });

  test('管理员核实历史凭证与当前关联对象，超时、现值或凭证变化都需重新核查', async t => {
    const f = await setup(t, tenant);
    const receipt = f.receive(f.record, 'verified', paused);
    f.detail(added);
    await f.ready();
    const [first] = (await f.admin(inspect)).pending;
    assert.deepEqual(first.historical, receipt);
    assert.equal(first.outcome, 'verified');
    assert.ok(first.observedAt > first.historical.observedAt);
    assert.deepEqual(first.observed.related, [['812', false], ['813', false]]);
    assert.equal(first.canClose, true);
    assert.ok(!JSON.stringify(first).includes(f.record.approvalDigest));
    assert.equal((await f.op(review)).state, 'pending');
    await waitUntil(first.observedAt + 60_005);
    assert.ok(Date.now() - first.observedAt >= 60_000);
    await assert.rejects(f.admin(resolve(first)), {status: 409});
    const [second] = (await f.admin(inspect)).pending;
    f.detail({...added, tasks: [...added.tasks, {id: '814', projectId, enabled: false}]});
    await assert.rejects(f.admin(resolve(second)), {status: 409});
    const [third] = (await f.admin(inspect)).pending;
    const db = new DatabaseSync(f.ledgerPath);
    try {
      db.exec("UPDATE control_receipt_detail SET verification=json_set(verification,'$.source','center')");
    } finally { db.close(); }
    await assert.rejects(f.admin(resolve(third)), {status: 409});
    assert.equal(f.row().state, 'pending');
    const [fresh] = (await f.admin(inspect)).pending;
    assert.equal(fresh.historical.source, 'center');
    assert.deepEqual((await f.admin(resolve(fresh))).pending, []);
    const entry = JSON.parse(f.db.prepare("SELECT evidence FROM td_safety_event WHERE action='resolve'").get().evidence);
    assert.equal(entry.proof.observedAt, receipt.observedAt);
    assert.deepEqual(entry.value, fresh.observed);
    assert.equal(f.row().observedAt, receipt.observedAt);
    assert.deepEqual(JSON.parse(f.row().recheck).value, fresh.observed);
    assert.equal(f.row().state, 'verified');
    assert.ok(f.calls.every(path => ['/receipt', '/receipt-proof'].includes(path)));
  });

  for (const state of ['reserved', 'rejected', 'pending', 'accepted', 'uncertain', 'verified']) {
    test('查询缺失后网关并发进入 ' + state + '，原子取消返回实际状态', async t => {
      const f = await setup(t, tenant);
      f.service.once('request', (req, res) => {
        assert.equal(req.url, '/receipt');
        res.once('finish', () => f.receive(f.record, state, paused));
      });
      const final = state === 'reserved' ? 'cancelled' : state;
      assert.equal((await f.reconcile()).state, final);
      assert.equal(f.ledger.lookup(f.key()).state, final);
      assert.deepEqual(f.calls, ['/receipt', '/cancel']);
      assert.equal(f.row().state, 'pending');
      await f.ready();
      if (state === 'verified') {
        f.detail(added);
        assert.equal((await f.op(review)).state, 'verified');
      } else if (['reserved', 'rejected'].includes(state)) {
        const [check] = (await f.admin(inspect)).pending;
        assert.equal(check.outcome, 'skipped');
        assert.equal(f.row().state, 'pending');
        await f.admin(resolve(check));
        assert.equal(f.row().state, 'skipped');
      } else {
        f.detail(paused);
        assert.equal((await f.op(review)).state, 'pending');
        f.detail(original);
        const [check] = (await f.admin(inspect)).pending;
        assert.equal(check.outcome, null);
        assert.equal(check.canClose, false);
        await assert.rejects(f.admin(resolve(check)), {status: 409});
        assert.equal(f.ledger.lookup(f.key()).state, state);
        assert.equal(f.store.active(accountId).requestId, requestId);
      }
      assert.ok(!f.calls.some(path => ['/write', '/control'].includes(path)));
    });
  }

  test('旧网关不能仅凭 verified 和变化后的关联列表结案，完整现值仍走原核对', async t => {
    const f = await setup(t, tenant, {legacy: true});
    f.receive(f.record, 'verified', paused);
    f.detail(added);
    await f.ready();
    assert.equal((await f.op(review)).state, 'pending');
    const [check] = (await f.admin(inspect)).pending;
    assert.equal(check.canClose, false);
    f.detail(paused);
    const [fresh] = (await f.admin(inspect)).pending;
    assert.equal(fresh.outcome, 'verified');
    await f.admin(resolve(fresh));
    assert.equal(f.row().state, 'verified');
    assert.equal(f.row().recheck, null);
    assert.deepEqual(f.calls, ['/receipt', '/receipt', '/receipt', '/verify', '/receipt', '/verify']);
  });

  test('回读缺失、目标反向、原关联开关变化、删除或新增开启对象不能套用历史凭证', async t => {
    const f = await setup(t, tenant);
    f.receive(f.record, 'verified', paused);
    await f.ready();
    for (const value of [{...added, partial: true}, {...added, standard: original.standard},
      {...added, tasks: added.tasks.map(row => ({...row, enabled: row.id === '813'}))},
      {...added, tasks: added.tasks.map(row => ({...row, enabled: row.id === '812'}))},
      {...added, tasks: [added.tasks[1]]}, {...added, standard: []}]) {
      f.detail(value);
      assert.equal((await f.op(review)).state, 'pending');
      assert.equal(f.store.active(accountId).requestId, requestId);
    }
    assert.ok(f.calls.every(path => path === '/receipt'));
  });

  test('历史查询按版本、原命令和证据、审批、策略、步骤及完整核实时间链拒绝错配', async t => {
    const f = await setup(t, tenant);
    const payload = proofQuery(f.record);
    const post = changes => f.post('/receipt-proof', {...payload, ...changes});
    assert.equal((await f.post('/cancel', {requestId, step: 1})).status, 400);
    assert.equal((await post({})).status, 409);
    assert.equal(f.ledger.lookup(f.key()), null);
    const receipt = f.receive(f.record, 'verified', paused);
    const summary = await f.reconciliation.lookup(f.key(), signal());
    assert.deepEqual(Object.keys(summary).sort(), ['createdAt', 'state', 'updatedAt']);
    const proof = (await post({})).data;
    assert.equal(proof.version, 1);
    assert.deepEqual(proof.command, payload.command);
    assert.deepEqual(proof.value, receipt.value);
    assert.equal(proof.approvalDigest, f.record.approvalDigest);
    assert.equal(proof.policyVersion, policyVersion);
    assert.ok(!Object.hasOwn(proof, 'submission'));
    for (const change of [{version: 2}, {step: 2}, {extra: 1}, {approvalDigest: null},
      {command: {...payload.command, enabled: true}}]) assert.equal((await post(change)).status, 400);
    for (const change of [{requestId: '701'}, {approvalDigest: 'b'.repeat(64)}, {policyVersion: 'b'.repeat(64)},
      {evidence: {...payload.evidence, awemeId: 'other'}}, {command: {...payload.command, accountId: '712'}}]) {
      assert.equal((await post(change)).status, 409);
    }
    const db = new DatabaseSync(f.ledgerPath);
    try {
      const corrupt = db.prepare('UPDATE control_receipt_detail SET verification=?');
      for (const value of [null, {...receipt, source: 'unknown'}, {...receipt, observedAt: proof.sentAt - 1},
        {...receipt, observedAt: proof.updatedAt + 1}, {...receipt, value: f.record.evidence.before},
        {...receipt, extra: true}]) {
        corrupt.run(value && JSON.stringify(value));
        assert.equal((await post({})).status, 409);
      }
      corrupt.run(JSON.stringify(receipt));
      assert.equal((await post({})).status, 200);
      db.exec('UPDATE control_receipt_detail SET sentAt=deadlineAt');
      assert.equal((await post({})).status, 409);
    } finally { db.close(); }
    f.detail(added);
    await f.ready();
    assert.equal((await f.op(review)).state, 'pending');
    await assert.rejects(f.admin(inspect), {status: 409});
    assert.equal((await f.safety.dispatch('admin', {action: 'list'})).pending[0].canClose, false);
    assert.equal(f.store.active(accountId).requestId, requestId);
    assert.deepEqual(await f.reconciliation.lookup(f.key(), signal()), summary);
  });

  for (const step of [1, 2]) test('双步开启第 ' + step + ' 步已有凭证，核查只确认已执行的步骤', async t => {
    const f = await setup(t, tenant, {target: unit, before: marketing(false, false)});
    const first = f.receive(f.record, 'verified', marketing(true, false));
    f.store.observe(requestId, 1, first);
    if (step === 2) {
      const second = f.send(2);
      assert.equal(second.approvalDigest, f.record.approvalDigest);
      f.receive(second, 'verified', marketing(true, true));
    }
    const current = marketing(true, step === 2);
    current.marketing.push({...current.marketing[0], id: '823', enabled: false});
    f.detail(current);
    await f.ready();
    assert.equal((await f.op(review)).state, step === 1 ? 'partial' : 'verified');
    assert.equal(f.row().step, step);
    assert.equal(f.ledger.lookup({requestId, step: 2})?.state, step === 2 ? 'verified' : undefined);
    assert.deepEqual(f.calls, ['/receipt', '/receipt-proof']);
  });

  test('第一步已核实而第二步缺失，管理员只封存第二步并按部分完成结案', async t => {
    const f = await setup(t, tenant, {target: unit, before: marketing(false, false)});
    const first = f.receive(f.record, 'verified', marketing(true, false));
    f.store.observe(requestId, 1, first);
    const second = f.send(2);
    f.detail(marketing(true, false));
    await f.ready();
    const [check] = (await f.admin(inspect)).pending;
    assert.equal(check.outcome, 'partial');
    assert.equal(f.ledger.lookup(f.record).state, 'verified');
    assert.equal(f.ledger.lookup(second).state, 'cancelled');
    assert.equal((await f.op(review)).state, 'pending');
    await f.admin(resolve(check));
    assert.equal(f.row().state, 'partial');
    assert.deepEqual(f.calls, ['/receipt', '/cancel', '/receipt']);
  });

  test('第二步已核实但第一步凭证被破坏，不能据此证明整笔开启已完成', async t => {
    const f = await setup(t, tenant, {target: unit, before: marketing(false, false)});
    const first = f.receive(f.record, 'verified', marketing(true, false));
    f.store.observe(requestId, 1, first);
    const second = f.send(2);
    f.receive(second, 'verified', marketing(true, true));
    const query = proofQuery(second);
    assert.equal((await f.post('/receipt-proof', query)).status, 200);
    const db = new DatabaseSync(f.ledgerPath);
    try {
      db.exec('UPDATE control_receipt_detail SET verification=NULL WHERE step=1');
    } finally { db.close(); }
    assert.equal((await f.post('/receipt-proof', query)).status, 409);
    const current = marketing(true, true);
    current.marketing.push({...current.marketing[0], id: '823', enabled: false});
    f.detail(current);
    await f.ready();
    assert.equal((await f.op(review)).state, 'pending');
    assert.equal((await f.admin(inspect)).pending[0].outcome, null);
    assert.equal(f.row().step, 2);
  });
}
