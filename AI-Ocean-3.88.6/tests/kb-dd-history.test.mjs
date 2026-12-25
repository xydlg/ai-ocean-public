import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {adRooms} from '../orgalpha/src/orgalpha/ad-knowledge.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {controlStore} from '../orgalpha/src/orgalpha/control-store.mjs';
import {createKnowledgeAccess} from '../orgalpha/src/orgalpha/knowledge-access.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {createTeam} from '../orgalpha/src/orgalpha/team.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const day = '2026-12-15', minute = 60_000, endedAt = Date.parse(day + 'T15:00:00+08:00');
const at = endedAt + 16 * minute, ids = ['105', '106'], awemeId = 'history_dd';
const policy = {mode: 'ad', adScope: 'account', ordersEnabled: false, targetCostFen: 200, targetCount: 20};
function report(accountIds, patch = {}, settings = policy) {
  const room = {company: 'orgalpha', roomId: '801', anchorId: '901', awemeId, accountIds, startedAt: endedAt - 60 * minute,
    endedAt, observedAt: at, status: 'END', adEligible: true, dataIssue: 'binding', ...patch};
  room.adSamples = accountIds.map(accountId => ({accountId, at: room.observedAt, paid: 10, fen: 1800}));
  room.orderAnalysis = resolveOrderAnalysis(room, settings, room.observedAt);
  return room;
}
const original = report(ids);
const smaller = report(ids.slice(0, 1), {observedAt: at + 1});
const accounts = ids.map(accountId => ({accountId, awemes: [{awemeId}]}));
const renewed = [{accountId: ids[0], awemes: [{awemeId: 'new_handle'}]}, {accountId: ids[1], awemes: []}];
function view(rooms, directory = renewed, asOf = at + 20) {
  return {company: 'orgalpha', asOf, accounts: directory, rooms, health: {directoryReady: true, ordersEnabled: false}};
}
function history(db, full, allowed = ids) {
  return adRooms(db, full, allowed, full.asOf, {history: true}).get(original.roomId);
}
function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const archive = createAdArchive(db);
  archive.record([original], at);
  return {db, archive};
}

test('缩组后反复采集和重启保留已核验整场，原复盘接口和默认目录仍然严格', t => {
  const work = mkdtempSync(fileURLToPath(new URL('./dd-history-', import.meta.url)));
  const file = join(work, 'history.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(work, {recursive: true, force: true});
  });
  const archive = createAdArchive(db);
  archive.record([original], at);
  archive.record([smaller], at + 1);
  archive.record([smaller], at + 2);
  assert.deepEqual(archive.read(day, ids, at + 2).rows, []);
  db.close();
  db = new DatabaseSync(file);
  const restarted = createAdArchive(db);
  restarted.record([], at + 10);
  db.exec('PRAGMA query_only=ON');
  assert.deepEqual(db.prepare('SELECT active,revision,recordedAt FROM dd_ad_archive').all().map(r => ({...r})),
    [{active: 1, revision: 0, recordedAt: at}]);
  for (const full of [view([smaller]), view([]), view([smaller], accounts)]) {
    assert.equal(adRooms(db, full, ids, full.asOf).size, 0);
    assert.partialDeepStrictEqual(history(db, full), {roomId: original.roomId, accountIds: ids, anchorId: '901',
      company: 'orgalpha', status: 'END', observedAt: at, mature: true, corrected: false,
      orderAnalysis: {source: 'ad', scope: 'room', count: 20, spendFen: 3600, targetCostFen: 200, targetCount: 20}});
    assert.equal(history(db, full, [ids[0]]), undefined);
  }
});

