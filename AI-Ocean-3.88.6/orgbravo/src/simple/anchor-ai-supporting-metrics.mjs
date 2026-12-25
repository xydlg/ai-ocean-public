import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {preferredPerformanceMetrics} from './api-performance.mjs';
import {digits, scopedApiTotals, withinApiScope} from './modes.mjs';

const editions = ['standard', 'marketing'];
const counters = ['spendFen', 'impressions', 'clicks'];
const metrics = [...counters, 'conversions'];
const statuses = ['ok', 'partial', 'empty'];
const timeZone = 'Asia/Shanghai';
const day = new Intl.DateTimeFormat('sv-SE', {timeZone});
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function sameDayTime(value, at, statDate) {
  return count(value) !== null && value <= at && value <= 8_640_000_000_000_000 &&
    at - value < evidenceLifetimeMs && day.format(value) === statDate;
}

function current(frame, at) {
  return !frame?.error && statuses.includes(frame?.collectionStatus) &&
    sameDayTime(at, at, frame.statDate) && sameDayTime(frame.sampledAt, at, frame.statDate);
}

function dayScope(frame, value) {
  return (value.timeZone == null || value.timeZone === timeZone) &&
    ['day', 'date', 'startDate', 'endDate'].every(key => value[key] == null || value[key] === frame.statDate);
}

function usableLevel(frame, group, edition, level, at) {
  const readAt = group?.[level + 'ReadAt'];
  return frame?.source === 'oceanengine-api' && withinApiScope(frame, group, edition) && dayScope(frame, group) &&
    statuses.includes(group.status) && !group.error && !Object.hasOwn(group.errors ?? {}, level) &&
    (readAt == null || readAt >= frame.sampledAt && sameDayTime(readAt, at, frame.statDate));
}

function verifiedBrowserGroup(frame, group, at) {
  return !!frame && !!group && statuses.includes(group.status) && !group.error &&
    (group.capturedAt == null || group.capturedAt >= frame.sampledAt && sameDayTime(group.capturedAt, at, frame.statDate));
}

function accountBrowserTotals(frame, group, at) {
  return verifiedBrowserGroup(frame, group, at) && group.spendFilterMinFen === 0 &&
    group.status !== 'partial' && count(group.projectCount) !== null && group.capturedAt != null &&
    group.platformAt <= group.capturedAt && sameDayTime(group.platformAt, at, frame.statDate) ? group : null;
}

function preferDaily(frame, group, edition, api, browser, browserGroup, at) {
  const browserTotals = accountBrowserTotals(browser, browserGroup, at);
  if (browserGroup) browserGroup.totalsScope = browserTotals ? 'account' : 'browser_list';
  if (!api) return;
  const totals = usableLevel(frame, group, edition, 'daily', at) ? scopedApiTotals(frame, group, edition) : null;
  if (!totals || totals.error || !dayScope(frame, totals) ||
      totals.level != null && totals.level !== 'daily' ||
      [totals.projectId, totals.promotionId, totals.unitId, totals.materialId, totals.taskId].some(id => id != null) ||
      !metrics.some(key => count(totals[key]) !== null)) {
    api.totals = null;
    return;
  }
  api.totals = {...preferredPerformanceMetrics(totals, browserTotals), source: 'api'};
  if (browserTotals) for (const key of counters) delete browserGroup[key];
}

function materialScope(edition, report, row) {
  const projects = [...new Set([report.projectId, row.projectId].filter(id => id != null))];
  const promotions = [...new Set([report.promotionId, report.unitId, row.promotionId, row.unitId].filter(id => id != null))];
  if (projects.length > 1 || promotions.length > 1 || [...projects, ...promotions].some(id => !digits(id)) ||
      row.materialId != null && row.materialId !== row.id ||
      [report.taskId, report.planId, row.taskId, row.planId].some(id => id != null)) return null;
  const [projectId] = projects, [promotionId] = promotions;
  const parentField = report.parentField ?? row.parentField;
  if (report.parentField != null && row.parentField != null && report.parentField !== row.parentField) return null;
  if (edition === 'standard') {
    if (promotionId != null || parentField != null && (projectId == null || !['cdp_project_id', 'project_id'].includes(parentField))) return null;
    return projectId == null ? {scope: 'account'} : {scope: 'ad', projectId};
  }
  if (parentField != null && (promotionId == null || !['cdp_promotion_id', 'promotion_id', 'unit_id'].includes(parentField))) return null;
  if (promotionId != null) return {scope: 'ad', promotionId, ...(projectId != null && {projectId})};
  return projectId != null ? {scope: 'project', projectId} : {scope: 'account'};
}

