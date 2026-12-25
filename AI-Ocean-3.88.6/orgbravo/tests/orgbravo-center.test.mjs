import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {constants, DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createCenter} from '../src/orgbravo/center.mjs';
import {createOrderBinding, createSnapshotGroups, orderSamples, roomGroups, saveOrders} from '../src/orgbravo/center-rooms.mjs';
import {createCenterStore, flags, freshMs} from '../src/orgbravo/center-store.mjs';

const midnight = Date.parse('2026-12-12T00:00:00+08:00');
const opened = midnight - 120_000;
const id = index => String(9_100_000_000_000_000_000n + BigInt(index));
const first = id(1), second = id(2);
const host = 'td_host.A1';
const roomId = id(501);
const accountIds = [first, second];
const names = {[host]: '合成订单姓名'};
const newRoom = () => ({roomId, anchorId: id(521), awemeId: host, name: '合成主播', status: 'LIVING',
  startedAt: opened, endedAt: null});
const newDetail = () => ({
  standard: [{id: id(800), projectId: id(800), awemeId: host, name: '智擎项目', spendFen: 1000, enabled: true}],
  marketing: [{id: id(810), projectId: id(811), awemeId: host, name: '标准单元', parentEnabled: true,
    spendFen: 90, enabled: true}],
  tasks: [
    {id: id(820), projectId: id(800), name: '定向溢价', spendFen: 700, rate: 5.5,
      reasons: ['ADJUSTING'], audience: {type: 'DISTRICT', district: 'CITY', locationType: 'CURRENT',
        cities: ['320100'], geolocations: [{address: '合成精确地址'}]}},
    {id: id(821), projectId: id(800), audience: {type: 'AGE', ages: ['AGE_30_39']}},
    {id: id(822), projectId: id(800), audience: {type: 'GENDER', gender: 'FEMALE'}},
  ],
  materials: [{id: id(830), edition: 'standard', projectId: id(800), adId: id(800), spendFen: 800}],
  partial: false, raw: '敏感回执',
});

function entry(index) {
  const accountId = id(index);
  const room = newRoom();
  return {accountId, name: '合成账户' + index, spendFen: index * 1000,
    awemes: [{awemeId: room.awemeId, name: room.name}], rooms: [room], detail: newDetail()};
}

