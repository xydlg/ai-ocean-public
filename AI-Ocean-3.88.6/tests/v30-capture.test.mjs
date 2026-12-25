import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {createDecisionCapture} from '../orgbravo/src/orgbravo/decision-capture.mjs';
import {decisionSteps} from '../orgbravo/src/orgbravo/decision-steps.mjs';
import {createDecisionCapture as adCapture} from '../orgalpha/src/orgalpha/decision-capture.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {createOperatorCatalog} from '../orgalpha/src/orgalpha/operator-catalog.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';

const startedAt = Date.parse('2026-12-07T08:00:00+08:00');
const stamp = second => startedAt + 1000 * second;
const steps = (room, facts, seconds, at) => decisionSteps({room, facts, at,
  episode: {changes: seconds.map(t => ({at: stamp(t)}))}});

test('企业乙同一三十秒内保留先后两次配对，重复扫描不移动首个可见时刻，原窗口仍用原读数', t => {
  const ledger = episodeLedger(t, {startedAt, samples: [
    [1, 0, 0, 'LIVING', 2000, 50], [1, 0, 0, 'LIVING', 7000, 50], [1.25, 300, 1, 'LIVING', 9000, 80],
  ]});
  const {room, facts, at} = ledger.read();
  assert.deepEqual(facts.map(r => r.paired.through), [stamp(75)]);
  const capture = createDecisionCapture(ledger.db, 'orgbravo');
  ledger.db.exec('PRAGMA query_only=ON');
  const points = capture.read(room, at);
  assert.deepEqual(points.map(p => [p.paired.firstAt, p.paired.through, p.observedAt, p.ordersAt, p.evidenceAt]),
    [[stamp(60) - 50, stamp(60), stamp(62), stamp(62), stamp(62)],
      [stamp(75) - 80, stamp(75), stamp(84), stamp(84), stamp(84)]]);
  assert.deepEqual(capture.read(room, stamp(61)), []);
  assert.deepEqual(capture.read(room, stamp(83)), points.slice(0, 1));
  assert.deepEqual(steps(room, points, [61, 70, 80, 90], at).map(s => s.cumulative?.orders), [undefined, 0, 0, 1]);
  assert.deepEqual(ledger.read().facts, facts);
  assert.deepEqual(capture.read({...room, accountIds: room.accountIds.toReversed()}, at), points);
  for (const patch of [{roomId: '701'}, {binding: '1'.repeat(64)}, {accountIds: room.accountIds.slice(1)},
    {anchorId: '706'}, {awemeId: 'other_host'}, {startedAt: startedAt - 1}]) {
    assert.deepEqual(capture.read({...room, ...patch}, at), []);
  }
  assert.equal(capture.read({...room, company: 'orgalpha'}, at), null);
});

test('企业乙不以晚到订正覆盖原点，缺数暂停仍留下中断，损坏快照不影响原始归档', t => {
  const ledger = episodeLedger(t, {startedAt, samples: [
    [1, 100, 1, 'LIVING', 1000], [1.25, null, null, 'PAUSE', 2000],
    [2, 200, 2, 'LIVING', 1000], [2, 250, 2, 'LIVING', 9000], [2.25, 260, 3, 'LIVING', 2000],
  ]});
  const {room, at, facts} = ledger.read();
  const capture = createDecisionCapture(ledger.db, 'orgbravo');
  const points = capture.read(room, at);
  assert.deepEqual(points.map(p => p.evidenceAt), [61, 77, 121, 129, 137].map(stamp));
  assert.equal(points[1].paired, null);
  assert.deepEqual(points.slice(2).map(p => p.paired.spendFen), [200, 250, 260]);
  assert.deepEqual(points.filter(p => p.corrected).map(p => p.revisedAt), [stamp(129)]);
  assert.deepEqual(steps(room, points, [65, 80, 140], at).map(r => r.status), ['observed', 'interrupted', 'corrected']);
  ledger.db.exec('UPDATE knowledge_decision_capture SET evidenceAt=evidenceAt-1 WHERE seq=1');
  assert.equal(capture.read(room, at), null);
  assert.deepEqual(ledger.read().facts, facts);
});

function orgalpha(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const awemeId = 'capture_test', accountIds = ['701', '702'];
  const accounts = accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId}]}));
  const live = {company: 'orgalpha', roomId: '710', anchorId: '730', awemeId, accountIds, startedAt,
    endedAt: null, status: 'LIVING', adEligible: true, partial: true, dataIssue: 'binding'};
  const settings = {mode: 'ad', adScope: 'account', targetCostFen: 200, targetCount: 35};
  let at = startedAt, full;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  createActivityStore(db);
  const archive = createAdArchive(db);
  const catalog = createOperatorCatalog({db, now, roster: createRoster({db, now}), activity: createKnowledgeActivity({db})});
  function record(sec, delay, fen, paid, patch = {}) {
    const observedAt = stamp(sec);
    at = observedAt + delay;
    const room = {...live, observedAt, adSamples: accountIds.map((accountId, i) =>
      ({accountId, at: observedAt - i * 800, fen: i ? 0 : fen, paid: i ? 0 : paid})), ...patch};
    room.orderAnalysis = resolveOrderAnalysis(room, settings, observedAt);
    room.spendByAccount = room.adSamples.map(({accountId, at, fen}) => ({accountId, at, fen}));
    delete room.adSamples;
    full = {company: 'orgalpha', asOf: observedAt, accounts, rooms: [room],
      health: {directoryReady: true, directoryAt: observedAt, ordersEnabled: false}};
    archive.record(full.rooms, at);
    catalog.record(full);
  }
  function finish() {
    record(2100, 500, 5000, 10, {status: 'END', endedAt: stamp(1200)});
    const {visible: [room]} = catalog.history(full, accountIds, at, {view: 'sequences'}, true);
    assert.ok(room?.mature);
    return {room, at, capture: adCapture(db, 'orgalpha')};
  }
  function expire() {
    at += 31 * 86_400_000;
    archive.record([], at);
    catalog.record({...full, asOf: at, rooms: [], health: {...full.health, directoryAt: at}});
  }
  return {db, record, finish, expire};
}

