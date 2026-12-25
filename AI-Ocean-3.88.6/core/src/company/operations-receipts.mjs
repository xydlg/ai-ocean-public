import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {controlStore} from './control-store.mjs';
import {ControlError} from './control-evidence.mjs';
import {controlCapacityMessage} from './control-capacity.mjs';
import {amountChanges, matches, writeInput} from './operations-evidence.mjs';
import {matchesGateway, receiptKey} from './receipt-state.mjs';
import {hasFields} from './server-config.mjs';

export {receiptKey};

const states = {granted: 'prepared', checking: 'prepared', revoked: 'cancelled', skipped: 'failed'};
const messages = {
  prepared: '已核对本场广告原值，等待本机确认。',
  pending: '提交结果待核实，请按原请求复核，切勿重复提交。',
  verified: '中心已独立回读并核实目标值。',
  unchanged: '原值与目标值一致，无需提交。',
  partial: '原请求仅核实了单元开启，父项目步骤不再继续提交。',
  expired: '本次确认已过期，请刷新后重新授权。',
  cancelled: '本次授权已取消。',
  failed: '未能按授权完成操作，请刷新明细并核对原值。',
};

export function writeReceipt(plan, requestId, step, confirmParentId) {
  const {identity: {awemeId}, before, layers, source} = plan;
  const evidence = {awemeId, before, layers, source, confirmParentId};
  if (plan.managedRoomId) evidence.roomId = plan.managedRoomId;
  if (plan.managedLimits) evidence.managedLimits = plan.managedLimits;
  if (plan.guard) evidence.guard = plan.guard;
  return {requestId, step, evidence};
}

function parent(plan) {
  return plan.parentRequired ? plan.before.projectId : null;
}

export function approvedReceipt(row, confirmParentId) {
  const plan = JSON.parse(row.plan);
  const {step, reviewAfter: deadlineAt, sentAt, expiresAt} = row;
  if (row.state !== 'pending' || row.revokedAt !== null || confirmParentId !== parent(plan) || !plan.layers[step - 1] ||
      !Number.isSafeInteger(deadlineAt) || deadlineAt <= sentAt || deadlineAt > Math.min(sentAt + 10_000, expiresAt)) {
    throw new ControlError('操作步骤、期限或父项目未获确认。');
  }
  const receipt = writeReceipt(plan, row.requestId, step, confirmParentId);
  const {approvalDigest} = receiptKey(row);
  return approvalDigest ? {...receipt, policyVersion: plan.policyVersion, approvalDigest, deadlineAt} : receipt;
}

export function stoppedOutcome(row, state, receipt) {
  if (!['rejected', 'cancelled', 'resolved'].includes(state) || receipt?.state !== state || !matchesGateway(row, receipt) ||
      state === 'rejected' && !receipt.rejectionConfirmed) return null;
  if (row.step === 2) return 'partial';
  return state === 'cancelled' && row.revokedAt !== null ? 'revoked' : 'skipped';
}

function gatewayKey(row) {
  const key = receiptKey(row);
  return key.approvalDigest ? {...key, version: 2} : key;
}

function bindSummary(receipt, key) {
  return !key.version && ['cancelled', 'rejected'].includes(receipt.state) ? {...key, ...receipt} : receipt;
}

export function samePending(row, latest) {
  return latest?.state === 'pending' && latest.requestId === row.requestId && latest.owner === row.owner &&
    latest.step === row.step && latest.sentAt === row.sentAt && latest.plan === row.plan &&
    latest.deviceId === row.deviceId && latest.accountId === row.accountId && latest.createdAt === row.createdAt &&
    latest.expiresAt === row.expiresAt && latest.reviewAfter === row.reviewAfter;
}

