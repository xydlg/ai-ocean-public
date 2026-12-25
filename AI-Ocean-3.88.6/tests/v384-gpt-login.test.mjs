import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

async function personal(t, tenant, now = Date.now) {
  const {startClient} = await import(`../${tenant}/src/${tenant}/client.mjs`);
  const directory = await mkdtemp(join(tmpdir(), 'v384-login-'));
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  resources.defer(() => rm(directory, {recursive: true, force: true}));
  async function start(gptSource) {
    const client = await startClient({directory, port: 0, gptSource, now});
    resources.defer(client.close);
    const headers = {origin: client.url, [`x-${tenant}`]: '2.0', 'content-type': 'application/json'};
    return {
      url: client.url,
      logout: () => fetch(client.url + '/api/gpt/logout', {method: 'POST', headers, body: '{}'}),
      login: body => fetch(client.url + '/api/gpt/login', {method: 'POST', headers, body: JSON.stringify(body)}),
      status: async () => (await fetch(client.url + '/api/gpt')).json(),
    };
  }
  const local = await start('local');
  assert.deepEqual(await local.status(), {connected: false, models: []});
  const db = new DatabaseSync(join(directory, 'chatgpt', 'session.sqlite'));
  resources.defer(() => db.close());
  const client = randomUUID();
  db.prepare('INSERT INTO registrations(client,subject,email) VALUES(?,?,?)')
    .run(client, randomUUID(), 'original@example.invalid');
  db.prepare('UPDATE local_host SET selected=? WHERE id=1').run(client);
  const snapshot = () => ({
    host: db.prepare('SELECT * FROM local_host').get(),
    registrations: db.prepare('SELECT * FROM registrations').all(),
  });
  return {...local, client, db, snapshot, start};
}

async function authorization(response) {
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ['url']);
  const url = new URL(body.url);
  assert.equal(url.origin, 'https://auth.openai.com');
  assert.equal(url.pathname, '/api/accounts/authorize');
  const params = url.searchParams;
  assert.equal(params.has('login_hint'), false);
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.ok(params.get('state') && params.get('code_challenge'));
  const callback = new URL(params.get('redirect_uri'));
  assert.equal(callback.protocol, 'http:');
  assert.equal(callback.hostname, '127.0.0.1');
  assert.equal(callback.pathname, '/auth/callback');
  const cancel = async state => {
    callback.search = new URLSearchParams({state, error: 'access_denied'});
    const reply = await fetch(callback, {redirect: 'error'});
    assert.equal(reply.status, 400);
    return reply.text();
  };
  return {href: body.url, params, cancel};
}

const tenants = [['orgbravo', '企业乙'], ['orgalpha', '企业甲']];
for (const [tenant, name] of tenants) {
  test(name + ' 重新授权工作空间采用动态注册，取消和无效回调保留原注册及默认登录', async t => {
    const {login, client, snapshot} = await personal(t, tenant);
    const before = snapshot();
    const original = await authorization(await login({}));
    assert.equal(original.params.get('client_id'), client);
    assert.equal((await login({addAccount: true})).status, 409);
    assert.match(await original.cancel(original.params.get('state')), /已取消/u);
    const fresh = await authorization(await login({addAccount: true}));
    assert.equal(fresh.params.get('client_id'), 'dynamic_agent_client');
    assert.equal(fresh.params.get('agent_name_hint'), 'AI-Ocean 2.0 ' + name);
    assert.equal(fresh.params.get('ext_agent_host_id'), before.host.host);
    assert.notEqual(fresh.params.get('state'), original.params.get('state'));
    assert.equal([...fresh.params.values()].includes(client), false);
    assert.deepEqual(snapshot(), before);
    assert.match(await fresh.cancel(original.params.get('state')), /回调无效/u);
    for (const body of [{}, {addAccount: true}]) assert.equal((await login(body)).status, 409);
    assert.match(await fresh.cancel(fresh.params.get('state')), /已取消/u);
    assert.deepEqual(snapshot(), before);
    const retry = await authorization(await login({}));
    assert.equal(retry.params.get('client_id'), client);
    assert.match(await retry.cancel(retry.params.get('state')), /已取消/u);
    assert.deepEqual(snapshot(), before);
  });

  test(name + ' 共享登录、已连接及非法参数均不得发起工作空间重新授权', async t => {
    const {login, status, db, snapshot, start} = await personal(t, tenant);
    const before = snapshot();
    const shared = await start(tenant);
    assert.equal((await shared.login({addAccount: true})).status, 403);
    for (const body of [{addAccount: false}, {addAccount: 1}, {addAccount: 'true'}, {addAccount: null},
      {addAccount: true, client_id: randomUUID()}, {login_hint: 'other@example.invalid'}]) {
      assert.equal((await login(body)).status, 400);
    }
    assert.deepEqual(snapshot(), before);
    const session = {access: randomUUID(), expires: Date.now() + 60_000, scopes: []};
    db.prepare('UPDATE registrations SET session=?').run(JSON.stringify(session));
    assert.deepEqual(await status(), {connected: true, models: []});
    const connected = snapshot();
    const response = await login({addAccount: true});
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /请先断开/u);
    assert.deepEqual(snapshot(), connected);
  });
}

