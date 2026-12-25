import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setImmediate as tick, setTimeout as delay} from 'node:timers/promises';
import {serveDataGateway} from '../src/distribution/gateway.mjs';
import {openSharedAccess} from '../src/simple/shared-center-access.mjs';

const api = '/device/api/';
const redeem = '/device/redeem';
const host = 'center.example.invalid';
const device = {Origin: 'null', 'X-AI-Ocean-Client': 'desktop-v1'};
const json = {'Content-Type': 'application/json'};
const scope = {company: 'orgbravo', accountId: '123456789012345678'};
const overviewInput = {company: scope.company, accounts: [scope]};

function call(port, path, {method = 'POST', headers, body, write} = {}) {
  return new Promise((resolve, reject) => {
    const req = request({hostname: '127.0.0.1', port, path, method, agent: false,
      headers: {Host: host, ...headers}, signal: AbortSignal.timeout(6_000)}, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        if (!req.writableEnded) req.end();
        resolve({status: res.statusCode, headers: res.headers, bytes,
          data: bytes.length && res.headers['content-type']?.startsWith('application/json') ? JSON.parse(bytes) : null});
      } catch (error) { reject(error); }
    });
    req.once('error', reject);
    if (write) write(req);
    else req.end(body);
  });
}

const post = (input, headers) => ({body: JSON.stringify(input), headers: {...json, ...headers}});
const preflight = (method, names, headers) => ({method: 'OPTIONS', headers: {Origin: 'null',
  'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': names, ...headers}});
const denied = ({status}) => assert.ok(status >= 400 && status < 500, 'HTTP ' + status);

function assertDeviceResponse({headers}) {
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['access-control-allow-origin'], 'null');
  assert.match(headers.vary, /\bOrigin\b/iu);
  assert.equal(headers['access-control-allow-credentials'], undefined);
  assert.equal(headers['set-cookie'], undefined);
}

async function fixture(t, {reading = () => ({ok: true}), ordering = () => ({asOf: 0, partial: false, rows: []}), logOverview} = {}) {
  const temporary = await mkdtemp(join(tmpdir(), 'distribution-gateway-test-'));
  const directory = join(temporary, 'data-access');
  const access = openSharedAccess(directory);
  const legacyAccess = openSharedAccess(join(temporary, 'old-center-access'));
  const calls = [], closed = [];
  let gateway;
  t.after(async () => {
    try { await gateway?.close(); }
    finally {
      access.close();
      legacyAccess.close();
      await rm(temporary, { recursive: true, force: true });
    }
  });
  gateway = await serveDataGateway({directory, port: 0, logOverview,
    reads: {
      handle(op, body, signal) {
        assert.ok(signal instanceof AbortSignal);
        calls.push({op, body});
        return reading(op, body, signal);
      },
      close() { closed.push('reads'); },
    },
    orders: {
      handle(body, signal) {
        assert.ok(signal instanceof AbortSignal);
        calls.push({op: 'orders', body});
        return ordering(body, signal);
      },
      close() { closed.push('orders'); },
    },
  });
  const port = Number(new URL(gateway.url).port);
  const send = (path, options) => call(port, path, options);
  async function operator(label) {
    const invite = access.issue(label);
    const result = await send(redeem, post({token: invite.token}, device));
    assert.equal(result.status, 200);
    assert.match(result.data.session, /^[A-Za-z0-9_-]{43}$/u);
    return {...invite, headers: {...device, Authorization: 'Bearer ' + result.data.session}, redeemed: result};
  }
  return {send, port, access, legacyAccess, operator, calls, closed, close: () => gateway.close()};
}

