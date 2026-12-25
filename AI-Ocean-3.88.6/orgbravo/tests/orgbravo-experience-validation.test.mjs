import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {buildSessionReview} from '../src/orgbravo/experience-review.mjs';
import {validateSessionReviews} from '../src/orgbravo/experience-validation.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {staleMs} from '../src/orgbravo/learning-policy.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-12-07T08:00:00+08:00');
const accountIds = ['991234567890123456789010', '991234567890123456789020'];
const awemeId = 'validation_room', anchorId = '99123456789012345701';
const id = i => String(99123456789012345801n + BigInt(i));
const reference = rows => validateSessionReviews(rows, Math.max(...rows.map(row => row.ordersAt))).get(id(0));
const result = rows => {
  const {status, support, against} = reference(rows);
  return [status, support, against];
};

function session(i) {
  const startedAt = start + (i + 2 * Math.floor(i / 5)) * day;
  const endedAt = startedAt + 60 * minute;
  return {roomId: id(i), awemeId, anchorId, accountIds, startedAt, endedAt, ordersAt: endedAt + 15 * minute,
    observedAt: endedAt + 15 * minute, binding: 'a'.repeat(64), status: 'END', source: 'archive', mature: true, complete: true,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    identified: true, corrected: false, sessionSpendFen: 3000, orderCount: 3,
    hypothesis: {metric: 'cost', from: 'session', to: 'session', direction: 'atMost', stages: [],
      text: '同组同期开播，有消耗的场次仍有实单且每单成本不高于本场。'}};
}

function series(signs) {
  return [...signs].map((sign, i) => ({...session(i), sessionSpendFen: sign === '-' ? 3001 : 3000,
    orderCount: sign === '0' ? 0 : 3}));
}

test('中心四场归档同时回填，按原双回执逐场回测，来源不自证', () => {
  using db = new DatabaseSync(':memory:');
  let at = start;
  const now = () => at;
  const {orderBinding, label} = createRoster({db, now, orderNames: {[awemeId]: '验证平台'}, anchorLabels: {[awemeId]: '验证主播'}});
  const archive = createSessionArchive({db, now, orderBinding});
  const accounts = accountIds.map(accountId => ({accountId, awemes: [{awemeId, name: '验证主播'}]}));
  const full = rooms => ({company: 'orgbravo', version: '2.0', asOf: at, accounts, rooms,
    health: {directoryReady: true, ordersEnabled: true, directoryAt: at, directory: {accounts: 2, rooms: 2, awemes: 2}}});
  for (let i = 0; i < 4; i++) {
    const {roomId, startedAt, endedAt, ordersAt, observedAt, sessionSpendFen, orderCount} = session(i);
    at = ordersAt;
    archive.record(full([{roomId, anchorId, awemeId, accountIds, startedAt, endedAt, ordersAt, observedAt,
      sessionSpendFen, orderCount, status: 'END', partial: false,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      spendByAccount: accountIds.map((accountId, n) => ({accountId, at, fen: n ? sessionSpendFen : 0})),
      costBasis: {firstAt: endedAt, through: endedAt, spendFen: sessionSpendFen, orderCount, unmatchedSpendFen: 0}}]));
  }
  at += day;
  const library = createKnowledgeRooms({db, now, orderBinding, label});
  library.record(full([]));
  const {sessions, facts} = library.read(full([]), accountIds);
  assert.equal(sessions.length, 4);
  assert.ok(sessions.every(row => row.evidenceAt === at));
  const rows = sessions.reverse().map(room => {
    const {hypothesis} = buildSessionReview({room: {...room, facts}, previous: [],
      operator: {complete: false, windows: [], interference: []}, decisions: [], at});
    return {...room, hypothesis};
  });
  const all = validateSessionReviews(rows, at);
  assert.deepEqual([...all.values()].map(row => [row.status, row.support, row.against]), [
    ['validated', 3, 0], ['preliminary', 2, 0], ['preliminary', 1, 0], ['candidate', 0, 0],
  ]);
  assert.deepEqual(all.get(id(0)).supportRoomIds, [id(3), id(2), id(1)]);
  assert.doesNotMatch(JSON.stringify([...all.values()]), /binding|验证平台|执行调控|允许托管/u);
});

test('同一主播、完整户组、北京时间工作日类型及六小时开播时段均须一致', () => {
  const [source, next] = series('++');
  const shifted = offset => Object.fromEntries(['startedAt', 'endedAt', 'ordersAt', 'observedAt']
    .map(key => [key, next[key] + offset]));
  for (const change of [{binding: 'b'.repeat(64)}, {awemeId: 'other'}, {anchorId: '1234'}, {accountIds: accountIds.slice(0, 1)},
    {accountIds: [accountIds[0], accountIds[0]]}, {accountIds: []}, {binding: ''}, {identified: false},
    {company: 'other'}, {demo: true}, shifted(4 * day), shifted(4 * 60 * minute)]) {
    assert.deepEqual(result([source, {...next, ...change}]), ['candidate', 0, 0]);
  }
  const visible = {...next, ...shifted(4 * 60 * minute - 1), anchorName: '新展示名', accountIds: accountIds.toReversed()};
  assert.deepEqual(result([source, visible]), ['preliminary', 1, 0]);
});

