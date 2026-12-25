import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createAnalysisHistory, startClient} from '../src/orgbravo/client.mjs';
import {centerArchive, centerState} from '../src/orgbravo/client-center.mjs';
import {createKnowledgeSync, knowledgeRole} from '../src/orgbravo/knowledge-sync.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {historyBinding, operatorStudy, roomNumber, targetId} from './orgbravo-learning-operator-history-fixture.mjs';

const accounts = demoAccounts.map(row => row.accountId);
const pair = accounts.slice(0, 2);
const central = {action: 'central'};
const permissions = {action: 'permissions'};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => hash(JSON.stringify(value));

function archiveRooms(db, rooms, at) {
  const now = () => at;
  const {orderBinding} = createRoster({db, now, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  const archive = createSessionArchive({db, now, orderBinding});
  archive.record({company: 'orgbravo', version: '2.0', asOf: at, rooms,
    accounts: demoAccounts.map(({host, accountId}) => ({accountId, awemes: [host]})),
    health: {directoryReady: true, directoryAt: at, ordersEnabled: true, directory: {accounts: 3, awemes: 3, rooms: 3}}});
}

function recordHistory(db, at) {
  const endedAt = at - 2 * 86_400_000;
  const rooms = [pair, accounts.slice(2)].map((accountIds, index) => {
    const {host} = demoAccounts.find(row => row.accountId === accountIds[0]);
    const spendFen = 1000 * accountIds.length;
    return {...host, roomId: String(990200 + index), accountIds, status: 'END', partial: false,
      startedAt: endedAt - 1_200_000, endedAt, observedAt: at, ordersAt: at, orderCount: 5, sessionSpendFen: spendFen,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      spendByAccount: accountIds.map(accountId => ({accountId, fen: 1000, at})),
      costBasis: {firstAt: endedAt, through: endedAt, spendFen, orderCount: 5, unmatchedSpendFen: 0}};
  });
  archiveRooms(db, rooms, at);
  return rooms;
}

async function post(url, headers, body, status) {
  const response = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json', ...headers},
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000)});
  const result = await response.json();
  assert.equal(response.status, status, url + ' ' + (body.request?.action ?? body.action) + ' ' + (result.error ?? ''));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  if (status !== 200) {
    assert.deepEqual(Object.keys(result), ['error']);
    assert.equal(typeof result.error, 'string');
    return;
  }
  assert.equal(result.ok, true);
  return result;
}

