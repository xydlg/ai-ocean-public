import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openTenantLedger, bindEvidence} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const origin = Math.ceil(Date.now() / 86_400_000) * 86_400_000 + 3 * 3_600_000;
const projectPolicy = {policyVersion: 'a7'.repeat(32), actions: ['enable', 'disable', 'budgetFen', 'bidFen'],
  maxBudgetFen: 2500000, maxBidFen: 30000};
const device = 'local', roomId = '35102', accountId = '35103', accountIds = [accountId], id = '35104';
const awemeId = 'live35102', leaseId = '35105', requestId = '35106', edition = 'standard';
const common = {roomId, targetCostFen: 2000, targetOrders: 30, model: 'local-sqlite', action: 'start'};
const roomGrant = {...common, accountIds};
const entry = {edition, id, enable: false, pause: true};
const single = target => ({...common, accountId, targets: [target], maxActions: 1, durationMinutes: 5});
const target = {roomId, accountId, edition, id, enabled: false};
const commit = {action: 'commit', requestId, confirmParentId: null};
const reply = action => ({text: JSON.stringify({action, index: 1})});
const project = {id, projectId: id, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50000,
  bidFen: 1200, bidField: 'cpa_bid', spendFen: 1000, paid: 2, shows: 100, clicks: 10};
const launch = {edition, id, enable: true, pause: false};
const decrease = {edition, id, budgetLimit: {from: 50000, to: 40000}};
const timeout = {timeout: 5000};

