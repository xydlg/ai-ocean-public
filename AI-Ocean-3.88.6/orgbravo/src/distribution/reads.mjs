import {createHash, randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createCompanyReportClients} from '../dashboard/classified-report-clients.mjs';
import {companies} from '../dashboard/company-accounts.mjs';
import {createCompanyReportClient} from '../dashboard/report-client.mjs';
import {validReportId} from '../observation/api-daily.mjs';
import {createCollectorAwemeDirectory, readOfficialAwemeDirectory} from '../simple/collector-aweme-directory.mjs';
import {readOfficialRooms} from '../simple/collector-live-rooms.mjs';
import {accountKey, checkApiFrame, identifier, maxBindings, maxFrameBytes} from '../simple/collector-protocol.mjs';
import {createCollectorTodayLiveRooms} from '../simple/collector-today-live-rooms.mjs';
import {createDataSources} from '../simple/data.mjs';
import {validateOfficialLiveSnapshot} from '../simple/official-live-rooms.mjs';
import {officialTodayLiveRoomSources, validateTodayLiveRoomSource} from '../simple/today-live-rooms.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {createCollectorOverviewSource, readVerifiedCollectorOverview} from './collector-overview.mjs';

const operations = new Set(['accounts', 'access', 'report', 'rooms', 'today', 'company-today', 'overview', 'directory']);
const unavailable = '只读数据暂不可用，请稍后重试';
const denied = '当前企业没有已核实的该户读取权限';
const reportIssue = '本项报表读取未完成';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function failure(status, message) {
  return Object.assign(new Error(message), {status});
}

