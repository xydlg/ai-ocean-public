import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, readdir, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {acquireSqliteOwner} from '../src/dashboard/dashboard-owner.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {analysisRequest, authorizeAnalysisResult, collectAnalysis, createAnalysisGate} from '../src/orgbravo/client-analysis.mjs';
import {callCenter, centerAccountAction, centerState} from '../src/orgbravo/client-center.mjs';
import {centerConnection} from '../src/orgbravo/client-config.mjs';
import {createDeskOperations} from '../src/orgbravo/desk-ops.mjs';
import {createDesktopBrowser} from '../src/orgbravo/desktop-browser.mjs';
import {createPersonal} from '../src/orgbravo/personal.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {prepareWorkspaceDirectory} from '../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';

const sandbox = Boolean(process.env.OCEANENGINE_TEST_PROJECT_DIR);
const sizes = [5, 10, 20, 30];
const p95 = values => values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
const requestId = () => (BigInt('0x' + randomBytes(13).toString('hex')) + 1n).toString();
const digest = text => createHash('sha256').update(text).digest('hex');
const emptyQueue = {running: 0, queued: 0, capacity: 1, oldestWaitMs: 0, completed: 0, failed: 0, p95WaitMs: 0, p95RunMs: 0};

async function waitFor(predicate) {
  const end = performance.now() + 15_000;
  while (!await predicate()) {
    if (performance.now() >= end) assert.fail('等待本机任务超时');
    await delay(10);
  }
}

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-fleet-'));
  const cleanup = [];
  t.after(async () => {
    const failures = [];
    for (const close of cleanup.reverse()) {
      try { await close(); }
      catch (error) { failures.push(error); }
    }
    await rm(directory, {force: true, recursive: true});
    await assert.rejects(stat(directory), {code: 'ENOENT'});
    assert.deepEqual(failures, []);
  });
  return {directory, defer: close => cleanup.push(close)};
}

