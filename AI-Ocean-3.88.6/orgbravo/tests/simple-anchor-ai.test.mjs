import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';
import test from 'node:test';
import {createAnchorAI} from '../src/simple/anchor-ai.mjs';
import {apiEvidence, browserEvidence} from '../src/simple/anchor-ai-input.mjs';
import {createControl} from '../src/simple/control.mjs';

const period = 120_000;
const start = Date.parse('2026-12-08T12:00:00+08:00');
const left = {company: 'orgalpha', accountId: '000900000000100000001'};
const right = {company: 'orgbravo', accountId: '000900000000100000002'};
const sameProject = '001009000000000000102';
const extraProject = '804';
const rawKey = Symbol.for('ai-ocean.simple.rawStandard');
const proposal = (scope, projectId = sameProject, action = 'pause') => ({
  ...scope, projectId, action, reason: '本户项目归因付费暂未跟上消耗',
});
const result = (...decisions) => ({summary: '各户直播归因须按同日可比采样复核', decisions});
const scopeOf = ({company, accountId}) => ({company, accountId});

function readings(scope, at, {spendFen = 300, paid = 2, ids = [sameProject], enabled = true} = {}) {
  const statDate = new Date(at + 8 * 3600_000).toISOString().slice(0, 10);
  const rows = ids.map(id => ({id, spendFen, impressions: 120, clicks: 14, conversions: 11}));
  const projects = ids.map(id => ({id, spendFen, impressions: 100, clicks: 10, paid, enabled, materials: []}));
  const frame = {...scope, statDate, sampledAt: at, collectionStatus: 'ok'};
  const browser = {...frame, source: 'oceanengine-browser', browserEditions: {
    standard: {status: 'ok', statDate, platformAt: at, capturedAt: at, projects, projectCount: projects.length},
    marketing: {status: 'empty', statDate, platformAt: at, capturedAt: at, projects: [], projectCount: 0},
  }};
  Object.defineProperty(browser, rawKey, {value: {accountId: scope.accountId, company: scope.company, day: statDate,
    capturedAt: new Date(at).toISOString()}});
  const api = {...frame, source: 'oceanengine-api', editionReports: {
    standard: {status: 'ok', apiReports: {ad: {idField: 'cdp_project_id', dataTopic: 'STD_BASIC_DATA', complete: true, rows}}},
  }};
  return {...scope, api, browser};
}

function spendOnlyReadings(scope, at, enabled) {
  const account = readings(scope, at, {enabled});
  const group = account.browser.browserEditions.standard;
  const [project] = group.projects;
  delete project.paid;
  group.spendFilterMinFen = 10;
  const localTime = new Date(at + 8 * 3600_000).toISOString().slice(11, 16);
  const updated = group.statDate.slice(5) + ' ' + localTime + ' 更新';
  Object.assign(account.browser[rawKey], {
    fullData: true, spendFilterMinFen: 10, updated, pageUpdates: [{page: 1, updated}],
    projects: [{id: project.id, switchOn: enabled, spend: project.spendFen / 100,
      impr: project.impressions, clicks: project.clicks}],
  });
  return account;
}

function fixture(t, options = {}) {
  const id = options.id ?? 'anchor-001';
  const directory = mkdtempSync(join(tmpdir(), 'anchor-ai-'));
  const timers = new Map();
  const calls = [], writes = [], opened = [], released = [], denied = new Set();
  let now = start, sequence = 0, model = 'offline-fixture';
  const context = {id, name: '主播甲', activeSession: {id: 'show-42', startedAt: start - 600_000},
    openingProjects: [{...left, projectIds: [sameProject]}, {...right, projectIds: [sameProject]}],
    accounts: [readings(left, now), readings(right, now, {spendFen: 700, paid: 3})],
    metrics: {todaySpendFen: 2300, sessionSpendFen: 1000, sessionPaid: 5, costPerOrderFen: 200, partial: false,
      orderCount: 34, refundFen: 1},
  };
  const clock = () => now;
  const schedule = (callback, ms) => {
    const timer = ++sequence;
    timers.set(timer, {at: now + ms, callback});
    return timer;
  };
  const unschedule = timer => timers.delete(timer);
  function advance(newNow, refresh) {
    now = newNow;
    refresh?.();
    for (const [timer, task] of timers) {
      if (task.at > now) continue;
      timers.delete(timer);
      task.callback();
    }
  }
  const book = {
    async configure(grant) { opened.push(grant); },
    async end(grant) { released.push(grant.id); },
    async record(grant, packet) {
      const [raw] = packet.reports;
      assert.equal(raw.accountId, grant.accountId);
      assert.equal(raw.company ?? packet.simpleSwitchObservation?.company, grant.company);
      const window = {dashboardEvidenceRoundId: 'fixture-window', dashboardEvidenceUntilMs: now + 360_000,
        dashboardSwitchProjects: grant.projectIds};
      return options.record?.(grant, window) ?? window;
    },
  };
  const control = createControl({directory, anchorId: id, book, submit: async request => {
    writes.push(request);
    if (options.submit) return options.submit(request);
    assert.equal(request.reconcileOnly, undefined);
    assert.equal(await request.checkReportAccess(request.signal), true);
    return {status: 'verified', observed: request.enabled};
  }});
  const engine = createAnchorAI({id, directory, clock, schedule, unschedule,
    control: {...control, open(selection, scope, at) {
      options.onOpen?.(selection, scope, at);
      return control.open(selection, scope, at);
    }},
    getModel: () => model, getReasoningEffort: options.getReasoningEffort, getContext: () => context,
    autonomous: options.autonomous,
    checkAccess: options.checkAccess ?? (async ({company, accountId}) => !denied.has(company + '/' + accountId)),
    ai: {analyze(request) {
      const input = JSON.parse(request.input);
      calls.push({request, input});
      return options.analyze?.(input, calls.length) ?? result();
    }},
  });
  t.after(async () => {
    try { await engine.close(); }
    finally { rmSync(directory, {force: true, recursive: true}); }
  });
  return {engine, context, calls, writes, opened, released, denied, timers, advance,
    setModel(value) { model = value; }};
}

async function idle(engine) {
  for (let i = 0; i < 40 && engine.state().running; i++) await nextTurn();
  const current = engine.state();
  assert.equal(current.running, false, '夹具轮次须完成');
  return current;
}

function assertInputIssue(input, account, pattern) {
  const coverage = input.accounts.find(row => row.company === account.company && row.accountId === account.accountId);
  assert.ok(coverage, '最近一轮输入覆盖应按广告户区分');
  assert.match(coverage.issues.join('\n'), pattern);
}

test('消耗筛选进入分析输入，跨口径或原始回执不匹配时不提交开关', async t => {
  const f = fixture(t, {analyze: (_input, round) => round === 1 ? result() : result(proposal(left))});
  function withBrowserOnlyImpressions(at) {
    const account = readings(left, at, {ids: [sameProject, extraProject]});
    account.api.editionReports.standard.apiReports.ad.rows[1].impressions = null;
    return account;
  }
  f.context.accounts[0] = withBrowserOnlyImpressions(start);
  await f.engine.setMode({mode: 'managed'});
  await idle(f.engine);
  const previousWrites = f.writes.length;
  function update(at, matchingReceipt) {
    f.advance(at, () => {
      const account = withBrowserOnlyImpressions(at);
      account.browser.browserEditions.standard.spendFilterMinFen = 10;
      if (matchingReceipt) account.browser[rawKey].spendFilterMinFen = 10;
      f.context.accounts = [account, readings(right, at)];
    });
  }
  update(start + period, true);
  await idle(f.engine);
  const changed = f.calls.at(-1).input.accounts[0];
  assert.equal(changed.browser.browserEditions.standard.spendFilterMinFen, 10);
  assert.deepEqual(changed.adWindows.standard.map(({source}) => source), ['api']);
  assert.deepEqual(changed.actionableProjectIds, []);
  update(start + 2 * period, false);
  await idle(f.engine);
  const unmatched = f.calls.at(-1).input.accounts[0];
  assert.deepEqual(unmatched.adWindows.standard.find(({source}) => source === 'browser'),
    {source: 'browser', from: start + period, to: start + 2 * period, rows: [{id: extraProject, impressions: 0}]});
  assert.deepEqual(unmatched.actionableProjectIds, []);
  assert.equal(f.writes.length, previousWrites);
  update(start + 3 * period, true);
  await idle(f.engine);
  assert.deepEqual(f.calls.at(-1).input.accounts[0].actionableProjectIds, [sameProject]);
  assert.equal(f.writes.length, previousWrites + 1);
});

