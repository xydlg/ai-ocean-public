import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {createOperatorCatalog as tdCatalog} from '../orgbravo/src/orgbravo/operator-catalog.mjs';
import {buildOperatorSequences as tdBuild} from '../orgbravo/src/orgbravo/operator-sequences.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {createOperatorCatalog as ddCatalog} from '../orgalpha/src/orgalpha/operator-catalog.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {buildOperatorSequences as ddBuild} from '../orgalpha/src/orgalpha/operator-sequences.mjs';
import {validOperatorLessons} from '../orgalpha/src/orgalpha/operator-reader.mjs';
import {decisionSignal, gradeDecision} from '../core/src/company/decision-grade.mjs';
import {decisionEffects} from '../core/src/company/decision-effects.mjs';

const minute = 60_000;
const start = Date.parse('2026-12-07T08:00:00+08:00');
const stamp = m => start + m * minute;
const series = Array.from({length: 89}, (_, i) => {
  const m = i + 1;
  return [m, m * 100, m + Math.max(0, m - 43)];
});
const logs = [40, 42].map(m => ({at: stamp(m), changes: ['修改 出价: 360 -> 380']}));
const record = db => JSON.parse(db.prepare('SELECT payload FROM knowledge_decision_history').get().payload).records[0];

function orgbravo(t, samples, changes) {
  const ledger = episodeLedger(t, {startedAt: start, samples, endedMinutes: 90, finalOrders: 136,
    finalSpendFen: 9100, logs: [changes, []]});
  const catalog = tdCatalog(ledger);
  const initial = ledger.read();
  catalog.record([initial.room], initial.at);
  const previous = record(ledger.db);
  const input = ledger.settle(16, 9200, 137);
  catalog.record([input.room], input.at);
  const saved = record(ledger.db);
  const request = {action: 'operatorLessons', view: 'strategies'};
  const page = catalog.read({sessions: [input.room], reference: null, asOf: input.at, request, admin: true});
  return {...input, previous, saved, page};
}

function orgalpha(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accountId = '751', accountIds = [accountId], awemeId = 'local_dd';
  const accounts = [{accountId, name: null, awemes: [{awemeId}]}];
  const live = {company: 'orgalpha', roomId: '752', anchorId: '753', awemeId, accountIds,
    startedAt: start, endedAt: null, status: 'LIVING', adEligible: true};
  const closed = {...live, endedAt: stamp(90), status: 'END'};
  let at = start;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const archive = createAdArchive(db), store = createActivityStore(db), activity = createKnowledgeActivity({db});
  const catalog = ddCatalog({db, now, activity, roster: createRoster({db, now})});
  store.remember(live, accountId, {standard: [{id: '92', projectId: '92', awemeId}]}, stamp(1));
  const changes = logs.map(({at}) => ({objectType: '项目', objectId: '92', objectName: '项目', operator: '投手甲',
    at, title: '修改项目出价', changes: ['修改 项目出价: 360 -> 380']}));
  store.save(closed, accountId, changes, {through: stamp(90) - 1, reconciled: stamp(95), last: stamp(95), status: 'ok'});
  function save(base, m, fen, paid) {
    const observedAt = stamp(m);
    at = observedAt + 5000;
    const room = {...base, observedAt, adSamples: [{accountId, at: observedAt, fen, paid}]};
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 80}, observedAt);
    const full = {company: 'orgalpha', version: '2.0', asOf: at, accounts, rooms: [room],
      health: {directoryReady: true, directoryAt: at, ordersEnabled: false,
        knowledge: {admin: true, read: true, local: true, revision: 'a'.repeat(64)}}};
    if (room.status === 'END') archive.record([room], at);
    catalog.record(full);
    return full;
  }
  for (const point of series) save(live, ...point);
  save(closed, 105, 9100, 136);
  const previous = record(db);
  const full = save(closed, 106, 9200, 137);
  const saved = record(db);
  db.exec('PRAGMA query_only=ON');
  const request = {action: 'operatorLessons', view: 'strategies'};
  const page = catalog.read({full, accountIds, request, admin: true});
  assert.ok(validOperatorLessons(page, request, full, at));
  const [session] = catalog.history(full, accountIds, at, {view: 'sequences'}, true).visible;
  const room = {...session, evidenceAt: at, receiptCorrected: session.corrected};
  const source = activity.decisions(room, new Set(accountIds), at);
  assert.equal(room.mature, false);
  assert.equal(db.prepare('SELECT status FROM knowledge_decision_history').get().status, 'pending');
  return {room, facts: session.facts, previous, saved, page, at, source};
}

