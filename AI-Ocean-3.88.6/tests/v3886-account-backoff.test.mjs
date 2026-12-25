import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-24', at = Date.parse(day + 'T12:00:00+08:00');
const ids = ['388651', '388652'];

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenter, updateAccount} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {managedDataIssue, samplingNotice, evidenceNotice} = await load('directory-coverage');
  const {managedLimitMessage} = await load('managed');
  const {createOcean} = await load('ocean');
  const {oceanPaths} = await load('ocean-data');
  const {readLimit} = await load('ocean-throttle');
  const transport = await load('ocean-transport');
  const appId = (await load('spi-protocol'))[company + 'AppId'];

  test(company + ' 采样不足及证据不足分别提示，附带其他内容时拒绝透传', () => {
    for (const notice of [samplingNotice, evidenceNotice]) {
      assert.equal(managedLimitMessage(notice), notice);
      assert.equal(managedLimitMessage(notice + ids[0]), managedLimitMessage(''));
    }
  });

  test(company + ' 两个在播户实际经过中心轮询，只有触发单户冷却的场次进入只读等待', async t => {
    const db = new DatabaseSync(':memory:'), store = createCenterStore(db);
    const rows = ids.map(accountId => ({accountId, name: null, awemes: [{awemeId: 'local_' + accountId}]}));
    store.directory(rows, at);
    for (const [i, row] of store.accounts().entries()) {
      const {awemes} = rows[i], {awemeId} = awemes[0], id = String(388670 + i);
      updateAccount(store, row, 'awemes', awemes, at, day);
      updateAccount(store, row, 'rooms', [{roomId: String(388660 + i), anchorId: String(388680 + i), awemeId,
        startedAt: at - 600_000, endedAt: null, status: 'LIVING', reportedSpendFen: 2000, reportedPaid: 4}], at, day, false);
      updateAccount(store, row, 'cost', 2000, at, day);
      const project = {id, projectId: id, awemeId, spendFen: 2000, enabled: true, shows: 500, clicks: 30, paid: 4};
      updateAccount(store, row, 'detail', {standard: [project], marketing: [], tasks: [], materials: [],
        partial: false, issues: [], settingsAt: at, materialsAt: at}, at, day);
      store.save(row, flags.awemes | flags.rooms | flags.cost | flags.detail);
    }
    const throttle = (transport.createOrgbravoReadThrottle ?? transport.createOrgalphaReadThrottle)();
    const get = transport.createOceanTransport({throttle, appId, socketPath: '', root: 'http://127.0.0.1:1/open_api/',
      apiTimeoutMs: 1000, grantTimeoutMs: 1000, maxResponseBytes: 1024});
    const ocean = createOcean({get, readAccounts: async () => store.snapshotAccounts()});
    const center = createCenter({db, ocean, now: () => at, adScope: 'account'});
    t.after(async () => { await center.close(); db.close(); });
    await center.tick();
    const view = () => center.snapshot('desk', ids);
    const issue = (state, id) => managedDataIssue(state, state.rooms.find(room => room.accountIds.includes(id)));
    const before = view();
    assert.equal(before.rooms.length, 2);
    assert.deepEqual(ids.map(id => issue(before, id)), [null, null]);
    for (const path of [oceanPaths.report, oceanPaths.standard, oceanPaths.marketing, oceanPaths.parents]) {
      const limit = readLimit(path, ids[0], 40130, {'retry-after': '30'});
      throttle.coolDown(limit.retryAfterMs, path, ids[0], limit.cooldownScope, limit.code);
    }
    store.request(ids[0], flags.detail);
    await center.tick();
    const after = view();
    assert.equal(after.health.throttled, false);
    assert.equal(after.accounts[0].detailLimited, true);
    assert.equal(after.accounts[1].detailLimited, undefined);
    assert.deepEqual(ids.map(id => issue(after, id)), ['limited', null]);
    assert.ok(throttle.readStats().paths[oceanPaths.report].cooldownRejected > 0);
    assert.ok(Object.values(throttle.readStats().paths).every(path => path.requests === 0));
    assert.deepEqual(store.readLimits(), {});
  });
}