test('每位主播每 120 秒合并一次两户，慢轮次跳过节拍，金额、商户字段和归因口径隔离', async t => {
  const slow = Promise.withResolvers();
  t.after(() => slow.resolve(result()));
  const f = fixture(t, {analyze: (_input, round) => round === 1 ? slow.promise : result()});
  await f.engine.setMode({mode: 'analysis'});
  await nextTurn();
  assert.equal(f.timers.size, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.engine.state().nextAnalysisAt, start + period);
  const [{request, input}] = f.calls;
  assert.match(request.instructions, /^你是一个专业的中国巨量营销投放与智擎版投放专家/u);
  assert.equal(Object.hasOwn(request, 'reasoningEffort'), false);
  assert.equal(input.metrics.costPerOrderFen, 200);
  assert.equal(input.metrics.sessionPaid, 5);
  assert.equal(Object.hasOwn(input.metrics, 'orderCount'), false);
  assert.equal(Object.hasOwn(input.metrics, 'refundFen'), false);
  assert.deepEqual(input.accounts.map(scopeOf), [left, right]);
  assert.deepEqual(input.accounts.map(a => {
    const [browser] = a.browser.browserEditions.standard.projects;
    const [ad] = a.adPerformance.standard;
    assert.equal(Object.hasOwn(browser, 'spendFen'), false);
    assert.equal(Object.hasOwn(a.api.editionReports.standard.apiReports.ad, 'rows'), false);
    return [browser.id, ad.spendFen, Object.hasOwn(browser, 'paid'), ad.conversions];
  }), [[sameProject, 300, false, 11], [sameProject, 700, false, 11]]);
  f.advance(start + period + 9_000);
  f.advance(start + 2 * period + 30_000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.timers.size, 1);
  assert.equal(f.engine.state().nextAnalysisAt, start + 3 * period);
  slow.resolve(result(proposal(left)));
  const state = await idle(f.engine);
  assert.equal(state.lastAnalysis.actions[0].status, 'advice');
  assert.equal(f.writes.length, 0);
  f.advance(start + 3 * period, () => {
    f.context.accounts = [readings(left, start + 3 * period), readings(right, start + 3 * period)];
  });
  await idle(f.engine);
  assert.equal(f.calls.length, 2);
});

test('分析每轮先核验再调用模型，成功和失败都清除正在进行的阶段', async t => {
  let access = Promise.withResolvers(), response = Promise.withResolvers();
  const f = fixture(t, {checkAccess: () => access.promise, analyze: () => response.promise});
  await f.engine.setMode({mode: 'analysis'});
  assert.equal(f.engine.state().phase, 'verifying');
  assert.equal(f.calls.length, 0);
  access.resolve(true);
  await nextTurn();
  assert.equal(f.engine.state().phase, 'analyzing');
  assert.equal(f.calls.length, 1);
  response.resolve(result());
  assert.equal((await idle(f.engine)).phase, null);

  access = Promise.withResolvers();
  response = Promise.withResolvers();
  f.advance(start + period, () => {
    f.context.accounts = [readings(left, start + period), readings(right, start + period)];
  });
  assert.equal(f.engine.state().phase, 'verifying');
  access.resolve(true);
  await nextTurn();
  assert.equal(f.engine.state().phase, 'analyzing');
  response.reject(new Error('模型请求失败'));
  const state = await idle(f.engine);
  assert.equal(state.phase, null);
  assert.match(state.error, /模型请求失败/u);
});

test('关闭后重启分析，已撤回的慢请求不显示阶段或结果，释放后立即启动新轮', async t => {
  const previous = Promise.withResolvers(), current = Promise.withResolvers();
  const f = fixture(t, {analyze: (_input, round) => round === 1 ? previous.promise : current.promise});
  await f.engine.setMode({mode: 'analysis'});
  await nextTurn();
  assert.equal(f.engine.state().phase, 'analyzing');
  await f.engine.setMode({mode: 'off'});
  assert.equal(f.engine.state().phase, null);
  await f.engine.setMode({mode: 'analysis'});
  assert.equal(f.engine.state().phase, null);
  assert.equal(f.calls.length, 1);
  previous.resolve(result());
  await nextTurn();
  assert.equal(f.engine.state().lastAnalysis, null);
  assert.equal(f.engine.state().phase, 'analyzing');
  assert.equal(f.calls.length, 2);
  current.resolve(result());
  assert.equal((await idle(f.engine)).phase, null);
});

test('模型请求沿用启用时的显式推理强度，重新启用后读取新设置', async t => {
  let effort = 'low';
  const f = fixture(t, {getReasoningEffort: () => effort});
  await f.engine.setMode({mode: 'analysis'});
  await idle(f.engine);
  assert.equal(f.calls[0].request.reasoningEffort, 'low');
  assert.equal(Object.hasOwn(f.calls[0].input, 'reasoningEffort'), false);

  effort = 'medium';
  f.advance(start + period, () => {
    f.context.accounts = [readings(left, start + period), readings(right, start + period)];
  });
  await idle(f.engine);
  assert.equal(f.calls[1].request.reasoningEffort, 'low');
  await f.engine.setMode({mode: 'off'});
  await f.engine.setMode({mode: 'managed'});
  await idle(f.engine);
  assert.equal(f.calls[2].request.reasoningEffort, 'medium');
});

test('模型默认推理强度从请求参数省略', async t => {
  for (const effort of ['', 'default']) await t.test(effort || '空值', async t => {
    const f = fixture(t, {getReasoningEffort: () => effort});
    await f.engine.setMode({mode: 'analysis'});
    await idle(f.engine);
    assert.equal(Object.hasOwn(f.calls[0].request, 'reasoningEffort'), false);
  });
});

test('主播分析及托管从同户同日的原始 API 报表投影派生指标', async t => {
  for (const mode of ['analysis', 'managed']) await t.test(mode, async t => {
    const f = fixture(t);
    const api = f.context.accounts[0].api;
    if (mode === 'managed') api.sampledAt = start - 5_000;
    const base = {spendFen: 349, impressions: 1283, clicks: 60, conversions: 9};
    const metrics = {ctrPercent: 4.68, cpcFen: 6, cpmFen: 272};
    const apiFields = ['spendFen', 'impressions', 'clicks', 'conversions'];
    const archivedMetrics = mode === 'managed' ? {costPerConversionFen: 39} : {};
    const totals = {...base, ...archivedMetrics};
    const original = {id: sameProject, ...base, ...archivedMetrics};
    const apiZeroProject = '000991001';
    const browserZeroProject = '000991002';
    const zeroUnit = '000991003';
    const zeroUnitMaterial = '000991004';
    const browserGroup = f.context.accounts[0].browser.browserEditions.standard;
    browserGroup.projects[0].funnel = {进房率: 0.25, ...archivedMetrics};
    browserGroup.projects.push({id: apiZeroProject, ...base}, {id: browserZeroProject, ...base, spendFen: 0});
    browserGroup.projectCount = browserGroup.projects.length;
    const ad = {...api.editionReports.standard.apiReports.ad, rows: [
      {id: '701', ...base, accountId: right.accountId},
      {id: '702', ...base, statDate: '2026-12-07'},
      {id: '703', ...base, edition: 'marketing'},
      {id: '707', ...base, dataTopic: 'BASIC_DATA'},
      {id: apiZeroProject, ...base, spendFen: 0},
      original,
      {id: '900', ...base, clicks: 0, conversions: 0},
      ...Array.from({length: 50}, (_, i) => ({id: String(901 + i), ...base})),
    ]};
    api.editionReports = {
      standard: {status: 'ok', totals, skippedReports: ['material'], apiReports: {ad,
        material: {rows: [{id: '704', ...base}]}}},
      marketing: {status: 'ok', totals: {spendFen: 0, impressions: 0, clicks: 0, conversions: 0}, apiReports: {
        ad: {dataTopic: 'BASIC_DATA', idField: 'cdp_promotion_id', complete: true, total: 1,
          rows: [{id: zeroUnit, spendFen: 0, impressions: 40, clicks: 2, conversions: 0}]},
        material: {dataTopic: 'MATERIAL_DATA', idField: 'material_id', rows: [
          {id: '705', spendFen: 410, impressions: 100, clicks: 4, conversions: 0, ...archivedMetrics},
          {id: '706', spendFen: 10, impressions: 40, clicks: 0},
          {id: zeroUnitMaterial, promotionId: zeroUnit, spendFen: 100, impressions: 20, clicks: 2, conversions: 0},
        ]},
      }},
    };
    const other = f.context.accounts[1].api.editionReports.standard;
    Object.assign(other, {totals, dailyDataTopic: 'BASIC_DATA'});
    await f.engine.setMode({mode});
    await idle(f.engine);
    assert.equal(f.calls.length, 1);
    const [{request, input}] = f.calls;
    const first = input.accounts[0];
    const {standard, marketing} = first.api.editionReports;
    assert.equal(first.api.sampledAt, api.sampledAt);
    assert.equal(input.accounts[1].api.editionReports.standard.totals, null);
    assert.deepEqual(standard.totals, {...base, ...metrics, source: 'api', apiFields});
    assert.deepEqual(first.adPerformance.standard[0], {id: sameProject, ...base, ...metrics, source: 'api'});
    assert.partialDeepStrictEqual(first.adPerformance.standard.find(row => row.id === '900'),
      {spendFen: base.spendFen, clicks: 0, conversions: 0, ctrPercent: 0, cpcFen: null});
    assert.deepEqual(first.adPerformance.marketing, []);
    for (const id of [apiZeroProject, browserZeroProject, zeroUnit, zeroUnitMaterial]) {
      assert.equal(request.input.includes(id), false, `模型请求包含应过滤的对象 ${id}`);
    }
    assert.equal(standard.apiReports.ad.modelRows, 50);
    assert.equal(Object.hasOwn(standard.apiReports.ad, 'rows'), false);
    assert.equal(first.adPerformance.standard.at(-1).id, '948');
    assert.deepEqual(standard.skippedReports, ['material']);
    assert.equal(Object.hasOwn(standard.apiReports, 'material'), false);
    assert.deepEqual(marketing.totals, {spendFen: 0, impressions: 0, clicks: 0, conversions: 0,
      ctrPercent: null, cpcFen: null, cpmFen: null, source: 'api', apiFields});
    assert.deepEqual(marketing.apiReports.material.rows, [
      {id: '705', scope: 'account', spendFen: 410, impressions: 100, clicks: 4, conversions: 0,
        ctrPercent: 4, cpcFen: 103, cpmFen: 4100, source: 'api', apiFields},
      {id: '706', scope: 'account', spendFen: 10, impressions: 40, clicks: 0, conversions: null,
        ctrPercent: 0, cpcFen: null, cpmFen: 250, source: 'api', apiFields: ['spendFen', 'impressions', 'clicks']},
    ]);
    assert.equal(input.metrics.sessionPaid, 5);
    assert.equal(input.metrics.costPerOrderFen, 200);
    const browserStandard = first.browser.browserEditions.standard;
    assert.equal(browserStandard.totalsScope, 'browser_list');
    assert.deepEqual(browserStandard.projects[0].funnel, {进房率: 0.25});
    assert.match(request.instructions, /4\.68 表示 4\.68%.*整数分.*具体转化目标未知.*企业乙订单分别解读.*分母为零.*低样本只供参考.*跳过智擎 API 素材/u);
    assert.doesNotMatch(request.instructions, /costPerConversionFen|每次平台转化的消耗/u);
    assert.doesNotMatch(request.input, /"costPerConversionFen"\s*:/u);
    assert.ok(request.input.length <= 225_000);
    assert.deepEqual(totals, {...base, ...archivedMetrics});
    assert.deepEqual(original, {id: sameProject, ...base, ...archivedMetrics});
    assert.deepEqual(f.writes, []);
  });
});

