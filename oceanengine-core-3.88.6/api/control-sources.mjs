import {join} from 'node:path';
import {parseBody, privateText} from './gateway.mjs';
import {validReportId} from './ai/api-daily.mjs';
import {workspacePath} from './directory/discovery.mjs';

export const sourceKey = ({accountType, accountId}) => accountType + ':' + accountId;

export function sourcePriority(tenant, value) {
  if (!['orgbravo', 'orgalpha'].includes(tenant) || value?.tenant !== tenant ||
      Object.keys(value).length !== 2 || !Array.isArray(value.sources) || value.sources.length > 4096 ||
      !value.sources.every(row => workspacePath(row?.accountType) && validReportId(row.accountId) &&
        Object.keys(row).length === 2)) return [];
  const keys = value.sources.map(sourceKey);
  return new Set(keys).size === keys.length ? keys : [];
}

export async function loadSourcePriority(tenant, directory) {
  if (!directory) return [];
  try {
    return sourcePriority(tenant, parseBody(await privateText(join(directory, 'control-sources.json'), true, 512 * 1024)));
  } catch {
    return [];
  }
}
