// node scripts/bench-report-paths.mjs [path/to/1.01-baseline-checkout]
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDashboard } from '../src/dashboard/store.mjs';
import { transaction } from '../src/runtime/transaction.mjs';

const [baseline, ...extra] = process.argv.slice(2);
if (extra.length) throw new Error('最多传入一个优化前的源码目录。');

async function loadVersions(file) {
  const candidate = import(new URL('../' + file, import.meta.url));
  return baseline ? Promise.all([import(pathToFileURL(resolve(baseline, file))), candidate]) : [await candidate];
}

async function compare(name, versions, run, repetitions, check = () => {}) {
  // 所有数据均为固定夹具。完整核对返回值，不把断言开销计入耗时。
  const outputs = [];
  for (const version of versions) outputs.push(await run(version));
  if (baseline) assert.deepStrictEqual(outputs[0], outputs[1], name);
  for (const output of outputs) check(output);

  const warmupRounds = 2, measuredRounds = 19;
  const indexes = versions.map((_, index) => index);
  const samples = versions.map(() => []);
  for (let round = 0; round < warmupRounds + measuredRounds; round++) {
    for (const index of (round % 2 === 0 ? indexes : indexes.toReversed())) {
      const start = performance.now();
      for (let i = 0; i < repetitions; i++) await run(versions[index]);
      if (round >= warmupRounds) samples[index].push((performance.now() - start) / repetitions);
    }
  }
  for (const times of samples) times.sort((a, b) => a - b);
  const percentile = (times, fraction) => times[Math.ceil(times.length * fraction) - 1];
  const candidateMs = percentile(samples.at(-1), 0.5);
  const candidateP95Ms = percentile(samples.at(-1), 0.95);
  const result = {name, warmupRounds, measuredRounds, repetitions, candidateMs, candidateP95Ms};
  if (baseline) {
    result.baselineMs = percentile(samples[0], 0.5);
    result.baselineP95Ms = percentile(samples[0], 0.95);
    result.speedup = result.baselineMs / candidateMs;
  }
  console.log(JSON.stringify(result));
}

const accounts = Array.from({length: 10_000}, (_, i) => ({
  account_id: String(i + 1), account_type: 'AD', account_name: '测试户' + i,
}));
const directoryClient = {
  async get(path, {page}) {
    if (path === 'oauth2/advertiser/get/') return {list: [{account_id: '42', account_type: 'CUSTOMER_ADMIN', is_valid: true}]};
    assert.equal(path, 'v3.0/customer_center/account/list/');
    return {accounts: accounts.slice((page - 1) * 100, page * 100),
      page_info: {page, page_size: 100, total_page: 100, total_number: accounts.length}};
  },
};
await compare('授权目录，10,000 户、100 页', await loadVersions('src/observation/api-accounts.mjs'),
  api => api.discoverAdvertisers(directoryClient), 4);

const date = '2026-11-22';
const at = Date.parse(date + 'T10:00:00Z');
const totals = {spendFen: 100, impressions: 3, clicks: 2, conversions: 1};
const pages = Array.from({length: 5}, (_, page) => Array.from({length: 20}, (_, row) => ({
  id: String(1000 + 20 * page + row), name: '测试广告', ...totals,
})));
const sampleClient = {
  async readReportRange() { return {days: [{date, ...totals}], totals}; },
  async readReportDetails({level, page}) {
    return {total: 100, page, pageSize: 20, rows: pages[page - 1], sortField: 'test_id', idField: 'test_id',
      idLabel: '测试ID', dataTopic: level === 'ad' ? 'ad' : 'material'};
  },
};
await compare('双版采样，400 行、20 页', await loadVersions('src/dashboard/api-sample.mjs'),
  api => api.captureApiSample(sampleClient, {accountId: '123'}, at), 60);

const dimensions = Array.from({length: 250}, (_, i) => ({name: '测试维度' + i, field: 'test_' + i}));
dimensions.push({name: '项目ID', field: 'cdp_project_id', sort_able: true}, {name: '项目名称', field: 'project_name'});
const config = {list: [{data_topic: 'STD_BASIC_DATA', dimensions,
  metrics: ['stat_cost', 'show_cnt', 'click_cnt', 'convert_cnt'].map(field => ({field}))}]};
