import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createSessionArchive} from '../orgalpha/src/orgalpha/archive.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createKnowledgeCenter} from '../orgalpha/src/orgalpha/knowledge-center.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {createTeam} from '../orgalpha/src/orgalpha/team.mjs';

const accountIds = ['4101', '4102'], awemeId = 'same_handle', a = '5011', b = '5012';
const goal = {mode: 'ad', adScope: 'room', targetCostFen: 3000, targetCount: 15};
const minute = 60_000;

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = Date.parse('2026-12-13T08:00:00+08:00'), rooms = [];
  const now = () => at;
  const roster = createRoster({db, now});
  const team = createTeam({db, now, label: roster.label});
  const device = {id: 'admin', tokenHash: randomBytes(32).toString('hex'), accountIds, controlAccountIds: [], expiresAt: null};
  team.configure({byId: new Map([[device.id, device]])}, [device.id], null, []);
  createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const archive = createAdArchive(db);
  const center = createKnowledgeCenter({db, now, team, roster});
  const accounts = accountIds.map(accountId => ({accountId, awemes: [{awemeId}]}));
  const summary = () => ({company: 'orgalpha', asOf: at, health: {ordersEnabled: false, directoryReady: true, directoryAt: at},
    accounts, rooms});
  const call = (request, allowedIds) => center.dispatch({grant: team.byId(device.id), scope: new Set(accountIds),
    allowedIds, ready: true, request, summary});
  const overview = roomId => call({action: 'agentOverview', ...(roomId && {roomId})}, accountIds);
  function report(roomId, anchorId, startedAt, fen, paid, endedAt) {
    const room = {company: 'orgalpha', roomId, anchorId, awemeId, accountIds, startedAt, endedAt,
      status: endedAt ? 'END' : 'LIVING', observedAt: at, adEligible: true, dataIssue: 'binding', partial: true,
      adSamples: accountIds.map(accountId => ({accountId, at, paid, fen}))};
    room.orderAnalysis = resolveOrderAnalysis(room, goal, at);
    return room;
  }
  function record(room) {
    rooms = [room];
    archive.record(rooms, at);
    center.record(summary());
  }
  function session(roomId, anchorId) {
    const startedAt = at - 10 * minute;
    record(report(roomId, anchorId, startedAt, 1000, 1, null));
    const event = {id: randomUUID(), kind: 'decision', at, roomId, accountIds, action: 'observe',
      model: 'test', reason: '核查归因同期增量'};
    assert.ok(call({action: 'agentSubmit', event}, accountIds).accepted);
    at += 10 * minute;
    record(report(roomId, anchorId, startedAt, 5000, 3, null));
    assert.equal(call({action: 'agentResult', id: event.id}, accountIds).row.outcome.status, 'within');
    at += 20 * minute;
    const closed = report(roomId, anchorId, startedAt, 9000, 5, at - 15 * minute);
    record(closed);
    at += 30 * minute;
    return closed;
  }
  return {db, accounts, call, overview, session, record, report, now, setRooms(value) { rooms = value; },
    expire() { at += 31 * 86_400_000; rooms = []; archive.record(rooms, at); }};
}

function team(view, n, sources) {
  assert.equal(view.sampleSize, n);
  assert.deepEqual(view.cards.map(row => [row.sourceRoomId, row.support, row.against]).sort(),
    sources.map(roomId => [roomId, 3, 0]));
  assert.equal(view.models.length, n ? 1 : 0);
  if (n) assert.partialDeepStrictEqual(view.models[0], {model: 'test', rooms: n, decisions: n, evaluated: n, within: n});
}

test('企业甲相同抖音号、户组和目标的两位主播各两场不合卡，按房间只查同主播，汇总保留四场', t => {
  const f = fixture(t);
  for (const [id, anchor] of [['601', a], ['602', b], ['603', a], ['604', b]]) f.session(id, anchor);
  team(f.overview(), 4, []);
  team(f.overview('602'), 2, []);
});

