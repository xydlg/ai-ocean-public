import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {createAnchorAI} from '../src/simple/anchor-ai.mjs';
import {createModes, proofFor, proofsFor} from '../src/simple/modes.mjs';
import {createWorkspace} from '../src/simple/workspace.mjs';
import {switchReadings} from './helpers/simple-switch-readings.mjs';

test('单户分析按原行数上限向模型提供派生指标，清理旧报表的转化成本', async t => {
  const at = Date.parse('2026-12-08T12:00:00+08:00');
  const selection = {company:'orgalpha', accountId:'9988'};
  const statDate = '2026-12-08';
  const base = {spendFen:349, impressions:1283, clicks:60, conversions:9};
  const archivedMetrics = {costPerConversionFen:39};
  const totals = {...base, ...archivedMetrics};
  const row = {id:'8', ...base, ...archivedMetrics};
  const api = {...selection, source:'oceanengine-api', statDate, sampledAt:at - 5_000,
    collectionStatus:'ok', editionReports:{
      standard:{status:'ok', totals, skippedReports:['material'], apiReports:{
        ad:{dataTopic:'STD_BASIC_DATA', idField:'cdp_project_id', page:1, total:124, ...archivedMetrics, rows:[
          {id:'9', ...base, company:'orgbravo'}, {id:'10', ...base, endDate:'2026-12-07'}, row,
          ...Array.from({length:121}, (_, i)=>({id:String(1000+i), ...base})),
        ]},
        material:{rows:[{id:'7', ...base}]},
      }},
      marketing:{status:'ok', dailyDataTopic:'STD_BASIC_DATA', totals:{...base}, apiReports:{
        ad:{dataTopic:'STD_BASIC_DATA', rows:[{id:'12', ...base}]},
        material:{dataTopic:'MATERIAL_DATA', idField:'material_id', page:1, total:1,
          rows:[{id:'11', spendFen:100, impressions:1000, clicks:0, conversions:0, ...archivedMetrics}]},
      }},
    }};
  const dispatched = Promise.withResolvers();
  const modes = createModes({clock:()=>at, getModel:()=>'fixture', getData:()=>({...selection, api}),
    checkAccess:async target=>target.company===selection.company && target.accountId===selection.accountId,
    schedule:()=>1, unschedule:()=>{}, ai:{async analyze(request) {
      dispatched.resolve(request);
      return {summary:'已检查同户同日的广告数据', decisions:[]};
    }},
  });
  t.after(()=>modes.close());
  await modes.setMode({mode:'analysis'});
  const request = await dispatched.promise;
  const input = JSON.parse(request.input);
  const {standard, marketing} = input.api.editionReports;
  const derived = {ctrPercent:4.68, cpcFen:6, cpmFen:272};
  assert.deepEqual(standard.totals, {...base, ...derived});
  assert.equal(standard.apiReports.ad.modelRows, 120);
  assert.deepEqual(standard.apiReports.ad.rows[0], {id:'8', ...base, ...derived});
  assert.equal(standard.apiReports.ad.rows.at(-1).id, '1118');
  assert.deepEqual(standard.skippedReports, ['material']);
  assert.equal(Object.hasOwn(standard.apiReports, 'material'), false);
  assert.equal(marketing.totals, null);
  assert.equal(Object.hasOwn(marketing.apiReports, 'ad'), false);
  assert.deepEqual(marketing.apiReports.material.rows[0], {id:'11', spendFen:100, impressions:1000, clicks:0,
    conversions:0, ctrPercent:0, cpcFen:null, cpmFen:100});
  assert.match(request.instructions, /具体转化目标未知.*企业乙订单分别解读.*低样本只供参考.*跳过智擎 API 素材/u);
  assert.doesNotMatch(request.instructions, /costPerConversionFen|每次平台转化的消耗/u);
  assert.doesNotMatch(request.input, /"costPerConversionFen"\s*:/u);
  assert.ok(request.input.length < 256 * 1024);
  assert.deepEqual(totals, {...base, ...archivedMetrics});
  assert.deepEqual(row, {id:'8', ...base, ...archivedMetrics});
});

