import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {handle, label} from './ocean-data.mjs';
import {hasFields, isAccountId, isFingerprint, isRecord, maxCollectionAccounts, parseServerJson} from './server-config.mjs';

const pageSize = 50;
const maxAge = 45 * 60_000 + 1000;
const defaultDirectory = '/var/lib/ai-ocean-discovery-orgalpha';
const reject = status => Object.assign(new Error(), {status});
const timestamp = (time, upper) => Number.isSafeInteger(time) && time > 0 && time <= upper;
const fields = ['accountId', 'name', 'previousName', 'changedAt', 'verifiedAt', 'failed', 'awemes'];
const verificationFields = ['source', 'attemptedAt', 'succeededAt', 'failedAt'];
const discoveryLink = ['awemeId', 'name'];
const projectLink = [...discoveryLink, 'valid'];
const projects = new WeakMap();
let source;

function checkLinks({verifiedAt, awemes}, upper, keys) {
  if (!Array.isArray(awemes) || awemes.length > 1200 ||
      (verifiedAt === null ? awemes.length > 0 : !timestamp(verifiedAt, upper))) throw reject(503);
  const handles = new Set();
  for (const item of awemes) {
    if (!hasFields(item, keys, []) || !handle(item.awemeId) || handles.has(item.awemeId) ||
        item.name != null && (typeof item.name !== 'string' || item.name.length > 1024 || /\p{C}/u.test(item.name))) throw reject(503);
    handles.add(item.awemeId);
  }
}

function checkVerification({verification, verifiedAt, failed}, source, upper) {
  if (!hasFields(verification, verificationFields, []) || verification.source !== source) throw reject(503);
  const {attemptedAt, succeededAt, failedAt} = verification;
  if (![attemptedAt, succeededAt, failedAt].every(at => at === null || timestamp(at, upper)) ||
      (attemptedAt ?? 0) < Math.max(succeededAt ?? 0, failedAt ?? 0) ||
      verifiedAt !== succeededAt && (!failed || verifiedAt !== null) ||
      source === 'discovery' && failed !== (failedAt !== null && failedAt >= (succeededAt ?? 0))) throw reject(503);
}

function catalogIdentity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join('/');
}

const identity = stat => catalogIdentity(stat) + '/' + stat.ctimeNs;

async function readBytes(file, stat) {
  const bytes = Buffer.alloc(Number(stat.size));
  let offset = 0;
  while (offset < bytes.length) {
    const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, offset);
    if (!bytesRead) throw reject(503);
    offset += bytesRead;
  }
  if (identity(await file.stat({bigint: true})) !== identity(stat)) throw reject(503);
  return bytes;
}

async function parseFile(file, stat, metadata, extra) {
  const bytes = await readBytes(file, stat);
  const value = parseServerJson(bytes);
  const now = Date.now(), upper = now + 5000;
  if (!hasFields(value, ['tenant', 'generatedAt', 'expiresAt', 'accounts'], []) || value.tenant !== 'orgalpha' ||
      !timestamp(value.generatedAt, upper) || !timestamp(value.expiresAt, value.generatedAt + maxAge) ||
      value.expiresAt <= value.generatedAt || !Array.isArray(value.accounts) ||
      value.accounts.length > maxCollectionAccounts) throw reject(503);
  const digest = createHash('sha256').update(bytes).digest('hex');
  let records = {};
  if (metadata) {
    const details = parseServerJson(await readBytes(metadata, extra));
    if (!hasFields(details, ['tenant', 'identity', 'digest', 'accounts'], []) || details.tenant !== value.tenant ||
        typeof details.identity !== 'string' || !/^\d+\/\d+\/\d+\/\d+$/u.test(details.identity) ||
        !isFingerprint(details.digest) || !isRecord(details.accounts)) throw reject(503);
    if (details.identity === catalogIdentity(stat)) {
      if (details.digest !== digest) throw reject(503);
      records = details.accounts;
    }
  }
  const ids = new Set(), failures = new Map();
  for (const row of value.accounts) {
    if (!hasFields(row, fields, []) || !isAccountId(row.accountId) || ids.has(row.accountId) ||
        !label(row.name) || row.previousName !== null && !label(row.previousName) ||
        row.changedAt !== null && !timestamp(row.changedAt, value.generatedAt) || typeof row.failed !== 'boolean') throw reject(503);
    ids.add(row.accountId);
    checkLinks(row, upper, discoveryLink);
    const record = records[row.accountId];
    if (record !== undefined && hasFields(record, ['failedBefore'], [])) {
      if (!row.failed || !timestamp(record.failedBefore, now) || record.failedBefore < (row.verifiedAt ?? 0)) throw reject(503);
      row.failureBound = record.failedBefore;
    } else if (record !== undefined) {
      row.verification = record;
      checkVerification(row, 'discovery', now);
    } else if (row.failed) {
      // 旧版读取失败会清空关联，时间只能确定在发布前。保留关联的换版失败发生在目录生成时。
      const bound = Math.max(row.verifiedAt ?? Number(stat.mtimeMs), value.generatedAt);
      row.failureBound = Math.min(bound, now);
    }
    if (row.failed) failures.set(row.accountId, row.verification?.failedAt ?? row.failureBound);
  }
  if (Object.keys(records).some(id => !ids.has(id))) throw reject(503);
  return {...value, failures, digest};
}

const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

