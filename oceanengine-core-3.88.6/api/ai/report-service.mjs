import { createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverAuthorized, recheckAuthorization } from '../directory/discovery.mjs';
import { discoverAdvertisers } from './api-accounts.mjs';
import { classifyAdvertisers } from './company-classification.mjs';
import { createDetailPlanCache, fetchDetailReport, parseDetailQuery } from './ad-detail-report.mjs';
import {adSwitchPaths,fetchAdSwitches,parseAdSwitchQuery} from './ad-switches.mjs';
import { fetchDailyReport, parseDailyQuery, validReportId } from './api-daily.mjs';

const reportPath = /^\/v2\/(orgalpha|orgbravo)\/(accounts|daily|details|ad-switches)$/;

export function parseReportPath(path) {
  const match = reportPath.exec(path);
  return match && { tenant: match[1], endpoint: match[2] };
}

export function fitsReportTarget(endpoint, queryLength) {
  // Both tenants have the same budget for the endpoint and its query.
  return endpoint.length + queryLength <= (endpoint === 'ad-switches' ? 2596 : 2044);
}

function validToken(token) {
  return typeof token === 'string' && /^[!-~]{32,512}$/u.test(token);
}

function replyJson(res, status, json, headers = {}) {
  if (res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(json);
}
const reply=(res,status,data,headers)=>replyJson(res,status,JSON.stringify(data),headers);

class ReadBudgetExceeded extends Error {}
class DirectoryUnavailable extends Error {}
class DirectoryTransient extends Error {}
class DirectoryThrottled extends Error {
  constructor(retryAfter) {
    super('Directory refresh limited');
    this.status = 429;
    this.retryAfter = retryAfter;
  }
}

export const platformRetrySeconds = 3;
const platformBusinessCooldown = new Map([
  [40100, platformRetrySeconds],
  [40110, platformRetrySeconds],
  [40130, 60],
]);
export const platformBusinessRetrySeconds = code => platformBusinessCooldown.get(code);

class PlatformThrottled extends Error {
  constructor(code, retryAfter) {
    super('Platform read limited');
    this.status = 429;
    this.retryAfter = retryAfter;
    this.code = code;
  }
}

const directoryTTL=120_000;
const byteLimit=16*1024*1024;
const upstreamTimeoutMs=15_000;
const upstreamRetryDelayMs=1100;
const apiPaths=new Set(['oauth2/advertiser/get/','v3.0/customer_center/account/list/',
  'v3.0/ebp/advertiser_all/list/','2/advertiser/info/','v3.0/report/custom/config/get/','v3.0/report/custom/get/',...adSwitchPaths]);
function upstreamError(path,error,log) {
  const endpoint=apiPaths.has(path)?path:'unknown';
  const code=/^API 业务错误（code=(\d{1,8})）$/u.exec(error?.message);
  const http=/^API HTTP 错误（([1-5]\d{2})）$/u.exec(error?.message);
  const kind=code?'business='+code[1]:http?'http='+http[1]:'class=request_or_response';
  log('report_upstream_failure endpoint='+endpoint+' '+kind);
  const businessCode = code ? Number(code[1]) : undefined;
  if (businessCode === 50000 && path === 'v3.0/customer_center/account/list/') {
    return new DirectoryTransient();
  }
  const retryAfter = http?.[1] === '429' ? platformRetrySeconds : platformBusinessRetrySeconds(businessCode);
  return retryAfter === undefined ? error : new PlatformThrottled(businessCode, retryAfter);
}

// A single accounts query can span multiple role trees. Bound the work across the whole request.
function boundedClient(client, res, clock, log, candidate = false) {
  const deadline = clock() + (candidate ? 95_000 : 60_000);
  let pages = 0;
  let bytes = 0;
  let retried = false;
  async function read(path,params) {
    if (res?.destroyed || clock() >= deadline || ++pages > 200) throw new ReadBudgetExceeded();
    try { return await client.get(path,params); }
    catch (error) { throw upstreamError(path,error,log); }
  }
  return {
    async get(path, params) {
      let data;
      try { data=await read(path,params); }
      catch (error) {
        if (retried || !(error instanceof PlatformThrottled || error instanceof DirectoryTransient)) throw error;
        const limitedDirectory=path==='v3.0/customer_center/account/list/' && error.code===40110;
        const limitedConfig=path==='v3.0/report/custom/config/get/' && error.code===40100;
        if (!(limitedDirectory || limitedConfig || error instanceof DirectoryTransient)) throw error;
        // Only developer and endpoint per-second limits get a short retry. An
        // advertiser limit uses the longer cooldown from the platform error.
        if (res?.destroyed || pages>=200 || clock()+upstreamRetryDelayMs+upstreamTimeoutMs>=deadline) throw error;
        retried=true;
        await delay(upstreamRetryDelayMs);
        if (res?.destroyed || clock()+upstreamTimeoutMs>=deadline) throw error;
        data=await read(path,params);
      }
      bytes += Buffer.byteLength(JSON.stringify(data));
      if (res?.destroyed || clock() >= deadline || bytes > byteLimit) throw new ReadBudgetExceeded();
      return data;
    },
  };
}

const digest = value => createHash('sha256').update(value).digest();
const directoryRateMs = 30_000;
const limited = (res, retryAfter = 30) => reply(res, 429, { error: '请求过于频繁，请稍后再试' },
  { 'Retry-After': String(retryAfter) });

function directoryJson(directory) {
  const json = JSON.stringify(directory);
  if (Buffer.byteLength(json) > byteLimit) throw new ReadBudgetExceeded();
  return json;
}

const authorizationKey = ({ accountId, accountType }) => JSON.stringify([accountId, accountType]);

function scopeDirectory(directory, tenant) {
  const advertisers = directory.advertisers.filter(row => row.company === tenant && validReportId(row.advertiserId));
  const counts = new Map();
  for (const advertiser of advertisers) {
    for (const source of advertiser.authorizations) {
      const key = authorizationKey(source);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const authorizations = [];
  for (const source of directory.authorizations) {
    const advertiserCount = counts.get(authorizationKey(source));
    if (source.isValid && advertiserCount) authorizations.push({ ...source, advertiserCount });
  }
  return { advertisers, authorizations };
}

// Bind one directory to one tenant and one upstream grant. All accepting roles
// share the scan, so its lifetime and budget are independent of any one socket.
export function createScopedDirectory(tenant, { clock = () => performance.now(), log = console.error, inventory, candidate = false } = {}) {
  let cached, pending;
  let nextAttempt = -Infinity;
  const current = () => cached?.expiresAt > clock() ? cached : undefined;

  async function load(client) {
    const snapshot = current();
    if (snapshot) return snapshot;
    const now = clock();
    if (pending) return pending;
    if (now < nextAttempt) throw new DirectoryThrottled(Math.ceil((nextAttempt - now) / 1000));
    nextAttempt = now + directoryRateMs;
    pending = (async () => {
      const bounded = boundedClient(client, undefined, clock, log, candidate);
      const expanded = await discoverAdvertisers(bounded);
      if (inventory) {
        const listed = await inventory(tenant);
        expanded.advertisers = expanded.advertisers.filter(row => listed.has(row.advertiserId));
      }
      const {directory, issues} = await classifyAdvertisers(bounded, expanded);
      const scoped = scopeDirectory(directory, tenant);
      const complete = Object.values(issues).every(count => count === 0);
      const unclassified = scoped.advertisers.map(({ company, ...advertiser }) => advertiser);
      cached = {
        complete,
        ids: new Set(scoped.advertisers.map(row => row.advertiserId)),
        classified: directoryJson(scoped),
        unclassified: directoryJson({ advertisers: unclassified, authorizations: scoped.authorizations }),
        expiresAt: now + directoryTTL,
      };
      if (complete) {
        log('report_directory_complete accounts=' + scoped.advertisers.length);
      } else {
        log('report_directory_incomplete ' + Object.entries(issues).map(([key, count]) => key + '=' + count).join(' '));
      }
      return cached;
    })().catch(error => {
      if (error instanceof PlatformThrottled) {
        log('report_directory_throttled retry_seconds=' + error.retryAfter);
        nextAttempt = clock() + error.retryAfter * 1000;
        throw error;
      }
      log('report_directory_unavailable');
      if (error instanceof ReadBudgetExceeded) throw error;
      throw new DirectoryUnavailable();
    });
    try { return await pending; }
    finally { pending = undefined; }
  }
  return { current, load };
}

// Bind each handler to one caller and one upstream authorization scope.
export function createReportHandler({ clientToken, getClient, tenant, scopedDirectory, candidate = false, maxConcurrent = 4,
  clock=()=>performance.now(), log=console.error } = {}) {
  if (!validToken(clientToken) || typeof getClient !== 'function' || !Number.isSafeInteger(maxConcurrent)
      || maxConcurrent < 1 || (tenant !== undefined && !['orgalpha', 'orgbravo'].includes(tenant))) {
    throw new TypeError('报表服务配置无效');
  }
  const expected = digest(clientToken);
  const detailPlan=createDetailPlanCache(clock);
  const directory = scopedDirectory ?? (tenant && createScopedDirectory(tenant, { clock, log }));
  const recent = [];
  let active = 0;
  let accountsActive = false;
  let lastAccounts = -Infinity;
  let classified;

  return async function handle(req, res) {
    const bearer = /^Bearer ([!-~]{1,512})$/iu.exec(req.headers.authorization || '');
    if (!bearer || !timingSafeEqual(digest(bearer[1]), expected)) {
      return reply(res, 401, { error: '需要有效的项目令牌' }, { 'WWW-Authenticate': 'Bearer realm="report"' });
    }
    if (req.method !== 'GET') return reply(res, 405, { error: '仅支持 GET' }, { Allow: 'GET' });
    const separator = req.url.indexOf('?');
    const path = separator < 0 ? req.url : req.url.slice(0, separator);
    const route = parseReportPath(path);
    const fits = route ? fitsReportTarget(route.endpoint, req.url.length - path.length) : req.url.length <= 2048;
    if (!fits || req.headers['transfer-encoding']
        || Number(req.headers['content-length'] || 0) !== 0) return reply(res, 400, { error: '请求参数无效' });
    if (!route || tenant && route.tenant !== tenant) return reply(res, 404, { error: '接口不存在' });
    const { endpoint } = route;
    const accounts = endpoint === 'accounts';
    const details = endpoint === 'details';
    const switches = endpoint === 'ad-switches';
    const query = new URLSearchParams(separator < 0 ? '' : req.url.slice(separator + 1));
    const includeCompany=accounts && query.size===1 && query.get('includeCompany')==='1';
    let params;
    if (switches) {
      try { params=parseAdSwitchQuery(query); }
      catch { return reply(res,400,{error:'广告开关需要完整户号、版本及 1 至 100 个互异的对象 ID'}); }
    } else if (details) {
      try {
        params = parseDetailQuery(query);
      } catch {
        return reply(res, 400, { error: '明细需要完整户号、连续 1 至 7 天、有效层级及页码。可选版本为 standard 或 marketing，各字段限一次' });
      }
    } else if (!accounts) {
      try { params = parseDailyQuery(query); }
      catch { return reply(res, 400, { error: '请求参数无效' }); }
    }
    if (accounts && query.size>0 && !includeCompany) return reply(res, 400, { error: '请求参数无效' });

    const now = clock();
    if (classified && classified.expiresAt<=now) classified=undefined;
    const unscopedAccounts = accounts && !directory;
    const cached = unscopedAccounts && includeCompany && classified;
    while (recent.length && now - recent[0] >= 60_000) recent.shift();
    if (active >= maxConcurrent || recent.length >= 60 ||
        (unscopedAccounts && !cached && (accountsActive || now - lastAccounts < directoryRateMs))) {
      return limited(res);
    }
    recent.push(now);
    if (cached) return replyJson(res,200,cached.json);
    active++;
    if (unscopedAccounts) {
      accountsActive = true;
      lastAccounts=now;
    }
    try {
      let client;
      try {
        client = await getClient();
      } catch {
        return reply(res, 503, { error: '数据服务暂不可用' });
      }
      const bounded = boundedClient(client,res,clock,log,candidate);
      const scope = directory && await directory.load(client);
      if (scope) {
        if (directory.current() !== scope) throw new DirectoryUnavailable();
        if (accounts) {
          if (!scope.complete) return reply(res, 503, {error: '开户主体资料不完整，请稍后重新查询目录'});
          return replyJson(res, 200, includeCompany ? scope.classified : scope.unclassified);
        }
        if (!scope.ids.has(params.advertiserId)) return reply(res, 403, { error: '当前企业没有已核实的该户报表权限' });
      }
      let result;
      if (accounts) {
        result = await discoverAdvertisers(bounded);
        if (includeCompany) {
          const {directory, issues} = await classifyAdvertisers(bounded, result);
          if (Object.values(issues).some(count => count > 0)) {
            return reply(res, 503, {error: '开户主体资料不完整，请稍后重新查询目录'});
          }
          const json = directoryJson(directory);
          classified = { json, expiresAt: clock() + directoryTTL };
          return replyJson(res,200,json);
        }
      }
      else if (switches) result=await fetchAdSwitches(bounded,params);
      else if (details) result = await fetchDetailReport(bounded, params,detailPlan);
      else result = await fetchDailyReport(bounded, params);
      if (scope && directory.current() !== scope) throw new DirectoryUnavailable();
      reply(res, 200, result);
    } catch (error) {
      if (error instanceof DirectoryThrottled) return limited(res, error.retryAfter);
      if (error instanceof DirectoryUnavailable) return reply(res, 503, { error: '当前企业的开户主体范围暂时无法核实' });
      if (error instanceof ReadBudgetExceeded) return reply(res, 503, { error: '查询超出服务处理上限' });
      if (error instanceof PlatformThrottled) {
        if (switches) return reply(res,429,{error:'广告管理列表读取限频，请稍后重试'},{'Retry-After':'60'});
        return limited(res, error.retryAfter);
      }
      if (details && error?.status === 400) return reply(res, 400, { error: '明细页码超出当前查询范围，请返回首页重新查询' });
      if (details && error?.status === 422) {
        return reply(res, 422, { error: '当前广告户的报表维度、指标或分页排序能力无法提供所选明细' });
      }
      reply(res, 502, { error: '上游数据读取失败' });
    } finally {
      active--;
      if (unscopedAccounts) accountsActive = false;
    }
  };
}

function authorizationVersion(grantVersion, expanded) {
  const sources = expanded.authorizations.map(authorizationKey).sort();
  const memberships = expanded.advertisers.map(row =>
    JSON.stringify([row.advertiserId, row.authorizations.map(authorizationKey).sort()])).sort();
  return digest(JSON.stringify([grantVersion, sources, memberships])).toString('hex');
}

function rejectTarget(status) {
  throw Object.assign(new Error('账户范围无法核实'), {status});
}

export function createTargetDirectory(tenant, {grantVersion, clock, candidate, log = console.error}) {
  let cached, pending, retryAt = -Infinity;
  const current = () => cached && clock() < cached.expiry && Date.now() >= cached.verifiedAtMs &&
    Date.now() < cached.expiresAtMs ? cached : undefined;

  async function expand(client) {
    const started = clock(), verifiedAtMs = Date.now();
    const expanded = await discoverAuthorized(client, tenant, {targets: true});
    const rows = new Map(expanded.advertisers.map(row => [row.advertiserId, row]));
    if (rows.size !== expanded.advertisers.length || rows.size === 0) rejectTarget(503);
    cached = {
      rows, authorizations: expanded.authorizations, incomplete: expanded.incomplete,
      verifiedAtMs, expiresAtMs: verifiedAtMs + directoryTTL, expiry: started + directoryTTL,
      version: authorizationVersion(grantVersion, expanded), confirmed: new Set(), denied: new Set(),
      checking: new Map(),
    };
    return cached;
  }

  async function sources(client) {
    const cachedScope = current();
    if (cachedScope) return cachedScope;
    if (pending) return pending;
    pending = expand(client);
    try { return await pending; }
    catch (error) {
      retryAt = clock() + (error.retryAfter ?? 3) * 1000;
      throw error;
    } finally { pending = undefined; }
  }

  async function classify(client, scope, ids) {
    const advertisers = ids.map(id => scope.rows.get(id));
    const {directory, issues} = await classifyAdvertisers(client, {advertisers, authorizations: scope.authorizations});
    if (ids.length > 1) {
      try { await recheckAuthorization(client, tenant, scope.authorizations); }
      catch (error) {
        if (cached === scope) cached = undefined;
        throw error;
      }
    }
    if (current() !== scope) rejectTarget(503);
    const incomplete = Object.values(issues).some(value => value !== 0);
    for (const {advertiserId, company} of directory.advertisers) {
      if (company === tenant) scope.confirmed.add(advertiserId);
      else if (company || !incomplete) scope.denied.add(advertiserId);
    }
  }

  async function verify(client, ids) {
    if (clock() < retryAt) throw new DirectoryThrottled(Math.ceil((retryAt - clock()) / 1000));
    const bounded = boundedClient(client, undefined, clock, log, candidate);
    const scope = await sources(bounded);
    if (current() !== scope) rejectTarget(503);
    if (ids.some(id => !scope.rows.has(id))) rejectTarget(scope.incomplete ? 503 : 403);
    if (ids.some(id => scope.denied.has(id))) rejectTarget(403);
    const needed = ids.filter(id => !scope.confirmed.has(id) && !scope.checking.has(id));
    if (needed.length) {
      const task = classify(bounded, scope, needed).finally(() => {
        for (const id of needed) scope.checking.delete(id);
      });
      for (const id of needed) scope.checking.set(id, task);
    }
    const tasks = new Set(ids.map(id => scope.checking.get(id)).filter(Boolean));
    await Promise.all(tasks);
    if (current() !== scope) rejectTarget(503);
    if (ids.some(id => scope.denied.has(id))) rejectTarget(403);
    if (!ids.every(id => scope.confirmed.has(id))) rejectTarget(503);
    return scope;
  }
  return {current, verify};
}

export function createProjectDaily({clock, candidate, log = console.error}) {
  const recent = [];
  let active = 0;
  return async function read(client, res, params) {
    const now = clock();
    while (recent.length && now - recent[0] >= 60_000) recent.shift();
    if (active >= 4 || recent.length >= 60) throw new DirectoryThrottled(30);
    recent.push(now);
    active++;
    try {
      return await fetchDailyReport(boundedClient(client, res, clock, log, candidate), params);
    } finally { active--; }
  };
}
