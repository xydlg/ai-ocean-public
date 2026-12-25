import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createServerOrders} from '../orgbravo/src/orgbravo/server-orders.mjs';

const day = '2026-12-24', start = Date.parse(day + 'T14:16:40+08:00');
const deviceId = 'desk', accountId = '388661', accountIds = [accountId], id = '388662';
const roomId = '388663', anchorId = '388664', awemeId = 'local_38866', name = '本地主播';
const lease = {roomId, accountIds, leaseId: '388665'};
const live = {roomId, anchorId, awemeId, startedAt: start - 600_000, endedAt: null, status: 'LIVING',
  reportedSpendFen: 4000, reportedPaid: 2};
const goal = {targetCostFen: 2500, targetOrders: 40};
const versions = {policyVersion: 'ab'.repeat(32), settingsVersion: 'cd'.repeat(32)};
const caps = {maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 4000};
const growth = {...versions, ...caps, autonomous: true, mode: 'continuous', allowBid: false, allowEnable: false,
  allowRate: false, expiresAt: start + 1_800_000, plannedEndAt: start + 1_800_000, maxRoomSpendFen: 80_000, maxAccountRiskFen: 60_000};
const projectPolicy = {...versions, actions: ['disable', 'budgetFen'], maxBudgetFen: 100_000, maxBidFen: 0,
  managedLimits: {budgetFen: {...caps, maxValueFen: 100_000, maxIncreaseBps: 1000}}};
const entry = {edition: 'standard', id, pause: true, enable: false};
const target = {roomId, accountId, edition: 'standard', id, enabled: false};
const claim = {action: 'claimManaged', roomId, accountId, leaseId: '388666', roomLeaseId: lease.leaseId,
  durationMinutes: 2, maxActions: 1, targets: [entry]};
const partial = {issues: ['marketingOwner', 'materialsMarketing'],
  counts: {missingProjectId: 1, materialsUnverified: 1, materialMismatch: 2}};
