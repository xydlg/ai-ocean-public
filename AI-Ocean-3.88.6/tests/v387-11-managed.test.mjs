import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as drain, setTimeout as delay} from 'node:timers/promises';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {openGuard} from './v380-guard-safety-fixture.mjs';
import {expertSnapshot} from './v382-expert-snapshot.mjs';

const minute = 60_000, accountIds = ['381'], roomId = '382', device = 'desk';
const goal = {action: 'start', roomId, accountIds, model: 'local-sqlite', targetCostFen: 1000, targetOrders: 100};
const timeout = {timeout: 20_000};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {createDeskOperations} = await load('desk-ops');
  const {createLearning} = await load('learning');
  const {expertEvents, clearExpertEvents} = await load('expert-audit');
  const {managedAmounts} = await load('managed-amounts');
  const {createOperationObservations} = await load('operations-observation');
  const {assertRoomCurrent, inspectRoom, roomIdentity, ExpiredEvidence} = await load('room-managed');

  async function workspace(t, {mode, blocked, expert, duration, budget = false}) {
    let desk;
    t.after(async () => { await desk?.close(); clearExpertEvents(); });
    const f = await openGuard(t, company, {growth: true, trial: false, spendFen: budget ? 38_000 : 10_000,
      orders: budget ? 50 : 30});
    const {now, db, projectPolicy} = f;
    const origin = now(), {policyVersion, settingsVersion} = projectPolicy;
    const growth = {autonomous: true, mode, allowBid: true, allowRate: false, allowEnable: false,
      maxRoomSpendFen: 90_000, maxAccountRiskFen: 60_000, maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000,
      maxAccountIncreaseFen: 4000, expiresAt: origin + duration, plannedEndAt: origin + Math.max(duration, 15 * minute),
      policyVersion, settingsVersion};
    const grant = {...goal, growth, ...(company === 'orgalpha' && {history: !!expert, crossAccount: false})};
    const policy = managedAmounts(db, projectPolicy, null);
    const observations = createOperationObservations(db);
    const learning = createLearning({db, now, scope: 'e'.repeat(64), demo: false});
    const commands = [], reads = [], calls = [], results = new EventEmitter();
    function state() {
      const view = {...f.snapshot(device, accountIds), controlAccountIds: accountIds};
      observations.attach(view, new Set(accountIds), undefined, now());
      const [room] = view.rooms;
      if (expert && company === 'orgbravo') Object.defineProperty(room, 'learningKey', {value: '9'.repeat(64)});
      Object.assign(view.health, {managedPolicy: policy.project(view, device), safetyEnabled: true,
        knowledge: {admin: true, local: true, read: true, revision: 'd'.repeat(64)}, knowledgeAccountIds: accountIds});
      if (expert) view.health.expert = expertSnapshot(company, 'c'.repeat(64), room,
        [{code: 'cost', stage: 'any', condition: 'positive', level: 'risk', token: 'a'.repeat(16)}], accountIds);
      return view;
    }
    if (expert) {
      const view = state();
      learning.observe(view);
      const context = {view, signal: t.signal};
      const {settings: [{updatedAt, roomToken}]} = await learning.request({action: 'overview'}, context);
      await learning.request({action: 'settings', roomId, roomToken, updatedAt, history: true, trial: false}, context);
    }
    const evaluate = db.prepare(`WITH options AS (
      SELECT value FROM json_each(?1,'$.本轮候选') WHERE value->>'action'='hold'
        OR value->>'action'='${budget ? 'budget' : 'bid'}' AND value->>'to' > value->>'from'
        ORDER BY value->>'to' DESC LIMIT 1
      ), totals AS (SELECT sum(value->>'spendFen') AS cost, sum(value->>'count') AS sales
        FROM json_each(?1,'$.相邻核算窗口'))
      SELECT json_object('candidateId',value->>'id') AS text, json_extract(?1,'$.专家复核项[0].token') AS token,
        CASE WHEN cost IS NOT NULL THEN json_object('spendFen',cost,'orders',sales) END AS estimate FROM options,totals`);
    async function chat({input, instructions, signal, beforeSend}) {
      await beforeSend(signal);
      const {text, token, estimate} = evaluate.get(input);
      calls.push({input: JSON.parse(input), instructions, signal});
      if (blocked) await once(results, 'return', {signal});
      signal.throwIfAborted();
      return {text, assessment: {reason: estimate ? 'orders' : 'insufficient', review: estimate ? 'next' : 'data',
        hold: JSON.parse(estimate), chosen: JSON.parse(estimate)},
        ...(token && {expertUse: [{token, status: 'used', basis: 'cost'}]})};
    }
    desk = createDeskOperations({now, learning, chat, lifetime: t.signal,
      readState(scope, signal) {
        signal.throwIfAborted();
        reads.push(scope);
        const view = state();
        learning.observe(view);
        return view;
      },
      async send(body, signal) {
        signal.throwIfAborted();
        commands.push(body.request ?? body);
        if (body.action === 'workspace') return {ok: true, data: await f.funds(body.request)};
        return f.operations.dispatch(device, body);
      }});
    const status = async () => (await desk.managed({action: 'status'}, t.signal)).sessions[0];
    async function until(condition) {
      for (;;) {
        const row = await status();
        if (condition(row)) return row;
        assert.equal(row.state, 'running', row.message);
        await delay(10, undefined, {signal: t.signal});
      }
    }
    const lease = db.prepare('SELECT renewedAt FROM td_safety_room_lease WHERE roomId=?');
    async function advance(ms) {
      f.report({advanceMs: ms});
      await until(() => lease.get(roomId)?.renewedAt === now());
    }
    return {...f, grant, desk, state, commands, calls, reads, until, status, advance, elapse: f.advance, origin,
      start: () => desk.managed(grant, t.signal), reply: () => results.emit('return')};
  }

  async function occupyModels(t, at) {
    const {createSafety} = await load('safety');
    const {createManaged} = await load('managed');
    const db = new DatabaseSync(':memory:');
    const ids = ['387111', '387112'], now = () => at;
    db.exec("CREATE TABLE samples(id TEXT, spend INTEGER, paid INTEGER); INSERT INTO samples VALUES ('387111',800,1), ('387112',1600,2)");
    const rows = db.prepare('SELECT * FROM samples ORDER BY id').all();
    const rooms = [], accounts = [];
    const ordersEnabled = company === 'orgbravo';
    for (const {id: accountId, spend: spendFen, paid} of rows) {
      const awemeId = 'live' + accountId, id = '3' + accountId;
      const room = {awemeId, roomId: '2' + accountId, anchorId: '4' + accountId, accountIds: [accountId],
        startedAt: at - 10 * minute, observedAt: at, endedAt: null, status: 'LIVING', partial: false,
        spendByAccount: [{accountId, fen: spendFen, at}]};
      if (ordersEnabled) Object.assign(room, {sessionSpendFen: spendFen, spendCoverage: 'confirmed', orderCount: paid, ordersAt: at,
        orderScope: 'anchorRoom', spendScope: 'selectedAccounts',
        costBasis: {firstAt: at, through: at, orderCount: paid, spendFen, unmatchedSpendFen: 0}});
      else {
        room.adEligible = true;
        room.adSamples = [{...room.spendByAccount[0], paid}];
        room.orderAnalysis = resolveOrderAnalysis(room, {ordersEnabled, mode: 'ad', adScope: 'account'}, at);
        delete room.adSamples;
      }
      const ad = {id, projectId: id, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000,
        bidFen: 1200, bidField: 'cpa_bid', spendFen, paid, shows: 1000, clicks: 50};
      accounts.push({accountId, awemes: [{awemeId}], costAt: at, costFen: spendFen, detailAt: at, stale: false,
        detail: {partial: false, marketing: [], standard: [ad], tasks: [], materials: []}});
      rooms.push(room);
    }
    const snapshot = () => ({company, rooms, accounts, asOf: at, version: '2.0', controlAccountIds: ids,
      health: {ordersEnabled, directoryAt: at, directoryReady: true, safetyEnabled: true}});
    const scopeFor = key => key === device && {operatorId: device, accountIds: ids, controlAccountIds: ids, managedAccountIds: ids};
    const safety = createSafety({now, db, snapshot, scopeFor, readDetail: id => accounts.find(row => row.accountId === id).detail});
    const results = new EventEmitter();
    const desk = createManaged({now, lifetime: t.signal, readState: snapshot,
      send: async ({request}) => ({ok: true, data: await safety.dispatch(device, request)}),
      async chat({signal, beforeSend, input}) {
        await beforeSend(signal);
        await once(results, 'return', {signal});
        return {...db.prepare(`SELECT json_object('action','hold') AS text WHERE json_valid(?)`).get(input)};
      }});
    t.after(async () => { await desk.close(); await safety.close(); db.close(); });
    for (const {roomId, accountIds} of rooms) await desk.dispatch({...goal, roomId, accountIds}, t.signal);
    await drain();
    assert.equal(results.listenerCount('return'), 2);
    return () => desk.stopRoom(rooms[0].roomId);
  }

  for (const timeoutOnly of [false, true]) {
    test(company + ' 自主排队不重复读数，' + (timeoutOnly ? '五分钟无决策取消排队并释放' : '超过两分钟出队按最新数据分析一次'), timeout, async t => {
      const f = await workspace(t, {mode: 'shadow', duration: 10 * minute});
      const free = await occupyModels(t, f.origin);
      await f.start();
      assert.equal((await f.status()).decisionStatus.phase, 'queued');
      for (let n = 1; n <= (timeoutOnly ? 4 : 2); n++) await f.advance(minute);
      assert.deepEqual(f.reads, ['summary']);
      assert.equal(f.calls.length, 0);
      assert.equal((await f.status()).decisionStatus.deadlineAt, f.origin + 5 * minute);
      if (timeoutOnly) {
        f.report({advanceMs: minute});
        const row = await f.status();
        assert.equal(row.state, 'error');
        assert.equal(row.decisionStatus.phase, 'timeout');
        await free();
        await drain();
        assert.equal(f.commands.at(-1).action, 'stopRoom');
        assert.equal(f.calls.length, 0);
      } else {
        f.report({advanceMs: 1, spendFen: 10_800, orders: 31});
        await free();
        const row = await f.until(item => item.decisionStatus.lastDecision === 'shadow');
        assert.equal(row.strategy.signals.spendFen, 10_800);
        assert.equal(f.calls.length, 1);
        assert.deepEqual(f.reads, ['summary', undefined]);
      }
      assert.deepEqual(f.writes(), []);
    });
  }

  test(company + ' 自主托管在授权到期时取消分析、释放租约，迟到的答复不能再进入执行', timeout, async t => {
    const f = await workspace(t, {mode: 'continuous', duration: 45_000, blocked: true});
    await f.start();
    const initial = await f.until(row => row.decisionStatus.phase === 'analyzing' && f.calls.length === 1);
    assert.equal(initial.expiresAt, f.grant.growth.expiresAt);
    assert.ok(initial.leaseUntil > f.now() && initial.leaseUntil <= f.now() + 90_000);
    assert.equal(initial.nextAt, null);
    assert.deepEqual(initial.growth, f.grant.growth);
    f.report({advanceMs: 44_999});
    assert.equal((await f.status()).state, 'running');
    f.report({advanceMs: 1});
    const ended = await f.status();
    await drain();
    assert.equal(ended.state, 'stopped', ended.message);
    assert.equal(ended.expiresAt, f.grant.growth.expiresAt);
    assert.equal(ended.leaseUntil, null);
    assert.match(ended.message, /授权已到期/u);
    assert.equal(ended.decisionStatus.phase, 'ended');
    assert.equal(f.calls[0].signal.aborted, true);
    assert.equal(f.reply(), false);
    assert.deepEqual(f.commands.map(row => row.action), ['startRoom', 'stopRoom']);
    assert.equal(f.safety.roomAccounts(f.now()).size, 0);
    assert.deepEqual(f.writes(), []);
    await assert.rejects(f.start(), {status: 409});
    assert.equal(f.commands.length, 2);
  });

  test(company + ' 自主整场等待传输中过期的快照，恢复重读，撤权、回退或过期目录仍拒绝', timeout, async t => {
    const f = await workspace(t, {mode: 'shadow', duration: 10 * minute});
    const first = f.state(), identity = roomIdentity(first.rooms[0]);
    const job = {grant: f.grant, identity, controller: new AbortController(), roomSummary: first};
    const scopes = [];
    const deps = {now: f.now, readState: scope => { scopes.push(scope); return f.state(); }};
    f.report({advanceMs: 120_000});
    assert.equal(await inspectRoom(deps, job), null);
    assert.match(job.roomWait.message, /快照已过期/u);
    assert.deepEqual(scopes, []);
    assert.throws(() => assertRoomCurrent(first, job.grant, identity, f.now()), ExpiredEvidence);
    f.report({advanceMs: job.roomWait.nextAt - f.now()});
    const latest = await inspectRoom(deps, job);
    assert.deepEqual(scopes, ['summary', undefined]);
    assert.equal(latest.at, f.now());
    assert.equal(job.roomWait, null);
    assert.throws(() => assertRoomCurrent(first, job.grant, identity, f.now(), latest.baseline), /回退/u);
    assert.throws(() => assertRoomCurrent({...first, controlAccountIds: []}, job.grant, identity, f.now()), {status: 403});
    assert.throws(() => assertRoomCurrent(first, job.grant, identity, f.origin + 300_000),
      error => error.status === 409 && !(error instanceof ExpiredEvidence));
    assert.deepEqual(f.commands, []);
  });

  test(company + ' 自主模式快照到期后取消在途判断，原节奏重读，专家经验继续参与影子判断', timeout, async t => {
    const f = await workspace(t, {mode: 'shadow', duration: 10 * minute, blocked: true, expert: true});
    f.elapse(70_000);
    const started = f.now();
    await f.start();
    await f.until(() => f.calls.length === 1);
    assert.equal(f.calls[0].input.专家复核项?.length, 1);
    assert.match(f.calls[0].instructions, /expertUse/u);
    await f.advance(60_000);
    const expired = await f.until(row => row.decisionStatus.phase === 'waiting');
    assert.equal(expired.nextAt, started + 120_000);
    assert.equal(expired.decisionStatus.deadlineAt, started + 300_000);
    assert.equal(expired.decisionStatus.lastDecisionAt, null);
    assert.equal(f.calls[0].signal.aborted, true);
    assert.equal(f.reply(), false);
    assert.deepEqual(f.reads, ['summary', undefined]);
    await f.advance(60_000);
    await f.until(() => f.calls.length === 2);
    assert.deepEqual(f.reads, ['summary', undefined, undefined]);
    assert.equal(f.reply(), true);
    const first = await f.until(row => row.decisionStatus.lastDecision === 'shadow');
    assert.equal(first.decisionStatus.lastDecisionAt, f.now());
    assert.equal(first.strategy.autonomous, true);
    const event = expertEvents().events.find(item => item.phase === 'returned');
    assert.equal(event.usage.items[0].status, 'used');
    assert.equal(event.usage.items[0].token, f.calls[1].input.专家复核项[0].token);
    assert.deepEqual(f.writes(), []);
  });

  for (const interrupted of [false, true]) test(company + ' 自主上调唯一对象预算，' +
    (interrupted ? '观察中途连续五分钟明细缺失，原租约恢复后按原截止重判' : '逐分钟复核十分钟观察和恢复判断，原决定时间不变'),
    {timeout: 45_000}, async t => {
      const f = await workspace(t, {mode: 'continuous', duration: 23 * minute, budget: true});
      await f.start();
      await f.until(row => row.decisionStatus.lastDecision === 'hold');
      for (let i = 1; i <= 10; i++) {
        f.report({advanceMs: minute, spendFen: 38_000 + i * 1000, orders: 50 + i * 2});
        await f.until(row => f.commands.filter(item => item.action === 'renewRoom').length === i &&
          (i % 2 || row.decisionStatus.lastDecisionAt === f.now()));
      }
      const verified = await f.status();
      const sent = f.now(), calls = f.calls.length;
      assert.equal(verified.decisionStatus.lastDecision, 'verified', JSON.stringify(verified.strategy?.signals));
      assert.equal(verified.strategy.candidate.action, 'budget');
      assert.equal(f.read().standard[0].budgetFen, 52_500);
      assert.equal(f.writes().length, 1);
      for (let i = 1; i <= 12; i++) {
        if (interrupted && (i === 3 || i === 8)) {
          const detail = f.read();
          detail.partial = i === 3;
          f.set(detail);
        }
        await f.advance(minute);
        const waiting = interrupted && i >= 3 && i < 8;
        const row = await f.until(item => waiting ? item.waiting === true : !item.waiting && (i % 2 ||
          (i < 10 ? item.decisionStatus.observedAt === f.now() : item.decisionStatus.lastDecisionAt === f.now())));
        assert.equal(row.state, 'running', row.message);
        assert.equal(row.runId, verified.runId);
        assert.equal(row.expiresAt, verified.expiresAt);
        assert.deepEqual(row.growth, verified.growth);
        assert.ok(row.leaseUntil > f.now());
        assert.equal(row.actions, 1);
        assert.equal(f.writes().length, 1);
        assert.equal(f.commands.filter(command => command.action === 'startRoom').length, 1);
        assert.equal(f.commands.filter(command => command.action === 'commit').length, 1);
        if (i < 10) {
          assert.equal(row.decisionStatus.lastDecisionAt, sent);
          assert.equal(row.decisionStatus.lastDecision, 'verified');
          assert.equal(f.calls.length, calls);
          if (i < 2) continue;
          if (waiting) {
            assert.equal(row.decisionStatus.phase, 'waiting');
            assert.equal(row.decisionStatus.observedAt, undefined);
            assert.equal(row.decisionStatus.resumedAt, undefined);
            assert.match(row.message, /暂停分析和调控/u);
            continue;
          }
          const checkedAt = sent + (i - i % 2) * minute;
          assert.equal(row.decisionStatus.phase, 'observing', row.message);
          assert.equal(row.decisionStatus.observedAt, checkedAt);
          assert.equal(row.decisionStatus.observationUntil, sent + 10 * minute);
          assert.equal(row.decisionStatus.deadlineAt, checkedAt + 5 * minute);
          if (interrupted && i >= 8) assert.equal(row.decisionStatus.resumedAt, sent + 8 * minute);
        } else {
          assert.ok(f.calls.length > calls);
          assert.ok(['hold', 'unchanged'].includes(row.decisionStatus.lastDecision));
          assert.equal(row.decisionStatus.lastDecisionAt, sent + (i - i % 2) * minute);
          assert.equal(row.decisionStatus.observedAt, undefined);
          assert.equal(row.decisionStatus.observationUntil, undefined);
          assert.equal(row.decisionStatus.resumedAt, undefined);
        }
      }
      f.report({advanceMs: minute});
      const ended = await f.status();
      assert.equal(ended.state, 'stopped', ended.message);
      assert.equal(ended.leaseUntil, null);
      assert.equal(f.writes().length, 1);
    });

  for (const pending of [false, true]) {
    test(company + ' 自主提价通过整场与单次租约，无需人工审批，' +
      (pending ? '待核回执停机且不补发' : '核实同一请求后继续托管'), timeout, async t => {
      const f = await workspace(t, {mode: 'continuous', duration: 12 * minute});
      if (pending) f.source.exec(`CREATE TRIGGER incomplete AFTER UPDATE ON td_center_detail
        WHEN json_extract(NEW.detail,'$.standard[0].bidFen')>1000 AND json_extract(NEW.detail,'$.partial')=0 BEGIN
          UPDATE td_center_detail SET detail=json_set(detail,'$.partial',json('true')) WHERE accountId=NEW.accountId;
        END`);
      await f.start();
      await f.until(row => row.decisionStatus.lastDecision === 'hold');
      for (let i = 1; i <= 10; i++) {
        const first = Math.min(5, i), last = i - first;
        const detail = f.read();
        detail.standard[0].shows = 25_000 + first * 20 + last * 10;
        f.set(detail);
        f.report({advanceMs: minute, spendFen: 10_000 + first * 400 + last * 300, orders: 30 + Math.floor(0.6 * i)});
        await f.until(row => f.commands.filter(item => item.action === 'renewRoom').length === i &&
          (i % 2 || row.strategy?.createdAt === f.now() || row.state === 'error'));
      }
      const row = await f.status();
      assert.equal(row.strategy?.candidate.action, 'bid', JSON.stringify([row.message, row.strategy?.signals]));
      assert.equal(row.strategy.candidate.requireApproval, undefined);
      const claim = f.commands.find(item => item.action === 'claimManaged');
      assert.equal(claim?.roomLeaseId, f.commands[0].leaseId, row.message);
      assert.ok(!Object.hasOwn(claim, 'growthApproval'));
      assert.equal(f.read().standard[0].bidFen, row.strategy.candidate.to, row.message);
      assert.equal(f.writes().length, 1);
      const receipt = f.db.prepare('SELECT state, plan FROM td_control_receipt').get();
      const plan = JSON.parse(receipt.plan);
      assert.equal(plan.growthAuthorization.autonomous, true);
      assert.equal(plan.growthAuthorization.leaseId, claim.roomLeaseId);
      assert.equal(plan.growthAuthorization.expiresAt, f.grant.growth.expiresAt);
      if (pending) {
        assert.equal(receipt.state, 'pending');
        assert.equal(row.state, 'error');
        assert.match(row.message, /复核调控回执/u);
        assert.equal(row.nextAt, null);
        f.source.exec('DROP TRIGGER incomplete');
        f.set({...f.read(), partial: false});
        f.report({advanceMs: minute});
        await delay(550);
        assert.equal((await f.status()).state, 'error');
        assert.equal(f.db.prepare('SELECT state FROM td_control_receipt').get().state, 'pending');
        assert.equal(f.writes().length, 1);
        f.report({advanceMs: minute});
        await delay(550);
        assert.equal((await f.status()).state, 'error');
        assert.equal(f.safety.roomAccounts(f.now()).size, 0);
      } else {
        assert.equal(receipt.state, 'verified');
        assert.equal(row.state, 'running');
        assert.equal(row.decisionStatus.lastDecision, 'verified');
        assert.equal(row.actions, 1);
      }
      assert.equal(f.commands.filter(item => item.action === 'commit').length, 1);
      assert.equal(f.writes().length, 1);
    });
  }
}
