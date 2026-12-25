import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../core/src/simple/today-live-rooms-time.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, start = Date.UTC(2026, 10, 4, 1);
const accountId = '380701', accountIds = [accountId], roomId = '380702', awemeId = '目标核对';
const scope = 'a'.repeat(64), signal = new AbortController().signal;
const goal = {targetCostFen: 1200, targetOrders: 20};
const secondGoal = {targetCostFen: 1300, targetOrders: 24};
const measurement = {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'};
const time = n => start + n * minute;
const load = (company, module) => import('../' + company + '/src/' + company + '/' + module + '.mjs');

function observation(company, n, options) {
  const {paid = n, through = n, end, configured, fields} = options;
  const asOf = time(n), endedAt = end ? time(end) : null, cutoff = endedAt ?? time(through);
  const spend = (end ?? through) * 200;
  const room = {roomId, company, accountIds, anchorId: '380703', awemeId, learningKey: 'e'.repeat(64),
    startedAt: start, endedAt, observedAt: asOf, status: end ? 'END' : 'LIVING'};
  if (company === 'orgbravo') {
    Object.assign(room, {partial: false, sessionSpendFen: spend, orderCount: paid, ordersAt: asOf,
      spendByAccount: [{accountId, at: asOf, fen: spend}],
      costBasis: {firstAt: cutoff, through: cutoff, spendFen: spend, orderCount: paid, unmatchedSpendFen: 0}},
    measurement, fields);
  } else {
    Object.assign(room, {adEligible: true, dataIssue: 'binding', partial: true, orderCount: 999, ordersAt: asOf,
      sessionSpendFen: 99999, adSamples: [{accountId, at: end ? asOf : cutoff, paid, fen: spend}]});
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', ordersEnabled: false, adScope: 'room',
      targetCostFen: configured?.targetCostFen, targetCount: configured?.targetOrders}, asOf);
  }
  return {company, version: '2.0', asOf, rooms: [room], controlAccountIds: accountIds,
    accounts: [{accountId, awemes: [{awemeId}]}], health: {directoryReady: true, directoryAt: asOf,
      ordersEnabled: company === 'orgbravo', knowledge: {local: true, admin: true, read: true, revision: 'b'.repeat(64)}}};
}

