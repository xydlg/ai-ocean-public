import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {runInNewContext} from 'node:vm';
import {isMarketingReference} from '../src/marketing/identifiers.mjs';
import {serveSimple} from '../src/simple/server.mjs';
import {openSharedAccess} from '../src/simple/shared-center-access.mjs';
import {serveSharedGateway} from '../src/simple/shared-center-gateway.mjs';

const origin = 'https://operators.example.test:44318';
const host = new URL(origin).host;
const localCsrf = '1a'.repeat(32);
const localTag = '"' + 'A'.repeat(43) + '"';
const jsonType = {'Content-Type': 'application/json'};

function client(url, path, {method = 'GET', headers = {}, input, raw} = {}) {
  const bytes = raw ?? (input === undefined ? null : JSON.stringify(input));
  return new Promise((resolve, reject) => {
    const req = request({hostname: '127.0.0.1', port: new URL(url).port, path, method, agent: false,
      headers: {Host: host, ...(method === 'POST' && {Origin: origin, ...jsonType}), ...headers},
      signal: AbortSignal.timeout(5000)}, async res => {
      try {
        const parts = [];
        for await (const chunk of res) parts.push(chunk);
        const text = Buffer.concat(parts).toString('utf8');
        resolve({status: res.statusCode, headers: res.headers, text,
          json: res.headers['content-type']?.startsWith('application/json') && text ? JSON.parse(text) : null});
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(bytes);
  });
}

async function fixture(t, {real = false, ...settings} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'shared-center-test-'));
  let now = Date.UTC(2030, 0, 1);
  let upstream, center, gateway, access, respond;
  const calls = [];
  t.after(async () => {
    try {
      await gateway?.close();
      await center?.close();
      if (upstream?.listening) {
        const closed = new Promise(resolve => upstream.close(resolve));
        upstream.closeAllConnections();
        await closed;
      }
    } finally {
      access?.close();
      await rm(directory, {recursive: true, force: true});
    }
  });
  const accessDirectory = join(directory, 'access');
  access = openSharedAccess(accessDirectory, {now: () => now});
  let upstreamPort;
  if (real) {
    const sources = {
      listAccounts: async () => ({accounts: [], errors: {}}), checkAccess: async () => false,
      captureApi: async () => null, captureBrowser: async () => null, close() {},
    };
    center = await serveSimple({port: 0, directory: join(directory, 'center'), sources, bridgeFactory: () => null,
      closedAdPlatform: {}, ai: {status: async () => ({connected: false}), close() {}},
      preferences: {read: () => ({}), close() {}}});
    upstreamPort = Number(new URL(center.url).port);
  } else {
    respond = (_req, res) => {
      res.writeHead(200, {...jsonType, ETag: localTag});
      res.end(JSON.stringify({anchors: [], accounts: [], csrf: localCsrf}));
    };
    upstream = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({method: req.method, path: req.url, headers: req.headers, body});
      respond(req, res);
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    upstreamPort = upstream.address().port;
  }
  gateway = await serveSharedGateway({directory: accessDirectory, origin, port: 0, upstreamPort, now: () => now, ...settings});
  const get = (path, headers) => client(gateway.url, path, {headers});
  const post = (path, input, headers) => client(gateway.url, path, {method: 'POST', input, headers});
  async function activate() {
    const issued = access.issue('合成操作员');
    const reply = await post('/join/redeem', {token: issued.token});
    assert.equal(reply.status, 200);
    const [setCookie] = reply.headers['set-cookie'];
    return {...issued, setCookie, cookie: setCookie.split(';')[0]};
  }
  async function operator() {
    const grant = await activate();
    const reply = await get('/api/state?view=center', {Cookie: grant.cookie});
    assert.equal(reply.status, 200);
    return {...grant, csrf: reply.json.csrf, etag: reply.headers.etag,
      headers: {Cookie: grant.cookie, 'X-CSRF-Token': reply.json.csrf}};
  }
  return {url: gateway.url, upstreamPort, access, get, post, calls, activate, operator, setTime: time => { now = time; },
    setResponse: fn => { respond = fn; }};
}

test('public landing and the actual fragment script support first activation and reopening in the original browser', async t => {
  const f = await fixture(t);
  const landing = await f.get('/');
  assert.equal(landing.status, 303);
  assert.equal(landing.headers.location, '/join');
  assert.equal((await f.get('/', {'Sec-Fetch-Site': 'cross-site'})).headers.location, '/join');
  const grant = f.access.issue('离线受邀人');
  const page = await f.get('/join', {'Sec-Fetch-Site': 'cross-site'});
  assert.equal(page.status, 200);
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/u);
  assert.doesNotMatch(page.text, /https?:\/\/|离线受邀人/u);
  const script = await f.get(/<script src="([^"]+)"/u.exec(page.text)[1]);
  assert.equal(script.status, 200);
  assert.equal(f.access.list()[0].redeemedAt, null);
  assert.equal((await f.get('/join?invite=' + grant.token)).status, 400);
  assert.equal((await f.get('/api/state')).status, 401);
  assert.equal((await f.get('/app.js')).status, 401);
  assert.equal(f.calls.length, 0);

  async function openShortcut(token, browser) {
    const status = {}, actions = [];
    const location = {hash: '#invite=' + token, replace(path) { actions.push(path); }};
    await runInNewContext(script.text, {location, document: {getElementById: () => status},
      history: {replaceState(_state, _title, path) {
        assert.equal(path, '/join');
        location.hash = '';
        actions.push('cleared');
      }},
      async fetch(path, options) {
        assert.equal(location.hash, '');
        assert.equal(options.credentials, 'same-origin');
        assert.equal(path, '/join/redeem');
        actions.push('exchange');
        const response = await f.post(path, JSON.parse(options.body), {'Sec-Fetch-Site': 'same-origin',
          ...(browser.cookie && {Cookie: browser.cookie})});
        if (response.headers['set-cookie']) {
          [browser.setCookie] = response.headers['set-cookie'];
          browser.cookie = browser.setCookie.split(';')[0];
        }
        return {ok: response.status === 200};
      }});
    return {actions, status: status.textContent};
  }
  const browser = {};
  assert.deepEqual((await openShortcut(grant.token, browser)).actions, ['cleared', 'exchange', '/']);
  assert.match(browser.setCookie, /^__Host-[A-Za-z0-9-]+=[A-Za-z0-9_-]{43};/u);
  for (const part of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Expires=']) assert.ok(browser.setCookie.includes(part));
  assert.doesNotMatch(browser.setCookie, /Domain=/iu);
  const established = browser.cookie;
  assert.deepEqual((await openShortcut(grant.token, browser)).actions, ['cleared', 'exchange', '/']);
  assert.equal(browser.cookie, established);
  const denied = await openShortcut(grant.token, {});
  assert.deepEqual(denied.actions, ['cleared', 'exchange']);
  assert.match(denied.status, /无效/u);
  const other = f.access.issue('另一名合成操作员');
  await openShortcut(other.token, browser);
  assert.equal(browser.cookie, established);
  assert.equal(f.access.list().find(row => row.id === other.id).redeemedAt, null);
  assert.equal(f.calls.length, 0);
});

