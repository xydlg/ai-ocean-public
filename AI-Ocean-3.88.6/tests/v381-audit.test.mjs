import assert from 'node:assert/strict';
import test from 'node:test';
import {clearExpertEvents, expertEvents, recordExpert} from '../core/src/company/expert-audit.mjs';
import {expertResult} from '../core/src/company/expert-use.mjs';

const at = Date.UTC(2026, 11, 22);
const version = 'a'.repeat(64), proof = 'b'.repeat(64);
const item = {token: 'a1'.repeat(8), code: 'delay', source: 'f'.repeat(16), status: 'used', basis: 'cost'};
const event = {kind: 'managed', at, phase: 'returned', action: 'pause', usage: {version, items: [item], proof}};

test.beforeEach(clearExpertEvents);
test.after(clearExpertEvents);

test('真实专家反馈只记录白名单字段，写入和读取都不共享可变对象', () => {
  const raw = {text: '原始回复', expertUse: [{token: item.token, status: 'used', basis: 'cost'}],
    [Symbol.for('ai-ocean.expert-proof')]: proof};
  const {usage} = expertResult(raw, {version, items: [{...item, level: 'risk', company: '企业乙'}]});
  usage.roomId = '直播间';
  usage.items[0].accountId = '广告户';
  usage.items[0].original = raw;
  usage.self = usage;
  recordExpert({...event, usage, text: '经验原文', raw});
  usage.proof = '';
  usage.items[0].status = 'ignored';
  usage.items.length = 0;
  const snapshot = expertEvents();
  assert.deepEqual(snapshot, {events: [event]});
  snapshot.events[0].phase = 'failed';
  snapshot.events[0].usage.items[0].code = 'budget';
  snapshot.events[0].usage.items.pop();
  snapshot.events.length = 0;
  assert.deepEqual(expertEvents(), {events: [event]});
});

test('缺少模型反馈保持未知，非法动作、请求摘要和来源不进入记录', () => {
  const {usage} = expertResult({text: '回复'}, {version, items: [{token: item.token, code: 'cost'}]});
  usage.proof = proof + '\n';
  usage.items[0].source = [item.source];
  recordExpert({kind: 'analysis', at, phase: 'skipped', usage, action: '任意文本'});
  assert.deepEqual(expertEvents(), {events: [{kind: 'analysis', at, phase: 'skipped', action: null,
    usage: {version, items: [{token: item.token, code: 'cost', status: 'unknown', basis: 'none'}]}}]});
});

test('无经验、异常输入及不完整或重复的条目不会中断调用或形成采纳记录', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const input of [null, undefined, revoked.proxy, {get usage() { throw new Error('不可读'); }},
    {...event, at: NaN}, {...event, at: 0}, {...event, at: -1}, {...event, at: String(at)}, {...event, at: Number.MAX_SAFE_INTEGER},
    {...event, kind: 'other'}, {...event, phase: 'sent'}, Object.create(event)]) {
    assert.doesNotThrow(() => recordExpert(input));
  }
  for (const usage of [null, revoked.proxy, {version: 'A'.repeat(64), items: [item]}, {version: [version], items: [item]},
    {version, items: []}, {version, items: [item, item]}, {version, items: [item, null]},
    {version, items: Array(1000000)}, {version, items: [revoked.proxy]}]) {
    assert.doesNotThrow(() => recordExpert({...event, usage}));
  }
  for (const invalid of [{token: item.token + 'a'}, {token: [item.token]}, {code: 'other'}, {status: 'yes'},
    {basis: 'none'}, {basis: '其他依据'}, {get token() { throw new Error('不可读'); }}]) {
    const row = Object.defineProperties({...item}, Object.getOwnPropertyDescriptors(invalid));
    assert.doesNotThrow(() => recordExpert({...event, usage: {version, items: [row]}}));
  }
  assert.deepEqual(expertEvents(), {events: []});
  recordExpert(event);
  assert.deepEqual(expertEvents(), {events: [event]});
});

test('请求摘要或本轮令牌可识别重复回调，独立轮次、不同阶段和清空后的记录互不影响', () => {
  const items = [item, {...item, token: '2'.repeat(16), code: 'speed', status: 'ignored', basis: 'none'},
    {...item, token: '3'.repeat(16), code: 'object', status: 'conflict', basis: 'data'}];
  const other = {...event, at: at + 1, usage: {...event.usage, proof: 'c'.repeat(64)}};
  const failed = {...event, at: at + 2, phase: 'failed'};
  const creation = {kind: 'creation', at: at + 3, phase: 'returned', action: 'create', usage: {version, items}};
  for (const row of [event, other, failed, creation]) recordExpert(row);
  recordExpert({...event, at: at + 4});
  recordExpert({...creation, at: at + 5, usage: {version, items: items.toReversed()}});
  assert.deepEqual(expertEvents(), {events: [creation, failed, other, event]});
  clearExpertEvents();
  assert.deepEqual(expertEvents(), {events: []});
  recordExpert(creation);
  assert.deepEqual(expertEvents(), {events: [creation]});
});

test('只保留最近 100 次有效记录，淘汰同步释放去重键', () => {
  for (let i = 0; i < 1000; i++) {
    recordExpert({...event, at: at + i, usage: {...event.usage, proof: i.toString(16).padStart(64, '0')}});
  }
  assert.deepEqual(expertEvents().events.map(row => row.at), Array.from({length: 100}, (_, i) => at + 999 - i));
  recordExpert({...event, at: at + 1000, usage: {...event.usage, proof: '0'.repeat(64)}});
  assert.equal(expertEvents().events[0].at, at + 1000);
  assert.equal(expertEvents().events.length, 100);
});
