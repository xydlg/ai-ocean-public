import {platformBusinessRetrySeconds, platformRetrySeconds} from '../ai/report-service.mjs';
import {grantKeys, selectGrants} from '../directory/official.mjs';
import {readVerified} from '../directory/snapshot.mjs';
import {fields, identifiers, requireMaterial} from './policy.mjs';
import {readPlatformResponse} from './read.mjs';

const grants = 'oauth2/advertiser/get/';
const roster = '2/ebp/advertiser/list/';
const details = '2/advertiser/info/';
const roles = new Set(['PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', 'PLATFORM_ROLE_ENTERPRISE_BP_OPERATOR']);
const integerFields = new Set(['code', 'page', 'page_size', 'total_page', 'total_number']);
const validId = id => typeof id === 'string' && /^[1-9]\d{0,18}$/u.test(id) && BigInt(id) <= 9223372036854775807n;
const validName = name => typeof name === 'string' && name.trim() && name.length <= 100;
const complete = condition => requireMaterial(condition, 502);

async function snapshot(directory) {
  try {
    return await readVerified(directory, 'orgalpha');
  } catch {
    throw Object.assign(new Error('账户目录不可用'), {status: 503});
  }
}

function platform(token, signal, fetchImpl) {
  let bytes = 0;
  return async (route, params) => {
    complete(!signal.aborted);
    const headers = {Accept: 'application/json'};
    const query = new URLSearchParams(params);
    if (route === grants) query.set('access_token', token);
    else headers['Access-Token'] = token;
    let body;
    try {
      const response = await fetchImpl('https://api.oceanengine.com/open_api/' + route + '?' + query, {
        method: 'GET', headers, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
      });
      const raw = await readPlatformResponse(response);
      bytes += Buffer.byteLength(raw);
      complete(bytes <= 32 * 1024 * 1024);
      body = JSON.parse(raw, (key, value, context) => {
        if (typeof value !== 'number') return value;
        if (key === 'id' || key.endsWith('_id')) return context.source;
        if (integerFields.has(key)) complete(Number.isSafeInteger(value) && /^\d+$/u.test(context.source));
        return value;
      });
    } catch (error) {
      requireMaterial(false, [401, 403, 429].includes(error?.status) ? error.status : 502);
    }
    const retryAfter = platformBusinessRetrySeconds(body?.code) ?? (body?.code === 429 ? platformRetrySeconds : undefined);
    if (retryAfter) throw Object.assign(new Error('素材库上游限流'), {status: 429, retryAfter});
    complete(body?.code === 0 && body.data != null);
    return body.data;
  };
}

async function authorized(get, organizationId) {
  const data = await get(grants);
  complete(Array.isArray(data.list));
  const list = data.list.map(row => {
    if (!roles.has(row?.account_type)) return row;
    const id = row.account_id ?? row.advertiser_id ?? row.id;
    complete((row.advertiser_id === undefined || row.advertiser_id === id) &&
      (row.id === undefined || row.id === id));
    return {...row, account_id: id};
  });
  let selected;
  try {
    selected = selectGrants('orgalpha', {...data, list}).list;
  } catch (error) {
    requireMaterial(false, error?.status === 'revoked' ? 403 : 502);
  }
  requireMaterial(selected.some(row => row.account_id === organizationId && roles.has(row.account_type)), 403);
  return grantKeys(selected);
}

