import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {fundCandidate} from '../tools/fund-policy.mjs';
import {managedSettingsFixture} from './managed-settings-fixture.mjs';
import {verifiedProjectPolicy} from '../../oceanengine-core-3.88.6/api/control-project.mjs';
import * as gateway from '../../oceanengine-core-3.88.6/api/managed-limits.mjs';

const ids = ['42101', '42102', '42103'];
const [first, second, unlisted] = ids;
const policyVersion = 'a'.repeat(64);
const base = {policyVersion, collectionPaused: false, collectionAccountIds: ids, controlAccountIds: ids,
  actions: ['disable', 'enable', 'bidFen', 'budgetFen', 'rate'], maxBidFen: 70000, maxBudgetFen: 60000000};
const manual = [{accountId: first, budget: true, bid: true}];
const managed = [{accountId: first, budget: false, bid: true}, {accountId: second, budget: true, bid: false}];
const view = {asOf: Date.now(), controlAccountIds: ids,
  rooms: [{roomId: '47210', startedAt: Date.now() - 5000, awemeId: 'example', accountIds: ids, status: 'LIVING',
    endedAt: null, dataIssue: 'coverage'}]};
const [room] = view.rooms;
for (const tenant of ['orgbravo', 'orgalpha']) {
  const open = await managedSettingsFixture(tenant);
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {controlStore} = await load('control-store');
  const {managedAmounts} = await load('managed-amounts');
  const {managedPolicyFor, isAmountFen} = await load('operations-evidence');
  const {managedAllowed, managedCeiling, increaseUsage, approvedLimits} = await load('managed-limits');
  const {validLimitReply} = await load('client-workspace');
  const input = {policy: {tenant, ...base}, manual, managed};

  test(tenant + ' 试运行候选按来源和分户选择生成，非法、越权、重复与覆盖现有规则均拒绝', () => {
    assert.deepEqual(fundCandidate({...input, manual: [], managed: []}).policy.manualLimits, {});
    assert.ok(!Object.hasOwn(fundCandidate({...input, managed: []}).policy, 'managedLimits'));
    const {policy, previousPolicyVersion} = fundCandidate(input);
    assert.equal(previousPolicyVersion, policyVersion);
    assert.equal(policy.fundAccountMode, 'listed');
    assert.equal(policy.managedLimits.bidFen.maxIncreaseFen, 500);
    assert.equal(policy.manualLimits.bidFen.maxIncreaseFen, 1000);
    assert.ok(!Object.hasOwn(policy, 'policyVersion'));
    assert.ok(!Object.hasOwn(input.policy, 'manualLimits'));
    for (const patch of [{policy: {...policy, policyVersion}}, {policy: {...input.policy, maxBidFen: 39999}},
      {policy: {...input.policy, maxBudgetFen: 149999}}, {managed: [...managed, managed[0]]},
      {manual: [{...manual[0], accountId: '777'}]}, {manual: [{...manual[0], bid: 1}]},
      {managed: [{...managed[0], budget: true, enable: true}]}, {managed: [{...managed[0], bid: false}]}]) {
      assert.throws(() => fundCandidate({...input, ...patch}));
    }
  });

  test(tenant + ' 人工核准大预算只对指定户生效，不继承给同企业其他户或 AI', t => {
    const approvedBudgetFen = tenant === 'orgbravo' ? 60_000_000 : 5_000_000;
    const large = {...manual[0], approvedBudgetFen};
    const other = {...manual[0], accountId: second};
    const request = {...input, manual: [large, other]};
    const {policy} = fundCandidate(request);
    assert.deepEqual(fundCandidate({...request, manual: [other, large]}).policy, policy);
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    controlStore(db);
    const {project} = open(t, {db, now: Date.now, accountIds: ids}, policy);
    const external = verifiedProjectPolicy(tenant, isAmountFen, {...policy, policyVersion: project.policyVersion});
    const projection = managedAmounts(db, project, null).project(view, 'device');
    const state = {...view, health: {managedPolicy: projection}};
    assert.equal(policy.manualLimits.budgetFen.maxValueFen, approvedBudgetFen);
    assert.equal(policy.managedLimits.budgetFen.maxValueFen, 150000);
    for (const accountId of ids) {
      for (const source of ['manual', 'managed']) {
        const local = managedPolicyFor(state, room, accountId, source);
        const remote = gateway.approvedLimits(external, {source}, accountId);
        assert.deepEqual(local.managedLimits, remote.managedLimits);
        const allow = source === 'manual' && accountId === first;
        const activation = {budgetMode: 'BUDGET_MODE_DAY', budgetFen: approvedBudgetFen, bidFen: 36000, bidField: 'cpa_bid'};
        const target = {edition: 'standard', accountId, enabled: true};
        for (const [rule, check] of [[local, managedAllowed], [remote, gateway.managedAllowed]]) {
          assert.equal(check(rule, target, {activation}), allow);
          assert.equal(check(rule, target, {activation: {...activation, bidField: null}}), false);
          assert.equal(check(rule, target, {activation: {...activation, budgetFen: approvedBudgetFen + 1}}), false);
          assert.equal(check(rule, {...target, enabled: false}, {activation}), true);
          assert.equal(check(rule, {edition: 'standard', accountId, budgetFen: approvedBudgetFen + 1}, activation), false);
        }
      }
    }
    for (const value of [-1, 0, 1.25, '150000', null, base.maxBudgetFen + 1]) {
      assert.throws(() => fundCandidate({...input, manual: [{...large, approvedBudgetFen: value}]}));
    }
    assert.throws(() => fundCandidate({...input, manual: [{...large, budget: false}]}));
    assert.throws(() => fundCandidate({...input, managed: [large]}));
  });

  test(tenant + ' 连带开启标准版父项目须核实其独立额度，已开启父项目不借用父级金额', () => {
    const {policy} = fundCandidate(input);
    const limits = approvedLimits(policy, {source: 'manual'}, first);
    const unit = {edition: 'marketing', accountId: first, enabled: true};
    const activation = {budgetMode: 'BUDGET_MODE_DAY', budgetFen: 120000, bidFen: 35000, bidField: 'cpa_bid',
      parentBudgetMode: 'BUDGET_MODE_DAY', parentBudgetFen: 150000, parentBidField: 'cpa_bid', parentBidFen: 40000};
    for (const check of [managedAllowed, gateway.managedAllowed]) {
      assert.equal(check(limits, unit, {activation, parentEnabled: false}), true);
      for (const patch of [{parentBudgetFen: 150001}, {parentBudgetMode: 'BUDGET_MODE_INFINITE'},
        {parentBidFen: 40001}, {parentBidField: null}, {parentBudgetFen: null}]) {
        const before = {activation: {...activation, ...patch}, parentEnabled: false};
        assert.equal(check(limits, unit, before), false);
        assert.equal(check(limits, unit, {...before, parentEnabled: true}), true);
        assert.equal(check(limits, {...unit, enabled: false}, before), true);
      }
    }
  });

  test(tenant + ' 项目文件、SQLite设置、工作台和网关按户逐项核验，保存AI限额不改变手动额度', t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    controlStore(db);
    const {policy} = fundCandidate(input);
    const {project, store, read, save} = open(t, {db, now: Date.now, accountIds: ids}, policy);
    const external = verifiedProjectPolicy(tenant, isAmountFen, {...policy, policyVersion: project.policyVersion});
    const initial = read();
    assert.deepEqual(initial.manualLimits, policy.manualLimits);
    assert.equal(initial.fundAccountMode, 'listed');
    assert.ok(!validLimitReply({...initial, fundAccountMode: false}, {action: 'read'}));
    const previous = {budgetFen: {maxValueFen: 150000, maxIncreaseFen: 3000, maxIncreaseBps: 1100,
      maxRoomIncreaseFen: 7000, maxAccountIncreaseFen: 7000}, bidFen: {maxIncreaseFen: 1000, maxIncreaseBps: 500}};
    const saved = save(initial.version, previous);
    assert.equal(saved.effective.budgetFen.maxIncreaseFen, 3000);
    assert.equal(saved.effective.budgetFen.maxIncreaseBps, 1000);
    assert.equal(saved.effective.bidFen.maxIncreaseFen, 500);
    assert.deepEqual(saved.manualLimits, initial.manualLimits);
    assert.throws(() => save(initial.version, {}), {status: 409});
    const projection = managedAmounts(db, {...project, fundingSnapshot: store.fundingSnapshot,
      get managedLimits() { return store.effective(); }, get settingsVersion() { return store.version(); }}, null);
    const forView = () => ({...view, health: {managedPolicy: projection.project(view, 'device')}});
    const before = {budgetFen: 120000, bidFen: 36000};
    function allowed(accountId, source, values, expected) {
      const target = {edition: 'marketing', accountId, ...values};
      const local = managedPolicyFor(forView(), room, accountId, source);
      const evidence = {roomId: room.roomId, source, managedLimits: source === 'manual' ? project.manualLimits : store.effective()};
      const remote = gateway.approvedLimits(external, evidence, accountId);
      assert.deepEqual(remote.managedLimits, local.managedLimits);
      assert.equal(managedAllowed(local, target, before, local.remaining), expected);
      assert.equal(gateway.managedAllowed(remote, target, before, local.remaining), expected);
    }
    allowed(first, 'manual', {bidFen: 37000}, true);
    allowed(first, 'manual', {bidFen: 37001}, false);
    allowed(first, 'managed', {bidFen: 36500}, true);
    allowed(first, 'managed', {bidFen: 36501}, false);
    allowed(second, 'managed', {budgetFen: 130000}, false);
    allowed(first, 'manual', {budgetFen: 130000}, true);
    const reset = save(saved.version, {});
    assert.deepEqual(reset.effective, policy.managedLimits);
    allowed(second, 'managed', {budgetFen: 130000}, true);
    allowed(second, 'manual', {budgetFen: 130000}, false);
    allowed(first, 'managed', {budgetFen: 130000}, false);
    for (const source of ['manual', 'managed']) {
      allowed(unlisted, source, {bidFen: 36001}, false);
      allowed(unlisted, source, {enabled: false}, true);
      allowed(unlisted, source, {bidFen: 35000}, true);
    }
    const current = managedPolicyFor(forView(), room, first, 'managed');
    assert.equal(managedCeiling(current, 'bidFen', 39999, current.remaining), 40000);
    assert.equal(managedCeiling(current, 'bidFen', 40000, current.remaining), 40000);
    assert.equal(managedCeiling(current, 'budgetFen', 30000000, current.remaining), 30000000);
    assert.equal(approvedLimits({...project, get managedLimits() { assert.fail('访问托管额度'); },
      get settingsVersion() { assert.fail('访问托管设置'); }}, {source: 'manual', roomId: room.roomId,
      managedLimits: policy.manualLimits}, first).managedLimits.bidFen.maxIncreaseFen, 1000);
  });

  test(tenant + ' 原设备预占抵扣只限正增量，不得冲掉前场、其他户、跨日或饱和项', () => {
    const {policy} = fundCandidate(input);
    const limits = policy.managedLimits;
    const used = increaseUsage();
    const rows = [['y', first, 100, true], ['x', first, 200, false], ['x', second, 300, true]];
    for (const [roomId, id, delta, today] of rows) used.add(roomId, id, {bidFen: 1000 + delta}, {bidFen: 1000}, today);
    const prior = used.remaining(limits, 'x', first);
    used.add('x', first, {bidFen: 1500}, {bidFen: 1000}, true);
    const reserved = used.remaining(limits, 'x', first);
    assert.equal(prior.bidFen - reserved.bidFen, 500);
    const except = {field: 'bidFen', from: 1000, to: 1500};
    assert.deepEqual(used.remaining(limits, 'x', first, except), prior);
    for (const to of [0, 900, 99999]) assert.deepEqual(used.remaining(limits, 'x', first, {...except, to}), reserved);
    used.add('x', first, {bidFen: Number.MAX_SAFE_INTEGER}, {bidFen: 1}, true);
    assert.equal(used.remaining(limits, 'x', first, except).bidFen, 0);
  });
}