function localReports(db, size, pauses) {
  db.exec(`CREATE TABLE sessions (
    accountId TEXT PRIMARY KEY, roomId TEXT UNIQUE, anchorId TEXT UNIQUE, awemeId TEXT UNIQUE,
    projectId TEXT UNIQUE, name TEXT UNIQUE, startedAt INTEGER, spendFen INTEGER, orderCount INTEGER,
    bidFen INTEGER, budgetFen INTEGER, enabled INTEGER, writes INTEGER DEFAULT 0 CHECK(writes BETWEEN 0 AND 1)
  ) STRICT;
  CREATE TABLE reports(accountId TEXT PRIMARY KEY REFERENCES sessions(accountId), reportedSpendFen INTEGER) STRICT;
  CREATE TABLE payments(roomId TEXT REFERENCES sessions(roomId), paidAt INTEGER, PRIMARY KEY(roomId,paidAt)) STRICT;
  CREATE TABLE confirmations(accountId TEXT, enabled INTEGER, bidFen INTEGER, budgetFen INTEGER) STRICT`);
  const insert = db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0)');
  const report = db.prepare('INSERT INTO reports VALUES(?,?)');
  const pay = db.prepare('INSERT INTO payments VALUES(?,?)');
  const startedAt = Date.now() - 60_000;
  for (let i = 1; i <= size; i++) {
    const id = prefix => prefix + String(i).padStart(15, '0');
    const spendFen = i * (800 + i);
    insert.run(id('951'), id('952'), id('953'), 'fleet_' + i, id('954'), '合成主播' + i,
      startedAt, spendFen, i, 800 + i, 100_000 + i, Number(i > size - pauses));
    report.run(id('951'), spendFen);
    for (let n = 0; n < i; n++) pay.run(id('952'), startedAt + n * 1000);
  }
  const rows = db.prepare('SELECT * FROM sessions ORDER BY accountId').all();
  const lookup = db.prepare('SELECT * FROM sessions WHERE accountId=?');
  const totals = db.prepare(`SELECT count(p.paidAt) AS count, count(p.paidAt) FILTER (WHERE p.paidAt<?) AS paired
    FROM sessions s LEFT JOIN payments p ON s.roomId=p.roomId AND p.paidAt>=s.startedAt AND p.paidAt<?
    WHERE s.name=? AND s.startedAt=? GROUP BY s.roomId`);
  const official = db.prepare('SELECT reportedSpendFen FROM reports WHERE accountId=?');
  const detail = accountId => {
    const {projectId, awemeId, enabled, spendFen, bidFen, budgetFen} = lookup.get(accountId);
    const project = {id: projectId, projectId, awemeId, enabled: Boolean(enabled), spendFen, bidFen, budgetFen,
      budgetMode: 'BUDGET_MODE_DAY', bidField: 'cpa_bid', paid: 2, clicks: 30, shows: 200};
    return {accountId, standard: [project], marketing: [], tasks: [], materials: [], partial: false};
  };
  const ocean = {
    directory: () => db.prepare('SELECT accountId,name FROM sessions').all(),
    costs: ids => ids.map(id => db.prepare('SELECT accountId,spendFen FROM sessions WHERE accountId=?').get(id)),
    awemes: id => db.prepare('SELECT awemeId,name FROM sessions WHERE accountId=?').all(id),
    rooms: id => db.prepare(`SELECT roomId,anchorId,awemeId,name,startedAt,
      'LIVING' AS status,NULL AS endedAt FROM sessions WHERE accountId=?`).all(id)
      .map(room => ({...room, ...official.get(id)})),
    detail,
    controlDetail(accountId, day, identity, signal) {
      signal.throwIfAborted();
      const current = lookup.get(accountId);
      assert.equal(day, beijingDay(Date.now()));
      assert.equal(identity.id, current.projectId);
      assert.equal(identity.accountId, current.accountId);
      assert.equal(identity.roomId, current.roomId);
      db.prepare('INSERT INTO confirmations VALUES(?,?,?,?)').run(accountId, current.enabled, current.bidFen, current.budgetFen);
      return detail(accountId);
    },
  };
  function orders(queries, signal, cutoffs) {
    signal?.throwIfAborted();
    const asOf = Date.now();
    if (cutoffs !== undefined) assert.equal(cutoffs.length, queries.length);
    return {asOf, partial: false, rows: queries.map((query, i) => {
      assert.deepEqual(query, {name: query.name, from: startedAt, to: null});
      const through = cutoffs?.[i] ?? null;
      assert.ok(through === null || Number.isSafeInteger(through) && through >= query.from && through <= asOf);
      const {count, paired} = totals.get(through, asOf, query.name, query.from);
      return {...query, count, partial: false, ...(through !== null && {basis: {through, count: paired}})};
    })};
  }
  const update = db.prepare('UPDATE sessions SET enabled=?,writes=writes+1 WHERE accountId=? AND projectId=? AND enabled<>?');
  function write({signal, accountId, id, projectId, edition, layer, enabled}) {
    signal.throwIfAborted();
    assert.equal(edition, 'standard');
    assert.equal(layer, 'project');
    assert.equal(id, projectId);
    assert.equal(typeof enabled, 'boolean');
    return {ok: update.run(Number(enabled), accountId, projectId, Number(enabled)).changes === 1};
  }
  return {rows, ocean, orders, write};
}

function fixture(t, size) {
  return fixtureWithPauses(t, size, Math.floor(size / 2));
}

async function reportsFor(t, size, pauses) {
  const {directory, defer} = await temporary(t);
  const data = new DatabaseSync(join(directory, 'sessions.sqlite'));
  defer(() => data.close());
  return {directory, defer, data, ...localReports(data, size, pauses)};
}

