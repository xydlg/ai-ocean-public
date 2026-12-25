import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const day = '2026-12-18', at = Date.parse(day + 'T10:00:00+08:00'), now = () => at;
const device = 'operator', ids = ['11001', '11002'], [accountId, otherId] = ids;
const awemeId = 'first', second = 'second', roomId = '21001', projectId = '31001';
const session = {roomId, accountIds: ids, leaseId: '40001'};
const room = {action: 'startRoom', ...session, targetCostFen: 2000, targetOrders: 30};
const lease = {roomId, accountId, leaseId: '40002'};
const target = {edition: 'standard', id: projectId};
const claim = {action: 'claimManaged', ...lease, durationMinutes: 2, maxActions: 1,
  targets: [{...target, enable: false, pause: true}]};
const configure = {action: 'configure', roomId, accountId, roomLimitFen: 50000, accountLimitFen: 10000,
  maxCostFen: 2000, noOrderMinutes: 10, durationMinutes: 20};
const grant = {action: 'grant', roomId, accountId, ...target, projectId, enabled: false, budgetFen: 50000,
  limitFen: 5000, durationMinutes: 5};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + company + '/src/' + company + '/' + file + '.mjs');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {roomGroups, visibleRooms, saveOrders, orderSamples} = await load('center-rooms');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createSelection, suspendSelection} = await load('selection');
  const {selectedControls} = await load('selection-control');
  const {createLoopbackWriter} = await load('writer');
  const spi = await load('spi-protocol');

  function setup(t) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const selection = createSelection({db, now});
    const {allowsPair} = selectedControls(selection, {collectionAccountIds: ids, collectionPaused: false});
    const orders = company === 'orgbravo';
    const names = {[awemeId]: '甲主播'};
    const groups = () => roomGroups(store.accounts(), at, names);
    store.directory(ids.map(accountId => ({accountId, name: accountId})), at);
    for (const account of store.accounts()) {
      const id = account.accountId === accountId ? projectId : '31002';
      updateAccount(store, account, 'awemes', [{awemeId, name: names[awemeId]}, {awemeId: second}], at, day);
      updateAccount(store, account, 'cost', 1500, at, day);
      updateAccount(store, account, 'rooms', [{roomId, awemeId, anchorId: '22001', startedAt: at - 600_000,
        status: 'LIVING', endedAt: null, reportedSpendFen: 1500, reportedPaid: 2}], at, day, false);
      const ad = {id, projectId: id, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
        budgetFen: 50000, bidFen: 1200, bidField: 'cpa_bid', spendFen: 1500, paid: 2, shows: 200, clicks: 30};
      updateAccount(store, account, 'detail', {standard: [ad], tasks: [], marketing: [], materials: [], partial: false}, at, day);
      store.save(account, 0);
    }
    if (orders) {
      const batch = groups();
      const rows = batch.map(({query}) => ({...query, count: 4, partial: false, basis: {through: at, count: 4}}));
      saveOrders(store, batch, {rows, asOf: at, partial: false}, at, batch.map(group => orderSamples(group, at)));
    }
    const limit = {deviceId: device, principal: device, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
    const policy = initialPolicy(limit, false);
    const scopeFor = id => id === device && {...scopeOf(limit, policy, new Map()), operatorId: id, stopLossAccountIds: ids};
    function snapshot(id, allowed) {
      const visible = new Set(allowed.filter(key => scopeFor(id).accountIds.includes(key)));
      const rooms = visibleRooms(store, groups(), visible, names, at, orders);
      if (!orders) for (const entry of rooms) {
        entry.orderAnalysis = resolveOrderAnalysis(entry, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
        delete entry.adSamples;
      }
      const accounts = store.accounts().filter(row => visible.has(row.accountId)).map(({accountId, data}) => ({
        accountId, awemes: data.awemes.rows, detail: store.detail(accountId), detailAt: data.detail.at,
        costAt: data.cost.at, costFen: data.cost.value, stale: false, detailPartial: false, detailOmitted: false,
      }));
      return {company, version: '2.0', asOf: at, rooms, accounts,
        health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled: orders}};
    }
    const select = (handle, accountIds) => selection.dispatch({deviceId: 'admin',
      request: {action: 'save', awemeId: handle, version: selection.version(), enabled: true, accountIds},
      authorize: () => store.verifiedAt() === at, summary: snapshot(device, ids)});
    select(second, ids);
    select(awemeId, [otherId]);
    const write = createLoopbackWriter({appId: spi[company + 'AppId'], now, port: 1, socketPath: '/dev/null/unused.sock'});
    const dependencies = {db, now, snapshot, readDetail: store.detail, write, allowsPair};
    const safety = createSafety({...dependencies, scopeFor});
    const ops = createOperations({...dependencies, safety, controlIdsFor: id => scopeFor(id).controlAccountIds,
      refresh: (id, allowed, requested) => requested.filter(key => allowed.includes(key) && scopeFor(id).accountIds.includes(key))
        .forEach(key => store.request(key, flags.detail))});
    t.after(async () => {
      await ops.close();
      await safety.close();
      db.close();
    });
    return {db, safety, ops, funds: request => safety.dispatch(device, request), control: request => ops.dispatch(device, request),
      enable: () => select(awemeId, ids), withdraw: () => suspendSelection(db, at)};
  }

  test(company + ' 共用户另一主播的授权不能启动整场托管，失权后拒绝续约且仍可停止', async t => {
    const {funds, safety, enable, withdraw} = setup(t);
    await assert.rejects(funds(room), {status: 403});
    assert.equal(safety.roomAccounts(at).size, 0);
    enable();
    await funds(room);
    assert.deepEqual(safety.roomAccounts(at), new Set(ids));
    withdraw();
    assert.equal(safety.roomAccounts(at).size, 0);
    await assert.rejects(funds({action: 'renewRoom', ...session}), {status: 409});
    assert.equal((await funds({action: 'stopRoom', ...session})).leaseUntil, null);
  });

  test(company + ' 单户托管申请和续约按实际广告归属检查，撤权后不再续租', async t => {
    const {control, ops, enable, withdraw, db} = setup(t);
    await assert.rejects(control(claim), {status: 403});
    enable();
    await control(claim);
    assert.deepEqual(ops.managedAccounts(device, at), new Set([accountId]));
    withdraw();
    assert.equal(ops.managedAccounts(device, at).size, 0);
    await assert.rejects(control({action: 'renewManaged', ...lease}), {status: 403});
    assert.equal(db.prepare('SELECT leaseUntil FROM td_managed_lease').get().leaseUntil, null);
  });

  test(company + ' 组合失权仍可释放原单户租约', async t => {
    const {control, enable, withdraw} = setup(t);
    enable();
    await control(claim);
    withdraw();
    assert.equal((await control({action: 'releaseManaged', ...lease})).leaseUntil, null);
  });

  test(company + ' 单户策略和独立止损分别检查主播授权，失权后保留撤销与核查', async t => {
    const {funds, enable, withdraw, safety} = setup(t);
    await assert.rejects(funds(configure), {status: 403});
    enable();
    await funds(configure);
    const [active] = (await funds(grant)).grants;
    assert.equal(active.status, 'armed');
    await funds({action: 'revoke', grantId: active.grantId});
    withdraw();
    await assert.rejects(funds(grant), {status: 403});
    assert.equal(safety.monitoredAccounts(at).size, 0);
    safety.tick();
    assert.equal((await funds({action: 'list'})).policies[0].status, 'blocked');
  });
}