test('模型行数上限保留可执行项目优先级、原顺序及各层范围', () => {
  const {api, browser} = readings(left, start, {ids: ['81', '82', '83', '84']});
  for (const rows of [api.editionReports.standard.apiReports.ad.rows, browser.browserEditions.standard.projects]) {
    rows.push({...rows[0], id: '85', accountId: right.accountId}, {...rows[3], id: '84', spendFen: 999});
  }
  browser.browserEditions.standard.projects[0].materials = [
    {id: '101', projectId: '82'},
    {id: '102', projectId: '81'},
    {id: '103', unitId: '81'},
    {id: '104'}, {id: '105'}, {id: '106'}, {id: '107'},
  ];
  const selected = new Map([['84', {}], ['85', {}]]);
  const picked = rows => rows.map(({id, spendFen}) => [id, spendFen]);
  const expected = [['84', 300], ['84', 999], ['81', 300]];
  for (const limit of [1, 3]) {
    const ad = apiEvidence(api, limit, selected).editionReports.standard.apiReports.ad;
    const projects = browserEvidence(browser, limit, selected).browserEditions.standard.projects;
    assert.deepEqual(picked(ad.rows), expected.slice(0, limit));
    assert.deepEqual(picked(projects), expected.slice(0, limit));
    if (limit === 3) assert.deepEqual(projects[2].materials.map(({id}) => id), ['102', '104', '105', '106']);
  }
});

test('模型按统计日累计、可比窗口增量和场次汇总分别解释消耗与实单', async t => {
  const f = fixture(t);
  f.context.metrics = {todaySpendFen: 20_000, sessionSpendFen: 10_000, sessionPaid: 5, costPerOrderFen: 2_000, partial: false};
  f.context.accounts[0] = readings(left, start, {spendFen: 7320});
  await f.engine.setMode({mode: 'analysis'});
  await idle(f.engine);
  const [{input, request}] = f.calls;
  const {api, browser, adPerformance, adWindows} = input.accounts[0];
  assert.equal(api.timeBasis, 'stat_date_cumulative');
  assert.equal(browser.timeBasis, 'stat_date_cumulative');
  assert.equal(adPerformance.timeBasis, 'stat_date_cumulative');
  assert.equal(adPerformance.standard[0].spendFen, 7320);
  assert.equal(adWindows, null);
  const [project] = browser.browserEditions.standard.projects;
  assert.equal(Object.hasOwn(project, 'spendFen'), false);
  assert.equal(input.metrics.sessionSpendFen, 10_000);
  assert.equal(input.metrics.sessionPaid, 5);
  assert.equal(input.metrics.costPerOrderFen, 2_000);
  assert.deepEqual(input.metrics.timeBasis, {todaySpendFen: 'stat_date_cumulative', sessionSpendFen: 'live_session',
    sessionPaid: 'live_session', costPerOrderFen: 'live_session'});
  assert.equal(Object.hasOwn(project, 'sessionSpendFen'), false);
  assert.equal(Object.hasOwn(project, 'sessionPaid'), false);
  assert.match(request.instructions, /API 账户日报和广告、素材报表，以及浏览器广告、素材列表的业绩指标，均为北京时间统计日累计/u);
  assert.match(request.instructions, /窗口增量只使用同源、同户、同版、同统计日、同一对象、同筛选范围的相邻可比累计读数之差/u);
  assert.match(request.instructions, /禁止把统计日累计当作本场项目消耗、除以本场 sessionSpendFen 计算项目占比，或按广告或素材的统计日数据分摊企业乙实单/u);
  assert.match(request.instructions, /costPerOrderFen 为本场新增消耗除以本场总出单/u);
  assert.match(request.instructions, /有 spendFilterMinFen 时，浏览器合计、项目数及空列表仅描述达到该消耗分值的对象/u);

  f.advance(start + period, () => {
    f.context.accounts[0] = readings(left, start + period, {spendFen: 7520});
  });
  await idle(f.engine);
  const following = f.calls[1].input.accounts[0];
  assert.deepEqual(following.adWindows.standard, [{source: 'api', from: start, to: start + period,
    rows: [{id: sameProject, spendFen: 200, impressions: 0, clicks: 0, conversions: 0}]}]);
  assert.equal(following.adPerformance.standard[0].spendFen, 7520);
  assert.deepEqual(f.writes, []);
});