const detailClient = {
  async get(path) {
    if (path === 'v3.0/report/custom/config/get/') return config;
    assert.equal(path, 'v3.0/report/custom/get/');
    return {page_info: {total_number: 0, total_page: 0, page_size: 20, page: 1}, rows: []};
  },
};
const request = {advertiserId: '42', level: 'ad', page: 1, startDate: date, endDate: date, edition: 'standard'};
await compare('首次解析明细配置，252 个维度', await loadVersions('src/observation/ad-detail-report.mjs'),
  api => api.fetchDetailReport(detailClient, request), 70);

const scope = {company:'orgalpha', accountId:'90071992547409000'};
const capturedAt = Date.parse(date + 'T10:00:00+08:00');
const browserVersions = await loadVersions('src/simple/data.mjs');

function materialRows(count) {
  return Array.from({length:count}, (_, i) => ({id:String(4001+i), name:'合成素材'+i,
    spend:(i % 1134)/100, shows:i % 32, clicks:i % 3, paid:i % 71 === 0 ? 1 : 0}));
}

function browserReports(projectCount, materialCount) {
  const common = {...scope, fullData:true, spendFilterMinFen:10, updated:'11-22 10:00更新'};
  const allRows = materialRows(materialCount);
  const sum = (rows, field) => rows.reduce((n, row) => n + row[field], 0);
  const summary = rows => ({
    spend:rows.reduce((n, row) => n + Math.round(row.spend*100), 0)/100,
    shows:sum(rows,'shows'), clicks:sum(rows,'clicks'), paid:sum(rows,'paid'),
  });
  // Model the independent copies produced by transporting the full list and the sorted selection.
  const listed = allRows.toSorted((a, b) => b.spend-a.spend);
  const material = {kind:'table', totalCount:materialCount, allRows, rows:listed, summary:summary(allRows)};
  const units = Array.from({length:projectCount}, (_, i) => ({
    id:String(1001+i), projectId:String(2001+i), name:'合成广告'+i,
    spend:10+i, shows:i % 4, clicks:i % 3, paid:i % 8, material:structuredClone(material),
  }));
  const projects = units.map(({id,name,spend,shows,clicks,paid}) =>
    ({id,name,spend,impr:shows,clicks,pay:paid,materialCount,
      materials:allRows.map(({shows,paid,...row}) => ({...row,impr:shows,pay:paid}))}));
  return {legacy:{...common, edition:'旧版', date, totalCount:projectCount, units, summary:summary(units)},
    zhiqing:{...common, day:date, projects}};
}

for (const [projects, materials, repetitions] of [[1,1,200], [30,25,60], [80,250,8]]) {
  const reports = browserReports(projects, materials);
  const platform = {
    async capture({browserEdition}) { return reports[browserEdition]; },
    async captureInventory() { return {...scope, statDate:date, complete:true, projects:[]}; },
  };
  const clients = {[scope.company]:{async checkSharedAccounts() { return true; }}};
  const services = browserVersions.map(({createDataSources}) =>
    createDataSources({clients, platform, clock:() => capturedAt, liveSessionFile:null}));
  try {
    await compare('1.01 双版浏览器采集，每版 '+projects+' 个广告 × '+materials+' 条素材',
      services, service => service.captureBrowser(scope), repetitions, frame => {
        assert.equal(frame.collectionStatus, 'ok');
        assert.equal(frame[Symbol.for('ai-ocean.simple.rawStandard')], reports.zhiqing);
        for (const {projectCount, projects:rows} of Object.values(frame.browserEditions)) {
          assert.equal(projectCount, projects);
          assert.equal(rows.at(-1).materialSelection.scannedCount, materials);
          assert.equal(rows.at(-1).materials[0].paid, 1);
        }
      });
  } finally {
    for (const service of services) service.close();
  }
}

