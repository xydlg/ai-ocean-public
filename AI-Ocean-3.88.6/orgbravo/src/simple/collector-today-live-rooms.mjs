import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {companies} from '../dashboard/company-accounts.mjs';
import {accountKey, failure, maxBindings, maxFrameBytes} from './collector-protocol.mjs';
import {createTodayLiveSchedule} from './collector-today-live-schedule.mjs';
import {validateTodayLiveSnapshot} from './official-live-rooms.mjs';
import {beijingDay, beijingMidnight, todayLiveRoomsTtlMs} from './today-live-rooms-time.mjs';

const maxBatch = 128;
const maxBackgroundAccountsPerCompany = maxBindings * 2;
const maxWaitingPriorities = maxBindings * companies.length;
const maxCachedBytes = 32 * 1024 * 1024;
const socketTimeoutMs = 20_000;
const recentRoomMs = 60 * 60_000;
const externalHintMs = 15 * 60_000;
const oldestTurnsPerPriority = 3;
const maxDeferredRevocations = 4;
const fullId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/u.test(value);
const validScope = scope => companies.includes(scope?.company) &&
  fullId(scope.accountId);

function requestedAccounts(accounts, enterprise) {
  if (enterprise !== undefined && !companies.includes(enterprise)) throw failure(400, '请选择有效企业');
  const limit = enterprise === undefined ? maxBatch : maxBindings;
  if (!Array.isArray(accounts) || accounts.length > limit) throw failure(400, `今日场次每批至多查询 ${limit} 户`);
  const seen = new Set();
  return accounts.map(scope => {
    if (!validScope(scope) || Object.keys(scope).length !== 2 || seen.has(scope.accountId) ||
        (enterprise !== undefined && scope.company !== enterprise)) {
      throw failure(400, '今日场次须使用唯一的完整字符串广告户号及有效企业');
    }
    const {company, accountId} = scope;
    seen.add(accountId);
    return {company, accountId};
  });
}

function checkedRead(value, scope, startedAt, completedAt) {
  const snapshot = validateTodayLiveSnapshot(value?.snapshot, scope);
  if (snapshot?.status !== 'ok' || snapshot.observedAt < startedAt || snapshot.observedAt > completedAt ||
      !Array.isArray(value.names) || value.names.length > 4096) return null;
  const anchors = new Set(snapshot.rooms.map(room => room.anchorId));
  const byAnchor = new Map();
  for (const item of value.names) {
    const {anchorId, nickname} = item ?? {};
    if (!anchors.has(anchorId) || typeof nickname !== 'string' || nickname.trim() !== nickname ||
        !/^[^\p{C}]{1,128}$/u.test(nickname)) return null;
    if (!byAnchor.has(anchorId)) byAnchor.set(anchorId, nickname);
    else if (byAnchor.get(anchorId) !== nickname) byAnchor.set(anchorId, null);
  }
  const names = [];
  for (const [anchorId, nickname] of byAnchor) {
    if (nickname !== null) names.push({...scope, anchorId, nickname});
  }
  return {snapshot, names};
}

function requestedPriorities(accounts, values) {
  if (values === undefined) return new Set();
  if (!Array.isArray(values) || values.length > accounts.length) throw failure(400, '首选直播账户提示无效');
  const allowed = new Set(accounts.map(({accountId}) => accountId)), priority = new Set(values);
  if (priority.size !== values.length || values.some(id => !allowed.has(id))) throw failure(400, '首选直播账户须属于本批查询范围');
  return priority;
}

