import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAgentCenter} from '../orgbravo/src/orgbravo/agent-center.mjs';
import {createSessionArchive} from '../orgbravo/src/orgbravo/archive.mjs';
import {createActivityStore} from '../orgbravo/src/orgbravo/center-activity-store.mjs';
import {createCenterStore} from '../orgbravo/src/orgbravo/center-store.mjs';
import {centerState} from '../orgbravo/src/orgbravo/client-center.mjs';
import {createExperienceLibrary} from '../orgbravo/src/orgbravo/experience-library.mjs';
import {createKnowledgeActivity} from '../orgbravo/src/orgbravo/knowledge-activity.mjs';
import {createKnowledgeRooms} from '../orgbravo/src/orgbravo/knowledge-rooms.mjs';
import {createKnowledgeSync, knowledgeRole} from '../orgbravo/src/orgbravo/knowledge-sync.mjs';
import {createRoster} from '../orgbravo/src/orgbravo/roster.mjs';
import {createTeam} from '../orgbravo/src/orgbravo/team.mjs';
import {operatorScenario} from '../orgbravo/tests/orgbravo-knowledge-operator-fixture.mjs';

const minute = 60_000;
const start = Date.parse('2026-12-07T08:00:00+08:00');
const names = {first: '主播甲', second: '主播乙'};
const ids = ['78201', '78202', '78203'];
const accounts = ids.map((accountId, i) => {
  const awemeId = i < 2 ? 'first' : 'second';
  return {accountId, name: null, awemes: [{awemeId, name: names[awemeId]}]};
});
const fullGroup = ids.slice(0, 2), restricted = [ids[0], ids[2]];

function history(db) {
  let at = start;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  createActivityStore(db);
  const roster = createRoster({db, now, orderNames: names, anchorLabels: names});
  const archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const library = createKnowledgeRooms({db, now, orderBinding: roster.orderBinding, label: roster.label});
  const activity = createKnowledgeActivity({db});
  const team = createTeam({db, now, label: roster.label, collection: new Set(ids)});
  const agents = createAgentCenter({db, now, team, library});
  const reviews = createExperienceLibrary({db, now, library, roster, agents, activity});
  const full = rooms => ({company: 'orgbravo', version: '2.0', asOf: at, accounts, rooms, health: {ordersEnabled: true,
    directoryReady: true, directoryAt: at, directory: {accounts: 3, rooms: 3, awemes: 3}}});
  function close(i, orderCount) {
    const startedAt = start + Math.floor(i / 2) * 2 * minute;
    const endedAt = startedAt + minute, accountIds = i % 2 ? [ids[2]] : fullGroup;
    return {roomId: String(78700 + i), anchorId: i % 2 ? '78402' : '78401', awemeId: i % 2 ? 'second' : 'first',
      accountIds, startedAt, endedAt, status: 'END', observedAt: at, ordersAt: at, partial: false,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      sessionSpendFen: 1000, orderCount, costBasis: {firstAt: endedAt, through: endedAt, spendFen: 1000, orderCount, unmatchedSpendFen: 0},
      spendByAccount: accountIds.map(accountId => ({accountId, at, fen: 1000 / accountIds.length}))};
  }
  for (let i = 0; i < 240; i += 2) {
    at = start + (i + 17) * minute;
    archive.record(full([close(i, 2), close(i + 1, 2)]));
  }
  at += 1440 * minute;
  assert.equal(library.record(full([])), 240);
  const reference = {...close(240, 0), roomId: '79999', startedAt: at - 30 * minute, endedAt: null, status: 'LIVING'};
  function read(filters, allowed) {
    return reviews.read(full(filters.referenceRoomId ? [reference] : []), allowed, false, {action: 'sessionReviews', ...filters});
  }
  function patterns(filters, allowed) {
    return reviews.patterns(full(filters.referenceRoomId ? [reference] : []), allowed, false, {action: 'experiencePatterns', ...filters});
  }
  function revise() {
    at += minute;
    const view = full([close(0, 5)]);
    archive.record(view);
    assert.equal(library.record(view), 1);
  }
  function persist() {
    reviews.record(full([]), true);
    return db.prepare('SELECT roomId,updatedAt,digest FROM td_knowledge_reviews ORDER BY roomId').all();
  }
  function sessions(directory, current) {
    const rooms = current ? [{...reference, ...current}] : [];
    return library.reviewSessions({...full(rooms), accounts: directory}, ids, {reuse: true, stages: false}).sessions;
  }
  return {read, patterns, revise, persist, referenceRoomId: reference.roomId, sessions};
}

