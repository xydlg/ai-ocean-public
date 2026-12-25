import {setTimeout as delay} from 'node:timers/promises';
import {companies} from '../dashboard/company-accounts.mjs';
import {validReportId} from '../observation/api-daily.mjs';
import {accountKey, counter, failure, maxBindings, maxFrameBytes} from './collector-protocol.mjs';
import {maxLiveRoomReplyBytes, readLiveRoomSocket} from './live-room-socket.mjs';

const maximumCachedBytes = 32 * 1024 * 1024;
const maximumIdentities = 1200;
const maximumRefreshRounds = 64;
const refreshRetentionMs = 30 * 60_000;
const authorizationWaitMs = 250;
const socketTimeoutMs = 20_000;
const earliestObservation = Date.UTC(2000, 0, 1);
const validHandle = value => typeof value === 'string' && /^[^\p{White_Space}\p{C}]{1,128}$/u.test(value);
const validNickname = value => value === null || typeof value === 'string' &&
  value === value.trim() && /^[^\p{C}]{1,128}$/u.test(value);
const validAccount = value => companies.includes(value?.company) && validReportId(value.accountId);
const fields = (value, names) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

function requestedAccounts(accounts) {
  if (!Array.isArray(accounts) || accounts.length > maxBindings) throw failure(400, `抖音号目录单次至多查询 ${maxBindings} 户`);
  const unique = new Map();
  for (const row of accounts) {
    if (!fields(row, ['company', 'accountId']) || !validAccount(row)) throw failure(400, '请选择企业及完整字符串广告户号');
    const {company, accountId} = row;
    unique.set(accountKey(row), {company, accountId});
  }
  return [...unique.values()];
}

function validatedSnapshot(value, scope, startedAt, completedAt) {
  if (!fields(value, ['version', 'company', 'accountId', 'observedAt', 'status', 'identities'])) return null;
  const {version, company, accountId, observedAt, status, identities} = value;
  if (version !== 1 || company !== scope.company || accountId !== scope.accountId || !counter(observedAt) ||
      observedAt < Math.max(earliestObservation, startedAt) || observedAt > completedAt ||
      status !== 'ok' || !Array.isArray(identities) || identities.length > maximumIdentities) return null;
  const byHandle = new Map();
  for (const entry of identities) {
    if (!fields(entry, ['handle', 'nickname']) || !validHandle(entry.handle) || !validNickname(entry.nickname)) return null;
    const {handle, nickname} = entry;
    if (!byHandle.has(handle)) byHandle.set(handle, nickname);
    else if (byHandle.get(handle) !== nickname) byHandle.set(handle, null);
  }
  return {company, accountId, identities: [...byHandle].map(([handle, nickname]) => ({handle, nickname})), observedAt};
}

export async function readOfficialAwemeDirectory({company, accountId, signal}) {
  if (!validAccount({company, accountId})) throw new Error('抖音号目录查询账户无效');
  const timeout = AbortSignal.timeout(socketTimeoutMs);
  return readLiveRoomSocket(company, {operation: 'aweme-directory', accountId},
    signal ? AbortSignal.any([signal, timeout]) : timeout, '抖音号目录回执超出大小限制');
}

