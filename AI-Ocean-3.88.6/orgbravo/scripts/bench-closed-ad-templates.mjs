import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {performance} from 'node:perf_hooks';

const modulePath = 'src/simple/closed-ad-platform.mjs';
const candidate = fileURLToPath(new URL('../', import.meta.url));
const roots = process.argv[2] ? [resolve(process.argv[2]), candidate] : [candidate];
const sources = await Promise.all(roots.map(root => import(pathToFileURL(join(root, modulePath)))));
const scope = {company: 'orgbravo', accountId: '987654321098765432', edition: 'marketing'};
const tokenEnv = 'AI_OCEAN_CLOSED_AD_TEST_TOKEN';
const accountId = JSON.rawJSON(scope.accountId);
const permissions = ['project', 'promotion'].flatMap(layer => ['list', 'create', 'delete'].map(action =>
  (action === 'list' ? 'GET' : 'POST') + ' /open_api/v3.0/' + layer + '/' + action + '/'));
const root = await mkdtemp(join(tmpdir(), 'closed-ad-catalog-bench-'));
const configFile = join(root, 'closed-ad-platform.json');
const clock = () => Date.parse('2026-12-09T02:00:00Z');
const options = {configFile, clock, env: {[tokenEnv]: 'offline-benchmark-token'}, fetchImpl: () => assert.fail('Bench reached network')};
const open = api => api.createClosedAdPlatform(options);
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

function template(i, videos) {
  const id = 'synthetic-template-' + i;
  const preview = {mode: 'dry_run', advertiser_id: accountId, project_endpoint: '/v3.0/project/create/',
    promotion_endpoint: '/v3.0/promotion/create/', missing_fields: [],
    preflight_summary: {online_material_snapshot: true},
    selected_plan_template: {name: id, bindings: {advertiser_id: accountId, channel: 'marketing'}},
    project_payload: {advertiser_id: accountId, operation: 'DISABLE', name: id,
      delivery_setting: {budget_mode: 'BUDGET_MODE_DAY', budget: 123.45, cpa_bid: 15.79}},
    promotion_payload: {advertiser_id: accountId, operation: 'DISABLE', name: id, project_id: '{{project_id}}',
      promotion_materials: {video_material_list: Array.from({length: videos}, (_, index) => ({
        video_id: 'synthetic-video-' + i + '-' + index, video_cover_id: 'synthetic-cover-' + index,
        item_id: JSON.rawJSON(String(987654321098765400n + BigInt(index))),
        aweme_id: JSON.rawJSON(String(987654321098768900n + BigInt(index))),
      }))}}};
  const reviewedRevision = sources[0].marketingPreviewRevision(scope, id, JSON.stringify(preview));
  for (const api of sources) assert.equal(api.marketingPreviewRevision(scope, id, JSON.stringify(preview)), reviewedRevision);
  return {id, name: id, reviewedRevision, preview};
}

async function elapsed(api, method, expected, n) {
  const start = performance.now();
  for (let i = 0; i < n; i++) {
    const value = await api[method](scope);
    assert.equal(value.capabilities?.canCreate ?? value.canCreate, true);
    if (value.templates) assert.equal(value.templates.length, expected);
  }
  return (performance.now() - start) / n;
}

try {
  for (const [count, materials] of [[1, 2], [20, 50], [60, 120]]) {
    const templates = Array.from({length: count}, (_, i) => template(i, materials));
    const config = JSON.stringify({version: 1, mode: 'execute', accounts: [{...scope, tokenEnv, templates,
      authorization: {evidence: 'offline-grant-scope', verifiedAt: '2026-12-09T00:00:00Z',
        expiresAt: '2026-12-09T04:00:00Z', permissions}}]});
    await writeFile(configFile, config, {mode: 0o600});
    for (const method of ['capabilities', 'listTemplates']) {
      const versions = sources.map(open);
      const expected = await versions[0][method](scope);
      for (const api of versions) assert.deepEqual(await api[method](scope), expected);
      const iterations = count > 20 ? 12 : 40;
      const times = versions.map(() => []);
      for (let round = 0; round < 7; round++) {
        for (let order = 0; order < versions.length; order++) {
          const version = (round + order) % versions.length;
          times[version].push(await elapsed(versions[version], method, count, iterations));
        }
      }
      console.log(JSON.stringify({templates: count, materialsPerTemplate: materials, bytes: Buffer.byteLength(config),
        method, iterations, results: times.map((samples, i) => ({root: roots[i], p50Ms: +median(samples).toFixed(4)}))}));
    }
  }
} finally { await rm(root, {recursive: true, force: true}); }
