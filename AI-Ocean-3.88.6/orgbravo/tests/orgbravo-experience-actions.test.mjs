import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {archivedReceipt} from './helpers/control-history.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {buildActionEvidence} from '../src/orgbravo/experience-actions.mjs';
import {createKnowledgeActivity} from '../src/orgbravo/knowledge-activity.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {historicalEvidence, operatorEvidence} from '../src/orgbravo/learning-operator-windows.mjs';
import {operationPlan, readEvidence} from '../src/orgbravo/operations-evidence.mjs';
import {operationsStore} from '../src/orgbravo/operations-receipts.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';

const minute = 60_000;
const startedAt = Date.parse('2026-12-09T23:30:00+08:00');
const stamp = m => startedAt + m * minute;
const accountIds = ['995310123456780001', '995310123456780002'];
const roomId = '995310123456780003', awemeId = 'action_test', anchorId = '995310123456780004';
const accounts = accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId, name: '合成主播'}]}));
const health = {directoryReady: true, ordersEnabled: true, directory: {accounts: 2, rooms: 2, awemes: 2}};
const live = {roomId, awemeId, anchorId, accountIds, startedAt, endedAt: null, status: 'LIVING'};
const unit = {id: '995310123456780005', awemeId, projectId: '91', enabled: true, parentEnabled: true,
  bidField: 'cpa_bid', bidFen: 38000, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 880000};
const detail = {partial: false, marketing: [unit], standard: [{id: '92', projectId: '92', awemeId}],
  tasks: [{id: '93', projectId: '92', enabled: true}], materials: []};
const bid = {at: stamp(40), operator: '合成投手', objectType: '单元', objectName: '合成广告',
  objectId: unit.id, title: '修改', changes: ['修改 出价: 380.00 -> 360.00']};
const points = [[8, 800, 1], [19, 1500, 2], [29, 2100, 5], [39, 3500, 9], [40, 3900, 10],
  [41, 4300, 11], [51, 4800, 11], [62, 6400, 16], [73, 7300, 18]];
const horizons = input => buildActionEvidence(input).map(row => row.minutes);

function receipt(db, orderBinding, source, delay) {
  const at = bid.at, requestId = '950001';
  const account = {...accounts[0], detail, detailAt: at, stale: false};
  const room = {...live, observedAt: at, liveByAccount: accountIds.map(accountId => ({accountId, at})),
    [Symbol.for('orgbravo.orderBinding')]: orderBinding(live)};
  const view = {company: 'orgbravo', version: '2.0', rooms: [room], accounts: [account], asOf: at};
  const target = {roomId, accountId: account.accountId, edition: 'marketing', id: unit.id, bidFen: 36000};
  const plan = operationPlan(view, target, source, at);
  plan.policyVersion = 'b'.repeat(64);
  if (source === 'managed') plan.leaseId = '960001';
  const store = operationsStore(db);
  store.reserve(requestId, '测试设备', store.owner, plan, at, at + 10_000);
  assert.ok(store.claim(requestId, store.owner, at + 50));
  assert.ok(store.send(requestId, store.owner, 0, at + 100, at + 10_000));
  if (delay === null) return;
  const value = readEvidence({...detail, marketing: [{...unit, bidFen: 36000}]}, plan.identity);
  const observed = {observedAt: at + delay, value};
  const receipt = archivedReceipt(store.get(requestId), observed);
  assert.ok(store.settle(requestId, 1, 'verified', observed, undefined, receipt));
}