test('redeem is single use, checks exact host and origin, and reports uniform credential failures', async t => {
  const f = await fixture(t);
  const grant = f.access.issue('临时用户');
  for (const headers of [{Host: 'operators.example.test'}, {Origin: 'https://operators.example.test'},
    {Origin: 'null'}, {'Sec-Fetch-Site': 'cross-site'}, {'Sec-Fetch-Site': 'same-site'}]) {
    assert.equal((await f.post('/join/redeem', {token: grant.token}, headers)).status, 403);
  }
  const withoutOrigin = await new Promise((resolve, reject) => {
    const req = request(f.url + '/join/redeem', {method: 'POST', headers: {Host: host, ...jsonType}},
      res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end(JSON.stringify({token: grant.token}));
  });
  assert.equal(withoutOrigin, 403);
  const pair = await Promise.all([1, 2].map(() => f.post('/join/redeem', {token: grant.token})));
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 401]);
  const failure = pair.find(r => r.status === 401);
  for (const input of [{token: 'x'}, {token: 'B'.repeat(43)}, {token: grant.token, label: '私有'}]) {
    const next = await f.post('/join/redeem', input);
    assert.equal(next.status, failure.status);
    assert.equal(next.text, failure.text);
    assert.equal(next.headers['set-cookie'], undefined);
  }
  const session = pair.find(r => r.status === 200).headers['set-cookie'][0].split(';')[0];
  f.setTime(Date.UTC(2030, 1, 1));
  assert.equal((await f.get('/api/state', {Cookie: session})).status, 401);
  assert.equal(f.calls.length, 0);
});

