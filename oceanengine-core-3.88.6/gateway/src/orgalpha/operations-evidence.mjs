import {equivalentBid, taskBidAllowed} from '../../../core/api/managed-limits.mjs';
import {isDeepStrictEqual} from 'node:util';
import {ambiguousCentYuan} from '../observation/api-daily.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {adBinding, adConfirmation, adManagementBasis} from './ad-management.mjs';
import {ControlError, planFor, switches, targetOf} from './control-evidence.mjs';
import {hasFields, isAccountId} from './server-config.mjs';

const targetKeys = ['accountId', 'roomId', 'edition', 'id'];
export const roomBinding = adBinding;
export const isTaskRate = value => Number.isSafeInteger(value) && value >= 5 && value <= 50;

export function zeroSpendWithoutDetail(row, reportFen) {
  return reportFen === 0 && row.costFen === 0 && row.detail === null && row.detailAt === null &&
    !row.detailOmitted && !row.detailPartial;
}

export function isRateGrant(entry) {
  if (!hasFields(entry, ['edition', 'id', 'rateLimit'], []) || entry.edition !== 'task' ||
      !isAccountId(entry.id) || !hasFields(entry.rateLimit, ['from', 'to'], [])) return false;
  const {from, to} = entry.rateLimit;
  return isTaskRate(from) && isTaskRate(to) && from !== to && Math.abs(to - from) <= 5;
}

const adjustments = {rate: 'rateLimit', budgetFen: 'budgetLimit', bidFen: 'bidLimit'};
const editions = ['standard', 'marketing', 'task'];
export const isAmountFen = value => Number.isSafeInteger(value) && value > 0 && value / 100 < ambiguousCentYuan;
export const isAdjustment = target => Object.keys(adjustments).some(key => Object.hasOwn(target, key));

export function adjustmentLimit(entry) {
  for (const [field, key] of Object.entries(adjustments)) {
    if (entry?.[key]) return {field, from: entry[key].from, to: entry[key].to};
  }
  return null;
}

export function isAmountGrant(entry) {
  const limit = adjustmentLimit(entry);
  if (!limit || limit.field === 'rate' || !editions.includes(entry.edition) || !isAccountId(entry.id)) return false;
  const key = adjustments[limit.field];
  return hasFields(entry, ['edition', 'id', key], []) && hasFields(entry[key], ['from', 'to'], []) &&
    isAmountFen(limit.from) && isAmountFen(limit.to) && limit.from !== limit.to;
}

const parameters = new Map([
  ['prepare', ['requestId', 'source', 'target']],
  ['commit', ['requestId', 'confirmParentId']],
  ['cancel', ['requestId']],
  ['review', ['requestId']],
  ['history', ['accountId']],
]);

export function validate(body) {
  const action = body?.action;
  const keys = parameters.get(action);
  const managed = action === 'prepare' && body.source === 'managed';
  if (!keys || !hasFields(body, ['action', ...keys, ...(managed ? ['leaseId'] : [])], []) ||
      managed && !isAccountId(body.leaseId) ||
      !isAccountId(action === 'history' ? body.accountId : body.requestId) ||
      action === 'commit' && body.confirmParentId !== null && !isAccountId(body.confirmParentId)) {
    throw new ControlError('请核对操作类型、请求号和确认字段。');
  }
  if (action !== 'prepare') return;
  const {target, source} = body;
  if (!['manual', 'managed'].includes(source)) throw new ControlError('调控来源无效。');
  return validatedTarget(target);
}

function validatedTarget(target) {
  if (hasFields(target, [...targetKeys, 'enabled'], [])) return targetOf(target);
  for (const field of ['budgetFen', 'bidFen']) {
    if (!hasFields(target, [...targetKeys, field], [])) continue;
    if (![target.accountId, target.roomId, target.id].every(isAccountId) ||
        !editions.includes(target.edition) || !isAmountFen(target[field])) {
      throw new ControlError('请核对调控对象，预算或出价须为正整数分。');
    }
    return {...target};
  }
  if (!hasFields(target, [...targetKeys, 'rate'], []) || target.edition !== 'task' ||
      ![target.accountId, target.roomId, target.id].every(isAccountId) || !isTaskRate(target.rate)) {
    throw new ControlError('定向溢价任务的增幅须为 5% 至 50% 的整数百分比。');
  }
  return {...target};
}

