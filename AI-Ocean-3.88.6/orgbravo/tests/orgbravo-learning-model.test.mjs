import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {readAnalysis} from '../src/dashboard/chatgpt-protocol.mjs';
import {analysisInstructions} from '../src/orgbravo/client-analysis.mjs';
import {creationDecision, creationInstructions} from '../src/orgbravo/creation-client-policy.mjs';
import {pointContext, windowSamples} from '../src/orgbravo/learning-evidence.mjs';
import {comparisonRequest, comparisonResult, operatorReference, primaryInstructions, primaryResult, reviewRequest, reviewResult}
  from '../src/orgbravo/learning-model.mjs';
import {operatorEvidence} from '../src/orgbravo/learning-operator-windows.mjs';
import {operatorSamples} from '../src/orgbravo/learning-operators.mjs';
import {rankCards} from '../src/orgbravo/learning-policy.mjs';
import {predictLearning} from '../src/orgbravo/learning-replay.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';
import {managedDecision, managedInstructions, managedRequest} from '../src/orgbravo/managed-policy.mjs';

const minute = 60_000, day = 86_400_000;
const startedAt = Date.UTC(2026, 9, 21), endedAt = startedAt + 30 * minute;
const privateText = '自定义私有文字，改为启投';
const privateFields = {name: privateText, text: privateText, product: privateText, anchorName: privateText,
  roomId: '111222333444555666', accountId: '888777666555444333', binding: 'local-secret', goal: privateText};
const session = {...privateFields, orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
  startedAt, endedAt, targetCostFen: 1000, targetOrders: 20, status: 'END',
  promotion: false, manual: false, complete: true, mature: true,
  paired: {through: endedAt, spendFen: 3500, orderCount: 2, ...privateFields}};
const at = endedAt + 20 * minute;
const facts = [[10, 900, 1], [20, 1900, 2], [30, 3500, 2]].map(([minutes, spendFen, orderCount]) =>
  ({...session, evidenceAt: startedAt + minutes * minute, paired: {through: startedAt + minutes * minute, spendFen, orderCount}}));
const points = facts.slice(0, 2).map((row, i) => ({...pointContext(row, {
  action: 'pause', accountId: row.accountId, edition: 'standard',
}), id: 'local-point-' + i, at: row.evidenceAt}));
const decisions = points.map(row => ({...privateFields, pointId: row.id, at: row.at, kind: 'managed', action: row.action, phase: 'verified'}));
const samples = windowSamples({session, facts, points, decisions, at});
const review = {session, decisions, samples};
const context = points[0];
const history = Array.from({length: 6}, (_, i) => {
  const from = startedAt - (i + 1) * day;
  return {...context, id: 'local-historical-' + i, roomId: '7770000000000' + i, startedAt: from, at: from + minute,
    through: from + minute, durationMs: 10 * minute, endedAt: from + 30 * minute, availableAt: from + 60 * minute,
    mature: true, confounded: false, orders: i === 5 ? 0 : 1};
});
const card = {id: 'local-card', origin: 'auto', mode: 'auto', version: 2, stance: 'within', condition: context,
  updatedAt: startedAt - 10 * day, createdAt: startedAt - 11 * day, text: privateText};
const cards = rankCards({cards: [card], samples: history, context, at: context.at});
const comparison = {context, action: 'pause', cards, forecast: {...privateFields, spendFen: 100, orders: 0}};
const choice = {index: 1, use: true, reason: 'support'};
const forecast = {hold: {spendFen: 1200, orders: 1}, chosen: {spendFen: 1000, orders: 1}, review: 'next'};
const answer = {hold: false, cards: [choice], forecast};
const evaluation = {correct: 1, incorrect: 2, alternatives: 'compare', confounders: 'none', invalidation: 'target', proposal: 2};
const encoded = row => ({text: JSON.stringify(row)});
const assessment = {reason: 'cost', ...forecast};
const grant = managedRequest({action: 'start', model: 'test-model', accountId: context.accountId, roomId: context.roomId,
  maxActions: 1, durationMinutes: 10, targetCostFen: 1000, targetOrders: 20,
  targets: [{edition: 'task', id: '111222333444555777', rateLimit: {from: 10, to: 15}}]});

async function streamResult(reply) {
  const events = [{type: 'response.output_text.delta', delta: JSON.stringify(reply)}, {type: 'response.completed'}];
  const body = events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  return readAnalysis(new Response(body, {headers: {'Content-Type': 'text/event-stream'}}));
}

