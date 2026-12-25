import {expandAdvertisers} from '../ai/api-accounts.mjs';
import {validReportId} from '../ai/api-daily.mjs';

export const grantsPath = 'oauth2/advertiser/get/';
export const customerPath = 'v3.0/customer_center/account/list/';
export const enterprisePath = 'v3.0/ebp/advertiser_all/list/';
const workspaces = new Map([
  ['CUSTOMER_ADMIN', customerPath], ['CUSTOMER_OPERATOR', customerPath],
  ['PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', enterprisePath], ['PLATFORM_ROLE_ENTERPRISE_BP_OPERATOR', enterprisePath],
]);
const otherProducts = new Set(['DOUYIN', 'PLATFORM_ROLE_AWEME', 'PLATFORM_ROLE_LIFE',
  'PLATFORM_ROLE_SHOP_ACCOUNT', 'PLATFORM_ROLE_STAR', 'PLATFORM_ROLE_STAR_AGENT', 'PLATFORM_ROLE_STAR_ISV',
  'PLATFORM_ROLE_STAR_MCN', 'PLATFORM_ROLE_YUNTU_BRAND_ISV_ADMIN', 'PLATFORM_ROLE_QIANCHUAN_AGENT',
  'PLATFORM_ROLE_LOCAL_AGENT', 'PLATFORM_ROLE_AD_EXCHANGE_RTB_ADMIN', 'PLATFORM_ROLE_AD_EXCHANGE_RTB_OPERATOR']);
const evidence = new WeakMap();

export class DirectoryError extends Error {
  constructor(status, reason) {
    super(status);
    this.status = status;
    this.reason = reason;
  }
}

export function isAdvertisingRole(role) {
  return role === 'ADVERTISER' || workspaces.has(role);
}

export function workspacePath(role) {
  return workspaces.get(role);
}

export function grantKeys(list) {
  return list.map(row => [row.account_type, row.account_id].join(':')).sort().join(',');
}

function complete(condition, reason) {
  if (!condition) throw new DirectoryError('incomplete', reason);
}

export function checkGrantList(data, targets) {
  complete(typeof targets === 'boolean', 'scope');
  const page = data?.page_info;
  complete(Array.isArray(data?.list) && (data.has_more == null || data.has_more === false) &&
    (data.cursor == null || data.cursor === '') && (data.total_number == null || data.total_number === data.list.length) &&
    (page == null || page.page === 1 && page.total_page === 1 && page.total_number === data.list.length), 'grant_page');
  const seen = new Set(), sources = new Map();
  let incomplete = false;
  for (const row of data.list) {
    const role = row?.account_type, id = row?.account_id;
    if (otherProducts.has(role)) continue;
    if (!isAdvertisingRole(role) || !validReportId(id)) {
      if (!targets) throw new DirectoryError('incomplete', isAdvertisingRole(role) ? 'invalid_source' : 'unknown_role');
      incomplete = true;
      continue;
    }
    const key = role + ':' + id;
    if (row.is_valid !== true || seen.has(key)) {
      if (!targets) {
        if (row.is_valid === false) throw new DirectoryError('revoked', 'invalid_source');
        throw new DirectoryError('incomplete', seen.has(key) ? 'duplicate_source' : 'invalid_source');
      }
      incomplete = true;
      sources.delete(key);
    } else {
      sources.set(key, row);
    }
    seen.add(key);
  }
  if (!sources.size && !incomplete) throw new DirectoryError('revoked', 'empty_authorization');
  const selected = [...sources.values()];
  return {selected, keys: grantKeys(selected), incomplete};
}

export function checkPage(data, cursorBased) {
  const info = data?.page_info;
  const more = cursorBased ? Boolean(data?.cursor) : info?.page < info?.total_page;
  complete(data?.has_more == null || data.has_more === more, 'page_flag');
  if (cursorBased) {
    complete(data?.cursor == null || data.cursor === '' ||
      typeof data.cursor === 'string' && data.cursor.trim() && data.accounts?.length, 'cursor');
  } else {
    complete(info && (data?.cursor == null || data.cursor === ''), 'page_number');
  }
  const accounts = !cursorBased && data?.accounts == null && info?.total_number === 0 && info?.total_page === 0
    ? [] : data?.accounts;
  complete(Array.isArray(accounts), 'missing_page');
  for (const row of accounts) {
    if (row?.is_valid === false) throw new DirectoryError('revoked', 'invalid_account');
    complete(validReportId(row?.account_id) && (row.is_valid == null || row.is_valid === true), 'invalid_account');
  }
  return data;
}