test('生产地址仅开放无 Cookie 设备接口，拒绝别名、其他端口和非规范主机', async t => {
  const production = 'https://center.example.invalid';
  const invalid = [production + ':44318', 'https://www.center.example.invalid',
    'https://www.center.example.invalid:4443', production + '.', 'https://example.org'];
  for (const origin of invalid) await assert.rejects(fixture(t, {origin}), /生产设备入口/u);
  for (const configured of [undefined, production]) {
    const f = await fixture(t, {origin: configured});
    const site = configured ?? production;
    const headers = {Host: new URL(site).host, Origin: site};
    const grant = f.access.issue('设备操作员');
    for (const path of ['/', '/index.html', '/app.js', '/style.css', '/favicon.ico', '/join', '/join.js', '/api/state']) {
      const anonymous = await f.get(path, headers);
      assert.equal(anonymous.status, 404);
      assert.equal(anonymous.headers.location, undefined);
    }
    const cookieExchange = await f.post('/join/redeem', {token: grant.token}, headers);
    assert.equal(cookieExchange.status, 404);
    assert.equal(cookieExchange.headers['set-cookie'], undefined);
    assert.equal(f.access.list()[0].redeemedAt, null);
    const device = {...headers, Origin: 'null', 'X-AI-Ocean-Client': 'desktop-v1'};
    for (const address of invalid) {
      const rejected = await f.post('/device/redeem', {token: grant.token}, {...device, Host: new URL(address).host});
      assert.equal(rejected.status, 403);
      assert.equal(rejected.headers['set-cookie'], undefined);
    }
    const redeemed = await f.post('/device/redeem', {token: grant.token}, device);
    assert.equal(redeemed.status, 200);
    assert.equal(redeemed.headers['set-cookie'], undefined);
    const cookie = '__Host-ai-ocean-shared=' + redeemed.json.session;
    assert.equal((await f.get('/api/state', {...headers, Cookie: cookie})).status, 404);
    assert.equal((await f.post('/api/anchor', {}, {...headers, Cookie: cookie})).status, 404);
    assert.equal(f.calls.length, 0);
    const state = await f.get('/device/api/state', {...device, Authorization: 'Bearer ' + redeemed.json.session});
    assert.equal(state.status, 200);
    assert.equal(state.headers['access-control-allow-origin'], 'null');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].headers.cookie, undefined);
    assert.equal(f.calls[0].headers.authorization, undefined);
  }
});

