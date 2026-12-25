import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const start = Date.UTC(2026, 10, 1);
const minute = 60_000, day = 1440 * minute;
const goal = {targetCostFen: 1000, targetOrders: 20};
const bid = {action: 'bid', edition: 'marketing', accountId: '82401', previous: 1000, next: 1100};
const ratio = {...bid, previous: 2000, next: 2200};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = part => import('../' + company + '/src/' + company + '/' + part + '.mjs');
  const {pointContext, windowSamples} = await load('learning-evidence');
  const {createLearningStore} = await load('learning-store');
  const {comparableLearningResult, createLearningLookup, frozenLearningPrediction, predictLearning, replayLearning} =
    await load('learning-replay');
  const {createSimilarLookup} = await load('experiment-similar');
  const {experienceStats} = await load('learning-evaluation');

  function collect(n, {elapsed = 32, operation = bid, targets = goal, spend = 1000 + n, duration = 10, orders = 2} = {}) {
    const startedAt = start + n * day, through = startedAt + elapsed * minute, endedAt = startedAt + 180 * minute;
    const room = {binding: '授权组', ...(company === 'orgbravo' && {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'}),
        roomId: String(83000 + n), startedAt, ...targets, product: '新品', promotion: false};
    const observation = (time, spendFen, orderCount) => ({...room, status: 'LIVING', evidenceAt: time, observedAt: time,
      paired: {firstAt: time, through: time, spendFen, orderCount, unmatchedSpendFen: 0}});
    const opening = observation(through, 1000, 2);
    const point = {...pointContext(opening, operation), id: n + '-' + elapsed, at: through};
    const after = observation(through + duration * minute, 1000 + spend, 2 + orders);
    const at = endedAt + 15 * minute;
    const session = {...observation(endedAt, 1000 + spend, 2 + orders), endedAt, observedAt: at, evidenceAt: at, ordersAt: at, complete: true,
      sessionSpendFen: 1000 + spend, orderCount: 2 + orders, status: 'END', mature: true};
    const decision = {...operation, pointId: point.id, phase: 'verified', kind: 'managed', sentAt: through, receivedAt: through + 1};
    const [sample] = windowSamples({session, facts: [opening, after, session], points: [point], decisions: [decision], at});
    assert.equal(sample.confounded, false);
    return {point, sample, session, decision};
  }

  test(company + ' 经验辅助按初始分组核算预测误差、已核实放量、人工反向纠正和采纳后的预测变化', () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope: 'e'.repeat(64)});
    store.transaction(() => {
      for (const [i, options] of [{spend: 1000}, {spend: 400, orders: 0}, {spend: 0}, {spend: 2200}, {spend: 3200},
        {spend: 3200}, {spend: 900}, {spend: 3200}].entries()) {
        const {point, sample, session, decision} = collect(i + 1, options);
        const {roomId, binding, startedAt, through: at} = point;
        const group = i === 0 ? 'control' : 'assisted';
        store.append('trial', roomId, {roomId, binding, startedAt, goal, group, assignedAt: startedAt}, startedAt);
        store.append('session', roomId, {...session, accountIds: [bid.accountId], complete: true, company,
          ...(company === 'orgalpha' && {sourceMetric: 'ad', scope: 'room'})}, session.evidenceAt);
        point.prediction = predictLearning({point, samples: [], cards: []});
        store.append('point', point.id, point, at);
        if (i !== 5) store.append('sample', sample.id, sample, sample.availableAt);
        const row = {...decision, at, roomId, binding, targetId: '214', forecast: {chosen: {spendFen: options.spend, orders: 2}},
          ...(!i && {forecast: {chosen: {spendFen: 1400, orders: 3}}}),
          ...(i === 1 && {forecastSource: 'comparison', adopted: ['卡片'], originalForecast: {chosen: {spendFen: 400, orders: 0}}}),
          ...(i === 6 && {phase: 'failed', notSubmitted: true}), ...(i === 7 && {recordedAt: start + 12 * day})};
        store.append('decision', point.id, row, row.receivedAt);
        if (i === 4) store.append('decision', '纠正', {...row, kind: 'manual', previous: bid.next, next: bid.previous,
          pointId: null, at: at + minute, sentAt: at + minute, receivedAt: at + minute + 1}, at + minute + 1);
      }
    });
    const summarize = decisions => experienceStats({assignments: store.list('trial'), sessions: store.list('session'),
      points: store.list('point'), samples: store.list('sample'), decisions, at: start + 10 * day})[0];
    const decisions = store.list('decision');
    const {control, treatment} = summarize(decisions);
    assert.partialDeepStrictEqual(control.quality, {forecastCount: 1, ordersMae: 1, spendMaeFen: 400, increases: 1,
      ineffective: 0, insufficient: 0, manualCorrections: 0});
    assert.partialDeepStrictEqual(treatment.quality, {forecastCount: 3, increases: 5, ineffective: 2, insufficient: 3,
      manualCorrections: 1, adoptionRooms: 1, worse: 1});
    const changed = decisions.map(row => row.kind === 'manual' ? {...row, targetId: '215'} : row);
    assert.equal(summarize(changed).treatment.quality.manualCorrections, 0);
    assert.equal(summarize(changed).treatment.manualRooms, 1);
    assert.equal(summarize(decisions.map(row => ({...row, referencesHidden: true}))).treatment.quality.adoptionRooms, 0);
  });

  test(company + ' 真实调整窗口按条件、比例、目标、相邻阶段依次选取，同场只保留最匹配的一条', () => {
    using db = new DatabaseSync(':memory:');
    const store = createLearningStore({db, scope: '1'.repeat(64)});
    const {point} = collect(10);
    const candidates = [collect(1, {elapsed: 39, spend: 1999}), collect(1, {elapsed: 31}),
      collect(1, {operation: ratio, spend: 1998}), collect(2, {operation: ratio, duration: 12}),
      collect(3, {targets: {targetCostFen: 1200, targetOrders: 24}}), collect(4, {elapsed: 22})];
    store.transaction(() => {
      for (const {sample} of candidates) store.append('sample', sample.id, sample, sample.availableAt);
    });
    const sequence = store.sequence(), samples = store.list('sample', {versions: true});
    const lookup = createSimilarLookup({samples});
    const selected = lookup(point);
    const nearby = company === 'orgbravo';
    assert.deepEqual(selected.tiers, nearby ? ['exact', 'ratio', 'goal', 'stage'] : ['exact', 'ratio', 'stage']);
    assert.deepEqual(selected.counts, {exact: 1, ratio: 1, goal: Number(nearby), stage: 1});
    assert.deepEqual(selected.cases.map(row => row.spendFen), nearby ? [1001, 1002, 1003, 1004] : [1001, 1002, 1004]);
    assert.equal(selected.cases[1].durationMs, 12 * minute);
    assert.deepEqual(Object.keys(selected.cases[0]).sort(), ['action', 'durationMs', 'edition', 'nextFen', 'orders',
      'previousFen', 'spendFen', 'stage', 'startedAt', 'targetCostFen', 'targetOrders', 'through']);
    assert.deepEqual(createSimilarLookup({samples: samples.toReversed()})(point), selected);
    selected.cases[0].spendFen = 0;
    assert.equal(lookup(point).cases[0].spendFen, 1001);
    assert.equal(store.sequence(), sequence);
    assert.deepEqual(store.list('sample', {versions: true}), samples);
  });

  test(company + ' 先按可见时间处理撤回、同毫秒订正和冲突，历史查询倒序不带入后来结果', () => {
    const {point} = collect(10), {startedAt, at} = point;
    const {sample: first} = collect(1), {sample: second} = collect(2), {sample: third} = collect(3);
    const samples = [first, {...first, spendFen: 1101, availableSequence: 1},
      {...first, spendFen: 1201, availableAt: startedAt},
      second, {...second, confounded: true, availableAt: startedAt - 1},
      third, {...third, spendFen: 1103}, {...third, spendFen: 1203, availableAt: at + 1}];
    const lookup = createSimilarLookup({samples});
    const costs = row => lookup(row).cases.map(item => item.spendFen);
    assert.deepEqual(costs(point), [1101]);
    assert.deepEqual(costs({...point, prediction: {recheckedAt: at}}), []);
    assert.deepEqual(costs(collect(11).point), [1203, 1201]);
    assert.deepEqual(costs(collect(9).point), [1002, 1101]);
    assert.deepEqual(costs(point), [1101]);
    assert.deepEqual(createSimilarLookup({samples: samples.toReversed()})(point), lookup(point));
  });

  test(company + ' 拒绝跨范围、相反方向、时长不合格、干扰、未成熟及投手案例，最多取八场', () => {
    const {point} = collect(20), {sample} = collect(1);
    const rejected = [{roomId: point.roomId}, {binding: '其他组'}, {accountId: null}, {edition: 'standard'},
      {company: company === 'orgbravo' ? 'orgalpha' : 'orgbravo'}, {sourceMetric: company === 'orgbravo' ? 'ad' : 'orders'},
      {action: 'budget'}, {nextFen: 900}, {nextFen: 1121}, {band: 'over'}, {product: '其他'}, {promotion: true},
      {manual: true}, {operator: true}, {mature: false}, {confounded: true}, {invalidCostBand: true}, {withdrawn: true},
      {spendFen: 0}, {durationMs: 12 * minute + 1}, {availableAt: point.startedAt}, {availableAt: sample.endedAt - 1},
      {targetCostFen: 1201}, {targetOrders: 25}, {through: sample.startedAt + 21 * minute, at: sample.startedAt + 21 * minute,
        stage: 'opening'}];
    for (const patch of rejected) {
      const result = createSimilarLookup({samples: [{...sample, ...patch}]})(point);
      assert.deepEqual(result.cases, [], JSON.stringify(patch));
    }
    const samples = [sample, ...Array.from({length: 10}, (_, i) => collect(i + 2, {operation: ratio}).sample)];
    const lookup = createSimilarLookup({samples});
    assert.deepEqual(lookup(point).cases.map(row => row.spendFen), [1001, 1011, 1010, 1009, 1008, 1007, 1006, 1005]);
    assert.deepEqual(lookup(point).counts, {exact: 1, ratio: 7, goal: 0, stage: 0});
    assert.deepEqual(lookup({...point, conflict: true}).cases, []);
    assert.deepEqual(lookup({...point, accountId: ''}).cases, []);
  });

  test(company + ' 只读相似命中不改变原有冻结预测、证据摘要或正式经验的独立验证资格', () => {
    const {point} = collect(10);
    const exact = [collect(1).sample, collect(2).sample];
    const related = [collect(3, {operation: ratio}).sample, collect(4, {elapsed: 29}).sample, collect(5, {operation: ratio}).sample];
    const samples = [...exact, ...related];
    const cards = [{id: '正式经验', condition: point, mode: 'auto', origin: 'manual', version: 1, sourceRoomId: '83000',
      createdAt: start, updatedAt: start, stance: 'within'}];
    assert.deepEqual(createSimilarLookup({samples})(point).counts, {exact: 2, ratio: 2, goal: 0, stage: 1});
    const original = predictLearning({point, samples: exact, cards});
    for (const indexed of [false, true]) {
      const result = createLearningLookup({samples, cards, indexed})(point);
      assert.deepEqual(result.prediction, original);
      assert.equal(result.cases.length, 2);
      assert.deepEqual(result.verifiedCards([]), []);
      const verified = createLearningLookup({samples: [...samples, collect(6).sample], cards, indexed})(point).verifiedCards([]);
      assert.deepEqual(verified.map(row => [row.id, row.support]), [['正式经验', 3]]);
    }
  });

  if (company === 'orgbravo') test('企业乙原目标连续五场失准，换到相近目标不能绕过归档，回放仍只统计本场匹配案例', () => {
    const targets = {...goal, targetCostFen: 1200};
    const {point} = collect(10, {targets});
    const cards = [{id: '归档验证', condition: collect(1).point, mode: 'auto', origin: 'manual', version: 1,
      sourceRoomId: '83000', createdAt: start, updatedAt: start, stance: 'within'}];
    const missed = Array.from({length: 5}, (_, i) => ({
      ...collect(i + 1, {targets: {...goal, targetCostFen: 800}, spend: 900}).sample, orders: 0}));
    const recent = Array.from({length: 4}, (_, i) => collect(i + 6, {targets, spend: 900}).sample);
    for (const indexed of [false, true]) {
      const lookup = samples => createLearningLookup({samples, cards, indexed})(point);
      const original = lookup(recent);
      assert.equal(original.verifiedCards([]).length, 1);
      const blocked = lookup([...missed, ...recent]);
      assert.deepEqual(blocked.verifiedCards([]), []);
      assert.deepEqual(blocked.prediction.cards, []);
      assert.deepEqual(blocked.cases, original.cases);
      assert.deepEqual(blocked.prediction.similar, original.prediction.similar);
      assert.notEqual(blocked.prediction.sourceHash, original.prediction.sourceHash);
      assert.deepEqual(lookup([...recent, ...missed.map(row => ({...row, availableAt: point.startedAt}))]).prediction,
        original.prediction);
    }
  });

  test(company + ' 零消耗仅在显式请求时可做盲测实测，仍须同点、冻结且窗口无干扰', () => {
    const {point, sample} = collect(1, {spend: 0});
    point.prediction = predictLearning({point, samples: [], cards: []});
    const options = {includeZeroSpend: true};
    assert.ok(frozenLearningPrediction(point, point.prediction));
    assert.equal(comparableLearningResult(point, sample), false);
    assert.equal(comparableLearningResult(point, sample, options), true);
    for (const patch of [{operator: true}, {mature: false}, {confounded: true}, {roomId: '其他场'}, {nextFen: 1200},
      {predictionVersion: 1000}, {durationMs: 9 * minute}]) {
      assert.equal(comparableLearningResult(point, {...sample, ...patch}, options), false);
    }
    assert.equal(comparableLearningResult({...point, orders: 3}, sample, options), false);
    assert.equal(comparableLearningResult({...point, prediction: null}, sample, options), false);
  });

  test(company + ' 目标数值相同仍核对当时来源、版本、登记时间和消耗覆盖范围', () => {
    const coverage = company === 'orgbravo' ?
      {spendCoverage: 'confirmed', orderScope: 'anchorRoom', spendScope: 'selectedAccounts'} : {};
    const targets = {...goal, goalSource: 'personal', goalVersion: 2, goalAt: start + day + minute, ...coverage};
    const {point, sample} = collect(1, {targets});
    assert.partialDeepStrictEqual(point, targets);
    point.prediction = predictLearning({point, samples: [], cards: []});
    assert.ok(comparableLearningResult(point, sample));
    const changes = [{goalVersion: 3}, {goalSource: 'manual'}, {goalAt: targets.goalAt + 1}];
    if (company === 'orgbravo') changes.push({spendCoverage: undefined, orderScope: undefined, spendScope: undefined});
    for (const change of changes) {
      const revised = {...sample, ...change};
      assert.equal(frozenLearningPrediction({...point, ...change}, point.prediction), false);
      assert.equal(comparableLearningResult(point, revised), false);
      const result = replayLearning({points: [point], samples: [revised], cards: [], at: sample.availableAt});
      assert.deepEqual([result.count, result.skipped], [0, 1]);
    }
    const uncaptured = {...sample, goalAt: point.at + 1};
    assert.deepEqual(createSimilarLookup({samples: [uncaptured]})(collect(3).point).cases, []);
  });
}
