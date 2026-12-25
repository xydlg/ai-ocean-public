import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../src/orgalpha/center-activity-store.mjs';
import {createCenterActivity} from '../src/orgalpha/center-activity.mjs';
import {createCenterStore} from '../src/orgalpha/center-store.mjs';
import {createKnowledgeActivity} from '../src/orgalpha/knowledge-activity.mjs';
import {createOcean} from '../src/orgalpha/ocean.mjs';
import {createOrgalphaCore} from '../src/orgalpha/ocean-core.mjs';
import {operationLogPage, operationLogWindow} from '../src/orgalpha/ocean-logs.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {testOutput} from './test-output.mjs';

const minute = 60_000, day = 86_400_000;
const startedAt = Date.parse('2026-12-08T23:40:00+08:00'), endedAt = startedAt + 70 * minute;
const now = endedAt + 16 * minute, checked = endedAt + 5 * minute;
const account = '7121', other = '7122', awemeId = 'fixture_live_27', projectId = '8211', taskId = '8300000000000000001';
const room = {roomId: '71234', anchorId: '7100000000000000123', company: 'orgalpha', awemeId,
  accountIds: [account, other], status: 'END', startedAt, endedAt, observedAt: now, dataIssue: 'binding',
  partial: true, adEligible: true, mature: true};
room.orderAnalysis = resolveOrderAnalysis({...room, adSamples: room.accountIds.map(accountId =>
  ({accountId, at: now, fen: 81000, paid: 27}))}, {mode: 'ad', adScope: 'room', ordersEnabled: false,
  targetCostFen: 3000, targetCount: 30}, now);
const permitted = new Set(room.accountIds);
const detail = {company: 'orgalpha', standard: [projectId, '8212'].map(id => ({id, projectId: id, awemeId})),
  tasks: [{id: taskId, projectId}], marketing: [{id: '8420', projectId: '8421', awemeId}]};
const checkpoint = {status: 'ok', through: endedAt - 1, reconciled: checked, last: checked};
const at = seconds => startedAt + 30 * minute + seconds * 1000;
const interval = seconds => ({at: at(seconds), until: at(seconds + 1)});
const bid = {content_title: '修改项目出价', content_log: ['修改 项目出价: 100.00 -> 125.00']};
const created = {content_title: '新建定向调控任务：8302（一般人群）', content_log: []};
const linked = {content_title: '修改定向调控任务(系统联动修改): ' + taskId, content_log: ['修改 出价: 112 -> 140']};
const task = {content_title: '修改定向调控任务: ' + taskId + '(人群)',
  content_log: ['修改 出价: 112.00 -> 104.00', '修改 出价增幅: 12% -> 4%']};
const missing = {complete: false, events: [], interference: []};

function rows(accountId, items) {
  const logs = items.map(({seconds = 0, ...item}) => ({
    advertiser_id: accountId, operator: '甲投手', object_id: projectId, object_type: '项目', object_name: '私有名称',
    create_time: new Date(at(seconds) + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' '), ...item,
  }));
  const page_info = {page: 1, page_size: 20, total_number: logs.length, total_page: Math.ceil(logs.length / 20)};
  const page = operationLogPage({logs, page_info}, accountId, operationLogWindow(startedAt, endedAt - 1));
  assert.equal(page.partial, false);
  return page.entries.map(item => item.row);
}

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  createCenterStore(db).directory(room.accountIds.map(accountId => ({accountId, name: null})), startedAt);
  const store = createActivityStore(db);
  const archive = createAdArchive(db);
  archive.record([room], now);
  assert.equal(db.prepare('SELECT count(*) AS n FROM dd_ad_archive WHERE active=1').get().n, 1);
  const live = {...room, status: 'LIVING', endedAt: null};
  for (const id of permitted) store.remember(live, id, {...detail, accountId: id}, startedAt + minute);
  const save = (id, items) => store.save(room, id, rows(id, items), checkpoint);
  const activity = createKnowledgeActivity({db});
  const read = () => activity.decisions(room, permitted, now);
  return {db, store, archive, live, save, activity, read};
}

