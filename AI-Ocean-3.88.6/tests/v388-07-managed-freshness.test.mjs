import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as drain} from 'node:timers/promises';
import {managedWorkspace} from './v384-managed-workspace.mjs';

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {assertRoomCurrent, ExpiredEvidence, inspectRoom, roomIdentity} = await load('room-managed');
  const {centerAccountAction, preflightManaged} = await load('client-center');
  const {createCenter} = await load('center');
  const {createManaged} = await load('managed');
  const {createSafety} = await load('safety');

  function pending(f) {
    const roomSummary = f.view();
    const [room] = roomSummary.rooms;
    const {roomId, accountIds} = room;
    const grant = {roomId, accountIds, model: 'local-sqlite', targetCostFen: 2000, targetOrders: 30};
    return {grant, identity: roomIdentity(room), controller: new AbortController(), roomSummary};
  }

  test(company + ' 自主托管只在传输中跨过配置有效期，拒绝旧判断且不重复预热', async t => {
    const f = await managedWorkspace(t, company, {detailAge: 70_000});
    const job = pending(f), view = job.roomSummary;
    const {grant, identity} = job;
    grant.growth = {autonomous: true, expiresAt: f.origin + 600_000};
    const current = () => assertRoomCurrent(view, grant, identity, f.now());
    f.collect(49_999);
    assert.doesNotThrow(current);
    f.collect(50_000);
    assert.throws(current, ExpiredEvidence);
    const attempts = [];
    const inspect = () => inspectRoom({readState: f.view, now: f.now, refreshRoom(ids, signal) {
      attempts.push(ids);
      return centerAccountAction(null, '/api/refresh', ids, signal);
    }}, job);
    assert.equal(await inspect(), null);
    assert.deepEqual(attempts, []);
    assert.equal(job.roomWait.code, 'expired');
    assert.equal(job.roomWait.nextAt, f.now() + 5000);
    assert.equal(view.accounts[0].detailAt, f.origin - 70_000);
    view.controlAccountIds = [];
    assert.throws(current, {status: 403});
    assert.deepEqual(f.commands, []);
  });

  test(company + ' 首轮预热服务不可用时保留等待和退避，后台更新后独立重读', async t => {
    const f = await managedWorkspace(t, company, {detailAge: 120_000});
    const job = pending(f), attempts = [];
    const inspect = () => inspectRoom({readState: f.view, now: f.now, refreshRoom(ids, signal) {
      attempts.push(ids);
      return centerAccountAction(null, '/api/refresh', ids, signal);
    }}, job);
    assert.equal(await inspect(), null);
    assert.equal(job.roomWait.code, 'detail');
    assert.equal(job.roomWait.deadline, f.origin + 180_000);
    assert.equal(job.roomWait.nextAt, f.origin + 5000);
    f.collect(5000);
    assert.equal(await inspect(), null);
    assert.equal(job.roomWait.nextAt, f.origin + 15_000);
    f.collect(15_000, {age: 0});
    const ready = await inspect();
    assert.equal(ready.readyUntil, f.now() + 120_000);
    assert.equal(job.roomWait, null);
    assert.deepEqual(attempts, [job.grant.accountIds]);
    assert.deepEqual(f.commands, []);
  });

  test(company + ' 首轮预热被中心拒绝授权时立即中止', async t => {
    const f = await managedWorkspace(t, company, {detailAge: 120_000});
    const job = pending(f);
    const db = new DatabaseSync(':memory:');
    const center = createCenter({db, now: f.now});
    t.after(async () => { await center.close(); db.close(); });
    await assert.rejects(inspectRoom({readState: f.view, now: f.now,
      refreshRoom: ids => center.refresh('desk', [], ids, {coalesce: true})}, job), {status: 403});
    assert.deepEqual(f.commands, []);
  });

  for (const elapsed of [10_000, 29_999, 30_000, 50_000]) {
    test(company + ' 模型发送前等待 ' + elapsed + ' 毫秒，原配置满 100 秒不再发起分析，补采失败不申请子租约', async t => {
      const f = await managedWorkspace(t, company, {detailAge: 70_000});
      const {grant} = pending(f), {accountIds} = grant;
      const db = new DatabaseSync(':memory:');
      const safety = createSafety({db, now: f.now, snapshot: f.view, readDetail: () => f.view().accounts[0].detail,
        scopeFor: operatorId => ({operatorId, accountIds, controlAccountIds: accountIds, managedAccountIds: accountIds})});
      const evaluate = db.prepare(`SELECT json_object('action','pause','index',value->>'序号') AS text
        FROM json_each(?,'$.广告户[0].当日广告') WHERE value->>'已开启'=1 LIMIT 1`);
      const commands = [], calls = [], refreshes = [];
      const manager = createManaged({now: f.now, lifetime: t.signal, readState: f.view,
        async send({request}, signal) {
          signal.throwIfAborted();
          commands.push(request.action);
          return {ok: true, data: await safety.dispatch('desk', request)};
        },
        async chat({input, beforeSend, signal}) {
          f.collect(elapsed, {age: 70_000 + elapsed});
          await beforeSend(signal);
          calls.push(f.now());
          return {...evaluate.get(input)};
        },
        preflight(id, previous, signal, probe) {
          refreshes.push(id);
          return preflightManaged(null, id, previous, f.now, signal, probe);
        }});
      t.after(async () => { await manager.close(); await safety.close(); db.close(); });
      await manager.dispatch({...grant, action: 'start'}, t.signal);
      await drain();
      const {sessions: [row]} = await manager.dispatch({action: 'status'}, t.signal);
      assert.equal(row.state, 'running', row.message);
      assert.equal(row.decisionStatus.phase, 'waiting');
      assert.equal(row.decisionStatus.lastDecisionAt, null);
      assert.equal(row.decisionStatus.deadlineAt, f.origin + 300_000);
      assert.ok(row.nextAt >= f.origin + 120_000);
      assert.equal(row.actions, 0);
      assert.deepEqual(calls, elapsed < 30_000 ? [f.now()] : []);
      assert.deepEqual(refreshes, elapsed < 30_000 ? accountIds : []);
      assert.deepEqual(commands.filter(action => action !== 'renewRoom'), ['startRoom']);
    });
  }
}

