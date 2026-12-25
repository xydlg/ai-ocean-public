import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createCollectorOverviewSource} from '../src/distribution/collector-overview.mjs';
import {createDataReads} from '../src/distribution/reads.mjs';
import {maxFrameBytes} from '../src/simple/collector-protocol.mjs';
import {serveCollector} from '../src/simple/collector-server.mjs';

const company = 'orgalpha', date = '2026-12-11';
const now = Date.parse(date + 'T10:30:00+08:00'), observedAt = now - 60_000;
const status = ['ready', 'failed', 'pending', 'denied', 'unverified'];
const accounts = status.map((_, i) => ({company, accountId: String(i + 1)}));
const input = {company, accounts, priorityAccountIds: [accounts[0].accountId]};
const result = {company, date, authorizationGeneration: 'collector-generation-123',
  accounts: accounts.map(({accountId}, i) => ({accountId, status: status[i], observedAt: i === 0 ? observedAt : null,
    ...(i < 3 && {authorizedSince: observedAt})})),
  sources: [{accountId: accounts[0].accountId, roomId: '5678901234567890123', anchorId: '7890123456789012345',
    startedAt: observedAt - 600_000, endedAt: null, handle: 'fixture', nickname: '合成场次', state: 'LIVING',
    observedAt, firstActivityAt: observedAt, lastActiveAt: observedAt}]};
const allUnverified = {...result, authorizationGeneration: 'awaiting-proof',
  accounts: accounts.map(({accountId}) => ({accountId, status: 'unverified', observedAt: null})), sources: []};

function setup(t, source, clock = () => now) {
  const alternate = [];
  const reads = createDataReads({clock, readCollectorOverview: source, sources: {
    listAccounts() { alternate.push('catalog'); return {accounts: [], errors: {}}; },
    checkAccess() { alternate.push('access'); return false; },
  }, readTodayRooms() { alternate.push('today'); }, readRooms() { alternate.push('rooms'); }});
  t.after(() => reads.close());
  return {reads, alternate};
}

test('独立网关逐次交付常驻采集器的五种授权及采集状态、同日场次和代际', async t => {
  let reply = result, calls = 0;
  const {reads, alternate} = setup(t, (body, signal) => {
    assert.deepEqual(body, input);
    assert.ok(signal instanceof AbortSignal);
    calls++;
    return reply;
  });
  assert.deepEqual(await reads.handle('overview', input), result);
  reply = {...reply, authorizationGeneration: 'revoked', accounts: [{accountId: '1', status: 'denied', observedAt: null},
    ...reply.accounts.slice(1)], sources: []};
  assert.deepEqual(await reads.handle('overview', input), reply);
  assert.deepEqual(alternate, []);
  for (const operation of ['access', 'rooms', 'report']) {
    if (operation === 'access') assert.deepEqual(await reads.handle(operation, accounts[0]), {allowed: false});
    else await assert.rejects(reads.handle(operation, accounts[0]), {status: 403});
  }
  assert.deepEqual(alternate, ['access', 'access', 'access']);
  await assert.rejects(reads.handle('overview', {...input, company: 'orgbravo'}), {status: 400});
  assert.equal(calls, 2);
});

test('独立网关拒收异企、异日、缺户、多户、过期授权、重复房间和不可确认户的回执', async t => {
  let reply;
  const {reads, alternate} = setup(t, () => reply);
  for (const mutate of [
    x => { x.company = 'orgbravo'; },
    x => { x.date = '2026-12-10'; },
    x => { x.accounts.pop(); },
    x => { x.accounts[1].accountId = '9'; },
    x => { x.accounts[1].accountId = '1'; },
    x => { delete x.accounts[0].authorizedSince; },
    x => { x.accounts[0].authorizedSince = observedAt + 1; },
    x => { x.sources[0].firstActivityAt--; },
    x => { x.sources[0].accountId = '4'; },
    x => { x.sources[0].accountId = '5'; },
    x => { x.sources.push({...x.sources[0]}); },
    x => { x.sources[0].observedAt = now + 1; },
  ]) {
    reply = structuredClone(result);
    mutate(reply);
    await assert.rejects(reads.handle('overview', input), {status: 409});
  }
  assert.deepEqual(alternate, []);
});