test('模型只收到白名单内的素材付费、覆盖、订单汇总及本模式的条件，回包前可看本轮输入', async t => {
  for (const mode of ['analysis', 'managed']) await t.test(mode, async t => {
    const pending = Promise.withResolvers();
    t.after(() => pending.resolve(result()));
    let beforeResponse;
    const f = fixture(t, {analyze: () => {
      beforeResponse = f.engine.state();
      return pending.promise;
    }});
    const privateMarker = 'offline-private-marker';
    f.context.name = privateMarker;
    f.context.businessOrders = {status: mode === 'analysis' ? 'stale' : 'ready', asOf: start - 15_000,
      count: 5, partial: false, loading: true, error: privateMarker,
      rawOrders: [{orderId: privateMarker}], credential: privateMarker};
    f.context.businessGoals = {revision: 9, targetCostFen: 333, token: privateMarker};
    f.context.managedPolicy = {targetCostFen: 300, spendAlertFen: 3500, allowEnable: false, allowPause: true,
      credential: privateMarker};
    const {browser} = f.context.accounts[0];
    const [project] = browser.browserEditions.standard.projects;
    const localMaterial = id => ({id, spendFen: 1001, impressions: 18, clicks: 2, token: privateMarker});
    project.funnel = {进房率: 0.25, 付款成交人数: {accessKey: privateMarker}, password: privateMarker};
    project.materialCount = 9;
    project.materialSelection = {minSpendExclusiveFen: 1000, minPaidCount: 1, scannedCount: 9, selectedCount: 5,
      rawReceipt: privateMarker};
    project.materialAccuracy = 'approximate';
    project.materialIssue = privateMarker;
    project.materials = [
      {...localMaterial('901'), accountId: right.accountId, paid: 42},
      {...localMaterial('902'), projectId: extraProject, paid: 44},
      {...localMaterial('903'), edition: 'marketing', paid: 45},
      {...localMaterial('904'), statDate: '2026-12-07', paid: 46},
      {...localMaterial('905'), paid: 0}, {...localMaterial('906'), paid: 2},
      {...localMaterial('907')}, {...localMaterial('908'), paid: 1}, {...localMaterial('909'), paid: 3},
    ];
    browser.browserEditions.marketing = {status: 'partial', platformAt: start, capturedAt: start, projectCount: 1, projects: [{
      id: '700', projectId: '710', spendFen: 3000, materialCount: 4, materialCoverage: 'selected', materialObservedAt: start,
      materials: [{...localMaterial('988'), paid: 4, projectId: '710', unitId: '700'},
        {...localMaterial('989'), paid: 12, unitId: '701'}],
    }]};
    await f.engine.setMode({mode});
    await nextTurn();
    assert.equal(f.calls.length, 1);
    const [{input, request}] = f.calls;
    assert.ok(!request.input.includes(privateMarker));
    assert.equal(Object.hasOwn(input, 'name'), false);
    assert.deepEqual(input.businessOrders, {status: f.context.businessOrders.status, asOf: start - 15_000, partial: false, loading: true});
    assert.equal(input.metrics.sessionPaid, 5);
    if (mode === 'analysis') {
      assert.deepEqual(input.businessGoals, {targetCostFen: 333, spendAlertFen: null});
      assert.equal(Object.hasOwn(input, 'managedPolicy'), false);
    } else {
      assert.deepEqual(input.managedPolicy, {allowEnable: false, allowPause: true, targetCostFen: 300, spendAlertFen: 3500});
      assert.equal(Object.hasOwn(input, 'businessGoals'), false);
    }
    const {standard, marketing} = input.accounts[0].browser.browserEditions;
    const [sample] = standard.projects;
    assert.deepEqual(sample.funnel, {进房率: 0.25});
    assert.equal(Object.hasOwn(sample, 'paid'), false);
    assert.equal(sample.materialCount, 9);
    assert.equal(sample.materialsSampled, 4);
    assert.equal(sample.materialAccuracy, 'approximate');
    assert.deepEqual(sample.materialSelection, {minSpendExclusiveFen: 1000, minPaidCount: 1, scannedCount: 9, selectedCount: 5});
    assert.deepEqual(sample.materials.map(({id, paid}) => [id, paid]), [['905', 0], ['906', 2], ['907', null], ['908', 1]]);
    assert.equal(marketing.projects[0].materialObservedAt, start);
    assert.equal(marketing.projects[0].materialCoverage, 'selected');
    assert.deepEqual(marketing.projects[0].materials.map(({id, paid}) => [id, paid]), [['988', 4]]);
    assert.equal(beforeResponse.lastAnalysis, null);
    assert.equal(beforeResponse.lastInput.at, start);
    assert.equal(beforeResponse.lastInput.submitted, true);
    assert.equal(beforeResponse.lastInput.modelProjectCount, 2);
    assert.equal(beforeResponse.lastInput.modelMaterialCount, 5);
    assert.equal(beforeResponse.lastInput.accounts[0].browserMaterialPaidRows, 4);
    assert.deepEqual(input.accounts.map(a => [a.accountId, a.actionableProjectIds]),
      [[left.accountId, []], [right.accountId, mode === 'managed' ? [sameProject] : []]]);
    assert.deepEqual(beforeResponse.lastInput.accounts.map(a => [a.accountId, a.actionableProjectCount]),
      [[left.accountId, 0], [right.accountId, mode === 'managed' ? 1 : 0]]);
    assert.equal(beforeResponse.lastInput.actionableProjectCount, mode === 'managed' ? 1 : 0);
    assert.deepEqual(beforeResponse.lastInput.businessOrders, input.businessOrders);
    assert.ok(!JSON.stringify(beforeResponse.lastInput).includes(privateMarker));
    if (mode === 'managed') assertInputIssue(beforeResponse.lastInput, left, /尚未核实连续、同范围/u);
    pending.resolve(result(proposal(left), proposal(right)));
    const state = await idle(f.engine);
    assert.deepEqual(state.lastAnalysis.actions.map(a => [a.accountId, a.projectId, a.action, a.status]),
      [[left.accountId, sameProject, 'pause', mode === 'managed' ? 'skipped' : 'advice'],
        [right.accountId, sameProject, 'pause', mode === 'managed' ? 'verified' : 'advice']]);
    assert.deepEqual(f.writes.map(w => [w.accountId, w.projectId, w.browserEdition, w.expected, w.enabled]),
      mode === 'managed' ? [[right.accountId, sameProject, 'zhiqing', true, false]] : []);
  });
});

test('可比增量按同源同版同父对象比较，API 优先，回落或过期保持未知', async t => {
  const f = fixture(t);
  function leftReadings(at, options) {
    const account = readings(left, at, options);
    for (const row of account.api.editionReports.standard.apiReports.ad.rows) {
      row.impressions = null;
      row.clicks = null;
    }
    return account;
  }
  f.context.accounts[0] = leftReadings(start, {ids: [sameProject, extraProject]});
  function addUnits(account, at, ownerProjectId) {
    account.browser.browserEditions.marketing = {status: 'ok', projectCount: 2, platformAt: at, capturedAt: at, projects: [
      {id: '701', projectId: ownerProjectId, spendFen: 300},
      {id: '702', projectId: '710', spendFen: at > start ? 530 : 500},
    ]};
  }
  addUnits(f.context.accounts[0], start, '710');
  await f.engine.setMode({mode: 'analysis'});
  await idle(f.engine);
  const following = start + period;
  f.advance(following, () => {
    f.context.accounts[0] = leftReadings(following, {spendFen: 350, ids: [sameProject, '999']});
    Object.assign(f.context.accounts[0].browser.browserEditions.standard.projects[0], {spendFen: 375, impressions: 80, clicks: 12});
    addUnits(f.context.accounts[0], following, '711');
  });
  await idle(f.engine);
  const [a, b] = f.calls.at(-1).input.accounts;
  assert.deepEqual(a.adWindows.standard, [
    {source: 'api', from: start, to: following, rows: [{id: sameProject, spendFen: 50, conversions: 0}]},
    {source: 'browser', from: start, to: following, rows: [{id: sameProject, clicks: 2}]},
  ]);
  assert.deepEqual(a.adWindows.marketing, [
    {source: 'browser', from: start, to: following, rows: [{id: '702', spendFen: 30}]},
  ]);
  assert.equal(b.adWindows, null);

  const late = following + 360_000;
  f.advance(late, () => {
    f.context.accounts = [readings(left, late, {spendFen: 450}), readings(right, late)];
    addUnits(f.context.accounts[0], late, '711');
  });
  await idle(f.engine);
  assert.equal(f.calls.at(-1).input.accounts[0].adWindows, null);
});

test('北京时间换日后首次读数独立分析，跨日累计指标缺少可比上一轮', async t => {
  const f = fixture(t);
  const lastMinute = Date.parse('2026-12-08T23:59:00+08:00');
  const nextDay = lastMinute + period;
  f.advance(lastMinute, () => { f.context.accounts = [readings(left, lastMinute), readings(right, lastMinute)]; });
  await f.engine.setMode({mode: 'analysis'});
  await idle(f.engine);
  f.advance(nextDay, () => { f.context.accounts = [readings(left, nextDay), readings(right, nextDay)]; });
  await idle(f.engine);
  assert.equal(f.calls[1].input.accounts[0].browser.statDate, '2026-12-09');
  assert.deepEqual(f.calls[1].input.accounts.map(account => account.adWindows), [null, null]);
});

test('无有效数据及模型失败时仍能查看实际准备进度、每版缺口和缺少开场授权的原因', async t => {
  const f = fixture(t, {analyze() { throw new Error('夹具模型暂不可用'); }});
  f.context.openingProjects.shift();
  f.context.accounts = [left, right].map(scope => ({...scope, api: null, browser: null}));
  await f.engine.setMode({mode: 'managed'});
  const empty = await idle(f.engine);
  assert.equal(f.calls.length, 0);
  assert.equal(empty.lastInput.submitted, false);
  assert.equal(empty.lastInput.actionableProjectCount, 0);
  assertInputIssue(empty.lastInput, left, /缺少已核实的开场项目授权/u);
  assertInputIssue(empty.lastInput, right, /API 本轮无当日有效读数/u);
  assert.match(empty.error, /等待主播名下广告户/u);

  const now = start + period;
  f.advance(now, () => {
    const account = readings(left, now);
    account.browser.browserEditions.marketing = {status: 'error', error: 'offline-sensitive-adapter-detail'};
    const standard = account.api.editionReports.standard;
    standard.dailyReadAt = now;
    standard.skippedReports = ['material'];
    standard.apiReports.ad.total = 9;
    standard.apiReports.ad.complete = false;
    f.context.accounts[0] = account;
  });
  const submitted = await idle(f.engine);
  assert.equal(submitted.lastInput.at, now);
  assert.equal(submitted.lastInput.submitted, true);
  assert.equal(submitted.lastAnalysis, null);
  assert.equal(submitted.error, '夹具模型暂不可用');
  assertInputIssue(submitted.lastInput, left, /智擎版 API 广告明细送入 1\/9 条/u);
  assertInputIssue(submitted.lastInput, left, /标准版浏览器读取失败/u);
  assertInputIssue(submitted.lastInput, left, /标准版 API 本轮无该版有效回执/u);
  assert.doesNotMatch(JSON.stringify(submitted.lastInput), /智擎版 API 素材明细|offline-sensitive-adapter-detail/u);
  assert.doesNotMatch(f.calls[0].request.input, /offline-sensitive-adapter-detail/u);
});

