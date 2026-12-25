import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {learningDirectory, learningFact} from '../src/orgbravo/learning-evidence.mjs';
import {learningPatterns} from '../src/orgbravo/learning-patterns.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';

const minute = 60_000;
const accountId = '98765432101234567001', awemeId = '合成主播甲';

function ledger(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createLearningStore({db, scope: 'd'.repeat(64)});
  function record(day, elapsed, sessionSpendFen, orderCount, {delay, partial = false, key = 'a'} = {}) {
    const startedAt = Date.UTC(2026, 10, day);
    const through = startedAt + elapsed * minute;
    const endedAt = delay === undefined ? null : through;
    const at = through + (delay ?? 0) * minute;
    const roomId = String(810000000000000000n + BigInt(day));
    const room = {roomId, awemeId, anchorId: '801', accountIds: [accountId], startedAt, endedAt,
      learningKey: key?.repeat(64) ?? null, anchorName: '合成场次' + day, status: endedAt ? 'END' : 'LIVING',
      observedAt: at, ordersAt: at, partial, sessionSpendFen, orderCount,
      spendByAccount: [{accountId, at, fen: sessionSpendFen}],
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      costBasis: {firstAt: through, through, orderCount, spendFen: sessionSpendFen, unmatchedSpendFen: 0}};
    const directory = learningDirectory({company: 'orgbravo', version: '2.0', asOf: at, rooms: [room],
      health: {directoryReady: true, ordersEnabled: true}, controlAccountIds: [],
      accounts: [{accountId, awemes: [{awemeId}]}]}, at);
    const fact = learningFact({room, directory, previous: store.get('session', roomId), digest: store.digest, at});
    assert.ok(fact);
    store.transaction(() => store.append('session', roomId, fact, at));
    return fact;
  }
  const sessions = () => store.list('session');
  const facts = () => store.list('session', {versions: true});
  return {record, sessions, facts};
}

test('未设经营目标时按绑定汇总，按总消耗、总单量及实际时长计算，成熟零单仍计入', t => {
  const {record, sessions, facts} = ledger(t);
  const first = record(1, 90, 3600, 4, {delay: 15});
  record(2, 30, 600, 0, {delay: 20});
  record(3, 10, 300, 0);
  record(4, 10, 500, 0, {delay: 14});
  record(5, 15, 700, 1, {delay: 15, partial: true});
  const other = record(6, 20, 900, 0, {key: 'b', delay: 15});
  record(7, 10, 99999, 99, {key: null, delay: 15});
  const rows = sessions().map(row => row.roomId === first.roomId ? {...row, manual: true} : row);
  const result = learningPatterns(rows, facts());
  assert.equal(result.length, 2);
  const {stages, ...group} = result.find(item => item.binding === first.binding);
  assert.deepEqual(group, {binding: first.binding, awemeId, anchorName: '合成场次5',
    totalRooms: 5, rooms: 2, pendingRooms: 2, incompleteRooms: 1, manualRooms: 1, correctedRooms: 0,
    zeroOrderRooms: 1, spendFen: 4200, orders: 4, costFen: 1050, durationMs: 120 * minute,
    ordersPerHour: 2, spendFenPerHour: 2100});
  assert.deepEqual(stages.map(s => [s.stage, s.eligibleRooms, s.rooms, s.provisional, s.orders, s.costFen]),
    [['opening', 2, 1, false, 0, null], ['steady', 1, 0, false, null, null], ['late', 0, 0, false, null, null]]);
  const zero = result.find(item => item.binding === other.binding);
  assert.equal(zero.ordersPerHour, 0);
  assert.equal(zero.costFen, null);
  assert.equal(zero.spendFenPerHour, 2700);
  assert.doesNotMatch(JSON.stringify(result), new RegExp([accountId, first.roomId, 'learningKey', 'target', 'note'].join('|')));
});

test('阶段按开播时间分段，优先取完整边界，时序打乱、重复读数、跨绑定和未来证据不影响结果', t => {
  const {record, sessions, facts} = ledger(t);
  record(1, 29, 1400, 1);
  const opening = record(1, 30, 1500, 2);
  record(1, 31, 1600, 2);
  record(1, 120, 5100, 3);
  const end = record(1, 150, 6000, 3, {delay: 15});
  const input = facts();
  const before = structuredClone(input);
  const result = learningPatterns(sessions(), input);
  const [group] = result;
  assert.deepEqual(input, before);
  assert.deepEqual(group.stages.map(s => [s.stage, s.eligibleRooms, s.rooms, s.durationMs / minute,
    s.spendFen, s.orders, s.zeroOrderRooms, s.costFen, s.provisional]), [
    ['opening', 1, 1, 30, 1500, 2, 0, 750, true], ['steady', 1, 1, 90, 3600, 1, 0, 3600, true],
    ['late', 1, 1, 30, 900, 0, 1, null, true]]);
  assert.equal(group.stages[1].spendFenPerHour, 2400);
  assert.equal(group.stages[1].ordersPerHour, 2 / 3);
  const unrelated = [{binding: 'other'}, {roomId: '2'}, {startedAt: opening.startedAt - 1}, {evidenceAt: end.evidenceAt + 1}];
  assert.deepEqual(learningPatterns([opening, end, end], [...input, ...input].reverse()
    .concat(unrelated.map(change => ({...opening, ...change, corrected: true})))), result);
});