test('新授权库独立兑换邀请，拒绝匿名、旧中台凭据和已撤销会话', async t => {
  const f = await fixture(t);
  const first = await f.operator('合成设备一');
  const second = await f.operator('合成设备二');
  assertDeviceResponse(first.redeemed);
  assert.equal(first.redeemed.data.expiresAt, f.access.list().find(row => row.id === first.id).sessionExpiresAt);
  assert.notEqual(first.redeemed.data.session, first.token);
  assert.notEqual(first.redeemed.data.session, second.redeemed.data.session);
  assert.equal((await f.send(redeem, post({token: first.token}, device))).status, 401);
  assert.equal((await f.send(api + 'accounts', post({}, device))).status, 401);

  const old = f.legacyAccess.issue('合成旧中台邀请');
  assert.equal((await f.send(redeem, post({token: old.token}, device))).status, 401);
  const oldSession = f.legacyAccess.redeem(old.token).session;
  assert.equal((await f.send(api + 'accounts', post({}, {...device, Authorization: 'Bearer ' + oldSession}))).status, 401);
  assert.deepEqual(f.calls, []);

  assert.equal((await f.send(api + 'accounts', post({}, first.headers))).status, 200);
  assert.equal(f.access.revoke(first.id), true);
  assert.equal((await f.send(api + 'accounts', post({}, first.headers))).status, 401);
  assert.equal((await f.send(api + 'accounts', post({}, second.headers))).status, 200);
  assert.deepEqual(f.calls, [{op: 'accounts', body: {}}, {op: 'accounts', body: {}}]);
});

test('八个只读操作及订单查询逐项调用对应处理器并原样返回 JSON 对象', async t => {
  const queries = [{name: '合成主播甲', from: 1000, to: 2000}, {name: '合成主播乙', from: 2000, to: null}];
  const asOf = 5000;
  const batch = {accounts: [scope]};
  const inputs = {accounts: {}, access: scope, report: scope, rooms: scope, today: batch,
    'company-today': {...batch, company: scope.company}, overview: {...batch, company: scope.company}, directory: {...batch, refreshId: 'synthetic-refresh'}};
  const responses = {
    accounts: {accounts: [{...scope, name: '合成授权户'}], errors: {}},
    access: {allowed: true},
    report: {...scope, source: 'oceanengine-api', spendFen: 1000},
    rooms: {snapshot: {...scope, rooms: []}},
    today: {accounts: [{...scope, rooms: []}]},
    'company-today': {company: scope.company, rooms: []},
    overview: {company: scope.company, rooms: [], partial: true},
    directory: {accounts: [{...scope, handles: []}]},
  };
  const f = await fixture(t, {reading: op => responses[op], ordering: ({queries}) => ({asOf, partial: false,
    rows: queries.map((query, count) => ({...query, count, partial: false}))})});
  const operator = await f.operator('合成读取者');
  for (const [op, body] of Object.entries(inputs)) {
    const reply = await f.send(api + op, post(body, operator.headers));
    assert.equal(reply.status, 200);
    assertDeviceResponse(reply);
    assert.deepEqual(reply.data, responses[op]);
  }
  for (const request of [queries, []]) {
    const reply = await f.send(api + 'orders', post({queries: request}, operator.headers));
    assert.equal(reply.status, 200);
    assertDeviceResponse(reply);
    assert.deepEqual(reply.data, {asOf, partial: false,
      rows: request.map((query, count) => ({...query, count, partial: false}))});
  }
  assert.deepEqual(f.calls, [...Object.entries(inputs).map(([op, body]) => ({op, body})),
    {op: 'orders', body: {queries}}, {op: 'orders', body: {queries: []}}]);
});

test('会话探测仅接受空对象并使用本地授权库，撤权后返回 401', async t => {
  const f = await fixture(t);
  const first = await f.operator('合成会话探测甲');
  const second = await f.operator('合成会话探测乙');
  const endpoint = api + 'session';
  const accepted = await f.send(endpoint, post({}, first.headers));
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.data, {ok: true});
  assertDeviceResponse(accepted);
  assert.equal((await f.send(endpoint, post({extra: true}, first.headers))).status, 400);
  assert.equal((await f.send(endpoint, post({}, device))).status, 401);
  assert.equal(f.access.revoke(first.id), true);
  assert.equal((await f.send(endpoint, post({}, first.headers))).status, 401);
  assert.deepEqual((await f.send(endpoint, post({}, second.headers))).data, {ok: true});
  assert.deepEqual(f.calls, []);
});