test('首判在原请求附加评估，保留调幅、启停、关闭创建和分析各自的原始边界', () => {
  const adjust = primaryInstructions(managedInstructions(grant), 'managed');
  const switches = primaryInstructions(managedInstructions({targets: [{edition: 'standard'}]}), 'managed');
  const create = primaryInstructions(creationInstructions, 'creation');
  const analyze = primaryInstructions(analysisInstructions, 'analysis');
  for (const text of [adjust, switches, create, analyze]) {
    assert.doesNotMatch(text, /唯一字段 text/u);
    assert.match(text, /assessment.*reason.*hold.*chosen.*review.*未来 10 分钟.*spendFen.*orders/su);
  }
  assert.match(adjust, /单次调幅方案.*禁止选择比例、启停.*adjust/u);
  assert.doesNotMatch(adjust, /pause|enable|create/u);
  assert.match(switches, /允许暂停时可选 pause，其余维持 hold/u);
  assert.doesNotMatch(switches, /enable|允许开启/u);
  assert.match(create, /新广告保持关闭.*不可改变模板.*create/u);
  assert.ok(analyze.startsWith(analysisInstructions));
  assert.throws(() => primaryInstructions(analysisInstructions, 'unknown'));
});

test('首判附加信息只产生记录，原动作仍由对应解析器独立核验，缺省评估兼容旧返回', async () => {
  const before = {baseline: {asOf: startedAt}, objects: [{允许单次调幅: true, 调幅方向: '上调'}]};
  const approved = {...grant, roomLeaseId: '19001', growth: {mode: 'manual', maxRoomSpendFen: 90000,
    maxAccountRiskFen: 80000, maxIncreaseFen: 1000, maxRoomIncreaseFen: 2000, maxAccountIncreaseFen: 2000,
    allowRate: true, allowBid: false, allowEnable: false, policyVersion: '1'.repeat(64), settingsVersion: '2'.repeat(64),
    expiresAt: startedAt + minute}};
  const adjust = encoded({action: 'adjust', index: 1});
  const response = await streamResult({...adjust, assessment});
  const parsed = primaryResult(response, 'managed');
  assert.deepEqual(parsed.result, adjust);
  assert.deepEqual(parsed.assessment, {reason: '主要依据同一核算时段的实单成本。',
    forecast: {...forecast, review: '10 分钟后复核同期新增消耗与实单。'}});
  assert.deepEqual(response.assessment, assessment);
  assert.throws(() => managedDecision(parsed.result, grant, before, before), {status: 409});
  assert.equal(managedDecision(parsed.result, approved, before, before).target.rate, 15);
  for (const changed of [{允许单次调幅: false, 调幅方向: '上调'}, {允许单次调幅: true}, {允许单次调幅: true, 调幅方向: '下调'}]) {
    assert.throws(() => managedDecision(parsed.result, approved, before, {...before, objects: [changed]}));
  }
  assert.throws(() => creationDecision(primaryResult(response, 'creation').result));
  const create = encoded({action: 'create', index: 1});
  assert.equal(creationDecision(primaryResult({...create, assessment}, 'creation').result), 'create');
  assert.throws(() => managedDecision(primaryResult({...create, assessment}, 'managed').result, grant, before, before));
  for (const kind of ['managed', 'creation']) {
    const legacy = encoded({action: 'hold'});
    assert.deepEqual(primaryResult(legacy, kind), {result: legacy, assessment: null});
    const invalid = primaryResult({text: '{"action":"hold","action":"create","index":1}', assessment}, kind);
    assert.throws(() => kind === 'managed' ? managedDecision(invalid.result, grant, before, before) : creationDecision(invalid.result));
  }
});

