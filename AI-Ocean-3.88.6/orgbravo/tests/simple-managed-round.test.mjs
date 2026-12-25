import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';
import test from 'node:test';
import {createAnchorAI} from '../src/simple/anchor-ai.mjs';
import {createAutonomousSwitch} from '../src/simple/autonomous-switch.mjs';
import {createManagedLearning} from '../src/simple/managed-learning.mjs';

const start = Date.parse('2026-12-08T12:00:00+08:00');
const scope = {anchorId: 'anchor-01', company: 'orgbravo', accountId: '00000012345678901234'};
const account = {company: scope.company, accountId: scope.accountId};
const adId = '00000009876543210123';
const unitId = '00000009876543210124';
const templateId = 'closed-template';
const pause = {edition: 'standard', action: 'pause', adId, reason: '复核项目投放节奏'};
const create = {edition: 'marketing', action: 'create_closed', templateId, templateRevision: 1, reason: '按已核实模板准备广告'};
const hold = {summary: '维持现状，等待整场订单更新', decisions: []};
const forecast = {horizonMinutes: 10, hold: {spendFen: [200, 600], orders: [0, 2]},
  proposed: {spendFen: [100, 400], orders: [0, 1]}, reviewWhen: '十分钟后核对整场实单'};
const reference = ({id, version}) => ({id, version});

function fixture(t, hooks = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'managed-round-'));
  let now = start, tick, response = hold, model = 'offline-fixture';
  const learning = createManagedLearning({directory, clock: () => now});
  const events = [], inputs = [], receipts = [];
  const view = {id: scope.anchorId, accounts: [account], activeSession: {id: 'show-a', startedAt: start - 60_000},
    managedPolicy: {strategy: 'autonomous', ...account, targetCostFen: 500, targetOrderCount: 8}};
  function evidence(spendFen, orders) {
    const {startedAt: from} = view.activeSession;
    const prior = (view.managedOrderWindows ?? []).filter(window => window.from === from && window.to < now);
    const window = {from, to: now, asOf: now, count: orders, status: 'ready', partial: false};
    view.managedSpend = {from, asOf: now, basis: 'oceanengine-api-ledger-observation-v1', complete: true,
      accounts: [{...account, spendFen}]};
    view.managedOrderWindows = [...prior.map(w => ({...w, asOf: now})), window];
    view.metrics = {sessionSpendFen: spendFen, partial: false, sessionPartial: false};
    view.businessOrders = {count: orders, partial: false, status: 'ready', asOf: now};
  }
  evidence(300, 1);
  const tracked = {...learning};
  for (const name of ['context', 'observe', 'valid', 'record', 'outcome']) {
    tracked[name] = (where, value) => {
      assert.deepEqual(where, scope);
      events.push({name, value: structuredClone(value)});
      const original = () => learning[name](where, value);
      return hooks[name] ? hooks[name](where, value, original) : original();
    };
  }
  async function dispatch(kind, request) {
    const key = kind === 'run' ? request.decisionKey : 'auto-create-' + hash('sha256', JSON.stringify([
      request.anchorId, request.sessionId, request.company, request.accountId, request.edition,
      request.templateId, request.templateRevision, request.evidenceKey,
    ]));
    const prepared = learning.list(scope).cases.find(row => row.actions.some(action => action.key === key));
    receipts.push({kind, key, decisionId: prepared?.id, allowed: await request.checkAllowed()});
    events.push({name: kind, key});
    return hooks[kind] ? hooks[kind](request, learning) : {status: 'verified', ...(kind === 'create' && {requestId: key})};
  }
  const engine = createAnchorAI({id: scope.anchorId, directory, learning: tracked, clock: () => now,
    schedule(callback) { tick = callback; return callback; }, unschedule() { tick = null; },
    getContext: () => view, getModel: () => model, checkAccess: () => true,
    control: {release() {}, close() {}}, autonomous: {
      list: ({edition}) => ({ads: edition === 'standard' ? [{id: adId, enabled: true}] :
        [{id: unitId, projectId: adId, enabled: false}], complete: true, readAt: now}),
      catalog: hooks.catalog ?? (({edition}) => ({templates: edition === 'marketing' ? [{id: templateId, revision: 1, budgetFen: 600, bidFen: 25}] : [],
        capabilities: {canCreate: edition === 'marketing'}})),
      reconcile: hooks.reconcile, run: request => dispatch('run', request), create: request => dispatch('create', request),
    }, ai: {analyze({input}) {
      const parsed = JSON.parse(input);
      events.push({name: 'analyze'});
      inputs.push(parsed);
      return typeof response === 'function' ? response(parsed, learning) : response;
    }}});
  t.after(async () => {
    try { await engine.close(); } finally { learning.close(); rmSync(directory, {recursive: true, force: true}); }
  });
  async function idle() {
    for (let i = 0; i < 50 && engine.state().running; i++) await nextTurn();
    const state = engine.state();
    assert.equal(state.running, false, '隔离夹具应已完成本轮');
    return state;
  }
  return {directory, engine, learning, events, inputs, receipts, view,
    async begin(answer = hold) { response = answer; await engine.setMode({mode: 'managed'}); return idle(); },
    async next(answer, totals) {
      response = answer; now += 120_000;
      if (totals) evidence(totals.spendFen, totals.orders);
      tick(); return idle();
    },
    async reauthorize(answer, totals) {
      await engine.setMode({mode: 'off'});
      now += 120_000;
      evidence(totals.spendFen, totals.orders);
      return this.begin(answer);
    },
    async newSession(id, answer, settings = {}) {
      await engine.setMode({mode: 'off'});
      now += 600_000;
      if (settings.model) model = settings.model;
      if (settings.policy) Object.assign(view.managedPolicy, settings.policy);
      view.activeSession = {id, startedAt: now - 60_000};
      evidence(200, 0);
      return this.begin(answer);
    },
  };
}

