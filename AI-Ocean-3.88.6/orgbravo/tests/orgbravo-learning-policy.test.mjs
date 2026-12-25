import assert from 'node:assert/strict';
import test from 'node:test';
import {cardRelations, matchCondition, rankCards, sampleStance, scoreCard, staleMs} from '../src/orgbravo/learning-policy.mjs';

const day = 86_400_000;
const start = Date.UTC(2026, 7, 1);
const at = start + 15 * day;
const condition = {binding: '同主播与授权户组', accountId: null, edition: 'room', action: 'observe', stage: 'steady',
  band: 'within', product: '日常装', promotion: false, targetCostFen: 1000, targetOrders: 20};
const card = {id: '成本达标', version: 1, createdAt: start, updatedAt: start, origin: 'auto', mode: 'auto',
  sourceRoomId: '9100', text: '本场后续核算窗口实单成本预计达标。', stance: 'within', condition};
const context = {...condition, roomId: '9200', startedAt: at - 60_000};

function sample(n, overrides = {}) {
  const startedAt = start + n * day;
  return {...condition, id: '读点' + n, roomId: String(9100 + n), startedAt, at: startedAt + 600_000,
    endedAt: startedAt + 3_600_000, availableAt: startedAt + 4_200_000,
    mature: true, confounded: false, spendFen: 2000, orders: 2, ...overrides};
}

const series = outcomes => [...outcomes].map((hit, i) => sample(i + 1, {orders: hit === '+' ? 2 : 0}));
const score = (samples, args = {}) => scoreCard({card, samples, context, at, ...args});
const rank = (cards, samples, args = {}) => rankCards({cards, samples, context, at, ...args});

test('开播星期和时段按北京时间取值，跨日延用开播时刻，不同细分互不冲突，宽泛规则不重复投票', () => {
  const weekly = {...card, id: '周末', condition: {...condition, weekGroup: 'weekend', openingPeriod: 'morning'}};
  const weekdays = {...card, id: '周中', stance: 'over', condition: {...condition, weekGroup: 'weekday'}};
  const evening = {...card, id: '晚间', stance: 'over', condition: {...condition, openingPeriod: 'evening'}};
  const next = {...context, startedAt: Date.UTC(2026, 7, 16, 0)};
  const rows = series('++++++++++++++');
  const stats = scoreCard({card: weekly, samples: rows, at, context: next});
  assert.equal(stats.independent, 4);
  assert.deepEqual(stats.segments, [{weekGroup: 'weekend', openingPeriod: 'morning', support: 4, against: 0}]);
  assert.equal(stats.eligible, true);
  const original = score(rows);
  assert.equal(original.independent, 14);
  assert.equal(original.segments.length, 2);
  assert.equal(rank([card, weekly], rows, {context: next}).length, 1);
  assert.deepEqual(cardRelations([weekly, weekdays, evening]).get(weekly.id), {conflicts: [], duplicates: []});
  assert.deepEqual(cardRelations([card, weekly, weekdays]).get(card.id), {conflicts: [weekdays.id], duplicates: []});
  const friday = Date.UTC(2026, 7, 14, 15, 59);
  const contextAt = startedAt => ({...context, startedAt, through: startedAt + 2 * 3_600_000});
  assert.equal(matchCondition(weekdays.condition, contextAt(friday)), true);
  assert.equal(matchCondition(evening.condition, contextAt(friday)), true);
  assert.equal(matchCondition(weekdays.condition, contextAt(friday + 60_000)), false);
  assert.equal(matchCondition(evening.condition, contextAt(friday + 60_000)), false);
  assert.equal(matchCondition(weekly.condition, contextAt(Date.UTC(2026, 7, 14, 22))), true);
  assert.equal(matchCondition(weekly.condition, contextAt(Date.UTC(2026, 7, 15, 4))), false);
  assert.equal(matchCondition({...condition, weekGroup: '任意'}, next), false);
  assert.equal(matchCondition({...condition, openingPeriod: 'undefined'}, next), false);
});

