import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {boostReview, boostSummary} from '../orgalpha/src/orgalpha/decision-boost.mjs';
import {createDecisionCapture} from '../orgalpha/src/orgalpha/decision-capture.mjs';
import {createDecisionJournal} from '../orgalpha/src/orgalpha/decision-journal.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {buildOperatorSequences} from '../orgalpha/src/orgalpha/operator-sequences.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const startedAt = Date.parse('2026-12-12T09:00:00+08:00');
const stamp = minute => startedAt + 60_000 * minute;
const endedAt = stamp(100), at = stamp(116);
const id = '740001', awemeId = 'boost_local';
const unit = {objectType: '单元', objectId: '750001', objectName: '投放测试单元', operator: '甲投手', title: '修改'};
const add = (m, number, amount) => ({...unit, at: stamp(m), changes: [
  '新增 起量预约: 起量方案' + number + '：预算：' + amount + '元，生效时间：立即生效']});
const cancel = (m, number) => ({...unit, at: stamp(m), changes: ['取消 起量预约: 起量方案' + number]});
const first = add(40.5, 1, 10000);
const bid = {...unit, at: stamp(42), changes: ['修改 单元出价: 300 -> 320']};

function ledger(t, logs, options = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  createCenterStore(db).directory([{accountId: id, name: null}], startedAt);
  const store = createActivityStore(db);
  const activity = createKnowledgeActivity({db});
  const capture = createDecisionCapture(db, 'orgalpha');
  const journal = createDecisionJournal(db);
  const base = {roomId: '710034', anchorId: '7100000000000000123', awemeId, accountIds: [id],
    company: 'orgalpha', adEligible: true, binding: 'a'.repeat(64), startedAt, status: 'LIVING', endedAt: null};
  store.remember(base, id, {marketing: [unit.objectId, '750002'].map(id => ({id, projectId: '750003', awemeId}))}, stamp(1));
  const settings = {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 80, ordersEnabled: false};
  function observation(m, extra, end) {
    const observedAt = end ? at : stamp(m);
    const adSamples = [{accountId: id, at: observedAt, fen: 150 * m + extra, paid: Math.max(0, m - 42)}];
    const row = {...base, observedAt, adSamples, ...(end && {status: 'END', endedAt})};
    row.orderAnalysis = resolveOrderAnalysis(row, settings, observedAt);
    return row;
  }
  for (let m = 1; m < 100; m++) {
    if (options.empty || options.skip?.includes(m)) continue;
    capture.observe(observation(m, 0, false), stamp(m) + 5000);
    if (m === options.correction) capture.observe(observation(m, 1, false), stamp(m) + 7000);
  }
  const room = {...observation(100, 0, true), mature: true, settled: true, evidenceAt: at};
  const checkpoint = {status: 'ok', through: endedAt - 1, reconciled: stamp(105), last: stamp(105)};
  store.save(room, id, logs, checkpoint);
  store.save(room, id, logs.toReversed(), checkpoint);
  db.exec('PRAGMA query_only=ON');
  const source = activity.decisions(room, new Set([id]), at);
  assert.equal(source.complete, true);
  const facts = journal.windowReadings(room, [], at);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  const input = {room, source, facts, at};
  return {...input, sequences: buildOperatorSequences(input)};
}

