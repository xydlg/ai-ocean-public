import assert from 'node:assert/strict';
import test from 'node:test';
import {evidenceLifetimeMs} from '../src/dashboard/analysis-evidence.mjs';
import {normalizeTargetInventory} from '../src/dashboard/target-inventory.mjs';
import {modelTargetTasks} from '../src/simple/anchor-ai-target-tasks.mjs';

const statDate = '2026-12-09', at = Date.parse(`${statDate}T08:05:00+08:00`);
const accountId = '000900000000100000002', company = 'orgbravo';
const a = '0001009000000000000102', b = '0001009000000000000103', c = '0001009000000000000104';
const first = '0009009000000000000102', second = '0009009000000000000103', third = '0009009000000000000104';
const percent = {pricingMode: 'percent', rate: '5.5', parentBidFen: 10000, taskBidFen: 10550};
const absolute = {pricingMode: 'absolute', rate: null, parentBidFen: 10000, taskBidFen: 12000};
const audience = {regions: ['浙江'], genders: ['女'], ages: ['25–34']};
const budget = {mode: 'limited', amountFen: 120000};
const master = {complete: true, pagesRead: 1, pageSize: 100, issue: null};
const task = (id, projectId, options = {}) => ({id, projectId, page: 1, name: '本地任务名', status: '未生效', enabled: false, ...options});
const details = (row, settings) => ({...row, detail: {accountId, projectId: row.projectId, taskId: row.id,
  name: row.name, status: row.status, enabled: row.enabled, ...settings}});
const project = (id, targetTasks, extraReceipt) => ({id, page: 1, name: '本地项目名', targetTasks,
  targetTaskEvidence: {...master, total: targetTasks.length, ...extraReceipt}});

function browser(projects, inventoryPatch = {}) {
  const sampledAt = at - 5000;
  const inventory = normalizeTargetInventory({accountId, company, statDate, startedAt: sampledAt + 300,
    readAt: at - 3000, projectEvidence: {...master, total: projects.length}, projects, ...inventoryPatch},
  {accountId, statDate, startedAt: sampledAt}, at - 2000);
  return {accountId, company, statDate, sampledAt, completedAt: at - 1000, source: 'oceanengine-browser',
    collectionStatus: 'ok', inventory};
}

test('任务按盘点父项目输出，保留零消耗、缺失和独立计价证据，剔除原始回执文本', () => {
  const frame = browser([
    project(a, [details(task(first, a, {spendFen: 0}), {...percent, budget, audience})]),
    project(b, [details(task(second, b, {status: '进行中', enabled: true}), {...absolute, audience,
      budget: {mode: 'unlimited', amountFen: null}})]), project(c, []),
  ]);
  frame.browserEditions = {standard: {status: 'empty', projects: []}};
  frame.pendingEdition = 'marketing';
  delete frame.collectionStatus;
  const [raw] = frame.inventory.projects[0].targetTasks;
  raw.extra = 'cookie=do-not-send';
  raw.detail.extra = 'raw-money-transaction';
  raw.detail.audienceExtension = 'opaque-audience-path';
  frame.inventory.evidence.path = 'https://private.example/signed';
  const before = structuredClone(frame);
  const output = modelTargetTasks(frame, {at, projectIds: [a]});
  assert.deepEqual(output, {source: 'browser', edition: 'standard', statDate, readAt: at - 3000,
    timeBasis: 'stat_date_cumulative', complete: true, projectListComplete: true, projectCount: 3, projectsSampled: 3,
    targetTaskCount: 2, targetTasksSampled: 2, targetTasksWithSpend: 1, targetTasksWithPricing: 2,
    projects: [
      {projectId: a, complete: true, targetTaskCount: 1, targetTasks: [
        {id: first, enabled: false, status: '未生效', spendFen: 0, pricing: percent, budget, audience}]},
      {projectId: b, complete: true, targetTaskCount: 1, targetTasks: [
        {id: second, enabled: true, status: '进行中', spendFen: null, pricing: absolute,
          budget: {mode: 'unlimited', amountFen: null}, audience}]},
      {projectId: c, complete: true, targetTaskCount: 0, targetTasks: []},
    ]});
  assert.deepEqual(frame, before);
});

