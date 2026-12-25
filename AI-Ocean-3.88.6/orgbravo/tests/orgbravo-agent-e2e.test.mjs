import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {beijingDay, beijingMidnight} from '../src/simple/today-live-rooms-time.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {createBackups} from '../src/orgbravo/maintenance-backup.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {centerRecords, operatorStudy, roomNumber, targetId} from './orgbravo-learning-operator-history-fixture.mjs';

const script = join(import.meta.dirname, '../scripts/orgbravo-mcp.mjs');
const accounts = demoAccounts.map(row => row.accountId);
const roomId = demoAccounts[0].host.roomId;
const pair = demoAccounts.filter(row => row.host.roomId === roomId).map(row => row.accountId);
const overview = {action: 'agentOverview'};

async function startMcp(services, root, centerUrl, token) {
  const home = await mkdtemp(join(root, 'mcp-'));
  const config = join(home, 'client.json');
  await writeFile(config, JSON.stringify({centerUrl, token}), {mode: 0o600});
  const child = spawn(process.execPath, [script, '--config', config], {
    cwd: home, env: {HOME: home, TMPDIR: home}, stdio: 'pipe', timeout: 30_000,
  });
  const closed = once(child, 'close');
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  let stderr = '', id = 0;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  services.defer(async () => {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
    assert.ok(!stderr.includes(token));
  });

  const send = message => child.stdin.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n');
  async function request(method, params) {
    send({id: ++id, method, params});
    const {value, done} = await lines.next();
    assert.ok(!done, method + ' 未收到响应 ' + stderr);
    assert.ok(!value.includes(token));
    const reply = JSON.parse(value);
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined, method);
    return reply.result;
  }
  const protocolVersion = '2025-06-18';
  const info = await request('initialize', {protocolVersion, capabilities: {}, clientInfo: {name: 'orgbravo-e2e', version: '1'}});
  assert.equal(info.protocolVersion, protocolVersion);
  assert.ok(info.capabilities.tools);
  send({method: 'notifications/initialized'});
  const {tools} = await request('tools/list', {});
  const read = ['list_live_rooms', 'get_room_summary', 'get_ad_details', 'get_room_history', 'list_session_reviews',
    'list_operator_lessons', 'list_experience_patterns', 'search_experience', 'get_strategy_performance', 'get_decision_result',
    'list_contributions', 'new_event_id', 'get_upload_status'];
  const write = ['submit_decision', 'submit_experience', 'submit_review', 'flush_contributions'];
  assert.equal(tools.length, 17);
  assert.deepEqual(tools.filter(tool => tool.annotations.readOnlyHint === true).map(tool => tool.name).sort(), read.sort());
  assert.deepEqual(tools.filter(tool => tool.annotations.readOnlyHint === false).map(tool => tool.name).sort(), write.sort());
  const lessons = tools.find(tool => tool.name === 'list_operator_lessons');
  assert.equal(lessons.annotations.destructiveHint, false);
  assert.equal(lessons.inputSchema.additionalProperties, false);
  assert.deepEqual(lessons.inputSchema.required, []);
  const parameters = lessons.inputSchema.properties;
  assert.deepEqual(Object.keys(parameters).sort(), ['awemeId', 'kind', 'limit', 'offset', 'quality', 'referenceRoomId',
    'roomId', 'scope', 'stage', 'tier', 'view']);
  assert.deepEqual(parameters.view.enum, ['lessons', 'episodes', 'sequences', 'strategies']);
  assert.equal(parameters.view.default, 'lessons');
  for (const key of ['referenceRoomId', 'roomId', 'awemeId']) assert.equal(parameters[key].type, 'string');
  assert.deepEqual(parameters.scope.enum, ['personal', 'team']);
  assert.deepEqual(parameters.kind.enum, ['bidUp', 'bidDown', 'budgetUp', 'budgetDown', 'enable', 'pause', 'rateUp', 'rateDown', 'mixed']);
  assert.deepEqual(parameters.stage.enum, ['opening', 'steady', 'late']);
  assert.deepEqual(parameters.tier.enum, ['observation', 'single', 'emerging', 'reference', 'stable', 'disputed']);
  assert.deepEqual(parameters.quality.enum, ['comparable', 'observed', 'incomplete']);
  assert.deepEqual(parameters.limit, {type: 'integer', minimum: 1, maximum: 50, default: 20});
  assert.deepEqual(parameters.offset, {type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER});
  const patterns = tools.find(tool => tool.name === 'list_experience_patterns');
  assert.equal(patterns.annotations.destructiveHint, false);
  assert.equal(patterns.inputSchema.additionalProperties, false);
  assert.deepEqual(patterns.inputSchema.required, []);
  const filters = patterns.inputSchema.properties;
  assert.deepEqual(Object.keys(filters).sort(), ['kind', 'limit', 'offset', 'referenceRoomId', 'scope', 'tier']);
  assert.equal(filters.referenceRoomId.type, 'string');
  assert.deepEqual(filters.scope.enum, ['personal', 'team']);
  assert.deepEqual(filters.tier.enum, ['single', 'emerging', 'reference', 'stable', 'disputed']);
  assert.deepEqual(filters.kind.enum, ['adjacentCost', 'adjacentPace', 'recovery', 'spendPace',
    'openingCost', 'lateCost', 'actionCost', 'actionPace']);
  assert.deepEqual(filters.limit, {type: 'integer', minimum: 1, maximum: 100, default: 5});
  assert.deepEqual(filters.offset, {type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER});
  const reviews = tools.find(tool => tool.name === 'list_session_reviews');
  assert.equal(reviews?.annotations.readOnlyHint, true);
  assert.equal(reviews.inputSchema.additionalProperties, false);
  assert.deepEqual(reviews.inputSchema.properties.status.enum, ['observation', 'candidate', 'preliminary', 'validated', 'disputed']);
  return async (name, args, expectedError) => {
    const result = await request('tools/call', {name, arguments: args});
    if (expectedError) {
      assert.equal(result.isError, true, name);
      assert.match(result.content[0].text, expectedError);
      assert.equal(result.structuredContent, undefined);
      return result;
    }
    assert.ok(!result.isError, name + ' ' + result.content[0].text);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return result.structuredContent;
  };
}

