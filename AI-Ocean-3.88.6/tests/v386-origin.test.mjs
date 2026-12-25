import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createSessionArchive} from '../orgalpha/src/orgalpha/archive.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {controlStore} from '../orgalpha/src/orgalpha/control-store.mjs';
import {expertCurrent, expertReference} from '../orgalpha/src/orgalpha/expert-reference.mjs';
import {createKnowledgeCenter} from '../orgalpha/src/orgalpha/knowledge-center.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {normalizeDevices} from '../orgalpha/src/orgalpha/server-config.mjs';
import {createTeam} from '../orgalpha/src/orgalpha/team.mjs';

const minute = 60_000, startedAt = Date.parse('2026-12-18T09:00:00+08:00'), endedAt = startedAt + 100 * minute;
const company = 'orgalpha', accountIds = ['3864101'], awemeId = 'origin_386', roomId = '3864102';
const settings = {mode: 'ad', adScope: 'account', targetCostFen: 1000, targetCount: 80};
const fields = {checks: ['cost', 'speed'], stage: 'steady', condition: 'positive', level: 'check'};
const detail = {grade: 'observe', scene: 'raise', context: ['steady', 'positive', 'single'],
  facts: [{window: 'm10', before: 2, after: 2}, {window: 'm20', before: 4, after: 4},
    {window: 'm30', before: 6, after: 6}], limits: ['one', 'supplement', 'noProof']};

function setup(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'expert-origin-386-')));
  const path = join(dir, 'expert-details.json'), db = new DatabaseSync(join(dir, 'state.sqlite'));
  t.after(() => { db.close(); rmSync(dir, {recursive: true, force: true}); });
  db.exec('PRAGMA trusted_schema=OFF');
  let at = startedAt, rooms = [], collected = false;
  const now = () => at, scope = new Set(accountIds);
  const accounts = accountIds.map(accountId => ({company, accountId, name: null, awemes: [{awemeId, name: '离线核对'}]}));
  const summary = () => ({company, version: '2.0', asOf: at, accounts, rooms,
    health: {directoryReady: true, directoryAt: at, ordersEnabled: false}});
  const store = createCenterStore(db);
  store.directory(accounts, at);
  controlStore(db);
  const roster = createRoster({db, now});
  createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const archive = createAdArchive(db), logs = createActivityStore(db);
  const team = createTeam({db, now, collection: scope, label: roster.label});
  team.configure(normalizeDevices([{id: 'publisher', accountIds, tokenHash: randomBytes(32).toString('hex'),
    expiresAt: at + 40 * 86400000}], true), ['publisher'], summary(), []);
  const grant = team.byId('publisher');
  const open = detailDirectory => createKnowledgeCenter({db, now, team, roster, collectingLogs: true, detailDirectory});
  const center = open(dir);
  const send = request => center.dispatch({grant, scope, allowedIds: accountIds, request, summary, ready: true});
  function sample(start, end, id, paid, fen, policy) {
    const room = {company, roomId: id, accountIds, awemeId, anchorId: '3864103', startedAt: start, endedAt: end,
      observedAt: at, status: end ? 'END' : 'LIVING', adEligible: true, sessionSpendFen: fen,
      adSamples: [{accountId: accountIds[0], at, fen, paid}]};
    room.orderAnalysis = resolveOrderAnalysis(room, policy, at);
    assert.equal(room.orderAnalysis.count, paid);
    return room;
  }
  function collect() {
    for (let m = 0; m < 100; m++) {
      at = startedAt + m * minute;
      const payments = m === 99 ? 19 : Math.min(18, Math.floor(m / 5));
      rooms = [sample(startedAt, null, roomId, payments, m * 1000, settings)];
      if (m === 1) logs.remember(rooms[0], accountIds[0], {marketing: [{id: '3864104', awemeId}]}, at);
      center.sample(summary());
    }
    collected = true;
  }
  function record(age, paid, fen, policy = settings) {
    at = endedAt + age * minute;
    rooms = [sample(startedAt, endedAt, roomId, paid, fen, policy)];
    if (collected && age >= 15) logs.save(rooms[0], accountIds[0], [{at: startedAt + 45 * minute,
      operator: '投手甲', title: '修改', objectType: '单元', objectId: '3864104', objectName: '离线单元',
      changes: ['修改 出价: 20 -> 22']}], {through: endedAt - 1, last: at, reconciled: at, status: 'ok'});
    archive.record(rooms, at);
    center.record(summary());
  }
  function publish(rows = [fields]) {
    const entries = rows.map(row => {
      const event = {id: randomUUID(), kind: 'experience', action: 'observe', roomId, accountIds, at,
        model: '复核', reason: '只读核查，原文不下发'};
      assert.equal(send({action: 'agentSubmit', event}).accepted, true);
      return {id: event.id, ...row};
    });
    const {version: base} = send({action: 'expertStatus'});
    const release = send({action: 'expertPublish', base, entries});
    assert.deepEqual(send({action: 'expertStatus'}), release);
    return release;
  }
  function install(release, data = detail) {
    writeFileSync(path + '.new', JSON.stringify({...release, schema: 1,
      entries: release.entries.map(row => ({...row, detail: data}))}), {mode: 0o600});
    renameSync(path + '.new', path);
  }
  function view(reader = center) {
    const {expert, knowledgeAccountIds, admin, read, revision} = reader.describe(grant, scope, accountIds);
    return {...summary(), rooms: [sample(at - 45 * minute, null, '3864105', 2, 5000, settings)],
      health: {...summary().health, knowledgeAccountIds, expert, knowledge: {admin, read, revision, local: true}}};
  }
  const read = () => view().health.expert;
  const restart = () => view(open(dir)).health.expert;
  const legacy = () => view(open());
  return {db, path, collect, record, send, publish, install, view, read, restart, legacy, refresh() { center.record(summary()); },
    advance(ms) { at += ms; }, directory() { store.directory(accounts, at); }};
}

