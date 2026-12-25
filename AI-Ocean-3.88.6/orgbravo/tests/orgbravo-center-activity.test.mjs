import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {activityPlan, activityWindow, commitActivity, createCenterActivity, deferActivity,
  platformRecords} from '../src/orgbravo/center-activity.mjs';
import {activityKey, createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {checkedPlatformActivity} from '../src/orgbravo/client-center.mjs';
import {operationLogBatch, operationLogPage, operationLogWindow} from '../src/orgbravo/ocean-logs.mjs';
import {createOcean, createOrgbravoGet} from '../src/orgbravo/ocean.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';

const accountId = '9012345678901234567';
const other = '9012345678901234568';
const awemeId = '101001';
const roomId = '7719000000000000001';
const start = Date.parse('2026-12-14T23:59:59+08:00');
const end = start + 3000;
const room = {roomId, startedAt: start, endedAt: end, accountIds: [accountId, other], status: 'END', anchorId: '89', awemeId};
const state = {health: {directoryReady: true}, rooms: [room], controlAccountIds: [accountId],
  accounts: [accountId, other].map(id => ({accountId: id, awemes: [{awemeId}]}))};
const detail = {
  standard: [{id: '21', projectId: '21', awemeId}],
  marketing: [{id: '22', projectId: '20', awemeId}, {id: '23', projectId: '30', awemeId: '101002'}],
  tasks: [{id: '25', projectId: '21'}],
  materials: [{id: '27', adId: '22'}, {id: '28', adId: '22'}, {id: '28', adId: '23'}],
};

function readRows() {
  const logs = [
    ['2026-12-14 23:59:58', '11', '22'],
    ['2026-12-14 23:59:59', '11', '22'],
    ['2026-12-14 23:59:59', '11', '22'],
    ['2026-12-14 23:59:59', '12', '25'],
    ['2026-12-15 00:00:00', '系统', '27'],
    ['2026-12-15 00:00:00', '其他直播间', '23'],
    ['2026-12-15 00:00:01', 'API', '20'],
    ['2026-12-15 00:00:01', '', '28'],
    ['2026-12-15 00:00:02', '13', '21'],
  ].map(([create_time, operator, object_id]) => ({create_time, operator, object_id, advertiser_id: accountId,
    content_log: ['正常 → 暂停'], opt_ip: '192.0.2.1'}));
  const page_info = {page: 1, page_size: 20, total_number: logs.length, total_page: 1};
  const page = operationLogPage({logs, page_info}, accountId, operationLogWindow(start - 1000, end));
  assert.equal(page.partial, false);
  return page.entries.map(entry => entry.row);
}

test('超长场次从最近七天逐段补至开播，整秒窗口不重叠、不漏读', () => {
  const week = 7 * 86_400_000;
  const latest = activityWindow(start, start + week + 321);
  const older = activityWindow(start, latest.from - 1);
  const a = operationLogWindow(latest.from, latest.through);
  const b = operationLogWindow(older.from, older.through);
  assert.equal(a.through, start + week);
  assert.equal(b.from, start);
  assert.equal(a.from, b.through + 1000);
});

const living = {...room, endedAt: null, status: 'LIVING'};
const checked = start + 3600_000;

function finish(entry, target, at, rows, partial) {
  const scan = activityPlan(entry, target, at);
  assert.ok(scan);
  entry.last = at;
  commitActivity(entry, {...scan, rows, partial}, target.startedAt);
  return scan;
}

test('前台每 10 秒读取快照，在播一小时每户启动 120 轮，其中 6 轮回查全场', () => {
  const entry = {rows: []};
  const full = [], incremental = [];
  for (let seconds = 0; seconds < 3600; seconds += 10) {
    const at = checked + seconds * 1000;
    if (seconds % 30) {
      assert.equal(activityPlan(entry, living, at), undefined);
      continue;
    }
    const scan = finish(entry, living, at, [], false);
    if (scan.from === start) full.push(seconds);
    else incremental.push(scan.through + 1 - scan.from);
    for (const extra of [0, 1, 8000, 29_999]) assert.equal(activityPlan(entry, living, at + extra), undefined);
  }
  assert.deepEqual(full, [0, 600, 1200, 1800, 2400, 3000]);
  assert.deepEqual(incremental, Array(114).fill(150_000));
  assert.equal(activityPlan({...entry, pending: true}, living, checked + 3600_000), undefined);
});

test('增量替换重叠区间，迟到记录补入，同秒同对象的重复次数不随刷新增长', () => {
  const [row] = readRows();
  const old = {...row, at: start};
  const same = {...row, at: checked - 120_000};
  const late = {...row, at: checked - 1000, operator: '补入'};
  const entry = {rows: []};
  finish(entry, living, checked, [old, same, same], false);
  const scan = finish(entry, living, checked + 30_000, [same, same, late], false);
  assert.equal(scan.from, same.at);
  assert.deepEqual(entry.rows, [late, same, same, old]);
  const latest = {...row, at: checked + 40_000};
  finish(entry, living, checked + 60_000, [latest], true);
  assert.deepEqual(entry.rows, [latest, late, same, same, old]);
  assert.equal(entry.status, 'partial');
  const repair = finish(entry, living, checked + 90_000, [latest, late, same, same, old], false);
  assert.equal(repair.from, start);
  assert.equal(entry.status, 'ok');
  assert.deepEqual(entry.rows, [latest, late, same, same, old]);
});

test('部分返回仍补齐延迟到达的同秒记录，持续缺页也不反复重扫整场', () => {
  const entry = {rows: []};
  finish(entry, living, checked, [], false);
  const late = {...readRows()[0], at: checked - 1000};
  finish(entry, living, checked + 30_000, [late], true);
  assert.deepEqual(entry.rows, [late]);
  finish(entry, living, checked + 60_000, [late, late], true);
  const next = finish(entry, living, checked + 90_000, [late], true);
  assert.ok(next.from > start);
  assert.deepEqual(entry.rows, [late, late]);
  assert.equal(entry.status, 'partial');
  const ended = {...room, endedAt: checked + 100_000};
  finish(entry, ended, ended.endedAt, [late], true);
  assert.equal(activityPlan(entry, ended, ended.endedAt + 299_999), undefined);
  finish(entry, ended, ended.endedAt + 300_000, [], true);
  assert.equal(activityPlan(entry, ended, ended.endedAt + 3600_000), undefined);
  assert.deepEqual(entry.rows, [late, late]);
  assert.equal(entry.status, 'partial');
});

test('暂停直播时降低频率，下播按最终边界回查，五分钟后再核对一次即停止', () => {
  const entry = {rows: []};
  const paused = {...living, status: 'PAUSE'};
  finish(entry, living, checked, [], false);
  assert.equal(activityPlan(entry, paused, checked + 59_999), undefined);
  assert.ok(activityPlan(entry, living, checked + 30_000));
  finish(entry, paused, checked + 60_000, [], false);
  const endedAt = checked + 62_000;
  const ended = {...room, endedAt};
  const first = finish(entry, ended, endedAt + 1, [], false);
  assert.deepEqual(first.window, {from: start, through: endedAt - 1});
  assert.equal(activityPlan(entry, ended, endedAt + 299_999), undefined);
  const final = finish(entry, ended, endedAt + 300_000, [], false);
  assert.deepEqual(final.window, first.window);
  assert.equal(activityPlan(entry, ended, endedAt + 3600_000), undefined);
  const later = {rows: []};
  finish(later, ended, endedAt + 301_000, [], false);
  assert.equal(activityPlan(later, ended, endedAt + 400_000), undefined);
});

test('限流取较长的等待时间，连续异常逐步退避，续读保留窗口，拒绝授权立即清空', () => {
  const entry = {rows: []};
  finish(entry, living, checked, readRows(), false);
  entry.scan = activityPlan(entry, living, checked + 30_000);
  entry.last = checked + 30_000;
  deferActivity(entry, entry.last, 'limited', 95_000);
  assert.equal(activityPlan(entry, living, entry.last + 94_999), undefined);
  assert.equal(activityPlan(entry, living, entry.last + 95_000), entry.scan);
  for (const delay of [60_000, 120_000, 240_000, 300_000, 300_000]) {
    const at = entry.retry;
    deferActivity(entry, at, 'error', null);
    assert.equal(entry.retry, at + delay);
    assert.equal(entry.through, checked - 1);
    assert.deepEqual(entry.rows, readRows().sort((a, b) => b.at - a.at));
  }
  deferActivity(entry, entry.retry, 'denied', null);
  assert.equal(entry.scan, null);
  assert.deepEqual(entry.rows, []);
  assert.equal(entry.through, null);
  assert.equal(activityPlan(entry, living, entry.retry).from, start);
});

test('开播含、下播不含，跨日按对象归属，保留同秒重复操作和多名操作人', () => {
  const rows = readRows();
  const records = platformRecords(rows, accountId, room, detail);
  assert.deepEqual(records.map(row => row.operator), ['API', '', '系统', '11', '11', '12']);
  assert.deepEqual(records.map(row => row.source), ['automatic', 'unknown', 'automatic', 'operator', 'operator', 'operator']);
  assert.deepEqual(records.map(row => row.scope), ['room', 'account', 'room', 'room', 'room', 'room']);
  assert.equal(records[0].at, end - 1000);
  assert.equal(records.at(-1).at, start);
  assert.equal(new Set(records.map(row => row.id)).size, records.length);
  assert.deepEqual(platformRecords(rows, accountId, room, detail), records);
  assert.ok(platformRecords(rows, other, room, null).every(row => row.scope === 'account' &&
    !records.some(candidate => candidate.id === row.id)));
  assert.doesNotMatch(JSON.stringify(records), /opt_ip|192\.0\.2\.1/u);
});

function visibilityRows() {
  const create_time = '2026-12-15 00:00:00';
  const content_log = ['新增 主页可见性: 【素材id: 7719000000000000123 主页单次可见】'];
  const logs = [['单元', '22'], ['素材', '7719000000000000123']].map(([object_type, object_id]) => ({
    advertiser_id: accountId, create_time, object_type, object_id, operator: '12', content_title: '修改', content_log,
  }));
  const page_info = {page: 1, page_size: 20, total_number: 2, total_page: 1};
  return operationLogPage({logs, page_info}, accountId, operationLogWindow(start, end)).entries.map(item => item.row);
}

test('同户同秒同人的单元和素材变更只展示一次，顺序及素材归属补齐不改变单元日志 ID', () => {
  const [ad, video] = visibilityRows();
  const one = {marketing: [{id: ad.objectId, awemeId}]};
  const expected = platformRecords([ad], accountId, room, one);
  const known = {...one, materials: [{id: video.objectId, adId: ad.objectId}]};
  for (const owners of [one, known]) {
    assert.deepEqual(platformRecords([video, ad], accountId, room, owners), expected);
    assert.deepEqual(platformRecords([ad, video], accountId, room, owners), expected);
  }
  const another = [ad, video].map(row => ({...row, operator: '13'}));
  const separate = platformRecords([video, ...another, ad], accountId, room, one);
  assert.deepEqual(separate.map(row => row.operator).sort(), ['12', '13']);
  assert.ok(separate.every(row => row.objectType === '单元' && row.changes[0].includes(video.objectId)));
  const deletion = [ad, video].map(row => ({...row, title: '删除',
    changes: ['删除 主页可见性：【素材ID：' + video.objectId + ' 主页单次可见】']}));
  assert.deepEqual(platformRecords(deletion, accountId, room, one), platformRecords([deletion[0]], accountId, room, one));
  for (const changes of [['修改 视频: 【素材ID: ' + video.objectId + ' 素材ID: 77】'], ['预算 100 → 150']]) {
    const rows = [ad, video].map(row => ({...row, changes}));
    assert.equal(platformRecords(rows, accountId, room, known).length, 2);
  }
  const shared = platformRecords([ad, video, {...ad, objectId: '23'}], accountId, room, detail);
  assert.deepEqual(shared.map(row => row.scope), ['room', 'account']);
  for (const rows of [[video], [ad, ad, video], [ad, video, video], [ad, {...ad, objectId: '99'}, video],
    [{...ad, at: start}, video], [{...ad, operator: '13'}, video], [{...ad, title: '删除'}, video],
    [ad, {...video, objectId: '7719000000000000124'}], [ad, {...video, changes: [...video.changes, '其他']}],
    [ad, {...video, changes: [video.changes[0].replace('单次可见', '不可见')]}],
    [ad, video].map(row => ({...row, operator: '系统'})), [ad, video].map(row => ({...row, operator: ''})),
    [ad, video].map(row => ({...row, changes: ['视频名称 ' + video.changes[0]]}))]) {
    const records = platformRecords(rows, accountId, room, one);
    assert.equal(records.length, rows.length);
    const materials = records.filter(row => row.objectType === '素材');
    assert.ok(materials.length && materials.every(row => row.scope === 'account'));
  }
});

function projectRows() {
  const common = {advertiser_id: accountId, create_time: '2026-12-15 00:00:00', operator: '12',
    object_type: '项目', object_id: '20'};
  const logs = [{...common, content_title: '修改', object_name: '项目甲', content_log: ['修改 项目出价: 380.00 -> 360.00']},
    ...['71', '72', '73'].map(id => ({...common, content_title: '修改定向调控任务(系统联动修改): ' + id + '(定向)',
      object_name: '定向调控任务: ' + id + '(定向)',
      content_log: [id === '73' ? '修改 出价: 513.00 -> 486.00' : '修改 出价: 418.00 -> 396.00']}))];
  const page_info = {page: 1, page_size: 20, total_number: logs.length, total_page: 1};
  return operationLogPage({logs, page_info}, accountId, operationLogWindow(start, end)).entries.map(item => item.row);
}

function visibilityBatch() {
  const [ad, material] = visibilityRows();
  const videos = ['71', '72', '73'].map(objectId => ({...material, objectId,
    changes: [material.changes[0].replace(material.objectId, objectId)]}));
  const changes = ['新增 主页可见性: ' + videos.map(row => row.changes[0].slice('新增 主页可见性: '.length)).join('')];
  return [{...ad, changes}, ...videos];
}

test('项目手动修改只收拢同秒同人同项目的明确联动，保留每个任务号和同价变更', () => {
  const [edit, ...tasks] = projectRows();
  const [task] = tasks;
  const records = rows => platformRecords(rows, accountId, room, detail);
  const manual = {...task, title: '修改定向调控任务: 81(定向)'};
  const otherProject = {...task, objectId: '21'};
  const result = records([...tasks, edit, manual, otherProject]);
  assert.deepEqual(result.slice(1), records([manual, otherProject]));
  assert.deepEqual(result[0], {...records([edit])[0], title: '修改（联动 3 个任务）',
    changes: [...edit.changes, ...tasks.flatMap(row => [row.title, ...row.changes])]});
  for (const rows of [tasks, [edit, edit, task], [edit, task, task], [edit, manual], [edit, otherProject],
    [edit, {...task, operator: '13'}], [edit, {...task, at: start}], [edit, {...task, title: task.title + ' 另有操作'}],
    [edit, {...task, changes: []}], [{...edit, changes: Array(127).fill('调整')}, task],
    [edit, task].map(row => ({...row, objectId: null})), [edit, task].map(row => ({...row, operator: '系统'}))]) {
    assert.equal(records(rows).length, rows.length);
  }
  const batch = ['31', '32', '33', '34'].map(objectId => ({...edit, objectType: '单元', objectId,
    title: '暂停', changes: ['修改 启停状态: 启用 -> 暂停']}));
  assert.deepEqual(records(batch).map(row => row.objectId), batch.map(row => row.objectId));
});

test('批量素材必须逐条唯一且变更完全一致，待核的单元不能吞掉已确认的素材', () => {
  const [unit, a, b, c] = visibilityBatch();
  const records = rows => platformRecords(rows, accountId, room, null);
  assert.deepEqual(records([a, b, c, unit]), records([unit]));
  assert.equal(records([unit])[0].scope, 'account');
  assert.equal(platformRecords([unit, a, b, c], accountId, room, {materials: [{id: a.objectId, awemeId}]}).length, 4);
  for (const rows of [[unit, a, b], [unit, a, b, c, c], [unit, a, b, c, {...unit, objectId: '24'}],
    [unit, a, b, {...c, operator: '13'}], [unit, a, b, {...c, objectId: '74'}],
    [unit, a, b, {...c, changes: [c.changes[0].replace('单次', '多次')]}],
    [{...unit, changes: [unit.changes[0] + '其他']}, a, b, c],
    [{...unit, changes: [unit.changes[0].replace('73', '72')]}, a, b, c]]) {
    assert.equal(records(rows).length, rows.length);
  }
});

test('直播和复盘的定向联动、批量素材按户合并，原始数据和待核归属不变', async t => {
  const db = new DatabaseSync(':memory:');
  createCenterStore(db).directory(room.accountIds.map(accountId => ({accountId, name: null})), start);
  const store = createActivityStore(db);
  const [edit, ...tasks] = projectRows();
  const project = {...edit, changes: ['修改 年龄: 18 -> 24', '删除 网络: 不限']};
  const linked = tasks.map(row => ({...row, changes: ['新增 不可用原因: 定向冲突', '修改 启停状态: 暂停 -> 不可用']}));
  const [unit, ...videos] = visibilityBatch();
  const copy = {...unit, title: '复制'};
  const rows = [project, ...linked, unit, copy, ...videos];
  const permitted = new Set(room.accountIds);
  const view = {...state, rooms: [living]};
  const get = createOrgbravoGet({socketPath: '/run/oe-delivery-orgbravo.sock', appId: orgbravoAppId});
  const ocean = createOcean({get, collectionAccountIds: room.accountIds});
  const lifetime = new AbortController();
  const app = createCenterActivity({db, ocean, now: () => end, signal: lifetime.signal});
  t.after(async () => { lifetime.abort(); await app.close(); db.close(); });
  store.remember(living, accountId, {marketing: [{id: unit.objectId, projectId: project.objectId, awemeId}]}, start);
  const checkpoint = {through: end - 1, last: end, reconciled: end, status: 'ok'};
  for (const id of permitted) {
    for (const incomplete of [{status: 'partial'}, {complete: false}, {truncated: true}]) {
      store.save(living, id, rows, {...checkpoint, ...incomplete});
      assert.equal([...store.read(living, id, end - 1)].length, rows.length);
    }
    store.save(living, id, rows, checkpoint);
  }
  const raw = () => db.prepare('SELECT session,id,value FROM td_activity_record ORDER BY session,id').all();
  const original = raw();
  assert.equal(original.length, rows.length * 2);
  const live = app.snapshot(view, roomId, permitted);
  assert.equal(checkedPlatformActivity(live, view, roomId, end), live);
  assert.equal(live.records.length, 6);
  for (const id of permitted) {
    const selected = live.records.filter(row => row.accountId === id);
    assert.ok(selected.every(row => row.scope === (id === accountId ? 'room' : 'account')));
    assert.deepEqual(selected.map(row => row.title), ['修改（联动 3 个任务）', '修改', '复制']);
    assert.deepEqual(selected[0].changes, [...project.changes, ...linked.flatMap(row => [row.title, ...row.changes])]);
    assert.deepEqual(selected[1].changes, unit.changes);
    store.save(room, id, rows.toReversed(), checkpoint);
  }
  assert.deepEqual(app.archive(room, permitted).records, live.records);
  assert.deepEqual(app.archive(room, new Set([other])).records, live.records.filter(row => row.accountId === other));
  assert.deepEqual(raw(), original);
});

test('同一详情编号的原文重复时只展示一次，不同编号、无编号、同编号不同变更分别保留', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  createCenterStore(db).directory([{accountId, name: null}], start);
  const store = createActivityStore(db);
  const log = {advertiser_id: accountId, create_time: '2026-12-15 00:00:00', operator: '12',
    object_type: '项目', object_id: '20', content_title: '修改', content_log: ['修改 项目出价: 380.00 -> 360.00']};
  const deadline = AbortSignal.timeout(5000);
  const batch = operationLogBatch(accountId, operationLogWindow(start, end), {deadline, cutoff: deadline, cursors: new WeakMap()});
  const first = {...log, second_log_id: '51'};
  const page_info = {page: 1, page_size: 20, total_number: 5, total_page: 1};
  batch.next();
  let step = batch.next({logs: [first, first, {...log, second_log_id: '52'}, log, log], page_info});
  for (const id of ['51', '51', '52']) {
    assert.equal(step.value.params.second_log_id, id);
    step = batch.next({log: {...log, second_log_id: id}});
  }
  assert.equal(step.done, true);
  const {rows} = step.value;
  assert.equal(rows.length, 5);
  const state = {through: end - 1, last: end, status: 'ok'};
  store.save(living, accountId, rows, state);
  assert.equal([...store.read(living, accountId, end - 1)].length, 4);
  store.save(room, accountId, rows.slice(0, 1), state);
  assert.equal([...createActivityStore(db).read(room, accountId, end - 1)].length, 4);
  assert.equal(db.prepare('SELECT count(*) n FROM td_activity_record').get().n, 5);
  rows[1].changes = ['修改 项目出价: 360.00 -> 350.00'];
  store.save(room, accountId, rows, state);
  assert.equal([...store.read(room, accountId, end - 1)].length, 5);
});