export async function cancelPending(store, row, reconciliation, underReview, error) {
  if (row.state !== 'pending' || !reconciliation || underReview?.(row.requestId)) return;
  const key = gatewayKey(row);
  if (!key.approvalDigest) return;
  const receipt = bindSummary(await reconciliation.cancel(key), key);
  const latest = store.get(row.requestId);
  if (underReview?.(row.requestId) || !samePending(row, latest)) return;
  const result = stoppedOutcome(latest, receipt.state, receipt);
  if (result) {
    const capacity = error?.kind === 'capacity' && receipt.state === 'cancelled';
    const change = receipt.state === 'cancelled' && error?.ok === false && error.change;
    const observed = change ? {observedAt: change.observedAt, value: change} : null;
    store.settle(row.requestId, row.step, result, observed, null, capacity ? {...receipt, capacity: true} : receipt);
  }
}

export async function reviewReceipt(row, reconciliation, signal) {
  if (!reconciliation) return null;
  const key = gatewayKey(row);
  const receipt = await reconciliation.lookup(key, signal);
  signal.throwIfAborted();
  if (receipt.state !== 'missing' || !key.approvalDigest) return bindSummary(receipt, key);
  // 查无记录与迟到的发送可以并发，以账本原子取消后的状态为准。
  const current = await reconciliation.cancel(key);
  signal.throwIfAborted();
  return bindSummary(current, key);
}

export async function restoreStopped(store, row, reconciliation) {
  try {
    if (!reconciliation || !store.canRestore(row)) return row;
    const receipt = await reconciliation.lookup(gatewayKey(row));
    if (!stoppedOutcome(row, receipt.state, receipt) || !store.restore(row, receipt)) return row;
    return store.get(row.requestId);
  } catch {
    return row;
  }
}

function originalCommand(plan, requestId, step) {
  const {signal, ...command} = writeInput(plan, plan.layers[step - 1], undefined);
  const {evidence} = writeReceipt(plan, requestId, step, parent(plan));
  return {requestId, step, command, evidence};
}

export async function resolveReceipt(row, result, review, gateway, reconciliation, signal) {
  const {requestId, step} = row;
  const query = {...originalCommand(JSON.parse(row.plan), requestId, step), ...gatewayKey(row),
    review, expectedUpdatedAt: gateway.updatedAt, observed: {observedAt: result.observedAt, value: result.value}};
  const receipt = await reconciliation.resolve(query, signal);
  signal.throwIfAborted();
  if (!stoppedOutcome(row, 'resolved', receipt) || receipt.sentAt !== gateway.sentAt ||
      receipt.createdAt !== gateway.createdAt || !isDeepStrictEqual(receipt.manualReview,
        {...review, observedAt: result.observedAt})) throw new ControlError('核销回执与本次审核不符。');
  return receipt;
}

export async function verifyObservation(row, result, reconciliation, signal) {
  const {requestId, step, sentAt} = row;
  const plan = JSON.parse(row.plan);
  const {observedAt, value} = result;
  if (!plan.layers[step - 1] || !Number.isSafeInteger(sentAt) ||
      !Number.isSafeInteger(observedAt) || observedAt < sentAt || !matches(plan, step, value)) return false;
  if (!reconciliation) return !Object.hasOwn(plan, 'policyVersion');
  const key = gatewayKey(row);
  const proof = {...originalCommand(plan, requestId, step), ...key, observed: {observedAt, value}};
  const receipt = await reconciliation.verify(proof, signal);
  signal.throwIfAborted();
  if (receipt.state !== 'verified') return false;
  if (!key.version) return true;
  return matchesGateway(row, receipt) && receipt.sentAt <= observedAt && receipt;
}

function addedClosedObjects(plan, step, value) {
  const {related} = plan.before;
  if (!Array.isArray(related) || !Array.isArray(value?.related) || value.related.length <= related.length ||
      !matches(plan, step, {...value, related})) return false;
  const added = new Map(value.related);
  if (added.size !== value.related.length) return false;
  for (const [id, enabled] of related) {
    if (added.get(id) !== enabled || !added.delete(id)) return false;
  }
  return [...added].every(([id, enabled]) => id !== plan.identity.projectId && id !== plan.identity.id && enabled === false);
}

