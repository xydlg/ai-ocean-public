import {setImmediate} from 'node:timers/promises';
import {OceanDeadlineError, checkReadLimit, isOceanLogPath, oceanLogPaths, oceanPaths, oceanReadPaths} from './ocean-data.mjs';

const scopedPaths = new Set([
  oceanPaths.standard, oceanPaths.marketing, oceanPaths.parents, oceanPaths.tools, oceanPaths.audience,
  oceanPaths.rooms, oceanPaths.awemes, oceanPaths.costs, ...Object.values(oceanLogPaths),
]);
const roomRecoveryMs = 60_000;
const accountHistoryMs = 86_400_000;
const logPriority = 0;
const supplementPriority = 1;
const corePriority = 2;
const controlPriority = 3;

export class OceanRequestTimeout extends Error {}

export class OceanRateLimitError extends Error {
  constructor(kind, code, retryAfterMs, cooldownScope, cooldownPath) {
    super('巨量引擎只读请求受限（' + code + '）');
    this.kind = kind;
    this.code = code;
    this.statusCode = 429;
    this.retryAfterMs = retryAfterMs;
    if (cooldownScope) this.cooldownScope = cooldownScope;
    if (cooldownScope === 'readPath' || cooldownScope === 'readAccount') this.cooldownPath = cooldownPath;
  }
}

function pathScope(path, byAccount) {
  if (path === oceanPaths.report) return byAccount ? 'reportAccount' : 'report';
  if (!scopedPaths.has(path) || byAccount && path === oceanPaths.costs) return undefined;
  return byAccount ? 'readAccount' : 'readPath';
}

export function readLimit(path, accountId, code, headers) {
  let scope;
  if (code === 40100 || code === 40110) scope = pathScope(path, false);
  if (code === 40130 && accountId) scope = pathScope(path, true);
  return new OceanRateLimitError('business', code, readRetryDelay(headers), scope, path);
}

function seconds(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/u.test(value)) return 0;
  const ms = Math.ceil(Number(value) * 1000);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
}

export function readRetryDelay(headers) {
  const retryAfter = typeof headers === 'string' ? headers : headers?.['retry-after'];
  const date = /^[a-z]{3,9}, /iu.test(retryAfter) ? Date.parse(retryAfter) - Date.now() : 0;
  const delay = Math.max(seconds(retryAfter), seconds(headers?.['x-ratelimit-retryin']), Number.isFinite(date) ? date : 0);
  if (delay > 0) return delay;
  return headers?.['x-ratelimit-dimension']?.trim().toLowerCase() === 'developer_qpm' ? 300_000 : 15_000;
}

export function retryDelay(value) {
  const delay = typeof value === 'string' && /^\d+$/u.test(value)
    ? Number(value) * 1000 : Date.parse(value ?? '') - Date.now();
  return Number.isFinite(delay) && delay > 0 ? Math.min(60_000, delay) : 15_000;
}

function pace(base) {
  return {base, interval: base, started: -Infinity, until: 0, limitedAt: 0, successes: 0, recoverAt: null, repeated: false};
}

function slowDown(rate, now, until, repeatWindowMs) {
  if (now >= rate.until) {
    rate.repeated = rate.until > 0 && now - rate.until < repeatWindowMs;
    rate.interval = rate.repeated ? rate.base * 4 : Math.min(rate.base * 4, rate.interval * 2);
  }
  rate.successes = 0;
  rate.limitedAt = now;
  rate.until = Math.max(rate.until, until);
  rate.recoverAt = null;
}

function completed(rate, started, success, rooms) {
  if (rate.interval === rate.base || started <= rate.limitedAt) return;
  if (rooms && success) rate.recoverAt ??= performance.now() + roomRecoveryMs;
  rate.successes = success ? rate.successes + 1 : 0;
  if (rate.successes === 8) {
    const minimum = rooms && performance.now() < rate.recoverAt ? Math.ceil(rate.base * 1.5) : rate.base;
    rate.interval = Math.max(minimum, rate.interval / 2);
    rate.successes = 0;
    return rate.interval === rate.base;
  }
}

function retryAt(until, now, at) {
  return until > now ? at + Math.ceil(until - now) : null;
}