async function fixture(t) {
  const lifetime = new AsyncDisposableStack();
  t.after(() => lifetime.disposeAsync());
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-agent-e2e-')));
  lifetime.defer(() => rm(root, {recursive: true, force: true}));
  let elapsed = 0;
  const now = () => Date.now() + elapsed;
  const source = await startDemoSources({now, standalone: true, openedAt: now() - 15 * 60_000});
  lifetime.defer(source.close);
  const tokens = {admin: randomUUID(), writer: randomUUID(), reader: randomUUID()};
  const devices = Object.entries(tokens).map(([id, token]) => ({id, tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: id === 'admin' ? accounts : pair, controlAccountIds: [], expiresAt: now() + 86_400_000}));

  return async function start(directory = join(root, 'center')) {
    const services = lifetime.use(new AsyncDisposableStack());
    const center = await startCenter({directory, host: '127.0.0.1', port: 0, now, devices,
      ocean: source.ocean, orders: source.orders, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels,
      collectionAccountIds: accounts, adminDeviceIds: ['admin'], requireManagedPolicy: true, intervalMs: 3_600_000});
    services.defer(center.close);
    async function collectBasis() {
      const signal = AbortSignal.timeout(10_000);
      for (let round = 0; round < 8; round++) {
        await center.center.tick();
        const {rooms} = await centerState({url: new URL(center.url), token: tokens.admin}, signal, 'summary');
        const room = rooms.find(row => row.roomId === roomId);
        if (room?.status === 'LIVING' && room.costBasis?.through >= now() - 120_000) return room.costBasis;
      }
      assert.fail('中心未取得在播场次的同期消耗和实单。');
    }
    await collectBasis();

    async function desktop(id) {
      const {url, close} = await startClient({directory: join(root, id), port: 0, centerUrl: center.url, token: tokens[id], now});
      services.defer(close);
      return async (body, status = 200) => {
        const response = await fetch(url + '/api/learning', {method: 'POST', signal: AbortSignal.timeout(10_000),
          headers: {origin: url, 'x-orgbravo': '2.0', 'content-type': 'application/json'}, body: JSON.stringify(body)});
        const data = await response.json();
        assert.equal(response.status, status, body.action + ' ' + (data.error ?? ''));
        assert.equal(response.headers.get('cache-control'), 'no-store');
        if (status === 200) assert.equal(data.ok, true);
        return data;
      };
    }
    async function measure() {
      elapsed += 10 * 60_000;
      return collectBasis();
    }
    async function restoreSnapshot() {
      const backups = createBackups({db: center.db, directory, now, signal: AbortSignal.timeout(15_000)});
      await backups.run(now());
      const {at, count, error} = backups.status();
      assert.equal(error, null);
      assert.equal(count, 1);
      const {digest} = center.db.prepare('SELECT digest FROM td_maintenance_backup WHERE at=?').get(at);
      const path = join(directory, 'backups', 'orgbravo-' + at + '-' + digest + '.sqlite');
      const target = join(root, 'restored');
      await services.disposeAsync();
      const restore = join(import.meta.dirname, '../scripts/orgbravo-restore.mjs');
      const result = spawnSync(process.execPath, [restore, '--backup', path, '--directory', target],
        {cwd: root, encoding: 'utf8', timeout: 15_000});
      assert.equal(result.status, 0, result.stderr);
      return start(target);
    }
    return {db: center.db, admin: await desktop('admin'), reader: await desktop('reader'), writer: await desktop('writer'), restoreSnapshot,
      mcp: id => startMcp(services, root, center.url, tokens[id]), measure, close: () => services.disposeAsync()};
  };
}

async function grant(admin, action, deviceId, accountIds) {
  const {version, operators} = await admin({action: action === 'agentGrant' ? 'agentPermissions' : 'permissions'});
  const {confirmation} = operators.find(row => row.deviceId === deviceId);
  const saved = await admin({action, version, deviceId, accountIds, confirmation});
  assert.equal(saved.version, version + 1);
  assert.deepEqual(saved.operators.find(row => row.deviceId === deviceId).accountIds, accountIds);
}

function assertHidden(result, event) {
  const encoded = JSON.stringify(result);
  assert.ok(!encoded.includes(event.reason));
  assert.ok(!encoded.includes(event.id));
}

function sessionView(start, accountIds) {
  const {awemeId, anchorId, name: anchorName} = demoAccounts.find(row => row.accountId === accountIds[0]).host;
  return operatorStudy({start, accountIds, awemeId, anchorId, anchorName}).view;
}

