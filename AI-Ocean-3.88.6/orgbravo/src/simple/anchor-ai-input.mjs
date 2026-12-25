import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {preferredPerformanceMetrics, withApiPerformance} from './api-performance.mjs';
import {digits, latest, sameAccount, scopedApiGroups, selectEvidenceRows, withinApiScope} from './modes.mjs';
import {withinBrowserScope} from './switch-observation.mjs';

const editions = ['standard', 'marketing'];
const editionLabels = {standard: '智擎版', marketing: '标准版'};
const statuses = ['ok', 'partial', 'empty', 'error'];
const orderStatuses = ['pending', 'ready', 'stale', 'closed', 'unconfigured', 'unavailable', 'ambiguous', 'unmatched'];
const counters = ['spendFen', 'impressions', 'clicks'];
const funnelFields = ['直播间曝光人数', '进入直播间人数', '商品曝光人数', '商品点击人数', '付款成交人数',
  '进房率', '商品曝光率', '商品点击率', '点击支付率'];
const materialCoverage = ['all', 'selected', 'empty', 'live_only', 'live', 'unverified'];
const apiIdFields = ['cdp_project_id', 'project_id', 'cdp_promotion_id', 'promotion_id', 'ad_id', 'unit_id', 'material_id'];
const apiAdIds = {standard: ['cdp_project_id', 'project_id', 'ad_id'], marketing: ['cdp_promotion_id', 'promotion_id', 'unit_id', 'ad_id']};
const apiCounters = [...counters, 'conversions'];
const adEntityTypes = {standard: 'project', marketing: 'unit'};
export const statDateCumulative = 'stat_date_cumulative';
export const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const status = value => statuses.includes(value) ? value : null;
export const usableBrowser = group => (group?.status === 'ok' || group?.status === 'partial') && !group.error;
const publicCounts = row => ({spendFen: count(row?.spendFen), impressions: count(row?.impressions), clicks: count(row?.clicks)});
const apiCounts = row => withApiPerformance({...publicCounts(row), conversions: count(row.conversions)});

export function browserGroup(frame, edition) {
  const group = frame?.browserEditions?.[edition];
  return withinBrowserScope(frame, group, edition) ? group : null;
}

const browserProjectInScope = (frame, edition, row) => digits(row?.id) && withinBrowserScope(frame, row, edition);

export function browserProjects(frame, edition, group = browserGroup(frame, edition)) {
  return usableBrowser(group) && Array.isArray(group.projects) ?
    group.projects.filter(row => browserProjectInScope(frame, edition, row)) : [];
}

export function testAdExclusions(view, account) {
  const record = Array.isArray(view.testExclusions) && view.testExclusions.find(item => sameAccount(item, account));
  const scoped = {};
  for (const edition of editions) {
    const test = record?.[edition];
    if (!test) continue;
    const ids = key => new Set(Array.isArray(test[key]) ? test[key].filter(digits) : []);
    const projectIds = ids('projectIds'), promotionIds = ids('promotionIds');
    if (test.blocked === true || projectIds.size || promotionIds.size) scoped[edition] = {blocked: test.blocked === true, projectIds, promotionIds};
  }
  return scoped;
}

export function excludedAd(test, edition, projectId, promotionId) {
  return test?.[edition] && (test[edition].blocked || test[edition].projectIds.has(projectId) ||
    test[edition].promotionIds.has(promotionId));
}

export function testCoverageIssues(exclusions) {
  return Object.entries(exclusions).map(([edition, test]) => editionLabels[edition] + (test.blocked
    ? '测试广告 ID 待核，本轮暂停送入广告和素材明细' : '已从广告和素材明细排除本户测试对象'));
}

function excludedParent(test, {projectId, promotionId, unitId}) {
  return test.projectIds.has(projectId) || test.promotionIds.has(promotionId) || test.promotionIds.has(unitId);
}

