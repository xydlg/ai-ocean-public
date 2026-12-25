import {discoverAdvertisers} from '../observation/api-accounts.mjs';
import {dateValue, validReportId} from '../observation/api-daily.mjs';
import {classifyAdvertisers} from '../observation/company-classification.mjs';
import {OceanAccessError, OceanAwemeChangeError, checkReadLimit, exactId, handle, isOceanLogPath,
  label, oceanPaths, requireId} from './ocean-data.mjs';
import {captureBusinessScope, createReportReads, reportBatch, directoryGrant} from './project-reads.mjs';
import {createCandidateReads} from './ocean-candidates.mjs';
import {isCollectionAccountList} from './server-config.mjs';
import {createAwemeReader, readCosts, readRooms} from './ocean-live.mjs';
import {createLogDetailCache, operationLogWindow, readOperationLogs, retainLogCursors} from './ocean-logs.mjs';
import {readControlDetail, readDetail} from './ocean-detail.mjs';
import {createDetailCache} from './ocean-detail-cache.mjs';

export {createOrgbravoGet} from './ocean-transport.mjs';

const awemeCacheMs = 5 * 60_000;
const readBudgetMs = 24_000;
const companyName = '示例乙企业有限公司';
const supportedGrants = new Set(['PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', 'CUSTOMER_ADMIN', 'CUSTOMER_OPERATOR']);
const directoryChanges = new WeakMap();

export function isDirectoryChange(ocean, error) {
  return error instanceof OceanAccessError && error.kind === 'directoryChange' &&
    directoryChanges.has(error) && directoryChanges.get(error) === ocean;
}

function manualHandles(ids) {
  if (ids !== undefined && (!(ids instanceof Set) || [...ids].some(id => !handle(id)))) {
    throw new TypeError('手动选户须指定有效的抖音号集合');
  }
  return new Set(ids);
}

function controlIdentity(accountId, day, identity) {
  dateValue(day);
  const {company, accountId: owner, edition, id, projectId, awemeId} = identity ?? {};
  if (owner !== accountId || company !== undefined && company !== 'orgbravo' ||
      !['standard', 'marketing', 'task'].includes(edition) || !validReportId(id) || !validReportId(projectId) ||
      (edition === 'standard') !== (id === projectId) || !handle(awemeId)) {
    throw new TypeError('调控回读须指定企业乙同户的完整对象、父项目和直播间抖音号');
  }
  return {accountId, edition, id, projectId, awemeId};
}

async function awaitDirectory(pending, signal) {
  if (!signal) return pending;
  const cancelled = Promise.withResolvers();
  const interrupt = () => cancelled.resolve();
  signal.addEventListener('abort', interrupt, {once: true});
  try {
    await Promise.race([pending, cancelled.promise]);
    checkReadLimit(signal);
  } finally {
    signal.removeEventListener('abort', interrupt);
  }
}

async function readDirectory(get, allowed) {
  const grants = await get(oceanPaths.grants, {});
  if (!Array.isArray(grants?.list)) throw new OceanAccessError('企业乙授权目录无效');
  const selected = grants.list.filter(grant => grant?.account_name === companyName &&
    supportedGrants.has(grant.account_type));
  if (!selected.length || selected.some(grant => grant.is_valid !== true)) {
    throw new OceanAccessError('企业乙工作台授权缺失或已失效');
  }
  const provider = {get: (path, params) => path === oceanPaths.grants ? {list: selected} : get(path, params)};
  const {advertisers} = await discoverAdvertisers(provider);
  const candidates = allowed ? advertisers.filter(row => allowed.has(row.advertiserId)) : advertisers;
  const classified = await classifyAdvertisers(provider, {advertisers: candidates});
  return classified.advertisers.filter(account => account.company === 'orgbravo')
    .map(account => ({accountId: exactId(account.advertiserId), name: label(account.name)}));
}

