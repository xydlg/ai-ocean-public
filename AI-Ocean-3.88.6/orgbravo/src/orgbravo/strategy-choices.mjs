import {isDeepStrictEqual} from 'node:util';
import {averageFen} from './advice.mjs';
import {primaryInstructions, primaryResult} from './learning-model.mjs';
import {learningHorizonMs} from './learning-policy.mjs';
import {isAmountFen, isTaskRate, withinAdjustment} from './operations-evidence.mjs';
import {hasFields, parseServerJson} from './server-config.mjs';

const maxChoices = 32;
const positive = value => Number.isSafeInteger(value) && value > 0;
const fields = {budget: 'budgetFen', bid: 'bidFen', adjust: 'rate'};
const single = (indexes, index) => Array.isArray(indexes) && indexes.length === 1 && indexes[0] === index;
const amountStep = (object, action) => object.edition === 'marketing' && action === 'budget' ? 10_000 : 1;
const amountRatio = (amount, percent) => Number(BigInt(amount) * BigInt(percent) / 100n);

export const strategyInstructions = '先核对整场同期消耗、转化、目标差额、近期窗口及投放限制。整场转化不能分摊给单户或广告。'
  + '只从本轮候选中选择一项。id 是候选编号，index 是当日广告全场序号。from 和 to 分别为原值和目标值，'
  + 'budget、bid 单位为分，adjust 为整数百分比，pause 为暂停。requireApproval 为 true 时须另经人工确认。'
  + '候选之外的动作、金额、增幅及对象均不可选。证据不足选 C0 维持。'
  + '只返回 JSON 对象，唯一字段 text 为 JSON 字符串。内层仅含 candidateId，维持示例 '
  + JSON.stringify({text: JSON.stringify({candidateId: 'C0'})}) + '。'
  + '评估中，维持时两组预测必须一致，窗口或基础数据不完整时均填 null。'
  + '上调须有两组预测，所选方案的新增消耗和转化均须为正且预计成本不超目标。预测仅供核对，无法证明动作带来的增益。';

export const strategyPrompt = primaryInstructions(strategyInstructions, 'managed', 0);

export class InvalidStrategyReply extends Error {
  constructor() {
    super('模型返回的候选编号、依据或预测未通过本轮核验。');
  }
}

function eligible(signals) {
  if (signals?.live !== true || signals.complete !== true || signals.windowReady !== true ||
      signals.canIncrease !== true || !positive(signals.remaining) || !positive(signals.remainingSpendFen)) return false;
  const {spendFen, count, windowSpendFen, windowCount, targetCostFen} = signals;
  return [spendFen, count, windowSpendFen, windowCount, targetCostFen].every(positive) &&
    windowCount >= 3 && windowCount <= count && windowSpendFen <= spendFen &&
    BigInt(spendFen) <= BigInt(count) * BigInt(targetCostFen) &&
    BigInt(windowSpendFen) * 10n <= BigInt(windowCount) * BigInt(targetCostFen) * 9n;
}

function growthSignal(signals, selected) {
  if (signals?.autonomous === true) {
    if (!eligible(signals) || !positive(selected?.index) || !signals.activeIndexes.includes(selected.index)) return;
    const {action, index} = selected;
    const indexes = action === 'budget' ? signals.nearBudgetIndexes : action === 'bid' ? signals.bidIndexes : [];
    if (indexes.includes(index) && signals.opportunities.some(row => row.index === index && row.action === action)) {
      return {action, index};
    }
    return;
  }
  if (!eligible(signals) || !Array.isArray(signals.activeIndexes) || signals.activeIndexes.length !== 1) return;
  const [index] = signals.activeIndexes;
  if (!positive(index)) return;
  if (signals.bottleneck === 'budget' && single(signals.nearBudgetIndexes, index) &&
      positive(signals.budgetMinutes) && signals.budgetMinutes <= 10) return {index, action: 'budget'};
  if (signals.bottleneck !== 'traffic' || !['flat', 'down'].includes(signals.costTrend)) return;
  if (single(signals.bidIndexes, index)) return {index, action: 'bid'};
  const task = signals.rateIndexes?.[0];
  if (positive(task) && task !== index && single(signals.rateIndexes, task)) return {index: task, action: 'adjust'};
}

