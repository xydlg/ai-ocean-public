import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';

const scope = 'f'.repeat(64);
const at = Date.UTC(2026, 11, 22, 7);
const roomId = '384123450001';
const requestId = '123456789012345678901';
const version = 'c'.repeat(64), proof = 'd'.repeat(64);
const items = ['used', 'ignored', 'conflict'].map((status, i) => ({
  token: String(i).repeat(16), code: ['cost', 'speed', 'delay'][i], source: String(i + 4).repeat(16),
  status, basis: ['cost', 'none', 'data'][i],
}));
const receipt = {kind: 'managed', phase: 'returned', action: 'pause', at, model: 'returned', round: 'a'.repeat(16),
  reason: 'referenced', roomId, outcome: 'verified', requestId, usage: {version, proof, items}};
function missing(i) {
  return {kind: 'analysis', phase: 'failed', outcome: 'blocked', at: at + i, model: 'not_sent', roomId,
    reason: 'history_off', round: i.toString(16).padStart(16, '0'), usage: null};
}

const load = (company, name) => import('../' + company + '/src/' + company + '/' + name + '.mjs');
for (const company of ['orgbravo', 'orgalpha']) {
  const {createExpertAudit, expertAuditAccess, expertEvents, expertRecorder, recordExpert, withExpertAudit} = await load(company, 'expert-audit');
  const {createLearningStore} = await load(company, 'learning-store');
  const {backupKnowledge, restoreKnowledge} = await load(company, 'knowledge-backup');
  const {createKnowledgeMirror} = await load(company, 'knowledge-mirror');
  const ids = ['38400123456', '38400123457'];
  const state = {health: {knowledgeAccountIds: ids}, accounts: ids.map(accountId => ({accountId})), controlAccountIds: ids};
  const access = expertAuditAccess(state);

  test(company + ' 审计仅写脱敏字段，重启及知识库增量备份恢复后保留逐项自报、请求摘要和操作尾号', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'audit-384-'));
    t.after(() => rm(directory, {recursive: true, force: true, maxRetries: 4}));
    const file = join(directory, 'learning.sqlite');
    using center = new DatabaseSync(':memory:');
    const mirror = createKnowledgeMirror({db: center, now: () => at});
    const send = request => mirror({principal: '8'.repeat(64), administrator: true}, request);
    const sync = {scope, send, signal: t.signal};
    let expected;
    {
      using db = new DatabaseSync(file);
      const store = createLearningStore({db, scope});
      const audit = createExpertAudit({store, access});
      const input = structuredClone(receipt);
      input.raw = '测试模型原文';
      input.usage.items[0].accountId = ids[0];
      input.usage.items[0].content = '原始经验';
      audit.run(() => recordExpert(input));
      input.usage.items[0].status = 'ignored';
      audit.record(input);
      assert.equal(store.sequence(), 1);
      const {events: [event], storage} = audit.read();
      assert.equal(storage, 'local');
      assert.match(event.room, /^[0-9a-f]{16}$/u);
      const {roomId: omittedRoom, requestId: omittedRequest, ...safe} = receipt;
      assert.deepEqual(event, {...safe, room: event.room, requestTail: omittedRequest.slice(-8)});
      event.usage.items.length = 0;
      assert.deepEqual(audit.read().events[0].usage.items, items);
      const records = store.list('expertAudit', {versions: true});
      assert.equal(records.length, 1);
      const row = db.prepare('SELECT * FROM learning_log').get();
      assert.equal(row.room, '');
      for (const secret of [...ids, omittedRoom, omittedRequest, '测试模型原文', '原始经验']) {
        assert.ok(!JSON.stringify(records).includes(secret));
        assert.ok(!JSON.stringify(row).includes(secret));
      }
      for (const secret of [version, proof, receipt.round]) assert.ok(!Buffer.from(row.payload).includes(secret));
      assert.partialDeepStrictEqual(await backupKnowledge({...sync, db}), {rows: 1, pending: false});
    }
    {
      using db = new DatabaseSync(file);
      const store = createLearningStore({db, scope});
      const audit = createExpertAudit({store, access});
      audit.record(receipt);
      assert.equal(store.sequence(), 1);
      audit.record(missing(1));
      audit.record({...receipt, kind: 'creation', action: 'create', round: 'e'.repeat(16), at: at + 2,
        phase: 'skipped', model: 'not_sent', reason: 'reference_changed', outcome: 'blocked',
        usage: {version, proof, items: [items[0]]}});
      expected = audit.read();
      const [skipped, off, verified] = expected.events;
      assert.equal(skipped.usage.proof, undefined);
      assert.equal(skipped.usage.items[0].status, 'unknown');
      assert.equal(off.usage, null);
      assert.equal(off.reason, 'history_off');
      assert.equal(off.outcome, 'blocked');
      assert.equal(off.room, verified.room);
      assert.equal(verified.outcome, 'verified');
      assert.deepEqual(verified.usage, receipt.usage);
      const result = await backupKnowledge({...sync, db});
      assert.partialDeepStrictEqual(result, {rows: 3, pending: false});
      assert.deepEqual(await backupKnowledge({...sync, db}), result);
    }
    using restored = new DatabaseSync(':memory:');
    assert.partialDeepStrictEqual(await restoreKnowledge({...sync, db: restored}), {rows: 3, pending: false});
    const audit = createExpertAudit({store: createLearningStore({db: restored, scope}), access});
    assert.deepEqual(audit.read(), expected);
  });

  test(company + ' 并行设备、授权户组和撤权前已发起的回调互相隔离', async () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope});
    const reversed = ids.toReversed();
    assert.equal(expertAuditAccess({health: {knowledgeAccountIds: reversed}, accounts: state.accounts.toReversed(),
      controlAccountIds: reversed}), access);
    const first = createExpertAudit({store, access});
    const second = createExpertAudit({store, access: expertAuditAccess({...state, controlAccountIds: [ids[0]]})});
    const other = createExpertAudit({store: createLearningStore({db, scope: '1'.repeat(64)}), access});
    await Promise.all([first, second, other].map((audit, i) => audit.run(async () => {
      await tick();
      recordExpert(missing(i + 1));
    })));
    const rows = [first, second, other].map(audit => audit.read().events);
    assert.deepEqual(rows.map(group => group.map(row => row.at)), [[at + 1], [at + 2], [at + 3]]);
    assert.equal(new Set(rows.map(([row]) => row.room)).size, 3);
    const late = first.run(expertRecorder);
    first.clear();
    late(receipt);
    assert.deepEqual(first.read().events, []);
    withExpertAudit(() => undefined, () => recordExpert(receipt));
    assert.deepEqual(expertEvents(), {events: []});
    assert.deepEqual(createExpertAudit({store, access}).read().events, rows[0]);
    const otherCompany = company === 'orgbravo' ? 'orgalpha' : 'orgbravo';
    const {createLearningStore: open} = await load(otherCompany, 'learning-store');
    assert.deepEqual(createExpertAudit({store: open({db, scope}), access}).read().events, []);
  });

  test(company + ' 按授权范围只解密最近 100 项，异常字段不留存，写入失败时保留本次记录且不影响调用', () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope});
    const audit = createExpertAudit({store, access});
    for (const change of [{round: '本轮原文'}, {reason: '原始理由'}, {model: '自定义'}, {reason: 'referenced'},
      {usage: {version, items: []}}]) audit.record({...missing(0), ...change});
    assert.equal(store.sequence(), 0);
    for (let i = 1; i <= 110; i++) audit.record(missing(i));
    assert.equal(store.sequence(), 110);
    db.exec('UPDATE learning_log SET payload=zeroblob(32) WHERE seq=1');
    const snapshot = createExpertAudit({store, access}).read();
    assert.equal(snapshot.storage, 'local');
    assert.deepEqual(snapshot.events.map(row => row.at), Array.from({length: 100}, (_, i) => at + 110 - i));
    db.exec('PRAGMA query_only=ON');
    assert.doesNotThrow(() => audit.record(missing(111)));
    assert.equal(db.isTransaction, false);
    const result = audit.read();
    assert.equal(result.storage, 'memory');
    assert.equal(result.events.length, 100);
    assert.equal(result.events[0].at, at + 111);
    assert.equal(createExpertAudit({store, access}).read().events[0].at, at + 110);
    audit.clear();
    assert.deepEqual(audit.read().events, []);
  });

  test(company + ' 写锁冲突不等待，超时设置复原，最多补存最近 100 条暂存事件且撤权即取消', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'audit-lock-384-'));
    t.after(() => rm(directory, {recursive: true, force: true, maxRetries: 4}));
    const file = join(directory, 'learning.sqlite');
    using db = new DatabaseSync(file);
    using other = new DatabaseSync(file);
    const store = createLearningStore({db, scope});
    const audit = createExpertAudit({store, access});
    const timeout = () => db.prepare('PRAGMA busy_timeout').get().timeout;
    db.exec('PRAGMA busy_timeout=2500');
    other.exec('BEGIN EXCLUSIVE');
    const start = performance.now();
    audit.record(missing(1));
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 500, '等待写锁 ' + elapsed + ' 毫秒');
    const readStart = performance.now();
    assert.equal(audit.read().storage, 'memory');
    const readTime = performance.now() - readStart;
    assert.ok(readTime < 500, '等待排他锁 ' + readTime + ' 毫秒');
    assert.equal(timeout(), 2500);
    assert.equal(db.isTransaction, false);
    other.exec('ROLLBACK');
    other.exec('BEGIN IMMEDIATE');
    for (let i = 2; i <= 105; i++) audit.record(missing(i));
    const pending = audit.read();
    assert.equal(pending.storage, 'memory');
    assert.deepEqual(pending.events.map(row => row.at), Array.from({length: 100}, (_, i) => at + 105 - i));
    other.exec('ROLLBACK');
    assert.equal(audit.read().storage, 'memory');
    assert.equal(store.sequence(), 0);
    audit.record(missing(106));
    assert.equal(timeout(), 2500);
    assert.equal(store.sequence(), 101);
    assert.equal(audit.read().storage, 'local');
    assert.equal(createExpertAudit({store, access}).read().events[0].at, at + 106);
    other.exec('BEGIN IMMEDIATE');
    audit.record(missing(107));
    assert.equal(audit.read().storage, 'memory');
    audit.clear();
    other.exec('ROLLBACK');
    audit.record(missing(108));
    assert.equal(store.sequence(), 101);
    assert.equal(timeout(), 2500);
  });
}
