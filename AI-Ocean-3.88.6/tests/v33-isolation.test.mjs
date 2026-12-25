import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 目录缺户时隔离原始缓存、关注及控制权限，完整目录确认撤户后只清理该户', async t => {
    const {startCenter} = await import(`../${tenant}/src/${tenant}/server.mjs`);
    const {demoAccounts, startDemoSources} = await import(`../${tenant}/scripts/${tenant}-demo-data.mjs`);
    const {callCenter} = await import(`../${tenant}/src/${tenant}/client-center.mjs`);
    const directory = await mkdtemp(join(tmpdir(), 'scope-'));
    const source = await startDemoSources({now: Date.now, openedAt: Date.now() - 600_000, standalone: true});
    const token = randomUUID();
    const [first, second] = demoAccounts;
    const accountIds = [first.accountId, second.accountId];
    const device = {id: 'viewer', tokenHash: createHash('sha256').update(token).digest('hex'),
      accountIds, controlAccountIds: accountIds};
    let app;
    t.after(async () => {
      await app?.close();
      await source.close();
      await rm(directory, {recursive: true, force: true});
    });
    async function open(collectionAccountIds) {
      await app?.close();
      app = await startCenter({directory, devices: [device], collectionAccountIds, ocean: source.ocean,
        ...(tenant === 'orgbravo' ? {orders: source.orders, orderNames: {[first.host.awemeId]: first.host.name}}
          : {adScope: 'account'})});
      await app.center.tick();
      return app.center.snapshot(device.id, accountIds, 'summary');
    }
    const cache = id => ['account', 'watch', 'point', 'detail'].map(table =>
      app.db.prepare('SELECT * FROM td_center_' + table + ' WHERE accountId=?').all(id));
    const initial = await open(accountIds);
    assert.equal(initial.health.directoryReady, true);
    app.center.watch(device.id, accountIds, accountIds);
    const before = accountIds.map(cache);
    assert.ok(before.every(rows => rows.every(items => items.length > 0)));
    const missing = '9999999999999999999';
    assert.ok(!demoAccounts.some(row => row.accountId === missing));
    const hidden = await open([...accountIds, missing]);
    assert.equal(hidden.health.directoryReady, false);
    for (const key of ['accounts', 'watch', 'rooms']) assert.deepEqual(hidden[key], []);
    await assert.rejects(callCenter({url: app.url, token}, '/api/control', {action: 'renewManaged',
      accountId: first.accountId, roomId: first.host.roomId, leaseId: '123'}, AbortSignal.timeout(5000)), {status: 403});
    assert.deepEqual(accountIds.map(cache), before);
    const restored = await open([second.accountId]);
    assert.equal(restored.health.directoryReady, true);
    assert.deepEqual(restored.accounts.map(row => row.accountId), [second.accountId]);
    assert.deepEqual(restored.watch, [second.accountId]);
    assert.deepEqual(cache(first.accountId), [[], [], [], []]);
    assert.ok(cache(second.accountId).every(items => items.length > 0));
  });
}
