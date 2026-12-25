import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createExpertAudit, expertAuditAccess, expertEvents, withExpertAudit} from '../core/src/company/expert-audit.mjs';
import {createExpertCall} from '../core/src/company/expert-call.mjs';
import {expertResult} from '../core/src/company/expert-use.mjs';

const at = Date.UTC(2026, 11, 23), roomId = '900000000701', requestId = '900000000000000702';
const ids = ['386000123456', '386000123457'];
const access = expertAuditAccess({health: {knowledgeAccountIds: ids}, controlAccountIds: ids,
  accounts: ids.map(accountId => ({accountId}))});
const selected = {version: 'a'.repeat(64), items: [{token: 'b'.repeat(16), code: 'speed', source: 'c'.repeat(16)}]};
const reply = {text: '本轮分析原文', expertUse: [{token: selected.items[0].token, status: 'used', basis: 'pace'}],
  [Symbol.for('ai-ocean.expert-proof')]: 'd'.repeat(64)};
const {usage} = expertResult(reply, selected);
const impact = {rules: ['pace', 'delay', 'budget', 'cooldown', 'scale', 'cost', 'object', 'restart'],
  outcome: 'blocked', initial: 'enable', final: 'hold'};
const event = {kind: 'managed', at, roomId, phase: 'returned', model: 'returned', round: 'e'.repeat(16),
  action: 'hold', reason: 'referenced', usage, outcome: 'hold'};

function begin() {
  const audit = createExpertCall({kind: 'managed', roomId, clock: () => at, history: true});
  audit.select({}, selected, selected);
  audit.request();
  audit.returned(reply);
  audit.feedback(usage);
  return audit;
}

test('规则影响在调用时复制，只保留白名单字段，不改写回执、原有动作或执行状态', () => {
  const log = createExpertAudit({access, store: null});
  const audit = log.run(begin);
  const input = {...structuredClone(impact), details: reply.text, accountId: ids[0]};
  input.rules.note = roomId;
  audit.impact(input);
  input.rules[0] = '错误';
  input.final = 'pause';
  audit.finish('decided', at, {action: 'enable'});
  assert.deepEqual(log.read().events, []);
  audit.finish('hold', at, {action: 'hold', outcome: 'hold'});
  audit.impact({...impact, outcome: 'review'});
  audit.finish('verified', at, {action: 'enable', outcome: 'verified', requestId});
  const {events} = log.read();
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].impact, impact);
  assert.partialDeepStrictEqual(events[0], {action: 'hold', phase: 'returned', usage, outcome: 'hold'});
  assert.equal(events[0].requestTail, undefined);
  for (const secret of [ids[0], roomId, reply.text, requestId]) assert.ok(!JSON.stringify(events).includes(secret));
  events[0].impact.rules.length = 0;
  assert.deepEqual(log.read().events[0].impact, impact);
});

test('不完整、越界或不可读的影响字段不进入记录，保留原有审计且不调用取值器', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  let reads = 0;
  const unreadable = Object.defineProperty({...impact}, 'final', {get() { reads++; return 'hold'; }});
  const rules = Object.defineProperty(['cost'], 0, {get() { reads++; return 'cost'; }});
  for (const bad of [null, revoked.proxy, {}, Object.create(impact), unreadable, {...impact, rules},
    ...[[], ['speed'], ['cost', 'cost'], ['pace', '任意原文'], ['object', 1], ['__proto__'], 'cost',
      Array(1), Array(1_000_000), [revoked.proxy]].map(rules => ({...impact, rules})),
    {...impact, initial: 'observe'}, {...impact, final: 'bid'}, {...impact, outcome: 'verified'}]) {
    const log = createExpertAudit({access, store: null});
    const audit = log.run(begin);
    assert.doesNotThrow(() => audit.impact(bad));
    audit.finish('hold', at, {action: 'hold', outcome: 'hold'});
    const [entry] = log.read().events;
    assert.ok(!Object.hasOwn(entry, 'impact'));
    assert.deepEqual(entry.usage, usage);
  }
  assert.equal(reads, 0);
});

