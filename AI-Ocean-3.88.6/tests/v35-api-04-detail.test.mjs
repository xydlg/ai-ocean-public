import assert from 'node:assert/strict';
import test from 'node:test';

const day = '2026-12-14';
const start = Date.parse(day + 'T12:00:00+08:00');

for (const tenant of ['orgbravo', 'orgalpha']) {
  const {demoAccounts, startDemoSources} = await import(`../${tenant}/scripts/${tenant}-demo-data.mjs`);
  const {oceanPaths: paths, OceanAwemeChangeError} = await import(`../${tenant}/src/${tenant}/ocean-data.mjs`);
  const {accountId, host: {awemeId}} = demoAccounts[1];
  const reports = ['BASIC_DATA', 'STD_BASIC_DATA', 'STD_BASIC_DATA'];
  const settings = [paths.standard, paths.parents, paths.marketing];
  const materials = ['MATERIAL_DATA', 'STD_MATERIAL_DATA'];
  const tasks = [paths.tools, paths.audience];
  const full = [...reports, ...settings, ...tasks, ...materials].sort();

  async function setup(t) {
    const calls = [];
    let at = start;
    const source = await startDemoSources({now: () => at, openedAt: start,
      observe(path, params) { calls.push(path === paths.report ? params.data_topic : path); }});
    t.after(source.close);
    const {ocean} = source;
    await ocean.directory();
    await ocean.awemes(accountId);
    calls.length = 0;
    function read(seconds, policy) {
      at = start + seconds * 1000;
      return ocean.detail(accountId, day, undefined, undefined, [awemeId],
        {at, scope: '本场', force: false, awemeIds: [awemeId], ...policy});
    }
    return {read, ocean, take: () => calls.splice(0).sort()};
  }

  test(tenant + ' 授权不符拒读，手选集变更、不同场次隔离，强刷和调控回读独立', async t => {
    const {read, ocean, take} = await setup(t);
    const first = await read(0);
    assert.deepEqual(take(), full);
    const manual = {manualAwemeIds: new Set(['other_a', 'other_b'])};
    await read(1, manual);
    assert.deepEqual(take(), full);
    await read(2, {manualAwemeIds: new Set(['other_b', 'other_a'])});
    assert.deepEqual(take(), reports);
    await assert.rejects(read(2, {awemeIds: ['other_a']}), OceanAwemeChangeError);
    assert.deepEqual(take(), []);
    async function independent(left, right) {
      await Promise.all([left, right]);
      assert.deepEqual(take(), [...full, ...full].sort());
    }
    await independent(read(3), read(3, manual));
    await independent(read(4, {scope: '甲'}), read(4, {scope: '乙'}));
    await independent(read(5), read(6));
    await independent(read(7, {force: true}), read(7, {force: true}));
    const id = first.standard[0].id;
    const identity = {accountId, edition: 'standard', projectId: id, id, awemeId};
    const signal = AbortSignal.timeout(5_000);
    const control = () => ocean.controlDetail(accountId, day, identity, signal);
    const results = await Promise.all([control(), control()]);
    assert.deepEqual(take(), [paths.standard, paths.standard, paths.audience, paths.audience].sort());
    assert.ok(results.every(row => row.standard[0].spendFen === null && row.settingsAt === undefined));
  });
}