function supported(object, growth, action) {
  const {edition, budgetFen, budgetMode, spendFen, parentEnabled, activeTask} = object;
  if (object.waiting !== false || !positive(spendFen) || !isAmountFen(budgetFen) || spendFen >= budgetFen ||
      !object.actions.includes(action) || edition !== 'standard' && parentEnabled !== true ||
      edition === 'standard' && activeTask !== false) return false;
  const daily = edition !== 'task' && budgetMode === 'BUDGET_MODE_DAY';
  if (growth.autonomous === true) {
    if (!daily || !['continuous', 'shadow'].includes(growth.mode) || growth.allowEnable || growth.allowRate) return false;
    const near = BigInt(spendFen) * 5n >= BigInt(budgetFen) * 4n;
    return action === 'budget' ? near && growth.allowBudget !== false : action === 'bid' && growth.allowBid === true && !near;
  }
  if (action === 'budget') return daily && BigInt(spendFen) * 10n >= BigInt(budgetFen) * 9n;
  if (!['manual', 'continuous'].includes(growth.mode) || BigInt(spendFen) * 5n >= BigInt(budgetFen) * 4n) return false;
  if (action === 'bid') return daily && growth.allowBid === true;
  if (action === 'adjust') {
    const {parentBudgetMode, parentBudgetFen, parentSpendFen} = object;
    return edition === 'task' && growth.allowRate === true && budgetMode === 'BUDGET_MODE_SET' &&
      parentBudgetMode === 'BUDGET_MODE_DAY' && isAmountFen(parentBudgetFen) && positive(parentSpendFen) &&
      BigInt(parentSpendFen) * 5n < BigInt(parentBudgetFen) * 4n;
  }
  return false;
}

const accepted = (result, delta) => result?.allowed === true && positive(result.remainingFen) && result.remainingFen >= delta;

function increase(object, action, limit, evaluate) {
  const {options} = object;
  const field = fields[action], from = object[field];
  if (!positive(limit)) return;
  const assess = to => evaluate({object, action, from, to});
  if (action === 'adjust') {
    if (!isTaskRate(from) || !isAmountFen(object.parentBidFen) || !isAmountFen(object.bidFen)) return;
    for (const to of [from + 1, from + 2]) {
      if (!isTaskRate(to) || !withinAdjustment(options, field, to)) continue;
      const bid = object.parentBidFen * (100 + to);
      const delta = bid / 100 - object.bidFen;
      if (!Number.isSafeInteger(bid) || !positive(delta) || delta > limit) continue;
      return accepted(assess(to), delta) ? to : undefined;
    }
    return;
  }
  if (!isAmountFen(from)) return;
  const allowed = options[field]?.find(([min]) => min > from);
  if (!allowed) return;
  const step = amountStep(object, action);
  const delta = Math.min(amountRatio(from, action === 'budget' ? 5 : 2), limit, (allowed[1] ?? Infinity) - from);
  if (delta < step || !withinAdjustment(options, field, from + delta)) return;
  const result = assess(from + delta);
  if (accepted(result, delta)) return from + delta;
  const left = result?.remainingFen;
  if (action !== 'budget' || !positive(left) || left >= delta || left < step || !withinAdjustment(options, field, from + left)) return;
  if (accepted(assess(from + left), left)) return from + left;
}

function autonomousAmounts(object, action, limit, evaluate) {
  const field = fields[action], from = object[field];
  if (!isAmountFen(from) || !positive(limit)) return [];
  const allowed = object.options[field]?.find(([min]) => min > from);
  if (!allowed) return [];
  const floor = Math.max(amountStep(object, action), allowed[0] - from);
  const ceiling = Math.min(limit, amountRatio(from, action === 'budget' ? 10 : 2), (allowed[1] ?? Infinity) - from);
  if (!positive(ceiling) || ceiling < floor) return [];
  const assess = delta => evaluate({object, action, from, to: from + delta});
  const first = assess(ceiling);
  const upper = accepted(first, ceiling) ? ceiling : Math.min(first?.remainingFen, ceiling);
  if (!positive(upper) || upper < floor) return [];
  const deltas = new Set([Math.max(floor, Math.floor(upper / 2)), upper]);
  const approved = [];
  for (const delta of deltas) {
    const to = from + delta;
    if (!isAmountFen(to) || !withinAdjustment(object.options, field, to)) continue;
    if (accepted(delta === ceiling ? first : assess(delta), delta)) approved.push(to);
  }
  return approved;
}

function reduction(object, action) {
  if (action === 'pause') return false;
  const field = fields[action], from = object[field], {options} = object;
  if (action === 'adjust') {
    if (object.edition !== 'task' || !isTaskRate(from)) return;
    return options.rate?.filter(to => isTaskRate(to) && from > to && from - to <= 5).sort((a, b) => b - a)[0];
  }
  if (!isAmountFen(from)) return;
  const allowed = options[field]?.find(([, max]) => max !== null && max < from);
  if (!allowed) return;
  const step = amountStep(object, action);
  const to = Math.max(allowed[0], from - Math.max(step, amountRatio(from, 5)));
  if (from - to >= step && withinAdjustment(options, field, to)) return to;
}

