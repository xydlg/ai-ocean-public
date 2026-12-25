import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createSessionArchive} from '../orgalpha/src/orgalpha/archive.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {managedAnalysisReferences} from '../orgalpha/src/orgalpha/client-analysis.mjs';
import {controlStore} from '../orgalpha/src/orgalpha/control-store.mjs';
import {createKnowledgeCenter} from '../orgalpha/src/orgalpha/knowledge-center.mjs';
import {createLearning} from '../orgalpha/src/orgalpha/learning.mjs';
import {createLearningStore} from '../orgalpha/src/orgalpha/learning-store.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {roomPlan} from '../orgalpha/src/orgalpha/room-plan.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {normalizeDevices} from '../orgalpha/src/orgalpha/server-config.mjs';
import {createTeam} from '../orgalpha/src/orgalpha/team.mjs';

const minute = 60_000, day = 1440 * minute, start = Date.parse('2026-12-22T12:00:00+08:00');
const company = 'orgalpha', roomId = '38511001', anchorId = '38511002', awemeId = 'offline_385', accountIds = ['38511003'];
const scope = 'a'.repeat(64), goal = {targetCostFen: 1200, targetOrders: 30};
const grant = {action: 'start', roomId, accountIds, ...goal, history: true, model: 'offline-385'};

function snapshot(id, startedAt, paid, endedAt) {
  const at = endedAt ? endedAt + 16 * minute : startedAt + 20 * minute;
  const [accountId] = accountIds, fen = 3000;
  const room = {company, roomId: id, anchorId, awemeId, accountIds, status: endedAt ? 'END' : 'LIVING',
    adEligible: true, partial: true, dataIssue: 'binding', startedAt, endedAt, observedAt: at,
    spendByAccount: [{accountId, at, fen}], adSamples: [{accountId, at, fen, paid}]};
  room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'auto', adScope: 'account', ordersEnabled: false}, at);
  delete room.adSamples;
  assert.partialDeepStrictEqual(room.orderAnalysis, {scope: 'room', source: 'ad', targetCostFen: null, targetCount: null});
  const ad = {id: '38511004', projectId: '38511004', awemeId, enabled: true, spendFen: fen, paid, shows: 100, clicks: 7,
    budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50_000, bidFen: 1400, bidField: 'cpa_bid'};
  const accounts = [{accountId, name: null, awemes: [{awemeId}], detailAt: at, costAt: at, costFen: fen, stale: false, detailPartial: false,
    detailOmitted: false, detail: {standard: [ad], marketing: [], tasks: [], materials: [], partial: false}}];
  return {company, version: '2.0', asOf: at, accounts, controlAccountIds: accountIds, rooms: [room],
    health: {directoryReady: true, directoryAt: at, ordersEnabled: false, safetyEnabled: true}};
}

async function workspace(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const view = snapshot(roomId, start, 3, null), [room] = view.rooms;
  let at = start - 6 * day;
  const now = () => at;
  createCenterStore(db).directory(view.accounts, at);
  controlStore(db);
  createActivityStore(db);
  const names = {[awemeId]: '本地主播'};
  const roster = createRoster({db, now, orderNames: names, anchorLabels: names});
  createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const archive = createAdArchive(db);
  const collection = new Set(accountIds);
  const team = createTeam({db, now, collection, label: roster.label});
  const devices = normalizeDevices([{id: 'local', accountIds, tokenHash: randomBytes(32).toString('hex')}], false);
  team.configure(devices, ['local'], null, []);
  const device = team.byId('local');
  const center = createKnowledgeCenter({db, now, team, roster});
  for (let i = 0; i < 10; i++) {
    const opened = start - (5 - Math.floor(i / 2)) * day + i % 2 * 40 * minute;
    const past = snapshot(String(38511200 + i), opened, i % 2 ? 4 : 3, opened + 30 * minute);
    at = past.asOf;
    archive.record(past.rooms, at);
    center.record(past);
  }
  at = view.asOf;
  const {admin, read, revision, knowledgeAccountIds} = center.describe(device, collection, accountIds);
  Object.assign(view.health, {knowledge: {admin, read, revision, local: true}, knowledgeAccountIds});
  const sync = {async request(request, current, signal) {
    signal.throwIfAborted();
    return center.dispatch({request, grant: device, scope: collection, allowedIds: current.controlAccountIds,
      ready: true, summary: () => current});
  }};
  const learning = createLearning({db, now, scope, demo: false});
  const store = createLearningStore({db, scope});
  const options = {view, signal: t.signal};
  async function history(enabled) {
    const {settings: [{roomToken, updatedAt}]} = await learning.request({action: 'overview'}, options);
    await learning.request({action: 'settings', roomId, roomToken, updatedAt, history: enabled}, options);
  }
  await history(true);
  const plan = roomPlan(view, grant, at, []);
  const begin = values => learning.begin({...grant, room, kind: 'managed', accountId: null, edition: 'mixed', input: plan.input, ...values});
  const ticket = begin();
  const request = current => managedAnalysisReferences({sync, ...options, now, room, ticket, grant: current,
    input: ticket.managedInput, instructions: ticket.instructions(plan.instructions)});
  function observe(targetCostFen, targetCount) {
    at += minute;
    const latest = structuredClone(view);
    latest.asOf = latest.health.directoryAt = latest.rooms[0].observedAt = at;
    latest.rooms[0].spendByAccount[0].at = at;
    Object.assign(latest.rooms[0].orderAnalysis, {through: at, targetCostFen, targetCount});
    learning.observe(latest);
  }
  return {view, room, history, learning, store, ticket, begin, request, observe};
}

