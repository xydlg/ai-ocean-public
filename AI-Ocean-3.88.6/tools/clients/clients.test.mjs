import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const run = promisify(execFile);
const {QA_BUILD: build, QA_DISPLAY: display} = process.env;
const project = resolve(import.meta.dirname, '../..');
const settings = {timeout: 180_000, encoding: 'utf8'};
const controls = [
  'version.mjs', 'managed.mjs', 'room-managed.mjs', 'control-evidence.mjs', 'expert-audit.mjs',
  'managed-policy.mjs', 'managed-limits.mjs', 'managed-observation.mjs', 'room-plan.mjs',
  'growth-authorization.mjs', 'growth-risk.mjs', 'operations-evidence.mjs', 'receipt-state.mjs',
  'strategy-choices.mjs', 'strategy-plan.mjs', 'strategy-signals.mjs', 'strategy-windows.mjs',
  'directory-coverage.mjs', 'client-analysis-detail.mjs', 'client-analysis.mjs', 'control-queue.mjs',
  'client-workspace.mjs', 'desk-ops.mjs', 'control-capacity.mjs', 'request-trace.mjs', 'web/inbox.js',
  'client-config.mjs', 'room-modes.mjs', 'web/strategy.js', 'web/strategy.css', 'web/app.js',
  'web/workspace.js', 'web/desk.js', 'web/desk.css', 'web/preferences.js', 'web/preferences.css',
];

async function verify(app, tenant, label, entry) {
  const result = await run(process.execPath, [join(app, 'scripts', tenant + '-' + entry + '.mjs'), '--version'], settings);
  const info = JSON.parse(result.stdout);
  assert.equal(info.build, build);
  assert.equal(info.protocol, '2.0');
  if (entry === 'release-launch') assert.equal(info.version, display);
  const mcp = await run(process.execPath, [join(app, 'scripts', tenant + '-mcp.mjs'), '--version'], settings);
  assert.equal(mcp.stdout.trim(), build);
  const basis = tenant === 'orgbravo' ? 'cost-basis.mjs' : 'ad-management.mjs';
  for (const file of [...controls, basis]) {
    const path = join('src', tenant, file);
    const source = await readFile(join(project, tenant, path), 'utf8');
    let expected = source.replaceAll(/from '\.\/(?:server-config|ocean-data)\.mjs'/gu, "from './client-validation.mjs'");
    if (entry === 'windows' && file === 'client-workspace.mjs') {
      const changes = [
        ['async function browserAvailable(signal)', 'export async function browserExecutable(signal)'],
        ["join(directory, 'ego-browser')", "join(directory, 'ego-browser.exe')"],
        ['await access(file, constants.X_OK);\n      return true;', 'await access(file, constants.X_OK);\n      return file;'],
        ['[browserAvailable(signal),', '[browserExecutable(signal),'],
        ['browserAvailable: available,', 'browserAvailable: Boolean(available),'],
      ];
      for (const [match, replacement] of changes) {
        assert.equal(expected.split(match).length, 2, match);
        expected = expected.replace(match, replacement);
      }
    }
    assert.equal(await readFile(join(app, path), 'utf8'), expected, path);
  }
  const directory = join(app, 'src', tenant);
  const html = await readFile(join(directory, 'web/index.html'), 'utf8');
  const title = entry === 'windows' ? label + ' ' + display + ' 投放工作台 · Windows' :
    tenant === 'orgbravo' ? label + ' ' + display + ' 投放工作台' : label + '投放工作台 · ' + display;
  assert.deepEqual([...html.matchAll(/<title>([^<]+)<\/title>/gu)].map(match => match[1]), [title]);
  assert.ok(html.includes('<span class="brand-name">' + label + ' <span>' + display + '</span></span>'));
  const load = name => import(pathToFileURL(join(directory, name + '.mjs')));
  const {clientBuild, clientVersion, clientProtocol} = await load('client-config');
  assert.deepEqual([clientBuild, clientVersion, clientProtocol], [build, display, '2.0']);
  const {controlFits} = await load('control-capacity');
  assert.equal(controlFits({standard: 8}), true);
  assert.equal(controlFits({standard: 9}), false);
  assert.equal(controlFits({standard: -1}), false);
  const {traceHeaders} = await load('request-trace');
  const trace = traceHeaders()['x-ocean-trace'];
  assert.match(trace, /^[a-f0-9]{32}$/u);
  assert.notEqual(traceHeaders()['x-ocean-trace'], trace);
  const {managedRequest} = await load('managed-policy');
  const expiresAt = Date.parse('2026-12-23T18:00:00+08:00');
  const growth = {mode: 'continuous', autonomous: true, plannedEndAt: expiresAt, expiresAt,
    maxRoomSpendFen: 100000, maxAccountRiskFen: 80000, maxIncreaseFen: 500,
    maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 2000, allowBid: true, allowRate: false, allowEnable: false,
    policyVersion: 'a'.repeat(64), settingsVersion: 'b'.repeat(64)};
  const request = {action: 'start', roomId: '38801', accountIds: ['38802', '38803'], model: 'local',
    targetCostFen: 2000, targetOrders: 50, growth};
  assert.deepEqual(managedRequest(request).growth, growth);
  for (const change of [{allowEnable: true}, {allowRate: true}, {mode: 'first'}, {mode: 'manual'}]) {
    assert.throws(() => managedRequest({...request, growth: {...growth, ...change}}), {status: 400});
  }
  const legacy = {...growth};
  delete legacy.autonomous;
  assert.deepEqual(managedRequest({...request, growth: legacy}).growth, legacy);
  const {bindGrowth, checkGrowth} = await load('growth-authorization');
  const {controlTimes} = await load('directory-coverage');
  const {beijingDay} = await load('../simple/today-live-rooms-time');
  const at = expiresAt - 3_600_000;
  const {roomId, accountIds} = request;
  const [accountId, peer] = accountIds;
  const room = {roomId, accountIds, startedAt: at - 600_000, anchorId: '38804', awemeId: 'live_38804',
    observedAt: at, liveByAccount: [{accountId, at: at - 1000}, {accountId: peer, at}]};
  const account = {accountId, detailAt: at - 119_999, metricsAt: at, materialsAt: at};
  assert.deepEqual(controlTimes(room, account, at, at, beijingDay), {liveAt: at - 1000, expiresAt: at + 1});
  assert.equal(controlTimes(room, account, at, at + 1, beijingDay), null);
  assert.equal(controlTimes(room, {...account, detailAt: null}, at, at, beijingDay), null);
  const limit = {maxIncreaseFen: 500, maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 2000, maxIncreaseBps: 1000};
  const managedLimits = {budgetFen: {...limit, maxValueFen: 60_000}, bidFen: {...limit, maxValueFen: 2000}};
  const context = {...room, managedLimits, at, leaseId: '38805', settingsVersion: growth.settingsVersion,
    policyVersion: growth.policyVersion};
  const bound = bindGrowth(managedRequest(request).growth, context);
  for (const [field, from, delta] of [['budgetFen', 50_000, 500], ['bidFen', 1000, 100]]) {
    const before = {[field]: from};
    const target = {roomId, accountId, edition: 'standard', id: '38806', [field]: from + delta};
    const check = change => checkGrowth(bound, {...context, target, before, ...change});
    assert.deepEqual(check({}), bound);
    for (const change of [{at: expiresAt}, {leaseId: '38807'}, {accountIds: [accountId]},
      {settingsVersion: 'c'.repeat(64)}, {target: {...target, [field]: from + delta + 1}}]) {
      assert.throws(() => check(change), {status: 409});
    }
  }
}

