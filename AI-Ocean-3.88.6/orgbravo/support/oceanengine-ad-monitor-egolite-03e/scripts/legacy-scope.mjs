export const unitEntry = 'https://ad.oceanengine.com/promotion/promote-manage/ad';
export const isBlankTab = url => url === 'about:blank' || url === 'chrome://new-tab-page/' || /^(?:chrome|ego):\/\/newtab\/?$/u.test(url);
export const legacyMetricColumns = Object.freeze({ spend: '消耗(元)', shows: '展示数', clicks: '点击数', paid: '付费次数' });
export const selectedLegacyMaterial = row => row.spend > 100 || row.paid > 0;

export function legacyDrawerUnitId(fragment) {
  const hash = new URLSearchParams(fragment.replace(/^#\??/u, ''));
  const detail = hash.size === 3 && hash.get('drawer_type') === 'ad' && hash.get('drawer_tab') === 'detail';
  const id = hash.get('drawer_target_id');
  return (hash.size === 1 || detail) && /^\d{1,64}$/u.test(id) ? id : null;
}

export function matchesLegacyList(url, accountId, includeProject = false) {
  const path = url.pathname.replace(/\/$/u, '');
  const entry = url.origin + path;
  return (entry === unitEntry || (includeProject && entry === 'https://ad.oceanengine.com/promotion/promote-manage/project')) &&
    !url.username && !url.password && url.searchParams.getAll('aadvid').length === 1 && url.searchParams.get('aadvid') === accountId;
}

export function matchesLegacyListAddress(address, accountId) {
  try { return matchesLegacyList(new URL(address), accountId, true); }
  catch { return false; }
}
