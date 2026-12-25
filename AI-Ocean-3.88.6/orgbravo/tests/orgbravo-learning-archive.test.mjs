import assert from 'node:assert/strict';
import {hash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {centerArchive, centerState} from '../src/orgbravo/client-center.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

test('同一场次在归档与实时目录使用相同名册绑定，不同设备不可串联，标识不经本机页面或普通中心响应披露', async t => {
  const root = await mkdtemp(join(tmpdir(), 'td-learning-binding-'));
  const started = Date.UTC(2028, 2, 1, 5, 0, 0);
  let at = started;
  const now = () => at, day = beijingDay(at);
  const sources = await startDemoSources({now, openedAt: at, standalone: true});
  const {host} = demoAccounts[2];
  const tokens = [randomUUID(), randomUUID()];
  const ids = demoAccounts.map(item => item.accountId);
  const devices = tokens.map((token, index) => ({id: 'operator-' + index, tokenHash: hash('sha256', token), accountIds: ids}));
  const config = {directory: join(root, 'server'), now, port: 0, host: '127.0.0.1', intervalMs: 3_600_000,
    devices, collectionAccountIds: ids, ocean: sources.ocean, orders: sources.orders,
    orderNames: {[host.awemeId]: host.name}, anchorLabels: {[host.awemeId]: '测试公开展示名'}};
  let center, client;
  t.after(async () => {
    await client?.close();
    await center?.close();
    await sources.close();
    await rm(root, {recursive: true, force: true});
  });
  const signal = AbortSignal.timeout(20_000);
  async function keys() {
    const values = [];
    for (const token of tokens) {
      const connection = {token, url: new URL(center.url)};
      const live = await centerState(connection, signal, 'summary');
      const closing = await centerArchive(connection, day, signal, now);
      const room = live.rooms.find(row => row.roomId === host.roomId);
      const archived = closing.rows.find(row => row.roomId === host.roomId);
      assert.match(room.learningKey, /^[a-f0-9]{64}$/u);
      assert.equal(archived.learningKey, room.learningKey);
      assert.ok(!JSON.stringify([live, closing]).includes(room.learningKey));
      values.push(room.learningKey);
    }
    assert.notEqual(values[0], values[1]);
    return values;
  }
  center = await startCenter(config);
  await center.center.tick();
  const initial = await keys();
  await center.close();
  center = await startCenter(config);
  await center.center.tick();
  assert.deepEqual(await keys(), initial);
  const token = tokens[0];
  const raw = await fetch(new URL('api/state', center.url), {headers: {Authorization: 'Bearer ' + token}, signal});
  assert.equal(raw.status, 200);
  assert.equal('learningKeys' in await raw.json(), false);
  at += 86_400_000;
  await center.center.tick();
  client = await startClient({directory: join(root, 'client'), port: 0, centerUrl: center.url, token, now});
  async function post(body) {
    const response = await fetch(client.url + '/api/learning', {method: 'POST', signal, headers: {
      Origin: client.url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const value = await response.json();
    assert.equal(response.status, 200, value.error);
    for (const key of initial) assert.equal(JSON.stringify(value).includes(key), false);
    return value;
  }
  const result = await post({action: 'sync', day});
  assert.equal(result.synced, 1);
  const prior = result.sessions.find(row => row.roomId === host.roomId);
  assert.equal(prior.identified, true);
  assert.equal(prior.source, 'archive');
  const condition = {accountId: null, action: 'observe', stage: 'opening', band: 'within', edition: 'room',
    targetCostFen: 1500, targetOrders: 30, product: '', promotion: false};
  const edited = await post({action: 'create', roomId: host.roomId, roomToken: prior.roomToken,
    condition, stance: 'within', text: '归档来源单独验证'});
  assert.equal(edited.cards[0].status, 'candidate');
  assert.equal(edited.cards[0].independent, 0);
  assert.equal(edited.sessions.find(row => row.roomId === host.roomId).pointCount, 0);
});