test('首次复查暂缺覆盖只读取历史；当前目录撤权、异常、跨公司、失效和演示一律拒绝', t => {
  const {db, archive} = database(t);
  const cold = report(ids, {adEligible: false, dataIssue: 'coverage'});
  assert.equal(cold.orderAnalysis.source, 'none');
  archive.record([cold], at + 1);
  assert.equal(history(db, view([cold])).orderAnalysis.count, 20);
  assert.equal(history(db, view([]), []), undefined);
  assert.equal(history(db, view([], renewed.slice(0, 1))), undefined);
  for (const patch of [{company: 'orgbravo'}, {demo: true}, {valid: false}, {awemes: null},
    ...[{valid: false}, {company: 'orgbravo'}, {accountId: ids[1]}, {demo: true}].map(value =>
      ({awemes: [{awemeId, ...value}]}))]) {
    assert.equal(history(db, view([], [{...renewed[0], ...patch}, renewed[1]])), undefined);
  }
  for (const patch of [{company: 'orgbravo'}, {demo: true}, {accounts: [...accounts, accounts[0]]},
    ...[{ordersEnabled: true}, {directoryReady: false}, {collectorError: true}].map(health =>
      ({health: {...view([]).health, ...health}}))]) {
    assert.throws(() => history(db, {...view([]), ...patch}), {status: 503});
  }
  assert.throws(() => adRooms(db, view([]), ids, at + 500_000, {history: true}), {status: 503});
  assert.throws(() => history(db, view([]), ids.concat(ids[0])), {status: 503});
  assert.equal(history(db, view([], renewed, at + 30 * 86400000)), undefined);
});

test('缺绑定不能补在播和暂停权限，同号状态冲突、重复房间和换主播不可替代原记录', t => {
  const {db} = database(t);
  for (const status of ['LIVING', 'PAUSE']) {
    const live = report(ids, {status, endedAt: null, roomId: '803'});
    assert.deepEqual([...adRooms(db, view([live]), ids, at + 20, {history: true}).keys()], []);
    assert.equal(adRooms(db, view([live], accounts), ids, at + 20, {history: true}).get('803').status, status);
    assert.equal(history(db, view([{...live, roomId: original.roomId}])), undefined);
  }
  assert.equal(history(db, view([smaller, smaller])), undefined);
  for (const patch of [{anchorId: '902'}, {awemeId: 'another'}, {startedAt: original.startedAt - 1},
    {endedAt: endedAt - 1}, {company: 'orgbravo'}, {demo: true}, {corrected: true},
    {conflict: true}, {adConflict: true}, {reportRegressed: true}, {mixed: true}, {incomplete: true}, {overlap: true},
    {accountIds: ['999']}, {observedAt: at + 100},
    ...[{source: 'none'}, {source: 'crm'}, {scope: 'window'}, {mode: 'auto'}, {targetCostFen: 204},
      {targetCount: 19}, {costFen: 2}, {covered: 0}, {count: 30, costFen: 60}].map(fields =>
      ({orderAnalysis: {...smaller.orderAnalysis, ...fields}}))]) {
    assert.equal(history(db, view([{...smaller, ...patch}])), undefined, JSON.stringify(patch));
  }
  for (const patch of [{anchorId: '902'}, {awemeId: 'another'}, {}]) {
    assert.equal(history(db, view([{...original, roomId: '802', ...patch}])), undefined);
  }
});

test('真实订正只保留最新核算且不成熟，原户组恢复后不能用旧版、损坏或缺失的修订链', t => {
  const {db, archive} = database(t);
  archive.record([smaller], at + 1);
  const revised = {...original, observedAt: at + 2, orderAnalysis: {...original.orderAnalysis, count: 18, costFen: 200}};
  archive.record([revised], at + 2);
  archive.record([original], at + 3);
  assert.equal(archive.read(day, ids, at + 4).rows[0].orderAnalysis.count, 18);
  assert.equal(history(db, view([original])), undefined);
  archive.record([smaller], at + 4);
  assert.partialDeepStrictEqual(history(db, view([])), {mature: false, corrected: true, orderAnalysis: {count: 18}});
  db.exec('UPDATE dd_ad_archive SET active=0 WHERE revision=1; UPDATE dd_ad_archive SET active=1 WHERE revision=0');
  assert.equal(history(db, view([])), undefined);
  db.exec('UPDATE dd_ad_archive SET active=0 WHERE revision=0; UPDATE dd_ad_archive SET active=1 WHERE revision=1');
  db.exec('DELETE FROM dd_ad_archive WHERE revision=0');
  assert.equal(history(db, view([])), undefined);
});

