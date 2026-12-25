import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {createHash, createHmac, generateKeyPairSync, randomBytes, sign} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {request as http} from 'node:http';
import {request as https} from 'node:https';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual, promisify} from 'node:util';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {spiPath, orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const deploy = new URL('../deploy/orgbravo-v2/', import.meta.url);
const example = name => readFile(new URL(name, deploy), 'utf8');
const nginx = process.env.NGINX_BIN;
const host = 'orgbravo.invalid';
const prefix = '/orgbravo/v2';
const callback = prefix + spiPath;
const state = prefix + '/api/state';
const control = prefix + '/api/control';
const {accountId, host: {roomId}} = demoAccounts[0];
const now = () => Date.parse('2026-12-11T12:00:00+08:00');

const templateFile = fileURLToPath(new URL('nginx-location.conf.example', deploy));
const renderGateway = (role, file = templateFile) => promisify(execFile)('python3',
  [fileURLToPath(new URL('ops/render-gateway.py', deploy)), file, role]);

test('企业乙生产网关仅接受正式域名并直连本机中心', async t => {
  const {stdout} = await renderGateway('production');
  assert.ok(stdout.includes('if ($host != center.example.invalid) { return 404; }'));
  assert.deepEqual(stdout.match(/proxy_pass\s+[^;]+;/gu), ['proxy_pass http://127.0.0.1:4338/;']);
  for (const mode of ['compatibility', 'rollback']) await assert.rejects(renderGateway(mode), {code: 2});
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-route-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const file = join(directory, 'location.conf');
  await writeFile(file, stdout.replace('http://127.0.0.1:4338/', 'https://other.invalid/'));
  await assert.rejects(renderGateway('production', file), /只允许转发到本机中心/u);
});

test('企业乙中心部署默认无设备和订阅任务，订单凭据安装后再校验配置', async () => {
  const config = JSON.parse(await example('config.json.example'));
  assert.ok(isDeepStrictEqual(config, {directory: '/var/lib/ai-ocean-orgbravo-v2', port: 4338, intervalMs: 1000,
    devices: [], spiTasks: []}), '部署示例须保留空设备和空订阅配置');
  const unit = await example('ai-ocean-orgbravo-v2.service');
  const check = 'ExecStartPre=/opt/ai-ocean-orgbravo-v2/runtime/v24.24.0/bin/node src/orgbravo/server.mjs --check-config ' +
    '/etc/ai-ocean-orgbravo-v2/config.json';
  assert.ok(unit.split('\n').includes(check));
  const dropIn = await example('ai-ocean-orgbravo-v2.service.d/10-orgbravo.conf.example');
  assert.ok(isDeepStrictEqual(dropIn.split('\n'), [
    '[Service]',
    'LoadCredential=orgbravo-orders.token:/etc/ads-daily/orgbravo-orders.token',
    'ReadOnlyPaths=/etc/ai-ocean-orgbravo-v2',
    'RuntimeDirectory=ai-ocean-orgbravo-v2',
    'RuntimeDirectoryMode=0700',
    'ExecStartPre=',
    'ExecStartPre=/usr/bin/install -m 0400 %d/orgbravo-orders.token %t/ai-ocean-orgbravo-v2/orders.token',
    check, 'MemoryHigh=512M', 'MemoryMax=768M', 'TasksMax=64', 'RestartSec=15s', '',
  ]), 'systemd 凭据交付和资源限制与预期不符');
  const location = await example('nginx-location.conf.example');
  assert.ok(!location.includes('$host'), '生产主机名限制应由部署时单独配置');
  for (const directive of ['proxy_read_timeout 105s;', 'proxy_next_upstream off;', 'proxy_next_upstream_tries 1;',
    'proxy_ignore_client_abort off;', 'proxy_pass http://127.0.0.1:4338/;', 'proxy_set_header Host 127.0.0.1:4338;']) {
    assert.ok(location.split('\n').some(line => line.trim() === directive), directive);
  }
});

function tlsIdentity() {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  function der(tag, ...fields) {
    const body = Buffer.concat(fields);
    const n = body.length;
    const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
    return Buffer.concat([Buffer.from([tag, ...size]), body]);
  }
  const seq = (...fields) => der(0x30, ...fields);
  const oid = value => der(6, Buffer.from(value, 'hex'));
  const time = offset => der(0x18, Buffer.from(new Date(Date.now() + offset).toISOString()
    .slice(0, 19).replace(/[-T:]/gu, '') + 'Z'));
  const name = seq(der(0x31, seq(oid('550403'), der(12, Buffer.from(host)))));
  const algorithm = seq(oid('2a8648ce3d040302'));
  const san = seq(oid('551d11'), der(4, seq(der(0x82, Buffer.from(host)))));
  const data = seq(der(0xa0, der(2, Buffer.from([2]))), der(2, Buffer.from([1])), algorithm, name,
    seq(time(-60_000), time(3_600_000)), name, publicKey.export({format: 'der', type: 'spki'}), der(0xa3, seq(san)));
  const cert = seq(data, algorithm, der(3, Buffer.from([0]), sign('sha256', data, privateKey)));
  return {cert: '-----BEGIN CERTIFICATE-----\n' + cert.toString('base64').match(/.{1,64}/gu).join('\n') +
    '\n-----END CERTIFICATE-----\n', key: privateKey.export({type: 'pkcs8', format: 'pem'})};
}

async function localPorts() {
  const sockets = [createServer(), createServer()];
  try {
    for (const socket of sockets) {
      socket.listen(0, '127.0.0.1');
      await once(socket, 'listening');
    }
    return sockets.map(socket => socket.address().port);
  } finally {
    await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
  }
}

async function gateway(directory, centerUrl, cleanup) {
  assert.ok(isAbsolute(nginx));
  const {key, cert} = tlsIdentity();
  const save = (name, value) => writeFile(join(directory, name), value, {mode: 0o600, flag: 'wx'});
  await save('test.key', key);
  await save('test.crt', cert);
  const {stdout: template} = await renderGateway('production');
  const location = template.replaceAll('127.0.0.1:4338', new URL(centerUrl).host)
    .replace('center.example.invalid', host);
  const [tlsPort, clearPort] = await localPorts();
  await save('nginx.conf', `
daemon off;
master_process off;
pid nginx.pid;
error_log stderr crit;
events { worker_connections 64; }
http {
  access_log off;
  server {
    listen 127.0.0.1:${tlsPort} ssl;
    listen 127.0.0.1:${clearPort};
    server_name ${host};
    ssl_certificate test.crt;
    ssl_certificate_key test.key;
    auth_request /shared-auth;
    proxy_set_header Authorization "";
    add_header X-Upstream-Status $upstream_status always;
    location = /shared-auth { internal; return 403; }
    location = /orgbravo/api/state { return 204; }
    location = /orgbravo/v20/api/state { return 204; }
    location / { return 404; }
    ${location}
  }
}
`);
  const args = ['-p', directory + '/', '-e', 'stderr', '-c', 'nginx.conf'];
  const options = {cwd: directory, env: {HOME: directory, TMPDIR: directory, OPENSSL_CONF: '/dev/null'}};
  await promisify(execFile)(nginx, [...args, '-t'], {...options, timeout: 5_000});
  const child = spawn(nginx, args, {...options, stdio: 'ignore'});
  await once(child, 'spawn');
  const exited = once(child, 'exit');
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
    try { assert.deepEqual(await exited, [0, null]); }
    finally { clearTimeout(force); }
  });
  const until = Date.now() + 5_000;
  for (;;) {
    assert.ok(child.exitCode === null && child.signalCode === null && Date.now() < until, '离线 Nginx 未正常启动');
    const pid = await readFile(join(directory, 'nginx.pid'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (pid.trim() === String(child.pid)) break;
    await delay(10);
  }

  return async function send(path, {method, headers, body, secure}) {
    const request = secure ? https : http;
    const response = await new Promise((resolve, reject) => {
      const req = request({hostname: '127.0.0.1', port: secure ? tlsPort : clearPort, path, method,
        agent: false, signal: AbortSignal.timeout(4_000), headers: {Host: host, ...headers},
        ...(secure && {ca: cert, servername: host, rejectUnauthorized: true})}, resolve);
      req.on('error', reject);
      req.end(body);
    });
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    return {status: response.statusCode, headers: response.headers, text, json: () => JSON.parse(text)};
  };
}

test('企业乙专用网关在同域 HTTPS 下隔离中心和订阅回调', {
  skip: nginx === undefined && '使用 NGINX_BIN 指定离线 Nginx', timeout: 30_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-deploy-'));
  const cleanup = [() => rm(directory, {recursive: true, force: true})];
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) {
      try { await close(); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, '企业乙网关测试清理失败');
  });
  const sources = await startDemoSources({now, openedAt: now() - 60_000});
  cleanup.push(sources.close);
  const devices = [];
  function device(id, controlAccountIds) {
    const token = randomBytes(32).toString('base64url');
    devices.push({id, tokenHash: createHash('sha256').update(token).digest('hex'), accountIds: [accountId],
      controlAccountIds, expiresAt: now() + 60_000});
    return {Authorization: 'Bearer ' + token};
  }
  const viewer = device('viewer', []);
  const operator = device('operator', [accountId]);
  const task = {id: '999800000000000001', service: 'status.project.realtime',
    secret: randomBytes(32).toString('hex'), accountIds: [accountId]};
  const center = await startCenter({directory: join(directory, 'center'), devices, ocean: sources.ocean,
    collectionAccountIds: [accountId],
    write: createLoopbackWriter({appId: orgbravoAppId, socketPath: join(directory, 'test.sock'), port: 1, now}),
    spiTasks: [task], now, intervalMs: 3_600_000});
  cleanup.push(center.close);
  await center.center.tick();
  const send = await gateway(directory, center.url, cleanup);
  const get = (path, headers) => send(path, {method: 'GET', secure: true, headers});
  const post = (path, headers, body) => send(path, {method: 'POST', secure: true,
    headers: {'Content-Type': 'application/json', ...headers}, body: typeof body === 'string' ? body : JSON.stringify(body)});
  function rejected(response, status, path) {
    assert.equal(response.status, status, path);
    assert.equal(response.headers['x-upstream-status'], undefined, path);
    assert.equal(response.headers.location, undefined, path);
  }

  await t.test('明文、其他主机及非规范路径不转发，相邻路由保持独立', async () => {
    for (const path of [state, control, callback]) {
      rejected(await send(path, {method: 'GET', secure: false, headers: {'X-Forwarded-Proto': 'https'}}), 421, path);
      rejected(await get(path, {Host: 'other.invalid'}), 404, path);
      rejected(await send(path, {method: 'PUT', secure: true}), 405, path);
    }
    rejected(await post(state, viewer, {}), 405, state);
    for (const path of [control, prefix + '/api/watch', prefix + '/api/refresh']) {
      rejected(await get(path, viewer), 405, path);
    }
    for (const adjacent of ['/orgbravo/api/state', '/orgbravo/v20/api/state']) {
      assert.equal((await get(adjacent, {Host: 'other.invalid'})).status, 204);
    }
    const challenge = '?event=verify_webhook&challenge=1';
    for (const path of [prefix, prefix + '/', '/orgbravo/%762', '/orgbravo//v2', prefix + '?a=1',
      state + '?', state + '?detail=summary', state + '/', control + '?action=commit',
      prefix + '/api/managed', prefix + '/api/operation', prefix + '/api/gpt', prefix + '/api/unknown',
      prefix + '/api/%73tate', prefix + '/api//state', prefix + '/api/../api/state', prefix + '/../api/state',
      prefix + '/%2e%2e/api/state', prefix + '%2f../api/state', '/orgbravo/%762/api/state', callback.slice(0, -1),
      callback + 'other', callback + '?event=verify_webhook', callback + challenge + '&extra=1',
      callback + challenge + '&challenge=2', callback + challenge + '0'.repeat(32), callback + challenge + 'e2']) {
      rejected(await get(path, viewer), 404, path);
    }
  });

  await t.test('保留设备认证、单户明细及预演限制，拒绝越权和浏览器直连调控', async () => {
    const anonymous = await get(state, {});
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers['www-authenticate'], 'Bearer realm="orgbravo-v2"');
    assert.equal((await get(state, {Authorization: 'Bearer invalid'})).status, 401);
    rejected(await get(state, {Authorization: [viewer.Authorization, operator.Authorization]}), 400, state);
    rejected(await get(state, {...viewer, 'Proxy-Authorization': 'Basic invalid'}), 403, state);
    rejected(await get(state, {...viewer, 'X-Open-Signature': '0'.repeat(64)}), 403, state);
    for (const extra of [{Origin: 'https://' + host}, {Cookie: 'device=other'}, {'X-Device-Id': 'other'},
      {'X-Orgbravo-Detail': demoAccounts[1].accountId}]) {
      assert.equal((await get(state, {...viewer, ...extra})).status, 403);
    }
    for (const path of ['/api/watch', '/api/refresh']) {
      const response = await post(prefix + path, viewer, {accountIds: [accountId]});
      assert.equal(response.status, 200);
      assert.equal(response.headers['x-upstream-status'], '200');
      assert.deepEqual(response.json(), {ok: true});
      assert.equal((await post(prefix + path, viewer, {accountIds: [demoAccounts[1].accountId]})).status, 403);
    }
    await center.center.tick();
    const result = await get(state, {...viewer, 'X-Orgbravo-Detail': 'summary'});
    assert.equal(result.status, 200);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.headers['set-cookie'], undefined);
    const view = result.json();
    assert.equal(view.company, 'orgbravo');
    assert.deepEqual(view.watch, [accountId]);
    assert.deepEqual(view.controlAccountIds, []);
    assert.equal(view.accounts[0].detailOmitted, true);
    const full = (await get(state, {...viewer, 'X-Orgbravo-Detail': accountId})).json();
    const project = full.accounts[0].detail.standard.find(row => row.awemeId === demoAccounts[0].host.awemeId);
    const target = {accountId, roomId, edition: 'standard', id: project.id, enabled: false};
    const preview = await post(control, viewer, {action: 'preview', ...target});
    assert.equal(preview.status, 200);
    assert.equal(preview.json().executable, false);
    assert.equal(preview.json().route, 'api');
    const history = {action: 'history', accountId};
    assert.equal((await post(control, viewer, history)).status, 403);
    assert.deepEqual((await get(state, operator)).json().controlAccountIds, [accountId]);
    assert.equal((await post(control, {...operator, 'Sec-Fetch-Site': 'same-origin'}, history)).status, 403);
    assert.deepEqual((await post(control, operator, history)).json(), {ok: true, rows: []});
    const requestId = String(1n + BigInt('0x' + randomBytes(12).toString('hex')));
    const prepare = {action: 'prepare', source: 'manual', target, requestId};
    assert.equal((await post(control, viewer, prepare)).status, 403);
    const ready = (await post(control, operator, prepare)).json();
    assert.equal(ready.state, 'prepared');
    assert.equal(ready.requestId, requestId);
    assert.deepEqual(ready.target, target);
    assert.equal(ready.route, 'api');
    assert.equal((await post(control, operator, {action: 'cancel', requestId})).json().state, 'cancelled');
    center.replaceDevices([devices[0]]);
    assert.equal((await get(state, operator)).status, 401);
    assert.equal((await post(control, operator, history)).status, 401);
  });

  await t.test('回调随机数保持完整，签名覆盖原始正文，重复投递只入库一次', async () => {
    const challenge = '-99900000000000000000000000000001';
    const responses = [
      await get(callback + '?event=verify_webhook&challenge=' + challenge, {}),
      await send(callback + '?challenge=' + challenge + '&event=verify_webhook', {method: 'POST', secure: true}),
      await post(callback, {}, `{"event":"verify_webhook","challenge":${challenge}}`),
    ];
    for (const result of responses) {
      assert.equal(result.status, 200);
      assert.equal(result.headers['x-upstream-status'], '200');
      assert.equal(result.text, `{"BaseResp":{"StatusCode":200,"StatusMessage":"ok"},"challenge":${challenge}}`);
    }
    const body = JSON.stringify({subscribe_task_id: task.id, service_label: task.service, message_id: 'td-gateway',
      timestamp: String(now()), publish_time: String(now()), nonce: '720001', data: {user_id: accountId,
        event: 'PROJECT_STATUS_CHANGE', content: {project_ids: ['999500000000000001']}}}, null, 2);
    const signature = createHmac('sha256', task.secret).update(body).digest('hex');
    const signed = {'X-Open-Signature': signature};
    const rows = center.db.prepare('SELECT message_id, account_id FROM orgbravo_spi_inbox');
    rejected(await post(callback, {...signed, ...viewer}, body), 403, callback);
    assert.equal((await post(callback, {}, body)).status, 401);
    assert.equal((await post(callback, signed, body + ' ')).status, 401);
    assert.equal((await post(callback, {'X-Open-Signature': [signature, signature]}, body)).status, 401);
    assert.deepEqual(rows.all(), []);
    for (let index = 0; index < 2; index++) {
      const response = await post(callback, signed, body);
      assert.equal(response.status, 200);
      assert.deepEqual(response.json(), {BaseResp: {StatusCode: 200, StatusMessage: 'ok'}});
    }
    assert.deepEqual(rows.all().map(row => ({...row})), [{message_id: 'td-gateway', account_id: accountId}]);
  });
});