async function notebook(t, company) {
  const {createLearning} = await load(company, 'learning');
  const {createLearningStore} = await load(company, 'learning-store');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createLearningStore({db, scope});
  let view, at, service;
  function restart() {
    service = createLearning({db, scope, now: () => at, demo: false});
  }
  function read(n, options = {}) {
    view = observation(company, n, options);
    at = view.asOf;
    service.observe(view);
    return store.get('session', roomId);
  }
  const request = body => service.request(body, {view, signal});
  const detail = () => request({action: 'detail', roomId});
  async function tag(n, target, note) {
    at = time(n);
    const {session: {roomToken, updatedAt}} = await detail();
    await request({action: 'annotate', roomId, roomToken, updatedAt, ...target, note, manual: false, product: '', promotion: false});
    return store.get('annotation', roomId);
  }
  restart();
  function archive(n, fields) {
    const {anchorId, startedAt, endedAt, learningKey, sessionSpendFen} = store.get('session', roomId);
    at = time(n);
    view = {...view, asOf: at, rooms: [], health: {...view.health, directoryAt: at}};
    service.observe(view);
    const room = {roomId, accountIds, awemeId, anchorId, startedAt, endedAt, learningKey,
      sessionSpendFen, ordersAt: at, observedAt: at, ...fields};
    service.recordArchive({day: beijingDay(endedAt), asOf: at, rows: [room], truncated: false});
    return store.get('session', roomId);
  }
  return {read, detail, store, tag, restart, archive, save(n, target) {
    at = time(n);
    return service.saveGoal(roomId, target);
  }};
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 缺目标保留在播事实，保存后等待新读数，目标版本随有效变更冻结', async t => {
    const f = await notebook(t, company);
    const first = f.read(5);
    assert.equal(first.complete, true);
    assert.equal(first.goalAtObservation, undefined);
    assert.equal(first.orderCount, 5);
    f.save(7, goal);
    assert.deepEqual(f.store.list('point'), []);
    assert.equal(f.read(8, {through: 6, paid: 6}).goalAtObservation, undefined);
    assert.deepEqual(f.store.list('point'), []);
    const observed = f.read(9).goalAtObservation;
    assert.deepEqual(observed, {...goal, accountId: null, goalVersion: 1, goalSource: 'personal', goalAt: time(7)});
    const [prior] = f.store.list('point');
    assert.equal(prior.through, time(9));
    assert.equal(prior.goalAt, time(7));
    assert.equal(prior.goalVersion, 1);
    assert.deepEqual((await f.detail()).events.at(-1).goal, null);
    const changed = await f.tag(10, secondGoal, '');
    assert.partialDeepStrictEqual(changed, {...secondGoal, goalVersion: 2, goalSource: 'manual', goalAt: time(10)});
    const note = await f.tag(11, secondGoal, '只更新备注');
    assert.partialDeepStrictEqual(note, {...secondGoal, goalVersion: 2, goalSource: 'manual', goalAt: time(10)});
    f.restart();
    assert.deepEqual(f.read(19).goalAtObservation, {...secondGoal, accountId: null, goalVersion: 2, goalSource: 'manual', goalAt: time(10)});
    assert.deepEqual(f.store.get('point', prior.id), prior);
    assert.match(f.store.get('sample', prior.id).reason, /目标/u);
    assert.deepEqual(f.store.list('session', {roomId, versions: true}).at(-1), first);
  });

  test(company + ' 事后标注与同一截止的迟到订正均不能给未设目标的场次补预测', async t => {
    const f = await notebook(t, company);
    f.read(5);
    const end = f.read(15, {end: 15});
    assert.equal(end.goalAtObservation, undefined);
    await f.tag(16, goal, '下播后备注');
    const settled = f.read(30, {end: 15, paid: 17});
    assert.ok(settled.mature);
    assert.ok(settled.corrected);
    assert.ok(f.store.list('session', {roomId, versions: true}).every(row => !row.goalAtObservation));
    assert.deepEqual(f.store.list('point'), []);
    assert.deepEqual(f.store.list('card'), []);
    assert.equal((await f.detail()).session.orderCount, 17);
  });

  test(company + ' 下播后改标不会改变首次收场时的目标', async t => {
    const f = await notebook(t, company);
    f.read(5);
    f.save(6, goal);
    f.read(10);
    const end = f.read(20, {end: 20});
    assert.deepEqual(end.goalAtObservation, {...goal, accountId: null, goalSource: 'personal', goalVersion: 1, goalAt: time(6)});
    await f.tag(21, secondGoal, '');
    const final = f.read(35, {end: 20, paid: 22});
    assert.deepEqual(final.goalAtObservation, end.goalAtObservation);
    const [point] = f.store.list('point');
    assert.partialDeepStrictEqual(point, {...goal, goalSource: 'personal', goalAt: time(6), goalVersion: 1});
    assert.partialDeepStrictEqual(f.store.get('sample', point.id), {...goal, goalAt: time(6), goalVersion: 1});
  });

  test(company + ' 迟到读数按截止时目标留证，补单风险只使用收场时已知版本', async t => {
    const f = await notebook(t, company);
    f.read(5, {paid: 1});
    f.save(6, goal);
    const known = f.read(7, {paid: 1}).goalAtObservation;
    f.save(9, {...secondGoal, targetCostFen: 9000});
    assert.deepEqual(f.read(10, {through: 8, paid: 1}).goalAtObservation, known);
    const ended = f.read(12, {end: 8, paid: 1});
    assert.deepEqual(ended.goalAtObservation, known);
    assert.partialDeepStrictEqual(f.store.get('delay', roomId), {...goal, goalVersion: 1, goalAt: time(6)});
    assert.deepEqual(f.store.list('point').map(row => row.through), [time(7)]);
  });

  test(company + ' 旧标签只按原登记时间使用，未写明的来源保持为旧版', async t => {
    const f = await notebook(t, company);
    const {binding} = f.read(5);
    const tag = {...goal, roomId, binding, accountId: null, updatedAt: time(6),
      product: '', note: '', promotion: false, manual: false};
    f.store.transaction(() => f.store.append('annotation', roomId, tag, tag.updatedAt));
    const next = f.read(7);
    assert.deepEqual(next.goalAtObservation, {...goal, accountId: null, goalAt: time(6), goalSource: 'legacy', goalVersion: 1});
    assert.deepEqual(f.store.get('annotation', roomId), tag);
    assert.equal(f.store.list('point')[0].goalSource, 'legacy');
  });
}