function observedRate(value) {
  if (!Number.isFinite(value)) return null;
  const nearest = Math.round(value);
  return isTaskRate(nearest) && Math.abs(value - nearest) <= nearest * Number.EPSILON ? nearest : null;
}

function exactBid(parentBidFen, rate) {
  return equivalentBid(parentBidFen, rate, false);
}

function targetBid(parentBidFen, rate) {
  const bid = exactBid(parentBidFen, rate);
  if (bid === null) {
    throw new ControlError('按项目基价和目标增幅计算的出价须为安全范围内的整数分。');
  }
  return bid;
}

function taskState(task) {
  const reasons = task.reasons ?? [];
  if (!Array.isArray(reasons) || task.id === task.projectId) throw new ControlError('定向溢价任务的归属或状态无效。');
  if (['DELETED', 'TERMINAL', 'FINISH'].includes(task.status) ||
      reasons.some(reason => ['ADJUST_DELETED', 'ADJUST_TERMINATED', 'PROJECT_DELETED',
        'PROJECT_TERMINATED', 'PROJECT_COMPLETED'].includes(reason))) {
    throw new ControlError('该定向溢价任务或所属项目已删除或已结束。');
  }
  if (!Object.hasOwn(task, 'status') && !Object.hasOwn(task, 'reasons')) return;
  const stopped = reasons.includes('DISABLE'), started = reasons.includes('ENABLE');
  if (!['ADJUSTING', 'UNADJUSTED'].includes(task.status) || stopped && started || reasons.includes('DISABLE_BY_QUOTA') ||
      (task.enabled ? stopped || !started && task.status !== 'ADJUSTING' : !stopped)) {
    throw new ControlError('定向溢价任务自身的开关状态未核实。');
  }
}

function fixedPrice(row) {
  return row.settingType === 'ABSOLUTE' && row.bidField === 'cpa_bid' && row.cpaRateOnly === false &&
    row.rate === null && row.cpaBidRate === null && row.deepBidRate === null;
}

function taskBudgetCeiling(parent) {
  return parent.budgetMode === 'BUDGET_MODE_INFINITE' && parent.budgetFen == null ? 99999900 : parent.budgetFen;
}