async function startFixture({directory, defer, data, rows, ocean, orders, write}) {
  const accountIds = rows.map(row => row.accountId);
  const token = randomBytes(32).toString('hex');
  const device = {id: 'fleet-local', tokenHash: digest(token), accountIds, controlAccountIds: accountIds};
  const app = await startCenter({directory: join(directory, 'center'), ocean, orders, devices: [device],
    collectionAccountIds: accountIds, intervalMs: 3_600_000, write});
  defer(app.close);
  const connection = centerConnection(app.url, token);
  assert.equal(connection.loopback, true);
  const controller = new AbortController();
  const signal = controller.signal;
  defer(() => controller.abort());
  let summaries = 0;
  function readState(scope, caller, budget) {
    if (scope === 'summary') summaries++;
    return centerState(connection, caller, scope, budget);
  }
  const send = (body, caller) => callCenter(connection, '/api/control', body, caller);
  await app.center.tick();
  await centerAccountAction(connection, '/api/watch', accountIds, signal);
  return {directory, defer, data, rows, signal, readState, send, db: app.db, summaries: () => summaries,
    tick: () => app.center.tick(), accountIds};
}

async function fixtureWithPauses(t, size, pauses) {
  const f = await startFixture(await reportsFor(t, size, pauses));
  const {accountIds, rows, readState, signal} = f;
  let summary;
  for (let round = 0; round < size; round++) {
    await f.tick();
    summary = await readState('summary', signal);
    if (summary.rooms.length === size && summary.accounts.every(row => !row.stale) &&
        summary.rooms.every(row => !row.partial)) break;
  }
  assert.deepEqual(summary.watch.toSorted(), accountIds);
  assert.deepEqual(summary.controlAccountIds.toSorted(), accountIds);
  assert.equal(summary.health.directoryReady, true);
  assert.equal(summary.rooms.length, size);
  assert.equal(summary.accounts.length, size);
  assert.ok(summary.accounts.every(row => !row.stale && row.detail === null && row.detailOmitted === true));
  for (const {roomId, accountId, orderCount, spendFen} of rows) {
    const room = summary.rooms.find(item => item.roomId === roomId);
    assert.deepEqual(room.accountIds, [accountId]);
    assert.equal(room.sessionSpendFen, spendFen);
    assert.equal(room.orderCount, orderCount);
    assert.deepEqual(room.spendByAccount, [{accountId, fen: spendFen, at: room.observedAt}]);
    assert.ok(room.startedAt < room.observedAt && room.observedAt <= room.ordersAt && room.ordersAt <= summary.asOf);
    assert.deepEqual(room.costBasis, {firstAt: room.observedAt, through: room.observedAt, spendFen, orderCount,
      unmatchedSpendFen: 0});
    assert.equal(room.partial, false);
    assert.equal(room.status, 'LIVING');
  }
  return {...f, summary};
}

async function focusedQueries(f) {
  const samples = await Promise.all(f.rows.map(async ({accountId, projectId}) => {
    const start = performance.now();
    const state = await f.readState(accountId, f.signal);
    const elapsed = performance.now() - start;
    assert.deepEqual(state.watch, f.summary.watch);
    assert.deepEqual(state.accounts.filter(row => row.detail !== null).map(row => row.accountId), [accountId]);
    const focused = state.accounts.find(row => row.accountId === accountId);
    assert.equal(focused.detail.standard[0].id, projectId);
    assert.equal(focused.detailOmitted, false);
    assert.equal(state.health.detailTruncated, false);
    return elapsed;
  }));
  return Math.ceil(p95(samples));
}

function personalService(f) {
  const db = new DatabaseSync(join(f.directory, 'personal.sqlite'));
  f.defer(() => db.close());
  const gateDb = new DatabaseSync(join(f.directory, 'analysis.sqlite'));
  const gate = createAnalysisGate({db: gateDb, now: Date.now, lifetime: f.signal});
  f.defer(gate.close);
  const calls = [];
  let active = 0, peak = 0;
  async function calculate(input, signal, submitted) {
    active++;
    peak = Math.max(peak, active);
    try {
      const evidence = await collectAnalysis(f.readState, input, signal, Date.now);
      const report = JSON.parse(evidence.input);
      assert.equal(evidence.references.length, 1);
      assert.equal(evidence.references[0].accountId, input.accountIds[0]);
      submitted();
      calls.push(input.roomId);
      assert.ok(report.核算实单数 > 0 && report.核算消耗分 > 0);
      assert.equal(report.核算后新增消耗分, 0);
      const cost = Math.round(report.核算消耗分 / report.核算实单数);
      const result = {text: '本机计算实单成本为' + cost + '分。'};
      return authorizeAnalysisResult(await f.readState('summary', signal), input, evidence, result);
    } finally { active--; }
  }
  const submitAnalysis = (body, signal) => gate.run(analysisRequest(body), calculate, signal);
  const personal = createPersonal({db, now: Date.now, scope: 'fleet-local', readState: f.readState,
    submitAnalysis, lifetime: f.signal});
  f.defer(personal.close);
  const dispatch = body => personal.dispatch(body, f.signal);
  const start = ({roomId, accountId}) => dispatch({action: 'start', roomId, accountIds: [accountId],
    goal: '仅计算实单成本', durationMinutes: 5, model: 'local-arithmetic'});
  const query = db.prepare('SELECT count(*) AS n FROM personal_history');
  return {start, dispatch, calls, peak: () => peak, count: () => query.get().n, submitAnalysis,
    gateDb, gate, calculate, close: personal.close};
}

