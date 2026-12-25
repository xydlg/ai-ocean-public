import {averageFen, yuan} from './advice.mjs';
import {sceneInstructions, sceneSnapshot} from './operator-scene.mjs';
import {validOperatorWindows} from './learning-operator-windows.mjs';
import {amountAction, changeFields, changeText, changeValues, matchCondition, sampleStance, validChange, validGoal} from './learning-policy.mjs';
import {hasFields, isRecord, parseServerJson} from './client-validation.mjs';

const actions = {hold: '维持', observe: '观察', pause: '暂停', enable: '开启', adjust: '调幅', budget: '调整预算', bid: '调整出价', create: '创建'};
const stages = {opening: '开场', steady: '稳定期', late: '后期'};
const bands = {within: '累计广告归因付费成本达标', over: '累计广告归因付费成本超标', zero: '累计零次归因付费', unknown: '累计成本待核'};
const editions = {standard: '智擎项目', marketing: '标准单元', task: '溢价任务'};
const predictions = {within: '成本达标', over: '成本超标或有消耗无广告归因付费'};
const reviews = {
  next: '10 分钟后复核同期新增消耗与广告归因付费。',
  target: '经营目标变化时重新评估。',
  data: '消耗或广告归因付费回传不完整时暂停比较。',
  conditions: '促销或投放条件变化时重新评估。',
};
const primaryReasons = {
  cost: '主要依据同一核算时段的广告归因付费成本。',
  orders: '主要依据本场广告归因付费次数与目标次数的差距。',
  risk: '优先考虑后续消耗风险。',
  insufficient: '现有证据不足，需继续核实。',
  stability: '优先保持当前投放节奏。',
  reserve: '主要考虑后续备单需求。',
};
const primaryKinds = ['managed', 'creation', 'analysis'];
const alternatives = {
  wait: '等广告归因付费回传后，按同一截止时间复核消耗和广告归因付费，再判断目标进度。',
  compare: '下场在相同阶段和目标下，记录维持方案与原方案的预期，10 分钟后核对实际方案的新增消耗和广告归因付费。',
  check: '按原请求核对回执，排除同期其他操作后再比较新增消耗和广告归因付费。',
};
const confounders = {
  none: '本轮记录未标明同期干扰，仍不能推断单一动作的效果。',
  manual: '本场有人工干预记录，需核对其影响时段。',
  promotion: '本场有促销，需与相同促销条件的场次比较。',
  overlap: '部分窗口存在同期干扰，不能单独归因。',
  pending: '部分数据尚未成熟，需等待回传。',
  incomplete: '本场核算记录不完整，暂缓整场评价。',
};

const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const known = (labels, key) => typeof key === 'string' && Object.hasOwn(labels, key);
const boolean = value => typeof value === 'boolean';

function check(valid) {
  if (!valid) throw new Error('经验复核或复盘数据无效。');
}

function readResult(result, fields) {
  check(hasFields(result, ['text'], []));
  const {text} = result;
  check(typeof text === 'string' && text.length <= 4096);
  let parsed;
  try { parsed = parseServerJson(Buffer.from(text)); }
  catch { throw new Error('模型未返回有效的复核或复盘结果。'); }
  check(hasFields(parsed, fields, []));
  return parsed;
}

function goals({targetCostFen, targetOrders}) {
  check(targetCostFen === null && targetOrders === null || validGoal({targetCostFen, targetOrders}));
  return {targetCostFen, targetOrders};
}

function metrics(row) {
  check(isRecord(row));
  const {spendFen, orders} = row;
  check(count(spendFen) && count(orders));
  return {spendFen, orders};
}

function situation(row) {
  check(isRecord(row));
  const {action, stage, band} = row;
  check(known(actions, action) && known(stages, stage) && known(bands, band));
  return {action, stage, band, ...goals(row), ...changeValues(row)};
}

