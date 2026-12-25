import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer as createHttp} from 'node:http';
import {createServer as createUnix} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {updateAccount} from '../src/orgbravo/center.mjs';
import {dueOrders, roomGroups, roomRows, saveOrders, visibleRooms} from '../src/orgbravo/center-rooms.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {readRooms, selectRoomWindow} from '../src/orgbravo/ocean-live.mjs';
import {createOceanTransport} from '../src/orgbravo/ocean-transport.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';

const day = '2026-12-12';
const first = '8999999000000000001';
const second = '8999999000000000002';
const identities = ['a.a', 'a-a', 'A.a', '00123', 'A.a_1'].map((awemeId, i) => ({awemeId, name: '授权名' + i}));
const ids = identities.map(row => row.awemeId);
const roomId = index => String(9223372036854700000n + BigInt(index));
const anchorId = index => String(9223372036854710000n + BigInt(index));

function live(host, index) {
  return {
    room_id: JSON.rawJSON(roomId(index)), anchor_id: JSON.rawJSON(anchorId(host)), room_status: 'LIVING',
    room_create_time: '2026-12-11 23:58:00', anchor_nick: '主播' + host + '(ID:' + ids[host] + ')',
  };
}

async function reportServer(t, endDay = day) {
  const directory = await mkdtemp(join(tmpdir(), 'trl-'));
  const socketPath = join(directory, 'r.sock');
  const token = randomBytes(32).toString('hex');
  const db = new DatabaseSync(join(directory, 'report.sqlite'));
  db.exec('CREATE TABLE rooms(account TEXT, aweme TEXT, row TEXT) STRICT');
  const insert = db.prepare('INSERT INTO rooms VALUES(?,?,?)');
  const select = db.prepare(`SELECT row FROM rooms WHERE account=? AND aweme IN (SELECT value FROM json_each(?))
    AND (?=0 OR CAST(json_extract(row, '$.fields.std_ad_cost_amount_td') AS REAL) IS NOT 0) ORDER BY rowid`);
  const calls = [], failures = [];
  const broker = createUnix(socket => {
    socket.on('error', error => failures.push(error));
    socket.end(JSON.stringify({app_id: appId, access_token: token, access_token_expires_at: Date.now() + 60_000}));
  });
  const result = {code: 0, status: 200, singleOnly: false};
  const http = createHttp((request, response) => {
    try {
      const {pathname, searchParams: params} = new URL(request.url, 'http://127.0.0.1');
      assert.equal(request.method, 'GET');
      assert.equal(pathname, '/open_api/' + oceanPaths.rooms);
      assert.ok(request.headers['access-token'] === token);
      const account = params.get('advertiser_id');
      const {aweme_ids: handles} = JSON.parse(params.get('filtering'));
      const page = Number(params.get('page'));
      assert.equal(params.get('page_size'), '50');
      assert.equal(params.get('start_time'), '2026-12-10 00:00:00');
      assert.equal(params.get('end_time'), endDay + ' 23:59:59');
      const filtered = params.has('fields');
      if (filtered) assert.deepEqual(JSON.parse(params.get('fields')), ['std_ad_cost_amount_td']);
      calls.push({account, handles, page, ...(filtered && {filtered})});
      const rows = select.all(account, JSON.stringify(handles), Number(filtered));
      const list = rows.slice((page - 1) * 50, page * 50).map(({row}) => row);
      const page_info = {page, page_size: 50, total_page: Math.ceil(rows.length / 50), total_number: rows.length};
      const {status, code} = result.singleOnly && handles.length > 1 ? {status: 200, code: 0} : result;
      response.writeHead(status, {'Content-Type': 'application/json'});
      response.end(`{"code":${code},"data":{"list":[${list.join(',')}],"page_info":${JSON.stringify(page_info)}}}`);
    } catch (error) {
      failures.push(error);
      response.destroy();
    }
  });
  t.after(async () => {
    http.closeAllConnections();
    await Promise.all([http, broker].map(server => new Promise(resolve => server.close(resolve))));
    db.close();
    await rm(directory, {recursive: true, force: true});
    assert.deepEqual(failures, []);
  });
  broker.listen(socketPath);
  await once(broker, 'listening');
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const get = createOceanTransport({socketPath, appId, root: 'http://127.0.0.1:' + http.address().port + '/open_api/',
    apiTimeoutMs: 3000, grantTimeoutMs: 1000, maxResponseBytes: 1024 * 1024});
  return {
    add: (account, host, row) => insert.run(account, ids[host], JSON.stringify(row)),
    clear: () => db.exec('DELETE FROM rooms'),
    read: (account, hosts) => readRooms(get, account, hosts, day),
    get, calls, result,
  };
}

