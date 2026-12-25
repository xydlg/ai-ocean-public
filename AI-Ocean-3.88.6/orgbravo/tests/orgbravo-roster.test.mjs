import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {startCenter} from '../src/orgbravo/server.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';
import {createCenter} from '../src/orgbravo/center.mjs';
import {createOrderBinding, roomQuery} from '../src/orgbravo/center-rooms.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createServerOrders} from '../src/orgbravo/server-orders.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {selectRoomWindow} from '../src/orgbravo/ocean-live.mjs';
import {readLimit} from '../src/orgbravo/ocean-throttle.mjs';

const midnight = Date.parse('2026-12-13T00:00:00+08:00');
const before = midnight - 60_000;
const startedAt = before - 120_000;
const endedAt = before - 10_000;
const a = '71900000000000000001', b = '71900000000000000002';
const first = '98900000000000000001', second = '98900000000000000002';
const old = '甲主播', updated = '乙主播';
const originDay = '2026-12-12', nextDay = '2026-12-13';
const iso = time => new Date(time).toISOString();
const entry = {action: 'save', confirmed: true, orderName: updated, orderAnchorId: second, anchorName: '乙',
  effectiveAt: startedAt, awemeIds: ['handle'], accountIds: [a, b]};
const room = {roomId: '880011', awemeId: 'handle', anchorId: '771112', startedAt, endedAt, status: 'END'};
const payment = (id, anchorId, anchorName, time, received) => ({
  id, order_no: 'test-order-' + id, external_user_id: 'private-user', product_sn: 'SN00000001-001',
  business_status: 0, source_system: 'orgbravo_crm', order_time: iso(time), received_at: iso(received),
  order_detail: {operation: {anchorId: JSON.rawJSON(anchorId), anchorName}},
});

async function start(t, mode) {
  const dir = await mkdtemp(join(tmpdir(), 'td-roster-'));
  const file = join(dir, 'test.token');
  await writeFile(file, 'local-integration', {mode: 0o600});
  const data = {at: before, events: [payment('one', first, old, startedAt, startedAt + 1),
    payment('two', second, updated, startedAt, startedAt + 2),
    payment('three', second, '乙*', startedAt + 3, startedAt + 4)],
    costs: {[a]: 250, [b]: 500}, missing: new Set(), windows: [], calls: [], breakdown: false,
    accounts: {[a]: ['handle', 'other'], [b]: ['handle']}, shows: {[originDay]: [room], [nextDay]: []},
    hidden: new Set(), nicknames: {[a]: '抖音昵称', [b]: '抖音昵称'}};
  if (mode?.nicknameOnly) data.events[0].order_detail.operation.anchorName = data.nicknames[a];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const send = value => res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(value));
    const [id, handles, day] = Array.isArray(body) ? body : [];
    if (req.url === '/directory') return send(Object.keys(data.accounts).map(accountId => ({accountId})));
    if (req.url === '/costs') return send(id.map(accountId => ({accountId, spendFen: 700})));
    if (req.url === '/awemes') {
      if (data.missing.has(id)) return res.writeHead(503).end();
      return send(data.accounts[id].map(awemeId => ({awemeId, name: data.nicknames[id]})));
    }
    if (req.url === '/rooms') {
      data.calls.push({id, handles, day});
      if (body[4] === true) (data.boundaries ??= []).push({id, day});
      if (data.limit?.day === day && data.limit.id === id) {
        res.setHeader('Retry-After', '90');
        if (data.limit.http) return res.writeHead(429).end();
        return send({apiPath: data.limit.path, code: data.limit.code});
      }
      if (data.pause && data.pause.day === day) {
        data.pause.started.resolve();
        await data.pause.resume.promise;
      }
      if (data.hidden.has(id)) return send([]);
      return send((data.shows[day] ?? []).filter(item => handles.includes(item.awemeId))
        .map(item => ({...item, reportedSpendFen: data.costs[id]})));
    }
    if (req.url === '/detail') return send({standard: [], marketing: [], tasks: [], materials: [], partial: false});
    if (req.url === '/orders' && data.orderLimit) return res.writeHead(429).end();
    if (req.url !== '/orders' || req.headers.authorization !== 'Bearer local-integration' || data.breakdown) {
      return res.writeHead(403).end();
    }
    const from = Date.parse(body.received_from), to = Date.parse(body.received_to);
    data.windows.push({from, to});
    const items = data.events.filter(item => from <= Date.parse(item.received_at) && Date.parse(item.received_at) < to)
      .sort((left, right) => right.received_at.localeCompare(left.received_at));
    send({success: true, data: {page: 1, page_size: body.page_size, total: items.length, has_more: false, items}});
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const base = 'http://127.0.0.1:' + upstream.address().port + '/';
  const now = () => data.at;
  const call = kind => async (...args) => {
    const response = await fetch(base + kind, {method: 'POST', body: JSON.stringify(args), signal: AbortSignal.timeout(3000)});
    if (response.status === 429) throw Object.assign(new Error('测试请求受限'), {statusCode: 429, retryAfterMs: 90_000});
    if (!response.ok) throw new Error('测试读取失败');
    const result = await response.json();
    if (result.apiPath && result.code) throw readLimit(result.apiPath, args[0], result.code, Object.fromEntries(response.headers));
    if (kind === 'rooms' && data.windowed) return selectRoomWindow(result, args[2]);
    return result;
  };
  const ocean = Object.fromEntries(['directory', 'costs', 'awemes', 'rooms', 'detail'].map(key => [key, call(key)]));
  const config = {anchorLabels: {handle: '甲'}};
  if (!mode?.nicknameOnly) Object.assign(config, {orderNames: {handle: old}, orderAnchorIds: {[first]: old}});
  let db, center, roster, archive, orders, service, selection;
  async function serve() {
    const accountIds = [a, b];
    const tokens = new Map(['manager', 'desk', 'small'].map(id => [id, randomUUID()]));
    const devices = [...tokens].map(([id, token]) => ({
      id, tokenHash: createHash('sha256').update(token).digest('hex'), accountIds: id === 'small' ? [a] : accountIds,
    }));
    service = await startCenter({directory: dir, devices, adminDeviceIds: ['manager'], collectionAccountIds: accountIds,
      ocean, ...config, now, intervalMs: 3_600_000, orders: orders.read, nextOrderScanAt: orders.nextScanAt});
    await service.center.tick();
    async function post(device, domain, request, status) {
      const headers = {Authorization: 'Bearer ' + tokens.get(device), 'Content-Type': 'application/json'};
      const response = await fetch(service.url + '/api/control', {method: 'POST', headers, signal: AbortSignal.timeout(3000),
        body: JSON.stringify({action: 'workspace', domain, request})});
      const raw = await response.text();
      assert.equal(response.status, status, raw.slice(0, 160));
      assert.doesNotMatch(raw, /private-user|test-order|local-integration|order_detail/u);
      return JSON.parse(raw).data;
    }
    async function state() {
      const headers = {Authorization: 'Bearer ' + tokens.get('desk')};
      const response = await fetch(service.url + '/api/state', {headers, signal: AbortSignal.timeout(3000)});
      assert.equal(response.status, 200);
      return response.json();
    }
    return {post, state, tick: () => service.center.tick()};
  }
  async function close() {
    await service?.close();
    await center?.close();
    await orders?.close();
    db?.close();
  }
  t.after(async () => {
    await close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await rm(dir, {recursive: true, force: true});
  });
  async function open(options) {
    await close();
    db = new DatabaseSync(join(dir, 'local.sqlite'));
    orders = createServerOrders({now, tokenFile: file, orderAnchorIds: config.orderAnchorIds,
      fetchImpl: (_target, init) => fetch(base + 'orders', init)});
    roster = options?.previousVersion ? undefined : createRoster({db, now, ...config});
    selection = (options?.liveSelection ?? mode?.liveSelection) ?
      createSelection({db, now, changed: () => center.selectionChanged()}) : null;
    center = createCenter({db, now, roster, selection, ocean, ...config, orders: orders.read, nextOrderScanAt: orders.nextScanAt});
    archive = createSessionArchive({db, now, orderBinding: roster?.orderBinding ?? createOrderBinding(config)});
  }
  await open(mode);
  const state = () => center.snapshot('test', Object.keys(data.accounts), 'summary');
  async function select(enabled, accountIds) {
    const request = {action: 'save', awemeId: room.awemeId, version: selection.version(), enabled, accountIds};
    const save = () => selection.dispatch({deviceId: 'test', center, summary: state(),
      authorize: () => center.health().directoryReady, request});
    try { return save(); }
    catch (cause) {
      if (cause.status !== 409 || !center.awemeRefreshStatus().pending) throw cause;
      await center.tick();
      return save();
    }
  }
  const dispatch = (domain, request, allowedIds) => roster.dispatch({deviceId: 'test', domain, request, allowedIds});
  const list = () => dispatch('roster', {action: 'list'}, [a, b]);
  const change = request => dispatch('roster', request, [a, b]);
  const repair = () => dispatch('settlement', {action: 'repair', version: list().version, roomId: room.roomId}, [a, b]);
  const read = day => archive.read({day, allowedIds: [a, b], full: state(), labels: config.anchorLabels}).rows;
  const previous = () => archive.previousSettlements(state(), new Set([a, b])).get(room.roomId);
  async function tick(at) {
    data.at = at;
    await center.tick();
    archive.record(state());
    return state().rooms;
  }
  const sync = (authorize, signal) => roster.dispatch({deviceId: 'test', domain: 'roster', request: {action: 'sync'},
    allowedIds: [a, b], authorize, signal});
  return {data, open, serve, tick, list, change, read, previous, repair, select, state, dispatch, sync, label: row => roster.label(row),
    refreshAwemes: ids => center.requestAwemeRefresh(ids),
    refresh: ids => center.refresh('test', [a, b], ids),
    record: summary => archive.record(summary),
    binding: row => roster.orderBinding(row), scoped: ids => center.snapshot('test', ids, 'summary'),
    query: queries => orders.read(queries, undefined, undefined, roster), get db() { return db; }};
}

function withheld(row) {
  assert.equal(row.sessionSpendFen, null);
  assert.equal(row.orderCount, null);
  assert.equal(row.ordersAt, null);
}