export function createCollectorTodayLiveRooms({listAccounts, knownAccess, read, clock, signal,
  background = false, store, observeAccess, activeRefreshMs = 120_000,
  refreshMs = 5 * 60_000, ttlMs = todayLiveRoomsTtlMs, interestMs = 120_000, authorizationTtlMs = 5000,
  authorizationWaitMs = 250, authorizationCachedWaitMs = 2500, authorizationDiscoveryMs = 60_000,
  retryMs = 15_000, minIntervalMs = 500,
  ordinaryRefreshMs = ttlMs}) {
  if (background && !store) throw new Error('后台今日场次采集需要持久库');
  const entries = new Map(), running = new Map(), nextStart = new Map();
  const waitingForAuthorization = new Map(), waitingPriorities = new Map(), recentRooms = new Map(), oldestTurns = new Map();
  const lifetime = new AbortController();
  const stop = AbortSignal.any([signal, lifetime.signal]);
  const picker = createTodayLiveSchedule({activeRefreshMs, refreshMs, ordinaryRefreshMs});
  const generations = new Map(), unverifiedAccounts = new Map(), deferredRevocations = new Map();
  let owners = new Map(), authoritative = new Set(), authorizationUntil = 0, authorizationRetryAt = 0,
    discoverAuthorizationAt = 0, authorizing;
  let timer, cachedBytes = 0, day, started = false, removeObservers, closing;

  function changeGeneration(company) {
    generations.set(company, {verified: randomUUID(), unverified: randomUUID()});
  }
  for (const company of companies) changeGeneration(company);

  function authorized(scope, since) {
    return !deferredRevocations.has(scope.company) && owners.get(scope.accountId) === scope.company &&
      (!knownAccess || knownAccess(scope, since));
  }

  function authorizationStatus(scope, at) {
    if (authorizationUntil <= at || deferredRevocations.has(scope.company)) return 'unverified';
    if (authorized(scope)) return 'authorized';
    if (owners.get(scope.accountId) === scope.company) return 'unverified';
    return owners.has(scope.accountId) || authoritative.has(scope.company) ? 'denied' : 'unverified';
  }

  function authorizationGeneration(company, at) {
    if (authorizationUntil <= at || deferredRevocations.has(company)) return generations.get(company).unverified;
    if (knownAccess) {
      // A failed directory observer can block a scope before its durable revocation is saved.
      const previous = unverifiedAccounts.get(company) ?? new Set(), current = new Set();
      for (const [accountId, owner] of owners) {
        if (owner === company && !knownAccess({company, accountId})) current.add(accountId);
      }
      if (previous.size !== current.size || [...current].some(id => !previous.has(id))) changeGeneration(company);
      unverifiedAccounts.set(company, current);
    }
    return generations.get(company).verified;
  }

  function dropCache(entry) {
    if (entry.cached) cachedBytes -= entry.cached.bytes;
    entry.cached = null;
  }

  function expireCache(entry, at) {
    if (entry.cached?.expiresAt <= at) {
      dropCache(entry);
      if (!background && !entry.failures) entry.dueAt = Math.min(entry.dueAt, at);
    }
  }

  function forget(entry) {
    dropCache(entry);
    entries.delete(entry.key);
    recentRooms.delete(entry.key);
    const job = running.get(entry.scope.company);
    if (job?.entry === entry) job.controller.abort();
  }

  function addEntry(scope, at) {
    const key = accountKey(scope);
    const entry = {scope, key, dueAt: at, failures: 0, cached: null, checkedSince: at, priorityUntil: 0,
      hint: background ? store?.readHint(scope, at) : null, historyUnverifiedSince: null};
    entries.set(key, entry);
    return entry;
  }

  function watch(scope, at) {
    const key = accountKey(scope);
    let entry = entries.get(key);
    if (background) return authorized(scope) ? entry : null;
    if (!authorized(scope)) {
      if (entry) forget(entry);
      return null;
    }
    if (!entry) {
      if (entries.size >= maxBindings) return null;
      entry = addEntry(scope, at);
    }
    entry.keepUntil = Math.max(entry.keepUntil ?? 0, at + interestMs);
    return entry;
  }

  function revoke(company, matches, at) {
    if (stop.aborted) return;
    let changed = false;
    if (store) {
      const deferred = deferredRevocations.get(company);
      if (deferred) {
        deferred.observedAt = Math.max(deferred.observedAt, at);
        // A long storage outage cannot accumulate unbounded directory snapshots.
        if (deferred.matches?.length === maxDeferredRevocations) deferred.matches = null;
        else deferred.matches?.push(matches);
      } else {
        try { store.invalidateWhere(company, matches, at); }
        catch {
          // Keep this optional history database independent of report and binding authorization.
          deferredRevocations.set(company, {matches: [matches], observedAt: at, retryAt: clock() + retryMs});
          changed = true;
        }
      }
    }
    for (const entry of entries.values()) {
      if (entry.scope.company !== company || !matches(entry.scope.accountId)) continue;
      forget(entry);
      changed = true;
    }
    for (const [id, owner] of owners) {
      if (owner !== company || !matches(id)) continue;
      owners.set(id, null);
      changed = true;
    }
    if (changed) {
      changeGeneration(company);
      schedule();
    }
  }

  function flushRevocations(at) {
    let next = Infinity;
    for (const [company, pending] of deferredRevocations) {
      if (pending.retryAt <= at) {
        try {
          const {matches, observedAt} = pending;
          store.invalidateWhere(company, id => matches === null || matches.some(match => match(id)), observedAt);
          deferredRevocations.delete(company);
          changeGeneration(company);
          refreshAuthorization(at, authorizationTtlMs);
          continue;
        } catch { pending.retryAt = at + retryMs; }
      }
      next = Math.min(next, pending.retryAt);
    }
    return next;
  }

  function recheckContinuity(entry, at) {
    const {scope} = entry;
    if (!knownAccess || !authorized(scope)) return;
    const since = Math.min(entry.checkedSince, entry.hint?.lastStartedAt ?? Infinity, entry.cached?.startedAt ?? Infinity);
    if (knownAccess(scope, since)) return;
    dropCache(entry);
    recentRooms.delete(entry.key);
    entry.checkedSince = at;
    entry.hint = null;
    entry.priorityUntil = 0;
    entry.failures = 0;
    entry.dueAt = at;
    const job = running.get(scope.company);
    if (job?.entry === entry) job.controller.abort();
    changeGeneration(scope.company);
    return true;
  }

  function reconcileStore(at) {
    store?.reconcile({now: at, owners, authoritativeCompanies: authoritative,
      knownAccess: (scope, since) => authorized(scope, since)});
  }

  function saveReceipt(entry, result, startedAt, at) {
    const {scope} = entry;
    const cutoff = entry.historyUnverifiedSince;
    let saved, hint;
    try {
      if (cutoff !== null) {
        // A failed write may have hidden an identity removal followed by a regrant.
        store.invalidate(scope, cutoff);
        store.reconcile({now: startedAt, owners: new Map([[scope.accountId, scope.company]]), authoritativeCompanies: [],
          knownAccess: (account, since) => authorized(account, since)});
      }
      saved = store.save(result, {startedAt, now: at});
      hint = store.readHint(scope, at);
    } catch (error) {
      dropCache(entry);
      entry.hint = null;
      entry.historyUnverifiedSince = Math.max(cutoff ?? 0, at);
      if (cutoff === null) changeGeneration(scope.company);
      try { store.invalidate(scope, entry.historyUnverifiedSince); } catch {}
      throw error;
    }
    if (hint?.identityRevokedAt != null && hint.identityRevokedAt !== entry.hint?.identityRevokedAt) {
      dropCache(entry);
      changeGeneration(scope.company);
    }
    entry.hint = hint;
    if (!saved) {
      if (hint?.observedAt == null) dropCache(entry);
      throw new Error('今日场次回执未能保存');
    }
    if (cutoff !== null) {
      entry.historyUnverifiedSince = null;
      changeGeneration(scope.company);
    }
  }

  function applyPriority(entry, at, until) {
    if (entry && authorized(entry.scope) && entry.hint?.observedAt == null && until > at) entry.priorityUntil = until;
  }

  function reconcileAuthorization(value, at) {
    const current = new Map(), {accounts, errors, authoritativeCompanies, conflictingAccountIds} = value;
    const verified = new Set(companies.filter(company => Array.isArray(authoritativeCompanies) ?
      authoritativeCompanies.includes(company) : !Object.hasOwn(errors ?? {}, company)));
    for (const scope of accounts) {
      if (!validScope(scope)) continue;
      const {company, accountId} = scope;
      current.set(accountId, !current.has(accountId) || current.get(accountId) === company ? company : null);
    }
    for (const id of conflictingAccountIds ?? []) if (fullId(id)) current.set(id, null);

    const changed = new Set(companies.filter(company => verified.has(company) !== authoritative.has(company)));
    for (const map of [current, owners]) {
      const other = map === current ? owners : current;
      for (const [id, company] of map) {
        if (company && other.get(id) !== company) changed.add(company);
      }
    }
    for (const company of changed) changeGeneration(company);
    owners = current;
    authoritative = verified;

    // Preserve a suspended receipt until an authoritative revocation actually clears its persisted rows.
    reconcileStore(at);
    for (const entry of entries.values()) {
      const {scope: {company, accountId}} = entry;
      const owner = owners.get(accountId);
      const removed = owner === null || verified.has(company) ||
        (owners.has(accountId) && entry.historyUnverifiedSince === null);
      if (owner !== company && (!background || removed)) {
        forget(entry);
      } else if (!background && !authorized(entry.scope)) forget(entry);
      else if (store) recheckContinuity(entry, at);
    }
    for (const [key, hint] of recentRooms) if (!authorized(hint.scope, hint.startedAt)) recentRooms.delete(key);
    if (background) {
      const counts = new Map(companies.map(company => [company, 0]));
      for (const {scope} of entries.values()) counts.set(scope.company, counts.get(scope.company) + 1);
      for (const [accountId, company] of owners) {
        if (!company || counts.get(company) >= maxBackgroundAccountsPerCompany) continue;
        const scope = {company, accountId};
        if (authorized(scope) && !entries.has(accountKey(scope))) {
          addEntry(scope, at);
          counts.set(company, counts.get(company) + 1);
        }
      }
      for (const [key, until] of waitingPriorities) applyPriority(entries.get(key), at, until);
      waitingPriorities.clear();
    }
  }

  function refreshAuthorization(at, leadMs = 0) {
    if (authorizationUntil > at + leadMs || authorizationRetryAt > at || stop.aborted) return;
    if (authorizing) return authorizing;
    const work = Promise.resolve().then(listAccounts).then(value => {
      stop.throwIfAborted();
      const verifiedAt = clock();
      reconcileAuthorization(value, verifiedAt);
      for (const {scope, requestedAt} of waitingForAuthorization.values()) {
        if (requestedAt + interestMs > verifiedAt) watch(scope, requestedAt);
      }
      authorizationUntil = verifiedAt + authorizationTtlMs;
      discoverAuthorizationAt = verifiedAt + authorizationDiscoveryMs;
      authorizationRetryAt = 0;
    }).catch(() => {
      authorizationUntil = 0;
      authorizationRetryAt = clock() + retryMs;
    }).finally(() => {
      authorizing = undefined;
      waitingForAuthorization.clear();
      schedule();
    });
    authorizing = {startedAt: at, work};
    return authorizing;
  }

  function begin(entry, startedAt) {
    const {scope, key} = entry, {company} = scope;
    const controller = new AbortController();
    const signal = AbortSignal.any([stop, controller.signal, AbortSignal.timeout(socketTimeoutMs)]);
    const day = beijingDay(startedAt);
    nextStart.set(company, startedAt + minIntervalMs);
    const task = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      if (!authorized(scope, startedAt)) return;
      const value = await read({...scope, signal});
      signal.throwIfAborted();
      const receivedAt = clock();
      if (Number.isSafeInteger(value?.retryAfterMs) && value.retryAfterMs > 0) {
        nextStart.set(company, Math.max(nextStart.get(company), receivedAt + Math.min(60_000, value.retryAfterMs)));
      }
      if (background) {
        const checking = refreshAuthorization(receivedAt);
        if (checking) await Promise.race([checking.work, delay(authorizationCachedWaitMs, undefined, {ref: false, signal})]);
      }
      signal.throwIfAborted();
      const at = clock();
      if (entries.get(key) !== entry) return;
      if (!authorized(scope)) {
        if (!background) forget(entry);
        return;
      }
      if (!authorized(scope, startedAt)) {
        if (store) {
          if (recheckContinuity(entry, at)) reconcileStore(at);
        } else {
          dropCache(entry);
          recentRooms.delete(key);
          entry.dueAt = at;
        }
        return;
      }
      if (background && authorizationUntil <= at) return;
      if (day !== beijingDay(at)) { entry.dueAt = at; return; }
      const result = checkedRead(value, scope, startedAt, receivedAt);
      if (!result) throw new Error('今日场次回执待核实');
      const bytes = Buffer.byteLength(JSON.stringify(result));
      if (bytes > maxFrameBytes - 256) throw new Error('今日场次回执超出大小限制');
      if (store) saveReceipt(entry, result, startedAt, at);
      const replacing = entry.cached?.bytes ?? 0;
      const fitsCache = cachedBytes - replacing + bytes <= maxCachedBytes;
      if (!background && !fitsCache) {
        throw new Error('今日场次回执超出大小限制');
      }
      const dayEnd = beijingMidnight(day) + 86_400_000;
      const expiresAt = Math.min(result.snapshot.observedAt + ttlMs, dayEnd);
      if (fitsCache) {
        entry.cached = {result, bytes, startedAt, expiresAt};
        cachedBytes += bytes - replacing;
      } else dropCache(entry);
      if (background) {
        entry.priorityUntil = 0;
      } else {
        // Keep a scoped scheduling hint after the receipt expires.
        recentRooms.delete(key);
        if (result.snapshot.rooms.length) {
          recentRooms.set(key, {scope, startedAt, expiresAt: Math.min(result.snapshot.observedAt + recentRoomMs, dayEnd)});
          if (recentRooms.size > maxBindings) recentRooms.delete(recentRooms.keys().next().value);
        }
      }
      entry.failures = 0;
      entry.dueAt = Math.min(at + refreshMs, dayEnd);
    }).catch(() => {
      if (stop.aborted || controller.signal.aborted || entries.get(key) !== entry) return;
      entry.failures = Math.min(10, entry.failures + 1);
      entry.dueAt = clock() + Math.min(180_000, retryMs * 2 ** (entry.failures - 1));
    }).finally(() => {
      running.delete(company);
      schedule();
    });
    running.set(company, {entry, controller, task});
  }

  function scheduleOnInterest(at) {
    const candidates = new Map(), roomCandidates = new Map();
    let next = Infinity;
    for (const [key, hint] of recentRooms) {
      if (hint.expiresAt <= at || hint.startedAt > at) recentRooms.delete(key);
      else next = Math.min(next, hint.expiresAt);
    }
    for (const entry of entries.values()) {
      const {company} = entry.scope;
      if (authorizationUntil > at && !authorized(entry.scope)) { forget(entry); continue; }
      expireCache(entry, at);
      if (entry.cached) next = Math.min(next, entry.cached.expiresAt);
      if (entry.keepUntil <= at) {
        if (!entry.cached && running.get(company)?.entry !== entry) {
          if (entry.failures && entry.dueAt > at) next = Math.min(next, entry.dueAt);
          else entries.delete(entry.key);
        }
        continue;
      }
      next = Math.min(next, entry.keepUntil);
      if (running.has(company)) continue;
      const candidate = candidates.get(company);
      if (!candidate || candidate.dueAt > entry.dueAt) candidates.set(company, entry);
      const hint = recentRooms.get(entry.key);
      if (hint && authorizationUntil > at && entry.dueAt <= at && !entry.failures) {
        if (!authorized(entry.scope, hint.startedAt)) recentRooms.delete(entry.key);
        else {
          const candidate = roomCandidates.get(company);
          if (!candidate || candidate.dueAt > entry.dueAt) roomCandidates.set(company, entry);
        }
      }
    }
    for (const [company, entry] of candidates) {
      const due = Math.max(entry.dueAt, nextStart.get(company) ?? 0, authorizationRetryAt);
      if (due > at) { next = Math.min(next, due); continue; }
      if (authorizationUntil <= at) { refreshAuthorization(at); continue; }
      // The two existing binding readers and the directory reader keep their socket slots.
      const roomEntry = roomCandidates.get(company), remaining = oldestTurns.get(company) ?? 0;
      // A recent room can move ahead once per three oldest-first turns.
      if (roomEntry && roomEntry !== entry && !remaining) {
        oldestTurns.set(company, oldestTurnsPerPriority);
        begin(roomEntry, at);
      } else {
        oldestTurns.set(company, Math.max(0, remaining - 1));
        begin(entry, at);
      }
    }
    return next;
  }

  function scheduleBackground(at) {
    const currentDay = beijingDay(at);
    let next = Math.min(beijingMidnight(currentDay) + 86_400_000, flushRevocations(at));
    if (day !== currentDay) {
      store?.prune(at);
      day = currentDay;
      for (const entry of entries.values()) {
        dropCache(entry);
        entry.hint = entry.historyUnverifiedSince === null ? store.readHint(entry.scope, at) : null;
        entry.priorityUntil = 0;
        entry.dueAt = at;
      }
      for (const job of running.values()) job.controller.abort();
    }
    const authorizedNow = authorizationUntil > at;
    let checkAt = discoverAuthorizationAt;
    const available = [];
    for (const entry of entries.values()) {
      expireCache(entry, at);
      if (entry.hint?.lastStartedAt > at) {
        entry.hint = null;
        entry.dueAt = at;
      }
      if (entry.priorityUntil > at) next = Math.min(next, entry.priorityUntil);
      if (!running.has(entry.scope.company) && authorized(entry.scope)) available.push(entry);
    }
    for (const [company, candidates] of picker.select(available, at)) {
      if (!candidates.size) continue;
      const due = Math.max(Math.min(...[...candidates.values()].map(candidate => candidate.due)), nextStart.get(company) ?? 0);
      if (!authorizedNow) checkAt = Math.min(checkAt, due);
      else if (due > at) next = Math.min(next, due);
      else begin(picker.pick(company, candidates, at), at);
    }
    // An idle catalogue is checked for newly authorized accounts at a lower rate.
    if (authorizedNow) next = Math.min(next, Math.max(checkAt, authorizationUntil));
    else if (!authorizing) {
      checkAt = Math.max(checkAt, authorizationRetryAt);
      if (checkAt > at) next = Math.min(next, checkAt);
      else refreshAuthorization(at);
    }
    return next;
  }

  function schedule() {
    clearTimeout(timer);
    if (stop.aborted || (background && !started)) return;
    const at = clock();
    let next;
    try { next = background ? scheduleBackground(at) : scheduleOnInterest(at); }
    catch {
      authorizationUntil = 0;
      authorizationRetryAt = at + retryMs;
      next = authorizationRetryAt;
    }
    if (Number.isFinite(next)) timer = setTimeout(schedule, Math.max(1, next - at)).unref();
  }

  async function query(input, company, {includeFailedAccountIds = false} = {}) {
    const accounts = requestedAccounts(input, company);
    const response = {snapshots: [], names: [], pending: 0, failed: 0, total: accounts.length};
    if (includeFailedAccountIds) response.failedAccountIds = new Set();
    function fail(scope) {
      response.failed++;
      response.failedAccountIds?.add(scope.accountId);
    }
    if (!accounts.length) return response;
    const requestedAt = clock();
    const checking = refreshAuthorization(requestedAt);
    if (checking) {
      const hasReceipt = accounts.some(scope => {
        const cached = entries.get(accountKey(scope))?.cached;
        return cached?.expiresAt > requestedAt && authorized(scope, cached.startedAt);
      });
      // All batches waiting on this lookup share the longer deadline.
      const wait = hasReceipt ? Math.max(authorizationWaitMs, checking.startedAt + authorizationCachedWaitMs - requestedAt)
        : authorizationWaitMs;
      await Promise.race([checking.work, delay(wait, undefined, {ref: false})]);
    }
    stop.throwIfAborted();
    const at = clock();
    if (authorizationUntil <= at) {
      if (authorizationRetryAt > at) {
        for (const scope of accounts) fail(scope);
      }
      else {
        for (const scope of accounts) {
          const key = accountKey(scope);
          if (waitingForAuthorization.has(key) || waitingForAuthorization.size < maxBindings) {
            waitingForAuthorization.set(key, {scope, requestedAt: at});
          }
        }
        response.pending = accounts.length;
      }
      return response;
    }
    // Polling near expiry starts one renewal while the current proof is valid.
    refreshAuthorization(at, Math.min(2000, authorizationTtlMs / 2));
    let bytes = 0;
    for (const scope of accounts) {
      const entry = watch(scope, at);
      if (!entry) { fail(scope); continue; }
      if (entry.cached && !authorized(scope, entry.cached.startedAt)) {
        if (store) {
          if (recheckContinuity(entry, at)) reconcileStore(at);
        } else {
          dropCache(entry);
          recentRooms.delete(entry.key);
          entry.dueAt = at;
        }
      }
      expireCache(entry, at);
      if (entry.cached) {
        bytes += entry.cached.bytes + 1;
        response.snapshots.push(entry.cached.result.snapshot);
        response.names.push(...entry.cached.result.names);
      } else if (entry.failures && entry.dueAt > at) fail(scope);
      else response.pending++;
    }
    schedule();
    if (bytes > maxFrameBytes - 256) throw failure(413, '今日场次回执过大，请分批查询');
    return response;
  }

  async function overview(input, company, hintIds) {
    if (!store || !background) throw failure(404, '采集器入口不存在');
    if (!companies.includes(company)) throw failure(400, '请选择有效企业');
    const accounts = requestedAccounts(input, company), priorities = requestedPriorities(accounts, hintIds);
    const requestedAt = clock(), hintUntil = Math.min(requestedAt + externalHintMs,
      beijingMidnight(beijingDay(requestedAt)) + 86_400_000);
    const checking = accounts.length && refreshAuthorization(requestedAt);
    if (checking) {
      for (const id of priorities) {
        const key = accountKey({company, accountId: id});
        if (waitingPriorities.has(key) || waitingPriorities.size < maxWaitingPriorities) waitingPriorities.set(key, hintUntil);
      }
      const hasReceipt = accounts.some(scope => entries.get(accountKey(scope))?.hint?.observedAt != null);
      const wait = hasReceipt ? Math.max(authorizationWaitMs, checking.startedAt + authorizationCachedWaitMs - requestedAt)
        : authorizationWaitMs;
      await Promise.race([checking.work, delay(wait, undefined, {ref: false})]);
    }
    stop.throwIfAborted();
    const at = clock(), date = beijingDay(at);
    if (accounts.length && date !== beijingDay(requestedAt)) throw failure(409, '今日场次统计日已变化');
    if (accounts.length) refreshAuthorization(at, Math.min(2000, authorizationTtlMs / 2));
    let changed = false;
    for (const entry of entries.values()) {
      if (entry.scope.company === company && recheckContinuity(entry, at)) changed = true;
    }
    if (changed) reconcileStore(at);
    const response = {company, date, authorizationGeneration: authorizationGeneration(company, at), accounts: [], sources: []};
    let bytes = 256;
    for (const scope of accounts) {
      const entry = entries.get(accountKey(scope));
      const {accountId} = scope;
      const access = entry?.historyUnverifiedSince != null ? 'unverified' : authorizationStatus(scope, at);
      const sample = access === 'authorized' ? store.read(scope, at) : null;
      const row = {accountId, status: access, observedAt: null};
      if (access === 'authorized') {
        if (sample && (sample.blocked || sample.authorizedSince === null)) row.status = 'unverified';
        else {
          if (priorities.has(accountId)) applyPriority(entry, at, hintUntil);
          const atSample = sample?.observedAt;
          const fresh = atSample != null && at - atSample < ttlMs;
          row.status = !entry || sample?.incomplete ? 'failed' : fresh ? 'ready' : entry.failures ? 'failed' : 'pending';
          row.observedAt = atSample ?? null;
          row.authorizedSince = sample?.authorizedSince ?? 0;
          for (const source of sample?.sources ?? []) {
            bytes += Buffer.byteLength(JSON.stringify(source)) + 1;
            if (bytes > maxFrameBytes) throw failure(413, '今日场次回执过大，请分批查询');
            response.sources.push(source);
          }
        }
      }
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes > maxFrameBytes) throw failure(413, '今日场次回执过大，请分批查询');
      response.accounts.push(row);
    }
    schedule();
    return response;
  }

  function onBindingRead(snapshot, startedAt) {
    if (!background || !store || stop.aborted) return;
    const at = clock();
    // This callback already follows the binding reader's two direct authorization checks.
    if (entries.get(accountKey(snapshot))?.historyUnverifiedSince != null ||
        !authorized(snapshot, startedAt) || beijingDay(startedAt) !== beijingDay(at)) return;
    store.save({snapshot, names: []}, {startedAt, now: at, coverage: false});
  }

  async function close() {
    lifetime.abort();
    removeObservers?.();
    clearTimeout(timer);
    await Promise.allSettled([...running.values()].map(job => job.task));
    // A late directory response checks stop before it can touch the store.
    const clean = !deferredRevocations.size &&
      ![...entries.values()].some(entry => entry.historyUnverifiedSince != null);
    if (started) store?.endSession?.({clean});
    entries.clear();
    recentRooms.clear();
    waitingForAuthorization.clear();
    waitingPriorities.clear();
    deferredRevocations.clear();
  }

  return {query, overview, onBindingRead, start() {
    if (!background || started || stop.aborted) return;
    store.startSession?.(clock());
    removeObservers = observeAccess?.(revoke);
    started = true;
    schedule();
  }, close: () => closing ??= close()};
}