test('概览保留可重试状态码，官方源的 401 与设备撤权区分', async t => {
  const logs = [];
  const marker = 'private-fixture-upstream-message';
  let sourceStatus;
  const f = await fixture(t, {logOverview: entry => logs.push(entry), reading: () => {
    throw Object.assign(new Error(marker), {status: sourceStatus});
  }});
  const operator = await f.operator('合成错误状态校验');
  const overview = post(overviewInput, operator.headers);
  for (const [source, expected] of [[429, 429], [500, 500], [502, 502], [503, 503], [504, 504], [401, 502]]) {
    sourceStatus = source;
    const response = await f.send(api + 'overview', overview);
    assert.equal(response.status, expected);
    assertDeviceResponse(response);
    assert.ok(!response.bytes.toString().includes(marker));
  }
  assert.equal((await f.send(api + 'overview', post(overviewInput, device))).status, 401);
  sourceStatus = 504;
  assert.equal((await f.send(api + 'report', post(scope, operator.headers))).status, 502);
  assert.deepEqual(logs, []);
  await f.close();
  const sourceCounts = logs.filter(entry => entry.category === 'source')
    .map(entry => [entry.status, entry.requests]).sort(([a], [b]) => a - b);
  assert.deepEqual(sourceCounts, [[429, 1], [500, 1], [502, 2], [503, 1], [504, 1]]);
});

test('概览日志按企业汇总状态，只输出固定字段和匿名计数', async t => {
  const logs = [];
  const accountIds = [scope.accountId, '123456789012345679', '123456789012345680', '123456789012345681', '123456789012345682'];
  const privateMarker = 'synthetic-private-live-title';
  let statuses = [];
  const f = await fixture(t, {logOverview: record => logs.push(record), reading: (_op, {company}) => ({
    company, authorizationGeneration: 'synthetic-generation-identifier',
    accounts: statuses.map((status, index) => ({status, accountId: accountIds[index]})),
    sources: [{roomId: '123456789012345683', title: privateMarker}],
  })});
  const first = await f.operator('合成匿名汇总甲');
  const second = await f.operator('合成匿名汇总乙');
  t.mock.timers.enable({apis: ['setTimeout']});
  const sendOverview = (operator, company) => f.send(api + 'overview',
    post({company, accounts: [{company, accountId: accountIds[0]}]}, operator.headers));

  statuses = ['ready', 'failed', 'pending', 'unverified', 'denied'];
  assert.equal((await sendOverview(first, 'orgbravo')).status, 200);
  statuses = ['ready', 'ready'];
  assert.equal((await sendOverview(second, 'orgbravo')).status, 200);
  statuses = ['pending'];
  assert.equal((await sendOverview(first, 'orgalpha')).status, 200);
  assert.deepEqual(logs, []);

  t.mock.timers.tick(60_000);
  const formatted = logs.map(({maxMs, ...entry}) => {
    assert.ok(Number.isFinite(maxMs) && maxMs >= 0);
    return entry;
  }).sort((a, b) => a.company.localeCompare(b.company));
  assert.deepEqual(formatted, [
    {event: 'data-overview', company: 'orgalpha', category: 'read', status: 200, requests: 1,
      ready: 0, failed: 0, pending: 1, unverified: 0, denied: 0},
    {event: 'data-overview', company: 'orgbravo', category: 'read', status: 200, requests: 2,
      ready: 3, failed: 1, pending: 1, unverified: 1, denied: 1},
  ]);
  const companyMarker = 'synthetic-company-secret';
  assert.equal((await f.send(api + 'overview', post({company: companyMarker, accounts: 'invalid'}, second.headers))).status, 400);
  assert.equal(logs.length, 2);
  await f.close();
  assert.equal(logs.length, 3);
  const {maxMs, ...invalid} = logs[2];
  assert.ok(Number.isFinite(maxMs) && maxMs >= 0);
  assert.deepEqual(invalid, {event: 'data-overview', company: 'unknown', category: 'request', status: 400, requests: 1,
    ready: 0, failed: 0, pending: 0, unverified: 0, denied: 0});
  const serialized = JSON.stringify(logs);
  for (const forbidden of [...accountIds, first.id, second.id, first.token, second.token,
    first.redeemed.data.session, second.redeemed.data.session, privateMarker, companyMarker, '123456789012345683',
    'synthetic-generation-identifier']) {
    assert.ok(!serialized.includes(forbidden));
  }
});

