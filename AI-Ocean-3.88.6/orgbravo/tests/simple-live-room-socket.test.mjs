import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import net from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {readOfficialAwemeDirectory} from '../src/simple/collector-aweme-directory.mjs';
import {readOfficialRooms} from '../src/simple/collector-live-rooms.mjs';

const accountId = '123456789123456789';
const replyLimit = 1024 * 1024;

async function provider(t, reply) {
  const directory = await mkdtemp(join(tmpdir(), 'live-uds-'));
  const path = join(directory, 'provider');
  const clients = [], requests = [], sockets = new Set();
  const first = Promise.withResolvers();
  const server = net.createServer({allowHalfOpen: true}, socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const chunks = [];
    socket.on('data', chunk => chunks.push(chunk));
    socket.once('end', () => {
      requests.push(Buffer.concat(chunks).toString('utf8'));
      first.resolve();
      if (reply !== null) socket.end(reply);
    });
  });
  const connect = net.createConnection;
  const stub = t.mock.method(net, 'createConnection', ({path: requested, signal}) => {
    const socket = connect({path, signal});
    clients.push({socket, requested});
    return socket;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    stub.mock.restore();
    syncBuiltinESMExports();
    for (const socket of sockets) socket.destroy();
    for (const {socket} of clients) socket.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, {recursive: true, force: true});
  });
  server.listen(path);
  await once(server, 'listening');
  return {clients, requests, firstRequest: first.promise};
}

test('直播及抖音号目录使用各自的租户路径、完整户号、命令和换行', async t => {
  const reply = {name: '主播甲'};
  const exactLimit = Buffer.alloc(replyLimit, 0x20);
  exactLimit.write(JSON.stringify(reply));
  const {clients, requests} = await provider(t, exactLimit);
  const signal = new AbortController().signal;
  assert.deepEqual(await readOfficialRooms({company: 'orgbravo', accountId, signal}), reply);
  assert.deepEqual(await readOfficialRooms({company: 'orgalpha', accountId, signal, today: true}), reply);
  assert.deepEqual(await readOfficialAwemeDirectory({company: 'orgbravo', accountId}), reply);
  assert.deepEqual(clients.map(({requested}) => requested), [
    '/run/ai-ocean-live-room-orgbravo.sock', '/run/ai-ocean-live-room-orgalpha.sock', '/run/ai-ocean-live-room-orgbravo.sock',
  ]);
  assert.deepEqual(requests, [
    `{"accountId":"${accountId}"}\n`,
    `{"operation":"today-live-rooms","accountId":"${accountId}"}\n`,
    `{"operation":"aweme-directory","accountId":"${accountId}"}\n`,
  ]);
  assert.ok(clients.every(({socket}) => socket.destroyed));
  await assert.rejects(readOfficialRooms({company: 'unknown', accountId, signal}), {message: '直播查询账户无效'});
  await assert.rejects(readOfficialAwemeDirectory({company: 'orgbravo', accountId: Number(accountId)}),
    {message: '抖音号目录查询账户无效'});
  assert.equal(clients.length, 3);
});

test('两种只读入口保留超限回执的错误，并关闭 socket', async t => {
  const {clients} = await provider(t, Buffer.alloc(replyLimit + 1));
  const scope = {company: 'orgbravo', accountId, signal: new AbortController().signal};
  await assert.rejects(readOfficialRooms(scope), {message: '直播回执超出大小限制'});
  await assert.rejects(readOfficialAwemeDirectory(scope), {message: '抖音号目录回执超出大小限制'});
  assert.ok(clients.every(({socket}) => socket.destroyed));
});

test('非法 UTF-8 的回执无法通过 JSON 解析', async t => {
  const {clients} = await provider(t, Buffer.from([0x22, 0xff, 0x22]));
  await assert.rejects(readOfficialAwemeDirectory({company: 'orgbravo', accountId}), {code: 'ERR_ENCODING_INVALID_ENCODED_DATA'});
  assert.ok(clients[0].socket.destroyed);
});

test('调用方中止后销毁正在等候回执的 socket', {timeout: 3000}, async t => {
  const {clients, firstRequest} = await provider(t, null);
  const controller = new AbortController();
  const reason = new Error('本次取数已取消');
  const result = assert.rejects(readOfficialRooms({company: 'orgbravo', accountId, signal: controller.signal}),
    {code: 'ABORT_ERR', cause: reason});
  await firstRequest;
  controller.abort(reason);
  await result;
  assert.ok(clients[0].socket.destroyed);
});
