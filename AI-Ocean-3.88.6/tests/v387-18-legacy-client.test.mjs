import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {historicalGateway} from './control-history.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createSpendCoverage} from '../orgbravo/src/orgbravo/center-coverage.mjs';

const day = '2026-12-23', start = Date.parse(day + 'T09:00:00+08:00'), minute = 60_000;
const accountId = '3871801', accountIds = [accountId], roomId = '3871802', projectId = '3871803', taskId = '3871804';
const awemeId = 'local_38718', names = {[awemeId]: '本地核对'}, device = 'desk_386';
const room = {roomId, accountIds, leaseId: '3871805'};
const goal = {targetCostFen: 1000, targetOrders: 100};
const caps = {maxIncreaseFen: 5000, maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 10_000};
const terms = {...caps, mode: 'continuous', allowBid: true, allowRate: false, allowEnable: false,
  maxRoomSpendFen: 90_000, maxAccountRiskFen: 80_000, expiresAt: start + 30 * minute, plannedEndAt: start + 40 * minute};
const invalid = {status: 400}, conflict = {status: 409};
const encoded = value => Buffer.from(JSON.stringify(value));

async function protocol(root, company) {
  const load = name => import(root + company + '/src/' + company + '/' + name);
  return {
    version: await load('version.mjs'), policy: await load('project-policy.mjs'),
    settings: await load('managed-settings.mjs'), workspace: await load('client-workspace.mjs'),
    requests: await load('managed-policy.mjs'), rooms: await load('room-managed.mjs'),
    strategy: await load('strategy-plan.mjs'), plans: await load('room-plan.mjs'),
    evidence: await load('operations-evidence.mjs'), receipts: await load('operations-receipts.mjs'),
    authorization: await load('growth-authorization.mjs'), server: await load('server-config.mjs'),
    approvals: await load('web/strategy.js'), editor: (await load('web/desk.js')).createGrowthAuthorization({}),
  };
}