const card = (learning, text, where = scope) => learning.save(where, {baseVersion: 0, text, active: true});

test('本场保持也登记，观察推进后下场可见整场案例，决策只记模型声明采纳的版本', async t => {
  const f = fixture(t);
  const a = await f.begin({summary: '观察本场项目暂停后的整场实单', decisions: [pause], forecast});
  assert.equal(a.error, null);
  assert.deepEqual(f.inputs[0].learning.cards, []);
  assert.deepEqual(f.inputs[0].learning.cases, []);
  assert.deepEqual(f.receipts.map(r => r.decisionId), [a.lastAnalysis.decisionId]);
  const observed = await f.next(hold, {spendFen: 700, orders: 3});
  assert.equal(observed.error, null);
  const history = f.learning.list(scope).cases;
  const original = history.find(row => row.id === a.lastAnalysis.decisionId);
  assert.deepEqual(original.forecast, forecast);
  assert.deepEqual(a.lastAnalysis.forecast, forecast);
  assert.equal(original.actions[0].key, f.receipts[0].key);
  assert.partialDeepStrictEqual(original.review, {status: 'observed', deltaSpendFen: 400, deltaOrders: 2});
  const held = history.find(row => row.id === observed.lastAnalysis.decisionId);
  assert.deepEqual(held.actions, []);
  assert.deepEqual(held.references, []);
  assert.ok(f.events.findIndex(e => e.name === 'observe') < f.events.findIndex(e => e.name === 'context'));
  assert.deepEqual(f.inputs[1].learning.cases, []);

  const used = f.learning.list(scope).cards.find(row => row.sourceCaseId === original.id);
  assert.ok(used);
  assert.equal(used.sourceSessionId, 'show-a');
  const offered = card(f.learning, '核对其他户是否同时投放');
  const foreign = card(f.learning, '其他企业的经验', {...scope, company: 'orgalpha'});
  const b = await f.newSession('show-b', {...hold, usedExperiences: [reference(used)]});
  assert.equal(b.error, null);
  const sent = f.inputs.at(-1).learning;
  assert.ok(sent.cases.some(row => row.id === original.id && row.sessionId === 'show-a'));
  assert.ok(sent.cards.some(row => row.id === used.id && row.version === used.version));
  assert.ok(sent.cards.some(row => row.id === offered.id));
  assert.ok(sent.cards.every(row => row.id !== foreign.id));
  assert.deepEqual(b.lastInput.learning, sent);
  assert.deepEqual(b.lastAnalysis.usedExperiences, [reference(used)]);
  assert.deepEqual(f.learning.list(scope).cases.find(row => row.id === b.lastAnalysis.decisionId).references.map(reference), [reference(used)]);
  const revised = f.learning.save(scope, {id: used.id, baseVersion: used.version, text: '补充活动期干扰条件', active: true});
  const c = await f.newSession('show-c', {...hold, usedExperiences: [reference(revised)]},
    {model: 'offline-next', policy: {targetCostFen: 450, targetOrderCount: 12}});
  assert.equal(c.error, null);
  assert.deepEqual(f.inputs.at(-1).learning.cards.filter(row => row.id === used.id).map(reference), [reference(revised)]);
  const cases = f.learning.list(scope).cases;
  const {references: oldRefs, decisionContext} = cases.find(row => row.id === b.lastAnalysis.decisionId);
  assert.partialDeepStrictEqual(decisionContext, {targetCostFen: 500, targetOrderCount: 8, model: 'offline-fixture'});
  assert.ok(decisionContext.promptVersion);
  assert.deepEqual(decisionContext.offeredReferences, sent.cards.map(reference));
  assert.deepEqual(decisionContext.offeredCases, sent.cases.map(({id, sessionId}) => ({id, sessionId})));
  assert.deepEqual(cases.find(row => row.id === c.lastAnalysis.decisionId).references.map(reference), [reference(revised)]);
  assert.deepEqual(oldRefs.map(reference), [reference(used)]);
  assert.equal(oldRefs[0].text, used.text);
});

