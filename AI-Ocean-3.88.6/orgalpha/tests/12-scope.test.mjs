import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, rm, symlink, unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAccountScope} from '../src/orgalpha/account-scope.mjs';

async function files(t) {
  const dir = await mkdtemp(join(tmpdir(), 'orgalpha-scope-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const snapshotPath = join(dir, 'shared.json');
  const fallbackPath = join(dir, 'private.json');
  const store = (path, age, orgalpha, orgbravo = {}) => writeFile(path, JSON.stringify({
    version: 1, generatedAtMs: Date.now() - age, accounts: {orgalpha, orgbravo},
  }));
  return {snapshotPath, fallbackPath, store, scope: createAccountScope({snapshotPath, fallbackPath})};
}

const active = [[null, null]];
const retired = [[null, '2000-01-01']];

test('主名单有效时不使用备用名单补户或解除排除', async t => {
  const {snapshotPath, fallbackPath, store, scope} = await files(t);
  await store(snapshotPath, 30000, {1: retired, 3: active});
  await store(fallbackPath, 0, {1: active, 2: active});
  assert.deepEqual(await scope.inventory('orgalpha'), new Set(['3']));
  assert.equal(await scope.allowAccount('orgalpha', '1'), false);
  assert.equal(await scope.allowAccount('orgalpha', '2'), false);
  await unlink(fallbackPath);
  assert.equal(await scope.allowAccount('orgalpha', '3'), true);
});

test('只有主名单超时才使用新鲜的独立校验结果，仍执行跨租户和排除检查，主名单更新立即生效', async t => {
  const {snapshotPath, fallbackPath, store, scope} = await files(t);
  await store(snapshotPath, 90000, {1: active, 2: active, 3: active});
  await store(fallbackPath, 1000, {1: active, 2: retired, 3: active}, {3: active});
  assert.deepEqual(await Promise.all(['1','2','3'].map(id => scope.allowAccount('orgalpha', id))), [true,false,false]);
  assert.equal(await scope.allowRange('orgalpha','2','1999-01-01','1999-01-02'), false);
  assert.equal(await createAccountScope({snapshotPath}).allowAccount('orgalpha', '1'), false);
  await store(snapshotPath, 0, {});
  assert.equal(await scope.allowAccount('orgalpha', '1'), false);
});

test('双名单过期、损坏、时间异常及非普通文件都拒绝，备用名单不能覆盖主名单校验错误', async t => {
  const {snapshotPath, fallbackPath, store, scope} = await files(t);
  const denied = async () => {
    assert.equal(await scope.allowAccount('orgalpha', '1'), false);
    await assert.rejects(scope.inventory('orgalpha'));
  };
  await store(snapshotPath, 95000, {1: active});
  await store(fallbackPath, 90000, {1: active});
  await denied();
  await writeFile(fallbackPath, '{}');
  await denied();
  await store(fallbackPath, 0, {1: active});
  await store(snapshotPath, -60000, {1: active});
  await denied();
  await writeFile(snapshotPath, '{}');
  await denied();
  await unlink(snapshotPath);
  await denied();
  await symlink(fallbackPath, snapshotPath);
  await denied();
});