function reference(state, kind = 'managed') {
  const input = JSON.stringify({本场消耗分: 5000, 本场归因付费次数: 2,
    核算截止时间毫秒: state.asOf, 目标付费成本分: 1000, 目标付费次数: 80});
  return expertReference({view: state, room: state.rooms[0], kind, now: state.asOf, input,
    instructions: '只依据本场证据。', crossAccount: false});
}

function background(state) {
  const item = reference(state);
  assert.ok(item);
  assert.equal(item.plan, undefined);
  const rows = JSON.parse(item.input).专家复核项;
  assert.ok(rows.length);
  for (const row of rows) {
    assert.equal(row.level, 'check');
    assert.equal(row.本场核对, undefined);
    assert.match(row.历史观察.等级, /^仅作背景/u);
    assert.doesNotMatch(JSON.stringify(row.历史观察), /\d|→|提价|降价/u);
  }
}

test('企业甲归档付费翻倍且消耗接近翻倍时整项隔离，详情、旧协议和重启均无旁路', t => {
  const f = setup(t);
  f.record(16, 47, 1340773);
  const release = f.publish([fields, {...fields, level: 'risk'}]);
  f.install(release, {...detail, grade: 'background', facts: [{window: 'm10', before: 47, after: 94}]});
  const original = reference(f.view());
  assert.ok(original);
  f.record(18, 47, 1341006);
  f.record(20, 94, 2671347);
  assert.equal(expertCurrent(original, f.view(), false), false);
  for (const kind of ['analysis', 'managed', 'creation']) assert.equal(reference(f.view(), kind), null);
  assert.equal(f.read(), undefined);
  assert.equal(f.legacy().health.expert, undefined);
  assert.equal(f.restart(), undefined);
  rmSync(f.path);
  assert.equal(f.read(), undefined);
  assert.deepEqual(f.send({action: 'expertStatus'}), release);
  assert.throws(() => f.send({action: 'expertPublish', base: release.version, entries: release.entries}), {status: 409});
});

