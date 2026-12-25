import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const day = '2026-12-18', at = Date.parse(day + 'T11:30:00+08:00'), now = () => at;
const device = 'operator', ids = ['501', '502'], [shared, other] = ids;
const first = {roomId: '601', anchorId: '701', awemeId: 'host_a', name: '主播甲'};
const second = {roomId: '602', anchorId: '702', awemeId: 'host_b', name: '主播乙'};
const {roomId} = first;
const start = {action: 'start', model: 'local', roomId, accountIds: ids, targetCostFen: 2000, targetOrders: 30};
const policy = {action: 'configure', roomId, accountId: shared, roomLimitFen: 20000, accountLimitFen: 10000,
  maxCostFen: 2000, noOrderMinutes: 10, durationMinutes: 20};
const stopLoss = {action: 'grant', roomId, accountId: shared, edition: 'standard', id: '801', projectId: '801',
  enabled: false, budgetFen: 50000, limitFen: 5000, durationMinutes: 5};
const list = {action: 'list'};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + company + '/src/' + company + '/' + file + '.mjs');
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {roomGroups, visibleRooms, saveOrders, orderSamples} = await load('center-rooms');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createSelection} = await load('selection');
  const {selectedControls} = await load('selection-control');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {createManaged} = await load('managed');
  const {managedRoom, roomIdentity} = await load('room-managed');
  const {createRoomModes, managedScope} = await load('room-modes');
  const {createLoopbackWriter} = await load('writer');
  const spi = await load('spi-protocol');

  function setup(t, separate = false) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const selection = createSelection({db, now});
    const {allowsPair} = selectedControls(selection, {collectionAccountIds: ids, tenant: company});
    const orders = company === 'orgbravo';
    const names = {[first.awemeId]: first.name, [second.awemeId]: second.name};
    const groups = () => roomGroups(store.accounts(), at, names);
    store.directory(ids.map(accountId => ({accountId, name: accountId})), at);
    for (const account of store.accounts()) {
      const hosts = account.accountId === shared ? separate ? [second] : [first, second] : [first];
      updateAccount(store, account, 'awemes', hosts.map(({awemeId, name}) => ({awemeId, name})), at, day);
      updateAccount(store, account, 'rooms', hosts.map(host => ({...host, status: 'LIVING', startedAt: at - 600_000,
        endedAt: null, reportedSpendFen: 1000, reportedPaid: 2})), at, day, false);
      updateAccount(store, account, 'cost', hosts.length * 1000, at, day);
      const standard = hosts.map(({awemeId}, index) => {
        const id = account.accountId === other ? '803' : String(801 + index);
        return {id, projectId: id, awemeId, enabled: true, budgetFen: 50000, budgetMode: 'BUDGET_MODE_DAY',
          bidFen: 1200, bidField: 'cpa_bid', spendFen: 1000, paid: 2, shows: 40, clicks: 5};
      });
      updateAccount(store, account, 'detail', {standard, marketing: [], tasks: [], materials: [], partial: false}, at, day);
      store.save(account, flags.detail | flags.rooms);
    }
    if (orders) {
      const batch = groups();
      const rows = batch.map(({query}) => ({...query, count: 4, partial: false, basis: {through: at, count: 4}}));
      saveOrders(store, batch, {rows, asOf: at, partial: false}, at, batch.map(group => orderSamples(group, at)));
    }
    const limit = {deviceId: device, principal: device, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
    const rights = initialPolicy(limit, false);
    const scopeFor = id => id === device && {...scopeOf(limit, rights, new Map()), operatorId: id, stopLossAccountIds: ids};
    function snapshot(id, requested, detailScope) {
      const rights = scopeFor(id);
      const allowed = new Set(requested.filter(key => rights.accountIds.includes(key)));
      const rooms = visibleRooms(store, groups(), allowed, names, at, orders);
      if (!orders) for (const room of rooms) {
        room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
        delete room.adSamples;
      }
      const accounts = store.accounts().filter(row => allowed.has(row.accountId)).map(({accountId, data}) => {
        const detailOmitted = !!data.detail.at && !!detailScope && detailScope !== accountId;
        return {accountId, awemes: data.awemes.rows, costAt: data.cost.at, costFen: data.cost.value,
          detailAt: data.detail.at ?? null, detail: detailOmitted ? null : store.detail(accountId), detailOmitted,
          detailPartial: data.detail.partial === true, stale: !data.detail.at};
      });
      return {company, version: '2.0', rooms, accounts, asOf: at, controlAccountIds: rights.controlAccountIds,
        health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled: orders, managedAccountIds: rights.managedAccountIds}};
    }
    const readState = scope => snapshot(device, ids, scope);
    for (const {awemeId, accountIds} of readState('summary').rooms) {
      selection.dispatch({deviceId: 'admin', summary: readState('summary'), authorize: () => store.verifiedAt() === at,
        request: {action: 'save', awemeId, version: selection.version(), enabled: true, accountIds}});
    }
    const write = createLoopbackWriter({appId: spi[company + 'AppId'], now, port: 1, socketPath: '/dev/null/unused.sock'});
    const deps = {db, now, snapshot, readDetail: store.detail, allowsPair, write};
    const safety = createSafety({...deps, scopeFor});
    const refresh = (id, allowed, keys) => keys.filter(key => allowed.includes(key) && scopeFor(id).accountIds.includes(key))
      .forEach(key => store.request(key, flags.detail));
    const ops = createOperations({...deps, safety, refresh, controlIdsFor: id => scopeFor(id).controlAccountIds});
    const funds = request => safety.dispatch(device, request);
    const lifetime = new AbortController().signal;
    const desk = createManaged({now, lifetime, readState, refreshRoom: keys => refresh(device, ids, keys),
      send: async ({request}) => ({ok: true, data: await funds(request)})});
    const modes = createRoomModes({now, readState, lifetime, services: () => ({desk})});
    t.after(async () => {
      await desk.close();
      await ops.close();
      await safety.close();
      db.close();
    });
    return {db, store, safety, funds, readState, desk, rights, control: request => ops.dispatch(device, request),
      mode: request => modes.request(request, lifetime),
      begin: (input = start) => modes.dispatch('managed', input, lifetime, signal => desk.dispatch(input, signal))};
  }

  test(company + ' 共享户另一场手动暂停预备和取消均不得撤销原场止损', async t => {
    const {funds, control, db} = setup(t);
    await funds(policy);
    assert.equal((await funds(stopLoss)).grants[0].status, 'armed');
    const target = {roomId: second.roomId, accountId: shared, edition: 'standard', id: '802', enabled: false};
    const requestId = '901';
    const receipt = await control({action: 'prepare', source: 'manual', requestId, target});
    assert.equal(receipt.state, 'prepared');
    assert.deepEqual(receipt.target, target);
    const {alerts, policies, grants, audit} = await funds(list);
    assert.equal(grants[0].status, 'armed');
    assert.equal(grants[0].id, stopLoss.id);
    assert.equal(grants[0].roomId, roomId);
    assert.equal(policies[0].status, 'active');
    assert.deepEqual(alerts, []);
    assert.equal(audit.some(row => row.action === 'manual'), false);
    assert.equal((await control({action: 'cancel', requestId})).state, 'cancelled');
    assert.deepEqual((await funds(list)).grants, grants);
    assert.deepEqual((await funds(list)).policies, policies);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n, 0);
  });

  test(company + ' 双户整场按完整房间身份和主播绑定核实，户序变化、同户其他主播均不误拦', t => {
    const {readState} = setup(t);
    const view = readState('summary');
    const room = view.rooms.find(row => row.roomId === roomId);
    const identity = roomIdentity(room);
    assert.equal(managedRoom(view, {...start, accountIds: ids.toReversed()}, identity, at), room);
    assert.notEqual(roomIdentity({...room, roomId: second.roomId}), identity);
    for (const edit of [
      state => { state.company = company === 'orgbravo' ? 'orgalpha' : 'orgbravo'; },
      state => { state.version = '1.0'; },
      state => { state.accounts[0].awemes[0].accountId = other; },
      state => { state.accounts[0].awemes[0].valid = false; },
      state => { state.accounts.push(state.accounts[0]); },
      state => { state.rooms.find(row => row.roomId === roomId).observedAt = at - 120_000; },
      state => { state.rooms.find(row => row.roomId === roomId).observedAt = at + 1; },
      state => { state.rooms.find(row => row.roomId === roomId).reportRegressed = true; },
      state => { state.rooms.push(state.rooms.find(row => row.roomId === roomId)); },
      state => { state.controlAccountIds = [shared]; },
    ]) {
      const changed = structuredClone(view);
      edit(changed);
      assert.throws(() => managedRoom(changed, start, identity, at), error => [403, 409].includes(error.status), String(edit));
    }
  });

  test(company + ' 关联户的主播绑定失效后，中心撤回整场租约和独立止损，其他主播仍可按本场授权', async t => {
    const {funds, store, safety} = setup(t);
    const lease = {roomId, accountIds: ids, leaseId: '911'};
    const claim = {action: 'startRoom', ...lease, targetCostFen: 2000, targetOrders: 30};
    await funds(claim);
    const change = valid => {
      const account = store.accounts().find(row => row.accountId === shared);
      account.data.awemes.rows.find(row => row.awemeId === first.awemeId).valid = valid;
      store.save(account, flags.awemes);
    };
    change(false);
    safety.tick();
    assert.equal(safety.roomAccounts(at).size, 0);
    await assert.rejects(funds({...claim, leaseId: '912'}), {status: 409});
    await funds({...claim, roomId: second.roomId, accountIds: [shared], leaseId: '913'});
    await funds({action: 'stopRoom', roomId: second.roomId, accountIds: [shared], leaseId: '913'});
    change(true);
    await funds(policy);
    change(false);
    await assert.rejects(funds(stopLoss), {status: 409});
    change(true);
    await funds(stopLoss);
    change(false);
    safety.tick();
    const {grants, policies} = await funds(list);
    assert.equal(policies[0].status, 'blocked');
    assert.equal(grants[0].status, 'revoked');
  });

  test(company + ' 有消耗的关联户明细缺失时按订单来源核实托管，不能产生操作回执', async t => {
    const {begin, mode, store, safety, db} = setup(t);
    const account = store.accounts().find(row => row.accountId === other);
    store.clearDetail(other);
    account.data.detail = {};
    store.save(account, flags.detail);
    const {sessions: [session]} = await begin();
    const {rooms} = await mode(list);
    if (company === 'orgalpha') {
      assert.deepEqual(rooms, []);
      assert.equal(safety.roomAccounts(at).size, 0);
    } else {
      assert.equal(rooms[0].runId, session.runId);
      assert.deepEqual((await mode({action: 'stop', roomId, runId: session.runId})).rooms, []);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  });

  test(company + ' 明细待刷新时可按运行编号停止，旧编号不能停止新一轮，失效绑定不能继续显示为托管', async t => {
    const {begin, mode, store, safety, db} = setup(t);
    assert.equal(store.request(other, flags.verifiedDetail), true);
    assert.ok(store.accounts().find(row => row.accountId === other).pending & flags.verifiedDetail);
    const {sessions: [old]} = await begin();
    assert.equal((await mode(list)).rooms[0].runId, old.runId);
    const stop = {action: 'stop', roomId, runId: old.runId};
    const results = await Promise.all([mode(stop), mode(stop)]);
    assert.deepEqual(results[0].rooms, []);
    assert.deepEqual(results[1], results[0]);
    assert.deepEqual(results[0].stopped, {roomId, runId: old.runId, local: true, leaseReleased: true, pending: false, platformPaused: null});
    assert.deepEqual((await mode(stop)).stopped, results[0].stopped);
    const {sessions: [current]} = await begin();
    assert.throws(() => mode({action: 'stop', roomId, runId: old.runId}), {status: 409});
    assert.equal((await mode(list)).rooms[0].runId, current.runId);
    const updated = store.accounts().find(row => row.accountId === other);
    updated.data.awemes.rows[0].valid = false;
    store.save(updated, flags.awemes);
    assert.deepEqual((await mode(list)).rooms, []);
    assert.equal(safety.roomAccounts(at).size, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  });

  test(company + ' 托管范围暂时待核时隐藏详情，恢复时保留原编号，撤权后只能终止原任务', async t => {
    const {begin, mode, store, desk, readState, safety} = setup(t);
    assert.ok(store.request(other, flags.verifiedDetail));
    const {sessions: [active]} = await begin();
    const state = readState('summary');
    const authorized = managedScope(state, at);
    assert.equal(desk.visibleSessions(authorized).sessions[0].runId, active.runId);
    const suspended = {...state, health: {...state.health, managedAuthorizations: ids, managedAccountIds: [shared]}};
    assert.deepEqual(desk.visibleSessions(managedScope(suspended, at)).sessions, []);
    assert.equal(desk.activeRooms()[0].runId, active.runId);
    assert.equal(desk.visibleSessions(authorized).sessions[0].runId, active.runId);
    const revoked = {...state, health: {...state.health, managedAccountIds: [shared]}};
    assert.deepEqual(desk.visibleSessions(managedScope(revoked, at)).sessions, []);
    assert.deepEqual(desk.visibleSessions(authorized).sessions, []);
    assert.deepEqual(desk.activeRooms(), []);
    await desk.stopRoom(roomId);
    assert.equal(safety.roomAccounts(at).size, 0);
    assert.equal((await mode({action: 'stop', roomId, runId: active.runId})).stopped.runId, active.runId);
    assert.deepEqual(desk.visibleSessions(authorized).sessions, []);
    assert.throws(() => managedScope({...state, health: {...state.health, managedAccountIds: undefined}}, at), {status: 409});
  });

  test(company + ' 同机两场运行时单独撤掉 A 的托管权，查询与停止 B 均不会带回 A 的记录', async t => {
    const {begin, mode, store, desk, readState, rights} = setup(t, true);
    for (const id of ids) assert.ok(store.request(id, flags.verifiedDetail));
    const status = () => desk.visibleSessions(managedScope(readState('summary'), at));
    const {sessions: [a]} = await begin({...start, roomId: second.roomId, accountIds: [shared]});
    await begin({...start, accountIds: [other]});
    const before = status().sessions;
    assert.equal(before.length, 2);
    const b = before.find(row => row.roomId === roomId);
    rights.managedIds = [other];
    assert.deepEqual(readState('summary').controlAccountIds, ids);
    assert.deepEqual(status().sessions.map(row => row.runId), [b.runId]);
    const modes = await mode(list);
    assert.deepEqual(modes.rooms.map(row => row.runId), [b.runId]);
    const stopped = await mode({action: 'stop', roomId, runId: b.runId});
    assert.deepEqual(stopped.rooms, []);
    assert.ok(!JSON.stringify(stopped).includes(a.runId));
    assert.deepEqual(status().sessions.map(row => [row.runId, row.state]), [[b.runId, 'stopped']]);
    rights.managedIds = ids;
    assert.deepEqual(status().sessions.map(row => row.runId), [b.runId]);
  });
}