for (const size of sizes) {
  test(`单机关注 ${size} 场，按户查明细并串行计算各场实单成本`, {timeout: 30_000}, async t => {
    const f = await fixture(t, size);
    const desktop = createDesktopBrowser({now: Date.now, profileId: null});
    f.defer(desktop.close);
    assert.deepEqual(desktop.stats(), emptyQueue);
    const personal = personalService(f);
    const started = performance.now();
    const starts = await Promise.all(f.rows.map(personal.start));
    assert.ok(starts.every(result => result.monitor.state === 'running'));
    const queryMs = await focusedQueries(f);
    await waitFor(() => personal.count() === size);
    const roundMs = Math.ceil(performance.now() - started);
    assert.equal(personal.peak(), 1);
    assert.deepEqual(personal.calls.toSorted(), f.rows.map(row => row.roomId));
    const recent = personal.gateDb.prepare('SELECT count(*) AS n,sum(active) AS busy FROM analysis_requests').get();
    assert.deepEqual({...recent}, {n: size, busy: 0});
    for (const {roomId, orderCount, spendFen} of f.rows) {
      const result = await personal.dispatch({action: 'get', roomId});
      assert.equal(result.roomId, roomId);
      assert.equal(result.monitor.state, 'running');
      assert.equal(result.records.length, 1);
      const [record] = result.records;
      assert.deepEqual(record, {at: record.at, orderCount, sessionSpendFen: spendFen, partial: false,
        text: '本机计算实单成本为' + spendFen / orderCount + '分。'});
      assert.ok(result.monitor.nextAt >= record.at + 120_000);
    }
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
    assert.deepEqual(desktop.stats(), emptyQueue);
    await personal.close();
    await assert.rejects(personal.dispatch({action: 'get', roomId: f.rows[0].roomId}), {status: 503});
    t.diagnostic(`${size} 场并发按户查询 p95 ${queryMs} 毫秒，本地算术首轮 ${roundMs} 毫秒，分析并发峰值 1`);
  });
}

async function queuedMonitor(personal, roomId) {
  let row;
  await waitFor(async () => {
    row = await personal.dispatch({action: 'get', roomId});
    assert.equal(row.monitor.state, 'running', row.monitor.message);
    assert.deepEqual(row.records, []);
    return row.monitor.message.includes('排队');
  });
  assert.match(row.monitor.message, /本机/u);
  assert.ok(Number.isSafeInteger(row.monitor.nextAt) && row.monitor.nextAt > Date.now());
  return row.monitor;
}