const conflict = {status: 409};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenter, readFailure, updateAccount} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {roomGroups, saveOrders, orderSamples} = await load('center-rooms');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {createOcean} = await load('ocean');
  const {oceanPaths} = await load('ocean-data');
  const {marketingOwnerCounts} = await load('ocean-detail');
  const {readLimit} = await load('ocean-throttle');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {managedDataIssue, validDataHold} = await load('directory-coverage');
  const {parseServerJson} = await load(company === 'orgbravo' ? 'server-config' : 'client-validation');
  const core = (await load('ocean-core'))[company === 'orgbravo' ? 'createOrgbravoCore' : 'createOrgalphaCore'];
  const transport = await load('ocean-transport');
  const createThrottle = transport.createOrgbravoReadThrottle ?? transport.createOrgalphaReadThrottle;
  const appId = (await load('spi-protocol'))[company + 'AppId'];
  const wire = value => parseServerJson(Buffer.from(JSON.stringify(value)));

  async function open(t, feedback) {
    let at = start;
    const now = () => at;
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const identity = [{awemeId, name}];
    const directory = [{accountId, name}];
    const orderNames = {[awemeId]: name};
    store.directory(directory, at);
    const [row] = store.accounts();
    updateAccount(store, row, 'awemes', identity, at, day);
    updateAccount(store, row, 'cost', 0, at, day);
    updateAccount(store, row, 'rooms', [], at, day, false);
    store.save(row, 0);
    const gate = createThrottle();
    const get = transport.createOceanTransport({throttle: gate, appId, socketPath: '', root: 'http://127.0.0.1:1/open_api/',
      apiTimeoutMs: 1000, grantTimeoutMs: 1000, maxResponseBytes: 1024});
    const ocean = createOcean({get, readAccounts: async () => store.snapshotAccounts()});
    const orders = company === 'orgbravo' && createServerOrders({now, tokenFile: '/dev/null/unused'});
    const center = createCenter({db, now, ocean, orderNames, orders: orders ? orders.read : null, adScope: 'account',
      managedAccounts: time => safety.roomAccounts(time), monitoredAccounts: time => safety.monitoredAccounts(time)});
    const limit = {deviceId, principal: deviceId, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const policy = initialPolicy(limit, false);
    const scopeFor = key => key === deviceId && {...scopeOf(limit, policy, new Map()), operatorId: key};
    const {write, reconciliation} = core({projectPolicy, socketPath: '/dev/null/offline.sock'});
    const deps = {db, now, snapshot: center.snapshot, readDetail: store.detail, write, reconciliation, projectPolicy};
    const safety = createSafety({...deps, scopeFor});
    const ops = createOperations({...deps, safety, deviceExpiresAt: null, refresh: center.refresh,
      controlIdsFor: key => scopeFor(key).controlAccountIds});
    t.after(async () => {
      await ops.close();
      await safety.close();
      await center.close();
      if (orders) await orders.close();
      const sent = db.prepare('SELECT requestId FROM td_control_receipt WHERE sentAt IS NOT NULL').all();
      db.close();
      assert.deepEqual(sent, []);
      assert.ok(Object.values(ocean.readStats().paths).every(row => !row.requests));
    });
    await center.tick();

    function collect(elapsed, {issues = [], counts, changes, age = 0, omitDetail = false} = {}) {
      at = start + elapsed;
      store.directory(directory, at);
      const [account] = store.accounts();
      if (account.data.rooms.rows.some(row => row.anchorId !== (changes?.anchorId ?? anchorId))) {
        updateAccount(store, account, 'rooms', [], at - 1, day, false);
      }
      updateAccount(store, account, 'awemes', identity, at, day);
      updateAccount(store, account, 'cost', 4000, at, day);
      updateAccount(store, account, 'rooms', [{...live, ...changes}], at, day, false);
      if (!omitDetail) {
        const ad = {id, projectId: id, awemeId, enabled: true, spendFen: 4000, paid: 2, shows: 1000, clicks: 25,
          budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidField: 'cpa_bid', bidFen: 500};
        const detail = {standard: [ad], marketing: [], tasks: [], materials: [], partial: !!issues.length,
          issues, settingsAt: at - age, materialsAt: at - age};
        if (counts) Object.defineProperty(detail, marketingOwnerCounts, {value: counts});
        updateAccount(store, account, 'detail', detail, at - age, day);
      }
      store.save(account, flags.awemes | flags.cost | flags.rooms | (omitDetail ? 0 : flags.detail | flags.verifiedDetail));
      if (!orders) return;
      const groups = roomGroups(store.accounts(), at, orderNames);
      const rows = groups.map(({query}) => ({...query, count: 2, partial: false, basis: {through: at, count: 2}}));
      if (groups.length) saveOrders(store, groups, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at,
        groups.map(group => orderSamples(group, at)));
    }

    const send = body => safety.dispatch(deviceId, body);
    const view = () => wire(center.snapshot(deviceId, accountIds, 'summary'));
    const active = () => db.prepare('SELECT * FROM td_safety_room_lease').get();
    const control = body => ops.dispatch(deviceId, body);
    const startRoom = () => send({action: 'startRoom', ...lease, ...goal, ...(feedback && {growth: feedback})});
    const renew = () => send({action: 'renewRoom', ...lease});
    const stop = () => send({action: 'stopRoom', ...lease});
    async function limitReport(code) {
      const path = oceanPaths.report;
      const limit = readLimit(path, accountId, code, {'retry-after': '20'});
      gate.coolDown(limit.retryAfterMs, path, accountId, limit.cooldownScope, code);
      await center.tick();
      assert.ok(gate.readStats().paths[path].cooldownRejected > 0);
    }
    return {db, now, safety, control, collect, view, active, startRoom, renew, stop, limitReport, tick: center.tick,
      advance(elapsed) { at = start + elapsed; },
      failRead(code) {
        const [account] = store.accounts();
        account.data.detail = readFailure(account.data.detail, at, new transport.OceanApiError('business', code));
        store.save(account, 0);
      },
      revoke() { policy.managedIds = []; }};
  }

  for (const feedback of [null, growth]) {
    test(company + (feedback ? ' 自主' : ' 整场') + ' 归属暂缺和报表不全保持原心跳，撤销子租约，完整新样本经续租复核后恢复', async t => {
      const f = await open(t, feedback);
      f.collect(0);
      const started = await f.startRoom();
      assert.equal(started.dataHold, undefined);
      const original = JSON.parse(f.active().sample).growth;
      assert.equal((await f.control(claim)).leaseUntil, start + 90_000);
      f.collect(30_000, partial);
      const view = f.view();
      assert.equal(view.accounts[0].detailOwnerPending, true);
      assert.equal(managedDataIssue(view, view.rooms[0]), 'partial');
      f.safety.tick();
      assert.equal(f.active().leaseUntil, started.leaseUntil);
      const expected = {since: start + 30_000, reason: 'partial'};
      assert.deepEqual(JSON.parse(f.active().sample).dataHold, expected);
      assert.equal(f.db.prepare('SELECT leaseUntil FROM td_managed_lease WHERE leaseId=?').get(claim.leaseId).leaseUntil, null);
      await assert.rejects(f.control({action: 'renewManaged', roomId, accountId, leaseId: claim.leaseId}), conflict);
      const next = {...claim, leaseId: '388667'};
      for (let elapsed = 30_000; elapsed <= 360_000; elapsed += 30_000) {
        if (elapsed > 30_000) f.collect(elapsed, {issues: [elapsed % 60_000 ? 'marketingList' : 'standardReport']});
        if (elapsed === 240_000) await f.tick();
        const renewed = wire(await f.renew());
        assert.equal(renewed.leaseId, lease.leaseId);
        assert.equal(renewed.leaseUntil, f.now() + 90_000);
        assert.deepEqual(renewed.dataHold, expected);
        assert.ok(validDataHold(renewed.dataHold, f.now()));
        assert.equal(f.active().createdAt, start);
        assert.deepEqual(JSON.parse(f.active().sample).growth, original);
        if (feedback) assert.deepEqual(renewed.strategyHistory, []);
        await assert.rejects(f.control(next), conflict);
        assert.throws(() => f.safety.checkCreation(deviceId, {...target, roomLeaseId: lease.leaseId}), conflict);
        assert.throws(() => f.safety.growthAuthorization(deviceId, {target, roomLeaseId: lease.leaseId}), conflict);
      }
      f.collect(390_000, {age: 120_000});
      assert.deepEqual((await f.renew()).dataHold, expected);
      f.collect(420_000);
      f.safety.tick();
      await assert.rejects(f.control(next), conflict);
      const resumed = await f.renew();
      assert.equal(resumed.leaseId, lease.leaseId);
      assert.equal(resumed.dataHold, undefined);
      assert.deepEqual(JSON.parse(f.active().sample).growth, original);
      assert.ok((await f.control(next)).leaseUntil > f.now());
      assert.equal(f.db.prepare("SELECT count(*) n FROM td_safety_event WHERE action='stopRoom'").get().n, 0);
    });
  }

  for (const code of [40130, 429]) {
    test(company + ' 报表 ' + code + ' 后不使用过期缓存，保持等待到正常轮次完整回读', async t => {
      const f = await open(t, null);
      f.collect(0, {age: 100_000});
      await f.startRoom();
      await f.limitReport(code);
      const view = f.view();
      assert.equal(view.health.throttled, code === 429);
      assert.equal(view.accounts[0].detailAt, null);
      assert.equal(managedDataIssue(view, view.rooms[0]), 'limited');
      const first = await f.renew();
      assert.deepEqual(first.dataHold, {since: start, reason: 'limited'});
      await assert.rejects(f.control(claim), conflict);
      f.collect(60_000, {omitDetail: true});
      const waiting = await f.renew();
      assert.equal(waiting.dataHold.since, start);
      await assert.rejects(f.control(claim), conflict);
      f.collect(90_000);
      assert.equal((await f.renew()).dataHold, undefined);
      assert.ok((await f.control(claim)).leaseUntil > f.now());
    });
  }

  for (const code of [40130, 50000, 51010]) {
    test(company + ' 本户报表 ' + code + ' 后原场次快照超过 120 秒只能续租等待，数据恢复后才可领单', async t => {
      const f = await open(t, growth);
      f.collect(0, {age: 100_000});
      await f.startRoom();
      if (code === 40130) await f.limitReport(code);
      else f.failRead(code);
      const hold = {reason: code === 40130 ? 'limited' : 'retrying', since: start};
      for (const elapsed of [0, 60_000, 120_000, 180_000, 240_000]) {
        f.advance(elapsed);
        const view = f.view();
        assert.equal(view.health.throttled, false);
        assert.equal(managedDataIssue(view, view.rooms[0]), hold.reason);
        assert.deepEqual((await f.renew()).dataHold, hold);
        assert.equal(JSON.parse(f.active().sample).counters.roomAt, start);
        await assert.rejects(f.control(claim), conflict);
      }
      f.collect(270_000);
      assert.equal((await f.renew()).dataHold, undefined);
      assert.ok((await f.control(claim)).leaseUntil > f.now());
    });
  }

  test(company + ' 同场连续三轮归属缺项、限流和报表异常，恢复不更换授权、不补发操作', async t => {
    const f = await open(t, growth);
    f.collect(0);
    const initial = await f.startRoom();
    const original = JSON.parse(f.active().sample).growth;
    const events = new Map([[30, partial], [600, 40130], [1710, 50000], [1720, 51010], [1730, partial]]);
    const pauses = [], resumes = [];
    let since;
    for (let seconds = 10; seconds < 1800; seconds += 10) {
      if (seconds % 30 && !events.has(seconds)) continue;
      const input = events.get(seconds);
      if (typeof input === 'number') {
        f.advance(seconds * 1000);
        f.failRead(input);
      } else f.collect(seconds * 1000, input);
      if (seconds % 240 === 0) await f.tick();
      f.safety.tick();
      assert.ok(f.active(), '原托管在第 ' + seconds + ' 秒意外失效');
      if (seconds % 30) {
        assert.equal(JSON.parse(f.active().sample).dataHold.since, start + since * 1000);
        await assert.rejects(f.control(claim), conflict);
        continue;
      }
      const renewed = await f.renew();
      assert.equal(renewed.leaseId, initial.leaseId);
      assert.equal(f.active().createdAt, start);
      assert.deepEqual(JSON.parse(f.active().sample).growth, original);
      if (input) {
        since = seconds;
        pauses.push(seconds);
        assert.equal(renewed.dataHold.since, start + since * 1000);
        await assert.rejects(f.control(claim), conflict);
      } else {
        assert.equal(renewed.dataHold, undefined);
        if (since) resumes.push(seconds);
        since = undefined;
      }
    }
    assert.deepEqual(pauses, [30, 600, 1710]);
    assert.deepEqual(resumes, [60, 630, 1740]);
    assert.equal(f.db.prepare("SELECT count(*) n FROM td_safety_event WHERE action='stopRoom'").get().n, 0);
    assert.ok((await f.control(claim)).leaseUntil > f.now());
  });

  test(company + ' 等待期间授权目录过期，即使本地报表完整也不能沿用原租约', async t => {
    const f = await open(t, growth);
    f.collect(0);
    await f.startRoom();
    for (let seconds = 60; seconds <= 240; seconds += 60) {
      f.collect(seconds * 1000, partial);
      assert.equal((await f.renew()).dataHold.since, start + 60_000);
    }
    f.collect(300_000);
    f.safety.tick();
    assert.equal(f.active(), undefined);
    await f.tick();
    await assert.rejects(f.renew(), conflict);
    await assert.rejects(f.control(claim), conflict);
  });

  for (const reason of ['过期', '撤权', '停止', '下播', '换人', '确认冲突', '授权截止']) {
    test(company + ' 等待期间' + reason + '后同场数据恢复仍不能自动重启', async t => {
      const until = start + 60_000;
      const f = await open(t, reason === '授权截止' ? {...growth, expiresAt: until} : growth);
      f.collect(0);
      const first = await f.startRoom();
      f.collect(30_000, partial);
      const held = await f.renew();
      assert.equal(held.dataHold.reason, 'partial');
      if (reason === '停止') assert.equal((await f.stop()).leaseUntil, null);
      if (reason === '撤权') f.revoke();
      const elapsed = reason === '过期' ? 120_000 : 60_000;
      if (reason === '授权截止') assert.equal(held.leaseUntil, until);
      const changes = reason === '下播' ? {status: 'END', endedAt: until} : reason === '换人' ? {anchorId: '388699'} : {};
      const counts = reason === '确认冲突' ? {...partial.counts, parentConflict: 1} : partial.counts;
      f.collect(elapsed, {...partial, changes, counts});
      f.safety.expire();
      assert.equal(f.active(), undefined);
      f.collect(elapsed + 1000);
      await assert.rejects(f.renew(), conflict);
      assert.equal(f.active(), undefined);
      assert.equal(first.leaseId, held.leaseId);
    });
  }
}
