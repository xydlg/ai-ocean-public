import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createSpendCoverage} from '../orgbravo/src/orgbravo/center-coverage.mjs';

const day = '2026-12-18', origin = Date.parse(day + 'T11:00:00+08:00'), minute = 60_000;
const device = 'strategy', roomId = '38501', accountId = '38502', accountIds = [accountId];
const id = '38503', awemeId = 'growth_host', anchorId = '38504', names = {[awemeId]: '户组甲'};
const goal = {roomId, accountIds, model: 'sqlite', targetCostFen: 1000, targetOrders: 100};
const caps = {maxIncreaseFen: 5000, maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 10_000};
const policyVersion = 'ab'.repeat(32), settingsVersion = 'de'.repeat(32);
const projectPolicy = {policyVersion, settingsVersion, actions: ['enable', 'disable', 'budgetFen', 'bidFen'],
  maxBudgetFen: 80_000, maxBidFen: 2000, managedLimits: {
    budgetFen: {...caps, maxValueFen: 80_000, maxIncreaseBps: 1000},
    bidFen: {...caps, maxValueFen: 2000, maxIncreaseBps: 500}}};
const terms = {policyVersion, settingsVersion, ...caps, maxRoomSpendFen: 90_000, maxAccountRiskFen: 60_000,
  expiresAt: origin + 30 * minute, plannedEndAt: origin + 40 * minute,
  allowBid: false, allowRate: false, allowEnable: false};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore} = await load('center-store');
  const {updateAccount} = await load('center');
  const {hasAwemes, roomGroups, visibleRooms, saveOrders, orderSamples} = await load('center-rooms');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createSafety} = await load('safety');
  const {managedAmounts} = await load('managed-amounts');
  const {roomPlan, InvalidRoomReply} = await load('room-plan');
  const {roomLease, roomJudgment, selectedOperation} = await load('room-managed');
  const {strategyApproval, recordStrategyLease} = await load('strategy-plan');
  const {strategyHistory, strategyWindows} = await load('strategy-windows');
  const {createManaged} = await load('managed');
  const {managedRequest} = await load('managed-policy');
  const {createLearning} = await load('learning');
  const {readLearningLog} = await load('learning-store');
  const orders = company === 'orgbravo';

  function setup(t, mode, trial, config) {
    const db = new DatabaseSync(':memory:');
    let at = origin;
    const now = () => at;
    const store = createCenterStore(db);
    const learning = createLearning({db, now, scope: 'b'.repeat(64), demo: false});
    const limit = {deviceId: device, principal: device, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const scope = scopeOf(limit, initialPolicy(limit, false), new Map());
    const scopeFor = key => key === device && {...scope, operatorId: device};
    const grant = managedRequest({action: 'start', ...goal, growth: {...terms, mode, ...(trial && {trial})}});
    const groups = () => roomGroups(store.accounts(), at, names);
    function collect(n, adjustment) {
      at = origin + n * minute;
      const spendFen = 45_000 + Math.floor(n * 300), count = 60 + Math.floor(n / 2);
      store.directory([{accountId, name: '户甲'}], at);
      const [account] = store.accounts();
      updateAccount(store, account, 'awemes', [{awemeId, name: names[awemeId]}], at, day);
      updateAccount(store, account, 'cost', spendFen, at, day);
      updateAccount(store, account, 'rooms', [{roomId, anchorId, awemeId, startedAt: origin - 20 * minute, endedAt: null,
        status: 'LIVING', reportedSpendFen: spendFen, reportedPaid: count}], at, day, false);
      const ad = {id, projectId: id, awemeId, enabled: true, bidFen: 1500, bidField: 'cpa_bid',
        budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, spendFen, shows: 500 + Math.floor(n * 10), paid: count,
        clicks: 200, ...adjustment};
      const detail = {partial: false, standard: [], tasks: [], marketing: [], materials: []};
      if (config?.unit) detail.marketing.push({...ad, projectId: '38509', pricing: 'PRICING_OCPM', parentEnabled: true});
      else detail.standard.push(ad);
      updateAccount(store, account, 'detail', detail, at, day);
      store.save(account, 0);
      if (orders) {
        const batch = groups();
        const rows = batch.map(({query}) => ({...query, count, partial: false, basis: {through: at, count}}));
        assert.ok(saveOrders(store, batch, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at,
          batch.map(group => orderSamples(group, at))));
      }
    }
    function snapshot(key, ids) {
      const rights = scopeFor(key);
      const visible = new Set(ids.filter(id => rights.accountIds.includes(id)));
      const coverage = orders ? createSpendCoverage(store.accounts(), at, hasAwemes, visible) : undefined;
      const rooms = visibleRooms(store, groups(), visible, names, at, orders, coverage);
      if (!orders) for (const room of rooms) {
        room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false,
          targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
        delete room.adSamples;
      }
      const accounts = store.accounts().filter(row => visible.has(row.accountId)).map(({accountId, data}) => ({
        accountId, awemes: data.awemes.rows, detail: store.detail(accountId), detailAt: data.detail.at,
        budgetCoverage: data.detail.budgetCoverage,
        costAt: data.cost.at, costFen: data.cost.value, stale: !data.detail.at, detailPartial: false, detailOmitted: false}));
      return {company, version: '2.0', asOf: at, rooms, accounts, controlAccountIds: rights.controlAccountIds,
        health: {directoryReady: true, ordersEnabled: orders, directoryAt: store.verifiedAt(), safetyEnabled: true,
          knowledge: {admin: true, read: true, local: true, revision: '9'.repeat(64)}}};
    }
    collect(0);
    const policy = config?.policy ?? projectPolicy;
    const safety = createSafety({db, now, snapshot, readDetail: store.detail, scopeFor, projectPolicy: policy});
    const amounts = managedAmounts(db, policy, null);
    function readState() {
      const view = snapshot(device, accountIds);
      view.health.managedPolicy = amounts.project(view, device);
      learning.observe(view);
      return view;
    }
    const send = async ({request}, signal) => {
      signal.throwIfAborted();
      return {ok: true, data: await safety.dispatch(device, request)};
    };
    const statement = db.prepare(`WITH selection AS (
        SELECT value AS choice FROM json_each(?1,'$.本轮候选')
        WHERE json_extract(value,'$.action')='hold' OR json_extract(value,'$.to') > json_extract(value,'$.from')
        ORDER BY json_extract(value,'$.to') DESC LIMIT 1
      ), totals AS (SELECT sum(json_extract(value,'$.spendFen')) AS spend, sum(json_extract(value,'$.count')) AS quantity
        FROM json_each(?1,'$.相邻核算窗口'))
      SELECT json_object('candidateId',json_extract(choice,'$.id')) AS text,
        CASE WHEN spend IS NOT NULL THEN json_object('spendFen',spend,'orders',quantity) END AS estimate
      FROM selection,totals`);
    async function chat({input, instructions, beforeSend, signal}) {
      await beforeSend(signal);
      assert.match(instructions, /candidateId/u);
      assert.match(instructions, /assessment/u);
      const {text, estimate} = statement.get(input);
      return {text, assessment: {reason: estimate ? 'orders' : 'insufficient', hold: JSON.parse(estimate),
        chosen: JSON.parse(estimate), review: estimate ? 'next' : 'data'}};
    }
    const manager = createManaged({now, readState, chat, send, lifetime: t.signal, learning});
    const job = {grant, lease: {roomId, accountIds, leaseId: '38505'}};
    const status = async () => (await manager.dispatch({action: 'status'}, t.signal)).sessions[0];
    const renewed = db.prepare('SELECT renewedAt FROM td_safety_room_lease WHERE roomId=?');
    async function until(ready) {
      for (;;) {
        const current = await status();
        assert.equal(current.state, 'running', current.message);
        if (ready(current)) return current;
        await delay(10, undefined, {signal: t.signal});
      }
    }
    async function cycle() {
      await manager.dispatch(grant, t.signal);
      await until(row => row.strategy?.createdAt === at);
      for (let n = 1; n <= 10; n++) {
        collect(n);
        await until(row => renewed.get(roomId)?.renewedAt === at && (n % 2 || row.strategy?.createdAt === at));
      }
      return status();
    }
    async function history() {
      for (let n = 0; n <= 10; n++) {
        if (n) collect(n);
        const until = await roomLease(send, job, n ? 'renewManaged' : 'claimManaged', t.signal);
        assert.ok(until > at);
      }
      return job.strategyHistory;
    }
    t.after(async () => {
      await manager.close();
      await safety.close();
      assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
      db.close();
    });
    return {db, now, readState, collect, cycle, until, history, grant, job, manager, safety};
  }

  for (const mode of ['first', 'manual', 'shadow']) {
    test(company + ' ' + mode + ' 中心续租连续采集，整场候选、额度和提交前授权使用同一证据', async t => {
      const f = setup(t, mode);
      const history = await f.history();
      const view = f.readState(), [room] = view.rooms;
      assert.equal(history.length, 11);
      const plan = roomPlan(view, f.grant, f.now(), [], history);
      const input = JSON.parse(plan.input);
      assert.equal(input.允许放量, true, input.本场判断.reason);
      assert.equal(input.本场判断.budgetMinutes, 7);
      assert.equal(input.相邻核算窗口.length, 2);
      assert.equal(input.本轮候选[0].action, 'hold');
      assert.ok(input.本轮候选.some(row => row.action === 'pause'));
      assert.doesNotMatch(plan.input, /38501|38502|38503|38504|growth_host/u);
      const [raise] = input.本轮候选.filter(row => row.to > row.from);
      assert.deepEqual([raise.action, raise.from, raise.to], ['budget', 50_000, 52_500]);
      assert.equal(input.额度核实.candidateId, raise.id);
      const assessment = {reason: 'orders', hold: {spendFen: 2300, orders: 3}, chosen: {spendFen: 3150, orders: 4}, review: 'next'};
      const reply = {text: JSON.stringify({candidateId: raise.id}), assessment};
      const {choice, strategy} = roomJudgment(plan, reply);
      assert.equal(strategy.candidate.accountId, accountId);
      assert.equal(strategy.risk.increaseFen, 2500);
      assert.equal(strategy.forecast.chosen.costFen, 788);
      const selection = selectedOperation({...f.grant, leaseId: f.job.lease.leaseId}, {view, at: f.now()}, choice);
      assert.equal(selection.exact.targets[0].budgetLimit.to, choice.target.budgetFen);
      const request = {target: choice.target, before: selection.before.baseline.rows[0].pricing,
        leaseId: '38506', roomLeaseId: f.job.lease.leaseId};
      const authorize = () => f.safety.growthAuthorization(device, request);
      if (mode === 'manual') {
        assert.throws(authorize, {status: 409});
        request.approval = strategyApproval({...strategy, createdAt: f.now(), expiresAt: f.now() + 120_000,
          proposalId: '38507'}, f.now());
      }
      if (mode === 'shadow') assert.throws(authorize, {status: 409});
      else {
        assert.equal(authorize().growthIncreaseFen, 2500);
        request.target = {...choice.target, budgetFen: 52_501};
        assert.throws(authorize, {status: 409});
      }
      for (const text of ['{"action":"budget","index":1,"budgetFen":52500}', '{"candidateId":"C100"}',
        '{"candidateId":"C1","candidateId":"C0"}']) {
        assert.throws(() => plan.decide({text, assessment}), InvalidRoomReply);
      }
      assert.equal(JSON.parse(roomPlan(view, goal, f.now(), []).input).允许放量, false);
      const changed = structuredClone(view);
      changed.health.managedPolicy.settingsVersion = 'ad'.repeat(32);
      const restricted = JSON.parse(roomPlan(changed, f.grant, f.now(), [], history).input);
      assert.equal(restricted.允许放量, false);
      assert.ok(restricted.本轮候选.some(row => row.action === 'pause'));
      assert.ok(!restricted.本轮候选.some(row => row.to > row.from));
      assert.deepEqual(strategyWindows({view, room, history: [history[0], history[3], history[10]], at: f.now()}), []);
      assert.deepEqual(strategyHistory({view, room, history: [history.at(-1), history[0]], at: f.now()}), [history.at(-1)]);
    });
  }

  for (const unit of [false, true]) {
    test(company + (unit ? ' 标准单元' : ' 智擎') + ' 缺金额授权时影子只读模拟，模型与审批均不可选', async t => {
      const policy = {...projectPolicy, managedLimits: undefined};
      const f = setup(t, 'shadow', null, {policy, unit});
      const history = await f.history();
      const view = f.readState();
      const plan = roomPlan(view, f.grant, f.now(), [], history);
      const input = JSON.parse(plan.input);
      assert.equal(input.允许放量, false);
      assert.equal(input.本场判断.canIncrease, false);
      assert.ok(!input.本轮候选.some(choice => choice.to > choice.from));
      assert.doesNotMatch(plan.input, /模拟|52500/u);
      const hold = {spendFen: 3000, orders: 5};
      const reply = {text: '{"candidateId":"C0"}', assessment: {reason: 'orders', hold, chosen: hold, review: 'next'}};
      const {choice, strategy} = roomJudgment(plan, reply);
      assert.equal(choice, null);
      assert.equal(strategy.state, 'shadow');
      const {simulation} = strategy;
      assert.ok(simulation, input.本场判断.reason);
      assert.equal(simulation.from, 50_000);
      assert.equal(simulation.increaseFen, 2500);
      assert.equal(simulation.to, 52_500);
      assert.equal(simulation.minimumFen, unit ? 10_000 : 1);
      assert.match(simulation.reason, /预算上调额度/u);
      if (unit) assert.match(simulation.reason, /未达到平台最低/u);
      assert.throws(() => plan.decide({...reply, text: '{"candidateId":"simulation"}'}), InvalidRoomReply);
      const pending = {...reply, assessment: {reason: 'insufficient', hold: null, chosen: null, review: 'data'}};
      const incomplete = roomPlan(view, f.grant, f.now(), [], []);
      assert.throws(() => roomJudgment(incomplete, reply), InvalidRoomReply);
      assert.equal(roomJudgment(incomplete, pending).strategy.simulation, undefined);
      view.accounts[0].budgetCoverage = 'incomplete';
      const blocked = roomJudgment(roomPlan(view, f.grant, f.now(), [], history), pending).strategy;
      assert.equal(blocked.simulation, undefined);
      assert.match(blocked.signals.reason, /全部在投预算/u);
    });
  }

  test(company + ' 首次放量对照分组绑定，回执缺项、变组和跨版均不能放量', async t => {
    const f = setup(t, 'first', 'aa');
    const history = await f.history();
    const {grant} = f.job;
    assert.equal(grant.growthTrial.allowIncrease, false);
    const view = f.readState();
    assert.equal(JSON.parse(roomPlan(view, grant, f.now(), [], history).input).允许放量, false);
    const data = {growth: grant.growth, strategyHistory: history};
    assert.equal(recordStrategyLease(f.job, data, true), false);
    assert.equal(recordStrategyLease(f.job, {...data, growthTrial: {...grant.growthTrial, allowIncrease: true}}, false), false);
    assert.equal(recordStrategyLease(f.job, {...data, growth: {...grant.growth, policyVersion: '33'.repeat(32)}}, false), false);
  });

  test(company + ' 人工方案在两分钟截止时失效，不写入执行回执或放量预测点', {timeout: 25_000}, async t => {
    const f = setup(t, 'manual');
    const {strategy, runId} = await f.cycle();
    const {proposalId, expiresAt} = strategy;
    assert.equal(expiresAt, f.now() + 2 * minute);
    const renewed = f.db.prepare('SELECT renewedAt FROM td_safety_room_lease WHERE roomId=?');
    f.collect(11);
    await f.until(() => renewed.get(roomId)?.renewedAt === f.now());
    f.collect(12);
    assert.equal(f.now(), expiresAt);
    await assert.rejects(f.manager.dispatch({action: 'approve', roomId, runId, proposalId}, t.signal), {status: 409});
    const log = [...readLearningLog({db: f.db, scope: 'b'.repeat(64), at: f.now(), kinds: ['decision']})];
    const {value} = log.findLast(row => row.value.strategy?.proposalId === proposalId) ?? {};
    assert.ok(value);
    assert.equal(value.strategy.state, 'expired');
    assert.equal(value.phase, 'skipped');
    assert.equal(value.pointId, null);
    assert.equal(value.sentAt, null);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
  });

  for (const mode of ['shadow', 'manual']) {
    test(company + ' ' + mode + ' 整场调度真实续租，人工确认只用一次，重读变动即拦截', {timeout: 25_000}, async t => {
      const f = setup(t, mode);
      const session = await f.cycle();
      const {strategy, runId} = session;
      assert.equal(strategy.candidate.action, 'budget', strategy.signals.reason);
      assert.equal(strategy.candidate.to, 52_500);
      assert.equal(strategy.state, mode === 'shadow' ? 'shadow' : 'pending');
      const approval = {action: 'approve', roomId, runId, proposalId: strategy.proposalId};
      const approve = body => f.manager.dispatch(body, t.signal);
      await assert.rejects(approve({...approval, proposalId: '1234'}), {status: 409});
      await assert.rejects(approve({...approval, runId: '6789'}), {status: 409});
      if (mode === 'shadow') await assert.rejects(approve(approval), {status: 409});
      else {
        f.collect(10.01, {budgetFen: 55_000});
        assert.equal((await approve(approval)).sessions[0].strategy.state, 'approved');
        await assert.rejects(approve(approval), {status: 409});
        const current = await f.until(row => row.strategy?.state === 'skipped');
        assert.equal(current.actions, 0);
        assert.match(current.message, /未提交/u);
      }
      assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
      const log = [...readLearningLog({db: f.db, scope: 'b'.repeat(64), at: f.now(), kinds: ['decision']})];
      const {value} = log.findLast(row => row.value.strategy?.proposalId === strategy.proposalId) ?? {};
      assert.ok(value, '未保存本轮放量决策');
      assert.equal(value.strategy.state, mode === 'shadow' ? 'shadow' : 'skipped');
      assert.equal(value.strategy.candidate.action, 'budget');
      assert.equal(value.phase, mode === 'shadow' ? 'hold' : 'skipped');
      assert.equal(value.pointId, null);
      assert.equal(value.sentAt, null);
    });
  }
}