export function createCollectorAwemeDirectory({listAccounts, knownAccess, read, clock, signal,
  ttlMs = 20 * 60_000, retryMs = 30_000, authorizationTtlMs = 5000, minIntervalMs = 500}) {
  const entries = new Map(), refreshRounds = new Map(), running = new Map(), nextStart = new Map();
  const queued = new Set(), refreshQueued = new Set(), queues = [refreshQueued, queued];
  let owners = new Map(), authorizationUntil = 0, authorizationRetryAt = 0, authorizing, timer, cachedBytes = 0;
  let refreshCachedBytes = 0;

  function authorized(scope, since) {
    return owners.get(scope.accountId) === scope.company && (!knownAccess || knownAccess(scope, since));
  }

  function confirmAccess(entry, at) {
    if (!authorized(entry.scope, entry.authorizedAt)) return false;
    if (entry.round) entry.authorizedAt ??= at;
    return true;
  }

  function dropCache(entry) {
    if (entry.cached) {
      if (entry.round) refreshCachedBytes -= entry.cached.bytes;
      else cachedBytes -= entry.cached.bytes;
    }
    entry.cached = null;
  }

  function clearEntry(entry) {
    dropCache(entry);
    (entry.round ? refreshQueued : queued).delete(entry);
    const job = running.get(entry.scope.company);
    if (job?.entry === entry) job.controller.abort();
  }

  function discard(entry) {
    clearEntry(entry);
    if (entry.round) entry.failed = true;
    else entries.delete(entry.key);
  }

  function makeSpace(requireCached) {
    for (const entry of entries.values()) {
      if (queued.has(entry) || running.get(entry.scope.company)?.entry === entry || requireCached && !entry.cached) continue;
      discard(entry);
      return true;
    }
    return false;
  }

  function expireRounds(at) {
    for (const [key, round] of refreshRounds) {
      if (round.expiresAt > at) continue;
      for (const entry of round.entries.values()) clearEntry(entry);
      refreshRounds.delete(key);
    }
  }

  function refreshRound(clientId, refreshId, at) {
    expireRounds(at);
    const key = clientId + '/' + refreshId;
    let round = refreshRounds.get(key);
    if (round) refreshRounds.delete(key);
    else if (refreshRounds.size >= maximumRefreshRounds) throw failure(503, '抖音号目录刷新轮次过多，请稍后重试');
    round ??= {entries: new Map()};
    round.expiresAt = at + refreshRetentionMs;
    refreshRounds.set(key, round);
    return round;
  }

  function saveReceipt(entry, row, bytes) {
    if (entry.round) {
      // Keep a terminal marker if an older receipt must give way to a newer round.
      for (const round of refreshRounds.values()) {
        if (refreshCachedBytes + bytes <= maximumCachedBytes) break;
        if (round === entry.round) continue;
        for (const old of round.entries.values()) {
          if (old.cached) discard(old);
          if (refreshCachedBytes + bytes <= maximumCachedBytes) break;
        }
      }
      if (refreshCachedBytes + bytes > maximumCachedBytes) throw new Error('抖音号目录回执超出缓存限制');
      refreshCachedBytes += bytes;
    } else {
      while (cachedBytes + bytes > maximumCachedBytes && makeSpace(true)) {}
      cachedBytes += bytes;
    }
    entry.cached = {row, bytes};
  }

  function recheckRefreshAccess(verified, at) {
    for (const round of refreshRounds.values()) for (const entry of round.entries.values()) {
      if (!entry.failed && (!verified || !confirmAccess(entry, at))) discard(entry);
    }
  }

  function refreshAuthorization(at) {
    if (authorizationUntil > at || authorizationRetryAt > at || signal.aborted) return;
    authorizing ??= Promise.resolve().then(() => listAccounts()).then(({accounts}) => {
      signal.throwIfAborted();
      if (!Array.isArray(accounts)) throw new Error('授权账户目录回执无效');
      const current = new Map();
      for (const scope of accounts) {
        if (!validAccount(scope)) continue;
        const {company, accountId} = scope;
        current.set(accountId, !current.has(accountId) || current.get(accountId) === company ? company : null);
      }
      owners = current;
      for (const entry of entries.values()) if (!authorized(entry.scope)) discard(entry);
      const verifiedAt = clock();
      recheckRefreshAccess(true, verifiedAt);
      authorizationUntil = verifiedAt + authorizationTtlMs;
      authorizationRetryAt = 0;
    }).catch(() => {
      authorizationUntil = 0;
      authorizationRetryAt = clock() + retryMs;
      recheckRefreshAccess(false);
    }).finally(() => {
      authorizing = undefined;
      schedule();
    });
    return authorizing;
  }

  function begin(entry, at) {
    const {scope, key} = entry;
    const controller = new AbortController();
    const stop = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(socketTimeoutMs)]);
    nextStart.set(scope.company, at + minIntervalMs);
    const task = Promise.resolve().then(async () => {
      const row = validatedSnapshot(await read({...scope, signal: stop}), scope, at, clock());
      stop.throwIfAborted();
      if (!authorized(scope, entry.authorizedAt ?? at)) { discard(entry); return; }
      if (!row) throw new Error('抖音号目录回执待核实');
      const bytes = Buffer.byteLength(JSON.stringify(row));
      if (bytes > maxLiveRoomReplyBytes) throw new Error('抖音号目录回执超出大小限制');
      saveReceipt(entry, row, bytes);
      entry.failures = 0;
      entry.retryAt = 0;
    }).catch(() => {
      if (signal.aborted || controller.signal.aborted) return;
      if (entry.round) { entry.failed = true; return; }
      if (entries.get(key) !== entry) return;
      entry.failures = Math.min(10, entry.failures + 1);
      entry.retryAt = clock() + Math.min(300_000, retryMs * 2 ** (entry.failures - 1));
    }).finally(() => {
      running.delete(scope.company);
      schedule();
    });
    running.set(scope.company, {entry, controller, task});
  }

  function dispatch() {
    if (signal.aborted) return;
    const at = clock();
    expireRounds(at);
    if (authorizationUntil <= at) { refreshAuthorization(at); return; }
    for (const queue of queues) for (const entry of queue) {
      const {company} = entry.scope;
      if (running.has(company) || nextStart.get(company) > at) continue;
      if (!confirmAccess(entry, at)) { discard(entry); continue; }
      queue.delete(entry);
      begin(entry, at);
    }
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    if (signal.aborted || !queues.some(queue => queue.size)) return;
    const at = clock();
    if (authorizationUntil <= at) { refreshAuthorization(at); return; }
    let next = Infinity;
    for (const queue of queues) for (const {scope: {company}} of queue) {
      if (!running.has(company)) next = Math.min(next, nextStart.get(company) ?? at);
    }
    // One directory reader per company leaves the existing live readers their socket slots.
    if (Number.isFinite(next)) timer = setTimeout(dispatch, Math.max(1, Math.min(next - at, 60_000)));
  }

  function legacyEntry(scope, at, verified) {
    const key = accountKey(scope);
    let entry = entries.get(key);
    if (verified ? !authorized(scope) : authorizationRetryAt > at) {
      if (verified && entry) discard(entry);
      return null;
    }
    if (entry) entries.delete(key);
    else if (entries.size >= maxBindings && !makeSpace(false)) return null;
    entry ??= {key, scope, cached: null, failures: 0, retryAt: 0};
    entries.set(key, entry);
    if (entry.cached) {
      const {observedAt} = entry.cached.row;
      if (at - observedAt >= ttlMs || verified && !authorized(scope, observedAt)) dropCache(entry);
    }
    return entry;
  }

  function refreshEntry(round, scope, at, verified) {
    const key = accountKey(scope);
    let entry = round.entries.get(key);
    if (!entry) {
      if (round.entries.size >= maxBindings) return null;
      entry = {round, key, scope, cached: null, retryAt: 0};
      round.entries.set(key, entry);
    }
    if (!entry.failed && (verified ? !confirmAccess(entry, at) : authorizationRetryAt > at)) discard(entry);
    return entry;
  }

  async function query(input, {clientId, refreshId} = {}) {
    const accounts = requestedAccounts(input);
    const response = {rows: [], pending: 0, failed: 0, total: accounts.length};
    if (!accounts.length) return response;
    const checking = refreshAuthorization(clock());
    if (checking) await Promise.race([checking, delay(authorizationWaitMs, undefined, {ref: false})]);
    signal.throwIfAborted();
    const at = clock(), verified = at < authorizationUntil;
    const round = refreshId && refreshRound(clientId, refreshId, at);
    let bytes = 0;
    for (const scope of accounts) {
      const entry = round ? refreshEntry(round, scope, at, verified) : legacyEntry(scope, at, verified);
      if (!entry || entry.failed) {
        response.failed++;
        continue;
      }
      if (!entry.cached && entry.retryAt <= at && running.get(scope.company)?.entry !== entry) {
        (round ? refreshQueued : queued).add(entry);
      }
      if (!verified) response.pending++;
      else if (entry.cached) {
        bytes += entry.cached.bytes + 1;
        response.rows.push(entry.cached.row);
      } else if (entry.retryAt > at) response.failed++;
      else response.pending++;
    }
    schedule();
    // The allowance covers the JSON envelope and leaves each account row intact.
    if (bytes > maxFrameBytes - 128) throw failure(413, '抖音号目录回执过大，请分批查询');
    return response;
  }

  return {query, async close() {
    clearTimeout(timer);
    for (const job of running.values()) job.controller.abort();
    await Promise.allSettled([...running.values()].map(job => job.task));
  }};
}
