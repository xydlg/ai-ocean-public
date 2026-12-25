import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import test from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {callCenter, centerAccountAction, centerState} from '../src/orgbravo/client-center.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const scales = [[100, 5, 2], [500, 20, 5], [1000, 50, 10], [2000, 100, 20]];
const day = '2026-12-12';
const opening = Date.parse(day + 'T00:30:00+08:00');
const id = (prefix, index) => prefix + String(index).padStart(15, '0');
const sorted = rows => [...rows].sort();
const ms = duration => Math.round(duration * 10) / 10;
const ids = rows => rows.map(row => row.accountId);

function syntheticAccounts(accountCount, isLive) {
  return Array.from({length: accountCount}, (_, index) => {
    const aweme = {awemeId: id('911', index), name: '合成主播' + index};
    const room = isLive(index) ? {
      ...aweme, roomId: id('912', index), anchorId: id('913', index),
      status: 'LIVING', startedAt: opening, endedAt: null,
    } : null;
    return {index, accountId: id('910', index), name: '合成广告户' + index, aweme, room,
      spendFen: room ? 500 + index : 0, orders: 10 + index};
  });
}

function authorize(accounts, deviceCount) {
  const devices = Array.from({length: deviceCount}, (_, number) => {
    const token = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const visible = accounts.filter(row => row.index === 0 || row.index % deviceCount === number);
    const accountIds = ids(visible);
    assert.ok(accountIds.length <= 1024);
    const living = visible.filter(row => row.room);
    const denied = accounts.find(row => row.room && !accountIds.includes(row.accountId))?.accountId;
    return {token, visible, living, denied, watch: ids(living.slice(0, 2)),
      grant: {id: 'scale-' + number, tokenHash, accountIds}};
  });
  assert.deepEqual(sorted(new Set(devices.flatMap(device => device.grant.accountIds))), ids(accounts));
  return devices;
}

function detail({index, accountId, aweme, spendFen}) {
  const projectId = id('914', index);
  const common = {accountId, awemeId: aweme.awemeId, enabled: true, status: 'DELIVERY_OK'};
  return {accountId, company: 'orgbravo', partial: false,
    standard: [{...common, id: projectId, projectId, spendFen}],
    marketing: [{...common, id: id('915', index), projectId: id('916', index), parentEnabled: true, spendFen: 0}],
    tasks: [{...common, id: id('917', index), projectId, settingType: 'RATIO', rate: 25}],
    materials: [{id: id('918', index), edition: 'standard', adId: projectId, projectId, spendFen}]};
}

