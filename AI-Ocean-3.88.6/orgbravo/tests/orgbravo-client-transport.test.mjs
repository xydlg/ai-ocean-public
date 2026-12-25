import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer as httpServer, request} from 'node:http';
import {createServer} from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {getCACertificates, setDefaultCACertificates} from 'node:tls';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createCenterClock} from '../src/orgbravo/center-time.mjs';
import {callCenter, centerState} from '../src/orgbravo/client-center.mjs';
import {centerConnection} from '../src/orgbravo/client-config.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {tlsIdentity} from './orgbravo-test-tls.mjs';

const query = fileURLToPath(new URL('../scripts/orgbravo-query.mjs', import.meta.url));
const prefix = '/orgbravo/v2', accountId = demoAccounts[0].accountId;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-transport-'));
  const authorities = getCACertificates();
  const cleanup = [() => rm(directory, {recursive: true, force: true}), () => setDefaultCACertificates(authorities)];
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
  });
  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const identity = tlsIdentity();
  setDefaultCACertificates([identity.cert]);
  let offset = 1200;
  const now = () => Date.now() + offset;
  const sources = await startDemoSources({now, openedAt: now() - 600_000});
  cleanup.push(sources.close);
  const center = await startCenter({directory: join(directory, 'center'), intervalMs: 3_600_000,
    devices: [{id: 'transport', tokenHash, accountIds: [accountId]}], collectionAccountIds: [accountId],
    ocean: sources.ocean, orders: sources.orders, now});
  cleanup.push(center.close);
  await center.center.tick();
  const attempts = [], faults = [], forwarded = [], tlsErrors = [];
  function relay(req, res) {
    const row = {method: req.method, path: req.url, scope: req.headers['x-orgbravo-detail'],
      wait: req.headers['x-orgbravo-wait-directory'], at: performance.now()};
    attempts.push(row);
    res.once('close', () => { row.closed = true; });
    const fault = faults.shift();
    if (fault === 'disconnect') return res.destroy();
    if (fault === 'stall') return;
    forwarded.push(row);
    const upstream = request(center.url, {method: req.method, path: req.url.slice(prefix.length), headers: req.headers},
      async reply => {
        const chunks = [];
        for await (const part of reply) chunks.push(part);
        const bytes = Buffer.concat(chunks);
        row.size = bytes.length;
        if (fault === 'bad-clock') reply.headers['x-orgbravo-time'] = 'invalid';
        if (fault === 'no-clock') delete reply.headers['x-orgbravo-time'];
        if (fault === 'encoding') reply.headers['content-encoding'] = 'gzip';
        if (fault === 'range') reply.headers['content-range'] = 'bytes 0-0/' + bytes.length;
        if (fault === 'limit') reply.headers['content-length'] = String(16 * 1024 * 1024);
        if (fault === 'cut-chunked') delete reply.headers['content-length'];
        if (fault === 'short') reply.headers['content-length'] = '1';
        res.writeHead(reply.statusCode, reply.headers);
        if (!fault) return res.end(bytes);
        if (fault === 'short') return res.end(bytes.subarray(0, 1));
        if (fault === 'moving') {
          for (let i = 0; i < 5 && !res.destroyed; i++) {
            res.write(bytes.subarray(i, i + 1));
            await delay(2300);
          }
          return res.end(bytes.subarray(5));
        }
        res.write(bytes.subarray(0, 1), () => {
          if (fault !== 'pause-body') res.destroy();
        });
      });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  }
  async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanup.push(() => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }));
    return '127.0.0.1:' + server.address().port + prefix + '/';
  }
  const gateway = createServer(identity, relay);
  gateway.on('tlsClientError', error => tlsErrors.push(error));
  const centerUrl = 'https://' + await listen(gateway);
  const config = join(directory, 'client.json'), ca = join(directory, 'ca.pem');
  await writeFile(config, JSON.stringify({centerUrl, token}), {mode: 0o600});
  await writeFile(ca, identity.cert, {mode: 0o600});
  const connection = centerConnection(centerUrl, token);
  connection.clock = createCenterClock({localNow: Date.now, monotonicNow: () => performance.now()});
  const desktop = await startClient({directory: join(directory, 'desktop'), port: 0, centerUrl, token});
  cleanup.push(desktop.close);
  const get = () => fetch(desktop.url + '/api/state', {headers: {'X-Orgbravo-Detail': 'summary'}});
  const cli = () => promisify(execFile)(process.execPath, [query, '--config', config, '--json', '--account', accountId],
    {cwd: directory, env: {HOME: directory, TMPDIR: directory, NODE_EXTRA_CA_CERTS: ca}, timeout: 18_000});
  const changes = center.db.prepare('SELECT total_changes() AS n');
  const plain = async () => centerConnection('http://' + await listen(httpServer(relay)), token);
  return {attempts, faults, forwarded, get, cli, connection, plain, tlsErrors, url: desktop.url, changes: () => changes.get().n,
    changeTime: ms => { offset = ms; }};
}

