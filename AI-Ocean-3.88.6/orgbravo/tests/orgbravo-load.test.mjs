import assert from 'node:assert/strict';
import {createHash, createHmac, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';

const initial = Date.parse('2026-12-12T01:00:00+08:00');
const day = '2026-12-12';
const spiPath = '/bridge/public/spi/oceanengine/orgbravo/';
const mib = 1024 * 1024;
const id = (prefix, index) => prefix + String(index).padStart(15, '0');
const sorted = ids => [...ids].sort();
const unique = ids => [...new Set(ids)];
const digest = value => createHash('sha256').update(value).digest('hex');
const milliseconds = value => Math.round(value * 10) / 10;

function dataset(accountCount, liveCount, heavy) {
  return Array.from({length: accountCount}, (_, index) => {
    const anchor = index === 1 && liveCount > 1 ? 0 : index;
    const name = '合成主播' + anchor;
    const awemeId = 'anchor_' + anchor;
    const room = index < liveCount ? {
      roomId: id('981', anchor), anchorId: id('982', anchor), awemeId, name,
      status: 'LIVING', startedAt: initial, endedAt: null,
    } : null;
    return {
      index, accountId: id('971', index), name: '合成广告户' + index,
      aweme: {awemeId, name}, room, heavy, spendFen: 0, partial: false,
    };
  });
}

function detail(account) {
  const {index, aweme, heavy} = account;
  const make = (length, fn) => Array.from({length}, (_, row) => fn(index * 100_000 + row, row));
  const metrics = {spendFen: 1234, shows: 5678, clicks: 901, paid: 23};
  const common = {...metrics, enabled: true, status: 'DELIVERY_OK', budgetFen: 150_000, bidFen: 2700};
  const standard = make(heavy ? 600 : 1, (key, row) => ({
    id: id('983', key), projectId: id('983', key), name: '合成智擎项目' + row, awemeId: aweme.awemeId, ...common,
  }));
  const marketing = make(heavy ? 600 : 1, (key, row) => ({
    id: id('984', key), projectId: id('985', key), name: '合成标准版单元' + row, awemeId: aweme.awemeId,
    parentEnabled: true, ...common,
  }));
  const tasks = make(heavy ? 200 : 1, (key, row) => ({
    id: id('986', key), projectId: standard[row].id, name: '合成溢价任务' + row, ...common,
    reasons: [], rate: 25, budgetMode: 'BUDGET_MODE_DAY', audience: ['年龄 25–34 岁'],
  }));
  const materials = make(heavy ? 13_000 : 2, (key, row) => {
    const ad = (row % 2 === 0 ? standard : marketing)[Math.floor(row / 2) % standard.length];
    return {
      id: id('987', key), edition: row % 2 === 0 ? 'standard' : 'marketing',
      projectId: ad.projectId, adId: ad.id, ...metrics,
    };
  });
  return {standard, marketing, tasks, materials, partial: account.partial};
}

function grant(id, accountIds) {
  const token = randomBytes(24).toString('hex');
  return {token, device: {id, tokenHash: digest(token), accountIds}};
}

async function startSources(accounts, now) {
  const byId = new Map(accounts.map(account => [account.accountId, account]));
  const calls = [];
  const errors = [];
  let active = 0, peak = 0;
  const directory = accounts.map(({accountId, name}) => ({accountId, name}));
  const forAccount = accountId => {
    assert.ok(byId.has(accountId), '上游收到范围外广告户');
    return byId.get(accountId);
  };
  const handlers = {
    directory: () => directory,
    costs(accountIds, requestedDay) {
      assert.equal(requestedDay, day);
      return accountIds.map(accountId => ({accountId, spendFen: forAccount(accountId).spendFen}));
    },
    awemes: accountId => [forAccount(accountId).aweme],
    rooms(accountId, awemeIds, requestedDay) {
      assert.equal(requestedDay, day);
      const {aweme, room} = forAccount(accountId);
      assert.deepEqual(awemeIds, [aweme.awemeId]);
      return room ? [room] : [];
    },
    detail(accountId, requestedDay) {
      assert.equal(requestedDay, day);
      return detail(forAccount(accountId));
    },
    orders(queries) {
      const rows = queries.map(query => {
        assert.equal(query.from, initial);
        assert.equal(query.to, null);
        return {...query, count: 10 + Number(query.name.slice('合成主播'.length)), partial: false};
      });
      return {asOf: now(), partial: false, rows};
    },
  };
  async function handle(req, res) {
    active++;
    peak = Math.max(peak, active);
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const kind = req.url.slice(1);
      const args = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      calls.push({kind, args});
      await delay(1);
      const body = JSON.stringify(handlers[kind](...args));
      res.writeHead(200, {'Content-Type': 'application/json'}).end(body);
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    } finally {
      active--;
    }
  }
  const server = createServer(handle);
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  const url = `http://127.0.0.1:${server.address().port}`;
  async function post(kind, args) {
    const response = await fetch(`${url}/${kind}`, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(args),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.arrayBuffer();
      throw new Error('合成数据服务响应失败');
    }
    return response.json();
  }
  return {
    calls, errors, peak: () => peak,
    ocean: Object.fromEntries(['directory', 'costs', 'awemes', 'rooms', 'detail'].map(kind => [
      kind, (...args) => post(kind, args),
    ])),
    orders: queries => post('orders', [queries]),
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

function centerApi(url) {
  let active = 0, peak = 0;
  async function request(path, {token, body, headers, stream, status}) {
    active++;
    peak = Math.max(peak, active);
    try {
      const response = await fetch(url + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(token === undefined ? {} : {Authorization: 'Bearer ' + token}),
          ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
          ...headers,
        },
        body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, status, path);
      if (!stream) {
        const bytes = Buffer.from(await response.arrayBuffer());
        return {state: JSON.parse(bytes.toString('utf8')), bytes: bytes.length, hash: digest(bytes)};
      }
      let size = 0;
      const hash = createHash('sha256');
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        hash.update(chunk);
      }
      assert.equal(Number(response.headers.get('content-length')), size);
      return {bytes: size, hash: hash.digest('hex')};
    } finally {
      active--;
    }
  }
  return {
    request, peak: () => peak, resetPeak: () => { peak = active; },
    snapshot: token => request('/api/state', {token, status: 200}),
    async change(path, token, accountIds, status) {
      const {state} = await request('/api/' + path, {token, body: {accountIds}, status});
      if (status === 200) assert.deepEqual(state, {ok: true});
      else assert.match(state.error, /[\p{Script=Han}]/u);
    },
  };
}

