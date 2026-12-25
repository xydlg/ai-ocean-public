import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {createOperatorCatalog as tdCatalog} from '../orgbravo/src/orgbravo/operator-catalog.mjs';
import {decisionPatterns as tdPatterns} from '../orgbravo/src/orgbravo/decision-patterns.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {createOperatorCatalog as ddCatalog} from '../orgalpha/src/orgalpha/operator-catalog.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {decisionPatterns as ddPatterns} from '../orgalpha/src/orgalpha/decision-patterns.mjs';

const start = Date.parse('2026-12-04T08:00:00+08:00'), minute = 60_000;
const date = day => start + day * 86_400_000;
const readings = [29, 32, 35, 37, 39];
const up = '修改 出价: 380.00 -> 390.00', down = '修改 出价: 380.00 -> 360.00';
const budget = '修改 日预算: 500 -> 600';
const choices = (rows, room) => tdPatterns(rows, 'orgbravo').get(room.roomId);

function archived(db, room) {
  const {availableAt, status, payload} = db.prepare('SELECT * FROM knowledge_decision_history WHERE roomId=?').get(room.roomId);
  assert.equal(status, 'analyzed');
  return {room, availableAt, ...JSON.parse(payload)};
}

function orgbravo(t, day, {moves = [[40, down]], after = [], cost = 100, paid = 1, control, ...options} = {}) {
  const startedAt = date(day), roomId = String(96781000 + day * 1440);
  const logs = moves.map(([m, change]) => ({at: startedAt + m * minute, changes: [change]}));
  const controls = control ? [{at: startedAt + 40 * minute, source: control, delay: 10000}] : [];
  const samples = [...readings.map(m => [m, cost * m, paid * m]), ...after];
  const ledger = episodeLedger(t, {startedAt, roomId, samples, logs: [control ? [] : logs, []], controls, ...options});
  const {room, at} = ledger.read();
  tdCatalog(ledger).record([room], at);
  return archived(ledger.db, room);
}

function orgalpha(t, day, targetCostFen, targetCount) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accountId = '900000000601', awemeId = 'pattern_dd', accountIds = [accountId];
  const accounts = [{accountId, name: null, awemes: [{awemeId}]}];
  const startedAt = date(day), stamp = m => startedAt + m * minute;
  const base = {company: 'orgalpha', roomId: String(99645021 + day), anchorId: '900000000602', awemeId, accountIds,
    startedAt, status: 'LIVING', endedAt: null, adEligible: true};
  let at = startedAt, full;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const store = createActivityStore(db), archive = createAdArchive(db);
  const catalog = ddCatalog({db, now, roster: createRoster({db, now}), activity: createKnowledgeActivity({db})});
  store.remember(base, accountId, {standard: [{id: '92', projectId: '92', awemeId}]}, stamp(1));
  const logs = [40, 42].map((m, i) => ({objectType: '项目', objectId: '92', objectName: '私有项目', operator: '私有投手',
    at: stamp(m), title: '修改项目出价', changes: [i ? '修改 项目出价: 380 -> 400' : '修改 项目出价: 360 -> 380']}));
  store.save({...base, status: 'END', endedAt: stamp(100)}, accountId, logs,
    {through: stamp(100) - 1, reconciled: stamp(105), last: stamp(105), status: 'ok'});
  for (const m of [...readings, 100]) {
    const observedAt = m === 100 ? stamp(115) : stamp(m);
    at = observedAt + 5000;
    const room = {...base, observedAt, adSamples: [{accountId, at: observedAt, fen: 100 * m, paid: 0}]};
    if (m === 100) Object.assign(room, {endedAt: stamp(100), status: 'END'});
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen, targetCount}, observedAt);
    full = {company: 'orgalpha', version: '2.0', asOf: at, accounts, rooms: [room],
      health: {directoryReady: true, directoryAt: at, ordersEnabled: false}};
    if (m === 100) archive.record([room], at);
    catalog.record(full);
  }
  db.exec('PRAGMA query_only=ON');
  const [room] = catalog.history(full, accountIds, at, {action: 'sessionReviews'}, true).visible;
  return archived(db, room);
}

