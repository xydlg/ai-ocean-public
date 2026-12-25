import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const hour = 3_600_000;
const clock = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', timeStyle: 'medium'}).format;
const midnight = Date.parse('2026-12-23T00:00:00+08:00');
const at = midnight + 8 * hour, end = midnight + 24 * hour;
const roomId = '387051', accountIds = ['387052', '387053'], [accountId] = accountIds;
const room = {roomId, accountIds, status: 'LIVING', startedAt: at - hour, endedAt: null, observedAt: at,
  sessionSpendFen: 4200, orderAnalysis: {source: 'ad', scope: 'room', spendFen: 4200},
  spendByAccount: accountIds.map((id, i) => ({accountId: id, at, fen: i ? 0 : 4200})),
  liveByAccount: accountIds.map(id => ({accountId: id, at}))};
const versions = {policyVersion: '05'.repeat(32), settingsVersion: '87'.repeat(32)};
const increases = {maxIncreaseFen: 15000, maxRoomIncreaseFen: 45000, maxAccountIncreaseFen: 25000};
const budgetFen = {...increases, maxValueFen: 250000, maxIncreaseBps: 1000};
const bidFen = {maxValueFen: 5000, maxIncreaseBps: 200, maxIncreaseFen: 60, maxRoomIncreaseFen: 150, maxAccountIncreaseFen: 100};
const project = {...versions, actions: ['budgetFen', 'bidFen', 'disable'], maxBudgetFen: 250000,
  maxBidFen: 5000, managedLimits: {budgetFen, bidFen}};
const terms = {...versions, ...increases, mode: 'continuous', allowBid: false, allowRate: false, allowEnable: false,
  maxRoomSpendFen: 300000, maxAccountRiskFen: 260000, expiresAt: at + 2 * hour};
