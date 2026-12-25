import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-23', start = Date.parse(day + 'T11:00:00+08:00');
const accountId = '9000000000000038850', live = new Set(['live_3885']);
const handles = [{awemeId: 'live_3885'}, {awemeId: 'closed_3885'}];
const authorized = new Set(handles.map(row => row.awemeId));

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {oceanPaths: paths} = await load('ocean-data');
  const {readDetail} = await load('ocean-detail');
  const {createDetailCache} = await load('ocean-detail-cache');
  const {createOceanThrottle, OceanRateLimitError} = await load('ocean-throttle');
  const settings = [paths.standard, paths.parents, paths.marketing];
  const all = [...settings, 'STD_BASIC_DATA', 'STD_BASIC_DATA', 'BASIC_DATA', 'STD_MATERIAL_DATA', 'MATERIAL_DATA'].sort();
  const core = ['STD_BASIC_DATA', 'STD_BASIC_DATA', 'BASIC_DATA'].sort();
  function ledger(db) {
    const cache = createDetailCache();
    db.exec(`CREATE TABLE units(promotion_id TEXT PRIMARY KEY, project_id TEXT, aweme_id TEXT, opt_status TEXT,
      status TEXT, status_first TEXT, advertiser_id TEXT, shows INTEGER) STRICT;
      CREATE TABLE reads(source TEXT) STRICT;`);
    db.prepare("INSERT INTO units VALUES ('300','400','closed_3885','DISABLE','DELETED','PROMOTION_STATUS_DELETED',?,0)").run(accountId);
    const list = db.prepare('SELECT advertiser_id, promotion_id, project_id, aweme_id, opt_status, status, status_first FROM units');
    const totals = db.prepare('SELECT promotion_id, shows FROM units');
    const log = db.prepare('INSERT INTO reads VALUES (?)');
    const read = (path, params) => {
      assert.equal(params.advertiser_id, accountId);
      const source = params.data_topic ?? path;
      log.run(source);
      const rows = path === paths.marketing ? list.all() : source === 'BASIC_DATA' ?
        totals.all().map(row => ({dimensions: {cdp_promotion_id: row.promotion_id},
          metrics: {stat_cost: '0.00', show_cnt: row.shows, click_cnt: 0, convert_cnt: 0, game_pay_count: 0}})) : [];
      return {[path === paths.report ? 'rows' : 'list']: rows,
        page_info: {page: params.page, page_size: params.page_size, total_number: rows.length, total_page: rows.length ? 1 : 0}};
    };
    return async (age, options, limit) => {
      db.exec('DELETE FROM reads');
      const layer = cache.open(accountId, day, live, handles, {scope:'room', force:false, at:start + age, ...options});
      const gate = createOceanThrottle({concurrency: 6, pathIntervalMs: 0, waitMs: 1000, queueLimit: 12});
      if (limit) gate.coolDown(15_000, paths.report, accountId, limit, 40110);
      const get = (path, params) => {
        gate.check(path, accountId);
        return read(path, params);
      };
      const detail = await readDetail(get, accountId, day, undefined, live, null, layer, undefined, undefined, undefined, authorized);
      layer.commit(detail);
      return {calls: db.prepare('SELECT source FROM reads ORDER BY source').all().map(r => r.source), detail};
    };
  }

  test(tenant + ' 已明确删除的非在播独立单元，五项全零才可免查父项目，出现展示或过期立即核验', async () => {
    using db = new DatabaseSync(':memory:');
    const collect = ledger(db);
    const initial = await collect(0);
    assert.deepEqual(initial.calls, all);
    assert.equal(initial.detail.partial, false);
    const same = await collect(60_000);
    assert.deepEqual(same.calls, core);
    assert.deepEqual(same.detail, initial.detail);
    const expired = await collect(240_000);
    assert.deepEqual(expired.calls, all);
    assert.equal(expired.detail.settingsAt, start + 240_000);
    db.exec('UPDATE units SET shows=1');
    const changed = await collect(241_000);
    assert.deepEqual(changed.calls, [...core, paths.parents].sort());
    assert.ok(changed.detail.issues.includes('marketingOwner'));
    assert.equal(changed.detail.partial, true);
  });

  for (const limit of ['report', 'reportAccount']) test(tenant + ' ' + limit + ' 限流不能丢失同范围有效清单或刷新证据时点', async () => {
    using db = new DatabaseSync(':memory:');
    const collect = ledger(db);
    const first = await collect(0);
    await assert.rejects(collect(60_000, {}, limit), OceanRateLimitError);
    const recovered = await collect(90_000);
    assert.deepEqual(recovered.calls, core);
    assert.deepEqual(recovered.detail, first.detail);
    assert.deepEqual((await collect(240_000)).calls, all);
  });

  test(tenant + ' 限流中断后强刷、托管、范围变化和并发新轮次均不能继承未核实结果', async () => {
    for (const policy of [{force:true}, {forceSettings:true}, {scope:'changed'}, {alignSettings:true, force:true}]) {
      using db = new DatabaseSync(':memory:');
      const collect = ledger(db);
      await collect(0);
      await assert.rejects(collect(60_000, {}, 'report'), OceanRateLimitError);
      const next = await collect(90_000, policy);
      assert.deepEqual(next.calls, all);
      assert.equal(next.detail.settingsAt, start + 90_000);
    }
    const cache = createDetailCache();
    const open = at => cache.open(accountId, day, live, handles, {at, force:false, scope:'original'});
    const keys = ['standard','marketing','parents','materials/standard','materials/marketing'];
    const layer = open(start);
    for (const key of keys) layer.keep(key, {data:new Map()});
    layer.commit({partial:false, issues:[]});
    const interrupted = open(start + 1);
    const fresh = open(start + 2);
    fresh.keep('standard', {data:new Map([['1', 'new']])});
    fresh.commit({partial:true});
    interrupted.retainAfterReportLimit();
    const latest = open(start + 3).get('standard', 240_000);
    assert.equal(latest.at, start + 2);
    assert.equal(latest.data.get('1'), 'new');
  });
}