test('三次人工分析后启动三十场监控，本机额度满时仅未发送的一场排队，可独立停止', {timeout: 30_000}, async t => {
  const f = await fixture(t, 30);
  const personal = personalService(f);
  for (const {roomId, accountId} of f.rows.slice(0, 3)) {
    await personal.submitAnalysis({roomId, accountIds: [accountId], model: 'local-arithmetic', goal: '单次复算'}, f.signal);
  }
  await Promise.all(f.rows.map(personal.start));
  await waitFor(() => personal.count() === 29);
  const submitted = new Set(personal.calls.slice(3));
  assert.equal(submitted.size, 29);
  const waiting = f.rows.filter(row => !submitted.has(row.roomId));
  assert.equal(waiting.length, 1);
  const [{roomId, accountId}] = waiting;
  const queued = await queuedMonitor(personal, roomId);
  const limit = personal.gateDb.prepare(`SELECT count(*) AS n,sum(active) AS busy,min(expires_at) AS available
    FROM analysis_requests`).get();
  assert.equal(limit.n, 32);
  assert.equal(limit.busy, 0);
  assert.ok(queued.nextAt >= limit.available && queued.nextAt <= Date.now() + 60_000);
  const before = Date.now();
  await assert.rejects(async () => personal.submitAnalysis({
    roomId, accountIds: [accountId], model: 'local-arithmetic', goal: '人工复核',
  }, f.signal), error => {
    assert.equal(error.status, 429);
    assert.match(error.message, /本机分析提交过于频繁/u);
    assert.ok(Number.isSafeInteger(error.localRetryMs) && error.localRetryMs > 0 && error.localRetryMs <= 60_000);
    assert.ok(error.localRetryMs >= limit.available - Date.now() && error.localRetryMs <= limit.available - before);
    return true;
  });
  const summaries = f.summaries();
  await delay(1600);
  assert.equal(f.summaries(), summaries);
  assert.equal(personal.calls.length, 32);
  assert.equal(personal.count(), 29);
  assert.deepEqual((await personal.dispatch({action: 'get', roomId})).monitor, queued);
  const stopped = await personal.dispatch({action: 'stop', roomId});
  assert.equal(stopped.monitor.state, 'stopped');
  assert.equal(stopped.monitor.nextAt, null);
  const all = await Promise.all(f.rows.map(row => personal.dispatch({action: 'get', roomId: row.roomId})));
  for (const row of all) {
    const waitingRoom = row.roomId === roomId;
    assert.equal(row.monitor.state, waitingRoom ? 'stopped' : 'running');
    assert.equal(row.records.length, waitingRoom ? 0 : 1);
  }
  assert.equal(personal.calls.length, 32);
});

test('人工分析占用本机通道时，未发送的监控按排队时间复核并仅提交一次', {timeout: 15_000}, async t => {
  const f = await fixture(t, 5);
  const personal = personalService(f);
  const [manual, waiting] = f.rows;
  const input = analysisRequest({roomId: manual.roomId, accountIds: [manual.accountId],
    goal: '人工计算实单成本', model: 'local-arithmetic'});
  const finish = Promise.withResolvers();
  const held = personal.gate.run(input, async (body, signal, submitted) => {
    const result = await personal.calculate(body, signal, submitted);
    await finish.promise;
    return result;
  }, f.signal);
  let queued;
  try {
    const at = Date.now();
    await personal.start(waiting);
    queued = await queuedMonitor(personal, waiting.roomId);
    assert.ok(queued.nextAt >= at + 2500 && queued.nextAt <= Date.now() + 3500);
  } finally {
    finish.resolve();
    await held;
  }
  const summaries = f.summaries();
  await delay(1200);
  assert.equal(f.summaries(), summaries);
  assert.deepEqual(personal.calls, [manual.roomId]);
  await waitFor(() => personal.count() === 1);
  const result = await personal.dispatch({action: 'get', roomId: waiting.roomId});
  assert.equal(result.monitor.state, 'running');
  assert.equal(result.records.length, 1);
  assert.ok(result.records[0].at >= queued.nextAt);
  assert.ok(result.monitor.nextAt >= result.records[0].at + 120_000);
  assert.deepEqual(personal.calls, [manual.roomId, waiting.roomId]);
});

function targetOf({accountId, roomId, projectId, enabled}) {
  return {accountId, roomId, id: projectId, edition: 'standard', enabled: !enabled};
}