test('托管、创建首判拒绝多余字段、非法理由、缺项或带有新动作的评估，普通分析保留原文和逐条建议', () => {
  const legacy = encoded({action: 'hold'});
  const analysis = {text: '等待实单回传。', advice: [{alias: '智擎项目1', action: 'wait'}]};
  assert.deepEqual(primaryResult({...analysis, assessment}, 'analysis').result, analysis);
  assert.deepEqual(primaryResult(analysis, 'analysis'), {result: analysis, assessment: null});
  const bad = [null, false, {}, {...assessment, reason: privateText}, {...assessment, action: 'enable'},
    {...assessment, reason: '__proto__'}, {...assessment, review: 'constructor'}, {reason: 'risk', hold: null, review: 'next'},
    {...assessment, chosen: {orders: -1, spendFen: 10}}, {...assessment, chosen: {orders: 1, spendFen: '10'}},
    {...assessment, hold: {...forecast.hold, rate: 20}}, {...assessment, hold: {orders: 1.2, spendFen: 10}}];
  for (const kind of ['managed', 'creation']) {
    for (const value of bad) assert.throws(() => primaryResult({...legacy, assessment: value}, kind));
    assert.throws(() => primaryResult({...legacy, action: 'pause'}, kind));
    assert.throws(() => primaryResult({...legacy, assessment, advice: []}, kind));
    const valid = primaryResult({...legacy, assessment: {...assessment, hold: null, chosen: null}}, kind);
    assert.equal(valid.assessment.forecast.hold, null);
  }
  for (const value of bad) {
    const parsed = primaryResult({...analysis, assessment: value}, 'analysis');
    assert.equal(parsed.assessment, null);
    assert.equal(parsed.result.text, analysis.text);
    assert.deepEqual(parsed.result.advice, analysis.advice);
  }
  assert.throws(() => primaryResult(legacy, 'unknown'));
});

test('已核验的缩量指令可舍弃缺损预测，仍拒绝评估内夹带的操作、对象和额外字段', async () => {
  const pause = encoded({action: 'pause', index: 1});
  for (const value of [null, {}, {reason: 'risk', hold: null, chosen: null},
    {...assessment, review: 'later'}, {...assessment, chosen: {spendFen: 10, orders: '2'}}]) {
    const received = await streamResult({...pause, assessment: value});
    assert.deepEqual(primaryResult(received, 'managed', true), {result: pause, assessment: null});
    assert.throws(() => primaryResult(received, 'managed', false));
    assert.throws(() => primaryResult(received, 'creation', true));
  }
  for (const value of [{...assessment, action: 'enable'}, {...assessment, hold: {rate: 20}},
    {...assessment, chosen: {...forecast.chosen, id: '1'}}, {...assessment, reason: {enabled: true}},
    {...assessment, hold: {orders: {action: 'pause'}, spendFen: 10}}]) {
    assert.throws(() => primaryResult({...pause, assessment: value}, 'managed', true));
  }
  assert.throws(() => primaryResult({...pause, assessment, enabled: true}, 'managed', true));
});

function payload(request) {
  assert.deepEqual(Object.keys(request).sort(), ['input', 'instructions']);
  assert.ok(request.input.length <= 256 * 1024 && request.instructions.length <= 16 * 1024);
  for (const secret of [...Object.values(privateFields), ...history.map(row => row.roomId),
    startedAt, endedAt, 'local-', 'accountId', 'roomId', 'anchorName', 'binding', 'product']) {
    assert.ok(!JSON.stringify(request).includes(secret), String(secret));
  }
  return JSON.parse(request.input);
}

test('复核仅发送同条件的评分、支持与反例窗口，剔除账户、场次、卡片编号与自由文字', () => {
  const data = payload(comparisonRequest(comparison));
  assert.equal(data.task, 'comparison');
  assert.deepEqual(data.context, {stage: 'opening', action: 'pause', edition: 'standard', band: 'within', promotion: false,
    targetCostFen: 1000, targetOrders: 20, spendFen: 900, orders: 1});
  assert.deepEqual(data.prior, {spendFen: 100, orders: 0});
  assert.deepEqual(data.cards, [{index: 1, version: 2, status: 'active', stance: 'within', score: cards[0].score,
    support: 5, against: 1, examples: [true, true, true, false].map(support => ({support, spendFen: 900, orders: +support}))}]);
  assert.equal(payload(comparisonRequest({...comparison, forecast: null})).prior, null);
});