test('未引用、未发送、只读和已撤权的回调不能形成托管规则影响，送达和执行凭证独立核验', () => {
  for (const change of [{kind: 'analysis'}, {kind: 'creation'}, {model: 'not_sent'}, {model: 'failed'},
    {round: undefined, model: 'not_sent'}, {round: undefined, reason: 'control'},
    {reason: 'control', usage: null}, {reason: 'history_off', usage: null}]) {
    const log = createExpertAudit({access, store: null});
    log.record({...event, impact, ...change});
    assert.ok(!Object.hasOwn(log.read().events[0], 'impact'));
  }
  const log = createExpertAudit({access, store: null});
  log.record({...event, impact, outcome: 'verified', usage: {...usage, proof: undefined}});
  const [row] = log.read().events;
  assert.equal(row.outcome, 'unconfirmed');
  assert.equal(row.usage.proof, undefined);
  assert.deepEqual(row.impact, impact);
  const late = log.run(begin);
  log.clear();
  for (const audit of [late, withExpertAudit(() => null, begin)]) {
    audit.impact(impact);
    audit.finish('hold', at, {action: 'hold', outcome: 'hold'});
  }
  assert.deepEqual(log.read().events, []);
  assert.deepEqual(expertEvents().events, []);
});

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {createLearningStore} = await load('learning-store');
  const {expertDecision} = await load('expert-reference');
  const {backupKnowledge, restoreKnowledge} = await load('knowledge-backup');
  const {createKnowledgeMirror} = await load('knowledge-mirror');
  test(tenant + ' 采用实际托管复核结果，分清本轮拦截、原已维持、减量提示和普通核对', () => {
    const rules = ['pace', 'budget'];
    for (const [action, growth, priorHold, restrict, outcome, initial, final] of [
      ['budget', true, false, true, 'blocked', 'adjust', 'hold'],
      ['create', true, true, true, 'review', 'create', 'hold'],
      ['pause', false, false, true, 'review', 'pause', 'pause'],
      ['enable', true, false, false, 'checked', 'enable', 'enable'],
    ]) {
      const log = createExpertAudit({access, store: null});
      const audit = log.run(begin);
      const result = expertDecision({rules, restrict}, action, growth, priorHold, false);
      audit.impact(result.impact);
      const phase = result.hold ? 'hold' : 'verified';
      audit.finish(phase, at, {action: result.hold ? 'hold' : action, outcome: phase, ...(!result.hold && {requestId})});
      const [row] = log.read().events;
      assert.deepEqual(row.impact, {rules, outcome, initial, final});
      assert.equal(row.outcome, final === 'hold' ? 'hold' : 'verified');
    }
    for (const [action,growth,final] of [['enable',true,'hold'],['hold',false,'hold'],['pause',false,'pause']]) {
      const value = expertDecision({rules,restrict:true},action,growth,false,true,true);
      assert.equal(value.hold,growth);
      assert.deepEqual(value.impact,{rules,outcome:'review',initial:action,final});
    }
    assert.equal(expertDecision({rules, restrict: true}, 'enable', true, false, true).impact, undefined);
  });

  test(tenant + ' 加密日志重开和备份恢复兼容旧记录，读取复验影响字段，按授权范围隔离且重复回调不增写', async t => {
    using db = new DatabaseSync(':memory:');
    const scope = '4'.repeat(64);
    const store = createLearningStore({db, scope});
    const log = createExpertAudit({store, access});
    log.record(event);
    log.record({...event, impact});
    const review = {rules: ['object'], outcome: 'review', initial: 'create', final: 'create'};
    const checked = {rules: ['cost'], outcome: 'checked', initial: 'adjust', final: 'pause'};
    for (const [i, item] of [review, checked, impact].entries()) {
      log.record({...event, usage: {...usage, proof: String(i).repeat(64)}, at: at + i + 1,
        action: item.final, impact: {...item, raw: reply.text}, ...(i === 1 && {outcome: 'verified', requestId})});
    }
    assert.equal(store.sequence(), 4);
    const reopened = createExpertAudit({store: createLearningStore({db, scope}), access});
    const {events, storage} = reopened.read();
    assert.equal(storage, 'local');
    assert.deepEqual(events.map(row => row.impact), [impact, checked, review, undefined]);
    assert.equal(events[1].outcome, 'verified');
    assert.equal(events[1].requestTail, requestId.slice(-8));
    assert.ok(!Object.hasOwn(events[3], 'impact'));
    const stored = store.list('expertAudit');
    for (const secret of [roomId, requestId, reply.text, ...ids]) assert.ok(!JSON.stringify(stored).includes(secret));
    assert.ok(db.prepare('SELECT payload FROM learning_log').all().every(row => !Buffer.from(row.payload).includes('cooldown')));
    assert.deepEqual(createExpertAudit({store, access: 'other'}).read().events, []);
    using mirrorDb = new DatabaseSync(':memory:'), restored = new DatabaseSync(':memory:');
    const mirror = createKnowledgeMirror({db: mirrorDb, now: () => at + 10});
    const send = request => mirror({principal: '8'.repeat(64), administrator: true}, request);
    const sync = {scope, send, signal: t.signal};
    assert.equal((await backupKnowledge({...sync, db})).rows, 4);
    assert.equal((await restoreKnowledge({...sync, db: restored})).rows, 4);
    const restoredStore = createLearningStore({db: restored, scope});
    assert.deepEqual(createExpertAudit({store: restoredStore, access}).read(), {events, storage});
    const {binding} = stored[0];
    store.transaction(() => store.append('expertAudit', 'invalid', {binding, event: {...event, at: at + 4,
      usage: {...usage, proof: '5'.repeat(64)}, impact: {...impact, rules: [reply.text]}}}, at + 4));
    assert.equal(reopened.read().events.length, 5);
    assert.ok(!Object.hasOwn(reopened.read().events[0], 'impact'));
  });
}