test('输入超过字节预算时先缩辅助明细，按实际送入的每版行数记录覆盖', async t => {
  const f = fixture(t);
  const ids = Array.from({length: 60}, (_, i) => String(i + 1).padStart(64, '0'));
  f.context.accounts = [left, right].map(scope => {
    const account = readings(scope, start, {ids});
    const group = account.browser.browserEditions.standard;
    for (const project of group.projects) {
      project.funnel = {直播间曝光人数: 1234567, 进入直播间人数: 123456, 商品曝光人数: 12345,
        商品点击人数: 1234, 付款成交人数: 123, 进房率: 0.454545, 商品曝光率: 0.39999,
        商品点击率: 0.29999, 点击支付率: 0.19999};
      project.materials = ids.slice(0, 5).map(id => ({id, spendFen: 10001, impressions: 20003, clicks: 3301, paid: 0}));
      project.materialCount = 5;
      project.materialSelection = {minSpendExclusiveFen: 1000, minPaidCount: 1, scannedCount: 5, selectedCount: 5};
    }
    account.browser.browserEditions.marketing = group;
    account.api.editionReports.standard.apiReports.ad.total = ids.length;
    account.api.editionReports.marketing = {status: 'ok', dailyReadAt: start, apiReports: {
      ad: {...account.api.editionReports.standard.apiReports.ad, dataTopic: 'BASIC_DATA', idField: 'cdp_promotion_id'},
      material: {...account.api.editionReports.standard.apiReports.ad, dataTopic: 'MATERIAL_DATA', idField: 'material_id'},
    }};
    return account;
  });
  await f.engine.setMode({mode: 'analysis'});
  const state = await idle(f.engine);
  assert.equal(f.calls.length, 1);
  const [{request, input}] = f.calls;
  assert.ok(Buffer.byteLength(request.input) <= 225_000);
  const [first] = input.accounts;
  const standardAds = first.adPerformance.standard.length;
  const marketingBrowserAds = first.browser.browserEditions.marketing.entitiesSampled;
  assert.equal(standardAds, 50);
  assert.equal(first.adPerformance.marketing.length, 50);
  assert.ok(marketingBrowserAds < 50);
  assert.equal(state.lastInput.modelProjectCount, input.accounts.reduce((n, account) =>
    n + account.browser.browserEditions.standard.projects.length, 0));
  assert.equal(state.lastInput.submitted, true);
  for (const [i, account] of input.accounts.entries()) {
    const {apiAdRows, apiMaterialRows, browserAdRows, browserMaterialRows} = state.lastInput.accounts[i];
    const apiAds = Object.values(account.api.editionReports).map(group => group.apiReports.ad.modelRows);
    assert.deepEqual(apiAds, ['standard', 'marketing'].map(edition =>
      account.adPerformance[edition].filter(row => row.source === 'api').length));
    assert.equal(apiAdRows, apiAds[0] + apiAds[1]);
    assert.equal(apiMaterialRows, account.api.editionReports.marketing.apiReports.material.rows.length);
    const projects = Object.values(account.browser.browserEditions).flatMap(group => group.projects);
    assert.equal(browserAdRows, projects.length);
    assert.equal(browserMaterialRows, projects.reduce((n, project) => n + project.materials.length, 0));
  }
  assert.equal(state.lastInput.modelMaterialCount, state.lastInput.accounts.reduce((n, row) => n + row.browserMaterialRows, 0));
  assertInputIssue(state.lastInput, left, new RegExp(`智擎版 API 广告明细送入 ${standardAds}/60 条`, 'u'));
  assertInputIssue(state.lastInput, left, new RegExp(`标准版浏览器广告送入 ${marketingBrowserAds}/60 条`, 'u'));
});

test('开播第一份状态保留分析，以本场作为新轮次起点并重设唯一计时器', async t => {
  let effort = 'low';
  const f = fixture(t, {analyze: () => result(proposal(left)), getReasoningEffort: () => effort});
  f.context.activeSession = null;
  f.context.bindings = [left, right].map(account => ({...account, boundAt: start - period}));
  await f.engine.setMode({mode: 'analysis'});
  assert.equal((await idle(f.engine)).lastAnalysis.sessionId, null);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].request.reasoningEffort, 'low');
  effort = 'medium';
  let modeDuringAbort;
  f.calls[0].request.signal.addEventListener('abort', () => { modeDuringAbort = f.engine.state().mode; });
  const openedAt = start + 31_000, session = {id: 'new-show', startedAt: openedAt};
  f.advance(openedAt, () => {
    f.context.activeSession = session;
    f.context.accounts = [readings(right, openedAt), readings(left, openedAt)];
    f.context.bindings.reverse();
  });
  const first = f.engine.state();
  assert.equal(first.mode, 'analysis');
  assert.equal(modeDuringAbort, 'analysis');
  assert.equal(first.lastAnalysis, null);
  assert.equal(first.nextAnalysisAt, openedAt + period);
  assert.equal(f.timers.size, 1);
  assert.equal(f.calls[0].request.signal.aborted, true);

  const state = await idle(f.engine);
  assert.equal(state.lastAnalysis.sessionId, session.id);
  assert.equal(state.lastAnalysis.actions[0].status, 'advice');
  assert.equal(f.calls[1].request.reasoningEffort, 'low');
  assert.deepEqual(f.calls[1].input.activeSession, session);
  assert.deepEqual(f.calls[1].input.accounts.map(a => a.adWindows), [null, null]);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.writes, []);

  f.advance(start + period);
  assert.equal(f.calls.length, 2);
  f.advance(openedAt + period, () => {
    f.context.accounts = [readings(left, openedAt + period), readings(right, openedAt + period)];
  });
  await idle(f.engine);
  assert.equal(f.calls.length, 3);
  assert.equal(f.timers.size, 1);
  assert.deepEqual(f.calls[2].input.accounts.map(a => a.adWindows.standard.map(({from, to}) => [from, to])),
    [[[openedAt, openedAt + period]], [[openedAt, openedAt + period]]]);
});

test('慢模型开播后丢弃旧轮回包，旧请求结束才启动本场分析', async t => {
  for (const trigger of ['读取状态', '定时器到期', '旧模型回包']) await t.test(trigger, async t => {
    const slow = Promise.withResolvers();
    t.after(() => slow.resolve(result()));
    const f = fixture(t, {analyze: (_input, round) => round === 1 ? slow.promise : result()});
    f.context.activeSession = null;
    await f.engine.setMode({mode: 'analysis'});
    await nextTurn();
    assert.equal(f.calls.length, 1);
    const openedAt = start + (trigger === '定时器到期' ? period : 51_000);
    f.advance(openedAt, () => {
      f.context.activeSession = {id: 'new-show', startedAt: openedAt};
      f.context.accounts = [readings(left, openedAt), readings(right, openedAt)];
    });
    let expectedNext = openedAt + period;
    if (trigger !== '旧模型回包') {
      if (trigger === '定时器到期') assert.equal(f.calls[0].request.signal.aborted, true);
      const state = f.engine.state();
      assert.equal(state.mode, 'analysis');
      assert.equal(state.lastAnalysis, null);
      assert.equal(f.calls[0].request.signal.aborted, true);
      const late = openedAt + period + 7_000;
      f.advance(late, () => {
        f.context.accounts = [readings(left, late), readings(right, late)];
      });
      expectedNext = late + period;
      await nextTurn();
      assert.equal(f.calls.length, 1, '旧请求不响应取消时也不会重叠调用模型');
      assert.equal(f.timers.size, 1);
    } else {
      assert.equal(f.calls[0].request.signal.aborted, false);
    }

    slow.resolve({summary: '开播前迟到的结论', decisions: [proposal(left)]});
    await nextTurn();
    const state = await idle(f.engine);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].request.signal.aborted, true);
    assert.equal(state.mode, 'analysis');
    assert.equal(state.lastAnalysis.sessionId, 'new-show');
    assert.equal(state.lastAnalysis.summary, result().summary);
    assert.equal(state.nextAnalysisAt, expectedNext);
    assert.equal(f.timers.size, 1);
    assert.equal(f.writes.length, 0);
  });
});

test('手动关闭优先于迟到的开播切换及排队的新场分析', async t => {
  for (const queued of [false, true]) await t.test(queued ? '新场已排队' : '还未观察到开播', async t => {
    const slow = Promise.withResolvers();
    t.after(() => slow.resolve(result()));
    const f = fixture(t, {analyze: () => slow.promise});
    f.context.activeSession = null;
    await f.engine.setMode({mode: 'analysis'});
    await nextTurn();
    f.context.activeSession = {id: 'new-show', startedAt: start};
    if (queued) assert.equal(f.engine.state().mode, 'analysis');
    await f.engine.setMode({mode: 'off'});
    slow.resolve(result(proposal(left)));
    await nextTurn();
    f.advance(start + period);
    assert.equal(f.engine.state().mode, 'off');
    assert.equal(f.engine.state().lastAnalysis, null);
    assert.equal(f.calls.length, 1);
    assert.equal(f.timers.size, 0);
  });
});

