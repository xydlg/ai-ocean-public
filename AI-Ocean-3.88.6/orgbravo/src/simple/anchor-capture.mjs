import {companies} from '../dashboard/company-accounts.mjs';
import {isCount,isId} from '../dashboard/managed-action-policy.mjs';
import {collectionHealth} from './collection-health.mjs';
import {reportRetryDelayMs} from './report-retry.mjs';
import {rawStandard} from './switch-observation.mjs';

const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const formats = {api: 'oceanengine-api', browser: 'oceanengine-browser'};
const readers = {api: 'captureApi', browser: 'captureBrowser'};
const maxTimerMs = 2_147_483_647;
const remoteClockSkewMs = 5_000;
const denied = () => Object.assign(new Error('当前企业未授权该广告账户'), {status: 403});
const issue = error => String(error?.message || '读取失败').slice(0, 360);
const time = value => isCount(value) && value <= 8.64e15;
const scope = value => companies.includes(value?.company) && isId(value.accountId);
const blank = () => ({data: null, error: null, loading: false, updatedAt: null});
const isDenied = error => [401, 403].includes(error?.status);
const hasWork = (lane, account) => lane.kind === 'browser'
  ? account.browserMode !== 'off' || account.browserRefresh === 'queued' : account.localApi;
const browserMode = ({browserEnabled = true, browserOpeningOnly = false}) =>
  browserEnabled ? (browserOpeningOnly ? 'opening' : 'full') : 'off';

function duration(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maxTimerMs) throw new TypeError('采集时间配置无效');
  return value;
}

