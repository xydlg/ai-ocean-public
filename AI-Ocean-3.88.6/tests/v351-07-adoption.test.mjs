import assert from 'node:assert/strict';
import test from 'node:test';

const start = Date.UTC(2026, 10, 1), through = start + 300_000, end = through + 600_000, at = end + 900_000;
const binding = '投手复核', goal = {product: '', promotion: false, targetCostFen: 1100, targetOrders: 3};
const reference = {id: '投手经验', text: '调整后成本仍超标', version: 2, reviewed: true, used: true};
const card = {id: '观察经验', text: '继续核对', version: 1};
const session = {...goal, binding, startedAt: start, endedAt: end, trial: 'assisted', trialGoal: goal,
  orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
  mature: true, status: 'END', manual: false, complete: true, observedAt: at, ordersAt: at, evidenceAt: at,
  sessionSpendFen: 6000, orderCount: 3, paired: {firstAt: end, through: end, spendFen: 6000, orderCount: 3, unmatchedSpendFen: 0}};
const decision = {binding, phase: 'observed', at: through, model: '本地', action: 'observe', kind: 'analysis',
  offered: [], adopted: [], forecastSource: 'comparison', originalForecast: {chosen: {spendFen: 1000, orders: 1}},
  forecast: {chosen: {spendFen: 5000, orders: 2}}};

for (const company of ['orgbravo', 'orgalpha']) {
  const path = '../' + company + '/src/' + company + '/';
  const {trialSummary} = await import(path + 'learning-evaluation.mjs');
  const {learningHealth, learningDiagnostics} = await import(path + 'learning-review.mjs');

  test(company + ' 普通经验与投手经验按决策计次，同次采用多张只计一次，同场多次只计一场', () => {
    const sessions = [1, 2, 3, 4].map(n => ({...session, roomId: String(n)}));
    const operator = {operatorReference: reference}, regular = {offered: [card], adopted: [card.id]};
    const records = [
      ['1', operator], ['1', operator], ['2', regular], ['2', {...regular, ...operator}],
      ['3', {operatorReference: {...reference, used: false}}], ['3', {operatorReference: {sent: true}}],
      ['4', {operatorReference: {used: true}}],
    ];
    const decisions = records.map(([roomId, data], i) => ({...decision, id: '决策' + i, roomId, ...data}));
    const health = learningHealth({sessions, decisions, points: [], samples: [], cards: [], at});
    assert.deepEqual([health.offered, health.adopted], [6, 5]);
    const actions = Map.groupBy(decisions, row => row.roomId);
    const {trial} = trialSummary([...sessions, sessions[0]], actions);
    assert.deepEqual([trial.assisted.rooms, trial.assisted.adoptedRooms, trial.control.adoptedRooms], [4, 3, 0]);
  });

  test(company + ' 只提供并采用一条投手经验可对照模型误差，混合复核和撤权经验不归入单卡结果', () => {
    const roomId = '80007', sessions = [{...session, roomId}];
    const point = {...goal, roomId, binding, id: '决策点', at: through, through, startedAt: start,
      stage: 'opening', action: 'observe', edition: 'room', band: 'within', accountId: null, spendFen: 1000, orders: 1};
    const samples = [{...point, spendFen: 5000, orders: 2, mature: true, confounded: false, durationMs: 600_000,
      endedAt: end, availableAt: at}];
    const allowed = [reference, card].map(({id}) => ({id, condition: {binding}}));
    const read = (fields, cards = allowed) => learningDiagnostics({sessions, cards, facts: [], points: [point], samples, at,
      decisions: [{...decision, roomId, pointId: point.id, operatorReference: reference, ...fields}]}).adoptions;
    const [entry] = read({});
    assert.deepEqual([entry?.id, entry?.version, entry?.count, entry?.rooms, entry?.improved], [reference.id, 2, 1, 1, 1]);
    assert.deepEqual(read({offered: [card]}), []);
    assert.deepEqual(read({offered: [card], adopted: [card.id]}), []);
    assert.deepEqual(read({operatorReference: {...reference, used: false}}), []);
    assert.deepEqual(read({}, []), []);
  });
}
