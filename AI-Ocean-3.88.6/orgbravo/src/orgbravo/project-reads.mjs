import {isDeepStrictEqual} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {OceanApiError} from './ocean-transport.mjs';
import {OceanAccessError, OceanDeadlineError, checkReadLimit, label, oceanPaths} from './ocean-data.mjs';
import {isAmountFen, isTaskRate} from './operations-evidence.mjs';
import {hasFields, isCollectionAccountList, isRecord} from './server-config.mjs';
import {sameIds} from './project-policy.mjs';

export const directoryValidityMs = 60_000;
const actionNames = new Set(['enable', 'disable', 'rate', 'bidFen', 'budgetFen']);
const invalid = () => new OceanAccessError('企业乙目录、授权或项目策略已变化，请重新核验');
const active = policy => !policy || !policy.collectionPaused && policy.current();
const sameGrant = (a,b) => !!b && a.revision === b.revision && a.expiresAt === b.expiresAt;
const limits = ['ready','controlAccountIds','actions','maxBudgetFen','maxBidFen'];
const grants = new WeakMap();
export const directoryGrant = rows => grants.get(rows);

const recoveryPaths = new Set([oceanPaths.rooms, oceanPaths.report, oceanPaths.tools]);
const readRetryMs = 480;

export function createReadRecovery() {
  let nextAt = 0;
  return async (error, path, signal) => {
    if (!recoveryPaths.has(path) || !(error instanceof OceanApiError) ||
        error.kind !== 'business' || error.code !== 51010) return false;
    checkReadLimit(signal);
    const now = performance.now();
    if (now < nextAt) return false;
    nextAt = now + 30_000;
    try {
      await sleep(readRetryMs, undefined, {signal});
    } finally {
      checkReadLimit(signal);
    }
    return true;
  };
}

export function createRecoveryReader(get) {
  const recover = createReadRecovery();
  return async (path, params, signal, ensureCurrent) => {
    if (!recoveryPaths.has(path)) return get(path, params, signal);
    try {
      return await get(path, params, signal);
    } catch (error) {
      if (!await recover(error, path, signal)) throw error;
      ensureCurrent();
      const budget = AbortSignal.timeout(2_500);
      const start = performance.now();
      let recovered = false;
      try {
        const data = await get(path, params, AbortSignal.any([signal, budget]));
        checkReadLimit(signal);
        ensureCurrent();
        recovered = true;
        return data;
      } catch (second) {
        checkReadLimit(signal);
        if (budget.aborted && second instanceof OceanDeadlineError) throw error;
        throw second;
      } finally {
        console.info('只读接口补查', JSON.stringify({path, code: 51010, recovered, elapsedMs: Math.round(performance.now() - start)}));
      }
    }
  };
}

export function captureBusinessScope(businessAccountIds, scopeVersion, candidates) {
  if (businessAccountIds === undefined) return null;
  const version = scopeVersion?.();
  const input = businessAccountIds();
  if (!Array.isArray(input)) throw invalid();
  const accountIds = Object.freeze([...new Set(input)]);
  if (!isCollectionAccountList(accountIds) || accountIds.some(id => BigInt(id) > 9223372036854775807n ||
      candidates && !candidates.has(id))) throw invalid();
  const current = () => {
    try {
      if (version !== scopeVersion?.()) return false;
      const next = businessAccountIds();
      return Array.isArray(next) && (next.length === accountIds.length && accountIds.every((id,i) => id === next[i]) ||
        sameIds(accountIds, [...new Set(next)]));
    } catch { return false; }
  };
  if (!current()) throw invalid();
  return {accountIds, current};
}

function verifiedStatus(data, project, selection) {
  if (!hasFields(data,limits,[]) || data.ready !== true || !isCollectionAccountList(data.controlAccountIds) ||
      !Array.isArray(data.actions) || data.actions.some(action => !actionNames.has(action)) ||
      new Set(data.actions).size !== data.actions.length ||
      !!data.actions.length !== !!data.controlAccountIds.length ||
      (data.actions.includes('budgetFen') ? !isAmountFen(data.maxBudgetFen) : data.maxBudgetFen !== 0) ||
      (data.actions.includes('bidFen') ? !isAmountFen(data.maxBidFen) : data.maxBidFen !== 0)) throw invalid();
  if (!data.actions.length) return;
  if (selection && !sameIds(data.controlAccountIds, selection.accountIds)) throw invalid();
  if (!project) return;
  if (!selection && !new Set(data.controlAccountIds).isSubsetOf(new Set(project.controlAccountIds)) ||
      !sameIds(data.actions,project.actions) ||
      data.maxBudgetFen !== project.maxBudgetFen || data.maxBidFen !== project.maxBidFen) throw invalid();
}

