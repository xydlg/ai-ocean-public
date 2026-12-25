import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {createAnchorAI} from '../src/simple/anchor-ai.mjs';
import {apiEvidence, testAdExclusions} from '../src/simple/anchor-ai-input.mjs';
import {readManagedPolicy} from '../src/simple/anchor-policy.mjs';
import {takeoverRequestId} from '../src/simple/anchor-takeover.mjs';
import {switchReadings} from './helpers/simple-switch-readings.mjs';

const at = Date.parse('2026-12-08T12:00:00+08:00');
const statDate = '2026-12-08';
const anchorId = 'anchor-takeover', sessionId = 'live-takeover';
const account = {company: 'orgalpha', accountId: '1234567890123456789'};
const projectId = '2345678901234567890', promotionId = '3456789012345678901';
const standard = {...account, edition: 'standard', projectId, budgetFen: 3200};
const marketing = {...account, edition: 'marketing', projectId, promotionId, budgetFen: 3200, requestId: 'created-42'};
const template = {...account, edition: 'marketing', templateId: '主播甲 关闭模板', templateRevision: 'a'.repeat(64)};
const goals = {allowEnable: true, allowPause: true, targetCostFen: 1000, spendAlertFen: 10_000};
const creation = {action: 'create_closed', reason: '本场固定关闭模板已授权'};
const enable = {...account, edition: 'standard', projectId, action: 'enable', reason: '关闭项目日预算在本场授权内'};
const analysis = (...decisions) => ({summary: '本场核对新广告开关和经营证据', decisions});

function frame(time, enabled = false) {
  return {...account, source: 'oceanengine-browser', sampledAt: time, completedAt: time, statDate, collectionStatus: 'partial',
    browserEditions: {standard: {status: 'empty', statDate, spendFilterMinFen: 10, projects: [], capturedAt: time}},
    inventory: {accountId: account.accountId, edition: 'zhiqing', source: 'oceanengine-browser', timeZone: 'Asia/Shanghai',
      statDate, startedAt: time, readAt: time, projectCount: 1, projectComplete: true, projects: [{id: projectId}],
      projectSwitches: {listReadAt: time, rows: [{id: projectId, enabled, readAt: time}]},
      evidence: {projectList: {complete: true, total: 1}}}};
}

function fixture(t, adapters = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'anchor-takeover-'));
  const context = {id: anchorId, activeSession: {id: sessionId, startedAt: at - 60_000}, openingProjects: [],
    accounts: [{...account, api: null, browser: null}], metrics: {sessionSpendFen: 0, sessionPaid: 0, costPerOrderFen: null, partial: false},
    businessOrders: {status: 'ready', count: 0, partial: false, asOf: at}, takeoverEvidence: []};
  const inputs = [], engines = [];
  let now = at, nextAction = analysis(), onTick;
  const newEngine = () => {
    const engine = createAnchorAI({id: anchorId, directory, clock: () => now, getModel: () => 'fixture', getContext: () => context,
      checkAccess: async () => true, schedule: callback => { onTick = callback; return 1; }, unschedule: () => { onTick = null; },
      control: {release() {}, close() {}, open() { assert.fail('新广告必须保留独立授权'); }}, ...adapters,
      ai: {async analyze({input}) { inputs.push(JSON.parse(input)); return nextAction; }}});
    engines.push(engine);
    return engine;
  };
  t.after(async () => {
    try { for (const engine of engines) await engine.close(); }
    finally { rmSync(directory, {recursive: true, force: true}); }
  });
  return {context, inputs, newEngine, clock: () => now, propose(value) { nextAction = value; },
    advance(update) {
      now += 120_000;
      context.businessOrders.asOf = now;
      update?.(now);
      assert.ok(onTick);
      onTick();
    }};
}

async function idle(engine) {
  for (let i = 0; i < 80 && engine.state().running; i++) await nextTurn();
  const state = engine.state();
  assert.equal(state.running, false);
  return state;
}

