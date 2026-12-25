import assert from 'node:assert/strict';
import test from 'node:test';
import {preferredAdPerformance, testAdExclusions} from '../src/simple/anchor-ai-input.mjs';

const account = {company: 'orgalpha', accountId: '007'};
const statDate = '2026-12-09';
const at = Date.parse(statDate + 'T12:00:00+08:00');
const base = {...account, statDate, sampledAt: at, collectionStatus: 'ok'};
const reportGroup = (edition, rows, reportExtra = {}, groupExtra = {}) => ({status: 'ok', ...groupExtra,
  apiReports: {ad: {rows, dataTopic: edition === 'standard' ? 'STD_BASIC_DATA' : 'BASIC_DATA',
    idField: edition === 'standard' ? 'cdp_project_id' : 'cdp_promotion_id', ...reportExtra}}});
const browserGroup = (projects, extra = {}) => ({status: 'ok', projects, platformAt: at, capturedAt: at, ...extra});
const sources = (editionReports, browserEditions, apiExtra = {}, browserExtra = {}) => ({
  api: {...base, source: 'oceanengine-api', editionReports, ...apiExtra},
  browser: {...base, source: 'oceanengine-browser', browserEditions, ...browserExtra},
});
const preferred = (evidence, limit = 20, options = {}) => preferredAdPerformance(account, evidence, limit, {at, ...options});

test('按字段保留 API 的实测零，浏览器仅回填同一广告缺失或无效指标，转化独立', () => {
  const apiRows = [{id: '001', name: '保密项目', spendFen: 401, impressions: 1283, clicks: -5, conversions: 0,
    paid: 9, cookie: '保密原始数据'}, {id: '002', spendFen: 349, impressions: 1283, clicks: 60, conversions: 9},
  {id: '003', spendFen: '101', impressions: null, clicks: NaN, conversions: -1},
  {id: '004', spendFen: null, impressions: 0, clicks: 0, conversions: 0}];
  const browserRows = [{id: '001', name: '浏览器私密项目名', spendFen: 7200, impressions: 99, clicks: 60, paid: 8},
    {id: '003', spendFen: 125, impressions: 100, clicks: 2, conversions: 9, paid: 9},
    {id: '004', spendFen: 1, impressions: 100, clicks: 8, paid: 9}];
  const readings = sources({standard: reportGroup('standard', apiRows)}, {standard: browserGroup(browserRows)});
  const result = preferred(readings);
  assert.equal(result.statDate, statDate);
  assert.equal(result.timeBasis, 'stat_date_cumulative');
  assert.deepEqual(result.standard, [
    {id: '001', spendFen: 401, impressions: 1283, clicks: 60, conversions: 0, ctrPercent: null, cpcFen: null,
      cpmFen: 313, source: 'api', browserFallback: ['clicks']},
    {id: '002', spendFen: 349, impressions: 1283, clicks: 60, conversions: 9, ctrPercent: 4.68, cpcFen: 6,
      cpmFen: 272, source: 'api'},
    {id: '004', spendFen: 1, impressions: 0, clicks: 0, conversions: 0, ctrPercent: null, cpcFen: null,
      cpmFen: null, source: 'api', browserFallback: ['spendFen']},
    {id: '003', spendFen: 125, impressions: 100, clicks: 2, conversions: null, ctrPercent: 2, cpcFen: 63,
      cpmFen: 1250, source: 'browser', browserFallback: ['spendFen', 'impressions', 'clicks']},
  ]);
  assert.doesNotMatch(JSON.stringify(result), /保密|私密|\bpaid\b|cookie/u);
  assert.equal(readings.api.editionReports.standard.apiReports.ad.rows[0].clicks, -5);
  assert.equal(readings.browser.browserEditions.standard.projects[0].spendFen, 7200);
});

test('零消耗和未知消耗在限额前排除，建议候选优先取入选的 API 广告', () => {
  const positive = Array.from({length: 8}, (_, index) => ({id: String(index + 3), spendFen: index + 1,
    impressions: 0, clicks: 0, conversions: 0}));
  const apiRows = [{id: '1', spendFen: 0, conversions: 3}, {id: '2', spendFen: 0}, {id: '91', impressions: 2}, ...positive];
  const readings = sources({standard: reportGroup('standard', apiRows)}, {standard: browserGroup([
    {id: '90', spendFen: 900}, {id: '2', spendFen: 200}, {id: '3', name: '同一广告', spendFen: 200},
    {id: '010', spendFen: 1000}, {id: '91', clicks: 2}, {id: '92', spendFen: 0, clicks: 5},
  ])});
  const recorded = [];
  const options = {actionable: new Set(['1', '2', '91']), recordAd(frame, edition, row) { recorded.push([frame.source, edition, row.id]); }};
  const tight = preferred(readings, 1, options);
  assert.deepEqual(tight.standard.map(({id}) => id), ['3']);
  assert.deepEqual(recorded, [['oceanengine-api', 'standard', '3'], ['oceanengine-browser', 'standard', '3']]);
  recorded.length = 0;
  const all = preferred(readings, 12, options);
  assert.deepEqual(all.standard.map(({id, spendFen, source}) => [id, spendFen, source]), [
    ...positive.map(({id, spendFen}) => [id, spendFen, 'api']), ['90', 900, 'browser'], ['010', 1000, 'browser'],
  ]);
  assert.deepEqual(recorded.filter(([source]) => source === 'oceanengine-browser'), [
    ['oceanengine-browser', 'standard', '3'], ['oceanengine-browser', 'standard', '90'], ['oceanengine-browser', 'standard', '010'],
  ]);
  assert.deepEqual(recorded.filter(([source]) => source === 'oceanengine-api').map(([, , id]) => id), positive.map(row => row.id));
});

