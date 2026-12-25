import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID, randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {createSessionArchive} from '../src/orgalpha/archive.mjs';
import {createRoster} from '../src/orgalpha/roster.mjs';
import {createTeam} from '../src/orgalpha/team.mjs';
import {createKnowledgeCenter} from '../src/orgalpha/knowledge-center.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {agentBaseline, agentOutcome} from '../src/orgalpha/agent-outcome.mjs';

const settings = {mode:'auto', adScope:'room', targetCostFen:3000, targetCount:15};
const accountIds = ['12','13'];
const minute = 60_000;
function report(roomId, startedAt, at, paid, fen, endedAt = null) {
  const room = {company:'orgalpha', roomId, anchorId:'101', awemeId:'abc', accountIds, startedAt,
    endedAt, status: endedAt ? 'END' : 'LIVING', observedAt:at, adEligible:true, dataIssue:'binding',
    partial:true, orderCount:null, costBasis:null, sessionSpendFen:null,
    adSamples:accountIds.map(accountId => ({accountId, at, paid, fen}))};
  room.orderAnalysis = resolveOrderAnalysis(room, settings, at);
  return room;
}

test('整场归因读数可作基线，观测增量、换源、缺户和目标变化不得参与比较', () => {
  const at = Date.now(), start = at - 10 * minute;
  const room = report('501', start, at, 1, 1000);
  const event = {roomId:'501', receivedAt:at};
  const baseline = agentBaseline(room, event, at);
  assert.equal(baseline.count, 1);
  const later = report('501', start, at + 10 * minute, 1, 3000);
  const row = {...event, baseline};
  const zero = agentOutcome(row, later, later.observedAt);
  assert.equal(zero.status, 'zero');
  assert.equal(zero.costFen, null);
  assert.equal(zero.count, 0);
  assert.equal(zero.spendFen, 2000);
  assert.equal(zero.orders, undefined);
  for (const patch of [{scope:'window'}, {covered:1}, {source:'crm'}, {source:'none'}, {targetCount:7}, {targetCostFen:100}]) {
    const other = {...later, orderAnalysis:{...later.orderAnalysis,...patch}};
    assert.equal(agentOutcome(row, other, other.observedAt).status, 'unknown');
    if (!patch.targetCostFen && !patch.targetCount) assert.equal(agentBaseline(other, event, other.observedAt), null);
  }
});

test('真实 SQLite 知识中心仅核验授权户组的独立广告场次，订正后撤销验证', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = Date.now() - 8 * 3600000, rooms = [];
  const now = () => at;
  const roster = createRoster({db, now});
  const team = createTeam({db, now, label:roster.label});
  const device = {id:'local', tokenHash:randomBytes(32).toString('hex'), accountIds, controlAccountIds:[], expiresAt:null};
  team.configure({byId:new Map([[device.id,device]])}, [device.id], null, []);
  createSessionArchive({db, now, orderBinding:roster.orderBinding});
  const archive = createAdArchive(db);
  const center = createKnowledgeCenter({db, now, team, roster});
  const summary = () => ({company:'orgalpha', asOf:at, health:{ordersEnabled:false, directoryReady:true},
    accounts:accountIds.map(accountId => ({accountId,awemes:[{awemeId:'abc'}]})), rooms});
  const call = (action, args={}, allowedIds=accountIds) => center.dispatch({grant:team.byId(device.id),
    scope:new Set(accountIds), allowedIds, ready:true, request:{action,...args}, summary});
  const record = room => {
    rooms = [room];
    archive.record(rooms, at);
    center.record(summary());
  };
  for (const roomId of ['601','602','603','604']) {
    const start = at - 10 * minute;
    record(report(roomId,start,at,1,1000));
    const event = {kind:'decision', id:randomUUID(), roomId, accountIds, at, action:'observe', reason:'复核归因付费', model:'test'};
    assert.throws(() => call('agentSubmit',{event:{...event,targetOrders:2}}), {status:409});
    assert.throws(() => call('agentSubmit',{event},['12']), {status:403});
    assert.ok(call('agentSubmit',{event}).accepted);
    assert.ok(call('agentSubmit',{event}).duplicate);
    at += 10 * minute;
    record(report(roomId,start,at,3,5000));
    const {outcome} = call('agentResult',{id:event.id}).row;
    assert.deepEqual([outcome.source,outcome.scope,outcome.count,outcome.costFen],['ad','window',2,2000]);
    at += 20 * minute;
    record(report(roomId,start,at,5,9000,at-15*minute));
    at += 30 * minute;
  }
  const overview = call('agentOverview');
  assert.equal(overview.models[0].evaluated,4);
  assert.equal(overview.cards[0].support,3);
  assert.equal(call('central').rooms.length,4);
  assert.equal(call('central',{},['12']).rooms.length,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM td_knowledge_rooms').get().n,0);
  record(report('604',rooms[0].startedAt,at,6,9000,rooms[0].endedAt));
  assert.equal(call('agentOverview').cards.length,0);
  assert.equal(call('agentOverview').rows[0].outcome.status,'corrected');
});
