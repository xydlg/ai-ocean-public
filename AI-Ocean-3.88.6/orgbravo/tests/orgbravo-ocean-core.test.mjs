import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';
import {writeInput} from '../src/orgbravo/operations-evidence.mjs';
import {operationsStore, writeReceipt} from '../src/orgbravo/operations-receipts.mjs';
import {devicePrincipal, normalizeDevices} from '../src/orgbravo/server-config.mjs';
import {createOrgbravoCore} from '../src/orgbravo/ocean-core.mjs';
import {OceanAccessError, OceanDeadlineError, oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {isTransientOceanRead} from '../src/orgbravo/ocean-transport.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const accountId = '101', roomId = '200', awemeId = 'offline';
const tokenHash = token => createHash('sha256').update(token).digest('hex');

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tdc-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const calls = [];
  const capture = ({request}) => {
    if (request.socketPath === socketPath) calls.push([request.method, request.path]);
  };
  const events = channel('http.client.request.created');
  const socketPath = join(directory, 'absent.sock');
  events.subscribe(capture);
  t.after(() => events.unsubscribe(capture));
  return {directory, calls, core: createOrgbravoCore({socketPath})};
}

test('中心拒绝旧授权目录、外部凭据、非法编号及已撤回的读取，核心缺失时不回退', async t => {
  const {core, calls} = await setup(t);
  for (const path of ['directory/..', oceanPaths.identity, oceanPaths.grants, oceanPaths.enterprise,
    oceanPaths.customer, oceanPaths.advertiser, 'v3.0/project/create/']) {
    await assert.rejects(core.get(path, {}), /白名单/u);
  }
  await assert.rejects(core.get(oceanPaths.rooms, {access_token: 'x'}), /鉴权/u);
  await assert.rejects(core.get(oceanPaths.rooms, {advertiser_id: Number.MAX_SAFE_INTEGER + 1}), /长整数/u);
  await assert.rejects(core.get(oceanPaths.rooms, {}, AbortSignal.abort()), OceanDeadlineError);
  const denied = new OceanAccessError();
  await assert.rejects(core.get(oceanPaths.rooms, {}, AbortSignal.abort(denied)), error => error === denied);
  await assert.rejects(core.write({signal: AbortSignal.timeout(1000)}, {requestId: '1', step: 0}), /步骤无效/u);
  assert.deepEqual(calls, []);
  await assert.rejects(core.readAccounts(AbortSignal.timeout(1000)), isTransientOceanRead);
  await assert.rejects(core.status());
  assert.deepEqual(calls, [['POST', '/read'], ['GET', '/status']]);
  assert.equal(core.readOceanExpiry(), null);
});

