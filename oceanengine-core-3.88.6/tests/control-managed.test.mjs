import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {cpSync, mkdtempSync, realpathSync, rmSync, symlinkSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {authorizeRequest, createControlService} from '../api/control.mjs';
import {bindEvidence, openTenantLedger} from '../api/control-ledger.mjs';
import {checkGuardAuthorization, checkGuardBudget, verifiedProjectPolicy} from '../api/control-project.mjs';
import {loadRuntime} from '../api/orgbravo-runtime.mjs';

const runtime = await loadRuntime();
const accountId = '9007199254740993123', roomId = '554', awemeId = 'live_380';
const policyVersion = 'a'.repeat(64), approvalDigest = 'b'.repeat(64);
const accounts = [accountId, '555'];
const coldTrial = {accountIds: [accountId], maxBudgetFen: 50_000, maxDurationMinutes: 5};
const policy = {collectionAccountIds: accounts, controlAccountIds: accounts, collectionPaused: false,
  stopLossAccountIds: [accountId], coldTrial, policyVersion, maxBudgetFen: 100_000, maxBidFen: 0,
  actions: ['disable', 'enable', 'budgetFen'], managedLimits: {budgetFen: {maxIncreaseBps: 5000,
    maxValueFen: 100_000, maxIncreaseFen: 10_000, maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 10_000}}};
const manualLimits = {budgetFen: {...policy.managedLimits.budgetFen, maxIncreaseFen: 20_000,
  maxRoomIncreaseFen: 20_000, maxAccountIncreaseFen: 20_000}};
const conflict = {status: 409}, forbidden = {status: 403};
const day = 86_400_000;
const midnight = () => Math.ceil((Date.now() + 28_800_000) / day) * day - 28_800_000;
const before = {projectId: '901', enabled: true, parentEnabled: true, related: [], parentDeliveryType: 'NORMAL',
  budgetFen: 40_000, budgetMode: 'BUDGET_MODE_DAY', bidFen: 1000, bidField: 'bid'};

function adjustment(requestId, projectId, roomId, now) {
  const command = {accountId, projectId, id: '1' + projectId, layer: 'promotion', edition: 'marketing',
    budgetFen: 50_000, budgetMode: before.budgetMode};
  const evidence = {source: 'managed', awemeId, before: {...before, projectId}, layers: ['promotion'],
    confirmParentId: null, roomId};
  return {requestId, step: 1, command, evidence, policyVersion, approvalDigest, deadlineAt: now + 9_000};
}

function increase(source, requestId, projectId, room, at) {
  const row = adjustment(requestId, projectId, room, at);
  row.evidence.source = source;
  row.evidence.managedLimits = source === 'manual' ? manualLimits : policy.managedLimits;
  row.command.budgetFen = before.budgetFen + row.evidence.managedLimits.budgetFen.maxIncreaseFen;
  return row;
}

function guarded(source, edition, at) {
  const enabled = source === 'trial', layer = {standard: 'project', task: 'task', marketing: 'promotion'}[edition];
  const projectId = '911', id = edition === 'standard' ? projectId : '912';
  const command = {accountId, edition, projectId, id, enabled, layer};
  const guard = {grantId: randomUUID(), createdAt: at, expiresAt: at + 120_000, budgetFen: 40_000, limitFen: 50_000, roomId};
  const evidence = {awemeId, source, layers: [layer], confirmParentId: null, guard,
    before: {projectId, parentEnabled: edition === 'standard' ? null : true, enabled: !enabled, related: []}};
  return {requestId: enabled ? '500' : '501', step: 1, command, evidence, policyVersion, approvalDigest, deadlineAt: at + 9_000};
}

const bound = (row, now) => ({...row, command: bindEvidence(row.command, row.evidence), now});
const key = ({requestId, step, approvalDigest}) => ({version: 2, requestId, step, approvalDigest});
const proof = (value, observedAt) => ({source: 'gateway', observedAt, value});

async function setup(t, tenant) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'gw-'));
  const ledgerPath = join(dir, 'ledger'), socketPath = join(dir, 'api'), source = join(dir, 'unused');
  const ledgers = [];
  function open() {
    const ledger = openTenantLedger(tenant, ledgerPath);
    ledgers.push(ledger);
    return ledger;
  }
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(done => server.close(done));
    for (const ledger of ledgers) ledger.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const ledger = open(), file = join(dir, 'policy');
  let authorize = authorizeRequest.bind(null, runtime);
  if (tenant === 'orgbravo') {
    server = createControlService({runtime, appId: runtime.orgbravoAppId, ledger: open(), project: true,
      socketPath: source, policyPath: file});
  } else {
    symlinkSync(new URL('../', import.meta.url), join(dir, 'core'), 'dir');
    cpSync(new URL('../gateway/', import.meta.url), join(dir, 'gateway'), {recursive: true});
    const mod = await import(join(dir, 'gateway/src/orgalpha/read-service.mjs'));
    authorize = mod.authorizeRequest;
    server = mod.createReadService(null, {project: true, socketPath: source, isolatedFile: file, ledgerPath});
  }
  server.listen(socketPath);
  await once(server, 'listening');
  async function post(path, payload, status) {
    const req = request({socketPath, agent: false, method: 'POST', path, signal: AbortSignal.timeout(3_000),
      headers: {'Content-Type': 'application/json'}});
    const reply = once(req, 'response');
    req.end(JSON.stringify(payload));
    const [res] = await reply;
    const result = JSON.parse(await runtime.readBounded(res, 65536));
    assert.equal(res.statusCode, status, path + ' ' + JSON.stringify(result));
    return result.data;
  }
  const load = data => verifiedProjectPolicy(tenant, runtime.isAmountFen, {tenant, ...data});
  const approved = load(policy);
  const check = (scope, body) => authorize(scope, true, 'POST', tenant === 'orgbravo' ? '/control' : '/write', body);
  return {ledger, ledgerPath, open, post, load, approved, check};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 分开核准人工和托管的预算、分户上限及降额，拒绝错用或删除上调证据', async t => {
    const {load, check} = await setup(t, tenant);
    const {managedLimits, ...base} = policy;
    const manual = increase('manual', '71', '901', roomId, Date.now());
    const managed = increase('managed', '72', '902', roomId, Date.now());
    const scoped = {budgetFen: {...manualLimits.budgetFen, maxIncreaseFen: 19_999}};
    const manualAccountLimits = {[accountId]: scoped};
    const divided = load({...policy, manualLimits, manualAccountLimits});
    assert.ok(Object.isFrozen(divided.manualLimits.budgetFen));
    assert.ok(Object.isFrozen(divided.manualAccountLimits[accountId].budgetFen));
    assert.throws(() => check(divided, manual), forbidden);
    const within = {...manual, command: {...manual.command, budgetFen: 59_999}};
    assert.deepEqual(check(divided, within).ids, [accountId]);
    assert.throws(() => check(divided, {...within, evidence: {...within.evidence, managedLimits: scoped}}), forbidden);
    assert.deepEqual(check(divided, managed).ids, [accountId]);
    const tight = {budgetFen: {...managedLimits.budgetFen, maxIncreaseFen: 9_999}};
    const reverse = load({...policy, manualLimits, accountLimits: {[accountId]: tight}});
    assert.throws(() => check(reverse, managed), forbidden);
    assert.deepEqual(check(reverse, manual).ids, [accountId]);
    const onlyManual = load({...base, manualLimits});
    const onlyManaged = load({...policy, manualLimits: {}});
    assert.deepEqual(check(onlyManual, manual).ids, [accountId]);
    assert.deepEqual(check(onlyManaged, managed).ids, [accountId]);
    assert.throws(() => check(onlyManual, managed), forbidden);
    assert.throws(() => check(onlyManaged, manual), forbidden);
    const decrease = {...manual, command: {...manual.command, budgetFen: 30_000},
      evidence: {...manual.evidence, managedLimits: {}}};
    assert.deepEqual(check(onlyManaged, decrease).ids, [accountId]);
    const both = load({...policy, manualLimits});
    for (const row of [manual, managed]) {
      assert.deepEqual(check(both, row).ids, [accountId]);
      for (const name of ['managedLimits', 'roomId', 'source']) {
        const evidence = {...row.evidence};
        delete evidence[name];
        assert.throws(() => check(both, {...row, evidence}));
      }
      for (const patch of [{source: 'other'}, {source: 'trial'}, {manualLimits}, {managedLimits: {}},
        {managedLimits: {budgetFen: {...manualLimits.budgetFen, maxIncreaseFen: 20_001}}}]) {
        assert.throws(() => check(both, {...row, evidence: {...row.evidence, ...patch}}));
      }
    }
    assert.throws(() => check(both, {...manual, evidence: {...manual.evidence, source: 'managed'}}), forbidden);
    assert.throws(() => check(both, {...managed, evidence: {...managed.evidence, source: 'manual'}}), forbidden);
    for (const invalid of [undefined, null, [], {rate: manualLimits.budgetFen}, {budgetFen: null},
      ...[{maxValueFen: 100_001}, {maxIncreaseFen: 0}, {maxIncreaseBps: 10_001}, {maxRoomIncreaseFen: 1.1},
        {maxAccountIncreaseFen: Number.MAX_SAFE_INTEGER}].map(patch => ({budgetFen: {...manualLimits.budgetFen, ...patch}}))]) {
      assert.throws(() => load({...policy, manualLimits: invalid}), {status: 503});
    }
    for (const invalid of [{manualAccountLimits}, {manualLimits: {}, manualAccountLimits},
      {manualLimits, manualAccountLimits: {}}, {manualLimits, manualAccountLimits: {'999': scoped}},
      {manualLimits: managedLimits, manualAccountLimits}, {manualLimits, manualAccountLimits, controlAccountIds: ['555']}]) {
      assert.throws(() => load({...base, ...invalid}), {status: 503});
    }
  });

  test(tenant + ' 名单按来源、广告户和金额类别独立授权，临时选户不得上调或开启', async t => {
    const {load, check, ledger} = await setup(t, tenant);
    const bidFen = {...manualLimits.budgetFen, maxValueFen: 1_500, maxIncreaseFen: 50};
    const manual = {...manualLimits, bidFen}, managed = {...policy.managedLimits, bidFen};
    const project = {...policy, actions: [...policy.actions, 'bidFen', 'rate'], maxBidFen: 1_500,
      manualLimits: manual, managedLimits: managed, fundAccountMode: 'listed'};
    const rules = {...project, manualAccountLimits: {[accountId]: manual}, accountLimits: {'555': policy.managedLimits}};
    const scope = load(rules);
    const {collectionAccountIds, controlAccountIds, coldTrial, stopLossAccountIds, ...dynamic} = project;
    const noFunds = load(dynamic);
    assert.equal(scope.fundAccountMode, 'listed');
    assert.equal(scope.controlAccountIds, undefined);
    assert.equal(noFunds.fundAccountMode, 'listed');
    assert.throws(() => load({...dynamic, manualAccountLimits: rules.manualAccountLimits}), {status: 503});
    assert.throws(() => load({...dynamic, accountLimits: rules.accountLimits}), {status: 503});
    for (const mode of [undefined, null, false, 'all', '']) {
      assert.throws(() => load({...rules, fundAccountMode: mode}), {status: 503});
    }
    assert.throws(() => load({...policy, fundAccountMode: 'listed'}), {status: 503});
    const at = Date.now();
    const opening = guarded('trial', 'standard', at);
    const {id, projectId} = opening.command;
    const detail = {partial: false, standard: [{id, projectId, awemeId, enabled: false, budgetFen: 40_000,
      bidFen: 1_000, bidField: 'cpa_bid', budgetMode: 'BUDGET_MODE_DAY'}], tasks: [], materials: [], marketing: []};
    const original = runtime.readEvidence(detail, {...opening.command, awemeId, confirmAmounts: true});
    const enable = {...opening, evidence: {awemeId, source: 'manual', before: original, layers: ['project'], confirmParentId: null}};
    const rate = {...increase('manual', '90', '910', roomId, at),
      command: {accountId, projectId: '910', edition: 'task', id: '911', layer: 'task', rate: 25},
      evidence: {awemeId, source: 'manual', roomId, managedLimits: manual, layers: ['task'], confirmParentId: null,
        before: {projectId: '910', enabled: true, parentEnabled: true, related: [], rate: 20, bidFen: 1_200,
          parentBidFen: 1_000, parentBidField: 'cpa_bid', budgetFen: 40_000, budgetMode: 'BUDGET_MODE_SET',
          parentBudgetFen: 100_000, parentBudgetMode: 'BUDGET_MODE_DAY'}}};
    const budget = increase('manual', '91', '912', roomId, at);
    budget.evidence.managedLimits = manual;
    for (const row of [enable, rate, budget]) {
      assert.deepEqual(check(scope, row).ids, [accountId]);
      assert.throws(() => check(load(project), row), forbidden);
      assert.throws(() => check(noFunds, row), forbidden);
      const other = {...row, command: {...row.command, accountId: '999'}};
      assert.throws(() => check(scope, other), forbidden);
      assert.throws(() => ledger.reserve(bound(other, at), scope), forbidden);
      const ai = {...row, command: {...row.command, ...(row === budget && {budgetFen: 50_000})},
        evidence: {...row.evidence, source: 'managed', ...(row !== enable && {managedLimits: managed})}};
      assert.throws(() => check(scope, ai), forbidden);
      ai.command = {...ai.command, accountId: '555'};
      if (row === budget) assert.deepEqual(check(scope, ai).ids, ['555']);
      else assert.throws(() => check(scope, ai), forbidden);
    }
    const down = adjustment('92', '913', roomId, at);
    down.command = {...down.command, accountId: '999', budgetFen: 30_000};
    for (const source of ['manual', 'managed']) {
      assert.deepEqual(check(scope, {...down, evidence: {...down.evidence, source}}).ids, ['999']);
      assert.deepEqual(check(noFunds, {...down, evidence: {...down.evidence, source}}).ids, ['999']);
    }
  });

  test(tenant + ' 开启溢价任务复算父项目基价并核对单一出价方式，冲突证据不能预占或签发', async t => {
    const {load, check, ledger} = await setup(t, tenant);
    const bidFen = {...manualLimits.budgetFen, maxValueFen: 2_500};
    const limits = {...manualLimits, bidFen};
    const scope = load({...policy, actions: [...policy.actions, 'bidFen'], maxBidFen: 2_500,
      manualLimits: limits, managedLimits: limits, fundAccountMode: 'listed',
      manualAccountLimits: {[accountId]: limits}, accountLimits: {[accountId]: limits}});
    const at = Date.now(), {command, ...opening} = guarded('trial', 'task', at);
    const {id, projectId} = command;
    const parent = {id: projectId, projectId, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
      budgetFen: 90_000, bidField: 'cpa_bid', bidFen: 2_000};
    const task = {id, projectId, enabled: false, status: 'UNADJUSTED', reasons: ['DISABLE'],
      budgetMode: 'BUDGET_MODE_SET', budgetFen: 30_000, bidFen: 2_400, settingType: 'RATIO', bidField: null,
      rate: 20, cpaBidRate: 20, deepBidRate: null, cpaRateOnly: true};
    const fixed = {...task, settingType: 'ABSOLUTE', bidField: 'cpa_bid', rate: null, cpaBidRate: null, cpaRateOnly: false};
    function request(source, row) {
      const detail = {partial: false, standard: [parent], tasks: [row], materials: [], marketing: []};
      const before = runtime.readEvidence(detail, {...command, awemeId, confirmAmounts: true});
      return {...opening, command, evidence: {awemeId, source, before, layers: ['task'], confirmParentId: null}};
    }
    for (const source of ['manual', 'managed']) {
      for (const row of [task, fixed]) assert.deepEqual(check(scope, request(source, row)).ids, [accountId]);
      for (const row of [{...task, bidFen: 2_399}, {...task, rate: 19}, {...task, deepBidRate: 10},
        {...task, cpaRateOnly: false}, {...task, settingType: null}, {...fixed, cpaBidRate: 20}]) {
        const input = request(source, row);
        assert.throws(() => check(scope, input), forbidden);
        assert.throws(() => ledger.reserve(bound(input, at), scope), forbidden);
        assert.equal(ledger.lookup(input), null);
      }
    }
  });

  test(tenant + ' 分开累计同场、同户上调，保留跨来源冲突锁及发送前的策略、原始证据和撤权检查', async t => {
    const {load, ledger, open, post} = await setup(t, tenant);
    const split = load({...policy, manualLimits});
    const at = Date.now();
    const item = (source, requestId, projectId, room) => bound(increase(source, requestId, projectId, room, at), at);
    const first = item('manual', '81', '901', roomId);
    const second = item('managed', '82', '902', roomId);
    assert.ok(ledger.reserve(first, split).fresh);
    assert.throws(() => ledger.reserve(item('managed', '82', '901', roomId), split), conflict);
    assert.ok(ledger.reserve(second, split).fresh);
    const changed = bound({...first, evidence: {...first.evidence, source: 'managed'}}, at);
    assert.throws(() => ledger.markSending(changed, split), conflict);
    assert.throws(() => ledger.reserve(changed, split), conflict);
    for (const row of [first, second]) {
      for (const field of ['approvalDigest', 'deadlineAt', 'policyVersion', 'evidence']) {
        const incomplete = {...row};
        delete incomplete[field];
        assert.throws(() => ledger.markSending(incomplete, split), conflict);
      }
      assert.equal(ledger.details(row).phase, 'reserved');
    }
    assert.throws(() => ledger.markSending(first, load({...policy, manualLimits, policyVersion: 'c'.repeat(64)})), forbidden);
    assert.throws(() => ledger.markSending(first, load({...policy, manualLimits: {}})), forbidden);
    assert.throws(() => ledger.markSending(first, load({...policy, manualLimits, collectionPaused: true})), forbidden);
    assert.equal(ledger.details(first).sentAt, null);
    assert.throws(() => ledger.reserve(bound({...first, requestId: '83', command: {...first.command,
      projectId: '903'}, evidence: {...first.evidence, source: 'unknown'}}, at), split), forbidden);
    const next = item('manual', '83', '903', roomId);
    assert.throws(() => ledger.reserve(next, split), forbidden);
    assert.equal((await post('/cancel', key(first), 200)).state, 'cancelled');
    assert.ok(ledger.reserve(next, split).fresh);
    for (const record of [next, second]) {
      assert.equal(ledger.markSending({...record, now: Date.now()}, split).phase, 'sending');
      ledger.settle({...record, state: 'uncertain', now: Date.now(), receipt: {unconfirmed: true}});
    }
    ledger.close();
    const restarted = open();
    for (const [source, record] of [['manual', next], ['managed', second]]) {
      assert.deepEqual(restarted.details(record).evidence, record.evidence);
      const sameAccount = item(source, '84', '904', '556');
      const sameRoom = item(source, '85', '905', roomId);
      sameRoom.command.accountId = '555';
      assert.throws(() => restarted.reserve(sameAccount, split), forbidden);
      assert.throws(() => restarted.reserve(sameRoom, split), forbidden);
    }
  });

  test(tenant + ' 按原审批封存缺失步骤，已取得许可后只有本次发送方能证明未发送', async t => {
    const {ledger, open, post, approved} = await setup(t, tenant);
    const other = open(), at = Date.now();
    const first = bound(adjustment('1', '901', roomId, at), at);
    const identity = key(first);
    assert.deepEqual(await post('/receipt', identity, 200), {...identity, state: 'missing', createdAt: null,
      updatedAt: null, sentAt: null, rejectionConfirmed: false});
    await post('/cancel', {...identity, notSent: true}, 400);
    await post('/cancel', {...identity, approvalDigest: undefined}, 400);
    const stopped = await post('/cancel', identity, 200);
    assert.equal(stopped.state, 'cancelled');
    assert.equal(stopped.sentAt, null);
    assert.deepEqual(await post('/cancel', identity, 200), stopped);
    assert.equal(ledger.reserve(first, approved).fresh, false);
    assert.equal((await post('/receipt', {...identity, step: 2}, 200)).state, 'missing');
    await post('/receipt', {...identity, approvalDigest: 'c'.repeat(64)}, 409);
    const second = {...first, requestId: '2'};
    assert.ok(ledger.reserve(second, approved).fresh);
    const sent = ledger.markSending({...second, now: Date.now()}, approved);
    const pending = await post('/cancel', key(second), 200);
    assert.equal(pending.sentAt, sent.sentAt);
    assert.equal(pending.state, 'pending');
    const stop = {...second, state: 'rejected', now: Date.now(), receipt: {notSent: true}};
    assert.throws(() => other.settle(stop), conflict);
    assert.throws(() => ledger.settle({...stop, approvalDigest: 'c'.repeat(64)}), conflict);
    assert.equal(ledger.settle(stop).state, 'cancelled');
    assert.equal(ledger.settle(stop).state, 'cancelled');
    const cancelled = await post('/receipt', key(second), 200);
    assert.equal(cancelled.sentAt, null);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.rejectionConfirmed, false);
    assert.deepEqual(await post('/receipt', {requestId: '2', step: 1, approvalDigest}, 200),
      {state: 'cancelled', createdAt: cancelled.createdAt, updatedAt: cancelled.updatedAt});
    assert.throws(() => other.settle({...stop, state: 'accepted', receipt: {ok: true}}), conflict);
    assert.ok(other.reserve({...second, requestId: '3'}, approved).fresh);
  });

  test(tenant + ' 仅逐对象的明确拒绝返还额度，其余拒绝保留冲突锁并允许迟到的独立核查', async t => {
    const {ledger, approved, post, open} = await setup(t, tenant);
    const at = Date.now(), row = adjustment('11', '901', roomId, at), first = bound(row, at);
    const objectId = row.command.id;
    const rejection = tenant === 'orgbravo' ? {officialRequestId: 'official-1', objectId, code: 0, ok: false} :
      {requestId: 'official-1', objectId, code: 0, accepted: false, responseHash: 'd'.repeat(64)};
    ledger.reserve(first, approved);
    ledger.markSending({...first, now: Date.now()}, approved);
    ledger.settle({...first, state: 'rejected', now: Date.now(), receipt: rejection});
    const rejected = await post('/cancel', key(first), 200);
    assert.equal(rejected.rejectionConfirmed, true);
    assert.equal(rejected.state, 'rejected');
    assert.ok(rejected.sentAt >= at);
    assert.throws(() => ledger.settle({...first, state: 'rejected', now: Date.now(), receipt: {notSent: true}}), conflict);
    const second = {...first, requestId: '12'};
    assert.ok(ledger.reserve(second, approved).fresh);
    const {sentAt} = ledger.markSending({...second, now: Date.now()}, approved);
    ledger.settle({...second, now: Date.now(), state: 'rejected', receipt: {...rejection, objectId: '1999'}});
    const uncertain = await post('/receipt', key(second), 200);
    assert.equal(uncertain.state, 'uncertain');
    assert.deepEqual(await post('/cancel', key(second), 200), uncertain);
    assert.equal((await post('/receipt', {requestId: '12', step: 1, approvalDigest}, 200)).state, 'rejected');
    assert.equal(uncertain.rejectionConfirmed, false);
    assert.equal(uncertain.sentAt, sentAt);
    ledger.close();
    const restarted = open();
    assert.deepEqual(restarted.listPending().map(item => item.requestId), ['12']);
    assert.throws(() => restarted.reserve({...second, requestId: '13'}, approved), conflict);
    assert.throws(() => restarted.reserve(bound(adjustment('14', '902', '555', at), at), approved), forbidden);
    const observedAt = Date.now(), value = {...before, budgetFen: 50_000};
    restarted.settle({...second, state: 'verified', now: observedAt, receipt: proof(value, observedAt)});
    const query = {...key(second), command: row.command, evidence: row.evidence, observed: {observedAt, value}};
    await post('/verify', {...query, approvalDigest: 'c'.repeat(64)}, 409);
    await post('/verify', {...query, observed: {observedAt: sentAt - 1, value}}, 409);
    await post('/verify', {...query, observed: {observedAt: Date.now() + day, value}}, 409);
    const verified = await post('/verify', query, 200);
    assert.deepEqual(verified, await post('/receipt', key(second), 200));
    assert.equal(verified.state, 'verified');
    assert.equal(verified.sentAt, sentAt);
    assert.throws(() => restarted.reserve({...second, requestId: '15'}, approved), forbidden);
    assert.equal(restarted.listPending().length, 0);
  });

  test(tenant + ' 跨日预占、待核与已核实按实际发送日和同场累计', async t => {
    const {ledger, approved, open} = await setup(t, tenant);
    const start = midnight() + day, at = start - 4_000;
    const first = bound(adjustment('21', '901', roomId, at), at);
    ledger.reserve(first, approved);
    const next = (room, now) => bound(adjustment('22', '902', room, now), now);
    assert.throws(() => ledger.reserve(next('555', start), approved), forbidden);
    const {sentAt} = ledger.markSending({...first, now: start + 1}, approved);
    assert.equal(sentAt, start + 1);
    ledger.settle({...first, state: 'uncertain', now: start + 2, receipt: {unconfirmed: true}});
    ledger.close();
    const restarted = open(), later = start + day;
    assert.throws(() => restarted.reserve(next('555', later), approved), forbidden);
    assert.equal(restarted.cancel({...key(first), now: later}).state, 'uncertain');
    assert.throws(() => restarted.settle({...first, now: later, state: 'rejected', receipt: {notSent: true}}), conflict);
    restarted.settle({...first, now: later, state: 'verified', receipt: proof({...before, budgetFen: 50_000}, later)});
    assert.throws(() => restarted.reserve(next(roomId, later), approved), forbidden);
    assert.ok(restarted.reserve(next('555', later), approved).fresh);
    assert.equal(restarted.receipt(first).sentAt, sentAt);
  });

  test(tenant + ' 旧网关明确未发的拒绝证据可恢复，缺少签发依据的拒绝仍须待核', async t => {
    const {ledger, ledgerPath, approved, open} = await setup(t, tenant);
    const now = Date.now(), row = bound(adjustment('31', '901', roomId, now), now);
    ledger.reserve(row, approved);
    ledger.markSending({...row, now: Date.now()}, approved);
    ledger.close();
    const db = new DatabaseSync(ledgerPath);
    try {
      db.exec(`UPDATE control_receipt SET state='rejected';
        UPDATE control_receipt_detail SET phase='sent',holder=NULL,submission='{"notSent":true,"reason":"deadline"}';`);
    } finally { db.close(); }
    const restarted = open();
    assert.equal(restarted.receipt(row).state, 'cancelled');
    assert.equal(restarted.receipt(row).sentAt, null);
    const next = {...row, requestId: '32'};
    assert.ok(restarted.reserve(next, approved).fresh);
    restarted.markSending({...next, now: Date.now()}, approved);
    restarted.settle({...next, state: 'rejected', now: Date.now(), receipt: {notSent: true, reason: 'unknown'}});
    assert.equal(open().receipt(next).rejectionConfirmed, false);
    assert.throws(() => open().reserve({...row, requestId: '33'}, approved), conflict);
  });

  test(tenant + ' 独立暂停与试投只接受原策略内的户、单一方向和有限授权', async t => {
    const {check, approved, load} = await setup(t, tenant);
    const {stopLossAccountIds, coldTrial: trial, ...old} = policy;
    const {collectionAccountIds, controlAccountIds, ...withoutAccounts} = old;
    assert.throws(() => load({...withoutAccounts, stopLossAccountIds}));
    assert.throws(() => load({...old, coldTrial: trial}));
    for (const change of [{actions: ['disable', 'budgetFen']}, {actions: ['enable', 'budgetFen']},
      {controlAccountIds: ['555']}, {stopLossAccountIds: [accountId, accountId]}, {collectionAccountIds: ['555']}]) {
      assert.throws(() => load({...policy, ...change}));
    }
    for (const change of [{maxDurationMinutes: 1}, {maxDurationMinutes: 121}, {maxBudgetFen: 0},
      {maxBudgetFen: 100_001}, {accountIds: ['555']}, {accountIds: []}, {unknown: true}]) {
      assert.throws(() => load({...policy, coldTrial: {...trial, ...change}}));
    }
    const at = Date.now();
    for (const source of ['trial', 'safety']) for (const edition of ['standard', 'marketing', 'task']) {
      const row = guarded(source, edition, at);
      const {command, evidence} = row, {guard, before} = evidence;
      const issue = body => check(approved, body);
      if (source === 'trial' && midnight() <= guard.expiresAt) {
        assert.throws(() => issue(row));
      } else {
        assert.deepEqual(issue(row).ids, [accountId]);
      }
      assert.throws(() => check(load(old), row));
      for (const change of [{step: 2}, {policyVersion: 'd'.repeat(64)}, {command: {...command, accountId: '555'}},
        {command: {...command, enabled: !command.enabled}}, {command: {...command, budgetFen: guard.budgetFen}},
        {deadlineAt: guard.expiresAt + 1}, {command: {...command, layer: 'unknown'}}]) {
        assert.throws(() => issue({...row, ...change}));
      }
      for (const change of [{source: 'manual'}, {source: 'managed'}, {layers: ['promotion', 'project']}, {roomId},
        {managedLimits: policy.managedLimits}, {guard: undefined}, {before: {...before, parentEnabled: false}},
        {before: {...before, enabled: command.enabled}}, {confirmParentId: command.projectId}]) {
        assert.throws(() => issue({...row, evidence: {...evidence, ...change}}));
      }
      for (const change of [{grantId: '123'}, {grantId: '00000000-0000-0000-0000-000000000000'}, {roomId: 1},
        {limitFen: 0}, {budgetFen: 0}, {extra: true}, {createdAt: at + 60_000},
        {expiresAt: at + 121 * 60_000}, {expiresAt: at}]) {
        assert.throws(() => issue({...row, evidence: {...evidence, guard: {...guard, ...change}}}));
      }
      if (source === 'trial') {
        for (const change of [{limitFen: 39_999}, {limitFen: 50_001}, {expiresAt: at + 6 * 60_000}]) {
          assert.throws(() => issue({...row, evidence: {...evidence, guard: {...guard, ...change}}}));
        }
        if (edition === 'standard') assert.throws(() => issue({...row, evidence: {...evidence,
          before: {...before, related: [['701', true]]}}}));
      } else {
        assert.deepEqual(issue({...row, evidence: {...evidence, guard: {...guard, limitFen: 10_000}}}).ids, [accountId]);
      }
    }
  });

  test(tenant + ' 托管启停与独立暂停缺少有效拒绝证明时仍可按原摘要补查', async t => {
    const {ledger, approved, post} = await setup(t, tenant);
    for (const [index, source] of ['managed', 'safety'].entries()) {
      const at = Date.now();
      const row = guarded('safety', 'standard', at);
      row.requestId = String(600 + index);
      row.evidence.source = source;
      if (source === 'managed') delete row.evidence.guard;
      const input = bound(row, at);
      ledger.reserve(input, approved);
      ledger.markSending({...input, now: Date.now()}, approved);
      ledger.settle({...input, state: 'rejected', now: Date.now(), receipt: {state: 'rejected'}});
      assert.equal((await post('/cancel', key(row), 200)).state, 'uncertain');
      assert.equal(ledger.hasPendingRead(accountId, Date.now()), true);
      assert.throws(() => ledger.reserve({...input, requestId: '701'}, approved), conflict);
      const observedAt = Date.now(), value = {...row.evidence.before, enabled: false};
      const query = {...key(row), command: row.command, evidence: row.evidence, observed: {observedAt, value}};
      await post('/verify', query, 409);
      assert.equal((await post('/receipt', key(row), 200)).state, 'uncertain');
      ledger.settle({...input, state: 'verified', now: observedAt, receipt: proof(value, observedAt)});
      assert.equal((await post('/verify', query, 200)).state, 'verified');
      assert.equal(ledger.hasPendingRead(accountId, Date.now()), false);
    }
  });

  test(tenant + ' 同一试投授权仅能对已核实的原对象暂停一次，预算或父项目变化阻断写入和补查', async t => {
    const {ledger, approved, open} = await setup(t, tenant);
    const at = midnight() + 3600_000, trial = guarded('trial', 'task', at);
    const {guard} = trial.evidence;
    checkGuardAuthorization(approved, {...trial, deadlineAt: guard.expiresAt - 75_000}, at);
    assert.throws(() => checkGuardAuthorization(approved, {...trial, deadlineAt: guard.expiresAt - 74_999}, at), forbidden);
    assert.throws(() => checkGuardAuthorization(approved, guarded('trial', 'task', at - 3660_000), at - 3660_000), forbidden);
    const task = {id: trial.command.id, budgetFen: guard.budgetFen, budgetMode: 'BUDGET_MODE_SET'};
    const parent = {id: trial.command.projectId, budgetFen: 100_000, budgetMode: 'BUDGET_MODE_DAY', enabled: true};
    const verify = (ad, project) => checkGuardBudget({identity: trial.command, guard}, {tasks: [ad], standard: [project]});
    verify(task, parent);
    for (const change of [{budgetFen: 0}, {budgetMode: 'BUDGET_MODE_INFINITE'}, {budgetFen: guard.budgetFen + 1}]) {
      assert.throws(() => verify({...task, ...change}, parent), conflict);
    }
    for (const change of [{enabled: false}, {budgetMode: 'BUDGET_MODE_INFINITE'}, {budgetFen: null}]) {
      assert.throws(() => verify(task, {...parent, ...change}), conflict);
    }
    const opening = bound(trial, at);
    const pause = guarded('safety', 'task', at);
    pause.evidence.guard = guard;
    const stop = bound(pause, at + 10);
    assert.ok(ledger.reserve(opening, approved).fresh);
    ledger.markSending({...opening, now: at + 1}, approved);
    assert.throws(() => ledger.reserve(stop, approved), conflict);
    ledger.settle({...opening, state: 'verified', now: at + 2, receipt: proof(pause.evidence.before, at + 2)});
    const restarted = open();
    assert.throws(() => restarted.reserve({...opening, requestId: '502'}, approved), conflict);
    assert.throws(() => restarted.reserve(bound({...pause, command: {...pause.command, id: '913'}}, at + 10), approved), conflict);
    assert.throws(() => restarted.reserve(bound({...pause, evidence: {...pause.evidence,
      guard: {...guard, roomId: '999'}}}, at + 10), approved), conflict);
    assert.ok(restarted.reserve(stop, approved).fresh);
    restarted.markSending({...stop, now: at + 11}, approved);
    restarted.settle({...stop, state: 'verified', now: at + 12, receipt: proof(trial.evidence.before, at + 12)});
    assert.equal(restarted.reserve(stop, approved).fresh, false);
    assert.throws(() => ledger.reserve({...stop, requestId: '503'}, approved), conflict);
  });
}
