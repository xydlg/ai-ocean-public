import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const start = Date.parse('2026-12-16T11:00:00+08:00');

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {createCenter} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {createSelection} = await load('selection');
  const {createOcean} = await load('ocean');
  const {createOperations} = await load('operations');
  const {createLoopbackWriter} = await load('writer');
  const appId = (await load('spi-protocol'))[tenant + 'AppId'];
  const {oceanPaths: paths} = await load('ocean-data');
  const {startDemoSources, demoAccounts, demoAnchorLabels} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
  const ids = demoAccounts.map(row => row.accountId);
  const [a, b, c] = ids;
  const {host} = demoAccounts[0], other = demoAccounts[2].host;
  const directory = new Set([paths.grants, paths.enterprise, paths.advertiser]);

  async function setup(t, readOrders, candidates) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    let at = start, nextChange;
    const now = () => at;
    const calls = [];
    const source = await startDemoSources({now, standalone: true, openedAt: start - 600_000, observe(path, params) {
      calls.push({path, params});
      if (path !== nextChange?.path) return;
      const {save} = nextChange;
      nextChange = undefined;
      save();
    }});
    const selection = createSelection({db, now, changed: () => center.selectionChanged()});
    const candidate = createOcean({collectionAccountIds: candidates, async get(path, params, signal) {
      const url = new URL(path, source.url);
      url.searchParams.set('params', JSON.stringify(params));
      const response = await fetch(url, {signal, redirect: 'error'});
      assert.ok(response.ok);
      return response.json();
    }});
    const ocean = {...source.ocean, scopeVersion: selection.version, refreshAwemes: candidate.candidateAwemes};
    const center = createCenter({db, now, selection, ocean, orders: readOrders ? source.orders : null,
      orderNames: demoAnchorLabels, adScope: 'account', managedAccounts: time => operations.managedAccounts('admin', time)});
    const operations = createOperations({db, now, snapshot: center.snapshot, refresh: center.refresh, readDetail: source.ocean.detail,
      controlIdsFor: () => [...selection.controlPairs().keys()], allowsPair: (id, handle) => selection.controlPairs().get(id)?.has(handle),
      write: createLoopbackWriter({appId, now, socketPath: join(tmpdir(), randomUUID() + '.sock'), port: Number(new URL(source.url).port)})});
    t.after(async () => {
      await operations.close();
      await center.close();
      await source.close();
      db.close();
    });
    const snapshot = () => center.snapshot('admin', ids);
    const dispatch = request => selection.dispatch({center, deviceId: 'admin', request, summary: snapshot(),
      authorize: () => center.health().directoryReady});
    const save = (awemeId, accountIds) => dispatch({action: 'save', version: selection.version(), awemeId,
      enabled: !!accountIds.length, accountIds});
    const tick = async delta => {
      calls.length = 0;
      at += delta;
      await center.tick();
    };
    const reads = path => calls.filter(row => row.path === path).map(row => row.params);
    const business = () => calls.filter(row => !directory.has(row.path));
    const during = (path, save) => { nextChange = {path, save}; };
    await tick(0);
    return {center, store, selection, operations, calls, snapshot, dispatch, save, tick, reads, business, during};
  }

  test(tenant + ' 空选可配置，主动核验只取候选关联，日常采集、订阅和订单按启用户与主播过滤', async t => {
    const f = await setup(t, true, ids);
    assert.deepEqual(f.dispatch({action: 'catalog'}).accounts.map(row => row.accountId), ids);
    assert.deepEqual(f.business(), []);
    f.center.watch('admin', ids, ids);
    f.center.refresh('admin', ids, ids);
    assert.deepEqual(f.snapshot().watch, []);
    f.store.request(b, flags.rooms | flags.watch | flags.detail | flags.cost | flags.awemes);
    f.dispatch({action: 'refresh', accountIds: [a, b]});
    await f.tick(1);
    assert.deepEqual(f.business().map(row => [row.path, row.params.advertiser_id]).sort(), [[paths.awemes, a], [paths.awemes, b]]);
    f.save(host.awemeId, [a]);
    f.center.watch('admin', ids, ids);
    assert.deepEqual(f.snapshot().watch, [a]);
    await f.tick(1);
    assert.equal(f.calls[0].path, paths.grants);
    assert.deepEqual(f.reads(paths.rooms).map(row => [row.advertiser_id, row.filtering.aweme_ids]), [[a, [host.awemeId]]]);
    assert.deepEqual(f.reads(paths.costs).map(row => row.account_ids), ['[' + a + ']']);
    assert.deepEqual(f.reads(paths.standard).map(row => row.advertiser_id), [a]);
    assert.deepEqual(f.reads('demo-orders').flat().map(row => row.name), [host.name]);
    assert.deepEqual(f.snapshot().accounts[0].detail.standard.map(row => row.awemeId), [host.awemeId]);
    const spare = f.snapshot().accounts[0].awemes.find(row => row.awemeId !== host.awemeId).awemeId;
    f.save(spare, [a]);
    await f.tick(1);
    assert.equal(f.calls[0].path, paths.grants);
    assert.equal(f.snapshot().health.directory.required, 1);
    assert.deepEqual(f.reads(paths.rooms).map(row => [row.advertiser_id, row.filtering.aweme_ids.toSorted()]),
      [[a, [host.awemeId, spare].sort()]]);
    await f.tick(1_200_000);
    assert.deepEqual(f.reads(paths.awemes).map(row => row.advertiser_id), [a]);
    assert.ok(f.business().every(row => !row.params.advertiser_id || row.params.advertiser_id === a));
    f.save(host.awemeId, []);
    f.save(spare, []);
    await f.tick(1);
    assert.equal(f.reads(paths.grants).length, 1);
    assert.deepEqual(f.business(), []);
    assert.deepEqual(f.snapshot().watch, []);
  });

  test(tenant + ' 重验中换户不使用前一批目录，停采时在途授权回执不覆盖旧记录', async t => {
    const f = await setup(t, true, ids);
    f.dispatch({action: 'refresh', accountIds: [a, b]});
    await f.tick(1);
    f.save(host.awemeId, [a]);
    f.during(paths.grants, () => f.save(host.awemeId, [b]));
    await f.tick(1);
    assert.deepEqual([...f.selection.pairs().keys()], [b]);
    assert.deepEqual(f.business(), []);
    await f.tick(1);
    assert.equal(f.calls[0].path, paths.grants);
    assert.deepEqual(f.reads(paths.rooms).map(row => row.advertiser_id), [b]);
    const before = f.store.data(b).awemes;
    f.during(paths.awemes, () => f.save(host.awemeId, []));
    await f.tick(1_200_000);
    assert.equal(f.selection.pairs().size, 0);
    assert.deepEqual(f.business().map(row => row.path), [paths.awemes]);
    assert.deepEqual(f.store.data(b).awemes, before);
    await f.tick(1);
    assert.deepEqual(f.business(), []);
  });

  test(tenant + ' 增减无关主播的广告户，重验前后原场次仍可续租', async t => {
    const f = await setup(t, tenant === 'orgbravo', [a, c]);
    f.dispatch({action: 'refresh', accountIds: [a, c]});
    await f.tick(1);
    f.save(host.awemeId, [a]);
    await f.tick(1);
    const lease = {roomId: host.roomId, accountId: a, leaseId: '987'};
    const command = body => f.operations.dispatch('admin', {...lease, ...body});
    const ad = f.snapshot().accounts[0].detail.marketing[0];
    let current = await command({action: 'claimManaged', durationMinutes: 5, maxActions: 1,
      targets: [{edition: 'marketing', id: ad.id, enable: false, pause: true}]});
    f.dispatch({action: 'refresh', accountIds: [b]});
    await f.tick(0);
    assert.equal(f.center.awemeRefreshStatus().failed, 1);
    assert.deepEqual(f.business(), []);
    assert.equal(f.center.health().directoryReady, true);
    for (const accounts of [[c], []]) {
      f.save(other.awemeId, accounts);
      assert.equal(f.center.health().directoryReady, true);
      assert.deepEqual(await command({action: 'renewManaged'}), current);
      await f.tick(1000);
      assert.equal(f.calls[0].path, paths.grants);
      const next = await command({action: 'renewManaged'});
      assert.equal(next.leaseId, current.leaseId);
      assert.equal(next.leaseUntil, current.leaseUntil + 1000);
      current = next;
    }
    assert.equal((await command({action: 'releaseManaged'})).leaseUntil, null);
  });
}
