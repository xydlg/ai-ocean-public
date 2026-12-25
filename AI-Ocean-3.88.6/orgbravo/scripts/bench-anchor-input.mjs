// node scripts/bench-anchor-input.mjs [baseline-checkout]
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {setImmediate} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const [baseline, ...extra] = process.argv.slice(2);
if (extra.length) throw new Error('最多传入一个优化前源码目录');
const owner = {company: 'orgalpha', accountId: '998801'};
const statDate = '2026-12-08', initialAt = Date.parse(statDate + 'T12:00:15+08:00');
const rawStandard = Symbol.for('ai-ocean.simple.rawStandard');
const empty = new Set();
const fields = {spendFen: 349, impressions: 1283, clicks: 60};

async function load(root) {
  const get = name => import(root ? pathToFileURL(resolve(root, 'src/simple/' + name + '.mjs')) :
    new URL('../src/simple/' + name + '.mjs', import.meta.url));
  const [{createAnchorAI}, {apiEvidence, browserEvidence}, modes] =
    await Promise.all([get('anchor-ai'), get('anchor-ai-input'), get('modes')]);
  return {createAnchorAI, apiEvidence, browserEvidence, ...modes};
}

function fixture(size) {
  const material = Array.from({length: 8}, (_, i) => ({id: String(50_000 + i), ...fields, paid: i % 2}));
  const projects = Array.from({length: size}, (_, i) => ({id: String(10_000 + i), ...fields, enabled: true,
    materialCount: material.length, materials: material}));
  const units = projects.map(({id, ...row}, i) => ({id: String(30_000 + i), projectId: id, ...row}));
  const rawProjects = projects.map(({id, enabled, spendFen, impressions, clicks}, i) =>
    ({id, switchOn: enabled, spend: spendFen / 100, impr: impressions, clicks, projectPage: Math.floor(i / 100) + 1}));
  const adReport = (edition, rows) => ({dataTopic: edition === 'standard' ? 'STD_BASIC_DATA' : 'BASIC_DATA',
    idField: edition === 'standard' ? 'cdp_project_id' : 'cdp_promotion_id', total: rows.length, complete: true,
    rows: rows.map(({id}) => ({id, ...fields, conversions: 0}))});
  const editionReports = {
    standard: {status: 'ok', skippedReports: ['material'], apiReports: {ad: adReport('standard', projects)}},
    marketing: {status: 'ok', apiReports: {ad: adReport('marketing', units),
      material: {dataTopic: 'MATERIAL_DATA', idField: 'material_id', total: size, complete: true,
        rows: units.map(({id}, i) => ({id: String(60_000 + i), promotionId: id, ...fields, conversions: 0}))}}},
  };
  const projectIds = projects.slice(-80).map(row => row.id);
  function sample(at) {
    const minute = new Date(at + 8 * 3_600_000).toISOString().slice(11, 16);
    const updated = statDate.slice(5) + ' ' + minute + '更新';
    const pageUpdates = Array.from({length: Math.ceil(size / 100)}, (_, i) => ({page: i + 1, updated}));
    const common = {...owner, statDate, sampledAt: at, collectionStatus: 'ok'};
    const grouped = rows => ({statDate, status: 'ok', projects: rows, projectCount: rows.length, spendFilterMinFen: 10,
      platformAt: at - 15_000, capturedAt: at});
    const browser = {...common, source: 'oceanengine-browser',
      browserEditions: {standard: grouped(projects), marketing: grouped(units)}};
    Object.defineProperty(browser, rawStandard, {value: {accountId: owner.accountId, day: statDate, updated,
      capturedAt: new Date(at).toISOString(), fullData: true, spendFilterMinFen: 10, listUpdates: [updated],
      pageUpdates, stats: {projectPages: pageUpdates.length}, projects: rawProjects}});
    return {...owner, api: {...common, source: 'oceanengine-api', editionReports}, browser};
  }
  return {sample, projectIds};
}