async function setup(t, {accounts, devices, orders, spiTasks}) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-load-'));
  let source, app, clock = initial;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      try {
        await source?.close();
      } finally {
        await rm(directory, {recursive: true, force: true});
        await assert.rejects(stat(directory), {code: 'ENOENT'});
      }
    }
  });
  const now = () => clock;
  source = await startSources(accounts, now);
  const started = performance.now();
  app = await startCenter({
    directory, devices, ocean: source.ocean, orders: orders ? source.orders : null, spiTasks, now,
    intervalMs: 3_600_000, collectionAccountIds: accounts.map(account => account.accountId),
  });
  return {
    app, directory, source, api: centerApi(app.url), listenMs: performance.now() - started, started, now,
    advance: ms => { clock += ms; },
  };
}

async function collect(fixture, complete, maxRounds) {
  let rounds = 0;
  while (!complete() && rounds < maxRounds) {
    await fixture.app.center.tick();
    rounds++;
  }
  assert.deepEqual(fixture.source.errors, []);
  assert.ok(complete(), '采集轮次结束后，上游读取仍未覆盖预期范围');
  return rounds;
}

function reads(calls, kind) {
  return calls.filter(call => call.kind === kind).flatMap(call => kind === 'costs' ? call.args[0] : [call.args[0]]);
}

const pendingCount = app => app.db.prepare('SELECT count(*) AS n FROM td_center_account WHERE pending != 0').get().n;

function checkScope(state, accountIds, watched) {
  assert.equal(state.company, 'orgbravo');
  assert.equal(state.version, '2.0');
  assert.equal(state.health.directoryReady, true);
  assert.deepEqual(sorted(state.accounts.map(account => account.accountId)), sorted(accountIds));
  assert.deepEqual(sorted(state.watch), sorted(watched));
  const allowed = new Set(accountIds);
  assert.equal(new Set(state.rooms.map(room => room.roomId)).size, state.rooms.length);
  assert.ok(state.rooms.every(room => room.accountIds.length && room.accountIds.every(accountId => allowed.has(accountId))));
}

async function waitForInbox(app, total) {
  const select = app.db.prepare(`
    SELECT count(*) AS total, count(completed_at) AS completed, coalesce(sum(attempts), 0) AS retries
    FROM orgbravo_spi_inbox
  `);
  const end = performance.now() + 8000;
  let row = select.get();
  while (row.completed < total && performance.now() < end) {
    await delay(10);
    row = select.get();
  }
  assert.deepEqual({...row}, {total, completed: total, retries: 0});
}

function signMessage(task, accountId, number, now) {
  const body = JSON.stringify({
    subscribe_task_id: task.id, service_label: task.service, message_id: 'synthetic-load-' + number,
    app_id: appId, timestamp: String(now), publish_time: String(now), nonce: String(100_000 + number),
    data: {account_type: 'ADVERTISER', account_id: accountId, content: {project_ids: [id('983', number)]}},
  });
  return {body, headers: {'X-Open-Signature': createHmac('sha256', task.secret).update(body).digest('hex')}};
}