test('完整单位、父级、版别、日期及统计口径决定匹配，错来源不能补值', () => {
  const readings = sources({
    standard: reportGroup('standard', [{id: '021', spendFen: 1, impressions: null, clicks: 0}]),
    marketing: reportGroup('marketing', [
      {id: '021', projectId: '101', spendFen: 2, clicks: 1}, {id: '022', spendFen: 3, clicks: 1},
      {id: '023', spendFen: 4, clicks: 1}, {id: '024', spendFen: 5, clicks: 1}, {id: '025', spendFen: 6, clicks: 1},
      {id: '027', projectId: '101', clicks: 1},
    ]),
  }, {standard: browserGroup([{id: '21', spendFen: 1, impressions: 21}]), marketing: browserGroup([
    {id: '021', projectId: '102', impressions: 21}, {id: '022', company: 'orgbravo', impressions: 22},
    {id: '023', statDate: '2026-12-08', impressions: 23}, {id: '024', timeBasis: 'live_session', impressions: 24},
    {id: '025', edition: 'standard', impressions: 25}, {id: '026', entityType: 'project', spendFen: 26},
    {id: '027', projectId: '102', spendFen: 27},
  ])});
  const result = preferred(readings);
  assert.deepEqual(result.standard.map(({id, impressions}) => [id, impressions]), [['021', null], ['21', 21]]);
  assert.deepEqual(result.marketing.map(({id, impressions}) => [id, impressions]),
    [['021', null], ['022', null], ['023', null], ['024', null], ['025', null]]);
  assert.equal(result.marketing[0].projectId, '101');
  const wrongBrowser = {...readings, browser: {...readings.browser, accountId: '008'}};
  assert.deepEqual(preferred(wrongBrowser).standard.map(({id}) => id), ['021']);
  const priorApi = {...readings, api: {...readings.api, statDate: '2026-12-08'}};
  assert.deepEqual(preferred(priorApi).standard.map(({id}) => id), ['21']);
});

test('报表错误、错维度、重复和歧义只让可核实的浏览器字段兜底', () => {
  const browserRows = ['031', '032', '033', '034', '035', '036', '037'].map(id => ({id, spendFen: 100, clicks: 0}));
  browserRows.push({id: '036', spendFen: 200});
  const validPartial = sources({
    standard: reportGroup('standard', [
      {id: '031', spendFen: 31}, {id: '031', spendFen: 91}, {id: '032', spendFen: 32},
      {id: '033', advertiserId: '008', spendFen: 33}, {id: '034', idField: 'material_id', spendFen: 34},
      {id: '035', spendFen: 0}, {id: '036', spendFen: 36, clicks: 6}, {id: '037', materialId: '037', spendFen: 37},
    ], {ambiguousIds: ['032'], complete: false}, {status: 'partial', errors: {material: '只影响素材'}}),
    marketing: reportGroup('marketing', [{id: '031', spendFen: 31}], {idField: 'cdp_project_id'}),
  }, {standard: browserGroup(browserRows), marketing: browserGroup([{id: '031', spendFen: 140}])});
  const mapped = (ads) => Object.fromEntries(ads.map(({id, spendFen, clicks, source}) => [id, [spendFen, clicks, source]]));
  const result = preferred(validPartial);
  assert.deepEqual(mapped(result.standard), {
    '031': [100, 0, 'browser'], '032': [100, 0, 'browser'], '033': [100, 0, 'browser'], '034': [100, 0, 'browser'],
    '036': [36, 6, 'api'], '037': [100, 0, 'browser'],
  });
  assert.deepEqual(mapped(result.marketing), {'031': [140, null, 'browser']});
  for (const [reportExtra, groupExtra] of [[{error: '报表失败'}, {}], [{}, {errors: {ad: '广告失败'}}]]) {
    const failed = sources({standard: reportGroup('standard', [{id: '035', spendFen: 0}], reportExtra, groupExtra)},
      {standard: browserGroup(browserRows)});
    assert.deepEqual(mapped(preferred(failed).standard)['035'], [100, 0, 'browser']);
  }
});

test('过期或倒序的浏览器平台时间不参与补数，测试对象仍按本户本版剔除', () => {
  const apiRows = [{id: '91', spendFen: 3, impressions: 10}, {id: '92', spendFen: 2, impressions: 20}];
  const browserRows = [{id: '91', clicks: 5}, {id: '92', clicks: 9}];
  const exclusions = testAdExclusions({testExclusions: [{...account, standard: {projectIds: ['92']}, marketing: {blocked: true}}]}, account);
  for (const platformAt of [at - 360_000, at + 1]) {
    const evidence = sources({standard: reportGroup('standard', apiRows), marketing: reportGroup('marketing', apiRows)},
      {standard: browserGroup(browserRows, {platformAt})});
    const result = preferred(evidence, 10, {exclusions});
    assert.deepEqual(result.standard.map(({id, clicks}) => [id, clicks]), [['91', null]]);
    assert.deepEqual(result.marketing, []);
  }
  const evidence = sources({standard: reportGroup('standard', apiRows)},
    {standard: browserGroup(browserRows, {platformAt: null})});
  assert.equal(preferred(evidence).standard[0].clicks, 5);
});