test('企业甲自动目标随已核实的整场广告归因读数切换，回到原值仍为新版本', async t => {
  const f = await notebook(t, 'orgalpha');
  const original = f.read(5, {configured: goal});
  assert.deepEqual(original.goalAtObservation, {...goal, accountId: null, goalSource: 'ad', goalVersion: 1, goalAt: time(5)});
  assert.deepEqual(f.read(6, {configured: goal}).goalAtObservation, original.goalAtObservation);
  const changed = f.read(7, {configured: secondGoal});
  assert.notEqual(changed.binding, original.binding);
  assert.deepEqual(changed.goalAtObservation, {...secondGoal, accountId: null, goalSource: 'ad', goalVersion: 2, goalAt: time(7)});
  assert.equal(changed.firstSeenAt, time(7));
  const last = f.read(8, {configured: goal});
  assert.deepEqual(last.goalAtObservation, {...goal, accountId: null, goalSource: 'ad', goalVersion: 3, goalAt: time(8)});
  assert.deepEqual(f.store.list('point').map(row => row.goalVersion), [3, 2, 1]);
});

test('企业甲同场自动目标中断后恢复，缺少目标期间不生成预测，重启后继续递增版本', async t => {
  const f = await notebook(t, 'orgalpha');
  const first = f.read(5, {configured: goal});
  assert.equal(first.goalAtObservation.goalVersion, 1);
  assert.equal(f.read(6).goalAtObservation, undefined);
  f.restart();
  assert.equal(f.read(7).goalAtObservation, undefined);
  const next = f.read(8, {configured: goal});
  assert.deepEqual(next.goalAtObservation, {...goal, accountId: null, goalSource: 'ad', goalVersion: 2, goalAt: time(8)});
  assert.deepEqual(f.store.list('point').map(row => row.goalVersion), [1]);
  assert.deepEqual(f.read(15, {configured: goal}).goalAtObservation, next.goalAtObservation);
  assert.deepEqual(f.store.list('point').map(row => row.goalVersion), [2, 1]);
});

test('企业乙覆盖缺口会中断核验，保留事实和窗口原因，恢复后继续预测', async t => {
  const f = await notebook(t, 'orgbravo');
  f.read(5);
  f.save(6, goal);
  const unknown = f.read(7, {fields: {spendCoverage: 'unknown'}});
  assert.equal(unknown.spendCoverage, 'unknown');
  assert.equal(unknown.paired.spendFen, 1400);
  assert.deepEqual(f.store.list('point'), []);
  f.read(8);
  const [point] = f.store.list('point');
  assert.partialDeepStrictEqual(point, measurement);
  const gap = f.read(10, {fields: {spendCoverage: 'incomplete'}});
  assert.equal(gap.orderCount, 10);
  assert.equal(gap.spendCoverage, 'incomplete');
  f.read(18);
  const sample = f.store.get('sample', point.id);
  assert.equal(sample.confounded, true);
  assert.match(sample.reason, /消耗覆盖/u);
  assert.deepEqual(f.store.list('point').map(row => row.through), [time(18), time(8)]);
});

