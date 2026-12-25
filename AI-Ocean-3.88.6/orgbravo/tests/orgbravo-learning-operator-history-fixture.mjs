import assert from 'node:assert/strict';
import {createHash, createHmac, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {openPrivateDb, privateDirectory} from '../src/runtime/private-db.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {callCenter, centerState} from '../src/orgbravo/client-center.mjs';
import {createKnowledgeActivity} from '../src/orgbravo/knowledge-activity.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {reviewResult} from '../src/orgbravo/learning-model.mjs';
import {reviewStamp} from '../src/orgbravo/learning-review.mjs';
import {operatorEvidence} from '../src/orgbravo/learning-operator-windows.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';

export const minute = 60_000;
export const targetId = '8100437';
export const goal = {targetCostFen: 1100, targetOrders: 12};
export const roomNumber = n => String(98763000000 + n);

export function operatorStudy({start, accountIds, awemeId, anchorId, anchorName, learningKey}) {
  const day = 1440 * minute;
  const [accountId] = accountIds;
  const signal = new AbortController().signal;
  const firstAction = n => start + n * day + 16 * minute;

  function view(n, minutes, sessionSpendFen, orderCount) {
    const startedAt = start + n * day, asOf = startedAt + minutes * minute;
    const endedAt = minutes >= 40 ? startedAt + 40 * minute : null;
    const through = endedAt ?? asOf;
    const accounts = accountIds.map(id => ({accountId: id, costAt: asOf, costFen: id === accountId ? sessionSpendFen : 0,
      awemes: [{awemeId}]}));
    const row = {roomId: roomNumber(n), learningKey, awemeId, anchorId, anchorName, startedAt,
      status: endedAt ? 'END' : 'LIVING', accountIds, endedAt, sessionSpendFen, orderCount, observedAt: asOf, ordersAt: asOf,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      partial: false, spendByAccount: accounts.map(row => ({accountId: row.accountId, at: asOf, fen: row.costFen})),
      costBasis: {firstAt: through, through, spendFen: sessionSpendFen, orderCount, unmatchedSpendFen: 0}};
    return {company: 'orgbravo', version: '2.0', asOf, accounts, rooms: [row], controlAccountIds: accountIds,
      health: {directoryReady: true, directoryAt: asOf, ordersEnabled: true}};
  }

  function openNotebook({dir, scope, record}) {
    let db, service, store, state;
    const now = () => state.asOf;
    function restart() {
      db?.close();
      db = openPrivateDb(dir, 'learning.sqlite');
      service = createLearning({db, scope, now, demo: false});
      store = createLearningStore({db, scope});
    }
    restart();

    function observe(value) {
      state = value;
      service.observe(value);
      record?.(value);
    }
    const request = (action, fields) => service.request({action, ...fields}, {view: state, signal});
    const detail = n => request('detail', {roomId: roomNumber(n)});
    function open(n) {
      observe(view(n, 5, 1000, 1));
      service.saveGoal(roomNumber(n), goal);
    }
    function close(n, result, manual, observeAt25 = false) {
      const roomId = roomNumber(n);
      observe(view(n, 15, 3000, 3));
      observe(view(n, 17, 3400, 4));
      const at = firstAction(n);
      if (manual) service.receipt({ok: true, source: 'manual', route: 'api', requestId: String(83150000000 + n),
        state: 'verified', previous: 38000, sentAt: at, observedAt: at + 999,
        target: {roomId, accountId, edition: 'marketing', id: targetId, bidFen: 36000}});
      if (observeAt25) observe(view(n, 25, 5500, result + 4));
      observe(view(n, 28, 6100, result + 4));
      observe(view(n, 55, 8500, result + 7));
      const session = store.get('session', roomId);
      const {startedAt, endedAt, sessionSpendFen, orderCount} = session;
      const input = {session, facts: store.list('session', {roomId, versions: true}), at: now(), complete: true, interference: [],
        events: [{id: 'adjustment-' + n, roomId, accountId, targetId, source: manual ? 'manual' : 'platform',
          edition: 'marketing', action: 'bid', previous: 38000, next: 36000, at, until: at + 1000}]};
      const data = changes => ({asOf: now(), rooms: [{roomId, learningKey, startedAt, endedAt, sessionSpendFen, orderCount,
        accountIds, ...operatorEvidence({...input, ...changes})}]});
      const apply = response => service.operators.accept([roomId], response);
      return {data, apply, input};
    }
    return {dir, open, close, detail, observe, request, restart, closeDb: () => db.close(), get service() {return service;},
      get store() {return store;}, get state() {return state;}};
  }
  return {firstAction, view, openNotebook};
}

const accounts = demoAccounts.map(row => row.accountId);

export async function startHistoryClient(t, controlAccountIds, prepare) {
  const directory = await mkdtemp(join(tmpdir(), 'td-knowledge-ui-'));
  const token = randomUUID();
  const device = {id: 'operator', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: accounts, controlAccountIds};
  const services = [];
  t.after(async () => {
    try { for (const service of services.reverse()) await service.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  const sources = await startDemoSources({now: Date.now, standalone: true, openedAt: Date.now() - 30 * 60_000});
  services.push(sources);
  const center = await startCenter({directory: join(directory, 'center'), host: '127.0.0.1', port: 0, devices: [device], collectionAccountIds: accounts,
    ocean: sources.ocean, orders: sources.orders, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels,
    intervalMs: 3_600_000, maintenanceEnabled: true});
  services.push(center);
  await center.center.tick();
  center.center.watch(device.id, accounts, accounts);
  await center.center.tick();
  await prepare(join(directory, 'client'), center.url, token, center.db);
  const client = await startClient({directory: join(directory, 'client'), port: 0, centerUrl: center.url, token});
  services.push(client);
  return {client, center, device};
}

export async function historyBinding(directory, url, token) {
  const connection = {url: new URL(url), token};
  const current = await centerState(connection, AbortSignal.timeout(5000), 'summary');
  const {learningKey} = current.rooms.find(room => room.roomId === demoAccounts[0].host.roomId);
  assert.match(learningKey, /^[a-f0-9]{64}$/u);
  privateDirectory(directory, {create: true});
  const scope = createHmac('sha256', token).update(JSON.stringify(['orgbravo', '2.0', 'learning', connection.url.href])).digest('hex');
  return {learningKey, scope, connection};
}

export function centerRecords(db, start) {
  let at = start;
  const now = () => at;
  const {orderBinding, label} = createRoster({db, now, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
  const archive = createSessionArchive({db, now, orderBinding});
  const library = createKnowledgeRooms({db, now, orderBinding, label});
  const history = createActivityStore(db);
  const activity = createKnowledgeActivity({db});
  function record(view) {
    at = view.asOf;
    const accounts = demoAccounts.map(({accountId, host}) => ({accountId, awemes: [host]}));
    const directory = {accounts: accounts.length, rooms: accounts.length, awemes: accounts.length};
    const full = {...view, accounts, health: {...view.health, directory},
      rooms: view.rooms.map(room => ({...room, name: room.anchorName}))};
    archive.record(full);
    library.record(full);
  }
  function read(room, timestamp) {
    const {accountIds, awemeId, startedAt, endedAt} = room;
    const checkpoint = {through: endedAt - 1, last: at, reconciled: at, status: 'ok', complete: true};
    const item = {at: timestamp, operator: '测试投手', objectType: '单元', objectId: targetId, objectName: '测试单元',
      title: '修改', changes: ['修改 出价: 380.00 -> 360.00']};
    history.remember({...room, endedAt: null, status: 'LIVING'}, accountIds[0],
      {marketing: [{id: targetId, awemeId}]}, startedAt + minute);
    history.save(room, accountIds[0], timestamp === null ? [] : [item], checkpoint);
    history.save(room, accountIds[1], [], checkpoint);
    return activity.read({...room, orderBinding: orderBinding(room)}, new Set(accountIds), at);
  }
  return {record, read};
}

async function readOnlyReference(f) {
  const {session} = await f.detail(6);
  const room = f.state.rooms[0];
  await f.request('settings', {roomId: room.roomId, roomToken: session.roomToken, history: true, updatedAt: 0});
  const ticket = f.service.begin({kind: 'analysis', room, accountId: null, edition: 'room', paired: true, input: '{}', ...goal});
  await ticket.compare({action: 'observe', edition: 'room', signal: AbortSignal.timeout(5000)});
  assert.match(ticket.operatorInsight(), /3 场支持.*1 场反例/u);
  ticket.record({action: 'observe', phase: 'observed', reason: '本场观察'});
}

async function saveRecordedReview(f) {
  const {session, operatorWindows} = await f.detail(5);
  const {roomId} = session;
  const {binding} = f.store.get('session', roomId);
  const data = {session: {...session, binding}, operatorWindows, decisions: f.store.list('decision', {roomId}),
    samples: f.store.list('sample', {roomId})};
  const recorded = {correct: null, incorrect: 1, alternatives: 'check', confounders: 'overlap', invalidation: 'conditions', proposal: 1};
  const at = f.state.asOf;
  const result = {...reviewResult({text: JSON.stringify(recorded)}, data), model: 'gpt-6.3-astra', at};
  const stamp = reviewStamp(f.store, data);
  f.store.transaction(() => f.store.append('review', roomId, {roomId, binding, stamp, result}, at));
}

export function startOperatorStudy(t) {
  const accountIds = accounts.slice(0, 2);
  return startHistoryClient(t, accountIds, async (dir, url, token, db) => {
    const {learningKey, scope, connection} = await historyBinding(dir, url, token);
    const start = Math.floor(Date.now() / 1000) * 1000 - 7 * 86_400_000;
    const {awemeId, anchorId, name} = demoAccounts[0].host;
    const {openNotebook, firstAction} = operatorStudy({start, accountIds, awemeId, anchorId, anchorName: name, learningKey});
    const {record, read} = centerRecords(db, start);
    const f = openNotebook({dir, scope, record});
    const roomIds = [];
    try {
      for (let n = 1; n <= 6; n++) {
        f.open(n);
        if (n === 6) await readOnlyReference(f);
        const {data, apply} = f.close(n, n === 5 ? 0 : 3, n % 2 === 1);
        const report = data(read(f.state.rooms[0], firstAction(n)));
        assert.equal(report.rooms[0].windows[0]?.status, 'ready');
        assert.ok(apply(report));
        if (n === 5) await saveRecordedReview(f);
        roomIds.push(roomNumber(n));
      }
      const request = {action: 'operatorEvidence', roomIds};
      const result = await callCenter(connection, '/api/control', {action: 'workspace', domain: 'knowledge', request}, AbortSignal.timeout(5000));
      assert.deepEqual(result.data.rooms.map(row => row.roomId).sort(), roomIds);
      for (const row of result.data.rooms) {
        assert.equal(row.complete, true);
        assert.equal(row.windows[0]?.status, 'ready');
        assert.equal(row.windows[0].id, (await f.request('detail', {roomId: row.roomId})).operatorWindows[0].id);
      }
    } finally { f.closeDb(); }
  });
}
