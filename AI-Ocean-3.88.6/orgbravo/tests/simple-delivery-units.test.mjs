import assert from 'node:assert/strict';
import test from 'node:test';
import {accountDeliveryUnits, totalDeliveryUnits} from '../src/simple/delivery-units.mjs';

const now = Date.parse('2026-12-09T02:00:00+08:00');
const day = '2026-12-09', account = {company: 'orgalpha', accountId: '101'};
const ad = (id, spendFen) => ({id, spendFen});
const group = projects => ({projects, projectCount: projects.length, spendFilterMinFen: 10, status: 'ok'});
const report = (edition, rows) => ({status: 'ok', apiReports: {ad: {complete: true, total: rows.length, rows,
  idField: edition === 'standard' ? 'cdp_project_id' : 'cdp_promotion_id',
  dataTopic: edition === 'standard' ? 'STD_BASIC_DATA' : 'BASIC_DATA'}}});
const scope = (source, target) => ({...target, source, sampledAt: now - 10, completedAt: now, statDate: day});
function readings(target = account) {
  return {api: {data: {...scope('oceanengine-api', target), editionReports: {
    standard: report('standard', [ad('111', 11), ad('112', 10)]), marketing: report('marketing', [ad('111', 11)]),
  }}}, browser: {data: {...scope('oceanengine-browser', target), browserEditions: {
    standard: group([ad('111', 11), ad('112', 10)]), marketing: group([ad('111', 11)]),
  }, inventory: {complete: true, projectCount: 2, targetTaskCount: 3, projects: [
    {id: '111', targetTasks: [ad('501', 11), ad('502', 10)]},
    {id: '112', targetTasks: [ad('503', 0)]},
  ]}}}};
}
const tally = (lanes, target = account) => accountDeliveryUnits(target, lanes, day, now);
const one = lanes => totalDeliveryUnits([tally(lanes)]);

test('按北京时间当日和各自消耗严格大于十分计：跨来源只算一次，跨版及跨户分别计', () => {
  const second = {...account, accountId: '102'};
  assert.deepEqual(totalDeliveryUnits([tally(readings()), tally(readings(second), second)]),
    {complete: true, count: 6, standardProjects: 2, marketingUnits: 2, targetTasks: 2});
});

test('缺少任务消耗只计已知下限，项目消耗和任务定价都不能替代', () => {
  const lanes = readings();
  lanes.browser.data.inventory.projects[0].targetTasks = [{id: '501', pricing: {taskBidFen: 3000}}, ad('502', 10)];
  assert.deepEqual(one(lanes), {complete: false, count: 2, standardProjects: 1, marketingUnits: 1, targetTasks: null});
  lanes.browser.data = {...lanes.browser.data, inventory: {complete: true, projectCount: 0, targetTaskCount: 0, projects: []}};
  assert.deepEqual(one(lanes), {complete: true, count: 2, standardProjects: 1, marketingUnits: 1, targetTasks: 0});
});

test('有效完整空列表记零，未绑定、错户、跨日、仅有失败来源时留空', () => {
  const lanes = readings();
  lanes.api.data = null;
  lanes.browser.data.browserEditions = {standard: group([]), marketing: group([])};
  lanes.browser.data.inventory = {complete: true, projectCount: 0, targetTaskCount: 0, projects: []};
  assert.deepEqual(one(lanes), {complete: true, count: 0, standardProjects: 0, marketingUnits: 0, targetTasks: 0});
  const unavailable = {complete: false, count: null, standardProjects: null, marketingUnits: null, targetTasks: null};
  assert.deepEqual(totalDeliveryUnits([]), unavailable);
  for (const change of [{accountId: '102'}, {statDate: '2026-12-08'}, {source: 'other'}, {collectionStatus: 'error'}]) {
    assert.deepEqual(one({...lanes, browser: {data: {...lanes.browser.data, ...change}}}), unavailable);
  }
});

test('各户按版合并，更新的单元读数覆盖旧值，多源重复及错父任务不能增加总数', () => {
  const lanes = readings();
  lanes.api.data.editionReports.marketing.adReadAt = now - 5;
  lanes.browser.data.browserEditions.marketing = group([ad('111', 10), ad('115', 25)]);
  lanes.browser.data.inventory.projects[1].targetTasks = [ad('501', 11)];
  assert.deepEqual(one(lanes), {complete: false, count: 2, standardProjects: 1, marketingUnits: 1, targetTasks: null});
});

test('错维度、错户行和范围不足的筛选不冒充整户，旧读数只作下限', () => {
  const lanes = readings();
  lanes.api.data.editionReports.marketing.apiReports.ad.idField = 'cdp_project_id';
  lanes.browser.data.browserEditions.marketing = {...group([{...ad('113', 100), accountId: '102'}]), spendFilterMinFen: 100};
  lanes.browser.stale = true;
  assert.deepEqual(one(lanes), {complete: false, count: 2, standardProjects: 1, marketingUnits: null, targetTasks: 1});
});

test('较新完整列表取代旧清单，较新的部分列表只补充已读行，同时矛盾不猜下限', () => {
  for (const [lag, status, count, complete] of [[1, 'ok', 1, true], [1, 'partial', 2, false], [0, 'ok', null, false]]) {
    const lanes = readings();
    lanes.api.data.editionReports.marketing.adReadAt = now - lag;
    lanes.browser.data.browserEditions.marketing = {...group([ad('120', 12)]), status};
    const result = one(lanes);
    assert.equal(result.marketingUnits, count);
    assert.equal(result.complete, complete);
  }
});

test('未来及跨北京统计日的广告读数不能覆盖有效同日采样', () => {
  for (const at of [now + 1, now - 3 * 3_600_000]) {
    const lanes = readings();
    lanes.api.data.editionReports.standard.adReadAt = at;
    lanes.api.data.editionReports.standard.apiReports.ad.rows[0].spendFen = 0;
    lanes.browser.data.browserEditions.marketing.platformAt = at;
    lanes.browser.data.browserEditions.marketing.projects[0].spendFen = 0;
    assert.deepEqual(one(lanes), {complete: true, count: 3, standardProjects: 1, marketingUnits: 1, targetTasks: 1});
  }
});