function checkTotals(state, data) {
  const info = data.page_info;
  const total = info?.total_number ?? data.total_number;
  state.page++;
  state.count += data.accounts?.length ?? 0;
  if (total == null && info == null && state.total == null) return;
  complete(Number.isSafeInteger(total) && total >= 0 && (data.total_number == null || data.total_number === total) &&
    (state.page === 1 || state.total === total), 'page_total');
  state.total = total;
  if (info != null) {
    complete(info.page === state.page && Number.isSafeInteger(info.page_size) && info.page_size > 0 &&
      info.total_page === Math.ceil(total / info.page_size) && (state.page === 1 || state.size === info.page_size),
    'page_total');
    state.size = info.page_size;
  }
}

async function expandSource(client, grant) {
  const path = workspaces.get(grant.account_type);
  const id = grant.account_id;
  const state = {page: 0, count: 0};
  let upstream;
  async function get(route, params) {
    complete(route === path, 'unexpected_source');
    let result;
    try { result = await client.get(route, params); }
    catch (error) { upstream = error; throw error; }
    const data = checkPage(result, path === enterprisePath);
    const field = path === enterprisePath ? 'enterprise_organization_id' : 'account_id';
    complete(data[field] == null || data[field] === id, 'workspace_mismatch');
    if (path === enterprisePath) {
      complete(data.accounts.every(row => row[field] == null || row[field] === id), 'workspace_mismatch');
    }
    checkTotals(state, data);
    return data;
  }
  try {
    const result = await expandAdvertisers({get}, [grant]);
    complete(state.total == null || state.total === state.count, 'page_total');
    return result.advertisers;
  } catch (error) {
    if (error === upstream || error instanceof DirectoryError) throw error;
    throw new DirectoryError('incomplete', 'workspace_page');
  }
}

export async function recheckAuthorization(client, tenant, authorizations) {
  const first = evidence.get(authorizations);
  if (!first || first.tenant !== tenant) throw new DirectoryError('grant_changed');
  const current = checkGrantList(await client.get(grantsPath, {}), first.targets);
  if (first.keys !== current.keys || first.incomplete !== current.incomplete) throw new DirectoryError('grant_changed');
}

export async function discoverAuthorized(client, tenant, {targets = false} = {}) {
  complete((tenant === 'orgalpha' || tenant === 'orgbravo') && typeof targets === 'boolean', 'tenant');
  const {selected, keys, incomplete} = checkGrantList(await client.get(grantsPath, {}), targets);
  const groups = new Map();
  for (const row of selected) {
    const key = [workspaces.get(row.account_type) ?? row.account_type, row.account_id].join(':');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const accounts = new Map(), authorizations = [];
  let partial = incomplete;
  for (const group of groups.values()) {
    let expanded;
    try { expanded = await expandSource(client, group[0]); }
    catch (error) {
      if (!targets || !(error instanceof DirectoryError) || !['incomplete', 'revoked'].includes(error.status)) throw error;
      partial = true;
      continue;
    }
    const sources = group.map(grant => ({accountId: grant.account_id, accountType: grant.account_type}));
    const status = group[0].account_type === 'ADVERTISER' ? 'direct' : 'expanded';
    for (const source of sources) {
      authorizations.push({...source, isValid: true, status, advertiserCount: expanded.length});
    }
    for (const {advertiserId, name} of expanded) {
      const row = accounts.get(advertiserId) ?? {advertiserId, name: null, authorizations: []};
      row.name ??= name;
      row.authorizations.push(...sources);
      accounts.set(advertiserId, row);
    }
  }
  evidence.set(authorizations, {tenant, targets, keys, incomplete});
  await recheckAuthorization(client, tenant, authorizations);
  return {advertisers: [...accounts.values()], authorizations, incomplete: partial};
}

export {expandSource};
