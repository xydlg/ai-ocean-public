import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const start = Date.UTC(2026, 11, 1), minute = 60_000, day = 1440 * minute;
const goal = {targetCostFen: 1000, targetOrders: 10, product: '常规装', promotion: false};
const budget = {accountId: '9701', edition: 'marketing', action: 'budget', previous: 10000, next: 11000};
const hold = {accountId: budget.accountId, edition: budget.edition, action: 'hold'};
const observe = {accountId: null, edition: 'room', action: 'observe'};

for (const [company, name] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  const load = part => import('../' + company + '/src/' + company + '/learning-' + part + '.mjs');
  const {pointContext, windowSamples} = await load('evidence');
  const {conditionMatchTier, latestSamples, matchCondition, rankCards, scoreCard, validLearningPoint} = await load('policy');
  const {deriveCards, scoredCards} = await load('cards');
  const {cardLifecycle, roomContributions} = await load('lifecycle');
  const {createLearningStore} = await load('store');
  const {predictLearning, replayLearning} = await load('replay');

  function capture(n, operation, target, spendFen, orders) {
    const startedAt = start + n * day, through = startedAt + 40 * minute;
    const endedAt = through + 10 * minute, at = endedAt + 15 * minute;
    const first = {...target, ...(company === 'orgbravo' && {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'}),
        roomId: String(9800 + n), binding: '同主播同户组', accountIds: [budget.accountId],
      startedAt, identified: true, status: 'LIVING', complete: true, mature: false, manual: false, endedAt: null,
      evidenceAt: through, observedAt: through, ordersAt: through, sessionSpendFen: 1000, orderCount: 2,
      paired: {firstAt: through, through, orderCount: 2, spendFen: 1000, unmatchedSpendFen: 0}};
    const session = {...first, status: 'END', mature: true, endedAt, observedAt: at, evidenceAt: at, ordersAt: at,
      sessionSpendFen: 1000 + spendFen, orderCount: 2 + orders,
      paired: {firstAt: endedAt, through: endedAt, orderCount: 2 + orders, spendFen: 1000 + spendFen, unmatchedSpendFen: 0}};
    const point = {...pointContext(first, operation, through), id: '预测' + n, at: through};
    const decisions = operation.action === 'observe' ? [] : [{...operation, kind: 'managed', pointId: point.id,
      phase: operation.action === 'hold' ? 'hold' : 'verified', at: through, recordedAt: through + 1000}];
    const [sample] = windowSamples({session, points: [point], facts: [first, session], decisions, at});
    assert.equal(sample.confounded, false);
    return {session, point, sample, at};
  }

  function persist(db, rows) {
    const store = createLearningStore({db, scope: '7'.repeat(64)});
    const [source] = rows;
    store.transaction(() => {
      for (const {point, sample, at} of rows) {
        store.append('point', point.id, point, point.at);
        store.append('sample', sample.id, sample, at);
      }
      deriveCards({store, session: source.session, samples: [source.sample], at: source.at});
    });
    const cards = store.list('card'), samples = store.list('sample', {versions: true});
    assert.equal(cards.length, 1);
    return {cards, samples, points: store.list('point'), id: cards[0].id, at: rows.at(-1).at, utilities: []};
  }

  test(name + ' 预算变动比例与调幅边界仅适用于相似对照，正式引用严格核对原值和新值', () => {
    const {point} = capture(4, budget, goal, 1200, 2);
    const tier = fields => conditionMatchTier(point, {...point, ...fields});
    assert.equal(tier({}), 'exact');
    for (const nextFen of [10800, 11200]) {
      assert.equal(tier({nextFen}), 'ratio');
      assert.equal(matchCondition(point, {...point, nextFen}), false);
    }
    for (const nextFen of [10799, 11201, 9000, 10000, 10999.1]) assert.equal(tier({nextFen}), null);
    const large = {...point, nextFen: 15000};
    assert.equal(conditionMatchTier(large, {...large, nextFen: 15500}), 'ratio');
    assert.equal(conditionMatchTier(large, {...large, nextFen: 15501}), null);
    const decrease = {...point, nextFen: 9000};
    assert.equal(conditionMatchTier(decrease, {...decrease, nextFen: 8800}), 'ratio');
    assert.equal(conditionMatchTier(decrease, point), null);
    const adjust = capture(2, {...hold, edition: 'task', action: 'adjust', previous: 20, next: 18}, goal, 1000, 2).point;
    for (const rateDelta of [-1, -3, -4, 2, null, undefined]) {
      const other = {...adjust, rateDelta};
      assert.equal(conditionMatchTier(adjust, other), [-1, -3].includes(rateDelta) ? 'ratio' : null);
      assert.equal(matchCondition(adjust, other), false);
    }
    const time = point.startedAt + 120 * minute;
    const late = {...point, stage: 'late', through: time};
    assert.equal(conditionMatchTier(late, {...point, through: time - 10 * minute}), 'stage');
    assert.equal(conditionMatchTier(late, {...point, through: time - 10 * minute - 1}), null);
    assert.equal(conditionMatchTier(late, {...point, through: time + 1}), null);
    for (const change of [{binding: '其他组'}, {accountId: '9702'}, {edition: 'standard'}, {action: 'bid'},
      {product: '另一商品'}, {promotion: true}, {band: 'over'}, {company: company === 'orgbravo' ? 'orgalpha' : 'orgbravo'}]) {
      assert.equal(tier(change), null);
    }
    for (const patch of [{targetCostFen: 800}, {targetOrders: 12}]) {
      assert.equal(tier(patch), company === 'orgbravo' ? 'goal' : null);
      assert.equal(matchCondition(point, {...point, ...patch}), company === 'orgbravo');
    }
    for (const patch of [{targetCostFen: 799}, {targetOrders: 13}]) assert.equal(tier(patch), null);
  });

  test(name + ' 按实际判断区分观察、维持、调整达标及超标，复盘和版本与正式引用一致', () => {
    for (const [operation, orders, lessonKind] of [[observe, 0, 'observe'], [hold, 2, 'hold'], [hold, 0, 'hold'],
      [budget, 2, 'action'], [budget, 0, 'failure']]) {
      using db = new DatabaseSync(':memory:');
      const rows = [0, 1, 2, 3].map(n => capture(n, operation, goal, 1200, orders));
      const data = persist(db, rows), context = capture(4, operation, goal, 1200, orders).point;
      const [active] = rankCards({...data, context, at: context.at});
      const [card] = scoredCards(data);
      const [version] = cardLifecycle(data).versions;
      const [proof] = roomContributions({...data, session: rows[1].session}).contributions;
      for (const row of [active, card, version, proof]) {
        assert.equal(row.lessonKind, lessonKind);
        assert.equal(row.eligible, true);
        assert.equal(row.stance, orders ? 'within' : 'over');
      }
      assert.equal(card.independent, 3);
      const different = {...context, targetOrders: 11};
      assert.equal(rankCards({...data, context: different, at: context.at}).length, Number(company === 'orgbravo'));
      if (operation === budget) {
        const nearby = {...context, previousFen: 20000, nextFen: 22000};
        assert.equal(conditionMatchTier(context, nearby), 'ratio');
        assert.deepEqual(rankCards({...data, context: nearby, at: context.at}), []);
        assert.equal(scoreCard({...data, card: data.cards[0], context: nearby}).independent, 0);
      }
    }
  });

  test(name + ' 同毫秒修订按序号处理，冲突撤回验证，独立场次和生命周期均可按原时间复核', () => {
    using db = new DatabaseSync(':memory:');
    const data = persist(db, [0, 1, 2, 3].map(n => capture(n, budget, goal, 1200, 2)));
    const [last] = data.samples;
    const revision = {...last, orders: 0, availableSequence: 1};
    const disputed = {...last, availableSequence: 1};
    const confirm = {...revision, availableSequence: 2};
    for (const [updates, expected] of [[[revision], [2, 1]], [[revision, disputed], [2, 0]],
      [[revision, disputed, confirm], [2, 1]], [[{...revision, availableSequence: -1}], [2, 0]]]) {
      const samples = [...data.samples, ...updates];
      const [card] = scoredCards({...data, samples});
      assert.deepEqual([card.support, card.against], expected);
      assert.equal(card.eligible, false);
      assert.deepEqual(scoredCards({...data, samples: samples.toReversed()}), [card]);
      assert.deepEqual(cardLifecycle({...data, samples}).versions[0], {...card, replacedAt: null});
      assert.equal(latestSamples(samples, last.availableAt - 1).size, 3);
    }
  });

  test(name + ' 目标版本与核算范围须在判断时有效，同一规则适用于预测、验证及相似检索', () => {
    using db = new DatabaseSync(':memory:');
    const data = persist(db, [0, 1, 2, 3].map(n => capture(n, budget, goal, 1200, 2)));
    const {point} = capture(4, budget, goal, 1200, 2);
    const scope = company === 'orgbravo'
      ? {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'}
      : {sourceMetric: 'ad', scope: 'room'};
    const version = {goalSource: 'manual', goalVersion: 2, goalAt: point.at, ...scope};
    const context = {...point, ...version};
    assert.equal(validLearningPoint(context), true);
    assert.equal(rankCards({...data, context, at: point.at}).length, 1);
    const invalid = company === 'orgbravo' ? [{spendCoverage: 'unknown'}, {spendCoverage: 'incomplete'},
      {orderScope: undefined}, {spendScope: 'all'}] : [{sourceMetric: 'crm'}, {scope: 'window'}];
    for (const change of [{goalVersion: 0}, {goalSource: '未知'}, {goalAt: undefined}, {goalAt: point.at + 1}, ...invalid]) {
      const bad = {...context, ...change};
      assert.equal(validLearningPoint(bad), false);
      assert.equal(conditionMatchTier(bad, data.samples[0]), null);
      assert.deepEqual(rankCards({...data, context: bad, at: point.at}), []);
      const [latest, ...prior] = data.samples;
      const samples = [{...latest, ...version, goalAt: latest.at, ...change}, ...prior];
      assert.equal(scoredCards({...data, samples})[0].independent, 2);
    }
  });

  if (company !== 'orgbravo') continue;

  test('企业乙相近目标可重算支持，留出对照要求目标成本和目标单量均相同', () => {
    using db = new DatabaseSync(':memory:');
    const other = {...goal, targetOrders: 11};
    const source = capture(0, budget, goal, 1200, 2);
    const rows = [1, 2, 3].map(n => capture(n, budget, other, 1200, 2));
    const data = persist(db, [source, ...rows]);
    const points = rows.map(({point}) => ({...point, prediction: predictLearning({...data, point})}));
    const {utilities} = replayLearning({...data, points});
    assert.equal(utilities.length, 3);
    const [card] = scoredCards({...data, utilities});
    assert.deepEqual([card.support, card.utilitySamples, card.axes.utility], [3, 0, null]);
    assert.ok(card.examples.every(row => row.originalTargetOrders === other.targetOrders));
    const context = capture(4, budget, other, 1200, 2).point;
    assert.equal(scoreCard({...data, utilities, context, card: data.cards[0]}).utilitySamples, 3);
  });

  test('企业乙更换目标不会绕过同版的观察、暂停、归档或留出失效，晚到修订不影响开播前记录', () => {
    const high = {...goal, targetCostFen: 1200}, low = {...goal, targetCostFen: 800};
    const context = capture(12, budget, high, 1200, 2).point;
    for (const [failures, status] of [[2, 'watch'], [3, 'paused'], [5, 'archived']]) {
      using db = new DatabaseSync(':memory:');
      const rows = [1, 2, 3, 4].map(n => capture(n, budget, high, 1200, 2));
      const negative = Array.from({length: failures}, (_, i) => capture(i + 5, budget, low, 1200, 0));
      const data = persist(db, [capture(0, budget, goal, 1200, 2), ...rows, ...negative]);
      const input = {...data, context, at: context.at};
      assert.equal(scoredCards(data)[0].status, status);
      const current = scoreCard({...input, card: data.cards[0]});
      assert.deepEqual([current.support, current.status, current.eligible], [4, status, false]);
      assert.deepEqual(rankCards(input), []);
      assert.equal(rankCards({...input, shadow: true}).length, Number(status === 'watch'));
      const late = negative.map(({sample}) => ({...sample, orders: 2, availableAt: context.startedAt}));
      assert.deepEqual(rankCards({...input, samples: [...data.samples, ...late]}), []);
      const earlier = late.map(row => ({...row, availableAt: context.startedAt - 1}));
      assert.equal(rankCards({...input, samples: [...data.samples, ...earlier]}).length, 1);
    }
    using db = new DatabaseSync(':memory:');
    const data = persist(db, [0, 1, 2, 3].map(n => capture(n, budget, goal, 1200, 2)));
    const utilities = data.samples.map(({roomId, availableAt}) => ({roomId, availableAt, cardId: data.id, version: 1, delta: -0.1}));
    assert.equal(rankCards({...data, context, at: context.at}).length, 1);
    assert.deepEqual(rankCards({...data, context, at: context.at, utilities}), []);
  });
}
