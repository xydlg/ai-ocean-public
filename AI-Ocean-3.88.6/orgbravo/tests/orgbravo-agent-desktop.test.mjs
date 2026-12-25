import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {desktopEvent} from '../src/orgbravo/agent-desktop.mjs';
import {normalizeEvent} from '../src/orgbravo/agent-event.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';

const roomId = '9007199254740993001', accountId = '9007199254740993002', other = '9007199254740993003';
const targetId = '9007199254740993004', requestId = '9007199254740993005';
const goal = {targetCostFen: 3000, targetOrders: 50}, model = 'gpt-6.3';
const assessment = {reason: 'risk', review: 'next', hold: {spendFen: 4200, orders: 2}, chosen: {spendFen: 0, orders: 0}};
const observe = {action: 'observe', edition: 'room', index: null};
const pause = {action: 'pause', edition: 'marketing', index: 1, id: targetId, previous: true, next: false};
const create = {action: 'create', edition: 'standard', index: 1, previous: null, next: false};
const receipt = {ok: true, source: 'managed', requestId, state: 'verified', previous: true,
  target: {roomId, accountId, edition: 'marketing', id: targetId, enabled: false}};

function fixture(t, {demo = false, changes, notify} = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const scope = randomBytes(32).toString('hex');
  const store = createLearningStore({db, scope});
  const at = Date.UTC(2026, 11, 1), awemeId = '合成主播', accountIds = [other, accountId];
  let time = at;
  const room = {roomId, accountIds, awemeId, anchorName: '本机私有名称', anchorId: '91001', learningKey: 'a'.repeat(64),
    startedAt: at - 600_000, endedAt: null, status: 'LIVING', observedAt: at, ordersAt: at, partial: false,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    sessionSpendFen: 2400, orderCount: 1, spendByAccount: accountIds.map(accountId => ({accountId, fen: 1200, at})),
    costBasis: {firstAt: at, through: at, spendFen: 2400, orderCount: 1, unmatchedSpendFen: 0}, ...changes};
  const view = {company: 'orgbravo', version: '2.0', demo, rooms: [room], asOf: at, controlAccountIds: accountIds,
    health: {directoryReady: true, directoryAt: at, ordersEnabled: true},
    accounts: accountIds.map(accountId => ({accountId, awemes: [{awemeId}]}))};
  const calls = [];
  const service = createLearning({db, scope, now: () => ++time, demo, onAgentDecision(decision, session) {
    calls.push({decision, session, event: desktopEvent(decision, session),
      transaction: db.isTransaction, saved: store.get('decision', decision.id)});
    return notify?.(decision, session);
  }});
  service.observe(view);
  function begin(kind, accountId, edition, targets = goal) {
    return service.begin({kind, room, accountId, edition, model, paired: true, ...targets, input: '{"备注":"私有输入"}'});
  }
  async function judge(kind, accountId, event, evaluation = assessment) {
    const ticket = begin(kind, accountId, kind === 'managed' && !accountId ? 'mixed' : event.edition);
    const text = kind === 'analysis' ? '分析原文' : JSON.stringify({action: event.action, index: event.index});
    ticket.primary({text, ...(evaluation && {assessment: evaluation})}, event);
    await ticket.compare(event);
    return ticket;
  }
  return {db, store, calls, service, view, begin, judge};
}

test('整场观察提交后立即通知，沿用决策号与决定时间，只贡献规范化的业务字段', async t => {
  const f = fixture(t);
  f.service.observe({...f.view, controlAccountIds: []});
  const ticket = await f.judge('analysis', null, observe);
  const record = {action: 'observe', phase: 'observed', periodic: true, reason: '私有分析原文\nhttps://private.invalid'};
  ticket.record(record);
  assert.equal(f.calls.length, 1);
  const [{decision, session, event, transaction, saved}] = f.calls;
  assert.equal(transaction, false);
  assert.deepEqual(saved, decision);
  assert.ok(decision.at < decision.judgedAt && decision.judgedAt < decision.decidedAt);
  assert.deepEqual(event, {id: decision.id, kind: 'decision', roomId, accountIds: [accountId, other],
    at: decision.decidedAt, model, action: 'observe', reason: '优先考虑后续消耗风险。', ...goal,
    expectedSpendFen: 0, expectedOrders: 0, source: 'desktop'});
  assert.deepEqual(normalizeEvent(event), event);
  assert.deepEqual(desktopEvent(decision, session), event);
  ticket.record(record);
  assert.equal(f.calls.length, 1);
});