function cardEvidence(cards) {
  check(Array.isArray(cards) && cards.length >= 1 && cards.length <= 4);
  const ids = [];
  const rows = Array.from({length: cards.length}, (_, offset) => {
    const card = cards[offset];
    check(isRecord(card));
    const {id, version, stance, score, status, support, against, examples} = card;
    check(typeof id === 'string' && /^[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,127}$/u.test(id) && !ids.includes(id));
    check(positive(version) && ['within', 'over'].includes(stance) && ['active', 'trusted'].includes(status) &&
      (card.eligible === undefined || card.eligible === true) &&
      (score === null || count(score) && score <= 100) && count(support) && count(against));
    check(Array.isArray(examples) && examples.length <= 4);
    const windows = Array.from({length: examples.length}, (_, index) => {
      const example = examples[index];
      const support = example?.support;
      check(boolean(support) && positive(example.spendFen));
      return {support, ...metrics(example)};
    });
    const hits = windows.filter(row => row.support).length;
    check(hits <= support && windows.length - hits <= against);
    ids.push(id);
    return {index: offset + 1, version, stance, score, status, support, against, examples: windows};
  });
  return {ids, rows};
}

function operatorAction(row) {
  const edition = editions[row.edition];
  if (row.action === 'enable' || row.action === 'pause') return actions[row.action] + edition;
  return '将' + edition + (row.action === 'adjust' ? '增幅' : '') + changeText(row);
}

function evidenceText({stance, support, against}) {
  const counter = against ? `，${against} 场反例` : '';
  return `随后约 10 分钟整场${predictions[stance]}，${support} 场支持${counter}`;
}

function exampleText(row) {
  const sample = row.examples.find(item => !item.support) ?? row.examples[0];
  if (!sample) return '';
  const name = sample.support ? '支持' : '反例';
  return `${name}窗口新增消耗 ${yuan(sample.spendFen)}、广告归因付费 ${sample.orders} 次。`;
}

export function operatorReference(card) {
  const condition = card?.condition;
  if (card?.eligible !== true || !positive(card.targetCostFen) || !known(editions, condition?.edition) ||
      !known(stages, condition.stage) || !known(bands, condition.band) || !validChange(condition) ||
      !['enable', 'pause', 'adjust', 'budget', 'bid'].includes(condition.action)) return '';
  let row;
  try { [row] = cardEvidence([card]).rows; }
  catch { return ''; }
  if (!row.support || row.examples.some(sample => {
    const within = sample.orders > 0 && sample.spendFen <= card.targetCostFen * sample.orders;
    return sample.support !== (within === (row.stance === 'within'));
  })) return '';
  return `${stages[condition.stage]}、${bands[condition.band]}时曾${operatorAction(condition)}。`
    + `按本场目标 ${yuan(card.targetCostFen)}/次复核，${evidenceText(row)}。${exampleText(row)}`
    + '整场变化无法归因到单个广告或动作。';
}

const output = example => '只返回包含 text 字符串的 JSON 对象。text 内也是 JSON 对象，禁止其他字段、正文、代码块或操作指令。格式示例为 '
  + JSON.stringify({text: JSON.stringify(example)});
const units = '金额均为分。orders 仅指同一场次的广告归因付费次数，targetOrders 为目标次数。不得解释为成交笔数或付费人数。消耗和广告归因付费只在同一时段比较。消耗或归因付费次数为零时不计算均价，null 表示缺失。'
  + '只评价整场关联情况，不得把广告归因付费归给单一广告或把相关性解释为因果。'
  + 'budget 调整预算，bid 调整出价。previousFen 和 nextFen 是调整前后金额，单位为分，不得另选金额。'
  + '调幅的 rateDelta 是变动百分点数，正数为上调，负数为下调。不得另选方向或幅度，复核和复盘均不授予操作权限。';