function apiDetailPermitted(exclusions, edition, level, report, row) {
  const test = exclusions[edition];
  if (!test) return true;
  if (test.blocked || excludedParent(test, report) || excludedParent(test, row)) return false;
  if (level === 'ad') return !(edition === 'standard' ? test.projectIds : test.promotionIds).has(row.id);
  // Account-level material rows can aggregate across both production and test ads.
  const projectId = row.projectId ?? report.projectId;
  const promotionId = row.promotionId ?? row.unitId ?? report.promotionId ?? report.unitId;
  return edition === 'standard' ? digits(projectId) : digits(promotionId) || digits(projectId);
}

function dailyAdScope(frame, row) {
  return !row.error && (row.timeZone == null || row.timeZone === 'Asia/Shanghai') &&
    (row.timeBasis == null || row.timeBasis === statDateCumulative) &&
    [row.day, row.startDate, row.endDate].every(day => day == null || day === frame.statDate);
}

function adIdentity(row, edition) {
  const {id, projectId, promotionId, unitId, adId, entityType, materialId} = row;
  return digits(id) && materialId == null && row.taskId == null && row.planId == null && (adId == null || adId === id) &&
    (entityType == null || entityType === adEntityTypes[edition]) && (edition === 'standard'
      ? (projectId == null || projectId === id) && promotionId == null && unitId == null
      : (projectId == null || digits(projectId)) && (promotionId == null || promotionId === id) && (unitId == null || unitId === id));
}

function uniqueAds(rows, accept, ambiguousIds) {
  const ads = new Map();
  if (!Array.isArray(rows)) return ads;
  const ambiguous = new Set(ambiguousIds);
  for (const row of rows) {
    if (!row || !accept(row) || ambiguous.has(row.id)) continue;
    ads.set(row.id, ads.has(row.id) ? null : row);
  }
  return ads;
}

function adReportFor(frame, edition, at) {
  const group = frame?.editionReports?.[edition];
  if (!group || !['ok', 'partial'].includes(group.status) || group.error || Object.hasOwn(group.errors ?? {}, 'ad') ||
      !withinApiScope(frame, group, edition) || !dailyAdScope(frame, group) ||
      (frame.reportEdition != null && !['both', edition].includes(frame.reportEdition))) return null;
  const report = group.apiReports?.ad;
  const readAt = group.adReadAt ?? frame.sampledAt;
  return withinApiScope(frame, report, edition, 'ad') && dailyAdScope(frame, report) &&
    !report.error && (report.idField == null || apiAdIds[edition].includes(report.idField)) &&
    (report.ambiguousIds == null || Array.isArray(report.ambiguousIds)) &&
    count(readAt) !== null && readAt >= frame.sampledAt && readAt <= at ? report : null;
}

export function browserAdsFor(frame, edition, at) {
  const group = browserGroup(frame, edition);
  if (!usableBrowser(group) || !dailyAdScope(frame, group)) return new Map();
  const capturedAt = group.capturedAt ?? frame.completedAt ?? frame.sampledAt;
  const observedAt = group.platformAt ?? capturedAt;
  const dayStart = Date.parse(frame.statDate + 'T00:00:00+08:00');
  if (count(capturedAt) === null || capturedAt < frame.sampledAt || capturedAt > at ||
      count(observedAt) === null || observedAt < dayStart || observedAt > capturedAt || at - observedAt >= evidenceLifetimeMs) {
    return new Map();
  }
  return uniqueAds(group.projects, row => withinBrowserScope(frame, row, edition) && dailyAdScope(frame, row) &&
    (row.level == null || row.level === 'ad' || row.level === adEntityTypes[edition]) && adIdentity(row, edition));
}

const sameAdParent = (a, b) => a?.projectId == null || b?.projectId == null || a.projectId === b.projectId;
const hasMetrics = (row, fields) => !!row && fields.some(key => count(row[key]) !== null);