test('直播和复盘共用按户合并结果，重启、重查后仍保留两份原始日志且不越权', async t => {
  const db = new DatabaseSync(':memory:');
  createCenterStore(db).directory(room.accountIds.map(accountId => ({accountId, name: null})), start);
  const store = createActivityStore(db);
  const [ad, video] = visibilityRows();
  const data = {marketing: [{id: ad.objectId, awemeId}]};
  const report = {...data, materials: [{id: video.objectId, adId: ad.objectId}]};
  const checkpoint = {through: end - 1, last: end, reconciled: end, status: 'ok'};
  const permitted = new Set(room.accountIds);
  const view = {...state, rooms: [living]};
  const get = createOrgbravoGet({socketPath: '/run/oe-delivery-orgbravo.sock', appId: orgbravoAppId});
  const ocean = createOcean({get, collectionAccountIds: room.accountIds});
  const lifetime = new AbortController();
  const open = () => createCenterActivity({db, ocean, now: () => end, signal: lifetime.signal});
  let app = open();
  t.after(async () => { lifetime.abort(); await app.close(); db.close(); });
  for (const id of room.accountIds) {
    store.remember(living, id, id === other ? report : data, start);
    store.save(living, id, [video, ad], checkpoint);
  }
  const raw = () => db.prepare('SELECT session,id,value FROM td_activity_record ORDER BY session,id').all();
  const original = raw();
  assert.equal(original.length, 4);
  assert.equal(new Set(original.map(row => row.id)).size, 4);
  const expected = room.accountIds.flatMap(id => platformRecords([ad], id, room, data));
  const live = app.snapshot(view, roomId, permitted);
  assert.deepEqual(live.records, expected);
  assert.equal(checkedPlatformActivity(live, view, roomId, end), live);
  store.remember(living, accountId, report, start + 1000);
  assert.deepEqual(app.snapshot(view, roomId, permitted).records, expected);
  await app.close();
  for (const id of room.accountIds) store.save(room, id, [ad, video], checkpoint);
  app = open();
  assert.deepEqual(app.archive(room, permitted).records, expected);
  assert.deepEqual(app.archive(room, new Set([other])).records, [expected[1]]);
  assert.deepEqual(raw(), original);
});