test('启停按同户、同日、同智擎项目核对真实采集投影，项目订单继续未知', async t => {
  const owner = {company: 'orgalpha', accountId: '9988'}, projectId = '00108';
  const at = Date.parse('2026-12-08T12:00:15+08:00'), from = at - 15_000;
  const scope = {projectIds: [projectId], allowPause: true};
  const readings = (time = at, fields) => switchReadings({scope: owner, projectId, at: time, conversions: null, ...fields});
  const valid = await readings();
  const prove = (value, now = at) => proofFor(value, projectId, scope, now, from);
  const original = prove(valid);
  assert.ok(original);
  assert.equal(original.expected, true);
  assert.equal(original.expiresAt, at + 120_000);
  const project = valid.browser.browserEditions.standard.projects[0];
  assert.equal(Object.hasOwn(project, 'paid'), false);
  assert.equal(project.materials[0].paid, 2);
  assert.equal(prove(await readings(at + 1_000), at + 1_000).signature, original.signature);
  assert.notEqual(prove(await readings(at + 1_000, {impressions: 151}), at + 1_000).signature, original.signature);
  assert.equal(prove(valid, at + 120_000), null);

  const raw = Symbol.for('ai-ocean.simple.rawStandard');
  const invalid = [
    ['无 API', selection => { selection.api = null; }],
    ['另一企业日报', ({api}) => { api.company = 'orgbravo'; }],
    ['明细发送自另一户', (_selection, report) => { report.rows[0].advertiserId = '9989'; }],
    ['项目报表口径为标准版单元', (_selection, report) => { report.level = 'material'; }],
    ['报表明细范围跨日', (_selection, report) => { report.rows[0].endDate = '2026-12-07'; }],
    ['报表读取失败', ({api}) => { api.editionReports.standard.errors.ad = '读取失败'; }],
    ['目标 ID 分页重复', (_selection, report) => { report.rows.push({...report.rows[0]}); }],
    ['报表少展点', (_selection, report) => { delete report.rows[0].clicks; }],
    ['浏览器投影少展点', ({browser}) => { delete browser.browserEditions.standard.projects[0].impressions; }],
    ['浏览器投影和原始开关不一致', ({browser}) => { browser[raw].projects[0].switchOn = false; }],
    ['浏览器原始 ID 属于另一户', ({browser}) => { browser[raw].projects[0].accountId = '9989'; }],
    ['逐页平台时钟不一致', ({browser}) => { browser[raw].pageUpdates.push({page: 2, updated: '12-08 11:59更新'}); }],
    ['原始回执缺失', selection => { selection.browser = {...selection.browser}; }],
  ];
  for (const [name, modify] of invalid) await t.test(name, async () => {
    const selection = await readings();
    modify(selection, selection.api.editionReports.standard.apiReports.ad);
    assert.equal(prove(selection), null);
  });
});

test('一轮资格核验保留候选顺序，并核对整张原始清单及明细尾部重复 ID', async () => {
  const owner = {company: 'orgalpha', accountId: '9988'};
  const ids = ['00108', '00207', '00306', '00405', '00504', '00603'];
  const [first, duplicate, ambiguous, disagrees, archived, ungranted] = ids;
  const at = Date.parse('2026-12-08T12:00:15+08:00'), from = at - 15_000;
  const selection = await switchReadings({scope: owner, projectId: first, at});
  const report = selection.api.editionReports.standard.apiReports.ad;
  const group = selection.browser.browserEditions.standard;
  const raw = selection.browser[Symbol.for('ai-ocean.simple.rawStandard')];
  for (const list of [report.rows, group.projects, raw.projects]) {
    list.push(...ids.slice(1).map(id => ({...list[0], id})));
  }
  group.projects.find(row => row.id === archived).paid = 3;
  const scope = {projectIds: ids.slice(0, -1), allowPause: true};
  const requested = [archived, first, ungranted, Number(first), duplicate, ambiguous, disagrees];
  const valid = proofsFor(selection, requested, scope, at, from);
  assert.deepEqual([...valid.keys()], [archived, first, duplicate, ambiguous, disagrees]);
  for (const [id, proof] of valid) assert.deepEqual(proofFor(selection, id, scope, at, from), proof);

  report.rows.push({...report.rows[1], accountId: '9989'});
  report.ambiguousIds = [ambiguous];
  raw.projects.find(row => row.id === disagrees).switchOn = false;
  assert.deepEqual([...proofsFor(selection, requested, scope, at, from)], [
    [archived, valid.get(archived)], [first, valid.get(first)],
  ]);
  raw.projects.push({...raw.projects.find(row => row.id === ungranted)});
  assert.deepEqual([...proofsFor(selection, requested, scope, at, from)], [[archived, valid.get(archived)]]);
});

