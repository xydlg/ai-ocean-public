import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const day = '2026-12-23', start = Date.parse(day + 'T09:30:00+08:00');
const ids = ['1201', '1202', '1299'], [first, second, shared] = ids;
const devices = ['desk-a', 'desk-b'];
const sessions = [first, second].map((accountId, i) => ({
  roomId: String(1210 + i), accountIds: [accountId, shared], leaseId: String(1220 + i),
}));
const goal = {targetCostFen: 5000, targetOrders: 50};
const target = (i, accountId) => ({roomId: sessions[i].roomId, accountId, edition: 'standard',
  id: String(Number(accountId) * 10 + i), enabled: false});
const claim = (i, accountId) => {
  const {roomId, edition, id} = target(i, accountId);
  return {action: 'claimManaged', accountId, roomId, leaseId: String(Number(id) + 100_000),
    roomLeaseId: sessions[i].leaseId, durationMinutes: 2, maxActions: 1, targets: [{edition, id, enable: false, pause: true}]};
};

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${tenant}/src/${tenant}/${name}.mjs`);
  const {createCenter, updateAccount} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {createSafety} = await load('safety');
  const {activeRoomLeases} = await load('safety-room');
  const {createOperations} = await load('operations');
  const {operationPlan} = await load('operations-evidence');
  const {controlStore} = await load('control-store');
  const {policyBody, releaseVersion} = await load('project-policy');
  const {createManagedSettings} = await load('managed-settings');
  const {operationCounts} = await load('project-runtime');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {transaction} = await import(`../${tenant}/src/runtime/transaction.mjs`);
  const core = (await load('ocean-core'))[tenant === 'orgbravo' ? 'createOrgbravoCore' : 'createOrgalphaCore'];

  async function open(t, sharedSpend) {
    let at = start;
    const now = () => at;
    const db = new DatabaseSync(':memory:'), feed = new DatabaseSync(':memory:');
    feed.exec(`CREATE TABLE live(accountId TEXT, roomId TEXT, anchorId TEXT, awemeId TEXT, name TEXT,
      startedAt INTEGER, reportedSpendFen INTEGER, reportedPaid INTEGER, PRIMARY KEY(accountId,roomId)) STRICT;
      CREATE TABLE ads(accountId TEXT, roomId TEXT, id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE paid(name TEXT, paidAt INTEGER) STRICT;`);
    const insert = feed.prepare('INSERT INTO live VALUES(?,?,?,?,?,?,?,?)');
    const addAd = feed.prepare('INSERT INTO ads VALUES(?,?,?)');
    for (const [i, {roomId, accountIds}] of sessions.entries()) {
      const name = '本地主播' + i;
      for (const accountId of accountIds) {
        const spend = accountId === shared ? sharedSpend : 1000;
        insert.run(accountId, roomId, String(1230 + i), 'host_' + i, name, at - 600_000, spend, spend ? 1 : 0);
        if (spend) addAd.run(accountId, roomId, target(i, accountId).id);
      }
      feed.prepare('INSERT INTO paid VALUES(?,?)').run(name, at - 1000);
    }
    const directory = feed.prepare('SELECT DISTINCT accountId FROM live');
    const costs = feed.prepare('SELECT accountId,sum(reportedSpendFen) AS spendFen FROM live GROUP BY accountId');
    const links = feed.prepare('SELECT awemeId,name FROM live WHERE accountId=?');
    const rooms = feed.prepare("SELECT *, 'LIVING' AS status, NULL AS endedAt FROM live WHERE accountId=?");
    const projects = feed.prepare(`SELECT id,id AS projectId,awemeId,reportedSpendFen AS spendFen,reportedPaid AS paid
      FROM ads JOIN live USING(accountId,roomId) WHERE accountId=?`);
    const count = feed.prepare('SELECT count(*) AS n FROM paid WHERE name=? AND paidAt>=? AND paidAt<?');
    const ocean = {directory: () => directory.all(), costs: () => costs.all(), awemes: id => links.all(id),
      rooms: id => rooms.all(id), detail: id => ({standard: projects.all(id).map(row => ({...row, enabled: true,
        budgetMode: 'BUDGET_MODE_DAY', budgetFen: 5000, bidFen: 500, bidField: 'cpa_bid', shows: 200, clicks: 20})),
        partial: false, marketing: [], tasks: [], materials: [], settingsAt: at, materialsAt: at, issues: []})};
    function orders(queries, signal, cutoffs) {
      signal?.throwIfAborted();
      return {asOf: at, partial: false, rows: queries.map(({name, from, to}, i) => {
        const through = cutoffs?.[i];
        return {name, from, to, partial: false, count: count.get(name, from, to ?? at).n,
          ...(through != null && {basis: {through, count: count.get(name, from, through).n}})};
      })};
    }
    const center = createCenter({db, now, ocean, orders: tenant === 'orgbravo' ? orders : null, adScope: 'account'});
    const store = createCenterStore(db);
    const base = policyBody({tenant, collectionPaused: false, collectionAccountIds: ids, controlAccountIds: ids,
      actions: ['disable', 'budgetFen'], maxBudgetFen: 100_000, maxBidFen: 0, managedLimits: {budgetFen: {
        maxValueFen: 100_000, maxIncreaseBps: 1000, maxIncreaseFen: 5000, maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 8000}}});
    const policyVersion = releaseVersion(base, {collectionAccountIds: ids}, {publishedAt: at - 1000});
    const settings = createManagedSettings({db, now, project: {...base, policyVersion},
      accounts: () => directory.all().map(row => row.accountId), busy: time => Object.values(operationCounts(db, time)).some(Boolean)});
    const projectPolicy = {...base, policyVersion, managedLimits: settings.effective(), settingsVersion: settings.version()};
    const growth = {autonomous: true, mode: 'continuous', allowBid: false, allowRate: false, allowEnable: false,
      expiresAt: at + 6 * 3600_000, plannedEndAt: at + 6 * 3600_000, policyVersion, settingsVersion: settings.version(),
      maxRoomSpendFen: 50_000, maxAccountRiskFen: 50_000, maxIncreaseFen: 1000,
      maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 3000};
    const access = new Map(devices.map(deviceId => {
      const limit = {deviceId, principal: deviceId, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
      return [deviceId, {...scopeOf(limit, initialPolicy(limit, false), new Map()), operatorId: deviceId, adminAccountIds: ids}];
    }));
    const {write, reconciliation} = core({projectPolicy, socketPath: '/dev/null/offline.sock'});
    const deps = {db, now, snapshot: center.snapshot, readDetail: ocean.detail, write, reconciliation, projectPolicy};
    const safety = createSafety({...deps, scopeFor: id => access.get(id)});
    const ops = createOperations({...deps, safety, deviceExpiresAt: null, refresh: center.refresh,
      controlIdsFor: id => access.get(id).controlAccountIds});
    t.after(async () => {
      await ops.close();
      await safety.close();
      await center.close();
      feed.close();
      const sent = db.prepare('SELECT count(*) AS n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n;
      db.close();
      assert.equal(sent, 0);
    });
    await center.tick();
    center.refresh(devices[0], ids, ids);
    await center.tick();
    const view = () => center.snapshot(devices[0], ids);
    const send = (i, body) => safety.dispatch(devices[i], body);
    const startRoom = (i, change) => send(i, {action: 'startRoom', ...sessions[i], ...goal, growth, ...change});
    const stop = i => send(i, {action: 'stopRoom', ...sessions[i]});
    const control = (i, body) => ops.dispatch(devices[i], body);
    const active = () => [...activeRoomLeases(db, at)].map(row => [row.roomId, row.accountId]).sort();
    function refreshAccount(id, kind, value) {
      const account = store.accounts().find(row => row.accountId === id);
      updateAccount(store, account, kind, value, at, day, false);
      store.save(account, flags[kind]);
    }
    function addObject() {
      at += 1000;
      addAd.run(shared, sessions[0].roomId, target(0, shared).id);
      refreshAccount(shared, 'detail', ocean.detail(shared));
    }
    function changeAnchor() {
      at += 1000;
      feed.prepare("UPDATE live SET anchorId='1298',awemeId='host_new' WHERE roomId=?").run(sessions[0].roomId);
      for (const id of sessions[0].accountIds) {
        refreshAccount(id, 'awemes', ocean.awemes(id));
        refreshAccount(id, 'rooms', ocean.rooms(id));
        refreshAccount(id, 'detail', ocean.detail(id));
      }
    }
    return {db, now, view, safety, send, control, growth, startRoom, stop, active, addObject, changeAnchor, refreshAccount,
      advance(ms) { at += ms; }};
  }

  test(tenant + ' 同户跨场独占，重复授权不续期，失败的户组不留下部分授权', async t => {
    const f = await open(t, 100);
    const firstLease = await f.startRoom(0);
    f.advance(1000);
    await assert.rejects(f.startRoom(0), /编号已使用/u);
    await assert.rejects(f.startRoom(0, {leaseId: '1280'}), /本场已有/u);
    await assert.rejects(f.startRoom(1), /1299.*跨场写入/u);
    await assert.rejects(f.control(1, {...claim(1, shared), roomLeaseId: firstLease.leaseId}), {status: 409});
    assert.deepEqual(f.active(), sessions[0].accountIds.map(id => [sessions[0].roomId, id]));
    assert.equal(f.db.prepare('SELECT leaseUntil FROM td_safety_room_lease').get().leaseUntil, firstLease.leaseUntil);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_safety_room_member WHERE accountId=?').get(second).n, 0);
    await f.control(0, claim(0, shared));
    await f.stop(0);
    await assert.rejects(f.startRoom(0), /编号已使用/u);
    await f.startRoom(1);
    await f.control(1, claim(1, shared));
    await f.stop(0);
    assert.deepEqual(f.active(), sessions[1].accountIds.map(id => [sessions[1].roomId, id]));
    assert.equal(f.db.prepare('SELECT roomId FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().roomId, sessions[1].roomId);
  });

  test(tenant + ' 仅双方显式自主且空户证据完整可共享，主户各自领单，只读户不可调控或新建', async t => {
    const f = await open(t, 0);
    await f.startRoom(0);
    await f.startRoom(1);
    assert.equal(f.active().length, 4);
    assert.equal(f.db.prepare(`SELECT count(*) AS n FROM td_safety_event WHERE action='startRoom' AND accountId=?
      AND json_extract(evidence,'$.readOnly')=1`).get(shared).n, 2);
    for (const [i, {roomId, leaseId}] of sessions.entries()) {
      await assert.rejects(f.control(i, claim(i, shared)), /只读/u);
      assert.throws(() => f.safety.checkCreation(devices[i], {roomId, roomLeaseId: leaseId, accountId: shared}), /只读/u);
      assert.throws(() => f.safety.growthAuthorization(devices[i], {target: target(i, shared), roomLeaseId: leaseId}), /只读/u);
      await f.control(i, claim(i, ids[i]));
      await f.send(i, {action: 'renewRoom', ...sessions[i]});
    }
    await f.stop(0);
    assert.deepEqual(f.active(), sessions[1].accountIds.map(id => [sessions[1].roomId, id]));
    await assert.rejects(f.control(1, claim(1, shared)), /只读/u);
    await f.stop(1);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_safety_room_member').get().n, 0);
  });

  test(tenant + ' 只读户出现可操作对象时，主户最终校验及只读户直接提交均被拦截，两场一起失效', async t => {
    const f = await open(t, 0);
    await f.startRoom(0);
    await f.startRoom(1);
    const lease = await f.control(0, claim(0, first));
    const plan = {...operationPlan(f.view(), target(0, first), 'managed', f.now()), leaseId: lease.leaseId};
    const guard = () => transaction(f.db, () => f.safety.guard(devices[0], plan));
    assert.ok(guard() > f.now());
    f.addObject();
    assert.throws(guard, /只读关联户/u);
    const manual = operationPlan(f.view(), target(0, shared), 'manual', f.now());
    assert.throws(() => f.safety.guard(devices[0], manual), /停止本场托管/u);
    const ledger = controlStore(f.db), owner = 'operations:local', request = '12500';
    ledger.reserve(request, devices[0], owner, manual, f.now(), f.now() + 10_000);
    assert.ok(ledger.claim(request, owner, f.now()));
    assert.throws(() => ledger.send(request, owner, 0, f.now(), f.now() + 5000), /只读/u);
    assert.equal(ledger.get(request).state, 'checking');
    assert.ok(ledger.revoke(f.now(), devices[0], request));
    f.safety.expire();
    assert.deepEqual(f.active(), []);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().n, 0);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM td_safety_event WHERE action='stopRoom' AND reason LIKE '%只读关联户%'").get().n, 4);
  });

  test(tenant + ' 历史模式与自主模式不共享，空户已有当日消耗时仍需独占', async t => {
    const f = await open(t, 0);
    const {autonomous, ...legacy} = f.growth;
    legacy.expiresAt = f.now() + 60_000;
    await f.startRoom(0, {growth: legacy});
    await assert.rejects(f.startRoom(1), /跨场写入/u);
    await f.stop(0);
    await f.startRoom(1);
    await assert.rejects(f.startRoom(0, {leaseId: '1281', growth: legacy}), /跨场写入/u);
    await f.stop(1);
    f.advance(1000);
    f.refreshAccount(shared, 'cost', 1);
    await f.startRoom(0, {leaseId: '1282'});
    await assert.rejects(f.startRoom(1, {leaseId: '1283'}), /跨场写入/u);
  });

  test(tenant + ' 只读户明细不完整时不能续期或转为可写户，新授权仍需独占', async t => {
    const f = await open(t, 0);
    await f.startRoom(0);
    f.advance(1000);
    const account = f.view().accounts.find(row => row.accountId === shared);
    f.refreshAccount(shared, 'detail', {...account.detail, partial: true, issues: ['standardList'],
      settingsAt: f.now(), materialsAt: f.now()});
    assert.equal(f.view().accounts.find(row => row.accountId === shared).detailPartial, true);
    await assert.rejects(f.send(0, {action: 'renewRoom', ...sessions[0]}), {status: 409});
    assert.deepEqual(f.active(), []);
    await f.startRoom(0, {leaseId: '1284'});
    await assert.rejects(f.startRoom(1), /跨场写入/u);
  });

  test(tenant + ' 零消耗但已存在广告对象不能共享，两次申请均保留完整户组校验', async t => {
    const f = await open(t, 0);
    f.addObject();
    await assert.rejects(f.startRoom(0, {accountIds: [first]}), /全部关联广告户/u);
    await f.startRoom(0);
    await assert.rejects(f.startRoom(1), /跨场写入/u);
    await assert.rejects(f.startRoom(1, {accountIds: [second]}), /全部关联广告户/u);
  });

  test(tenant + ' 换主播后旧授权与子租约都撤销，不能续期或沿用旧租约', async t => {
    const f = await open(t, 100);
    await f.startRoom(0);
    const child = await f.control(0, claim(0, first));
    f.changeAnchor();
    assert.equal(f.view().rooms.find(row => row.roomId === sessions[0].roomId).awemeId, 'host_new');
    await assert.rejects(f.send(0, {action: 'renewRoom', ...sessions[0]}), {status: 409});
    assert.deepEqual(f.active(), []);
    assert.equal(f.db.prepare('SELECT leaseUntil FROM td_managed_lease WHERE leaseId=?').get(child.leaseId).leaseUntil, null);
    await assert.rejects(f.startRoom(0), /编号已使用/u);
    const reasons = f.db.prepare("SELECT reason FROM td_safety_event WHERE action='stopRoom'").all();
    assert.equal(reasons.length, 2);
    assert.ok(reasons.every(row => row.reason.includes('主播')));
  });

  test(tenant + ' 共享户人工接管同时撤销两场，影子授权不领单且在授权到期时释放', async t => {
    const f = await open(t, 0);
    const expiresAt = f.now() + 10_000;
    const lease = await f.startRoom(0, {growth: {...f.growth, mode: 'shadow', expiresAt}});
    assert.equal(lease.leaseUntil, expiresAt);
    await assert.rejects(f.control(0, claim(0, first)), /影子模式/u);
    await f.startRoom(1);
    f.advance(10_000);
    await assert.rejects(f.send(0, {action: 'renewRoom', ...sessions[0]}), {status: 409});
    assert.deepEqual(f.active(), sessions[1].accountIds.map(id => [sessions[1].roomId, id]));
    await f.startRoom(0, {leaseId: '1277'});
    await f.send(0, {action: 'takeover', roomId: sessions[1].roomId, accountId: shared, reason: '本地接管核验'});
    assert.deepEqual(f.active(), []);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_safety_room_member').get().n, 0);
  });
}
