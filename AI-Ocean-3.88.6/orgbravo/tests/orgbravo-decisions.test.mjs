import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHmac, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {chmod, link, mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {centerConnection} from '../src/orgbravo/client-config.mjs';
import {createDecisionLog} from '../src/orgbravo/decisions.mjs';

const origin = Date.UTC(2026, 11, 10, 15, 59, 59);
const week = 7 * 86_400_000;
const id = suffix => '900000000000000000000000000000' + suffix;
const roomId = id(11), anchorId = id(12), accountId = id(13), shared = id(14), awemeId = '合成抖音号-15';
const unit = id(16), task = id(17), requestId = id(18);
const metrics = {orderCount: 2, sessionSpendFen: 17850};
const goal = {...metrics, targetOrders: 12, targetCostFen: 9200};
const hold = {accountId, action: 'hold', edition: null, id: null, previous: null, next: null, ...goal, phase: 'hold', requestId: null};
const pause = {...hold, action: 'pause', edition: 'marketing', id: unit, previous: true, next: false, phase: 'decided'};
const enable = {...pause, accountId: shared, action: 'enable', edition: 'standard', id: id(19), previous: false, next: true};
const adjust = {...pause, action: 'adjust', edition: 'task', id: task, previous: 45, next: 50};
const budget = {...pause, action: 'budget', previous: 12000, next: 15000};
const bid = {...adjust, action: 'bid', previous: 2150, next: 2100};
const empty = {ok: true, roomId, records: []};
const deviceScope = (token, url) => createHmac('sha256', token).update(JSON.stringify(['orgbravo', '2.0', 'decisions', url])).digest('hex');

function summary(at) {
  const accountIds = [shared, accountId];
  const room = {roomId, anchorId, awemeId, name: '合成主播名称', accountIds, startedAt: origin - 60_000,
    status: 'LIVING', endedAt: null, partial: false, observedAt: at, ordersAt: at, ...metrics};
  const accounts = accountIds.map(accountId => ({accountId, awemes: [{awemeId}], detail: null, detailOmitted: true}));
  return {company: 'orgbravo', version: '2.0', asOf: at, health: {directoryReady: true, directoryAt: at}, watch: [],
    controlAccountIds: [...accountIds], accounts, rooms: [room]};
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-decisions-'));
  const path = join(directory, 'decisions.sqlite');
  const scope = deviceScope(randomUUID(), 'http://127.0.0.1/');
  const connections = new Set();
  const clock = {at: origin};
  const now = () => clock.at;
  function open(scope) {
    const db = openPrivateDb(directory, 'decisions.sqlite');
    connections.add(db);
    const log = createDecisionLog({db, scope, now});
    return {...log, db, close() { db.close(); connections.delete(db); }};
  }
  t.after(async () => {
    for (const db of connections) db.close();
    await rm(directory, {recursive: true, force: true});
  });
  return {open, clock, directory, path, now, scope};
}

test('维持整场投放只记录一次，回看要求全部关联户权限，实际调控必须归到具体广告户', async t => {
  const {open, scope} = await fixture(t);
  const log = open(scope);
  const view = summary(origin);
  const [room] = view.rooms;
  const decision = {...hold, accountId: null};
  log.record({room, ...decision});
  assert.deepEqual(log.read(view, roomId).records, [{...decision, at: origin}]);
  assert.deepEqual(log.read({...view, controlAccountIds: [shared]}, roomId), empty);
  assert.throws(() => log.record({room, ...pause, accountId: null}), {status: 409});
});

test('本机私有库跨重启保留原请求、布尔开关、整数比例和待核实结果，同毫秒按写入逆序读取', async t => {
  const {open, scope, path, clock} = await fixture(t);
  const log = open(scope);
  const view = summary(origin);
  const room = view.rooms[0];
  const extra = randomUUID();
  Object.assign(room, {instructions: '合成判断提示词', text: '合成模型回复', token: extra});
  const rows = [hold, pause, {...pause, phase: 'verified', requestId}, enable,
    {...enable, phase: 'unconfirmed'}, adjust, {...adjust, phase: 'unconfirmed', requestId: id(20)},
    budget, {...budget, phase: 'verified', requestId: id(21)}, bid, {...bid, phase: 'unconfirmed', requestId: id(22)}];
  const expected = [];
  for (const row of rows) {
    if (row === adjust) clock.at += 2000;
    log.record({room, ...row});
    expected.unshift({at: clock.at, ...row});
  }
  assert.deepEqual(log.read(view, roomId), {...empty, records: expected});
  assert.deepEqual(room.accountIds, [shared, accountId]);
  log.close();
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const bytes = await readFile(path);
  for (const value of [scope, extra, room.instructions, room.text, room.name, roomId, anchorId, awemeId]) {
    assert.ok(!bytes.includes(value));
  }
  const reopened = open(scope);
  assert.deepEqual(Object.keys(createDecisionLog({db: reopened.db, scope, now: () => clock.at})).sort(), ['read', 'record']);
  view.rooms[0] = {...room, name: '更名后', accountIds: [accountId, shared], status: 'END', endedAt: clock.at};
  view.asOf = clock.at;
  const history = reopened.read(view, roomId);
  assert.deepEqual(history, {...empty, records: expected});
  history.records[0].phase = 'verified';
  assert.deepEqual(reopened.read(view, roomId), {...empty, records: expected});
});

test('独立进程保存拟执行记录后直接退出，重开时仅恢复证据并核对数据库权限和硬链接', async t => {
  const {open, scope, directory, path} = await fixture(t);
  const view = summary(origin);
  const event = {room: view.rooms[0], ...pause};
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import {readFileSync} from 'node:fs';
    import {openPrivateDb} from './src/runtime/private-db.mjs';
    import {createDecisionLog} from './src/orgbravo/decisions.mjs';
    const {directory, scope, at, event} = JSON.parse(readFileSync(0, 'utf8'));
    const db = openPrivateDb(directory, 'decisions.sqlite');
    createDecisionLog({db, scope, now: () => at}).record(event);
    process.exit(0);
  `], {cwd: new URL('../', import.meta.url), input: JSON.stringify({directory, scope, at: origin, event}), timeout: 5000});
  assert.ifError(child.error);
  assert.equal(child.status, 0);
  await chmod(path, 0o640);
  assert.throws(() => open(scope), /当前用户独占/u);
  await chmod(path, 0o600);
  const alias = join(directory, 'alias.sqlite');
  await link(path, alias);
  assert.throws(() => open(scope), /当前用户独占/u);
  await rm(alias);
  const restored = open(scope);
  assert.deepEqual(restored.read(view, roomId), {...empty, records: [{at: origin, ...pause}]});
  assert.equal(restored.db.prepare('SELECT count(*) AS total FROM decisions').get().total, 1);
});

test('通过回环 HTTP 获取中心概要，按设备、地址、完整场次身份和当前逐户控制权隔离', async t => {
  const {open, path} = await fixture(t);
  const token = randomUUID();
  let view = summary(origin);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers['x-orgbravo-detail']]);
    const authorized = req.headers.authorization === 'Bearer ' + token;
    res.writeHead(authorized ? 200 : 403, {'Content-Type': 'application/json'}).end(JSON.stringify(authorized ? view : {}));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const connection = centerConnection('http://127.0.0.1:' + server.address().port, token);
  const url = connection.url.href;
  const log = open(deviceScope(token, url));
  const get = () => centerState(connection, AbortSignal.timeout(3000), 'summary');
  const initial = await get();
  const room = initial.rooms[0];
  log.record({room, ...hold});
  log.record({room, ...enable});
  assert.deepEqual(open(deviceScope(randomUUID(), url)).read(initial, roomId), empty);
  assert.deepEqual(open(deviceScope(token, url + 'orgbravo/v2/')).read(initial, roomId), empty);
  assert.ok(!(await readFile(path)).includes(token));
  view.controlAccountIds = [accountId];
  assert.deepEqual(log.read(await get(), roomId), {...empty, records: [{at: origin, ...hold}]});
  view.controlAccountIds = [shared];
  assert.deepEqual(log.read(await get(), roomId), {...empty, records: [{at: origin, ...enable}]});
  for (const change of [
    {anchorId: id(21)}, {startedAt: room.startedAt + 1}, {awemeId: '另一个合成抖音号'}, {accountIds: [accountId]},
    {accountIds: [shared, accountId, id(22)]}, {roomId: id(23)},
  ]) {
    view = summary(origin);
    const changed = Object.assign(view.rooms[0], change);
    view.accounts = changed.accountIds.map(accountId => ({accountId, awemes: [{awemeId: changed.awemeId}]}));
    view.controlAccountIds = [...changed.accountIds];
    assert.deepEqual(log.read(await get(), changed.roomId), {...empty, roomId: changed.roomId});
  }
  view = summary(origin);
  view.controlAccountIds = [];
  const revoked = await get();
  assert.throws(() => log.read(revoked, roomId), {status: 403});
  view = summary(origin);
  assert.deepEqual(log.read(await get(), roomId), {...empty, records: [{at: origin, ...enable}, {at: origin, ...hold}]});
  assert.deepEqual(requests, Array(11).fill(['GET', '/api/state', 'summary']));
});

test('演示、过期目录、重复场次、缺户和抖音号归属异常时拒绝返回记录', async t => {
  const {open, scope} = await fixture(t);
  const log = open(scope);
  const view = summary(origin);
  const room = view.rooms[0];
  log.record({room, ...pause});
  for (const bad of [null, 11, '0', '0' + roomId, roomId + '9']) assert.throws(() => log.read(view, bad), {status: 400});
  for (const health of [{}, {directoryReady: false}, {...view.health, directoryAt: origin + 1},
    {...view.health, directoryAt: origin - 300_000}, {...view.health, directoryAt: null}]) {
    assert.throws(() => log.read({...view, health}, roomId), {status: 409});
  }
  for (const asOf of [origin + 1, origin - 300_000, null, '']) {
    assert.throws(() => log.read({...view, asOf}, roomId), {status: 409});
  }
  const [other, current] = view.accounts;
  const missing = [{company: 'other'}, {version: '1.0'}, {demo: true}, {demo: 0}, {rooms: []}, {rooms: [room, room]},
    {controlAccountIds: [id(28)]}, {controlAccountIds: []}, {controlAccountIds: [accountId, accountId]},
    {controlAccountIds: [accountId], accounts: [current]}, {accounts: [other, current, current]},
    {accounts: [current, {...other, company: 'other'}]}, {accounts: [current, {...other, awemes: []}]},
    {accounts: [current, {...other, awemes: [{awemeId}, {awemeId}]}]}];
  for (const change of [{anchorId: null}, {awemeId: ''}, {startedAt: null}, {startedAt: origin + 1}, {partial: true},
    {company: 'other'}, {accountIds: [accountId, accountId]}, {accountIds: []}]) missing.push({rooms: [{...room, ...change}]});
  for (const change of missing) assert.throws(() => log.read({...view, ...change}, roomId), {status: 403});
  assert.deepEqual(log.read(view, roomId), {...empty, records: [{at: origin, ...pause}]});
});

test('拒绝非法字段、原请求号、启停方向、比例和越界金额，拒绝保存其他场次的实单或消耗', async t => {
  const {open, scope, now} = await fixture(t);
  const log = open(scope);
  const view = summary(origin);
  const room = view.rooms[0];
  for (const invalidScope of [undefined, null, 123, '', randomUUID(), 'f'.repeat(63), 'g'.repeat(64)]) {
    assert.throws(() => createDecisionLog({db: log.db, now, scope: invalidScope}), {status: 503});
  }
  for (const key of Object.keys({...pause, room})) {
    const event = {...pause, room};
    delete event[key];
    assert.throws(() => log.record(event), {status: 409});
  }
  for (const change of [
    {text: '合成输出'}, {instructions: '合成输入'}, {at: origin}, {accountId: id(28)}, {accountId: 13},
    {id: 16}, {id: '01'}, {id: unit + '0'}, {edition: 'unknown'}, {action: 'create'}, {phase: 'cancelled'},
    {requestId}, {phase: 'verified'}, {phase: 'verified', requestId: 1}, {phase: 'unconfirmed', requestId: '0'},
    {phase: 'verified', requestId: requestId + '0'}, {previous: 1}, {next: 0}, {next: true}, {action: 'enable'},
    {phase: 'hold'}, {...hold, requestId}, {...hold, id: unit}, {...hold, edition: 'task'}, {...hold, previous: false},
    {...hold, next: false}, {...hold, phase: 'decided'}, {...adjust, edition: 'marketing'}, {...adjust, previous: 4},
    {...adjust, next: 51}, {...adjust, previous: true}, {...adjust, next: 45}, {...adjust, next: 45.5},
    {...budget, previous: 0}, {...budget, next: 12000}, {...budget, next: Number.MAX_SAFE_INTEGER + 1},
    {...bid, previous: false}, {...bid, next: 20.5}, {...bid, next: '20'},
    {targetCostFen: 0}, {targetOrders: -1}, {targetOrders: Number.MAX_SAFE_INTEGER},
    {orderCount: 3}, {sessionSpendFen: 0}, {orderCount: -1, room: {...room, orderCount: -1}},
    {sessionSpendFen: 1.1, room: {...room, sessionSpendFen: 1.1}},
  ]) assert.throws(() => log.record({room, ...pause, ...change}), {status: 409});
  for (const change of [{roomId: 11}, {anchorId: null}, {awemeId: ''}, {status: 'END'}, {partial: true}, {endedAt: origin},
    {startedAt: origin + 1}, {observedAt: origin + 1}, {ordersAt: room.startedAt - 1},
    {accountIds: [shared]}, {accountIds: [accountId, accountId]}]) {
    assert.throws(() => log.record({...hold, room: {...room, ...change}}), {status: 409});
  }
  assert.deepEqual(log.read(view, roomId), empty);
  const zero = {orderCount: 0, sessionSpendFen: 0};
  const row = {...adjust, ...zero, previous: 10, next: 5};
  log.record({...row, room: {...room, ...zero}});
  assert.deepEqual(log.read(view, roomId), {...empty, records: [{at: origin, ...row}]});
});

test('单场只留最新一百条，同毫秒并发连接按提交顺序裁剪，其他设备和场次独立保留', async t => {
  const {open, scope, clock} = await fixture(t);
  const first = open(scope), second = open(scope), peer = open(deviceScope(randomUUID(), 'http://127.0.0.1/'));
  const view = summary(origin);
  const room = view.rooms[0];
  const other = {...room, roomId: id(25)};
  view.rooms.push(other);
  first.record({room: other, ...hold});
  peer.record({room, ...pause});
  const expected = [];
  for (let i = 0; i < 108; i++) {
    const row = {...hold, accountId: i % 2 ? accountId : shared, targetOrders: 20 + i};
    (i % 2 ? first : second).record({room, ...row});
    expected.unshift({at: origin, ...row});
  }
  const count = () => first.db.prepare('SELECT count(*) AS total FROM decisions').get().total;
  assert.equal(count(), 102);
  assert.deepEqual(first.read(view, roomId), {...empty, records: expected.slice(0, 100)});
  assert.deepEqual(second.read(view, other.roomId).records, [{at: origin, ...hold}]);
  assert.deepEqual(peer.read(view, roomId).records, [{at: origin, ...pause}]);
  clock.at += week - 1;
  const recent = summary(clock.at);
  assert.deepEqual(first.read(recent, roomId).records, expected.slice(0, 100));
  second.record({room: recent.rooms[0], ...hold});
  clock.at++;
  assert.deepEqual(first.read(summary(clock.at), roomId).records, [{at: clock.at - 1, ...hold}]);
  assert.equal(count(), 1);
  assert.deepEqual(peer.read(summary(clock.at), roomId), empty);
  clock.at += week;
  peer.record({room: summary(clock.at).rooms[0], ...enable});
  assert.equal(count(), 1);
  assert.deepEqual(first.read(summary(clock.at), roomId), empty);
});

test('本机时间回退或越界时拒绝读写，重启保留原决策，时间恢复后按原顺序继续记录', async t => {
  const {open, scope, clock} = await fixture(t);
  const log = open(scope);
  const view = summary(origin);
  const room = view.rooms[0];
  const before = {room, ...pause};
  const after = {room, ...pause, phase: 'verified', requestId};
  log.record(before);
  for (const bad of [null, NaN, Infinity, -1, 0, origin + 0.5, '1234', Number.MAX_SAFE_INTEGER, origin - 1]) {
    clock.at = bad;
    assert.throws(() => log.record(after), /本机时间/u);
    assert.throws(() => log.read(view, roomId), /本机时间/u);
  }
  log.close();
  const reopened = open(scope);
  const prior = summary(clock.at);
  assert.throws(() => reopened.record({room: prior.rooms[0], ...hold}), /本机时间/u);
  assert.throws(() => reopened.read(prior, roomId), /本机时间/u);
  clock.at = origin;
  assert.deepEqual(reopened.read(view, roomId).records, [{at: origin, ...pause}]);
  reopened.record(after);
  assert.deepEqual(reopened.read(view, roomId).records, [
    {at: origin, ...pause, phase: 'verified', requestId}, {at: origin, ...pause},
  ]);
});

test('私有库只读、事务未提交和写锁冲突均同步报错，已提交证据不丢失', async t => {
  const {open, scope} = await fixture(t);
  const owner = open(scope), peer = open(scope);
  const view = summary(origin);
  const room = view.rooms[0];
  owner.record({room, ...hold});
  const write = () => owner.record({room, ...pause});
  const expected = {...empty, records: [{at: origin, ...hold}]};
  owner.db.exec('PRAGMA query_only=ON');
  assert.throws(write, {code: 'ERR_SQLITE_ERROR'});
  assert.deepEqual(owner.read(view, roomId), expected);
  owner.db.exec('PRAGMA query_only=OFF; PRAGMA busy_timeout=10; BEGIN IMMEDIATE');
  assert.throws(write, /独立提交/u);
  owner.db.exec('ROLLBACK');
  peer.db.exec('BEGIN IMMEDIATE');
  assert.throws(write, {code: 'ERR_SQLITE_ERROR'});
  peer.db.exec('ROLLBACK');
  assert.deepEqual(peer.read(view, roomId), expected);
  write();
  assert.deepEqual(peer.read(view, roomId).records, [{at: origin, ...pause}, ...expected.records]);
  owner.close();
  assert.throws(write);
  assert.deepEqual(peer.read(view, roomId).records, [{at: origin, ...pause}, ...expected.records]);
});

test('数据库损坏、重复字段、户号或记录时间越界时拒绝整批展示，错误信息不含原文', async t => {
  const {open, scope} = await fixture(t);
  const log = open(scope);
  const view = summary(origin);
  const room = view.rooms[0];
  log.record({room, ...pause});
  log.record({room, ...hold});
  const update = log.db.prepare('UPDATE decisions SET payload=?, at=? WHERE sequence=1');
  const valid = JSON.stringify(pause);
  const invalid = ['合成损坏内容', JSON.stringify({...pause, text: '合成意外字段'}), JSON.stringify({...pause, accountId: id(27)}),
    '{"phase":"verified",' + valid.slice(1)];
  for (const text of invalid) {
    assert.equal(update.run(text, origin).changes, 1);
    assert.throws(() => log.read(view, roomId), {status: 409, message: '本场托管决策记录或场次信息无效。'});
  }
  assert.equal(update.run(valid, room.startedAt - 1).changes, 1);
  assert.throws(() => log.read(view, roomId), {status: 409});
  assert.equal(update.run(valid, origin).changes, 1);
  assert.deepEqual(log.read(view, roomId).records, [{at: origin, ...hold}, {at: origin, ...pause}]);
});
