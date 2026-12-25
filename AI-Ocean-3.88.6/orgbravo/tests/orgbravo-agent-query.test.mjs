import assert from 'node:assert/strict';
import {hash, randomUUID} from 'node:crypto';
import {subscribe, unsubscribe} from 'node:diagnostics_channel';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {queryArchive, queryReport} from '../src/orgbravo/agent-query.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {createCenterClock} from '../src/orgbravo/center-time.mjs';
import {centerArchive} from '../src/orgbravo/client-center.mjs';
import {centerConnection} from '../src/orgbravo/client-config.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const [first, second, third] = demoAccounts;
const {accountId: account, host: {roomId: room}} = first;
const day = '2026-12-12';
const openedAt = Date.parse(day + 'T12:00:00+08:00');
const asOf = openedAt + 60_000;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-agent-query-'));
  const token = randomUUID(), accountIds = demoAccounts.map(row => row.accountId);
  const device = {id: 'agent-query', tokenHash: hash('sha256', token), accountIds};
  let at = openedAt, reads = 0, sources, app;
  const now = () => at;
  const requests = [];
  function inspect({request}) {
    if (request.socket.localPort !== Number(new URL(app.url).port)) return;
    requests.push([request.method, request.url, request.headers['x-orgbravo-detail'], request.headers['x-orgbravo-activity']]);
  }
  t.after(async () => {
    unsubscribe('http.server.request.start', inspect);
    try { await app?.close(); }
    finally {
      try { await sources?.close(); }
      finally { await rm(directory, {force: true, recursive: true}); }
    }
  });
  sources = await startDemoSources({now, openedAt, standalone: true, observe() { reads++; }});
  app = await startCenter({directory, now, devices: [device], collectionAccountIds: accountIds, intervalMs: 3_600_000,
    ocean: sources.ocean, orders: sources.orders, anchorLabels: {[third.host.awemeId]: '合成展示名称'},
    orderNames: {[first.host.awemeId]: first.host.name, [third.host.awemeId]: third.host.name}});
  await app.center.tick();
  at = asOf;
  await app.center.tick();
  const connection = centerConnection(app.url, token);
  connection.clock = createCenterClock({localNow: () => at - 1750, monotonicNow: () => at - openedAt});
  const changes = app.db.prepare('SELECT total_changes() AS n');
  subscribe('http.server.request.start', inspect);
  function readOnly() {
    const before = changes.get().n, calls = reads;
    return (...scopes) => {
      assert.deepEqual(requests.splice(0), scopes.map(scope => ['GET', '/api/state', scope, undefined]));
      assert.equal(changes.get().n, before);
      assert.equal(reads, calls);
    };
  }
  return {app, connection, readOnly, signal: AbortSignal.timeout(5_000),
    restrict: () => app.replaceDevices([{...device, accountIds: [account]}])};
}

test('报表按 CLI 口径保留整场消耗和实单，单户当日明细按房间筛选，撤权立即生效', async t => {
  const {connection, signal, readOnly, restrict} = await fixture(t);
  const check = readOnly();
  const summary = await queryReport(connection, {room}, signal);
  assert.deepEqual(summary.accounts.map(row => [row.accountId, 'detail' in row]), [[account, false], [second.accountId, false]]);
  const result = await queryReport(connection, {account, room}, signal);
  const [live] = summary.rooms;
  assert.deepEqual(result.rooms, [{...live, accountIds: [account]}]);
  assert.equal(live.accountCount, 2);
  assert.equal(live.sessionSpendFen, 1696);
  assert.equal(live.orderCount, 0);
  assert.equal(live.costBasis.through, asOf);
  assert.equal(live.costPerOrderFen, null);
  assert.equal('learningKey' in result.rooms[0], false);
  assert.equal(result.accounts.length, 1);
  assert.equal(result.accounts[0].costFen, 18_352);
  assert.deepEqual(result.accounts[0].detail.standard.map(row => [row.awemeId, row.spendFen]), [[first.host.awemeId, 695]]);
  check('summary', account);
  restrict();
  const reduced = readOnly();
  const [partial] = (await queryReport(connection, {room}, signal)).rooms;
  assert.equal(partial.partial, true);
  assert.equal(partial.orderCount, null);
  assert.equal('costBasis' in partial, false);
  await assert.rejects(queryReport(connection, {account: second.accountId}, signal), {status: 403});
  reduced('summary', second.accountId);
});