async function until(t, condition) {
  while (!await condition()) await delay(5, undefined, {signal: t.signal});
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = key => import('../' + company + '/src/' + company + '/' + key + '.mjs');
  const {createSafety} = await load('safety');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createOperations} = await load('operations');
  const {createDeskOperations} = await load('desk-ops');
  const {detailRows} = await load('center-reports');
  const {managedRequest, inspectManaged} = await load('managed-policy');
  const {reviewManagedDecision} = await load('managed');
  const {roomPlan} = await load('room-plan');
  const {selectedOperation} = await load('room-managed');
  const {decisionEvidence, managedObject, managedReadings, operationPlan, readEvidence} = await load('operations-evidence');
  const {verifyTrialOpening} = await load('cold-trial-policy');

  function view(at, ad, count, tasks = [], marketing = []) {
    const room = {roomId, accountIds, anchorId: '35109', awemeId, status: 'LIVING', startedAt: origin - 600000,
      observedAt: at, endedAt: null, partial: false, spendByAccount: [{accountId, at, fen: ad.spendFen}]};
    const ordersEnabled = company === 'orgbravo';
    if (ordersEnabled) {
      Object.assign(room, {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        sessionSpendFen: ad.spendFen, orderCount: count, ordersAt: at,
        costBasis: {firstAt: at, through: at, spendFen: ad.spendFen, orderCount: count, unmatchedSpendFen: 0}});
    } else {
      room.adEligible = true;
      room.adSamples = [{...room.spendByAccount[0], paid: count}];
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
      room.adAttribution = room.orderAnalysis.adAttribution;
      delete room.adSamples;
    }
    const detail = detailRows({standard: [ad], marketing, tasks, materials: [], partial: false}, accountId, at);
    const accounts = [{accountId, detail, detailAt: at, costFen: ad.spendFen, costAt: at, awemes: [{awemeId}],
      stale: false, detailPartial: false, detailOmitted: false}];
    return {company, version: '2.0', rooms: [room], accounts, asOf: at, controlAccountIds: accountIds,
      health: {directoryReady: true, directoryAt: at, ordersEnabled, safetyEnabled: true}};
  }

  function setup(t, {ad = project, count = 2, strict = true, budgetFen = null} = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'm351-'));
    const ledger = openTenantLedger(company, join(dir, 'receipt.db'));
    const db = new DatabaseSync(':memory:'), ads = new DatabaseSync(':memory:');
    ads.exec('CREATE TABLE account (ad TEXT NOT NULL, orders INTEGER NOT NULL, refreshed INTEGER, writes INTEGER NOT NULL) STRICT');
    ads.prepare('INSERT INTO account VALUES(?,?,NULL,0)').run(JSON.stringify(ad), count);
    const current = ads.prepare('SELECT * FROM account');
    let collecting;
    let at = origin;
    const now = () => at;
    const move = ms => { at = origin + ms; };
    function change(values, orders = current.get().orders) {
      const updated = {...JSON.parse(current.get().ad), ...values};
      ads.prepare('UPDATE account SET ad=?,orders=?').run(JSON.stringify(updated), orders);
    }
    const gates = new Map(), commands = [], records = [], reads = [];
    function hold(stage) {
      const gate = Promise.withResolvers();
      gates.set(stage, gate);
      return gate.resolve;
    }
    async function wait(stage) {
      reads.push(stage);
      await gates.get(stage)?.promise;
    }
    const limit = {deviceId: device, principal: device, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const policy = initialPolicy(limit, false);
    const scopeFor = key => key === device && {...scopeOf(limit, policy, new Map()), operatorId: key, stopLossAccountIds: []};
    function snapshot(key, allowed) {
      assert.equal(key, device);
      assert.deepEqual(allowed, accountIds);
      if (collecting && db.isTransaction && receipt()?.state === 'checking') {
        const collect = collecting;
        collecting = null;
        collect();
      }
      const {ad, orders} = current.get();
      return view(now(), JSON.parse(ad), orders);
    }
    const state = () => snapshot(device, accountIds);
    const readDetail = async key => {
      assert.equal(key, accountId);
      await wait(current.get().writes ? 'verify' : 'detail');
      return state().accounts[0].detail;
    };
    const write = async ({signal, ...command}, receipt) => {
      signal.throwIfAborted();
      const {requestId, step, evidence} = receipt;
      const key = {...(strict ? receipt : {requestId, step}), command: bindEvidence(command, evidence), now: now()};
      const {fresh} = ledger.reserve(key, projectPolicy);
      if (!fresh) throw new Error('同一操作被重复提交');
      if (strict) ledger.markSending(key, projectPolicy);
      const field = 'budgetFen' in command ? 'budgetFen' : 'enabled';
      const {changes} = ads.prepare("UPDATE account SET ad=json_set(ad,?,json(?)),writes=writes+1 WHERE json_extract(ad,'$.id')=?")
        .run('$.' + field, JSON.stringify(command[field]), command.id);
      ledger.settle({...key, state: changes ? 'accepted' : 'rejected', receipt: {changes}});
      return {ok: changes === 1};
    };
    const reconciliation = {
      lookup: ledger.receipt,
      cancel(key) {
        ledger.cancel({...key, now: now()});
        return ledger.receipt(key);
      },
      verify({command, evidence, observed, ...key}) {
        ledger.settle({...key, state: 'verified', now: now(), command: bindEvidence(command, evidence),
          evidence, receipt: {source: 'center', ...observed}});
        return ledger.receipt(key);
      },
    };
    const deps = {db, now, write, readDetail, snapshot};
    const safety = createSafety({...deps, scopeFor});
    const ops = createOperations({...deps, safety, controlIdsFor: key => scopeFor(key).controlAccountIds,
      ...(strict && {deviceExpiresAt: null, projectPolicy, reconciliation}),
      refresh(key, allowed, requested) {
        if (key === device && allowed.includes(accountId) && requested.includes(accountId)) {
          ads.prepare('UPDATE account SET refreshed=?').run(now());
        }
      }});
    const dispatch = body => ops.dispatch(device, body);
    const select = ads.prepare(`WITH candidate AS (
      SELECT value AS item FROM json_each(coalesce(json_extract(?1,'$.当日授权对象'), json_extract(?1,'$.广告户[0].当日广告')))
      ORDER BY key LIMIT 1
    ) SELECT CASE WHEN json_extract(item,'$.允许开启') OR 'enable' IN (SELECT value FROM json_each(item,'$.允许操作'))
      THEN json_object('action','enable','index',1)
      WHEN json_extract(item,'$.允许单次调整金额') THEN json_object('action','adjust','index',1)
      WHEN ?2 BETWEEN json_extract(item,'$.当日消耗分') + 1 AND json_extract(item,'$.预算分') - 1
        AND 'budget' IN (SELECT value FROM json_each(item,'$.允许操作'))
      THEN json_object('action','budget','index',1,'budgetFen',?2)
      WHEN json_extract(item,'$.允许暂停') OR 'pause' IN (SELECT value FROM json_each(item,'$.允许操作'))
      THEN json_object('action','pause','index',1) ELSE json_object('action','hold') END AS text FROM candidate`);
    let evaluated = false, after = 0;
    const desk = createDeskOperations({now, lifetime: t.signal,
      async chat({input, signal, beforeSend}) {
        await beforeSend?.(signal);
        const result = select.get({'?1': input, '?2': budgetFen});
        await wait('model');
        signal.throwIfAborted();
        evaluated = true;
        return {...result};
      },
      async readState(scope, signal) {
        if (evaluated && commands.some(row => row.action === 'claimManaged')) await wait('read' + ++after);
        signal.throwIfAborted();
        return state();
      },
      async send(body, signal) {
        const request = body.request ?? body;
        commands.push(request);
        signal.throwIfAborted();
        const result = body.action === 'workspace' ? {ok: true, data: await safety.dispatch(device, request)} : await dispatch(body);
        if (body.action === 'commit') await wait('receipt');
        return result;
      },
      recordDecision: row => records.push(row)});
    t.after(async () => {
      for (const gate of gates.values()) gate.resolve();
      await desk.close();
      await ops.close();
      await safety.close();
      ledger.close();
      ads.close();
      db.close();
      rmSync(dir, {force: true, recursive: true});
    });
    const receipt = () => db.prepare('SELECT * FROM td_control_receipt').get();
    function verifyAtGateway() {
      const {requestId, step, plan} = receipt();
      const key = {requestId, step};
      const {command, state: phase} = ledger.details(key);
      assert.equal(phase, 'accepted');
      const value = readEvidence(state().accounts[0].detail, JSON.parse(plan).identity);
      assert.equal(value.enabled, false);
      ledger.settle({...key, command, now: now(), state: 'verified', receipt: {source: 'gateway', observedAt: now(), value}});
    }
    const actions = action => commands.filter(command => command.action === action);
    const reached = stage => until(t, () => reads.includes(stage));
    const start = body => desk.managed(body, t.signal);
    const status = async () => (await start({action: 'status'})).sessions[0];
    async function claim(deadlineAt) {
      const grant = single(entry);
      const result = await dispatch({action: 'claimManaged', roomId, accountId, leaseId,
        targets: grant.targets, durationMinutes: grant.durationMinutes, maxActions: grant.maxActions});
      assert.equal(result.decisionRequired, strict ? true : undefined);
      const {baseline} = inspectManaged(state(), managedRequest(grant), now());
      const decision = decisionEvidence(baseline.context, baseline.rows[0].growth, target, leaseId, deadlineAt);
      return {action: 'prepare', source: 'managed', leaseId, requestId, target, decision};
    }
    return {db, now, move, change, state, start, status, hold, actions, records, reached, claim, dispatch, receipt, verifyAtGateway,
      onSend: collect => { collecting = collect; }, writes: () => current.get().writes, readCount: stage => reads.filter(item => item === stage).length};
  }

  for (const mode of ['整场', '单户']) {
    const whole = mode === '整场';
    test(company + ' ' + mode + '分析期间配置变化不得调价，单纯刷新时间仍可执行', () => {
      const ad = project;
      const initial = view(origin, ad, 2);
      const plan = roomPlan(initial, roomGrant, origin, []);
      const budget = {text: '{"action":"budget","index":1,"budgetFen":40000}'};
      const choice = plan.decide(budget);
      const {exact, before, result} = whole
        ? selectedOperation({...roomGrant, leaseId}, {view: initial, at: origin}, choice)
        : {exact: single(decrease), before: inspectManaged(initial, single(decrease), origin), result: reply('adjust')};
      function review(changes) {
        const next = view(origin + 1000, {...ad, ...changes}, 2);
        const current = inspectManaged(next, exact, next.asOf, before.baseline);
        return reviewManagedDecision(result, exact, before, current);
      }
      for (const changes of [{budgetFen: 2000000}, {bidFen: 25000}, {budgetFen: null}, {budgetFen: 1000},
        {budgetMode: 'BUDGET_MODE_TOTAL'}, {status: 'PROJECT_STATUS_DELETE'}, {shows: 101}]) {
        assert.throws(() => review(changes), {status: 409}, JSON.stringify(changes));
      }
      assert.equal(review({}).decision.target.budgetFen, 40000);
      initial.accounts[0].detail.standard[0].budgetFen = 2000000;
      assert.throws(() => plan.decide(budget), {status: 409});
    });

    test(company + ' ' + mode + '原始分析后预算从500元改为2万元且出价从12元改为250元，取消调价', timeout, async t => {
      const f = setup(t, {budgetFen: 40000});
      const release = f.hold('model');
      await f.start(whole ? roomGrant : single(decrease));
      await f.reached('model');
      f.move(1000);
      f.change({budgetFen: 2000000, bidFen: 25000});
      release();
      await until(t, async () => (await f.status()).state !== 'running');
      assert.equal(f.actions('prepare').length, 0);
      assert.equal(f.writes(), 0);
    });

    for (const stage of [2, 3]) {
      test(company + ' ' + mode + (stage === 2 ? '预备' : '提交') + '前异步读取跨过120秒，0单变5单不得暂停', timeout, async t => {
        const f = setup(t, {count: 0});
        const decide = f.hold('model'), resume = f.hold('read' + stage);
        await f.start(whole ? roomGrant : single(entry));
        await f.reached('model');
        f.move(59000);
        await until(t, () => f.actions(whole ? 'renewRoom' : 'renewManaged').length > 0);
        f.move(119000);
        decide();
        await f.reached('read' + stage);
        f.move(121000);
        f.change({}, 5);
        resume();
        await until(t, () => f.actions('releaseManaged').length);
        assert.equal(f.actions('prepare').length, stage === 2 ? 0 : 1);
        assert.equal(f.actions('commit').length, 0);
        assert.equal(f.writes(), 0);
        if (stage === 3) {
          assert.equal(f.receipt().expiresAt, origin + 120000);
          assert.equal(f.receipt().sentAt, null);
        }
      });
    }

    test(company + ' ' + mode + '各次采集仅时间前进时允许暂停，原请求重复确认或复核均不重发', timeout, async t => {
      const f = setup(t);
      if (!whole) {
        await assert.rejects(f.start(single(launch)), {status: 409});
        assert.equal(f.actions('claimManaged').length, 0);
      }
      const releases = ['model', 'read2', 'read3'].map(f.hold);
      await f.start(whole ? roomGrant : single({...entry, enable: true}));
      for (const [i, stage] of ['model', 'read2', 'read3'].entries()) {
        await f.reached(stage);
        f.move((i + 1) * 1000);
        releases[i]();
      }
      await until(t, () => f.actions('releaseManaged').length);
      const row = f.receipt();
      assert.equal(row.state, 'verified');
      assert.deepEqual(f.actions('claimManaged')[0].targets, [entry]);
      assert.deepEqual(f.actions('prepare')[0].target, target);
      assert.equal(f.actions('prepare')[0].decision.deadlineAt, origin + 120000);
      assert.equal(f.actions('commit').length, 1);
      for (const command of [{...commit, requestId: row.requestId}, {action: 'review', requestId: row.requestId}]) {
        assert.equal((await f.dispatch(command)).state, 'verified');
      }
      assert.equal(f.writes(), 1);
    });
  }

  test(company + ' 任务试投开启复核父项目、任务状态与预算，标准版单元复核父级和计费方式', () => {
    const task = {...project, id: '35110', enabled: false, rate: 20, cpaBidRate: 20, cpaRateOnly: true,
      bidFen: 1440, bidField: null, deepBidRate: null, settingType: 'RATIO', status: 'UNADJUSTED',
      reasons: ['DISABLE'], budgetMode: 'BUDGET_MODE_SET', budgetFen: 20000};
    const unit = {...project, id: '35111', projectId: '35112', pricing: 'PRICING_OCPM', enabled: false, parentEnabled: true};
    for (const [kind, ad, modifications] of [
      ['task', task, [[{budgetFen: 2000000}, {}], [{bidFen: 25000}, {}], [{budgetFen: null}, {}],
        [{enabled: false}, {}], [{status: 'PROJECT_STATUS_DELETE'}, {}], [{}, {status: 'FINISH'}],
        [{}, {reasons: ['DISABLE', 'DISABLE_BY_QUOTA']}], [{}, {reasons: ['DISABLE', 'ENABLE']}]]],
      ['marketing', unit, [[{}, {parentEnabled: false}], [{}, {parentStatus: 'PROJECT_STATUS_DELETE'}],
        [{}, {parentStatus: 'PROJECT_STATUS_DONE'}], [{}, {pricing: 'PRICING_CPC'}],
        [{}, {status: 'PROMOTION_STATUS_DELETED'}], [{}, {budgetFen: null}]]],
    ]) {
      const grant = single({...launch, id: ad.id, edition: kind});
      const snapshot = (at, parent, changed) => view(at, {...project, ...parent}, 2,
        kind === 'task' ? [{...task, ...changed}] : [], kind === 'marketing' ? [{...unit, ...changed}] : []);
      const initial = snapshot(origin, {}, {});
      const before = inspectManaged(initial, grant, origin);
      const room = roomPlan(initial, roomGrant, origin, []);
      assert.throws(() => room.decide({text: '{"action":"enable","index":2}'}), {status: 409});
      assert.throws(() => reviewManagedDecision(reply('enable'), grant, before, before), {status: 409});
      const operation = operationPlan(initial, {accountId, roomId, edition: kind, id: ad.id, enabled: true}, 'trial', origin);
      const configuration = managedReadings(managedObject(initial.accounts[0].detail, operation.identity)).settings;
      assert.equal(operation.target.id, ad.id);
      assert.equal(operation.target.enabled, true);
      assert.equal(operation.layers.length, 1);
      verifyTrialOpening(initial.accounts[0], operation, configuration);
      for (const [parent, changed] of modifications) {
        const latest = snapshot(origin + 1000, parent, changed);
        assert.throws(() => verifyTrialOpening(latest.accounts[0], operation, configuration), {status: 409}, JSON.stringify([parent, changed]));
        assert.throws(() => reviewManagedDecision(reply('enable'), grant, before,
          inspectManaged(latest, grant, latest.asOf, before.baseline)), {status: 409}, JSON.stringify([parent, changed]));
      }
    }
    const disabled = {...project, enabled: false};
    const grant = single(launch);
    const before = inspectManaged(view(origin, disabled, 2), grant, origin);
    const opening = {...target, enabled: true};
    assert.deepEqual(operationPlan(view(origin, disabled, 2), opening, 'trial', origin).layers, ['project']);
    for (const reasons of [['ENABLE'], ['DISABLE_BY_QUOTA']]) {
      const latest = view(origin + 1000, disabled, 2, [{...task, reasons}]);
      assert.throws(() => operationPlan(latest, opening, 'trial', latest.asOf), /任务状态待核实/u);
      assert.throws(() => reviewManagedDecision(reply('enable'), grant, before,
        inspectManaged(latest, grant, latest.asOf, before.baseline)), {status: 409});
    }
  });

  for (const [name, grant] of [['暂停', entry], ['下调', decrease]]) {
    for (const stage of [2, 3]) {
      test(company + ' ' + name + (stage === 2 ? '预备' : '提交') + '前仍在有效期内，核算数据更新须放弃旧判断', timeout, async t => {
        const f = setup(t);
        const resume = f.hold('read' + stage);
        await f.start(single(grant));
        await f.reached('read' + stage);
        f.move(3000);
        f.change({}, 5);
        resume();
        await until(t, () => f.actions('releaseManaged').length);
        assert.equal(f.actions('prepare').length, stage - 2);
        assert.equal(f.actions('commit').length, 0);
        if (stage === 3) {
          assert.equal(f.actions('cancel').length, 1);
          assert.equal(f.receipt().sentAt, null);
        }
        assert.equal(f.writes(), 0);
      });
    }
  }

  for (const stage of [2, 3]) {
    test(company + ' 整场预算下调在' + (stage === 2 ? '预备' : '提交') + '前出价变化，原判断不能继续使用', timeout, async t => {
      const f = setup(t, {budgetFen: 40000});
      const resume = f.hold('read' + stage);
      await f.start(roomGrant);
      await f.reached('read' + stage);
      assert.equal(f.records.at(-1).action, 'budget');
      f.move(3000);
      f.change({bidFen: 25000});
      resume();
      await until(t, () => f.actions('releaseManaged').length);
      assert.equal(f.actions('prepare').length, stage - 2);
      assert.equal(f.actions('commit').length, 0);
      assert.equal(f.writes(), 0);
    });
  }

  test(company + ' 单户下调到达第120秒即失效，即使采集值未变化也不预备', timeout, async t => {
    const f = setup(t);
    const decide = f.hold('model'), resume = f.hold('read2');
    await f.start(single(decrease));
    await f.reached('model');
    f.move(59000);
    await until(t, () => f.actions('renewManaged').length > 0);
    f.move(119000);
    decide();
    await f.reached('read2');
    f.move(120000);
    resume();
    await until(t, () => f.actions('releaseManaged').length);
    assert.equal(f.actions('prepare').length, 0);
    assert.equal(f.writes(), 0);
  });

  test(company + ' 旧中心不要求新字段，单次下调按原协议成交', timeout, async t => {
    const f = setup(t, {strict: false});
    await f.start(single(decrease));
    await until(t, () => f.actions('releaseManaged').length);
    assert.equal(Object.hasOwn(f.actions('prepare')[0], 'decision'), false);
    assert.equal(f.receipt().state, 'verified');
    assert.equal(f.state().accounts[0].detail.standard[0].budgetFen, 40000);
    assert.equal(f.writes(), 1);
  });

  test(company + ' 项目中心拒绝缺失初判的自动预备，新手动请求和历史回查沿用原协议', timeout, async t => {
    const f = setup(t);
    const {decision, ...legacy} = await f.claim(origin + 120000);
    await assert.rejects(f.dispatch(legacy), {status: 409});
    assert.equal(f.receipt(), undefined);
    await f.dispatch({action: 'releaseManaged', leaseId, accountId, roomId});
    const manual = {action: 'prepare', requestId, source: 'manual', target};
    assert.equal((await f.dispatch(manual)).state, 'prepared');
    assert.equal((await f.dispatch(commit)).state, 'verified');
    assert.equal((await f.dispatch({action: 'review', requestId})).state, 'verified');
    assert.equal((await f.dispatch({action: 'history', accountId})).rows[0].source, 'manual');
    assert.equal(f.writes(), 1);
  });

  for (const [name, expires, edit] of [
    ['截止时刻', 0, {}], ['超出本轮时长', 120001, {}], ['预算变化', 120000, {budgetFen: 2000000}],
    ['出价变化', 120000, {bidFen: 25000}], ['已删除', 120000, {status: 'PROJECT_STATUS_DELETE'}],
    ['预算缺失', 120000, {budgetFen: null}],
  ]) {
    test(company + ' 项目中心预备时拒绝' + name, timeout, async t => {
      const f = setup(t);
      const command = await f.claim(origin + expires);
      f.change(edit);
      await assert.rejects(f.dispatch(command), {status: 409});
      assert.equal(f.receipt(), undefined);
      assert.equal(f.writes(), 0);
    });
  }

  for (const [name, collect] of [
    ['本轮时间已到', f => f.move(2000)],
    ['预算变化', f => f.change({budgetFen: 2000000})],
    ['订单增加', f => f.change({}, 5)],
  ]) {
    test(company + ' 发送事务再读发现' + name + '，不得取得发送许可', timeout, async t => {
      const f = setup(t);
      const command = await f.claim(origin + 2000);
      const receipt = await f.dispatch(command);
      assert.equal(receipt.expiresAt, origin + 2000);
      await assert.rejects(f.dispatch({...command, decision: {...command.decision, deadlineAt: origin + 3000}}), {status: 409});
      let checked = false;
      f.onSend(() => { checked = true; collect(f); });
      const result = await f.dispatch(commit);
      assert.equal(checked, true);
      assert.equal(result.sentAt, null);
      assert.ok(['expired', 'failed', 'cancelled'].includes(result.state), result.state);
      assert.equal(f.writes(), 0);
    });
  }

  test(company + ' 预备后独立回读原始配置变化，禁止写入', timeout, async t => {
    const f = setup(t);
    const command = await f.claim(origin + 120000);
    await f.dispatch(command);
    const resume = f.hold('detail');
    const submitted = f.dispatch(commit);
    await f.reached('detail');
    f.change({bidFen: 25000});
    resume();
    const result = await submitted;
    assert.equal(result.sentAt, null);
    assert.equal(f.writes(), 0);
  });

  test(company + ' 跨过决策期限后已发待核请求只查原单，不重新提交', timeout, async t => {
    const f = setup(t);
    const command = await f.claim(origin + 2000);
    await f.dispatch(command);
    const resume = f.hold('verify');
    const submitted = f.dispatch(commit);
    await f.reached('verify');
    f.move(31000);
    resume();
    assert.equal((await submitted).state, 'pending');
    assert.equal((await f.dispatch(commit)).state, 'pending');
    assert.equal((await f.dispatch({action: 'review', requestId})).state, 'pending');
    f.verifyAtGateway();
    const reviewed = await f.dispatch({action: 'review', requestId});
    assert.equal(reviewed.state, 'verified');
    assert.equal(reviewed.sentAt, origin);
    assert.equal(f.writes(), 1);
    assert.equal((await f.dispatch(commit)).state, 'verified');
    assert.equal(f.readCount('detail'), 1);
  });

  test(company + ' 119秒提交且中心已核实，121秒收回执仅确认一次，无平台凭据不归因', timeout, async t => {
    const f = setup(t);
    const decide = f.hold('model'), returnReceipt = f.hold('receipt');
    await f.start(single(entry));
    await f.reached('model');
    f.move(59000);
    await until(t, () => f.actions('renewManaged').length > 0);
    f.move(119000);
    decide();
    await f.reached('receipt');
    const row = f.receipt();
    assert.equal(row.state, 'verified');
    assert.equal(row.expiresAt, origin + 120000);
    f.move(121000);
    returnReceipt();
    await until(t, () => f.actions('releaseManaged').length);
    const proof = await f.dispatch({action: 'review', requestId: row.requestId});
    assert.equal(proof.state, 'verified');
    assert.equal(proof.attribution, 'unknown');
    assert.deepEqual(proof.target, target);
    assert.equal(proof.sentAt, origin + 119000);
    assert.equal(f.records.at(-1).phase, 'unconfirmed');
    assert.equal(f.records.at(-1).requestId, row.requestId);
    assert.equal(f.actions('commit').length, 1);
    assert.equal(f.writes(), 1);
  });
}