test('企业甲自主托管状态查询收到传输中过期的在播摘要只等待，撤权仍立即停止', async t => {
  const {openGuard} = await import('./v380-guard-safety-fixture.mjs');
  const {createManaged} = await import('../orgalpha/src/orgalpha/managed.mjs');
  let manager;
  t.after(async () => manager?.close());
  const f = await openGuard(t, 'orgalpha', {growth: true, trial: false});
  const {policyVersion, settingsVersion} = f.projectPolicy;
  const accountIds = ['381'], roomId = '382';
  f.advance(80_000);
  const state = {...f.snapshot('desk', accountIds), controlAccountIds: accountIds};
  const scope = {state, visible: new Map([[roomId, state.rooms[0]]]), controls: new Set(accountIds)};
  const growth = {autonomous: true, mode: 'shadow', allowBid: true, allowRate: false, allowEnable: false,
    maxRoomSpendFen: 90_000, maxAccountRiskFen: 60_000, maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000,
    maxAccountIncreaseFen: 4000, expiresAt: f.now() + 600_000, plannedEndAt: f.now() + 900_000,
    policyVersion, settingsVersion};
  manager = createManaged({now: f.now, lifetime: t.signal, readState: () => state,
    send: async ({request}) => ({ok: true, data: await f.funds(request)})});
  await manager.dispatch({action: 'start', roomId, accountIds, growth, model: 'local-sqlite',
    targetCostFen: 1000, targetOrders: 100}, t.signal);
  await drain();
  f.report({advanceMs: 40_000});
  const [row] = manager.activeRooms(scope);
  assert.equal(row?.decisionStatus.phase, 'waiting');
  assert.equal(row.decisionStatus.lastDecisionAt, null);
  assert.equal(row.actions, 0);
  scope.controls.clear();
  assert.deepEqual(manager.activeRooms(scope), []);
  assert.deepEqual(f.writes(), []);
});
