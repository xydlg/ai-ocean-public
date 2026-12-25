import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createIsolatedControl} from '../src/orgalpha/control-execution.mjs';
import {createOcean} from '../src/orgalpha/ocean.mjs';
import {createOrgalphaCore} from '../src/orgalpha/ocean-core.mjs';
import {createReadService, listenReadService} from '../src/orgalpha/read-service.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';
import {operationsStore} from '../src/orgalpha/operations-receipts.mjs';
import {devicePrincipal, normalizeDevices} from '../src/orgalpha/server-config.mjs';

const accountId = '28011', roomId = '28012', requestId = '28013';
const target = {roomId, accountId, edition: 'standard', id: '28014', enabled: false};

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'ddc-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const socketPath = join(root, 'api.sock');
  const calls = [];
  const ids = [accountId];
  const gateway = createReadService({collectionAccountIds: ids}, {
    socketPath: join(root, 'absent.sock'), snapshotPath: join(root, 'accounts.json'),
    enabled: true, ledgerPath: join(root, 'receipts.sqlite3'),
  });
  gateway.on('request', request => calls.push(request.url));
  await listenReadService(gateway, socketPath);
  t.after(() => new Promise(resolve => gateway.close(resolve)));
  const token = randomUUID();
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const devices = [{id: 'test28', tokenHash, accountIds: ids, controlAccountIds: ids}];
  const deviceId = devicePrincipal(normalizeDevices(devices, false).byId.get('test28'));
  const start = () => {
    const core = createOrgalphaCore({socketPath});
    const ocean = createOcean({get: core.get, readAccounts: core.readAccounts, collectionAccountIds: ids});
    return startCenter({directory: join(root, 'center'), devices, intervalMs: 60_000, ocean, collectionAccountIds: ids,
      write: core.write, canWrite: core.canWrite, creationHistoryOnly: true});
  };
  const headers = {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'};
  return {calls, start, headers, deviceId};
}

test('实际中心与只读网关联通后，设备配置调控户仍无法绕过网关准备或发送调控', async t => {
  const {start, calls, headers} = await setup(t);
  const app = await start();
  t.after(() => app.close());
  await app.center.tick();
  const response = await fetch(app.url + '/api/state', {headers, signal: AbortSignal.timeout(4000)});
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.equal(view.company, 'orgalpha');
  assert.equal(view.health.directoryReady, false);
  assert.deepEqual(view.controlAccountIds, []);
  const prepare = await fetch(app.url + '/api/control', {method: 'POST', headers, signal: AbortSignal.timeout(4000),
    body: JSON.stringify({action: 'prepare', target, requestId, source: 'manual'})});
  assert.equal(prepare.status, 403);
  await prepare.body.cancel();
  assert.deepEqual(calls, ['/read']);
});

test('中心在提交许可落盘后重启，只读网关下待核请求不重发', async t => {
  const {start, calls, deviceId} = await setup(t);
  let app = await start();
  t.after(() => app.close());
  const plan = {target, identity: {...target, awemeId: 'dd_local', projectId: target.id}, source: 'manual',
    layers: ['project'], parentRequired: false,
    before: {projectId: target.id, enabled: true, parentEnabled: null, related: []}};
  const store = operationsStore(app.db);
  const at = Date.now() - 20_000;
  store.reserve(requestId, deviceId, store.owner, plan, at, at + 90_000);
  assert.ok(store.claim(requestId, store.owner, at));
  assert.ok(store.send(requestId, store.owner, 0, at, at + 10_000));
  await app.close();
  app = await start();
  await app.center.tick();
  const next = operationsStore(app.db);
  assert.equal(next.active(accountId).requestId, requestId);
  assert.equal(next.active(accountId).step, 1);
  assert.equal(next.active(accountId).state, 'pending');
  assert.equal(next.settle(requestId, 0, 'skipped', null), false);
  assert.ok(calls.every(path => path === '/read'));
});

test('隔离执行器拒绝生产环境和未获本户授权的设备', async t => {
  const {start, deviceId} = await setup(t);
  const app = await start();
  const ids = new Map([[deviceId, [accountId]]]);
  const settings = {db: app.db, now: Date.now, snapshot: app.center.snapshot, refresh: app.center.refresh,
    allowedIdsFor: ids.get.bind(ids)};
  assert.throws(() => createIsolatedControl({...settings, environment: 'production'}), /隔离环境/);
  const control = createIsolatedControl({...settings, environment: 'isolated'});
  try {
    const grant = {...target, requestId, expiresAt: Date.now() + 10000};
    assert.throws(() => control.authorize('other', grant), {status: 403});
    assert.throws(() => control.authorize(deviceId, {...grant, accountId: '9999'}), {status: 403});
    assert.equal(operationsStore(app.db).active(accountId), undefined);
  } finally {
    await control.close();
    await app.close();
  }
});