const idle = {connected: false, models: []};
const pending = {...idle, pending: true};
const resume = {resume: true};

for (const [tenant, name] of tenants) {
  for (const [label, body] of [['原注册', {}], ['重新授权工作空间', {addAccount: true}]]) {
    test(name + label + '刷新后仅返回等待标记，重复打开复用原登录页和回调', async t => {
      const {login, status, snapshot} = await personal(t, tenant);
      const before = snapshot();
      assert.equal((await login(resume)).status, 409);
      assert.deepEqual(await status(), idle);
      const original = await authorization(await login(body));
      const state = original.params.get('state');
      assert.deepEqual(await status(), pending);
      const [first, second] = await Promise.all([login(resume), login(resume)]);
      for (const response of [first, second]) {
        const reopened = await authorization(response);
        assert.equal(reopened.href, original.href);
        assert.equal(reopened.params.get('state'), state);
      }
      assert.match(await original.cancel(randomUUID()), /回调无效/u);
      assert.deepEqual(await status(), pending);
      for (const request of [{}, {addAccount: true}]) assert.equal((await login(request)).status, 409);
      const last = await authorization(await login(resume));
      assert.equal(last.href, original.href);
      assert.match(await last.cancel(state), /已取消/u);
      assert.deepEqual(await status(), idle);
      assert.equal((await login(resume)).status, 409);
      assert.deepEqual(snapshot(), before);
    });
  }

  test(name + '恢复登录只接受本机原个人请求，拒绝共享端、跨来源和额外参数且不替换原请求', async t => {
    const {login, status, start, snapshot, url} = await personal(t, tenant);
    const before = snapshot();
    const original = await authorization(await login({}));
    const shared = await start(tenant);
    assert.equal((await shared.login(resume)).status, 403);
    const another = await start('local');
    assert.deepEqual(await another.status(), idle);
    assert.equal((await another.login(resume)).status, 409);
    const other = tenant === 'orgbravo' ? 'orgalpha' : 'orgbravo';
    for (const headers of [{origin: another.url, ['x-' + tenant]: '2.0'}, {origin: url}, {origin: url, ['x-' + other]: '2.0'}]) {
      const denied = await fetch(url + '/api/gpt/login', {method: 'POST',
        headers: {...headers, 'content-type': 'application/json'}, body: JSON.stringify(resume)});
      assert.equal(denied.status, 403);
      assert.deepEqual(Object.keys(await denied.json()), ['error']);
    }
    for (const body of [{resume: false}, {resume: 1}, {resume: 'true'}, {resume: null},
      {...resume, addAccount: true}, {...resume, state: original.params.get('state')},
      {...resume, login_hint: 'other@example.invalid'}, {...resume, url: original.href}]) {
      assert.equal((await login(body)).status, 400);
    }
    assert.deepEqual(await status(), pending);
    const reopened = await authorization(await login(resume));
    assert.equal(reopened.href, original.href);
    assert.match(await reopened.cancel(original.params.get('state')), /已取消/u);
    assert.deepEqual(snapshot(), before);
  });

  test(name + '重开登录页不延长五分钟期限，断开后旧链接不能复用', async t => {
    let at = Date.now();
    const {login, logout, status, snapshot} = await personal(t, tenant, () => at);
    const before = snapshot();
    const original = await authorization(await login({}));
    at += 299_999;
    assert.deepEqual(await status(), pending);
    assert.equal((await authorization(await login(resume))).href, original.href);
    at++;
    assert.deepEqual(await status(), idle);
    assert.equal((await login(resume)).status, 409);
    assert.equal((await logout()).status, 200);
    const next = await authorization(await login({}));
    assert.notEqual(next.params.get('state'), original.params.get('state'));
    assert.deepEqual(await status(), pending);
    assert.equal((await logout()).status, 200);
    assert.deepEqual(await status(), idle);
    assert.equal((await login(resume)).status, 409);
    assert.deepEqual(snapshot(), before);
  });

  test(name + '五分钟到期后立即拒绝旧回调并释放原请求，可直接重新发起', async t => {
    let at = Date.now();
    const {login, status, snapshot} = await personal(t, tenant, () => at);
    const before = snapshot();
    const original = await authorization(await login({}));
    at += 300_000;
    assert.match(await original.cancel(original.params.get('state')), /回调无效/u);
    assert.deepEqual(await status(), idle);
    assert.equal((await login(resume)).status, 409);
    const next = await authorization(await login({}));
    assert.notEqual(next.params.get('state'), original.params.get('state'));
    at += 300_000;
    const fresh = await authorization(await login({}));
    assert.notEqual(fresh.params.get('state'), next.params.get('state'));
    assert.match(await fresh.cancel(fresh.params.get('state')), /已取消/u);
    assert.deepEqual(snapshot(), before);
  });
}
