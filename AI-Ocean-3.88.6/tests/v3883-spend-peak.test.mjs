import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const origin = Date.parse('2026-12-23T19:52:00+08:00');
const tomorrow = Date.parse('2026-12-24T00:00:01+08:00');
const accountId = '388301', awemeId = 'peak_check', roomId = '388302', anchorId = '388303';
const names = {[awemeId]: '本场主播'};
const live = {roomId, awemeId, anchorId, startedAt: origin - 900_000, status: 'LIVING', endedAt: null, reportedPaid: 3};

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {visibleRooms, roomGroups, saveOrders, orderSamples} = await load('center-rooms');
  const {beijingDay} = await import('../' + tenant + '/src/simple/today-live-rooms-time.mjs');
  const orders = tenant === 'orgbravo';

  function center(t) {
    const folder = mkdtempSync(join(import.meta.dirname, 'spend-'));
    let db, store;
    function reopen() {
      db?.close();
      db = new DatabaseSync(join(folder, 'center.sqlite'));
      store = createCenterStore(db);
    }
    reopen();
    t.after(() => { db.close(); rmSync(folder, {recursive: true, force: true}); });
    const groups = at => roomGroups(store.snapshotAccounts(), at, names);
    const read = at => visibleRooms(store, groups(at), new Set([accountId]), names, at, orders)[0];
    function collect(at, fen, daily = fen) {
      store.directory([{accountId, name: '验收'}], at);
      const [account] = store.accounts();
      const take = (kind, value) => updateAccount(store, account, kind, value, at, beijingDay(at), false);
      take('awemes', [{awemeId, name: names[awemeId]}]);
      take('cost', daily);
      take('rooms', [{...live, reportedSpendFen: fen}]);
      const ad = {id: '388304', projectId: '388304', awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
        budgetFen: 80000, bidFen: 1200, bidField: 'cpa_bid', spendFen: daily, paid: 3, shows: 200, clicks: 30};
      take('detail', {standard: [ad], marketing: [], tasks: [], materials: [], partial: false});
      store.save(account, flags.rooms | flags.cost | flags.detail);
      if (orders) {
        const batch = roomGroups(store.accounts(), at, names);
        const rows = batch.map(({query}) => ({...query, count: 3, partial: false, basis: {through: at, count: 3}}));
        saveOrders(store, batch, {rows, asOf: at, partial: false}, at, batch.map(group => orderSamples(group, at)));
      }
      return read(at);
    }
    return {collect, reopen, read, get store() {return store;}};
  }

  test(tenant + ' 351.23 元回落至 348.03 元，重启、明细缓存过期后仍取峰值，再涨至 351.93 元正常更新', t => {
    const c = center(t);
    for (const [ms, raw, wanted] of [[0, 35123, 35123], [32000, 34803, 35123], [64000, 0, 35123], [96000, 35193, 35193]]) {
      if (ms) {
        c.reopen();
        c.store.clearDetail(accountId);
      }
      const room = c.collect(origin + ms, raw);
      assert.equal(room.sessionSpendFen, wanted);
      assert.equal(room.spendByAccount[0].fen, wanted);
      assert.equal(room.observedAt, origin + ms);
      assert.equal(room.reportRegressed, undefined);
      assert.equal(room.reportHold, undefined);
      assert.equal(room.rawReportedSpendFen, undefined);
      assert.equal(c.store.data(accountId).cost.value, wanted);
      assert.equal(c.store.detail(accountId).standard[0].spendFen, wanted);
      if (!orders) assert.equal(room.adSamples[0].paid, 3);
    }
    const room = c.collect(tomorrow, 35000, 23);
    assert.equal(room.sessionSpendFen, 35193);
    assert.equal(c.store.data(accountId).cost.value, 23);
    assert.equal(c.store.detail(accountId).standard[0].spendFen, 23);
    assert.equal(c.store.data(accountId).detailPeaks.day, beijingDay(tomorrow));
  });

  test(tenant + ' 升级时兼容旧库峰值，既不等下次采集也不把缺报补成新数据', t => {
    const c = center(t);
    c.collect(origin, 35123);
    const [a] = c.store.accounts();
    const [row] = a.data.rooms.rows;
    Object.assign(row, {reportedSpendFen: 34803, reportPeakFen: 35123, adPeakFen: 35123, reportDipSince: origin});
    c.store.save(a, 0);
    c.reopen();
    const room = c.read(origin);
    assert.equal(room.sessionSpendFen, 35123);
    assert.equal(room.reportRegressed, undefined);
    assert.equal(room.reportHold, undefined);
    assert.equal(c.store.data(accountId).rooms.rows[0].reportedSpendFen, 35123);
    delete row.reportedSpendFen;
    c.store.save(a, 0);
    const [missing] = c.store.accounts()[0].data.rooms.rows;
    assert.equal(missing.reportedSpendFen, undefined);
    assert.equal(missing.lastReportedSpendFen, 35123);
    assert.equal(c.collect(origin + 32_000, 34803).sessionSpendFen, 35123);
  });
}
