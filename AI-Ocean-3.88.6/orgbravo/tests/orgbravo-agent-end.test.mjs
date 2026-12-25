import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels} from '../scripts/orgbravo-demo-data.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {createAgentStore} from '../src/orgbravo/agent-store.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createCenterStore, dayMs} from '../src/orgbravo/center-store.mjs';
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {createKnowledgeCenter} from '../src/orgbravo/knowledge-center.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {normalizeDevices} from '../src/orgbravo/server-config.mjs';
import {createTeam} from '../src/orgbravo/team.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';

const minute = 60_000;
const {room, pair, stamp} = operatorScenario(Date.parse('2026-12-01T09:00:00+08:00'));
const accounts = demoAccounts.map(({accountId, name, host}) => ({accountId, name, awemes: [host]}));
const all = accounts.map(row => row.accountId);
const end = stamp(15);
const unavailable = status => ({status, through: null, spendFen: null, orders: null, costPerOrderFen: null});
const expected = through => ({status: 'within', through, spendFen: 2000, orders: 2, costPerOrderFen: 1000});

function report(status, through, at, spendFen, orderCount) {
  return {...room, status, endedAt: status === 'END' ? through : null, observedAt: at, ordersAt: at,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    partial: false, sessionSpendFen: spendFen, orderCount,
    spendByAccount: pair.map((accountId, i) => ({accountId, at, fen: i ? 100 : spendFen - 100})),
    costBasis: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: 0}};
}

const closed = (endedAt, at) => report('END', endedAt, at, 3000, 3);

