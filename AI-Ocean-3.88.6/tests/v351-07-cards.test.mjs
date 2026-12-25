import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const minute = 60_000, day = 1440 * minute, start = Date.UTC(2026, 10, 1);
const accountId = '81107', roomId = '81707';
const goal = {targetCostFen: 1100, targetOrders: 10, product: '套装', promotion: false};
const endedAt = start + 90 * minute, at = endedAt + 15 * minute;
const archive = {...goal, roomId, binding: '主播与广告户', accountIds: [accountId], startedAt: start, endedAt,
  identified: true, status: 'END', mature: true, complete: true, manual: false, observedAt: at, ordersAt: at,
  paired: {firstAt: endedAt, through: endedAt, spendFen: 30000, orderCount: 12, unmatchedSpendFen: 0}, sessionSpendFen: 30000, orderCount: 12};

for (const company of ['orgbravo', 'orgalpha']) {
  const measurement = company === 'orgbravo' ?
    {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'} : {};
  const session = {...archive, ...measurement};

  function sample(i, offset = i * 3 + 1) {
    const through = start + offset * minute;
    return {...goal, ...measurement, roomId, binding: archive.binding, id: '动作' + i, accountId, edition: 'task', action: 'adjust',
      rateDelta: i, stage: 'opening', band: 'within', at: through, through, startedAt: start, endedAt,
      durationMs: 10 * minute, spendFen: 5000, orders: 0, availableAt: at, confounded: false, mature: true};
  }

  const load = part => import('../' + company + '/src/' + company + '/learning-' + part + '.mjs');
  const {deriveCards, recheckInterruptedSources, recheckSavedSources, scoredCards, changeCard} = await load('cards');
  const {candidateCards} = await load('review');
  const {createLearningStore} = await load('store');
  const {rankCards} = await load('policy');
  const {cardLifecycle, roomContributions} = await load('lifecycle');
  const {predictLearning, replayLearning} = await load('replay');
  const zero = company === 'orgbravo' ? /没有实单/u : /没有广告归因付费/u;

  if (company === 'orgbravo') test('自动经验需同时核实整场与操作窗口的消耗覆盖', () => {
    const verified = sample(1);
    const {orderScope, spendScope, spendCoverage, ...legacy} = verified;
    assert.equal(candidateCards({session, samples: [verified]}).length, 1);
    assert.deepEqual(candidateCards({session: archive, samples: [verified]}), []);
    assert.deepEqual(candidateCards({session, samples: [legacy]}), []);
    for (const value of ['incomplete', 'unknown']) {
      assert.deepEqual(candidateCards({session, samples: [{...verified, spendCoverage: value}]}), []);
      assert.deepEqual(candidateCards({session: {...session, spendCoverage: value}, samples: [verified]}), []);
    }
  });

  test(company + ' 已有卡排名落到第四仍核对来源，新增最多三张，重复提取不补建剩余卡', () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope: '7'.repeat(64)});
    const rows = [1, 2, 3, 4, 5].map(i => sample(i));
    const write = (samples, time) => store.transaction(() => deriveCards({store, session, samples, at: time}));
    write([rows[3]], at);
    const [original] = store.list('card');
    assert.equal(candidateCards({session, samples: rows}).length, 3);
    write(rows, at + 1);
    write(rows.toReversed(), at + 2);
    assert.equal(store.list('card').length, 4);
    assert.deepEqual(store.get('card', original.id), original);
    const corrected = rows.map(row => row.rateDelta === 4 ? {...row, orders: 2} : row);
    write(corrected, at + 3);
    const current = store.get('card', original.id);
    assert.equal(current.mode, 'auto');
    assert.doesNotMatch(current.text, zero);
    assert.equal(current.version, 2);
    store.transaction(() => recheckInterruptedSources({store, session, samples: corrected,
      remaining: corrected.filter(row => row.rateDelta !== 4), at: at + 4}));
    assert.equal(store.get('card', original.id).sourceInvalid, true);
    assert.deepEqual(store.list('card', {id: original.id, versions: true}).map(row => row.version), [3, 2, 1]);
  });

  test(company + ' 升级只恢复被前三名挤出的自动暂停卡，不改变人工暂停和归档', () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope: '7'.repeat(64)});
    const samples = [1, 2, 3, 4, 5, -1].map((i, index) => sample(i, index + 1));
    store.transaction(() => deriveCards({store, session, samples: samples.slice(3), at}));
    const [automatic, paused, archived] = store.list('card');
    store.transaction(() => {
      for (const [action, {id, version}] of [['pause', paused], ['archive', archived]]) {
        changeCard({store, body: {action, id, version}, sessionFor: () => session, controls: new Set([accountId]), at: at + 1});
      }
      deriveCards({store, session, samples: samples.slice(0, 3), at: at + 2});
    });
    assert.equal(store.get('card', automatic.id).mode, 'paused');
    for (const time of [at + 3, at + 4]) {
      store.transaction(() => recheckSavedSources({store, session, samples, invalid: [], coverage: null, at: time}));
    }
    const versions = [automatic, paused, archived].map(({id}) => store.get('card', id));
    assert.deepEqual(versions.map(row => [row.mode, row.version]), [['auto', 3], ['paused', 2], ['archived', 2]]);
    assert.equal(versions[0].validationStart.at, at);
  });

  test(company + ' 同方向自动修订保留独立支持、反例与留出评分，原版证据可查，人工修订后重新验证', () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope: '7'.repeat(64)});
    const source = sample(1);
    const write = row => store.transaction(() => {
      store.append('sample', row.id, row, row.availableAt);
      deriveCards({store, session, samples: [row], at: row.availableAt});
    });
    write(source);
    const [original] = store.list('card');
    const {id} = original;
    assert.match(original.text, zero);
    const points = [];
    for (let n = 1; n <= 5; n++) {
      const shift = n * day;
      const through = source.through + shift;
      const point = {...original.condition, ...measurement, startedAt: start + shift, through, at: through, id: '预测' + n,
        roomId: String(82000 + n), spendFen: 1000, orders: 1};
      point.prediction = predictLearning({point, cards: [original], samples: store.list('sample')});
      points.push(point);
      const row = {...source, ...point, orders: n === 2 ? 6 : 2, spendFen: 5000,
        endedAt: endedAt + shift, availableAt: at + shift};
      delete row.prediction;
      store.transaction(() => store.append('sample', row.id, row, row.availableAt));
    }
    const time = at + 6 * day;
    const read = () => {
      const samples = store.list('sample', {versions: true}), cards = store.list('card', {versions: true});
      const {utilities} = replayLearning({samples, cards, points, at: time});
      return {cards, samples, utilities, points, at: time, id};
    };
    const active = () => scoredCards({...read(), cards: store.list('card')})[0];
    const before = active();
    assert.equal(before.eligible, true);
    assert.equal(before.utilitySamples, 5);
    const corrected = {...source, orders: 2, availableAt: time};
    write(corrected);
    store.transaction(() => deriveCards({store, session, samples: [corrected], at: time}));
    const current = active();
    assert.deepEqual([current.id, current.version, current.stance, current.mode], [id, 2, 'over', 'auto']);
    assert.doesNotMatch(current.text, zero);
    assert.deepEqual([current.support, current.against, current.independent, current.eligible], [4, 1, 5, true]);
    for (const key of ['score', 'utilitySamples', 'axes', 'examples', 'segments']) assert.deepEqual(current[key], before[key]);
    const data = read();
    const {versions, lifecycle} = cardLifecycle(data);
    assert.deepEqual(versions.map(row => [row.version, row.support, row.against]), [[2, 4, 1], [1, 4, 1]]);
    assert.deepEqual([lifecycle.events[0].after.score, lifecycle.events[0].after.support], [current.score, 4]);
    assert.equal(cardLifecycle({...data, version: 1}).lifecycle.events.at(-1).evidence[0].orders, 0);
    assert.match(versions[1].text, zero);
    const [proof] = roomContributions({...data, session}).contributions;
    assert.equal(proof.evidence[0].orders, 2);
    const [support] = roomContributions({...data, session: {...session, roomId: points[0].roomId,
      startedAt: points[0].startedAt}}).contributions;
    assert.deepEqual([support.version, support.role, support.score], [2, 'support', current.score]);
    const context = {...original.condition, roomId: '83007', startedAt: time + minute};
    assert.deepEqual(rankCards({...data, context, at: context.startedAt}).map(row => row.version), [2]);
    const {binding, ...condition} = original.condition;
    const body = {action: 'edit', id, version: 2, text: '人工保留的判断', stance: 'over', condition};
    store.transaction(() => changeCard({store, body, sessionFor: () => session, controls: new Set([accountId]), at: time}));
    write({...source, availableAt: time + minute});
    const manual = store.get('card', id);
    assert.deepEqual([manual.origin, manual.version, manual.text, active().support], ['manual', 3, body.text, 0]);
  });
}