test('按当前目标区分历史经验支持场次和反例，整场观察不授予调控权限', () => {
  const result = comparisonResult(encoded(answer), cards);
  assert.match(result.comparison, /随后约 10 分钟整场成本达标，5 场支持，1 场反例.*反例窗口新增消耗 9\.00 元、实单 0 单/u);
  const row = {...cards[0], targetCostFen: context.targetCostFen};
  const report = operatorReference(row);
  assert.match(report, /开场、累计实单成本达标时曾暂停智擎项目。.*目标 10\.00 元\/单.*5 场支持，1 场反例/u);
  assert.match(report, /反例窗口新增消耗 9\.00 元、实单 0 单。整场变化无法归因/u);
  assert.doesNotMatch(report, /建议暂停|已授权|local-|自定义|111222333|888777666/u);
  for (const change of [{targetCostFen: 800}, {eligible: false}, {status: 'candidate'}, {stance: 'over'},
    {condition: {...row.condition, edition: 'project'}}, {condition: {...row.condition, action: 'observe'}}]) {
    assert.equal(operatorReference({...row, ...change}), '');
  }
  const risk = rankCards({cards: [{...card, stance: 'over'}], context, at: context.at,
    samples: history.map((sample, i) => ({...sample, spendFen: i === 5 ? 850 : 1100, orders: 1}))});
  const alternative = operatorReference({...risk[0], targetCostFen: context.targetCostFen});
  assert.match(alternative, /随后约 10 分钟整场成本超标或有消耗无实单，5 场支持，1 场反例。反例窗口新增消耗 8\.50 元、实单 1 单/u);
});

test('只读复核单列同条件下曾有的投手调整，记录模型取舍，不把其他动作当成本场决策', () => {
  const point = {...context, accountId: null, action: 'observe', edition: 'room'};
  const reference = {...cards[0], operator: true};
  const base = {...comparison, action: 'observe', context: point, cards: [], reference};
  const request = comparisonRequest(base);
  const data = payload(request);
  assert.equal(data.context.action, 'observe');
  assert.equal(data.cards.length, 1);
  assert.deepEqual(data.cards[0].priorAction, {action: 'pause', edition: 'standard'});
  assert.equal(data.cards[0].against, 1);
  assert.match(request.instructions, /本轮只读观察.*不能照搬动作/u);
  const result = comparisonResult(encoded(answer), [], reference);
  assert.equal(result.hold, false);
  assert.deepEqual(result.adopted, []);
  assert.equal(result.operatorDecision.reviewed, true);
  assert.equal(result.operatorDecision.used, true);
  const changed = comparisonResult(encoded({...answer, forecast: {...forecast, review: 'target'}}), [], reference);
  assert.match(changed.operatorDecision.comment, /经营目标变化时重新评估/u);
  assert.doesNotMatch(changed.operatorDecision.comment, /10 分钟/u);
  const against = {...answer, cards: [{...choice, use: false, reason: 'conflict'}]};
  assert.match(comparisonResult(encoded(against), [], reference).operatorDecision.comment, /相反案例.*未采纳/u);
  assert.throws(() => comparisonResult(encoded({...answer, hold: true}), [], reference));
  for (const changes of [{stage: 'late'}, {product: '其他'}, {promotion: true}, {targetCostFen: 1500}]) {
    const condition = {...reference.condition, ...changes};
    assert.throws(() => comparisonRequest({...base, reference: {...reference, condition}}));
  }
  assert.throws(() => comparisonRequest({...base, reference: {...reference, operator: false}}));
  assert.throws(() => comparisonRequest({...comparison, reference, cards: []}));
});

test('调幅复核明确方向与百分点数，不发送原值、目标值和旧目标下的判断', () => {
  const request = (rateDelta, cardDelta) => comparisonRequest({...comparison, action: 'adjust',
    context: {...context, action: 'adjust', edition: 'task', previous: 25, next: 25 + rateDelta, rateDelta},
    cards: cards.map(row => ({...row, condition: {...row.condition, action: 'adjust', edition: 'task', rateDelta: cardDelta},
      examples: row.examples.map(sample => ({...sample,
      originalTargetCostFen: 1200, originalStance: 'within'}))}))});
  for (const delta of [-5, -1, 1, 5]) {
    const result = request(delta, delta);
    assert.match(result.instructions, /rateDelta.*百分点.*上调.*下调/u);
    assert.equal(payload(result).context.rateDelta, delta);
    assert.doesNotMatch(result.input, /previous|next|originalTargetCostFen|originalStance/u);
    assert.throws(() => request(delta, -delta));
    assert.throws(() => request(delta, undefined));
  }
  for (const delta of [undefined, 0, 6, -6, 1.5, '3']) assert.throws(() => request(delta, delta));
  assert.throws(() => comparisonRequest({...comparison, context: {...context, rateDelta: 1}}));
  assert.throws(() => comparisonRequest({...comparison, action: 'adjust', context: {...context, action: 'adjust', rateDelta: 1}}));
});