function preferredAdRow(id, api, browser) {
  const {apiFields, ...metrics} = preferredPerformanceMetrics(api, browser);
  const projectId = api?.projectId ?? browser?.projectId;
  return {id, ...(projectId != null && projectId !== id && {projectId}), ...metrics,
    source: api ? 'api' : 'browser'};
}

function preferredEditionAds(api, browser, edition, limit, {at, actionable, exclusions, recordAd}) {
  if (exclusions[edition]?.blocked || !limit) return [];
  const report = adReportFor(api, edition, at);
  const apiAds = uniqueAds(report?.rows, row => withinApiScope(api, row, edition, 'ad') && dailyAdScope(api, row) &&
    (row.idField == null || apiAdIds[edition].includes(row.idField)) && adIdentity(row, edition), report?.ambiguousIds);
  const browserAds = browserAdsFor(browser, edition, at);
  const excluded = (id, apiAd, browserAd) =>
    (apiAd && !apiDetailPermitted(exclusions, edition, 'ad', report, apiAd)) ||
    (browserAd && excludedAd(exclusions, edition, edition === 'standard' ? id : browserAd.projectId,
      edition === 'marketing' ? id : null));

  const priorities = [[], []];
  for (const [id, apiAd] of apiAds) {
    const browserAd = browserAds.get(id);
    if (!hasMetrics(apiAd, apiCounters) || excluded(id, apiAd, browserAd)) continue;
    const match = sameAdParent(apiAd, browserAd) ? browserAd : null;
    const spendFen = count(apiAd.spendFen) ?? count(match?.spendFen);
    if (spendFen === null || spendFen === 0) continue;
    const entries = priorities[edition === 'standard' && actionable?.has(id) ? 0 : 1];
    if (entries.length < limit) entries.push([id, apiAd, match]);
  }
  const selected = priorities.flat().slice(0, limit);
  for (const [id, browserAd] of browserAds) {
    if (selected.length === limit) break;
    const apiAd = apiAds.get(id);
    if (count(browserAd?.spendFen) > 0 && !hasMetrics(apiAd, apiCounters) && sameAdParent(apiAd, browserAd) &&
        !excluded(id, apiAd, browserAd)) selected.push([id, null, browserAd]);
  }
  return selected.map(([id, apiAd, browserAd]) => {
    if (apiAd) recordAd?.(api, edition, apiAd);
    if (browserAd) recordAd?.(browser, edition, browserAd);
    return preferredAdRow(id, apiAd, browserAd);
  });
}

export function preferredAdPerformance(target, evidence, limit, {at, actionable, exclusions = {}, recordAd} = {}) {
  if (!evidence || count(at) === null) return null;
  const current = latest({company: target.company, accountId: target.accountId, api: evidence.api, browser: evidence.browser}, at);
  const api = current.api && !current.api.error && dailyAdScope(current.api, current.api) ? current.api : null;
  const browser = current.browser && !current.browser.error && dailyAdScope(current.browser, current.browser) ? current.browser : null;
  if (!api && !browser) return null;
  return {statDate: (api ?? browser).statDate, timeBasis: statDateCumulative,
    standard: preferredEditionAds(api, browser, 'standard', limit, {at, actionable, exclusions, recordAd}),
    marketing: preferredEditionAds(api, browser, 'marketing', limit, {at, actionable, exclusions, recordAd})};
}