for (const nicknameOnly of [false, true]) {
  test('2.0 ' + (nicknameOnly ? '昵称' : '编号') + '归档升级后两次重启保留原凭据和完整结算，未发起额外补采', async t => {
    const f = await start(t, {nicknameOnly, previousVersion: true});
    await f.tick(before);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='td_settlement'").get().n, 0);
    const original = f.read(originDay);
    assert.equal(original.length, 1);
    assert.equal(original[0].orderCount, 1);
    assert.equal(original[0].sessionSpendFen, 750);
    const stored = () => f.db.prepare('SELECT * FROM td_session_archive ORDER BY marker').all();
    const receipts = stored();
    const calls = f.data.calls.filter(row => row.day === originDay);
    const scans = f.data.windows.length;
    for (const at of [midnight + 1_900_000, midnight + 2_000_000]) {
      f.data.at = at;
      await f.open();
      assert.deepEqual(await f.tick(at), []);
      assert.deepEqual(f.read(originDay), original);
      assert.deepEqual(stored(), receipts);
      const {settlements, truncated} = f.list();
      assert.equal(truncated, false);
      assert.equal(settlements.length, 1);
      const [item] = settlements;
      assert.equal(item.status, 'verified');
      assert.equal(item.anchorId, room.anchorId);
      assert.deepEqual(item.accountIds, [a, b]);
      for (const field of ['observedAt', 'ordersAt', 'sessionSpendFen', 'orderCount']) {
        assert.equal(item[field], original[0][field]);
      }
      assert.equal(item.attempts, 0);
      assert.equal(item.nextAt, null);
      assert.deepEqual(f.data.calls.filter(row => row.day === originDay), calls);
      assert.equal(f.data.windows.length, scans);
    }
  });
}

test('旧昵称模式按整场授权目录核对原绑定，自动复查只在金额或实单修订时更换凭据', async t => {
  for (const changed of [false, true]) {
    const f = await start(t, {nicknameOnly: true});
    await f.tick(before);
    const [original] = f.read(originDay);
    assert.equal(original.orderCount, 1);
    if (changed) {
      f.data.costs[b] += 10;
      f.data.events.push(payment('late-nickname', first, f.data.nicknames[a], endedAt - 1, midnight + 500));
    }
    await f.tick(midnight + 180_000);
    const [actual] = f.read(originDay);
    assert.equal(f.list().settlements[0].status, 'verified');
    assert.equal(f.list().settlements[0].attempts, 1);
    if (changed) {
      assert.equal(actual.orderCount, 2);
      assert.equal(actual.sessionSpendFen, 760);
      assert.equal(actual.observedAt, f.data.at);
      assert.equal(actual.ordersAt, f.data.at);
    } else assert.deepEqual(actual, original);
  }
});

test('旧昵称模式关联户昵称不一致或全体改名时拒绝沿用原订单，不用展示名替代原始绑定', async t => {
  const f = await start(t, {nicknameOnly: true});
  await f.tick(before);
  assert.equal(f.read(originDay)[0].orderCount, 1);
  const scans = f.data.windows.length;
  f.data.nicknames[b] = '甲';
  await f.tick(midnight + 1_900_000);
  assert.deepEqual(f.read(originDay), []);
  withheld(f.list().settlements[0]);
  f.data.nicknames[a] = '甲';
  await f.tick(midnight + 3_800_000);
  assert.deepEqual(f.read(originDay), []);
  withheld(f.list().settlements[0]);
  assert.equal(f.data.windows.length, scans);
});

test('上日单户归档补查发现同场新增关联户，撤回原归档，管理员确认整场后方可复核', async t => {
  const f = await start(t);
  f.data.hidden.add(b);
  await f.tick(before);
  const original = f.state();
  assert.equal(f.read(originDay)[0].sessionSpendFen, 250);
  f.data.hidden.clear();
  const pause = {day: originDay, started: Promise.withResolvers(), resume: Promise.withResolvers()};
  f.data.pause = pause;
  const checking = f.tick(midnight + 150_000);
  try {
    await Promise.race([pause.started.promise, checking]);
    const [item] = f.list().settlements;
    assert.equal(item.status, 'checking');
    withheld(item);
    assert.deepEqual(f.read(originDay), []);
  } finally {
    pause.resume.resolve();
    await checking;
  }
  const pending = () => {
    assert.deepEqual(f.read(originDay), []);
    assert.deepEqual(f.dispatch('settlement', {action: 'list'}, [a]).settlements, []);
    const [item] = f.list().settlements;
    assert.equal(item.status, 'pending');
    assert.deepEqual(item.accountIds, [a, b]);
    withheld(item);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_session_archive WHERE active').get().n, 0);
    assert.throws(f.repair, {status: 409});
  };
  pending();
  f.record(original);
  pending();
  await f.open();
  await f.tick(midnight + 250_000);
  pending();
  const pin = {...entry, version: f.list().version, roomId: room.roomId};
  assert.throws(() => f.change({...pin, accountIds: [a]}), {status: 409});
  const result = f.change(pin);
  withheld(result.settlements[0]);
  f.repair();
  await f.tick(midnight + 350_000);
  const [item] = f.list().settlements;
  assert.equal(item.status, 'verified');
  assert.equal(item.sessionSpendFen, 750);
  assert.equal(item.orderCount, 2);
  assert.equal(item.anchorId, room.anchorId);
  assert.deepEqual(f.read(originDay)[0].accountIds, [a, b]);
});

test('跨日补查发现官方主播编号变化，撤销原金额，等待本场重新绑定', async t => {
  const f = await start(t);
  await f.tick(before);
  f.data.shows[originDay] = [{...room, anchorId: '881122'}];
  await f.tick(midnight + 160_000);
  assert.deepEqual(f.read(originDay), []);
  withheld(f.list().settlements[0]);
  assert.throws(f.repair, {status: 409});
  f.change({...entry, version: 0, roomId: room.roomId});
  f.repair();
  await f.tick(midnight + 260_000);
  assert.equal(f.list().settlements[0].anchorId, '881122');
  assert.equal(f.read(originDay)[0].orderCount, 2);
});

test('已有指定场次绑定遇到平台主播变更，须重新确认该场身份后才能补查', async t => {
  const f = await start(t);
  await f.tick(before);
  const pin = {...entry, roomId: room.roomId, version: 0};
  const prior = f.change(pin).entries.find(row => row.roomId);
  await f.tick(before + 40_000);
  assert.equal(f.read(originDay)[0].orderCount, 2);
  f.data.shows[originDay] = [{...room, anchorId: '881144'}];
  await f.tick(midnight + 160_000);
  assert.deepEqual(f.read(originDay), []);
  assert.throws(f.repair, {status: 409});
  f.change({...pin, id: prior.id, version: 1});
  assert.throws(() => f.change({...pin, id: prior.id, version: 2}), {status: 409});
  f.repair();
  await f.tick(midnight + 260_000);
  assert.equal(f.list().settlements[0].anchorId, '881144');
  assert.equal(f.read(originDay)[0].orderCount, 2);
});

test('单场解除不得复用变更前的原始订单、成本或滞后的归档回执', async t => {
  const f = await start(t);
  await f.tick(before);
  const initial = f.state();
  const pin = f.change({...entry, version: 0, roomId: room.roomId}).entries.find(row => row.roomId);
  const release = before + 30_000;
  f.change({action: 'remove', id: pin.id, version: 1, effectiveAt: release});
  f.data.at = release;
  const current = f.state().rooms[0];
  assert.equal(f.label(current), '甲');
  assert.equal(current.ordersAt, null);
  assert.equal(current.orderCount, null);
  assert.equal(current.costBasis, null);
  f.record(initial);
  assert.deepEqual(f.read(originDay), []);
  withheld(f.list().settlements[0]);
  const [fresh] = await f.tick(before + 40_000);
  assert.equal(fresh.orderCount, 1);
  assert.equal(fresh.ordersAt, before + 40_000);
  assert.equal(f.read(originDay)[0].anchorName, '甲');
});

test('名册仅向完整管理范围展示已核实失联的记录，二次确认停用并保留操作审计', async t => {
  const f = await start(t);
  await f.tick(before);
  const {id} = f.list().entries[0];
  f.change({...entry, id, version: 0});
  const remove = {action: 'remove', id, version: 1, effectiveAt: midnight, confirmed: true};
  assert.throws(() => f.change(remove), {status: 400});
  f.data.missing.add(b);
  await f.tick(midnight + 1_300_000);
  assert.deepEqual(f.list().inactiveEntries, []);
  assert.throws(() => f.change(remove), {status: 403});
  f.data.missing.clear();
  f.data.accounts[b] = [];
  await f.tick(midnight + 1_420_000);
  const list = f.list();
  assert.deepEqual(list.entries, []);
  assert.deepEqual(list.inactiveEntries, [{id, version: 1, effectiveAt: startedAt, until: null, awemeIds: ['handle'], accountIds: [a]}]);
  assert.throws(() => f.dispatch('roster', remove, [a]), {status: 403});
  assert.throws(() => f.change({...entry, id, accountIds: [a], version: 1}), {status: 403});
  const normal = {...remove};
  delete normal.confirmed;
  assert.throws(() => f.change(normal), {status: 400});
  assert.throws(() => f.change({...remove, confirmed: false}), {status: 400});
  f.data.accounts[a] = [];
  await f.tick(midnight + 2_800_000);
  const [lost] = f.list().inactiveEntries;
  assert.deepEqual(lost.awemeIds, []);
  assert.deepEqual(lost.accountIds, []);
  const done = f.change({...remove, effectiveAt: f.data.at});
  assert.deepEqual(done.inactiveEntries, []);
  assert.deepEqual(done.audit[0], {action: 'remove', id, version: 2, at: f.data.at});
  assert.throws(() => f.change(remove), {status: 409});
});

test('名册指定双户时另户目录为空，实时、补采和复盘均停算，内部绑定不会序列化', async t => {
  const f = await start(t);
  const symbol = Symbol.for('orgbravo.orderBinding');
  f.data.hidden.add(b);
  await f.tick(before);
  const current = f.state().rooms[0];
  assert.equal(current[symbol], f.binding(current));
  assert.equal(JSON.stringify(current).includes(current[symbol]), false);
  f.change({...entry, id: f.list().entries[0].id, version: 0});
  const changed = f.state().rooms[0];
  assert.notEqual(current[symbol], changed[symbol]);
  assert.equal(changed[symbol], f.binding(changed));
  assert.equal(changed.costBasis, null);
  const [verified] = await f.tick(before + 40_000);
  assert.equal(verified.orderCount, 2);
  assert.equal(f.read(originDay).length, 1);
  f.data.accounts[b] = [];
  f.data.shows[nextDay] = [{...room, roomId: '880022', status: 'LIVING', startedAt: midnight + 1, endedAt: null}];
  const [unlinked] = await f.tick(midnight + 1_300_000);
  assert.equal(unlinked[symbol], null);
  assert.equal(unlinked.orderCount, null);
  assert.equal(unlinked.costBasis, null);
  assert.equal(unlinked.partial, true);
  assert.deepEqual(f.read(originDay), []);
  assert.throws(f.repair, {status: 409});
  assert.ok(f.list().diagnostics.some(item => item.code === 'account_unlinked'));
});

