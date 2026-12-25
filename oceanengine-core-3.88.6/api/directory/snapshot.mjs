import {createHash, randomUUID} from 'node:crypto';
import {lstat, open, rename, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {validReportId} from '../ai/api-daily.mjs';
import {advertiserInfoPath} from '../ai/company-classification.mjs';
import {tenants} from '../applications.mjs';
import {privateText} from '../gateway.mjs';
import {isAdvertisingRole} from './discovery.mjs';

export const maxAgeMs = 45 * 60_000;
const maxBytes = 4 * 1024 * 1024;
const validVersion = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const failures = new Set(['revoked', 'denied', 'incomplete', 'empty', 'grant_unavailable', 'grant_changed',
  'throttled', 'unavailable']);

function requireValid(ok) {
  if (!ok) throw new Error('账户目录不可用');
}

async function checkDirectory(root, tenant) {
  const info = await lstat(root);
  requireValid(tenants.includes(tenant) && info.isDirectory() && (info.mode & 0o7777) === 0o700 &&
    [0, process.getuid()].includes(info.uid));
}

function encode(tenant, accountIds, generatedAtMs) {
  requireValid(Array.isArray(accountIds) && accountIds.length && accountIds.every(validReportId) &&
    new Set(accountIds).size === accountIds.length && Number.isSafeInteger(generatedAtMs) && generatedAtMs > 0 &&
    Number.isSafeInteger(generatedAtMs + maxAgeMs));
  const accounts = JSON.stringify({version: 1, tenant, generatedAtMs, accountIds: accountIds.toSorted()}) + '\n';
  requireValid(Buffer.byteLength(accounts) <= maxBytes);
  const sha256 = createHash('sha256').update(accounts).digest('hex');
  const health = {version: 1, tenant, status: 'complete', generatedAtMs, expiresAtMs: generatedAtMs + maxAgeMs,
    accountCount: accountIds.length, sha256};
  return {accounts, health};
}

function directoryEntry({advertiserId, company, name, authorizations}, tenant) {
  requireValid(validReportId(advertiserId) && (company === undefined || company === tenant) &&
    typeof name === 'string' && name.trim() && name.length <= 1024 && !/[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/u.test(name) &&
    Array.isArray(authorizations) && authorizations.length > 0);
  const sources = new Map();
  for (const {accountId, accountType} of authorizations) {
    requireValid(validReportId(accountId) && isAdvertisingRole(accountType) &&
      (accountType !== 'ADVERTISER' || accountId === advertiserId));
    const key = accountType + ':' + accountId;
    requireValid(!sources.has(key));
    sources.set(key, {accountId, accountType});
  }
  return {advertiserId, name, authorizations: [...sources.keys()].sort().map(key => sources.get(key))};
}

function encodeDirectory(health, grantVersion, advertisers) {
  requireValid(validVersion(grantVersion) && Array.isArray(advertisers) && advertisers.length === health.accountCount);
  const entries = advertisers.map(row => directoryEntry(row, health.tenant)).sort((a, b) =>
    a.advertiserId < b.advertiserId ? -1 : a.advertiserId > b.advertiserId ? 1 : 0);
  const directory = {version: 2, tenant: health.tenant, generatedAtMs: health.generatedAtMs,
    accountsSha256: health.sha256, nameSource: advertiserInfoPath, advertisers: entries};
  const version = createHash('sha256').update(JSON.stringify([grantVersion, directory])).digest('hex');
  const text = JSON.stringify({...directory, sha256: version}) + '\n';
  requireValid(Buffer.byteLength(text) <= maxBytes);
  return {entries, version, text};
}

async function replace(root, name, text) {
  const path = join(root, '.' + randomUUID());
  const file = await open(path, 'wx', 0o600);
  try {
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(path, join(root, name));
    const dir = await open(root, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  } finally {
    await rm(path, {force: true});
  }
}

async function commit(root, {accounts, health}, directory) {
  await replace(root, 'accounts.json', accounts);
  if (directory) await replace(root, 'directory.json', directory.text);
  await replace(root, 'health.json', JSON.stringify(health) + '\n');
  return health;
}

export async function publish(root, tenant, accountIds) {
  await checkDirectory(root, tenant);
  return commit(root, encode(tenant, accountIds, Date.now()), null);
}

export async function publishDirectory(root, tenant, {generatedAtMs, grantVersion, advertisers}) {
  await checkDirectory(root, tenant);
  const legacy = encode(tenant, advertisers.map(row => row.advertiserId), generatedAtMs);
  const directory = encodeDirectory(legacy.health, grantVersion, advertisers);
  const now = Date.now();
  requireValid(generatedAtMs <= now && now < legacy.health.expiresAtMs);
  return commit(root, legacy, directory);
}

export async function recordFailure(root, tenant, status) {
  requireValid(failures.has(status));
  await checkDirectory(root, tenant);
  const health = {version: 1, tenant, status, checkedAtMs: Date.now()};
  await replace(root, 'health.json', JSON.stringify(health) + '\n');
}

export async function readVerified(root, tenant, now = Date.now) {
  await checkDirectory(root, tenant);
  const healthPath = join(root, 'health.json');
  const healthText = await privateText(healthPath);
  const text = await privateText(join(root, 'accounts.json'), false, maxBytes);
  const {accountIds, generatedAtMs} = JSON.parse(text);
  const {accounts, health} = encode(tenant, accountIds, generatedAtMs);
  requireValid(text === accounts && healthText === JSON.stringify(health) + '\n' &&
    await privateText(healthPath) === healthText);
  const at = now();
  requireValid(Number.isSafeInteger(at) && generatedAtMs <= at && at < health.expiresAtMs);
  return {accountIds, health};
}

export async function readDirectoryPage(root, tenant, {page, pageSize, version}, grantVersion) {
  requireValid(Number.isSafeInteger(page) && page >= 1 && Number.isSafeInteger(pageSize) && pageSize >= 1 &&
    pageSize <= 100 && (version === undefined && page === 1 || validVersion(version)) && validVersion(grantVersion));
  await checkDirectory(root, tenant);
  const text = await privateText(join(root, 'directory.json'), false, maxBytes);
  const {accountIds, health} = await readVerified(root, tenant);
  const directory = encodeDirectory(health, grantVersion, JSON.parse(text).advertisers);
  requireValid(directory.text === text && directory.entries.every((row, i) => row.advertiserId === accountIds[i]));
  if (version !== undefined && version !== directory.version) {
    throw Object.assign(new Error('账户目录版本已变化'), {status: 409});
  }
  requireValid(page <= Math.ceil(accountIds.length / pageSize));
  const start = (page - 1) * pageSize;
  const accounts = directory.entries.slice(start, start + pageSize).map(({advertiserId, name}) => ({advertiserId, name}));
  const {generatedAtMs, expiresAtMs} = health;
  requireValid(await privateText(join(root, 'health.json')) === JSON.stringify(health) + '\n');
  const now = Date.now();
  requireValid(generatedAtMs <= now && now < expiresAtMs);
  return {tenant, version: directory.version, generatedAtMs, expiresAtMs, total: accountIds.length, page, pageSize, accounts};
}