for (const tenant of ['orgbravo','orgalpha']) {
  const {createDetailCache} = await import('../' + tenant + '/src/' + tenant + '/ocean-detail-cache.mjs');
  const required = ['standard','marketing','parents','materials/standard','materials/marketing'];
  test(tenant + ' 仅在下轮前到期的素材随设置刷新，不提前读取另一版素材', () => {
    const cache = createDetailCache();
    const open = (at, options) => cache.open(accountId, day, live, handles, {at, force:false, scope:'valid', ...options});
    const first = open(start);
    for (const key of required) first.keep(key, {data: new Map()});
    first.commit({partial:false, issues:[]});
    const next = open(start + 1);
    for (const key of required) next.keep(key, key === 'materials/marketing' ? {data:new Map()} : next.get(key, 240_000));
    next.commit({partial:false, issues:[]});
    const check = open(start + 204_000, {alignSettings:true, materialsAfter:start});
    assert.equal(check.get('materials/standard', 240_000), undefined);
    assert.equal(check.get('materials/marketing', 240_000).at, start + 1);
    assert.equal(check.get('standard', 240_000), undefined);
  });

  test(tenant + ' 默认清单和单独核验的删除项目同时到期，免去无效预读，四分钟边界仍按原时刻到期', () => {
    const issued = start - 180_000;
    const initial = (cache, deleted) => {
      const layer = cache.open(accountId, day, live, handles, {at:issued, force:false, scope:'first'});
      for (const key of required) layer.keep(key, {data: new Map()});
      if (deleted) layer.keep('deletedProjects', {data: new Set(['888888'])});
      layer.commit({partial:false, issues:[]});
    };
    for (const deleted of [false, true]) {
      const cache = createDetailCache();
      initial(cache, deleted);
      const open = at => cache.open(accountId, day, live, handles, {at, force:false, scope:'first'});
      const early = open(start - 60_000);
      assert.equal(early.claimStandardRefresh(240_000, early.at), !deleted);
      for (const key of deleted ? [...required, 'deletedProjects'] : required) {
        const prior = early.get(key, 240_000);
        assert.equal(prior.at, issued);
        early.keep(key, prior);
      }
      early.commit({partial:false, issues:[]});
      const due = open(issued + 240_000);
      assert.equal(due.get('standard', 240_000), undefined);
      assert.equal(due.get('deletedProjects', 240_000), undefined);
    }
  });
}
