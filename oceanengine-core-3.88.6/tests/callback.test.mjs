import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import registry from '../config/applications.json' with {type: 'json'};
import {exchangeBody, publishBytes} from '../oauth/callback.mjs';
import {profile} from '../oauth/start.mjs';

const settings = {
  orgalpha: {name: '企业甲', port: 18772, prefix: 'dd.', other: 'orgbravo'},
  orgbravo: {name: '企业乙', port: 18773, prefix: 'td.', other: 'orgalpha'},
};

async function privateDirectory(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'oauth-callback-')));
  t.after(() => rm(directory, {recursive: true, force: true}));
  return directory;
}

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  return (path, cookie) => fetch(base + path, {
    redirect: 'manual', headers: cookie ? {cookie} : {}, signal: AbortSignal.timeout(3000),
  });
}

for (const [tenant, {name, port, prefix, other}] of Object.entries(settings)) {
  const {appId, callback} = registry[tenant];
  const {pathname} = new URL(callback);
  const foreign = registry[other];

  test(name + '入口严格绑定企业、应用、端口和回调地址', async t => {
    const {createHandler} = await import('../oauth/' + tenant + '.mjs');
    const service = await profile(tenant, appId);
    const options = {secret: randomUUID(), directory: await privateDirectory(t)};
    assert.equal(service.port, port);
    assert.equal(callback, 'https://center.example.invalid/api/oauth/oceanengine/' + tenant + '/callback/');
    for (const id of [undefined, '', Number(appId), '1', appId + ' ', foreign.appId]) {
      await assert.rejects(profile(tenant, id));
      assert.throws(() => createHandler({...options, appId: id}));
    }
    await assert.rejects(profile('unknown', appId));
    assert.throws(() => service.handler({...options, tenant: other}));
    assert.throws(() => service.handler({...options, appId: foreign.appId}));
    for (const redirectUri of ['', foreign.callback, callback.slice(0, -1), callback + '?a=1',
      callback.replace('https:', 'http:'), 'https://example.invalid' + pathname]) {
      assert.throws(() => service.handler({...options, redirectUri}));
    }
    const code = randomUUID();
    assert.deepEqual(JSON.parse(exchangeBody(appId, options.secret, code)), {
      app_id: Number(appId), secret: options.secret, auth_code: code,
    });
  });

  test(name + '回环授权仅携带登记参数，一次性会话和已有候选均按企业核验', async t => {
    const directory = await privateDirectory(t);
    const {handler} = await profile(tenant, appId);
    const request = await listen(t, handler({directory, secret: randomUUID()}));
    assert.equal((await request(new URL(foreign.callback).pathname)).status, 404);
    assert.match(await (await request(pathname)).text(), new RegExp(name));
    const begin = await request(pathname + '?start=1');
    assert.equal(begin.status, 302);
    const redirect = new URL(begin.headers.get('location'));
    const state = redirect.searchParams.get('state');
    assert.equal(redirect.origin + redirect.pathname, 'https://open.oceanengine.com/audit/oauth.html');
    assert.ok(state.startsWith(prefix));
    assert.deepEqual([...redirect.searchParams], [['app_id', appId], ['redirect_uri', callback], ['state', state]]);
    const setCookie = begin.headers.get('set-cookie');
    assert.ok(setCookie.includes('Path=' + pathname + '; Secure; HttpOnly; SameSite=Lax'));
    const cookie = setCookie.split(';')[0];
    const code = randomUUID();
    const target = join(directory, createHash('sha256').update(code).digest('hex') + '.json');
    const record = {business: tenant, app_id: appId, access_token: randomUUID(), refresh_token: randomUUID()};
    const body = JSON.stringify(record);
    await publishBytes(directory, target, Buffer.from(body));
    const path = pathname + '?auth_code=' + code + '&state=' + state;
    assert.equal((await request(pathname + '?auth_code=' + code)).status, 403);
    assert.equal((await request(path)).status, 403);
    assert.equal((await request(path + '&app_id=' + foreign.appId, cookie)).status, 403);
    assert.equal((await request(path + '&redirect_uri=' + encodeURIComponent(foreign.callback), cookie)).status, 403);
    assert.equal((await request(path + '&code=' + code, cookie)).status, 400);
    assert.equal((await request(path + '&app_id=' + appId, cookie)).status, 200);
    assert.equal((await request(path, cookie)).status, 403);
    assert.equal(await readFile(target, 'utf8'), body);

    const direct = await listen(t, handler({directory, secret: randomUUID(), redirectUri: callback, allowStateless: '1'}));
    const auth = pathname + '?auth_code=' + code;
    assert.equal((await direct(auth, cookie)).status, 403);
    assert.equal((await direct(auth + '&state=')).status, 403);
    assert.equal((await direct(auth)).status, 200);
    assert.equal((await direct(pathname + '?code=' + code)).status, tenant === 'orgbravo' ? 200 : 400);
    await writeFile(target, JSON.stringify({...record, business: other}));
    assert.equal((await direct(auth)).status, 503);
    await writeFile(target, JSON.stringify({...record, business: undefined, app_id: foreign.appId}));
    assert.equal((await direct(auth)).status, 503);
    await writeFile(target, JSON.stringify({...record, _app_id: foreign.appId}));
    assert.equal((await direct(auth)).status, 503);
    await writeFile(target, JSON.stringify({...record, business: undefined}));
    assert.equal((await direct(auth)).status, 200);
  });
}

test('命令行启动拒绝跨企业、缺失企业或错误端口和回调配置', async t => {
  const directory = await privateDirectory(t);
  const env = {STATE_DIRECTORY: directory, CREDENTIALS_DIRECTORY: directory, OE_TENANT: 'orgbravo',
    OE_APP_ID: registry.orgbravo.appId, OE_APP_SECRET: randomUUID()};
  await writeFile(join(directory, 'secret'), randomUUID(), {mode: 0o600});
  for (const entry of ['start', 'orgbravo']) {
    const script = fileURLToPath(new URL('../oauth/' + entry + '.mjs', import.meta.url));
    const args = entry === 'start' ? [script, 'orgbravo'] : [script];
    for (const changes of [...(entry === 'orgbravo' ? [{}] : []), {OE_TENANT: undefined}, {OE_TENANT: 'orgalpha'}, {OE_APP_ID: registry.orgalpha.appId},
      {OE_CALLBACK_PORT: '18772'}, {OE_CALLBACK_URL: registry.orgalpha.callback}]) {
      const result = spawnSync(process.execPath, args, {env: {...env, ...changes}, timeout: 3000, encoding: 'utf8'});
      assert.equal(result.status, 1, result.stderr);
      assert.ok(!result.stderr.includes(env.OE_APP_SECRET));
    }
  }
});
