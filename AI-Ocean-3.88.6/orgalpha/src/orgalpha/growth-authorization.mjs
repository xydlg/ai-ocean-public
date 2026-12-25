import {isDeepStrictEqual} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {ControlError} from './control-evidence.mjs';
import {checkedManagedLimits, managedCeiling, managedChange} from './managed-limits.mjs';
import {handle} from './client-validation.mjs';
import {isAmountFen, isRateGrant} from './operations-evidence.mjs';
import {hasFields, isAccountId, isAccountList, isFingerprint, isRecord} from './client-validation.mjs';

const amounts = ['maxRoomSpendFen', 'maxAccountRiskFen', 'maxIncreaseFen', 'maxRoomIncreaseFen', 'maxAccountIncreaseFen'];
const permissions = ['allowBid', 'allowRate', 'allowEnable'];
const fields = ['mode', ...amounts, ...permissions, 'policyVersion', 'settingsVersion', 'expiresAt'];
const optional = ['trial', 'plannedEndAt', 'autonomous', 'allowBudget'];
const bindingFields = [...fields, 'roomId', 'startedAt', 'awemeId', 'anchorId', 'accountIds', 'leaseId', 'issuedAt', 'managedLimits'];
const approvalFields = ['proposalId', 'createdAt', 'approvedAt', 'expiresAt', 'accountId', 'edition', 'id', 'field', 'from', 'to'];
const editions = ['standard', 'marketing', 'task'];
const actions = ['budgetFen', 'bidFen', 'rate', 'enabled'];
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
const pick = (input, keys) => Object.fromEntries(keys.map(key => [key, input[key]]));
const terms = input => pick(input, [...fields, ...optional.filter(key => Object.hasOwn(input, key))]);

function reject(status, publicMessage) {
  throw Object.assign(new ControlError(publicMessage), {status, publicMessage});
}

const invalid = () => reject(400, '请核对本场放量方式、授权动作、金额、版本和到期时间。');
const inactive = () => reject(409, '本场放量授权已失效，或场次、关联广告户、租约和上调设置已变化。');
const denied = () => reject(409, '本次操作超出本场放量授权的范围或金额。');

export function normalizeGrowth(input) {
  if (!hasFields(input, fields, optional)) invalid();
  const {mode, maxIncreaseFen, maxRoomIncreaseFen, maxAccountIncreaseFen, policyVersion, settingsVersion, expiresAt} = input;
  if (!['shadow', 'manual', 'first', 'continuous'].includes(mode) ||
      Object.hasOwn(input, 'allowBudget') && (input.allowBudget !== false || input.autonomous !== true || !input.allowBid) ||
      Object.hasOwn(input, 'trial') && (mode !== 'first' || !['aa', 'ab'].includes(input.trial)) ||
      Object.hasOwn(input, 'plannedEndAt') && !timestamp(input.plannedEndAt) ||
      !amounts.every(key => isAmountFen(input[key])) || maxIncreaseFen > Math.min(maxRoomIncreaseFen, maxAccountIncreaseFen) ||
      !permissions.every(key => typeof input[key] === 'boolean') || input.allowEnable ||
      !isFingerprint(policyVersion) || !isFingerprint(settingsVersion) || !timestamp(expiresAt)) invalid();
  if (Object.hasOwn(input, 'autonomous')) {
    if (input.autonomous !== true || !['continuous', 'shadow'].includes(mode) || input.allowRate ||
        !Object.hasOwn(input, 'plannedEndAt') || expiresAt > input.plannedEndAt) invalid();
  } else if ((mode === 'first' || mode === 'shadow') && (input.allowBid || input.allowRate)) invalid();
  return Object.freeze(terms(input));
}

export function permitsManagedIncrease(grant, field, at) {
  if (!grant.growth || !timestamp(at) ||
      !(isAccountId(grant.roomLeaseId) || isAccountList(grant.accountIds) && grant.accountIds.includes(grant.accountId))) return false;
  let growth;
  try { growth = normalizeGrowth(grant.growth); }
  catch { return false; }
  if (at >= growth.expiresAt || at >= growth.plannedEndAt) return false;
  return field === 'budgetFen' && growth.allowBudget !== false ||
    field === 'rate' && growth.allowRate || field === 'bidFen' && growth.allowBid;
}

function validChange({edition, id, field, from, to}) {
  if (field === 'enabled') return typeof from === 'boolean' && typeof to === 'boolean';
  if (field === 'rate') return isRateGrant({edition, id, rateLimit: {from, to}});
  return (field === 'budgetFen' || field === 'bidFen') && isAmountFen(from) && isAmountFen(to);
}

export function normalizeGrowthApproval(input) {
  const bad = () => reject(400, '请核对放量建议编号、人工确认时间、广告对象、原值和目标值。');
  if (!hasFields(input, approvalFields, [])) bad();
  const {proposalId, createdAt, approvedAt, expiresAt, accountId, edition, id, from, to} = input;
  if (![proposalId, accountId, id].every(isAccountId) || !editions.includes(edition) ||
      ![createdAt, approvedAt, expiresAt].every(timestamp) || approvedAt < createdAt || approvedAt >= expiresAt ||
      expiresAt - createdAt > 120_000 || input.field === 'enabled' || !validChange(input) || to <= from) bad();
  return Object.freeze(pick(input, approvalFields));
}

