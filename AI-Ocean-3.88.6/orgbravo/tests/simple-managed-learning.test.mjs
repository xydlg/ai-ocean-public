import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {managedEvidence} from '../src/simple/managed-evidence.mjs';
import {createManagedLearning} from '../src/simple/managed-learning.mjs';

const scope = {anchorId: 'anchor-A', company: 'orgalpha', accountId: '900719925474099301'};
const otherScopes = [{...scope, anchorId: 'anchor-B'}, {...scope, company: 'orgbravo'}, {...scope, accountId: '901'}];
const session = 'session-A';
const time = 1_800_000_000_000;
const evidence = (after = 0) => ({asOf: time + after, spendFen: 1101 + after, orders: after ? 3 : 2,
  complete: true, scopeKey: 'synthetic-cycle', controlledSpendFen: null, otherSpendFen: null, orderScanAsOf: time + after,
  orderWindows: [0, 5, 20].filter(t => t <= after).map(t => ({to: time + t, asOf: time + after, count: t ? 3 : 2})),
  note: '主播整场对齐读数'});
const pause = {edition: 'standard', action: 'pause', adId: '100000000000000001', projectId: '100000000000000001', key: 'switch-original'};
const create = {edition: 'marketing', action: 'create_closed', templateId: 'template-X', templateRevision: 3, evidenceKey: 'ad'.repeat(32), key: 'create-original'};
const record = (overrides = {}) => ({id: 'decision-A', sessionId: session, at: time, summary: '维持投放并观察整场单量',
  evidence: evidence(), references: [], actions: [], ...overrides});
const reference = ({id, version}) => ({id, version});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'managed-learning-'));
  let now = time;
  const connections = new Set();
  t.after(() => {
    for (const learn of connections) learn.close();
    rmSync(directory, {recursive: true, force: true});
  });
  function open() {
    const store = createManagedLearning({directory, clock: () => now});
    connections.add(store);
    return store;
  }
  return {directory, open, close(store) { store.close(); connections.delete(store); }, at(at) { now = at; }};
}

test('私有库拒绝公共目录，空范围不借用其他主播、企业或账户的经验', t => {
  const f = fixture(t);
  chmodSync(f.directory, 0o755);
  assert.throws(f.open, /当前用户/u);
  chmodSync(f.directory, 0o700);
  const learn = f.open();
  assert.equal(statSync(join(f.directory, 'managed-learning.sqlite3')).mode & 0o777, 0o600);
  assert.deepEqual(learn.list(scope), {cards: [], cases: []});
  assert.equal(learn.valid(scope, []), true);
  assert.throws(() => learn.list({...scope, accountId: Number(scope.accountId)}), {status: 400});
  const saved = learn.save(scope, {id: 'human', baseVersion: 0, active: true, text: '等待整场实单更新'});
  const refs = [reference(saved)];
  learn.record(scope, record({references: refs}));
  learn.observe(scope, {sessionId: session, at: time + 1, evidence: evidence(1)});
  for (const foreign of otherScopes) {
    assert.deepEqual(learn.list(foreign), {cards: [], cases: []});
    assert.deepEqual(learn.context(foreign, {sessionId: 'session-B', at: time + 2}), {cards: [], cases: []});
    assert.equal(learn.valid(foreign, refs), false);
    assert.throws(() => learn.record(foreign, record({references: refs})), {status: 409});
    assert.throws(() => learn.save(foreign, {id: saved.id, baseVersion: saved.version, active: false, text: saved.text}), {status: 409});
    assert.throws(() => learn.outcome(foreign, {id: 'decision-A', key: pause.key, status: 'verified', at: time}), {status: 404});
  }
});

