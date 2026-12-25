import {dateValue, validReportId} from './ai/api-daily.mjs';
import {fitsReportTarget, parseReportPath} from './ai/report-service.mjs';
import {tenants} from './applications.mjs';

export const queryRoles = Object.freeze(['report', 'project', 'directory', 'ai-directory']);
export const policyVersion = /^[a-f0-9]{64}$/u;
const internalPath = /^\/internal\/v2\/(orgalpha|orgbravo)\/(query|directory|verify)$/u;

export function routeIdentity(key) {
  for (const tenant of tenants) {
    for (const role of queryRoles) {
      if (key === (role === 'report' ? tenant : tenant + ':' + role)) return {tenant, role};
    }
  }
  throw new TypeError('Invalid query role');
}

function check(condition, status = 400, headers) {
  if (!condition) throw Object.assign(new Error('Invalid request'), {status, headers});
}

function reportPolicy(req) {
  const header = name => {
    const entries = req.headersDistinct[name];
    check(entries?.length === 1);
    return entries[0];
  };
  const version = header('x-report-policy-version');
  const end = header('x-report-deadline-ms');
  const day = header('x-report-business-day');
  check(policyVersion.test(version) && /^[1-9]\d{12}$/u.test(end));
  try { dateValue(day); } catch { check(false); }
  const deadline = Number(end), now = Date.now();
  check(deadline <= now + 120_000);
  check(deadline > now, 504);
  return {day, deadline, headers: {
    'x-report-policy-version': version,
    'x-report-deadline-ms': end,
    'x-report-business-day': day,
  }};
}

export function authorizedRoute(req, {tenant, role}) {
  check(!Object.keys(req.headersDistinct).some(key => /^(?:x[-_])?(?:oe[-_])?access[-_]token$/iu.test(key)));
  const {url} = req;
  check(typeof url === 'string' && !url.includes('#'), 404);
  const internal = internalPath.exec(url);
  const directory = role === 'directory' || role === 'ai-directory';
  let operation, suffix;
  if (internal) {
    check(internal[1] === tenant, 401);
    check(req.method === 'POST', 405, {Allow: 'POST'});
    operation = internal[2];
    check(operation === 'directory' ? directory : operation === 'verify' ? role === 'project' : !directory, 403);
  } else {
    const index = url.indexOf('?');
    const route = parseReportPath(index < 0 ? url : url.slice(0, index));
    check(route, 404);
    check(req.method === 'GET', 405, {Allow: 'GET'});
    check(!directory && tenant === 'orgalpha' && route.tenant === tenant && route.endpoint === 'daily', 403);
    operation = route.endpoint;
    suffix = index < 0 ? '' : url.slice(index);
    check(fitsReportTarget(operation, suffix.length) && !req.headers['transfer-encoding'] &&
      Number(req.headers['content-length'] ?? 0) === 0);
  }
  const policy = role === 'project' ? reportPolicy(req) : undefined;
  return {tenant, operation, internal: Boolean(internal), suffix, policy};
}

export function directoryPage(data) {
  check(data && ['page,pageSize', 'page,pageSize,version'].includes(Object.keys(data).sort().join(',')));
  const {page, pageSize, version} = data;
  check(Number.isSafeInteger(page) && page >= 1 && Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= 100);
  check(page === 1 && version === undefined || typeof version === 'string' && policyVersion.test(version));
  return {page, pageSize, version};
}

export function verificationIds(data) {
  check(data && Object.keys(data).join(',') === 'accountIds');
  const {accountIds} = data;
  check(Array.isArray(accountIds) && accountIds.length > 0 && accountIds.length <= 1000 &&
    accountIds.every(validReportId) && new Set(accountIds).size === accountIds.length);
  return accountIds;
}