function createPathRate(path, base, accountBase, repeatWindowMs) {
  const rate = pace(base);
  const accounts = new Map();
  const recent = [];
  const counts = {requests: 0, cooldownRejected: 0, limited: 0, lastCode: null, lastLimitedAt: null,
    queueTimeouts: 0, requestTimeouts: 0, cancelled: 0, directoryChanges: 0};
  const limitsByCode = {40100: 0, 40110: 0, 40130: 0, 429: 0, other: 0};
  let recoveredAt = 0, globalUntil = 0;

  function pruneRecent(now) {
    while (recent[0] <= now - 60_000) recent.shift();
  }

  function holdUntil(entry) {
    const protect = entry === rate ? path === oceanPaths.standard : path === oceanPaths.report;
    return protect && entry?.repeated ? entry.until + repeatWindowMs : 0;
  }

  function pathInterval() {
    const recovering = performance.now() < holdUntil(rate);
    return recovering ? Math.max(rate.interval, 2 * base) : rate.interval;
  }

  function intervalMs(id) {
    if (!id) return pathInterval();
    const account = accounts.get(id);
    const recovering = performance.now() < holdUntil(account);
    return Math.max(pathInterval(), account?.interval ?? accountBase, recovering ? accountBase * 2 : 0);
  }

  function accountRate(id) {
    if (!accounts.has(id)) accounts.set(id, {...pace(accountBase), active: 0});
    return accounts.get(id);
  }

  return {
    intervalMs,
    eligible(id) {
      const account = accounts.get(id);
      if (path === oceanPaths.report && account?.active) return Infinity;
      return Math.max(rate.started + pathInterval(), account ? account.started + intervalMs(id) : -Infinity);
    },
    begin(id, approvedAt) {
      const started = performance.now();
      counts.requests++;
      pruneRecent(started);
      recent.push(started);
      rate.started = started;
      const single = id && (pathScope(path, true) || path === oceanPaths.reportConfig);
      const account = single ? accountRate(id) : null;
      if (account) {
        account.started = started;
        account.active++;
      }
      return success => {
        if (globalUntil && success && approvedAt >= globalUntil) {
          globalUntil = 0;
          recoveredAt = Math.max(recoveredAt, performance.now());
        }
        if (completed(rate, approvedAt, success, path === oceanPaths.rooms)) {
          recoveredAt = Math.max(recoveredAt, performance.now(), holdUntil(rate));
        }
        if (!account) return;
        account.active--;
        if (completed(account, approvedAt, success, false)) {
          recoveredAt = Math.max(recoveredAt, performance.now(), holdUntil(account));
        }
      };
    },
    blocked() {
      counts.cooldownRejected++;
    },
    interrupted(error, queued) {
      if (error?.kind === 'directoryChange') counts.directoryChanges++;
      if (!(error instanceof OceanDeadlineError || error instanceof OceanRequestTimeout)) return;
      if (error.cancelled) counts.cancelled++;
      else if (queued) counts.queueTimeouts++;
      else counts.requestTimeouts++;
    },
    limit(id, scope, now, until, code) {
      if (code !== undefined) {
        counts.limited++;
        counts.lastLimitedAt = Date.now();
        counts.lastCode = Object.hasOwn(limitsByCode, code) ? code : 'other';
        limitsByCode[counts.lastCode]++;
      }
      if (id && scope && scope === pathScope(path, true)) {
        slowDown(accountRate(id), now, until, repeatWindowMs);
        return true;
      }
      const scoped = isOceanLogPath(path) || scope && scope === pathScope(path, false);
      if (scoped || path === oceanPaths.report) slowDown(rate, now, until, repeatWindowMs);
      else globalUntil = Math.max(globalUntil, until);
      return scoped;
    },
    stats(now, at, queued) {
      this.prune(now);
      pruneRecent(now);
      let until = Math.max(rate.until, globalUntil);
      const intervalMs = pathInterval();
      let accountIntervalMs = Math.max(intervalMs, accountBase);
      const scoped = new Map();
      for (const [id, account] of accounts) {
        until = Math.max(until, account.until);
        const spacing = Math.max(intervalMs, account.interval, now < holdUntil(account) ? accountBase * 2 : 0);
        accountIntervalMs = Math.max(accountIntervalMs, spacing);
        scoped.set(id, {intervalMs: spacing, retryAt: retryAt(account.until, now, at),
          nextStartMs: Math.max(0, Math.ceil(account.started + spacing - now))});
      }
      const snapshot = {...counts, nextStartMs: Math.max(0, Math.ceil(rate.started + intervalMs - now)),
        requestsLastMinute: recent.length, limitsByCode: {...limitsByCode}, retryAt: retryAt(until, now, at),
        lastRecoveredAt: recoveredAt && recoveredAt <= now ? Math.floor(performance.timeOrigin + recoveredAt) : null,
        recovering: intervalMs > base || accountIntervalMs > accountBase,
        baseIntervalMs: base, intervalMs, baseAccountIntervalMs: accountBase, accountIntervalMs};
      // 维护页保留最慢值。准入只查询本户快照，序列化诊断不携带户号。
      const normal = {intervalMs: Math.max(intervalMs, accountBase), retryAt: null, nextStartMs: 0};
      return Object.defineProperties(snapshot, {
        account: {value: id => ({...(scoped.get(id) ?? normal)})},
        pathRetryAt: {value: retryAt(Math.max(rate.until, globalUntil), now, at)},
        queued: {value: queued},
      });
    },
    error(id, now) {
      const accountUntil = accounts.get(id)?.until ?? 0;
      const until = Math.max(accountUntil, rate.until);
      if (until <= now) return null;
      return new OceanRateLimitError('cooldown', 429, Math.ceil(until - now), pathScope(path, accountUntil > rate.until), path);
    },
    prune(now) {
      for (const [id, account] of accounts) {
        if (account.active || account.until && account.until + repeatWindowMs > now ||
            account.started + account.interval > now) continue;
        if (account.interval === account.base || Math.max(account.started, account.until) + accountHistoryMs <= now) {
          accounts.delete(id);
        }
      }
    },
  };
}

