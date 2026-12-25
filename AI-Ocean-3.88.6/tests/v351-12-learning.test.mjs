import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {verifyLearning} from '../tools/verify-learning.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, day = 1440 * minute, start = Date.parse('2026-11-10T00:02:00+08:00');
const goal = {targetCostFen: 1000, targetOrders: 4};
const accountId = '861234001', accountIds = [accountId], awemeId = '离线样例主播', anchorId = '861234002';
const model = 'offline-test-only-861234003', signal = new AbortController().signal;
const centerUrl = 'http://127.0.0.1:31990/';
const load = (company, part) => import('../' + company + '/src/' + company + '/' + part + '.mjs');

function snapshot(company, n, elapsed, spend, count) {
  const startedAt = start + n * day, at = startedAt + elapsed * minute;
  const endedAt = elapsed >= 25 ? startedAt + 25 * minute : null;
  const through = endedAt ?? at;
  const room = {company, roomId: String(861235000 + n), anchorId, awemeId, accountIds, learningKey: 'b'.repeat(64),
    startedAt, endedAt, status: endedAt ? 'END' : 'LIVING', observedAt: at};
  if (company === 'orgbravo') {
    Object.assign(room, {partial: false, sessionSpendFen: spend, orderCount: count, ordersAt: at,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      spendByAccount: [{accountId, at, fen: spend}],
      costBasis: {firstAt: through, through, spendFen: spend, orderCount: count, unmatchedSpendFen: 0}});
  } else {
    Object.assign(room, {adEligible: true, dataIssue: 'binding', partial: true, orderCount: 999,
      sessionSpendFen: 99999, ordersAt: at, adSamples: [{accountId, at, paid: count, fen: spend}]});
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', ordersEnabled: false, adScope: 'room',
      targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders}, at);
  }
  return {company, version: '2.0', asOf: at, controlAccountIds: accountIds, rooms: [room],
    accounts: [{company, accountId, awemes: [{awemeId}]}],
    health: {ordersEnabled: company === 'orgbravo', directoryReady: true, directoryAt: at,
      knowledge: {local: true, admin: true, read: true, revision: '2'.repeat(64)}}};
}

async function notebook(t, company, wal = false) {
  const directory = mkdtempSync(join(import.meta.dirname, '.v351-12-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const config = join(directory, 'client.json'), file = join(directory, '私有样例 #1.sqlite');
  const token = randomBytes(32).toString('base64url');
  writeFileSync(config, JSON.stringify({centerUrl, token}), {mode: 0o600});
  const {centerConnection, deviceScope} = await load(company, 'client-config');
  const scope = deviceScope(centerConnection(centerUrl, token), 'learning');
  const {createLearning} = await load(company, 'learning');
  const {createLearningStore} = await load(company, 'learning-store');
  const db = new DatabaseSync(file);
  t.after(() => { if (db.isOpen) db.close(); });
  chmodSync(file, 0o600);
  if (wal) db.exec('PRAGMA journal_mode=WAL');
  const store = createLearningStore({db, scope});
  let view;
  const service = createLearning({db, scope, demo: false, now: () => view.asOf});
  function observe(n, elapsed, spend, count) {
    view = snapshot(company, n, elapsed, spend, count);
    service.observe(view);
    const room = view.rooms[0];
    if (elapsed === 5 && company === 'orgbravo') assert.equal(service.inheritGoal(room, goal), true);
    return room;
  }
  async function collect(n, withDecision = false) {
    observe(n, 5, 1000, 1);
    const room = observe(n, 15, 3000, 3);
    if (withDecision) {
      const ticket = service.begin({kind: 'analysis', room, accountId: null, edition: 'room', model, paired: true,
        input: JSON.stringify({orderAnalysis: room.orderAnalysis}), ...goal});
      ticket.primary({text: '本场核对', assessment: {reason: 'risk', hold: null, chosen: {spendFen: 1100, orders: 1}, review: 'next'}});
      assert.deepEqual(await ticket.compare({action: 'observe', edition: 'room', signal}), {hold: false});
      ticket.record({phase: 'observed', action: 'observe', reason: '本场分析'});
    }
    return observe(n, 40, 4500, 5);
  }
  const report = options => verifyLearning({company, db: file, config, at: view?.asOf ?? start, ...options});
  const overview = () => service.request({action: 'replay'}, {view, signal});
  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, '../tools/verify-learning.mjs'),
    '--company', company, '--db', file, '--config', config, ...args], {encoding: 'utf8', env: {...process.env, HOME: directory}});
  return {store, db, token, directory, config, file, scope, observe, collect, overview, report, cli};
}

