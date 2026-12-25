import assert from 'node:assert/strict';
import {realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, join, sep} from 'node:path';
import {pathToFileURL} from 'node:url';

const [company, previous, build, current, candidate, desktop, sha256] = process.argv.slice(2);
assert.ok(['orgbravo', 'orgalpha'].includes(company));
assert.ok(['Contents/Resources/Desktop', 'app'].includes(desktop));
assert.ok(['3.88.0', '3.88.5'].includes(previous));
assert.equal(build, '3.88.6');
const home = homedir();
assert.equal(home, process.cwd());
assert.equal(dirname(home), process.env.PACK_OUTPUT);
assert.ok(basename(home).startsWith('.build-'));
const root = join(home, '.local/share/ai-ocean-public', company === 'orgalpha' ? 'orgalpha' : '', '2.0');
const directory = join(root, company + '-client');
const port = company === 'orgbravo' ? 4328 : 4329;
const title = company === 'orgbravo' ? '企业乙投放工作台' : '企业甲投放工作台';
const load = (app, path) => import(pathToFileURL(join(app, desktop, path)));
for (const [app, version] of [[current, previous], [candidate, build]]) {
  assert.ok(realpathSync(app).startsWith(home + sep));
  const display = version.slice(0, version.lastIndexOf('.'));
  assert.equal(basename(app), title + ' ' + (desktop === 'app' ? version : display + '.app'));
  const client = await load(app, 'src/' + company + '/client-config.mjs');
  assert.equal(client.clientBuild, version);
  assert.equal(client.clientVersion, display);
  assert.equal(client.clientProtocol, '2.0');
  assert.equal(client.clientHost, '127.0.0.1');
  assert.equal(client.productionCenter, 'https://center.example.invalid/' + company + '/v2/');
  assert.deepEqual(client.readClientConfig(), {directory, port});
}
assert.notEqual(realpathSync(current), realpathSync(candidate));
const directoryPath = 'src/' + company + '/';
await load(candidate, directoryPath + 'client.mjs');
await load(candidate, directoryPath + 'managed.mjs');
await load(candidate, directoryPath + 'strategy-windows.mjs');
const risk = await load(candidate, directoryPath + 'growth-risk.mjs');
assert.equal(risk.remainingBudget({spendFen: 1400, deductibleSpendFen: 1200, budgetFen: 20000}), 18800);
assert.equal(risk.remainingBudget({spendFen: 1400, deductibleSpendFen: 1600, budgetFen: 20000}), 0);
if (company === 'orgalpha') {
  const hold = await load(candidate, directoryPath + 'report-hold.mjs');
  for (const method of ['reportHold', 'reportHoldText', 'validReportHold']) assert.equal(typeof hold[method], 'function');
  const {invalidManagedDetail} = await load(candidate, directoryPath + 'ad-management.mjs');
  assert.equal(invalidManagedDetail({accounts: [{accountId: '100', stale: true, detailOmitted: true}]},
    {spendByAccount: [{accountId: '100', fen: 100}]}), true);
}
if (desktop === 'app') {
  assert.equal(sha256, '');
  console.log(company, 'Windows', previous, '→', build, '配置路径、端口和协议兼容');
} else {
  assert.match(sha256, /^[a-f0-9]{64}$/u);
  const {checkUpgrade, canReplaceApplication, inspect, applyUpgrade, rollbackUpgrade} =
    await load(candidate, 'scripts/' + company + '-upgrade.mjs');
  assert.equal(canReplaceApplication(current), true);
  const expected = {current: previous, available: build, protocol: '2.0', sha256};
  assert.deepEqual(checkUpgrade({current, candidate, sha256}), expected);
  const prior = await load(current, 'scripts/' + company + '-upgrade.mjs');
  assert.deepEqual(prior.checkUpgrade({current, candidate, sha256}), expected);
  assert.throws(() => checkUpgrade({current, candidate}), /应用摘要验证失败/u);
  assert.throws(() => checkUpgrade({current, candidate, sha256: '0'.repeat(64)}), /应用摘要验证失败/u);
  assert.throws(() => checkUpgrade({current: candidate, candidate: current, sha256}), /比当前构建更新/u);
  assert.throws(() => checkUpgrade({current: candidate, candidate, sha256}), /比当前构建更新/u);
  const original = inspect(current);
  const next = inspect(candidate);
  assert.deepEqual(applyUpgrade({current, candidate, sha256}), {build, previous});
  assert.deepEqual(inspect(current), next);
  assert.deepEqual(rollbackUpgrade({current}), {build: previous});
  assert.deepEqual(inspect(current), original);
  assert.deepEqual(inspect(candidate), next);
  assert.throws(() => rollbackUpgrade({current}), /回退副本/u);
  console.log(company, 'Mac', previous, '→', build, '隔离副本升级和回退摘要核验通过。缺失或错误摘要、同版覆盖和降级均被拒绝');
}