test('每名主播各四场独立出卡，指定在播或归档房间只保留同主播样本，身份不明或房间不可见时返回空集', t => {
  const f = fixture(t);
  const all = Array.from({length: 8}, (_, i) => f.session(String(701 + i), i % 2 ? b : a));
  f.setRooms(all);
  team(f.overview(), 8, ['701', '702']);
  for (const id of ['701', '707']) team(f.overview(id), 4, ['701']);
  team(f.overview('708'), 4, ['702']);
  const live = f.report('709', a, f.now() - 10 * minute, 1000, 1, null);
  f.setRooms([live]);
  team(f.overview('709'), 4, ['701']);
  f.setRooms([{...live, orderAnalysis: resolveOrderAnalysis(live, {...goal, targetCount: 20}, f.now())}]);
  team(f.overview('709'), 0, []);
  f.setRooms([{...live, anchorId: null}]);
  team(f.overview('709'), 0, []);
  f.setRooms([live, {...live, anchorId: b}]);
  team(f.overview('709'), 0, []);
  team(f.overview('777'), 0, []);
  team(f.call({action: 'agentOverview', roomId: '701'}, [accountIds[0]]), 0, []);
  f.accounts[0].awemes = [];
  team(f.overview('701'), 0, []);
});

test('旧归档须有独立主播凭据，目录或归档记录冲突不能贡献，订正后只撤销相应主播的验证', t => {
  const f = fixture(t);
  const all = Array.from({length: 8}, (_, i) => f.session(String(801 + i), i % 2 ? b : a));
  f.setRooms([]);
  const first = all[0];
  f.db.exec("UPDATE td_knowledge_agent_events SET baseline=json_remove(baseline,'$.anchorId')");
  const archive = f.db.prepare('SELECT payload FROM dd_ad_archive WHERE roomId=?').get(first.roomId);
  const {anchorId, corrected, historyOnly, status, company, digest, ...legacy} = JSON.parse(archive.payload);
  f.db.prepare('UPDATE dd_ad_archive SET payload=? WHERE roomId=?').run(JSON.stringify(legacy), first.roomId);
  team(f.overview(first.roomId), 4, ['801']);
  f.db.prepare('DELETE FROM dd_experience_anchors WHERE roomId=?').run(first.roomId);
  team(f.overview(first.roomId), 0, []);
  team(f.overview(), 7, ['802']);
  f.db.prepare('UPDATE dd_ad_archive SET payload=? WHERE roomId=?').run(archive.payload, first.roomId);
  f.db.prepare('INSERT INTO dd_experience_anchors VALUES(?,?,?,?)').run(first.roomId, first.startedAt, awemeId, b);
  team(f.overview(first.roomId), 0, []);
  team(f.overview(), 7, ['802']);
  f.db.prepare('UPDATE dd_experience_anchors SET anchorId=? WHERE roomId=?').run(a, first.roomId);
  f.accounts[0].awemes[0].anchorId = b;
  team(f.overview(first.roomId), 0, []);
  delete f.accounts[0].awemes[0].anchorId;
  f.record(f.report(first.roomId, a, first.startedAt, 9000, 6, first.endedAt));
  team(f.overview(), 7, ['802']);
  assert.equal(f.overview(first.roomId).rows[0].outcome.status, 'corrected');
});

test('超过三十天的保留归档也按主播核验，主播凭据冲突时不再出卡', t => {
  const f = fixture(t);
  for (const id of ['901', '902', '903', '904']) f.session(id, a);
  f.expire();
  team(f.overview('901'), 4, ['901']);
  f.db.prepare('UPDATE dd_experience_anchors SET anchorId=? WHERE roomId=?').run(b, '901');
  team(f.overview('901'), 0, []);
  team(f.overview(), 3, []);
});

test('归档与操作日志主播不一致时整场排除，判断基线中的主播也须与归档一致', t => {
  const f = fixture(t);
  const rooms = ['911', '912', '913', '914'].map(id => f.session(id, a));
  f.setRooms([]);
  team(f.overview(), 4, ['911']);
  assert.ok(f.overview().rows.every(row => !Object.hasOwn(row.baseline, 'anchorId')));
  f.db.prepare("UPDATE td_knowledge_agent_events SET baseline=json_set(baseline,'$.anchorId',?) WHERE roomId=?").run(b, '914');
  team(f.overview(), 3, []);
  assert.deepEqual(f.overview('914').rows, []);
  createCenterStore(f.db).directory(accountIds.map(accountId => ({accountId, name: null})), f.now());
  const activity = createActivityStore(f.db);
  const room = {...rooms[0], status: 'LIVING', endedAt: null, anchorId: b};
  activity.remember(room, accountIds[0], {marketing: [{id: '951', projectId: '952', awemeId}]}, room.startedAt + minute);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_activity_session').get().n, 1);
  team(f.overview('911'), 0, []);
  team(f.overview(), 2, []);
});