test('单场主播按解除时刻退回原配置，不向全局查询提供该场专属身份', async t => {
  const f = await start(t);
  await f.tick(before);
  const result = f.change({...entry, version: 0, roomId: room.roomId});
  const pin = result.entries.find(row => row.roomId);
  const scheduled = midnight + 30_000;
  f.change({action: 'remove', version: 1, id: pin.id, effectiveAt: scheduled});
  assert.equal(f.label(room), '乙');
  assert.equal(f.scoped([a]).rooms[0][Symbol.for('orgbravo.orderBinding')], null);
  const [rechecked] = await f.tick(before + 40_000);
  assert.equal(rechecked.orderCount, 2);
  const direct = await f.query([{name: updated, from: startedAt, to: endedAt}]);
  assert.equal(direct.rows[0].partial, true);
  assert.equal(direct.rows[0].count, null);
  assert.throws(() => f.change({...entry, version: 2, roomId: room.roomId}), {status: 409});
  await f.tick(scheduled - 1);
  assert.equal(f.label(room), '乙');
  assert.equal(f.read(originDay)[0].anchorName, '乙');
  f.data.at++;
  assert.equal(f.label(room), '甲');
  assert.deepEqual(f.read(originDay), []);
  withheld(f.list().settlements[0]);
});

test('订单目录按业务时间检查有效区间，过期、未来和跨期的身份保持待核', async t => {
  const f = await start(t);
  await f.tick(before);
  const transition = endedAt;
  f.change({...entry, version: 0, effectiveAt: transition, id: f.list().entries[0].id});
  f.data.events.push(payment('after', second, updated, transition, before + 5000));
  f.data.at += 45_000;
  const result = await f.query([
    {name: old, from: startedAt, to: transition},
    {name: updated, from: transition, to: null},
    {name: updated, from: startedAt, to: transition},
    {name: old, from: transition, to: null},
    {name: old, from: startedAt, to: null},
  ]);
  assert.deepEqual(result.rows.map(row => [row.count, row.partial]),
    [[1, false], [1, false], [null, true], [null, true], [null, true]]);
});

test('在播连续修改展示名仍核算整场实单，重启下播后按开播时的展示名归档', async t => {
  const f = await start(t);
  const change = startedAt + 30_000;
  f.data.shows[originDay] = [{...room, status: 'LIVING', endedAt: null}];
  f.data.events = [payment('before', second, updated, startedAt, startedAt + 1),
    payment('boundary', second, updated, change, change + 1),
    payment('after', second, '乙*', change + 20_000, change + 20_001)];
  await f.tick(startedAt + 5_000);
  const {id} = f.list().entries[0];
  f.change({...entry, id, version: 0});
  f.change({...entry, id, version: 1, effectiveAt: change, anchorName: '乙新'});
  f.change({...entry, id, version: 2, effectiveAt: change + 10_000, anchorName: '乙最新', accountIds: [b, a]});
  const [live] = await f.tick(startedAt + 60_000);
  assert.equal(live.orderCount, 3);
  assert.equal(live.costBasis.orderCount, 3);
  assert.equal(f.label(room), '乙');
  assert.equal(f.label({...room, startedAt: change}), '乙新');
  assert.equal(f.label({...room, startedAt: change + 10_000}), '乙最新');
  await f.open();
  f.data.shows[originDay] = [room];
  const [closed] = await f.tick(before);
  assert.equal(closed.costBasis.orderCount, 3);
  assert.equal(closed.costBasis.spendFen, 750);
  assert.equal(f.list().settlements[0].status, 'verified');
  assert.deepEqual(f.read(originDay).map(row => [row.anchorName, row.orderCount]), [['乙', 3]]);
});

test('首次编辑配置仅改展示名时，核实完整在播户集后只为原房间衔接实单，重启和次日补查仍有效', async t => {
  const f = await selectedSession(t, [a, b]);
  const change = startedAt + 20_000;
  f.data.shows[originDay] = [{...room, status: 'LIVING', endedAt: null}];
  assert.equal((await f.tick(change))[0].orderCount, 1);
  const {id} = f.list().entries[0];
  const save = {...entry, id, orderAnchorId: first, orderName: old, anchorName: '甲新', effectiveAt: change};
  f.change({...save, version: 0, accountIds: [b, a]});
  f.data.events.push(payment('boundary', first, old, change, change + 1));
  const [live] = await f.tick(change + 80_000);
  assert.equal(live.costBasis.orderCount, 2);
  assert.equal(f.label(room), '甲');
  assert.equal(f.binding({...room, accountIds: [a]}), null);
  assert.equal(f.binding({...room, anchorId: '889922', accountIds: [a, b]}), null);
  const query = {name: old, from: startedAt, to: null};
  const result = await f.query([roomQuery(room, query), query, roomQuery({roomId: '888911'}, query),
    roomQuery(room, {...query, from: startedAt + 1})]);
  assert.deepEqual(result.rows.map(row => [row.count, row.partial]),
    [[2, false], [null, true], [null, true], [null, true]]);
  f.change({...save, version: 1, effectiveAt: change + 90_000, anchorName: '甲最新'});
  f.data.shows[originDay] = [room];
  await f.open();
  await f.tick(before);
  assert.equal(f.list().settlements[0].status, 'verified');
  assert.deepEqual(f.read(originDay).map(row => [row.anchorName, row.orderCount]), [['甲', 2]]);
  f.data.events.push(payment('late', first, old, endedAt - 1, midnight + 500));
  await f.tick(midnight + 120_000);
  assert.equal(f.read(originDay)[0].orderCount, 3);
});

for (const [reason, fields] of [
  ['目录缺户', {missing: true, accountIds: [a]}], ['名册缩户', {accountIds: [a]}],
  ['原房间回执缺户', {hidden: true}], ['历史场次已结束', {closed: true}],
  ['尚未生效', {scheduled: true}], ['新增抖音号', {awemeIds: ['handle', 'other']}],
]) {
  test('首次编辑配置遇到' + reason + '时不跨绑定核算', async t => {
    const f = await start(t);
    if (fields.missing) f.data.missing.add(b);
    if (fields.hidden) f.data.hidden.add(b);
    if (!fields.closed) f.data.shows[originDay] = [{...room, status: 'LIVING', endedAt: null}];
    const at = fields.closed ? before : startedAt + 30_000;
    await f.tick(at);
    const {id} = f.list().entries[0];
    f.change({...entry, id, version: 0, orderAnchorId: first, orderName: old, anchorName: '甲新',
      accountIds: fields.accountIds ?? [a, b], awemeIds: fields.awemeIds ?? ['handle'],
      effectiveAt: startedAt + (fields.scheduled ? 40_000 : 30_000)});
    await f.open();
    f.data.at = before;
    const result = await f.query([roomQuery(room, {name: old, from: startedAt, to: endedAt})]);
    assert.equal(result.rows[0].count, null);
    assert.equal(result.rows[0].partial, true);
  });
}

test('跨展示名变更核算时仍优先按指定场次核对订单身份和完整窗口', async t => {
  const f = await start(t);
  await f.tick(before);
  const {id} = f.list().entries[0];
  f.change({...entry, id, version: 0});
  f.change({...entry, id, version: 1, effectiveAt: startedAt + 30_000, anchorName: '乙新'});
  f.change({...entry, version: 2, roomId: room.roomId, orderName: old, orderAnchorId: first, anchorName: '甲'});
  const query = {name: updated, from: startedAt, to: endedAt};
  const pinned = {...query, name: old};
  const result = await f.query([query, roomQuery(room, query), roomQuery(room, pinned),
    roomQuery(room, {...pinned, to: endedAt + 1})]);
  assert.deepEqual(result.rows.map(row => [row.count, row.partial]),
    [[2, false], [null, true], [1, false], [null, true]]);
});

for (const [reason, fields, gap] of [
  ['同名换编号', {orderAnchorId: first}], ['同编号换姓名', {orderName: old}],
  ['关联户变化', {accountIds: [a]}], ['抖音号变化', {awemeIds: ['handle', 'other']}],
  ['解除后重新绑定', null, 0], ['绑定中断', null, 1],
]) {
  test('订单窗口跨越' + reason + '时不得沿用连续展示名变更的核算范围', async t => {
    const f = await start(t);
    await f.tick(before);
    const {id} = f.list().entries[0];
    const change = startedAt + 30_000;
    f.change({...entry, id, version: 0});
    f.change({...entry, id, version: 1, effectiveAt: change, anchorName: '乙新'});
    const effectiveAt = change + 10_000;
    if (fields) f.change({...entry, id, version: 2, effectiveAt, ...fields});
    else {
      f.change({action: 'remove', id, version: 2, effectiveAt});
      f.change({...entry, version: 3, effectiveAt: effectiveAt + gap});
    }
    const result = await f.query([{name: updated, from: startedAt, to: effectiveAt},
      {name: updated, from: startedAt, to: endedAt}]);
    assert.deepEqual(result.rows.map(row => [row.count, row.partial]), [[2, false], [null, true]]);
  });
}

test('在线名册按完整身份替换绑定，清除旧订单并隔离旧归档，重启保留新归属', async t => {
  const f = await start(t);
  assert.equal((await f.tick(before))[0].orderCount, 1);
  const list = f.list();
  assert.equal(list.version, 0);
  assert.deepEqual(list.entries[0].accountIds, [a, b]);
  assert.deepEqual(list.candidates.map(row => row.orderAnchorId).sort(), [first, second]);
  assert.doesNotMatch(JSON.stringify(list), /test-order|private-user|乙\*|order_detail/u);
  const id = list.entries[0].id;
  const save = {...entry, version: 0, id};
  for (const invalid of [{confirmed: false}, {orderAnchorId: Number(second)}, {orderName: '乙*'},
    {orderAnchorId: '077'}, {accountIds: [a, a]}, {anchorName: ''}, {unexpected: true}]) {
    assert.throws(() => f.change({...save, ...invalid}), {status: 400});
  }
  assert.throws(() => f.change({...save, accountIds: ['99']}), {status: 403});
  assert.throws(() => f.change({...entry, version: 0}), {status: 409});
  assert.equal(f.read(originDay)[0].anchorName, '甲');
  const changed = f.change({...save, awemeIds: ['other', 'handle']});
  assert.equal(changed.version, 1);
  assert.equal(changed.entries[0].anchorName, '乙');
  assert.throws(() => f.change(save), {status: 409});
  assert.equal(f.state().rooms[0].orderCount, null);
  assert.deepEqual(f.read(originDay), []);
  assert.equal((await f.tick(before + 39_000))[0].orderCount, null);
  const [latest] = await f.tick(before + 40_000);
  assert.equal(latest.orderCount, 2);
  assert.equal(f.label(latest), '乙');
  assert.equal(f.data.windows.length, 2);
  await f.open();
  assert.equal((await f.tick(before + 40_001))[0].orderCount, 2);
  assert.deepEqual(f.list().audit[0], {id, version: 1, action: 'save', at: before});
  assert.equal(JSON.stringify(f.state()).includes(second), false);
});

