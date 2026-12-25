import {isDeepStrictEqual} from 'node:util';
import {handle} from './ocean-data.mjs';
import {hasFields, isAccountId, isRecord} from './server-config.mjs';
import {isAmountFen, isRateGrant, isTaskRate, matches, readEvidence, writeInput} from './operations-evidence.mjs';
import {readControlDetail} from './ocean-detail.mjs';

const objectLayers = new Map([['standard', 'project'], ['marketing', 'promotion'], ['task', 'task']]);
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

function switchLayers(command, before) {
  const {edition, enabled} = command;
  requireEvidence(hasFields(before, switchFields, []) && typeof enabled === 'boolean');
  const parent = edition === 'marketing' && enabled && !before.parentEnabled;
  if (enabled && edition === 'task') requireEvidence(before.parentEnabled);
  if (parent || enabled && edition === 'standard') requireEvidence(!before.related.some(([, on]) => on));
  const layers = before.enabled === enabled ? [] : [objectLayers.get(edition)];
  if (parent) layers.push('project');
  return layers;
}

function validateAdjustment(command, before, field, source) {
  const {edition, id} = command;
  const from = before[field], to = command[field];
  requireEvidence(from !== to);
  if (source === 'managed') requireEvidence(before.enabled && before.parentEnabled !== false);
  if (field === 'rate') {
    requireEvidence(edition === 'task' && hasFields(before, [...switchFields, ...rateFields], []) &&
      isTaskRate(from) && isTaskRate(to) && isAmountFen(before.parentBidFen) &&
      isAmountFen(before.bidFen));
    if (source === 'managed') requireEvidence(isRateGrant({edition, id, rateLimit: {from, to}}));
    const original = before.parentBidFen * (100 + from);
    const product = before.parentBidFen * (100 + to);
    requireEvidence(Number.isSafeInteger(original) && before.bidFen === Math.round(original / 100) &&
      Number.isSafeInteger(product) && product % 100 === 0);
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
      (before.budgetMode === 'BUDGET_MODE_INFINITE' ? before.budgetFen === null :
        before.budgetMode === 'BUDGET_MODE_SET' && isAmountFen(before.budgetFen) && to <= before.budgetFen));
    return;
  }
  const ceiling = before.parentBudgetMode === 'BUDGET_MODE_INFINITE' && before.parentBudgetFen === null
    ? 99_999_900 : before.parentBudgetFen;
  requireEvidence(before.budgetMode === 'BUDGET_MODE_SET' && isAmountFen(before.bidFen) &&
    to >= Math.max(10_000, before.bidFen) && isAmountFen(ceiling) && to <= ceiling);
}

export function validateEvidence({command, step, evidence}) {
  requireEvidence(isRecord(command) && [1, 2].includes(step) &&
    hasFields(evidence, ['awemeId', 'before', 'layers', 'source', 'confirmParentId'], []));
  const {awemeId, before, layers, source, confirmParentId} = evidence;
  const {accountId, id, projectId, edition, layer} = command;
  requireEvidence(['manual', 'managed'].includes(source) && handle(awemeId) && objectLayers.has(edition) &&
    [accountId, id, projectId].every(value => isAccountId(value) && BigInt(value) <= 9223372036854775807n) &&
    (edition === 'standard') === (id === projectId));
  validateSwitches(command, before);
  const fields = ['enabled', 'rate', 'budgetFen', 'bidFen'].filter(key => Object.hasOwn(command, key));
  requireEvidence(fields.length === 1);
  const [field] = fields;
  const expected = field === 'enabled' ? switchLayers(command, before) : [objectLayers.get(edition)];
  if (field !== 'enabled') validateAdjustment(command, before, field, source);
  const parent = edition === 'marketing' && expected.includes('project');
  requireEvidence(isDeepStrictEqual(layers, expected) && step <= expected.length && layer === expected[step - 1] &&
    (!parent || source === 'manual') && confirmParentId === (parent ? projectId : null));
  const target = {accountId, edition, id, [field]: command[field]};
  const identity = {...target, company: 'orgalpha', projectId, awemeId};
  const plan = {identity, target, before, layers, source};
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
  if (!matches(plan, step - 1, observed)) {
    throw Object.assign(new Error('独立回读与本次调控的写前状态不符'), {status: 409});
  }
}