test('开关、关闭建单先登记完整计划，回执按原账本键逐笔追加', async t => {
  const f = fixture(t);
  const state = await f.begin({summary: '分别处理两版', decisions: [pause, create]});
  assert.equal(state.error, null);
  const {decisionId, actions} = state.lastAnalysis;
  assert.deepEqual(f.receipts.map(({kind, allowed, decisionId: saved}) => [kind, allowed, saved]),
    [['run', true, decisionId], ['create', true, decisionId]]);
  const [saved] = f.events.filter(e => e.name === 'record');
  assert.deepEqual(saved.value.actions.map(a => a.key), f.receipts.map(r => r.key));
  assert.deepEqual(actions.map(a => a.key), f.receipts.map(r => r.key));
  const sequence = f.events.filter(e => ['record','run','create','outcome'].includes(e.name));
  const verified = key => sequence.findIndex(e => e.name === 'outcome' && e.value.key === key && e.value.status === 'verified');
  assert.equal(sequence[0].name, 'record');
  assert.ok(verified(actions[0].key) > sequence.findIndex(e => e.name === 'run'));
  assert.ok(verified(actions[0].key) < sequence.findIndex(e => e.name === 'create'));
  assert.ok(verified(actions[1].key) > sequence.findIndex(e => e.name === 'create'));
  assert.equal(sequence[verified(actions[1].key)].value.requestId, f.receipts[1].key);
});

test('经验在第一笔平台回读后撤回时，下一笔留有跳过回执', async t => {
  let used;
  const f = fixture(t, {run(_request, learning) {
    learning.save(scope, {id: used.id, baseVersion: used.version, text: used.text, active: false});
    return {status: 'verified'};
  }});
  used = card(f.learning, '先检查同场订单覆盖');
  const state = await f.begin({summary: '复核两项操作', decisions: [pause, create], usedExperiences: [reference(used)]});
  assert.equal(state.error, null);
  assert.deepEqual(f.receipts.map(row => row.kind), ['run']);
  assert.deepEqual(state.lastAnalysis.actions.map(row => row.status), ['verified','skipped']);
  assert.ok(f.events.some(e => e.name === 'outcome' && e.value.id === state.lastAnalysis.decisionId &&
    e.value.key === state.lastAnalysis.actions[1].key && e.value.status === 'skipped'));
});

test('标准版单元已开启但父项目未获许可，保留原回执的状态和说明', async t => {
  const note = '单元已开启，父项目未取得许可；该广告仍未投放。';
  const f = fixture(t, {run() { return {status: 'skipped', note}; }});
  const answer = {summary: '检查标准版单元', decisions: [{edition: 'marketing', action: 'enable', adId: unitId, reason: '复核单元'}]};
  const state = await f.begin(answer);
  assert.equal(state.error, null);
  const [detail] = state.lastAnalysis.actions;
  assert.equal(detail.status, 'skipped');
  assert.equal(detail.note, note);
  const outcome = f.events.find(e => e.name === 'outcome' && e.value.key === detail.key && e.value.status === 'skipped');
  assert.equal(outcome.value.status, 'skipped');
  assert.equal(outcome.value.note, note);
  const [saved] = f.learning.list(scope).cases;
  assert.ok(JSON.stringify(saved.actions[0]).includes(note), '学习决定须能还原跳过前已经发生的单元开启');
});

