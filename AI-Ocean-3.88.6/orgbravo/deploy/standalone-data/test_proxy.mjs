import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {request} from 'node:https';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {getCACertificates, setDefaultCACertificates} from 'node:tls';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {serveDataGateway} from '../../src/distribution/gateway.mjs';
import {createDataReads} from '../../src/distribution/reads.mjs';
import {createOrderReads} from '../../src/distribution/orders.mjs';
import {serveSharedGateway} from '../../src/simple/shared-center-gateway.mjs';
import {openSharedAccess} from '../../src/simple/shared-center-access.mjs';

const loopback = '127.0.0.1';
const host = 'center.example.invalid';
const mount = '/ai-ocean-data/device/';
const headers = {Origin: 'null', 'X-AI-Ocean-Client': 'desktop-v1', 'Content-Type': 'application/json'};

async function randomPort() {
  const server = createServer().listen(0, loopback);
  await once(server, 'listening');
  const {port} = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function rawCall(port, ca, path, {method = 'POST', extra = {}, body = '{}'} = {}) {
  return new Promise((resolve, reject) => {
    const req = request({hostname: loopback, port, ca, path, method, servername: host,
      signal: AbortSignal.timeout(4000),
      headers: {...headers, Host: `${loopback}:${port}`, 'Content-Length': Buffer.byteLength(body), ...extra}}, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString()});
      } catch (error) { reject(error); }
    });
    req.once('error', reject);
    req.end(body);
  });
}

async function prepareProxy(root, port, snippet) {
  const nginx = process.env.NGINX_BIN ?? 'nginx';
  // Node fetch uses loopback. Raw requests verify the production hostname against the local certificate.
  await writeFile(join(root, 'cert.conf'),
    '[req]\ndistinguished_name = subject\n[subject]\n[ext]\nsubjectAltName = IP:127.0.0.1,DNS:' + host + '\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'cert.conf',
    '-extensions', 'ext', '-subj', '/CN=127.0.0.1', '-keyout', 'key.pem', '-out', 'cert.pem'], {cwd: root, stdio: 'ignore'});
  const ca = await readFile(join(root, 'cert.pem'), 'utf8');
  const location = join(root, 'location.conf');
  await writeFile(location, snippet);
  await writeFile(join(root, 'nginx.conf'), `
daemon off;
master_process off;
pid nginx.pid;
error_log error.log info;
events {}
http {
    access_log access.log;
    server {
        listen 127.0.0.1:${port} ssl;
        server_name ${host};
        ssl_certificate cert.pem;
        ssl_certificate_key key.pem;
        include location.conf;
        location = /synthetic-site { return 200 'synthetic site'; }
        location / { return 404; }
    }
}
`);
  const flags = ['-p', root + '/', '-c', 'nginx.conf', '-e', '/dev/null'];
  execFileSync(nginx, [...flags, '-t']);
  return {nginx, flags, ca, location};
}

