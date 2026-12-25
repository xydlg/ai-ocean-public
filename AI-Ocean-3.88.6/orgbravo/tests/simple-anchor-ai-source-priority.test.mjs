import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import test from 'node:test';
import {normalizeTargetInventory} from '../src/dashboard/target-inventory.mjs';
import {createAnchorAI} from '../src/simple/anchor-ai.mjs';
import {analysisInterval} from '../src/simple/modes.mjs';
import {rawStandard} from '../src/simple/switch-observation.mjs';

const statDate = '2026-12-09';
const at = Date.parse(`${statDate}T00:00:15+08:00`);
const first = {company: 'orgbravo', accountId: '00000000000000000501'};
const second = {company: 'orgalpha', accountId: '00000000000000000502'};
const sharedId = '0009007199254740993';
const zeroId = '0009007199254740994';
const fallbackId = '0009007199254740995';
const taskId = '0009007199254740996';
const apiZeroId = '0009007199254740997';
const browserZeroId = '0009007199254740998';
const unknownSpendId = '0009007199254740999';
const zeroProjectTaskId = '0009007199254741000';
const zeroProjectMaterialId = '0009007199254741001';

function apiFrame(scope, {standard = [], marketing = [], now = at, day = statDate} = {}) {
  const group = (rows, idField, dataTopic) => ({status: rows.length ? 'ok' : 'empty',
    apiReports: {ad: {rows, total: rows.length, complete: true, idField, dataTopic}}});
  return {...scope, source: 'oceanengine-api', statDate: day, sampledAt: now - 10_000, collectionStatus: 'ok',
    editionReports: {
      standard: group(standard, 'cdp_project_id', 'STD_BASIC_DATA'),
      marketing: group(marketing, 'cdp_promotion_id', 'BASIC_DATA'),
    }};
}

function browserFrame(scope, {standard = [], marketing = [], inventory, now = at, withSwitchReceipt = false} = {}) {
  const platformAt = Math.floor(now / 60_000) * 60_000;
  const group = projects => ({statDate, status: projects.length ? 'ok' : 'empty', projects,
    projectCount: projects.length, platformAt, capturedAt: now});
  const frame = {...scope, source: 'oceanengine-browser', statDate, sampledAt: inventory?.startedAt ?? now,
    completedAt: now, collectionStatus: 'ok',
    browserEditions: {standard: group(standard), marketing: group(marketing)}, inventory};
  if (withSwitchReceipt) {
    const spendFilterMinFen = 10;
    const minute = new Date(now + 8 * 3_600_000).toISOString().slice(11, 16);
    const updated = `${statDate.slice(5)} ${minute}更新`;
    frame.browserEditions.standard.spendFilterMinFen = spendFilterMinFen;
    Object.defineProperty(frame, rawStandard, {value: {...scope, day: statDate, capturedAt: new Date(now).toISOString(),
      updated, fullData: true, spendFilterMinFen, pageUpdates: [{page: 1, updated}], stats: {projectPages: 1},
      projects: standard.map(({id, enabled, spendFen, impressions, clicks}) => ({id, switchOn: enabled,
        spend: spendFen / 100, impr: impressions, clicks}))}});
  }
  return frame;
}

function inventoryFor(scope, now = at, zeroProjectId) {
  const page = total => ({total, pageSize: 20, pagesRead: 1, complete: true, issue: null});
  const pricing = {pricingMode: 'percent', rate: '0', parentBidFen: 800, taskBidFen: 800};
  const task = {id: taskId, page: 1, projectId: sharedId, name: '离线定向任务', status: '进行中', enabled: true,
    spendFen: 0, detail: null};
  task.pricing = {...pricing, accountId: scope.accountId, projectId: sharedId, taskId,
    name: task.name, status: task.status, enabled: task.enabled};
  const startedAt = now - 500;
  const projects = [{id: sharedId, page: 1, name: '离线项目', targetTaskEvidence: page(1), targetTasks: [task]}];
  if (zeroProjectId) projects.push({id: zeroProjectId, page: 1, name: '零消耗项目', targetTaskEvidence: page(1),
    targetTasks: [{id: zeroProjectTaskId, page: 1, projectId: zeroProjectId, spendFen: 100, enabled: true}]});
  return normalizeTargetInventory({...scope, statDate, startedAt, readAt: now, projectEvidence: page(projects.length), projects},
  {...scope, statDate, startedAt}, now);
}

