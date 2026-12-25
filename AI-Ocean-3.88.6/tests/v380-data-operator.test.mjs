import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {constants, DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {createOperatorCatalog} from '../orgalpha/src/orgalpha/operator-catalog.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';

const minute = 60_000, startedAt = Date.parse('2026-12-17T09:00:00+08:00'), endedAt = startedAt + 60 * minute;
const settings = {mode: 'ad', adScope: 'account', targetCostFen: 2200, targetCount: 24};
const count = (db, table) => db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
const changes = db => db.prepare('SELECT total_changes() AS n').get().n;
const checked = (db, room) => db.prepare('SELECT * FROM temp.dd_operator_checked WHERE roomId=?').get(room.roomId);
const makeCatalog = (db, now) => createOperatorCatalog({db, now, roster: createRoster({db, now}),
  activity: createKnowledgeActivity({db})});

function populate(db, age, withEvents) {
  db.exec('PRAGMA trusted_schema=OFF');
  const accounts = ['27101', '27102'].map((accountId, i) => ({
    accountId, name: '户' + i, awemes: [{awemeId: 'host_' + i}],
  }));
  const hosts = accounts.map(({accountId, awemes}, i) => ({company: 'orgalpha', status: 'LIVING', adEligible: true,
    roomId: String(380501 + i), anchorId: String(380701 + i), awemeId: awemes[0].awemeId,
    accountIds: [accountId], startedAt, endedAt: null}));
  createCenterStore(db).directory(accounts, startedAt);
  let at = startedAt;
  const now = () => at;
  const archive = createAdArchive(db), logs = createActivityStore(db), roster = createRoster({db, now});
  const catalog = createOperatorCatalog({db, now, roster, activity: createKnowledgeActivity({db})});
  function view(rooms, allowed = accounts) {
    return {company: 'orgalpha', asOf: at, accounts: allowed, rooms,
      health: {directoryReady: true, directoryAt: at, ordersEnabled: false}};
  }
  function sample(room, m) {
    const observedAt = at;
    const data = {...room, observedAt, adSamples: [{accountId: room.accountIds[0], at, fen: m * 310, paid: Math.floor(m / 4)}]};
    data.orderAnalysis = resolveOrderAnalysis(data, settings, at);
    assert.equal(data.orderAnalysis.source, 'ad');
    return data;
  }
  for (const room of hosts) logs.remember(room, room.accountIds[0], {
    marketing: [{id: '784312', awemeId: room.awemeId}]}, startedAt + minute);
  for (let m = 0; m < 60; m++) {
    at = startedAt + m * minute;
    catalog.sample(view(hosts.map(room => sample(room, m))));
  }
  at = endedAt + age * minute;
  const closed = hosts.map(room => sample({...room, endedAt, status: 'END'}, 60));
  const actions = [{at: startedAt + 24 * minute, operator: '投手甲', title: '修改', objectType: '单元',
    objectId: '784312', objectName: '测试单元', changes: ['修改 出价: 20 -> 22']}];
  function add(room, rows) {
    logs.save(room, room.accountIds[0], rows, {through: room.endedAt - 1, last: at, reconciled: at, status: 'ok'});
  }
  for (const room of closed) add(room, withEvents ? actions : []);
  archive.record(closed, at);
  return {db, accounts, hosts, closed, now, roster, logs, archive, catalog, sample, view, actions, add,
    advance: ms => { at += ms; },
    record: (rooms = closed, allowed = accounts) => catalog.record(view(rooms, allowed))};
}

function fixture(t, age = 16, withEvents = true) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return populate(db, age, withEvents);
}