test('整场广告归因无订单绑定，项目提价和新建、同秒及晚一秒的联动按操作人对应，原文只留在日志库', t => {
  const {db, store, activity, save, read} = fixture(t);
  const entries = [bid, linked, {...created, seconds: 180}, {...bid, seconds: 400, content_title: '修改'},
    {...linked, seconds: 400}, {...linked, seconds: 401, content_title: '修改定向调控任务（系统联动修改）：8302',
      content_log: ['修改 出价: 104 -> 130']}, {...bid, operator: '乙投手', seconds: 680}];
  save(account, entries);
  save(account, entries.toReversed());
  save(other, []);
  db.exec('PRAGMA query_only=ON');
  const result = read(), legacy = activity.read(room, permitted, now);
  assert.equal(result.complete, true);
  assert.equal(result.availableAt, checked);
  assert.equal(activity.hasArchive(room, permitted), true);
  assert.equal(Object.hasOwn(legacy, 'sequenceMeta'), false);
  assert.deepEqual(result, {...legacy, availableAt: checked});
  assert.equal(Object.getOwnPropertyDescriptor(result, 'sequenceMeta').enumerable, false);
  assert.deepEqual(result.events.map(({action, at, previous, next, source, targetId}) =>
    [action, at, previous, next, source, targetId]), [0, 400, 680].map(n => ['bid', at(n), 10000, 12500, 'platform', projectId]));
  const [a, b, c] = result.events, {byId, blocks} = result.sequenceMeta;
  const {operator} = byId.get(a.id);
  assert.match(operator, /^[a-f0-9]{64}$/u);
  assert.deepEqual(byId.get(a.id), {operator, parent: projectId, linked: 1});
  assert.deepEqual(byId.get(b.id), {operator, parent: projectId, linked: 2});
  assert.notEqual(byId.get(c.id).operator, operator);
  assert.deepEqual(result.interference, [interval(180), interval(401)]);
  assert.deepEqual(blocks, [{...interval(180), type: 'created', eventId: a.id}, {...interval(401), type: 'linked', eventId: b.id}]);
  assert.doesNotMatch(JSON.stringify(result), /投手|私有名称|人群|sequenceMeta|operator|orders|requestHash/u);
  assert.deepEqual(createKnowledgeActivity({db}).decisions(room, permitted, now).sequenceMeta, result.sequenceMeta);
  assert.equal(db.prepare('SELECT count(*) AS n FROM td_activity_record').get().n, entries.length);
  const replay = [...store.read(room, account, endedAt - 1)];
  assert.ok(replay.some(row => row.title === '修改（联动 1 个任务）'));
  assert.ok(replay.every(row => !Object.hasOwn(row, 'projectTask') && !Object.hasOwn(row, 'ownerType')));
});

test('任务启停、出价和溢价联改保留原顺序及父项目，年龄联改与待核任务同时标记干扰', t => {
  const {save, activity, read} = fixture(t);
  const pause = {content_title: '修改调控任务：' + taskId, content_log: ['修改 启停状态: 正常 → 暂停']};
  save(account, [task, pause, {...task, seconds: 2, content_log: [...task.content_log, '修改 年龄: 20 -> 25']},
    {...pause, seconds: 3, content_title: '修改调控任务: 8891'},
    {object_type: '定向溢价任务', object_id: taskId, seconds: 4, content_title: '修改', content_log: ['增幅 4% → 22%']}]);
  save(other, []);
  const result = read();
  assert.deepEqual(result.events.map(({action, edition, targetId}) => [action, edition, targetId]),
    [['bid', 'task', taskId], ['pause', 'task', taskId], ['bid', 'task', taskId], ['pause', 'task', '8891'], ['adjust', 'task', taskId]]);
  assert.partialDeepStrictEqual(result.events[0], {previous: 11200, next: 10400, compound: true, rateBefore: 12, rateAfter: 4});
  for (const {id} of result.events.slice(0, 4)) assert.equal(result.sequenceMeta.byId.get(id).parent, projectId);
  assert.deepEqual(result.interference, [interval(2), interval(3)]);
  assert.deepEqual(result.sequenceMeta.blocks, result.interference.map(row => ({...row, type: 'other'})));
  assert.deepEqual(activity.read(room, permitted, now).events, []);
});