test('广告户绑定、平台主播、模型或既有场次变化时关闭分析', async t => {
  const changed = [
    ['广告户', f => { f.context.accounts.pop(); }],
    ['同户重新绑定', f => { f.context.bindings[0].boundAt++; }],
    ['平台主播', f => { f.context.platformAnchorId = 'other-anchor'; }],
    ['模型', f => { f.setModel('other-model'); }],
    ['授权', f => { f.context.accounts = []; }],
    ['已有场次改为另一场', () => {}, true],
  ];
  for (const [label, mutate, alreadyLive] of changed) await t.test(label, async t => {
    const f = fixture(t);
    if (!alreadyLive) f.context.activeSession = null;
    f.context.bindings = [left, right].map(account => ({...account, boundAt: start - period}));
    await f.engine.setMode({mode: 'analysis'});
    await idle(f.engine);
    f.context.activeSession = {id: 'new-show', startedAt: start};
    mutate(f);
    assert.equal(f.engine.state().mode, 'off');
    assert.equal(f.engine.state().lastAnalysis, null);
    assert.equal(f.timers.size, 0);
    assert.equal(f.calls.length, 1);
  });
});

test('开播后核实广告户授权已撤回时不提交新的分析请求', async t => {
  const f = fixture(t);
  f.context.activeSession = null;
  await f.engine.setMode({mode: 'analysis'});
  await idle(f.engine);
  f.context.activeSession = {id: 'new-show', startedAt: start};
  f.denied.add(right.company + '/' + right.accountId);
  assert.equal(f.engine.state().mode, 'analysis');
  await nextTurn();
  assert.equal(f.engine.state().mode, 'off');
  assert.equal(f.calls.length, 1);
  assert.equal(f.timers.size, 0);
});

test('托管按本户开场授权传入已登记主播名，旧上下文沿用默认名称', async t => {
  for (const name of ['主播甲 · 午场', undefined]) await t.test(name ?? '旧上下文', async t => {
    const opens = [];
    const f = fixture(t, {analyze: () => result(proposal(left)), onOpen: (...args) => opens.push(args)});
    if (name) f.context.name = name;
    else delete f.context.name;
    f.context.openingProjects.pop();
    f.context.managedPolicy = {allowEnable: false, allowPause: true};
    await f.engine.setMode({mode: 'managed'});
    const state = await idle(f.engine);
    assert.deepEqual(opens, [[{...left, ...(name && {anchor: name})},
      {projectIds: [sameProject], allowEnable: false, allowPause: true}, start]]);
    assert.equal(state.lastAnalysis.actions[0].status, 'verified');
    assert.deepEqual(f.writes.map(w => [w.company, w.accountId, w.projectId, w.enabled, w.anchor]),
      [[left.company, left.accountId, sameProject, false, name ?? '投放看板1.01']]);
  });
});

test('同号项目按户隔离，开关仅覆盖开场清单且同一窗口最多提交一次，新建指令丢弃', async t => {
  const f = fixture(t, {analyze: () => ({
    ...result(proposal(left), proposal(right), proposal(left, extraProject), {action: 'create'}),
    creations: [{...left, templateId: 'not-a-capability', budgetFen: 99_900}],
  })});
  f.context.accounts[0] = readings(left, start, {ids: [sameProject, extraProject]});
  f.context.openingProjects.pop();
  await f.engine.setMode({mode: 'managed'});
  const first = await idle(f.engine);
  assert.equal(first.error, null);
  assert.deepEqual(f.calls[0].input.accounts.map(a => a.actionableProjectIds), [[sameProject], []]);
  assert.deepEqual(f.opened.map(g => [g.company, g.accountId, g.projectIds]), [[left.company, left.accountId, [sameProject]]]);
  assert.deepEqual(first.lastAnalysis.actions.map(a => [a.accountId, a.projectId, a.action, a.status]), [
    [left.accountId, sameProject, 'pause', 'verified'], [right.accountId, sameProject, 'pause', 'skipped'],
    [left.accountId, extraProject, 'pause', 'skipped'],
  ]);
  f.advance(start + period, () => {
    for (const account of f.context.accounts) account.api.sampledAt = start + period;
  });
  const second = await idle(f.engine);
  assert.deepEqual(f.writes.map(w => [w.company, w.accountId, w.projectId, w.enabled]), [[left.company, left.accountId, sameProject, false]]);
  assert.match(second.lastAnalysis.actions[0].note, /同一观测窗口/u);
});

test('两户同时核实同号项目时各有独立开关授权和收据', async t => {
  const f = fixture(t, {analyze: () => result(proposal(left), proposal(right))});
  await f.engine.setMode({mode: 'managed'});
  const state = await idle(f.engine);
  assert.deepEqual(state.lastAnalysis.actions.map(a => [a.company, a.accountId, a.status]), [
    [left.company, left.accountId, 'verified'], [right.company, right.accountId, 'verified'],
  ]);
  assert.equal(new Set(f.writes.map(w => w.sessionId)).size, 2);
  assert.equal(new Set(f.writes.map(w => w.key)).size, 2);
});

test('重新开启只对开场清单中的本户智擎项目有效，拒绝显式标准版建议', async t => {
  const f = fixture(t, {analyze: (_input, round) => round === 1
    ? result({...proposal(left, sameProject, 'enable'), edition: 'marketing'})
    : result(proposal(left, sameProject, 'enable'))});
  f.context.accounts[0] = readings(left, start, {enabled: false});
  await f.engine.setMode({mode: 'managed'});
  assert.match((await idle(f.engine)).error, /对应的智擎项目/u);
  assert.equal(f.writes.length, 0);
  f.advance(start + period, () => {
    f.context.accounts[0] = readings(left, start + period, {enabled: false});
  });
  assert.equal((await idle(f.engine)).lastAnalysis.actions[0].status, 'verified');
  assert.deepEqual(f.writes.map(w => [w.accountId, w.projectId, w.expected, w.enabled]),
    [[left.accountId, sameProject, false, true]]);
});

test('报表暂缺或返回另一户时，允许同户浏览器分析，缺两源证明的项目不能执行', async t => {
  const f = fixture(t, {analyze: () => result(proposal(left), proposal(right))});
  f.context.accounts[0].api = f.context.accounts[1].api;
  f.context.accounts[1].api = null;
  await f.engine.setMode({mode: 'managed'});
  const state = await idle(f.engine);
  assert.equal(state.error, null);
  assert.deepEqual(f.calls[0].input.accounts.map(a => [a.api, a.actionableProjectIds]), [[null, []], [null, []]]);
  assert.deepEqual(state.lastAnalysis.actions.map(a => a.status), ['skipped', 'skipped']);
  assert.equal(f.writes.length, 0);
});

test('帧户号相符但明细来源指向另一户时过滤该行，不能作为开关证明', async t => {
  const f = fixture(t, {analyze: () => result(proposal(left))});
  f.context.accounts[0].api.editionReports.standard.apiReports.ad.rows[0].advertiserId = right.accountId;
  await f.engine.setMode({mode: 'managed'});
  const state = await idle(f.engine);
  assert.equal(f.calls[0].input.accounts[0].api.editionReports.standard.apiReports.ad.modelRows, 0);
  assert.deepEqual(f.calls[0].input.accounts[0].adPerformance.standard.map(({id, source, conversions}) => [id, source, conversions]),
    [[sameProject, 'browser', null]]);
  assert.deepEqual(f.calls[0].input.accounts[0].actionableProjectIds, []);
  assert.equal(state.lastAnalysis.actions[0].status, 'skipped');
  assert.equal(f.writes.length, 0);
});

test('未授权户的读数和主播汇总不会发给模型，模型不能借另一户的同号项目写入', async t => {
  const f = fixture(t, {analyze: () => result(proposal(right))});
  f.context.businessOrders = {status: 'ready', asOf: start, partial: false, count: 5};
  f.denied.add(right.company + '/' + right.accountId);
  await f.engine.setMode({mode: 'managed'});
  const state = await idle(f.engine);
  const {metrics, businessOrders, accounts} = f.calls[0].input;
  assert.equal(metrics, null);
  assert.equal(businessOrders, null);
  assert.equal(state.lastInput.businessOrders, null);
  assert.deepEqual(accounts[1], {...right, permission: 'unavailable', api: null, browser: null, actionableProjectIds: []});
  assertInputIssue(state.lastInput, right, /报表权限待核/u);
  assert.match(state.error, /对应的智擎项目/u);
  assert.equal(f.writes.length, 0);
});

