// Model-facing projections. Platform observations used by the switch verifier stay untouched.
import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {browserAdsFor, comparableBrowserRows, priorBrowserRows} from './anchor-ai-input.mjs';

const editions = ['standard', 'marketing'];
const counters = ['spendFen', 'impressions', 'clicks', 'conversions'];

function apiWindowSample(performance, frame, edition) {
  const group = frame?.editionReports?.[edition];
  const report = group?.apiReports?.ad;
  const rows = performance?.[edition].filter(row => row.source === 'api');
  if (!report || !rows?.length) return null;
  return {statDate: frame.statDate, at: group.adReadAt ?? frame.sampledAt,
    idField: report.idField, dataTopic: report.dataTopic, rows: new Map(rows.map(row => [row.id, row]))};
}

function compareApi(previous, current, at) {
  if (!previous || !current || previous.statDate !== current.statDate || previous.at >= current.at ||
      at - previous.at >= evidenceLifetimeMs || previous.idField !== current.idField ||
      previous.dataTopic !== current.dataTopic) return new Map();
  const rows = new Map();
  for (const [id, row] of current.rows) {
    const before = previous.rows.get(id);
    if (!before || before.projectId !== row.projectId) continue;
    const delta = {};
    for (const field of counters) {
      if (before.browserFallback?.includes(field) || row.browserFallback?.includes(field)) continue;
      if (row[field] != null && before[field] != null && row[field] >= before[field]) delta[field] = row[field] - before[field];
    }
    if (Object.keys(delta).length) rows.set(id, delta);
  }
  return rows;
}

function browserWindowSample(browser, rawBrowser, performance, edition, at) {
  const sample = priorBrowserRows(browser, edition, at);
  if (!sample || !performance) return null;
  const observed = browserAdsFor(rawBrowser, edition, at);
  const selected = new Map(performance[edition].map(row => [row.id, row]));
  sample.projects = sample.projects.filter(row => {
    const ad = selected.get(row.id);
    return observed.get(row.id) && ad && (ad.projectId == null || ad.projectId === row.projectId);
  });
  return sample.projects.length ? sample : null;
}

function adWindows(previous, apiSample, browserSample, at) {
  const windows = [];
  const api = compareApi(previous?.api, apiSample, at);
  if (api.size) windows.push({source: 'api', from: previous.api.at, to: apiSample.at,
    rows: [...api].map(([id, fields]) => ({id, ...fields}))});
  const comparable = comparableBrowserRows(previous?.browser, browserSample, at);
  if (!comparable) return windows;
  const current = new Map(browserSample.projects.map(row => [row.id, row]));
  const rows = [];
  for (const prior of comparable.projects) {
    const delta = {};
    for (const field of ['spendFen', 'impressions', 'clicks']) {
      if (prior[field] != null && api.get(prior.id)?.[field] == null) delta[field] = current.get(prior.id)[field] - prior[field];
    }
    if (Object.keys(delta).length) rows.push({id: prior.id, ...delta});
  }
  if (rows.length) windows.push({source: 'browser', from: comparable.platformAt, to: browserSample.platformAt, rows});
  return windows;
}

export function modelReadings({api, browser, rawApi, rawBrowser, performance, previous, at}) {
  const next = {}, windows = {};
  for (const edition of editions) {
    const apiSample = apiWindowSample(performance, rawApi, edition);
    const browserSample = browserWindowSample(browser, rawBrowser, performance, edition, at);
    next[edition] = {api: apiSample, browser: browserSample};
    const observations = adWindows(previous?.[edition], apiSample, browserSample, at);
    if (observations.length) windows[edition] = observations;

    // Keep API report coverage and browser settings/materials. All current ad metrics
    // in the request come from the single per-edition performance list.
    const apiAd = api?.editionReports[edition]?.apiReports.ad;
    if (apiAd) {
      delete apiAd.rows;
      apiAd.modelRows = apiSample?.rows.size ?? 0;
    }
    const group = browser?.browserEditions[edition];
    if (group) for (const project of group.projects) {
      delete project.spendFen;
      delete project.impressions;
      delete project.clicks;
    }
  }
  return {next, windows: Object.keys(windows).length ? windows : null};
}
