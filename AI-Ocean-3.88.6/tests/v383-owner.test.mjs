import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-22';
const at = Date.parse(day + 'T12:30:00+08:00');
const extraUnit = '9000000000000038301', orphan = '9000000000000038302';

for (const company of ['orgbravo', 'orgalpha']) {
  const base = new URL('../' + company + '/src/' + company + '/', import.meta.url);
  const load = name => import(new URL(name + '.mjs', base));
  const {demoAccounts, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
  const {oceanPaths: paths} = await load('ocean-data');
  const {readDetail, marketingOwnerCounts} = await load('ocean-detail');
  const {createDetailCache} = await load('ocean-detail-cache');
  const {detailRows, selectedDetail, onlyMaterialsMissing, budgetCoverage} = await load('center-reports');
  const {createCenterStore} = await load('center-store');
  const {updateAccount} = await load('center');
  const {switches} = await load('control-evidence');
  const {accountId, host: {awemeId}} = demoAccounts[0];
  const current = new Set([awemeId]);

  async function samples(t) {
    let spending = 0, materialSpending = 0;
    const requests = [];
    const source = await startDemoSources({now: () => at, openedAt: at,
      spendFen: () => requests.at(-1) === 'MATERIAL_DATA' ? materialSpending : spending,
      observe(path, params) { requests.push(params.data_topic ?? path); }});
    t.after(source.close);
    assert.equal(new URL(source.url).hostname, '127.0.0.1');
    const get = async (path, params) => {
      const endpoint = new URL(path, source.url);
      endpoint.searchParams.set('params', JSON.stringify(params));
      const response = await fetch(endpoint, {signal: t.signal, redirect: 'error'});
      assert.ok(response.ok);
      return response.json();
    };
    await source.ocean.directory();
    const identities = await source.ocean.awemes(accountId);
    const authorized = new Set(identities.map(row => row.awemeId));
    const other = identities.find(row => row.awemeId !== awemeId).awemeId;
    const {list: [unit]} = await get(paths.marketing, {advertiser_id: accountId, page: 1, page_size: 20});
    const {list: [parent]} = await get(paths.parents, {advertiser_id: accountId, page: 1, page_size: 100});
    const active = {...unit, promotion_id: extraUnit};
    const deleted = {...unit, project_id: orphan, status: 'DELETED', status_first: 'PROMOTION_STATUS_DELETED',
      opt_status: 'DISABLE', native_setting: {aweme_id: other, aweme_setting_type: 'SINGLE'}};
    async function read({units, live, proof, spend, materialSpend}) {
      const cache = createDetailCache();
      const open = when => cache.open(accountId, day, live, identities, {at: when, scope: 'owner', force: false});
      const prior = open(at - 30_000);
      prior.keep('marketing', {data: new Map(units.map(row => [row.promotion_id, row]))});
      if (proof) {
        prior.keep('parents', {data: new Map([[parent.project_id, parent]])});
        prior.keep('deletedPromotions', {data: new Set([unit.promotion_id])});
      }
      prior.commit();
      const layers = open(at);
      spending = spend;
      materialSpending = materialSpend ?? spend;
      requests.length = 0;
      const result = await readDetail(get, accountId, day, undefined, live, null, layers, undefined, undefined,
        proof ? authorized : undefined, authorized);
      layers.commit(result);
      assert.ok(!requests.includes(paths.marketing));
      assert.equal(requests.filter(path => path === paths.parents).length, proof ? 0 : 1);
      assert.equal(requests.filter(path => path === 'BASIC_DATA').length, 1);
      assert.equal(requests.filter(path => path === 'MATERIAL_DATA').length, 1);
      return result;
    }
    return {read, identities, active, deleted, unit, other};
  }

  test(company + ' 已删独立单元及素材五项全零，仅属于其他授权号，隔离后保留本场和原采集时间', async t => {
    const {read, identities, active, deleted, other} = await samples(t);
    const report = await read({units: [active, deleted], live: current, spend: 0});
    assert.deepEqual(report.issues, []);
    assert.equal(report.partial, false);
    assert.equal(report.settingsAt, at - 30_000);
    assert.deepEqual(report[marketingOwnerCounts], {deletedZero: 1, deletedMaterialsZero: 1});
    assert.deepEqual(report.marketing.map(row => row.id), [extraUnit]);
    assert.ok(!report.materials.some(row => row.edition === 'marketing'));
    const full = detailRows(report, accountId, at);
    const selected = selectedDetail(full, current, identities, at);
    assert.equal(budgetCoverage(full, selected), 'incomplete');
    assert.equal(selected.partial, false);
    assert.ok(!JSON.stringify(selected).includes(other));
    assert.equal(switches(selected, {accountId, edition: 'marketing', id: extraUnit, awemeId}).parentEnabled, true);
    using db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    store.directory([{accountId, name: null}], at);
    const [account] = store.accounts();
    updateAccount(store, account, 'awemes', identities, at, day);
    Object.assign(account, {liveAwemes: current, selectedAwemes: current});
    updateAccount(store, account, 'detail', report, at, day);
    assert.equal(account.data.detail.partial, false);
    assert.deepEqual(account.data.detail.editionDailySpend, [{awemeId, marketing: 0, standard: 0}]);
    const saved = JSON.stringify(store.detail(accountId));
    for (const value of [other, orphan, deleted.promotion_id, 'deletedZero']) assert.ok(!saved.includes(value));
  });

  test(company + ' 归属、删除状态、共享父级、开关、正消耗任一证据不符均阻断', async t => {
    const {read, identities, deleted, active, unit, other} = await samples(t);
    for (const [change, reason] of [
      [{advertiser_id: undefined}, 'missingParent'], [{opt_status: 'ENABLE'}, 'missingParent'],
      [{status: 'OTHER'}, 'missingParent'], [{status_first: undefined}, 'missingParent'],
      [{native_setting: {aweme_id: 'not_authorized'}}, 'missingParent'], [{native_setting: {}}, 'missingParent'],
      [{native_setting: {aweme_id: awemeId}}, 'missingParent'],
      [{native_setting: {aweme_id: other, aweme_setting_type: 'MULTIPLE'}}, 'multipleOwners'],
      [{aweme_id: awemeId}, 'invalidOwner'], [{project_id: unit.project_id}, 'parentConflict'],
      [{project_id: null}, 'missingProjectId'],
    ]) {
      const report = await read({units: [active, {...deleted, ...change}], live: current, spend: 0});
      assert.ok(report.issues.includes('marketingOwner'), JSON.stringify(change));
      assert.equal(report[marketingOwnerCounts][reason], 1);
      const full = detailRows(report, accountId, at);
      const visible = selectedDetail(full, current, identities, at);
      assert.equal(budgetCoverage(full, visible), 'unknown');
      assert.equal(onlyMaterialsMissing(visible, at), false);
      assert.throws(() => switches(visible, {accountId, edition: 'marketing', id: extraUnit, awemeId}), /不完整/u);
    }
    for (const input of [
      {units: [active, deleted], live: new Set([awemeId, other]), spend: 0},
      {units: [{...active, project_id: orphan}, deleted], live: current, spend: 0},
      {units: [active, deleted], live: current, spend: 10_000},
    ]) {
      const report = await read(input);
      assert.ok(report.issues.includes('marketingOwner'));
      assert.equal(report[marketingOwnerCounts].deletedZero, undefined);
    }
  });

  if (company === 'orgalpha') test('企业甲复用同范围有效的删除核验凭据，素材重复出现的全零行不再次触发归属异常', async t => {
    const {read, active} = await samples(t);
    const report = await read({units: [active], live: current, proof: true, spend: 0});
    assert.deepEqual(report.issues, []);
    assert.deepEqual(report[marketingOwnerCounts], {deletedZero: 1, deletedMaterialsZero: 1});
    assert.equal(report.settingsAt, at - 30_000);
    assert.deepEqual(report.marketing.map(row => row.id), [extraUnit]);
  });

  test(company + ' 已删单元日报全零但素材报表正消耗时保留归属阻断', async t => {
    const {read, active, deleted} = await samples(t);
    const report = await read({units: [active, deleted], live: current, spend: 0, materialSpend: 10000});
    assert.deepEqual(report.issues, ['materialsMarketing', 'marketingOwner']);
    assert.equal(report[marketingOwnerCounts].unlinkedMaterials, 1);
    assert.equal(report[marketingOwnerCounts].deletedMaterialsZero, undefined);
    assert.equal(onlyMaterialsMissing(report, at), false);
    assert.ok(report.materials.every(row => row.edition !== 'marketing'));
  });

  test(company + ' 同素材跨单元可独立计量，同单元重复、异父或归属冲突均阻断', () => {
    const metrics = {shows: 100, paid: 1, spendFen: 20, clicks: 4};
    const unit = {id: extraUnit, projectId: orphan, awemeId, parentEnabled: true, enabled: true, ...metrics};
    const material = {id: '9201', edition: 'marketing', adId: unit.id, projectId: orphan, ...metrics};
    const other = {...unit, id: '9202'};
    const input = {partial: false, issues: [], settingsAt: at, materialsAt: at, marketing: [unit, other],
      standard: [], tasks: [], materials: [material, {...material, adId: other.id}]};
    const select = body => selectedDetail(detailRows(body, accountId, at), current, [{awemeId}], at);
    const valid = select(input);
    assert.equal(valid.partial, false);
    assert.equal(valid.materials.length, 2);
    for (const extra of [material, {...material, spendFen: 0}, {...material, projectId: '9299'},
      {...material, awemeId: 'missing'}]) {
      const failed = select({...input, materials: [...input.materials, extra]});
      assert.deepEqual(failed.issues, ['marketingOwner']);
      assert.equal(failed.materials.length, 2);
      assert.equal(onlyMaterialsMissing(failed, at), false);
    }
    const issues = ['materialsMarketing', 'materialsDuplicate', 'marketingOwner'];
    const reported = select({...input, partial: true, issues});
    assert.deepEqual(reported.issues, issues);
    assert.equal(onlyMaterialsMissing(reported, at), false);
    assert.equal(budgetCoverage(input, reported), 'unknown');
  });

  test(company + ' 过滤前发现整户未归属消耗，四场可见行完整也不产生完整核算，旧格式不增新字段', () => {
    const identities = Array.from({length: 4}, (_, i) => ({awemeId: 'test_' + i}));
    const live = new Set(identities.map(row => row.awemeId));
    const marketing = identities.map(({awemeId}, i) => ({id: String(100 + i), projectId: String(110 + i), awemeId,
      enabled: true, parentEnabled: true, spendFen: 10, paid: 1, shows: 10, clicks: 1}));
    const legacy = {partial: false, standard: [], tasks: [], materials: [], marketing};
    const old = selectedDetail(detailRows(legacy, accountId, at), live, identities, at);
    assert.deepEqual(Object.keys(old).sort(), Object.keys(legacy).sort());
    const hidden = {...marketing[0], id: extraUnit, awemeId: 'revoked', projectId: orphan};
    const body = {...legacy, issues: [], materialsAt: at, settingsAt: at, marketing: [...marketing, hidden]};
    const partial = selectedDetail(detailRows(body, accountId, at), live, identities, at);
    assert.deepEqual(partial.issues, ['marketingOwner']);
    assert.equal(partial.partial, true);
    assert.deepEqual(partial.marketing, old.marketing);
    assert.deepEqual(partial[marketingOwnerCounts], {outsideAuthorization: 1});
    using db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    store.directory([{accountId, name: null}], at);
    const [account] = store.accounts();
    updateAccount(store, account, 'awemes', identities, at, day);
    Object.assign(account, {liveAwemes: live, selectedAwemes: live});
    updateAccount(store, account, 'detail', body, at, day);
    assert.equal(account.data.detail.budgetCoverage, 'unknown');
    assert.ok(account.data.detail.editionDailySpend.every(row => row.marketing === null));
    assert.equal(store.window(accountId, 'test_0', day, at, at).closing, undefined);
    const saved = JSON.stringify(store.detail(accountId));
    for (const value of [hidden.awemeId, extraUnit, orphan, 'outsideAuthorization']) assert.ok(!saved.includes(value));
  });

  test(company + ' 标准版归属原因按户去重，日志仅含数量与阻断状态', () => {
    const script = [
      "import {DatabaseSync} from 'node:sqlite';",
      "import {createCenterStore} from './center-store.mjs';",
      "import {updateAccount} from './center.mjs';",
      "const db = new DatabaseSync(':memory:'), store = createCenterStore(db);",
      "const accountId = '9000000000000038311', awemeId = 'private', day = '2026-12-22';",
      "const at = Date.parse(day + 'T10:00:00+08:00');",
      "store.directory([{accountId, name: null}], at);",
      "const [account] = store.accounts();",
      "updateAccount(store, account, 'awemes', [{awemeId}], at, day);",
      "account.selectedAwemes = account.liveAwemes = new Set([awemeId]);",
      "for (const delta of [0, 1000, 599999, 600000]) {",
      "  const marketing = [{id: '9238', projectId: '9240', awemeId: 'revoked', spendFen: 100}];",
      "  updateAccount(store, account, 'detail', {marketing, standard: [], materials: [], tasks: [],",
      "    settingsAt: at + delta, materialsAt: at + delta, issues: [], partial: false}, at + delta, day);",
      "}",
      "db.close();",
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {cwd: base, encoding: 'utf8'});
    const entry = '标准版归属核验 ' + JSON.stringify({blocked: true, live: 1, counts: {outsideAuthorization: 1}});
    assert.deepEqual(output.trim().split('\n'), [entry, entry]);
  });
}