const proofFields = ['version', 'state', 'requestId', 'step', 'command', 'policyVersion', 'approvalDigest',
  'createdAt', 'sentAt', 'deadlineAt', 'updatedAt', 'source', 'observedAt', 'value'];

async function historicalProof(row, plan, result, receipt, reconciliation, signal) {
  const {requestId, step, approvalDigest} = receiptKey(row);
  if (!approvalDigest || typeof reconciliation?.proof !== 'function' || receipt?.state !== 'verified' ||
      !addedClosedObjects(plan, step, result.value)) return null;
  const query = {...originalCommand(plan, requestId, step), version: 1, policyVersion: plan.policyVersion, approvalDigest};
  const proof = await reconciliation.proof(query, signal);
  signal.throwIfAborted();
  if (!hasFields(proof, proofFields, []) || proof.version !== 1 || proof.state !== 'verified' ||
      proof.requestId !== requestId || proof.step !== step || proof.approvalDigest !== approvalDigest ||
      proof.policyVersion !== plan.policyVersion || !isDeepStrictEqual(proof.command, query.command) ||
      !['center', 'gateway'].includes(proof.source) || !matches(plan, step, proof.value)) return null;
  const {createdAt, sentAt, deadlineAt, updatedAt, observedAt} = proof;
  if (![row.createdAt, row.sentAt, row.reviewAfter, row.expiresAt, result.observedAt,
        createdAt, sentAt, deadlineAt, updatedAt, observedAt].every(Number.isSafeInteger) ||
      row.createdAt <= 0 || row.createdAt > row.sentAt || row.sentAt > createdAt || createdAt > sentAt ||
      sentAt >= deadlineAt || deadlineAt > row.reviewAfter || row.reviewAfter > Math.min(row.sentAt + 10_000, row.expiresAt) ||
      sentAt > observedAt || observedAt > updatedAt || updatedAt > result.observedAt ||
      createdAt !== receipt.createdAt || updatedAt !== receipt.updatedAt) return null;
  return proof;
}

export async function reviewOutcome(row, plan, result, receipt, reconciliation, signal) {
  if (reconciliation && !['pending', 'accepted', 'uncertain', 'verified'].includes(receipt?.state)) return null;
  const extended = !!gatewayKey(row).version;
  if (extended && !matchesGateway(row, receipt)) return null;
  if (extended && receipt.state !== 'verified' && !receipt.platform?.accepted) return null;
  const state = row.step === plan.layers.length ? 'verified' : 'partial';
  const verified = await verifyObservation(row, result, reconciliation, signal);
  if (verified) return {state, ...(extended && {gateway: verified})};
  const proof = await historicalProof(row, plan, result, receipt, reconciliation, signal);
  if (!proof || extended && receipt.sentAt !== proof.sentAt) return null;
  return {state, proof, ...(extended && {gateway: receipt})};
}