test('只有当日同户智擎浏览器范围可提供任务，拒绝跨日、错户、错企业、错误版别和时钟倒序', () => {
  const frame = browser([project(a, [task(first, a)])]);
  for (const override of [{source: 'oceanengine-api'}, {edition: 'legacy'}, {accountId: '1'}, {advertiserId: '1'},
    {company: 'orgalpha'}, {statDate: '2026-12-08'}, {timeZone: 'UTC'}, {readAt: at + 1},
    {readAt: frame.completedAt + 1}, {startedAt: frame.sampledAt - 1}, {error: '页面错误'}]) {
    assert.equal(modelTargetTasks({...frame, inventory: {...frame.inventory, ...override}}, {at}), null, JSON.stringify(override));
  }
  assert.equal(modelTargetTasks({...frame, source: 'oceanengine-api'}, {at}), null);
  assert.equal(modelTargetTasks({...frame, collectionStatus: 'error'}, {at}), null);
  assert.equal(modelTargetTasks(frame, {at: frame.sampledAt + evidenceLifetimeMs}), null);
  assert.equal(modelTargetTasks({...frame, sampledAt: Date.parse('2026-12-08T23:59:59+08:00')}, {at}), null);
  assert.equal(modelTargetTasks(frame, {at: NaN}), null);
});

test('明确零任务、名单部分核实和缺回执分别显示，缺失预算及消耗保持未知', () => {
  const frame = browser([project(a, [task(first, a, {spendFen: 0})],
    {total: 2, pageSize: 1, complete: false, issue: '尾页未核实'}),
  project(b, [], {total: null, pageSize: null, pagesRead: 0, complete: false}), project(c, [])]);
  const output = modelTargetTasks(frame, {at});
  assert.deepEqual([output.complete, output.projectListComplete, output.projectCount, output.targetTaskCount], [false, true, 3, 1]);
  assert.deepEqual(output.projects.map(p => [p.projectId, p.complete, p.targetTaskCount]), [[a, false, 1], [b, false, null], [c, true, 0]]);
  assert.deepEqual(output.projects[0].targetTasks[0],
    {id: first, enabled: false, status: '未生效', spendFen: 0, pricing: null, budget: null, audience: null});
  const zero = modelTargetTasks(browser([]), {at});
  assert.deepEqual([zero.complete, zero.projectCount, zero.targetTaskCount], [true, 0, 0]);
  const unverifiable = browser([project(a, [])]);
  unverifiable.inventory.projects[0].targetTaskEvidence.pagesRead = 0;
  const waiting = modelTargetTasks(unverifiable, {at});
  assert.deepEqual([waiting.complete, waiting.targetTaskCount, waiting.projects[0].targetTaskCount], [false, null, null]);
});

test('同一任务跨父项目重复、父项目冒用、非智擎和非定向任务均不进入任务明细', () => {
  const frame = browser([project(a, [task(first, a), task(second, a), task('123', a), task('124', a)]),
    project(b, [task(first, b), task(third, b)])]);
  const other = frame.inventory.projects[0].targetTasks;
  other[1].projectId = b;
  other[2].edition = 'legacy';
  other[3].materialId = '333';
  const output = modelTargetTasks(frame, {at});
  assert.equal(output.complete, false);
  assert.equal(output.targetTaskCount, 1);
  assert.deepEqual(output.projects.map(p => [p.projectId, p.targetTasks.map(t => t.id), p.targetTaskCount, p.complete]),
    [[b, [third], 1, false], [a, [], null, false]]);
  frame.inventory.projects[0].id = b;
  const duplicateParent = modelTargetTasks(frame, {at});
  assert.deepEqual([duplicateParent.projectCount, duplicateParent.targetTaskCount, duplicateParent.projects], [null, null, []]);
});

