import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer, get} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createCenterClock} from '../src/orgbravo/center-time.mjs';
import {centerArchive, centerState} from '../src/orgbravo/client-center.mjs';
import {centerConnection} from '../src/orgbravo/client-config.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const start = Date.parse('2026-12-12T12:00:00+08:00');
const credential = () => randomBytes(32).toString('base64url');
const malformed = {status: 502, message: /时间|时差/u};
const conflict = {status: 409, message: /时间/u};

function timeline() {
  const time = {wall: start, tick: 0};
  const open = () => createCenterClock({localNow: () => time.wall, monotonicNow: () => time.tick});
  function advance(ms) {
    time.wall += ms;
    time.tick += ms;
  }
  return {time, advance, open, clock: open()};
}

test('独立 HTTP 中心只在鉴权成功时校准，SQLite 读数和设备截止时间保持原值', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-clock-'));
  const {time, advance, open, clock} = timeline();
  const now = () => time.wall + 1986;
  const token = credential();
  const {accountId} = demoAccounts[0];
  const device = {id: 'clock', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: [accountId], expiresAt: now() + 34_000};
  let sources, center;
  t.after(async () => {
    try { await center?.close(); }
    finally {
      try { await sources?.close(); }
      finally { await rm(directory, {recursive: true, force: true}); }
    }
  });
  sources = await startDemoSources({now, openedAt: now() - 60_000, standalone: true});
  center = await startCenter({directory, now, devices: [device], ocean: sources.ocean, orders: sources.orders,
    collectionAccountIds: [accountId],
    intervalMs: 3_600_000});
  await center.center.tick();
  const connection = {...centerConnection(center.url, token), clock};
  const other = {...centerConnection(center.url, credential()), clock: open()};
  const read = client => centerState(client, AbortSignal.timeout(5_000), 'summary');
  const asOf = center.center.snapshot(device.id, [accountId], 'summary').asOf;
  advance(30_000);
  await assert.rejects(read(other), {status: 401});
  assert.equal(other.clock.leadMs(), 0);
  assert.equal((await read(connection)).asOf, asOf);
  assert.ok(asOf < now());
  assert.ok(clock.now() >= now() && clock.leadMs() < 2050);
  assert.equal(other.clock.now(), time.wall);
  const archive = await centerArchive(connection, beijingDay(now()), AbortSignal.timeout(5_000), clock.now);
  assert.equal(archive.asOf, now());
  assert.equal(center.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  advance(4_000);
  assert.ok(clock.now() >= device.expiresAt);
  await assert.rejects(read(connection), {status: 401});
});