test('订单聚合保留不完整的未知数量，仅返回对应请求的聚合字段', async t => {
  const query = {name: '合成主播', from: 1000, to: null};
  let row = {...query, count: null, partial: true, detail: [{orderId: '合成订单明细'}]};
  const f = await fixture(t, {ordering: () => ({asOf: 2000, partial: true, rows: [row], details: ['合成订单明细']})});
  const operator = await f.operator('合成订单查询');
  const body = post({queries: [query]}, operator.headers);
  const response = await f.send(api + 'orders', body);
  assert.equal(response.status, 200);
  assert.deepEqual(response.data, {asOf: 2000, partial: true, rows: [{...query, count: null, partial: true}]});
  row = {...row, partial: false};
  assert.equal((await f.send(api + 'orders', body)).status, 502);
  row = {...row, count: 0};
  assert.deepEqual((await f.send(api + 'orders', body)).data.rows, [{...query, count: 0, partial: false}]);
  row = {...row, count: 0, to: 2000};
  const mismatched = await f.send(api + 'orders', body);
  assert.equal(mismatched.status, 502);
  assert.ok(!mismatched.bytes.toString().includes('合成订单明细'));
});

test('限定原始路径、Host、方法和设备头，CORS 预检仅放行已知只读 POST', async t => {
  const f = await fixture(t);
  const operator = await f.operator('合成协议校验');
  const headers = operator.headers;
  const names = 'authorization, content-type, x-ai-ocean-client';
  const pre = await f.send(api + 'accounts', preflight('POST', names));
  assert.equal(pre.status, 204);
  assertDeviceResponse(pre);
  assert.equal(pre.headers['access-control-allow-methods'], 'POST');
  const allowed = pre.headers['access-control-allow-headers']?.split(',').map(field => field.trim());
  for (const field of names.split(', ')) assert.ok(allowed?.includes(field));
  assert.equal((await f.send(redeem, preflight('POST', 'content-type, x-ai-ocean-client'))).status, 204);

  for (const options of [preflight('GET', names), preflight('PUT', names), preflight('POST', names + ', x-csrf-token'),
    preflight('POST', names + ', x-ai-ocean-operator'), preflight('POST', names, {Origin: 'https://outside.example.invalid'}),
    preflight('POST', names, {Authorization: headers.Authorization})]) {
    denied(await f.send(api + 'accounts', options));
  }
  for (const path of ['/', '/api/accounts', '/device', '/device/api/accounts/', '/device/api/accounts?',
    '/device/api/accounts?company=orgbravo', '/device/api/%61ccounts', '/device/api/./accounts', '/device/api/../api/accounts',
    '/device/api/ACCOUNTS', '/device/api/connect', '/device/api/mode', '/device/api/personal-model',
    '/device/api/ad-create', '/device/api/bindings']) {
    denied(await f.send(path, post({}, headers)));
    denied(await f.send(path, preflight('POST', names)));
  }
  for (const method of ['GET', 'HEAD', 'PUT', 'DELETE']) {
    denied(await f.send(api + 'accounts', {method, headers}));
  }
  for (const overrides of [{Host: 'localhost'}, {Host: host + ':443'}, {Host: 'www.' + host}, {Host: host + '.'},
    {Host: host.toUpperCase()}, {Origin: undefined},
    {Origin: 'https://' + host}, {'X-AI-Ocean-Client': 'desktop-v2'}, {'X-AI-Ocean-Client': undefined},
    {Cookie: 'synthetic=1'}, {'Content-Type': 'text/plain'}, {'Content-Encoding': 'gzip'},
    {Authorization: [headers.Authorization, headers.Authorization]}, {'X-AI-Ocean-Operator': operator.id},
    {'X-AI-Ocean-Gateway-Key': 'a'.repeat(64)}, {'X-CSRF-Token': 'b'.repeat(64)}]) {
    const overridesWithoutMissing = Object.fromEntries(Object.entries({...headers, ...overrides}).filter(([, value]) => value !== undefined));
    denied(await f.send(api + 'accounts', post({}, overridesWithoutMissing)));
  }
  denied(await f.send(api + 'accounts', post({operatorId: operator.id}, headers)));
  denied(await f.send(api + 'report', post({...scope, script: 'synthetic shell text'}, headers)));
  denied(await f.send(api + 'orders', post({queries: Array.from({length: 65}, () => ({name: '合成主播', from: 1000, to: null}))}, headers)));
  assert.deepEqual(f.calls, []);
});