test('可用核价独立于任务消耗和表单辅助设置，争议和失去归属的详情不外送', () => {
  const row = details(task(first, a, {spendFen: 10}), {...percent, budget, audience});
  row.pricing = {...row.detail};
  const frame = browser([project(a, [row]), project(b, [], {complete: false, pagesRead: 0, total: null})]);
  const [raw] = frame.inventory.projects[0].targetTasks;
  const query = () => modelTargetTasks(frame, {at}).projects[0].targetTasks[0];
  assert.deepEqual(query().pricing, percent);
  raw.detail.audience.regions = ['person@example.com'];
  raw.detail.budget = {mode: 'limited', amountFen: -1};
  raw.status = 'token=https://internal.example';
  assert.deepEqual(query(), {id: first, enabled: false, status: null, spendFen: 10, pricing: percent, budget: null, audience: null});
  raw.detail = {...raw.detail, ...absolute};
  assert.equal(query().pricing, null);
  raw.detail = {...raw.detail, ...percent, projectId: b};
  assert.deepEqual(query().pricing, percent);
  frame.inventory.evidence.detailScopeIssue = '重开时未核实父项目';
  assert.deepEqual(query(), {id: first, enabled: false, status: null, spendFen: 10, pricing: percent, budget: null, audience: null});
  delete raw.pricing;
  assert.equal(query().pricing, null);
});

test('同一任务可独立核实预算或定向，缺另一组设置时保留已核证据', () => {
  const row = details(task(first, a), {...percent, budget});
  row.pricing = row.detail;
  const frame = browser([project(a, [row, details(task(second, a), {...absolute, audience})])]);
  const [budgetOnly, audienceOnly] = modelTargetTasks(frame, {at}).projects[0].targetTasks;
  assert.deepEqual([budgetOnly.pricing, budgetOnly.budget, budgetOnly.audience], [percent, budget, null]);
  assert.deepEqual([audienceOnly.pricing, audienceOnly.budget, audienceOnly.audience], [absolute, null, audience]);
});

test('模型裁剪为已核任务保留父项目名额，统计实际送入条数并独立排除测试项目', () => {
  const frame = browser([project(c, []), project(b, [task('20', b), task('21', b)]),
    project(a, [task('10', a), task('11', a), task('12', a)])]);
  const output = modelTargetTasks(frame, {at, limit: 2, projectIds: [a, c]});
  assert.deepEqual(output.projects.map(p => [p.projectId, p.targetTaskCount, p.targetTasks.map(t => t.id)]),
    [[a, 3, ['10']], [b, 2, ['20']]]);
  assert.deepEqual([output.complete, output.projectCount, output.projectsSampled, output.targetTaskCount, output.targetTasksSampled],
    [true, 3, 2, 5, 2]);
  const exclusions = {projectIds: new Set([a, b])};
  const filtered = modelTargetTasks(frame, {at, limit: 1, exclusions});
  assert.deepEqual([filtered.targetTaskCount, filtered.projects, filtered.complete],
    [0, [{projectId: c, complete: true, targetTaskCount: 0, targetTasks: []}], true]);
  assert.equal(modelTargetTasks(frame, {at, exclusions: {...exclusions, blocked: true}}), null);
});

test('较长的已核地域清单附实际维度条数，已核验的零溢价仍保留', () => {
  const regions = ['北京', '上海', '浙江', '江苏', '安徽', '江西', '福建', '山东', '河南'];
  const zero = {pricingMode: 'percent', rate: '0', parentBidFen: 10000, taskBidFen: 10000};
  const frame = browser([project(a, [details(task(first, a), {...zero, audience: {...audience, regions}})])]);
  const [result] = modelTargetTasks(frame, {at}).projects[0].targetTasks;
  assert.deepEqual(result.pricing, zero);
  assert.equal(result.audience.regions.length, 8);
  assert.deepEqual(result.audienceCounts, {regions: 9, genders: 1, ages: 1});
});