const comparisonInstructions = units
  + '复核 context 中本轮原判断 action。只可保留原判断（hold=false）或改为维持（hold=true），原判断为 hold 或 observe 时保留。'
  + 'context 是本场同期累计，band 是判断前累计成本状态。经验 stance 是随后约 10 分钟新增消耗与广告归因付费的成本状态，within 为达标，over 为超标或有消耗但无归因付费。'
  + 'support、against 分别为按本场目标重算的独立支持与反例场次数。examples 是其中的代表窗口，不得重复计数或把反例当作支持。'
  + '先核对反例与本场的相关性，证据不足时谨慎采用。只读观察不改变投放，历史证据不能授予操作权限。'
  + 'cards 中每个整数 index 恰好返回一次。采纳填 use=true、reason=support，须有支持场次。'
  + '忽略填 use=false，reason 选 conflict（有反例）、weak（依据不足）或 uncertain（适用性不确定）。'
  + 'prior 仅为本地参考。forecast 分别预测维持现状 hold 和沿用原判断 chosen 时随后 10 分钟整场新增消耗与广告归因付费，'
  + '每组预测只含 spendFen 和 orders 两个非负整数，无法预测的组填 null。review 选 next（10 分钟后）、target（目标变化）、'
  + 'data（数据不全）或 conditions（投放条件变化）。'
  + output({hold: false, cards: [{index: 1, use: true, reason: 'support'}], forecast: {hold: null, chosen: null, review: 'next'}});

function reviewCards(cards, reference) {
  if (!reference) return cardEvidence(cards);
  check(reference.operator === true && Array.isArray(cards) && reference.eligible === true);
  const result = cardEvidence([...cards, reference]);
  const {action, edition} = reference.condition;
  result.rows.at(-1).priorAction = {action, edition, ...changeValues(reference.condition)};
  return result;
}

export function comparisonRequest({context, action, cards, forecast, reference, sceneHits}) {
  const current = {...situation(context), ...metrics(context)};
  const {edition, promotion} = context;
  check(action === current.action && validChange(context) && current.targetCostFen !== null && boolean(promotion) &&
    ['standard', 'task', 'marketing', 'mixed', 'room'].includes(edition));
  if (action === 'adjust' || amountAction(action)) {
    check(Array.isArray(cards) && cards.every(card => card?.condition?.action === action && card.condition.edition === edition &&
      changeFields.every(key => card.condition[key] === context[key])));
  }
  const band = !current.orders ? 'zero' : current.spendFen <= current.targetCostFen * current.orders ? 'within' : 'over';
  check(current.band === 'unknown' || current.band === band);
  let instructions = comparisonInstructions;
  const scenes = action === 'observe' && edition === 'room' ? sceneSnapshot(sceneHits, current.stage) : undefined;
  if (scenes) {
    instructions += sceneInstructions + '场景复核不参与 cards 编号或采纳，只供确定复查重点。本轮只读，必须保留原判断。';
  }
  if (reference) {
    const condition = reference.condition;
    check(action === 'observe' && edition === 'room' && condition &&
      matchCondition(condition, {...context, action: condition.action, edition: condition.edition,
        accountId: condition.accountId, ...changeValues(condition)}) &&
      operatorReference({...reference, targetCostFen: context.targetCostFen}));
    const elapsed = context.through - context.startedAt;
    if (positive(elapsed)) current.elapsedMs = elapsed;
    instructions += '\nelapsedMs 为本场从开播到核算截止的毫秒数。带 priorAction 的一项描述相同阶段、成本状态和相同目标下，历史上调整后的整场变化。'
      + '本轮只读观察，hold 必须为 false。该动作没有在本轮发生。仅判断它能否帮助确定复查重点，'
      + 'use 表示参考其风险或复查条件，不能照搬动作、把历史结果当作当前事实或预测该动作的增益。'
      + 'forecast 始终预测本场按当前节奏继续的结果。存在相反案例时优先核对下一个十分钟窗口。';
  }
  const input = JSON.stringify({task: 'comparison', source: 'ad', scope: 'room', context: {...current, edition, promotion},
    ...(scenes && {场景复核: scenes}), cards: reviewCards(cards, reference).rows, prior: forecast === null ? null : metrics(forecast)});
  return {instructions, input};
}