test('请求按 512 KiB 字节数限制，成功响应按 32 MiB 限制且内部错误正文不外泄', async t => {
  const failMessage = '合成内部诊断 /tmp/fixture-only ' + 'c'.repeat(64);
  const requestLimit = 512 * 1024;
  const responseLimit = 32 * 1024 * 1024;
  let outcome = () => ({ok: true});
  const f = await fixture(t, {reading: () => outcome()});
  const operator = await f.operator('合成体积校验');
  const endpoint = api + 'report';
  const envelope = JSON.stringify(scope);
  const body = envelope.padEnd(requestLimit);
  assert.equal(Buffer.byteLength(body), requestLimit);
  const hdr = {...json, ...operator.headers};
  const exact = await f.send(endpoint, {headers: {...hdr, 'Content-Length': requestLimit}, body});
  assert.equal(exact.status, 200);
  assert.deepEqual(f.calls, [{op: 'report', body: scope}]);

  const tooLarge = body + ' ';
  assert.equal((await f.send(endpoint, {headers: {...hdr, 'Content-Length': requestLimit + 1}, body: tooLarge})).status, 413);
  assert.equal((await f.send(endpoint, {headers: {...hdr, 'Transfer-Encoding': 'chunked'}, write(req) {
    req.write(body);
    req.end(' ');
  }})).status, 413);
  for (const invalid of ['[]', 'null', '"text"', '123', 'true', '{']) {
    denied(await f.send(endpoint, {headers: hdr, body: invalid}));
  }
  assert.equal(f.calls.length, 1);

  outcome = () => ({data: 'x'.repeat(responseLimit - Buffer.byteLength('{"data":""}') + 1)});
  const oversize = await f.send(endpoint, post(scope, operator.headers));
  assert.equal(oversize.status, 413);
  assert.ok(oversize.bytes.length < 1024);
  outcome = () => { throw Object.assign(new Error(failMessage), {status: 502}); };
  const upstreamError = await f.send(endpoint, post(scope, operator.headers));
  assert.ok(upstreamError.status >= 500 && upstreamError.status < 600);
  assert.ok(!upstreamError.bytes.toString().includes(failMessage));
  assert.ok(!upstreamError.bytes.toString().includes('/tmp/fixture-only'));
  outcome = () => ['必须是对象'];
  const invalidResponse = await f.send(endpoint, post(scope, operator.headers));
  assert.ok(invalidResponse.status >= 500 && invalidResponse.status < 600);
  assert.ok(!invalidResponse.bytes.toString().includes('必须是对象'));

  const syntheticSecret = 'fixture-value-for-unexpected-upstream-credential';
  outcome = () => ({frame: {access_token: syntheticSecret}});
  const unsafeResponse = await f.send(endpoint, post(scope, operator.headers));
  assert.ok(unsafeResponse.status >= 500 && unsafeResponse.status < 600);
  assert.ok(!unsafeResponse.bytes.toString().includes(syntheticSecret));
});