test('304 户和 24 台设备并发读取，合并关注、刷新及签名消息，按设备隔离同房数据', {timeout: 30_000}, async t => {
  const accounts = dataset(304, 48, false);
  const ids = accounts.map(account => account.accountId);
  const sharedIdle = ids.slice(48, 54);
  const sharedLive = ids[46];
  const overlap = Array.from({length: 24}, (_, index) => {
    const watched = [sharedLive, sharedIdle[index % 6], sharedIdle[(index + 1) % 6]];
    const accountIds = unique([ids[index], ids[index + 24], ...watched]);
    return {...grant('viewer-' + index, accountIds), watched};
  });
  const observer = grant('observer', ids);
  const limited = grant('same-room-limited', [ids[0]]);
  const spiTargets = ids.slice(0, 12);
  const task = {id: '996000000000000001', service: 'settings.stdproject.realtime',
    secret: randomBytes(32).toString('hex'), accountIds: spiTargets};
  const devices = [...overlap, observer, limited].map(row => row.device);
  const fixture = await setup(t, {accounts, devices, orders: true, spiTasks: [task]});
  const {app, api, source, now, advance} = fixture;
  const sendMessage = async message => {
    const {state} = await api.request(spiPath, {...message, status: 200});
    assert.equal(state.BaseResp.StatusCode, 200);
  };

  const coldRounds = await collect(fixture, () =>
    reads(source.calls, 'rooms').length === ids.length && reads(source.calls, 'detail').length === 48, ids.length);
  const cold = await api.snapshot(observer.token);
  const coldMs = performance.now() - fixture.started;
  checkScope(cold.state, ids, []);
  assert.equal(cold.state.rooms.length, 47);
  assert.equal(cold.state.accounts.filter(account => account.detail).length, 48);
  assert.ok(cold.state.accounts.every(account => account.costFen === 0 && account.awemes.length === 1));
  assert.deepEqual(sorted(reads(source.calls, 'costs')), sorted(ids));
  assert.deepEqual(sorted(reads(source.calls, 'awemes')), sorted(ids));
  assert.deepEqual(sorted(reads(source.calls, 'rooms')), sorted(ids));
  assert.deepEqual(sorted(reads(source.calls, 'detail')), sorted(ids.slice(0, 48)));
  assert.equal(source.calls.filter(call => call.kind === 'directory').length, 1);
  const costBatches = source.calls.filter(call => call.kind === 'costs');
  assert.ok(costBatches.every(call => call.args[0].length <= 100));
  const orderNames = reads(source.calls, 'orders').flat().map(query => query.name);
  assert.deepEqual(sorted(orderNames), sorted(unique(accounts.filter(account => account.room).map(account => account.room.name))));
  t.diagnostic(JSON.stringify({账户: ids.length, 在播户: 48, 空闲户: 256, 去重直播间: 47,
    监听毫秒: milliseconds(fixture.listenMs), 冷启动全量毫秒: milliseconds(coldMs), 冷启动轮次: coldRounds,
    冷启动上游请求: source.calls.length, 消耗批次: costBatches.length, 上游峰值并发: source.peak(),
    首次全量快照字节: cold.bytes}));

  let marker = source.calls.length;
  await Promise.all(overlap.map(({token, watched}) => api.change('watch', token, watched, 200)));
  await collect(fixture, () => pendingCount(app) === 0, 30);
  assert.deepEqual(sorted(reads(source.calls.slice(marker), 'detail')), sorted([sharedLive, ...sharedIdle]));
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM td_center_watch').get().n, 24 * 3);
  marker = source.calls.length;
  api.resetPeak();
  const latency = [];
  const sizes = [];
  for (let wave = 0; wave < 3; wave++) {
    await Promise.all(overlap.map(async ({token, device, watched}) => {
      const started = performance.now();
      const response = await api.snapshot(token);
      latency.push(performance.now() - started);
      sizes.push(response.bytes);
      checkScope(response.state, device.accountIds, watched);
    }));
  }
  await Promise.all(overlap.map(({token, watched}) => api.change('watch', token, watched, 200)));
  await app.center.tick();
  assert.equal(source.calls.length, marker);
  latency.sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({设备: overlap.length, 订阅行: 72, 共享采集户: 7,
    快照请求: latency.length, 中心请求峰值在途: api.peak(), 快照字节范围: [Math.min(...sizes), Math.max(...sizes)],
    快照耗时P50毫秒: milliseconds(latency[Math.ceil(latency.length * 0.5) - 1]),
    快照耗时P95毫秒: milliseconds(latency[Math.ceil(latency.length * 0.95) - 1]), 重复读取上游请求: 0}));

  advance(1000);
  accounts[0].spendFen = 101;
  accounts[1].spendFen = 202;
  const refreshIds = [ids[0], ids[1], sharedLive, ...sharedIdle];
  const refreshStart = performance.now();
  await Promise.all([
    ...overlap.map(({token, watched}) => api.change('refresh', token, watched, 200)),
    api.change('refresh', observer.token, ids.slice(0, 2), 200),
  ]);
  await collect(fixture, () => pendingCount(app) === 0, 30);
  const refreshCalls = source.calls.slice(marker);
  for (const kind of ['costs', 'rooms', 'detail']) {
    assert.deepEqual(sorted(reads(refreshCalls, kind)), sorted(refreshIds), kind);
  }
  assert.equal(refreshCalls.length, 1 + 2 * refreshIds.length);
  await app.center.tick();
  assert.equal(source.calls.length, marker + refreshCalls.length);
  t.diagnostic(JSON.stringify({刷新请求: 25, 去重广告户: refreshIds.length,
    刷新上游请求: refreshCalls.length, 刷新执行毫秒: milliseconds(performance.now() - refreshStart)}));

  const roomId = accounts[0].room.roomId;
  const full = (await api.snapshot(observer.token)).state.rooms.find(room => room.roomId === roomId);
  const restricted = await api.snapshot(limited.token);
  checkScope(restricted.state, [ids[0]], []);
  const [part] = restricted.state.rooms;
  assert.equal(restricted.state.rooms.length, 1);
  assert.equal(part.roomId, full.roomId);
  assert.equal(part.orderCount, null);
  assert.equal(part.ordersAt, null);
  assert.equal(part.partial, true);
  assert.equal(full.orderCount, 10);
  assert.deepEqual(sorted(full.accountIds), ids.slice(0, 2));
  assert.deepEqual(part.accountIds, [ids[0]]);
  assert.equal(full.sessionSpendFen, 303);
  assert.equal(part.sessionSpendFen, 101);
  await Promise.all([
    api.change('watch', limited.token, ids.slice(0, 2), 403),
    api.change('refresh', limited.token, ids.slice(0, 2), 403),
    api.request('/api/control', {token: limited.token, status: 403, body: {
      action: 'preview', roomId, accountId: ids[1], edition: 'standard', id: id('983', 100_000), enabled: false,
    }}),
  ]);
  assert.equal(pendingCount(app), 0);

  marker = source.calls.length;
  const messages = Array.from({length: 384}, (_, number) =>
    signMessage(task, spiTargets[number % spiTargets.length], number, now()));
  const burst = [...messages, ...messages.slice(0, 96)];
  api.resetPeak();
  const spiStart = performance.now();
  for (let offset = 0; offset < burst.length; offset += 24) {
    const viewer = overlap[offset / 24];
    await Promise.all([
      ...burst.slice(offset, offset + 24).map(sendMessage),
      api.snapshot(viewer.token).then(({state}) => checkScope(state, viewer.device.accountIds, viewer.watched)),
    ]);
  }
  const acceptedMs = performance.now() - spiStart;
  const peak = api.peak();
  advance(100);
  await waitForInbox(app, messages.length);
  assert.equal(source.calls.length, marker);
  assert.equal(pendingCount(app), spiTargets.length);
  await collect(fixture, () => pendingCount(app) === 0, 30);
  const callbacks = source.calls.slice(marker);
  assert.deepEqual(sorted(reads(callbacks, 'detail')), sorted(spiTargets));
  assert.equal(callbacks.length, spiTargets.length);
  await Promise.all(messages.slice(0, 24).map(sendMessage));
  await waitForInbox(app, messages.length);
  await app.center.tick();
  assert.equal(source.calls.length, marker + callbacks.length);
  const inbox = await api.snapshot(observer.token);
  assert.equal(inbox.state.health.spi.pending, 0);
  t.diagnostic(JSON.stringify({消息请求: burst.length + 24, 并发快照: burst.length / 24, 唯一消息: messages.length,
    重复消息: burst.length + 24 - messages.length, 中心请求峰值在途: peak,
    首批确认毫秒: milliseconds(acceptedMs), 消息入列和采集毫秒: milliseconds(performance.now() - spiStart),
    消息上游请求: callbacks.length}));

  await api.change('watch', limited.token, [ids[0]], 200);
  const removed = overlap[0];
  app.replaceDevices([
    ...devices.filter(device => device.id !== limited.device.id && device.id !== removed.device.id),
    {...limited.device, accountIds: [ids[1]]},
  ]);
  const [revoked, reduced, preserved] = await Promise.all([
    api.request('/api/state', {token: removed.token, status: 401}),
    api.snapshot(limited.token),
    api.snapshot(observer.token),
  ]);
  assert.match(revoked.state.error, /[\p{Script=Han}]/u);
  checkScope(reduced.state, [ids[1]], []);
  assert.deepEqual(reduced.state.rooms[0].accountIds, [ids[1]]);
  assert.equal(reduced.state.rooms[0].sessionSpendFen, 202);
  assert.equal(reduced.state.rooms[0].orderCount, null);
  assert.equal(preserved.state.rooms.find(room => room.roomId === roomId).sessionSpendFen, 303);
  await api.change('refresh', limited.token, [ids[0]], 403);
});

