import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {historicalGateway} from './control-history.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, startedAt = Date.parse('2026-12-01T08:00:00+08:00');
const goal = {targetCostFen: 1000, targetOrders: 20};
const growth = {mode: 'first', trial: 'aa', policyVersion: 'a'.repeat(64)};
const ab = {...growth, trial: 'ab'};
const conflict = {status: 409};
const id = n => String(738000 + n);
const actor = n => 'experiment_' + n;
const input = (n, accountIds = [id(n)]) => ({roomId: String(839000 + n), startedAt,
  at: startedAt + minute, accountIds, ...goal, growth});

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {transaction} = await load('../runtime/transaction');
  const {createGrowthExperiment} = await load('experiment-center');
  const {createCenterStore} = await load('center-store');
  const {createRoster} = await load('roster');
  const {createSessionArchive} = await load('archive');
  const {createTeam} = await load('team');
  const {createKnowledgeCenter} = await load('knowledge-center');
  const {operationsStore, ticket} = await load('operations-receipts');
  const historical = await historicalGateway(company);
  const {createLearning} = await load('learning');
  const {createLearningStore} = await load('learning-store');

  function room(n, at, orderCount, spendFen, elapsed, start = startedAt) {
    const endedAt = elapsed ? start + elapsed * minute : null;
    const through = endedAt ?? at;
    const accountId = id(n), awemeId = actor(n);
    const row = {company, anchorId: String(769000 + n), awemeId, accountIds: [accountId],
      startedAt: start, roomId: input(n).roomId, status: endedAt ? 'END' : 'LIVING', endedAt, observedAt: at};
    if (company === 'orgbravo') {
      return {...row, orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        partial: false, sessionSpendFen: spendFen, orderCount, ordersAt: at, spendByAccount: [{accountId, at, fen: spendFen}],
        costBasis: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: 0}};
    }
    Object.assign(row, {partial: true, adEligible: true, dataIssue: 'binding', orderCount: null,
      sessionSpendFen: null, ordersAt: null, costBasis: null, adSamples: [{accountId, at, paid: orderCount, fen: spendFen}]});
    row.orderAnalysis = resolveOrderAnalysis(row, {mode: 'auto', adScope: 'room', ordersEnabled: false,
      targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
    return row;
  }

  function state(at, size) {
    const accounts = Array.from({length: size}, (_, n) => ({company, accountId: id(n), name: '测试户' + n,
      awemes: [{awemeId: actor(n), name: '测试主播' + n}]}));
    return {version: '2.0', company, asOf: at, rooms: [], accounts, controlAccountIds: accounts.map(x => x.accountId),
      health: {directoryReady: true, ordersEnabled: company === 'orgbravo', directoryAt: at,
        directory: {rooms: size, accounts: size, awemes: size}}};
  }

  function center(t, size) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const view = state(startedAt + minute, size);
    const now = () => view.asOf;
    const all = view.controlAccountIds;
    createCenterStore(db).directory(view.accounts, now());
    const orderNames = Object.fromEntries(view.accounts.map(({awemes: [row]}) => [row.awemeId, row.name]));
    const roster = createRoster({db, now, orderNames, anchorLabels: orderNames});
    const team = createTeam({db, now, label: roster.label});
    const archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
    const ads = company === 'orgalpha' && createAdArchive(db);
    const knowledge = createKnowledgeCenter({db, now, team, roster, collectingLogs: false});
    const receipts = operationsStore(db);
    const experiments = createGrowthExperiment(db, knowledge.experimentRooms.bind(null, view));
    const enroll = data => transaction(db, () => experiments.enroll(data));
    const report = ids => experiments.report({accountIds: ids ?? all, at: now()});
    function observe(at, rooms) {
      view.asOf = view.health.directoryAt = at;
      view.rooms = rooms;
      if (ads) ads.record(rooms, at);
      else archive.record(view);
      knowledge.record(view);
    }
    function intercept(n, source, verified) {
      const {roomId, accountIds: [accountId], at} = input(n);
      const requestId = String(938000 + n);
      const target = {roomId, accountId, id: String(9380000 + n), edition: 'standard', budgetFen: 51000};
      const projectId = target.id;
      const plan = {source, route: 'api', parentRequired: false,
        identity: {...target, company, startedAt, awemeId: actor(n), projectId}, target,
        before: {projectId, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50000},
        layers: ['project'], policyVersion: growth.policyVersion};
      receipts.reserve(requestId, 'desk', receipts.owner, plan, at, at + 60000);
      assert.ok(receipts.claim(requestId, receipts.owner, at));
      assert.ok(receipts.send(requestId, receipts.owner, 0, at, at + 5000));
      if (!verified) return;
      const observedAt = at + 1000;
      const proof = {observedAt, value: {...plan.before, budgetFen: target.budgetFen}};
      const gateway = verified === 'observed' ? undefined : historical(receipts.get(requestId), proof);
      assert.ok(receipts.settle(requestId, 1, 'verified', proof, undefined, gateway));
      assert.equal(ticket(receipts.get(requestId)).attribution, verified === 'observed' ? 'unknown' : 'official');
    }
    return {db, observe, report, enroll, intercept, now};
  }

  test(company + ' 分配和整场租约一起提交，重开数据库、换设备或更改户序不会换组', t => {
    const folder = mkdtempSync(join(tmpdir(), 'growth-experiment-'));
    const path = join(folder, 'center.sqlite');
    let db = new DatabaseSync(path), api = createGrowthExperiment(db);
    t.after(() => { db.close(); rmSync(folder, {recursive: true, force: true}); });
    const enter = row => transaction(db, () => api.enroll(row));
    const first = input(1, [id(0), id(1)]);
    assert.equal(enter({...first, growth: undefined}), null);
    assert.throws(() => enter({...first, growth: ab}), conflict);
    assert.throws(() => enter({...first, growth: {...growth, mode: 'continuous'}}), {status: 400});
    assert.throws(() => transaction(db, () => {
      api.enroll(first);
      db.exec('INSERT INTO td_growth_assignment SELECT * FROM td_growth_assignment');
    }), /UNIQUE/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_growth_cluster').get().n, 0);
    const result = enter({...first, deviceId: 'desktop-1'});
    assert.equal(result.allowIncrease, false);
    assert.equal(result.phase, 'aa');
    db.close();
    db = new DatabaseSync(path);
    api = createGrowthExperiment(db);
    assert.deepEqual(enter({...first, deviceId: 'desktop-2', accountIds: first.accountIds.toReversed()}), result);
    assert.deepEqual(enter({...first, growth: undefined}), result);
    assert.deepEqual(enter(input(2, [id(1), id(2)])), result);
    assert.deepEqual(enter(input(3, [id(2)])), result);
    assert.throws(() => enter({...first, targetOrders: 1}), conflict);
    assert.throws(() => enter({...first, startedAt: startedAt + 1}), conflict);
    assert.throws(() => enter({...first, accountIds: [id(0)]}), conflict);
    assert.throws(() => enter({...first, growth: ab}), conflict);
    assert.equal(db.prepare('SELECT count(DISTINCT clusterId) AS n FROM td_growth_cluster').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_growth_assignment').get().n, 3);
  });

  test(company + ' 中心基于真实归档、执行回执和初次分配核算，未成熟、失访和越权场次不混用', t => {
    const f = center(t, 5);
    const entries = [0, 1, 2, 3].map(n => f.enroll(input(n)));
    assert.ok(entries.every(x => !x.allowIncrease));
    f.intercept(0, 'manual', true);
    f.intercept(1, 'managed', false);
    f.intercept(2, 'managed', true);
    const at = startedAt + 40 * minute;
    f.observe(at, [room(0, at, 2, 1200, 15), room(1, at, 7, 4500, 30), room(2, at, 0, 500, 15)]);
    const total = (report, field) => (report.control[field] ?? 0) + (report.treatment[field] ?? 0);
    const [summary] = f.report();
    assert.deepEqual(['assigned', 'mature', 'pending', 'lost', 'executed', 'notExecuted', 'unknownExecution', 'manualRooms',
      'orders', 'spendFen', 'zeroOrderRooms', 'overTargetRooms'].map(key => total(summary, key)),
      [4, 2, 1, 1, 1, 2, 1, 1, 2, 1700, 1, 1]);
    assert.equal(summary.comparison.recommendation, 'review');
    assert.equal(total(f.report([id(0)])[0], 'assigned'), 1);
    assert.deepEqual(f.report([id(4)]), []);
    assert.throws(() => f.enroll({...input(4), growth: ab, at}), conflict);
    assert.doesNotMatch(JSON.stringify(summary), /73800|83900|clusterId|accountId|desk/u);
    f.db.exec('PRAGMA query_only=ON');
    assert.deepEqual(f.report(), [summary]);
  });

  test(company + ' 首次上调试验排除已上调及上调待核的场次，报告不提前读取后续分配', t => {
    const f = center(t, 3);
    f.intercept(0, 'managed', true);
    f.intercept(1, 'managed', false);
    const at = f.now() + 5000;
    for (const n of [0, 1]) assert.throws(() => f.enroll({...input(n), at}), conflict);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_growth_assignment').get().n, 0);
    f.enroll({...input(2), at});
    assert.deepEqual(f.report(), []);
    f.observe(at, [room(2, at, 0, 0, null)]);
    const [summary] = f.report();
    assert.equal(summary.control.assigned + summary.treatment.assigned, 1);
  });

  test(company + ' 同版本分组检验通过后再明确选择上调对照，仅实验组可继续核验首次上调', t => {
    const f = center(t, 100);
    const groups = {assisted: [], control: []};
    const closed = [], at = startedAt + 40 * minute;
    for (let n = 0; n < 96; n++) {
      const {group, allowIncrease} = f.enroll(input(n));
      assert.equal(allowIncrease, false);
      const orderCount = 10 + ([1, -1][groups[group].length] ?? 0);
      closed.push(room(n, at, orderCount, orderCount * 500, 15));
      groups[group].push(id(n));
      if (Object.values(groups).every(ids => ids.length >= 10)) break;
    }
    assert.ok(Object.values(groups).every(ids => ids.length >= 10));
    f.observe(at, closed);
    const [aa] = f.report();
    assert.equal(aa.comparison.recommendation, 'aa_pass', JSON.stringify(aa));
    const next = {...input(97), at: at + minute, startedAt: at, growth: ab};
    assert.throws(() => f.enroll({...next, growth: {...ab, policyVersion: 'f'.repeat(64)}}), conflict);
    assert.throws(() => f.enroll({...next, accountIds: [groups.assisted[0], groups.control[0]]}), conflict);
    assert.throws(() => f.enroll({...next, accountIds: groups.assisted}), conflict);
    const first = {...next, accountIds: [groups.assisted[0]]};
    assert.deepEqual(f.enroll(first), {phase: 'ab', group: 'assisted', allowIncrease: true});
    assert.deepEqual(f.enroll({...first, growth: undefined}), {phase: 'ab', group: 'assisted', allowIncrease: false});
    assert.deepEqual(f.enroll({...next, roomId: input(98).roomId, accountIds: [groups.control[0]]}),
      {phase: 'ab', group: 'control', allowIncrease: false});
    assert.throws(() => f.enroll({...next, growth, roomId: input(99).roomId}), conflict);
    f.observe(next.at, closed);
    assert.deepEqual(f.report().map(row => [row.phase, row.comparison.recommendation]), [['aa', 'aa_pass'], ['ab', 'hold']]);
  });

  if (company === 'orgbravo') test('企业乙同一归档撤回、损坏或补齐消耗覆盖，初始分母保留且成本随证据恢复', t => {
    const f = center(t, 1), event = f.enroll(input(0));
    const at = startedAt + 40 * minute, measured = room(0, at, 10, 60000, 15);
    const arm = () => f.report()[0][event.group === 'control' ? 'control' : 'treatment'];
    const valid = () => assert.partialDeepStrictEqual(arm(), {assigned: 1, mature: 1, lost: 0, riskRooms: 1,
      costFen: 6000, overTargetRooms: 1, insufficientRooms: 0});
    const missing = () => assert.partialDeepStrictEqual(arm(), {assigned: 1, mature: 0, lost: 1, riskRooms: 0,
      costFen: null, goalMet: 0, overTargetRate: null, insufficientRooms: 1});
    f.observe(at, [measured]);
    valid();
    const seal = f.db.prepare('SELECT seal FROM td_session_archive').get().seal;
    for (const spendCoverage of ['incomplete', 'unknown']) {
      f.observe(at, [{...measured, spendCoverage}]);
      assert.equal(f.db.prepare('SELECT seal FROM td_session_archive').get().seal, seal);
      missing();
    }
    f.observe(at, [measured]);
    valid();
    const {orderScope, spendScope, spendCoverage, ...legacy} = measured;
    f.observe(at, [legacy]);
    missing();
    f.observe(at, [measured]);
    valid();
    f.db.exec("UPDATE td_session_measurement SET digest='invalid'");
    missing();
    f.observe(at + minute, [room(0, at + minute, 10, 60000, 15)]);
    valid();
  });

  test(company + ' 同场人工操作已发送且未结案时，整场成本与风险均暂不参与分组检验', t => {
    const f = center(t, 1), {group} = f.enroll(input(0));
    f.intercept(0, 'manual', false);
    const at = startedAt + 40 * minute;
    f.observe(at, [room(0, at, 20, 5000, 15)]);
    const [report] = f.report(), arm = group === 'control' ? report.control : report.treatment;
    assert.partialDeepStrictEqual(arm, {assigned: 1, manualRooms: 1, executed: 0, notExecuted: 1, unresolvedRooms: 1,
      mature: 0, insufficientRooms: 1, costFen: null, goalMet: 0, riskRooms: 0});
    assert.equal(report.comparison.status, 'incomplete');
    assert.equal(report.comparison.orders.estimate, null);
  });

  if (company === 'orgalpha') test('企业甲补齐仅限成熟前的单调读数，回退和成熟后的订正均保留原始分组', t => {
    const f = center(t, 2);
    for (const n of [0, 1]) f.enroll(input(n));
    const at = startedAt + 40 * minute, later = at + 20 * minute;
    const total = (row, k) => row.control[k] + row.treatment[k];
    f.observe(at, [room(0, at, 6, 3000, 30), room(1, at, 6, 3000, 15)]);
    const [first] = f.report();
    assert.deepEqual(['assigned', 'pending', 'mature'].map(k => total(first, k)), [2, 1, 1]);
    f.observe(later, [room(0, later, 5, 2500, 30), room(1, later, 7, 3500, 15)]);
    const [revised] = f.report();
    assert.deepEqual(['assigned', 'pending', 'mature', 'lost', 'riskRooms'].map(k => total(revised, k)), [2, 0, 0, 2, 0]);
    assert.equal(revised.comparison.orders.estimate, null);
    assert.equal(revised.comparison.status, 'incomplete');
  });

  test(company + ' 已回读相同目标值但归因未知时，保留干扰、暴露冲突和初始分母', t => {
    const f = center(t, 1), {group} = f.enroll(input(0));
    f.intercept(0, 'managed', 'observed');
    const at = startedAt + 40 * minute;
    f.observe(at, [room(0, at, 10, 5000, 15)]);
    const [report] = f.report(), arm = group === 'control' ? report.control : report.treatment;
    assert.partialDeepStrictEqual(arm, {assigned: 1, adoptedRooms: 1, executed: 0, notExecuted: 0, unknownExecution: 1,
      exposureConflicts: 1, unresolvedRooms: 1, costFen: null, riskRooms: 0, goalMet: 0});
    assert.equal(report.comparison.status, 'conflict');
    assert.equal(report.comparison.orders.estimate, null);
    assert.equal(report.comparison.recommendation, 'review');
  });

  test(company + ' 截止前下播迟到更正，零消耗与失访批次保留，同策略新一周独立检验', t => {
    const f = center(t, 112);
    for (const n of [0, 1, 2]) f.enroll(input(n));
    const at = startedAt + 40 * minute;
    f.observe(at, [room(0, at, 0, 0, 15), room(1, at, 2, 1000, 30)]);
    const total = (result, field) => result.control[field] + result.treatment[field];
    const [first] = f.report();
    assert.equal(first.batchId, '2026-11-30');
    assert.equal(first.cutoffAt, Date.parse('2026-12-08T00:00:00+08:00'));
    assert.deepEqual(['assigned', 'zeroSpendRooms', 'pending', 'lost'].map(k => total(first, k)), [3, 1, 1, 1]);
    const received = startedAt + 60 * minute;
    f.observe(received, [room(0, at, 0, 0, 15), room(1, received, 6, 3000, 30)]);
    const [revised] = f.report();
    assert.equal(total(revised, 'pending'), 0);
    assert.equal(total(revised, 'orders'), 6);
    assert.equal(revised.comparison.status, 'incomplete');
    const next = startedAt + 7 * 86_400_000, measured = next + 40 * minute;
    assert.throws(() => f.enroll({...input(111), growth: ab, at: next + minute, startedAt: next}), conflict);
    const sizes = {assisted: 0, control: 0}, rooms = [];
    for (let n = 3; n < 110; n++) {
      const {group} = f.enroll({...input(n), startedAt: next, at: next + minute});
      const orders = 10 + ([1, -1][sizes[group]++] ?? 0);
      rooms.push(room(n, measured, orders, orders * 500, 15, next));
      if (Math.min(sizes.assisted, sizes.control) >= 10) break;
    }
    f.observe(measured, rooms);
    const [old, latest] = f.report();
    assert.equal(old.closed, true);
    assert.equal(old.batchId, first.batchId);
    assert.deepEqual(['assigned', 'zeroSpendRooms', 'pending', 'lost', 'orders'].map(k => total(old, k)), [3, 1, 0, 1, 6]);
    assert.notEqual(old.comparison.recommendation, 'aa_pass');
    assert.equal(latest.batchId, '2026-12-07');
    assert.equal(latest.closed, false);
    assert.equal(latest.comparison.recommendation, 'aa_pass', JSON.stringify(latest));
    assert.equal(f.enroll({...input(111), growth: ab, at: measured, startedAt: next}).phase, 'ab');
  });

  test(company + ' 仅定时记录不算初判，按周和权限版本保留分母，撤权时重算可见范围', async t => {
    using db = new DatabaseSync(':memory:');
    const view = state(startedAt + minute, 2), scope = '5'.repeat(64);
    view.health.knowledge = {local: true, read: true, admin: true, revision: '1'.repeat(64)};
    const local = createLearning({db, scope, now: () => view.asOf, demo: false});
    const store = createLearningStore({db, scope});
    const request = body => local.request(body, {view, signal: t.signal});
    const read = (index, elapsed) => {
      const start = startedAt + index * 86_400_000;
      view.asOf = view.health.directoryAt = start + elapsed * minute;
      const live = room(0, view.asOf, 7, 2800, elapsed === 30 ? 15 : null, start);
      view.rooms = [{...live, roomId: input(index).roomId, learningKey: scope}];
      local.observe(view);
    };
    read(0, 5);
    const {settings: [{roomId, roomToken, updatedAt}]} = await request({action: 'overview'});
    await request({action: 'settings', roomId, roomToken, updatedAt, history: true, trial: true});
    for (const n of [1, 2, 8]) {
      if (n === 2) view.health.knowledge.revision = '2'.repeat(64);
      read(n, 5);
      if (company === 'orgbravo') assert.ok(local.inheritGoal(view.rooms[0], goal));
      const trial = store.get('trial', input(n).roomId);
      assert.match(trial.scopeVersion, /^[a-f0-9]{64}$/u);
      assert.ok(trial.goalSource && trial.policyVersion);
      if (n === 1) {
        const {binding, roomId, assignedAt: at} = trial;
        store.transaction(() => store.append('decision', 'periodic', {id: 'periodic', roomId, binding, accountId: null,
          kind: 'analysis', action: 'observe', phase: 'observed', at, periodic: true, offered: [], adopted: []}, at));
      }
      read(n, 30);
    }
    const {experimentStats: rows} = await request({action: 'replay'});
    assert.equal(rows.length, 3);
    const initial = store.get('trial', input(1).roomId);
    const old = rows.find(row => row.scopeVersion === initial.scopeVersion);
    assert.ok(old.closed);
    assert.deepEqual(rows.map(row => row.batchId).sort(), ['2026-11-30', '2026-11-30', '2026-12-07']);
    assert.equal(new Set(rows.map(row => row.scopeVersion)).size, 2);
    const total = (row, key) => row.control[key] + row.treatment[key];
    assert.equal(total(old, 'periodicOnlyRooms'), 1);
    for (const report of rows) {
      assert.deepEqual(['assigned', 'noInitialRooms', 'notExecuted', 'unknownExecution', 'exposedRooms']
        .map(key => total(report, key)), [1, 1, 1, 0, 0]);
      assert.notEqual(report.comparison.status, 'estimated');
    }
    const original = structuredClone(view);
    view.rooms = [];
    view.accounts = [view.accounts[1]];
    view.controlAccountIds = [id(1)];
    view.health.directory = {rooms: 1, accounts: 1, awemes: 1};
    view.health.knowledge.revision = '3'.repeat(64);
    local.observe(view);
    assert.deepEqual((await request({action: 'replay'})).experimentStats, []);
    assert.equal(store.list('trial').length, 3);
    Object.assign(view, original);
    local.observe(view);
    assert.deepEqual((await request({action: 'replay'})).experimentStats, rows);
  });

  test(company + ' 经验辅助在不同设备按同一场次分组，关闭设置不会删掉历史分母', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const signal = new AbortController().signal;
    const arms = [];
    for (const char of ['3', '8']) {
      const scope = char.repeat(64);
      const view = state(startedAt + minute, 1);
      view.health.knowledge = {local: true, read: true, admin: true, revision: '1'.repeat(64)};
      const local = createLearning({db, scope, now: () => view.asOf, demo: false});
      const store = createLearningStore({db, scope});
      const request = body => local.request(body, {view, signal});
      const read = (index, elapsed) => {
        const start = startedAt + index * 86400000;
        view.asOf = view.health.directoryAt = start + elapsed * minute;
        const snapshot = room(0, view.asOf, 0, 400, elapsed === 30 ? 15 : null, start);
        view.rooms = [{...snapshot, roomId: input(index).roomId, learningKey: char.repeat(64)}];
        local.observe(view);
      };
      read(0, 5);
      const [setting] = (await request({action: 'overview'})).settings;
      const settings = (row, enabled) => request({action: 'settings', roomId: row.roomId, roomToken: row.roomToken,
        updatedAt: row.updatedAt, history: enabled, trial: enabled});
      await settings(setting, true);
      read(1, 5);
      const initial = store.get('trial', input(1).roomId);
      assert.ok(initial);
      arms.push(initial.group);
      if (company === 'orgbravo') assert.ok(local.inheritGoal(view.rooms[0], goal));
      assert.equal(store.get('trial', input(1).roomId).assignedAt, initial.assignedAt);
      read(1, 30);
      read(2, 5);
      const report = await request({action: 'replay'});
      const {experimentStats: [stats]} = await settings(report.settings[0], false);
      assert.equal(stats.experiment, 'experience');
      assert.equal(stats.control.assigned + stats.treatment.assigned, 2);
      assert.equal(stats.control.pending + stats.treatment.pending, 1);
      const arm = initial.group === 'control' ? stats.control : stats.treatment;
      assert.equal(arm.mature, 1);
      assert.equal(arm.zeroOrderRooms, 1);
      assert.equal(arm.overTargetRooms, 1);
      assert.equal(arm.costFen, null);
      if (company === 'orgalpha') {
        view.asOf = view.health.directoryAt = view.asOf + minute;
        const changed = room(0, view.asOf, 0, 400, null, view.rooms[0].startedAt);
        changed.orderAnalysis = resolveOrderAnalysis(changed, {mode: 'auto', adScope: 'room', ordersEnabled: false,
          targetCostFen: 1200, targetCount: goal.targetOrders}, view.asOf);
        view.rooms = [{...changed, roomId: input(2).roomId, learningKey: char.repeat(64)}];
        const {experimentStats: [after]} = await request({action: 'replay'});
        assert.equal(after.control.assigned + after.treatment.assigned, 2);
        assert.equal(after.control.lost + after.treatment.lost, 1);
      }
    }
    assert.equal(arms[0], arms[1]);
  });
}
