import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {validateEvidence as validateOrgbravo} from '../../oceanengine-core-3.88.6/api/control-evidence.mjs';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {createReconciliation} from '../../oceanengine-core-3.88.6/api/control-reconciliation.mjs';
import {loadRuntime} from '../../oceanengine-core-3.88.6/api/orgbravo-runtime.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const core = new URL('../../oceanengine-core-3.88.6/', import.meta.url);
const runtime = await loadRuntime(new URL('orgbravo-runtime/', core));
async function loadOrgalphaGateway() {
  const folder = mkdtempSync(join(tmpdir(), 'deadline-gateway-'));
  try {
    symlinkSync(core, join(folder, 'core'), 'dir');
    cpSync(new URL('gateway/', core), join(folder, 'gateway'), {recursive: true});
    return await import(join(folder, 'gateway/src/orgalpha/gateway-evidence.mjs'));
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
}

const {validateEvidence: validateOrgalpha} = await loadOrgalphaGateway();
const accounts = ['383101', '383102'], [accountId] = accounts, roomId = '383103', leaseId = '383104';
const device = 'local', requestId = '383105', id = '383106', awemeId = 'session_383';
const day = Math.ceil(Date.now() / 86_400_000) * 86_400_000;
const noon = day + 4 * 3_600_000, midnight = day + 16 * 3_600_000;
const targetScope = {roomId, accountId, id, edition: 'standard'};
const claim = {action: 'claimManaged', leaseId, roomId, accountId, durationMinutes: 2, maxActions: 1};
const roomLease = {roomId, leaseId: '383108', accountIds: accounts};
const commit = {action: 'commit', requestId, confirmParentId: null}, review = {action: 'review', requestId};
const key = {requestId, step: 1};
const versions = {policyVersion: 'a'.repeat(64), settingsVersion: 'b'.repeat(64)};
const limits = {maxIncreaseFen: 1000, maxRoomIncreaseFen: 2000, maxAccountIncreaseFen: 2000};
const policy = {...versions, actions: ['enable', 'disable', 'budgetFen'], maxBudgetFen: 50_000,
  managedLimits: {budgetFen: {...limits, maxValueFen: 50_000, maxIncreaseBps: 1000}},
  maxBidFen: 0, collectionPaused: false};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createOperations} = await load('operations');
  const {createSafety} = await load('safety');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {managedEvidenceUntil} = await load('operations-leases');
  const {inspectManaged} = await load('managed-policy');
  const {createCenterStore, flags} = await load('center-store');
  const {decisionEvidence, managedContext, managedObject, managedReadings, matches, readEvidence} = await load('operations-evidence');
  const {oceanPaths} = await load('ocean-data');
  const {readControlDetail} = await load('ocean-detail');
  const orgbravo = company === 'orgbravo';
  const validateEvidence = orgbravo ? input => validateOrgbravo({...input, runtime}) : validateOrgalpha;

  function state(at, first, queryAge, window) {
    const old = at - 70_000;
    const observedAt = first === '归因分户首笔' ? at - 20_000 : at;
    const rows = accounts.map((key, i) => ({accountId: key, awemes: [{awemeId}], costFen: 100, stale: false,
      costAt: first === '关联户日报' && i ? old : at, detailAt: first === '本户明细' && !i ? old : at}));
    const room = {roomId, accountIds: accounts, awemeId, anchorId: '383107', status: 'LIVING', partial: false,
      startedAt: at - 600_000, endedAt: null, observedAt,
      liveByAccount: accounts.map((key, i) => ({accountId: key, at: first === '本户在播' && !i ? old : observedAt})),
      spendByAccount: accounts.map((key, i) => ({accountId: key, fen: 100,
        at: first === '归因分户首笔' && i ? old : observedAt}))};
    if (window) {
      room.startedAt = noon - 1_800_000;
      if (orgbravo) Object.assign(room, {spendScope: 'selectedAccounts', orderScope: 'anchorRoom', spendCoverage: 'confirmed'});
      for (const [i, row] of rows.entries()) {
        row.budgetCoverage = 'confirmed';
        row.costFen = i ? 0 : window.spendFen;
        room.spendByAccount[i].fen = row.costFen;
      }
      if (!window.missing) rows[1].costAt = at - queryAge;
    }
    if (queryAge !== undefined && (!window || window.missing)) {
      Object.assign(rows[1], {costFen: null, costAt: null, stale: true, detailAt: null,
        costQueriedAt: queryAge === null ? null : at - queryAge});
      room.spendByAccount[1].fen = 0;
    }
    if (orgbravo) {
      const through = first === '核算首笔' || first === '同期实单' ? old : at;
      const spendFen = room.spendByAccount.reduce((sum, item) => sum + item.fen, 0);
      const orderCount = window?.paid ?? 2;
      Object.assign(room, {ordersAt: first === '同期实单' ? old : at, orderCount, sessionSpendFen: spendFen,
        costBasis: {firstAt: through, through, orderCount, spendFen, unmatchedSpendFen: 0}});
    } else {
      room.adEligible = true;
      room.adSamples = room.spendByAccount.map(row => ({...row, paid: row.fen ? window?.paid ?? 1 : 0}));
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
      room.adAttribution = room.orderAnalysis.adAttribution;
      delete room.adSamples;
    }
    return {company, version: '2.0', asOf: at, rooms: [room], accounts: rows, controlAccountIds: accounts,
      health: {directoryReady: true, directoryAt: first === '目录' ? at - 250_000 : at, ordersEnabled: orgbravo,
        safetyEnabled: !!window}};
  }

  async function start(t, first, {committedClock, amount, legacy, queryAge, mode, missing, single} = {}) {
    const at = first === '北京零点' ? midnight - 50_000 : noon;
    const folder = mkdtempSync(join(tmpdir(), 'deadline383-'));
    const db = new DatabaseSync(join(folder, 'operations.sqlite'));
    const reader = new DatabaseSync(db.location(), {readOnly: true});
    const source = new DatabaseSync(join(folder, 'source.sqlite'));
    const ledger = openTenantLedger(company, join(folder, 'gateway.sqlite'));
    let operations, safety, gateway;
    t.after(async () => {
      await operations?.close();
      await safety?.close();
      gateway?.stop();
      ledger.close();
      source.close();
      reader.close();
      db.close();
      rmSync(folder, {recursive: true, force: true});
    });
    db.exec('CREATE TABLE samples(at INTEGER NOT NULL, view TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO samples VALUES(?,?)').run(at, JSON.stringify(state(at, first, queryAge)));
    const clock = (committedClock ? reader : db).prepare('SELECT at FROM samples');
    const now = () => clock.get().at;
    const sample = db.prepare('SELECT view FROM samples');
    const data = createCenterStore(source);
    data.directory(accounts.map(accountId => ({accountId, name: accountId})), at);
    const ad = {id, projectId: id, awemeId, enabled: !single || !!amount, spendFen: 100, paid: 1,
      budgetMode: 'BUDGET_MODE_DAY', budgetFen: 10_000};
    const detail = standard => JSON.stringify({partial: false, standard, tasks: [], marketing: [], materials: []});
    if (!mode) data.setDetail(accountId, at, detail([ad]));
    source.exec('CREATE TABLE submissions(requestId TEXT PRIMARY KEY, command TEXT NOT NULL) STRICT');
    const record = source.prepare('INSERT INTO submissions VALUES(?,?)');
    const count = source.prepare('SELECT count(*) n FROM submissions');
    function snapshot() {
      const view = JSON.parse(sample.get().view);
      view.accounts[0].detail = data.detail(accountId);
      if (mode && view.accounts[1].detailAt != null) view.accounts[1].detail = data.detail(accounts[1]);
      return view;
    }
    function write({signal, ...command}, receipt) {
      signal.throwIfAborted();
      if (legacy) return {ok: record.run(receipt.requestId, JSON.stringify(command)).changes === 1};
      const plan = validateEvidence({...receipt, command});
      assert.ok(matches(plan, 0, readEvidence(data.detail(accountId), plan.identity)));
      const input = {...receipt, command: bindEvidence(command, receipt.evidence), now: now()};
      if (!ledger.reserve(input, policy).fresh) throw new Error('重复派发');
      ledger.markSending(input, policy);
      const result = record.run(receipt.requestId, JSON.stringify(command));
      ledger.settle({...input, state: 'accepted', receipt: {row: result.lastInsertRowid}});
      return {ok: result.changes === 1};
    }
    gateway = createReconciliation({ledger, bindEvidence, validateEvidence, readControlDetail, readEvidence, matches, oceanPaths, now});
    const reconciliation = {lookup: gateway.handle.bind(null, '/receipt'), verify: gateway.handle.bind(null, '/verify'),
      cancel: gateway.handle.bind(null, '/cancel')};
    const deps = {db, now, snapshot, readDetail: data.detail, write, ...(!legacy && {projectPolicy: policy, reconciliation})};
    if (mode) {
      const limit = {deviceId: device, principal: device, maxViewIds: accounts, maxControlIds: accounts, deviceExpiresAt: null};
      const rights = {...scopeOf(limit, initialPolicy(limit, false), new Map()), operatorId: device};
      safety = createSafety({...deps, scopeFor: key => key === device ? rights : undefined});
    }
    operations = createOperations({...deps, safety, deviceExpiresAt: null,
      controlIdsFor: () => data.accounts().map(row => row.accountId),
      refresh: () => data.request(accountId, flags.detail)});
    const dispatch = body => operations.dispatch(device, body);
    if (mode) {
      const growth = {...versions, ...limits, mode, expiresAt: at + 1_200_000, allowEnable: false, allowBid: false,
        allowRate: false, maxRoomSpendFen: 90_000, maxAccountRiskFen: 60_000};
      for (let minute = 0; minute <= 10; minute++) {
        const time = at - (10 - minute) * 60_000;
        const metrics = {spendFen: 6500 + 300 * minute, paid: 10 + Math.floor(minute / 2), shows: 500 + 10 * minute};
        const view = state(time, first, missing && minute < 10 ? 0 : queryAge, {...metrics, missing: missing && minute === 10});
        db.prepare('UPDATE samples SET at=?,view=?').run(time, JSON.stringify(view));
        data.setDetail(accountId, time, detail([{...ad, ...metrics, clicks: 200, bidField: 'cpa_bid', bidFen: 1500}]));
        data.setDetail(accounts[1], time, detail([]));
        await safety.dispatch(device, minute ? {action: 'renewRoom', ...roomLease} :
          {action: 'startRoom', ...roomLease, targetCostFen: 1000, targetOrders: 100, growth});
      }
    }
    const budgetFen = mode ? 10_500 : single ? 11_000 : 9000;
    const target = {...targetScope, ...(amount ? {budgetFen} : {enabled: !!single})};
    const grant = amount ? {budgetLimit: {from: ad.budgetFen, to: budgetFen}} : {enable: !!single, pause: !single};
    const view = snapshot();
    const readings = managedReadings(managedObject(view.accounts[0].detail, {...target, awemeId}));
    const decision = decisionEvidence(managedContext(view, view.rooms[0]), readings, target, leaseId, at + 120_000);
    const request = {...claim, ...(mode && {roomLeaseId: roomLease.leaseId}), targets: [{edition: 'standard', id, ...grant}]};
    if (single || missing) {
      await assert.rejects(dispatch(request), {status: 409});
      assert.equal(count.get().n, 0);
      assert.equal(ledger.details(key), null);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM td_managed_lease').get().n, 0);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM td_control_receipt').get().n, 0);
      return {at, snapshot};
    }
    await dispatch(request);
    const prepared = await dispatch({action: 'prepare', source: 'managed', leaseId, requestId, target,
      ...(!legacy && {decision})});
    assert.equal(prepared.state, 'prepared');
    return {db, at, dispatch, prepared, snapshot, writes: () => count.get().n, gateway: () => ledger.details(key),
      disconnect: () => ledger.close(),
      row: () => db.prepare('SELECT * FROM td_control_receipt WHERE requestId=?').get(requestId),
      step: () => db.prepare('SELECT * FROM td_control_step WHERE requestId=?').get(requestId),
      move: elapsed => db.prepare('UPDATE samples SET at=?').run(at + elapsed),
      publish() {
        const field = amount ? 'budgetFen' : 'enabled';
        const {changes} = source.prepare(`UPDATE td_center_detail SET at=?, detail=json_set(detail, ?,
          json((SELECT command FROM submissions WHERE requestId=?) -> ?)) WHERE accountId=?`)
          .run(now(), '$.standard[0].' + field, requestId, '$.' + field, accountId);
        assert.equal(changes, 1);
        const value = readEvidence(data.detail(accountId), {...target, projectId: id, awemeId});
        ledger.settle({...key, command: ledger.details(key).command, state: 'verified', now: now(),
          receipt: {source: 'gateway', observedAt: now(), value}});
      }};
  }

  for (const name of ['本户在播', '本户明细', '关联户日报', '目录', '北京零点',
    ...(orgbravo ? ['核算首笔', '同期实单'] : ['归因分户首笔'])]) {
    test(company + ' 托管按' + name + '截短预备，剩余 8999 毫秒不派发', async t => {
      const f = await start(t, name);
      assert.equal(f.prepared.expiresAt, f.at + 50_000);
      f.move(41_001);
      const result = await f.dispatch(commit);
      assert.equal(result.state, 'failed');
      assert.equal(result.sentAt, null);
      assert.equal(f.step().state, 'unused');
      assert.equal(f.gateway(), null);
      assert.deepEqual(await f.dispatch(review), result);
      assert.deepEqual(await f.dispatch(commit), result);
      assert.equal(f.writes(), 0);
    });
  }

  test(company + ' 本户在播回执满两分钟时原请求过期，不借用其他户更新的整场时间', async t => {
    const f = await start(t, '本户在播');
    f.move(50_000);
    assert.equal((await f.dispatch(commit)).state, 'expired');
    assert.equal(f.row().sentAt, null);
    assert.equal(f.writes(), 0);
  });

  for (const mode of ['first', 'continuous']) {
    const name = company + (mode === 'first' ? ' 整场首次' : ' 整场连续') + '提预算';
    test(name + '受关联零户日报时间限制，剩余 8999 毫秒禁发', async t => {
      const f = await start(t, '零户', {amount: true, mode, queryAge: 70_000});
      assert.equal(f.prepared.expiresAt, f.at + 50_000);
      f.move(41_001);
      const result = await f.dispatch(commit);
      assert.equal(result.state, 'failed');
      assert.equal(result.sentAt, null);
      assert.equal(f.step().state, 'unused');
      assert.equal(f.gateway(), null);
      assert.deepEqual(await f.dispatch(review), result);
      await assert.rejects(f.dispatch(commit), {status: 409});
      assert.equal(f.writes(), 0);
    });

    test(name + '在零户日报剩余 9 秒时仅提交一次', async t => {
      const f = await start(t, '零户', {amount: true, mode, queryAge: 70_000});
      assert.equal(f.prepared.expiresAt, f.at + 50_000);
      f.move(41_000);
      assert.equal((await f.dispatch(commit)).state, 'pending');
      assert.equal(f.gateway().deadlineAt, f.at + 50_000);
      assert.equal(f.gateway().sentAt, f.at + 41_000);
      assert.equal(f.gateway().command.budgetFen, 10_500);
      f.move(55_000);
      f.publish();
      assert.equal((await f.dispatch(review)).state, 'verified');
      assert.equal((await f.dispatch(commit)).state, 'verified');
      assert.equal(f.writes(), 1);
    });
  }

  for (const amount of [false, true]) {
    test(company + ' 旧单户授权即使关联零户查询新鲜也不能' + (amount ? '提高预算' : '开启'), async t => {
      for (const legacy of [false, true]) await start(t, '零户', {amount, single: true, legacy, queryAge: 0});
    });

    test(company + ' 关联零户缺查询时间仍允许本户' + (amount ? '下调预算' : '暂停'), async t => {
      const f = await start(t, '零户', {amount, queryAge: null});
      assert.equal((await f.dispatch(commit)).state, 'pending');
      f.move(15_000);
      f.publish();
      assert.equal((await f.dispatch(review)).state, 'verified');
      assert.equal(f.writes(), 1);
    });

    test(company + (amount ? ' 下调预算' : ' 暂停') + '剩余 9 秒，网关截止不晚于零点，已发待核跨日只复核原号', async t => {
      const f = await start(t, '北京零点', {amount});
      f.move(41_000);
      assert.equal((await f.dispatch(commit)).state, 'pending');
      assert.equal(f.row().reviewAfter, midnight);
      assert.equal(f.gateway().deadlineAt, midnight);
      assert.equal(f.gateway().sentAt, midnight - 9_000);
      f.move(55_000);
      assert.equal((await f.dispatch(commit)).state, 'pending');
      assert.equal((await f.dispatch(review)).state, 'pending');
      f.publish();
      const verified = await f.dispatch(review);
      assert.equal(verified.state, 'verified');
      assert.equal(verified.sentAt, midnight - 9_000);
      assert.deepEqual(await f.dispatch(commit), verified);
      assert.equal(f.writes(), 1);
    });
  }

  test(company + ' 获整场授权后关联零户仅有查询记录、缺失、过期、未来查询均不能放量', async t => {
    for (const queryAge of [0, null, 120_000, -1]) {
      await start(t, '零户', {amount: true, mode: 'continuous', queryAge, missing: true});
    }
  });

  test(company + ' 单户决策不允许开启或放量，保留关联零户查询凭据与暂停、下调', async t => {
    const f = await start(t, '零户', {single: true, queryAge: 0});
    const view = f.snapshot();
    const target = {id, edition: 'standard'};
    const grant = {accountId, roomId, targetCostFen: 1000, targetOrders: 10, targets: [{...target, enable: true, pause: true}]};
    const first = inspectManaged(view, grant, f.at);
    assert.equal(first.objects[0].允许开启, false);
    assert.equal(first.baseline.dailyReports.get(accounts[1]).costQueriedAt, f.at);
    for (const sampledAt of [null, f.at - 120_000, f.at + 1, f.at - 1]) {
      view.accounts[1].costQueriedAt = sampledAt;
      assert.equal(inspectManaged(view, grant, f.at, first.baseline).objects[0].允许开启, false);
    }
    view.accounts[0].detail.standard[0].enabled = true;
    view.accounts[1].costQueriedAt = null;
    assert.equal(inspectManaged(view, grant, f.at).objects[0].允许暂停, true);
    const budget = to => ({...grant, targets: [{...target, budgetLimit: {from: 10000, to}}]});
    assert.throws(() => inspectManaged(view, budget(11000), f.at), {status: 409});
    assert.equal(inspectManaged(view, budget(9000), f.at).objects[0].允许单次调整金额, true);
  });

  test(company + ' 旧计划的零户查询时间截短证据有效期，查询回退或缺失均失效', () => {
    const view = state(noon, '零户', 70_000);
    const plan = {identity: {startedAt: view.rooms[0].startedAt}, target: targetScope,
      growth: {times: {['query' + accounts[1]]: noon - 70_000}}};
    const until = () => managedEvidenceUntil(view, plan, noon, noon + 120_000, false);
    assert.equal(until(), noon + 50_000);
    for (const queriedAt of [null, noon - 120_000, noon - 70_001, noon + 1]) {
      view.accounts[1].costQueriedAt = queriedAt;
      assert.throws(until, {status: 409});
    }
  });

  test(company + ' 零户日报时间回退或替换为无效金额，原请求禁止放量', async t => {
    for (const field of ['costAt', 'costFen']) {
      const f = await start(t, '零户', {amount: true, mode: 'continuous', queryAge: 0});
      f.db.prepare('UPDATE samples SET view=json_set(view,?,?)').run('$.accounts[1].' + field, field === 'costFen' ? -1 : f.at - 1);
      assert.equal((await f.dispatch(commit)).state, 'cancelled');
      assert.equal(f.row().sentAt, null);
      assert.equal(f.writes(), 0);
      assert.equal(f.gateway(), null);
    }
  });

  async function refreshAtCommit(t, field, delay) {
    const f = await start(t, '零户', {amount: true, mode: 'continuous', queryAge: 2});
    f.move(41_001);
    f.db.exec(`UPDATE samples SET view=json_set(view,'$.accounts[1].costAt',json_extract(view,'$.asOf')-1);
      CREATE TRIGGER refresh AFTER UPDATE OF scope ON td_managed_lease BEGIN
        UPDATE samples SET view=CASE WHEN json_extract(view,'$.accounts[1].costAt')<json_extract(view,'$.asOf')
          THEN json_set(view,'$.accounts[1].costAt',json_extract(view,'$.asOf'))
          ELSE json_set(view,'$.${field}',json_extract(view,'$.asOf')-${delay}) END;
      END`);
    return f;
  }

  test(company + ' 发送事务内重核关联零户日报时间前进后保持不变，提预算仅派发一次', async t => {
    const f = await refreshAtCommit(t, 'accounts[1].costAt', 0);
    assert.equal((await f.dispatch(commit)).state, 'pending');
    assert.equal(f.snapshot().accounts[1].costAt, f.at);
    assert.equal(f.gateway().command.budgetFen, 10_500);
    f.move(55_000);
    f.publish();
    assert.equal((await f.dispatch(review)).state, 'verified');
    assert.equal((await f.dispatch(commit)).state, 'verified');
    assert.equal(f.writes(), 1);
  });

  for (const [name, field, delay] of [
    ['本户在播剩余 8999 毫秒', 'rooms[0].liveByAccount[0].at', 70_000],
    ['关联零户日报时间回退一毫秒', 'accounts[1].costAt', 1]
  ]) {
    test(company + ' 发送事务内重核发现' + name + '时停止放量', async t => {
      const f = await refreshAtCommit(t, field, delay);
      assert.equal((await f.dispatch(commit)).state, 'failed');
      assert.equal(f.row().sentAt, null);
      assert.equal(f.writes(), 0);
      assert.equal(f.gateway(), null);
    });
  }

  test(company + ' 取消请求无法从账本得到确认时，保留待核且原号不可复派', async t => {
    const f = await start(t, '本户在播', {committedClock: true});
    f.move(41_000);
    f.db.exec(`CREATE TRIGGER elapsed AFTER UPDATE OF state ON td_control_step WHEN new.state='pending'
      BEGIN UPDATE samples SET at=at+1; END`);
    f.disconnect();
    const result = await f.dispatch(commit);
    assert.equal(result.state, 'pending');
    assert.equal(f.step().state, 'pending');
    f.move(65_000);
    assert.equal((await f.dispatch(review)).state, 'pending');
    assert.equal((await f.dispatch(commit)).state, 'pending');
    assert.equal(f.writes(), 0);
  });

  test(company + ' 旧协议在事务提交后跨越时效，未调用写入且原号不可复派', async t => {
    const f = await start(t, '本户在播', {committedClock: true, legacy: true});
    f.move(41_000);
    f.db.exec(`CREATE TRIGGER elapsed AFTER UPDATE OF state ON td_control_step WHEN new.state='pending'
      BEGIN UPDATE samples SET at=at+1; END`);
    const result = await f.dispatch(commit);
    assert.equal(result.state, 'failed');
    assert.deepEqual(await f.dispatch(review), result);
    assert.deepEqual(await f.dispatch(commit), result);
    assert.equal(f.writes(), 0);
  });

  for (const committed of [false, true]) {
    test(company + ' 发送步骤' + (committed ? '提交后' : '事务内') + '时效不足，不发指令或误报成功', async t => {
      const f = await start(t, '本户在播', {committedClock: committed});
      f.move(41_000);
      f.db.exec(`CREATE TRIGGER elapsed AFTER UPDATE OF state ON td_control_step WHEN new.state='pending'
        BEGIN UPDATE samples SET at=at+1; END`);
      const result = await f.dispatch(commit);
      assert.equal(result.state, 'failed');
      assert.equal(result.sentAt, null);
      if (committed) {
        assert.equal(result.notSubmitted, true);
        assert.equal(f.step().state, 'cancelled');
        assert.equal(f.gateway().phase, 'cancelled');
      } else {
        assert.equal(f.gateway(), null);
        assert.equal(f.step().state, 'unused');
      }
      assert.deepEqual(await f.dispatch(review), result);
      assert.deepEqual(await f.dispatch(commit), result);
      assert.equal(f.writes(), 0);
    });
  }
}
