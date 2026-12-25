// 回放场次均使用合成数据。
import assert from 'node:assert/strict';
import test from 'node:test';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {buildOperatorSequences} from '../orgbravo/src/orgbravo/operator-sequences.mjs';
import {applyClosing} from '../orgbravo/src/orgbravo/operator-closing.mjs';
import {gradeDecision as orgbravo} from '../orgbravo/src/orgbravo/decision-grade.mjs';
import {gradeDecision as orgalpha} from '../orgalpha/src/orgalpha/decision-grade.mjs';
import {classifyStrategy as tdStrategy} from '../orgbravo/src/orgbravo/operator-strategies.mjs';
import {classifyStrategy as ddStrategy} from '../orgalpha/src/orgalpha/operator-strategies.mjs';

function recorded(key, [from, through, spent, count], rows) {
  const part = (from, through, spendFen, value) => ({from, through, spendFen, [key]: value});
  return rows.map(([minutes, start, spendBefore, a, end, spendAfter, b, status]) => ({
    minutes, status: status ?? 'ready', before: part(start, from, spendBefore, a),
    during: part(from, through, spent, count), after: part(through, end, spendAfter, b),
  }));
}

function sequence(room, classify, objects, changes, windows) {
  const episode = {at: changes[0].at, until: changes.at(-1).at + 1000, objects, changes,
    windows, primary: 10, complete: true, corrected: false, quality: 'comparable'};
  return {...episode, ...classify({room, episode})};
}

test('企业乙模拟场次按首末笔分段，期间四单不并入末笔后，结算订正未触及五个窗口', () => {
  const room = {company: 'orgbravo', startedAt: 1711929600000, endedAt: 1711940400000, mature: true, corrected: true};
  const changes = [
    [1711932060000, 'task', 'enable', false, true],
    [1711932480000, 'task', 'bid', 22000, 26000, 10, 30],
    [1711932960000, 'standard', 'bid', 20000, 21000],
    [1711933500000, 'standard', 'bid', 21000, 23000],
    [1711933980000, 'task', 'bid', 29900, 33350, 30, 45],
  ].map(([at, edition, action, previous, next, rateBefore, rateAfter]) => ({
    at, source: 'platform', edition, action, previous, next, compound: !!rateBefore,
    ...(rateBefore && {rateBefore, rateAfter}),
  }));
  const windows = recorded('orders', [1711932000000, 1711934040000, 70000, 4], [
    [3, 1711931820000, 4500, 1, 1711934220000, 12000, 0],
    [5, 1711931700000, 7500, 1, 1711934340000, 21000, 0],
    [10, 1711931400000, 15000, 1, 1711934640000, 42000, 0],
    [20, 1711930800000, 30000, 1, 1711935240000, 74000, 1],
    [30, 1711930200000, 48000, 2, 1711935840000, 98000, 2],
  ]);
  const episode = sequence(room, tdStrategy, [1, 1, 2, 2, 1], changes, windows);
  assert.equal(changes.at(-1).at - changes[0].at, 1_920_000);
  const grade = orgbravo(room, episode);
  assert.equal(grade.level, 'negative');
  assert.match(grade.reason, /期间有转化.*末笔后.*零转化/u);
  assert.equal(grade.signals.duringCount, 4);
  assert.deepEqual(grade.signals.windows.map(w => w.cost), [null, null, null, 1, 1]);
  assert.deepEqual(grade, orgbravo(room, {...episode, outcome: 'support', risk: 'favorable'}));
});

test('企业甲模拟场次付费三次到三次，主窗相差2000毫秒且成本降约5%，保留长窗风险', () => {
  const room = {company: 'orgalpha', startedAt: 1712102400000, endedAt: 1712108400000, mature: true};
  const changes = [1712105120000, 1712105150000, 1712105190000, 1712105220000].map((at, i) => {
    const next = i === 1 || i === 2;
    return {at, edition: 'marketing', action: next ? 'enable' : 'pause', source: 'platform',
      previous: !next, next, compound: false};
  });
  const windows = recorded('payments', [1712105100000, 1712105250000, 12000, 0], [
    [3, 1712104920000, 15000, 1, 1712105430000, 10000, 1],
    [5, 1712104800000, 25000, 1, 1712105550000, 20000, 2],
    [10, 1712104500000, 60000, 3, 1712105852000, 57000, 3],
    [20, 1712103900000, 110000, 6, 1712106450000, 98000, 3],
    [30, 1712103300000, 180000, 8, 1712107050000, 135000, 2, 'interference'],
  ]);
  const episode = sequence(room, ddStrategy, [1, 6, 7, 8], changes, windows);
  const {before, after} = windows[2];
  assert.equal(after.through - after.from - (before.through - before.from), 2000);
  assert.equal(episode.outcome, 'against');
  const grade = orgalpha(room, episode);
  assert.equal(grade.level, 'neutral');
  assert.match(grade.reason, /长窗.*风险/u);
  assert.deepEqual(grade.signals.windows.map(w => w.level), ['positive', 'positive', 'neutral', 'negative']);
  assert.deepEqual(grade.signals.windows[2], {minutes: 10, burn: 0, pace: 0, cost: 0, level: 'neutral'});
  assert.equal(orgbravo({...room, company: 'orgbravo'}, episode).level, 'path');
});

