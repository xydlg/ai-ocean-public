import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, sep} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {startClient} from '../src/standalone/client.mjs';
import {activate} from '../src/standalone/activation.mjs';
import {packageInvite} from '../src/standalone/device.mjs';
import {loadSession, privateDirectory, saveSession} from '../src/personal/storage.mjs';

const code = 'Q'.repeat(43), expiresAt = Date.now() + 86_400_000;
const legacy = () => ({id: randomUUID(), token: 'L'.repeat(43), expiresAt});
async function rootFor(t) {
  const root = await mkdtemp(join(tmpdir(), 'universal-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
}

function post(url, value, headers, path = '/activate') {
  return fetch(url.origin + path, {method: 'POST', headers: {Origin: url.origin, 'Content-Type': 'application/json',
    'X-AI-Ocean-Open': url.hash.slice(6), ...headers}, body: JSON.stringify({code: value})});
}

test('只识别单一有效分发标记，兼容个人邀请，缺失和混装均拒绝', async t => {
  const root = await rootFor(t), base = pathToFileURL(root + sep);
  assert.throws(() => packageInvite(base));
  const invite = legacy();
  await writeFile(join(root, 'personal-invite.json'), JSON.stringify(invite));
  assert.deepEqual(packageInvite(base), invite);
  await writeFile(join(root, 'universal.json'), '{"version":1}');
  assert.throws(() => packageInvite(base));
  await rm(join(root, 'personal-invite.json'));
  assert.equal(packageInvite(base), null);
  await writeFile(join(root, 'universal.json'), '{"version":1,"token":"forbidden"}');
  assert.throws(() => packageInvite(base));
});

test('激活页拒绝跨站、错误启动凭据、查询串、非法码和并发重复兑换', async () => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers(), opened = Promise.withResolvers();
  let count = 0;
  const result = activate({launch: url => opened.resolve(new URL(url)), warn: assert.fail, async redeem(value) {
    count++;
    assert.equal(value, code);
    entered.resolve();
    return finish.promise;
  }});
  const url = await opened.promise;
  const page = await fetch(url.origin);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  assert.ok(!html.includes(url.hash.slice(6)));
  assert.match(html, /type="password"/);
  assert.equal((await post(url, code, {Origin: 'null'})).status, 403);
  assert.equal((await post(url, code, {'Sec-Fetch-Site': 'cross-site'})).status, 403);
  assert.equal((await post(url, code, {'X-AI-Ocean-Open': 'wrong'})).status, 403);
  assert.equal((await post(url, code, {}, '/activate?value=1')).status, 403);
  assert.equal((await post(url, 'x')).status, 400);
  const first = post(url, code);
  await entered.promise;
  assert.equal((await post(url, code)).status, 409);
  finish.resolve('ok');
  assert.equal((await first).status, 204);
  assert.equal(await result, 'ok');
  assert.equal(count, 1);
});

test('通用包首次兑换、重启复用和撤权再激活，不保存激活码或向浏览器返回设备会话', async t => {
  const root = await rootFor(t), sessions = [], warnings = [], requests = [];
  let client, invalid = false, activation, submitted;
  t.after(() => client?.close());
  const options = {root, invite: null, warn: value => warnings.push(value),
    browserFactory: async () => ({close() {}}),
    launch(value) {
      const url = new URL(value);
      assert.ok(!value.includes(code));
      activation = (async () => {
        const page = await (await fetch(url.origin)).text();
        if (!page.includes('数据激活码')) return;
        assert.equal((await post(url, 'W'.repeat(43))).status, 401);
        const result = await post(url, code);
        assert.equal(result.status, 204);
        assert.equal(await result.text(), '');
      })();
      submitted.push(activation);
    },
    async send(url, init) {
      const op = url.split('/').at(-1);
      requests.push(op);
      if (op === 'redeem') {
        assert.equal(init.headers.Authorization, undefined);
        if (JSON.parse(init.body).token !== code) return Response.json({}, {status: 401});
        invalid = false;
        sessions.push(String(sessions.length + 1).repeat(43));
        return Response.json({session: sessions.at(-1), expiresAt});
      }
      assert.equal(init.headers.Authorization, 'Bearer ' + sessions.at(-1));
      if (invalid) return Response.json({}, {status: 401});
      if (op === 'session') return Response.json({ok: true});
      if (op === 'accounts') return Response.json({accounts: []});
      if (op === 'orders') return Response.json({asOf: Date.now(), partial: false, rows: []});
      return Response.json({}, {status: 503});
    }};
  const directory = join(root, 'devices', 'universal');
  async function run(tabs) {
    submitted = [];
    client = await startClient(options);
    await Promise.all(submitted);
    assert.equal(submitted.length, tabs);
    await client.close();
    return loadSession(directory);
  }
  const first = await run(2);
  assert.equal(first.token, sessions[0]);
  assert.equal((await readFile(join(directory, 'device-session.json'), 'utf8')).includes(code), false);
  assert.deepEqual(await run(1), first);
  invalid = true;
  const replacement = await run(2);
  assert.notEqual(replacement.id, first.id);
  assert.equal(replacement.token, sessions[1]);
  assert.equal(requests.filter(op => op === 'redeem').length, 4);
  assert.deepEqual(warnings, []);
});

test('升级复用唯一有效个人会话，临时网络失败不触发兑换或删除旧会话', async t => {
  const root = await rootFor(t), devices = privateDirectory(join(root, 'devices'));
  const previous = legacy();
  saveSession(join(devices, previous.id), previous);
  const requests = [];
  await assert.rejects(startClient({root, invite: null, launch: assert.fail, send: async url => {
    requests.push(url.split('/').at(-1));
    throw new Error('模拟断网');
  }}), {status: 502});
  assert.deepEqual(requests, ['session']);
  assert.deepEqual(loadSession(join(devices, 'universal')), previous);
  assert.deepEqual(loadSession(join(devices, previous.id)), previous);
});
