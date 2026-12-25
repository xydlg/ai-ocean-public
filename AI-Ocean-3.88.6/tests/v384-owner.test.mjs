import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const accountId = '9000000000000038401', day = '2026-12-22', at = Date.parse(day + 'T11:00:00+08:00');
const identities = Array.from({length: 5}, (_, i) => ({awemeId: 'owner_' + i}));
const live = new Set(identities.slice(0, 4).map(row => row.awemeId));
const zero = {stat_cost: '0.00', show_cnt: 0, click_cnt: 0, convert_cnt: 0, game_pay_count: 0};

function ledger(db, paths) {
  db.exec('CREATE TABLE rows_by_source(source TEXT, body TEXT) STRICT');
  const insert = db.prepare('INSERT INTO rows_by_source VALUES(?,?)');
  const query = db.prepare('SELECT body FROM rows_by_source WHERE source=? ORDER BY rowid LIMIT ? OFFSET ?');
  const total = db.prepare('SELECT count(*) AS n FROM rows_by_source WHERE source=?');
  const reads = [];
  const add = (source, row) => insert.run(source, JSON.stringify(row));
  function read(path, params) {
    assert.equal(params.advertiser_id, accountId);
    const source = params.data_topic ?? path;
    const {page, page_size} = params;
    reads.push(source);
    const n = total.get(source).n;
    const rows = query.all(source, page_size, (page - 1) * page_size).map(row => JSON.parse(row.body));
    return {[path === paths.report ? 'rows' : 'list']: rows,
      page_info: {page, page_size, total_number: n, total_page: Math.ceil(n / page_size)}};
  }
  const report = (id, metrics) => add('BASIC_DATA', {dimensions: {cdp_promotion_id: id}, metrics});
  function unit(id, project, owner, enabled) {
    add(paths.marketing, {advertiser_id: accountId, project_id: project, promotion_id: id,
      opt_status: enabled ? 'ENABLE' : 'DISABLE', aweme_id: owner});
  }
  const parent = (id, owner) => add(paths.parents, {advertiser_id: accountId, project_id: id,
    opt_status: 'ENABLE', aweme_id: owner});
  identities.slice(0, 4).forEach(({awemeId}, i) => {
    const id = String(100 + i), project = String(200 + i);
    parent(project, awemeId);
    unit(id, project, awemeId, true);
    report(id, {...zero, stat_cost: '1.00', show_cnt: 20, click_cnt: 4});
  });
  return {read, reads, report, unit, parent};
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {oceanPaths: paths} = await load('ocean-data');
  const {createDetailCache} = await load('ocean-detail-cache');
  const {readControlDetail, readDetail, marketingOwnerCounts} = await load('ocean-detail');
  const {detailRows, selectedDetail, onlyMaterialsMissing} = await load('center-reports');
  const {createCenterStore} = await load('center-store');
  const {updateAccount} = await load('center');
  const {switches} = await load('control-evidence');
  const target = {accountId, edition: 'marketing', id: '100', projectId: '200', awemeId: identities[0].awemeId};
  const expectedReads = [paths.standard, paths.marketing, paths.parents, 'BASIC_DATA', 'STD_BASIC_DATA',
    'STD_BASIC_DATA', 'MATERIAL_DATA', 'STD_MATERIAL_DATA'].sort();

  async function collect(db, source, time) {
    const layers = createDetailCache().open(accountId, day, live, identities, {scope: 'owner', at: time, force: false});
    const authorized = new Set(identities.map(row => row.awemeId));
    const body = await readDetail(source.read, accountId, day, undefined, live, null, layers, undefined,
      undefined, undefined, authorized);
    layers.commit(body);
    assert.deepEqual(source.reads.splice(0).sort(), expectedReads);
    const selected = selectedDetail(detailRows(body, accountId, time), live, identities, time);
    const store = createCenterStore(db);
    store.directory([{accountId, name: null}], time);
    const [account] = store.accounts();
    updateAccount(store, account, 'awemes', identities, time, day);
    Object.assign(account, {liveAwemes: live, selectedAwemes: live});
    updateAccount(store, account, 'detail', body, time, day);
    return {store, selected, summary: account.data.detail};
  }

  function blocked({store, selected, summary}, reasons) {
    assert.ok(selected.issues.includes('marketingOwner'));
    assert.deepEqual(selected[marketingOwnerCounts], reasons);
    assert.equal(onlyMaterialsMissing(selected, at), false);
    assert.equal(summary.budgetCoverage, 'unknown');
    assert.equal(summary.editionDailySpend.length, 4);
    assert.ok(summary.editionDailySpend.every(row => row.marketing === null));
    assert.equal(selected.marketing.length, 4);
    for (const id of live) assert.equal(store.window(accountId, id, day, at, at).closing, undefined);
    const detail = store.detail(accountId);
    assert.throws(() => switches(detail, target), /不完整/u);
    for (const key of Object.keys(reasons)) assert.ok(!JSON.stringify(detail).includes(key));
  }

  test(company + ' 四场共户，清单外五条五项全零、三条零消耗有活动，按单元区分证据且不重复计数', async () => {
    using db = new DatabaseSync(':memory:');
    const source = ledger(db, paths);
    for (let i = 0; i < 5; i++) source.report(String(300 + i), zero);
    source.report('305', {...zero, show_cnt: 1});
    source.report('306', {...zero, click_cnt: 1});
    source.report('307', {...zero, convert_cnt: 1});
    const result = await collect(db, source, at);
    blocked(result, {unlistedZero: 5, unlistedShows: 1, unlistedClicks: 1, unlistedConversions: 1});
    assert.deepEqual(result.summary.issues, ['marketingOwner']);
    assert.equal(result.summary.settingsAt, at);
    for (let i = 0; i < 8; i++) source.unit(String(300 + i), '200', target.awemeId, false);
    const next = await collect(db, source, at + 60_000);
    assert.deepEqual(next.summary.issues, []);
    assert.equal(next.summary.budgetCoverage, 'confirmed');
    assert.equal(switches(next.store.detail(accountId), target).related.length, 8);
  });

  test(company + ' 未列入清单的付费、消耗和指标缺失分别阻断，不以零消耗或其他有效单元代替归属', async () => {
    using db = new DatabaseSync(':memory:');
    const source = ledger(db, paths);
    source.report('401', {...zero, game_pay_count: 1});
    source.report('402', {...zero, stat_cost: '0.01'});
    source.report('403', {...zero, convert_cnt: null});
    const result = await collect(db, source, at);
    blocked(result, {unlistedPaid: 1, unlistedSpend: 1, unlistedIncomplete: 1});
    assert.ok(result.summary.issues.includes('marketingReport'));
  });

  test(company + ' 清单内的标准版单元归属不明或已撤权，即使关闭且五项全零也不作为完整核算', async () => {
    using db = new DatabaseSync(':memory:');
    const source = ledger(db, paths);
    source.parent('250', null);
    source.unit('150', '250', null, false);
    source.unit('151', '250', 'revoked', false);
    source.report('150', zero);
    source.report('151', zero);
    const result = await collect(db, source, at);
    blocked(result, {missingOwner: 1, outsideAuthorization: 1});
    assert.ok(!JSON.stringify(result.store.detail(accountId)).includes('revoked'));
  });

  test(company + ' 旧格式也不能用撤权单元的零消耗证明整户完整，已核实的未在播号仍可正常隔离', () => {
    const unit = {id: '101', projectId: '201', awemeId: target.awemeId, enabled: true, parentEnabled: true, spendFen: 10};
    const select = awemeId => {
      const hidden = {...unit, id: '109', projectId: '209', awemeId, enabled: false, spendFen: 0};
      const body = {partial: false, standard: [], marketing: [unit, hidden], materials: [], tasks: []};
      return selectedDetail(detailRows(body, accountId, at), live, identities, at);
    };
    const revoked = select('revoked');
    assert.equal(revoked.partial, true);
    assert.equal(revoked.issues, undefined);
    assert.deepEqual(revoked[marketingOwnerCounts], {outsideAuthorization: 1});
    assert.throws(() => switches(revoked, {...target, id: unit.id}), /不完整/u);
    const authorized = select(identities[4].awemeId);
    assert.equal(authorized.partial, false);
    assert.deepEqual(authorized.marketing.map(row => row.id), [unit.id]);
  });

  test(company + ' 调控回读遇同父兄弟单元与父项目抖音号冲突时停止，其他项目不受影响', async () => {
    using db = new DatabaseSync(':memory:');
    const source = ledger(db, paths);
    source.unit('152', '200', identities[1].awemeId, false);
    const controller = new AbortController();
    const read = identity => readControlDetail(source.read, identity, () => controller.abort());
    await assert.rejects(read(target), /抖音号/u);
    assert.deepEqual(source.reads.splice(0).sort(), [paths.marketing, paths.parents].sort());
    const other = await read({...target, id: '101', projectId: '201', awemeId: identities[1].awemeId});
    assert.deepEqual(other.marketing.map(row => row.id), ['101']);
    assert.deepEqual(source.reads.splice(0).sort(), [paths.marketing, paths.parents].sort());
    source.parent('260', null);
    source.unit('160', '260', target.awemeId, true);
    source.unit('161', '260', identities[1].awemeId, false);
    const separate = {...target, id: '160', projectId: '260'};
    assert.deepEqual(switches(await read(separate), separate).related, [['161', false]]);
    source.unit('162', '260', null, false);
    await assert.rejects(read(separate), /抖音号/u);
  });
}
