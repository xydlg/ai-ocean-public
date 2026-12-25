import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {eventSchema, normalizeEvent} from '../src/orgbravo/agent-event.mjs';
import {maxAccounts, parseServerJson} from '../src/orgbravo/server-config.mjs';

const base = Object.freeze({
  id: 'abcdef00-0000-4000-8000-000000007016', kind: 'decision', roomId: '9007199254740993001',
  accountIds: Object.freeze(['9007199254740993', '9007199254740992']), at: 1_712_345_600_000,
  model: 'openai/gpt-6.3:high', action: 'hold', reason: '整场实单尚未更新，待下一次核算后复查。',
});
const optional = {
  targetCostFen: 5120, targetOrders: 20, expectedSpendFen: 0, expectedOrders: 0,
  subjectId: '9007199254740993002', requestId: 'desk_1:Job-02.a', referenceId: randomUUID(), source: 'desktop',
};

function reject(value) {
  assert.throws(() => normalizeEvent(value), {status: 400, message: /\p{Script=Han}/u});
}

test('事件按固定顺序重新构造，保留完整编号和零预期值，不改动原对象', () => {
  const minimal = normalizeEvent(base);
  assert.notEqual(minimal, base);
  assert.notEqual(minimal.accountIds, base.accountIds);
  assert.deepEqual(minimal, {...base, accountIds: ['9007199254740992', '9007199254740993'], source: 'mcp'});
  const full = {...base, ...optional};
  const bytes = Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(full).reverse())));
  const event = normalizeEvent(parseServerJson(bytes));
  assert.equal(JSON.stringify(event), JSON.stringify({...full, accountIds: minimal.accountIds}));
  assert.deepEqual(normalizeEvent(event), event);
  for (const [key, value] of Object.entries(optional)) {
    assert.deepEqual(normalizeEvent({...base, [key]: value}), {...minimal, [key]: value});
  }
});

test('仅接受约定字段，拒绝自报执行、评分、归因及中心专属字段', () => {
  for (const value of [undefined, null, 1, 'decision', [], {}, Object.create(base)]) reject(value);
  for (const key of Object.keys(base)) {
    const partial = {...base};
    delete partial[key];
    reject(partial);
  }
  for (const key of Object.keys(optional)) {
    reject({...base, [key]: null});
    reject({...base, [key]: undefined});
  }
  for (const field of ['score', 'status', 'executed', 'success', 'deviceId', 'receivedAt', 'outcome', 'orders',
    'spendFen', 'costPerOrderFen', 'through', 'event', 'extra', '__proto__', 'constructor']) {
    reject({...base, [field]: field === 'outcome' ? {status: 'within', orders: 20} : 1});
  }
  reject(Object.defineProperty({...base}, 'score', {value: 100}));
  reject({...base, [Symbol('status')]: 'within'});
});

test('事件与引用仅接受小写 UUID v4，业务请求号只接受约定字符', () => {
  for (const key of ['id', 'referenceId']) {
    for (const value of [base.id.toUpperCase(), base.id.replace('-4', '-5'), base.id.replace('-8', '-c'),
      base.id + '\n', base.id.slice(1), [base.id], 123, '']) reject({...base, [key]: value});
  }
  for (const requestId of ['Z', 'a'.repeat(128)]) assert.equal(normalizeEvent({...base, requestId}).requestId, requestId);
  for (const requestId of ['', 'a'.repeat(129), 1, '请核对', 'a b', 'a/b', 'a\n', ['x']]) reject({...base, requestId});
});

test('房间、对象和户号遵循企业乙完整编号规则，整场户号非空且唯一', () => {
  for (const id of [0, 123, '0', '01', ' 123', '1.0', '1e4', '123…', '１２３', '1'.repeat(33), null]) {
    reject({...base, roomId: id});
    reject({...base, subjectId: id});
    reject({...base, accountIds: [id]});
  }
  const ids = Array.from({length: maxAccounts}, (_, index) => String(index + 1));
  assert.deepEqual(normalizeEvent({...base, accountIds: ids}).accountIds, ids.toSorted());
  for (const accountIds of [[], '1', ['1', '1'], Array(1), [...ids, String(maxAccounts + 1)]]) reject({...base, accountIds});
});

