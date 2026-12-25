import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {approvedLimits, managedAllowed} from './managed-limits.mjs';
import {isAmountFen} from './operations-evidence.mjs';
import {validAttribution} from './receipt-state.mjs';
import {controlCapacityMessage} from './control-capacity.mjs';
import {hasFields, isAccountId, isFingerprint, isRecord} from './server-config.mjs';

const states = new Set(['pending', 'accepted', 'rejected', 'uncertain', 'verified', 'cancelled', 'resolved']);
const pending = () => new Error('巨量引擎调控回执待核，请按原请求只读复核');
const keyFields = ['requestId', 'step'];
const receiptFields = [...keyFields, 'evidence'];
const approvalFields = [...receiptFields, 'policyVersion', 'approvalDigest', 'deadlineAt'];
const summaryFields = ['state', 'createdAt', 'updatedAt'];
const stepFields = [...summaryFields, ...keyFields, 'version', 'approvalDigest', 'sentAt', 'rejectionConfirmed'];
const validKey = value => isAccountId(value?.requestId) && [1, 2].includes(value.step);
const layers = new Map([['standard', 'project'], ['marketing', 'promotion'], ['task', 'task']]);
const guardFields = ['grantId', 'createdAt', 'expiresAt', 'budgetFen', 'limitFen', 'roomId'];
const grantId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const objectId = id => isAccountId(id) && BigInt(id) <= 9223372036854775807n;

export function isReceiptPath(path) {
  return path === '/receipt' || path === '/cancel' || path === '/verify' || path === '/receipt-proof' || path === '/receipt-review';
}

function changedBeforeSending(data, {evidence, deadlineAt}, at) {
  const {change} = data;
  if (data.ok || evidence.source !== 'manual' || !evidence.before.activation ||
      !hasFields(change, ['observedAt', 'projectId', 'activation', 'relatedChanged'], []) ||
      !objectId(change.projectId) || typeof change.relatedChanged !== 'boolean' ||
      !Number.isSafeInteger(change.observedAt) || change.observedAt < at || change.observedAt >= deadlineAt ||
      !hasFields(change.activation, Object.keys(evidence.before.activation), [])) return false;
  return Object.values(change.activation).every(value => value === null || Number.isFinite(value) ||
    typeof value === 'boolean' || typeof value === 'string' && /^[a-zA-Z0-9_]{1,96}$/u.test(value));
}

function readReceipt({ok, body}, key) {
  const data = body?.data;
  const detailed = key.version === 2;
  if (!ok || !hasFields(body, ['data'], []) || !hasFields(data, detailed ? stepFields : summaryFields,
      detailed ? ['platform','attribution','manualReview','transportAt'] : []) || !validAttribution(data)) {
    throw pending();
  }
  const {state, createdAt, updatedAt, sentAt, rejectionConfirmed} = data;
  if (detailed) {
    if (data.version !== 2 || data.requestId !== key.requestId || data.step !== key.step ||
        data.approvalDigest !== key.approvalDigest || typeof rejectionConfirmed !== 'boolean' ||
        rejectionConfirmed && state !== 'rejected') throw pending();
    if (sentAt === null) {
      if (!['missing', 'pending', 'cancelled'].includes(state)) throw pending();
    } else if (['missing', 'cancelled'].includes(state) || !Number.isSafeInteger(sentAt) ||
        sentAt < createdAt || sentAt > updatedAt) throw pending();
  }
  if (state === 'missing' && createdAt === null && updatedAt === null) return data;
  if (!states.has(state) || !Number.isSafeInteger(createdAt) || !Number.isSafeInteger(updatedAt) ||
      createdAt < 0 || createdAt > updatedAt || updatedAt > Date.now()) throw pending();
  return data;
}

export function guardAllowed(policy, command, {step, deadlineAt, evidence}, at) {
  const {source, guard, before, confirmParentId} = evidence;
  const trial = source === 'trial';
  if (!trial && source !== 'safety') return ['managed', 'manual'].includes(source) && !Object.hasOwn(evidence, 'guard');
  const {accountId, edition, id, projectId, layer, enabled} = command;
  if (!policy || policy.collectionPaused || !policy.stopLossAccountIds?.includes(accountId) ||
      !policy.controlAccountIds?.includes(accountId) || !policy.actions.includes('disable')) return false;
  if (step !== 1 || enabled !== trial || before?.enabled !== !trial || before.projectId !== projectId ||
      before.parentEnabled !== (edition === 'standard' ? null : true) || !Array.isArray(before.related) ||
      !hasFields(command, ['accountId', 'edition', 'id', 'projectId', 'layer', 'enabled'], []) ||
      ![accountId, id, projectId].every(objectId) || (edition === 'standard') !== (id === projectId) ||
      !layers.has(edition) || layers.get(edition) !== layer || confirmParentId !== null ||
      !Array.isArray(evidence.layers) || evidence.layers.length !== 1 || evidence.layers[0] !== layer ||
      !hasFields(evidence, ['awemeId', 'before', 'layers', 'source', 'confirmParentId', 'guard'], [])) return false;
  if (!hasFields(guard, guardFields, []) || typeof guard.grantId !== 'string' || !grantId.test(guard.grantId) ||
      !isAccountId(guard.roomId) || !isAmountFen(guard.budgetFen) || !isAmountFen(guard.limitFen) ||
      !Number.isSafeInteger(guard.createdAt) || guard.createdAt <= 0 || guard.createdAt > at ||
      !Number.isSafeInteger(deadlineAt) || deadlineAt <= at || !Number.isSafeInteger(guard.expiresAt) ||
      guard.expiresAt > 8_640_000_000_000_000 || deadlineAt > guard.expiresAt ||
      guard.expiresAt - guard.createdAt > 120 * 60_000) return false;
  if (!trial) return true;
  const scope = policy.coldTrial;
  const duration = guard.expiresAt - guard.createdAt;
  return !!scope && policy.actions.includes('enable') && scope.accountIds.includes(accountId) &&
    guard.budgetFen <= guard.limitFen && guard.limitFen <= scope.maxBudgetFen &&
    duration >= 120_000 && duration % 60_000 === 0 && duration <= scope.maxDurationMinutes * 60_000 &&
    deadlineAt <= guard.expiresAt - 75_000 && beijingDay(guard.createdAt) === beijingDay(guard.expiresAt) &&
    (edition !== 'standard' || before.related.every(item => Array.isArray(item) && item[1] === false));
}

