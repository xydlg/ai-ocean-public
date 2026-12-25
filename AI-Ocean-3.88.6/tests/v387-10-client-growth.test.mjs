import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {after, before, describe, test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const hour = 3_600_000, at = Date.parse('2026-12-23T09:00:00+08:00');
const expiresAt = at + 12 * hour, startedAt = at - hour;
const accountIds = ['387101', '387102'], [shared, other] = accountIds;
const roomId = '387103', secondId = '387104';
const project = {roomId, accountId: shared, edition: 'standard', id: '387105'};
const sibling = {...project, roomId: secondId, id: '387106'};
const versions = {policyVersion: 'a'.repeat(64), settingsVersion: 'b'.repeat(64)};
const increases = {maxIncreaseFen: 20, maxRoomIncreaseFen: 20, maxAccountIncreaseFen: 20};
const policy = {...versions, actions: ['budgetFen', 'bidFen'], maxBudgetFen: 30_000, maxBidFen: 2000,
  managedLimits: {budgetFen: {...increases, maxValueFen: 30_000, maxIncreaseBps: 1000},
    bidFen: {...increases, maxValueFen: 2000, maxIncreaseBps: 200}}};
const terms = {...versions, ...increases, mode: 'continuous', autonomous: true, allowBid: true, allowEnable: false,
  allowRate: false, expiresAt, plannedEndAt: expiresAt, maxRoomSpendFen: 20_020, maxAccountRiskFen: 20_020};
const request = {action: 'start', roomId, accountIds, model: 'offline', targetCostFen: 2000, targetOrders: 50, growth: terms};

function liveRoom(company, id, anchorId, ids) {
  const spendByAccount = ids.map(accountId => ({accountId, at, fen: 3000}));
  const sessionSpendFen = 3000 * ids.length;
  const room = {roomId: id, accountIds: ids, anchorId, awemeId: 'room_' + id, startedAt, status: 'LIVING',
    endedAt: null, observedAt: at, partial: false, sessionSpendFen, spendByAccount};
  if (company === 'orgbravo') {
    return {...room, spendCoverage: 'confirmed', ordersAt: at, orderCount: 3 * ids.length,
      costBasis: {firstAt: at, through: at, spendFen: sessionSpendFen, orderCount: 3 * ids.length, unmatchedSpendFen: 0}};
  }
  room.adEligible = true;
  room.adSamples = spendByAccount.map(row => ({...row, paid: 3}));
  room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
  delete room.adSamples;
  return room;
}

function snapshot(company, detailRows) {
  const room = liveRoom(company, roomId, '387107', accountIds);
  const second = liveRoom(company, secondId, '387108', [shared]);
  const ad = (id, awemeId) => ({id, projectId: id, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
    budgetFen: 10_000, bidFen: 1000, bidField: 'cpa_bid', spendFen: 3000, paid: 3, shows: 100, clicks: 10});
  const accounts = accountIds.map(accountId => {
    const standard = accountId === shared ? [ad(project.id, room.awemeId), ad(sibling.id, second.awemeId)] :
      [ad('387109', room.awemeId)];
    const detail = detailRows({partial: false, standard, marketing: [], tasks: [], materials: []}, accountId, at);
    return {accountId, awemes: standard.map(({awemeId}) => ({awemeId})), costFen: 3000 * standard.length,
      costAt: at, detailAt: at, metricsAt: at, detail, detailOmitted: false, detailPartial: false,
      budgetCoverage: 'confirmed', stale: false};
  });
  return {company, asOf: at, version: '2.0', accounts, rooms: [room, second], controlAccountIds: accountIds,
    health: {directoryAt: at, directoryReady: true, ordersEnabled: company === 'orgbravo'}};
}

const scope = ({roomId, awemeId, anchorId, accountIds, startedAt}) => ({roomId, awemeId, anchorId, accountIds, startedAt,
  at, leaseId: roomId, managedLimits: policy.managedLimits, ...versions});

for (const company of ['orgbravo', 'orgalpha']) {
  const source = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {readSources, desktopFiles, writeRelease} = await import('../' + company + '/scripts/' + company + '-release-files.mjs');
  const {operationsStore} = await source('operations-receipts');
  const {managedAmounts, ManagedLimitError} = await source('managed-amounts');
  const {bindGrowth, checkGrowth} = await source('growth-authorization');
  const {detailRows} = await source('center-reports');
  const {operationPlan} = await source('operations-evidence');
  const {transaction} = await source('../runtime/transaction');

  describe(company + ' 分发客户端与中心互认本场自主授权', () => {
    let root;
    const client = name => import(pathToFileURL(join(root, 'Desktop', 'src', company, name + '.mjs')));
    const context = scope(liveRoom(company, roomId, '387107', accountIds));
    before(async () => {
      root = await mkdtemp(join(await realpath(tmpdir()), 'v387-client-'));
      await writeRelease(join(root, 'Desktop'), await desktopFiles(await readSources([])));
    });
    after(async () => {
      if (root) await rm(root, {recursive: true, force: true});
    });

    test('核对分发版本、授权时限、户组和项目额度', async () => {
      const {clientBuild, clientVersion, clientProtocol} = await client('client-config');
      const center = await source('center-version');
      assert.deepEqual([clientBuild, clientVersion, clientProtocol], ['3.88.6', '3.88', '2.0']);
      assert.deepEqual([center.releaseBuild, center.releaseVersion, center.releaseProtocol], [clientBuild, clientVersion, clientProtocol]);
      const {managedRequest} = await client('managed-policy');
      const desktop = await client('growth-authorization');
      const {growth} = managedRequest(request);
      assert.deepEqual(growth, terms);
      const grant = JSON.parse(JSON.stringify(bindGrowth(growth, context)));
      assert.deepEqual(desktop.checkGrowth(grant, {...context, accountIds: accountIds.toReversed(), at: expiresAt - 1}), grant);
      for (const change of [{roomId: secondId}, {startedAt: startedAt + 1}, {accountIds: [shared]}, {accountIds: [other, '387110']},
        {at: expiresAt}, {leaseId: '387111'}, {settingsVersion: 'c'.repeat(64)}, {policyVersion: 'd'.repeat(64)},
        {managedLimits: {...policy.managedLimits, bidFen: {...policy.managedLimits.bidFen, maxIncreaseFen: 19}}}]) {
        assert.throws(() => desktop.checkGrowth(grant, {...context, ...change}), {status: 409});
      }
      const legacy = {...terms};
      delete legacy.autonomous;
      assert.deepEqual(managedRequest({...request, growth: legacy}).growth, legacy);
      assert.throws(() => bindGrowth(legacy, context), {status: 409});
      assert.throws(() => bindGrowth({...terms, expiresAt: expiresAt + 1, plannedEndAt: expiresAt + 1}, context), {status: 409});
      const midnight = Date.parse('2026-12-24T00:00:00+08:00');
      const late = {...context, at: midnight - hour};
      assert.throws(() => bindGrowth({...terms, expiresAt: midnight + 1, plannedEndAt: midnight + 1}, late), {status: 409});
      for (const change of [{autonomous: false}, {autonomous: 'true'}, {mode: 'manual'}, {mode: 'first'},
        {allowRate: true}, {allowEnable: true}, {plannedEndAt: null}, {plannedEndAt: expiresAt - 1}]) {
        assert.throws(() => managedRequest({...request, growth: {...terms, ...change}}), {status: 400});
      }
      const unplanned = {...terms};
      delete unplanned.plannedEndAt;
      assert.throws(() => managedRequest({...request, growth: unplanned}), {status: 400});
      const shadow = bindGrowth({...growth, mode: 'shadow', allowBid: false}, context);
      const original = {bidFen: 1000, budgetFen: 10_000, enabled: true};
      for (const change of [{budgetFen: 10_020}, {budgetFen: 9999}, {bidFen: 1020}, {enabled: false}]) {
        assert.throws(() => checkGrowth(shadow, {...context, before: original, target: {...project, ...change}}), {status: 409});
      }
      const noBid = bindGrowth({...growth, allowBid: false}, context);
      assert.throws(() => checkGrowth(noBid, {...context, before: original, target: {...project, bidFen: 1020}}), {status: 409});
    });

    for (const [field, base, name] of [['budgetFen', 10_000, '预算'], ['bidFen', 1000, '出价']]) {
      test('共享户另一场预占' + name + '时扣减余额，关联户证据不足时禁止上调', async t => {
        const {managedRequest} = await client('managed-policy');
        const grant = bindGrowth(managedRequest(request).growth, context);
        const {growthRisk} = await client('growth-risk');
        const db = new DatabaseSync(join(root, field + '.sqlite'));
        t.after(() => db.close());
        const store = operationsStore(db);
        const amounts = managedAmounts(db, policy, null);
        const view = snapshot(company, detailRows);
        const [room, second] = view.rooms;
        const receipts = () => amounts.project(view, 'desk').rooms[roomId].growthUsage.receipts;
        const target = {...project, [field]: base + 20};
        const plan = operationPlan(view, target, 'managed', at);
        assert.deepEqual(checkGrowth(grant, {...context, before: plan.before, target}), grant);
        const assess = change => growthRisk({view, room, at, receipts: receipts(), growth: grant, before: plan.before, target, ...change});
        const initial = assess({});
        assert.equal(initial.allowed, true, initial.reason);
        assert.deepEqual([initial.roomRiskFen, initial.accountRiskFen, initial.remainingFen], [20_000, 20_000, 20]);
        assert.equal(assess({target: {...target, [field]: base + 21}}).allowed, false);
        for (const cap of ['maxRoomSpendFen', 'maxAccountRiskFen']) {
          assert.equal(assess({growth: {...grant, [cap]: 20_000}}).allowed, false);
        }
        for (const patch of [{at: at - 120_000}, {at: at + 1}, {roomId: secondId}, {startedAt: startedAt - 1}]) {
          assert.equal(assess({receipts: {...receipts(), ...patch}}).allowed, false);
        }
        const [first, peer] = view.accounts;
        for (const patch of [{detailAt: at - 120_000}, {costAt: at + 1}, {budgetCoverage: 'unknown'}, {stale: true}]) {
          assert.equal(assess({view: {...view, accounts: [first, {...peer, ...patch}]}}).allowed, false);
        }
        const requestId = field === 'budgetFen' ? '387112' : '387113';
        const concurrent = operationPlan(view, {...sibling, [field]: base + 11}, 'managed', at);
        const growthAuthorization = bindGrowth(terms, scope(second));
        transaction(db, () => {
          amounts.check(concurrent.target, concurrent.before, at);
          store.reserve(requestId, 'desk', store.owner, {...concurrent, leaseId: requestId, growthAuthorization}, at, at + 60_000);
        });
        const held = receipts();
        assert.equal(held.room[field], 0);
        assert.equal(held.accounts[shared][field], 11);
        assert.equal(held.accounts[other][field], 0);
        assert.equal(assess({}).allowed, false);
        assert.throws(() => amounts.check(target, plan.before, at), ManagedLimitError);
        assert.ok(store.revoke(at, 'desk', requestId));
        assert.equal(assess({}).allowed, true);
        amounts.check(target, plan.before, at);
      });
    }
  });
}
