import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {deserialize, serialize} from 'node:v8';

export const detailIssues = Object.freeze([
  'standardList', 'standardReport', 'standardOwner', 'marketingList', 'marketingParents', 'marketingReport',
  'marketingOwner', 'tasksList', 'tasksTools', 'tasksReport', 'tasksOwner', 'materialsStandard', 'materialsMarketing',
  'materialsLimit', 'materialsChanged', 'materialsOrder', 'materialsDuplicate', 'materialsMetrics',
  'truncated', 'invalidTime', 'unknown',
]);

const maxAccounts = 512, maxBytes = 32 * 1024 * 1024, maxParts = 4096;
const materials = ['materials/standard', 'materials/marketing'];
const inventories = ['standard', 'marketing', 'parents'];
const required = [...inventories, ...materials];

function sameSetting(name, data, part, prior) {
  if (!prior || part.buffer.byteLength !== prior.buffer.byteLength) return false;
  if (part === prior || part.buffer.equals(prior.buffer)) return true;
  // 清单已按完整 ID 排重，换序不改变归属。仍须逐项核对所有字段和嵌套值。
  return inventories.includes(name) && data instanceof Map && isDeepStrictEqual(data, deserialize(prior.buffer));
}

export function createDetailCache() {
  const accounts = new Map();
  const advanced = new Set();
  let boundary = 0;
  let size = 0;

  function remove(id) {
    size -= accounts.get(id)?.bytes ?? 0;
    accounts.delete(id);
  }

  function open(accountId, day, live, authorized, policy, manual) {
    if (!live || policy === undefined) return null;
    const {scope, force, forceSettings = false, at} = policy ?? {};
    if (typeof scope !== 'string' || !scope || typeof force !== 'boolean' || typeof forceSettings !== 'boolean' ||
        !Number.isSafeInteger(at) || at < 0) {
      throw new TypeError('企业乙明细缓存缺少有效的范围、刷新标志或采集时间');
    }
    const key = createHash('sha256').update(JSON.stringify([day, scope, [...live].sort(),
      authorized?.map(row => row.awemeId).sort(), [...(manual ?? [])].sort()])).digest('hex');
    const previous = accounts.get(accountId);
    const reuse = !force && previous?.key === key && previous.at <= at ? previous.parts : null;
    remove(accountId);
    const current = {key, at, bytes: 0};
    accounts.set(accountId, current);
    if (accounts.size > maxAccounts) remove(accounts.keys().next().value);
    const parts = new Map();
    let bytes = 0, overflow = false, matched = 0;
    const retainable = !!(authorized && reuse && previous.reusable);
    let compatible = retainable && previous.complete;
    function sameSettings() {
      return compatible && !overflow && matched + materials.length === reuse.size;
    }
    return {
      at, forceSettings, measureReads: policy.measureReads === true,
      get(name, ttl) {
        if (policy.alignSettings === true && !materials.includes(name)) return;
        if (forceSettings && (!materials.includes(name) || policy.forceMaterials?.() || !sameSettings() ||
            !materials.every(key => at - reuse.get(key).at < ttl))) return;
        const part = reuse?.get(name);
        if (policy.alignSettings === true && materials.includes(name) && part?.at <= policy.materialsAfter) return;
        if (part && at - part.at < ttl) return {at: part.at, data: deserialize(part.buffer), cached: true};
      },
      claimStandardRefresh(ttl, now) {
        const prior = reuse?.get('standard');
        if (forceSettings || !prior || !live.size || !Number.isSafeInteger(ttl) || ttl <= 0 ||
            !Number.isSafeInteger(now) || now < at || now >= prior.at + ttl) return false;
        // 同时到期的清单外删除凭据需另行按 ID 核验，单独预读默认清单不能提前完成这次刷新。
        const deletion = reuse.get('deletedProjects');
        if (previous.reusable && deletion?.at === prior.at) return false;
        // 每十分钟开始后的约 154 秒内出现过集中限流。只用现有的在播轮次提前更新。
        const next = at - at % 600_000 + 600_000;
        const nextDay = (next + 8 * 3_600_000) % 86_400_000 === 0;
        if (nextDay || next - at > 75_000 || next - now < 6_000 || at - prior.at < 45_000 ||
            prior.at + ttl > next + 160_000 || next < boundary) return false;
        if (next > boundary) {
          boundary = next;
          advanced.clear();
        }
        if (advanced.size >= 12 || advanced.has(accountId)) return false;
        advanced.add(accountId);
        return true;
      },
      retainAfterReportLimit() {
        if (!retainable || forceSettings || policy.alignSettings || overflow || parts.size || current.parts ||
            accounts.get(accountId) !== current || size + previous.bytes > maxBytes) return;
        // 普通轮次还未替换任何清单。保留原时间，不把失败轮次作为托管复用依据。
        Object.assign(current, {parts: reuse, bytes: previous.bytes, reusable: true, complete: false});
        size += previous.bytes;
      },
      keep(name, result) {
        if (parts.has(name)) return;
        if (parts.size >= maxParts) { overflow = true; return; }
        const part = result.cached ? reuse.get(name) : {at, buffer: serialize(result.data)};
        const length = part.buffer.byteLength + Buffer.byteLength(name) + 64;
        if (bytes + length > maxBytes) { overflow = true; return; }
        if (compatible && !materials.includes(name)) {
          compatible = sameSetting(name, result.data, part, reuse.get(name));
          if (compatible) matched++;
        }
        parts.set(name, part);
        bytes += length;
      },
      commit(detail) {
        if (accounts.get(accountId) !== current || current.parts) return;
        // 普通轮次可独立更新各层。设置变动后，旧素材不能跟随新设置进入托管轮次。
        const reusable = !overflow && detail?.partial === false && !detail.truncated && detail.issues?.length === 0 &&
          required.every(name => parts.has(name));
        const complete = reusable &&
          (materials.every(name => parts.get(name) !== reuse?.get(name)) || sameSettings());
        Object.assign(current, {parts, bytes, reusable, complete});
        size += bytes;
        while (size > maxBytes) remove(accounts.keys().next().value);
      },
    };
  }

  return {open};
}
