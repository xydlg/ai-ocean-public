import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {after, before, describe, test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const at = Date.parse('2026-12-23T11:00:00+08:00');
const expiresAt = at + 3_600_000;
const shared = '388101', peer = '388102', roomId = '388103';
const accountIds = [shared, peer];
const versions = {policyVersion: 'a'.repeat(64), settingsVersion: 'b'.repeat(64)};
const increases = {maxIncreaseFen: 20, maxRoomIncreaseFen: 30, maxAccountIncreaseFen: 20};
const managedLimits = {budgetFen: {...increases, maxValueFen: 30_000, maxIncreaseBps: 1000},
  bidFen: {...increases, maxValueFen: 2000, maxIncreaseBps: 200}};
const growth = {...versions, ...increases, autonomous: true, mode: 'continuous', expiresAt, plannedEndAt: expiresAt,
  maxRoomSpendFen: 20_020, maxAccountRiskFen: 20_020, allowBid: true, allowRate: false, allowEnable: false};
const request = {action: 'start', roomId, accountIds, model: 'local', targetCostFen: 2000, targetOrders: 50, growth};

function liveRoom(company, id, anchorId, ids) {
  const spendByAccount = ids.map(accountId => ({accountId, fen: 3000, at}));
  const sessionSpendFen = ids.length * 3000;
  const room = {roomId: id, anchorId, awemeId: 'live_' + id, status: 'LIVING', accountIds: ids,
    startedAt: at - 600_000, observedAt: at, endedAt: null, partial: false, spendByAccount, sessionSpendFen};
  if (company === 'orgbravo') {
    const orderCount = ids.length * 3;
    return {...room, orderCount, ordersAt: at, spendCoverage: 'confirmed',
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts',
      costBasis: {firstAt: at, through: at, orderCount, spendFen: sessionSpendFen, unmatchedSpendFen: 0}};
  }
  room.adEligible = true;
  const adSamples = spendByAccount.map(row => ({...row, paid: 3}));
  room.orderAnalysis = resolveOrderAnalysis({...room, adSamples}, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
  return room;
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {readSources, desktopFiles, writeRelease} = await import('../' + company + '/scripts/' + company + '-release-files.mjs');
  const {detailRows, budgetCoverage, selectedDetail} = await load('center-reports');
  const {operationsStore} = await load('operations-receipts');
  const {growthUsage, growthRisk} = await load('growth-risk');
  const {bindGrowth} = await load('growth-authorization');
  const {checkedOperation} = await load('operations-evidence');
  const room = liveRoom(company, roomId, '388104', accountIds);
  const second = liveRoom(company, '388105', '388106', [shared]);
  const context = {...room, at, leaseId: '388107', ...versions, managedLimits};

  function snapshot(settings) {
    const accounts = accountIds.map((accountId, i) => {
      const rooms = accountId === shared ? [room, second] : [room];
      const standard = rooms.map(({awemeId}, index) => {
        const id = String(388110 + 2 * i + index);
        return {id, projectId: id, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 10_000,
          bidField: 'cpa_bid', bidFen: 1000, spendFen: 3000, paid: 3, shows: 100, clicks: 10};
      });
      const detail = detailRows({standard, marketing: [], tasks: [], materials: [], partial: false, issues: [],
        settingsAt: settings[i], materialsAt: at}, accountId, at);
      return {accountId, awemes: rooms.map(({awemeId}) => ({awemeId})), detail, detailAt: detail.settingsAt,
        metricsAt: at, materialsAt: at, costAt: at, costFen: 3000 * rooms.length, stale: false, detailOmitted: false,
        detailPartial: detail.partial, budgetCoverage: budgetCoverage(detail, detail)};
    });
    return {company, version: '2.0', asOf: at, accounts, rooms: [room, second], controlAccountIds: accountIds,
      health: {directoryAt: at, directoryReady: true, ordersEnabled: company === 'orgbravo'}};
  }

  describe(company + ' 3.88 分发客户端与中心核对共享户自主托管', () => {
    let directory;
    const client = name => import(pathToFileURL(join(directory, 'Desktop', 'src', company, name + '.mjs')));
    before(async () => {
      directory = await mkdtemp(join(await realpath(tmpdir()), 'v388-10-'));
      await writeRelease(join(directory, 'Desktop'), await desktopFiles(await readSources([])));
    });
    after(async () => {
      if (directory) await rm(directory, {recursive: true, force: true});
    });

    test('客户端构建号、协议、租约、项目与设置版本均须匹配', async () => {
      const {clientBuild, clientVersion, clientProtocol} = await client('client-config');
      const center = await load('center-version');
      assert.deepEqual([clientBuild, clientVersion, clientProtocol], ['3.88.6', '3.88', '2.0']);
      assert.deepEqual([center.releaseBuild, center.releaseVersion, center.releaseProtocol], [clientBuild, clientVersion, clientProtocol]);
      const {managedRequest} = await client('managed-policy');
      const {checkGrowth} = await client('growth-authorization');
      const bound = bindGrowth(managedRequest(request).growth, context);
      assert.deepEqual(checkGrowth(bound, {...context, at: expiresAt - 1}), bound);
      for (const changed of [{leaseId: '388108'}, {accountIds: [shared]}, {at: expiresAt},
        {settingsVersion: 'c'.repeat(64)}, {policyVersion: 'd'.repeat(64)}]) {
        assert.throws(() => checkGrowth(bound, {...context, ...changed}), {status: 409});
      }
    });

    for (const [field, label, original] of [['budgetFen', '预算', 10_000], ['bidFen', '出价', 1000]]) {
      test(label + '设置剩一毫秒有效，更新指标和素材不能延长时效，另一场预占须计入本户', async t => {
        const db = new DatabaseSync(join(directory, field + '.sqlite'));
        t.after(() => db.close());
        const store = operationsStore(db);
        const desktop = await client('operations-evidence');
        const risk = await client('growth-risk');
        const {checkGrowth} = await client('growth-authorization');
        const bound = bindGrowth(growth, context);
        const target = {accountId: shared, roomId, edition: 'standard', id: '388110', [field]: original + 20};
        const view = snapshot([at - 119_999, at]);
        const checked = checkedOperation(view, target, 'managed', at);
        assert.deepEqual(desktop.checkedOperation(view, target, 'managed', at), checked);
        assert.equal(checked.evidenceUntil, at + 1);
        const {before} = checked.plan;
        assert.equal(before[field], original);
        assert.deepEqual(checkGrowth(bound, {...context, target, before}), bound);
        assert.throws(() => checkGrowth(bound, {...context, target: {...target, [field]: original + 21}, before}), {status: 409});
        const assess = (state, now) => {
          const {receipts} = growthUsage(db, {...room, at: now, principal: null, leaseId: null});
          const input = {view: state, room, receipts, growth: bound, target, before, at: now};
          const result = growthRisk(input);
          assert.deepEqual(risk.growthRisk(input), result);
          return result;
        };
        const allowed = assess(view, at);
        assert.deepEqual([allowed.allowed, allowed.remainingFen, allowed.accountRiskFen, allowed.roomRiskFen], [true, 20, 20_000, 20_000]);
        for (const check of [desktop.checkedOperation, checkedOperation]) {
          assert.throws(() => check(view, target, 'managed', at + 1), {status: 400});
          assert.throws(() => check(view, {...target, id: '388111'}, 'managed', at), {status: 400});
        }
        assert.equal(assess(view, at + 1).allowed, false);
        for (const times of [[at - 120_000, at], [at, at - 120_000], [at, at + 1], [null, at], [at, null]]) {
          assert.equal(assess(snapshot(times), at).allowed, false);
        }
        const fresh = snapshot([at, at]);
        assert.equal(assess(fresh, at).allowed, true);
        const [account, related] = fresh.accounts;
        const detail = selectedDetail(account.detail, new Set([room.awemeId]), account.awemes, at);
        const coverage = budgetCoverage(account.detail, detail);
        assert.equal(coverage, 'incomplete');
        assert.equal(assess({...fresh, accounts: [{...account, detail, budgetCoverage: coverage}, related]}, at).allowed, false);
        const other = {...target, roomId: second.roomId, id: '388111', [field]: original + 1};
        const {plan} = checkedOperation(fresh, other, 'managed', at);
        const requestId = '388120';
        const secondContext = {...second, at, leaseId: requestId, ...versions, managedLimits};
        const growthAuthorization = bindGrowth(growth, secondContext);
        assert.deepEqual(checkGrowth(growthAuthorization, {...secondContext, target: other, before: plan.before}), growthAuthorization);
        store.reserve(requestId, 'local', store.owner, {...plan, leaseId: requestId, growthAuthorization}, at, at + 60_000);
        const held = growthUsage(db, {...room, at, principal: null, leaseId: null}).receipts;
        assert.equal(held.accounts[shared][field], 1);
        assert.equal(held.room[field], 0);
        assert.equal(assess(fresh, at).allowed, false);
        assert.ok(store.revoke(at, 'local', requestId));
        assert.equal(assess(fresh, at).allowed, true);
        assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n, 0);
      });
    }
  });
}
