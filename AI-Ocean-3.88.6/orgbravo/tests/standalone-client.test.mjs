import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {startClient} from '../src/standalone/client.mjs';
import {loadSession} from '../src/personal/storage.mjs';

async function until(check) {
  for (let n = 0; n < 200; n++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('等待客户端状态变化超时');
}

test('本机标签独占、断线暂停、重连、重启复用、续期保留工作区、撤权停服', async t => {
  const root = await mkdtemp(join(tmpdir(), 'standalone-client-'));
  const expiresAt = Date.now() + 86_400_000;
  const invite = {id: randomUUID(), token: 'a'.repeat(43), expiresAt};
  const calls = [], warnings = [];
  let client, launch, offline = false, revoked = false, noticed = false;
  const original = process.env.CODEX_HOME;
  t.after(async () => { await client?.close(); await rm(root, {recursive: true, force: true}); });
  const options = {invite, root, heartbeatMs: 15, warn: message => warnings.push(message),
    launch: url => { launch = new URL(url); }, onRevoked: () => { noticed = true; },
    browserFactory: async () => { throw new Error('模拟未安装浏览器'); },
    async send(url, options) {
      const op = url.split('/').at(-1);
      calls.push(op);
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(url, 'https://center.example.invalid/ai-ocean-data/device/' + (op === 'redeem' ? '' : 'api/') + op);
      if (op === 'redeem') return Response.json({session: 'b'.repeat(43), expiresAt});
      assert.equal(options.headers.Authorization, 'Bearer ' + 'b'.repeat(43));
      if (revoked) return Response.json({}, {status: 401});
      if (offline) throw new Error('模拟断网');
      if (op === 'session') return Response.json({ok: true});
      if (op === 'accounts') return Response.json({accounts: [], errors: {}});
      if (op === 'orders') return Response.json({asOf: Date.now(), partial: false, rows: []});
      if (op === 'overview') return Response.json({}, {status: 503});
      throw new Error('意外请求');
    }};
  client = await startClient(options);
  assert.equal(process.env.CODEX_HOME, join(root, 'codex'));
  await assert.rejects(startClient(options), /已启动/);
  assert.equal(launch.hostname, '127.0.0.1');
  const url = launch.origin;
  assert.match(await (await fetch(url)).text(), /专用巨量浏览器未启动/);
  assert.match(await (await fetch(url + '/local.js')).text(), /sessionStorage/);
  const open = origin => fetch(url + '/open', {method: 'POST', headers: {origin, 'Content-Type': 'application/json'},
    body: JSON.stringify({token: launch.hash.slice(6)})});
  assert.equal((await open('https://invalid.example')).status, 403);
  const first = await open(url);
  assert.equal(first.status, 200);
  const headers = {'X-AI-Ocean-Local': (await first.json()).token};
  assert.equal((await open(url)).status, 403);
  assert.equal((await fetch(url + '/api/state')).status, 403);
  assert.equal((await fetch(url + '/api/state', {headers: {...headers, Origin: 'null'}})).status, 403);
  const state = () => fetch(url + '/api/state', {headers});
  assert.equal((await (await state()).json()).version, '1.01');
  offline = true;
  await until(async () => (await state()).headers.get('X-AI-Ocean-Online') === '0');
  assert.equal((await fetch(url + '/api/anchor', {method: 'POST', headers})).status, 503);
  offline = false;
  await until(async () => (await state()).headers.get('X-AI-Ocean-Online') === '1');
  const db = join(root, 'workspace', 'selection.sqlite3');
  const inode = (await stat(db)).ino;
  await client.close();
  assert.equal(process.env.CODEX_HOME, original);
  client = await startClient({...options, invite: {...invite, expiresAt: 1}});
  assert.equal(calls.filter(x => x === 'redeem').length, 1);
  await client.close();
  const renewal = {...invite, id: randomUUID(), token: 'c'.repeat(43)};
  client = await startClient({...options, invite: renewal});
  assert.equal((await stat(db)).ino, inode);
  assert.equal(calls.filter(x => x === 'redeem').length, 2);
  revoked = true;
  await until(() => noticed);
  await client.close();
  assert.equal(loadSession(join(root, 'devices', renewal.id)), null);
  await assert.rejects(fetch(launch.origin + '/api/state'));
  assert.ok(warnings.some(value => value.includes('恢复')));
});

test('四个报表占满时仍能核实会话，撤权取消排队并拒绝在途结果', async t => {
  const {openDevice} = await import('../src/standalone/device.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'standalone-device-'));
  const expiresAt = Date.now() + 86_400_000;
  const invite = {id: randomUUID(), token: 'a'.repeat(43), expiresAt};
  const gate = Promise.withResolvers();
  let count = 0;
  const device = await openDevice({directory, invite, async send(url) {
    if (url.endsWith('/redeem')) return Response.json({session: 'b'.repeat(43), expiresAt});
    if (url.endsWith('/session')) return Response.json({}, {status: 401});
    count++;
    await gate.promise;
    return Response.json({ok: true});
  }});
  t.after(async () => { gate.resolve(); device.close(); await rm(directory, {recursive: true, force: true}); });
  const reads = Promise.allSettled(Array.from({length: 7}, () => device.call('report', {company: 'orgbravo', accountId: '123'})));
  assert.equal(count, 4);
  await assert.rejects(device.call('session', {}), {status: 401});
  gate.resolve();
  assert.ok((await reads).every(result => result.status === 'rejected'));
  assert.equal(count, 4);
  assert.equal(loadSession(directory), null);
});