test('两次连接交错修订、撤回和重开后，旧决策仍能查回当时的卡片文字', t => {
  const f = fixture(t), first = f.open(), second = f.open();
  const initial = first.save(scope, {baseVersion: 0, active: true, text: '原先的条件'});
  const original = record({references: [reference(initial)], actions: [pause]});
  const saved = first.record(scope, original);
  const corrected = second.save(scope, {id: initial.id, baseVersion: 1, active: true, text: '修正后的条件'});
  assert.equal(corrected.version, 2);
  assert.throws(() => first.save(scope, {id: initial.id, baseVersion: 1, active: true, text: '陈旧编辑'}), {status: 409});
  assert.equal(first.valid(scope, original.references), false);
  assert.throws(() => first.record(scope, {...original, id: 'stale'}), {status: 409});
  const [frozen] = saved.references;
  assert.deepEqual([frozen.id, frozen.version, frozen.text, frozen.source], [initial.id, 1, '原先的条件', 'manual']);
  const latest = second.save(scope, {id: initial.id, baseVersion: 2, active: false, text: corrected.text});
  assert.equal(latest.version, 3);
  assert.deepEqual(first.context(scope, {sessionId: 'session-B', at: time}).cards, []);
  f.close(first);
  const reopened = f.open();
  assert.deepEqual(reopened.record(scope, original), saved);
  assert.deepEqual(reopened.list(scope), {cases: [saved], cards: [latest]});
});

test('记录重试按整份冻结输入去重，冲突和无效引用均不产生部分决策', t => {
  const f = fixture(t), learn = f.open();
  const forecast = {horizonMinutes: 15, hold: {spendFen: [100, 300], orders: [1, 2]},
    proposed: {spendFen: [201, 500], orders: [1, 4]}, reviewWhen: '下一次完整采样'};
  const input = record({actions: [pause, create], forecast});
  const saved = learn.record(scope, input);
  assert.deepEqual(saved.forecast, forecast);
  assert.deepEqual(learn.record(scope, input), saved);
  for (const change of [{summary: '不同摘要'}, {at: time + 1}, {sessionId: 'new-session'}, {actions: [pause]},
    {forecast: {...forecast, horizonMinutes: 20}}, {evidence: evidence(5)}]) {
    assert.throws(() => learn.record(scope, {...input, ...change}), {status: 409});
  }
  for (const bad of [{actions: [create, create]}, {actions: [{...create, evidenceKey: 'invalid'}]}, {evidence: {...evidence(), spendFen: 1.01}},
    {forecast: {...forecast, proposed: {orders: [5, 1]}}}, {forecast: {hold: {spendFen: [1, 2]}}},
    {references: [{id: 'x', version: 1}, {id: 'x', version: 2}]}]) {
    assert.throws(() => learn.record(scope, {...input, id: 'invalid', ...bad}), {status: 400});
  }
  assert.equal(learn.list(scope).cases.length, 1);
  assert.deepEqual(learn.record(scope, record({id: 'forecast-note', at: time + 1,
    forecast: {horizonMinutes: 5, reviewWhen: '订单接口恢复后再复查'}})).forecast,
    {horizonMinutes: 5, hold: null, proposed: null, reviewWhen: '订单接口恢复后再复查'});
});

test('逐笔处理部分执行、未知和最终回执，重启可继续登记原键', t => {
  const f = fixture(t), learn = f.open(), id = 'decision-A';
  learn.record(scope, record({actions: [pause, create]}));
  const first = {id, key: pause.key, status: 'verified', at: time + 1};
  learn.outcome(scope, first);
  assert.deepEqual(learn.outcome(scope, {...first, at: time + 3}), {status: first.status, at: first.at});
  assert.throws(() => learn.outcome(scope, {...first, key: 'absent'}), {status: 404});
  assert.throws(() => learn.outcome(scope, {...first, status: 'uncertain'}), {status: 409});
  const parent = '889900000000000076', requestId = 'request-1';
  learn.outcome(scope, {id, key: create.key, status: 'uncertain', at: time + 2, requestId, projectId: parent});
  learn.observe(scope, {sessionId: session, at: time + 3, evidence: evidence(3)});
  assert.equal(learn.list(scope).cards.length, 0);
  f.close(learn);
  const reopened = f.open();
  assert.equal(reopened.pendingActions(scope)[0].action.evidenceKey, create.evidenceKey);
  const done = {id, key: create.key, status: 'failed', at: time + 4, partial: true, note: '父项目已建，单元创建失败'};
  assert.throws(() => reopened.outcome(scope, {...done, requestId: 'other-request'}), {status: 409});
  assert.throws(() => reopened.outcome(scope, {...done, projectId: '999'}), {status: 409});
  const result = reopened.outcome(scope, done);
  assert.equal(result.requestId, requestId);
  assert.equal(result.projectId, parent);
  assert.equal(result.partial, true);
  const item = reopened.list(scope).cases[0];
  assert.deepEqual(item.actions.map(action => action.status), ['verified', 'failed']);
  assert.deepEqual(item.actions[1].outcome, result);
  assert.equal(item.actions[1].evidenceKey, create.evidenceKey);
  assert.equal(reopened.list(scope).cards.length, 0);
});