for (const company of ['orgbravo', 'orgalpha']) {
  const legacy = await protocol('../../AI-Ocean-3.86/', company);
  const current = await protocol('../', company);
  const gateway = await historicalGateway(company);
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {roomGroups, visibleRooms, saveOrders, orderSamples, hasAwemes} = await load('center-rooms');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {operationCounts} = await load('project-runtime');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {managedAmounts} = await load('managed-amounts');
  const {createOperationObservations} = await load('operations-observation');
  const {receiptVersion} = await load('receipt-state');
  const ordersEnabled = company === 'orgbravo';
  const createCore = (await load('ocean-core'))[ordersEnabled ? 'createOrgbravoCore' : 'createOrgalphaCore'];
  const policy = legacy.policy.policyBody({tenant: company, collectionPaused: false,
    collectionAccountIds: accountIds, controlAccountIds: accountIds, actions: ['disable', 'budgetFen', 'bidFen', 'rate'],
    maxBudgetFen: 100_000, maxBidFen: 3000, managedLimits: {
      budgetFen: {...caps, maxValueFen: 100_000, maxIncreaseBps: 1000},
      bidFen: {...caps, maxValueFen: 3000, maxIncreaseBps: 500}}});
  const config = {collectionAccountIds: accountIds}, publication = {publishedAt: start - minute * 5};
  const policyVersion = legacy.policy.releaseVersion(policy, config, publication);
  const project = {...policy, policyVersion, current: () => current.policy.releaseVersion(policy, config, publication) === policyVersion};
  const receive = body => current.server.parseServerJson(encoded(body));
  const request = growth => ({action: 'start', roomId, accountIds, model: 'offline', ...goal, ...(growth && {growth})});

  async function session(t, field) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const limit = {deviceId: device, principal: device, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const rights = {...scopeOf(limit, initialPolicy(limit, false), new Map()), operatorId: device};
    const scopeFor = id => id === device && rights;
    let at = start;
    const now = () => at;
    const settingsConfig = {db, now, project, accounts: () => store.accounts().map(row => row.accountId),
      busy: time => Object.values(operationCounts(db, time)).some(Boolean)};
    const settings = current.settings.createManagedSettings(settingsConfig);
    const projectPolicy = {...project, get settingsVersion() { return settings.version(); },
      get managedLimits() { return settings.effective(); }};
    const groups = () => roomGroups(store.accounts(), at, names);
    function record(n, sampledAt, prior) {
      at = sampledAt;
      const early = Math.min(n, 5), late = Math.max(0, n - 5);
      const spendFen = field === 'budgetFen' ? 45_000 + n * 300 : 10_000 + early * 300 + late * 150;
      const paid = field === 'budgetFen' ? 60 + Math.floor(n / 2) : 25 + Math.floor(n * 2 / 5);
      const ad = {id: projectId, projectId, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000,
        bidField: 'cpa_bid', bidFen: prior && field === 'bidFen' ? 1520 : 1500,
        spendFen, paid, shows: 1000 + early * 20 + late * 8, clicks: 200 + n};
      const rate = prior ? 22 : 20;
      const tasks = field === 'rate' ? [{...ad, id: taskId, status: 'ADJUSTING', reasons: ['ENABLE'],
        budgetMode: 'BUDGET_MODE_SET', budgetFen: 20_000, rate, cpaBidRate: rate, deepBidRate: null,
        cpaRateOnly: true, settingType: 'RATIO', bidField: null, bidFen: 15 * (100 + rate)}] : [];
      store.directory([{accountId, name: null}], at);
      const [row] = store.accounts();
      updateAccount(store, row, 'awemes', [{awemeId, name: names[awemeId]}], at, day);
      updateAccount(store, row, 'cost', spendFen, at, day);
      updateAccount(store, row, 'rooms', [{roomId, anchorId: '3871806', awemeId, startedAt: start - 20 * minute,
        status: 'LIVING', endedAt: null, reportedSpendFen: spendFen, reportedPaid: paid}], at, day, false);
      updateAccount(store, row, 'detail', {standard: [ad], marketing: [], tasks, materials: [], partial: false}, at, day);
      store.save(row, 0);
      if (!ordersEnabled) return;
      const batch = groups();
      const rows = batch.map(({query}) => ({...query, count: paid, partial: false, basis: {through: at, count: paid}}));
      assert.ok(saveOrders(store, batch, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at,
        batch.map(group => orderSamples(group, at))));
    }
    function snapshot(key, allowed) {
      const access = scopeFor(key);
      const ids = new Set(allowed.filter(id => access.accountIds.includes(id)));
      const source = store.accounts();
      const coverage = ordersEnabled ? createSpendCoverage(source, at, hasAwemes, ids) : undefined;
      const rooms = visibleRooms(store, groups(), ids, names, at, ordersEnabled, coverage);
      if (!ordersEnabled) for (const live of rooms) {
        live.orderAnalysis = resolveOrderAnalysis(live, {mode: 'ad', adScope: 'account', ordersEnabled}, at);
        delete live.adSamples;
      }
      const accounts = source.filter(row => ids.has(row.accountId)).map(({accountId, data}) => ({
        accountId, awemes: data.awemes.rows, costAt: data.cost.at, costFen: data.cost.value, detail: store.detail(accountId),
        detailAt: data.detail.at, metricsAt: data.detail.at, detailOmitted: false, detailPartial: data.detail.partial,
        budgetCoverage: data.detail.budgetCoverage, stale: !data.detail.at}));
      return {company, version: current.version.releaseProtocol, asOf: at, rooms, accounts, controlAccountIds: access.controlAccountIds,
        health: {ordersEnabled, directoryReady: true, directoryAt: store.verifiedAt(), safetyEnabled: true}};
    }
    const {write, reconciliation} = createCore({projectPolicy, socketPath: '/dev/null/offline-38718.sock'});
    const deps = {db, now, snapshot, readDetail: store.detail, write, reconciliation, projectPolicy};
    const safety = createSafety({...deps, scopeFor});
    const ops = createOperations({...deps, safety, deviceExpiresAt: null, controlIdsFor: key => scopeFor(key).controlAccountIds,
      refresh: (key, ids, targets) => targets.filter(id => ids.includes(id) && scopeFor(key).accountIds.includes(id))
        .forEach(id => store.request(id, flags.detail))});
    t.after(async () => {
      await ops.close();
      await safety.close();
      const sent = db.prepare('SELECT requestId FROM td_control_receipt WHERE sentAt IS NOT NULL').all();
      db.close();
      assert.deepEqual(sent.map(row => row.requestId), field === 'budgetFen' ? [] : ['3871807']);
    });
    const observations = createOperationObservations(db);
    const amounts = managedAmounts(db, projectPolicy, null);
    const funds = body => safety.dispatch(device, receive(body));
    const operation = body => ops.dispatch(device, receive(body));
    async function send(envelope, signal) {
      signal.throwIfAborted();
      const {action, domain, request} = receive(envelope);
      assert.equal(action, 'workspace');
      assert.equal(domain, 'safety');
      return legacy.server.parseServerJson(encoded({ok: true, data: await funds(request)}));
    }
    function read() {
      const view = snapshot(device, accountIds);
      view.health.managedPolicy = amounts.project(view, device);
      observations.attach(view, new Set(accountIds), null, at);
      return view;
    }
    if (field !== 'budgetFen') {
      record(-1, start - minute, true);
      const receipts = current.receipts.operationsStore(db);
      const target = {accountId, roomId, ...(field === 'rate' ? {edition: 'task', id: taskId, rate: 20}
        : {edition: 'standard', id: projectId, bidFen: 1500})};
      const view = snapshot(device, accountIds);
      const plan = legacy.evidence.operationPlan(view, target, 'managed', at);
      plan.policyVersion = policyVersion;
      plan.observation = observations.assess(view, plan, {scope: {roomLeaseId: '3871808'}}, goal, at);
      const id = '3871807';
      receipts.reserve(id, device, receipts.owner, plan, at, at + minute);
      assert.ok(receipts.claim(id, receipts.owner, at));
      assert.ok(receipts.send(id, receipts.owner, 0, at, at + 10_000));
      record(-1, at + 1000, false);
      const proof = {observedAt: at, value: legacy.evidence.readEvidence(store.detail(accountId), plan.identity)};
      assert.ok(legacy.evidence.matches(plan, 1, proof.value));
      assert.equal(await legacy.receipts.verifyObservation(receipts.get(id), proof, null, t.signal), false);
      const result = gateway(receipts.get(id), proof);
      assert.equal(result.attribution, 'official');
      assert.ok(receipts.settle(id, 1, 'verified', proof, undefined, result));
      assert.equal(receipts.get(id).attribution, 'official');
    }
    record(0, start, false);
    async function collect(client, growth) {
      const grant = client.requests.managedRequest(request(growth));
      const job = {grant, lease: room};
      for (let n = 0; n <= 10; n++) {
        if (n) record(n, start + n * minute, false);
        const until = await client.rooms.roomLease(send, job, n ? 'renewManaged' : 'claimManaged', t.signal);
        assert.ok(until > at);
      }
      return job;
    }
    const growth = {...terms, policyVersion, settingsVersion: settings.version(),
      allowBid: field === 'bidFen', allowRate: field === 'rate'};
    return {db, now, settings, settingsConfig, funds, operation, send, read, collect, growth};
  }

  test(company + ' 3.86 的项目及上调设置在 3.87 保持同一版本，重存同额设置后旧授权失效', async t => {
    assert.equal(legacy.version.releaseVersion, '3.86');
    assert.equal(current.version.releaseProtocol, legacy.version.releaseProtocol);
    assert.equal(project.current(), true);
    const f = await session(t, 'budgetFen');
    const old = legacy.settings.createManagedSettings(f.settingsConfig);
    const admin = new Set(['local_admin']);
    const dispatch = (service, body) => service.dispatch('local_admin', receive(body), () => admin.has('local_admin'));
    const save = version => ({action: 'save', version, manual: {bidFen: {maxIncreaseFen: 100}}});
    const first = dispatch(old, save(old.version()));
    assert.deepEqual(dispatch(f.settings, {action: 'read'}), first);
    assert.equal(current.workspace.validLimitReply(first, save(f.growth.settingsVersion)), true);
    const grant = legacy.requests.managedRequest(request({...f.growth, settingsVersion: first.version}));
    const next = dispatch(f.settings, save(first.version));
    assert.deepEqual(next.effective, first.effective);
    assert.notEqual(next.version, first.version);
    assert.deepEqual(dispatch(old, {action: 'read'}), next);
    assert.equal(legacy.workspace.validLimitReply(next, save(first.version)), true);
    assert.throws(() => dispatch(f.settings, save(first.version)), conflict);
    assert.throws(() => dispatch(f.settings, {...save(next.version), autonomous: true}), invalid);
    const open = growth => f.funds({action: 'startRoom', ...room, ...goal, growth});
    await assert.rejects(open(grant.growth), conflict);
    await assert.rejects(open({...grant.growth, autonomous: true}), conflict);
    const {growth} = await open({...grant.growth, settingsVersion: next.version});
    assert.equal(Object.hasOwn(growth, 'autonomous'), false);
    assert.throws(() => dispatch(old, save(next.version)), conflict);
  });

  test(company + ' 3.86 旧授权和新自主授权必须原样回显，重放、续租和附加字段不能改变权限', async t => {
    const f = await session(t, 'budgetFen');
    const legacyGrant = legacy.requests.managedRequest(request(f.growth));
    const modernGrant = current.requests.managedRequest(request({...f.growth, autonomous: true}));
    const open = {action: 'startRoom', ...room, ...goal, growth: legacyGrant.growth};
    assert.deepEqual(current.requests.managedRequest(receive(legacyGrant)), legacyGrant);
    assert.throws(() => legacy.requests.managedRequest(receive(modernGrant)), invalid);
    for (const autonomous of [false, 1, 'true', null]) {
      await assert.rejects(f.funds({...open, growth: {...open.growth, autonomous}}), invalid);
    }
    await assert.rejects(f.funds({...open, autonomous: true}), invalid);
    const extended = start + 3 * 60 * minute;
    await assert.rejects(f.funds({...open, growth: {...open.growth, plannedEndAt: extended, expiresAt: extended}}), conflict);
    const first = await f.funds(open);
    assert.deepEqual(first.growth, legacyGrant.growth);
    assert.ok(legacy.editor.matches(legacyGrant, first));
    assert.ok(current.editor.matches(legacyGrant, first));
    assert.equal(current.editor.matches(modernGrant, first), false);
    assert.equal(current.strategy.recordStrategyLease({grant: modernGrant}, first, true), false);
    for (const action of ['renewRoom', 'stopRoom']) {
      await assert.rejects(f.funds({action, ...room, growth: modernGrant.growth}), invalid);
    }
    await assert.rejects(f.funds({...open, growth: modernGrant.growth}), conflict);
    const job = {grant: legacyGrant, lease: room};
    await legacy.rooms.roomLease(f.send, job, 'renewManaged', t.signal);
    await legacy.rooms.roomLease(f.send, job, 'releaseManaged', t.signal);
    await assert.rejects(f.funds(open), conflict);
    await assert.rejects(f.funds({...open, growth: modernGrant.growth}), conflict);
    const next = {...room, leaseId: '3871810'};
    const modern = await f.funds({...open, ...next, growth: modernGrant.growth});
    assert.deepEqual(modern.growth, modernGrant.growth);
    assert.equal(legacy.editor.matches(legacyGrant, modern), false);
    assert.equal(current.editor.matches(legacyGrant, modern), false);
    assert.equal(legacy.strategy.recordStrategyLease(job, modern, true), false);
    assert.equal(current.strategy.recordStrategyLease(job, modern, false), false);
    await assert.rejects(f.funds({action: 'renewRoom', ...room}), conflict);
    const rows = f.db.prepare("SELECT evidence FROM td_safety_event WHERE action='startRoom' ORDER BY seq").all();
    assert.deepEqual(rows.map(row => JSON.parse(row.evidence).growth.autonomous), [undefined, true]);
    await f.funds({action: 'stopRoom', ...next});
    const plain = await f.funds({action: 'startRoom', ...room, ...goal, leaseId: '3871811'});
    assert.equal(Object.hasOwn(plain, 'growth'), false);
    assert.equal(Object.hasOwn(plain, 'strategyHistory'), false);
  });

  test(company + ' 同场同额度下，3.86 连续放量仍限 5%，只有显式自主授权能申请 10%', async t => {
    const old = await session(t, 'budgetFen');
    const modern = await session(t, 'budgetFen');
    assert.deepEqual(old.growth, modern.growth);
    const prior = await old.collect(legacy, old.growth);
    const next = await modern.collect(current, {...modern.growth, autonomous: true});
    const plan = (f, job) => current.plans.roomPlan(f.read(), job.grant, f.now(), [], job.strategyHistory);
    const original = plan(old, prior), upgraded = plan(modern, next);
    assert.notEqual(original.strategyEvidence, upgraded.strategyEvidence);
    const increases = plan => JSON.parse(plan.input).本轮候选.filter(c => c.to > c.from).map(c => c.to);
    assert.deepEqual(increases(original), [52_500]);
    assert.ok(increases(upgraded).includes(55_000));
    const claim = to => ({action: 'claimManaged', accountId, roomId, leaseId: '3871830', roomLeaseId: room.leaseId,
      maxActions: 1, durationMinutes: 2, targets: [{edition: 'standard', id: projectId, budgetLimit: {from: 50_000, to}}]});
    await assert.rejects(old.operation(claim(52_501)), conflict);
    await assert.rejects(old.operation(claim(55_000)), conflict);
    await assert.rejects(old.operation({...claim(55_000), growth: next.grant.growth}), invalid);
    assert.ok((await old.operation(claim(52_500))).leaseUntil > old.now());
    assert.ok((await modern.operation(claim(55_000))).leaseUntil > modern.now());
  });

  test(company + ' 旧版下调任务溢价的领单请求仅在旧模式生效，自主授权不接受任何调幅', async t => {
    const old = await session(t, 'rate');
    const modern = await session(t, 'rate');
    const growth = {...old.growth, allowRate: false};
    const prior = await old.collect(legacy, growth);
    const next = await modern.collect(current, {...growth, autonomous: true});
    const adjustments = (client, f, job) => {
      const plan = client.plans.roomPlan(f.read(), job.grant, f.now(), [], job.strategyHistory);
      return JSON.parse(plan.input).本轮候选.filter(c => c.action === 'adjust').map(c => [c.from, c.to]);
    };
    assert.deepEqual(adjustments(legacy, old, prior), [[20, 19]]);
    assert.deepEqual(adjustments(current, old, prior), [[20, 19]]);
    assert.deepEqual(adjustments(current, modern, next), []);
    const claim = to => ({action: 'claimManaged', roomId, accountId, roomLeaseId: room.leaseId, leaseId: '3871840',
      durationMinutes: 2, maxActions: 1, targets: [{edition: 'task', id: taskId, rateLimit: {from: 20, to}}]});
    assert.ok((await old.operation(claim(19))).leaseUntil > old.now());
    await assert.rejects(modern.operation(claim(21)), conflict);
    await assert.rejects(modern.operation(claim(19)), conflict);
    assert.equal(operationCounts(modern.db, modern.now()).singleLeases, 0);
  });

  for (const [mode, field, action, name] of [['manual', 'budgetFen', 'budget', '人工上调预算'],
    ['continuous', 'bidFen', 'bid', '连续放量提价'], ['continuous', 'rate', 'adjust', '连续放量上调溢价']]) {
    test(company + ' 3.86 ' + name + '须逐笔确认，3.87 核对原签名并阻止重复领单', async t => {
      const f = await session(t, field);
      const {grant, strategyHistory} = await f.collect(legacy, {...f.growth, mode});
      const at = f.now(), view = f.read();
      const old = legacy.plans.roomPlan(view, grant, at, [], strategyHistory);
      const fresh = current.plans.roomPlan(view, current.requests.managedRequest(receive(grant)), at, [], strategyHistory);
      assert.equal(fresh.strategyEvidence, old.strategyEvidence);
      const input = JSON.parse(old.input);
      const raises = input.本轮候选.filter(row => row.to > row.from);
      assert.deepEqual(raises.map(item => item.action), [action], input.本场判断.reason);
      const reply = {text: JSON.stringify({candidateId: raises[0].id}), assessment: {reason: 'orders', review: 'next',
        hold: {spendFen: 2300, orders: 3}, chosen: {spendFen: 3150, orders: 4}}};
      const {choice, strategy} = legacy.rooms.roomJudgment(old, reply);
      assert.equal(strategy.state, 'pending');
      assert.deepEqual(current.rooms.roomJudgment(fresh, reply).strategy, strategy);
      const pending = {...strategy, createdAt: at, expiresAt: at + minute, proposalId: '3871820'};
      const job = {roomId, accountIds, state: 'running', strategy: pending, growth: grant.growth, runId: '3871821'};
      const receipt = legacy.approvals.approvalRequest(job, at);
      assert.ok(receipt);
      assert.deepEqual(current.approvals.approvalRequest(job, at), receipt);
      const upgradedJob = {...job, growth: {...grant.growth, autonomous: true}};
      assert.equal(current.approvals.approvalRequest(upgradedJob, at), null);
      assert.equal(current.approvals.approvalRequest({...job, strategy: {...pending, autonomous: true}}, at), null);
      assert.deepEqual(current.requests.managedRequest(receive(receipt)), receipt);
      assert.throws(() => current.requests.managedRequest({...receipt, autonomous: true}), invalid);
      const approval = legacy.strategy.strategyApproval(pending, at);
      assert.deepEqual(current.authorization.normalizeGrowthApproval(receive(approval)), approval);
      const {exact, before} = legacy.rooms.selectedOperation({...grant, leaseId: room.leaseId}, {view, at}, choice);
      const {roomLeaseId, durationMinutes, maxActions, targets} = exact;
      const leaseId = '3871822', requestId = '3871823';
      const claim = {action: 'claimManaged', roomId, accountId, leaseId, roomLeaseId, durationMinutes, maxActions, targets};
      await assert.rejects(f.operation(claim), conflict);
      await assert.rejects(f.operation({...claim, autonomous: true}), invalid);
      await assert.rejects(f.operation({...claim, growthApproval: {...approval, autonomous: true}}), invalid);
      await assert.rejects(f.operation({...claim, growthApproval: {...approval, to: approval.to + 1}}), conflict);
      const result = await f.operation({...claim, growthApproval: approval});
      assert.equal(result.leaseUntil, pending.expiresAt);
      assert.equal(result.decisionRequired, true);
      const {context, rows} = before.baseline;
      const decision = legacy.evidence.decisionEvidence(context, rows[0].growth, choice.target, leaseId, at + 2 * minute);
      const prepare = {action: 'prepare', requestId, leaseId, source: 'managed', target: choice.target, decision};
      const ticket = await f.operation(prepare);
      assert.equal(ticket.state, 'prepared');
      assert.equal(ticket.expiresAt, pending.expiresAt);
      const row = f.db.prepare('SELECT * FROM td_control_receipt WHERE requestId=?').get(requestId);
      const plan = JSON.parse(row.plan);
      assert.equal(receiptVersion(plan), 2);
      assert.deepEqual(plan.growthApproval, approval);
      assert.equal(Object.hasOwn(plan.growthAuthorization, 'autonomous'), false);
      const [live] = view.rooms;
      const legacyBinding = legacy.authorization.bindGrowth(grant.growth, {...room, anchorId: live.anchorId, awemeId,
        startedAt: live.startedAt, at: start, policyVersion, settingsVersion: f.settings.version(), managedLimits: f.settings.effective()});
      assert.deepEqual(plan.growthAuthorization, legacyBinding);
      const key = legacy.receipts.receiptKey(row);
      assert.deepEqual(current.receipts.receiptKey(row), key);
      assert.equal(f.db.prepare('SELECT approvalDigest FROM td_control_step WHERE requestId=?').get(requestId).approvalDigest,
        key.approvalDigest);
      const upgraded = {...plan, growthAuthorization: {...plan.growthAuthorization, autonomous: true}};
      assert.notEqual(current.receipts.receiptKey({...row, plan: JSON.stringify(upgraded)}).approvalDigest, key.approvalDigest);
      await assert.rejects(f.operation({...prepare, growth: upgraded.growthAuthorization}), invalid);
      assert.deepEqual(await f.operation(prepare), ticket);
      assert.equal((await f.operation({action: 'cancel', requestId})).state, 'cancelled');
      assert.equal((await f.operation(prepare)).state, 'cancelled');
      await assert.rejects(f.operation({...claim, leaseId: '3871824', growthApproval: approval}), conflict);
      const renewed = await f.operation({...claim, leaseId: '3871824', growthApproval: {...approval, proposalId: '3871825'}});
      assert.equal(renewed.leaseUntil, pending.expiresAt);
      const archived = new DatabaseSync(':memory:');
      t.after(() => archived.close());
      const previous = legacy.receipts.operationsStore(archived);
      previous.reserve(requestId, device, previous.owner, plan, at, ticket.expiresAt);
      const reopened = current.receipts.operationsStore(archived);
      assert.ok(reopened.claim(requestId, previous.owner, at));
      assert.equal(archived.prepare('UPDATE td_control_receipt SET plan=? WHERE requestId=?')
        .run(JSON.stringify(upgraded), requestId).changes, 1);
      assert.throws(() => reopened.send(requestId, previous.owner, 0, at, at + 10_000), /审批或派发记录不一致/u);
      assert.equal(reopened.get(requestId).sentAt, null);
      assert.ok(reopened.revoke(at, device, requestId));
    });
  }
}
