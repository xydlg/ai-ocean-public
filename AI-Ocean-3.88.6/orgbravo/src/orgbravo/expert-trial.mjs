import {createHash} from 'node:crypto';

const validKey = value => typeof value === 'string' && value.length > 0 && value.trim() === value;

export function expertArm(input) {
  const {company, experimentId, accountIds, clusters} = input ?? {};
  if (!['orgbravo', 'orgalpha'].includes(company) || !validKey(experimentId) ||
      !Array.isArray(accountIds) || !accountIds.length || !clusters || typeof clusters !== 'object') return null;
  const prototype = Object.getPrototypeOf(clusters);
  if (prototype !== null && prototype !== Object.prototype) return null;

  let cluster;
  for (const id of accountIds) {
    if (!validKey(id)) return null;
    const value = Object.getOwnPropertyDescriptor(clusters, id)?.value;
    if (!validKey(value) || cluster !== undefined && cluster !== value) return null;
    cluster = value;
  }

  const key = JSON.stringify([company, experimentId, cluster]);
  return createHash('sha256').update(key).digest()[0] < 128 ? 'control' : 'assisted';
}
