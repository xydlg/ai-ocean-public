import assert from 'node:assert/strict';
import {createDataSources} from '../../src/simple/data.mjs';

export async function switchReadings({scope, projectId, at, enabled = true, spendFen = 3100,
  impressions = 150, clicks = 6, conversions = 0, approximateMaterials = false}) {
  const statDate = new Date(at + 8 * 3600_000).toISOString().slice(0, 10);
  const platformMinute = new Date(at + 8 * 3600_000).toISOString();
  const updated = platformMinute.slice(5, 10) + ' ' + platformMinute.slice(11, 16) + '更新';
  const {accountId, company} = scope;
  const client = {
    checkSharedAccounts: async ids => ids.length === 1 && ids[0] === accountId,
    readReportRange: async () => ({days: [{date: statDate}], totals: {spendFen, impressions, clicks}}),
    readReportDetails: async ({level, page, edition}) => {
      const standard = edition === 'standard';
      const rows = standard ? [{id: projectId, spendFen, impressions, clicks, conversions}] : [];
      return {level, page, pageSize: 20, rows, total: rows.length,
        idField: standard ? 'cdp_project_id' : 'cdp_promotion_id', dataTopic: standard ? 'STD_BASIC_DATA' : 'BASIC_DATA'};
    },
  };
  const raw = {accountId, day: statDate, updated, capturedAt: new Date(at).toISOString(), fullData: true,
    spendFilterMinFen: 10, listUpdates: [updated], pageUpdates: [{page: 1, updated}], stats: {projectPages: 1},
    projects: [{id: projectId, name: '夹具智擎项目', projectPage: 1, switchOn: enabled, spend: spendFen / 100,
      impr: impressions, clicks, materialCount: 1, materials: [{id: '6001', name: '素材', spend: 3, impr: 20, clicks: 2, pay: 2}],
      ...(approximateMaterials && {materialAccuracy: 'approximate', materialIssue: '素材明细消耗与平台汇总差一分'})}]};
  const platform = {
    captureInventory: async () => ({accountId, statDate, complete: true, projects: []}),
    async capture({browserEdition, includePayments, includeMaterialPayments}) {
      assert.equal(includePayments, false);
      assert.equal(includeMaterialPayments, true);
      if (browserEdition === 'zhiqing') return raw;
      return {accountId, edition: '旧版', date: statDate, fullData: true, spendFilterMinFen: 10,
        totalCount: 0, summary: {spend: 0, shows: 0, clicks: 0}, units: []};
    },
  };
  const sources = createDataSources({clients: {[company]: client}, platform, clock: () => at, liveSessionFile: ''});
  try {
    const [api, browser] = await Promise.all([sources.captureApi(scope), sources.captureBrowser(scope)]);
    return {...scope, api, browser};
  } finally {
    sources.close();
  }
}
