import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {localSubmission} from './control-history.mjs';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {verifiedProjectPolicy} from '../../oceanengine-core-3.88.6/api/control-project.mjs';

const start = Date.parse('2026-12-18T11:00:00+08:00');
const accountId = '935100000000000001', roomId = '935100000000000002', projectId = '935100000000000003';
const taskId = '935100000000000004', other = '935100000000000005';
const goal = {targetCostFen: 1500, targetOrders: 30};
const project = {edition: 'standard', id: projectId};
const task = {edition: 'task', id: taskId};
const bid = (from, to) => ({...project, bidLimit: {from, to}});
const budget = (from, to) => ({...project, budgetLimit: {from, to}});
const adjust = (from, to) => ({...task, rateLimit: {from, to}});
const pause = {...project, enable: false, pause: true};
const enable = {...project, enable: true, pause: false};
const both = {...project, enable: true, pause: true};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = module => import('../' + company + '/src/' + company + '/' + module + '.mjs');
  async function services(read) {
    const {createCenter} = await read('center');
    const {createSafety} = await read('safety');
    const {createOperations} = await read('operations');
    const {createOperationObservations} = await read('operations-observation');
    const {createActivityStore} = await read('center-activity-store');
    const {inspectManaged, managedRequest} = await read('managed-policy');
    return {createCenter, createSafety, createOperations, createOperationObservations, createActivityStore,
      inspectManaged, managedRequest};
  }
  const previous = await services(name => import(`../../AI-Ocean-3.88.5/${company}/src/${company}/${name}.mjs`));
  const current = await services(load);
  const {reviewObservation} = await load('managed-observation');
  const {operationsStore, verifyObservation} = await load('operations-receipts');
  const {decisionEvidence, isAmountFen, managedContext, managedObject, managedReadings, matches, operationPlan,
    readEvidence, writeInput} = await load('operations-evidence');
  const {policyBody, releaseVersion} = await load('project-policy');
  const {createManagedSettings} = await load('managed-settings');
  const {operationCounts} = await load('project-runtime');
  const {managedAmounts} = await load('managed-amounts');
  const {createManaged} = await load('managed');
  const {roomPlan, InvalidRoomReply} = await load('room-plan');
  const {strategyApproval} = await load('strategy-plan');

  async function open(t, {enabled = true, taskRate = null, ids = [accountId], marketing = false, legacy = false,
    controlled = false} = {}) {
    const path = mkdtempSync(join(tmpdir(), 'observation-'));
    const source = new DatabaseSync(':memory:');
    const origin = controlled ? Math.ceil(Date.now() / 86400000) * 86400000 + 3 * 3600000 : start;
    const goals = controlled ? {...goal, targetOrders: 100} : goal;
    let at = origin, sequence = 50000, device = 'desk', runtime = legacy ? previous : current;
    const now = () => at;
    const next = () => String(++sequence);
    source.exec(`CREATE TABLE rooms(accountId TEXT PRIMARY KEY, roomId TEXT, awemeId TEXT, anchorId TEXT,
        name TEXT, status TEXT, startedAt INTEGER, endedAt INTEGER, reportedSpendFen INTEGER, reportedPaid INTEGER) STRICT;
      CREATE TABLE orders(paidAt INTEGER, name TEXT) STRICT;
      CREATE TABLE projects(accountId TEXT, id TEXT, enabled INTEGER, budgetFen INTEGER, bidFen INTEGER,
        spendFen INTEGER, paid INTEGER, shows INTEGER, clicks INTEGER, PRIMARY KEY(accountId,id)) STRICT;
      CREATE TABLE tasks(accountId TEXT, id TEXT, projectId TEXT, rate INTEGER, PRIMARY KEY(accountId,id)) STRICT;
      CREATE TABLE changes(accountId TEXT, id TEXT, enabled INTEGER, budgetFen INTEGER, bidFen INTEGER, rate INTEGER) STRICT;
      CREATE TABLE published(changeId INTEGER PRIMARY KEY) STRICT;
      CREATE TRIGGER publish AFTER INSERT ON published BEGIN
        UPDATE projects AS p SET enabled=coalesce(c.enabled,p.enabled), budgetFen=coalesce(c.budgetFen,p.budgetFen),
          bidFen=coalesce(c.bidFen,p.bidFen) FROM changes c WHERE c.rowid=NEW.changeId AND p.id=c.id AND p.accountId=c.accountId;
        UPDATE tasks AS t SET rate=c.rate FROM changes c WHERE c.rowid=NEW.changeId AND t.id=c.id AND t.accountId=c.accountId;
      END;`);
    for (const id of ids) {
      source.prepare("INSERT INTO rooms VALUES(?,?,'observe_local','781','观察测试','LIVING',?,NULL,900,2)")
        .run(id, roomId, origin - 300_000);
      source.prepare('INSERT INTO projects VALUES(?,?,?,50000,2000,900,2,75,5)').run(id, projectId, Number(enabled));
      if (taskRate) source.prepare('INSERT INTO tasks VALUES(?,?,?,?)').run(id, taskId, projectId, taskRate);
    }
    const addOrder = source.prepare("INSERT INTO orders VALUES(?,'观察测试')");
    addOrder.run(origin - 60_000);
    const projects = source.prepare(`SELECT id,id AS projectId,awemeId,enabled,budgetFen,bidFen,spendFen,paid,shows,clicks
      FROM projects JOIN rooms USING(accountId) WHERE accountId=?`);
    const tasks = source.prepare(`SELECT t.id,t.projectId,t.rate,p.bidFen*(100+t.rate)/100 AS bidFen,
      p.spendFen,p.paid,p.shows,p.clicks FROM tasks t JOIN projects p ON p.accountId=t.accountId AND p.id=t.projectId
      WHERE t.accountId=?`);
    function detail(id) {
      const ads = projects.all(id).map(row => ({...row, enabled: !!row.enabled, budgetMode: 'BUDGET_MODE_DAY',
        bidField: 'cpa_bid'}));
      return {standard: marketing ? [] : ads, marketing: marketing ? ads.map(row => ({...row,
        projectId: '935100000000000006', parentEnabled: true, pricing: 'PRICING_OCPM'})) : [], materials: [], partial: false,
        tasks: tasks.all(id).map(row => ({...row, enabled: true, status: 'ADJUSTING', reasons: ['ENABLE'],
          budgetMode: 'BUDGET_MODE_SET', budgetFen: 10000, settingType: 'RATIO', cpaRateOnly: true,
          cpaBidRate: row.rate, deepBidRate: null, bidField: null}))};
    }
    const ocean = {
      directory: () => source.prepare('SELECT accountId FROM rooms').all(),
      costs: () => source.prepare('SELECT accountId,reportedSpendFen AS spendFen FROM rooms').all(),
      rooms: id => source.prepare('SELECT * FROM rooms WHERE accountId=?').all(id),
      awemes: id => source.prepare('SELECT awemeId FROM rooms WHERE accountId=?').all(id),
      detail,
    };
    const count = source.prepare('SELECT count(*) AS n FROM orders WHERE name=? AND paidAt>=? AND paidAt<?');
    function orders(queries, signal, cutoffs) {
      signal?.throwIfAborted();
      return {asOf: at, partial: false, rows: queries.map(({name, from, to}, i) => {
        const through = cutoffs?.[i];
        return {name, from, to, count: count.get(name, from, to ?? at).n, partial: false,
          ...(through != null && {basis: {through, count: count.get(name, from, through).n}})};
      })};
    }
    const rights = new Map(['desk', 'second'].map(operatorId => [operatorId,
      {operatorId, accountIds: ids, managedAccountIds: ids, controlAccountIds: ids, stopLossAccountIds: []}]));
    let db, center, safety, ops, observations, activity, amounts, projectPolicy, delayed = false;
    const ledger = controlled && openTenantLedger(company, join(path, 'gateway.db'));
    function write({accountId, id, enabled, bidFen, budgetFen, rate, signal}) {
      signal.throwIfAborted();
      const result = source.prepare('INSERT INTO changes VALUES(?,?,?,?,?,?)').run(accountId, id,
        enabled == null ? null : Number(enabled), budgetFen ?? null, bidFen ?? null, rate ?? null);
      if (!delayed) publish(result.lastInsertRowid);
      at += 3000;
      return {ok: result.changes === 1};
    }
    function publish(index) {
      source.prepare('INSERT INTO published VALUES(?)').run(index);
    }
    function stored(requestId) {
      const row = db.prepare('SELECT plan FROM td_control_receipt WHERE requestId=?').get(requestId);
      return JSON.parse(row.plan);
    }
    function controls() {
      const budgetFen = {maxValueFen: 80000, maxIncreaseBps: 1000, maxIncreaseFen: 5000,
        maxRoomIncreaseFen: 10000, maxAccountIncreaseFen: 8000};
      const bidFen = {maxValueFen: 3000, maxIncreaseBps: 500, maxIncreaseFen: 100,
        maxRoomIncreaseFen: 500, maxAccountIncreaseFen: 400};
      const base = policyBody({tenant: company, collectionPaused: false, collectionAccountIds: ids,
        controlAccountIds: ids, actions: ['enable', 'disable', 'budgetFen', 'bidFen', 'rate'],
        maxBudgetFen: 80000, maxBidFen: 3000, managedLimits: {budgetFen, bidFen}});
      const policyVersion = releaseVersion(base, {collectionAccountIds: ids}, {publishedAt: origin - 1000});
      const policy = verifiedProjectPolicy(company, isAmountFen, {...base, policyVersion});
      const settings = createManagedSettings({db, now, project: policy, accounts: () => ids,
        busy: time => Object.values(operationCounts(db, time)).some(Boolean)});
      projectPolicy = {...policy, get managedLimits() { return settings.effective(); },
        get settingsVersion() { return settings.version(); }};
      function submit({signal, ...command}, receipt) {
        const key = {...receipt, command: bindEvidence(command, receipt.evidence), now: at};
        assert.equal(ledger.reserve(key, policy).fresh, true);
        ledger.markSending(key, policy);
        const result = write({...command, signal});
        assert.ok(result.ok);
        const change = source.prepare('SELECT rowid,id,accountId FROM changes WHERE rowid=last_insert_rowid()').get();
        assert.equal(change.id, command.id);
        assert.equal(change.accountId, command.accountId);
        ledger.settle({...key, now: at, state: 'accepted', receipt: localSubmission(company, command, change.rowid)});
        return result;
      }
      const reconciliation = {
        lookup: ledger.receipt,
        cancel(key) {
          ledger.cancel({...key, now: at});
          return ledger.receipt(key);
        },
        verify({command, evidence, observed, ...key}) {
          const plan = stored(key.requestId);
          const value = readEvidence(detail(command.accountId), plan.identity);
          assert.deepEqual(observed.value, value);
          assert.equal(matches(plan, key.step, value), true);
          ledger.settle({...key, now: at, command: bindEvidence(command, evidence), evidence,
            state: 'verified', receipt: {source: 'center', observedAt: observed.observedAt, value}});
          return ledger.receipt(key);
        },
      };
      return {projectPolicy, deviceExpiresAt: null, reconciliation, write: submit};
    }
    async function close() {
      await ops?.close();
      await safety?.close();
      await center?.close();
      if (db?.isOpen) db.close();
    }
    async function collect(time) {
      at = time;
      await center.tick();
      center.refresh(device, ids, ids);
      await center.tick();
    }
    async function connect() {
      const {createCenter, createSafety, createOperations, createActivityStore, createOperationObservations} = runtime;
      db = new DatabaseSync(join(path, 'center.db'));
      center = createCenter({db, ocean, now, orders: company === 'orgbravo' ? orders : null, adScope: 'account',
        managedAccounts: time => ops.managedAccounts(device, time), monitoredAccounts: time => safety.monitoredAccounts(time)});
      activity = createActivityStore(db);
      const deps = {db, now, snapshot: center.snapshot, write, ...(controlled && controls()), readDetail(id, day, identity, signal) {
        signal.throwIfAborted();
        return detail(id);
      }};
      safety = createSafety({...deps, scopeFor: id => rights.get(id)});
      ops = createOperations({...deps, safety, refresh: center.refresh, controlIdsFor: id => rights.get(id).controlAccountIds});
      observations = createOperationObservations(db);
      if (controlled) amounts = managedAmounts(db, projectPolicy, null);
      await collect(at);
    }
    t.after(async () => {
      await close();
      if (ledger) ledger.close();
      source.close();
      rmSync(path, {recursive: true});
    });
    await connect();
    const op = body => ops.dispatch(device, body);
    const funds = body => safety.dispatch(device, body);
    function raw(scope) {
      const state = center.snapshot(device, ids, scope);
      state.controlAccountIds = rights.get(device).controlAccountIds;
      if (amounts) state.health.managedPolicy = amounts.project(state, device);
      return state;
    }
    function state(view = raw(), allowed = ids, pair) {
      observations.attach(view, new Set(allowed), pair, at);
      return view;
    }
    function plan(view = state()) {
      return roomPlan(view, {action: 'start', roomId, accountIds: ids, model: 'local', ...goals}, at, []);
    }
    async function watchRound() {
      const desk = createManaged({now, lifetime: t.signal, readState: scope => state(raw(scope)),
        send: async ({request}) => ({ok: true, data: await funds(request)})});
      try {
        await desk.dispatch({action: 'start', roomId, accountIds: ids, model: 'local', ...goal}, t.signal);
        await new Promise(resolve => setImmediate(resolve));
        const [session] = desk.activeRooms();
        assert.equal(session.state, 'running');
        assert.match(session.message, /正在观察/);
      } finally {
        await desk.close();
      }
    }
    async function legacyPause() {
      const previous = new DatabaseSync(':memory:');
      t.after(() => previous.close());
      const store = operationsStore(previous);
      const target = {...project, roomId, accountId, enabled: false};
      const plan = operationPlan(raw(), target, 'managed', at);
      const request = next();
      store.reserve(request, device, store.owner, {...plan, leaseId: next(), detailAt: at}, at, at + 60000);
      assert.equal(store.claim(request, store.owner, at), true);
      assert.equal(store.send(request, store.owner, 0, at, at + 10000), true);
      assert.equal(write(writeInput(plan, plan.layers[0], t.signal)).ok, true);
      const result = {observedAt: at, value: readEvidence(detail(accountId), plan.identity)};
      store.observe(request, 1, result);
      assert.equal(await verifyObservation(store.get(request), result, null, t.signal), true);
      assert.equal(store.settle(request, 1, 'verified', result), true);
      assert.equal(Object.hasOwn(store.get(request), 'managedEffect'), false);
      const migrated = current.createOperationObservations(previous);
      return () => {
        const view = raw();
        migrated.attach(view, new Set(ids), undefined, at);
        return view;
      };
    }
    function operatorLog(time) {
      const room = raw().rooms[0];
      activity.remember(room, accountId, detail(accountId), at);
      activity.save(room, accountId, [{at: time, operator: '本地投手', title: '调整预算', objectId: projectId,
        objectType: '项目', objectName: '观察测试', changes: []}], {through: at, status: 'ok', last: at});
    }
    function single(entry) {
      const grant = runtime.managedRequest({action: 'start', accountId, roomId, model: 'local', ...goals,
        durationMinutes: 2, maxActions: 1, targets: [entry]});
      return runtime.inspectManaged(state(), grant, at);
    }
    function metrics(increase, paid, shows, elapsed) {
      source.prepare('UPDATE rooms SET reportedSpendFen=reportedSpendFen+?,reportedPaid=reportedPaid+?').run(increase, paid);
      source.prepare('UPDATE projects SET spendFen=spendFen+?,paid=paid+?,shows=shows+?').run(increase, paid, shows);
      for (let i = 1; i <= paid; i++) addOrder.run(at + elapsed - i);
      return collect(at + elapsed);
    }
    async function growthRoom(action) {
      const budget = action === 'budget', rate = action === 'adjust';
      if (budget) await metrics(44100, 60, 1500, 60000);
      const room = {roomId, accountIds: ids, leaseId: next()};
      const {policyVersion, settingsVersion} = projectPolicy;
      const growth = {mode: 'continuous', policyVersion, settingsVersion, expiresAt: at + 1800000,
        ...(!rate && {autonomous: true, plannedEndAt: at + 1800000}), allowBid: action === 'bid',
        allowRate: rate, allowEnable: false, maxRoomSpendFen: 90000, maxAccountRiskFen: 60000,
        maxIncreaseFen: 2500, maxRoomIncreaseFen: 5000, maxAccountIncreaseFen: 4000};
      const lease = await funds({action: 'startRoom', ...room, ...goals, growth});
      assert.deepEqual(lease.growth, growth);
      let samples;
      for (let i = 1; i <= 10; i++) {
        await metrics(i <= 5 ? 400 : 300, Number([0, 2, 4].includes(i % 5)), i <= 5 ? 20 : 10, 60000);
        samples = (await funds({action: 'renewRoom', ...room})).strategyHistory;
      }
      const plan = roomPlan(state(), {action: 'start', model: 'local', roomId, accountIds: ids, ...goals, growth}, at, [], samples);
      const input = JSON.parse(plan.input);
      assert.deepEqual(input.相邻核算窗口.map(({spendFen, count}) => [spendFen, count]), [[2000, 3], [1500, 3]]);
      const candidate = input.本轮候选.findLast(row => row.action === action && row.to > row.from);
      assert.ok(candidate, plan.input);
      const {choice, strategy} = plan.judge({text: JSON.stringify({candidateId: candidate.id}), assessment: {
        reason: 'orders', hold: {spendFen: 3500, orders: 6}, chosen: {spendFen: 3700, orders: 7}, review: 'next'}});
      assert.equal(strategy.state, rate ? 'pending' : 'approved');
      const growthApproval = rate && strategyApproval({...strategy, proposalId: next(), createdAt: at, expiresAt: at + 60000}, at);
      return {room, choice, growthApproval, growth};
    }
    async function checkObservation(growth, entry) {
      const room = {roomId, accountIds: ids, leaseId: next()};
      const lease = await funds({action: 'startRoom', ...room, ...goals, growth});
      const grant = current.managedRequest({action: 'start', roomId, accountIds: ids, model: 'local', ...goals, growth: lease.growth});
      const checked = current.inspectManaged(state(), {...grant, accountId, roomLeaseId: room.leaseId, targets: [entry]}, at);
      assert.equal(checked.waiting, true);
      assert.equal(checked.objects[0][entry.rateLimit ? '允许单次调幅' : '允许单次调整金额'], false);
      await funds({action: 'stopRoom', ...room});
    }
    async function claim(entry, {direct = false, id = accountId, active, growthApproval} = {}) {
      const key = {roomId, accountId: id, leaseId: next()};
      const room = active ?? {roomId, accountIds: ids, leaseId: next()};
      if (!direct && !active) await funds({action: 'startRoom', ...room, ...goals});
      try {
        const status = await op({action: 'claimManaged', ...key, ...(!direct && {roomLeaseId: room.leaseId}),
          ...(growthApproval && {growthApproval}), targets: [entry], durationMinutes: 2, maxActions: 1});
        if (controlled) assert.equal(status.decisionRequired, true);
      } catch (error) {
        if (!direct) await funds({action: 'stopRoom', ...room});
        throw error;
      }
      async function release() {
        await op({action: 'releaseManaged', ...key});
        if (!direct) await funds({action: 'stopRoom', ...room});
      }
      function prepare(change) {
        const target = {accountId: id, roomId, id: entry.id, edition: entry.edition, ...change};
        const body = {action: 'prepare', source: 'managed', requestId: next(), leaseId: key.leaseId, target};
        if (controlled) {
          const view = raw(), [live] = view.rooms;
          const object = managedObject(view.accounts.find(a => a.accountId === id).detail, {...target, awemeId: live.awemeId});
          body.decision = decisionEvidence(managedContext(view, live), managedReadings(object), target, key.leaseId, at + 60000);
        }
        return op(body);
      }
      return {release, prepare};
    }
    function commit({requestId}) {
      return op({action: 'commit', requestId, confirmParentId: null});
    }
    async function send(entry, change, options) {
      const lease = await claim(entry, options);
      const prepared = await lease.prepare(change);
      assert.equal(prepared.state, 'prepared');
      const result = await commit(prepared);
      await lease.release();
      return result;
    }
    async function denied(entry, change, options) {
      const lease = await claim(entry, options);
      await assert.rejects(async () => lease.prepare(change), error => error.status === 409 && /仍在观察/.test(error.message));
      await lease.release();
    }
    async function rejectGrowth(entry) {
      const records = () => db.prepare('SELECT count(*) n FROM td_control_receipt').get().n;
      const before = [records(), writes()];
      if (entry.enable) assert.equal(single(entry).objects[0].允许开启, false);
      else assert.throws(() => single(entry), {status: 409, message: /须先取得整场放量授权/});
      await assert.rejects(claim(entry, {direct: true}), {status: 409, message: /须先取得整场放量授权/});
      if (entry.enable && entry.pause) {
        await assert.rejects(claim(entry), {status: 400, message: /允许方向/});
      } else await assert.rejects(claim(entry), {status: 409, message: /本场放量授权/});
      assert.deepEqual([records(), writes()], before);
      assert.equal(db.prepare('SELECT count(*) n FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().n, 0);
    }
    async function upgrade() {
      assert.equal(runtime, previous);
      await close();
      runtime = current;
      await connect();
    }
    const review = (view = state(), time = at) => reviewObservation({view, room: view.rooms[0]},
      {...goals, accountIds: ids}, time, 120_000);
    const writes = () => source.prepare('SELECT count(*) AS n FROM changes').get().n;
    return {source, now, op, state, raw, collect, plan, single, claim, send, denied, rejectGrowth, upgrade, commit, writes, publish,
      growthRoom, metrics, stored, checkObservation,
      review, watchRound, legacyPause, operatorLog, capture: () => observations.capture(raw('summary'), center.snapshot, at),
      row: () => state().accounts.find(a => a.accountId === accountId).managedObservations?.[0],
      delay: () => { delayed = true; }, restart: async () => { await close(); device = 'second'; await connect(); }};
  }

  async function history(t, entry, change, options) {
    const f = await open(t, {...options, legacy: true});
    const receipt = await f.send(entry, change);
    assert.equal(receipt.state, 'verified');
    await f.upgrade();
    const reviewed = await f.op({action: 'review', requestId: receipt.requestId});
    assert.equal(reviewed.state, 'verified');
    assert.equal(reviewed.attribution, 'unknown');
    assert.equal(f.writes(), 1);
    return f;
  }

  for (const [action, field, entry, change, reverse, back, delta, further] of [
    ['bid', 'bidFen', bid(2000, 2040), 2040, bid(2040, 2000), 2000, 40, bid(2040, 2060)],
    ['budget', 'budgetFen', budget(50000, 52500), 52500, budget(52500, 50000), 50000, 2500, budget(52500, 54000)],
    ['adjust', 'rate', adjust(20, 21), 21, adjust(21, 20), 20, 20, adjust(21, 22)],
  ]) {
    test(company + ' 整场放量授权下的 ' + action + ' 经回读核实后观察十分钟，覆盖后恢复下调', async t => {
      const task = action === 'adjust';
      const f = await open(t, {controlled: true, taskRate: task ? 22 : null});
      if (task) {
        assert.equal((await f.send(adjust(22, 20), {rate: 20})).state, 'verified');
        await f.metrics(500, 1, 20, 600000);
        assert.equal(f.row().covered, true);
      }
      await f.rejectGrowth(entry);
      const {room, choice, growthApproval, growth} = await f.growthRoom(action);
      assert.deepEqual(choice.entry, entry);
      assert.equal(choice.target[field], change);
      const result = await f.send(entry, {[field]: change}, {active: room, growthApproval});
      assert.equal(result.state, 'verified');
      assert.equal(result.attribution, 'official');
      const saved = f.stored(result.requestId);
      assert.equal(saved.growthAuthorization.leaseId, room.leaseId);
      assert.equal(saved.growthRisk.allowed, true);
      assert.equal(saved.growthIncreaseFen, delta);
      assert.equal(saved.observation.growth, true);
      if (task) assert.deepEqual(saved.growthApproval, growthApproval);
      const verified = f.now(), end = verified + 600000;
      await f.collect(end - 1);
      await f.restart();
      const row = f.row();
      assert.equal(row.action, action);
      assert.equal(row.observedAt, verified);
      assert.equal(row.readDelayMs, 3000);
      assert.equal(row.until, end);
      assert.equal(row.covered, false);
      assert.deepEqual(f.review(), {verified: true, until: end});
      assert.equal(f.review(f.state(), end).verified, false);
      assert.deepEqual(JSON.parse(f.plan().input).广告户[0].当日广告[choice.index - 1].允许操作, []);
      await f.checkObservation(growth, further);
      await f.denied(reverse, {[field]: back});
      await f.metrics(200, 1, 10, 90001);
      assert.equal(f.row().covered, true);
      assert.equal(f.row().coverageDelayMs, 90000);
      assert.equal(f.row().interference, false);
      assert.deepEqual(f.row().delta, {adSpendFen: 200, spendFen: 200, paid: 1, count: 1, shows: 10, clicks: 0});
      const response = {action, index: choice.index, [field]: back};
      assert.deepEqual(f.plan().decide({text: JSON.stringify(response)}).entry, reverse);
      assert.equal((await f.send(reverse, {[field]: back})).state, 'verified');
      assert.equal(f.writes(), task ? 3 : 2);
    });
  }

  test(company + ' 整场调价按独立核实时间观察，重启换设备后模型与中心同时受限', async t => {
    const f = await history(t, bid(2000, 2100), {bidFen: 2100});
    const verified = f.now();
    assert.equal(verified, start + 3000);
    await f.collect(start + 119999);
    assert.equal(f.single(bid(2100, 2000)).objects[0].允许单次调整金额, false);
    const lease = await f.claim(bid(2100, 2000), {direct: true});
    await assert.rejects(async () => lease.prepare({bidFen: 2000}), /120 秒/);
    await lease.release();
    await f.collect(start + 220000);
    await f.restart();
    const row = f.row();
    assert.equal(row.action, 'bid');
    assert.equal(row.attribution, 'unknown');
    assert.equal(row.observedAt, verified);
    assert.equal(row.until, verified + 600000);
    assert.equal(row.covered, false);
    assert.equal(row.before.spendFen, 900);
    assert.equal(row.before.count, company === 'orgbravo' ? 1 : 2);
    assert.deepEqual(f.review(), {verified: true, until: row.until});
    assert.equal(f.review(f.state(), f.now() + 120_000).verified, false);
    const plan = f.plan();
    const ad = JSON.parse(plan.input).广告户[0].当日广告[0];
    assert.equal(plan.waiting, true);
    assert.deepEqual(ad.允许操作, []);
    assert.equal(ad.调控观察[0].观察截止毫秒, row.until);
    assert.equal(ad.调控观察[0].原请求归因已核实, false);
    assert.doesNotMatch(plan.input, /93510000000000000|observe_local|desk|requestId|leaseId/);
    assert.throws(() => plan.decide({text: '{"action":"pause","index":1}'}), InvalidRoomReply);
    await f.watchRound();
    await f.rejectGrowth(bid(2100, 2200));
    await f.denied(bid(2100, 2000), {bidFen: 2000});
    await f.denied(pause, {enabled: false});
    await f.rejectGrowth(budget(50000, 60000));
    assert.equal(f.writes(), 1);
  });

  for (const [action, options, entry, change, reverse, back] of [
    ['enable', {enabled: false}, enable, {enabled: true}, pause, {enabled: false}],
    ['pause', {}, pause, {enabled: false}, enable, {enabled: true}],
    ['adjust', {taskRate: 20}, adjust(20, 25), {rate: 25}, adjust(25, 20), {rate: 20}],
    ['budget', {}, budget(50000, 60000), {budgetFen: 60000}, budget(60000, 50000), {budgetFen: 50000}],
    ['bid', {}, bid(2000, 2100), {bidFen: 2100}, bid(2100, 2000), {bidFen: 2000}],
  ]) {
    test(company + ' ' + action + ' 截止前一毫秒不放行，双侧覆盖后仍须核对操作权限', async t => {
      const f = action === 'pause' ? await open(t, {controlled: true}) : await history(t, entry, change, options);
      if (action === 'pause') assert.equal((await f.send(entry, change)).state, 'verified');
      const end = f.now() + (action === 'budget' ? 300000 : 600000);
      await f.collect(end - 1);
      const row = f.row();
      assert.equal(row.action, action);
      assert.equal(row.until, end);
      assert.equal(row.readDelayMs, 3000);
      assert.equal(row.covered, false);
      const index = entry.edition === 'standard' ? 1 : 2;
      assert.deepEqual(JSON.parse(f.plan().input).广告户[0].当日广告[index - 1].允许操作, []);
      if (action === 'pause') {
        await f.rejectGrowth(reverse);
        await f.rejectGrowth(both);
      } else await f.denied(reverse, back);
      f.source.exec(`UPDATE projects SET spendFen=1123,paid=5,shows=107,clicks=9;
        UPDATE rooms SET reportedSpendFen=1145,reportedPaid=4;`);
      f.source.prepare("INSERT INTO orders VALUES(?,'观察测试')").run(end + 20000);
      await f.collect(end + 90000);
      const delayed = f.raw();
      delayed.accounts[0].detailAt = end - 1;
      const waiting = f.state(delayed).accounts[0].managedObservations[0];
      assert.equal(waiting.covered, false);
      assert.equal(waiting.delayMs, 1);
      const gap = f.raw();
      gap.accounts[0].detail[entry.edition === 'task' ? 'tasks' : 'standard'][0].paid = null;
      const missing = f.state(gap).accounts[0].managedObservations[0];
      assert.equal(missing.covered, false);
      assert.equal(missing.missing, true);
      assert.equal(missing.delta.paid, null);
      const complete = f.row();
      assert.equal(complete.covered, true);
      assert.equal(complete.coverageDelayMs, 90000);
      assert.equal(complete.interference, false);
      assert.equal(complete.missing, false);
      assert.deepEqual(complete.delta, {adSpendFen: 223, paid: 3, shows: 32, clicks: 4, spendFen: 245,
        count: company === 'orgbravo' ? 1 : 2});
      const choice = action === 'enable' ? 'pause' : action === 'pause' ? 'enable' : action;
      const answer = {action: choice, index, ...('enabled' in back ? {} : back)};
      const target = {roomId, accountId, edition: entry.edition, id: entry.id, ...back};
      if (action === 'pause') {
        assert.equal(f.plan().waiting, false);
        assert.throws(() => f.plan().decide({text: JSON.stringify(answer)}), InvalidRoomReply);
        await f.rejectGrowth(reverse);
        const ticket = await f.op({action: 'prepare', source: 'manual', requestId: '617', target});
        assert.equal(ticket.activation.budgetFen, 50000);
        assert.equal(ticket.activation.bidFen, 2000);
        assert.equal(ticket.policyVersion, f.raw().health.managedPolicy.policyVersion);
        assert.equal((await f.commit(ticket)).state, 'verified');
      } else {
        assert.deepEqual(f.plan().decide({text: JSON.stringify(answer)}).target, target);
        assert.equal((await f.send(reverse, back)).state, 'verified');
      }
      assert.equal(f.writes(), 2);
    });
  }

  test(company + ' 同场成本明确超过目标时只保留减量，原始目标和授权方向仍由中心核验', async t => {
    const f = await history(t, bid(2000, 2100), {bidFen: 2100});
    f.source.exec('UPDATE rooms SET reportedSpendFen=4500; UPDATE projects SET spendFen=4500;');
    await f.collect(start + 120000);
    const plan = f.plan(), ad = JSON.parse(plan.input).广告户[0].当日广告[0];
    assert.equal(plan.waiting, false);
    assert.equal(f.review().verified, false);
    assert.ok(ad.允许操作.includes('pause'));
    assert.deepEqual(ad.可调出价分, [[1, 2099]]);
    assert.ok(ad.可调预算分.every(([, ceiling]) => ceiling < 50000));
    assert.throws(() => plan.decide({text: '{"action":"bid","index":1,"bidFen":2200}'}));
    const lease = await f.claim(bid(2100, 2000));
    await assert.rejects(async () => lease.prepare({bidFen: 1999}), /授权/);
    assert.equal((await f.commit(await lease.prepare({bidFen: 2000}))).state, 'verified');
    await lease.release();
    assert.equal(f.writes(), 2);
    assert.deepEqual(f.state().accounts[0].managedObservations.map(row => row.interference), [true, true]);
  });

  test(company + ' 逐对象授权减量仍需间隔 120 秒，不能扩大为其他金额或后续增量', async t => {
    const f = await history(t, bid(2000, 2100), {bidFen: 2100});
    await f.collect(start + 120000);
    assert.equal(f.single(bid(2100, 1950)).objects[0].允许单次调整金额, true);
    assert.equal((await f.send(bid(2100, 1950), {bidFen: 1950}, {direct: true})).state, 'verified');
    await f.collect(start + 240000);
    await f.rejectGrowth(bid(1950, 2000));
    assert.equal(f.writes(), 2);
  });

  test(company + ' 已撤销的单户双向启停授权不能在观察中改走单户或整场重开', async t => {
    const f = await open(t, {legacy: true});
    assert.equal((await f.send(both, {enabled: false}, {direct: true})).state, 'verified');
    await f.collect(start + 120000);
    await f.denied(enable, {enabled: true});
    await f.denied(enable, {enabled: true}, {direct: true});
    assert.equal(f.single(both).objects[0].允许开启, true);
    await f.upgrade();
    assert.equal(f.row().directSwitch, true);
    assert.equal(f.row().covered, false);
    await f.rejectGrowth(enable);
    await f.rejectGrowth(both);
    assert.equal(f.writes(), 1);
  });

  for (const [entry, change] of [[enable, {enabled: true}], [bid(2000, 2100), {bidFen: 2100}]]) {
    test(company + ' 升级后不能复用旧单户' + (entry.enable ? '开启' : '上调') + '的预备请求或租约', async t => {
      const f = await open(t, {legacy: true, enabled: !entry.enable});
      const lease = await f.claim(entry, {direct: true});
      const ticket = await lease.prepare(change);
      assert.equal(ticket.state, 'prepared');
      await f.upgrade();
      await assert.rejects(f.commit(ticket), {status: 409, message: /授权已失效/});
      await assert.rejects(lease.prepare(change), {status: 409, message: /授权已失效/});
      const reviewed = await f.op({action: 'review', requestId: ticket.requestId});
      assert.equal(reviewed.state, 'cancelled');
      assert.equal(reviewed.sentAt, null);
      await f.rejectGrowth(entry);
      assert.equal(f.row(), undefined);
      assert.equal(f.writes(), 0);
    });
  }

  test(company + ' 标准版单元跨设备保留原双向授权边界，旧观察与新操作均标记干扰', async t => {
    const f = await open(t, {marketing: true, legacy: true});
    const entry = {...both, edition: 'marketing'};
    assert.equal((await f.send(entry, {enabled: false}, {direct: true})).state, 'verified');
    await f.collect(start + 120000);
    await f.restart();
    assert.equal(f.row().edition, 'marketing');
    assert.equal(f.row().projectId, '935100000000000006');
    assert.equal(f.plan().waiting, true);
    assert.equal(f.single(entry).objects[0].允许开启, true);
    assert.equal((await f.send(entry, {enabled: true}, {direct: true})).state, 'verified');
    await f.upgrade();
    await f.rejectGrowth(entry);
    assert.equal(f.writes(), 2);
    assert.deepEqual(f.state().accounts[0].managedObservations.map(row => row.interference), [true, true]);
  });

  test(company + ' 下调后仍可按本场原授权减量，禁止反向抬价和跨字段放量', async t => {
    const f = await open(t);
    assert.equal((await f.send(bid(2000, 1900), {bidFen: 1900})).state, 'verified');
    await f.collect(start + 120000);
    const plan = f.plan(), input = JSON.parse(plan.input);
    const [ad] = input.广告户[0].当日广告;
    assert.equal(input.允许放量, false);
    assert.equal(ad.仅允许减量, true);
    assert.ok(ad.允许操作.includes('pause'));
    assert.deepEqual(ad.可调出价分, [[1, 1899]]);
    assert.deepEqual(ad.可调预算分, [[901, 49999]]);
    await f.rejectGrowth(bid(1900, 2000));
    await f.rejectGrowth(budget(50000, 60000));
    assert.equal((await f.send(pause, {enabled: false})).state, 'verified');
  });

  test(company + ' 未决回执不当作成功，复核独立回读后才开始计时且不重发', async t => {
    const f = await open(t, {legacy: true});
    f.delay();
    const lease = await f.claim(bid(2000, 2100), {direct: true});
    const initial = await f.commit(await lease.prepare({bidFen: 2100}));
    assert.equal(initial.state, 'pending');
    await assert.rejects(lease.release, /授权已失效/);
    await f.upgrade();
    await assert.rejects(lease.release, /授权已失效/);
    await f.collect(start + 720000);
    const row = f.row();
    assert.equal(row.pending, true);
    assert.deepEqual(f.review(), {pending: true, verified: false});
    assert.equal(row.until, null);
    assert.equal(row.observedAt, null);
    assert.equal(f.plan().waiting, true);
    assert.equal(f.single(pause).objects[0].允许暂停, false);
    f.publish(1);
    assert.equal((await f.op({action: 'review', requestId: initial.requestId})).state, 'verified');
    assert.equal(f.row().until, f.now() + 600000);
    assert.equal(f.writes(), 1);
  });

  test(company + ' 手动操作保持原有流程，观察记录同期干扰且首次覆盖数据落盘', async t => {
    const f = await history(t, bid(2000, 2100), {bidFen: 2100});
    await f.collect(start + 60000);
    const manual = await f.op({action: 'prepare', source: 'manual', requestId: '616',
      target: {...project, accountId, roomId, bidFen: 2000}});
    assert.equal((await f.commit(manual)).state, 'verified');
    await f.collect(start + 180000);
    assert.equal(f.review().verified, false);
    await f.collect(start + 603000);
    const row = f.row();
    assert.equal(row.covered, true);
    assert.equal(row.interference, true);
    assert.equal(row.delta.adSpendFen, 0);
    f.source.exec('UPDATE projects SET spendFen=1000; UPDATE rooms SET reportedSpendFen=1000;');
    await f.collect(start + 780000);
    await f.restart();
    assert.deepEqual(f.row(), row);
    assert.equal(f.state().accounts[0].managedObservations.length, 1);
    assert.equal(f.writes(), 2);
  });

  test(company + ' 同名对象按户与场次隔离，未获调控和托管授权的视图无观察明细', async t => {
    const f = await open(t, {ids: [accountId, other], legacy: true});
    f.source.prepare("INSERT INTO orders VALUES(?,'观察测试')").run(start + 1000);
    await f.collect(start + 120000);
    assert.equal((await f.send(bid(2000, 2100), {bidFen: 2100})).state, 'verified');
    await f.upgrade();
    await f.collect(start + 240000);
    const plan = f.plan();
    assert.equal(plan.waiting, false);
    const ads = JSON.parse(plan.input).广告户;
    assert.deepEqual(ads[0].当日广告[0].允许操作, []);
    assert.ok(ads[1].当日广告[0].允许操作.includes('bid'));
    assert.equal(ads[1].当日广告[0].调控观察, undefined);
    const restricted = f.raw();
    restricted.controlAccountIds = [other];
    const later = f.raw();
    later.rooms[0].startedAt += 1;
    for (const view of [f.state(restricted), f.state(f.raw(), [other]), f.state(f.raw(), [accountId], id => id === other),
      f.state(f.raw('summary')), f.state(later)]) {
      assert.equal(view.accounts.some(row => row.managedObservations), false);
    }
    assert.equal((await f.send(bid(2000, 1900), {bidFen: 1900}, {id: other})).state, 'verified');
    assert.equal(f.row().interference, true);
  });

  test(company + ' 未发送的预备与撤销不进入观察，未获授权的目标不产生回执', async t => {
    const f = await open(t);
    const lease = await f.claim(pause);
    await assert.rejects(async () => lease.prepare({enabled: true}), /授权/);
    const prepared = await lease.prepare({enabled: false});
    assert.equal(f.row(), undefined);
    const cancelled = await f.op({action: 'cancel', requestId: prepared.requestId});
    assert.equal(cancelled.state, 'cancelled');
    await lease.release();
    await f.restart();
    assert.equal(f.row(), undefined);
    assert.equal(f.plan().waiting, false);
    assert.equal(f.writes(), 0);
    assert.equal((await f.op({action: 'history', accountId})).rows.length, 0);
  });

  test(company + ' 无人查看时留存首次到期样本，平台投手日志晚到仍标记干扰', async t => {
    const f = await history(t, budget(50000, 60000), {budgetFen: 60000});
    const end = f.now() + 300000;
    await f.collect(end);
    f.capture();
    f.source.exec('UPDATE projects SET spendFen=1200; UPDATE rooms SET reportedSpendFen=1200;');
    await f.collect(end + 120000);
    await f.restart();
    assert.equal(f.row().covered, true);
    assert.equal(f.row().after.adAt, end);
    assert.equal(f.row().coverageDelayMs, 0);
    assert.equal(f.row().delta.adSpendFen, 0);
    assert.equal(f.row().interference, false);
    f.operatorLog(end + 10000);
    assert.equal(f.row().interference, false);
    f.operatorLog(end - 10000);
    assert.equal(f.row().interference, true);
    const input = f.plan().input;
    assert.doesNotMatch(input, /本地投手|观察测试|93510000000000000/);
    assert.equal(JSON.parse(input).广告户[0].当日广告[0].调控观察[0].同期干扰, true);
  });

  test(company + ' 从旧版已核实回执重建，不推断原有双向授权或伪造操作前指标', async t => {
    const f = await open(t);
    const legacy = await f.legacyPause();
    const end = f.now() + 600000;
    await f.collect(start + 120000);
    const view = legacy();
    const row = view.accounts[0].managedObservations[0];
    assert.equal(row.action, 'pause');
    assert.equal(row.directSwitch, false);
    assert.equal(row.until, end);
    assert.equal(row.before, null);
    assert.equal(row.missing, true);
    assert.equal(row.delta.count, null);
    assert.equal(f.plan(view).waiting, true);
    assert.equal(f.review(view).verified, false);
    await f.collect(end);
    const done = legacy().accounts[0].managedObservations[0];
    assert.equal(done.covered, true);
    assert.equal(done.missing, true);
    assert.equal(done.delta.adSpendFen, null);
  });

  test(company + ' 广告已更新仍等整场核算覆盖，读数回退不计为负增量', async t => {
    const f = await history(t, bid(2000, 2100), {bidFen: 2100});
    const end = f.now() + 600000;
    await f.collect(end - 1);
    const prior = f.raw();
    await f.collect(end + 5000);
    const view = f.raw();
    view.rooms = prior.rooms;
    const late = f.state(view).accounts[0].managedObservations[0];
    assert.equal(late.covered, false);
    assert.equal(late.after.adAt, end + 5000);
    assert.equal(late.after.through, end - 1);
    assert.equal(late.delayMs, 1);
    const incomplete = f.raw();
    incomplete.accounts[0].detail.standard[0].clicks = 4;
    const reset = f.state(incomplete).accounts[0].managedObservations[0];
    assert.equal(reset.delta.clicks, null);
    assert.equal(reset.covered, false);
    assert.equal(reset.interference, true);
    await f.collect(end + 120000);
    assert.equal(f.row().covered, true);
    assert.equal(f.row().interference, true);
  });
}
