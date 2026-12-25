import {setTimeout as delay} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {createAnchorLedger} from './anchor-ledger.mjs';
import {createAnchorCapture} from './anchor-capture.mjs';
import {browserEditionView, browserReferenceUsable, collectionHealth} from './collection-health.mjs';
import {createAnchorAI} from './anchor-ai.mjs';
import {managedTakeoverIssue, readManagedPolicy} from './anchor-policy.mjs';
import {createAnchorOrders} from './anchor-orders.mjs';
import {createManagedLearning} from './managed-learning.mjs';
import {managedEvidence} from './managed-evidence.mjs';
import {reconcileManagedReceipts} from './managed-round-pending.mjs';
import {createCollectorBridge, maxBindings} from './collector-bridge.mjs';
import {accountKey, createSessionObserver} from './center-sessions.mjs';
import {currentRoomChoices, decideOfficialLiveRooms, isOfficialLiveEvent, officialIdentityConflicts, parseOfficialAnchorIdentity, retainOfficialLiveSnapshot} from './official-live-rooms.mjs';
import {hasPositiveApiSpend, withApiPerformance, withoutApiConversionCost} from './api-performance.mjs';
import {createClosedAdCenter} from './closed-ad-center.mjs';
import {summarizeTodayLiveOverview, summarizeTodayLiveRooms} from './today-live-rooms.mjs';
import {todayRoomAccountEvidence, todayRoomAliases, todayRoomIdentities, todayRoomReference} from './today-live-room-binding.mjs';
import {preferredTodayRoomAccounts} from './today-live-overview-client.mjs';
import {todayLiveRoomsTtlMs} from './today-live-rooms-time.mjs';
import {companies} from '../dashboard/company-accounts.mjs';
import {identifier} from './collector-protocol.mjs';
import {createPersistentAwemeDirectory} from './persistent-aweme-directory.mjs';
import {accountDeliveryUnits, totalDeliveryUnits} from './delivery-units.mjs';

const failure = (status, message) => Object.assign(new Error(message), {status});
const sameAccount = (a, b) => a && b && a.accountId === b.accountId && a.company === b.company;
const sameEdition = (a, b) => sameAccount(a, b) && a.edition === b.edition;
const sameTemplate = (a, b) => sameEdition(a, b) && a.templateId === b.templateId && a.templateRevision === b.templateRevision;
const sameCreated = (a, b) => sameEdition(a, b) && a.requestId === b.requestId && a.projectId === b.projectId &&
  a.promotionId === b.promotionId;
const empty = () => ({data: null, updatedAt: null, error: null, loading: false});
const emptyReadings = () => ({api: empty(), browser: empty()});
const off = () => ({mode: 'off', running: false, nextAnalysisAt: null, lastAnalysis: null, error: null});
const statDay = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const roomBindingReadWaitMs = 2500;
const roomBindingReuseMs = 5000;
const pendingOverview = Symbol('pending overview directory');
const roomReadErrors = new Map([
  [401, '官方直播场次采集器的授权未通过'], [403, '官方直播场次的读取权限待核实'],
  [409, '日期或账户范围已变化，请重新读取'], [413, '官方直播场次回执超过读取上限'],
  [423, '官方直播场次采集器暂被占用，请稍后重试'], [429, '官方直播场次读取过于频繁，请稍后重试'],
  [502, '官方直播场次回执无效，请稍后重试'], [504, '官方直播场次读取超时，请稍后重试'],
]);
const roomReadFailure = (error, signal) => {
  const timedOut = [error, error?.cause, signal.reason].some(reason => reason?.name === 'TimeoutError');
  const status = error?.authorizationUncertain === true ? 409 : timedOut ? 504 : error?.status;
  return roomReadErrors.has(status) ? failure(status, roomReadErrors.get(status))
    : failure(503, '暂时无法读取官方直播场次，请稍后重试');
};
const roomAccessUncertain = ({status}) => status === 'denied' || status === 'unverified';
const withRoomIdentity = row => !row.platformAnchorId && row.activeSession?.roomIdentity ?
  {...row, platformAnchorId: row.activeSession.roomIdentity} : row;
const apiDetailViews = new WeakMap();

function apiReportView(reports, rowView) {
  const detail = {...reports};
  for (const level of ['ad', 'material']) {
    const report = reports[level];
    if (!Array.isArray(report?.rows)) continue;
    if (level === 'ad') {
      detail.ad = {...report, sampledRows: report.sampledRows ?? report.rows.length, spendFilterMinFen: 1,
        rows: report.rows.filter(hasPositiveApiSpend).map(rowView)};
    } else {
      detail.material = {...report, rows: report.rows.map(rowView)};
    }
  }
  return detail;
}

function apiDetailView(frame) {
  if (!frame) return frame;
  const cached = apiDetailViews.get(frame);
  if (cached) return cached;
  const detail = {...withoutApiConversionCost(frame)};
  if (frame.totals) detail.totals = withoutApiConversionCost(frame.totals);
  if (frame.apiReports) detail.apiReports = apiReportView(frame.apiReports, withoutApiConversionCost);
  if (frame.editionReports) detail.editionReports = Object.fromEntries(Object.entries(frame.editionReports).map(([edition, group]) => {
    if (!group) return [edition, group];
    const view = {...group};
    if (group.totals) view.totals = withApiPerformance(group.totals);
    if (group.apiReports) view.apiReports = apiReportView(group.apiReports, withApiPerformance);
    return [edition, view];
  }));
  apiDetailViews.set(frame, detail);
  return detail;
}