test('企业甲逐户时间和本地到达时间分存，同截止冲突只从发现时起生效，原计分数据保持不变', t => {
  const f = orgalpha(t);
  f.record(60, 1000, 100, 1);
  f.record(60, 5000, 100, 1);
  f.record(70, 4000, 300, 2);
  f.record(70, 9500, 301, 2);
  f.record(80, 2000, 400, 3);
  const {room, at, capture} = f.finish();
  assert.deepEqual(room.facts.map(p => [p.spendFen, p.corrected]), [[100, 0], [300, 1], [400, 0]]);
  const points = capture.read(room, at);
  assert.deepEqual(points.map(p => [p.through, p.firstAt, p.observedAt, p.evidenceAt, p.payments, p.corrected]),
    [[60, 61, 1, false], [70, 74, 2, false], [70, 79.5, 2, true], [80, 82, 3, false]]
      .map(([s, arrival, paid, corrected]) => [stamp(s), stamp(s) - 800, stamp(s), stamp(arrival), paid, corrected]));
  assert.deepEqual(steps(room, points, [71, 75, 80], at).map(r => r.cumulative?.payments), [1, 2, undefined]);
  assert.deepEqual(capture.read(room, stamp(79)), points.slice(0, 2));
  assert.deepEqual(capture.read({...room, orderAnalysis: {...room.orderAnalysis, targetCount: 36}}, at), []);
  assert.deepEqual(capture.read({...room, orderAnalysis: {...room.orderAnalysis, mode: 'auto'}}, at), []);
  assert.equal(capture.read({...room, orderAnalysis: {...room.orderAnalysis, source: 'crm'}}, at), null);
  assert.equal(createDecisionCapture(f.db, 'orgbravo').read(room, at), null);
  const stored = JSON.stringify(f.db.prepare('SELECT * FROM knowledge_decision_capture').all());
  assert.doesNotMatch(stored, /accountId|anchorId|capture_test|orderCount|ordersAt/u);
  const journal = f.db.prepare('SELECT * FROM knowledge_decision_history').all();
  assert.equal(journal.length, 1);
  f.expire();
  assert.deepEqual(capture.read(room, at), []);
  assert.deepEqual(f.db.prepare('SELECT * FROM knowledge_decision_history').all(), journal);
  assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('企业甲拒收过期、重复和跨企业数据，暂停及恢复按到达顺序留存，下播后才可见的读数不补回', t => {
  const f = orgalpha(t);
  assert.throws(() => f.record(1, 300_000, 10, 0), {status: 503});
  f.record(5, 299_500, 10, 0);
  f.record(320, 1000, 100, 1, {company: 'orgbravo'});
  f.record(330, 1000, 100, 1, {adEligible: false});
  f.record(340, 1000, 100, 1, {reportRegressed: true});
  f.record(350, 1000, 100, 1);
  f.record(350, 10_000, 100, 1);
  f.record(365, 1000, 110, 1, {status: 'PAUSE'});
  f.record(380, 1000, 140, 1);
  f.record(1199, 2000, 4500, 9);
  const {room, at, capture} = f.finish();
  const points = capture.read(room, at);
  assert.deepEqual(points.map(p => [p.status, p.evidenceAt]), [
    ['LIVING', stamp(351)], ['PAUSE', stamp(366)], ['LIVING', stamp(381)],
  ]);
  f.db.exec('DELETE FROM knowledge_decision_capture WHERE seq=2');
  assert.equal(capture.read(room, at), null);
});

test('企业甲单场限量保留最早的有效快照，分批清理不截断原计分表', t => {
  const f = orgalpha(t);
  for (let i = 0; i < 8200; i++) f.record(1 + i / 10, 25, 10, 1);
  const {room, at, capture} = f.finish();
  const points = capture.read(room, at);
  assert.equal(room.facts.length, 8200);
  assert.equal(points.length, 8192);
  assert.equal(points[0].through, stamp(1));
  assert.equal(points.at(-1).through, stamp(820.1));
  f.expire();
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM knowledge_decision_capture').get().n, 8192 - 512);
  for (let i = 1; i < 16; i++) capture.expire(at);
  assert.deepEqual(capture.read(room, at), []);
});
