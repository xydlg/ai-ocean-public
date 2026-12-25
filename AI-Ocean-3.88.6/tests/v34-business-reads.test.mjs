import assert from 'node:assert/strict';
import test from 'node:test';

for (const tenant of ['orgbravo','orgalpha']) {
  const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
  const {createOcean, isDirectoryChange} = await load('ocean');
  const {captureBusinessScope, directoryAuthority} = await load('project-reads');
  const {OceanAccessError, oceanPaths} = await load('ocean-data');
  const {beijingDay} = await import(`../${tenant}/src/simple/today-live-rooms-time.mjs`);
  const {demoAccounts, startDemoSources} = await import(`../${tenant}/scripts/${tenant}-demo-data.mjs`);
  const ids = demoAccounts.map(row => row.accountId);
  const [primary,secondary] = ids;
  const day = beijingDay(Date.now());

  test(tenant + ' 候选核验独立于业务目录，撤户和同户重选都使旧读取失效', async t => {
    let selected = [], version = 0, revokeOnCost = false;
    const observations = [];
    const source = await startDemoSources({now:Date.now, openedAt:Date.now() - 300_000,
      observe(path, params) {
        observations.push([path, params]);
        if (revokeOnCost && path === oceanPaths.costs) {
          version++;
          selected = [];
        }
      }});
    t.after(() => source.close());
    async function get(path, params, signal) {
      const url = new URL(path, source.url);
      url.searchParams.set('params', JSON.stringify(params));
      const response = await fetch(url, {signal, redirect:'error'});
      assert.ok(response.ok);
      return response.json();
    }
    const ocean = createOcean({get, collectionAccountIds:ids, businessAccountIds:() => selected, scopeVersion:() => version});
    assert.deepEqual(await ocean.directory(), []);
    await assert.rejects(ocean.awemes(primary), OceanAccessError);
    assert.deepEqual((await ocean.candidateDirectory()).map(row => row.accountId).sort(), [...ids].sort());
    assert.ok((await ocean.candidateAwemes(secondary)).length);
    await assert.rejects(ocean.candidateAwemes('1'), OceanAccessError);
    await assert.rejects(ocean.costs([secondary], day), OceanAccessError);
    selected = [primary,primary];
    version++;
    assert.deepEqual((await ocean.directory()).map(row => row.accountId), [primary]);
    const {awemeId} = demoAccounts[0].host;
    await ocean.awemes(primary);
    const count = () => observations.filter(([path, params]) =>
      path === oceanPaths.awemes && params.advertiser_id === primary).length;
    assert.equal(count(), 1);
    await ocean.candidateDirectory([secondary]);
    await ocean.candidateAwemes(secondary);
    assert.ok((await ocean.rooms(primary, [awemeId], day)).length);
    assert.equal(count(), 1);
    await assert.rejects(ocean.costs([primary, secondary], day), OceanAccessError);
    await assert.rejects(ocean.detail(secondary, day), OceanAccessError);
    assert.equal(observations.filter(([path]) => path === oceanPaths.costs).length, 0);
    version++;
    await ocean.directory();
    await ocean.rooms(primary, [awemeId], day);
    assert.equal(count(), 2);
    revokeOnCost = true;
    await assert.rejects(ocean.costs([primary], day), error => isDirectoryChange(ocean, error));
    assert.deepEqual(await ocean.directory(), []);
    await assert.rejects(ocean.awemes(primary), OceanAccessError);
  });

  test(tenant + ' 目录和调控范围必须匹配启用户，空目录不授写，变更版本立即撤权', () => {
    let selected = [secondary,secondary], version = 1;
    const capture = () => captureBusinessScope(() => selected, () => version, new Set(ids));
    const auth = {revision:tenant, expiresAt:Date.now() + 60_000};
    function verify(accounts, controlAccountIds) {
      const data = accounts.map(accountId => ({accountId, name:accountId}));
      const status = {ready:true, controlAccountIds, actions:controlAccountIds.length ? ['disable'] : [],
        maxBidFen:0, maxBudgetFen:0};
      return directoryAuthority({...auth, data}, {...auth, data:status}, null, performance.now()+60_000, capture());
    }
    const grant = verify([secondary], [secondary]);
    assert.ok(grant.canWrite(secondary,{enabled:false}));
    assert.equal(grant.canWrite(secondary,{enabled:true}), false);
    assert.equal(grant.canWrite(primary), false);
    assert.throws(() => verify(ids, ids), OceanAccessError);
    assert.throws(() => verify([secondary], [primary]), OceanAccessError);
    version++;
    assert.equal(grant.canWrite(secondary), false);
    selected = [];
    assert.equal(verify([], []).canWrite(secondary), false);
    assert.throws(() => verify([], [secondary]), OceanAccessError);
    selected = ['1'];
    assert.throws(capture, OceanAccessError);
  });
}
