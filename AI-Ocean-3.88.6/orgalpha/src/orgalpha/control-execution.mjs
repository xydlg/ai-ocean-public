import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {hasFields, isAccountId} from './server-config.mjs';
import {ControlError, planFor, requireAccess, switches, targetOf} from './control-evidence.mjs';
import {controlStore} from './control-store.mjs';

const grantFields = ['requestId', 'expiresAt', 'roomId', 'accountId', 'edition', 'id', 'enabled'];
const maxGrantMs = 60_000;

async function timed(signal, timeoutMs, operation) {
  signal.throwIfAborted();
  const timeout = new AbortController();
  const combined = AbortSignal.any([signal, timeout.signal]);
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  const {promise, reject} = Promise.withResolvers();
  const cancel = () => reject(combined.reason);
  combined.addEventListener('abort', cancel, {once: true});
  try {
    return await Promise.race([operation(combined), promise]);
  } finally {
    clearTimeout(timer);
    combined.removeEventListener('abort', cancel);
  }
}

function expected({before, layers, identity}, step) {
  const value = {...before};
  for (const layer of layers.slice(0, step)) {
    if (layer === 'project' && identity.edition === 'marketing') value.parentEnabled = identity.enabled;
    else value.enabled = identity.enabled;
  }
  return value;
}

function summary(row) {
  const {requestId, state, step, sentAt, observedAt, expiresAt, revokedAt} = row;
  return {requestId, state, step, sentAt, observedAt, expiresAt, revokedAt};
}

