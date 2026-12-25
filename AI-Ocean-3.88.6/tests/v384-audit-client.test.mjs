import assert from 'node:assert/strict';
import {hash, randomUUID} from 'node:crypto';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {startCenter} = await load('server');
  const {startClient} = await load('client');
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');

  test(company + ' 双端重启可查真实未发送分析，主动刷新复验管理员权限，撤权和其他设备不可见', async () => {
    await using cleanup = new AsyncDisposableStack();
    const root = await mkdtemp(join(await realpath(tmpdir()), 'client-audit-384-'));
    cleanup.defer(() => rm(root, {recursive: true, force: true, maxRetries: 4}));
    const start = performance.now();
    let at = Date.UTC(2026, 11, 22, 8);
    const now = () => at + Math.floor(performance.now() - start);
    const source = await startDemoSources({now, openedAt: now() - 1_200_000, standalone: true});
    cleanup.defer(source.close);
    const ids = demoAccounts.map(row => row.accountId);
    const tokens = {desk: randomUUID(), other: randomUUID()};
    const devices = Object.entries(tokens).map(([id, token]) => ({id, tokenHash: hash('sha256', token), accountIds: ids}));
    let port = 0, original, revision;
    for (const restart of [false, true]) {
      await using services = new AsyncDisposableStack();
      const center = await startCenter({directory: join(root, 'center'), now, host: '127.0.0.1', port,
        adminDeviceIds: ['desk', 'other'], devices, collectionAccountIds: ids, intervalMs: 3_600_000, ocean: source.ocean,
        anchorLabels: demoAnchorLabels, ...(company === 'orgbravo' ?
          {orders: source.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
      services.defer(center.close);
      assert.equal(new URL(center.url).hostname, '127.0.0.1');
      port = Number(new URL(center.url).port);
      await center.center.tick();
      center.center.watch('desk', ids, ids);
      at += 60_000;
      await center.center.tick();

      async function connect(id) {
        const client = await startClient({directory: join(root, id), now, port: 0, centerUrl: center.url,
          token: tokens[id], gptSource: 'local'});
        services.defer(client.close);
        const submit = async (path, body, status) => {
          const response = await fetch(client.url + '/api/' + path, {method: 'POST', signal: AbortSignal.timeout(15_000),
            headers: {origin: client.url, ['x-' + company]: '2.0', 'content-type': 'application/json'},
            body: JSON.stringify(body)});
          const result = await response.json();
          assert.equal(response.status, status, result.error);
          return result;
        };
        const audit = status => submit('learning', {action: 'expertAudit'}, status);
        assert.equal((await audit(403)).events, undefined);
        const response = await fetch(client.url + '/api/state', {signal: AbortSignal.timeout(15_000)});
        const state = await response.json();
        assert.equal(response.status, 200, state.error);
        assert.equal(state.health.knowledge.admin, true);
        return {state, audit, submit};
      }

      const desk = await connect('desk');
      if (!restart) {
        revision = desk.state.health.knowledge.revision;
        const {roomId, accountIds} = desk.state.rooms.find(row => row.status === 'LIVING');
        const failed = await desk.submit('analyze', {roomId, accountIds, model: 'offline'}, 401);
        assert.match(failed.error, /连接|登录/u);
        const result = await desk.audit(200);
        assert.partialDeepStrictEqual(result, {ok: true, version: null, count: 0, catalog: [], published: null, storage: 'local'});
        assert.ok(result.backup?.state);
        original = result.events;
        assert.equal(original.length, 1);
        assert.partialDeepStrictEqual(original[0], {kind: 'analysis', model: 'not_sent', phase: 'failed', usage: null});
        assert.match(original[0].room, /^[0-9a-f]{16}$/u);
        assert.match(original[0].round, /^[0-9a-f]{16}$/u);
        assert.ok(!JSON.stringify(original).includes(roomId));
        continue;
      }
      assert.notEqual(desk.state.health.knowledge.revision, revision);
      const reader = await connect('other');
      assert.deepEqual((await reader.audit(200)).events, []);
      using db = new DatabaseSync(join(root, 'desk', 'learning.sqlite'), {readOnly: true});
      const count = () => db.prepare("SELECT count(*) AS n FROM learning_log WHERE kind='expertAudit'").get().n;
      assert.equal(count(), 1);
      assert.deepEqual((await desk.audit(200)).events, original);
      assert.equal(count(), 1);
      center.replaceDevices(devices, null, {adminDeviceIds: ['other'], stopLossAccountIds: []});
      const denied = await desk.audit(403);
      assert.deepEqual(Object.keys(denied), ['error']);
      assert.equal(count(), 1);
      assert.deepEqual((await reader.audit(200)).events, []);
    }
  });
}