test('企业乙从真实操作前读数匹配，缺结果仍统计选择，历史同日多场和重复日志仅取首组', t => {
  const first = orgbravo(t, 0, {moves: [[40, down], [42, budget]]});
  const repeated = orgbravo(t, 0.125, {moves: [[40, up]]});
  const second = orgbravo(t, 1, {moves: [[40, up]]});
  const current = orgbravo(t, 2, {moves: [[40, budget]]});
  assert.equal(first.records[0].grade.level, 'path');
  assert.equal(first.records[0].episode.windows[2].after, null);
  first.records.push(structuredClone(first.records[0]));
  const history = [current, repeated, second, first], snapshot = structuredClone(history);
  const patterns = tdPatterns(history, 'orgbravo');
  assert.ok(patterns instanceof Map);
  assert.deepEqual(history, snapshot);
  assert.deepEqual(patterns, tdPatterns(history.toReversed(), 'orgbravo'));
  assert.equal(patterns.has(first.room.roomId), false);
  assert.equal(patterns.has(repeated.room.roomId), false);
  assert.match(patterns.get(second.room.roomId), /此前1天.*首步降价1天.*后续操作1天.*降价后加预算1天/u);
  const text = patterns.get(current.room.roomId);
  assert.match(text, /中段标准版单元.*前约10分钟.*此前2天.*降价1天、提价1天.*后续操作1天.*降价后加预算1天/u);
  assert.doesNotMatch(text, /合成|episode_test|[a-z]|\d{7}|支持|走弱|改善|建议|付费/u);
  assert.ok(text.length <= 115);
});

test('同一真实操作在结果改善、走弱和缺读数时的频率完全相同，同秒并列动作不推断先后', t => {
  const missing = orgbravo(t, 0);
  const good = orgbravo(t, 0, {after: [[41, 4100, 41], [51, 4800, 55]]});
  const bad = orgbravo(t, 0, {after: [[41, 4100, 41], [51, 6500, 41]]});
  const together = orgbravo(t, 1, {moves: [[40, up], [40, budget]]});
  const now = orgbravo(t, 2);
  const cases = [missing, good, bad];
  assert.deepEqual(cases.map(entry => entry.records[0].grade.level), ['path', 'positive', 'negative']);
  const results = cases.map(row => choices([row, together, now], now.room));
  assert.equal(new Set(results).size, 1);
  assert.match(results[0], /降价1天、提价并加预算1天.*后续操作0天.*不评价效果/u);
});

test('只用本场开播前已知的历史，零实单、不同耗速、不同主播和原户组不能混用', t => {
  const first = orgbravo(t, 0), current = orgbravo(t, 1), later = orgbravo(t, 2);
  const text = choices([first, current], current.room);
  assert.match(text, /此前1天/u);
  assert.equal(choices([later, current], current.room), undefined);
  assert.equal(choices([{...first, availableAt: current.room.startedAt}, current], current.room), undefined);
  assert.equal(choices([{...first, availableAt: current.room.startedAt - 1}, current], current.room), text);
  const ids = first.room.accountIds;
  const withRoom = patch => choices([{...first, room: {...first.room, ...patch}}, current], current.room);
  assert.equal(withRoom({accountIds: ids.toReversed()}), text);
  for (const patch of [{accountIds: ids.slice(1)}, {binding: '另一组'}, {anchorId: '921'}, {awemeId: 'other'},
    {company: 'orgalpha'}, {complete: false}, {identified: false}, {mature: false}, {overlap: true},
    {targetCostFen: 300}, {targetOrders: 80}, {recheckedAt: current.room.startedAt}]) assert.equal(withRoom(patch), undefined);
  for (const options of [{paid: 0}, {cost: 200}, {paid: 2}]) {
    assert.equal(choices([orgbravo(t, 0, options), current], current.room), undefined);
  }
  const late = structuredClone(first);
  late.records[0].steps[0].cumulative.evidenceAt = late.records[0].episode.at + 1;
  assert.equal(choices([late, current], current.room), undefined);
});

