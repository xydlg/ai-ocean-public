// 回放场次均使用合成数据。
import assert from 'node:assert/strict';
import test from 'node:test';
import {episodeSession} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {buildOperatorSequences} from '../orgbravo/src/orgbravo/operator-sequences.mjs';
import {applyClosing} from '../core/src/company/operator-closing.mjs';
import {decisionProcess} from '../core/src/company/decision-steps.mjs';
import {gradeDecision} from '../core/src/company/decision-grade.mjs';
import {controlReview} from '../core/src/company/decision-control.mjs';
import {controlReview as td} from '../orgbravo/src/orgbravo/decision-control.mjs';
import {controlReview as dd} from '../orgalpha/src/orgalpha/decision-control.mjs';

const minute = 60_000;
const startedAt = Date.parse('2026-12-01T08:00:00+08:00');
const log = (m, change) => ({at: startedAt + m * minute, changes: [change]});
const bid = log(40, '出价: 380 -> 360'), budget = log(40, '日预算: 1000 -> 500');
const pause = log(40, '状态: 正常 -> 暂停');
const enable = m => log(m, '状态: 暂停 -> 正常');

function inspect(data, sequence) {
  const {room, facts, source, at} = data;
  const [episode] = applyClosing({...data, sequences: [sequence]}).sequences;
  const grade = gradeDecision(room, episode);
  const steps = decisionProcess({room, episode, facts, at});
  const input = {room, episode, grade, steps, facts, source};
  const before = structuredClone(input);
  const review = controlReview(input);
  assert.deepEqual(input, before);
  assert.deepEqual(gradeDecision(room, episode), grade);
  assert.deepEqual((room.company === 'orgalpha' ? dd : td)(input), review);
  assert.deepEqual(JSON.parse(JSON.stringify(review)), review);
  if (review) {
    assert.ok(review.text.length <= 100);
    assert.doesNotMatch(review.text, /[a-zA-Z]|\d{7}|成功|失败|建议|合成/u);
    assert.match(review.text, /不能.*归因到单个计划/u);
  }
  return {input, review};
}

function read(t, logs, rate, counts, endedMinutes = 105) {
  const samples = Array.from({length: endedMinutes - 1}, (_, i) => {
    const m = i + 1;
    return [m, Math.min(m, 41) * 100 + Math.max(0, m - 41) * rate, counts(m)];
  });
  const data = episodeSession(t, {startedAt, logs, samples, endedMinutes, finalSpendFen: 30000});
  return inspect(data, buildOperatorSequences(data)[0]);
}

const none = () => 0;
const replay = [
  ['企业乙模拟降速', 'orgbravo', 1712188800000, 1712196000000, [4, 1, 2, 3],
    [1712191830000, 1712191830000, 1712192130000, 1712192140000],
    [1712191200000, 1712191800000, 1712192160000, 1712192760000, 36000, 13000, 21000, 3],
    [1712190600000, 1712193360000, 68000, 41000, 0, 0],
    'slower', /36\.00元降至21\.00元.*前后均无企业乙实单.*操作期间记录3单.*控耗线索/u],
  ['企业甲模拟持平', 'orgalpha', 1712275200000, 1712282400000, [3, 4, 5, 1],
    [1712278205000, 1712278205000, 1712278210000, 1712278215000],
    [1712277600000, 1712278200000, 1712278230000, 1712278830000, 15000, 0, 15300, 0],
    [1712277000000, 1712279430000, 27000, 30000, 2, 1],
    'steady', /15\.00元变为15\.30元.*基本持平.*前后均无广告归因付费.*止损效果未定/u],
];