export function strategyChoices({objects, grant, signals, canIncrease, evaluate}) {
  const choices = [Object.freeze({id: 'C0', action: 'hold'})];
  function add(object, action, to) {
    if (to === undefined || choices.length >= maxChoices) return;
    const from = action === 'pause' ? true : object[fields[action]];
    choices.push(Object.freeze({id: 'C' + choices.length, action, index: object.index, from, to,
      ...(to > from && action !== 'budget' && growth?.autonomous !== true && {requireApproval: true})}));
  }
  const active = objects.filter(object => positive(object.index) && object.enabled === true &&
    ['standard', 'marketing', 'task'].includes(object.edition) && object.actions.length)
    .sort((a, b) => b.spendFen - a.spendFen || a.index - b.index);
  const growth = grant.growth;
  if (canIncrease === true && growth?.autonomous === true && signals?.autonomous === true &&
      grant.targetCostFen === signals.targetCostFen && typeof evaluate === 'function') {
    const limit = Math.min(growth.maxIncreaseFen, growth.maxRoomIncreaseFen, growth.maxAccountIncreaseFen,
      growth.maxAccountRiskFen, growth.maxRoomSpendFen - signals.spendFen, signals.remainingSpendFen);
    for (const item of signals.opportunities) {
      const object = active.find(o => o.index === item.index);
      if (!object || !growthSignal(signals, item) || !supported(object, growth, item.action)) continue;
      for (const to of autonomousAmounts(object, item.action, limit, evaluate)) add(object, item.action, to);
    }
  }
  const signal = canIncrease === true && growth?.autonomous !== true && growthSignal(signals);
  if (signal && grant.targetCostFen === signals.targetCostFen &&
      ['shadow', 'manual', 'first', 'continuous'].includes(growth?.mode) && typeof evaluate === 'function') {
    const limit = Math.min(growth.maxIncreaseFen, growth.maxRoomIncreaseFen, growth.maxAccountIncreaseFen,
      growth.maxAccountRiskFen, growth.maxRoomSpendFen - signals.spendFen, signals.remainingSpendFen);
    const object = active.find(item => item.index === signal.index);
    if (object && supported(object, growth, signal.action)) {
      add(object, signal.action, increase(object, signal.action, limit, evaluate));
    }
  }
  if (growth?.autonomous === true) {
    for (const object of active) if (object.actions.includes('pause')) add(object, 'pause', false);
  }
  for (const object of active) {
    if (choices.length >= maxChoices) break;
    for (const action of ['budget', 'bid', 'adjust', 'pause']) {
      if (growth?.autonomous === true && (action === 'pause' || action === 'adjust')) continue;
      if (object.actions.includes(action)) add(object, action, reduction(object, action));
    }
  }
  return Object.freeze(choices);
}

function forecast(row) {
  if (row === null) return null;
  const cost = averageFen(row.spendFen, row.orders);
  return {...row, costFen: cost === null ? null : Number(cost)};
}

export function strategyDecision(reply, choices, signals) {
  if (!hasFields(reply, ['text', 'assessment'], []) || typeof reply.text !== 'string' || reply.text.length > 256) {
    throw new InvalidStrategyReply();
  }
  let choice, checked;
  try {
    choice = parseServerJson(Buffer.from(reply.text));
    checked = primaryResult(reply, 'managed', false, 0).assessment;
  } catch { throw new InvalidStrategyReply(); }
  if (!hasFields(choice, ['candidateId'], []) || typeof choice.candidateId !== 'string') throw new InvalidStrategyReply();
  const candidate = choices.find(item => item.id === choice.candidateId);
  if (!candidate) throw new InvalidStrategyReply();
  const {reason, review} = reply.assessment;
  const {hold, chosen} = checked.forecast;
  const complete = signals?.complete === true && signals.windowReady === true;
  if (!complete && (hold !== null || chosen !== null) || candidate.action === 'hold' && !isDeepStrictEqual(hold, chosen)) {
    throw new InvalidStrategyReply();
  }
  if (candidate.to > candidate.from) {
    const current = growthSignal(signals, candidate);
    if (!current || current.index !== candidate.index || current.action !== candidate.action || reason === 'insufficient' ||
        review === 'data' || !hold || !chosen?.spendFen || !chosen.orders ||
        BigInt(chosen.spendFen) > BigInt(chosen.orders) * BigInt(signals.targetCostFen)) throw new InvalidStrategyReply();
  }
  const uncertainty = !hold || !chosen || !signals.windowCount || reason === 'insufficient' ? 'insufficient' : 'estimate';
  return {candidate, reason, explanation: checked.reason, assessment: {reason, hold, chosen, review},
    forecast: {horizonMs: learningHorizonMs, hold: forecast(hold), chosen: forecast(chosen), review, uncertainty}};
}