export function createIsolatedControl({environment, db, now, snapshot, refresh, allowedIdsFor, api,
  timeoutMs = 8_000}) {
  if (environment !== 'isolated' || ![now, snapshot, refresh, allowedIdsFor].every(fn => typeof fn === 'function') ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxGrantMs) {
    throw new ControlError('执行器仅供显式授权的隔离环境使用。');
  }
  const store = controlStore(db);
  const owner = randomUUID();
  const jobs = new Map();
  let closing;

  function access(deviceId, accountId) {
    if (closing) throw new ControlError('隔离执行器已关闭。');
    const ids = allowedIdsFor(deviceId);
    requireAccess(deviceId, ids, accountId);
    return ids;
  }

  function lookup(deviceId, requestId) {
    if (closing) throw new ControlError('隔离执行器已关闭。');
    if (!isAccountId(requestId)) throw new ControlError('请求号无效。');
    store.expire(now());
    const row = store.get(requestId);
    if (!row || row.deviceId !== deviceId) throw new ControlError('当前设备没有该请求。');
    try { access(deviceId, row.accountId); }
    catch (error) {
      revoke(deviceId, requestId);
      throw error;
    }
    return row;
  }

  function currentPlan(deviceId, target) {
    const ids = access(deviceId, target.accountId);
    return planFor(snapshot(deviceId, ids, target.accountId), target, now());
  }

  function authorize(deviceId, input) {
    if (!hasFields(input, grantFields, ['parentId']) || !isAccountId(input.requestId)) {
      throw new ControlError('逐笔调控授权字段无效。');
    }
    const {requestId, expiresAt, parentId} = input;
    const target = targetOf(input);
    const plan = currentPlan(deviceId, target);
    if (typeof api?.read !== 'function' || typeof api?.write !== 'function') {
      throw new ControlError('该调控路径未配置隔离执行器。');
    }
    const needsParent = target.edition === 'marketing' && plan.layers.includes('project');
    if (needsParent ? parentId !== plan.identity.projectId : parentId !== undefined) {
      throw new ControlError('仅在需要开启标准版父项目时，须明确授权该父项目的完整 ID。');
    }
    const at = now();
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= at || expiresAt - at > maxGrantMs) {
      throw new ControlError('本次授权须在未来 60 秒内到期。');
    }
    store.reserve(requestId, deviceId, owner, plan, at, expiresAt);
    return summary(store.get(requestId));
  }

  function revoke(deviceId, requestId) {
    if (closing || !isAccountId(requestId)) return false;
    const changed = store.revoke(now(), deviceId, requestId);
    if (changed) jobs.get(requestId)?.controller.abort();
    return changed;
  }

  async function inspect(driver, signal, deviceId, row, plan) {
    const {requestId, accountId} = row;
    access(deviceId, accountId);
    const start = now();
    const scope = {...plan.identity, requestId};
    delete scope.enabled;
    const result = await timed(signal, timeoutMs, signal => driver.read({...scope, signal}));
    signal.throwIfAborted();
    access(deviceId, accountId);
    const observedAt = result?.observedAt;
    if (result?.company !== 'orgalpha' || result.accountId !== accountId || !Number.isSafeInteger(observedAt) ||
        observedAt < start || observedAt > now()) throw new ControlError('独立回读的来源、户号或时点无效。');
    return {observedAt, value: switches(result.detail, plan.identity)};
  }

  function permitted(row, plan, step) {
    if (row.expiresAt <= now() || store.get(row.requestId)?.revokedAt !== null) return false;
    const live = currentPlan(row.deviceId, targetOf(plan.identity));
    return equal(live.identity, plan.identity) &&
      (equal(live.before, plan.before) || equal(live.before, expected(plan, step)));
  }

  async function apply(driver, signal, row, plan) {
    const {requestId, deviceId, expiresAt} = row;
    if (typeof driver?.write !== 'function' || !permitted(row, plan, 0)) return;
    let observation = await inspect(driver, signal, deviceId, row, plan);
    if (!equal(observation.value, plan.before)) return;
    if (!plan.layers.length) {
      store.settle(requestId, 0, 'unchanged', observation);
      return;
    }
    for (const [step, layer] of plan.layers.entries()) {
      if (!permitted(row, plan, step)) return;
      signal.throwIfAborted();
      const at = now();
      const deadline = Math.min(expiresAt, at + timeoutMs);
      if (!store.send(requestId, owner, step, at, deadline)) return;
      const reply = await timed(signal, deadline - at, signal => driver.write({
        ...plan.identity, layer, requestId, expected: !plan.identity.enabled, expiresAt: deadline, signal,
      }));
      if (now() >= deadline) return;
      observation = await inspect(driver, signal, deviceId, row, plan);
      if (!equal(observation.value, expected(plan, step + 1))) return;
      const last = step + 1 === plan.layers.length;
      if (last || reply?.ok !== true) {
        store.settle(requestId, step + 1, last ? 'verified' : 'partial', observation);
        return;
      }
    }
  }

  async function reconcile(driver, signal, deviceId, row, plan) {
    const result = await inspect(driver, signal, deviceId, row, plan);
    if (equal(result.value, expected(plan, row.step))) {
      store.settle(row.requestId, row.step, row.step === plan.layers.length ? 'verified' : 'partial', result);
    }
  }

  function schedule(deviceId, row, reviewing) {
    const {requestId, accountId} = row;
    const plan = JSON.parse(row.plan);
    const controller = new AbortController();
    const work = (driver, signal) => reviewing ? reconcile(driver, signal, deviceId, row, plan) : apply(driver, signal, row, plan);
    const key = reviewing ? 'review-' + requestId : requestId;
    if (jobs.has(key)) return jobs.get(key).promise;
    const expiry = reviewing ? null : setTimeout(() => controller.abort(), Math.max(0, row.expiresAt - now()));
    const promise = Promise.resolve().then(async () => {
      try {
        controller.signal.throwIfAborted();
        access(deviceId, accountId);
        await work(api, controller.signal);
      } catch {
        // 仅凭持久化的发送状态区分提交前中断和未决回执。
      } finally {
        clearTimeout(expiry);
        jobs.delete(key);
        store.expire(now());
        if (!reviewing) store.settle(requestId, 0, 'skipped', null);
      }
      const result = store.get(requestId);
      if (!closing && result.step > 0) {
        try { refresh(deviceId, access(deviceId, accountId), [accountId]); }
        catch { /* 刷新失败保留原回执。 */ }
      }
      return summary(result);
    });
    jobs.set(key, {controller, promise});
    return promise;
  }

  async function execute(deviceId, requestId) {
    const row = lookup(deviceId, requestId);
    if (row.state !== 'granted') return summary(row);
    if (row.owner !== owner) throw new ControlError('重启后需要重新授权。');
    if (!store.claim(requestId, owner, now())) return summary(store.get(requestId));
    return schedule(deviceId, row, false);
  }

  async function review(deviceId, accountId) {
    access(deviceId, accountId);
    const row = store.active(accountId);
    if (row?.state !== 'pending') return null;
    const result = row.reviewAfter > now() || jobs.has(row.requestId)
      ? summary(row) : await schedule(deviceId, row, true);
    access(deviceId, accountId);
    return row.deviceId === deviceId ? result : {state: result.state, observedAt: result.observedAt};
  }

  function close() {
    if (closing) return closing;
    store.stop(now(), owner);
    closing = Promise.allSettled([...jobs.values()].map(job => job.promise)).then(() => {});
    for (const {controller} of jobs.values()) controller.abort();
    return closing;
  }

  return {authorize, execute, receipt: (deviceId, key) => summary(lookup(deviceId, key)), revoke, review, close};
}
