import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const at = Date.parse('2026-12-20T10:00:00+08:00');
const roomId = '938001', accountIds = ['938003', '938002'], [accountId, other] = accountIds;
const project = {roomId, accountId, edition: 'standard', id: '938004'};
const budget = {...project, budgetFen: 52500};
const bid = {...project, bidFen: 2100};
const rate = {...project, edition: 'task', id: '938005', rate: 25};
const enable = {...project, enabled: true};
const before = {budgetFen: 50000, budgetMode: 'BUDGET_MODE_DAY', bidFen: 2000, enabled: true};
const task = {rate: 20, parentBidFen: 2000, bidFen: 2400, enabled: true};
const confirm = (target, field, from) => ({proposalId: '938006', createdAt: at, approvedAt: at + 1000, expiresAt: at + 120000,
  accountId: target.accountId, edition: target.edition, id: target.id, field, from, to: target[field]});
const approved = confirm(budget, 'budgetFen', before.budgetFen);
const bad = {status: 400}, conflict = {status: 409};

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {normalizeGrowth, normalizeGrowthApproval, bindGrowth, checkGrowth} = await load('growth-authorization');
  const {growthUsage} = await load('growth-risk');
  const {managedRequest} = await load('managed-policy');
  const {checkLeaseRequest} = await load('operations-leases');
  const {operationsStore} = await load('operations-receipts');
  const {digest, policyBody, releaseVersion} = await load('project-policy');
  const {safetyStore} = await load('safety-store');
  const {strategyApproval} = await load('strategy-plan');
  const policy = policyBody({tenant, collectionPaused: false, collectionAccountIds: accountIds, controlAccountIds: accountIds,
    actions: ['enable', 'disable', 'budgetFen', 'bidFen', 'rate'], maxBudgetFen: 100000, maxBidFen: 3000, managedLimits: {
      budgetFen: {maxValueFen: 100000, maxIncreaseFen: 10000, maxIncreaseBps: 500, maxRoomIncreaseFen: 30000, maxAccountIncreaseFen: 20000},
      bidFen: {maxValueFen: 3000, maxIncreaseFen: 150, maxIncreaseBps: 500, maxRoomIncreaseFen: 300, maxAccountIncreaseFen: 200},
    }});
  const {managedLimits} = policy;
  const policyVersion = releaseVersion(policy, {collectionAccountIds: accountIds}, {publishedAt: at});
  const settingsVersion = digest(JSON.stringify(managedLimits));
  const context = {roomId, startedAt: at - 600000, anchorId: '938007', awemeId: 'local_380', accountIds, leaseId: '938008',
    at, policyVersion, settingsVersion, managedLimits};
  const growth = {mode: 'first', maxRoomSpendFen: 120000, maxAccountRiskFen: 50000, maxIncreaseFen: 5000,
    maxRoomIncreaseFen: 20000, maxAccountIncreaseFen: 15000, allowBid: false, allowRate: false, allowEnable: false,
    policyVersion, settingsVersion, expiresAt: at + 7200000};
  const increase = {...context, target: budget, before, usedBudgetIncreases: 0, at: at + 1000};

  test(tenant + ' 放量授权严格校验金额、权限、时限、实验模式和版本', () => {
    const request = {action: 'start', roomId, accountIds, model: 'local', targetCostFen: 2000, targetOrders: 50, growth};
    assert.deepEqual(managedRequest(request).growth, growth);
    assert.throws(() => managedRequest({...request, growth: {...growth, allowEnable: true}}), bad);
    assert.throws(() => managedRequest({action: 'start', roomId, accountId, model: 'local', targetCostFen: 2000, targetOrders: 50,
      maxActions: 1, durationMinutes: 2, targets: [{edition: 'standard', id: project.id, budgetLimit: {from: 50000, to: 52500}}], growth}), bad);
    assert.deepEqual(normalizeGrowth(growth), growth);
    for (const key of Object.keys(growth)) {
      const partial = {...growth};
      delete partial[key];
      assert.throws(() => normalizeGrowth(partial), bad);
    }
    for (const key of ['maxRoomSpendFen', 'maxAccountRiskFen', 'maxIncreaseFen', 'maxRoomIncreaseFen', 'maxAccountIncreaseFen']) {
      for (const value of [0, -1, 1.5, NaN, Infinity, '10000', 2 ** 46 * 100]) {
        assert.throws(() => normalizeGrowth({...growth, [key]: value}), bad);
      }
    }
    for (const change of [{mode: 'auto'}, {extra: 1}, {trial: 'test'}, {trial: 'ab', mode: 'manual'}, {expiresAt: '1'},
      {plannedEndAt: null}, {maxIncreaseFen: 15001}, {maxRoomIncreaseFen: 4999}, {policyVersion: 'old'},
      {settingsVersion: 'A'.repeat(64)}, {allowBid: true}, {allowRate: true}, {allowEnable: true},
      {mode: 'shadow', allowEnable: true}, {mode: 'manual', allowRate: 1}, {mode: 'continuous', allowBid: 'true'}]) {
      assert.throws(() => normalizeGrowth({...growth, ...change}), bad);
    }
    for (const change of [{expiresAt: at}, {expiresAt: at + 7200001}, {plannedEndAt: at}]) {
      assert.throws(() => bindGrowth({...growth, ...change}, context), conflict);
    }
    assert.throws(() => bindGrowth(growth, {...context, managedLimits: {budgetFen: {maxIncreaseFen: 5000}}}), conflict);
  });

  test(tenant + ' 真实预备占用首笔名额，撤销未发预备才能归还，已发后换户换租约仍受限', t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = operationsStore(db);
    const first = bindGrowth(growth, context);
    const leaseId = '938009';
    const plan = {source: 'managed', target: budget, before, leaseId, layers: ['project'], policyVersion,
      identity: {...budget, company: tenant, awemeId: context.awemeId, startedAt: context.startedAt}, growthAuthorization: first};
    const check = (binding, target, ownLease) => {
      const {usedBudgetIncreases} = growthUsage(db, {...context, at: increase.at, leaseId: ownLease, principal: null});
      return checkGrowth(binding, {...increase, target, leaseId: binding.leaseId, usedBudgetIncreases});
    };
    const another = {...budget, accountId: other};
    const restarted = bindGrowth(growth, {...context, leaseId: '938010'});
    store.reserve('938011', 'desk', store.owner, plan, at, at + 90000);
    assert.deepEqual(check(first, budget, leaseId), first);
    assert.equal(growthUsage(db, {...context, at: increase.at, leaseId, principal: null, awemeId: 'other'}).usedBudgetIncreases, 1);
    assert.throws(() => check(restarted, another, null), conflict);
    assert.ok(store.revoke(at, 'desk', '938011'));
    assert.deepEqual(check(restarted, another, null), restarted);
    store.reserve('938012', 'desk', store.owner, {...plan, leaseId: '938013'}, at, at + 90000);
    assert.ok(store.claim('938012', store.owner, at));
    assert.ok(store.send('938012', store.owner, 0, at, at + 9000));
    assert.throws(() => check(first, budget, '938013'), conflict);
    assert.ok(store.settle('938012', 1, 'verified', {observedAt: increase.at, value: {...before, budgetFen: budget.budgetFen}}));
    assert.throws(() => check(restarted, another, null), conflict);
  });

  test(tenant + ' 本场授权经安全事件入库重读后仍锁定开播、主播、全户、租约、版本和原上限', t => {
    const dir = mkdtempSync(join(tmpdir(), 'risk-auth-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const file = join(dir, 'center.sqlite');
    const original = structuredClone(context);
    const binding = bindGrowth(growth, original);
    original.accountIds.pop();
    original.managedLimits.budgetFen.maxIncreaseFen = 1;
    assert.deepEqual(binding.accountIds, accountIds.toSorted());
    assert.deepEqual(binding.managedLimits, managedLimits);
    const db = new DatabaseSync(file);
    try {
      const store = safetyStore({db, now: Date.now});
      store.log(null, 'startRoom', {roomId, accountId}, '确认本场放量范围。', {growth: binding});
    } finally { db.close(); }
    const reopened = new DatabaseSync(file, {readOnly: true});
    let stored;
    try {
      const event = reopened.prepare("SELECT evidence FROM td_safety_event WHERE action='startRoom' AND roomId=?").get(roomId);
      stored = JSON.parse(event.evidence).growth;
    } finally { reopened.close(); }
    assert.deepEqual(checkGrowth(stored, {...context, accountIds: accountIds.toReversed(), at: growth.expiresAt - 1}), binding);
    for (const change of [{roomId: '1'}, {anchorId: '2'}, {awemeId: 'different'}, {startedAt: at - 100},
      {leaseId: '3'}, {accountIds: [accountId]}, {accountIds: [accountId, accountId]}, {accountIds: [other, '4']},
      {at: at - 1}, {at: growth.expiresAt}, {policyVersion: digest('changed')}, {settingsVersion: digest('updated')},
      {managedLimits: undefined}, {managedLimits: {...managedLimits, bidFen: {...managedLimits.bidFen, maxIncreaseFen: 100}}}]) {
      assert.throws(() => checkGrowth(stored, {...context, ...change}), conflict);
    }
    assert.throws(() => checkGrowth({...stored, extra: true}, context), conflict);
    assert.throws(() => checkGrowth({...stored, issuedAt: at + 1}, context), conflict);
  });

  test(tenant + ' 首次仅允许一笔日预算，实验对照、计划结束、跨户和无上限时均不能上调', () => {
    const first = bindGrowth({...growth, plannedEndAt: at + 2000}, context);
    assert.deepEqual(checkGrowth(first, increase), first);
    for (const change of [{usedBudgetIncreases: 1}, {usedBudgetIncreases: undefined}, {at: at + 2000},
      {before: {...before, budgetMode: 'BUDGET_MODE_TOTAL'}}, {target: {...budget, accountId: '9'}},
      {target: {...budget, roomId: '10'}}, {target: {...budget, bidFen: 2100}}, {target: {...budget, edition: 'task'}},
      {target: {...budget, budgetFen: 52501}}, {target: bid}, {target: enable, before: {enabled: false}},
      {target: rate, before: task}, {approval: approved}]) {
      assert.throws(() => checkGrowth(first, {...increase, ...change}), conflict);
    }
    const lower = {...increase, target: {...budget, budgetFen: 49000}, at: at + 2000};
    assert.deepEqual(checkGrowth(first, lower), first);
    const none = bindGrowth(growth, {...context, managedLimits: undefined});
    assert.throws(() => checkGrowth(none, {...increase, managedLimits: undefined}), conflict);
    assert.deepEqual(checkGrowth(none, {...lower, managedLimits: undefined}), none);
    for (const option of [{mode: 'shadow'}, {trial: 'aa'}]) {
      const bound = bindGrowth({...growth, ...option}, context);
      assert.throws(() => checkGrowth(bound, increase), conflict);
      assert.deepEqual(checkGrowth(bound, {...lower, target: {...project, enabled: false}}), bound);
    }
    const limited = bindGrowth({...growth, trial: 'ab', maxIncreaseFen: 2499}, context);
    assert.throws(() => checkGrowth(limited, increase), conflict);
    assert.deepEqual(checkGrowth(limited, {...increase, target: {...budget, budgetFen: 52499}}), limited);
  });

  test(tenant + ' 人工确认限时两分钟，逐项核对原值、目标、对象及授权时间', () => {
    const manual = bindGrowth({...growth, mode: 'manual', expiresAt: at + 120000}, context);
    const approval = strategyApproval({proposalId: approved.proposalId, createdAt: at, expiresAt: approved.expiresAt,
      candidate: {accountId, edition: 'standard', objectId: project.id, action: 'budget', from: before.budgetFen, to: budget.budgetFen}},
      approved.approvedAt);
    assert.deepEqual(approval, approved);
    const claim = {action: 'claimManaged', roomId, accountId, roomLeaseId: context.leaseId, leaseId: '938014',
      maxActions: 1, durationMinutes: 2, growthApproval: approval,
      targets: [{edition: 'standard', id: project.id, budgetLimit: {from: before.budgetFen, to: budget.budgetFen}}]};
    checkLeaseRequest(claim);
    assert.throws(() => checkLeaseRequest({...claim, growthApproval: {...approval, unknown: true}}), bad);
    assert.throws(() => checkLeaseRequest({...claim, targets: [{edition: 'standard', id: project.id, enable: true, pause: false}]}), bad);
    const accepted = {...increase, approval};
    assert.deepEqual(checkGrowth(manual, accepted), manual);
    assert.throws(() => checkGrowth(manual, increase), conflict);
    assert.throws(() => checkGrowth(manual, {...accepted, at: approved.approvedAt - 1}), conflict);
    assert.throws(() => checkGrowth(manual, {...accepted, at: approved.expiresAt}), conflict);
    for (const patch of [{proposalId: '0'}, {proposalId: 1}, {to: '52500'}, {field: 'unknown'}, {extra: true},
      {approvedAt: at - 1}, {approvedAt: approved.expiresAt}, {expiresAt: approved.expiresAt + 1},
      {from: approved.to}, {field: 'enabled', from: false, to: 1}, {field: 'rate', from: 5, to: 10},
      {field: 'rate', edition: 'task', from: 20, to: 26}]) {
      assert.throws(() => normalizeGrowthApproval({...approved, ...patch}), bad);
    }
    for (const patch of [{accountId: other}, {id: '7'}, {edition: 'marketing'}, {field: 'bidFen'},
      {from: 49999}, {to: 52501}, {createdAt: at - 1, expiresAt: at + 100000},
      {createdAt: at + 1, expiresAt: at + 120001}, {expiresAt: at + 1000, approvedAt: at + 500}]) {
      assert.throws(() => checkGrowth(manual, {...increase, approval: {...approved, ...patch}}), conflict);
    }
    assert.throws(() => bindGrowth({...growth, mode: 'manual', allowEnable: true}, context), bad);
    const opening = {...increase, target: enable, before: {enabled: false}, approval: confirm(enable, 'enabled', false)};
    assert.throws(() => normalizeGrowthApproval(opening.approval), bad);
    assert.throws(() => checkGrowth(manual, opening), conflict);
    assert.throws(() => checkGrowth(manual, {...opening, before: {enabled: true}}), conflict);
  });

  test(tenant + ' 连续放量禁止启用，出价、溢价须分别授权，人工确认同样受项目限额约束', () => {
    const base = {...growth, mode: 'continuous'};
    const budgetOnly = bindGrowth(base, context);
    assert.deepEqual(checkGrowth(budgetOnly, {...increase, usedBudgetIncreases: 2}), budgetOnly);
    assert.throws(() => checkGrowth(budgetOnly, {...increase, approval: approved}), conflict);
    const price = {...increase, target: bid};
    const premium = {...increase, target: rate, before: task};
    const opening = {...increase, target: enable, before: {enabled: false}};
    assert.throws(() => bindGrowth({...base, allowEnable: true}, context), bad);
    for (const [request, permission] of [[price, 'allowBid'], [premium, 'allowRate']]) {
      const binding = bindGrowth({...base, [permission]: true}, context);
      assert.deepEqual(checkGrowth(binding, request), binding);
      for (const otherRequest of [price, premium, opening].filter(item => item !== request)) {
        assert.throws(() => checkGrowth(binding, otherRequest), conflict);
      }
    }
    const pricing = bindGrowth({...base, allowBid: true, allowRate: true}, context);
    for (const [change, field] of [[price, 'bidFen'], [premium, 'rate']]) {
      const approval = confirm(change.target, field, change.before[field]);
      assert.deepEqual(checkGrowth(pricing, {...change, approval}), pricing);
      assert.throws(() => checkGrowth(pricing, {...change, approval, at: approval.expiresAt}), conflict);
      assert.throws(() => checkGrowth(pricing, {...change, approval: {...approval, id: '8'}}), conflict);
    }
    assert.throws(() => checkGrowth(pricing, {...premium, before: {...task, parentBidFen: 2001}}), conflict);
    assert.throws(() => checkGrowth(pricing, {...price, target: {...bid, bidFen: 2101}}), conflict);
  });
}