test('历史可见性日志跨批恢复，遇到其他场次、归属冲突或不完整日志保留待核，不污染素材其他变更', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  createCenterStore(db).directory(room.accountIds.map(accountId => ({accountId, name: null})), start);
  const store = createActivityStore(db);
  const [ad, video] = visibilityRows();
  const one = {marketing: [{id: ad.objectId, awemeId}]};
  const state = {through: end - 1, last: end + 300_000, status: 'ok'};
  store.remember(living, accountId, one, start);
  store.save(room, accountId, [video, {...video, at: start}], state);
  store.save(room, other, [ad], state);
  const replay = createActivityStore(db);
  const scopes = () => [...replay.read(room, accountId, end - 1)].filter(r => r.objectType === '素材').map(r => r.scope);
  assert.deepEqual(scopes(), ['account', 'account']);
  store.save(room, accountId, [ad], {...state, status: 'partial'});
  assert.deepEqual(scopes(), ['account', 'account']);
  store.save(room, accountId, [ad], state);
  const before = db.prepare('SELECT total_changes() n').get().n;
  assert.deepEqual(scopes(), ['account']);
  assert.deepEqual([...replay.read(room, accountId, end - 1)].map(row => row.objectId), [ad.objectId, video.objectId]);
  assert.equal(db.prepare('SELECT total_changes() n').get().n, before);
  const second = {...room, roomId: '7719000000000000002', awemeId: '101002'};
  store.save({...second, startedAt: video.at + 1000}, accountId, [], state);
  assert.deepEqual(scopes(), ['account']);
  store.save(second, accountId, [video], state);
  assert.deepEqual(scopes(), ['account', 'account']);
  store.save({...second, endedAt: video.at}, accountId, [], state);
  assert.deepEqual(scopes(), ['account']);
  store.remember(living, accountId, {materials: [{id: video.objectId, awemeId},
    {id: video.objectId, awemeId: second.awemeId}]}, start + 1000);
  assert.deepEqual(scopes(), ['account', 'account']);
});