function center(t, {samples = points, logs = [[bid], []], control, delay = 1500} = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = startedAt, view;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const {orderBinding, label} = createRoster({db, now, orderNames: {[awemeId]: '合成业务姓名'},
    orderAnchorIds: {'99110011': '合成业务姓名'}, anchorLabels: {[awemeId]: '合成展示名'}});
  const archive = createSessionArchive({db, now, orderBinding});
  const library = createKnowledgeRooms({db, now, orderBinding, label});
  const activity = createActivityStore(db);
  const history = createKnowledgeActivity({db});
  const endedAt = stamp(105);
  const closed = {...live, endedAt, status: 'END'};

  function record(room, m, spendFen, orderCount, lag, skew) {
    const through = stamp(m), unmatchedSpendFen = room.endedAt ? 0 : m * 2;
    at = through + lag;
    const sample = {...room, observedAt: at, ordersAt: at, partial: spendFen === null,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: spendFen === null ? 'unknown' : 'confirmed',
      sessionSpendFen: spendFen === null ? null : spendFen + unmatchedSpendFen,
      orderCount: orderCount === null ? null : orderCount + Number(!room.endedAt),
      spendByAccount: accountIds.map((accountId, i) => ({accountId, at, fen: i ? unmatchedSpendFen : spendFen})),
      costBasis: spendFen === null ? null : {firstAt: through - skew, through, spendFen, orderCount, unmatchedSpendFen}};
    view = {company: 'orgbravo', version: '2.0', asOf: at, rooms: [sample], accounts, health: {...health, directoryAt: at}};
    archive.record(view);
    library.record(view);
  }

  for (const [m, spend, count, status = 'LIVING', lag = 10_000, skew = 0] of samples.toSorted((a, b) => a[0] - b[0])) {
    record({...live, status}, m, spend, count, lag, skew);
  }
  if (control) receipt(db, orderBinding, control, delay);
  for (const [i, entries] of logs.entries()) {
    activity.remember(live, accountIds[i], detail, stamp(1));
    const last = endedAt + 5 * minute;
    activity.save(closed, accountIds[i], entries, {through: endedAt - 1, reconciled: last, last, status: 'ok', complete: true});
  }
  function read(ids = accountIds) {
    const [room] = library.reviewSessions(view, accountIds).sessions;
    const source = history.read({...room, orderBinding: orderBinding(room)}, new Set(ids), at);
    const facts = library.history(room);
    return {room, source, at, facts, complete: facts !== null && source.complete};
  }
  function settle(wait = 15, orders = 30) {
    record(closed, 105, 12000, orders, wait * minute, 0);
    return read();
  }
  return {db, read, settle};
}

test('同一笔跨日调价按三个实际时段分别核算，排除未配对差额、操作中的增量和日志原文', t => {
  const {db, read, settle} = center(t);
  const input = settle(), original = structuredClone(input);
  db.exec('PRAGMA query_only=ON');
  const rows = buildActionEvidence(input);
  const action = {at: bid.at, action: 'bid', edition: 'marketing', source: 'platform', direction: 'decrease'};
  const segment = (spendFen, orders, minutes) => ({spendFen, orders, durationMs: minutes * minute});
  assert.deepEqual(rows, [
    {...action, minutes: 10, before: segment(1400, 4, 10), after: segment(500, 0, 10)},
    {...action, minutes: 20, before: segment(2000, 7, 20), after: segment(2100, 5, 21)},
    {...action, minutes: 30, before: segment(2700, 8, 31), after: segment(3000, 7, 32)},
  ]);
  assert.deepEqual(input, original);
  assert.deepEqual(buildActionEvidence(read()), rows);
  assert.deepEqual(buildActionEvidence({...input, facts: input.facts.toReversed()}), rows);
  const data = {session: input.room, facts: input.facts, at: input.at, ...input.source};
  const originalWindows = operatorEvidence(data);
  assert.deepEqual(historicalEvidence(data), originalWindows);
  assert.deepEqual(originalWindows.windows.map(row => [row.status, row.before.durationMs, row.after.durationMs]),
    [['ready', 10 * minute, 10 * minute]]);
});

test('时段独立取样，缺少短期端点不阻止长期核对，零消耗与跨操作的分户读数不补齐', t => {
  const select = samples => horizons(center(t, {samples}).settle());
  assert.deepEqual(select(points.filter(([m]) => ![29, 62].includes(m))), [30]);
  assert.deepEqual(select(points.map(row => row[0] === 73 ? [73.5, 7300, 18] : row)), [10, 20]);
  assert.deepEqual(select(points.map(row => row[0] === 51 ? [51, 4300, 11] : row)), [20, 30]);
  assert.deepEqual(select(points.map(row => row[0] === 39 ? [...row, 'LIVING', minute + 1] : row)), []);
  assert.deepEqual(select(points.map(row => row[0] === 41 ? [...row, 'LIVING', 10_000, minute] : row)), []);
  assert.deepEqual(select([]), []);
});

test('协投户的其他调控及无核算读数的停播只排除受影响的时段', t => {
  const control = (m, operator) => center(t, {logs: [[bid], [{...bid, at: stamp(m), operator}]]}).settle();
  assert.deepEqual(horizons(control(55, '系统')), [10]);
  assert.deepEqual(horizons(control(66, '协投人员')), [10, 20]);
  assert.deepEqual(horizons(control(31, '协投人员')), []);
  const samples = [...points, [12, null, null, 'PAUSE'], [13, null, null, 'LIVING']];
  const input = center(t, {samples}).settle();
  assert.deepEqual(input.facts.filter(row => !row.paired).map(row => row.status), ['PAUSE', 'LIVING']);
  assert.deepEqual(horizons(input), [10, 20]);
});

