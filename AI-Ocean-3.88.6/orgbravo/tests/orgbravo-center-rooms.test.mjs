import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createCenter} from '../src/orgbravo/center.mjs';
import {createOrderBinding, dueOrders, roomGroups, roomRows} from '../src/orgbravo/center-rooms.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {inspectManaged} from '../src/orgbravo/managed-policy.mjs';
import {createServerOrders} from '../src/orgbravo/server-orders.mjs';

const midnight = Date.parse('2026-12-12T00:00:00+08:00');
const now = midnight + 3_600_000;
const id = n => String(9_200_000_000_000_000_000n + BigInt(n));
const names = {A: '合成姓名甲', B: '合成姓名乙', C: '合成姓名丙'};

function room(n, awemeId, startedAt, reportedSpendFen) {
  return {roomId: id(1000 + n), anchorId: id(2000 + awemeId.charCodeAt(0)), awemeId, name: '合成昵称',
    status: 'LIVING', startedAt, endedAt: null, reportedSpendFen};
}

function account(n, rooms) {
  const awemes = rooms.map(({awemeId, name}) => ({awemeId, name}));
  return {accountId: id(n), awemes, rooms, spendFen: 1000,
    detail: {standard: [], marketing: [], tasks: [], materials: [], partial: false}};
}