async function fixture(t, now) {
  const directory = await mkdtemp(join(tmpdir(), 'td-knowledge-gateway-'));
  const services = [];
  t.after(async () => {
    try { for (const service of services.reverse()) await service.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  const source = await startDemoSources({now, standalone: true, openedAt: now() - 30 * 60_000});
  services.push(source);
  const tokens = {admin: randomUUID(), reader: randomUUID(), desk: randomUUID()};
  const devices = Object.entries(tokens).map(([id, token]) => ({id, tokenHash: hash(token),
    accountIds: id === 'admin' ? accounts : pair, controlAccountIds: id === 'desk' ? [pair[0]] : [],
    expiresAt: now() + 86_400_000}));
  const center = await startCenter({directory: join(directory, 'center'), host: '127.0.0.1', port: 0, devices, now,
    ocean: source.ocean, orders: source.orders, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels,
    collectionAccountIds: accounts, adminDeviceIds: ['admin'], requireManagedPolicy: true,
    intervalMs: 3_600_000, maintenanceEnabled: true});
  services.push(center);
  await center.center.tick();
  const rooms = recordHistory(center.db, now());
  await center.center.tick();
  async function connect(id) {
    const token = tokens[id];
    const client = await startClient({directory: join(directory, id), port: 0, centerUrl: center.url, token, now});
    services.push(client);
    const headers = {origin: client.url, 'x-orgbravo': '2.0'};
    const direct = async (request, status) => {
      const result = await post(center.url + '/api/control', {authorization: 'Bearer ' + token},
        {action: 'workspace', domain: 'knowledge', request}, status);
      return result?.data;
    };
    const connection = {url: new URL(center.url), token};
    return {direct, state: () => centerState(connection, AbortSignal.timeout(10_000), 'summary'),
      archive: day => centerArchive(connection, day, AbortSignal.timeout(10_000), now),
      learning: (request, status) => post(client.url + '/api/learning', headers, request, status),
      workspace: (request, status) => post(client.url + '/api/workspace', headers, {domain: 'knowledge', request}, status)};
  }
  return {rooms, center, devices, directory, tokens, admin: await connect('admin'), reader: await connect('reader'),
    desk: await connect('desk')};
}

function grant({version, operators}, deviceId, accountIds) {
  const {confirmation} = operators.find(row => row.deviceId === deviceId);
  return {action: 'grant', version, deviceId, accountIds, confirmation};
}

test('只读分析中收回最后一个调控户，恢复前后均禁止旧分析复核和落库', async t => {
  const {admin, desk, center, devices} = await fixture(t, Date.now);
  await admin.direct(grant(await admin.direct(permissions, 200), 'desk', pair), 200);
  const state = await desk.state();
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const service = createLearning({db, scope: hash(randomUUID()), now: Date.now, demo: false});
  const signal = AbortSignal.timeout(10_000);
  const overview = await service.request({action: 'overview'}, {view: state, signal});
  const room = state.rooms.find(row => row.awemeId === demoAccounts[0].host.awemeId);
  const {roomId, roomToken, updatedAt} = overview.settings.find(row => row.roomId === room.roomId);
  await service.request({action: 'settings', roomId, roomToken, updatedAt, history: true}, {view: state, signal});
  const history = createAnalysisHistory();
  assert.equal(history.authorize(knowledgeRole(state)), true);
  const values = {room, accountId: null, edition: 'room', paired: true, input: '{}'};
  const ticket = history.begin(service, values);
  assert.ok(ticket);
  center.replaceDevices(devices.map(row => ({...row, controlAccountIds: []})));
  const revoked = await desk.state();
  const compare = {action: 'observe', index: null, edition: 'room', signal};
  const pending = ticket.compare(compare);
  assert.equal(history.authorize(knowledgeRole(revoked)), false);
  await assert.rejects(pending, {status: 409});
  assert.equal(history.begin(service, values), undefined);
  assert.equal(knowledgeRole(revoked).read, true);
  await desk.learning({action: 'overview'}, 403);
  await assert.rejects(ticket.compare(compare), {status: 409});
  ticket.record({phase: 'failed', action: 'observe'});
  center.replaceDevices(devices);
  const restored = await desk.state();
  assert.equal(knowledgeRole(restored).revision, knowledgeRole(state).revision);
  assert.equal(history.authorize(knowledgeRole(restored)), true);
  service.observe(restored);
  await assert.rejects(ticket.compare(compare), {status: 409});
  assert.throws(() => ticket.explanation(), {status: 409});
  assert.throws(() => ticket.checkComparison(), {status: 409});
  ticket.record({phase: 'observed', action: 'observe'});
  const records = db.prepare("SELECT kind FROM learning_log WHERE kind IN ('decision','input') ORDER BY seq");
  assert.deepEqual(records.all(), []);
  const fresh = history.begin(service, {...values, room: restored.rooms.find(row => row.roomId === roomId)});
  history.authorize(knowledgeRole(await desk.state()));
  await fresh.compare(compare);
  fresh.record({phase: 'observed', action: 'observe'});
  assert.deepEqual(records.all().map(row => row.kind), ['input', 'decision']);
  center.replaceDevices(devices.filter(row => row.id !== 'desk'));
  await assert.rejects(desk.state(), error => {
    assert.equal(error.status, 401);
    assert.equal(history.authorize(null, error), false);
    return true;
  });
  await assert.rejects(fresh.compare(compare), {status: 401});
});

function assertPairOnly(result, [shared, hidden]) {
  assert.equal(result.admin, false);
  assert.deepEqual(result.rooms.map(row => row.roomId), [shared.roomId]);
  assert.deepEqual(result.patterns.map(row => row.awemeId), [shared.awemeId]);
  for (const row of [...result.rooms, ...result.patterns, ...result.cards]) assert.deepEqual(row.accountIds, pair);
  const encoded = JSON.stringify(result);
  for (const value of [hidden.roomId, hidden.awemeId, accounts[2], 'learningKey', 'proof', 'principal', 'confirmation']) {
    assert.equal(encoded.includes(JSON.stringify(value)), false, value);
  }
}

test('中心和桌面逐次核验知识库只读范围，完整户组才可见，撤回后两处同步拒读', async t => {
  const {admin, reader, rooms} = await fixture(t, Date.now);
  const before = await reader.state();
  const role = before.health.knowledge;
  assert.deepEqual([role.admin, role.read, role.local], [false, false, false]);
  assert.deepEqual(before.controlAccountIds, []);
  await reader.direct(central, 403);
  await reader.learning(central, 403);
  await reader.learning({action: 'overview'}, 403);
  const whole = await admin.learning(central, 200);
  assert.equal(whole.admin, true);
  for (const room of rooms) assert.ok(whole.rooms.some(row => row.roomId === room.roomId));
  const initial = await admin.direct(permissions, 200);
  assert.deepEqual(initial.operators.find(row => row.deviceId === 'reader').viewIds, pair);
  const outside = grant(initial, 'reader', accounts);
  await admin.direct(outside, 403);
  await admin.learning(outside, 403);
  const allow = grant(initial, 'reader', pair);
  await reader.direct(allow, 403);
  await reader.learning(allow, 403);
  const saved = await admin.learning(allow, 200);
  assert.equal(saved.version, initial.version + 1);
  await admin.direct(allow, 409);
  const after = await reader.state();
  assert.deepEqual(after.controlAccountIds, []);
  const allowed = after.health.knowledge;
  assert.deepEqual([allowed.admin, allowed.read, allowed.local], [false, true, false]);
  assert.notEqual(allowed.revision, role.revision);
  assertPairOnly(await reader.direct(central, 200), rooms);
  const desktop = await reader.learning(central, 200);
  assertPairOnly(desktop, rooms);
  assert.equal(desktop.backup, null);
  await reader.direct({...central, accountIds: accounts}, 400);
  await reader.learning({...central, accountIds: accounts}, 400);
  await reader.learning({action: 'overview'}, 403);
  await reader.direct(permissions, 403);
  await reader.learning(permissions, 403);
  const reduced = await admin.direct(grant(saved, 'reader', [pair[0]]), 200);
  for (const read of [reader.direct, reader.learning]) {
    const result = await read(central, 200);
    assert.deepEqual([result.rooms, result.patterns, result.cards], [[], [], []]);
  }
  await admin.learning(grant(reduced, 'reader', []), 200);
  await reader.direct(central, 403);
  await reader.learning(central, 403);
  const revoked = (await reader.state()).health.knowledge;
  assert.equal(revoked.read, false);
  assert.notEqual(revoked.revision, allowed.revision);
});

async function verifyPublication(t, time, closedToday) {
  const offset = Date.parse('2026-12-20T' + time + ':00+08:00') - Date.now();
  const now = () => Date.now() + offset;
  const {admin, reader, desk, rooms} = await fixture(t, now);
  const state = await admin.state();
  assert.equal(knowledgeRole(state).admin, true);
  assert.deepEqual(state.health.knowledgeAccountIds, accounts);
  const archive = await admin.archive(beijingDay(rooms[0].endedAt));
  const cards = rooms.map(room => {
    const source = archive.rows.find(row => row.roomId === room.roomId);
    assert.ok(source, '缺少来源场次 ' + room.roomId);
    assert.partialDeepStrictEqual(source, {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'});
    assert.equal(source.awemeId, room.awemeId);
    assert.deepEqual(source.accountIds, room.accountIds);
    const {learningKey} = source;
    assert.match(learningKey, /^[a-f0-9]{64}$/u);
    const current = state.rooms.find(row => row.awemeId === room.awemeId);
    if (room === rooms[1] && !closedToday) assert.equal(current, undefined);
    else assert.equal(current?.learningKey, learningKey);
    const proof = digest([learningKey, room.roomId, room.accountIds, room.startedAt, room.endedAt,
      room.sessionSpendFen, room.orderCount]);
    return {sourceRoomId: room.roomId, proof, updatedAt: now(), stance: 'within', score: 80, status: 'active',
      support: 4, against: 0, condition: {action: 'observe', stage: 'opening', band: 'within', product: '演示',
        promotion: false, targetCostFen: 500, targetOrders: 5, edition: 'room'}};
  });
  Object.assign(cards[0].condition, {action: 'budget', edition: 'standard', previousFen: 50000, nextFen: 60000});
  Object.assign(cards[1].condition, {action: 'bid', edition: 'task', previousFen: 635, nextFen: 575});
  const publish = {action: 'publish', part: 1, version: 1, digest: digest(cards), cards, last: true};
  const bytes = Buffer.from('演示库独立的备份分片');
  const put = {action: 'mirrorPut', version: 1, previous: '', hash: hash(bytes), rows: 1, size: bytes.length,
    offset: 0, data: bytes.toString('base64')};
  const status = {action: 'mirrorStatus'}, read = {action: 'mirrorRead', version: 1, offset: 0};
  assert.equal((await admin.direct(put, 200)).offset, bytes.length);
  assert.equal((await admin.direct(status, 200)).hash, put.hash);
  assert.equal((await admin.direct(read, 200)).pieces[0].data, put.data);
  for (const change of [{nextFen: 0}, {previousFen: 60000}, {rateDelta: 1}, {edition: 'room'}]) {
    const invalid = [{...cards[0], condition: {...cards[0].condition, ...change}}];
    await admin.direct({...publish, cards: invalid, digest: digest(invalid)}, 400);
  }
  assert.equal((await admin.direct(publish, 200)).complete, true);
  assert.deepEqual((await admin.direct(central, 200)).cards.map(row => row.sourceRoomId).sort(), rooms.map(row => row.roomId));
  const operator = await desk.state();
  assert.deepEqual(operator.controlAccountIds, [pair[0]]);
  assert.equal(operator.health.knowledge.local, true);
  await desk.direct(central, 403);
  await desk.learning(central, 403);
  let list = await admin.direct(permissions, 200);
  for (const [id, member] of [['reader', reader], ['desk', desk]]) {
    list = await admin.direct(grant(list, id, pair), 200);
    const visible = await member.learning(central, 200);
    assertPairOnly(visible, rooms);
    assert.deepEqual(visible.cards.map(row => row.sourceRoomId), [rooms[0].roomId]);
    assert.deepEqual(visible.cards[0].condition, cards[0].condition);
    const revoke = grant(list, id, []);
    for (const request of [status, read, put, publish, permissions, revoke]) {
      await member.direct(request, 403);
      await member.workspace(request, 400);
    }
    await member.learning(permissions, 403);
    await member.learning(revoke, 403);
    for (const request of [status, read, put, publish]) await member.learning(request, id === 'reader' ? 403 : 400);
    list = await admin.direct(grant(list, id, [pair[0]]), 200);
    const partial = await member.direct(central, 200);
    assert.deepEqual([partial.rooms, partial.patterns, partial.cards], [[], [], []]);
  }
  assert.equal((await admin.direct(status, 200)).hash, put.hash);
  assert.equal((await admin.direct(central, 200)).cards.length, 2);
}

test('管理员可备份和发布，查看成员及有调控权限的投手均无法借知识库授权读取镜像、写入或转授',
  t => verifyPublication(t, '12:00', true));

test('北京时间 00:40 昨日已下播主播不在当日列表，管理员仍可按归档发布，两类成员仍受完整户组授权约束',
  t => verifyPublication(t, '00:40', false));

test('同一场次和条件的投手经验与普通经验分别展示，旧摘要保持普通类别，缩权同步隐藏', async t => {
  const {admin, reader, rooms} = await fixture(t, Date.now);
  const [room] = rooms;
  const {learningKey} = (await admin.state()).rooms.find(row => row.awemeId === room.awemeId);
  const proof = digest([learningKey, room.roomId, room.accountIds, room.startedAt, room.endedAt,
    room.sessionSpendFen, room.orderCount]);
  const base = {stage: 'opening', band: 'within', product: '演示', promotion: false, targetCostFen: 500, targetOrders: 5};
  const condition = {...base, action: 'bid', edition: 'marketing', previousFen: 38000, nextFen: 36000};
  const ordinary = {sourceRoomId: room.roomId, proof, updatedAt: Date.now(), stance: 'within', score: 80, status: 'active',
    support: 4, against: 0, condition};
  const operator = {...ordinary, operator: true, score: 72};
  const publish = (cards, version) => ({action: 'publish', part: 1, version, digest: digest(cards), cards, last: true});
  await admin.direct(publish([ordinary], 1), 200);
  const [previous] = (await admin.direct(central, 200)).cards;
  assert.equal(Object.hasOwn(previous, 'operator'), false);
  for (const flag of [false, 1, 'true', null, {}]) await admin.direct(publish([{...operator, operator: flag}], 2), 400);
  for (const change of [{action: 'observe', edition: 'room'}, {action: 'hold', edition: 'standard'},
    {action: 'create', edition: 'marketing'}, {action: 'enable', edition: 'mixed'}, {action: 'pause', edition: 'project'},
    {action: 'pause', edition: 'room'}, {action: 'adjust', edition: 'standard', rateDelta: 1},
    {action: 'adjust', edition: 'task', rateDelta: 6}, {...condition, band: 'unknown'},
    {...condition, previousFen: Number.MAX_SAFE_INTEGER}, {...condition, accountId: pair[0]}]) {
    await admin.direct(publish([{...operator, condition: {...base, ...change}}], 2), 400);
  }
  for (const extra of [{targetId}, {operatorId: '记录编号'}, {operatorSource: 'platform'}, {text: '原文'}]) {
    await admin.direct(publish([{...operator, ...extra}], 2), 400);
  }
  const additional = [{action: 'enable', edition: 'standard'}, {action: 'pause', edition: 'marketing'},
    {action: 'adjust', edition: 'task', rateDelta: -5},
    {action: 'budget', edition: 'task', previousFen: 19000, nextFen: 21000}];
  const reversed = Object.fromEntries(Object.entries(condition).reverse());
  const update = publish([ordinary, operator, {...operator, condition: reversed},
    ...additional.map(fields => ({...operator, condition: {...base, ...fields}}))], 2);
  await admin.direct(update, 200);
  const saved = await admin.direct(grant(await admin.direct(permissions, 200), 'reader', pair), 200);
  await reader.direct(update, 403);
  const visible = await reader.learning(central, 200);
  assertPairOnly(visible, rooms);
  assert.deepEqual(visible.cards[0], previous);
  assert.deepEqual(visible.cards.slice(1).map(row => [row.operator, row.condition.action, row.score]),
    ['bid', 'enable', 'pause', 'adjust', 'budget'].map(action => [true, action, 72]));
  assert.ok(visible.cards.slice(1).every(row => row.text.startsWith('投手操作后')));
  await admin.direct(grant(saved, 'reader', [pair[0]]), 200);
  assert.deepEqual((await reader.learning(central, 200)).cards, []);
});

test('管理员本机四场验证后的投手经验随加密备份发布，授权成员只能读取脱敏摘要', async t => {
  const {center, directory, tokens, admin, reader} = await fixture(t, Date.now);
  const dir = join(directory, 'study');
  const {learningKey, scope, connection} = await historyBinding(dir, center.url, tokens.admin);
  const start = Math.floor(Date.now() / 1000) * 1000 - 7 * 86_400_000;
  const {awemeId, anchorId, name} = demoAccounts[0].host;
  const study = operatorStudy({start, accountIds: pair, awemeId, anchorId, anchorName: name, learningKey});
  const notebook = study.openNotebook({dir, scope});
  t.after(() => notebook.closeDb());
  for (let n = 1; n <= 4; n++) {
    notebook.open(n);
    const {apply, data} = notebook.close(n, 3, false);
    assert.ok(apply(data({})));
    const {sessionSpendFen, orderCount} = notebook.state.rooms[0];
    const receipt = study.view(n, 24 * 60 + 55, sessionSpendFen, orderCount);
    archiveRooms(center.db, [{...receipt.rooms[0], name}], receipt.asOf);
  }
  await center.center.tick();
  const entries = notebook.service.sharedCards();
  assert.equal(entries.length, 2);
  assert.equal(entries.filter(({card}) => card.operator).length, 1);
  const db = new DatabaseSync(join(dir, 'learning.sqlite'));
  t.after(() => db.close());
  const lifetime = AbortSignal.timeout(15_000);
  const sync = createKnowledgeSync({connection, scope, lifetime});
  const view = await admin.state();
  sync.authorize(knowledgeRole(view));
  sync.schedule({db, service: notebook.service});
  await sync.idle();
  const report = await sync.request(central, view, lifetime);
  assert.equal(report.backup.state, 'ready');
  assert.ok(report.backup.records > 0);
  await reader.learning(central, 403);
  await admin.direct(grant(await admin.direct(permissions, 200), 'reader', pair), 200);
  const {cards} = await reader.learning(central, 200);
  assert.deepEqual(cards, report.cards);
  const ordered = cards.toSorted((a, b) => a.condition.action.localeCompare(b.condition.action));
  assert.deepEqual(ordered.map(row => [row.operator, row.sourceRoomId, row.condition.action, row.support]),
    [[true, roomNumber(1), 'bid', 3], [undefined, roomNumber(1), 'observe', 3]]);
  const stored = center.db.prepare('SELECT cards FROM td_knowledge_cards WHERE part=0').get().cards;
  for (const raw of [stored, JSON.stringify(cards)]) {
    assert.doesNotMatch(raw, /operatorId|operatorSource|accountId"|anchorId|targetId|requestId|adjustment-|learningKey|binding/u);
    const secrets = entries.flatMap(({card}) => [card.id, card.text]);
    for (const value of [targetId, learningKey, ...secrets]) assert.ok(!raw.includes(value));
  }
  assert.doesNotMatch(JSON.stringify(cards), /proof|principal/u);
});
