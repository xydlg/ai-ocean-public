// 回放场次均使用合成数据。
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {decisionProcess} from '../core/src/company/decision-steps.mjs';
import {gradeDecision} from '../core/src/company/decision-grade.mjs';
import {decisionPhases, phaseSummary} from '../core/src/company/decision-phases.mjs';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {buildOperatorSequences as orgbravo} from '../orgbravo/src/orgbravo/operator-sequences.mjs';
import {buildOperatorSequences as orgalpha} from '../orgalpha/src/orgalpha/operator-sequences.mjs';
import {createDecisionCapture} from '../orgalpha/src/orgalpha/decision-capture.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000;
const startedAt = Date.parse('2024-04-06T08:00:00+08:00');
const stamp = m => startedAt + m * minute;
const samples = Array.from({length: 89}, (_, i) => [i + 1, (i + 1) * 100, i + 1]);
const logs = times => [times.map((m, i) => ({at: stamp(m), objectType: '项目', objectId: '92',
  title: '修改项目出价', changes: ['修改 出价: ' + (360 + i) + ' -> ' + (361 + i)]})), []];

function process(input, build) {
  const [episode] = build(input);
  const grade = gradeDecision(input.room, episode);
  const steps = decisionProcess({...input, episode});
  return {...input, episode, steps, grade};
}

function summary(rows) {
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), rows);
  assert.doesNotMatch(JSON.stringify(rows), /roomId|accountId|anchorId|binding|合成/u);
  const text = phaseSummary(rows);
  assert.ok(text.length <= 100, text);
  assert.match(text, /整组末笔后.*不能单笔归因/u);
  assert.doesNotMatch(text, /NaN|undefined|Infinity|\d{7}|[<>\n]|导致|促成/u);
  return text;
}

test('企业乙模拟场次两次加预算相隔16分钟，笔前累计差保留滚动十分钟窗外的三单', () => {
  const room = {company: 'orgbravo', startedAt, endedAt: Date.parse('2024-04-06T10:00:00+08:00'), mature: true};
  const during = {from: 1712363400000, through: 1712364420000, spendFen: 42000, orders: 3};
  const before = {from: 1712362800000, through: during.from, spendFen: 25000, orders: 0};
  const after = {from: during.through, through: 1712365020000, spendFen: 30000, orders: 0};
  const steps = [
    [1712363430000, 1712363400000, 1712363410000, 120000, 4, before],
    [1712364390000, 1712364360000, 1712364370000, 156000, 7,
      {from: 1712363760000, through: 1712364360000, spendFen: 21000, orders: 0}],
  ].map(([at, through, evidenceAt, spendFen, orders, w], i) => ({
    step: i + 1, at, metric: 'orders', status: 'observed', recovered: false, basis: 'current',
    cumulative: {firstAt: through, through, evidenceAt, spendFen, orders}, windows: [{minutes: 10, ...w}],
  }));
  for (const edition of ['project', 'marketingProject']) {
    const changes = steps.map(({at}, i) => ({at, edition, action: 'budget', source: 'platform', compound: false,
      previous: i ? 1500000 : 1000000, next: i ? 2000000 : 1500000}));
    const episode = {at: changes[0].at, until: changes[1].at + 1000, changes, complete: true, strategy: 'scale',
      quality: 'observed', primary: 10, windows: [{minutes: 10, before, during, after, status: 'uncertain'}]};
    const input = {room, episode, steps, grade: gradeDecision(room, episode)};
    const original = structuredClone(input);
    const phases = decisionPhases(input);
    assert.deepEqual(input, original);
    assert.deepEqual(phases.map(p => p.before.orders), [0, 0]);
    assert.equal(phases[0].after, undefined);
    assert.deepEqual(phases[1].sincePrevious, {fromStep: 1, from: during.from, through: 1712364360000,
      fromEvidenceAt: 1712363410000, evidenceAt: 1712364370000, spendFen: 36000, orders: 3});
    assert.deepEqual(phases[1].during, during);
    assert.equal(phases[1].after.orders, 0);
    const text = summary(phases);
    assert.match(text, /2笔加预算.*16分钟.*250元、0单.*第2笔前.*360元、3单.*末笔后.*300元、0单/u);
    assert.equal(text.includes('版别待核'), edition === 'project');
    assert.doesNotMatch(text, /付费|改善|走弱/u);
  }
});

test('模拟归档按回传时间截断，晚到一毫秒的实单不能进入下一笔前，调整未来数据不改变已有阶段', t => {
  const run = lag => {
    const points = samples.map(([m, ...rest]) => m === 53 ? [m, ...rest, 'LIVING', lag] : [m, ...rest]);
    const input = episodeLedger(t, {startedAt, samples: points, logs: logs([40, 54, 60])}).read();
    return process(input, orgbravo);
  };
  const onTime = run(minute), late = run(minute + 1);
  const current = decisionPhases(onTime), delayed = decisionPhases(late);
  assert.equal(current.length, 3);
  assert.deepEqual(delayed[0], current[0]);
  assert.deepEqual(current.map(p => p.sincePrevious?.orders), [undefined, 14, 6]);
  assert.deepEqual(delayed.map(p => p.sincePrevious?.orders), [undefined, 13, 7]);
  assert.equal(current[1].sincePrevious.evidenceAt, stamp(54));
  assert.equal(delayed[1].sincePrevious.through, stamp(52));
  assert.deepEqual(decisionPhases({...late, facts: late.facts.toReversed()}), delayed);
  assert.deepEqual(decisionPhases({...late, facts: late.facts.filter(p => p.evidenceAt <= stamp(54))}).slice(0, 2),
    delayed.slice(0, 2));
  assert.match(summary(current), /提价/u);
});

