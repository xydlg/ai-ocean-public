/** 智擎版通投的项目列表及「视频&直播间画面」素材抽屉。 */
export function matchesAccount(url, accountId) {
  if (typeof url !== 'string' || typeof accountId !== 'string' || !/^\d+$/u.test(accountId)) return false;
  let current;
  try {
    current = new URL(url);
  } catch {
    return false;
  }
  const ids = current.searchParams.getAll('aadvid');
  const path = /^\/ad\/web\/std\/manage(?:\/std-drawer\/material\/\d+\/\d+\/video)?\/?$/u;
  return current.origin === 'https://ad.oceanengine.com' && !current.username && !current.password
    && path.test(current.pathname) && ids.length === 1 && ids[0] === accountId;
}

export function projectMaterialEntry(projectId) {
  if (typeof projectId !== 'string' || !/^\d+$/u.test(projectId)) throw new TypeError('需要完整数字项目 ID。');
  const row = '//div[contains(@class,"oc-promotion-product-adinfo-id-wrap") and (normalize-space(.)="ID：' + projectId +
    '" or normalize-space(.)="ID: ' + projectId + '" or normalize-space(.)="ID:' + projectId + '")]/ancestor::tr[1]';
  return 'xpath=' + row + '//span[contains(@class,"oc-promotion-product-adinfo-more-info-text") and normalize-space(.)="素材"]';
}

export const projectListPath = '/ad/web/std/manage';
export const projectUuidPattern = '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$';

export function validProjectQuery(url, clean = true, day) {
  const filters = url.searchParams.getAll('filter');
  const uuids = url.searchParams.getAll('uuid');
  const start = url.searchParams.getAll('st');
  const end = url.searchParams.getAll('et');
  if (start.length || end.length) {
    // The date picker encodes its quoted dates twice; URLSearchParams removes the outer encoding.
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(day) ||
        start.length !== 1 || end.length !== 1 || start[0] !== '%22' + day + '%22' || end[0] !== start[0]) return false;
  }
  return [...url.searchParams.keys()].every(key => ['aadvid', 'filter', 'uuid', 'st', 'et'].includes(key)) &&
    (uuids.length === 0 || (uuids.length === 1 && new RegExp(projectUuidPattern, 'i').test(uuids[0]))) &&
    filters.length <= 1 && (!clean || !filters.length || ['{}', '%7B%7D'].includes(filters[0]));
}

export function matchesProjectList(address, accountId, clean = true, day) {
  if (!matchesAccount(address, accountId)) return false;
  const url = new URL(address);
  return url.pathname.replace(/\/$/u, '') === projectListPath && !url.hash && validProjectQuery(url, clean, day);
}

export function unfilteredProjectScope(view, accountId, day) {
  return view.scopeKnown && view.account === accountId && matchesProjectList(view.url, accountId, true, day) &&
    view.start === day && view.end === day && view.search === '' && view.status === '不限' &&
    Array.isArray(view.items) && view.items.length === 0;
}
