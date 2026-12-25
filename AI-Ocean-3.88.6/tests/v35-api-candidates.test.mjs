import assert from 'node:assert/strict';
import test from 'node:test';

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {createOcean} = await load('ocean');
  const {oceanPaths, OceanAccessError} = await load('ocean-data');
  const {demoAccounts, startDemoSources} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs?candidates');
  const [a, b] = demoAccounts;
  const ids = [a.accountId, b.accountId];

  async function setup(t, revokeOn, extra) {
    let version = 1;
    const calls = [];
    const source = await startDemoSources({now: Date.now, openedAt: Date.now() - 600_000,
      observe(path, params) {
        calls.push({path, params});
        if (path === revokeOn) {
          version++;
          revokeOn = undefined;
        }
      }});
    t.after(source.close);
    const collectionAccountIds = extra ? [...ids, extra] : ids;
    const ocean = createOcean({collectionAccountIds, businessAccountIds: () => [], scopeVersion: () => version,
      async get(path, params, signal) {
        const url = new URL(path, source.url);
        url.searchParams.set('params', JSON.stringify(params));
        const response = await fetch(url, {signal, redirect: 'error'});
        assert.ok(response.ok);
        return response.json();
      }});
    return {ocean, calls};
  }

  test(tenant + ' 候选核验按户号保留名称，显式重验失败后失效，不授业务权限', async t => {
    const {ocean, calls} = await setup(t);
    assert.equal(ocean.candidateName(a.accountId), undefined);
    const directory = await ocean.candidateDirectory(ids.toReversed());
    directory[0].name = '已修改';
    assert.equal(ocean.candidateName(a.accountId), a.name);
    assert.equal(ocean.candidateName(b.accountId), b.name);
    assert.equal(ocean.candidateName('1'), undefined);
    assert.equal(calls.length, 3);
    assert.ok((await ocean.candidateAwemes(a.accountId)).length);
    assert.equal(calls.length, 4);
    assert.equal(calls.at(-1).path, oceanPaths.awemes);
    await assert.rejects(ocean.candidateDirectory([a.accountId], AbortSignal.abort()));
    assert.equal(ocean.candidateName(a.accountId), undefined);
    assert.equal(ocean.candidateName(b.accountId), b.name);
    await ocean.candidateAwemes(a.accountId);
    assert.equal(ocean.candidateName(a.accountId), a.name);
    assert.deepEqual(await ocean.directory(), []);
    await assert.rejects(ocean.awemes(a.accountId), OceanAccessError);
    await assert.rejects(ocean.candidateDirectory([a.accountId, a.accountId]), OceanAccessError);
    await assert.rejects(ocean.candidateAwemes('1'), OceanAccessError);
    assert.equal(calls.filter(row => row.path === oceanPaths.awemes).length, 2);
  });

  test(tenant + ' 空候选目录不触发读取，并发重验不能让旧结果恢复已作废的户名', async t => {
    const {ocean, calls} = await setup(t);
    assert.deepEqual(await ocean.candidateDirectory([]), []);
    assert.equal(calls.length, 0);
    const older = ocean.candidateDirectory([a.accountId]);
    await assert.rejects(ocean.candidateDirectory([a.accountId], AbortSignal.abort()));
    await assert.rejects(older, OceanAccessError);
    assert.equal(ocean.candidateName(a.accountId), undefined);
    assert.equal(calls.filter(row => row.path === oceanPaths.awemes).length, 0);
  });

  test(tenant + ' 同轮候选只核对请求的户号，批量核验目录，关联列表仍逐户读取', async t => {
    const {ocean, calls} = await setup(t);
    const signal = new AbortController().signal;
    const [first, second, repeated] = await Promise.all([a, b, a].map(row => ocean.candidateAwemes(row.accountId, signal)));
    assert.deepEqual(first, repeated);
    assert.notDeepEqual(first, second);
    first[0].name = '已修改';
    assert.notEqual(first[0].name, repeated[0].name);
    assert.equal(ocean.candidateName(a.accountId), a.name);
    assert.equal(ocean.candidateName(b.accountId), b.name);
    assert.equal(calls.length, 5);
    assert.deepEqual(calls.filter(row => row.path === oceanPaths.advertiser).map(row => row.params.advertiser_ids), [ids]);
    assert.deepEqual(calls.filter(row => row.path === oceanPaths.awemes).map(row => row.params.advertiser_id).sort(), ids);
    await ocean.candidateAwemes(a.accountId, signal);
    assert.equal(calls.length, 6);
    assert.equal(calls.at(-1).path, oceanPaths.awemes);
  });

  for (const path of [oceanPaths.advertiser, oceanPaths.awemes]) {
    test(tenant + ' 在途改选丢弃旧候选回执并阻止后续读取 ' + path, async t => {
      const {ocean, calls} = await setup(t, path);
      await assert.rejects(ocean.candidateAwemes(a.accountId), OceanAccessError);
      assert.equal(ocean.candidateName(a.accountId), undefined);
      assert.equal(calls.filter(row => row.path === oceanPaths.awemes).length, path === oceanPaths.awemes ? 1 : 0);
      calls.length = 0;
      assert.ok((await ocean.candidateAwemes(a.accountId)).length);
      assert.equal(calls.length, 4);
      assert.equal(ocean.candidateName(a.accountId), a.name);
    });
  }

  test(tenant + ' 同批缺户不发布部分授权，独立核验仍可成功', async t => {
    const missing = '999102000000000004';
    const {ocean, calls} = await setup(t, undefined, missing);
    const checks = [a.accountId, missing].map(id => assert.rejects(ocean.candidateAwemes(id), OceanAccessError));
    await Promise.all(checks);
    assert.equal(calls.filter(row => row.path === oceanPaths.awemes).length, 0);
    assert.equal(ocean.candidateName(a.accountId), undefined);
    assert.equal(ocean.candidateName(missing), undefined);
    assert.ok((await ocean.candidateAwemes(a.accountId)).length);
    assert.equal(ocean.candidateName(a.accountId), a.name);
    await assert.rejects(ocean.awemes(a.accountId), OceanAccessError);
  });

  test(tenant + ' 候选核验取消不连带其他信号的读取', async t => {
    const {ocean, calls} = await setup(t);
    const cancelled = new AbortController(), active = new AbortController();
    const pending = assert.rejects(ocean.candidateAwemes(a.accountId, cancelled.signal));
    const ready = ocean.candidateAwemes(b.accountId, active.signal);
    cancelled.abort();
    const [, rows] = await Promise.all([pending, ready]);
    assert.ok(rows.length);
    assert.equal(ocean.candidateName(a.accountId), undefined);
    assert.equal(ocean.candidateName(b.accountId), b.name);
    assert.deepEqual(calls.filter(row => row.path === oceanPaths.awemes).map(row => row.params.advertiser_id), [b.accountId]);
  });
}