function uniqueRows(rows, blocked = []) {
  const unique = new Map(), duplicate = new Set(blocked);
  for (const row of rows) {
    if (!digits(row?.id) || duplicate.has(row.id)) continue;
    if (unique.has(row.id)) {
      duplicate.add(row.id);
      unique.delete(row.id);
    } else unique.set(row.id, row);
  }
  return unique;
}

function apiMaterials(frame, group, edition, at) {
  const report = group?.apiReports?.material;
  if (!usableLevel(frame, group, edition, 'material', at) || !withinApiScope(frame, report, edition, 'material') ||
      !dayScope(frame, report) || report.error || !Array.isArray(report.rows) ||
      (report.idField != null && report.idField !== 'material_id') ||
      (report.ambiguousIds != null && !Array.isArray(report.ambiguousIds))) return null;
  return {report, unique: uniqueRows(report.rows, report.ambiguousIds)};
}

function materialExcluded(scope, test) {
  return test && (test.blocked || scope.scope === 'account' || test.projectIds?.has(scope.projectId) ||
    test.promotionIds?.has(scope.promotionId) || scope.scope === 'project' && test.promotionIds?.size);
}

function materialInBrowser(projects, edition, ownership, id, browser, at) {
  if (ownership.scope !== 'ad') return null;
  const project = projects.get(edition === 'standard' ? ownership.projectId : ownership.promotionId);
  if (!Array.isArray(project?.materials) ||
      edition === 'marketing' && ownership.projectId != null && project.projectId !== ownership.projectId ||
      project.materialCoverage === 'unverified' || project.materialCoverage === 'live_only' ||
      project.materialObservedAt != null && !sameDayTime(project.materialObservedAt, at, browser.statDate)) return null;
  const matches = project.materials.filter(row => row.id === id);
  return matches.length === 1 ? matches[0] : null;
}

function preferMaterials(frame, group, edition, table, browser, browserGroup, test, at) {
  if (!Array.isArray(table?.rows)) return;
  const reading = apiMaterials(frame, group, edition, at);
  const retained = [];
  let merged = 0;
  if (reading && !test?.blocked) {
    const {report, unique} = reading;
    const projects = verifiedBrowserGroup(browser, browserGroup, at) && Array.isArray(browserGroup.projects) ?
      uniqueRows(browserGroup.projects) : new Map();
    const reportIds = new Set(table.rows.map(row => row.id));
    const ids = new Set(reportIds);
    // The API's standalone report and the browser's per-ad samples have independent limits.
    for (const project of projects.values()) for (const material of project.materials ?? []) ids.add(material.id);
    for (const id of ids) {
      const row = unique.get(id);
      if (!withinApiScope(frame, row, edition, 'material') || !dayScope(frame, row) || row.error ||
          (row.idField != null && row.idField !== 'material_id') || !metrics.some(key => count(row[key]) !== null)) continue;
      const ownership = materialScope(edition, report, row);
      if (!ownership || materialExcluded(ownership, test)) continue;
      const browserMaterial = materialInBrowser(projects, edition, ownership, id, browser, at);
      const preferred = {...preferredPerformanceMetrics(row, browserMaterial), source: 'api'};
      if (browserMaterial) {
        Object.assign(browserMaterial, preferred);
        merged++;
      } else if (reportIds.has(id)) retained.push({id, ...ownership, ...preferred});
    }
  }
  table.rows = retained;
  table.modelRows = retained.length + merged;
  if (merged) table.mergedRows = merged;
  if (!reading) table.complete = false;
}

// Update only model projections. The collector frames feed independent control checks.
export function preferSupportingMetrics(rawApi, api, browser, exclusions = {}, at) {
  const frame = current(rawApi, at) && rawApi.statDate === api?.statDate && rawApi.sampledAt === api?.sampledAt ? rawApi : null;
  const browserFrame = current(browser, at) ? browser : null;
  for (const edition of editions) {
    const group = frame?.editionReports?.[edition];
    const apiGroup = api?.editionReports?.[edition];
    const browserGroup = browser?.browserEditions?.[edition];
    preferDaily(frame, group, edition, apiGroup, browserFrame, browserGroup, at);
    preferMaterials(frame, group, edition, apiGroup?.apiReports?.material, browserFrame, browserGroup, exclusions[edition], at);
  }
}