test('回放中的小数先验须先取整，模型请求不带其风险标签、散列或训练信息', () => {
  const baseline = predictLearning({point: {...context, startedAt: startedAt - 5 * minute}, samples: [], cards: []}).baseline;
  assert.equal(baseline.orders, 2 / 3);
  assert.throws(() => comparisonRequest({...comparison, forecast: baseline}));
  const rounded = {...baseline, spendFen: Math.round(baseline.spendFen), orders: Math.round(baseline.orders)};
  assert.deepEqual(payload(comparisonRequest({...comparison, forecast: rounded})).prior, {spendFen: 600, orders: 1});
});

test('读取 ChatGPT 事件流后按原序号记录取舍，仅返回保留或否决与两组独立预测', async () => {
  const both = [...cards, {...cards[0], id: 'local-other'}];
  const reply = await streamResult(encoded({...answer, cards: [{index: 2, use: false, reason: 'conflict'}, choice]}));
  const result = comparisonResult(reply, both);
  assert.deepEqual(result.adopted, [card.id]);
  assert.equal(result.hold, false);
  assert.match(result.comparison, /采纳经验 1.*5 场支持.*忽略经验 2.*1 场反例/u);
  assert.deepEqual(result.forecast, {...forecast, review: '10 分钟后复核同期新增消耗与实单。'});
  assert.deepEqual(Object.keys(result).sort(), ['adopted', 'comparison', 'forecast', 'hold']);
  const veto = comparisonResult(encoded({hold: true, cards: [{index: 1, use: false, reason: 'weak'}],
    forecast: {hold: null, chosen: null, review: 'data'}}), cards);
  assert.equal(veto.hold, true);
  assert.deepEqual(veto.adopted, []);
  assert.equal(veto.forecast.chosen, null);
  assert.match(veto.forecast.review, /回传不完整/u);
});

test('复核在本地拒绝不完整、越界、夹带自定义文字或无法验证的输入', () => {
  for (const fields of [{stage: privateText}, {band: 'constructor'}, {edition: 'unknown'}, {promotion: 1}, {orders: null},
    {spendFen: Infinity}, {targetCostFen: null}, {targetOrders: Number.MAX_SAFE_INTEGER}, {action: 'hold'}]) {
    assert.throws(() => comparisonRequest({...comparison, context: {...context, ...fields}}));
  }
  for (const fields of [{status: 'candidate'}, {eligible: false}, {version: 0}, {score: 101}, {support: -1}, {against: 0},
    {examples: [{support: 1, orders: 1, spendFen: 100}]}, {examples: [{support: true, orders: 2, spendFen: 0}]},
    {stance: '__proto__'}, {score: privateText}]) {
    assert.throws(() => comparisonRequest({...comparison, cards: [{...cards[0], ...fields}]}));
  }
  for (const list of [[], [...cards, ...cards], Array(1), Array(5).fill(cards[0])]) {
    assert.throws(() => comparisonRequest({...comparison, cards: list}));
  }
  assert.throws(() => comparisonRequest({...comparison, forecast: {spendFen: 100, orders: '1'}}));
});

test('复核拒绝未知或重复字段、越权决策、无依据理由、越界或重复引用与不合规预测', () => {
  const parse = value => comparisonResult(value, cards);
  for (const raw of [null, [], answer, {...encoded(answer), action: 'enable'}, {text: answer},
    {text: ' '.repeat(4097)}, {text: privateText}, {text: encoded(answer).text.replace('{', '{"ho\\u006cd":true,')},
    {text: encoded(answer).text.replace('"index":1', '"index":2,"index":1')}]) {
    assert.throws(() => parse(raw), error => !error.message.includes(privateText));
  }
  for (const fields of [{hold: 1}, {action: 'pause'}, {cards: []}, {forecast: null}, {comparison: privateText}]) {
    assert.throws(() => parse(encoded({...answer, ...fields})));
  }
  for (const fields of [{index: 0}, {index: 2}, {index: '1'}, {index: 1.5}, {use: 'true'}, {use: false},
    {reason: 'weak'}, {reason: privateText}, {action: 'pause'}, {id: card.id}]) {
    assert.throws(() => parse(encoded({...answer, cards: [{...choice, ...fields}]})));
  }
  assert.throws(() => comparisonResult(encoded({...answer, cards: [choice, choice]}), [...cards, {...cards[0], id: 'other'}]));
  for (const fields of [{review: '__proto__'}, {review: privateText}, {chosen: {...forecast.chosen, orders: 1.5}},
    {hold: {orders: 0, spendFen: -1}}, {chosen: {...forecast.chosen, action: 'pause'}}, {hold: {orders: 1}}]) {
    assert.throws(() => parse(encoded({...answer, forecast: {...forecast, ...fields}})));
  }
});