test('其他读取已先校时，原状态头仍可信时允许重新读取停滞正文', {timeout: 10_000}, async t => {
  const {faults, attempts, connection} = await fixture(t);
  const signal = AbortSignal.timeout(7_000);
  const budget = {remaining: 1024 * 1024};
  faults.push('pause-body');
  const first = centerState(connection, signal, 'summary', budget, 'desktop');
  while (budget.remaining === 1024 * 1024) await delay(10, undefined, {signal});
  assert.equal(budget.remaining, 1024 * 1024 - 1);
  assert.equal((await centerState(connection, signal, accountId)).accounts[0].accountId, accountId);
  assert.ok(connection.clock.leadMs() >= 1200);
  assert.equal((await first).accounts[0].accountId, accountId);
  assert.deepEqual(attempts.map(row => row.scope), ['summary', accountId, 'summary']);
  assert.ok(attempts[0].closed);
});

test('桌面被动读取和只读命令在 HTTPS 断连后仅重连一次，真实中心不产生额外写入', async t => {
  const {faults, attempts, forwarded, get, cli, changes} = await fixture(t);
  const before = changes();
  faults.push('disconnect');
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).accounts[0].accountId, accountId);
  assert.ok(Number(response.headers.get('X-Orgbravo-Clock-Lead-Ms')) >= 1200);
  faults.push('cut-body');
  const {stdout, stderr} = await cli();
  assert.equal(stderr, '');
  assert.equal(JSON.parse(stdout).accounts[0].accountId, accountId);
  assert.deepEqual(attempts.map(row => row.scope), ['summary', 'summary', accountId, accountId]);
  assert.deepEqual(attempts.map(row => row.wait), ['1', '1', undefined, undefined]);
  assert.ok(attempts.every(row => row.method === 'GET' && row.path === prefix + '/api/state'));
  assert.equal(forwarded.length, 3);
  assert.equal(changes(), before);
});

test('HTTPS 首次状态正文停滞后重新完整读取，校准只使用本次成功传输', {timeout: 20_000}, async t => {
  const {faults, attempts, get} = await fixture(t);
  faults.push('pause-body');
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).accounts[0].accountId, accountId);
  assert.ok(Number(response.headers.get('X-Orgbravo-Clock-Lead-Ms')) >= 1200);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].closed);
  assert.ok(attempts[1].at - attempts[0].at >= 3900 && attempts[1].at - attempts[0].at < 7000);
});

test('仅首轮未收响应头时等待 11 秒，无响应的连接关闭后重新取得状态', {timeout: 20_000}, async t => {
  const {faults, attempts, get} = await fixture(t);
  faults.push('stall');
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).accounts[0].accountId, accountId);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].closed);
  assert.ok(attempts[1].at - attempts[0].at >= 10_900 && attempts[1].at - attempts[0].at < 14_000);
});

test('正文持续推进超过 11 秒不中断，收头后等待的时间不计入校准', {timeout: 20_000}, async t => {
  const {faults, attempts, get} = await fixture(t);
  faults.push('moving');
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).accounts[0].accountId, accountId);
  assert.ok(Number(response.headers.get('X-Orgbravo-Clock-Lead-Ms')) >= 1200);
  assert.equal(attempts.length, 1);
  assert.ok(performance.now() - attempts[0].at > 11_000);
});

test('两次状态传输共用 15 秒时限，重连无响应后停止', {timeout: 21_000}, async t => {
  const {faults, attempts, get} = await fixture(t);
  faults.push('pause-body', 'stall');
  const start = performance.now();
  const response = await get();
  const elapsed = performance.now() - start;
  assert.equal(response.status, 504);
  await response.text();
  assert.equal(attempts.length, 2);
  assert.ok(elapsed >= 14_900 && elapsed < 18_000);
});

test('半包丢弃后仍累计已读字节，两次中断不校时也不再重连', async t => {
  const {faults, attempts, connection} = await fixture(t);
  const signal = new AbortController().signal;
  const budget = {remaining: 1024 * 1024};
  const read = () => centerState(connection, signal, 'summary', budget, 'desktop');
  faults.push('cut-body', 'disconnect');
  await assert.rejects(read(), {status: 502});
  assert.equal(attempts.length, 2);
  assert.equal(connection.clock.leadMs(), 0);
  assert.equal(budget.remaining, 1024 * 1024 - 1);
  faults.push('cut-chunked');
  assert.equal((await read()).accounts[0].accountId, accountId);
  assert.equal(attempts.length, 4);
  assert.equal(budget.remaining, 1024 * 1024 - 2 - attempts[3].size);
  assert.ok(connection.clock.leadMs() >= 1200);
  budget.remaining = 1;
  faults.push('cut-chunked');
  await assert.rejects(read(), {status: 413});
  assert.equal(budget.remaining, 0);
  assert.equal(attempts.length, 5);
  budget.remaining = 1;
  await assert.rejects(read(), {status: 413});
  assert.equal(attempts.length, 6);
  faults.push('cut-body', 'limit');
  await assert.rejects(centerState(connection, signal, 'summary', undefined, 'query'), {status: 502, message: /16 MiB/u});
  assert.equal(attempts.length, 8);
});

