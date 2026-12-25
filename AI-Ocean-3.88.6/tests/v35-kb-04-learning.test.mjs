import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const start = Date.parse('2026-12-07T09:00:00+08:00');
const minute = 60_000, day = 1440 * minute;
const condition = {binding: '同主播同户组', accountId: '81004', edition: 'marketing', action: 'bid',
  previousFen: 500, nextFen: 550, stage: 'steady', band: 'within', product: '正装', promotion: false,
  targetCostFen: 1000, targetOrders: 20};

for (const company of ['orgbravo', 'orgalpha']) {
  const base = '../' + company + '/src/' + company + '/';
  const {learningPatterns} = await import(base + 'learning-patterns.mjs');
  const {createLearningStore} = await import(base + 'learning-store.mjs');
  const {scoredCards} = await import(base + 'learning-cards.mjs');
  const {rankCards} = await import(base + 'learning-policy.mjs');

  test(company + ' 已有直播暂停证据时不跨暂停取分段，完整终值和无关场次保留', () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope: '4'.repeat(64)});
    const room = {roomId: '87004', binding: condition.binding, identified: true, startedAt: start, awemeId: 'kb04',
      ...(company === 'orgbravo' && {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'})};
    function append(offset, status, sessionSpendFen, orderCount) {
      const through = start + offset * minute, mature = status === 'END';
      const evidenceAt = mature ? through + 15 * minute : through;
      const fact = {...room, status, mature, endedAt: mature ? through : null, evidenceAt, observedAt: evidenceAt,
        ordersAt: evidenceAt, sessionSpendFen, orderCount, complete: true, corrected: false,
        paired: {firstAt: through, through, spendFen: sessionSpendFen, orderCount, unmatchedSpendFen: 0}};
      store.transaction(() => store.append('session', room.roomId, fact, evidenceAt));
    }
    append(20, 'PAUSE', 1000, 1);
    append(30, 'LIVING', 1500, 1);
    append(60, 'END', 3000, 3);
    const sessions = store.list('session'), facts = store.list('session', {versions: true});
    const [end, boundary, pause] = facts;
    const stats = rows => {
      const [summary] = learningPatterns(sessions, rows);
      return [summary.rooms, summary.orders, summary.spendFen, ...summary.stages.map(s => s.rooms)];
    };
    const uninterrupted = [1, 3, 3000, 1, 1, 0];
    assert.deepEqual(stats([boundary]), uninterrupted);
    assert.deepEqual(stats([boundary, {...pause, binding: '其他组'}, {...pause, evidenceAt: end.evidenceAt + 1}]), uninterrupted);
    const unpaired = {...pause, paired: null, complete: false};
    const other = {...unpaired, observedAt: start + 40 * minute, evidenceAt: start + 40 * minute};
    assert.deepEqual(stats(facts), [1, 3, 3000, 0, 1, 0]);
    assert.deepEqual(stats([boundary, unpaired]), [1, 3, 3000, 0, 1, 0]);
    assert.deepEqual(stats([boundary, other]), [1, 3, 3000, 1, 0, 0]);
    assert.deepEqual(stats([...facts, other]), [1, 3, 3000, 0, 0, 0]);
    assert.deepEqual(stats([{...boundary, status: 'PAUSE'}]), uninterrupted);
  });

  test(company + ' 三场支持后按场景复用，证据去重且保留历史反例和连续失准拦截', () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope: '4'.repeat(64)});
    const card = {condition, id: '同组提价', sourceRoomId: '88000', version: 1, origin: 'auto', mode: 'auto',
      createdAt: start, updatedAt: start, stance: 'within'};
    const at = start + 12 * day;
    const context = {...condition, roomId: '88100', startedAt: at - minute};
    store.transaction(() => {
      store.append('card', card.id, card, start);
      for (let i = 1; i <= 10; i++) {
        const startedAt = start + day * i, through = startedAt + 40 * minute;
        const endedAt = startedAt + 60 * minute, availableAt = endedAt + 15 * minute;
        const sample = {...condition, id: String(i), roomId: String(88000 + i), startedAt, endedAt, availableAt,
          at: through, through, durationMs: 10 * minute, mature: true, confounded: false,
          spendFen: 2000, orders: [4, 9, 10].includes(i) ? 0 : 2};
        store.append('sample', sample.id, sample, availableAt);
      }
    });
    const cards = store.list('card'), samples = store.list('sample').toReversed();
    const rank = (rows, scene) => rankCards({cards, samples: rows, context: scene, at});
    const three = samples.slice(0, 3), eight = samples.slice(0, 8);
    assert.equal(rank([three[0], three[0], three[1]], context).length, 0);
    assert.equal(rank(three, context).length, 1);
    assert.equal(rank([...three.slice(0, 2), {...three[2], availableAt: context.startedAt}], context).length, 0);
    assert.equal(rank(three, {...context, targetCostFen: company === 'orgbravo' ? 1200 : 1000}).length, 1);
    for (const patch of [{roomId: card.sourceRoomId}, {binding: '新组'}, {accountId: '81005'}, {edition: 'standard'},
      {stage: 'opening'}, {product: '试用装'}, {promotion: true}, {nextFen: 450}, {targetCostFen: company === 'orgbravo' ? 1201 : 1001}]) {
      assert.deepEqual(rank(eight, {...context, ...patch}), [], JSON.stringify(patch));
    }
    const counts = new Map();
    const [row] = scoredCards({cards, samples: eight, at, utilities: [], contributionCounts: counts});
    assert.deepEqual([row.eligible, row.support, row.against, counts.get('88004').against], [true, 7, 1, 1]);
    assert.equal(row.examples.find(item => !item.support).roomId, '88004');
    assert.deepEqual(rank(eight, context)[0].examples, row.examples);
    assert.equal(scoredCards({cards, samples, at, utilities: []})[0].status, 'watch');
    assert.deepEqual(rank(samples, context), []);
  });
}