test('仅有预约也能按投手分组，逐笔按回传时间取值，首笔前和末笔后只计算整场实测差额', t => {
  const input = ledger(t, [first, add(41.5, 2, '6000.25'), add(42, 3, 2000)]);
  assert.deepEqual(input.sequences, []);
  assert.deepEqual(input.source.events, []);
  const rows = boostReview(input);
  assert.deepEqual(rows, JSON.parse(JSON.stringify(rows)));
  assert.deepEqual(boostReview(input), rows);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.status, 'observed');
  assert.equal(row.count, 3);
  assert.equal(row.reservedFen, 1800025);
  assert.deepEqual(row.reservations.map(r => r.cumulative.through), [stamp(40), stamp(41), stamp(41)]);
  assert.deepEqual(row.before, {from: stamp(30), through: stamp(40), spendFen: 1500, payments: 0});
  assert.deepEqual(row.during, {from: stamp(40), through: stamp(43), spendFen: 450, payments: 1});
  assert.deepEqual(row.after, {from: stamp(43), through: stamp(53), spendFen: 1500, payments: 10});
  assert.doesNotMatch(JSON.stringify(rows), /甲投手|投放测试单元|accountId|objectId|actor|plan|action|budget|orders|binding|requestHash/u);
  const text = boostSummary(rows);
  assert.match(text, /起量预约 3 笔.*18000\.25元.*不计入加预算或实际消耗.*消耗15元、归因付费0次.*归因付费10次.*仅作同期观察/u);
  assert.ok(text.length <= 100);
});

test('六笔合计四万六千元的预约在缺少播中采样时仅留操作过程，绝不用结算总数补算', t => {
  const logs = [10000, 6000, 10000, 4000, 6000, 10000].map((n, i) => add(20 + i, i + 1, n));
  const input = ledger(t, logs, {empty: true});
  const rows = boostReview(input);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reservedFen, 4600000);
  assert.equal(rows[0].status, 'missing');
  assert.equal(rows[0].before, null);
  assert.equal(rows[0].after, null);
  assert.ok(rows[0].reservations.every(r => r.status === 'missing' && r.cumulative === null));
  const text = boostSummary(rows);
  assert.match(text, /起量预约 6 笔.*46000元.*前后采样不足.*仅记录过程/u);
  assert.doesNotMatch(text, /付费|实单|达标|改善|建议/u);
  assert.equal(boostSummary([]), '');
});

test('同秒额外干扰、不同投手、相邻调控和重叠窗口都不能合并成独立观察', t => {
  const input = ledger(t, [first, bid]);
  assert.deepEqual(input.sequences.map(row => row.changes.map(c => c.action)), [['bid']]);
  assert.equal(input.sequences[0].windows[2].status, 'interference');
  assert.equal(boostReview(input)[0].status, 'interference');
  assert.match(boostSummary(boostReview(input)), /干扰.*仅记录过程/u);
  const other = {...first, changes: ['审核状态: 通过']};
  const sameSecond = ledger(t, [other, first]);
  assert.equal(boostReview(sameSecond)[0].status, 'interference');
  for (const row of [{...add(41, 2, 1000), operator: '乙投手'}, add(42.5, 2, 1000), add(56, 2, 1000)]) {
    assert.deepEqual(boostReview(ledger(t, [first, row])).map(g => g.status), ['interference', 'interference']);
  }
  const apart = boostReview(ledger(t, [first, add(75, 2, 1000)]));
  assert.deepEqual(apart.map(g => g.status), ['observed', 'observed']);
});

test('仅按同户同单元同方案唯一匹配取消，保留原预约额，孤立或不唯一的取消不冒充新增', t => {
  const input = ledger(t, [first, cancel(65, 1)]);
  assert.equal(input.source.sequenceMeta.reservations.length, 1);
  assert.deepEqual(input.sequences, []);
  const rows = boostReview(input);
  assert.equal(rows[0].status, 'cancelled');
  assert.equal(rows[0].reservedFen, 1000000);
  assert.equal(rows[0].reservations[0].cancelledAt, stamp(65));
  assert.match(boostSummary(rows), /已取消.*仅记录过程/u);
  for (const row of [cancel(45, 2), {...cancel(45, 1), objectId: '750002'},
    {...add(45, 1, 8000), changes: [add(45, 1, 8000).changes[0].replace('新增', '删除')]}]) {
    const [booking, orphan] = boostReview(ledger(t, [first, row]));
    assert.equal(booking.status, 'interference');
    assert.equal(booking.reservations[0].cancelledAt, undefined);
    assert.equal(orphan.status, 'unmatched');
    assert.equal(orphan.reservedFen, 0);
  }
  const ambiguous = boostReview(ledger(t, [first, add(41, 1, 10000), cancel(45, 1)]));
  assert.equal(ambiguous[1].status, 'unmatched');
  assert.ok(ambiguous[0].reservations.every(r => !r.cancelledAt));
  const isolated = ledger(t, [cancel(45, 1)]);
  delete isolated.room.evidenceAt;
  assert.match(boostSummary(boostReview({...isolated, facts: []})), /取消记录.*未能匹配/u);
  const amount = {...add(50, 1, 10000), changes: [first.changes[0].replace('新增', '删除')]};
  assert.equal(boostReview(ledger(t, [first, amount]))[0].status, 'cancelled');
});

