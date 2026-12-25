import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {callCenter, centerState} from '../src/orgbravo/client-center.mjs';
import {centerConnection, deviceScope} from '../src/orgbravo/client-config.mjs';
import {createCreationClient} from '../src/orgbravo/creation-client.mjs';
import {roomPlan} from '../src/orgbravo/room-plan.mjs';
import {startCreationCenter} from './orgbravo-creation-center-fixture.test.mjs';

async function setup(t) {
  const f = await startCreationCenter(t, {policy: false});
  const {roomId, accountId, now} = f;
  const accountIds = demoAccounts.slice(0, 2).map(row => row.accountId);
  f.settings.collectionAccountIds = accountIds;
  for (const device of f.devices) {
    device.accountIds = accountIds;
    if (device.id === f.deviceId) device.controlAccountIds = accountIds;
  }
  await f.restart();
  await f.control({action: 'workspace', domain: 'team', request: {action: 'save', version: 1, name: '测试投手',
    deviceId: f.deviceId, expiresAt: null, viewIds: accountIds, controlIds: accountIds, managedIds: accountIds}}, 200, f.admin);
  const connection = centerConnection(f.url, f.token);
  const signal = AbortSignal.timeout(30_000);
  const send = (body, active) => callCenter(connection, '/api/control', body, active);
  const readState = (scope, active) => centerState(connection, active, scope);
  const dataDirectory = join(f.directory, 'client');
  await mkdir(dataDirectory, {mode: 0o700});
  const open = () => {
    const service = createCreationClient({now, readState, send, lifetime: signal, dataDirectory,
      scope: deviceScope(connection, 'creation')});
    t.after(() => service.close());
    return service;
  };
  const lease = {roomId, accountIds, leaseId: '701209'};
  const goals = {targetCostFen: 5000, targetOrders: 100};
  const grant = {...lease, ...goals, model: 'local-creation'};
  const session = (action, extra) => send({action: 'workspace', domain: 'safety', request: {action, ...lease, ...extra}}, signal);
  await session('startRoom', goals);
  const view = await readState(undefined, signal);
  const service = open();
  const templates = await service.roomTemplates(grant, view, signal);
  assert.deepEqual(templates.map(row => [row.accountId, row.edition, row.templateId]),
    [[accountId, 'standard', f.template.templateId]]);
  const plan = roomPlan(view, grant, now(), templates);
  assert.deepEqual(JSON.parse(plan.input).已授权模板.map(row => row.广告户序号), [2]);
  const {template} = plan.decide({text: '{"action":"create","index":1}'});
  return {f, grant, signal, view, service, open, session, template};
}

test('整场两户仅用已授权的协投户模板，单次关闭创建与回读共用原任务，重启后可查', async t => {
  const {f, grant, signal, view, service, open, session, template} = await setup(t);
  const results = await Promise.allSettled([service.createForRoom(grant, template, signal),
    service.createForRoom(grant, template, signal)]);
  const completed = results.filter(result => result.status === 'fulfilled');
  assert.equal(completed.length, 1, results.map(result => result.reason?.message).join(' '));
  const row = completed[0].value;
  assert.equal(row.state, 'verified');
  assert.equal(row.enabled, false);
  assert.deepEqual(f.rows().map(item => [item.id, item.account, item.enabled]), [[row.projectId, f.accountId, 0]]);
  assert.deepEqual(service.running(), []);
  assert.deepEqual(await service.roomTemplates(grant, view, signal), []);
  const plan = f.app.db.prepare('SELECT plan FROM td_control_receipt WHERE requestId=?').get(row.requestId);
  assert.equal(JSON.parse(plan.plan).roomLeaseId, grant.leaseId);
  const request = {action: 'creation', operation: 'create', roomId: grant.roomId, roomLeaseId: grant.leaseId,
    accountId: f.accountId, requestId: row.requestId, edition: template.edition, templateId: template.templateId,
    fingerprint: template.fingerprint};
  assert.equal((await f.control(request)).projectId, row.projectId);
  await f.control({...request, roomLeaseId: '712'}, 409);
  await session('stopRoom');
  await service.close();
  const restarted = open();
  const saved = await restarted.dispatch({action: 'status', roomId: grant.roomId, accountId: f.accountId,
    edition: template.edition, requestId: row.requestId}, signal);
  assert.deepEqual(saved, row);
  assert.equal(f.rows().length, 1);
});

test('跨户、修改模板和失效的整场授权均不能新建', async t => {
  const {f, grant, signal, view, service, session, template} = await setup(t);
  assert.deepEqual(await service.roomTemplates({...grant, accountIds: [f.accountId]}, view, signal), []);
  assert.deepEqual(await service.roomTemplates({...grant, leaseId: '912'}, view, signal), []);
  for (const patch of [{accountId: grant.accountIds[0]}, {edition: 'marketing'}, {budgetFen: 1}, {fingerprint: '0'.repeat(64)}]) {
    await assert.rejects(service.createForRoom(grant, {...template, ...patch}, signal), {status: 409});
  }
  await session('stopRoom');
  assert.deepEqual(await service.roomTemplates(grant, view, signal), []);
  await assert.rejects(service.createForRoom(grant, template, signal), {status: 409});
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(service.running(), []);
});

test('已提交后停止整场托管，重启客户端只按原请求回读，不能再次新建', async t => {
  const {f, grant, signal, service, session, open, template} = await setup(t);
  const gate = Promise.withResolvers();
  f.state.readWait = gate.promise;
  let pending;
  const result = assert.rejects(service.createForRoom(grant, template, signal), error => {
    pending = error.receipt;
    return pending?.state === 'pending';
  });
  try {
    while (!f.state.calls.includes('readLayer')) await delay(10, null, {signal});
    assert.equal(f.rows().length, 1);
    await session('stopRoom');
  } finally { gate.resolve(); }
  await result;
  await service.close();
  const restarted = open();
  await assert.rejects(restarted.createForRoom(grant, template, signal), {status: 409});
  const row = await restarted.dispatch({action: 'review', roomId: grant.roomId, accountId: template.accountId,
    edition: template.edition, requestId: pending.requestId}, signal);
  assert.equal(row.state, 'verified');
  assert.equal(row.enabled, false);
  assert.deepEqual(f.rows().map(item => item.id), [row.projectId]);
  assert.equal(f.state.calls.filter(action => action === 'createLayer').length, 1);
});