test('MCP 判断须独立授权，重启后仍幂等，撤权后拒写，原文仅本人和管理员可见', async t => {
  const start = await fixture(t);
  const first = await start();
  const writer = await first.mcp('writer');
  const {rooms} = await writer('list_live_rooms', {});
  const room = rooms.find(row => row.roomId === roomId);
  assert.equal(room.status, 'LIVING');
  assert.deepEqual(room.accountIds, pair);
  assert.ok(room.costBasis);
  const event = {id: randomUUID(), roomId: room.roomId, accountIds: room.accountIds, at: Date.now(),
    model: 'demo-v2', action: 'observe', reason: '主投和协投户均有消耗，继续观察整场实单成本。',
    targetCostFen: 3000, targetOrders: 30, expectedSpendFen: 10_000, expectedOrders: 5};
  const submit = 'submit_decision', result = 'get_decision_result';
  const denied = /权限/u;
  await writer(submit, event, denied);
  assert.deepEqual((await first.admin(overview)).rows, []);
  await grant(first.admin, 'agentGrant', 'writer', pair);
  await first.writer({action: 'central'}, 403);
  await writer(submit, {...event, id: randomUUID(), accountIds: pair.slice(0, 1)}, denied);
  for (const extra of [{kind: 'review'}, {source: 'desktop'}, {outcome: {status: 'within'}}]) {
    await writer(submit, {...event, ...extra}, /核对参数/u);
  }

  const {id} = event;
  assert.partialDeepStrictEqual(await writer(submit, event), {accepted: true, duplicate: false, id});
  assert.partialDeepStrictEqual(await writer(submit, event), {accepted: true, duplicate: true, id});
  await writer(submit, {...event, reason: '同一编号修改原文'}, /变化|冲突/u);
  const {row} = await writer(result, {id});
  assert.partialDeepStrictEqual(row, {...event, kind: 'decision', source: 'mcp', deviceId: 'writer'});
  assert.ok(Number.isSafeInteger(row.receivedAt) && row.receivedAt >= event.at);
  assert.ok(row.outcome === null || row.outcome.status === 'pending');
  assert.deepEqual((await first.writer(overview)).rows, [row]);
  assert.deepEqual((await first.admin(overview)).rows, [row]);
  await first.close();

  const next = await start();
  const replay = await next.mcp('writer');
  assert.deepEqual((await replay(result, {id})).row, row);
  assert.partialDeepStrictEqual(await replay(submit, event), {accepted: true, duplicate: true, id});
  assert.deepEqual((await next.admin(overview)).rows, [row]);

  await grant(next.admin, 'grant', 'reader', pair);
  await next.reader({action: 'central'});
  await next.reader({action: 'agentPermissions'}, 403);
  const reader = await next.mcp('reader');
  await reader(submit, {...event, id: randomUUID()}, denied);
  async function checkPrivacy() {
    assertHidden(await reader(result, {id}, /未找到|权限/u), event);
    const visible = await next.reader(overview);
    assert.deepEqual(visible.rows, []);
    assertHidden(visible, event);
  }
  await checkPrivacy();
  await grant(next.admin, 'agentGrant', 'reader', pair);
  await checkPrivacy();

  await grant(next.admin, 'agentGrant', 'writer', []);
  await replay(submit, {...event, id: randomUUID()}, denied);
  assertHidden(await replay(result, {id}, /未找到|权限/u), event);
  assert.deepEqual((await next.admin(overview)).rows, [row]);

  const before = room.costBasis, after = await next.measure();
  const spendFen = after.spendFen - before.spendFen, orders = after.orderCount - before.orderCount;
  assert.ok(orders > 0 && spendFen > orders * event.targetCostFen);
  const outcome = {status: 'over', through: after.through, spendFen, orders, costPerOrderFen: Math.round(spendFen / orders)};
  assert.deepEqual((await next.admin(overview)).rows, [{...row, outcome}]);
  assertHidden(await next.reader(overview), event);
});

test('工作台和 MCP 共用场次，三个事件分别入库，历史检索和补传不重复计入经验', async t => {
  const start = await fixture(t);
  const services = await start();
  const call = await services.mcp('admin');
  const {rooms} = await call('get_room_summary', {room: roomId});
  assert.deepEqual(rooms.map(row => row.roomId), [roomId]);
  assert.deepEqual(rooms[0].accountIds, pair);
  const {accounts: detail} = await call('get_ad_details', {room: roomId, account: pair[0]});
  assert.deepEqual(detail.map(row => row.accountId), [pair[0]]);
  const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const history = await call('get_room_history', {day, room: roomId});
  assert.deepEqual(history.rows, []);
  assert.equal(history.day, day);
  const fields = {roomId, accountIds: pair, action: 'observe', model: 'demo-v2'};
  const first = await call('new_event_id', {});
  const decision = {...first, ...fields, reason: '订单正在回传，等待下一轮同期消耗。'};
  const experience = {...await call('new_event_id', {}), ...fields, reason: '低单量时先对齐实单和消耗截止时间。'};
  const review = {...await call('new_event_id', {}), ...fields, referenceId: first.id, reason: '样本还不足，保留观察。'};
  for (const [kind, row] of Object.entries({decision, experience, review})) {
    const result = await call('submit_' + kind, row);
    assert.partialDeepStrictEqual(result, {id: row.id, accepted: true, duplicate: false});
    const {rows} = await call('list_contributions', {roomId, kind});
    assert.equal(rows.length, 1);
    assert.partialDeepStrictEqual(rows[0], {...row, kind, deviceId: 'admin'});
  }
  const queue = {pending: 0, blocked: 0, lastError: null};
  assert.deepEqual(await call('get_upload_status', {}), queue);
  assert.deepEqual(await call('flush_contributions', {}), {queue, sent: null});
  assert.deepEqual((await services.admin(overview)).rows.map(row => row.id), [review.id, experience.id, decision.id]);
  assert.deepEqual((await call('search_experience', {roomId})).cards, []);
  assert.deepEqual((await call('get_strategy_performance', {roomId})).models, []);
});