export function ticket(row) {
  const {requestId, createdAt, expiresAt, sentAt, observedAt} = row;
  const {target, before, parentRequired, source, route: recordedRoute, policyVersion, settingsVersion} = JSON.parse(row.plan);
  const state = states[row.state] ?? row.state;
  const route = recordedRoute ?? (target.edition === 'standard' ? 'browser' : 'api');
  const previous = before[['enabled', 'rate', 'budgetFen', 'bidFen'].find(field => Object.hasOwn(target, field))];
  const recheck = row.recheck && JSON.parse(row.recheck);
  let message = state === 'prepared' && parentRequired
    ? '开启单元须同时授权开启父项目，已核实兄弟单元均关闭。' : messages[state];
  if (recheck) message = state === 'partial'
    ? '历史凭证已核实单元开启，父项目未继续提交。复核时新增了已关闭的关联对象。'
    : '历史凭证已核实原请求目标值。复核时新增了已关闭的关联对象，当前状态请查看最新明细。';
  if (row.notSubmitted) message = row.step === 0 ? '中心未向网关提交本次请求。' : '网关已确认本次请求未发送至平台。';
  if (row.rejectionConfirmed) message = '平台已明确拒绝本次调整，目标值未生效。';
  if (['skipped', 'partial'].includes(row.state) && row.observed && target.enabled === true) {
    message = amountChanges(before, JSON.parse(row.observed), row.state === 'partial') || message;
  }
  if (row.capacity) message += controlCapacityMessage;
  const attribution = row.attribution ?? (state === 'verified' ? 'unknown' : undefined);
  if (attribution === 'unknown' && state === 'verified') message += '未证实由原请求执行，不计为 AI 成功。';
  if (attribution === 'manual') message = (state === 'partial' ? '单元已核实，父项目已人工核销。' : '管理员已按平台记录核销。') +
    '本次不计为 AI 成功，请查看平台最新状态。';
  return {ok: true, requestId, state, route, target, projectId: before.projectId, previous, parentRequired,
    expiresAt, message, source, createdAt, sentAt: row.notSubmitted ? null : sentAt, observedAt,
    ...(target.enabled === true && before.activation && {activation: before.activation, policyVersion,
      ...(settingsVersion && {settingsVersion})}),
    ...(attribution && {attribution}), ...(attribution === 'manual' && {manualReview: true}),
    ...(row.notSubmitted && {notSubmitted: true}), ...(recheck && {recheckedAt: recheck.observedAt})};
}

export function operationsStore(db) {
  const store = controlStore(db);
  const owner = 'operations:' + randomUUID();
  db.exec('CREATE INDEX IF NOT EXISTS td_control_history ON td_control_receipt(deviceId,accountId,createdAt)');
  const history = db.prepare(`SELECT * FROM td_control_receipt
    WHERE deviceId=? AND accountId=? AND owner GLOB 'operations:*'
    ORDER BY createdAt DESC,rowid DESC LIMIT 100`);
  const observed = db.prepare(`UPDATE td_control_receipt SET observedAt=?, observed=?
    WHERE requestId=? AND state='pending' AND step=?`);
  const release = db.prepare(`UPDATE td_control_receipt SET reviewAfter=?
    WHERE requestId=? AND owner=? AND state='pending'`);
  const stopped = db.prepare(`SELECT state,approvalDigest FROM td_control_step
    WHERE requestId=? AND step=1 AND dispatchedAt=? AND approvalDigest IS NOT NULL
      AND (state='cancelled' OR state='rejected' AND rejectionConfirmed=1)`);
  const attribution = db.prepare(`SELECT attribution, json_extract(evidence,'$.capacity') AS capacity
    FROM td_control_attribution WHERE requestId=? AND step=?`);
  function evidence(row) {
    if (row?.step && row.state !== 'pending') {
      const record = attribution.get(row.requestId, row.step);
      if (record?.capacity) row = {...row, capacity: true};
      if (record && (row.state === 'verified' || record.attribution === 'manual')) row = {...row, attribution: record.attribution};
    }
    if (row?.step !== 1 || !['skipped','revoked'].includes(row.state)) return row;
    const summary = stopped.get(row.requestId, row.sentAt);
    if (!summary || summary.approvalDigest !== receiptKey(row).approvalDigest) return row;
    return {...row, ...(summary.state === 'cancelled' ? {notSubmitted: true} : {rejectionConfirmed: true})};
  }
  function lookup(deviceId, key) {
    const row = store.get(key);
    if (!row || !row.owner.startsWith('operations:') || row.deviceId !== deviceId) {
      throw Object.assign(new ControlError('当前设备没有此调控请求。'), {status: 403});
    }
    return evidence(row);
  }
  return {
    ...store, owner, lookup,
    get: key => evidence(store.get(key)),
    history: (deviceId, accountId) => Array.from(history.iterate(deviceId, accountId), row => ticket(evidence(row))),
    observe: (key, step, result) => observed.run(result.observedAt, JSON.stringify(result.value), key, step),
    release: (key, at) => release.run(at, key, owner),
  };
}
