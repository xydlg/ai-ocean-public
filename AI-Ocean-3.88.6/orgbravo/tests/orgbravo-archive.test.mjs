import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createOrderBinding, roomRows} from '../src/orgbravo/center-rooms.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {createCenter} from '../src/orgbravo/center.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const dayMs = 86_400_000;
const midnight = Date.parse('2026-12-12T00:00:00+08:00');
const initial = midnight + 12 * 3_600_000;
const today = '2026-12-12';
const a = '98765432100000000000000000000001';
const b = '98765432100000000000000000000002';
const roomId = '98765432100000000001';
const awemeId = 'synthetic_host';
const anchorId = '98765432100000000002';
const crmId = '98765432100000000000000000000003';
const business = '合成业务姓名';
const config = {orderNames: {[awemeId]: business}, orderAnchorIds: {[crmId]: business}};
const labels = {[awemeId]: '合成显示名'};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'td-archive-'));
  const file = join(directory, 'archive.sqlite');
  let db, archive, at = initial;
  function open(settings) {
    db?.close();
    db = new DatabaseSync(file);
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
    archive = createSessionArchive({db, now: () => at, orderBinding: createOrderBinding(settings)});
  }
  t.after(() => {
    try { db?.close(); }
    finally { rmSync(directory, {recursive: true, force: true}); }
  });
  open(config);
  return {
    open, setTime(time) { at = time; }, get db() { return db; },
    record(full) { archive.record(full); },
    read(day, full, allowedIds, labels) { return archive.read({day, full, allowedIds, labels}); },
    rows: () => db.prepare('SELECT * FROM td_session_archive ORDER BY endedAt,roomId').all(),
    changes: () => db.prepare('SELECT total_changes() AS n').get().n,
  };
}

function ended(at) {
  const endedAt = at - 3_600_000;
  return {roomId, awemeId, anchorId, name: '合成昵称', accountIds: [b, a], startedAt: endedAt - 600_000,
    status: 'END', endedAt, observedAt: at, ordersAt: at - 20_000, sessionSpendFen: 300, orderCount: 2,
    partial: false, spendByAccount: [{accountId: a, at, fen: 100}, {accountId: b, at: at - 100_000, fen: 200}],
    costBasis: {firstAt: endedAt, through: endedAt, spendFen: 300, orderCount: 2, unmatchedSpendFen: 0}};
}

function summary(at, rooms) {
  const accounts = [a, b].map(accountId => ({accountId, awemes: [{awemeId, name: '合成昵称'}]}));
  return {company: 'orgbravo', version: '2.0', asOf: at, accounts, rooms, health: {directoryReady: true,
    directoryAt: at - 5_000, ordersEnabled: true, directory: {accounts: 2, rooms: 2, awemes: 2}}};
}

function expected(room, anchorName) {
  const {roomId, awemeId, accountIds, startedAt, endedAt, observedAt, ordersAt, sessionSpendFen, orderCount} = room;
  return {roomId, awemeId, anchorName, accountIds: [...accountIds].sort(), startedAt, endedAt, observedAt, ordersAt,
    sessionSpendFen, orderCount};
}