test('预算千位符和改名同时提价按分读取，反序、复制、复杂改动、自动来源与冲突归属不生成操作', t => {
  const {store, live, save, read} = fixture(t);
  store.remember(live, account, {standard: [{id: '8212', awemeId: 'fixture_other'}]}, at(0));
  const budget = {content_title: '修改项目预算', content_log: ['修改前：￥2,313.05 元', '修改后: 3,408.39元']};
  const ignored = [{...budget, content_log: budget.content_log.toReversed()}, {...budget, content_title: '复制预算'},
    {...budget, content_log: ['修改前 587.111', '修改后 588']}, {...bid, object_id: '8212'}, {...bid, object_id: '8998'},
    {...bid, content_log: [...bid.content_log, '修改 目标: A -> B']}, {...task, content_title: '修改调控任务: 8420'},
    ...['系统', 'API', '机器人', '托管', '未知', '自动调价'].map(operator => ({...bid, operator}))];
  save(account, [budget, {...bid, content_title: '修改', seconds: 1, content_log: [...bid.content_log, '修改 项目名称: 甲 -> 乙']},
    ...ignored.map((item, i) => ({...item, seconds: i + 2}))]);
  save(other, []);
  const {events, interference} = read();
  assert.deepEqual(events.map(row => [row.action, row.previous, row.next]), [['budget', 231305, 340839], ['bid', 10000, 12500]]);
  assert.deepEqual(interference, ignored.map((_, i) => interval(i + 2)));
});

test('跨户、跨项目、跨投手、等距新建、重复联动和金额不符均不认领', t => {
  const {save, read} = fixture(t);
  save(account, [bid, {...bid, seconds: 500}, {...created, seconds: 250}, {...created, seconds: -601},
    {...created, object_id: '8212', seconds: 3}, {...linked, operator: '乙投手', seconds: 1},
    {...linked, seconds: 1}, {...linked, seconds: 1}, {...linked, seconds: 2},
    {...linked, seconds: 501, content_log: ['修改 出价: 112 -> 140.01']}]);
  save(other, [{...linked, seconds: 1}, {...created, seconds: 2}]);
  const result = read();
  assert.equal(result.events.length, 2);
  assert.equal(result.interference.length, 10);
  assert.deepEqual(result.sequenceMeta.blocks, result.interference.map(row => ({...row, type: 'other'})));
  assert.ok([...result.sequenceMeta.byId.values()].every(m => m.linked === 0));
});

test('全户复核时刻取最晚一户，拒绝缺户、未核完、撤权、来源不符、错场、过期和缺行', t => {
  const {db, store, save, activity, read} = fixture(t);
  save(account, [bid]);
  assert.deepEqual(read(), missing);
  for (const patch of [{status: 'partial'}, {complete: false}, {through: endedAt - 2}, {truncated: true},
    {reconciled: checked - 1}, {last: now + 1}, {reconciled: now}]) {
    store.save(room, other, [], {...checkpoint, ...patch});
    assert.deepEqual(read(), missing);
  }
  store.save(room, other, [], {...checkpoint, reconciled: now - 1000, last: now});
  assert.equal(read().availableAt, now - 1000);
  assert.equal(read().events.length, 1);
  const revoked = activity.decisions(room, new Set([account]), now);
  assert.deepEqual(revoked, missing);
  assert.deepEqual(revoked.sequenceMeta, {byId: new Map(), blocks: []});
  for (const patch of [{company: 'other'}, {demo: true}, {anchorId: '888'}, {awemeId: 'other'},
    {roomId: '777'}, {status: 'LIVING'}, {endedAt: endedAt + 1}, {accountIds: [account, account]}, {accountIds: [account]},
    {orderAnalysis: {...room.orderAnalysis, source: 'crm'}}, {orderAnalysis: {...room.orderAnalysis, scope: 'window'}}]) {
    assert.deepEqual(activity.decisions({...room, ...patch}, permitted, now), missing);
  }
  assert.deepEqual(activity.decisions(room, permitted, now - 1), missing);
  assert.deepEqual(activity.decisions(room, permitted, now + 31 * day), missing);
  const next = {...room, roomId: '71235', startedAt: endedAt + 1, endedAt: endedAt + minute};
  store.save(next, account, [], {status: 'denied', last: now, retry: now + minute});
  assert.deepEqual(read(), missing);
  store.save(next, account, [], {status: 'ok', last: now, through: next.endedAt - 1, reconciled: now});
  assert.equal(read().events.length, 1);
  db.exec('DELETE FROM td_activity_record');
  assert.deepEqual(read(), missing);
});