test('企业甲成熟场重复观察不再读取封存点位，正在直播的场次仍即时收录，到期独立复查', t => {
  const {db, now, advance, record, closed, hosts, view, sample, catalog} = fixture(t);
  record();
  assert.equal(count(db, 'dd_operator_checked'), 2);
  const saved = checked(db, closed[0]);
  const baseline = changes(db);
  advance(1000);
  db.setAuthorizer?.((op, table, field) => op === constants.SQLITE_READ &&
    (table === 'knowledge_decision_capture' && field === 'payload' ||
     table === 'dd_operator_points' && field === 'evidenceAt') ? constants.SQLITE_DENY : constants.SQLITE_OK);
  try { record(); }
  finally { db.setAuthorizer?.(null); }
  assert.equal(changes(db), baseline);
  const next = {...hosts[0], roomId: '37723', startedAt: now()};
  for (let i = 0; i < 2; i++) {
    advance(20_000);
    catalog.record(view([...closed, sample(next, i)]));
    assert.equal(count(db, 'knowledge_decision_capture'), 121 + i);
    assert.equal(count(db, 'dd_operator_points'), 121 + i);
    assert.deepEqual(checked(db, closed[0]), saved);
  }
  advance(saved.recheckAt - now());
  record();
  assert.equal(checked(db, closed[0]).checkedAt, now());
});

test('企业甲等长投手信息、同户跨场权限变化、迟到核对只重算受影响场次', t => {
  const {db, now, advance, record, closed: [a, b], add, actions} = fixture(t, 16, false);
  record();
  const prior = checked(db, b);
  const history = () => db.prepare('SELECT status FROM knowledge_decision_history WHERE roomId=?').get(a.roomId).status;
  assert.equal(history(), 'empty');
  advance(1000);
  add(a, actions);
  record();
  assert.equal(history(), 'analyzed');
  assert.equal(checked(db, a).checkedAt, now());
  advance(1000);
  assert.equal(db.prepare("UPDATE td_activity_record SET value=replace(value,'投手甲','投手乙')").run().changes, 1);
  record();
  assert.equal(checked(db, a).checkedAt, now());
  advance(1000);
  const earlier = {...a, roomId: '77823', startedAt: a.startedAt - 120 * minute, endedAt: a.startedAt - 80 * minute};
  add(earlier, []);
  db.prepare('UPDATE td_activity_session SET deniedUntil=? WHERE roomId=?').run(now() + minute, earlier.roomId);
  record();
  assert.equal(checked(db, a).checkedAt, now());
  advance(1000);
  add(earlier, []);
  record();
  assert.equal(checked(db, a).checkedAt, now());
  assert.deepEqual(checked(db, b), prior);
});

test('企业甲下播满十五分钟须有新回执，撤权、撤回、订正和旧授权重入均重新核实', t => {
  const {db, now, advance, record, closed, archive, accounts} = fixture(t, 14);
  const [a, b] = closed;
  record();
  advance(minute);
  record();
  assert.equal(count(db, 'dd_operator_checked'), 0);
  for (const row of closed) row.observedAt = now();
  archive.record(closed, now());
  record();
  assert.equal(count(db, 'dd_operator_checked'), 2);
  advance(1000);
  record([a], accounts.slice(0, 1));
  assert.equal(checked(db, b), undefined);
  advance(1000);
  record();
  assert.equal(checked(db, b).checkedAt, now());
  advance(1000);
  archive.record([{...a, conflict: true}], now());
  record();
  assert.equal(checked(db, a), undefined);
  advance(1000);
  archive.record([a], now());
  record();
  const prior = checked(db, a);
  assert.equal(prior.checkedAt, now());
  advance(1000);
  a.orderAnalysis.mode = 'auto';
  archive.record([a], now());
  record();
  assert.equal(checked(db, a).checkedAt, now());
  assert.notEqual(checked(db, a).capture, prior.capture);
});
test('企业甲点位订正、暂停的两种身份、决策采样和受损输出只使本场失效', t => {
  const {db, now, advance, record, closed: [a, b]} = fixture(t);
  record();
  const first = checked(db, a), second = checked(db, b);
  for (const [query, arg] of [
    ['UPDATE dd_operator_points SET corrected=1 WHERE identity=?', first.id],
    ['INSERT INTO dd_operator_pauses VALUES(?, ' + (startedAt + 18 * minute) + ')', first.id],
    ['INSERT INTO dd_operator_pauses VALUES(?, ' + (startedAt + 42 * minute) + ')', first.pause],
    ["UPDATE knowledge_decision_capture SET seal='damaged' WHERE identity=? AND seq=1", first.capture],
    ["UPDATE dd_operator_sessions SET payload='[]', digest='' WHERE identity=?", first.id],
    ['DELETE FROM dd_operator_episodes WHERE identity=?', first.id],
    ['DELETE FROM knowledge_decision_history WHERE roomId=?', a.roomId],
  ]) {
    advance(1000);
    assert.ok(db.prepare(query).run(arg).changes);
    assert.equal(checked(db, a), undefined);
    record();
    assert.equal(checked(db, a).checkedAt, now());
    assert.deepEqual(checked(db, b), second);
    assert.equal(count(db, 'dd_operator_sessions'), 2);
    assert.equal(count(db, 'dd_operator_episodes'), 2);
    assert.equal(count(db, 'knowledge_decision_history'), 2);
  }
});