export function createControlGateway({exchange, socketPath, path, projectPolicy, canWrite, current, invalidate}) {
  const policyVersion = projectPolicy?.policyVersion;
  if (projectPolicy != null && !isFingerprint(policyVersion)) throw new TypeError('调控策略版本无效');
  const guarded = path === '/write' || projectPolicy != null;

  async function write({signal, ...command}, receipt) {
    if (!(signal instanceof AbortSignal) || !validKey(receipt) || !isRecord(receipt.evidence) ||
        !hasFields(receipt, projectPolicy ? approvalFields : receiptFields, [])) {
      throw new TypeError('调控请求编号或步骤无效');
    }
    signal.throwIfAborted();
    const grant = current();
    if (guarded && (!grant || !canWrite(command.accountId, command))) return {ok: false};
    if (projectPolicy && ['manual', 'managed'].includes(receipt.evidence.source) &&
        !managedAllowed(approvedLimits(projectPolicy, receipt.evidence, command.accountId), command, receipt.evidence.before)) return {ok: false};
    const payload = {...receipt, command};
    const at = Date.now();
    if (!guardAllowed(projectPolicy, command, receipt, at)) return {ok: false};
    let duration = 9_000;
    if (projectPolicy) {
      const {approvalDigest, deadlineAt} = receipt;
      if (receipt.policyVersion !== policyVersion || !isFingerprint(approvalDigest) ||
          !Number.isSafeInteger(deadlineAt) || deadlineAt > at + 10_000) throw new TypeError('调控审批或期限无效');
      duration = Math.min(duration, deadlineAt - at, grant.expiresAt - at, Math.floor(grant.until - performance.now()));
      if (!Number.isSafeInteger(duration) || duration <= 0) return {ok: false};
      payload.deadlineAt = at + duration;
    }
    const limit = AbortSignal.any([signal, AbortSignal.timeout(duration)]);
    try {
      const {ok, body} = await exchange(socketPath, path, payload, limit, null,
        guarded ? grant.revision : undefined, policyVersion);
      if (!ok && body?.kind === 'capacity') throw Object.assign(new Error(controlCapacityMessage), {kind: 'capacity'});
      if (!ok || guarded && (body.revision !== grant.revision || body.expiresAt !== grant.expiresAt) ||
          !hasFields(body.data, ['ok'], ['change']) || typeof body.data.ok !== 'boolean' ||
          Object.hasOwn(body.data, 'change') && (!projectPolicy || !changedBeforeSending(body.data, receipt, at))) throw pending();
      return body.data;
    } catch (error) {
      if (error?.kind === 'capacity') throw error;
      invalidate(grant);
      throw pending();
    }
  }

  async function reconcile(endpoint, payload, signal) {
    if (!validKey(payload)) throw new TypeError('调控回执编号或步骤无效');
    if (endpoint === '/receipt-proof') {
      if (!hasFields(payload, [...receiptFields, 'version', 'approvalDigest', 'policyVersion', 'command'], []) ||
          payload.version !== 1 || !isFingerprint(payload.approvalDigest) || !isFingerprint(payload.policyVersion) ||
          !isRecord(payload.command) || !isRecord(payload.evidence)) throw new TypeError('历史凭证查询无效');
    } else if (endpoint === '/receipt-review') {
      if (!hasFields(payload, [...receiptFields, 'version', 'approvalDigest', 'command', 'observed', 'review', 'expectedUpdatedAt'], []) ||
          payload.version !== 2 || !isFingerprint(payload.approvalDigest)) throw new TypeError('人工结案凭证无效');
    } else if (Object.hasOwn(payload, 'version') && (payload.version !== 2 || !isFingerprint(payload.approvalDigest)) ||
        endpoint !== '/verify' && (!hasFields(payload, keyFields, ['approvalDigest', 'version']) ||
          (endpoint === '/cancel' || Object.hasOwn(payload, 'approvalDigest')) && !isFingerprint(payload.approvalDigest))) {
      throw new TypeError('调控回执审批摘要无效');
    }
    const timeout = AbortSignal.timeout(2_000);
    const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await exchange(socketPath, endpoint, payload, limit);
    if (endpoint !== '/receipt-proof') return readReceipt(response, payload);
    return response.ok && hasFields(response.body, ['data'], []) ? response.body.data : null;
  }

  const reconciliation = projectPolicy ? Object.freeze({
    lookup: (key, signal) => reconcile('/receipt', key, signal),
    cancel: key => reconcile('/cancel', key, null),
    verify: (proof, signal) => reconcile('/verify', proof, signal),
    resolve: (query, signal) => reconcile('/receipt-review', query, signal),
    proof: (query, signal) => reconcile('/receipt-proof', query, signal),
  }) : null;
  return {write, reconciliation};
}
