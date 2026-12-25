import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts} from '../orgbravo/scripts/orgbravo-demo-data.mjs';
import {callCenter, centerState} from '../orgbravo/src/orgbravo/client-center.mjs';
import {centerConnection, deviceScope} from '../orgbravo/src/orgbravo/client-config.mjs';
import {createCreationClient} from '../orgbravo/src/orgbravo/creation-client.mjs';
import {createLearning} from '../orgbravo/src/orgbravo/learning.mjs';
import {roomPlan} from '../orgbravo/src/orgbravo/room-plan.mjs';
import {startCreationCenter} from '../orgbravo/tests/orgbravo-creation-center-fixture.test.mjs';

test('整场创建在模板复查时失去历史许可，复用本次读取拦截提交且不留下待核请求', async t => {
  const center = await startCreationCenter(t, {policy: false});
  const {roomId, deviceId, now, admin, control} = center;
  const accountIds = demoAccounts.slice(0, 2).map(row => row.accountId);
  center.settings.collectionAccountIds = accountIds;
  for (const device of center.devices) {
    device.accountIds = accountIds;
    if (device.id === deviceId) device.controlAccountIds = accountIds;
  }
  await center.restart();
  assert.equal(new URL(center.url).hostname, '127.0.0.1');
  await control({action: 'workspace', domain: 'team', request: {action: 'save', version: 1, name: '离线核验',
    deviceId, expiresAt: null, viewIds: accountIds, controlIds: accountIds, managedIds: accountIds}}, 200, admin);
  const knowledge = request => control({action: 'workspace', domain: 'knowledge', request}, 200, admin);
  async function authorize(ids) {
    const {data: {operators, version}} = await knowledge({action: 'permissions'});
    const {confirmation} = operators.find(row => row.deviceId === deviceId);
    await knowledge({action: 'grant', version, deviceId, confirmation, accountIds: ids});
  }
  await authorize(accountIds);
  const connection = centerConnection(center.url, center.token);
  const lease = {roomId, accountIds, leaseId: '38248001'};
  const goals = {targetCostFen: 5000, targetOrders: 100};
  const grant = {...lease, ...goals, model: 'offline'};
  const calls = [];
  function send(body, signal) {
    calls.push(body.operation ?? body.request.action);
    return callCenter(connection, '/api/control', body, signal);
  }
  using local = new DatabaseSync(':memory:');
  const learning = createLearning({db: local, scope: deviceScope(connection, 'learning'), now, demo: false});
  async function readState(scope, signal) {
    calls.push(scope);
    const view = await centerState(connection, signal, scope);
    learning.observe(view);
    return view;
  }
  await send({action: 'workspace', domain: 'safety', request: {action: 'startRoom', ...lease, ...goals}}, t.signal);
  const dataDirectory = join(center.directory, 'client');
  await mkdir(dataDirectory, {mode: 0o700});
  const service = createCreationClient({now, readState, send, lifetime: t.signal, dataDirectory,
    scope: deviceScope(connection, 'creation')});
  try {
    const view = await readState(undefined, t.signal);
    const room = view.rooms.find(row => row.roomId === roomId);
    const request = body => learning.request(body, {view, signal: t.signal});
    const {settings} = await request({action: 'overview'});
    const {roomToken, updatedAt} = settings.find(row => row.roomId === roomId);
    await request({action: 'settings', roomId, roomToken, history: true, updatedAt});
    const templates = await service.roomTemplates(grant, view, t.signal);
    const plan = roomPlan(view, grant, now(), templates);
    const ticket = learning.begin({kind: 'managed', room, model: grant.model, ...goals, accountId: null,
      edition: 'mixed', input: plan.input});
    assert.ok(ticket.canReferencePatterns());
    ticket.checkReferences();
    const {template} = plan.decide({text: '{"action":"create","index":1}'});
    assert.equal(template.accountId, center.accountId);
    await authorize([]);
    calls.length = 0;
    let checked = false;
    await assert.rejects(service.createForRoom(grant, template, t.signal, latest => {
      checked = true;
      assert.equal(latest.health.knowledge.read, false);
      ticket.checkReferences();
    }), {status: 409});
    assert.ok(checked);
    assert.deepEqual(calls, [center.accountId, 'list']);
    assert.deepEqual(center.rows(), []);
    assert.deepEqual(service.running(), []);
    using ledger = new DatabaseSync(join(dataDirectory, 'creation.sqlite'), {readOnly: true});
    assert.equal(ledger.prepare('SELECT count(*) AS n FROM creation_request').get().n, 0);
  } finally {
    await service.close();
    await send({action: 'workspace', domain: 'safety', request: {action: 'stopRoom', ...lease}}, t.signal);
  }
});
