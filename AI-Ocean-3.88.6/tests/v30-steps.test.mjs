import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {decisionProcess, decisionSteps} from '../core/src/company/decision-steps.mjs';
import {gradeDecision} from '../core/src/company/decision-grade.mjs';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {buildOperatorSequences} from '../orgbravo/src/orgbravo/operator-sequences.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {createOperatorCatalog} from '../orgalpha/src/orgalpha/operator-catalog.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';

const startedAt = Date.parse('2026-12-07T08:00:00+08:00');
const stamp = m => startedAt + m * 60_000;
const moves = [40, 42, 46];
const samples = Array.from({length: 70}, (_, i) => [i + 1, (i + 1) * 100, i + 1]);

function orgbravo(t, points) {
  const logs = moves.map(m => ({at: stamp(m), changes: ['修改 出价: ' + (380 + m) + ' -> 360.00']}));
  const ledger = episodeLedger(t, {startedAt, samples: points, logs: [logs, []]});
  function read(input) {
    const [episode] = buildOperatorSequences(input);
    return {...input, episode};
  }
  return [read(ledger.read()), read(ledger.settle(16, 21000, 211))];
}

function orgalpha(t, points) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accountId = '701', accountIds = [accountId], awemeId = 'process_dd';
  const accounts = [{accountId, name: null, awemes: [{awemeId}]}];
  const live = {company: 'orgalpha', roomId: '702', anchorId: '703', awemeId, accountIds,
    startedAt, endedAt: null, status: 'LIVING', adEligible: true};
  const closed = {...live, endedAt: stamp(80), status: 'END'};
  let at = startedAt;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const archive = createAdArchive(db), store = createActivityStore(db);
  const catalog = createOperatorCatalog({db, now, activity: createKnowledgeActivity({db}), roster: createRoster({db, now})});
  store.remember(live, accountId, {standard: [{id: '92', projectId: '92', awemeId}]}, stamp(1));
  const logs = moves.map(m => ({objectType: '项目', objectId: '92', objectName: '项目', operator: '投手甲',
    at: stamp(m), title: '修改项目出价', changes: ['修改 项目出价: 360 -> 380']}));
  store.save(closed, accountId, logs, {through: closed.endedAt - 1, reconciled: stamp(85), last: stamp(85), status: 'ok'});
  function record(base, m, fen, paid, status = base.status) {
    const observedAt = stamp(m);
    at = observedAt + 5000;
    const room = {...base, status, observedAt, adSamples: [{accountId, at: observedAt, fen, paid}]};
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 80}, observedAt);
    const full = {company: 'orgalpha', version: '2.0', asOf: at, accounts, rooms: [room],
      health: {directoryReady: true, directoryAt: at, ordersEnabled: false}};
    if (status === 'END') archive.record([room], at);
    catalog.record(full);
    return full;
  }
  for (const point of points) record(live, ...point);
  function settle(m, paid) {
    const full = record(closed, m, 8000, paid);
    const [session] = catalog.history(full, accountIds, at, {view: 'sequences'}, true).visible;
    const room = {...session, receiptCorrected: session.corrected, evidenceAt: at};
    const [{episode, steps, grade}] = JSON.parse(db.prepare('SELECT payload FROM knowledge_decision_history').get().payload).records;
    const input = {room, episode, facts: session.facts, at};
    assert.deepEqual(decisionProcess(input), steps);
    assert.deepEqual(gradeDecision(room, episode), grade);
    return input;
  }
  return [settle(95, 80), settle(96, 81)];
}