test('MCP 开播按同一绑定查逐场复盘，按场次、抖音号和状态筛选，未验证记录与已验证经验分开', async t => {
  const start = await fixture(t);
  const {db, admin, mcp} = await start();
  const from = Date.now() - 24 * 86_400_000;
  const {awemeId} = demoAccounts[0].host;
  const view = sessionView(from, pair), other = sessionView(from, [demoAccounts[2].accountId]);
  const {record} = centerRecords(db, from);
  record(other(0, 55, 1000, 3));
  const openingDays = [1, 8, 15, 22];
  for (const day of openingDays) record(view(day, 55, 8500, 10));

  const query = 'list_session_reviews', current = {referenceRoomId: roomId};
  const manager = await mcp('admin'), writer = await mcp('writer'), reader = await mcp('reader');
  assert.ok((await manager(query, {})).rows.some(row => row.roomId === roomNumber(0)));
  assert.deepEqual((await manager(query, current)).rows.map(row => row.roomId), openingDays.toReversed().map(roomNumber));
  await grant(admin, 'agentGrant', 'writer', pair);
  await writer(query, current, /权限/u);
  const event = {...await writer('new_event_id', {}), roomId: roomNumber(22), accountIds: pair,
    model: 'demo-v2', action: 'observe', reason: '只向中心登记这条复盘原文。'};
  assert.equal((await writer('submit_review', event)).accepted, true);

  await grant(admin, 'grant', 'reader', pair);
  const first = await reader(query, {...current, limit: 2, offset: 0});
  assertHidden(first, event);
  assert.deepEqual(Object.keys(first).sort(), ['asOf', 'rows', 'total', 'truncated']);
  assert.doesNotMatch(JSON.stringify(first), /"(?:binding|principal|deviceId|learningKey|orderBinding|seal)":/u);
  assert.equal(first.total, 4);
  assert.equal(first.truncated, true);
  assert.deepEqual(first.rows.map(row => row.roomId), [roomNumber(22), roomNumber(15)]);
  const [latest] = first.rows;
  assert.partialDeepStrictEqual(latest, {roomId: event.roomId, awemeId, accountIds: pair, sessionSpendFen: 8500,
    orderCount: 10, costFen: 850, mature: true,
    validation: {status: 'candidate', support: 0, against: 0, supportRoomIds: [], againstRoomIds: []}});
  assert.ok(latest.summary && latest.lesson && latest.nextCheck);
  const next = await reader(query, {...current, limit: 2, offset: 2});
  assert.deepEqual(next.rows.map(row => row.roomId), [roomNumber(8), roomNumber(1)]);
  assert.equal(next.truncated, false);
  const verified = await reader(query, {awemeId, status: 'validated'});
  assert.deepEqual(verified.rows.map(row => row.roomId), [roomNumber(1)]);
  assert.equal(verified.rows[0].validation.support, 3);
  assert.deepEqual(verified.rows[0].validation.supportRoomIds.toSorted(), openingDays.slice(1).map(roomNumber));
  const exact = {roomId: event.roomId};
  assert.deepEqual((await reader(query, exact)).rows, [latest]);
  assert.deepEqual((await reader(query, {...exact, status: 'validated'})).rows, []);
  assert.deepEqual((await reader(query, {awemeId: demoAccounts[2].host.awemeId})).rows, []);
  const experience = await reader('search_experience', {roomId});
  assert.deepEqual(experience.cards, []);
  assert.equal(experience.sampleSize, 0);
  assert.equal(experience.rows, undefined);
  for (const invalid of [{...current, roomId}, {roomId: 1}, {referenceRoomId: 1}, {awemeId: ''}, {status: 'unknown'}, {limit: 0},
    {limit: 257}, {offset: -1}, {offset: 0.1}, {action: 'agentGrant'}, {accountIds: pair}]) {
    await reader(query, invalid, /核对参数/u);
  }
  await grant(admin, 'grant', 'reader', [pair[0]]);
  assert.deepEqual((await reader(query, {})).rows, []);
  await grant(admin, 'grant', 'reader', []);
  await reader(query, current, /权限/u);
});

function recordRestarts(db) {
  const from = beijingMidnight(beijingDay(Date.now())) - 4 * 86_400_000 + 9 * 3_600_000;
  const {record} = centerRecords(db, from);
  const other = [demoAccounts[2].accountId];
  for (let day = 0; day < 3; day++) {
    const sessions = [[pair, 0, 3], [other, 0, 3], [pair, 50, 4], [other, 50, day === 2 ? 2 : 4]];
    for (const [index, [ids, minutes, orders]] of sessions.entries()) {
      const state = sessionView(from + minutes * 60_000, ids)(day, 55, 30_000, orders);
      state.rooms[0].roomId = roomNumber(4 * day + index);
      record(state);
    }
  }
}