function recommendation(edition, adId) {
  return {...first, edition, adId, suggestion: '按本广告本日读数继续观察。'};
}

function decision(projectId) {
  return {...first, projectId, action: 'pause', reason: '观察本项目的消耗与点击。'};
}

function fixture(t, {accountsAt, openingProjects = [], respond}) {
  const id = 'fixture-anchor';
  let now = at, tick;
  const context = {id, accounts: accountsAt(now), activeSession: {id: 'fixture-session', startedAt: at - 60_000},
    managedPolicy: {allowEnable: false, allowPause: true}, openingProjects};
  const calls = [], writes = [];
  const control = {
    async open(owner, grant, createdAt) { return {...owner, ...grant, createdAt}; },
    async record(grant, browser) {
      assert.equal(browser.accountId, grant.accountId);
      return {roundId: `fixture-${now}`, expiresAt: now + analysisInterval, switchProjects: grant.projectIds};
    },
    async apply(request) {
      writes.push(request.decision);
      assert.equal(request.checkAllowed(), true);
      assert.equal(await request.checkReportAccess(request.signal), true);
      return {status: 'verified', observed: false};
    },
    async release() {},
    close() {},
  };
  const engine = createAnchorAI({id, control, clock: () => now, getContext: () => context, getModel: () => 'offline',
    checkAccess: ({company, accountId}) => context.accounts.some(row => row.company === company && row.accountId === accountId),
    schedule(callback) { tick = callback; return callback; },
    unschedule(callback) { if (tick === callback) tick = null; },
    ai: {analyze(request) {
      const input = JSON.parse(request.input);
      calls.push({input, request});
      return respond?.(input.mode, calls.length) ?? {summary: '离线分析读数', decisions: []};
    }},
  });
  t.after(() => engine.close());

  async function finish(previousCount) {
    for (let index = 0; index < 20 && engine.state().running; index++) await setImmediate();
    const state = engine.state();
    assert.equal(state.running, false);
    assert.equal(calls.length, previousCount + 1, state.error ?? '本轮需发送一次模型请求');
    return {...calls.at(-1), state};
  }

  return {writes, async start(mode) {
    const previousCount = calls.length;
    await engine.setMode({mode});
    return finish(previousCount);
  }, async advance() {
    const previousCount = calls.length;
    now += analysisInterval;
    context.accounts = accountsAt(now);
    assert.equal(typeof tick, 'function');
    tick();
    return finish(previousCount);
  }};
}

function expectMetrics(rows, id, expected) {
  const row = rows.find(row => row.id === id);
  assert.ok(row, `模型输入缺少广告 ${id}`);
  const {spendFen, impressions, clicks, conversions} = row;
  assert.deepEqual({spendFen, impressions, clicks, conversions}, expected);
  return row;
}