async function archiveClock(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-clock-archive-'));
  let client, center, sources;
  t.after(async () => {
    try { await Promise.all([client?.close(), center?.close()]); }
    finally {
      try { await sources?.close(); }
      finally { await rm(directory, {recursive: true, force: true}); }
    }
  });
  const origin = performance.now();
  const localNow = () => start + Math.floor(performance.now() - origin);
  let initial = true;
  const now = () => localNow() + 1986 - (initial ? 61_000 : 0);
  const entered = Promise.withResolvers();
  sources = await startDemoSources({now, openedAt: start - 61_000, standalone: true});
  const ocean = createOcean({async get(path, params, signal) {
    const url = new URL(sources.url);
    url.pathname = '/' + path;
    url.searchParams.set('params', JSON.stringify(params));
    const response = await fetch(url, {signal, redirect: 'error'});
    assert.equal(response.status, 200);
    const data = await response.json();
    if (!initial && path === oceanPaths.grants) {
      entered.resolve(true);
      await delay(1_250, undefined, {signal});
    }
    return data;
  }});
  const token = credential(), accountIds = demoAccounts.map(row => row.accountId);
  const device = {id: 'archive-clock', tokenHash: createHash('sha256').update(token).digest('hex'), accountIds};
  const {host} = demoAccounts[2];
  center = await startCenter({directory: join(directory, 'center'), now, intervalMs: 3_600_000,
    collectionAccountIds: accountIds,
    devices: [{...device, accountIds: accountIds.slice(0, 2)}], ocean, orders: sources.orders,
    orderNames: {[host.awemeId]: host.name}});
  await center.center.tick();
  initial = false;
  client = await startClient({directory: join(directory, 'client'), port: 0, now: localNow, centerUrl: center.url, token});
  const summary = () => fetch(client.url + '/api/state', {headers: {'X-Orgbravo-Detail': 'summary'},
    signal: AbortSignal.timeout(5_000), redirect: 'error'});
  const archive = () => fetch(client.url + '/api/archive', {method: 'POST', signal: AbortSignal.timeout(5_000),
    headers: {Origin: client.url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0'},
    body: JSON.stringify({day: beijingDay(start)}), redirect: 'error'});
  async function duringInspection() {
    center.replaceDevices([device]);
    const checking = center.center.tick();
    assert.equal(await Promise.race([entered.promise, checking]), true);
    const sent = performance.now();
    const response = await archive();
    const elapsed = performance.now() - sent;
    await checking;
    assert.ok(elapsed > 1_000);
    return response;
  }
  return {summary, archive, duringInspection};
}

async function freshArchive(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.day, beijingDay(start));
  assert.equal(data.truncated, false);
  const {host, accountId, sampleFen} = demoAccounts[2];
  assert.equal(data.rows.length, 1);
  const [row] = data.rows;
  assert.equal(row.roomId, host.roomId);
  assert.deepEqual(row.accountIds, [accountId]);
  assert.equal(row.sessionSpendFen, sampleFen);
  assert.equal(row.orderCount, 21);
  assert.ok(data.asOf >= row.observedAt && row.observedAt > start);
}

test('首次复盘跨目录复核时校时区间过宽，拒绝结果，重新读取取得新授权场次', async t => {
  const desk = await archiveClock(t);
  const delayed = await desk.duringInspection();
  assert.equal(delayed.status, 409);
  assert.equal(delayed.headers.has('x-orgbravo-clock-lead-ms'), false);
  const failure = await delayed.json();
  assert.deepEqual(Object.keys(failure), ['error']);
  assert.match(failure.error, /响应延迟过大/u);
  await freshArchive(await desk.archive());
});

test('本机先用摘要校时，复盘等待目录复核超过一秒后只返回新授权场次', async t => {
  const desk = await archiveClock(t);
  const response = await desk.summary();
  assert.equal(response.status, 200);
  const lead = Number(response.headers.get('x-orgbravo-clock-lead-ms'));
  assert.ok(lead >= 1986 && lead < 2986);
  const state = await response.json();
  assert.deepEqual(state.accounts.map(row => row.accountId).sort(), demoAccounts.slice(0, 2).map(row => row.accountId));
  const delayed = await desk.duringInspection();
  await freshArchive(delayed);
  assert.equal(Number(delayed.headers.get('x-orgbravo-clock-lead-ms')), lead);
});

async function channel(t) {
  const {time, advance, open, clock} = timeline();
  const {mark, accept} = clock;
  const token = credential();
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  async function send() {
    const signal = AbortSignal.timeout(5_000);
    const request = once(server, 'request', {signal});
    const sent = mark();
    const outgoing = get({host: '127.0.0.1', port: server.address().port, agent: false, signal,
      headers: {Authorization: 'Bearer ' + token}});
    const response = once(outgoing, 'response');
    const [req, res] = await request;
    assert.ok(req.headers.authorization === 'Bearer ' + token);
    return async value => {
      if (value !== undefined) res.setHeader('X-Orgbravo-Time', value);
      res.writeHead(200, {'Content-Type': 'application/json'}).end('{}');
      const [incoming] = await response;
      const received = mark();
      assert.equal(incoming.statusCode, 200);
      assert.equal(await text(incoming), '{}');
      const values = incoming.headersDistinct['x-orgbravo-time'];
      return {sent, received, values, apply: () => accept(sent, received, values)};
    };
  }
  async function sample(skew, outbound, inbound) {
    const respond = await send();
    advance(outbound);
    const stamp = String(time.wall + skew);
    advance(inbound);
    const frame = await respond(stamp);
    frame.apply();
  }
  return {time, advance, clock, open, send, sample};
}