test('分块上传期间及处理器运行期间撤权均返回 401，后续读取仍隔离', async t => {
  const dispatch = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve({value: '旧会话数据'}));
  const f = await fixture(t, {reading: (op, _body, signal) => {
    if (op !== 'report') return {ok: true};
    dispatch.resolve(signal);
    return release.promise;
  }});
  const uploading = await f.operator('合成上传中');
  const stillAllowed = await f.operator('合成继续读取');
  const uploadStarted = Promise.withResolvers();
  const upload = f.send(api + 'access', {headers: {...json, ...uploading.headers, 'Transfer-Encoding': 'chunked'}, write(req) {
    req.write('{"comp', () => uploadStarted.resolve(req));
  }});
  const request = await uploadStarted.promise;
  await tick();
  assert.equal(f.access.revoke(uploading.id), true);
  request.end('any":"orgbravo","accountId":"123456789012345678"}');
  assert.equal((await upload).status, 401);
  assert.deepEqual(f.calls, []);

  const pending = await f.operator('合成执行中');
  const reading = f.send(api + 'report', post(scope, pending.headers));
  const signal = await Promise.race([dispatch.promise, reading.then(response => {
    assert.fail('处理器尚未调用便返回 HTTP ' + response.status);
  })]);
  assert.equal(f.access.revoke(pending.id), true);
  const revoked = await reading;
  assert.equal(revoked.status, 401);
  assert.equal(signal.aborted, true);
  release.resolve({value: '旧会话数据'});
  assert.ok(!revoked.bytes.toString().includes('旧会话数据'));
  assert.equal((await f.send(api + 'accounts', post({}, stillAllowed.headers))).status, 200);
  assert.deepEqual(f.calls, [{op: 'report', body: scope}, {op: 'accounts', body: {}}]);
});

test('32 MiB 合法回复开始传输后撤权会中断慢客户端的剩余响应', async t => {
  const total = 32 * 1024 * 1024;
  const data = 'x'.repeat(total - Buffer.byteLength('{"data":""}'));
  const f = await fixture(t, {reading: () => ({data})});
  const operator = await f.operator('合成慢速下载');
  const started = Promise.withResolvers();
  const received = new Promise((resolve, reject) => {
    const req = request({hostname: '127.0.0.1', port: f.port, path: api + 'accounts', method: 'POST', agent: false,
      headers: {Host: host, ...json, ...operator.headers}, signal: AbortSignal.timeout(6000)}, res => {
      let bytes = 0;
      res.on('data', chunk => { bytes += chunk.length; });
      res.on('error', () => {});
      res.pause();
      res.once('close', () => resolve({complete: res.complete, bytes}));
      started.resolve(res);
    });
    req.once('error', reject);
    req.end('{}');
  });
  const response = await Promise.race([started.promise, received.then(() => assert.fail('未收到响应头'))]);
  try {
    assert.equal(response.statusCode, 200);
    assert.equal(Number(response.headers['content-length']), total);
    assert.equal(f.access.revoke(operator.id), true);
    await delay(550);
  } finally {
    response.resume();
  }
  const result = await received;
  assert.equal(result.complete, false);
  assert.ok(result.bytes < total);
  assert.equal((await f.send(api + 'accounts', post({}, operator.headers))).status, 401);
});