function bind(growth, context, issuedAt) {
  if (!isRecord(context)) inactive();
  const {roomId, startedAt, awemeId, anchorId, accountIds, leaseId, at, policyVersion, settingsVersion, managedLimits} = context;
  const autonomous = growth.autonomous === true;
  const duration = (autonomous ? 12 : 2) * 3_600_000;
  if (![roomId, anchorId, leaseId].every(isAccountId) || !handle(awemeId) ||
      !isAccountList(accountIds) || !accountIds.length || ![at, startedAt, issuedAt].every(timestamp) ||
      startedAt > issuedAt || issuedAt > at || growth.expiresAt <= at || growth.expiresAt - issuedAt > duration ||
      autonomous && beijingDay(issuedAt) !== beijingDay(growth.expiresAt - 1) ||
      growth.plannedEndAt !== undefined && growth.plannedEndAt <= issuedAt ||
      growth.policyVersion !== policyVersion || growth.settingsVersion !== settingsVersion) inactive();
  let limits = null;
  if (managedLimits != null) {
    try { limits = checkedManagedLimits({actions, managedLimits}, isAmountFen); }
    catch { inactive(); }
  }
  if (autonomous && (growth.allowBudget !== false && !limits?.budgetFen || growth.allowBid && !limits?.bidFen)) inactive();
  return Object.freeze({...growth, roomId, startedAt, awemeId, anchorId, accountIds: Object.freeze(accountIds.toSorted()),
    leaseId, issuedAt, managedLimits: limits});
}

export function bindGrowth(input, context) {
  return bind(normalizeGrowth(input), context, context?.at);
}

function checkAmount(binding, target, before, field) {
  if (field === 'rate' && (!isAmountFen(before.parentBidFen) || !isAmountFen(before.bidFen))) denied();
  let change;
  try { change = managedChange(target, before); }
  catch { denied(); }
  const {managedLimits, maxIncreaseFen} = binding;
  const rule = managedLimits?.[change.field];
  if (!rule || !isAmountFen(change.to) || change.to <= change.from || change.to - change.from > maxIncreaseFen) denied();
  const policy = {actions, managedLimits, maxBudgetFen: rule.maxValueFen, maxBidFen: rule.maxValueFen};
  if (change.to > managedCeiling(policy, field, change.from)) denied();
}

export function checkGrowth(binding, context) {
  if (!hasFields(binding, bindingFields, optional)) inactive();
  const current = bind(normalizeGrowth(terms(binding)), context, binding.issuedAt);
  if (!isDeepStrictEqual(binding, current)) inactive();
  const {target, before, approval, usedBudgetIncreases, at} = context;
  if (current.autonomous === true && (approval != null || current.mode === 'shadow' && target !== undefined)) denied();
  if (target === undefined) return current;
  if (!isRecord(target) || !isRecord(before)) denied();
  const {roomId, accountId, edition, id} = target;
  const field = actions.find(key => Object.hasOwn(target, key));
  if (!field || !hasFields(target, ['roomId', 'accountId', 'edition', 'id', field], []) ||
      roomId !== current.roomId || !current.accountIds.includes(accountId) || !editions.includes(edition) ||
      !isAccountId(id) || !Object.hasOwn(before, field)) denied();
  const change = {accountId, edition, id, field, from: before[field], to: target[field]};
  if (!validChange(change) || field === 'enabled' && change.to || current.autonomous === true && field === 'rate') denied();
  const increasing = change.to > change.from;
  const manualPrice = current.mode === 'continuous' && (field === 'bidFen' || field === 'rate');
  if (approval != null && (!increasing || current.mode !== 'manual' && !manualPrice)) denied();
  if (!increasing) return current;
  if (current.mode === 'shadow' || current.trial === 'aa' ||
      current.plannedEndAt !== undefined && at >= current.plannedEndAt || field === 'bidFen' && !current.allowBid ||
      field === 'budgetFen' && current.allowBudget === false || field === 'rate' && !current.allowRate) denied();
  if (current.mode === 'first' && (field !== 'budgetFen' || edition === 'task' ||
      before.budgetMode !== 'BUDGET_MODE_DAY' || usedBudgetIncreases !== 0)) denied();
  checkAmount(current, target, before, field);
  if (current.mode === 'manual' || approval != null) {
    if (!approval) denied();
    const confirmed = normalizeGrowthApproval(approval);
    if (confirmed.createdAt < current.issuedAt || confirmed.approvedAt > at ||
        confirmed.expiresAt > current.expiresAt || at >= confirmed.expiresAt ||
        Object.entries(change).some(([key, value]) => confirmed[key] !== value)) {
      reject(409, '人工确认已过期或与本次放量建议不一致。');
    }
  }
  return current;
}
