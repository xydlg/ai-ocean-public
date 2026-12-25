import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openSharedAccess} from '../src/simple/shared-center-access.mjs';
import {serveSharedGateway} from '../src/simple/shared-center-gateway.mjs';

const origin = 'https://center.example.invalid';
const device = {Origin: 'null', 'X-AI-Ocean-Client': 'desktop-v1'};
const jsonType = {'Content-Type': 'application/json'};
const localCsrf = '1a'.repeat(32);
const localTag = '"' + 'A'.repeat(43) + '"';
const redeemPath = '/device/redeem';
const statePath = '/device/api/state?view=center';
const writePath = '/device/api/anchor';

function call(port, path, {method = 'GET', headers = {}, body, stream} = {}) {
  return new Promise((resolve, reject) => {
    const req = request({hostname: '127.0.0.1', port, path, method, agent: false,
      signal: AbortSignal.timeout(5000), headers: {Host: new URL(origin).host, ...headers}}, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        if (!req.writableEnded) req.end();
        resolve({status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8')});
      } catch (error) { reject(error); }
    });
    req.once('error', reject);
    if (stream) stream(req);
    else req.end(body);
  });
}

async function fixture(t, settings = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'shared-device-test-'));
  const access = openSharedAccess(directory);
  const forwarded = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    forwarded.push({method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString()});
    if (req.headers['if-none-match'] === localTag) {
      res.writeHead(304, {ETag: localTag});
      res.end();
      return;
    }
    res.writeHead(200, {...jsonType, ETag: localTag});
    res.end(JSON.stringify({anchors: [], csrf: localCsrf}));
  });
  let gateway;
  t.after(async () => {
    try { await gateway?.close(); }
    finally {
      if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
      access.close();
      await rm(directory, {recursive: true, force: true});
    }
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  gateway = await serveSharedGateway({directory, origin, port: 0, upstreamPort: upstream.address().port, ...settings});
  const port = Number(new URL(gateway.url).port);
  return {access, forwarded, call: (path, options) => call(port, path, options)};
}

const list = (headers, key) => (headers[key] ?? '').toLowerCase().split(',').map(item => item.trim());
const denied = response => assert.ok(response.status >= 400 && response.status < 500, 'HTTP ' + response.status);

function deviceResponse({headers}) {
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['access-control-allow-origin'], 'null');
  assert.ok(list(headers, 'vary').includes('origin'));
  assert.equal(headers['access-control-allow-credentials'], undefined);
  assert.equal(headers['set-cookie'], undefined);
}

const post = (headers, input) => ({method: 'POST', headers: {...jsonType, ...headers}, body: JSON.stringify(input)});
const preflight = (method, requested, headers = {}) => ({method: 'OPTIONS', headers: {
  Origin: 'null', 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': requested, ...headers,
}});

test('设备邀请单次兑换、业务读写、条件读取和撤销共用同一授权账本', async t => {
  const f = await fixture(t);
  const grant = f.access.issue('离线设备');
  const redeem = () => f.call(redeemPath, post(device, {token: grant.token}));
  const activated = await redeem();
  assert.equal(activated.status, 200);
  deviceResponse(activated);
  const {session, expiresAt} = JSON.parse(activated.text);
  assert.match(session, /^[A-Za-z0-9_-]{43}$/u);
  assert.ok(session !== grant.token);
  assert.equal(expiresAt, f.access.list().find(row => row.id === grant.id).sessionExpiresAt);
  const replay = await redeem();
  denied(replay);
  deviceResponse(replay);
  assert.equal(f.forwarded.length, 0);

  const headers = {...device, Authorization: 'Bearer ' + session};
  const state = await f.call(statePath, {headers});
  assert.equal(state.status, 200);
  deviceResponse(state);
  assert.ok(list(state.headers, 'access-control-expose-headers').includes('etag'));
  assert.ok(state.headers.etag && state.headers.etag !== localTag);
  const {csrf} = JSON.parse(state.text);
  assert.ok(csrf && csrf !== localCsrf);
  assert.equal(f.forwarded[0].path, '/api/state?view=center');
  assert.equal(f.forwarded[0].headers.authorization, undefined);
  assert.equal(f.forwarded[0].headers.cookie, undefined);

  const cached = await f.call(statePath, {headers: {...headers, 'If-None-Match': state.headers.etag}});
  assert.equal(cached.status, 304);
  deviceResponse(cached);
  assert.equal(cached.headers.etag, state.headers.etag);
  const input = {id: 'synthetic', name: '本地设备测试'};
  const missingCsrf = await f.call(writePath, post(headers, input));
  denied(missingCsrf);
  deviceResponse(missingCsrf);
  assert.equal(f.forwarded.length, 2);
  const write = await f.call(writePath, post({...headers, 'X-CSRF-Token': csrf}, input));
  assert.equal(write.status, 200);
  deviceResponse(write);
  assert.equal(f.forwarded[2].method, 'POST');
  assert.equal(f.forwarded[2].path, '/api/anchor');
  assert.equal(f.forwarded[2].headers['x-csrf-token'], localCsrf);
  assert.deepEqual(JSON.parse(f.forwarded[2].body), input);

  assert.equal(f.access.revoke(grant.id), true);
  const revoked = await f.call(statePath, {headers});
  denied(revoked);
  deviceResponse(revoked);
  assert.equal(f.forwarded.length, 3);
});

