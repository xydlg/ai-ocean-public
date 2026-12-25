import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

const day = '2026-12-22', at = Date.parse(day + 'T12:00:00+08:00'), now = () => at;
for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
  const {startCenter} = await load('server');
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {centerState, callCenter, preflightManaged} = await load('client-center');
  const {centerConnection} = await load('client-config');
  const {createManaged} = await load('managed');
  const {createLoopbackWriter} = await load('writer');
  const protocol = await load('spi-protocol');
  test(company + ' 本机中心单户申请满 120 秒，复用一次定向刷新，获准后只分析新明细', {timeout: 30_000}, async t => {
    const disposable = new AsyncDisposableStack();
    t.after(() => disposable.disposeAsync());
    const directory = await mkdtemp(join(tmpdir(), 'claim383-'));
    disposable.defer(() => rm(directory, {recursive: true, force: true}));
    const source = await startDemoSources({now, openedAt: at - 600_000, standalone: true});
    disposable.defer(source.close);
    assert.equal(new URL(source.url).hostname, '127.0.0.1');
    const token = randomBytes(32).toString('base64url');
    const ids = demoAccounts.map(row => row.accountId);
    const accountId = ids[0], roomId = demoAccounts[0].host.roomId;
    const devices = [{id: 'desk', accountIds: ids, controlAccountIds: ids,
      tokenHash: createHash('sha256').update(token).digest('hex')}];
    const write = createLoopbackWriter({appId: protocol[company + 'AppId'], now,
      port: Number(new URL(source.url).port), socketPath: join(directory, 'disabled.sock')});
    const service = await startCenter({directory: join(directory, 'center'), now, devices, write, intervalMs: 3_600_000,
      collectionAccountIds: ids, ocean: source.ocean, anchorLabels: demoAnchorLabels,
      ...(company === 'orgbravo' ? {orders: source.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
    disposable.defer(service.close);
    assert.equal(new URL(service.url).hostname, '127.0.0.1');
    const connection = centerConnection(service.url, token);
    const {db, center} = service;
    const store = createCenterStore(db);
    for (;;) {
      await center.tick();
      const room = center.snapshot('desk', ids, accountId).rooms.find(row => row.roomId === roomId);
      if (store.detail(accountId) && room?.spendByAccount?.length && (company !== 'orgbravo' || room.costBasis)) break;
      await delay(50, undefined, {signal: t.signal});
    }
    const original = store.accounts().find(row => row.accountId === accountId);
    const previous = at - 120_000;
    const detail = store.detail(accountId);
    const id = detail.standard.find(row => row.awemeId === demoAccounts[0].host.awemeId).id;
    assert.equal(detail.partial, false);
    updateAccount(store, original, 'detail', {...detail, issues: detail.issues ?? [],
      materialsAt: previous, settingsAt: previous}, previous, day);
    store.save(original, flags.detail);
    const scopes = [], refreshes = [], actions = [];
    const readState = async (scope, signal) => {
      const view = await centerState(connection, signal, scope);
      scopes.push([scope, view.accounts.find(row => row.accountId === accountId).detailAt]);
      return view;
    };
    db.exec('CREATE TEMP TABLE model_input(input TEXT) STRICT');
    const evaluate = db.prepare(`INSERT INTO model_input VALUES(?) RETURNING CASE
      WHEN json_extract(input, '$.本场消耗分') >= 100000000 THEN json_object('action','pause','index',1)
      ELSE json_object('action','hold') END AS text`);
    const manager = createManaged({lifetime: t.signal, now, readState,
      preflight(id, stamp, signal, probe) {
        refreshes.push([id, stamp]);
        return preflightManaged(connection, id, stamp, now, signal, probe);
      },
      send(request, signal) {
        actions.push(request.action);
        return callCenter(connection, '/api/control', request, signal);
      },
      async chat({input, signal, beforeSend}) {
        await beforeSend(signal);
        return {...evaluate.get(input)};
      }});
    disposable.defer(manager.close);
    const grant = {action: 'start', roomId, accountId, model: 'local-sqlite', targetCostFen: 100000, targetOrders: 1000,
      durationMinutes: 5, maxActions: 1, targets: [{edition: 'standard', id, enable: false, pause: true}]};
    const opened = manager.dispatch(grant, t.signal);
    const work = async () => {
      while (!store.accounts().some(row => row.pending)) await delay(10, undefined, {signal: t.signal});
      assert.deepEqual(store.accounts().filter(row => row.pending).map(row => row.accountId), [accountId]);
      assert.deepEqual(actions, []);
      await center.tick();
    };
    await Promise.all([opened, work()]);
    const status = async () => (await manager.dispatch({action: 'status'}, t.signal)).sessions[0];
    for (;;) {
      const current = await status();
      assert.equal(current.state, 'running', current.message);
      if (current.message.includes('维持')) break;
      await delay(10, undefined, {signal: t.signal});
    }
    assert.deepEqual(refreshes, [[accountId, previous]]);
    assert.deepEqual(scopes, [previous, at, at, at].map(stamp => [accountId, stamp]));
    assert.deepEqual(actions, ['claimManaged']);
    await manager.close();
    assert.deepEqual(actions, ['claimManaged', 'releaseManaged']);
    assert.equal(db.prepare('SELECT count(*) n FROM model_input').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM td_control_receipt').get().n, 0);
  });
}