test('企业乙分页只展示本页证据，跨页验证、跨主播归纳和权限交集保持完整', () => {
  using db = new DatabaseSync(':memory:');
  const {read, patterns, referenceRoomId} = history(db);
  db.exec('PRAGMA query_only=ON');
  const all = read({}, ids);
  assert.equal(all.total, 240);
  assert.deepEqual(all.rows.map(row => row.roomId), Array.from({length: 240}, (_, i) => String(78939 - i)));
  for (const offset of [0, 200, 240]) {
    const page = read({limit: 40, offset}, ids);
    assert.equal(page.total, 240);
    assert.equal(page.truncated, offset === 0);
    assert.deepEqual(page.rows, all.rows.slice(offset, offset + 40));
  }
  const first = all.rows.at(-1);
  assert.equal(first.validation.support, 111);
  assert.equal(first.validation.supportRoomIds.length, 50);
  assert.deepEqual(read({roomId: first.roomId}, ids).rows, [first]);
  const validated = all.rows.filter(row => row.validation.status === 'validated');
  const page = read({status: 'validated', offset: 10, limit: 25}, ids);
  assert.equal(page.total, validated.length);
  assert.deepEqual(page.rows, validated.slice(10, 35));
  const reference = read({referenceRoomId}, ids);
  assert.equal(reference.total, 120);
  assert.ok(reference.rows.every(row => row.awemeId === 'first'));
  const team = patterns({referenceRoomId, scope: 'team'}, ids);
  assert.ok(team.rows.length && team.rows.every(row => row.anchors === 2));
  assert.deepEqual(patterns({referenceRoomId, kind: 'adjacentPace', scope: 'team'}, ids).rows,
    team.rows.filter(row => row.kind === 'adjacentPace'));
  assert.equal(patterns({scope: 'team'}, restricted).total, 0);
  assert.equal(read({referenceRoomId}, restricted).total, 0);
  assert.equal(read({}, restricted).total, 120);
  assert.equal(read({roomId: first.roomId}, restricted).total, 0);
  assert.deepEqual(read({}, ids), all);
});

test('企业乙在同一连接上读到迟到修订和覆盖凭据变更，回滚与重读不会沿用旧结论', () => {
  using db = new DatabaseSync(':memory:');
  const {read, revise, persist, referenceRoomId} = history(db);
  const roomId = '78700';
  const stored = persist();
  assert.equal(stored.length, 240);
  assert.deepEqual(persist(), stored);
  const before = read({roomId}, ids).rows[0];
  assert.equal(before.costFen, 500);
  assert.equal(before.validation.status, 'validated');
  before.accountIds.pop();
  assert.deepEqual(read({roomId}, ids).rows[0].accountIds, fullGroup);
  assert.equal(read({referenceRoomId}, ids).total, 120);
  revise();
  const updated = persist();
  const otherHost = row => Number(row.roomId) % 2 === 1;
  assert.deepEqual(updated.filter(otherHost), stored.filter(otherHost));
  assert.equal(updated[0].roomId, roomId);
  assert.notEqual(updated[0].digest, stored[0].digest);
  const revised = read({roomId}, ids).rows[0];
  assert.equal(revised.costFen, 200);
  assert.equal(revised.validation.status, 'candidate');
  assert.notEqual(before.nextCheck, revised.nextCheck);
  assert.equal(read({referenceRoomId}, ids).total, 119);
  const damage = db.prepare(`UPDATE td_session_measurement SET digest='invalid'
    WHERE marker=(SELECT marker FROM td_knowledge_rooms WHERE roomId=?)`);
  db.exec('BEGIN');
  assert.equal(damage.run(roomId).changes, 1);
  assert.equal(read({roomId}, ids).rows[0].costFen, null);
  db.exec('ROLLBACK');
  assert.deepEqual(read({roomId}, ids).rows[0], revised);
  assert.equal(damage.run(roomId).changes, 1);
  assert.equal(read({roomId}, ids).rows[0].costFen, null);
});

