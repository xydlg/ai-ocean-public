import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const accountId = '9223372036854775001', awemeId = 'auction_02', day = '2026-12-16';
const projectId = '9223372036854775002';
const id = i => String(9100000000000000000n + BigInt(i));
const owner = {advertiser_id: accountId, aweme_id: awemeId, project_id: projectId, opt_status: 'ENABLE'};
const metrics = {stat_cost: '1.01', show_cnt: 10, click_cnt: 5, convert_cnt: 2, game_pay_count: 1};

function ledger(t, paths) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE data(source TEXT, pos INTEGER, body TEXT, PRIMARY KEY(source,pos)) STRICT;
    CREATE TABLE reads(source TEXT, page INTEGER, size INTEGER, filter TEXT) STRICT;`);
  const insert = db.prepare('INSERT INTO data VALUES(?,?,?)');
  const size = db.prepare('SELECT coalesce(max(pos),0) AS n FROM data WHERE source=?');
  const query = db.prepare('SELECT body FROM data WHERE source=? AND pos BETWEEN ? AND ? ORDER BY pos');
  const log = db.prepare('INSERT INTO reads VALUES(?,?,?,?)');
  const add = (source, count, make) => {
    for (let i = 1; i <= count; i++) insert.run(source, i, JSON.stringify(make(i)));
  };
  function get(path, params) {
    const report = path === paths.report;
    const source = report ? params.data_topic + '/' + params.dimensions.join('/') : path;
    const {page, page_size} = params.page_info ?? params;
    const filter = params.filtering?.aweme_ids ? JSON.stringify(params.filtering.aweme_ids) : params.filtering;
    log.run(source, page, page_size, params.account_ids ?? filter ?? null);
    const n = size.get(source).n;
    const rows = query.all(source, (page - 1) * page_size + 1, page * page_size).map(row => JSON.parse(row.body));
    return {[report ? 'rows' : 'list']: rows,
      page_info: {page, page_size, total_number: n, total_page: Math.ceil(n / page_size)}};
  }
  const pages = source => db.prepare('SELECT page FROM reads WHERE source=? ORDER BY rowid').all(source).map(row => row.page);
  return {db, add, get, pages};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
  const {oceanPaths: paths} = await load('ocean-data');
  const {readControlDetail, readDetail} = await load('ocean-detail');
  const {createDetailCache} = await load('ocean-detail-cache');
  const {detailRows, selectedDetail} = await load('center-reports');
  const {readCosts, readRooms} = await load('ocean-live');

  test(tenant + ' 消耗和直播分片保留完整 ID，空结果不补零也不拆分重查', async t => {
    const {db, get} = ledger(t, paths);
    const accounts = Array.from({length: 101}, (_, i) => id(i + 1));
    const handles = Array.from({length: 11}, (_, i) => ({awemeId: 'anchor_' + i}));
    assert.deepEqual(await readCosts(get, accounts, day), []);
    assert.deepEqual(await readRooms(get, accountId, handles, day), []);
    const filters = source => db.prepare('SELECT filter FROM reads WHERE source=? ORDER BY rowid')
      .all(source).map(row => row.filter);
    const batches = filters(paths.costs).map(value => value.slice(1, -1).split(','));
    const rooms = filters(paths.rooms).map(value => JSON.parse(value));
    assert.deepEqual(batches.map(batch => batch.length), tenant === 'orgbravo' ? [100, 1] : [50, 50, 1]);
    assert.deepEqual(rooms.map(batch => batch.length), tenant === 'orgbravo' ? [4, 4, 3] : [10, 1]);
    assert.deepEqual(batches.flat(), accounts);
    assert.deepEqual(rooms.flat(), handles.map(row => row.awemeId));
  });

  for (const [kind, size] of [['marketing', 20], ['parents', 100], ['standard', 100], ['audience', 100]]) {
    test(tenant + ' ' + kind + ' 按完整 ID 读取末页，重复页后停止，修复后独立重读', async t => {
      const {db, add, get, pages} = ledger(t, paths);
      const path = paths[kind];
      const marketing = kind === 'marketing' || kind === 'parents';
      const identity = {accountId, awemeId, projectId, edition: marketing ? 'marketing' : 'standard',
        id: marketing ? id(1) : projectId};
      const read = (controller = new AbortController()) => readControlDetail(get, identity, () => controller.abort());
      if (marketing) {
        add(paths.marketing, kind === 'marketing' ? 201 : 1, i => ({...owner, promotion_id: id(i)}));
        add(paths.parents, kind === 'parents' ? 201 : 1, i => ({...owner, project_id: i === 1 ? projectId : id(i)}));
      } else {
        add(paths.standard, kind === 'standard' ? 201 : 1, i => ({...owner, project_id: i === 1 ? projectId : id(i)}));
        if (kind === 'audience') add(path, 201, i => ({schedule_id: id(i), project_id: projectId, first_status: 'ADJUSTING'}));
      }
      const complete = await read();
      const all = Array.from({length: Math.ceil(201 / size)}, (_, i) => i + 1);
      assert.deepEqual(pages(path), all);
      if (kind === 'marketing' || kind === 'audience') {
        assert.deepEqual((marketing ? complete.marketing : complete.tasks).map(row => row.id),
          Array.from({length: 201}, (_, i) => id(i + 1)));
      }
      if (kind === 'audience') assert.equal(db.prepare('SELECT DISTINCT filter FROM reads WHERE source=?').get(path).filter,
        '{"project_id":' + projectId + ',"first_status":"ALL_INCLUDE_DELETED"}');
      db.exec('DELETE FROM reads; SAVEPOINT original');
      db.prepare(`UPDATE data AS d SET body=(SELECT body FROM data WHERE source=d.source AND pos=d.pos-?)
        WHERE d.source=? AND d.pos BETWEEN ? AND ?`).run(size, path, size + 1, size * 2);
      const controller = new AbortController();
      await assert.rejects(read(controller), /重复/u);
      assert.equal(controller.signal.aborted, true);
      assert.deepEqual(pages(path), [1, 2]);
      db.exec('ROLLBACK TO original');
      const field = kind === 'marketing' ? 'promotion_id' : kind === 'audience' ? 'schedule_id' : 'project_id';
      db.prepare('UPDATE data SET body=json_set(body,?,9223372036854775000) WHERE source=? AND pos=1')
        .run('$.' + field, path);
      await assert.rejects(read(), /对象 ID 无效/u);
      assert.deepEqual(pages(path), [1]);
      db.exec('ROLLBACK TO original');
      assert.deepEqual(await read(), complete);
      assert.deepEqual(pages(path), all);
    });
  }

  for (const mode of ['正常', '重复', '缺行', '空页']) {
    test(tenant + ' 单元报表第二页' + mode + '时保留可核实的指标，缺失不计为零', async t => {
      const {db, add, get, pages} = ledger(t, paths);
      const source = 'BASIC_DATA/cdp_promotion_id';
      add(paths.parents, 1, () => owner);
      add(paths.marketing, 201, i => ({...owner, promotion_id: id(i)}));
      add(source, 201, i => ({dimensions: {cdp_promotion_id: id(mode === '重复' && i > 100 && i <= 200 ? i - 100 : i)}, metrics}));
      if (mode === '缺行' || mode === '空页') db.prepare('DELETE FROM data WHERE source=? AND pos BETWEEN 101 AND ?')
        .run(source, mode === '缺行' ? 101 : 200);
      const live = new Set([awemeId]), identities = [{awemeId}], at = Date.parse(day + 'T12:00:00+08:00');
      for (const cache of [null, createDetailCache().open(accountId, day, live, identities, {at, scope: 's', force: false})]) {
        db.exec('DELETE FROM reads');
        const detail = await readDetail(get, accountId, day, undefined, live, awemeId, cache);
        const result = selectedDetail(detailRows(detail, accountId, at), live, identities, at);
        const broken = mode === '缺行' || mode === '空页';
        assert.deepEqual(pages(source), broken ? [1, 2] : [1, 2, 3]);
        assert.equal(result.marketing.length, 201);
        assert.equal(result.partial, mode !== '正常');
        const missing = result.marketing.filter(row => row.spendFen === null);
        assert.equal(missing.length, broken ? 201 : mode === '重复' ? 100 : 0);
        assert.ok(missing.every(row => row.shows === null && row.clicks === null && row.paid === null));
        assert.equal(result.marketing[100].spendFen, mode === '正常' ? 101 : null);
        assert.equal(result.marketing.at(-1).spendFen, broken ? null : 101);
        if (cache && mode !== '正常') assert.ok(result.issues.includes('marketingReport'));
      }
    });
  }
}