test('大账户默认快照保留账户，概要与指定单户按授权返回，重复并发读取不触发采集', {
  timeout: 30_000,
}, async t => {
  const accounts = dataset(6, 0, true);
  const ids = accounts.map(account => account.accountId);
  const partialId = ids[2];
  const lastId = ids.at(-1);
  const watched = ids.slice(0, -1);
  accounts[2].partial = true;
  const viewer = grant('heavy-three', ids.slice(0, 3));
  const observer = grant('heavy-all', ids);
  const lastWatcher = grant('heavy-last', [lastId]);
  const fixture = await setup(t, {
    accounts, devices: [viewer.device, observer.device, lastWatcher.device], orders: false, spiTasks: [],
  });
  const {app, api, source} = fixture;
  const projection = (token, value, status) => api.request('/api/state', {
    token, headers: {'X-Orgbravo-Detail': value}, status,
  });
  await app.center.tick();
  const uncollected = await projection(observer.token, 'summary', 200);
  checkScope(uncollected.state, ids, []);
  assert.ok(uncollected.state.accounts.every(row =>
    row.detail === null && row.detailAt === null && row.stale && row.detailOmitted !== true));
  const started = performance.now();
  await Promise.all([
    api.change('watch', observer.token, watched, 200),
    api.change('watch', lastWatcher.token, [lastId], 200),
  ]);
  await collect(fixture, () => pendingCount(app) === 0, 20);
  assert.deepEqual(sorted(reads(source.calls, 'detail')), sorted(ids));
  const dbSize = (await stat(join(fixture.directory, 'orgbravo-v2.sqlite'))).size;
  const marker = source.calls.length;
  const three = await api.snapshot(viewer.token);
  const all = await api.snapshot(observer.token);
  checkScope(three.state, viewer.device.accountIds, []);
  checkScope(all.state, ids, watched);
  assert.ok(three.state.accounts.every(row => row.detail));
  const included = all.state.accounts.filter(row => row.detail);
  assert.ok(included.length >= 3 && included.length < ids.length);
  assert.equal(all.state.accounts.find(row => row.accountId === lastId).detail, null);
  assert.ok(all.state.accounts.filter(row => !row.detail).every(row => row.stale && row.detailAt === null));
  for (const row of [...three.state.accounts, ...included]) {
    const index = ids.indexOf(row.accountId);
    const {standard, marketing, tasks, materials, partial} = row.detail;
    assert.deepEqual([standard.length, marketing.length, tasks.length, materials.length], [600, 600, 200, 13_000]);
    assert.equal(standard[0].id, id('983', index * 100_000));
    assert.equal(marketing[0].id, id('984', index * 100_000));
    assert.equal(tasks[0].projectId, standard[0].id);
    assert.equal(materials.at(-1).id, id('987', index * 100_000 + 12_999));
    assert.equal(partial, row.accountId === partialId);
  }
  assert.ok(three.bytes > 6 * mib);
  assert.ok(three.bytes <= 16 * mib && all.bytes <= 16 * mib);

  const [summary, selected, denied, invalid] = await Promise.all([
    projection(observer.token, 'summary', 200),
    projection(observer.token, lastId, 200),
    projection(viewer.token, lastId, 403),
    projection(observer.token, '1e17', 400),
  ]);
  for (const error of [denied, invalid]) assert.match(error.state.error, /[\p{Script=Han}]/u);
  checkScope(summary.state, ids, watched);
  checkScope(selected.state, ids, watched);
  assert.deepEqual(summary.state.rooms, all.state.rooms);
  assert.deepEqual(selected.state.rooms, all.state.rooms);
  const scopedSummary = await projection(viewer.token, 'summary', 200);
  checkScope(scopedSummary.state, viewer.device.accountIds, []);
  const summarized = [
    ...summary.state.accounts, ...scopedSummary.state.accounts,
    ...selected.state.accounts.filter(row => row.accountId !== lastId),
  ];
  for (const row of summarized) {
    assert.equal(row.detail, null);
    assert.equal(row.detailAt, fixture.now());
    assert.equal(row.detailPartial, row.accountId === partialId);
    assert.equal(row.detailOmitted, true);
    assert.equal(row.stale, row.accountId === partialId);
  }
  const last = selected.state.accounts.find(row => row.accountId === lastId);
  assert.equal(last.detailAt, fixture.now());
  assert.equal(last.stale, false);
  assert.notEqual(last.detailOmitted, true);
  assert.equal(last.detail.partial, false);
  assert.equal(last.detail.standard[0].id, id('983', 500_000));
  assert.equal(last.detail.marketing[0].id, id('984', 500_000));
  assert.equal(last.detail.tasks.length, 200);
  assert.equal(last.detail.materials.length, 13_000);
  assert.equal(last.detail.materials.at(-1).id, id('987', 512_999));
  assert.ok(summary.bytes < selected.bytes && selected.bytes < all.bytes);
  assert.equal(source.calls.length, marker);
  t.diagnostic(JSON.stringify({六户默认快照字节: all.bytes, 六户概要快照字节: summary.bytes, 指定第六户快照字节: selected.bytes,
    按需读取上游请求: 0}));

  api.resetPeak();
  const waveAt = performance.now();
  const responses = await Promise.all(Array.from({length: 8}, () =>
    api.request('/api/state', {token: viewer.token, stream: true, status: 200})));
  assert.ok(responses.every(response => response.bytes === three.bytes && response.hash === three.hash));
  await app.center.tick();
  assert.equal(source.calls.length, marker);
  t.diagnostic(JSON.stringify({每户广告: 1200, 每户溢价任务: 200, 每户素材: 13_000,
    三户快照字节: three.bytes, 六户快照字节: all.bytes, 六户快照明细户数: included.length, SQLite字节: dbSize,
    上游峰值并发: source.peak(), 中心请求峰值在途: api.peak(), 重复快照总字节: 8 * three.bytes,
    重复快照毫秒: milliseconds(performance.now() - waveAt), 总耗时毫秒: milliseconds(performance.now() - started),
    重复读取上游请求: 0}));
});

