import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {decisionSteps} from '../core/src/company/decision-steps.mjs';
import {episodeSession} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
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
const actions = [40, 40, 42, 46];
const samples = Array.from({length: 90}, (_, i) => [i + 1, 100 * (i + 1), i + 1]);

function orgbravo(t, readings = samples) {
  const logs = actions.map(m => ({at: stamp(m), changes: ['修改 出价: ' + (380 + m) + ' -> 360.00']}));
  logs[1].changes = ['修改 日预算: 500 -> 600'];
  const data = episodeSession(t, {startedAt, logs: [logs, []], samples: readings});
  const [episode] = buildOperatorSequences(data);
  return {...data, episode};
}

function orgalpha(t, {pause, correction} = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accountId = '71001', awemeId = 'step_history', accountIds = [accountId];
  const accounts = [{accountId, name: null, awemes: [{awemeId}]}];
  const base = {company: 'orgalpha', roomId: '71002', anchorId: '71003', awemeId, accountIds,
    startedAt, status: 'LIVING', endedAt: null, adEligible: true};
  let at = startedAt, full;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const store = createActivityStore(db), archive = createAdArchive(db);
  const catalog = createOperatorCatalog({db, now, roster: createRoster({db, now}), activity: createKnowledgeActivity({db})});
  store.remember(base, accountId, {standard: [{id: '92', projectId: '92', awemeId}]}, stamp(1));
  function record(m, extra) {
    const observedAt = m === 100 ? stamp(115) : stamp(m);
    at = observedAt + 5000 + extra;
    const room = {...base, observedAt, adSamples: [{accountId, at: observedAt, fen: 100 * m + extra, paid: m}]};
    if (m === pause) room.status = 'PAUSE';
    if (m === 100) Object.assign(room, {endedAt: stamp(100), status: 'END'});
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 80}, observedAt);
    full = {company: 'orgalpha', version: '2.0', asOf: at, accounts, rooms: [room],
      health: {directoryReady: true, directoryAt: at, ordersEnabled: false}};
    if (m === 100) archive.record([room], at);
    catalog.record(full);
  }
  for (let m = 1; m < 100; m++) {
    record(m, 0);
    if (m === correction) record(m, 1);
  }
  const logs = [40, 42, 46].map(m => ({objectType: '项目', objectId: '92', objectName: '项目', operator: '投手甲',
    at: stamp(m), title: '修改项目出价', changes: ['修改 项目出价: 360 -> 380']}));
  store.save({...base, status: 'END', endedAt: stamp(100)}, accountId, logs,
    {through: stamp(100) - 1, reconciled: stamp(105), last: stamp(105), status: 'ok'});
  record(100, 0);
  db.exec('PRAGMA query_only=ON');
  const {visible: [room]} = catalog.history(full, accountIds, at, {action: 'operatorLessons', view: 'sequences'}, true);
  return {room, episode: room.episodes[0], facts: room.facts, at};
}

test('企业乙只取动作时已回传的同期实单，同秒两笔各自可回放，窗口按最近读数计算', t => {
  const data = orgbravo(t);
  const rows = decisionSteps(data);
  assert.deepEqual(rows.map(s => s.at), actions.map(stamp));
  assert.deepEqual(rows.map(s => s.cumulative.orders), [39, 39, 41, 45]);
  assert.deepEqual(rows[0].cumulative, {firstAt: stamp(39), through: stamp(39), evidenceAt: stamp(39) + 10_000,
    spendFen: 3900, orders: 39});
  assert.deepEqual(rows[0].windows, [3, 5, 10].map(minutes => ({minutes, from: stamp(39 - minutes),
    through: stamp(39), spendFen: minutes * 100, orders: minutes})));
  assert.deepEqual(decisionSteps({...data, at: stamp(40)}), rows.slice(0, 2));
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), rows);
  assert.doesNotMatch(JSON.stringify(rows), /payments|anchorId|accountId|binding|合成/u);
});

test('企业乙排除跨场、暂停及采样缺口，恢复后仅展示足够长的连续实测区间', t => {
  const data = orgbravo(t, samples.map(([m, ...values]) => m === 37 ? [m, ...values, 'PAUSE'] : [m, ...values]));
  assert.ok(data.facts.some(r => r.status === 'PAUSE'));
  const rows = decisionSteps(data);
  assert.deepEqual(rows[0].windows, []);
  assert.deepEqual(rows.at(-1).windows.map(w => w.minutes), [3, 5]);
  const gap = orgbravo(t, samples.filter(([m]) => m < 33 || m >= 37));
  assert.deepEqual(decisionSteps(gap)[0].windows, []);
  const other = gap.facts.map(r => ({...r, binding: 'another'}));
  assert.ok(decisionSteps({...gap, facts: other}).every(row => row.cumulative === null && !row.windows.length));
});

