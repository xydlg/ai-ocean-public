import assert from 'node:assert/strict';
import {expertSnapshot} from './v382-expert-snapshot.mjs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as drain} from 'node:timers/promises';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const accountIds = ['81712001', '81712002'], [accountId] = accountIds;
const roomId = '81712003', anchorId = '81712004', awemeId = 'managed_expert', device = 'local';
const at = Date.parse('2026-12-20T11:30:00+08:00'), now = () => at;
const goal = {roomId, model: 'local-sqlite', targetCostFen: 1000, targetOrders: 100};
const version = 'ac'.repeat(32), source = 'ab'.repeat(8);
const policyVersion = 'b'.repeat(64), settingsVersion = 'd'.repeat(64);
const caps = {maxIncreaseFen: 5000, maxRoomIncreaseFen: 10000, maxAccountIncreaseFen: 10000};
const growth = {mode: 'shadow', ...caps, policyVersion, settingsVersion, maxRoomSpendFen: 90000,
  maxAccountRiskFen: 60000, expiresAt: at + 1800000, allowBid: false, allowRate: false, allowEnable: false};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const td = company === 'orgbravo';
  const {createDeskOperations} = await load('desk-ops');
  const {createLearning} = await load('learning');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createLoopbackWriter} = await load('writer');
  const {managedAmounts} = await load('managed-amounts');
  const {managedAnalysisReferences} = await load('client-analysis');
  const {expertEvents, clearExpertEvents} = await load('expert-audit');
  const spi = await load('spi-protocol');

  function state() {
    const room = {company, roomId, anchorId, awemeId, accountIds, learningKey: 'a'.repeat(64), partial: !td,
      startedAt: at - 1200000, endedAt: null, status: 'LIVING', observedAt: at, anchorName: '本场主播',
      spendByAccount: accountIds.map((accountId, i) => ({accountId, at, fen: td && i ? 0 : 1200}))};
    if (td) Object.assign(room, {ordersAt: at, orderCount: 2, sessionSpendFen: 1200,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      costBasis: {firstAt: at, through: at, spendFen: 1200, orderCount: 2, unmatchedSpendFen: 0}});
    else {
      room.adEligible = true;
      room.adSamples = room.spendByAccount.map(row => ({...row, paid: 2}));
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', ordersEnabled: false,
        targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
      room.adAttribution = room.orderAnalysis.adAttribution;
      delete room.adSamples;
    }
    const accounts = accountIds.map((accountId, i) => {
      const id = '8171201' + i;
      const ad = {id, projectId: id, awemeId, enabled: true, spendFen: 800, paid: 2, shows: 80, clicks: 4,
        budgetMode: 'BUDGET_MODE_DAY', budgetFen: 20000, bidFen: 1200, bidField: 'cpa_bid'};
      return {accountId, awemes: [{awemeId, name: room.anchorName}], detailAt: at, costAt: at, costFen: 1200,
        stale: false, detailPartial: false, detailOmitted: false,
        detail: {standard: [ad], marketing: [], tasks: [], materials: [], partial: false}};
    });
    return {company, asOf: at, version: '2.0', rooms: [room], accounts, controlAccountIds: accountIds,
      health: {directoryReady: true, directoryAt: at, ordersEnabled: td, safetyEnabled: true,
        directory: {accounts: 2, rooms: 2, awemes: 2}, knowledgeAccountIds: accountIds,
        knowledge: {admin: true, local: true, read: true, revision: 'c'.repeat(64)},
        expert: expertSnapshot(company, version, room, [{code: 'cost', stage: 'any', condition: 'positive', level: 'risk', token: source}], accountIds)}};
  }

  async function run(t, mode, variant) {
    clearExpertEvents();
    const db = new DatabaseSync(':memory:');
    const view = state(), snapshot = () => view;
    if (variant === 'unconfirmed') view.rooms[0].spendCoverage = 'unknown';
    const learning = createLearning({db, now, scope: 'f'.repeat(64), demo: false});
    const limit = {deviceId: device, principal: device, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const rights = scopeOf(limit, initialPolicy(limit, false), new Map());
    const scopeFor = key => key === device && {...rights, operatorId: device};
    const readDetail = key => view.accounts.find(row => row.accountId === key).detail;
    const projectPolicy = {policyVersion, settingsVersion, actions: ['enable', 'disable', 'budgetFen', 'bidFen'],
      maxBudgetFen: 80000, maxBidFen: 2000};
    const safety = createSafety({db, now, snapshot, readDetail, scopeFor, projectPolicy: mode === 'strategy' ? projectPolicy : undefined});
    if (mode === 'strategy') view.health.managedPolicy = managedAmounts(db, projectPolicy, null).project(view, device);
    const write = createLoopbackWriter({appId: spi[company + 'AppId'], now, port: 1, socketPath: '/dev/null/unused.sock'});
    const ops = createOperations({db, now, snapshot, readDetail, safety, write, refresh: readDetail,
      controlIdsFor: () => rights.controlAccountIds});
    const grant = {action: 'start', ...goal, ...(td ? {} : {history: true, crossAccount: variant !== 'no-cross'}),
      ...(mode === 'single' ? {accountId, targets: [{id: '81712010', edition: 'standard', enable: false, pause: true}],
        maxActions: 1, durationMinutes: 10} : {accountIds}), ...(mode === 'strategy' && {growth})};
    const calls = [], reads = [], commands = [];
    const evaluate = db.prepare(`SELECT CASE WHEN json_type(?1,'$.本轮候选')='array'
      THEN json_object('candidateId',json_extract(?1,'$.本轮候选[0].id'))
      WHEN json_extract(?1,'$.本场消耗分') >= ?2 THEN json_object('action','pause','index',1)
      ELSE json_object('action','hold') END AS text,
      json_extract(?1,'$.专家复核项[0].token') AS token`);
    const manager = createDeskOperations({now, lifetime: t.signal,
      learning: {...learning, managedReferences: args => managedAnalysisReferences({...args, now})},
      readState(scope) {
        reads.push(scope);
        if (variant === 'revoked' && calls.length) view.health.expert = {...view.health.expert, version: 'e'.repeat(64)};
        return structuredClone(view);
      },
      async send(body, signal) {
        signal.throwIfAborted();
        if (body.action === 'workspace') return {ok: true, data: await safety.dispatch(device, body.request)};
        commands.push(body.action);
        assert.notEqual(body.action, 'commit');
        const result = await ops.dispatch(device, body);
        if (body.action === 'prepare' && variant === 'submit') delete view.health.expert;
        return result;
      },
      async chat({input, instructions, beforeSend, signal}) {
        await beforeSend(signal);
        calls.push({input, instructions});
        const {text, token} = evaluate.get({'?1': input, '?2': variant === 'submit' ? 1000 : 90000});
        return {text, ...(/assessment/u.test(instructions) && {assessment: {reason: 'insufficient', hold: null, chosen: null, review: 'data'}}),
          ...(token && variant !== 'missing' && {expertUse: [{token, status: 'used', basis: 'cost'}]}),
          ...(variant === 'invalid' && {budgetFen: 50000})};
      }});
    try {
      learning.observe(view);
      const options = {view, signal: t.signal};
      const {settings: [{updatedAt, roomToken}]} = await learning.request({action: 'overview'}, options);
      await learning.request({action: 'settings', roomId, roomToken, updatedAt, history: variant !== 'disabled', trial: variant === 'trial'}, options);
      if (variant === 'partial') view.controlAccountIds = [accountId];
      if (variant === 'empty') delete view.health.expert;
      if (variant === 'local') view.health.knowledge = {...view.health.knowledge, admin: false, local: false};
      if (variant === 'goal') grant.targetOrders++;
      await manager.managed(grant, t.signal);
      await drain();
      const {sessions: [row]} = await manager.managed({action: 'status'}, t.signal);
      assert.equal(calls.length, 1, row.message);
      assert.equal(db.prepare('SELECT count(*) n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n, 0);
      assert.ok(!commands.includes('commit'));
      return {...calls[0], reads, row, commands, ...expertEvents()};
    } finally {
      await manager.close();
      await ops.close();
      await safety.close();
      db.close();
      clearExpertEvents();
    }
  }

  for (const mode of ['single', 'room', 'strategy']) {
    test(company + ' ' + mode + ' 无投手参考也可独立命中，原请求次数不变，动作与评估照常校验', async t => {
      const original = await run(t, mode, 'empty');
      const result = await run(t, mode, 'normal');
      assert.equal(result.row.state, 'running', result.row.message);
      assert.match(result.row.message, /维持|影子/u);
      assert.deepEqual(result.reads, original.reads);
      const {专家复核项: [item], ...rest} = JSON.parse(result.input);
      assert.deepEqual(rest, JSON.parse(original.input));
      assert.ok(result.instructions.startsWith(original.instructions.replace('外层仅含 text 和 assessment。', '外层仅含 text、assessment 和 expertUse。')));
      assert.match(result.instructions, /expertUse/u);
      for (const key of [roomId, ...accountIds, source, version, awemeId]) assert.ok(!result.input.includes(key));
      assert.equal(result.events.length, 1);
      const [event] = result.events;
      assert.deepEqual([event.kind, event.phase, event.action], ['managed', 'returned', 'hold']);
      assert.deepEqual(event.usage.items.map(row => [row.token, row.status, row.basis]), [[item.token, 'used', 'cost']]);
      const invalid = await run(t, mode, 'invalid');
      assert.equal(invalid.row.state, 'error');
      assert.equal(invalid.events[0].phase, 'failed');
    });
  }
  test(company + ' 历史关闭、试验未分组、权限不足、消耗覆盖未确认或目标不一致时均不附带专家经验', async t => {
    for (const variant of ['disabled', 'trial', 'partial', 'local', ...(td ? ['unconfirmed'] : ['no-cross', 'goal'])]) {
      const result = await run(t, 'single', variant);
      assert.equal(result.row.state, 'running', result.row.message);
      assert.equal(JSON.parse(result.input).专家复核项, undefined, variant);
      assert.deepEqual(result.events, []);
    }
  });
  test(company + ' 真实调控预备后撤回专家经验，提交前再次核对并取消预备', async t => {
    const result = await run(t, 'single', 'submit');
    assert.equal(result.row.state, 'error', result.row.message);
    assert.deepEqual(result.commands, ['claimManaged', 'prepare', 'cancel', 'releaseManaged'], result.row.message);
    assert.match(result.row.message, /专家经验/u);
    assert.equal(result.events[0].phase, 'failed');
  });
  test(company + ' 漏反馈只记未知，复核时版本变化中止本轮', async t => {
    const missing = await run(t, 'room', 'missing');
    assert.equal(missing.events[0].usage.items[0].status, 'unknown');
    const revoked = await run(t, 'single', 'revoked');
    assert.equal(revoked.row.state, 'error');
    assert.match(revoked.row.message, /专家经验/u);
    assert.equal(revoked.events[0].phase, 'failed');
  });
}
