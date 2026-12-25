import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import registry from '../config/applications.json' with {type: 'json'};
import {saveGrant} from '../oauth/callback.mjs';
import {tryPublish, writerReady} from '../oauth/grant-writer.mjs';

const start = fileURLToPath(new URL('../oauth/start.mjs', import.meta.url));
const ports = {orgalpha: 18796, orgbravo: 18797};
const filename = code => createHash('sha256').update(code).digest('hex') + '.json';

async function setup(t, tenant) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'oe-callback-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const state = join(root, 'oe-auth-' + tenant);
  const credentials = join(root, 'credentials');
  await mkdir(state, {mode: 0o700});
  await mkdir(credentials, {mode: 0o700});
  const secret = randomUUID();
  await writeFile(join(credentials, 'secret'), secret, {mode: 0o600});
  const selected = filename(randomUUID());
  const env = {
    STATE_DIRECTORY: state, CREDENTIALS_DIRECTORY: credentials, OE_TENANT: tenant,
    OE_APP_ID: registry[tenant].appId, OE_SELECTED_GRANT: selected,
    OE_VERIFIED_GRANT: selected, OE_AUTHORIZED_PRINCIPAL: filename(randomUUID()).slice(0, 64),
  };
  return {env, state, secret, pending: join(state, '.pending')};
}

async function launch(t, tenant) {
  const info = await setup(t, tenant);
  const {env, pending} = info;
  const child = spawn(process.execPath, [start, tenant], {env, stdio: ['ignore', 'pipe', 'pipe']});
  const done = once(child, 'exit');
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs += chunk; });
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    await done;
    assert.equal(logs, '');
  });
  const pathname = new URL(registry[tenant].callback).pathname;
  const request = (query, cookie) => fetch('http://127.0.0.1:' + ports[tenant] + pathname + query,
    {signal: AbortSignal.timeout(2000), redirect: 'manual', headers: cookie ? {cookie} : {}});
  for (let i = 0; i < 100; ++i) {
    assert.equal(child.exitCode, null, '启动失败');
    try {
      await stat(pending);
      if ((await request('')).status === 200) break;
    } catch {}
    await delay(20);
  }
  assert.equal((await stat(pending)).mode & 0o777, 0o700);
  const begin = await request('?start=1');
  assert.equal(begin.status, 302);
  const url = new URL(begin.headers.get('location'));
  assert.ok(url.searchParams.get('app_id') === registry[tenant].appId);
  assert.equal(url.searchParams.get('redirect_uri'), registry[tenant].callback);
  const stateId = url.searchParams.get('state');
  const cookie = begin.headers.get('set-cookie').split(';')[0];
  return {...info, request, stateId, cookie};
}

test('两个独立入口使用固定回环端口，拒绝跨企业会话，并发回调只消费一次', async t => {
  const dd = await launch(t, 'orgalpha');
  const td = await launch(t, 'orgbravo');
  assert.ok(await writerReady);
  for (const [local, other] of [[dd, td], [td, dd]]) {
    const code = randomUUID();
    const query = '?auth_code=' + code + '&state=' + local.stateId;
    const target = join(local.pending, filename(code));
    const grant = {app_id: local.env.OE_APP_ID, access_token: randomUUID(), refresh_token: randomUUID(),
      expires_in: 86400, refresh_token_expires_in: 604800};
    const input = {directory: local.pending, tenant: local.env.OE_TENANT, appId: local.env.OE_APP_ID,
      source: 'browser_state_verified', issued: Date.now(), data: grant, code, tryPublish};
    await assert.rejects(saveGrant({...input, data: {...grant, app_id: other.env.OE_APP_ID}}));
    await saveGrant(input);
    assert.equal((await stat(target)).mode & 0o777, 0o600);
    await assert.rejects(saveGrant({...input, data: {...grant, access_token: randomUUID()}}), {code: 'EEXIST'});
    const verify = spawnSync('/usr/bin/python3', ['-ISB', '-c',
      'import sys; from pathlib import Path; sys.path.insert(0,sys.argv[1]); import activate; ' +
      'activate.candidate(Path(sys.argv[2]), *sys.argv[3:])',
      fileURLToPath(new URL('../oauth', import.meta.url)), local.state, input.tenant, input.appId, filename(code)],
    {encoding: 'utf8', timeout: 3000});
    assert.equal(verify.status, 0, verify.stderr);
    assert.equal((await other.request(query, local.cookie)).status, 403);
    assert.equal((await local.request(query, other.cookie)).status, 403);
    assert.equal((await local.request('?auth_code=' + code)).status, 403);
    const replies = await Promise.all([local.request(query, local.cookie), local.request(query, local.cookie)]);
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 403]);
    for (const response of replies) {
      const html = await response.text();
      for (const value of [code, local.secret, local.stateId, grant.access_token, grant.refresh_token])
        assert.ok(!html.includes(value));
    }
    assert.equal((await local.request(query, local.cookie)).status, 403);
    assert.deepEqual(await readdir(local.state), ['.pending']);
    assert.ok(JSON.parse(await readFile(target, 'utf8')).access_token === grant.access_token);
  }
});

test('独立进程拒绝关闭 state 校验、使用旧端口或将待核目录指向其他位置', async t => {
  const {env, secret, pending, state} = await setup(t, 'orgalpha');
  const refuse = changes => {
    const result = spawnSync(process.execPath, [start, 'orgalpha'],
      {env: {...env, ...changes}, timeout: 2500, encoding: 'utf8'});
    assert.equal(result.status, 1);
    assert.ok(!result.stderr.includes(secret));
  };
  refuse({OE_ALLOW_STATELESS_CALLBACK: '1'});
  refuse({OE_CALLBACK_PORT: '18772'});
  await symlink(state, pending);
  refuse({});
});

test('部署单元按企业加载应用、授权选择和 systemd 凭据，并与续期共用私有目录', async () => {
  const unit = async action => (await readFile(
    new URL('../deploy/independent/oe-auth-' + action + '@.service', import.meta.url), 'utf8')).split('\n');
  const callback = await unit('callback');
  const renew = await unit('renew');
  for (const line of ['User=oe-auth-%i', 'StateDirectory=oe-auth-%i', 'StateDirectoryMode=0700',
    'EnvironmentFile=/etc/oceanengine-core/%i/app.env', 'EnvironmentFile=/etc/oceanengine-core/%i/selected.env',
    'LoadCredential=secret:/etc/oceanengine-core/%i/secret', 'UMask=0077']) {
    assert.ok(callback.includes(line) && renew.includes(line), line);
  }
  assert.ok(callback.includes('ExecStart=/opt/oceanengine-core/runtime/bin/node ' +
    '/opt/oceanengine-core/independent-current/oauth/start.mjs %i'));
  assert.ok(!callback.some(s => s.includes('OE_APP_SECRET') || s.includes('OE_ALLOW_STATELESS_CALLBACK')));
});
