import {isDeepStrictEqual} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {ControlCapacityError, ControlError, requireAccess} from './control-evidence.mjs';
import {activationChange, checkedOperation, isAdjustment, matches, readEvidence, requireControlDirectory, validate, writeInput} from './operations-evidence.mjs';
import {linkedBidAllowed} from './managed-limits.mjs';
import {managedAmounts, ManagedLimitError} from './managed-amounts.mjs';
import {conflict, createLeases, managedEvidenceUntil} from './operations-leases.mjs';
import {createOperationObservations} from './operations-observation.mjs';
import {approvedReceipt, cancelPending, operationsStore, restoreStopped, reviewOutcome, reviewReceipt, samePending,
  stoppedOutcome, ticket, verifyObservation} from './operations-receipts.mjs';
import {isAccountList, isFingerprint} from './server-config.mjs';

const reservationMs = 90_000;
const writeMs = 10_000;
const gatewayMs = 9_000;
const settingMs = 120_000;
const readbackMs = 25_000;
const unavailable = () => Object.assign(new ControlError('企业甲调控服务暂不可用。'), {status: 503});

async function bounded(signal, duration, action) {
  signal.throwIfAborted();
  if (duration <= 0) throw conflict('授权已过期。');
  const deadline = new AbortController();
  const combined = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), duration);
  const {promise, reject} = Promise.withResolvers();
  const cancel = () => reject(combined.reason);
  combined.addEventListener('abort', cancel, {once: true});
  try {
    return await Promise.race([action(combined), promise]);
  } finally {
    clearTimeout(timer);
    combined.removeEventListener('abort', cancel);
  }
}