test('撤销后缺报不可恢复，目录换新不掩盖冲突、换源和目标变更', t => {
  for (const patch of [{conflict: true}, {reportRegressed: true}, {anchorId: '902'}, {adConflict: true},
    {incomplete: true}, {mixed: true}, {overlap: true}, {accountIds: ['107']},
    ...[{scope: 'window'}, {source: 'crm'}, {targetCount: 99}, {mode: 'auto'}].map(change =>
      ({orderAnalysis: {...smaller.orderAnalysis, ...change}}))]) {
    const {db, archive} = database(t);
    archive.record([smaller], at + 1);
    archive.record([{...smaller, ...patch}], at + 2);
    archive.record([smaller], at + 3);
    archive.record([], at + 4);
    assert.equal(history(db, view([])), undefined, JSON.stringify(patch));
    assert.equal(db.prepare('SELECT active FROM dd_ad_archive').get().active, 0);
  }
});

test('归档原始身份、观测时间与目标受完整性校验，未成熟场次不随读时钟自动成熟', t => {
  for (const sql of ["payload=json_set(payload,'$.anchorId','902')",
    "payload=json_set(payload,'$.orderAnalysis.targetCount',222)", "payload='{'",
    "payload=json_set(payload,'$.demo',1)", 'recordedAt=recordedAt+1', 'revision=1']) {
    const {db} = database(t);
    db.exec('UPDATE dd_ad_archive SET ' + sql);
    assert.equal(history(db, view([])), undefined);
    assert.equal(adRooms(db, view([], accounts), ids, at + 20).size, 0);
  }
  const {db, archive} = database(t);
  const early = report(ids, {roomId: '808', observedAt: endedAt + 1});
  archive.record([early], at + 1);
  assert.equal(adRooms(db, view([]), ids, at + 20, {history: true}).get('808').mature, false);
});

test('旧版活动归档须经同场独立身份复核，撤回状态不自行补录，历史日志冲突即隐藏', t => {
  const {db, archive} = database(t);
  const [legacy] = archive.read(day, ids, at).rows;
  assert.deepEqual(Object.keys(legacy), ['roomId', 'awemeId', 'anchorName', 'accountIds', 'startedAt', 'endedAt',
    'observedAt', 'ordersAt', 'sessionSpendFen', 'orderCount', 'orderAnalysis']);
  db.prepare('UPDATE dd_ad_archive SET payload=?').run(JSON.stringify(legacy));
  assert.equal(history(db, view([])), undefined);
  const directory = createCenterStore(db);
  directory.directory(accounts.map(({accountId}) => ({accountId, name: null})), original.startedAt);
  const logs = createActivityStore(db);
  const live = {...original, status: 'LIVING', endedAt: null};
  for (const id of ids) logs.remember(live, id, {standard: [{id: '710', projectId: '710', awemeId}]}, original.startedAt + 1);
  assert.equal(history(db, view([])).anchorId, original.anchorId);
  db.exec('UPDATE dd_ad_archive SET active=0');
  archive.record([smaller], at + 1);
  assert.equal(history(db, view([])), undefined);
  db.exec('UPDATE dd_ad_archive SET active=1');
  archive.record([smaller], at + 2);
  assert.equal(history(db, view([smaller])).anchorId, original.anchorId);
  logs.remember({...live, anchorId: '902'}, ids[0], {standard: [{id: '710', projectId: '710', awemeId}]}, original.startedAt + 2);
  assert.equal(history(db, view([])), undefined);
});