test('建单适配器核实的是另一原请求，回执只记在该原键，本轮新意图未创建', async t => {
  const originalId = 'older-decision';
  const originalKey = 'auto-create-' + hash('sha256', 'older-evidence-fixture');
  const f = fixture(t, {create(request, learning) {
    // A concurrent local reader imports the older pending intent after this round's preflight.
    const [current] = learning.list(scope).cases;
    learning.record(scope, {id: originalId, sessionId: request.sessionId, at: start, summary: '前一笔模板创建待核',
      evidence: current.evidence, references: [], actions: [{edition: 'marketing', action: 'create_closed', key: originalKey,
        templateId, templateRevision: 1}]});
    learning.outcome(scope, {id: originalId, key: originalKey, status: 'awaiting_readback', requestId: originalKey, at: start});
    return {status: 'verified', requestId: originalKey, projectId: adId, promotionId: unitId,
      note: '已按上一笔原请求核实创建结果'};
  }});
  const state = await f.begin({summary: '按本轮证据准备关闭建单', decisions: [create]});
  assert.equal(state.error, null);
  assert.deepEqual(f.receipts.map(r => r.kind), ['create']);
  const [detail] = state.lastAnalysis.actions;
  assert.notEqual(detail.key, originalKey);
  assert.notEqual(detail.status, 'verified');
  const outcomes = f.events.filter(e => e.name === 'outcome').map(e => e.value);
  assert.ok(outcomes.some(o => o.id === originalId && o.key === originalKey && o.requestId === originalKey && o.status === 'verified'));
  assert.ok(outcomes.some(o => o.id === state.lastAnalysis.decisionId && o.key === detail.key && o.status !== 'verified'));
});

test('模型只能引用实际送入的版本，学习检索的额外私有字段不进入模型或覆盖展示', async t => {
  const sentinel = 'internal-fixture-detail';
  const f = fixture(t, {context(_where, _value, original) {
    const ctx = original();
    const cards = ctx.cards.map(row => ({...row, privateDetail: sentinel}));
    cards.push({id: 'private-card', version: 1, text: 'order_id=' + sentinel, source: 'manual'});
    return {...ctx, cards, applicationMetadata: sentinel};
  }});
  const shown = card(f.learning, '本场先核对数据覆盖');
  const state = await f.begin({summary: '试用未展示版本', decisions: [pause], usedExperiences: [{id: shown.id, version: shown.version + 1}]});
  assert.ok(state.error);
  assert.ok(!JSON.stringify(f.inputs[0]).includes(sentinel));
  assert.ok(!JSON.stringify(state.lastInput).includes(sentinel));
  assert.deepEqual(f.receipts, []);
  assert.equal(f.learning.list(scope).cases.length, 0);
});

test('学习决定保存失败时不进入任何开关或建单适配器', async t => {
  const f = fixture(t, {record() { throw new Error('隔离夹具模拟存储不可用'); }});
  const state = await f.begin({summary: '复核两项操作', decisions: [pause, create]});
  assert.ok(state.error);
  assert.deepEqual(f.receipts, []);
  assert.deepEqual(f.learning.list(scope).cases, []);
});

test('收到第一笔回执后学习存储故障，后续动作停止且不重试已派发开关', async t => {
  const f = fixture(t, {outcome(_where, value, original) {
    if (value.status === 'verified') throw new Error('隔离夹具回执保存故障');
    return original();
  }});
  const state = await f.begin({summary: '复核两项操作', decisions: [pause, create]});
  assert.ok(state.error);
  assert.deepEqual(f.receipts.map(row => row.kind), ['run']);
  assert.deepEqual(f.learning.list(scope).cases[0].actions.map(row => row.action), ['pause','create_closed']);
});

test('模型回复前取消托管，无本轮采纳记录和操作', async t => {
  const modelStarted = Promise.withResolvers(), finish = Promise.withResolvers();
  const f = fixture(t);
  const active = f.begin(() => { modelStarted.resolve(); return finish.promise; });
  await modelStarted.promise;
  await f.engine.setMode({mode: 'off'});
  finish.resolve({summary: '已取消轮次的回复', decisions: [pause]});
  await active;
  await nextTurn();
  assert.deepEqual(f.receipts, []);
  assert.deepEqual(f.learning.list(scope).cases, []);
});