test('无经营目标的有效观察不补造目标或预测，异步通知失败不回滚原决定', async t => {
  const f = fixture(t, {async notify() { throw new Error('队列不可用'); }});
  const ticket = f.begin('analysis', null, 'room', {});
  ticket.primary({text: '先核实实单回传。', assessment: {...assessment, chosen: null}});
  await ticket.compare(observe);
  ticket.record({action: 'observe', phase: 'observed', reason: '本轮只读观察。'});
  const [{event}] = f.calls;
  assert.equal(f.store.get('decision', event.id).phase, 'observed');
  assert.deepEqual(Object.keys(event).sort(), ['accountIds', 'action', 'at', 'id', 'kind', 'model', 'reason', 'roomId', 'source']);
});

test('托管启停、调幅、预算和出价保留整场户组与操作对象，重复回执不触发贡献', async t => {
  for (const choice of [pause, {...pause, action: 'enable', previous: false, next: true},
    {...pause, action: 'adjust', edition: 'task', previous: 25, next: 28},
    {...pause, action: 'budget', previous: 5200, next: 6200}, {...pause, action: 'bid', previous: 700, next: 680}]) {
    const f = fixture(t);
    const ticket = await f.judge('managed', null, {...choice, accountId});
    ticket.record({...choice, phase: 'decided', requestId, reason: '等待回执'});
    const [{decision, event}] = f.calls;
    assert.deepEqual(event, {id: decision.id, kind: 'decision', roomId, accountIds: [accountId, other],
      at: decision.decidedAt, model, action: choice.action, reason: decision.initialReason, ...goal,
      expectedSpendFen: 0, expectedOrders: 0, subjectId: targetId, requestId, source: 'desktop'});
    ticket.record({...choice, phase: 'verified', requestId, reason: '已核实'});
    if (choice === pause) {
      f.service.receipt({...receipt, sentAt: decision.decidedAt});
      f.service.receipt(receipt);
    }
    assert.equal(f.store.get('decision', decision.id).phase, 'verified');
    assert.equal(f.calls.length, 1);
  }
});

test('单次创建先记录建议，整场托管创建可直接记录首次核实的对象', async t => {
  const f = fixture(t);
  const single = await f.judge('creation', accountId, create);
  single.record({...create, phase: 'decided', requestId});
  single.record({...create, id: targetId, phase: 'verified', requestId});
  const whole = await f.judge('managed', null, {...create, accountId});
  whole.record({...create, id: targetId, phase: 'verified', requestId: '9002'});
  assert.deepEqual(f.calls.map(({event}) => [event.action, event.requestId, event.subjectId]),
    [['create', requestId, undefined], ['create', '9002', targetId]]);
  assert.notEqual(f.calls[0].event.id, f.calls[1].event.id);
});

test('维持使用对应预测，无模型评估时只摘要同期读数，不上传本地外推或私有文本', async t => {
  const f = fixture(t);
  const hold = {action: 'hold', edition: 'standard', index: null};
  const ticket = await f.judge('creation', accountId, hold);
  ticket.record({...hold, phase: 'hold', requestId});
  const {event} = f.calls[0];
  assert.deepEqual([event.action, event.expectedSpendFen, event.expectedOrders], ['hold', 4200, 2]);
  const otherTicket = await f.judge('managed', null, {...hold, edition: 'mixed'}, null);
  otherTicket.record({action: 'hold', phase: 'hold', reason: '内部独立判断'});
  const row = f.calls[1];
  assert.equal(row.decision.forecastSource, 'baseline');
  assert.equal(row.event.reason, '整场同期消耗 24.00 元，企业乙实单 1 单。');
  assert.ok(!('expectedSpendFen' in row.event) && !('expectedOrders' in row.event));
});