test('单户查询区分零值、缺失和截断，排除额外原始字段', async t => {
  const {app, connection, signal, readOnly} = await fixture(t);
  const store = createCenterStore(app.db), detail = store.detail(account);
  const project = detail.standard.find(row => row.awemeId === first.host.awemeId);
  detail.standard = Array.from({length: 21}, (_, i) => {
    const id = String(9000000000000000000n + BigInt(i));
    return {...project, id, projectId: id, name: '平台原文', spendFen: i, paid: 0, clicks: null};
  });
  store.setDetail(account, asOf, JSON.stringify(detail));
  const check = readOnly();
  const result = await queryReport(connection, {account}, signal);
  assert.equal(result.truncated, true);
  const {standard} = result.accounts[0].detail;
  assert.deepEqual(standard.map(row => row.spendFen), Array.from({length: 20}, (_, i) => 20 - i));
  assert.ok(standard.every(row => row.paid === 0 && row.clicks === null && !('name' in row)));
  check(account);
  store.clearDetail(account);
  const missing = readOnly();
  assert.equal((await queryReport(connection, {account}, signal)).accounts[0].detail, null);
  missing(account);
});

test('复盘只读授权整场字段，按下播日和房间筛选，不取操作日志，不带隐藏学习标识', async t => {
  const {connection, signal, readOnly, restrict} = await fixture(t);
  const check = readOnly();
  const {roomId, awemeId} = third.host;
  const original = await centerArchive(connection, day, signal, connection.clock.now);
  assert.match(original.rows[0].learningKey, /^[a-f0-9]{64}$/u);
  assert.equal(original.rows[0].anchorName, '合成展示名称');
  const result = await queryArchive(connection, {day}, signal);
  assert.deepEqual(result, {day, asOf, truncated: false, rows: [{roomId, awemeId, accountIds: [third.accountId],
    startedAt: openedAt - 74 * 60_000, endedAt: openedAt - 14 * 60_000, observedAt: asOf, ordersAt: asOf,
    sessionSpendFen: 15_810, orderCount: 21}]});
  assert.equal('learningKey' in result.rows[0], false);
  assert.deepEqual(await queryArchive(connection, {day, room: roomId}, signal), result);
  assert.deepEqual((await queryArchive(connection, {day, room}, signal)).rows, []);
  assert.deepEqual((await queryArchive(connection, {day: '2026-12-11'}, signal)).rows, []);
  check('archive.' + day, 'archive.' + day, 'archive.' + day, 'archive.' + day, 'archive.2026-12-11');
  restrict();
  const reduced = readOnly();
  assert.deepEqual((await queryArchive(connection, {day, room: roomId}, signal)).rows, []);
  reduced('archive.' + day);
});

test('非法查询参数和已取消的请求均不访问中心', async t => {
  const {connection, signal, readOnly} = await fixture(t);
  const check = readOnly();
  for (const input of [null, [], '1', {account: 1}, {account: '01'}, {account: '1e5'}, {room: null}, {room: ' 1'},
    {room: '0'}, {room: '9'.repeat(33)}, {day}, {refresh: true}, {account, room, extra: false}, Object.create({room})]) {
    await assert.rejects(queryReport(connection, input, signal), {status: 400});
  }
  for (const input of [{}, {day: 20261212}, {day: '2026-12-13'}, {day: '2026-11-12'}, {day: '2026-11-31'},
    {day: '2026-12-1'}, {day, room: 1}, {day, room: ''}, {day, account}, {day, activity: true}]) {
    await assert.rejects(queryArchive(connection, input, signal), {status: 400});
  }
  const cancelled = AbortSignal.abort();
  await assert.rejects(queryReport(connection, {}, cancelled), error => error === cancelled.reason);
  await assert.rejects(queryArchive(connection, {day}, cancelled), error => error === cancelled.reason);
  check();
});