test('关闭托管等待已经派发的开关回执，剩余建单跳过', async t => {
  const started = Promise.withResolvers(), receipt = Promise.withResolvers();
  const f = fixture(t, {run(request) { started.resolve(request); return receipt.promise; }});
  const round = f.begin({summary: '复核后处理两版', decisions: [pause, create]});
  const request = await started.promise;
  let stopped = false;
  const off = f.engine.setMode({mode: 'off'}).then(() => { stopped = true; });
  try {
    assert.equal(await request.checkAllowed(), false);
    await nextTurn();
    assert.equal(stopped, false);
  } finally { receipt.resolve({status: 'verified'}); }
  await Promise.all([round, off]);
  const [decision] = f.learning.list(scope).cases;
  assert.deepEqual(f.receipts.map(row => row.kind), ['run']);
  assert.equal(decision.actions[0].key, request.decisionKey);
  assert.deepEqual(decision.actions.map(row => [row.action, row.outcome.status]), [['pause', 'verified'], ['create_closed', 'skipped']]);
  assert.equal(f.engine.state().mode, 'off');
});

test('模型预测金额范围倒置时不登记有效决策，也不派发', async t => {
  const f = fixture(t);
  const invalid = {...forecast, hold: {...forecast.hold, spendFen: [600, 200]}};
  const state = await f.begin({summary: '复核项目', decisions: [pause], forecast: invalid});
  assert.ok(state.error);
  assert.deepEqual(f.receipts, []);
  assert.deepEqual(f.learning.list(scope).cases, []);
});

test('证据缺口保留最新已知实单，模型输入中的配对成本为空', async t => {
  const f = fixture(t);
  f.view.managedSpend.complete = false;
  f.view.metrics.sessionPartial = f.view.metrics.partial = true;
  const state = await f.begin();
  assert.equal(state.error, null);
  const {learning, progress} = f.inputs[0];
  assert.equal(learning.evidence.complete, false);
  assert.equal(progress.actualPaid, 1);
  assert.equal(progress.costPerOrderFen, null);
});

test('重复读取同一业务截止的整场快照，原决策保持待观察', async t => {
  const f = fixture(t);
  const first = await f.begin({summary: '暂停后等待新业务读数', decisions: [pause]});
  const next = await f.next(hold);
  assert.equal(first.error, null);
  assert.equal(next.error, null);
  assert.equal(f.inputs[0].learning.evidence.asOf, f.inputs[1].learning.evidence.asOf);
  const {cards, cases} = f.learning.list(scope);
  const original = cases.find(row => row.id === first.lastAnalysis.decisionId);
  assert.equal(original.review.status, 'pending');
  assert.equal(original.review.deltaSpendFen, null);
  assert.equal(original.review.deltaOrders, null);
  assert.ok(!cards.some(row => row.sourceCaseId === original.id));
});

test('开关丢失回复留下原键待核，下一轮待核回读期间不重派', async t => {
  let waiting = false;
  const f = fixture(t, {run() { waiting = true; throw new Error('隔离夹具回读中断'); },
    reconcile() { return waiting ? {edition: 'standard', adId, status: 'uncertain'} : null; }});
  const answer = {summary: '复核开关', decisions: [pause]};
  const first = await f.begin(answer);
  const second = await f.next(answer);
  assert.equal(first.error, null);
  assert.equal(second.error, null);
  assert.equal(f.receipts.length, 1);
  assert.equal(first.lastAnalysis.actions[0].status, 'uncertain');
  assert.ok(f.events.some(e => e.name === 'outcome' && e.value.id === first.lastAnalysis.decisionId &&
    e.value.key === f.receipts[0].key && e.value.status === 'uncertain'));
  assert.ok(second.lastAnalysis.actions.some(a => a.action === 'pause' && a.status === 'skipped'));
});