function prediction(row) {
  if (row === null) return null;
  check(hasFields(row, ['spendFen', 'orders'], []));
  return metrics(row);
}

function readForecast({hold, chosen, review}) {
  check(known(reviews, review));
  return {hold: prediction(hold), chosen: prediction(chosen), review: reviews[review]};
}

export function primaryInstructions(instructions, kind, sceneCount) {
  check(primaryKinds.includes(kind) && typeof instructions === 'string' && instructions.trim());
  const main = kind === 'analysis' ? instructions + '外层除 text 和 advice 外仅增加 assessment。'
    : instructions.replace('唯一字段 text 为 JSON 字符串。', '外层仅含 text 和 assessment。text 为 JSON 字符串，以下示例只展示 text 字段。')
      .replace(/禁止选择(比例|金额)、启停或返回其他字段。/u, 'text 内禁止选择$1、启停或返回其他字段。');
  const fields = kind === 'analysis' && positive(sceneCount) && sceneCount <= 6 ?
    '含 reason、hold、chosen 和 review，另用 sceneUse 整数数组记录实际用于复查的场景。只给投手经验中含场景复核的条目依次编号，从 1 到 ' +
      sceneCount + '，序号不得重复，均未参考填空数组。' : '仅含 reason、hold、chosen 和 review 四个必填字段。';
  const prompt = main + '\n在同一个外层 JSON 对象中返回 assessment，' + fields
    + '评估只用于记录，不得包含操作、对象或其他字段。reason 选 cost（同期广告归因付费成本）、orders（付费次数差距）、risk（消耗风险）、'
    + 'insufficient（依据不足）、stability（保持节奏）或 reserve（备单需要）。'
    + 'hold 和 chosen 分别预测维持现状与本轮方案下未来 10 分钟整场的新增消耗和广告归因付费。'
    + '每组只含 spendFen（分）和 orders（次）两个非负整数，该组依据不足填 null。不得将归因付费次数解释为真实成交笔数或人数。'
    + 'review 选 next（10 分钟后）、target（目标变化）、data（数据不全）或 conditions（投放条件变化）。';
  check(prompt.length <= 16 * 1024);
  return prompt;
}

function assessmentFieldsOnly(value) {
  const scalar = item => item === null || typeof item !== 'object';
  if (scalar(value)) return true;
  return hasFields(value, [], ['reason', 'hold', 'chosen', 'review']) && scalar(value.reason) && scalar(value.review) &&
    [value.hold, value.chosen].every(row => scalar(row) ||
      hasFields(row, [], ['spendFen', 'orders']) && scalar(row.spendFen) && scalar(row.orders));
}

export function primaryResult(result, kind, reducing, sceneCount) {
  check(primaryKinds.includes(kind) && isRecord(result));
  if (kind !== 'analysis') check(hasFields(result, ['text'], ['assessment']));
  if (!Object.hasOwn(result, 'assessment')) return {result, assessment: null};
  const {assessment, ...original} = result;
  try {
    const tracking = kind === 'analysis' && positive(sceneCount) && sceneCount <= 6;
    check(typeof original.text === 'string' && hasFields(assessment, ['reason', 'hold', 'chosen', 'review'], tracking ? ['sceneUse'] : []) &&
      known(primaryReasons, assessment.reason));
    const used = assessment.sceneUse;
    const confirmed = tracking && Array.isArray(used) && used.length <= sceneCount && new Set(used).size === used.length &&
      used.every(n => positive(n) && n <= sceneCount);
    return {result: original, assessment: {reason: primaryReasons[assessment.reason], forecast: readForecast(assessment)},
      ...(confirmed && {sceneUse: [...used]})};
  } catch (error) {
    if (kind === 'analysis') return {result, assessment: null};
    if (kind === 'managed' && reducing === true && typeof original.text === 'string' && assessmentFieldsOnly(assessment)) {
      return {result: original, assessment: null};
    }
    throw error;
  }
}

