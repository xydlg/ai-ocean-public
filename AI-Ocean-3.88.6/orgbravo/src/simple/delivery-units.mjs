import {digits, sameAccount, withinApiScope} from './modes.mjs';
import {withinBrowserScope, withinStandardScope} from './switch-observation.mjs';

const fields = ['standardProjects', 'marketingUnits', 'targetTasks'];
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const positiveSpend = value => nonnegative(value) ? value > 10 : null;
const missing = () => ({count: 0, complete: false});
const adFields = {standard: ['cdp_project_id', 'project_id'], marketing: ['cdp_promotion_id', 'promotion_id']};
const beijingDay = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});

function dayTime(at, day, latest) {
  return nonnegative(at) && at <= latest && at <= 8_640_000_000_000_000 && beijingDay.format(at) === day;
}

function currentFrame(account, lane, source, day, now) {
  const frame = lane?.lastAvailable?.data ?? lane?.data;
  if (!frame || frame.source !== source || !sameAccount(account, frame) || frame.statDate !== day ||
      !dayTime(frame.completedAt, day, now) || !dayTime(frame.sampledAt, day, frame.completedAt) ||
      frame.collectionStatus === 'error') return null;
  return frame;
}

function observedAds(rows, allowed, complete, at, ambiguous = []) {
  const ids = new Map();
  const conflicts = new Set(ambiguous);
  for (const row of rows) {
    if (!digits(row?.id) || !allowed(row)) { complete = false; continue; }
    const eligible = positiveSpend(row.spendFen);
    if (ids.has(row.id) && eligible !== ids.get(row.id)) conflicts.add(row.id);
    ids.set(row.id, eligible);
  }
  for (const id of conflicts) ids.set(id, null);
  return {ids, at, complete: complete && rows.length === ids.size && ![...ids.values()].includes(null)};
}

function apiAds(frame, edition) {
  const group = frame?.editionReports?.[edition], report = group?.apiReports?.ad;
  if (!frame || !withinApiScope(frame, group, edition) || group.status === 'error' ||
      !withinApiScope(frame, report, edition, 'ad') || !adFields[edition].includes(report.idField) ||
      report.error || !Array.isArray(report.rows)) return null;
  const complete = report.complete === true && !group.errors?.ad && !report.coverageIssue && report.total === report.rows.length;
  const at = group.adReadAt ?? frame.completedAt;
  if (!dayTime(at, frame.statDate, frame.completedAt)) return null;
  return observedAds(report.rows, row => withinApiScope(frame, row, edition, 'ad'), complete, at,
    Array.isArray(report.ambiguousIds) ? report.ambiguousIds : []);
}

function browserAds(frame, edition) {
  const group = frame?.browserEditions?.[edition];
  if (!frame || !withinBrowserScope(frame, group, edition) || group.error ||
      !['ok', 'empty', 'partial'].includes(group.status) || !Array.isArray(group.projects)) return null;
  const complete = group.status !== 'partial' && group.projectCount === group.projects.length &&
    nonnegative(group.spendFilterMinFen) && group.spendFilterMinFen <= 10;
  const capturedAt = group.capturedAt ?? frame.completedAt, at = group.platformAt ?? capturedAt;
  if (!dayTime(capturedAt, frame.statDate, frame.completedAt) || !dayTime(at, frame.statDate, capturedAt)) return null;
  return observedAds(group.projects, row => withinBrowserScope(frame, row, edition), complete, at);
}