test('企业甲只有补耗幅度不足百分之一、成熟重验和已发布窗口均吻合时才用于条件核查', t => {
  const f = setup(t);
  f.collect();
  f.record(2, 19, 100000);
  f.record(16, 19, 100999);
  const release = f.publish();
  f.install(release);
  const reviewed = f.read();
  assert.deepEqual(reviewed.catalog.map(r => [r.level, r.background, r.detail]), [['check', undefined, detail]]);
  assert.deepEqual(f.restart(), reviewed);
  const prior = reference(f.view());
  assert.match(prior.input, /10分钟 2→2/u);
  assert.doesNotMatch(prior.input, /仅作背景|只读核查，原文/u);
  assert.throws(() => f.send({action: 'expertPublish', base: release.version,
    entries: release.entries.map(row => ({...row, level: 'risk'}))}), {status: 409});
  for (const patch of [
    {scene: 'cut'}, {context: ['late']}, {facts: [{metric: 'sessions', n: 1}]},
    {facts: [{window: 'm10', before: 2, after: 3}, ...detail.facts.slice(1)]},
    {facts: [{...detail.facts[0], change: 'cheaper'}, ...detail.facts.slice(1)]},
    {facts: [detail.facts[0]]}, {grade: 'background'}
  ]) {
    f.install(release, {...detail, ...patch});
    const next = f.view();
    background(next);
    assert.equal(expertCurrent(prior, next, false), false);
  }
  f.install(release);
  assert.deepEqual(f.read(), reviewed);
  f.record(20, 19, 101000);
  f.install(f.publish());
  background(f.view());
});

test('企业甲仅有小额补耗或仅过了十五分钟均不能升级，缺少匹配详情不得退回普通核对', t => {
  const f = setup(t);
  f.record(3, 19, 100000);
  f.record(5, 19, 100100);
  f.advance(20 * minute);
  const release = f.publish();
  f.install(release);
  background(f.view());
  f.record(30, 19, 100100);
  const next = f.publish();
  f.install(next);
  background(f.view());
  f.install(release);
  assert.equal(f.read(), undefined);
  rmSync(f.path);
  assert.equal(f.read(), undefined);
  assert.equal(f.restart(), undefined);
  background(f.legacy());
});

test('企业甲多次付费变化、金额回退、归因目标换回和旧版重启都不能重新命中', t => {
  const f = setup(t);
  f.record(16, 19, 100000);
  f.install(f.publish([fields, {...fields, level: 'risk'}]));
  const snapshot = f.read();
  assert.equal(snapshot.catalog.length, 2);
  for (const updates of [
    [[17, 20, 100100], [18, 21, 100200]],
    [[17, 20, 100100], [18, 19, 100200]],
    [[17, 19, 100200], [18, 19, 100100]],
    [[17, 19, 100100, {...settings, targetCount: 85}], [18, 19, 100200]],
    [[17, 19, 100100, {...settings, mode: 'auto'}], [18, 19, 100200]]
  ]) {
    f.db.exec('BEGIN IMMEDIATE');
    for (const args of updates) f.record(...args);
    assert.equal(f.read(), undefined);
    assert.equal(f.restart(), undefined);
    f.db.exec('ROLLBACK');
    assert.deepEqual(f.read(), snapshot);
  }
  f.record(19, 20, 100100);
  background(f.view());
  f.db.exec('UPDATE dd_ad_archive SET active=0 WHERE revision=1; UPDATE dd_ad_archive SET active=1 WHERE revision=0');
  assert.equal(f.read(), undefined);
  assert.equal(f.restart(), undefined);
});

