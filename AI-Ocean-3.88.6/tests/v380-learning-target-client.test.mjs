import assert from 'node:assert/strict';
import {hash, randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const minute = 60_000;
const goal = {targetCostFen: 1250, targetOrders: 18};

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 客户端重启后，新场首次完整取数同步冻结原常用目标，换户组不套用', async () => {
    await using cleanup = new AsyncDisposableStack();
    const root = await mkdtemp(join(tmpdir(), 'v380-goal-'));
    cleanup.defer(() => rm(root, {recursive: true, force: true, maxRetries: 5}));
    const {startCenter} = await import('../' + company + '/src/' + company + '/server.mjs');
    const {startClient} = await import('../' + company + '/src/' + company + '/client.mjs');
    const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
    const token = randomBytes(32).toString('base64url');
    const {host} = demoAccounts[0], original = host.roomId;
    cleanup.defer(() => { host.roomId = original; });
    let port = 0, savedAt;
    for (const day of [1, 2, 3]) {
      await using services = new AsyncDisposableStack();
      let at = Date.UTC(2028, 2, day, 5);
      const now = () => at;
      host.roomId = String(BigInt(original) + BigInt(100 * day));
      const {roomId} = host;
      const sources = await startDemoSources({now, openedAt: at - 20 * minute, standalone: true});
      services.defer(sources.close);
      const ids = demoAccounts.slice(day === 3 ? 0 : 1, 2).map(row => row.accountId);
      const devices = [{id: 'desk', tokenHash: hash('sha256', token), accountIds: ids, controlAccountIds: ids}];
      const accounting = company === 'orgbravo' ? {orders: sources.orders, orderNames: demoAnchorLabels} : {adScope: 'account'};
      const center = await startCenter({directory: join(root, 'center'), host: '127.0.0.1', now, port,
        adminDeviceIds: ['desk'], devices, intervalMs: 3_600_000, collectionAccountIds: ids,
        ocean: sources.ocean, anchorLabels: demoAnchorLabels, ...accounting});
      services.defer(center.close);
      port = Number(new URL(center.url).port);
      await center.center.tick();
      center.center.watch('desk', ids, ids);
      at += minute;
      await center.center.tick();
      const client = await startClient({directory: join(root, 'client'), port: 0, centerUrl: center.url, token, now});
      services.defer(client.close);
      async function post(path, body) {
        const response = await fetch(client.url + '/api/' + path, {method: 'POST', signal: AbortSignal.timeout(15_000),
          headers: {origin: client.url, ['x-' + company]: '2.0', 'content-type': 'application/json'},
          body: JSON.stringify({roomId, ...body})});
        const data = await response.json();
        assert.equal(response.status, 200, data.error);
        return data;
      }
      const detail = () => post('learning', {action: 'detail'});
      if (day === 1) {
        savedAt = now();
        assert.deepEqual((await post('personal', {action: 'save', ...goal})).goal, goal);
        const {events, points} = await detail();
        assert.ok(events.length && events.every(row => row.goal === null));
        assert.deepEqual(points, []);
        continue;
      }
      const {events, session, points, decisions} = await detail();
      assert.deepEqual(decisions, []);
      assert.deepEqual(session.accountIds, ids.toSorted());
      if (day === 3) {
        assert.ok(events.length && events.every(row => row.goal === null));
        assert.deepEqual(points, []);
        assert.equal(session.targetCostFen, null);
        assert.equal((await post('personal', {action: 'get'})).canConfirmGoal, true);
        continue;
      }
      const expected = {...goal, goalSource: 'personal', goalVersion: 1, goalAt: savedAt};
      assert.partialDeepStrictEqual(session, {...expected, updatedAt: now()});
      assert.deepEqual(events.at(-1).goal, {...expected, accountId: null});
      assert.equal(points.length, 1);
      assert.partialDeepStrictEqual(points[0], {...expected, at: now(), through: events.at(-1).through});
      assert.deepEqual((await detail()).points, points);
    }
  });
}