test('指定 fields 会剔除零消耗场次，默认查询保留零消耗关联户和整场订单', async t => {
  const {add, get, read, calls} = await reportServer(t);
  const hosts = identities.slice(0, 2);
  const handles = ids.slice(0, 2);
  const at = Date.parse('2026-12-12T00:05:00+08:00');
  const room = {...live(0, 0), room_create_time: '2026-12-12 00:01:00'};
  add(first, 0, {...room, fields: {std_ad_cost_amount_td: 3.14}});
  for (let i = 1; i <= 4; i++) {
    add(second, 0, {...live(0, i), room_status: 'END', room_create_time: '2026-12-11 0' + i + ':00:00',
      room_finish_time: '2026-12-11 0' + i + ':30:00', fields: {std_ad_cost_amount_td: 0}});
  }
  add(second, 0, {...room, fields: {std_ad_cost_amount_td: 0}});
  const query = {advertiser_id: second, filtering: {aweme_ids: handles}, page: 1, page_size: 50,
    start_time: '2026-12-10 00:00:00', end_time: '2026-12-12 23:59:59'};
  const filtered = await get(oceanPaths.rooms, {...query, fields: ['std_ad_cost_amount_td']});
  assert.deepEqual(filtered.list, []);
  const full = await get(oceanPaths.rooms, query);
  assert.deepEqual(full.list.map(row => row.fields.std_ad_cost_amount_td), ['0', '0', '0', '0', '0']);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  store.directory([{accountId: first, name: '甲'}, {accountId: second, name: '乙'}], at);
  for (const account of store.accounts()) {
    const rows = await read(account.accountId, hosts);
    assert.deepEqual(rows.map(row => [row.roomId, row.reportedSpendFen]),
      [[roomId(0), account.accountId === first ? 314 : 0]]);
    account.data.awemes = {at, rows: hosts};
    account.data.rooms = {at, day, rows: roomRows(rows, account, at)};
    store.save(account, 0);
  }
  assert.deepEqual(calls, [
    {account: second, handles, page: 1, filtered: true}, {account: second, handles, page: 1},
    {account: first, handles, page: 1}, {account: second, handles, page: 1},
  ]);
  const names = {[ids[0]]: '合成姓名'};
  const groups = () => roomGroups(store.accounts(), at, names);
  const due = dueOrders(groups(), at);
  const order = {name: names[ids[0]], from: Date.parse('2026-12-12T00:01:00+08:00'), to: null};
  assert.deepEqual(due.map(group => group.query), [order]);
  saveOrders(store, due, {asOf: at, partial: false, rows: [{...order, count: 7, partial: false}]}, at);
  const all = visibleRooms(store, groups(), new Set([first, second]), names, at, true);
  assert.equal(all.length, 1);
  assert.deepEqual(all[0].accountIds, [first, second]);
  assert.equal(all[0].sessionSpendFen, 314);
  assert.equal(all[0].orderCount, 7);
  assert.equal(all[0].partial, false);
  const limited = visibleRooms(store, groups(), new Set([second]), names, at, true);
  assert.equal(limited[0].sessionSpendFen, 0);
  assert.equal(limited[0].orderCount, null);
});