test('A 场观察生成有出处的候选，B 场实际引用，C 场修订和撤回生效', t => {
  const f = fixture(t), learn = f.open();
  learn.record(scope, record({actions: [pause]}));
  const query = {sessionId: 'session-B', at: time + 20};
  const same = {sessionId: session, at: time + 1, evidence: evidence()};
  learn.observe(scope, same);
  learn.observe(scope, {...same, at: time + 2});
  assert.equal(learn.list(scope).cases[0].observations.length, 1);
  assert.equal(learn.context(scope, query).cases.length, 0);
  learn.observe(scope, {sessionId: session, at: time + 8, evidence: evidence(8)});
  const reviewed = learn.list(scope).cases[0];
  assert.equal(reviewed.review.status, 'observed');
  assert.deepEqual([reviewed.review.deltaSpendFen, reviewed.review.deltaOrders], [8, 1]);
  assert.deepEqual(learn.list(scope).cards, []);
  learn.outcome(scope, {id: reviewed.id, key: pause.key, status: 'verified', at: time + 10});
  const result = learn.context(scope, query);
  assert.deepEqual(result.cases.map(row => row.id), [reviewed.id]);
  assert.equal(result.cards.length, 1);
  const [auto] = result.cards;
  assert.deepEqual([auto.source, auto.sourceCaseId, auto.sourceSessionId, auto.sourceObservation],
    ['automatic', reviewed.id, session, reviewed.review.id]);
  assert.deepEqual(learn.context(scope, {...query, sessionId: session}), {cards: [], cases: []});
  assert.equal(learn.context(scope, {...query, at: time + 9}).cards.length, 0);
  const b = record({id: 'decision-B', sessionId: 'session-B', at: time + 20, evidence: evidence(20),
    references: [reference(auto)], actions: [pause]});
  const second = learn.record(scope, b);
  f.at(time + 21);
  const revised = learn.save(scope, {...reference(auto), baseVersion: 1, active: true, text: '当时有优惠，需核对同期活动'});
  assert.equal(learn.valid(scope, b.references), false);
  const c = {sessionId: 'session-C', at: time + 30};
  assert.equal(learn.context(scope, c).cards[0].text, revised.text);
  assert.equal(second.references[0].text, auto.text);
  learn.save(scope, {id: revised.id, baseVersion: 2, active: false, text: revised.text});
  learn.outcome(scope, {id: b.id, key: pause.key, status: 'verified', at: time + 22});
  learn.observe(scope, {sessionId: b.sessionId, at: time + 25, evidence: evidence(25)});
  assert.equal(learn.list(scope).cards.length, 1);
  assert.equal(learn.list(scope).cards[0].version, 3);
  assert.deepEqual(learn.context(scope, c).cards, []);
  assert.equal(learn.list(scope).cases.find(row => row.id === b.id).references[0].version, 1);
});

