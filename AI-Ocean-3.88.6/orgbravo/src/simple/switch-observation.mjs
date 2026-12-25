import {platformTime} from '../delivery/evaluate.mjs';

export const rawStandard = Symbol.for('ai-ocean.simple.rawStandard');
export const count = value => Number.isSafeInteger(value) && value >= 0;
export const withinAccount = (owner, value) => !!value && (value.company == null || value.company === owner.company) &&
  (value.accountId == null || value.accountId === owner.accountId) &&
  (value.advertiserId == null || value.advertiserId === owner.accountId);

const timeZone = 'Asia/Shanghai';
const beijingDay = new Intl.DateTimeFormat('sv-SE', {timeZone});
const editionNames = {standard: ['standard', 'zhiqing', '智擎版'], marketing: ['marketing', 'legacy', '标准版']};
export const withinBrowserScope = (browser, value, edition) => withinAccount(browser, value) &&
  (value.edition == null || editionNames[edition].includes(value.edition)) &&
  (value.statDate == null || value.statDate === browser.statDate) &&
  (value.source == null || value.source === browser.source);
export const withinStandardScope = (browser, value) => withinBrowserScope(browser, value, 'standard') &&
  (value.day == null || value.day === browser.statDate);

export function matchingSpendFilter(browser) {
  return browser?.browserEditions?.standard?.spendFilterMinFen === browser?.[rawStandard]?.spendFilterMinFen;
}

export function hasSwitchObservation(browser) {
  const raw = browser?.[rawStandard];
  return raw?.fullData === true && count(raw.spendFilterMinFen) && Array.isArray(raw.projects) &&
    raw.projects.every(project => project && !Object.hasOwn(project, 'pay'));
}

function spendFen(amount) {
  if (typeof amount !== 'number' || !/^\d+(?:\.\d{1,2})?$/u.test(String(amount))) return null;
  const [yuan, fraction = ''] = String(amount).split('.');
  return Number(yuan + fraction.padEnd(2, '0'));
}

function rowsById(rows) {
  const indexed = new Map();
  for (const row of rows) {
    if (!row || indexed.has(row.id)) return null;
    indexed.set(row.id, row);
  }
  return indexed;
}

export function switchObservation(browser, projectIds) {
  if (!hasSwitchObservation(browser) || !matchingSpendFilter(browser) || browser.source !== 'oceanengine-browser') return null;
  const raw = browser[rawStandard], group = browser.browserEditions?.standard;
  const {accountId, day, updated, capturedAt, pageUpdates, listUpdates, stats, spendFilterMinFen} = raw;
  const time = Date.parse(capturedAt);
  if (accountId !== browser.accountId || day !== browser.statDate || Object.hasOwn(raw, 'units') || raw.error ||
      !withinStandardScope(browser, raw) || !withinStandardScope(browser, group) || group?.statDate !== day || group.error ||
      !['ok', 'partial'].includes(group.status) || !Array.isArray(group.projects) ||
      !count(browser.sampledAt) || !count(time) || !count(group.capturedAt) ||
      browser.sampledAt > time || time > group.capturedAt || beijingDay.format(time) !== day ||
      !Array.isArray(pageUpdates) || !pageUpdates.length ||
      pageUpdates.some((page, index) => page?.page !== index + 1 || page.updated !== updated) ||
      (stats?.projectPages != null && stats.projectPages !== pageUpdates.length) ||
      (listUpdates != null && (!Array.isArray(listUpdates) || listUpdates.length !== 1 || listUpdates[0] !== updated))) return null;
  const platformAt = platformTime({statDate: day, timeZone, platformUpdatedAt: updated, platformUpdates: [updated]}, time, time);
  if (!count(platformAt) || platformAt !== group.platformAt || platformAt > time) return null;
  const rawRows = rowsById(raw.projects), projects = rowsById(group.projects);
  if (!rawRows || !projects) return null;
  const verified = [];
  for (const id of projectIds) {
    const row = rawRows.get(id), project = projects.get(id);
    if (!withinStandardScope(browser, row) || !withinStandardScope(browser, project) || project.projectId != null || row.projectId != null ||
        typeof row.switchOn !== 'boolean' || row.switchOn !== project.enabled || project.paid != null ||
        ![project.spendFen, project.impressions, project.clicks].every(count) ||
        project.spendFen < spendFilterMinFen || spendFen(row.spend) !== project.spendFen ||
        row.impr !== project.impressions || row.clicks !== project.clicks ||
        (row.projectPage != null && (!Number.isSafeInteger(row.projectPage) || row.projectPage < 1 || row.projectPage > pageUpdates.length))) continue;
    const {switchOn, spend, impr, clicks, projectPage} = row;
    verified.push({id, switchOn, spend, impr, clicks, ...(projectPage != null && {projectPage})});
  }
  return {platformAt, rawCapturedAt: time, report: {accountId, day, updated, capturedAt, fullData: true, spendFilterMinFen,
    pageUpdates, listUpdates, ...(stats?.projectPages != null && {stats: {projectPages: stats.projectPages}}), projects: verified}};
}