const historyVersions = await loadVersions('src/dashboard/business-evidence.mjs');
const minute = 60_000;
async function historicalReport({source, rounds, projects, materials, frozen = true}) {
  const directory = mkdtempSync(join(tmpdir(), 'ai-ocean-report-bench-'));
  let store;
  try {
    store = openDashboard(directory, {company:scope.company});
    const {db} = store;
    const sid = 'historical-fixture', id = '00000000-0000-4000-8000-000000007001';
    const asOf = capturedAt + rounds*minute;
    const plan = {id, company:scope.company, anchor:'合成主播', startsAt:new Date(capturedAt).toISOString(),
      endsAt:new Date(asOf).toISOString(), accountIds:[scope.accountId]};
    const member = {sid, accountId:scope.accountId, created:capturedAt, cutoff:capturedAt,
      openedAt:frozen ? capturedAt : null, sampleSource:source};
    db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES (?, ?, ?, 'stopped', 'observe', 0)")
      .run(sid, JSON.stringify({...scope, planId:id, sampleSource:source}), capturedAt);
    const insert = db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES (?, ?, ?, 1, ?, ?, 'off')");
    const rows = materialRows(materials).map(({id,name,spend,shows,clicks,paid}) =>
      ({id,name,spendFen:Math.round(spend*100),impressions:shows,clicks,paid}));
    transaction(db, () => {
      for (let i = 0; i < rounds; i++) {
        const at = capturedAt + i*minute;
        const summary = {source:'oceanengine-'+source, ...scope, statDate:date, visibleAt:at, collectionStatus:'ok'};
        const ads = Array.from({length:projects}, (_, j) => ({
          id:String(j+1001), name:'合成广告'+j, spendFen:i*130+j, paid:i+j,
        }));
        let data;
        if (source === 'browser') {
          const group = {statDate:date, platformAt:at, status:'ok', listReconciliation:'matched', projectCount:projects,
            spendFen:ads.reduce((n, row) => n + row.spendFen, 0), paid:ads.reduce((n, row) => n + row.paid, 0)};
          summary.browserEditions = {standard:group, marketing:group};
          const units = ads.map(row => ({...row, entityType:'unit', projectId:row.id, materials:rows}));
          data = {...summary, browserEditions:{standard:{...group, projects:ads.map(row => ({...row, materials:rows}))},
            marketing:{...group, projects:units}}};
        } else {
          const coverage = {ad:{total:projects,complete:true}, material:{total:materials,complete:true}};
          const group = {status:'ok', totals, apiReports:coverage};
          summary.editionReports = {standard:group, marketing:group};
          const full = {...group, apiReports:{ad:{...coverage.ad, rows:ads}, material:{...coverage.material, rows}}};
          data = {...summary, editionReports:{standard:full, marketing:full}};
        }
        insert.run('round-'+i, sid, at, JSON.stringify(data), JSON.stringify(summary));
      }
    });
    db.exec('PRAGMA query_only=ON');
    const perEdition = projects+' 个广告'+(source === 'api' ? '、' : ' × ')+materials+' 条素材';
    const name = '旧版经营复盘，'+rounds+' 轮'+(source === 'api' ? '双版 API' : '双版浏览器')+
      '，每版 '+perEdition+(frozen ? '' : '，旧记录缺冻结范围');
    await compare(name, historyVersions, api => api.readBusinessEvidence(db, plan, [member], [scope.accountId], asOf), 1, report => {
      const view = report.all[0];
      assert.equal(view.accountId, scope.accountId);
      if (source === 'browser' && frozen) {
        assert.equal(view.byEdition.standard.windows, rounds-1);
        assert.equal(view.byEdition.marketing.windows, rounds-1);
      } else assert.deepEqual(view.byEdition, {});
      if (!frozen) assert.match(view.gaps.join(' '), /缺少当时冻结的采集范围/u);
    });
  } finally {
    try { store?.close(); }
    finally { rmSync(directory, {recursive:true, force:true}); }
  }
}

await historicalReport({source:'api', rounds:720, projects:100, materials:100});
await historicalReport({source:'browser', rounds:240, projects:10, materials:100});
await historicalReport({source:'browser', rounds:240, projects:24, materials:100, frozen:false});