function replay(t, samples) {
  const input = episodeLedger(t, {samples}).read();
  const {sequences} = applyClosing({...input, sequences: buildOperatorSequences(input)});
  assert.equal(sequences.length, 1);
  return {room: input.room, episode: sequences[0]};
}

const samples = [[9, 0, 0], [19, 300, 2], [29, 500, 3], [34, 600, 3], [36, 650, 3], [39, 800, 4],
  [41, 850, 4], [44, 950, 4], [46, 1020, 4], [51, 1100, 6]];

test('实测短窗反向只提醒，长窗反向降为冲突，缺主窗只观察', t => {
  const short = replay(t, samples);
  const grade = orgbravo(short.room, short.episode);
  assert.equal(grade.level, 'positive');
  assert.equal(grade.signals.shortReversal, true);
  assert.match(grade.reason, /短窗/u);
  const long = replay(t, [...samples, [61, 2450, 6], [71, 5700, 7]]);
  const conflict = orgbravo(long.room, long.episode);
  assert.equal(conflict.level, 'conflict');
  assert.equal(conflict.signals.longReversal, true);
  const limited = replay(t, samples.slice(0, -1));
  assert.equal(orgbravo(limited.room, limited.episode).level, 'watch');
});

test('隔离收尾、暂停待核、托管、订正及不完整证据，干扰仅观察，结果只含固定内容', t => {
  const {room, episode} = replay(t, samples);
  const original = structuredClone(episode);
  const status = value => episode.windows.map(w => w.minutes === 10 ? {...w, status: value} : w);
  for (const [patch, level] of [
    [{closing: true}, 'closing'], [{strategy: 'closing'}, 'closing'], [{reason: {code: 'closing'}}, 'closing'],
    [{ambiguousPause: true}, 'path'], [{strategy: 'managed'}, 'path'],
    [{changes: episode.changes.map(c => ({...c, source: 'managed'}))}, 'path'],
    [{ownerEvidence: 'historical'}, 'path'], [{complete: false}, 'path'], [{quality: 'incomplete'}, 'path'],
    [{corrected: true}, 'path'], [{windows: status('corrected')}, 'path'], [{windows: status('interference')}, 'watch'],
    [{strategy: '外部文字'}, 'path'], [{strategy: 'mixed'}, 'watch'],
  ]) {
    const grade = orgbravo(room, {...episode, risk: '外部文字', ...patch});
    assert.equal(grade.level, level);
    assert.deepEqual(Object.keys(grade), ['level', 'reason', 'signals']);
    assert.ok(grade.reason.length > 0 && grade.reason.length <= 42);
    assert.doesNotMatch(JSON.stringify(grade), /外部文字/u);
    assert.deepEqual(JSON.parse(JSON.stringify(grade)), grade);
  }
  assert.deepEqual(episode, original);
});

test('耗速和成本的百分之十边界按分精确比较，停耗及缺失读数不能计为改善', t => {
  for (const [spendFen, count, expected] of [
    [899, 2, 'positive'], [900, 2, 'neutral'], [1100, 2, 'neutral'], [1101, 2, 'negative'],
    [0, 1, 'watch'], [0, 0, 'watch'], [1000, 0, 'negative'],
  ]) {
    const {room, episode} = replay(t, [[29, 0, 0], [39, 1000, 2], [41, 1100, 3], [51, 1100 + spendFen, 3 + count]]);
    const {level, signals} = orgbravo(room, episode);
    assert.equal(level, expected);
    if (!spendFen || !count) assert.equal(signals.windows[0].cost, null);
    const missing = structuredClone(episode);
    missing.windows.find(w => w.minutes === 10).after.orders = null;
    assert.equal(orgbravo(room, missing).level, 'path');
  }
});