test('同户每批至多四个抖音号，按完整标识归属，跨日同房分户保留消耗，旧数据保留缺失', async t => {
  const {add, read, calls} = await reportServer(t);
  add(first, 3, {...live(3, 3), anchor_nick: '数字号（ID：00123）', fields: {std_ad_cost_amount_td: '0'}});
  add(first, 2, {...live(2, 2), aweme_id: ids[2], fields: {std_ad_cost_amount_td: null}});
  add(first, 1, {...live(1, 1), anchor_nick: null, aweme_id: ids[1]});
  add(first, 0, {...live(0, 0), fields: {std_ad_cost_amount_td: JSON.rawJSON('70368744177664.04')}});
  add(first, 4, {...live(4, 4), fields: {std_ad_cost_amount_td: '1e-2'}});
  add(second, 0, {...live(0, 0), fields: {std_ad_cost_amount_td: 9.87}});
  assert.deepEqual(await read(first, []), []);
  const rows = await read(first, identities);
  const other = await read(second, identities.slice(0, 2));
  assert.deepEqual(calls, [
    {account: first, handles: ids.slice(0, 4), page: 1},
    {account: first, handles: ids.slice(4), page: 1},
    {account: second, handles: ids.slice(0, 2), page: 1},
  ]);
  assert.deepEqual(rows, identities.map(({awemeId}, index) => ({
    roomId: roomId(index), awemeId, anchorId: anchorId(index), status: 'LIVING',
    name: ['主播0', '授权名1', '主播2', '数字号', '主播4'][index],
    startedAt: Date.parse('2026-12-11T23:58:00+08:00'), endedAt: null,
    ...[{reportedSpendFen: 7036874417766404}, {}, {}, {reportedSpendFen: 0}, {reportedSpendFen: 1}][index],
  })));
  assert.deepEqual(other, [{...rows[0], reportedSpendFen: 987}]);
});

test('同户多场分页按房间去重，前后两场分别计费，金额冲突时拒绝返回', async t => {
  const {add, read, calls} = await reportServer(t);
  const earlier = {...live(0, 0), room_status: 'END', room_finish_time: '2026-12-12 00:01:00',
    fields: {std_ad_cost_amount_td: '5.56'}};
  add(first, 0, earlier);
  for (let index = 1; index < 50; index++) {
    add(first, 1, {...live(1, index), room_status: 'END', room_create_time: '2026-12-10 12:00:00',
      room_finish_time: '2026-12-10 13:00:00', fields: {std_ad_cost_amount_td: '88.88'}});
  }
  add(first, 0, earlier);
  add(first, 0, {...live(0, 50), room_create_time: '2026-12-12 00:02:00', fields: {std_ad_cost_amount_td: 1.09}});
  const hosts = identities.slice(0, 2);
  const rows = await read(first, hosts);
  assert.deepEqual(rows.map(row => [row.roomId, row.reportedSpendFen]), [[roomId(0), 556], [roomId(50), 109]]);
  assert.deepEqual(calls, [1, 2].map(page => ({account: first, handles: ids.slice(0, 2), page})));
  add(first, 0, {...earlier, fields: {std_ad_cost_amount_td: '5.57'}});
  await assert.rejects(read(first, hosts), /直播房间.*消耗/u);
  assert.equal(calls.length, 4);
});

test('两户同房从直播报表写入中心 SQLite，重复行只计一次，设备仅汇总授权户的金额', async t => {
  const {add, read} = await reportServer(t);
  const hosts = identities.slice(0, 2);
  const at = Date.parse('2026-12-12T00:05:00+08:00');
  const row = {...live(0, 0), fields: {std_ad_cost_amount_td: '3.14'}};
  add(first, 0, row);
  add(first, 0, row);
  add(second, 0, {...row, fields: {std_ad_cost_amount_td: '2.71'}});
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  store.directory([{accountId: first, name: '甲'}, {accountId: second, name: '乙'}], at);
  for (const account of store.accounts()) {
    const rows = await read(account.accountId, hosts);
    account.data.awemes = {at, rows: hosts};
    account.data.rooms = {at, day, rows: roomRows(rows, account, at)};
    store.save(account, 0);
  }
  const groups = roomGroups(store.accounts(), at, {});
  for (const [allowed, spend] of [[[first, second], 585], [[first], 314], [[second], 271]]) {
    const rooms = visibleRooms(store, groups, new Set(allowed), {}, at, false);
    assert.equal(rooms.length, 1);
    assert.deepEqual(rooms[0].accountIds, allowed);
    assert.equal(rooms[0].sessionSpendFen, spend);
    assert.equal(Object.hasOwn(rooms[0], 'reportedSpendFen'), false);
  }
});

