import assert from 'node:assert/strict';
import {expertSnapshot} from './v382-expert-snapshot.mjs';
import {createHmac} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as drain} from 'node:timers/promises';
import {createChatGPT} from '../orgalpha/src/dashboard/chatgpt.mjs';
import {adManagementBasis} from '../orgalpha/src/orgalpha/ad-management.mjs';
import {updateAccount} from '../orgalpha/src/orgalpha/center.mjs';
import {roomGroups, visibleRooms} from '../orgalpha/src/orgalpha/center-rooms.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createAnalysisHistory} from '../orgalpha/src/orgalpha/client.mjs';
import {analysisRequest, analysisRequestContent, collectAnalysis, historyIdentity, knowledgeRole,
  loadAnalysisReferences, managedAnalysisReferences, requestAnalysis} from '../orgalpha/src/orgalpha/client-analysis.mjs';
import {creationAnalysis} from '../orgalpha/src/orgalpha/creation-client.mjs';
import {inspectCreation} from '../orgalpha/src/orgalpha/creation-client-policy.mjs';
import {createLearning} from '../orgalpha/src/orgalpha/learning.mjs';
import {createManaged} from '../orgalpha/src/orgalpha/managed.mjs';
import {createOperations} from '../orgalpha/src/orgalpha/operations.mjs';
import {orderSettings} from '../orgalpha/src/orgalpha/order-settings.mjs';
import {createOrderResolver} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createPersonal} from '../orgalpha/src/orgalpha/personal.mjs';
import {createSafety} from '../orgalpha/src/orgalpha/safety.mjs';
import {accounting} from '../orgalpha/src/orgalpha/server-orders.mjs';
import {orgalphaAppId} from '../orgalpha/src/orgalpha/spi-protocol.mjs';
import {initialPolicy, scopeOf} from '../orgalpha/src/orgalpha/team-policy.mjs';
import {createLoopbackWriter} from '../orgalpha/src/orgalpha/writer.mjs';

const day = '2026-12-22', at = Date.parse(day + 'T10:15:00+08:00'), now = () => at;
const roomId = '38123001', anchorId = '38123002', awemeId = 'ad_scope_381', device = 'local';
const ids = ['38123003', '38123004'], [accountId] = ids, adId = '38123005';
const goal = {roomId, targetCostFen: 1000, targetOrders: 20, model: 'local-ad-scope'};
const targets = {targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders};
const version = 'e'.repeat(64), token = 'd'.repeat(16), scope = 'a'.repeat(64);

async function workspace(t, accountIds, paid, configured) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  store.directory(accountIds.map(accountId => ({accountId, name: null})), at);
  for (const [i, account] of store.accounts().entries()) {
    const id = String(Number(adId) + i);
    updateAccount(store, account, 'awemes', [{awemeId, name: '归因测试'}], at, day);
    updateAccount(store, account, 'cost', 1600, at, day);
    updateAccount(store, account, 'rooms', [{roomId, awemeId, anchorId, status: 'LIVING', endedAt: null,
      startedAt: at - 900000, reportedSpendFen: 1600, reportedPaid: paid}], at, day, false);
    const ad = {id, projectId: id, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 20000,
      bidFen: 1200, bidField: 'cpa_bid', spendFen: 800, paid, shows: 100, clicks: 6};
    updateAccount(store, account, 'detail', {standard: [ad], marketing: [], tasks: [], materials: [], partial: false}, at, day);
    store.save(account, 0);
  }
  const groups = roomGroups(store.accounts(), at, {});
  const [room] = visibleRooms(store, groups, new Set(accountIds), {}, at, false);
  const settings = orderSettings(db, 'room');
  if (configured) settings.dispatch({action: 'save', mode: 'auto', ...configured}, {id: device}, true, at);
  createOrderResolver().apply(room, {...settings.read(), ordersEnabled: false}, at, false);
  delete room.adSamples;
  assert.partialDeepStrictEqual(room, {partial: true, dataIssue: 'binding', adEligible: true, orderCount: null,
    ordersAt: null, costBasis: null, sessionSpendFen: 1600, orderAnalysis: {source: 'ad', scope: 'room',
      covered: accountIds.length, total: accountIds.length, spendFen: 1600, count: paid, costFen: paid ? 800 : null}});
  const accounts = store.accounts().map(({accountId, data}) => ({accountId, awemes: data.awemes.rows,
    detail: store.detail(accountId), costFen: data.cost.value, costAt: data.cost.at, detailAt: data.detail.at,
    stale: false, detailPartial: false, detailOmitted: false}));
  const view = {company: 'orgalpha', version: '2.0', asOf: at, controlAccountIds: accountIds, accounts, rooms: [room],
    health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled: false, safetyEnabled: true,
      knowledgeAccountIds: accountIds, knowledge: {read: true, local: true, admin: true, revision: 'b'.repeat(64)},
      expert: expertSnapshot('orgalpha', version, room, [
        {code: 'cost', level: 'risk', stage: 'opening', condition: 'positive', token},
        {code: 'delay', level: 'check', stage: 'opening', condition: 'zero', token: 'c'.repeat(16)}], accountIds)}};
  assert.partialDeepStrictEqual(adManagementBasis(view, room, at), {roomOnly: accountIds.length > 1, count: paid});
  const identity = accounting.learningIdentity({principal: device, room, at});
  assert.ok(identity);
  const value = createHmac('sha256', scope).update(JSON.stringify(identity)).digest('hex');
  Object.defineProperty(room, 'learningKey', {value});
  function readState() {
    const copy = structuredClone(view);
    Object.defineProperty(copy.rooms[0], 'learningKey', {value});
    return copy;
  }
  const learning = createLearning({db, now, scope, demo: false});
  learning.observe(view);
  const request = body => learning.request(body, {view, signal: t.signal});
  const {settings: [{roomToken, updatedAt}]} = await request({action: 'overview'});
  await request({action: 'settings', roomId, roomToken, updatedAt, history: true});
  return {db, view, room, store, learning, readState};
}