async function startSource(accounts, now) {
  const byId = new Map(accounts.map(row => [row.accountId, row]));
  const byName = new Map(accounts.filter(row => row.room).map(row => [row.room.name, row]));
  const reads = {costs: [], awemes: [], rooms: [], detail: [], orders: []};
  const observed = Object.fromEntries(Object.keys(reads).map(kind => [kind, new Map()]));
  const batches = {costs: [], orders: []};
  let requests = 0, received = 0, directories = 0, busy = 0, peak = 0, failure, idle;
  function record(kind, key) {
    const at = now();
    const times = observed[kind].get(key) ?? {first: at, last: at, gap: 0, shortest: Infinity, count: 0};
    if (times.count) times.shortest = Math.min(times.shortest, at - times.last);
    times.gap = Math.max(times.gap, at - times.last);
    times.last = at;
    times.count++;
    observed[kind].set(key, times);
  }
  function account(kind, accountId) {
    assert.ok(byId.has(accountId), '合成数据源收到未授权广告户');
    reads[kind].push(accountId);
    record(kind, accountId);
    return byId.get(accountId);
  }
  const handlers = {
    directory() {
      directories++;
      return accounts.map(({accountId, name}) => ({accountId, name, company: 'orgbravo'}));
    },
    costs(accountIds, date) {
      assert.equal(date, day);
      assert.ok(accountIds.length > 0 && accountIds.length <= 100);
      batches.costs.push(accountIds.length);
      return accountIds.map(accountId => ({accountId, spendFen: account('costs', accountId).spendFen}));
    },
    awemes: accountId => [account('awemes', accountId).aweme],
    rooms(accountId, awemeIds, date) {
      assert.equal(date, day);
      const {aweme, room, spendFen} = account('rooms', accountId);
      assert.deepEqual(awemeIds, [aweme.awemeId]);
      return room ? [{...room, reportedSpendFen: spendFen}] : [];
    },
    detail(accountId, date) {
      assert.equal(date, day);
      return detail(account('detail', accountId));
    },
    orders(queries) {
      assert.ok(queries.length > 0 && queries.length <= 64);
      batches.orders.push(queries.length);
      const rows = queries.map(query => {
        assert.equal(query.from, opening);
        assert.equal(query.to, null);
        const row = byName.get(query.name);
        reads.orders.push(row.accountId);
        record('orders', row.room.roomId);
        return {...query, count: row.orders, partial: false};
      });
      return {asOf: now(), rows, partial: false};
    },
  };
  const server = createServer(async (req, res) => {
    received++;
    try {
      assert.equal(req.method, 'POST');
      const parts = [];
      for await (const part of req) parts.push(part);
      const args = JSON.parse(Buffer.concat(parts).toString('utf8'));
      const result = handlers[req.url.slice(1)](...args);
      res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(result));
    } catch (error) {
      failure ??= error;
      res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  function read(kind) {
    return async (...args) => {
      requests++;
      peak = Math.max(peak, ++busy);
      try {
        const response = await fetch(base + '/' + kind, {
          method: 'POST', body: JSON.stringify(args), signal: AbortSignal.timeout(10_000),
        });
        assert.equal(response.status, 200);
        return await response.json();
      } catch (error) {
        failure ??= error;
        throw error;
      } finally {
        if (--busy === 0) idle?.resolve();
      }
    };
  }
  return {
    ocean: {directory: read('directory'), costs: read('costs'), awemes: read('awemes'),
      rooms: read('rooms'), detail: read('detail')},
    orders: read('orders'), reads, batches, observed, liveCount: byName.size,
    get requests() { return requests; },
    get received() { return received; },
    get directories() { return directories; },
    get peak() { return peak; },
    async check() {
      const launched = requests;
      if (busy) {
        idle ??= Promise.withResolvers();
        await idle.promise;
        idle = undefined;
        await nextTurn();
      }
      if (failure) throw failure;
      assert.equal(requests, launched, '采集轮结束后新增上游请求');
      assert.equal(received, launched, '上游到达次数与发起次数不符');
      assert.ok(peak <= 4, '中心采集并发超过 4');
    },
    async close() {
      const done = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await done;
    },
  };
}

test('两条上游请求在回环服务收到前已计数，采集轮核验等待两条回执', async t => {
  const accounts = syntheticAccounts(2, () => false);
  const source = await startSource(accounts, () => opening);
  t.after(() => source.close());
  const replies = [];
  const reads = accounts.map(async row => {
    const [aweme] = await source.ocean.awemes(row.accountId);
    replies.push(aweme.awemeId);
  });
  assert.equal(source.requests, 2);
  assert.equal(source.received, 0);
  const checked = source.check().then(() => {
    assert.equal(source.received, 2);
    assert.deepEqual(sorted(replies), accounts.map(row => row.aweme.awemeId));
  });
  await Promise.all([...reads, checked]);
});

async function collect(app, source, ready, maxRounds) {
  let rounds = 0, longest = 0, detailsAt, ordersAt;
  const start = performance.now();
  while (rounds < maxRounds && !ready()) {
    const before = performance.now();
    await app.center.tick();
    await source.check();
    longest = Math.max(longest, performance.now() - before);
    rounds++;
    if (source.reads.detail.length === source.liveCount) detailsAt ??= rounds;
    if (source.reads.orders.length === source.liveCount) ordersAt ??= rounds;
  }
  assert.ok(ready(), '采集等待超限，实际轮数 ' + rounds + '，已查房间户数 ' + source.reads.rooms.length);
  return {rounds, duration: ms(performance.now() - start), longest: ms(longest), detailsAt, ordersAt};
}

function verify(state, device, watch) {
  const {visible, living, grant} = device;
  assert.equal(state.company, 'orgbravo');
  assert.equal(state.version, '2.0');
  assert.equal(state.health.directoryReady, true);
  assert.equal(state.health.detailTruncated, false);
  assert.equal(state.health.collectorError, undefined);
  assert.equal(state.health.timelineError, undefined);
  assert.deepEqual(state.controlAccountIds, []);
  assert.deepEqual(sorted(state.watch), sorted(watch));
  const count = visible.length;
  assert.deepEqual(state.health.directory, {accounts: count, costs: count, awemes: count, rooms: count,
    details: living.length, pending: 0, retrying: 0});
  assert.deepEqual(sorted(ids(state.accounts)), grant.accountIds);
  const byId = new Map(visible.map(row => [row.accountId, row]));
  for (const row of state.accounts) {
    const expected = byId.get(row.accountId);
    assert.equal(row.name, expected.name);
    assert.equal(row.costFen, expected.spendFen);
    assert.deepEqual(row.awemes, [expected.aweme]);
    if (!expected.room) {
      assert.equal(row.detail, null);
      continue;
    }
    const {index, spendFen} = expected;
    assert.equal(row.stale, false);
    assert.equal(row.detail.standard[0].id, id('914', index));
    assert.equal(row.detail.standard[0].spendFen, spendFen);
    assert.equal(row.detail.marketing[0].id, id('915', index));
    assert.equal(row.detail.tasks[0].projectId, id('914', index));
    assert.equal(row.detail.materials[0].id, id('918', index));
  }
  assert.deepEqual(sorted(state.rooms.map(room => room.roomId)), living.map(row => row.room.roomId));
  for (const room of state.rooms) {
    const expected = byId.get(room.accountIds[0]);
    assert.deepEqual(room.accountIds, [expected.accountId]);
    assert.equal(room.roomId, expected.room.roomId);
    assert.equal(room.status, 'LIVING');
    assert.equal(room.partial, false);
    assert.equal(room.orderCount, expected.orders);
    assert.equal(room.sessionSpendFen, expected.spendFen);
    assert.deepEqual(room.spendByAccount, [{accountId: expected.accountId, fen: expected.spendFen, at: room.observedAt}]);
  }
}

async function snapshots(devices, signal, waves) {
  const elapsed = [], accounts = new Set(), rooms = new Set();
  let maxBytes = 0;
  for (let wave = 0; wave < waves; wave++) {
    const results = await Promise.all(devices.map(async device => {
      const started = performance.now();
      const state = await callCenter(device.connection, '/api/state', undefined, signal);
      elapsed.push(performance.now() - started);
      return {device, state};
    }));
    for (const {device, state} of results) {
      verify(state, device, device.watch);
      for (const row of state.accounts) accounts.add(row.accountId);
      for (const room of state.rooms) rooms.add(room.roomId);
      maxBytes = Math.max(maxBytes, Buffer.byteLength(JSON.stringify(state)));
    }
  }
  elapsed.sort((a, b) => a - b);
  const percentile = p => ms(elapsed[Math.ceil(elapsed.length * p) - 1]);
  return {快照请求: elapsed.length, P50毫秒: percentile(0.5), P95毫秒: percentile(0.95),
    最大快照字节: maxBytes, 可见户: accounts.size, 可见在播房间: rooms.size};
}

async function checkSharing(app, source, devices, accounts, signal) {
  const {reads} = source;
  const expected = sorted(new Set(devices.flatMap(device => device.watch)));
  assert.equal(expected.length, devices.length + 1);
  const subscribe = () => Promise.all(devices.map(device =>
    centerAccountAction(device.connection, '/api/watch', device.watch, signal)));
  const before = source.requests;
  const offset = reads.detail.length;
  await Promise.all(devices.map(async device => {
    const state = await centerState(device.connection, signal);
    verify(state, device, []);
  }));
  if (accounts.length > 1024) {
    const watch = size => centerAccountAction(devices[0].connection, '/api/watch', ids(accounts.slice(0, size)), signal);
    await assert.rejects(watch(1024), {status: 403});
    await assert.rejects(watch(1025), {status: 400});
  }
  assert.equal(source.requests, before);
  await subscribe();
  const pending = app.db.prepare('SELECT COUNT(*) AS n FROM td_center_account WHERE pending != 0');
  assert.equal(pending.get().n, expected.length);
  const wait = await collect(app, source, () => pending.get().n === 0, devices.length + 1);
  assert.deepEqual(sorted(reads.detail.slice(offset)), expected);
  assert.equal(source.requests - before, expected.length);
  const marker = source.requests;
  await subscribe();
  await Promise.all(devices.map(async ({connection, denied}) => {
    await assert.rejects(centerState(connection, signal, denied), {status: 403});
    await assert.rejects(centerAccountAction(connection, '/api/watch', [denied], signal), {status: 403});
    await assert.rejects(centerAccountAction(connection, '/api/refresh', [denied], signal), {status: 403});
  }));
  const stats = await snapshots(devices, signal, Math.max(3, Math.ceil(20 / devices.length)));
  await app.center.tick();
  await source.check();
  assert.equal(source.requests, marker);
  assert.equal(pending.get().n, 0);
  return {...stats, 关注采集轮数: wait.rounds, 关注去重户: expected.length, 重复读取上游请求: source.requests - marker};
}

async function reconnect(app, source, devices, shared, signal, at) {
  const [offline, ...online] = devices;
  const session = new AbortController();
  const pending = centerState(offline.connection, session.signal);
  session.abort();
  await assert.rejects(pending, {name: 'AbortError'});

  const marker = source.requests;
  const offsets = Object.entries(source.reads).map(([kind, rows]) => [kind, rows.length]);
  shared.spendFen += 137;
  await Promise.all(online.map(({connection}) =>
    centerAccountAction(connection, '/api/refresh', [shared.accountId], signal)));
  await app.center.tick();
  await source.check();
  assert.equal(source.requests - marker, 3);
  for (const [kind, offset] of offsets) {
    const expected = ['costs', 'rooms', 'detail'].includes(kind) ? [shared.accountId] : [];
    assert.deepEqual(source.reads[kind].slice(offset), expected, kind);
  }
  const refreshed = await centerState(online[0].connection, signal);
  verify(refreshed, online[0], online[0].watch);
  const resumed = await centerState(offline.connection, signal);
  verify(resumed, offline, offline.watch);
  const current = state => state.accounts.find(row => row.accountId === shared.accountId);
  assert.deepEqual(current(resumed), current(refreshed));
  assert.equal(current(resumed).costAt, at);
  assert.equal(current(resumed).detailAt, at);
  assert.equal(source.requests - marker, 3);
}

async function openScale(t, accounts, devices) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-scale-'));
  let source, app, clock = opening;
  const now = () => clock;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      try { await source?.close(); }
      finally { await rm(directory, {recursive: true, force: true}); }
    }
    await assert.rejects(stat(directory), {code: 'ENOENT'});
  });
  source = await startSource(accounts, now);
  const config = {directory, now, devices: devices.map(row => row.grant), collectionAccountIds: ids(accounts),
    intervalMs: 3_600_000, ocean: source.ocean, orders: source.orders};
  const started = performance.now();
  app = await startCenter(config);
  const listening = ms(performance.now() - started);
  for (const device of devices) device.connection = {url: app.url, token: device.token};
  return {app, source, listening, now,
    advance: elapsed => { clock = opening + elapsed; },
    async reopen(port) {
      app = await startCenter({...config, port});
      return app;
    }};
}