async function checkedStat(file, maxBytes) {
  const stat = await file.stat({bigint: true});
  if (!stat.isFile() || (stat.mode & 0o022n) || stat.nlink !== 1n || !stat.size || stat.size > maxBytes ||
      !timestamp(Number(stat.mtimeMs), Date.now() + 5000)) throw reject(503);
  return stat;
}

async function readCatalog(directory, withVerification) {
  const dir = await lstat(directory);
  if (!dir.isDirectory() || (dir.mode & 0o022) || await realpath(directory) !== directory) throw reject(503);
  const file = await open(join(directory, 'catalog.json'), flags);
  let metadata;
  try {
    const stat = await checkedStat(file, 32n * 1024n * 1024n);
    if (Date.now() - Number(stat.mtimeMs) > maxAge) throw reject(503);
    if (withVerification) {
      try { metadata = await open(join(directory, 'verification.json'), flags); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const extra = metadata && await checkedStat(metadata, 1024n * 1024n);
    if (extra && (extra.uid !== stat.uid || extra.gid !== stat.gid)) throw reject(503);
    const key = identity(stat) + '/' + (extra ? identity(extra) : '');
    if (source?.key !== key) source = {key, snapshot: parseFile(file, stat, metadata, extra)};
    return await source.snapshot;
  } finally {
    await Promise.all([file.close(), metadata?.close()]);
  }
}

export async function discoveryFailures(directory = defaultDirectory) {
  let file;
  try { file = await readCatalog(directory, true); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    // 附加记录不可用时，仍须遵守原目录中已知的失败。
    try { file = await readCatalog(directory, false); }
    catch { return; }
  }
  if (file.expiresAt > Date.now()) return file.failures;
}

function projectHistory({selection, scope, summary, center, authorize}, file, page) {
  const cached = projects.get(selection);
  if (page > 1 && cached?.file === file && performance.now() - cached.at < 5000 && cached.revision === selection.version() &&
      cached.scope.size === scope.size && scope.isSubsetOf(cached.scope)) return cached;
  const full = summary(scope);
  if (!full) throw reject(503);
  const {version: revision, accounts} = selection.dispatch({request: {action: 'catalog'}, summary: full, center, authorize,
    discovery: true});
  const history = new Map(accounts.map(row => [row.accountId, row]));
  if (history.size !== scope.size || accounts.length !== scope.size || accounts.some(row => !scope.has(row.accountId))) {
    throw reject(503);
  }
  const digest = createHash('sha256').update(file.digest).update(JSON.stringify([revision, [...scope].sort()]));
  const upper = Date.now() + 5000;
  for (const row of file.accounts) {
    const current = history.get(row.accountId);
    if (!current) continue;
    checkLinks(current, upper, projectLink);
    checkVerification(current, 'center', upper);
    digest.update(JSON.stringify(merge(row, current)));
  }
  const snapshot = {scope: new Set(scope), file, revision, version: digest.digest('hex'), at: performance.now(), history};
  projects.set(selection, snapshot);
  return snapshot;
}

function merge(row, current) {
  const {accountId, changedAt} = row;
  const name = label(row.name);
  const old = label(current?.name);
  const previousName = label(row.previousName) ?? (old !== name && old !== accountId ? old : null);
  const newer = current?.verifiedAt != null && current.verifiedAt >= (row.verifiedAt ?? 0);
  const {verifiedAt, awemes} = newer ? current : row;
  const success = Math.max(row.verification?.succeededAt ?? row.verifiedAt ?? 0, current?.verifiedAt ?? 0);
  const failure = Math.max(row.verification?.failedAt ?? row.failureBound ?? 0, current?.verification.failedAt ?? 0);
  const failed = failure > 0 && failure >= success || current?.failed === true && current.verification.failedAt === null;
  return {accountId, name, previousName, inProject: !!current, changedAt, verifiedAt, failed,
    awemes: awemes.map(({awemeId, name}) => ({awemeId, name: label(name) ?? awemeId}))};
}

export async function discover({request, directory = defaultDirectory, ...context}) {
  const {page, version} = request;
  if (!Number.isSafeInteger(page) || page < 1 || page > Math.ceil(maxCollectionAccounts / pageSize) ||
      !hasFields(request, ['action', 'page'], page === 1 ? [] : ['version']) || page > 1 && !isFingerprint(version)) {
    throw reject(400);
  }
  if (!context.authorize()) throw reject(403);
  let file;
  try { file = await readCatalog(directory, true); }
  catch { throw reject(503); }
  if (!context.authorize()) throw reject(403);
  const {tenant, generatedAt, expiresAt, accounts} = file;
  if (expiresAt <= Date.now()) throw reject(503);
  const project = projectHistory(context, file, page);
  if (page > 1 && version !== project.version) throw reject(409);
  const start = (page - 1) * pageSize, total = accounts.length;
  if (page > 1 && start >= total) throw reject(400);
  const data = {tenant, version: project.version, page, total, generatedAt, expiresAt, accounts: []};
  let bytes = Buffer.byteLength(JSON.stringify({ok: true, data}));
  for (const row of accounts.slice(start, start + pageSize)) {
    const account = merge(row, project.history.get(row.accountId));
    bytes += Buffer.byteLength(JSON.stringify(account)) + Number(data.accounts.length > 0);
    if (bytes > 16 * 1024 * 1024) throw reject(503);
    data.accounts.push(account);
  }
  if (expiresAt <= Date.now()) throw reject(503);
  if (!context.authorize()) throw reject(403);
  return data;
}