test('默认读取、归档、明文 HTTP、写链与控制操作中断不重发', async t => {
  const {faults, attempts, connection, plain, forwarded} = await fixture(t);
  const signal = new AbortController().signal;
  const http = await plain();
  for (const send of [
    () => centerState(connection, signal, 'summary'),
    () => centerState(connection, signal, 'summary', undefined, 'other'),
    () => centerState(connection, signal, 'archive.2026-12-14', undefined, 'desktop'),
    () => callCenter(connection, '/api/state', undefined, signal, 'archive.2026-12-14'),
    () => centerState(http, signal, 'summary', undefined, 'query'),
    () => callCenter(connection, '/api/watch', {accountIds: [accountId]}, signal),
    () => callCenter(connection, '/api/refresh', {accountIds: [accountId]}, signal),
    () => callCenter(connection, '/api/control', {action: 'commit'}, signal),
    () => callCenter(connection, '/api/control', {action: 'creation', operation: 'create'}, signal),
  ]) {
    const before = attempts.length;
    faults.push('disconnect');
    await assert.rejects(send(), {status: 502});
    assert.equal(attempts.length, before + 1);
    assert.equal(attempts[before].wait, undefined);
  }
  assert.equal(forwarded.length, 0);
});

test('授权拒绝、报头异常、完整但损坏的传输内容、时差越界不重试', async t => {
  const {faults, attempts, connection, changeTime} = await fixture(t);
  const signal = new AbortController().signal;
  const read = client => centerState(client, signal, 'summary', undefined, 'query');
  await assert.rejects(read({...connection, token: randomBytes(32).toString('hex')}), {status: 401});
  assert.equal(attempts.length, 1);
  for (const fault of ['bad-clock', 'no-clock', 'encoding', 'range', 'short']) {
    const before = attempts.length;
    faults.push(fault);
    await assert.rejects(read(connection), {status: 502});
    assert.equal(attempts.length, before + 1);
  }
  changeTime(60_000);
  faults.push('cut-body');
  await assert.rejects(read(connection), {status: 502});
  await assert.rejects(read(connection), {status: 502, message: /时差/u});
  assert.equal(attempts.length, 8);
  assert.equal(connection.clock.leadMs(), 0);
  changeTime(1200);
  await read(connection);
  changeTime(3200);
  faults.push('cut-body');
  await assert.rejects(read(connection), {status: 502});
  assert.equal(attempts.length, 10);
  assert.ok(connection.clock.leadMs() < 2000);
});

test('取消进行中的读取和不受信任的 TLS 证书都不重试', async t => {
  const {faults, attempts, connection, tlsErrors} = await fixture(t);
  for (const fault of ['stall', 'pause-body']) {
    faults.push(fault);
    const signal = AbortSignal.timeout(200);
    await assert.rejects(centerState(connection, signal, 'summary', undefined, 'query'), error => error === signal.reason);
  }
  assert.equal(attempts.length, 2);
  faults.push('disconnect', 'pause-body');
  const cancel = AbortSignal.timeout(4_600);
  await assert.rejects(centerState(connection, cancel, 'summary', undefined, 'desktop'), error => error === cancel.reason);
  assert.equal(attempts.length, 4);
  setDefaultCACertificates([]);
  await assert.rejects(centerState(connection, new AbortController().signal, 'summary', undefined, 'desktop'), {status: 502});
  await delay(50);
  assert.equal(tlsErrors.length, 1);
  assert.equal(attempts.length, 4);
  assert.ok(attempts.every(row => row.closed));
});

test('经验库和分析在读取状态时等待目录发布，断连只补读一次，保留校时和权限校验', async t => {
  const {attempts, faults, url, connection} = await fixture(t);
  faults.push('disconnect');
  const res = await fetch(url + '/api/learning', {method: 'POST', headers: {
    Origin: url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json',
  }, body: JSON.stringify({action: 'overview'})});
  assert.equal(res.status, 200);
  assert.equal((await res.json()).demo, false);
  assert.deepEqual(attempts.filter(row => row.path === prefix + '/api/state').map(row => [row.method, row.wait]),
    [['GET', '1'], ['GET', '1']]);
  const prior = attempts.length;
  faults.push('cut-body');
  const state = await centerState(connection, AbortSignal.timeout(9000), 'summary', undefined, 'learning');
  assert.equal(state.accounts[0].accountId, accountId);
  assert.deepEqual(attempts.slice(prior).filter(row => row.path === prefix + '/api/state').map(row => row.wait), ['1', '1']);
  assert.ok(connection.clock.leadMs() >= 1200);
});