test('TLS proxy exposes only standalone data routes and preserves Node fetch device requests', {timeout: 20000}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ai-ocean-data-proxy-')));
  const directory = join(root, 'access');
  const access = openSharedAccess(directory);
  const grant = access.issue('Synthetic proxy validation');
  const calls = [];
  let gateway, processHandle, stopped;
  t.after(async () => {
    try {
      if (processHandle) {
        processHandle.kill('SIGTERM');
        await stopped;
      }
      await gateway?.close();
    } finally {
      access.close();
      await rm(root, {recursive: true, force: true});
    }
  });
  gateway = await serveDataGateway({directory, port: 0, reads: {
    handle(op, body) { calls.push(op); return {op, body}; }, close() {},
  }, orders: {
    handle({queries}) { calls.push('orders'); return {asOf: 1700000000000, partial: false, rows: queries}; }, close() {},
  }});
  const port = await randomPort();

  // The fixture uses a numeric loopback URL and ephemeral ports. Keep the real upstream Host.
  const snippet = await readFile(new URL('./nginx-device-location.conf.example', import.meta.url), 'utf8');
  const upstreamPort = new URL(gateway.url).port;
  const {nginx, flags, ca, location} = await prepareProxy(root, port, snippet);
  const defaultCas = getCACertificates('default');
  setDefaultCACertificates([...defaultCas, ca]);
  t.after(() => setDefaultCACertificates(defaultCas));

  await writeFile(location, snippet.replace('$server_port != 443', `$server_port != ${port}`)
    .replace('center[.]example[.]invalid(:443)?', `127[.]0[.]0[.]1:${port}`).replace('127.0.0.1:4321', `127.0.0.1:${upstreamPort}`));
  processHandle = spawn(nginx, flags, {stdio: 'ignore'});
  stopped = new Promise(resolve => {
    processHandle.once('exit', resolve);
    processHandle.once('error', resolve);
  });
  const raw = (path, options) => rawCall(port, ca, path, options);
  let baseline;
  for (let i = 0; i < 30; i++) {
    try { baseline = await raw('/synthetic-site'); break; }
    catch (error) {
      if (error.code !== 'ECONNREFUSED' || processHandle.exitCode !== null) throw error;
      await delay(30);
    }
  }
  assert.equal(baseline?.status, 200);

  const post = (path, body, extra) => fetch(`https://${loopback}:${port}${mount}${path}`, {method: 'POST',
    headers: {...headers, ...extra}, body: JSON.stringify(body), signal: AbortSignal.timeout(4000)});
  const anonymous = await post('api/session', {});
  assert.equal(anonymous.status, 401);
  await anonymous.text();
  const redeem = await post('redeem', {token: grant.token}, {'X-Synthetic-Private': 'strip-this-request-header'});
  assert.equal(redeem.status, 200);
  assert.equal(redeem.headers.get('cache-control'), 'no-store');
  const {session} = await redeem.json();
  const bearer = {Authorization: `Bearer ${session}`};

  const authorized = await post('api/session', {}, bearer);
  assert.equal(authorized.status, 200);
  assert.deepEqual(await authorized.json(), {ok: true});
  assert.deepEqual(calls, []);

  const scope = {company: 'orgalpha', accountId: '123'};
  for (const [op, body] of Object.entries({accounts: {}, access: scope, report: scope, rooms: scope,
    today: {accounts: [scope]}, 'company-today': {company: scope.company, accounts: [scope]},
    overview: {company: scope.company, accounts: [scope]}, directory: {accounts: [scope]}, orders: {queries: []}})) {
    const response = await post('api/' + op, body, bearer);
    assert.equal(response.status, 200, op);
    assert.deepEqual(await response.json(), op === 'orders' ? {asOf: 1700000000000, partial: false, rows: []} : {op, body});
  }
  assert.equal(calls.length, 9);

  for (const [path, options, status] of [
    [mount + 'api/session', {method: 'GET', body: ''}, 405],
    [mount + 'api/session', {method: 'OPTIONS', body: ''}, 405],
    [mount + 'api/session', {extra: {...bearer, Cookie: 'synthetic-cookie=private-input'}}, 403],
    [mount + 'api/session', {extra: {...bearer, 'Content-Encoding': 'gzip'}}, 415],
    [mount + 'api/session', {extra: {...bearer, Connection: 'Origin'}}, 400],
    [mount + 'api/session', {extra: {...bearer, Host: 'example.invalid'}}, 421],
    [mount + 'api/session', {extra: {...bearer, Origin: ['null', 'null']}}, 403],
    [mount + 'api/session', {extra: bearer, body: JSON.stringify('x'.repeat(512 * 1024 - 1))}, 413],
    [mount + 'api/session', {extra: bearer, body: JSON.stringify('x'.repeat(512 * 1024 - 2))}, 400],
    [mount + 'api/session?synthetic-query-marker', {extra: bearer}, 404],
    [mount + 'api/personal-model', {extra: bearer}, 404],
    [mount + 'api/anchor', {extra: bearer}, 404],
    [mount + 'api/%73ession', {extra: bearer}, 404],
    [mount + '../other', {extra: bearer}, 404],
    [mount + '/api/session', {extra: bearer}, 404],
    [mount, {extra: bearer}, 404],
    [mount.slice(0, -1), {extra: bearer}, 404],
  ]) assert.equal((await raw(path, options)).status, status, path);
  assert.equal(calls.length, 9);

  assert.equal(access.revoke(grant.id), true);
  assert.equal((await raw(mount + 'api/session', {extra: bearer})).status, 401);
  assert.equal((await raw('/synthetic-site')).status, baseline.status);
  const logs = await Promise.all(['access.log', 'error.log'].map(name => readFile(join(root, name), 'utf8')));
  for (const log of logs) {
    assert.ok(!log.includes(mount) && !log.includes(session) && !log.includes(grant.token));
  }
});

