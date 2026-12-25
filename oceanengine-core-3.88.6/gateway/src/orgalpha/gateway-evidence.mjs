import {equivalentBid, linkedBidAllowed, taskBidAllowed} from '../../../core/api/managed-limits.mjs';
import {isDeepStrictEqual} from 'node:util';
import {checkGuardBudget, ControlStateConflict, validGuardEvidence} from '../../../core/api/control-project.mjs';
import {handle} from './ocean-data.mjs';
import {hasFields, isAccountId, isRecord} from './server-config.mjs';
import {isAmountFen, isRateGrant, isTaskRate, matches, readEvidence, writeInput} from './operations-evidence.mjs';
import {readControlDetail} from './ocean-detail.mjs';

const objectLayers = new Map([['standard', 'project'], ['marketing', 'promotion'], ['task', 'task']]);
const activationFields = ['budgetMode', 'budgetFen', 'bidField', 'bidFen', 'pricing', 'settingType', 'rate',
  'cpaBidRate', 'deepBidRate', 'cpaRateOnly', 'parentDeliveryType', 'parentBudgetMode', 'parentBudgetFen',
  'parentBidField', 'parentBidFen'];
const switchFields = ['projectId', 'enabled', 'parentEnabled', 'related'];
const moneyFields = ['bidFen', 'budgetFen', 'budgetMode', 'bidField'];
const taskFields = ['settingType', 'rate', 'parentBudgetFen', 'parentBudgetMode', 'parentBidFen', 'parentBidField'];
const rateFields = ['rate', 'bidFen', 'parentBidFen', 'budgetFen', 'budgetMode', 'parentBudgetFen'];

function requireEvidence(condition) {
  if (!condition) throw Object.assign(new Error('调控对象、授权或写前证据无效'), {status: 400});
}

function validateSwitches(command, before) {
  const {id, projectId, edition} = command;
  requireEvidence(before?.projectId === projectId && typeof before.enabled === 'boolean' &&
    (edition === 'standard' ? before.parentEnabled === null : typeof before.parentEnabled === 'boolean') &&
    Array.isArray(before.related));
  const seen = new Set([id, projectId]);
  for (const entry of before.related) {
    requireEvidence(Array.isArray(entry) && entry.length === 2 && isAccountId(entry[0]) &&
      !seen.has(entry[0]) && typeof entry[1] === 'boolean');
    seen.add(entry[0]);
  }
}