test('整台设备撤权后，独立采集白名单内的空闲户停止按该设备的关注频率刷新', {
  timeout: 15_000,
}, async t => {
  const accounts = dataset(2, 0, false);
  const ids = accounts.map(account => account.accountId);
  const removed = grant('revoked-watcher', [ids[0]]);
  const observer = grant('retained-observer', ids);
  const fixture = await setup(t, {accounts, devices: [removed.device, observer.device], orders: false, spiTasks: []});
  const {app, api, source, advance} = fixture;
  await app.center.tick();
  await api.change('watch', removed.token, [ids[0]], 200);
  await collect(fixture, () => pendingCount(app) === 0, 10);
  assert.deepEqual(reads(source.calls, 'detail'), [ids[0]]);

  app.replaceDevices([observer.device]);
  const revoked = await api.request('/api/state', {token: removed.token, status: 401});
  assert.match(revoked.state.error, /[\p{Script=Han}]/u);
  checkScope((await api.snapshot(observer.token)).state, ids, []);
  const marker = source.calls.length;
  advance(31_000);
  await app.center.tick();
  await app.center.tick();
  const after = source.calls.slice(marker);
  assert.deepEqual(sorted(reads(after, 'costs')), ids);
  t.diagnostic(JSON.stringify({撤权后保留账户: 2, 撤权后消耗请求: after.filter(call => call.kind === 'costs').length,
    撤权后空闲户明细请求: reads(after, 'detail').length}));
  assert.deepEqual(reads(after, 'detail'), [], '已撤权设备的关注仍驱动共享中心刷新空闲户明细');
});

