import {validReportId} from '../ai/api-daily.mjs';
import {advertiserInfoPath, classifyAdvertisers} from '../ai/company-classification.mjs';
import {createOceanEngineClient} from '../ai/oceanengine-api.mjs';
import {platformBusinessRetrySeconds} from '../ai/report-service.mjs';
import {candidateWindow} from '../candidate.mjs';
import {readQueryGrant} from '../query-grant.mjs';
import {DirectoryError, customerPath, discoverAuthorized, enterprisePath, grantsPath,
  recheckAuthorization, workspacePath} from './discovery.mjs';

export {checkPage, discoverAuthorized, grantKeys, recheckAuthorization} from './discovery.mjs';

const companies = new Map([
  ['orgalpha', '示例甲企业有限公司'],
  ['orgbravo', '示例乙企业有限公司'],
]);
const paths = new Set([grantsPath, customerPath, enterprisePath, advertiserInfoPath]);
const denied = new Set([40101, 40102, 40103, 40104, 40105, 40107, 40113, 40115, 40118, 40119]);

export function failureStatus(error) {
  if (error instanceof DirectoryError) return error.status;
  const business = Number(/^API 业务错误（code=(\d+)）$/u.exec(error?.message)?.[1]);
  const http = Number(/^API HTTP 错误（(\d{3})）$/u.exec(error?.message)?.[1]);
  if (http === 429 || platformBusinessRetrySeconds(business)) return 'throttled';
  if (http === 401 || http === 403 || denied.has(business)) return 'denied';
  return 'unavailable';
}

export function selectGrants(tenant, data) {
  const company = companies.get(tenant);
  const info = data?.page_info;
  if (!company || !Array.isArray(data?.list) || data.has_more || data.cursor ||
      (info != null && (info.page !== 1 || info.total_page !== 1 || info.total_number !== data.list.length))) {
    throw new DirectoryError('incomplete');
  }
  const selected = new Map();
  for (const grant of data.list) {
    const type = grant?.account_type;
    if (typeof type !== 'string' || !type) throw new DirectoryError('incomplete');
    const workspace = workspacePath(type);
    if (workspace && (typeof grant.account_name !== 'string' || !grant.account_name.trim())) {
      throw new DirectoryError('incomplete');
    }
    // 工作台可以使用别名，户主以 advertiser/info 的 company 字段为准。
    if (workspace && [...companies].some(([key, name]) =>
      key !== tenant && grant.account_name.trim() === name)) continue;
    if (!workspace && type !== 'ADVERTISER') continue;
    if (grant.is_valid === false) throw new DirectoryError('revoked');
    if (grant.is_valid !== true || !validReportId(grant.account_id)) throw new DirectoryError('incomplete');
    const key = [workspace ?? type, grant.account_id].join(':');
    if (!selected.has(key) || type < selected.get(key).account_type) selected.set(key, grant);
  }
  if (!selected.size) throw new DirectoryError('revoked');
  return {list: [...selected.values()]};
}

export function verifiedIds(tenant, {directory, issues}) {
  const advertisers = directory.advertisers;
  if (!companies.has(tenant) || Object.values(issues).some(count => count !== 0) ||
      advertisers.some(row => !validReportId(row.advertiserId)) ||
      new Set(advertisers.map(row => row.advertiserId)).size !== advertisers.length) {
    throw new DirectoryError('incomplete');
  }
  const ids = advertisers.filter(row => row.company === tenant).map(row => row.advertiserId);
  if (!ids.length) throw new DirectoryError('empty');
  return ids;
}

export async function readOfficialDirectory(tenant, app) {
  const start = performance.now();
  const generatedAtMs = Date.now();
  const run = candidateWindow({intervalMs: 3000, requests: 20, windowMs: 60_000, waitForWindow: true});
  let requests = 0, bytes = 0;
  async function projection() {
    try { return await readQueryGrant(tenant, app); }
    catch { throw new DirectoryError('grant_unavailable'); }
  }
  const {token, version: grantVersion} = await projection();
  const client = createOceanEngineClient({accessToken: token});
  async function revalidate() {
    if ((await projection()).version !== grantVersion) throw new DirectoryError('grant_changed');
  }
  async function get(path, params) {
    if (!paths.has(path) || ++requests > 220) throw new DirectoryError('incomplete', 'request_limit');
    const data = await run(async () => {
      if (requests > 1) await revalidate();
      if (performance.now() - start >= 12 * 60_000) throw new DirectoryError('incomplete', 'time_limit');
      return client.get(path, params);
    });
    bytes += Buffer.byteLength(JSON.stringify(data));
    if (bytes > 32 * 1024 * 1024) throw new DirectoryError('incomplete', 'size_limit');
    return data;
  }
  const expanded = await discoverAuthorized({get}, tenant);
  const classified = await classifyAdvertisers({get}, expanded, {includeName: true});
  const ids = new Set(verifiedIds(tenant, classified));
  const entries = classified.directory.advertisers;
  const advertisers = entries.filter(row => ids.has(row.advertiserId));
  const otherTenant = entries.filter(row => row.company !== null && row.company !== tenant).length;
  await recheckAuthorization({get}, tenant, expanded.authorizations);
  await revalidate();
  return {generatedAtMs, grantVersion, advertisers, otherTenant};
}

export async function readOfficialIds(tenant, app) {
  return (await readOfficialDirectory(tenant, app)).advertisers.map(row => row.advertiserId);
}