test('达标和风险只看同窗实单与核算消耗，零单正花费计超标，空窗、缺失与干扰均不评分', () => {
  assert.equal(sampleStance(sample(1)), 'within');
  assert.equal(sampleStance(sample(1, {spendFen: 2001})), 'over');
  assert.equal(sampleStance(sample(1, {spendFen: 0})), null);
  assert.equal(sampleStance(sample(1, {orders: 0, paid: 99})), 'over');
  for (const fields of [{spendFen: 0, orders: 0}, {spendFen: null}, {orders: -1}, {orders: 1.5}, {confounded: true},
    {mature: false}, {mature: undefined}, {confounded: null}, {targetCostFen: null}, {targetOrders: Number.MAX_SAFE_INTEGER}]) {
    assert.equal(sampleStance(sample(1, fields)), null);
    assert.equal(score([sample(1, fields)]).independent, 0);
  }
  assert.equal(score(series('-')).axes.risk, 100);
  assert.equal(score(series('-'), {card: {...card, stance: 'over'}}).support, 1);
});

test('零消耗有实单不能验证任一方向的经验，订正为零后撤回原支持和引用资格', () => {
  const positive = series('+++');
  const latest = positive.at(-1);
  const correction = {...latest, spendFen: 0, availableAt: latest.availableAt + 1};
  const revised = [...positive, correction];
  assert.equal(rank([card], positive).length, 1);
  assert.deepEqual(score(revised), score(positive.slice(0, 2)));
  assert.deepEqual(rank([card], revised), []);
  const risk = {...card, stance: 'over'};
  assert.deepEqual(score([correction], {card: risk}), score([], {card: risk}));
  assert.equal(score([{...correction, spendFen: 1, orders: 0}], {card: risk}).support, 1);
});

test('绑定、操作户、版别、动作、阶段、成本带、商品和促销严格匹配，两项目标浮动不超过两成', () => {
  assert.equal(matchCondition(condition, context), true);
  for (const fields of [{binding: '其他户组'}, {accountId: '99'}, {edition: 'marketing'}, {action: 'enable'},
    {stage: 'late'}, {band: 'over'}, {product: ''}, {promotion: true}, {targetOrders: 15}, {targetOrders: 25},
    {targetCostFen: 799}, {targetCostFen: 1201}, {targetOrders: null}, {targetCostFen: null}]) {
    const other = {...context, ...fields};
    assert.equal(matchCondition(condition, other), false);
    assert.deepEqual(rank([card], series('++++'), {context: other, shadow: true}), []);
    assert.equal(score([sample(1, fields)]).independent, 0);
  }
  assert.equal(matchCondition(condition, {...context, targetCostFen: 800, targetOrders: 24}), true);
  assert.equal(matchCondition(condition, {...context, targetCostFen: 1200, targetOrders: 16}), true);
  assert.equal(matchCondition({}, {}), false);
  assert.equal(matchCondition({...condition, stage: '无效'}, {...context, stage: '无效'}), false);
  const exact = score(series('+++'));
  const close = score(series('+++'), {context: {...context, targetCostFen: 800}});
  assert.equal(exact.axes.relevance, 100);
  assert.equal(close.axes.relevance, 80);
  assert.ok(close.score < exact.score);
  const global = score(series('+++'), {context: null});
  assert.equal(global.axes.relevance, null);
  assert.equal(global.score, exact.score);
  assert.equal(global.independent, 3);
});

test('按当前目标重算支持、反例和风险，保留原目标与原判，过宽的历史目标不能借卡片间接入选', () => {
  for (const [stance, targetCostFen, spendFen, originalStance] of [
    ['within', 1200, 1100, 'within'], ['over', 900, 950, 'over'],
  ]) {
    const current = {...card, stance};
    const history = Array.from({length: 8}, (_, i) => sample(i + 1, {targetCostFen, spendFen, orders: 1}));
    const result = score(history, {card: current});
    assert.deepEqual([result.support, result.against, result.eligible], [0, 8, false]);
    assert.equal(result.axes.risk, stance === 'within' ? 9 : 0);
    assert.deepEqual(result.examples[0], {roomId: history[7].roomId, at: history[7].at, support: false,
      spendFen, orders: 1, originalTargetCostFen: targetCostFen, originalStance});
    assert.equal(score(history, {card: current, context: null}).against, 8);
    assert.equal(score(history, {card: current, context: {...context, targetCostFen}}).support, 8);
    assert.equal(sampleStance(history[0]), originalStance);
    assert.deepEqual(rank([current], history), []);
  }
  const tighter = {...context, targetCostFen: 800};
  assert.equal(score([sample(1, {targetCostFen: 1200})], {context: tighter}).independent, 0);
  assert.equal(score([sample(1, {targetCostFen: 960, spendFen: 1600})], {context: tighter}).support, 1);
});

