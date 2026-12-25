import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const at = Date.parse('2026-12-18T11:00:00+08:00');
const roomId = '98851', accountIds = ['98201', '98202'], [accountId, another] = accountIds;
const awemeId = 'local_351', projectId = '98001', device = 'operator';
const grant = {roomId, accountIds, targetCostFen: 1000, targetOrders: 10, model: 'local'};
const legacy = {collectionPaused: false, collectionAccountIds: accountIds, controlAccountIds: accountIds,
  maxBudgetFen: 2 ** 46 * 100 - 1, maxBidFen: 1500, actions: ['enable', 'disable', 'budgetFen', 'bidFen', 'rate']};
const rule = {maxValueFen: 1600, maxIncreaseBps: 2500, maxIncreaseFen: 350,
  maxAccountIncreaseFen: 400, maxRoomIncreaseFen: 500};
const budget = {...rule, maxValueFen: 70_000, maxIncreaseFen: 15000, maxAccountIncreaseFen: 22000, maxRoomIncreaseFen: 24000};
const managedLimits = {bidFen: rule, budgetFen: budget};
const bid = bidFen => ({roomId, accountId, edition: 'standard', id: projectId, bidFen});
const adjust = rate => ({roomId, accountId, edition: 'task', id: '98004', rate});
const reply = (action, index, data) => ({text: JSON.stringify({action, index, ...data})});
const claim = (leaseId, bidFen) => ({action: 'claimManaged', leaseId, roomId, accountId, durationMinutes: 2, maxActions: 1,
  targets: [{edition: 'standard', id: projectId, bidLimit: {from: 1200, to: bidFen}}]});
const prepare = (requestId, leaseId, target) => ({action: 'prepare', requestId, leaseId, target, source: 'managed'});