test('实际中心未取得核心目录时不报告控制权，设备无法提交新调控指令', async t => {
  const {core, calls, directory} = await setup(t);
  const token = randomUUID(), ids = [accountId];
  const ocean = createOcean({get: core.get, readAccounts: core.readAccounts, collectionAccountIds: ids});
  const app = await startCenter({directory, devices: [
    {id: 'operator', tokenHash: tokenHash(token), accountIds: ids, controlAccountIds: ids}],
    intervalMs: 60_000, ocean, collectionAccountIds: ids, write: core.write, canWrite: core.canWrite, creationHistoryOnly: true});
  try {
    await app.center.tick();
    const headers = {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'};
    const state = await fetch(app.url + '/api/state', {headers});
    assert.equal(state.status, 200);
    const view = await state.json();
    assert.equal(view.health.directoryReady, false);
    assert.deepEqual(view.controlAccountIds, []);
    const target = {accountId, roomId, edition: 'standard', id: '11', enabled: false};
    for (const request of [{action: 'prepare', target, requestId: '1', source: 'manual'},
      {action: 'creation', operation: 'review', accountId, roomId, edition: 'standard', requestId: '2'}]) {
      const reply = await fetch(app.url + '/api/control', {method: 'POST', headers, body: JSON.stringify(request)});
      assert.equal(reply.status, 403);
      await reply.body.cancel();
    }
    assert.deepEqual(calls, [['POST', '/read']]);
  } finally {
    await app.close();
  }
});

test('调控套接字断开后 SQLite 保留原户待核，重启和原请求复核均不重发', async t => {
  const {core, calls, directory} = await setup(t);
  const ids = [accountId], token = randomUUID();
  const devices = [{id: 'operator', tokenHash: tokenHash(token), accountIds: ids, controlAccountIds: ids}];
  const {byId} = normalizeDevices(devices, false);
  const deviceId = devicePrincipal(byId.get('operator'));
  const ocean = createOcean({get: core.get, readAccounts: core.readAccounts, collectionAccountIds: ids});
  const settings = {directory, devices, intervalMs: 60_000, ocean, collectionAccountIds: ids,
    write: core.write, canWrite: core.canWrite, creationHistoryOnly: true};
  const requestId = '12345678901234567890123456789012';
  const target = {accountId, roomId, edition: 'standard', id: '11', enabled: false};
  const plan = {target, identity: {...target, awemeId, projectId: target.id}, source: 'manual', layers: ['project'],
    parentRequired: false, before: {projectId: target.id, enabled: true, parentEnabled: null, related: []}};
  let app = await startCenter(settings);
  try {
    const store = operationsStore(app.db);
    const at = Date.now() - 20_000;
    store.reserve(requestId, deviceId, store.owner, plan, at, at + 90_000);
    assert.equal(store.claim(requestId, store.owner, at), true);
    assert.equal(store.send(requestId, store.owner, 0, at, at + 10_000), true);
    const command = writeInput(plan, 'project', AbortSignal.timeout(1_000));
    await assert.rejects(core.write(command, writeReceipt(plan, requestId, 1, null)), /回执待核/u);
    assert.equal(store.settle(requestId, 0, 'skipped', null), false);
    assert.equal(store.active(accountId).state, 'pending');
    await app.close();
    app = await startCenter(settings);
    const recovered = operationsStore(app.db);
    assert.equal(recovered.active(accountId).requestId, requestId);
    assert.equal(recovered.active(accountId).step, 1);
    const operations = createOperations({db: app.db, now: Date.now, snapshot: app.center.snapshot,
      refresh: app.center.refresh, readDetail: ocean.controlDetail, write: core.write, canWrite: core.canWrite,
      controlIdsFor: principal => [...byId.values()].filter(device => devicePrincipal(device) === principal)
        .flatMap(device => device.controlAccountIds)});
    try {
      for (const action of ['commit', 'review', 'commit']) {
        const body = action === 'commit' ? {action, requestId, confirmParentId: null} : {action, requestId};
        assert.equal((await operations.dispatch(deviceId, body)).state, 'pending');
      }
      await assert.rejects(operations.dispatch(deviceId,
        {action: 'prepare', requestId: '3', target, source: 'manual'}), {status: 503});
      assert.equal(recovered.active(accountId).state, 'pending');
      assert.deepEqual(calls.filter(([, path]) => path === '/control'), [['POST', '/control']]);
    } finally { await operations.close(); }
  } finally { await app.close(); }
});

test('生产配置检查拒绝创建授权和未接入的独立暂停', async t => {
  const {directory} = await setup(t);
  const path = join(directory, 'cfg.json');
  const grant = {grantId: randomUUID(), deviceId: 'operator', devicePrincipal: tokenHash(randomUUID()), roomId,
    accountId, edition: 'standard', awemeId, templateId: 'template', fingerprint: tokenHash(randomUUID()),
    maxBudgetFen: 100, maxBidFen: null, issuedAt: Date.now(), expiresAt: Date.now() + 60_000};
  await writeFile(path, JSON.stringify({directory, devices: [], port: 4300, creationGrants: [grant]}), {mode: 0o600});
  const server = join(import.meta.dirname, '../src/orgbravo/server.mjs');
  const check = () => promisify(execFile)(process.execPath, [server, '--check-config', path], {timeout: 5_000});
  await assert.rejects(check(), {code: 1, stderr: /未启用广告创建/u});
  const devices = [{id: 'operator', tokenHash: tokenHash(randomUUID()), accountIds: [accountId],
    controlAccountIds: [accountId], expiresAt: Date.now() + 60_000}];
  await writeFile(path, JSON.stringify({directory, devices, port: 4300, stopLossAccountIds: [accountId]}));
  await assert.rejects(check(), {code: 1, stderr: /暂不支持独立暂停/u});
});