test('固定模板支持中文空格和摘要修订，并保留数字修订类型', () => {
  for (const templateRevision of [template.templateRevision, 7]) {
    const policy = readManagedPolicy({allowEnable: false, allowPause: false, createClosed: {...template, templateRevision}});
    assert.equal(policy.createClosed.templateId, template.templateId);
    assert.equal(policy.createClosed.templateRevision, templateRevision);
  }
  for (const bad of [{templateId: '模板\u0000'}, {templateId: ' '}, {templateId: '甲'.repeat(161)},
    {templateRevision: 'a\u202E8'}, {templateRevision: []}, {templateRevision: 0}, {materialId: '100'}]) {
    assert.throws(() => readManagedPolicy({...goals, createClosed: {...template, ...bad}}), {status: 400});
  }
  assert.throws(() => readManagedPolicy({...goals, takeoverExecution: 'live'}), {status: 400});
  assert.throws(() => readManagedPolicy({...goals, takeoverProjects: [{...standard, edition: 'marketing'}]}), {status: 400});
});

test('开场项目授权默认取决于本场是否有新广告范围，并可显式覆盖', () => {
  assert.equal(readManagedPolicy(goals).includeOpeningProjects, undefined);
  assert.equal(readManagedPolicy({...goals, createClosed: template}).includeOpeningProjects, false);
  assert.equal(readManagedPolicy({...goals, takeoverProjects: [standard]}).includeOpeningProjects, false);
  assert.equal(readManagedPolicy({...goals, takeoverProjects: [standard], includeOpeningProjects: true}).includeOpeningProjects, true);
  assert.equal(readManagedPolicy({...goals, includeOpeningProjects: false}).includeOpeningProjects, false);
  assert.throws(() => readManagedPolicy({...goals, includeOpeningProjects: 'true'}), {status: 400});
});

test('开场广告只有在兼容历史或本场明确授权时才进入候选和执行', async t => {
  const oldProjectId = '123402200000003030', pause = {...account, projectId: oldProjectId, action: 'pause', reason: '尝试暂停旧开场项目'};
  const cases = [
    {label: '仅授权关闭建单', policy: {createClosed: template}},
    {label: '仅授权新广告影子接管', policy: {takeoverProjects: [standard], takeoverExecution: 'shadow'}},
    {label: '仅授权新广告真实接管', policy: {takeoverProjects: [marketing], takeoverExecution: 'live'}},
    {label: '明确同时授权开场项目', policy: {takeoverProjects: [standard], includeOpeningProjects: true}, opens: true, writes: true},
    {label: '旧托管条件', policy: {}, opens: true, writes: true},
    {label: '浏览器最终许可前撤回开场授权', policy: {createClosed: template, includeOpeningProjects: true}, opens: true, revoke: true},
  ];
  for (const {label, policy, opens, writes, revoke} of cases) await t.test(label, async t => {
    let opened = 0, sent = 0, asked = 0;
    const f = fixture(t, {control: {release() {}, close() {},
      open(selection, scope, createdAt) {
        opened++;
        assert.deepEqual(scope.projectIds, [oldProjectId]);
        return {...selection, ...scope, createdAt};
      },
      record() { return {roundId: 'confirmed-window', expiresAt: f.clock() + 60_000}; },
      async apply(request) {
        asked++;
        assert.equal(request.checkAllowed(), true);
        if (revoke) {
          f.context.managedPolicy = {...f.context.managedPolicy, includeOpeningProjects: false};
          assert.equal(request.checkAllowed(), false);
          assert.equal(await request.checkReportAccess(), false);
          return {status: 'skipped'};
        }
        sent++;
        return {status: 'verified'};
      },
    }});
    const engine = f.newEngine();
    f.context.openingProjects = [{...account, projectIds: [oldProjectId]}];
    f.context.managedPolicy = {...goals, ...policy};
    const readingsAt = at => switchReadings({scope: account, projectId: oldProjectId, at});
    f.context.accounts = [await readingsAt(at)];
    f.propose(analysis(pause));
    await engine.setMode({mode: 'managed'});
    await idle(engine);
    const fresh = await readingsAt(at + 120_000);
    f.advance(() => { f.context.accounts = [fresh]; });
    const state = await idle(engine), input = f.inputs.at(-1);
    assert.deepEqual(input.accounts[0].browser.browserEditions.standard.projects.map(row => row.id), [oldProjectId]);
    assert.deepEqual(input.accounts[0].actionableProjectIds, opens ? [oldProjectId] : []);
    assert.equal(opened, opens ? 1 : 0);
    assert.equal(asked, opens ? 1 : 0);
    assert.equal(sent, writes ? 1 : 0);
    const [action] = state.lastAnalysis.actions;
    assert.equal(action.status, writes ? 'verified' : 'skipped');
    if (!opens) assert.match(action.note, /未授权调控开场项目/u);
    if (revoke) assert.match(action.note, /托管条件已变化/u);
  });
});

