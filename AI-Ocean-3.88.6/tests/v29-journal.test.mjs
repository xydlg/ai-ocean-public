import assert from 'node:assert/strict';
import test from 'node:test';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {createOperatorCatalog} from '../orgbravo/src/orgbravo/operator-catalog.mjs';
import {createDecisionJournal} from '../orgbravo/src/orgbravo/decision-journal.mjs';
import {createDecisionJournal as adJournal} from '../orgalpha/src/orgalpha/decision-journal.mjs';
import {applyDecisionContext} from '../orgbravo/src/orgbravo/decision-context.mjs';

const start = Date.parse('2026-12-02T12:00:00+08:00');
const day = 86400000;
const history = (t, index, negative) => {
  const ledger = episodeLedger(t, {startedAt: start + index * day, roomId: String(96781000 + index),
    samples: [[29, 100, 0], [32, 240, 1], [34, 500, 1], [36, 750, 1], [39, 1100, 2], [41, 1120, 2],
      [51, negative ? 3120 : 1720, negative ? 2 : 4]]});
  const {room, at} = ledger.read();
  const catalog = createOperatorCatalog(ledger);
  catalog.record([room], at);
  const read = () => ledger.db.prepare('SELECT * FROM knowledge_decision_history WHERE roomId=?').get(room.roomId);
  const saved = read();
  const {records, holds} = JSON.parse(saved.payload);
  return {ledger, catalog, room, at, read, saved, records, holds, availableAt: saved.availableAt};
};
const copy = room => ({...room, nextCheck: '复核。', operatorSummary: '保留。'});

test('实库复盘逐笔封存，重复扫描、临时待核和跨企业读取均不改变凭据', t => {
  const {ledger, catalog, room, at, read, saved, records} = history(t, 1, true);
  assert.equal(records.length, 1);
  assert.equal(records[0].grade.level, 'negative');
  assert.equal(records[0].steps[0].cumulative.orders, 2);
  assert.deepEqual(records[0].steps[0].windows.map(w => w.minutes), [3, 5, 10]);
  assert.doesNotMatch(saved.payload, /合成投手|合成广告|合成业务姓名|operatorName|accountId|targetId|anchorName/);
  catalog.record([room], at + 1);
  catalog.record([{...room, complete: false, pendingReason: 'scope'}], at + 2);
  assert.deepEqual(read(), saved);
  const row = copy(room);
  adJournal(ledger.db).decorate([row], at + 3);
  assert.equal(row.operatorSummary, '保留。');
  catalog.decorate([row], at + 3);
  assert.match(row.operatorSummary, /共 1 组操作.*降价380→360元.*风险反例/u);
  assert.match(row.nextCheck, /已回传|降价前约10分钟/u);
  ledger.db.prepare("UPDATE knowledge_decision_history SET payload='{}'").run();
  const damaged = copy(room);
  catalog.decorate([damaged], at + 4);
  assert.equal(damaged.operatorSummary, '保留。');
  catalog.record([room], at + 5);
  assert.equal(read().payload, saved.payload);
});

test('复盘不能使用开场后才可见的记录，修订或广告户变化时停止使用旧读数，补注收尾立即生效', t => {
  const {ledger, catalog, room, at, availableAt} = history(t, 2, false);
  const ref = {...room, roomId: '9977123', status: 'LIVING', startedAt: availableAt + 1};
  const summary = (r, reference) => {
    const candidate = copy(r);
    catalog.decorate([candidate], at + day, reference);
    return candidate.operatorSummary;
  };
  assert.match(summary(room, ref), /单组支持/u);
  assert.equal(summary(room, {...ref, startedAt: availableAt}), '保留。');
  assert.equal(summary(room, {...ref, binding: 'changed'}), '保留。');
  assert.equal(summary({...room, accountIds: room.accountIds.slice(1)}, ref), '保留。');
  assert.equal(summary({...room, seal: 'changed'}, ref), '保留。');
  const [{id}] = catalog.reviewEpisodes(room, at, at + 1);
  catalog.annotate(room, {roomId: room.roomId, episodeId: id, code: 'closing', updatedAt: 0}, at + 10);
  const now = summary(room, null);
  assert.match(now, /收尾/u);
  assert.doesNotMatch(now, /支持|风险反例|降价380/u);
  assert.match(summary(room, ref), /单组支持/u);
  const journal = createDecisionJournal(ledger.db);
  const waiting = {...room, roomId: '90122', pendingReason: 'scope'};
  journal.defer(waiting, at + day);
  assert.equal(ledger.db.prepare("SELECT status FROM knowledge_decision_history WHERE roomId='90122'").get().status, 'scope');
});

test('同户组同阶段的历史支持与反例按已知日期去重，不倒用本场及其后记录', t => {
  const sessions = [history(t, 1, false), history(t, 2, true), history(t, 3, true), history(t, 4, false)];
  sessions[2].availableAt = sessions[3].room.startedAt;
  const entries = sessions.map(row => ({...row, room: copy(row.room)}));
  entries[1].records.push(structuredClone(entries[1].records[0]));
  applyDecisionContext(entries, 'orgbravo');
  assert.doesNotMatch(entries[0].room.nextCheck, /更早/u);
  assert.match(entries[1].room.nextCheck, /共1天，改善1天、走弱0天/u);
  assert.match(entries[3].room.nextCheck, /共2天，改善1天、走弱1天/u);
});

test('同一场订正待核期间临时断读，已留存的整组操作不被空页覆盖', t => {
  const {ledger, room, at, records} = history(t, 5, true);
  const journal = createDecisionJournal(ledger.db);
  const pending = {...room, mature: false, corrected: true};
  const input = {room: pending, evidence: pending, facts: [], availableAt: at, at: at + 1};
  const prior = () => ledger.db.prepare('SELECT * FROM knowledge_decision_history WHERE roomId=?').get(room.roomId);
  journal.record({...input, sequences: records.map(r => r.episode), source: {complete: true, events: [], interference: []}});
  const stored = prior();
  assert.equal(stored.status, 'pending');
  assert.equal(JSON.parse(stored.payload).records.length, 1);
  journal.record({...input, at: at + 2, sequences: [], source: {complete: false, events: [], interference: []}});
  assert.deepEqual(prior(), stored);
  const revised = {...pending, seal: 'b'.repeat(64), orderCount: pending.orderCount + 1};
  journal.record({...input, room: revised, evidence: revised, at: at + 3, sequences: [],
    source: {complete: false, events: [], interference: []}});
  assert.deepEqual(prior(), stored);
  const nonmatching = {...revised, episodes: records.map(r => r.episode)};
  journal.study([nonmatching], at + day);
  assert.equal(nonmatching.decisionNotes, undefined);
  const reference = {...pending, status: 'LIVING', startedAt: at + 3};
  const row = {...pending, episodes: records.map(r => r.episode)};
  journal.study([row], at + day, reference);
  assert.equal(row.decisionNotes, undefined);
});
