import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile, stat} from 'node:fs/promises';
import {candidateFetch, candidateWindow} from '../api/candidate.mjs';
import {createControlService} from '../api/control.mjs';
import {loadRuntime} from '../api/orgbravo-runtime.mjs';

test('候选窗口串行执行，超额停止，过期后恢复，取消不占用下一次请求', async () => {
  const run = candidateWindow({requests: 2, intervalMs: 10, windowMs: 200});
  const first = run(() => readFile(import.meta.filename));
  await assert.rejects(run(() => stat(import.meta.filename)), {status: 503});
  assert.ok((await first).length);
  await assert.rejects(run(() => stat(import.meta.filename), AbortSignal.abort()), {name: 'AbortError'});
  assert.ok((await run(() => stat(import.meta.filename))).isFile());
  await assert.rejects(run(() => readFile(import.meta.filename)), {status: 503});
  await new Promise(resolve => setTimeout(resolve, 210));
  assert.ok((await run(() => readFile(import.meta.filename))).length);
});

test('候选拒绝启用写入、非查询方法和非巨量域名', async () => {
  const runtime = await loadRuntime();
  const policy = {collectionAccountIds: ['11'], controlAccountIds: ['11'], actions: ['disable'], maxBudgetFen: 0, maxBidFen: 0};
  assert.throws(() => createControlService({runtime, policy, appId: runtime.orgbravoAppId, enabled: true, candidate: true}));
  const query = candidateFetch();
  assert.throws(() => query('https://api.oceanengine.com/open_api/', {method: 'POST', redirect: 'error'}));
  assert.throws(() => query('https://example.invalid/open_api/', {method: 'GET', redirect: 'error'}));
});

test('主体查询先按名单取交集，保留企业乙历史可查户，名单换代或失效时重新核验', async t => {
  const {mkdtemp, writeFile, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {createAccountScope} = await import('../api/scope.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'oe-inventory-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const snapshotPath = join(dir, 'accounts.json');
  const {inventory,allowAccount} = createAccountScope({snapshotPath});
  const write = generatedAtMs => writeFile(snapshotPath, JSON.stringify({version: 1, generatedAtMs, accounts:{
    orgalpha: {'1': [[null, null]], '2': [[null,'2024-01-01']]},
    orgbravo: {'2': [['2024-01-01',null]], '3': [[null,'2024-01-01']], '4': [[null,null]]},
  }}));
  await write(Date.now());
  assert.deepEqual(await inventory('orgalpha'), new Set(['1']));
  assert.deepEqual(await inventory('orgbravo'), new Set(['3','4']));
  assert.equal(await allowAccount('orgbravo','3'),false);
  assert.equal(await allowAccount('orgbravo','3','2023-01-01'),true);
  await assert.rejects(inventory('other'));
  await write(Date.now()-90_000);
  await assert.rejects(inventory('orgalpha'));
  assert.equal(await allowAccount('orgalpha','1'), false);
});

test('候选报表可在原预算内跨窗口等候，等候期间禁止插队且允许取消', async () => {
  const run = candidateWindow({requests: 1, intervalMs: 5, windowMs: 100, waitForWindow: true});
  const before = performance.now();
  const size = await run(() => stat(import.meta.filename));
  await assert.rejects(run(() => stat(import.meta.filename),AbortSignal.timeout(12)),{name:'AbortError'});
  const next = run(() => readFile(import.meta.filename));
  await assert.rejects(run(() => stat(import.meta.filename)), {status:503});
  assert.equal((await next).length, size.size);
  assert.ok(performance.now()-before>=100);
});