export function comparisonResult(result, cards, reference) {
  const {ids, rows} = reviewCards(cards, reference);
  const {hold, cards: choices, forecast} = readResult(result, ['hold', 'cards', 'forecast']);
  check(boolean(hold) && Array.isArray(choices) && choices.length === rows.length);
  check(hasFields(forecast, ['hold', 'chosen', 'review'], []));
  const answers = new Map();
  for (const choice of choices) {
    check(hasFields(choice, ['index', 'use', 'reason'], []));
    const {index, use, reason} = choice;
    check(positive(index) && index <= rows.length && !answers.has(index) && boolean(use));
    const card = rows[index - 1];
    check(use ? reason === 'support' && card.support > 0 :
      reason === 'weak' || reason === 'uncertain' || reason === 'conflict' && card.against > 0);
    answers.set(index, choice);
  }
  let operatorDecision;
  if (reference) {
    check(!hold);
    const {use, reason} = answers.get(rows.pop().index);
    const comments = {support: 'GPT 参考了这条经验。' + reviews[forecast.review],
      weak: 'GPT 认为证据偏少，本轮未采纳。', uncertain: 'GPT 认为当时的调整与本场可比性有限，本轮未采纳。',
      conflict: 'GPT 考虑到相反案例，本轮未采纳。'};
    operatorDecision = {reviewed: true, used: use, comment: comments[reason]};
  }
  const adopted = [];
  const phrases = rows.map(row => {
    const {index} = row;
    const {use, reason} = answers.get(index);
    if (use) adopted.push(ids[index - 1]);
    const why = {support: '', conflict: '，反例影响判断', weak: '，依据不足', uncertain: '，适用性待核实'};
    return `${use ? '采纳' : '忽略'}经验 ${index}（${evidenceText(row)}${why[reason]}）`;
  });
  const highlighted = rows.find(row => answers.get(row.index).use && row.against) ??
    rows.find(row => answers.get(row.index).use) ?? rows.find(row => row.against);
  const comparison = phrases.length ? (hold ? '建议维持现状。' : '保留原判断。') + phrases.join('，') + '。'
    + (highlighted ? exampleText(highlighted) : '') : '保留本场初判，已复核投手经验。';
  return {hold, adopted, comparison, forecast: readForecast(forecast), ...(operatorDecision && {operatorDecision})};
}

function checkScope(session, row) {
  for (const field of ['roomId', 'binding']) {
    if (Object.hasOwn(session, field) && Object.hasOwn(row, field)) check(row[field] === session[field]);
  }
  if (row.accountId != null && Array.isArray(session.accountIds)) check(session.accountIds.includes(row.accountId));
}

function decisionCounts(decisions, session) {
  check(Array.isArray(decisions));
  const groups = new Map();
  for (const row of decisions) {
    check(isRecord(row));
    checkScope(session, row);
    const {kind, action, phase} = row;
    check(['managed', 'creation', 'analysis', 'manual'].includes(kind) && known(actions, action) &&
      ['hold', 'verified', 'failed', 'unconfirmed', 'skipped', 'decided', 'observed'].includes(phase));
    const key = [kind, action, phase].join('/');
    if (!groups.has(key)) groups.set(key, {kind, action, phase, count: 0});
    groups.get(key).count++;
  }
  return [...groups.values()];
}