test('缺少当场归属时只用同户历史快照辅助观察，未来、冲突和未授权的记录不能补证', t => {
  const {store, activity, save} = fixture(t);
  save(account, []);
  save(other, []);
  const prior = {...room, roomId: '71236', startedAt: startedAt - day, endedAt: endedAt - day, observedAt: now - day,
    orderAnalysis: {...room.orderAnalysis, from: startedAt - day, through: endedAt - day}};
  const earlier = rows(account, [bid]).map(row => ({...row, at: row.at - day}));
  const priorCheck = {status: 'ok', through: prior.endedAt - 1, reconciled: checked - day, last: checked - day};
  store.save(prior, account, earlier, priorCheck);
  store.save(prior, other, [], priorCheck);
  const read = at => activity.decisions(prior, permitted, at);
  assert.deepEqual(read(now - day).events, []);
  assert.deepEqual(activity.decisions(prior, new Set(), now), missing);
  assert.deepEqual(activity.decisions({...prior, mature: false}, permitted, now).events, []);
  const inferred = read(now);
  assert.equal(inferred.complete, false);
  assert.equal(inferred.ownerEvidence, 'historical');
  assert.equal(inferred.availableAt, checked);
  assert.equal(inferred.events.length, 1);
  assert.deepEqual(activity.read(prior, permitted, now).events, []);
  const conflict = {...room, roomId: '71237', awemeId: 'other'};
  store.remember({...conflict, status: 'LIVING', endedAt: null}, account,
    {standard: [{id: projectId, awemeId: conflict.awemeId}]}, at(0));
  store.save(conflict, account, [], checkpoint);
  assert.deepEqual(read(now).events, []);
});

test('无日志的同主播重叠广告归档仍阻止归因，撤回后恢复，空日志与超限整批撤回可区分', t => {
  const {archive, store, save, read} = fixture(t);
  save(account, []);
  save(other, []);
  assert.deepEqual(read(), {...missing, complete: true, availableAt: checked});
  const duplicate = {...room, roomId: '71238'};
  archive.record([duplicate], now);
  assert.deepEqual(read(), missing);
  archive.record([{...duplicate, conflict: true}], now);
  const [entry] = rows(account, [bid]);
  const batch = Array.from({length: 128}, (_, i) => ({...entry, at: at(i)}));
  store.save(room, account, batch, checkpoint);
  assert.equal(read().events.length, 128);
  store.save(room, account, [{...entry, at: at(128)}], checkpoint);
  assert.deepEqual(read(), missing);
  assert.deepEqual(read().sequenceMeta, {byId: new Map(), blocks: []});
});

test('同户同主播多个项目按当场明细核实父项目，跨项目任务、新建与联动不能认领', t => {
  const {save, read} = fixture(t);
  const second = {object_id: '8212'};
  const taskEdit = {object_id: taskId, object_type: '定向调控任务', content_title: '修改',
    content_log: ['修改 出价增幅: 12% -> 4%']};
  const unitEdit = {object_id: '8420', object_type: '单元', content_title: '修改', content_log: ['修改 预算: 700 -> 900']};
  save(account, [{...bid, ...second}, {...linked, ...second, seconds: 1}, {...task, ...second, seconds: 2},
    {...created, ...second, seconds: 3, content_title: '新建定向调控任务: ' + taskId},
    {...taskEdit, seconds: 20}, {...unitEdit, seconds: 35}]);
  save(other, []);
  const {events, sequenceMeta: {byId, blocks}} = read();
  assert.deepEqual(events.map(row => [row.targetId, byId.get(row.id).parent, byId.get(row.id).linked]),
    [['8212', '8212', 0], [taskId, projectId, 0], ['8420', '8421', 0]]);
  assert.deepEqual(blocks, [1, 2, 3].map(i => ({...interval(i), type: 'other'})));
});

