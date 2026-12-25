import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../orgbravo/src/simple/today-live-rooms-time.mjs';
import {createSessionArchive} from '../orgbravo/src/orgbravo/archive.mjs';
import {retainLimit, updateAccount} from '../orgbravo/src/orgbravo/center.mjs';
import {createSpendCoverage} from '../orgbravo/src/orgbravo/center-coverage.mjs';
import {hasAwemes, orderSamples, roomGroups, saveOrders, visibleRooms} from '../orgbravo/src/orgbravo/center-rooms.mjs';
import {createCenterSelection} from '../orgbravo/src/orgbravo/center-selection.mjs';
import {createCenterStore, dayMs} from '../orgbravo/src/orgbravo/center-store.mjs';
import {controlStore} from '../orgbravo/src/orgbravo/control-store.mjs';
import {createKnowledgeCenter} from '../orgbravo/src/orgbravo/knowledge-center.mjs';
import {createRoster} from '../orgbravo/src/orgbravo/roster.mjs';
import {createSelection} from '../orgbravo/src/orgbravo/selection.mjs';
import {normalizeDevices} from '../orgbravo/src/orgbravo/server-config.mjs';
import {createTeam} from '../orgbravo/src/orgbravo/team.mjs';

const minute = 60_000;
const endedAt = Date.parse('2026-12-01T10:00:00+08:00');
const ids = ['7091000000000000001', '7091000000000000002'];
const awemeId = 'kb_history', host = {awemeId, name: '历史测试主播'};
const closed = {...host, roomId: '7091000000000000003', anchorId: '7091000000000000004',
  startedAt: endedAt - 60 * minute, endedAt, status: 'END'};
const config = {orderNames: {[awemeId]: host.name}, orderAnchorIds: {'7091000000000000005': host.name},
  anchorLabels: {[awemeId]: '历史主播'}};
const original = {roomId: closed.roomId, accountIds: ids, mature: true, corrected: false,
  sessionSpendFen: 9600, orderCount: 8, costFen: 1200};

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = endedAt, state, knowledge, archive, roster;
  const now = () => at;
  const scope = new Set(ids);
  const store = createCenterStore(db);
  controlStore(db);
  const accounts = ids.map(accountId => ({accountId, name: accountId, awemes: [host]}));
  store.directory(accounts, at);
  const selection = createSelection({db, now});
  const selected = createCenterSelection(selection, retainLimit);
  const directory = () => selected.accounts(store.accounts(), at);
  const summary = () => state;
  function select(accountIds, enabled = true) {
    const request = {action: 'save', awemeId, accountIds, enabled, version: selection.version()};
    selection.dispatch({deviceId: 'admin', summary: {accounts, rooms: []}, request, authorize: () => ids.every(store.exists)});
  }
  assert.throws(() => select(ids), {status: 403});
  assert.equal(selection.version(), 0);
  function open() {
    roster = createRoster({db, now, ...config});
    roster.attach({available: time => time === at && store.verifiedAt() === at, accounts: directory, ordersEnabled: true});
    archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
  }
  open();
  const team = createTeam({db, now, collection: scope, label: roster.label, requireManagedPolicy: true});
  const devices = ['admin', 'reader'].map(id => ({id, tokenHash: randomBytes(32).toString('hex'),
    accountIds: ids, expiresAt: endedAt + 50 * dayMs}));
  function snapshot(rooms, fresh) {
    state = {company: 'orgbravo', version: '2.0', asOf: at, rooms,
      accounts: accounts.map(row => ({...row, collectionStatus: selection.pairs().has(row.accountId) ? 'waiting' : 'excluded',
        awemes: fresh.includes(row.accountId) ? store.data(row.accountId).awemes.rows : []})),
      health: {ordersEnabled: true, directoryReady: true, directoryAt: at,
        directory: {accounts: ids.length, awemes: fresh.length, rooms: fresh.length}}};
  }
  function refresh(fresh, revoked) {
    store.directory(accounts, at);
    for (const account of store.accounts()) {
      if (!fresh.includes(account.accountId)) continue;
      updateAccount(store, account, 'awemes', account.accountId === revoked ? [] : [host], at, beijingDay(at), true);
      store.save(account, 0);
    }
  }
  refresh(ids);
  select(ids);
  snapshot([], ids);
  team.configure(normalizeDevices(devices, true), ['admin'], state, []);
  function enable() {
    knowledge = createKnowledgeCenter({db, now, roster, team, collectingLogs: false});
  }
  enable();
  function dispatch(id, request) {
    const grant = team.byId(id);
    return knowledge.dispatch({grant, scope, allowedIds: grant.accountIds, request, summary, ready: true});
  }
  function authorize(accountIds) {
    const {operators, version} = dispatch('admin', {action: 'permissions'});
    const {confirmation} = operators.find(row => row.deviceId === 'reader');
    dispatch('admin', {action: 'grant', deviceId: 'reader', accountIds, version, confirmation});
  }
  authorize(ids);
  function capture(delay, fen, orders) {
    at = endedAt + delay * minute;
    refresh(ids);
    const day = beijingDay(at);
    for (const account of directory()) {
      if (!account.selectedAwemes.has(awemeId)) continue;
      const prior = account.data.rooms;
      const reportedSpendFen = account.accountId === ids[0] ? fen : 7000;
      updateAccount(store, account, 'rooms', [{...closed, reportedSpendFen}], at, day, true);
      selected.updated(account, prior, at, day);
      store.save(account, 0);
    }
    const groups = () => roomGroups(directory(), at, config.orderNames, roster.orderBinding);
    const [group] = groups();
    if (orders !== null) {
      assert.ok(group.query);
      saveOrders(store, [group], {asOf: at, partial: false, rows: [{...group.query, partial: false, count: orders}]},
        at, [orderSamples(group, at)]);
    }
    const current = groups();
    roster.capture(directory(), current, at);
    const coverage = createSpendCoverage(directory(), at, hasAwemes, scope);
    snapshot(visibleRooms(store, current, scope, config.orderNames, at, true, coverage), ids);
    archive.record(state);
    knowledge.record(state);
    return state.rooms[0];
  }
  function advance(days, fresh, revoked) {
    at = endedAt + days * dayMs;
    refresh(fresh, revoked);
    roster.capture(directory(), [], at);
    snapshot([], fresh);
    archive.record(state);
    knowledge.record(state);
  }
  return {db, capture, select, authorize, advance, dispatch, summary, reopen() { open(); enable(); },
    reviews: () => dispatch('reader', {action: 'sessionReviews'}).rows,
    required: () => [...roster.requiredAccountIds(at)]};
}