function amountEvidence(row, parent, identity, before) {
  const {edition} = identity;
  const budget = Object.hasOwn(identity, 'budgetFen');
  const {bidFen = null, budgetFen = null, budgetMode = null, bidField = null} = row;
  const original = {...before, bidFen, budgetFen, budgetMode, bidField};
  if (budget ? !isAmountFen(budgetFen) : !isAmountFen(bidFen)) throw new ControlError('预算或出价原值未知，请先刷新明细。');
  if (edition !== 'task') {
    if (edition === 'marketing') {
      if (row.parentDeliveryType === 'DURATION') throw new ControlError('当前父项目的投放类型不支持调整单元预算或出价。');
      original.parentDeliveryType = row.parentDeliveryType ?? null;
    }
    if (budget ? !['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(budgetMode) : !['bid', 'cpa_bid'].includes(bidField)) {
      throw new ControlError('当前预算模式或出价字段不支持直接调整金额。');
    }
    return original;
  }
  const parentBudgetFen = parent.budgetFen ?? null;
  const parentBudgetMode = parent.budgetMode ?? null;
  const parentBidFen = parent.bidFen ?? null;
  const fixed = fixedPrice(row);
  const ratio = budget && rateMatches(row, parent);
  if (!isAmountFen(bidFen) || !fixed && !ratio) throw new ControlError('任务只支持已核实的浅层转化出价，固定价和比例不能混用。');
  if (budget) {
    const ceiling = taskBudgetCeiling(parent);
    if (budgetMode !== 'BUDGET_MODE_SET' || !isAmountFen(ceiling) || identity.budgetFen > ceiling ||
        identity.budgetFen < Math.max(10000, bidFen)) {
      throw new ControlError('任务须有独立预算，目标预算不能低于 100 元或任务出价，也不能超过父项目预算上限。');
    }
  } else if (!identity.legacyAmount && !taskBidAllowed({...original, parentBudgetMode, parentBudgetFen}, identity.bidFen)) {
    throw new ControlError('请核对任务预算与父项目预算，目标出价不得超过任一上限。');
  }
  return {...original, settingType: row.settingType, rate: row.rate, parentBudgetFen, parentBudgetMode, parentBidFen,
    parentBidField: parent.bidField ?? null};
}

function rateMatches(task, parent) {
  const parentBidFen = parent.bidFen;
  if (Object.hasOwn(parent, 'bidField') && parent.bidField !== 'cpa_bid') return false;
  const rate = observedRate(task.cpaBidRate);
  return task.settingType === 'RATIO' && task.bidField == null && task.deepBidRate === null &&
    task.cpaRateOnly === true && rate !== null && observedRate(task.rate) === rate &&
    isAmountFen(parentBidFen) && isAmountFen(task.bidFen) && task.bidFen === equivalentBid(parentBidFen, rate, true);
}

function amountRanges(current, lower, upper, delta, grow) {
  const ranges = [];
  const down = Math.min(current - delta, upper ?? Infinity);
  if (isAmountFen(lower) && lower <= down) ranges.push([lower, down]);
  const up = Math.max(current + delta, lower);
  if (grow && isAmountFen(up) && (upper === null || up <= upper)) ranges.push([up, upper]);
  return ranges;
}

function promotionFloor(row) {
  if (row.pricing === null) return null;
  const units = (BigInt(row.spendFen) * 105n + 999999n) / 1000000n;
  return Math.max(row.pricing === 'PRICING_OCPM' ? 30000 : 1, Number(units) * 10000);
}

function rateOptions(row, parent, grow) {
  const rates = [];
  const before = {...row, parentBudgetFen: parent.budgetFen, parentBudgetMode: parent.budgetMode};
  for (let rate = row.rate - 5; rate <= row.rate + 5; rate++) {
    if (!isTaskRate(rate) || rate === row.rate || !grow && rate > row.rate) continue;
    const bid = exactBid(parent.bidFen, rate);
    if (taskBidAllowed(before, bid)) rates.push(rate);
  }
  return rates;
}

export function roomAdjustments(row, parent, edition, grow) {
  const options = {};
  if (edition === 'task') {
    if (!isAmountFen(row.bidFen)) return options;
    const limited = row.budgetMode === 'BUDGET_MODE_SET' && isAmountFen(row.budgetFen);
    if (!limited && !(row.budgetMode === 'BUDGET_MODE_INFINITE' && row.budgetFen == null)) return options;
    const fixed = fixedPrice(row);
    if (!fixed) {
      if (!isTaskRate(row.rate) || !rateMatches(row, parent)) return options;
      options.rate = rateOptions(row, parent, grow);
    }
    const ceiling = taskBudgetCeiling(parent);
    if (limited && isAmountFen(ceiling)) {
      const floor = Math.max(10000, row.bidFen, row.spendFen + 1);
      options.budgetFen = amountRanges(row.budgetFen, floor, ceiling, 1, grow);
    }
    if (fixed) {
      const maximum = Math.min(row.budgetFen ?? Infinity, parent.budgetFen ?? Infinity);
      const bound = {...row, parentBudgetMode: parent.budgetMode, parentBudgetFen: parent.budgetFen};
      options.bidFen = amountRanges(row.bidFen, 1, maximum === Infinity ? null : maximum, 1, grow)
        .filter(([min]) => taskBidAllowed(bound, min));
    }
    return options;
  }
  if (['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(row.budgetMode) && isAmountFen(row.budgetFen)) {
    const unit = edition === 'marketing';
    const floor = unit ? promotionFloor(row) : row.spendFen + 1;
    if (floor !== null) options.budgetFen = amountRanges(row.budgetFen, floor, null, unit ? 10000 : 1, grow);
  }
  if (['bid', 'cpa_bid'].includes(row.bidField) && isAmountFen(row.bidFen)) {
    options.bidFen = amountRanges(row.bidFen, 1, null, 1, grow);
  }
  return options;
}

export function withinAdjustment(options, field, value) {
  if (field === 'rate') return options.rate?.includes(value) === true;
  return isAmountFen(value) && options[field]?.some(([min, max]) => value >= min && (max === null || value <= max)) === true;
}

function activationSettings(row, parent) {
  return {budgetMode: row.budgetMode ?? null, budgetFen: row.budgetFen ?? null, bidField: row.bidField ?? null,
    bidFen: row.bidFen ?? null, pricing: row.pricing ?? null, settingType: row.settingType ?? null,
    rate: row.rate ?? null, cpaBidRate: row.cpaBidRate ?? null, deepBidRate: row.deepBidRate ?? null,
    cpaRateOnly: row.cpaRateOnly ?? null, parentDeliveryType: row.parentDeliveryType ?? null,
    parentBudgetMode: parent?.budgetMode ?? row.parentBudgetMode ?? null,
    parentBudgetFen: parent?.budgetFen ?? row.parentBudgetFen ?? null,
    parentBidField: parent?.bidField ?? row.parentBidField ?? null,
    parentBidFen: parent?.bidFen ?? row.parentBidFen ?? null};
}

function evidence(detail, identity, before) {
  if (!['standard', 'marketing', 'tasks', 'materials'].every(key => Array.isArray(detail[key]))) {
    throw new ControlError('本户广告明细不完整。');
  }
  const task = identity.edition === 'task' ? detail.tasks.find(row => row.id === identity.id) : null;
  if (task) taskState(task);
  const parent = task && detail.standard.find(row => row.id === task.projectId);
  const row = task ?? detail[identity.edition].find(row => row.id === identity.id);
  if (!isAdjustment(identity)) {
    return identity.confirmAmounts ? {...before, activation: activationSettings(row, parent)} : before;
  }
  if (!Object.hasOwn(identity, 'rate')) {
    return amountEvidence(row, parent, identity, before);
  }
  const rate = observedRate(task.cpaBidRate);
  const parentBidFen = parent.bidFen, bidFen = task.bidFen;
  if (!rateMatches(task, parent)) {
    throw new ControlError('任务须仅按浅层转化出价的百分比调控，项目基价、任务出价与当前增幅须一致。');
  }
  const next = targetBid(parentBidFen, identity.rate);
  const original = {...before, rate, bidFen, parentBidFen, budgetFen: task.budgetFen ?? null,
    budgetMode: task.budgetMode ?? null, parentBudgetFen: parent.budgetFen ?? null};
  if (identity.legacyAmount) return original;
  original.parentBudgetMode = parent.budgetMode ?? null;
  original.parentBidField = parent.bidField ?? null;
  if (!taskBidAllowed(original, next)) throw new ControlError('调幅后等效出价须符合任务预算与父项目预算。');
  return original;
}

export function requireControlDirectory(view, roomId, at) {
  const {directoryReady, directoryAt} = view?.health ?? {};
  const room = Array.isArray(view?.rooms) && view.rooms.find(item => item?.roomId === roomId);
  if (room?.adEligible !== true || room.adConflict || room.reportRegressed) {
    throw new ControlError('企业甲直播间的授权归属或本场广告回执待核实。');
  }
  if (directoryReady !== true || !Number.isSafeInteger(directoryAt) || directoryAt <= 0 ||
      directoryAt > view.asOf || at - directoryAt >= 300_000) {
    throw new ControlError('授权目录无效或已过期，请刷新后重新核对。');
  }
  return room;
}

export function operationPlan(view, target, source, at) {
  target = validatedTarget(target);
  if (!['manual', 'managed', 'safety'].includes(source) || source === 'safety' && target.enabled !== false) {
    throw new ControlError('调控来源或方向无效。');
  }
  const {identity, before, layers} = planFor(view, target, at);
  const account = view.accounts.find(item => item.accountId === target.accountId);
  const room = view.rooms.find(item => item.roomId === target.roomId);
  if (view.demo || view.health?.directoryReady === false || view.health?.detailTruncated ||
      beijingDay(account.detailAt) !== beijingDay(at) || beijingDay(room.observedAt) !== beijingDay(at)) {
    throw new ControlError('请刷新当天的授权目录、直播间和完整广告明细。');
  }
  if ((source === 'managed' || source === 'safety') && !adManagementBasis(view, room, at)) {
    throw new ControlError('本场同期归因付费和消耗缺失、过期或覆盖不完整。');
  }
  if (target.enabled === true && source !== 'trial') identity.confirmAmounts = true;
  const original = evidence(account.detail, identity, before);
  const parentRequired = target.edition === 'marketing' && layers.includes('project');
  if (source === 'managed' && parentRequired) throw new ControlError('托管无权连带开启父项目。');
  let steps = layers;
  if (Object.hasOwn(target, 'rate')) {
    if (source === 'managed' && (!original.enabled || !original.parentEnabled ||
        !isRateGrant({edition: target.edition, id: target.id, rateLimit: {from: original.rate, to: target.rate}}))) {
      throw new ControlError('单次调幅托管须保持项目和任务开启，且调整幅度为 1 至 5 个百分点。');
    }
    steps = original.rate === target.rate ? [] : ['task'];
  }
  if (Object.hasOwn(target, 'budgetFen') || Object.hasOwn(target, 'bidFen')) {
    const field = Object.hasOwn(target, 'budgetFen') ? 'budgetFen' : 'bidFen';
    if (source === 'managed' && (!original.enabled || original.parentEnabled === false || original[field] === target[field])) {
      throw new ControlError('单次金额托管须保持对象和所属项目开启，且目标金额必须不同于原值。');
    }
    const layer = {standard: 'project', marketing: 'promotion', task: 'task'}[target.edition];
    steps = original[field] === target[field] ? [] : [layer];
  }
  const plan = {identity, target, before: original, layers: steps, source, parentRequired, route: 'api'};
  plan.orderBinding = roomBinding(room);
  if (source === 'managed') plan.adEvidence = adConfirmation(room.orderAnalysis);
  return plan;
}

export function readEvidence(detail, identity) {
  return evidence(detail, identity, switches(detail, identity));
}

export function matches(plan, step, value) {
  const {before, target, layers} = plan;
  const expected = {...before};
  for (const layer of layers.slice(0, step)) {
    if (Object.hasOwn(target, 'rate')) {
      expected.rate = target.rate;
      expected.bidFen = targetBid(before.parentBidFen, target.rate);
    } else if (Object.hasOwn(target, 'budgetFen')) expected.budgetFen = target.budgetFen;
    else if (Object.hasOwn(target, 'bidFen')) expected.bidFen = target.bidFen;
    else if (layer === 'project' && target.edition === 'marketing') expected.parentEnabled = target.enabled;
    else expected.enabled = target.enabled;
  }
  return isDeepStrictEqual(expected, value);
}

export function writeInput(plan, layer, signal) {
  const {accountId, edition, projectId, id, enabled, rate, budgetFen, bidFen} = plan.identity;
  const input = {accountId, edition, projectId, id, layer, signal};
  if (budgetFen !== undefined) return {...input, budgetFen, budgetMode: plan.before.budgetMode};
  if (bidFen !== undefined) return {...input, bidFen, bidField: plan.before.bidField};
  return {...input, ...(rate === undefined ? {enabled} : {rate})};
}