test('分析与托管只收到正消耗广告，同户同版 API 零消耗优先，零点击和零转化保留', async t => {
  const excluded = [zeroId, apiZeroId, browserZeroId, unknownSpendId];
  const standard = [{id: sharedId, spendFen: 991234901, impressions: 991234902, clicks: 12},
    {id: fallbackId, spendFen: 400, impressions: 15, clicks: 5,
      materials: [{id: '000610', spendFen: 400, impressions: 15, clicks: 5, paid: 5}]},
    {id: zeroId, spendFen: 991234905, impressions: 100, clicks: 4,
      materials: [{id: zeroProjectMaterialId, spendFen: 1100, impressions: 40, clicks: 2, paid: 1}]},
    {id: browserZeroId, spendFen: 0, impressions: 42, clicks: 3}];
  const marketing = [{id: sharedId, projectId: '008123', spendFen: 0, impressions: 991234903, clicks: 40}];
  const selected = [recommendation('standard', sharedId), recommendation('marketing', sharedId),
    recommendation('standard', fallbackId), {...recommendation('standard', sharedId), ...second}];
  const f = fixture(t, {accountsAt: () => [{...first,
    api: apiFrame(first, {standard: [{id: sharedId, spendFen: 380, impressions: 160, clicks: null, conversions: 0},
      {id: fallbackId, spendFen: null, impressions: null, clicks: 0, conversions: null},
      {id: zeroId, spendFen: 0, impressions: 80, clicks: 6, conversions: 2},
      {id: apiZeroId, spendFen: 0, impressions: 100, clicks: 10, conversions: 0},
      {id: unknownSpendId, spendFen: null, impressions: 100, clicks: 12, conversions: 3}],
    marketing: [{id: sharedId, spendFen: 3200, impressions: 200, clicks: 0, conversions: 0}]}),
    browser: browserFrame(first, {standard, marketing, inventory: inventoryFor(first, at, zeroId)}),
  }, {...second, api: apiFrame(second, {standard: [{id: sharedId, spendFen: 1400, impressions: 40, clicks: 3, conversions: 1}]})}],
  respond: mode => mode === 'analysis' ? {adAdvice: [recommendation('standard', taskId),
    ...excluded.map(id => recommendation('standard', id)), ...selected]} : undefined});

  const analysis = await f.start('analysis');
  const [account, other] = analysis.input.accounts;
  const {adPerformance, targetTaskInventory} = account;
  assert.equal(analysis.state.error, null);
  assert.deepEqual(analysis.state.lastAnalysis.adAdvice, selected);
  assert.deepEqual(analysis.state.lastAnalysis.actions, []);
  assert.ok(adPerformance);
  assert.equal(adPerformance.statDate, statDate);
  assert.equal(adPerformance.timeBasis, 'stat_date_cumulative');
  assert.deepEqual(adPerformance.standard.map(row => row.id).sort(), [sharedId, fallbackId]);
  assert.deepEqual(adPerformance.marketing.map(row => row.id), [sharedId]);
  const overlap = expectMetrics(adPerformance.standard, sharedId, {spendFen: 380, impressions: 160, clicks: 12, conversions: 0});
  assert.deepEqual(overlap.browserFallback, ['clicks']);
  const fallback = expectMetrics(adPerformance.standard, fallbackId, {spendFen: 400, impressions: 15, clicks: 0, conversions: null});
  assert.deepEqual(fallback.browserFallback, ['spendFen', 'impressions']);
  expectMetrics(adPerformance.marketing, sharedId, {spendFen: 3200, impressions: 200, clicks: 0, conversions: 0});
  expectMetrics(other.adPerformance.standard, sharedId, {spendFen: 1400, impressions: 40, clicks: 3, conversions: 1});
  assert.doesNotMatch(analysis.request.input, /99123490[1235]/u);
  assert.ok(targetTaskInventory);
  assert.deepEqual(targetTaskInventory.projects.map(row => row.projectId), [sharedId]);
  assert.equal(targetTaskInventory.targetTasksSampled, 1);
  assert.partialDeepStrictEqual(targetTaskInventory.projects, [{projectId: sharedId, targetTasks: [
    {id: taskId, enabled: true, spendFen: 0, pricing: {pricingMode: 'percent', rate: '0', parentBidFen: 800, taskBidFen: 800}},
  ]}]);

  const managed = await f.start('managed');
  assert.equal(managed.state.error, null);
  assert.deepEqual(managed.input.accounts.map(row => row.adPerformance), [adPerformance, other.adPerformance]);
  assert.deepEqual(managed.input.accounts[0].targetTaskInventory, targetTaskInventory);
  for (const {request} of [analysis, managed]) for (const id of [...excluded, zeroProjectTaskId, zeroProjectMaterialId]) {
    assert.equal(request.input.includes(id), false, `模型请求包含应过滤的广告 ${id}`);
  }
  assert.deepEqual(f.writes, []);
});