test('中心在播采集先核实权限，再从同户同期明细保存归属，限流期间也能保留已核实的快照', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accounts = room.accountIds.map(accountId => ({accountId, name: null, awemes: [{accountId, awemeId}],
    detail: null, metricsAt: at(0), detailAt: at(-15)}));
  const directory = createCenterStore(db);
  directory.directory(accounts, startedAt);
  const live = {...room, status: 'LIVING', endedAt: null, observedAt: at(0)};
  const store = createActivityStore(db);
  for (const id of room.accountIds) {
    directory.setDetail(id, at(0), JSON.stringify({...detail, accountId: id}));
    store.save(live, id, [], {status: 'limited', last: at(-1), retry: at(200)});
  }
  const socketPath = join(testOutput, 'facts/offline.sock');
  const core = createOrgalphaCore({socketPath});
  assert.equal(core.canWrite(), false);
  const ocean = createOcean(core);
  const principal = 'fixture-reader';
  const grants = new Map([[principal, new Set([account])]]);
  const canRead = (reader, id, handle) => handle === awemeId && grants.get(reader)?.has(id);
  const center = createCenterActivity({db, ocean, now: () => at(0), signal: new AbortController().signal, canRead});
  try {
    const view = {company: 'orgalpha', health: {directoryReady: true, ordersEnabled: false}, accounts, rooms: [live]};
    const principals = new Map(room.accountIds.map(id => [id, principal]));
    const saved = () => db.prepare("SELECT accountId FROM td_activity_session WHERE owners<>'[]'").all().map(row => row.accountId);
    center.collect({...view, company: 'other'}, principals);
    center.collect({...view, rooms: [live, live]}, principals);
    center.collect({...view, accounts: [{...accounts[0], awemes: [{awemeId, accountId: other}]}, accounts[1]]}, principals);
    assert.deepEqual(saved(), []);
    center.collect(view, principals);
    assert.deepEqual(saved(), [account]);
  } finally {
    await center.close();
  }
  for (const id of permitted) store.save(room, id, rows(id, [bid]), checkpoint);
  const source = createKnowledgeActivity({db}).decisions(room, permitted, now);
  assert.deepEqual(source.events.map(e => e.accountId), [account]);
  assert.deepEqual(source.interference, [interval(0)]);
});

test('兼容没有版别或父项目的旧快照，身份参数齐全时无需订单绑定，缺少任务归属时保留干扰', t => {
  const {db, activity, save} = fixture(t);
  save(account, [bid, {...task, seconds: 5}]);
  save(other, []);
  const identity = {roomId: room.roomId, startedAt, endedAt, anchorId: room.anchorId, awemeId, accountIds: room.accountIds};
  const update = db.prepare('UPDATE td_activity_session SET owners=? WHERE accountId=?');
  update.run(JSON.stringify([[projectId, awemeId], [taskId, awemeId]]), account);
  const original = activity.decisions(identity, permitted, now);
  assert.deepEqual(original.events.map(row => row.edition), ['project', 'task']);
  assert.deepEqual(original.interference, [interval(5)]);
  update.run(JSON.stringify([[projectId, awemeId, 'standard'], [taskId, awemeId, 'task']]), account);
  const typed = activity.decisions(identity, permitted, now);
  assert.deepEqual(typed.events.map(row => row.edition), ['standard', 'task']);
  assert.deepEqual(typed.interference, []);
  assert.ok(typed.events.every(row => typed.sequenceMeta.byId.get(row.id).parent === projectId));
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});
