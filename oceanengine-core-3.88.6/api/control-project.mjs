import {closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {isDeepStrictEqual} from 'node:util';
import {dirname, sep} from 'node:path';
import {createHash} from 'node:crypto';
import {approvedLimits, checkedAccountLimits, checkedManagedLimits, checkedManualAccountLimits, checkedManualLimits,
  managedAllowed, managedChange} from './managed-limits.mjs';

const maxBytes = 512 * 1024;
const fields = ['tenant', 'policyVersion', 'collectionPaused', 'actions', 'maxBudgetFen', 'maxBidFen'];
const legacyLists = ['collectionAccountIds', 'controlAccountIds'];
const extensions = ['managedLimits', 'accountLimits', 'manualLimits', 'manualAccountLimits', 'fundAccountMode',
  'stopLossAccountIds', 'coldTrial'];
const actions = new Set(['enable', 'disable', 'rate', 'budgetFen', 'bidFen']);
const guardFields = ['grantId', 'roomId', 'createdAt', 'expiresAt', 'budgetFen', 'limitFen'];
const switchFields = ['accountId', 'edition', 'id', 'projectId', 'layer', 'enabled'];
const guardId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const guardLayers = new Map([['standard', 'project'], ['marketing', 'promotion'], ['task', 'task']]);
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  keys.length === Object.keys(value).length && keys.every(key => Object.hasOwn(value, key));
const amount = value => Number.isSafeInteger(value) && value > 0 && value < 2 ** 46 * 100;
const beijingDay = at => Math.floor((at + 28_800_000) / 86_400_000);
const finiteBudget = row => ['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(row?.budgetMode) && amount(row.budgetFen);
export const validProjectAccount = id => typeof id === 'string' && /^[1-9]\d{0,18}$/u.test(id) &&
  BigInt(id) <= 9223372036854775807n;

export function directoryAccounts(policy, path, params) {
  const keys = params && typeof params === 'object' && !Array.isArray(params) && Object.keys(params);
  if (path === 'directory' && keys && !keys.length && policy.collectionAccountIds) {
    return policy.policyVersion ? policy.collectionAccountIds : [];
  }
  if (!policy.policyVersion) return;
  const ids = params?.accountIds;
  if (keys?.length !== 1 || keys[0] !== 'accountIds' || !Array.isArray(ids) || ids.length > 4096 ||
      !Array.from(ids).every(validProjectAccount) || new Set(ids).size !== ids.length) {
    throw Object.assign(new Error('企业核验户号无效'), {status: 400, kind: 'authorization'});
  }
  return ids;
}

function requirePolicy(ok) {
  if (!ok) throw Object.assign(new Error('项目授权配置或版本无效'), {status: 503, kind: 'unavailable'});
}

function checkedGuardPolicy(input, isAmountFen) {
  const {actions, controlAccountIds, maxBudgetFen, stopLossAccountIds, coldTrial} = input;
  const subset = (ids, parent) => Array.isArray(ids) && ids.length <= parent.length &&
    ids.length === new Set(ids).size && new Set(ids).isSubsetOf(new Set(parent));
  requirePolicy(subset(stopLossAccountIds, controlAccountIds) &&
    (!stopLossAccountIds.length || actions.includes('disable')));
  const result = {stopLossAccountIds: Object.freeze([...stopLossAccountIds])};
  if (!Object.hasOwn(input, 'coldTrial')) return result;
  requirePolicy(exact(coldTrial, ['accountIds', 'maxBudgetFen', 'maxDurationMinutes']) &&
    actions.includes('enable') && subset(coldTrial.accountIds, stopLossAccountIds) && coldTrial.accountIds.length &&
    isAmountFen(coldTrial.maxBudgetFen) && (!maxBudgetFen || coldTrial.maxBudgetFen <= maxBudgetFen) &&
    Number.isInteger(coldTrial.maxDurationMinutes) && coldTrial.maxDurationMinutes >= 2 && coldTrial.maxDurationMinutes <= 120);
  result.coldTrial = Object.freeze({...coldTrial, accountIds: Object.freeze([...coldTrial.accountIds])});
  return result;
}

export function verifiedProjectPolicy(tenant, isAmountFen, input, candidate = false) {
  const withLists = legacyLists.every(key => Array.isArray(input?.[key]));
  requirePolicy(['orgalpha', 'orgbravo'].includes(tenant) && input?.tenant === tenant &&
    Object.keys(input).length === fields.length + (withLists ? 2 : 0) + extensions.filter(k => Object.hasOwn(input, k)).length &&
    fields.every(field => Object.hasOwn(input, field)) &&
    typeof input.policyVersion === 'string' && /^[a-f0-9]{64}$/u.test(input.policyVersion) &&
    typeof input.collectionPaused === 'boolean' && Array.isArray(input.actions) &&
    Array.from(input.actions).every(action => actions.has(action)) && new Set(input.actions).size === input.actions.length &&
    ['budgetFen', 'bidFen'].every((key, i) => {
      const limit = i ? input.maxBidFen : input.maxBudgetFen;
      return input.actions.includes(key) ? isAmountFen(limit) : limit === 0;
    }));
  const {policyVersion, collectionPaused, maxBudgetFen, maxBidFen} = input;
  const policy = {policyVersion, collectionPaused, actions: Object.freeze([...input.actions]), maxBudgetFen, maxBidFen};
  try {
    if (Object.hasOwn(input, 'managedLimits')) policy.managedLimits = checkedManagedLimits(input, isAmountFen);
    if (Object.hasOwn(input, 'manualLimits')) policy.manualLimits = checkedManualLimits(input, isAmountFen);
  } catch { requirePolicy(false); }
  if (Object.hasOwn(input, 'fundAccountMode')) {
    requirePolicy(input.fundAccountMode === 'listed' && policy.manualLimits);
    policy.fundAccountMode = input.fundAccountMode;
  }
  const guarded = Object.hasOwn(input, 'stopLossAccountIds') || Object.hasOwn(input, 'coldTrial');
  const scoped = Object.hasOwn(input, 'accountLimits') || Object.hasOwn(input, 'manualAccountLimits');
  if ((candidate || policy.fundAccountMode) && withLists || guarded || scoped) {
    const {collectionAccountIds, controlAccountIds} = input;
    requirePolicy(withLists && legacyLists.every(key => input[key].length <= 4096 &&
      new Set(input[key]).size === input[key].length) && collectionAccountIds.every(id =>
      typeof id === 'string' && /^[1-9]\d{0,19}$/u.test(id)) && controlAccountIds.every(id =>
      validProjectAccount(id) && collectionAccountIds.includes(id)));
    try {
      if (Object.hasOwn(input, 'accountLimits')) policy.accountLimits = checkedAccountLimits(input, isAmountFen);
      if (Object.hasOwn(input, 'manualAccountLimits')) policy.manualAccountLimits = checkedManualAccountLimits(input, isAmountFen);
    } catch { requirePolicy(false); }
    if (guarded) {
      requirePolicy(collectionAccountIds.length && collectionAccountIds.every(validProjectAccount) &&
        Boolean(controlAccountIds.length) === Boolean(policy.actions.length));
      Object.assign(policy, checkedGuardPolicy(input, isAmountFen));
    }
    if (candidate) {
      policy.collectionAccountIds = Object.freeze([...collectionAccountIds]);
      policy.controlAccountIds = Object.freeze([...controlAccountIds]);
    }
  }
  return Object.freeze(policy);
}

export function validGuardEvidence({command, evidence, step}) {
  const {guard, source, before} = evidence;
  const trial = source === 'trial';
  if (!trial && source !== 'safety') return !Object.hasOwn(evidence, 'guard');
  const fields = Object.hasOwn(command, 'evidenceHash') ? [...switchFields, 'evidenceHash'] : switchFields;
  if (!exact(command, fields) || ![command.accountId, command.id, command.projectId].every(validProjectAccount) ||
      (command.edition === 'standard') !== (command.id === command.projectId) || !Array.isArray(before?.related) ||
      trial && command.edition === 'standard' && !before.related.every(item => Array.isArray(item) && item[1] === false)) return false;
  if (!exact(guard, guardFields) || !amount(guard.budgetFen) || !amount(guard.limitFen) ||
      typeof guard.roomId !== 'string' || !/^[1-9]\d{0,31}$/u.test(guard.roomId) ||
      typeof guard.grantId !== 'string' || !guardId.test(guard.grantId) ||
      !Number.isSafeInteger(guard.createdAt) || guard.createdAt <= 0 ||
      !Number.isSafeInteger(guard.expiresAt) || guard.expiresAt > 8_640_000_000_000_000) return false;
  const duration = guard.expiresAt - guard.createdAt;
  return step === 1 && command.enabled === trial && before?.enabled === !trial &&
    guardLayers.has(command.edition) && guardLayers.get(command.edition) === command.layer &&
    evidence.confirmParentId === null && Array.isArray(evidence.layers) && evidence.layers.length === 1 &&
    evidence.layers[0] === command.layer && before.projectId === command.projectId &&
    before.parentEnabled === (command.edition === 'standard' ? null : true) &&
    !Object.hasOwn(evidence, 'managedLimits') && !Object.hasOwn(evidence, 'roomId') &&
    duration > 0 && duration <= 120 * 60_000 && (!trial || guard.budgetFen <= guard.limitFen &&
      duration >= 2 * 60_000 && duration % 60_000 === 0 && beijingDay(guard.createdAt) === beijingDay(guard.expiresAt));
}

export class ControlStateConflict extends Error {
  status = 409;
  constructor({source, before}, observed) {
    super('独立回读与本次调控的写前状态不符');
    if (source !== 'manual' || !before.activation || !observed.activation) return;
    const {activation, projectId} = observed;
    const relatedChanged = !isDeepStrictEqual(before.related, observed.related);
    if (relatedChanged || before.projectId !== projectId || !isDeepStrictEqual(before.activation, activation)) {
      this.change = {activation, projectId, relatedChanged, observedAt: Date.now()};
    }
  }
}

export function checkGuardBudget({identity, guard}, detail) {
  if (!guard) return;
  const {edition, id, projectId} = identity;
  const task = edition === 'task';
  const target = detail[task ? 'tasks' : edition].find(row => row.id === id);
  const parent = task && detail.standard.find(row => row.id === projectId);
  if (target?.budgetFen !== guard.budgetFen || edition === 'marketing' && target.parentEnabled !== true || (task ?
      target.budgetMode !== 'BUDGET_MODE_SET' || !finiteBudget(parent) || !parent.enabled : !finiteBudget(target))) {
    throw Object.assign(new Error('独立启停的预算或所属项目已变化'), {status: 409, kind: 'uncertain'});
  }
}

export function checkGuardAuthorization(policy, input, at) {
  const {command, evidence, deadlineAt, policyVersion} = input;
  const {guard, source} = evidence;
  if (source !== 'trial' && source !== 'safety' && !Object.hasOwn(evidence, 'guard')) return;
  const trial = policy?.coldTrial;
  if (!validGuardEvidence(input) || !policy?.policyVersion || policyVersion !== policy.policyVersion ||
      policy.collectionPaused || !policy.actions.includes('disable') || !policy.stopLossAccountIds?.includes(command.accountId) ||
      !Number.isSafeInteger(deadlineAt) || at < guard.createdAt || at >= deadlineAt || deadlineAt > guard.expiresAt ||
      source === 'trial' && (!trial?.accountIds.includes(command.accountId) || !policy.actions.includes('enable') ||
        guard.limitFen > trial.maxBudgetFen || guard.expiresAt - guard.createdAt > trial.maxDurationMinutes * 60_000 ||
        deadlineAt > guard.expiresAt - 75_000)) {
    throw Object.assign(new Error('操作超出独立启停授权范围或期限'), {status: 403, kind: 'authorization'});
  }
}

function approvedIncrease(policy, evidence) {
  if (!policy.policyVersion || typeof evidence.roomId !== 'string' || !/^[1-9]\d{0,31}$/u.test(evidence.roomId)) return false;
  if (!policy.manualLimits) return true;
  if (!Object.hasOwn(evidence, 'managedLimits')) return false;
  return evidence.source === 'managed' || isDeepStrictEqual(evidence.managedLimits, policy.manualLimits);
}

export function checkManagedCommand(policy, {command, evidence, policyVersion}, remaining) {
  if (['trial', 'safety'].includes(evidence.source)) return false;
  if (!['managed', 'manual'].includes(evidence.source) || policy?.policyVersion && policy.policyVersion !== policyVersion) {
    throw Object.assign(new Error('调控来源或策略版本无效'), {status: 403, kind: 'authorization'});
  }
  try { policy = approvedLimits(policy, evidence, command.accountId); }
  catch { throw Object.assign(new Error('上调额度未经核实'), {status: 403, kind: 'authorization'}); }
  if (!policy) return false;
  const {before} = evidence;
  const adjustment = !Object.hasOwn(command, 'enabled');
  const change = adjustment && managedChange(command, before);
  const increasing = adjustment && change.to > change.from;
  if (command.enabled === true && (!policy.policyVersion || !before?.activation) ||
      !managedAllowed(policy, command, before, remaining) || increasing && !approvedIncrease(policy, evidence)) {
    throw Object.assign(new Error('操作超出项目调控授权或金额上限'), {status: 403, kind: 'authorization'});
  }
  return increasing;
}

export function projectPolicySource(tenant, isAmountFen, parse, isolatedFile, candidate) {
  requirePolicy(['orgalpha', 'orgbravo'].includes(tenant));
  const isolated = isolatedFile !== undefined;
  const file = isolated ? isolatedFile : '/etc/ai-ocean-' + tenant + '-v2/project-policy.json';
  const directory = dirname(file);
  const owner = isolated ? process.getuid() : 0;
  if (isolated) requirePolicy(realpathSync(directory) === directory && directory.startsWith(realpathSync(tmpdir()) + sep));
  const versions = new Map();
  let previous;
  return function load() {
    let fd;
    try {
      const parent = lstatSync(directory);
      requirePolicy(parent.isDirectory() && parent.uid === owner && !(parent.mode & (isolated ? 0o077 : 0o022)));
      fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      const info = fstatSync(fd, {bigint: true});
      requirePolicy(info.isFile() && info.uid === BigInt(owner) && info.nlink === 1n && info.size > 0n &&
        info.size <= maxBytes && (info.mode & 0o7777n) === (isolated ? 0o600n : 0o440n));
      const stamp = [info.dev, info.ino, info.ctimeNs, info.mtimeNs, info.size].join('/');
      const policy = previous?.stamp === stamp ? previous.policy : verifiedProjectPolicy(tenant, isAmountFen, parse(readFileSync(fd)), candidate);
      const current = lstatSync(file, {bigint: true});
      requirePolicy(current.dev === info.dev && current.ino === info.ino && current.ctimeNs === info.ctimeNs &&
        current.mtimeNs === info.mtimeNs && current.size === info.size);
      if (previous?.stamp !== stamp) {
        const digest = createHash('sha256').update(JSON.stringify(policy)).digest('hex');
        requirePolicy(!versions.has(policy.policyVersion) || versions.get(policy.policyVersion) === digest);
        versions.set(policy.policyVersion, digest);
        previous = {stamp, policy: previous?.policy.policyVersion === policy.policyVersion ? previous.policy : policy};
      }
      return previous.policy;
    } catch {
      requirePolicy(false);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
}