test('托管停耗待确认后继续分析，缺数打断停耗提示时维持禁止提交，需重新授权', async t => {
  const f = fixture(t, {analyze: () => result(proposal(left))});
  f.context.activeSession.spendIdle = {status: 'pending_end'};
  await f.engine.setMode({mode: 'managed'});
  const first = await idle(f.engine);
  assert.equal(first.mode, 'managed');
  assert.match(first.writeBlock, /停耗待确认/u);
  assert.equal(first.lastInput.submitted, true);
  assert.equal(first.lastInput.actionableProjectCount, 0);
  assertInputIssue(first.lastInput, left, /停耗待确认/u);
  assert.equal(first.lastAnalysis.actions[0].status, 'skipped');
  assert.match(first.lastAnalysis.actions[0].note, /停耗待确认/u);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.writes, []);
  f.advance(start + period, () => {
    f.context.accounts = [readings(left, start + period, {spendFen: 550}), readings(right, start + period)];
  });
  assert.equal((await idle(f.engine)).lastInput.actionableProjectCount, 0);
  assert.equal(f.calls[1].input.accounts[0].adPerformance.standard[0].spendFen, 550);
  f.advance(start + 2 * period, () => {
    f.context.activeSession.spendIdle = null;
    f.context.accounts = [readings(left, start + 2 * period), readings(right, start + 2 * period)];
  });
  const stillBlocked = await idle(f.engine);
  assert.match(stillBlocked.writeBlock, /请重新授权托管/u);
  assert.equal(stillBlocked.lastInput.actionableProjectCount, 0);
  assert.equal(stillBlocked.lastAnalysis.actions[0].status, 'skipped');
  assert.deepEqual(f.writes, []);
  await f.engine.setMode({mode: 'off'});
  await f.engine.setMode({mode: 'managed'});
  const resumed = await idle(f.engine);
  assert.equal(resumed.writeBlock, null);
  assert.equal(resumed.lastInput.actionableProjectCount, 2);
  assert.equal(resumed.lastAnalysis.actions[0].status, 'verified');
  assert.equal(f.writes.length, 1);
});

test('待确认下播拦住在途模型回包，即使页面观察到待确认后状态暂时恢复', async t => {
  for (const clearBeforeReply of [false, true]) await t.test(clearBeforeReply ? '回包前恢复' : '回包时仍待确认', async t => {
    const pending = Promise.withResolvers();
    t.after(() => pending.resolve(result()));
    const f = fixture(t, {analyze: () => pending.promise});
    await f.engine.setMode({mode: 'managed'});
    await nextTurn();
    assert.deepEqual(f.calls[0].input.accounts[0].actionableProjectIds, [sameProject]);
    f.context.activeSession.spendIdle = {status: 'pending_end'};
    if (clearBeforeReply) {
      const observed = f.engine.state();
      assert.match(observed.writeBlock, /停耗待确认/u);
      assert.equal(observed.lastInput.actionableProjectCount, 2, '保留当时已送入模型的可执行项');
      delete f.context.activeSession.spendIdle;
    }
    pending.resolve(result(proposal(left)));
    const state = await idle(f.engine);
    assert.equal(state.mode, 'managed');
    assert.equal(state.lastAnalysis.actions[0].status, 'skipped');
    assert.match(state.lastAnalysis.actions[0].note, /停耗待确认/u);
    assert.deepEqual(f.writes, []);
  });
});

test('准备浏览器开关后进入待确认时，最终权限检查及一次性许可回调均拦住点击', async t => {
  const reached = Promise.withResolvers(), continueSubmit = Promise.withResolvers();
  t.after(() => continueSubmit.resolve());
  const f = fixture(t, {analyze: () => result(proposal(left), proposal(right)), submit: async request => {
    reached.resolve(request);
    await continueSubmit.promise;
    assert.equal(await request.checkReportAccess(request.signal), false);
    assert.equal(request.checkAllowed(), false);
    assert.throws(() => request.onBrowserCommit(Date.now() + 1000, 1000), /托管许可已撤销/u);
    return {status: 'skipped'};
  }});
  await f.engine.setMode({mode: 'managed'});
  const original = await reached.promise;
  assert.equal(original.checkAllowed(), true);
  f.context.activeSession.spendIdle = {status: 'pending_end'};
  continueSubmit.resolve();
  const state = await idle(f.engine);
  assert.equal(f.writes.length, 1, '第二户也不能再开始准备新开关');
  assert.deepEqual(state.lastAnalysis.actions.map(a => a.status), ['skipped', 'skipped']);
  for (const action of state.lastAnalysis.actions) assert.match(action.note, /停耗待确认/u);
});

test('智擎项目未采集付费时需要重新按本场方向授权', async t => {
  for (const explicit of [false, true]) await t.test(explicit ? '本场仅授权暂停' : '沿用旧调用', async t => {
    const f = fixture(t, {analyze: () => result(proposal(left), proposal(right, sameProject, 'enable'))});
    if (explicit) f.context.managedPolicy = {allowEnable: false, allowPause: true, targetCostFen: null, spendAlertFen: null};
    const read = at => [spendOnlyReadings(left, at, true), spendOnlyReadings(right, at, false)];
    f.context.accounts = read(start);
    await f.engine.setMode({mode: 'managed'});
    assert.equal((await idle(f.engine)).lastInput.actionableProjectCount, 0);
    assert.equal(f.writes.length, 0, '首个筛选窗口仍待核实');
    f.advance(start + period, () => { f.context.accounts = read(start + period); });
    const current = await idle(f.engine);
    assert.equal(current.error, null);
    const {accounts} = f.calls.at(-1).input;
    assert.deepEqual(accounts.map(a => a.actionableProjectIds), explicit ? [[sameProject], []] : [[], []]);
    assert.deepEqual(current.lastAnalysis.actions.map(a => [a.accountId, a.projectId, a.action, a.status]),
      [[left.accountId, sameProject, 'pause', explicit ? 'verified' : 'skipped'],
        [right.accountId, sameProject, 'enable', 'skipped']]);
    assert.equal(f.writes.length, explicit ? 1 : 0);
    if (explicit) {
      assert.deepEqual(f.opened.map(a => [a.allowEnable, a.allowPause]), [[false, true], [false, true]]);
      assertInputIssue(current.lastInput, right, /本场未授权开启/u);
      assert.match(current.lastAnalysis.actions[1].note, /本场未授权开启/u);
      assert.equal(f.writes[0].accountId, left.accountId);
      assert.equal(f.writes[0].enabled, false);
    } else {
      assertInputIssue(current.lastInput, left, /请重新按本场方向授权托管/u);
      assert.match(current.lastAnalysis.actions[0].note, /请重新按本场方向授权托管/u);
    }
  });
});

test('开启在模型输入和浏览器最终许可均核实本场企业乙成本及警戒线，不使用日常目标', async t => {
  const reached = Promise.withResolvers(), continueSubmit = Promise.withResolvers();
  t.after(() => continueSubmit.resolve());
  const f = fixture(t, {analyze: () => result(proposal(left, sameProject, 'enable')), submit: async request => {
    reached.resolve(request);
    await continueSubmit.promise;
    assert.equal(await request.checkReportAccess(request.signal), false);
    return {status: 'skipped'};
  }});
  f.context.accounts[0] = readings(left, start, {enabled: false});
  f.context.businessOrders = {status: 'ready', partial: false, count: 5, asOf: start};
  f.context.businessGoals = {targetCostFen: 10_000, spendAlertFen: 10_000};
  f.context.managedPolicy = {allowEnable: true, allowPause: false, targetCostFen: 200, spendAlertFen: 1100};
  f.context.metrics.sessionSpendFen = 1001;
  await f.engine.setMode({mode: 'managed'});
  const over = await idle(f.engine);
  assert.deepEqual(f.calls[0].input.accounts[0].actionableProjectIds, []);
  assertInputIssue(over.lastInput, left, /每单成本超过目标/u);
  assert.deepEqual(f.writes, []);

  f.advance(start + period, () => {
    f.context.accounts = [readings(left, start + period, {enabled: false}), readings(right, start + period)];
    f.context.metrics.sessionSpendFen = 1000;
  });
  const request = await reached.promise;
  assert.equal(request.checkAllowed(), true);
  assert.equal(Object.hasOwn(f.calls[1].input, 'businessGoals'), false);
  assert.deepEqual(f.calls[1].input.accounts[0].actionableProjectIds, [sameProject]);
  f.context.metrics.sessionSpendFen = 1100;
  continueSubmit.resolve();
  const active = await idle(f.engine);
  assert.equal(active.lastAnalysis.actions[0].status, 'skipped');
  assert.match(active.lastAnalysis.actions[0].note, /消耗已达警戒线/u);
});

test('开启提议回包时复核订单时效、同户执行依据、本场方向和场次内各户权限', async t => {
  for (const revised of ['orders', 'expired', 'changed', 'policy', 'peerAccess']) await t.test(revised, async t => {
    const pending = Promise.withResolvers();
    t.after(() => pending.resolve(result()));
    const f = fixture(t, {analyze: () => pending.promise});
    f.context.accounts[0] = readings(left, start, {enabled: false});
    f.context.managedPolicy = {allowEnable: true, allowPause: false, targetCostFen: 250, spendAlertFen: 1200};
    f.context.businessOrders = {status: 'ready', partial: false, count: 5, asOf: start};
    await f.engine.setMode({mode: 'managed'});
    await nextTurn();
    assert.deepEqual(f.calls[0].input.accounts[0].actionableProjectIds, [sameProject]);
    if (revised === 'orders') f.context.businessOrders.status = 'stale';
    else if (revised === 'expired') f.advance(start + period);
    else if (revised === 'policy') f.context.managedPolicy = null;
    else if (revised === 'peerAccess') f.denied.add(right.company + '/' + right.accountId);
    else f.context.accounts[0] = readings(left, start, {enabled: false, spendFen: 550});
    pending.resolve(result(proposal(left, sameProject, 'enable')));
    const state = await idle(f.engine);
    assert.equal(state.lastAnalysis.actions[0].status, 'skipped');
    assert.match(state.lastAnalysis.actions[0].note, {
      orders: /企业乙实单数或更新时间待核/u, expired: /原执行依据已过期/u, changed: /已更换同户同日/u,
      policy: /托管条件已变化/u, peerAccess: /本场消耗覆盖待核/u,
    }[revised]);
    assert.deepEqual(f.writes, []);
  });
});

