import {isDeepStrictEqual as equal} from 'node:util';
import {isAmountFen, matches, writeInput} from './operations-evidence.mjs';
import {approvedReceipt, cancelPending, samePending, verifyObservation} from './operations-receipts.mjs';
import {settings} from './risk.mjs';
import {bounded, count, fail, independent, positive} from './safety-common.mjs';
import {hasFields, isFingerprint} from './server-config.mjs';

const readMs = 25_000;
const writeMs = 10_000;
export const submitWindowMs = writeMs + readMs;
export const switchWindowMs = readMs + submitWindowMs;
const layers = new Map([['standard', 'project'], ['marketing', 'promotion'], ['task', 'task']]);
const blocked = () => fail(409, '本次启停的授权、原值或可用执行时间已变化，未能核实结果。');

function checkSwitch(ctx, row, plan, owner) {
  const {target, identity, before, source, guard, original} = plan;
  const opening = source === 'trial';
  if (!row || row.state !== 'checking' || row.owner !== owner || row.revokedAt !== null ||
      !equal(JSON.parse(row.plan), plan) || row.accountId !== identity.accountId ||
      !hasFields(target, ['accountId', 'roomId', 'edition', 'id', 'enabled'], []) ||
      !Object.entries(target).every(([key, value]) => identity[key] === value) ||
      !equal(plan.layers, [layers.get(target.edition)]) || !layers.has(target.edition) ||
      !['trial', 'safety'].includes(source) || target.enabled !== opening || before.enabled !== !opening ||
      before.projectId !== identity.projectId || before.parentEnabled !== (target.edition === 'standard' ? null : true) ||
      plan.parentRequired ||
      ['budgetFen', 'bidFen', 'rate'].some(key => Object.hasOwn(identity, key)) || !original) blocked();
  if (!ctx.projectPolicy) {
    if (opening || guard || plan.policyVersion !== undefined) blocked();
    return;
  }
  const {policyVersion, current} = ctx.projectPolicy;
  if (!isFingerprint(policyVersion) || plan.policyVersion !== policyVersion || current && !current() ||
      !['verify', 'lookup', 'cancel'].every(key => typeof ctx.reconciliation?.[key] === 'function') ||
      !positive(guard?.createdAt) || !positive(guard.expiresAt) || guard.createdAt > row.createdAt ||
      guard.expiresAt - guard.createdAt > 120 * 60_000 || guard.expiresAt < row.expiresAt ||
      guard.roomId !== target.roomId || !isAmountFen(guard.limitFen) || !isAmountFen(guard.budgetFen) ||
      guard.budgetFen !== original.ad.budgetFen) blocked();
}

export async function executeSwitch(ctx, row, plan, {owner, signal, authorize, observe, preflight}) {
  const {requestId, deviceId} = row;
  const {store, now, write, projectPolicy, reconciliation, underReview} = ctx;
  const prepared = store.get(requestId);
  checkSwitch(ctx, prepared, plan, owner);
  if (prepared.deviceId !== deviceId || prepared.expiresAt !== row.expiresAt ||
      now() < prepared.createdAt || now() >= prepared.expiresAt) blocked();
  if (plan.source === 'safety' && prepared.expiresAt - now() < submitWindowMs) blocked();
  const first = await independent(ctx, plan.identity, prepared.createdAt, signal);
  signal.throwIfAborted();
  preflight?.(first);
  if (!matches(plan, 0, first.value) || !equal(settings(first.detail, plan.identity), plan.original)) blocked();
  const at = now();
  const deadline = Math.min(prepared.expiresAt, at + writeMs);
  if (!store.send(requestId, owner, 0, at, deadline, () => {
    const latest = store.get(requestId);
    if (!equal(latest, prepared)) blocked();
    checkSwitch(ctx, latest, plan, owner);
    const until = authorize(first);
    if (until !== undefined && !positive(until)) blocked();
    const remaining = Math.min(prepared.expiresAt, until ?? Infinity);
    const time = now();
    signal.throwIfAborted();
    if (!count(time) || time < at || at < first.observedAt || time - first.observedAt >= 4_000 ||
        time >= Math.min(deadline, remaining) || remaining - time < submitWindowMs) blocked();
    return remaining;
  }, () => {
    signal.throwIfAborted();
    if (prepared.expiresAt - now() < submitWindowMs) blocked();
  })) blocked();
  const sent = store.get(requestId);
  let reply;
  try {
    const receipt = approvedReceipt(sent, null);
    reply = await bounded(signal, sent.reviewAfter - now(), limit =>
      write(writeInput(plan, plan.layers[0], limit), deviceId, receipt));
    if (typeof reply?.ok !== 'boolean') blocked();
  } catch (error) {
    await cancelPending(store, sent, reconciliation, underReview, error);
    throw error;
  }
  if (!reply.ok && reconciliation) {
    await cancelPending(store, sent, reconciliation, underReview);
    return store.get(requestId);
  }
  const current = () => {
    signal.throwIfAborted();
    const latest = store.get(requestId);
    if (underReview?.(requestId) || latest?.revokedAt !== null || !samePending(sent, latest)) blocked();
  };
  current();
  const read = await independent(ctx, plan.identity, sent.sentAt, signal);
  current();
  if (!equal(settings(read.detail, plan.identity), plan.original)) blocked();
  observe(read);
  const verified = reply.ok && await verifyObservation(sent, read, reconciliation, signal);
  current();
  if (verified || !reply.ok && matches(plan, 0, read.value)) {
    const receipt = verified && verified !== true ? verified : undefined;
    if (!store.settle(requestId, 1, verified ? 'verified' : 'skipped', read, undefined, receipt)) blocked();
  }
  return store.get(requestId);
}
