import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const start = Date.UTC(2026, 10, 1), day = 86_400_000, horizon = 600_000;
const goal = {targetCostFen: 500, targetOrders: 4, product: '常规装', promotion: false};
const operation = {action: 'observe', edition: 'room', accountId: null};
const condition = {...goal, ...operation, binding: '范围甲', stage: 'opening', band: 'within'};
const card = {condition, id: '经验甲', version: 1, mode: 'auto', origin: 'manual', stance: 'within',
  sourceRoomId: '700', createdAt: start, updatedAt: start, text: '核对成本'};

function room(n, mature = true) {
  const startedAt = start + n * day, endedAt = startedAt + 2 * horizon;
  const at = endedAt + (mature ? 900_000 : 0), orderCount = mature ? 4 : 0;
  return {...goal, orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    binding: condition.binding, roomId: String(700 + n), startedAt, endedAt, identified: true,
    observedAt: at, ordersAt: at, evidenceAt: at, status: 'END', manual: false, accountIds: ['301'],
    complete: true, mature, orderCount, sessionSpendFen: 2000,
    paired: {firstAt: endedAt, through: endedAt, orderCount, spendFen: 2000, unmatchedSpendFen: 0}};
}

for (const [company, name] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  const load = part => import('../' + company + '/src/' + company + '/learning-' + part + '.mjs');
  const {blindSummary, delayReplay, forecastDelay, readExperiment, trialSummary} = await load('evaluation');
  const {pointContext, windowSamples} = await load('evidence');
  const {experimentEligible, experimentRequests, experimentResult} = await load('experiment');
  const {cardLifecycle} = await load('lifecycle');
  const {createLearningLookup, predictLearning, replayLearning} = await load('replay');
  const {learningDiagnostics, learningHealth} = await load('review');
  const {createLearningStore} = await load('store');

  function ledger(size) {
    const samples = [], points = [], cards = [card];
    for (let i = 1; i <= size; i++) {
      const session = room(i), through = session.startedAt + horizon;
      const first = {...session, status: 'LIVING', endedAt: null, mature: false, evidenceAt: through,
        observedAt: through, ordersAt: through, sessionSpendFen: 1000, orderCount: 2,
        paired: {firstAt: through, through, spendFen: 1000, orderCount: 2, unmatchedSpendFen: 0}};
      const point = {...pointContext(first, operation), id: '读点' + i, at: through};
      point.prediction = predictLearning({point, samples, cards});
      const [outcome] = windowSamples({session, facts: [first, session], points: [point], decisions: [], at: session.evidenceAt});
      assert.equal(outcome.confounded, false);
      samples.push(outcome);
      points.push(point);
    }
    return {samples, points, cards, point: points.at(-1), actual: samples.at(-1)};
  }

  test(name + '按开播时刻滚动留出，冷启动和两场支持不开放盲测，三场支持不受同场及未来订正影响', () => {
    const cold = ledger(1);
    const empty = predictLearning({point: cold.point, samples: [], cards: []});
    assert.deepEqual(empty.knowledge, {...empty.baseline, fallback: true});
    assert.deepEqual(empty.cards, []);
    assert.equal(cold.point.prediction.cases, 0);
    assert.equal(cold.point.prediction.similar.fallback, true);
    assert.equal(experimentEligible(cold), false);
    assert.equal(experimentEligible(ledger(3)), false);
    const data = ledger(4), {point, samples} = data;
    const requests = experimentRequests(data);
    assert.equal(JSON.parse(requests.knowledge.input).cards[0].support, 3);
    const cut = point.startedAt;
    const extra = [{...samples[0], availableAt: cut, orders: 0}, {...samples[1], availableAt: cut + 1, confounded: true},
      {...samples[2], id: '同场', roomId: point.roomId, orders: 0}];
    const later = {...data, samples: [...extra, ...samples].reverse(),
      cards: [...data.cards, {...card, version: 2, updatedAt: cut, mode: 'paused'}]};
    assert.deepEqual(experimentRequests(later), requests);
    assert.deepEqual(createLearningLookup({...later, indexed: true})(point).prediction, point.prediction);
    const history = input => cardLifecycle({...input, at: cut - 1, utilities: [], id: card.id});
    assert.deepEqual(history({...later, samples: [...samples, ...extra.slice(0, 2)]}), history(data));
    assert.equal(history(data).versions[0].eligible, true);
    const replay = replayLearning({...data, at: data.actual.availableAt});
    assert.equal(replay.rooms, 4);
    assert.equal(replay.methods.baseline.loss, 0);
  });

  test(name + '补单先例按独立房间计数，同一记录重复三次不能通过三场门槛', () => {
    const sessions = [1, 2, 3, 4].map(n => room(n));
    const byRoom = new Map(sessions.map(row => [row.roomId, row]));
    const predict = (n, points) => {
      const session = room(n, false);
      return forecastDelay({session, at: session.evidenceAt, points, previous: byRoom.get.bind(byRoom)});
    };
    const prior = [1, 2, 3].map(n => predict(n, []));
    const single = predict(4, [prior[0]]);
    assert.deepEqual([single.cases, single.knowledge], [1, false]);
    assert.deepEqual(predict(4, Array(3).fill(prior[0])), single);
    const current = predict(4, prior);
    assert.deepEqual([current.cases, current.knowledge], [3, true]);
    assert.deepEqual(predict(4, [...prior, {...prior[0], at: room(4).startedAt}, current]), current);
    assert.equal(predict(4, [...prior, {...prior[0], orders: 1}]).cases, 2);
    assert.deepEqual(delayReplay([current, current], sessions), delayReplay([current], sessions));
    assert.equal(delayReplay([...prior, current], sessions).count, 1);
    assert.equal(delayReplay([{...current, cases: undefined}], sessions).count, 0);
    assert.equal(delayReplay([current], [{...sessions[3], orderCount: 8}]).count, 0);
    assert.equal(delayReplay([current], [{...sessions[3], ordersAt: sessions[3].evidenceAt + 1}]).count, 0);
    byRoom.set(prior[2].roomId, {...sessions[2], evidenceAt: room(4).startedAt});
    assert.equal(predict(4, prior).knowledge, false);
  });

  test(name + '整场随机对照重复录入不提高权重，同场不能同时构成两组', () => {
    const control = {...room(1), trialGoal: goal, trial: 'control'};
    const assisted = {...room(2), trialGoal: goal, trial: 'assisted'};
    const compare = rows => trialSummary(rows, new Map());
    const result = compare([control, assisted]);
    assert.equal(result.trialComparison.strata, 1);
    assert.deepEqual(compare([control, assisted, {...assisted}]), result);
    assert.equal(compare([control, {...control, trial: 'assisted'}]).trialComparison.strata, 0);
  });

  test(name + '历史健康指标和预测偏差不受截止后才登记的人工干预、场次及经验影响', () => {
    const {point, actual} = ledger(1), at = actual.availableAt;
    const decision = {kind: 'analysis', roomId: point.roomId, pointId: point.id, binding: point.binding,
      at: point.at, action: point.action, phase: 'observed', forecastSource: 'model', model: '本地',
      forecast: {chosen: {spendFen: 1000, orders: 2}}, offered: [], adopted: []};
    const input = {sessions: [room(1)], decisions: [decision], points: [point], samples: [actual], cards: [], facts: [], at};
    const manual = {...decision, pointId: null, kind: 'manual', phase: 'verified', recordedAt: at + 1};
    const later = {...input, sessions: [...input.sessions, room(2)], decisions: [manual, decision],
      cards: [{...card, updatedAt: at + 1, conflicts: [], duplicates: []}]};
    assert.equal(learningHealth(input).forecastCount, 1);
    assert.equal(learningDiagnostics(input).bias.length, 1);
    assert.deepEqual(learningDiagnostics(later), learningDiagnostics(input));
    assert.deepEqual(learningHealth(later), learningHealth(input));
    assert.equal(learningHealth({...later, at: at + 1}).forecastCount, 0);
    assert.deepEqual(learningDiagnostics({...later, at: at + 1}).bias, []);
  });

  test(name + '预测必须在结果窗口结束前定案，事后回读只确认先前决定', () => {
    const {point, actual} = ledger(1), at = actual.availableAt;
    const end = point.through + horizon;
    const compare = decidedAt => {
      const decision = {kind: 'analysis', roomId: point.roomId, pointId: point.id, binding: point.binding,
        at: point.at, decidedAt, recordedAt: end + 1, action: point.action, phase: 'observed', forecastSource: 'model',
        forecast: {chosen: {spendFen: 1000, orders: 2}}, offered: [], adopted: []};
      return learningHealth({sessions: [room(1)], decisions: [decision], points: [point], samples: [actual], cards: [], at});
    };
    assert.equal(compare(point.at).forecastCount, 1);
    assert.equal(compare(end).forecastCount, 0);
    assert.equal(compare(end + 1).forecastCount, 0);
  });

  test(name + '同一查询更换留出对照后须重核引用资格，迟到对照不提前生效', () => {
    const data = ledger(4), {point} = data;
    const query = createLearningLookup(data)(point);
    const declines = data.samples.slice(0, 3).map(({roomId, availableAt}) =>
      ({roomId, availableAt, cardId: card.id, version: card.version, delta: -0.1}));
    const late = declines.map(row => ({...row, availableAt: point.startedAt}));
    assert.equal(query.verifiedCards(late).length, 1);
    assert.equal(createLearningLookup(data)(point).verifiedCards(declines).length, 0);
    assert.equal(query.verifiedCards(declines).length, 0);
    assert.equal(query.verifiedCards(late).length, 1);
    late.push(...declines);
    assert.equal(query.verifiedCards(late).length, 0);
  });

  test(name + ' SQLite 盲测按同场同点的最新实测重算，倒序、撤回及同毫秒修订不能沿用旧分', t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = createLearningStore({db, scope: '4'.repeat(64)});
    const {point, actual} = ledger(4);
    const replies = Object.fromEntries(['baseline', 'similar', 'knowledge'].map(method => {
      const {spendFen, orders} = point.prediction[method];
      return [method, {text: JSON.stringify({spendFen, orders})}];
    }));
    const {roomId, binding} = point;
    const result = {...experimentResult({point, actual, replies}), model: '本地', at: actual.availableAt};
    const experiment = {roomId, binding, pointId: point.id, availableAt: actual.availableAt, result, replies};
    const corrected = {...actual, orders: 0, availableAt: actual.availableAt + 1};
    store.transaction(() => {
      store.append('point', point.id, point, point.at);
      store.append('experiment', point.id, experiment, result.at);
      for (const row of [actual, corrected]) store.append('sample', row.id, row, row.availableAt);
    });
    const summary = samples => blindSummary({samples, points: store.list('point'), experiments: store.list('experiment')});
    const latest = summary(store.list('sample')), versions = store.list('sample', {versions: true});
    assert.equal(summary([actual])[0].scores.knowledge, 0);
    assert.equal(latest[0].scores.knowledge, 2 / 3);
    assert.deepEqual(summary(versions), latest);
    assert.deepEqual(summary(versions.toReversed()), latest);
    assert.deepEqual(summary([{...corrected, confounded: true}, actual]), []);
    assert.deepEqual(summary([{...actual, orders: 0}, actual]), []);
    assert.equal(readExperiment({...experiment, roomId: '其他场'}, point, actual), null);
    assert.equal(readExperiment({...experiment, pointId: '其他点'}, point, actual), null);
    assert.equal(readExperiment({...experiment, availableAt: actual.availableAt + 1}, point, actual), null);
    const revision = {...corrected, availableAt: actual.availableAt, availableSequence: 1};
    assert.equal(readExperiment(experiment, point, revision).knowledge.loss, 2 / 3);
    assert.equal(readExperiment(experiment, {...point}, {...actual, availableSequence: 1}), result);
    assert.equal(readExperiment({...experiment, replies: null}, point, revision), null);
    assert.equal(store.get('experiment', point.id).result.knowledge.loss, 0);
  });
}