for (const [name, company, start, end, objects, times, main, longer, level, match] of replay) {
  test(name + '回放暂停后的整场耗速，保留原过程评级', () => {
    const ad = company === 'orgalpha';
    const room = {company, startedAt: start, endedAt: end, status: 'END', mature: true,
      ...(ad && {orderAnalysis: {source: 'ad', scope: 'room'}})};
    const changes = times.map(at => ({at, edition: 'marketing', source: 'platform', action: 'pause',
      previous: true, next: false, compound: false}));
    const part = (from, through, spendFen, n) => ({from, through, spendFen, [ad ? 'payments' : 'orders']: n});
    const [left, from, through, right, a, b, c, n] = main;
    const [first, last, earlier, later, pre, post] = longer;
    const during = part(from, through, b, n);
    const windows = [
      {minutes: 10, status: 'ready', before: part(left, from, a, 0), during, after: part(through, right, c, 0)},
      {minutes: 20, status: 'ready', before: part(first, from, earlier, pre), during, after: part(through, last, later, post)},
    ];
    const {input, review} = inspect({room, at: end + 15 * minute, facts: []}, {strategy: 'control', complete: true,
      quality: 'comparable', at: times[0], until: times.at(-1) + 1000, changes, objects, windows, primary: 10});
    assert.equal(input.episode.ambiguousPause, true);
    assert.equal(input.grade.level, 'path');
    assert.equal(review.level, level);
    assert.match(review.text, /组合暂停后整场仍有消耗，有继续投放迹象/u);
    assert.match(review.text, match);
  });
}

test('单独降价与减预算分开评估，按实际耗速保留百分之十的持平边界', t => {
  for (const [rate, level] of [[89, 'slower'], [90, 'steady'], [110, 'steady'], [111, 'faster']]) {
    const {review} = read(t, [[bid], []], rate, m => Math.min(m, 40));
    assert.equal(review.level, level);
    assert.match(review.text, /单独降价.*企业乙实单由10单变为0单.*复查转化减少风险/u);
  }
  const {review} = read(t, [[budget], []], 120, m => Math.max(m - 41, 0));
  assert.match(review.text, /单独减预算.*企业乙实单由0单变为10单/u);
  assert.equal(review.level, 'faster');
  const combined = read(t, [[bid, budget, pause], []], 80, none);
  assert.match(combined.review.text, /降价、减预算、暂停组合/u);
});

test('同组和跨组重启须核对原对象，另一户同号启用不算重启', t => {
  for (const when of [42, 60]) {
    const {review} = read(t, [[pause, enable(when)], []], 75, none);
    assert.equal(review.level, 'reopened');
    assert.match(review.text, /同一对象.*重新启用/u);
  }
  assert.equal(read(t, [[pause], [enable(60)]], 75, none).review.level, 'slower');
  assert.equal(read(t, [[enable(40)], []], 75, none).review, null);
});

test('停耗不证明止损，剔除临下播、确认收尾、干扰和不完整的窗口', t => {
  assert.equal(read(t, [[pause], []], 0, none).review.level, 'stopped');
  assert.equal(read(t, [[pause], []], 50, none, 56).review, null);
  assert.equal(read(t, [[pause], []], 50, none, 49).review, null);
  const {input} = read(t, [[pause], []], 75, none);
  for (const patch of [{reason: {code: 'closing'}}, {closing: true}, {complete: false}, {ownerEvidence: 'historical'},
    {corrected: true}, {primary: 5}]) {
    assert.equal(controlReview({...input, episode: {...input.episode, ...patch}}), null);
  }
  for (const patch of [{reportRegressed: true}, {corrected: true}, {mature: false}, {company: 'orgalpha'}]) {
    assert.equal(controlReview({...input, room: {...input.room, ...patch}}), null);
  }
  for (const status of ['partial', 'missing', 'uncertain', 'interference', 'corrected']) {
    const episode = structuredClone(input.episode);
    episode.windows.find(w => w.minutes === episode.primary).status = status;
    assert.equal(controlReview({...input, episode}), null);
  }
});

test('可识别已核实营销项目，旧的待核项目和混用转化口径的读数不提供控耗观察', t => {
  const {input} = read(t, [[bid], []], 80, none);
  input.episode.changes[0].edition = 'project';
  assert.equal(controlReview(input), null);
  input.episode.changes[0].edition = 'marketingProject';
  assert.equal(controlReview(input).level, 'slower');
  const main = input.episode.windows.find(w => w.minutes === input.episode.primary);
  main.after.payments = 1;
  assert.equal(controlReview(input), null);
});
