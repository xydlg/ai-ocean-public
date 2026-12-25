import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import test from 'node:test';
import {createDecisionCapture, nativeAdSamples} from '../orgalpha/src/orgalpha/decision-capture.mjs';
import {createDecisionJournal} from '../orgalpha/src/orgalpha/decision-journal.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createOperatorCatalog} from '../orgalpha/src/orgalpha/operator-catalog.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {createSnapshotGroups, visibleRooms} from '../orgalpha/src/orgalpha/center-rooms.mjs';
import {updateAccount} from '../orgalpha/src/orgalpha/center.mjs';
import {parseRoomRow, selectRoomWindow} from '../orgalpha/src/orgalpha/ocean-live.mjs';
import {createKnowledgeRooms} from '../orgbravo/src/orgbravo/knowledge-rooms.mjs';
import {createRoster as tdRoster} from '../orgbravo/src/orgbravo/roster.mjs';
import {createSessionArchive} from '../orgbravo/src/orgbravo/archive.mjs';

const startedAt = Date.parse('2026-12-07T08:00:00+08:00');
const time = s => startedAt + 1000 * s;
const accountIds = ['12345', '23456'], awemeId = 'capture_32';
const live = {roomId: '34567', anchorId: '45678', awemeId, accountIds, startedAt, endedAt: null, status: 'LIVING'};
const accounts = accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId}]}));
const settings = {mode: 'ad', adScope: 'account', targetCostFen: 100, targetCount: 4};
const view = (room, at) => ({company: 'orgalpha', asOf: at, rooms: [room], accounts,
  health: {directoryReady: true, directoryAt: at, ordersEnabled: false}});

function dbFor(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  t.after(() => db.close());
  return db;
}

function report(firstAt, observedAt, fen, extra) {
  const adSamples = accountIds.map((accountId, i) => ({accountId, at: i ? observedAt : firstAt,
    fen: i ? 0 : fen, paid: i ? 0 : 1}));
  const room = {...live, adEligible: true, adSamples, observedAt, ...extra};
  room.orderAnalysis = resolveOrderAnalysis(room, settings, observedAt);
  room[nativeAdSamples] = adSamples;
  delete room.adSamples;
  return room;
}

test('企业甲保留原生分户时间，漏一户的消耗展示不阻断取样，不把到达较晚的读数补回操作前', t => {
  const db = dbFor(t);
  let at = time(30);
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const archive = createAdArchive(db);
  const catalog = createOperatorCatalog({db, now, roster: createRoster({db, now}), activity: createKnowledgeActivity({db})});
  const a = report(time(10), time(28), 90);
  a.spendByAccount = [{accountId: accountIds[0], at: time(10), fen: 90}];
  assert.ok(!JSON.stringify(a).includes('adSamples'));
  catalog.sample(view(a, at));
  at = time(32);
  catalog.record(view(a, at));
  for (const bad of [[a[nativeAdSamples][0]], a[nativeAdSamples].map(row => ({...row, company: 'orgbravo'})),
    a[nativeAdSamples].map(row => ({...row, accountId: accountIds[1]}))]) {
    const b = report(time(32), time(38), 110);
    at = time(39);
    b[nativeAdSamples] = bad;
    catalog.sample(view(b, at));
  }
  const mismatch = view(report(time(32), time(38), 110), at);
  mismatch.accounts = accounts.map(row => ({...row, awemes: [{awemeId, anchorId: '99'}]}));
  catalog.sample(mismatch);
  assert.equal(db.prepare('SELECT count(*) n FROM dd_operator_points').get().n, 1);
  at = time(61);
  catalog.sample(view(report(time(40), time(60), 130), at));
  at = time(121);
  catalog.sample(view(report(time(78), time(115), 180), at));
  at = time(1030);
  const end = view(report(time(1025), at, 200, {status: 'END', endedAt: time(120)}), at);
  archive.record(end.rooms, at);
  catalog.record(end);
  const capture = createDecisionCapture(db, 'orgalpha');
  db.exec('PRAGMA query_only=ON');
  const [room] = catalog.history(end, accountIds, at, {view: 'sequences'}, true).visible;
  assert.deepEqual(room.facts.map(p => [p.firstAt, p.through, p.evidenceAt]), [
    [time(10), time(28), time(30)], [time(40), time(60), time(61)]]);
  assert.deepEqual(catalog.learning(end, accountIds, at)[0].facts.map(p => p.paired.firstAt), [time(10), time(40)]);
  assert.deepEqual(capture.read(room, time(29)), []);
  assert.equal(capture.read(room, time(30)).length, 1);
  assert.equal(catalog.history(end, accountIds.slice(1), at, {}, true).visible.length, 0);
});

