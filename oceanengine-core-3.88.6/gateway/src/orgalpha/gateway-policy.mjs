import {equivalentBid, taskBidAllowed} from '../../../core/api/managed-limits.mjs';
import {validProjectAccount} from '../../../core/api/control-project.mjs';
import {isAmountFen, isTaskRate} from './operations-evidence.mjs';
import {checkOceanReadQuotas, hasFields, isAccountId, isCollectionAccountList, isRecord} from './server-config.mjs';

const permissions = ['controlAccountIds', 'actions', 'maxBudgetFen', 'maxBidFen'];
const actions = new Set(['enable', 'disable', 'rate', 'budgetFen', 'bidFen']);
const empty = Object.freeze([]);
export const readOnly = Object.freeze({controlAccountIds: empty, actions: empty, maxBudgetFen: 0, maxBidFen: 0});

export function controlPolicy(input) {
  if (!hasFields(input, ['collectionAccountIds'], ['oceanReadQuotas', ...permissions]) ||
      !isCollectionAccountList(input.collectionAccountIds) || !input.collectionAccountIds.length) {
    throw new TypeError('企业甲采集授权范围无效');
  }
  const policy = {collectionAccountIds: Object.freeze([...input.collectionAccountIds]),
    oceanReadQuotas: checkOceanReadQuotas(input.oceanReadQuotas)};
  const {controlAccountIds: ids, actions: allowed, maxBudgetFen, maxBidFen} = input;
  if (ids !== undefined && (!isCollectionAccountList(ids) || ids.some(id =>
        !policy.collectionAccountIds.includes(id) || BigInt(id) > 9223372036854775807n)) ||
      allowed !== undefined && (!Array.isArray(allowed) || !Array.from(allowed).every(action => actions.has(action)) ||
        new Set(allowed).size !== allowed.length) ||
      [maxBudgetFen, maxBidFen].some(value => value !== undefined && value !== 0 && !isAmountFen(value))) {
    throw new TypeError('企业甲调控权限无效');
  }
  if (permissions.some(field => input[field] === undefined)) return Object.freeze({...policy, ...readOnly});
  if (Boolean(ids.length) !== Boolean(allowed.length) ||
      allowed.includes('budgetFen') !== (maxBudgetFen > 0) || allowed.includes('bidFen') !== (maxBidFen > 0)) {
    throw new TypeError('企业甲调控权限与金额上限不匹配');
  }
  return Object.freeze({...policy, controlAccountIds: Object.freeze([...ids]), actions: Object.freeze([...allowed]),
    maxBudgetFen, maxBidFen});
}

export function canControl(policy, accountId, target, before) {
  if (!(policy.policyVersion ? validProjectAccount(accountId) : policy.controlAccountIds.includes(accountId))) return false;
  if (target === undefined) return true;
  if (!isRecord(target) || Object.hasOwn(target, 'accountId') && target.accountId !== accountId ||
      Object.hasOwn(target, 'company') && target.company !== 'orgalpha') return false;
  const selected = ['enabled', 'rate', 'budgetFen', 'bidFen'].filter(field => Object.hasOwn(target, field));
  if (selected.length !== 1) return false;
  const [field] = selected;
  const value = target[field];
  if (field === 'enabled') return typeof value === 'boolean' && policy.actions.includes(value ? 'enable' : 'disable');
  if (!policy.actions.includes(field)) return false;
  if (field === 'rate') {
    if (!isTaskRate(value) || target.edition !== 'task' || !before) return false;
    const bid = equivalentBid(before.parentBidFen, value, false);
    return taskBidAllowed(before, bid) && bid <= (policy.maxBidFen || before.bidFen);
  }
  return isAmountFen(value) && value <= (field === 'budgetFen' ? policy.maxBudgetFen : policy.maxBidFen);
}

export function validReceipt(receipt) {
  return hasFields(receipt, ['requestId', 'step', 'evidence'], []) &&
    isAccountId(receipt.requestId) && [1, 2].includes(receipt.step) && isRecord(receipt.evidence);
}