test('桌面校验仅接收当前场次、可见账户、有效截止时间内的日志，拒收额外字段', () => {
  const records = platformRecords(readRows(), accountId, room, detail);
  const accounts = [{accountId, status: 'ok', through: end - 1}, {accountId: other, status: 'denied', through: null}];
  const data = {roomId, startedAt: start, accounts, records};
  const check = (input, view) => checkedPlatformActivity(input, view, roomId, end);
  assert.equal(check(data, state), data);
  for (const view of [{...state, rooms: [room, room]}, {...state, accounts: state.accounts.slice(1)},
    {...state, health: {directoryReady: false}}, {...state, demo: true}]) assert.equal(check(data, view), undefined);
  for (const changes of [{startedAt: start + 1}, {roomId: '901'}, {accounts: [accounts[0], accounts[0]]},
    {accounts: [{...accounts[0], through: end}, accounts[1]]}, {records: [...records, records[0]]}]) {
    assert.equal(check({...data, ...changes}, state), undefined);
  }
  for (const changes of [{accountId: other}, {at: start - 1}, {at: end}, {opt_ip: '192.0.2.1'}, {source: 'manual'}]) {
    assert.equal(check({...data, records: [{...records[0], ...changes}]}, state), undefined);
  }
});

test('真实中心库在设备不具备日志权限、场次不唯一或抖音号失效时不发起采集', async t => {
  const db = new DatabaseSync(':memory:');
  createCenterStore(db);
  const get = createOrgbravoGet({socketPath: '/run/oe-delivery-orgbravo.sock', appId: orgbravoAppId});
  const ocean = createOcean({get, collectionAccountIds: room.accountIds});
  const lifetime = new AbortController();
  const service = createCenterActivity({db, ocean, now: () => end, signal: lifetime.signal});
  t.after(async () => { lifetime.abort(); await service.close(); db.close(); });
  const unavailable = new Set();
  const denied = service.snapshot(state, roomId, unavailable);
  assert.deepEqual(denied.accounts.map(row => row.status), ['denied', 'denied']);
  assert.deepEqual(denied.records, []);
  const allowed = new Set(room.accountIds);
  for (const changes of [{rooms: [room, room]}, {accounts: state.accounts.slice(1)}, {demo: true},
    {accounts: state.accounts.map(row => ({...row, awemes: [{awemeId, valid: false}]}))},
    {rooms: [{...room, endedAt: null}]}, {health: {directoryReady: true, collectorError: true}}]) {
    assert.equal(service.snapshot({...state, ...changes}, roomId, allowed), undefined);
  }
  lifetime.abort();
  assert.equal(service.snapshot(state, roomId, allowed), undefined);
});