export function createOcean({get, collectionAccountIds, readAccounts, readCandidateAccounts, businessAccountIds, scopeVersion}) {
  if (typeof get !== 'function') throw new TypeError('巨量引擎读取接口无效');
  if (collectionAccountIds !== undefined && !isCollectionAccountList(collectionAccountIds)) {
    throw new TypeError('企业乙采集范围无效');
  }
  const allowed = collectionAccountIds === undefined ? null : new Set(collectionAccountIds);
  let scope, directoryRequest, pendingSelection;
  let directoryAttempted = false;

  function changed() {
    const reason = Object.assign(new OceanAccessError('企业乙授权范围已变化，请刷新账户目录'),
      {kind: 'directoryChange'});
    directoryChanges.set(reason, ocean);
    return reason;
  }

  async function directory() {
    if (pendingSelection && !pendingSelection.current()) {
      await directoryRequest.catch(() => {});
    }
    if (!directoryRequest) {
      directoryAttempted = true;
      let previous = scope;
      previous?.change.abort(changed());
      scope = null;
      const selection = captureBusinessScope(businessAccountIds, scopeVersion, allowed);
      const expected = selection && new Set(selection.accountIds);
      const deadline = AbortSignal.timeout(readBudgetMs);
      const pending = readAccounts ? readAccounts(deadline) :
        readDirectory((path, params) => get(path, params, deadline), expected ?? allowed);
      pendingSelection = selection;
      directoryRequest = pending.then(rows => {
        checkReadLimit(deadline);
        const accounts = allowed ? rows.filter(row => allowed.has(row.accountId)) : rows;
        const ids = new Set(accounts.map(account => account.accountId));
        if (selection && (!selection.current() || ids.size !== expected.size ||
            rows.length !== expected.size || !ids.isSubsetOf(expected))) throw changed();
        const grant = directoryGrant(rows);
        if (previous?.selection && !previous.selection.current() || previous?.grant?.key !== grant?.key) previous = null;
        const awemes = new Map();
        const at = Date.now();
        for (const [id, entry] of previous?.awemes ?? []) {
          if (ids.has(id) && entry.expiresAt > at) awemes.set(id, entry);
        }
        const details = previous?.ids.size === ids.size && [...ids].every(id => previous.ids.has(id))
          ? previous.details : createDetailCache();
        const logCursors = retainLogCursors(ids, previous?.logCursors);
        const logDetails = previous?.logDetails ?? createLogDetailCache({maxBytes: 8 * 1024 * 1024, ttlMs: 30 * 60_000});
        logDetails.retain(ids);
        scope = {ids, selection, grant, awemes, details, reports: createReportReads(), logCursors, logDetails, change: new AbortController()};
        return accounts;
      }).finally(() => { directoryRequest = null; pendingSelection = null; });
    }
    return (await directoryRequest).map(account => ({...account}));
  }

  async function inScope(ids, signal, read, batch) {
    ids.forEach(requireId);
    const timeout = AbortSignal.timeout(readBudgetMs);
    const budget = signal ? AbortSignal.any([timeout, signal]) : timeout;
    checkReadLimit(budget);
    if (!directoryAttempted || directoryRequest) await awaitDirectory(directoryRequest ?? directory(), budget);
    const current = scope;
    function ensureCurrent() {
      if (current?.selection && !current.selection.current() || current?.grant && !current.grant.current()) {
        const reason = changed();
        if (scope === current) scope = null;
        current.change.abort(reason);
        throw reason;
      }
    }
    ensureCurrent();
    if (!current || ids.some(id => !current.ids.has(id))) {
      throw new OceanAccessError('广告户未通过企业乙授权和开户主体核对');
    }
    const request = new AbortController();
    const deadline = AbortSignal.any([budget, current.change.signal, request.signal]);
    async function scopedGet(path, params, cutoff) {
      const limit = cutoff ? AbortSignal.any([deadline, cutoff]) : deadline;
      checkReadLimit(limit);
      try {
        ensureCurrent();
        const load = active => get(path, params, active);
        const data = batch ? await current.reports(batch, path, params, limit, load) : await load(limit);
        checkReadLimit(limit);
        ensureCurrent();
        return data;
      } catch (error) {
        if (error instanceof OceanAccessError && scope === current && !isOceanLogPath(path)) {
          scope = null;
          current.change.abort(error);
        }
        throw error;
      }
    }
    try {
      const data = await read(scopedGet, current.awemes, current.details, deadline);
      checkReadLimit(deadline);
      ensureCurrent();
      return data;
    } catch (error) {
      request.abort();
      throw error;
    }
  }

  const accountAwemes = createAwemeReader(awemeCacheMs);

  const ocean = {
    directory,
    ...(allowed && (readCandidateAccounts || !readAccounts) && createCandidateReads({
      allowed, readBudgetMs, scopeVersion,
      readAccounts: readCandidateAccounts ?? ((ids, signal) =>
        readDirectory((path, params) => get(path, params, signal), new Set(ids))),
      get: (path, params, signal) => get(path, params, signal, readCandidateAccounts ? true : undefined),
    })),
    readStats: get.readStats,
    async costs(accountIds, day, signal) {
      if (!Array.isArray(accountIds)) throw new TypeError('准实时消耗须传入广告户列表');
      const ids = [...new Set(accountIds)];
      return inScope(ids, signal, scopedGet => readCosts(scopedGet, ids, day));
    },
    async awemes(accountId) {
      return inScope([accountId], null, (scopedGet, cache) => accountAwemes(scopedGet, cache, accountId));
    },
    async operationLogs(accountId, from, through, signal, next) {
      const window = operationLogWindow(from, through);
      const cutoff = AbortSignal.timeout(readBudgetMs - 1_000);
      return inScope([accountId], signal, (scopedGet, _cache, _details, deadline) => {
        const cursors = scope.logCursors.get(accountId) ?? new WeakMap();
        scope.logCursors.set(accountId, cursors);
        return readOperationLogs(scopedGet, accountId, window,
          {deadline, cutoff, cursors, next, logDetails: scope.logDetails});
      });
    },
    async rooms(accountId, awemeIds, day, signal, verifyBoundary, manualAwemeIds) {
      if (!Array.isArray(awemeIds) || Array.from(awemeIds).some(id => !handle(id))) {
        throw new TypeError('直播场次须传入有效的抖音号列表');
      }
      const wanted = [...new Set(awemeIds)];
      const manual = manualHandles(manualAwemeIds);
      return inScope([accountId], signal, async (scopedGet, cache) => {
        if (!wanted.length) return readRooms(scopedGet, accountId, [], day, verifyBoundary);
        const cached = cache.get(accountId);
        let verified = cached?.expiresAt > Date.now() ? cached.rows : null;
        if (!verified || wanted.some(id => !manual.has(id) && !verified.some(row => row.awemeId === id))) {
          verified = await accountAwemes(scopedGet, cache, accountId, signal);
        }
        const identities = new Map(verified.map(row => [row.awemeId, row]));
        const selected = wanted.map(awemeId => {
          const linked = identities.get(awemeId);
          if (manual.has(awemeId)) return {awemeId, name: linked?.name ?? null, manual: true};
          if (linked) return linked;
          throw new OceanAwemeChangeError('抖音号超出当前广告户授权范围');
        });
        return readRooms(scopedGet, accountId, selected, day, verifyBoundary);
      });
    },
    async detail(accountId, day, claimMaterialRecheck, signal, liveAwemeIds, policy) {
      if (liveAwemeIds !== undefined && (!Array.isArray(liveAwemeIds) || !liveAwemeIds.length ||
          Array.from(liveAwemeIds).some(id => !handle(id)))) throw new TypeError('投放明细须指定有效的在播抖音号');
      const live = liveAwemeIds === undefined ? undefined : new Set(liveAwemeIds);
      const manual = manualHandles(policy?.manualAwemeIds);
      const awemeIds = live && policy?.awemeIds;
      if ((manual.size || awemeIds) && !Array.isArray(awemeIds)) {
        throw new TypeError('投放明细须核对原授权列表和在播抖音号');
      }
      const expected = awemeIds && new Set(awemeIds);
      const materialCutoff = live && policy && AbortSignal.timeout(readBudgetMs - 1_000);
      return inScope([accountId], signal, async (scopedGet, cache, details, deadline) => {
        const entry = cache.get(accountId);
        let authorized = entry?.expiresAt > Date.now() ? entry.rows : null;
        if (expected) {
          authorized ??= await accountAwemes(scopedGet, cache, accountId, signal);
          if (expected.size !== awemeIds.length || expected.size !== authorized.length ||
              authorized.some(row => !expected.has(row.awemeId)) || [...live].some(id => !expected.has(id) && !manual.has(id))) {
            throw new OceanAwemeChangeError('广告户的抖音号授权已变化');
          }
        }
        const sole = !manual.size && authorized?.length === 1 ? authorized[0].awemeId : null;
        const layers = details.open(accountId, day, live, authorized, policy, manual);
        const result = await readDetail(scopedGet, accountId, day, claimMaterialRecheck, live, sole, layers, materialCutoff,
          layers && policy.standardLimit, undefined, layers && expected);
        checkReadLimit(deadline);
        layers?.commit(result);
        return result;
      }, reportBatch(policy, day, live, manual));
    },
    async controlDetail(accountId, day, identity, signal) {
      const target = controlIdentity(accountId, day, identity);
      if (!(signal instanceof AbortSignal)) throw new TypeError('调控回读缺少取消信号');
      const request = new AbortController();
      const deadline = AbortSignal.any([signal, request.signal]);
      const cancel = reason => request.abort(reason);
      try {
        return await inScope([accountId], deadline, scopedGet => readControlDetail(scopedGet, target, cancel));
      } finally {
        cancel();
      }
    },
  };
  return ocean;
}
