import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels} from '../scripts/orgbravo-demo-data.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {createAgentCenter} from '../src/orgbravo/agent-center.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createCenterStore, dayMs} from '../src/orgbravo/center-store.mjs';
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {createKnowledgeAccess} from '../src/orgbravo/knowledge-access.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {normalizeDevices} from '../src/orgbravo/server-config.mjs';
import {createTeam} from '../src/orgbravo/team.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';

const start = Date.parse('2026-12-01T09:00:00+08:00');
const accounts = demoAccounts.map(({accountId, name, host}) => ({accountId, name, awemes: [host]}));
const ids = accounts.map(row => row.accountId);
const corrected = {status: 'corrected', through: null, spendFen: null, orders: null, costPerOrderFen: null};

function snapshot(asOf, rooms) {
  return {company: 'orgbravo', version: '2.0', accounts, rooms, asOf,
    health: {directoryReady: true, ordersEnabled: true, directoryAt: asOf,
      directory: {accounts: accounts.length, rooms: accounts.length, awemes: accounts.length}}};
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'td-agent-correction-'));
  const devices = normalizeDevices([{id: 'admin', tokenHash: randomBytes(32).toString('hex'),
    accountIds: ids, expiresAt: start + 60 * dayMs}], true);
  const scope = new Set(ids);
  let state = snapshot(start, []);
  const now = () => state.asOf;
  let db, roster, team, archive, library, agents;
  t.after(() => {
    db?.close();
    rmSync(directory, {recursive: true, force: true});
  });
  function open() {
    db?.close();
    db = openPrivateDb(directory, 'orgbravo-v2.sqlite');
    createCenterStore(db).directory(demoAccounts, now());
    controlStore(db);
    roster = createRoster({db, now, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
    archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
    team = createTeam({db, now, collection: scope, label: roster.label, requireManagedPolicy: true});
    team.configure(devices, ['admin'], state, []);
    library = createKnowledgeRooms({db, now, orderBinding: roster.orderBinding, label: roster.label});
    agents = createAgentCenter({db, now, team, library, access: createKnowledgeAccess({db, now, team})});
  }
  function dispatch(request) {
    return agents.dispatch({grant: team.byId('admin'), request, scope, allowedIds: ids, summary: () => state, ready: true});
  }
  function record(next) {
    state = next;
    archive.record(state);
    library.record(state);
    agents.record(state);
  }
  function session(index) {
    const {room, pair, stamp, endedAt} = operatorScenario(start + index * dayMs);
    const roomId = String(BigInt(room.roomId) + BigInt(index));
    function report(at, end, through, spendFen, orderCount, unmatchedSpendFen, latestOrders) {
      const sessionSpendFen = spendFen + unmatchedSpendFen;
      record(snapshot(at, [{...room, roomId, observedAt: at, ordersAt: at, endedAt: end, status: end ? 'END' : 'LIVING',
        orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        partial: false, sessionSpendFen, orderCount: latestOrders,
        spendByAccount: pair.map((accountId, i) => ({accountId, at, fen: i ? 100 : sessionSpendFen - 100})),
        costBasis: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen}}]));
    }
    const capture = (offset, spend, orders) => report(stamp(offset), null, stamp(offset), spend, orders, 0, orders);
    const delayed = (offset, spend, orders, latest) => report(stamp(offset) + 10_000, null, stamp(offset), spend, orders, 100, latest);
    const close = () => report(stamp(55), endedAt, endedAt, 8500, 10, 0, 10);
    capture(5, 1000, 1);
    const event = {id: randomUUID(), kind: 'decision', roomId, accountIds: pair, at: now(), model: 'alpha',
      source: 'mcp', action: 'hold', targetCostFen: 1000, targetOrders: 10, reason: '维持当前投放。'};
    assert.equal(dispatch({action: 'agentSubmit', event}).accepted, true);
    return {roomId, capture, delayed, close,
      result: () => dispatch({action: 'agentResult', id: event.id}).row.outcome,
      active: () => library.activeRooms(state, ids).get(roomId),
      archived: () => library.read(state, ids).sessions.find(row => row.roomId === roomId)};
  }
  function expire() {
    record(snapshot(start + 35 * dayMs, []));
    roster.capture([], [], now());
  }
  open();
  return {open, session, expire, get db() { return db; }, overview: () => dispatch({action: 'agentOverview'})};
}

test('同期实单回退但最新实单不变，待核判断在播即失效，恢复采样、重启及归档都不再计入', t => {
  const f = fixture(t);
  const room = f.session(0);
  room.delayed(9, 2000, 3, 4);
  assert.equal(room.result(), null);
  room.delayed(10, 2100, 2, 4);
  assert.equal(room.active().corrected, true);
  assert.deepEqual(room.result(), corrected);
  f.open();
  room.capture(15, 3000, 4);
  assert.equal(room.active().corrected, true);
  assert.deepEqual(room.result(), corrected);
  room.close();
  assert.equal(room.archived().corrected, true);
  assert.deepEqual(room.result(), corrected);
  assert.equal(f.overview().models[0].evaluated, 0);
});

test('仅最新实单回退，已达标判断退出模型核算和经验验证，旧归档重读和三十日采样清理后保持一致', t => {
  const f = fixture(t);
  for (let i = 0; i < 3; i++) {
    const normal = f.session(i);
    normal.capture(15, 3000, 3);
    normal.close();
    assert.equal(normal.archived().corrected, false);
  }
  const room = f.session(3);
  room.capture(15, 3000, 3);
  room.delayed(17, 3400, 4, 6);
  assert.equal(room.result().status, 'within');
  room.delayed(18, 3600, 5, 5);
  assert.equal(room.active().corrected, true);
  assert.deepEqual(room.result(), corrected);
  room.capture(29, 6100, 7);
  room.close();
  assert.equal(f.db.prepare('SELECT corrected FROM td_knowledge_rooms WHERE roomId=?').get(room.roomId).corrected, 0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM td_knowledge_pairs WHERE corrected=1').get().n, 1);
  function check() {
    const session = room.archived();
    assert.equal(session.corrected, true);
    assert.equal(session.orderCount, 10);
    assert.deepEqual(room.result(), corrected);
    const {rows, models, cards} = f.overview();
    assert.deepEqual(rows.find(row => row.roomId === room.roomId).outcome, corrected);
    assert.equal(models[0].evaluated, 3);
    assert.equal(models[0].within, 3);
    assert.deepEqual(cards, []);
  }
  f.open();
  f.db.exec('PRAGMA query_only=ON');
  check();
  f.db.exec('PRAGMA query_only=OFF');
  f.expire();
  assert.equal(f.db.prepare('SELECT count(*) n FROM td_knowledge_pairs').get().n, 0);
  f.open();
  check();
});