test('企业甲首轮外层事务撤销不遗留核验标记，后续回滚和失败重试与原始证据同进退', t => {
  const {db, now, advance, record, closed: [a]} = fixture(t);
  db.exec('BEGIN IMMEDIATE');
  record();
  assert.equal(count(db, 'dd_operator_checked'), 2);
  db.exec('ROLLBACK');
  assert.equal(count(db, 'knowledge_decision_history'), 0);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_temp_schema WHERE name='dd_operator_checked'").get().n, 0);
  record();
  const prior = checked(db, a);
  advance(1000);
  db.exec('BEGIN IMMEDIATE');
  db.prepare('DELETE FROM dd_operator_episodes WHERE identity=?').run(prior.id);
  record();
  assert.equal(checked(db, a).checkedAt, now());
  db.exec('ROLLBACK');
  assert.deepEqual(checked(db, a), prior);
  db.prepare('DELETE FROM dd_operator_episodes WHERE identity=?').run(prior.id);
  db.exec(`CREATE TEMP TRIGGER abort_episode BEFORE INSERT ON main.dd_operator_episodes
    BEGIN SELECT RAISE(ABORT,'真实写入失败'); END`);
  assert.throws(record, /真实写入失败/u);
  assert.equal(checked(db, a), undefined);
  db.exec('DROP TRIGGER abort_episode');
  record();
  assert.equal(count(db, 'dd_operator_episodes'), 2);
  assert.equal(checked(db, a).checkedAt, now());
});

test('企业甲使用旧库、只读连接和磁盘备份不持久化临时结构，外部提交立即重算', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dd-operator-check-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, 'state.sqlite'), copy = join(dir, 'copy.sqlite');
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const {now, advance, record, closed: [a], view, closed, accounts, roster} = populate(db, 16, true);
  const schema = conn => conn.prepare('SELECT type,name FROM main.sqlite_schema ORDER BY type,name').all();
  const old = schema(db);
  record();
  const before = checked(db, a);
  assert.deepEqual(schema(db), old);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_temp_schema WHERE name LIKE '%_checked_%' AND type='trigger'").get().n, 21);
  const other = new DatabaseSync(path);
  try {
    other.exec('PRAGMA trusted_schema=OFF');
    assert.ok(other.prepare('UPDATE dd_operator_points SET corrected=1 WHERE identity=?').run(before.id).changes);
  } finally { other.close(); }
  advance(1000);
  record();
  assert.equal(checked(db, a).checkedAt, now());
  db.prepare('VACUUM INTO ?').run(copy);
  db.exec('PRAGMA query_only=ON');
  const locked = new DatabaseSync(path, {readOnly: true});
  try {
    locked.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const catalog = createOperatorCatalog({db: locked, now, roster, activity: createKnowledgeActivity({db: locked})});
    const page = catalog.read({full: view(closed), accountIds: accounts.map(row => row.accountId),
      admin: true, request: {action: 'operatorLessons', view: 'sequences'}});
    assert.equal(page.total, 2);
    assert.equal(count(locked, 'sqlite_temp_schema'), 0);
    assert.deepEqual(schema(locked), old);
  } finally { locked.close(); }
  const restored = new DatabaseSync(copy);
  try {
    restored.exec('PRAGMA trusted_schema=OFF');
    const catalog = makeCatalog(restored, now);
    assert.equal(count(restored, 'sqlite_temp_schema'), 0);
    advance(1000);
    catalog.record(view(closed));
    assert.equal(checked(restored, a).checkedAt, now());
    assert.deepEqual(schema(restored), old);
  } finally { restored.close(); }
});