test('时间与目标为正整数，预期非负，拒绝超出安全范围的数，时效留给中心核实', () => {
  for (const field of ['at', 'targetCostFen', 'targetOrders', 'expectedSpendFen', 'expectedOrders']) {
    const minimum = field.startsWith('expected') ? 0 : 1;
    for (const value of [minimum, Number.MAX_SAFE_INTEGER]) assert.equal(normalizeEvent({...base, [field]: value})[field], value);
    for (const value of [minimum - 1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '2', true, 1n]) {
      reject({...base, [field]: value});
    }
  }
});

test('判断依据按 Unicode 字符计数，允许常见模型名，拒绝空白、控制字符与过长文本', () => {
  for (const model of ['GPT-6.3 Astra', 'Qwen/Qwen3-32B', '通义千问', 'a'.repeat(80)]) {
    assert.equal(normalizeEvent({...base, model}).model, model);
  }
  for (const reason of ['  观察　', '稳', '𠀀'.repeat(500), '订单 2 笔，实单成本 17.50 元。', '模型剩余 token 已用完。']) {
    assert.equal(normalizeEvent({...base, reason}).reason, reason.trim());
  }
  reject({...base, model: 'm'.repeat(81)});
  reject({...base, reason: '观'.repeat(501)});
  for (const text of ['', '　 ', '\n', 'a\tb', 'a\r\n', 'a\0b', 'a\u0085b', 'a\u200bb', 'a\u202eb', 'a\u2028b', 'a\ud800b', 42, {}]) {
    reject({...base, model: text});
    reject({...base, reason: text});
  }
});

test('拒绝判断依据或模型名中的明显凭据与链接，错误不回显输入', () => {
  for (const text of ['Authorization: Bearer sample', 'sk-proj-sample', 'access_token=sample', 'api-key: sample',
    'Cookie: sessionid=sample', '密码：sample', '令牌 sample', 'https://sample.invalid', 'ＨＴＴＰＳ：／／sample.invalid',
    'www.sample.cn', 'sample.com/path', 't.co/sample', 'ftp://sample', 'eyJsample.eyJtest.signature',
    '-----BEGIN PRIVATE KEY-----', 'token: sample', '{"token":"sample"}']) {
    for (const field of ['model', 'reason']) {
      assert.throws(() => normalizeEvent({...base, [field]: text}), error =>
        error.status === 400 && !error.message.includes('sample') && /\p{Script=Han}/u.test(error.message));
    }
  }
});

test('MCP 可序列化的事件 Schema 与规范化字段、枚举和界限一致', () => {
  const schema = JSON.parse(JSON.stringify(eventSchema));
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, Object.keys(base));
  const {properties} = schema;
  const full = normalizeEvent({...base, ...optional});
  assert.deepEqual(Object.keys(properties), Object.keys(full));
  assert.equal(properties.source.default, 'mcp');
  for (const [field, allowed] of Object.entries({kind: ['decision', 'experience', 'review'], source: ['mcp', 'desktop'],
    action: ['observe', 'hold', 'enable', 'pause', 'adjust', 'budget', 'bid', 'create']})) {
    assert.deepEqual(properties[field].enum, allowed);
    for (const value of allowed) assert.equal(normalizeEvent({...base, [field]: value})[field], value);
    for (const value of ['unknown', allowed[0].toUpperCase(), [allowed[0]]]) reject({...base, [field]: value});
  }
  assert.deepEqual(properties.accountIds.items, properties.roomId);
  assert.equal(properties.accountIds.uniqueItems, true);
  assert.equal(properties.accountIds.minItems, 1);
  assert.equal(properties.accountIds.maxItems, maxAccounts);
  assert.equal(properties.model.maxLength, 80);
  assert.equal(properties.reason.maxLength, 500);
  for (const field of ['at', 'targetCostFen', 'targetOrders', 'expectedSpendFen', 'expectedOrders']) {
    assert.equal(properties[field].type, 'integer');
    assert.equal(properties[field].minimum, field.startsWith('expected') ? 0 : 1);
    assert.equal(properties[field].maximum, Number.MAX_SAFE_INTEGER);
  }
  for (const field of ['id', 'referenceId', 'roomId', 'subjectId', 'requestId', 'reason', 'model']) {
    for (const flags of ['', 'u']) assert.match(full[field], new RegExp(properties[field].pattern, flags));
  }
  assert.match('CPA 预估 5.40 元', new RegExp(properties.reason.pattern));
  assert.match('通义千问', new RegExp(properties.model.pattern));
});
