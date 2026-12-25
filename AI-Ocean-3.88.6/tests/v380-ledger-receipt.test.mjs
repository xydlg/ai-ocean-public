import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {localSubmission} from './control-history.mjs';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {verifiedProjectPolicy} from '../../oceanengine-core-3.88.6/api/control-project.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const roomId = '380501', accountId = '380502', projectId = '380503', awemeId = 'local_380';
const project = {roomId, accountId, edition: 'standard', id: projectId};
const unit = {roomId, accountId, edition: 'marketing', id: '380504', enabled: true};
const policyVersion = '8'.repeat(64);
const managedLimits = {budgetFen: {maxIncreaseBps: 2000, maxIncreaseFen: 5000,
  maxRoomIncreaseFen: 7000, maxAccountIncreaseFen: 7000, maxValueFen: 80000},
  bidFen: {maxIncreaseBps: 1000, maxIncreaseFen: 300, maxRoomIncreaseFen: 500,
    maxAccountIncreaseFen: 500, maxValueFen: 2000}};

function snapshot(company, startedAt, at, budgetFen) {
  const accountIds = [accountId], ordersEnabled = company === 'orgbravo';
  const room = {roomId, accountIds, startedAt, awemeId, anchorId: '380505', status: 'LIVING', endedAt: null,
    adEligible: true, observedAt: at, partial: false, spendByAccount: [{accountId, at, fen: 900}]};
  if (ordersEnabled) {
    Object.assign(room, {sessionSpendFen: 900, orderCount: 1, ordersAt: at,
      costBasis: {firstAt: at, through: at, spendFen: 900, unmatchedSpendFen: 0, orderCount: 1}});
  } else {
    room.orderAnalysis = resolveOrderAnalysis({...room, adSamples: [{accountId, at, fen: 900, paid: 1}]},
      {mode: 'ad', adScope: 'account', ordersEnabled, targetCostFen: 1000}, at);
    room.adAttribution = room.orderAnalysis.adAttribution;
  }
  const ad = {awemeId, enabled: true, spendFen: 900, paid: 1, clicks: 30, shows: 400,
    budgetFen, budgetMode: 'BUDGET_MODE_DAY', bidFen: 1200, bidField: 'cpa_bid', id: projectId, projectId};
  const detail = {company, accountId, partial: false, standard: [ad], tasks: [], materials: [],
    marketing: [{id: unit.id, projectId: '380506', awemeId, enabled: false, parentEnabled: false,
      budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidField: 'bid', bidFen: 1200}]};
  const account = {accountId, awemes: [{awemeId}], detailAt: at, detail, stale: false};
  return {company, version: '2.0', asOf: at, controlAccountIds: accountIds, rooms: [room], accounts: [account],
    health: {directoryReady: true, directoryAt: at, ordersEnabled}};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
  const {operationPlan, isAmountFen, readEvidence, writeInput} = await load('operations-evidence');
  const {operationsStore, receiptKey, approvedReceipt, stoppedOutcome, ticket} = await load('operations-receipts');
  const {countsAsCharge, countsAsSent, countsAsInterference, chargeAt} = await load('receipt-state');
  const {createOperationObservations} = await load('operations-observation');
  const {initializeLeases, operationExclusion} = await load('operations-leases');
  const {transaction} = await load('../runtime/transaction');
  const policy = verifiedProjectPolicy(tenant, isAmountFen, {tenant, policyVersion, managedLimits,
    collectionPaused: false, actions: ['budgetFen', 'bidFen', 'enable', 'disable'], maxBudgetFen: 80000, maxBidFen: 2000});

  function fixture(t) {
    const path = mkdtempSync(join(tmpdir(), 'control-step-'));
    const db = new DatabaseSync(join(path, 'center.sqlite'));
    const store = operationsStore(db);
    initializeLeases(db);
    const exclusion = operationExclusion(db);
    const ledger = openTenantLedger(tenant, join(path, 'gateway.sqlite'));
    const second = new DatabaseSync(join(path, 'center.sqlite'));
    const peer = operationsStore(second);
    t.after(() => {
      second.close();
      db.close();
      ledger.close();
      rmSync(path, {recursive: true});
    });
    const start = Date.now() - 600000;
    const view = (at, budgetFen) => snapshot(tenant, start, at, budgetFen);
    const original = view(Date.now(), 50000);
    const plan = {...operationPlan(original, {...project, budgetFen: 51000}, 'managed', original.asOf),
      managedRoomId: roomId, managedLimits, policyVersion};
    const both = {...operationPlan(original, unit, 'manual', original.asOf), policyVersion};
    const steps = id => db.prepare('SELECT * FROM td_control_step WHERE requestId=? ORDER BY step').all(id);
    const usage = id => ({...db.prepare(`SELECT ${countsAsSent} AS sent, ${countsAsCharge} AS charged,
        ${countsAsInterference} AS interference FROM td_control_receipt WHERE requestId=?`).get(id)});
    function reserve(id, plan) {
      const at = Date.now();
      store.reserve(id, 'operator', store.owner, plan, at, at + 90000);
      assert.ok(store.claim(id, store.owner, at));
    }
    function send(id, step, previous) {
      const at = Date.now();
      assert.ok(store.send(id, store.owner, step - 1, at, at + 9500, undefined, undefined, previous));
      const row = store.get(id), plan = JSON.parse(row.plan);
      const receipt = approvedReceipt(row, plan.parentRequired ? plan.before.projectId : null);
      const {signal, ...command} = writeInput(plan, plan.layers[step - 1], undefined);
      return {...receipt, command: bindEvidence(command, receipt.evidence), now: Date.now()};
    }
    function verify(input, value) {
      assert.ok(ledger.reserve(input, policy).fresh);
      ledger.markSending({...input, now: Date.now()}, policy);
      ledger.settle({...input, state: 'accepted', now: Date.now(),
        receipt: localSubmission(tenant, input.command, input.requestId)});
      const result = {observedAt: Date.now(), value};
      ledger.settle({...input, state: 'verified', now: Date.now(), receipt: {...result, source: 'center'}});
      store.observe(input.requestId, input.step, result);
      return result;
    }
    return {db, store, second, peer, ledger, exclusion, original, plan, both, view, steps, usage, reserve, send, verify};
  }

  test(tenant + ' 预占、取消、过期、送审与步骤原子提交，另一连接看不到回滚的中间状态', t => {
    const {db, store, peer, both, reserve, steps} = fixture(t);
    assert.throws(() => transaction(db, () => {
      reserve('10', both);
      assert.equal(peer.get('10'), undefined);
      assert.deepEqual(steps('10').map(row => row.state), ['prepared', 'prepared']);
      throw new Error('放弃事务');
    }), /放弃事务/u);
    assert.deepEqual(steps('10'), []);
    reserve('10', both);
    assert.throws(() => reserve('11', both), /未决回执/u);
    assert.ok(store.revoke(Date.now(), 'operator', '10'));
    assert.deepEqual(steps('10').map(row => row.state), ['unused', 'unused']);
    reserve('11', both);
    store.expire(store.get('11').expiresAt);
    assert.deepEqual(steps('11').map(row => row.state), ['unused', 'unused']);
    reserve('12', both);
    db.exec("UPDATE td_control_receipt SET expiresAt=expiresAt-1 WHERE requestId='12'");
    assert.throws(() => store.send('12', store.owner, 0, Date.now(), Date.now() + 5000), /审批/u);
    assert.equal(peer.get('12').state, 'checking');
    assert.equal(steps('12')[0].dispatchedAt, null);
    store.stop(Date.now(), store.owner);
    assert.deepEqual(steps('12').map(row => row.state), ['unused', 'unused']);
  });

  test(tenant + ' 未发封存须匹配原审批、请求、步骤和时间，重复结案只释放一次并保留中心派发记录', t => {
    const {db, store, peer, plan, ledger, usage, reserve, send, steps, exclusion} = fixture(t);
    reserve('20', plan);
    const input = send('20', 1);
    assert.ok(ledger.reserve(input, policy).fresh);
    const row = store.get('20');
    assert.throws(() => exclusion.free(project), /未决回执/u);
    assert.throws(() => exclusion.checkInterval(project, Date.now()), /120 秒/u);
    ledger.cancel({...receiptKey(row), now: Date.now()});
    const receipt = ledger.receipt(input);
    const settle = proof => store.settle('20', 1, 'skipped', null, undefined, proof);
    assert.throws(() => settle(undefined), /审批/u);
    assert.throws(() => store.settle('20', 1, 'verified', null), /审批/u);
    const bind = db.prepare("UPDATE td_control_step SET approvalDigest=? WHERE requestId='20'");
    for (const changed of [null, '3'.repeat(64)]) {
      bind.run(changed);
      assert.throws(() => settle(receipt), /审批/u);
      assert.equal(peer.active(accountId).requestId, '20');
    }
    bind.run(receipt.approvalDigest);
    for (const change of [{requestId: '21'}, {step: 2}, {approvalDigest: '3'.repeat(64)}, {version: 1},
      {createdAt: row.sentAt - 1}, {sentAt: row.sentAt}, {rejectionConfirmed: true}]) {
      const wrong = {...receipt, ...change};
      assert.equal(stoppedOutcome(row, wrong.state, wrong), null);
      assert.throws(() => settle(wrong), /审批/u);
      assert.equal(peer.active(accountId).requestId, '20');
      assert.equal(steps('20')[0].state, 'pending');
    }
    assert.throws(() => transaction(db, () => {
      assert.ok(settle(receipt));
      assert.equal(peer.active(accountId).requestId, '20');
      throw new Error('放弃结案');
    }), /放弃结案/u);
    assert.deepEqual(usage('20'), {sent: 1, charged: 1, interference: 1});
    assert.equal(stoppedOutcome(row, receipt.state, receipt), 'skipped');
    assert.ok(settle(receipt));
    assert.equal(peer.settle('20', 1, 'skipped', null, null, receipt), false);
    assert.deepEqual(usage('20'), {sent: 0, charged: 0, interference: 0});
    assert.equal(peer.get('20').sentAt, row.sentAt);
    assert.equal(steps('20')[0].gatewaySentAt, null);
    assert.equal(steps('20')[0].gatewayUpdatedAt, receipt.updatedAt);
    const history = peer.history('operator', accountId);
    assert.deepEqual(history, [ticket(store.lookup('operator', '20'))]);
    assert.equal(history[0].notSubmitted, true);
    assert.equal(history[0].sentAt, null);
    assert.ok(!JSON.stringify(history).includes(receipt.approvalDigest));
    exclusion.free(project);
    exclusion.checkInterval(project, Date.now());
    assert.equal(ledger.reserve({...input, now: Date.now()}, policy).fresh, false);
  });

  test(tenant + ' 第二步未发时只封存该步，保留第一步真实的命令、时间与独立回读', t => {
    const {store, peer, both, ledger, usage, reserve, send, verify, steps} = fixture(t);
    reserve('30', both);
    const first = send('30', 1);
    const sent = store.get('30').sentAt;
    assert.throws(() => send('30', 2), /审批/u);
    assert.equal(peer.active(accountId).step, 1);
    const result = verify(first, {...both.before, enabled: true});
    assert.throws(() => send('30', 2), /审批/u);
    const gateway = ledger.receipt(first);
    assert.equal(gateway.attribution, 'official');
    assert.throws(() => send('30', 2, {...gateway, attribution: 'unknown'}), /审批/u);
    assert.equal(peer.active(accountId).step, 1);
    const second = send('30', 2, gateway);
    assert.equal(second.approvalDigest, first.approvalDigest);
    const row = peer.get('30'), key = receiptKey(row);
    const stopped = {...ledger.cancel({...key, now: Date.now()}), ...key};
    assert.equal(stoppedOutcome(row, stopped.state, stopped), 'partial');
    assert.ok(peer.settle('30', 2, 'partial', null, null, stopped));
    const [a, b] = steps('30');
    assert.deepEqual([a.state, b.state], ['verified', 'cancelled']);
    assert.equal(a.dispatchedAt, sent);
    assert.equal(a.observedAt, result.observedAt);
    assert.deepEqual(JSON.parse(a.observed), result.value);
    assert.equal(ledger.details(first).command.layer, 'promotion');
    assert.equal(ledger.details(second).sentAt, null);
    assert.deepEqual(usage('30'), {sent: 1, charged: 1, interference: 1});
    assert.equal(ticket(store.get('30')).notSubmitted, undefined);
    assert.equal(store.active(accountId), undefined);
  });

  test(tenant + ' 旧库缺少步骤凭证时保守保留历史占用，旧未决可按原摘要核对后单独结案', t => {
    const {db, store, ledger, plan, reserve, send, usage} = fixture(t);
    const {policyVersion: ignored, ...legacy} = plan;
    reserve('40', legacy);
    send('40', 1);
    store.settle('40', 1, 'skipped', null);
    reserve('41', plan);
    const input = send('41', 1);
    db.exec('DROP TABLE td_control_step');
    const upgraded = operationsStore(db);
    assert.equal(upgraded.active(accountId).requestId, '41');
    assert.deepEqual(usage('40'), {sent: 1, charged: 1, interference: 1});
    assert.deepEqual(usage('41'), {sent: 1, charged: 1, interference: 1});
    ledger.cancel({...receiptKey(upgraded.get('41')), now: Date.now()});
    assert.ok(upgraded.settle('41', 1, 'skipped', null, null, ledger.receipt(input)));
    assert.deepEqual(usage('41'), {sent: 0, charged: 0, interference: 0});
    assert.equal(upgraded.get('40').notSubmitted, undefined);
    assert.equal(upgraded.get('41').notSubmitted, true);
  });

  test(tenant + ' 旧请求未绑定审批摘要或步骤审批被换绑时，封存凭证不能解除未决锁', t => {
    const {db, store, ledger, peer, plan, reserve, send, usage, steps} = fixture(t);
    const {policyVersion: ignored, ...legacy} = plan;
    reserve('42', legacy);
    send('42', 1);
    const row = store.get('42'), key = receiptKey(row);
    assert.equal(key.approvalDigest, undefined);
    assert.equal(steps('42')[0].approvalDigest, null);
    const cancelled = {...key, ...ledger.cancel({...key, now: Date.now()})};
    assert.equal(stoppedOutcome(row, cancelled.state, cancelled), null);
    assert.throws(() => store.settle('42', 1, 'skipped', null, null, cancelled), /审批/u);
    assert.equal(peer.active(accountId).requestId, '42');
    db.prepare("UPDATE td_control_receipt SET plan=? WHERE requestId='42'").run(JSON.stringify(plan));
    const changed = receiptKey(store.get('42'));
    assert.throws(() => ledger.receipt(changed), {status: 409});
    assert.throws(() => store.settle('42', 1, 'skipped', null, null, cancelled), /审批/u);
    assert.deepEqual(usage('42'), {sent: 1, charged: 1, interference: 1});
    assert.equal(steps('42')[0].state, 'pending');
    assert.equal(peer.active(accountId).requestId, '42');
  });

  test(tenant + ' 旧终态补证仅在整单无步骤且主记录与查询前相同时写入一次', t => {
    const {db, store, ledger, peer, plan, reserve, send, usage, steps} = fixture(t);
    reserve('43', plan);
    const input = send('43', 1);
    ledger.cancel({...receiptKey(store.get('43')), now: Date.now()});
    const receipt = ledger.receipt(input);
    db.exec("UPDATE td_control_receipt SET state='skipped' WHERE requestId='43'");
    assert.equal(store.canRestore(store.get('43')), false);
    db.exec('DROP TABLE td_control_step');
    const upgraded = operationsStore(db);
    const row = upgraded.get('43');
    assert.ok(upgraded.canRestore(row));
    db.exec("UPDATE td_control_receipt SET state='revoked' WHERE requestId='43'");
    assert.equal(upgraded.restore(row, receipt), false);
    assert.deepEqual(steps('43'), []);
    assert.deepEqual(usage('43'), {sent: 1, charged: 1, interference: 1});
    const latest = upgraded.get('43');
    assert.ok(upgraded.canRestore(latest));
    assert.throws(() => upgraded.restore(latest, {...receipt, approvalDigest: '0'.repeat(64)}), /审批/u);
    assert.ok(peer.restore(latest, receipt));
    assert.equal(upgraded.restore(latest, receipt), false);
    assert.equal(upgraded.canRestore(latest), false);
    assert.deepEqual(db.prepare("SELECT * FROM td_control_receipt WHERE requestId='43'").get(), latest);
    assert.equal(steps('43')[0].state, 'cancelled');
    assert.deepEqual(usage('43'), {sent: 0, charged: 0, interference: 0});
    assert.equal(ticket(upgraded.get('43')).notSubmitted, true);
  });

  test(tenant + ' 放量预算按核实后十分钟观察，后续待核暂缓归因，确认未发后解除影响', t => {
    const {db, store, ledger, original, plan, view, reserve, send, verify} = fixture(t);
    const observations = createOperationObservations(db);
    const before = {...plan, growthAuthorization: {roomId}};
    const approval = {scope: {roomLeaseId: '300'}, grant: null};
    before.observation = observations.assess(original, before, approval, null, original.asOf);
    assert.equal(before.observation.growth, true);
    reserve('50', before);
    const first = send('50', 1);
    const changed = view(Date.now(), 51000);
    const result = verify(first, readEvidence(changed.accounts[0].detail, plan.identity));
    const receipt = ledger.receipt(first);
    assert.ok(store.settle('50', 1, 'verified', result, null, receipt));
    assert.equal(ticket(store.get('50')).attribution, 'official');
    assert.equal(db.prepare(`SELECT ${chargeAt} AS at FROM td_control_receipt`).get().at, receipt.sentAt);
    const manual = {...operationPlan(changed, {...project, enabled: false}, 'manual', changed.asOf), policyVersion};
    reserve('51', manual);
    send('51', 1);
    const at = result.observedAt + 600000;
    function read() {
      const after = view(at, 51000);
      createOperationObservations(db).attach(after, new Set([accountId]), null, at);
      return after.accounts[0].managedObservations[0];
    }
    const pending = read();
    assert.equal(pending.until, at);
    assert.equal(pending.sentAt, receipt.sentAt);
    assert.equal(pending.interference, true);
    const key = receiptKey(store.get('51'));
    const stopped = {...ledger.cancel({...key, now: Date.now()}), ...key};
    assert.ok(store.settle('51', 1, 'skipped', null, null, stopped));
    const clean = read();
    assert.equal(clean.covered, true);
    assert.equal(clean.interference, false);
    reserve('52', manual);
    const next = send('52', 1);
    const observed = verify(next, {...manual.before, enabled: false});
    assert.ok(store.settle('52', 1, 'verified', observed));
    assert.equal(read().interference, true);
  });
}
