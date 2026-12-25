import assert from 'node:assert/strict';
import test from 'node:test';
import {apiEvidence, browserEvidence} from '../src/simple/anchor-ai-input.mjs';
import {preferSupportingMetrics} from '../src/simple/anchor-ai-supporting-metrics.mjs';

const statDate = '2026-12-09';
const at = Date.parse(`${statDate}T12:00:15+08:00`);
const owner = {company: 'orgalpha', accountId: '000060123'};
const common = {...owner, statDate, sampledAt: at - 10_000, collectionStatus: 'ok'};
const metric = (spendFen, impressions, clicks, conversions) => ({spendFen, impressions, clicks, conversions});
const row = (id, values, scope = {}) => ({id, ...values, ...scope});

function apiFrame(editionReports) {
  return {...common, source: 'oceanengine-api', editionReports};
}

function browserFrame(browserEditions) {
  return {...common, source: 'oceanengine-browser', browserEditions};
}

function browserGroup({projects = [], ...overrides} = {}) {
  return {status: 'ok', statDate, capturedAt: at, platformAt: at - 2_000, spendFilterMinFen: 0,
    projectCount: projects.length, projects, ...overrides};
}

function reports(edition, rows, overrides = {}) {
  return {status: 'ok', materialReadAt: at - 400, apiReports: {material: {idField: 'material_id',
    dataTopic: edition === 'standard' ? 'STD_MATERIAL_DATA' : 'MATERIAL_DATA',
    rows, total: rows.length, complete: true, ...overrides}}};
}

function projections(rawApi, rawBrowser, {limit = 20, exclusions = {}} = {}) {
  const actionable = new Set();
  const api = apiEvidence(rawApi, limit, actionable, exclusions);
  const browser = browserEvidence(rawBrowser, limit, actionable, exclusions);
  preferSupportingMetrics(rawApi, api, browser, exclusions, at);
  return {api: api?.editionReports, browser: browser?.browserEditions};
}

test('账户日报的 API 零值有效，浏览器只可补已核实全户的同日报表字段', () => {
  const rawApi = apiFrame({standard: {status: 'ok', dailyReadAt: at, dailyDataTopic: 'STD_BASIC_DATA',
    totals: metric(0, null, 0, 0)}, marketing: {status: 'ok', totals: metric(null, 120, 4, 2)}});
  const standardMetrics = metric(920, 510, 17), marketingMetrics = metric(310, 68, 3);
  const rawBrowser = browserFrame({standard: browserGroup({...standardMetrics, projects: [row('001', standardMetrics)]}),
    marketing: browserGroup({spendFilterMinFen: 10, ...marketingMetrics, projects: [row('002', marketingMetrics)]})});
  const originalApi = structuredClone(rawApi), originalBrowser = structuredClone(rawBrowser);
  const {api, browser} = projections(rawApi, rawBrowser);

  assert.partialDeepStrictEqual(api.standard.totals, {...metric(0, 510, 0, 0),
    apiFields: ['spendFen', 'clicks', 'conversions'], browserFallback: ['impressions'],
    ctrPercent: null, cpcFen: null, cpmFen: null});
  assert.equal(Object.hasOwn(browser.standard, 'impressions'), false);
  assert.partialDeepStrictEqual(api.marketing.totals, metric(null, 120, 4, 2));
  assert.equal(browser.marketing.totalsScope, 'browser_list');
  assert.equal(browser.marketing.spendFen, 310);
  assert.deepEqual(rawApi, originalApi);
  assert.deepEqual(rawBrowser, originalBrowser);
});

test('失败或范围不符的账户日报不会把残留值送进模型', () => {
  const rawApi = apiFrame({standard: {status: 'partial', errors: {daily: '读取账户日报失败'}, totals: metric(999, 900, 90, 9)},
    marketing: {status: 'ok', totals: {...metric(887, 888, 88, 8), accountId: '000077'}}});
  const standardMetrics = metric(70, 15, 2), marketingMetrics = metric(81, 16, 3);
  const rawBrowser = browserFrame({standard: browserGroup({...standardMetrics, projects: [row('001', standardMetrics)]}),
    marketing: browserGroup({platformAt: Date.parse('2026-12-08T23:59:55+08:00'), ...marketingMetrics,
      projects: [row('002', marketingMetrics)]})});
  const {api, browser} = projections(rawApi, rawBrowser);

  assert.equal(api.standard.totals, null);
  assert.equal(api.marketing.totals, null);
  assert.equal(browser.standard.totalsScope, 'account');
  assert.equal(browser.standard.spendFen, 70);
  assert.equal(browser.marketing.totalsScope, 'browser_list');
});