test('MCP 归纳经验只读，按主播和团队分别查支持与反例，翻页不泄露贡献原文或越权场次', async t => {
  const start = await fixture(t);
  const {db, admin, mcp} = await start();
  recordRestarts(db);
  const query = 'list_experience_patterns', current = {referenceRoomId: roomId};
  const manager = await mcp('admin'), writer = await mcp('writer'), reader = await mcp('reader');
  await grant(admin, 'agentGrant', 'writer', pair);
  await writer(query, current, /权限/u);
  const event = {...await writer('new_event_id', {}), roomId: roomNumber(10), accountIds: pair,
    model: 'demo-v2', action: 'observe', reason: '本次复盘原文仅提交给中心。'};
  assert.equal((await writer('submit_review', event)).accepted, true);
  await grant(admin, 'grant', 'reader', pair);
  db.exec('PRAGMA query_only=ON');
  try {
    const all = await manager(query, {});
    assert.deepEqual(Object.keys(all).sort(), ['asOf', 'coverage', 'rows', 'total', 'truncated']);
    const closed = await manager('list_session_reviews', {roomId: demoAccounts[2].host.roomId});
    assert.equal(closed.rows[0].mature, true);
    assert.deepEqual(all.coverage, {sessions: 13, mature: 13, groups: 2, operators: 0, windows: {10: 0, 20: 0, 30: 0}});
    assert.equal(all.total, 6);
    assert.equal(all.rows.length, 5);
    assert.equal(all.truncated, true);
    const rest = await manager(query, {offset: all.rows.length});
    assert.equal(rest.rows.length, 1);
    assert.equal(rest.truncated, false);
    assert.equal(new Set([...all.rows, ...rest.rows].map(row => row.id)).size, all.total);

    const team = await manager(query, {...current, scope: 'team', kind: 'adjacentCost'});
    assert.partialDeepStrictEqual(team.coverage, {sessions: 12, mature: 12, groups: 2});
    assert.equal(team.total, 1);
    const [cost] = team.rows;
    assert.partialDeepStrictEqual(cost, {scope: 'team', kind: 'adjacentCost', tier: 'stable', support: 5, against: 1, anchors: 2, days: 3});
    assert.ok(cost.title && cost.summary && cost.nextCheck && cost.caution);
    assert.deepEqual(cost.evidence.filter(row => !row.support).map(row => row.roomIds), [[roomNumber(9), roomNumber(11)]]);
    assert.ok(cost.evidence.some(row => row.support && row.detail && row.roomIds.includes(roomNumber(10))));
    assert.deepEqual((await manager(query, {...current, scope: 'team', kind: cost.kind, tier: cost.tier})).rows, [cost]);
    const personal = await manager(query, {...current, scope: 'personal', limit: 100});
    assert.equal(personal.total, 2);
    assert.deepEqual(personal.rows.map(row => row.kind).sort(), ['adjacentCost', 'adjacentPace']);
    for (const row of personal.rows) {
      assert.partialDeepStrictEqual(row, {scope: 'personal', tier: 'reference', anchorName: demoAccounts[0].host.name, support: 3, against: 0});
    }
    const first = await reader(query, {...current, limit: 1, offset: 0});
    const last = await reader(query, {...current, limit: 1, offset: 1});
    assert.equal(first.total, 2);
    assert.equal(first.truncated, true);
    assert.equal(last.truncated, false);
    assert.deepEqual([...first.rows, ...last.rows], personal.rows);
    assert.partialDeepStrictEqual(first.coverage, {sessions: 6, mature: 6, groups: 1});
    assert.deepEqual((await reader(query, {...current, scope: 'team'})).rows, []);
    assert.deepEqual((await reader(query, {offset: Number.MAX_SAFE_INTEGER})).rows, []);
    for (const page of [all, rest, team, personal, first, last]) {
      assertHidden(page, event);
      assert.doesNotMatch(JSON.stringify(page), /"(?:admin|sources|anchorId|awemeId|binding|accountIds|principal|deviceId|learningKey|orderBinding|seal)":/u);
    }
  } finally {
    db.exec('PRAGMA query_only=OFF');
  }
  for (const invalid of [{roomId}, {referenceRoomId: 1}, {referenceRoomId: '001'}, {scope: 'all'}, {tier: 'validated'},
    {kind: 'decision'}, {limit: 0}, {limit: 101}, {limit: 1.5}, {offset: -1}, {offset: 0.1}, {offset: 2 ** 53},
    {action: 'agentGrant'}, {admin: true}, {accountIds: accounts}]) {
    await reader(query, invalid, /核对参数/u);
  }
  await grant(admin, 'grant', 'reader', [pair[0]]);
  const partial = await reader(query, current);
  assert.partialDeepStrictEqual(partial, {rows: [], total: 0, truncated: false, coverage: {sessions: 0, mature: 0, groups: 0}});
  await grant(admin, 'grant', 'reader', []);
  await reader(query, current, /权限/u);
});

function recordOpening(record, view, day, orders) {
  record(view(day, 5, 1000, 1));
  record(view(day, 15, 3000, 3));
  record(view(day, 17, 3400, 4));
  record(view(day, 28, 6100, orders));
  const closed = view(day, 55, 8500, 10);
  record(closed);
  return closed.rooms[0];
}

function recordBids(db) {
  const from = beijingMidnight(beijingDay(Date.now())) - 6 * 86_400_000;
  const {record, read} = centerRecords(db, from);
  const view = sessionView(from, pair);
  for (let day = 0; day < 5; day++) {
    const room = recordOpening(record, view, day, day === 4 ? 5 : 7);
    assert.equal(read(room, room.startedAt + 16 * 60_000).complete, true);
  }
}

test('MCP 操作经验按实测时段保留反例，不返回投手、对象或日志原文', async t => {
  const start = await fixture(t);
  const {db, mcp} = await start();
  recordBids(db);
  const call = await mcp('admin');
  const query = {referenceRoomId: roomId, scope: 'personal', kind: 'actionCost'};
  const result = await call('list_experience_patterns', query);
  assert.partialDeepStrictEqual(result, {total: 1, truncated: false, coverage: {operators: 5, windows: {10: 5, 20: 0, 30: 0}}});
  const [cost] = result.rows;
  assert.partialDeepStrictEqual(cost, {kind: 'actionCost', action: 'bid', direction: 'decrease', edition: 'marketing',
    minutes: 10, support: 4, against: 1, tier: 'stable'});
  assert.deepEqual(cost.evidence.filter(row => !row.support).map(row => row.roomIds), [[roomNumber(4)]]);
  assert.doesNotMatch(JSON.stringify(result), /测试投手|测试单元|修改 出价|"(?:operator|targetId|requestId|changes)":/u);
});

