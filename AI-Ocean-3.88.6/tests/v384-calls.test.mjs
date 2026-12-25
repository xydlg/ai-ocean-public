import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as drain} from 'node:timers/promises';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {expertSnapshot} from './v382-expert-snapshot.mjs';

const at = Date.UTC(2026, 11, 22, 4), now = () => at;
const roomId = '384120000031', accountId = '384120000032', anchorId = '384120000033', id = '384120000034';
const accountIds = [accountId], awemeId = 'calls384', model = 'offline', scope = '4'.repeat(64);
const goal = {targetCostFen: 1000, targetOrders: 20};
const rule = {code: 'cost', token: 'b'.repeat(16), level: 'risk', stage: 'opening', condition: 'positive'};
const version = 'c'.repeat(64), assessment = {reason: 'risk', hold: null, chosen: null, review: 'next'};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const td = company === 'orgbravo';
  const {createLearning} = await load('learning');
  const {createExpertCall} = await load('expert-call');
  const {expertAuditAccess, expertEvents} = await load('expert-audit');
  const {createTeam} = await load('team');
  const {createRoster} = await load('roster');
  const {createCenterStore} = await load('center-store');
  const {createSessionArchive} = await load('archive');
  const {createKnowledgeCenter} = await load('knowledge-center');
  const {normalizeDevices} = await load('server-config');
  const {analysisRequest, analysisRequestContent, authorizeAnalysisResult, buildAnalysis, formatAnalysis,
    loadAnalysisReferences} = await load('client-analysis');
  const {creationAnalysis} = await load('creation-client');
  const {inspectCreation} = await load('creation-client-policy');
  const {openCreationStore} = await load('creation-client-store');
  const {createOperations} = await load('operations');
  const {createManaged} = await load('managed');
  const {createLoopbackWriter} = await load('writer');
  const appId = (await load('spi-protocol'))[company + 'AppId'];
  const {createChatGPT} = await import('../' + company + '/src/dashboard/chatgpt.mjs');
  const {readAnalysis} = await import('../' + company + '/src/dashboard/chatgpt-protocol.mjs');

  async function prepare(t, history, trial, stage) {
    const db = new DatabaseSync(':memory:'), centerDb = new DatabaseSync(':memory:');
    t.after(() => { db.close(); centerDb.close(); });
    const collection = new Set(accountIds);
    createCenterStore(centerDb).directory([{accountId, name: null}], at);
    const roster = createRoster({db: centerDb, now});
    createSessionArchive({db: centerDb, now, orderBinding: roster.orderBinding});
    const team = createTeam({db: centerDb, now, collection, label: roster.label});
    team.configure(normalizeDevices([{id: 'local', accountIds, tokenHash: 'e'.repeat(64)}], false), ['local'], null, []);
    const grant = team.byId('local');
    const center = createKnowledgeCenter({db: centerDb, now, team, roster, collectingLogs: false});
    const {admin, read, revision, knowledgeAccountIds} = center.describe(grant, collection, accountIds);
    const room = {company, roomId, accountIds, anchorId, awemeId, startedAt: at - 900000, observedAt: at,
      status: 'LIVING', endedAt: null, partial: false, learningKey: 'a'.repeat(64),
      spendByAccount: [{accountId, at, fen: 1600}], sessionSpendFen: 1600};
    if (td) Object.assign(room, {ordersAt: at, orderCount: 2,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      costBasis: {firstAt: at, through: at, spendFen: 1600, orderCount: 2, unmatchedSpendFen: 0}});
    else {
      room.adEligible = true;
      room.adSamples = [{accountId, at, fen: 1600, paid: 2}];
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen: goal.targetCostFen,
        targetCount: goal.targetOrders}, at);
      room.adAttribution = room.orderAnalysis.adAttribution;
    }
    const ad = {id, projectId: id, awemeId, enabled: true, spendFen: 1600, paid: 2, shows: 80, clicks: 4,
      budgetMode: 'BUDGET_MODE_DAY', budgetFen: 20000, bidFen: 1200, bidField: 'cpa_bid'};
    const accounts = [{accountId, awemes: [{awemeId}], costAt: at, costFen: 1600, stale: false, detailAt: at,
      detailPartial: false, detailOmitted: false, detail: {partial: false, standard: [ad], tasks: [], marketing: [], materials: []}}];
    const view = {company, version: '2.0', rooms: [room], accounts, asOf: at, controlAccountIds: accountIds,
      health: {directoryAt: at, directoryReady: true, ordersEnabled: td, knowledgeAccountIds,
        knowledge: {admin, read, revision, local: true},
        expert: stage && expertSnapshot(company, version, room, [{...rule, stage}], accountIds)}};
    const learning = createLearning({db, scope, now, demo: false});
    learning.observe(view);
    const request = body => learning.request(body, {view, signal: t.signal});
    const {settings: [{roomToken, updatedAt}]} = await request({action: 'overview'});
    await request({action: 'settings', roomId, roomToken, updatedAt, history, trial});
    const log = learning.openExpertAudit(expertAuditAccess(view));
    const sync = {async request(query, state, signal) {
      signal.throwIfAborted();
      const request = query.action === 'sessionReviews' ? query : {...query, replay: 32};
      return center.dispatch({request, grant, scope: collection, allowedIds: accountIds, ready: true, summary: () => state});
    }};
    return {view, room, db, learning, sync, log};
  }

  function readReply(data) {
    const event = JSON.stringify({type: 'response.output_text.delta', delta: JSON.stringify(data)});
    return readAnalysis(new Response('data: ' + event + '\n\ndata: {"type":"response.completed"}\n\n',
      {headers: {'content-type': 'text/event-stream'}}));
  }

  for (const reason of ['history_off', 'control', 'no_catalog', 'not_eligible', 'no_match', 'referenced', 'reference_changed']) {
    test(company + ' 初判审计 ' + reason + ' 保留原始授权和逐项反馈边界', async t => {
      const stage = reason === 'no_catalog' ? null : reason === 'no_match' ? 'late' : 'opening';
      const {view, room, learning, sync, log} = await prepare(t, reason !== 'history_off', reason === 'control', stage);
      if (reason === 'not_eligible') view.health.knowledgeAccountIds = [];
      const input = analysisRequest({roomId, accountIds, model, history: true});
      const base = buildAnalysis(view, input, at);
      const ticket = learning.begin({...input, kind: 'analysis', room, accountId: null, paired: true,
        edition: 'room', input: base.input});
      assert.ok(ticket);
      const audit = log.run(() => createExpertCall({kind: 'analysis', roomId, ticket, clock: now, history: input.history}));
      const evidence = td ? await loadAnalysisReferences(sync, base, ticket, t.signal, {audit})
        : await loadAnalysisReferences(sync, base, ticket, t.signal, undefined, input, audit);
      const request = analysisRequestContent(evidence, ticket, () => view);
      await request.beforeSend?.(t.signal);
      const sent = JSON.parse(request.input).专家复核项;
      const expected = reason === 'referenced' || reason === 'reference_changed';
      assert.equal(!!sent, expected);
      const raw = await readReply({text: '核对本场数据。', advice: [], assessment,
        ...(sent && {expertUse: [{token: sent[0].token, status: 'used', basis: 'cost'}]})});
      const result = formatAnalysis(evidence, request.input, raw, ticket, audit);
      assert.deepEqual(log.read().events, []);
      if (reason === 'reference_changed') {
        const latest = structuredClone(view);
        latest.health.expert.version = 'd'.repeat(64);
        assert.throws(() => authorizeAnalysisResult(latest, input, evidence, result), {status: 409});
      } else {
        authorizeAnalysisResult(view, input, evidence, result);
        authorizeAnalysisResult(view, input, evidence, result);
      }
      const {events, storage} = log.read();
      assert.equal(storage, 'local');
      assert.equal(events.length, 1);
      const [event] = events;
      assert.partialDeepStrictEqual(event, {kind: 'analysis', model: 'returned', action: 'observe', reason});
      assert.match(event.round, /^[0-9a-f]{16}$/u);
      assert.match(event.room, /^[0-9a-f]{16}$/u);
      if (expected) {
        assert.equal(event.usage.proof, undefined);
        assert.equal(event.usage.items[0].status, reason === 'referenced' ? 'used' : 'unknown');
        assert.equal(event.usage.items[0].source, rule.token);
      } else assert.equal(event.usage, null);
      if (reason === 'reference_changed') assert.partialDeepStrictEqual(event, {phase: 'skipped', outcome: 'blocked'});
      else assert.equal(event.phase, 'returned');
      for (const secret of [roomId, accountId, awemeId, anchorId, raw.text, '专家复核项']) assert.ok(!JSON.stringify(events).includes(secret));
      assert.deepEqual(expertEvents().events, []);
    });
  }

  test(company + ' 创建复核项在请求前撤回，记录拦截且不计送达或采用', async t => {
    const {view, room, learning, log} = await prepare(t, true, false, 'opening');
    const grant = {roomId, accountId, awemeId, edition: 'standard', budgetFen: 20000, bidFen: 1200, model, ...goal};
    const {input} = inspectCreation(view, grant, at);
    const ticket = learning.begin({kind: 'creation', room, input, ...grant});
    const analysis = log.run(() => creationAnalysis({view, room, input, ticket, at, clock: now}));
    assert.equal(analysis.referenced, true);
    const current = structuredClone(view);
    delete current.health.expert;
    assert.throws(() => analysis.check(current), {status: 409});
    analysis.audit('skipped', at);
    const [event] = log.read().events;
    assert.partialDeepStrictEqual(event, {kind: 'creation', phase: 'skipped', outcome: 'blocked',
      reason: 'reference_changed', model: 'not_sent'});
    assert.equal(event.usage.proof, undefined);
    assert.equal(event.usage.items[0].status, 'unknown');
    assert.equal(event.requestTail, undefined);
  });

  test(company + ' 创建回执须按原请求核验，待核与已核实分开记录', async t => {
    const {view, room, learning, log} = await prepare(t, true, false, 'opening');
    const dataDirectory = await mkdtemp(join(await realpath(tmpdir()), 'calls-creation-'));
    t.after(() => rm(dataDirectory, {recursive: true, force: true}));
    const store = openCreationStore({dataDirectory, scope, now});
    t.after(store.close);
    const terms = {roomId, accountId, awemeId, edition: 'standard', templateId: 'local', fingerprint: 'a'.repeat(64),
      budgetFen: 20000, bidFen: 1200};
    for (const state of ['verified', 'pending']) {
      const requestId = state === 'verified' ? '384120000000005' : '384120000000006';
      const grant = {...terms, ...goal, model, requestId, approvedAt: at};
      const {input} = inspectCreation(view, grant, at);
      const ticket = learning.begin({kind: 'creation', room, input, ...grant});
      const analysis = log.run(() => creationAnalysis({view, room, input, ticket, at, clock: now}));
      const [{token}] = JSON.parse(analysis.input).专家复核项;
      analysis.check(view);
      const raw = await readReply({text: '{"action":"create","index":1}', assessment,
        expertUse: [{token, status: 'ignored', basis: 'none'}]});
      assert.equal(analysis.decide(raw), 'create');
      store.begin(grant);
      analysis.audit('decided', at);
      assert.ok(!log.read().events.some(event => event.usage.items[0].token === token));
      store.markPending(grant);
      const row = {ok: true, ...terms, requestId, createdAt: at, sentAt: at, message: '内部明细', state, promotionId: null,
        projectId: id, enabled: state === 'verified' ? false : null, observedAt: state === 'verified' ? at : null};
      assert.throws(() => store.accept({...row, state: 'verified', enabled: true}, grant), {status: 502});
      const receipt = store.accept(row, grant);
      const outcome = receipt.state === 'verified' ? 'verified' : 'unconfirmed';
      analysis.audit(outcome, at, receipt.requestId);
      analysis.audit('failed', at);
      const events = log.read().events.filter(event => event.usage.items[0].token === token);
      assert.equal(events.length, 1);
      const [event] = events;
      assert.partialDeepStrictEqual(event, {kind: 'creation', action: 'create', reason: 'referenced', model: 'returned',
        outcome, requestTail: requestId.slice(-8), phase: outcome === 'verified' ? 'returned' : 'failed'});
      assert.equal(event.usage.items[0].status, 'ignored');
      assert.ok(!JSON.stringify(event).includes(requestId));
    }
  });

  test(company + ' 托管未连接模型时保留候选、无请求凭证且不产生平台操作', {timeout: 5000}, async t => {
    const {view, db, learning, log} = await prepare(t, true, false, 'opening');
    const directory = await mkdtemp(join(await realpath(tmpdir()), 'calls-managed-'));
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => rm(directory, {recursive: true, force: true}));
    const chat = createChatGPT({directory, now});
    cleanup.defer(chat.close);
    const write = createLoopbackWriter({appId, now, port: 1, socketPath: join(directory, 'disabled.sock')});
    const snapshot = () => structuredClone(view);
    const readDetail = key => view.accounts.find(row => row.accountId === key).detail;
    const operations = createOperations({db, now, snapshot, refresh: readDetail, readDetail, write,
      controlIdsFor: () => accountIds});
    cleanup.defer(operations.close);
    const manager = createManaged({now, learning, lifetime: t.signal, chat: chat.analyze, readState: snapshot,
      send: body => operations.dispatch('local', body)});
    cleanup.defer(manager.close);
    await log.run(() => manager.dispatch({action: 'start', ...goal, roomId, accountId, model, maxActions: 1,
      ...(td ? {} : {history: true}), durationMinutes: 10, targets: [{edition: 'standard', id, enable: false, pause: true}]}, t.signal));
    await drain();
    const {sessions: [status]} = await manager.dispatch({action: 'status'}, t.signal);
    assert.equal(status.state, 'error', status.message);
    const {events} = log.read();
    assert.equal(events.length, 1);
    const [event] = events;
    assert.partialDeepStrictEqual(event, {kind: 'managed', reason: 'referenced', model: 'not_sent', phase: 'failed', outcome: 'failed'});
    assert.equal(event.usage.proof, undefined);
    assert.equal(event.usage.items[0].status, 'unknown');
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  });

  const {createSafety} = await load('safety');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {managedAmounts} = await load('managed-amounts');
  const {experimentBatch} = await load('experiment-stats');
  const {createLearningStore} = await load('learning-store');

  async function budgetReview(t, phase, group, reason) {
    const {view, room, db, learning} = await prepare(t, true, false, 'opening');
    const store = createLearningStore({db, scope});
    if (reason === 'history_off') {
      const context = {view, signal: t.signal};
      const {settings: [{roomToken, updatedAt, history}]} = await learning.request({action: 'overview'}, context);
      assert.equal(history, true);
      await learning.request({action: 'settings', roomId, roomToken, updatedAt, history: false}, context);
    }
    if (reason === 'control') {
      const {binding, startedAt} = store.get('session', roomId);
      store.transaction(() => store.append('trial', roomId, {binding, roomId, startedAt, group: 'control'}, at));
    }
    const directory = await mkdtemp(join(await realpath(tmpdir()), 'calls-budget-'));
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => rm(directory, {recursive: true, force: true}));
    const chat = createChatGPT({directory, now});
    cleanup.defer(chat.close);
    const deviceId = 'local';
    const limit = {deviceId, principal: deviceId, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const rights = scopeOf(limit, initialPolicy(limit, false), new Map());
    const versions = {policyVersion: 'a'.repeat(64), settingsVersion: 'd'.repeat(64)};
    const caps = {maxIncreaseFen: 1000, maxRoomIncreaseFen: 2000, maxAccountIncreaseFen: 2000};
    const projectPolicy = {...versions, actions: ['disable', 'budgetFen'], maxBudgetFen: 80_000, maxBidFen: 0,
      managedLimits: {budgetFen: {...caps, maxValueFen: 80_000, maxIncreaseBps: 1000}}};
    const growth = {...versions, ...caps, mode: 'first', trial: phase, expiresAt: at + 1_800_000,
      maxRoomSpendFen: 60_000, maxAccountRiskFen: 40_000, allowBid: false, allowRate: false, allowEnable: false};
    const snapshot = () => structuredClone(view);
    const safety = createSafety({db, now, snapshot, projectPolicy,
      readDetail: key => view.accounts.find(row => row.accountId === key).detail,
      scopeFor: key => key === deviceId && {...rights, operatorId: deviceId}});
    cleanup.defer(safety.close);
    db.prepare('INSERT INTO td_growth_cluster VALUES(?,?,?,?)').run(company, accountId, 'cluster', group);
    if (phase === 'ab') {
      const {batchId, cutoffAt} = experimentBatch(at);
      db.prepare('INSERT INTO td_growth_assignment VALUES(?,?,?,?,?,?,?,?,?,?)').run(company, roomId, room.startedAt, at,
        JSON.stringify(accountIds), goal.targetCostFen, goal.targetOrders, versions.policyVersion, phase, group);
      db.prepare('INSERT INTO td_growth_design VALUES(?,?,?,?,?)').run(company, roomId, batchId, cutoffAt, 'cluster');
    }
    view.health.safetyEnabled = true;
    view.health.managedPolicy = managedAmounts(db, projectPolicy, null).project(view, deviceId);
    if (reason === 'not_eligible') view.health.knowledgeAccountIds = [];
    learning.observe(view);
    const log = learning.openExpertAudit(expertAuditAccess(view));
    const manager = createManaged({now, learning, lifetime: t.signal, chat: chat.analyze, readState: snapshot,
      async send({request}, signal) {
        signal.throwIfAborted();
        return {ok: true, data: await safety.dispatch(deviceId, request)};
      }});
    cleanup.defer(manager.close);
    await log.run(() => manager.dispatch({action: 'start', ...goal, roomId, accountIds, model, growth,
      ...(td ? {} : {history: true})}, t.signal));
    await drain();
    const {sessions: [status]} = await manager.dispatch({action: 'status'}, t.signal);
    assert.deepEqual(status.growthTrial, {phase, group, allowIncrease: phase === 'ab' && group === 'assisted'});
    assert.equal(status.state, 'error', status.message);
    assert.match(status.message, /授权/u);
    const [decision] = store.list('decision', {roomId});
    assert.deepEqual(decision.exposure.growthTrial, status.growthTrial);
    assert.equal(decision.exposure.assignment, reason === 'control' ? 'control' : null);
    assert.equal(decision.exposure.historyEligible, reason !== 'control' && reason !== 'history_off');
    assert.equal(decision.exposure.initial, false);
    assert.equal(decision.exposure.expert, false);
    assert.equal(decision.exposure.history, false);
    assert.equal(decision.exposure.expertCandidate, reason === 'referenced');
    const {events} = log.read();
    assert.equal(events.length, 1, status.message);
    const [event] = events;
    assert.partialDeepStrictEqual(event, {kind: 'managed', reason, model: 'not_sent', phase: 'failed', outcome: 'failed'});
    if (reason === 'referenced') {
      assert.equal(event.usage.version, version);
      assert.deepEqual(event.usage.items.map(({source, code, status}) => [source, code, status]),
        [[rule.token, rule.code, 'unknown']]);
    } else assert.equal(event.usage, null);
    assert.deepEqual(db.prepare('SELECT action FROM td_safety_event ORDER BY seq').all().map(row => row.action),
      ['startRoom', 'modelFault', 'stopRoom']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  }

  for (const phase of ['aa', 'ab']) {
    for (const group of ['control', 'assisted']) {
      test(company + ' 首次预算上调 ' + phase + ' ' + group + ' 同证据命中专家，撤权、关闭历史或经验对照时禁用', async t => {
        for (const reason of ['referenced', 'not_eligible', 'history_off', 'control']) await budgetReview(t, phase, group, reason);
      });
    }
  }
}