test('企业乙历史在同一时刻重新核对绑定目录和其他连接提交的修订，先前读取的可变字段彼此隔离', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'td-revision-'));
  const path = join(dir.path, 'archive.sqlite');
  using db = new DatabaseSync(path);
  const {sessions, read, patterns} = history(db);
  const latest = sessions(accounts)[0];
  const original = structuredClone(latest);
  latest.accountIds.length = 0;
  latest.paired.orderCount = 42;
  assert.deepEqual(sessions(accounts)[0], original);
  assert.equal(sessions(accounts, {anchorId: '78901'}).length, 120);
  assert.equal(sessions(accounts, {roomId: '78700'}).length, 239);
  assert.equal(sessions(accounts).length, 240);
  const changed = structuredClone(accounts);
  changed[1].awemes[0].awemeId = 'other';
  const authorized = sessions(changed);
  assert.equal(authorized.length, 120);
  assert.ok(authorized.every(row => row.awemeId === 'second'));
  const roomId = '78700';
  const before = read({roomId}, ids);
  const cards = patterns({}, ids);
  assert.equal(before.rows[0].costFen, 500);
  using other = new DatabaseSync(path);
  const {marker, digest} = other.prepare(`SELECT marker,digest FROM td_session_measurement
    WHERE marker=(SELECT marker FROM td_knowledge_rooms WHERE roomId=?)`).get(roomId);
  const edit = other.prepare('UPDATE td_session_measurement SET digest=? WHERE marker=?');
  assert.equal(edit.run('damaged', marker).changes, 1);
  assert.equal(read({roomId}, ids).rows[0].costFen, null);
  assert.equal(patterns({}, ids).coverage.mature, 239);
  assert.equal(edit.run(digest, marker).changes, 1);
  assert.deepEqual(read({roomId}, ids), before);
  assert.deepEqual(patterns({}, ids), cards);
});

test('企业乙相同历史请求共用一次中心读取，单独取消不影响其他等待者，权限变化立即中止', async t => {
  const scenario = operatorScenario(start);
  const {center, tokens, now} = await scenario.fixture(t, scenario.points);
  const connection = {url: new URL(center.url), token: tokens.admin};
  const sync = createKnowledgeSync({connection, now, scope: randomBytes(32).toString('hex'), lifetime: t.signal});
  const view = await centerState(connection, t.signal, 'summary');
  sync.authorize(knowledgeRole(view));
  const incoming = channel('http.server.request.start');
  let count = 0;
  function inspect({request}) {
    if (request.url === '/api/control' && request.headers.host === connection.url.host) count++;
  }
  incoming.subscribe(inspect);
  t.after(() => incoming.unsubscribe(inspect));
  const query = {action: 'sessionReviews', limit: 1};
  const controller = new AbortController();
  const first = sync.request(query, view, controller.signal);
  const second = sync.request({limit: 1, action: query.action}, view, t.signal);
  const third = sync.request(query, view, t.signal);
  controller.abort();
  await assert.rejects(first, {name: 'AbortError'});
  const [a, b] = await Promise.all([second, third]);
  assert.equal(count, 1);
  assert.deepEqual(a, b);
  assert.equal(a.rows.length, 1);
  a.rows.pop();
  assert.equal(b.rows.length, 1);
  await Promise.all([sync.request(query, view, t.signal), sync.request({...query, offset: 1}, view, t.signal)]);
  assert.equal(count, 3);
  for (const filters of [{action: 'experiencePatterns', limit: 1}, {action: 'operatorLessons', view: 'strategies', limit: 1}]) {
    const [one, two] = await Promise.all([sync.request(filters, view, t.signal), sync.request({...filters}, view, t.signal)]);
    assert.deepEqual(one, two);
  }
  assert.equal(count, 5);
  const denied = sync.request(query, view, t.signal);
  sync.authorize(null);
  sync.authorize(knowledgeRole(view));
  const allowed = sync.request(query, view, t.signal);
  await assert.rejects(denied, {status: 409});
  const fresh = await allowed;
  assert.ok(count >= 6 && fresh.asOf >= b.asOf);
  assert.deepEqual(fresh, {...b, asOf: fresh.asOf});
});