test('同一设备读取并发受限，其他会话可继续读取，关闭会取消在途任务', async t => {
  const busy = Promise.withResolvers();
  const signals = [], logs = [];
  const f = await fixture(t, {logOverview: record => logs.push(record), reading: (op, _body, signal) => {
    if (op !== 'report') return {ok: true};
    signals.push(signal);
    if (signals.length === 8) busy.resolve();
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {once: true});
    });
  }});
  const first = await f.operator('合成并发请求');
  const second = await f.operator('合成独立会话');
  const active = Array.from({length: 8}, () => f.send(api + 'report', post(scope, first.headers)));
  const settled = Promise.allSettled(active);
  await Promise.race([busy.promise, Promise.race(active).then(response => {
    assert.fail('并发请求尚未进入处理器便返回 HTTP ' + response.status);
  })]);
  const excess = await f.send(api + 'overview', post(overviewInput, first.headers));
  assert.equal(excess.status, 503);
  assertDeviceResponse(excess);
  assert.equal((await f.send(api + 'session', post({}, first.headers))).status, 200);
  assert.equal((await f.send(api + 'accounts', post({}, second.headers))).status, 200);
  assert.equal(f.calls.filter(({op}) => op === 'accounts').length, 1);

  await Promise.all([f.close(), f.close()]);
  const cancelled = await settled;
  assert.ok(cancelled.every(result => result.status === 'rejected' || result.value.status >= 400));
  assert.ok(signals.every(signal => signal.aborted));
  assert.deepEqual([...f.closed].sort(), ['orders', 'reads']);
  assert.deepEqual(logs.map(({company, category, status, requests}) => ({company, category, status, requests})),
    [{company: 'unknown', category: 'capacity', status: 503, requests: 1}]);
});

for (const [op, input, seconds, expectedLogs] of [
  ['report', scope, 180, []],
  ['overview', overviewInput, 90, [{company: scope.company, category: 'timeout', status: 504, requests: 1}]],
]) {
  test(`${op} 处理器达到 ${seconds} 秒期限返回 504 并收到取消信号`, async t => {
    const dispatch = Promise.withResolvers();
    const logs = [];
    const f = await fixture(t, {logOverview: record => logs.push(record), reading: (_op, _body, signal) => {
      dispatch.resolve(signal);
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once: true});
      });
    }});
    const operator = await f.operator('合成超时请求');
    t.mock.timers.enable({apis: ['setTimeout']});
    const reading = f.send(api + op, post(input, operator.headers));
    const signal = await Promise.race([dispatch.promise, reading.then(response => {
      assert.fail('处理器尚未调用便返回 HTTP ' + response.status);
    })]);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(seconds * 1000 - 1);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    const response = await reading;
    assert.equal(response.status, 504);
    assertDeviceResponse(response);
    assert.equal(signal.aborted, true);
    await f.close();
    assert.deepEqual(logs.map(({company, category, status, requests}) => ({company, category, status, requests})), expectedLogs);
  });
}

test('同一设备频繁读取会触发速率限制，其他会话仍可读取', {timeout: 15_000}, async t => {
  const logs = [];
  const f = await fixture(t, {logOverview: record => logs.push(record)});
  const busy = await f.operator('合成频繁读取');
  const other = await f.operator('合成普通读取');
  // At most one window boundary can pass during this test.
  for (let attempt = 0; attempt < 481; attempt++) {
    const result = await f.send(api + 'accounts', post({}, busy.headers));
    if (result.status === 429) {
      assert.equal(f.calls.length, attempt);
      const limited = await f.send(api + 'overview', post(overviewInput, busy.headers));
      assert.equal(limited.status, 429);
      assertDeviceResponse(limited);
      assert.match(limited.headers['retry-after'], /^\d+$/u);
      assert.equal((await f.send(api + 'accounts', post({}, other.headers))).status, 200);
      await f.close();
      assert.deepEqual(logs.map(({company, category, status, requests}) => ({company, category, status, requests})),
        [{company: 'unknown', category: 'rate', status: 429, requests: 1}]);
      return;
    }
    assert.equal(result.status, 200);
  }
  assert.fail('单个设备未触发速率限制');
});
