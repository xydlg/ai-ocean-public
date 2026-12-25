import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {join} from 'node:path';
import {checkOceanReadQuotas, hasFields, isCollectionAccountList, parseServerJson} from './server-config.mjs';

const DEFAULT_PATH = '/run/oe-scope-orgalpha/accounts.json';
const MAX_AGE_MS = 90_000;
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const BUSINESS_DAY_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 366;
const ACCOUNT_ID = /^[1-9][0-9]{0,19}$/;
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const TENANTS = ['orgalpha', 'orgbravo'];

export function validateCollection(policy) {
  if (!hasFields(policy, ['collectionAccountIds'], ['oceanReadQuotas']) ||
      !isCollectionAccountList(policy.collectionAccountIds) || !policy.collectionAccountIds.length ||
      !policy.collectionAccountIds.every(id => ACCOUNT_ID.test(id))) throw new Error('企业甲采集名单无效');
  checkOceanReadQuotas(policy.oceanReadQuotas);
  return policy;
}

export async function readCollection(directory) {
  return validateCollection(await readJson(join(directory, 'collection.json'), 512 * 1024));
}

function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayMilliseconds(value) {
  if (typeof value !== 'string' || !DAY.test(value) || value < '0001-01-01') return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && utcDay(ms) === value ? ms : null;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validIntervals(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) return false;
  let previousEnd;
  for (const interval of intervals) {
    if (!Array.isArray(interval) || interval.length !== 2) return false;
    const [from, until] = interval;
    if ((from !== null && dayMilliseconds(from) === null) || (until !== null && dayMilliseconds(until) === null)) return false;
    if (from !== null && until !== null && from >= until) return false;
    if (previousEnd !== undefined && (previousEnd === null || from === null || previousEnd > from)) return false;
    previousEnd = until;
  }
  return true;
}

async function readJson(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > limit) {
      throw new Error('Invalid account scope file');
    }
    // Open once so stat and read refer to the same inode during replacement.
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error('Account scope file changed during read');
    return parseServerJson(bytes.subarray(0, offset));
  } finally {
    await file.close();
  }
}

async function readSnapshot(path) {
  const snapshot = await readJson(path, MAX_SNAPSHOT_BYTES);
  if (!isRecord(snapshot) || snapshot.version !== 1 || !isRecord(snapshot.accounts) ||
      !Number.isSafeInteger(snapshot.generatedAtMs) || snapshot.generatedAtMs < 0) {
    throw new Error('Invalid account scope snapshot');
  }
  for (const tenant of TENANTS) {
    const accounts = snapshot.accounts[tenant];
    if (!isRecord(accounts) || Object.entries(accounts).some(([id, intervals]) =>
      !ACCOUNT_ID.test(id) || !validIntervals(intervals))) {
      throw new Error('Invalid account scope roster');
    }
  }
  return snapshot;
}

function includesDay(intervals, day) {
  return intervals?.some(([from, until]) => (from === null || from <= day) && (until === null || day < until)) ?? false;
}

export function createAccountScope({snapshotPath = DEFAULT_PATH, now = Date.now} = {}) {
  let pending = null;
  async function fresh() {
    pending ??= readSnapshot(snapshotPath).finally(() => { pending = null; });
    const {accounts, generatedAtMs} = await pending;
    const nowMs = now();
    const age = nowMs - generatedAtMs;
    if (!Number.isSafeInteger(nowMs) || age < 0 || age >= MAX_AGE_MS) throw new Error('Stale account inventory');
    return {accounts, today: Math.floor((nowMs + BUSINESS_DAY_OFFSET_MS) / DAY_MS) * DAY_MS};
  }

  async function checkDays(tenant, id, start, end) {
    if (!TENANTS.includes(tenant)) return false;
    const key = typeof id === 'bigint' || Number.isSafeInteger(id) ? String(id) : id;
    if (typeof key !== 'string' || !ACCOUNT_ID.test(key)) return false;

    try {
      const {accounts, today} = await fresh();
      const first = start ?? today;
      const last = end ?? first;
      const other = tenant === 'orgalpha' ? 'orgbravo' : 'orgalpha';
      const owned = accounts[tenant][key];
      const competing = accounts[other][key];
      // Orgalpha stops all new collection, including backfills, on its cutoff day.
      if (tenant === 'orgalpha' && !includesDay(owned, utcDay(today))) return false;
      // Retired Orgalpha accounts remain in its ownership inventory.
      if (tenant === 'orgbravo' && competing) return false;
      for (let ms = first; ms <= last; ms += DAY_MS) {
        const day = utcDay(ms);
        if (!includesDay(owned, day) || includesDay(competing, day)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  return {
    async inventory(tenant) {
      if (!TENANTS.includes(tenant)) throw new Error('Unknown tenant');
      const {accounts, today} = await fresh();
      const day = utcDay(today);
      return new Set(Object.keys(accounts[tenant]).filter(id => tenant === 'orgalpha'
        ? includesDay(accounts.orgalpha[id], day)
        : !Object.hasOwn(accounts.orgalpha, id)));
    },
    async allowAccount(tenant, id, day = null) {
      const ms = dayMilliseconds(day);
      if (day !== null && ms === null) return false;
      return checkDays(tenant, id, ms, ms);
    },
    async allowRange(tenant, id, startDate, endDate) {
      const start = dayMilliseconds(startDate);
      const end = dayMilliseconds(endDate);
      if (start === null || end === null || start > end || end - start >= MAX_RANGE_DAYS * DAY_MS) return false;
      return checkDays(tenant, id, start, end);
    },
  };
}

const scope = createAccountScope();
export const inventory = scope.inventory;

export async function allowAccount(tenant, id, day = null) {
  return scope.allowAccount(tenant, id, day);
}

export async function allowRange(tenant, id, startDate, endDate) {
  return scope.allowRange(tenant, id, startDate, endDate);
}