function fields(value, required, optional = []) {
  return object(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function validScope(value) {
  return companies.includes(value?.company) && validReportId(value.accountId);
}

function parseScope(value) {
  if (!fields(value, ['company', 'accountId']) || !validScope(value)) {
    throw failure(400, '请选择有效企业和完整字符串广告户号');
  }
  return {company: value.company, accountId: value.accountId};
}

function parseBatch(op, body) {
  const companyOnly = op === 'company-today' || op === 'overview';
  const required = companyOnly ? ['company', 'accounts'] : ['accounts'];
  const optional = op === 'overview' ? ['priorityAccountIds'] : op === 'directory' ? ['refreshId'] : [];
  if (!fields(body, required, optional) || companyOnly && !companies.includes(body.company) ||
      !Array.isArray(body.accounts) || body.accounts.length > (op === 'today' ? 128 : maxBindings)) {
    throw failure(400, '只读批量查询参数无效');
  }
  const accounts = body.accounts.map(parseScope);
  const ids = new Set(accounts.map(scope => scope.accountId));
  if (ids.size !== accounts.length || companyOnly && accounts.some(scope => scope.company !== body.company)) {
    throw failure(400, '批量查询须使用唯一且归属一致的账户');
  }
  if (Object.hasOwn(body, 'refreshId') && !identifier(body.refreshId)) throw failure(400, '目录刷新标识无效');
  const priorities = body.priorityAccountIds ?? [];
  if (Object.hasOwn(body, 'priorityAccountIds') && (!Array.isArray(body.priorityAccountIds) ||
      priorities.length > accounts.length || new Set(priorities).size !== priorities.length ||
      priorities.some(id => !ids.has(id)))) throw failure(400, '首选直播账户须属于本批查询范围');
  return {...body, accounts, priorities: new Set(priorities)};
}

function publicCatalog(value) {
  if (!Array.isArray(value?.accounts)) throw failure(502, '授权目录回执无效');
  const owners = new Map(), duplicates = new Set((value.conflictingAccountIds ?? []).filter(validReportId));
  for (const row of value.accounts) {
    if (!validScope(row) || typeof row.name !== 'string') throw failure(502, '授权目录回执无效');
    if (owners.has(row.accountId)) duplicates.add(row.accountId);
    owners.set(row.accountId, {company: row.company, accountId: row.accountId, name: row.name});
  }
  const errors = Object.fromEntries(companies.filter(company => Object.hasOwn(value.errors ?? {}, company))
    .map(company => [company, '该企业的授权目录未能完整核实']));
  const authoritativeCompanies = companies.filter(company => Array.isArray(value.authoritativeCompanies) ?
    value.authoritativeCompanies.includes(company) : !Object.hasOwn(errors, company));
  return {accounts: [...owners.values()].filter(({accountId}) => !duplicates.has(accountId)), errors,
    authoritativeCompanies, conflictingAccountIds: [...duplicates]};
}

function publicReport(frame, scope) {
  try { checkApiFrame(frame, scope); }
  catch { throw failure(502, '报表回执与查询范围不符'); }
  if (Object.values(frame.editionReports).some(group => !object(group))) throw failure(502, '报表回执无效');
  const editionReports = Object.fromEntries(Object.entries(frame.editionReports).map(([edition, group]) => {
    const {errors, ...report} = group;
    if (!Object.hasOwn(group, 'errors')) return [edition, report];
    return [edition, {...report, errors: Object.fromEntries(['daily', 'ad', 'material']
      .filter(level => Object.hasOwn(errors ?? {}, level)).map(level => [level, reportIssue]))}];
  }));
  return {...frame, editionReports, ...(Object.hasOwn(frame, 'error') && {error: reportIssue})};
}

export function createDataReads({sources, reportUpstream, readRooms = readOfficialRooms,
  readTodayRooms = scope => readOfficialRooms({...scope, today: true}), readDirectory = readOfficialAwemeDirectory,
  readCollectorOverview, clock = Date.now, maxConcurrent = 4} = {}) {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 16) throw new RangeError('只读查询并发设置无效');
  if (readCollectorOverview === undefined && process.env.AI_OCEAN_OVERVIEW_KEY_FILE !== undefined) {
    readCollectorOverview = createCollectorOverviewSource({keyFile: process.env.AI_OCEAN_OVERVIEW_KEY_FILE});
  }
  let clients;
  if (!sources) {
    if (!reportUpstream) {
      const configPath = process.env.AI_OCEAN_COLLECTOR_REPORT_FILE;
      if (typeof configPath !== 'string' || !isAbsolute(configPath)) throw new Error('只读报表凭据配置无效');
      reportUpstream = {createCompanyReportClient: company => createCompanyReportClient(company, {configPath})};
    }
    clients = createCompanyReportClients(reportUpstream, clock);
    sources = createDataSources({clients, clock});
  }
  const lifetime = new AbortController();
  const requests = new Set();
  const waitingForOfficialSlot = new Set();
  const authorization = new Map();
  const generation = new Map(companies.map(company => [company, {id: randomUUID(), fingerprint: null}]));
  let officialReads = 0, closing;

  function revokeObserved(company, removed, at) {
    let changed = false;
    for (const proof of authorization.values()) {
      if (proof.company === company && proof.allowed && removed(proof.accountId)) {
        proof.allowed = false;
        proof.blockedAt = at;
        changed = true;
      }
    }
    if (changed) generation.get(company).id = randomUUID();
  }

  if (clients) for (const company of companies) {
    // A directory read for another account can observe an intervening revocation or overlap.
    clients[company].observeDirectory((hasAccount, at) => revokeObserved(company, id => !hasAccount(id), at));
    clients[company].observeSharedConflicts?.((conflictFor, at) => revokeObserved(company, id => conflictFor(id) === true, at));
  }

  function rememberAccess(scope, allowed) {
    const key = accountKey(scope), previous = authorization.get(key);
    if (!previous && !allowed) return false;
    if (previous && previous.allowed !== allowed) generation.get(scope.company).id = randomUUID();
    const since = allowed && previous?.allowed ? previous.since : clock();
    authorization.delete(key);
    authorization.set(key, {...scope, allowed, since, blockedAt: allowed ? previous?.blockedAt : since});
    // A receipt without a tracked proof cannot pass knownAccess. A later read starts a new proof.
    if (authorization.size > 4 * maxBindings) authorization.delete(authorization.keys().next().value);
    return allowed;
  }

  function knownAccess(scope, since) {
    const proof = authorization.get(accountKey(scope));
    if (!proof?.allowed || since !== undefined && (proof.since > since || proof.blockedAt >= since)) return false;
    if (!clients) return true;
    const known = clients[scope.company].knownSharedAccountScope([scope.accountId]);
    return known?.blocked === false && (since === undefined || (known.restoredAt.get(scope.accountId) ?? 0) <= since);
  }

  async function verifyScopes(scopes, signal) {
    signal.throwIfAborted();
    if (!scopes.length) return [];
    if (clients) {
      // A shared check refreshes the complete company directory. Refresh both before checking ownership,
      // including for single-company batches, so concurrent/overlapping assignments cannot escape detection.
      const results = await Promise.allSettled(companies.map(company =>
        clients[company].checkSharedAccounts([scopes[0].accountId], {signal})));
      signal.throwIfAborted();
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      return scopes.filter(scope => {
        // A successful refresh can still omit the requested ID. Only an explicit
        // unblocked scope in the refreshed owning directory proves membership.
        const known = clients[scope.company].knownSharedAccountScope([scope.accountId]);
        return rememberAccess(scope, known?.blocked === false);
      });
    }
    const allowed = [];
    for (let start = 0; start < scopes.length; start += maxConcurrent) {
      const batch = scopes.slice(start, start + maxConcurrent);
      const checks = await Promise.all(batch.map(scope => sources.checkAccess({...scope, signal})));
      signal.throwIfAborted();
      allowed.push(...batch.filter((scope, index) => rememberAccess(scope, checks[index] === true)));
    }
    return allowed;
  }

  async function requireAccess(scope, signal) {
    if (!(await verifyScopes([scope], signal)).length) throw failure(403, denied);
  }

  async function requireBatchReadAccess(scope, signal) {
    try { await requireAccess(scope, signal); }
    catch (error) {
      signal.throwIfAborted();
      if (![429, 503, 504].includes(error?.status)) throw error;
      // Retry verification once inside the same refresh. A short directory outage
      // should neither invalidate the round nor release an unverified receipt.
      const after = Number.isFinite(error.retryAfter) ? Math.min(20_000, Math.max(250, error.retryAfter * 1000)) : 250;
      await delay(after, undefined, {ref: false, signal});
      await requireAccess(scope, signal);
    }
  }

  async function authorizedRead(read, scope, signal, verify = requireAccess) {
    await verify(scope, signal);
    const startedAt = clock();
    const value = await read({...scope, signal});
    await verify(scope, signal);
    if (!knownAccess(scope, startedAt)) throw failure(403, denied);
    return value;
  }

  async function acquireOfficialSlot(signal) {
    signal.throwIfAborted();
    if (officialReads < maxConcurrent) {
      officialReads++;
      return;
    }
    // At most the active request allowance and one queued job per company in
    // each collector can wait here. The job's own deadline bounds its wait.
    await new Promise((resolve, reject) => {
      function ready() {
        signal.removeEventListener('abort', cancelled);
        resolve();
      }
      function cancelled() {
        waitingForOfficialSlot.delete(ready);
        reject(signal.reason);
      }
      waitingForOfficialSlot.add(ready);
      signal.addEventListener('abort', cancelled, {once: true});
    });
  }

  function releaseOfficialSlot() {
    const next = waitingForOfficialSlot.values().next().value;
    if (next) {
      waitingForOfficialSlot.delete(next);
      next();
    } else officialReads--;
  }

  function officialReader(read, verify) {
    return async ({company, accountId, signal}) => {
      await acquireOfficialSlot(signal);
      try { return await authorizedRead(read, {company, accountId}, signal, verify); }
      finally { releaseOfficialSlot(); }
    };
  }

  const catalog = async () => publicCatalog(await sources.listAccounts({includeAuthorization: true}));
  const listForCollector = () => catalog();
  const roomRead = officialReader(readRooms);
  const today = createCollectorTodayLiveRooms({listAccounts: listForCollector, knownAccess,
    read: officialReader(readTodayRooms, requireBatchReadAccess), clock, signal: lifetime.signal, background: false});
  const directory = createCollectorAwemeDirectory({listAccounts: listForCollector, knownAccess,
    read: officialReader(readDirectory, requireBatchReadAccess), clock, signal: lifetime.signal});

  function checkGeneration(company, data) {
    const ids = data.accounts.filter(scope => scope.company === company).map(scope => scope.accountId).sort();
    const fingerprint = createHash('sha256').update(JSON.stringify([ids, data.authoritativeCompanies.includes(company)])).digest('hex');
    const current = generation.get(company);
    if (current.fingerprint !== fingerprint) Object.assign(current, {fingerprint, id: randomUUID()});
    return current.id;
  }

  async function readOverview({company, accounts, priorities}, allowed, signal) {
    const date = beijingDay(clock());
    const data = await catalog();
    signal.throwIfAborted();
    const listed = new Set(data.accounts.map(accountKey));
    const selected = allowed.filter(scope => listed.has(accountKey(scope)))
      .sort((a, b) => Number(priorities.has(b.accountId)) - Number(priorities.has(a.accountId)));
    const authorizationGeneration = checkGeneration(company, data);
    const reading = await today.query(selected, company, {includeFailedAccountIds: true});
    const verified = new Set(selected.map(accountKey));
    const snapshots = new Map(reading.snapshots.map(item => [item.accountId, item]));
    const names = new Map(reading.names.map(row => [`${accountKey(row)}/ocean-anchor:${row.anchorId}`, row.nickname]));
    const rows = [], sources = [];
    for (const scope of accounts) {
      const {accountId} = scope;
      if (!verified.has(accountKey(scope))) {
        const status = data.authoritativeCompanies.includes(company) ? 'denied' : 'unverified';
        rows.push({accountId, status, observedAt: null});
        continue;
      }
      const snapshot = snapshots.get(accountId);
      const since = authorization.get(accountKey(scope))?.since;
      if (!knownAccess(scope)) {
        rows.push({accountId, status: 'unverified', observedAt: null});
        continue;
      }
      const evidence = snapshot && knownAccess(scope, snapshot.observedAt) && officialTodayLiveRoomSources(snapshot, names);
      if (evidence) {
        sources.push(...evidence.map(row => validateTodayLiveRoomSource(row, {date, now: clock()})).filter(Boolean));
        rows.push({accountId, status: 'ready', observedAt: snapshot.observedAt, authorizedSince: since});
      } else {
        const status = reading.failedAccountIds.has(accountId) || snapshot ? 'failed' : 'pending';
        rows.push({accountId, status, observedAt: null, authorizedSince: since});
      }
    }
    if (beijingDay(clock()) !== date || generation.get(company).id !== authorizationGeneration) {
      throw failure(409, '日期或账户授权已变化，请重新读取');
    }
    const output = {company, date, authorizationGeneration, accounts: rows, sources};
    if (Buffer.byteLength(JSON.stringify(output)) > maxFrameBytes) throw failure(413, '今日场次回执过大，请分批查询');
    return output;
  }

  async function readBatch(op, body, signal) {
    const input = parseBatch(op, body);
    if (op === 'overview' && readCollectorOverview) return readVerifiedCollectorOverview(input, readCollectorOverview, signal, clock);
    const allowed = await verifyScopes(input.accounts, signal);
    if (op === 'overview') return readOverview(input, allowed, signal);
    const isDirectory = op === 'directory';
    const result = isDirectory ? await directory.query(allowed, {refreshId: input.refreshId}) : await today.query(allowed, input.company);
    const rows = (isDirectory ? result.rows : result.snapshots).filter(row => knownAccess(row, row.observedAt));
    const failed = input.accounts.length - allowed.length + result.failed + (isDirectory ? result.rows.length : result.snapshots.length) - rows.length;
    const envelope = {pending: result.pending, failed, total: input.accounts.length};
    if (isDirectory) return {rows, ...envelope};
    const retained = new Set(rows.map(accountKey));
    return {snapshots: rows, names: result.names.filter(row => retained.has(accountKey(row))), ...envelope};
  }

  async function execute(op, body, signal) {
    if (op === 'accounts') {
      if (!fields(body, [])) throw failure(400, '授权目录查询参数无效');
      return catalog();
    }
    if (op === 'access' || op === 'report' || op === 'rooms') {
      const scope = parseScope(body);
      if (op === 'access') return {allowed: (await verifyScopes([scope], signal)).length === 1};
      if (op === 'report') return publicReport(await authorizedRead(value => sources.captureApi(value), scope, signal), scope);
      const snapshot = await roomRead({...scope, signal});
      if (!validateOfficialLiveSnapshot(snapshot, scope)) throw failure(502, '官方直播回执与查询范围不符');
      return {snapshot};
    }
    return readBatch(op, body, signal);
  }

  function publicFailure(error, caller, deadline) {
    if (lifetime.signal.aborted) return failure(503, unavailable);
    if (caller?.aborted) return failure(499, '只读请求已取消');
    if (deadline.aborted) return failure(504, '只读请求超时');
    switch (error?.status) {
      case 400: return failure(400, '只读请求参数无效');
      case 401:
      case 403: return failure(403, denied);
      case 409: return failure(409, '日期或账户授权已变化，请重新读取');
      case 413: return failure(413, '只读回执过大，请分批查询');
      case 429: return failure(429, '只读请求过于频繁，请稍后重试');
      case 502: return failure(502, '只读数据回执无效');
      case 504: return failure(504, '只读请求超时');
      default: return failure(503, unavailable);
    }
  }

  async function handle(op, body, caller) {
    if (!operations.has(op)) throw failure(404, '只读接口不存在');
    if (lifetime.signal.aborted || requests.size >= maxConcurrent) throw failure(503, unavailable);
    const deadline = AbortSignal.timeout(op === 'report' ? 145_000 : 35_000);
    const signal = AbortSignal.any([lifetime.signal, deadline, ...(caller ? [caller] : [])]);
    const work = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      const data = await execute(op, body, signal);
      signal.throwIfAborted();
      return data;
    });
    requests.add(work);
    try { return await work; }
    catch (error) { throw publicFailure(error, caller, deadline); }
    finally { requests.delete(work); }
  }

  async function close() {
    lifetime.abort();
    const results = await Promise.allSettled([today.close(), directory.close(), Promise.resolve().then(() => sources.close?.()),
      ...requests]);
    if (results.slice(0, 3).some(result => result.status === 'rejected')) throw failure(503, unavailable);
  }

  return {handle, close: () => closing ??= close()};
}