test('下播复盘汇总同类决策，仅引用可核实窗口，零单不推算价格，单窗口建议明确待验证', async () => {
  const data = payload(reviewRequest(review));
  assert.equal(data.task, 'review');
  assert.deepEqual(data.decisions, [{action: 'pause', kind: 'managed', phase: 'verified', count: 2}]);
  assert.deepEqual(data.session.paired, {spendFen: 3500, orders: 2});
  assert.deepEqual(data.samples.map(row => [row.index, row.stance, row.spendFen, row.orders]),
    [[1, 'within', 1000, 1], [2, 'over', 1600, 0]]);
  const result = reviewResult(await streamResult(encoded(evaluation)), review);
  assert.match(result.summary, /整场实单成本约 17\.50 元\/单，比目标高 7\.50 元。.*2\/20 单，还差 18 单/u);
  assert.match(result.correct, /窗口 1.*开播约 10 分钟起.*10\.00 元.*1 单.*未超目标/u);
  assert.match(result.incorrect, /窗口 2.*开播约 20 分钟起.*16\.00 元.*无实单.*无法计算均价/u);
  assert.match(result.proposal, /窗口 2.*单个窗口.*从零验证/u);
  assert.match(result.alternatives, /维持方案/u);
  assert.match(result.invalidation, /目标变化/u);
  assert.match(result.confounders, /不能推断/u);
  assert.doesNotMatch(JSON.stringify(result), /local-|私有文字|111222333|888777666|pause/u);
});

test('超出复盘上限时同类窗口不挤掉可核反例，未成熟、零单和缺目标的整场均不编造差距', () => {
  const many = {...review, samples: [...Array(25).fill(samples[0]), samples[1]]};
  const selected = payload(reviewRequest(many)).samples;
  assert.equal(selected.length, 20);
  assert.equal(selected.at(-1).stance, 'over');
  assert.match(reviewResult(encoded({...evaluation, incorrect: 20, proposal: 20}), many).incorrect, /窗口 20.*16\.00 元.*无实单/u);
  const summary = change => {
    const data = {session: {...session, ...change}, samples: [], decisions: []};
    const reply = {...evaluation, correct: null, incorrect: null, proposal: null, confounders: payload(reviewRequest(data)).factors[0]};
    return reviewResult(encoded(reply), data).summary;
  };
  assert.equal(summary({mature: false}), '实单仍在回传，待下播至少 15 分钟后取得新回执再判断。');
  assert.equal(summary({targetCostFen: null, targetOrders: null}), '整场消耗 35.00 元，企业乙实单 2 单。缺少可比的经营目标。');
  assert.equal(summary({paired: {...session.paired, orderCount: 0}}), '整场消耗 35.00 元，零单无法计算实单成本。本场实单 0/20 单，还差 20 单。');
});

test('复盘按调幅方向展示已验证窗口，缺少幅度的旧记录仅供查阅', () => {
  const adjusted = {...review, samples: samples.map((row, index) =>
    ({...row, action: 'adjust', edition: 'task', rateDelta: index ? -5 : 3}))};
  assert.deepEqual(payload(reviewRequest(adjusted)).samples.map(row => row.rateDelta), [3, -5]);
  const result = reviewResult(encoded(evaluation), adjusted);
  assert.match(result.correct, /上调 3 个百分点/u);
  assert.match(result.proposal, /下调 5 个百分点/u);
  delete adjusted.samples[1].rateDelta;
  const historical = payload(reviewRequest(adjusted)).samples[1];
  assert.equal(historical.stance, null);
  assert.equal(historical.spendFen, samples[1].spendFen);
  assert.throws(() => reviewResult(encoded({...evaluation, incorrect: null}), adjusted));
});