test('MCP 只读查询同类投手操作，按证据回查反例和前后实测值，完整户组撤权即时生效', async t => {
  const start = await fixture(t);
  const {db, admin, mcp} = await start();
  recordBids(db);
  const query = 'list_operator_lessons', current = {referenceRoomId: roomId};
  const {awemeId} = demoAccounts[0].host;
  const personal = {...current, scope: 'personal', stage: 'opening', kind: 'bidDown'};
  const episodes = {view: 'episodes'}, exact = {...episodes, roomId: roomNumber(4)};
  const writer = await mcp('writer'), reader = await mcp('reader');
  await grant(admin, 'agentGrant', 'writer', pair);
  await writer(query, personal, /权限/u);
  await writer(query, exact, /权限/u);
  const event = {...await writer('new_event_id', {}), roomId: exact.roomId, accountIds: pair,
    model: 'demo-v2', action: 'observe', reason: '只提交本人复盘原文。'};
  assert.equal((await writer('submit_review', event)).accepted, true);
  await grant(admin, 'grant', 'reader', pair);
  db.exec('PRAGMA query_only=ON');
  try {
    const page = await reader(query, personal);
    assert.deepEqual(Object.keys(page).sort(), ['asOf', 'coverage', 'rows', 'total', 'truncated']);
    assert.partialDeepStrictEqual(page, {total: 1, truncated: false, coverage: {sessions: 5, mature: 5, withLogs: 5,
      actions: 5, episodes: 5, comparable: 5, observed: 0, incomplete: 0, windows: {10: 5}}});
    const [lesson] = page.rows;
    assert.partialDeepStrictEqual(lesson, {scope: 'personal', kind: 'bidDown', stage: 'opening', episodes: 5,
      actions: 5, support: 4, against: 1, observed: 0, days: 5, anchors: 1});
    assert.ok(lesson.title && lesson.summary && lesson.caution && lesson.nextCheck);
    assert.deepEqual((await reader(query, {...personal, view: 'lessons', tier: lesson.tier})).rows, [lesson]);
    assert.deepEqual((await reader(query, {awemeId})).rows, [lesson]);
    for (const filters of [{scope: 'team'}, {stage: 'late'}, {kind: 'bidUp'}, {tier: 'observation'}]) {
      assert.deepEqual((await reader(query, {...personal, ...filters})).rows, []);
    }
    const [against] = lesson.evidence.filter(row => row.outcome === 'against');
    assert.equal(against.roomId, exact.roomId);
    assert.ok(lesson.evidence.some(row => row.outcome === 'support' && row.roomId === roomNumber(0)));
    const detail = await reader(query, exact);
    assert.partialDeepStrictEqual(detail, {total: 1, truncated: false, coverage: {sessions: 1, episodes: 1}});
    const [episode] = detail.rows;
    assert.partialDeepStrictEqual(episode, {roomId: against.roomId, id: against.episodeId, at: against.at,
      kind: 'bidDown', stage: 'opening', primary: 10, quality: 'comparable', complete: true, corrected: false});
    assert.deepEqual(episode.changes, [{at: against.at, action: 'bid', previous: 38000, next: 36000,
      source: 'platform', edition: 'marketing', compound: false}]);
    assert.deepEqual(episode.windows.map(row => row.minutes), [3, 5, 10, 20, 30]);
    const m = 60_000, {at} = episode;
    assert.deepEqual(episode.windows.find(row => row.minutes === episode.primary), {minutes: 10, status: 'ready',
      before: {from: at - 11 * m, through: at - m, spendFen: 2000, orders: 2},
      after: {from: at + m, through: at + 12 * m, spendFen: 2700, orders: 1}});
    const filters = {...current, ...episodes, stage: 'opening', kind: 'bidDown', quality: 'comparable'};
    const first = await reader(query, {...filters, limit: 2});
    assert.equal(first.total, 5);
    assert.equal(first.truncated, true);
    assert.equal(first.rows.length, 2);
    const next = await reader(query, {...filters, limit: 50, offset: first.rows.length});
    assert.equal(next.truncated, false);
    const all = await reader(query, filters);
    assert.deepEqual([...first.rows, ...next.rows], all.rows);
    assert.equal(new Set(all.rows.map(row => row.id)).size, 5);
    assert.deepEqual(all.rows.find(row => row.id === against.episodeId), episode);
    const byHandle = await reader(query, {...episodes, awemeId});
    assert.deepEqual(byHandle.rows, all.rows.toSorted((a, b) => b.at - a.at));
    assert.deepEqual((await reader(query, {...filters, quality: 'observed'})).rows, []);
    assert.deepEqual((await reader(query, {...episodes, awemeId: demoAccounts[2].host.awemeId})).rows, []);
    assert.deepEqual((await reader(query, {offset: Number.MAX_SAFE_INTEGER})).rows, []);
    for (const result of [page, detail, first, next, all, byHandle]) {
      assertHidden(result, event);
      const text = JSON.stringify(result);
      assert.doesNotMatch(text, /测试投手|测试单元|修改 出价|"(?:operator|objectId|objectName|targetId|requestId|deviceId)":/u);
      assert.doesNotMatch(text, /"(?:admin|sources|awemeId|anchorId|accountId|accountIds|principal|binding|seal)":/u);
      assert.ok(!accounts.some(id => text.includes(id)));
    }
  } finally {
    db.exec('PRAGMA query_only=OFF');
  }
  for (const invalid of [{view: 'all'}, {roomId}, {...current, ...exact}, {...current, awemeId}, {...exact, awemeId},
    {awemeId: ''}, {awemeId: 'a b'}, {referenceRoomId: 1}, {...episodes, roomId: '001'}, {scope: 'all'},
    {...episodes, scope: 'personal'}, {...episodes, tier: 'stable'}, {quality: 'comparable'}, {...episodes, quality: 'ready'},
    {stage: 'all'}, {tier: 'validated'}, {kind: 'bid'}, {limit: 0}, {limit: 51}, {limit: 1.5}, {offset: -1}, {offset: 2 ** 53},
    {action: 'agentGrant'}, {admin: true}, {accountIds: accounts}, {episodeId: 'private'}]) {
    await reader(query, invalid, /核对参数/u);
  }
  await grant(admin, 'grant', 'reader', [pair[0]]);
  for (const args of [personal, exact]) {
    assert.partialDeepStrictEqual(await reader(query, args), {rows: [], total: 0, coverage: {sessions: 0, actions: 0, episodes: 0}});
  }
  await grant(admin, 'grant', 'reader', []);
  await reader(query, personal, /权限/u);
  await reader(query, exact, /权限/u);
});