function allowed(data, id, target) {
  if (!data.controlAccountIds.includes(id)) return false;
  if (target === undefined) return true;
  if (!isRecord(target) || Object.hasOwn(target,'accountId') && target.accountId !== id ||
      Object.hasOwn(target,'company') && target.company !== 'orgbravo') return false;
  const fields = ['enabled','rate','budgetFen','bidFen'].filter(key => Object.hasOwn(target,key));
  if (fields.length !== 1) return false;
  const [key] = fields, value = target[key];
  if (key === 'enabled') return typeof value === 'boolean' && data.actions.includes(value ? 'enable' : 'disable');
  if (!data.actions.includes(key)) return false;
  if (key === 'rate') return isTaskRate(value) && (target.edition === undefined || target.edition === 'task');
  return isAmountFen(value) && value <= (key === 'budgetFen' ? data.maxBudgetFen : data.maxBidFen);
}

function verifyDirectory(rows, expected) {
  const ids = Array.isArray(rows) && rows.map(row => row?.accountId);
  if (!isCollectionAccountList(ids) || (expected ? !sameIds(ids, expected) : !ids.length) ||
      rows.some(row => !hasFields(row,['accountId','name'],[]) || !row.name || row.name !== label(row.name))) throw invalid();
  return new Set(ids);
}

export function directoryAuthority(directory, status, project, deadline, selection) {
  const {data: rows, revision, expiresAt} = directory;
  if (!sameGrant(directory,status) || expiresAt <= Date.now() || !active(project) ||
      selection && !selection.current()) throw invalid();
  const selected = verifyDirectory(rows, selection?.accountIds ?? project?.collectionAccountIds);
  const {data} = status;
  verifiedStatus(data,project,selection);
  if (data.controlAccountIds.some(id => !selected.has(id))) throw invalid();
  const until = Math.min(deadline,performance.now() + directoryValidityMs);
  if (performance.now() >= until) throw invalid();
  const canWrite = (id,target) => expiresAt > Date.now() && performance.now() < until && active(project) &&
    (!selection || selection.current()) && allowed(data,id,target);
  return {revision, expiresAt, data, until, canWrite, selection};
}

function validateTargets({path,params}, selected) {
  if (!isRecord(params)) throw invalid();
  if (path === oceanPaths.costs) {
    if (typeof params.account_ids !== 'string' || !/^\[[1-9]\d{0,31}(?:,[1-9]\d{0,31}){0,99}\]$/u.test(params.account_ids) ||
        Object.hasOwn(params,'advertiser_id')) throw invalid();
    const ids = params.account_ids.slice(1,-1).split(',');
    if (new Set(ids).size !== ids.length || ids.some(id => !selected.has(id))) throw invalid();
  } else if (!selected.has(params.advertiser_id) || Object.hasOwn(params,'account_ids')) throw invalid();
  if (Object.hasOwn(params,'advertiser_ids') || Object.hasOwn(params,'account_id')) throw invalid();
}