test('跨目标的历史订单可重算成本方向，原目标下冻结的预测误差不当作当前目标效用', () => {
  const history = series('+++').map(row => ({...row, targetCostFen: 1200}));
  const utilities = history.map(({roomId, availableAt}) => ({cardId: card.id, version: card.version,
    roomId, availableAt, delta: -0.1}));
  const current = score(history, {utilities});
  assert.deepEqual([current.support, current.utilitySamples, current.axes.utility], [3, 0, null]);
  const original = score(history, {utilities, context: {...context, targetCostFen: 1200}});
  assert.deepEqual([original.support, original.utilitySamples, original.utilityDeclined], [3, 3, true]);
});

test('调幅严格区分方向和百分点数，旧卡和未知方向均不得参与正式引用或影子投票', () => {
  const task = {action: 'adjust', accountId: '19', edition: 'task'};
  const adjustment = {...task, rateDelta: 2};
  const current = {...card, condition: {...condition, ...adjustment}};
  const here = {...context, ...adjustment};
  const rows = series('+++').map(row => ({...row, ...adjustment}));
  assert.equal(rank([current], rows, {context: here}).length, 1);
  for (const rateDelta of [undefined, null, 0, -2, 1, 3, 6, -6, 2.5, '2']) {
    const other = {...current, id: '另一调幅', condition: {...current.condition, rateDelta}};
    const samples = rows.map(row => ({...row, rateDelta}));
    assert.equal(matchCondition(current.condition, {...here, rateDelta}), false);
    assert.equal(score(samples, {card: current, context: here}).independent, 0);
    assert.deepEqual(rank([other], rows, {context: here, shadow: true}), []);
    assert.deepEqual(cardRelations([current, {...other, stance: 'over'}]).get(current.id).conflicts, []);
  }
  const legacy = {...current, condition: {...condition, ...task}};
  const old = series('+++').map(row => ({...row, ...task}));
  assert.equal(score(old, {card: legacy, context: null}).eligible, false);
  assert.match(score(old, {card: legacy, context: null}).reason, /调幅/u);
  assert.deepEqual(rank([legacy], old, {context: {...context, ...task}, shadow: true}), []);
  assert.equal(matchCondition({...condition, rateDelta: 1}, {...context, rateDelta: 1}), false);
});

test('仅纳入版本生效后开播、截至本场开播前已结束且可见的其他场次，迟到修订不改变旧分数', () => {
  const valid = sample(1);
  const rejected = [sample(2, {roomId: card.sourceRoomId}), sample(3, {roomId: context.roomId}),
    sample(4, {startedAt: card.updatedAt}), sample(5, {at: start}), sample(6, {endedAt: start}),
    sample(7, {endedAt: context.startedAt, availableAt: at}), sample(8, {availableAt: context.startedAt}),
    sample(9, {availableAt: at + 1}), sample(10, {availableAt: start}), sample(11, {availableAt: null}),
    {...valid, orders: 0, availableAt: at + 1}];
  assert.deepEqual(score([valid, ...rejected]), score([valid]));
  assert.equal(score([valid, ...rejected], {context: null}).independent, 4);
  assert.equal(score([valid, {...valid, orders: 0, availableAt: at + 1}], {context: null, at: at + 1}).against, 1);
  assert.equal(score([valid, {...valid, confounded: true, availableAt: at - day}]).independent, 0);
  assert.deepEqual(rank([{...card, sourceRoomId: context.roomId}], series('+++'), {shadow: true}), []);
  assert.deepEqual(rank([{...card, updatedAt: at + 1}], series('+++'), {shadow: true}), []);
});