async function offline(t) {
  const directory = await mkdtemp(join(tmpdir(), 'v381-ad-scope-'));
  const chat = createChatGPT({directory, now});
  t.after(async () => { chat.close(); await rm(directory, {recursive: true, force: true}); });
  return chat;
}

function checkRequest({input, instructions}, level) {
  const {专家复核项: items, ...data} = JSON.parse(input);
  if (!level) {
    assert.equal(items, undefined);
    assert.doesNotMatch(instructions, /expertUse/u);
    return data;
  }
  assert.equal(items?.length, 1);
  assert.equal(items[0].level, level);
  assert.match(items[0].核对, /广告归因/u);
  assert.match(instructions, /expertUse/u);
  for (const value of [...ids, roomId, anchorId, awemeId, adId, version, token, 'c'.repeat(16), '归因测试', '企业实单']) {
    assert.ok(!input.includes(value), value);
  }
  return data;
}

for (const periodic of [false, true]) {
  test('企业甲' + (periodic ? '定时' : '普通') + '分析在实单未绑定时按整场零付费命中，跨户须另授权', async t => {
    const chat = await offline(t);
    for (const crossAccount of [true, false]) {
      const {db, learning, view, readState} = await workspace(t, ids, 0, null);
      const history = createAnalysisHistory();
      assert.ok(history.authorize(knowledgeRole(view)));
      const request = analysisRequest({roomId, accountIds: ids, model: goal.model, history: true, crossAccount,
        goal: periodic ? '目标广告归因付费成本 10.00 元/次，目标广告归因付费次数 20 次。' : ''});
      const calls = [];
      async function submitAnalysis(input, signal, prepared) {
        const evidence = prepared ?? await collectAnalysis(readState, input, signal, now);
        const ticket = history.begin(learning, {room: evidence.learningRoom(), accountId: null, model: input.model,
          edition: 'room', paired: !!evidence.sample.paired, input: evidence.input, history: input.history === true,
          crossAccount: input.crossAccount === true});
        assert.ok(ticket);
        const joined = await loadAnalysisReferences(null, evidence, ticket, signal, history.readSignal, input);
        if (joined.checkReviews) ticket.checkReferences();
        const content = analysisRequestContent(joined, ticket, readState);
        await content.beforeSend(signal);
        const result = requestAnalysis(chat, input.model, joined, signal, ticket, readState);
        calls.push({content, result});
        return result;
      }
      if (periodic) {
        const personal = createPersonal({db, scope, now, readState, lifetime: t.signal, submitAnalysis,
          authorizeHistory: (state, input) => ({identity: historyIdentity(state, input, at), access: history.readSignal})});
        try {
          await personal.dispatch({...request, action: 'start', durationMinutes: 10}, t.signal);
          await drain();
        } finally { await personal.close(); }
      } else await assert.rejects(submitAnalysis(request, t.signal), {status: 401});
      assert.equal(calls.length, 1);
      if (periodic) await assert.rejects(calls[0].result, {status: 401});
      const data = checkRequest(calls[0].content, crossAccount && 'check');
      if (crossAccount) {
        view.rooms[0].adEligible = false;
        await assert.rejects(calls[0].content.beforeSend(t.signal), {status: 409});
      }
      assert.partialDeepStrictEqual(data.orderAnalysis, {source: 'ad', scope: 'room', spendFen: 1600, count: 0, costFen: null});
    }
  });
}