test('首次建表只归档核实的终值，分户采样时刻不同，重复回执、读取和重启均不重复写入', t => {
  const f = fixture(t);
  const room = ended(initial);
  const full = summary(initial, [room]);
  const before = structuredClone(full);
  assert.deepEqual(f.read(today, full, [a, b], labels).rows, []);
  f.record(full);
  const writes = f.changes();
  assert.equal(writes, 1);
  for (let i = 0; i < 5; i++) f.record(full);
  assert.equal(f.changes(), writes);
  const stored = f.rows();
  assert.equal(stored.length, 1);
  for (const word of [business, crmId, labels[awemeId], room.name, 'spendByAccount', 'costBasis']) {
    assert.equal(JSON.stringify(stored).includes(word), false);
  }
  f.db.exec('PRAGMA query_only=ON');
  f.setTime(initial + 1000);
  const result = f.read(today, full, [b, a], labels);
  assert.deepEqual(result, {day: today, asOf: initial + 1000, truncated: false, rows: [expected(room, labels[awemeId])]});
  result.rows[0].accountIds.pop();
  assert.deepEqual(f.read(today, full, [a, b], undefined).rows, [expected(room, null)]);
  assert.deepEqual(full, before);
  assert.equal(f.changes(), writes);
  f.open(config);
  f.record(full);
  assert.equal(f.changes(), 0);
  assert.deepEqual(f.rows(), stored);
  assert.deepEqual(f.read(today, full, [a, b], {[awemeId]: '新显示名'}).rows, [expected(room, '新显示名')]);
  assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('按北京下播日跨月跨年保留三十个自然日，开播日和观测日均不参与日期归类', t => {
  const f = fixture(t);
  const at = midnight + 180_000;
  f.setTime(at);
  const finish = (id, endedAt) => {
    const room = {...ended(at), roomId: id, startedAt: endedAt - 30_000, endedAt};
    Object.assign(room.costBasis, {firstAt: endedAt, through: endedAt});
    return room;
  };
  const yesterday = finish('111', midnight - 30_000), exact = finish('112', midnight);
  const full = summary(at, [yesterday, exact]);
  f.record(full);
  assert.deepEqual(f.read('2026-12-11', full, [a, b], labels).rows, [expected(yesterday, labels[awemeId])]);
  assert.deepEqual(f.read(today, full, [a, b], labels).rows, [expected(exact, labels[awemeId])]);
  for (const day of ['2026-11-31', '2026-12-13', '2026-11-12', '2026-12-1', ' 2026-12-12',
    '2026-12-12T00:00:00', '2026-12-12\n', '', 20261212, undefined, null, [today]]) {
    assert.throws(() => f.read(day, full, [a, b], labels), {status: 400});
  }
  f.open(config);
  for (const days of [28, 29, 30]) {
    const time = midnight + days * dayMs;
    f.setTime(time);
    const current = summary(time, []);
    f.record(current);
    assert.equal(f.rows().length, 30 - days);
    const earliest = beijingDay(time - 29 * dayMs);
    assert.equal(f.read(earliest, current, [a, b], labels).rows.length, days === 30 ? 0 : 1);
    assert.throws(() => f.read(beijingDay(time - 30 * dayMs), current, [a, b], labels), {status: 400});
  }
});

test('同场迟单和官方消耗修订各按自己的观测时间更新，回退、同时间冲突和缺数不沿用旧值', t => {
  const f = fixture(t);
  const original = ended(initial);
  f.record(summary(initial, [original]));
  const at = initial + 30_000;
  f.setTime(at);
  const revised = structuredClone(original);
  revised.ordersAt = at;
  revised.orderCount = revised.costBasis.orderCount = 4;
  const late = summary(at, [revised]);
  assert.deepEqual(f.read(today, late, [a, b], labels).rows, []);
  f.record(late);
  assert.deepEqual(f.read(today, late, [a, b], labels).rows, [expected(revised, labels[awemeId])]);
  revised.observedAt = revised.spendByAccount[0].at = at;
  revised.spendByAccount[0].fen = 150;
  revised.costBasis.spendFen = revised.sessionSpendFen = 350;
  f.record(late);
  const stored = f.rows();
  assert.equal(stored.length, 1);
  assert.deepEqual([stored[0].sessionSpendFen, stored[0].orderCount], [350, 4]);
  for (const change of [
    row => { row.ordersAt--; },
    row => { row.observedAt--; row.spendByAccount[0].at--; },
    row => { row.orderCount = row.costBasis.orderCount = 7; },
    row => { row.sessionSpendFen = row.costBasis.spendFen = 450; row.spendByAccount[0].fen += 100; },
    row => { row.costBasis = null; },
    row => { row.status = 'LIVING'; row.endedAt = null; },
  ]) {
    const row = structuredClone(revised);
    change(row);
    const current = summary(at, [row]);
    f.record(current);
    assert.deepEqual(f.read(today, current, [a, b], labels).rows, []);
    assert.deepEqual(f.rows(), stored);
  }
  f.setTime(initial);
  f.record(summary(initial, [original]));
  assert.deepEqual(f.read(today, summary(initial, [original]), [a, b], labels).rows, []);
  assert.deepEqual(f.rows(), stored);
  f.setTime(at);
  assert.deepEqual(f.read(today, late, [a, b], labels).rows, [expected(revised, labels[awemeId])]);
});

test('异常关联、业务核算字段、实报缺口、过期及重复房间均不落库，已核实的零值保留', t => {
  const f = fixture(t);
  for (const change of [
    row => { row.partial = true; },
    row => { row.mixed = true; },
    row => { row.anchorId = null; },
    row => { row.startedAt = row.endedAt; },
    row => { row.observedAt++; },
    row => { row.ordersAt = initial + 1; },
    row => { row.ordersAt = initial - 600_000; },
    row => { row.accountIds = [a, a]; },
    row => { row.accountIds = [a, '001']; },
    row => { row.spendByAccount.pop(); },
    row => { row.spendByAccount[1].accountId = a; },
    row => { row.spendByAccount[1].fen++; },
    row => { row.spendByAccount[0].at--; },
    row => { row.spendByAccount[1].at = initial - 300_000; },
    row => { row.spendByAccount[1].at = initial + 1; },
    row => { row.orderCount = row.costBasis.orderCount = Number.MAX_SAFE_INTEGER + 1; },
    row => { delete row.costBasis; },
    row => { row.costBasis.through--; },
    row => { row.costBasis.firstAt--; },
    row => { row.costBasis.spendFen++; },
    row => { row.costBasis.orderCount++; },
    row => { row.costBasis.unmatchedSpendFen = 1; },
    row => { row.costBasis.extra = true; },
  ]) {
    const row = ended(initial);
    change(row);
    f.record(summary(initial, [row]));
    assert.equal(f.changes(), 0);
  }
  const zero = ended(initial);
  zero.orderCount = zero.costBasis.orderCount = zero.sessionSpendFen = zero.costBasis.spendFen = 0;
  for (const entry of zero.spendByAccount) entry.fen = 0;
  f.record(summary(initial, [zero, {...zero}]));
  assert.equal(f.changes(), 0);
  const full = summary(initial, [zero]);
  f.record(full);
  assert.deepEqual(f.read(today, full, [a, b], labels).rows, [expected(zero, labels[awemeId])]);
});

test('跨日读取复核全量目录、每户的抖音号、设备权限和当前订单身份，切换展示名不影响授权', t => {
  const f = fixture(t);
  const original = ended(initial);
  f.record(summary(initial, [original]));
  const later = initial + dayMs;
  f.setTime(later);
  const current = summary(later, []);
  const read = (full, ids) => f.read(today, full, ids, labels);
  assert.deepEqual(read(current, [a, b]).rows, [expected(original, labels[awemeId])]);
  for (const ids of [[a], [b], []]) {
    assert.deepEqual(read(current, ids), {day: today, asOf: later, rows: [], truncated: false});
  }
  const rebound = summary(later, []);
  rebound.accounts[1].awemes = [{awemeId: 'another'}];
  assert.deepEqual(read(rebound, [a, b]).rows, []);
  const missing = summary(later, []);
  missing.accounts.pop();
  missing.health.directory = {accounts: 1, awemes: 1, rooms: 1};
  assert.deepEqual(read(missing, [a]).rows, []);
  const other = {...ended(later), roomId: '105', anchorId: '983'};
  assert.deepEqual(read(summary(later, [other]), [a, b]).rows, []);
  for (const settings of [
    {orderNames: {}},
    {orderNames: {[awemeId]: '其他业务姓名'}},
    {orderNames: config.orderNames},
    {...config, orderAnchorIds: {}},
    {...config, orderAnchorIds: {'98765432100000000000000000000004': business}},
  ]) {
    f.open(settings);
    assert.deepEqual(read(current, [a, b]).rows, []);
  }
  f.open({...config, orderNames: {another: '其他姓名', ...config.orderNames},
    orderAnchorIds: {'993': '其他姓名', ...config.orderAnchorIds}});
  assert.deepEqual(read(current, [a, b]).rows, [expected(original, labels[awemeId])]);
  for (const change of [
    value => { value.company = 'invalid'; },
    value => { value.demo = true; },
    value => { value.health.directoryReady = false; },
    value => { value.health.ordersEnabled = false; },
    value => { value.health.collectorError = '合成异常'; },
    value => { value.health.directoryAt = later + 1; },
    value => { value.health.directoryAt = later - 300_000; },
    value => { value.asOf = later - 300_000; },
    value => { value.asOf++; },
    value => { value.accounts[1].accountId = a; },
    value => { value.accounts.pop(); },
    value => { value.health.directory.awemes--; },
    value => { value.health.directory.rooms--; },
  ]) {
    const full = summary(later, [{...ended(later), roomId: '123'}]);
    change(full);
    f.record(full);
    assert.throws(() => read(full, [a, b]), {status: 503});
    assert.equal(f.changes(), 0);
  }
  for (const ids of [null, [a, a], [Number(a)]]) assert.throws(() => read(current, ids), {status: 503});
});

test('同房换主播和换户的回执单独保存，撤销旧身份后跨日和重启均不会混用', t => {
  const f = fixture(t);
  const original = ended(initial);
  f.record(summary(initial, [original]));
  const at = initial + 40_000;
  f.setTime(at);
  const different = structuredClone(original);
  different.anchorId = '98765432100000000003';
  different.observedAt = different.ordersAt = different.spendByAccount[0].at = at;
  different.accountIds = [a];
  different.spendByAccount.length = 1;
  different.sessionSpendFen = different.costBasis.spendFen = 100;
  different.orderCount = different.costBasis.orderCount = 1;
  const full = summary(at, [different]);
  assert.deepEqual(f.read(today, full, [a, b], labels).rows, []);
  f.record(full);
  assert.deepEqual(f.read(today, full, [a], labels).rows, [expected(different, labels[awemeId])]);
  assert.deepEqual(f.read(today, full, [b], labels).rows, []);
  assert.deepEqual(f.rows().map(row => [row.active, row.sessionSpendFen, row.orderCount]).sort(), [[0, 300, 2], [1, 100, 1]]);
  f.open(config);
  const prior = summary(at, [original]);
  f.record(prior);
  assert.deepEqual(f.read(today, prior, [a, b], labels).rows, []);
  f.setTime(at + dayMs);
  const nextDay = summary(at + dayMs, []);
  assert.deepEqual(f.read(today, nextDay, [a, b], labels).rows, [expected(different, labels[awemeId])]);
});

test('逆序扫描仅在第 513 个可见且有效的场次时截断，不暴露隐藏或损坏行的数量', t => {
  const f = fixture(t);
  const rooms = Array.from({length: 515}, (_, i) => {
    const row = ended(initial);
    row.roomId = String(BigInt(roomId) + BigInt(i));
    row.endedAt -= i * 20_000;
    row.startedAt = row.endedAt - 10_000;
    row.costBasis.firstAt = row.costBasis.through = row.endedAt;
    if (i < 2) return row;
    row.accountIds = [a];
    row.spendByAccount.length = 1;
    row.sessionSpendFen = row.costBasis.spendFen = 100;
    return row;
  });
  const full = summary(initial, rooms.slice(0, 514).reverse());
  f.record(full);
  const exact = f.read(today, full, [a], labels);
  assert.equal(exact.truncated, false);
  assert.deepEqual(exact.rows, rooms.slice(2, 514).map(room => expected(room, labels[awemeId])));
  const all = f.read(today, full, [a, b], labels);
  assert.equal(all.truncated, true);
  assert.deepEqual(all.rows, rooms.slice(0, 512).map(room => expected(room, labels[awemeId])));
  full.rooms.push(rooms.at(-1));
  f.record(full);
  assert.equal(f.rows().length, 515);
  const more = f.read(today, full, [a], labels);
  assert.equal(more.truncated, true);
  assert.deepEqual(more.rows, exact.rows);
  f.setTime(initial + dayMs);
  const current = summary(initial + dayMs, []);
  const damaged = ["accountIds='{'", "accountIds='[]'", 'orderCount=9223372036854775807',
    'sessionSpendFen=1', "marker='bad'", 'ordersAt=ordersAt+86400001', 'startedAt=endedAt'];
  for (const [i, change] of damaged.entries()) {
    f.db.prepare('UPDATE td_session_archive SET ' + change + ' WHERE roomId=?').run(rooms[i + 2].roomId);
  }
  const filtered = f.read(today, current, [a], labels);
  assert.equal(filtered.truncated, false);
  assert.deepEqual(filtered.rows, rooms.slice(2 + damaged.length).map(room => expected(room, labels[awemeId])));
});

test('中心目录最多 4096 户，单场关联户和单设备授权分别限制为 1024 户', t => {
  const f = fixture(t);
  const accounts = Array.from({length: 4097}, (_, i) => ({
    accountId: String(BigInt(a) + BigInt(i)), awemes: [{awemeId}],
  }));
  const ids = accounts.map(row => row.accountId);
  const view = (total, size) => {
    const row = ended(initial);
    row.accountIds = ids.slice(0, size);
    row.spendByAccount = row.accountIds.map(accountId => ({accountId, at: initial, fen: 1}));
    row.costBasis.spendFen = row.sessionSpendFen = size;
    const full = summary(initial, [row]);
    full.accounts = accounts.slice(0, total);
    full.health.directory = {accounts: total, awemes: total, rooms: total};
    return full;
  };
  const allowed = ids.slice(0, 1024), exceeds = view(4097, 1024);
  f.record(exceeds);
  assert.throws(() => f.read(today, exceeds, allowed, labels), {status: 503});
  f.record(view(4096, 1025));
  assert.equal(f.rows().length, 0);
  const exact = view(4096, 1024);
  f.record(exact);
  assert.deepEqual(f.read(today, exact, allowed, labels).rows, [expected(exact.rooms[0], labels[awemeId])]);
  assert.deepEqual(f.read(today, exact, allowed.slice(1), labels).rows, []);
  assert.throws(() => f.read(today, exact, ids.slice(0, 1025), labels), {status: 503});
});

test('2000 户中 100 场复盘只受关联户和同名户影响，失效的无关场次不影响完整归档', async t => {
  const f = fixture(t);
  const ids = Array.from({length: 2000}, (_, i) => String(BigInt(a) + BigInt(i)));
  const directory = ids.map(accountId => ({accountId, name: null}));
  const hosts = ids.map((_, i) => ({awemeId: 'host_' + i, name: '合成昵称' + i}));
  const orderNames = Object.fromEntries(hosts.slice(0, 100).map(({awemeId}, i) => [awemeId, '合成姓名' + i]));
  orderNames.other = orderNames.host_1;
  f.open({orderNames});
  const store = createCenterStore(f.db);
  store.directory(directory, initial - 60_000);
  const accounts = store.accounts();
  store.atomic(() => {
    for (const [i, row] of accounts.entries()) {
      const source = {day: today, at: initial, checkedAt: initial};
      row.data.cost = {...source, value: i < 100 ? 1000 : 0};
      row.data.detail = {...source, partial: false, bytes: 0};
      row.data.awemes = {...source, rows: [hosts[i]]};
      if (i < 100) {
        const value = {roomId: String(97000000000000000000n + BigInt(i)), anchorId: String(96000000000000000000n + BigInt(i)),
          awemeId: hosts[i].awemeId, status: 'END', startedAt: initial - 180_000, endedAt: initial - 60_000,
          reportedSpendFen: 100 + i};
        row.data.rooms = {...source, rows: roomRows([value], row, initial)};
      } else {
        row.data.rooms = {...source, at: initial - 300_000, retryAt: initial + 1000, rows: []};
      }
      store.save(row, 0);
    }
  });
  const calls = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push(req.url);
    const reply = req.url === '/directory' ? directory : {asOf: initial, partial: false,
      rows: body.map(query => ({...query, count: 2, partial: false}))};
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(reply));
  });
  let center;
  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const local = 'http://127.0.0.1:' + upstream.address().port;
    async function request(path, body) {
      const response = await fetch(local + path, {method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000)});
      assert.equal(response.status, 200);
      return response.json();
    }
    center = createCenter({db: f.db, now: () => initial, ocean: {directory: () => request('/directory', null)},
      orders: queries => request('/orders', queries), orderNames});
    await center.tick();
    await center.tick();
    const snapshot = () => center.snapshot('orgbravo:timeline', ids, 'summary');
    const full = snapshot();
    assert.equal(full.health.directory.accounts, 2000);
    assert.equal(full.health.directory.awemes, 2000);
    assert.equal(full.health.directory.rooms, 100);
    assert.equal(full.rooms.filter(row => row.costBasis).length, 100);
    f.record(full);
    const viewer = ids.slice(0, 1024);
    assert.equal(f.rows().length, 100);
    assert.equal(f.read(today, full, viewer, null).rows.length, 100);
    assert.equal(f.read(today, full, [ids[5]], null).rows.length, 1);
    assert.throws(() => f.read(today, full, ids.slice(0, 1025), null), {status: 503});
    accounts[100].data.awemes.rows = [hosts[0]];
    accounts[101].data.awemes.rows = [{awemeId: 'other', name: '另一个昵称'}];
    store.save(accounts[100], 0);
    store.save(accounts[101], 0);
    const incomplete = snapshot();
    const gaps = incomplete.rooms.filter(room => !room.costBasis).map(room => room.awemeId).sort();
    assert.deepEqual(gaps, ['host_0', 'host_1']);
    f.record(incomplete);
    const remaining = f.read(today, incomplete, viewer, null).rows;
    assert.equal(remaining.length, 98);
    assert.ok(remaining.every(row => !gaps.includes(row.awemeId)));
    const prior = summary(initial + dayMs, []);
    prior.accounts = incomplete.accounts;
    prior.health.directory = {...incomplete.health.directory, rooms: 0};
    f.setTime(prior.asOf);
    assert.equal(f.read(today, prior, viewer, null).rows.length, 100);
    prior.health.directory.awemes--;
    assert.throws(() => f.read(today, prior, viewer, null), {status: 503});
    assert.deepEqual(calls, ['/directory', '/orders', '/orders']);
  } finally {
    await center?.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
});