test('企业甲原生场次解析到入库，缺归因的暂停只产生中断，不用跨暂停的分户数据作为恢复起点', t => {
  const db = dbFor(t);
  const store = createCenterStore(db), archive = createAdArchive(db);
  store.directory(accounts, startedAt);
  let at = startedAt;
  const now = () => at;
  const catalog = createOperatorCatalog({db, now, roster: createRoster({db, now}), activity: createKnowledgeActivity({db})});
  const day = '2026-12-07';
  const identity = {awemeId, name: '采集测试'};
  for (const account of store.accounts()) {
    updateAccount(store, account, 'awemes', [identity], startedAt, day);
    store.save(account, 0);
  }
  function save(status, seconds) {
    for (const [i, account] of store.accounts().entries()) {
      const row = parseRoomRow({room_id: live.roomId, anchor_id: live.anchorId, aweme_id: awemeId,
        room_create_time: day + ' 08:00:00', room_status: status, fields: {std_ad_cost_amount_td: '1.00',
          ...(status === 'LIVING' && {std_app_game_pay_cnt_td: 1})}}, [identity], day + ' 23:59:59');
      updateAccount(store, account, 'rooms', selectRoomWindow([row], day), time(seconds[i]), day, false);
      store.save(account, 0);
    }
    at = time(Math.max(...seconds) + 1);
    const groups = createSnapshotGroups({})(store.snapshotAccounts(), at);
    const [room] = visibleRooms(store, groups, new Set(accountIds), {}, at, false);
    room.orderAnalysis = resolveOrderAnalysis(room, settings, at);
    assert.equal(room.orderAnalysis.source, status === 'LIVING' ? 'ad' : 'none');
    catalog.sample(view(room, at));
  }
  save('LIVING', [10, 12]);
  save('PAUSE', [20, 22]);
  save('LIVING', [21, 30]);
  save('LIVING', [32, 35]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM dd_operator_points').get().n, 3);
  at = time(1040);
  const full = view(report(time(1035), at, 250, {status: 'END', endedAt: time(120)}), at);
  archive.record(full.rooms, at);
  catalog.record(full);
  const [room] = catalog.history(full, accountIds, at, {}, true).visible;
  assert.deepEqual(room.interruptions, [{at: time(22), until: time(35)}]);
});

test('企业甲新旧采样交错按首次回传合并，跨户、跨场、跨企业及截止后数据不进入窗口', t => {
  const db = dbFor(t);
  const capture = createDecisionCapture(db, 'orgalpha'), journal = createDecisionJournal(db);
  const binding = 'a'.repeat(64);
  for (const sec of [10, 30]) capture.observe({...report(time(sec - 1), time(sec), sec), binding}, time(sec + 1));
  const room = {...report(time(1050), time(1050), 50, {status: 'END', endedAt: time(120)}), binding, mature: true};
  const point = {through: time(20), evidenceAt: time(21), spendFen: 20, payments: 1};
  const facts = [point, ...[{accountId: '999'}, {accountIds: ['12345','999']}, {company: 'orgbravo'}, {roomId: '100'}, {binding: 'b'.repeat(64)},
    {startedAt: startedAt - 1}, {evidenceAt: time(125)}].map(patch => ({...point, through: time(22),
      evidenceAt: time(23), spendFen: 22, ...patch}))];
  db.exec('PRAGMA query_only=ON');
  const read = at => journal.windowReadings(room, facts, at).map(p => p.spendFen);
  assert.deepEqual(read(time(20)), [10]);
  assert.deepEqual(read(time(31)), [10, 20, 30]);
  assert.deepEqual(read(time(2000)), [10, 20, 30]);
  assert.deepEqual(journal.windowReadings(room, undefined, time(31)).map(p => p.spendFen), [10, 30]);
});

test('长场跨过 8192 笔后仍按原序号追加，重建采集器不覆盖首笔', t => {
  const db = dbFor(t);
  const capture = createDecisionCapture(db, 'orgalpha');
  const binding = '1'.repeat(64);
  db.exec('BEGIN');
  for (let i = 1; i <= 8200; i++) capture.observe({...report(time(i), time(i), i), binding}, time(i));
  db.exec('COMMIT');
  const restarted = createDecisionCapture(db, 'orgalpha');
  const room = {...report(time(9200), time(9200), 8200, {status: 'END', endedAt: time(8250)}), binding, mature: true};
  assert.equal(restarted.expire(time(4000)), true);
  const points = restarted.read(room, time(9200));
  assert.equal(points.length, 8200);
  assert.equal(points.at(0).through, time(1));
  assert.equal(points.at(-1).through, time(8200));
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('企业乙超过 512 场时首轮实测不轮空，缺单和未绑定户不采，回填扫描独立于实测', t => {
  const db = dbFor(t), at = time(100), now = () => at;
  const n = 515;
  const rooms = Array.from({length: n}, (_, i) => {
    const accountId = String(10000 + i);
    return {...live, roomId: String(20000 + i), anchorId: String(30000 + i), awemeId: 'capture_' + i,
      accountIds: [accountId], partial: false, observedAt: time(97), ordersAt: time(99), orderCount: 1,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      sessionSpendFen: 100, spendByAccount: [{accountId, at: time(97), fen: 100}],
      costBasis: {firstAt: time(97), through: time(97), spendFen: 100, orderCount: 1, unmatchedSpendFen: 0}};
  });
  const roster = tdRoster({db, now, orderNames: Object.fromEntries(rooms.map((r, i) => [r.awemeId, '业务主播' + i]))});
  createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const library = createKnowledgeRooms({db, now, orderBinding: roster.orderBinding, label: roster.label});
  const rows = rooms.map(room => ({accountId: room.accountIds[0], awemes: [{awemeId: room.awemeId}]}));
  rows[0].awemes = [];
  rooms[1].ordersPartial = true;
  const summary = {company: 'orgbravo', version: '2.0', accounts: rows, asOf: at, rooms,
    health: {directoryReady: true, directoryAt: at, ordersEnabled: true, directory: {accounts: n, rooms: n, awemes: n}}};
  library.sample(summary);
  const count = () => db.prepare('SELECT count(*) n FROM knowledge_decision_capture').get().n;
  assert.equal(count(), 513);
  library.record(summary);
  assert.equal(count(), 513);
  assert.equal(db.prepare('SELECT count(*) n FROM td_knowledge_pairs').get().n, 513);
});

for (const company of ['orgbravo', 'orgalpha']) {
  const load = module => import('../' + company + '/src/' + company + '/' + module + '.mjs');
  const {createCenterStore} = await load('center-store');
  const {createCenterActivity} = await load('center-activity');
  const {createActivityStore} = await load('center-activity-store');
  const {createTeam} = await load('team');
  const {createRoster} = await load('roster');
  const {normalizeDevices} = await load('server-config');
  test(company + ' 详情到达独立留存归属，跨户、过期、撤权和后到日志不污染原快照', async t => {
    const db = dbFor(t), now = () => time(25), collection = new Set(accountIds);
    const store = createCenterStore(db);
    store.directory(accounts, startedAt);
    const team = createTeam({db, now, collection, label: createRoster({db, now}).label, requireManagedPolicy: true});
    const device = {id: 'admin', tokenHash: randomBytes(32).toString('hex'), accountIds, expiresAt: time(1000)};
    const devices = normalizeDevices([device], false);
    team.configure(devices, [device.id], null, []);
    const grant = team.byId(device.id);
    const principals = new Map(accountIds.map(id => [id, grant.principal]));
    const canRead = (principal, id) => team.admin(grant, collection) && grant.principal === principal && collection.has(id);
    const controller = new AbortController();
    const activity = createCenterActivity({db, now, signal: controller.signal, canRead});
    const [id, other] = accountIds;
    const summary = {...view(live, now()), company, accounts: accounts.map(row => ({...row, metricsAt: time(20)}))};
    const object = {id: '4567', projectId: '4567', awemeId};
    const remember = (row, settingsAt) => {
      store.setDetail(id, time(20), JSON.stringify({standard: [row], settingsAt}));
      activity.observe(summary, principals, id);
    };
    const read = () => db.prepare('SELECT owners,touched FROM td_activity_session WHERE accountId=?').get(id);
    activity.observe({...summary, company: 'other'}, principals, id);
    remember({...object, accountId: other}, time(18));
    assert.equal(read(), undefined);
    await activity.close();
    const next = createCenterActivity({db, now, signal: controller.signal, canRead});
    store.setDetail(id, time(20), JSON.stringify({standard: [object], settingsAt: time(18)}));
    next.observe(summary, principals, id);
    assert.deepEqual(JSON.parse(read().owners), [[object.id, awemeId, 'standard']]);
    assert.equal(db.prepare('SELECT count(*) n FROM td_activity_record').get().n, 0);
    createActivityStore(db).save(live, id, [], {last: time(5), through: time(5), status: 'ok'});
    assert.equal(read().touched, time(20));
    store.clearDetail(id);
    await next.close();
    const reopened = createCenterActivity({db, now, signal: controller.signal, canRead});
    const modified = {standard: [{...object, id: '5678', projectId: '5678'}]};
    store.setDetail(id, time(20), JSON.stringify({...modified, settingsAt: startedAt - 1}));
    reopened.observe(summary, principals, id);
    team.configure(devices, [], null, []);
    store.setDetail(id, time(21), JSON.stringify({...modified, settingsAt: time(21)}));
    summary.accounts[0].metricsAt = time(21);
    reopened.observe(summary, principals, id);
    assert.deepEqual(JSON.parse(read().owners), [[object.id, awemeId, 'standard']]);
    controller.abort();
    await reopened.close();
  });
}