test('两笔操作相隔三十分钟，十分钟可分别核对，二十分钟相互重叠，三十分钟包含其他操作', t => {
  const samples = [...points, [49, 4600, 11], [59, 6100, 14], [69, 6900, 17], [71, 7100, 18],
    [81, 8100, 20], [91, 9100, 23], [101, 10100, 27]];
  const budget = {...bid, at: stamp(70), changes: ['日预算: 500 -> 600']};
  const input = center(t, {samples, logs: [[bid], [budget]]}).settle();
  assert.deepEqual(buildActionEvidence(input).map(row => [row.at, row.minutes, row.action, row.direction]),
    [[bid.at, 10, 'bid', 'decrease'], [budget.at, 10, 'budget', 'increase']]);
});

test('人工回执与平台回响只算一笔，待核、迟报和托管记录均不能作为投手操作', t => {
  const logs = [[{...bid, operator: 'API'}], []];
  const verified = center(t, {logs, control: 'manual'}).settle();
  const rows = buildActionEvidence(verified);
  assert.deepEqual(rows.map(row => [row.source, row.minutes]), [['manual', 10], ['manual', 20], ['manual', 30]]);
  for (const settings of [{}, {control: 'managed'}, {control: 'manual', delay: null}, {control: 'manual', delay: 3 * minute}]) {
    assert.deepEqual(buildActionEvidence(center(t, {logs, ...settings}).settle()), []);
  }
});

test('开关、调价和溢价按原值与新值识别方向，未能确定投放版本的项目不参与比较', t => {
  for (const [objectType, objectId, change, action, edition, direction] of [
    ['项目', '92', '状态: 暂停 -> 正常', 'enable', 'standard', 'increase'],
    ['单元', unit.id, '状态: 正常 -> 暂停', 'pause', 'marketing', 'decrease'],
    ['单元', unit.id, '出价: 20 -> 30', 'bid', 'marketing', 'increase'],
    ['定向溢价任务', '93', '增幅: 15% -> 10%', 'adjust', 'task', 'decrease'],
  ]) {
    const entry = {...bid, objectType, objectId, changes: [change]};
    const rows = buildActionEvidence(center(t, {logs: [[entry], []]}).settle());
    assert.deepEqual(rows.map(row => [row.action, row.edition, row.direction]), Array(3).fill([action, edition, direction]));
  }
  const project = {...bid, objectType: '项目', objectId: unit.projectId};
  const {db, settle, read} = center(t, {logs: [[project], []]});
  const input = settle();
  assert.equal(input.source.events[0].edition, 'marketingProject');
  assert.deepEqual(horizons(input), [10, 20, 30]);
  db.prepare('UPDATE td_activity_session SET owners=?').run(JSON.stringify([[unit.projectId, awemeId]]));
  const pending = read();
  assert.deepEqual(pending.source.events, [{...input.source.events[0], edition: 'project'}]);
  assert.deepEqual(horizons(pending), []);
});

test('下播时点可作末端，按成熟回执的同场累计差额计算，后续补单后整笔停止引用', t => {
  const samples = [...points, [43, 4400, 11], [75, 7500, 18], [85, 8500, 22], [95, 9500, 26]];
  const {settle} = center(t, {samples, logs: [[{...bid, at: stamp(74)}], []]});
  assert.deepEqual(horizons(settle(14)), []);
  const rows = buildActionEvidence(settle());
  assert.deepEqual(rows.map(row => row.minutes), [10, 20, 30]);
  assert.deepEqual(rows.at(-1).after, {durationMs: 30 * minute, spendFen: 4500, orders: 12});
  assert.deepEqual(horizons(settle(16, 31)), []);
});

test('户组权限不全、日志缺失、采样校验损坏和实单回执尚未成熟时不生成任何时段', t => {
  const {db, settle, read} = center(t);
  assert.deepEqual(horizons(settle(14)), []);
  const input = settle();
  assert.deepEqual(horizons(input), [10, 20, 30]);
  assert.deepEqual(horizons({...input, complete: false}), []);
  assert.deepEqual(horizons(read(accountIds.slice(0, 1))), []);
  db.prepare('UPDATE td_knowledge_pairs SET spendFen=0 WHERE through=?').run(stamp(29));
  assert.equal(read().facts, null);
  assert.deepEqual(horizons(read()), []);
  assert.deepEqual(horizons(center(t, {logs: [[bid]]}).settle()), []);
});

test('只用最后一次可核实订正之后的新样本，未能定位订正或终值补单后不复用原时段', t => {
  const samples = [...points, [12, 1400, 3], [13, 1300, 2]];
  const {settle} = center(t, {samples});
  const input = settle();
  assert.equal(input.room.corrected, true);
  assert.equal(input.room.receiptCorrected, false);
  assert.deepEqual(horizons(input), [10, 20]);
  assert.deepEqual(horizons({...input, facts: input.facts.filter(row => !row.corrected)}), []);
  const revised = settle(16, 31);
  assert.equal(revised.room.receiptCorrected, true);
  assert.deepEqual(horizons(revised), []);
});
