import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {startClient} from '../src/orgalpha/client.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';

test('回环中心与客户端仅接受企业甲授权目录，整场归因的历史开关可撤回，重启后保留', async t => {
  const root = await mkdtemp(join(import.meta.dirname, '28-learning-temp-'));
  const stack = new AsyncDisposableStack();
  t.after(() => stack.disposeAsync());
  stack.defer(() => rm(root, {recursive: true, force: true, maxRetries: 5}));
  const token = randomBytes(32).toString('base64url');
  const ids = demoAccounts.map(row => row.accountId);
  const {roomId} = demoAccounts[0].host;
  const devices = [{id: 'qa28', tokenHash: createHash('sha256').update(token).digest('hex'), accountIds: ids}];
  const openedAt = Math.floor(Date.now() / 1000) * 1000 - 18 * 60_000;
  const sources = await startDemoSources({now: Date.now, openedAt, standalone: true});
  stack.defer(sources.close);
  const service = await startCenter({directory: join(root, 'center'), host: '127.0.0.1', port: 0,
    devices, adminDeviceIds: ['qa28'], collectionAccountIds: ids, adScope: 'account',
    ocean: sources.ocean, anchorLabels: demoAnchorLabels, intervalMs: 3_600_000});
  stack.defer(service.close);
  await service.center.tick();
  service.center.watch('qa28', ids, ids);
  await service.center.tick();
  const open = () => startClient({directory: join(root, 'client'), port: 0, centerUrl: service.url, token, gptSource: 'local'});
  let client = await open();
  stack.defer(() => client.close());
  async function post(body, status = 200, path = '/api/learning', header = 'x-orgalpha') {
    const response = await fetch(client.url + path, {method: 'POST', body: JSON.stringify(body),
      headers: {'content-type': 'application/json', origin: client.url, [header]: '2.0'},
      signal: AbortSignal.timeout(5000), redirect: 'error'});
    const result = await response.json();
    assert.equal(response.status, status, result.error);
    return result;
  }
  const read = () => post({action: 'overview'});
  const setting = data => data.settings.find(row => row.roomId === roomId);
  const change = (row, history, status) => post({action: 'settings', roomId, history,
    roomToken: row.roomToken, updatedAt: row.updatedAt}, status);
  await post({action: 'overview'}, 403, '/api/learning', 'x-orgbravo');
  await post({mode: 'ad', targetCostFen: 2200, targetCount: 24}, 200, '/api/order-settings');
  await service.center.tick();
  const first = await read();
  const session = first.sessions.find(row => row.roomId === roomId);
  assert.equal(session.orderAnalysis.source, 'ad');
  assert.equal(session.orderAnalysis.scope, 'room');
  assert.deepEqual(session.accountIds, ids.slice(0, 2).sort());
  assert.equal(session.targetOrders, 24);
  assert.equal(session.orderCount, session.orderAnalysis.count);
  assert.equal(session.learningKey, undefined);
  assert.equal(setting(first).history, false);
  assert.equal(setting(first).trial, false);
  await change({...setting(first), roomToken: 'invalid'}, true, 409);
  assert.equal(setting(await change(setting(first), true)).history, true);
  await client.close();
  client = await open();
  const next = await read();
  assert.equal(setting(next).history, true);
  const detail = await post({action: 'detail', roomId});
  assert.equal(detail.session.orderAnalysis.targetCostFen, 2200);
  assert.equal(detail.session.learningKey, undefined);
  assert.equal(setting(await change(setting(next), false)).history, false);
  assert.equal(setting(await read()).history, false);
});
