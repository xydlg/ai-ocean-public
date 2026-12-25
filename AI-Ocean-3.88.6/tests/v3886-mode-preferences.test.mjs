import assert from 'node:assert/strict';
import {hash, randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const empty = {ok: true, rooms: []};
const at = Date.parse('2026-12-23T13:00:00+08:00');
const model = 'no-session-local';

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {startClient} = await load('client');
  const {startCenter} = await load('server');
  const {createCenterStore, flags} = await load('center-store');
  const {centerConnection, deviceScope} = await load('client-config');
  const {createModePreferences, managedScope} = await load('room-modes');
  const {createLoopbackWriter} = await load('writer');
  const protocol = await load('spi-protocol');
  const {startDemoSources, demoAccounts, demoAnchorLabels} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
  const {host: {roomId}} = demoAccounts[0];
  const accountIds = demoAccounts.slice(0, 2).map(row => row.accountId);
  const grant = {action: 'start', roomId, accountIds, model, targetCostFen: 10_000, targetOrders: 100};
  const analysis = {action: 'start', roomId, model, accountIds: accountIds.slice(0, 1), goal: '留意本场消耗', durationMinutes: 5};

  async function setup(t) {
    const root = await mkdtemp(join(tmpdir(), 'mode-preferences-'));
    const directory = join(root, 'client');
    const tokens = [randomUUID(), randomUUID()];
    const devices = tokens.map((token, index) => ({id: 'local-' + index, accountIds,
      controlAccountIds: accountIds, tokenHash: hash('sha256', token)}));
    let time = at, client;
    const now = () => time;
    const resources = new AsyncDisposableStack();
    t.after(() => resources.disposeAsync());
    resources.defer(() => rm(root, {recursive: true, force: true, maxRetries: 3}));
    const sources = await startDemoSources({now, openedAt: at - 600_000, standalone: true});
    resources.defer(sources.close);
    assert.equal(new URL(sources.url).hostname, '127.0.0.1');
    const write = createLoopbackWriter({appId: protocol[company + 'AppId'], socketPath: join(root, 'unused.sock'),
      port: Number(new URL(sources.url).port), now});
    const writable = new Set(accountIds);
    const center = await startCenter({directory: join(root, 'center'), now, devices, write, collectionAccountIds: accountIds,
      canWrite: id => writable.has(id),
      ocean: sources.ocean, intervalMs: 3_600_000, anchorLabels: demoAnchorLabels,
      ...(company === 'orgbravo' ? {orders: sources.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
    resources.defer(center.close);
    assert.equal(new URL(center.url).hostname, '127.0.0.1');
    await center.center.tick();
    center.center.watch(devices[0].id, accountIds, accountIds);
    time += 10_000;
    await center.center.tick();
    resources.defer(() => assert.equal(center.db.prepare('SELECT COUNT(*) AS n FROM td_control_receipt').get().n, 0));
    resources.defer(() => client?.close());
    async function restart(index) {
      await client?.close();
      client = await startClient({directory, centerUrl: center.url, token: tokens[index], port: 0, now, gptSource: 'local'});
      assert.equal(new URL(client.url).hostname, '127.0.0.1');
    }
    await restart(0);
    async function read(path, body, status) {
      const result = await fetch(client.url + '/api/' + path, {method: body ? 'POST' : 'GET', redirect: 'error',
        signal: AbortSignal.timeout(15_000), headers: {Origin: client.url, ['X-' + company]: '2.0',
          ['X-' + company + '-Detail']: 'summary', 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
      const data = await result.json();
      assert.equal(result.status, status, path + ' ' + (data.error ?? ''));
      return data;
    }
    const state = () => read('state', undefined, 200);
    const modes = () => read('modes', {action: 'list'}, 200);
    const scope = deviceScope(centerConnection(center.url, tokens[0]), 'personal');
    return {read, state, modes, restart, now, directory, scope, tokens, center, devices, writable, advance: ms => { time += ms; }};
  }

  test(company + ' 分析选择按设备和开播身份保留，撤权隐藏，重启后只恢复选择，旧取消请求不影响新选择', async t => {
    const {read, state, modes, restart, now, directory, scope, tokens, center, devices, advance} = await setup(t);
    const initial = await state();
    const room = initial.rooms.find(row => row.roomId === roomId);
    assert.deepEqual(room.accountIds.toSorted(), accountIds.toSorted());
    await read('personal', analysis, 200);
    const [choice] = (await modes()).preferences;
    assert.match(choice.preferenceId, /^[1-9]\d{0,31}$/u);
    assert.deepEqual(choice, {preferenceId: choice.preferenceId, roomId, accountIds: analysis.accountIds,
      source: 'personal', mode: 'analysis', scope: 'room', startedAt: room.startedAt, selectedAt: now()});
    const file = join(directory, 'room-modes.sqlite');
    assert.equal((await stat(file)).mode & 0o077, 0);
    const bytes = await readFile(file);
    for (const secret of [...tokens, scope, analysis.goal, model, room.awemeId]) assert.ok(!bytes.includes(secret));
    await restart(1);
    await state();
    assert.deepEqual(await modes(), empty);
    await restart(0);
    assert.deepEqual(await modes(), empty);
    await state();
    const pending = {...empty, preferences: [choice]};
    assert.deepEqual(await modes(), pending);
    assert.equal((await read('personal', {action: 'get', roomId}, 200)).monitor, null);
    center.replaceDevices([devices[1]]);
    await read('state', undefined, 401);
    assert.deepEqual(await modes(), empty);
    const cancel = {action: 'forget', roomId, preferenceId: choice.preferenceId};
    await read('modes', cancel, 403);
    center.replaceDevices(devices);
    await state();
    assert.deepEqual(await modes(), pending);
    await read('personal', {...analysis, durationMinutes: -1}, 400);
    assert.deepEqual(await modes(), pending);
    await read('personal', analysis, 200);
    const [current] = (await modes()).preferences;
    assert.notEqual(current.preferenceId, choice.preferenceId);
    await restart(0);
    await state();
    await read('modes', cancel, 409);
    assert.deepEqual(await modes(), {...empty, preferences: [current]});
    advance(300_000);
    assert.deepEqual(await modes(), empty);
    await center.center.tick();
    await state();
    assert.deepEqual(await modes(), {...empty, preferences: [current]});
    assert.deepEqual(await read('modes', {...cancel, preferenceId: current.preferenceId}, 200), empty);
    await restart(0);
    await state();
    assert.deepEqual(await modes(), empty);
  });

  test(company + ' 托管选择不保存批准或运行编号，换场、换户、重复房间和真实撤权均不展示', async t => {
    const {state, modes, read, restart, now, directory, scope, center} = await setup(t);
    const snapshot = await state();
    const room = snapshot.rooms.find(row => row.roomId === roomId);
    const {sessions: [session]} = await read('managed', grant, 200);
    assert.ok(session.runId);
    const [choice] = (await modes()).preferences;
    assert.deepEqual(choice, {roomId, accountIds, source: 'managed', scope: 'room', mode: 'managed',
      preferenceId: choice.preferenceId, selectedAt: now(), startedAt: room.startedAt});
    await restart(0);
    await state();
    assert.deepEqual(await modes(), {...empty, preferences: [choice]});
    assert.deepEqual(await read('managed', {action: 'status'}, 200), {ok: true, sessions: []});
    assert.equal(center.db.prepare('SELECT COUNT(*) AS n FROM td_safety_room_lease WHERE leaseUntil IS NOT NULL').get().n, 0);
    const bytes = await readFile(join(directory, 'room-modes.sqlite'));
    for (const secret of [session.runId, model, scope, 'leaseId', 'targetCostFen', 'approvedAt']) assert.ok(!bytes.includes(secret));
    const store = createModePreferences({directory, scope, now});
    t.after(store.close);
    const selected = (rooms, health) => store.list(managedScope({...snapshot, rooms, health}, now()));
    const {health} = snapshot;
    assert.deepEqual(selected([{...room, accountIds: room.accountIds.toReversed()}], health), [choice]);
    for (const change of [{startedAt: room.startedAt + 1}, {anchorId: '777'}, {awemeId: 'other_live'},
      {roomId: '778'}, {accountIds: room.accountIds.slice(0, 1)}]) assert.deepEqual(selected([{...room, ...change}], health), []);
    assert.deepEqual(selected([room, room], health), []);
    assert.deepEqual(selected([room], {...health, managedAccountIds: [], managedAuthorizations: accountIds}), [choice]);
    assert.deepEqual(selected([room], {...health, managedAccountIds: [], managedAuthorizations: []}), []);
    assert.deepEqual(selected([room], health), [choice]);
    assert.deepEqual(await read('modes', {action: 'forget', roomId, preferenceId: choice.preferenceId}, 200), empty);
  });

  test(company + ' 单户暂不可调控时不公开运行编号，按原选择可停止等待中的任务，旧编号不影响新选择', async t => {
    const {read, modes, center, writable, state, advance} = await setup(t);
    const store = createCenterStore(center.db);
    assert.ok(store.request(accountIds[1], flags.verifiedDetail));
    const {sessions: [first]} = await read('managed', grant, 200);
    const active = await modes();
    const combined = () => read('modes', {action: 'list', includeSessions: true}, 200);
    const {sessions, ...same} = await combined();
    assert.deepEqual(same, active);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].runId, first.runId);
    await read('modes', {action: 'list', includeSessions: 1}, 400);
    assert.equal(active.rooms[0].runId, first.runId);
    const [preference] = active.preferences;
    const stop = {action: 'stop', roomId, preferenceId: preference.preferenceId};
    await read('modes', stop, 409);
    writable.delete(accountIds[1]);
    const restricted = await state();
    assert.deepEqual(restricted.health.managedAccountIds, [accountIds[0]]);
    assert.deepEqual(restricted.health.managedAuthorizations, accountIds);
    assert.deepEqual((await combined()).sessions, []);
    assert.deepEqual(await modes(), {...empty, preferences: [{...preference, waiting: true}]});
    await read('modes', {...stop, action: 'forget'}, 409);
    await read('modes', {...stop, preferenceId: '15'}, 409);
    writable.add(accountIds[1]);
    assert.deepEqual(await modes(), active);
    writable.delete(accountIds[1]);
    assert.deepEqual(await modes(), {...empty, preferences: [{...preference, waiting: true}]});
    assert.deepEqual(await read('modes', stop, 200), empty);
    writable.add(accountIds[1]);
    await state();
    assert.deepEqual(await modes(), empty);
    const {sessions: [second]} = await read('managed', grant, 200);
    assert.notEqual(second.runId, first.runId);
    await read('modes', {action: 'stop', roomId, runId: first.runId}, 409);
    await read('modes', stop, 409);
    assert.equal((await modes()).rooms[0].runId, second.runId);
    const ended = await read('modes', {action: 'stop', roomId, runId: second.runId}, 200);
    assert.deepEqual(ended, {...empty, stopped: {roomId, runId: second.runId, local: true,
      leaseReleased: true, pending: false, platformPaused: null}});
    assert.deepEqual(await read('modes', {action: 'stop', roomId, runId: second.runId}, 200), ended);
    await center.center.tick();
    await read('personal', {...analysis, durationMinutes: 1}, 200);
    advance(60_001);
    const pending = await modes();
    assert.deepEqual(pending.rooms, []);
    assert.equal(pending.preferences[0].source, 'personal');
    const repeated = await read('modes', {action: 'stop', roomId, runId: second.runId}, 200);
    assert.deepEqual(repeated, {...ended, preferences: pending.preferences});
    assert.deepEqual(await modes(), pending);
  });

  test(company + ' 旧版单户托管仅保留本人所选广告户，停止后不会残留整场选择', async t => {
    const {read, modes, center, now, state} = await setup(t);
    const view = await state();
    const {startedAt} = view.rooms.find(row => row.roomId === roomId);
    const accountId = accountIds[0];
    const {id} = createCenterStore(center.db).detail(accountId).standard[0];
    const input = {action: 'start', roomId, accountId, model, targetCostFen: 10_000, targetOrders: 100,
      maxActions: 1, durationMinutes: 5, targets: [{edition: 'standard', id, enable: false, pause: true}]};
    await read('managed', input, 200);
    const {preferences} = await modes();
    assert.deepEqual(preferences, [{roomId, accountIds: [accountId], source: 'managed', scope: 'single',
      mode: 'managed', preferenceId: preferences[0].preferenceId, selectedAt: now(), startedAt}]);
    await read('managed', {action: 'stop', roomId, accountId}, 200);
    assert.deepEqual(await modes(), empty);
  });
}