function closedSession(session) {
  check(isRecord(session) && isRecord(session.paired) && session.company === 'orgalpha' &&
    session.sourceMetric === 'ad' && session.scope === 'room' && session.orderAnalysis?.source === 'ad' &&
    session.orderAnalysis.scope === 'room' && session.orderAnalysis.count === session.paired.orderCount &&
    session.orderAnalysis.spendFen === session.paired.spendFen && session.orderAnalysis.through === session.endedAt &&
    session.orderAnalysis.from === session.startedAt && session.orderAnalysis.total === session.accountIds.length &&
    session.orderAnalysis.covered === session.accountIds.length);
  const {startedAt, endedAt, manual, promotion, complete, mature, paired} = session;
  const {through, spendFen, orderCount} = paired;
  check((session.status === undefined || session.status === 'END') && positive(startedAt) && positive(endedAt) &&
    endedAt <= 8_640_000_000_000_000 && endedAt > startedAt && positive(through) && through >= startedAt && through <= endedAt);
  check([manual, promotion, complete, mature].every(boolean) && count(spendFen) && count(orderCount));
  if (complete && through === endedAt) {
    check((paired.unmatchedSpendFen === undefined || paired.unmatchedSpendFen === 0) &&
      (session.sessionSpendFen === undefined || session.sessionSpendFen === spendFen) &&
      (session.orderCount === undefined || session.orderCount === orderCount));
  }
  return {...goals(session), durationMinutes: Math.floor((endedAt - startedAt) / 60_000), manual, promotion, mature,
    complete: complete && through === endedAt, paired: {spendFen, orders: orderCount}};
}

function operatorEvidence(row, event) {
  if (!event || event.roomId !== row.roomId || event.accountId !== row.accountId || event.at !== row.operatorAt ||
      event.source !== row.operatorSource || row.at !== row.through ||
      event.edition !== row.edition || event.stage !== row.stage || event.action !== row.action ||
      event.after.from !== row.through || event.after.durationMs !== row.durationMs ||
      event.after.spendFen !== row.spendFen || event.after.orders !== row.orders ||
      amountAction(row.action) && (event.previous !== row.previousFen || event.next !== row.nextFen) ||
      row.action === 'adjust' && event.next - event.previous !== row.rateDelta) return null;
  const band = !event.orders ? 'zero' : event.spendFen <= event.orders * row.targetCostFen ? 'within' : 'over';
  if (row.band !== band) return null;
  return {operator: true, edition: event.edition, source: event.source,
    before: {...metrics(event.before), durationMs: event.before.durationMs}};
}

function representativeWindows(rows) {
  const limit = 20;
  if (rows.length <= limit) return rows;
  const selected = new Set(), groups = new Set();
  for (const row of rows) {
    if (!row.stance) continue;
    const key = [row.stage, row.stance, row.operator === true].join('/');
    if (groups.has(key)) continue;
    groups.add(key);
    selected.add(row);
  }
  for (const row of rows) if (selected.size < limit && row.stance) selected.add(row);
  for (const row of rows) if (selected.size < limit) selected.add(row);
  return rows.filter(row => selected.has(row));
}

