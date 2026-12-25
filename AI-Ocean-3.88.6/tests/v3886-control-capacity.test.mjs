import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {openGuard} from './v380-guard-safety-fixture.mjs';

const at = Date.now();
const accountId = '450', roomId = '451', awemeId = 'host', projectId = '540';
const planKey = Symbol.for('ai-ocean.readPlan');

function expand(f) {
  const detail = f.read();
  for (let i = 0; i < 800; i++) {
    const id = String(8_000 + i);
    detail.standard.push({...detail.standard[0], id, projectId: id, enabled: false, spendFen: 0, paid: 0});
  }
  f.set(detail);
  f.report({spendFen: 1000});
}

function scope(company, edition, size) {
  const rows = Array.from({length: size}, (_, i) => {
    const id = String(600 + i);
    const item = {id, enabled: true, awemeId};
    return edition === 'standard' ? {...item, projectId: id} : {...item, projectId, parentEnabled: true};
  });
  const detail = {standard: [], marketing: [], tasks: [], materials: [], partial: false, [edition]: rows};
  const account = {accountId, awemes: [{awemeId}], detail, detailAt: at, stale: false};
  const room = {roomId, anchorId: '452', accountIds: [accountId], awemeId, status: 'LIVING',
    startedAt: at - 60_000, endedAt: null, observedAt: at};
  return {account, target: {accountId, roomId, edition, id: rows[0].id, enabled: false},
    view: {company, version: '2.0', asOf: at, accounts: [account], rooms: [room]}};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {controlCapacityMessage, controlFits} = await load('control-capacity');
  const {planFor} = await load('control-evidence');
  const {createControl} = await load('control');
  const {operationPlan} = await load('operations-evidence');
  const {managedLimitMessage} = await load('managed');
  const {safetyTasks} = await import('../' + tenant + '/src/' + tenant + '/web/safety.js');

  test(tenant + ' 独立暂停授权后清单扩到九页，撤回授权并在工作台提示平台接管，不重发', async t => {
    const f = await openGuard(t, tenant, {trial: false});
    await f.funds(f.configure);
    assert.equal((await f.funds(f.grant)).grants[0].status, 'armed');
    expand(f);
    f.safety.tick();
    await f.safety.idle();
    const state = await f.list();
    assert.equal(state.grants[0].status, 'revoked');
    assert.equal(state.alerts[0].code, 'capacity');
    const [task] = safetyTasks(state, {state: f.snapshot('desk', [f.grant.accountId])});
    assert.equal(task.critical, true);
    assert.equal(task.title, '暂停核验容量不足');
    assert.ok(task.detail.includes(controlCapacityMessage));
    f.safety.tick();
    await f.safety.idle();
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
    assert.equal(f.read().standard[0].enabled, true);
  });

  test(tenant + ' 独立暂停已经触发、发送许可前清单扩张，保留触发原因并要求接管', async t => {
    const f = await openGuard(t, tenant, {trial: false});
    await f.funds(f.configure);
    await f.funds(f.grant);
    f.report({spendFen: 1000});
    f.safety.tick();
    assert.equal(f.db.prepare('SELECT status FROM td_safety_grant').get().status, 'checking');
    expand(f);
    await f.safety.idle();
    const state = await f.list();
    assert.equal(state.grants[0].status, 'skipped');
    assert.equal(state.alerts[0].code, 'stopLoss');
    assert.equal(state.alerts[0].detail, 'capacity');
    const [task] = safetyTasks(state, {state: f.snapshot('desk', [f.grant.accountId])});
    assert.equal(task.critical, true);
    assert.ok(task.detail.includes(controlCapacityMessage));
    assert.equal(f.db.prepare('SELECT sentAt FROM td_control_receipt').get().sentAt, null);
  });

  test(tenant + ' 手动暂停预演与确认之间清单扩张，提示接管且原号不可重发', async t => {
    const f = await openGuard(t, tenant, {trial: false});
    const {accountId, roomId, id, edition, enabled} = f.grant;
    const target = {accountId, roomId, id, edition, enabled};
    const submit = body => f.operations.dispatch('desk', {...body, requestId: '453'});
    assert.equal((await submit({action: 'prepare', source: 'manual', target})).state, 'prepared');
    expand(f);
    const commit = {action: 'commit', confirmParentId: null};
    const receipt = await submit(commit);
    assert.equal(receipt.state, 'failed');
    assert.equal(receipt.sentAt, null);
    assert.equal(receipt.notSubmitted, true);
    assert.ok(receipt.message.includes(controlCapacityMessage), receipt.message);
    assert.equal((await submit(commit)).state, 'failed');
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n, 0);
  });

  test(tenant + ' 写前核验按完整清单范围估算，包含账户复核，预演与实际暂停一致', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec('CREATE TABLE snapshots(device TEXT, accountId TEXT, data TEXT, PRIMARY KEY (device, accountId)) STRICT');
    const save = db.prepare('INSERT OR REPLACE INTO snapshots VALUES(?,?,?)');
    const load = db.prepare('SELECT data FROM snapshots WHERE device=? AND accountId=?');
    const preview = createControl({db, now: Date.now, snapshot(device, ids, account) {
      assert.ok(ids.includes(account));
      return JSON.parse(load.get(device, account).data);
    }});
    t.after(() => preview.close());
    assert.equal(controlFits(undefined), true);
    assert.equal(managedLimitMessage(controlCapacityMessage), controlCapacityMessage);
    assert.notEqual(managedLimitMessage(controlCapacityMessage + '附加文本'), controlCapacityMessage + '附加文本');
    for (const [edition, count, expected] of [
      ['standard', 800, true], ['standard', 801, false], ['marketing', 720, true],
      ['marketing', 780, false], ['marketing', 781, false],
    ]) {
      const {target, view} = scope(tenant, edition, count);
      const plan = () => operationPlan(view, target, 'manual', at);
      if (expected) {
        assert.equal(plan().before.enabled, true);
        continue;
      }
      const denied = {status: 422, message: controlCapacityMessage, publicMessage: controlCapacityMessage};
      assert.throws(plan, denied);
      assert.throws(() => operationPlan(view, target, 'safety', at), denied);
      save.run('owner', accountId, JSON.stringify(view));
      const result = await preview.dispatch('owner', [accountId], {...target, action: 'preview'});
      assert.equal(result.executable, false);
      assert.ok(result.message.includes(controlCapacityMessage), result.message);
    }
  });

  test(tenant + ' 筛选后不足一页仍核对原始页数、父项目和当前项目任务，保留无操作预演', () => {
    const {account, view, target} = scope(tenant, 'marketing', 1);
    for (const plan of [{marketing: 39}, {parents: 40}]) {
      assert.equal(controlFits(plan), false);
      account[planKey] = plan;
      assert.throws(() => planFor(view, target, at), {message: controlCapacityMessage});
      assert.deepEqual(planFor(view, {...target, enabled: true}, at).layers, []);
      assert.ok(!JSON.stringify(view).includes('readPlan'));
    }
    const unit = scope(tenant, 'standard', 1);
    unit.account[planKey] = {standard: 9};
    assert.throws(() => planFor(unit.view, unit.target, at), {message: controlCapacityMessage});
    unit.account[planKey] = {standard: 1, maxAudience: 40};
    assert.equal(controlFits(unit.account[planKey]), false);
    assert.equal(planFor(unit.view, unit.target, at).before.enabled, true);
    unit.account.detail.tasks = Array.from({length: 3901}, (_, i) =>
      ({id: String(8000 + i), projectId: unit.target.id, enabled: false}));
    assert.throws(() => planFor(unit.view, unit.target, at), {message: controlCapacityMessage});
    unit.account.detail.partial = true;
    assert.throws(() => planFor(unit.view, unit.target, at), /明细不完整/u);
  });
}