test('专用场次来源失败一次即返回对应错误；日期翻转时丢弃整批回执', async t => {
  let at = now, code, calls = 0;
  const {reads, alternate} = setup(t, () => {
    calls++;
    if (code) throw Object.assign(new Error('合成内部诊断'), {status: code});
    at += 86_400_000;
    return result;
  }, () => at);
  for (code of [413, 429, 502, 503, 504]) await assert.rejects(reads.handle('overview', input), {status: code});
  code = null;
  await assert.rejects(reads.handle('overview', input), {status: 409});
  assert.equal(calls, 6);
  assert.deepEqual(alternate, []);
});

test('整企暂时待核时按原范围补读一次，只交付第二份已核验回执', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let second;
  const calls = [];
  const {reads, alternate} = setup(t, body => {
    calls.push(body);
    return calls.length % 2 === 1 ? allUnverified : second;
  });
  for (second of [result, {...allUnverified, authorizationGeneration: 'still-unverified'}]) {
    const initial = calls.length, pending = reads.handle('overview', input);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(5000);
    assert.equal(calls.length, initial + 1);
    t.mock.timers.tick(100);
    assert.deepEqual(await pending, second);
    assert.deepEqual(calls.slice(initial), [input, input]);
  }
  assert.deepEqual(alternate, []);
});

test('等待采集器五秒授权结果到期，下一周期的证明恢复后才读出房间', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now});
  const requestedAt = [];
  const {reads} = setup(t, () => {
    requestedAt.push(Date.now());
    return Date.now() - now < 5000 ? allUnverified : result;
  }, Date.now);

  const work = reads.handle('overview', input);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(4999);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requestedAt, [now]);
  t.mock.timers.tick(101);
  assert.deepEqual(await work, result);
  assert.deepEqual(requestedAt, [now, now + 5100]);
});

test('明确失权、部分可用和空请求只查一次，协议冲突立即拒绝', async t => {
  let reply, calls = 0;
  const {reads} = setup(t, () => { calls++; return reply; });
  for (const oneStatus of ['denied', 'pending', 'failed', 'ready']) {
    const row = result.accounts.find(row => row.status === oneStatus);
    reply = {...allUnverified, accounts: allUnverified.accounts.map(item => item.accountId === row.accountId ? row : item)};
    assert.deepEqual(await reads.handle('overview', input), reply);
  }
  reply = {...allUnverified, accounts: []};
  assert.deepEqual(await reads.handle('overview', {company, accounts: []}), reply);
  reply = {...allUnverified, sources: result.sources};
  await assert.rejects(reads.handle('overview', input), {status: 409});
  assert.equal(calls, 6);
});

test('整企待核补读遇到取消、换日、房间越权或服务错误时拒绝交付', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const scenario of ['取消', '等待时换日', '回执时换日', '越权', '网络502']) {
    let at = now, calls = 0;
    const {reads} = setup(t, () => {
      if (++calls === 1) return allUnverified;
      if (scenario === '回执时换日') at += 86_400_000;
      if (scenario === '网络502') throw Object.assign(new Error('暂不可用'), {status: 502});
      if (scenario === '越权') return {...allUnverified, sources: result.sources};
      return result;
    }, () => at);
    const caller = new AbortController();
    const pending = assert.rejects(reads.handle('overview', input, caller.signal), {status: scenario === '取消' ? 499 : 409});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    if (scenario === '取消') caller.abort();
    if (scenario === '等待时换日') at += 86_400_000;
    t.mock.timers.tick(5100);
    await pending;
    assert.equal(calls, ['取消', '等待时换日'].includes(scenario) ? 1 : 2);
  }
});