test('MCP 不能补注操作原因，回查可见的事后标注不会改变开播前参考', async t => {
  const start = await fixture(t);
  const {db, mcp, admin} = await start();
  recordBids(db);
  const call = await mcp('admin');
  const query = 'list_operator_lessons', current = {referenceRoomId: roomId};
  const exact = {view: 'episodes', roomId: roomNumber(4)};
  const [{id}] = (await call(query, exact)).rows;
  const opening = await call(query, current);
  const notes = {action: 'operatorReason', roomId: exact.roomId, episodeId: id, code: 'closing', updatedAt: 0};
  await call(query, notes, /核对参数/u);
  assert.equal((await call(query, exact)).rows[0].reason, undefined);
  const {reason} = await admin(notes);
  assert.equal(reason.code, 'closing');
  assert.deepEqual((await call(query, exact)).rows[0].reason, reason);
  const cases = await call(query, {...current, view: 'episodes'});
  const original = cases.rows.find(row => row.id === id);
  assert.ok(original);
  assert.equal(original.reason, undefined);
  assert.deepEqual((await call(query, current)).rows, opening.rows);
  const cleared = await admin({...notes, code: 'unknown', updatedAt: reason.updatedAt});
  assert.equal(cleared.reason.code, 'unknown');
  assert.deepEqual((await call(query, exact)).rows[0].reason, cleared.reason);
});

test('MCP 查询加预算的同主播和团队经验，跨主播反例仅在完整授权范围内可见', async t => {
  const start = await fixture(t);
  const {db, mcp, admin} = await start();
  const from = beijingMidnight(beijingDay(Date.now())) - 3 * 86_400_000;
  const {record} = centerRecords(db, from);
  const logs = createActivityStore(db);
  for (const [day, ids] of [pair, accounts.slice(2)].entries()) {
    const room = recordOpening(record, sessionView(from, ids), day, day ? 5 : 7);
    const item = {at: room.startedAt + 16 * 60_000, operator: '测试投手', objectType: '单元', objectId: targetId,
      objectName: '测试单元', title: '修改', changes: ['修改 预算: 300.00 -> 600.00']};
    logs.remember({...room, endedAt: null, status: 'LIVING'}, ids[0],
      {marketing: [{id: targetId, awemeId: room.awemeId}]}, room.startedAt + 60_000);
    const last = room.observedAt;
    for (const [index, id] of ids.entries()) {
      logs.save(room, id, index ? [] : [item], {through: room.endedAt - 1, reconciled: last, last, status: 'ok', complete: true});
    }
  }
  const manager = await mcp('admin'), reader = await mcp('reader');
  const query = 'list_operator_lessons', current = {referenceRoomId: roomId, kind: 'budgetUp'};
  const all = await manager(query, {});
  assert.partialDeepStrictEqual(all, {total: 3, coverage: {episodes: 2, actions: 2}});
  const team = await manager(query, {...current, scope: 'team'});
  assert.equal(team.total, 1);
  assert.partialDeepStrictEqual(team.rows[0], {kind: 'budgetUp', scope: 'team', anchors: 2, support: 1, against: 1});
  const [against] = team.rows[0].evidence.filter(row => row.outcome === 'against');
  assert.equal(against.roomId, roomNumber(1));
  const cases = {...current, view: 'episodes'};
  const {rows} = await manager(query, cases);
  assert.equal(rows.length, 2);
  const episode = rows.find(row => row.id === against.episodeId);
  assert.partialDeepStrictEqual(episode.changes[0], {action: 'budget', previous: 30000, next: 60000});
  await grant(admin, 'grant', 'reader', pair);
  assert.deepEqual((await reader(query, {...current, scope: 'team'})).rows, []);
  const personal = await reader(query, current);
  assert.partialDeepStrictEqual(personal, {total: 1, coverage: {episodes: 1}, rows: [{scope: 'personal', support: 1, against: 0}]});
  assert.ok(!JSON.stringify(personal).includes(against.roomId));
  assert.deepEqual((await reader(query, cases)).rows.map(item => item.roomId), [roomNumber(0)]);
  assert.deepEqual((await reader(query, {view: 'episodes', roomId: against.roomId})).rows, []);
});

