import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {validateEvidence, verifyControl} from '../api/control-evidence.mjs';
import {loadRuntime} from '../api/orgbravo-runtime.mjs';

const runtime = await loadRuntime();
const at = Date.UTC(2026, 11, 16, 4);
const accountId = '9007199254740993001', roomId = '9007199254740993002', awemeId = 'live_room_7';
const projectId = '9007199254740993003';
const unit = {edition: 'marketing', id: '9007199254740993004'};
const standard = {edition: 'standard', id: '9007199254740993005'};
const task = {edition: 'task', id: '9007199254740993006'};
const invalid = {status: 400};

function detail() {
  const ad = {projectId, awemeId, enabled: false, parentEnabled: false, parentDeliveryType: 'NORMAL',
    budgetMode: 'BUDGET_MODE_TOTAL', budgetFen: 40_000, bidField: 'bid', bidFen: 231};
  return {partial: false, materials: [],
    marketing: [{...ad, id: unit.id}, {...ad, id: '9007199254740993007'}],
    standard: [{id: standard.id, projectId: standard.id, awemeId, enabled: true, bidField: 'cpa_bid',
      bidFen: 2000, budgetFen: 90_000, budgetMode: 'BUDGET_MODE_DAY'}],
    tasks: [{id: task.id, projectId: standard.id, enabled: true, status: 'ADJUSTING', reasons: [],
      budgetFen: 30_000, budgetMode: 'BUDGET_MODE_SET', bidFen: 2400, bidField: null, settingType: 'RATIO',
      rate: 20, cpaBidRate: 20, deepBidRate: null, cpaRateOnly: true}]};
}

function operation(data, target, source, step) {
  const account = {accountId, awemes: [{awemeId}], detail: data, detailAt: at, stale: false};
  const room = {roomId, anchorId: '43', accountIds: [accountId], awemeId, status: 'LIVING',
    startedAt: at - 60_000, endedAt: null, observedAt: at};
  const view = {company: 'orgbravo', version: '2.0', asOf: at, accounts: [account], rooms: [room]};
  const plan = runtime.operationPlan(view, {accountId, roomId, ...target}, source, at);
  const {signal, ...command} = runtime.writeInput(plan, plan.layers[step - 1], undefined);
  const evidence = {awemeId: plan.identity.awemeId, before: plan.before, layers: plan.layers, source: plan.source,
    confirmParentId: plan.parentRequired ? plan.before.projectId : null};
  return {runtime, step, command, evidence};
}

test('沿用企业乙原始调控计划，营销双层开启只认该步骤之前的状态和父项目确认', () => {
  const data = detail();
  const first = operation(data, {...unit, enabled: true}, 'manual', 1);
  const next = operation(data, {...unit, enabled: true}, 'manual', 2);
  const plan = validateEvidence(first);
  assert.deepEqual(validateEvidence(next), plan);
  const check = () => runtime.readEvidence(data, plan.identity);
  assert.ok(runtime.matches(plan, 0, check()));
  assert.ok(!runtime.matches(plan, 1, check()));
  data.marketing[0].enabled = true;
  assert.ok(runtime.matches(plan, 1, check()));
  const parentOnly = operation(data, {...unit, enabled: true}, 'manual', 1);
  assert.deepEqual(validateEvidence(parentOnly).layers, ['project']);
  data.marketing[1].enabled = true;
  assert.ok(!runtime.matches(plan, 1, check()));
  const {before} = first.evidence;
  for (const change of [{source: 'managed'}, {confirmParentId: null}, {confirmParentId: standard.id},
    {layers: ['promotion']}, {layers: ['project', 'promotion']}, {before: {...before, parentEnabled: true}},
    {before: {...before, related: [['123', true]]}}, {before: {...before, related: [[unit.id, false]]}}]) {
    assert.throws(() => validateEvidence({...first, evidence: {...first.evidence, ...change}}), invalid);
  }
  assert.throws(() => validateEvidence({...first, step: 2}), invalid);
  assert.throws(() => validateEvidence({...next, step: 1}), invalid);
});