test('双回执成熟前开播、缺数、零消耗、未核定与回退数据均不算支持或反例', () => {
  const [source, next] = series('++');
  const at = next.ordersAt;
  for (const change of [{ordersAt: at - 1}, {observedAt: next.endedAt - 1}, {status: 'LIVING'},
    {orderCount: null}, {sessionSpendFen: null}, {orderCount: -1}, {orderCount: 0.1}, {sessionSpendFen: 0},
    {mature: false}, {complete: false}, {partial: true}, {ordersPartial: true}, {reportRegressed: true},
    {dataIssue: 'overlap'}, {source: 'demo'}, {paired: null}, {conflict: true}]) {
    assert.deepEqual(result([source, {...next, ...change}]), ['candidate', 0, 0]);
  }
  for (const field of ['ordersAt', 'observedAt']) {
    const sameTime = {...source, [field]: next.startedAt};
    assert.deepEqual(result([sameTime, next]), ['candidate', 0, 0]);
    assert.deepEqual(result([{...sameTime, [field]: next.startedAt - 1}, next]), ['preliminary', 1, 0]);
    const future = {...next, [field]: at + 1};
    const before = validateSessionReviews([source, future], at);
    assert.equal(before.get(source.roomId).status, 'candidate');
    assert.equal(before.has(next.roomId), false);
  }
  assert.equal(validateSessionReviews([source], NaN).size, 0);
  assert.equal(validateSessionReviews([{...source, hypothesis: null}], at).get(id(0)).status, 'observation');
});

test('同场去重，冲突回执与重叠房间排除，订正后由原双回执生效时间重新计票', () => {
  const rows = series('++++');
  const [source, second, third, last] = rows;
  const original = structuredClone(rows);
  const confirmed = reference(rows);
  const reordered = {...second, accountIds: accountIds.toReversed()};
  assert.deepEqual(reference([...rows.toReversed(), source, third, reordered]), confirmed);
  const conflict = {...last, orderCount: 1};
  assert.deepEqual(result([...rows, conflict]), ['preliminary', 2, 0]);
  assert.deepEqual(result([conflict, ...rows]), ['preliminary', 2, 0]);
  const regression = {...last, observedAt: last.observedAt + 1, ordersAt: last.ordersAt - 1};
  assert.deepEqual(validateSessionReviews([...rows, regression], regression.observedAt).get(id(0)).supportRoomIds, [id(2), id(1)]);
  assert.deepEqual(result([...rows, {...second, roomId: id(8)}]), ['preliminary', 2, 0]);
  const revised = {...conflict, corrected: true, ordersAt: last.ordersAt + 1};
  assert.deepEqual(validateSessionReviews([...rows, revised], last.ordersAt).get(id(0)), confirmed);
  const current = reference([revised, ...rows]);
  assert.deepEqual([current.supportRoomIds, current.againstRoomIds], [[id(2), id(1)], [id(3)]]);
  const revision = {...source, corrected: true, ordersAt: second.ordersAt};
  assert.deepEqual(result([...rows, revision]), ['preliminary', 2, 0]);
  assert.deepEqual(result([...rows, {...revision, complete: false}]), ['observation', 0, 0]);
  assert.deepEqual(rows, original);
});

test('按来源场原始数值比较成本及出单速度，正消耗零单单独验证，不套用后续场假设', () => {
  const [source, next] = series('++');
  const against = reference(series('++-0'));
  assert.deepEqual(against.againstRoomIds, [id(3), id(2)]);
  const large = Number.MAX_SAFE_INTEGER - 1;
  assert.deepEqual(result([{...source, sessionSpendFen: large, orderCount: large - 1},
    {...next, sessionSpendFen: large - 1, orderCount: large - 2}]), ['disputed', 0, 1]);
  const zero = {...source, orderCount: 0, hypothesis: {...source.hypothesis, metric: 'zero', direction: 'zero', text: '有消耗但零单。'}};
  assert.deepEqual(result([zero, next]), ['disputed', 0, 1]);
  assert.deepEqual(result([zero, {...next, orderCount: 0}]), ['preliminary', 1, 0]);
  const pace = {...source, hypothesis: {...source.hypothesis, metric: 'ordersPerHour', direction: 'atLeast', text: '每小时至少三单。'}};
  assert.deepEqual(result([pace, {...next, endedAt: next.endedAt - 1}]), ['preliminary', 1, 0]);
  assert.deepEqual(result([pace, {...next, startedAt: next.startedAt - 1}]), ['disputed', 0, 1]);
});