test('正时差取短往返的偏移上界，反复采样和慢响应不叠加提前量', async t => {
  const {clock, sample, time, advance} = await channel(t);
  const {now, leadMs} = clock;
  await sample(1986, 280, 10);
  assert.ok(leadMs() >= 1986 + 280 && leadMs() < 2300);
  advance(500);
  await sample(1986, 5, 35);
  const best = leadMs();
  assert.ok(best >= 1991 && best < 2020);
  for (let index = 0; index < 3; index++) await sample(1986, 80, 20);
  await sample(1986, 89_000, 800);
  const issuedAt = time.wall + 5 + 1986;
  await sample(1986, 5, 4_000);
  assert.equal(leadMs(), best);
  assert.equal(now(), time.wall + best);
  assert.ok(now() >= issuedAt + 4_000);
});

test('本机快两秒或中心时间落在收发区间内时不减时，正负边界外拒绝校准', async t => {
  const {clock, sample, time} = await channel(t);
  await sample(-1986, 5, 30);
  assert.equal(clock.now(), time.wall);
  assert.equal(clock.leadMs(), 0);
  await assert.rejects(sample(-5001, 0, 0), malformed);
  await assert.rejects(sample(5001, 0, 0), malformed);
  assert.equal(clock.leadMs(), 0);
  const same = await channel(t);
  await same.sample(0, 1, 18);
  await same.sample(0, 40_000, 100);
  assert.equal(same.clock.leadMs(), 0);
  assert.equal(same.clock.now(), same.time.wall);
  const limit = await channel(t);
  await limit.sample(5000, 0, 0);
  assert.equal(limit.clock.leadMs(), 5000);
  const ahead = await channel(t);
  await ahead.sample(-5000, 0, 0);
  assert.equal(ahead.clock.leadMs(), 0);
});

test('旧中心可省略时间头，出现后禁止降级，重复、拼接、非十进制和超范围时间均拒绝', async t => {
  const {clock, time, send, sample} = await channel(t);
  const frame = async value => (await send())(value);
  (await frame(undefined)).apply();
  assert.equal(clock.now(), time.wall);
  await sample(1986, 0, 0);
  const original = clock.now();
  const stamp = String(time.wall + 1986);
  for (const value of [undefined, [stamp, stamp], stamp + ', ' + stamp, '', '0', '0' + stamp, '-' + stamp,
    '+' + stamp, stamp + '.0', '1e12', '8640000000000001', '9007199254740993']) {
    assert.throws((await frame(value)).apply, malformed);
    assert.equal(clock.now(), original);
  }
  await assert.rejects(sample(3000, 0, 0), conflict);
  await assert.rejects(sample(-1500, 0, 0), conflict);
  await sample(1986, 0, 0);
  assert.equal(clock.now(), original);
});

test('采样点仅供原连接使用一次，拒绝伪造、颠倒和重复提交，不共享校准结果', async t => {
  const {clock, open, send, time} = await channel(t);
  const other = open();
  const {sent, received, values, apply} = await (await send())(String(time.wall + 1986));
  assert.throws(() => other.accept(sent, received, values), malformed);
  assert.throws(() => clock.accept({...sent}, received, values), malformed);
  apply();
  assert.throws(apply, malformed);
  assert.equal(other.leadMs(), 0);
  const next = await (await send())(String(time.wall + 1986));
  assert.throws(() => clock.accept(next.received, next.sent, values), malformed);
  assert.throws(() => clock.accept(clock.mark(), clock.mark(), values[0]), malformed);
  assert.ok(clock.leadMs() >= 1986);
});

test('并发响应的收头顺序和正文验证顺序互相独立，旧样本不覆盖新校准', async t => {
  const {clock, time, send, advance, sample} = await channel(t);
  const delayed = await send();
  const first = await (await send())(String(time.wall + 1900));
  advance(100);
  await sample(1986, 5, 10);
  const best = clock.leadMs();
  advance(15_000);
  first.apply();
  assert.equal(clock.leadMs(), best);
  const late = await delayed(String(time.wall + 1986));
  advance(5_000);
  late.apply();
  assert.equal(clock.leadMs(), best);
  assert.ok(clock.now() >= time.wall + 1986);
});