export function apiEvidence(frame, limit, actionable, exclusions = {}, recordAd, selectedAds) {
  if (!frame) return null;
  const editionReports = {};
  const filters = {blocked: edition => exclusions[edition]?.blocked, acceptRow(edition, level, report, row) {
    if (!apiDetailPermitted(exclusions, edition, level, report, row)) return false;
    if (!selectedAds) return true;
    if (level === 'ad') return selectedAds[edition].has(row.id);
    const adId = edition === 'standard' ? row.projectId ?? report.projectId :
      row.promotionId ?? row.unitId ?? report.promotionId ?? report.unitId;
    // Account-level material reports have no individual ad owner.
    return adId == null || selectedAds[edition].has(adId);
  }};
  for (const {edition, group, reports, skipMaterial, totals} of scopedApiGroups(frame, limit, actionable, filters)) {
    const apiReports = {};
    for (const {level, report, rows: selected} of reports) {
      if (recordAd && level === 'ad' && ['ok', 'partial'].includes(group.status) && !group.errors?.ad && !report.error &&
          (report.idField == null || apiAdIds[edition].includes(report.idField))) {
        for (const row of selected) recordAd(frame, edition, row);
      }
      const rows = selected.map(row => ({id: row.id, ...apiCounts(row)}));
      apiReports[level] = {rows, total: count(report.total), complete: report.complete === true,
        dataTopic: report.dataTopic, idField: apiIdFields.includes(report.idField) ? report.idField : null, modelRows: rows.length};
    }
    editionReports[edition] = {status: status(group.status), dailyReadAt: count(group.dailyReadAt), apiReports,
      ...(skipMaterial && {skippedReports: ['material']}),
      failedLevels: ['daily', 'ad', 'material'].filter(level => Object.hasOwn(group.errors ?? {}, level)),
      totals: totals ? apiCounts(totals) : null};
  }
  return {sampledAt: frame.sampledAt, statDate: frame.statDate, timeBasis: statDateCumulative,
    collectionStatus: frame.collectionStatus, editionReports};
}

function browserProject(frame, edition, row) {
  const parentProjectId = edition === 'standard' ? row.id : row.projectId;
  const materials = selectEvidenceRows(Array.isArray(row.materials) ? row.materials : [], 4,
    m => digits(m?.id) && withinBrowserScope(frame, m, edition) &&
      (m.projectId == null || m.projectId === parentProjectId) &&
      (m.unitId == null || edition === 'marketing' && m.unitId === row.id))
    .map(m => ({id: m.id, ...publicCounts(m), paid: count(m.paid)}));
  const {materialSelection: selection, funnel} = row;
  const funnelData = Object.fromEntries(funnelFields.flatMap(key => {
    const value = funnel?.[key];
    return value === null || Number.isFinite(value) && value >= 0 ? [[key, value]] : [];
  }));
  return {id: row.id, ...(edition === 'marketing' && digits(row.projectId) && {projectId: row.projectId}),
    enabled: typeof row.enabled === 'boolean' ? row.enabled : null, ...publicCounts(row),
    ...(Object.keys(funnelData).length && {funnel: funnelData}),
    materialCount: count(row.materialCount), materialsSampled: materials.length, materials,
    ...(materialCoverage.includes(row.materialCoverage) && {materialCoverage: row.materialCoverage}),
    ...(count(row.materialObservedAt) !== null && {materialObservedAt: row.materialObservedAt}),
    ...(row.materialAccuracy === 'approximate' && {materialAccuracy: 'approximate'}),
    ...(selection && {materialSelection: {
      minSpendExclusiveFen: count(selection.minSpendExclusiveFen), minPaidCount: count(selection.minPaidCount),
      scannedCount: count(selection.scannedCount), selectedCount: count(selection.selectedCount),
    }})};
}

