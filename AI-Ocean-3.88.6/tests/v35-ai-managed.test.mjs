import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as drain, setTimeout as delay} from 'node:timers/promises';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const day = '2026-12-18', origin = Date.parse(day + 'T12:00:00+08:00');
const device = 'local';
const ids = ['101', '102', '103', '104', '105'];
const grant = id => ({action: 'start', roomId: '2' + id, accountIds: [id], model: 'local-sqlite',
  targetCostFen: 2000, targetOrders: 30});
const single = id => {
  const {accountIds, ...base} = grant(id);
  return {...base, accountId: id, durationMinutes: 5, maxActions: 1,
    targets: [{edition: 'standard', id: '3' + id, enable: false, pause: true}]};
};

async function until(t, condition) {
  while (!await condition()) await delay(10, undefined, {signal: t.signal});
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {roomGroups, saveOrders, orderSamples, visibleRooms} = await load('center-rooms');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {createDeskOperations} = await load('desk-ops');
  const {createLoopbackWriter} = await load('writer');
  const {inspectManaged} = await load('managed-policy');
  const {reviewManagedDecision} = await load('managed');
  const protocol = await load('spi-protocol');

  function setup(t) {
    let at = origin;
    const now = () => at;
    const orders = company === 'orgbravo';
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const names = Object.fromEntries(ids.map(id => ['live' + id, '主播' + id]));
    const groups = () => roomGroups(store.accounts(), at, names);
    const directory = stamp => store.directory(ids.map(accountId => ({accountId, name: accountId})), stamp);
    function collect(time, extraFen = 0) {
      at = time;
      directory(at);
      for (const account of store.accounts()) {
        const id = account.accountId, awemeId = 'live' + id;
        const projectId = '3' + id, spendFen = Number(id) * 10 + extraFen;
        updateAccount(store, account, 'awemes', [{awemeId, name: names[awemeId]}], at, day);
        updateAccount(store, account, 'cost', spendFen, at, day);
        updateAccount(store, account, 'rooms', [{roomId: '2' + id, awemeId, anchorId: '4' + id,
          startedAt: origin - 600_000, status: 'LIVING', endedAt: null, reportedSpendFen: spendFen, reportedPaid: 2}], at, day, false);
        const ad = {id: projectId, projectId, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
          budgetFen: 50000, bidFen: 1200, bidField: 'cpa_bid', spendFen, paid: 2, shows: 200, clicks: 30};
        updateAccount(store, account, 'detail', {standard: [ad], tasks: [], marketing: [], materials: [], partial: false}, at, day);
        store.save(account, 0);
      }
      if (!orders) return;
      const batch = groups();
      const rows = batch.map(({query}) => ({...query, count: 2, partial: false, basis: {through: at, count: 2}}));
      saveOrders(store, batch, {rows, asOf: at, partial: false}, at, batch.map(group => orderSamples(group, at)));
    }
    collect(at);
    const limit = {deviceId: device, principal: device, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
    const policy = initialPolicy(limit, false);
    const scopeFor = id => id === device && {...scopeOf(limit, policy, new Map()), operatorId: id, stopLossAccountIds: []};
    function snapshot(id, allowed) {
      const {accountIds, controlAccountIds} = scopeFor(id);
      const visible = new Set(allowed.filter(key => accountIds.includes(key)));
      const rooms = visibleRooms(store, groups(), visible, names, at, orders);
      if (!orders) for (const room of rooms) {
        room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
        delete room.adSamples;
      }
      const accounts = store.accounts().filter(row => visible.has(row.accountId)).map(({accountId, data}) => ({
        accountId, awemes: data.awemes.rows, detail: store.detail(accountId), detailAt: data.detail.at,
        costAt: data.cost.at, costFen: data.cost.value, stale: false, detailPartial: false, detailOmitted: false,
      }));
      return {company, version: '2.0', asOf: at, rooms, accounts, controlAccountIds,
        health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled: orders, safetyEnabled: true}};
    }
    const write = createLoopbackWriter({appId: protocol[company + 'AppId'], now, port: 1, socketPath: '/dev/null/unused.sock'});
    const deps = {db, now, snapshot, write, readDetail: store.detail};
    const safety = createSafety({...deps, scopeFor});
    const ops = createOperations({...deps, safety, controlIdsFor: id => scopeFor(id).controlAccountIds,
      refresh: (id, allowed, requested) => requested.filter(key => allowed.includes(key) && scopeFor(id).accountIds.includes(key))
        .forEach(key => store.request(key, flags.detail))});
    const gates = new EventEmitter(), commands = [], requests = [];
    const readState = () => snapshot(device, ids);
    const held = new Set();
    const wait = (name, signal) => held.has(name) && once(gates, name, {signal});
    const release = name => { held.delete(name); gates.emit(name); };
    async function send(body, signal) {
      const request = body.request ?? body;
      commands.push(request);
      await wait(request.action + '/' + (request.roomId ?? request.target?.roomId), signal);
      signal.throwIfAborted();
      return body.action === 'workspace' ? {ok: true, data: await safety.dispatch(device, request)} : ops.dispatch(device, body);
    }
    const decide = db.prepare(`SELECT CASE WHEN json_extract(value,'$.当日消耗分') > 1000
      AND (json_extract(value,'$.允许暂停') OR 'pause' IN (SELECT value FROM json_each(ad.value,'$.允许操作')))
      THEN json_object('action','pause','index',json_extract(value,'$.序号')) ELSE json_object('action','hold') END AS text
      FROM json_each(coalesce(json_extract(?1, '$.当日授权对象'),json_extract(?1, '$.广告户[0].当日广告'))) AS ad
      ORDER BY key LIMIT 1`);
    async function chat({input, signal, beforeSend}) {
      await wait('catalog', t.signal);
      await wait('beforeSend', signal);
      await beforeSend?.(signal);
      signal.throwIfAborted();
      const n = requests.push({input, signal});
      await once(gates, 'reply/' + n, {signal});
      return {...decide.get({'?1': input})};
    }
    const desk = createDeskOperations({now, lifetime: t.signal, chat, send,
      async readState(scope, signal) {
        const view = readState();
        await wait('read/' + scope, signal);
        return view;
      }});

    t.after(async () => {
      await desk.close();
      await ops.close();
      await safety.close();
      db.close();
    });
    const dispatch = body => desk.managed(body, t.signal);
    const status = async () => (await dispatch({action: 'status'})).sessions;
    const leases = () => db.prepare('SELECT * FROM td_safety_room_lease ORDER BY roomId').all();
    const receipts = () => db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n;
    return {now, collect, directory, dispatch, status, readState, commands, requests, leases, receipts, held, release,
      waiting: key => gates.listenerCount(key), stop: id => desk.stopRoom('2' + id), revoke: request => safety.dispatch(device, {...request, action: 'stopRoom'})};
  }

  test(company + ' 整场出队先等续租，原租约撤回后拒绝分析且下一场只进入一次', {timeout: 8000}, async t => {
    const f = setup(t);
    for (const id of ids.slice(0, 4)) await f.dispatch(grant(id));
    assert.equal((await f.status()).filter(row => row.message.includes('排队')).length, 2);
    assert.equal(f.requests.length, 2);
    const roomId = grant(ids[2]).roomId;
    const key = 'renewRoom/' + roomId;
    f.held.add(key);
    f.collect(origin + 30_000);
    const renewals = () => f.commands.filter(row => row.roomId === roomId && row.action === 'renewRoom');
    await until(t, () => renewals().length);
    await f.stop(ids[0]);
    await drain();
    assert.equal(f.requests.length, 2);
    await f.revoke(renewals()[0]);
    f.release(key);
    await until(t, async () => (await f.status())[2].state === 'error' && f.requests.length === 3);
    assert.equal(renewals().length, 1);
    assert.ok(f.requests[0].signal.aborted);
    assert.equal(f.requests[2].signal.aborted, false);
    assert.deepEqual(f.leases().map(row => row.roomId), [ids[1], ids[3]].map(id => grant(id).roomId));
    assert.equal(f.receipts(), 0);
  });

  test(company + ' 单户模型连接等待期间跨过租期，发出前终止且不再续租', {timeout: 5000}, async t => {
    const f = setup(t);
    f.held.add('beforeSend');
    await f.dispatch(single(ids[0]));
    await drain();
    f.collect(origin + 90_000);
    f.release('beforeSend');
    await drain();
    assert.equal(f.requests.length, 0);
    assert.equal((await f.status())[0].state, 'error');
    assert.deepEqual(f.commands.map(row => row.action), ['claimManaged', 'releaseManaged']);
    assert.equal(f.receipts(), 0);
  });

  test(company + ' 排队超过一轮即释放，到期分析让出名额，迟到结果不能提交', {timeout: 8000}, async t => {
    const f = setup(t);
    for (const id of ids) await f.dispatch(grant(id));
    f.collect(origin + 60_000);
    await until(t, () => f.leases().every(row => row.renewedAt === f.now()));
    await f.stop(ids[0]);
    await f.stop(ids[1]);
    await until(t, () => f.requests.length === 4);
    f.collect(origin + 120_000);
    const queued = (await f.status()).at(-1);
    assert.equal(queued.state, 'error');
    assert.match(queued.message, /排队/u);
    await until(t, () => f.leases().length === 2 && f.leases().every(row => row.renewedAt === f.now()));
    f.collect(origin + 180_000);
    const ended = await f.status();
    assert.equal(ended.filter(row => row.state === 'running').length, 0);
    await until(t, () => !f.leases().length);
    assert.ok(f.requests.every(({signal}) => signal.aborted));
    for (let n = 1; n <= 4; n++) f.release('reply/' + n);
    await drain();
    assert.equal(f.requests.length, 4);
    assert.equal(f.receipts(), 0);
    await f.dispatch(grant(ids[4]));
    await until(t, () => f.requests.length === 5);
    assert.equal(f.leases().length, 1);
  });

  test(company + ' 整场在申请单户授权期间开始续租，回执未到不得预留，撤回后不重试', {timeout: 6000}, async t => {
    const f = setup(t), request = grant(ids[0]);
    const claim = 'claimManaged/' + request.roomId, renewal = 'renewRoom/' + request.roomId;
    f.held.add(claim);
    f.held.add(renewal);
    f.held.add('prepare/' + request.roomId);
    await f.dispatch(request);
    await until(t, () => f.requests.length === 1);
    f.release('reply/1');
    await until(t, () => f.commands.some(row => row.action === 'claimManaged'));
    f.collect(origin + 30_000);
    await until(t, () => f.commands.some(row => row.action === 'renewRoom'));
    f.release(claim);
    await drain();
    assert.deepEqual(f.commands.map(row => row.action), ['startRoom', 'claimManaged', 'renewRoom']);
    await f.revoke(f.commands[2]);
    f.release(renewal);
    await until(t, async () => (await f.status())[0].state === 'error');
    await drain();
    assert.equal(f.leases().length, 0);
    assert.equal(f.commands.filter(row => row.action === 'claimManaged').length, 1);
    assert.equal(f.commands.filter(row => row.action === 'prepare').length, 0);
    assert.equal(f.receipts(), 0);
  });

  test(company + ' 共用连接仍在等待，停托不等连接返回就能交还名额', {timeout: 5000}, async t => {
    const f = setup(t);
    f.held.add('catalog');
    for (const id of ids.slice(0, 3)) await f.dispatch(grant(id));
    await until(t, () => f.waiting('catalog') === 2);
    const stopped = f.stop(ids[0]);
    try {
      await drain();
      assert.equal((await f.status())[2].message.includes('排队'), false);
    } finally {
      f.release('catalog');
      await stopped;
    }
    await until(t, () => f.requests.length === 2);
    assert.deepEqual(f.requests.map(row => JSON.parse(row.input).广告户[0].本场消耗分), [1020, 1030]);
    assert.equal(f.receipts(), 0);
  });

  test(company + ' 单户复核跨过续租点，续租后重读并舍弃旧判断', {timeout: 6000}, async t => {
    const f = setup(t), request = single(ids[0]);
    const read = 'read/' + request.accountId, renewal = 'renewManaged/' + request.roomId;
    await f.dispatch(request);
    await until(t, () => f.requests.length === 1);
    f.held.add(read);
    f.held.add(renewal);
    f.held.add('prepare/' + request.roomId);
    f.release('reply/1');
    await until(t, () => f.waiting(read));
    f.collect(origin + 30_000, 100);
    await until(t, () => f.waiting(renewal));
    f.release(read);
    await drain();
    f.release(renewal);
    await drain();
    const [row] = await f.status();
    assert.equal(row.state, 'running', row.message);
    assert.match(row.message, /已更新/u);
    assert.equal(row.actions, 0);
    assert.deepEqual(f.commands.map(row => row.action), ['claimManaged', 'renewManaged']);
    assert.equal(f.receipts(), 0);
  });

  test(company + ' 累计相同时拒绝时间回退的快照和授权目录', t => {
    const f = setup(t), request = single(ids[0]);
    const reply = {text: JSON.stringify({action: 'pause', index: 1})};
    const inspect = view => inspectManaged(view, request, f.now() + 10);
    const before = inspect({...f.readState(), asOf: f.now() + 10});
    const review = after => reviewManagedDecision(reply, request, before, inspect(after));
    assert.equal(review({...f.readState(), asOf: f.now() + 10}).decision.target.enabled, false);
    assert.throws(() => review(f.readState()), {status: 409});
    f.directory(f.now() - 1);
    assert.throws(() => review({...f.readState(), asOf: f.now() + 10}), {status: 409});
  });
}