test('preserves the center protocol while isolating CSRF, ETags, headers and machine diagnostics', async t => {
  const f = await fixture(t);
  const a = await f.operator(), b = await f.operator();
  assert.notEqual(a.csrf, localCsrf);
  assert.notEqual(a.csrf, b.csrf);
  assert.notEqual(a.etag, localTag);
  assert.notEqual(a.etag, b.etag);
  f.setResponse((req, res) => {
    if (req.headers['if-none-match'] === localTag) { res.writeHead(304, {ETag: localTag}); res.end(); return; }
    res.writeHead(202, {...jsonType, ETag: localTag, 'Set-Cookie': 'upstream=private',
      'WWW-Authenticate': 'synthetic', Location: 'https://fixture.invalid/local', 'X-Debug': 'private'});
    res.end(JSON.stringify({csrf: localCsrf, requestId: 'business-action', accountId: '12345678901234567890',
      issue: 'Bearer fixture-credential', error: '临时路径 /private/tmp/server', access_token: 'private-value',
      collector: {error: 'private diagnostic'}, directory: {errors: {unknown: 'private', orgalpha: 'private diagnostic'}},
      nested: {csrf: 'c'.repeat(64), clientSecret: 'private-value'}, connection: {connected: true, account: 'private-name'}}));
  });
  const before = f.calls.length;
  for (const csrf of [b.csrf, localCsrf, '0'.repeat(64)]) {
    assert.equal((await f.post('/api/accounts', {}, {Cookie: a.cookie, 'X-CSRF-Token': csrf})).status, 403);
  }
  assert.equal(f.calls.length, before);
  const reply = await f.post('/api/aweme-directory/refresh', {company: 'all', requestId: 'fixture'}, {
    ...a.headers, Cookie: 'other=private; ' + a.cookie, Authorization: 'Bearer private-incoming',
    'X-Forwarded-Host': 'untrusted', Forwarded: 'for=fixture', Referer: 'https://fixture.invalid/',
    'X-AI-Ocean-History': 'visible', 'X-Test': 'private',
  });
  assert.equal(reply.status, 202);
  const call = f.calls.at(-1);
  assert.equal(call.headers.host, '127.0.0.1:' + f.upstreamPort);
  assert.equal(call.headers.origin, 'http://127.0.0.1:' + f.upstreamPort);
  assert.equal(call.headers['x-csrf-token'], localCsrf);
  assert.equal(call.headers['x-ai-ocean-history'], 'visible');
  assert.deepEqual(JSON.parse(call.body), {company: 'all', requestId: 'fixture'});
  for (const key of ['authorization', 'cookie', 'x-forwarded-host', 'forwarded', 'referer', 'x-test']) assert.equal(call.headers[key], undefined);
  for (const key of ['www-authenticate', 'set-cookie', 'location', 'x-debug']) assert.equal(reply.headers[key], undefined);
  assert.equal(reply.json.csrf, a.csrf);
  assert.equal(reply.json.accountId, '12345678901234567890');
  assert.equal(reply.json.requestId, 'business-action');
  assert.doesNotMatch(reply.text, /private|fixture-credential/u);
  assert.ok(!reply.text.includes(localCsrf));
  assert.deepEqual(reply.json.nested, {});
  assert.deepEqual(Object.keys(reply.json.directory.errors), ['orgalpha']);
  const conditional = await f.get('/api/state', {Cookie: a.cookie, 'If-None-Match': a.etag});
  assert.equal(conditional.status, 304);
  assert.equal(conditional.headers.etag, a.etag);
  assert.equal(f.calls.at(-1).path, '/api/state?view=center');
  await f.get('/api/state', {Cookie: b.cookie, 'If-None-Match': a.etag});
  assert.equal(f.calls.at(-1).headers['if-none-match'], undefined);
  f.setResponse((_req, res) => {
    res.writeHead(409, jsonType);
    res.end(JSON.stringify({error: '主播版本已变化', csrf: '3'.repeat(64)}));
  });
  const conflict = await f.get('/api/detail?id=fixture', a.headers);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.csrf, undefined);
  assert.equal((await f.post('/api/accounts', {}, a.headers)).status, 409);
  assert.equal(f.calls.at(-1).headers['x-csrf-token'], localCsrf);
  f.access.revoke(a.id);
  const count = f.calls.length;
  assert.equal((await f.get('/api/state', {Cookie: a.cookie, 'If-None-Match': a.etag})).status, 401);
  assert.equal((await f.post('/api/accounts', {}, a.headers)).status, 401);
  assert.equal(f.calls.length, count);
});

test('template references and revisions round-trip through the operator API without treating path segments as host paths', async t => {
  const f = await fixture(t);
  const operator = await f.operator();
  const scope = {id: 'synthetic-anchor', company: 'orgbravo', accountId: '9007199254740993', edition: 'marketing'};
  const templates = [
    {id: 'campaign/opt/live', revision: 'release/var/12'},
    {id: 'marketing/Users/组一', revision: 'review/tmp/rev-2'},
    {id: 'campaign/home/store', revision: 17},
  ];
  for (const row of templates) assert.ok(isMarketingReference(row.id));
  f.setResponse((req, res) => {
    res.writeHead(200, jsonType);
    const data = req.url === '/api/ad-templates' ? {templates} : {operation: JSON.parse(f.calls.at(-1).body)};
    res.end(JSON.stringify({...data, csrf: localCsrf}));
  });
  const list = await f.post('/api/ad-templates', scope, operator.headers);
  assert.deepEqual(list.json.templates, templates);
  for (const [index, template] of list.json.templates.entries()) {
    const input = {...scope, templateId: template.id, templateRevision: template.revision, requestId: 'request-' + index};
    const result = await f.post('/api/ad-stage', input, operator.headers);
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(f.calls.at(-1).body), input);
    assert.deepEqual(result.json.operation, input);
  }
});