test('换班按开播时刻隔离旧场，历史归档沿用旧公开名，指定场次可独立核对', async t => {
  const f = await start(t);
  await f.tick(before);
  const original = f.list().entries[0];
  const transition = before + 10_000;
  f.change({...entry, version: 0, id: original.id, effectiveAt: transition});
  assert.equal(f.label(room), '甲');
  assert.equal(f.label({...room, startedAt: transition}), '乙');
  await f.tick(midnight + 1000);
  assert.equal(f.read(originDay)[0].anchorName, '甲');
  assert.equal(f.read(nextDay).length, 0);
  const update = f.change({...entry, roomId: room.roomId, version: 1, effectiveAt: midnight});
  assert.equal(update.entries.find(row => row.roomId)?.effectiveAt, startedAt);
  assert.deepEqual(f.read(originDay), []);
  f.repair();
  await f.tick(midnight + 100_000);
  assert.equal(f.read(originDay)[0].orderCount, 2);
  assert.equal(f.read(originDay)[0].anchorName, '乙');
  const active = f.list().entries.find(row => !row.roomId);
  f.change({action: 'remove', id: active.id, version: f.list().version, effectiveAt: f.data.at});
  assert.equal(f.label({awemeId: 'handle'}), null);
  assert.equal(f.read(originDay)[0].anchorName, '乙');
});

test('未归属支付只在管理名册提示一次，刷新后清除，实际冲突只标记关联直播间', async t => {
  const f = await start(t);
  const at = before - 40_000;
  f.data.accounts[a].push('later');
  f.data.shows[originDay] = [];
  await f.tick(startedAt);
  f.change({...entry, version: 0, awemeIds: ['other'], accountIds: [a]});
  f.change({...entry, version: 1, awemeIds: ['later'], accountIds: [a],
    orderName: '丙主播', anchorName: '丙', orderAnchorId: '7733'});
  const live = {...room, status: 'LIVING', endedAt: null};
  f.data.shows[originDay] = [live, {...live, roomId: '880012', anchorId: '771113', awemeId: 'other'},
    {...live, roomId: '880013', anchorId: '771114', awemeId: 'later', startedAt: startedAt + 6}];
  const missing = payment('missing', first, old, startedAt + 5, startedAt + 6);
  missing.order_detail.operation = {anchorId: null, anchorName: ''};
  f.data.events.push(missing);
  const issues = () => f.list().diagnostics.filter(row => row.code.startsWith('orders_'));
  const rooms = await f.tick(at);
  assert.deepEqual(rooms.map(row => [row.roomId, row.orderCount, row.ordersPartial]),
    [['880013', 0, undefined], ['880011', 1, undefined], ['880012', 2, undefined]]);
  assert.ok(rooms.every(row => !row.partial));
  const message = '今日有 1 笔支付缺少主播编号和姓名，未计入任何直播间。请按北京时间 23:57:00 在企业乙订单系统核对。';
  const expected = [{code: 'orders_unassigned', message, accountIds: [], roomIds: []}];
  assert.deepEqual(issues(), expected);
  assert.deepEqual(f.dispatch('settlement', {action: 'list'}, [a]).diagnostics, []);
  const reply = await f.query([{name: old, from: startedAt, to: null}]);
  assert.doesNotMatch(JSON.stringify([rooms, reply, issues()]), /unassignedPayment|private-user|test-order|order_detail/u);
  missing.order_detail.operation = {anchorId: first, anchorName: old};
  f.data.events.push(payment('conflict', second, '错误姓名', startedAt + 8, at + 1));
  await f.tick(at + 30_000);
  assert.deepEqual(issues(), expected);
  const refreshed = await f.tick(at + 80_000);
  assert.deepEqual(issues(), [{code: 'orders_incomplete', message: '订单身份或支付记录不完整',
    accountIds: [a], roomIds: ['880012']}]);
  assert.deepEqual(refreshed.map(row => [row.roomId, row.orderCount, row.ordersPartial]),
    [['880013', 0, undefined], ['880011', 2, undefined], ['880012', 2, true]]);
});

test('核实下播和跨日复查时仍有无主播支付，归档只保留本场实单，次日清除昨日提示', async t => {
  const f = await selectedSession(t, [a]);
  const missing = payment('unknown', first, old, startedAt + 5, startedAt + 6);
  missing.order_detail.operation = {};
  f.data.events.push(missing, {...missing, id: 'other', order_no: 'test-order-other', order_time: iso(startedAt + 1000)});
  await f.tick(before);
  assert.equal(f.list().settlements[0].status, 'verified');
  assert.equal(f.read(originDay)[0].orderCount, 1);
  const issues = () => f.list().diagnostics.filter(row => row.code === 'orders_unassigned');
  assert.equal(issues().length, 1);
  assert.match(issues()[0].message, /2 笔.*23:57:00.*23:57:01/u);
  await f.tick(midnight + 1);
  assert.deepEqual(issues(), []);
  await f.open();
  await f.tick(midnight + 120_000);
  assert.equal(f.list().settlements[0].status, 'verified');
  assert.equal(f.read(originDay)[0].orderCount, 1);
  assert.deepEqual(issues(), []);
});

async function selectedSession(t, accountIds) {
  const f = await start(t, {liveSelection: true});
  await f.tick(startedAt);
  f.refreshAwemes([a, b]);
  await f.tick(startedAt);
  await f.select(true, accountIds);
  return f;
}

test('按号采集下播核实整场，重启后次日零点两分仅复查选中户与号，补计下播前迟单', async t => {
  const f = await selectedSession(t, [a]);
  const [closed] = await f.tick(before);
  assert.deepEqual(closed.accountIds, [a]);
  assert.deepEqual(closed.spendByAccount, [{accountId: a, fen: 250, at: before}]);
  assert.deepEqual(closed.costBasis, {firstAt: endedAt, through: endedAt, spendFen: 250,
    orderCount: 1, unmatchedSpendFen: 0});
  const [initial] = f.read(originDay);
  assert.equal(initial.orderCount, 1);
  assert.equal(initial.sessionSpendFen, 250);
  const [record] = f.list().settlements;
  assert.equal(record.status, 'verified');
  assert.equal(record.nextAt, midnight + 120_000);
  assert.deepEqual(f.data.calls, [{id: a, handles: ['handle'], day: originDay}]);
  f.data.calls.length = 0;
  f.data.events.push(payment('late', first, old, endedAt - 1, midnight + 500),
    payment('outside', first, old, endedAt, midnight + 700));
  f.data.costs[a] = 280;
  const scans = f.data.windows.length;
  await f.open();
  await f.tick(midnight + 119_999);
  assert.deepEqual(f.read(originDay), [initial]);
  assert.equal(f.data.calls.some(call => call.day === originDay), false);
  assert.equal(f.data.windows.length, scans);
  await f.tick(midnight + 120_000);
  assert.deepEqual(f.data.calls.filter(call => call.day === originDay), [{id: a, handles: ['handle'], day: originDay}]);
  for (const call of f.data.calls) assert.deepEqual([call.id, call.handles], [a, ['handle']]);
  assert.equal(f.data.windows.at(-1).from, midnight - 86_400_000);
  const [final] = f.read(originDay);
  assert.deepEqual(final, {...initial, observedAt: f.data.at, ordersAt: f.data.at, sessionSpendFen: 280, orderCount: 2});
  assert.deepEqual(f.read(nextDay), []);
  const [verified] = f.list().settlements;
  assert.equal(verified.status, 'verified');
  assert.equal(verified.attempts, 1);
  assert.equal(verified.nextAt, endedAt + 15 * 60_000);
  assert.equal(verified.orderCount, 2);
  assert.equal(verified.sessionSpendFen, 280);
  f.data.events.push(payment('later', first, old, endedAt - 2, midnight + 180_000));
  await f.tick(verified.nextAt);
  const [mature] = f.list().settlements;
  assert.equal(mature.status, 'verified');
  assert.equal(mature.nextAt, null);
  assert.equal(mature.ordersAt, verified.nextAt);
  assert.equal(mature.orderCount, 3);
  assert.equal(f.read(originDay)[0].orderCount, 3);
});

test('选户下播后手动补查遇到申请前的订单缓存，等到缓存到期再核实迟单', async t => {
  const f = await selectedSession(t, [a]);
  const now = before - 30_000;
  f.data.shows[originDay] = [{...room, endedAt: now - 85_000}];
  await f.tick(now);
  assert.equal(f.read(originDay)[0].orderCount, 1);
  const scans = f.data.windows.length;
  f.data.at += 1000;
  f.repair();
  f.data.events.push(payment('late', first, old, startedAt + 1, f.data.at));
  await f.tick(now + 2000);
  assert.equal(f.data.windows.length, scans);
  assert.equal(f.list().settlements[0].status, 'pending');
  assert.deepEqual(f.read(originDay), []);
  await f.tick(now + 80_000);
  assert.equal(f.data.windows.length, scans + 1);
  assert.equal(f.read(originDay)[0].orderCount, 2);
  assert.equal(f.list().settlements[0].status, 'verified');
});

test('按号采集下播缺单，跨日后立即补查原选户并恢复复盘', async t => {
  const f = await selectedSession(t, [a]);
  f.data.breakdown = true;
  await f.tick(before);
  assert.equal(f.list().settlements[0].status, 'pending');
  assert.deepEqual(f.read(originDay), []);
  f.data.breakdown = false;
  f.data.calls.length = 0;
  await f.tick(midnight + 1000);
  assert.deepEqual(f.data.calls.filter(call => call.day === originDay), [{id: a, handles: ['handle'], day: originDay}]);
  const [verified] = f.list().settlements;
  assert.equal(verified.status, 'verified');
  assert.equal(verified.orderCount, 1);
  assert.equal(f.read(originDay)[0].sessionSpendFen, 250);
});

