import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {createCenter} = await load('center');
  const {createSelection} = await load('selection');
  const {oceanPaths} = await load('ocean-data');
  const {demoAccounts, startDemoSources} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs?revocation');

  test(tenant + ' 重启后发现抖音号已解绑，立即停用旧授权，核对新关联后不再反复探测旧号', async t => {
    const openedAt = Date.parse('2026-12-16T10:00:00+08:00');
    let at = openedAt + 600_000;
    const now = () => at;
    const db = new DatabaseSync(':memory:');
    const calls = [];
    const start = () => startDemoSources({now, openedAt, observe(path) { calls.push(path); }});
    const account = demoAccounts[1];
    const {host, accountId} = account;
    const ids = [accountId];
    const selection = createSelection({db, now});
    let source = await start();
    let center = createCenter({db, now, ocean: source.ocean, selection});
    t.after(async () => {
      await center.close();
      await source.close();
      db.close();
      account.host = host;
    });
    const snapshot = () => center.snapshot('admin', ids);
    await center.tick();
    center.requestAwemeRefresh(ids);
    await center.tick();
    selection.dispatch({center, deviceId: 'admin', summary: snapshot(), authorize: () => center.health().directoryReady,
      request: {action: 'save', version: selection.version(), awemeId: host.awemeId, enabled: true, accountIds: ids}});
    await center.close();
    await source.close();
    account.host = demoAccounts[2].host;
    source = await start();
    center = createCenter({db, now, ocean: source.ocean, selection});
    calls.length = 0;
    const observed = [];
    for (const delta of [1, 5000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000]) {
      at += delta;
      await center.tick();
      observed.push(snapshot().accounts[0].awemes.map(row => row.awemeId));
    }
    const count = path => calls.filter(item => item === path).length;
    assert.equal(count(oceanPaths.awemes), 2);
    assert.deepEqual(observed[0], []);
    for (const names of observed.slice(1)) assert.deepEqual(names, [account.host.awemeId]);
    assert.deepEqual(snapshot().rooms, []);
    for (const path of [oceanPaths.rooms, oceanPaths.costs, oceanPaths.report, oceanPaths.standard]) {
      assert.equal(count(path), 0);
    }
  });
}
