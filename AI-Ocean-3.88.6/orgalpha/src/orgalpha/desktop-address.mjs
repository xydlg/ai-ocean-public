import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {matchesProjectList, projectListPath, validProjectQuery} from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';
import {isAccountId} from './client-validation.mjs';

export function projectListAddress(accountId, day) {
  if (arguments.length !== 2 || !isAccountId(accountId) || day !== beijingDay(Date.now())) {
    throw new TypeError('请核对完整户号和北京时间统计日。');
  }
  const url = new URL(projectListPath, 'https://ad.oceanengine.com');
  url.searchParams.set('aadvid', accountId);
  url.searchParams.set('filter', '{}');
  const date = encodeURIComponent(JSON.stringify(day));
  url.searchParams.set('st', date);
  url.searchParams.set('et', date);
  if (!matchesProjectList(url.href, accountId, true, day)) throw new Error('智擎项目列表地址未核实。');
  return url.href;
}

export function matchesDatedProjectList(address, accountId, day) {
  if (!isAccountId(accountId) || day !== beijingDay(Date.now()) ||
      !matchesProjectList(address, accountId, true, day)) return false;
  const required = new URL(projectListAddress(accountId, day));
  const url = new URL(address);
  const uuid = url.searchParams.get('uuid');
  if (uuid !== null) required.searchParams.set('uuid', uuid);
  return url.href === address && !address.includes('#') && url.pathname === required.pathname &&
    url.search.slice(1).split('&').sort().join('&') ===
    required.search.slice(1).split('&').sort().join('&');
}

export function matchesWorkspacePage(address, {accountId, day, edition, id, projectId, inspection}) {
  const url = typeof address === 'string' && URL.parse(address);
  if (!url || url.href !== address || address.includes('#') || url.origin !== 'https://ad.oceanengine.com' ||
      url.username || url.password || !isAccountId(accountId) || url.searchParams.getAll('aadvid').length !== 1 ||
      url.searchParams.get('aadvid') !== accountId || !url.searchParams.has('st') || !url.searchParams.has('et') ||
      !validProjectQuery(url, true, day)) return false;
  if (url.pathname === projectListPath) return true;
  if (inspection !== true || edition !== 'task' || !isAccountId(projectId) || !isAccountId(id) || id === projectId) return false;
  const route = /^\/ad\/web\/std\/manage\/std-drawer\/[\w-]+\/(\d+)(?:\/[\w-]+)*\/?$/u.exec(url.pathname);
  return route?.[1] === projectId;
}