function reviewEvidence({session, samples, operatorWindows}) {
  const room = closedSession(session);
  check(Array.isArray(samples));
  const operators = new Map();
  if (!session.manualMark && validOperatorWindows(operatorWindows, session, session.evidenceAt)) {
    for (const event of operatorWindows) {
      if (event.status === 'ready' && known(editions, event.edition)) operators.set(event.id, event);
    }
  }
  const windows = [], positions = new Map();
  for (const [position, row] of samples.entries()) {
    const operator = row?.operator === true;
    if (operator && !operators.has(row.operatorId) || !operator && row?.operatorId !== undefined) continue;
    const context = situation(row);
    checkScope(session, row);
    const {mature, confounded, spendFen, orders, durationMs, through} = row;
    check(boolean(mature) && boolean(confounded) && (spendFen === null || count(spendFen)) && (orders === null || count(orders)));
    const same = ['startedAt', 'endedAt', 'product', 'promotion'].every(field =>
      !Object.hasOwn(session, field) || !Object.hasOwn(row, field) || session[field] === row[field]);
    const interval = (durationMs === undefined || count(durationMs) && durationMs >= 600_000 && durationMs <= 720_000) &&
      (through === undefined || count(through) && through > session.startedAt && through + (durationMs ?? 600_000) <= session.endedAt);
    const available = same && interval && count(spendFen) && count(orders) &&
      spendFen <= room.paired.spendFen && orders <= room.paired.orders;
    const sample = {...context, mature, confounded: confounded || !available,
      ...(interval && count(through) && {fromMinute: Math.floor((through - session.startedAt) / 60_000)}),
      ...(interval && count(durationMs) && {durationMs}),
      spendFen: available ? spendFen : null, orders: available ? orders : null};
    const comparable = room.complete && room.mature && (operator || !room.manual) && validChange(row) &&
      sample.targetCostFen === room.targetCostFen && sample.targetOrders === room.targetOrders;
    const stance = comparable ? sampleStance(sample) : null;
    const event = operator && stance && operatorEvidence(row, operators.get(row.operatorId));
    if (operator && !event) continue;
    if (operator) operators.delete(row.operatorId);
    const window = {...sample, ...event, stance};
    positions.set(window, position);
    windows.push(window);
  }
  const factors = [];
  if (room.manual) factors.push('manual');
  if (room.promotion) factors.push('promotion');
  if (windows.some(row => row.confounded)) factors.push('overlap');
  if (!room.mature || windows.some(row => !row.mature)) factors.push('pending');
  if (!room.complete) factors.push('incomplete');
  if (!factors.length) factors.push('none');
  const selected = representativeWindows(windows);
  const displayed = selected.map((row, i) => ({index: i + 1, ...row}));
  return {input: {session: room, samples: displayed, factors}, positions: selected.map(row => positions.get(row))};
}

const reviewInstructions = units
  + '复盘已下播场次。session.paired 为核算累计。decisions 为分组计数，只有 verified 表示已独立回读，未确认不得视作成功或失败。'
  + '先核对整场同期广告归因付费成本和目标次数缺口，再选择能解释当前取舍的代表窗口。'
  + 'samples 为本场最多 20 个约 10 分钟的增量窗口，可能重叠，不得累加。band 为此前累计成本状态，fromMinute 为距开播分钟数。'
  + 'operator 为 true 时是调整前后的整场观察，before 是动作前一段，外层 spendFen 和 orders 是动作后一段。'
  + 'source 为 manual 表示已核实的人工操作，platform 只有平台日志，不能确认操作者身份或意图。'
  + '两个时段以各自 durationMs 为准，回传可能延迟。只作对照，不判断动作成败或建议复现。'
  + '只按本地核实的 stance 选有代表性的窗口，correct 选 within（成本未超目标），incorrect 选 over（成本超标或有消耗但无归因付费）。'
  + '优先选择可复查的具体操作和相同条件下的反例，避免只列支持证据。不得用达标窗口替代整场结果。'
  + 'proposal 可选一个 stance 非空的窗口供用户后续验证，不形成正式经验。三个字段各填整数 index，依据不足填 null。'
  + 'alternatives 选 wait（等待同期回传）、compare（比较维持与原方案）或 check（核实回执与其他动作）。'
  + 'confounders 只从 factors 中选一个。invalidation 选 target（目标变化）、data（数据不全）或 conditions（投放条件变化）。'
  + output({correct: null, incorrect: null, alternatives: 'wait', confounders: 'none', invalidation: 'target', proposal: null});

export function reviewRequest(data) {
  const input = JSON.stringify({task: 'review', source: 'ad', scope: 'room', ...reviewEvidence(data).input, decisions: decisionCounts(data.decisions, data.session)});
  return {instructions: reviewInstructions, input};
}