for (const [company, sessions, key] of [['企业乙', orgbravo, 'orders'], ['企业甲', orgalpha, 'payments']]) {
  test(company + '结算订正只恢复笔前累计与窗口，原逐笔记录和效果判断保持不变', t => {
    const [initial, revised] = sessions(t, samples);
    const current = decisionSteps(initial);
    assert.deepEqual(current.map(s => s.cumulative[key]), [39, 41, 45]);
    assert.deepEqual(decisionProcess(initial), current.map(s => ({...s, recovered: false, basis: 'current'})));
    const strict = decisionSteps(revised);
    assert.deepEqual(strict.map(s => s.status), ['corrected', 'corrected', 'corrected']);
    const grade = gradeDecision(revised.room, revised.episode);
    assert.equal(grade.level, 'path');
    const process = decisionProcess(revised);
    assert.deepEqual(process, current.map(s => ({...s, recovered: true, basis: 'preSettlement'})));
    assert.deepEqual(process[0].windows.map(w => w[key]), [3, 5, 10]);
    assert.deepEqual(decisionSteps(revised), strict);
    assert.deepEqual(gradeDecision(revised.room, revised.episode), grade);
    assert.equal(revised.room.receiptCorrected, true);
    assert.deepEqual(decisionProcess({...revised, at: stamp(40)}), process.slice(0, 1));
    const known = revised.facts.filter(p => p.evidenceAt <= stamp(40));
    assert.deepEqual(decisionProcess({...revised, facts: known})[0], process[0]);
  });

  test(company + '已发生的回退持续隔离，暂停和迟到读数阻断过程，结算修订不能绕过', t => {
    const points = samples.map(([m, spend, count]) => [m, spend, m === 44 ? 1 : count, m === 41 ? 'PAUSE' : 'LIVING']);
    const [, revised] = sessions(t, points);
    const rows = decisionProcess(revised);
    assert.deepEqual(rows.map(s => s.status), ['observed', 'interrupted', 'corrected']);
    assert.deepEqual(rows.map(s => s.basis), ['preSettlement', 'unavailable', 'unavailable']);
    assert.deepEqual(rows.map(s => s.recovered), [true, false, false]);
    assert.equal(rows[0].cumulative[key], 39);
    assert.ok(rows.slice(1).every(s => !s.cumulative && !s.windows.length && !s.checkpoint));
  });
}

test('已知订正界限按毫秒截断，未定位的非结算异常和隔离记录不能恢复', t => {
  const [, data] = orgbravo(t, samples);
  const read = extra => decisionProcess({...data, room: {...data.room, ...extra}});
  const clipped = read({operatorCorrectionFrom: stamp(42)});
  assert.deepEqual(clipped.map(s => s.status), ['observed', 'corrected', 'corrected']);
  assert.deepEqual(clipped.map(s => s.basis), ['current', 'unavailable', 'unavailable']);
  for (const patch of [{reportRegressed: true}, {historyOnly: true}, {receiptCorrected: false},
    {operatorCorrectionFrom: null}, {operatorCorrectionFrom: stamp(40)}]) {
    assert.ok(read(patch).every(s => !s.recovered && s.basis === 'unavailable' && !s.cumulative));
  }
});

test('零值、过期、空采样和旧快照分别处理，不从终值或后续窗口补齐', t => {
  const [initial, revised] = orgbravo(t, samples.map(([m]) => [m, 0, 0]));
  const [first] = decisionProcess(revised);
  assert.deepEqual([first.recovered, first.cumulative.orders, first.cumulative.spendFen], [true, 0, 0]);
  const facts = revised.facts.filter(row => row.paired.through < stamp(38) || row.paired.through >= stamp(40));
  const [stale] = decisionProcess({...revised, facts});
  assert.deepEqual([stale.status, stale.recovered, stale.basis], ['stale', false, 'unavailable']);
  assert.ok(initial.episode.checkpoints.length);
  for (const facts of [[], undefined, null, revised.facts.map(row => ({...row, binding: 'other'}))]) {
    const rows = decisionProcess({...revised, episode: initial.episode, facts});
    assert.equal(rows.length, 3);
    assert.ok(rows.every(s => s.basis === 'unavailable' && !s.recovered && !s.cumulative && !s.windows.length && !s.checkpoint));
  }
});

test('企业甲同截止时间发生真实订正，回传前仍可读，回传后即使继续增长也不能恢复', t => {
  const points = samples.flatMap(point => point[0] === 41 ? [point, [41, 4101, 41]] : [point]);
  const [, data] = orgalpha(t, points);
  const correction = data.facts.find(p => p.corrected);
  assert.equal(correction.evidenceAt, stamp(41) + 5000);
  const rows = decisionProcess(data);
  assert.deepEqual(rows.map(s => s.status), ['observed', 'corrected', 'corrected']);
  assert.deepEqual(rows.map(s => s.recovered), [true, false, false]);
  assert.deepEqual(decisionProcess({...data, facts: data.facts.toReversed()}), rows);
});

test('读数须在操作与场次的可见时间内到达，两分钟时效包含边界', t => {
  const [, data] = orgbravo(t, samples);
  const arrived = data.facts.find(p => p.paired.through === stamp(38)).evidenceAt;
  for (const key of ['availableAt', 'evidenceAt']) {
    const read = limit => decisionProcess({...data, room: {...data.room, [key]: limit}});
    const rows = read(arrived);
    assert.deepEqual(rows.map(s => s.status), ['observed', 'stale', 'stale']);
    assert.equal(rows[0].cumulative.orders, 38);
    assert.equal(rows[0].cumulative.evidenceAt, arrived);
    assert.equal(read(arrived - 1)[0].status, 'stale');
  }
  assert.deepEqual(decisionProcess({...data, at: stamp(40) - 1}), []);
});
