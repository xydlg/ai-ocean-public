import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import test from 'node:test';
import {createAnchorAI} from '../src/simple/anchor-ai.mjs';
import {scopedApiGroups} from '../src/simple/modes.mjs';

const at = Date.parse('2026-12-09T12:00:00+08:00');
const scope = {company: 'orgbravo', accountId: '00314'};
const common = {...scope, statDate: '2026-12-09', sampledAt: at, collectionStatus: 'ok'};
const row = (id, name) => ({id, name, spendFen: 200, clicks: 5, impressions: 20});
const group = projects => ({status: 'ok', projects, projectCount: projects.length, platformAt: at, capturedAt: at});
const browser = {source: 'oceanengine-browser', ...common, browserEditions: {
  standard: group([row('007', '夏季广告'), row('11', '第二个项目')]),
  marketing: group([{...row('007', '同号单元'), projectId: '234'}]),
}};
const api = {source: 'oceanengine-api', ...common, editionReports: {
  marketing: {status: 'partial', apiReports: {
    ad: {idField: 'cdp_promotion_id', dataTopic: 'BASIC_DATA', rows: [row('14', '报表中的单元')]},
    material: {idField: 'material_id', dataTopic: 'MATERIAL_DATA', rows: [row('15', '素材')]},
  }},
}};

function recommendation(edition, adId, extra) {
  return {...scope, edition, adId, suggestion: '今日有点击，等下一轮对比点击成本。', ...extra};
}

const requestedBatch = request => JSON.parse(request.instructions.split('\n').at(-1));

async function analyze(t, result, sources = {browser, api}, context = {}) {
  const id = 'anchor-fixture';
  const requests = [];
  const engine = createAnchorAI({id, clock: () => at, getModel: () => 'offline-fixture',
    getContext: () => ({id, accounts: [{...scope, ...sources}], ...context}), checkAccess: () => true,
    ai: {analyze(input) { requests.push(input); return typeof result === 'function' ? result(input, requests.length) : result; }},
  });
  t.after(() => engine.close());
  await engine.setMode({mode: 'analysis'});
  for (let i = 0; i < 10 && engine.state().running; i++) await setImmediate();
  const state = engine.state();
  assert.equal(state.running, false);
  assert.equal(state.error, null);
  return {state, analysis: state.lastAnalysis, request: requests[0], requests};
}