test('历史项目付费记录仍拒绝明确跨版、跨日、跨来源和失败的浏览器证据', async t => {
  const owner = {company: 'orgalpha', accountId: '9988'}, projectId = '00108';
  const at = Date.parse('2026-12-08T12:00:15+08:00'), from = at - 15_000;
  const scope = {projectIds: [projectId], allowPause: true};
  const invalid = [
    ['组别冲突', (browser, group) => { group.edition = 'marketing'; }],
    ['项目统计日冲突', (browser, group, project) => { project.day = '2026-12-07'; }],
    ['项目来源冲突', (browser, group, project) => { project.source = 'oceanengine-api'; }],
    ['读取失败', browser => { browser.error = '浏览器未核实'; }],
  ];
  for (const [name, alter] of invalid) await t.test(name, async () => {
    const selection = await switchReadings({scope: owner, projectId, at});
    const {browser} = selection;
    const group = browser.browserEditions.standard, [project] = group.projects;
    project.paid = 2;
    assert.ok(proofFor(selection, projectId, scope, at, from));
    alter(browser, group, project);
    assert.equal(proofFor(selection, projectId, scope, at, from), null);
  });
});

test('旧工作区仍能还原选户、读取两源，并按原请求开启单户分析', async t => {
  const at = Date.parse('2026-12-08T12:00:00+08:00');
  const account = {company: 'orgalpha', accountId: '9988', name: '旧版账户'};
  const frames = await switchReadings({scope: account, projectId: '701', at});
  const analysis = Promise.withResolvers();
  const workspace = createWorkspace({clock: () => at, selection: {read: () => account, save: target => assert.equal(target, account)},
    preferences: {read: () => ({model: 'preferred'})},
    sources: {close() {}, listAccounts: async () => ({accounts: [account], errors: {}}), checkAccess: async () => true,
      captureApi: async () => frames.api, captureBrowser: async () => frames.browser},
    ai: {status: async () => ({connected: true, sharing: true}), cachedModels: () => ['other', 'preferred'],
      async analyze(request) {
        analysis.resolve(request);
        return {summary: '本户已分析', decisions: []};
      }}});
  t.after(() => workspace.close());
  await workspace.start();
  const state = await workspace.state();
  assert.equal(state.account, account);
  assert.equal(state.collection.api.data, frames.api);
  assert.equal(state.collection.browser.data, frames.browser);
  await assert.rejects(workspace.command('collect', {...account, company: 'orgbravo'}), {status: 409});
  await workspace.command('mode', {...account, mode: 'analysis'});
  const {model, input} = await analysis.promise;
  assert.equal(model, 'preferred');
  assert.equal(JSON.parse(input).accountId, account.accountId);
});

test('托管模块导入期间关闭时，旧单户和主播模式均不会建立控制器', {timeout: 3_000}, async t => {
  const at = Date.parse('2026-12-08T12:00:00+08:00');
  const owner = {company: 'orgalpha', accountId: '9988'}, projectId = '701';
  const selection = await switchReadings({scope: owner, projectId, at});
  const common = {clock: () => at, getModel: () => 'fixture', checkAccess: async () => assert.fail('关停后检查授权')};
  const views = {
    'modes.mjs': () => createModes({...common, getData: () => selection}),
    'anchor-ai.mjs': () => createAnchorAI({...common, id: 'anchor', getContext: () => ({id: 'anchor',
      accounts: [owner], activeSession: {id: 'session', startedAt: at - 1}})}),
  };
  for (const [entry, factory] of Object.entries(views)) await t.test(entry, async sub => {
    const key = 'simple-control-loading-' + entry;
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    globalThis[key] = {entered, finish, create: () => assert.fail('关停后建立控制器')};
    const url = 'data:text/javascript,' + encodeURIComponent(`
      const fake = globalThis[${JSON.stringify(key)}];
      fake.entered.resolve();
      await fake.finish.promise;
      export const createControl = fake.create;
    `);
    const hooks = registerHooks({resolve(specifier, context, nextResolve) {
      return specifier === './control.mjs' && context.parentURL?.endsWith('/src/simple/' + entry)
        ? {url, shortCircuit: true} : nextResolve(specifier, context);
    }});
    sub.after(() => { finish.resolve(); hooks.deregister(); delete globalThis[key]; });
    const engine = factory();
    const enabling = engine.setMode({mode: 'managed', scope: {projectIds: [projectId], allowEnable: false, allowPause: true}});
    await entered.promise;
    const closing = engine.close();
    finish.resolve();
    const [state] = await Promise.all([enabling, closing]);
    assert.equal(state.mode, 'off');
    assert.equal(engine.state().nextAnalysisAt, null);
  });
});