test('收头后等待正文核验的时间不计入偏移，校准完成时已过期的许可保持过期', async t => {
  const {clock, time, send, advance} = await channel(t);
  const issuedAt = time.wall + 1986;
  const frame = await (await send())(String(issuedAt));
  advance(6_000);
  frame.apply();
  assert.ok(clock.leadMs() >= 1986 && clock.leadMs() < 2050);
  assert.ok(clock.now() >= issuedAt + 4_000);
});

test('本机小幅回拨后再次核验，单调计时与中心偏移不会重复补偿', async t => {
  const {clock, time, sample, advance} = await channel(t);
  await sample(1986, 0, 0);
  const original = clock.now(), lead = clock.leadMs();
  time.wall -= 100;
  advance(20);
  assert.equal(clock.now(), original + 20);
  await sample(2086, 0, 0);
  await sample(2086, 0, 0);
  assert.equal(clock.leadMs(), lead + 100);
  assert.equal(clock.now(), original + 20);
});

test('新样本排除早先的偏移上界后，采用仍满足当前区间的最小上界', async t => {
  const {clock, sample, advance} = await channel(t);
  await sample(1986, 0, 0);
  advance(500);
  await sample(2100, 10, 90);
  assert.ok(clock.leadMs() >= 2110 && clock.leadMs() < 2150);
});

test('无时间头的连接保持零校准，本机回拨期间仍按单调时长检查到期', async t => {
  const {clock, time, advance, send} = await channel(t);
  (await (await send())(undefined)).apply();
  const before = clock.now();
  time.wall -= 2000;
  advance(10);
  assert.equal(clock.now(), before + 10);
  advance(3990);
  assert.equal(clock.now(), before + 4000);
  assert.equal(clock.leadMs(), 0);
});

test('回拨不延长四秒许可，超出上限时读时仍安全，时钟恢复后可重新核验', async t => {
  const {clock, time, sample, advance, send} = await channel(t);
  await sample(1986, 0, 0);
  const until = time.wall + 1986 + 4_000;
  const before = clock.now();
  const pending = await send();
  time.wall -= 10_000;
  advance(500);
  assert.throws((await pending(String(time.wall + 11_986))).apply, conflict);
  assert.ok(clock.now() >= before + 500);
  assert.equal(clock.leadMs(), 5000);
  advance(3500);
  assert.ok(clock.now() >= until);
  time.wall += 10_000;
  await sample(1986, 0, 0);
  assert.ok(clock.now() >= until && clock.leadMs() < 2050);
});

test('休眠跨北京午夜后旧数据到期，恢复时不沿用已过期的偏移样本', async t => {
  const {clock, time, sample, send} = await channel(t);
  time.wall = Date.parse('2026-12-12T23:59:59+08:00');
  await sample(1986, 0, 0);
  assert.equal(beijingDay(clock.now()), '2026-12-13');
  const started = clock.now();
  const pending = await send();
  time.wall += 3_600_000;
  assert.throws((await pending(String(time.wall))).apply, conflict);
  assert.ok(clock.now() - started >= 3_600_000);
  time.wall += 5_000;
  await sample(0, 0, 0);
  assert.equal(clock.leadMs(), 0);
  assert.equal(clock.now(), time.wall);
});

test('首个样本的不确定区间过宽、请求超时、正文验证超时或单调时钟倒退均中止本次响应', async t => {
  const {clock, time, sample, advance, send} = await channel(t);
  await assert.rejects(sample(1986, 12_000, 20), conflict);
  await sample(1986, 1, 0);
  const best = clock.leadMs();
  await assert.rejects(sample(1986, 100_000, 0), conflict);
  const stale = await (await send())(String(time.wall + 1986));
  advance(100_000);
  assert.throws(stale.apply, conflict);
  const pending = await send();
  time.tick -= 1;
  assert.throws((await pending(String(time.wall + 1986))).apply, conflict);
  assert.equal(clock.leadMs(), best);
});
