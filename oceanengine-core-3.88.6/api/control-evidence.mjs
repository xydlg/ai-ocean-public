import {equivalentBid, linkedBidAllowed, taskBidAllowed} from './managed-limits.mjs';
import {isDeepStrictEqual} from 'node:util';
import {checkGuardBudget, ControlStateConflict, validGuardEvidence} from './control-project.mjs';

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

function validateSwitches(runtime, command, before) {
  const {id, projectId, edition} = command;
  requireEvidence(before?.projectId === projectId && typeof before.enabled === 'boolean' &&
    (edition === 'standard' ? before.parentEnabled === null : typeof before.parentEnabled === 'boolean') &&
    Array.isArray(before.related));
  const seen = new Set([id, projectId]);
  for (const entry of before.related) {
    requireEvidence(Array.isArray(entry) && entry.length === 2 && runtime.isAccountId(entry[0]) &&
      !seen.has(entry[0]) && typeof entry[1] === 'boolean');
    seen.add(entry[0]);
  }
}

function switchLayers(runtime, command, before, confirmed) {
  const {edition, enabled} = command;
  requireEvidence(runtime.hasFields(before, confirmed ? [...switchFields, 'activation'] : switchFields, []) &&
    typeof enabled === 'boolean');
  if (confirmed) {
    const value = before.activation;
    requireEvidence(runtime.hasFields(value, activationFields, []) && runtime.isAmountFen(value.budgetFen) &&
      runtime.isAmountFen(value.bidFen) && (edition === 'task' ?
        value.budgetMode === 'BUDGET_MODE_SET' && runtime.isAmountFen(value.parentBudgetFen) &&
        runtime.isAmountFen(value.parentBidFen) && ['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(value.parentBudgetMode) &&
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

function validateAdjustment(runtime, command, before, field, source, legacy) {
  const {edition, id} = command;
  const from = before[field], to = command[field];
  requireEvidence(from !== to);
  if (source === 'managed') requireEvidence(before.enabled && before.parentEnabled !== false);
  if (field === 'rate') {
    requireEvidence(edition === 'task' && runtime.hasFields(before, [...switchFields, ...rateFields,
      ...(legacy ? [] : ['parentBudgetMode', 'parentBidField'])], []) &&
      runtime.isTaskRate(from) && runtime.isTaskRate(to) && runtime.isAmountFen(before.parentBidFen) &&
      runtime.isAmountFen(before.bidFen));
    if (source === 'managed') requireEvidence(runtime.isRateGrant({edition, id, rateLimit: {from, to}}));
    const bid = equivalentBid(before.parentBidFen, to, false);
    requireEvidence(bid && before.bidFen === equivalentBid(before.parentBidFen, from, true) &&
      (legacy || (before.parentBidField === 'cpa_bid' || before.parentBidField === null) && taskBidAllowed(before, bid)));
    return;
  }
  const extra = edition === 'task' ? taskFields : edition === 'marketing' ? ['parentDeliveryType'] : [];
  requireEvidence(runtime.hasFields(before, [...switchFields, ...moneyFields, ...extra], []) &&
    runtime.isAmountFen(from) && runtime.isAmountFen(to) && before.parentDeliveryType !== 'DURATION');
  if (edition !== 'task') {
    requireEvidence(field === 'budgetFen' ? ['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(before.budgetMode)
      : ['bid', 'cpa_bid'].includes(before.bidField));
    return;
  }
  if (field === 'bidFen') {
    requireEvidence(before.settingType === 'ABSOLUTE' && before.bidField === 'cpa_bid' && before.rate === null &&
      (legacy || taskBidAllowed(before, to)) &&
      (before.budgetMode === 'BUDGET_MODE_INFINITE' ? before.budgetFen === null :
        before.budgetMode === 'BUDGET_MODE_SET' && runtime.isAmountFen(before.budgetFen) && to <= before.budgetFen));
    return;
  }
  const ceiling = before.parentBudgetMode === 'BUDGET_MODE_INFINITE' && before.parentBudgetFen === null
    ? 99_999_900 : before.parentBudgetFen;
  requireEvidence(before.budgetMode === 'BUDGET_MODE_SET' && runtime.isAmountFen(before.bidFen) &&
    to >= Math.max(10_000, before.bidFen) && runtime.isAmountFen(ceiling) && to <= ceiling);
}

export function validateEvidence({runtime, command, step, evidence, review}) {
  requireEvidence(runtime.isRecord(command) && [1, 2].includes(step) &&
    runtime.hasFields(evidence, ['awemeId', 'before', 'layers', 'source', 'confirmParentId'], ['roomId', 'managedLimits', 'guard']));
  const {awemeId, before, layers, source, confirmParentId} = evidence;
  const {accountId, id, projectId, edition, layer} = command;
  requireEvidence(['manual', 'managed', 'trial', 'safety'].includes(source) && validGuardEvidence({command, evidence, step}) &&
    runtime.handle(awemeId) && objectLayers.has(edition) &&
    [accountId, id, projectId].every(value => runtime.isAccountId(value) && BigInt(value) <= 9223372036854775807n) &&
    (edition === 'standard') === (id === projectId));
  validateSwitches(runtime, command, before);
  const fields = ['enabled', 'rate', 'budgetFen', 'bidFen'].filter(key => Object.hasOwn(command, key));
  requireEvidence(fields.length === 1);
  const [field] = fields;
  if (Object.hasOwn(evidence, 'roomId')) {
    requireEvidence(['manual', 'managed'].includes(source) && field !== 'enabled' && runtime.isAccountId(evidence.roomId));
  }
  const legacy = review === true && (field === 'rate' && !Object.hasOwn(before, 'parentBudgetMode') ||
    field === 'enabled' && !Object.hasOwn(before, 'activation'));
  const confirmed = command.enabled === true && source !== 'trial' && !legacy;
  const expected = field === 'enabled' ? switchLayers(runtime, command, before, confirmed) : [objectLayers.get(edition)];
  if (field !== 'enabled') validateAdjustment(runtime, command, before, field, source, legacy);
  const parent = edition === 'marketing' && expected.includes('project');
  requireEvidence(isDeepStrictEqual(layers, expected) && step <= expected.length && layer === expected[step - 1] &&
    (!parent || source === 'manual') && confirmParentId === (parent ? projectId : null));
  const target = {accountId, edition, id, [field]: command[field]};
  const identity = {...target, company: 'orgbravo', projectId, awemeId};
  if (confirmed) identity.confirmAmounts = true;
  if (legacy && field === 'rate') identity.legacyAmount = true;
  const plan = {identity, target, before, layers, source, ...(evidence.guard && {guard: evidence.guard})};
  const {signal, ...expectedCommand} = runtime.writeInput(plan, layer, undefined);
  requireEvidence(isDeepStrictEqual(expectedCommand, command));
  return plan;
}

export async function verifyControl({runtime, get, command, step, evidence, signal}) {
  const plan = validateEvidence({runtime, command, step, evidence});
  signal.throwIfAborted();
  const controller = new AbortController();
  const limit = AbortSignal.any([signal, controller.signal]);
  const read = (path, params) => get(path, params, limit);
  const detail = await runtime.readControlDetail(read, plan.identity, () => controller.abort());
  signal.throwIfAborted();
  const observed = runtime.readEvidence(detail, plan.identity);
  checkGuardBudget(plan, detail);
  if (!runtime.matches(plan, step - 1, observed) || !linkedBidAllowed(detail, plan.identity, observed)) {
    throw new ControlStateConflict(plan, observed);
  }
  return observed;
}