test('只用阶段以内且距边界至多两分钟的读数，不跨段摊补或把缺失值当作零单', t => {
  const {record, sessions, facts} = ledger(t);
  record(1, 29, 900, 1);
  record(1, 31, 1100, 2);
  record(1, 118, 2200, 4);
  record(1, 122, 2400, 5);
  record(1, 150, 2800, 6, {delay: 15});
  record(2, 27, 500, 1);
  record(2, 30, 600, 1, {partial: true});
  record(2, 33, 900, 2);
  record(2, 120, 1000, 3, {delay: 15});
  const [group] = learningPatterns(sessions(), facts());
  assert.deepEqual(group.stages.map(s => [s.eligibleRooms, s.rooms, s.durationMs / minute, s.spendFen, s.orders]),
    [[2, 1, 29, 900, 1], [2, 1, 87, 1100, 2], [1, 1, 28, 400, 1]]);
  assert.equal(group.orders, 9);
});

test('同一下播截止补单后只使用成熟终值，不把迟到订单分配到早期或后续阶段', t => {
  const {record, sessions, facts} = ledger(t);
  record(1, 30, 2000, 1);
  record(1, 60, 3500, 2, {delay: 0});
  const [pending] = learningPatterns(sessions(), facts());
  assert.equal(pending.pendingRooms, 1);
  assert.equal(pending.rooms, 0);
  assert.equal(pending.spendFen, null);
  assert.equal(pending.ordersPerHour, null);
  record(1, 60, 3500, 4, {delay: 15});
  record(2, 20, 700, 0, {delay: 0});
  record(2, 20, 700, 1, {delay: 20});
  const [group] = learningPatterns(sessions(), facts());
  assert.deepEqual([group.rooms, group.orders, group.correctedRooms], [2, 5, 2]);
  assert.deepEqual(group.stages.map(s => [s.eligibleRooms, s.rooms, s.orders, s.provisional]),
    [[2, 1, 1, false], [1, 0, null, false], [0, 0, null, false]]);
});

test('同刻矛盾、数据回退或跨截止观测不能作为分段证据，整场仍按独立终值核算', t => {
  const {record, sessions, facts} = ledger(t);
  const sample = record(1, 30, 1500, 2);
  const end = record(1, 50, 3000, 4, {delay: 15});
  const lower = {...sample, orderCount: 1, paired: {...sample.paired, orderCount: 1}};
  const regress = {...lower, evidenceAt: lower.evidenceAt + minute, ordersAt: lower.ordersAt + minute,
    observedAt: lower.observedAt + minute, paired: {...lower.paired, through: lower.paired.through + minute}};
  const conflict = {...sample, paired: {...sample.paired, firstAt: sample.paired.firstAt - 1, through: sample.paired.through - 1}};
  for (const bad of [[sample, lower], [sample, conflict], [conflict, sample], [sample, regress], [{...sample, orderCount: 3}],
    [{...sample, paired: {...sample.paired, unmatchedSpendFen: 1}}], [{...sample, ordersAt: sample.ordersAt - 1}]]) {
    const [group] = learningPatterns(sessions(), bad);
    assert.equal(group.rooms, 1);
    assert.ok(group.stages.every(stage => stage.rooms === 0 && stage.spendFen === null));
  }
  assert.deepEqual(learningPatterns([end, {...end, orderCount: 0}], facts()), []);
  assert.deepEqual(learningPatterns([], facts()), []);
});

test('多户采样跨过阶段起点时只保留边界内的部分，超出安全整数的总额不计算单价和消耗速度', t => {
  const {record, sessions} = ledger(t);
  const boundary = record(1, 30, 0, 0);
  const end = record(1, 60, 600, 1, {delay: 15});
  const staggered = {...boundary, paired: {...boundary.paired, firstAt: boundary.paired.firstAt - 1000}};
  const [group] = learningPatterns(sessions(), [staggered]);
  assert.deepEqual(group.stages.map(row => row.rooms), [1, 0, 0]);
  const max = Number.MAX_SAFE_INTEGER;
  const other = {...end, roomId: '999', sessionSpendFen: max, paired: {...end.paired, spendFen: max}};
  const [summary] = learningPatterns([end, other], []);
  assert.deepEqual([summary.rooms, summary.orders, summary.spendFen, summary.costFen, summary.spendFenPerHour],
    [2, 2, null, null, null]);
});
