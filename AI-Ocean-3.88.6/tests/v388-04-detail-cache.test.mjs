import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-23', start = Date.parse(day + 'T10:00:00+08:00');
const midnight = Date.parse('2026-12-24T00:00:00+08:00');
const accountId = '9000000000000038804', awemeId = 'live_38804', roomId = '3880401';
const project = '9100000000000000001', live = new Set([awemeId]), authorized = [{awemeId}];
const complete = {partial: false, issues: []};
const lists = ['standard', 'marketing', 'parents'];
const materials = ['materials/standard', 'materials/marketing'];
const policy = at => ({at, scope: roomId, force: false});

function keepLists(layer, budget) {
  layer.keep('standard', {data: new Map([[project, {aweme_id: awemeId, budget}]])});
  for (const key of ['marketing', 'parents']) layer.keep(key, {data: new Map()});
}

function finish(layer, budget, result) {
  keepLists(layer, budget);
  for (const key of materials) layer.keep(key, {data: {records: new Map()}});
  layer.commit(result);
}

function inventory(db, paths, count) {
  db.exec(`CREATE TABLE projects(project_id TEXT PRIMARY KEY, aweme_id TEXT, opt_status TEXT,
    budget TEXT, pos INTEGER, stat_cost TEXT, verified INTEGER) STRICT`);
  const insert = db.prepare("INSERT INTO projects VALUES(?,?,'ENABLE','500.00',?,'1.00',1)");
  for (let i = 0; i < count; i++) insert.run(String(BigInt(project) + BigInt(i)), awemeId, i + 1);
  const list = db.prepare('SELECT project_id, aweme_id, opt_status, budget FROM projects ORDER BY pos');
  const tools = db.prepare('SELECT project_id FROM projects WHERE verified AND project_id IN (SELECT value FROM json_each(?))');
  const costs = db.prepare('SELECT project_id, stat_cost FROM projects ORDER BY project_id');
  const calls = [];
  function read(path, params) {
    assert.equal(params.advertiser_id, accountId);
    const source = params.dimensions?.includes('audience_adjustment_id') ? 'tasks' : params.data_topic ?? path;
    calls.push(source);
    if (path === paths.tools) {
      const ids = params.project_ids.slice(1, -1).split(',');
      return {project_adjust_info: tools.all(JSON.stringify(ids))};
    }
    const rows = path === paths.standard ? list.all() : source === 'STD_BASIC_DATA' ?
      costs.all().map(({project_id, stat_cost}) => ({dimensions: {cdp_project_id: project_id},
        metrics: {stat_cost, show_cnt: 100, click_cnt: 10, convert_cnt: 1, game_pay_count: 1}})) : [];
    const {page, page_size} = params.page_info ?? params;
    return {[path === paths.report ? 'rows' : 'list']: rows.slice((page - 1) * page_size, page * page_size),
      page_info: {page, page_size, total_number: rows.length, total_page: Math.ceil(rows.length / page_size)}};
  }
  return {read, take: () => calls.splice(0).sort()};
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createDetailCache} = await load('ocean-detail-cache');
  const {oceanPaths: paths} = await load('ocean-data');
  const {parseServerJson} = await load('server-config');
  const {readDetail} = await load('ocean-detail');
  const {detailRows, selectedDetail} = await load('center-reports');
  const {planFor, ControlError} = await load('control-evidence');

  function reader(db, count) {
    const source = inventory(db, paths, count), cache = createDetailCache();
    const read = (path, params) => parseServerJson(Buffer.from(JSON.stringify(source.read(path, params))));
    return async (age, forceSettings, owners = authorized) => {
      const at = start + age;
      const layer = cache.open(accountId, day, live, owners, {...policy(at), forceSettings});
      const raw = await readDetail(read, accountId, day, undefined, live, owners.length === 1 ? awemeId : null, layer);
      layer.commit(raw);
      const detail = selectedDetail(detailRows(raw, accountId, at), live, owners, at);
      return {at, detail, calls: source.take(), readPlan: raw.readPlan};
    };
  }

  test(company + ' 冷采、缓存复用和托管全量核验均保留实际项目、工具批次和第二页报表', async () => {
    for (const count of [20, 21, 99, 100, 101]) {
      using db = new DatabaseSync(':memory:');
      const collect = reader(db, count);
      const cold = await collect(0, false);
      assert.deepEqual(cold.detail.issues, []);
      const pages = Math.ceil(count / 100);
      assert.deepEqual(cold.readPlan, {standard: pages, marketing: 1, parents: 1, basic: pages + 1,
        tasks: 1, materials: 2, projects: count, audience: count, maxAudience: 1, tools: Math.ceil(count / 20)});
      assert.equal(cold.calls.filter(key => key === paths.standard).length, cold.readPlan.standard);
      assert.equal(cold.calls.filter(key => key === paths.audience).length, cold.readPlan.audience);
      assert.equal(cold.calls.filter(key => key === paths.tools).length, cold.readPlan.tools);
      assert.equal(cold.calls.filter(key => key === 'STD_BASIC_DATA').length, pages);
      const warm = await collect(30_000, false);
      assert.equal(warm.calls.length, pages + 2);
      assert.deepEqual(warm.readPlan, cold.readPlan);
      const managed = await collect(60_000, true);
      assert.equal(managed.calls.filter(key => key === paths.audience).length, count);
      assert.deepEqual(managed.readPlan, cold.readPlan);
    }
  });

  test(company + ' 新效果保留原设置时间，满两分钟及工具缺行均阻断调控，独立更新齐备后恢复', async () => {
    using db = new DatabaseSync(':memory:');
    const collect = reader(db, 1);
    function plan({at, detail}) {
      const account = {accountId, awemes: authorized, detail, detailAt: detail.settingsAt, metricsAt: at,
        detailPartial: detail.partial, stale: detail.partial};
      const room = {roomId, accountIds: [accountId], awemeId, anchorId: '3880402',
        observedAt: at, startedAt: start - 60_000, status: 'LIVING', endedAt: null};
      return planFor({company, version: '2.0', asOf: at, accounts: [account], rooms: [room]},
        {accountId, roomId, id: project, edition: 'standard', enabled: false}, at);
    }
    const first = await collect(0, false);
    assert.equal(first.detail.standard[0].spendFen, 100);
    db.exec("UPDATE projects SET budget='600.00', stat_cost='2.00'");
    const before = await collect(119_999, false);
    assert.equal(plan(before).evidenceUntil, start + 120_000);
    db.exec("UPDATE projects SET stat_cost='3.00'");
    const expired = await collect(120_000, false);
    assert.deepEqual(expired.calls, ['BASIC_DATA', 'STD_BASIC_DATA', 'tasks']);
    assert.equal(expired.detail.standard[0].spendFen, 300);
    assert.equal(expired.detail.standard[0].budgetFen, 50_000);
    assert.equal(expired.detail.settingsAt, start);
    assert.equal(expired.detail.materialsAt, start);
    assert.equal(expired.detail.partial, false);
    assert.throws(() => plan(expired), ControlError);
    const updated = await collect(120_001, true);
    assert.equal(updated.detail.standard[0].budgetFen, 60_000);
    assert.equal(updated.detail.settingsAt, updated.at);
    assert.equal(plan(updated).evidenceUntil, updated.at + 120_000);
    db.exec('UPDATE projects SET verified=0');
    const missing = await collect(120_002, true);
    assert.deepEqual(missing.detail.issues, ['tasksTools']);
    assert.throws(() => plan(missing), ControlError);
    db.exec('UPDATE projects SET verified=1');
    const restored = await collect(120_003, true);
    assert.deepEqual(restored.calls, first.calls);
    assert.equal(restored.detail.materialsAt, restored.at);
    assert.equal(plan(restored).evidenceUntil, restored.at + 120_000);
  });

  for (const count of [21, 43]) for (const managed of [false, true]) test(company + (managed ? ' 托管 ' : ' 普通 ') +
    count + ' 个项目跨批换序保持读取预算和原始时间，缺任一工具配置不得判作完整', async t => {
    const batches = Math.ceil(count / 20);
    const totals = [];
    for (const reverse of [false, true]) {
      using db = new DatabaseSync(':memory:');
      const collect = reader(db, count);
      const first = await collect(0, managed);
      assert.equal(first.calls.filter(path => path === paths.tools).length, batches);
      if (!managed) await collect(180_000, false);
      if (reverse) db.exec('UPDATE projects SET pos=-pos');
      const next = await collect(managed ? 60_000 : 240_000, managed);
      const {detail, calls} = next;
      totals.push(calls.length);
      assert.deepEqual(detail.issues, []);
      assert.deepEqual(detail.standard, reverse ? first.detail.standard.toReversed() : first.detail.standard);
      assert.equal(detail.settingsAt, managed ? next.at : start + 180_000);
      assert.equal(detail.materialsAt, managed ? start : next.at);
      assert.equal(calls.includes('STD_MATERIAL_DATA'), !managed);
      assert.equal(calls.includes('MATERIAL_DATA'), !managed);
      assert.equal(calls.filter(path => path === paths.tools).length, managed ? batches : 0);
      assert.equal(calls.length, managed ? 6 + count + batches : 8);
      db.prepare('UPDATE projects SET verified=0 WHERE project_id=?').run(project);
      const incomplete = await collect(241_000, true);
      assert.equal(incomplete.detail.partial, true);
      assert.deepEqual(incomplete.detail.issues, ['tasksTools']);
      assert.equal(incomplete.calls.filter(path => path === paths.tools).length, batches);
    }
    t.diagnostic('项目顺序稳定与整表倒序的读取次数 ' + totals.join(' / '));
  });

  for (const offset of [-1n, 100n]) test(company + ' 跨批换序并换入' + (offset > 0n ? '更大' : '更小') +
    '的项目 ID，只核验变更批次，授权变化重读全部批次', async () => {
    using db = new DatabaseSync(':memory:');
    const collect = reader(db, 43);
    const first = await collect(0, false);
    await collect(180_000, false);
    const replacement = String(BigInt(project) + offset);
    db.exec('UPDATE projects SET pos=-pos');
    db.prepare('UPDATE projects SET project_id=?, verified=0 WHERE project_id=?').run(replacement, project);
    const missing = await collect(240_000, false);
    assert.deepEqual(missing.detail.issues, ['tasksTools']);
    assert.equal(missing.calls.filter(path => path === paths.tools).length, 1);
    assert.equal(missing.calls.filter(path => path === paths.audience).length, 1);
    assert.equal(missing.detail.standard.at(-1).id, replacement);
    assert.equal(missing.detail.standard.some(row => row.id === project), false);
    db.prepare('UPDATE projects SET verified=1 WHERE project_id=?').run(replacement);
    const restored = await collect(241_000, false);
    assert.deepEqual(restored.detail.issues, []);
    assert.deepEqual(restored.calls, ['BASIC_DATA', 'STD_BASIC_DATA', 'tasks', paths.tools].sort());
    const expired = await collect(360_000, false);
    assert.equal(expired.calls.filter(path => path === paths.tools).length, 2);
    assert.equal(expired.detail.settingsAt, start + 240_000);
    const scoped = await collect(361_000, false, [...authorized, {awemeId: 'other'}]);
    assert.deepEqual(scoped.calls, first.calls);
    assert.equal(scoped.detail.settingsAt, scoped.at);
    assert.equal(scoped.detail.materialsAt, scoped.at);
    assert.deepEqual(scoped.detail.issues, []);
  });

  test(company + ' 40 个项目新增最小 ID 再移除，原两批仍按各自时效核验', async () => {
    using db = new DatabaseSync(':memory:');
    const collect = reader(db, 40);
    await collect(0, false);
    await collect(180_000, false);
    const added = String(BigInt(project) - 1n);
    db.prepare("INSERT INTO projects VALUES(?,?,'ENABLE','500.00',41,'1.00',1)").run(added, awemeId);
    const expanded = await collect(240_000, false);
    assert.deepEqual(expanded.detail.issues, []);
    assert.equal(expanded.detail.standard.at(-1).id, added);
    assert.equal(expanded.calls.filter(path => path === paths.tools).length, 1);
    const renewed = await collect(360_000, false);
    assert.equal(renewed.calls.filter(path => path === paths.tools).length, 2);
    db.prepare('DELETE FROM projects WHERE project_id=?').run(added);
    const shrunk = await collect(480_000, false);
    assert.equal(shrunk.calls.includes(paths.tools), false);
    assert.equal(shrunk.detail.standard.length, 40);
    assert.deepEqual(shrunk.detail.issues, []);
  });

  test(company + ' 北京零点、换场、变更在播或授权范围、手选、强刷及时间回退均隔离各层', () => {
    const at = midnight - 2;
    for (const [date, handles, owners, options, manual] of [
      ['2026-12-24', live, authorized, policy(midnight)],
      [day, live, authorized, {...policy(at + 1), scope: '3880403'}],
      [day, new Set(['other']), authorized, policy(at + 1)],
      [day, live, [...authorized, {awemeId: 'other'}], policy(at + 1)],
      [day, live, authorized, policy(at + 1), new Set(['other'])],
      [day, live, authorized, {...policy(at + 1), force: true}],
      [day, live, authorized, policy(at - 1)],
    ]) {
      const cache = createDetailCache();
      finish(cache.open(accountId, day, live, authorized, policy(at)), '500.00', complete);
      const layer = cache.open(accountId, date, handles, owners, options, manual);
      for (const key of [...lists, ...materials]) assert.equal(layer.get(key, 240_000), undefined);
      const back = cache.open(accountId, day, live, authorized, policy(at + 1));
      assert.equal(back.get('standard', 240_000), undefined);
    }
    for (const settingsAt of [at, midnight + 1]) {
      const detail = detailRows({...complete, standard: [], marketing: [], tasks: [], materials: [],
        settingsAt, materialsAt: midnight}, accountId, midnight);
      assert.equal(detail.settingsAt, null);
      assert.deepEqual(detail.issues, ['invalidTime']);
      assert.equal(detail.partial, true);
    }
  });

  test(company + ' 同刻或乱序完成不能覆盖新轮次，未提交的强刷不回退到旧设置', () => {
    for (const offset of [0, 1]) {
      const cache = createDetailCache();
      const open = age => cache.open(accountId, day, live, authorized, policy(start + age));
      const late = open(0);
      finish(open(offset), '600.00', complete);
      finish(late, '500.00', complete);
      const prior = open(2).get('standard', 240_000);
      assert.equal(prior.at, start + offset);
      assert.equal(prior.data.get(project).budget, '600.00');
      finish(open(3), '700.00', complete);
      cache.open(accountId, day, live, authorized, {...policy(start + 4), force: true});
      const next = open(5);
      for (const key of [...lists, ...materials]) assert.equal(next.get(key, 240_000), undefined);
    }
  });

  test(company + ' 缓存分片数或字节数溢出、明细截断均不得让托管继承旧素材', () => {
    for (const reason of ['full', 'parts', 'bytes', 'truncated']) {
      const cache = createDetailCache();
      const first = cache.open(accountId, day, live, authorized, policy(start));
      keepLists(first, '500.00');
      for (const name of materials) first.keep(name, {data: {records: new Map()}});
      const length = ['full', 'parts'].includes(reason) ? 4096 - lists.length - materials.length : 0;
      const tasks = Array.from({length}, (_, i) => 'tasks/' + (i + 1) + '/' + awemeId);
      for (const key of tasks) first.keep(key, {data: []});
      if (reason === 'parts') first.keep('tools/[1]', {data: false});
      if (reason === 'bytes') first.keep('tasks/' + project + '/' + awemeId, {data: Buffer.alloc(32 * 1024 * 1024)});
      first.commit({...complete, truncated: reason === 'truncated'});
      if (reason === 'bytes' || reason === 'parts') {
        const ordinary = cache.open(accountId, day, live, authorized, policy(start + 1));
        const excess = reason === 'parts' ? 'tools/[1]' : 'tasks/' + project + '/' + awemeId;
        assert.equal(ordinary.get(excess, 180_000), undefined);
        for (const key of [...lists, ...tasks, ...materials]) {
          const saved = ordinary.get(key, 180_000);
          if (saved) ordinary.keep(key, saved);
        }
        ordinary.commit(complete);
      }
      const next = cache.open(accountId, day, live, authorized, {...policy(start + 2), forceSettings: true});
      keepLists(next, '500.00');
      for (const key of tasks) next.keep(key, {data: []});
      for (const name of materials) {
        const saved = next.get(name, 240_000);
        if (reason === 'full') assert.equal(saved.at, start);
        else assert.equal(saved, undefined);
      }
    }
  });

  test(company + ' 户数超过上限，最早在途回执不能重新写入或挤掉末户，命中数据保持原时点', () => {
    const cache = createDetailCache();
    const open = (i, age) => cache.open(String(BigInt(accountId) + BigInt(i)), day, live, authorized, policy(start + age));
    const late = open(0, 0);
    for (let i = 1; i <= 512; i++) finish(open(i, 1), String(i), complete);
    finish(late, '0', complete);
    assert.equal(open(0, 2).get('standard', 240_000), undefined);
    const latest = open(512, 3).get('standard', 240_000);
    assert.equal(latest.at, start + 1);
    assert.equal(latest.data.get(project).budget, '512');
  });

  test(company + ' 提前读取限同户每窗口一次且至多十二户，不跨北京零点，不接受回拨或过晚的请求', () => {
    const cache = createDetailCache();
    function prepare(id, boundary) {
      finish(cache.open(id, day, live, authorized, policy(boundary - 180_000)), '500.00', complete);
      return cache.open(id, day, live, authorized, policy(boundary - 60_000));
    }
    for (let i = 0; i < 13; i++) {
      const layer = prepare(String(BigInt(accountId) + BigInt(i)), start);
      assert.equal(layer.claimStandardRefresh(240_000, layer.at - 1), false);
      assert.equal(layer.claimStandardRefresh(240_000, start - 5_999), false);
      assert.equal(layer.claimStandardRefresh(240_000, layer.at), i < 12);
      assert.equal(layer.claimStandardRefresh(240_000, layer.at), false);
    }
    const late = prepare(accountId, midnight);
    assert.equal(late.claimStandardRefresh(240_000, late.at), false);
  });
}