test('启停不得混入其他操作、跨对象或隐式开启关联对象', () => {
  const data = detail();
  for (const target of [standard, task]) {
    const input = operation(data, {...target, enabled: false}, 'managed', 1);
    const plan = validateEvidence(input);
    assert.ok(runtime.matches(plan, 0, runtime.readEvidence(data, plan.identity)));
    for (const change of [{budgetFen: 12000}, {accountId: 1}, {id: '9223372036854775808'},
      {projectId}, {layer: 'promotion'}, {enabled: 'false'}, {enabled: true}, {signal: null}]) {
      assert.throws(() => validateEvidence({...input, command: {...input.command, ...change}}), invalid);
    }
    for (const change of [{source: 'other'}, {source: 'safety'}, {confirmParentId: standard.id},
      {awemeId: ' '}, {before: null}, {extra: true}]) {
      assert.throws(() => validateEvidence({...input, evidence: {...input.evidence, ...change}}), invalid);
    }
    const before = {...input.evidence.before, enabled: false};
    if (target === task) before.parentEnabled = false;
    assert.throws(() => validateEvidence({...input, command: {...input.command, enabled: true},
      evidence: {...input.evidence, before}}), invalid);
  }
});

test('托管调幅要求任务和父项目已开启，人工调幅保留 5% 到 50% 的产品范围', () => {
  const data = detail();
  for (const rate of [5, 35, 50]) validateEvidence(operation(data, {...task, rate}, 'manual', 1));
  const managed = operation(data, {...task, rate: 25}, 'managed', 1);
  const plan = validateEvidence(managed);
  assert.ok(runtime.matches(plan, 0, runtime.readEvidence(data, plan.identity)));
  for (const rate of [4, 14, 20, 21.5, 26, 51]) {
    assert.throws(() => validateEvidence({...managed, command: {...managed.command, rate}}), invalid);
  }
  for (const change of [{enabled: false}, {parentEnabled: false}, {parentBidFen: 2001}, {bidFen: 2399}]) {
    const evidence = {...managed.evidence, before: {...managed.evidence.before, ...change}};
    assert.throws(() => validateEvidence({...managed, evidence}), invalid);
  }
  data.tasks[0].settingType = 'ABSOLUTE';
  assert.throws(() => runtime.readEvidence(data, plan.identity), /百分比/);
});

test('预算和出价沿用原对象模式与精确分值，任务受父项目预算及自身预算约束', () => {
  const data = detail();
  for (const ad of data.marketing) ad.parentEnabled = true;
  data.marketing[0].enabled = true;
  Object.assign(data.tasks[0], {settingType: 'ABSOLUTE', bidField: 'cpa_bid', rate: null,
    cpaBidRate: null, cpaRateOnly: false});
  for (const target of [standard, unit, task]) {
    const row = data[target === task ? 'tasks' : target.edition][0];
    for (const [field, mode] of [['budgetFen', 'budgetMode'], ['bidFen', 'bidField']]) {
      const input = operation(data, {...target, [field]: row[field] + 1}, 'managed', 1);
      const plan = validateEvidence(input);
      assert.ok(runtime.matches(plan, 0, runtime.readEvidence(data, plan.identity)));
      for (const change of [{[field]: 0}, {[field]: row[field]}, {[mode]: 'invalid'}]) {
        assert.throws(() => validateEvidence({...input, command: {...input.command, ...change}}), invalid);
      }
      if (target === task) {
        const above = field === 'bidFen' ? row.budgetFen + 1 : data.standard[0].budgetFen + 1;
        assert.throws(() => validateEvidence({...input, command: {...input.command, [field]: above}}), invalid);
      }
    }
  }
});

test('独立复核遇到取消或缺失交付套接字时，原版读取模块向上报告失败', async () => {
  const input = operation(detail(), {...unit, enabled: true}, 'manual', 1);
  const get = runtime.createOceanTransport({socketPath: '', appId: runtime.orgbravoAppId,
    root: 'http://127.0.0.1:1/open_api/', apiTimeoutMs: 1000, grantTimeoutMs: 1000, maxResponseBytes: 16384});
  await assert.rejects(verifyControl({...input, get, signal: AbortSignal.abort()}), {name: 'AbortError'});
  await assert.rejects(verifyControl({...input, get, signal: AbortSignal.timeout(1000)}), runtime.OceanAccessError);
});