async function prepare(f, row, source) {
  const target = targetOf(row);
  const {roomId, accountId, id, edition, enabled} = target;
  const command = {action: 'prepare', source, target, requestId: requestId()};
  if (source === 'managed') {
    command.leaseId = requestId();
    const claim = {action: 'claimManaged', accountId, roomId, leaseId: command.leaseId,
      durationMinutes: 2, maxActions: 1, targets: [{edition, id, enable: enabled, pause: !enabled}]};
    const lease = await f.send(claim, f.signal);
    assert.equal(lease.leaseId, command.leaseId);
    assert.ok(lease.leaseUntil > Date.now());
  }
  return {command, receipt: await f.send(command, f.signal)};
}

async function authorize(f, row) {
  const {command, receipt} = await prepare(f, row, row.enabled ? 'managed' : 'manual');
  const {target, source} = command;
  const {accountId, roomId, enabled} = target;
  assert.equal(receipt.state, 'prepared');
  assert.equal(receipt.route, 'api');
  assert.equal(receipt.source, source);
  if (enabled) {
    assert.equal(receipt.activation.budgetFen, row.budgetFen);
    assert.equal(receipt.activation.bidFen, row.bidFen);
    assert.equal(receipt.activation.budgetMode, 'BUDGET_MODE_DAY');
  }
  assert.equal(receipt.previous, !enabled);
  assert.deepEqual(receipt.target, target);
  assert.equal(receipt.requestId, command.requestId);
  assert.equal(receipt.parentRequired, false);
  assert.ok(receipt.expiresAt > Date.now() && receipt.expiresAt - receipt.createdAt <= 90_000);
  const commit = () => f.send({action: 'commit', requestId: receipt.requestId, confirmParentId: null}, f.signal);
  async function release() {
    if (source !== 'managed') return;
    const result = await f.send({action: 'releaseManaged', accountId, roomId, leaseId: command.leaseId}, f.signal);
    assert.equal(result.leaseUntil, null);
  }
  return {receipt, commit, release};
}

