import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer as httpServer} from 'node:http';
import {createServer as socketServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {OceanAccessError, oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {createOceanThrottle} from '../src/orgbravo/ocean-throttle.mjs';
import {createOceanTransport} from '../src/orgbravo/ocean-transport.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';

const accountId = '930000000000001001';
const topic = 'STD_BASIC_DATA';
const path = oceanPaths.report;
const query = {advertiser_id: accountId, data_topic: topic, dimensions: ['audience_adjustment_id']};
const reset = {path, topic, category: 'transport', stage: 'request', transportCode: 'ECONNRESET',
  headersReceived: false, reusedSocket: true, attempt: 1, retrying: true};
const success = JSON.stringify({code: 0, data: {complete: true}});

async function service(t, steps, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'td-get-'));
  const socketPath = join(directory, 'grant');
  const sockets = new Set();
  const grants = new Set();
  const issues = [], traces = [], requests = [];
  const delivery = socketServer(stream => {
    sockets.add(stream);
    stream.once('close', () => sockets.delete(stream));
    const token = randomUUID();
    grants.add(token);
    stream.end(JSON.stringify({app_id: orgbravoAppId, access_token: token,
      access_token_expires_at: Date.now() + (grants.size === options.expiredAt ? -1000 : 60_000)}));
  });
  const used = new Set();
  const api = httpServer((request, response) => {
    const step = steps[requests.length];
    const url = new URL(request.url, 'http://127.0.0.1');
    const token = request.headers['access-token'] ?? url.searchParams.get('access_token');
    const authenticated = grants.has(token) && !used.has(token);
    used.add(token);
    requests.push({method: request.method, authenticated, at: performance.now(),
      report: url.pathname === '/open_api/' + path && url.searchParams.get('advertiser_id') === accountId});
    if (step === 'reset') return request.socket.destroy();
    if (step === 'stall') return;
    if (step === 'fragment') {
      request.socket.write('HTTP/1.1 200 OK\r\nContent-Le');
      return setTimeout(() => request.socket.destroy(), 20);
    }
    if (step === 'partial') {
      response.writeHead(200, {'Content-Length': 256});
      response.write('{');
      return setTimeout(() => response.destroy(), 20);
    }
    if (step === 'decode') return response.end(token);
    if (step === 'validate') return response.end(JSON.stringify({code: 0, data: {value: token}}));
    if (typeof step === 'number' && step < 600) return response.writeHead(step).end();
    if (typeof step === 'number') return response.end(JSON.stringify({code: step, message: token}));
    response.end(success);
  });
  t.after(async () => {
    api.closeAllConnections();
    for (const stream of sockets) stream.destroy();
    await Promise.all([api, delivery].map(server => new Promise(resolve => server.close(resolve))));
    await rm(directory, {recursive: true, force: true});
  });
  delivery.listen(socketPath);
  api.listen(0, '127.0.0.1');
  await Promise.all([once(delivery, 'listening'), once(api, 'listening')]);
  const throttle = createOceanThrottle({concurrency: 3, pathIntervalMs: 5, reportIntervalMs: 10,
    accountIntervalMs: options.interval ?? 30, waitMs: 3000, queueLimit: 10});
  const get = createOceanTransport({root: 'http://127.0.0.1:' + api.address().port + '/open_api/',
    socketPath, appId: orgbravoAppId, apiTimeoutMs: options.timeout ?? 2000, grantTimeoutMs: 1000,
    maxResponseBytes: 4096, throttle, onIssue: issue => issues.push(issue),
    onTransportIssue(issue) {
      traces.push(issue);
      if (issue.retrying) options.onRetry?.(throttle);
    }});
  return {get, grants, requests, traces, issues};
}