export function createOperations({db, now, snapshot, refresh, controlIdsFor, readDetail, write, safety, managedOnly,
  canWrite, deviceExpiresAt, projectPolicy, reconciliation, allowsPair}) {
  if (![now, snapshot, refresh, controlIdsFor, readDetail].every(fn => typeof fn === 'function') ||
      write != null && typeof write !== 'function') throw unavailable();
  if (projectPolicy && (!isFingerprint(projectPolicy.policyVersion) ||
      deviceExpiresAt !== null && !Number.isSafeInteger(deviceExpiresAt) ||
      !['lookup', 'cancel', 'verify'].every(key => typeof reconciliation?.[key] === 'function'))) throw unavailable();
  const store = operationsStore(db);
  const observations = createOperationObservations(db);
  const jobs = new Map();
  const amounts = projectPolicy && managedAmounts(db, projectPolicy, canWrite);
  const leases = createLeases({db, store, now, access, snapshot, write, safety, allowsPair, amounts,
    isExecuting: key => jobs.get(key)?.reviewing === false,
    interrupt(key) {
      const job = jobs.get(key);
      if (job && !job.reviewing) job.controller.abort();
    }});
  let closing;

  function managedAccounts(deviceId, at) {
    if (closing || typeof deviceId !== 'string' || !Number.isSafeInteger(at) || at < 0) return new Set();
    try {
      const rows = leases.managedAccounts(deviceId, at);
      if (!rows.length) return new Set();
      const ids = controlIdsFor(deviceId);
      if (!isAccountList(ids)) return new Set();
      const allowed = new Set(ids);
      return new Set(rows.map(row => row.accountId).filter(id => allowed.has(id) &&
        (!safety || safety.access(deviceId, id, 'managed'))));
    } catch {
      return new Set();
    }
  }

  function access(deviceId, accountId) {
    try {
      const ids = controlIdsFor(deviceId);
      requireAccess(deviceId, ids, accountId);
      return ids;
    } catch {
      leases.revoke(deviceId, accountId);
      const row = store.active(accountId);
      if (row && row.deviceId === deviceId && row.owner.startsWith('operations:')) {
        store.revoke(now(), deviceId, row.requestId);
        jobs.get(row.requestId)?.controller.abort();
      }
      throw Object.assign(new ControlError('当前设备无权调控该广告户。'), {status: 403});
    }
  }

  function permission(deviceId, accountId, source) {
    if (managedOnly && source !== 'managed') {
      throw Object.assign(new ControlError('当前设备仅允许按本场托管授权调控。'), {status: 403});
    }
    safety?.permission(deviceId, accountId, source);
  }

  function current(deviceId, target, source, leaseId, decision, prior) {
    const {accountId} = target;
    const ids = access(deviceId, accountId);
    permission(deviceId, accountId, source);
    const authorized = source === 'managed' && leases.authorize(deviceId, leaseId, target, now());
    let currentPlan, evidenceUntil;
    try {
      const view = leases.operationView(deviceId, target, source, ids);
      const at = now();
      requireControlDirectory(view, target.roomId, at);
      const change = activationChange(view, prior);
      if (change) throw Object.assign(conflict(change.message), {change});
      const checked = checkedOperation(view, target, source, at);
      const {plan} = checked;
      evidenceUntil = checked.evidenceUntil;
      if (allowsPair && !allowsPair(accountId, plan.identity.awemeId)) {
        throw Object.assign(new ControlError('该主播未获此广告户的调控授权。'), {status: 403});
      }
      const {detailAt} = view.accounts.find(row => row.accountId === accountId);
      currentPlan = {...plan, detailAt, leaseId};
      safety?.check(deviceId, currentPlan);
      leases.check(deviceId, currentPlan, now());
      if (authorized) {
        if (decision) currentPlan.decision = {...decision};
        currentPlan.managedBasis = leases.decisionState(view, currentPlan, now(), prior?.managedBasis);
        if (isAdjustment(target) || target.enabled) {
          Object.assign(currentPlan, leases.checkMetrics(authorized, view, plan, now(), prior?.growth));
        }
        evidenceUntil = managedEvidenceUntil(view, currentPlan, now(), evidenceUntil, !!authorized.scope.roomLeaseId);
        const goal = authorized.scope.roomLeaseId && safety.roomGoal(deviceId, target, authorized.scope.roomLeaseId);
        currentPlan.observation = observations.assess(view, currentPlan, authorized, goal, now());
      }
    } catch (error) {
      if (source !== 'managed') throw error;
      leases.revoke(deviceId, accountId);
      if (error?.status === 403 || error instanceof ControlCapacityError) throw error;
      throw conflict('托管场次或广告状态已变化，原授权已停止。');
    }
    if (authorized && !currentPlan.observation) {
      throw conflict('本对象仍在观察，请等待广告和场次数据覆盖观察截止时间。');
    }
    return {plan: currentPlan, evidenceUntil};
  }

  function prepare(deviceId, {requestId, leaseId, decision}, target) {
    const source = leaseId === undefined ? 'manual' : 'managed';
    access(deviceId, target.accountId);
    permission(deviceId, target.accountId, source);
    if (store.get(requestId)) {
      const row = store.lookup(deviceId, requestId);
      const prior = JSON.parse(row.plan);
      if (source !== prior.source || leaseId !== prior.leaseId || !isDeepStrictEqual(decision, prior.decision) ||
          !isDeepStrictEqual(target, prior.target)) throw conflict('该请求号已用于其他操作。');
      return ticket(row);
    }
    if (!write) throw unavailable();
    if (canWrite && !canWrite(target.accountId, target)) {
      if (source === 'managed' && projectPolicy) throw new ManagedLimitError();
      throw unavailable();
    }
    if (source === 'manual') {
      leases.checkRoom(deviceId, target.accountId);
      leases.free(target);
    }
    if (source === 'managed' && projectPolicy && !decision) throw conflict('本次托管缺少初判依据和决策期限，请更新工作台。');
    const {plan, evidenceUntil} = current(deviceId, target, source, leaseId, decision, null);
    amounts?.bind(plan);
    const at = now();
    const expiresAt = Math.min(at + reservationMs, deviceExpiresAt ?? Infinity, decision?.deadlineAt ?? Infinity);
    if (at >= expiresAt) throw conflict('设备授权已过期。');
    try { leases.reserve(deviceId, requestId, plan, at, expiresAt, evidenceUntil); }
    catch (error) {
      if (error instanceof ControlError) throw conflict(error.message);
      throw error;
    }
    if (!plan.layers.length && store.claim(requestId, store.owner, at)) {
      store.settle(requestId, 0, 'unchanged', {observedAt: plan.detailAt, value: plan.before});
    }
    return ticket(store.get(requestId));
  }

  function permitted(row, plan, step, signal) {
    signal.throwIfAborted();
    if (plan.policyVersion !== projectPolicy?.policyVersion ||
        plan.source !== (plan.leaseId === undefined ? 'manual' : 'managed')) return false;
    const {requestId, deviceId, createdAt, expiresAt} = row;
    amounts?.checkPlan(plan, now(), requestId);
    if (plan.source === 'managed' && (projectPolicy && !plan.decision || !plan.managedBasis)) return false;
    let checked;
    try { checked = current(deviceId, plan.target, plan.source, plan.leaseId, plan.decision, plan); }
    catch (error) {
      if (!step && error.change) store.settle(requestId, 0, 'skipped', error.change);
      throw error;
    }
    const {plan: latest, evidenceUntil} = checked;
    if (plan.orderBinding !== latest.orderBinding || !isDeepStrictEqual(plan.rateMetrics, latest.rateMetrics) ||
        !isDeepStrictEqual(plan.growth?.values, latest.growth?.values)) {
      leases.stopLease(plan);
      return false;
    }
    if (plan.growth) plan.growth = latest.growth;
    if (plan.managedBasis) plan.managedBasis.times = latest.managedBasis.times;
    if (now() < createdAt || now() >= expiresAt || store.get(requestId).revokedAt !== null) return false;
    if (isDeepStrictEqual(plan.identity, latest.identity) &&
        (matches(plan, 0, latest.before) || matches(plan, step, latest.before))) return {evidenceUntil};
    if (!step && plan.before.activation) store.settle(requestId, 0, 'skipped', {observedAt: latest.detailAt, value: latest.before});
    return false;
  }

  async function inspect(row, plan, signal) {
    const {accountId, deviceId} = row;
    access(deviceId, accountId);
    const at = now(), day = beijingDay(at);
    const detail = await bounded(signal, readbackMs, combined => readDetail(accountId, day, plan.identity, combined));
    signal.throwIfAborted();
    access(deviceId, accountId);
    const observedAt = now();
    if (!Number.isSafeInteger(observedAt) || at < (row.sentAt ?? row.createdAt) ||
        observedAt < at || observedAt - at >= readbackMs || beijingDay(observedAt) !== day ||
        detail?.observedAt !== undefined && (!Number.isSafeInteger(detail.observedAt) ||
          detail.observedAt < at || detail.observedAt > observedAt)) throw conflict('独立回读的时点无效。');
    permission(deviceId, accountId, plan.source);
    const settingsAt = detail?.settingsAt;
    if (plan.source === 'managed' && settingsAt !== undefined &&
        (!Number.isSafeInteger(settingsAt) || settingsAt > observedAt || observedAt - settingsAt >= settingMs ||
          beijingDay(settingsAt) !== day || row.sentAt != null && settingsAt < row.sentAt)) {
      throw conflict('独立回读的广告设置时间无效。');
    }
    const legacy = row.step > 0 && Object.hasOwn(plan.target, 'rate') && !Object.hasOwn(plan.before, 'parentBudgetMode');
    const value = readEvidence(detail, legacy ? {...plan.identity, legacyAmount: true} : plan.identity);
    if (row.step === 0) {
      if (!linkedBidAllowed(detail, plan.target, value)) throw conflict('关联溢价任务已变化，本次操作未提交。');
      safety?.checkOriginal(deviceId, plan, detail, matches(plan, 0, value));
      if (plan.source === 'managed') leases.checkSettings(detail, plan);
    }
    return {observedAt, value, detail};
  }

  function checkSwitch({deviceId, step}, plan, {detail, value}, proof) {
    if (plan.source !== 'managed' || isAdjustment(plan.target)) return;
    safety?.checkOriginal(deviceId, plan, detail, !!proof || matches(plan, step - 1, value) || matches(plan, step, value));
  }

  async function review(row, plan, signal) {
    const {requestId, step} = row;
    const pending = () => !safety?.underReview(requestId) && samePending(row, store.get(requestId));
    const receipt = await reviewReceipt(row, reconciliation, signal);
    if (!pending() || receipt?.state === 'missing') return;
    const stopped = stoppedOutcome(store.get(requestId), receipt?.state, receipt);
    if (stopped) {
      store.settle(requestId, step, stopped, null, undefined, receipt);
      return;
    }
    const result = await inspect(row, plan, signal);
    if (!pending()) return;
    const verified = receipt?.state === 'verified';
    if (!verified) checkSwitch(row, plan, result);
    store.observe(requestId, step, result);
    let outcome;
    try {
      outcome = await reviewOutcome(row, plan, result, receipt, reconciliation, signal);
    } finally {
      if (verified) checkSwitch(row, plan, result, outcome?.proof);
    }
    if (!outcome || !pending()) return;
    store.settle(requestId, step, outcome.state, result, outcome.proof, outcome.gateway);
  }

  async function submit(row, plan, signal, confirmParentId, step, parentUntil, proof) {
    const {requestId, deviceId, expiresAt} = row;
    const permission = permitted(row, plan, step, signal);
    if (!permission || canWrite && !canWrite(row.accountId, plan.target)) return;
    const at = now();
    const deadline = Math.min(expiresAt, deviceExpiresAt ?? Infinity, at + writeMs, parentUntil);
    const managed = plan.source === 'managed';
    let until = deadline;
    let {evidenceUntil} = permission;
    if (managed && proof.detail.settingsAt !== undefined) {
      evidenceUntil = Math.min(evidenceUntil, proof.detail.settingsAt + settingMs);
    }
    function checkTime() {
      signal.throwIfAborted();
      const time = now();
      if (!Number.isSafeInteger(time) || time < at || time >= until ||
          managed && evidenceUntil - time < gatewayMs) throw conflict('本次调控授权或证据有效期不足。');
    }
    const guard = () => {
      if (managed) {
        const bound = leases.managedGuard(deviceId, plan, evidenceUntil);
        evidenceUntil = bound.evidenceUntil;
        until = Math.min(deadline, bound.until);
      } else until = Math.min(deadline, leases.guard(deviceId, plan, evidenceUntil) ?? Infinity);
      amounts?.checkPlan(plan, now(), requestId);
      checkTime();
      return until;
    };
    function beforeCommit() {
      if (!managed) safety?.manualCommit?.(deviceId, plan);
      checkTime();
    }
    if (!store.send(requestId, store.owner, step, at, deadline, guard, beforeCommit, proof.gateway)) return;
    const sent = store.get(requestId);
    const pending = () => !safety?.underReview(requestId) && samePending(sent, store.get(requestId));
    let reply, started = false;
    try {
      const receipt = approvedReceipt(sent, confirmParentId);
      reply = await bounded(signal, sent.reviewAfter - now(), limit => {
        const input = writeInput(plan, plan.layers[step], limit);
        if (managed) checkTime();
        started = true;
        return write(input, receipt);
      });
    } catch (error) {
      if (managed && !started && !reconciliation && pending()) store.settle(requestId, sent.step, 'skipped', null);
      else await cancelPending(store, sent, reconciliation, safety?.underReview, error);
      throw error;
    }
    signal.throwIfAborted();
    if (!pending() || typeof reply?.ok !== 'boolean') return;
    if (reconciliation && !reply.ok) return cancelPending(store, sent, reconciliation, safety?.underReview, reply);
    const result = await inspect(sent, plan, signal);
    if (!pending()) return;
    checkSwitch(sent, plan, result);
    if (!reply.ok && matches(plan, step, result.value)) {
      store.settle(requestId, step + 1, step ? 'partial' : 'skipped', result);
      return;
    }
    store.observe(requestId, step + 1, result);
    if (!reply.ok) return;
    const verified = await verifyObservation(sent, result, reconciliation, signal);
    if (!verified || !pending()) return;
    if (step + 1 === plan.layers.length) {
      store.settle(requestId, step + 1, 'verified', result, undefined, verified === true ? undefined : verified);
      return;
    }
    return {result, sentAt: sent.sentAt, gateway: verified === true ? undefined : verified};
  }

  async function execute(row, plan, signal, confirmParentId) {
    if (!permitted(row, plan, 0, signal)) return;
    const original = await inspect(row, plan, signal);
    if (!matches(plan, 0, original.value)) {
      if (plan.before.activation) store.settle(row.requestId, 0, 'skipped', original);
      return;
    }
    const first = await submit(row, plan, signal, confirmParentId, 0, Infinity, original);
    if (!first) return;
    try {
      if (confirmParentId !== plan.before.projectId || now() < first.sentAt) return;
      if (first.gateway && first.gateway.attribution !== 'official') return;
      await submit(row, plan, signal, confirmParentId, 1, first.sentAt + 60_000, {...first.result, gateway: first.gateway});
    } finally {
      // 只在第二步尚未取得发送许可时按首步结案。
      store.settle(row.requestId, 1, 'partial', first.result, undefined, first.gateway);
    }
  }

  function schedule(row, plan, reviewing, confirmParentId) {
    const {requestId, deviceId, accountId} = row;
    const controller = new AbortController();
    const release = safety?.enter(requestId, controller, reviewing);
    const watch = setInterval(() => {
      try {
        access(deviceId, accountId);
        permission(deviceId, accountId, plan.source);
        if (!reviewing && plan.source === 'managed') leases.checkRoom(deviceId, accountId);
        if (!reviewing && (now() >= row.expiresAt || store.get(requestId).revokedAt !== null)) controller.abort();
      } catch {
        controller.abort();
      }
    }, 200);
    const work = () => reviewing ? review(row, plan, controller.signal) : execute(row, plan, controller.signal, confirmParentId);
    const promise = Promise.resolve().then(work)
      .catch(error => error).then(outcome => {
        store.expire(now());
        if (!reviewing) store.settle(requestId, 0, 'skipped', null);
        const result = store.get(requestId);
        if (outcome instanceof ControlCapacityError && !reviewing && !result.step && result.sentAt === null &&
            ['skipped', 'revoked'].includes(result.state)) Object.assign(result, {capacity: true, notSubmitted: true});
        if (!reviewing && plan.growth && result.state === 'skipped') leases.stopLease(plan);
        else if (!reviewing && result.state !== 'verified') leases.stopRate(plan);
        if (!reviewing && !reconciliation && result.state === 'pending' && !safety?.underReview(requestId)) {
          store.release(requestId, now());
        }
        if (closing) return ticket(result);
        const ids = access(deviceId, accountId);
        permission(deviceId, accountId, plan.source);
        if (result.sentAt !== null) {
          try {
            if (plan.source === 'managed' && result.state === 'verified') {
              refresh(deviceId, ids, [accountId], {verifiedManaged: true});
            } else refresh(deviceId, ids, [accountId]);
          } catch { /* 回执已落盘，后续采集可独立刷新快照。 */ }
        }
        return ticket(result);
      }).finally(() => {
        clearInterval(watch);
        jobs.delete(requestId);
        release?.();
      });
    jobs.set(requestId, {controller, promise, reviewing});
    return promise;
  }

  async function dispatch(deviceId, body) {
    if (closing || db.isTransaction) throw unavailable();
    store.expire(now());
    safety?.expire();
    leases.expire(now());
    if (leases.handles(body?.action)) {
      if (body.action !== 'releaseManaged' && canWrite && !canWrite(body.accountId)) {
        if (body.action === 'renewManaged') {
          permission(deviceId, body.accountId, 'managed');
          if (!leases.waitingLease(deviceId, body.accountId, body, now())) throw conflict('本次托管授权已失效。');
        }
        throw unavailable();
      }
      const result = leases.dispatch(deviceId, body);
      if (projectPolicy && body.action === 'claimManaged') result.decisionRequired = true;
      return result;
    }
    const target = validate(body);
    const {action, requestId} = body;
    if (action === 'prepare') return prepare(deviceId, body, target);
    if (action === 'history') {
      access(deviceId, body.accountId);
      const rows = store.history(deviceId, body.accountId);
      return {ok: true, rows: safety ? rows.filter(row => safety.access(deviceId, body.accountId, row.source)) : rows};
    }
    const row = store.lookup(deviceId, requestId);
    access(deviceId, row.accountId);
    const plan = JSON.parse(row.plan);
    permission(deviceId, row.accountId, plan.source);
    if (action === 'cancel') {
      if (store.revoke(now(), deviceId, requestId)) {
        jobs.get(requestId)?.controller.abort();
        leases.stopRate(plan);
      }
      if (!jobs.has(requestId) && !safety?.busy(requestId)) {
        await cancelPending(store, store.get(requestId), reconciliation, safety?.underReview).catch(() => undefined);
      }
      return ticket(store.get(requestId));
    }
    if (action === 'review') {
      if (jobs.has(requestId) || safety?.busy(requestId)) return ticket(row);
      if (row.state === 'skipped' || row.state === 'revoked') {
        const latest = await restoreStopped(store, row, reconciliation);
        access(deviceId, row.accountId);
        permission(deviceId, row.accountId, plan.source);
        return ticket(latest);
      }
      if (row.state !== 'pending' || safety?.underReview(requestId) || row.reviewAfter > now()) return ticket(row);
      return schedule(row, plan, true);
    }
    if (action !== 'commit') throw new ControlError('确认方式与本次授权不一致。');
    if (body.confirmParentId !== (plan.parentRequired ? plan.before.projectId : null)) {
      throw new ControlError('请单独确认本次需要开启的父项目完整 ID。');
    }
    if (row.state === 'checking') throw conflict('原请求正在核验，请勿重复确认。');
    if (plan.source === 'managed' && row.sentAt === null && row.state !== 'unchanged') {
      leases.check(deviceId, plan, now());
    }
    if (row.state !== 'granted') return ticket(row);
    safety?.check(deviceId, plan);
    if (row.owner !== store.owner || !store.claim(requestId, store.owner, now())) throw conflict('请重新授权。');
    return schedule(row, plan, false, body.confirmParentId);
  }

  function close() {
    if (closing) return closing;
    leases.close();
    store.stop(now(), store.owner);
    closing = Promise.allSettled([...jobs.values()].map(job => job.promise)).then(() => {});
    for (const job of jobs.values()) job.controller.abort();
    return closing;
  }

  function waitingLease(deviceId, accountId, body, at) {
    return closing ? null : leases.waitingLease(deviceId, accountId, body, at);
  }

  function leasedAccount(deviceId, at) {
    return closing ? null : leases.managedAccounts(deviceId, at)[0]?.accountId;
  }

  return {dispatch, managedAccounts, waitingLease, leasedAccount, close};
}
