import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {episodeSession} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {decisionHolds as tdHolds} from '../orgbravo/src/orgbravo/decision-holds.mjs';
import {buildOperatorSequences as tdSequences} from '../orgbravo/src/orgbravo/operator-sequences.mjs';
import {decisionHolds as ddHolds} from '../orgalpha/src/orgalpha/decision-holds.mjs';
import {buildOperatorSequences as ddSequences} from '../orgalpha/src/orgalpha/operator-sequences.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {createOperatorCatalog} from '../orgalpha/src/orgalpha/operator-catalog.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000;
const startedAt = Date.parse('2026-12-10T08:00:00+08:00');
const stamp = m => startedAt + m * minute;
const log = {at: stamp(60), operator: '测试投手', objectType: '单元', objectId: '91', objectName: '测试单元',
  title: '修改', changes: ['修改 出价: 380.00 -> 360.00']};

function orgbravo(t, {end, samples, logs, missing}) {
  const input = episodeSession(t, {startedAt, endedMinutes: end, samples, logs: missing ? [logs] : [logs, []]});
  return {...input, episodes: tdSequences(input)};
}

function orgalpha(t, {end, samples, logs, missing}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accountId = '7102', accountIds = [accountId], awemeId = 'holds_dd';
  const accounts = [{accountId, name: null, awemes: [{awemeId}]}];
  let at = startedAt, full;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const activity = createKnowledgeActivity({db}), store = createActivityStore(db);
  const catalog = createOperatorCatalog({db, now, activity, roster: createRoster({db, now})});
  const archive = createAdArchive(db);
  const live = {company: 'orgalpha', roomId: '701', anchorId: '801', awemeId, accountIds, startedAt,
    status: 'LIVING', endedAt: null, adEligible: true};
  const endedAt = stamp(end), last = stamp(end + 5);
  store.remember(live, accountId, {standard: [], marketing: [{id: '91', projectId: '90', awemeId}], tasks: []}, stamp(1));
  if (!missing) store.save({...live, status: 'END', endedAt}, accountId, logs,
    {through: endedAt - 1, reconciled: last, last, status: 'ok'});
  for (const [m, fen, paid, status] of [...samples, [end, end * 100, end, 'END']]) {
    const observedAt = status === 'END' ? stamp(end + 15) : stamp(m);
    at = observedAt + 5000;
    const room = {...live, status, observedAt, endedAt: status === 'END' ? endedAt : null,
      adSamples: [{accountId, at: observedAt, fen, paid}]};
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room',
      targetCostFen: 200, targetCount: 80}, observedAt);
    full = {company: 'orgalpha', version: '2.0', asOf: at, accounts, rooms: [room],
      health: {directoryReady: true, directoryAt: at, ordersEnabled: false}};
    if (status === 'END') archive.record([room], at);
    catalog.record(full);
  }
  db.exec('PRAGMA query_only=ON');
  const [session] = catalog.history(full, accountIds, at, {}, true).visible;
  const room = {...session, evidenceAt: at};
  const source = activity.decisions(room, new Set(accountIds), at);
  source.interference.push(...room.interruptions);
  const input = {room, facts: room.facts, source, at};
  return {...input, episodes: ddSequences(input)};
}

for (const [company, read, holds, count] of [
  ['企业乙', orgbravo, tdHolds, 'orders'], ['企业甲', orgalpha, ddHolds, 'payments'],
]) {
  function history(t, {end = 150, pause, skip = [], missing, logs = [log], correction, flat = false} = {}) {
    const samples = [];
    for (let m = 1; m < end; m++) {
      if (skip.includes(m)) continue;
      const value = flat ? Math.min(m, 81) : m;
      samples.push([m, value * 100, value, m === pause ? 'PAUSE' : 'LIVING']);
      if (correction === m) samples.push([m, value * 100 + 1, value, 'LIVING']);
    }
    return read(t, {end, samples, logs, missing});
  }

  test(company + '只取本场同阶段的连续实测段，整组前后观察窗不复用，结果可直接持久化', t => {
    const input = history(t);
    assert.equal(input.episodes[0].quality, 'comparable');
    const rows = holds(input);
    assert.deepEqual(rows.map(row => row.at), [stamp(81), stamp(101)]);
    assert.deepEqual(rows, JSON.parse(JSON.stringify(rows)));
    assert.deepEqual(holds(input), rows);
    assert.deepEqual(rows[0], {stage: 'steady', at: stamp(81), minutes: 10,
      evidenceAt: stamp(91) + (count === 'orders' ? 10000 : 5000),
      before: {from: stamp(71), through: stamp(81), spendFen: 1000, [count]: 10},
      after: {from: stamp(81), through: stamp(91), spendFen: 1000, [count]: 10}});
    assert.equal(rows[1].before.from, rows[0].after.through);
    assert.deepEqual(holds(history(t, {flat: true}))[0].after,
      {from: stamp(81), through: stamp(91), spendFen: 0, [count]: 0});
  });

  test(company + '日志未齐、证据未到、订正及下播前十分钟均不作为对照', t => {
    const input = history(t), missing = history(t, {missing: true});
    assert.equal(missing.source.complete, false);
    assert.deepEqual(holds({...input, source: missing.source}), []);
    assert.deepEqual(holds({...input, at: input.at - 1}), []);
    assert.deepEqual(holds({...input, facts: null}), []);
    const corrected = history(t, {correction: 81});
    assert.ok(corrected.room.corrected || corrected.facts.some(row => row.corrected));
    assert.deepEqual(holds(corrected), []);
    assert.deepEqual(holds(history(t, {end: 100})), []);
    assert.equal(holds(history(t, {end: 101}))[0].after.through, stamp(91));
  });

  test(company + '以整组末笔操作为界，跨越第 120 分钟的对照须剔除', t => {
    const input = history(t, {logs: [log, {...log, at: stamp(70), changes: ['修改 出价: 360 -> 380']}]});
    assert.equal(input.episodes[0].changes.length, 2);
    assert.deepEqual(holds(input).map(row => row.before.from), [stamp(81)]);
    const irregular = holds(history(t, {skip: [81, 82, 93]}));
    assert.deepEqual(irregular.map(({before, after}) =>
      [before.from, before.through, after.through]), [[stamp(71), stamp(83), stamp(94)], [stamp(94), stamp(104), stamp(114)]]);
  });

  test(company + '直播中断、采样缺口及其他操作只截断相关窗口', t => {
    const interrupted = history(t, {pause: 82});
    const gap = history(t, {skip: [85, 86, 87, 88]});
    const extra = history(t, {logs: [log, {...log, at: stamp(87), changes: ['修改 未知设置: 1 -> 2']}]});
    assert.ok(extra.source.interference.length);
    for (const [input, resume] of [[interrupted, 83], [gap, 89], [extra, 88]]) {
      const rows = holds(input);
      assert.equal(rows.length, 1);
      assert.ok(rows[0].before.from >= stamp(resume));
      assert.ok(rows[0].after.through < stamp(120));
    }
  });
}

test('企业乙按最早一户的采样时间判断开场边界，避免跨阶段', t => {
  const samples = Array.from({length: 149}, (_, index) => {
    const m = index + 1;
    return [m, m * 100, m, 'LIVING', 10000, m === 30 ? 30000 : 0];
  });
  const input = orgbravo(t, {end: 150, samples, logs: [{...log, at: stamp(75)}]});
  assert.equal(tdHolds(input)[0].before.from, stamp(31));
});