test('复用连接在响应前断开，重读再次验权并遵守同户间隔，保留首次失败证据', async t => {
  const {get, grants, requests, traces, issues} = await service(t, ['ok', 'reset', 'ok'], {interval: 120});
  await get(oceanPaths.costs, {});
  assert.deepEqual(await get(path, query), {complete: true});
  assert.equal(grants.size, 3);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(row => row.authenticated && row.method === 'GET'));
  assert.ok(requests[1].report && requests[2].report);
  assert.ok(requests[2].at - requests[1].at >= 95);
  assert.equal(get.readStats().paths[path].requests, 2);
  assert.equal(get.readStats().paths[path].limited, 0);
  assert.deepEqual(traces, [reset]);
  assert.deepEqual(issues, []);
});

test('第二次断开后原诊断保留最终失败，新连接直接断开只发送一次', async t => {
  const {get, grants, requests, traces, issues} = await service(t, ['ok', 'reset', 'reset', 'reset']);
  await get(oceanPaths.costs, {});
  await assert.rejects(get(path, query));
  await assert.rejects(get(path, query));
  assert.equal(grants.size, 4);
  assert.equal(requests.length, 4);
  const fresh = {...reset, reusedSocket: false, retrying: false};
  assert.deepEqual(traces, [reset, {...fresh, attempt: 2}, fresh]);
  const old = {path, topic, category: 'transport', code: null, audience: true};
  assert.deepEqual(issues, [old, old]);
});

for (const [step, stage, category] of [
  ['fragment', 'request', 'transport'], ['partial', 'body', 'transport'], ['stall', 'request', 'timeout'],
  ['decode', 'decode', 'transport'], ['validate', 'validate', 'transport'], [401, 'headers', 'http'],
  [403, 'headers', 'http'], [429, 'headers', 'http'], [500, 'headers', 'http'],
  [40101, 'validate', 'business'], [40100, 'validate', 'business'], [40000, 'validate', 'business'],
]) {
  test('复用连接收到或发生 ' + step + ' 后拒绝重读，诊断保留白名单字段', async t => {
    const {get, grants, requests, traces, issues} = await service(t, ['ok', step], {timeout: 300});
    await get(oceanPaths.costs, {});
    await assert.rejects(get(path, {...query, data_topic: '内部名称' + accountId}));
    assert.equal(grants.size, 2);
    assert.equal(requests.length, 2);
    const transportCode = step === 'stall' ? 'ABORT_ERR' : ['fragment', 'partial'].includes(step) ? 'ECONNRESET' : null;
    assert.deepEqual(traces, [{...reset, topic: null, stage, category, transportCode,
      headersReceived: stage !== 'request', retrying: false}]);
    assert.deepEqual(issues, [{path, category, code: typeof step === 'number' ? step : null}]);
  });
}

for (const [category, options] of [
  ['authorization', {expiredAt: 3}],
  ['timeout', {timeout: 250, interval: 1000}],
  ['cooldown', {onRetry: throttle => throttle.coolDown(5000, path, accountId, 'reportAccount')}],
  ['directoryChange', {}],
]) {
  test('重读受原截止时间及新权限约束，遇到 ' + category + ' 即停止', async t => {
    const controller = new AbortController();
    if (category === 'directoryChange') {
      options.onRetry = () => controller.abort(Object.assign(new OceanAccessError('目录切换'), {kind: category}));
    }
    const {get, grants, requests, traces, issues} = await service(t, ['ok', 'reset'], options);
    await get(oceanPaths.costs, {});
    await assert.rejects(get(path, query, controller.signal));
    assert.equal(grants.size, category === 'authorization' ? 3 : 2);
    assert.equal(requests.length, 2);
    assert.equal(get.readStats().paths[path].requests, 1);
    assert.deepEqual(traces, [reset, {...reset, category, transportCode: null, reusedSocket: false,
      stage: category === 'authorization' ? 'grant' : 'queue', attempt: 2, retrying: false}]);
    assert.deepEqual(issues, [{path, topic, category, code: category === 'cooldown' ? 429 : null, audience: true}]);
  });
}