test('冷启动分批发现同房账户时，单户设备的快照不返回整房订单', {timeout: 15_000}, async t => {
  const accounts = dataset(8, 1, false);
  const ids = accounts.map(account => account.accountId);
  accounts[7].aweme = accounts[0].aweme;
  accounts[7].room = accounts[0].room;
  const limited = grant('cold-room-limited', [ids[0]]);
  const observer = grant('cold-room-observer', ids);
  const fixture = await setup(t, {accounts, devices: [limited.device, observer.device], orders: true, spiTasks: []});
  const {app, api, source} = fixture;
  await app.center.tick();
  const earlyReads = reads(source.calls, 'rooms');
  assert.ok(earlyReads.includes(ids[0]));
  assert.ok(!earlyReads.includes(ids[7]));
  const {state: early} = await api.snapshot(limited.token);
  checkScope(early, [ids[0]], []);
  const earlyRoom = early.rooms.find(room => room.roomId === accounts[0].room.roomId);

  await collect(fixture, () => reads(source.calls, 'rooms').length === ids.length, ids.length);
  const {state: restricted} = await api.snapshot(limited.token);
  const {state: full} = await api.snapshot(observer.token);
  assert.equal(full.rooms.length, 1);
  assert.deepEqual(sorted(full.rooms[0].accountIds), [ids[0], ids[7]]);
  assert.equal(full.rooms[0].orderCount, 10);
  assert.equal(restricted.rooms[0].orderCount, null);
  assert.equal(restricted.rooms[0].ordersAt, null);
  t.diagnostic(JSON.stringify({总广告户: ids.length, 首轮读到房间的广告户: earlyReads.length,
    首轮单户订单量: earlyRoom?.orderCount ?? null, 补齐关联后单户订单量: restricted.rooms[0].orderCount}));
  assert.equal(earlyRoom?.orderCount ?? null, null, '同房关联户尚未采齐时暴露了整房订单量');
  assert.equal(earlyRoom?.ordersAt ?? null, null);
});

