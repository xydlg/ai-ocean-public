import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {historicalGateway} from './control-history.mjs';
import {beijingDay} from '../core/src/simple/today-live-rooms-time.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, day = 1440 * minute, epoch = Date.UTC(2026, 11, 1, 3);
const scope = 'e'.repeat(64), accountId = '3871401', accountIds = [accountId], awemeId = 'local_growth_387';
const goal = {targetCostFen: 1000, targetOrders: 300}, model = 'local';
const versions = {policyVersion: 'a'.repeat(64), settingsVersion: 'b'.repeat(64)};
const limits = {maxIncreaseFen: 5000, maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 10_000};
const rule = {...limits, maxIncreaseBps: 1000, maxValueFen: 90_000};
const policy = {...versions, actions: ['budgetFen', 'bidFen', 'disable'], maxBudgetFen: 90_000, maxBidFen: 3000,
  managedLimits: {budgetFen: rule, bidFen: {...rule, maxValueFen: 3000}}};
const assessment = {reason: 'orders', hold: {spendFen: 1800, orders: 2}, chosen: {spendFen: 2400, orders: 3}, review: 'next'};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {roomPlan, InvalidRoomReply} = await load('room-plan');
  const {roomJudgment} = await load('room-managed');
  const {strategyHistory} = await load('strategy-windows');
  const {strategyRecord} = await load('strategy-plan');
  const {normalizeGrowth} = await load('growth-authorization');
  const {managedAmounts} = await load('managed-amounts');
  const {operationPlan, readEvidence, matches} = await load('operations-evidence');
  const {operationsStore, ticket} = await load('operations-receipts');
  const historical = await historicalGateway(company);
  const {createDecisionLog} = await load('decisions');
  const {createLearning} = await load('learning');
  const {createLearningStore, readLearningLog} = await load('learning-store');
  const {comparisonRequest} = await load('learning-model');
  const {desktopEvent} = await load('agent-desktop');
  const ordersEnabled = company === 'orgbravo';

  function snapshot(roomId, start, at, delta, endedAt) {
    const through = endedAt ?? at;
    const standard = ['3871402', '3871403'].map((id, i) => ({id, projectId: id, awemeId, enabled: true,
      budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidField: 'cpa_bid', bidFen: 1500,
      spendFen: (i ? 10_000 : 47_600) + delta * 800, paid: (i ? 14 : 60) + delta,
      shows: 5000 + 100 * delta, clicks: 500 + 10 * delta}));
    const spendFen = standard[0].spendFen + standard[1].spendFen;
    const count = ordersEnabled ? 80 + 2 * delta : standard[0].paid + standard[1].paid;
    const room = {company, roomId, accountIds, anchorId: '3871404', awemeId, learningKey: 'c'.repeat(64),
      startedAt: start, endedAt, observedAt: at, status: endedAt ? 'END' : 'LIVING', partial: false,
      spendByAccount: [{accountId, fen: spendFen, at}]};
    if (ordersEnabled) {
      Object.assign(room, {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        sessionSpendFen: spendFen, orderCount: count, ordersAt: at,
        costBasis: {firstAt: through, through, spendFen, orderCount: count, unmatchedSpendFen: 0}});
    } else {
      room.adEligible = true;
      room.adSamples = [{accountId, at, fen: spendFen, paid: count}];
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', ordersEnabled,
        targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
    }
    const detail = {company, accountId, standard, marketing: [], tasks: [], materials: [], partial: false};
    const account = {accountId, awemes: [{awemeId}], detail, detailAt: at, costAt: at, costFen: spendFen,
      budgetCoverage: 'confirmed', stale: false, detailPartial: false, detailOmitted: false};
    return {company, version: '2.0', asOf: at, rooms: [room], accounts: [account], controlAccountIds: accountIds,
      health: {ordersEnabled, directoryReady: true, directoryAt: at, safetyEnabled: true,
        knowledge: {admin: true, read: true, local: true, revision: 'd'.repeat(64)}}};
  }

  function notebook(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    let at = epoch, view;
    const now = () => at;
    const ops = operationsStore(db), amounts = managedAmounts(db, policy, null);
    const log = createDecisionLog({db, scope, now}), store = createLearningStore({db, scope});
    const events = [];
    const connect = () => createLearning({db, scope, now, demo: false, onAgentDecision(decision, session) {
      events.push(desktopEvent(decision, session));
    }});
    let learning = connect();
    const request = body => learning.request(body, {view, signal: t.signal});
    function open(n, mode, autonomous) {
      at = epoch + day * n;
      const roomId = String(3871410 + n), proposalId = String(3871430 + n), requestId = String(3871450 + n);
      const start = at - 45 * minute;
      const growth = normalizeGrowth({...versions, ...limits, mode, ...(autonomous && {autonomous: true}),
        allowBid: autonomous, allowEnable: false, allowRate: false, maxRoomSpendFen: 250_000, maxAccountRiskFen: 200_000,
        expiresAt: at + 30 * minute, plannedEndAt: at + 45 * minute});
      const grant = {roomId, accountIds, ...goal, model, growth};
      let history = [];
      for (const [ago, delta] of [[10, -3], [5, -1], [0, 0]]) {
        view = snapshot(roomId, start, at - ago * minute, delta, null);
        if (ago) history = strategyHistory({view, room: view.rooms[0], at: view.asOf, history, autonomous});
      }
      const [room] = view.rooms;
      view.health.managedPolicy = amounts.project(view, null);
      learning.observe(view);
      const plan = roomPlan(view, grant, at, [], history);
      const choices = JSON.parse(plan.input).本轮候选;
      const detail = () => request({action: 'detail', roomId});
      const begin = () => learning.begin({kind: 'managed', room, accountId: null, model, ...goal, edition: 'mixed', input: plan.input});
      const versionsOfDecision = () => Array.from(readLearningLog({db, scope, at, kinds: ['decision']}), row => row.value)
        .filter(row => row.roomId === roomId);
      async function choose(candidate, restricted) {
        const reply = {text: JSON.stringify({candidateId: candidate.id}), assessment};
        const {choice, strategy} = roomJudgment(plan, reply);
        assert.equal(strategy.candidate.id, candidate.id);
        assert.equal(strategy.candidate.requireApproval, undefined);
        assert.equal(strategy.state, mode === 'shadow' ? 'shadow' : 'approved');
        const {action, index, target} = choice;
        const {id, edition} = target;
        const field = action + 'Fen';
        const operation = operationPlan(view, target, 'managed', at);
        const event = {accountId, action, id, edition, previous: operation.before[field], next: target[field]};
        assert.deepEqual([event.previous, event.next], [candidate.from, candidate.to]);
        const audit = {room, ...event, ...goal, sessionSpendFen: room.sessionSpendFen ?? room.orderAnalysis.spendFen,
          ...(ordersEnabled ? {orderCount: room.orderCount} : {paidCount: room.orderAnalysis.count})};
        const trace = strategyRecord({...strategy, proposalId});
        const decision = begin();
        decision.primary(reply, {...event, ...trace});
        const result = await decision.compare({...event, index, restricted, signal: t.signal});
        assert.equal(result.hold, restricted);
        decision.checkComparison();
        if (mode === 'shadow' || restricted) {
          if (restricted) trace.strategy.state = 'hold';
          decision.record({...trace, action: 'hold', edition: 'mixed', phase: 'hold', reason: '维持'});
          return;
        }
        log.record({...audit, phase: 'decided', requestId: null});
        decision.record({...event, ...trace, index, requestId, phase: 'decided', reason: '等待核实'});
        ops.reserve(requestId, 'local', ops.owner, {...operation, policyVersion: versions.policyVersion}, at, at + minute);
        assert.ok(ops.claim(requestId, ops.owner, at));
        at += 1000;
        assert.ok(ops.send(requestId, ops.owner, 0, at, at + 9000));
        const pending = ticket(ops.get(requestId));
        learning.receipt(pending);
        at += 1000;
        const changed = structuredClone(view.accounts[0].detail);
        changed.standard.find(ad => ad.id === id)[field] = event.next;
        const proof = {observedAt: at, value: readEvidence(changed, operation.identity)};
        assert.ok(matches(operation, 1, proof.value));
        ops.observe(requestId, 1, proof);
        const dispatched = ops.get(requestId);
        const gateway = historical(dispatched, proof);
        assert.equal(gateway.attribution, 'official');
        assert.ok(ops.settle(requestId, 1, 'verified', proof, undefined, gateway));
        const verified = ticket(ops.get(requestId));
        log.record({...audit, phase: 'verified', requestId});
        const {records} = log.read(view, roomId);
        assert.deepEqual(records.map(row => row.phase), ['verified', 'decided']);
        assert.partialDeepStrictEqual(records[0], {...event, requestId});
        const confirm = ({sentAt, observedAt, attribution}) => decision.record({...event, attribution, targetVerified: true, index, requestId, phase: 'verified',
          ...strategyRecord({...strategy, proposalId, state: 'verified'}), reason: '回读核实', sentAt, observedAt});
        return {pending, verified, confirm};
      }
      function archive() {
        const end = epoch + day * n + 10 * minute;
        at = end + 15 * minute;
        view = snapshot(roomId, start, at, 2, end);
        learning.observe(view);
        learning.recordArchive({company, day: beijingDay(end), asOf: at, rows: view.rooms, truncated: false});
        assert.equal(store.get('confirmed', roomId)?.asOf, at);
        learning = connect();
        learning.observe(view);
      }
      return {plan, choices, begin, choose, detail, archive, versionsOfDecision, proposalId, requestId, roomId};
    }
    return {open, events, store, receive: row => learning.receipt(row), overview: () => request({action: 'overview'})};
  }

  for (const [action, label] of [['budget', '上调预算'], ['bid', '提价']]) {
    test(company + ' 自主' + label + '按选中档位记录原值、新值、回执与归档，拒绝错档或时间矛盾的回执', async t => {
      const f = notebook(t);
      const round = f.open(0, 'continuous', true);
      const tiers = round.choices.filter(row => row.action === action && row.to > row.from);
      assert.ok(tiers.length >= 2, round.plan.input);
      const candidate = tiers.at(-1);
      const {pending, verified} = await round.choose(candidate, false);
      const {requestId, proposalId, roomId} = round;
      const {id, index, from, to} = candidate;
      const strategy = {mode: 'continuous', autonomous: true, state: 'approved', proposalId, candidate: {id, action}};
      const [first, waiting] = round.versionsOfDecision();
      assert.deepEqual(first.strategy, strategy);
      assert.partialDeepStrictEqual(first, {action, roomId, accountId, requestId, phase: 'decided', route: 'api',
        index, initialIndex: index, previous: from, next: to, initialPreviousFen: from, initialNextFen: to,
        targetId: verified.target.id, originalForecast: {chosen: assessment.chosen}});
      assert.partialDeepStrictEqual(waiting, {id: first.id, pointId: first.pointId, phase: 'unconfirmed', strategy});
      assert.partialDeepStrictEqual(f.events[0], {action, roomId, requestId, subjectId: verified.target.id});
      const field = action + 'Fen';
      for (const change of [{ok: false}, {source: 'manual'}, {route: 'browser'}, {previous: from + 1},
        {observedAt: null}, {observedAt: verified.sentAt - 1}, {observedAt: verified.observedAt + 1},
        {sentAt: null}, {sentAt: verified.sentAt + 1}, {notSubmitted: true},
        ...[{[field]: tiers[0].to}, {id: '3871499'}, {roomId: '3871498'}, {accountId: '3871497'},
          {edition: 'marketing'}, {enabled: true}].map(patch => ({target: {...verified.target, ...patch}}))]) {
        f.receive({...verified, ...change});
        assert.equal(round.versionsOfDecision().length, 2, JSON.stringify(change));
        assert.deepEqual(f.store.get('decision', first.id), waiting);
      }
      f.receive(verified);
      f.receive(pending);
      f.receive(verified);
      round.archive();
      const {decisions, points} = await round.detail();
      assert.equal(decisions.length, 1);
      assert.equal(round.versionsOfDecision().length, 3);
      assert.partialDeepStrictEqual(decisions[0], {id: first.id, phase: 'verified', requestId, pointId: first.pointId,
        sentAt: verified.sentAt, receivedAt: verified.observedAt, strategy: {...strategy, state: 'verified'}});
      const point = points.find(row => row.id === first.pointId);
      const change = {action, accountId, previousFen: from, nextFen: to};
      assert.partialDeepStrictEqual(point, {...change, orders: ordersEnabled ? 80 : 74,
        actual: {...change, mature: true, confounded: false, orders: 4, spendFen: 3200}});
      const {cards, funnel, warning} = await f.overview();
      assert.equal(warning, null);
      assert.partialDeepStrictEqual(funnel.decisions.find(row => row.code === 'verified'), {count: 1, points: 1, within: 1});
      const card = cards.find(row => row.condition.action === action);
      assert.partialDeepStrictEqual(card, {sourceRoomId: roomId, condition: change, status: 'candidate', eligible: false});
      assert.throws(() => comparisonRequest({context: point, action, cards: [card], forecast: null}));
    });
  }

  test(company + ' 回读证据缺失时归档保留待核，重开后补齐原回执只恢复一次', async t => {
    const f = notebook(t);
    const round = f.open(0, 'continuous', true);
    const candidate = round.choices.find(row => row.action === 'budget' && row.to > row.from);
    const {verified} = await round.choose(candidate, false);
    f.receive({...verified, observedAt: null});
    round.archive();
    const {decisions: [waiting], points} = await round.detail();
    assert.partialDeepStrictEqual(waiting, {phase: 'unconfirmed', receivedAt: null, strategy: {autonomous: true}});
    assert.equal(points.find(row => row.id === waiting.pointId).actual.confounded, true);
    assert.ok((await f.overview()).cards.every(row => row.condition.action !== 'budget'));
    f.receive(verified);
    f.receive(verified);
    const restored = await round.detail();
    assert.partialDeepStrictEqual(restored.decisions[0], {id: waiting.id, pointId: waiting.pointId, phase: 'verified',
      receivedAt: verified.observedAt, strategy: {autonomous: true, state: 'verified'}});
    assert.equal(restored.points.find(row => row.id === waiting.pointId).actual.confounded, false);
    assert.equal((await f.overview()).cards.filter(row => row.condition.action === 'budget').length, 1);
    assert.equal(round.versionsOfDecision().length, 3);
  });

  test(company + ' 同档提价经三场独立验证才可复核，另一档金额不能借用该经验', async t => {
    const f = notebook(t);
    for (let n = 0; n <= 3; n++) {
      const round = f.open(n, 'continuous', true);
      const tiers = round.choices.filter(row => row.action === 'bid' && row.to > row.from);
      const {verified, confirm} = await round.choose(tiers.at(-1), false);
      confirm({...verified, observedAt: null});
      assert.equal(round.versionsOfDecision().at(-1).phase, 'unconfirmed');
      confirm(verified);
      round.archive();
      const {decisions, points} = await round.detail();
      assert.partialDeepStrictEqual(decisions[0], {phase: 'verified', strategy: {state: 'verified', autonomous: true}});
      const point = points.find(row => row.action === 'bid');
      const card = (await f.overview()).cards.find(row => row.condition.action === 'bid');
      assert.partialDeepStrictEqual(card, {support: n, independent: n, eligible: n === 3});
      const compare = context => comparisonRequest({context, action: 'bid', cards: [card], forecast: assessment.chosen});
      if (n < 3) assert.throws(() => compare(point));
      else {
        assert.equal(JSON.parse(compare(point).input).context.nextFen, tiers.at(-1).to);
        assert.throws(() => compare({...point, nextFen: tiers[0].to}));
      }
    }
  });

  test(company + ' 未选择自主调控时四种旧模式的策略记录均保持原结构', async t => {
    const f = notebook(t);
    for (const [n, mode] of ['continuous', 'manual', 'first', 'shadow'].entries()) {
      const round = f.open(n, mode, false);
      const reply = {text: '{"candidateId":"C0"}', assessment: {...assessment, chosen: assessment.hold}};
      const {strategy} = roomJudgment(round.plan, reply);
      const trace = strategyRecord({...strategy, proposalId: round.proposalId});
      assert.equal(Object.hasOwn(trace.strategy, 'autonomous'), false);
      const decision = round.begin();
      decision.primary(reply, {action: 'hold', ...trace});
      await decision.compare({action: 'hold', edition: 'mixed', signal: t.signal});
      decision.record({...trace, action: 'hold', edition: 'mixed', phase: 'hold', reason: '维持'});
      round.archive();
      const {decisions: [row]} = await round.detail();
      assert.deepEqual(row.strategy, {proposalId: round.proposalId, mode, state: mode === 'shadow' ? 'shadow' : 'hold',
        candidate: {id: 'C0', action: 'hold'}});
    }
  });

  test(company + ' 整场拒绝越界编号、改写目标和无效预测，影子与经验复核拦截均无执行样本', async t => {
    const f = notebook(t);
    for (const [n, mode] of ['shadow', 'continuous'].entries()) {
      const round = f.open(n, mode, true);
      const candidate = round.choices.find(row => row.action === 'bid' && row.to > row.from);
      assert.ok(candidate);
      const candidateId = candidate.id;
      for (const text of [JSON.stringify({candidateId: 'C99999'}), JSON.stringify({candidateId, bidFen: candidate.to + 1}),
        JSON.stringify({candidateId, index: 1}), '{"candidateId":"C0","candidateId":"C1"}']) {
        assert.throws(() => roomJudgment(round.plan, {text, assessment}), InvalidRoomReply);
      }
      assert.throws(() => roomJudgment(round.plan, {text: JSON.stringify({candidateId}),
        assessment: {...assessment, chosen: null}}), InvalidRoomReply);
      assert.deepEqual(round.versionsOfDecision(), []);
      await round.choose(candidate, mode === 'continuous');
      round.archive();
      const {decisions: [row], points} = await round.detail();
      assert.partialDeepStrictEqual(row, {action: 'hold', phase: 'hold', initialAction: 'bid', initialNextFen: candidate.to,
        requestId: null, pointId: null, strategy: {autonomous: true, mode, state: mode === 'shadow' ? 'shadow' : 'hold'}});
      assert.ok(points.every(point => point.action !== 'bid'));
    }
    assert.ok((await f.overview()).cards.every(card => card.condition.action !== 'bid'));
  });
}