test('零实单和无广告业绩时，独立全量关闭回读支持智擎影子接管', async t => {
  let writes = 0;
  const f = fixture(t, {enableClosedProject() { writes++; }}), engine = f.newEngine();
  f.context.managedPolicy = {...goals, takeoverProjects: [standard]};
  f.context.takeoverEvidence = [{...standard, sessionId, enabled: false, testing: false, verifiedAt: at}];
  f.context.accounts[0].browser = frame(at);
  f.propose(analysis(enable));
  await engine.setMode({mode: 'managed'});
  const first = await idle(engine);
  assert.equal(first.lastAnalysis.actions[0].status, 'skipped');
  assert.match(first.lastAnalysis.actions[0].note, /独立全量/u);
  f.advance(now => { f.context.accounts[0].browser = frame(now); });
  const state = await idle(engine), input = f.inputs.at(-1);
  assert.deepEqual([input.metrics.sessionPaid, input.metrics.costPerOrderFen], [0, null]);
  assert.equal(input.accounts[0].api, null);
  assert.deepEqual(input.accounts[0].browser.browserEditions.standard.projects, []);
  assert.deepEqual(input.accounts[0].actionableProjectIds, []);
  assert.equal(input.accounts[0].takeoverProjects[0].ready, true);
  assert.equal(state.lastAnalysis.actions[0].status, 'shadow');
  assert.equal(writes, 0);
});

test('无资金、无实单证据、当前读取不齐或测试中的智擎项目不能接管', async t => {
  const cases = {
    '剩余消耗额度': f => { f.context.metrics.sessionSpendFen = 8000; },
    '实单数': f => { f.context.businessOrders.count = null; },
    '测试广告': f => { f.context.takeoverEvidence[0].testing = true; },
    '日预算': f => { f.context.takeoverEvidence[0].budgetFen++; },
    '独立全量': f => { f.context.accounts[0].browser.inventory.projectComplete = false; },
    '双读冲突': f => {
      const browser = f.context.accounts[0].browser;
      Object.assign(browser.browserEditions.standard, {status: 'ok', projects: [{id: projectId, enabled: true}]});
    },
  };
  for (const [why, change] of Object.entries(cases)) await t.test(why, async t => {
    const f = fixture(t, {enableClosedProject() { assert.fail('证据不足时禁止提交'); }}), engine = f.newEngine();
    f.context.managedPolicy = {...goals, takeoverProjects: [standard], takeoverExecution: 'live'};
    f.context.takeoverEvidence = [{...standard, sessionId, enabled: false, testing: false, verifiedAt: at - 1000}];
    f.context.accounts[0].browser = frame(at);
    change(f);
    f.propose(analysis(enable));
    await engine.setMode({mode: 'managed'});
    const result = (await idle(engine)).lastAnalysis.actions[0];
    assert.equal(result.status, 'skipped');
    assert.ok(result.note.includes(why === '双读冲突' ? '独立全量' : why), result.note);
  });
});

test('关闭建单可仅用明确模板权限，模型字段校验与跨重启防重复提交', async t => {
  const calls = [];
  const f = fixture(t, {createClosedEditions: ['marketing'], async createClosed(request) {
    calls.push(request);
    assert.equal(await request.checkAllowed(), true);
    throw Error('提交回包中断');
  }});
  const first = f.newEngine();
  f.context.managedPolicy = {allowEnable: false, allowPause: false, createClosed: template};
  f.propose(analysis({...creation, budgetFen: 800}));
  await first.setMode({mode: 'managed'});
  assert.match((await idle(first)).error, /固定模板/u);
  assert.equal(calls.length, 0);
  f.propose(analysis(creation));
  f.advance();
  const partial = (await idle(first)).lastAnalysis.actions[0];
  assert.equal(partial.status, 'uncertain');
  const [request] = calls;
  assert.deepEqual([request.templateId, request.templateRevision, request.purpose, request.enabled, request.sessionId],
    [template.templateId, template.templateRevision, 'production', false, sessionId]);
  assert.equal(request.requestId, takeoverRequestId(anchorId, sessionId, 'create_closed'));
  await first.close();
  const second = f.newEngine();
  f.context.accounts[0].browser = frame(f.clock());
  await second.setMode({mode: 'managed'});
  assert.match((await idle(second)).lastAnalysis.actions[0].note, /原键复核/u);
  assert.equal(calls.length, 1);
});