test('已确认操作在明细清除、补查空页、中心重启后仍可复盘，按原场次、授权与北京时间清理', async t => {
  const db = new DatabaseSync(':memory:');
  const center = createCenterStore(db);
  const ids = room.accountIds.map(accountId => ({accountId, name: null}));
  center.directory(ids, start);
  const store = createActivityStore(db);
  const rows = readRows();
  const through = end - 1, last = end + 300_000;
  center.setDetail(accountId, start, JSON.stringify(detail));
  store.remember(living, accountId, center.detail(accountId), start);
  store.save(living, accountId, rows, {through, last: through, status: 'ok', reconciled: through});
  store.remember(living, accountId, {marketing: [{id: '22', awemeId: null}]}, start + 1000);
  store.remember(living, accountId, {marketing: []}, start + 2000);
  center.directory(ids, last);
  assert.equal(center.detail(accountId), null);
  store.save(room, accountId, [], {through, last, status: 'ok', reconciled: last});
  store.save(room, other, [], {through, last, status: 'ok', reconciled: last});
  const controller = new AbortController();
  const ocean = createOcean({get: createOrgbravoGet({socketPath: '/run/oe-delivery-orgbravo.sock', appId: orgbravoAppId}),
    collectionAccountIds: room.accountIds});
  const app = createCenterActivity({db, ocean, now: () => last + 86_400_000, signal: controller.signal});
  t.after(async () => { controller.abort(); await app.close(); db.close(); });
  const permitted = new Set(room.accountIds);
  const expected = platformRecords(rows, accountId, room, detail);
  const result = app.archive(room, permitted);
  assert.deepEqual(result.records, expected);
  assert.deepEqual(result.accounts.map(row => row.status), ['ok', 'ok']);
  assert.equal(app.snapshot(state, roomId, permitted).records.length, expected.length);
  assert.equal(app.archive(room, new Set([other])).records.length, 0);
  for (const changes of [{roomId: '77'}, {awemeId: '89'}, {anchorId: '100'}, {startedAt: start + 1}]) {
    assert.deepEqual(app.archive({...room, ...changes}, permitted).records, []);
  }
  const earlier = app.archive({...room, endedAt: start + 1000}, permitted);
  assert.ok(earlier.records.length && earlier.records.every(row => row.at === start));
  assert.ok(earlier.accounts.every(row => row.status === 'partial'));
  const next = {...room, roomId: '77', startedAt: end, endedAt: last};
  store.save(next, accountId, [], {through: null, last, status: 'denied', retry: last + 300_000});
  assert.deepEqual(app.archive(room, permitted).records, []);
  store.save(next, accountId, [], {through: last - 1, last: last + 300_000, status: 'ok', reconciled: last + 300_000});
  assert.deepEqual(app.archive(room, permitted).records, expected);
  store.expire(end + 29 * 86_400_000);
  assert.deepEqual(app.archive(room, permitted).records, expected);
  store.expire(end + 30 * 86_400_000);
  assert.deepEqual(app.archive(room, permitted).records, []);
  assert.equal(db.prepare('SELECT count(*) n FROM td_activity_record').get().n, 0);
});