test('企业甲隔离逐版翻倍的其他五组量额，风险和核对都不留残余引用', t => {
  const f = setup(t);
  for (const [paid, initial, final] of [
    [14, 501851, 994908], [2, 94542, 190644], [2, 59833, 119666],
    [7, 194727, 378520], [53, 1612079, 3204915]
  ]) {
    f.db.exec('BEGIN IMMEDIATE');
    f.record(16, paid, initial);
    f.record(17, paid * 2, final);
    f.install(f.publish());
    assert.equal(f.read(), undefined);
    assert.equal(f.legacy().health.expert, undefined);
    f.db.exec('ROLLBACK');
  }
});

test('企业甲同连接与外部改动即时撤销复核结果，回滚只恢复原有证据，重复读取和采集沿用缓存', t => {
  const f = setup(t);
  f.collect();
  f.record(2, 19, 100000);
  f.record(9, 19, 100080);
  f.record(17, 19, 100120);
  f.install(f.publish());
  const verified = f.read(), before = reference(f.view());
  assert.deepEqual(verified.catalog[0].detail, detail);
  assert.equal(verified.catalog[0].background, undefined);
  for (let i = 0; i < 8; i++) {
    f.directory();
    f.refresh();
    assert.equal(f.read(), verified);
  }
  for (const sql of [
    "UPDATE dd_operator_sessions SET seal='bad'",
    "UPDATE dd_operator_episodes SET payload='[]'",
    "UPDATE knowledge_decision_history SET status='pending'",
    'DELETE FROM knowledge_decision_history',
    'DELETE FROM dd_operator_points WHERE through=' + (endedAt - minute),
    'UPDATE dd_operator_points SET corrected=1 WHERE through=' + (startedAt + 45 * minute),
    'DELETE FROM dd_operator_points WHERE through=' + (startedAt + 66 * minute),
    'UPDATE td_knowledge_agent_events SET receivedAt=' + (endedAt + 15 * minute)
  ]) {
    f.db.exec('BEGIN IMMEDIATE');
    assert.ok(f.db.prepare(sql).run().changes);
    const changed = f.view();
    background(changed);
    assert.equal(expertCurrent(before, changed, false), false);
    f.db.exec('ROLLBACK');
    assert.deepEqual(f.read(), verified);
  }
  for (const sql of [
    "UPDATE td_knowledge_agent_events SET binding='bad'",
    "UPDATE td_expert_release SET entries=replace(entries,'positive','zero')",
    'DELETE FROM dd_ad_archive WHERE revision=1',
    "UPDATE dd_ad_archive SET payload=replace(payload,'100080','100081') WHERE revision=1",
    'UPDATE dd_ad_archive SET active=0 WHERE revision=2',
    "UPDATE dd_experience_anchors SET anchorId='3869999'"
  ]) {
    f.db.exec('BEGIN IMMEDIATE');
    assert.ok(f.db.prepare(sql).run().changes);
    assert.equal(f.read(), undefined, sql);
    f.db.exec('ROLLBACK');
    assert.deepEqual(f.read(), verified);
  }
  using writer = new DatabaseSync(f.db.location());
  writer.exec('DELETE FROM dd_operator_episodes');
  background(f.view());
  assert.deepEqual(f.restart(), f.read());
  writer.exec('DELETE FROM dd_ad_archive WHERE revision=0');
  assert.equal(f.read(), undefined);
  assert.equal(f.restart(), undefined);
});

test('企业甲旧观察早于最终订正，不能因后到的真实窗口而自动升级，撤回和过期不复用', t => {
  const f = setup(t);
  f.collect();
  f.record(15, 19, 100000);
  const original = f.publish();
  f.install(original);
  assert.equal(f.read().catalog[0].background, undefined);
  f.record(16, 19, 100010);
  background(f.view());
  const release = f.publish();
  f.install(release);
  assert.deepEqual(f.read().catalog[0].detail, detail);
  f.advance(7 * 86400000 + 1);
  assert.equal(f.read(), undefined);
  assert.deepEqual(f.send({action: 'expertStatus'}), release);
  f.send({action: 'expertPublish', base: release.version, entries: []});
  assert.equal(f.restart(), undefined);
});