function countAds(api, browser, edition, apiStale, browserStale) {
  const fromApi = apiAds(api, edition), fromBrowser = browserAds(browser, edition);
  const observations = [fromApi, fromBrowser].filter(Boolean).sort((a, b) => a.at - b.at);
  if (!observations.length) return missing();
  const latest = observations.at(-1), earlier = observations.length === 2 ? observations[0] : null;
  let complete = latest.complete && !(latest === fromApi ? apiStale : browserStale);
  const ids = new Map(latest.ids);
  if (earlier?.at === latest.at) {
    // If two lists disagree at the same time, do not include the disputed ID in a lower bound.
    complete ||= earlier.complete && !(earlier === fromApi ? apiStale : browserStale);
    for (const [id, value] of latest.ids) {
      if ((earlier.ids.has(id) && earlier.ids.get(id) !== value) || (earlier.complete && !earlier.ids.has(id) && value === true)) {
        ids.set(id, null);
      }
    }
    for (const [id, value] of earlier.ids) {
      if (!ids.has(id)) ids.set(id, latest.complete && value === true ? null : value);
    }
  } else if (earlier && !latest.complete) {
    // Partial pages can add or correct individual rows. A newer complete list replaces the old scope.
    for (const [id, value] of earlier.ids) if (!ids.has(id)) ids.set(id, value);
  }
  let count = 0;
  for (const value of ids.values()) {
    if (value === true) count++;
    if (value === null) complete = false;
  }
  return {count, complete};
}

function countTasks(frame, stale) {
  const inventory = frame?.inventory;
  if (!frame || !withinStandardScope(frame, inventory) || inventory.error || !Array.isArray(inventory.projects) ||
      inventory.timeZone != null && inventory.timeZone !== 'Asia/Shanghai' ||
      inventory.readAt != null && !dayTime(inventory.readAt, frame.statDate, frame.completedAt)) return missing();
  let complete = !stale && inventory.complete === true && inventory.projectCount === inventory.projects.length;
  const tasks = new Map(), projects = new Set();
  for (const project of inventory.projects) {
    if (!digits(project?.id) || !withinStandardScope(frame, project) || !Array.isArray(project.targetTasks)) {
      complete = false;
      continue;
    }
    if (projects.has(project.id) || project.targetTaskComplete === false ||
        project.targetTaskCount != null && project.targetTaskCount !== project.targetTasks.length) complete = false;
    projects.add(project.id);
    for (const task of project.targetTasks) {
      if (!digits(task?.id) || !withinStandardScope(frame, task) || task.projectId != null && task.projectId !== project.id ||
          task.taskId != null && task.taskId !== task.id || task.materialId != null) { complete = false; continue; }
      const eligible = positiveSpend(task.spendFen), prior = tasks.get(task.id);
      const conflict = prior && (prior.projectId !== project.id || prior.eligible !== eligible);
      tasks.set(task.id, {projectId: project.id, eligible: conflict ? null : eligible});
      if (prior || eligible === null) complete = false;
    }
  }
  for (const conflict of inventory.evidence?.taskParentConflicts ?? []) {
    tasks.delete(conflict.taskId);
    complete = false;
  }
  return {count: [...tasks.values()].filter(row => row.eligible === true).length,
    complete: complete && tasks.size === inventory.targetTaskCount};
}

// Capture frames are immutable. Polling the homepage need not index large ad reports again.
const cachedCounts = new WeakMap();
export function accountDeliveryUnits(account, readings, day, now) {
  const api = currentFrame(account, readings.api, 'oceanengine-api', day, now);
  const browser = currentFrame(account, readings.browser, 'oceanengine-browser', day, now);
  const apiStale = Boolean(readings.api?.stale || readings.api?.lastAvailable);
  const browserStale = Boolean(readings.browser?.stale || readings.browser?.lastAvailable);
  const key = api ?? browser, cached = key && cachedCounts.get(key);
  if (cached && cached.api === api && cached.browser === browser && cached.apiStale === apiStale &&
      cached.browserStale === browserStale) return cached.value;
  const value = {standardProjects: countAds(api, browser, 'standard', apiStale, browserStale),
    marketingUnits: countAds(api, browser, 'marketing', apiStale, browserStale), targetTasks: countTasks(browser, browserStale)};
  if (key) cachedCounts.set(key, {api, browser, apiStale, browserStale, value});
  return value;
}

export function totalDeliveryUnits(accounts) {
  const result = {complete: accounts.length > 0, count: 0};
  for (const field of fields) {
    const complete = accounts.length > 0 && accounts.every(part => part[field].complete);
    const known = accounts.reduce((sum, account) => sum + account[field].count, 0);
    result[field] = known || (complete ? 0 : null);
    result.complete &&= complete;
    result.count += known;
  }
  if (!result.complete && !result.count) result.count = null;
  return result;
}