test('丢失正式建单回包后仅认原键父子回执，随后两层启停分别用独立键', async t => {
  const delivered = [], inspections = [];
  let enabled = false, createCount = 0, loseEnable = true;
  const requestId = takeoverRequestId(anchorId, sessionId, 'create_closed');
  const selected = {...marketing, requestId};
  const f = fixture(t, {createClosedEditions: ['marketing'], async createClosed(request) {
    createCount++;
    assert.equal(request.requestId, requestId);
    assert.equal(await request.checkAllowed(), true);
    throw Error('提交回包丢失');
  }, async controlCreated(request) {
    const observation = () => ({...selected, source: 'oceanengine-browser', complete: true,
      childrenComplete: true, childIds: [promotionId], startedAt: f.clock(), readAt: f.clock(),
      projectEnabled: enabled, promotionEnabled: enabled});
    assert.deepEqual([request.edition, request.requestId, request.projectId, request.promotionId],
      ['marketing', requestId, projectId, promotionId]);
    if (request.action === 'inspect') { inspections.push(request); return observation(); }
    assert.equal(await request.checkAllowed(), true);
    assert.notEqual(request.decisionKey, requestId);
    assert.equal(request.expected, enabled);
    delivered.push(request);
    enabled = request.enabled;
    if (request.enabled && loseEnable) { loseEnable = false; throw Error('浏览器写入回包丢失'); }
    return {status: 'verified', observation: observation()};
  }});
  const engine = f.newEngine();
  f.context.managedPolicy = {...goals, takeoverExecution: 'live', createClosed: {...template, takeoverBudgetFen: 4000}};
  f.propose(analysis(creation));
  await engine.setMode({mode: 'managed'});
  assert.equal((await idle(engine)).lastAnalysis.actions[0].status, 'uncertain');
  const closed = {...selected, enabled: false, testing: false, verifiedAt: at, sessionId};
  f.advance(now => {
    f.context.takeoverEvidence = [{...closed, requestId: '另一个申请'}];
    f.context.accounts[0].browser = frame(now);
  });
  assert.equal((await idle(engine)).lastAnalysis.actions[0].status, 'skipped');
  assert.equal(inspections.length, 0);
  f.context.takeoverEvidence = [closed];
  f.propose(analysis({action: 'enable_created', requestId, reason: '本场授权开启'}));
  f.advance();
  const unconfirmed = (await idle(engine)).lastAnalysis.actions[0];
  assert.equal(unconfirmed.status, 'uncertain');
  f.propose(analysis({action: 'pause_created', requestId, reason: '本场授权暂停'}));
  f.advance(now => { f.context.accounts[0].browser = frame(now); });
  assert.equal((await idle(engine)).lastAnalysis.actions[0].status, 'verified');
  assert.deepEqual(delivered.map(({action}) => action), ['enable_created', 'pause_created']);
  assert.notEqual(delivered[0].decisionKey, delivered[1].decisionKey);
  assert.equal(createCount, 1);
  assert.equal(enabled, false);
});