async function fixture(t, initial, options) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-center-'));
  const file = join(directory, 'center.sqlite');
  const data = {rows: initial, at: opened, count: 2, calls: [], peak: 0, failed: new Map(), paused: null,
    orderAsOf: null, orderPartial: false, orderNames: options.orderNames, withOrders: options.withOrders !== false};
  let requests = 0, center, db;
  const service = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const args = JSON.parse(Buffer.concat(chunks).toString());
    const kind = req.url.slice(1);
    data.calls.push({kind, args});
    const key = kind + '/' + args[0];
    data.peak = Math.max(data.peak, ++requests);
    try {
      if (data.paused?.key === key) {
        data.paused.arrived.resolve();
        await data.paused.release.promise;
      }
      if (options.delay) await delay(options.delay);
      const status = data.failed.get(key) ?? data.failed.get(kind);
      if (status) return res.writeHead(status).end('合成内部错误信息');
      const row = data.rows.find(row => row.accountId === args[0]);
      const responses = {
        directory: () => data.rows.map(({accountId, name}) => ({accountId, name})),
        costs: () => data.rows.filter(row => args[0].includes(row.accountId) && row.spendFen !== null)
          .map(({accountId, spendFen}) => ({accountId, spendFen})),
        awemes: () => row.awemes,
        rooms: () => row.rooms,
        detail: () => row.detail,
        orders: () => ({asOf: data.orderAsOf ?? data.at, partial: data.orderPartial,
          rows: args[0].map(query => ({...query, count: data.count, partial: data.orderPartial})).reverse()}),
      };
      res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(responses[kind]()));
    } finally { requests--; }
  });
  const stop = async () => {
    await center?.close();
    db?.close();
  };
  t.after(async () => {
    data.paused?.release.resolve();
    try { await stop(); }
    finally {
      service.closeAllConnections();
      await new Promise(resolve => service.close(resolve));
      await rm(directory, {recursive: true, force: true});
    }
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const endpoint = 'http://127.0.0.1:' + service.address().port;
  const request = kind => async (...args) => {
    const response = await fetch(endpoint + '/' + kind, {method: 'POST', body: JSON.stringify(args),
      headers: {'Content-Type': 'application/json'}, signal: AbortSignal.timeout(5_000)});
    if (!response.ok) throw Object.assign(new Error(await response.text()), {statusCode: response.status});
    return response.json();
  };
  function open() {
    db = new DatabaseSync(file);
    const ocean = Object.fromEntries(['directory', 'costs', 'awemes', 'rooms', 'detail'].map(key => [key, request(key)]));
    center = createCenter({db, ocean, orders: data.withOrders ? request('orders') : null, now: () => data.at,
      orderNames: data.orderNames});
  }
  open();
  return {
    data, file, get db() { return db; }, get center() { return center; },
    async restart() { await stop(); open(); },
    calls: kind => data.calls.filter(call => call.kind === kind).map(call => call.args),
    view: ids => center.snapshot('设备甲', ids),
    async at(value) { data.at = value; await center.tick(); },
  };
}

test('同一房间合并多户，按设备裁剪消费和整场订单，结构化人群只保留业务字段', async t => {
  const f = await fixture(t, [entry(1), entry(2)], {orderNames: names});
  const {center, data} = f;
  await Promise.all(Array.from({length: 8}, () => center.tick()));
  assert.equal(f.calls('directory').length, 1);
  assert.deepEqual(f.calls('orders'), [[[{name: names[host], from: opened, to: null}]]]);
  const firstView = f.view(accountIds);
  assert.equal(firstView.version, '2.0');
  assert.equal(firstView.company, 'orgbravo');
  assert.equal(firstView.rooms.length, 1);
  assert.deepEqual(firstView.rooms[0].accountIds, accountIds);
  assert.equal(firstView.rooms[0].sessionSpendFen, 0);
  assert.equal(firstView.rooms[0].orderCount, 2);
  assert.equal(firstView.rooms[0].partial, false);
  assert.equal(firstView.accounts[0].stale, false);
  const {standard, marketing, tasks} = firstView.accounts[0].detail;
  assert.equal(standard[0].projectId, standard[0].id);
  assert.equal(marketing[0].parentEnabled, true);
  assert.equal(tasks[0].projectId, standard[0].id);
  assert.deepEqual(tasks.map(row => row.audience), [
    {type: 'DISTRICT', district: 'CITY', locationType: 'CURRENT', cities: ['320100']},
    {type: 'AGE', ages: ['AGE_30_39']}, {type: 'GENDER', gender: 'FEMALE'},
  ]);
  assert.doesNotMatch(JSON.stringify(firstView), /精确地址|敏感回执|合成订单姓名/u);
  firstView.accounts[0].awemes.length = 0;
  standard[0].name = '已篡改';
  assert.equal(f.view(accountIds).accounts[0].detail.standard[0].name, '智擎项目');
  center.watch('设备甲', accountIds, [first, second]);
  center.watch('设备乙', [first], [first]);
  for (const method of ['watch', 'refresh']) {
    assert.throws(() => center[method]('设备乙', [first], [first, second]), {statusCode: 403});
    assert.throws(() => center[method]('设备乙', [first], [Number(first)]), {statusCode: 403});
  }
  assert.deepEqual(center.snapshot('设备乙', [first]).watch, [first]);
  data.rows[0].spendFen += 325;
  data.rows[1].spendFen += 210;
  await f.at(opened + 30_000);
  assert.equal(f.view(accountIds).rooms[0].sessionSpendFen, 535);
  const restricted = center.snapshot('设备乙', [first]);
  assert.equal(restricted.rooms[0].sessionSpendFen, 325);
  assert.equal(restricted.rooms[0].partial, true);
  assert.equal(restricted.rooms[0].orderCount, null);
  assert.equal(restricted.rooms[0].ordersAt, null);
  assert.doesNotMatch(JSON.stringify(restricted), new RegExp(second + '|合成账户2'));
  center.watch('设备乙', [first], []);
  assert.deepEqual(f.view(accountIds).watch, accountIds);
  assert.deepEqual(f.view([first]).watch, [first]);
  assert.deepEqual(f.view(accountIds).watch, accountIds);
  center.replaceGrants([{id: '设备甲', accountIds: [first]}, {id: '设备乙', accountIds: [first]}]);
  assert.deepEqual(f.view(accountIds).watch, [first]);
  assert.deepEqual(center.snapshot('设备乙', [first]).watch, []);
  const rows = f.db.prepare('SELECT data,detail FROM td_center_account JOIN td_center_detail USING(accountId)').all();
  assert.equal(rows.length, 2);
  assert.doesNotMatch(JSON.stringify(rows), /精确地址|敏感回执|合成订单姓名/u);
});

test('无客户端时分批读取 304 户，空闲户成本持续缺行，关注、活跃与未查账户均可采集', {timeout: 30_000}, async t => {
  const rows = Array.from({length: 304}, (_, index) => entry(index + 1));
  for (const row of rows.slice(0, -1)) {
    row.spendFen = null;
    row.rooms = [];
  }
  for (const row of rows.slice(10, 20)) row.spendFen = 0;
  const active = rows.at(-1).accountId, watched = rows.at(-2).accountId;
  const f = await fixture(t, rows, {delay: 1});
  await f.center.tick();
  assert.deepEqual(f.calls('costs').map(([ids]) => ids.length).sort((a, b) => a - b), [4, 100, 100, 100]);
  assert.equal(new Set(f.calls('costs').flatMap(([ids]) => ids)).size, 304);
  assert.equal(f.calls('detail').length, 1);
  assert.equal(f.calls('detail')[0][0], active);
  assert.equal(f.view([first]).accounts[0].costFen, null);
  f.center.watch('设备甲', [watched], [watched]);
  for (let i = 1; i <= 85; i++) await f.at(opened + i * 1_000);
  assert.equal(f.data.peak, 4);
  assert.equal(new Set(f.calls('awemes').map(([id]) => id)).size, 304);
  assert.equal(f.calls('awemes').length, 304);
  assert.equal(new Set(f.calls('rooms').map(([id]) => id)).size, 304);
  assert.ok(f.calls('detail').filter(([id]) => id === active).length >= 4);
  assert.ok(f.calls('detail').filter(([id]) => id === watched).length >= 3);
  assert.equal(f.calls('costs').length, 12);
  for (const row of rows) assert.equal(f.calls('costs').filter(([ids]) => ids.includes(row.accountId)).length, 3);
  assert.equal(f.view([first]).accounts[0].costAt, null);
  assert.equal(f.view([rows[10].accountId]).accounts[0].costFen, 0);
  assert.deepEqual(f.view([active]).rooms[0].accountIds, [active]);
  rows[0].spendFen = 100;
  await f.at(opened + 90_000);
  assert.equal(f.view([first]).accounts[0].costFen, 100);
  assert.ok(f.calls('detail').some(([accountId]) => accountId === first));
});

test('双端刷新和 SPI 只登记任务，飞行中多次通知只追加一次，重启恢复待办与订阅', async t => {
  const f = await fixture(t, [entry(1)], {});
  await f.center.tick();
  const {data, center} = f;
  const event = {accountId: first, kind: 'tasks', projectIds: [id(800)], taskIds: [id(820)]};
  const count = data.calls.length;
  center.watch('设备甲', [first], [first]);
  center.watch('设备乙', [first], [first]);
  center.refresh('设备甲', [first], [first]);
  center.refresh('设备乙', [first], [first]);
  center.invalidate(event);
  center.invalidate(event);
  assert.equal(data.calls.length, count);
  data.paused = {key: 'detail/' + first, arrived: Promise.withResolvers(), release: Promise.withResolvers()};
  const running = center.tick();
  await data.paused.arrived.promise;
  for (let i = 0; i < 8; i++) center.invalidate(event);
  const shared = center.tick();
  data.paused.release.resolve();
  await Promise.all([running, shared]);
  assert.equal(f.calls('detail').length, 2);
  assert.equal(f.view([first]).accounts[0].stale, true);
  await center.tick();
  await center.tick();
  assert.equal(f.calls('detail').length, 3);
  assert.equal(f.calls('costs').length, 2);
  assert.equal(f.view([first]).accounts[0].stale, false);
  center.invalidate(event);
  await f.restart();
  assert.deepEqual(f.view([first]).rooms, []);
  await f.center.tick();
  assert.equal(f.calls('detail').length, 4);
  assert.deepEqual(f.view([first]).watch, [first]);
  assert.equal(f.view([first]).accounts[0].stale, false);
  assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('跨北京午夜累计，关播后冻结消耗，按原结束时间接收迟单，重启不重复累计', async t => {
  const row = entry(1);
  row.spendFen = 10_000;
  const f = await fixture(t, [row], {orderNames: names});
  await f.center.tick();
  row.spendFen = 14_500;
  await f.at(midnight - 1);
  assert.equal(f.view([first]).rooms[0].sessionSpendFen, 4_500);
  f.data.at = midnight;
  assert.equal(f.view([first]).accounts[0].costFen, null);
  assert.equal(f.view([first]).accounts[0].detail, null);
  assert.deepEqual(f.view([first]).rooms, []);
  row.spendFen = 3_000;
  f.data.count = 3;
  await f.at(midnight + 30_000);
  assert.equal(f.view([first]).rooms[0].sessionSpendFen, 7_500);
  assert.equal(f.view([first]).rooms[0].orderCount, 3);
  assert.equal(f.view([first]).rooms[0].partial, false);
  assert.equal(f.calls('costs').at(-1)[1], '2026-12-12');
  assert.equal(f.calls('detail').at(-1)[1], '2026-12-12');
  assert.equal(f.calls('rooms').at(-1)[2], '2026-12-12');
  await f.restart();
  await f.center.tick();
  assert.equal(f.view([first]).rooms[0].sessionSpendFen, 7_500);
  const endedAt = midnight + 60_000;
  row.rooms[0].status = 'END';
  row.rooms[0].endedAt = endedAt;
  row.spendFen = 3_300;
  await f.at(endedAt);
  row.rooms = [];
  row.spendFen = 4_800;
  f.data.count = 5;
  await f.at(endedAt + 60_000);
  const room = f.view([first]).rooms[0];
  assert.equal(room.status, 'END');
  assert.equal(room.sessionSpendFen, 7_800);
  assert.equal(room.orderCount, 5);
  assert.deepEqual(f.calls('orders').at(-1), [[{name: names[host], from: opened, to: endedAt}]]);
  f.data.at = endedAt + 400_000;
  assert.deepEqual(f.view([first]).accounts, []);
  assert.deepEqual(f.view([first]).rooms, []);
});

test('同名重叠时段分属不同设备也不分配订单，旧场漏报不能解除已核实的重叠', async t => {
  const a = entry(1), b = entry(2);
  const otherId = 'td_host.B2';
  b.awemes[0].awemeId = otherId;
  Object.assign(b.rooms[0], {roomId: id(502), awemeId: otherId, anchorId: id(522)});
  const f = await fixture(t, [a, b], {});
  await f.center.tick();
  assert.equal(f.calls('orders').length, 0);
  for (const ids of [[first], [second], accountIds]) {
    assert.ok(f.view(ids).rooms.every(room => room.partial && room.orderCount === null && room.ordersAt === null));
  }
  a.rooms[0].status = 'END';
  a.rooms[0].endedAt = opened + 30_000;
  b.rooms = [{...b.rooms[0], roomId: id(503), startedAt: opened + 30_000}];
  await f.at(opened + 60_000);
  assert.deepEqual(f.calls('orders'), [[[{name: b.rooms[0].name, from: opened + 30_000, to: null}]]]);
  const [closed] = f.view([first]).rooms;
  assert.equal(closed.roomId, roomId);
  assert.equal(closed.partial, true);
  assert.equal(closed.orderCount, null);
  assert.equal(closed.ordersAt, null);
  assert.equal(f.view([second]).rooms[0].orderCount, 2);
});

test('同名相邻场次按各自起止时间精确匹配，同一毫秒结束和开播不算重叠', async t => {
  const a = entry(1), b = entry(2);
  const otherId = 'td_host.B2';
  b.awemes[0].awemeId = otherId;
  Object.assign(b.rooms[0], {roomId: id(503), awemeId: otherId, anchorId: id(522), startedAt: opened + 30_000});
  Object.assign(a.rooms[0], {status: 'END', endedAt: opened + 30_000});
  const f = await fixture(t, [a, b], {});
  await f.at(opened + 60_000);
  assert.equal(f.calls('orders').length, 1);
  const [queries] = f.calls('orders')[0];
  assert.deepEqual(queries, [{name: a.rooms[0].name, from: opened, to: opened + 30_000},
    {name: b.rooms[0].name, from: opened + 30_000, to: null}]);
  assert.equal(f.view([first]).rooms[0].orderCount, 2);
  assert.equal(f.view([second]).rooms[0].orderCount, 2);
});

test('只使用已配置的订单姓名，缺映射、同名重叠、过期和不完整零单均返回未知', async t => {
  const a = entry(1), b = entry(2);
  b.awemes[0].awemeId = 'B2';
  Object.assign(b.rooms[0], {roomId: id(502), awemeId: 'B2', name: '另一昵称', anchorId: id(522)});
  const f = await fixture(t, [a, b], {orderNames: names});
  await f.center.tick();
  assert.deepEqual(f.calls('orders'), [[[{name: names[host], from: opened, to: null}]]]);
  assert.equal(f.view([first]).rooms[0].orderCount, 2);
  assert.equal(f.view([second]).rooms[0].orderCount, null);
  f.data.orderNames = {...names, B2: names[host]};
  await f.restart();
  await f.center.tick();
  assert.equal(f.calls('orders').length, 1);
  assert.ok(f.view(accountIds).rooms.every(room => room.orderCount === null && room.partial));
  f.data.orderNames = {B2: '第二订单姓名'};
  f.data.orderPartial = true;
  f.data.count = 0;
  await f.restart();
  await f.center.tick();
  assert.equal(f.view([first]).rooms[0].orderCount, null);
  assert.equal(f.view([second]).rooms[0].orderCount, null);
  assert.equal(f.view([second]).rooms[0].partial, true);
  f.data.orderPartial = false;
  f.data.count = 4;
  f.data.orderAsOf = opened;
  await f.at(opened + 610_000);
  assert.equal(f.view([second]).rooms[0].orderCount, null);
  assert.equal(f.view([second]).rooms[0].ordersAt, null);
  f.data.orderAsOf = null;
  await f.at(opened + 640_000);
  assert.equal(f.view([second]).rooms[0].orderCount, 4);
  assert.equal(f.view([second]).rooms[0].ordersAt, f.data.at);
});

test('多抖音号按智擎项目和标准单元分场，定向溢价和素材不重复计入', async t => {
  const row = entry(1);
  row.awemes.push({awemeId: 'B2', name: '另一主播'});
  row.rooms.push({...newRoom(), roomId: id(502), anchorId: id(522), awemeId: 'B2', name: '另一主播'});
  row.detail.standard.push({id: id(801), projectId: id(801), name: '第二项目', awemeId: 'B2', spendFen: 910});
  row.spendFen = 2_000;
  const f = await fixture(t, [row], {});
  await f.center.tick();
  row.detail.standard[0].spendFen += 100;
  row.detail.standard[1].spendFen += 250;
  row.detail.marketing[0].spendFen += 50;
  row.detail.tasks[0].spendFen += 350;
  row.detail.materials[0].spendFen += 320;
  row.spendFen += 400;
  await f.at(opened + 30_000);
  const rooms = f.view([first]).rooms;
  assert.deepEqual(rooms.map(room => room.sessionSpendFen), [150, 250]);
  assert.ok(rooms.every(room => room.partial === false));
  row.detail.partial = true;
  row.detail.standard[0].spendFen += 150;
  await f.at(opened + 60_000);
  assert.equal(f.view([first]).rooms[0].sessionSpendFen, 150);
  assert.equal(f.view([first]).rooms[0].partial, true);
});

test('缺开播基线和中途新增账户只计可比差额，累计值回退后越过高点再累计', async t => {
  const a = entry(1), b = entry(2);
  a.rooms[0].startedAt -= 40_000;
  b.rooms[0].startedAt = a.rooms[0].startedAt;
  const f = await fixture(t, [a], {});
  await f.center.tick();
  assert.equal(f.view([first]).rooms[0].partial, true);
  assert.equal(f.view([first]).rooms[0].sessionSpendFen, null);
  a.spendFen = 1_350;
  await f.at(opened + 30_000);
  assert.equal(f.view([first]).rooms[0].sessionSpendFen, 350);
  a.spendFen = 1_100;
  f.data.rows.push(b);
  await f.at(opened + 60_000);
  assert.equal(f.view(accountIds).rooms[0].sessionSpendFen, 350);
  assert.equal(f.view(accountIds).rooms[0].partial, true);
  a.spendFen = 1_400;
  b.spendFen = 2_050;
  await f.at(opened + 90_000);
  const room = f.view(accountIds).rooms[0];
  assert.equal(room.sessionSpendFen, 450);
  assert.equal(room.partial, true);
  assert.equal(f.view([second]).rooms[0].sessionSpendFen, 50);
});

test('单户拒绝时隔离订阅和消费，复核确认撤户后清理，历史回执不能恢复已撤账户', async t => {
  const a = entry(1), b = entry(2);
  const f = await fixture(t, [a, b], {});
  await f.center.tick();
  f.center.watch('设备甲', accountIds, accountIds);
  f.data.rows = [a];
  await f.at(opened + 60_000);
  const reduced = f.view(accountIds);
  assert.deepEqual(reduced.accounts.map(row => row.accountId), [first]);
  assert.deepEqual(reduced.watch, [first]);
  assert.equal(reduced.rooms[0].orderCount, null);
  assert.equal(reduced.rooms[0].partial, true);
  assert.throws(() => f.center.refresh('设备甲', accountIds, [second]), {statusCode: 403});
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM td_center_point WHERE accountId=?').get(second).n, 0);
  const retained = () => ['watch', 'point', 'detail'].map(table =>
    f.db.prepare('SELECT * FROM td_center_' + table + ' WHERE accountId=?').all(first));
  const before = retained();
  assert.ok(before.every(rows => rows.length > 0));
  f.data.failed.set('detail/' + first, 403);
  f.center.invalidate({accountId: first, kind: 'standard', projectIds: [id(800)], taskIds: []});
  await f.center.tick();
  assert.deepEqual(f.view(accountIds).accounts, []);
  assert.deepEqual(f.view(accountIds).rooms, []);
  assert.deepEqual(f.view(accountIds).watch, []);
  assert.deepEqual(retained(), before);
  assert.throws(() => f.center.refresh('设备甲', accountIds, [first]), {statusCode: 403});
  f.data.failed.clear();
  f.data.rows = [b];
  b.spendFen = 30_000;
  await f.restart();
  await f.center.tick();
  const restored = f.view(accountIds);
  assert.deepEqual(retained(), [[], [], []]);
  assert.deepEqual(restored.watch, []);
  assert.equal(restored.accounts[0].accountId, second);
  assert.equal(restored.rooms[0].partial, true);
  assert.equal(restored.rooms[0].sessionSpendFen, null);
  f.data.failed.set('directory', 503);
  await f.at(opened + 120_000);
  assert.deepEqual(f.view(accountIds).accounts, []);
  assert.equal(f.center.health().directoryReady, false);
  assert.doesNotMatch(JSON.stringify(f.center.health()), /内部错误|合成账户/u);
  f.data.failed.clear();
  await f.at(opened + 124_999);
  assert.deepEqual(f.view(accountIds).accounts, []);
  await f.at(opened + 125_000);
  assert.equal(f.view(accountIds).accounts.length, 1);
});

test('成本接口异常与限流按退避时间重试，缺行按正常节奏，过期或漏报的在播状态不可见', async t => {
  const a = entry(1);
  const f = await fixture(t, [a], {withOrders: false});
  f.data.failed.set('costs', 503);
  await f.center.tick();
  assert.equal(f.view([first]).accounts[0].costFen, null);
  assert.equal(f.view([first]).rooms[0].orderCount, null);
  f.data.failed.clear();
  await f.at(opened + 4_999);
  assert.equal(f.calls('costs').length, 1);
  await f.at(opened + 5_000);
  assert.equal(f.view([first]).accounts[0].costFen, 1000);
  f.data.failed.set('detail/' + first, 429);
  await f.at(opened + 20_000);
  assert.equal(f.center.health().throttled, true);
  assert.equal(f.view([first]).accounts[0].detail, null);
  f.data.failed.clear();
  await f.at(opened + 49_999);
  assert.equal(f.calls('detail').length, 2);
  await f.at(opened + 50_000);
  assert.equal(f.calls('detail').length, 3);
  a.spendFen = null;
  a.rooms = [];
  await f.at(opened + 80_000);
  assert.deepEqual(f.view([first]).rooms, []);
  assert.equal(f.view([first]).accounts[0].costFen, null);
  assert.equal(f.view([first]).accounts[0].costAt, null);
  await f.at(opened + 90_000);
  assert.equal(f.calls('costs').length, 4);
  assert.equal(f.calls('orders').length, 0);
});

test('快照限额优先当前设备关注户，其他活跃户轮换展示并报告明细截断', {timeout: 30_000}, async t => {
  const rows = [entry(1), entry(2), entry(3), entry(4)];
  for (const row of rows) {
    row.detail.standard = Array.from({length: 3500}, (_, index) => ({
      id: id(10_000 + index), projectId: id(10_000 + index), awemeId: host,
      name: '合成数据'.repeat(70), enabled: true, spendFen: index,
    }));
  }
  const ids = rows.map(row => row.accountId);
  const f = await fixture(t, rows, {});
  const details = f.db.prepare('SELECT COUNT(*) AS n FROM td_center_detail');
  const deadline = performance.now() + 5_000;
  do {
    await f.center.tick();
  } while (details.get().n < ids.length && performance.now() < deadline);
  assert.equal(details.get().n, ids.length);
  assert.equal(f.calls('detail').length, ids.length);
  const initial = f.view(ids);
  assert.equal(initial.health.detailTruncated, true);
  const skipped = initial.accounts.find(row => !row.detail);
  assert.ok(skipped?.stale);
  f.center.watch('设备甲', ids, [skipped.accountId]);
  const own = f.view(ids);
  assert.equal(own.accounts.find(row => row.accountId === skipped.accountId).detail.standard.length, 3500);
  assert.equal(f.view([skipped.accountId]).health.detailTruncated, false);
  const other = f.center.snapshot('设备乙', ids);
  assert.equal(other.accounts.find(row => row.accountId === skipped.accountId).detail, null);
  f.data.at += 30_000;
  const rotated = f.center.snapshot('设备乙', ids);
  assert.equal(rotated.accounts.find(row => row.accountId === skipped.accountId).detail.standard.length, 3500);
});

test('概要不读取 SQLite 明细列，单户请求只返回授权目标，范围错误和越权分别拒绝', async t => {
  const a = entry(1), b = entry(2);
  b.detail.partial = true;
  const f = await fixture(t, [a, b], {});
  await f.center.tick();
  const {center, db, data} = f;
  const calls = data.calls.length;
  const full = f.view(accountIds);
  const projected = scope => center.snapshot('设备甲', accountIds, scope);
  let summary;
  if (db.setAuthorizer) {
    db.setAuthorizer((operation, table, field) => operation === constants.SQLITE_READ &&
      table === 'td_center_detail' && field === 'detail' ? constants.SQLITE_DENY : constants.SQLITE_OK);
    try { summary = projected('summary'); }
    finally { db.setAuthorizer(null); }
  } else summary = projected('summary');
  assert.equal(summary.health.detailTruncated, false);
  assert.equal(summary.asOf, full.asOf);
  assert.deepEqual(summary.rooms, full.rooms);
  assert.deepEqual(summary.accounts, full.accounts.map(row => ({...row, detail: null, detailOmitted: true})));
  assert.deepEqual(summary.accounts.map(row => row.detailPartial), [false, true]);
  assert.deepEqual(summary.accounts.map(row => row.stale), [false, true]);
  const selected = projected(second);
  assert.deepEqual(selected.accounts, [summary.accounts[0], full.accounts[1]]);
  assert.equal(selected.accounts[1].detailAt, opened);
  for (const invalid of ['SUMMARY', '', ' 1', first + ',' + second, 42, null]) {
    assert.throws(() => projected(invalid), {statusCode: 400});
  }
  assert.throws(() => center.snapshot('设备乙', [first], second), {statusCode: 403});
  assert.throws(() => center.snapshot('设备甲', [id(99)], id(99)), {statusCode: 403});
  assert.equal(data.calls.length, calls);
});

test('设备名只存摘要，撤销和缩户立即清理订阅，未执行的关注任务不影响独立 SPI 任务', async t => {
  const rows = [entry(1), entry(2), entry(3)];
  for (const row of rows) {
    row.rooms = [];
    row.spendFen = 0;
  }
  const f = await fixture(t, rows, {});
  await f.center.tick();
  assert.equal(f.calls('detail').length, 0);
  const all = rows.map(row => row.accountId);
  f.center.watch('设备甲', all, all);
  f.center.watch('设备乙', all, [second]);
  f.center.invalidate({accountId: id(3), kind: 'materials', projectIds: [], taskIds: []});
  const watched = () => f.db.prepare('SELECT device,accountId FROM td_center_watch ORDER BY accountId').all();
  assert.ok(watched().every(entry => /^[0-9a-f]{64}$/u.test(entry.device)));
  assert.throws(() => f.center.replaceGrants([{id: '设备甲', accountIds: [42]}]), {statusCode: 403});
  assert.equal(watched().length, 4);
  await f.restart();
  f.center.replaceGrants([{id: '设备甲', accountIds: [second]}]);
  assert.deepEqual(watched().map(row => row.accountId), [second]);
  await f.center.tick();
  assert.deepEqual(f.calls('detail').map(([id]) => id).sort(), [second, id(3)]);
  assert.deepEqual(f.view(all).watch, [second]);
  f.center.replaceGrants([]);
  await f.at(opened + 31_000);
  assert.equal(watched().length, 0);
  assert.equal(f.calls('detail').length, 2);
});

test('冷启动补齐关联账户前隐藏整房订单和未核实消耗，补齐后按设备权限恢复', async t => {
  const rows = Array.from({length: 8}, (_, index) => entry(index + 1));
  for (const row of rows.slice(1, 7)) {
    row.spendFen = 0;
    row.awemes = [];
    row.rooms = [];
  }
  rows[7].spendFen = 0;
  const f = await fixture(t, rows, {});
  await f.center.tick();
  assert.equal(f.calls('awemes').length, 4);
  const room = f.view([first]).rooms[0];
  assert.equal(room.orderCount, null);
  assert.equal(room.ordersAt, null);
  assert.equal(room.sessionSpendFen, null);
  assert.equal(room.partial, true);
  assert.equal(f.calls('orders').length, 0);
  rows[0].spendFen += 101;
  rows[7].spendFen += 202;
  await f.at(opened + 30_000);
  const full = f.view([first, id(8)]).rooms[0];
  assert.deepEqual(full.accountIds, [first, id(8)]);
  assert.equal(full.sessionSpendFen, 303);
  assert.equal(full.orderCount, 2);
  const limited = f.view([first]).rooms[0];
  assert.equal(limited.sessionSpendFen, 101);
  assert.equal(limited.orderCount, null);
  assert.equal(limited.partial, true);
});

test('订单有效期从上游观测时刻计算，五至十分钟内仍可用，重复回执不延长有效期', async t => {
  const row = entry(1);
  const start = midnight + 3_600_000;
  row.rooms[0].startedAt = start;
  const f = await fixture(t, [row], {});
  f.data.orderAsOf = start;
  await f.at(start);
  await f.at(start + 30_000);
  for (const elapsed of [300_000, 360_000, 599_999]) {
    await f.at(start + elapsed);
    const room = f.view([first]).rooms[0];
    assert.equal(room.ordersAt, start);
    assert.equal(room.orderCount, 2);
    assert.equal(room.partial, false);
  }
  assert.equal(f.calls('orders').length, 2);
  f.data.at = start + 600_000;
  const expired = f.view([first]).rooms[0];
  assert.equal(expired.ordersAt, null);
  assert.equal(expired.orderCount, null);
  assert.equal(expired.partial, true);
  f.data.orderAsOf = null;
  f.data.count = 3;
  await f.center.tick();
  const updated = f.view([first]).rooms[0];
  assert.equal(updated.orderCount, 3);
  assert.equal(updated.ordersAt, f.data.at);
  assert.equal(updated.partial, false);
  assert.equal(f.calls('orders').length, 3);
});

test('停止关注空闲户后过期明细从 SQLite 清除', async t => {
  const row = entry(1);
  row.spendFen = 0;
  row.rooms = [];
  const f = await fixture(t, [row], {});
  await f.center.tick();
  f.center.watch('设备甲', [first], [first]);
  await f.center.tick();
  const details = () => f.db.prepare('SELECT COUNT(*) AS n FROM td_center_detail').get().n;
  assert.equal(details(), 1);
  f.center.watch('设备甲', [first], []);
  await f.at(opened + 301_000);
  assert.equal(details(), 0);
  assert.equal(f.calls('detail').length, 1);
  const overview = f.center.snapshot('设备甲', [first], 'summary').accounts[0];
  assert.equal(overview.detailAt, null);
  assert.equal(overview.detailOmitted, false);
  assert.equal(overview.stale, true);
});

test('在途读取时关闭中心，重启后按原始长户号恢复待办，迟到回包不回写', {timeout: 5_000}, async t => {
  const row = entry(1);
  row.accountId = '12345678901234567890123456789012';
  const {accountId} = row;
  const f = await fixture(t, [row], {});
  const scope = [accountId];
  const previous = f.center;
  await previous.tick();
  previous.refresh('设备甲', scope, scope);
  f.data.paused = {key: 'detail/' + accountId, arrived: Promise.withResolvers(), release: Promise.withResolvers()};
  const collecting = previous.tick();
  await f.data.paused.arrived.promise;
  await f.restart();
  await collecting;
  assert.deepEqual(previous.snapshot('设备甲', scope).accounts, []);
  f.data.paused.release.resolve();
  await f.center.tick();
  const view = f.center.snapshot('设备甲', scope, accountId);
  assert.equal(view.accounts[0].accountId, accountId);
  assert.equal(view.accounts[0].detail.standard[0].id, id(800));
  assert.equal(view.accounts[0].stale, false);
  assert.equal(f.calls('detail').length, 3);
});

async function stores(t) {
  const folder = await mkdtemp(join(tmpdir(), 'orgbravo-store-'));
  const file = join(folder, 'accounts.sqlite');
  const db = new DatabaseSync(file);
  let other;
  t.after(async () => {
    other?.close();
    db.close();
    await rm(folder, {recursive: true, force: true});
  });
  db.exec('PRAGMA journal_mode=WAL');
  const store = createCenterStore(db);
  other = new DatabaseSync(file);
  const writer = createCenterStore(other);
  store.directory([entry(1), entry(2)], opened);
  return {db, store, writer};
}

test('同连接的只读账户列表复用冻结对象，采集调用独立可写，写入后立即重读', async t => {
  const {db, store, writer} = await stores(t);
  const [editable] = store.accounts();
  editable.data.awemes.rows.push(...entry(1).awemes);
  editable.data.rooms.rows.push({...newRoom(), orders: {count: 3}});
  store.save(editable, 0);
  const shared = store.snapshotAccounts();
  assert.equal(store.snapshotAccounts(), shared);
  assert.deepEqual(shared, writer.snapshotAccounts());
  assert.notEqual(shared, writer.snapshotAccounts());
  const [row] = shared;
  assert.throws(() => shared.pop(), TypeError);
  assert.throws(() => { row.name = '篡改'; }, TypeError);
  assert.throws(() => { row.data = {}; }, TypeError);
  assert.throws(() => { row.data.awemes.rows[0].awemeId = '篡改'; }, TypeError);
  assert.throws(() => { row.data.rooms.rows[0].orders.count = 9; }, TypeError);
  assert.throws(() => row.data.rooms.rows.splice(0), TypeError);
  const [one] = store.accounts(), [two] = store.accounts();
  assert.notEqual(one, two);
  assert.notEqual(one.data, two.data);
  assert.notEqual(one.data.rooms.rows, row.data.rooms.rows);
  one.data.rooms.rows[0].orders.count = 7;
  one.data.awemes.rows[0].name = '新昵称';
  assert.deepEqual(two, row);
  assert.equal(store.snapshotAccounts(), shared);
  store.save(one, 0);
  const updated = store.snapshotAccounts();
  assert.notEqual(updated, shared);
  assert.equal(updated[0].data.rooms.rows[0].orders.count, 7);
  assert.equal(row.data.rooms.rows[0].orders.count, 3);
  one.data.rooms.rows.length = 0;
  assert.equal(updated[0].data.rooms.rows.length, 1);
  db.prepare('UPDATE td_center_account SET name=? WHERE accountId=?').run('新名称', first);
  assert.equal(store.snapshotAccounts()[0].name, '新名称');
  store.replace('设备甲', new Set([first]));
  assert.equal(store.snapshotAccounts()[0].watched, 1);
  store.request(first, flags.rooms);
  assert.equal(store.snapshotAccounts()[0].pending, flags.rooms);
  assert.equal(store.snapshotAccounts()[0].revision, 1);
  store.revoke(first);
  assert.deepEqual(store.snapshotAccounts().map(item => item.accountId), [second]);
});

test('同一广告户仅在数据原文逐字相同时复用冻结数据，元数据完全按最新查询返回', async t => {
  const {db, store, writer} = await stores(t);
  const original = store.snapshotAccounts();
  const remote = writer.snapshotAccounts();
  assert.notEqual(original[0].data, original[1].data);
  assert.notEqual(remote[0].data, original[0].data);
  assert.deepEqual(original, remote);
  db.prepare('UPDATE td_center_account SET name=?, addedAt=? WHERE accountId=?').run('改名', opened + 1, first);
  store.request(first, flags.rooms);
  store.replace('设备甲', new Set([second]));
  const renewed = store.snapshotAccounts();
  assert.deepEqual(renewed, store.accounts());
  assert.equal(renewed, store.snapshotAccounts());
  assert.deepEqual(renewed.map(({name, addedAt, pending, revision, watched}) => [name, addedAt, pending, revision, watched]),
    [['改名', opened + 1, flags.rooms, 1, 0], ['合成账户2', opened, 0, 0, 1]]);
  for (const i of [0, 1]) {
    assert.notEqual(renewed[i], original[i]);
    assert.equal(renewed[i].data, original[i].data);
    assert.equal(renewed[i].data.awemes.rows, original[i].data.awemes.rows);
    assert.ok(Object.isFrozen(renewed[i]));
  }
  const [change] = writer.accounts();
  change.data.cost = {at: opened, value: 120};
  writer.save(change, 0);
  const firstUpdate = store.snapshotAccounts();
  assert.notEqual(firstUpdate[0].data, renewed[0].data);
  assert.notEqual(firstUpdate[0].data, writer.snapshotAccounts()[0].data);
  assert.equal(firstUpdate[1].data, renewed[1].data);
  assert.equal(firstUpdate[0].revision, renewed[0].revision);
  assert.equal(firstUpdate[0].data.cost.value, 120);
  change.data.cost.value = 121;
  writer.save(change, 0);
  const secondUpdate = store.snapshotAccounts();
  assert.equal(secondUpdate[0].revision, renewed[0].revision);
  assert.notEqual(secondUpdate[0].data, firstUpdate[0].data);
  assert.equal(secondUpdate[0].data.cost.value, 121);
  assert.equal(firstUpdate[0].data.cost.value, 120);
  assert.equal(secondUpdate[1].data, renewed[1].data);
  const write = db.prepare('UPDATE td_center_account SET data=? WHERE accountId=?');
  const text = JSON.stringify(change.data);
  write.run(' ' + text, first);
  const spaced = store.snapshotAccounts();
  write.run(text + ' ', first);
  const moved = store.snapshotAccounts();
  assert.deepEqual(moved, spaced);
  assert.notEqual(spaced[0].data, secondUpdate[0].data);
  assert.notEqual(moved[0].data, spaced[0].data);
  assert.equal(moved[1].data, original[1].data);
  assert.throws(() => { moved[0].data.cost.value = 9; }, TypeError);
  assert.deepEqual(moved, store.accounts());
  assert.deepEqual(Object.keys(moved[0]), Object.keys(store.accounts()[0]));
});

test('目录增删改变行序时按完整户号复用，撤销再恢复不得保留已删除项', async t => {
  const {db, store, writer} = await stores(t);
  const initial = store.snapshotAccounts();
  writer.directory([entry(3), entry(2), entry(0)], opened + 1);
  const moved = store.snapshotAccounts();
  assert.deepEqual(moved.map(row => row.accountId), [id(0), second, id(3)]);
  assert.equal(moved[1].data, initial[1].data);
  assert.notEqual(moved[0].data, initial[0].data);
  assert.notEqual(moved[2].data, initial[0].data);
  assert.notEqual(moved[0].data, moved[2].data);
  writer.revoke(id(0));
  const fewer = store.snapshotAccounts();
  assert.deepEqual(fewer.map(row => row.accountId), [second, id(3)]);
  assert.equal(fewer[0].data, moved[1].data);
  assert.equal(fewer[1].data, moved[2].data);
  store.directory([entry(1), entry(2)], opened + 2);
  const restored = store.snapshotAccounts();
  assert.deepEqual(restored.map(row => row.accountId), accountIds);
  assert.equal(restored[0].addedAt, opened + 2);
  assert.notEqual(restored[0].data, initial[0].data);
  assert.equal(restored[1].data, initial[1].data);
  writer.directory([], opened + 3);
  const empty = store.snapshotAccounts();
  assert.equal(store.snapshotAccounts(), empty);
  assert.deepEqual(empty, []);
  assert.ok(Object.isFrozen(empty));
  store.directory([entry(2)], opened + 4);
  assert.notEqual(store.snapshotAccounts()[0].data, restored[1].data);
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
});

test('中途解析失败不发布部分列表，恢复时核对全部原文且不沿用回滚行', async t => {
  const {db, store} = await stores(t);
  const initial = store.snapshotAccounts();
  const update = db.prepare('UPDATE td_center_account SET data=? WHERE accountId=?');
  const firstData = JSON.stringify({...initial[0].data, cost: {value: 100}});
  update.run(firstData, first);
  update.run('{"cost":', second);
  assert.throws(() => store.snapshotAccounts(), SyntaxError);
  assert.throws(() => store.snapshotAccounts(), SyntaxError);
  update.run(JSON.stringify(initial[1].data), second);
  const recovered = store.snapshotAccounts();
  assert.equal(recovered[0].data.cost.value, 100);
  assert.notEqual(recovered[1].data, initial[1].data);
  assert.deepEqual(recovered, store.accounts());
  db.exec('BEGIN');
  update.run(firstData.replace('100', '200'), first);
  const uncommitted = store.snapshotAccounts();
  assert.equal(uncommitted[0].data.cost.value, 200);
  assert.notEqual(uncommitted[1].data, recovered[1].data);
  assert.notEqual(uncommitted[1].data, store.snapshotAccounts()[1].data);
  db.exec('ROLLBACK');
  const rolled = store.snapshotAccounts();
  assert.deepEqual(rolled, recovered);
  assert.notEqual(rolled[1].data, uncommitted[1].data);
  assert.equal(rolled, store.snapshotAccounts());
});

test('双连接提交、回滚和嵌套保存点仅暴露各自可见的账户版本，事务读数不进入缓存', async t => {
  const {db, store, writer} = await stores(t);
  const initial = store.snapshotAccounts();
  assert.throws(() => store.atomic(() => {
    store.revoke(first);
    const uncommitted = store.snapshotAccounts();
    assert.deepEqual(uncommitted.map(row => row.accountId), [second]);
    assert.notEqual(uncommitted, store.snapshotAccounts());
    assert.deepEqual(writer.snapshotAccounts(), initial);
    assert.throws(() => store.atomic(() => {
      store.revoke(second);
      assert.deepEqual(store.snapshotAccounts(), []);
      throw new Error('回滚保存点');
    }), /回滚保存点/u);
    assert.deepEqual(store.snapshotAccounts(), uncommitted);
    throw new Error('回滚事务');
  }), /回滚事务/u);
  const restored = store.snapshotAccounts();
  assert.deepEqual(restored, initial);
  assert.equal(restored, store.snapshotAccounts());
  db.exec('BEGIN');
  const firstRead = store.snapshotAccounts();
  assert.notEqual(firstRead, restored);
  writer.atomic(() => {
    writer.replace('设备乙', new Set([second]));
    writer.request(second, flags.detail);
    writer.revoke(first);
  });
  assert.deepEqual(store.snapshotAccounts(), initial);
  db.exec('COMMIT');
  const committed = store.snapshotAccounts();
  assert.equal(committed, store.snapshotAccounts());
  assert.deepEqual(committed.map(({accountId, watched, pending}) => [accountId, watched, pending]),
    [[second, 1, flags.detail]]);
  assert.throws(() => writer.atomic(() => {
    writer.revoke(second);
    assert.deepEqual(writer.snapshotAccounts(), []);
    assert.deepEqual(store.snapshotAccounts(), committed);
    throw new Error('外部回滚');
  }), /外部回滚/u);
  assert.deepEqual(writer.snapshotAccounts(), committed);
  writer.revoke(second);
  assert.deepEqual(store.snapshotAccounts(), []);
  assert.deepEqual(initial.map(row => row.accountId), accountIds);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('中心读取按设备实时裁剪，可修改的响应相互独立，外部收回授权后下一次读取立即生效', async t => {
  const a = entry(1), b = entry(2);
  a.rooms[0].reportedSpendFen = 130;
  b.rooms[0].reportedSpendFen = 70;
  const f = await fixture(t, [a, b], {orderNames: names});
  await f.center.tick();
  f.center.watch('设备甲', accountIds, accountIds);
  f.center.watch('设备乙', [second], [second]);
  const all = () => f.center.snapshot('设备甲', accountIds);
  const one = () => f.center.snapshot('设备乙', [second], 'summary');
  const before = all(), limited = one();
  assert.equal(before.rooms[0].sessionSpendFen, 200);
  assert.equal(before.rooms[0].orderCount, 2);
  assert.equal(limited.rooms[0].sessionSpendFen, 70);
  assert.equal(limited.rooms[0].orderCount, null);
  assert.deepEqual(limited.watch, [second]);
  const changed = all();
  changed.accounts[1].awemes[0].name = '修改昵称';
  changed.accounts[1].awemes.pop();
  changed.accounts[1].detail.tasks[0].audience.cities.length = 0;
  changed.rooms[0].spendByAccount[1].fen = 0;
  changed.rooms[0].accountIds.pop();
  changed.watch.length = 0;
  changed.health.directory.accounts = 0;
  assert.deepEqual(all(), before);
  assert.deepEqual(one(), limited);
  assert.doesNotMatch(JSON.stringify(limited), new RegExp(first + '|合成账户1'));
  const peer = new DatabaseSync(f.file);
  try {
    const other = createCenterStore(peer);
    const [, updated] = other.accounts();
    updated.data.rooms.rows[0].reportedSpendFen = 80;
    other.save(updated, 0);
    assert.equal(one().rooms[0].sessionSpendFen, 80);
    assert.equal(all().rooms[0].sessionSpendFen, 210);
    other.atomic(() => other.revoke(second));
    const remaining = all();
    assert.deepEqual(remaining.accounts.map(row => row.accountId), [first]);
    assert.deepEqual(remaining.watch, [first]);
    assert.equal(remaining.rooms[0].orderCount, null);
    assert.equal(remaining.rooms[0].sessionSpendFen, 130);
    assert.equal(remaining.rooms[0].partial, true);
    assert.doesNotMatch(JSON.stringify(remaining), new RegExp(second + '|合成账户2'));
    assert.deepEqual(one().accounts, []);
    assert.deepEqual(one().rooms, []);
    assert.deepEqual(one().watch, []);
    assert.throws(() => f.center.snapshot('设备乙', [second], second), {statusCode: 403});
    f.data.at += freshMs + 1;
    assert.equal(all().health.directoryReady, false);
    assert.deepEqual(all().accounts, []);
  } finally {
    peer.close();
  }
});

test('同版场次分组冻结并按实例隔离，回拨、事务和外部提交后立即重建，设备可见范围逐次核验', async t => {
  const a = entry(1), b = entry(2);
  a.rooms[0].reportedSpendFen = 130;
  b.rooms[0].reportedSpendFen = 70;
  const f = await fixture(t, [a, b], {orderNames: names});
  const at = midnight + 60_000;
  await f.at(at);
  const calls = f.data.calls.length;
  const store = createCenterStore(f.db);
  const bind = createOrderBinding({orderNames: names, orderAnchorIds: undefined});
  const groups = createSnapshotGroups(names, bind);
  const read = time => groups(store.snapshotAccounts(), time);
  const original = read(at);
  assert.equal(read(at + 100), original);
  assert.equal(original[0].saved.count, 2);
  assert.throws(() => original.pop(), TypeError);
  assert.throws(() => original[0].entries.pop(), TypeError);
  assert.throws(() => { original[0].entries[0].account = null; }, TypeError);
  assert.throws(() => { original[0].query.name = '其他主播'; }, TypeError);
  assert.throws(() => { original[0].room.status = 'END'; }, TypeError);
  assert.throws(() => { original[0].saved.count = 9; }, TypeError);
  assert.throws(() => groups(store.accounts(), at), TypeError);
  const rolled = read(at + 50);
  assert.notEqual(rolled, original);
  assert.deepEqual(rolled, original);
  assert.equal(read(at + 51), rolled);
  const rebound = createSnapshotGroups(names, createOrderBinding({
    orderNames: names, orderAnchorIds: {[id(701)]: names[host]},
  }));
  const [other] = rebound(store.snapshotAccounts(), at + 51);
  assert.notEqual(other.key, rolled[0].key);
  assert.equal(other.saved, undefined);
  assert.equal(read(at + 52), rolled);

  assert.equal(f.view(accountIds).rooms[0].orderCount, 2);
  const restricted = f.view([second]);
  assert.deepEqual(restricted.rooms[0].accountIds, [second]);
  assert.equal(restricted.rooms[0].sessionSpendFen, 70);
  assert.equal(restricted.rooms[0].orderCount, null);
  assert.equal(restricted.rooms[0].costBasis, null);
  assert.deepEqual(f.view([]).rooms, []);
  assert.equal(f.view(accountIds).rooms[0].orderCount, 2);
  assert.throws(() => store.atomic(() => {
    store.revoke(second);
    const transient = read(at + 52);
    assert.notEqual(transient, read(at + 52));
    assert.equal(transient[0].entries.length, 1);
    assert.equal(f.view(accountIds).rooms[0].orderCount, null);
    throw new Error('回滚分户变更');
  }), /回滚分户变更/u);
  const restored = read(at + 52);
  assert.notEqual(restored, rolled);
  assert.deepEqual(restored, original);
  assert.equal(f.view(accountIds).rooms[0].orderCount, 2);
  const peer = new DatabaseSync(f.file);
  try {
    const writer = createCenterStore(peer);
    writer.atomic(() => writer.revoke(first));
    const current = read(at + 52);
    assert.notEqual(current, restored);
    assert.equal(current[0].entries.length, 1);
    assert.equal(current[0].saved, undefined);
    assert.deepEqual(f.view(accountIds).rooms[0].accountIds, [second]);
    assert.equal(f.view(accountIds).rooms[0].orderCount, null);
  } finally {
    peer.close();
  }
  assert.equal(f.data.calls.length, calls);
});

test('同版分组在抖音号、房间与场次的到期毫秒和未来观测生效时重建，跨北京午夜清除旧在播', async t => {
  const f = await fixture(t, [entry(1)], {orderNames: names});
  const at = midnight + 3_600_000, boundary = at + 1000;
  await f.at(at);
  const calls = f.data.calls.length;
  const store = createCenterStore(f.db);
  const [original] = store.accounts();
  const groups = createSnapshotGroups(names, createOrderBinding({orderNames: names, orderAnchorIds: undefined}));
  function inspect(time, expected) {
    f.data.at = time;
    const accounts = store.snapshotAccounts();
    const result = groups(accounts, time);
    assert.deepEqual(result, roomGroups(store.accounts(), time, names));
    const view = f.view([first]).rooms;
    assert.equal(view.length, expected === '隐藏' ? 0 : 1);
    if (view.length) assert.equal(view[0].orderCount, expected === '完整' ? 2 : null);
    return result;
  }
  for (const [source, ttl] of [['awemes', 30 * 60_000], ['rooms', freshMs], ['observedAt', freshMs]]) {
    const missing = source === 'rooms' ? '缺单' : '隐藏';
    for (const future of [false, true]) {
      const row = structuredClone(original);
      const stamp = future ? boundary : boundary - ttl;
      if (source === 'observedAt') row.data.rooms.rows[0].observedAt = stamp;
      else row.data[source].at = stamp;
      store.save(row, 0);
      const before = future ? missing : '完整', after = future ? '完整' : missing;
      const prior = inspect(at, before);
      assert.equal(inspect(boundary - 1, before), prior);
      const current = inspect(boundary, after);
      assert.notEqual(current, prior);
      assert.equal(inspect(boundary + 1, after), current);
      assert.notEqual(inspect(boundary - 1, before), current);
    }
  }
  const closed = structuredClone(original);
  Object.assign(closed.data.rooms.rows[0], {status: 'END', endedAt: at, observedAt: boundary});
  store.save(closed, 0);
  const hidden = inspect(at, '隐藏');
  assert.equal(inspect(boundary - 1, '隐藏'), hidden);
  const ended = inspect(boundary, '缺单');
  assert.equal(ended[0].room.status, 'END');
  assert.notEqual(ended, hidden);
  assert.equal(f.data.calls.length, calls);
  const previous = await fixture(t, [entry(1)], {orderNames: names});
  await previous.center.tick();
  const priorCalls = previous.data.calls.length;
  previous.data.at = midnight - 1;
  assert.equal(previous.view([first]).rooms[0].orderCount, 2);
  previous.data.at = midnight;
  assert.equal(previous.view([first]).health.directoryReady, true);
  assert.deepEqual(previous.view([first]).rooms, []);
  previous.data.at = midnight - 1;
  assert.equal(previous.view([first]).rooms[0].orderCount, 2);
  assert.equal(previous.data.calls.length, priorCalls);
});

test('复用只读分组时独立核验历史消耗样本和订单时效，订单写回使用可写账户', async t => {
  const a = entry(1);
  a.rooms[0].reportedSpendFen = 130;
  const f = await fixture(t, [a], {orderNames: names});
  const at = midnight + 3_600_000, cutoff = at - freshMs + 1000;
  await f.at(at);
  const calls = f.data.calls.length;
  const store = createCenterStore(f.db);
  const groups = createSnapshotGroups(names, createOrderBinding({orderNames: names, orderAnchorIds: undefined}));
  const initial = groups(store.snapshotAccounts(), at);
  const [editable] = store.accounts();
  editable.data.rooms.at = cutoff;
  editable.data.rooms.rows[0].observedAt = cutoff;
  const writable = roomGroups([editable], at, names);
  const samples = orderSamples(writable[0], at);
  assert.equal(samples.through, cutoff);
  saveOrders(store, writable, {asOf: at, partial: false, rows: [{...writable[0].query, partial: false, count: 2,
    basis: {through: cutoff, count: 1}}]}, at, [samples]);
  assert.equal(initial[0].saved.basis, undefined);
  editable.data.rooms.at = at;
  Object.assign(editable.data.rooms.rows[0], {observedAt: at, reportedSpendFen: 180});
  store.save(editable, 0);
  const read = time => {
    f.data.at = time;
    return f.view([first]).rooms[0];
  };
  const current = groups(store.snapshotAccounts(), at);
  assert.notEqual(current, initial);
  assert.deepEqual(read(at + 999).costBasis,
    {firstAt: cutoff, through: cutoff, spendFen: 130, orderCount: 1, unmatchedSpendFen: 50});
  assert.equal(read(at + 1000).costBasis, null);
  assert.equal(read(at + 1000).orderCount, 2);
  assert.equal(groups(store.snapshotAccounts(), at + 1000), current);
  const orders = editable.data.rooms.rows[0].orders;
  orders.asOf = at - 600_000 + 2000;
  store.save(editable, 0);
  const delayed = groups(store.snapshotAccounts(), at + 1000);
  assert.equal(read(at + 1999).orderCount, 2);
  assert.equal(read(at + 2000).orderCount, null);
  assert.equal(groups(store.snapshotAccounts(), at + 2000), delayed);
  assert.equal(f.data.calls.length, calls);
});

test('版本探测被 SQLite 拒绝时逐次读取，恢复探测后再次复用已验证的行', async t => {
  const {db, store, writer} = await stores(t);
  if (!db.setAuthorizer) return t.skip('本机 SQLite 接口未提供授权回调');
  let blocked = 0;
  db.setAuthorizer((operation, name) => {
    if (operation === constants.SQLITE_PRAGMA && name === 'data_version') {
      blocked++;
      return constants.SQLITE_DENY;
    }
    return constants.SQLITE_OK;
  });
  try {
    const firstRead = store.snapshotAccounts();
    assert.deepEqual(firstRead, store.accounts());
    assert.notEqual(firstRead, store.snapshotAccounts());
    writer.revoke(first);
    assert.deepEqual(store.snapshotAccounts().map(row => row.accountId), [second]);
    assert.ok(blocked >= 3);
  } finally {
    db.setAuthorizer(null);
  }
  const recovered = store.snapshotAccounts();
  assert.equal(store.snapshotAccounts(), recovered);
  assert.deepEqual(recovered.map(row => row.accountId), [second]);
});

test('版本检查和账户列表读取之间发生外部撤权时重新查询，下一次再建立缓存', async t => {
  const {db, store, writer} = await stores(t);
  if (!db.setAuthorizer) return t.skip('本机 SQLite 接口未提供授权回调');
  const prior = store.snapshotAccounts();
  store.request(second, flags.cost);
  db.exec('CREATE INDEX td_center_revision ON td_center_account(revision)');
  let revoked = false;
  db.setAuthorizer((operation, name) => {
    if (!revoked && operation === constants.SQLITE_READ && name === 'td_center_account') {
      revoked = true;
      writer.atomic(() => writer.revoke(first));
    }
    return constants.SQLITE_OK;
  });
  let read;
  try {
    read = store.snapshotAccounts();
  } finally {
    db.setAuthorizer(null);
  }
  assert.equal(revoked, true);
  assert.deepEqual(read.map(row => row.accountId), [second]);
  assert.equal(read[0].pending, flags.cost);
  assert.notEqual(read[0].data, prior[1].data);
  const current = store.snapshotAccounts();
  assert.notEqual(read, current);
  assert.notEqual(read[0].data, current[0].data);
  assert.deepEqual(current, read);
  assert.equal(store.snapshotAccounts(), current);
});

test('两千户及一百个在播场次连续二十次读取复用同一代数据，采集端仍逐次取得可写行', async t => {
  const {store} = await stores(t);
  const directory = Array.from({length: 2000}, (_, index) => ({accountId: id(index), name: '合成户' + index}));
  store.directory(directory, opened);
  store.atomic(() => {
    for (const [i, row] of store.accounts().entries()) {
      const awemeId = 'td_' + i, name = '合成主播' + i;
      row.data.cost = {at: opened, value: i < 100 ? i + 1 : 0};
      row.data.awemes = {at: opened, rows: [{awemeId, name}]};
      row.data.rooms = {at: opened, rows: i < 100 ? [{...newRoom(), roomId: id(i + 3000),
        anchorId: id(i + 5000), awemeId, name, observedAt: opened, reportedSpendFen: i + 1}] : []};
      store.save(row, 0);
    }
  });
  const measure = (read, shared) => {
    const started = performance.now();
    const firstRead = read();
    assert.equal(firstRead.length, 2000);
    assert.equal(firstRead.filter(row => row.data.rooms.rows.length).length, 100);
    for (let i = 1; i < 20; i++) {
      const rows = read();
      assert.equal(rows.length, 2000);
      assert.equal(rows === firstRead, shared);
      assert.equal(rows[i].data === firstRead[i].data, shared);
    }
    return Math.round((performance.now() - started) * 10) / 10;
  };
  const independent = measure(store.accounts, false);
  const shared = measure(store.snapshotAccounts, true);
  assert.deepEqual(store.snapshotAccounts(), store.accounts());
  const rows = store.snapshotAccounts();
  const bind = createOrderBinding({orderNames: undefined, orderAnchorIds: undefined});
  const read = createSnapshotGroups(undefined, bind);
  function measureGroups(group, reuse) {
    const started = performance.now();
    const initial = group(rows, opened);
    assert.equal(initial.length, 100);
    for (let i = 1; i < 20; i++) {
      const current = group(rows, opened + i);
      assert.equal(current.length, 100);
      assert.equal(current === initial, reuse);
    }
    return Math.round((performance.now() - started) * 10) / 10;
  }
  const regrouped = measureGroups((accounts, at) => roomGroups(accounts, at, undefined, bind), false);
  const reused = measureGroups(read, true);
  assert.deepEqual(read(rows, opened + 20), roomGroups(rows, opened + 20, undefined, bind));
  const edited = store.accounts();
  let latest = rows, elapsed = 0;
  for (let cycle = 0; cycle < 20; cycle++) {
    const start = 4 * cycle;
    store.atomic(() => {
      for (const row of edited.slice(start, start + 4)) {
        row.data.rooms.rows[0].reportedSpendFen++;
        store.save(row, 0);
      }
    });
    const before = performance.now();
    const next = store.snapshotAccounts();
    elapsed += performance.now() - before;
    assert.equal(next.length, 2000);
    assert.notEqual(next, latest);
    assert.ok(Object.isFrozen(next));
    assert.equal(next, store.snapshotAccounts());
    const writable = store.accounts();
    for (let i = 0; i < next.length; i++) {
      const unchanged = i < start || i >= start + 4;
      assert.equal(next[i].accountId, id(i));
      assert.ok(Object.isFrozen(next[i]));
      assert.equal(next[i] === latest[i], unchanged);
      assert.equal(next[i].data === latest[i].data, unchanged);
      assert.notEqual(writable[i], edited[i]);
      assert.notEqual(writable[i].data, next[i].data);
      assert.ok(!Object.isFrozen(writable[i]));
    }
    assert.equal(latest[start].data.rooms.rows[0].reportedSpendFen, start + 1);
    assert.equal(next[start].data.rooms.rows[0].reportedSpendFen, start + 2);
    assert.ok(Object.isFrozen(next[start].data.rooms.rows[0]));
    latest = next;
  }
  assert.deepEqual(latest, store.accounts());
  t.diagnostic(JSON.stringify({账户: 2000, 在播场次: 100, 连续读取: 20,
    逐次读取毫秒: independent, 首次读取及复用毫秒: shared,
    每轮更新户数: 4, 每轮复用户数: 1996, 局部写入后读取总毫秒: Math.round(elapsed * 10) / 10,
    逐次分组毫秒: regrouped, 首次分组及复用毫秒: reused}));
});