test('同场重复输入和跨轮窗口只算一个历史场次，模型只收到有界聚合', t => {
  const f = fixture(t), learn = f.open();
  const marker = 'local-specific-object';
  const privateFixture = {...evidence(), rawOrders: [{orderId: marker}], headers: {cookie: marker}};
  const base = record({evidence: privateFixture, summary: marker, actions: [{...create, templateId: marker}]});
  learn.record(scope, base);
  learn.record(scope, {...base, id: 'same-baseline', at: time + 1});
  learn.observe(scope, {sessionId: session, at: time + 5, evidence: evidence(5)});
  learn.observe(scope, {sessionId: session, at: time + 6, evidence: evidence(5)});
  learn.record(scope, {...base, id: 'third-decision', at: time + 7, evidence: evidence(5), actions: [{...create, key: 'new-key'}]});
  learn.outcome(scope, {id: 'third-decision', key: 'new-key', status: 'dispatching', at: time + 7});
  learn.observe(scope, {sessionId: session, at: time + 10, evidence: evidence(10)});
  const rows = learn.list(scope).cases;
  assert.equal(rows.find(row => row.id === 'decision-A').review.deltaSpendFen, 5);
  assert.equal(rows.find(row => row.id === 'same-baseline').review, null);
  assert.equal(rows.find(row => row.id === 'third-decision').review.deltaSpendFen, 5);
  const query = {sessionId: 'unrelated-session', at: time + 200};
  assert.equal(learn.context(scope, query).cases.length, 1);
  assert.doesNotMatch(JSON.stringify(learn.context(scope, query)), /local-specific-object|switch-original|create-original|cookie|rawOrders/u);
  for (let i = 0; i < 14; i++) {
    const sessionId = 'other-' + i;
    learn.record(scope, {...base, id: sessionId, sessionId});
    learn.observe(scope, {sessionId, at: time + 10, evidence: evidence(10)});
    learn.save(scope, {id: 'manual-' + i, baseVersion: 0, active: true, text: '核对下次更新'});
  }
  const context = learn.context(scope, query);
  assert.equal(context.cases.length, 6);
  assert.equal(context.cards.length, 8);
  assert.equal(new Set(context.cases.map(row => row.sessionId)).size, context.cases.length);
  for (const text of ['cookie: example-test', '订单号：example-test', '参考 https://example.invalid/orders']) {
    assert.throws(() => learn.save(scope, {baseVersion: 0, active: true, text}), {status: 400});
  }
});

function businessSample(sessionId, cutoff, {scan = cutoff, spend, orders, prior = []}) {
  const account = {company: scope.company, accountId: scope.accountId}, from = time - 600_000;
  return managedEvidence({id: scope.anchorId, accounts: [account], activeSession: {id: sessionId, startedAt: from},
    managedPolicy: {...account, targetCostFen: 4000, targetOrderCount: 100},
    managedSpend: {from, asOf: cutoff, basis: 'offline-interval', complete: true, accounts: [{...account, spendFen: spend}]},
    managedOrderWindows: [...prior, [cutoff, orders]].map(([to, count]) =>
      ({from, to, asOf: scan, status: 'ready', partial: false, count}))}, scan);
}

test('20:06 动作、20:08 等待、20:10 可比快照、20:12 晚单订正，再纳入另一独立场次反例', t => {
  const f = fixture(t), learn = f.open(), original = 'actual-switch', account = scope;
  const at = minute => time + minute * 60_000;
  const before = businessSample(session, at(6), {spend: 1000, orders: 1});
  const after = businessSample(session, at(10), {spend: 2000, orders: 4, prior: [[at(6), 1]]});
  const revised = businessSample(session, at(10), {scan: at(12), spend: 2000, orders: 4, prior: [[at(6), 2]]});
  assert.equal(before.complete && after.complete && revised.complete, true);
  learn.record(account, record({id: original, at: at(6), evidence: before, actions: [pause]}));
  learn.outcome(account, {id: original, key: pause.key, at: at(6) + 5, status: 'verified'});
  learn.record(account, record({id: 'hold-for-orders', at: at(8), evidence: before}));
  assert.equal(learn.getCase(account, original).review.status, 'pending');
  assert.deepEqual(learn.reviewCutoffs(account, session), [at(6)]);
  learn.observe(account, {sessionId: session, at: at(10), evidence: after});
  const v1 = learn.list(account).cards[0];
  assert.equal(v1.version, 1);
  assert.equal(v1.sourceCases[0].deltaOrders, 3);
  assert.equal(learn.getCase(account, 'hold-for-orders').review, null);
  learn.observe(account, {sessionId: session, at: at(12), evidence: revised});
  const v2 = learn.getCard(account, v1.id);
  assert.deepEqual([v2.version, v2.sourceCases.length, v2.sourceCases[0].deltaOrders], [2, 1, 2]);
  assert.equal(learn.getCase(account, original).review.baselineOrderRevision, 1);
  assert.deepEqual(learn.getCard(account, v1.id, v1.version), v1);
  assert.equal(learn.getObservation(account, original, v1.sourceObservation).deltaOrders, 3);
  assert.deepEqual(learn.getCase(account, original).evidence, before);
  assert.deepEqual(learn.getCase(account, original).observations.filter(o => o.status === 'observed').map(o => o.deltaOrders), [3, 2]);
  const repeat = businessSample(session, at(10), {scan: at(13), spend: 2000, orders: 4, prior: [[at(6), 2]]});
  learn.observe(account, {sessionId: session, at: at(13), evidence: repeat});
  assert.equal(learn.getCard(account, v1.id).version, 2);
  const b = 'session-B', second = 'second-switch';
  const b0 = businessSample(b, at(26), {spend: 100, orders: 3});
  const b1 = businessSample(b, at(30), {spend: 900, orders: 3, prior: [[at(26), 3]]});
  learn.record(account, record({id: second, sessionId: b, at: at(26), evidence: b0, references: [reference(v2)], actions: [pause]}));
  learn.outcome(account, {id: second, key: pause.key, at: at(26), status: 'verified'});
  learn.observe(account, {sessionId: b, at: at(30), evidence: b1});
  const v3 = learn.getCard(account, v1.id);
  assert.equal(v3.version, 3);
  assert.deepEqual(v3.sourceSessionIds, [b, session]);
  assert.deepEqual(v3.sourceCases.map(c => c.deltaOrders), [0, 2]);
  assert.match(v3.text, /1 场未增加/u);
  assert.deepEqual(learn.getCase(account, second).references[0], v2);
  for (const sessionId of [session, b]) assert.deepEqual(learn.context(account, {sessionId, at: at(35)}).cards, []);
});

