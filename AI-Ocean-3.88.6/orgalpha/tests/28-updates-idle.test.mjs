import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {startClient} from '../src/orgalpha/client.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';
import {legacyClientStatus} from '../src/orgalpha/update-idle.mjs';

test('企业甲在线更新按本设备授权检查空闲状态，在播或断连时不安装，取消更新后恢复本机请求', async t => {
  const home = await mkdtemp(join(import.meta.dirname, '28-updates-idle-'));
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  resources.defer(() => rm(home, {recursive: true, force: true}));
  const now = () => Date.UTC(2026, 11, 17, 4);
  const tokens = [0, 1].map(() => randomBytes(32).toString('base64url'));
  const devices = tokens.map((token, i) => ({id: 'update-' + i, accountIds: [demoAccounts[i * 2].accountId],
    tokenHash: createHash('sha256').update(token).digest('hex')}));
  const sources = await startDemoSources({now, openedAt: now() - 600_000, standalone: true});
  resources.defer(sources.close);
  const center = await startCenter({directory: join(home, 'center'), devices, host: '127.0.0.1', port: 0, now,
    collectionAccountIds: demoAccounts.map(row => row.accountId), adScope: 'account', ocean: sources.ocean,
    anchorLabels: demoAnchorLabels, intervalMs: 3_600_000});
  resources.defer(center.close);
  await center.center.tick();
  const clients = [];
  for (const [i, device] of devices.entries()) {
    const client = await startClient({directory: join(home, device.id), now, port: 0, centerUrl: center.url, token: tokens[i]});
    resources.defer(client.close);
    clients.push(client);
  }
  const [live, closed] = clients;
  assert.equal((await legacyClientStatus(live.url, now)).live, true);
  assert.equal(await live.prepareUpdate(), false);
  assert.deepEqual(await legacyClientStatus(closed.url, now),
    {idle: true, live: false, automatic: false, operations: false, unknown: false});
  const first = closed.prepareUpdate();
  assert.equal(await closed.prepareUpdate(), false);
  assert.equal(await first, true);
  const state = () => fetch(closed.url + '/api/state').then(async response => {
    await response.arrayBuffer();
    return response.status;
  });
  assert.equal(await state(), 503);
  closed.cancelUpdate();
  assert.equal(await state(), 200);
  await center.close();
  assert.equal(await closed.prepareUpdate(), false);
  assert.equal((await legacyClientStatus(closed.url, now)).unknown, true);
});
