import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const day = '2026-12-23', at = Date.parse(day + 'T11:00:00+08:00');
const deviceId = 'admin-3884', accountId = '3884001', awemeId = 'host_3884';
const ids = [accountId], awemes = [{awemeId, name: '主播'}];
const room = {awemeId, roomId: '3884002', anchorId: '3884003', status: 'LIVING',
  startedAt: at - 1_800_000, endedAt: null, reportedSpendFen: 100};

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
  const {openPrivateDb} = await import(`../${tenant}/src/runtime/private-db.mjs`);
  const {createCenterStore, freshMs, flags} = await load('center-store');
  const {createCenter, retainLimit, updateAccount} = await load('center');
  const {createSelection} = await load('selection');
  const {createCenterSelection, selectedProbes} = await load('center-selection');
  const {createMaintenance} = await load('maintenance');
  const {createOcean} = await load('ocean');
  const {createCoreRead} = await load('ocean-transport');
  const {directoryValidityMs} = await load('project-reads');

  async function boot(t, lastAt, {change, limited, acknowledged, idle}) {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ocean-startup-')));
    const open = () => openPrivateDb(directory, tenant + '-v2.sqlite');
    let time = at - 2 * freshMs, db = open(), center, maintenance;
    const now = () => time;
    t.after(async () => {
      await center?.close();
      await maintenance?.close();
      db.close();
      rmSync(directory, {recursive: true, force: true});
    });
    let store = createCenterStore(db), selection = createSelection({db, now});
    store.directory([{accountId, name: null}], time);
    const [account] = store.accounts();
    updateAccount(store, account, 'awemes', awemes, time, day);
    store.save(account, flags.awemes);
    const select = enabled => selection.dispatch({deviceId, authorize: () => store.exists(accountId),
      request: {action: 'save', enabled, awemeId, version: selection.version(), accountIds: ids},
      summary: {accounts: [{accountId, awemes}], rooms: []}});
    select(true);
    const previous = createCenterSelection(selection, retainLimit);
    const row = previous.project(account, lastAt, day), before = row.data.rooms;
    updateAccount(store, row, 'rooms', idle ? [] : [room], lastAt, day, false);
    previous.updated(row, before, lastAt, day);
    change?.(row.data.rooms);
    store.save(row, flags.rooms);
    if (limited) store.deferRead('rooms', {checkedAt: at, retryAt: at + 60_000, failures: 1});
    if (acknowledged) {
      const prior = createMaintenance({db, now, directory, signal: t.signal});
      const insert = db.prepare("INSERT INTO td_maintenance_alert VALUES(?,'collection_stalled',?,?,?,?,?,NULL)");
      for (const scope of [[], ids]) insert.run('prior-' + scope.length, JSON.stringify(scope), at - 90_000, at - 5_000,
        at - 10_000, deviceId);
      await prior.close();
    }
    db.close();
    time = at;
    db = open();
    store = createCenterStore(db);
    selection = createSelection({db, now});
    const ocean = createOcean({get: createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
    center = createCenter({db, selection, ocean, now, directoryLeadMs: limited ? 0 : directoryValidityMs - 1_000});
    await center.tick();
    assert.ok(Object.values(ocean.readStats().paths).every(row => row.requests === 0));
    const snapshot = () => center.snapshot(deviceId, ids, 'summary');
    const state = snapshot();
    assert.equal(state.health.directory.requiredRooms, 0);
    assert.equal(state.health.directory.rooms, 0);
    assert.equal(state.accounts[0].collectionStatus, 'waiting');
    assert.equal(state.rooms.length, 0);
    assert.doesNotMatch(JSON.stringify(state), /checkingRoomIds|priorProbeAt/u);
    const current = createCenterSelection(selection, retainLimit).accounts(store.accounts(), time);
    assert.ok(selectedProbes(current, time, day, 60_000, 20_000)(current[0]));
    maintenance = createMaintenance({db, now, directory, signal: t.signal});
    const tick = async stamp => {
      time = stamp;
      const summary = snapshot();
      await maintenance.tick({...summary, health: {...summary.health}});
      return maintenance.dispatch({admin: true, allowedIds: ids, deviceId, request: {action: 'list'}}).alerts;
    };
    return {db, state, tick, select};
  }

  test(tenant + ' 重启首查前只按原回执时间计算断采，五分钟到点告警，不恢复旧场或解除限流', async t => {
    const {db, state, tick} = await boot(t, at - freshMs + 2_000, {limited: true});
    assert.equal(state.health.collection.rooms.pending, undefined);
    assert.deepEqual((await tick(at)).map(row => row.code), ['rate_limited']);
    assert.deepEqual((await tick(at + 1_999)).map(row => row.code), ['rate_limited']);
    assert.equal(db.prepare("SELECT count(*) AS n FROM td_maintenance_alert WHERE code='collection_stalled'").get().n, 0);
    const alerts = await tick(at + 2_000);
    assert.deepEqual(alerts.map(row => row.code).sort(), ['collection_stalled', 'rate_limited']);
    assert.equal(alerts.find(row => row.code === 'collection_stalled').at, at + 2_000);
  });

  test(tenant + ' 空场回执仍按原时刻判断断采，首查前不计为本轮已覆盖', async t => {
    const {state, tick} = await boot(t, at - 20_000, {idle: true});
    assert.equal(state.health.collection, undefined);
    assert.deepEqual(await tick(at), []);
  });

  test(tenant + ' 首查未完成时保留原告警编号和确认时间，明确停采后才解除', async t => {
    const {db, tick, select} = await boot(t, at - 30_000, {acknowledged: true});
    const alerts = (await tick(at)).filter(row => row.code === 'collection_stalled');
    assert.deepEqual(alerts.map(row => [row.id, row.acknowledged]), [['prior-0', true], ['prior-1', true]]);
    select(false);
    assert.deepEqual(await tick(at + 1), []);
    const rows = db.prepare("SELECT * FROM td_maintenance_alert WHERE code='collection_stalled'").all();
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => row.resolvedAt === at + 1 && row.acknowledgedAt === at - 10_000));
  });

  for (const [reason, lastAt, change] of [
    ['过期', at - freshMs],
    ['未来时间', at + 1],
    ['旧选择', at - 1, rooms => { rooms.selection = rooms.selection.replace(/\d+$/u, String(at - 2 * freshMs - 1)); }],
    ['缺少会话编号', at - 1, rooms => { rooms.selection = '/' + (at - 2 * freshMs); }],
    ['读取失败', at - 1, rooms => { rooms.failures = 1; }],
    ['缺少读数时间', at - 1, rooms => { delete rooms.at; }],
    ['核验时间不符', at - 1, rooms => { rooms.checkedAt--; }],
    ['被限流', at - 1, rooms => { rooms.limited = true; }],
    ['跨日', at - 1, rooms => { rooms.day = '2026-12-22'; }],
    ['手动选户缺报', at - 1, rooms => { rooms.failedManualAwemeIds = [awemeId]; }],
    ['在播场次漏报', at - 1, rooms => {
      rooms.priorReports = [{...rooms.rows[0], observedAt: at - 60_000, lastLiveAt: at - 60_000}];
      rooms.rows = [];
    }],
  ]) test(tenant + ' 重启后' + reason + '的回执不能推迟原有断采告警', async t => {
    const {state, tick} = await boot(t, lastAt, {change});
    assert.equal(state.health.collection.rooms.pending, 1);
    assert.ok((await tick(at)).some(row => row.code === 'collection_stalled'));
  });
}