test('设备预检按实际路由、方法和请求头校验，无须发送会话', async t => {
  const f = await fixture(t);
  for (const [path, method, requested] of [
    [redeemPath, 'POST', 'content-type, x-ai-ocean-client'],
    [statePath, 'GET', 'authorization, if-none-match, x-ai-ocean-client'],
    [writePath, 'POST', 'authorization, content-type, x-ai-ocean-client, x-ai-ocean-history, x-csrf-token'],
  ]) {
    const result = await f.call(path, preflight(method, requested));
    assert.equal(result.status, 204);
    deviceResponse(result);
    assert.ok(list(result.headers, 'access-control-allow-methods').includes(method.toLowerCase()));
    for (const field of requested.split(', ')) assert.ok(list(result.headers, 'access-control-allow-headers').includes(field));
  }
  for (const [path, options] of [
    [redeemPath, preflight('GET', 'x-ai-ocean-client')],
    [statePath, preflight('PUT', 'authorization, x-ai-ocean-client')],
    [statePath, preflight('GET', 'authorization, x-ai-ocean-client, x-unrelated')],
    [statePath, preflight('GET', 'authorization, x-ai-ocean-client', {Origin: 'https://elsewhere.example.invalid'})],
    ['/device/index.html', preflight('GET', 'authorization, x-ai-ocean-client')],
  ]) denied(await f.call(path, options));
  assert.equal(f.forwarded.length, 0);
});

test('拒绝普通页面、缺失或重复身份头、混淆路径和过大的兑换请求', async t => {
  const f = await fixture(t);
  const grant = f.access.issue('输入校验');
  for (const headers of [
    {Origin: 'null'}, {'X-AI-Ocean-Client': 'desktop-v1'}, {...device, 'X-AI-Ocean-Client': 'desktop-v2'},
    {...device, Origin: 'https://elsewhere.example.invalid'}, {...device, Origin: origin}, {...device, Cookie: 'test=1'},
    {...device, 'X-AI-Ocean-Client': ['desktop-v1', 'desktop-v1']},
  ]) {
    const result = await f.call(redeemPath, post(headers, {token: grant.token}));
    denied(result);
    if (headers.Origin !== 'null') assert.equal(result.headers['access-control-allow-origin'], undefined);
  }
  const oversized = await f.call(redeemPath, post(device, {token: 'A'.repeat(65_536)}));
  denied(oversized);
  deviceResponse(oversized);
  assert.equal(f.access.list().find(row => row.id === grant.id).redeemedAt, null);
  const {session} = f.access.redeem(grant.token);
  const bearer = 'Bearer ' + session;
  for (const headers of [
    device, {...device, Authorization: session}, {...device, Authorization: 'Bearer short'},
    {...device, Authorization: [bearer, bearer]}, {...device, Authorization: bearer, Cookie: 'session=test'},
    {...device, Cookie: '__Host-ai-ocean-shared=' + session},
  ]) denied(await f.call(statePath, {headers}));
  for (const path of ['/device//api/state', '/device/api/../api/state', '/device/api%2Fstate',
    '/device/redeem?view=center', '/device/api/state?view=center&view=center', '/device/api/connect', '/device/app.js']) {
    denied(await f.call(path, {headers: {...device, Authorization: bearer}}));
  }
  assert.equal(f.forwarded.length, 0);
});

test('分块超限或网关等候请求体超时后，同一个邀请仍可兑换', async t => {
  const f = await fixture(t, {timeoutMs: 500});
  const grant = f.access.issue('分块上传');
  const body = JSON.stringify({token: grant.token});
  const chunked = {method: 'POST', headers: {...device, ...jsonType, 'Transfer-Encoding': 'chunked'}};
  const tooLarge = await f.call(redeemPath, {...chunked, stream(req) {
    req.write(body);
    req.end(' '.repeat(512));
  }});
  assert.equal(tooLarge.status, 413);
  deviceResponse(tooLarge);
  // Deliver valid JSON, but withhold the terminating HTTP chunk until the gateway replies.
  const timeout = await f.call(redeemPath, {...chunked, stream(req) { req.write(body); }});
  assert.equal(timeout.status, 504);
  deviceResponse(timeout);
  assert.equal(f.access.list().find(row => row.id === grant.id).redeemedAt, null);
  const retry = await f.call(redeemPath, post(device, {token: grant.token}));
  assert.equal(retry.status, 200);
  deviceResponse(retry);
  assert.equal(f.forwarded.length, 0);
});