test('同场相同读点和重复回包只计一次，窗口相反时按多数判定，平票保留真实反例', () => {
  const row = sample(1);
  const duplicate = {...row, id: '同一时刻'};
  const missed = {...row, id: '下一读点', at: row.at + 60_000, orders: 0};
  const tied = score([row, row, duplicate, missed, missed]);
  assert.deepEqual([tied.independent, tied.support, tied.against], [1, 0, 1]);
  assert.deepEqual(tied.examples, [{roomId: row.roomId, at: missed.at, support: false, spendFen: 2000, orders: 0}]);
  const final = {...row, id: '再一读点', at: row.at + 120_000};
  const majority = score([row, duplicate, missed, final]);
  assert.equal(majority.support, 1);
  assert.equal(majority.axes.risk, 100);
  assert.equal(majority.examples[0].at, final.at);
  assert.deepEqual(score([final, missed, row, duplicate]), majority);
  assert.equal(score([row, sample(2, {id: row.id})]).independent, 2);
});

test('同一可见时间的相互矛盾记录不靠输入顺序裁决，后续有明确修订时才恢复', () => {
  const a = sample(1), b = {...a, orders: 0};
  assert.equal(score([a, b]).independent, 0);
  assert.deepEqual(score([a, b]), score([b, a]));
  assert.equal(score([a, {...b, id: '另一个读点编号'}]).independent, 0);
  assert.equal(score([a, {...b, id: '另一场次', at: b.at + 1, startedAt: b.startedAt + 1}]).independent, 0);
  assert.equal(score([a, b, {...a, availableAt: a.availableAt + 1}]).support, 1);
  assert.equal(score([{...a, availableAt: a.endedAt - 1}]).independent, 0);
});

test('同场每分钟重复读数不能把平票反例变为支持，边界相接的独立窗口仍可计票', () => {
  function window(n, minute, spendFen) {
    const {startedAt} = sample(n);
    const through = startedAt + minute * 60_000;
    return sample(n, {id: n + '-' + minute, through, at: through, durationMs: 600_000,
      endedAt: startedAt + 80 * 60_000, availableAt: startedAt + 95 * 60_000,
      targetCostFen: 10_000, spendFen, orders: 1});
  }
  const current = {...card, condition: {...condition, targetCostFen: 10_000}};
  const evaluate = samples => scoreCard({card: current, samples, at});
  const rows = [1, 2, 3].map(n => window(n, 40, 7000));
  rows.push(window(3, 60, 12000));
  const original = evaluate(rows);
  assert.deepEqual([original.independent, original.support, original.against, original.eligible], [3, 2, 1, false]);
  const repeated = [...rows, window(3, 41, 7000)];
  assert.deepEqual(evaluate(repeated), original);
  assert.deepEqual(evaluate(repeated.reverse()), original);
  assert.equal(evaluate([...repeated, window(3, 50, 7000)]).eligible, true);
  for (const invalid of [{durationMs: null}, {through: null}, {durationMs: 1}, {durationMs: 720_001}]) {
    assert.deepEqual(evaluate([...repeated, {...window(3, 50, 7000), ...invalid}]), original);
  }
});

test('六维分数对少量样本收缩，近期证据权重更高，过期经验转观察', () => {
  const empty = score([]);
  assert.equal(empty.score, null);
  assert.deepEqual(empty.axes, {effectiveness: null, confidence: null, relevance: 100, recency: null, risk: null, utility: null});
  const first = score(series('+'));
  const mature = score(series('+++++++++'));
  for (const field of ['effectiveness', 'confidence', 'recency']) {
    assert.ok(first.axes[field] > 0 && first.axes[field] < mature.axes[field] && mature.axes[field] <= 100);
  }
  assert.ok(first.score < mature.score);
  const oldMiss = score(series('-+++++'));
  const recentMiss = score(series('+++++-'));
  assert.ok(oldMiss.axes.effectiveness > recentMiss.axes.effectiveness);
  assert.ok(oldMiss.axes.risk < recentMiss.axes.risk);
  assert.equal(oldMiss.examples.length, 4);
  assert.deepEqual(oldMiss.examples.map(row => row.support), [true, true, true, false]);
  assert.equal(oldMiss.examples.at(-1).roomId, sample(1).roomId);
  const expired = score(series('+++++++++'), {context: null, at: mature.lastValidatedAt + staleMs + 1});
  assert.equal(expired.axes.recency, 25);
  assert.ok(expired.score < mature.score);
  assert.equal(expired.status, 'watch');
  assert.equal(expired.eligible, false);
});