function sample(tenant, detailRows) {
  const spendByAccount = accountIds.map(accountId => ({accountId, fen: 900, at}));
  const room = {roomId, accountIds, anchorId: '98852', awemeId, status: 'LIVING', startedAt: at - 600_000,
    observedAt: at, endedAt: null, partial: false, spendByAccount};
  const ordersEnabled = tenant === 'orgbravo';
  if (ordersEnabled) {
    Object.assign(room, {spendCoverage: 'confirmed', orderScope: 'anchorRoom', spendScope: 'selectedAccounts',
      sessionSpendFen: 1800, orderCount: 2, ordersAt: at,
      costBasis: {firstAt: at, through: at, spendFen: 1800, unmatchedSpendFen: 0, orderCount: 2}});
  } else {
    room.adEligible = true;
    room.adSamples = spendByAccount.map(row => ({...row, paid: 1}));
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
    room.adAttribution = room.orderAnalysis.adAttribution;
    delete room.adSamples;
  }
  const accounts = accountIds.map(accountId => {
    const ad = {awemeId, enabled: true, spendFen: 900, paid: 1, clicks: 20, shows: 300, budgetFen: 50_000,
      budgetMode: 'BUDGET_MODE_DAY', bidFen: 1200, bidField: 'cpa_bid'};
    const detail = detailRows({partial: false, standard: [{...ad, projectId, id: projectId}],
      marketing: [{...ad, id: '98002', projectId: '98003', pricing: 'PRICING_OCPM', parentEnabled: true}],
      tasks: [{...ad, id: '98004', projectId, status: 'ADJUSTING', reasons: ['ENABLE'], budgetMode: 'BUDGET_MODE_SET',
        budgetFen: 10000, settingType: 'RATIO', rate: 20, cpaRateOnly: true, cpaBidRate: 20, deepBidRate: null,
        bidField: null, bidFen: 1440}], materials: []}, accountId, at);
    return {accountId, awemes: [{awemeId}], costFen: 900, costAt: at, stale: false, detail, detailAt: at,
      detailPartial: false, detailOmitted: false};
  });
  return {company: tenant, version: '2.0', asOf: at, controlAccountIds: accountIds, rooms: [room], accounts,
    health: {directoryReady: true, directoryAt: at, ordersEnabled, safetyEnabled: true}};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = mod => import('../' + tenant + '/src/' + tenant + '/' + mod + '.mjs');
  const {createOperations} = await load('operations');
  const {prepareProject, publishProject} = await load('project-admin');
  const {loadProject, policyBody} = await load('project-policy');
  const {applyProject} = await load('project-runtime');
  const {openPrivateDb} = await load('../runtime/private-db');
  const {managedAmounts, ManagedLimitError} = await load('managed-amounts');
  const {managedCeiling, managedAllowed} = await load('managed-limits');
  const {operationsStore, approvedReceipt} = await load('operations-receipts');
  const {operationPlan, roomAdjustments, managedPolicyFor, managedContext, managedObject, managedReadings, decisionEvidence} = await load('operations-evidence');
  const {roomPlan} = await load('room-plan');
  const {roomJudgment} = await load('room-managed');
  const {inspectManaged} = await load('managed-policy');
  const {detailRows} = await load('center-reports');
  const {directoryAuthority} = await load('project-reads');
  const createCore = (await load('ocean-core'))[tenant === 'orgbravo' ? 'createOrgbravoCore' : 'createOrgalphaCore'];
  const {transaction} = await load('../runtime/transaction');

  function setup(t) {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'amount-'));
    const db = new DatabaseSync(join(dir, 'center.sqlite'));
    const store = operationsStore(db);
    t.after(() => { db.close(); rmSync(dir, {recursive: true, force: true}); });
    const view = sample(tenant, detailRows);
    function project(input) {
      const policy = policyBody({tenant, ...legacy, ...input});
      const amounts = managedAmounts(db, policy, null);
      view.health.managedPolicy = JSON.parse(JSON.stringify(amounts.project(view, device)));
      return amounts;
    }
    const plan = () => roomPlan(view, grant, at, []);
    return {dir, db, store, view, project, plan};
  }

  function publish(dir, base, devices) {
    const legacyDir = join(dir, 'legacy');
    mkdirSync(legacyDir, {mode: 0o700});
    const file = (path, data) => writeFileSync(path, JSON.stringify(data), {mode: 0o600});
    const config = {directory: dir, devices, collectionAccountIds: base.collectionAccountIds, port: 4328};
    file(join(dir, 'config.json'), config);
    const {collectionPaused, collectionAccountIds, ...controls} = base;
    if (tenant === 'orgbravo') file(join(legacyDir, 'policy.json'), {collectionAccountIds, ...controls});
    else {
      file(join(dir, 'collection.json'), {collectionAccountIds});
      file(join(legacyDir, 'collection.json'), {collectionAccountIds});
      file(join(legacyDir, 'control.json'), controls);
    }
    function release(previous, change) {
      const candidate = previous && {previousPolicyVersion: previous.policyVersion, config,
        policy: {tenant, ...base, ...change}};
      const stage = prepareProject({configDir: dir, legacyDir, candidate, actor: 'test', at: Date.now()});
      assert.deepEqual(stage.preview.managedLimits, change?.managedLimits ?? null);
      assert.deepEqual(stage.preview.accountLimits ?? null, change?.accountLimits ?? null);
      publishProject(stage, stage.preview.previewDigest, lstatSync(dir));
      return loadProject(stage.path).projectPolicy;
    }
    const old = release();
    const first = openPrivateDb(dir, tenant + '-v2.sqlite');
    try { applyProject(first, old, [], Date.now()); }
    finally { first.close(); }
    const policy = release(old, {managedLimits});
    assert.equal(old.current(), false);
    assert.ok(policy.current() && Object.isFrozen(policy.managedLimits.bidFen));
    return {policy, release};
  }

  test(tenant + ' 项目策略仅接受完整正整数规则，基点向下取整，单次与对象限额分别生效', t => {
    const {dir} = setup(t);
    const {policy, release} = publish(dir, legacy, []);
    for (const invalid of [null, {}, [], {rate: rule}, {bidFen: null}, {bidFen: {...rule, extra: 1}},
      {bidFen: {...rule, maxIncreaseBps: 10001}}, {budgetFen: {...budget, maxIncreaseFen: 1.5}},
      {bidFen: {...rule, maxRoomIncreaseFen: '100'}}, {bidFen: {...rule, maxValueFen: 0}},
      {bidFen: {...rule, maxAccountIncreaseFen: Number.MAX_SAFE_INTEGER}}]) {
      assert.throws(() => policyBody({tenant, ...legacy, managedLimits: invalid}));
    }
    const lower = release(policy, {managedLimits: {bidFen: {...rule, maxValueFen: 1388}}});
    assert.equal(policy.current(), false);
    assert.notEqual(lower.policyVersion, policy.policyVersion);
    assert.equal(managedCeiling(lower, 'bidFen', 1200), 1388);
    assert.equal(managedCeiling(policy, 'bidFen', 1003), 1253);
    assert.equal(managedCeiling({...policy, maxBidFen: 10000, managedLimits: {bidFen: {...rule, maxValueFen: 8000}}},
      'bidFen', 4000), 4350);
    assert.equal(managedCeiling(policy, 'budgetFen', 50000), 62500);
    assert.ok(managedAllowed(policy, {budgetFen: 80000}, {budgetFen: 90000}));
    assert.ok(!managedAllowed(policy, {budgetFen: 90001}, {budgetFen: 90000}));
    assert.ok(managedAllowed(lower, {bidFen: 1430}, {bidFen: 1450}));
    assert.ok(!managedAllowed(lower, {bidFen: 1451}, {bidFen: 1450}));
    assert.ok(!managedAllowed(lower, {bidFen: 1550}, {bidFen: 1700}));
    assert.equal(managedCeiling(policy, 'budgetFen', 50000, {budgetFen: 1}), 50001);
    const accountLimits = {[accountId]: {bidFen: {...rule, maxValueFen: 1300}}};
    const scoped = release(lower, {managedLimits: lower.managedLimits, accountLimits});
    assert.notEqual(scoped.policyVersion, lower.policyVersion);
    assert.deepEqual(scoped.accountLimits, accountLimits);
    assert.equal(lower.current(), false);
  });

  test(tenant + ' 项目十五元边界在模型与单笔授权同时生效，调幅按换算后的出价逐分核对', t => {
    const {view, project, plan} = setup(t);
    project({managedLimits});
    const p = plan();
    const [ad, unit, task] = JSON.parse(p.input).广告户[0].当日广告;
    assert.deepEqual(ad.可调出价分, [[1, 1199]]);
    assert.deepEqual(ad.可调预算分, [[901, 49999]]);
    assert.deepEqual(unit.可调预算分, [[30000, 40000]]);
    assert.deepEqual(task.可选增幅百分比, [15, 16, 17, 18, 19]);
    assert.match(roomJudgment(p, reply('bid', 1, {bidFen: 1500})).skipped, /未提交/u);
    const scope = managedPolicyFor(view, view.rooms[0], accountId);
    const {standard, marketing, tasks} = view.accounts[0].detail;
    const authorized = roomAdjustments(standard[0], null, 'standard', true, scope);
    assert.deepEqual(authorized.bidFen, [[1, 1199], [1201, 1500]]);
    assert.deepEqual(authorized.budgetFen, [[901, 49999], [50001, 62500]]);
    assert.deepEqual(roomAdjustments(marketing[0], null, 'marketing', true, scope).budgetFen, [[30000, 40000], [60000, 62500]]);
    assert.deepEqual(roomAdjustments(tasks[0], standard[0], 'task', true, scope).rate,
      [15, 16, 17, 18, 19, 21, 22, 23, 24, 25]);
    assert.throws(() => operationPlan(view, bid(1500), 'managed', at), /关联的溢价任务/u);
    const [linked] = tasks;
    tasks.length = 0;
    assert.deepEqual(operationPlan(view, bid(1500), 'managed', at).target, bid(1500));
    tasks.push(linked);
    assert.match(roomJudgment(p, reply('bid', 1, {bidFen: 1501})).skipped, /未提交/u);
    assert.match(roomJudgment(p, reply('budget', 1, {budgetFen: 5_000_000})).skipped, /未提交/u);
    assert.match(roomJudgment(p, reply('adjust', 3, {rate: 25})).skipped, /未提交/u);
    assert.deepEqual(operationPlan(view, adjust(25), 'managed', at).target, adjust(25));
    const exact = {...grant, accountId, targets: claim('10', 1501).targets};
    tasks.length = 0;
    assert.throws(() => inspectManaged(view, exact, at), /项目/u);
    tasks.push(linked);
    project({managedLimits, maxBidFen: 1499});
    assert.match(roomJudgment(plan(), reply('adjust', 3, {rate: 25})).skipped, /未提交/u);
    assert.throws(() => operationPlan(view, adjust(25), 'managed', at), /项目/u);
    assert.throws(() => operationPlan(view, adjust(25), 'manual', at), /项目/u);
    assert.equal(operationPlan(view, adjust(24), 'manual', at).layers[0], 'task');
    assert.equal(operationPlan(view, adjust(24), 'managed', at).target.rate, 24);
    const [account] = view.accounts;
    const row = account.detail.tasks[0], parent = account.detail.standard[0];
    const policy = managedPolicyFor(view, view.rooms[0], accountId);
    const priced = {...parent, bidFen: 1205};
    assert.deepEqual(roomAdjustments({...row, bidFen: 1446}, priced, 'task', true, policy).rate, []);
  });

  test(tenant + ' 旧项目无有效限额时只保留合法下调与授权开关，非项目协议不能自动上调', t => {
    const {view, project, plan} = setup(t);
    assert.match(roomJudgment(plan(), reply('bid', 1, {bidFen: 50000})).skipped, /未提交/u);
    project({});
    const p = plan();
    assert.match(roomJudgment(p, reply('bid', 1, {bidFen: 1201})).skipped, /未提交/u);
    assert.match(roomJudgment(p, reply('adjust', 3, {rate: 21})).skipped, /未提交/u);
    assert.match(roomJudgment(p, reply('budget', 1, {budgetFen: 50001})).skipped, /未提交/u);
    assert.equal(p.decide(reply('budget', 1, {budgetFen: 901})).target.budgetFen, 901);
    assert.equal(p.decide(reply('adjust', 3, {rate: 19})).target.rate, 19);
    assert.equal(p.decide(reply('bid', 1, {bidFen: 1199})).target.bidFen, 1199);
    assert.equal(p.decide(reply('pause', 1, {})).target.enabled, false);
    project({actions: ['bidFen'], maxBudgetFen: 0, managedLimits: {bidFen: rule}});
    const scoped = JSON.parse(plan().input).广告户[0].当日广告;
    assert.deepEqual(scoped.map(ad => ad.允许操作), [['bid'], ['bid'], []]);
    assert.throws(() => operationPlan(view, adjust(19), 'managed', at));
    assert.throws(() => operationPlan(view, bid(1500), 'manual', at), /关联的溢价任务/u);
    const tasks = view.accounts[0].detail.tasks;
    view.accounts[0].detail.tasks = [];
    assert.equal(operationPlan(view, bid(1500), 'manual', at).target.bidFen, 1500);
    view.accounts[0].detail.tasks = tasks;
    project({actions: ['rate'], maxBudgetFen: 0, maxBidFen: 0});
    assert.equal(plan().decide(reply('adjust', 3, {rate: 19})).target.rate, 19);
    assert.match(roomJudgment(plan(), reply('adjust', 3, {rate: 21})).skipped, /未提交/u);
    view.health.managedPolicy = null;
    assert.deepEqual(JSON.parse(plan().input).广告户[0].当日广告[0].允许操作, []);
  });

  test(tenant + ' 两万行压缩保留每项金额上限，尾行同受项目额度限制', t => {
    const {view, project, plan} = setup(t);
    project({managedLimits});
    const detail = view.accounts[0].detail;
    detail.standard = Array.from({length: 20000}, (_, i) => {
      const id = String(70000 + i);
      return {...detail.standard[0], id, projectId: id, spendFen: i};
    });
    detail.tasks = [];
    const p = plan();
    const data = JSON.parse(p.input);
    assert.ok(p.input.length <= 256 * 1024);
    const {共同项, 列} = data.广告户[0].分表说明[0];
    assert.equal(共同项.可调预算上限分, 49999);
    assert.equal(共同项.可调出价上限分, 1199);
    const tail = detail.standard.at(-1);
    const full = roomAdjustments(tail, null, 'standard', true, managedPolicyFor(view, view.rooms[0], accountId));
    assert.equal(full.budgetFen.at(-1)[1], 62500);
    assert.equal(full.bidFen.at(-1)[1], 1500);
    assert.deepEqual(列, ['序号', '当日消耗分']);
    assert.throws(() => p.decide(reply('bid', 20000, {bidFen: 1199})), /写前核验读取容量不足/u);
    assert.match(roomJudgment(p, reply('bid', 20000, {bidFen: 1500})).skipped, /未提交/u);
    const price = {...bid(1500), id: '89999'};
    assert.throws(() => operationPlan(view, price, 'managed', at), /写前核验读取容量不足/u);
    assert.match(roomJudgment(p, reply('bid', 20000, {bidFen: 1501})).skipped, /未提交/u);
    assert.match(roomJudgment(p, reply('budget', 20000, {budgetFen: 62501})).skipped, /未提交/u);
    assert.throws(() => p.decide(reply('budget', 20000, {budgetFen: 20000})), /写前核验读取容量不足/u);
    detail.standard = detail.standard.slice(-800);
    const executable = plan();
    assert.equal(executable.decide(reply('bid', 800, {bidFen: 1199})).target.id, '89999');
    assert.equal(executable.decide(reply('budget', 800, {budgetFen: 20000})).target.budgetFen, 20000);
    assert.equal(operationPlan(view, price, 'managed', at).target.id, '89999');
    assert.throws(() => operationPlan(view, {...price, bidFen: 1501}, 'managed', at), /项目/u);
  });

  function reserve(store, requestId, target, before, time, source) {
    const identity = {...target, company: tenant, awemeId, projectId};
    store.reserve(requestId, 'other', store.owner, {source, target, identity, before, leaseId: requestId,
      layers: ['project']}, time, time + 90000);
  }

  function mark(store, requestId, time, state) {
    assert.ok(store.claim(requestId, store.owner, time));
    assert.ok(store.send(requestId, store.owner, 0, time, time + 9000));
    if (state !== 'pending') assert.ok(store.settle(requestId, 1, state, null));
  }

  test(tenant + ' 实际 SQLite 预备与发送回执累计，跨户跨场重开、下调和人工均不重置已用额度', t => {
    const {db, store, project, view, dir} = setup(t);
    const guard = project({managedLimits});
    const before = {bidFen: 1200};
    const first = bid(1500), next = {...bid(1401), accountId: another};
    const check = (target, except) => guard.check(target, before, at, except);
    assert.throws(() => transaction(db, () => {
      check(first);
      reserve(store, '101', first, before, at, 'managed');
      check(next);
    }), ManagedLimitError);
    assert.equal(store.get('101'), undefined);
    transaction(db, () => {
      check(first);
      reserve(store, '101', first, before, at, 'managed');
    });
    assert.throws(() => check(next), ManagedLimitError);
    check(first, '101');
    check({...next, bidFen: 1400});
    assert.ok(store.revoke(at, 'other', '101'));
    check(next);
    reserve(store, '102', first, before, at, 'managed');
    mark(store, '102', at, 'pending');
    store.revoke(at, 'other', '102');
    assert.throws(() => check(next), ManagedLimitError);
    assert.ok(store.settle('102', 1, 'verified', null));
    reserve(store, '103', bid(900), before, at, 'managed');
    mark(store, '103', at, 'verified');
    assert.throws(() => check(bid(1499)), ManagedLimitError);
    check(bid(1210));
    reserve(store, '104', bid(1210), before, at, 'manual');
    mark(store, '104', at, 'verified');
    reserve(store, '105', adjust(25), {parentBidFen: 1200, bidFen: 1440, rate: 20}, at, 'managed');
    mark(store, '105', at, 'verified');
    assert.throws(() => check({...bid(1231), roomId: '999'}), ManagedLimitError);
    check({...bid(1230), roomId: '999'});
    assert.throws(() => check({...next, bidFen: 1331}), ManagedLimitError);
    check({...next, bidFen: 1330});
    const second = new DatabaseSync(join(dir, 'center.sqlite'));
    try {
      const again = managedAmounts(second, {tenant, ...legacy, managedLimits}, null);
      const {accounts} = again.project(view, device).rooms[roomId];
      assert.deepEqual(accounts[accountId], {bidFen: 30, budgetFen: 22000});
      assert.deepEqual(accounts[another], {bidFen: 130, budgetFen: 22000});
      assert.throws(() => again.check(bid(1231), before, at + 86_400_000), ManagedLimitError);
      again.check({...first, roomId: '1234'}, before, at + 86_400_000);
      const shrink = managedAmounts(second, {tenant, ...legacy, managedLimits: {bidFen: {...rule, maxRoomIncreaseFen: 300}}}, null);
      assert.throws(() => shrink.check(bid(1201), before, at), ManagedLimitError);
      shrink.check(bid(1199), before, at);
    } finally { second.close(); }
  });

  test(tenant + ' 跨午夜仍有效的未发预备占用户额度，过期后新场可以重新上调', t => {
    const {store, project} = setup(t);
    const guard = project({managedLimits});
    const before = {bidFen: 1200};
    const midnight = Date.parse('2026-12-19T00:00:00+08:00');
    reserve(store, '106', bid(1500), before, midnight - 1000, 'managed');
    const anotherRoom = {...bid(1301), roomId: '999'};
    assert.throws(() => guard.check(anotherRoom, before, midnight), ManagedLimitError);
    guard.check({...anotherRoom, bidFen: 1300}, before, midnight);
    guard.check(anotherRoom, before, midnight + 89_000);
  });

  function decided({view}, requestId, leaseId, target) {
    const room = view.rooms.find(row => row.roomId === target.roomId);
    const account = view.accounts.find(row => row.accountId === target.accountId);
    const object = managedObject(account.detail, {...target, awemeId: room.awemeId});
    const decision = decisionEvidence(managedContext(view, room), managedReadings(object), target, leaseId, at + 120000);
    return {...prepare(requestId, leaseId, target), decision};
  }

  function operations(env, policy) {
    const {db, view, dir} = env;
    const {actions, controlAccountIds, maxBudgetFen, maxBidFen} = policy;
    const stamp = {revision: tenant, expiresAt: Date.now() + 60_000};
    const auth = directoryAuthority({...stamp, data: accountIds.map(accountId => ({accountId, name: accountId}))},
      {...stamp, data: {ready: true, actions, controlAccountIds, maxBudgetFen, maxBidFen}}, policy, performance.now() + 60000);
    const {write, reconciliation} = createCore({projectPolicy: policy, socketPath: join(dir, 'unbound.sock')});
    db.exec('CREATE TABLE snapshots (device TEXT PRIMARY KEY, view TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO snapshots VALUES (?,?)').run(device, JSON.stringify(view));
    const load = db.prepare('SELECT view FROM snapshots WHERE device=?');
    const snapshot = id => JSON.parse(load.get(id).view);
    const ops = createOperations({db, projectPolicy: policy, snapshot, canWrite: auth.canWrite, deviceExpiresAt: null,
      now: () => at, controlIdsFor: id => snapshot(id).controlAccountIds, write, reconciliation,
      readDetail: key => snapshot(device).accounts.find(row => row.accountId === key).detail,
      refresh: snapshot});
    return {send: ops.dispatch.bind(null, device), close: ops.close, readState: snapshot.bind(null, device)};
  }

  test(tenant + ' 中心领单、预备和提交分别核对项目上限和余额，收紧后未发请求没有发送时间', async t => {
    const env = setup(t);
    const {dir, store, db} = env;
    const {policy} = publish(dir, legacy, []);
    env.view.accounts[0].detail.tasks = [];
    const {send, close} = operations(env, policy);
    try {
      const grantRequired = /整场放量授权/u;
      await assert.rejects(send(claim('10', 1501)), grantRequired);
      await assert.rejects(send({...claim('11', 1500), targets: [{edition: 'standard', id: projectId,
        budgetLimit: {from: 50000, to: 5000000}}]}), grantRequired);
      assert.equal(db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
      const guard = managedAmounts(db, policy, null);
      assert.throws(() => guard.check(bid(1501), {bidFen: 1200}, at), ManagedLimitError);
      await assert.rejects(send(claim('12', 1500)), grantRequired);
      await assert.rejects(send(prepare('123', '12', bid(1501))), {status: 422});
      assert.equal(store.get('123'), undefined);
      await assert.rejects(send(prepare('124', '12', bid(1500))), {status: 409});
      assert.equal(store.get('124'), undefined);
      const prep = {action: 'prepare', source: 'manual', requestId: '124', target: bid(1500)};
      assert.equal((await send(prep)).state, 'prepared');
      assert.equal((await send(prep)).state, 'prepared');
      assert.equal(JSON.parse(store.get('124').plan).managedRoomId, roomId);
      reserve(store, '125', {...bid(1401), accountId: another}, {bidFen: 1200}, at - 180000, 'managed');
      mark(store, '125', at - 180000, 'verified');
      const result = await send({action: 'commit', requestId: '124', confirmParentId: null});
      assert.equal(result.state, 'failed');
      assert.equal(result.sentAt, null);
      assert.equal(store.get('124').step, 0);
      assert.throws(() => guard.check(bid(1500), {bidFen: 1200}, at), ManagedLimitError);
      await assert.rejects(send({...prep, requestId: '1251'}), ManagedLimitError);
      await assert.rejects(send(claim('13', 1500)), grantRequired);
      await send(claim('14', 1199));
      assert.equal((await send(decided(env, '126', '14', bid(1199)))).state, 'prepared');
    } finally { await close(); }
  });

  test(tenant + ' 本机收到中心预备明确拒绝时不登记已发待核，不消耗执行次数', {timeout: 5000}, async t => {
    const {createDeskOperations} = await load('desk-ops');
    const {createDecisionLog} = await load('decisions');
    const env = setup(t);
    const {dir, store, db, project} = env;
    const {policy, release} = publish(dir, legacy, []);
    project({managedLimits});
    const {send, close, readState} = operations(env, policy);
    const now = () => at;
    const log = createDecisionLog({db, scope: 'a'.repeat(64), now});
    const evaluate = db.prepare(`SELECT json_object('action','adjust','index',json_extract(value,'$.序号')) AS text
      FROM json_each(?, '$.当日授权对象') WHERE json_extract(value,'$.允许单次调整金额')=1
        AND json_extract(value,'$.目标值分')<=1500 AND json_extract(value,'$.目标值分')<json_extract(value,'$.原值分')`);
    const evaluating = Promise.withResolvers(), resume = Promise.withResolvers();
    const desk = createDeskOperations({now, send, readState, lifetime: t.signal, recordDecision: log.record,
      async chat({input, signal, beforeSend}) {
        await beforeSend(signal);
        evaluating.resolve();
        await resume.promise;
        return {...evaluate.get(input)};
      }});
    try {
      const targets = claim('1', 1500).targets;
      const start = {action: 'start', roomId, accountId, targets, model: 'sqlite', maxActions: 1, durationMinutes: 2,
        targetCostFen: grant.targetCostFen, targetOrders: grant.targetOrders};
      await assert.rejects(desk.managed({...start, targets: claim('2', 1501).targets}, t.signal), /单户托管/u);
      await assert.rejects(desk.managed(start, t.signal), /单户托管/u);
      assert.equal(db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
      await desk.managed({...start, targets: claim('3', 1199).targets}, t.signal);
      await evaluating.promise;
      reserve(store, '299', {...bid(1401), accountId: another}, {bidFen: 1200}, at, 'managed');
      release(policy, {maxBidFen: 1100, managedLimits});
      resume.resolve();
      let row;
      do {
        await nextTurn(null, {signal: t.signal});
        [row] = (await desk.managed({action: 'status'}, t.signal)).sessions;
      } while (row.state === 'running');
      assert.match(row.message, /项目限额.*未提交/u);
      assert.doesNotMatch(row.message, /复核|待核/u);
      assert.equal(row.actions, 0);
      assert.equal(desk.stats().pending, 0);
      assert.deepEqual(log.read(readState(), roomId).records.map(item => item.phase), ['decided']);
      assert.equal(store.active(accountId), undefined);
    } finally {
      resume.resolve();
      await desk.close();
      await close();
    }
  });

  test(tenant + ' 本地项目中心按设备投影有效策略，真实客户端读到限额并收到明确的预备拒绝', async t => {
    const {demoAccounts, startDemoSources} = await import('../' + tenant + '/scripts/' + tenant + '-demo-data.mjs');
    const {startCenter} = await load('server');
    const {centerState, callCenter} = await load('client-center');
    const {dir} = setup(t);
    const token = randomUUID();
    const accounts = demoAccounts.map(row => row.accountId);
    const controls = accounts.slice(0, 2);
    const devices = [{id: device, tokenHash: createHash('sha256').update(token).digest('hex'),
      accountIds: accounts, controlAccountIds: controls, expiresAt: Date.now() + 120000}];
    const {policy} = publish(dir, {...legacy, controlAccountIds: controls, collectionAccountIds: accounts}, devices);
    const local = await startDemoSources({now: Date.now, openedAt: Date.now() - 600000, standalone: true});
    let app;
    try {
      const {roomId, awemeId, name} = demoAccounts[0].host;
      const gateway = createCore({projectPolicy: policy, socketPath: join(dir, 'offline.sock')});
      const auth = {revision: tenant, expiresAt: Date.now() + 60_000};
      const {actions, maxBudgetFen, maxBidFen, controlAccountIds} = policy;
      const status = {ready: true, actions, controlAccountIds, maxBudgetFen, maxBidFen};
      const {canWrite} = directoryAuthority({...auth, data: await local.ocean.directory()}, {...auth, data: status},
        policy, performance.now() + 60000);
      app = await startCenter({directory: dir, devices, collectionAccountIds: accounts, ocean: local.ocean,
        write: gateway.write, projectPolicy: policy, reconciliation: gateway.reconciliation, canWrite,
        ...(tenant === 'orgbravo' ? {orders: local.orders, orderNames: {[awemeId]: name}} : {adScope: 'account'})});
      await app.center.tick();
      const connection = {url: app.url, token};
      const state = await centerState(connection, t.signal);
      const projected = state.health.managedPolicy;
      assert.equal(projected.maxBidFen, 1500);
      assert.equal(projected.policyVersion, policy.policyVersion);
      assert.deepEqual(projected.managedLimits, {...managedLimits, bidFen: {...managedLimits.bidFen, maxValueFen: 1500}});
      assert.deepEqual(Object.keys(projected.rooms[roomId].accounts).sort(), controls.toSorted());
      const target = {roomId, accountId: controls[0], edition: 'standard', id: state.accounts
        .find(row => row.accountId === controls[0]).detail.standard[0].id, bidFen: 1501};
      await assert.rejects(callCenter(connection, '/api/control', prepare('292', '291', target), t.signal),
        {status: 422, message: /项目.*未提交/u});
      const history = await callCenter(connection, '/api/control', {action: 'history', accountId: controls[0]}, t.signal);
      assert.equal(history.rows.length, 0);
    } finally {
      await app?.close();
      await local.close();
    }
  });

  test(tenant + ' 手工调控受项目额度约束，重发原审批包含已核实的房间证据，策略切换使旧授权失效', async t => {
    const env = setup(t);
    const {dir, db, store} = env;
    const {policy, release} = publish(dir, legacy, []);
    env.view.accounts[0].detail.tasks = [];
    const {send, close} = operations(env, policy);
    try {
      const manual = {action: 'prepare', requestId: '130', source: 'manual',
        target: {roomId, accountId, edition: 'standard', id: projectId, budgetFen: 5000000}};
      await assert.rejects(send(manual), ManagedLimitError);
      assert.equal(store.get('130'), undefined);
      assert.equal((await send({...manual, target: {...manual.target, budgetFen: 62500}})).state, 'prepared');
      assert.equal((await send({action: 'cancel', requestId: '130'})).state, 'cancelled');
      await assert.rejects(send(claim('15', 1500)), /整场放量授权/u);
      const prepared = await send({...manual, requestId: '131', target: bid(1500)});
      assert.equal(prepared.state, 'prepared');
      const row = store.get('131');
      const amounts = managedAmounts(db, policy, null);
      assert.ok(store.claim('131', row.owner, at));
      assert.ok(store.send('131', row.owner, 0, at, at + 9000, () => amounts.check(bid(1500), {bidFen: 1200}, at, '131')));
      const receipt = approvedReceipt(store.get('131'), null);
      assert.equal(receipt.evidence.roomId, roomId);
      assert.deepEqual(receipt, approvedReceipt(store.get('131'), null));
      release(policy, {maxBidFen: 1300, managedLimits});
      assert.throws(() => amounts.check(bid(1199), {bidFen: 1200}, at), ManagedLimitError);
    } finally { await close(); }
  });
}
