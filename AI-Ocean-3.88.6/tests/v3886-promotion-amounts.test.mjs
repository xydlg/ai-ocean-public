import assert from 'node:assert/strict';
import {cp, mkdtemp, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {after, test} from 'node:test';
import {loadRuntime} from '../../oceanengine-core-3.88.6/api/orgbravo-runtime.mjs';
import {managedAllowed as gatewayAllowed} from '../../oceanengine-core-3.88.6/api/managed-limits.mjs';

const core = new URL('../../oceanengine-core-3.88.6/', import.meta.url);
const root = await mkdtemp(join(tmpdir(), 'promotion-amounts-'));
after(() => rm(root, {recursive: true, force: true}));
await symlink(core, join(root, 'core'), 'dir');
await cp(new URL('gateway/', core), join(root, 'gateway'), {recursive: true});
const accountId = '388610', projectId = '388611', id = '388612', awemeId = 'live_388613';
const edition = 'marketing', identity = {accountId, projectId, id, awemeId, edition};
const activation = {...identity, enabled: true, confirmAmounts: true};
const day = 'BUDGET_MODE_DAY', ocpm = 'PRICING_OCPM', cpc = 'PRICING_CPC';
const cap = {maxValueFen: 100_000, maxIncreaseFen: 5000, maxIncreaseBps: 500,
  maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 10_000};
const policy = {actions: ['enable', 'disable', 'budgetFen', 'bidFen'], maxBudgetFen: cap.maxValueFen,
  maxBidFen: cap.maxValueFen, managedLimits: {budgetFen: cap, bidFen: cap}};

function inventory(db, paths) {
  db.exec('CREATE TABLE inventory(path TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body))) STRICT');
  const save = db.prepare('INSERT OR REPLACE INTO inventory VALUES (?,?)');
  const items = db.prepare("SELECT body FROM inventory WHERE path=? AND json_extract(body,'$.advertiser_id')=?");
  const ad = {advertiser_id: accountId, project_id: projectId, aweme_id: awemeId};
  const calls = [];
  function page(parse) {
    return (path, params) => {
      const {advertiser_id, page, page_size} = params;
      assert.equal(advertiser_id, accountId);
      if (path !== paths.report) assert.deepEqual(params, {advertiser_id, page: 1,
        page_size: path === paths.marketing ? 20 : 100});
      calls.push(params.data_topic ?? path);
      const rows = items.all(path, advertiser_id).map(({body}) => parse(Buffer.from(body), path));
      return {[path === paths.report ? 'rows' : 'list']: rows,
        page_info: {page, page_size, total_number: rows.length, total_page: Math.ceil(rows.length / page_size)}};
    };
  }
  function store(unit, parent) {
    save.run(paths.marketing, JSON.stringify({...ad, promotion_id: id, opt_status: 'DISABLE', ...unit}));
    save.run(paths.parents, JSON.stringify({...ad, opt_status: 'ENABLE', delivery_type: 'NORMAL', ...parent}));
  }
  return {store, page, take: () => calls.splice(0).sort()};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {oceanPaths: paths} = await load('ocean-data');
  const {readDetail} = await load('ocean-detail');
  const {parseOceanJson} = await load('ocean-transport');
  const {detailRows} = await load('center-reports');
  const {amountChanges, matches, readEvidence} = await load('operations-evidence');
  const {managedAllowed} = await load('managed-limits');
  const gateway = tenant === 'orgbravo' ? await loadRuntime() : Object.assign({}, ...await Promise.all(
    ['ocean-detail', 'ocean-transport', 'operations-evidence'].map(name => import(join(root, 'gateway/src/orgalpha', name + '.mjs')))));

  function setup(db) {
    const source = inventory(db, paths);
    return async (unit, parent, allowed) => {
      source.store(unit, parent);
      const detail = detailRows(await readDetail(source.page(parseOceanJson), accountId, '2026-12-15'), accountId);
      assert.equal(detail.partial, false);
      assert.deepEqual(source.take(), [paths.standard, paths.marketing, paths.parents, 'STD_BASIC_DATA',
        'STD_BASIC_DATA', 'BASIC_DATA', 'STD_MATERIAL_DATA', 'MATERIAL_DATA'].sort());
      const controller = new AbortController();
      const control = await gateway.readControlDetail(source.page(gateway.parseOceanJson), identity,
        controller.abort.bind(controller));
      assert.deepEqual(source.take(), [paths.marketing, paths.parents].sort());
      function check(target, expected) {
        const before = readEvidence(detail, target);
        assert.deepEqual(gateway.readEvidence(control, target), before);
        for (const approve of [managedAllowed, gatewayAllowed]) assert.equal(approve(policy, target, before), expected);
        return before;
      }
      function blocked(target, message) {
        assert.throws(() => readEvidence(detail, target), message);
        assert.throws(() => gateway.readEvidence(control, target), message);
      }
      const before = check(activation, allowed);
      const pause = check({...identity, enabled: false}, true);
      return {row: detail.marketing[0], before, pause, check, blocked};
    };
  }

  test(tenant + ' 复核 2026-12-15 企业乙标准版脱敏实户预算回读，单元原值独立于项目', async () => {
    using db = new DatabaseSync(':memory:');
    const inspect = setup(db);
    const parent = {pricing: ocpm, delivery_mode: 'MANUAL',
      delivery_setting: {bid_type: 'NO_BID', budget: '500.0', budget_mode: day}};
    for (const [budget, expected] of [['200.0', 20_000], ['100.0', 10_000], ['200.0', 20_000]]) {
      const {row, before} = await inspect({budget, budget_mode: day}, parent, false);
      assert.deepEqual([row.budgetFen, row.budgetMode, row.bidFen, row.bidField], [expected, day, null, null]);
      assert.deepEqual([before.activation.parentBudgetMode, before.activation.parentBudgetFen,
        before.activation.parentBidFen, before.activation.parentBidField], [day, 50_000, null, null]);
    }
  });

  test(tenant + ' 单元缺项、不限预算及实测零值分列，不从项目补价或补预算', async () => {
    using db = new DatabaseSync(':memory:');
    const inspect = setup(db);
    const parent = {pricing: ocpm, delivery_setting: {budget: '30000.0', budget_mode: day, cpa_bid: '410.0'}};
    for (const [unit, mode, fen] of [[{}, null, null], [{budget_mode: day}, day, null],
      [{budget: 0, budget_mode: day}, day, 0], [{budget_mode: 'BUDGET_MODE_INFINITE', budget: 0}, 'BUDGET_MODE_INFINITE', null]]) {
      const {row, before, blocked} = await inspect(unit, parent, false);
      assert.deepEqual([row.budgetMode, row.budgetFen, row.bidFen, row.bidField], [mode, fen, null, null]);
      assert.deepEqual([before.activation.parentBudgetFen, before.activation.parentBidFen], [3_000_000, 41_000]);
      blocked({...identity, budgetFen: 40_000}, /原值未知/u);
      blocked({...identity, bidFen: 1900}, /原值未知/u);
    }
  });

  test(tenant + ' 单元直接出价与父项目计费一致或未声明时可核实，声明冲突时仅保留原始金额', async () => {
    using db = new DatabaseSync(':memory:');
    const inspect = setup(db);
    const budget = {budget: 500, budget_mode: day};
    for (const [field, pricing] of [['cpa_bid', ocpm], ['cpa_bid', 'PRICING_OCPC'], ['bid', cpc], ['bid', 'PRICING_CPM']]) {
      for (const parent of [{}, {pricing}, {delivery_setting: {pricing}}]) {
        const {row} = await inspect({...budget, delivery_setting: {[field]: '20.01'}}, parent, true);
        assert.deepEqual([row.bidFen, row.bidField], [2001, field]);
      }
    }
    for (const [unit, parent] of [[{bid: 20}, {pricing: ocpm}], [{cpa_bid: 20}, {delivery_setting: {pricing: cpc}}],
      [{cpa_bid: 20, pricing: 'PRICING_OCPC'}, {pricing: ocpm}], [{cpa_bid: 20}, {pricing: 'PRICING_UNKNOWN'}],
      [{cpa_bid: 20}, {pricing: ocpm, delivery_setting: {pricing: 'PRICING_OCPC'}}],
      [{cpa_bid: 20, pricing: ocpm, delivery_setting: {pricing: cpc}}, {}],
      [{cpa_bid: 20}, {pricing: ocpm, delivery_setting: {bid_type: 'NO_BID'}}],
      [{cpa_bid: 20}, {roi_goal: 2}], [{cpa_bid: 20, bid_type: 'NO_BID'}, {}],
      [{cpa_bid: 20, delivery_setting: {roi_goal: 2}}, {}]]) {
      const {row, check, blocked} = await inspect({...budget, opt_status: 'ENABLE', ...unit}, parent, false);
      assert.deepEqual([row.bidFen, row.bidField, row.budgetFen], [2000, null, 50_000]);
      check({...identity, budgetFen: 40_000}, true);
      blocked({...identity, bidFen: 1900}, /出价字段/u);
    }
  });

  test(tenant + ' 单元启用前及连带开启父项目前均复核父级金额，暂停不受金额变化影响', async () => {
    using db = new DatabaseSync(':memory:');
    const inspect = setup(db);
    const unit = {budget: '500', budget_mode: day, cpa_bid: '20.01'};
    const parent = {opt_status: 'DISABLE', pricing: ocpm, budget_mode: day, budget: '880.50', cpa_bid: '28.10'};
    const {before, pause} = await inspect(unit, parent, true);
    const plan = {target: activation, before, layers: ['promotion', 'project']};
    const value = before.activation;
    assert.deepEqual([value.budgetFen, value.bidFen, value.parentBudgetMode, value.parentBudgetFen,
      value.parentBidField, value.parentBidFen], [50_000, 2001, day, 88_050, 'cpa_bid', 2810]);
    for (const step of [0, 1]) {
      const current = step ? {...unit, opt_status: 'ENABLE'} : unit;
      const same = await inspect(current, parent, true);
      for (const verify of [matches, gateway.matches]) assert.ok(verify(plan, step, same.before));
      for (const [change, allowed, message] of [[{budget: '880.49'}, true, /父项目预算 880\.50 元 → 880\.49 元/u],
        [{budget_mode: 'BUDGET_MODE_INFINITE'}, false, /父项目预算模式 日预算 → 不限预算/u],
        [{budget: '1000.01'}, false, /父项目预算 880\.50 元 → 1000\.01 元/u],
        [{cpa_bid: '28.11'}, true, /项目基价 28\.10 元 → 28\.11 元/u],
        [{cpa_bid: '1000.01'}, false, /项目基价 28\.10 元 → 1000\.01 元/u]]) {
        const now = await inspect(current, {...parent, ...change}, allowed);
        for (const verify of [matches, gateway.matches]) assert.equal(verify(plan, step, now.before), false);
        assert.match(amountChanges(before, now.before), message);
        assert.deepEqual(now.pause, {...pause, enabled: Boolean(step)});
        assert.equal(now.check({...identity, budgetFen: 40_000}, true).budgetFen, 50_000);
        assert.equal(now.check({...identity, bidFen: 1900}, true).bidFen, 2001);
      }
    }
  });

  test(tenant + ' 父项目金额异常时不能确认开启或直接调价，仍保留单元独立预算和暂停证据', async () => {
    using db = new DatabaseSync(':memory:');
    const inspect = setup(db);
    const unit = {opt_status: 'ENABLE', budget_mode: day, budget: 500, cpa_bid: 20};
    for (const parent of [{budget: '500.001'}, {budget: 500, delivery_setting: {budget: 600}},
      {cpa_bid: 20, delivery_setting: {cpa_bid: 30}}, {delivery_setting: []}]) {
      const {before, pause, check, blocked} = await inspect(unit, parent, false);
      assert.deepEqual([before.activation.budgetFen, before.activation.bidFen, before.activation.bidField],
        [50_000, 2000, null]);
      assert.deepEqual(pause, {projectId, enabled: true, parentEnabled: true, related: []});
      check({...identity, budgetFen: 40_000}, true);
      blocked({...identity, bidFen: 1900}, /出价字段/u);
    }
  });

  test(tenant + ' 连带启用时不能将父项目两种同时为正的出价当成未声明', async () => {
    using db = new DatabaseSync(':memory:');
    const inspect = setup(db);
    const unit = {budget_mode: day, budget: 500, cpa_bid: 20};
    const parent = {opt_status: 'DISABLE', budget_mode: day, budget: 880, pricing: ocpm};
    for (const prices of [{bid: 30, cpa_bid: 1200}, {cpa_bid: 20, delivery_setting: {bid: 30}}]) {
      const {before, pause} = await inspect(unit, {...parent, ...prices}, false);
      assert.equal(before.activation.parentBudgetFen, 88_000);
      assert.equal(before.activation.bidFen, 2000);
      assert.equal(before.activation.bidField, null);
      assert.equal(pause.parentEnabled, false);
    }
  });
}
