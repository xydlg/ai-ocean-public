import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {openGuard} from './v380-guard-safety-fixture.mjs';

const pair = {accountId: '381', roomId: '382'};
const reason = '按原接管记录核查';
const takeover = {action: 'takeover', ...pair, reason};
const emergency = {action: 'emergency', reason};
const conflict = {status: 409};
const pause = {...pair, edition: 'standard', id: '383', enabled: false};
const prepare = requestId => ({action: 'prepare', source: 'manual', target: pause, requestId});
const commit = requestId => ({action: 'commit', confirmParentId: null, requestId});
const resume = ({eventId, version}) => ({action: 'resume', ...pair, eventId, version, reason});

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 存量接管记录升级时保留原场和风险状态，重复打开沿用原事件编号和版本', async t => {
    const {safetyStore} = await import('../' + tenant + '/src/' + tenant + '/safety-store.mjs');
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE td_safety_block (
      accountId TEXT PRIMARY KEY, roomId TEXT, code TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT
    ) STRICT;
    INSERT INTO td_safety_block VALUES ('381','382','takeover',1234,'unavailable'),('385',NULL,'emergency',1234,'pending');`);
    const previous = db.prepare('SELECT * FROM td_safety_block ORDER BY accountId').all();
    const open = () => {
      const store = safetyStore({db});
      return previous.map(row => store.block(row.accountId));
    };
    const upgraded = open();
    for (const [i, row] of upgraded.entries()) {
      assert.match(row.eventId, /^[0-9a-f]{32}$/u);
      assert.deepEqual({...row}, {...previous[i], eventId: row.eventId, version: 1, batchId: null});
    }
    assert.notEqual(upgraded[0].eventId, upgraded[1].eventId);
    assert.deepEqual(open(), upgraded);
  });

  test(tenant + ' 两位管理员同毫秒紧停两次，批次按户追踪，旧确认、重复解除和错场均无效', async t => {
    const f = await openGuard(t, tenant);
    const rights = f.rights.get('admin');
    const ids = [pair.accountId, '385'];
    Object.assign(rights, {adminAccountIds: ids, accountIds: ids});
    f.rights.set('supervisor', {...rights, operatorId: 'supervisor'});
    const admin = body => f.safety.dispatch('admin', body);
    const stop = () => f.safety.dispatch('supervisor', emergency);
    const active = async () => (await admin({action: 'list'})).alerts.find(row => row.accountId === pair.accountId);
    const first = (await admin(takeover)).alerts[0];
    const one = (await stop()).alerts;
    const two = (await stop()).alerts;
    assert.equal(one.length, ids.length);
    assert.equal(two.length, ids.length);
    assert.equal(first.at, one[0].at);
    assert.equal(first.at, two[0].at);
    assert.equal(new Set([first, ...one, ...two].map(row => row.eventId)).size, 5);
    assert.ok(one[0].batchId && two[0].batchId && one[0].batchId !== two[0].batchId);
    for (const rows of [one, two]) assert.equal(rows[0].batchId, rows[1].batchId);
    const current = await active();
    assert.equal(current.version, first.version + 2);
    assert.deepEqual([current.code, current.roomId], ['emergency', pair.roomId]);
    f.safety.recoverStartup();
    for (const body of [{...takeover, action: 'resume'}, resume(first), resume(one.find(row => row.accountId === pair.accountId)),
      {...resume(current), version: current.version - 1}, {...resume(current), roomId: '399'},
      {...resume(current), eventId: first.eventId}, {...resume(current), accountId: '385'}]) {
      await assert.rejects(admin(body), conflict);
      assert.deepEqual(await active(), current);
    }
    const result = await admin(resume(current));
    assert.deepEqual(result.alerts.map(row => row.accountId), ['385']);
    const audit = result.audit.filter(row => row.eventId === current.eventId);
    assert.deepEqual(audit.map(row => row.action), ['resume', 'emergency']);
    assert.ok(audit.every(row => row.batchId === current.batchId && row.version === current.version));
    await assert.rejects(admin(resume(current)), conflict);
    const next = (await admin({...takeover, roomId: '399'})).alerts.find(row => row.accountId === pair.accountId);
    assert.equal(next.version, current.version + 1);
    assert.notEqual(next.eventId, current.eventId);
    await assert.rejects(admin({...resume(current), roomId: '399'}), conflict);
    assert.deepEqual(await active(), next);
    const [log] = f.db.prepare("SELECT evidence FROM td_safety_event WHERE action='resume'").all();
    assert.deepEqual(JSON.parse(log.evidence), {eventId: current.eventId, version: current.version, batchId: current.batchId});
    assert.deepEqual(f.writes(), []);
  });

  test(tenant + ' 独立暂停正在回读时两次紧停，旧回读收尾不得改写新紧停及其批次', async t => {
    const f = await openGuard(t, tenant);
    await f.funds(f.configure);
    await f.funds(f.grant);
    f.report({spendFen: f.grant.limitFen});
    f.safety.tick();
    const admin = body => f.safety.dispatch('admin', body);
    const first = admin(emergency), latest = admin(emergency);
    const [one] = (await first).alerts, [two] = (await latest).alerts;
    assert.notEqual(one.eventId, two.eventId);
    assert.equal(two.version, one.version + 1);
    assert.notEqual(two.batchId, one.batchId);
    assert.equal(two.detail, 'unavailable');
    await f.safety.idle();
    const {alerts: [current], grants: [grant]} = await admin({action: 'list'});
    assert.equal(current.eventId, two.eventId);
    assert.equal(current.detail, two.detail);
    assert.ok(grant.requestId && grant.unsent);
    await assert.rejects(admin(resume(one)), conflict);
    assert.deepEqual(f.writes(), []);
  });

  for (const advanceMs of [25_000, 26_000, 30_000, 85_000, 85_001]) {
    test(tenant + ' 最短授权在第 ' + advanceMs + ' 毫秒越线，严格保留提交及回读时间', async t => {
      const f = await openGuard(t, tenant);
      await f.funds(f.configure);
      await assert.rejects(f.funds({...f.grant, durationMinutes: 1}), {status: 400});
      const rights = f.rights.get('desk');
      rights.expiresAt = f.now() + 119_999;
      await assert.rejects(f.funds(f.grant), conflict);
      delete rights.expiresAt;
      const [grant] = (await f.funds({...f.grant, durationMinutes: 2})).grants;
      assert.equal(grant.fullWindowUntil, grant.createdAt + 60_000);
      assert.equal(grant.triggerUntil, grant.createdAt + 85_000);
      assert.equal(grant.expiresAt, grant.createdAt + 120_000);
      f.report({spendFen: f.grant.limitFen, advanceMs});
      f.safety.patrol();
      await f.safety.idle();
      f.safety.tick();
      await f.safety.idle();
      const entered = advanceMs <= 85_000;
      const [result] = (await f.list()).grants;
      assert.equal(result.status, entered ? 'verified' : 'skipped');
      assert.equal(result.unsent, !entered);
      assert.equal(!!result.requestId, entered);
      assert.equal(f.writes().length, Number(entered));
      assert.equal(f.read().standard[0].enabled, !entered);
    });
  }

  for (const kind of ['回读超时', '网关取消', '取消记录丢失']) {
    test(tenant + ' ' + kind + '后按原步骤凭证决定能否明确重授，旧编号不复用', async t => {
      const f = await openGuard(t, tenant, {deliveryMs: kind === '回读超时' ? 0 : 10_000});
      await f.funds(f.configure);
      const [grant] = (await f.funds(f.grant)).grants;
      f.report({spendFen: f.grant.limitFen});
      f.safety.tick();
      if (kind === '回读超时') f.advance(25_000);
      await f.safety.idle();
      const {grants: [closed], alerts: [block]} = await f.list();
      assert.equal(closed.status, 'skipped');
      assert.equal(closed.unsent, true);
      assert.ok(closed.requestId);
      const proof = f.db.prepare('SELECT * FROM td_control_step WHERE requestId=?').get(closed.requestId);
      assert.equal(proof.state, kind === '回读超时' ? 'unused' : 'cancelled');
      assert.equal(proof.gatewaySentAt, null);
      assert.deepEqual(f.writes(), []);
      await f.safety.dispatch('admin', resume(block));
      assert.ok((await f.funds(f.configure)).grants.every(row => row.status !== 'armed'));
      const renewed = {...f.grant, limitFen: f.grant.limitFen + 100};
      if (kind === '取消记录丢失') {
        f.db.prepare('DELETE FROM td_control_step WHERE requestId=?').run(closed.requestId);
        assert.equal((await f.list()).grants[0].unsent, false);
        await assert.rejects(f.funds(renewed), conflict);
      } else {
        const [next] = (await f.funds(renewed)).grants;
        assert.notEqual(next.grantId, grant.grantId);
        assert.equal(next.status, 'armed');
        assert.equal(next.requestId, null);
      }
      assert.deepEqual(f.writes(), []);
      assert.equal(f.read().standard[0].enabled, true);
    });
  }

  test(tenant + ' 最晚时点派发后授权到期，迟到的核实只能按原号结案，原对象不可再授权', async t => {
    const f = await openGuard(t, tenant);
    const admin = body => f.safety.dispatch('admin', body);
    await f.funds(f.configure);
    const [grant] = (await f.funds({...f.grant, durationMinutes: 2})).grants;
    f.report({spendFen: f.grant.limitFen, advanceMs: 85_000});
    f.safety.patrol();
    const pending = f.db.prepare("SELECT * FROM td_control_receipt WHERE state='pending'");
    for (let i = 0; !pending.get() && i < 50; i++) await Promise.resolve();
    const row = pending.get();
    assert.equal(row.sentAt, grant.triggerUntil);
    assert.equal(f.writes().length, 1);
    f.advance(35_001);
    f.safety.tick();
    await f.safety.idle();
    const {grants: [locked], pending: [waiting], alerts} = await admin({action: 'list'});
    assert.equal(locked.unsent, false);
    assert.equal(locked.status, 'pending');
    assert.equal(waiting.requestId, row.requestId);
    const block = alerts.find(alert => alert.eventId);
    await assert.rejects(admin(resume(block)), conflict);
    const {requestId} = row;
    const [review] = (await admin({action: 'inspect', requestId})).pending;
    assert.ok(review.observedAt > grant.expiresAt);
    assert.equal(review.outcome, 'verified');
    const closed = await admin({action: 'resolve', requestId, reviewId: review.reviewId, reason});
    assert.deepEqual(closed.pending, []);
    assert.equal(closed.grants[0].status, 'verified');
    assert.equal(closed.grants[0].unsent, false);
    await admin(resume(block));
    const detail = f.read();
    assert.equal(detail.standard[0].enabled, false);
    detail.standard[0].enabled = true;
    f.set(detail);
    f.report();
    await f.funds(f.configure);
    await assert.rejects(f.funds({...f.grant, limitFen: 1500}), conflict);
    assert.equal(f.writes().length, 1);
  });

  test(tenant + ' 下播与越线同时发生时只核查原对象，不再发暂停', async t => {
    const f = await openGuard(t, tenant);
    await f.funds(f.configure);
    await f.funds({...f.grant, durationMinutes: 2});
    f.report({spendFen: f.grant.limitFen, advanceMs: 30_000, ended: true});
    f.safety.patrol();
    await f.safety.idle();
    const {grants: [closed], alerts: [alert]} = await f.list();
    assert.equal(closed.status, 'revoked');
    assert.equal(closed.unsent, true);
    assert.equal(closed.requestId, null);
    assert.equal(alert.code, 'ended');
    assert.equal(alert.objects[0].status, 'enabled');
    assert.deepEqual(f.writes(), []);
  });

  test(tenant + ' 手动暂停取消、过期、回读不符保留原保护，同对象真正提交时才撤销', async t => {
    const f = await openGuard(t, tenant);
    const send = body => f.operations.dispatch('desk', body);
    await f.funds(f.configure);
    const [grant] = (await f.funds(f.grant)).grants;
    assert.equal((await send(prepare('471'))).state, 'prepared');
    assert.equal((await send({action: 'cancel', requestId: '471'})).state, 'cancelled');
    assert.deepEqual((await f.list()).grants, [grant]);
    await send(prepare('472'));
    f.advance(90_000);
    f.safety.tick();
    assert.equal((await send(commit('472'))).state, 'expired');
    f.report();
    await send(prepare('473'));
    const detail = f.read();
    detail.standard[0].enabled = false;
    f.set(detail);
    assert.equal((await send(commit('473'))).state, 'failed');
    const cancelled = f.db.prepare("SELECT state,sentAt FROM td_control_receipt WHERE requestId='473'").get();
    assert.deepEqual({...cancelled}, {state: 'skipped', sentAt: null});
    assert.deepEqual((await f.list()).grants, [grant]);
    assert.deepEqual(f.writes(), []);
    detail.standard[0].enabled = true;
    f.set(detail);
    await send(prepare('474'));
    assert.equal((await send(commit('474'))).state, 'verified');
    const state = await f.list();
    assert.equal(state.grants[0].status, 'revoked');
    assert.equal(state.alerts[0].code, 'manual');
    assert.equal(state.audit.filter(row => row.action === 'manual').length, 1);
    assert.equal(f.writes().length, 1);
    assert.equal(f.read().standard[0].enabled, false);
  });

  test(tenant + ' 父项目联动暂停仅在正式提交时撤回子任务保护，不改任务开关和预算', async t => {
    const f = await openGuard(t, tenant);
    const task = {id: '390', projectId: pause.id, budgetFen: 10_000, budgetMode: 'BUDGET_MODE_SET',
      enabled: true, spendFen: 25, paid: 1, status: 'ADJUSTING', reasons: ['ENABLE']};
    const detail = f.read();
    detail.tasks = [task];
    f.set(detail);
    f.report();
    await f.funds(f.configure);
    const [grant] = (await f.funds({...f.grant, edition: 'task', id: task.id, budgetFen: task.budgetFen})).grants;
    const send = body => f.operations.dispatch('desk', body);
    await send(prepare('476'));
    assert.deepEqual((await f.list()).grants, [grant]);
    assert.equal((await send({action: 'cancel', requestId: '476'})).state, 'cancelled');
    assert.deepEqual((await f.list()).grants, [grant]);
    assert.deepEqual(f.writes(), []);
    await send(prepare('477'));
    assert.equal((await send(commit('477'))).state, 'verified');
    assert.equal((await f.list()).grants[0].status, 'revoked');
    assert.equal(f.writes().length, 1);
    assert.equal(f.read().standard[0].enabled, false);
    assert.deepEqual(f.read().tasks, [task]);
  });

  test(tenant + ' 整场先达风险线保留独立授权，后达本户止损线时取消未发预备并只暂停一次', async t => {
    const f = await openGuard(t, tenant);
    await f.funds({...f.configure, roomLimitFen: 500});
    const [grant] = (await f.funds(f.grant)).grants;
    f.report({spendFen: 500});
    f.safety.tick();
    await f.safety.idle();
    const {alerts: [alert], grants: [current]} = await f.list();
    assert.deepEqual([alert.code, alert.detail], ['roomLimit', 'protected']);
    assert.deepEqual(current, grant);
    assert.ok(f.safety.monitoredAccounts(f.now()).has(pair.accountId));
    await assert.rejects(f.safety.dispatch('admin', resume(alert)), conflict);
    assert.deepEqual(f.writes(), []);
    await f.operations.dispatch('desk', prepare('475'));
    f.report({spendFen: f.grant.limitFen});
    f.safety.patrol();
    await f.safety.idle();
    f.safety.tick();
    await f.safety.idle();
    const state = await f.list();
    assert.equal(state.grants[0].status, 'verified');
    assert.equal(state.alerts[0].detail, 'verified');
    assert.equal(state.alerts[0].version, alert.version + 1);
    assert.equal((await f.operations.dispatch('desk', commit('475'))).state, 'cancelled');
    assert.equal(f.writes().length, 1);
    assert.equal(f.writes()[0].evidence.source, 'safety');
    assert.equal(f.read().standard[0].enabled, false);
  });
}