test('人工和自动卡均须跨场验证，连续两、三、五次失准依次转观察、暂停和归档', () => {
  for (const origin of ['manual', 'auto']) {
    const current = {...card, origin};
    for (const [outcomes, status] of [['', 'candidate'], ['+', 'validating'], ['++', 'validating'],
      ['+++', 'active'], ['++++++++++', 'trusted'], ['++++++++--', 'watch'], ['++++++++---', 'paused'],
      ['++++++++-----', 'archived']]) {
      const samples = series(outcomes);
      const result = score(samples, {card: current});
      assert.equal(result.status, status);
      assert.equal(result.independent, samples.length);
      assert.equal(result.lowStreak, outcomes.match(/-*$/u)[0].length);
      const eligible = ['active', 'trusted'].includes(status);
      assert.equal(result.eligible, eligible);
      assert.equal(rank([current], samples).length, Number(eligible));
      assert.equal(rank([current], samples, {shadow: true}).length, Number(!['paused', 'archived'].includes(status)));
    }
  }
});

test('同一版本的自动暂停和归档保留，人工恢复或改写后只用新版本生效后开播的独立场次', () => {
  const samples = series('-----++++');
  const paused = score(series('---++++'));
  assert.equal(paused.status, 'paused');
  assert.equal(paused.lowStreak, 0);
  assert.equal(paused.maxLowStreak, 3);
  assert.equal(score(samples).status, 'archived');
  const restored = {...card, version: 2, updatedAt: sample(6).endedAt};
  assert.equal(score(samples.slice(0, 6), {card: restored}).status, 'candidate');
  assert.equal(score(samples, {card: restored}).support, 3);
  assert.equal(score(samples, {card: restored}).status, 'active');
  for (const mode of ['paused', 'archived']) {
    const blocked = {...restored, mode, version: 3, updatedAt: sample(7).startedAt};
    assert.deepEqual(rank([restored, blocked], samples, {shadow: true}), []);
    assert.equal(score(samples, {card: blocked}).status, mode);
  }
  const lateEdit = {...restored, version: 3, updatedAt: context.startedAt};
  assert.deepEqual(rank([lateEdit, restored], samples, {shadow: true}), []);
  assert.deepEqual(rank([lateEdit, restored], samples), []);
  const contradictory = {...restored, mode: 'paused'};
  assert.deepEqual(rank([restored, contradictory], samples, {shadow: true}), []);
  assert.deepEqual(rank([contradictory, restored], samples), []);
  assert.equal(rank([{...lateEdit, updatedAt: at + 1}, restored], samples)[0].version, 2);
});