test('企业甲使用封存的支付次数，暂停区间阻断前值，订正之后不再用旧值', t => {
  const data = orgalpha(t, {pause: 41, correction: 44});
  const rows = decisionSteps(data);
  assert.deepEqual(rows.map(row => row.status), ['observed', 'interrupted', 'corrected']);
  assert.deepEqual(rows[0].windows.map(w => w.payments), [3, 5, 10]);
  assert.equal(rows[0].cumulative.payments, 39);
  assert.equal(rows[0].cumulative.evidenceAt, stamp(39) + 5000);
  assert.ok(rows.slice(1).every(r => r.cumulative === null && !r.windows.length));
  assert.doesNotMatch(JSON.stringify(rows), /orders|投手甲|accountId|binding/u);
  assert.deepEqual(rows[0], decisionSteps({...data, facts: data.facts.filter(r => r.evidenceAt <= stamp(40))})[0]);
});

test('两家匿名旧快照只保留实际记录的相对增量，不能补造整场累计或据后段倒算', t => {
  for (const data of [orgbravo(t), orgalpha(t)]) {
    const {room, episode, at} = data;
    const anonymous = {startedAt, endedAt: room.endedAt, availableAt: at,
      orderAnalysis: room.orderAnalysis ? {targetCostFen: null, targetCount: null} : null};
    const rows = decisionSteps({room: anonymous, episode, at});
    assert.ok(episode.checkpoints?.length);
    assert.ok(rows.every(row => row.cumulative === null));
    const primary = episode.windows.find(w => w.minutes === episode.primary);
    for (const {step, ...point} of episode.checkpoints) {
      assert.deepEqual(rows[step - 1].checkpoint, {from: primary.before.through, ...point});
      assert.deepEqual(rows[step - 1].windows, []);
    }
    const future = {...episode, checkpoints: episode.checkpoints.map(p => ({...p, through: room.endedAt}))};
    assert.ok(decisionSteps({room: anonymous, episode: future, at}).every(row => !row.checkpoint));
    assert.ok(decisionSteps({...data, facts: null}).every(row => !row.checkpoint && !row.cumulative));
  }
});

test('企业乙后续订正不能覆盖此前已知的值，无法定位的回执订正整场隔离', t => {
  const data = orgbravo(t, samples.map(([m, spend, orders]) => [m, m === 41 ? 100 : spend, orders]));
  assert.equal(data.room.corrected, true);
  assert.deepEqual(decisionSteps(data).map(r => r.status), ['observed', 'observed', 'corrected', 'corrected']);
  const revised = decisionSteps({...data, room: {...data.room, receiptCorrected: true}});
  assert.ok(revised.every(r => r.status === 'corrected' && !r.cumulative && !r.windows.length));
});

test('零成交和零消耗保留为零，过期及缺失读数不补零，同一时间的延迟回执不得提前采用', t => {
  const data = orgbravo(t, samples.map(([m]) => [m, 0, 0]));
  const [first] = decisionSteps(data);
  assert.equal(first.cumulative.orders, 0);
  assert.equal(first.cumulative.spendFen, 0);
  assert.equal(first.windows.length, 3);
  assert.ok(first.windows.every(w => w.orders === 0 && w.spendFen === 0));
  const stale = orgbravo(t, samples.filter(([m]) => m < 38 || m >= 40));
  const [row] = decisionSteps(stale);
  assert.equal(row.status, 'stale');
  assert.equal(row.cumulative, null);
  assert.deepEqual(row.windows, []);
  assert.deepEqual(decisionSteps({...data, at: stamp(39)}), []);
});

test('企业甲重复截止时间的数值冲突不能被后续增长抵消，过短的窗口不能外推', t => {
  const data = orgalpha(t);
  const duplicate = {...data.facts.find(p => p.through === stamp(41)), payments: 42};
  const rows = decisionSteps({...data, facts: [...data.facts, duplicate]});
  assert.deepEqual(rows.map(row => row.status), ['observed', 'corrected', 'corrected']);
  const short = decisionSteps({...data, facts: data.facts.filter(p => p.through >= stamp(37))});
  assert.deepEqual(short.map(row => row.windows.map(w => w.minutes)), [[], [3], [3, 5]]);
  assert.equal(short[0].cumulative.payments, 39);
});
