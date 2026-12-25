import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
  const {startCenter} = await load('server');
  const {createOcean} = await load('ocean');
  const {oceanPaths} = await load('ocean-data');
  const {createClientWorkspace} = await load('client-workspace');
  const {callCenter} = await load('client-center');
  const {startDemoSources, demoAccounts} = await import(`../${tenant}/scripts/${tenant}-demo-data.mjs`);
  const accountIds = demoAccounts.map(row => row.accountId);
  const names = demoAccounts.map(row => row.name);

  async function open(t, maintenanceEnabled, extraIds = []) {
    const candidates = [...accountIds, ...extraIds];
    const directory = await mkdtemp(join(tmpdir(), 'catalog-' + tenant + '-'));
    const paths = [];
    let revoke = false;
    const source = await startDemoSources({now: Date.now, openedAt: Date.now(), observe(path) {
      paths.push(path);
      if (revoke && path === oceanPaths.grants) service.replaceDevices(devices.filter(row => row.id !== 'admin'));
    }});
    let service, business, closing;
    const disconnect = () => closing ??= source.close();
    t.after(async () => {
      await service?.close();
      await disconnect();
      await rm(directory, {recursive: true, force: true});
    });
    const tokens = {admin: randomUUID(), operator: randomUUID()};
    const devices = Object.entries(tokens).map(([id, token]) =>
      ({id, accountIds: candidates, tokenHash: createHash('sha256').update(token).digest('hex')}));
    async function start() {
      await service?.close();
      const ocean = createOcean({collectionAccountIds: candidates, businessAccountIds: () => [...business.ids()],
        scopeVersion: () => business.version(), async get(path, params, signal) {
          const url = new URL(path, source.url);
          url.searchParams.set('params', JSON.stringify(params));
          const response = await fetch(url, {signal, redirect: 'error'});
          assert.ok(response.ok);
          return response.json();
        }});
      service = await startCenter({directory, devices, adminDeviceIds: ['admin'], collectionAccountIds: candidates,
        liveSelection: true, maintenanceEnabled, bindBusiness: value => { business = value; }, ocean, intervalMs: 3_600_000});
      await service.center.tick();
      assert.equal(service.center.health().directoryReady, true);
      paths.length = 0;
    }
    await start();
    const connection = id => ({url: service.url, token: tokens[id]});
    async function catalog(id) {
      const client = createClientWorkspace({connection: connection(id)});
      const {data} = await client.dispatch({domain: 'selection', request: {action: 'catalog'}}, AbortSignal.timeout(5000), {});
      return data;
    }
    const state = id => callCenter(connection(id), '/api/state', undefined, AbortSignal.timeout(5000), 'summary');
    return {catalog, paths, state, start, disconnect, service, connection, revokeOnRead() { revoke = true; }};
  }

  test(tenant + ' 空库首次读取候选目录按名称可搜，并发与重启不重复读取，业务范围保持为空', async t => {
    const {catalog, paths, state, start} = await open(t);
    await assert.rejects(catalog('operator'), {status: 403});
    assert.deepEqual(paths, []);
    const result = await Promise.all(Array.from({length: 4}, () => catalog('admin')));
    for (const {accounts, version, entries} of result) {
      assert.deepEqual(accounts.map(row => row.name), names);
      assert.deepEqual(accounts.map(row => row.accountId), accountIds);
      assert.ok(accounts.every(row => row.verifiedAt === null && !row.awemes.length));
      assert.equal(version, 0);
      assert.deepEqual(entries, []);
    }
    assert.equal(paths.filter(path => path === oceanPaths.grants).length, 1);
    assert.ok(paths.every(path => [oceanPaths.grants, oceanPaths.enterprise, oceanPaths.advertiser].includes(path)));
    for (const id of ['admin', 'operator']) {
      const view = await state(id);
      assert.deepEqual(view.accounts, []);
      assert.deepEqual(view.controlAccountIds, []);
    }
    await start();
    assert.deepEqual((await catalog('admin')).accounts.map(row => row.name), names);
    assert.deepEqual(paths, []);
  });

  test(tenant + ' 候选目录缺户时整批保留户号，连续读取不会重复请求上游', async t => {
    const extra = ['999102000000000099'];
    const {catalog, paths} = await open(t, false, extra);
    for (let i = 0; i < 3; i++) {
      const {accounts} = await catalog('admin');
      assert.deepEqual(accounts.map(row => row.name).sort(), [...accountIds, ...extra].sort());
      assert.equal(paths.filter(path => path === oceanPaths.grants).length, 1);
      assert.ok(!paths.includes(oceanPaths.awemes));
    }
  });

  test(tenant + ' 改选后立即读取维护通知，授权看当前选户，户级告警只取已覆盖的交集', async t => {
    const {connection, service} = await open(t, true);
    const client = createClientWorkspace({connection: connection('admin')});
    const operator = createClientWorkspace({connection: connection('operator')});
    const call = async (who, domain, request) =>
      (await who.dispatch({domain, request}, AbortSignal.timeout(5000), {})).data;
    const list = who => call(who, 'maintenance', {action: 'list'});
    const [first, second] = accountIds;
    const {awemeId} = demoAccounts[0].host;
    const choose = (version, accountId) => call(client, 'selection', {action: 'save', awemeId, version,
      enabled: true, accountIds: [accountId]});
    await call(client, 'selection', {action: 'refresh', accountIds: [first, second]});
    await service.center.tick();
    assert.ok((await list(client)).resources);
    await choose(0, first);
    assert.ok((await list(client)).resources);
    await service.center.tick();
    const insert = service.db.prepare("INSERT INTO td_maintenance_alert VALUES(?,'collection_stalled',?,?,?,NULL,NULL,NULL)");
    const before = randomUUID(), after = randomUUID();
    insert.run(before, JSON.stringify([first]), Date.now(), Date.now());
    insert.run(after, JSON.stringify([second]), Date.now(), Date.now());
    assert.deepEqual((await list(client)).alerts.flatMap(row => row.accountIds), [first]);
    await choose(1, second);
    const immediately = await list(client);
    assert.ok(immediately.resources);
    assert.deepEqual(immediately.alerts.flatMap(row => row.accountIds), []);
    await assert.rejects(call(client, 'maintenance', {action: 'ack', id: before}), {status: 409});
    await assert.rejects(call(client, 'maintenance', {action: 'ack', id: after}), {status: 409});
    assert.deepEqual((await list(operator)).alerts, []);
    await assert.rejects(call(operator, 'maintenance', {action: 'ack', id: before}), {status: 403});
    await service.center.tick();
    assert.ok((await list(client)).resources);
  });

  test(tenant + ' 主动核验在排队时打开目录，不插入候选请求或中断主动核验', async t => {
    const {catalog, paths, service, connection} = await open(t);
    const client = createClientWorkspace({connection: connection('admin')});
    const request = {action: 'refresh', accountIds: [accountIds[0]]};
    await client.dispatch({domain: 'selection', request}, AbortSignal.timeout(5000), {});
    assert.equal((await catalog('admin')).refresh.pending, 1);
    assert.deepEqual(paths, []);
    await service.center.tick();
    assert.equal(service.center.awemeRefreshStatus().succeeded, 1);
    assert.equal(paths.filter(path => path === oceanPaths.awemes).length, 1);
  });

  test(tenant + ' 管理员在候选户核验期间被撤销，拒绝返回目录或写入候选名称', async t => {
    const {catalog, service, revokeOnRead} = await open(t);
    revokeOnRead();
    await assert.rejects(catalog('admin'), error => [401, 403].includes(error.status));
    assert.equal(service.db.prepare('SELECT count(*) AS named FROM td_center_account WHERE name<>accountId').get().named, 0);
    await assert.rejects(catalog('admin'), {status: 401});
  });

  test(tenant + ' 候选名称服务断开时仍可按户号选户，中心业务核验保持有效', async t => {
    const {disconnect, service, catalog} = await open(t);
    await disconnect();
    assert.deepEqual((await catalog('admin')).accounts.map(row => row.name), accountIds);
    assert.equal(service.center.health().directoryReady, true);
  });
}