test('operator receives actionable closed-ad readback warnings while private paths, URIs and credentials remain hidden', async t => {
  const f = await fixture(t);
  const operator = await f.operator();
  const operations = [
    {status: 'unsafe', error: '独立回读发现广告开启，请按新 ID 核对和清理'},
    {status: 'uncertain', error: '创建结果待核，请按原请求核对'},
    {status: 'cleanup_pending', error: '删除尚待独立回读，父项目还需要核实子单元已清空'},
  ];
  f.setResponse((_req, res) => {
    res.writeHead(200, jsonType);
    res.end(JSON.stringify({anchor: {adCreation: {operations}, browser: {error: 'private diagnostic'},
      notes: ['/opt/private-config', '读取失败 “/Users/fixture/work”', '数据目录：/private/tmp/state',
        'file:///tmp/config', 'https://fixture.invalid/secret', 'Bearer fixture-credential', 'access_token=fixture']}}));
  });
  const response = await f.get('/api/detail?id=fixture', operator.headers);
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.anchor.adCreation.operations, operations);
  assert.ok(response.json.anchor.notes.every(note => note === '［本机信息已隐藏］'));
  assert.doesNotMatch(response.text, /private|fixture/u);
});

test('exact routes and methods admit the operator UI and exclude local configuration', async t => {
  const f = await fixture(t);
  const {headers} = await f.operator();
  const before = f.calls.length;
  for (const path of ['/api/connect', '/api/account', '/api/logout', '/api/token', '/api/login', '/api/unknown']) {
    assert.equal((await f.post(path, {}, headers)).status, 404);
  }
  for (const path of ['/v1/bindings', '/api/%73tate', '//api/state', 'http://localhost/api/state',
    '/other/../api/state', '/api/state/']) assert.equal((await f.get(path, headers)).status, 404);
  assert.equal((await client(f.url, '/api/state', {method: 'DELETE', headers})).status, 405);
  assert.equal((await client(f.url, '/api/state', {method: 'OPTIONS', headers})).status, 405);
  assert.equal((await f.post('/api/accounts', {}, {...headers, Expect: '100-continue'})).status, 417);
  assert.equal((await f.get('/api/state', {...headers, Connection: 'upgrade-only'})).status, 400);
  await assert.rejects(client(f.url, host, {method: 'CONNECT', headers}), {code: 'ECONNRESET'});
  await assert.rejects(f.get('/api/state', {...headers, Connection: 'Upgrade', Upgrade: 'websocket'}), {code: 'ECONNRESET'});
  assert.equal((await f.get('/api/state?view=legacy', headers)).status, 400);
  assert.equal((await f.get('/api/detail?id=one&id=two', headers)).status, 400);
  assert.equal((await f.get('/api/state', {...headers, 'Sec-Fetch-Site': 'same-site'})).status, 403);
  assert.equal((await f.post('/api/mode', {company: 'fixture', accountId: '001'}, headers)).status, 400);
  assert.equal((await f.get('/api/state', {Cookie: headers.Cookie + '; ' + headers.Cookie})).status, 403);
  assert.equal((await f.post('/api/accounts', {}, {...headers, 'Content-Type': 'text/plain'})).status, 415);
  assert.equal((await f.post('/api/accounts', {field: 'x'.repeat(32_768)}, headers)).status, 413);
  assert.equal(f.calls.length, before);
  for (const path of ['health', 'detail?id=a&history=visible', 'history?id=a&before=2', 'session?id=a&sessionId=b',
    'today-live-rooms?company=orgbravo', 'today-live-room-binding?company=orgalpha&roomId=10&date=2030-01-01&generation=g',
    'aweme-directory', 'managed-learning?id=a&company=orgbravo&accountId=10']) {
    assert.equal((await f.get('/api/' + path, headers)).status, 200);
    assert.equal(f.calls.at(-1).path, '/api/' + path);
  }
  for (const path of ['accounts', 'anchor', 'start', 'end', 'first-day-spend', 'confirm-room', 'collect', 'mode',
    'anchor-goals', 'aweme-directory/refresh', 'ad-templates', 'ad-stage', 'ad-create', 'ad-reconcile', 'ad-cleanup',
    'managed-learning?id=a&company=orgbravo&accountId=10']) {
    assert.equal((await f.post('/api/' + path, {id: 'fixture'}, headers)).status, 200);
    assert.equal(f.calls.at(-1).path, '/api/' + path);
  }
});