function contents(directory) {
  return readdirSync(directory).sort().map(name => {
    const path = join(directory, name);
    return [name, statSync(path).mtimeMs, readFileSync(path)];
  });
}

test('离线企业乙账本核对按当时的覆盖证据撤回和恢复成熟统计，保留旧场与原判断', async t => {
  const f = await notebook(t, 'orgbravo');
  const {roomId} = await f.collect(0, true);
  const session = f.store.get('session', roomId);
  const first = await f.report();
  assert.equal(first.matureRooms, 1);
  assert.ok(first.replay.count > 0 && first.chosenForecast.count > 0);
  const {orderScope, spendScope, spendCoverage, ...legacy} = session;
  let at = session.evidenceAt;
  for (const row of [legacy, {...session, spendCoverage: 'unknown'}, {...session, spendCoverage: 'incomplete'},
    {...session, paired: {...session.paired, firstAt: session.endedAt - 1}}]) {
    at += 1;
    f.store.transaction(() => f.store.append('session', roomId, {...row, evidenceAt: at}, at));
    const current = await f.report({at});
    assert.equal(current.rooms, 1);
    assert.equal(current.points.count, first.points.count);
    assert.deepEqual([current.matureRooms, current.replay.count, current.chosenForecast.count], [0, 0, 0]);
  }
  assert.deepEqual(await f.report({at: session.evidenceAt}), first);
  at += 1;
  f.store.transaction(() => f.store.append('session', roomId, {...session, evidenceAt: at}, at));
  const restored = await f.report({at});
  assert.equal(restored.matureRooms, 1);
  assert.deepEqual(restored.replay, first.replay);
  assert.deepEqual(restored.chosenForecast, first.chosenForecast);
});

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 真实知识库保存三组预测，十分钟误差、独立场次和当前采用方案分开统计', async t => {
    const f = await notebook(t, company);
    for (let i = 0; i < 5; i++) await f.collect(i, true);
    const {health, replay} = await f.overview();
    const report = await f.report({recentDays: 2});
    assert.equal(report.metric, company === 'orgbravo' ? '实单数' : '广告归因付费次数');
    assert.equal(report.hasSamples, true);
    assert.deepEqual([report.rooms, report.matureRooms, report.points.count, report.replay.count, report.replay.rooms], [5, 5, 10, 10, 5]);
    assert.equal(report.horizonMinutes, 10);
    assert.deepEqual(report.replay.methods, replay.methods);
    assert.deepEqual(report.replay.comparisons, replay.comparisons);
    assert.deepEqual(report.replay.positiveSpend, {count: 10, rooms: 5, nonOverlappingWindows: 10, methods: replay.methods});
    assert.deepEqual([report.replay.covered.count, report.replay.covered.rooms], [8, 4]);
    assert.deepEqual(report.replay.covered.comparisons, replay.covered.comparisons);
    assert.equal(report.replay.methods.baseline.spendMaeFen, 250);
    assert.equal(report.replay.methods.baseline.ordersMae, 0);
    assert.equal(report.replay.methods.knowledge.fallbacks, 2);
    assert.equal(report.replay.covered.methods.knowledge.fallbacks, 0);
    assert.deepEqual(report.chosenForecast, {hasSamples: true, count: 5, rooms: 5, spendMaeFen: 400, ordersMae: 1});
    assert.equal(health.forecastCount, report.chosenForecast.count);
    assert.deepEqual(report.range.opened, {first: '2026-11-10', last: '2026-11-14', days: 5});
    assert.deepEqual(report.recent, {from: '2026-11-13', count: 4, rooms: 2, exactConditions: 1, inThreeOrMoreRooms: 0,
      noPriorWindow: 2, onePriorWindow: 2, twoPriorWindows: 0, lastWindow: {unknown: 0, zero: 0, within: 2, over: 0}});
    const all = await f.report();
    assert.equal(all.recent.inThreeOrMoreRooms, 1);
    const last = await f.report({from: '2026-11-14'});
    assert.deepEqual([last.replay.count, last.replay.rooms, last.replay.covered.count], [2, 1, 2]);
  });

  test(company + ' 仅核对截止时刻及之前可见的版本，历史不受晚到、同毫秒订正、撤回、跨日范围影响', async t => {
    const f = await notebook(t, company);
    const first = await f.collect(0, true), at = first.observedAt;
    const frozen = await f.report();
    const {roomId} = first;
    const [sample] = f.store.list('sample', {roomId});
    const {id, binding} = sample;
    await f.collect(1);
    f.store.transaction(() => {
      f.store.append('sample', id, {...sample, orders: 0, availableAt: at + 1}, at + 10);
      f.store.append('sample', id, {...sample, orders: 1, availableAt: at + 1, availableSequence: 1}, at + 10);
      f.store.append('sample', id, {...sample, confounded: true, availableAt: at + 20}, at + 10);
      f.store.append('withdrawal', roomId, {roomId, binding, active: true, asOf: at + 30}, at + 30);
    });
    assert.deepEqual(await f.report({at}), frozen);
    assert.deepEqual((await f.report({at: at + 9})).replay, frozen.replay);
    const late = await f.report({at: at + 10});
    assert.equal(late.replay.methods.baseline.ordersMae, 0.5);
    assert.equal(late.replay.count, 2);
    const changed = await f.report({at: at + 20});
    assert.deepEqual([changed.replay.count, changed.replay.skipped], [1, 1]);
    const withdrawn = await f.report({at: at + 30});
    assert.equal(withdrawn.rooms, 0);
    assert.equal(withdrawn.hasSamples, false);
    assert.equal(withdrawn.replay.methods.knowledge.loss, null);
    const endDay = await f.report({to: '2026-11-10'});
    assert.equal(endDay.range.asOf, '2026-11-10T15:59:59.999Z');
    assert.equal(endDay.hasSamples, false);
    assert.deepEqual((await f.report()).range.opened, {first: '2026-11-11', last: '2026-11-11', days: 1});
  });

  test(company + ' 零消耗前态按实测分类，后续零消耗只保留数量误差，不充作成本验证', async t => {
    const f = await notebook(t, company);
    f.observe(0, 5, 0, 0);
    f.observe(0, 15, 0, 1);
    f.observe(0, 40, 0, 4);
    const report = await f.report(), before = report.points.zeroSpendBefore;
    assert.deepEqual([before.count, before.rooms, before.withOrders], [2, 1, 1]);
    assert.deepEqual(before.current, before.stored);
    if (company === 'orgalpha') assert.equal(before.stored.unknown, 2);
    assert.equal(report.recent.lastWindow.unknown, 1);
    assert.equal(report.replay.count, 2);
    assert.equal(report.replay.zeroSpendOutcomes, 2);
    assert.equal(report.replay.positiveSpend.count, 0);
    assert.equal(report.replay.positiveSpend.methods.knowledge.riskErrorRate, null);
    assert.equal(report.replay.covered.hasSamples, false);
    assert.equal(report.replay.covered.methods.baseline.spendMaeFen, null);
    assert.ok(report.replay.methods.knowledge.ordersMae > 0);
  });

  test(company + ' 临时库无点、未成熟、异企、缺失预测和事后补录均不能冒充可用样本', async t => {
    const f = await notebook(t, company);
    const empty = await f.report();
    assert.equal(empty.hasSamples, false);
    assert.deepEqual(empty.range.predictions, {first: null, last: null, days: 0});
    assert.equal(empty.replay.methods.baseline.ordersMae, null);
    assert.equal(empty.chosenForecast.spendMaeFen, null);
    f.observe(0, 5, 1000, 1);
    const pending = await f.report();
    assert.deepEqual([pending.hasSamples, pending.replay.pending, pending.replay.skipped], [false, 1, 0]);
    const {roomId, observedAt} = f.observe(0, 40, 2500, 3);
    const [point] = f.store.list('point');
    const {prediction, ...legacy} = point;
    const actual = f.store.get('sample', point.id);
    f.store.transaction(() => {
      f.store.append('point', 'missing', {...legacy, id: 'missing'}, point.at);
      f.store.append('sample', 'missing', {...actual, id: 'missing'}, observedAt);
      f.store.append('point', 'late', {...point, id: 'late'}, point.through + 10 * minute);
      f.store.append('archiveDay', 'slot', {day: '2026-11-10', asOf: observedAt}, observedAt);
      f.store.append('confirmed', roomId, {roomId, binding: point.binding, asOf: observedAt}, observedAt);
    });
    const report = await f.report();
    assert.equal(report.points.late, 1);
    assert.equal(report.replay.missingPrediction, 1);
    assert.equal(report.hasSamples, false);
    assert.deepEqual(report.range.confirmedEndDays, {first: '2026-11-10', last: '2026-11-10', days: 1});
    assert.deepEqual(report.range.archiveDays, report.range.confirmedEndDays);
    const other = company === 'orgbravo' ? 'orgalpha' : 'orgbravo';
    const otherReport = await f.report({company: other});
    assert.equal(otherReport.rooms, 0);
    assert.equal(otherReport.hasSamples, false);
  });

  test(company + ' 十二分钟增量折算到十分钟，同场重叠窗口不增加独立票，未冻结的预测不补算', async t => {
    const f = await notebook(t, company);
    f.observe(0, 5, 1000, 1);
    f.observe(0, 17, 3400, 4);
    const {observedAt} = f.observe(0, 40, 4500, 5);
    const first = f.store.list('point').find(p => p.through === start + 5 * minute);
    const sample = f.store.get('sample', first.id);
    const {predictLearning} = await load(company, 'learning-replay');
    const {prediction, ...original} = first;
    assert.equal(sample.durationMs, 12 * minute);
    f.store.transaction(() => {
      for (const id of ['overlap', 'missing']) {
        const point = {...original, id};
        if (id === 'overlap') point.prediction = predictLearning({point, samples: [], cards: []});
        f.store.append('point', id, point, point.at);
        f.store.append('sample', id, {...sample, id}, observedAt);
      }
    });
    const {replay} = await f.report();
    assert.deepEqual([replay.count, replay.rooms, replay.missingPrediction], [2, 1, 1]);
    assert.deepEqual(replay.positiveSpend, {count: 2, rooms: 1, nonOverlappingWindows: 1, methods: replay.methods});
    assert.equal(replay.methods.baseline.spendMaeFen, 0);
    assert.equal(replay.methods.baseline.ordersMae, 0.5);
  });

  test(company + ' 冲突版本和未来人工干预不能进入误差分母', async t => {
    const f = await notebook(t, company);
    const {roomId, observedAt: at} = await f.collect(0, true);
    const [decision] = f.store.list('decision');
    const actual = f.store.get('sample', decision.pointId);
    f.store.transaction(() => {
      f.store.append('sample', actual.id, {...actual, orders: 0}, actual.availableAt);
      f.store.append('manual', roomId, {roomId, binding: actual.binding, active: true}, at + 10);
    });
    const report = await f.report();
    assert.deepEqual([report.replay.count, report.replay.skipped, report.replay.zeroSpendOutcomes], [1, 1, 0]);
    assert.equal(report.replay.positiveSpend.count, 1);
    assert.equal(report.chosenForecast.hasSamples, false);
    assert.equal((await f.report({at: at + 10})).replay.count, 0);
  });

  test(company + ' 窗口结束后首次入库或改写的方案预测不能计入已采用方案误差', async t => {
    const f = await notebook(t, company);
    const {observedAt: at} = await f.collect(0, true);
    const [decision] = f.store.list('decision');
    const frozen = await f.report();
    const forecast = {...decision.forecast, chosen: {spendFen: 1500, orders: 2}};
    f.store.transaction(() => {
      f.store.append('decision', decision.id, {...decision, forecast, recordedAt: at + 1}, at + 1);
      f.store.append('decision', 'late', {...decision, id: 'late', forecast}, at + 1);
    });
    assert.equal(frozen.chosenForecast.count, 1);
    assert.deepEqual(await f.report({at}), frozen);
    const updated = await f.report({at: at + 1});
    assert.equal(updated.chosenForecast.count, 0);
    assert.deepEqual(updated.replay, frozen.replay);
  });

  test(company + ' 迟写的场中读数不能回填当时的近期条件，截止后的损坏载荷不应解密', async t => {
    const f = await notebook(t, company);
    f.observe(0, 5, 1000, 1);
    const {roomId} = f.observe(0, 15, 3000, 3);
    const [last, first] = f.store.list('session', {versions: true});
    const late = {...first, status: 'PAUSE', observedAt: first.observedAt + minute, evidenceAt: first.evidenceAt + minute};
    f.store.transaction(() => {
      f.store.append('session', roomId, {...last, status: 'PAUSE'}, last.evidenceAt);
      f.store.append('session', roomId, late, last.evidenceAt + 1);
      f.store.append('session', roomId, last, last.evidenceAt + 2);
    });
    const {observedAt} = f.observe(0, 40, 4500, 5);
    const report = await f.report();
    assert.equal(report.recent.onePriorWindow, 1);
    await f.collect(1);
    f.db.prepare("UPDATE learning_log SET payload=zeroblob(60) WHERE kind='point' AND at>?").run(observedAt);
    assert.deepEqual(await f.report({at: observedAt}), report);
    const run = f.cli('--at', String(observedAt + day));
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(JSON.parse(run.stderr).ok, false);
    assert.ok(!run.stderr.includes(f.file) && !run.stderr.includes(f.token) && !run.stderr.includes(roomId));
  });

  test(company + ' CLI 只读已关闭的 WAL 快照，不创建伴随文件，盲测和回放不泄露任何业务字段', async t => {
    const f = await notebook(t, company, true);
    for (let i = 0; i < 5; i++) await f.collect(i, true);
    const [point] = f.store.list('point'), sample = f.store.get('sample', point.id);
    const {experimentResult} = await load(company, 'learning-experiment');
    const replies = Object.fromEntries(['baseline', 'similar', 'knowledge'].map(name =>
      [name, {text: JSON.stringify({spendFen: 1000, orders: 1})}]));
    const {roomId, binding} = point, at = sample.availableAt;
    const result = {...experimentResult({point, actual: sample, replies}), at, model};
    f.store.transaction(() => f.store.append('experiment', point.id,
      {roomId, binding, pointId: point.id, availableAt: at, result, replies}, at));
    const active = f.cli('--at', String(at));
    assert.equal(active.status, 1);
    assert.equal(active.stdout, '');
    assert.match(active.stderr, /快照/u);
    f.db.close();
    chmodSync(f.file, 0o400);
    const before = contents(f.directory);
    const run = f.cli('--from', '2026-11-10', '--to', '2026-11-14', '--at', new Date(at).toISOString());
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.replay.rooms, 5);
    assert.equal(report.recordedBlind.models.length, 1);
    assert.equal(report.recordedBlind.models[0].rooms, 1);
    const output = run.stdout + run.stderr;
    for (const secret of [f.token, f.scope, f.file, accountId, anchorId, awemeId, binding, roomId, model,
      point.id, point.prediction.cards[0].id, point.prediction.sourceHash, '本场核对', '私有样例']) {
      assert.equal(output.includes(secret), false);
    }
    assert.doesNotMatch(output, /roomId|accountId|awemeId|cardId|sourceHash|inputHash|binding|payload|utilities|targetCostFen|sourceRoomId/u);
    assert.deepEqual(contents(f.directory), before);
  });
}

test('CLI 日期须有效且按北京时间核对，缺文件和非法参数不创建库、不输出私有路径', async t => {
  const f = await notebook(t, 'orgbravo');
  await f.collect(0);
  const before = contents(f.directory);
  for (const args of [['--from', '2026-11-31'], ['--from', '2026-11-11', '--to', '2026-11-10'],
    ['--at', '2026-11-10T00:30:00'], ['--recent-days', '0'], ['--db', f.file + '.missing'], ['--config', f.config + '.missing']]) {
    const failure = f.cli(...args);
    assert.equal(failure.status, 1);
    assert.equal(failure.stdout, '');
    assert.ok(!failure.stderr.includes(f.directory));
  }
  const actual = f.cli('--at', '2026-11-10T00:42:00+08:00');
  assert.equal(actual.status, 0);
  assert.deepEqual(JSON.parse(actual.stdout), await f.report());
  assert.deepEqual(contents(f.directory), before);
});
