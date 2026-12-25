import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {oceanLogPaths, oceanPaths as paths} from '../src/orgbravo/ocean-data.mjs';
import {createOrgbravoGet, createOrgbravoReadThrottle} from '../src/orgbravo/ocean-transport.mjs';
import {normalizeOceanReadQuotas, readServerConfig} from '../src/orgbravo/server-config.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';

const run = promisify(execFile);
const server = fileURLToPath(new URL('../src/orgbravo/server.mjs', import.meta.url));

test('中心私有配置兼容未填配额的旧文件，逐接口保留已填的原始额度', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-quotas-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const file = join(directory, 'config.json');
  const config = {directory, port: 4338, devices: []};
  const write = oceanReadQuotas => writeFile(file, JSON.stringify({...config, oceanReadQuotas}), {mode: 0o600});
  const check = () => run(process.execPath, [server, '--check-config', file], {timeout: 5000});
  await write(undefined);
  assert.equal((await readServerConfig(file)).oceanReadQuotas, undefined);
  await assert.rejects(check(), {code: 1, stderr: /未配置明确的项目采集名单/u});
  config.collectionAccountIds = ['1'];
  const quotas = {
    [paths.report]: {qps: 8, qpm: 100, accountQps: 2, accountQpm: 30},
    [paths.standard]: {accountQpm: 1},
    [paths.costs]: {qps: 1},
    [oceanLogPaths.list]: {qps: 1, accountQpm: 15},
    [oceanLogPaths.detail]: {qpm: 10, accountQps: 1},
  };
  await write(quotas);
  assert.deepEqual((await readServerConfig(file)).oceanReadQuotas, quotas);
  assert.match((await check()).stdout, /配置校验通过/u);
  await write({...quotas, [paths.costs]: {qps: 1, accountQps: 1}});
  await assert.rejects(check(), {code: 1, stderr: /只读配额/u});
  const json = JSON.stringify({...config, oceanReadQuotas: quotas});
  await writeFile(file, json.replace('"qps":8', '"qps":8,"qps":9'));
  await assert.rejects(readServerConfig(file), /配置文件无法读取/u);
});

test('单户接口接受单户维度，批量和目录接口仅接受接口维度，规范化后配额不可变', () => {
  const single = [paths.standard, paths.marketing, paths.parents, paths.tools, paths.audience,
    paths.rooms, paths.awemes, paths.report, paths.reportConfig, ...Object.values(oceanLogPaths)];
  const batch = [paths.identity, paths.grants, paths.enterprise, paths.customer, paths.advertiser, paths.costs];
  const quotas = {};
  for (const path of single) quotas[path] = {accountQps: 1, accountQpm: 5};
  for (const path of batch) {
    quotas[path] = {qps: 3, qpm: 7};
    for (const field of ['accountQps', 'accountQpm']) {
      assert.throws(() => normalizeOceanReadQuotas({[path]: {qps: 3, [field]: 1}}), /配额/u);
    }
  }
  const result = normalizeOceanReadQuotas(quotas);
  assert.deepEqual(result, quotas);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.values(result).every(Object.isFrozen));
  quotas[paths.report].accountQpm = 10;
  delete quotas[paths.costs];
  assert.equal(result[paths.report].accountQpm, 5);
  assert.equal(result[paths.costs].qpm, 7);
});

test('自定义报表分钟配额不足以读完一次明细时，配置检查、中心启动与生产限流器均拒绝', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-report-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const file = join(directory, 'config.json');
  const write = oceanReadQuotas => writeFile(file, JSON.stringify({directory, port: 4338, devices: [], oceanReadQuotas}),
    {mode: 0o600});
  for (const field of ['qpm', 'accountQpm']) {
    const reason = new RegExp('只读配额.*' + field + '.*16', 'u');
    for (const limit of [1, 5, 8, 15]) {
      const oceanReadQuotas = {[paths.report]: {qps: 100, qpm: 120, accountQpm: 60, [field]: limit}};
      await write(oceanReadQuotas);
      await assert.rejects(readServerConfig(file), reason);
      assert.throws(() => createOrgbravoReadThrottle(oceanReadQuotas), reason);
      assert.throws(() => createOrgbravoGet({appId: orgbravoAppId, socketPath: join(directory, 'grant'), oceanReadQuotas}), reason);
    }
    for (const option of ['--check-config', '--config']) {
      await assert.rejects(run(process.execPath, [server, option, file], {timeout: 5000}), {code: 1, stderr: reason});
    }
  }
  const accepted = {[paths.report]: {qpm: 16, accountQpm: 16}, [paths.reportConfig]: {qpm: 1, accountQpm: 1}};
  await write(accepted);
  assert.deepEqual((await readServerConfig(file)).oceanReadQuotas, accepted);
  assert.equal(createOrgbravoReadThrottle(accepted).intervalMs(paths.report, '1'), 5455);
});

test('配额拒绝空项、非白名单路径、未知字段和无效额度，任一错误拒绝整份配置', () => {
  const invalid = [null, {}, [], true, '8', 2, {unknown: 3}, {qps: 2, QPM: 70}, {qps: 2, ratio: 0.8}];
  for (const input of invalid) {
    assert.throws(() => normalizeOceanReadQuotas(input), /配额/u);
    assert.throws(() => normalizeOceanReadQuotas({[paths.costs]: {qps: 5}, [paths.report]: input}), /配额/u);
  }
  for (const path of ['report', '/' + paths.report, paths.report.slice(0, -1), paths.report + '?q=1', '__proto__']) {
    assert.throws(() => normalizeOceanReadQuotas({[path]: {qps: 2}}), /配额/u);
  }
  for (const field of ['qps', 'qpm', 'accountQps', 'accountQpm']) {
    for (const limit of [null, undefined, '2', true, [], {}, 0, -1, 1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => normalizeOceanReadQuotas({[paths.report]: {[field]: limit}}), /配额/u);
    }
  }
});