test('只有匹配原键且第二层未发许可的父关子开可对账，并等下一轮再决定', async t => {
  const cases = [
    {label: '两方向均授权，先恢复全关', followup: 'pause_created'},
    {label: '仅允许开启，可延续原开启', followup: 'enable_created', allowPause: false},
    {label: '回执键不匹配', edit: proof => ({...proof, decisionKey: 'takeover-' + 'c'.repeat(64)})},
    {label: '第二层已发许可', edit: proof => ({...proof, secondLayerSent: true})},
    {label: '混合状态来源未知', edit: () => undefined},
    {label: '父开子关不能用父关子开回执', inverse: true},
  ];
  for (const {label, followup, allowPause = true, edit = proof => proof, inverse} of cases) await t.test(label, async t => {
    const calls = [];
    let projectEnabled = false, promotionEnabled = false, partialReceipt;
    const f = fixture(t, {async controlCreated(request) {
      const observation = () => ({...marketing, source: 'oceanengine-browser', complete: true,
        childrenComplete: true, childIds: [promotionId], startedAt: f.clock(), readAt: f.clock(),
        projectEnabled, promotionEnabled, partialReceipt});
      if (request.action === 'inspect') return observation();
      assert.equal(await request.checkAllowed(), true);
      calls.push(request);
      if (calls.length === 1) {
        projectEnabled = inverse === true;
        promotionEnabled = !projectEnabled;
        partialReceipt = edit({decisionKey: request.decisionKey, action: 'enable', secondLayerSent: false});
        return {status: 'uncertain'};
      }
      assert.equal(request.action, followup);
      assert.deepEqual(request.expectedSwitches, {projectEnabled: false, promotionEnabled: true});
      assert.deepEqual(request.partialReceipt, {decisionKey: calls[0].decisionKey, action: 'enable', secondLayerSent: false});
      assert.notEqual(request.decisionKey, calls[0].decisionKey);
      projectEnabled = promotionEnabled = request.enabled;
      return {status: 'verified', observation: observation()};
    }}), engine = f.newEngine();
    const decision = action => analysis({action, requestId: marketing.requestId, reason: '按本场正式接管授权'});
    f.context.managedPolicy = {...goals, allowPause, takeoverExecution: 'live', takeoverProjects: [marketing]};
    f.context.takeoverEvidence = [{...marketing, enabled: false, testing: false, verifiedAt: at - 1000, sessionId}];
    f.propose(decision('enable_created'));
    await engine.setMode({mode: 'managed'});
    assert.equal((await idle(engine)).lastAnalysis.actions[0].status, 'uncertain');

    f.propose(decision(followup ?? 'pause_created'));
    f.advance();
    const state = await idle(engine), [entry] = f.inputs.at(-1).accounts[0].takeoverProjects;
    assert.deepEqual([entry.projectEnabled, entry.promotionEnabled, entry.enabled, entry.ready],
      [inverse === true, inverse !== true, null, false]);
    assert.equal(calls.length, 1);
    assert.equal(state.lastAnalysis.actions.find(item => item.action !== 'readback').status, 'skipped');
    assert.ok(state.lastInput.accounts[0].issues.includes(entry.issue));
    if (!followup) {
      assert.match(entry.issue, /原键部分回执待人工核对/u);
      assert.equal(entry.partial, undefined);
      assert.equal(state.lastAnalysis.actions.some(action => action.action === 'readback'), false);
      f.advance();
      await idle(engine);
      assert.equal(calls.length, 1);
      return;
    }
    assert.equal(entry.partial, true);
    const readback = state.lastAnalysis.actions.find(item => item.action === 'readback');
    assert.deepEqual([readback.status, readback.decisionKey, readback.projectEnabled, readback.promotionEnabled],
      ['partial', calls[0].decisionKey, false, true]);
    if (allowPause) {
      f.propose(decision('enable_created'));
      f.advance();
      assert.equal((await idle(engine)).lastAnalysis.actions[0].status, 'skipped');
      assert.equal(calls.length, 1);
      assert.equal(f.inputs.at(-1).accounts[0].takeoverProjects[0].action, 'pause_created');
    }
    f.propose(decision(followup));
    f.advance();
    assert.equal((await idle(engine)).lastAnalysis.actions[0].status, 'verified');
    assert.equal(calls.length, 2);
  });
});