for (const previous of ['昨日下播', '在播后漏报']) {
  test(previous + '的同主播房间与本场重叠，重启后次日补查也不能分配整场实单', async t => {
    const f = await selectedSession(t, [a]);
    const prior = {...room, roomId: '880012', startedAt: midnight - 402_000, endedAt: midnight - 1000};
    const current = {...room, startedAt: midnight - 100_000, endedAt: midnight + 25_000};
    const live = value => ({...value, status: 'LIVING', endedAt: null});
    f.data.windowed = true;
    const conflicts = () => f.db.prepare('SELECT otherRoomId FROM td_settlement_overlap WHERE roomId=?')
      .all(current.roomId).map(row => row.otherRoomId);
    f.data.events.push(payment('overlap', first, old, midnight - 30_000, midnight + 1000));
    f.data.shows[nextDay] = [previous === '昨日下播' ? prior : live(prior), live(current)];
    const initial = await f.tick(midnight + 2000);
    assert.equal(initial.find(item => item.roomId === current.roomId).orderCount, null);
    f.data.shows[nextDay] = [current];
    f.refresh([a]);
    const [closed] = await f.tick(midnight + 35_000);
    assert.equal(closed.orderCount, null);
    assert.equal(f.list().settlements[0].status, 'pending');
    assert.deepEqual(f.read(nextDay), []);
    assert.deepEqual(conflicts(), [prior.roomId]);
    await f.open();
    await f.tick(midnight + 86_400_000 + 5000);
    const [pending] = f.list().settlements;
    assert.equal(pending.attempts, 1);
    assert.equal(pending.status, 'pending');
    assert.match(pending.message, /重叠/u);
    withheld(pending);
    assert.deepEqual(f.read(nextDay), []);
    assert.deepEqual(conflicts(), [prior.roomId]);
    f.data.shows[nextDay] = [{...prior, endedAt: current.startedAt}, current];
    await f.tick(pending.nextAt);
    assert.equal(f.list().settlements[0].status, 'verified');
    assert.equal(f.read(nextDay)[0].orderCount, 1);
    assert.deepEqual(conflicts(), []);
  });
}

test('选户核单遇到同号连播，同一批实单按下播边界分场，新场按原节奏采集', async t => {
  const f = await selectedSession(t, [a, b]);
  const next = {...room, roomId: '990011', startedAt: endedAt, endedAt: null, status: 'LIVING'};
  f.data.shows[originDay].push(next);
  f.data.events.push(payment('boundary', first, old, endedAt, endedAt + 1),
    payment('new', first, old, endedAt + 2, endedAt + 3));
  const [live, closed] = await f.tick(before);
  assert.equal(f.data.windows.length, 1);
  assert.equal(live.roomId, next.roomId);
  assert.equal(live.orderCount, 2);
  assert.equal(live.costBasis.through, before);
  assert.equal(closed.roomId, room.roomId);
  assert.equal(closed.orderCount, 1);
  assert.equal(closed.costBasis.through, endedAt);
  assert.equal(f.read(originDay)[0].orderCount, 1);
  f.data.calls.length = 0;
  await f.tick(before + 19_999);
  assert.deepEqual(f.data.calls, []);
  await f.tick(before + 20_000);
  assert.deepEqual(f.data.calls.map(row => row.id).sort(), [a, b]);
  assert.equal(f.data.windows.length, 1);
});

test('按号采集次日复查，重启后保留回退户最高值并计入另一户新增消耗', async t => {
  const f = await selectedSession(t, [a, b]);
  await f.tick(before);
  assert.equal(f.read(originDay)[0].sessionSpendFen, 750);
  f.data.costs[a]--;
  f.data.costs[b]++;
  await f.open();
  await f.tick(midnight + 120_000);
  assert.equal(f.list().settlements[0].status, 'verified');
  assert.equal(f.read(originDay)[0].sessionSpendFen, 751);
  f.data.costs[a]++;
  await f.open();
  await f.tick(midnight + 240_000);
  assert.equal(f.list().settlements[0].status, 'verified');
  assert.equal(f.read(originDay)[0].sessionSpendFen, 751);
});

test('按号采集下播后停采，次日不派发场次和订单补查', async t => {
  const f = await selectedSession(t, [a]);
  await f.tick(before);
  assert.equal(f.list().settlements[0].status, 'verified');
  await f.select(false, [a]);
  f.data.calls.length = 0;
  const scans = f.data.windows.length;
  await f.open();
  await f.tick(midnight + 120_000);
  assert.throws(f.repair, {status: 409});
  assert.deepEqual(f.data.calls, []);
  assert.equal(f.data.windows.length, scans);
});

test('按号采集历史复查首户在途时停采，不再派发另一户和订单请求', async t => {
  const f = await selectedSession(t, [a, b]);
  await f.tick(before);
  assert.equal(f.list().settlements[0].status, 'verified');
  const scans = f.data.windows.length;
  f.data.calls.length = 0;
  const pause = {day: originDay, started: Promise.withResolvers(), resume: Promise.withResolvers()};
  f.data.pause = pause;
  const checking = f.tick(midnight + 120_000);
  try {
    await Promise.race([pause.started.promise, checking]);
    assert.equal(f.list().settlements[0].status, 'checking');
    await f.select(false, [a, b]);
  } finally {
    pause.resume.resolve();
    await checking;
  }
  await f.tick(midnight + 180_000);
  const calls = f.data.calls.filter(call => call.day === originDay);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].handles, ['handle']);
  assert.equal(f.data.windows.length, scans);
});

async function expandedHistory(t) {
  const f = await selectedSession(t, [a]);
  f.data.breakdown = true;
  await f.tick(before);
  const [initial] = f.list().settlements;
  assert.equal(initial.status, 'pending');
  assert.deepEqual(initial.accountIds, [a]);
  assert.deepEqual(f.read(originDay), []);
  await f.select(true, [a, b]);
  assert.throws(f.repair, {status: 409});
  f.data.breakdown = false;
  f.data.calls.length = 0;
  await f.tick(midnight + 900_000);
  assert.equal(f.data.calls.some(call => call.day === originDay), false);
  f.repair();
  return f;
}

test('历史待核场次扩户后管理员补查，重启后逐户同场实报且新增户为零才按两户归档', async t => {
  const f = await expandedHistory(t);
  f.data.costs[b] = 0;
  f.data.events.push(payment('late', first, old, endedAt - 1, midnight + 500));
  await f.open();
  await f.tick(midnight + 901_000);
  assert.deepEqual(f.data.calls.filter(call => call.day === originDay), [a, b].map(id =>
    ({id, handles: [room.awemeId], day: originDay})));
  const [verified] = f.list().settlements;
  assert.equal(verified.status, 'verified');
  assert.deepEqual(verified.accountIds, [a, b]);
  assert.deepEqual(f.dispatch('settlement', {action: 'list'}, [a]).settlements, []);
  assert.deepEqual(f.read(originDay), [{roomId: room.roomId, awemeId: room.awemeId, accountIds: [a, b],
    anchorName: '甲', startedAt, endedAt, observedAt: f.data.at, ordersAt: f.data.at, sessionSpendFen: 250, orderCount: 2}]);
});

for (const issue of ['新增户无场次', '新增户缺金额', '原户无场次', '订单读取失败', '新增户有消耗']) {
  test('历史待核场次扩户补查遇到' + issue + '时不归档', async t => {
    const f = await expandedHistory(t);
    const review = issue === '新增户有消耗';
    f.data.costs[b] = review ? 1 : 0;
    if (issue === '新增户无场次') f.data.hidden.add(b);
    if (issue === '原户无场次') f.data.hidden.add(a);
    if (issue === '新增户缺金额') delete f.data.costs[b];
    if (issue === '订单读取失败') f.data.breakdown = true;
    await f.tick(midnight + 901_000);
    assert.deepEqual(f.data.calls.filter(call => call.day === originDay).map(call => call.id).sort(), [a, b]);
    const [pending] = f.list().settlements;
    assert.equal(pending.status, 'pending');
    withheld(pending);
    assert.deepEqual(f.read(originDay), []);
    assert.deepEqual(pending.accountIds, review ? [a, b] : [a]);
    if (review) {
      assert.equal(pending.nextAt, null);
      assert.throws(f.repair, {status: 409});
    } else {
      assert.ok(pending.nextAt > f.data.at);
      f.data.hidden.clear();
      f.data.costs[b] = 0;
      f.data.breakdown = false;
      await f.tick(pending.nextAt);
      const [retry] = f.list().settlements;
      if (retry.status === 'pending') {
        assert.equal(retry.message, '等待订单查询配额');
        assert.ok(retry.nextAt > f.data.at);
        await f.tick(retry.nextAt);
      }
      assert.deepEqual(f.read(originDay)[0].accountIds, [a, b]);
    }
  });
}

for (const [reason, original, current] of [
  ['原场已归档', [a], [a, b]], ['缩户', [a, b], [a]], ['换户', [a], [b]], ['停采', [a], []],
]) {
  test('历史补查仍拒绝' + reason + '后不匹配的采集范围', async t => {
    const f = await selectedSession(t, original);
    f.data.breakdown = reason !== '原场已归档';
    await f.tick(before);
    assert.deepEqual(f.list().settlements[0].accountIds, original);
    const prior = f.read(originDay);
    assert.equal(prior.length, f.data.breakdown ? 0 : 1);
    await f.select(current.length > 0, current.length ? current : original);
    f.data.breakdown = false;
    f.data.calls.length = 0;
    await f.tick(midnight + 900_000);
    assert.deepEqual(f.list().settlements[0].accountIds, original);
    assert.throws(f.repair, {status: 409});
    assert.equal(f.data.calls.some(call => call.day === originDay), false);
    assert.deepEqual(f.read(originDay), prior);
  });
}

for (const change of ['当前分户金额变化', '原户关系失效']) {
  test('已结场缩户后只读展示原场，重启仍可核实，' + change + '后撤下', async t => {
    const f = await selectedSession(t, [a, b]);
    await f.tick(before);
    const [original] = f.read(originDay);
    const expected = {accountCount: 2, sessionSpendFen: 750, orderCount: 1,
      observedAt: original.observedAt, ordersAt: original.ordersAt};
    assert.equal(f.previous(), undefined);
    await f.select(true, [a]);
    const [narrowed] = await f.tick(before + 5000);
    assert.equal(narrowed.dataIssue, 'closedMismatch');
    assert.equal(narrowed.sessionSpendFen, 250);
    assert.equal(narrowed.orderCount, null);
    assert.equal(narrowed.costBasis, null);
    assert.deepEqual(f.previous(), expected);
    assert.deepEqual(f.read(originDay), []);
    await f.open();
    await f.tick(before + 10_000);
    assert.deepEqual(f.previous(), expected);
    if (change === '当前分户金额变化') {
      f.data.costs[a]++;
      f.refresh([a]);
      const [changed] = await f.tick(before + 30_000);
      assert.equal(changed.sessionSpendFen, 251);
    } else {
      f.data.accounts[b] = ['other'];
      f.refreshAwemes([b]);
      await f.tick(before + 30_000);
      assert.deepEqual(f.state().accounts.find(row => row.accountId === b).awemes.map(row => row.awemeId), ['other']);
    }
    assert.equal(f.previous(), undefined);
  });
}

