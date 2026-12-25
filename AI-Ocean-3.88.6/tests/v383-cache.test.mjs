import assert from 'node:assert/strict';
import test from 'node:test';

const day = '2026-12-22', start = Date.parse(day + 'T09:00:00+08:00');
const materialNames = ['materials/standard', 'materials/marketing'];
const complete = {partial: false, issues: []};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createDetailCache} = await load('ocean-detail-cache');
  const {oceanPaths: paths, OceanAwemeChangeError} = await load('ocean-data');
  const {demoAccounts, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs?cache383');
  const account = demoAccounts[1], {accountId, host: {awemeId}} = account;
  const reports = ['BASIC_DATA', 'STD_BASIC_DATA', 'STD_BASIC_DATA'];
  const settings = [...reports, paths.standard, paths.marketing, paths.parents, paths.audience, paths.tools].sort();
  const full = [...settings, 'STD_MATERIAL_DATA', 'MATERIAL_DATA'].sort();

  async function setup(t) {
    let at = start;
    const calls = [];
    const source = await startDemoSources({now: () => at, openedAt: start,
      observe(path, params) { calls.push(path === paths.report ? params.data_topic : path); }});
    t.after(source.close);
    const {ocean} = source;
    await ocean.directory();
    await ocean.awemes(accountId);
    calls.length = 0;
    function read(second, fields) {
      at = start + second * 1000;
      return ocean.detail(accountId, day, undefined, undefined, [awemeId], {
        scope: '本场', at, force: false, forceSettings: true, awemeIds: [awemeId], ...fields,
      });
    }
    return {read, ocean, take: () => calls.splice(0).sort()};
  }

  test(company + ' 托管每轮重读设置和三份核心报表，素材保留实际采集时间，满四分钟和人工强刷都独立重读', async t => {
    const {read, take, ocean} = await setup(t);
    const first = await read(0, {force: true});
    assert.deepEqual(take(), full);
    const materials = structuredClone(first.materials);
    first.materials[0].spendFen = -1;
    await ocean.directory();
    take();
    for (const second of [60, 120, 180]) {
      const row = await read(second);
      assert.deepEqual(take(), settings);
      assert.equal(row.settingsAt, start + second * 1000);
      assert.equal(row.materialsAt, start);
      assert.equal(row.partial, false);
      assert.deepEqual(row.issues, []);
      assert.deepEqual(row.materials, materials);
      for (const group of ['standard', 'marketing', 'tasks']) {
        assert.ok(row[group][0].spendFen > first[group][0].spendFen);
      }
    }
    const refreshed = await read(240);
    assert.deepEqual(take(), full);
    assert.equal(refreshed.materialsAt, start + 240_000);
    assert.equal(refreshed.settingsAt, refreshed.materialsAt);
    assert.notDeepEqual(refreshed.materials, materials);
    const forced = await read(241, {force: true});
    assert.deepEqual(take(), full);
    assert.equal(forced.materialsAt, start + 241_000);
    assert.equal(forced.settingsAt, forced.materialsAt);
    const ordinary = await read(242, {forceSettings: false});
    assert.deepEqual(take(), reports);
    assert.equal(ordinary.settingsAt, forced.settingsAt);
    assert.equal(ordinary.materialsAt, forced.materialsAt);
  });

  test(company + ' 托管换场、变更手选范围、回退时钟均失效，授权不符和错误刷新标志拒读', async t => {
    const {read, take} = await setup(t);
    await read(0);
    take();
    await assert.rejects(read(1, {awemeIds: ['other']}), OceanAwemeChangeError);
    await assert.rejects(read(2, {forceSettings: 'false'}), TypeError);
    assert.deepEqual(take(), []);
    for (const [second, fields] of [[10, {scope: '下一场'}], [20, {}], [15, {}],
      [30, {manualAwemeIds: new Set([demoAccounts[2].host.awemeId])}]]) {
      const row = await read(second, fields);
      assert.deepEqual(take(), full);
      assert.equal(row.materialsAt, start + second * 1000);
    }
  });

  test(company + ' 同一 ID 设置变动、任务增删、删除核验证据变化或上轮缺口阻止复用两版素材', () => {
    const live = new Set([awemeId]), authorized = [{awemeId}];
    const projectId = '990001', task = 'tasks/' + projectId + '/' + awemeId;
    const initial = new Map([
      ['standard', new Map([[projectId, {opt_status: 'ENABLE', aweme_id: awemeId}]])],
      ['marketing', new Map([['990002', {project_id: '990003'}]])],
      ['parents', new Map([['990003', {budget: '1500.00'}]])],
      [task, [{id: '990004', projectId, enabled: true}]],
      ['tools/[990001]', false],
      ['deletedProjects', new Set(['990005'])],
    ]);
    function keepSettings(layer, values) {
      for (const [key, data] of values) {
        assert.equal(layer.get(key, 240_000), undefined);
        layer.keep(key, {data});
      }
    }
    function check(change, ordinary) {
      const cache = createDetailCache();
      const open = (ms, forceSettings) => cache.open(accountId, day, live, authorized,
        {at: start + ms, force: false, scope: '本场', forceSettings});
      const first = open(0, false);
      keepSettings(first, initial);
      for (const name of materialNames) first.keep(name, {data: {records: new Map()}});
      first.commit(change ? complete : {partial: true, issues: ['tasksReport']});
      const changed = structuredClone(initial);
      change?.(changed);
      if (ordinary) {
        const middle = open(180_000, false);
        for (const [name, data] of changed) middle.keep(name, {data});
        for (const name of materialNames) middle.keep(name, middle.get(name, 240_000));
        middle.commit(complete);
      }
      const next = open(181_000, true);
      keepSettings(next, changed);
      for (const name of materialNames) assert.equal(next.get(name, 240_000), undefined);
    }
    for (const change of [
      rows => { rows.get('standard').get(projectId).opt_status = 'DISABLE'; },
      rows => { rows.get('standard').get(projectId).aweme_id = 'another'; },
      rows => { rows.get('marketing').get('990002').project_id = '990006'; },
      rows => { rows.get('parents').get('990003').budget = '800.00'; },
      rows => { rows.get(task)[0].enabled = false; },
      rows => { rows.delete(task); },
      rows => { rows.set('tasks/990006/' + awemeId, []); },
      rows => { rows.get('deletedProjects').clear(); },
      null,
    ]) {
      check(change, false);
      check(change, true);
    }
  });
}