for (const [accountCount, roomCount, deviceCount] of scales) {
  test(`企业乙 ${accountCount} 户、${roomCount} 个在播房间、${deviceCount} 台设备的采集、隔离、共享和恢复`,
    {timeout: 180_000}, async t => {
      const accounts = syntheticAccounts(accountCount, index => index < roomCount);
      const devices = authorize(accounts, deviceCount);
      const fixture = await openScale(t, accounts, devices);
      const {source, listening} = fixture;
      let {app} = fixture;
      const {reads, batches} = source;
      const ready = () => reads.rooms.length === accountCount &&
        reads.detail.length === roomCount && reads.orders.length === roomCount;
      const cold = await collect(app, source, ready, Math.ceil(accountCount / 4) + 4);
      assert.equal(source.directories, 1);
      assert.equal(batches.costs.length, Math.ceil(accountCount / 100));
      for (const kind of ['costs', 'awemes', 'rooms']) assert.deepEqual(sorted(reads[kind]), ids(accounts), kind);
      const liveIds = ids(accounts.filter(row => row.room));
      for (const kind of ['detail', 'orders']) assert.deepEqual(sorted(reads[kind]), liveIds, kind);
      assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM td_center_account').get().n, accountCount);
      assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM td_center_detail').get().n, roomCount);
      t.diagnostic(JSON.stringify({授权户: accountCount, 在播房间: roomCount, 设备: deviceCount,
        单机最多户: Math.max(...devices.map(device => device.visible.length)), 监听毫秒: listening,
        在播明细齐全轮次: cold.detailsAt, 订单齐全轮次: cold.ordersAt, 全部采集轮数: cold.rounds,
        连续采集毫秒: cold.duration, 最慢轮毫秒: cold.longest,
        冷启动上游请求: source.requests, 峰值并发: source.peak, 消耗批次: batches.costs.length, 订单批次: batches.orders.length}));

      const stats = await checkSharing(app, source, devices, accounts, t.signal);
      assert.equal(stats.可见户, accountCount);
      assert.equal(stats.可见在播房间, roomCount);
      t.diagnostic(JSON.stringify(stats));

      fixture.advance(1000);
      await reconnect(app, source, devices, accounts[0], t.signal, fixture.now());
      const marker = source.requests;
      const port = Number(new URL(app.url).port);
      const closing = performance.now();
      await Promise.all([app.close(), app.close()]);
      assert.equal(app.db.isOpen, false);
      const closed = ms(performance.now() - closing);
      await assert.rejects(centerState(devices[0].connection, t.signal), {status: 502});
      const restarting = performance.now();
      app = await fixture.reopen(port);
      await app.center.tick();
      await source.check();
      await Promise.all(devices.map(async device => {
        const state = await centerState(device.connection, t.signal);
        verify(state, device, device.watch);
      }));
      const recovery = ms(performance.now() - restarting);
      assert.equal(source.directories, 2);
      assert.equal(source.requests - marker, 1);
      assert.equal(app.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      await app.close();
      assert.equal(app.db.isOpen, false);
      t.diagnostic(JSON.stringify({关闭毫秒: closed, 重启至全设备回读毫秒: recovery,
        重启目录核验: source.requests - marker, 恢复设备: deviceCount}));
    });
}

const seconds = at => Math.floor((at - opening) / 1000);
const spendAt = (row, at) => row.spendFen ? 500 + row.index + seconds(at) : 0;
const ordersAt = at => 10 + seconds(at);

function freshRoom(observed, row, at) {
  const read = observed.rooms.get(row.accountId);
  return read !== undefined && at - read.last < 300_000;
}

function verifyProgress(state, device, observed, at) {
  const {visible, living, grant} = device;
  const {health} = state;
  const total = visible.length;
  const rooms = visible.filter(row => freshRoom(observed, row, at)).length;
  const pending = at - opening >= 300_000 ? total - rooms : 0;
  assert.equal(health.directoryReady, true);
  assert.equal(health.ordersEnabled, true);
  assert.equal(health.collectorError, undefined);
  assert.equal(health.timelineError, undefined);
  assert.equal(health.throttled, false);
  assert.equal(health.degraded, pending ? true : undefined);
  assert.deepEqual(health.collection, pending ? {rooms: {total, pending}} : undefined);
  assert.deepEqual(health.directory, {accounts: total, costs: total, rooms, pending: 0, retrying: 0,
    awemes: visible.filter(row => observed.awemes.has(row.accountId)).length,
    details: living.filter(row => observed.detail.has(row.accountId)).length});
  assert.deepEqual(sorted(ids(state.accounts)), grant.accountIds);
  assert.deepEqual(state.controlAccountIds, []);
  assert.deepEqual(state.watch, []);
  const rows = new Map(state.accounts.map(row => [row.accountId, row]));
  for (const row of visible) {
    const current = rows.get(row.accountId);
    const detailAt = observed.detail.get(row.accountId)?.last ?? null;
    assert.equal(current.costAt, observed.costs.get(row.accountId).last);
    assert.equal(current.costFen, spendAt(row, current.costAt));
    assert.equal(current.detailAt, detailAt);
    assert.equal(current.stale, detailAt === null || !freshRoom(observed, row, at));
    if (detailAt === null) {
      assert.equal(current.detail, null);
      continue;
    }
    assert.equal(current.detail.standard[0].id, id('914', row.index));
    assert.equal(current.detail.standard[0].spendFen, spendAt(row, detailAt));
  }
  const groups = Map.groupBy(living.filter(row => observed.rooms.has(row.accountId)), row => row.room.roomId);
  assert.deepEqual(sorted(state.rooms.map(room => room.roomId)), sorted(groups.keys()));
  for (const room of state.rooms) {
    const group = groups.get(room.roomId);
    const reported = group.map(row => {
      const last = observed.rooms.get(row.accountId).last;
      return {accountId: row.accountId, fen: spendAt(row, last), at: last};
    });
    const checked = observed.orders.get(room.roomId)?.last ?? null;
    assert.deepEqual(sorted(room.accountIds), ids(group));
    assert.equal(room.status, 'LIVING');
    assert.equal(room.observedAt, Math.max(...reported.map(row => row.at)));
    assert.deepEqual(room.spendByAccount, reported);
    assert.equal(room.sessionSpendFen, reported.reduce((sum, row) => sum + row.fen, 0));
    assert.equal(room.ordersAt, checked);
    assert.equal(room.orderCount, checked === null ? null : ordersAt(checked));
    assert.equal(room.partial, checked === null);
  }
}

function coverage(accounts, observed, at, pending) {
  const unseen = accounts.filter(row => !observed.rooms.has(row.accountId));
  const expired = accounts.filter(row => observed.rooms.has(row.accountId) && !freshRoom(observed, row, at));
  return {业务秒: (at - opening) / 1000, 已查户: observed.rooms.size,
    有效户: observed.rooms.size - expired.length, 未查空闲户: unseen.filter(row => !row.room).length,
    过期户: expired.length, 过期在播户: expired.filter(row => row.room).length, 告警户: pending,
    在播已查户: accounts.filter(row => row.room && observed.rooms.has(row.accountId)).length,
    明细户: observed.detail.size, 订单场次: observed.orders.size};
}

function checkIntervals(records, keys, end, limit) {
  let maxGap = 0, latestStart = 0, fewest = Infinity;
  for (const key of keys) {
    const times = records.get(key);
    assert.ok(times, '未完成首次采集 ' + key);
    const gap = Math.max(times.gap, end - times.last);
    assert.ok(gap <= limit, `${key} 最长间隔 ${gap} 毫秒，超过 ${limit} 毫秒`);
    maxGap = Math.max(maxGap, gap);
    latestStart = Math.max(latestStart, times.first - opening);
    fewest = Math.min(fewest, times.count);
  }
  return {首次齐全秒: latestStart / 1000, 最大间隔秒: maxGap / 1000, 最少采集次数: fewest};
}

function checkRequests(source, accounts, duration) {
  const {observed, reads, batches, directories} = source;
  const byId = new Map(accounts.map(row => [row.accountId, row]));
  assert.equal(reads.awemes.length, accounts.length);
  assert.ok(directories <= Math.floor(duration / 60_000) + 1);
  assert.equal(batches.costs.length, Math.ceil(accounts.length / 100) * observed.costs.get(accounts[0].accountId).count);
  for (const kind of ['costs', 'rooms', 'detail', 'orders']) {
    for (const [key, record] of observed[kind]) {
      const row = byId.get(key);
      let minimum = 30_000;
      if (kind === 'rooms') minimum = row.room ? (row.spendFen ? 20_000 : 30_000) : 180_000;
      if (kind === 'detail') minimum = row.spendFen ? 20_000 : 180_000;
      assert.ok(record.shortest >= minimum, `${kind} ${key} 最短间隔 ${record.shortest} 毫秒`);
    }
  }
  if (accounts.length === 2000) {
    assert.deepEqual(batches.orders.slice(0, 2), [64, 36]);
    assert.ok(batches.orders.length <= (Math.floor(duration / 30_000) + 1) * 2);
  }
  return {峰值并发: source.peak, 消耗批次: batches.costs.length, 授权读取: reads.awemes.length,
    场次读取: reads.rooms.length, 明细读取: reads.detail.length, 订单批次: batches.orders.length};
}

async function sustain(t, accounts, devices, phases, checkpoints) {
  const live = accounts.filter(row => row.room);
  const {app, source, advance, now} = await openScale(t, accounts, devices);
  const {observed} = source;
  const started = performance.now();
  const progress = [];
  const elapsed = [0];
  for (const {step, until} of phases) {
    while (elapsed.at(-1) < until) elapsed.push(elapsed.at(-1) + step);
  }
  const duration = phases.at(-1).until;
  const rounds = elapsed.length - 1;
  let allSeen, firstExpired, maxPending = 0;
  for (let round = 0; round <= rounds; round++) {
    t.signal.throwIfAborted();
    advance(elapsed[round]);
    const at = now();
    for (const row of live) {
      row.spendFen = spendAt(row, at);
      row.orders = ordersAt(at);
    }
    await app.center.tick();
    await source.check();
    if (observed.rooms.size === accounts.length) allSeen ??= at - opening;
    if (phases.length > 1 && elapsed[round] >= phases[0].until + 20_000) {
      for (const {accountId} of live) {
        assert.ok(at - observed.rooms.get(accountId).last < 20_000, '恢复后场次更新滞后 ' + accountId);
        assert.ok(at - observed.detail.get(accountId).last < 20_000, '恢复后明细更新滞后 ' + accountId);
      }
    }
    if (!checkpoints.has(elapsed[round] / 1000) && round !== rounds) continue;
    const marker = source.requests;
    const alerts = await Promise.all(devices.map(async device => {
      const state = await centerState(device.connection, t.signal);
      verifyProgress(state, device, observed, at);
      return state.health.collection?.rooms.pending ?? 0;
    }));
    assert.equal(source.requests, marker);
    assert.equal(source.received, marker);
    const point = coverage(accounts, observed, at, alerts.reduce((sum, count) => sum + count, 0));
    assert.equal(point.过期在播户, 0);
    assert.equal(point.告警户, at - opening >= 300_000 ? accounts.length - point.有效户 : 0);
    if (point.过期户) firstExpired ??= at - opening;
    maxPending = Math.max(maxPending, point.告警户);
    progress.push(point);
  }
  const end = now();
  const payers = ids(live.filter(row => row.spendFen > 0));
  const roomIds = new Set(live.map(row => row.room.roomId));
  t.diagnostic(JSON.stringify({轮数: rounds + 1, 业务时长秒: (end - opening) / 1000,
    本地运行毫秒: ms(performance.now() - started), 上游请求: source.requests,
    目录核验: source.directories, 首次全户查齐秒: allSeen / 1000, 快照进度: progress}));
  assert.ok(end - opening >= duration);
  assert.deepEqual(sorted(observed.rooms.keys()), ids(accounts));
  assert.deepEqual(sorted(observed.awemes.keys()), ids(accounts));
  assert.deepEqual(sorted(observed.detail.keys()), ids(live));
  assert.deepEqual(sorted(observed.orders.keys()), sorted(roomIds));
  const step = Math.max(...phases.map(phase => phase.step));
  const activeLimit = Math.max(Math.ceil(20_000 / step), Math.ceil(payers.length / 8)) * step;
  const costLimit = Math.ceil(30_000 / step) * step;
  const metrics = {
    全户消耗: checkIntervals(observed.costs, ids(accounts), end, costLimit),
    主投场次: checkIntervals(observed.rooms, payers, end, activeLimit),
    主投明细: checkIntervals(observed.detail, payers, end, activeLimit),
    订单: checkIntervals(observed.orders, roomIds, end, costLimit),
  };
  t.diagnostic(JSON.stringify({...metrics, 请求统计: checkRequests(source, accounts, end - opening)}));
  assert.equal(app.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  return {progress, allSeen, firstExpired, maxPending, observed, metrics, end};
}

test('2000 户、100 场、20 台设备持续 600 秒，90 秒内查齐订单且 300 秒内全量覆盖', {
  timeout: 240_000,
}, async t => {
  const accounts = syntheticAccounts(2000, index => index === 0 || index >= 1901);
  const devices = authorize(accounts, 20);
  const checkpoints = new Set([0, 12, 60, 90, 180, 299, 300, 360, 480, 540, 600]);
  const {progress, allSeen, firstExpired, maxPending, metrics, observed, end} =
    await sustain(t, accounts, devices, [{step: 1000, until: 600_000}], checkpoints);
  assert.equal(progress[0].在播已查户, 8);
  assert.equal(progress[0].明细户, 8);
  assert.equal(progress[0].订单场次, 0);
  assert.ok(metrics.主投场次.首次齐全秒 <= 12 && metrics.主投明细.首次齐全秒 <= 12);
  assert.ok(metrics.订单.首次齐全秒 <= 90 && allSeen < 300_000,
    `订单首次齐全 ${metrics.订单.首次齐全秒} 秒，全户首次查齐 ${allSeen / 1000} 秒，最多 ${maxPending} 户告警`);
  assert.equal(firstExpired, undefined);
  assert.equal(maxPending, 0);
  for (const point of progress) {
    if (point.业务秒 >= 90) assert.equal(point.订单场次, 100);
    if (point.业务秒 >= 299) assert.equal(point.有效户, 2000);
  }
  const idle = ids(accounts.filter(row => !row.room));
  const scan = checkIntervals(observed.rooms, idle, end, 299_000);
  assert.ok(scan.最少采集次数 >= 2);
  t.diagnostic(JSON.stringify({空闲户场次: scan}));
});

test('2000 户、100 场、20 台设备每轮 3 秒时按实际缺口告警，恢复到每轮 1 秒后补齐并清除告警', {
  timeout: 180_000,
}, async t => {
  const accounts = syntheticAccounts(2000, index => index === 0 || index >= 1901);
  const devices = authorize(accounts, 20);
  const phases = [{step: 3000, until: 480_000}, {step: 1000, until: 600_000}];
  const checkpoints = new Set([0, 36, 198, 270, 297, 300, 360, 450, 480, 510, 540, 570, 600]);
  const {progress, firstExpired, maxPending, metrics, observed, end, allSeen} =
    await sustain(t, accounts, devices, phases, checkpoints);
  const at = second => progress.find(point => point.业务秒 === second);
  assert.equal(at(0).在播已查户, 8);
  assert.equal(at(0).明细户, 8);
  assert.equal(at(36).在播已查户, 100);
  assert.equal(at(36).明细户, 100);
  assert.ok(metrics.订单.首次齐全秒 <= 270);
  assert.equal(at(297).告警户, 0);
  assert.equal(firstExpired, 300_000);
  assert.ok(at(300).未查空闲户 > 0 && at(300).过期户 > 0);
  assert.equal(at(300).告警户, at(300).未查空闲户 + at(300).过期户);
  assert.ok(allSeen > 300_000 && allSeen <= 480_000);
  assert.ok(maxPending > 0);
  assert.equal(at(480).未查空闲户, 0);
  assert.ok(at(480).过期户 > 0);
  assert.ok(at(510).告警户 < at(480).告警户);
  for (const point of progress) {
    if (point.业务秒 >= 270) assert.equal(point.订单场次, 100);
    if (point.业务秒 < 570) continue;
    assert.equal(point.有效户, 2000);
    assert.equal(point.告警户, 0);
  }
  const idle = ids(accounts.filter(row => !row.room));
  const scan = checkIntervals(observed.rooms, idle, end, 480_000);
  t.diagnostic(JSON.stringify({饱和时空闲户场次: scan}));
});

test('304 户每轮推进 2.6 秒，4 个消耗户和 7 个同场关联户在 360 秒内优先查证并持续更新', {
  timeout: 60_000,
}, async t => {
  const accounts = syntheticAccounts(304, index => index >= 300);
  const linked = accounts.slice(293, 300);
  for (const [index, row] of linked.entries()) {
    const primary = accounts[index === 6 ? 301 : 300];
    row.aweme = primary.aweme;
    row.room = primary.room;
  }
  const devices = authorize(accounts, 1);
  const checkpoints = new Set([0, 20.8, 93.6, 98.8, 104, 156, 192.4, 260, 299, 301.6]);
  const {progress, allSeen, maxPending, metrics, observed, end} =
    await sustain(t, accounts, devices, [{step: 2600, until: 360_000}], checkpoints);
  assert.equal(progress[0].在播已查户, 4);
  assert.equal(progress[0].明细户, 4);
  assert.equal(metrics.主投场次.首次齐全秒, 0);
  assert.equal(metrics.主投明细.首次齐全秒, 0);
  const rooms = checkIntervals(observed.rooms, ids(linked), end, 31_200);
  const details = checkIntervals(observed.detail, ids(linked), end, 240_000);
  const wait = Math.max(...ids(linked).map(key => observed.rooms.get(key).first - observed.awemes.get(key).first));
  t.diagnostic(JSON.stringify({关联户场次: rooms, 关联户明细: details, 抖音号核实后最长等待秒: wait / 1000}));
  assert.ok(wait <= 3 * 2600);
  assert.ok(rooms.首次齐全秒 <= 104);
  assert.ok(details.首次齐全秒 < allSeen / 1000);
  assert.ok(details.最少采集次数 >= 2);
  assert.ok(metrics.订单.首次齐全秒 <= 104);
  assert.equal(maxPending, 0);
  assert.ok(allSeen <= 195_000);
});