function reviewSummary(room) {
  if (!room.complete) return '整场消耗与广告归因付费尚未对齐，暂缓评价。';
  if (!room.mature) return '广告归因付费仍在回传，待下播至少 15 分钟后取得新回执再判断。';
  const {spendFen, orders} = room.paired;
  if (!validGoal(room)) return `整场消耗 ${yuan(spendFen)}，广告归因付费 ${orders} 次。缺少可比的经营目标。`;
  const gap = room.targetOrders - orders;
  const goal = gap > 0 ? '距目标还差 ' + gap + ' 次。' : '已达到目标次数。';
  const cost = averageFen(spendFen, orders);
  const status = BigInt(spendFen) > BigInt(room.targetCostFen) * BigInt(orders) ? '超过目标' : '未超过目标';
  const progress = '整场广告归因付费 ' + orders + ' 次。' + goal +
    (cost === null ? '' : '每次成本约 ' + yuan(cost) + '，' + status + '。');
  if (!orders) return `整场消耗 ${yuan(spendFen)}，零次归因付费无法计算广告归因付费成本。` + progress;
  return (spendFen ? '' : '整场消耗为零，暂不比较广告归因付费成本。') + progress;
}

function finding(row) {
  const {index, stage, action, band, spendFen, orders, stance, before} = row;
  const actor = row.source === 'manual' ? '投手' : '平台记录显示，';
  const plan = row.operator ? actor + operatorAction(row) : (changeText(row) ?? actions[action]) + '方案';
  const condition = `${stages[stage]}，此前${bands[band]}，${plan}`;
  const cost = stance === 'within' ? '广告归因付费成本未超目标' : '广告归因付费成本超出目标';
  const outcome = orders === 0 ? '无广告归因付费，无法计算均价' : `广告归因付费 ${orders} 次，${cost}`;
  const onset = row.fromMinute === undefined ? '' : `开播约 ${row.fromMinute} 分钟起，`;
  const minutes = Math.round((row.durationMs ?? 600_000) / 60_000);
  const prior = before ? `操作前约 ${Math.round(before.durationMs / 60_000)} 分钟消耗 ${yuan(before.spendFen)}、广告归因付费 ${before.orders} 次。操作后约 ${minutes} 分钟`
    : `${onset}约 ${minutes} 分钟`;
  return `窗口 ${index}（${condition}）${prior}新增消耗 ${yuan(spendFen)}，${outcome}。`;
}

export function reviewResult(result, data) {
  const {input: evidence, positions} = reviewEvidence(data);
  const reply = readResult(result, ['correct', 'incorrect', 'alternatives', 'confounders', 'invalidation', 'proposal']);
  check(known(alternatives, reply.alternatives) && evidence.factors.includes(reply.confounders) &&
    ['target', 'data', 'conditions'].includes(reply.invalidation));
  function select(index, stance) {
    if (index === null) return null;
    check(positive(index) && index <= evidence.samples.length);
    const row = evidence.samples[index - 1];
    check(row.stance !== null && (stance === null || row.stance === stance));
    return row;
  }
  const correct = select(reply.correct, 'within');
  const incorrect = select(reply.incorrect, 'over');
  const proposal = select(reply.proposal, null);
  const operator = [correct, incorrect, proposal].some(row => row?.operator);
  return {
    summary: reviewSummary(evidence.session),
    correct: correct ? finding(correct) : '本轮未选出可核实的达标窗口。',
    incorrect: incorrect ? finding(incorrect) : '本轮未选出可核实的超标或有消耗但无归因付费的窗口。',
    alternatives: alternatives[reply.alternatives],
    confounders: confounders[reply.confounders] + (operator ? '广告归因付费可能延迟回传，前后差异不能归因到单个动作。' : ''),
    invalidation: reviews[reply.invalidation],
    proposal: proposal && finding(proposal) + (proposal.operator ? '' : '仅据单个窗口，另存后需在同类场次中从零验证。'),
    ...(proposal && {proposalPosition: positions[proposal.index - 1]}),
  };
}