export function browserEvidence(frame, limit, actionable, exclusions = {}, recordAd, selectedAds) {
  if (!frame) return null;
  const browserEditions = {};
  for (const edition of editions) {
    const group = browserGroup(frame, edition);
    if (!group) continue;
    const rows = usableBrowser(group) && Array.isArray(group.projects) ? group.projects : [];
    const projects = selectEvidenceRows(rows, limit, row => browserProjectInScope(frame, edition, row) &&
      (!selectedAds || selectedAds[edition].has(row.id)) && !excludedAd(exclusions, edition, edition === 'standard' ? row.id : row.projectId, edition === 'marketing' ? row.id : null),
    edition === 'standard' ? actionable : undefined).map(row => {
      recordAd?.(frame, edition, row);
      return browserProject(frame, edition, row);
    });
    browserEditions[edition] = {status: group.error ? 'error' : status(group.status), platformAt: count(group.platformAt), capturedAt: count(group.capturedAt),
      ...(group.spendFilterMinFen != null && {spendFilterMinFen: count(group.spendFilterMinFen)}),
      ...publicCounts(group), projectCount: count(group.projectCount), entitiesSampled: projects.length, projects};
  }
  return {sampledAt: frame.sampledAt, statDate: frame.statDate, timeBasis: statDateCumulative,
    collectionStatus: frame.collectionStatus, browserEditions};
}

export function orderEvidence(orders, at) {
  if (!orderStatuses.includes(orders?.status)) return null;
  return {status: orders.status, asOf: count(orders.asOf) !== null && orders.asOf <= at ? orders.asOf : null,
    partial: typeof orders.partial === 'boolean' ? orders.partial : null,
    loading: typeof orders.loading === 'boolean' ? orders.loading : null};
}

export function priorBrowserRows(browser, edition, at) {
  const group = browser?.browserEditions[edition];
  if (!usableBrowser(group) || !group.projects.length || group.platformAt == null ||
      group.platformAt > at || at - group.platformAt >= evidenceLifetimeMs ||
      (group.capturedAt != null && (group.platformAt > group.capturedAt || group.capturedAt > at)) ||
      group.spendFilterMinFen === null) return null;
  return {statDate: browser.statDate, timeBasis: statDateCumulative, platformAt: group.platformAt, capturedAt: group.capturedAt,
    ...(group.spendFilterMinFen != null && {spendFilterMinFen: group.spendFilterMinFen}),
    projects: group.projects.map(row => ({id: row.id, ...(row.projectId && {projectId: row.projectId}),
      enabled: row.enabled, ...publicCounts(row)}))};
}

export function comparableBrowserRows(before, current, at) {
  if (!before || !current || before.statDate !== current.statDate ||
      before.spendFilterMinFen !== current.spendFilterMinFen || before.platformAt >= current.platformAt ||
      at - before.platformAt >= evidenceLifetimeMs) return null;
  const beforeById = Map.groupBy(before.projects, row => row.id);
  const currentById = Map.groupBy(current.projects, row => row.id);
  const projects = [];
  for (const [id, [row, duplicate]] of currentById) {
    const matching = beforeById.get(id);
    if (duplicate || matching?.length !== 1 || matching[0].projectId !== row.projectId) continue;
    const [prior] = matching;
    const metrics = Object.fromEntries(counters.map(key => [key,
      prior[key] != null && row[key] != null && row[key] >= prior[key] ? prior[key] : null]));
    if (Object.values(metrics).some(value => value !== null)) projects.push({...prior, ...metrics});
  }
  return projects.length ? {...before, projects} : null;
}

function apiCoverageIssues(group, edition) {
  const prefix = editionLabels[edition] + ' API ';
  if (!group) return [prefix + '本轮无该版有效回执'];
  if (group.status === 'error') return [prefix + '读取失败'];
  const issues = [];
  if (group.failedLevels.includes('daily') || group.totals == null && group.dailyReadAt == null) {
    issues.push(prefix + '账户日报待核');
  }
  for (const [level, label] of [['ad', '广告明细'], ['material', '素材明细']]) {
    if (group.skippedReports?.includes(level)) continue;
    const report = group.apiReports[level];
    if (!report) {
      issues.push(prefix + label + '本轮无有效回执');
      continue;
    }
    if (!report.complete || group.failedLevels.includes(level)) issues.push(prefix + label + '采集覆盖待核');
    if (report.total == null) issues.push(prefix + label + '送入 ' + report.modelRows + ' 条，平台总条数待核');
    else if (report.modelRows !== report.total) issues.push(prefix + label + '送入 ' + report.modelRows + '/' + report.total + ' 条');
  }
  return issues;
}

