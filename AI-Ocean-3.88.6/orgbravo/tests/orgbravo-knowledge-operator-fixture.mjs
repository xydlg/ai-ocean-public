import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createCenterStore, dayMs} from '../src/orgbravo/center-store.mjs';
import {centerArchive} from '../src/orgbravo/client-center.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {createTimeline} from '../src/orgbravo/timeline.mjs';

const minute = 60_000;
const all = demoAccounts.map(row => row.accountId);
const pair = all.slice(0, 2);
const config = {orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels};
const digest = value => createHash('sha256').update(value).digest('hex');

export function operatorScenario(startedAt, {liveSelection = false} = {}) {
  const stamp = minutes => startedAt + minutes * minute;
  const endedAt = stamp(40);
  const room = {...demoAccounts[0].host, roomId: '99610000000000000001', accountIds: pair, startedAt};
  const single = {...demoAccounts[2].host, roomId: '99610000000000000002', accountIds: [all[2]], startedAt, endedAt, status: 'END'};
  const points = [[5, 1000, 1], [15, 3000, 3], [17, 3400, 4], [28, 6100, 7]];
  const activity = [[{at: stamp(16), operator: '测试投手'}], [{at: stamp(1), operator: '系统'}]];
  const context = {room, single, startedAt, endedAt, stamp};
  return {...context, pair, points, fixture: (t, samples, logs = activity) => fixture(t, context, samples, logs, liveSelection)};
}

function seed(path, {room, single, startedAt, endedAt, stamp}, samples, logs) {
  const db = openPrivateDb(path, 'orgbravo-v2.sqlite');
  let at = startedAt;
  const now = () => at;
  try {
    createCenterStore(db).directory(demoAccounts, at);
    const {orderBinding, label} = createRoster({db, now, ...config});
    const archive = createSessionArchive({db, now, orderBinding});
    const timeline = createTimeline({db, now, orderBinding});
    const library = createKnowledgeRooms({db, now, orderBinding, label});
    const activity = createActivityStore(db);
    const accounts = demoAccounts.map(({accountId, host}) => ({accountId, awemes: [host]}));
    const directory = {accounts: 3, rooms: 3, awemes: 3};
    const measured = {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'};
    const live = {...room, endedAt: null, status: 'LIVING'};
    const closed = {...room, endedAt, status: 'END'};
    function record(...rooms) {
      const view = {company: 'orgbravo', version: '2.0', accounts, asOf: at, rooms,
        health: {directoryReady: true, ordersEnabled: true, directoryAt: at, directory}};
      timeline.record(view);
      archive.record(view);
      library.record(view);
    }
    for (const [offset, spendFen, orderCount, status] of samples) {
      const through = stamp(offset);
      if (spendFen === null) {
        at = through;
        record({...live, status, observedAt: at, ordersAt: null, partial: true, sessionSpendFen: null,
          orderCount: null, spendByAccount: [], costBasis: null});
        continue;
      }
      at = through + 10_000;
      const row = {...live, ...measured, status: status ?? live.status, observedAt: at, ordersAt: at, partial: false,
        orderCount: orderCount + 1, sessionSpendFen: spendFen + 100,
        spendByAccount: pair.map((accountId, i) => ({accountId, fen: i ? 100 : spendFen, at})),
        costBasis: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: 100}};
      record(row);
      record(row);
    }
    at = endedAt + dayMs;
    record({...closed, ...measured, observedAt: at, ordersAt: at, partial: false, orderCount: 10, sessionSpendFen: 8500,
      spendByAccount: pair.map((accountId, i) => ({accountId, fen: i ? 500 : 8000, at})),
      costBasis: {firstAt: endedAt, through: endedAt, spendFen: 8500, orderCount: 10, unmatchedSpendFen: 0}},
    {...single, ...measured, observedAt: at, ordersAt: at, partial: false, orderCount: 3, sessionSpendFen: 600,
      spendByAccount: [{accountId: all[2], fen: 600, at}],
      costBasis: {firstAt: endedAt, through: endedAt, spendFen: 600, orderCount: 3, unmatchedSpendFen: 0}});
    const checkpoint = {through: endedAt - 1, last: at, reconciled: at, status: 'ok', complete: true};
    activity.save(single, all[2], [], checkpoint);
    for (const [i, id] of pair.entries()) {
      const objectId = String(100 + i);
      activity.remember(live, id, {marketing: [{id: objectId, awemeId: room.awemeId}]}, stamp(1));
      const entries = logs[i].map(({at, operator}) => ({at, operator, objectType: '单元',
        objectId, objectName: '测试单元', title: '修改', changes: ['修改 出价: 380.00 -> 360.00']}));
      activity.save(closed, id, entries, checkpoint);
    }
    if (samples.length) assert.ok(db.prepare('SELECT 1 FROM td_timeline LIMIT 1').get());
  } finally {
    db.close();
  }
}

async function fixture(t, context, samples, logs, liveSelection) {
  const {room, startedAt, endedAt} = context;
  const directory = await mkdtemp(join(tmpdir(), 'td-operator-evidence-'));
  let offset = startedAt + 3 * dayMs - Date.now();
  const now = () => Date.now() + offset;
  let source, center;
  t.after(async () => {
    await center?.close();
    await source?.close();
    await rm(directory, {recursive: true, force: true});
  });
  seed(directory, context, samples, logs);
  const at = now();
  source = await startDemoSources({now, standalone: true, openedAt: at - 30 * minute});
  const tokens = {admin: randomUUID(), desk: randomUUID(), partial: randomUUID(), viewer: randomUUID()};
  const devices = Object.entries(tokens).map(([id, token]) => ({id, tokenHash: digest(token),
    accountIds: id === 'admin' || id === 'partial' ? all : pair, expiresAt: at + 40 * dayMs,
    controlAccountIds: id === 'desk' ? pair : id === 'partial' ? [pair[0], all[2]] : []}));
  center = await startCenter({directory, now, devices, ...config, liveSelection, adminDeviceIds: ['admin'], collectionAccountIds: all,
    ocean: source.ocean, orders: source.orders, intervalMs: 3_600_000});
  await center.center.tick();
  async function call(id, request, status, domain = 'knowledge') {
    const response = await fetch(center.url + '/api/control', {method: 'POST',
      headers: {authorization: 'Bearer ' + tokens[id], 'content-type': 'application/json'},
      body: JSON.stringify({action: 'workspace', domain, request}), signal: AbortSignal.timeout(5_000)});
    const result = await response.json();
    assert.equal(response.status, status, id + ' ' + JSON.stringify(result));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (status !== 200) assert.deepEqual(Object.keys(result), ['error']);
    return result.data;
  }
  async function archiveKey(id) {
    const connection = {url: new URL(center.url), token: tokens[id]};
    const archive = await centerArchive(connection, beijingDay(endedAt), AbortSignal.timeout(5000), now);
    return archive.rows.find(row => row.roomId === room.roomId).learningKey;
  }
  return {now, center, db: center.db, devices, tokens, call, archiveKey, directory, advance: ms => { offset += ms; }};
}