test('只写了决定而未进入派发的开关及建单，不阻塞下一次判断', async t => {
  const f = fixture(t);
  f.learning.record(scope, {id: 'prepared-only', sessionId: 'show-a', at: start - 1,
    summary: '先前仅保存计划', evidence: {asOf: null, spendFen: null, orders: null, complete: false, note: '主播场次待核'},
    references: [], actions: [{edition: 'standard', action: 'pause', adId, projectId: adId, key: 'prepared-switch'},
      {edition: 'marketing', action: 'create_closed', templateId, templateRevision: 1, key: 'prepared-create'}]});
  const state = await f.begin({summary: '以本轮清单重新判断', decisions: [pause, create]});
  assert.equal(state.error, null);
  assert.deepEqual(f.receipts.map(r => r.kind), ['run','create']);
  for (const {key, kind} of f.receipts) {
    const dispatched = f.events.findIndex(e => e.name === 'outcome' && e.value.key === key && e.value.status === 'dispatching');
    assert.ok(dispatched >= 0 && dispatched < f.events.findIndex(e => e.name === kind && e.key === key));
  }
});

test('模板服务限定原键可以续建时复用原请求，未开放模板时不派发', async t => {
  for (const resumable of [true, false]) await t.test(resumable ? '可续建' : '仅待核', async t => {
    let originalKey, attempts = 0;
    const f = fixture(t, {catalog({edition}) {
      const canCreate = edition === 'marketing' && (!originalKey || resumable);
      return {templates: canCreate ? [{id: templateId, revision: 1, canCreate: true}] : [],
        capabilities: {canCreate, ...(originalKey && {code: 'pending_creation'})},
        ...(edition === 'marketing' && originalKey && {pendingRequestId: originalKey})};
    }, create() {
      attempts++;
      originalKey ??= f.receipts[0].key;
      return {status: attempts === 1 ? 'awaiting_readback' : 'verified', requestId: originalKey, projectId: adId,
        ...(attempts > 1 && {promotionId: unitId})};
    }});
    const answer = {summary: '复核同户同版的关闭模板', decisions: [create]};
    const first = await f.begin(answer);
    assert.equal(first.error, null);
    assert.equal(first.lastAnalysis.actions[0].status, 'awaiting_readback');
    const next = await f.reauthorize(input => input.editions.marketing.templates.length ? answer : hold, {spendFen: 850, orders: 3});
    assert.equal(next.error, null);
    const templates = f.inputs.at(-1).editions.marketing.templates;
    assert.deepEqual(templates.map(row => row.id), resumable ? [templateId] : []);
    assert.deepEqual(f.receipts.map(row => row.key), resumable ? [originalKey, originalKey] : [originalKey]);
    if (resumable) {
      const {cases} = f.learning.list(scope);
      const firstRow = cases.find(row => row.id === first.lastAnalysis.decisionId);
      const nextRow = cases.find(row => row.id === next.lastAnalysis.decisionId);
      assert.equal(firstRow.actions[0].outcome.status, 'verified');
      assert.equal(firstRow.actions[0].outcome.requestId, originalKey);
      assert.equal(nextRow.sessionId, firstRow.sessionId);
      assert.partialDeepStrictEqual(firstRow.evidence, {spendFen: 300, orders: 1, asOf: start});
      assert.partialDeepStrictEqual(nextRow.evidence, {spendFen: 850, orders: 3, asOf: start + 120_000});
      assert.partialDeepStrictEqual(f.inputs.at(-1).learning.evidence, {spendFen: 850, orders: 3});
    }
  });
});

test('同模板已按原键核实创建，同一经济读数下重复提议只登记跳过', async t => {
  const f = fixture(t, {create() {
    return {status: 'verified', requestId: f.receipts.at(-1).key, projectId: adId, promotionId: unitId};
  }});
  const answer = {summary: '按同一模板准备关闭建单', decisions: [create]};
  const first = await f.begin(answer);
  const next = await f.next(answer);
  assert.equal(first.error, null);
  assert.equal(next.error, null);
  const originalKey = first.lastAnalysis.actions[0].key;
  assert.deepEqual(f.receipts.map(row => row.key), [originalKey]);
  const cases = f.learning.list(scope).cases;
  const before = cases.find(row => row.id === first.lastAnalysis.decisionId);
  const repeated = cases.find(row => row.id === next.lastAnalysis.decisionId);
  assert.notEqual(before.id, repeated.id);
  assert.equal(before.actions[0].outcome.status, 'verified');
  assert.equal(repeated.actions[0].key, originalKey);
  assert.equal(repeated.actions[0].outcome.status, 'skipped');
  assert.equal(next.lastAnalysis.actions[0].status, 'skipped');
  const review = await f.next(hold, {spendFen: 700, orders: 3});
  assert.equal(review.error, null);
  assert.ok(f.learning.list(scope).cards.every(card => card.sourceCaseId !== repeated.id &&
    !card.sourceCases?.some(origin => origin.id === repeated.id)));
});