test('任一行缺少可核对的抖音号时，整批逐号重查，单号仍须核对昵称后缀和明示抖音号', async t => {
  const {add, read, calls, clear} = await reportServer(t);
  const hosts = identities.slice(0, 2);
  add(first, 0, {...live(0, 0), fields: {std_ad_cost_amount_td: 1.5}});
  add(first, 1, {...live(1, 1), anchor_nick: '主播(ID:a.a) 活动中', fields: {std_ad_cost_amount_td: '1.23'}});
  const rows = await read(first, hosts);
  assert.deepEqual(rows.map(row => [row.awemeId, row.reportedSpendFen]), [[ids[0], 150], [ids[1], 123]]);
  assert.deepEqual(calls.map(call => call.handles), [ids.slice(0, 2), [ids[0]], [ids[1]]]);
  for (const mismatch of [live(1, 0), {...live(0, 0), aweme_id: ids[1]}]) {
    clear();
    add(first, 0, mismatch);
    await assert.rejects(read(first, hosts.slice(0, 1)), /范围外的抖音号/u);
  }
  assert.equal(calls.length, 5);
});

test('同户先查官方关联号，手选未关联号只采纳明示抖音号或完整昵称后缀', async t => {
  const {add, read, calls} = await reportServer(t);
  const manual = {...identities[1], name: null, manual: true};
  add(first, 0, {...live(0, 0), anchor_nick: null});
  add(first, 1, {...live(1, 1), anchor_nick: '主播(ID:' + ids[1] + ') 活动中'});
  assert.deepEqual(await read(first, [manual]), []);
  add(first, 1, {...live(1, 2), anchor_nick: null, aweme_id: ids[1], fields: {std_ad_cost_amount_td: '1.35'}});
  add(first, 1, {...live(1, 3), anchor_nick: '手选主播（ID：' + ids[1] + '）'});
  const rows = await read(first, [manual, identities[0]]);
  assert.equal(Object.hasOwn(rows, 'failedManualAwemeIds'), false);
  assert.deepEqual(rows.map(row => [row.roomId, row.awemeId, row.name, row.reportedSpendFen]), [
    [roomId(0), ids[0], identities[0].name, undefined], [roomId(2), ids[1], null, 135],
    [roomId(3), ids[1], '手选主播', undefined],
  ]);
  assert.deepEqual(calls.map(call => call.handles), [[ids[1]], [ids[0]], [ids[1]]]);
});

test('手选场次串号、串户、房间或主播冲突均不覆盖同户官方关联场次，撤权和限流仍中止', async t => {
  const {add, read, clear, result} = await reportServer(t);
  const manual = {...identities[1], manual: true};
  const hosts = [manual, identities[0], identities[2]];
  add(first, 0, live(0, 0));
  const linked = await read(first, hosts.slice(1));
  for (const row of [
    {...live(1, 1), aweme_id: ids[0]}, {...live(1, 1), advertiser_id: second}, live(1, 0),
    {...live(1, 1), anchor_id: JSON.rawJSON(anchorId(0))}, {...live(1, 1), fields: {std_ad_cost_amount_td: '-1'}},
  ]) {
    clear();
    add(first, 0, live(0, 0));
    add(first, 1, row);
    assert.deepEqual(await read(first, hosts), linked);
  }
  result.singleOnly = true;
  result.code = 40000;
  const rejected = await read(first, hosts);
  assert.deepEqual(rejected, linked);
  assert.deepEqual(rejected.failedManualAwemeIds, [ids[1]]);
  result.code = 0;
  result.status = 503;
  const unavailable = await read(first, hosts);
  assert.deepEqual(unavailable, linked);
  assert.deepEqual(unavailable.failedManualAwemeIds, [ids[1]]);
  await assert.rejects(read(first, [manual]), {kind: 'http', code: 503});
  result.status = 200;
  clear();
  add(first, 0, live(0, 0));
  const empty = await read(first, hosts);
  assert.deepEqual(empty, linked);
  assert.equal(Object.hasOwn(empty, 'failedManualAwemeIds'), false);
  for (const code of [40103, 40130]) {
    result.code = code;
    await assert.rejects(read(first, hosts), {kind: 'business', code});
  }
});