async function managedRound(version, {sample, projectIds}) {
  let at = initialAt, timer, input;
  const id = 'fixture-anchor';
  const context = {id, accounts: [sample(at)], activeSession: {id: 'fixture-live', startedAt: at - 600_000},
    openingProjects: [{...owner, projectIds}], managedPolicy: {allowEnable: false, allowPause: true}};
  const engine = version.createAnchorAI({id, clock: () => at, getContext: () => context, getModel: () => 'offline',
    schedule(work) { timer = work; return 1; }, unschedule() { timer = null; },
    checkAccess: async () => true,
    control: {async open(_, scope, createdAt) { return {...scope, createdAt}; }, async release() {}, close() {},
      async record() { return {roundId: 'fixture-window', switchProjects: projectIds, expiresAt: at + 120_000}; },
      async apply() { assert.fail('离线基准不提交平台动作'); }},
    ai: {async analyze(request) {
      input = request.input;
      return {summary: '离线夹具分析', decisions: []};
    }},
  });
  async function finish() {
    await setImmediate();
    const state = engine.state();
    assert.equal(state.running, false);
    assert.equal(state.error, null);
    assert.ok(input);
    return input;
  }
  try {
    await engine.setMode({mode: 'managed'});
    await finish();
  } catch (error) {
    await engine.close();
    throw error;
  }
  return {
    async run() {
      input = null;
      at += version.analysisInterval;
      context.accounts = [sample(at)];
      timer();
      return finish();
    },
    close: () => engine.close(),
  };
}

async function compare(name, shape, runners, repeats, check) {
  const outputs = await Promise.all(runners.map(run => run()));
  outputs.forEach(check);
  if (baseline) assert.deepEqual(outputs[0], outputs[1], name);
  const samples = runners.map(() => []);
  const order = runners.map((_, index) => index);
  const warmup = 5, measured = 15;
  for (let round = 0; round < warmup + measured; round++) {
    for (const index of round % 2 ? order.toReversed() : order) {
      const start = performance.now();
      for (let i = 0; i < repeats; i++) await runners[index]();
      if (round >= warmup) samples[index].push((performance.now() - start) / repeats);
    }
  }
  const percentile = (values, p) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1];
  const ms = values => ({medianMs: percentile(values, 0.5), p95Ms: percentile(values, 0.95)});
  const candidate = ms(samples.at(-1)), before = baseline && ms(samples[0]);
  console.log(JSON.stringify({name, ...shape, repeats, warmup, measured, candidate,
    ...(before && {baseline: before, speedup: before.medianMs / candidate.medianMs})}));
}

const candidate = await load();
const versions = baseline ? [await load(baseline), candidate] : [candidate];
for (const rows of [200, 5000]) {
  const data = fixture(rows);
  const read = data.sample(initialAt);
  for (const limit of [80, 1]) {
    const work = versions.map(version => () => ({
      api: version.apiEvidence(read.api, limit, empty), browser: version.browserEvidence(read.browser, limit, empty),
    }));
    await compare('model evidence', {rowsPerList: rows, limit}, work, limit === 1 ? 120 : 30, output => {
      assert.equal(output.api.editionReports.standard.apiReports.ad.rows.length, limit);
      assert.equal(output.browser.browserEditions.standard.projects.length, limit);
    });
  }
  const grant = {projectIds: data.projectIds, allowEnable: false, allowPause: true};
  const work = versions.map(version => () => version.proofsFor ?
    version.proofsFor(read, data.projectIds, grant, initialAt, initialAt) :
    new Map(data.projectIds.map(id => [id, version.proofFor(read, id, grant, initialAt, initialAt)]).filter(([, proof]) => proof)));
  await compare('switch qualification', {rowsPerList: rows, candidates: data.projectIds.length}, work, rows === 200 ? 20 : 3,
    proofs => assert.equal(proofs.size, data.projectIds.length));

  const engines = await Promise.all(versions.map(version => managedRound(version, data)));
  try {
    await compare('managed model input', {rowsPerList: rows, candidates: data.projectIds.length}, engines.map(engine => engine.run), 1, output => {
      const account = JSON.parse(output).accounts[0];
      assert.deepEqual(account.actionableProjectIds, data.projectIds);
      assert.equal(account.browser.browserEditions.standard.projectCount, rows);
    });
  } finally {
    await Promise.all(engines.map(engine => engine.close()));
  }
}
