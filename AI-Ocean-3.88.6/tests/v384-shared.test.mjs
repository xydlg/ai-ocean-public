import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const day = '2026-12-22', at = Date.parse(day + 'T14:00:00+08:00'), now = () => at;
const shared = '9100000000000064908', extra = '9100000000000064909', separate = '9100000000000064910';
const ids = [shared, extra, separate], device = 'desk';
const hosts = Array.from({length: 5}, (_, index) => ({
  roomId: String(6101 + index), awemeId: 'host_' + index, anchorId: String(7101 + index),
  startedAt: at - (index + 1) * 600_000, endedAt: null, status: 'LIVING',
  reportedSpendFen: 1000 * (index + 1), reportedPaid: index + 1,
}));
const names = Object.fromEntries(hosts.map(({awemeId}, i) => [awemeId, '本地主播' + i]));
const catalog = new Map([[shared, hosts.slice(0, 4)], [extra, [{...hosts[0], reportedSpendFen: 500, reportedPaid: 1}]],
  [separate, [hosts[4]]]]);
const links = hosts.map(({roomId, awemeId}, index) => ({roomId, leaseId: String(8101 + index),
  accountIds: ids.filter(id => catalog.get(id).some(host => host.awemeId === awemeId))}));
const goal = {targetCostFen: 2000, targetOrders: 50};
const start = i => ({action: 'startRoom', ...links[i], ...goal});
const standardId = (accountId, i) => String((ids.indexOf(accountId) + 1) * 10_000 + i);
const target = (i, accountId) => ({roomId: hosts[i].roomId, accountId, edition: 'standard', id: standardId(accountId, i), enabled: false});
const claim = (i, accountId, leaseId) => ({action: 'claimManaged', roomId: hosts[i].roomId, accountId, leaseId,
  roomLeaseId: links[i].leaseId, durationMinutes: 2, maxActions: 1, targets: [
    {edition: 'standard', id: standardId(accountId, i), enable: false, pause: true}]});

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {roomGroups, visibleRooms, orderSamples, saveOrders, hasAwemes} = await load('center-rooms');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {createSelection} = await load('selection');
  const {selectedControls} = await load('selection-control');
  const {createLoopbackWriter} = await load('writer');
  const {roomPlan} = await load('room-plan');
  const {analysisRequest, collectAnalysis} = await load('client-analysis');
  const {operationPlan} = await load('operations-evidence');
  const {selectedDetail, detailRows} = await load('center-reports');
  const {activeRoomLeases} = await load('safety-room');
  const {controlStore} = await load('control-store');
  const {managedAmounts} = await load('managed-amounts');
  const {growthUsage} = await load('growth-risk');
  const {operationExclusion} = await load('operations-leases');
  const protocol = await load('spi-protocol');
  const orders = company === 'orgbravo';
  const coverage = orders && await load('center-coverage');

  function fixture(t) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    store.directory(ids.map(accountId => ({accountId, name: '验收' + accountId})), at);
    for (const account of store.accounts()) {
      const {accountId} = account;
      const rows = catalog.get(accountId);
      const handles = rows.map(({awemeId}) => ({awemeId, name: names[awemeId]}));
      account.selectedAwemes = account.liveAwemes = new Set(handles.map(row => row.awemeId));
      updateAccount(store, account, 'awemes', handles, at, day);
      updateAccount(store, account, 'cost', rows.reduce((sum, row) => sum + row.reportedSpendFen, 0), at, day);
      updateAccount(store, account, 'rooms', rows, at, day, false);
      const standard = rows.map(({awemeId, reportedSpendFen, reportedPaid}) => {
        const id = standardId(accountId, hosts.findIndex(row => row.awemeId === awemeId));
        return {id, projectId: id, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000,
          bidFen: 1000, bidField: 'cpa_bid', spendFen: reportedSpendFen, paid: reportedPaid, shows: 400, clicks: 50};
      });
      updateAccount(store, account, 'detail', {partial: false, settingsAt: at, materialsAt: at, issues: [],
        standard, tasks: [], materials: [], marketing: []}, at, day);
      store.save(account, 0);
    }
    const groups = () => roomGroups(store.accounts(), at, names);
    if (orders) {
      const batch = groups();
      const rows = batch.map(({query}) => ({...query, count: 5, partial: false, basis: {through: at, count: 5}}));
      saveOrders(store, batch, {asOf: at, partial: false, rows}, at, batch.map(group => orderSamples(group, at)));
    }
    const limit = {deviceId: device, principal: device, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
    const permissions = {...scopeOf(limit, initialPolicy(limit, false), new Map()), operatorId: device};
    const scopeFor = key => key === device && permissions;
    function snapshot(key, allowed, scope) {
      const authorized = new Set(allowed.filter(id => scopeFor(key).accountIds.includes(id)));
      const rooms = visibleRooms(store, groups(), authorized, names, at, orders,
        orders ? coverage.createSpendCoverage(store.accounts(), at, hasAwemes) : undefined);
      if (!orders) for (const room of rooms) {
        room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false,
          targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
        delete room.adSamples;
      }
      const accounts = store.accounts().filter(row => authorized.has(row.accountId)).map(({accountId, data, pending}) => {
        const detailOmitted = scope !== undefined && scope !== accountId;
        return {accountId, awemes: data.awemes.rows, costAt: data.cost.at, costFen: data.cost.value, detailOmitted,
          detail: detailOmitted ? null : store.detail(accountId), detailPartial: data.detail.partial,
          detailAt: data.detail.settingsAt, metricsAt: data.detail.at, materialsAt: data.detail.materialsAt,
          detailIssues: data.detail.issues, budgetCoverage: data.detail.budgetCoverage, stale: !!pending || data.detail.partial};
      });
      return {company, version: '2.0', accounts, rooms, asOf: at, controlAccountIds: scopeFor(key).controlAccountIds,
        health: {directoryAt: store.verifiedAt(), directoryReady: true, ordersEnabled: orders, detailTruncated: false}};
    }
    const view = () => snapshot(device, ids);
    const selection = createSelection({db, now});
    const {allowsPair} = selectedControls(selection, {collectionAccountIds: ids, collectionPaused: false});
    const select = (i, accountIds) => selection.dispatch({deviceId: 'admin',
      request: {action: 'save', awemeId: hosts[i].awemeId, version: selection.version(), enabled: true, accountIds},
      authorize: () => store.verifiedAt() === at, summary: view()});
    links.forEach(({accountIds}, i) => select(i, accountIds));
    const write = createLoopbackWriter({appId: protocol[company + 'AppId'], now, port: 1, socketPath: '/dev/null/unused.sock'});
    const dependencies = {db, now, snapshot, readDetail: store.detail, write, allowsPair};
    const safety = createSafety({...dependencies, scopeFor});
    const ops = createOperations({...dependencies, safety, controlIdsFor: key => scopeFor(key).controlAccountIds,
      refresh: (key, allowed, requested) => requested.filter(id => allowed.includes(id) && scopeFor(key).accountIds.includes(id))
        .forEach(id => store.request(id, flags.detail))});
    t.after(async () => {
      await ops.close();
      await safety.close();
      db.close();
    });
    return {db, view, snapshot, select, permissions, funds: body => safety.dispatch(device, body),
      control: body => ops.dispatch(device, body)};
  }

  test(company + ' 一场取得子租约时，其余三场能各自核对只读分析明细，不能借用单户授权', async t => {
    const {db, snapshot, funds, control} = fixture(t);
    await funds(start(0));
    await control(claim(0, shared, '8301'));
    const read = (scope, signal) => {
      signal.throwIfAborted();
      return snapshot(device, ids, scope);
    };
    await Promise.all([1, 2, 3].map(async i => {
      const {roomId, accountIds} = links[i];
      const input = analysisRequest({roomId, accountIds, model: 'offline', goal: '核对本场消耗'});
      const evidence = await collectAnalysis(read, input, t.signal, now);
      assert.deepEqual(evidence.references.map(({accountId, edition, id}) => [accountId, edition, id]),
        [[shared, 'standard', standardId(shared, i)]]);
      const requestId = String(8301 + i);
      await assert.rejects(control({action: 'prepare', source: 'managed', leaseId: '8301', requestId, target: target(i, shared)}),
        {status: 409});
      await assert.rejects(control({action: 'prepare', source: 'manual', requestId, target: target(i, shared)}), {status: 409});
    }));
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
    assert.equal(db.prepare('SELECT leaseId FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().leaseId, '8301');
  });

  test(company + ' 同一抖音号重叠开播或智擎任务与父项目归属冲突时不接受调控', t => {
    const {view} = fixture(t);
    const duplicate = view();
    duplicate.rooms.push({...duplicate.rooms.find(row => row.roomId === links[0].roomId), roomId: '6110'});
    assert.throws(() => operationPlan(duplicate, target(0, shared), 'managed', at), /多个在播/u);
    const state = view();
    const account = state.accounts.find(row => row.accountId === shared);
    const task = {id: '30200', projectId: standardId(shared, 0), awemeId: hosts[1].awemeId, enabled: true};
    const full = detailRows({...account.detail, tasks: [task]}, shared, at);
    account.detail = selectedDetail(full, new Set(account.awemes.map(row => row.awemeId)), account.awemes, at);
    assert.deepEqual(account.detail.issues, ['tasksOwner']);
    assert.throws(() => operationPlan(state, target(0, shared), 'managed', at), /不完整/u);
  });

  test(company + ' 一户关联四场时各场按抖音号选广告，同场两户分别指向原广告', t => {
    const {view} = fixture(t);
    const state = view();
    assert.equal(state.accounts.find(row => row.accountId === shared).costFen, 10_000);
    for (const [i, {roomId, accountIds}] of links.entries()) {
      const plan = roomPlan(state, {action: 'start', roomId, accountIds, model: 'offline', ...goal}, at, [], []);
      const input = JSON.parse(plan.input);
      const expected = accountIds.map(id => catalog.get(id).find(row => row.roomId === roomId).reportedSpendFen);
      assert.deepEqual(input.广告户.map(row => row.本场消耗分), expected);
      assert.deepEqual(input.广告户.map(row => row.当日广告.map(ad => ad.当日消耗分)), expected.map(fen => [fen]));
      assert.equal(input.本场消耗分, expected.reduce((sum, fen) => sum + fen, 0));
      for (const [n, id] of accountIds.entries()) {
        const choice = plan.decide({text: JSON.stringify({action: 'pause', index: n + 1})});
        assert.deepEqual(choice.target, target(i, id));
        const valid = operationPlan(state, choice.target, 'managed', at);
        assert.equal(valid.identity.awemeId, hosts[i].awemeId);
        assert.equal(valid.identity.anchorId, hosts[i].anchorId);
        assert.equal(valid.identity.startedAt, hosts[i].startedAt);
      }
    }
    for (const source of ['manual', 'managed']) {
      assert.throws(() => operationPlan(state, {...target(0, shared), id: standardId(shared, 1)}, source, at), /抖音号/u);
      assert.throws(() => operationPlan(state, {...target(0, shared), accountId: extra}, source, at), /唯一/u);
      assert.throws(() => operationPlan(state, {...target(0, shared), roomId: hosts[4].roomId}, source, at), /未绑定/u);
    }
  });

  test(company + ' 整场不能漏选关联户，另一场同户授权不能代替当前主播与全部关联户权限', async t => {
    const {db, select, permissions, funds} = fixture(t);
    await assert.rejects(funds({...start(0), accountIds: [extra]}), {status: 409});
    select(0, [extra]);
    await assert.rejects(funds(start(0)), {status: 403});
    select(0, links[0].accountIds);
    permissions.managedAccountIds = [shared, separate];
    await assert.rejects(funds(start(0)), {status: 403});
    assert.deepEqual([...activeRoomLeases(db, at)], []);
    permissions.managedAccountIds = ids;
    await funds(start(0));
    await funds(start(4));
    assert.throws(() => select(0, [extra]), {status: 409});
    permissions.managedAccountIds = [shared, separate];
    await assert.rejects(funds({action: 'renewRoom', ...links[0]}), {status: 409});
    assert.deepEqual([...activeRoomLeases(db, at)].map(row => row.roomId), [links[4].roomId]);
  });

  test(company + ' 整场子租约核对房间、原租约与对象，同场两户串行调控，独立场可同时申请', async t => {
    const {db, funds, control} = fixture(t);
    await funds(start(0));
    await funds(start(4));
    await assert.rejects(control({...claim(1, shared, '8211'), roomLeaseId: links[0].leaseId}), {status: 409});
    await assert.rejects(control({...claim(0, shared, '8211'), roomLeaseId: links[4].leaseId}), {status: 409});
    await assert.rejects(control({...claim(0, shared, '8211'), targets: claim(1, shared, '8211').targets}), {status: 409});
    await control(claim(0, shared, '8211'));
    await assert.rejects(control(claim(0, extra, '8212')), {status: 409});
    await control(claim(4, separate, '8213'));
    await funds({action: 'stopRoom', ...links[0]});
    await assert.rejects(control({action: 'renewManaged', roomId: hosts[0].roomId, accountId: shared, leaseId: '8211'}), {status: 409});
    await funds(start(1));
    await control(claim(1, shared, '8214'));
    assert.deepEqual(db.prepare('SELECT leaseId FROM td_managed_lease WHERE leaseUntil IS NOT NULL ORDER BY leaseId')
      .all().map(row => row.leaseId), ['8213', '8214']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  });

  test(company + ' 标准版共用父项目时不可连带开启其他主播的单元，隐藏兄弟单元也须检查', t => {
    const state = fixture(t).view();
    const account = state.accounts.find(row => row.accountId === shared);
    const unit = {projectId: '30100', parentEnabled: false, spendFen: 0, paid: 0, shows: 0, clicks: 0};
    const marketing = hosts.slice(0, 2).map(({awemeId}, i) => ({...unit, awemeId, id: String(30101 + i), enabled: i === 1}));
    const full = detailRows({...account.detail, marketing}, shared, at);
    const request = {roomId: hosts[0].roomId, accountId: shared, edition: 'marketing', id: marketing[0].id, enabled: true};
    for (const count of [1, 2]) {
      const visible = new Set(hosts.slice(0, count).map(row => row.awemeId));
      account.detail = selectedDetail(full, visible, account.awemes, at);
      assert.equal(account.detail.marketing.length, count);
      for (const source of ['manual', 'managed']) {
        assert.throws(() => operationPlan(state, request, source, at), /兄弟单元/u);
      }
    }
  });

  test(company + ' 预备、未决和已核实上调同时约束同户其他场与同场另一户，冷却按户和场次分别检查', t => {
    const {db, view} = fixture(t);
    const state = view();
    const ledger = controlStore(db);
    const owner = 'operations:shared';
    const {free, checkInterval} = operationExclusion(db);
    const limits = {budgetFen: {maxValueFen: 80_000, maxIncreaseBps: 2000, maxIncreaseFen: 5000,
      maxRoomIncreaseFen: 6000, maxAccountIncreaseFen: 7000}};
    const guard = managedAmounts(db, {actions: ['budgetFen'], maxBudgetFen: 80_000, managedLimits: limits});
    const {enabled, ...key} = target(0, shared);
    const plan = operationPlan(state, {...key, budgetFen: 54_000}, 'managed', at);
    const other = target(1, shared), sameRoom = target(0, extra), independent = target(4, separate);
    const reserve = () => ledger.reserve('8501', device, owner, {...plan, leaseId: '8401'}, at, at + 90_000);
    const usage = time => growthUsage(db, {...hosts[1], accountIds: [shared], at: time});
    reserve();
    for (const phase of ['granted', 'pending', 'verified']) {
      if (phase === 'pending') {
        assert.ok(ledger.claim('8501', owner, at));
        assert.ok(ledger.send('8501', owner, 0, at, at + 9000));
        assert.ok(ledger.revoke(at, device, '8501'));
      }
      if (phase === 'verified') {
        assert.ok(ledger.settle('8501', 1, 'verified', {observedAt: at, value: {...plan.before, budgetFen: 54_000}}));
      }
      assert.equal(ledger.get('8501').state, phase);
      const projection = guard.project(state, 'observer').rooms;
      assert.equal(projection[other.roomId].accounts[shared].budgetFen, 3000);
      assert.equal(projection[sameRoom.roomId].accounts[extra].budgetFen, 2000);
      assert.equal(projection[independent.roomId].accounts[separate].budgetFen, 6000);
      const {receipts} = usage(at);
      assert.equal(receipts.accounts[shared].unconfirmed, true);
      assert.equal(receipts.accounts[shared].budgetFen, 4000);
      assert.equal(receipts.room.budgetFen, 0);
      if (phase !== 'verified') for (const scope of [other, sameRoom]) assert.throws(() => free(scope), {status: 409});
      free(independent);
    }
    for (const scope of [other, sameRoom]) {
      free(scope);
      assert.throws(() => checkInterval(scope, at + 119_999), {status: 409});
      checkInterval(scope, at + 120_000);
    }
    checkInterval(independent, at);
    assert.equal(usage(at + 120_000).receipts.accounts[shared].unconfirmed, undefined);
  });
}