function retryDelay(error) {
  if (error?.status !== 429) return 0;
  const seconds = Number(error.retryAfter);
  return Math.min(99_999, Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000;
}

function frameIssue(frame, account, kind, now, startedAt) {
  if (frame?.source !== formats[kind] || frame.company !== account.company || frame.accountId !== account.accountId) {
    return '采集回执的来源、企业或完整户号不符';
  }
  const {sampledAt, completedAt, statDate} = frame;
  if (typeof statDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(statDate) ||
      !time(sampledAt) || !time(completedAt) || sampledAt > completedAt ||
      completedAt > now + (startedAt === undefined ? remoteClockSkewMs : 0) ||
      calendar.format(sampledAt) !== statDate || calendar.format(completedAt) !== statDate ||
      calendar.format(now) !== statDate || (startedAt !== undefined && sampledAt < startedAt)) {
    return '采集回执的时间或北京时间统计日不符';
  }
  if (kind === 'api' && ['browserEditions', 'inventory', 'liveSession', rawStandard].some(key => Object.hasOwn(frame, key))) {
    return 'API 采集回执含有浏览器专用数据';
  }
  return null;
}

/**
 * One scheduler for all authorized accounts. Supply the readers from data.mjs.
 * setAccounts replaces the authorized bindings. Change bindingGeneration when
 * the same account is reassigned. In the initial nonempty list, a persisted
 * boundAt in epoch ms allows today's remote samples from before startup.
 * A binding with browserEnabled false only runs a browser read on refresh(scope).
 * With browserOpeningOnly true, scheduled reads only capture opening evidence.
 * Switching browser modes cancels the in-flight browser read for that binding.
 * browserSessionManaged enables releaseBrowser for retired workspaces owned by a session.
 * With apiEnabled false, useLocalApi(scope) can opt specific accounts back
 * into local API polling. Those accounts use the same API slots and cooldown.
 * wantsManagedFunnel(scope) can enable funnel reads for that account's full browser mode.
 * onFrame receives the original frame and {signal}; check it before any
 * deferred write. Readers must honor the signal and settle to release a slot.
 * onDenied is notified after the binding is blocked and both readings clear.
 * onApiGap synchronously invalidates local API continuity after a missed capture.
 * close also closes the supplied sources.
 */
export function createAnchorCapture({sources, onFrame, onDenied, onApiGap, clock = Date.now, apiEnabled = true, useLocalApi,
  wantsManagedFunnel, apiConcurrency = 2, browserConcurrency = 1, intervals = {}, timeouts = {},
  maxBackoffMs = 300_000, closeTimeoutMs = 5_000} = {}) {
  if (typeof apiEnabled !== 'boolean') throw new TypeError('本机 API 开关须为布尔值');
  if (useLocalApi !== undefined && typeof useLocalApi !== 'function') throw new TypeError('本机 API 选户条件须为函数');
  if (wantsManagedFunnel !== undefined && typeof wantsManagedFunnel !== 'function') throw new TypeError('托管五维采集条件须为函数');
  if (typeof sources?.captureBrowser !== 'function' || ((apiEnabled || useLocalApi) && typeof sources.captureApi !== 'function') ||
      typeof onFrame !== 'function') throw new TypeError('需要采集来源及回执处理函数');
  if (onDenied !== undefined && typeof onDenied !== 'function') throw new TypeError('失权通知须为函数');
  if (onApiGap !== undefined && typeof onApiGap !== 'function') throw new TypeError('API 采集缺口通知须为函数');
  duration(maxBackoffMs);
  duration(closeTimeoutMs);
  const makeLane = (kind, limit, interval, timeout) => {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('采集并发数须为正整数');
    return {kind, limit, interval: duration(interval), timeout: duration(timeout),
      active: new Map(), throttledUntil: 0, timer: undefined};
  };
  const apiLane = makeLane('api', apiConcurrency, intervals.api ?? 60_000, timeouts.api ?? 270_000);
  const browserLane = makeLane('browser', browserConcurrency, intervals.browser ?? 10_000, timeouts.browser ?? 1_500_000);
  const lanes = [apiLane, browserLane];
  const pumpAll = () => lanes.forEach(pump);
  const retirements = new Map();
  const retiring = new Set();
  const busyRooms = new Set();
  let accounts = new Map(), order = 0, initialized = false, closed = false, closePromise;
  const find = target => {
    const account = accounts.get(target?.accountId);
    return account?.company === target?.company ? account : undefined;
  };

  const canRetire = accountId => {
    const account = accounts.get(accountId);
    return !account || account.revoked || account.browserMode === 'off' && !account.browserRefresh;
  };

  const retirementKey = job => JSON.stringify([job.anchorId ?? null, job.company, job.accountId]);
  const roomIdle = anchorId => anchorId && ![...accounts.values()].some(account =>
    account.anchorId === anchorId && !canRetire(account.accountId));

  function cancelResumedRetirements() {
    for (const job of retiring) {
      if (job.releaseRoom && !roomIdle(job.anchorId) || job.releaseLegacy && !canRetire(job.accountId)) {
        job.controller.abort();
      }
    }
  }

  function queueRetirement(account) {
    if ((account.browserSessionManaged || account.anchorId) && typeof sources.releaseBrowser === 'function') {
      const {company, accountId, anchorId, anchorName} = account;
      const key = retirementKey(account);
      if (!retirements.has(key)) retirements.set(key, {company, accountId, anchorId, anchor: anchorName, dueAt: clock(), attempt: 0});
    }
  }

  function retire(job) {
    const {company, accountId, anchorId, anchor, attempt} = job;
    if (anchorId) busyRooms.add(anchorId);
    const release = {anchorId, accountId, controller: new AbortController(),
      releaseRoom: Boolean(roomIdle(anchorId)), releaseLegacy: canRetire(accountId)};
    retiring.add(release);
    const eligible = () => canRetire(accountId) || roomIdle(anchorId);
    const work = Promise.resolve().then(() => {
      if (!closed && !release.controller.signal.aborted && eligible()) {
        return sources.releaseBrowser({company, accountId, signal: AbortSignal.any([release.controller.signal, AbortSignal.timeout(25_000)]),
          ...(anchorId && {anchorId, anchor, releaseRoom: release.releaseRoom, canReleaseRoom: () => !closed && roomIdle(anchorId),
            releaseLegacy: release.releaseLegacy, canReleaseLegacy: () => !closed && canRetire(accountId)})});
      }
    }).catch(() => {
      if (!closed && attempt < 2 && eligible()) {
        retirements.set(retirementKey(job), {...job, dueAt: clock() + 1000 * (attempt + 1), attempt: attempt + 1});
      }
    }).finally(() => {
      retiring.delete(release);
      if (anchorId) busyRooms.delete(anchorId);
      browserLane.active.delete(accountId);
      pump(browserLane);
    });
    // A new live read for this account waits for the old retirement to settle.
    browserLane.active.set(accountId, work);
  }

  function schedule(reading, dueAt) {
    reading.dueAt = dueAt;
    reading.order = ++order;
  }

  function binding(target, now, localApi) {
    const {company, accountId, bindingGeneration, boundAt} = target;
    const reading = () => ({...blank(), dueAt: now, order: ++order, retryAt: 0, failures: 0, lastSample: -1});
    return {company, accountId, bindingGeneration, boundAt, localApi, apiGapAt: localApi ? now : null,
      // A grant added after startup must exclude prior reads even after an intervening removal.
      remoteFloor: initialized ? now + 1 : boundAt ?? now,
      authRetryAt: 0, revoked: false, controller: new AbortController(),
      browserMode: browserMode(target), browserRefresh: null, browserController: new AbortController(),
      api: reading(), browser: reading()};
  }

  function flushApiGap(account) {
    if (account.apiGapAt === null) return;
    onApiGap?.({company: account.company, accountId: account.accountId}, account.apiGapAt);
    account.apiGapAt = null;
  }

  function markApiGap(account, at) {
    if (!account.localApi || !onApiGap) return;
    account.apiGapAt = at;
    try { flushApiGap(account); }
    catch { /* Retry before admitting another local API reading. */ }
  }

  function fail(lane, account, error, {authorization = true, delay = retryDelay(error), received = false} = {}) {
    const now = clock();
    const reading = account[lane.kind], message = issue(error);
    const base = Math.min(Math.max(maxBackoffMs, lane.interval), lane.interval * 2 ** Math.min(++reading.failures, 20));
    const retryAt = now + Math.max(base, delay);
    if (delay) lane.throttledUntil = Math.max(lane.throttledUntil, now + delay);
    const accessLost = authorization && (isDenied(error) || error?.fatalAuth === true);
    if (!received && (lane.kind === 'api' || accessLost)) markApiGap(account, now);
    if (accessLost) {
      const before = account.controller;
      account.controller = new AbortController();
      account.revoked = isDenied(error);
      account.authRetryAt = retryAt;
      account.browserRefresh = null;
      for (const {kind} of lanes) {
        const state = account[kind];
        Object.assign(state, blank(), {error: message, retryAt, stale: false, lastAvailable: null});
        schedule(state, retryAt);
      }
      before.abort();
      if (account.revoked) queueRetirement(account);
      if (account.revoked && onDenied) {
        try {
          void Promise.resolve(onDenied({company: account.company, accountId: account.accountId})).catch(() => {});
        } catch { /* The readings were already cleared. */ }
      }
      return;
    }
    Object.assign(reading, {error: message, retryAt, stale: !received && Boolean(reading.data)});
    schedule(reading, retryAt);
  }

  function pump(lane) {
    clearTimeout(lane.timer);
    if (closed || lane.active.size >= lane.limit) return;
    const {kind} = lane, now = clock();
    let wakeAt = Infinity;
    if (kind === 'browser') {
      for (const [key, job] of retirements) {
        if (!canRetire(job.accountId) && !roomIdle(job.anchorId)) retirements.delete(key);
        else if (!lane.active.has(job.accountId) && !busyRooms.has(job.anchorId)) {
          if (job.dueAt > now) wakeAt = Math.min(wakeAt, job.dueAt);
          else {
            retirements.delete(key);
            retire(job);
            if (lane.active.size >= lane.limit) return;
          }
        }
      }
    }
    const queue = [...accounts.values()].filter(account => hasWork(lane, account) && !account.revoked && !lane.active.has(account.accountId))
      .sort((a, b) => a[kind].dueAt - b[kind].dueAt || a[kind].order - b[kind].order);
    for (const account of queue) {
      if (kind === 'browser' && busyRooms.has(account.anchorId)) continue;
      const dueAt = Math.max(account[kind].dueAt, lane.throttledUntil);
      if (lane.active.size >= lane.limit) return;
      if (dueAt > now) {
        wakeAt = Math.min(wakeAt, dueAt);
        break;
      }
      void run(lane, account);
    }
    if (wakeAt < Infinity) {
      lane.timer = setTimeout(() => pump(lane), Math.min(wakeAt - now, maxTimerMs));
      lane.timer.unref?.();
    }
  }

  function run(lane, account, incoming) {
    const {kind} = lane, {company, accountId} = account;
    if (kind === 'browser' && account.anchorId) busyRooms.add(account.anchorId);
    const grant = account.controller.signal;
    const browserGrant = kind === 'browser' ? account.browserController.signal : null;
    const deadline = new AbortController();
    const signal = AbortSignal.any(browserGrant ? [grant, browserGrant, deadline.signal] : [grant, deadline.signal]);
    const reading = account[kind];
    const recoverMissingSpace = kind === 'browser' && account.browserRefresh === 'queued';
    if (recoverMissingSpace) account.browserRefresh = 'running';
    reading.loading = true;
    const timer = setTimeout(() => {
      const error = Object.assign(new Error('本轮采集超过时限'), {status: 504});
      if (reading.preview) {
        const {pendingEdition, browserEditions, ...frame} = reading.preview;
        reading.data = {...frame, browserEditions: {standard: browserEditions.standard, [pendingEdition]: {
          status: 'error', error: '标准版读取超过本轮时限', capturedAt: null, projects: [], projectCount: null
        }}, collectionStatus: 'partial'};
        reading.updatedAt = frame.completedAt;
        reading.lastAvailable = {data: reading.data, updatedAt: frame.completedAt};
      }
      fail(lane, account, error);
      reading.loading = false;
      deadline.abort(error);
    }, lane.timeout);
    timer.unref?.();
    const clearDeadline = () => clearTimeout(timer);
    signal.addEventListener('abort', clearDeadline, {once: true});
    let handlingFrame = false;
    const work = Promise.resolve().then(async () => {
      if (signal.aborted) return false;
      try {
        const options = {company, accountId, signal,
          ...(kind === 'browser' && account.anchorId && {anchorId: account.anchorId}),
          ...(kind === 'browser' && account.anchorName !== undefined && {anchorName: account.anchorName}),
          ...(kind === 'browser' && account.browserSessionManaged && {sessionManaged: true}),
          ...(kind === 'browser' && account.browserMode === 'opening' && !recoverMissingSpace && {openingOnly: true}),
          ...(recoverMissingSpace && {recoverMissingSpace: true}),
          ...(kind === 'browser' && account.browserMode === 'full' &&
            wantsManagedFunnel?.({company, accountId}) === true && {includeFunnel: true})};
        const startedAt = incoming ? undefined : clock();
        if (kind === 'browser' && account.anchorId) {
          options.onSmartRead = frame => {
            if (signal.aborted || !reading.loading || frameIssue(frame, account, kind, clock(), startedAt)) return;
            const previous = reading.data?.statDate === frame.statDate && reading.data.browserEditions?.marketing;
            reading.preview = previous?.capturedAt ? {...frame, browserEditions: {...frame.browserEditions, marketing: previous}} : frame;
          };
        }
        if (kind === 'api' && !incoming) flushApiGap(account);
        if (incoming && typeof sources.checkAccess === 'function') {
          const allowed = await sources.checkAccess(options);
          signal.throwIfAborted();
          if (allowed === false) {
            fail(lane, account, denied());
            return false;
          }
          if (allowed !== true) throw Object.assign(new Error('暂未核实该户的回放权限'), {status: 503, fatalAuth: true});
        }
        const frame = incoming ?? await sources[readers[kind]](options);
        signal.throwIfAborted();
        const problem = frameIssue(frame, account, kind, clock(), startedAt);
        if (problem && !incoming) throw new Error(problem);
        if (problem || frame.sampledAt <= reading.lastSample || (incoming && frame.sampledAt < account.remoteFloor)) return false;
        const delay = kind === 'api' ? reportRetryDelayMs(frame) : 0;
        const limitedUntil = !incoming && delay ? frame.completedAt + delay : 0;
        lane.throttledUntil = Math.max(lane.throttledUntil, limitedUntil);
        handlingFrame = true;
        await onFrame(frame, {signal});
        signal.throwIfAborted();
        reading.data = frame;
        reading.updatedAt = frame.completedAt;
        reading.lastSample = frame.sampledAt;
        reading.stale = false;
        const {status} = collectionHealth(frame);
        if (['ok', 'partial', 'empty'].includes(status)) reading.lastAvailable = {data: frame, updatedAt: frame.completedAt};
        else if (reading.lastAvailable?.data.statDate !== frame.statDate) reading.lastAvailable = null;
        if (delay || frame.collectionStatus === 'error') {
          const error = new Error(frame.error || (delay ? '报表请求过于频繁' : '本轮各项读取均失败'));
          fail(lane, account, error, {authorization: false, received: true, delay: Math.max(0, limitedUntil - clock())});
        } else {
          Object.assign(reading, {error: null, failures: 0, retryAt: 0});
          schedule(reading, clock() + lane.interval);
        }
        return true;
      } catch (error) {
        if (grant.aborted || browserGrant?.aborted) return false;
        if (!deadline.signal.aborted) {
          fail(lane, account, error, {authorization: !handlingFrame, delay: handlingFrame ? 0 : retryDelay(error)});
        }
        if (incoming && (handlingFrame || !isDenied(error))) throw error;
        return false;
      }
    }).finally(() => {
      delete reading.preview;
      signal.removeEventListener('abort', clearDeadline);
      clearDeadline();
      if (kind === 'browser' && account.anchorId) busyRooms.delete(account.anchorId);
      lane.active.delete(accountId);
      if (!signal.aborted) reading.loading = false;
      // Discarded duplicate local receipts still wait for the normal interval.
      if (!incoming && !signal.aborted && reading.dueAt <= clock()) schedule(reading, clock() + lane.interval);
      if (browserGrant && !grant.aborted) {
        if (recoverMissingSpace && !browserGrant.aborted) account.browserRefresh = null;
        const dueAt = Math.max(clock(), reading.retryAt);
        if (account.browserRefresh === 'queued' && dueAt < reading.dueAt) schedule(reading, dueAt);
      }
      if (browserGrant && canRetire(accountId)) queueRetirement(account);
      pumpAll();
    });
    lane.active.set(accountId, work);
    return work;
  }

  function setAccounts(targets) {
    if (closed) return;
    if (!Array.isArray(targets)) throw new TypeError('需要已授权账户列表');
    const now = clock(), next = new Map();
    for (const target of targets) {
      if (!scope(target)) throw new TypeError('需要企业及完整的数字广告户号');
      const {company, accountId, bindingGeneration, boundAt, anchorId, anchorName,
        browserEnabled = true, browserOpeningOnly = false, browserSessionManaged = false} = target;
      if (boundAt !== undefined && (!time(boundAt) || boundAt > now)) throw new TypeError('账户绑定时间无效');
      if (anchorId !== undefined && (typeof anchorId !== 'string' || !anchorId.trim() || /\p{Cc}/u.test(anchorId))) {
        throw new TypeError('主播工作区缺少有效的主播 ID');
      }
      if (anchorName !== undefined && (typeof anchorName !== 'string' || !anchorName.trim() || /\p{Cc}/u.test(anchorName))) {
        throw new TypeError('主播名称须为非空的单行文字');
      }
      if (bindingGeneration !== undefined && typeof bindingGeneration !== 'string' && !Number.isSafeInteger(bindingGeneration)) {
        throw new TypeError('账户绑定版本无效');
      }
      if ([browserEnabled, browserOpeningOnly, browserSessionManaged].some(value => typeof value !== 'boolean')) {
        throw new TypeError('浏览器采集开关须为布尔值');
      }
      if (next.has(accountId)) throw new TypeError('同一广告户只能有一份授权绑定');
      const localApi = apiEnabled || useLocalApi?.({company, accountId}) === true;
      const old = accounts.get(accountId);
      const same = old && !old.revoked && old.company === company && old.localApi === localApi &&
        old.bindingGeneration === bindingGeneration && old.boundAt === boundAt && old.anchorId === anchorId;
      next.set(accountId, same ? old : binding(target, now, localApi));
    }
    const before = accounts;
    accounts = next;
    initialized ||= next.size > 0;
    for (const target of targets) {
      const account = next.get(target.accountId);
      const mode = browserMode(target);
      const needsRetirement = mode === 'off' && (!account.browserSessionManaged || mode !== account.browserMode);
      account.anchorId = target.anchorId;
      account.anchorName = target.anchorName;
      account.browserSessionManaged = target.browserSessionManaged === true;
      if (needsRetirement) queueRetirement(account);
      if (account.browserMode === mode) continue;
      const previous = account.browserController;
      account.browserMode = mode;
      account.browserController = new AbortController();
      account.browserRefresh = null;
      account.browser.loading = false;
      if (mode !== 'off') schedule(account.browser, Math.max(now, account.browser.retryAt));
      previous.abort();
    }
    for (const [id, account] of before) {
      if (next.get(id) !== account) {
        markApiGap(account, now);
        account.controller.abort();
        queueRetirement(account);
      }
    }
    cancelResumedRetirements();
    pumpAll();
  }

  function read(target, {includeProgress = false} = {}) {
    const account = find(target), today = calendar.format(clock());
    const view = reading => {
      if (!reading) return blank();
      if (includeProgress && reading.loading && reading.preview?.statDate === today) {
        return {data: reading.preview, updatedAt: reading.preview.completedAt, loading: true, error: null};
      }
      const {data, updatedAt, error, loading, lastAvailable} = reading;
      if (data?.statDate !== today) return {...blank(), error, loading};
      return {data, updatedAt, error, loading, ...(reading.stale && {stale: true}),
        ...(lastAvailable?.data.statDate === today && lastAvailable.data !== data && {lastAvailable})};
    };
    return {api: view(account?.api), browser: view(account?.browser)};
  }

  function refresh(target) {
    if (closed) return;
    const selected = target === undefined ? accounts.values() : [find(target)];
    const now = clock();
    for (const account of selected) {
      if (!account || account.revoked) continue;
      if (target !== undefined && account.browserRefresh !== 'running') account.browserRefresh = 'queued';
      for (const lane of lanes) {
        const reading = account[lane.kind];
        const dueAt = Math.max(now, reading.retryAt);
        const queued = lane.kind === 'browser' && account.browserRefresh === 'queued';
        if (hasWork(lane, account) && (!lane.active.has(account.accountId) || queued) && dueAt < reading.dueAt) schedule(reading, dueAt);
      }
    }
    cancelResumedRetirements();
    pumpAll();
  }

  // The authenticated bridge awaits this method before acknowledging its cursor.
  // False means the frame was out of scope, invalid or superseded. A transient
  // access, capacity or onFrame failure rejects so the bridge can retry.
  async function ingest(frame) {
    const account = find(frame), now = clock();
    if (!account || account.revoked || (!apiEnabled && account.localApi) || frameIssue(frame, account, 'api', now) ||
        frame.sampledAt < account.remoteFloor || frame.sampledAt <= account.api.lastSample) return false;
    if (apiLane.active.has(account.accountId) || apiLane.active.size >= apiLane.limit || account.authRetryAt > now) {
      throw Object.assign(new Error('API 回执暂时无法处理，请稍后重试'), {status: 503});
    }
    return run(apiLane, account, frame);
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    for (const job of retiring) job.controller.abort();
    for (const account of accounts.values()) {
      markApiGap(account, clock());
      account.controller.abort();
    }
    accounts.clear();
    const pending = [Promise.resolve().then(() => sources.close?.())];
    for (const lane of lanes) {
      clearTimeout(lane.timer);
      pending.push(...lane.active.values());
    }
    let timer;
    closePromise = Promise.race([Promise.allSettled(pending),
      new Promise(resolve => { timer = setTimeout(resolve, closeTimeoutMs); }),
    ]).then(() => undefined).finally(() => clearTimeout(timer));
    return closePromise;
  }

  return {setAccounts, read, refresh, ingest, close};
}