test('增量价值只看同一版本、可见、独立且有验证结果的留出场次，未知和持平不改变评分', () => {
  const samples = series('++++++++');
  const unknown = score(samples);
  const delta = (row, value) => ({cardId: card.id, version: 1, roomId: row.roomId, availableAt: row.availableAt, delta: value});
  const trial = delta(samples[0], 1);
  const irrelevant = [{...trial, cardId: '无关卡'}, {...trial, version: 2}, {...trial, roomId: card.sourceRoomId},
    {...trial, roomId: context.roomId}, {...trial, availableAt: context.startedAt}, {...trial, availableAt: at + 1},
    {...trial, availableAt: samples[0].endedAt}, {...trial, delta: -2}, {...trial, delta: NaN}];
  assert.deepEqual(score(samples, {utilities: irrelevant}), unknown);
  assert.deepEqual(score(samples, {card: {...card, citations: 1000}}), unknown);
  const neutral = score(samples, {utilities: [delta(samples[0], 0)]});
  assert.equal(unknown.axes.utility, null);
  assert.equal(neutral.axes.utility, 50);
  assert.equal(unknown.score, neutral.score);
  const gain = score(samples, {utilities: [trial, trial]});
  assert.equal(gain.utilitySamples, 1);
  assert.equal(gain.axes.utility, 100);
  assert.ok(gain.score > unknown.score);
  const loss = score(samples, {utilities: [{...trial, delta: -1}]});
  assert.equal(loss.axes.utility, 0);
  assert.ok(loss.score < unknown.score);
  assert.deepEqual(score(samples, {utilities: [trial, {...trial, delta: -1}]}), unknown);
  const testTrend = recent => score(samples, {utilities: samples.map((row, i) => delta(row, [1, 1, 1, 1, 1, ...recent][i]))});
  assert.equal(testTrend([-1, -1, 0]).utilityDeclined, false);
  assert.equal(testTrend([-0.001, -0.002, -0.0001]).utilityDeclined, false);
  const declined = testTrend([-0.05, -0.05, -0.05]);
  assert.equal(declined.utilityDeclined, true);
  assert.equal(declined.status, 'watch');
  assert.equal(declined.eligible, false);
  assert.match(declined.reason, /留出对照/u);
});

test('同一预测只保留一张，条件有交集的反向预测须双方均已验证才阻断正式检索', () => {
  const good = {...card, id: '甲', condition: {...condition, targetCostFen: 900}};
  const duplicate = {...good, id: '乙', text: '同一方向的另一种写法'};
  const bad = {...card, id: '丙', stance: 'over', condition: {...condition, targetCostFen: 1200}};
  const other = {...bad, id: '丁', condition: {...condition, promotion: true}};
  const cards = [good, duplicate, bad, other];
  const relationships = cardRelations(cards);
  assert.deepEqual(relationships.get(good.id), {conflicts: [bad.id], duplicates: [duplicate.id]});
  assert.deepEqual(relationships.get(bad.id), {conflicts: [good.id, duplicate.id], duplicates: []});
  assert.deepEqual(relationships.get(other.id), {conflicts: [], duplicates: []});
  const support = [1, 2, 3].map(n => sample(n, {targetCostFen: 900, spendFen: 1800}));
  const against = [4, 5, 6].map(n => sample(n, {targetCostFen: 1200, orders: 0}));
  assert.equal(rank(cards, support).length, 1);
  assert.deepEqual(rank(cards, support), rank([...cards].reverse(), support));
  assert.equal(rank(cards, [...support, ...against.slice(0, 2)])[0].stance, 'within');
  assert.deepEqual(rank(cards, [...support, ...against]), []);
  const conflicts = rank(cards, [...support, ...against], {shadow: true});
  assert.equal(conflicts.length, 2);
  assert.ok(conflicts.every(row => !row.eligible && row.reason.includes('相反预测')));
});

test('正式检索按分数排序，默认四条、最多五条，空范围不返回卡片，输入不被修改', () => {
  const candidates = Array.from({length: 8}, (_, i) => Object.freeze({...card, id: '卡' + i,
    condition: Object.freeze({...condition, targetCostFen: 1000 + i * 20})})).reverse();
  const cards = Object.freeze(candidates);
  const samples = Object.freeze(series('+++++').map(Object.freeze));
  const result = rank(cards, samples);
  assert.equal(result.length, 4);
  assert.equal(result[0].id, '卡0');
  assert.ok(result.every((row, index) => row.eligible && (!index || result[index - 1].score >= row.score)));
  assert.equal(rank(cards, samples, {limit: 50}).length, 5);
  assert.equal(rank(cards, samples, {limit: 3}).length, 3);
  assert.deepEqual(rank(cards, samples, {limit: 0}), []);
  assert.deepEqual(rank(cards, samples, {context: null}), []);
  assert.deepEqual(rank(cards, samples, {context: {...context, roomId: null}}), []);
});