for (const [tenant, label] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  test(label + ' Mac 归档可解包、签名有效、工作台和 MCP 版本及核心逻辑匹配', async t => {
    const path = await mkdtemp(join(tmpdir(), 'mac-'));
    t.after(() => rm(path, {recursive: true, force: true}));
    const zip = process.env[tenant.toUpperCase() + '_TEST_MAC_ZIP'];
    await run('/usr/bin/ditto', ['-x', '-k', zip, path], settings);
    const app = join(path, label + '投放工作台 ' + display + '.app');
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], settings);
    await verify(join(app, 'Contents/Resources/Desktop'), tenant, label, 'release-launch');
  });
  test(label + ' Windows 归档中的工作台和 MCP 与源码匹配，本地演示中心可连接', async () => {
    const app = process.env[tenant.toUpperCase() + '_WINDOWS_APP'];
    await verify(app, tenant, label, 'windows');
    const demo = join(project, tenant);
    const script = join(demo, 'deploy', tenant + '-v2', 'windows', 'acceptance.mjs');
    const {stdout} = await run(process.execPath, [script, app, demo], settings);
    assert.match(stdout, /authorized rooms [1-9]/u);
    assert.match(stdout, /MCP tools 17/u);
    assert.match(stdout, /browser profile bind, restart and unbind/u);
    assert.match(stdout, /COMPATIBILITY PASS · 未执行 Windows x64 原生验收\s*$/u);
  });
}