for (const fen of [250, 251, 850]) {
  test('两户已结算后缩户，保留户实报 ' + fen + ' 分，次日仅保留未被上修的原结算', async t => {
    const f = await selectedSession(t, [a, b]);
    await f.tick(before);
    const original = f.read(originDay);
    assert.equal(original[0].sessionSpendFen, 750);
    await f.select(true, [a]);
    f.data.costs[a] = fen;
    const [narrowed] = await f.tick(before + 5000);
    assert.equal(narrowed.dataIssue, 'closedMismatch');
    assert.equal(narrowed.sessionSpendFen, fen);
    assert.equal(narrowed.costBasis, null);
    assert.equal(narrowed.orderCount, null);
    const revised = fen > 250;
    assert.equal(!!f.previous(), !revised);
    f.data.calls.length = 0;
    const scans = f.data.windows.length;
    await f.open();
    await f.tick(midnight + 120_000);
    assert.deepEqual(f.read(originDay), revised ? [] : original);
    const [row] = f.list().settlements;
    assert.equal(row.status, revised ? 'pending' : 'verified');
    assert.deepEqual(row.accountIds, [a, b]);
    if (revised) withheld(row);
    assert.deepEqual(f.db.prepare('SELECT peakFen FROM td_settlement_report WHERE roomId=? ORDER BY accountId')
      .all(room.roomId).map(part => part.peakFen), [fen, 500]);
    assert.equal(f.data.calls.some(call => call.day === originDay || call.id === b), false);
    assert.equal(f.data.windows.length, scans);
  });
}

for (const [issue, update] of [
  ['原绑定不一致', "UPDATE td_settlement SET stamp='old' WHERE roomId=?"],
  ['原开播时间不同', 'UPDATE td_settlement SET startedAt=startedAt-1000 WHERE roomId=?'],
  ['分户峰值缺失', 'UPDATE td_settlement_report SET peakFen=NULL WHERE roomId=? AND peakFen=500'],
  ['峰值合计不符', 'UPDATE td_settlement_report SET peakFen=499 WHERE roomId=? AND peakFen=500'],
]) {
  test('缩户后' + issue + '，当前金额不写入原场分户表', async t => {
    const f = await selectedSession(t, [a, b]);
    await f.tick(before);
    await f.select(true, [a]);
    assert.equal(f.db.prepare(update).run(room.roomId).changes, 1);
    f.data.costs[a] = 850;
    const [narrowed] = await f.tick(before + 5000);
    assert.equal(narrowed.sessionSpendFen, 850);
    assert.equal(narrowed.costBasis, null);
    assert.equal(f.db.prepare('SELECT peakFen FROM td_settlement_report WHERE roomId=? AND accountId=?')
      .get(room.roomId, a).peakFen, 250);
    assert.equal(f.db.prepare('SELECT status FROM td_settlement WHERE roomId=?').get(room.roomId).status, 'verified');
  });
}

test('当日待核场次缩户后不覆盖原两户，重启仍拒绝单户核算，恢复两户才归档', async t => {
  const f = await selectedSession(t, [a, b]);
  f.data.breakdown = true;
  await f.tick(before);
  const [initial] = f.list().settlements;
  assert.equal(initial.status, 'pending');
  assert.deepEqual(initial.accountIds, [a, b]);
  f.data.breakdown = false;
  await f.select(true, [a]);
  f.data.calls.length = 0;
  for (const at of [midnight - 15_000, midnight - 10_000]) {
    const [closed] = await f.tick(at);
    assert.deepEqual(closed.accountIds, [a]);
    assert.equal(closed.partial, true);
    assert.equal(closed.orderCount, null);
    assert.equal(closed.costBasis, null);
    assert.equal(f.previous(), undefined);
    const [pending] = f.list().settlements;
    assert.equal(pending.status, 'pending');
    assert.deepEqual(pending.accountIds, [a, b]);
    withheld(pending);
    assert.throws(f.repair, {status: 409});
    assert.deepEqual(f.read(originDay), []);
    if (at === midnight - 15_000) await f.open();
  }
  assert.deepEqual(f.data.calls.map(call => call.id), [a, a]);
  assert.equal(f.data.windows.length, 0);
  await f.select(true, [a, b]);
  await f.tick(midnight - 5000);
  const [final] = f.read(originDay);
  assert.deepEqual(final.accountIds, [a, b]);
  assert.equal(final.sessionSpendFen, 750);
  assert.equal(final.orderCount, 1);
});

test('历史待核场次扩户补查读到首户时移除原户，取消后续查询', async t => {
  const f = await expandedHistory(t);
  const scans = f.data.windows.length;
  const pause = {day: originDay, started: Promise.withResolvers(), resume: Promise.withResolvers()};
  f.data.pause = pause;
  const checking = f.tick(midnight + 901_000);
  try {
    await Promise.race([pause.started.promise, checking]);
    assert.equal(f.list().settlements[0].status, 'checking');
    await f.select(true, [b]);
  } finally {
    pause.resume.resolve();
    await checking;
  }
  await f.tick(midnight + 961_000);
  assert.equal(f.data.calls.filter(call => call.day === originDay).length, 1);
  assert.equal(f.data.windows.length, scans);
  assert.deepEqual(f.list().settlements[0].accountIds, [a]);
  assert.deepEqual(f.read(originDay), []);
});

test('按号采集切换前已归档的上日场次仅在管理员提交后补查', async t => {
  const f = await start(t);
  await f.tick(before);
  assert.equal(f.read(originDay)[0].orderCount, 1);
  f.data.calls.length = 0;
  const scans = f.data.windows.length;
  await f.open({liveSelection: true});
  await f.tick(midnight + 1000);
  await f.select(true, [a, b]);
  await f.tick(midnight + 120_000);
  assert.equal(f.data.calls.some(call => call.day === originDay), false);
  assert.equal(f.data.windows.length, scans);
  assert.equal(f.list().settlements[0].nextAt, null);
  f.data.events.push(payment('late', first, old, endedAt - 1, midnight + 50_000));
  f.repair();
  await f.tick(midnight + 121_000);
  assert.deepEqual(f.data.calls.filter(call => call.day === originDay).map(call => call.id).sort(), [a, b]);
  for (const call of f.data.calls) assert.deepEqual(call.handles, ['handle']);
  assert.equal(f.read(originDay)[0].orderCount, 2);
});

test('跨午夜补采缺单场次，回查原窗口、逐户终值和迟到订单并防止重复提交', async t => {
  const f = await start(t);
  f.data.breakdown = true;
  assert.equal((await f.tick(before))[0].orderCount, null);
  assert.equal(f.list().settlements[0].status, 'pending');
  assert.deepEqual(f.read(originDay), []);
  assert.deepEqual(f.dispatch('settlement', {action: 'list'}, [a]).settlements, []);
  assert.throws(() => f.dispatch('roster', {action: 'list'}, [a]), {status: 403});
  f.data.breakdown = false;
  const newOrder = payment('late', first, old, endedAt - 1, midnight + 5000);
  f.data.events.push(newOrder, {...newOrder, id: 'duplicate'}, payment('after', first, old, endedAt, midnight + 6000));
  f.data.costs[a] = 300;
  await f.open();
  assert.deepEqual(await f.tick(midnight + 50_000), []);
  assert.equal(f.list().settlements[0].status, 'verified');
  const [correct] = f.read(originDay);
  assert.equal(correct.orderCount, 2);
  assert.equal(correct.sessionSpendFen, 800);
  assert.deepEqual(f.read(nextDay), []);
  assert.equal(f.data.windows.at(-1).from, midnight - 86_400_000);
  const ordinary = f.dispatch('settlement', {action: 'list'}, [a, b]);
  assert.deepEqual(ordinary.entries, []);
  assert.deepEqual(ordinary.candidates, []);
  assert.deepEqual(ordinary.audit, []);
  f.data.events.push(payment('revision', first, old, startedAt + 50_000, midnight + 55_000));
  f.data.costs[a] = 320;
  f.repair();
  assert.throws(f.repair, {status: 409});
  await f.tick(midnight + 140_000);
  const [revision] = f.read(originDay);
  assert.equal(revision.orderCount, 3);
  assert.equal(revision.sessionSpendFen, 820);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_session_archive WHERE active').get().n, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_settlement').get().n, 1);
});

for (const kind of ['rooms', 'awemes']) for (const code of [40110, 40130]) {
  test('跨日补查触发 ' + kind + ' 限流 ' + code + ' 时维持原归档和当日读数，重启后按作用域等待', async t => {
    const f = await start(t);
    await f.tick(before);
    const saved = f.read(originDay);
    assert.equal(saved.length, 1);
    const at = midnight + 125_000;
    f.data.shows[nextDay] = [{...room, roomId: '880012', anchorId: '771113', awemeId: 'other', startedAt: midnight + 1_000,
      endedAt: null, status: 'LIVING'}];
    f.data.limit = {day: originDay, id: a, path: oceanPaths[kind], code};
    f.data.calls.length = 0;
    await f.tick(at);
    assert.equal(f.state().health.throttled, false);
    assert.equal(f.state().health.collection[kind].throttled, code === 40130 ? 1 : 2);
    assert.equal(f.state().rooms[0].observedAt, at);
    assert.deepEqual(f.read(originDay), saved);
    const prior = f.list().settlements.find(item => item.roomId === room.roomId);
    assert.equal(prior.status, 'verified');
    assert.equal(prior.observedAt, before);
    assert.equal(prior.nextAt, at + 90_000);
    assert.match(prior.message, /重试/u);
    assert.deepEqual(f.data.calls.filter(call => call.day === originDay).map(call => call.id), [a]);
    f.data.calls.length = 0;
    f.data.limit = null;
    await f.open();
    await f.tick(at + 89_999);
    assert.equal(f.state().accounts[0].costAt, at + 89_999);
    assert.deepEqual(f.data.calls.map(call => call.id), code === 40130 ? [b] : []);
    assert.deepEqual(f.read(originDay), saved);
    f.data.calls.length = 0;
    await f.tick(at + 90_000);
    assert.deepEqual(f.data.calls.filter(call => call.day === originDay).map(call => call.id), [a, b]);
    assert.equal(f.read(originDay)[0].observedAt, at + 90_000);
    assert.equal(f.state().health.collection, undefined);
  });
}

