import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {growthRiskReview} from './growth-risk.mjs';
import {isAmountFen, managedObject, managedOptions} from './operations-evidence.mjs';
import {strategySignals} from './strategy-signals.mjs';
import {strategyChoices, strategyDecision} from './strategy-choices.mjs';
import {strategyWindows, observedGrowth} from './strategy-windows.mjs';

const fieldFor = {budget: 'budgetFen', bid: 'bidFen', adjust: 'rate'};
const increasing = row => row.to > row.from;
const fingerprint = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export function recordStrategyLease(job, data, starting) {
  const {growth} = job.grant;
  if ((starting || data.growth !== undefined) && !isDeepStrictEqual(data.growth, growth)) return false;
  if (growth && (!Array.isArray(data.strategyHistory) || data.strategyHistory.length > 30)) return false;
  if (data.growthTrial != null || starting && growth?.trial) {
    const trial = data.growthTrial;
    if (!['aa', 'ab'].includes(trial?.phase) || growth?.trial && trial.phase !== growth.trial ||
        !['control', 'assisted'].includes(trial.group) ||
        trial.allowIncrease !== (growth?.trial === 'ab' && trial.group === 'assisted')) return false;
    const evidence = {phase: trial.phase, group: trial.group, allowIncrease: trial.allowIncrease};
    if (!starting && !isDeepStrictEqual(evidence, job.grant.growthTrial)) return false;
    job.grant.growthTrial = evidence;
  }
  if (growth) job.strategyHistory = structuredClone(data.strategyHistory);
  return true;
}

function restriction({growth, growthTrial}, policy, scope, room, view, at) {
  if (at >= growth.expiresAt || at >= growth.plannedEndAt) return '本场放量授权或计划时段已结束。';
  if (policy?.policyVersion !== growth.policyVersion || policy.settingsVersion !== growth.settingsVersion ||
      scope?.startedAt !== room.startedAt) return '项目授权、限额或已用额度待复核。';
  if (!scope.growthUsage?.receipts) return '本场已用额度或在途操作未核实。';
  if ((growth.trial || growthTrial) && (growth.trial !== 'ab' || growthTrial?.phase !== growth.trial ||
      growthTrial.group !== 'assisted' || growthTrial.allowIncrease !== true)) return '本场按试验分组维持原有投放，不新增放量。';
  return observedGrowth({view, room, growth, at, usedBudgetIncreases: scope.growthUsage.usedBudgetIncreases});
}

function unavailableChoice(signals, growth, policy, scope, objects) {
  if (growth.allowBudget === false && signals.bottleneck === 'none') return '本场仅授权提价，当前没有符合提价条件的广告。';
  if (!signals.canIncrease) return null;
  const budget = signals.nearBudgetIndexes.length > 0;
  const index = signals.nearBudgetIndexes[0] ?? signals.bidIndexes[0] ?? signals.rateIndexes[0];
  const object = objects[index - 1];
  if (!object) return '本场缺少符合条件的在投广告。';
  if (object.waiting) return '上次调控仍在观察期，暂不能放量。';
  const action = budget ? 'budgetFen' : object.edition === 'task' ? 'rate' : 'bidFen';
  const field = budget ? 'budgetFen' : 'bidFen';
  const name = budget ? '预算' : action === 'rate' ? '溢价' : '出价';
  if (!policy.actions?.includes(action)) return '项目未开放' + name + '调整。';
  if (!policy.managedLimits?.[field]) return '项目尚无完整的' + name + '上调额度。';
  if (policy.fundAccountMode === 'listed' && !scope.accountLimits?.[object.accountId]?.[field]) {
    return '该广告户未获托管' + name + '上调额度。';
  }
  if (scope.accounts?.[object.accountId]?.[field] === 0) return '本户或本场的' + name + '累计上调余额已用完。';
  if (!budget) return '当前' + name + '可调范围内没有符合单次增幅和项目上限的金额。';
  if (object.edition === 'marketing') {
    return '标准版单元单次上调预算至少需要 100 元，当前可调范围内没有符合条件的增量。';
  }
  return '项目预算上限、单次增幅或累计上调余额不足，暂无可执行的预算增量。';
}

function simulateBudget({view, room, policy, signals, objects, assess}) {
  if (!signals.canIncrease || signals.bottleneck !== 'budget' || signals.nearBudgetIndexes.length !== 1) return;
  const [index] = signals.nearBudgetIndexes;
  const object = objects[index - 1];
  if (!object || object.restricted || object.waiting || object.activeTask || object.edition === 'task' ||
      object.budgetMode !== 'BUDGET_MODE_DAY') return;
  const {accountId, edition, id, budgetFen: from} = object;
  const {detail} = view.accounts.find(row => row.accountId === accountId);
  const ad = managedObject(detail, {...object, awemeId: room.awemeId});
  const {options} = managedOptions(ad, true);
  const range = options?.budgetFen?.find(([floor]) => floor > from);
  if (!range) return;
  const increaseFen = Math.floor(from / 20);
  const to = from + increaseFen;
  if (!increaseFen || !isAmountFen(to)) return;
  const target = {roomId: room.roomId, accountId, edition, id, budgetFen: to};
  const risk = assess({target, before: object});
  if (risk.roomRiskFen === null || risk.accountRiskFen === null) return;
  const minimumFen = range[0] - from;
  const reasons = [];
  if (!policy.actions?.includes('budgetFen')) reasons.push('项目未开放预算调整');
  if (!policy.managedLimits?.budgetFen) reasons.push('项目尚无完整的预算上调额度');
  if (increaseFen < minimumFen) reasons.push('5% 增量未达到平台最低调整金额');
  if (increaseFen > signals.remainingSpendFen) reasons.push('增量超过本场剩余消耗额度');
  if (!risk.allowed) reasons.push(risk.reason.replace(/。$/u, ''));
  if (!reasons.length) reasons.push('5% 增量超出当前项目限额');
  return {accountId, edition, objectId: id, index, from, to, increaseFen, minimumFen, reason: reasons.join('，') + '。'};
}