test('采集器传输固定回环路径和专用凭据，拒绝重定向、畸形、超限及超时回复', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'distribution-overview-'));
  const keyFile = join(folder, 'overview.key'), key = '7a'.repeat(32);
  await writeFile(keyFile, key, {mode: 0o400});
  const seen = [];
  let respond = res => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(result)); };
  const server = createServer(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    seen.push({path: req.url, method: req.method, host: req.headers.host, key: req.headers.authorization === 'Bearer ' + key,
      client: req.headers['x-collector-client'], body: JSON.parse(payload)});
    respond(res);
  });
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await rm(folder, {recursive: true, force: true});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const source = createCollectorOverviewSource({keyFile, port});
  const {reads} = setup(t, source);
  assert.deepEqual(await reads.handle('overview', input), result);
  assert.deepEqual(seen[0], {path: '/v1/company-today-live-overview', method: 'POST', host: '127.0.0.1:' + port,
    key: true, client: '00000000-0000-4000-8000-000000004321', body: input});
  for (const [statusCode, headers, output, expected] of [
    [302, {Location: '/v1/bindings'}, '', 503],
    [403, {}, '', 503],
    [413, {}, '', 413],
    [429, {}, '', 429],
    [502, {}, '', 502],
    [200, {'Content-Type': 'text/html'}, '{}', 409],
    [200, {'Content-Type': 'application/json'}, '[1]', 409],
    [200, {'Content-Type': 'application/json', 'Content-Length': maxFrameBytes + 1}, '{}', 413],
    [200, {'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked'}, ' '.repeat(maxFrameBytes + 1), 413],
  ]) {
    respond = res => { res.writeHead(statusCode, headers); res.end(output); };
    await assert.rejects(reads.handle('overview', input), {status: expected});
  }
  respond = () => {};
  const short = createCollectorOverviewSource({keyFile, port, timeoutMs: 80});
  await assert.rejects(short(input, new AbortController().signal), {status: 504});
  assert.equal(seen.length, 11);
  assert.ok(seen.every(row => row.path === '/v1/company-today-live-overview'));
});

test('独立网关经总览专用凭据读取本地真实采集器的 SQLite 场次，撤权后同一接口立即去除房间', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'collector-gateway-roundtrip-'));
  const keyFile = join(folder, 'bridge.key'), overviewKeyFile = join(folder, 'overview.key');
  let collector, at = now, allowed = true, captures = 0;
  t.after(async () => { try { await collector?.close(); } finally { await rm(folder, {recursive: true, force: true}); } });
  await writeFile(keyFile, '90'.repeat(32), {mode: 0o400});
  await writeFile(overviewKeyFile, '91'.repeat(32), {mode: 0o400});
  const scope = accounts[0], captured = Promise.withResolvers();
  const room = {anchorId: '310', roomId: '410', handle: 'fixture', state: 'LIVING', startedAt: now - 30_000, endedAt: null};
  collector = await serveCollector({port: 0, directory: join(folder, 'state'), keyFile, overviewKeyFile, clock: () => at,
    sources: {listAccounts: () => ({accounts: allowed ? [scope] : [], errors: {}}), checkAccess: () => allowed,
      captureApi() { assert.fail('没有日报采集绑定'); }},
    todayLiveRoomsOptions: {background: true},
    readTodayLiveRooms() {
      captures++;
      captured.resolve();
      return {snapshot: {version: 1, ...scope, status: 'ok', observedAt: at, identities: [{handle: room.handle, anchorId: room.anchorId}],
        rooms: [room]}, names: [{anchorId: room.anchorId, nickname: '合成主播'}]};
    }});
  const source = createCollectorOverviewSource({keyFile: overviewKeyFile, port: Number(new URL(collector.url).port)});
  const {reads, alternate} = setup(t, source, () => at);
  const query = () => reads.handle('overview', {company, accounts: [scope]});
  await captured.promise;
  const before = await query();
  assert.equal(before.accounts[0].status, 'ready');
  assert.equal(before.sources[0].roomId, room.roomId);
  assert.equal(before.sources[0].observedAt, at);
  assert.equal(before.sources[0].nickname, '合成主播');
  assert.deepEqual(await query(), before);
  allowed = false;
  at += 6000;
  const revoked = await query();
  assert.deepEqual(revoked.accounts, [{accountId: scope.accountId, status: 'denied', observedAt: null}]);
  assert.deepEqual(revoked.sources, []);
  assert.notEqual(revoked.authorizationGeneration, before.authorizationGeneration);
  assert.deepEqual(alternate, []);
  assert.equal(captures, 1);
});