test('投手动作复盘须同时匹配本机合规样本与完整前后窗口，模型仅取脱敏增量，人工干预不放开普通样本', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createLearningStore({db, scope: 'd'.repeat(64)});
  const {accountId, roomId, binding} = session;
  const final = {...session, accountIds: [accountId], sessionSpendFen: 3500, orderCount: 2, identified: true,
    manual: true, manualMark: false, evidenceAt: at, observedAt: at, ordersAt: at,
    paired: {...session.paired, firstAt: endedAt, unmatchedSpendFen: 0}};
  const series = [[1, 100, 0], [11, 1300, 1], [12, 1400, 1], [22, 2300, 2]].map(([offset, spendFen, orderCount]) => {
    const through = startedAt + offset * minute;
    return {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      roomId, binding, startedAt, status: 'LIVING', complete: true, observedAt: through, ordersAt: through, evidenceAt: through,
      paired: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: 0}};
  });
  const action = {id: 'local-action', roomId, accountId, targetId: '888777666555444999', edition: 'standard',
    at: startedAt + 11 * minute, until: startedAt + 11.5 * minute, source: 'manual', action: 'pause', previous: true, next: false};
  const evidence = operatorEvidence({session: final, facts: series, events: [action], complete: true, interference: [], at});
  assert.equal(evidence.windows[0].status, 'ready');
  store.transaction(() => store.append('annotation', roomId, {...session, updatedAt: startedAt}, startedAt));
  const [sample] = operatorSamples({store, session: final, evidence, at});
  assert.equal(sample.operatorId, action.id);
  const data = {session: final, operatorWindows: evidence.windows, samples: [sample, samples[0]], decisions: []};
  const request = reviewRequest(data);
  const [projected, ordinary] = payload(request).samples;
  assert.equal(ordinary.stance, null);
  assert.deepEqual([projected.band, projected.stance, projected.operator, projected.action], ['over', 'within', true, 'pause']);
  assert.deepEqual(projected.before, {spendFen: 1200, orders: 1, durationMs: 10 * minute});
  assert.deepEqual([projected.spendFen, projected.orders, projected.durationMs], [900, 1, 10 * minute]);
  for (const value of [action.id, action.targetId, action.at, sample.id, sample.through, evidence.windows[0].reason]) {
    assert.ok(!request.input.includes(value));
  }
  const reply = encoded({...evaluation, correct: 1, incorrect: null, proposal: 1, confounders: 'manual'});
  const review = reviewResult(reply, data);
  assert.match(review.correct, /累计实单成本超标，投手暂停智擎项目.*操作前约 10 分钟消耗 12\.00 元、实单 1 单.*操作后约 10 分钟新增消耗 9\.00 元，实单 1 单/u);
  assert.match(review.confounders, /延迟回传.*不能归因/u);
  assert.ok(review.proposal.length <= 180);
  for (const change of [{operatorWindows: []}, {session: {...final, manualMark: true}}, {operatorWindows: [evidence.windows[0], evidence.windows[0]]},
    ...[{operatorId: 'other'}, {operatorAt: action.at - 1}, {through: sample.through + 1}, {action: 'enable'},
      {spendFen: 901}, {orders: 0}, {mature: false}, {confounded: true}, {operatorSource: 'platform'}]
      .map(fields => ({samples: [{...sample, ...fields}]}))]) {
    const invalid = {...data, ...change};
    assert.ok(payload(reviewRequest(invalid)).samples.every(item => !item.operator && item.stance === null));
    assert.throws(() => reviewResult(reply, invalid));
  }
});

test('预算和出价按分复核，同额异动作及不同金额不混用，复盘按元展示且缺值不参与验证', () => {
  const changes = [{action: 'budget', edition: 'standard', previousFen: 52000, nextFen: 63001},
    {action: 'bid', edition: 'task', previousFen: 3200, nextFen: 2801}];
  for (const change of changes) {
    const compare = different => comparisonRequest({...comparison, action: change.action, context: {...context, ...change},
      cards: cards.map(card => ({...card, condition: {...card.condition, ...change, ...different}}))});
    const request = compare({});
    assert.match(request.instructions, /previousFen.*nextFen.*分/u);
    const data = payload(request).context;
    assert.deepEqual([data.previousFen, data.nextFen, data.action, data.rateDelta],
      [change.previousFen, change.nextFen, change.action, undefined]);
    for (const different of [{action: 'adjust'}, {action: change.action === 'bid' ? 'budget' : 'bid'},
      {previousFen: 1000}, {nextFen: 1000}, {rateDelta: 3}, {edition: 'marketing'}]) assert.throws(() => compare(different));
  }
  const adjusted = {...review, samples: samples.map((row, i) => ({...row, ...changes[i]})),
    decisions: decisions.map((row, i) => ({...row, action: changes[i].action, kind: i ? 'manual' : 'managed'}))};
  const data = payload(reviewRequest(adjusted));
  assert.deepEqual(data.decisions.map(row => [row.action, row.kind]), [['budget', 'managed'], ['bid', 'manual']]);
  const result = reviewResult(encoded(evaluation), adjusted);
  assert.match(result.correct, /预算从 520\.00 元上调至 630\.01 元/u);
  assert.match(result.proposal, /出价从 32\.00 元下调至 28\.01 元/u);
  delete adjusted.samples[0].previousFen;
  assert.equal(payload(reviewRequest(adjusted)).samples[0].stance, null);
  assert.throws(() => reviewResult(encoded(evaluation), adjusted));
});