const autonomous = {...terms, autonomous: true, expiresAt: at + 12 * hour, plannedEndAt: end + hour};
const request = {action: 'start', roomId, accountIds, model: 'local', targetCostFen: 5000, targetOrders: 60};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + company + '/src/' + company + '/' + file);
  const {managedAmounts} = await load('managed-amounts.mjs');
  const {operationsStore} = await load('operations-receipts.mjs');
  const {managedRequest} = await load('managed-policy.mjs');
  const {accountFunding, createGrowthAuthorization, managedReadiness, sharedAccounts} = await load('web/desk.js');
  const {approvalRequest, approvalReceipt} = await load('web/strategy.js');
  const {matches, issue} = createGrowthAuthorization({});

  function policyFor(t, extra) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    operationsStore(db);
    return managedAmounts(db, {...project, ...extra}, null).project({asOf: at, rooms: [room], controlAccountIds: accountIds}, null);
  }

  test(company + ' 纯 AI 托管和模拟严格区分旧授权，核对计划下播、12 小时和北京时间零点', t => {
    const policy = policyFor(t);
    const check = (growth, now) => issue(growth, room, policy, now);
    assert.equal(check(terms, at), '');
    assert.ok(check({...terms, expiresAt: terms.expiresAt + 1}, at));
    for (const mode of ['continuous', 'shadow']) {
      const growth = {...autonomous, mode};
      const start = managedRequest({...request, growth});
      assert.equal(check(start.growth, at), '');
      assert.equal(check({...growth, expiresAt: end}, end - hour), '');
      assert.ok(check({...growth, expiresAt: end + 1}, end - hour));
      assert.ok(check({...growth, expiresAt: growth.expiresAt + 1}, at));
      assert.ok(check(growth, growth.expiresAt));
      assert.ok(matches(start, structuredClone(start)));
      const legacy = {...growth};
      delete legacy.autonomous;
      assert.equal(matches(start, {growth: legacy}), false);
      assert.equal(matches({growth: legacy}, start), false);
      for (const change of [{autonomous: false}, {autonomous: null}, {mode: 'first'}, {mode: 'manual'}, {trial: 'aa'},
        {allowEnable: true}, {allowRate: true}, {plannedEndAt: undefined}, {plannedEndAt: growth.expiresAt - 1}]) {
        const invalid = {...growth, ...change};
        assert.ok(check(invalid, at));
        assert.equal(matches({growth: invalid}, {growth: invalid}), false);
      }
      for (const change of [{allowBid: true}, {maxIncreaseFen: 200}, {plannedEndAt: end}, {settingsVersion: 'b'.repeat(64)}]) {
        assert.equal(matches(start, {growth: {...growth, ...change}}), false);
      }
    }
  });

  test(company + ' 企业预算五项逐项核对，提价需另有出价额度和项目权限，旧影子仍可观察', t => {
    const policy = policyFor(t);
    const withBid = {...autonomous, allowBid: true};
    assert.equal(issue(withBid, room, policy, at), '');
    assert.ok(issue({...autonomous, maxRoomSpendFen: room.sessionSpendFen}, room, policy, at));
    assert.ok(issue(autonomous, {...room, startedAt: room.startedAt + 1}, policy, at));
    assert.ok(issue(autonomous, room, {...policy, settingsVersion: '7'.repeat(64)}, at));
    assert.ok(issue(withBid, room, {...policy, actions: ['budgetFen']}, at));
    assert.equal(issue({...terms, mode: 'shadow'}, room, {...policy, managedLimits: {}}, at), '');
    for (const key of Object.keys(budgetFen)) {
      const missing = field => {
        const changed = structuredClone(policy);
        delete changed.managedLimits[field][key];
        return changed;
      };
      for (const mode of ['continuous', 'shadow']) {
        assert.match(issue({...withBid, mode}, room, missing('budgetFen'), at), /企业预算.*投放设置.*五项/u);
        assert.match(issue({...withBid, mode}, room, missing('bidFen'), at), /企业出价.*投放设置.*五项/u);
        assert.equal(issue({...autonomous, mode}, room, missing('bidFen'), at), '');
      }
    }
  });

  test(company + ' 仅提价的纯 AI 模拟和实际授权均不可回退为允许加预算，回执核对动作范围', t => {
    const policy = policyFor(t, {managedLimits: {bidFen}});
    for (const mode of ['continuous', 'shadow']) {
      const growth = {...autonomous, mode, allowBid: true, allowBudget: false};
      const input = managedRequest({...request, growth});
      assert.deepEqual(input.growth, growth);
      assert.equal(issue(growth, room, policy, at), '');
      assert.ok(matches(input, structuredClone(input)));
      const legacy = {...growth};
      delete legacy.allowBudget;
      assert.ok(issue(legacy, room, policy, at));
      assert.ok(!matches(input, {growth: legacy}));
      assert.ok(!matches({growth: legacy}, input));
      for (const change of [{allowBudget: true}, {allowBudget: null}, {allowBid: false}, {allowRate: true}]) {
        const invalid = {...growth, ...change};
        assert.ok(issue(invalid, room, policy, at));
        assert.ok(!matches({growth: invalid}, {growth: invalid}));
      }
      assert.ok(issue({...terms, mode, allowBid: true, allowBudget: false}, room, policy, at));
    }
  });

  test(company + ' 本户人工与 AI 分别读取项目、分户限额及余额，显式空项和名单缺项均不借用另一侧额度', t => {
    const scopedBid = {...bidFen, maxIncreaseFen: 35};
    const legacy = policyFor(t);
    assert.deepEqual(accountFunding(legacy, room, accountId, true), accountFunding(legacy, room, accountId, false));
    const split = policyFor(t, {manualLimits: {bidFen: scopedBid}, accountLimits: {[accountId]: {bidFen: scopedBid}}});
    const manual = accountFunding(split, room, accountId, true);
    assert.deepEqual(manual.rules, {bidFen: scopedBid});
    assert.deepEqual(manual.remaining, {bidFen: scopedBid.maxAccountIncreaseFen});
    assert.deepEqual(accountFunding(split, room, accountId, false).rules, {budgetFen, bidFen: scopedBid});
    assert.deepEqual(accountFunding(split, room, accountIds[1], false).rules, {budgetFen, bidFen});
    const empty = policyFor(t, {manualLimits: {}});
    assert.deepEqual(accountFunding(empty, room, accountId, true).rules, {});
    const listed = policyFor(t, {manualLimits: {bidFen}, fundAccountMode: 'listed',
      manualAccountLimits: {[accountId]: {bidFen}}, accountLimits: {[accountId]: {bidFen: scopedBid}}});
    assert.deepEqual(accountFunding(listed, room, accountIds[1], false).rules, {});
    assert.deepEqual(accountFunding(listed, room, accountIds[1], true).rules, {});
    assert.ok(issue(autonomous, room, listed, at));
    const onlyBid = {...autonomous, allowBudget: false, allowBid: true};
    assert.equal(issue(onlyBid, room, listed, at), '');
    delete listed.rooms[roomId].accountLimits[accountId];
    assert.equal(accountFunding(listed, room, accountId, false), null);
    assert.ok(issue(onlyBid, room, listed, at));
    delete listed.rooms[roomId].manualAccounts[accountId];
    assert.equal(accountFunding(listed, room, accountId, true), null);
  });

  test(company + ' 预检区分摘要、明细缺失、指标过期、仅观察与共享占用', () => {
    const other = {...room, roomId: '387054', accountIds: [accountId]};
    const shared = sharedAccounts(room, [room, other], new Map([[other.roomId, {...other, source: 'managed'}]]));
    const summary = {accountId, costFen: 4200, costAt: at, detailAt: at, metricsAt: at, stale: false, detail: null,
      detailOmitted: true, budgetCoverage: 'confirmed'};
    const zero = {accountId: accountIds[1], costAt: null, costFen: null, costQueriedAt: at, detail: null, detailAt: null};
    const session = {accountIds, expiresAt: null, state: 'running', growth: autonomous,
      decisionStatus: {phase: 'analyzing', startedAt: at, lastDecision: null, lastDecisionAt: null, deadlineAt: at + 300000}};
    const inspect = (account, growth) => managedReadiness({room, clock, checks: [], now: at, asOf: at, midnight, mode: 'managed',
      job: session, session: {...session, growth}, accounts: [{account, sharing: shared.get(accountId)}, {account: zero}]});
    const blocked = inspect(summary, autonomous);
    assert.match(blocked.state, /纯 AI 托管.*暂不可放量/u);
    assert.match(blocked.growthCheck, /明细已采集 1\/2.*仅显示摘要.*效果指标 1\/2.*仅观察 1 户.*跨场共用 1 户.*不能放量/u);
    assert.match(blocked.summary, /另场托管占用/u);
    const shadow = inspect({...summary, detailOmitted: false, metricsAt: at - 120000}, {...autonomous, mode: 'shadow'});
    assert.match(shadow.state, /仅模拟.*不提交调控/u);
    assert.match(shadow.growthCheck, /明细已采集 0\/2.*效果指标 0\/2/u);
    assert.match(shadow.rows[0].reason, /效果已过期.*明细未取得/u);
  });

  test(company + ' 旧连续放量仍须逐笔批准提价，纯 AI 授权或纯 AI 方案不能进入审批', () => {
    const growth = {...terms, allowBid: true};
    const candidate = {id: 'C1', action: 'bid', index: 1, edition: 'standard', accountId, objectId: '387056',
      from: 2000, to: 2040, requireApproval: true};
    const strategy = {state: 'pending', proposalId: '387057', mode: growth.mode, createdAt: at, expiresAt: at + 90000,
      candidate, choices: [{id: 'C0', action: 'hold'}, candidate], risk: {allowed: true},
      signals: {live: true, complete: true, windowReady: true, canIncrease: true}};
    const session = {state: 'running', roomId, runId: '387058', accountIds, growth, strategy};
    const approved = {...session, strategy: {...strategy, state: 'approved', approvedAt: at + 1000}};
    const action = managedRequest(approvalRequest(session, at));
    assert.equal(action.action, 'approve');
    assert.equal(approvalReceipt(session, approved, action.proposalId), true);
    for (const patch of [{growth: {...autonomous, allowBid: true}}, {strategy: {...strategy, autonomous: true}}]) {
      const changed = {...session, ...patch};
      assert.equal(approvalRequest(changed, at), null);
      assert.equal(approvalReceipt(changed, approved, action.proposalId), false);
    }
    assert.equal(approvalReceipt(session, {...approved, growth: autonomous}, action.proposalId), false);
  });
}