test('分段按原始证据复核同一指标，缺失、订正和相互矛盾的窗口不计反例', () => {
  const [source, next] = series('++');
  const opening = {stage: 'opening', spendFen: 1000, orders: 1, durationMs: 30 * minute};
  const steady = {...opening, stage: 'steady', spendFen: 2000, orders: 2};
  const hypothesis = {metric: 'cost', from: 'opening', to: 'steady', direction: 'equal', stages: [opening, steady],
    text: '两段均有实单，且实单成本相同。'};
  const first = {...source, hypothesis};
  const second = {...next, hypothesis: {...next.hypothesis, stages: [steady, opening]}};
  assert.deepEqual(result([first, second]), ['preliminary', 1, 0]);
  assert.deepEqual(result([first, {...second, corrected: true}]), ['candidate', 0, 0]);
  assert.deepEqual(result([{...first, corrected: true}, second]), ['observation', 0, 0]);
  const scenarios = stages => result([first, {...next, hypothesis: {...next.hypothesis, stages}}]);
  for (const stages of [null, [], [opening], [steady, steady], [opening, steady, steady],
    [opening, {...steady, orders: 3}], [opening, {...steady, durationMs: 0}], [opening, {...steady, spendFen: null}],
    [{...opening, durationMs: 20 * minute}, steady], [{...opening, durationMs: 29 * minute}, {...steady, durationMs: 31 * minute}]]) {
    assert.deepEqual(scenarios(stages), ['candidate', 0, 0]);
  }
  assert.deepEqual(scenarios([opening, {...steady, orders: 0}]), ['disputed', 0, 1]);
  const pace = {...first, hypothesis: {...hypothesis, metric: 'ordersPerHour', direction: 'higher', text: '后段每小时单量更高。'}};
  assert.deepEqual(result([pace, second]), ['preliminary', 1, 0]);
  assert.deepEqual(result([pace, next]), ['candidate', 0, 0]);
});

test('后续场即使提出开场假设，也用其原始中段和尾段回测来源场的尾段成本判断', () => {
  function review(i, snapshots) {
    const sessionRow = session(i);
    const {roomId, binding, startedAt} = sessionRow;
    const endedAt = startedAt + 150 * minute, at = endedAt + 15 * minute;
    const measured = (through, spendFen, orderCount) => ({roomId, binding, startedAt, status: 'LIVING',
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      ordersAt: through, observedAt: through, evidenceAt: through, corrected: false, complete: true,
      sessionSpendFen: spendFen, orderCount, paired: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: 0}});
    const facts = snapshots.map(([offset, spendFen, orders]) => measured(startedAt + offset * minute, spendFen, orders));
    const room = {...sessionRow, ...measured(endedAt, 5000, 6), status: 'END', endedAt, facts,
      observedAt: at, ordersAt: at, evidenceAt: at};
    return {...room, ...buildSessionReview({room, previous: [], decisions: [], at})};
  }
  const first = review(0, [[31, 1000, 1], [120, 4000, 3]]);
  const next = review(1, [[30, 1000, 1], [120, 4000, 3]]);
  const third = review(2, [[30, 1000, 1], [120, 3500, 5]]);
  assert.deepEqual([first, next, third].map(row => row.hypothesis.from), ['steady', 'opening', 'opening']);
  const {supportRoomIds, againstRoomIds} = reference([first, next, third]);
  assert.deepEqual([supportRoomIds, againstRoomIds], [[id(1)], [id(2)]]);
});

test('三场支持还须通过近期权重、时效与连续反例检查，降级仍保留全部来源', () => {
  assert.deepEqual(result(series('++++-')), ['validated', 3, 1]);
  assert.deepEqual(result(series('++-+-+')), ['disputed', 3, 2]);
  assert.deepEqual(result(series('++++--')), ['disputed', 3, 2]);
  assert.deepEqual(result(series('++++---++++')), ['disputed', 7, 3]);
  const rows = series('++++++++++++');
  const last = rows.at(-1);
  assert.equal(validateSessionReviews(rows, last.endedAt + staleMs).get(id(0)).status, 'validated');
  const stale = validateSessionReviews(rows, last.endedAt + staleMs + 1).get(id(0));
  assert.deepEqual([stale.status, stale.support, stale.against], ['preliminary', 11, 0]);
  const few = rows.slice(0, 4);
  assert.equal(validateSessionReviews(few, few.at(-1).endedAt + 50 * day).get(id(0)).status, 'preliminary');
});