for (const http of [true, false]) {
  test('跨日补查遇到' + (http ? ' HTTP 429' : '未知接口范围') + ' 时保留全局等待和历史凭据', async t => {
    const f = await start(t);
    await f.tick(before);
    const previous = f.read(originDay);
    const at = midnight + 125_000;
    f.data.limit = {day: originDay, id: a, http, code: 40110, path: oceanPaths.standard};
    await f.tick(at);
    assert.equal(f.state().health.throttled, true);
    assert.deepEqual(f.read(originDay), previous);
    f.data.limit = null;
    await f.open();
    f.data.calls.length = 0;
    await f.tick(at + 89_999);
    assert.equal(f.state().health.throttled, true);
    assert.deepEqual(f.data.calls, []);
    await f.tick(at + 90_000);
    assert.equal(f.state().health.throttled, false);
    assert.equal(f.read(originDay)[0].observedAt, at + 90_000);
  });
}

test('跨日补查遇常规采集的单户冷却时不重发，另一户的正常场次继续采集', async t => {
  const f = await start(t);
  await f.tick(before);
  const at = midnight + 115_000;
  f.data.limit = {day: nextDay, id: a, path: oceanPaths.rooms, code: 40130};
  await f.tick(at);
  f.data.limit = null;
  f.data.calls.length = 0;
  await f.open();
  await f.tick(at + 5_000);
  await f.tick(at + 89_999);
  assert.deepEqual(f.data.calls, [{id: b, handles: ['handle'], day: nextDay}]);
  assert.equal(f.state().accounts[0].costAt, at + 89_999);
  assert.equal(f.list().settlements[0].nextAt, at + 90_000);
  await f.tick(at + 90_000);
  assert.deepEqual(f.data.calls.filter(call => call.day === originDay).map(call => call.id), [a, b]);
  assert.equal(f.read(originDay)[0].observedAt, at + 90_000);
});

test('跨日补查同户另一主播时段重叠且第二户限流时保留无冲突的历史凭据', async t => {
  const f = await start(t);
  await f.tick(before);
  const previous = f.read(originDay);
  assert.equal(previous.length, 1);
  f.data.shows[originDay].push({...room, roomId: '880012', anchorId: '771113', awemeId: 'other'});
  f.data.limit = {day: originDay, id: b, path: oceanPaths.rooms, code: 40130};
  await f.tick(midnight + 125_000);
  assert.deepEqual(f.read(originDay), previous);
  assert.match(f.list().settlements[0].message, /重试/u);
});

test('跨日补查第一户发现身份变化后第二户限流，历史金额持续待核', async t => {
  const f = await start(t);
  await f.tick(before);
  assert.equal(f.read(originDay).length, 1);
  f.data.shows[originDay] = [{...room, anchorId: '771114'}];
  f.data.limit = {day: originDay, id: b, path: oceanPaths.rooms, code: 40130};
  await f.tick(midnight + 125_000);
  assert.equal(f.state().health.throttled, false);
  assert.equal(f.list().settlements[0].status, 'pending');
  withheld(f.list().settlements[0]);
  assert.deepEqual(f.read(originDay), []);
  f.data.limit = null;
  await f.tick(midnight + 215_000);
  assert.deepEqual(f.read(originDay), []);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_session_archive WHERE active').get().n, 0);
});

test('跨日补查订单接口返回 429 时继续采集巨量消耗与场次', async t => {
  const f = await start(t);
  await f.tick(before);
  f.data.orderLimit = true;
  const at = midnight + 125_000;
  await f.tick(at);
  assert.equal(f.state().health.throttled, false);
  assert.equal(f.state().health.collection, undefined);
  assert.equal(f.list().settlements[0].status, 'pending');
  await f.tick(at + 30_000);
  assert.equal(f.state().accounts[0].costAt, at + 30_000);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM td_center_throttle').get().n, 0);
});

test('缺少任一分户下播金额时持续待核，完整恢复前不生成复盘', async t => {
  const f = await start(t);
  delete f.data.costs[b];
  await f.tick(before);
  assert.equal(f.list().settlements[0].status, 'pending');
  await f.tick(midnight + 20_000);
  assert.deepEqual(f.read(originDay), []);
  assert.equal(f.list().settlements[0].status, 'pending');
  f.data.costs[b] = 500;
  await f.tick(midnight + 100_000);
  assert.equal(f.read(originDay)[0].sessionSpendFen, 750);
  await f.tick(midnight + 29 * 86_400_000);
  assert.equal(f.list().settlements.length, 0);
  assert.throws(() => f.read(originDay), {status: 400});
});

test('没有已映射场次时显式同步当日候选，复用配额，仅保留完整身份并标记同名冲突', async t => {
  const f = await start(t);
  f.data.shows[originDay] = [];
  f.data.events.push(payment('conflict', '88771', updated, startedAt, startedAt + 10));
  await f.tick(before);
  assert.equal(f.list().candidates.length, 0);
  assert.equal(f.data.windows.length, 0);
  await assert.rejects(f.sync(() => false), {status: 403});
  await assert.rejects(f.sync(() => true, AbortSignal.abort()), {status: 403});
  let authorized = true;
  const firstRequest = f.sync(() => authorized);
  authorized = false;
  await assert.rejects(firstRequest, {status: 403});
  assert.equal(f.list().candidates.length, 0);
  const [one, two] = await Promise.all([f.sync(() => true), f.sync(() => true)]);
  assert.deepEqual(one, two);
  assert.equal(one.sync.count, 3);
  assert.equal(one.candidates.filter(row => row.conflict).length, 2);
  assert.equal(f.data.windows.length, 1);
  assert.equal(f.data.windows[0].from, midnight - 86_400_000);
  assert.doesNotMatch(JSON.stringify(one), /test-order|private-user|乙\*|order_detail/u);
  assert.equal(one.version, 0);
});

test('原配置仅隔离有效期内已核实为无关的失联户，目录过期停算，重新核实后恢复', async t => {
  const f = await start(t);
  const at = midnight + 600_000;
  f.data.accounts[b] = ['unrelated'];
  f.data.shows[nextDay] = [{...room, startedAt: midnight + 100, endedAt: null, status: 'LIVING'}];
  f.data.events = [payment('live', first, old, midnight + 1000, at - 100)];
  assert.equal((await f.tick(at))[0].orderCount, 1);
  f.data.missing.add(b);
  const [isolated] = await f.tick(at + 20 * 60_000);
  assert.equal(isolated.orderCount, 1);
  assert.equal(isolated.partial, false);
  const onlyB = f.list().diagnostics.find(row => row.code === 'directory_unknown' && row.accountIds.includes(b));
  assert.deepEqual(onlyB.roomIds, []);
  assert.equal((await f.tick(at + 31 * 60_000))[0].orderCount, null);
  const expired = f.list().diagnostics.find(row => row.code === 'directory_unknown' && row.accountIds.includes(b));
  assert.deepEqual(expired.roomIds, [room.roomId]);
  f.data.missing.clear();
  assert.equal((await f.tick(at + 32 * 60_000))[0].orderCount, 1);
});

test('持续在播查询同时复核上日待核订单，区分上日迟单与当日支付', async t => {
  const f = await start(t);
  f.data.breakdown = true;
  await f.tick(before);
  f.data.breakdown = false;
  f.data.shows[nextDay] = [{...room, roomId: '990011', startedAt: midnight + 100, endedAt: null, status: 'LIVING'}];
  f.data.events.push(payment('live', first, old, midnight + 1000, midnight + 5000),
    payment('yesterday', first, old, endedAt - 1, midnight + 6000));
  const [live] = await f.tick(midnight + 80_000);
  assert.equal(live.orderCount, 1);
  assert.equal(live.costBasis.orderCount, 1);
  const [closed] = f.read(originDay);
  assert.equal(closed.orderCount, 2);
  assert.equal(closed.ordersAt, live.ordersAt);
  assert.deepEqual(f.data.windows.map(window => window.from), [midnight, midnight - 86_400_000]);
  assert.deepEqual(f.read(nextDay), []);
});

test('同名多抖音号在不同设备覆盖范围内重叠，确认前暂停两场计单', async t => {
  const f = await start(t);
  f.data.shows[originDay] = [room, {...room, awemeId: 'other', roomId: '880012', anchorId: '771113'}];
  await f.tick(before);
  const {id} = f.list().entries[0];
  const result = f.change({...entry, id, version: 0, awemeIds: ['handle', 'other']});
  assert.equal(result.diagnostics.filter(row => row.code === 'name_conflict').length, 2);
  const current = await f.tick(before + 45_000);
  assert.deepEqual(current.map(row => row.orderCount), [null, null]);
  assert.deepEqual(f.read(originDay), []);
  const partial = f.dispatch('settlement', {action: 'list'}, [a]);
  assert.ok(!JSON.stringify(partial).includes(room.roomId));
});

test('中心工作区在设备鉴权后开放管理员同步、并发版本校验和普通设备完整场次裁剪', async t => {
  const f = await start(t);
  f.data.shows[originDay] = [];
  const {post, tick} = await f.serve();
  await post('desk', 'roster', {action: 'sync'}, 403);
  await post('desk', 'roster', {action: 'list'}, 403);
  await post('desk', 'settlement', {action: 'repair', roomId: room.roomId, version: 0}, 403);
  assert.equal(f.data.windows.length, 0);
  const result = await post('manager', 'roster', {action: 'sync'}, 200);
  assert.equal(result.sync.count, 2);
  const save = {...entry, version: result.version, id: result.entries[0].id};
  await post('desk', 'roster', save, 403);
  const current = await post('manager', 'roster', save, 200);
  assert.equal(current.version, 1);
  await post('manager', 'roster', save, 409);
  f.data.shows[originDay] = [room];
  f.data.at += 50_000;
  await tick();
  const list = await post('desk', 'settlement', {action: 'list'}, 200);
  assert.equal(list.settlements[0].orderCount, 2);
  assert.deepEqual(list.audit, []);
  assert.deepEqual(list.candidates, []);
  assert.deepEqual(list.entries, []);
  const partial = await post('small', 'settlement', {action: 'list'}, 200);
  assert.deepEqual(partial.settlements, []);
  assert.equal(JSON.stringify(partial).includes(b), false);
});

