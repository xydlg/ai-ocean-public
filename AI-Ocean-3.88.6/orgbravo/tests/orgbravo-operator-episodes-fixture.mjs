import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {createKnowledgeActivity} from '../src/orgbravo/knowledge-activity.mjs';
import {createKnowledgeRooms} from '../src/orgbravo/knowledge-rooms.mjs';
import {operationPlan, readEvidence} from '../src/orgbravo/operations-evidence.mjs';
import {operationsStore} from '../src/orgbravo/operations-receipts.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {archivedReceipt} from './helpers/control-history.mjs';

const minute = 60_000;
const accountIds = ['996410123456780001', '996410123456780002'];
const health = {directoryReady: true, ordersEnabled: true, directory: {accounts: 2, rooms: 2, awemes: 2}};
const points = [9, 19, 29, 34, 36, 39, 40, 41, 44, 46, 51, 61, 71].map(m => [m, 100 * m, m]);

function addReceipt(db, orderBinding, live, account, detail, {at, source, delay}, index) {
  const requestId = String(950001 + index);
  const room = {...live, observedAt: at, liveByAccount: [{accountId: account.accountId, at}],
    [Symbol.for('orgbravo.orderBinding')]: orderBinding(live)};
  const view = {company: 'orgbravo', version: '2.0', rooms: [room], asOf: at,
    accounts: [{...account, detail, detailAt: at, stale: false}]};
  const target = {roomId: live.roomId, accountId: account.accountId, edition: 'marketing', id: '91', bidFen: 36000};
  const plan = operationPlan(view, target, source, at);
  plan.policyVersion = 'b'.repeat(64);
  if (source === 'managed') plan.leaseId = '960001';
  const store = operationsStore(db);
  store.reserve(requestId, '合成设备', store.owner, plan, at, at + 10000);
  assert.ok(store.claim(requestId, store.owner, at + 50));
  assert.ok(store.send(requestId, store.owner, 0, at + 100, at + 10000));
  const value = readEvidence({...detail, marketing: [{...detail.marketing[0], bidFen: 36000}]}, plan.identity);
  const observed = {observedAt: at + delay, value};
  assert.ok(store.settle(requestId, 1, 'verified', observed, undefined, archivedReceipt(store.get(requestId), observed)));
}

export function episodeLedger(t, {
  startedAt = Date.parse('2026-12-09T23:30:00+08:00'), roomId = '996410123456780003',
  anchorId = '996410123456780004', awemeId = 'episode_test', anchorName = '合成展示名',
  samples = points, logs = [[{}], []], controls = [], endedMinutes = 105,
  finalSpendFen = 21000, finalOrders = 210, wait = 15, unmatchedOrders = 1,
} = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = startedAt, full;
  const now = () => at;
  const stamp = minutes => startedAt + minutes * minute;
  const accounts = accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId, name: '合成主播'}]}));
  createCenterStore(db).directory(accounts, at);
  const roster = createRoster({db, now, orderNames: {[awemeId]: '合成业务姓名'},
    orderAnchorIds: {'99641111': '合成业务姓名'}, anchorLabels: {[awemeId]: anchorName}});
  const {orderBinding, label} = roster;
  const archive = createSessionArchive({db, now, orderBinding});
  const library = createKnowledgeRooms({db, now, orderBinding, label});
  const activity = createActivityStore(db);
  const history = createKnowledgeActivity({db});
  const live = {roomId, awemeId, anchorId, accountIds, startedAt, endedAt: null, status: 'LIVING'};
  const endedAt = stamp(endedMinutes);
  const closed = {...live, endedAt, status: 'END'};
  const detail = {partial: false, standard: [{id: '92', projectId: '92', awemeId}], materials: [],
    tasks: [{id: '93', projectId: '92', enabled: true}], marketing: [{id: '91', awemeId, projectId: '90',
      enabled: true, parentEnabled: true, bidField: 'cpa_bid', bidFen: 38000, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 880000}]};
  const bid = {at: stamp(40), operator: '合成投手', objectType: '单元', objectName: '合成广告',
    objectId: '91', title: '修改', changes: ['修改 出价: 380.00 -> 360.00']};

  function record(room, m, spendFen, orderCount, lag, skew) {
    const through = stamp(m), unmatchedSpendFen = room.endedAt ? 0 : 10;
    at = through + lag;
    const item = {...room, observedAt: at, ordersAt: at, partial: spendFen === null,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: spendFen === null ? 'unknown' : 'confirmed',
      sessionSpendFen: spendFen === null ? null : spendFen + unmatchedSpendFen,
      orderCount: orderCount === null ? null : orderCount + (room.endedAt ? 0 : unmatchedOrders),
      spendByAccount: accountIds.map((accountId, i) => ({accountId, at, fen: i ? unmatchedSpendFen : spendFen})),
      costBasis: spendFen === null ? null : {firstAt: through - skew, through, spendFen, orderCount, unmatchedSpendFen}};
    full = {company: 'orgbravo', version: '2.0', asOf: at, rooms: [item], accounts, health: {...health, directoryAt: at}};
    archive.record(full);
    library.record(full);
  }

  for (const [m, spend, orders, status = 'LIVING', lag = 10000, skew = 0] of samples.toSorted((a, b) => a[0] - b[0])) {
    if (m < endedMinutes) record({...live, status}, m, spend, orders, lag, skew);
  }
  for (const [i, control] of controls.entries()) addReceipt(db, orderBinding, live, accounts[0], detail, control, i);
  for (const [i, entries] of logs.entries()) {
    activity.remember(live, accountIds[i], detail, stamp(1));
    const last = endedAt + 5 * minute;
    activity.save(closed, accountIds[i], entries.map(entry => ({...bid, ...entry})),
      {through: endedAt - 1, reconciled: last, last, status: 'ok', complete: true});
  }
  function read(ids = accountIds) {
    const [room] = library.reviewSessions(full, accountIds).sessions;
    assert.ok(room);
    const source = history.decisions({...room, orderBinding: orderBinding(room)}, new Set(ids), at);
    return {room, source, facts: library.history(room), at};
  }
  function settle(delay, spend, orders) {
    record(closed, endedMinutes, spend, orders, delay * minute, 0);
    return read();
  }
  record(closed, endedMinutes, finalSpendFen, finalOrders, wait * minute, 0);
  return {db, read, settle, library, activity: history, roster};
}

export function episodeSession(t, options) {
  return episodeLedger(t, options).read();
}