export function strategyPlan({view, checked, grant, at, objects, history, readings}) {
  const {growth} = grant;
  const {room} = checked;
  const policy = view.health.managedPolicy;
  const scope = policy?.rooms?.[room.roomId];
  const blocked = restriction(grant, policy, scope, room, view, at);
  const autonomous = growth.autonomous === true;
  const windows = strategyWindows({view, room, history, at, autonomous});
  const context = {view, room, objects, canIncrease: checked.canIncrease && !blocked};
  const signals = strategySignals({context, grant, settings: growth, now: at, windows, history});
  const review = growthRiskReview({view, room, growth, receipts: scope?.growthUsage?.receipts, history, at});
  const {assess} = review;
  const risks = new Map();
  const riskKey = (index, action, to) => [index, action, to].join('/');
  function evaluate({object, action, to}) {
    const {accountId, edition, id} = object;
    const target = {roomId: room.roomId, accountId, edition, id, [fieldFor[action]]: to};
    const risk = assess({target, before: object});
    risks.set(riskKey(object.index, action, to), risk);
    return risk;
  }
  const choices = strategyChoices({objects, grant, signals, canIncrease: signals.canIncrease, evaluate});
  const raise = choices.find(increasing);
  const risk = raise ? risks.get(riskKey(raise.index, raise.action, raise.to)) : null;
  const declined = !raise && [...risks.values()].find(row => !row.allowed);
  const simulation = !autonomous && !raise && growth.mode === 'shadow' && simulateBudget({view, room, policy, signals, objects, assess});
  if (!raise) {
    const reason = blocked || declined?.reason || review.reason || unavailableChoice(signals, growth, policy, scope, objects);
    Object.assign(signals, {canIncrease: false, ...(reason && {reason})});
  }
  const intervals = windows.map(({from, through, spendFen, count}) => ({from, through, spendFen, count}));
  const verified = row => risks.get(riskKey(row.index, row.action, row.to));
  const summary = {本场判断: signals, 相邻核算窗口: intervals, 允许放量: !!raise, 放量方式: growth.mode,
    本轮候选: choices, 额度核实: risk ? {candidateId: raise.id, ...risk} : null,
    ...(autonomous && {自主调控: true, 各档额度核实: choices.filter(increasing).map(row => ({candidateId: row.id, ...verified(row)}))})};
  const publicChoices = choices.map(choice => {
    if (!choice.index) return choice;
    const {accountId, edition, id} = objects[choice.index - 1];
    return {...choice, accountId, edition, objectId: id, ...(increasing(choice) && {risk: verified(choice)})};
  });
  const evidence = fingerprint([readings, summary, publicChoices, growth, grant.growthTrial]);
  function judge(reply, decide) {
    const {candidate, forecast, assessment, explanation} = strategyDecision(reply, choices, signals);
    const {action, index, to} = candidate;
    const field = fieldFor[action];
    const text = JSON.stringify({action, ...(index && {index}), ...(field && {[field]: to})});
    const choice = decide({text});
    const selected = publicChoices.find(row => row.id === candidate.id);
    const pending = increasing(candidate) && (growth.mode === 'manual' || candidate.requireApproval === true);
    const state = growth.mode === 'shadow' ? 'shadow' : !choice ? 'hold' : pending ? 'pending' : 'approved';
    return {choice, strategy: {mode: growth.mode, ...(autonomous && {autonomous}), state, candidate: selected, choices: publicChoices, signals,
      intervals, risk: selected.risk ?? null, assessment, forecast, explanation, ...(simulation && {simulation})}};
  }
  return {summary, evidence, judge};
}

export function strategyApproval(strategy, approvedAt) {
  const {proposalId, createdAt, expiresAt, candidate} = strategy;
  const {accountId, edition, objectId: id, action, from, to} = candidate;
  return {proposalId, createdAt, approvedAt, expiresAt, accountId, edition, id, field: fieldFor[action], from, to};
}

export function strategyRecord(strategy) {
  if (!strategy) return {};
  const {proposalId, mode, state, candidate, explanation} = strategy;
  const {id, index, action, from, to} = candidate;
  return {strategy: {proposalId, mode, ...(strategy.autonomous === true && {autonomous:true}), state, explanation, candidate: {id, action, ...(index && {index, from, to})}}};
}