test('真实动作与旧窗口重叠时留下干扰证据，重叠案例不产生自动卡', t => {
  const learn = fixture(t).open();
  learn.record(scope, record({actions: [pause]}));
  learn.outcome(scope, {id: 'decision-A', key: pause.key, status: 'verified', at: time});
  learn.record(scope, record({id: 'more', actions: [create], at: time + 2}));
  learn.outcome(scope, {id: 'more', key: create.key, status: 'verified', at: time + 3});
  learn.observe(scope, {sessionId: session, at: time + 8, evidence: evidence(8)});
  assert.equal(learn.getCase(scope, 'decision-A').review.overlap, true);
  assert.equal(learn.getCase(scope, 'more').review.overlap, true);
  assert.deepEqual(learn.list(scope).cards, []);
});

test('冻结双目标、模型、提示版本与实际提供的出处，采纳与未采纳可区分', t => {
  const learn = fixture(t).open();
  const a = learn.save(scope, {baseVersion: 0, active: true, text: '核对优惠'});
  const b = learn.save(scope, {baseVersion: 0, active: true, text: '核对延迟'});
  learn.record(scope, record());
  learn.observe(scope, {sessionId: session, at: time + 1, evidence: evidence(1)});
  const decisionContext = {targetCostFen: 6900, targetOrderCount: 90, model: 'fixture-model', promptVersion: 'managed-v1',
    offeredReferences: [reference(a), reference(b)], offeredCases: [{id: 'decision-A', sessionId: session}]};
  const input = record({id: 'B', at: time + 10, sessionId: 'B', references: [reference(b)],
    decisionContext: {...decisionContext, rawInput: 'private-raw-packet'}});
  const saved = learn.record(scope, input);
  assert.deepEqual(saved.decisionContext, decisionContext);
  assert.deepEqual(saved.references.map(reference), [reference(b)]);
  assert.throws(() => learn.record(scope, {...input, id: 'bad',
    decisionContext: {...decisionContext, offeredCases: [{id: 'foreign-case', sessionId: session}]}}), {status: 409});
  learn.save(scope, {id: b.id, baseVersion: 1, active: false, text: b.text});
  assert.deepEqual(learn.getCase(scope, saved.id).decisionContext, decisionContext);
  assert.equal(learn.getCase(scope, 'decision-A').decisionContext, undefined);
});

