import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createServerOrders} from '../orgbravo/src/orgbravo/server-orders.mjs';

const day = '2026-12-22', start = Date.parse(day + 'T10:00:00+08:00'), settingsAt = start - 85_000;
const deviceId = 'desk', accountId = '383201', accountIds = [accountId], roomId = '383202';
const awemeId = 'room_383', orderNames = {[awemeId]: '本地核验'};
const room = {roomId, accountIds, leaseId: '383203'};
const policy = {action: 'configure', roomId, accountId, roomLimitFen: 100_000, accountLimitFen: 100_000,
  maxCostFen: 3000, noOrderMinutes: 20, durationMinutes: 30};

for (const company of ['orgalpha', 'orgbravo']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenter, updateAccount} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {roomGroups, saveOrders, orderSamples} = await load('center-rooms');
  const {createOcean} = await load('ocean');
  const {createCoreRead} = await load('ocean-transport');
  const {createSafety} = await load('safety');
  const {scopeOf, initialPolicy} = await load('team-policy');
  const full = flags.cost | flags.rooms | flags.detail;

  async function open(t) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    let at = start;
    const now = () => at;
    store.directory([{accountId, name: null}], at);
    const [row] = store.accounts(), count = 10, spendFen = 4000;
    updateAccount(store, row, 'awemes', [{awemeId, name: orderNames[awemeId]}], at, day);
    updateAccount(store, row, 'rooms', [{roomId, awemeId, anchorId: '383204', startedAt: at - 600_000,
      endedAt: null, status: 'LIVING', reportedSpendFen: spendFen, reportedPaid: count}], at, day, false);
    updateAccount(store, row, 'cost', spendFen, at, day);
    const project = {id: '383205', projectId: '383205', awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
      budgetFen: 50_000, bidField: 'cpa_bid', bidFen: 500, shows: 5000, clicks: 200, spendFen, paid: count};
    updateAccount(store, row, 'detail', {standard: [project], marketing: [], tasks: [], materials: [],
      partial: false, issues: [], settingsAt, materialsAt: at}, at, day);
    store.save(row, 0);
    if (company === 'orgbravo') {
      const batch = roomGroups(store.accounts(), at, orderNames);
      const rows = batch.map(({query}) => ({...query, count, partial: false, basis: {through: at, count}}));
      assert.ok(saveOrders(store, batch, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at,
        batch.map(group => orderSamples(group, at))));
    }
    const orders = company === 'orgbravo' && createServerOrders({now, tokenFile: join(tmpdir(), randomUUID())});
    const ocean = createOcean({get: createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
    const center = createCenter({db, ocean, now, orders: orders ? orders.read : null, orderNames, adScope: 'account',
      managedAccounts: time => safety.roomAccounts(time), monitoredAccounts: time => safety.monitoredAccounts(time)});
    const limit = {deviceId, principal: deviceId, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const access = scopeOf(limit, initialPolicy(limit, false), new Map());
    const safety = createSafety({db, now, snapshot: center.snapshot, readDetail: store.detail,
      monitoringSnapshot: (id, ids) => center.snapshot(id, ids, 'summary', {monitoringBatch: true}),
      scopeFor: id => id === deviceId && {...access, operatorId: id}});
    t.after(async () => {
      await safety.close();
      await center.close();
      if (orders) await orders.close();
      db.close();
      assert.ok(Object.values(ocean.readStats().paths).every(path => path.requests === 0));
    });
    await center.tick();
    const account = () => center.snapshot(deviceId, accountIds, accountId).accounts[0];
    assert.equal(account().stale, false);
    assert.equal(account().detailAt, settingsAt);
    const dispatch = body => safety.dispatch(deviceId, body);
    return {
      account, safety, dispatch, setTime: time => { at = time; },
      startRoom: () => dispatch({action: 'startRoom', ...room, targetCostFen: 1000, targetOrders: 100}),
      renew: () => dispatch({action: 'renewRoom', ...room}),
      refresh: () => center.refresh(deviceId, accountIds, accountIds, {coalesce: true}),
      invalidate: () => center.refresh(deviceId, accountIds, accountIds),
      queued: () => store.accounts()[0],
      block: () => db.prepare('SELECT code FROM td_safety_block WHERE accountId=?').get(accountId)?.code,
    };
  }

  test(company + ' 独立资金策略与整场托管并行时刷新可续租，证据满 120 秒仍停止', async t => {
    const f = await open(t);
    await f.dispatch(policy);
    await f.startRoom();
    f.refresh();
    const {pending, revision} = f.queued();
    assert.equal(pending, flags.verifiedDetail);
    f.refresh();
    assert.equal(f.queued().revision, revision);
    assert.equal(f.account().stale, false);
    f.setTime(settingsAt + 119_999);
    assert.equal((await f.renew()).leaseId, room.leaseId);
    f.safety.tick();
    assert.equal(f.block(), undefined);
    assert.ok(f.safety.roomAccounts(settingsAt + 119_999).has(accountId));
    f.setTime(settingsAt + 120_000);
    f.safety.tick();
    assert.equal(f.block(), 'stale');
    assert.equal(f.safety.roomAccounts(settingsAt + 120_000).size, 0);
    await assert.rejects(f.renew(), {status: 409});
  });

  test(company + ' 单户资金策略下普通刷新不误封，写后强制刷新仍使旧证据失效', async t => {
    const f = await open(t);
    await f.dispatch(policy);
    f.refresh();
    assert.equal(f.queued().pending, flags.verifiedDetail);
    f.safety.tick();
    assert.equal(f.block(), undefined);
    assert.ok(f.safety.monitoredAccounts(start).has(accountId));
    f.invalidate();
    assert.equal(f.queued().pending, flags.verifiedDetail | full);
    assert.equal(f.account().stale, true);
    f.safety.tick();
    assert.equal(f.block(), 'stale');
  });

  test(company + ' 无独立资金策略的整场保留场次、日报和明细刷新', async t => {
    const f = await open(t);
    await f.startRoom();
    f.refresh();
    assert.equal(f.queued().pending, full);
    assert.equal(f.account().stale, company === 'orgbravo');
    assert.equal(f.account().detailAt, settingsAt);
    assert.equal((await f.renew()).leaseId, room.leaseId);
    f.safety.tick();
    assert.equal(f.block(), undefined);
    f.invalidate();
    assert.equal(f.queued().pending, full);
    assert.equal(f.account().stale, true);
  });
}