async function readRoster(get, {organizationId, prefix}, allowed) {
  const names = new Map(), seen = new Set();
  let first;
  for (let page = 1; page <= 100; page++) {
    const data = await get(roster, {
      enterprise_organization_id: organizationId, account_source: 'AD', page, page_size: 100,
      filtering: JSON.stringify({active_account: false, account_name: prefix}),
    });
    const {page_info: info, account_list: rows} = data;
    complete(Array.isArray(rows) && rows.length > 0 && rows.length <= 100 &&
      Number.isSafeInteger(info?.total_page) && info.total_page >= page && info.total_page <= 100 &&
      (info.page === undefined || info.page === page) && (info.page_size === undefined || info.page_size === 100) &&
      (info.total_number === undefined || Number.isSafeInteger(info.total_number) && info.total_number > 0) &&
      (data.has_more === undefined || data.has_more === (page < info.total_page)) && !data.cursor &&
      (data.enterprise_organization_id === undefined || data.enterprise_organization_id === organizationId));
    first ??= info;
    complete(first.total_page === info.total_page && first.total_number === info.total_number);
    for (const row of rows) {
      const id = row?.account_id, name = row?.account_name;
      complete(validId(id) && validName(name) && !seen.has(id) &&
        (row.advertiser_id === undefined || row.advertiser_id === id) &&
        (row.account_source === undefined || row.account_source === 'AD') &&
        (row.enterprise_organization_id === undefined || row.enterprise_organization_id === organizationId));
      seen.add(id);
      if (allowed.has(id) && name.startsWith(prefix)) names.set(id, name);
    }
    if (page === info.total_page) break;
  }
  complete(first.total_number === undefined || first.total_number === seen.size);
  requireMaterial(names.size > 0, 403);
  return names;
}

export async function readRegistry(body, {policy, directory, getToken, signal, project = false, fetchImpl = fetch}) {
  const keys = project ? ['organizationId', 'prefix', 'advertiserIds'] : ['organizationId', 'prefix'];
  requireMaterial(fields(body, keys) && validId(body.organizationId) && validName(body.prefix) &&
    !/\p{Cc}/u.test(body.prefix) && body.prefix.isWellFormed(), 400);
  if (project) {
    const ids = body.advertiserIds;
    requireMaterial(Array.isArray(ids) && ids.length <= 20_000 && ids.every(validId) && new Set(ids).size === ids.length, 400);
  }
  const read = identifiers(project ? body.advertiserIds : policy.readAccountIds);
  requireMaterial(read.size > 0, 403);
  const initial = await snapshot(directory);
  const allowed = read.intersection(new Set(initial.accountIds));
  requireMaterial(allowed.size > 0 && (!project || allowed.size === read.size), 403);
  const timeout = AbortSignal.timeout(180_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const token = await getToken();
  requireMaterial(typeof token === 'string' && /^[!-~]+$/u.test(token), 503);
  const request = platform(token, deadline, fetchImpl);
  async function revalidate() {
    requireMaterial(token === await getToken() && initial.health.sha256 === (await snapshot(directory)).health.sha256, 503);
    complete(!deadline.aborted);
  }
  async function get(route, params) {
    await revalidate();
    return request(route, params);
  }

  const grantsBefore = await authorized(get, body.organizationId);
  const names = await readRoster(get, body, allowed);
  const ids = [...names.keys()].sort();
  const accounts = [];
  for (let offset = 0; offset < ids.length; offset += 100) {
    // Only scoped IDs reach advertiser/info. A changed grant or directory invalidates the entire scan.
    const batch = ids.slice(offset, offset + 100);
    const rows = await get(details, {
      advertiser_ids: JSON.stringify(batch.map(id => JSON.rawJSON(id))),
      fields: JSON.stringify(['id', 'name', 'note', 'status']),
    });
    complete(Array.isArray(rows) && rows.length === batch.length);
    const pending = new Set(batch);
    for (const row of rows) {
      const id = row?.id;
      complete(pending.delete(id) && (row.advertiser_id === undefined || row.advertiser_id === id) &&
        (row.account_id === undefined || row.account_id === id) &&
        row.name === names.get(id) && typeof row.note === 'string' &&
        (row.status === undefined || typeof row.status === 'string'));
      accounts.push({id, name: row.name, note: row.note, status: row.status ?? ''});
    }
  }
  complete(Buffer.byteLength(JSON.stringify({accounts})) <= 4 * 1024 * 1024);
  requireMaterial(grantsBefore === await authorized(get, body.organizationId), 503);
  await revalidate();
  return {accounts};
}