function interruptedSwitch(learning) {
  const id = 'interrupted-switch-decision';
  const key = hash('sha256', 'previous-switch-observation');
  learning.record(scope, {id, sessionId: 'show-a', at: start - 1, summary: '上轮决定暂停项目',
    evidence: {asOf: null, spendFen: null, orders: null, complete: false, note: '主播整场观察待核'}, references: [],
    actions: [{edition: 'standard', action: 'pause', adId, projectId: adId, key}]});
  learning.outcome(scope, {id, key, at: start - 1, status: 'dispatching'});
  return {id, key};
}

test('上轮标记派发后中断，受信开关账本确认没有原键时同场同向的新判断沿用原键', async t => {
  let beforeDispatch;
  const f = fixture(t, {run(_request, learning) {
    beforeDispatch = learning.list(scope).cases.find(row => row.id === original.id).actions[0].outcome.status;
    return {status: 'verified'};
  }});
  const original = interruptedSwitch(f.learning);
  const switches = createAutonomousSwitch({directory: f.directory, browser: {}, clock: () => start});
  await switches.close();
  const state = await f.begin({summary: '依据新清单暂停项目', decisions: [pause]});
  assert.equal(state.error, null);
  assert.equal(f.receipts.length, 1);
  assert.equal(f.receipts[0].allowed, true);
  assert.equal(f.receipts[0].key, original.key);
  assert.notEqual(state.lastAnalysis.decisionId, original.id);
  assert.equal(f.receipts[0].decisionId, state.lastAnalysis.decisionId);
  assert.ok(!['verified', 'failed'].includes(beforeDispatch));
  assert.equal(state.lastAnalysis.actions[0].status, 'verified');
  const older = f.learning.list(scope).cases.find(row => row.id === original.id);
  assert.ok(!['verified', 'failed'].includes(older.actions[0].outcome.status));
});

test('旧开关处于派发中，缺失源账本或原键已有未核许可时不重派', async t => {
  for (const pending of [false, true]) await t.test(pending ? '原键持有点击许可' : '源账本缺失', async t => {
    const f = fixture(t);
    const original = interruptedSwitch(f.learning);
    if (pending) {
      let clicked = false;
      const snapshot = {...account, edition: 'standard', projectId: adId, projectEnabled: true, observedAt: start - 1};
      const switches = createAutonomousSwitch({directory: f.directory, clock: () => start - 1, browser: {
        inspect() { if (clicked) throw new Error('隔离夹具丢失独立回读'); return snapshot; },
        async apply(request) { clicked = await request.beforeClick(snapshot); return {status: 'uncertain'}; },
      }});
      try {
        const result = await switches.run({...scope, sessionId: 'show-a', edition: 'standard', adId, projectId: adId,
          decisionKey: original.key, action: 'pause', expected: true, checkAllowed: () => true, roomBrowser: scope});
        assert.equal(clicked, true);
        assert.equal(result.status, 'uncertain');
      } finally { await switches.close(); }
    }
    const state = await f.begin({summary: '本轮同一项目仍建议暂停', decisions: [pause]});
    assert.equal(state.error, null);
    assert.deepEqual(f.receipts, []);
    assert.equal(state.lastAnalysis.actions[0].status, 'skipped');
    const older = f.learning.list(scope).cases.find(row => row.id === original.id);
    assert.ok(['dispatching','uncertain'].includes(older.actions[0].outcome.status));
  });
});

test('原开关回读返回未知状态时保持待核，模型只收到业务状态', async t => {
  const diagnostic = 'unexpected-private-receipt';
  const f = fixture(t, {reconcile() { return {edition: 'standard', adId, status: diagnostic}; }});
  const state = await f.begin({summary: '复核本户开关', decisions: [pause]});
  assert.equal(state.error, null);
  assert.equal(f.inputs[0].switchReadback.status, 'uncertain');
  assert.ok(!JSON.stringify(f.inputs[0]).includes(diagnostic));
  assert.deepEqual(f.receipts, []);
  assert.equal(state.lastAnalysis.actions.at(-1).status, 'skipped');
});
