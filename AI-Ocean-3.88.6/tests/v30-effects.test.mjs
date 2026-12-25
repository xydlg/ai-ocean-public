// 回放场次均使用合成数据。
import assert from 'node:assert/strict';
import test from 'node:test';
import {episodeSession} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {buildOperatorSequences} from '../orgbravo/src/orgbravo/operator-sequences.mjs';
import {applyClosing} from '../orgbravo/src/orgbravo/operator-closing.mjs';
import {gradeDecision as tdGrade} from '../orgbravo/src/orgbravo/decision-grade.mjs';
import {decisionEffects as tdEffects} from '../orgbravo/src/orgbravo/decision-effects.mjs';
import {classifyStrategy} from '../orgalpha/src/orgalpha/operator-strategies.mjs';
import {gradeDecision as ddGrade} from '../orgalpha/src/orgalpha/decision-grade.mjs';
import {decisionEffects as ddEffects} from '../orgalpha/src/orgalpha/decision-effects.mjs';

const startedAt = Date.parse('2026-12-07T08:00:00+08:00');
const minutes = [3, 5, 10, 20, 30];
const samples = orders => [
  ...[9, 19, 29, 34, 36, 39, 41].map(m => [m, m * 100, m]),
  ...orders.map((n, i) => [41 + minutes[i], 4100 + minutes[i] * 100, 41 + n])
];

function read(room, episode, grade, effects) {
  const original = structuredClone({room, episode, grade});
  const result = effects(room, episode, grade);
  assert.deepEqual({room, episode, grade}, original);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.ok(result.text.length > 0 && result.text.length <= 105);
  assert.doesNotMatch(result.text, /合成|导致|带来|促成|达标|NaN|Infinity|undefined|\d{7}/u);
  return result;
}

function replay(t, options) {
  const input = episodeSession(t, {startedAt, ...options});
  const {sequences} = applyClosing({...input, sequences: buildOperatorSequences(input)});
  assert.equal(sequences.length, 1);
  const {room} = input, [episode] = sequences;
  const grade = tdGrade(room, episode);
  return {room, episode, grade, ...read(room, episode, grade, tdEffects)};
}

test('企业乙归档按每个合格窗口独立比较，主窗持平时仍能识别两个方向的变化', t => {
  for (const [orders, kind, phrase] of [
    [[6, 9, 10, 11, 12], 'reversal', /短窗3、5分钟改善.*主窗10分钟持平.*长窗20、30分钟走弱.*先好后差/u],
    [[1, 2, 10, 30, 45], 'delayed', /短窗3、5分钟走弱.*主窗10分钟持平.*长窗20、30分钟改善.*延迟改善/u],
    [[3, 5, 10, 20, 30], 'flat', /基本持平/u],
    [[6, 7, 8, 25, 35], 'mixed', /各窗有分歧/u],
    [[3, 7, 10, 27, 38], 'mixed', /3分钟持平、5分钟改善.*主窗10分钟持平.*各窗有分歧/u],
    [[4, 7, 16, 32, 48], 'positive', /各窗改善/u],
    [[1, 2, 5, 10, 15], 'negative', /各窗走弱/u],
  ]) {
    const row = replay(t, {samples: samples(orders)});
    assert.equal(row.kind, kind, row.text);
    assert.match(row.text, phrase);
    assert.match(row.text, /企业乙实单.*不能归因/u);
    assert.doesNotMatch(row.text, /付费/u);
    if (orders[2] === 10) {
      assert.equal(row.grade.level, 'neutral');
      assert.equal(row.grade.signals.duringCount, 2);
      assert.match(row.text, /10→10单，每单1\.00→1\.00元/u);
    }
  }
});

test('企业甲模拟场次按广告归因付费核算，主窗差2000毫秒，干扰的30分钟窗不参与', () => {
  const room = {company: 'orgalpha', startedAt: 1712102400000, endedAt: 1712108400000, mature: true};
  const changes = [1712105120000, 1712105150000, 1712105190000, 1712105220000].map((at, i) => {
    const next = i === 1 || i === 2;
    return {at, edition: 'marketing', action: next ? 'enable' : 'pause', source: 'platform',
      previous: !next, next, compound: false};
  });
  const during = {from: 1712105100000, through: 1712105250000, spendFen: 12000, payments: 0};
  const windows = [
    [3, 1712104920000, 15000, 1, 1712105430000, 10000, 1],
    [5, 1712104800000, 25000, 1, 1712105550000, 20000, 2],
    [10, 1712104500000, 60000, 3, 1712105852000, 57000, 3],
    [20, 1712103900000, 110000, 6, 1712106450000, 98000, 3],
    [30, 1712103300000, 180000, 8, 1712107050000, 135000, 2, 'interference'],
  ].map(([minutes, from, prior, a, through, next, b, status]) => ({minutes, status: status ?? 'ready', during,
    before: {from, through: during.from, spendFen: prior, payments: a},
    after: {from: during.through, through, spendFen: next, payments: b}}));
  const row = {at: changes[0].at, until: changes.at(-1).at + 1000, objects: [1, 6, 7, 8], changes, windows,
    primary: 10, complete: true, corrected: false, quality: 'comparable'};
  const episode = {...row, ...classifyStrategy({room, episode: row})};
  const grade = ddGrade(room, episode);
  const {kind, text} = read(room, episode, grade, ddEffects);
  assert.equal(grade.level, 'neutral');
  assert.equal(kind, 'reversal', text);
  assert.match(text, /广告归因付费.*主窗10分钟持平.*3→3次，每次200\.00→190\.00元.*长窗20分钟走弱.*先好后差/u);
  assert.doesNotMatch(text, /30分钟|实单|订单|每单/u);
  assert.equal(ddEffects({...room, company: 'orgbravo'}, episode, grade).kind, 'uncertain');
  assert.equal(ddEffects({...room, orderAnalysis: {source: 'ad', scope: 'window'}}, episode, grade).kind, 'uncertain');
});