test('企业乙订正实单只保留去数背景，撤销详情和原场归档后无法再引用', async t => {
  const load = name => import('../orgbravo/src/orgbravo/' + name + '.mjs');
  const company = 'orgbravo', dir = realpathSync(mkdtempSync(join(tmpdir(), 'td-origin-386-')));
  const path = join(dir, 'expert-details.json'), db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(dir, {recursive: true, force: true}); });
  let at = endedAt + 16 * minute, rooms = [];
  const now = () => at, scope = new Set(accountIds), names = {[awemeId]: '企业乙核对'};
  const accounts = accountIds.map(accountId => ({company, accountId, name: null, awemes: [{awemeId, name: names[awemeId]}]}));
  const summary = () => ({company, version: '2.0', asOf: at, accounts, rooms, health: {ordersEnabled: true,
    directoryReady: true, directoryAt: at, directory: {accounts: 1, rooms: 1, awemes: 1}}});
  (await load('center-store')).createCenterStore(db).directory(accounts, at);
  (await load('control-store')).controlStore(db);
  const roster = (await load('roster')).createRoster({db, now, orderNames: names, anchorLabels: names});
  const archive = (await load('archive')).createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const team = (await load('team')).createTeam({db, now, collection: scope, label: roster.label});
  const devices = (await load('server-config')).normalizeDevices([{id: 'publisher', accountIds,
    tokenHash: randomBytes(32).toString('hex'), expiresAt: at + 86400000}], true);
  team.configure(devices, ['publisher'], summary(), []);
  const grant = team.byId('publisher');
  const center = (await load('knowledge-center')).createKnowledgeCenter({db, now, team, roster,
    collectingLogs: false, detailDirectory: dir});
  const send = request => center.dispatch({grant, scope, allowedIds: accountIds, request, summary, ready: true});
  const read = () => center.describe(grant, scope, accountIds).expert;
  function record(orderCount) {
    at += minute;
    rooms = [{company, roomId, awemeId, accountIds, anchorId: '3864103', startedAt, endedAt,
      status: 'END', partial: false, ordersAt: at, observedAt: at, orderCount, sessionSpendFen: 4000,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      spendByAccount: [{accountId: accountIds[0], at, fen: 4000}],
      costBasis: {firstAt: endedAt, through: endedAt, spendFen: 4000, orderCount, unmatchedSpendFen: 0}}];
    archive.record(summary());
    center.record(summary());
  }
  record(2);
  const entries = ['check', 'risk'].map(level => {
    const event = {id: randomUUID(), kind: 'experience', action: 'observe', roomId, accountIds, at,
      model: '企业乙核对', reason: '核对原场实单与消耗'};
    assert.equal(send({action: 'agentSubmit', event}).accepted, true);
    return {...fields, id: event.id, level};
  });
  const release = send({action: 'expertPublish', base: '', entries});
  const file = JSON.stringify({...release, schema: 1, entries: entries.map(row => ({...row, detail}))});
  writeFileSync(path, file, {mode: 0o600});
  assert.deepEqual(read().catalog.map(row => row.level), ['risk', 'check']);
  record(4);
  assert.deepEqual(read().catalog.map(({level, background}) => [level, background]), [['check', true]]);
  assert.deepEqual(read().catalog[0].detail.facts, [{window: 'total', change: 'unknown'}]);
  rmSync(path);
  assert.equal(read(), undefined);
  writeFileSync(path, file, {mode: 0o600});
  assert.equal(read().catalog[0].background, true);
  db.exec('UPDATE td_session_archive SET active=0');
  assert.equal(read(), undefined);
  assert.deepEqual(send({action: 'expertStatus'}), release);
});