export function createCenterWorkspace({sources, ai, preferences, directory, selection, remoteAccess, goals, clock = Date.now,
  bridgeFactory = createCollectorBridge, controlFactory, orders, ordersFactory, enableOrders, orderTokenFile, closedAdPlatform,
  marketingPairBrowser, autonomousSwitchFactory, anchorSchedule, anchorUnschedule}) {
  const priorDenials = remoteAccess?.read() ?? [];
  const ledger = createAnchorLedger({directory, clock, includeAttribution: false});
  const managers = new Map(), versions = new Map(), qualified = new Map(), denied = new Set();
  const officialSnapshots = new Map();
  const remoteDenied = new Set();
  let identityConflicts = new Set();
  const pendingModes = new Set();
  const frameVersions = new WeakMap();
  let lastFrameVersion = 0;
  function frameVersion(frame) {
    if (!frame) return null;
    if (!frameVersions.has(frame)) frameVersions.set(frame, ++lastFrameVersion);
    return frameVersions.get(frame);
  }
  let changingConnection = false;
  const lifetime = new AbortController();
  let catalog = [], errors = {}, pendingDirectory, directoryTimer, closed = false, legacySelection = selection.read();
  let directoryVersion = 0, directoryScope = '';
  let awemeCache;
  const todayScopes = new Map();
  const todayAccountAccess = new Map(priorDenials.map(({company, accountId, blockedAt, since}) =>
    [accountKey({company, accountId}), {blockedAt, since, status: 'denied', blocked: true, confirmedDenied: true, ticket: 0}]));
  let todayAccessTicket = 0;
  let saved = [], bound = new Map(), pool, bridge, adCreation, pairControl;
  let autonomousSwitches, learning;
  const pendingLearningAnchors = new Map();
  const learningReviewPages = new Map();
  let learningImmediate;
  const observer = createSessionObserver({ledger, clock, endMode: id => invalidate(id)});
  const currentVersion = id => versions.get(id) ?? 0;
  const allowed = account => qualified.has(accountKey(account)) && !denied.has(accountKey(account)) && !remoteDenied.has(accountKey(account));
  const rosterEntry = id => saved.find(row => row.id === id);
  const allAllowed = accounts => Array.isArray(accounts) && accounts.every(allowed);
  function reconcileAweme(accounts, options) {
    if (!awemeCache) return;
    try { awemeCache.reconcile(accounts, options); }
    catch {
      // A failed revocation must prevent subsequent reads of this cache.
      try { awemeCache.close(); } catch {}
      awemeCache = undefined;
    }
  }

  function updateDirectoryVersion(options) {
    const visible = catalog.filter(allowed);
    const next = visible.map(accountKey).sort().join(',');
    if (options || next !== directoryScope) reconcileAweme(visible, options);
    if (next !== directoryScope) { directoryScope = next; directoryVersion++; }
    for (const company of [undefined, ...companies]) {
      const scoped = company === undefined ? visible : visible.filter(account => account.company === company);
      const keys = company === undefined ? next : scoped.map(accountKey).sort().join(',');
      const incomplete = company === undefined ? Object.keys(errors).length > 0 :
        Object.hasOwn(errors, company) || Object.hasOwn(errors, 'directory');
      const previous = todayScopes.get(company);
      if (!previous || previous.keys !== keys || previous.incomplete !== incomplete) {
        const accounts = scoped.map(({company, accountId}) => ({company, accountId}));
        // Scope identity invalidates in-flight reads even if the same accounts later return.
        todayScopes.set(company, {keys, accounts, incomplete, read: null, generation: randomUUID(), accessVersion: 0});
      }
    }
  }

  async function awemeDirectory() {
    if (pendingDirectory) await pendingDirectory;
    if (closed) throw failure(503, '看板正在关闭');
    if (!awemeCache) throw failure(503, '本机抖音号缓存不可用，请检查数据目录后重启看板');
    if (!catalog.length && Object.keys(errors).length) throw failure(503, '当前广告户授权目录未能核实');
    return awemeCache.view(catalog.filter(allowed));
  }

  async function refreshAwemeDirectory(input) {
    if (Object.keys(input).length !== 2 || !identifier(input.requestId) ||
        (input.company !== 'all' && !companies.includes(input.company))) throw failure(400, '请选择要更新的企业并提供有效请求号');
    if (pendingDirectory) await pendingDirectory;
    if (closed) throw failure(503, '看板正在关闭');
    if (!awemeCache) throw failure(503, '本机抖音号缓存不可用，请检查数据目录后重启看板');
    if (!bridge?.awemeDirectory) throw failure(503, '更新抖音号目录需要连接 Ubuntu 只读采集器');
    const targets = input.company === 'all' ? companies : [input.company];
    if (errors.directory || targets.some(company => Object.hasOwn(errors, company))) {
      throw failure(503, '所选企业的授权户清单尚未核实，请稍后更新');
    }
    const visible = catalog.filter(allowed);
    awemeCache.start(visible, input.company === 'all' ? undefined : input.company, input.requestId);
    return awemeCache.view(visible);
  }

  const waitForTodayDirectory = () => Promise.race([pendingDirectory, delay(800, undefined, {ref: false})]);

  function assertTodayScope(company, scope, date, now) {
    if (closed) throw failure(503, '看板正在关闭');
    if (pendingDirectory || scope !== todayScopes.get(company) || date !== statDay.format(now)) {
      throw failure(409, '日期或账户范围已变化，请重新读取');
    }
  }

  function rotateTodayGeneration(scope) {
    scope.generation = randomUUID();
    scope.authorizationRead = null;
  }

  function acceptRemoteTodayGeneration(scope, generation, ticket) {
    const previous = scope.remoteGeneration;
    if (previous && previous.ticket > ticket) return previous.value === generation;
    if (previous?.value !== generation) rotateTodayGeneration(scope);
    scope.remoteGeneration = {value: generation, ticket};
    return true;
  }

  function rememberTodayAccess(company, accounts, at, ticket = ++todayAccessTicket) {
    const revoked = [], evidenceFloors = [], blockedKeys = new Set(), denialChanges = [];
    let eligibilityChanged = false;
    for (const {accountId, status, authorizedSince} of accounts) {
      const account = {company, accountId};
      const key = accountKey(account), prior = todayAccountAccess.get(key);
      if (prior && prior.ticket > ticket) continue;
      const blocked = roomAccessUncertain({status});
      if (blocked !== Boolean(prior?.blocked)) {
        eligibilityChanged = true;
        if (blocked) blockedKeys.add(key);
      }
      const confirmedDenied = status === 'denied' || (blocked && Boolean(prior?.confirmedDenied));
      const newlyDenied = confirmedDenied && !prior?.confirmedDenied;
      const since = Math.max(prior?.since ?? 0, authorizedSince ?? 0, newlyDenied ? at + 1 : 0);
      const blockedAt = blocked ? prior?.blockedAt ?? at : null;
      todayAccountAccess.set(key, {status, blocked, confirmedDenied, since, blockedAt, ticket});
      if (newlyDenied) revoked.push(account);
      if (since > (prior?.since ?? 0)) evidenceFloors.push({...account, since});
      if (confirmedDenied !== Boolean(prior?.confirmedDenied)) denialChanges.push({...account, confirmedDenied, blockedAt, since});
    }
    if (revoked.length || evidenceFloors.length) {
      reconcileAweme(catalog.filter(allowed), {revoked, evidenceFloors});
    }
    if (eligibilityChanged || evidenceFloors.length) {
      for (const name of [company, undefined]) {
        const scope = todayScopes.get(name);
        if (scope) {
          scope.accessVersion++;
          rotateTodayGeneration(scope);
        }
      }
    }
    if (eligibilityChanged) {
      directoryVersion++;
      for (const key of blockedKeys) {
        const owner = bound.get(key);
        const account = owner?.accounts.find(row => accountKey(row) === key);
        if (!account) continue;
        officialSnapshots.delete(key);
        observer.forgetAccount(account);
        adCreation.forgetAccount(account);
      }
      if (blockedKeys.size) identityConflicts = findIdentityConflicts(saved);
      syncCapture();
    }
    invalidateAfterAccountLoss(blockedKeys);
    if (denialChanges.length) remoteAccess?.save(denialChanges);
  }

  function todayAccountVerified(account, at) {
    const access = todayAccountAccess.get(accountKey(account));
    return allowed(account) && !access?.blocked && (at === undefined || at >= (access?.since ?? 0));
  }

  function effectiveOverviewAccount(company, row, now) {
    const account = {company, accountId: row.accountId};
    const since = todayAccountAccess.get(accountKey(account))?.since ?? 0;
    if (!todayAccountVerified(account) || since > now) {
      return {accountId: row.accountId, status: row.status === 'denied' ? 'denied' : 'unverified', observedAt: null};
    }
    if (since <= (row.authorizedSince ?? 0)) return row;
    const expired = row.observedAt !== null && row.observedAt < since;
    return {...row, authorizedSince: since, ...(expired && {observedAt: null, status: row.status === 'ready' ? 'pending' : row.status})};
  }

  function activeMetricAccounts(row) {
    return row.metricAccounts ?? (row.activeSession ?
      [...row.accounts, ...ledger.sessionAccounts({id: row.id, sessionId: row.activeSession.id})] : row.accounts);
  }

  const canReadMetrics = row => activeMetricAccounts(row).every(account => todayAccountVerified(account));

  function invalidateAfterAccountLoss(keys) {
    if (!keys.size) return;
    for (const id of managers.keys()) {
      const row = rosterEntry(id);
      if (row && activeMetricAccounts(row).some(account => keys.has(accountKey(account)))) {
        void Promise.resolve(invalidate(id)).catch(() => {});
      }
    }
  }

  function todayPriorities(scope, company, now) {
    if (!scope.priorities || scope.priorities.until <= now) {
      // Directory hints change slowly. The collector independently verifies every account.
      let rows = [];
      try { rows = awemeCache?.view(scope.accounts, company).rows ?? []; } catch {}
      scope.priorities = {ids: preferredTodayRoomAccounts(rows), until: now + 60_000};
    }
    return scope.priorities.ids;
  }

  // Seed a newly installed collector from the Mac directory even when this tab is closed.
  function publishTodayPriorities() {
    if (!bridge?.todayLiveOverview || closed) return;
    for (const company of companies) {
      const scope = todayScopes.get(company);
      if (!scope || scope.incomplete || scope.publishing) continue;
      const now = clock(), ids = todayPriorities(scope, company, now);
      if (!ids.length) continue;
      const signature = ids.join(',');
      if (scope.published === signature && scope.publishAfter > now) continue;
      const selected = new Set(ids);
      const accounts = scope.accounts.filter(row => selected.has(row.accountId));
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
      const ticket = ++todayAccessTicket;
      scope.publishing = Promise.resolve().then(() => bridge.todayLiveOverview(accounts, signal, company, ids, {seed: true}))
        .then(overview => {
          const completedAt = clock();
          if (!closed && !pendingDirectory && todayScopes.get(company) === scope && overview?.company === company &&
              overview.date === statDay.format(completedAt) && acceptRemoteTodayGeneration(scope, overview.authorizationGeneration, ticket)) {
            rememberTodayAccess(company, overview.accounts, completedAt, ticket);
          }
          scope.published = signature;
          scope.publishAfter = completedAt + 30 * 60_000;
        }).catch(() => {}).finally(() => { scope.publishing = null; });
    }
  }

  function pendingTodayRooms(company, now, displayOnly) {
    const emptyView = {...summarizeTodayLiveRooms({scope: 'authorized', now}), directoryPending: true};
    if (company === undefined) return emptyView;
    const scope = todayScopes.get(company);
    const proof = scope?.authorizationRead;
    const current = displayOnly && proof && !scope.incomplete && emptyView.date === proof.date &&
      proof.generation === scope.generation && proof.accessVersion === scope.accessVersion &&
      proof.completedAt <= now && now < proof.bindingUntil && scope.accounts.every(account => todayAccountVerified(account, now));
    return {...emptyView, company, authorizationUncertain: !current, ...(current && {authorizationGeneration: proof.generation})};
  }

  function samePendingOverviewScope(company, scope, entry, now) {
    return !closed && company !== undefined && !scope.incomplete && scope === todayScopes.get(company) &&
      entry.date === statDay.format(now) && entry.startedGeneration === scope.generation &&
      entry.startedAccessVersion === scope.accessVersion && scope.accounts.every(account => todayAccountVerified(account, now));
  }

  async function todayLiveRooms(company, {fresh = false, reuseBinding = false} = {}) {
    if (closed || company === undefined && !bridge?.todayLiveRooms) throw failure(503, '等待连接官方直播场次采集器');
    const companyField = company === undefined ? {} : {company};
    if (pendingDirectory) await waitForTodayDirectory();
    if (closed) throw failure(503, '看板正在关闭');
    const now = clock();
    if (pendingDirectory) return pendingTodayRooms(company, now, !fresh && !reuseBinding);
    const scope = todayScopes.get(company);
    const {accounts, incomplete} = scope;
    if (!accounts.length) {
      if (incomplete) throw failure(503, '当前广告户授权范围待核实');
      if (company !== undefined) return {...summarizeTodayLiveRooms({scope: 'authorized', now}),
        ...companyField, authorizationGeneration: scope.generation, authorizationUncertain: false};
    }
    if (!bridge?.todayLiveRooms) throw failure(503, '等待连接官方直播场次采集器');

    const date = statDay.format(now);
    const cached = scope.read;
    const sameAuthority = cached?.generation === scope.generation && cached.accessVersion === scope.accessVersion;
    const reusableBinding = reuseBinding && sameAuthority && cached.bindingUntil > now;
    if (!cached || cached.date !== date || cached.expiresAt !== null &&
        (fresh || !sameAuthority || (cached.expiresAt <= now && !reusableBinding))) {
      const entry = {date, expiresAt: null, startedGeneration: scope.generation, startedAccessVersion: scope.accessVersion};
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]);
      const ticket = ++todayAccessTicket;
      let received = false;
      entry.work = Promise.resolve().then(async () => {
        const overview = company && bridge.todayLiveOverview ?
          await bridge.todayLiveOverview(accounts, signal, company, todayPriorities(scope, company, now)) : null;
        const result = overview ?? await bridge.todayLiveRooms(accounts, signal, company);
        const coveredAccounts = overview && new Set(overview.accounts.map(row => row.accountId));
        const fullOverview = overview && overview.accounts.length === accounts.length && coveredAccounts.size === accounts.length &&
          accounts.every(account => coveredAccounts.has(account.accountId));
        const unchangedAuthority = fullOverview && overview.date === date && overview.company === company &&
          scope.remoteGeneration && overview.authorizationGeneration === scope.remoteGeneration.value && overview.accounts.every(row =>
            ['ready', 'pending', 'failed'].includes(row.status) && (row.authorizedSince ?? 0) <=
              (todayAccountAccess.get(accountKey({company, accountId: row.accountId}))?.since ?? 0));
        if (scope.authorizationRead && !unchangedAuthority) scope.authorizationRead = null;
        received = true;
        if (pendingDirectory) await waitForTodayDirectory();
        signal.throwIfAborted();
        const completedAt = clock();
        if (pendingDirectory && unchangedAuthority && samePendingOverviewScope(company, scope, entry, completedAt)) {
          // Callers share this read. Discard the new data and leave the display fallback to each caller.
          if (scope.read === entry) scope.read = null;
          return pendingOverview;
        }
        assertTodayScope(company, scope, date, completedAt);
        const identityEvidence = company === undefined ? undefined : new Map();
        function retainRoomIdentities(view) {
          entry.accessVersion = scope.accessVersion;
          entry.generation = scope.generation;
          if (!identityEvidence) return view;
          entry.bindingSource = todayRoomIdentities(view.rooms, identityEvidence);
          return {...view, rooms: entry.bindingSource.rooms, ...(entry.bindingSource.conflicts.size && {roomDataIncomplete: true})};
        }
        if (overview) {
          if (overview.date !== date || overview.company !== company ||
              !acceptRemoteTodayGeneration(scope, overview.authorizationGeneration, ticket)) throw failure(409, roomReadErrors.get(409));
          rememberTodayAccess(company, overview.accounts, completedAt, ticket);
          entry.expiresAt = overview.accounts.reduce((until, row) =>
            row.status === 'ready' && row.observedAt + todayLiveRoomsTtlMs > completedAt ?
              Math.min(until, row.observedAt + todayLiveRoomsTtlMs) : until, completedAt + 2500);
          entry.bindingUntil = completedAt + roomBindingReuseMs;
          const verified = overview.accounts.map(row => effectiveOverviewAccount(company, row, completedAt));
          const view = retainRoomIdentities(summarizeTodayLiveOverview({...overview, accounts: verified, now: completedAt, identityEvidence}));
          const authorizationCoverage = {unverified: 0, denied: 0};
          for (const row of verified) if (roomAccessUncertain(row)) authorizationCoverage[row.status]++;
          const authorizationUncertain = incomplete || authorizationCoverage.unverified > 0 || authorizationCoverage.denied > 0;
          scope.authorizationRead = !authorizationUncertain && fullOverview && view.coverage.total === accounts.length
            ? {date, generation: entry.generation, accessVersion: entry.accessVersion, completedAt, bindingUntil: entry.bindingUntil}
            : null;
          const checkedTimes = verified.filter(row => row.observedAt !== null).map(row => row.observedAt);
          return entry.view = {...view, company, authorizationGeneration: entry.generation, authorizationUncertain, authorizationCoverage,
            checkedToday: checkedTimes.length,
            oldestObservedAt: checkedTimes.length ? Math.min(...checkedTimes) : null,
            ...(incomplete && {directoryIncomplete: true})};
        }
        if (scope.remoteGeneration) {
          delete scope.remoteGeneration;
          rotateTodayGeneration(scope);
        }
        for (const name of company === undefined ? companies : [company]) {
          const restored = result.snapshots.filter(row => {
            const prior = todayAccountAccess.get(accountKey(row));
            return row.company === name && allowed(row) && prior?.blocked && row.observedAt >= prior.since &&
              row.observedAt > prior.blockedAt && row.observedAt <= completedAt && completedAt - row.observedAt < todayLiveRoomsTtlMs;
          });
          if (restored.length) rememberTodayAccess(name, restored.map(({accountId}) => ({accountId, status: 'ready'})), completedAt, ticket);
        }
        const snapshots = result.snapshots.filter(row => todayAccountVerified(row, row.observedAt));
        const view = retainRoomIdentities(summarizeTodayLiveRooms({scope: 'authorized', now: completedAt, accounts, snapshots,
          nicknames: result.nicknames, identityEvidence}));
        view.coverage.failed += result.failed;
        view.coverage.pending -= result.failed;
        entry.bindingUntil = result.snapshots.reduce((next, snapshot) => {
          const expiresAt = snapshot.observedAt + todayLiveRoomsTtlMs;
          return expiresAt > completedAt ? Math.min(next, expiresAt) : next;
        }, completedAt + roomBindingReuseMs);
        entry.expiresAt = Math.min(entry.bindingUntil, completedAt + 2500);
        return entry.view = {...view, ...companyField, ...(incomplete && {directoryIncomplete: true})};
      }).catch(error => {
        if (scope.read === entry) {
          scope.read = null;
          if (!pendingDirectory || !received || signal.aborted) scope.authorizationRead = null;
        }
        throw roomReadFailure(error, signal);
      });
      scope.read = entry;
    }
    const entry = scope.read;
    const view = await entry.work;
    const completedAt = clock();
    if (view === pendingOverview) {
      if (!fresh && !reuseBinding && samePendingOverviewScope(company, scope, entry, completedAt)) {
        return pendingTodayRooms(company, completedAt, true);
      }
      throw failure(409, roomReadErrors.get(409));
    }
    assertTodayScope(company, scope, date, completedAt);
    if (scope.read !== entry || entry.generation !== scope.generation || entry.accessVersion !== scope.accessVersion) {
      throw failure(409, '日期或账户范围已变化，请重新读取');
    }
    return view;
  }

  async function readTodayRoomBinding(reference, {forSave = false} = {}) {
    const {company, date, generation, roomId} = reference;
    if (date !== statDay.format(clock())) throw failure(409, '直播场次日期已变化，请重新读取');
    if (pendingDirectory) await waitForTodayDirectory();
    if (pendingDirectory) throw failure(409, '广告户授权范围正在更新，请重新读取');
    const scopes = companies.map(name => [name, todayScopes.get(name)]);
    const other = companies.find(name => name !== company);
    const deadline = forSave ? null : delay(roomBindingReadWaitMs, undefined, {ref: false}).then(() => {
      throw failure(503, '官方直播场次正在更新，请稍后重新读取');
    });
    const readCompany = name => {
      const work = todayLiveRooms(name, {fresh: forSave, reuseBinding: !forSave});
      return deadline ? Promise.race([work, deadline]) : work;
    };
    const [selected, otherResult] = await Promise.allSettled([readCompany(company), readCompany(other)]);
    if (selected.status === 'rejected') throw selected.reason;
    if (selected.value.directoryPending) throw failure(409, '广告户授权范围正在更新，请重新读取');
    const reads = scopes.map(([name, scope]) => [name, scope, scope.read, scope.generation, scope.accessVersion]);
    const version = directoryVersion;
    const current = scopes.find(([name]) => name === company)[1];
    if (current.read && current.read.view !== selected.value) throw failure(409, '直播场次已更新，请重新读取');
    function assertCurrent() {
      const now = clock();
      if (version !== directoryVersion) throw failure(409, '广告户授权范围已变化，请重新读取');
      for (const [name, scope, read, verifiedGeneration, accessVersion] of reads) {
        assertTodayScope(name, scope, date, now);
        if (scope.read !== read || scope.generation !== verifiedGeneration || scope.accessVersion !== accessVersion) {
          throw failure(409, '账户授权或直播场次已变化，请重新读取');
        }
      }
      if (generation !== undefined && generation !== current.generation) {
        throw failure(409, '场次列表的账户授权已变化，请重新读取');
      }
      return now;
    }
    assertCurrent();
    const evidence = todayRoomAccountEvidence(current.read?.bindingSource ?? {rooms: [], conflicts: new Set()}, roomId);
    const otherRead = todayScopes.get(other).read;
    const otherView = otherResult.status === 'fulfilled' && otherResult.value;
    const otherSource = otherView && otherRead?.view === otherView ? otherRead.bindingSource : null;
    const {anchorId, handle} = evidence.room;
    const otherHandles = new Set();
    if (otherSource) {
      for (const room of otherSource.rooms) {
        if (room.anchorId !== anchorId && (handle === null || room.handle !== handle)) continue;
        if (room.anchorId !== anchorId || otherSource.conflicts.has(room.roomId) ||
            (handle !== null && room.handle !== null && room.handle !== handle)) {
          throw failure(409, '两家企业的官方主播身份存在冲突，请核对后重新读取');
        }
        if (room.handle !== null) otherHandles.add(room.handle);
        for (const account of room.accounts) evidence.accounts.set(accountKey(account), account);
      }
    }
    const companionHandle = otherHandles.values().next().value ?? null;
    const coverage = selected.value.coverage;
    const incomplete = coverage.ready < coverage.total || selected.value.roomDataIncomplete ||
      !otherView || otherView.directoryPending || otherView.roomDataIncomplete ||
      otherView.coverage.ready < otherView.coverage.total || (otherView.rooms.length > 0 && !otherSource) ||
      scopes.some(([, scope]) => scope.incomplete);
    return {assertCurrent, evidence, incomplete, companionHandle,
      directoryCompanies: otherSource ? companies : [company]};
  }

  function todayRoomBindingView(reference, reading) {
    const {room, accounts: reported} = reading.evidence;
    const {anchorId, nickname} = room;
    const handle = room.handle ?? reading.companionHandle;
    const aliases = todayRoomAliases({anchorId, handle});
    const matches = saved.filter(row => aliases.includes(row.platformAnchorId));
    if (matches.length > 1) throw failure(409, '同一官方主播身份对应多位中台主播，请核对绑定');
    const anchor = matches[0];
    const byNumber = new Map(saved.flatMap(row => row.accounts.map(account => [account.accountId, row.id])));
    const candidates = new Map([...reported].filter(([, account]) => todayAccountVerified(account)));
    const visible = catalog.filter(account => reading.directoryCompanies.includes(account.company) && allowed(account));
    let incomplete = Boolean(reading.incomplete || handle === null || candidates.size < reported.size);
    try {
      if (handle !== null) {
        const cache = awemeCache?.view(visible);
        const trusted = cache?.rows.filter(row => todayAccountVerified(row, row.observedAt)) ?? [];
        incomplete ||= trusted.length < visible.length || Boolean(cache?.pending || cache?.failed);
        for (const row of trusted) {
          if (row.identities.some(identity => identity.handle === handle)) candidates.set(accountKey(row), row);
        }
      }
    } catch { incomplete = true; }
    const verified = new Set(candidates.keys());
    const selected = new Set(anchor?.accounts.map(accountKey));
    for (const account of anchor?.accounts ?? []) candidates.set(accountKey(account), account);
    const accounts = [...candidates].sort(([a], [b]) => a.localeCompare(b)).map(([key, account]) => {
      const {company, accountId} = account;
      const owner = byNumber.get(accountId);
      const occupied = owner !== undefined && owner !== anchor?.id;
      const checked = selected.has(key);
      const reason = occupied ? '已绑定其他主播' : checked && !verified.has(key) ? '既有监控，当前关联或授权未核实' : null;
      return {company, accountId, name: todayAccountVerified(account) ? qualified.get(key).name || accountId : accountId,
        selected: checked, selectable: !occupied, ...(reason && {reason})};
    });
    return {company: reference.company, roomId: room.roomId, date: reference.date, handle: room.handle, anchorId, nickname,
      ...(handle !== room.handle && {resolvedHandle: handle}),
      anchor: anchor ? {id: anchor.id, name: anchor.name, revision: anchor.revision, activeSession: Boolean(anchor.activeSession)} : null,
      accounts, incomplete};
  }

  async function todayLiveRoomBinding(input) {
    const reference = todayRoomReference(input);
    const reading = await readTodayRoomBinding(reference);
    reading.assertCurrent();
    return todayRoomBindingView(reference, reading);
  }

  function invalidate(id) {
    versions.set(id, currentVersion(id) + 1);
    const manager = managers.get(id);
    // setMode revokes pending calls synchronously; cleanup can wait for an in-flight browser receipt.
    if (manager) {
      manager.policy = manager.policySessionId = null;
      return manager.engine.setMode({mode: 'off'});
    }
  }

  function updateRoster() {
    const previousRoster = saved;
    saved = ledger.roster();
    const next = new Map(saved.flatMap(row => row.accounts.map(a => [accountKey(a), row])));
    let accessChanged = false;
    for (const [key, previous] of bound) {
      const current = next.get(key);
      if (current?.id === previous.id && current.revision === previous.revision) continue;
      const account = previous.accounts.find(a => accountKey(a) === key);
      if (current?.id !== previous.id) {
        learningReviewPages.delete(key);
        officialSnapshots.delete(key);
        if (remoteDenied.delete(key)) accessChanged = true;
        observer.forgetAccount(account);
        adCreation?.forgetAccount(account);
      } else adCreation?.revokeScope(account);
    }
    bound = next;
    if (accessChanged) updateDirectoryVersion();
    identityConflicts = findIdentityConflicts(saved);
    const active = new Set(saved.map(row => row.activeSession?.id).filter(Boolean));
    for (const row of previousRoster) {
      if (row.activeSession && !active.has(row.activeSession.id)) scheduleLearningObservations(row.id, true);
    }
  }

  function findIdentityConflicts(anchors) {
    anchors = anchors.map(withRoomIdentity);
    if (anchors.length < 2 || anchors.filter(a => parseOfficialAnchorIdentity(a.platformAnchorId)).length < 2) return new Set();
    return officialIdentityConflicts({anchors, now: clock(), snapshots: [...officialSnapshots.values()].flat()
      .filter(row => todayAccountVerified(row, row.observedAt))});
  }

  const roomSnapshots = row => row.accounts.flatMap(account => (officialSnapshots.get(accountKey(account)) ?? [])
    .filter(snapshot => todayAccountVerified(account, snapshot.observedAt)));

  function monitor(row) {
    const snapshots = roomSnapshots(row);
    const decision = decideOfficialLiveRooms({anchor: withRoomIdentity(row), snapshots, now: clock()});
    if (!row.platformAnchorId && row.activeSession?.roomIdentity) {
      decision.events = decision.events.filter(event => event.platformSessionId === row.activeSession.platformSessionId);
    }
    return identityConflicts.has(row.id) ? {...decision, conflict: true, roomId: null, state: 'unknown', events: [],
      reason: '同一官方直播身份对应多位主播，请核对绑定'} : decision;
  }

  function officialBrowser(row) {
    if (parseOfficialAnchorIdentity(withRoomIdentity(row).platformAnchorId)) return true;
    // Give a newly connected Ubuntu collector a chance to advertise official discovery.
    // Historical file feeds still need their own browser sampling to receive events.
    return !row.platformAnchorId && typeof bridge?.roomAvailability === 'function' && bridge.roomAvailability() !== false;
  }

  function browserMode(row, decision) {
    if (row.activeSession || !officialBrowser(row)) return 'full';
    return decision.state === 'preparing' ? 'opening' : 'off';
  }

  function confirmedForManagement(row) {
    if (!row) return false;
    if (!parseOfficialAnchorIdentity(withRoomIdentity(row).platformAnchorId)) return true;
    const decision = monitor(row);
    return decision.state === 'living' && Boolean(decision.roomId) && decision.roomId === row.activeSession?.platformSessionId;
  }

  function wantsManagedFunnel(account) {
    const row = bound.get(accountKey(account));
    const manager = row && managers.get(row.id);
    return !closed && manager?.policy?.strategy === 'autonomous' && sameAccount(manager.policy, account) &&
      row.activeSession?.id === manager.policySessionId && todayAccountVerified(account) &&
      confirmedForManagement(row) && canReadMetrics(row) && manager.engine.state().mode === 'managed';
  }

  function syncCapture() {
    const targets = saved.flatMap(row => {
      const mode = browserMode(row, monitor(row));
      return (row.bindings ?? row.accounts).filter(account => todayAccountVerified(account)).map(a => ({...a, bindingGeneration: row.id, anchorId: row.id, anchorName: row.name,
        browserSessionManaged: officialBrowser(row),
        browserEnabled: mode !== 'off', browserOpeningOnly: mode === 'opening'}));
    });
    if (legacySelection && todayAccountVerified(legacySelection) && !bound.has(accountKey(legacySelection))) {
      targets.push({...legacySelection, bindingGeneration: 'legacy-selection'});
    }
    pool.setAccounts(targets);
  }

  function accountDenied(account) {
    const key = accountKey(account);
    if (closed || denied.has(key)) return;
    denied.add(key);
    officialSnapshots.delete(key);
    updateDirectoryVersion({revoked: [account]});
    observer.forgetAccount(account);
    adCreation?.forgetAccount(account);
    invalidateAfterAccountLoss(new Set([key]));
    syncCapture();
    void refreshDirectory();
  }

  function bindingAccess(account) {
    const key = accountKey(account);
    const row = bound.get(key);
    if (closed || !row) return;
    if (account.access === 'authorized') {
      if (!remoteDenied.delete(key)) return;
      rememberTodayAccess(account.company, [{accountId: account.accountId, status: 'ready'}], clock());
    } else if (account.access === 'revoked' || account.access === 'unverified') {
      rememberTodayAccess(account.company, [{accountId: account.accountId,
        status: account.access === 'revoked' ? 'denied' : 'unverified'}], clock());
      if (remoteDenied.has(key)) {
        if (account.access === 'revoked') updateDirectoryVersion({revoked: [account]});
        return;
      }
      remoteDenied.add(key);
      officialSnapshots.delete(key);
      observer.forgetAccount(account);
      adCreation.forgetAccount(account);
    } else return;
    updateDirectoryVersion(account.access === 'revoked' ? {revoked: [account]} : undefined);
    syncCapture();
  }

  function applyRooms(row) {
    if (!parseOfficialAnchorIdentity(withRoomIdentity(row).platformAnchorId) ||
        !row.accounts.every(account => todayAccountVerified(account))) return;
    for (const event of monitor(row).events) {
      if (observer.applyOfficialEvent(event, withRoomIdentity(rosterEntry(row.id)))) updateRoster();
    }
    if (managers.get(row.id)?.policySessionId && !confirmedForManagement(rosterEntry(row.id))) {
      void Promise.resolve(invalidate(row.id)).catch(() => {});
    }
  }

  function recordRooms(account, value) {
    const key = accountKey(account);
    const row = bound.get(key);
    if (closed || !row || !todayAccountVerified(account)) return;
    if (managers.get(row.id)?.policySessionId && !confirmedForManagement(row)) {
      void Promise.resolve(invalidate(row.id)).catch(() => {});
    }
    const reading = retainOfficialLiveSnapshot(value, account);
    if (reading && reading.observedAt <= clock()) {
      const prior = officialSnapshots.get(key) ?? [];
      const first = prior[0];
      if (first?.observedAt > reading.observedAt) return;
      if (first?.observedAt === reading.observedAt) {
        if (prior.length === 1 && JSON.stringify(first) !== JSON.stringify(reading)) prior.push(reading);
      } else officialSnapshots.set(key, [reading]);
    } else officialSnapshots.delete(key);
    const previousConflicts = identityConflicts;
    identityConflicts = findIdentityConflicts(saved);
    for (const id of new Set([row.id, ...previousConflicts, ...identityConflicts])) {
      const current = rosterEntry(id);
      if (current) applyRooms(current);
    }
    syncCapture();
  }

  async function verifyAccess(request, expectedOwner, {requireConfirmedDenial = false} = {}) {
    const key = accountKey(request);
    const ownerId = bound.get(key)?.id;
    const stillBound = () => !closed && !request.signal?.aborted && bound.get(key)?.id === ownerId &&
      (expectedOwner === undefined || ownerId === expectedOwner) && allowed(request);
    if (!stillBound()) return false;
    let confirmed;
    try {
      confirmed = await sources.checkAccess(request);
    } catch (error) {
      if (![401, 403].includes(error?.status) && (requireConfirmedDenial || !error?.fatalAuth)) throw error;
      confirmed = false;
    }
    if (!stillBound()) return false;
    if (confirmed === false) accountDenied(request);
    return confirmed === true;
  }

  function record(frame) {
    if (closed || !todayAccountVerified(frame)) return;
    const owner = bound.get(accountKey(frame));
    if (!owner) return;
    const spendStart = frame.source === 'oceanengine-api' ? {
      id: owner.id, official: Boolean(parseOfficialAnchorIdentity(withRoomIdentity(owner).platformAnchorId)), opening: observer.opening,
      onStarted({replaced}) {
        updateRoster();
        syncCapture();
        if (replaced) void Promise.resolve(invalidate(owner.id)).catch(() => {});
      },
    } : undefined;
    const recorded = ledger.record(frame, {spendStart});
    if (recorded && spendStart && (!owner.activeSession || frame.sampledAt < owner.activeSession.startedAt)) {
      scheduleLearningObservations(owner.id, true);
    }
    // Observe a confirmed idle period even when no dashboard tab is polling.
    // The running engine checks its grant against this newly committed ledger state.
    if (spendStart) managers.get(owner.id)?.engine.state();
    if (frame.source === 'oceanengine-browser') {
      observer.observe(frame, owner);
      if (owner.platformAnchorId) updateRoster();
    }
  }

  function syncBridge() {
    // Chosen accounts survive a temporary directory outage. The Ubuntu worker
    // independently checks platform access on every capture.
    bridge?.setAccounts(saved.flatMap(row => row.accounts.map(a => ({company: a.company, accountId: a.accountId}))));
  }

  function recordApiGap(account, at) {
    if (bound.has(accountKey(account))) ledger.recordApiGap(account, at);
  }

  try {
    awemeCache = createPersistentAwemeDirectory({directory, clock,
      read: (accounts, signal, refreshId) => bridge.awemeDirectory(accounts, signal, refreshId)});
  } catch {
    // The directory is optional. Keep the reporting and live-session services available.
  }
  try {
    learning = createManagedLearning({directory, clock});
    if (orders === undefined && (ordersFactory || enableOrders)) {
      const options = {clock, getAnchorNames: () => saved.map(row => row.name)};
      orders = ordersFactory ? ordersFactory(options) : createAnchorOrders({...options, directory, tokenFile: orderTokenFile});
    }
    bridge = bridgeFactory({directory, clock, checkAccess: request => verifyAccess(request), onApiGap: recordApiGap,
      onLiveRooms: recordRooms, onRoomAvailability: syncCapture, onBindingAccess: bindingAccess,
      onFrame: async frame => {
      if (closed) throw failure(503, '采集连接正在关闭');
      if (!bound.has(accountKey(frame))) return;
      if (!todayAccountVerified(frame)) throw failure(403, '本机尚未核实该户授权');
      if (frame.statDate === statDay.format(clock())) {
        if (await pool.ingest(frame)) return; // onFrame records the newly authorized live reading.
      }
      // Late and out-of-order frames can repair historical intervals. An older
      // frame never takes the place of a newer dashboard reading.
      if (!await verifyAccess({...frame, signal: lifetime.signal})) throw failure(403, '回放授权待核');
      const owner = bound.get(accountKey(frame));
      if (ledger.record(frame)) scheduleLearningObservations(owner?.id, true);
    }});
    pool = createAnchorCapture({sources, onFrame: record, onDenied: accountDenied, onApiGap: recordApiGap, clock, apiEnabled: !bridge || bridge.localApi === true, wantsManagedFunnel,
      useLocalApi: account => !bound.has(accountKey(account)) && sameAccount(legacySelection, account)});
    updateRoster();
    adCreation = createClosedAdCenter({directory, clock, platform: closedAdPlatform, signal: lifetime.signal,
      checkAccess: verifyAccess, requireScope: requireCreationScope});
  } catch (error) {
    awemeCache?.close();
    bridge?.close();
    orders?.close();
    learning?.close();
    ledger.close();
    throw error;
  }

  function refreshDirectory() {
    if (closed || pendingDirectory) return pendingDirectory;
    clearTimeout(directoryTimer);
    const blockedAtStart = [...denied];
    pendingDirectory = Promise.resolve().then(() => sources.listAccounts()).then(async result => {
      const cleared = await Promise.all(blockedAtStart.map(async key => {
        const candidate = result.accounts.find(a => accountKey(a) === key);
        if (!candidate) return null;
        try { return await sources.checkAccess({...candidate, signal: lifetime.signal}) ? key : null; }
        catch { return null; }
      }));
      if (closed) return;
      for (const key of cleared) if (key) denied.delete(key);
      catalog = result.accounts;
      errors = result.errors ?? {};
    }).catch(error => {
      if (!closed) { catalog = []; errors = {directory: error.message || '读取授权目录失败'}; }
    }).finally(() => {
      if (!closed) {
        const previous = [...qualified.values()];
        qualified.clear();
        for (const account of catalog) qualified.set(accountKey(account), account);
        updateDirectoryVersion({authoritativeAccounts: catalog,
          authoritativeCompanies: errors.directory ? [] : companies.filter(company => !Object.hasOwn(errors, company))});
        publishTodayPriorities();
        const affected = new Set();
        for (const account of previous.filter(a => !allowed(a))) {
          officialSnapshots.delete(accountKey(account));
          observer.forgetAccount(account);
          adCreation.forgetAccount(account);
          affected.add(accountKey(account));
        }
        invalidateAfterAccountLoss(affected);
        identityConflicts = findIdentityConflicts(saved);
        for (const row of saved) applyRooms(row);
        syncCapture();
        for (const row of saved) scheduleLearningObservations(row.id);
        directoryTimer = setTimeout(refreshDirectory, 60_000);
        directoryTimer.unref?.();
      }
      pendingDirectory = null;
    });
    return pendingDirectory;
  }

  function assertRow(id, revision) {
    const row = rosterEntry(id);
    if (!row) throw failure(404, '未找到主播');
    if (revision !== undefined && revision !== row.revision) throw failure(409, '主播或场次已更新，请刷新后重试');
    return row;
  }

  function requireCreationScope({id, revision, company, accountId}) {
    const row = assertRow(id, revision);
    const account = {company, accountId};
    if (closed) throw failure(503, '正在关闭看板');
    if (!todayAccountVerified(account) || bound.get(accountKey(account))?.id !== row.id) {
      throw failure(403, '请从该主播当前已授权的广告户中选择');
    }
    return row;
  }

  async function verifyLearningScope({id, company, accountId}) {
    if (!identifier(id) || !companies.includes(company) || typeof accountId !== 'string' || !/^\d{1,64}$/u.test(accountId)) {
      throw failure(400, '请指定有效主播、企业和完整广告户号');
    }
    const scope = {id, company, accountId};
    const row = requireCreationScope(scope);
    const account = {company, accountId};
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]);
    let confirmed;
    try { confirmed = await verifyAccess({...account, signal}, id); }
    catch { throw failure(503, '广告户授权暂未核实，请稍后重试'); }
    if (!confirmed) throw failure(403, '该主播的广告户授权已变化');
    return () => {
      const current = requireCreationScope(scope);
      if (current.revision !== row.revision) throw failure(409, '主播或场次已更新，请刷新后重试');
      return {anchorId: id, company, accountId};
    };
  }

  function learningSessionAccess(scope) {
    const accessible = new Map();
    return sessionId => {
      if (!accessible.has(sessionId)) {
        let accounts = [];
        try { accounts = ledger.sessionAccounts({id: scope.anchorId, sessionId}); }
        catch (error) { if (error.status !== 404) throw error; }
        accessible.set(sessionId, accounts.some(account => sameAccount(account, scope)) &&
          accounts.every(account => todayAccountVerified(account)));
      }
      return accessible.get(sessionId);
    };
  }

  function learningCardAccess(hasSessionAccess, cards) {
    const byId = new Map(cards.map(card => [card.id, card]));
    return card => {
      const known = byId.get(card.id);
      const origins = card.sourceSessionIds ?? known?.sourceSessionIds;
      if (origins?.length) return origins.every(hasSessionAccess);
      const first = card.sourceSessionId ?? known?.sourceSessionId;
      return first ? hasSessionAccess(first) : card.source !== 'automatic' && !card.id.startsWith('auto-');
    };
  }

  function visibleLearning(scope, result) {
    const hasSessionAccess = learningSessionAccess(scope);
    const canReadCard = learningCardAccess(hasSessionAccess, result.cards);
    return {cards: result.cards.filter(canReadCard), cases: result.cases.filter(item =>
      hasSessionAccess(item.sessionId) && (item.references ?? []).every(canReadCard) &&
      (item.decisionContext?.offeredCases ?? []).every(entry => hasSessionAccess(entry.sessionId)))};
  }

  function learningInputAllowed({scope, context}) {
    if (!todayAccountVerified(scope) || bound.get(accountKey(scope))?.id !== scope.anchorId) return false;
    const current = visibleLearning(scope, context);
    return current.cards.length === context.cards.length && current.cases.length === context.cases.length;
  }

  function reviewManagedLearning(id, includeRecent) {
    const row = rosterEntry(id);
    if (!row) return;
    const at = clock(), sessionsById = new Map();
    for (const account of row.accounts.filter(account => todayAccountVerified(account))) {
      const scope = {anchorId: id, ...account};
      const hasSessionAccess = learningSessionAccess(scope);
      const key = accountKey(account);
      const {nextBefore, receiptPage = 0} = learningReviewPages.get(key) ?? {};
      const page = learning.reviewSessions(scope, {before: nextBefore ?? undefined, limit: 8});
      const recent = includeRecent && nextBefore != null ? learning.reviewSessions(scope, {limit: 8}).sessions : [];
      learningReviewPages.set(key, {nextBefore: page.nextBefore, receiptPage: receiptPage + 1});
      const pendingActions = () => learning.pendingActions(scope).filter(item => hasSessionAccess(item.sessionId));
      reconcileManagedReceipts({pendingActions, outcome: learning.outcome}, directory, scope, at, receiptPage);
      for (const {sessionId, baselineAsOf, coverageFrom, coverageTo, targetCostFen, targetOrderCount} of [...recent, ...page.sessions]) {
        if (managers.get(id)?.policySessionId === sessionId) continue;
        if (!hasSessionAccess(sessionId)) continue;
        if (!sessionsById.has(sessionId)) {
          const session = row.activeSession?.id === sessionId ? row.activeSession : ledger.getSession({id, sessionId});
          const businessOrders = orders?.state(session.orderAnchorName ?? row.name,
            {...session, startedAt: session.orderFrom ?? session.startedAt});
          sessionsById.set(sessionId, {session, businessOrders});
        }
        const {session, businessOrders} = sessionsById.get(sessionId);
        const view = managedSample(row, session, [baselineAsOf, coverageFrom, coverageTo], businessOrders, at);
        const managedPolicy = {...scope, targetCostFen, targetOrderCount};
        const evidence = managedEvidence({...view, managedPolicy}, at);
        const lastObserved = evidence.asOf ?? evidence.coverage?.to;
        if (session.endedAt != null && lastObserved != null && lastObserved < session.endedAt) {
          evidence.note += '；本次只覆盖至所示观测截止，下播前余段待核';
        }
        learning.observe(scope, {sessionId, at, evidence});
      }
    }
  }

  function scheduleLearningObservations(id, includeRecent = false) {
    if (!id || closed) return;
    pendingLearningAnchors.set(id, includeRecent || pendingLearningAnchors.get(id) === true);
    if (learningImmediate) return;
    learningImmediate = setImmediate(() => {
      learningImmediate = undefined;
      if (closed) return;
      const [id, includeRecent] = pendingLearningAnchors.entries().next().value;
      pendingLearningAnchors.delete(id);
      try { reviewManagedLearning(id, includeRecent); }
      catch {
        // The next directory refresh or late capture can retry the local observation.
      }
      const queued = pendingLearningAnchors.keys().next().value;
      if (queued) scheduleLearningObservations(queued);
    });
    learningImmediate.unref();
  }

  function roomBrowserFor(id, {company, accountId}) {
    const row = requireCreationScope({id, company, accountId});
    return {anchorId: row.id, anchor: row.name, company, accountId};
  }

  function readings(account, options) {
    return todayAccountVerified(account) ? (pool.read(account, options) ?? emptyReadings()) : emptyReadings();
  }

  function sessionTotals(name, session, spend) {
    const businessOrders = session && orders ? orders.state(session.orderAnchorName ?? name,
      {...session, startedAt: session.orderFrom ?? session.startedAt}) : null;
    const value = businessOrders?.count;
    const paid = ['ready', 'stale'].includes(businessOrders?.status) && Number.isSafeInteger(value) && value >= 0 ? value : null;
    const amount = spend.sessionSpendFen;
    const cost = Number.isSafeInteger(amount) && amount >= 0 && paid > 0
      ? Number((2n * BigInt(amount) + BigInt(paid)) / (2n * BigInt(paid))) : null;
    return {businessOrders, metrics: {...spend, sessionPaid: paid, costPerOrderFen: cost,
      paidBasis: paid === null ? null : 'orgbravo-orders', sources: {...spend.sources, sessionPaid: paid === null ? [] : ['orgbravo-orders']}}};
  }

  function managedSample(row, session, priorCutoffs, businessOrders, at) {
    const from = session.startedAt;
    const scanAt = businessOrders?.asOf;
    const asOf = ['ready', 'stale'].includes(businessOrders?.status) &&
      Number.isSafeInteger(scanAt) && scanAt > from && scanAt <= at ? Math.min(scanAt, session.endedAt ?? at) : undefined;
    const sessionKey = {id: row.id, sessionId: session.id};
    let managedSpend = ledger.managedSpend({...sessionKey, asOf});
    if (session.endedAt != null && (asOf ?? at) >= session.endedAt && !managedSpend.complete && !managedSpend.coverage) {
      // The unobserved tail cannot invalidate an already proved session prefix.
      const previous = session.accounts.flatMap(account => account.editions ?? []).reduce((latest, entry) =>
        entry.spendSource === 'oceanengine-api' && Number.isSafeInteger(entry.measuredTo) && entry.measuredTo < session.endedAt
          ? Math.max(latest, entry.measuredTo) : latest, from);
      const prefix = previous > from ? previous : session.endedAt - 1;
      if (prefix > from) managedSpend = ledger.managedSpend({...sessionKey, asOf: prefix});
    }
    const cutoffs = new Set([managedSpend.asOf, managedSpend.coverage?.from, managedSpend.coverage?.to, ...priorCutoffs]);
    const managedOrderWindows = [];
    if (orders) {
      for (const to of cutoffs) {
        if (!Number.isSafeInteger(to) || to <= from || to > Math.min(at, session.endedAt ?? at)) continue;
        const reading = orders.state(session.orderAnchorName ?? row.name, {...session, startedAt: from, endedAt: to});
        if (reading) managedOrderWindows.push({...reading, from, to});
      }
    }
    return {id: row.id, session, businessOrders, managedSpend, managedOrderWindows,
      managedSpendAccounts: ledger.sessionAccounts({id: row.id, sessionId: session.id})};
  }

  function managedInputs(row, policy, businessOrders) {
    const session = row.activeSession;
    const scope = {anchorId: row.id, company: policy.company, accountId: policy.accountId};
    return managedSample(row, session, learning.reviewCutoffs(scope, session.id), businessOrders, clock());
  }

  function getContext(id) {
    const {metricAccounts, ...row} = ledger.get(id, {historyLimit: 0});
    const expiredGrant = managers.get(id)?.policySessionId && !confirmedForManagement(row);
    if (expiredGrant) void Promise.resolve(invalidate(id)).catch(() => {});
    if (!canReadMetrics({...row, metricAccounts}) || closed || expiredGrant) {
      return {id, accounts: [], activeSession: null, openingProjects: [], metrics: {}};
    }
    const accounts = row.accounts.map(a => {
      const data = readings(a);
      return {...a, api: data.api.error ? null : data.api.data, browser: data.browser.error ? null : data.browser.data};
    });
    const manager = managers.get(id);
    const managedPolicy = row.activeSession && row.activeSession.id === manager?.policySessionId ? manager.policy : null;
    const testExclusions = adCreation.testExclusions(row.accounts);
    const totals = sessionTotals(row.name, row.activeSession, row.metrics);
    return {...row, ...totals, managedPolicy,
      ...(managedPolicy?.strategy === 'autonomous' && managedInputs(row, managedPolicy, totals.businessOrders)),
      officialRoomLiving: Boolean(managedPolicy?.strategy === 'autonomous' &&
        parseOfficialAnchorIdentity(withRoomIdentity(row).platformAnchorId) && confirmedForManagement(row)),
      businessGoals: goals.get(id), accounts, testExclusions,
      openingProjects: adCreation.openingProjects(ledger.getOpening(id)
        .filter(entry => row.accounts.some(account => sameAccount(account, entry))), testExclusions),
      takeoverEvidence: managedPolicy?.takeoverProjects?.length || managedPolicy?.createClosed?.takeoverBudgetFen !== undefined
        ? adCreation.takeoverEvidence(id, row.activeSession.id, row.accounts) : []};
  }

  function managedAuthority(id, input, {readOnly = false} = {}) {
    const version = currentVersion(id);
    const revision = rosterEntry(id)?.revision;
    const live = () => {
      if (input.anchorId !== id || !input.sessionId || currentVersion(id) !== version || input.signal?.aborted) return null;
      const view = getContext(id);
      return view.revision === revision && view.activeSession?.id === input.sessionId && view.managedPolicy &&
        (readOnly || view.activeSession.spendIdle?.status !== 'pending_end' || view.officialRoomLiving) ? view : null;
    };
    const {company, accountId, edition, sessionId, signal} = input;
    const scope = {id, revision, company, accountId, edition, sessionId};
    const authorize = async () => typeof input.checkAllowed === 'function' && await input.checkAllowed() === true;
    return {scope, live, signal, authorize};
  }

  function createManagedAd(id, input) {
    const {scope, live, signal, authorize} = managedAuthority(id, input);
    const stillAllowed = () => {
      const grant = live()?.managedPolicy.createClosed;
      return sameTemplate(grant, input) && grant.takeoverBudgetFen === input.takeoverBudgetFen;
    };
    if (!stillAllowed()) throw failure(403, '本场尚未确认该户本版的固定建单模板');
    return adCreation.createProduction({...scope, requestId: input.requestId,
      templateId: input.templateId, templateRevision: input.templateRevision, takeoverBudgetFen: input.takeoverBudgetFen},
      {signal, authorize, stillAllowed});
  }

  function controlManagedAd(id, input) {
    const {scope, live, signal, authorize} = managedAuthority(id, input);
    if (scope.edition !== 'marketing') throw failure(403, '该版别缺少对应的父子广告接管入口');
    const action = {enable_created: 'enable', pause_created: 'pause', enable: 'enable', pause: 'pause', inspect: 'inspect'}[input.action];
    if (!action) throw failure(400, '未知的正式广告接管操作');
    return adCreation.controlProduction({...scope, requestId: input.requestId},
      {signal, authorize, stillAllowed: () => Boolean(live())}, async (operation, authority) => {
        function permission() {
          const view = live();
          if (!view || !sameCreated(operation, input)) return null;
          const policy = view.managedPolicy;
          const proof = view.takeoverEvidence.find(item => sameCreated(item, operation) && item.budgetFen === input.budgetFen);
          const approved = policy.takeoverProjects?.some(target => sameCreated(target, operation) && target.budgetFen === proof?.budgetFen) ||
            operation.originSessionId === scope.sessionId && sameTemplate(policy.createClosed, operation) &&
              policy.createClosed.takeoverBudgetFen === proof?.budgetFen;
          if (!proof || !approved || action === 'enable' && managedTakeoverIssue(policy, view, clock()) ||
              action === 'pause' && !policy.allowPause) return null;
          return {budgetFen: proof.budgetFen, shadow: policy.takeoverExecution !== 'live',
            remainingFen: action === 'enable' ? policy.spendAlertFen - view.metrics.sessionSpendFen : null};
        }
        const {createClosedAdPairControl} = await import('./closed-ad-pair-control.mjs');
        authority.signal.throwIfAborted();
        const grant = permission();
        if (!grant) throw failure(403, '本场授权、项目日预算或经营证据已变化');
        const checkAllowed = async () => Boolean(permission()) && await authority.checkAllowed() && Boolean(permission());
        pairControl ??= createClosedAdPairControl({directory, clock, browser: marketingPairBrowser});
        const startedAt = clock();
        const observationFor = (snapshot, start) => snapshot && snapshot.observedAt >= start ? {...snapshot,
          requestId: operation.requestId, source: 'oceanengine-browser', complete: true,
          startedAt: start, readAt: snapshot.observedAt, budgetFen: snapshot.projectBudgetFen} : null;
        const browser = {operation, anchor: live()?.name, roomBrowser: roomBrowserFor(id, scope), signal: authority.signal, checkAllowed};
        if (action === 'inspect') return observationFor(await pairControl.inspect(browser), startedAt);
        const outcome = await pairControl.run({...browser, action, ...grant, decisionKey: input.decisionKey,
          expectedSwitches: input.expectedSwitches, partialReceipt: input.partialReceipt});
        if (!['verified', 'unchanged'].includes(outcome.status)) return outcome;
        let observation = observationFor(outcome.snapshot, startedAt);
        if (!observation) {
          const refreshedAt = clock();
          observation = observationFor(await pairControl.inspect(browser), refreshedAt);
        }
        const verified = observation?.projectEnabled === (action === 'enable') &&
          observation.promotionEnabled === (action === 'enable');
        return {...outcome, status: verified ? outcome.status : 'uncertain', observation};
      });
  }

  function managerFor(id) {
    let manager = managers.get(id);
    if (manager) return manager;
    manager = {model: '', reasoningEffort: '', engine: null};
    async function autonomousOperation(method, input) {
      const {scope, live, signal, authorize} = managedAuthority(id, input, {readOnly: ['list', 'catalog', 'reconcile'].includes(method)});
      const permitted = () => {
        const policy = live()?.managedPolicy;
        return policy?.strategy === 'autonomous' && sameAccount(policy, scope) &&
          (method === 'reconcile' || ['standard', 'marketing'].includes(scope.edition));
      };
      if (!permitted()) throw failure(403, '本场自主托管户或直播状态已变化');
      const permission = {signal, stillAllowed: permitted, authorize};
      if (method === 'catalog') return adCreation.autonomousCatalog(scope, permission);
      if (method === 'create') return adCreation.createAutonomous({...scope, templateId: input.templateId,
        templateRevision: input.templateRevision, evidenceKey: input.evidenceKey}, permission);
      if (!autonomousSwitches) {
        const build = autonomousSwitchFactory ?? (await import('./autonomous-switch.mjs')).createAutonomousSwitch;
        autonomousSwitches ??= build({directory, clock});
      }
      const checkAllowed = async () => permitted() && await authorize() && permitted();
      if (method === 'reconcile' && !autonomousSwitches.reconcile) return null;
      return autonomousSwitches[method]({...input, roomBrowser: roomBrowserFor(id, scope), checkAllowed});
    }
    const validLearning = (scope, references) => Boolean(manager.learningInput && scope.anchorId === id &&
      sameAccount(manager.learningInput.scope, scope) && learningInputAllowed(manager.learningInput) && learning.valid(scope, references));
    const roundLearning = {...learning,
      context(scope, options) {
        if (!todayAccountVerified(scope) || bound.get(accountKey(scope))?.id !== id || scope.anchorId !== id) {
          throw failure(403, '本场托管广告户授权已变化');
        }
        const context = visibleLearning(scope, learning.context(scope, options));
        manager.learningInput = {scope, context};
        return context;
      },
      valid: validLearning,
      record(scope, decision) {
        if (!validLearning(scope, decision.references)) throw failure(409, '本轮投放经验或来源场次授权已变化，请重新判断');
        return learning.record(scope, decision);
      },
    };
    manager.engine = createAnchorAI({id, directory, ai, clock, learning: roundLearning,
      control: controlFactory?.({id, directory}), getModel: () => manager.model,
      getContext: () => getContext(id), getReasoningEffort: () => manager.reasoningEffort,
      roomBrowserFor: account => roomBrowserFor(id, account),
      schedule: anchorSchedule, unschedule: anchorUnschedule, createClosedEditions: ['standard', 'marketing'],
      createClosed: input => createManagedAd(id, input), controlCreated: input => controlManagedAd(id, input),
      autonomous: Object.fromEntries(['list', 'catalog', 'run', 'create', 'reconcile'].map(method =>
        [method, input => autonomousOperation(method, input)])),
      checkAccess: request => verifyAccess(request, id)});
    managers.set(id, manager);
    return manager;
  }

  async function changeMode(input) {
    let {id, mode, sessionId, revision, modeVersion} = input;
    if (!id && sameAccount(legacySelection, input)) {
      const owner = bound.get(accountKey(input));
      if (!owner || owner.accounts.length !== 1 || mode === 'managed') throw failure(409, '请在主播行核对场次后设置状态');
      ({id, revision} = owner);
      sessionId = owner.activeSession?.id ?? null;
      modeVersion = currentVersion(id);
    }
    if (!['off', 'analysis', 'managed'].includes(mode)) throw failure(400, '未知的 AI 状态');
    const row = assertRow(id);
    if (mode === 'off') { await invalidate(id); return; }
    if (changingConnection || pendingModes.has(id)) throw failure(409, '上一笔连接或主播状态切换尚未结束');
    if (revision !== row.revision || sessionId !== (row.activeSession?.id ?? null) ||
        (modeVersion ?? 0) !== currentVersion(id)) throw failure(409, '主播状态已变化，请刷新后重试');
    const metricsScope = activeMetricAccounts(ledger.get(id, {historyLimit: 0}));
    const metricsAllowed = () => metricsScope.every(account => todayAccountVerified(account));
    if (!row.accounts.length || !metricsAllowed()) throw failure(403, '请先核实主播及本场涉及的广告户授权');
    if (mode === 'managed' && !row.activeSession) throw failure(409, '开始本场后才能启用托管');
    if (mode === 'managed' && !confirmedForManagement(row)) throw failure(409, '请等待官方接口确认当前直播间正在直播');
    const manager = managerFor(id);
    const policy = mode === 'managed' ? readManagedPolicy(input.managedPolicy) : null;
    if (policy?.strategy === 'autonomous' && !row.accounts.some(account => sameAccount(account, policy))) {
      throw failure(403, '自主托管须选择本场主播已绑定的广告户');
    }
    if (manager.engine.state().mode === mode) {
      if (policy && JSON.stringify(policy) !== JSON.stringify(manager.policy)) throw failure(409, '请先切回「监控」，再重新设置本场托管条件');
      return;
    }
    const ticket = currentVersion(id) + 1;
    versions.set(id, ticket);
    pendingModes.add(id);
    const currentGrant = () => !closed && currentVersion(id) === ticket &&
      rosterEntry(id)?.revision === revision && (rosterEntry(id)?.activeSession?.id ?? null) === sessionId &&
      metricsAllowed() &&
      (mode !== 'managed' || confirmedForManagement(rosterEntry(id)));
    try {
      if (manager.engine.state().mode === 'managed') await manager.engine.setMode({mode: 'off'});
      for (const account of row.accounts) {
        if (currentVersion(id) !== ticket) throw failure(409, '主播状态已变化');
        if (!await verifyAccess({...account, signal: lifetime.signal}, id)) throw failure(403, '该主播的广告户授权已变化');
      }
      if (policy?.createClosed) {
        await adCreation.verifyManagedGrant({id, revision, ...policy.createClosed}, {
          stillAllowed: currentGrant,
        });
      }
      const status = await ai.status();
      if (!status.connected || !status.sharing || status.pending) throw failure(409, '请先连接 ChatGPT 并授权使用订阅额度');
      const cached = ai.cachedModels();
      const models = cached.length ? cached : await ai.models({signal: lifetime.signal});
      if (!models.length) throw failure(409, '当前连接没有可用的分析模型');
      const selected = preferences.read();
      const model = models.includes(selected.model) ? selected.model : models[0];
      const effort = selected.model === model && selected.reasoningEffort !== 'default' ? selected.reasoningEffort || '' : '';
      if (effort) {
        if (!Object.hasOwn(ai.modelEfforts?.() ?? {}, model)) await ai.models({signal: lifetime.signal});
        if (!ai.modelEfforts?.()[model]?.includes(effort)) throw failure(409, '当前模型未授权所选推理强度，请在连接设置中重新选择');
      }
      if (!currentGrant()) throw failure(409, '主播、授权或场次已变化');
      const takeovers = policy?.takeoverProjects ?? [];
      if (takeovers.length) {
        for (const target of takeovers.filter(target => target.edition === 'marketing')) {
          await adCreation.freezeTakeover({id, revision, sessionId, ...target}, {stillAllowed: currentGrant});
        }
        const ready = adCreation.takeoverEvidence(id, sessionId, row.accounts);
        if (takeovers.some(target => !ready.some(item => sameAccount(target, item) && target.edition === item.edition &&
            target.projectId === item.projectId && target.budgetFen === item.budgetFen &&
            (target.edition === 'standard' || sameCreated(target, item))))) {
          throw failure(409, '请核实本场已关闭的正式新广告、完整 ID 和日预算');
        }
      }
      if (!currentGrant()) throw failure(409, '主播、授权或场次已变化');
      manager.model = model;
      manager.reasoningEffort = effort;
      manager.policy = policy;
      manager.policySessionId = mode === 'managed' ? sessionId : null;
      await manager.engine.setMode({mode});
      if (currentVersion(id) !== ticket) throw failure(409, '本次状态切换已被撤回');
    } finally {
      pendingModes.delete(id);
    }
  }

  function visibleHistory(name, history) {
    return history.filter(session => session.accounts.every(account => todayAccountVerified(account))).map(session =>
      ({...session, ...sessionTotals(name, session, session.metrics)}));
  }

  function present({spendActivity = [], metricAccounts, ...row}, full = false) {
    const canView = canReadMetrics({...row, metricAccounts});
    const activityByAccount = new Map(spendActivity.filter(account => todayAccountVerified(account)).map(entry => [accountKey(entry), entry]));
    const metrics = canView ? row.metrics : {todaySpendFen: null, sessionSpendFen: null, sessionPaid: null,
      costPerOrderFen: null, partial: true, issues: ['部分广告户授权待核']};
    const manager = canView && managers.get(row.id);
    let aiState = manager ? manager.engine.state() : off();
    if (aiState.lastInput?.learning && manager.learningInput && !learningInputAllowed(manager.learningInput)) {
      aiState = {...aiState, lastInput: null, lastAnalysis: null};
    }
    const history = row.history ?? [];
    const {events, conflict, ...liveRoomMonitor} = monitor(row);
    liveRoomMonitor.browserMode = browserMode(row, liveRoomMonitor);
    const activeSession = !canView && row.activeSession ? {...row.activeSession, spendIdle: null} : row.activeSession;
    const samples = row.accounts.map(account => ({account, lanes: readings(account, {includeProgress: true})}));
    const now = clock(), day = statDay.format(now);
    const deliveryUnits = totalDeliveryUnits(canView ? samples.map(({account, lanes}) => accountDeliveryUnits(account, lanes, day, now)) : []);
    return {...row, activeSession, liveRoomMonitor, ...sessionTotals(row.name, canView ? activeSession : null, metrics), history: visibleHistory(row.name, history),
      deliveryUnits,
      historyNextBefore: history.length >= 5 ? history.at(-1).id : null,
      businessGoals: canView ? goals.get(row.id) : null,
      live: {canEndManually: true, canStartManually: true,
        openingProjectCount: canView && row.activeSession ? adCreation.openingProjects(ledger.getOpening(row.id))
          .reduce((n, entry) => n + entry.projectIds.length, 0) : null},
      ai: {...aiState, version: currentVersion(row.id), model: aiState.mode === 'off' ? null : manager.model,
        reasoningEffort: aiState.mode === 'off' ? null : manager.reasoningEffort || null,
        managedPolicy: aiState.mode === 'managed' ? manager.policy : null}, sessionNotice: observer.notice(row.id),
      readings: samples.map(({account: a, lanes: value}) => {
        const view = key => {
          const {updatedAt, loading, error, data, lastAvailable, stale} = value[key];
          const health = collectionHealth(data);
          const displayed = lastAvailable?.data ?? data;
          const retained = Boolean(lastAvailable || (stale && displayed && health.status !== 'error'));
          let detail = full ? displayed : null;
          if (key === 'api') detail = apiDetailView(detail);
          else if (detail?.browserEditions) {
            detail = {...detail, collectionStatus: collectionHealth(detail).status, browserEditions:
              Object.fromEntries(Object.entries(detail.browserEditions).map(([edition, group]) => [edition, browserEditionView(group)]))};
          }
          return {updatedAt: lastAvailable?.updatedAt ?? updatedAt, dataVersion: frameVersion(displayed), loading, error: todayAccountVerified(a) ? error : '当前户授权待核',
            status: retained ? 'partial' : health.status, issues: health.issues, statDate: displayed?.statDate ?? null,
            ...(displayed?.pendingEdition && {pendingEdition: displayed.pendingEdition}),
            ...(key==='browser' && {referenceUsable:todayAccountVerified(a) && !retained && !error && browserReferenceUsable(data,health)}),
            ...(retained && {stale: true}), ...(lastAvailable && {attemptedAt: updatedAt}), data: detail};
        };
        const activity = activityByAccount.get(accountKey(a));
        return {...a, ...(full && activity && {spendActivity: activity}), api: view('api'), browser: view('browser')};
      })};
  }

  function saveAnchor(input, resolvedTodayRoomHandle) {
    if (!Array.isArray(input.accounts)) throw failure(400, '请输入广告户列表');
    const previous = input.id ? assertRow(input.id, input.revision) : null;
    if (typeof input.platformAnchorId === 'string' && /^(aweme|ocean-anchor):/u.test(input.platformAnchorId.trim()) &&
        !parseOfficialAnchorIdentity(input.platformAnchorId)) throw failure(400, '请核对官方抖音号或主播 ID 的格式');
    if (input.accounts.some(a => !a || !allowed(a) && !previous?.accounts.some(existing => sameAccount(existing, a)))) {
      throw failure(403, '绑定的广告户必须在当前授权目录中');
    }
    const proposedIdentity = input.todayRoom && !previous ?
      todayRoomAliases({...input.todayRoom, handle: resolvedTodayRoomHandle ?? input.todayRoom.handle})[0] : input.platformAnchorId;
    if (proposedIdentity !== undefined && proposedIdentity !== previous?.platformAnchorId &&
        parseOfficialAnchorIdentity(proposedIdentity)) {
      const id = previous?.id ?? 'new-anchor';
      const proposed = {id, platformAnchorId: proposedIdentity, accounts: input.accounts,
        bindings: input.accounts.map(a => previous?.bindings?.find(b => sameAccount(a, b)) ?? {...a, boundAt: clock()})};
      if (findIdentityConflicts([...saved.filter(a => a.id !== id), proposed]).has(id)) {
        throw failure(409, '该抖音号与另一位主播已绑定的官方身份相同');
      }
    }
    if (bridge) {
      const next = new Set(bound.keys());
      for (const account of previous?.accounts ?? []) next.delete(accountKey(account));
      for (const account of input.accounts) next.add(accountKey(account));
      if (next.size > maxBindings && next.size > bound.size) throw failure(400, '已达到远端采集器的绑定上限');
    }
    const updated = ledger.save({id: input.id, requestId: input.requestId, name: input.name, accounts: input.accounts.map(({company, accountId}) => ({company, accountId})),
      ...(input.platformAnchorId !== undefined && {platformAnchorId: input.platformAnchorId}), revision: input.revision,
      ...(input.todayRoom && {todayRoom: input.todayRoom, resolvedTodayRoomHandle, allowLiveAccountChange: Boolean(previous)})});
    updateRoster();
    const cleanup = previous && previous.revision !== updated.revision ? invalidate(previous.id) : undefined;
    applyRooms(rosterEntry(updated.id));
    syncCapture();
    syncBridge();
    return cleanup;
  }

  async function saveTodayRoomAnchor({id, revision, name, accounts, requestId, todayRoom: value}) {
    const todayRoom = todayRoomReference(value, {includeIdentity: true});
    const input = {id, revision, name, accounts, requestId, todayRoom};
    if (ledger.findTodayRoomSave(input)) return;
    const changed = () => failure(409, '官方主播、绑定或广告户授权已变化，请重新读取');
    let reading;
    function verifySelection() {
      reading.assertCurrent();
      const binding = todayRoomBindingView(todayRoom, reading);
      if (binding.anchorId !== todayRoom.anchorId || binding.handle !== todayRoom.handle ||
          binding.anchor?.id !== id || (binding.anchor && binding.anchor.revision !== revision)) throw changed();
      const choices = new Map(binding.accounts.map(row => [accountKey(row), row]));
      const additions = accounts.filter(account => {
        const choice = choices.get(accountKey(account));
        if (!choice?.selectable) throw changed();
        return !choice.selected;
      });
      return {additions, resolvedHandle: binding.resolvedHandle};
    }
    let resolution;
    try {
      reading = await readTodayRoomBinding(todayRoom, {forSave: true});
      if (ledger.findTodayRoomSave(input)) return;
      resolution = verifySelection();
      const {additions, resolvedHandle} = resolution;
      if (additions.length) {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]);
        const access = await Promise.allSettled(additions.map(account =>
          verifyAccess({...account, signal}, undefined, {requireConfirmedDenial: true})));
        if (ledger.findTodayRoomSave(input)) return;
        if (access.some(result => result.status !== 'fulfilled' || result.value !== true)) throw changed();
        if (verifySelection().resolvedHandle !== resolvedHandle) throw changed();
      }
    } catch (error) {
      if (closed) throw failure(503, '正在关闭看板');
      if (ledger.findTodayRoomSave(input)) return;
      throw error;
    }
    return saveAnchor(input, resolution.resolvedHandle);
  }

  return {
    start() { syncBridge(); orders?.start(); return refreshDirectory(); },
    suspendManagement() {
      return Promise.all([...managers.keys()].map(invalidate));
    },
    awemeDirectory,
    refreshAwemeDirectory,
    todayLiveRooms,
    todayLiveRoomBinding,
    async managedLearning(input, {before: cursorValue} = {}) {
      const scope = (await verifyLearningScope(input))();
      let before;
      if (cursorValue !== undefined) {
        const cursor = /^(\d{1,16})\.(\d{1,16})$/u.exec(cursorValue);
        if (!cursor || !cursor.slice(1).map(Number).every(Number.isSafeInteger)) throw failure(400, '经验列表游标无效');
        before = {cards: Number(cursor[1]), cases: Number(cursor[2])};
      }
      const result = learning.list(scope, {before});
      return {...visibleLearning(scope, result), nextBefore: result.nextBefore ? `${result.nextBefore.cards}.${result.nextBefore.cases}` : null};
    },
    async saveManagedLearning(input, card) {
      const scope = (await verifyLearningScope(input))();
      if (typeof card.id === 'string') {
        const previous = learning.getCard(scope, card.id);
        if (previous && !learningCardAccess(learningSessionAccess(scope), [previous])(previous)) {
          throw failure(403, '经验来源场次涉及的广告户授权待核');
        }
      }
      return {card: learning.save(scope, card)};
    },
    async state({legacy = false, deferHistory = false} = {}) {
      const {connected, sharing, pending, error} = await ai.status();
      const anchors = ledger.list({historyLimit: deferHistory ? 0 : undefined})
        .map(row => ({...present(row), ...(deferHistory && {historyDeferred: true})}));
      const result = {version: '1.01', features: {managedPolicy: true, autonomousManagement: true, closedAdCreation: true,
        manualAwemeDirectory: true, managedLearning: true}, anchors, accounts: catalog.filter(allowed),
        directory: {loading: Boolean(pendingDirectory), errors, version: directoryVersion,
          todayRoomGenerations: Object.fromEntries(companies.flatMap(company =>
            todayScopes.has(company) ? [[company, todayScopes.get(company).generation]] : []))},
        connection: {connected, sharing, pending, error},
        collector: bridge?.state() ?? {mode: 'local'}, businessOrders: orders?.state() ?? null};
      if (legacy) {
        result.account = legacySelection && allowed(legacySelection) ? qualified.get(accountKey(legacySelection)) : null;
        result.collection = result.account ? readings(result.account) : emptyReadings();
        result.ai = result.account ? anchors.find(row => row.accounts.some(a => sameAccount(a, result.account)))?.ai ?? off() : off();
      }
      return result;
    },
    detail(id, {deferHistory = false} = {}) {
      const row = assertRow(id);
      const anchor = present(ledger.get(id, {spendActivity: true, historyLimit: deferHistory ? 0 : undefined}), true);
      if (!row.platformAnchorId && row.activeSession?.startSource === 'spend' && allAllowed(row.accounts)) {
        const choices = currentRoomChoices({anchor: row, snapshots: roomSnapshots(row), now: clock()});
        if (choices.length) {
          const names = new Map();
          for (const account of awemeCache?.view(row.accounts).rows ?? []) {
            for (const {handle, nickname} of account.identities) {
              if (!nickname) continue;
              if (!names.has(handle)) names.set(handle, nickname);
              else if (names.get(handle) !== nickname) names.set(handle, null);
            }
          }
          anchor.liveRoomMonitor.roomChoices = choices.map(choice => ({...choice, nickname: names.get(choice.handle) ?? null}));
        }
      }
      const authorizedAccounts = row.accounts.filter(account => todayAccountVerified(account));
      return {anchor: {...anchor, managedLearningAccounts: authorizedAccounts, adCreation: adCreation.detail(row.id, authorizedAccounts)}};
    },
    history(id, before) {
      const row = assertRow(id);
      const page = ledger.history({id, ...(before !== null && {before})});
      return {...page, sessions: visibleHistory(row.name, page.sessions)};
    },
    session(id, sessionId) {
      const row = assertRow(id);
      const scope = {id, sessionId};
      if (!ledger.sessionAccounts(scope).every(account => todayAccountVerified(account))) {
        throw failure(403, '本场涉及的广告户授权待核');
      }
      const session = ledger.getSession(scope);
      return {session: {...session, ...sessionTotals(row.name, session, session.metrics)}};
    },
    async command(action, input) {
      if (closed) throw failure(503, '正在关闭看板');
      switch (action) {
        case 'ad-templates':
        case 'ad-stage':
        case 'ad-create':
        case 'ad-reconcile':
        case 'ad-cleanup': return adCreation.command(action, input);
        case 'accounts': await refreshDirectory(); break;
        case 'anchor-goals': {
          const row = assertRow(input.id);
          if (!allAllowed(row.accounts)) throw failure(403, '请先核实该主播广告户授权');
          goals.save(row.id, {revision: input.revision, targetCostFen: input.targetCostFen, spendAlertFen: input.spendAlertFen});
          break;
        }
        case 'account': {
          if (!allowed(input)) throw failure(403, '请从当前授权目录选择广告户');
          legacySelection = {company: input.company, accountId: input.accountId};
          selection.save(legacySelection);
          syncCapture();
          break;
        }
        case 'anchor':
          if (Object.hasOwn(input, 'todayRoom')) await saveTodayRoomAnchor(input);
          else await saveAnchor(input);
          break;
        case 'start': {
          const row = assertRow(input.id);
          if (!Number.isSafeInteger(input.revision)) throw failure(400, '需要当前主播版本');
          if (!allAllowed(row.accounts)) throw failure(403, '部分户尚未核实平台授权');
          ledger.start({id: row.id, revision: input.revision,
            openingProjects: adCreation.openingProjects(observer.opening(row.accounts, clock()))});
          updateRoster();
          syncCapture();
          break;
        }
        case 'confirm-room': {
          const {id, revision, sessionId, roomId, platformAnchorId, scope} = input;
          if (!Number.isSafeInteger(revision) || !sessionId || !/^[1-9]\d{0,19}$/u.test(typeof roomId === 'string' ? roomId : '') ||
              !parseOfficialAnchorIdentity(platformAnchorId) || !['session', 'anchor'].includes(scope)) {
            throw failure(400, '请指定本场编号、官方房间、官方主播标识和确认范围');
          }
          const row = assertRow(id);
          if (!allAllowed(row.accounts)) throw failure(403, '本场广告户授权待核');
          const active = row.activeSession;
          if (active?.id === sessionId && active.platformSessionId === roomId && active.roomIdentity === platformAnchorId &&
              (scope === 'anchor' ? row.platformAnchorId === platformAnchorId : !row.platformAnchorId)) break;
          if (row.revision !== revision || row.platformAnchorId || active?.id !== sessionId || active.startSource !== 'spend') {
            throw failure(409, '仅可为当前未配置官方身份的消耗场确认房间，请刷新后重试');
          }
          const proposed = {...row, platformAnchorId};
          if (findIdentityConflicts([...saved.filter(other => other.id !== id), proposed]).has(id)) {
            throw failure(409, '该官方身份已关联其他主播');
          }
          const decision = monitor(proposed);
          const event = decision.events.find(item => item.platformSessionId === roomId);
          if (decision.state !== 'living' || decision.roomId !== roomId || !isOfficialLiveEvent(event, proposed, clock()) ||
              !ledger.confirmPlatformSession({id, revision, sessionId, ...event, roomIdentity: platformAnchorId,
                rememberIdentity: scope === 'anchor', openingProjects: observer.opening(row.accounts, event.startedAt)})) {
            throw failure(409, '该主播的官方在播房间与本场消耗触发时点未能核实');
          }
          updateRoster();
          syncCapture();
          if (managers.get(id)?.policySessionId) await invalidate(id);
          break;
        }
        case 'first-day-spend': {
          const row = assertRow(input.id);
          if (!Number.isSafeInteger(input.revision) || !input.sessionId) throw failure(400, '需要场次与主播版本');
          if (!allAllowed(row.accounts)) throw failure(403, '部分户尚未核实平台授权');
          ledger.confirmFirstDaySpend({id: row.id, revision: input.revision, sessionId: input.sessionId});
          updateRoster();
          break;
        }
        case 'end': {
          const row = assertRow(input.id);
          if (!Number.isSafeInteger(input.revision) || !input.sessionId) throw failure(400, '需要场次与主播版本');
          ledger.end({id: row.id, revision: input.revision, sessionId: input.sessionId,
            ...(input.endedAt !== undefined && {manualEndedAt: input.endedAt})});
          updateRoster();
          syncCapture();
          if (row.activeSession?.id === input.sessionId) await invalidate(row.id);
          break;
        }
        case 'collect': {
          if (input.id) {
            const row = assertRow(input.id);
            for (const a of row.accounts.filter(allowed)) pool.refresh(a);
            if (row.activeSession && allAllowed(row.accounts)) void orders?.start();
          } else if (sameAccount(legacySelection, input) && allowed(input)) pool.refresh(input);
          else throw failure(409, '请选择主播或当前广告户');
          break;
        }
        case 'mode': return changeMode(input);
        case 'connect':
          if (changingConnection || pendingModes.size || [...managers.values()].some(m => m.engine.state().mode !== 'off')) {
            throw failure(409, '请等待状态切换完成，并将正在分析或托管的主播切回「监控」，再更换连接');
          }
          changingConnection = true;
          try { return await ai.begin(); }
          finally { changingConnection = false; }
        default: throw failure(404, '入口不存在');
      }
    },
    async close() {
      closed = true;
      lifetime.abort();
      clearTimeout(directoryTimer);
      clearImmediate(learningImmediate);
      pendingLearningAnchors.clear();
      const closers = [() => awemeCache?.close(), () => bridge?.close(), () => pool.close(), () => orders?.close(), () => adCreation.close(),
        ...Array.from(managers.values(), m => () => m.engine.close()), () => pendingDirectory];
      const outcomes = await Promise.allSettled(closers.map(close => Promise.resolve().then(close)));
      if (pairControl) outcomes.push(...await Promise.allSettled([pairControl.close()]));
      if (autonomousSwitches) outcomes.push(...await Promise.allSettled([autonomousSwitches.close()]));
      outcomes.push(...await Promise.allSettled([Promise.resolve().then(() => learning.close()), Promise.resolve().then(() => ledger.close())]));
      const errors = outcomes.filter(r => r.status === 'rejected').map(r => r.reason);
      if (errors.length) throw new AggregateError(errors, '部分采集或 AI 工作未能正常退出');
    }
  };
}
