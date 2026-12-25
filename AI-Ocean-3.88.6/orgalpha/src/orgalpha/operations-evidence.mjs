import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {ambiguousCentYuan} from '../observation/api-daily.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {adBinding, adConfirmation, adManagementBasis} from './ad-management.mjs';
import {ControlError, planFor, switches, targetOf} from './control-evidence.mjs';
import {activationAllowed, checkedManagedLimits, checkedManualLimits, equivalentBid, limitsForAccount,
  fixedPrice, linkedBidAllowed, managedAllowed, managedCeiling, observedRate, rateMatches,
  taskBidAllowed, taskStateIssue} from './managed-limits.mjs';
export {taskStateIssue};
import {hasFields, isAccountId, isFingerprint} from './client-validation.mjs';

const targetKeys = ['accountId', 'roomId', 'edition', 'id'];
export const roomBinding = adBinding;
export const isTaskRate = value => Number.isSafeInteger(value) && value >= 5 && value <= 50;

export function confirmedNoRecord(account, fen, room, asOf, at) {
  const {costFen, costAt, costQueriedAt} = account;
  return fen === 0 && costFen === null && costAt === null &&
    [room.startedAt, costQueriedAt, asOf, at].every(value =>
      Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000) &&
    costQueriedAt >= room.startedAt && costQueriedAt <= asOf && asOf <= at &&
    at - costQueriedAt < 120_000 && beijingDay(costQueriedAt) === beijingDay(at);
}

export function managedDailyReport(row, daily, report, room, asOf, at) {
  const costQueriedAt = confirmedNoRecord(row, report?.fen, room, asOf, at) ? row.costQueriedAt : null;
  const detailAt = daily && row.awemes.length > 1 ? row.detailAt : null;
  return {costFen: row.costFen, costAt: row.costAt, costQueriedAt, detailAt};
}

export function dailyReportsAllowGrowth(dailyReports, prior, asOf) {
  for (const [id, row] of dailyReports) {
    if (row.costAt === null) {
      const previous = prior?.dailyReports?.get(id)?.costQueriedAt;
      if (row.costQueriedAt === null || previous != null && row.costQueriedAt < previous) return false;
    } else if (row.costAt > asOf || row.detailAt > asOf) return false;
  }
  return true;
}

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
  const managed = action === 'prepare' && Object.hasOwn(body, 'leaseId');
  if (!keys || !hasFields(body, ['action', ...keys, ...(managed ? ['leaseId'] : [])], managed ? ['decision'] : []) ||
      managed && (!isAccountId(body.leaseId) || Object.hasOwn(body, 'decision') && !validDecision(body.decision)) ||
      !isAccountId(action === 'history' ? body.accountId : body.requestId) ||
      action === 'commit' && body.confirmParentId !== null && !isAccountId(body.confirmParentId)) {
    throw new ControlError('请核对操作类型、请求号和确认字段。');
  }
  if (action !== 'prepare') return;
  const {target, source} = body;
  if (source !== (managed ? 'managed' : 'manual')) throw new ControlError('调控来源无效。');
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

