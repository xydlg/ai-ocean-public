import {readVerified} from '../directory/snapshot.mjs';
import {validReportId} from '../ai/api-daily.mjs';

export const directoryRoot = '/var/lib/oe-directory-orgalpha';

export function requireMaterial(condition, status) {
  if (!condition) throw Object.assign(new Error('素材库请求未通过校验'), {status});
}

export function fields(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function identifier(value, status) {
  const text = Number.isSafeInteger(value) ? String(value) : value;
  requireMaterial(validReportId(text), status);
  return text;
}

export function accountId(value) {
  return identifier(value, 400);
}

export function identifiers(values) {
  requireMaterial(Array.isArray(values) && values.length <= 20_000, 503);
  const ids = new Set(values.map(value => identifier(value, 503)));
  requireMaterial(ids.size === values.length, 503);
  return ids;
}

function directoryAccess(root, read) {
  async function directory() {
    try {
      return new Set((await readVerified(root, 'orgalpha')).accountIds);
    } catch {
      throw Object.assign(new Error('账户目录不可用'), {status: 503});
    }
  }

  async function authorizeTarget(id) {
    const account = identifier(id, 403);
    requireMaterial((await directory()).has(account), 403);
    return true;
  }

  return {
    authorizeTarget,
    async authorizeRead(id) {
      if (read) requireMaterial(read.has(identifier(id, 403)), 403);
      return authorizeTarget(id);
    },
    async authorize(id, jobId) {
      identifier(jobId, 403);
      return authorizeTarget(id);
    },
    async access(body) {
      requireMaterial(fields(body, ['advertiserIds']), 400);
      const ids = body.advertiserIds;
      requireMaterial(Array.isArray(ids) && ids.length > 0 && ids.length <= 100 &&
        ids.every(validReportId) && new Set(ids).size === ids.length, 400);
      const accounts = await directory();
      return {accountIds: ids.filter(id => accounts.has(id))};
    },
    async status() {
      const accounts = await directory().catch(() => null);
      return {directoryReady: accounts !== null, readEnabled: Boolean(accounts?.size) && (!read || !read.isDisjointFrom(accounts)),
        uploadEnabled: Boolean(accounts?.size)};
    },
  };
}

export function materialAccess(policy, root) {
  const legacy = ['uploadAccountIds', 'enabledJobIds'].filter(key => Object.hasOwn(policy ?? {}, key));
  requireMaterial(fields(policy, ['readAccountIds', ...legacy]), 503);
  return directoryAccess(root, identifiers(policy.readAccountIds));
}

export function projectAccess(root) {
  return directoryAccess(root, null);
}