for (const [name, ledger, build, key] of [
  ['企业乙', t => orgbravo(t, series, logs), tdBuild, 'orders'],
  ['企业甲', orgalpha, ddBuild, 'payments'],
]) {
  test(name + '后到结算保留播中连续读数和局部方向，不改变身份、不计票、不借终值补窗', t => {
    const input = ledger(t);
    const {room, previous, saved, page} = input;
    const {episode, grade, effects, steps} = saved;
    assert.equal(episode.id, previous.episode.id);
    assert.equal(previous.grade.level, 'positive');
    assert.equal(room.receiptCorrected, true);
    assert.deepEqual(steps.map(s => s.basis), ['preSettlement', 'preSettlement']);
    assert.equal(episode.quality, 'observed');
    assert.equal(episode.outcome, 'observed');
    assert.ok(episode.windows.every(w => w.status === 'uncertain'));
    assert.deepEqual(episode.windows.map(w => w.after), previous.episode.windows.map(w => w.after));
    assert.deepEqual(episode.windows[2], {minutes: 10, status: 'uncertain',
      before: {from: stamp(29), through: stamp(39), spendFen: 1000, [key]: 10},
      during: {from: stamp(39), through: stamp(43), spendFen: 400, [key]: 4},
      after: {from: stamp(43), through: stamp(53), spendFen: 1000, [key]: 20}});
    assert.equal(grade.level, 'watch');
    assert.equal(grade.signals.basis, 'preSettlement');
    assert.equal(grade.signals.duringCount, 4);
    assert.equal(grade.signals.windows[2].level, 'positive');
    assert.deepEqual(gradeDecision(room, episode), grade);
    assert.deepEqual(decisionEffects(room, episode, grade), effects);
    assert.equal(effects.kind, 'uncertain');
    assert.match(effects.text, /10→20.*结算有订正.*不计票.*不能归因/u);
    assert.equal(decisionSignal(episode.strategy, episode.windows, episode.primary), 'neutral');
    assert.equal(page.coverage.comparable, 0);
    assert.equal(page.rows[0].support + page.rows[0].against, 0);

    const interference = [{at: stamp(52), until: stamp(52) + 1}];
    const [blocked] = build({...input, source: {...input.source, interference}});
    assert.equal(blocked.windows[2].status, 'interference');
    assert.deepEqual(gradeDecision(room, blocked).signals.windows, []);
    const gaps = input.facts.filter(p => ![47, 48, 49, 50].map(stamp).includes((p.paired ?? p).through));
    const [gap] = build({...input, facts: gaps});
    assert.equal(gap.windows[2].status, 'interference');
    assert.deepEqual(gradeDecision(room, gap).signals.windows, []);
    for (const patch of [{settled: false}, {reportRegressed: true}, {operatorCorrectionFrom: null},
      {historyOnly: true}, {receiptCorrected: false}, {complete: false}]) {
      const adjusted = {...room, ...patch};
      assert.deepEqual(gradeDecision(adjusted, episode).signals.windows, []);
      assert.doesNotMatch(decisionEffects(adjusted, episode, grade).text, /10→20|改善|走弱/u);
    }
  });
}

test('企业乙按实际采样选择二十分钟主窗，操作中新增订单独立计数，局部走弱也只观察', t => {
  const data = series.filter(([m]) => (m < 27 || m > 29) && m !== 38).map(([m, spend]) => [m, spend, Math.min(m, 43)]);
  const {saved: {episode, grade, effects}} = orgbravo(t, data, logs);
  assert.equal(episode.windows[2].before, null);
  assert.equal(episode.primary, 20);
  assert.equal(grade.level, 'watch');
  assert.equal(grade.signals.windows.find(w => w.minutes === 20).level, 'negative');
  assert.equal(grade.signals.duringCount, 4);
  assert.match(effects.text, /20→0单，成本不可比.*不计票/u);
});

test('企业乙直播回退以最早受影响的采样为界，不得用晚到时间冒充订正起点', t => {
  const samples = series.map(row => row[0] === 53 ? [53, 5000, 51] : row);
  const input = episodeLedger(t, {startedAt: start, samples, logs: [logs, []]}).read();
  const changed = input.facts.find(p => p.corrected);
  assert.ok(changed.evidenceAt > changed.paired.through);
  const build = operatorCorrectionFrom => tdBuild({...input, room: {...input.room, operatorCorrectionFrom}})[0];
  const early = build(changed.paired.through);
  assert.equal(early.windows[1].status, 'ready');
  assert.equal(early.windows[2].after, null);
  assert.ok(build(changed.evidenceAt).windows.every(w => w.status === 'corrected'));
});