test('同户不同主播复用素材时按冲突证据待核，日志先到或明细先到结果一致', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const center = createCenterStore(db);
    center.directory([{accountId, name: null}], start);
    const store = createActivityStore(db);
    const rows = readRows().filter(row => row.objectId === '28');
    const one = {...detail, materials: [{id: '28', adId: '22'}]};
    const checkpoint = {through: end - 1, last: end, status: 'ok'};
    for (let k = 1; k <= 3; k++) {
      const live = {...living, roomId: String(k)};
      if (k === 1) store.save(live, accountId, rows, checkpoint);
      store.remember(live, accountId, k === 3 ? detail : one, start);
      if (k !== 1) store.save(live, accountId, rows, checkpoint);
      const scope = () => [...store.read(live, accountId, end - 1)][0].scope;
      assert.equal(scope(), k === 3 ? 'account' : 'room');
      store.remember(live, accountId, detail, start + 1000);
      store.remember(live, accountId, one, start + 2000);
      assert.equal(scope(), 'account');
    }
    center.revoke(accountId);
    assert.equal(db.prepare('SELECT count(*) n FROM td_activity_record').get().n, 0);
  } finally { db.close(); }
});

test('无人查看按两分钟增量、三十分钟全场，限流冷却跨进程且下播后不反复扫描', () => {
  const entry = {rows: []};
  let rounds = 0, full = 0;
  for (let seconds = 0; seconds < 3600; seconds++) {
    const at = checked + seconds * 1000;
    const scan = activityPlan(entry, living, at, 120_000);
    if (!scan) continue;
    rounds++;
    if (scan.from === start) full++;
    entry.last = at;
    commitActivity(entry, scan, start);
  }
  assert.deepEqual([rounds, full], [30, 2]);
  const db = new DatabaseSync(':memory:');
  try {
    createCenterStore(db).directory([{accountId, name: null}], start);
    const store = createActivityStore(db);
    deferActivity(entry, entry.last, 'limited', 400_000);
    store.save(living, accountId, [], entry);
    const recovered = createActivityStore(db).state(activityKey(living, accountId));
    assert.equal(activityPlan(recovered, living, entry.last + 399_999), undefined);
    assert.ok(activityPlan(recovered, living, entry.last + 400_000));
  } finally { db.close(); }
});