test('真实中心按官方分户和同场订单入库，复盘只读且不额外请求上游', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'td-archive-http-'));
  const calls = [];
  const now = () => initial;
  const devices = [], tokens = [];
  const ids = demoAccounts.map(account => account.accountId);
  for (const accountIds of [ids, ids.slice(0, 2)]) {
    const token = randomBytes(32).toString('hex');
    tokens.push(token);
    devices.push({id: 'archive-' + tokens.length, accountIds, tokenHash: createHash('sha256').update(token).digest('hex')});
  }
  let app, source;
  t.after(async () => {
    try { await app?.close(); }
    finally {
      try { await source?.close(); }
      finally { rmSync(directory, {recursive: true, force: true}); }
    }
  });
  source = await startDemoSources({now, openedAt: initial - 30 * 60_000, standalone: true,
    observe: path => calls.push(path)});
  const host = demoAccounts[2].host;
  const display = '已配置的显示名';
  app = await startCenter({directory, devices, collectionAccountIds: ids, now, ocean: source.ocean, orders: source.orders,
    orderNames: {[host.awemeId]: host.name}, anchorLabels: {[host.awemeId]: display}, intervalMs: 3_600_000});
  await app.center.tick();
  const query = async (token, detail, status) => {
    const response = await fetch(app.url + '/api/state', {signal: AbortSignal.timeout(5000),
      headers: {Authorization: 'Bearer ' + token, 'X-Orgbravo-Detail': detail}});
    assert.equal(response.status, status);
    return response.json();
  };
  const snapshot = await query(tokens[0], 'summary', 200);
  assert.equal(snapshot.archive, undefined);
  const closed = snapshot.rooms.find(row => row.status === 'END');
  assert.equal(closed.costBasis.through, closed.endedAt);
  assert.equal(closed.costBasis.spendFen, closed.sessionSpendFen);
  assert.equal(closed.costBasis.orderCount, closed.orderCount);
  const upstream = calls.length;
  const changes = app.db.prepare('SELECT total_changes() AS n');
  const before = changes.get().n;
  const result = await query(tokens[0], 'archive.' + today, 200);
  assert.deepEqual(result, {company: 'orgbravo', version: '2.0', archive: {day: today, asOf: initial,
    truncated: false, rows: [expected(closed, display)]}});
  assert.deepEqual(await query(tokens[1], 'archive.' + today, 200), {company: 'orgbravo', version: '2.0',
    archive: {day: today, asOf: initial, truncated: false, rows: []}});
  await query(tokens[0], 'archive.2026-12-13', 400);
  assert.equal(calls.length, upstream);
  assert.equal(changes.get().n, before);
});