test('连续密集动作共用首笔前基线，同秒和短间隔不强拆，实测零值保留', t => {
  const ledger = episodeLedger(t, {startedAt, samples: samples.map(([m]) => [m, 0, 0]), logs: logs([40, 40, 41, 42])});
  const rows = decisionPhases(process(ledger.read(), orgbravo));
  assert.deepEqual(rows.map(p => [p.step, p.lastStep, p.sincePrevious]), [[1, 4, null]]);
  assert.equal(rows[0].before.spendFen, 0);
  assert.equal(rows[0].changes.length, 4);
  assert.match(summary(rows), /密集.*0元、0单/u);
});

test('跨五分钟缺口、暂停、迟到或证据错场都不能用整组读数补笔间变化', t => {
  const read = points => process(episodeLedger(t, {startedAt, samples: points, logs: logs([40, 54])}).read(), orgbravo);
  const gap = read(samples.filter(([m]) => m < 43 || m >= 47));
  const pause = read(samples.map(p => p[0] === 42 ? [...p, 'PAUSE'] : p));
  const stale = read(samples.filter(([m]) => m < 52 || m >= 54));
  for (const input of [gap, pause, stale]) {
    const rows = decisionPhases(input);
    assert.equal(rows[1].sincePrevious, null);
    assert.match(summary(rows), /笔间读数不足/u);
    assert.doesNotMatch(summary(rows), /新增/u);
  }
  assert.equal(decisionPhases(gap)[1].after, undefined);
  assert.equal(decisionPhases(stale)[1].before, null);
  assert.deepEqual(decisionPhases({...gap, facts: gap.facts.map(r => ({...r, binding: 'other'}))}), []);
});

test('订正边界后不补值，结算订正、归属待核、收尾、托管及单笔均隔离', t => {
  const ledger = episodeLedger(t, {startedAt, samples, logs: logs([40, 54])});
  const input = process(ledger.read(), orgbravo);
  const {room, episode} = input;
  const clipped = decisionPhases({...input, room: {...room, operatorCorrectionFrom: stamp(54)}});
  assert.equal(clipped[0].before.orders, 10);
  assert.equal(clipped[1].before, null);
  assert.equal(clipped[1].sincePrevious, null);
  assert.equal(clipped[1].after, undefined);
  for (const patch of [{corrected: true}, {receiptCorrected: true}, {reportRegressed: true}, {mature: false},
    {operatorCorrectionFrom: null}, {company: 'orgalpha'}]) {
    assert.deepEqual(decisionPhases({...input, room: {...room, ...patch}}), []);
  }
  for (const patch of [{ownerEvidence: 'historical'}, {roomId: '999'}, {strategy: 'managed'}, {complete: false},
    {closing: true}, {reason: {code: 'closing'}}, {changes: episode.changes.slice(0, 1)}]) {
    assert.deepEqual(decisionPhases({...input, episode: {...episode, ...patch}}), []);
  }
  const revised = process(ledger.settle(16, 21000, 211), orgbravo);
  assert.equal(revised.steps[0].recovered, true);
  assert.deepEqual(decisionPhases(revised), []);
  assert.equal(phaseSummary([]), '');
  assert.equal(phaseSummary(undefined), '');
});

test('企业甲逐笔采样入库后按整场广告归因付费计数，密集开启不拆分，不混入实单', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const capture = createDecisionCapture(db, 'orgalpha');
  const accountId = '101', roomId = '102';
  const base = {company: 'orgalpha', roomId, startedAt, anchorId: '103', awemeId: 'dd_phase',
    accountIds: [accountId], adEligible: true, binding: 'a'.repeat(64)};
  function sample(m, endedAt) {
    const observedAt = stamp(m);
    const room = {...base, status: endedAt ? 'END' : 'LIVING', endedAt, observedAt,
      adSamples: [{accountId, at: observedAt, fen: m * 100, paid: Math.floor(m / 5)}]};
    const goal = {mode: 'ad', adScope: 'room', targetCostFen: 1000, targetCount: 20};
    return {...room, orderAnalysis: resolveOrderAnalysis(room, goal, observedAt)};
  }
  for (let i = 1; i < 90; i++) capture.observe(sample(i, null), stamp(i) + 1000);
  const at = stamp(106);
  const room = {...sample(105, stamp(90)), evidenceAt: at, mature: true};
  const facts = capture.read(room, at);
  assert.equal(facts.length, 89);
  const events = [40, 46, 47].map((m, i) => ({at: stamp(m), until: stamp(m) + 1000, id: 'move' + i,
    roomId, accountId, targetId: String(i + 10), source: 'platform', edition: 'standard',
    action: 'enable', previous: false, next: true}));
  const byId = new Map(events.map(e => [e.id, {operator: 'operator'}]));
  const source = {events, sequenceMeta: {byId}, interference: [], complete: true};
  const input = process({room, facts, source, at}, orgalpha);
  const rows = decisionPhases(input);
  assert.deepEqual(rows.map(p => [p.step, p.lastStep]), [[1, 1], [2, 3]]);
  assert.equal(rows[1].sincePrevious.payments, 2);
  assert.equal(rows[1].after.payments, 2);
  assert.match(summary(rows), /归因付费.*2次/u);
  assert.doesNotMatch(JSON.stringify(rows), /orders|orderCount/u);
  assert.doesNotMatch(summary(rows), /实单|订单/u);
  assert.deepEqual(decisionPhases({...input, room: {...room, orderAnalysis: {...room.orderAnalysis, scope: 'window'}}}), []);
});