test('MCP 保留三分钟短窗和缺数案例，仅作观察，不增加支持或反例', async t => {
  const start = await fixture(t);
  const {db, mcp} = await start();
  const from = beijingMidnight(beijingDay(Date.now())) - 3 * 86_400_000;
  const {record, read} = centerRecords(db, from);
  const view = sessionView(from, pair);
  for (const day of [0, 1]) {
    if (day === 0) {
      record(view(day, 12, 2400, 2));
      record(view(day, 15, 3000, 3));
      record(view(day, 17, 3400, 4));
      record(view(day, 20, 3900, 5));
    }
    const closed = view(day, 55, 8500, 10);
    record(closed);
    const [room] = closed.rooms;
    assert.equal(read(room, room.startedAt + 16 * 60_000).complete, true);
  }
  const call = await mcp('admin');
  const query = 'list_operator_lessons', current = {referenceRoomId: roomId, kind: 'bidDown'};
  const result = await call(query, {...current, tier: 'observation'});
  assert.partialDeepStrictEqual(result, {total: 2, coverage: {episodes: 2, comparable: 0, observed: 1, incomplete: 1}});
  for (const lesson of result.rows) {
    assert.partialDeepStrictEqual(lesson, {episodes: 1, actions: 1, support: 0, against: 0, observed: 1});
    assert.deepEqual(lesson.evidence.map(item => item.outcome), ['observed']);
  }
  const episodes = {...current, view: 'episodes'};
  const short = await call(query, {...episodes, quality: 'observed'});
  assert.partialDeepStrictEqual(short, {total: 1, rows: [{roomId: roomNumber(0), primary: 3, quality: 'observed'}]});
  const missing = await call(query, {...episodes, quality: 'incomplete'});
  assert.partialDeepStrictEqual(missing, {total: 1, rows: [{roomId: roomNumber(1), primary: null, quality: 'incomplete'}]});
  assert.deepEqual((await call(query, {...episodes, quality: 'comparable'})).rows, []);
});

test('MCP 逐场查询只读，开播参考排除未结算、未成熟和本场开播后才补齐的回执', async t => {
  const start = await fixture(t);
  const {db, mcp} = await start();
  const call = await mcp('admin');
  const {rooms: [live]} = await call('get_room_summary', {room: roomId});
  const from = live.startedAt - 4 * 86_400_000;
  const view = sessionView(from, pair);
  const {record} = centerRecords(db, from);
  const pending = view(0, 55, null, null);
  const roster = createRoster({db, now: () => pending.asOf, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  roster.capture([], [{room: pending.rooms[0], entries: pending.accounts.map(account => ({account}))}], pending.asOf);
  record(view(1, 45, 8500, 10));
  record(view(2, 2 * 1440 + 1, 8500, 10));

  db.exec('PRAGMA query_only=ON');
  try {
    const query = 'list_session_reviews';
    const {rows} = await call(query, {awemeId: live.awemeId});
    assert.deepEqual(rows.map(row => row.roomId), [roomNumber(2), roomNumber(1), roomNumber(0)]);
    assert.partialDeepStrictEqual(rows[0], {mature: true, costFen: 850, validation: {status: 'candidate'}});
    assert.partialDeepStrictEqual(rows[1], {mature: false, orderCount: 10, costFen: null, validation: {status: 'observation'}});
    assert.partialDeepStrictEqual(rows[2], {mature: false, sessionSpendFen: null, orderCount: null, costFen: null,
      validation: {status: 'observation'}});
    assert.deepEqual((await call(query, {referenceRoomId: live.roomId})).rows, []);
    const patterns = await call('list_experience_patterns', {referenceRoomId: live.roomId});
    assert.partialDeepStrictEqual(patterns, {rows: [], total: 0, coverage: {sessions: 0, mature: 0}});
    for (const view of ['lessons', 'episodes', 'sequences', 'strategies']) {
      const history = await call('list_operator_lessons', {view, referenceRoomId: live.roomId});
      assert.partialDeepStrictEqual(history, {rows: [], total: 0, coverage: {sessions: 0, mature: 0, episodes: 0}});
    }
  } finally {
    db.exec('PRAGMA query_only=OFF');
  }
});

test('中心整库备份恢复后，管理员可核实原判断和回执，成员不会自动恢复贡献权', async t => {
  const start = await fixture(t);
  const first = await start();
  await grant(first.admin, 'agentGrant', 'writer', pair);
  const writer = await first.mcp('writer');
  const event = {...await writer('new_event_id', {}), roomId, accountIds: pair, action: 'observe',
    reason: '留存同期观察，恢复后核对原始回执。', model: 'demo-v2'};
  const receipt = await writer('submit_decision', event);
  assert.equal(receipt.accepted, true);
  const rows = (await first.admin(overview)).rows;
  assert.equal(rows.length, 1);
  assert.partialDeepStrictEqual(rows[0], {...event, receivedAt: receipt.receivedAt});
  const restored = await first.restoreSnapshot();
  assert.deepEqual((await restored.admin(overview)).rows, rows);
  const {operators} = await restored.admin({action: 'agentPermissions'});
  assert.ok(!operators.some(row => row.deviceId === 'writer' && row.accountIds.length));
  const retry = await restored.mcp('writer');
  await retry('submit_decision', {...event, id: randomUUID()}, /权限|暂停|停用|授权/u);
  assert.deepEqual((await restored.admin(overview)).rows, rows);
});