test('证据不全、干扰、目标不符和回传未完成时，拒绝归类和提议，仍可说明复核条件', () => {
  const unclassified = {...evaluation, correct: null, incorrect: null, proposal: null};
  const missing = {targetCostFen: null, targetOrders: null};
  const situations = [
    ...[{manual: true}, {complete: false}, {mature: false}, missing,
      {paired: {...session.paired, through: endedAt - 1}}].map(fields => ({...review, session: {...session, ...fields}})),
    ...[{mature: false}, {confounded: true}, {targetCostFen: 2000}, {targetOrders: 21}, missing, {durationMs: 599_999},
      {durationMs: 720_001}, {through: endedAt - minute}, {promotion: true}, {product: '其他商品'},
      {spendFen: null}, {orders: null}, {spendFen: 3501}, {spendFen: 0}, {orders: 3}].map(fields => ({
      ...review, samples: [{...samples[0], ...fields}],
    })),
  ];
  for (const request of situations) {
    const data = payload(reviewRequest(request));
    assert.ok(data.samples.every(row => row.stance === null));
    const reply = {...unclassified, confounders: data.factors[0]};
    assert.equal(reviewResult(encoded(reply), request).proposal, null);
    for (const field of ['correct', 'incorrect', 'proposal']) {
      assert.throws(() => reviewResult(encoded({...reply, [field]: 1}), request));
    }
  }
  assert.equal(reviewResult(encoded(unclassified), {session, samples: []}).proposal, null);
});

test('复盘仅允许引用本轮展示的 20 个窗口，不能改写实测结论或虚构干扰因素', () => {
  const long = {...review, samples: Array(11).fill(samples).flat()};
  assert.equal(payload(reviewRequest(long)).samples.length, 20);
  for (const fields of [{correct: 2}, {incorrect: 1}, {proposal: 21}, {correct: 0}, {proposal: '1'}, {proposal: privateText},
    {alternatives: 'constructor'}, {confounders: 'promotion'}, {invalidation: 'next'}, {action: 'enable'}]) {
    assert.throws(() => reviewResult(encoded({...evaluation, ...fields}), long));
  }
  const promotion = {...review, session: {...session, promotion: true}, samples: samples.map(row => ({...row, promotion: true}))};
  assert.throws(() => reviewResult(encoded(evaluation), promotion));
  assert.match(reviewResult(encoded({...evaluation, confounders: 'promotion'}), promotion).confounders, /促销/u);
  assert.throws(() => reviewResult({text: encoded(evaluation).text.replace('{', '{"proposal":1,')}, review));
});

test('下播前、错误指标类型或窗口含不支持的字段值时拒绝构造模型请求', () => {
  for (const fields of [{status: 'LIVING'}, {endedAt: null}, {startedAt: endedAt}, {targetOrders: null},
    {manual: 1}, {promotion: privateText}, {paired: null}, {paired: {...session.paired, orderCount: '2'}},
    {sessionSpendFen: 3501}, {orderCount: 3}, {paired: {...session.paired, unmatchedSpendFen: 1}}]) {
    assert.throws(() => reviewRequest({...review, session: {...session, ...fields}}));
  }
  for (const fields of [{action: privateText}, {kind: 'test'}, {phase: 'success'}, {roomId: '其他场次'}, {binding: '其他主播'}]) {
    assert.throws(() => reviewRequest({...review, decisions: [{...decisions[0], ...fields}]}));
  }
  for (const fields of [{confounded: 0}, {mature: 'true'}, {band: 'constructor'}, {spendFen: -1}, {orders: privateText},
    {roomId: '其他场次'}, {binding: '其他主播'}]) {
    assert.throws(() => reviewRequest({...review, samples: [{...samples[0], ...fields}]}));
  }
});
