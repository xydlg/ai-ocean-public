import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-24', start = Date.parse(day + 'T23:55:00+08:00');
const midnight = Date.parse('2026-12-25T00:00:00+08:00');
const accountId = '9000000000000038864', projectId = '9100000000000038864', awemeId = 'live_38864';
const live = new Set([awemeId]), authorized = [{awemeId}];
const scope = JSON.stringify([accountId, 1, 'room_38864']);
const reports = ['BASIC_DATA', 'STD_BASIC_DATA', 'tasks'];
const materials = ['MATERIAL_DATA', 'STD_MATERIAL_DATA'];

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {oceanPaths: paths} = await load('ocean-data');
  const {createDetailCache} = await load('ocean-detail-cache');
  const {readDetail, readControlDetail} = await load('ocean-detail');
  const {createOceanThrottle, OceanRateLimitError} = await load('ocean-throttle');
  const lists = [paths.standard, paths.marketing, paths.parents];
  const tasks = [paths.tools, paths.audience];
  const settings = [...reports, ...lists, ...tasks].sort();
  const full = [...settings, ...materials].sort();

  function setup(db, issued) {
    db.exec('CREATE TABLE facts(source TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body))) STRICT');
    const insert = db.prepare('INSERT INTO facts VALUES (?, ?)');
    const find = db.prepare('SELECT body FROM facts WHERE source = ?');
    const ad = {advertiser_id: accountId, aweme_id: awemeId, opt_status: 'ENABLE'};
    const metrics = {stat_cost: '1.00', show_cnt: 10, click_cnt: 3, convert_cnt: 1, game_pay_count: 1};
    const project = {cdp_project_id: projectId}, promotion = {cdp_promotion_id: '300'};
    for (const [source, row] of [
      [paths.standard, {...ad, project_id: projectId, budget: '500.00'}],
      [paths.parents, {...ad, project_id: '200'}],
      [paths.marketing, {...ad, project_id: '200', promotion_id: '300'}],
      [paths.tools, {project_id: projectId}],
      [paths.audience, {project_id: projectId, schedule_id: '400', first_status: 'ADJUSTING'}],
      ['STD_BASIC_DATA', {dimensions: project, metrics}],
      ['BASIC_DATA', {dimensions: promotion, metrics}],
      ['tasks', {dimensions: {...project, audience_adjustment_id: '400'}, metrics}],
      ['STD_MATERIAL_DATA', {dimensions: {...project, material_id: '500'}, metrics}],
      ['MATERIAL_DATA', {dimensions: {...promotion, material_id: '600'}, metrics}],
    ]) insert.run(source, JSON.stringify(row));
    const cache = createDetailCache(), calls = [];
    function read(path, params) {
      assert.equal(params.advertiser_id, accountId);
      const source = params.dimensions?.includes('audience_adjustment_id') ? 'tasks' : params.data_topic ?? path;
      calls.push(source);
      const rows = find.all(source).map(row => JSON.parse(row.body));
      if (path === paths.tools) return {project_adjust_info: rows};
      const {page, page_size} = params.page_info ?? params;
      return {[path === paths.report ? 'rows' : 'list']: rows, page_info: {page, page_size,
        total_number: rows.length, total_page: Math.ceil(rows.length / page_size)}};
    }
    const open = (age, policy) => cache.open(accountId, day, live, authorized, {scope, force: false, at: issued + age, ...policy});
    async function collect(age, policy, limit) {
      const layer = open(age, policy);
      const gate = createOceanThrottle({concurrency: 6, pathIntervalMs: 0, waitMs: 1000, queueLimit: 12});
      if (limit) gate.coolDown(15_000, paths.report, accountId, limit, limit === 'reportAccount' ? 40130 : 40100);
      const get = (path, params) => {
        gate.check(path, params.advertiser_id);
        return read(path, params);
      };
      calls.length = 0;
      const detail = await readDetail(get, accountId, day, undefined, live, awemeId, layer);
      layer.commit(detail);
      return {calls: calls.toSorted(), detail};
    }
    async function interrupt(age, limit, policy) {
      await assert.rejects(collect(age, policy, limit), error =>
        error instanceof OceanRateLimitError && error.cooldownScope === limit);
    }
    return {collect, interrupt, cache, open, calls, read};
  }

  for (const limits of [['report', 'report'], ['reportAccount', 'report', 'reportAccount']]) {
    test(tenant + ' 连续 ' + limits.length + ' 轮报表受限后仅重读三份报表，各层按原采样时点到期', async () => {
      using db = new DatabaseSync(':memory:');
      const {collect, interrupt} = setup(db, start);
      const first = await collect(0);
      assert.deepEqual(first.calls, full);
      assert.deepEqual(first.detail.readPlan, {standard: 1, marketing: 1, parents: 1, projects: 1,
        audience: 1, maxAudience: 1, tools: 1, basic: 2, tasks: 1, materials: 2});
      assert.equal(first.detail.partial, false);
      for (const [index, limit] of limits.entries()) await interrupt(60_000 + index * 30_000, limit);
      const recovered = await collect(150_000);
      assert.deepEqual(recovered.calls, reports);
      assert.deepEqual(recovered.detail, first.detail);
      assert.deepEqual((await collect(179_999)).calls, reports);
      const renewed = await collect(180_000);
      assert.deepEqual(renewed.calls, [...reports, ...tasks].sort());
      assert.equal(renewed.detail.settingsAt, start);
      assert.equal(renewed.detail.materialsAt, start);
      assert.deepEqual((await collect(239_999)).calls, reports);
      const expired = await collect(240_000);
      assert.deepEqual(expired.calls, [...reports, ...lists, ...materials].sort());
      assert.equal(expired.detail.settingsAt, start + 180_000);
      assert.equal(expired.detail.materialsAt, start + 240_000);
    });
  }

  test(tenant + ' 限流跨过任务到期时点，恢复时只补任务和工具，报表缺项后不得继续保留', async () => {
    using db = new DatabaseSync(':memory:');
    const {collect, interrupt} = setup(db, start);
    await collect(0);
    await interrupt(150_000, 'report');
    await interrupt(180_000, 'reportAccount');
    const renewed = await collect(190_000);
    assert.deepEqual(renewed.calls, [...reports, ...tasks].sort());
    assert.equal(renewed.detail.settingsAt, start);
    assert.equal(renewed.detail.materialsAt, start);
    db.exec("UPDATE facts SET body=json_remove(body,'$.metrics.game_pay_count') WHERE source='STD_BASIC_DATA'");
    const incomplete = await collect(200_000);
    assert.deepEqual(incomplete.calls, reports);
    assert.deepEqual(incomplete.detail.issues, ['standardReport']);
    await interrupt(210_000, 'reportAccount');
    assert.deepEqual((await collect(220_000)).calls, full);
  });

  test(tenant + ' 普通恢复后再次中断仍可保留，托管与写后核验均独立读取', async () => {
    using db = new DatabaseSync(':memory:');
    const {collect, interrupt, calls, read} = setup(db, start);
    await collect(0);
    await interrupt(30_000, 'reportAccount');
    assert.deepEqual((await collect(50_000)).calls, reports);
    await interrupt(60_000, 'report');
    await interrupt(90_000, 'reportAccount');
    assert.deepEqual((await collect(100_000)).calls, reports);
    db.exec('SAVEPOINT initial');
    db.prepare("UPDATE facts SET body=json_set(body,'$.budget','600.00') WHERE source=?").run(paths.standard);
    calls.length = 0;
    const controller = new AbortController();
    const control = await readControlDetail(read, {accountId, awemeId, edition: 'standard', id: projectId, projectId},
      controller.abort.bind(controller));
    assert.equal(control.standard[0].budgetFen, 60_000);
    assert.deepEqual(calls.sort(), [paths.standard, paths.audience].sort());
    db.exec('ROLLBACK TO initial; RELEASE initial');
    const managed = await collect(110_000, {forceSettings: true});
    assert.deepEqual(managed.calls, full);
    assert.equal(managed.detail.settingsAt, start + 110_000);
    assert.equal(managed.detail.materialsAt, start + 110_000);
    assert.deepEqual((await collect(120_000, {forceSettings: true})).calls, settings);
  });

  test(tenant + ' 连续中断后同一时刻到期的清单和删除凭据仍一起复核', () => {
    const cache = createDetailCache();
    const boundary = Date.parse(day + 'T12:00:00+08:00');
    const open = age => cache.open(accountId, day, live, authorized, {scope, force: false, at: boundary + age});
    const first = open(-180_000);
    for (const key of ['standard', 'marketing', 'parents', 'materials/standard', 'materials/marketing']) {
      first.keep(key, {data: new Map()});
    }
    first.keep('deletedProjects', {data: new Set([projectId])});
    first.commit({partial: false, issues: []});
    open(-120_000).retainAfterReportLimit();
    open(-90_000).retainAfterReportLimit();
    const next = open(-60_000);
    assert.equal(next.get('deletedProjects', 240_000).at, boundary - 180_000);
    assert.equal(next.claimStandardRefresh(240_000, next.at), false);
    next.retainAfterReportLimit();
    const due = open(60_000);
    assert.equal(due.get('standard', 240_000), undefined);
    assert.equal(due.get('deletedProjects', 240_000), undefined);
  });

  test(tenant + ' 连续中断后跨日、撤权、换场、版本变化、回拨和强刷均不得恢复旧层', async () => {
    for (const [date, handles, owners, policy, manual] of [
      ['2026-12-25', live, authorized, {at: midnight}],
      [day, live, [], {}],
      [day, live, null, {}],
      [day, new Set(['other']), authorized, {}],
      [day, live, authorized, {scope: JSON.stringify([accountId, 1, 'other'])}],
      [day, live, authorized, {scope: JSON.stringify([accountId, 2, 'room_38864'])}],
      [day, live, authorized, {}, new Set([awemeId])],
      [day, live, authorized, {at: start + 89_999}],
      [day, live, authorized, {force: true}],
    ]) {
      using db = new DatabaseSync(':memory:');
      const issued = date === day ? start : midnight - 120_000;
      const {collect, interrupt, cache, open} = setup(db, issued);
      await collect(0);
      await interrupt(60_000, 'report');
      await interrupt(90_000, 'reportAccount');
      const next = cache.open(accountId, date, handles, owners, {scope, force: false, at: issued + 91_000, ...policy}, manual);
      for (const layer of [next, open(92_000)]) {
        for (const key of ['standard', 'marketing', 'parents', 'materials/standard', 'materials/marketing',
          'tools/[' + projectId + ']', 'tasks/' + projectId + '/' + awemeId]) assert.equal(layer.get(key, 240_000), undefined);
      }
    }
  });

  test(tenant + ' 限流回执晚于同刻新轮次、已替换清单或强刷中断均不能复活旧缓存', async () => {
    using db = new DatabaseSync(':memory:');
    const {collect, interrupt, open} = setup(db, start);
    await collect(0);
    await interrupt(60_000, 'report');
    const late = open(90_000);
    db.prepare("UPDATE facts SET body=json_set(body,'$.budget','600.00') WHERE source=?").run(paths.standard);
    await collect(90_000, {force: true});
    late.retainAfterReportLimit();
    const newer = await collect(100_000);
    assert.deepEqual(newer.calls, reports);
    assert.equal(newer.detail.standard[0].budgetFen, 60_000);
    const changed = open(110_000);
    changed.keep('parents', {data: new Map()});
    changed.retainAfterReportLimit();
    assert.deepEqual((await collect(120_000)).calls, full);
    await interrupt(130_000, 'report');
    await interrupt(140_000, 'reportAccount', {force: true});
    assert.deepEqual((await collect(150_000)).calls, full);
  });
}