test('真实设备知识库授权按每次请求重新求交，缩组后收回查看户或知识库权限立即不可见', t => {
  const {db, archive} = database(t);
  const now = () => at + 20;
  const roster = createRoster({db, now});
  controlStore(db);
  const team = createTeam({db, now, label: roster.label});
  const byId = new Map(['admin', 'reader'].map(id => [id, {id, accountIds: ids, controlAccountIds: [],
    expiresAt: null, tokenHash: randomBytes(32).toString('hex')}]));
  team.configure({byId}, ['admin'], null, []);
  const access = createKnowledgeAccess({db, now, team});
  const scope = new Set(ids), full = view([smaller]);
  const grant = accountIds => {
    const admin = team.byId('admin');
    const {version, operators} = access.dispatch(admin, scope, {action: 'permissions'}, full);
    const {deviceId, confirmation} = operators.find(row => row.deviceId === 'reader');
    access.dispatch(admin, scope, {action: 'grant', accountIds, version, deviceId, confirmation}, full);
  };
  const read = (allowed, currentScope = scope) => {
    const {accountIds} = access.scope(team.byId('reader'), currentScope, allowed);
    return history(db, full, accountIds);
  };
  archive.record([smaller], at + 1);
  assert.equal(read(ids), undefined);
  grant(ids);
  assert.equal(read(ids).mature, true);
  assert.equal(read(ids.slice(1)), undefined);
  assert.equal(read(ids, new Set(ids.slice(1))), undefined);
  grant(ids.slice(0, 1));
  assert.equal(read(ids), undefined);
  grant([]);
  assert.equal(read(ids), undefined);
  assert.deepEqual(team.byId('reader').controlAccountIds, []);
});

test('即使当前目录仍有完整绑定，也要复核历史身份、目标、目录时效和修订链', t => {
  const {db, archive} = database(t);
  const linked = view([], accounts);
  assert.equal(history(db, linked).anchorId, original.anchorId);
  assert.equal(history(db, view([], [{...accounts[0], awemes: [{awemeId, anchorId: '902'}]}, accounts[1]])), undefined);
  assert.equal(history(db, view([{...original, roomId: '802', anchorId: '902'}], accounts)), undefined);
  for (const directoryAt of [at - 300_000, at + 21]) {
    assert.throws(() => history(db, {...linked, health: {...linked.health, directoryAt}}), {status: 503});
  }
  archive.record([report(ids, {observedAt: at + 1}, {...policy, targetCount: 21})], at + 1);
  assert.partialDeepStrictEqual(history(db, linked), {corrected: true, mature: false, orderAnalysis: {targetCount: 21}});
  db.exec("UPDATE dd_ad_archive SET payload=json_set(payload,'$.orderAnalysis.targetCount',21) WHERE revision=0");
  assert.equal(history(db, linked), undefined);
});

test('冷启动的新快照不覆盖已验证原户组，完整复采可恢复旧复盘且保留显式订正', t => {
  const {db, archive} = database(t);
  archive.record([smaller], at + 1);
  archive.record([report(ids, {observedAt: at + 2, adEligible: false, dataIssue: 'coverage'})], at + 2);
  assert.equal(history(db, view([])).observedAt, at);
  archive.record([report(ids.toReversed(), {observedAt: at + 3})], at + 3);
  assert.equal(archive.read(day, ids, at + 3).rows.length, 1);
  assert.equal(adRooms(db, view([], accounts), ids, at + 20).get(original.roomId).mature, true);
  archive.record([report(ids, {observedAt: at + 4, corrected: true})], at + 4);
  archive.record([report(ids, {observedAt: at + 5})], at + 5);
  archive.record([smaller], at + 6);
  assert.partialDeepStrictEqual(history(db, view([])), {corrected: true, mature: false, observedAt: at + 5});
});

test('临时缺报只允许完整核验的原始户组重放过程，效果仍隔离，已损坏或显式回退的记录不能放行', t => {
  const {db, archive} = database(t);
  const second = {...original, observedAt: at + 1, orderAnalysis: {...original.orderAnalysis, spendFen: 3640, costFen: 182}};
  archive.record([second], at + 1);
  archive.record([smaller], at + 2);
  const lookup = (full, allowed) => adRooms(db, full, allowed, full.asOf, {history: true, record: true}).get('801');
  const room = lookup(view([smaller]), ids);
  assert.equal(room.verifiedProcessArchive, true);
  assert.equal(room.historyOnly, true);
  assert.equal(room.mature, false);
  assert.equal(history(db, view([smaller])).verifiedProcessArchive, undefined);
  assert.equal(lookup(view([smaller]), ids.slice(0, 1)), undefined);
  assert.equal(lookup(view([{...smaller, reportRegressed: true}]), ids), undefined);
  db.exec('DELETE FROM dd_ad_archive WHERE revision=0');
  assert.equal(lookup(view([smaller]), ids), undefined);
});