test('企业乙无覆盖凭据的旧协议场只保留原始读数，不能触发初判、达标或成熟比较', async t => {
  const f = await notebook(t, 'orgbravo');
  const fields = {spendCoverage: undefined, spendScope: undefined, orderScope: undefined};
  f.read(5, {fields});
  f.save(6, goal);
  f.read(8, {fields});
  f.read(33, {end: 18, paid: 12, fields});
  const {session, events, points} = await f.detail();
  assert.partialDeepStrictEqual(session, {spendCoverage: 'unknown', sessionSpendFen: 3600, orderCount: 12,
    mature: false, complete: false, paired: null});
  assert.deepEqual(points, []);
  assert.ok(events.some(row => row.orders === 12 && row.spendFen === 3600 && row.spendCoverage === 'unknown'));
  assert.deepEqual(f.store.list('card'), []);
});

test('企业乙收场同一截止的覆盖撤回再补齐，首判保存原核算和预测，历史窗口恢复', async t => {
  const f = await notebook(t, 'orgbravo');
  f.read(5);
  f.save(6, goal);
  f.read(8);
  const [point] = f.store.list('point');
  f.read(33, {end: 18, paid: 12});
  assert.partialDeepStrictEqual(f.store.get('sample', point.id), {mature: true, confounded: false, orders: 4});
  for (const [n, spendCoverage] of [[34, 'incomplete'], [35, 'unknown']]) {
    f.archive(n, {...measurement, spendCoverage, orderCount: 12});
    assert.deepEqual(f.store.get('point', point.id), point);
    const {session, events} = await f.detail();
    assert.partialDeepStrictEqual(session, {spendCoverage, mature: false, complete: false, paired: null});
    assert.ok(events.some(row => row.through === point.through && row.spendCoverage === 'confirmed'));
    assert.deepEqual(f.store.list('sample').filter(row => row.mature && !row.confounded), []);
  }
  f.archive(36, {...measurement, orderCount: 12});
  assert.equal((await f.detail()).session.mature, true);
  assert.deepEqual(f.store.get('point', point.id), point);
  assert.partialDeepStrictEqual(f.store.get('sample', point.id), {mature: true, confounded: false, orders: 4});
});

test('企业乙旧协议补单只能沿用同一场已核实的收场消耗，缺失字段不能覆盖明确的未知状态', async t => {
  const f = await notebook(t, 'orgbravo');
  f.read(5);
  f.save(6, goal);
  f.read(8);
  const [point] = f.store.list('point');
  f.read(33, {end: 18, paid: 12});
  const corrected = f.archive(34, {orderCount: 14});
  assert.partialDeepStrictEqual(corrected, {...measurement, orderCount: 14, source: 'archive'});
  assert.partialDeepStrictEqual(f.store.get('sample', point.id), {orders: 6, confounded: false});
  const changed = f.archive(35, {sessionSpendFen: corrected.sessionSpendFen + 1, orderCount: 16});
  assert.equal(changed.spendCoverage, 'unknown');
  assert.equal(f.store.get('sample', point.id).confounded, true);
  f.archive(36, {...measurement, orderCount: 17});
  assert.equal(f.archive(37, {...measurement, spendCoverage: 'unknown', orderCount: 18}).spendCoverage, 'unknown');
  assert.equal(f.archive(38, {orderCount: 19}).spendCoverage, 'unknown');
});

test('企业乙覆盖不完整的收场数字可追溯，不产生补单风险判断', async t => {
  const f = await notebook(t, 'orgbravo');
  f.read(5, {paid: 1});
  f.save(6, goal);
  const ended = f.read(15, {end: 15, paid: 1, fields: {spendCoverage: 'incomplete'}});
  assert.equal(ended.paired.spendFen, 3000);
  assert.equal(ended.orderCount, 1);
  assert.equal(f.store.get('delay', roomId), null);
});