test('企业甲分户采样跨越末笔时重新选择观测起点，跨场或回退出错时不出局部信号', t => {
  const input = orgalpha(t);
  const room = {...input.room, accountIds: ['751', '754'], orderAnalysis: {...input.room.orderAnalysis, covered: 2, total: 2}};
  const facts = input.facts.map(p => ({...p, firstAt: p.through === stamp(43) ? stamp(42) : p.through}));
  const [episode] = ddBuild({...input, room, facts});
  assert.equal(episode.windows[2].after.from, stamp(44));
  assert.equal(episode.windows[2].after.through, stamp(54));
  for (const change of [{binding: 'other'}, {roomId: 'other'}, {reportRegressed: true}, {payments: 0}, {corrected: 1}]) {
    const damaged = facts.map(p => p.through === stamp(46) ? {...p, ...change} : p);
    const [blocked] = ddBuild({...input, room, facts: damaged});
    assert.equal(blocked.windows[2].status, 'corrected');
    assert.deepEqual(gradeDecision(room, blocked).signals.windows, []);
  }
});

test('企业乙任务出价和溢价同时变化时核对底价，无法复算的金额不得评价方向', t => {
  const action = {at: stamp(40), objectType: '项目', objectId: '92', title: '修改定向调控任务: 93(方向)',
    changes: ['修改 出价: 520.00 -> 550.00', '修改 出价增幅: 4% -> 10%']};
  const {room, saved: {episode, grade}} = orgbravo(t, series, [action]);
  assert.deepEqual(episode.changes.map(c => [c.compound, c.rateBefore, c.rateAfter]), [[true, 4, 10]]);
  assert.equal(grade.level, 'watch');
  assert.equal(grade.signals.windows[2].level, 'positive');
  const unreliable = {...episode, changes: [{...episode.changes[0], next: 55001}]};
  assert.deepEqual(gradeDecision(room, unreliable).signals.windows, []);
  assert.doesNotMatch(decisionEffects(room, unreliable, grade).text, /改善|走弱/u);
});

test('企业甲旧多户汇总需明确标记，分户起点未知只留整场观察', t => {
  const input = orgalpha(t);
  const room = {...input.room, accountIds: ['751', '754'], orderAnalysis: {...input.room.orderAnalysis, covered: 2, total: 2}};
  const [unknown] = ddBuild({...input, room});
  assert.equal(unknown.windows[2].status, 'corrected');
  const archive = {...room, archivedAccountTotals: true};
  const first = {...archive, observedAt: stamp(105)};
  const [early] = ddBuild({...input, room: first});
  assert.ok(early.windows.every(w => w.status === 'corrected'));
  assert.deepEqual(gradeDecision(first, early).signals.windows, []);
  const [episode] = ddBuild({...input, room: archive});
  const grade = gradeDecision(archive, episode);
  assert.equal(grade.level, 'watch');
  assert.equal(grade.signals.accountTiming, 'aggregate');
  assert.equal(episode.outcome, 'observed');
  assert.match(decisionEffects(archive, episode, grade).text, /广告归因付费.*分户起点待核.*不计票/u);
});

test('企业甲逐笔与旧库同截止订正并存时保留最早实测值，阻断触及冲突的长窗', t => {
  const input = orgalpha(t);
  const room = {...input.room, corrected: true, receiptCorrected: false, mature: true};
  const facts = input.facts.flatMap(p => p.through !== stamp(63) ? [p] : [
    {...p, firstAt: p.through}, {...p, corrected: 1},
    {...p, firstAt: p.through, corrected: true, revisedAt: p.evidenceAt + 1000,
      evidenceAt: p.evidenceAt + 1000, spendFen: p.spendFen + 10},
  ]);
  const [row] = ddBuild({...input, room, facts});
  assert.deepEqual(row.windows.map(w => w.status), ['ready', 'ready', 'ready', 'corrected', 'corrected']);
  assert.equal(row.windows[3].after.spendFen, 2000);
  assert.equal(gradeDecision(room, row).level, 'positive');
  const [unmarked] = ddBuild({...input, room, facts: facts.map(p => ({...p, corrected: false}))});
  assert.ok(unmarked.windows.every(w => w.status === 'corrected'));
});