function browserCoverageIssues(group, edition, at) {
  const prefix = editionLabels[edition] + '浏览器';
  if (!group) return [prefix + '本轮无该版有效回执'];
  if (group.status === 'error') return [prefix + '读取失败'];
  if (group.status === 'empty') return [];
  const issues = [];
  if (group.status === 'partial') issues.push(prefix + '采集覆盖待核');
  if (group.platformAt == null) issues.push(prefix + '平台更新时间待核');
  else if (group.platformAt > at || at - group.platformAt >= evidenceLifetimeMs) issues.push(prefix + '平台时间超出可比窗口');
  if (group.projectCount == null) issues.push(prefix + '广告送入 ' + group.entitiesSampled + ' 条，列表总条数待核');
  else if (group.entitiesSampled !== group.projectCount) {
    issues.push(prefix + '广告送入 ' + group.entitiesSampled + '/' + group.projectCount + ' 条');
  }
  const missingPaid = group.projects.flatMap(project => project.materials).filter(material => material.paid === null).length;
  if (missingPaid) issues.push(prefix + '素材 ' + missingPaid + ' 条缺少平台付费读数');
  return issues;
}

function coverageIssues(account, at) {
  if (account.permission !== 'authorized') return ['本户报表权限待核，本轮未送入读数'];
  const {api, browser} = account;
  return [...account.controlIssues,
    ...new Set(account.takeoverProjects?.flatMap(project => project.issue ? [project.issue] : [])),
    ...(api ? editions.flatMap(edition => apiCoverageIssues(api.editionReports[edition], edition)) : ['本户 API 本轮无当日有效读数']),
    ...(browser ? editions.flatMap(edition => browserCoverageIssues(browser.browserEditions[edition], edition, at)) :
      ['本户浏览器本轮无当日有效读数'])];
}

export function inputCoverage(accounts, businessOrders, at, sessionId, submitted, createClosed) {
  const coverage = accounts.map(account => {
    const {company, accountId, permission, api, browser} = account;
    const reports = Object.values(api?.editionReports ?? {});
    const projects = Object.values(browser?.browserEditions ?? {}).flatMap(group => group.projects);
    const materials = projects.flatMap(project => project.materials);
    return {company, accountId, permission, apiAt: api?.sampledAt ?? null, browserAt: browser?.sampledAt ?? null,
      apiAdRows: reports.reduce((sum, group) => sum + (group.apiReports.ad?.modelRows ?? 0), 0),
      adCount: editions.reduce((sum, edition) => sum + (account.adPerformance?.[edition]?.length ?? 0), 0),
      targetTaskRows: account.targetTaskInventory?.targetTasksSampled ?? null,
      targetTaskComplete: account.targetTaskInventory?.complete === true &&
        account.targetTaskInventory.targetTaskCount === account.targetTaskInventory.targetTasksSampled,
      apiMaterialRows: reports.reduce((sum, group) => sum + (group.apiReports.material?.modelRows ?? 0), 0),
      browserAdRows: projects.length, browserMaterialRows: materials.length,
      browserMaterialPaidRows: materials.filter(material => material.paid !== null).length,
      actionableProjectCount: submitted ? account.actionableProjectIds.length : 0,
      ...(account.takeoverProjects?.length && {takeoverProjects: account.takeoverProjects}),
      issues: coverageIssues(account, at)};
  });
  const total = field => coverage.reduce((sum, account) => sum + account[field], 0);
  return {at, sessionId, submitted, businessOrders, accounts: coverage,
    modelProjectCount: accounts.reduce((sum, account) => sum + (account.browser?.browserEditions.standard?.projects.length ?? 0), 0),
    modelMaterialCount: total('browserMaterialRows'), actionableProjectCount: total('actionableProjectCount'),
    ...(createClosed && {createClosed})};
}