for (const whole of [false, true]) {
  test('企业甲' + (whole ? '整场' : '单户') + '托管在归因目标均空时按授权目标取专家项，缺一项、冲突或未允许跨户时不取', async t => {
    const chat = await offline(t);
    for (const [crossAccount, configured, allowed] of [
      [true, targets, true], [false, targets, false], [true, null, true], [false, null, false],
      [true, {...targets, targetCostFen: null}, false], [true, {...targets, targetCount: null}, false],
      [true, {...targets, targetCostFen: goal.targetCostFen + 1}, false], [true, {...targets, targetCount: goal.targetOrders + 1}, false],
    ]) {
      const {db, view, learning, store, readState} = await workspace(t, ids, 2, configured);
      const limit = {deviceId: device, principal: device, maxViewIds: ids, maxControlIds: ids, deviceExpiresAt: null};
      const rights = scopeOf(limit, initialPolicy(limit, false), new Map());
      const scopeFor = key => key === device && {...rights, operatorId: device};
      const safety = createSafety({db, now, snapshot: readState, readDetail: store.detail, scopeFor});
      const write = createLoopbackWriter({appId: orgalphaAppId, now, port: 1, socketPath: '/dev/null/unused.sock'});
      const ops = createOperations({db, now, snapshot: readState, readDetail: store.detail, safety, write,
        refresh: store.detail, controlIdsFor: () => rights.controlAccountIds});
      const calls = [];
      const manager = createManaged({now, readState, lifetime: t.signal,
        learning: {...learning, managedReferences: options => managedAnalysisReferences({...options, now})},
        async send(body, signal) {
          signal.throwIfAborted();
          if (body.action === 'workspace') return {ok: true, data: await safety.dispatch(device, body.request)};
          assert.ok(['claimManaged', 'releaseManaged'].includes(body.action));
          return ops.dispatch(device, body);
        },
        async chat(request) {
          await request.beforeSend(request.signal);
          const result = chat.analyze(request);
          calls.push({request, result});
          return result;
        }});
      try {
        const selection = whole ? {accountIds: view.controlAccountIds} : {accountId, durationMinutes: 10, maxActions: 1,
          targets: [{id: adId, edition: 'standard', pause: true, enable: false}]};
        await manager.dispatch({action: 'start', ...goal, ...selection, history: true, crossAccount}, t.signal);
        await drain();
        const {sessions: [session]} = await manager.dispatch({action: 'status'}, t.signal);
        assert.equal(calls.length, 1, session.message);
        assert.equal(session.state, 'error', session.message);
        await assert.rejects(calls[0].result, {status: 401});
        const data = checkRequest(calls[0].request, allowed && 'risk');
        assert.partialDeepStrictEqual(data, {本场消耗分: 1600, 本场归因付费次数: 2,
          目标付费成本分: goal.targetCostFen, 目标付费次数: goal.targetOrders});
        assert.equal(db.prepare('SELECT count(*) n FROM td_control_receipt WHERE sentAt IS NOT NULL').get().n, 0);
      } finally {
        await manager.close();
        await ops.close();
        await safety.close();
      }
    }
  });
}

test('企业甲独立创建在单户整场归因下命中，多户无跨户授权不取，零付费仍不能创建', async t => {
  const grant = {...goal, accountId, awemeId, edition: 'standard', budgetFen: 20000, bidFen: 1200};
  for (const accountIds of [[accountId], ids]) {
    const {view, room, learning} = await workspace(t, accountIds, 2, targets);
    const {input} = inspectCreation(view, grant, at);
    const ticket = learning.begin({kind: 'creation', ...grant, room, input});
    assert.ok(ticket);
    const analysis = creationAnalysis({view, room, ticket, input, at});
    analysis.check(view);
    const data = checkRequest(analysis, accountIds.length === 1 && 'risk');
    assert.deepEqual(data, JSON.parse(input));
    assert.equal(data.已授权模板[0].发布时开启, false);
    if (analysis.referenced) {
      view.health.knowledge.read = false;
      assert.throws(() => analysis.check(view), {status: 409});
    }
  }
  const {view} = await workspace(t, [accountId], 0, targets);
  assert.throws(() => inspectCreation(view, grant, at), {status: 409});
});