test('手工回执、未判断、中止、缺失核算、演示和判断期间撤权都不通知', async t => {
  const f = fixture(t);
  const record = {action: 'observe', phase: 'observed', reason: '本场观察'};
  const noModel = f.begin('analysis', null, 'room');
  await noModel.compare(observe);
  noModel.record(record);
  for (const phase of ['skipped', 'failed', 'unconfirmed']) {
    const ticket = await f.judge('analysis', null, observe);
    ticket.record({...record, phase});
  }
  const pending = await f.judge('analysis', null, observe);
  f.service.receipt({...receipt, source: 'manual'});
  pending.record(record);
  assert.equal(f.calls.length, 0);
  for (const options of [{demo: true}, {changes: {costBasis: null}}, {changes: {ordersPartial: true}},
    {changes: {learningKey: null}}]) {
    const next = fixture(t, options);
    (await next.judge('analysis', null, observe)).record(record);
    assert.deepEqual(next.calls, []);
  }
  for (const id of [accountId, null]) {
    const next = fixture(t);
    const ticket = await next.judge('managed', id, {...pause, accountId});
    next.service.observe({...next.view, controlAccountIds: [id ? other : accountId]});
    ticket.record({...pause, phase: 'decided', requestId});
    assert.deepEqual(next.calls, []);
  }
});

test('事务回滚不通知，重试只通知一次，回调改写和异常不改变后续回执', async t => {
  const f = fixture(t, {notify(decision, session) {
    decision.forecast.chosen.orders = -1;
    session.accountIds.length = 0;
    throw new Error('上传队列不可用');
  }});
  const ticket = await f.judge('managed', accountId, pause);
  const row = {...pause, requestId, phase: 'decided'};
  f.db.exec(`CREATE TEMP TRIGGER refuse_request BEFORE INSERT ON learning_log WHEN NEW.kind = 'request'
    BEGIN SELECT RAISE(ABORT, '写入失败'); END`);
  ticket.record(row);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.store.list('decision'), []);
  f.db.exec('DROP TRIGGER refuse_request');
  ticket.record(row);
  ticket.record({...row, phase: 'verified'});
  assert.equal(f.calls.length, 1);
  const saved = f.store.get('decision', f.calls[0].event.id);
  assert.equal(saved.phase, 'verified');
  assert.deepEqual(saved.forecast.chosen, assessment.chosen);
  assert.ok(f.store.get('input', saved.id) && f.store.get('point', saved.pointId));
});

test('拒绝非首版、非内置、跨场、缺失目标对象及不合规字段', async t => {
  const f = fixture(t);
  const ticket = await f.judge('managed', accountId, pause);
  ticket.record({...pause, requestId, phase: 'decided'});
  const [{decision, session}] = f.calls;
  for (const patch of [{kind: 'manual'}, {sourceUnknown: true}, {phase: 'failed'}, {phase: 'skipped'},
    {recordedAt: decision.decidedAt + 1}, {judgedAt: null}, {initialAction: null}, {targetId: null}, {accountId: '888'},
    {id: '123'}, {model: 'sk-private'}, {targetOrders: null}, {next: true}, {initialReason: '私有客户资料'},
    {forecast: {chosen: {orders: 0}}}]) {
    assert.equal(desktopEvent({...decision, ...patch}, session), null);
  }
  for (const patch of [{manual: true}, {manualMark: true}, {binding: 'b'.repeat(64)}, {roomId: '1234'},
    {accountIds: [accountId, accountId]}, {complete: false}, {identified: false}, {ordersPartial: true}]) {
    assert.equal(desktopEvent(decision, {...session, ...patch}), null);
  }
});