test('缺少十分钟窗时采用实际主窗，仅有短窗或独立主窗时不推断过程', t => {
  const data = samples([6, 9, 10, 11, 12]);
  const longer = replay(t, {samples: data.filter(([m]) => m !== 51)});
  assert.equal(longer.episode.primary, 20);
  assert.match(longer.text, /主窗20分钟走弱.*长窗30分钟走弱/u);
  const short = replay(t, {samples: data.filter(([m]) => m < 51)});
  assert.equal(short.kind, 'uncertain');
  assert.doesNotMatch(short.text, /改善|走弱/u);
  const single = replay(t, {samples: data.filter(([m]) => [29, 39, 41, 51].includes(m))});
  assert.equal(single.kind, 'uncertain');
  assert.match(single.text, /短窗无可比读数.*主窗10分钟持平.*长窗无可比读数/u);
});

test('成本边界与实测时长沿用评分器，零单或停耗不推算成本', t => {
  for (const [m, spend, orders, level, phrase] of [
    [51, 1100, 10, 'neutral', /持平.*每单1\.00→1\.10元/u],
    [51, 1101, 10, 'negative', /走弱/u],
    [53, 1000, 10, 'negative', /走弱.*10→10单，速度放慢/u],
    [51, 1000, 0, 'negative', /降为零.*10→0单，成本不可比/u],
    [51, 0, 1, 'watch', /未定.*10→1单，成本不可比/u],
  ]) {
    const row = replay(t, {samples: [[29, 2900, 29], [39, 3900, 39], [41, 4100, 41], [m, 4100 + spend, 41 + orders]]});
    assert.equal(row.grade.level, level);
    assert.match(row.text, phrase);
  }
});

test('收尾、待核暂停和托管单独保留，暂停长窗跨入收尾单独排除', t => {
  const logs = [[{changes: ['状态: 正常 -> 暂停']}], []];
  const ending = replay(t, {logs, endedMinutes: 50});
  assert.equal(ending.episode.closing, true);
  assert.match(ending.text, /收尾/u);
  const ambiguous = replay(t, {logs, samples: samples([0, 0, 0, 0, 0]).map(([m, fen]) => [m, fen, 0])});
  assert.equal(ambiguous.episode.ambiguousPause, true);
  assert.match(ambiguous.text, /暂停原因待核/u);
  const managed = replay(t, {logs: [[], []], controls: [{source: 'managed', at: startedAt + 40 * 60_000, delay: 500}]});
  assert.equal(managed.kind, 'uncertain');
  assert.match(managed.text, /托管/u);
  const pause = replay(t, {logs, endedMinutes: 71});
  assert.match(pause.text, /长窗20分钟持平/u);
  assert.doesNotMatch(pause.text, /30分钟/u);
});

test('局部订正保留更早的干净窗口，旧评分不能覆盖补注、跨场、缺数或主窗订正', t => {
  const {room, episode, grade} = replay(t, {samples: samples([6, 9, 10, 11, 12])});
  const correction = from => ({...episode, corrected: true, windows: episode.windows.map(w =>
    w.minutes >= from ? {...w, status: 'corrected'} : w)});
  const early = correction(20);
  const partial = read(room, early, tdGrade(room, early), tdEffects);
  assert.match(partial.text, /主窗10分钟持平.*长窗无可比读数/u);
  assert.doesNotMatch(partial.text, /走弱|先好后差/u);
  const broken = structuredClone(episode);
  broken.windows[2].after.orders = null;
  for (const sample of [broken, correction(10), {...episode, reason: {code: 'closing'}}, {...episode, roomId: '999'},
    {...episode, corrected: true}, {...episode, complete: false}, {...episode, windows: episode.windows.slice(0, 2)}]) {
    const result = read(room, sample, grade, tdEffects);
    assert.equal(result.kind, 'uncertain');
    assert.doesNotMatch(result.text, /改善|走弱|持平|先好后差/u);
  }
});

test('长金额与各档方向不同同时出现时保留五档方向和归因限制，不截断中文', t => {
  const large = scale => replay(t, {finalSpendFen: 10_000_000_000 * scale, finalOrders: 210 * scale,
    samples: samples([3, 7, 10, 27, 28]).map(([m, fen, count]) => [m, fen * 900000 * scale, count * scale])});
  const original = large(1);
  assert.match(original.text, /每单900000\.00→900000\.00元/u);
  const row = large(1000);
  assert.equal(row.kind, 'mixed');
  assert.match(row.text, /3分钟持平、5分钟改善.*主窗10分钟持平.*20分钟改善、30分钟持平.*不能归因。$/u);
  assert.doesNotMatch(row.text, /每单|→/u);
});

test('放量后仅成本下降时单列速度，不能当成放量改善或全面持平', t => {
  const data = samples(minutes).map(([m, fen, count]) => [m, m > 41 ? 4100 + 80 * (m - 41) : fen, count]);
  const row = replay(t, {samples: data, logs: [[{changes: ['修改 出价: 360.00 -> 380.00']}], []]});
  assert.equal(row.episode.strategy, 'scale');
  assert.equal(row.kind, 'uncertain');
  assert.match(row.text, /主窗10分钟成本下降、速度持平/u);
  assert.doesNotMatch(row.text, /各窗改善|基本持平/u);
});