export function createProjectReads({exchange,socketPath,projectPolicy,shadow,businessAccountIds,scopeVersion}) {
  let expiry = null, authority = null, attempt = 0;
  const candidates = projectPolicy && new Set(projectPolicy.collectionAccountIds);
  const capture = () => captureBusinessScope(businessAccountIds,scopeVersion,candidates);
  const current = () => {
    if (authority?.selection && !authority.selection.current()) authority = null;
    return authority;
  };
  const canWrite = (accountId,target) => !shadow && (current()?.canWrite(accountId,target) ?? false);
  const invalidate = grant => { if (grant === authority) authority = null; };
  async function statusRequest(path, deadline, selection) {
    if (!active(projectPolicy)) throw invalid();
    const timeout = AbortSignal.timeout(2_000);
    const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
    const {ok,body} = await exchange(socketPath,path,null,signal,null,undefined,projectPolicy?.policyVersion);
    if (!ok || !active(projectPolicy) || selection && !selection.current()) throw invalid();
    verifiedStatus(body.data,!selection && !shadow && projectPolicy ?
      {...projectPolicy, controlAccountIds:projectPolicy.collectionAccountIds} : projectPolicy,selection);
    return body;
  }

  let refreshNumber = 0;
  async function status(deadline, refresh = false) {
    const prior = current(), number = ++refreshNumber;
    try {
      const body = await statusRequest('/status',deadline,prior?.selection ?? capture());
      if (prior !== authority || number !== refreshNumber) return body;
      if (!sameGrant(body,prior)) authority = null;
      else if (!isDeepStrictEqual(body.data,prior.data)) {
        if (refresh === true && projectPolicy) {
          const {data,expiresAt} = body;
          const canWrite = (id,target) => expiresAt > Date.now() && performance.now() < prior.until &&
            active(projectPolicy) && (!prior.selection || prior.selection.current()) && allowed(data,id,target);
          authority = {...prior, data, canWrite};
        } else authority = null;
      }
      expiry = body.expiresAt;
      return body;
    } catch (error) {
      if (prior === authority && number === refreshNumber) authority = null;
      throw error;
    }
  }

  async function preview(deadline) {
    if (!projectPolicy) throw invalid();
    const grant = current();
    if (!grant) throw invalid();
    const body = await statusRequest('/preview',deadline,grant.selection);
    if (!sameGrant(body,grant) || grant !== authority || performance.now() >= grant.until) throw invalid();
    return body;
  }

  async function readCandidate(payload,signal,sent) {
    if (!candidates || !active(projectPolicy)) throw invalid();
    const {path,params} = payload;
    if (path === 'candidateDirectory') {
      if (!hasFields(params,['accountIds'],[]) || !isCollectionAccountList(params.accountIds) ||
          params.accountIds.some(id => !candidates.has(id))) throw invalid();
    } else {
      if (path !== oceanPaths.awemes) throw invalid();
      validateTargets(payload,candidates);
    }
    const result = await exchange(socketPath,'/read',payload,signal,sent,undefined,projectPolicy.policyVersion);
    if (!active(projectPolicy)) throw invalid();
    if (result.ok && path === 'candidateDirectory') verifyDirectory(result.body.data,params.accountIds);
    return result;
  }

  async function read(payload,signal,sent,candidate) {
    if (payload.path === 'candidateDirectory' || candidate === true) return readCandidate(payload,signal,sent);
    const directory = payload.path === 'directory';
    if (directory) {
      authority = null;
      attempt++;
    }
    const epoch = attempt;
    const grant = current();
    const until = performance.now() + directoryValidityMs;
    try {
      if (!active(projectPolicy)) throw invalid();
      const selection = grant?.selection ?? capture();
      if (projectPolicy && !shadow && !selection) throw invalid();
      if (directory) {
        if (!hasFields(payload.params,[],[])) throw invalid();
        if (selection) payload = {path:'directory',params:{accountIds:selection.accountIds}};
      } else if (selection || candidates) validateTargets(payload, selection ? new Set(selection.accountIds) : candidates);
      const result = await exchange(socketPath,'/read',payload,signal,sent,undefined,projectPolicy?.policyVersion);
      const refused = !result.ok && ['http', 'authorization'].includes(result.body.kind) && [401, 403].includes(result.body.code);
      if (refused) authority = null;
      if (!active(projectPolicy) || selection && !selection.current() || epoch !== attempt && !refused) throw invalid();
      if (!result.ok) {
        if (!sameGrant(result.body,grant) || ['authorization','unavailable'].includes(result.body.kind) ||
            result.body.code === 40102) authority = null;
        return result;
      }
      if (directory) {
        const verified = await statusRequest('/status',signal,selection);
        if (epoch !== attempt) throw invalid();
        authority = directoryAuthority(result.body,verified,projectPolicy,until,selection);
        const {revision, expiresAt} = authority;
        grants.set(result.body.data, {key:JSON.stringify([revision,expiresAt]),
          current:() => epoch === attempt && expiresAt > Date.now() && sameGrant({revision,expiresAt},authority)});
      } else if (grant && !sameGrant(result.body,grant)) {
        throw invalid();
      }
      expiry = result.body.expiresAt;
      return result;
    } catch (error) {
      if (epoch === attempt && (directory || error instanceof OceanAccessError)) authority = null;
      throw error;
    }
  }
  return {status,read,preview,canWrite,current,invalidate,readOceanExpiry: () => expiry};
}

export function reportBatch(policy, day, live, manual) {
  if (policy?.force !== false || policy.forceSettings || policy.alignSettings ||
      !live?.size || !Number.isSafeInteger(policy.at) || !policy.scope || !Array.isArray(policy.awemeIds)) return null;
  return JSON.stringify([day, policy.scope, policy.at, [...live], [...manual], policy.awemeIds]);
}

// 只合并同一次普通采集的报表页。授权目录每次切换都创建新实例，不保存已完成的结果。
export function createReportReads() {
  const pending = new Map();
  return async (batch, path, params, signal, read) => {
    checkReadLimit(signal);
    if (!batch || path !== oceanPaths.report) return read(signal);
    const key = JSON.stringify([batch, params]);
    let entry = pending.get(key);
    const joined = !!entry;
    if (!entry) {
      if (pending.size >= 128) return read(signal);
      const controller = new AbortController();
      entry = {controller, waiters: 0};
      entry.result = Promise.resolve(read(controller.signal)).finally(() => {
        if (pending.get(key) === entry) pending.delete(key);
      });
      pending.set(key, entry);
    }
    entry.waiters++;
    const cancelled = Promise.withResolvers();
    const stop = () => cancelled.resolve();
    signal.addEventListener('abort', stop, {once: true});
    if (signal.aborted) stop();
    try {
      const value = await Promise.race([entry.result, cancelled.promise]);
      checkReadLimit(signal);
      return joined ? structuredClone(value) : value;
    } finally {
      signal.removeEventListener('abort', stop);
      if (!--entry.waiters && pending.get(key) === entry) {
        pending.delete(key);
        entry.controller.abort();
      }
    }
  };
}
