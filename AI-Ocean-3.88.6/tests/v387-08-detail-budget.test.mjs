import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-23', start = Date.parse(day + 'T10:00:00+08:00');
const accountId = '9000000000000038708', awemeId = 'detail_08';
const live = new Set([awemeId]), authorized = [{awemeId}];
const projects = ['9100000000000000001', '9100000000000000002'];
const metrics = {stat_cost: '1.00', show_cnt: 12, click_cnt: 3, convert_cnt: 1, game_pay_count: 1};
const reports = ['STD_BASIC_DATA', 'BASIC_DATA', 'tasks'];
const materials = ['MATERIAL_DATA', 'STD_MATERIAL_DATA'];

function ledger(db, paths) {
  db.exec('CREATE TABLE detail(source TEXT, pos INTEGER, body TEXT, PRIMARY KEY(source,pos)) STRICT');
  const insert = db.prepare('INSERT INTO detail VALUES(?,?,?)');
  const query = db.prepare('SELECT body FROM detail WHERE source=? ORDER BY pos');
  const calls = [];
  for (const [index, project_id] of projects.entries()) {
    const add = (source, row) => insert.run(source, index + 1, JSON.stringify(row));
    const ad = {advertiser_id: accountId, aweme_id: awemeId, opt_status: 'ENABLE', delivery_setting: {budget: '500.00'}};
    const parent = String(200 + index), unit = String(300 + index), task = String(400 + index);
    add(paths.standard, {...ad, project_id});
    add(paths.parents, {...ad, project_id: parent});
    add(paths.marketing, {...ad, project_id: parent, promotion_id: unit});
    add(paths.tools, {project_id});
    add(paths.audience + project_id, {project_id, schedule_id: task, first_status: 'ADJUSTING'});
    add('STD_BASIC_DATA', {dimensions: {cdp_project_id: project_id}, metrics});
    add('tasks', {dimensions: {cdp_project_id: project_id, audience_adjustment_id: task}, metrics});
    add('BASIC_DATA', {dimensions: {cdp_promotion_id: unit}, metrics});
    add('STD_MATERIAL_DATA', {dimensions: {cdp_project_id: project_id, material_id: String(500 + index)}, metrics});
    add('MATERIAL_DATA', {dimensions: {cdp_promotion_id: unit, material_id: String(600 + index)}, metrics});
  }
  function read(path, params) {
    assert.equal(params.advertiser_id, accountId);
    const source = params.dimensions?.includes('audience_adjustment_id') ? 'tasks' : params.data_topic ?? path;
    calls.push(source);
    const key = path === paths.audience ? source + /"project_id":(\d+)/u.exec(params.filtering)[1] : source;
    const rows = query.all(key).map(row => JSON.parse(row.body));
    if (path === paths.tools) {
      const batch = new Set(params.project_ids.slice(1, -1).split(','));
      return {project_adjust_info: rows.filter(row => batch.has(row.project_id))};
    }
    const {page, page_size} = params.page_info ?? params;
    return {[path === paths.report ? 'rows' : 'list']: rows.slice((page - 1) * page_size, page * page_size),
      page_info: {page, page_size, total_number: rows.length, total_page: Math.ceil(rows.length / page_size)}};
  }
  const reverse = () => db.prepare('UPDATE detail SET pos=-pos WHERE source IN (?,?,?)')
    .run(paths.standard, paths.marketing, paths.parents);
  return {read, reverse, take: () => calls.splice(0).sort()};
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {oceanPaths: paths} = await load('ocean-data');
  const {createDetailCache} = await load('ocean-detail-cache');
  const {readDetail} = await load('ocean-detail');
  const {detailRows, selectedDetail} = await load('center-reports');
  const lists = [paths.standard, paths.marketing, paths.parents];
  const tasks = [paths.tools, paths.audience, paths.audience];
  const settings = [...reports, ...lists, ...tasks].sort(), full = [...settings, ...materials].sort();

  function setup(db) {
    const source = ledger(db, paths), cache = createDetailCache();
    async function collect(second, forceSettings, fields) {
      const at = start + second * 1000;
      const layer = cache.open(accountId, day, live, authorized, {scope: '本场', at, force: false, forceSettings, ...fields});
      const result = await readDetail(source.read, accountId, day, undefined, live, awemeId, layer);
      layer.commit(result);
      const detail = selectedDetail(detailRows(result, accountId, at), live, authorized, at);
      return {detail, calls: source.take()};
    }
    return {collect, reverse: source.reverse};
  }

  for (const managed of [false, true]) test(company + (managed ? ' 托管' : ' 普通') +
    '同户同场只改变清单次序，五轮读取预算与稳定顺序相同，保留原始采集时间', async t => {
    const samples = [];
    for (const reorder of [false, true]) {
      using db = new DatabaseSync(':memory:');
      const {collect, reverse} = setup(db);
      const sequence = [];
      for (const second of [0, 60, 120, 180, 240]) {
        if (reorder && (managed ? second > 0 : second === 240)) reverse();
        const {detail, calls} = await collect(second, managed);
        assert.deepEqual(detail.issues, []);
        assert.equal(detail.partial, false);
        assert.equal(detail.materials.length, 4);
        const flipped = reorder && (managed ? second % 120 === 60 : second === 240);
        assert.deepEqual(detail.standard.map(row => row.id), flipped ? projects.toReversed() : projects);
        sequence.push({calls, settings: (detail.settingsAt - start) / 1000, materials: (detail.materialsAt - start) / 1000});
      }
      samples.push(sequence);
    }
    t.diagnostic('稳定顺序、变换顺序的各轮请求数 ' + JSON.stringify(samples.map(rows => rows.map(row => row.calls.length))));
    assert.deepEqual(samples[1], samples[0]);
    assert.deepEqual(samples[0].map(row => row.calls), managed ? [full, settings, settings, settings, full] :
      [full, reports.toSorted(), reports.toSorted(), [...reports, ...tasks].sort(), [...reports, ...lists, ...materials].sort()]);
    assert.deepEqual(samples[0].map(row => row.settings), managed ? [0, 60, 120, 180, 240] : [0, 0, 0, 0, 180]);
    assert.deepEqual(samples[0].map(row => row.materials), [0, 0, 0, 0, 240]);
  });

  test(company + ' 清单换序伴随同长度预算变动、归属冲突、核验缺口或人工补采时不沿用素材', async () => {
    using db = new DatabaseSync(':memory:');
    const {collect, reverse} = setup(db);
    const change = db.prepare('UPDATE detail SET body=json_set(body,?,?) WHERE source=? AND abs(pos)=1');
    assert.deepEqual((await collect(0, true)).calls, full);
    reverse();
    change.run('$.delivery_setting.budget', '600.00', paths.standard);
    const updated = await collect(60, true);
    assert.deepEqual(updated.calls, full);
    assert.equal(updated.detail.standard.find(row => row.id === projects[0]).budgetFen, 60_000);
    assert.equal(updated.detail.materialsAt, start + 60_000);
    reverse();
    change.run('$.aweme_id', 'detail_09', paths.parents);
    const conflict = await collect(90, true);
    assert.deepEqual(conflict.calls, full);
    assert.ok(conflict.detail.issues.includes('marketingOwner'));
    change.run('$.aweme_id', awemeId, paths.parents);
    assert.deepEqual((await collect(120, true)).calls, full);
    reverse();
    assert.deepEqual((await collect(150, true, {forceMaterials: () => true})).calls, full);
    assert.deepEqual((await collect(180, true, {scope: '下一场'})).calls, full);
  });

  test(company + ' 普通清单换序且日报出现新任务，仍按完整项目 ID 复核工具，缺行后只补读缺项', async () => {
    using db = new DatabaseSync(':memory:');
    const {collect, reverse} = setup(db);
    await collect(0, false);
    await collect(180, false);
    reverse();
    const change = db.prepare("UPDATE detail SET body=json_set(body,?,'499') WHERE source=? AND pos=1");
    change.run('$.dimensions.audience_adjustment_id', 'tasks');
    change.run('$.schedule_id', paths.audience + projects[0]);
    db.exec('SAVEPOINT complete');
    db.prepare('DELETE FROM detail WHERE source=? AND pos=1').run(paths.tools);
    const missing = await collect(240, false);
    assert.deepEqual(missing.calls, [...reports, ...lists, ...materials, paths.tools, paths.audience].sort());
    assert.deepEqual(missing.detail.issues, ['tasksTools']);
    assert.equal(missing.detail.tasks.find(row => row.projectId === projects[0]).id, '499');
    db.exec('ROLLBACK TO complete');
    const recovered = await collect(241, false);
    assert.deepEqual(recovered.calls, [...reports, paths.tools].sort());
    assert.equal(recovered.detail.partial, false);
    assert.equal(recovered.detail.settingsAt, start + 180_000);
  });
}