test('20 台工作台同获 304 户双号授权，三轮并发读取概要并切换各自关注户的明细', {timeout: 30_000}, async t => {
  const {centerAccountAction, centerState} = await import('../src/orgbravo/client-center.mjs');
  const {channel} = await import('node:diagnostics_channel');
  const accounts = dataset(304, 48, false);
  const ids = accounts.map(row => row.accountId);
  const additional = accounts.map(({index, accountId, name}) => ({accountId, name, room: null,
    aweme: {awemeId: 'second_' + index, name: '合成副号' + index}}));
  const viewers = Array.from({length: 20}, (_, i) => ({
    ...grant('workbench-' + i, ids), watched: [ids[i], ids[i + 20], ids[i + 40]],
  }));
  const limited = grant('workbench-limited', [ids[0]]);
  const devices = [...viewers, limited].map(row => row.device);
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-workbench-'));
  let app, source, extra;
  t.after(async () => {
    try { await app?.close(); }
    finally {
      try { await Promise.all([source?.close(), extra?.close()]); }
      finally {
        await rm(directory, {recursive: true, force: true});
        await assert.rejects(stat(directory), {code: 'ENOENT'});
      }
    }
  });
  const now = () => initial;
  source = await startSources(accounts, now);
  extra = await startSources(additional, now);
  const ocean = {
    ...source.ocean,
    async awemes(accountId) {
      const first = await source.ocean.awemes(accountId);
      return first.concat(await extra.ocean.awemes(accountId));
    },
    async rooms(accountId, [first, ...others], date) {
      const main = await source.ocean.rooms(accountId, [first], date);
      return main.concat(await extra.ocean.rooms(accountId, others, date));
    },
  };
  app = await startCenter({directory, devices, ocean, orders: source.orders, now,
    intervalMs: 3_600_000, collectionAccountIds: ids});
  const connection = viewer => ({url: app.url, token: viewer.token});
  const fixture = {app, source};
  await collect(fixture, () => reads(source.calls, 'rooms').length === ids.length &&
    reads(source.calls, 'detail').length === 48, ids.length);
  for (const upstream of [source, extra]) {
    assert.deepEqual(upstream.errors, []);
    for (const kind of ['awemes', 'rooms']) assert.deepEqual(sorted(reads(upstream.calls, kind)), ids);
  }
  await Promise.all(viewers.map(viewer =>
    centerAccountAction(connection(viewer), '/api/watch', viewer.watched, t.signal)));
  await collect(fixture, () => pendingCount(app) === 0, 60);
  const watched = viewers.flatMap(viewer => viewer.watched);
  assert.deepEqual(sorted(watched), ids.slice(0, 60));
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM td_center_watch').get().n, 60);
  const calls = () => source.calls.length + extra.calls.length;
  const marker = calls();
  const byId = new Map(accounts.map(row => [row.accountId, row]));
  const byRoom = Map.groupBy(accounts.filter(row => row.room), row => row.room.roomId);
  assert.equal(byRoom.size, 47);
  function verify(state, viewer, selected) {
    checkScope(state, ids, viewer.watched);
    assert.deepEqual(state.controlAccountIds, []);
    assert.equal(state.health.collectorError, undefined);
    assert.equal(state.health.timelineError, undefined);
    assert.equal(state.health.detailTruncated, false);
    assert.deepEqual(state.health.directory, {accounts: 304, costs: 304, awemes: 304, rooms: 304,
      details: 60, pending: 0, retrying: 0});
    assert.equal(state.rooms.length, byRoom.size);
    for (const room of state.rooms) {
      const links = byRoom.get(room.roomId);
      assert.deepEqual(sorted(room.accountIds), links.map(row => row.accountId));
      assert.equal(room.status, 'LIVING');
      assert.equal(room.awemeId, links[0].aweme.awemeId);
      assert.equal(room.orderCount, 10 + links[0].index);
    }
    for (const row of state.accounts) {
      const account = byId.get(row.accountId);
      const {index, aweme} = account;
      assert.equal(row.name, account.name);
      assert.deepEqual(row.awemes, [aweme, additional[index].aweme]);
      assert.equal(row.detailAt, index < 60 ? initial : null);
      assert.equal(row.detailOmitted, index < 60 && row.accountId !== selected);
      if (row.accountId !== selected) {
        assert.equal(row.detail, null);
        continue;
      }
      assert.equal(row.stale, false);
      assert.equal(row.detail.partial, false);
      const expected = detail(account);
      for (const key of ['standard', 'marketing', 'tasks', 'materials']) {
        assert.deepEqual(row.detail[key].map(item => item.id), expected[key].map(item => item.id));
      }
    }
  }
  const summaries = [], details = [];
  let peak = 0, active = 0, retries = 0;
  const scopes = [], statuses = [];
  const requests = channel('http.server.request.start');
  const port = Number(new URL(app.url).port);
  const record = ({request, response}) => {
    if (request.socket.localPort !== port || request.url !== '/api/state') return;
    scopes.push(request.headers['x-orgbravo-detail']);
    response.once('finish', () => statuses.push(response.statusCode));
  };
  async function wave(expected, samples) {
    const offset = scopes.length;
    const responses = await Promise.all(viewers.map(async (viewer, i) => {
      const budget = {remaining: 16 * mib};
      peak = Math.max(peak, ++active);
      const started = performance.now();
      try {
        const state = await centerState(connection(viewer), t.signal, expected[i], budget);
        samples.push({ms: performance.now() - started, bytes: 16 * mib - budget.remaining});
        return state;
      } finally { active--; }
    }));
    assert.deepEqual(sorted(scopes.slice(offset)), sorted(expected));
    for (const [i, state] of responses.entries()) {
      retries += state.health.directory.retrying;
      verify(state, viewers[i], expected[i]);
    }
    assert.equal(calls(), marker);
  }
  requests.subscribe(record);
  try {
    for (let round = 0; round < 3; round++) {
      await wave(viewers.map(() => 'summary'), summaries);
      await wave(viewers.map(viewer => viewer.watched[round]), details);
    }
  } finally { requests.unsubscribe(record); }
  assert.equal(peak, 20);
  assert.equal(summaries.length, 60);
  assert.equal(details.length, 60);
  assert.equal(scopes.length, 120);
  assert.equal(statuses.length, 120);
  const serviceErrors = statuses.filter(status => status !== 200).length;
  assert.equal(serviceErrors, 0);
  assert.ok(Math.max(...summaries.map(row => row.bytes)) < Math.min(...details.map(row => row.bytes)));
  const restricted = await centerState(connection(limited), t.signal, ids[0]);
  checkScope(restricted, [ids[0]], []);
  assert.deepEqual(restricted.controlAccountIds, []);
  assert.equal(restricted.rooms.length, 1);
  assert.deepEqual(restricted.rooms[0].accountIds, [ids[0]]);
  assert.equal(restricted.rooms[0].partial, true);
  assert.equal(restricted.rooms[0].orderCount, null);
  assert.equal(restricted.rooms[0].ordersAt, null);
  assert.equal(restricted.rooms[0].costBasis, null);
  assert.equal(restricted.accounts[0].detail.standard[0].id, id('983', 0));
  await assert.rejects(centerState(connection(limited), t.signal, ids[1]), {status: 403});
  await assert.rejects(centerAccountAction(connection(limited), '/api/watch', [ids[1]], t.signal), {status: 403});
  await app.center.tick();
  assert.equal(calls(), marker);
  assert.deepEqual([...source.errors, ...extra.errors], []);
  const integrity = app.db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check);
  assert.deepEqual(integrity, ['ok']);
  assert.deepEqual(app.db.prepare('PRAGMA foreign_key_check').all(), []);
  function stats(samples) {
    const times = samples.map(item => item.ms).sort((a, b) => a - b);
    const percentile = p => milliseconds(times[Math.ceil(times.length * p) - 1]);
    return {样本: samples.length, 响应字节: samples.reduce((sum, item) => sum + item.bytes, 0),
      P50毫秒: percentile(0.5), P95毫秒: percentile(0.95), 峰值毫秒: percentile(1)};
  }
  t.diagnostic(JSON.stringify({同授权设备: viewers.length, 每台可见户: ids.length, 每户抖音号: 2, 在播场次: byRoom.size,
    峰值并发: peak, 概要: stats(summaries), 明细: stats(details), 合计: stats([...summaries, ...details]),
    中心错误: serviceErrors, 客户端重试: scopes.length - summaries.length - details.length, 采集重试户次: retries,
    上游错误: source.errors.length + extra.errors.length, 新增上游请求: calls() - marker, SQLite完整性: integrity[0]}));
});