function switchLayers(command, before, confirmed) {
  const {edition, enabled} = command;
  requireEvidence(hasFields(before, confirmed ? [...switchFields, 'activation'] : switchFields, []) &&
    typeof enabled === 'boolean');
  if (confirmed) {
    const value = before.activation;
    requireEvidence(hasFields(value, activationFields, []) && isAmountFen(value.budgetFen) &&
      isAmountFen(value.bidFen) && (edition === 'task' ?
        value.budgetMode === 'BUDGET_MODE_SET' && isAmountFen(value.parentBudgetFen) &&
        isAmountFen(value.parentBidFen) && ['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(value.parentBudgetMode) &&
        value.bidFen <= Math.min(value.budgetFen, value.parentBudgetFen) :
        ['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(value.budgetMode)));
  }
  const parent = edition === 'marketing' && enabled && !before.parentEnabled;
  if (enabled && edition === 'task') requireEvidence(before.parentEnabled);
  if (parent || enabled && edition === 'standard') requireEvidence(!before.related.some(([, on]) => on));
  const layers = before.enabled === enabled ? [] : [objectLayers.get(edition)];
  if (parent) layers.push('project');
  return layers;
}

function validateAdjustment(command, before, field, source, legacy) {
  const {edition, id} = command;
  const from = before[field], to = command[field];
  requireEvidence(from !== to);
  if (source === 'managed') requireEvidence(before.enabled && before.parentEnabled !== false);
  if (field === 'rate') {
    requireEvidence(edition === 'task' && hasFields(before, [...switchFields, ...rateFields,
      ...(legacy ? [] : ['parentBudgetMode', 'parentBidField'])], []) &&
      isTaskRate(from) && isTaskRate(to) && isAmountFen(before.parentBidFen) &&
      isAmountFen(before.bidFen));
    if (source === 'managed') requireEvidence(isRateGrant({edition, id, rateLimit: {from, to}}));
    const bid = equivalentBid(before.parentBidFen, to, false);
    requireEvidence(bid && before.bidFen === equivalentBid(before.parentBidFen, from, true) &&
      (legacy || (before.parentBidField === 'cpa_bid' || before.parentBidField === null) && taskBidAllowed(before, bid)));
    return;
  }
  const extra = edition === 'task' ? taskFields : edition === 'marketing' ? ['parentDeliveryType'] : [];
  requireEvidence(hasFields(before, [...switchFields, ...moneyFields, ...extra], []) &&
    isAmountFen(from) && isAmountFen(to) && before.parentDeliveryType !== 'DURATION');
  if (edition !== 'task') {
    requireEvidence(field === 'budgetFen' ? ['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(before.budgetMode)
      : ['bid', 'cpa_bid'].includes(before.bidField));
    return;
  }
  if (field === 'bidFen') {
    requireEvidence(before.settingType === 'ABSOLUTE' && before.bidField === 'cpa_bid' && before.rate === null &&
      (legacy || taskBidAllowed(before, to)) &&
      (before.budgetMode === 'BUDGET_MODE_INFINITE' ? before.budgetFen === null :
        before.budgetMode === 'BUDGET_MODE_SET' && isAmountFen(before.budgetFen) && to <= before.budgetFen));
    return;
  }
  const ceiling = before.parentBudgetMode === 'BUDGET_MODE_INFINITE' && before.parentBudgetFen === null
    ? 99_999_900 : before.parentBudgetFen;
  requireEvidence(before.budgetMode === 'BUDGET_MODE_SET' && isAmountFen(before.bidFen) &&
    to >= Math.max(10_000, before.bidFen) && isAmountFen(ceiling) && to <= ceiling);
}

export function validateEvidence({command, step, evidence, review}) {
  requireEvidence(isRecord(command) && [1, 2].includes(step) &&
    hasFields(evidence, ['awemeId', 'before', 'layers', 'source', 'confirmParentId'], ['roomId', 'managedLimits', 'guard']));
  const {awemeId, before, layers, source, confirmParentId} = evidence;
  const {accountId, id, projectId, edition, layer} = command;
  requireEvidence(['manual', 'managed', 'trial', 'safety'].includes(source) && validGuardEvidence({command, evidence, step}) &&
    handle(awemeId) && objectLayers.has(edition) &&
    [accountId, id, projectId].every(value => isAccountId(value) && BigInt(value) <= 9223372036854775807n) &&
    (edition === 'standard') === (id === projectId));
  validateSwitches(command, before);
  const fields = ['enabled', 'rate', 'budgetFen', 'bidFen'].filter(key => Object.hasOwn(command, key));
  requireEvidence(fields.length === 1);
  const [field] = fields;
  if (Object.hasOwn(evidence, 'roomId')) {
    requireEvidence(['manual', 'managed'].includes(source) && field !== 'enabled' && isAccountId(evidence.roomId));
  }
  const legacy = review === true && (field === 'rate' && !Object.hasOwn(before, 'parentBudgetMode') ||
    field === 'enabled' && !Object.hasOwn(before, 'activation'));
  const confirmed = command.enabled === true && source !== 'trial' && !legacy;
  const expected = field === 'enabled' ? switchLayers(command, before, confirmed) : [objectLayers.get(edition)];
  if (field !== 'enabled') validateAdjustment(command, before, field, source, legacy);
  const parent = edition === 'marketing' && expected.includes('project');
  requireEvidence(isDeepStrictEqual(layers, expected) && step <= expected.length && layer === expected[step - 1] &&
    (!parent || source === 'manual') && confirmParentId === (parent ? projectId : null));
  const target = {accountId, edition, id, [field]: command[field]};
  const identity = {...target, company: 'orgalpha', projectId, awemeId};
  if (confirmed) identity.confirmAmounts = true;
  if (legacy && field === 'rate') identity.legacyAmount = true;
  const plan = {identity, target, before, layers, source, ...(evidence.guard && {guard: evidence.guard})};
  const {signal, ...expectedCommand} = writeInput(plan, layer, undefined);
  requireEvidence(isDeepStrictEqual(expectedCommand, command));
  return plan;
}

export async function verifyControl(get, plan, step, signal) {
  signal.throwIfAborted();
  const controller = new AbortController();
  const limit = AbortSignal.any([signal, controller.signal]);
  const read = (path, params) => get(path, params, limit);
  const detail = await readControlDetail(read, plan.identity, () => controller.abort());
  signal.throwIfAborted();
  const observed = readEvidence(detail, plan.identity);
  checkGuardBudget(plan, detail);
  if (!matches(plan, step - 1, observed) || !linkedBidAllowed(detail, plan.identity, observed)) {
    throw new ControlStateConflict(plan, observed);
  }
  return observed;
}