async function collect(t, accounts, orderNames, at) {
  const directory = await mkdtemp(join(tmpdir(), 'td-center-rooms-'));
  const file = join(directory, 'rooms.sqlite');
  const data = {at, accounts, orderNames, asOf: null, refresh: false, count: 3, queries: [], cutoffs: [], errors: new Map()};
  const pauses = new Map();
  function pause(path) {
    const arrived = Promise.withResolvers(), release = Promise.withResolvers();
    pauses.set(path, {arrived, release});
    return {arrived: arrived.promise, resume: () => {
      pauses.delete(path);
      release.resolve();
    }};
  }
  let db, center, orderSource;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const gate = pauses.get(req.url);
    gate?.arrived.resolve();
    if (req.url === '/payments') {
      data.scans.push(data.at);
      const {page, page_size} = body;
      const from = Date.parse(body.received_from), to = Date.parse(body.received_to);
      data.ranges.push({at: data.at, from, to});
      if (gate) await gate.release.promise;
      const items = data.payments.filter(row => from <= Date.parse(row.received_at) && Date.parse(row.received_at) < to)
        .sort((a, b) => b.received_at.localeCompare(a.received_at));
      return res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
        success: true, data: {page, page_size, total: items.length, has_more: page * page_size < items.length,
          items: items.slice((page - 1) * page_size, page * page_size)},
      }));
    }
    if (gate) await gate.release.promise;
    const [arg] = body;
    const kind = req.url.slice(1);
    const error = data.errors.get(kind + '/' + arg);
    if (error) return res.writeHead(error).end();
    const row = data.accounts.find(item => item.accountId === arg);
    const actions = {
      directory: () => data.accounts.map(({accountId}) => ({accountId, company: 'orgbravo'})),
      costs: () => data.accounts.filter(item => arg.includes(item.accountId) && item.spendFen !== null)
        .map(({accountId, spendFen}) => ({accountId, spendFen})),
      awemes: () => row.awemes,
      rooms: () => row.rooms,
      detail: () => row.detail,
      orders: () => {
        const asOf = data.asOf ?? data.at;
        data.queries.push({at: data.at, batch: arg});
        data.cutoffs.push(body[2]);
        return {asOf, ...(data.refresh && {refreshAt: asOf + 80_000}), partial: false,
          rows: data.orderRows ?? arg.map(query => ({...query, partial: false, count: data.count})).reverse()};
      },
    };
    const payload = JSON.stringify(actions[kind]());
    if (kind === 'orders' && data.waitForOrders) {
      data.waitForOrders.received.resolve();
      await data.waitForOrders.release.promise;
    }
    res.writeHead(200, {'Content-Type': 'application/json'}).end(payload);
  });
  async function close() {
    await center?.close();
    db?.close();
  }
  t.after(async () => {
    for (const gate of pauses.values()) gate.release.resolve();
    data.waitForOrders?.release.resolve();
    try {
      await close();
      await orderSource?.close();
    }
    finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(directory, {recursive: true, force: true});
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/';
  const call = kind => async (...args) => {
    const reply = await fetch(endpoint + kind, {method: 'POST', body: JSON.stringify(args),
      signal: AbortSignal.timeout(5_000)});
    if (!reply.ok) throw Object.assign(new Error('合成数据源读取失败'), {statusCode: reply.status});
    return reply.json();
  };
  const ocean = Object.fromEntries(['directory', 'awemes', 'costs', 'rooms', 'detail'].map(key => [key, call(key)]));
  async function readOrders(queries, signal, cutoffs) {
    const read = {at: data.at, queries, cutoffs};
    data.reads.push(read);
    try {
      const reply = await orderSource.read(queries, signal, cutoffs);
      read.asOf = reply.asOf;
      return reply;
    } catch (error) {
      read.status = error.status;
      throw error;
    }
  }
  function open() {
    db = new DatabaseSync(file);
    center = createCenter({db, now: () => data.at, ocean, orders: orderSource ? readOrders : call('orders'),
      nextOrderScanAt: data.scheduleOrders ? orderSource.nextScanAt : undefined,
      orderNames: data.orderNames, orderAnchorIds: data.orderAnchorIds});
  }
  open();
  return {
    data, pause, get db() { return db; },
    async restart() { await close(); open(); },
    async connectOrders() {
      const tokenFile = join(directory, 'synthetic-order-input');
      if (orderSource) await orderSource.close();
      else await writeFile(tokenFile, 'synthetic-order-input', {mode: 0o400});
      Object.assign(data, {scans: [], ranges: [], payments: [], reads: []});
      orderSource = createServerOrders({tokenFile, now: () => data.at, orderAnchorIds: data.orderAnchorIds,
        fetchImpl: (url, init) => fetch(endpoint + 'payments', init)});
      if (data.scheduleOrders) assert.equal(typeof orderSource.nextScanAt, 'function');
      await close();
      open();
    },
    async tick(time) { data.at = time; await center.tick(); },
    refresh: ids => center.refresh('设备' + ids[0], ids, ids),
    snapshot: (ids, scope) => center.snapshot('设备' + ids[0], ids, scope),
    view: ids => center.snapshot('设备' + ids[0], ids, 'summary').rooms,
  };
}

function checkPartial(view, fen) {
  assert.equal(view.sessionSpendFen, fen);
  assert.equal(view.partial, true);
  assert.equal(view.orderCount, null);
  assert.equal(view.ordersAt, null);
  assert.equal(view.costBasis, null);
}

test('中途接入按户汇总本场官方金额，重复行去重，重启和缺报保留同场已知金额', async t => {
  const a = account(1, [room(1, 'A', now - 600_000, 314)]);
  const b = account(2, [room(1, 'A', now - 600_000, 271)]);
  const ids = [a.accountId, b.accountId];
  a.rooms.push({...a.rooms[0]});
  a.rooms[0].anchorName = '回执自行填写的姓名';
  const f = await collect(t, [a, b], names, now);
  await f.tick(now);
  const [full] = f.view(ids);
  assert.deepEqual(full.accountIds, ids);
  assert.deepEqual(full.spendByAccount, [
    {accountId: a.accountId, fen: 314, at: now},
    {accountId: b.accountId, fen: 271, at: now},
  ]);
  assert.equal(full.sessionSpendFen, 585);
  assert.equal(full.partial, false);
  assert.equal(full.orderCount, 3);
  assert.equal('anchorName' in full, false);
  assert.doesNotMatch(JSON.stringify(full), /合成姓名|自行填写/u);
  assert.equal(full.name, '合成昵称');
  assert.equal('reportedSpendFen' in full, false);
  assert.deepEqual(f.data.queries, [{at: now, batch: [{name: names.A, from: now - 600_000, to: null}]}]);
  checkPartial(f.view([a.accountId])[0], 314);
  checkPartial(f.view([b.accountId])[0], 271);
  assert.doesNotMatch(JSON.stringify(f.view([a.accountId])), new RegExp(b.accountId));
  assert.doesNotMatch(JSON.stringify(f.db.prepare('SELECT data FROM td_center_account').all()), /合成姓名|自行填写/u);
  await f.restart();
  assert.deepEqual(f.view(ids), []);
  await f.tick(now);
  assert.deepEqual(f.view(ids), [full]);
  a.rooms = [room(1, 'A', now - 600_000, undefined)];
  a.spendFen += 90;
  b.spendFen += 500;
  b.rooms[0].reportedSpendFen = 0;
  await f.tick(now + 30_000);
  assert.equal(f.view(ids)[0].sessionSpendFen, 585);
  assert.equal(f.view(ids)[0].partial, true);
  assert.deepEqual(f.view(ids)[0].spendByAccount, [{accountId: b.accountId, fen: 271, at: now + 30_000}]);
  checkPartial(f.view([b.accountId])[0], 271);
  await f.restart();
  await f.tick(now + 60_000);
  assert.equal(f.view(ids)[0].sessionSpendFen, 585);
  assert.deepEqual(f.view(ids)[0].spendByAccount, [{accountId: b.accountId, fen: 271, at: now + 60_000}]);
  a.rooms[0].reportedSpendFen = 422;
  await f.tick(now + 90_000);
  assert.equal(f.view(ids)[0].sessionSpendFen, 693);
  assert.equal(f.view(ids)[0].partial, false);
  assert.deepEqual(f.view(ids)[0].spendByAccount, [
    {accountId: a.accountId, fen: 422, at: now + 90_000},
    {accountId: b.accountId, fen: 271, at: now + 90_000},
  ]);
  assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('四户同场按设备返回各户的官方观测时间，两户明确零分时日报缺行仍为未知', async t => {
  const rows = [110, 0, 315, 0].map((fen, index) => account(index + 1, [room(1, 'A', now, fen)]));
  const ids = rows.map(row => row.accountId);
  rows[1].spendFen = null;
  rows[3].spendFen = null;
  rows[1].rooms[0].spendByAccount = [{accountId: id(9), fen: 9, at: now}];
  const f = await collect(t, rows, names, now);
  await f.tick(now);
  rows[2].rooms[0].reportedSpendFen = 318;
  f.refresh([ids[2]]);
  await f.tick(now + 5_000);
  const expected = [
    {accountId: ids[0], fen: 110, at: now},
    {accountId: ids[1], fen: 0, at: now},
    {accountId: ids[2], fen: 318, at: now + 5_000},
    {accountId: ids[3], fen: 0, at: now},
  ];
  const state = f.snapshot(ids, 'summary');
  const [full] = state.rooms;
  assert.deepEqual(full.spendByAccount, expected);
  assert.equal(full.observedAt, now + 5_000);
  assert.equal(full.sessionSpendFen, 428);
  assert.equal(full.partial, false);
  assert.deepEqual(state.accounts.map(row => [row.costFen, row.costAt, row.stale]), [
    [1000, now, false], [null, null, true], [1000, now + 5_000, false], [null, null, true],
  ]);
  const [limited] = f.view([ids[1], ids[2]]);
  checkPartial(limited, 318);
  assert.deepEqual(limited.spendByAccount, expected.slice(1, 3));
  assert.doesNotMatch(JSON.stringify(limited), new RegExp([ids[0], ids[3], id(9)].join('|')));
  limited.spendByAccount[0].fen = 900;
  assert.deepEqual(f.view(ids)[0].spendByAccount, expected);
  await f.restart();
  await f.tick(now + 6_000);
  assert.deepEqual(f.view(ids)[0].spendByAccount, expected);
  f.data.at = now + 120_000;
  assert.deepEqual(f.view(ids)[0].spendByAccount, expected);
});

test('中心快照交给托管策略只读校验，官方零分仅补足非操作户，部分设备及受控户缺报仍拒绝', async t => {
  const a = account(1, [room(1, 'A', now, 325)]);
  const b = account(2, [room(1, 'A', now, 0)]);
  const c = account(3, [room(1, 'A', now, 0)]);
  b.spendFen = c.spendFen = null;
  a.detail.standard = [{id: id(301), projectId: id(301), awemeId: 'A', enabled: true, spendFen: 325, paid: 1}];
  const grant = {accountId: a.accountId, roomId: a.rooms[0].roomId, targetCostFen: 500, targetOrders: 20,
    targets: [{id: id(301), edition: 'standard', enable: false, pause: true}]};
  const f = await collect(t, [a, b, c], names, now);
  const ids = [a.accountId, b.accountId, c.accountId];
  const inspect = allowed => inspectManaged({...f.snapshot(allowed, a.accountId), controlAccountIds: [a.accountId]},
    grant, f.data.at, undefined);
  await f.tick(now);
  const {baseline, input} = inspect(ids);
  assert.equal(baseline.sessionSpendFen, 325);
  assert.equal(baseline.spendAt, now);
  assert.doesNotMatch(input, /spendByAccount|accountId|920000000000000/u);
  assert.throws(() => inspect(ids.slice(0, 2)), {status: 409});
  b.rooms[0].reportedSpendFen = 1;
  await f.tick(now + 30_000);
  assert.equal(f.view(ids)[0].partial, false);
  assert.throws(() => inspect(ids), {status: 409});
  b.spendFen = 1;
  a.spendFen = null;
  await f.tick(now + 60_000);
  assert.equal(f.view(ids)[0].spendByAccount.length, 3);
  assert.equal(f.view(ids)[0].partial, false);
  assert.throws(() => inspect(ids), {status: 409});
});

test('同场消耗回零后重启仍沿用峰值，日报曾有正值后缺行仍排除冲突的零分回执', async t => {
  const a = account(1, [room(1, 'A', now, 15)]);
  const b = account(2, [room(1, 'A', now, 0)]);
  const c = account(3, [room(1, 'A', now, 0)]);
  const ids = [a.accountId, b.accountId, c.accountId];
  a.spendFen = null;
  c.spendFen = null;
  const f = await collect(t, [a, b, c], names, now);
  await f.tick(now);
  assert.equal(f.view(ids)[0].spendByAccount.length, 3);
  a.rooms[0].reportedSpendFen = 0;
  b.spendFen = null;
  for (const elapsed of [30_000, 60_000]) {
    await f.tick(now + elapsed);
    const [view] = f.view(ids);
    assert.equal(view.sessionSpendFen, 15);
    assert.equal(view.partial, false);
    assert.equal(Object.hasOwn(view, 'reportRegressed'), false);
    assert.deepEqual(view.spendByAccount, [
      {accountId: a.accountId, fen: 15, at: now + elapsed},
      {accountId: c.accountId, fen: 0, at: now + elapsed},
    ]);
    await f.restart();
  }
  a.rooms = [room(2, 'A', now + 90_000, 0)];
  await f.tick(now + 90_000);
  assert.deepEqual(f.view([a.accountId])[0].spendByAccount, [{accountId: a.accountId, fen: 0, at: now + 90_000}]);
});

test('同场逐户选择官方金额或本地差分，缺失分户保留部分金额，回零户沿用官方峰值', async t => {
  const a = account(1, [room(1, 'A', now, 111)]);
  const b = account(2, [room(1, 'A', now, undefined)]);
  const c = account(3, [room(1, 'A', now, undefined)]);
  c.spendFen = null;
  const ids = [a.accountId, b.accountId, c.accountId];
  const f = await collect(t, [a, b, c], names, now);
  await f.tick(now);
  assert.equal(f.view(ids)[0].sessionSpendFen, 111);
  assert.deepEqual(f.view(ids)[0].spendByAccount, [{accountId: a.accountId, fen: 111, at: now}]);
  assert.equal(f.view(ids)[0].partial, true);
  checkPartial(f.view([c.accountId])[0], null);
  a.spendFen += 999;
  b.spendFen += 235;
  a.rooms[0].reportedSpendFen = 0;
  await f.tick(now + 30_000);
  assert.equal(f.view(ids)[0].sessionSpendFen, 346);
  assert.equal(f.view(ids)[0].partial, true);
  c.rooms[0].reportedSpendFen = 5;
  await f.tick(now + 60_000);
  const [view] = f.view(ids);
  assert.equal(view.sessionSpendFen, 351);
  assert.deepEqual(view.spendByAccount, [
    {accountId: a.accountId, fen: 111, at: now + 60_000},
    {accountId: c.accountId, fen: 5, at: now + 60_000},
  ]);
  assert.equal(view.partial, false);
  assert.equal(view.orderCount, 3);
  checkPartial(f.view([b.accountId, c.accountId])[0], 240);
});

test('同户多抖音号分别选择官方金额与项目差分，账户日报及其他场次金额不混入', async t => {
  const a = account(1, [room(1, 'A', now, 47), room(2, 'B', now, undefined)]);
  a.detail.standard = [
    {id: id(301), awemeId: 'A', spendFen: 700},
    {id: id(302), awemeId: 'B', spendFen: 300},
  ];
  const f = await collect(t, [a], names, now);
  await f.tick(now);
  a.spendFen += 900;
  a.detail.standard[0].spendFen += 800;
  a.detail.standard[1].spendFen += 100;
  a.rooms[0].reportedSpendFen = 75;
  await f.tick(now + 30_000);
  assert.deepEqual(f.view([a.accountId]).map(({awemeId, sessionSpendFen, partial}) =>
    [awemeId, sessionSpendFen, partial]), [['A', 75, false], ['B', 100, false]]);
  assert.deepEqual(f.view([a.accountId]).map(view => view.spendByAccount), [
    [{accountId: a.accountId, fen: 75, at: now + 30_000}], [],
  ]);
});

test('跨北京午夜按本场累计，撤回在播旧快照，下播冻结，下一场不继承金额', async t => {
  const opened = midnight - 300_000;
  const a = account(1, [room(1, 'A', opened, 700)]);
  const ids = [a.accountId];
  const f = await collect(t, [a], names, midnight - 1);
  await f.tick(midnight - 1);
  assert.equal(f.view(ids)[0].sessionSpendFen, 700);
  f.data.at = midnight;
  assert.deepEqual(f.view(ids), []);
  a.spendFen = 20;
  a.rooms[0].reportedSpendFen = 720;
  await f.tick(midnight + 30_000);
  assert.equal(f.view(ids)[0].sessionSpendFen, 720);
  assert.equal(f.view(ids)[0].partial, false);
  const closed = midnight + 60_000;
  Object.assign(a.rooms[0], {status: 'END', endedAt: closed, reportedSpendFen: 745});
  await f.tick(closed);
  await f.restart();
  a.rooms = [room(2, 'A', closed + 30_000, undefined)];
  a.spendFen = 1400;
  await f.tick(closed + 30_000);
  const [live, ended] = f.view(ids);
  assert.equal(live.roomId, id(1002));
  assert.equal(live.sessionSpendFen, 0);
  assert.deepEqual(live.spendByAccount, []);
  assert.equal(ended.sessionSpendFen, 745);
  assert.deepEqual(ended.spendByAccount, []);
  assert.equal(ended.status, 'END');
  assert.equal(ended.endedAt, closed);
  assert.deepEqual(f.data.queries.at(-2).batch, [{name: names.A, from: opened, to: closed}]);
  assert.deepEqual(f.data.queries.at(-1).batch, [{name: names.A, from: closed + 30_000, to: null}]);
});

test('304 户共用抖音号，未读或授权失败只展示已知消耗，补齐后按设备裁剪，撤权隐藏订单', {timeout: 30_000}, async t => {
  const rows = Array.from({length: 304}, (_, i) => account(i + 1, [room(1, 'A', now, i + 1)]));
  const ids = rows.map(row => row.accountId);
  const f = await collect(t, rows, names, now);
  for (const accountId of ids.slice(4)) f.data.errors.set('awemes/' + accountId, 503);
  await f.tick(now);
  checkPartial(f.view(ids)[0], 10);
  assert.deepEqual(f.view(ids)[0].accountIds, ids.slice(0, 4));
  f.data.errors.clear();
  f.data.errors.set('awemes/' + ids.at(-1), 503);
  for (let i = 0; i < 76; i++) await f.tick(now + 5_000);
  checkPartial(f.view(ids)[0], 46_056);
  assert.equal(f.data.queries.length, 0);
  f.data.errors.clear();
  await f.tick(now + 15_000);
  const [full] = f.view(ids);
  assert.deepEqual(full.accountIds, ids);
  assert.deepEqual(full.spendByAccount.map(row => row.accountId), ids);
  assert.equal(full.spendByAccount.reduce((total, row) => total + row.fen, 0), 46_360);
  assert.equal(full.orderCount, 3);
  assert.equal(full.partial, false);
  assert.equal(full.sessionSpendFen, 46_360);
  assert.equal(f.data.queries.length, 1);
  checkPartial(f.view([id(1), id(304)])[0], 305);
  f.data.accounts = rows.slice(0, -1);
  await f.tick(now + 60_000);
  const [reduced] = f.view(ids);
  assert.equal(reduced.accountIds.includes(id(304)), false);
  assert.deepEqual(reduced.spendByAccount.map(row => row.accountId), ids.slice(0, -1));
  checkPartial(reduced, 46_056);
  assert.deepEqual(f.view([id(304)]), []);
  assert.equal(f.data.queries.length, 1);
});

test('新户授权未知时隐藏原订单，保留正差分和官方零分，关联户增加后重新核实覆盖范围', async t => {
  const a = account(1, [room(1, 'A', now, undefined)]);
  const b = account(2, [room(2, 'B', now, 0)]);
  const c = account(3, [room(1, 'A', now, 8)]);
  const ids = [a.accountId, b.accountId, c.accountId];
  const f = await collect(t, [a, b], names, now);
  f.data.refresh = true;
  f.data.asOf = now;
  await f.tick(now);
  await f.tick(now + 30_000);
  assert.deepEqual(f.view(ids).map(view => view.orderCount), [3, 3]);
  f.data.accounts.push(c);
  f.data.errors.set('awemes/' + c.accountId, 503);
  a.spendFen += 51;
  await f.tick(now + 60_000);
  checkPartial(f.view(ids)[0], 51);
  checkPartial(f.view(ids)[1], 0);
  assert.equal(f.data.queries.length, 2);
  f.data.errors.clear();
  f.data.count = 4;
  f.data.asOf = now + 65_000;
  await f.tick(now + 65_000);
  const [updated] = f.view(ids);
  assert.deepEqual(updated.accountIds, [a.accountId, c.accountId]);
  assert.equal(updated.sessionSpendFen, 59);
  assert.equal(updated.orderCount, 4);
  assert.equal(updated.partial, false);
  checkPartial(f.view([a.accountId])[0], 51);
  assert.deepEqual(f.data.queries.at(-1).batch, [{name: names.A, from: now, to: null}]);
});

test('已知抖音号的房间读取失败仅影响该号及同名场次，其他已核实场次独立计单', async t => {
  const a = account(1, [room(1, 'A', now, 31)]);
  const b = account(2, [room(2, 'B', now, 42)]);
  const c = account(3, [room(3, 'C', now, 53)]);
  const d = account(4, [room(1, 'A', now, 64)]);
  const f = await collect(t, [a, b, c, d], {...names, B: names.A}, now);
  f.data.errors.set('rooms/' + b.accountId, 503);
  f.data.errors.set('rooms/' + d.accountId, 503);
  const ids = [a.accountId, b.accountId, c.accountId, d.accountId];
  await f.tick(now);
  const [first, other] = f.view(ids);
  checkPartial(first, 31);
  assert.equal('anchorName' in first, false);
  assert.equal(other.sessionSpendFen, 53);
  assert.equal(other.partial, false);
  assert.equal(other.orderCount, 3);
  assert.deepEqual(f.data.queries[0].batch, [{name: names.C, from: now, to: null}]);
  f.data.errors.delete('rooms/' + d.accountId);
  await f.tick(now + 5_000);
  checkPartial(f.view(ids)[0], 95);
  assert.equal(f.data.queries.length, 1);
  b.rooms = [];
  f.data.errors.clear();
  await f.tick(now + 15_000);
  assert.equal(f.view(ids)[0].partial, false);
  assert.deepEqual(f.data.queries[1].batch, [{name: names.A, from: now, to: null}]);
  checkPartial(f.view([a.accountId])[0], 31);
  f.data.errors.set('rooms/' + d.accountId, 503);
  await f.tick(now + 35_000);
  checkPartial(f.view(ids)[0], 31);
  assert.equal(f.view(ids)[1].partial, false);
});

test('未传映射沿用合成昵称，显式空映射或无效姓名不复用昵称订单', async t => {
  const a = account(1, [room(1, 'A', now, 20)]);
  const f = await collect(t, [a], undefined, now);
  await f.tick(now);
  assert.deepEqual(f.data.queries[0].batch, [{name: '合成昵称', from: now, to: null}]);
  assert.equal(f.view([a.accountId])[0].orderCount, 3);
  for (const orderNames of [{}, {B: names.A}, {A: '姓名＊'}, {A: '1234'}, {A: '甲\u2028乙'}]) {
    f.data.orderNames = orderNames;
    await f.restart();
    await f.tick(now);
    checkPartial(f.view([a.accountId])[0], 20);
    assert.equal(f.data.queries.length, 1);
  }
});

test('显式映射只按真实姓名及无歧义时间段读取，跨设备同名重叠时隐藏缓存', async t => {
  const a = account(1, [room(1, 'A', now, 100)]);
  const b = account(2, [room(2, 'B', now, 200)]);
  const f = await collect(t, [a, b], {}, now);
  const ids = [a.accountId, b.accountId];
  await f.tick(now);
  assert.equal(f.data.queries.length, 0);
  for (const view of f.view(ids)) {
    assert.equal('anchorName' in view, false);
    assert.equal(view.orderCount, null);
    assert.equal(view.partial, true);
  }
  f.data.orderNames = {A: names.A};
  await f.restart();
  await f.tick(now);
  assert.equal(f.view([a.accountId])[0].orderCount, 3);
  assert.equal('anchorName' in f.view([b.accountId])[0], false);
  f.data.orderNames = {A: names.A, B: names.A};
  await f.restart();
  await f.tick(now);
  checkPartial(f.view([a.accountId])[0], 100);
  checkPartial(f.view([b.accountId])[0], 200);
  assert.equal(f.data.queries.length, 1);
  const end = now + 30_000;
  Object.assign(a.rooms[0], {status: 'END', endedAt: end});
  b.rooms = [room(3, 'B', end, 300)];
  await f.tick(end);
  assert.deepEqual(f.data.queries[1].batch, [{name: names.A, from: end, to: null}]);
  checkPartial(f.view([a.accountId])[0], 100);
  assert.equal(f.view([b.accountId])[0].orderCount, 3);
  await f.restart();
  await f.tick(end + 45_000);
  checkPartial(f.view(ids).find(row => row.startedAt === now), 100);
  assert.ok(f.data.queries.slice(1).every(({batch}) => batch.every(row => row.from === end)));
  assert.equal(f.view([b.accountId])[0].orderCount, 3);
});

test('不同户同房身份冲突时拒绝合并，状态混合时不分配订单，过期在播回执不可见', async t => {
  const a = account(1, [room(1, 'A', now, 125)]);
  const b = account(2, [room(1, 'B', now, 205)]);
  const c = account(3, [room(3, 'C', now, 305)]);
  const d = account(4, [{...room(3, 'C', now, 100), status: 'PAUSE'}]);
  const f = await collect(t, [a, b, c, d], names, now);
  const ids = [c.accountId, d.accountId];
  await f.tick(now);
  assert.deepEqual(f.view([a.accountId]), []);
  assert.deepEqual(f.view([a.accountId, b.accountId]), []);
  checkPartial(f.view(ids)[0], 405);
  checkPartial(f.view([c.accountId])[0], 305);
  assert.equal(f.data.queries.length, 0);
  d.rooms[0].status = 'LIVING';
  await f.tick(now + 30_000);
  assert.equal(f.view(ids)[0].partial, false);
  assert.deepEqual(f.data.queries[0].batch, [{name: names.C, from: now, to: null}]);
  f.data.errors.set('rooms/' + c.accountId, 503);
  await f.tick(now + 60_000);
  checkPartial(f.view(ids)[0], 100);
  assert.deepEqual(f.view([c.accountId]), []);
  f.data.at = now + 360_000;
  assert.deepEqual(f.view(ids), []);
});

test('错户、错场、异常金额和相互矛盾的重复回执均拒收，合计超出安全范围时返回未知', async t => {
  const base = room(1, 'A', now, 1);
  const wrong = [
    {accountId: id(9000)}, {company: 'other'}, {roomId: Number(base.roomId)}, {anchorId: '0123'},
    {status: 'END', endedAt: now - 1}, {startedAt: now + 1}, {reportedSpendFen: -1},
    {reportedSpendFen: 2.3}, {reportedSpendFen: '51'}, {reportedSpendFen: Number.MAX_SAFE_INTEGER + 1},
  ].map((change, i) => account(i + 1, [{...base, ...change}]));
  const unauthorized = account(11, [{...base}]);
  unauthorized.rooms[0].awemeId = 'B';
  wrong.push(unauthorized, account(12, [base, {...base, reportedSpendFen: 2}]));
  const a = account(13, [room(3, 'C', now, Number.MAX_SAFE_INTEGER)]);
  const b = account(14, [room(3, 'C', now, 1)]);
  const f = await collect(t, [...wrong, a, b], names, now);
  for (let i = 0; i < 4; i++) await f.tick(now);
  assert.deepEqual(f.view(wrong.map(row => row.accountId)), []);
  assert.equal(f.data.queries.length, 1);
  assert.deepEqual(f.data.queries[0].batch, [{name: names.C, from: now, to: null}]);
  const [combined] = f.view([a.accountId, b.accountId]);
  assert.equal(combined.sessionSpendFen, null);
  assert.equal(combined.partial, true);
  checkPartial(f.view([a.accountId])[0], Number.MAX_SAFE_INTEGER);
  b.rooms[0].startedAt = now + 1;
  for (let i = 0; i < 4; i++) await f.tick(now + 30_000);
  assert.deepEqual(f.view([b.accountId]), []);
  checkPartial(f.view([a.accountId])[0], Number.MAX_SAFE_INTEGER);
});

test('重复订单、缺少结束字段、时间不符的回执不分配到其他场次', async t => {
  const a = account(1, [room(1, 'A', now, 100)]);
  const b = account(2, [room(2, 'B', now, 200)]);
  const f = await collect(t, [a, b], names, now);
  const order = {name: names.A, from: now, to: null, partial: false, count: 7};
  f.data.orderRows = [order, {...order, count: 8}];
  await f.tick(now);
  checkPartial(f.view([a.accountId])[0], 100);
  checkPartial(f.view([b.accountId])[0], 200);
  f.data.orderRows = [{...order, to: undefined}, {...order, name: names.B, from: now + 1}];
  await f.tick(now + 5_000);
  checkPartial(f.view([a.accountId])[0], 100);
  checkPartial(f.view([b.accountId])[0], 200);
  f.data.orderRows = [{...order, name: names.B, count: 9}, order];
  await f.tick(now + 15_000);
  assert.equal(f.view([a.accountId])[0].orderCount, 7);
  assert.equal(f.view([b.accountId])[0].orderCount, 9);
});

test('重复快照按上游 80 秒刷新时间调度，重启沿用时点，已过时的回执延迟再查', async t => {
  const a = account(1, [room(1, 'A', now, 10)]);
  const f = await collect(t, [a], names, now);
  f.data.refresh = true;
  f.data.asOf = now;
  await f.tick(now);
  await f.tick(now + 30_000);
  await f.restart();
  await f.tick(now + 79_999);
  assert.deepEqual(f.data.queries.map(query => query.at - now), [0, 30_000]);
  await f.tick(now + 80_000);
  await f.tick(now + 80_001);
  await f.tick(now + 84_999);
  assert.deepEqual(f.data.queries.map(query => query.at - now), [0, 30_000, 80_000]);
  assert.equal(f.view([a.accountId])[0].ordersAt, now);
  f.data.asOf = now + 85_000;
  f.data.count = 7;
  await f.tick(now + 85_000);
  assert.equal(f.view([a.accountId])[0].ordersAt, now + 85_000);
  assert.equal(f.view([a.accountId])[0].orderCount, 7);
  assert.equal(f.view([a.accountId])[0].partial, false);
});

test('未指定刷新时间的来源保留重复快照有效期，旧回执过期后不延长', async t => {
  const a = account(1, [room(1, 'A', now, 20)]);
  const f = await collect(t, [a], names, now);
  f.data.asOf = now;
  for (const elapsed of [0, 30_000, 80_000, 300_000, 599_999]) await f.tick(now + elapsed);
  assert.deepEqual(f.data.queries.map(query => query.at - now), [0, 30_000]);
  assert.equal(f.view([a.accountId])[0].ordersAt, now);
  await f.tick(now + 600_000);
  checkPartial(f.view([a.accountId])[0], 20);
  assert.equal(f.data.queries.length, 3);
});

test('接入订单读取服务后，多场共用同一观测时间，连续十分钟总扫描八次', async t => {
  const a = account(1, [room(1, 'A', now - 5_000, 100)]);
  const b = account(2, [room(2, 'B', now - 2_000, 200)]);
  const c = account(3, [{...room(3, 'C', now - 20_000, 300), status: 'END', endedAt: now - 1_000}]);
  const f = await collect(t, [a, b, c], names, now);
  await f.connectOrders();
  const ids = [a.accountId, b.accountId, c.accountId];
  for (let elapsed = 0; elapsed < 600_000; elapsed += 10_000) {
    await f.tick(now + elapsed);
    const live = f.view(ids).filter(view => view.status === 'LIVING');
    assert.equal(live.length, 2);
    assert.equal(live[0].ordersAt, live[1].ordersAt);
    assert.equal(live[0].ordersAt, now + Math.floor(elapsed / 80_000) * 80_000);
    assert.ok(live.every(view => view.orderCount === 0 && !view.partial));
  }
  assert.deepEqual(f.data.scans.map(at => at - now), [0, 80_000, 160_000, 240_000, 320_000, 400_000, 480_000, 560_000]);
});

test('下播时在播场次共用新快照，迟单按已核实结束时间更新，稳定后降低读取频率', async t => {
  const a = account(1, [room(1, 'A', now, 100)]);
  const b = account(2, [room(2, 'B', now, 200)]);
  const f = await collect(t, [a, b], names, now);
  f.data.refresh = true;
  await f.tick(now);
  const to = now + 20_000;
  Object.assign(a.rooms[0], {status: 'END', endedAt: to});
  await f.tick(to);
  assert.deepEqual(f.data.queries[1].batch, [{name: names.A, from: now, to}, {name: names.B, from: now, to: null}]);
  assert.equal(f.view([b.accountId])[0].ordersAt, to);
  f.data.asOf = to;
  await f.tick(to + 60_000);
  f.data.asOf = to + 80_000;
  f.data.count = 6;
  await f.tick(to + 80_000);
  assert.equal(f.view([a.accountId])[0].orderCount, 6);
  const reads = () => f.data.queries.flatMap(({batch}) => batch).filter(query => query.to === to);
  assert.equal(reads().length, 3);
  await f.restart();
  await f.tick(to + 319_999);
  assert.equal(reads().length, 3);
  f.data.asOf = to + 320_000;
  await f.tick(to + 320_000);
  assert.equal(reads().length, 4);
  assert.deepEqual(reads().at(-1), {name: names.A, from: now, to});
});

function payment(index, name, time, received) {
  return {id: 'synthetic-' + index, source_system: 'orgbravo_crm', product_sn: 'SN00000001-001', business_status: 0,
    external_user_id: 'synthetic', order_no: 'synthetic-order-' + index, order_time: new Date(time).toISOString(),
    received_at: new Date(received).toISOString(), order_detail: {operation: {anchorName: name}}};
}

async function checkContinuousOrders(t, scheduleOrders) {
  const labels = {...names, D: '合成姓名丁'};
  const rows = [
    room(1, 'A', now - 600_000, 20),
    room(2, 'B', now - 300_000, 50),
    {...room(3, 'C', now - 1_800_000, 70), status: 'END', endedAt: now - 900_000},
    {...room(4, 'D', midnight - 180_000, 90), status: 'END', endedAt: midnight + 120_000},
  ];
  const accounts = rows.map((row, i) => account(i + 1, [row]));
  const ids = accounts.map(row => row.accountId);
  const f = await collect(t, accounts, labels, now);
  f.data.scheduleOrders = scheduleOrders;
  await f.connectOrders();
  const {payments, ranges, reads} = f.data;
  const add = (host, time, received) => payments.push(payment(payments.length, labels[host], time, received));
  for (const row of rows) add(row.awemeId, row.startedAt, row.startedAt + 100);
  add('B', now - 50_000, now - 40_000);
  for (let i = 0; i < 18; i++) {
    const time = now + i * 93_000;
    add('A', time, time + 10_000);
    add('B', time + 300, time + 22_000);
  }
  add('C', rows[2].endedAt - 1, now + 330_000);
  add('D', midnight - 20, now + 910_000);
  for (const row of rows.slice(2)) add(row.awemeId, row.endedAt, now + 5000);
  const steps = [1000, 1571, 2137, 1343, 1987, 1829, 2200, 1201];
  const live = [], history = [];
  let gaps = 0, longest = 0, views;
  for (let i = 0, elapsed = 0; ; elapsed += steps[i++ % steps.length]) {
    await f.tick(now + elapsed);
    views = f.view(ids).sort((a, b) => a.awemeId.localeCompare(b.awemeId));
    assert.equal(views.length, 4);
    assert.equal(views[0].ordersAt, views[1].ordersAt);
    if (views.some(view => view.partial)) gaps++;
    for (const view of views) {
      const {ordersAt, startedAt, endedAt, awemeId} = view;
      assert.ok(ordersAt >= now && ordersAt <= now + elapsed);
      const expected = payments.filter(row => row.order_detail.operation.anchorName === labels[awemeId] &&
        Date.parse(row.received_at) < ordersAt && Date.parse(row.order_time) >= startedAt &&
        Date.parse(row.order_time) < (endedAt ?? ordersAt));
      assert.equal(view.orderCount, expected.length);
    }
    if (live.at(-1) !== views[0].ordersAt) {
      longest = Math.max(longest, views[0].ordersAt - (live.at(-1) ?? now));
      live.push(views[0].ordersAt);
    }
    if (history.at(-1) !== views[3].ordersAt) history.push(views[3].ordersAt);
    if (elapsed >= 1_800_000) break;
  }
  const attempts = [...new Set(ranges.map(row => row.at))];
  const peak = Math.max(...attempts.map(at => attempts.filter(time => time <= at && time > at - 600_000).length));
  const extra = ranges.filter(row => row.to !== row.at).map(row => [row.at - now, row.at - row.to]);
  const errors = reads.filter(row => row.status).map(row => [row.at - now, row.status]);
  const counts = views.map(row => row.orderCount);
  t.diagnostic(JSON.stringify({启用配额调度: scheduleOrders, 业务时长毫秒: f.data.at - now, 中心查询: reads.length, 订单请求: ranges.length,
    扫描轮数: attempts.length, 十分钟峰值: peak, 跨日更新: history.length, 在播更新: live.length,
    在播最大间隔毫秒: longest, 不完整轮次: gaps, 历史扩展及旧读数年龄: extra, 异常: errors, 最终订单: counts}));
  assert.deepEqual(extra, []);
  assert.deepEqual(errors, []);
  assert.equal(gaps, 0);
  assert.ok(longest <= 90_000);
  assert.ok(f.data.at - live.at(-1) < 90_000);
  assert.equal(peak, 8);
  assert.deepEqual(counts, [19, 20, 2, 2]);
  assert.equal(attempts.length, live.length);
  assert.equal(ranges.length, live.length + history.length);
  assert.deepEqual(ranges.filter(row => row.from === midnight).map(row => row.to), live);
  assert.deepEqual(ranges.filter(row => row.from === midnight - 86_400_000).map(row => row.to), history);
  assert.ok(history.every((at, i) => live.includes(at) &&
    (!i || at - history[i - 1] >= 240_000 && at - history[i - 1] <= 320_000)));
  assert.ok(f.data.at - history.at(-1) < 320_000);
}

test('两场在播及同日、跨日下播在非等间隔采集中持续三十分钟，逐次核对实单及扫描配额',
  {timeout: 30_000}, t => checkContinuousOrders(t, false));
test('采用服务入口的配额调度，三十分钟跨日复查随在播刷新且每轮实单准确',
  {timeout: 30_000}, t => checkContinuousOrders(t, true));

test('第九次强制扫描返回 429，中心保留原始观测并退避，成功后清除失败状态', async t => {
  const a = account(1, [room(1, 'A', now - 1000, 10)]);
  const opening = now + 560_001;
  const b = account(2, [room(2, 'B', opening, 30)]);
  const [next] = b.rooms.splice(0);
  const ids = [a.accountId, b.accountId];
  const f = await collect(t, [a, b], names, now);
  await f.connectOrders();
  const {payments, reads, ranges} = f.data;
  payments.push(payment(1, names.A, now - 500, now - 1), payment(2, names.A, opening, opening + 1),
    payment(3, names.B, opening, opening + 2));
  for (let i = 0; i < 8; i++) await f.tick(now + i * 80_000);
  assert.equal(ranges.length, 8);
  assert.equal(f.view(ids)[0].orderCount, 1);
  b.rooms.push(next);
  f.refresh([b.accountId]);
  await f.tick(opening);
  assert.equal(reads.at(-1).status, 429);
  assert.equal(reads.at(-1).queries.length, 2);
  const [started, previous] = f.view(ids);
  checkPartial(started, 30);
  assert.equal(previous.orderCount, 1);
  assert.equal(previous.ordersAt, opening - 1);
  assert.equal(previous.partial, true);
  await f.tick(opening + 4999);
  assert.equal(reads.length, 9);
  for (const delay of [5000, 15_000, 35_000]) await f.tick(opening + delay);
  assert.deepEqual(reads.slice(8).map(row => row.status), [429, 429, 429, 429]);
  await f.tick(opening + 74_999);
  assert.equal(ranges.length, 8);
  await f.tick(opening + 75_000);
  assert.equal(ranges.length, 9);
  assert.deepEqual(f.view(ids).map(row => [row.orderCount, row.ordersAt, row.partial]), [
    [1, opening + 75_000, false], [2, opening + 75_000, false],
  ]);
  for (const {data} of f.db.prepare('SELECT data FROM td_center_account').all()) {
    assert.equal(JSON.parse(data).rooms.rows[0].orders.failures, 0);
  }
});

test('超过 64 场时先覆盖最早的北京日和最新开播时间，下一批窄窗口复用同一观测', async t => {
  const labels = {};
  const rows = Array.from({length: 66}, (_, index) => {
    const host = String.fromCodePoint(0x4e00 + index);
    labels[host] = '合成业务姓名' + index;
    return room(index, host, now - 30_000, index);
  });
  rows[64].startedAt = now - 1;
  const prior = rows.at(-1);
  Object.assign(prior, {startedAt: midnight - 60_000, status: 'END', endedAt: midnight + 60_000});
  const a = account(1, rows);
  const f = await collect(t, [a], labels, now);
  await f.connectOrders();
  f.data.payments.push(payment(1, labels[prior.awemeId], midnight - 5, midnight + 5));
  await f.tick(now);
  assert.equal(f.data.reads[0].queries.length, 64);
  assert.ok(f.data.reads[0].queries.some(query => query.from === prior.startedAt));
  assert.ok(f.data.reads[0].queries.some(query => query.from === now - 1));
  assert.equal(f.view([a.accountId]).filter(row => row.partial).length, 2);
  await f.tick(now + 1700);
  assert.deepEqual(f.data.reads.map(read => [read.queries.length, read.asOf]), [[64, now], [2, now]]);
  assert.deepEqual(f.data.ranges, [
    {from: midnight, to: now, at: now}, {from: midnight - 86_400_000, to: now, at: now},
  ]);
  const views = f.view([a.accountId]);
  assert.equal(views.length, 66);
  assert.ok(views.every(view => view.ordersAt === now && !view.partial &&
    view.orderCount === Number(view.roomId === prior.roomId)));
});

test('跨日复查仅并入同日有效在播快照，无在播、缺刷新时间、授权变动与临近换日时照常读取', async t => {
  for (const mode of ['合并', '下播', '暂停', '无刷新时间', '新增关联户', '即将换日', '新开播']) {
    const start = mode === '即将换日' ? midnight + 86_400_000 - 240_500 : now;
    const a = account(1, [room(1, 'A', start - 3000, 10)]);
    const closed = {...room(2, 'B', midnight - 3000, 20), status: 'END', endedAt: midnight + 3000};
    const b = account(2, [closed]);
    const c = account(3, [mode === '新开播' ? room(3, 'C', start + 239_000, 15) : {...closed}]);
    const [added] = c.rooms.splice(0);
    const f = await collect(t, [a, b, c], names, start);
    f.data.refresh = true;
    await f.tick(start);
    f.data.refresh = mode !== '无刷新时间';
    f.data.asOf = start + 161_000;
    await f.tick(start + 161_000);
    await f.tick(start + 191_000);
    if (mode === '下播') a.rooms = [];
    if (mode === '暂停') a.rooms[0].status = 'PAUSE';
    if (mode === '新增关联户' || mode === '新开播') c.rooms.push(added);
    const before = f.data.queries.length;
    f.data.asOf = null;
    await f.tick(start + 240_000);
    if (mode === '合并') {
      assert.equal(f.data.queries.length, before);
      await f.tick(start + 241_000);
      assert.deepEqual(f.data.queries.at(-1).batch.map(row => row.name).sort(), [names.A, names.B].sort());
    }
    assert.equal(f.data.queries.length, before + 1, mode);
    assert.ok(f.data.queries.at(-1).batch.some(query => query.name === names.B), mode);
    if (mode === '新开播') assert.equal(f.data.queries.at(-1).batch.length, 3);
  }
});

test('跨日下播有迟单缺口或读取失败时按原定时间重试，恢复后按实际回执更新', async t => {
  const a = account(1, [room(1, 'A', now - 10_000, 10)]);
  const b = account(2, [{...room(2, 'B', midnight - 3000, 20), status: 'END', endedAt: midnight + 3000}]);
  const f = await collect(t, [a, b], names, now);
  f.data.refresh = true;
  f.data.orderRows = [
    {name: names.A, from: now - 10_000, to: null, count: 3, partial: false},
    {name: names.B, from: midnight - 3000, to: midnight + 3000, count: null, partial: true},
  ];
  const evidence = () => f.view([b.accountId]).map(row =>
    [row.sessionSpendFen, row.orderCount, row.ordersAt, row.partial]);
  await f.tick(now);
  assert.deepEqual(evidence(), [[20, null, now, true]]);
  f.data.orderRows = null;
  f.data.asOf = now;
  await f.tick(now + 30_000);
  f.data.orderRows = [];
  await f.tick(now + 60_000);
  assert.deepEqual(evidence(), [[20, null, now, true]]);
  await f.tick(now + 64_999);
  f.data.orderRows = null;
  f.data.count = 4;
  f.data.asOf = null;
  await f.tick(now + 65_000);
  assert.deepEqual(f.data.queries.map(row => row.at - now), [0, 30_000, 60_000, 65_000]);
  const [recovered] = f.view([b.accountId]);
  assert.equal(recovered.partial, false);
  assert.equal(recovered.orderCount, 4);
  assert.equal(recovered.ordersAt, now + 65_000);
});

test('在播快照提前更新不反复顺延历史复查，重启恢复过期历史立即重读', async t => {
  for (const expired of [false, true]) {
    const a = account(1, [room(1, 'A', now - 10_000, 10)]);
    const b = account(2, [{...room(2, 'B', midnight - 3000, 20), status: 'END', endedAt: midnight + 3000}]);
    const f = await collect(t, [a, b], names, now);
    f.data.refresh = true;
    await f.tick(now);
    const history = () => f.data.queries.filter(row => row.batch.some(query => query.name === names.B));
    if (expired) {
      f.data.orderNames = {A: names.A};
      await f.restart();
      f.data.asOf = now + 521_000;
      await f.tick(f.data.asOf);
      await f.tick(now + 551_000);
      f.data.orderNames = names;
      await f.restart();
      f.data.asOf = null;
      await f.tick(now + 600_000);
      assert.deepEqual(history().map(row => row.at - now), [0, 600_000]);
    } else {
      for (const elapsed of [161_000, 240_000, 270_000]) await f.tick(now + elapsed);
      assert.equal(history().length, 1);
      await f.tick(now + 271_000);
      assert.deepEqual(history().map(row => row.at - now), [0, 271_000]);
    }
    assert.equal(f.view([b.accountId])[0].ordersAt, f.data.at);
  }
});

const firstCrm = '81234567890123456789012345678901';
const secondCrm = '81234567890123456789012345678902';

test('订单身份仅取匹配模式、本场业务名及唯一完整编号，与展示名、状态、授权时间和其他主播无关', async t => {
  const a = account(1, [{...room(1, 'A', now, 10), name: names.A}]);
  const orderNames = {...names}, orderAnchorIds = {[firstCrm]: names.A, [secondCrm]: names.B};
  const f = await collect(t, [a], orderNames, now);
  f.data.orderAnchorIds = orderAnchorIds;
  await f.restart();
  await f.tick(now);
  const [session] = f.view([a.accountId]);
  const bind = createOrderBinding({orderNames, orderAnchorIds});
  const [group] = roomGroups(createCenterStore(f.db).accounts(), now, orderNames, bind);
  assert.equal(group.saved.count, 3);
  const original = bind(session);
  assert.ok(Object.isFrozen(bind));
  assert.ok(/^[0-9a-f]{64}$/u.test(original));
  orderNames.A = names.B;
  orderAnchorIds[firstCrm] = names.C;
  const closed = {...session, name: '昵称变更', anchorName: '展示名变更', status: 'END', observedAt: now + 5000,
    endedAt: now + 5000, authorizedAt: now + 1000};
  assert.ok(bind(closed) === original);
  const fingerprint = (orderNames, orderAnchorIds) => createOrderBinding({orderNames, orderAnchorIds})(session);
  assert.ok(fingerprint({B: names.C, A: names.A}, {[secondCrm]: names.C, [firstCrm]: names.A}) === original);
  assert.ok(fingerprint(names, {}) === fingerprint(names, {[secondCrm]: names.B}));
  assert.equal(new Set([original, fingerprint(names, {[secondCrm]: names.A}), fingerprint(names, {}),
    fingerprint(names, undefined), fingerprint(undefined, undefined), fingerprint({}, undefined),
    fingerprint({}, {}), fingerprint({A: names.B}, {[firstCrm]: names.B})]).size, 8);
  for (const invalid of [{[firstCrm]: names.A, [secondCrm]: names.A}, {'012': names.A}]) {
    assert.throws(() => createOrderBinding({orderNames: names, orderAnchorIds: invalid}));
  }
});

test('持久实单绑定平台身份和完整覆盖户集，排序不影响命中，等量换户也要重查', async t => {
  const a = account(1, [room(1, 'A', now, 100)]);
  const b = account(2, [room(1, 'A', now, 200)]);
  const c = account(3, [room(1, 'A', now, 300)]);
  const f = await collect(t, [a, b], {...names, B: names.A}, now);
  f.data.refresh = true;
  f.data.asOf = now;
  await f.tick(now);
  await f.tick(now + 30_000);
  const store = createCenterStore(f.db);
  const owners = store.accounts();
  const groupOf = entries => roomGroups(entries, f.data.at, f.data.orderNames)[0];
  const initial = groupOf(owners);
  assert.equal(initial.saved.count, 3);
  assert.ok(groupOf([...owners].reverse()).key === initial.key);
  for (const change of [{roomId: id(999)}, {anchorId: id(998)}, {anchorId: null},
    {awemeId: 'B'}, {startedAt: now - 1}, {status: 'END', endedAt: now + 1}]) {
    const altered = structuredClone(owners);
    for (const {data} of altered) {
      Object.assign(data.rooms.rows[0], change);
      if (change.awemeId) data.awemes.rows[0].awemeId = change.awemeId;
    }
    const group = groupOf(altered);
    assert.ok(group.key !== initial.key);
    assert.equal(group.saved, undefined);
  }
  f.data.accounts = [a, c];
  f.data.count = 9;
  f.data.asOf = null;
  await f.tick(now + 60_000);
  const [current] = f.view([a.accountId, b.accountId, c.accountId]);
  assert.deepEqual(current.accountIds, [a.accountId, c.accountId]);
  assert.equal(current.orderCount, 9);
  assert.equal(current.ordersAt, now + 60_000);
  assert.equal(f.data.queries.length, 3);
  checkPartial(f.view([a.accountId])[0], 100);
});

test('旧版查询摘要失效时不能沿用旧数，重查遇到缺口必须等新身份独立成功', async t => {
  const a = account(1, [room(1, 'A', now, 100)]);
  const f = await collect(t, [a], names, now);
  await f.tick(now);
  const store = createCenterStore(f.db);
  const [row] = store.accounts();
  row.data.rooms.rows[0].orders.key = createHash('sha256').update(JSON.stringify([names.A, now, null])).digest('hex');
  store.save(row, 0);
  checkPartial(f.view([a.accountId])[0], 100);
  await f.restart();
  f.data.orderRows = [];
  await f.tick(now + 1);
  checkPartial(f.view([a.accountId])[0], 100);
  f.data.orderRows = null;
  f.data.count = 11;
  await f.tick(now + 5001);
  assert.equal(f.view([a.accountId])[0].orderCount, 11);
  assert.equal(f.view([a.accountId])[0].partial, false);
  assert.deepEqual(f.data.queries.map(row => row.at - now), [0, 1, 5001]);
});

test('跨重启只复用同一业务身份，切换完整编号、姓名或匹配模式立即核实在播和下播场次', async t => {
  const a = account(1, [room(1, 'A', now - 5000, 100)]);
  const b = account(2, [{...room(2, 'B', now - 9000, 200), status: 'END', endedAt: now - 2000}]);
  const ids = [a.accountId, b.accountId];
  const f = await collect(t, [a, b], names, now);
  const counts = () => f.view(ids).map(row => row.orderCount);
  const add = (anchorId, name, amount) => {
    for (let i = 0; i < amount; i++) {
      const item = payment(f.data.payments.length, name, now - 4000, now - 1000);
      if (anchorId) item.order_detail.operation.anchorId = anchorId;
      f.data.payments.push(item);
    }
  };
  f.data.orderAnchorIds = {[firstCrm]: names.A, [secondCrm]: names.B};
  await f.connectOrders();
  add(firstCrm, names.A, 1);
  add(secondCrm, names.B, 2);
  await f.tick(now);
  assert.deepEqual(counts(), [1, 2]);
  f.data.orderNames = {B: names.B, A: names.A, C: '另一个姓名'};
  f.data.orderAnchorIds = {[secondCrm]: names.B, [firstCrm]: names.A};
  await f.restart();
  await f.tick(now + 1);
  assert.deepEqual(counts(), [1, 2]);
  assert.equal(f.data.reads.length, 1);
  f.data.orderAnchorIds = {[firstCrm]: names.B, [secondCrm]: names.A};
  await f.connectOrders();
  add(firstCrm, names.B, 1);
  add(secondCrm, names.A, 3);
  await f.tick(now + 2);
  assert.deepEqual(counts(), [3, 1]);
  assert.equal(f.data.reads[0].queries.length, 2);
  assert.ok(f.data.reads[0].queries.every(query => Object.keys(query).sort().join() === 'from,name,to'));
  f.data.orderAnchorIds = {};
  await f.connectOrders();
  await f.tick(now + 3);
  assert.deepEqual(counts(), [null, null]);
  assert.ok(f.view(ids).every(row => row.partial));
  f.data.orderAnchorIds = undefined;
  await f.connectOrders();
  add(null, names.A, 2);
  add(null, names.B, 3);
  add(null, names.C, 4);
  await f.tick(now + 4);
  assert.deepEqual(counts(), [2, 3]);
  f.data.orderNames = {A: names.A, B: names.C};
  await f.restart();
  await f.tick(now + 5);
  assert.deepEqual(counts(), [2, 4]);
  assert.equal(f.data.reads.at(-1).queries.length, 1);
  assert.equal(f.data.reads.at(-1).queries[0].to, b.rooms[0].endedAt);
  const snapshot = JSON.stringify(f.snapshot(ids, 'summary'));
  assert.ok(!/[a-f0-9]{64}/u.test(snapshot));
  const persisted = JSON.stringify(f.db.prepare('SELECT data FROM td_center_account').all());
  for (const text of [firstCrm, secondCrm, ...Object.values(names), 'synthetic-order-input']) {
    assert.ok(!snapshot.includes(text) && !persisted.includes(text));
  }
});

test('清空场次后同一房间的主播编号变化，在途旧回执不覆盖新场次', {timeout: 6000}, async t => {
  const a = account(1, [room(1, 'A', now - 5000, 120)]);
  const f = await collect(t, [a], names, now);
  const gate = {received: Promise.withResolvers(), release: Promise.withResolvers()};
  f.data.waitForOrders = gate;
  const collecting = f.tick(now);
  await gate.received.promise;
  const store = createCenterStore(f.db);
  const [owner] = store.accounts();
  owner.data.rooms.rows = roomRows([], owner, now);
  store.save(owner, 0);
  a.rooms[0].anchorId = id(367);
  owner.data.rooms.rows = roomRows(a.rooms, owner, now);
  store.save(owner, 0);
  gate.release.resolve();
  await collecting;
  checkPartial(f.view([a.accountId])[0], 120);
  assert.equal(store.accounts()[0].data.rooms.rows[0].orders, null);
  f.data.waitForOrders = null;
  f.data.count = 8;
  await f.tick(now + 1);
  const [updated] = f.view([a.accountId]);
  assert.equal(updated.anchorId, id(367));
  assert.equal(updated.orderCount, 8);
  assert.equal(updated.ordersAt, now + 1);
});

test('两户错时采样按较晚时刻核算同一快照中的实单，迟单补入且截止点之后的实单独立显示', async t => {
  const start = now - 10_000;
  const a = account(1, [room(1, 'A', start, 100)]);
  const b = account(2, [room(1, 'A', start, 60)]);
  const ids = [a.accountId, b.accountId];
  const f = await collect(t, [a, b], names, now);
  f.data.scheduleOrders = true;
  await f.connectOrders();
  const view = () => f.view(ids)[0];
  const {payments, reads, scans} = f.data;
  payments.push(payment(1, names.A, start, now - 3000), payment(2, names.A, now - 2000, now + 45_000),
    payment(3, names.A, now + 68_000, now + 69_000), payment(4, names.A, now + 73_000, now + 73_500),
    payment(5, names.A, now + 75_000, now + 75_500));
  await f.tick(now);
  const initial = {firstAt: now, through: now, spendFen: 160, orderCount: 1, unmatchedSpendFen: 0};
  assert.deepEqual(view().costBasis, initial);
  assert.deepEqual(reads[0].cutoffs, [now]);
  assert.deepEqual(reads[0].queries, [{name: names.A, from: start, to: null}]);
  a.rooms[0].reportedSpendFen = 114;
  b.rooms[0].reportedSpendFen = 66;
  await f.tick(now + 30_000);
  assert.deepEqual(reads[1].cutoffs, [now + 30_000]);
  assert.equal(reads[1].asOf, now);
  assert.deepEqual(view().costBasis, {...initial, unmatchedSpendFen: 20});
  assert.equal(view().ordersAt, now);
  assert.equal(view().sessionSpendFen, 180);
  assert.deepEqual(scans, [now]);
  await f.tick(now + 66_000);
  a.rooms[0].reportedSpendFen = 124;
  f.refresh([a.accountId]);
  await f.tick(now + 73_000);
  await f.tick(now + 80_000);
  const updated = {firstAt: now + 66_000, through: now + 73_000, spendFen: 190, orderCount: 3, unmatchedSpendFen: 0};
  const latest = view();
  assert.deepEqual(latest.costBasis, updated);
  assert.deepEqual(latest.spendByAccount, [{accountId: a.accountId, fen: 124, at: updated.through},
    {accountId: b.accountId, fen: 66, at: updated.firstAt}]);
  assert.deepEqual(reads[2].cutoffs, [updated.through]);
  assert.equal(latest.orderCount, 5);
  assert.equal(latest.ordersAt, now + 80_000);
  assert.equal(latest.observedAt, updated.through);
  assert.equal(latest.partial, false);
  latest.costBasis.spendFen = 999;
  assert.deepEqual(view().costBasis, updated);
  b.rooms[0].reportedSpendFen = 86;
  await f.tick(now + 90_000);
  assert.deepEqual(view().costBasis, {...updated, unmatchedSpendFen: 20});
  assert.equal(view().sessionSpendFen, 210);
  await f.restart();
  await f.tick(now + 91_000);
  assert.deepEqual(view().costBasis, {...updated, unmatchedSpendFen: 20});
  assert.deepEqual(scans, [now, now + 80_000]);
  assert.equal(reads.length, 3);
  for (const allowed of ids) {
    const [partial] = f.view([allowed]);
    assert.equal(partial.costBasis, null);
    assert.equal(partial.orderCount, null);
    assert.equal(partial.partial, true);
  }
  assert.doesNotMatch(JSON.stringify(f.snapshot(ids, 'summary')), /signature|合成姓名|[a-f0-9]{64}/u);
});

test('暂停场次零单保留核算证据，跨日下播按确认终值和结束时刻计入迟单，缺少官方消耗的场次不核算', async t => {
  const end = midnight + 30_000;
  const a = account(1, [{...room(1, 'A', now - 1000, 0), status: 'PAUSE'}]);
  const b = account(2, [{...room(2, 'B', midnight - 10_000, 300), status: 'END', endedAt: end}]);
  const c = account(3, [room(3, 'C', now, undefined)]);
  const ids = [a.accountId, b.accountId, c.accountId];
  const f = await collect(t, [a, b, c], names, now);
  await f.connectOrders();
  const byHost = host => f.view(ids).find(item => item.awemeId === host);
  f.data.payments.push(payment(1, names.B, midnight - 1, midnight + 2), payment(2, names.B, end, end + 1),
    payment(3, names.B, end - 1, now + 100_000));
  await f.tick(now);
  const received = f.data.reads[0];
  assert.deepEqual(received.queries.map((query, i) => [query.name, received.cutoffs[i]]),
    [[names.A, now], [names.B, null], [names.C, null]]);
  assert.deepEqual(byHost('A').costBasis, {firstAt: now, through: now, spendFen: 0, orderCount: 0, unmatchedSpendFen: 0});
  const final = {firstAt: end, through: end, spendFen: 300, orderCount: 1, unmatchedSpendFen: 0};
  assert.deepEqual(byHost('B').costBasis, final);
  assert.equal(byHost('C').sessionSpendFen, 0);
  assert.equal(byHost('C').costBasis, null);
  await f.tick(now + 240_000);
  assert.deepEqual(byHost('B').costBasis, {...final, orderCount: 2});
  assert.equal(byHost('B').orderCount, 2);
  assert.deepEqual(f.data.scans, [now, now, now + 240_000, now + 240_000]);
});

test('订单请求在途按户保留峰值，只计入核算后新增消耗，失报不使用旧样本', async t => {
  for (const [fen, expected] of [[145, 45], [90, 0], [0, 0], [undefined, null]]) {
    const a = account(1, [room(1, 'A', now - 1000, 100)]);
    const b = account(2, [room(1, 'A', now - 1000, 70)]);
    const ids = [a.accountId, b.accountId];
    const f = await collect(t, [a, b], names, now);
    f.data.orderRows = [{name: names.A, from: now - 1000, to: null, count: 3, partial: false,
      basis: {through: now, count: 3}}];
    const gate = {received: Promise.withResolvers(), release: Promise.withResolvers()};
    f.data.waitForOrders = gate;
    const collecting = f.tick(now);
    await gate.received.promise;
    assert.deepEqual(f.data.cutoffs, [[now]]);
    const store = createCenterStore(f.db);
    f.data.at += 1000;
    a.rooms[0].reportedSpendFen = fen;
    b.rooms[0].reportedSpendFen = 90;
    for (const [i, owner] of store.accounts().entries()) {
      const rows = roomRows([a, b][i].rooms, owner, f.data.at);
      owner.data.rooms = {...owner.data.rooms, at: f.data.at, rows};
      store.save(owner, 0);
    }
    gate.release.resolve();
    await collecting;
    const [current] = f.view(ids);
    assert.equal(current.orderCount, 3);
    assert.equal(current.ordersAt, now);
    if (expected === null) {
      assert.equal(current.costBasis, null);
      assert.ok(store.accounts().every(owner => !owner.data.rooms.rows[0].orders.basis));
    } else {
      assert.deepEqual(current.costBasis, {firstAt: now, through: now, spendFen: 170,
        orderCount: 3, unmatchedSpendFen: expected + 20});
      assert.equal(current.sessionSpendFen, 190 + expected);
      assert.equal(Object.hasOwn(current, 'reportRegressed'), false);
    }
  }
});

test('在播和暂停采样满五分钟立即失效，已下播仅在全部最新官方回执按户同值时沿用终值', async t => {
  const start = now - 600_000, end = now - 310_000;
  const closed = {...room(2, 'B', start, 110), status: 'END', endedAt: end};
  const a = account(1, [room(1, 'A', start, 210)]), b = account(2, [closed]);
  const c = account(3, [{...closed, reportedSpendFen: 190}]);
  const d = account(4, [{...room(3, 'C', start, 310), status: 'PAUSE'}]);
  const ids = [a.accountId, b.accountId, c.accountId, d.accountId];
  const f = await collect(t, [a, b, c, d], names, now);
  const host = name => f.view(ids).find(item => item.awemeId === name);
  f.data.asOf = now;
  f.data.orderRows = ['A', 'B', 'C'].map(key => ({name: names[key], from: start, to: key === 'B' ? end : null,
    count: 3, partial: false, ...(key !== 'B' && {basis: {through: now, count: 3}})}));
  await f.tick(now);
  const final = {firstAt: end, through: end, spendFen: 300, orderCount: 3, unmatchedSpendFen: 0};
  assert.deepEqual(host('B').costBasis, final);
  f.data.orderRows = null;
  for (const elapsed of [30_000, 60_000, 299_999]) {
    f.refresh(ids);
    await f.tick(now + elapsed);
  }
  assert.equal(host('A').costBasis.through, now);
  assert.equal(host('C').costBasis.through, now);
  await f.tick(now + 300_000);
  for (const key of ['A', 'C']) {
    assert.equal(host(key).costBasis, null);
    assert.equal(host(key).partial, false);
    assert.equal(host(key).ordersAt, now);
    assert.equal(host(key).orderCount, 3);
  }
  f.refresh(ids);
  await f.tick(now + 360_001);
  const store = createCenterStore(f.db);
  const stored = store.accounts()[1].data.rooms.rows[0].orders;
  assert.ok(f.data.at - stored.basis.at >= 300_000);
  assert.deepEqual(host('B').costBasis, final);
  assert.equal(f.data.queries.length, 3);
  await f.restart();
  await f.tick(now + 360_002);
  assert.deepEqual(host('B').costBasis, final);
  assert.equal(f.view([b.accountId])[0].costBasis, null);
  b.rooms[0].reportedSpendFen = 115;
  c.rooms[0].reportedSpendFen = 185;
  f.refresh(ids);
  await f.tick(now + 360_003);
  assert.equal(host('B').sessionSpendFen, 305);
  assert.equal(Object.hasOwn(host('B'), 'reportRegressed'), false);
  assert.equal(host('B').costBasis, null);
  assert.equal(host('B').orderCount, 3);
});

test('旧式行、无效截止点、数量冲突或部分实单不参与核算，订单中断后成功重读恢复', async t => {
  const start = now - 1000;
  const a = account(1, [room(1, 'A', start, 111)]);
  const f = await collect(t, [a], names, now);
  const view = () => f.view([a.accountId])[0];
  const row = {name: names.A, from: start, to: null, count: 3, partial: false};
  const through = now;
  for (const basis of [undefined, null, {through, count: -1}, {through, count: 1.5}, {through, count: 4},
    {through, count: 2}, {through: now - 1, count: 3}, {through: now + 1, count: 3},
    {through, count: 3, partial: true}, {through, count: '3'}]) {
    const store = createCenterStore(f.db);
    const [owner] = store.accounts();
    if (owner) {
      owner.data.rooms.rows[0].orders = null;
      store.save(owner, 0);
    }
    f.data.orderRows = [{...row, basis}];
    await f.tick(now);
    assert.equal(view().costBasis, null);
    assert.equal(view().orderCount, 3);
    assert.equal(view().sessionSpendFen, 111);
    assert.equal(view().partial, false);
  }
  f.data.orderRows = [{...row, partial: true, basis: {through: now + 30_000, count: 3}}];
  await f.tick(now + 30_000);
  assert.equal(view().partial, true);
  assert.equal(view().costBasis, null);
  f.data.orderRows = [{...row, basis: {through: now + 60_000, count: 3}}];
  await f.tick(now + 60_000);
  assert.equal(view().costBasis.through, now + 60_000);
  f.data.errors.set('orders/[object Object]', 503);
  await f.tick(now + 90_000);
  assert.equal(view().partial, true);
  assert.equal(view().ordersAt, now + 60_000);
  assert.equal(view().costBasis, null);
  f.data.errors.clear();
  f.data.orderRows = [{...row, count: 4, basis: {through: now + 90_000, count: 3}}];
  await f.tick(now + 95_000);
  assert.deepEqual(view().costBasis, {firstAt: now + 90_000, through: now + 90_000,
    spendFen: 111, orderCount: 3, unmatchedSpendFen: 0});
  assert.equal(view().orderCount, 4);
});

test('同一实单快照的总数改变立即清空原配对，跨场、撤户和等量换户不继承证据', async t => {
  const start = now - 10_000;
  const a = account(1, [room(1, 'A', start, 100)]);
  const b = account(2, [room(1, 'A', start, 50)]);
  const c = account(3, [room(1, 'A', start, 150)]);
  const ids = [a.accountId, b.accountId, c.accountId];
  const f = await collect(t, [a, b], names, now);
  const view = () => f.view(ids)[0];
  const row = {name: names.A, from: start, to: null, count: 3, partial: false};
  f.data.refresh = true;
  f.data.asOf = now;
  f.data.orderRows = [{...row, basis: {through: now, count: 3}}];
  await f.tick(now);
  assert.equal(view().costBasis.spendFen, 150);
  f.data.orderRows = [{...row, count: 4}];
  await f.tick(now + 30_000);
  assert.equal(view().costBasis, null);
  assert.equal(view().orderCount, 4);
  f.data.asOf = null;
  f.data.orderRows = [{...row, count: 5, basis: {through: now + 80_000, count: 5}}];
  await f.tick(now + 80_000);
  assert.equal(view().costBasis.orderCount, 5);
  f.data.accounts = [a];
  await f.tick(now + 140_000);
  assert.deepEqual(view().accountIds, [a.accountId]);
  assert.equal(view().costBasis, null);
  assert.equal(view().orderCount, null);
  f.data.accounts = [a, c];
  await f.tick(now + 200_000);
  assert.deepEqual(view().accountIds, [a.accountId, c.accountId]);
  assert.equal(view().orderCount, 5);
  assert.equal(view().costBasis, null);
  a.rooms = [room(7, 'A', now + 201_000, 90)];
  c.rooms = [room(7, 'A', now + 201_000, 30)];
  f.refresh([a.accountId, c.accountId]);
  await f.tick(now + 202_000);
  assert.equal(view().roomId, a.rooms[0].roomId);
  assert.equal(view().costBasis, null);
  assert.equal(view().orderCount, null);
});

test('同户消耗回退沿用峰值，分户实报相隔超过一分钟、金额溢出或旧库证据不全时不返回核算值', async t => {
  const a = account(1, [room(1, 'A', now - 2000, 30)]);
  const b = account(2, [room(1, 'A', now - 2000, 50)]);
  const ids = [a.accountId, b.accountId];
  const f = await collect(t, [a, b], names, now);
  await f.connectOrders();
  await f.tick(now);
  const view = () => f.view(ids)[0];
  const store = createCenterStore(f.db);
  const original = store.accounts();
  assert.equal(view().costBasis.spendFen, 80);
  f.data.at = now + 60_001;
  for (const elapsed of [60_000, 60_001]) {
    const [owner] = structuredClone(original);
    owner.data.rooms.at = owner.data.rooms.rows[0].observedAt = now + elapsed;
    store.save(owner, 0);
    assert.equal(view().costBasis?.spendFen ?? null, elapsed === 60_000 ? 80 : null);
  }
  for (const alter of [
    room => { delete room.orders.basis; },
    room => { room.orders.basis.fen++; },
    room => { room.orders.basis.accountId = a.accountId; },
    room => { room.orders.count++; },
    room => { room.orders.partial = true; },
    room => { room.reportedSpendFen = Number.MAX_SAFE_INTEGER; },
    room => { room.status = 'PAUSE'; },
    room => { room.observedAt = now - 1; },
    room => { room.reportedSpendFen++; },
  ]) {
    const [first, second] = structuredClone(original);
    alter(second.data.rooms.rows[0]);
    store.save(first, 0);
    store.save(second, 0);
    assert.equal(view().costBasis, null);
  }
  for (const owner of original) store.save(owner, 0);
  a.rooms[0].reportedSpendFen = 90;
  b.rooms[0].reportedSpendFen = 70;
  await f.tick(now + 65_000);
  assert.equal(view().costBasis.unmatchedSpendFen, 80);
  assert.equal(Object.hasOwn(view(), 'reportRegressed'), false);
  a.rooms[0].reportedSpendFen = 80;
  b.rooms[0].reportedSpendFen = 100;
  f.refresh(ids);
  await f.tick(now + 70_000);
  assert.deepEqual(view().costBasis, {firstAt: now, through: now, spendFen: 80, orderCount: 0, unmatchedSpendFen: 110});
  assert.equal(view().sessionSpendFen, 190);
  assert.deepEqual(view().spendByAccount, [
    {accountId: a.accountId, fen: 90, at: now + 70_000},
    {accountId: b.accountId, fen: 100, at: now + 70_000},
  ]);
  assert.equal(Object.hasOwn(view(), 'reportRegressed'), false);
  assert.equal(Object.hasOwn(view(), 'reportPeakFen'), false);
  assert.equal(Object.hasOwn(view(), 'rawReportedSpendFen'), false);
  assert.throws(() => roomRows([a.rooms[0], {...a.rooms[0], reportedSpendFen: 0}], store.accounts()[0], now + 71_000),
    /直播场次回执无效/u);
  assert.equal(Object.hasOwn(f.view([a.accountId])[0], 'reportRegressed'), false);
  checkPartial(f.view([a.accountId])[0], 90);
  assert.equal(Object.hasOwn(f.view([b.accountId])[0], 'reportRegressed'), false);
  await f.tick(now + 80_000);
  assert.deepEqual(view().costBasis, {firstAt: now + 70_000, through: now + 70_000,
    spendFen: 190, orderCount: 0, unmatchedSpendFen: 0});
  assert.equal(Object.hasOwn(view(), 'reportRegressed'), false);
  a.rooms[0].reportedSpendFen = 100;
  await f.tick(now + 160_000);
  assert.deepEqual(view().costBasis, {firstAt: now + 160_000, through: now + 160_000,
    spendFen: 200, orderCount: 0, unmatchedSpendFen: 0});
  assert.equal(Object.hasOwn(view(), 'reportRegressed'), false);
  a.rooms[0].reportedSpendFen = 110;
  f.refresh([a.accountId]);
  await f.tick(now + 160_000);
  assert.equal(view().reportRegressed, true);
  assert.equal(view().costBasis, null);
  f.refresh([a.accountId]);
  await f.tick(now + 160_001);
  assert.equal(Object.hasOwn(view(), 'reportRegressed'), false);
});

async function batchFixture(t, size, at) {
  const labels = {};
  const rooms = Array.from({length: size}, (_, i) => {
    const host = String.fromCodePoint(0x4e00 + i);
    labels[host] = '合成场次姓名' + i;
    return room(i, host, at - 30_000, 100);
  });
  const earlier = account(1, rooms.slice(0, 64));
  const later = account(2, rooms.slice(64));
  const related = account(3, later.rooms.map(row => ({...row, reportedSpendFen: 40})));
  const ids = [earlier.accountId, later.accountId, related.accountId];
  const f = await collect(t, [earlier, later, related], labels, at);
  f.data.scheduleOrders = true;
  await f.connectOrders();
  const target = later.rooms[0];
  const view = () => f.view(ids).find(row => row.roomId === target.roomId);
  return {f, ids, later, related, target, view, name: labels[target.awemeId]};
}

async function beforeRenewal(t, remainingMs) {
  const fixture = await batchFixture(t, 100, now);
  const {f, later, related, name} = fixture;
  const at = now + 80_500;
  const renewAt = at + remainingMs;
  f.data.payments.push(payment(1, name, now - 1000, now - 500), payment(2, name, at - 1000, at - 500));
  await f.tick(now);
  await f.tick(now + 1000);
  await f.restart();
  await f.tick(renewAt - 60_000);
  await f.tick(now + 30_000);
  await f.tick(now + 31_000);
  const ids = [later.accountId, related.accountId];
  f.refresh(ids);
  await f.tick(at - 27_455);
  assert.equal(fixture.view().observedAt, at - 27_455);
  assert.equal(fixture.view().ordersAt, now);
  assert.deepEqual(f.data.reads.map(read => read.queries.length), [64, 36, 64, 36]);
  assert.deepEqual(f.data.scans, [now]);
  return {...fixture, at, renewAt, readyAt: renewAt + 8400, selected: ids};
}

test('复核前只推迟多批在播的新扫描，预留时间按最后一批在播计算且最多十秒', async t => {
  const {f, ids} = await batchFixture(t, 641, now);
  await f.tick(now);
  const store = createCenterStore(f.db);
  const at = now + 80_000;
  const groups = roomGroups(store.accounts(), at, f.data.orderNames);
  assert.equal(groups.length, 641);
  const batch = (size, remaining) => dueOrders(groups.slice(0, size), at, at + remaining).length;
  assert.equal(dueOrders(groups, at).length, 64);
  assert.equal(batch(64, 1), 64);
  for (const [size, margin] of [[65, 3000], [128, 3000], [129, 4000], [641, 10_000]]) {
    assert.equal(batch(size, margin), 0);
    assert.equal(batch(size, margin + 1), 64);
  }
  assert.equal(dueOrders(groups, now + 79_999, at).length, 64);
  assert.equal(f.view(ids).filter(row => row.costBasis).length, 64);
  const accounts = store.accounts();
  for (const owner of accounts) {
    for (const row of owner.data.rooms.rows) {
      if (row.roomId >= id(1063)) Object.assign(row, {status: 'END', endedAt: now});
    }
  }
  const closed = roomGroups(accounts, at, f.data.orderNames);
  assert.equal(closed.filter(group => group.query?.to === null).length, 63);
  assert.deepEqual(dueOrders(closed, at, at + 1), []);
  for (const owner of accounts) {
    for (const row of owner.data.rooms.rows) row.orders = null;
  }
  const first = dueOrders(roomGroups(accounts, at, f.data.orderNames), at, at + 1);
  assert.equal(first.length, 64);
  assert.equal(first.filter(group => group.query.to === null).length, 63);
});

test('复核前剩余不到两秒时，已有完整快照的后续在播批次继续复用，实单扫描仍为一次', async t => {
  const {f, ids} = await batchFixture(t, 129, now);
  await f.tick(now);
  await f.tick(now + 58_500);
  await f.tick(now + 59_500);
  assert.deepEqual(f.data.scans, [now]);
  assert.deepEqual(f.data.reads.map(read => read.queries.length), [64, 64, 64]);
  const rooms = f.view(ids);
  assert.equal(rooms.length, 129);
  assert.ok(rooms.every(row => row.ordersAt === now && row.costBasis?.through === now));
});

test('一百场首批距目录复核 1944 毫秒时等待复核完成，后批只沿用本轮重新核实的采样', async t => {
  const {f, ids, target, view, at, renewAt, readyAt, selected} = await beforeRenewal(t, 1944);
  const {reads, scans} = f.data;
  await f.tick(at);
  target.reportedSpendFen += 20;
  f.refresh(selected);
  await f.tick(at + 440);
  assert.equal(view().observedAt, at + 440);
  assert.equal(view().ordersAt, now);
  assert.equal(reads.length, 4);
  assert.deepEqual(scans, [now]);
  const directory = f.pause('/directory');
  const collecting = f.tick(renewAt);
  await directory.arrived;
  assert.equal(reads.length, 4);
  f.data.at = readyAt;
  directory.resume();
  await collecting;
  assert.equal(createCenterStore(f.db).verifiedAt(), readyAt);
  assert.equal(reads.length, 5);
  assert.equal(view().ordersAt, now);
  target.reportedSpendFen += 30;
  f.refresh(selected);
  await f.tick(readyAt + 1000);
  assert.deepEqual(reads.slice(4).map(read => [read.at, read.asOf, read.queries.length]),
    [[readyAt, readyAt, 64], [readyAt + 1000, readyAt, 36]]);
  assert.ok(reads[5].cutoffs.every(cutoff => cutoff === at + 440));
  assert.deepEqual(scans, [now, readyAt]);
  assert.equal(view().orderCount, 2);
  assert.deepEqual(view().costBasis, {firstAt: at + 440, through: at + 440, spendFen: 160,
    orderCount: 2, unmatchedSpendFen: 30});
  assert.equal(f.view(ids).filter(row => row.ordersAt === readyAt && row.costBasis).length, 100);
  assert.equal(f.view([selected[0]])[0].orderCount, null);
});

test('推迟期间撤销后批授权不再查询，重新授权后等新快照核算', async t => {
  const {f, target, view, name, at, renewAt, selected} = await beforeRenewal(t, 1944);
  const original = f.data.accounts;
  await f.tick(at);
  f.data.accounts = original.slice(0, 1);
  await f.tick(renewAt);
  const store = createCenterStore(f.db);
  assert.ok(selected.every(id => !store.exists(id)));
  assert.equal(view(), undefined);
  assert.deepEqual(f.data.scans, [now, renewAt]);
  assert.equal(f.data.reads.length, 5);
  assert.ok(f.data.reads[4].queries.every(query => query.name !== name));
  target.reportedSpendFen = 180;
  f.data.accounts = original;
  await f.tick(renewAt + 60_000);
  assert.equal(view().orderCount, 2);
  assert.equal(view().costBasis, null);
  assert.equal(view().sessionSpendFen, 220);
  await f.tick(renewAt + 80_000);
  await f.tick(renewAt + 81_000);
  assert.equal(view().ordersAt, renewAt + 80_000);
  assert.equal(view().costBasis.spendFen, 220);
  assert.deepEqual(f.data.scans, [now, renewAt, renewAt + 80_000]);
});

test('慢扫描回执跨目录复核不落库，下一代重读无法配对的快照保持空值，刷新后恢复', {timeout: 15_000}, async t => {
  const {f, ids, target, view, at, renewAt, readyAt, selected} = await beforeRenewal(t, 5100);
  const {reads, scans} = f.data;
  const page = f.pause('/payments');
  const collecting = f.tick(at);
  await page.arrived;
  await collecting;
  assert.equal(reads.length, 5);
  assert.deepEqual(scans, [now, at]);
  target.reportedSpendFen += 50;
  f.refresh(selected);
  const directory = f.pause('/directory'), rooms = f.pause('/rooms');
  const renewing = f.tick(renewAt);
  await directory.arrived;
  f.data.at = readyAt;
  directory.resume();
  await rooms.arrived;
  const store = createCenterStore(f.db);
  assert.equal(store.verifiedAt(), readyAt);
  page.resume();
  rooms.resume();
  await renewing;
  assert.equal(reads[4].asOf, at);
  assert.ok(f.view(ids).every(row => row.ordersAt === now));
  assert.ok(store.accounts().every(row => row.data.rooms.rows.every(room => room.orders.asOf === now)));
  await f.tick(readyAt + 1000);
  await f.tick(readyAt + 2000);
  assert.deepEqual(reads.slice(4).map(read => read.queries.length), [64, 64, 36]);
  assert.ok(reads[6].cutoffs.every(value => value === readyAt));
  assert.deepEqual(scans, [now, at]);
  assert.equal(view().ordersAt, at);
  assert.equal(view().orderCount, 2);
  assert.equal(view().costBasis, null);
  assert.ok(store.accounts().slice(1).every(row => row.data.rooms.rows.every(room => !room.orders.basis)));
  await f.tick(at + 80_000);
  await f.tick(at + 81_000);
  assert.deepEqual(scans, [now, at, at + 80_000]);
  assert.equal(view().ordersAt, at + 80_000);
  assert.equal(view().costBasis.spendFen, 190);
  assert.equal(view().costBasis.orderCount, 2);
  assert.equal(f.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
});

test('一百场在播连续跨批次共用实单快照，第二批在快照后一秒更新时仍按首批前的分户采样核算', async t => {
  const {f, ids, later, related, view, name} = await batchFixture(t, 100, now);
  const {payments, reads, scans} = f.data;
  const next = now + 80_000;
  payments.push(payment(1, name, now - 9000, now - 8000), payment(2, name, next - 29_000, next - 4000),
    payment(3, name, next - 10_000, next - 3000), payment(4, name, next + 22_000, next + 23_000));
  const checked = [];
  for (let second = 0; second <= 241; second++) {
    if (second === 21) f.refresh([later.accountId, related.accountId]);
    if (second === 81 || second === 161) {
      for (const row of later.rooms) row.reportedSpendFen += second === 81 ? 25 : 15;
    }
    await f.tick(now + second * 1000);
    if (!second) continue;
    const current = view();
    const cycle = Math.floor((second - 1) / 80);
    const asOf = now + cycle * 80_000;
    assert.equal(current.ordersAt, asOf);
    assert.equal(current.partial, false);
    assert.equal(current.orderCount, [1, 3, 4, 4][cycle]);
    const through = cycle ? asOf - 19_000 : asOf;
    const spendFen = [140, 140, 165, 180][cycle];
    assert.deepEqual(current.costBasis, {firstAt: through, through, spendFen, orderCount: [1, 2, 4, 4][cycle],
      unmatchedSpendFen: current.sessionSpendFen - spendFen});
    if (second % 80 !== 1) continue;
    const rooms = f.view(ids);
    assert.equal(rooms.length, 100);
    assert.ok(rooms.every(row => row.costBasis && row.ordersAt === asOf && row.partial === false));
    assert.ok(rooms.filter(row => row.accountIds.length === 2).every(row => row.costBasis.through === through));
    assert.ok(reads.at(-1).cutoffs.every(cutoff => cutoff === through));
    assert.equal(f.view([later.accountId])[0].costBasis, null);
    assert.equal(f.view([later.accountId])[0].orderCount, null);
    checked.push([second, current.sessionSpendFen, current.costBasis.unmatchedSpendFen]);
  }
  assert.deepEqual(checked, [[1, 140, 0], [81, 165, 25], [161, 180, 15], [241, 180, 0]]);
  assert.deepEqual(scans, [now, next, next + 80_000, next + 160_000]);
  assert.deepEqual(reads.map(row => row.queries.length), Array.from({length: 7}, () => [64, 36]).flat());
  assert.equal(f.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  t.diagnostic(JSON.stringify({场次总数: 100, 轮询: 242, 中心查询: reads.length, 订单请求: scans.length, 第二批核算: checked}));
});

test('三批共用一次扫描，暂停场次逐户复核，首批后两次更新都不能覆盖最初核算金额', async t => {
  const {f, ids, later, related} = await batchFixture(t, 129, now);
  for (const owner of [later, related]) owner.rooms.at(-1).status = 'PAUSE';
  await f.tick(now);
  assert.equal(f.view(ids).filter(row => row.costBasis).length, 64);
  for (let i = 1; i <= 2; i++) {
    for (const owner of [later, related]) {
      for (const row of owner.rooms) row.reportedSpendFen += 10;
    }
    f.refresh([later.accountId, related.accountId]);
    await f.tick(now + 1000 * i);
    const rows = f.view(ids);
    assert.equal(rows.filter(row => row.costBasis).length, i === 1 ? 128 : 129);
    const last = rows.find(row => row.status === 'PAUSE');
    if (i === 1) {
      assert.equal(last.orderCount, null);
      assert.equal(last.costBasis, null);
    } else {
      assert.deepEqual(last.costBasis, {firstAt: now, through: now, spendFen: 140, orderCount: 0, unmatchedSpendFen: 40});
      assert.equal(last.sessionSpendFen, 180);
      assert.equal(last.ordersAt, now);
      assert.equal(f.view([later.accountId]).find(row => row.status === 'PAUSE').costBasis, null);
    }
  }
  assert.deepEqual(f.data.reads.map(read => read.queries.length), [64, 64, 1]);
  assert.deepEqual(f.data.scans, [now]);
  assert.doesNotMatch(JSON.stringify(f.snapshot(ids, 'summary')), /合成场次姓名|signature|stamp|[a-f0-9]{64}/u);
});

test('批次之间同户消耗回退仍按首批采样核算，另一户仅计入新增消耗', async t => {
  const {f, later, related, target, view, name} = await batchFixture(t, 65, now);
  f.data.payments.push(payment(1, name, now - 4000, now - 3000));
  await f.tick(now);
  assert.equal(view().orderCount, null);
  target.reportedSpendFen = 90;
  related.rooms[0].reportedSpendFen = 90;
  f.refresh([later.accountId, related.accountId]);
  await f.tick(now + 1000);
  const current = view();
  assert.equal(current.orderCount, 1);
  assert.equal(current.sessionSpendFen, 190);
  assert.equal(Object.hasOwn(current, 'reportRegressed'), false);
  assert.deepEqual(current.costBasis, {firstAt: now, through: now, spendFen: 140, orderCount: 1, unmatchedSpendFen: 50});
  assert.deepEqual(f.data.scans, [now]);
  const stored = createCenterStore(f.db).accounts().flatMap(owner =>
    owner.data.rooms.rows.filter(row => row.roomId === target.roomId).map(row => row.orders.basis));
  assert.deepEqual(stored.map(({accountId, at, fen}) => [accountId, at, fen]),
    [[later.accountId, now, 100], [related.accountId, now, 40]]);
});

test('分批间撤户、退出房间、缺报、重启或变更归属均不得沿用旧采样', async t => {
  for (const mode of ['等量换户', '退出后恢复', '首批缺报', '后续缺报', '重启', '主播改变', '授权变动']) {
    const {f, later, related, target, view, name} = await batchFixture(t, 65, now);
    const selected = [later.accountId, related.accountId];
    f.data.payments.push(payment(1, name, now - 4000, now - 3000));
    if (mode === '首批缺报') delete target.reportedSpendFen;
    await f.tick(now);
    assert.equal(view().orderCount, null);
    let elapsed = 1000;
    if (mode === '重启') {
      await f.restart();
      elapsed = 21_000;
    } else if (mode === '等量换户') {
      f.data.accounts[2] = account(4, [{...target, reportedSpendFen: 80}]);
      elapsed = 60_000;
    } else if (mode === '退出后恢复' || mode === '主播改变') {
      const withdrawn = related.rooms.pop();
      later.rooms.pop();
      f.refresh(selected);
      await f.tick(now + 500);
      assert.equal(view(), undefined);
      if (mode === '主播改变') withdrawn.anchorId = target.anchorId = id(8000);
      later.rooms.push(target);
      related.rooms.push(withdrawn);
    } else if (mode === '授权变动') {
      const store = createCenterStore(f.db);
      const owner = store.accounts()[1];
      owner.data.awemes.at = now + 100;
      store.save(owner, 0);
    }
    target.reportedSpendFen = mode === '后续缺报' ? undefined : 125;
    related.rooms[0].reportedSpendFen = 90;
    if (mode !== '重启' && mode !== '等量换户') f.refresh(selected);
    await f.tick(now + elapsed);
    const current = view();
    assert.equal(current.costBasis, null, mode);
    assert.equal(current.orderCount, mode === '等量换户' ? null : 1, mode);
    assert.equal(f.data.scans.length, 1, mode);
    if (mode === '等量换户') {
      const [replaced] = f.view([later.accountId, id(4)]);
      assert.equal(replaced.orderCount, 1);
      assert.equal(replaced.costBasis, null);
    }
    for (const owner of createCenterStore(f.db).accounts()) {
      const same = owner.data.rooms.rows.find(row => row.roomId === target.roomId);
      if (same) assert.equal(same.orders?.basis, undefined, mode);
    }
  }
});

test('换日和快照过期按实际新观测核算，跨批不延长旧截止时间', async t => {
  for (const at of [now, midnight - 1000]) {
    const {f, later, related, target, view} = await batchFixture(t, 65, at);
    await f.tick(at);
    target.reportedSpendFen += 33;
    f.refresh([later.accountId, related.accountId]);
    const end = at + (at === now ? 80_000 : 40_000);
    await f.tick(end);
    if (view().orderCount === null) await f.tick(end + 1000);
    assert.equal(view().ordersAt, end);
    assert.deepEqual(view().costBasis, {firstAt: end, through: end, spendFen: 173, orderCount: 0, unmatchedSpendFen: 0});
    assert.deepEqual(f.data.scans, at === now ? [at, end] : [at, end, end]);
  }
});

test('首批缺少刷新时间、部分实单或第二批丢失刷新时间时不沿用跨批证据', async t => {
  for (const mode of ['无刷新时间', '首批部分', '次批缺刷新时间']) {
    const closed = Array.from({length: 64}, (_, i) => ({
      ...room(i, 'A', now - 100_000 + i * 1000, 20), status: 'END', endedAt: now - 99_000 + i * 1000,
    }));
    const active = room(64, 'B', now - 80_000, 80);
    const a = account(1, [...closed, active]);
    const f = await collect(t, [a], names, now);
    f.data.asOf = now;
    f.data.refresh = mode !== '无刷新时间';
    f.data.orderRows = closed.map((row, i) => ({name: names.A, from: row.startedAt, to: row.endedAt,
      count: 2, partial: mode === '首批部分' && i === 0}));
    await f.tick(now);
    const view = () => f.view([a.accountId]).find(row => row.roomId === active.roomId);
    assert.equal(view().orderCount, null);
    active.reportedSpendFen = 92;
    f.refresh([a.accountId]);
    f.data.refresh = mode !== '次批缺刷新时间';
    f.data.orderRows = [{name: names.B, from: active.startedAt, to: null, count: 1,
      partial: false, basis: {through: now, count: 1}}];
    await f.tick(now + 1000);
    assert.deepEqual(f.data.queries.map(row => row.batch.length), [64, 1]);
    assert.deepEqual(f.data.cutoffs[1], [mode === '次批缺刷新时间' ? now : now + 1000]);
    assert.equal(view().orderCount, 1);
    assert.equal(view().costBasis, null);
  }
});

test('跨批期间原分户证据被改写时签名校验失败，禁止沿用原采样金额', async t => {
  const {f, later, related, target, view} = await batchFixture(t, 65, now);
  await f.tick(now);
  await f.tick(now + 1000);
  f.refresh([later.accountId, related.accountId]);
  for (const time of [30_000, 31_000, 61_000, 80_000]) await f.tick(now + time);
  assert.equal(view().costBasis.spendFen, 140);
  const store = createCenterStore(f.db);
  const owner = store.accounts().find(row => row.accountId === later.accountId);
  owner.data.rooms.rows[0].orders.basis.fen--;
  store.save(owner, 0);
  assert.equal(view().costBasis, null);
  target.reportedSpendFen += 10;
  await f.tick(now + 81_000);
  assert.deepEqual(f.data.reads.at(-1).cutoffs, [now + 81_000]);
  assert.equal(view().ordersAt, now + 80_000);
  assert.equal(view().orderCount, 0);
  assert.equal(view().costBasis, null);
  assert.deepEqual(f.data.scans, [now, now + 80_000]);
});