function minimumPriority(jobs, limit, logLimit) {
  let reports = 0, supplements = 0, logs = 0;
  for (const job of jobs) {
    if (job.priority < controlPriority) reports++;
    if (job.priority === supplementPriority) supplements++;
    if (job.priority === logPriority) logs++;
  }
  if (reports >= Math.max(1, limit - 1)) return controlPriority;
  if (supplements >= Math.max(1, Math.floor(limit / 3))) return corePriority;
  return logs >= logLimit ? supplementPriority : logPriority;
}

export function createOceanThrottle({concurrency, pathIntervalMs, waitMs, queueLimit, reportIntervalMs, accountIntervalMs,
  minimumIntervalsMs, accountMinimumIntervalsMs, repeatWindowsMs}) {
  const since = Date.now();
  const minimums = new Map(Object.entries(minimumIntervalsMs ?? {}));
  const accountMinimums = new Map(Object.entries(accountMinimumIntervalsMs ?? {}));
  const windows = new Map(Object.entries(repeatWindowsMs ?? {}));
  for (const interval of [...minimums.values(), ...accountMinimums.values()]) {
    if (!Number.isSafeInteger(interval) || interval < 0) throw new TypeError('接口最低请求间隔须为非负整数毫秒');
  }
  for (const window of windows.values()) {
    if (!Number.isSafeInteger(window) || window < 0) throw new TypeError('接口重复限流窗口须为非负整数毫秒');
  }
  const queued = [];
  const rates = new Map();
  const preparing = new Map();
  const active = new Set();
  let coolingUntil = 0;
  let timer;

  function rate(path) {
    if (!rates.has(path)) {
      const interval = path === oceanPaths.report ? reportIntervalMs ?? pathIntervalMs : pathIntervalMs;
      const base = Math.max(interval, minimums.get(path) ?? 0, isOceanLogPath(path) ? 1000 : 0);
      const accountBase = Math.max(base, path === oceanPaths.report ? accountIntervalMs ?? 0 : 0, accountMinimums.get(path) ?? 0);
      rates.set(path, createPathRate(path, base, accountBase, windows.get(path) ?? 0));
    }
    return rates.get(path);
  }

  function remove(position) {
    const [job] = queued.splice(position, 1);
    job.waiting.removeEventListener('abort', job.cancel);
    return job;
  }

  function coolingError(path, accountId) {
    const now = performance.now();
    if (coolingUntil > now) return new OceanRateLimitError('cooldown', 429, Math.ceil(coolingUntil - now));
    return rates.get(path)?.error(accountId, now);
  }

  function blocked(path, accountId) {
    const error = coolingError(path, accountId);
    if (error && path) rate(path).blocked();
    return error;
  }

  function check(path, accountId) {
    const error = blocked(path, accountId);
    if (error) throw error;
  }

  function intervalMs(path, accountId) {
    return rate(path).intervalMs(accountId);
  }

  function select(now) {
    const minimum = minimumPriority(active, concurrency, 1);
    let position = -1, priority = -1, next = Infinity;
    for (const [index, job] of queued.entries()) {
      if (job.priority < minimum || preparing.has(job.path)) continue;
      const eligible = rate(job.path).eligible(job.accountId);
      if (eligible > now) {
        next = Math.min(next, eligible);
        continue;
      }
      const rank = now >= job.promoteAt ? controlPriority : job.priority;
      if (rank <= priority) continue;
      position = index;
      priority = rank;
      if (rank === controlPriority) break;
    }
    if (position === -1 && Number.isFinite(next)) timer = setTimeout(dispatch, Math.max(1, Math.ceil(next - now)));
    return position;
  }

  function start(job) {
    active.add(job);
    let complete;
    job.preparation = new AbortController();
    preparing.set(job.path, job);
    function markStart(options) {
      job.preparation.signal.throwIfAborted();
      check(job.path, job.accountId);
      job.approvedAt = performance.now();
      if (options?.deferUntilSent) return sent;
      sent();
    }
    function sent() {
      if (preparing.get(job.path) !== job) return;
      preparing.delete(job.path);
      complete = rate(job.path).begin(job.accountId, job.approvedAt);
      dispatch();
    }
    function finish(success, value) {
      if (complete) complete(success);
      else preparing.delete(job.path);
      active.delete(job);
      if (success) job.resolve(value);
      else {
        rate(job.path).interrupted(value, false);
        job.reject(value);
      }
      dispatch();
    }
    job.run(markStart, job.preparation.signal).then(value => finish(true, value), error => finish(false, error));
  }

  function dispatch() {
    clearTimeout(timer);
    const at = performance.now();
    for (const entry of rates.values()) entry.prune(at);
    while (active.size < concurrency && queued.length) {
      const position = select(performance.now());
      if (position === -1) return;
      const job = remove(position);
      if (job.waiting.aborted) {
        job.reject(expired(job));
        continue;
      }
      start(job);
    }
  }

  function expired({deadline, path, accountId}) {
    const entry = rate(path);
    try {
      checkReadLimit(deadline);
      throw new OceanDeadlineError('巨量引擎只读请求等待超时');
    } catch (error) {
      entry.interrupted(error, true);
      const delay = Math.ceil(entry.eligible(accountId) - performance.now());
      if (error instanceof OceanDeadlineError && !error.cancelled && Number.isSafeInteger(delay) && delay > 0) {
        error.retryAfterMs = delay;
      }
      return error;
    }
  }

  return {
    check,
    intervalMs,
    readStats() {
      const now = performance.now(), at = Date.now();
      const pending = new Map();
      for (const job of queued) pending.set(job.path, (pending.get(job.path) ?? 0) + 1);
      const paths = Object.fromEntries(oceanReadPaths.map(path => [path,
        rate(path).stats(now, at, (pending.get(path) ?? 0) + Number(preparing.has(path)))]));
      const oldestQueuedMs = queued.length ? Math.max(0, Math.floor(now - queued[0].queuedAt)) : 0;
      return {since, at, oldestQueuedMs, globalRetryAt: retryAt(coolingUntil, now, at), paths};
    },
    async run(path, deadline, run, accountId, supplement = false) {
      const log = isOceanLogPath(path);
      if (log) await setImmediate();
      else if (supplement) await Promise.resolve();
      checkReadLimit(deadline);
      if (accountMinimums.has(path) && !accountId) throw new TypeError('执行单户配额须指定唯一的广告户');
      check(path, accountId);
      const priority = log ? logPriority : supplement ? supplementPriority : path === oceanPaths.report ? corePriority : controlPriority;
      if (queued.length >= queueLimit || priority < minimumPriority(queued, queueLimit, Math.max(1, Math.floor(queueLimit / 3)))) {
        throw new Error('巨量引擎只读请求队列已满');
      }
      const waiting = AbortSignal.any([deadline, AbortSignal.timeout(waitMs)]);
      const queuedAt = performance.now(), promoteAt = log ? Infinity : queuedAt + waitMs / 2;
      return new Promise((resolve, reject) => {
        const job = {path, accountId, priority, queuedAt, promoteAt, run, deadline, waiting, resolve, reject, cancel() {
          const position = queued.indexOf(job);
          if (position !== -1) remove(position);
          reject(expired(job));
          dispatch();
        }};
        waiting.addEventListener('abort', job.cancel, {once: true});
        queued.push(job);
        dispatch();
      });
    },
    coolDown(retryAfterMs, path, accountId, scope, code) {
      const now = performance.now();
      const until = now + retryAfterMs;
      if (!path || !rate(path).limit(accountId, scope, now, until, code)) coolingUntil = Math.max(coolingUntil, until);
      for (const job of preparing.values()) {
        if (job.approvedAt !== undefined) continue;
        const error = path && !job.preparation.signal.aborted && blocked(job.path, job.accountId);
        if (error) job.preparation.abort(error);
      }
      for (let i = queued.length - 1; i >= 0; i--) {
        const error = blocked(queued[i].path, queued[i].accountId);
        if (error) remove(i).reject(error);
      }
      dispatch();
      return Math.max(retryAfterMs, coolingError(path, accountId)?.retryAfterMs ?? 0);
    },
  };
}
