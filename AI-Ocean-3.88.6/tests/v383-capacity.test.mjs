import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

for (const company of ['orgbravo', 'orgalpha']) {
  const moduleFor = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenter} = await moduleFor('center');
  const {createOcean} = await moduleFor('ocean');
  const {oceanPaths} = await moduleFor('ocean-data');
  const {managedCapacity} = await moduleFor('center-capacity');
  const {beijingDay} = await import('../' + company + '/src/simple/today-live-rooms-time.mjs');

  test(company + ' 仅用本机节流、采集槽和耗时评估新增托管，不占用读取额度', async t => {
    const db = new DatabaseSync(':memory:');

    const {createCoreRead} = await moduleFor('ocean-transport');
    const ocean = createOcean({get: createCoreRead({}), collectionAccountIds: ['11001']});
    const center = createCenter({db, ocean});
    t.after(async () => { await center.close(); db.close(); });
    const stats = ocean.readStats(), at = stats.at;
    const load = center.managedLoad();
    const ids = Array.from({length: 30}, (_, i) => String(11001 + i));
    const evaluate = n => managedCapacity(load, stats, at, ids.slice(0, n));
    assert.equal(evaluate(9).accepted, true);
    const shared = createCoreRead({oceanReadQuotas: {[oceanPaths.report]: {qpm: 16}}}).readStats();
    assert.equal(managedCapacity(load, shared, at, ids.slice(0, 9)).accepted, false);
    for (const path of [oceanPaths.audience, oceanPaths.tools]) {
      const scarce = createCoreRead({oceanReadQuotas: {[path]: {qpm: 4}}}).readStats();
      assert.equal(managedCapacity(load, scarce, at, ids.slice(0, 9)).accepted, false);
      const known = {...load, projectCounts: new Map(ids.map(id => [id, 0]))};
      assert.equal(managedCapacity(known, scarce, at, ids.slice(0, 9)).accepted, true);
      known.projectCounts.set(ids[1], 21);
      assert.equal(managedCapacity(known, scarce, at, ids.slice(0, 9)).accepted, false);
    }
    const slow = createCoreRead({oceanReadQuotas: {[oceanPaths.rooms]: {accountQpm: 1}}}).readStats();
    assert.equal(managedCapacity(load, slow, at, ids.slice(0, 9)).accepted, false);
    const saturated = {...load, verificationMs: 59_000};
    assert.equal(managedCapacity(saturated, stats, at, ids.slice(0, 1)).accepted, false);
    const linked = {...load, projected: new Set(ids)};
    assert.equal(managedCapacity(linked, stats, at, ids.slice(0, 1)).accepted, false);
    assert.equal(evaluate(30).accepted, false);
    assert.equal(load.active.size, 0);
    assert.equal(ocean.readStats().paths[oceanPaths.report].requests, 0);
    load.active.add(ids[0]);
    assert.equal(evaluate(1).accepted, true);
    assert.equal(evaluate(2).requested, 1);
    assert.equal(center.managedLoad().active.size, 0);
    load.samples = Array.from({length: 20}, () => ({at, day: beijingDay(at), duration: 21_000}));
    assert.equal(evaluate(9).accepted, false);
    assert.equal(evaluate(1).accepted, true);
    assert.equal(managedCapacity(load, stats, at + 301_000, ids.slice(0, 9)).accepted, true);
  });
}
