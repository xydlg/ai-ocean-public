import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {matchesProjectList, projectListPath} from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';
import {isAccountId} from './server-config.mjs';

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