test('同户手选查询失败只阻断其订单主播，成功读回空场后恢复核单', async t => {
  const {add, read, result} = await reportServer(t);
  const hosts = [identities[0], {...identities[1], manual: true}, identities[2]];
  const at = Date.parse(day + 'T00:01:00+08:00');
  const names = {[ids[0]]: '同一主播', [ids[1]]: '同一主播', [ids[2]]: '独立主播'};
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  store.directory([{accountId: first, name: null}], at);
  const selectedAwemes = new Set(ids.slice(0, 3)), manualAwemeIds = new Set([ids[1]]);
  const account = () => ({...store.accounts()[0], selectedAwemes, manualAwemeIds});
  const row = account();
  updateAccount(store, row, 'awemes', [identities[0], identities[2]], at, day, true);
  store.save(row, 0);
  for (const index of [0, 2]) add(first, index, {...live(index, index), fields: {std_ad_cost_amount_td: '1.00'}});
  result.singleOnly = true;
  for (const [stamp, status, expected] of [[at, 503, [ids[2]]], [at + 20_000, 200, [ids[0], ids[2]]]]) {
    result.status = status;
    const current = account();
    updateAccount(store, current, 'rooms', await read(first, hosts), stamp, day, true);
    store.save(current, 0);
    const saved = account();
    assert.deepEqual(saved.data.rooms.failedManualAwemeIds, status === 503 ? [ids[1]] : undefined);
    const groups = roomGroups([saved], stamp, names);
    assert.deepEqual(groups.map(group => group.room.awemeId), [ids[0], ids[2]]);
    assert.deepEqual(dueOrders(groups, stamp).map(group => group.room.awemeId), expected);
  }
});

test('合并读取拒绝跨户、跨批次、互相矛盾的身份和无法精确到分的消耗', async t => {
  const {add, read, calls, clear} = await reportServer(t);
  const base = live(0, 0);
  for (const [extra, reason] of [
    [{...base, advertiser_id: second}, /范围外的广告户/u],
    [live(4, 4), /范围外的抖音号/u],
    [{...base, aweme_id: ids[1]}, /范围外的抖音号/u],
    [{...live(1, 1), anchor_id: base.anchor_id}, /无法唯一对应/u],
    [{...live(0, 1), anchor_id: anchorId(1)}, /无法唯一对应/u],
    [live(1, 0), /直播房间/u],
    [{...base, anchor_nick: null, room_status: 'UNKNOWN'}, /无效状态/u],
    [{...base, fields: {std_ad_cost_amount_td: JSON.rawJSON('1.10000000000000001')}}, /换算为分/u],
    [{...base, fields: {std_ad_cost_amount_td: '-1.00'}}, /金额格式/u],
  ]) {
    clear();
    add(first, 0, base);
    add(first, 1, extra);
    const before = calls.length;
    await assert.rejects(read(first, identities), reason);
    assert.equal(calls.length, before + 1);
  }
});