test('企业甲托管在归因目标均空时引用同口径的真实归档，托管目标不写回归因读数', async t => {
  const {room, store, ticket, request} = await workspace(t);
  const reference = await request(grant);
  assert.ok(reference?.count > 0);
  const data = JSON.parse(reference.input);
  assert.equal(data.经验归纳.length, reference.count);
  assert.partialDeepStrictEqual(data, {目标付费成本分: goal.targetCostFen, 目标付费次数: goal.targetOrders});
  assert.partialDeepStrictEqual(room.orderAnalysis, {targetCostFen: null, targetCount: null});
  assert.partialDeepStrictEqual(store.get('annotation', roomId), {...goal, goalSource: 'managed'});
  ticket.checkReferences();
  for (const change of [{model: 'other'}, {model: undefined}, {history: false}, {crossAccount: true},
    {targetCostFen: 1199}, {targetOrders: 29}, {targetOrders: null}, {targetCostFen: 0}]) {
    assert.equal(await request({...grant, ...change}), undefined);
  }
});

test('企业甲托管在模型、授权目标、归因目标、读数、权限或历史开关改变后拒用原参考', async t => {
  const {view, history, ticket, request} = await workspace(t);
  for (const change of [{model: 'other'}, {model: undefined}, {targetOrders: 20}, {targetCostFen: 900}, {history: false}]) {
    const active = {...grant};
    const reference = await request(active);
    reference.check(view);
    Object.assign(active, change);
    assert.throws(() => reference.check(view), {status: 409});
  }
  const reference = await request(grant);
  for (const change of [{targetCount: 30, targetCostFen: 1200}, {targetCount: 30}, {targetCostFen: 900}, {count: 2, costFen: 1500}]) {
    const latest = structuredClone(view);
    Object.assign(latest.rooms[0].orderAnalysis, change);
    assert.throws(() => reference.check(latest), {status: 409});
  }
  assert.throws(() => reference.check({...view, controlAccountIds: []}), {status: 409});
  await history(false);
  assert.throws(ticket.checkReferences, {status: 409});
  assert.throws(() => reference.check(view), {status: 409});
  await history(true);
  assert.throws(ticket.checkReferences, {status: 409});
  assert.throws(() => reference.check(view), {status: 409});
});

test('企业甲托管不接受无效目标或模型，学习目标改回原值也要按新版本重新判断', async t => {
  const {learning, ticket, begin} = await workspace(t);
  for (const change of [{targetCostFen: null}, {targetOrders: 0}, {targetOrders: 2.5}, {targetCostFen: Number.MAX_SAFE_INTEGER},
    {model: undefined}, {model: 'invalid model'}]) {
    assert.equal(begin(change), undefined);
  }
  ticket.checkReferences();
  learning.saveGoal(roomId, {...goal, targetOrders: 20});
  assert.throws(ticket.checkReferences, {status: 409});
  learning.saveGoal(roomId, goal);
  assert.throws(ticket.checkReferences, {status: 409});
  begin().checkReferences();
});

test('企业甲托管允许同口径新采样，归因目标从空白改为匹配后再清空仍须重新判断', async t => {
  const {ticket, observe} = await workspace(t);
  observe(null, null);
  ticket.checkReferences();
  observe(goal.targetCostFen, goal.targetOrders);
  assert.throws(ticket.checkReferences, {status: 409});
  observe(null, null);
  assert.throws(ticket.checkReferences, {status: 409});
});
