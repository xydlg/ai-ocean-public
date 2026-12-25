import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {dayMs} from '../src/orgbravo/center-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';

const minute = 60_000;
const startedAt = Date.parse('2026-12-01T09:00:00+08:00');
const {fixture, room, single, pair, points, endedAt, stamp} = operatorScenario(startedAt);
const action = 'operatorEvidence';
const request = {action, roomIds: [room.roomId]};
const digest = value => createHash('sha256').update(value).digest('hex');

test('中心重启且趋势过期后按整场授权补回已配对窗口，保留原消耗与实单截止时间，不外传日志原文', async t => {
  const {now, db, call, archiveKey} = await fixture(t, points);
  assert.equal(db.prepare('SELECT count(*) n FROM td_timeline WHERE at<=?').get(endedAt).n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM td_knowledge_pairs WHERE roomId=?').get(room.roomId).n, 4);
  assert.equal(db.prepare('SELECT count(*) n FROM td_knowledge_stages WHERE roomId=?').get(room.roomId).n, 0);
  db.exec('PRAGMA query_only=ON');
  const before = now();
  const desk = await call('desk', {...request, roomIds: ['123', room.roomId]}, 200);
  assert.ok(desk.asOf >= before && desk.asOf <= now());
  assert.equal(desk.rooms.length, 1);
  const [summary] = desk.rooms;
  const {windows, ...rest} = summary;
  assert.deepEqual(rest, {roomId: room.roomId, learningKey: await archiveKey('desk'), accountIds: pair, startedAt, endedAt,
    sessionSpendFen: 8500, orderCount: 10, complete: true, interference: [{at: stamp(1), until: stamp(1) + 1000}]});
  assert.equal(windows.length, 1);
  const [window] = windows;
  assert.deepEqual([window.status, window.accountId, window.edition, window.action, window.previous, window.next],
    ['ready', pair[0], 'marketing', 'bid', 38_000, 36_000]);
  assert.deepEqual([window.through, window.spendFen, window.orders], [stamp(15), 3000, 3]);
  assert.deepEqual(window.before, {from: stamp(5), through: stamp(15), durationMs: 10 * minute, spendFen: 2000,
    orders: 2, costFen: 1000});
  assert.deepEqual(window.after, {from: stamp(17), through: stamp(28), durationMs: 11 * minute, spendFen: 2700,
    orders: 3, costFen: 900});
  assert.doesNotMatch(JSON.stringify(desk), /测试投手|测试单元|修改 出价|binding|anchorId|principal|paired|orderBinding/u);
  const admin = await call('admin', request, 200);
  assert.equal(admin.rooms[0].learningKey, await archiveKey('admin'));
  assert.notEqual(admin.rooms[0].learningKey, summary.learningKey);
  assert.deepEqual(admin.rooms[0].windows, windows);
  assert.doesNotMatch(JSON.stringify(await call('admin', {action: 'central'}, 200)), /learningKey|windows|interference/u);
});

test('知识库查看权和部分调控权不能获得人工证据，校验批量边界、换证、缩权、归档撤回和过期目录', async t => {
  const {center, devices, tokens, db, call, advance} = await fixture(t, points);
  const {version, operators} = await call('admin', {action: 'permissions'}, 200);
  const {confirmation} = operators.find(row => row.deviceId === 'viewer');
  await call('admin', {action: 'grant', deviceId: 'viewer', version, confirmation, accountIds: pair}, 200);
  assert.ok((await call('viewer', {action: 'central'}, 200)).rooms.some(row => row.roomId === room.roomId));
  await call('viewer', request, 403);
  assert.deepEqual((await call('partial', request, 200)).rooms, []);
  for (const input of [{action}, {action, roomIds: []}, {action, roomIds: [room.roomId, room.roomId]},
    {action, roomIds: [0]}, {action, roomIds: [...'123456789']}, {...request, accountIds: pair}]) {
    await call('desk', input, 400);
  }
  assert.deepEqual((await call('desk', {action, roomIds: [...'12345678']}, 200)).rooms, []);
  const original = (await call('desk', request, 200)).rooms[0];
  const token = randomUUID();
  devices.find(row => row.id === 'desk').tokenHash = digest(token);
  center.replaceDevices(devices);
  await call('desk', request, 401);
  tokens.desk = token;
  assert.notEqual((await call('desk', request, 200)).rooms[0].learningKey, original.learningKey);
  center.replaceDevices(devices.map(row => row.id === 'desk' ? {...row, controlAccountIds: []} : row));
  await call('desk', request, 403);
  db.prepare("UPDATE td_settlement SET status='pending' WHERE roomId=?").run(room.roomId);
  assert.deepEqual((await call('admin', request, 200)).rooms, []);
  advance(5 * minute);
  await call('admin', request, 503);
});

test('历史缺配对、已留存读数损坏、操作时段暂停均不能进入可验证窗口', async t => {
  const empty = await fixture(t, []);
  const [missing] = (await empty.call('desk', request, 200)).rooms;
  assert.equal(missing.complete, true);
  assert.equal(missing.windows[0].status, 'unavailable');
  const paused = await fixture(t, [...points.slice(0, 2), [16, 3300, 4], [16, 3300, 4, 'PAUSE'],
    [16.1, 3350, 4], ...points.slice(2)]);
  const [blocked] = (await paused.call('desk', request, 200)).rooms;
  assert.equal(blocked.windows[0].status, 'confounded');
  assert.deepEqual(blocked.interference, [{at: stamp(1), until: stamp(1) + 1000},
    {at: stamp(16), until: stamp(16.1) + 10_000}]);
  paused.db.prepare('UPDATE td_knowledge_pairs SET spendFen=0 WHERE roomId=? AND through=?').run(room.roomId, stamp(15));
  const [damaged] = (await paused.call('desk', request, 200)).rooms;
  assert.equal(damaged.complete, false);
  assert.equal(damaged.windows[0].status, 'confounded');
  assert.deepEqual(damaged.interference, []);
});

test('无核算回执时独立留存暂停、恢复与下播前未恢复时段，重启后排除受影响的投手操作', async t => {
  const samples = [...points.slice(0, 2), [16, null, null, 'PAUSE'], [16.25, null, null, 'PAUSE'],
    [16.5, null, null, 'LIVING'], ...points.slice(2), [31, null, null, 'PAUSE']];
  const {db, call} = await fixture(t, samples);
  const [result] = (await call('desk', request, 200)).rooms;
  assert.equal(result.complete, true);
  assert.equal(result.windows[0].status, 'confounded');
  assert.deepEqual(result.interference, [{at: stamp(1), until: stamp(1) + 1000},
    {at: stamp(16), until: stamp(16.5)}, {at: stamp(31), until: endedAt}]);
  assert.equal(db.prepare('SELECT count(*) n FROM td_knowledge_pairs WHERE roomId=?').get(room.roomId).n, 4);
});

test('仅有系统操作时仍传递干扰，缺少配对的暂停也从观测时刻生效', async t => {
  const logs = [[{at: stamp(16), operator: '系统'}], []];
  const {call} = await fixture(t, [...points, [31, null, null, 'PAUSE']], logs);
  const [result] = (await call('desk', request, 200)).rooms;
  assert.equal(result.complete, true);
  assert.deepEqual(result.windows, []);
  assert.deepEqual(result.interference, [{at: stamp(16), until: stamp(16) + 1000}, {at: stamp(31), until: endedAt}]);
});

test('系统日志达到上限时完整返回，加上暂停后超限则整场降级', async t => {
  const logs = [Array.from({length: 4096}, (_, i) => ({at: startedAt + (i % 2400) * 1000, operator: '系统'})), []];
  const full = await fixture(t, points, logs);
  const [complete] = (await full.call('desk', request, 200)).rooms;
  assert.equal(complete.complete, true);
  assert.equal(complete.interference.length, 4096);
  assert.deepEqual(complete.windows, []);
  const over = await fixture(t, [...points, [31, null, null, 'PAUSE']], logs);
  const [incomplete] = (await over.call('desk', request, 200)).rooms;
  assert.equal(incomplete.complete, false);
  assert.deepEqual(incomplete.interference, []);
  assert.deepEqual(incomplete.windows, []);
});

test('只在配对读数中出现的回退也排除整场操作，满三十个北京时间自然日后清理采样并保留长期汇总', async t => {
  const samples = [points[0], [6, null, null, 'PAUSE'], [9, 2000, 3], [10, 2100, 2], ...points.slice(1)];
  const {db, center, advance, call} = await fixture(t, samples);
  const [result] = (await call('admin', request, 200)).rooms;
  assert.equal(result.complete, false);
  assert.equal(result.windows[0].status, 'confounded');
  assert.equal(db.prepare('SELECT corrected FROM td_knowledge_rooms WHERE roomId=?').get(room.roomId).corrected, 0);
  const statusCount = db.prepare('SELECT count(*) n FROM td_knowledge_transitions WHERE roomId=?');
  assert.equal(statusCount.get(room.roomId).n, 2);
  advance(27 * dayMs);
  await center.center.tick();
  assert.deepEqual((await call('admin', request, 200)).rooms, []);
  assert.equal(db.prepare('SELECT count(*) n FROM td_knowledge_pairs WHERE roomId=?').get(room.roomId).n, 0);
  assert.equal(statusCount.get(room.roomId).n, 0);
  assert.ok((await call('admin', {action: 'central'}, 200)).rooms.some(row => row.roomId === room.roomId));
});

test('同批逐场核验完整调控范围，协投户日志缺失时主投户自己的操作也不进入验证', async t => {
  const {db, center, devices, call} = await fixture(t, points);
  const roomIds = [room.roomId, single.roomId];
  const read = async id => (await call(id, {action, roomIds}, 200)).rooms;
  assert.deepEqual((await read('admin')).map(row => row.roomId), roomIds);
  assert.deepEqual((await read('partial')).map(row => row.accountIds), [single.accountIds]);
  assert.deepEqual((await read('desk')).map(row => row.accountIds), [pair]);
  await call('viewer', request, 403);
  center.replaceDevices(devices, null, {adminDeviceIds: [], stopLossAccountIds: []});
  await call('viewer', request, 403);
  assert.equal((await read('desk'))[0].windows[0].status, 'ready');
  db.prepare('DELETE FROM td_activity_session WHERE roomId=? AND accountId=?').run(room.roomId, pair[1]);
  const [result] = await read('desk');
  assert.equal(result.complete, false);
  assert.equal(result.uncertain, true);
  assert.deepEqual(result.windows, []);
});

test('未开启归档且整场未留存日志时保留普通复盘，归档已开始但未齐时明确标为待核', async t => {
  const {call, db} = await fixture(t, points, [[], []]);
  const read = async () => (await call('desk', request, 200)).rooms;
  const [complete] = await read();
  assert.equal(complete.complete, true);
  assert.deepEqual(complete.windows, []);
  const remove = db.prepare('DELETE FROM td_activity_session WHERE roomId=? AND accountId=?');
  remove.run(room.roomId, pair[0]);
  const [partial] = await read();
  assert.equal(partial.complete, false);
  assert.equal(partial.uncertain, true);
  remove.run(room.roomId, pair[1]);
  assert.deepEqual(await read(), []);
});

for (const liveSelection of [false, true]) {
  test((liveSelection ? '动态选户' : '固定范围') + '按日归档仅按需返回整场核算范围，缺少协投户授权时完全隐藏', async t => {
    const scenario = operatorScenario(startedAt, {liveSelection});
    const {center, tokens, devices, call} = await scenario.fixture(t, points);
    if (liveSelection) {
      await call('admin', {action: 'refresh', all: true}, 200, 'selection');
      await center.center.tick();
      await call('admin', {action: 'save', version: 0, awemeId: room.awemeId, accountIds: pair, enabled: true}, 200, 'selection');
      await center.center.tick();
    }
    async function read(extra) {
      const response = await fetch(center.url + '/api/state', {headers: {authorization: 'Bearer ' + tokens.desk,
        'x-orgbravo-detail': 'archive.' + beijingDay(endedAt), ...extra}, signal: AbortSignal.timeout(5000)});
      assert.equal(response.status, 200);
      return (await response.json()).archive.rows;
    }
    const legacy = await read({});
    assert.deepEqual(legacy.map(row => row.roomId), [room.roomId]);
    assert.deepEqual(legacy[0].accountIds, pair);
    assert.doesNotMatch(JSON.stringify(legacy), /orderScope|spendScope|spendCoverage|orderDelay/u);
    assert.deepEqual(await read({'x-orgbravo-measurement': '0'}), legacy);
    const requested = {'x-orgbravo-measurement': '1'};
    assert.deepEqual(await read(requested), [{...legacy[0], orderScope: 'anchorRoom',
      spendScope: 'selectedAccounts', spendCoverage: 'confirmed'}]);
    center.replaceDevices(devices.map(row => row.id === 'desk' ? {...row, accountIds: [pair[0]], controlAccountIds: []} : row));
    assert.deepEqual(await read(requested), []);
    assert.deepEqual(await read({}), []);
  });
}

test('离线桌面按日同步后从详情查看整场前后对照，缺目标只供观察，缩权即隐藏本机已存窗口', async t => {
  const {now, directory, center, tokens, devices} = await fixture(t, points);
  const client = await startClient({directory: join(directory, 'desktop'), port: 0, centerUrl: center.url, token: tokens.desk, now});
  async function learning(body) {
    const response = await fetch(client.url + '/api/learning', {method: 'POST', body: JSON.stringify(body),
      headers: {origin: client.url, 'content-type': 'application/json', 'x-orgbravo': '2.0'}, signal: AbortSignal.timeout(10_000)});
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    assert.equal(result.ok, true);
    assert.doesNotMatch(JSON.stringify(result), /测试投手|测试单元|修改 出价|learningKey|orderBinding|principal/u);
    return result;
  }
  try {
    const synced = await learning({action: 'sync', day: beijingDay(endedAt)});
    assert.equal(synced.synced, 1);
    const session = synced.sessions.find(item => item.roomId === room.roomId);
    assert.equal(session.targetCostFen, null);
    assert.deepEqual(session.operatorSummary, {total: 1, comparable: 1, complete: true, used: 0});
    assert.deepEqual(synced.cards, []);
    const detail = {action: 'detail', roomId: room.roomId};
    const result = await learning(detail);
    assert.deepEqual(result.session.operatorSummary, session.operatorSummary);
    assert.equal(result.operatorWindows.length, 1);
    const [window] = result.operatorWindows;
    assert.deepEqual([window.source, window.status, window.before.costFen, window.after.costFen],
      ['platform', 'ready', 1000, 900]);
    assert.match(result.operatorNote, /目标/u);
    assert.deepEqual(result.contributions, []);
    assert.deepEqual(result.points, []);
    center.replaceDevices(devices.map(row => row.id === 'desk' ? {...row, controlAccountIds: [pair[0]]} : row));
    const restricted = await learning(detail);
    assert.equal(restricted.session.operatorSummary, null);
    assert.deepEqual(restricted.operatorWindows, []);
  } finally {
    await client.close();
  }
});