test('无场次的空页不拆分，身份缺失触发逐号查询后遇到限流立即中止', async t => {
  const {read, add, calls, result} = await reportServer(t);
  const hosts = identities.slice(0, 4);
  assert.deepEqual(await read(first, hosts), []);
  add(first, 2, {...live(2, 0), anchor_nick: '名称相同'});
  result.singleOnly = true;
  result.status = 429;
  await assert.rejects(read(first, hosts), {kind: 'http', statusCode: 429});
  assert.deepEqual(calls.map(call => call.handles), [ids.slice(0, 4), ids.slice(0, 4), [ids[0]]]);
});

test('业务限流、授权失效、服务异常和 HTTP 错误不拆分重试，单号参数错误不再重试', async t => {
  const {read, calls, result} = await reportServer(t);
  for (const [status, code] of [[200, 40100], [200, 40110], [200, 40130], [200, 40103], [200, 50000],
    [429, 0], [403, 0], [400, 0], [503, 0], [200, 40000]]) {
    result.status = status;
    result.code = code;
    const before = calls.length;
    const size = code === 40000 ? 1 : 4;
    await assert.rejects(read(first, identities.slice(0, size)), {
      kind: status === 200 ? 'business' : 'http', code: code || status,
    });
    assert.deepEqual(calls.slice(before), [{account: first, handles: ids.slice(0, size), page: 1}]);
  }
});

test('零点整下播保留给中心核算，今日直播不重复展示，边界前后按北京时间区分', () => {
  const midnight = Date.parse(day + 'T00:00:00+08:00');
  const at = midnight + 30_000;
  const records = [-1000, 0, 1000].map((offset, i) => ({
    roomId: roomId(i), anchorId: anchorId(i), awemeId: ids[i], name: identities[i].name, status: 'END',
    startedAt: midnight - 120_000, endedAt: midnight + offset, reportedSpendFen: 10001 + i,
  }));
  const reports = selectRoomWindow(records.toReversed(), day);
  assert.deepEqual(reports, [records[1], records[2]]);
  const db = new DatabaseSync(':memory:');
  try {
    const store = createCenterStore(db);
    store.directory([{accountId: first, name: '甲'}], at);
    const [account] = store.accounts();
    account.data.awemes = {at, checkedAt: at, day, rows: identities};
    const closing = roomRows(reports, account, at, true);
    assert.deepEqual(closing.map(row => [row.roomId, row.endedAt, row.reportedSpendFen]),
      [[roomId(1), midnight, 10002], [roomId(2), midnight + 1000, 10003]]);
    assert.deepEqual(roomRows(reports, account, at, false).map(row => row.roomId), [roomId(2)]);
    account.data.rooms = {at, checkedAt: at, day, rows: closing.filter(row => row.endedAt > midnight),
      midnight: closing.filter(row => row.endedAt === midnight)};
    store.save(account, 0);
    const saved = store.data(first).rooms;
    assert.deepEqual(saved.midnight.map(row => row.roomId), [roomId(1)]);
    assert.deepEqual(saved.rows.map(row => row.roomId), [roomId(2)]);
  } finally { db.close(); }
});

test('历史报表复核最后一秒下播，仍在查询末端的值保持未知，不带入次日新场次', async t => {
  const {add, get} = await reportServer(t, '2026-12-13');
  const end = '2026-12-12 23:59:59';
  add(first, 0, {...live(0, 0), room_status: 'END', room_finish_time: end});
  add(first, 0, {...live(0, 1), room_status: 'END', room_finish_time: '2026-12-13 23:59:59'});
  add(first, 0, {...live(0, 2), room_create_time: '2026-12-13 00:00:00'});
  const rooms = await readRooms(get, first, [identities[0]], day, true);
  assert.deepEqual(rooms.map(({roomId: id, endedAt}) => [id, endedAt]),
    [[roomId(0), Date.parse('2026-12-12T23:59:59+08:00')], [roomId(1), null]]);
});

test('当日查询到达末端不直接认定为下播时间', async t => {
  const {add, read} = await reportServer(t);
  add(first, 0, {...live(0, 0), room_status: 'END', room_finish_time: '2026-12-12 23:59:59'});
  const [row] = await read(first, [identities[0]]);
  assert.equal(row.endedAt, null);
});