test('共享和独立设备入口使用同一生产主机，分别验证 Host、邀请与撤权', {timeout: 20000}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ai-ocean-devices-')));
  const shared = join(root, 'shared');
  const data = join(root, 'standalone');
  const sharedAccess = openSharedAccess(shared);
  const dataAccess = openSharedAccess(data);
  let proxy, sharedGateway, dataGateway;
  t.after(async () => {
    if (proxy?.pid && proxy.exitCode === null && !proxy.signalCode) {
      const stopped = once(proxy, 'exit');
      proxy.kill('SIGTERM');
      await stopped;
    }
    await Promise.all([sharedGateway?.close(), dataGateway?.close()]);
    sharedAccess.close();
    dataAccess.close();
    await rm(root, {recursive: true, force: true});
  });
  sharedGateway = await serveSharedGateway({directory: shared, port: 0, upstreamPort: await randomPort()});
  const previous = process.env.AI_OCEAN_COLLECTOR_REPORT_FILE;
  process.env.AI_OCEAN_COLLECTOR_REPORT_FILE = join(root, 'report.env');
  try {
    dataGateway = await serveDataGateway({directory: data, port: 0, reads: createDataReads(),
      orders: createOrderReads({tokenFile: join(root, 'orders.token')})});
  } finally {
    if (previous === undefined) delete process.env.AI_OCEAN_COLLECTOR_REPORT_FILE;
    else process.env.AI_OCEAN_COLLECTOR_REPORT_FILE = previous;
  }
  const port = await randomPort();
  const locations = [];
  for (const [folder, upstream, gateway] of [['shared-center', 44319, sharedGateway], ['standalone-data', 4321, dataGateway]]) {
    const snippet = await readFile(new URL('../' + folder + '/nginx-device-location.conf.example', import.meta.url), 'utf8');
    locations.push(snippet.replace('$server_port != 443', '$server_port != ' + port)
      .replace('http://127.0.0.1:' + upstream + '/', gateway.url + '/'));
  }
  const {nginx, flags, ca} = await prepareProxy(root, port, locations.join('\n'));
  proxy = spawn(nginx, flags, {stdio: 'ignore'});
  const share = '/ai-ocean-share/device/';
  const call = (path, options = {}) => rawCall(port, ca, path, {...options, extra: {Host: host, ...options.extra}});
  for (let attempt = 0; ; attempt++) {
    try { assert.equal((await call('/join/redeem')).status, 404); break; }
    catch (error) {
      if (error.code !== 'ECONNREFUSED' || attempt === 30 || proxy.exitCode !== null) throw error;
      await delay(30);
    }
  }
  for (const [prefix, access] of [[share, sharedAccess], [mount, dataAccess]]) {
    const grant = access.issue('本机验收');
    const body = JSON.stringify({token: grant.token});
    for (const Host of ['www.' + host, host + '.', host + ':4443', host.toUpperCase(), 'example.org']) {
      assert.equal((await call(prefix + 'redeem', {body, extra: {Host}})).status, 421);
    }
    const result = await call(prefix + 'redeem', {body, extra: prefix === share ? {Cookie: 'test=1'} : {}});
    assert.equal(result.status, 200);
    assert.equal(result.headers['set-cookie'], undefined);
    assert.equal(result.headers['access-control-allow-origin'], 'null');
    assert.equal((await call(prefix + 'redeem', {body})).status, 401);
    const {session} = JSON.parse(result.text);
    assert.equal(access.authorize(session).id, grant.id);
    const extra = {Authorization: 'Bearer ' + session};
    const state = () => call(share + 'api/state', {method: 'GET', body: '', extra});
    const check = () => call(mount + 'api/session', {extra});
    if (prefix === share) assert.equal((await check()).status, 401);
    else {
      assert.equal((await state()).status, 401);
      assert.equal((await check()).status, 200);
    }
    assert.equal(access.revoke(grant.id), true);
    assert.equal((await (prefix === share ? state() : check())).status, 401);
  }
});