test('收尾、暂停原因未明、托管、缺失归属和未知版别均不计入投手选择', t => {
  const closing = orgbravo(t, 0, {endedMinutes: 50});
  const pause = orgbravo(t, 1, {moves: [[40, '修改 状态: 开启 -> 暂停']]});
  const managed = orgbravo(t, 2, {control: 'managed'});
  const manual = orgbravo(t, 3, {control: 'manual'});
  assert.equal(closing.records[0].grade.level, 'closing');
  assert.equal(pause.records[0].episode.ambiguousPause, true);
  assert.equal(managed.records[0].episode.strategy, 'managed');
  const current = orgbravo(t, 4);
  const rows = [closing, pause, managed, manual, current];
  assert.deepEqual([...tdPatterns(rows, 'orgbravo').keys()], [current.room.roomId]);
  assert.match(choices(rows, current.room), /此前1天.*首步降价1天/u);
  const {changes} = manual.records[0].episode;
  for (const patch of [{ownerEvidence: 'historical'}, {reason: {code: 'closing'}}, {closing: true},
    {roomId: '907'}, {complete: false}, {company: 'orgalpha'}, {changes: [{...changes[0], edition: 'project'}]}]) {
    const row = structuredClone(manual);
    Object.assign(row.records[0].episode, patch);
    assert.equal(choices([row, current], current.room), undefined);
  }
});

test('企业甲按整场归因付费和两个核算目标隔离，相同绑定亦不得跨目标或串用实单', t => {
  const first = orgalpha(t, 0, 200, 80);
  const otherCost = orgalpha(t, 1, 201, 80), otherCount = orgalpha(t, 2, 200, 81);
  const current = orgalpha(t, 3, 200, 80);
  assert.equal(first.records[0].grade.level, 'path');
  const rows = [first, otherCost, otherCount, current];
  const patterns = ddPatterns(rows, 'orgalpha');
  assert.deepEqual([...patterns.keys()], [current.room.roomId]);
  const text = patterns.get(current.room.roomId);
  assert.match(text, /智擎项目.*均无归因付费.*此前1天.*首步提价1天.*提价后提价1天/u);
  assert.doesNotMatch(text, /私有|实单|订单|[a-z]|\d{7}/u);
  assert.ok(text.length <= 115);
  for (const row of [otherCost, otherCount]) row.room.binding = first.room.binding;
  assert.deepEqual(ddPatterns(rows, 'orgalpha'), patterns);
  assert.equal(tdPatterns(rows, 'orgbravo').size, 0);
  assert.equal(ddPatterns(rows, 'unknown').size, 0);
  for (const patch of [{scope: 'account'}, {source: 'crm'}, {covered: 0}]) {
    const row = structuredClone(first);
    Object.assign(row.room.orderAnalysis, patch);
    assert.equal(ddPatterns([row, current], 'orgalpha').size, 0);
  }
  first.records[0].steps[0].windows.at(-1).orders = 0;
  assert.equal(ddPatterns([first, current], 'orgalpha').size, 0);
});

test('跨北京时间午夜分日，组合操作较多时压缩频次并保留观察限制', t => {
  const cut = '修改 日预算: 600 -> 500';
  const first = orgbravo(t, 0.5, {moves: [[40, up], [40, budget], [42, down], [42, cut]]});
  const second = orgbravo(t, 0.75, {moves: [[40, down], [40, cut], [42, up], [42, budget]]});
  const third = orgbravo(t, 2, {moves: [[40, budget], [42, up]]});
  const current = orgbravo(t, 3);
  assert.equal(new Date(first.room.startedAt).getUTCDate(), new Date(second.room.startedAt).getUTCDate());
  const patterns = tdPatterns([first, second, third, current], 'orgbravo');
  assert.match(patterns.get(second.room.roomId), /此前1天.*提价并加预算后降价并减预算1天/u);
  const text = patterns.get(current.room.roomId);
  assert.match(text, /此前3天.*首步提价并加预算1天.*其他\d天.*后续操作3天.*不评价效果。$/u);
  assert.ok(text.length <= 115);
});