test('旧格式按原有时间和金额重放，同秒其他干扰仍阻断，未接入实单不影响整场归因', t => {
  for (const logs of [[first], [first, {...first, changes: ['审核状态: 通过']}]]) {
    const input = ledger(t, logs);
    const {sequenceMeta} = input.source;
    assert.deepEqual(sequenceMeta.reservations, [{at: first.at, until: first.at + 1000, fen: 1000000}]);
    for (const block of sequenceMeta.blocks) delete block.boost;
    const room = {...input.room, partial: true, dataIssue: 'binding'};
    const [row] = boostReview({...input, room});
    assert.equal(row.status, logs.length === 1 ? 'observed' : 'interference');
    assert.equal(row.reservedFen, 1000000);
    sequenceMeta.inferredReservations = true;
    assert.equal(boostReview({...input, room})[0].status, 'uncertain');
  }
});

test('订正仅阻断受影响窗口，采样缺口、单边采样和下播收尾分别保留原因', t => {
  const input = ledger(t, [first, add(75, 2, 2000)], {correction: 70});
  assert.deepEqual(boostReview(input).map(g => g.status), ['observed', 'corrected']);
  assert.equal(boostReview(ledger(t, [first], {correction: 49}))[0].status, 'corrected');
  const gap = ledger(t, [first], {skip: [44, 45, 46, 47]});
  assert.equal(boostReview(gap)[0].status, 'gap');
  const early = boostReview(ledger(t, [add(5, 2, 5000)]))[0];
  assert.equal(early.status, 'missing');
  assert.equal(early.before, null);
  assert.equal(early.after.spendFen, 1500);
  assert.equal(boostReview(ledger(t, [add(92, 1, 1000)]))[0].status, 'closing');
  const paused = {...input.room, interruptions: [{at: stamp(37), until: stamp(38)}]};
  assert.equal(boostReview({...input, room: paused})[0].status, 'interference');
  const settled = {...input.room, corrected: true, receiptCorrected: true, mature: false};
  const [corrected] = boostReview({...input, room: settled});
  assert.equal(corrected.status, 'corrected');
  assert.equal(corrected.reservations[0].basis, 'preSettlement');
  const late = input.facts.map(p => p.through >= stamp(50) ? {...p, evidenceAt: at} : p);
  assert.equal(boostReview({...input, facts: late})[0].status, 'missing');
});

test('平台自动、归属未知和非立即生效不纳入，跨场次、未来和无效数据不进入摘要', t => {
  const excluded = [{...first, operator: '系统自动'}, {...first, objectId: '99001'},
    {...first, changes: [first.changes[0].replace('立即生效', '明天')]}, add(45, 2, 0)];
  assert.deepEqual(boostReview(ledger(t, excluded)), []);
  const input = ledger(t, [first]);
  const rows = boostReview(input);
  assert.deepEqual(boostReview({...input, at: stamp(104)}), []);
  assert.deepEqual(boostReview({...input, room: {...input.room, company: 'orgbravo'}}), []);
  const cross = input.facts.map(row => ({...row, roomId: '770001'}));
  const [suspect] = boostReview({...input, facts: cross});
  assert.equal(suspect.status, 'uncertain');
  assert.equal(suspect.reservations[0].cumulative, null);
  assert.equal(boostSummary([{...rows[0], reservedFen: '危险文字'}]), '');
  assert.doesNotMatch(boostSummary([{...rows[0], status: '危险文字'}]), /危险文字/u);
});