test('托管开启遇到零实单或缺少分户实报时拒绝预审并终止授权', async t => {
  const reports = await reportsFor(t, 2, 0);
  const [empty, missing] = reports.rows;
  assert.equal(reports.data.prepare('DELETE FROM payments WHERE roomId=?').run(empty.roomId).changes, 1);
  assert.equal(reports.data.prepare('DELETE FROM reports WHERE accountId=?').run(missing.accountId).changes, 1);
  const f = await startFixture(reports);
  await f.tick();
  const state = await f.readState('summary', f.signal);
  assert.deepEqual(state.controlAccountIds.toSorted(), f.accountIds);
  const zero = state.rooms.find(room => room.roomId === empty.roomId);
  assert.equal(zero.orderCount, 0);
  assert.equal(zero.costBasis.orderCount, 0);
  assert.equal(zero.costBasis.spendFen, empty.spendFen);
  const incomplete = state.rooms.find(room => room.roomId === missing.roomId);
  assert.equal(incomplete.orderCount, missing.orderCount);
  assert.deepEqual(incomplete.spendByAccount, []);
  assert.equal(incomplete.costBasis, null);
  for (const row of f.rows) {
    await assert.rejects(prepare(f, row, 'managed'), {status: 409});
    const leases = f.db.prepare('SELECT leaseUntil FROM td_managed_lease WHERE accountId=?').all(row.accountId);
    assert.deepEqual(leases, []);
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  assert.equal(f.data.prepare('SELECT count(*) AS n FROM confirmations').get().n, 0);
  assert.equal(f.data.prepare('SELECT sum(writes) AS n FROM sessions').get().n, 0);
});

test('旧单户授权拒绝自动开启，人工开启预审后独立回读发现出价或预算变化时不提交开关写入', async t => {
  const f = await fixtureWithPauses(t, 2, 0);
  for (const [index, field] of ['bidFen', 'budgetFen'].entries()) {
    const row = f.rows[index];
    await assert.rejects(prepare(f, row, 'managed'), {status: 409});
    const job = await authorize(f, row);
    assert.equal(f.data.prepare(`UPDATE sessions SET ${field}=${field}+1 WHERE accountId=?`).run(row.accountId).changes, 1);
    const result = await job.commit();
    assert.equal(result.state, 'failed');
    assert.equal(result.sentAt, null);
    assert.equal(Object.hasOwn(result, 'permitUntil'), false);
    const readings = f.data.prepare(`SELECT ${field} AS value FROM confirmations WHERE accountId=?`).all(row.accountId);
    assert.deepEqual(readings.map(reading => reading.value), [row[field] + 1]);
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().n, 0);
  assert.equal(f.db.prepare('SELECT count(sentAt) AS n FROM td_control_receipt').get().n, 0);
  assert.equal(f.data.prepare('SELECT sum(writes) AS n FROM sessions').get().n, 0);
});

function verifySwitches(f) {
  for (const {accountId, enabled, bidFen, budgetFen} of f.rows) {
    const reads = f.data.prepare('SELECT enabled,bidFen,budgetFen FROM confirmations WHERE accountId=? ORDER BY rowid').all(accountId);
    assert.deepEqual(reads.map(row => row.enabled), [enabled, 1 - enabled]);
    assert.deepEqual(reads.map(row => [row.bidFen, row.budgetFen]), [[bidFen, budgetFen], [bidFen, budgetFen]]);
    const current = f.data.prepare('SELECT writes,enabled,bidFen,budgetFen FROM sessions WHERE accountId=?').get(accountId);
    assert.deepEqual({...current}, {writes: 1, enabled: 1 - enabled, bidFen, budgetFen});
  }
}

for (const [size, pauses] of [...sizes.map(size => [size, Math.floor(size / 2)]), [30, 1], [30, 29]]) {
  test(`单机 ${size} 场，${pauses} 项托管暂停与 ${size - pauses} 项人工开启通过中心并发提交，逐户核实且重复确认不重写`, {
    timeout: 30_000,
  }, async t => {
    const f = await fixtureWithPauses(t, size, pauses);
    const jobs = await Promise.all(f.rows.map(row => authorize(f, row)));
    await assert.rejects(f.send({action: 'prepare', requestId: requestId(), source: 'manual',
      target: targetOf(f.rows.at(-1))}, f.signal), {status: 409});
    const queryMs = await focusedQueries(f);
    const start = performance.now();
    const receipts = await Promise.all(jobs.map(job => job.commit()));
    const elapsed = Math.ceil(performance.now() - start);
    for (const [index, result] of receipts.entries()) {
      assert.equal(result.state, 'verified', result.message);
      assert.equal(result.route, 'api');
      assert.equal(result.requestId, jobs[index].receipt.requestId);
      assert.deepEqual(result.target, targetOf(f.rows[index]));
      assert.ok(result.observedAt >= result.sentAt && result.sentAt >= result.createdAt);
    }
    assert.deepEqual(await Promise.all(jobs.map(job => job.commit())), receipts);
    await Promise.all(jobs.map(job => job.release()));
    verifySwitches(f);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM td_control_receipt WHERE state='verified'").get().n, size);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().n, 0);
    t.diagnostic(`单户明细 P95 为 ${queryMs} 毫秒，${size} 户提交并核实共 ${elapsed} 毫秒`);
  });
}

async function occupy(f, rows) {
  const {CODEX_HOME, PATH} = process.env;
  process.env.CODEX_HOME = f.directory;
  process.env.PATH = f.directory;
  f.defer(() => Object.assign(process.env, {CODEX_HOME, PATH}));
  const locks = await prepareWorkspaceDirectory();
  const occupied = rows.map(row => join(locks, digest(row.accountId) + '.lock'));
  const releases = [];
  for (const file of occupied) {
    const release = acquireSqliteOwner(file, '测试户锁无效');
    f.defer(release);
    releases.push(release);
  }
  return async () => {
    for (const release of releases) release();
    for (const file of occupied) acquireSqliteOwner(file, '测试结束后无法重新获得户锁')();
    assert.deepEqual((await readdir(locks)).sort(), occupied.map(file => basename(file)).sort());
  };
}

test('三十个浏览器户锁占用时可撤销全部预审，重复确认不触发提交', {
  skip: !sandbox && '须在离线沙箱内运行', timeout: 30_000,
}, async t => {
  const f = await fixture(t, 30);
  const releaseLocks = await occupy(f, f.rows);
  const jobs = await Promise.all(f.rows.map(row => authorize(f, row)));
  for (const {receipt, commit, release} of jobs) {
    const {requestId} = receipt;
    assert.equal((await f.send({action: 'cancel', requestId}, f.signal)).state, 'cancelled');
    assert.equal((await commit()).state, 'cancelled');
    await release();
  }
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM td_control_receipt WHERE state='revoked' AND sentAt IS NULL").get().n, 30);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().n, 0);
  assert.equal(f.data.prepare('SELECT count(*) AS n FROM confirmations').get().n, 0);
  assert.equal(f.data.prepare('SELECT sum(writes) AS n FROM sessions').get().n, 0);
  await releaseLocks();
});

test('同一工作台三十场监控，浏览器路径和户锁均不可用时人工与托管仍可通过 API 调控', {
  skip: !sandbox && '须在离线沙箱内运行', timeout: 30_000,
}, async t => {
  const f = await fixture(t, 30);
  const releaseLocks = await occupy(f, f.rows);
  const personal = personalService(f);
  const manual = f.rows.filter(row => !row.enabled);
  const managed = f.rows.filter(row => row.enabled);
  const strategy = f.data.prepare(`SELECT json_object('action','pause','index',key+1) AS text
    FROM json_each(?1,'$.当日授权对象') WHERE json_extract(value,'$.允许暂停')=1
    AND json_extract(?1,'$.核算实单数')>0 AND json_extract(?1,'$.核算后新增消耗分')=0
    AND json_extract(?1,'$.核算消耗分')>json_extract(?1,'$.核算实单数')*json_extract(?1,'$.目标实单成本分')
    ORDER BY json_extract(value,'$.当日消耗分') DESC LIMIT 1`);
  async function localCost({input, model, signal}) {
    signal.throwIfAborted();
    assert.equal(model, 'local-sql-cost');
    return strategy.get({'?1': input});
  }
  const desk = createDeskOperations({now: Date.now, profileId: null, readState: f.readState, send: f.send,
    chat: localCost, lifetime: f.signal});
  f.defer(desk.close);
  const operation = body => desk.operation(body, f.signal);
  const manage = body => desk.managed(body, f.signal);
  const start = ({roomId, accountId, projectId}) => manage({action: 'start', roomId, accountId, model: 'local-sql-cost',
    targetCostFen: 800, targetOrders: 100, durationMinutes: 2, maxActions: 1,
    targets: [{edition: 'standard', id: projectId, enable: false, pause: true}]});
  await Promise.all(f.rows.map(personal.start));
  const prepared = await Promise.all(manual.map(row => operation({action: 'prepare', target: targetOf(row)})));
  assert.deepEqual(desk.stats(), {browser: null, pending: 0, prepared: manual.length});
  await waitFor(() => personal.count() === f.rows.length);
  const confirming = Promise.all(prepared.map(({requestId}) => operation({action: 'confirm', requestId, confirmParentId: null})));
  const [confirmed] = await Promise.all([confirming, Promise.all(managed.map(start))]);
  for (const row of confirmed) assert.equal(row.state, 'verified', row.message);
  await waitFor(async () => {
    const {sessions} = await manage({action: 'status'});
    assert.equal(sessions.length, managed.length);
    for (const session of sessions) {
      if (session.state === 'running') return false;
      assert.equal(session.state, 'stopped', session.message);
      assert.equal(session.actions, 1, session.message);
      assert.match(session.message, /已核实/u);
    }
    return true;
  });
  assert.deepEqual(desk.stats(), {browser: null, pending: 0, prepared: 0});
  for (const {roomId} of f.rows) {
    const {monitor, records} = await personal.dispatch({action: 'get', roomId});
    assert.equal(monitor.state, 'running');
    assert.equal(records.length, 1);
  }
  await desk.close();
  await personal.close();
  verifySwitches(f);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM td_control_receipt WHERE state='verified'").get().n, 30);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get().n, 0);
  await releaseLocks();
});