test('广告报告失败、重复或错范围时，只使用同户同版当日浏览器数据兜底', async t => {
  const previousDateId = '000642';
  const duplicatePageId = '000643';
  const browserRow = (id, spendFen) => ({id, spendFen, impressions: 45, clicks: 2});
  const unusable = {spendFen: 991234904, impressions: 99000, clicks: 9030, conversions: 777};
  const partial = apiFrame(first, {standard: [{id: sharedId, ...unusable}], marketing: [
    {id: sharedId, spendFen: 3400, impressions: 90, clicks: 15, conversions: 8},
    {id: zeroId, ...unusable, spendFen: 0, accountId: second.accountId},
    {id: fallbackId, ...unusable, spendFen: 0, edition: 'standard'},
    {id: previousDateId, ...unusable, spendFen: 0, statDate: '2026-12-08'},
    {id: duplicatePageId, ...unusable},
  ]});
  partial.collectionStatus = 'partial';
  Object.assign(partial.editionReports.standard, {status: 'partial', totals: unusable,
    errors: {ad: '广告明细翻页失败', daily: '账户日报未完成'}});
  partial.editionReports.standard.apiReports.ad.complete = false;
  Object.assign(partial.editionReports.marketing, {status: 'partial', errors: {material: '素材报表暂不可用'}});
  Object.assign(partial.editionReports.marketing.apiReports.ad, {complete: false, ambiguousIds: [duplicatePageId]});
  const yesterday = apiFrame(second, {now: at - 30_000, day: '2026-12-08', standard: [{id: sharedId, ...unusable}]});
  const f = fixture(t, {accountsAt: () => [{...first, api: partial, browser: browserFrame(first, {
    standard: [browserRow(sharedId, 930)],
    marketing: [browserRow(sharedId, 950), browserRow(zeroId, 120), browserRow(fallbackId, 130),
      browserRow(previousDateId, 140), browserRow(duplicatePageId, 150)],
  })}, {...second, api: yesterday, browser: browserFrame(second, {standard: [browserRow(sharedId, 460)]})}],
  respond: () => ({adAdvice: [recommendation('standard', sharedId), {...recommendation('standard', sharedId), ...second},
    ...[sharedId, zeroId, fallbackId, previousDateId, duplicatePageId].map(id => recommendation('marketing', id))]})});

  const {state, input, request} = await f.start('analysis');
  assert.equal(state.error, null);
  const [account, other] = input.accounts;
  assert.equal(account.api.editionReports.standard.totals, null);
  const fallback = expectMetrics(account.adPerformance.standard, sharedId, {spendFen: 930, impressions: 45, clicks: 2, conversions: null});
  assert.deepEqual([...fallback.browserFallback].sort(), ['clicks', 'impressions', 'spendFen']);
  expectMetrics(account.adPerformance.marketing, sharedId, {spendFen: 3400, impressions: 90, clicks: 15, conversions: 8});
  for (const [id, spendFen] of [[zeroId, 120], [fallbackId, 130], [previousDateId, 140], [duplicatePageId, 150]]) {
    expectMetrics(account.adPerformance.marketing, id, {spendFen, impressions: 45, clicks: 2, conversions: null});
  }
  expectMetrics(other.adPerformance.standard, sharedId, {spendFen: 460, impressions: 45, clicks: 2, conversions: null});
  assert.doesNotMatch(request.input, /991234904/u);
});

test('托管用原始开关依据，浏览器补值、已核实零消耗和定向溢价子任务均不产生新权限', async t => {
  const proposals = [[], [decision(sharedId), decision(fallbackId)], [decision(zeroId)], [decision(taskId)]];
  const f = fixture(t, {accountsAt: now => [{...first,
    api: apiFrame(first, {now, standard: [
      {id: sharedId, spendFen: 1250, impressions: 100, clicks: 8, conversions: 0},
      {id: fallbackId, spendFen: 720, impressions: null, clicks: 5, conversions: 0},
      {id: zeroId, spendFen: 0, impressions: 80, clicks: 6, conversions: 0},
    ]}),
    browser: browserFrame(first, {now, withSwitchReceipt: true, inventory: inventoryFor(first, now), standard: [
      {id: sharedId, enabled: true, spendFen: 1430, impressions: 122, clicks: 9},
      {id: fallbackId, enabled: true, spendFen: 840, impressions: 64, clicks: 6},
      {id: zeroId, enabled: true, spendFen: 920, impressions: 90, clicks: 7},
    ]}),
  }], openingProjects: [{...first, projectIds: [sharedId, fallbackId, zeroId]}],
  respond: (_mode, round) => ({summary: '核对实际开关资格', decisions: proposals[round - 1]})});

  assert.equal((await f.start('managed')).state.error, null);
  const round = await f.advance();
  assert.equal(round.state.error, null);
  const [account] = round.input.accounts;
  assert.equal(round.request.input.includes(zeroId), false);
  assert.deepEqual(account.actionableProjectIds, [sharedId]);
  assert.deepEqual(round.state.lastAnalysis.actions.map(({projectId, status}) => ({projectId, status})), [
    {projectId: sharedId, status: 'verified'}, {projectId: fallbackId, status: 'skipped'},
  ]);
  assert.deepEqual(f.writes, [decision(sharedId)]);
  expectMetrics(account.adPerformance.standard, fallbackId, {spendFen: 720, impressions: 64, clicks: 5, conversions: 0});

  const zero = await f.advance();
  assert.match(zero.state.error, /缺少与本户对应的智擎项目/u);
  assert.equal(zero.request.input.includes(zeroId), false);
  const task = await f.advance();
  assert.match(task.state.error, /缺少与本户对应的智擎项目/u);
  assert.deepEqual(f.writes, [decision(sharedId)]);
});