test('测试对象按户按版从当前、上轮和素材明细剔除，待核状态只抑制同户同版', async t => {
  const f = fixture(t), engine = f.newEngine();
  const peer = {...account, accountId: '1234567890123456788'};
  const rows = (scope, time) => {
    const base = {...scope, statDate, sampledAt: time, collectionStatus: 'ok'};
    const projectRow = (id, materialId) => ({id, enabled: true, spendFen: 100, impressions: 30, clicks: 5,
      materials: [{id: materialId, projectId: id, spendFen: 40, paid: 1}]});
    const unitRow = (id, parentId, materialId) => ({...projectRow(id, materialId), projectId: parentId,
      materials: [{id: materialId, projectId: parentId, unitId: id, spendFen: 40, paid: 1}]});
    const standardProjects = [projectRow(projectId, '11'), projectRow('88', '12')];
    const marketingUnits = [unitRow(promotionId, projectId, '21'), unitRow('66', '77', '22')];
    const browserGroup = projects => ({statDate, status: 'ok', platformAt: time, capturedAt: time, projects});
    const apiGroup = (ad, material, standard) => ({status: 'ok', apiReports: {
      ad: {idField: standard ? 'cdp_project_id' : 'cdp_promotion_id', complete: true, rows: ad},
      material: {idField: 'material_id', complete: true, rows: [...material, {id: '99', spendFen: 0}]},
    }});
    return {...scope, browser: {...base, source: 'oceanengine-browser', browserEditions: {
      standard: browserGroup(standardProjects), marketing: browserGroup(marketingUnits),
    }}, api: {...base, source: 'oceanengine-api', editionReports: {
      standard: apiGroup(standardProjects, standardProjects.flatMap(x => x.materials), true),
      marketing: apiGroup(marketingUnits, marketingUnits.flatMap(x => x.materials), false),
    }}};
  };
  const refresh = time => { f.context.accounts = [rows(account, time), rows(peer, time)]; };
  const exclusions = {standard: {projectIds: [projectId]}, marketing: {projectIds: [projectId], promotionIds: [promotionId]}};
  const assertRows = (account, edition, adIds, materialIds, apiMaterialIds = materialIds) => {
    const browser = account.browser.browserEditions[edition].projects;
    const reports = account.api.editionReports[edition].apiReports;
    assert.deepEqual(browser.map(row => row.id), adIds);
    assert.deepEqual(browser.flatMap(row => row.materials.map(material => material.id)), materialIds);
    assert.deepEqual(account.adPerformance?.[edition].map(row => row.id) ?? [], adIds);
    const merged = browser.flatMap(row => row.materials.filter(material => material.source === 'api'));
    const apiMaterials = [...merged, ...reports.material?.rows ?? []];
    assert.deepEqual(apiMaterials.map(material => material.id), apiMaterialIds);
  };
  refresh(at);
  await engine.setMode({mode: 'analysis'});
  await idle(engine);
  f.context.testExclusions = [{...account, ...exclusions}];
  f.advance(refresh);
  await idle(engine);
  const [first, other] = f.inputs.at(-1).accounts;
  assertRows(first, 'standard', ['88'], ['12']);
  assertRows(first, 'marketing', ['66'], ['22']);
  assertRows(other, 'standard', [projectId, '88'], ['11', '12'], ['11', '12', '99']);
  assertRows(other, 'marketing', [promotionId, '66'], ['21', '22'], ['21', '22', '99']);
  assert.deepEqual([...new Set(first.adWindows.standard.flatMap(window => window.rows.map(row => row.id)))], ['88']);
  assert.deepEqual([...new Set(first.adWindows.marketing.flatMap(window => window.rows.map(row => row.id)))], ['66']);
  assert.equal(f.context.accounts[0].browser.browserEditions.marketing.projects.length, 2);

  f.context.testExclusions = [{...account, ...exclusions, marketing: {blocked: true}}];
  f.advance(refresh);
  await idle(engine);
  const [blocked, untouched] = f.inputs.at(-1).accounts;
  assertRows(blocked, 'standard', ['88'], ['12']);
  assertRows(blocked, 'marketing', [], []);
  assert.equal(blocked.adWindows?.marketing, undefined);
  assertRows(untouched, 'marketing', [promotionId, '66'], ['21', '22'], ['21', '22', '99']);
});

test('素材明细出现互相冲突的父 ID 时仍排除任一处明确的测试对象', () => {
  const materialReport = (scope, rows) => ({idField: 'material_id', total: rows.length, complete: true, ...scope, rows});
  const apiGroup = material => ({status: 'ok', apiReports: {material}});
  const api = {...account, source: 'oceanengine-api', statDate, sampledAt: at, collectionStatus: 'ok', editionReports: {
    standard: apiGroup(materialReport({projectId}, [{id: '21', projectId: '71'}])),
    marketing: apiGroup(materialReport({promotionId: '72'}, [
      {id: '31', promotionId: '72', unitId: promotionId}, {id: '32', promotionId: '72', unitId: '72'},
    ])),
  }};
  const testScope = {...account, standard: {projectIds: [projectId]}, marketing: {promotionIds: [promotionId]}};
  const exclusions = testAdExclusions({testExclusions: [testScope]}, account);
  const result = apiEvidence(api, 4, new Set(), exclusions).editionReports;
  assert.deepEqual(result.standard.apiReports.material.rows, []);
  assert.equal(result.standard.apiReports.material.total, 1);
  assert.deepEqual(result.marketing.apiReports.material.rows.map(row => row.id), ['32']);
  assert.equal(result.marketing.apiReports.material.total, 2);
});
