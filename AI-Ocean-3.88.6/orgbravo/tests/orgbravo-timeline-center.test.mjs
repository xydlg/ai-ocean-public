import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {startCenter} from '../src/orgbravo/server.mjs';

const midnight = Date.parse('2026-12-13T00:00:00+08:00');
const initial = midnight - 90_000;
const a = '98123456789012345678', b = '98123456789012345679';
const roomId = '99123456789012345678';
const awemeId = 'synthetic_anchor';

function grant(id, accountIds) {
  const token = randomBytes(24).toString('hex');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  return {device: {id, tokenHash, accountIds}, token};
}

async function fixture(t, withOrders, roomCount, orderConfig) {
  const directory = await mkdtemp(join(tmpdir(), 'td-timeline-center-'));
  const full = grant('full', [a, b]), limited = grant('one', [a]);
  const devices = [full.device, limited.device];
  const data = {at: initial, ids: [a, b], members: new Set([a, b]), count: 5, spend: {[a]: 701, [b]: 811}, calls: [],
    failRoom: null, failDirectory: false, roomId, anchorId: null, startedAt: initial - 10_000, endedAt: null,
    orderNames: {[awemeId]: '合成业务姓名'}, ...orderConfig};
  const handles = Array.from({length: roomCount}, (_, i) => ({awemeId: i ? awemeId + '_' + i : awemeId, name: '合成昵称'}));
  const sources = {
    directory: () => data.ids.map(accountId => ({accountId, company: 'orgbravo'})),
    costs: ids => ids.map(accountId => ({accountId, spendFen: data.spend[accountId]})),
    awemes: () => handles,
    rooms: accountId => data.members.has(accountId) ? handles.map((handle, i) => ({
      roomId: String(BigInt(data.roomId) + BigInt(i)), accountId, ...handle, anchorId: data.anchorId,
      status: data.endedAt === null ? 'LIVING' : 'END', startedAt: data.startedAt, endedAt: data.endedAt,
      reportedSpendFen: data.localAccounts?.has(accountId) ? undefined : data.spend[accountId] + i})) : [],
    detail: () => ({standard: [], marketing: [], tasks: [], materials: [], partial: false}),
    orders: queries => ({asOf: data.ordersAt ?? data.at, partial: false,
      rows: queries.map(query => ({...query, count: data.count, partial: false, crmId: '合成私有订单编号'}))}),
  };
  let hold;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const args = JSON.parse(Buffer.concat(chunks));
    const kind = req.url.slice(1);
    data.calls.push({kind, args});
    if (hold && (kind === 'detail' || kind === 'orders')) await hold.promise;
    if (kind === 'rooms' && data.failRoom === args[0] || kind === 'directory' && data.failDirectory) {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(sources[kind](...args)));
  });
  let app;
  t.after(async () => {
    hold?.resolve();
    try { await app?.close(); }
    finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(directory, {recursive: true, force: true});
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const source = kind => async (...args) => {
    const response = await fetch(url + kind, {method: 'POST', body: JSON.stringify(args),
      signal: AbortSignal.timeout(5_000)});
    if (!response.ok) throw Object.assign(new Error('合成数据源读取失败'), {statusCode: response.status});
    return response.json();
  };
  const ocean = Object.fromEntries(['directory', 'costs', 'awemes', 'rooms', 'detail'].map(key => [key, source(key)]));
  async function open() {
    app = await startCenter({directory, devices, ocean, orders: withOrders ? source('orders') : null,
      orderNames: data.orderNames, orderAnchorIds: data.orderAnchorIds, anchorLabels: data.anchorLabels,
      collectionAccountIds: data.ids, intervalMs: 3_600_000, now: () => data.at});
    await app.center.tick();
  }
  async function read(user, detail) {
    const headers = {Authorization: 'Bearer ' + user.token};
    if (detail) headers['X-Orgbravo-Detail'] = detail;
    const before = data.calls.length;
    const response = await fetch(app.url + '/api/state', {headers, signal: AbortSignal.timeout(5_000)});
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const state = await response.json();
    assert.equal(data.calls.length, before);
    const json = JSON.stringify(state);
    assert.ok(!/合成业务姓名|合成私有订单编号|orderNames|orderAnchorIds|orderBinding|[a-f0-9]{64}/u.test(json));
    assert.ok(Object.keys(data.orderAnchorIds ?? {}).every(id => !json.includes(id)));
    return state;
  }
  async function duringCollection(at, check) {
    data.at = at;
    const start = data.calls.length;
    const updated = app.db.prepare("SELECT count(*) AS n FROM td_center_account WHERE json_extract(data,'$.rooms.at')=?");
    hold = Promise.withResolvers();
    let finished = false;
    const tick = app.center.tick().finally(() => { finished = true; });
    try {
      while (!finished) {
        const calls = data.calls.slice(start);
        if (updated.get(at).n === data.ids.length && calls.filter(call => call.kind === 'detail').length === data.ids.length &&
            (!withOrders || calls.some(call => call.kind === 'orders'))) break;
        await delay(1);
      }
      assert.equal(finished, false, '未进入房间读数已更新、其他采集仍等待回包的时段');
      await check();
      assert.equal(finished, false, '状态请求须在本轮采集结束前完成');
    } finally {
      hold.resolve();
      hold = null;
      await tick;
    }
  }
  await open();
  return {data, full, limited, read, duringCollection, get app() { return app; },
    async restart() { await app.close(); await open(); },
    async tick(at) { data.at = at; await app.center.tick(); },
    times: () => app.db.prepare('SELECT at FROM td_timeline ORDER BY at').all().map(row => row.at)};
}

function point(at, sessionSpendFen, orderCount) {
  return {at, sessionSpendFen, orderCount, partial: orderCount === null};
}

test('中途接入时本地差分保留同刻实单与消耗缺口，订单滞后不回填，混合实报和漏报不沿用差分配对', async t => {
  const start = initial - 5 * 60_000;
  const localAccounts = new Set([a, b]);
  const f = await fixture(t, true, 1, {at: start, startedAt: start - 10_000, localAccounts});
  const read = async () => (await f.read(f.full, 'summary')).rooms[0];
  const first = await read();
  assert.deepEqual(first.spendByAccount, []);
  assert.equal(first.costBasis, null);
  assert.deepEqual(first.trend, [{...point(start, null, 5), partial: true}]);
  f.data.spend[a] += 100;
  f.data.count++;
  await f.tick(start + 60_000);
  const next = await read();
  assert.equal(next.costBasis, null);
  assert.deepEqual(next.trend.at(-1), {...point(start + 60_000, 100, 6), partial: true});
  f.data.ordersAt = start + 119_999;
  await f.tick(start + 120_000);
  assert.deepEqual((await read()).trend.at(-1), point(start + 120_000, 100, null));
  f.data.ordersAt = null;
  localAccounts.delete(a);
  await f.tick(start + 180_000);
  const mixed = await read();
  assert.equal(mixed.spendByAccount.length, 1);
  assert.equal(mixed.ordersAt, mixed.observedAt);
  assert.deepEqual(mixed.trend.at(-1), point(start + 180_000, f.data.spend[a], null));
  localAccounts.add(a);
  f.data.spend[a] += 1000;
  await f.tick(start + 240_000);
  const missing = await read();
  assert.deepEqual(missing.spendByAccount, []);
  assert.equal(missing.ordersAt, missing.observedAt);
  assert.deepEqual(missing.trend.at(-1), point(start + 240_000, 1100, null));
});

test('重启更换订单身份时只按新实单截止时间展示首笔单量，既有采样不被回填', async t => {
  const f = await fixture(t, true, 1, {localAccounts: new Set([a, b])});
  const read = async () => (await f.read(f.full, 'summary')).rooms[0];
  const original = await read();
  const names = f.data.orderNames;
  f.data.orderNames = {[awemeId]: '新业务姓名'};
  f.data.at += 2000;
  f.data.count = 3;
  await f.restart();
  const changed = await read();
  assert.equal(changed.observedAt, initial);
  assert.equal(changed.ordersAt, initial + 2000);
  assert.equal(changed.costBasis, null);
  assert.deepEqual(changed.trend, [{...point(changed.ordersAt, null, 3), partial: true}]);
  f.data.at += 2000;
  f.data.orderNames = names;
  await f.restart();
  assert.deepEqual((await read()).trend, original.trend);
  assert.deepEqual(f.times(), [initial, initial + 2000]);
  f.data.at = initial + 21_000;
  f.data.orderNames = {[awemeId]: '另一个业务姓名'};
  await f.restart();
  const delayed = await f.read(f.full, 'summary');
  assert.ok(delayed.accounts.every(account => account.costAt === initial));
  assert.equal(delayed.rooms[0].ordersAt, f.data.at);
  assert.equal(delayed.rooms[0].observedAt, f.data.at);
  assert.deepEqual(delayed.rooms[0].trend, [point(f.data.at, null, null)]);
});

test('清空场次或撤户后恢复，同房间、抖音号和开播时间下平台主播编号变化仍隔离消耗与实单', async t => {
  const f = await fixture(t, true, 1);
  const {full, data} = f;
  const view = async () => (await f.read(full, 'summary')).rooms;
  const [initialRoom] = await view();
  assert.equal(initialRoom.anchorId, null);
  assert.deepEqual(initialRoom.trend, [point(initial, 1512, 5)]);
  data.members.clear();
  await f.tick(initial + 20_000);
  assert.deepEqual(await view(), []);
  data.members = new Set([a, b]);
  data.anchorId = '7100000000000000001';
  data.count = 7;
  data.spend[a] += 300;
  await f.tick(initial + 40_000);
  const [rebound] = await view();
  assert.equal(rebound.anchorId, data.anchorId);
  assert.deepEqual(rebound.trend, [point(initial + 40_000, 1812, 7)]);
  data.ids = [];
  await f.tick(initial + 60_000);
  assert.deepEqual(await view(), []);
  assert.equal(f.app.center.health().directoryReady, false);
  const other = '98123456789012345680';
  data.ids = [other];
  data.spend[other] = 0;
  await f.restart();
  assert.equal(f.app.center.health().directoryReady, true);
  assert.deepEqual(f.app.db.prepare('SELECT accountId FROM td_center_account').all().map(row => row.accountId), [other]);
  assert.deepEqual(await view(), []);
  data.ids = [a, b];
  data.anchorId = '7100000000000000002';
  data.count = 1;
  data.spend = {[a]: 12, [b]: 31};
  data.at = initial + 120_000;
  await f.restart();
  const [restored] = await view();
  assert.equal(restored.anchorId, data.anchorId);
  assert.deepEqual(restored.trend, [point(initial + 120_000, 43, 1)]);
  assert.deepEqual(f.times(), [initial, initial + 40_000, initial + 120_000]);
  await f.restart();
  assert.deepEqual(await view(), [restored]);
});

test('同库重启后业务姓名和编号分别隔离下播终值，未变更的主播沿用实单，恢复映射保留原历史', async t => {
  const first = '8100000000000000001', second = '8100000000000000002', replacement = '8100000000000000003';
  const one = '合成业务姓名甲', two = '合成业务姓名乙', renamed = '合成业务姓名丙';
  const other = awemeId + '_1';
  const orderNames = {[awemeId]: one, [other]: two};
  const orderAnchorIds = {[first]: one, [second]: two};
  const f = await fixture(t, true, 2, {orderNames, orderAnchorIds});
  const {data, full} = f;
  const end = initial + 60_000;
  const read = async () => (await f.read(full, 'summary')).rooms;
  const batches = () => data.calls.filter(row => row.kind === 'orders');
  data.endedAt = end;
  data.spend[a] += 100;
  data.count = 6;
  await f.tick(end);
  const [original, unrelated] = await read();
  assert.equal(original.status, 'END');
  assert.deepEqual(original.trend, [point(initial, 1512, 5), point(end, 1612, 6)]);
  assert.deepEqual(unrelated.trend, [point(initial, 1514, 5), point(end, 1614, 6)]);
  async function restart(count, expectedName) {
    const marker = batches().length;
    data.at += 1_000;
    data.count = count;
    await f.restart();
    const [changed, stable] = await read();
    assert.deepEqual(stable, unrelated);
    assert.equal(changed.orderCount, count);
    assert.equal(changed.ordersAt, data.at);
    assert.deepEqual(batches().slice(marker).flatMap(row => row.args[0]), [
      {name: expectedName, from: data.startedAt, to: end},
    ]);
    return changed;
  }
  data.orderNames = {[awemeId]: renamed, [other]: two};
  data.orderAnchorIds = {[first]: renamed, [second]: two};
  assert.deepEqual((await restart(11, renamed)).trend, [point(end, 1612, 11)]);
  data.orderAnchorIds = {[replacement]: renamed, [second]: two};
  assert.deepEqual((await restart(13, renamed)).trend, [point(end, 1612, 13)]);
  assert.deepEqual(f.app.db.prepare('SELECT orderCount FROM td_timeline WHERE at=? ORDER BY orderCount')
    .all(end).map(row => row.orderCount), [6, 6, 11, 13]);
  data.orderNames = {[other]: two, [awemeId]: one};
  data.orderAnchorIds = {[second]: two, [first]: one};
  data.anchorLabels = {[awemeId]: '新展示名'};
  const recovered = await restart(6, one);
  assert.equal(recovered.anchorName, '新展示名');
  assert.deepEqual(recovered.trend, original.trend);
  assert.deepEqual(f.times(), [initial, initial, end, end, end, end]);
  const marker = batches().length;
  data.anchorLabels = {[awemeId]: '另一个展示名'};
  data.orderNames = orderNames;
  data.orderAnchorIds = orderAnchorIds;
  await f.restart();
  const [reordered] = await read();
  assert.equal(reordered.anchorName, '另一个展示名');
  assert.deepEqual(reordered.trend, original.trend);
  assert.equal(batches().length, marker);
  const storage = JSON.stringify(f.app.db.prepare('SELECT data FROM td_center_account').all());
  assert.ok(!storage.includes('合成业务姓名') && ![first, second, replacement].some(id => storage.includes(id)));
});

test('原昵称模式、同名显式映射与空名单分别核实，空名单不沿用缓存实单', async t => {
  const f = await fixture(t, true, 1, {orderNames: undefined});
  const {data, full} = f;
  const read = async () => (await f.read(full, 'summary')).rooms[0];
  assert.deepEqual((await read()).trend, [point(initial, 1512, 5)]);
  data.orderNames = {[awemeId]: '合成昵称'};
  data.count = 9;
  data.at += 1_000;
  await f.restart();
  const explicit = await read();
  assert.equal(explicit.ordersAt, data.at);
  assert.equal(explicit.orderCount, 9);
  assert.equal(explicit.costBasis, null);
  assert.deepEqual(explicit.trend, [point(initial, 1512, null)]);
  data.orderNames = {};
  data.at += 1_000;
  const calls = data.calls.filter(row => row.kind === 'orders').length;
  await f.restart();
  const empty = await read();
  assert.equal(empty.ordersAt, null);
  assert.equal(empty.orderCount, null);
  assert.deepEqual(empty.trend, [point(initial, 1512, null)]);
  assert.equal(data.calls.filter(row => row.kind === 'orders').length, calls);
  assert.deepEqual(f.times(), [initial, initial, initial]);
  data.orderNames = {[awemeId]: '合成昵称'};
  data.at = initial + 60_000;
  await f.restart();
  const aligned = await read();
  assert.equal(aligned.observedAt, data.at);
  assert.equal(aligned.ordersAt, data.at);
  assert.deepEqual(aligned.trend, [point(initial, 1512, null), point(data.at, 1512, 9)]);
});

test('采集中房间观测时间前进，同场全户可见设备只读已保存的历史，部分授权及撤权设备不可见', async t => {
  const f = await fixture(t, true, 1);
  const {app, data, full, limited} = f;
  const expected = [point(initial, 1512, 5)];
  assert.deepEqual((await f.read(full, 'summary')).rooms[0].trend, expected);
  data.spend[a] += 100;
  data.count++;
  const at = initial + 31_000;
  await f.duringCollection(at, async () => {
    const changes = app.db.prepare('SELECT total_changes() AS n');
    const before = changes.get().n;
    app.db.exec('PRAGMA query_only=ON');
    try {
      const [all, summary, detail, single] = await Promise.all([
        f.read(full, null), f.read(full, 'summary'), f.read(full, a), f.read(limited, 'summary'),
      ]);
      assert.equal(summary.health.directoryAt, initial);
      const [room] = summary.rooms;
      assert.deepEqual(room.accountIds, [a, b]);
      assert.deepEqual([room.observedAt, room.sessionSpendFen, room.orderCount, room.ordersAt], [at, 1612, 5, initial]);
      assert.deepEqual(room.trend, expected);
      assert.deepEqual(all.rooms, summary.rooms);
      assert.deepEqual(detail.rooms, summary.rooms);
      assert.equal(single.rooms[0].trend, undefined);
      assert.equal(single.rooms[0].orderCount, null);
      assert.equal(JSON.stringify(single).includes(b), false);
      assert.deepEqual(f.times(), [initial]);
      assert.equal(changes.get().n, before);
    } finally {
      app.db.exec('PRAGMA query_only=OFF');
    }
    app.replaceDevices([{...full.device, accountIds: [a]}, limited.device]);
    const reduced = await f.read(full, 'summary');
    assert.equal(reduced.rooms[0].trend, undefined);
    assert.equal(JSON.stringify(reduced).includes(b), false);
  });
  app.replaceDevices([full.device, limited.device]);
  const [restored] = (await f.read(full, 'summary')).rooms;
  assert.deepEqual([restored.orderCount, restored.ordersAt, restored.trend], [5, initial, expected]);
  const calls = data.calls.filter(row => row.kind === 'orders').length;
  await f.tick(at + 1000);
  assert.equal(data.calls.filter(row => row.kind === 'orders').length, calls + 1);
  const [after] = (await f.read(full, 'summary')).rooms;
  assert.equal(after.orderCount, 6);
  assert.equal(after.ordersAt, at + 1000);
  assert.deepEqual(after.trend, expected);
  assert.deepEqual(f.times(), [initial]);
});

test('采集中设备只见原户，完整目录缺户或本场新增不可见关联户时隐藏历史', async t => {
  const f = await fixture(t, false, 1);
  const {app, data, limited, full} = f;
  data.members.delete(b);
  app.center.refresh(full.device.id, [a, b], [a, b]);
  await f.tick(initial + 5_000);
  const prior = [point(initial + 5_000, 701, null)];
  assert.deepEqual((await f.read(limited, 'summary')).rooms[0].trend, prior);
  await f.duringCollection(initial + 25_000, async () => {
    const visible = await f.read(limited, 'summary');
    assert.deepEqual(visible.rooms[0].trend, prior);
    assert.equal(JSON.stringify(visible).includes(b), false);
    app.db.exec('SAVEPOINT incomplete_directory');
    try {
      assert.equal(app.db.prepare('DELETE FROM td_center_account WHERE accountId=?').run(b).changes, 1);
      const incomplete = await f.read(limited, 'summary');
      assert.deepEqual(incomplete.rooms[0].accountIds, [a]);
      assert.equal(incomplete.rooms[0].trend, undefined);
    } finally {
      app.db.exec('ROLLBACK TO incomplete_directory; RELEASE incomplete_directory');
    }
    assert.deepEqual((await f.read(limited, 'summary')).rooms[0].trend, prior);
  });
  data.members.add(b);
  await f.duringCollection(initial + 45_000, async () => {
    const [single, all] = await Promise.all([f.read(limited, 'summary'), f.read(full, 'summary')]);
    assert.deepEqual(single.rooms[0].accountIds, [a]);
    assert.equal(single.rooms[0].observedAt, initial + 45_000);
    assert.equal(single.rooms[0].trend, undefined);
    assert.equal(JSON.stringify(single).includes(b), false);
    assert.deepEqual(all.rooms[0].accountIds, [a, b]);
    assert.equal(all.rooms[0].trend, undefined);
  });
});

test('授权目录重新核验后，采集完成前不跨目录使用旧场次证明', async t => {
  const f = await fixture(t, true, 1);
  const at = initial + 60_000;
  f.data.spend[a] += 100;
  await f.duringCollection(at, async () => {
    const state = await f.read(f.full, 'summary');
    assert.equal(state.health.directoryAt, at);
    assert.deepEqual(state.rooms[0].accountIds, [a, b]);
    assert.equal(state.rooms[0].observedAt, at);
    assert.equal(state.rooms[0].trend, undefined);
    assert.deepEqual(f.times(), [initial]);
  });
  assert.deepEqual((await f.read(f.full, 'summary')).rooms[0].trend, [point(initial, 1512, 5), point(at, 1612, 5)]);
});

test('多场同名主播同时更新时按完整房间归属保留各自历史，部分授权设备仍无趋势', async t => {
  const count = 128;
  const f = await fixture(t, false, count);
  const start = performance.now();
  const before = await f.read(f.full, 'summary');
  const elapsed = performance.now() - start;
  assert.equal(before.rooms.length, count);
  assert.equal(new Set(before.rooms.map(row => row.awemeId)).size, count);
  f.data.spend[a] += 300;
  const at = initial + 31_000;
  await f.duringCollection(at, async () => {
    const began = performance.now();
    const all = await f.read(f.full, 'summary');
    const duration = performance.now() - began;
    const single = await f.read(f.limited, 'summary');
    assert.equal(all.rooms.length, count);
    for (const row of all.rooms) {
      const i = Number(BigInt(row.roomId) - BigInt(roomId));
      assert.equal(row.observedAt, at);
      assert.equal(row.sessionSpendFen, 1812 + i * 2);
      assert.deepEqual(row.trend, [point(initial, 1512 + i * 2, null)]);
    }
    assert.equal(single.rooms.length, count);
    assert.ok(single.rooms.every(row => row.trend === undefined));
    assert.equal(JSON.stringify(single).includes(b), false);
    assert.deepEqual(f.times(), Array(count).fill(initial));
    t.diagnostic('趋势 ' + count + ' 场，本机摘要正常读取 ' + elapsed.toFixed(1) +
      ' 毫秒，采集中读取 ' + duration.toFixed(1) + ' 毫秒');
  });
});

test('同场多户按设备裁剪，仅获全场授权的设备可从状态接口读到趋势，撤权即时生效', async t => {
  const f = await fixture(t, true, 1);
  const {data, full, limited, app} = f;
  const expected = [point(initial, 1512, 5)];
  const [all, summary, detail, single] = await Promise.all([
    f.read(full, null), f.read(full, 'summary'), f.read(full, a), f.read(limited, 'summary'),
  ]);
  assert.deepEqual(all.rooms[0].accountIds, [a, b]);
  assert.deepEqual(all.rooms[0].trend, expected);
  assert.deepEqual(summary.rooms, all.rooms);
  assert.deepEqual(detail.rooms, all.rooms);
  assert.deepEqual(single.rooms[0].accountIds, [a]);
  assert.equal(single.rooms[0].sessionSpendFen, 701);
  assert.equal(single.rooms[0].orderCount, null);
  assert.equal(Object.hasOwn(single.rooms[0], 'trend'), false);
  assert.equal(JSON.stringify(single).includes(b), false);
  const core = app.center.snapshot(full.device.id, [a, b], 'summary');
  assert.equal(Object.hasOwn(core.rooms[0], 'trend'), false);
  const stored = app.db.prepare('SELECT data FROM td_center_account').all();
  assert.doesNotMatch(JSON.stringify(stored), /trend|合成业务姓名|合成私有订单编号/u);
  assert.equal(data.calls.filter(call => call.kind === 'orders').length, 1);
  app.replaceDevices([{...full.device, accountIds: [a]}, limited.device]);
  const reduced = await f.read(full, 'summary');
  assert.deepEqual(reduced.rooms, single.rooms);
  app.replaceDevices([full.device, limited.device]);
  data.failRoom = b;
  await f.tick(initial + 60_000);
  const pending = await f.read(full, 'summary');
  assert.deepEqual(pending.rooms[0].accountIds, [a]);
  assert.equal(pending.rooms[0].trend, undefined);
  assert.deepEqual(f.times(), [initial]);
  data.failRoom = null;
  await f.tick(initial + 120_000);
  assert.deepEqual((await f.read(full, null)).rooms[0].trend,
    [...expected, {...point(initial + 120_000, 1512, 5), partial: true}]);
  data.ids = [a];
  await f.tick(initial + 180_000);
  const hidden = await f.read(full, null);
  assert.equal(hidden.health.directoryReady, false);
  assert.deepEqual(hidden.rooms, []);
  assert.deepEqual(hidden.accounts, []);
  await f.restart();
  const revoked = await f.read(full, null);
  assert.deepEqual(revoked.rooms[0].accountIds, [a]);
  assert.deepEqual(revoked.rooms[0].trend, [point(initial + 180_000, 701, null)]);
  assert.equal(JSON.stringify(revoked).includes(b), false);
  data.failDirectory = true;
  await f.tick(initial + 240_000);
  const unavailable = await f.read(full, 'summary');
  assert.equal(unavailable.health.directoryReady, false);
  assert.deepEqual(unavailable.rooms, []);
});

test('中心首次下播未取得实单，复查后仅全场授权可读完整终值，重启后仍可核对', async t => {
  const f = await fixture(t, true, 1);
  const {data, full, limited} = f;
  const read = async user => (await f.read(user, 'summary')).rooms[0];
  const end = initial + 60_000;
  data.endedAt = end;
  data.count = null;
  await f.tick(end);
  const pending = await read(full);
  assert.equal(pending.status, 'END');
  assert.equal(pending.partial, true);
  assert.deepEqual(pending.trend.at(-1), point(end, 1512, null));
  data.count = 6;
  await f.tick(end + 6_000);
  const confirmed = await read(full);
  assert.equal(confirmed.partial, false);
  assert.deepEqual(confirmed.trend, [point(initial, 1512, 5), point(end, 1512, 6)]);
  assert.equal((await read(limited)).trend, undefined);
  await f.restart();
  assert.deepEqual((await read(full)).trend, confirmed.trend);
  assert.equal((await read(limited)).trend, undefined);
  assert.deepEqual(f.times(), [initial, end]);
});

test('同场跨北京午夜保留历史，重启恢复，下播以终值封存，迟到实单只更新末点', async t => {
  const f = await fixture(t, true, 1);
  const {data, full} = f;
  const view = async () => (await f.read(full, 'summary')).rooms[0];
  const first = point(initial, 1512, 5);
  data.spend[a] += 100;
  data.count++;
  await f.tick(initial + 60_000);
  assert.deepEqual((await view()).trend, [first, point(initial + 60_000, 1612, 6)]);
  data.at = midnight;
  assert.equal(await view(), undefined);
  data.spend[b] += 100;
  data.count++;
  await f.tick(initial + 120_000);
  const after = [first, point(initial + 120_000, 1712, 7)];
  assert.deepEqual((await view()).trend, after);
  await f.restart();
  assert.deepEqual((await view()).trend, after);
  assert.deepEqual(f.times(), [initial, initial + 60_000, initial + 120_000]);
  const end = initial + 150_000;
  data.endedAt = end;
  data.spend[b] += 100;
  data.count++;
  await f.tick(end);
  const ended = await view();
  assert.equal(ended.status, 'END');
  assert.deepEqual(ended.trend, [first, point(end, 1812, 8)]);
  assert.deepEqual(f.times(), [initial, initial + 60_000, end]);
  data.count++;
  await f.tick(end + 60_000);
  assert.deepEqual((await view()).trend, [first, point(end, 1812, 9)]);
  await f.tick(end + 300_000);
  assert.deepEqual(f.times(), [initial, initial + 60_000, end]);
  await f.restart();
  assert.deepEqual((await view()).trend, [first, point(end, 1812, 9)]);
  data.startedAt = midnight + 86_400_000;
  data.endedAt = null;
  data.roomId = '99123456789012345679';
  data.spend = {[a]: 3, [b]: 0};
  data.count = 0;
  await f.tick(data.startedAt);
  const next = await f.read(full, 'summary');
  assert.equal(next.rooms.length, 1);
  assert.equal(next.rooms[0].roomId, data.roomId);
  assert.deepEqual(next.rooms[0].trend, [point(data.startedAt, 3, 0)]);
});

test('未接订单源时仅展示已知消耗，趋势写入失败回滚后实时快照可用，恢复后继续采样', async t => {
  const f = await fixture(t, false, 1);
  const {app, data, full, limited} = f;
  const first = point(initial, 1512, null);
  assert.deepEqual((await f.read(full, 'summary')).rooms[0].trend, [first]);
  assert.equal((await f.read(limited, 'summary')).rooms[0].trend, undefined);
  app.db.exec(`CREATE TRIGGER reject_sample BEFORE INSERT ON td_timeline
    BEGIN SELECT RAISE(ABORT, '合成存储错误'); END`);
  data.spend[b] += 100;
  await f.tick(initial + 60_000);
  const failed = await f.read(full, null);
  assert.equal(failed.rooms[0].sessionSpendFen, 1612);
  assert.equal(failed.rooms[0].trend, undefined);
  assert.equal(failed.health.timelineError, '场次趋势暂不可用');
  assert.doesNotMatch(JSON.stringify(failed), /合成存储错误|td_timeline/u);
  assert.equal(app.db.isTransaction, false);
  assert.deepEqual(f.times(), [initial]);
  app.db.exec('DROP TRIGGER reject_sample');
  await f.tick(initial + 60_000);
  const restored = await f.read(full, null);
  assert.equal(restored.health.timelineError, undefined);
  assert.deepEqual(restored.rooms[0].trend, [first, point(initial + 60_000, 1612, null)]);
  assert.equal(data.calls.some(call => call.kind === 'orders'), false);
  assert.equal(app.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});