test('历史索引游标分别翻页，未决动作和回补查询能找回首屏以外的原键和基线', t => {
  const f = fixture(t), learn = f.open();
  for (let i = 0; i < 36; i++) {
    const id = 'case-' + i, sessionId = 's-' + i;
    learn.save(scope, {id: 'h-' + i, baseVersion: 0, active: true, text: '等待更新'});
    learn.record(scope, record({id, sessionId, actions: [pause]}));
    if (i) learn.outcome(scope, {id, key: pause.key, status: 'unchanged', at: time});
  }
  const page = learn.list(scope);
  assert.equal(page.cases.length, 30);
  assert.equal(page.cards.length, 30);
  assert.equal(page.cases[0].id, 'case-35');
  const tail = learn.list(scope, {before: page.nextBefore});
  assert.deepEqual(tail.cases.map(row => row.id), ['case-5','case-4','case-3','case-2','case-1','case-0']);
  assert.equal(tail.cards.length, 6);
  assert.deepEqual(learn.pendingActions(scope).map(r => r.id), ['case-0']);
  const sessionPage = learn.reviewSessions(scope, {limit: 35});
  assert.equal(sessionPage.sessions.length, 35);
  assert.deepEqual(learn.reviewSessions(scope, {limit: 1, before: sessionPage.nextBefore}).sessions.map(row =>
    [row.sessionId, row.caseId, row.baselineAsOf]), [['s-0', 'case-0', time]]);
  assert.throws(() => learn.list(scope, {limit: -1}), {status: 400});
});

test('后来的未派发意图不截断原动作；业务截止早于实际派发仍待复查', t => {
  const learn = fixture(t).open(), id = 'decision-A';
  learn.record(scope, record({actions: [pause]}));
  learn.outcome(scope, {id, key: pause.key, status: 'dispatching', at: time + 5});
  learn.outcome(scope, {id, key: pause.key, status: 'verified', at: time + 6});
  learn.observe(scope, {sessionId: session, at: time + 8, evidence: evidence(3)});
  assert.equal(learn.getCase(scope, id).review.status, 'pending');
  assert.deepEqual(learn.list(scope).cards, []);
  learn.record(scope, record({id: 'not-sent', at: time + 9, evidence: evidence(3), actions: [create]}));
  learn.outcome(scope, {id: 'not-sent', key: create.key, status: 'skipped', at: time + 9});
  learn.observe(scope, {sessionId: session, at: time + 12, evidence: evidence(10)});
  const current = learn.getCase(scope, id);
  assert.equal(current.review.status, 'observed');
  assert.equal(current.review.deltaSpendFen, 10);
  assert.equal(learn.getCase(scope, 'not-sent').review, null);
  assert.equal(learn.list(scope).cards[0].sourceCaseId, id);
});

test('回补使用原决定双目标；较晚到达的订单单列进度，配对成本沿用原业务截止', t => {
  const learn = fixture(t).open();
  const from = time - 1000, account = {company: scope.company, accountId: scope.accountId}, newer = time + 30;
  const view = {id: scope.anchorId, activeSession: {id: session, startedAt: from}, accounts: [account],
    managedPolicy: {...account, targetCostFen: 1000, targetOrderCount: 4},
    managedSpend: {from, asOf: time, basis: 'offline-interval', complete: true, accounts: [{...account, spendFen: 6000}]},
    managedOrderWindows: [{from, to: time, count: 3, asOf: newer, status: 'ready', partial: false}],
    businessOrders: {asOf: newer, count: 5, status: 'ready', partial: false}};
  const input = managedEvidence(view, newer);
  const declared = {targetCostFen: 1100, targetOrderCount: 6, promptVersion: 'v1', offeredReferences: [], offeredCases: []};
  const saved = learn.record(scope, record({at: newer, evidence: input, decisionContext: declared}));
  assert.deepEqual(saved.evidence.latestOrderProgress, {asOf: newer, orders: 5, orderStatus: 'above', remainingOrders: 0});
  assert.deepEqual([saved.evidence.orders, saved.evidence.costPerOrderFen], [3, 2000]);
  const oldSession = 'older-without-context';
  const fallback = managedEvidence({...view, activeSession: {id: oldSession, startedAt: from}, managedSpend: null}, newer);
  assert.equal(fallback.complete, false);
  const old = learn.record(scope, record({id: 'old', sessionId: oldSession, at: newer, evidence: fallback}));
  assert.equal(old.evidence.orderAsOf, newer);
  assert.equal(old.evidence.costPerOrderFen, null);
  assert.deepEqual(learn.reviewSessions(scope).sessions.map(row => [row.sessionId, row.targetCostFen, row.targetOrderCount]),
    [[oldSession, 1000, 4], [session, 1100, 6]]);
});
