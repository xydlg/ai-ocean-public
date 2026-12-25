import {checkGrantList, DirectoryError, discoverAuthorized, expandSource, grantsPath, recheckAuthorization,
  workspacePath} from './directory/discovery.mjs';
import {classifyAdvertisers} from './ai/company-classification.mjs';
import {validReportId} from './ai/api-daily.mjs';
import {sourceKey} from './control-sources.mjs';

const sources = new WeakMap();
const grantKey = row => sourceKey({accountId: row.account_id, accountType: row.account_type});

function complete(ok) {
  if (!ok) throw Object.assign(new Error('本次项目所选户未能完整核实'), {status: 503, kind: 'unavailable'});
}

async function liveGrants(client, prior) {
  const grants = checkGrantList(await client.get(grantsPath, {}), true);
  if (prior) complete(prior.keys === grants.keys && prior.incomplete === grants.incomplete);
  return grants;
}

export function orderedSources(grants, priorities) {
  const rank = new Map(priorities.map((key, index) => [key, index]));
  const groups = new Map();
  for (const grant of grants) {
    const path = workspacePath(grant.account_type);
    const key = (path ?? grant.account_type) + ':' + grant.account_id;
    const group = groups.get(key) ?? {rank: Infinity, grants: []};
    group.rank = Math.min(group.rank, path ? rank.get(grantKey(grant)) ?? Infinity : -1);
    group.grants.push(grant);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.rank - b.rank);
}

async function cover(client, selected, grants, priorities) {
  const found = new Map();
  for (const group of orderedSources(grants, priorities)) {
    if (found.size === selected.size) break;
    let rows;
    try { rows = await expandSource(client, group.grants[0]); }
    catch (error) {
      if (!(error instanceof DirectoryError) || !['incomplete', 'revoked'].includes(error.status)) throw error;
      continue;
    }
    const roles = group.grants.map(grant => ({accountId: grant.account_id, accountType: grant.account_type}));
    for (const {advertiserId, name} of rows) {
      if (!selected.has(advertiserId)) continue;
      const account = found.get(advertiserId) ?? {advertiserId, name, authorizations: []};
      account.authorizations.push(...roles);
      found.set(advertiserId, account);
    }
  }
  complete(found.size === selected.size);
  return [...found.values()];
}

async function selectedSources(client, tenant, selected, priorities) {
  if (!priorities?.length) {
    const {advertisers, authorizations} = await discoverAuthorized(client, tenant, {targets: true});
    return {chosen: advertisers.filter(row => selected.has(row.advertiserId)), authorizations};
  }
  const grants = await liveGrants(client);
  const chosen = await cover(client, selected, grants.selected, priorities);
  await liveGrants(client, grants);
  return {chosen, grants: {keys: grants.keys, incomplete: grants.incomplete}};
}

export async function verifySelectedAccounts(client, tenant, collectionAccountIds, priorities) {
  complete(['orgbravo', 'orgalpha'].includes(tenant) && Array.isArray(collectionAccountIds) &&
    collectionAccountIds.length > 0 && collectionAccountIds.length <= 4096 &&
    collectionAccountIds.every(validReportId));
  const selected = new Set(collectionAccountIds);
  complete(selected.size === collectionAccountIds.length);
  const {chosen, grants, authorizations} = await selectedSources(client, tenant, selected, priorities);
  complete(chosen.length === selected.size && new Set(chosen.map(row => row.advertiserId)).size === selected.size);
  const classified = await classifyAdvertisers(client, {advertisers: chosen, authorizations}, {includeName: true});
  const verified = classified.directory.advertisers;
  complete(Object.values(classified.issues).every(count => count === 0) && verified.length === selected.size);
  if (verified.some(row => row.company !== tenant)) {
    throw Object.assign(new Error('开户主体与指定企业不一致'), {status: 403, kind: 'authorization'});
  }
  if (grants) await liveGrants(client, grants);
  else await recheckAuthorization(client, tenant, authorizations);
  const names = new Map(chosen.map(row => [row.advertiserId, row.name]));
  const accounts = new Map(verified.map(row => [row.advertiserId, row]));
  const result = collectionAccountIds.map(accountId => {
    const text = accounts.get(accountId).name ?? names.get(accountId);
    const name = typeof text === 'string' && text.length <= 1024 && !/\p{C}/u.test(text) ? text.trim() || null : null;
    return {accountId, name};
  });
  sources.set(result, {tenant, accounts, authorizations, grants});
  return result;
}

export async function recheckSelectedAccount(client, tenant, accounts, accountId) {
  const source = sources.get(accounts);
  const account = source?.accounts.get(accountId);
  complete(source?.tenant === tenant && account && account.authorizations?.length > 0);
  const current = await liveGrants(client, source.grants);
  const keys = new Set(account.authorizations.map(sourceKey));
  const original = current.selected.filter(row => keys.has(grantKey(row)));
  const chosen = await cover(client, new Set([accountId]), original, [...keys]);
  const {directory, issues} = await classifyAdvertisers(client, {advertisers: chosen});
  complete(Object.values(issues).every(count => count === 0) && directory.advertisers.length === 1 &&
    directory.advertisers[0].advertiserId === accountId && directory.advertisers[0].company === tenant);
  await liveGrants(client, current);
  if (!source.grants) await recheckAuthorization(client, tenant, source.authorizations);
}