function platformAdjustments(row, parent, edition, grow) {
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

const denied = Object.freeze({actions: Object.freeze([])});

export function managedPolicyFor(view, room, accountId, source = 'managed') {
  if (!Object.hasOwn(view.health ?? {}, 'managedPolicy')) return;
  const policy = view.health.managedPolicy;
  const scope = policy?.rooms?.[room.roomId];
  const separate = Object.hasOwn(policy ?? {}, 'manualLimits');
  const manual = separate && source === 'manual';
  const remaining = (manual ? scope?.manualAccounts : scope?.accounts)?.[accountId];
  const mode = policy?.fundAccountMode;
  if (mode !== undefined && (mode !== 'listed' || !separate) ||
      scope?.startedAt !== room.startedAt || !remaining || typeof remaining !== 'object' || Array.isArray(remaining) ||
      !Array.isArray(policy?.actions) || !['budgetFen', 'bidFen'].every((key, i) => {
        const value = i ? policy.maxBidFen : policy.maxBudgetFen;
        return policy.actions.includes(key) ? isAmountFen(value) : value === 0;
      })) return denied;
  try {
    const caps = manual ? checkedManualLimits(policy, isAmountFen) : checkedManagedLimits(policy, isAmountFen);
    const scoped = (manual ? scope.manualAccountLimits : scope.accountLimits)?.[accountId];
    if (mode === 'listed' && (!scoped || typeof scoped !== 'object' || Array.isArray(scoped))) return denied;
    const override = mode === 'listed' && !Object.keys(scoped).length ? {} :
      scoped && checkedManagedLimits({actions: policy.actions, managedLimits: scoped}, isAmountFen);
    const result = {...policy, managedLimits: limitsForAccount(caps, override, mode), remaining};
    if (manual) delete result.settingsVersion;
    return result;
  } catch { return denied; }
}

export function roomAdjustments(row, parent, edition, grow, policy) {
  const options = platformAdjustments(row, parent, edition, grow);
  if (!policy) return options;
  for (const field of ['budgetFen', 'bidFen']) {
    if (!options[field]) continue;
    const cap = managedCeiling(policy, field, row[field], policy.remaining);
    options[field] = options[field].map(([min, max]) => [min, Math.min(max ?? Infinity, cap)])
      .filter(([min, max]) => min <= max);
  }
  if (options.rate) {
    const before = {...row, parentBidFen: parent.bidFen,
      parentBudgetMode: parent.budgetMode, parentBudgetFen: parent.budgetFen};
    options.rate = options.rate.filter(rate => managedAllowed(policy, {rate}, before, policy.remaining));
  }
  return options;
}

export function withinAdjustment(options, field, value) {
  if (field === 'rate') return options.rate?.includes(value) === true;
  return isAmountFen(value) && options[field]?.some(([min, max]) => value >= min && (max === null || value <= max)) === true;
}

const terminal = new Set(['DELETED', 'TERMINAL', 'FINISH', 'PROJECT_STATUS_DELETE', 'PROJECT_STATUS_DONE',
  'PROMOTION_STATUS_DELETED',
  'ADJUST_DELETED', 'ADJUST_TERMINATED', 'PROJECT_DELETED', 'PROJECT_TERMINATED', 'PROJECT_COMPLETED']);
const count = value => Number.isSafeInteger(value) && value >= 0;
const ended = row => terminal.has(row?.status) || terminal.has(row?.parentStatus);
const uncertainTask = row => taskStateIssue(row) || row.reasons?.some(reason => terminal.has(reason));
const blocked = ad => !count(ad.spendFen) || (ad.budgetMode === 'BUDGET_MODE_INFINITE'
  ? ad.budgetFen != null : !isAmountFen(ad.budgetFen) || ad.spendFen >= ad.budgetFen);

export function deductibleSpend(row) {
  if (!count(row?.spendFen)) return null;
  if (!Object.hasOwn(row, 'deductibleSpendFen')) return row.spendFen;
  const value = row.deductibleSpendFen;
  return count(value) && value <= row.spendFen ? value : null;
}

function available(row) {
  return isAmountFen(row?.budgetFen) && deductibleSpend(row) !== null && row.spendFen < row.budgetFen;
}

export function growthBudgetAvailable({row, parent, edition}) {
  if (!available(row)) return false;
  if (edition === 'task') return row.budgetMode === 'BUDGET_MODE_SET' && parent?.enabled === true &&
    ['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(parent.budgetMode) && available(parent);
  return ['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(row.budgetMode) &&
    (edition !== 'marketing' || row.parentEnabled === true && row.parentDeliveryType !== 'DURATION');
}

export function activeManagedTask(row) {
  return row.enabled !== false || !terminal.has(row.status) && uncertainTask(row);
}

export function managedOptions({row, parent, edition, parentEnabled, activeTask}, grow, policy) {
  if (typeof row.enabled !== 'boolean' || !count(row.spendFen) || !count(row.paid) ||
      ended(row) || ended(parent) || edition !== 'standard' && typeof parentEnabled !== 'boolean') return {};
  if (edition === 'task' && uncertainTask(row)) return {};
  const restricted = parentEnabled === false || blocked(row) || parent && blocked(parent);
  grow = grow && growthBudgetAvailable({row, parent, edition});
  if (!row.enabled) return grow && !restricted && !activeTask && (!policy || policy.actions.includes('enable') &&
    activationAllowed(policy, edition, activationSettings(row, parent), parentEnabled)) ? {actions: ['enable']} : {};
  const actions = !policy || policy.actions.includes('disable') ? ['pause'] : [];
  if (restricted || row.parentDeliveryType === 'DURATION') return {actions};
  const options = roomAdjustments(row, parent, edition, grow, policy);
  if (options.rate?.length) actions.push('adjust');
  if (options.budgetFen?.length) actions.push('budget');
  if (options.bidFen?.length) actions.push('bid');
  return {actions, options};
}

export function managedObject(detail, {edition, id, awemeId}) {
  const row = detail[edition === 'task' ? 'tasks' : edition].find(item => item.id === id);
  const parent = edition === 'task' ? detail.standard.find(item => item.id === row.projectId) : null;
  const parentEnabled = edition === 'standard' ? null : parent ? parent.enabled : row.parentEnabled;
  const activeTask = edition === 'standard' && detail.tasks.some(task => task.projectId === id &&
    (activeManagedTask(task) || task.awemeId != null && task.awemeId !== awemeId));
  return {row, parent, edition, parentEnabled, activeTask};
}

const settings = ['id', 'projectId', 'enabled', 'parentEnabled', 'status', 'parentStatus', 'parentDeliveryType',
  'bidFen', 'bidField', 'budgetFen', 'budgetMode', 'rate', 'settingType', 'cpaBidRate', 'deepBidRate', 'cpaRateOnly'];
const metrics = ['spendFen', 'paid', 'shows', 'clicks'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function configuration(row) {
  const values = Object.fromEntries(settings.map(key => [key, row[key] ?? null]));
  if (row.pricing !== undefined) values.pricing = row.pricing;
  if (Array.isArray(row.reasons)) values.reasons = row.reasons.toSorted();
  return values;
}

export function managedReadings({row, parent, parentEnabled, activeTask}) {
  const read = item => ({...Object.fromEntries(metrics.map(key => [key, item[key] ?? null])),
    ...(Object.hasOwn(item, 'deductibleSpendFen') && {deductibleSpendFen: deductibleSpend(item)})});
  return {settings: digest([configuration(row), parent && configuration(parent), parentEnabled, activeTask]),
    ad: read(row), parent: parent ? read(parent) : null};
}

export function managedContext(view, room) {
  const costs = new Map(view.accounts.map(row => [row.accountId, row.costFen]));
  const reports = new Map(room.spendByAccount?.map(row => [row.accountId, row.fen]));
  const linked = room.accountIds.toSorted().map(id => [id, reports.get(id), costs.get(id)]);
  const basis = room.orderAnalysis;
  const totals = [adBinding(room), basis.from, basis.spendFen, basis.count,
    (room.adAttribution ?? basis.adAttribution)?.scope];
  return digest([view.company, room.roomId, room.anchorId, room.awemeId, room.startedAt, linked, totals]);
}

export function decisionEvidence(context, readings, target, leaseId, deadlineAt) {
  const {accountId, roomId, edition, id, enabled, rate, budgetFen, bidFen} = target;
  const fingerprint = digest([context, readings, accountId, roomId, edition, id, enabled, rate, budgetFen, bidFen,
    leaseId, deadlineAt]);
  return {deadlineAt, fingerprint};
}

function validDecision(value) {
  return hasFields(value, ['deadlineAt', 'fingerprint'], []) && Number.isSafeInteger(value.deadlineAt) &&
    value.deadlineAt > 0 && value.deadlineAt <= 8_640_000_000_000_000 && isFingerprint(value.fingerprint);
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

const amountNames = {budgetMode: '预算模式', budgetFen: '预算', bidField: '出价方式', bidFen: '出价',
  parentBudgetMode: '父项目预算模式', parentBudgetFen: '父项目预算', parentBidFen: '项目基价',
  parentBidField: '项目出价方式', parentDeliveryType: '父项目投放类型', pricing: '计费方式',
  settingType: '定价模式', rate: '溢价比例', cpaBidRate: '浅层转化比例', deepBidRate: '深层转化比例', cpaRateOnly: '仅浅层溢价'};
const amountModes = {BUDGET_MODE_DAY: '日预算', BUDGET_MODE_TOTAL: '总预算', BUDGET_MODE_SET: '任务预算',
  BUDGET_MODE_INFINITE: '不限预算', bid: '竞价', cpa_bid: '转化出价', RATIO: '按比例', ABSOLUTE: '固定出价'};

function displayAmount(key, value) {
  if (value == null) return '未提供';
  if (key.endsWith('Fen') && Number.isSafeInteger(value)) {
    return Math.floor(value / 100) + '.' + String(value % 100).padStart(2, '0') + ' 元';
  }
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return value + '%';
  return Object.hasOwn(amountModes, value) ? amountModes[value] : String(value);
}

export function amountChanges(before, observed, partial) {
  if (!before?.activation || !observed?.activation) return '';
  const changes = [];
  for (const [key, name] of Object.entries(amountNames)) {
    const prior = before.activation[key], current = observed.activation[key];
    if (prior !== current) changes.push(name + ' ' + displayAmount(key, prior) + ' → ' + displayAmount(key, current));
  }
  if (before.projectId !== observed.projectId) changes.push('所属项目 ' + before.projectId + ' → ' + observed.projectId);
  if (observed.relatedChanged || before.related && observed.related && !isDeepStrictEqual(before.related, observed.related)) {
    changes.push('关联对象或开关变化');
  }
  const outcome = partial ? '单元已开启，父项目未继续启用' : '本次未启用';
  return changes.length ? changes.join('，') + '。' + outcome + '，请刷新后重新确认。' : '';
}

export function activationChange(view, prior) {
  if (prior?.source !== 'manual' || !prior.before.activation) return;
  const account = view.accounts.find(row => row.accountId === prior.target.accountId);
  if (!account?.detail || account.stale !== false || account.detailPartial || account.detailOmitted) return;
  const value = readEvidence(account.detail, prior.identity);
  const message = amountChanges(prior.before, value);
  if (message) return {message, observedAt: account.detailAt, value};
}

function evidence(detail, identity, before) {
  if (!['standard', 'marketing', 'tasks', 'materials'].every(key => Array.isArray(detail[key]))) {
    throw new ControlError('本户广告明细不完整。');
  }
  const task = identity.edition === 'task' ? detail.tasks.find(row => row.id === identity.id) : null;
  const issue = task && taskStateIssue(task);
  if (issue) throw new ControlError(issue);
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

export function platformAllows(detail, identity, before) {
  const {edition, id, projectId} = identity;
  const ad = detail[edition === 'task' ? 'tasks' : edition].find(row => row.id === id);
  const parent = edition === 'task' ? detail.standard.find(row => row.id === projectId) : null;
  const field = Object.keys(adjustments).find(key => Object.hasOwn(identity, key));
  const options = platformAdjustments(ad, parent, edition, identity[field] > before[field]);
  return withinAdjustment(options, field, identity[field]);
}

export function operationPlan(view, target, source, at) {
  return checkedOperation(view, target, source, at).plan;
}

export function checkedOperation(view, target, source, at) {
  target = validatedTarget(target);
  const trial = source === 'trial';
  if (trial && target.enabled !== true) throw new ControlError('试投仅允许开启单独授权的广告。');
  if (!['manual', 'managed', 'safety', 'trial'].includes(source) || source === 'safety' && target.enabled !== false) {
    throw new ControlError('调控来源或方向无效。');
  }
  const {identity, before, layers, evidenceUntil} = planFor(view, target, at);
  const account = view.accounts.find(item => item.accountId === target.accountId);
  const room = view.rooms.find(item => item.roomId === target.roomId);
  if (view.demo || view.health?.directoryReady === false || view.health?.detailTruncated ||
      beijingDay(account.detailAt) !== beijingDay(at) || beijingDay(room.observedAt) !== beijingDay(at)) {
    throw new ControlError('请刷新当天的授权目录、直播间和完整广告明细。');
  }
  if ((source === 'managed' || source === 'safety' || trial) && !adManagementBasis(view, room, at)) {
    throw new ControlError('本场同期归因付费和消耗缺失、过期或覆盖不完整。');
  }
  if (target.enabled === true && source !== 'trial') identity.confirmAmounts = true;
  const original = evidence(account.detail, identity, before);
  if (source === 'managed' || trial) {
    const {row, parent, activeTask} = managedObject(account.detail, identity);
    const increasing = target.enabled === true || Object.keys(adjustments).some(key => target[key] > original[key]);
    if (increasing && !growthBudgetAvailable({row, parent, edition: target.edition})) {
      throw new ControlError('试投或托管自动开启、上调前需核实有限预算、已用金额与父项目余额。');
    }
    if (ended(row) || ended(parent) || target.edition === 'task' && uncertainTask(row) ||
        target.enabled === true && activeTask) throw new ControlError('托管对象或父项目已结束，或任务状态待核实。');
  }
  const policy = (source === 'managed' || source === 'manual' || trial) && managedPolicyFor(view, room, target.accountId, source);
  if (!linkedBidAllowed(account.detail, target, original)) {
    throw new ControlError(target.enabled ? '开启智擎项目前须核实关联任务已关闭。' : '智擎提价前请先核实或暂停关联的溢价任务。');
  }
  if (policy) {
    if (trial ? !policy.actions.includes('enable') : !managedAllowed(policy, target, original, policy.remaining)) {
      throw new ControlError('请核对项目动作权限、固定预算和出价上限、单次及累计上调余额。');
    }
    if (isAdjustment(target) && source !== 'manual' && !platformAllows(account.detail, identity, original)) {
      throw new ControlError('目标数值超出平台当前可执行范围。');
    }
  }
  const parentRequired = target.edition === 'marketing' && layers.includes('project');
  if ((source === 'managed' || trial) && parentRequired) throw new ControlError('托管无权连带开启父项目。');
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
  if (original.activation && policy?.policyVersion) plan.policyVersion = policy.policyVersion;
  if (original.activation && policy?.settingsVersion) plan.settingsVersion = policy.settingsVersion;
  plan.orderBinding = roomBinding(room);
  if (source === 'managed' || trial) plan.adEvidence = adConfirmation(room.orderAnalysis);
  return {plan, evidenceUntil};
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