test('全部广告建议按关注优先级返回，同号项目、单元及纯 API 广告分别核实，显示本机采到的名称', async t => {
  const a = recommendation('marketing', '007'), b = recommendation('standard', '007'), c = recommendation('marketing', '14');
  const {analysis, request} = await analyze(t, {adAdvice: [
    {...a, adName: '模型编造名称'}, a, b, c, recommendation('standard', '11'),
  ], decisions: [{...scope, projectId: '007', action: 'enable', reason: '不应执行'}]});
  assert.match(request.instructions, /只返回 JSON 对象 \{"adAdvice"/u);
  assert.doesNotMatch(request.instructions, /"decisions"/u);
  assert.doesNotMatch(request.input, /夏季广告|报表中的单元/u);
  assert.deepEqual(analysis.adAdvice, [{...a, adName: '同号单元'}, {...b, adName: '夏季广告'}, {...c, adName: '报表中的单元'},
    recommendation('standard', '11', {adName: '第二个项目'})]);
  assert.deepEqual(analysis.actions, []);
  assert.equal(analysis.adviceNotice, undefined);
});

test('错户、版别、父项目、素材、测试广告、私密与过长理由均不冒充本轮广告', async t => {
  const {analysis} = await analyze(t, {adAdvice: [
    recommendation('marketing', '007', {accountId: '123'}),
    recommendation('standard', '007', {company: 'orgalpha'}),
    recommendation('standard', '14'), recommendation('marketing', '234'), recommendation('marketing', '15'),
    recommendation('standard', '11'), recommendation('marketing', '007', {suggestion: '参考退款'}),
    recommendation('standard', '007', {suggestion: '长'.repeat(97)}),
  ]}, {api, browser}, {testExclusions: [{...scope, standard: {projectIds: ['11']}}]});
  assert.deepEqual(analysis.adAdvice, []);
  assert.match(analysis.adviceNotice, /还有 3 个广告待补建议/u);
  assert.deepEqual(analysis.missingAds.map(row => [row.edition, row.adId]).sort(), [['marketing', '007'], ['marketing', '14'], ['standard', '007']]);
});

test('两版只为有效消耗大于零的广告分析并补齐建议，零值和未知不占限额', async t => {
  const zeroSpend = Array.from({length: 80}, (_, i) => ({id: String(100 + i), spendFen: 0}));
  const reports = {...api, editionReports: {
    standard: {status: 'ok', apiReports: {ad: {idField: 'cdp_project_id', rows: [
      ...zeroSpend, {id: '200', spendFen: 1}, {id: '201', spendFen: -1, impressions: 0, clicks: 0, conversions: 0},
    ]}}},
    marketing: {status: 'ok', apiReports: {ad: {idField: 'cdp_promotion_id', rows: [
      {id: '300', clicks: 5}, {id: '301', spendFen: 0, conversions: 1}, {id: '302', spendFen: 20},
    ]}}},
  }};
  const browserReadings = {...browser, browserEditions: {
    standard: group([{id: '100', spendFen: 100}, {id: '201', spendFen: 1, impressions: 50, clicks: 5}]),
    marketing: group([{id: '300', impressions: 100}, {id: '301', spendFen: 99}, {id: '303', spendFen: 0, clicks: 5}]),
  }};
  const first = [recommendation('standard', '200'), recommendation('marketing', '302')];
  const afterFallback = recommendation('standard', '201');
  const excluded = [recommendation('standard', '100'), recommendation('standard', '179'),
    ...['300', '301', '303'].map(id => recommendation('marketing', id))];
  // The legacy single-account report applies its positive-spend filter before the row limit.
  for (const {edition, reports: levels} of scopedApiGroups(reports, 1, new Set())) {
    assert.deepEqual(levels.find(level => level.level === 'ad').rows.map(row => row.id),
      edition === 'standard' ? ['200'] : ['302']);
  }
  const {analysis, request, requests} = await analyze(t, (req, n) => {
    if (n === 1) return {adAdvice: [...excluded, ...first]};
    assert.deepEqual(requestedBatch(req), [[scope.company, scope.accountId, 'standard', '201']]);
    return {adAdvice: [...excluded, afterFallback]};
  }, {api: reports, browser: browserReadings});
  const account = JSON.parse(request.input).accounts[0];
  const {standard, marketing} = account.api.editionReports;
  assert.equal(standard.apiReports.ad.modelRows, 2);
  assert.equal(Object.hasOwn(standard.apiReports.ad, 'rows'), false);
  assert.deepEqual(account.adPerformance.standard.map(({id, spendFen}) => [id, spendFen]), [['200', 1], ['201', 1]]);
  const [, filled] = account.adPerformance.standard;
  assert.deepEqual(filled.browserFallback, ['spendFen']);
  assert.deepEqual([filled.impressions, filled.clicks, filled.conversions], [0, 0, 0]);
  assert.equal(marketing.apiReports.ad.modelRows, 1);
  assert.deepEqual(account.adPerformance.marketing.map(({id, spendFen}) => [id, spendFen]), [['302', 20]]);
  assert.equal(requests.length, 2);
  assert.deepEqual(analysis.adAdvice, [...first, afterFallback]);
  assert.equal(analysis.missingAds, undefined);
});

test('本轮只补缺少的同版同户身份，补回前不覆盖已有建议', async t => {
  const first = [recommendation('marketing', '14'), recommendation('standard', '11'), recommendation('marketing', '007')];
  const last = recommendation('standard', '007');
  const {analysis, requests} = await analyze(t, (req, n) => {
    if (n === 1) return {adAdvice: first};
    assert.deepEqual(requestedBatch(req), [[scope.company, scope.accountId, 'standard', '007']]);
    return {adAdvice: [{...first[0], suggestion: '先前建议不应被重复项覆盖'}, last]};
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].input, requests[1].input);
  assert.deepEqual(analysis.adAdvice.map(({edition, adId, suggestion}) => [edition, adId, suggestion]),
    [...first, last].map(({edition, adId, suggestion}) => [edition, adId, suggestion]));
  assert.equal(analysis.adviceNotice, undefined);
});

test('补充请求失败保留有效建议，逐个列出待补对象', async t => {
  const first = [recommendation('marketing', '14'), recommendation('standard', '11'), recommendation('marketing', '007')];
  const {analysis} = await analyze(t, (_req, n) => {
    if (n === 1) return {adAdvice: first};
    throw new Error('分析请求超时');
  });
  assert.equal(analysis.adAdvice.length, 3);
  assert.match(analysis.adviceNotice, /还有 1 个广告待补建议.*分析请求超时/u);
  assert.deepEqual(analysis.missingAds, [{...scope, edition: 'standard', adId: '007', adName: '夏季广告'}]);
});

test('请求补充建议前撤回授权会中止整轮并丢弃结果', async t => {
  const id = 'anchor-fixture';
  let allowed = true, calls = 0;
  const engine = createAnchorAI({id, clock: () => at, getModel: () => 'offline-fixture',
    getContext: () => ({id, accounts: [{...scope, browser, api}]}), checkAccess: () => allowed,
    ai: {analyze() {
      calls++;
      allowed = false;
      return {adAdvice: [recommendation('standard', '007')]};
    }},
  });
  t.after(() => engine.close());
  await engine.setMode({mode: 'analysis'});
  await setImmediate();
  assert.equal(calls, 1);
  assert.equal(engine.state().mode, 'off');
  assert.equal(engine.state().lastAnalysis, null);
});

test('大批广告使用完整快照评选全场重点，逐批补齐其余建议', async t => {
  const ads = Array.from({length: 56}, (_, i) => row(String(i + 100), ''));
  const first = [153, 149, 155].map(id => recommendation('standard', String(id)));
  const {analysis, requests} = await analyze(t, (req, n) => {
    if (n === 1) {
      assert.match(req.instructions, /全场最需要关注的前三个/u);
      assert.equal(JSON.parse(req.input).accounts[0].adPerformance.standard.length, 56);
      return {adAdvice: first};
    }
    const ids = requestedBatch(req);
    assert.ok(ids.length > 0 && ids.length <= 24);
    return {adAdvice: ids.map(([, , edition, adId]) => recommendation(edition, adId))};
  }, {browser: {...browser, browserEditions: {standard: group(ads)}}});
  assert.equal(requests.length, 4);
  assert.equal(analysis.adAdvice.length, ads.length);
  assert.equal(new Set(analysis.adAdvice.map(item => item.adId)).size, ads.length);
  assert.deepEqual(analysis.adAdvice.slice(0, 3), first);
  assert.equal(analysis.adviceNotice, undefined);
});

test('大批全场重点不足三条时批次顺序不冒充重点排名', async t => {
  const ads = Array.from({length: 26}, (_, i) => row(String(i + 100), ''));
  const focused = [recommendation('standard', '125')];
  const {analysis} = await analyze(t, (req, n) => {
    if (n <= 2) return {adAdvice: focused};
    return {adAdvice: requestedBatch(req)
      .map(([, , edition, adId]) => recommendation(edition, adId))};
  }, {browser: {...browser, browserEditions: {standard: group(ads)}}});
  assert.equal(analysis.focusCount, 1);
  assert.deepEqual(analysis.adAdvice.slice(0, 1), focused);
  assert.equal(analysis.adAdvice.length, ads.length);
  assert.match(analysis.adviceNotice, /当前已确认 1 个重点/u);
});

test('只有账户汇总时明确提示缺少广告明细', async t => {
  const daily = {...api, editionReports: {standard: {status: 'ok', totals: {spendFen: 200}}}};
  const {analysis} = await analyze(t, {adAdvice: []}, {api: daily});
  assert.deepEqual(analysis.adAdvice, []);
  assert.match(analysis.adviceNotice, /缺少广告明细/u);
});

test('采到广告且本轮消耗均为零时跳过模型，保留采集覆盖和提示', async t => {
  const zero = {...row('007', '零消耗广告'), spendFen: 0, conversions: 2};
  const reports = {...api, editionReports: {
    standard: {status: 'ok', apiReports: {ad: {idField: 'cdp_project_id', dataTopic: 'STD_BASIC_DATA',
      rows: [zero], total: 1, complete: true}}},
  }};
  const browserReadings = {...browser, browserEditions: {standard: group([zero])}};
  for (const [source, readings] of Object.entries({api: reports, browser: browserReadings})) {
    await t.test(source, async t => {
      const {state, analysis, requests} = await analyze(t, () => assert.fail('零消耗轮次不应调用模型'), {[source]: readings});
      assert.deepEqual(requests, []);
      assert.equal(state.lastInput.submitted, false);
      assert.equal(state.lastInput.accounts[0][source + 'At'], at);
      assert.equal(state.lastInput.accounts[0].adCount, 0);
      assert.match(state.lastInput.notice, /没有可核实的正消耗广告/u);
      assert.equal(analysis.adviceNotice, state.lastInput.notice);
      assert.deepEqual(analysis.adAdvice, []);
      assert.deepEqual(analysis.actions, []);
      assert.equal(analysis.missingAds, undefined);
    });
  }
});

test('标准版报表的父项目字段不能冒充单元，两路名称不一致时保留 ID', async t => {
  const ambiguous = {...api, editionReports: {
    standard: {status: 'ok', apiReports: {ad: {idField: 'cdp_project_id', rows: [row('007', '旧广告名')]}}},
    marketing: {status: 'ok', apiReports: {ad: {idField: 'cdp_project_id', rows: [row('234', '父项目')]}}},
  }};
  const verified = recommendation('standard', '007');
  const {analysis} = await analyze(t, {adAdvice: [recommendation('marketing', '234'), verified]}, {api: ambiguous, browser});
  assert.deepEqual(analysis.adAdvice, [verified]);
});

test('旧回包的已核实项目建议可按新格式展示，保留原有只读结果', async t => {
  const decision = {...scope, projectId: '007', action: 'hold', reason: '今日有点击'};
  const {analysis} = await analyze(t, {summary: '早期回包', decisions: [decision]});
  assert.equal(analysis.summary, '早期回包');
  assert.equal(analysis.missingAds.length, 3);
  assert.deepEqual(analysis.actions, [{...decision, status: 'advice'}]);
  assert.deepEqual(analysis.adAdvice, [recommendation('standard', '007', {adName: '夏季广告', suggestion: '保持当前投放。今日有点击'})]);
});