test('revocation during upload prevents write dispatch and revocation during a read suppresses its result', async t => {
  const f = await fixture(t, {maxConcurrent: 1});
  const a = await f.operator();
  const seen = f.calls.length;
  const slow = request(f.url + '/api/accounts', {method: 'POST', agent: false,
    headers: {...a.headers, Host: host, Origin: origin, ...jsonType}, signal: AbortSignal.timeout(5000)});
  const replied = once(slow, 'response');
  slow.write('{');
  for (let n = 0; ; n++) {
    if ((await f.get('/join')).status === 503) break;
    assert.ok(n < 30, 'pending upload occupies a bounded slot');
    await delay(5);
  }
  f.access.revoke(a.id);
  slow.end('}');
  const [rejection] = await replied;
  rejection.resume();
  assert.equal(rejection.statusCode, 401);
  assert.equal(f.calls.length, seen);
  const b = await f.operator();
  const arrived = Promise.withResolvers();
  f.setResponse((_req, res) => arrived.resolve(res));
  const pending = f.get('/api/detail?id=fixture', b.headers);
  const upstream = await arrived.promise;
  f.access.revoke(b.id);
  upstream.writeHead(200, jsonType);
  upstream.end('{"privateBusiness":"withheld"}');
  const reply = await pending;
  assert.equal(reply.status, 401);
  assert.doesNotMatch(reply.text, /withheld/u);
});

test('failure, redirects, oversize replies and an upstream timeout do not replay a write', async t => {
  const f = await fixture(t, {timeoutMs: 250});
  const a = await f.operator();
  for (const [status, respond] of [
    [502, (_req, res) => res.destroy()],
    [502, (_req, res) => { res.writeHead(302, {Location: 'https://fixture.invalid/private'}); res.end(); }],
    [503, (_req, res) => { res.writeHead(503, jsonType); res.end('{"error":"private"}'); }],
    [502, (_req, res) => { res.writeHead(200, {...jsonType, 'Content-Length': 32 * 1024 * 1024}); res.flushHeaders(); }],
    [504, () => {}],
  ]) {
    f.setResponse(respond);
    const previous = f.calls.length;
    const reply = await f.post('/api/ad-create', {id: 'fixture', requestId: 'same-operation'}, a.headers);
    assert.equal(reply.status, status);
    assert.equal(f.calls.length, previous + 1);
    assert.doesNotMatch(reply.text, /private|127\.0\.0\.1|ECONN/u);
    assert.equal(reply.headers.location, undefined);
  }
});

test('authorized browser protocol works against the real 1.01 center with synthetic, disconnected sources', async t => {
  const f = await fixture(t, {real: true});
  const a = await f.operator();
  const page = await f.get('/', a.headers);
  assert.equal(page.status, 200);
  assert.match(page.text, /主播消耗中台/u);
  for (const path of ['/index.html', '/app.js', '/style.css']) assert.equal((await f.get(path, a.headers)).status, 200);
  assert.equal((await f.get('/favicon.ico', a.headers)).status, 204);
  const updated = await f.post('/api/anchor', {name: '合成主播', accounts: []}, a.headers);
  assert.equal(updated.status, 200, updated.text);
  const anchor = updated.json.anchors.find(row => row.name === '合成主播');
  assert.ok(anchor);
  const hostState = await client('http://127.0.0.1:' + f.upstreamPort, '/api/state?view=center',
    {headers: {Host: '127.0.0.1:' + f.upstreamPort}});
  assert.equal(hostState.json.anchors[0].id, anchor.id);
  assert.notEqual(updated.json.csrf, hostState.json.csrf);
  const refreshed = await f.get('/api/state?view=center&history=visible', a.headers);
  assert.equal(refreshed.json.anchors[0].id, anchor.id);
  assert.equal((await f.get('/api/state?view=center&history=visible',
    {...a.headers, 'If-None-Match': refreshed.headers.etag})).status, 304);
  assert.equal((await f.get('/api/detail?id=' + anchor.id, a.headers)).json.anchor.id, anchor.id);
});

test('configuration accepts only an exact HTTPS origin, numeric loopback ports and an absolute private directory', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'shared-gateway-config-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  for (const options of [{origin: 'http://fixture.invalid'}, {origin: origin + '/'}, {origin: origin + '/center'},
    {origin: 'https://user@fixture.invalid'}, {port: '0'}, {port: '65536'}, {upstreamPort: 'fixture.invalid:80'},
    {port: 65431, upstreamPort: 65431}, {directory: 'relative/path'}]) {
    await assert.rejects(serveSharedGateway({directory, origin, port: 0, upstreamPort: 65431, ...options})
      .then(gateway => gateway.close()));
  }
});