test('管理员换绑或删除在播场次后立即撤下旧单量和成本，重新核实前保持待核', async t => {
  const f = await start(t);
  f.data.shows[originDay] = [{...room, status: 'LIVING', endedAt: null}];
  const {post, state, tick} = await f.serve();
  const read = async () => (await state()).rooms[0];
  const checkPending = async () => {
    const current = await read();
    assert.equal(current.orderCount, null);
    assert.equal(current.ordersAt, null);
    assert.equal(current.costBasis, null);
    assert.equal(current.partial, true);
    for (const point of current.trend ?? []) {
      assert.equal(point.orderCount, null);
      assert.equal(point.partial, true);
    }
  };
  const original = await read();
  assert.equal(original.costBasis.orderCount, 1);
  const list = await post('manager', 'roster', {action: 'list'}, 200);
  const id = list.entries[0].id;
  await post('manager', 'roster', {...entry, id, version: 0}, 200);
  await checkPending();
  f.data.at += 39_000;
  await tick();
  await checkPending();
  f.data.at += 1_000;
  await tick();
  const changed = await read();
  assert.equal(changed.anchorName, '乙');
  assert.equal(changed.costBasis.orderCount, 2);
  await post('manager', 'roster', {action: 'remove', version: 1, id, effectiveAt: startedAt}, 200);
  await checkPending();
});

test('换班生效时刻更新抖音号归属，已开播场次保留原主播和配对依据', async t => {
  const f = await start(t);
  f.data.shows[originDay] = [{...room, status: 'LIVING', endedAt: null}];
  const {post, state} = await f.serve();
  const list = await post('manager', 'roster', {action: 'list'}, 200);
  const effectiveAt = before + 10_000;
  await post('manager', 'roster', {...entry, effectiveAt, id: list.entries[0].id, version: 0}, 200);
  for (const offset of [-1, 0, 1]) {
    f.data.at = effectiveAt + offset;
    const {accounts, rooms} = await state();
    const handle = accounts[0].awemes.find(row => row.awemeId === 'handle');
    assert.equal(handle.anchorName, offset < 0 ? '甲' : '乙');
    assert.equal(rooms[0].anchorName, '甲');
    assert.equal(rooms[0].costBasis.orderCount, 1);
  }
});

test('首次接入时仅下播日返回零点整场次，当轮复核并按下播日归档', async t => {
  const f = await start(t);
  f.data.shows[originDay] = [];
  f.data.shows[nextDay] = [{...room, endedAt: midnight}];
  assert.deepEqual(await f.tick(midnight + 50_000), []);
  assert.deepEqual(f.read(originDay), []);
  const [closed] = f.read(nextDay);
  assert.equal(closed.endedAt, midnight);
  assert.equal(closed.orderCount, 1);
  assert.equal(closed.sessionSpendFen, 750);
  assert.equal(f.list().settlements[0].status, 'verified');
  await f.open();
  const tomorrow = midnight + 86_400_000;
  await f.tick(tomorrow + 60_000);
  f.data.calls.length = 0;
  f.data.costs[a] += 25;
  f.repair();
  await f.tick(tomorrow + 180_000);
  assert.equal(f.data.calls.some(row => row.day === originDay), false);
  assert.deepEqual(f.data.calls.filter(row => row.day === nextDay).map(row => row.id).sort(), [a, b]);
  const [corrected] = f.read(nextDay);
  assert.equal(corrected.endedAt, midnight);
  assert.equal(corrected.sessionSpendFen, 775);
  assert.equal(corrected.orderCount, 1);
  assert.deepEqual(f.read(originDay), []);
});

test('跨日持续运行时仅下播日返回零点回执，以同场核实结果结算', async t => {
  const f = await start(t);
  f.data.shows[originDay] = [{...room, status: 'LIVING', endedAt: null}];
  assert.equal((await f.tick(before))[0].orderCount, 1);
  f.data.shows[originDay] = [];
  f.data.shows[nextDay] = [{...room, endedAt: midnight}];
  f.data.calls.length = 0;
  assert.deepEqual(await f.tick(midnight + 50_000), []);
  assert.deepEqual(f.read(originDay), []);
  const [result] = f.read(nextDay);
  assert.equal(result?.sessionSpendFen, 750);
  assert.equal(result.orderCount, 1);
  assert.equal(result.endedAt, midnight);
  assert.equal(f.list().settlements[0].status, 'verified');
  assert.ok(f.data.calls.every(row => row.day === nextDay));
});

test('北京时间零点整下播补采成功后立即按下播日可见，在播列表不重复展示', async t => {
  const f = await start(t);
  f.data.shows[originDay] = [{...room, status: 'LIVING', endedAt: null}];
  assert.equal((await f.tick(before))[0].orderCount, 1);
  f.data.shows[originDay] = [{...room, endedAt: midnight}];
  f.data.shows[nextDay] = f.data.shows[originDay];
  f.data.events.push(payment('boundary', first, old, midnight, midnight + 5_000));
  assert.deepEqual(await f.tick(midnight + 50_000), []);
  assert.deepEqual(f.read(originDay), []);
  const [closed] = f.read(nextDay);
  assert.equal(closed.endedAt, midnight);
  assert.equal(closed.orderCount, 1);
  assert.equal(closed.sessionSpendFen, 750);
  assert.equal(f.list().settlements[0].status, 'verified');
  f.data.shows[nextDay] = [{...room, endedAt: null, status: 'LIVING'}];
  await f.tick(midnight + 95_000);
  assert.equal(f.state().rooms[0].status, 'LIVING');
  assert.deepEqual(f.read(nextDay), []);
  assert.deepEqual(f.list().settlements, []);
});

test('跨零点仍在播的同一房间保留原开播时间，下播后整场只归入下播日', async t => {
  const f = await start(t);
  const living = {...room, status: 'LIVING', endedAt: null};
  f.data.shows[originDay] = [living];
  f.data.shows[nextDay] = [living];
  assert.equal((await f.tick(before))[0].orderCount, 1);
  f.data.events.push(payment('after-midnight', first, old, midnight + 1000, midnight + 5000));
  assert.equal((await f.tick(midnight + 50_000))[0].orderCount, 2);
  assert.deepEqual(f.list().settlements, []);
  f.data.shows[nextDay] = [{...room, endedAt: midnight + 90_000}];
  const [closed] = await f.tick(midnight + 150_000);
  assert.equal(closed.orderCount, 2);
  assert.equal(closed.startedAt, startedAt);
  assert.equal(f.list().settlements.length, 1);
  assert.equal(f.list().settlements[0].status, 'verified');
  assert.deepEqual(f.read(originDay), []);
  assert.equal(f.read(nextDay)[0].orderCount, 2);
});

test('授权抖音号解绑后隐藏既有结算，恢复前拒绝补查', async t => {
  const f = await start(t);
  await f.tick(before);
  const list = () => f.dispatch('settlement', {action: 'list'}, [a, b]);
  assert.equal(list().settlements[0].orderCount, 1);
  f.data.accounts[b] = [];
  await f.tick(midnight + 1_300_000);
  assert.deepEqual(list().settlements, []);
  assert.equal(f.list().settlements[0].orderCount, null);
  assert.throws(f.repair, {status: 409});
  f.data.accounts[b] = ['handle'];
  await f.tick(midnight + 2_600_000);
  assert.equal(list().settlements[0].orderCount, 1);
});

test('跨场统计仅返回设备可见且归档凭据完整的结算，主播编号取巨量平台原文', async t => {
  const f = await start(t);
  const list = () => f.dispatch('settlement', {action: 'list'}, [a, b]);
  await f.tick(before);
  const result = list();
  assert.equal(result.truncated, false);
  assert.equal(result.settlements[0].anchorId, room.anchorId);
  assert.equal(result.settlements[0].status, 'verified');
  assert.equal(JSON.stringify(result).includes(first), false);
  assert.deepEqual(f.dispatch('settlement', {action: 'list'}, [b]).settlements, []);
  f.db.exec('UPDATE td_session_archive SET active=0');
  assert.deepEqual(list().settlements, []);
  f.db.exec('UPDATE td_session_archive SET active=1,orderCount=2');
  assert.deepEqual(list().settlements, []);
  f.db.exec('UPDATE td_session_archive SET orderCount=1');
  assert.equal(list().settlements.length, 1);
  f.db.exec('UPDATE td_settlement SET sessionSpendFen=99999');
  assert.deepEqual(list().settlements, []);
  assert.deepEqual(f.read(originDay), []);
});

test('当日已核实后碰到缺单时撤下统计，恢复后回到原场次', async t => {
  const f = await start(t);
  f.data.shows[originDay] = [{...room, startedAt: before - 600_000, endedAt: before - 200_000}];
  const verified = () => f.list().settlements.filter(row => row.status === 'verified');
  await f.tick(before - 180_000);
  assert.equal(verified().length, 1);
  f.data.breakdown = true;
  await f.tick(before - 80_000);
  assert.deepEqual(f.read(originDay), []);
  assert.deepEqual(verified(), []);
  f.data.breakdown = false;
  await f.tick(before);
  assert.equal(verified().length, 1);
});

test('三十天内逐日遵循中心复盘的可见上限，明确返回截断标记', async t => {
  const f = await start(t);
  f.data.events = [];
  f.data.shows[originDay] = Array.from({length: 513}, (_, index) => ({
    ...room, roomId: String(910000 + index), startedAt: before - (514 - index) * 1000, endedAt: before - (513 - index) * 1000,
  }));
  for (let round = 0; round < 9; round++) await f.tick(before + round);
  const result = f.dispatch('settlement', {action: 'list'}, [a, b]);
  assert.equal(result.truncated, true);
  assert.equal(result.settlements.length, 512);
  assert.deepEqual(result.settlements.map(row => row.roomId), f.read(originDay).map(row => row.roomId));
  assert.equal(f.dispatch('settlement', {action: 'list'}, [a]).truncated, false);
});

test('前日下播时间未知时逐户跨末端复查，只把前日最后一秒结算到前日', async t => {
  const f = await start(t);
  f.data.shows[originDay] = [{...room, status: 'LIVING', endedAt: null}];
  assert.equal((await f.tick(before))[0].orderCount, 1);
  assert.equal(f.data.boundaries, undefined);
  f.data.shows[originDay] = [{...room, endedAt: midnight - 1000}];
  f.data.events.push(payment('outside', first, old, midnight - 1000, midnight + 1000));
  assert.deepEqual(await f.tick(midnight + 50_000), []);
  assert.deepEqual(f.data.boundaries, [a, b].map(id => ({id, day: originDay})));
  const [result] = f.read(originDay);
  assert.equal(result.endedAt, midnight - 1000);
  assert.equal(result.orderCount, 1);
  assert.equal(result.sessionSpendFen, 750);
  assert.deepEqual(f.read(nextDay), []);
});