test('API 素材只有证明同版同一父广告后才跟浏览器合并，保留素材归因付费', () => {
  const materialId = '0009007200000071';
  const accountMaterialId = '0009007200000072';
  const differentParentId = '0009007200000073';
  const standard = reports('standard', [
    row(materialId, metric(0, null, 0, 0), {projectId: '00001'}),
    row(accountMaterialId, metric(891, 37, 4, 7)),
    row(differentParentId, metric(752, 36, 3, 6), {projectId: '00003'}),
  ]);
  const marketing = reports('marketing', [row(materialId, metric(29, 789, 15, 1), {promotionId: '00001', projectId: '00012'})],
    {parentField: 'cdp_promotion_id', promotionId: '00001'});
  const rawApi = apiFrame({standard, marketing});
  const rawBrowser = browserFrame({standard: browserGroup({projects: [
    {id: '00001', materials: [row(materialId, metric(151, 100, 11), {paid: 2}),
      row(accountMaterialId, metric(42, 4, 2), {paid: 1}), row(differentParentId, metric(49, 9, 1), {paid: 3})]},
    {id: '00002', materials: [row(materialId, metric(812, 78, 9), {paid: 4})]},
  ]}), marketing: browserGroup({projects: [
    {id: '00001', projectId: '00012', materials: [row(materialId, metric(70, 180, 16), {paid: 5})]},
  ]})});
  const {api, browser} = projections(rawApi, rawBrowser);
  const [matched, accountOnly, otherParent] = browser.standard.projects[0].materials;
  assert.partialDeepStrictEqual(matched, {...metric(0, 100, 0, 0), paid: 2,
    apiFields: ['spendFen', 'clicks', 'conversions'], browserFallback: ['impressions']});
  assert.deepEqual([accountOnly.spendFen, otherParent.spendFen, browser.standard.projects[1].materials[0].spendFen], [42, 49, 812]);
  assert.partialDeepStrictEqual(browser.marketing.projects[0].materials[0], {...metric(29, 789, 15, 1), paid: 5});
  assert.partialDeepStrictEqual(api.standard.apiReports.material, {modelRows: 3, mergedRows: 1, rows: [
    {id: accountMaterialId, scope: 'account', spendFen: 891},
    {id: differentParentId, scope: 'ad', projectId: '00003', spendFen: 752},
  ]});
  assert.deepEqual(api.marketing.apiReports.material.rows, []);
});

test('不采信素材明细读错、层级不明或重号的 API 行，保留同广告浏览器读数', () => {
  const rawApi = apiFrame({standard: reports('standard', [row('00811', metric(913, 91, 9, 9), {projectId: '001'})]),
    marketing: reports('marketing', [
      row('00811', metric(132, 13, 1, 1), {promotionId: '002'}),
      row('00811', metric(213, 17, 2, 1), {promotionId: '002'}),
      row('00812', metric(144, 14, 1, 1), {promotionId: '002'}),
      row('00813', metric(155, 15, 1, 1), {promotionId: '002', idField: 'cdp_promotion_id'}),
      row('00814', metric(166, 16, 1, 1), {promotionId: '002', statDate: '2026-12-08'}),
    ], {complete: false, ambiguousIds: ['00812']})});
  Object.assign(rawApi.editionReports.standard, {status: 'partial', errors: {material: '素材翻页失败'}});
  const material = id => row(id, metric(40, 10, 1), {paid: 3});
  const rawBrowser = browserFrame({standard: browserGroup({projects: [{id: '001', materials: [material('00811')]}]}),
    marketing: browserGroup({projects: [{id: '002', projectId: '001', materials: ['00811', '00812', '00813', '00814'].map(material)}]})});
  const {api, browser} = projections(rawApi, rawBrowser);
  for (const edition of ['standard', 'marketing']) {
    assert.deepEqual(api[edition].apiReports.material.rows, []);
    assert.equal(api[edition].apiReports.material.modelRows, 0);
    assert.equal(api[edition].apiReports.material.complete, false);
    assert.ok(browser[edition].projects[0].materials.every(row => row.spendFen === 40 && row.paid === 3));
  }
});

test('已入选的浏览器素材从原 API 报表匹配，API 投影行数不触发错误兜底', () => {
  const rawApi = apiFrame({marketing: reports('marketing', [row('00117', metric(250, 56, 4, 1)),
    row('00118', metric(33, 8, 0, 0), {promotionId: '003', projectId: '009'}),
    row('00119', metric(220, 55, 3, 1))])});
  const rawBrowser = browserFrame({marketing: browserGroup({projects: [{id: '003', projectId: '009', materials: [
    row('00118', metric(110, 21, 1), {paid: 2}), row('00119', metric(113, 22, 3), {paid: 1}),
  ]}]})});
  const {api, browser} = projections(rawApi, rawBrowser, {limit: 1});
  const [matched, accountOnly] = browser.marketing.projects[0].materials;
  assert.partialDeepStrictEqual(matched, {...metric(33, 8, 0, 0), paid: 2});
  assert.equal(accountOnly.spendFen, 113);
  assert.deepEqual(api.marketing.apiReports.material.rows.map(row => row.id), ['00117']);
  assert.equal(api.marketing.apiReports.material.modelRows, 2);
});