test('同日缩户只重放已核验的原组实单和消耗，旧组不进入当前决策，查看权限须覆盖全部原户', t => {
  const f = setup(t);
  f.capture(15, 2600, 8);
  assert.partialDeepStrictEqual(f.reviews()[0], original);
  f.select(ids.slice(0, 1));
  const current = f.capture(16, 2600, null);
  assert.equal(current.dataIssue, 'closedMismatch');
  assert.equal(current.orderCount, null);
  assert.equal(current.sessionSpendFen, 2600);
  assert.partialDeepStrictEqual(f.reviews()[0], original);
  assert.deepEqual(f.dispatch('admin', {action: 'central'}).rooms, []);
  f.authorize(ids.slice(0, 1));
  assert.deepEqual(f.reviews(), []);
  f.authorize(ids);
  assert.partialDeepStrictEqual(f.reviews()[0], original);
  f.capture(17, 2601, null);
  assert.partialDeepStrictEqual(f.reviews()[0], {mature: false, orderCount: null, sessionSpendFen: null, costFen: null});
  f.advance(31, ids);
  assert.deepEqual(f.reviews(), []);
});

test('停采户抖音号目录不再刷新，仍按原组回放，三十日来源清理和重新打开后不变', t => {
  const f = setup(t);
  f.capture(15, 2600, 8);
  f.select(ids.slice(0, 1));
  f.advance(1, ids.slice(0, 1));
  assert.partialDeepStrictEqual(f.reviews()[0], original);
  assert.deepEqual(f.required(), []);
  f.advance(31, ids.slice(0, 1));
  f.reopen();
  f.db.exec('PRAGMA query_only=ON');
  assert.partialDeepStrictEqual(f.reviews()[0], original);
  assert.equal(f.dispatch('reader', {action: 'experiencePatterns'}).coverage.mature, 1);
  assert.equal(f.dispatch('reader', {action: 'operatorLessons', view: 'episodes'}).coverage.mature, 1);
  assert.deepEqual(f.required(), []);
  assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('撤销抖音号关联后即使整户停采、目录过期也不能重新显示历史', t => {
  const f = setup(t);
  f.capture(15, 2600, 8);
  f.select(ids, false);
  f.advance(1, ids, ids[1]);
  assert.deepEqual(f.reviews(), []);
  f.advance(2, []);
  assert.deepEqual(f.reviews(), []);
  f.advance(31, []);
  assert.deepEqual(f.reviews(), []);
});

test('未结算、核查中、回传不足十五分钟和分户冲突均不得因改组或清理变为成熟', t => {
  for (const [delay, orders, change] of [
    [15, null, null],
    [14, 8, null],
    [15, 8, "UPDATE td_settlement SET status='checking'"],
    [15, 8, "UPDATE td_settlement SET status='pending',message='同一主播的场次时间重叠，暂停核算'"],
    [15, 8, "UPDATE td_settlement SET stamp='damaged'"],
    [15, 8, 'UPDATE td_settlement SET orderCount=10'],
    [15, 8, 'UPDATE td_settlement_report SET peakFen=peakFen+1'],
    [15, 8, 'UPDATE td_session_archive SET active=0'],
    [15, 8, 'UPDATE td_knowledge_rooms SET sessionSpendFen=0'],
  ]) {
    const f = setup(t);
    f.capture(delay, 2600, orders);
    if (change) f.db.exec(change);
    f.select(ids.slice(0, 1));
    f.advance(1, ids);
    assert.ok(f.reviews().every(row => !row.mature && row.costFen === null), change);
    assert.equal(f.dispatch('reader', {action: 'experiencePatterns'}).coverage.mature, 0, change);
    f.advance(31, ids);
    assert.ok(f.reviews().every(row => !row.mature && row.costFen === null), change);
  }
});

test('归档仍在、知识库首次回填时已经停采，不改原结算和采集配置', t => {
  const f = setup(t);
  f.capture(15, 2600, 8);
  f.db.exec('DELETE FROM td_knowledge_rooms; DELETE FROM td_knowledge_reviews');
  f.select(ids, false);
  const source = () => ['td_selection', 'td_selection_audit', 'td_settlement', 'td_session_archive']
    .map(table => f.db.prepare('SELECT * FROM ' + table).all());
  const before = source();
  f.advance(1, []);
  assert.partialDeepStrictEqual(f.reviews()[0], original);
  assert.deepEqual(source(), before);
  assert.deepEqual(f.required(), []);
  f.advance(31, []);
  assert.partialDeepStrictEqual(f.reviews()[0], original);
  f.authorize(ids.slice(1));
  assert.deepEqual(f.reviews(), []);
});

test('已过期留存的场次再次出现待核回执，停用旧终值并以空数据展示观察记录', t => {
  const f = setup(t);
  f.capture(15, 2600, 8);
  f.select(ids, false);
  f.advance(31, ids);
  assert.partialDeepStrictEqual(f.reviews()[0], original);
  f.db.exec(`INSERT INTO td_settlement SELECT roomId,awemeId,anchorId,accountIds,startedAt,endedAt,observedAt,
    NULL,NULL,NULL,NULL,NULL,'pending','等待复核',0,NULL,NULL,0 FROM td_knowledge_rooms`);
  assert.partialDeepStrictEqual(f.reviews()[0], {mature: false, sessionSpendFen: null, orderCount: null, costFen: null});
});

test('同组选户可按新终值复核，改组后不得重新引用已被订正的历史结果', t => {
  const f = setup(t);
  f.capture(15, 2600, 8);
  f.capture(16, 2600, 9);
  assert.partialDeepStrictEqual(f.reviews()[0], {orderCount: 9, corrected: true});
  f.select(ids.slice(0, 1));
  f.advance(1, ids);
  assert.deepEqual(f.reviews(), []);
  f.advance(31, ids);
  assert.deepEqual(f.reviews(), []);
});

test('待核行户组损坏不牵连其他可读场次，重复、直播及回退的同场报告禁止重放', t => {
  const f = setup(t);
  f.capture(15, 2600, 8);
  f.select(ids.slice(0, 1));
  const current = f.capture(16, 2600, null);
  f.db.exec(`INSERT INTO td_settlement SELECT '7091000000000000006',awemeId,anchorId,'[',startedAt,endedAt,observedAt,
    NULL,NULL,NULL,NULL,NULL,'pending','待复核',0,NULL,NULL,0 FROM td_knowledge_rooms`);
  assert.partialDeepStrictEqual(f.reviews()[0], original);
  for (const rooms of [[current, current], [{...current, status: 'LIVING'}], [{...current, reportRegressed: true}],
    [{...current, dataIssue: 'overlap'}], [{...current, sessionSpendFen: 100}], [{...current, orderCount: 1}]]) {
    f.summary().rooms = rooms;
    assert.deepEqual(f.reviews(), []);
  }
});
