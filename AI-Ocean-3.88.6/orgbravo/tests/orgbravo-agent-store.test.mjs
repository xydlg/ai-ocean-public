import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAgentStore} from '../src/orgbravo/agent-store.mjs';

const first = '98100000000000000001', second = '98100000000000000002';
const roomId = '87100000000000000001';
const owner = {principal: 'a'.repeat(64), deviceId: 'desk-a', binding: 'b'.repeat(64), baseline: null};
const other = {principal: 'c'.repeat(64), deviceId: 'desk-b'};

function event(kind, accountIds) {
  return {id: randomUUID(), kind, roomId, accountIds, at: Date.now() - 1000, model: 'test',
    action: 'hold', reason: '实单样本不足，继续观察。', source: 'mcp'};
}

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'td-agent-store-'));
  const path = join(directory, 'center.sqlite');
  let db;
  t.after(() => {
    if (db?.isOpen) db.close();
    rmSync(directory, {recursive: true, force: true});
  });
  return () => {
    if (db?.isOpen) db.close();
    db = new DatabaseSync(path);
    db.exec('PRAGMA trusted_schema=OFF');
    return createAgentStore({db, now: Date.now});
  };
}

test('首次入库保留完整事件和服务端基线，重启重试只按原事件内容判重，冲突不覆盖历史', t => {
  const open = database(t);
  let store = open();
  const decision = {...event('decision', [first, second]), targetCostFen: 1250, targetOrders: 20,
    expectedSpendFen: 5000, expectedOrders: 4, subjectId: '97200000000000000001', requestId: 'req-1'};
  const baseline = {at: decision.at, spendFen: 8900, orders: 6, detail: [{id: first, spendFen: 1000}]};
  const input = {...owner, event: decision, baseline};
  const start = Date.now();
  const {duplicate, row} = store.put(input);
  assert.equal(duplicate, false);
  assert.ok(row.receivedAt >= start && row.receivedAt <= Date.now());
  assert.deepEqual(row, {...decision, ...owner, baseline, receivedAt: row.receivedAt, seq: 1, outcome: null});
  store = open();
  const retry = {...input, event: Object.fromEntries(Object.entries(decision).reverse()),
    deviceId: 'desk-new', binding: 'd'.repeat(64), baseline: {spendFen: 9900}};
  assert.deepEqual(store.put(retry), {duplicate: true, row});
  for (const change of [{reason: '继续观察。'}, {accountIds: [first]}, {expectedOrders: 5}, {source: 'desktop'}]) {
    assert.throws(() => store.put({...input, event: {...decision, ...change}}), {status: 409});
  }
  assert.deepEqual(store.find(owner.principal, decision.id), row);
  assert.deepEqual(store.list({accountIds: [second, first], limit: 1000}), [row]);
});

test('相同事件编号按身份独立存取，完整户组、场次、事件类型和排他序号过滤先于分页', t => {
  const store = database(t)();
  const shared = event('decision', [first]);
  const mine = store.put({...owner, event: shared}).row;
  assert.equal(store.find(other.principal, shared.id), null);
  const theirs = store.put({...owner, ...other, event: {...shared, action: 'observe'}}).row;
  assert.deepEqual(store.find(owner.principal, shared.id), mine);
  assert.deepEqual(store.find(other.principal, shared.id), theirs);
  const experience = store.put({...owner, event: {...event('experience', [first]), referenceId: mine.id}}).row;
  const away = store.put({...owner, event: {...event('decision', [first]), roomId: '87100000000000000002'}}).row;
  const multi = store.put({...owner, event: event('review', [first, second])}).row;
  const hidden = store.put({...owner, event: event('decision', [second])}).row;
  const scope = {accountIds: [first], limit: 10};
  assert.deepEqual(store.list(scope), [away, experience, theirs, mine]);
  assert.deepEqual(store.list({...scope, accountIds: [first, null]}), [away, experience, theirs, mine]);
  assert.deepEqual(store.list({...scope, accountIds: [second]}), [hidden]);
  assert.deepEqual(store.list({...scope, accountIds: [first, second], limit: 2}), [hidden, multi]);
  assert.deepEqual(store.list({...scope, principal: owner.principal, roomId, kind: 'decision', limit: 1}), [mine]);
  assert.deepEqual(store.list({...scope, principal: other.principal}), [theirs]);
  assert.deepEqual(store.list({...scope, principal: ''}), []);
  assert.deepEqual(store.list({...scope, roomId, limit: 2}), [experience, theirs]);
  assert.deepEqual(store.list({...scope, roomId, before: theirs.seq, limit: 2}), [mine]);
  assert.deepEqual(store.list({...scope, before: mine.seq}), []);
  assert.deepEqual(store.list({...scope, accountIds: []}), []);
  assert.throws(() => store.list({limit: 1}), {status: 400});
  for (const limit of [0, -1, 1.5, 1001]) assert.throws(() => store.list({...scope, limit}), {status: 400});
});

test('仅按接收序号提取结果为空的决策，核验和修正按序号持久化且保留原事件', t => {
  const open = database(t);
  let store = open();
  const input = {...owner, event: event('decision', [first])};
  const one = store.put(input).row;
  store.put({...owner, event: event('experience', [first])});
  const two = store.put({...input, ...other}).row;
  store.put({...owner, event: event('review', [second])});
  const three = store.put({...owner, event: {...event('decision', [second]), at: one.at - 1000}}).row;
  assert.deepEqual(store.pending(2), [one, two]);
  const outcome = {status: 'within', through: Date.now(), spendFen: 2000, orders: 2, costPerOrderFen: 1000};
  store.settle(two.seq, {...outcome, status: 'pending'});
  store.settle(one.seq, outcome);
  store = open();
  assert.deepEqual(store.pending(10), [three]);
  assert.deepEqual(store.find(owner.principal, one.id), {...one, outcome});
  const corrected = {...outcome, status: 'corrected', orders: 0, costPerOrderFen: null};
  store.settle(one.seq, corrected);
  store = open();
  assert.deepEqual(store.put(input), {duplicate: true, row: {...one, outcome: corrected}});
  assert.deepEqual(store.find(other.principal, one.id), {...two, outcome: {...outcome, status: 'pending'}});
  assert.deepEqual(store.pending(10), [three]);
});
