import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file + '.mjs');
  const {createCenter, updateAccount} = await load('center');
  const {createCenterStore} = await load('center-store');
  const {beijingDay} = await load('../simple/today-live-rooms-time');
  const {startDemoSources, demoAccounts, demoAnchorLabels} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');

  test(tenant + ' 304 户中心按设备批量核对 30 户，逐户结果不变且仅能读取本设备本户明细', async t => {
    const db = new DatabaseSync(':memory:');
    const at = Date.parse('2026-12-19T11:00:00+08:00');
    const now = () => at, day = beijingDay(at);
    const source = await startDemoSources({now, standalone: true, openedAt: at - 600_000});
    const center = createCenter({db, now, ocean: source.ocean, orderNames: demoAnchorLabels,
      orders: tenant === 'orgbravo' ? source.orders : null, adScope: 'account'});
    t.after(async () => {
      await center.close();
      await source.close();
      db.close();
    });
    await center.tick();
    const store = createCenterStore(db);
    const added = Array.from({length: 304 - demoAccounts.length}, (_, i) => ({accountId: String(380_000 + i), name: '预算核查' + i}));
    store.directory([...demoAccounts, ...added], at);
    const rows = store.accounts();
    const ids = rows.map(row => row.accountId);
    const focus = added.slice(0, 30).map(row => row.accountId);
    store.atomic(() => {
      for (const row of rows) {
        const {accountId} = row;
        if (!focus.includes(accountId)) continue;
        const awemeId = 'guard_' + accountId, id = '3' + accountId;
        updateAccount(store, row, 'awemes', [{awemeId, name: row.name}], at, day);
        updateAccount(store, row, 'cost', 100, at, day);
        updateAccount(store, row, 'rooms', [{roomId: '4' + accountId, awemeId, anchorId: '5' + accountId,
          startedAt: at - 600_000, status: 'LIVING', endedAt: null, reportedSpendFen: 100, reportedPaid: 1}], at, day, false);
        updateAccount(store, row, 'detail', {partial: false, tasks: [], marketing: [], materials: [],
          standard: [{id, projectId: id, enabled: true, spendFen: 100, paid: 1, budgetMode: 'BUDGET_MODE_DAY',
            budgetFen: 5000, bidField: 'cpa_bid', bidFen: 500, awemeId}]}, at, day);
        store.save(row, 0);
      }
    });
    const batch = (device, allowed) => center.snapshot(device, allowed, 'summary', {monitoringBatch: true});
    const start = performance.now();
    const baseline = focus.map(id => center.snapshot('admin', ids, id, {monitoring: true}));
    const split = performance.now();
    const read = batch('admin', ids);
    const views = focus.map(id => read(id, true));
    const end = performance.now();
    t.diagnostic('30 次独立快照 ' + (split - start).toFixed(1) + ' ms，同轮批量 ' + (end - split).toFixed(1) + ' ms');
    for (const [i, view] of views.entries()) {
      assert.deepEqual(view, baseline[i]);
      assert.equal(view.accounts.length, 304);
      const details = view.accounts.filter(row => row.detail);
      assert.deepEqual(details.map(row => row.accountId), [focus[i]]);
      assert.equal(details[0].budgetCoverage, 'confirmed');
    }
    const [first, second] = focus;
    const peer = batch('other', [second]);
    assert.throws(() => peer(first, true), {status: 403});
    assert.deepEqual(peer(second, false), center.snapshot('other', [second], second));
    const detail = store.detail(first);
    detail.standard[0].budgetFen += 100;
    const updated = store.accounts().find(row => row.accountId === first);
    updateAccount(store, updated, 'detail', detail, at, day);
    store.save(updated, 0);
    assert.equal(batch('admin', ids)(first, true).accounts.find(row => row.accountId === first).detail.standard[0].budgetFen, 5100);
  });
}
