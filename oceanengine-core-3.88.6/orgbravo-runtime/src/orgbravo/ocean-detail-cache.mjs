import {createHash} from 'node:crypto';
import {deserialize, serialize} from 'node:v8';

export const detailIssues = Object.freeze([
  'standardList', 'standardReport', 'standardOwner', 'marketingList', 'marketingParents', 'marketingReport',
  'marketingOwner', 'tasksList', 'tasksTools', 'tasksReport', 'tasksOwner', 'materialsStandard', 'materialsMarketing',
  'materialsLimit', 'materialsChanged', 'materialsOrder', 'materialsDuplicate', 'materialsMetrics',
  'truncated', 'invalidTime', 'unknown',
]);

const maxAccounts = 512, maxBytes = 32 * 1024 * 1024, maxParts = 4096;

export function createDetailCache() {
  const accounts = new Map();
  let size = 0;

  function remove(id) {
    size -= accounts.get(id)?.bytes ?? 0;
    accounts.delete(id);
  }

  function open(accountId, day, live, authorized, policy) {
    if (!live || policy === undefined) return null;
    const {scope, force, at} = policy ?? {};
    if (typeof scope !== 'string' || !scope || typeof force !== 'boolean' || !Number.isSafeInteger(at) || at < 0) {
      throw new TypeError('企业乙明细缓存缺少有效的范围、刷新标志或采集时间');
    }
    const key = createHash('sha256').update(JSON.stringify([day, scope, [...live].sort(),
      authorized?.map(row => row.awemeId).sort()])).digest('hex');
    const previous = accounts.get(accountId);
    const reuse = !force && previous?.key === key && previous.at <= at ? previous.parts : null;
    remove(accountId);
    const current = {key, at, bytes: 0};
    accounts.set(accountId, current);
    if (accounts.size > maxAccounts) remove(accounts.keys().next().value);
    const parts = new Map();
    let bytes = 0;
    return {
      at,
      get(name, ttl) {
        const part = reuse?.get(name);
        if (part && at - part.at < ttl) return {at: part.at, data: deserialize(part.buffer), cached: true};
      },
      keep(name, result) {
        if (parts.size >= maxParts || parts.has(name)) return;
        const part = result.cached ? reuse.get(name) : {at, buffer: serialize(result.data)};
        const length = part.buffer.byteLength + Buffer.byteLength(name) + 64;
        if (bytes + length > maxBytes) return;
        parts.set(name, part);
        bytes += length;
      },
      commit() {
        if (accounts.get(accountId) !== current) return;
        Object.assign(current, {parts, bytes});
        size += bytes;
        while (size > maxBytes) remove(accounts.keys().next().value);
      },
    };
  }

  return {open};
}