async function fixture(t) {
  const path = await mkdtemp(join(tmpdir(), 'td-agent-end-'));
  const db = openPrivateDb(path, 'orgbravo-v2.sqlite');
  t.after(async () => {
    db.close();
    await rm(path, {recursive: true, force: true});
  });
  const at = stamp(5), scope = new Set(all);
  const state = {company: 'orgbravo', version: '2.0', accounts, rooms: [], asOf: at,
    health: {directoryReady: true, ordersEnabled: true, directoryAt: at,
      directory: {accounts: all.length, rooms: all.length, awemes: all.length}}};
  const now = () => state.asOf;
  createCenterStore(db).directory(demoAccounts, at);
  controlStore(db);
  const roster = createRoster({db, now, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  const archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const team = createTeam({db, now, collection: scope, label: roster.label, requireManagedPolicy: true});
  const device = {id: 'admin', tokenHash: randomBytes(32).toString('hex'), accountIds: all, expiresAt: at + dayMs};
  team.configure(normalizeDevices([device], true), ['admin'], state, []);
  const grant = team.byId('admin');
  const knowledge = createKnowledgeCenter({db, now, team, roster, collectingLogs: false});
  const store = createAgentStore({db, now});
  const dispatch = request => knowledge.dispatch({grant, scope, allowedIds: all, request, summary: () => state, ready: true});
  function record(sample) {
    state.asOf = state.health.directoryAt = sample.observedAt;
    state.rooms = [sample];
    archive.record(state);
    knowledge.record(state);
  }
  record(report('LIVING', at, at, 1000, 1));
  const event = {kind: 'decision', id: randomUUID(), roomId: room.roomId, accountIds: pair, at, model: 'alpha',
    action: 'hold', targetCostFen: 1000, targetOrders: 10, reason: '维持当前投放。'};
  assert.equal(dispatch({action: 'agentSubmit', event}).accepted, true);
  const stored = () => store.find(grant.principal, event.id).outcome;
  const result = () => dispatch({action: 'agentResult', id: event.id}).row.outcome;
  assert.equal(result(), null);
  return {record, stored, result, overview: () => dispatch({action: 'agentOverview'})};
}

test('下播终值在十分钟边界即时核算，满十五分钟才纳入模型统计', async t => {
  const {record, result, overview} = await fixture(t);
  record(closed(end, end));
  assert.deepEqual(result(), expected(end));
  assert.equal(overview().sampleSize, 0);
  record(closed(end, end + 15 * minute));
  assert.deepEqual(result(), expected(end));
  assert.deepEqual(overview().models, [{model: 'alpha', decisions: 1, evaluated: 1, within: 1, over: 0, zero: 0, rooms: 1}]);
});

test('第十二分钟下播时订单未齐，时效内补齐后仍按下播时刻核算', async t => {
  const {record, stored, result} = await fixture(t);
  const last = stamp(17);
  record({...closed(last, last), partial: true, ordersPartial: true, costBasis: null, orderCount: null});
  assert.equal(stored(), null);
  record(closed(last, last + 2 * minute));
  assert.deepEqual(result(), expected(last));
});

for (const [name, endedAt, at] of [
  ['不足十分钟', end - 1, end - 1],
  ['超过十二分钟', stamp(17) + 1, stamp(17) + 1],
  ['终值晚到超过两分钟', end, end + 2 * minute + 1],
]) {
  test(name + '时排除下播终值，成熟后不倒填', async t => {
    const {record, result} = await fixture(t);
    record(closed(endedAt, at));
    assert.deepEqual(result(), unavailable('unknown'));
    record(closed(endedAt, endedAt + 15 * minute));
    assert.deepEqual(result(), unavailable('unknown'));
  });
}

test('分户消耗和实单未能共同证明下播终值，超时后停止等待', async t => {
  const {record, stored, result} = await fixture(t);
  const partial = closed(end, end);
  partial.spendByAccount[1].at = end - 1;
  record(partial);
  assert.equal(stored(), null);
  record({...closed(end, end + minute), costBasis: null});
  assert.equal(stored(), null);
  record({...closed(end, end + 2 * minute + 1), partial: true});
  assert.deepEqual(stored(), unavailable('unknown'));
  record(closed(end, end + 15 * minute));
  assert.deepEqual(result(), unavailable('unknown'));
});

test('下播读数齐全但订单绑定未获归档确认，不能单凭房间读数核算', async t => {
  const {record, stored, result} = await fixture(t);
  const sample = closed(end, end);
  Object.defineProperty(sample, Symbol.for('orgbravo.orderBinding'), {value: '0'.repeat(64)});
  record(sample);
  assert.equal(stored(), null);
  record(closed(end, end + minute));
  assert.deepEqual(result(), expected(end));
});

test('下播回报已标记消耗回退，后续正常读数不能覆盖订正', async t => {
  const {record, stored, result} = await fixture(t);
  record({...closed(end, end), reportRegressed: true});
  assert.deepEqual(stored(), unavailable('corrected'));
  record(closed(end, end + minute));
  assert.deepEqual(result(), unavailable('corrected'));
});

for (const [name, change] of [
  ['主播绑定', {anchorId: '99610000000000000999'}],
  ['开播时间', {startedAt: stamp(1)}],
  ['广告户组', {accountIds: pair.slice(0, 1), spendByAccount: [{accountId: pair[0], at: end, fen: 3000}]}],
]) {
  test('下播时' + name + '变化不能沿用原判断', async t => {
    const {record, stored} = await fixture(t);
    record({...closed(end, end), ...change});
    assert.deepEqual(stored(), unavailable('unknown'));
  });
}

test('核算窗口中途暂停，即使下播时证据齐全也保留干扰标记', async t => {
  const {record, result} = await fixture(t);
  record({...report('PAUSE', stamp(7), stamp(7), 1500, 2), partial: true, costBasis: null});
  record(closed(end, end));
  assert.deepEqual(result(), unavailable('confounded'));
});

test('下播终值低于中途累计值，即使高于基线也按订正处理', async t => {
  const {record, stored, result} = await fixture(t);
  record(report('LIVING', stamp(12), stamp(12), 2500, 4));
  record(closed(end, end));
  assert.deepEqual(stored(), unavailable('corrected'));
  assert.deepEqual(result(), unavailable('corrected'));
});

test('及时核算后下播终值订正，回读与模型统计同步排除', async t => {
  const {record, result, overview} = await fixture(t);
  record(closed(end, end));
  assert.deepEqual(result(), expected(end));
  record(report('END', end, end + 15 * minute, 3000, 4));
  assert.deepEqual(result(), unavailable('corrected'));
  assert.deepEqual(overview().rows[0].outcome, unavailable('corrected'));
  assert.equal(overview().models[0].evaluated, 0);
});