test('一户登记窗口失败时保留告警和读数，另一户可独立执行', async t => {
  const f = fixture(t, {analyze: () => result(proposal(left), proposal(right)), record(grant, window) {
    if (grant.accountId === left.accountId) throw new Error('offline-sensitive-ledger-detail');
    return window;
  }});
  await f.engine.setMode({mode: 'managed'});
  const state = await idle(f.engine);
  assertInputIssue(state.lastInput, left, /托管执行依据登记暂未完成/u);
  assert.deepEqual(state.lastAnalysis.actions.map(a => a.status), ['skipped', 'verified']);
  assert.deepEqual(f.writes.map(w => w.accountId), [right.accountId]);
  assert.doesNotMatch(f.calls[0].request.input, /offline-sensitive-ledger-detail/u);
});

test('登记执行窗口后本户报表更新时，批量资格只保留两帧签名相同的项目', async t => {
  const ids = [sameProject, extraProject];
  const f = fixture(t, {analyze: () => result(proposal(left), proposal(left, extraProject)), record(grant, window) {
    if (grant.accountId === left.accountId) {
      const current = readings(left, start, {ids});
      current.api.editionReports.standard.apiReports.ad.rows[0].spendFen++;
      f.context.accounts[0] = current;
    }
    return window;
  }});
  f.context.accounts[0] = readings(left, start, {ids});
  f.context.openingProjects[0].projectIds = ids;
  await f.engine.setMode({mode: 'managed'});
  const state = await idle(f.engine);
  assert.equal(state.error, null);
  assert.deepEqual(f.calls[0].input.accounts[0].actionableProjectIds, [extraProject]);
  assertInputIssue(state.lastInput, left, /已更换同户同日/u);
  assert.deepEqual(state.lastAnalysis.actions.map(row => row.status), ['skipped', 'verified']);
  assert.deepEqual(f.writes.map(row => row.projectId), [extraProject]);
});

test('下播或换户会终止尚未返回的模型轮次', async t => {
  for (const changed of ['session', 'accounts']) await t.test(changed, async t => {
    const slow = Promise.withResolvers();
    const f = fixture(t, {analyze: () => slow.promise});
    await f.engine.setMode({mode: 'managed'});
    await nextTurn();
    assert.equal(f.calls.length, 1);
    if (changed === 'session') f.context.activeSession = null;
    else f.context.accounts.pop();
    slow.resolve(result(proposal(left)));
    await nextTurn();
    assert.equal(f.calls[0].request.signal.aborted, true);
    assert.equal(f.engine.state().mode, 'off');
    assert.equal(f.engine.state().lastAnalysis, null);
    assert.equal(f.timers.size, 0);
    assert.equal(f.writes.length, 0);
  });
});

test('最后一次平台权限检查拦住报告权限或开场清单已被撤销的指令', async t => {
  for (const revoked of ['permission', 'opening']) await t.test(revoked, async t => {
    const reached = Promise.withResolvers(), release = Promise.withResolvers();
    t.after(() => release.resolve());
    const clicks = [];
    const f = fixture(t, {analyze: () => result(proposal(left)), submit: async request => {
      reached.resolve();
      await release.promise;
      if (!await request.checkReportAccess(request.signal) || !request.checkAllowed()) {
        return {status: 'skipped', note: '原许可已撤销'};
      }
      clicks.push(request.projectId);
      return {status: 'verified', observed: false};
    }});
    await f.engine.setMode({mode: 'managed'});
    await reached.promise;
    if (revoked === 'permission') f.denied.add(left.company + '/' + left.accountId);
    else f.context.openingProjects.shift();
    release.resolve();
    assert.equal((await idle(f.engine)).lastAnalysis.actions[0].status, 'skipped');
    assert.deepEqual(clicks, []);
  });
});

test('关闭会立即撤销后续许可，并等已交付浏览器许可回执后移交', async t => {
  const receipt = Promise.withResolvers();
  const f = fixture(t, {analyze: () => result(proposal(left)), submit: request => {
    receipt.resolve(request.onBrowserCommit(Date.now() + 1000, 1000));
    return {status: 'uncertain', note: '等待原指令'};
  }});
  await f.engine.setMode({mode: 'managed'});
  const confirm = await receipt.promise;
  let stopped = false;
  const off = f.engine.setMode({mode: 'off'}).then(() => { stopped = true; });
  assert.equal(f.engine.state().mode, 'off');
  assert.equal(f.writes[0].checkAllowed(), false);
  await nextTurn();
  assert.equal(stopped, false);
  confirm(false);
  await off;
  assert.equal(stopped, true);
  assert.equal(f.timers.size, 0);
  assert.equal(f.released.length, 2);
});

test('自主模式将成本与目标单量作为偏好，保留已核实零单、超标、达标和未知之间的区别', async t => {
  for (const [label, orders, expected, writes] of [
    ['零单', {status:'ready', partial:false, count:0}, 0, 1],
    ['成本超标或目标已达', {status:'ready', partial:false, count:4}, 4, 1],
    ['订单未回传', {status:'pending', partial:true, count:0}, null, 1],
    ['停耗且直播待确认', {status:'ready', partial:false, count:2}, 2, 0],
  ]) await t.test(label, async t => {
    let writesSeen = 0;
    const autonomous = {
      list: async () => ({ads: [{id: '123', projectId:'124', enabled:false}], readAt:start, complete:true}),
      catalog: async () => ({templates: [], capabilities:{canCreate:false}}),
      async run(input) { assert.equal(await input.checkAllowed(), true); writesSeen++; return {status:'verified'}; },
    };
    const f = fixture(t, {autonomous, analyze: () => result({
      action:'enable', edition:'marketing', adId:'123', reason:'复查本场节奏后决定试投',
    })});
    f.context.managedPolicy = {strategy:'autonomous', ...right, targetCostFen:1, targetOrderCount:3};
    f.context.officialRoomLiving = label !== '停耗且直播待确认';
    f.context.activeSession.spendIdle = {status:'pending_end'};
    f.context.businessOrders = {...orders, asOf:start};
    await f.engine.setMode({mode:'managed'});
    const state = await idle(f.engine);
    assert.equal(state.error, null);
    const {progress, account} = f.calls[0].input;
    assert.equal(account.accountId, right.accountId);
    assert.equal(progress.actualPaid, expected);
    assert.equal(progress.remainingToTarget, expected === null ? null : Math.max(0, 3 - expected));
    assert.equal(progress.costPerOrderFen, expected ? 1000 / expected : null);
    assert.equal(writesSeen, writes);
  });
});

test('自主决策返回前换场会收回投放许可，旧回复不能写入', async t => {
  const arrived = Promise.withResolvers(), resume = Promise.withResolvers();
  const autonomous = {
    list: async () => ({ads: [{id:'123', enabled:true}], readAt:start, complete:true}),
    catalog: async () => ({templates:[], capabilities:{canCreate:false}}),
    run: () => assert.fail('场次已变更'),
  };
  const f = fixture(t, {autonomous, async analyze() {
    arrived.resolve();
    await resume.promise;
    return result({action:'pause', edition:'standard', adId:'123', reason:'复核后暂停'});
  }});
  f.context.managedPolicy = {strategy:'autonomous', ...left, targetCostFen:500, targetOrderCount:4};
  await f.engine.setMode({mode:'managed'});
  await arrived.promise;
  f.context.activeSession = null;
  resume.resolve();
  await nextTurn();
  assert.equal(f.engine.state().mode, 'off');
});

test('自主盘点、模板服务和回读的原始诊断不会传给模型', async t => {
  const diagnostic = 'session_cookie=fixture-private-evidence';
  const autonomous = {
    reconcile: async () => ({action:'readback', status:'uncertain', note:diagnostic}),
    list: async () => { throw new Error(diagnostic); },
    catalog: async () => ({templates:[], capabilities:{canCreate:false, reason:diagnostic}}),
  };
  const f = fixture(t, {autonomous});
  f.context.managedPolicy = {strategy:'autonomous', ...right, targetCostFen:500, targetOrderCount:3};
  await f.engine.setMode({mode:'managed'});
  const {lastInput, error} = await idle(f.engine);
  assert.equal(error, null);
  assert.ok(lastInput.accounts[0].issues.includes('标准版建单连接当前不可用'));
  assert.ok(!f.calls[0].request.input.includes(diagnostic));
});
